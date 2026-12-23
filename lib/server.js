/**
 * moling_latex 宿主侧的数据通道：一条挂在 `/moling/api` 的前缀 HTTP 路由。
 *
 *   POST /moling/api/<endpoint>   JSON 请求体 = 端点入参，返回 { ok, value } / { ok, error }
 *   GET  /moling/api/ping         探活（浏览器 / 脚本都能打）
 *
 * 端点：ping / status / workspaces / open-root / open-file / tree /
 *       read-file / write-file / stat / compile / clean / pdf / pdf-page /
 *       asset / synctex / outline / templates / use-template
 *
 * `pdf-page` 是本机 poppler（pdftoppm）把某一页栅格化成 PNG 直接返回二进制，
 * 让预览走「降分辨率的图片」而不是浏览器内置 PDF 阅读器（PDFium 按设备像素
 * 渲染整页，滚动/缩放时重绘开销大）。GET 形式：?root=&path=&page=&dpi=
 *
 * 为什么是 HTTP 而不是别的：这是本机同装插件 dsh-drawai 在同一版本里验证过的通道
 * （它用 fetch('/drawai/api/save') 保存画布）。面板在浏览器里同源请求，不需要 CORS、
 * 不需要令牌；DSH 的 Connection RPC 通道虽然更"官方"，但对第三方文件插件没有可用的
 * 注册入口（只有动态插件拿得到 host.call）。
 *
 * 安全边界：文件系统可达范围限制在「DSH 已注册工作区 + 用户显式打开过的目录
 * （打开文件时取其所在目录）+ config.allowedRoots」之内；所有 path 都解析并校验
 * 必须落在 root 之内；写文件只接受文本类型。
 */
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanAuxFiles, clearAuxDirty, compileDocument, detectTexLive, findOnPath, getEnginePath, includeEntryForFile, includeTargetForFile, isDocumentRoot, parseIncludeEntries, parseIncludeTargets, parseOutline, parseTexRootComment, runProcess } from './latex.js'
import { synctexBackward, synctexForward } from './synctex.js'
import { buildPdfCitationIndex } from './pdf-citations.js'

/** 面板数据通道的前缀。 */
export const API_PREFIX = '/moling/api'

/**
 * 面板里可编辑的文本类型。
 * 后一行是 LaTeX 的**编译辅助文件**：它们本来就是纯文本，能打开看（.aux/.toc/.log 常用来查
 * 「交叉引用为什么是 ??」），也便于手动删掉重编 —— 之前树里一个都看不到，用户以为插件失灵。
 */
const TEXT_EXT = new Set([
  '.tex', '.ltx', '.latex', '.bib', '.sty', '.cls', '.def', '.cfg',
  '.md', '.txt', '.json', '.yml', '.yaml', '.toml', '.csv', '.log',
  '.aux', '.toc', '.out', '.bbl', '.blg', '.fls', '.fdb_latexmk',
  '.snm', '.nav', '.vrb', '.idx', '.ind', '.ilg', '.lof', '.lot'
])
/** 面板里可预览的二进制类型。 */
const VIEW_EXT = new Set(['.pdf'])
/**
 * LaTeX 编译产物：全项目搜索默认跳过。
 * 搜 `\ref`、`\label` 会命中一堆自动生成的 .aux/.toc，真正想找的正文反而被淹掉。
 */
const AUX_EXT = new Set([
  '.aux', '.toc', '.out', '.bbl', '.blg', '.fls', '.fdb_latexmk',
  '.snm', '.nav', '.vrb', '.idx', '.ind', '.ilg', '.lof', '.lot'
])
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '.cache', '.venv', '__pycache__',
  'out', 'dist', 'release', 'build', '.dsh', '.vscode', '.idea'
])
const MAX_FILES = 4000
const MAX_DEPTH = 10
const MAX_TEXT_BYTES = 4 * 1024 * 1024
const MAX_PDF_BYTES = 48 * 1024 * 1024
const MAX_BODY_BYTES = 16 * 1024 * 1024

/**
 * 预览栅格化参数。
 * 默认 96dpi ≈ A4 一页 794×1123 像素，足够看清正文，又远小于「设备像素级」渲染的成本。
 * 清晰度三档在面板里可选（72 / 96 / 144），上下限在这里兜住。
 */
const PDF_DPI_DEFAULT = 96
const PDF_DPI_MIN = 48
const PDF_DPI_MAX = 400
/** 栅格化结果缓存目录：键 = 绝对路径 + mtime + dpi + 页码，重新编译换了 mtime 自然换键。 */
export const PDF_CACHE_DIR = join(tmpdir(), 'dsh-moling-pdf')
/**
 * 栅格化缓存的容量上限（字节）。
 * 缓存键里带 PDF 的 mtime，所以**每编译一次整批缓存作废**，旧的一直留着 —— 实测这台机器
 * 攒到 2.3 万个 PNG / 1.29 GB。超上限就按 mtime 从旧到新删到低水位（删的都是纯缓存，
 * 下次要哪页重新渲染一次即可，96dpi 约 0.55s）。
 */
const PDF_CACHE_MAX_BYTES = 320 * 1024 * 1024
const PDF_CACHE_TRIM_BYTES = 200 * 1024 * 1024
/** 两次「查总量」的最小间隔：查一次要 stat 上万个文件，不能每张图都查。 */
const PDF_CACHE_TRIM_EVERY_MS = 5 * 60 * 1000
/** 小于这个字节数的 PNG 不可能完整（空白页也有几百字节），用来识别写了一半的图。 */
const PNG_MIN_BYTES = 400
/** 打包好的浏览器侧资源（编辑器内核等）所在目录。 */
const VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), 'vendor')
/**
 * 内置模板素材目录（tools/sync-templates.mjs 从桌面版同步过来的产物）：
 *   lib/templates/index.json        元数据（卡片文案 / 分类 / 引擎 / 文件清单）
 *   lib/templates/<id>/<相对路径>    模板文件本身（主 tex 统一叫 main.tex，另有 cls/sty/图片）
 * 模板量约 1.1 MB，**不能塞进 client.js**（那份已经内联了 400 KB 编辑器内核），
 * 所以由宿主读盘、按需落地。
 */
const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'templates')

/** 业务错误：带一个 RPC 错误码。 */
class MolingError extends Error {
  constructor(message, code = 'bad-request') {
    super(message)
    this.name = 'MolingError'
    this.code = code
  }
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/** target 是否在 root 之内（Windows 下大小写不敏感）。 */
function isUnder(root, target) {
  const r = resolve(root)
  const t = resolve(target)
  const rs = process.platform === 'win32' ? r.toLowerCase() : r
  const ts = process.platform === 'win32' ? t.toLowerCase() : t
  return ts === rs || ts.startsWith(rs.endsWith(sep) ? rs : rs + sep)
}

function isDirectory(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

/**
 * 这个 PNG 是不是一份**写完了**的图。
 * 只看「文件存在」不够：pdftoppm 是边渲染边写的，另一个请求在那几十毫秒里 stat 到文件
 * 就会读到半截 —— 浏览器拿到半截 PNG 不报错，只把上半截画出来、下半截留黑（用户实测报过
 * 「投屏只刷新出部分页面」。）所以命中缓存前必须确认尾部有 IEND。
 */
export function isCompletePng(path) {
  let fd = -1
  try {
    const size = statSync(path).size
    if (size < PNG_MIN_BYTES) return false
    fd = openSync(path, 'r')
    const head = Buffer.alloc(8)
    if (readSync(fd, head, 0, 8, 0) !== 8) return false
    if (head.toString('hex') !== '89504e470d0a1a0a') return false
    const tailSize = Math.min(size, 64)
    const tail = Buffer.alloc(tailSize)
    const from = size - tailSize
    if (readSync(fd, tail, 0, tailSize, from) !== tailSize) return false
    return tail.indexOf('IEND') >= 0
  } catch {
    return false
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch { /* 已经关掉了 */ } }
  }
}

/**
 * 按 mtime 从旧到新删栅格化缓存，删到 lowBytes 以下。删不掉的文件（被占用）跳过。
 * dir 只在自测里换成临时目录用，正常调用走默认的 PDF_CACHE_DIR。
 * @returns {{removed:number, freed:number, kept:number}}
 */
export function trimPdfCache(lowBytes = PDF_CACHE_TRIM_BYTES, dir = PDF_CACHE_DIR) {
  let names = []
  try { names = readdirSync(dir) } catch { return { removed: 0, freed: 0, kept: 0 } }
  const entries = []
  let total = 0
  for (const name of names) {
    if (!name.endsWith('.png')) continue
    const full = join(dir, name)
    try {
      const info = statSync(full)
      if (!info.isFile()) continue
      entries.push({ full, size: info.size, mtimeMs: info.mtimeMs })
      total += info.size
    } catch { /* 正被别的请求删/写，忽略 */ }
  }
  const result = { removed: 0, freed: 0, kept: entries.length }
  if (total <= lowBytes) return result
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const entry of entries) {
    if (total <= lowBytes) break
    try {
      unlinkSync(entry.full)
      total -= entry.size
      result.removed++
      result.freed += entry.size
      result.kept--
    } catch { /* 被别的进程占着，下次再说 */ }
  }
  return result
}

/** 取整并夹进 [min,max]；非法输入用 fallback。 */
function clampInt(value, min, max, fallback) {
  const number = Math.round(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/* ------------------------------------------------------------------ *
 * 与传输无关的核心
 * ------------------------------------------------------------------ */

/**
 * 造出面板的全部操作。
 * @param {object} deps
 * @param {() => {allowedRoots?:string[]}} deps.getConfig
 * @param {() => Array<{path:string,title?:string}>} deps.getWorkspaces
 * @param {() => {texlivePath?:string|null, engine?:string, timeoutMs?:number}} deps.getTexEnv
 */

/* ------------------------------------------------------------------ *
 * Git（v1.1.11）：改动痕迹 / 推送同步 / 提交历史
 *
 * 和 VS Code 一样，真的调外部的 git 可执行文件，再解析它的文本输出 ——
 * 不自己实现一个 git（libgit2 那种另说，行为和命令行不一致更难解释）。
 * 全部只读命令走 status/diff/log，写操作只做 push/pull/switch。
 * ------------------------------------------------------------------ */

/** 缓存找到的 git 路径：第一次探测可能扫几个盘，之后直接用。 */
let gitPathCache = null

/** 常见安装位置：PATH 里没有时再挨个看（用户本机在 D:\B_Tool_Program\Git）。 */
const GIT_CANDIDATES = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  'D:\\B_Tool_Program\\Git\\cmd\\git.exe',
  'D:\\Program Files\\Git\\cmd\\git.exe',
  'E:\\B_Tool_Program\\Git\\cmd\\git.exe',
  'C:\\Users\\Public\\Git\\cmd\\git.exe'
]

/** 找 git：环境变量 MOLING_GIT → PATH → 常见安装位置。返回绝对路径或 null。 */
export function resolveGitPath(force) {
  if (!force && gitPathCache) return gitPathCache
  const fromEnv = process.env.MOLING_GIT
  if (fromEnv && existsSync(fromEnv)) { gitPathCache = fromEnv; return gitPathCache }
  const onPath = findOnPath('git')
  if (onPath) { gitPathCache = onPath; return gitPathCache }
  for (const candidate of GIT_CANDIDATES) {
    if (existsSync(candidate)) { gitPathCache = candidate; return gitPathCache }
  }
  gitPathCache = null
  return null
}

/** 在某个仓库目录里跑一条 git 命令。never throws：失败也回 { code, stdout, stderr }。 */
function runGit(root, args, options) {
  const opts = options || {}
  const git = opts.gitPath || resolveGitPath()
  if (!git) {
    return Promise.resolve({
      code: null, stdout: '', stderr: '', timedOut: false,
      error: '没找到 git。装一个 Git for Windows，或把 git.exe 的完整路径写进环境变量 MOLING_GIT。'
    })
  }
  return runProcess(git, args, {
    cwd: root,
    timeoutMs: opts.timeoutMs || 20000,
    signal: opts.signal,
    // status/diff/log 都不该弹窗、不该等输入
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' })
  })
}

/** 把 runProcess 的结果收成「能给人看的一句话」，成功时返回 null。 */
function gitFailure(result, action) {
  if (result.error) return result.error
  if (result.timedOut) return action + '超时（' + (result.stderr || '').trim().slice(0, 200) + '）'
  if (result.code === 0) return null
  const detail = String(result.stderr || result.stdout || '').trim()
  return action + '失败（git 退出码 ' + result.code + '）' + (detail ? '：' + detail.slice(0, 600) : '')
}

/** 这个目录是不是 git 仓库；是的话顺带给出顶层目录与当前分支。 */
async function gitRepoInfo(root, signal) {
  const top = await runGit(root, ['rev-parse', '--show-toplevel'], { signal })
  if (top.code !== 0) {
    return {
      isRepo: false,
      reason: gitFailure(top, '识别仓库') || '这个文件夹不是 git 仓库',
      gitPath: resolveGitPath(),
      top: ''
    }
  }
  const branch = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal })
  return {
    isRepo: true,
    reason: '',
    gitPath: resolveGitPath(),
    top: String(top.stdout || '').trim(),
    branch: branch.code === 0 ? String(branch.stdout || '').trim() : '(无分支)'
  }
}

/** 解析 `git status --porcelain=v1 -z`。返回 [{rel, index, work, code, staged, untracked}] */
export function parseGitStatus(stdout) {
  const text = String(stdout || '')
  const parts = text.split('\0')
  const list = []
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]
    if (!entry || entry.length < 4) continue
    const x = entry.charAt(0)
    const y = entry.charAt(1)
    const rel = entry.slice(3)
    // 重命名/复制在 -z 里多跟一段原路径，吃掉它
    if (x === 'R' || x === 'C') i += 1
    const untracked = x === '?' && y === '?'
    list.push({
      rel: rel.split('\\').join('/'),
      index: x,
      work: y,
      code: untracked ? '?' : (x !== ' ' ? x : y),
      staged: !untracked && x !== ' ' && x !== '?',
      untracked
    })
  }
  return list
}

/** 解析 `git log --pretty=format:%h%x09%ad%x09%s ...`。 */
export function parseGitLog(stdout) {
  return String(stdout || '').split('\n').map((line) => {
    const cut = line.split('\t')
    // 新格式：hash \t date \t parents(空格分隔，根提交为空) \t author \t subject
    // 兼容老格式（3 段 = 没有父提交；4 段 = 有父提交但没有 author）
    if (cut.length < 5) {
      if (cut.length < 3) return null
      if (cut.length < 4) return { hash: cut[0], date: cut[1], parents: [], merge: false, author: '', subject: cut.slice(2).join('\t') }
      const legacyParents = String(cut[2] || '').trim() ? String(cut[2]).trim().split(/\s+/) : []
      return {
        hash: cut[0], date: cut[1], parents: legacyParents,
        merge: legacyParents.length > 1, author: '', subject: cut.slice(3).join('\t')
      }
    }
    const parents = String(cut[2] || '').trim() ? String(cut[2]).trim().split(/\s+/) : []
    return {
      hash: cut[0],
      date: cut[1],
      parents,
      // 父提交 >= 2 就是 Merge 提交（提交图里要换成空心环 + Merge 标签）
      merge: parents.length > 1,
      // 提交作者（本地提交和从远端拉下来的提交都带，git 自己存的元数据）
      author: String(cut[3] || '').trim(),
      subject: cut.slice(4).join('\t')
    }
  }).filter(Boolean)
}

/** 解析 `git branch --format=...` 输出。 */
export function parseGitBranches(stdout) {
  return String(stdout || '').split('\n').map((line) => {
    const cut = line.split('\t')
    if (cut.length < 2) return null
    return { name: cut[0].replace(/^\*\s*/, ''), current: cut[0].charAt(0) === '*', upstream: cut[1] === '-' ? '' : cut[1] }
  }).filter(Boolean)
}

export function createPanelCore(deps) {
  const { getConfig = () => ({}), getWorkspaces = () => [], getTexEnv = () => ({}) } = deps || {}

  /** 用户显式打开过的目录（打开文件时取其所在目录）。进程内有效。 */
  const openedRoots = new Set()

  /**
   * 面板最近一次编译用的档位（mode/engine/文件）。
   * 工具侧 latex_compile 未显式传 mode/engine 时沿用它，让「大模型编的」和
   * 「用户在面板里看到的那套」是同一个模式、同一个引擎。
   */
  let lastCompile = null

  /**
   * 正在跑的那次编译的现场（给面板轮询「编译中… 3.2s · 运行 xelatex」用）。
   * 同时只有一个：同一份文件本来就有串行队列，不同文件同时编也没必要显示两行。
   */
  let compileState = null

  const allowedRoots = () => {
    const list = []
    for (const workspace of getWorkspaces()) {
      if (workspace?.path) list.push(resolve(workspace.path))
    }
    for (const extra of getConfig().allowedRoots || []) {
      if (typeof extra === 'string' && extra.trim()) list.push(resolve(extra.trim()))
    }
    for (const extra of openedRoots) list.push(extra)
    return [...new Set(list)]
  }

  const workspacesView = () => {
    const registered = getWorkspaces().map((workspace) => ({
      path: workspace.path,
      title: workspace.title || basename(workspace.path),
      kind: 'workspace'
    }))
    const extras = allowedRoots()
      .filter((path) => !registered.some((entry) => entry.path === path))
      .map((path) => ({ path, title: basename(path) || path, kind: 'opened' }))
    return registered.concat(extras)
  }

  const acceptRoot = (root) => {
    if (typeof root !== 'string' || root.trim().length === 0) throw new MolingError('缺少 root 参数')
    const full = resolve(root.trim())
    if (!existsSync(full) || !isDirectory(full)) throw new MolingError(`目录不存在或不是目录：${full}`)
    const allowed = allowedRoots()
    if (allowed.length > 0 && !allowed.some((candidate) => isUnder(candidate, full) || isUnder(full, candidate))) {
      throw new MolingError(`目录不在允许范围内。请用面板的「打开目录…」显式打开，或写进插件 config.allowedRoots：${full}`)
    }
    return full
  }

  /** root + 相对/绝对路径 → root 内的绝对路径。 */
  const safeResolve = (root, target) => {
    if (typeof target !== 'string' || target.length === 0) throw new MolingError('缺少 path 参数')
    const rootPath = resolve(root)
    const full = resolve(rootPath, target)
    if (!isUnder(rootPath, full) || full === rootPath) throw new MolingError('路径越界或非法')
    return full
  }

  const texStatus = async (signal) => {
    const env = getTexEnv() || {}
    const detection = detectTexLive(env.texlivePath || null)
    const engines = {}
    for (const engine of ['xelatex', 'pdflatex', 'lualatex', 'latexmk', 'bibtex', 'synctex']) {
      engines[engine] = getEnginePath(detection.path, engine) || findOnPath(engine)
    }
    let version = null
    if (detection.found) {
      const result = await runProcess(detection.engine || 'xelatex', ['--version'], { timeoutMs: 15000, signal })
      const first = `${result.stdout}${result.stderr}`.split(/\r?\n/).find((line) => line.trim().length > 0)
      version = first ? first.trim() : null
    }
    return { found: detection.found, source: detection.source, binDir: detection.path, version, engines }
  }

  /**
   * 找 poppler 的小工具（pdftoppm / pdfinfo）。TeX Live 自带，和引擎在同一个 bin 目录，
   * 所以先查探测到的 TeX bin，再退回 PATH。找不到返回 null —— 预览会回退到浏览器内置阅读器。
   */
  const popplerTool = (name) => {
    const env = getTexEnv() || {}
    const detection = detectTexLive(env.texlivePath || null)
    return getEnginePath(detection.path, name) || findOnPath(name)
  }

  /**
   * PDF 的页数与**逐页**尺寸（pt）。
   *
   * 为什么必须逐页：面板的预览是「一页一张 <img>」，页面容器的长宽比决定页面图会不会被
   * 拉伸。早先只拿首页尺寸、其余页按 A4 占位，于是 beamer 幻灯片（4:3 / 16:9）被纵向
   * 拉成 A4 —— 用户报「幻灯片比例显示不友好」。混合横竖页（论文里插一张横向大图）同理。
   *
   * `-f 1 -l 9999` 让 pdfinfo 逐页打印 `Page N size: W x H pts`；越界的上界它不报错。
   * 老版本 poppler 不认这两个开关时退回一次普通调用（只拿首页尺寸）。
   * 读不到就返回 pages:0（前端据此回退到内置阅读器）。
   */
  const readPdfInfo = async (full) => {
    const tool = popplerTool('pdfinfo')
    if (!tool) return { pages: 0, pageSize: null, pageSizes: null }
    let result = await runProcess(tool, ['-f', '1', '-l', '9999', full], { timeoutMs: 20000 })
    if (result.code !== 0) result = await runProcess(tool, [full], { timeoutMs: 20000 })
    if (result.code !== 0) return { pages: 0, pageSize: null, pageSizes: null }
    const out = result.stdout || ''
    const pagesMatch = /^Pages:\s+(\d+)/m.exec(out)
    const pages = pagesMatch ? Number(pagesMatch[1]) : 0
    // 逐页尺寸：Page 3 size:  362.83 x 272.13 pts (letter)
    const pageSizes = []
    const perPage = /^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/gm
    let hit
    while ((hit = perPage.exec(out)) !== null) {
      const index = Number(hit[1]) - 1
      if (!Number.isFinite(index) || index < 0) continue
      pageSizes[index] = { width: Number(hit[2]), height: Number(hit[3]) }
    }
    // 兜底：只有 `Page size:`（首页）的老输出
    const sizeMatch = /^Page size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/m.exec(out)
    const firstSize = sizeMatch ? { width: Number(sizeMatch[1]), height: Number(sizeMatch[2]) } : null
    // 稀疏数组补洞：中间缺页的沿用上一页尺寸，别给前端留 undefined
    const sizes = pageSizes.length ? pageSizes : null
    if (sizes) {
      for (let i = 0; i < pages; i++) {
        if (!sizes[i]) sizes[i] = sizes[i - 1] || firstSize || null
      }
    }
    return {
      pages,
      pageSize: (sizes && sizes[0]) || firstSize,
      pageSizes: sizes
    }
  }

  /**
   * 把第 page 页栅格化成 PNG（带磁盘缓存）。
   * 走 poppler 而不是让浏览器自己渲染 PDF，是为了能选「低于设备像素」的分辨率：
   * PDFium 只会按设备像素渲染，滚动重绘的成本压不下来。
   */
  /** 正在渲染中的页：key → Promise<Buffer>。同一个 key 并发只跑一次 pdftoppm。 */
  const rasterInflight = new Map()
  /** PDF 引用索引缓存：key = 绝对路径 + mtime + 大小 → 解析结果；最多留 8 份。 */
  const pdfCitationCache = new Map()
  const pdfCitationInflight = new Map()
  /** 上次查缓存总量的时刻（查一次要 stat 上万个文件，不能每张图都查）。 */
  let cacheCheckedAt = 0

  /** 超过上限就按 mtime 从旧到新删到低水位；最多每 PDF_CACHE_TRIM_EVERY_MS 查一次。 */
  const maybeTrimPdfCache = () => {
    const now = Date.now()
    if (now - cacheCheckedAt < PDF_CACHE_TRIM_EVERY_MS) return
    cacheCheckedAt = now
    try {
      let total = 0
      for (const name of readdirSync(PDF_CACHE_DIR)) {
        try { total += statSync(join(PDF_CACHE_DIR, name)).size } catch { /* 并发删/写 */ }
      }
      if (total > PDF_CACHE_MAX_BYTES) trimPdfCache(PDF_CACHE_TRIM_BYTES)
    } catch { /* 目录还不存在 */ }
  }

  /**
   * 真正跑一次 pdftoppm：先写 `<key>.tmp`，成功后原子改名成 `<key>.png`。
   * 原子改名是必须的 —— 直接往 `.png` 原地写的话，另一个并发请求会 stat 到「文件已存在、
   * 内容只有半页」，读出来的 PNG 缺后半段（浏览器只画出上半页，用户报的「显示不全」）。
   * 输出名必须是完整路径：pdftoppm 会给非 -singlefile 的输出加页码后缀，而 `-singlefile`
   * 只认 PNG/JPEG/TIFF 且不加后缀 —— 这里靠 `-singlefile` + 绝对前缀拿到 `<prefix>.png`。
   */
  const renderPdfPage = async (tool, full, page, dpi, key) => {
    mkdirSync(PDF_CACHE_DIR, { recursive: true })
    const tmpBase = join(PDF_CACHE_DIR, `${key}.tmp`)
    const tmpFile = `${tmpBase}.png`
    const cacheFile = join(PDF_CACHE_DIR, `${key}.png`)
    try { unlinkSync(tmpFile) } catch { /* 首次就没 */ }
    const result = await runProcess(tool, [
      '-png', '-r', String(dpi), '-f', String(page), '-l', String(page), '-singlefile', full, tmpBase
    ], { timeoutMs: 60000 })
    if (result.code !== 0 || !isFile(tmpFile)) {
      try { unlinkSync(tmpFile) } catch { /* 没产出 */ }
      const detail = String(result.stderr || result.error || '').trim().slice(0, 300)
      throw new MolingError(`pdftoppm 生成第 ${page} 页失败：${detail || '没有产出文件'}`)
    }
    try {
      renameSync(tmpFile, cacheFile)
    } catch (error) {
      // Windows 上目标被占用时改名会失败；此时临时文件本身是完整的，直接读它
      // （不能先删再读 —— 上一版写反了，检查的是一份已经被删掉的文件）
      if (isCompletePng(tmpFile)) {
        const bytes = readFileSync(tmpFile)
        try { unlinkSync(tmpFile) } catch { /* 交给系统清理 */ }
        return bytes
      }
      try { unlinkSync(tmpFile) } catch { /* 没产出 */ }
      throw new MolingError(`栅格化结果落地失败：${String(error?.message || error)}`)
    }
    return readFileSync(cacheFile)
  }

  const rasterizePdfPage = async (full, page, dpi) => {
    const tool = popplerTool('pdftoppm')
    if (!tool) throw new MolingError('没找到 pdftoppm（TeX Live 自带的 poppler），无法生成降分辨率预览')
    const rev = String(statSync(full).mtimeMs)
    const key = createHash('sha1').update(`${full}|${rev}|${dpi}|${page}`).digest('hex').slice(0, 20)
    const cacheFile = join(PDF_CACHE_DIR, `${key}.png`)
    // 命中缓存前先确认这份 PNG 是写完了的（半截文件留着也不用，重新渲染）
    if (isCompletePng(cacheFile)) return readFileSync(cacheFile)
    const running = rasterInflight.get(key)
    if (running) return running
    const job = renderPdfPage(tool, full, page, dpi, key).finally(() => { rasterInflight.delete(key) })
    rasterInflight.set(key, job)
    const done = await job
    maybeTrimPdfCache()
    return done
  }

  /** 递归扫描：同时给出扁平 files 与嵌套 tree（面板画目录树用）。 */
  const scan = (root) => {
    const files = []
    const rootNode = { name: basename(root) || root, rel: '', type: 'dir', children: [] }
    const dirNodes = new Map([['', rootNode]])
    const queue = [{ dir: root, depth: 0, node: rootNode }]
    let truncated = false
    let total = 0

    const nodeFor = (dir, parentNode) => {
      const rel = relative(root, dir).split(sep).join('/')
      const existing = dirNodes.get(rel)
      if (existing) return existing
      const node = { name: basename(dir), rel, type: 'dir', children: [] }
      dirNodes.set(rel, node)
      parentNode.children.push(node)
      return node
    }

    while (queue.length > 0) {
      const { dir, depth, node } = queue.shift()
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }

      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name.toLowerCase())) continue
          if (depth + 1 > MAX_DEPTH) { truncated = true; continue }
          queue.push({ dir: full, depth: depth + 1, node: nodeFor(full, node) })
          continue
        }
        if (!entry.isFile()) continue
        total += 1
        const ext = extname(entry.name).toLowerCase()
        if (!TEXT_EXT.has(ext) && !VIEW_EXT.has(ext)) continue
        if (files.length >= MAX_FILES) { truncated = true; continue }
        let size = 0
        let mtime = 0
        try {
          const info = statSync(full)
          size = info.size
          mtime = info.mtimeMs
        } catch { /* 忽略不可读文件 */ }
        const rel = relative(root, full).split(sep).join('/')
        const editable = TEXT_EXT.has(ext)
        files.push({ rel, name: entry.name, dir: relative(root, dir).split(sep).join('/') || '.', ext, size, mtime, editable })
        node.children.push({ name: entry.name, rel, type: 'file', ext, size, mtime, editable })
      }
    }

    const sortNode = (current) => {
      current.children.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
      for (const child of current.children) if (child.type === 'dir') sortNode(child)
    }
    sortNode(rootNode)

    return {
      files,
      tree: rootNode,
      truncated,
      total,
      skipped: Math.max(0, total - files.length)
    }
  }

  const readTextFile = (root, relPath) => {
    const full = safeResolve(root, relPath)
    if (!isFile(full)) throw new MolingError(`文件不存在：${full}`)
    const ext = extname(full).toLowerCase()
    if (!TEXT_EXT.has(ext)) throw new MolingError(`不支持读取的类型：${ext || '(无后缀)'}`)
    const info = statSync(full)
    if (info.size > MAX_TEXT_BYTES) throw new MolingError(`文件过大（${info.size} 字节）`)
    return {
      path: full,
      rel: relative(root, full).split(sep).join('/'),
      name: basename(full),
      text: readFileSync(full, 'utf8'),
      size: info.size,
      // mtime 一并回给面板记「版本戳」：轮询拿它比对，才知道磁盘上有没有新版本
      mtime: info.mtimeMs
    }
  }

  /**
   * 项目里所有目录的指纹：`相对路径:mtime:这一层的名字表`。
   *   · 新增 / 删除 / 重命名 → 名字表变（**不看时间戳**：Windows 目录 mtime 粒度约 15ms，
   *     同一毫秒里建了又删会算出同一个指纹，实测 flaky）
   *   · 同名替换 → 目录 mtime 变
   *   · 只改文件内容 → 指纹不变（那由逐文件 stat 兜，不该白刷文件树）
   * 只 readdir + statSync 目录，不读文件内容，够面板每 2 秒轮询一次。
   */
  const dirFingerprint = (root) => {
    const rows = []
    const queue = [{ dir: root, depth: 0 }]
    while (queue.length > 0) {
      const { dir, depth } = queue.shift()
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      let mtime = 0
      try { mtime = statSync(dir).mtimeMs } catch { mtime = 0 }
      const rel = relative(root, dir).split(sep).join('/')
      // 名字表里**排除点开头的条目**：原子写会在同目录留下 `.<名字>.<pid>-xxx.tmp` 的
      // 瞬时临时文件，它不该让文件树「清单变了」抖一下（这种文件本来也不会显示在树里）。
      const names = entries.filter((entry) => !entry.name.startsWith('.')).map((entry) => entry.name).sort().join(',')
      rows.push(`${rel}:${mtime}:${names}`)
      if (depth + 1 > MAX_DEPTH) continue
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name.toLowerCase())) continue
        queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
      }
    }
    rows.sort()
    return createHash('sha1').update(rows.join('\n')).digest('hex').slice(0, 20)
  }

  /**
   * 全项目搜索：在 `root` 下所有可编辑文本里找 `query`。
   *
   * 为什么不复用 `read-file` 一个个读：那要 N 次 HTTP 往返，几百个文件就是几百次；
   * 这里一次 BFS 读完直接回命中列表，面板只发一次请求。
   *
   * 默认**跳过编译产物**（.aux/.log/.toc/.bbl…）：搜 `\ref` 会命中一堆自动生成的东西，
   * 真正想找的正文反而被淹掉；要看这些文件时显式传 `includeAux: true`。
   *
   * `regex` 走用户正则；查询串限长 200 字符，避免拿病态正则把宿主拖死（RegExp 没法设超时）。
   * 命中总数封顶（默认 500），超了置 `truncated: true` 让面板提示「结果太多，换个更精确的词」。
   */
  const searchProject = (root, options = {}) => {
    const query = typeof options.query === 'string' ? options.query : ''
    if (!query) throw new MolingError('缺少 query 参数')
    if (query.length > 200) throw new MolingError('查询串太长（上限 200 字符）')

    const caseSensitive = options.caseSensitive === true
    const useRegex = options.regex === true
    const includeAux = options.includeAux === true
    const maxResults = Math.min(Math.max(Number(options.maxResults) || 500, 1), 2000)

    let pattern
    try {
      pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } catch {
      throw new MolingError('正则写法有误')
    }
    let matcher
    try {
      matcher = new RegExp(pattern, caseSensitive ? 'g' : 'gi')
    } catch (error) {
      throw new MolingError(`正则无效：${error.message}`)
    }

    const files = scan(root).files.filter((entry) => entry.editable)
    const matches = []
    let scanned = 0
    let truncated = false
    let skipped = 0

    for (const entry of files) {
      if (matches.length >= maxResults) { truncated = true; break }
      if (!includeAux && AUX_EXT.has(entry.ext)) continue
      if (entry.size > MAX_TEXT_BYTES) { skipped += 1; continue }
      let text = ''
      try { text = readFileSync(join(root, entry.rel), 'utf8') } catch { skipped += 1; continue }
      scanned += 1
      const lines = text.split(/\r\n|\n|\r/)
      for (let index = 0; index < lines.length; index++) {
        if (matches.length >= maxResults) { truncated = true; break }
        const lineText = lines[index]
        if (!lineText) continue
        matcher.lastIndex = 0
        let hit
        while ((hit = matcher.exec(lineText)) !== null) {
          matches.push({
            rel: entry.rel,
            line: index + 1,
            col: hit.index + 1,
            // 命中那一行原文（面板里做上下文预览）；太长就截断，别把整行塞进响应
            text: lineText.length > 400 ? lineText.slice(0, 400) + '…' : lineText,
            from: hit.index,
            to: hit.index + Math.max(hit[0].length, 1)
          })
          if (hit[0].length === 0) matcher.lastIndex += 1
          if (matches.length >= maxResults) { truncated = true; break }
        }
      }
    }

    return {
      root,
      query,
      matches,
      truncated,
      scanned,
      skipped,
      // 命中的文件数（面板里按文件分组显示标题）
      files: [...new Set(matches.map((item) => item.rel))].length
    }
  }

  /**
   * 读项目里所有 `.bib`，抽出文献 key（`\cite{}` 补全用）。
   * 解析刻意宽松：`@article{key,` 就算一条；`title/author/year` 有就顺带取（给弹窗做副标题）。
   * 不引 bibtex 解析器 —— 补全只需要 key，把整个 BibTeX 语法搬进来不值得。
   */

  /* ------------------------------------------------------------------ *
   * 多文件工程：主文档探测（v2.0.2 起）
   *
   * 子文件（chap02.tex 这种）没有导言区，单独编必然报 \chapter 未定义；
   * SyncTeX 也只会为「编出 PDF 的那个文件」生成数据。
   * 所以统一走「找主文档 → 编主文档 → 同步也对主文档的 PDF」。
   * ------------------------------------------------------------------ */

  /**
   * 当前文件对应主文档的哪个 \include/\input 入口。
   * **include 里的路径是相对主文档所在目录的**（LaTeX 规则），而这里的 rel 是相对项目根，
   * 所以比对前要给 target 补上主文档的目录前缀；返回的 target 仍是原样（相对主文档目录，
   * 因为 \includeonly 和编译 cwd 都是相对主文档目录）。
   */
  const resolveIncludeFor = (mainRel, currentRel, mainText) => {
    const normalize = (value) => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '')
    const mainDir = String(mainRel || '').replace(/\\/g, '/').split('/').slice(0, -1).join('/')
    const want = normalize(currentRel).replace(/\.(tex|ltx|latex)$/i, '').toLowerCase()
    for (const entry of parseIncludeEntries(mainText)) {
      const target = normalize(entry.target)
      const rootRel = normalize((mainDir ? mainDir + '/' : '') + target).replace(/\.(tex|ltx|latex)$/i, '').toLowerCase()
      if (rootRel === want) return { target, kind: entry.kind }
    }
    return null
  }

  /** 缓存：同一个 root + file 短时间内不重复扫盘（编译/同步会连着调）。 */  /** 缓存：同一个 root + file 短时间内不重复扫盘（编译/同步会连着调）。 */
  const mainTexCache = new Map()

  /**
   * 给定项目根与「用户当前看的 tex」，求真正该编译/同步的主文档相对路径。
   * 判定优先级：
   *   ① 当前文件自己就是文档根（有 \documentclass / \begin{document}）→ 就是它
   *   ② 当前文件的 magic comment `% !TeX root = ...` → 解析成项目内相对路径
   *   ③ 文件里 `\include/`\input 了当前文件的那个 tex → 用它
   *   ④ 根目录 main.tex
   *   ⑤ 都没有 → 返回空串（调用方退回原来的行为）
   * 返回值都是正斜杠相对路径；失败不抛错，只回空串。
   */
  const findMainTex = (root, rel) => {
    const cacheKey = root + '|' + rel
    const cached = mainTexCache.get(cacheKey)
    if (cached && Date.now() - cached.at < 10000) return cached.value
    const answer = (value) => {
      mainTexCache.set(cacheKey, { value, at: Date.now() })
      return value
    }
    const normalize = (value) => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '')
    const readSafe = (full) => {
      try { return readFileSync(full, 'utf8') } catch { return '' }
    }
    const existsRel = (candidate) => {
      if (!candidate) return false
      const full = join(root, candidate)
      return existsSync(full) && isFile(full)
    }

    const current = normalize(rel)
    // ① 自己就是根
    if (current && existsRel(current)) {
      const text = readSafe(join(root, current))
      if (isDocumentRoot(text)) return answer(current)
      // ② magic comment
      const rootComment = parseTexRootComment(text)
      if (rootComment) {
        // 相对当前文件所在目录解析
        const currentDir = dirname(current)
        const candidate = normalize(join(currentDir, rootComment)).replace(/\\/g, '/')
        if (existsRel(candidate)) return answer(candidate)
      }
    }
    // ③ 全项目扫一遍，找 include 了当前文件的那个（按文件数封顶，避免大项目卡）
    const files = scan(root).files.filter((entry) => /\.(tex|ltx|latex)$/i.test(entry.ext))
    if (current) {
      for (const entry of files) {
        const name = normalize(entry.rel)
        if (name === current) continue
        const text = readSafe(join(root, name))
        if (!isDocumentRoot(text)) continue
        if (resolveIncludeFor(name, current, text)) return answer(name)
      }
    }
    // ④ 根目录 main.tex
    for (const entry of files) {
      const name = normalize(entry.rel)
      if (name.toLowerCase() === 'main.tex') return answer(name)
    }
    // ⑤ 没有
    return answer('')
  }

  /* ------------------------------------------------------------------ *
   * 全项目替换（v2.0.2 起）  /* ------------------------------------------------------------------ *
   * 全项目替换（v2.0.2 起）：把「全项目搜索」的结果批量落到磁盘上。
   *
   * 跟面板里的「文档内替换」是两套东西：那个只改当前标签的内存文本，
   * 这个真的要写盘，所以单独一套实现、单独一个端点，不碰 searchProject。
   * ------------------------------------------------------------------ */

  /** 正则元字符转义（用户不开正则时按字面量搜）。 */
  const escapeRegExpSource = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  /**
   * 构造用于替换的 RegExp。query 为空/超长一律拒绝（病态正则没法超时）。
   * 强制带 g 标记，替换时全局生效。
   */
  const buildReplaceMatcher = (query, options) => {
    const useRegex = options.regex === true
    const caseSensitive = options.caseSensitive === true
    const source = useRegex ? String(query) : escapeRegExpSource(query)
    try {
      return new RegExp(source, caseSensitive ? 'g' : 'gi')
    } catch (error) {
      throw new MolingError(`正则无效：${error.message}`)
    }
  }


  /**
   * 全项目替换：扫一遍命中的文件，逐个替换并按原子写落盘。
   * options: { query, replacement, caseSensitive, regex, includeAux, maxFiles }
   * 返回 { files: [{rel, count}], total, skipped: [rel], truncated }
   */
  const replaceProject = (root, options = {}) => {
    const query = typeof options.query === 'string' ? options.query : ''
    if (!query) throw new MolingError('缺少 query 参数')
    if (query.length > 200) throw new MolingError('查询串太长（上限 200 字符）')
    const template = typeof options.replacement === 'string' ? options.replacement : ''
    const useRegex = options.regex === true
    const includeAux = options.includeAux === true
    const matcher = buildReplaceMatcher(query, options)
    const files = scan(root).files.filter((entry) => entry.editable)
    const touched = []
    const skipped = []
    let total = 0

    for (const entry of files) {
      if (!includeAux && AUX_EXT.has(entry.ext)) continue
      if (entry.size > MAX_TEXT_BYTES) { skipped.push(entry.rel); continue }
      const full = join(root, entry.rel)
      let text = ''
      try { text = readFileSync(full, 'utf8') } catch { skipped.push(entry.rel); continue }
      let count = 0
      matcher.lastIndex = 0
      const next = text.replace(matcher, function () {
        const args = Array.prototype.slice.call(arguments)
        const matched = args[0]
        const groups = args.slice(1, args.length - 2)
        count += 1
        return expandReplaceTemplate(template, useRegex, matched, groups)
      })
      if (!count || next === text) continue
      writeFileAtomic(full, next)
      touched.push({ rel: entry.rel, count })
      total += count
    }
    return { files: touched, total, skipped, truncated: false }
  }

  /**
   * 只替换一处（面板点某一行的「替换」）：读文件 → 只换那一行那一处 → 原子写。
   * target: { rel, line, col }
   */
  const replaceProjectOne = (root, options = {}) => {
    const query = typeof options.query === 'string' ? options.query : ''
    if (!query) throw new MolingError('缺少 query 参数')
    if (query.length > 200) throw new MolingError('查询串太长（上限 200 字符）')
    const target = options.target || {}
    const rel = typeof target.rel === 'string' ? target.rel : ''
    if (!rel) throw new MolingError('缺少目标文件')
    const full = safeResolve(root, rel)
    if (!existsSync(full)) throw new MolingError('文件不存在：' + rel)
    const entry = scan(root).files.filter((item) => item.rel === rel)[0]
    if (!entry || !entry.editable) throw new MolingError('这个文件不允许编辑：' + rel)
    const template = typeof options.replacement === 'string' ? options.replacement : ''
    const useRegex = options.regex === true
    const matcher = buildReplaceMatcher(query, options)
    const text = readFileSync(full, 'utf8')
    const result = replaceOneOccurrence(text, target, matcher, template, useRegex)
    if (result.count > 0) writeFileAtomic(full, result.text)
    return { rel, count: result.count }
  }

  /**
   * 替换串展开：正则模式下支持 `$1..$9` 与 `$&`；非正则模式原样（用户搜 `$1` 就该得到 `$1`）。
   * 与浏览器侧 expandSearchReplace 同语义，这里是宿主侧独立实现。
   */
  const expandReplaceTemplate = (template, useRegex, matched, groups) => {
    const raw = String(template == null ? '' : template)
    if (!useRegex) return raw
    return raw
      .replace(/\$(\d)/g, (whole, digit) => {
        const value = groups && groups[Number(digit) - 1]
        return value == null ? '' : value
      })
      .replace(/\$&/g, matched == null ? '' : matched)
  }

  /** 把一行里的替换算出来（单条替换用：只换指定行列的那一处）。 */
  const replaceOneOccurrence = (text, target, matcher, template, useRegex) => {
    const lines = text.split(/\r\n|\n|\r/)
    const lineIndex = Math.max(1, Number(target && target.line) || 1) - 1
    if (lineIndex >= lines.length) return { text, count: 0 }
    const lineText = lines[lineIndex]
    const wantCol = Math.max(1, Number(target && target.col) || 1) - 1
    matcher.lastIndex = 0
    let hit
    let chosen = null
    while ((hit = matcher.exec(lineText)) !== null) {
      chosen = hit
      if (hit.index >= wantCol) break
      if (hit[0] === '') { matcher.lastIndex += 1 }
    }
    if (!chosen) return { text, count: 0 }
    const groups = chosen.slice(1)
    const insert = expandReplaceTemplate(template, useRegex, chosen[0], groups)
    const nextLine = lineText.slice(0, chosen.index) + insert + lineText.slice(chosen.index + chosen[0].length)
    const next = lines.slice()
    next[lineIndex] = nextLine
    // 用原文档的换行风格拼回去
    const eol = /\r\n/.test(text) ? '\r\n' : '\n'
    return { text: next.join(eol), count: 1 }
  }
  const readBibEntries = (root) => {
    const entries = []
    const seen = new Set()
    const files = scan(root).files.filter((entry) => entry.ext === '.bib' && entry.size <= MAX_TEXT_BYTES)
    for (const file of files) {
      let text = ''
      try { text = readFileSync(join(root, file.rel), 'utf8') } catch { continue }
      // 逐条切：@类型{key, ... } —— 用非贪婪到下一个 @ 或文末，够宽松也不会跨条串味
      const re = /@([A-Za-z]+)\s*\{\s*([^,\s}]+)\s*,([\s\S]*?)(?=\n\s*@|\s*$)/g
      let hit
      while ((hit = re.exec(text)) !== null) {
        const type = String(hit[1] || '').toLowerCase()
        if (type === 'string' || type === 'comment' || type === 'preamble') continue
        const key = hit[2]
        if (!key || seen.has(key)) continue
        seen.add(key)
        const body = hit[3] || ''
        const field = (name) => {
          const m = new RegExp(name + '\\s*=\\s*(?:\\{([^{}]*)\\}|"([^"]*)"|([\\w-]+))', 'i').exec(body)
          if (!m) return ''
          const raw = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]
          return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 160)
        }
        entries.push({
          key,
          type,
          title: field('title'),
          author: field('author'),
          year: field('year'),
          file: file.rel
        })
        if (entries.length >= 2000) return entries
      }
    }
    return entries
  }

  /* ------------------------------------------------------------------ *
   * 全项目引用检查（A 组新增，独立于上面所有逻辑）
   * ------------------------------------------------------------------ */
  const REF_EXT = new Set(['.tex', '.ltx', '.latex'])

  /** 单个文件里的 \label / \ref / \cite / \bibitem（注释行整行跳过）。 */
  const collectRefs = (text) => {
    const out = { labels: [], refs: [], cites: [], bibitems: [] }
    const lines = String(text == null ? '' : text).split('\n')
    const CITE_RE = /\\cite[a-zA-Z]*\*?/
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]
      if (!raw || /^\s*%/.test(raw)) continue
      const line = raw.replace(/(^|[^\\])%.*$/, '$1')
      const re = /\\(label|ref|eqref|pageref|autoref|cref|Cref|nameref|cite[a-zA-Z]*)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g
      let m
      while ((m = re.exec(line)) !== null) {
        const cmd = m[1]
        const keys = String(m[2] || '').split(',').map((one) => one.trim()).filter(Boolean)
        for (const key of keys) {
          const rec = { key, line: i + 1 }
          if (cmd === 'label') out.labels.push(rec)
          else if (CITE_RE.test('\\' + cmd)) out.cites.push(rec)
          else out.refs.push(rec)
        }
      }
      const bi = /\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g
      while ((m = bi.exec(line)) !== null) {
        const key = String(m[1] || '').trim()
        if (key) out.bibitems.push({ key, line: i + 1 })
      }
    }
    return out
  }

  /** 全项目引用检查：三张表对一遍，回「缺定义 / 定义了没引用 / 缺文献」。 */
  const checkRefs = (root) => {
    const snapshot = scan(root)
    const files = snapshot.files.filter((file) => REF_EXT.has(String(file.ext || '').toLowerCase()))
    const labels = []
    const refs = []
    const cites = []
    const scanned = []
    for (const file of files) {
      if (Number(file.size) > MAX_TEXT_BYTES) continue
      let text = ''
      try { text = readFileSync(join(root, file.rel), 'utf8') } catch { continue }
      const one = collectRefs(text)
      scanned.push(file.rel)
      const push = (list, rec) => list.push({ key: rec.key, rel: file.rel, line: rec.line })
      one.labels.forEach((rec) => push(labels, rec))
      one.refs.forEach((rec) => push(refs, rec))
      one.cites.forEach((rec) => push(cites, rec))
    }
    const labelKeys = new Set(labels.map((rec) => rec.key))
    const refKeys = new Set(refs.map((rec) => rec.key))
    const citeKeys = new Set(cites.map((rec) => rec.key))
    let bibKeys = []
    try { bibKeys = readBibEntries(root).map((entry) => entry.key) } catch { bibKeys = [] }
    const bibSet = new Set(bibKeys)
    for (const file of files) {
      let text = ''
      try { if (Number(file.size) > MAX_TEXT_BYTES) continue; text = readFileSync(join(root, file.rel), 'utf8') } catch { continue }
      collectRefs(text).bibitems.forEach((rec) => bibSet.add(rec.key))
    }
    const missingLabels = refs.filter((rec) => !labelKeys.has(rec.key))
    const unusedLabels = labels.filter((rec) => !refKeys.has(rec.key))
    const missingCites = cites.filter((rec) => !bibSet.has(rec.key))
    const unusedBib = bibKeys.filter((key) => !citeKeys.has(key))
    return {
      files: scanned, truncated: snapshot.truncated,
      labels, refs, cites,
      missingLabels, unusedLabels, missingCites, unusedBib,
      counts: {
        files: scanned.length, labels: labels.length, refs: refs.length, cites: cites.length,
        missingLabels: missingLabels.length, unusedLabels: unusedLabels.length,
        missingCites: missingCites.length, unusedBib: unusedBib.length
      }
    }
  }

  /**
   * 把文本原子地写进文件（**先写同目录临时文件 → fsync → rename**）。
   *
   * 为什么不能直接 writeFileSync：
   *   ① 写到一半崩掉/被杀，留下的就是**半截文件** —— 用户见过 \`\\end{frame\` 少一个花括号、
   *      .aux 里 \`\\@bsphack@last{36}\` 只剩孤立的 6，那种残骸会让下一次编译报
   *      \`File ended while scanning use of \\frame\`，看着像"代码写错了"，其实是写盘被打断；
   *   ② 桌面版墨灵TeX 也开着同一份 .tex 时（它自己每 30 秒自动保存一次），两边直接写同一个
   *      inode 会互相覆盖到一半 —— Windows 上还常报 \`ReplaceFile EIO (Win32 32)\`。
   * rename 在同一分区上是原子的：读到的要么是旧整份、要么是新整份，不存在中间态。
   *
   * 临时文件放**同目录**（\`.<名字>.<pid>-<随机>.tmp\`）而不是 tmpdir：跨盘 rename 会退化成
   * 复制+删除，那又变回非原子了。收尾在 finally 里删，失败也不留垃圾。
   */
  const writeFileAtomic = (full, content) => {
    const dir = dirname(full)
    const base = basename(full)
    const tmp = join(dir, `.${base}.${process.pid}-${createHash('sha1').update(String(Date.now()) + Math.random()).digest('hex').slice(0, 8)}.tmp`)
    let fd = -1
    try {
      fd = openSync(tmp, 'w')
      const bytes = Buffer.from(content, 'utf8')
      let written = 0
      // writeSync 对普通文件一般一次写完，但理论上允许短写；写不满就接着写，别留半截。
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written)
      try { fsyncSync(fd) } catch { /* 有的文件系统不给 fsync，容忍 */ }
      closeSync(fd)
      fd = -1
      renameSync(tmp, full)
    } catch (error) {
      if (fd >= 0) { try { closeSync(fd) } catch { /* 已经关掉了 */ } }
      try { unlinkSync(tmp) } catch { /* 没建出来或已被清掉 */ }
      const code = error && error.code ? String(error.code) : ''
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'EEXIST') {
        throw new MolingError(`写不进去：${base} 正被别的程序占用（${code}）。` +
          '桌面版墨灵TeX / 其它编辑器如果正开着这个文件，先关掉或先保存，再重试。', 'busy')
      }
      if (code === 'ENOSPC') throw new MolingError('磁盘空间不足，写不进去', 'no-space')
      throw new MolingError(`写文件失败（${code || error?.message || error}）`, 'write-failed')
    }
  }

  /**
   * 写文本文件。
   *
   * `baseMtime`（可选）= 面板载入/上次保存时记下的 mtime。传了就做**乐观并发检查**：
   * 磁盘上的 mtime 跟它不一致 = 这期间别的程序（最典型是桌面版墨灵TeX 的 30 秒自动保存）
   * 改过这个文件，直接覆盖就等于把别人的改动吃掉 —— 所以先回 409 `conflict`，
   * 让面板把"磁盘版本变了"这件事说出来；用户确认要覆盖时带 `force: true` 再来一次。
   *
   * 为什么这比"检测到就静默覆盖"好：用户报过「我写入成功、你那边看还是原样（回滚）」，
   * 根因就是一边拿着旧缓冲区写盘、另一边也写盘，谁最后写谁赢，而且没人知道发生过。
   */
  const writeTextFile = (root, relPath, content, options = {}) => {
    if (typeof content !== 'string') throw new MolingError('缺少 content')
    const full = safeResolve(root, relPath)
    const ext = extname(full).toLowerCase()
    if (!TEXT_EXT.has(ext)) throw new MolingError(`不支持写入的类型：${ext || '(无后缀)'}`)
    if (!existsSync(dirname(full))) mkdirSync(dirname(full), { recursive: true })

    const baseMtime = Number(options.baseMtime)
    const force = options.force === true
    let diskMtime = 0
    try { diskMtime = statSync(full).mtimeMs } catch { diskMtime = 0 }   // 新文件：0，不拦
    if (!force && baseMtime > 0 && diskMtime > 0 && Math.abs(diskMtime - baseMtime) > 1) {
      throw new MolingError(
        `${basename(full)} 在磁盘上已被别的程序改过（可能桌面版墨灵TeX 正在自动保存）。` +
        '为避免把对方的改动吃掉，这次没有写入：确认要覆盖就再点一次保存。', 'conflict')
    }

    writeFileAtomic(full, content)
    const info = statSync(full)
    return {
      path: full,
      rel: relative(root, full).split(sep).join('/'),
      bytes: info.size,
      mtime: info.mtimeMs
    }
  }

  /* ------------------------------------------------------------------ *
   * 文件树右键：新建 / 重命名 / 删除 / 复制 / 粘贴
   *
   * 安全边界与其它端点一致：路径一律过 safeResolve（必须落在 root 之内）。
   * 删除只删**单个文件或空目录**：递归删一棵树风险太大，用户手一滑就是整个项目没了，
   * 真想删大目录请到资源管理器里做。删除前也不做"回收站"，直接 unlink —— 所以面板侧
   * 必须弹确认框（前端已有 confirm）。
   * ------------------------------------------------------------------ */

  /** 新建文件（已存在则报错，不静默覆盖）。 */
  const createFile = (root, relPath, content) => {
    const full = safeResolve(root, relPath)
    if (existsSync(full)) throw new MolingError('同名文件或目录已存在：' + relPath, 'exists')
    const ext = extname(full).toLowerCase()
    if (!TEXT_EXT.has(ext)) throw new MolingError(`不支持新建的类型：${ext || '(无后缀)'}`)
    if (!existsSync(dirname(full))) mkdirSync(dirname(full), { recursive: true })
    writeFileAtomic(full, typeof content === 'string' ? content : '')
    const info = statSync(full)
    return { path: full, rel: relative(root, full).split(sep).join('/'), bytes: info.size, mtime: info.mtimeMs }
  }

  /** 新建目录（已存在则报错）。 */
  const createDir = (root, relPath) => {
    const full = safeResolve(root, relPath)
    if (existsSync(full)) throw new MolingError('同名文件或目录已存在：' + relPath, 'exists')
    mkdirSync(full, { recursive: true })
    return { path: full, rel: relative(root, full).split(sep).join('/') }
  }

  /** 重命名 / 移动（同一 root 之内）。目标已存在则报错，不覆盖。 */
  const renamePath = (root, fromRel, toRel) => {
    const from = safeResolve(root, fromRel)
    const to = safeResolve(root, toRel)
    if (!existsSync(from)) throw new MolingError('要重命名的东西不存在：' + fromRel, 'missing')
    if (existsSync(to)) throw new MolingError('目标已存在：' + toRel, 'exists')
    if (!existsSync(dirname(to))) mkdirSync(dirname(to), { recursive: true })
    renameSync(from, to)
    return {
      from: relative(root, from).split(sep).join('/'),
      rel: relative(root, to).split(sep).join('/')
    }
  }

  /**
   * 删除单个文件，或**空**目录。
   * 非空目录一律拒绝并说清楚 —— 见上面注释：不做递归删除。
   */
  const removePath = (root, relPath) => {
    const full = safeResolve(root, relPath)
    if (!existsSync(full)) throw new MolingError('要删除的东西不存在：' + relPath, 'missing')
    const info = statSync(full)
    if (info.isDirectory()) {
      const children = readdirSync(full)
      if (children.length > 0) {
        throw new MolingError(`目录不是空的（${children.length} 项），这里只删空目录：` + relPath, 'not-empty')
      }
      rmdirSync(full)
      return { rel: relative(root, full).split(sep).join('/'), kind: 'dir' }
    }
    unlinkSync(full)
    return { rel: relative(root, full).split(sep).join('/'), kind: 'file', bytes: info.size }
  }

  /* ------------------------------------------------------------------ *
   * PDF 目录（书签）
   *
   * 数据来源两处，缺一不可：
   *   ① **.out**（hyperref 产物，与 tex/PDF 同目录同基名）：层级、标题、命名目标。
   *      标题是八进制转义的 UTF-16BE（开头 \376\377 是 BOM），要自己解码。
   *   ② **pdfinfo -dests**：命名目标 → 页码。pdftoppm / pdfinfo 都在，不额外依赖。
   * 只有 ② 没有 ① 时，标题只能显示 Outline0.1.2 这种内部名 —— 那就当没有目录，
   * 免得给用户一串看不懂的东西。
   * ------------------------------------------------------------------ */

  /** 把 hyperref .out 里的八进制转义串解回正常字符串（\376\377 开头的按 UTF-16BE）。 */
  const decodePdfOutString = (raw) => {
    const bytes = []
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (ch !== '\\') { bytes.push(ch.charCodeAt(0) & 0xff); continue }
      const oct = raw.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; continue }
      if (ch === '\\' && raw[i + 1] === '\\') { bytes.push(0x5c); i += 1; continue }
      bytes.push(ch.charCodeAt(0) & 0xff)
    }
    const buf = Buffer.from(bytes)
    // FE FF = UTF-16BE BOM
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      const body = buf.slice(2)
      let out = ''
      for (let i = 0; i + 1 < body.length; i += 2) out += String.fromCharCode((body[i] << 8) | body[i + 1])
      return out
    }
    return buf.toString('utf8')
  }

  /** 解析 .out 里的 \BOOKMARK 行 → [{ level, title, dest, parent }] */
  const parsePdfOutFile = (text) => {
    const rows = []
    // 第二对方括号里装的是命名目标的**父引用**：真 hyperref 输出是 `[0][-]`（根节点）或
    // `[1][section.1]`。原来这里写死成 `\[\]`（要求空括号）→ 一条都匹配不上，
    // 于是「明明有同名 main.out」却显示没有目录（用户 2026-12-06 报的这个 bug）。
    const line = /\\BOOKMARK\s+\[(\d+)\]\[[^\]]*\]\{([^}]*)\}\{((?:\\.|[^}])*)\}\{([^}]*)\}/g
    let hit
    while ((hit = line.exec(String(text || ''))) !== null) {
      const title = decodePdfOutString(hit[3]).trim()
      if (!title) continue
      rows.push({
        level: Number(hit[1]) || 1,
        dest: hit[2],
        title,
        parent: hit[4]
      })
    }
    return rows
  }

  /** 解析 pdfinfo -dests 的输出 → 命名目标 → 页码（1 起）。 */
  const parseDestsOutput = (text) => {
    const map = {}
    const line = /^\s*(\d+)\s+\[\s+[A-Za-z]+[^\]]*\]\s+"([^"]*)"/gm
    let hit
    while ((hit = line.exec(String(text || ''))) !== null) {
      const page = Number(hit[1])
      if (page > 0) map[hit[2]] = page
    }
    return map
  }

  /**
   * 取某个 PDF 的目录（书签）。
   * 返回 [{ level, title, page }]，按文档顺序；没有目录就返回空数组（不报错）。
   */
  const readPdfOutline = async (full) => {
    const info = await readPdfInfo(full)
    const pages = info.pages || 0
    const base = full.replace(/\.pdf$/i, '')
    let outText = ''
    try { outText = readFileSync(base + '.out', 'utf8') } catch { outText = '' }
    const marks = parsePdfOutFile(outText)
    if (!marks.length) return { pages, entries: [] }

    // 命名目标 → 页码：pdfinfo -dests 是唯一能拿到页码的现成工具
    const map = {}
    const tool = popplerTool('pdfinfo')
    if (tool) {
      const result = await runProcess(tool, ['-dests', full], { timeoutMs: 20000 })
      if (result.code === 0) Object.assign(map, parseDestsOutput(result.stdout || ''))
    }
    const entries = []
    for (const mark of marks) {
      // 页码：优先自己的 dest，其次父节点（hyperref 里 frame 的 dest 常常指向父 section）
      let page = map[mark.dest] || (mark.parent ? map[mark.parent] : 0) || 0
      entries.push({ level: mark.level, title: mark.title, page })
    }
    return { pages, entries }
  }

  /**
   * 读 PDF。`meta: true` 只回元信息（不传 base64）——面板走「降分辨率图片」预览时
   * 根本不需要整份 PDF 进内存，48MB 的 PDF 转成 base64 是 64MB 的字符串，白花时间。
   */
  const readPdf = (root, relPath, options = {}) => {
    const meta = options.meta === true
    const full = safeResolve(root, relPath)
    if (!isFile(full) || extname(full).toLowerCase() !== '.pdf') throw new MolingError('PDF 不存在')
    const size = statSync(full).size
    if (size > MAX_PDF_BYTES) throw new MolingError(`PDF 过大（${size} 字节）`)
    const base = {
      abs: full,
      rel: relative(root, full).split(sep).join('/'),
      name: basename(full),
      bytes: size,
      mtime: statSync(full).mtimeMs
    }
    if (meta) return base
    return { ...base, base64: readFileSync(full).toString('base64') }
  }

  /**
   * 内置模板清单（lib/templates/index.json）。
   * 读不到就当"没有模板"——旧版本安装包或裁剪过的分发不该让启动页整块崩掉。
   */
  const templateIndex = () => {
    const file = join(TEMPLATES_DIR, 'index.json')
    if (!isFile(file)) return { templates: [], categories: [] }
    let parsed = null
    try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { parsed = null }
    const templates = Array.isArray(parsed?.templates) ? parsed.templates : []
    // 分类按模板里出现的先后顺序去重（index.json 已按桌面版导航排好）
    const categories = []
    for (const item of templates) {
      const name = typeof item?.category === 'string' ? item.category : ''
      if (name && !categories.includes(name)) categories.push(name)
    }
    return { templates, categories }
  }

  /** 模板文件清单：以 index.json 为准（不现场扫盘，避免把 .git 之类的东西也带出来）。 */
  const templateFiles = (item) => {
    const files = Array.isArray(item?.files) ? item.files.filter((rel) => typeof rel === 'string' && rel) : []
    return files.map((rel) => {
      // 只允许模板目录内的相对路径：`..` / 绝对路径一律挡掉
      const full = resolve(TEMPLATES_DIR, item.id, rel)
      if (!isUnder(join(TEMPLATES_DIR, item.id), full) || full === join(TEMPLATES_DIR, item.id)) {
        throw new MolingError(`模板文件路径非法：${rel}`)
      }
      return { rel: rel.split('\\').join('/'), full }
    })
  }

  /**
   * 按模板把一个新项目落地到 root 下。
   *   · 目标目录**非空** → 一律落到 `<root>/<模板id>[-n]/`，绝不把模板文件散进
   *     用户已有的项目里（踩过的坑：往一个有论文的目录里导模板，cls/sty/figures/
   *     全散在根上，还顺带一个 main.tex 抢走"进项目自动打开"的位置）
   *   · 空目录 → 直接落在 root 本身（用户选的就是它，别多套一层）
   *   · 模板文件按相对路径逐字节拷贝（cls/sty/图片都是二进制安全的）
   * 返回落地后的实际根目录、主文件名与写出的文件清单。
   */
  const useTemplate = (root, templateId) => {
    const { templates } = templateIndex()
    const item = templates.find((entry) => entry?.id === templateId)
    if (!item) throw new MolingError(`没有这个模板：${templateId || '(空)'}`)
    const files = templateFiles(item)
    if (files.length === 0) throw new MolingError(`模板 ${item.id} 没有文件清单`)

    // 目录里已经有东西（用户自己的项目、之前导入的残留）→ 换到一个干净的 <模板id> 子目录
    let occupied = false
    try { occupied = readdirSync(root).length > 0 } catch { occupied = false }
    let target = root
    let main = item.main || 'main.tex'
    if (occupied) {
      let name = item.id
      let index = 2
      while (existsSync(join(root, name))) { name = `${item.id}-${index}`; index += 1 }
      target = join(root, name)
    }
    mkdirSync(target, { recursive: true })

    const created = []
    for (const file of files) {
      if (!isFile(file.full)) throw new MolingError(`模板文件缺失：${item.id}/${file.rel}`)
      const dest = join(target, file.rel)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(file.full, dest)
      created.push(file.rel)
    }
    return {
      template: { id: item.id, name: item.name, category: item.category, engine: item.engine },
      root: target,
      main,
      files: created
    }
  }

  /** 面板操作表：与传输无关；抛 MolingError 表示业务失败。 */
  const endpoints = {
    ping() {
      const allowed = allowedRoots()
      return { api: API_PREFIX, defaultRoot: allowed[0] || null, allowedRoots: allowed }
    },

    status(_payload, signal) {
      return texStatus(signal)
    },

    workspaces() {
      const allowed = allowedRoots()
      return {
        workspaces: workspacesView(),
        openedRoots: [...openedRoots],
        allowedRoots: allowed,
        defaultRoot: allowed[0] || null
      }
    },

    /** 显式登记一个目录（面板「打开目录…」）。 */
    'open-root'(payload) {
      const requested = typeof payload?.root === 'string' ? payload.root.trim() : ''
      if (!requested) throw new MolingError('缺少 root 参数')
      const full = resolve(requested)
      if (!existsSync(full) || !isDirectory(full)) throw new MolingError(`目录不存在或不是目录：${full}`)
      openedRoots.add(full)
      return { root: full, allowedRoots: allowedRoots(), workspaces: workspacesView() }
    },

    /**
     * 显式打开单个文件（面板「打开文件…」）：把所在目录登记为允许根并返回内容，
     * 于是"灵活加载"不必先有工作区。
     */
    'open-file'(payload) {
      const requested = typeof payload?.path === 'string' ? payload.path.trim().replace(/^"(.*)"$/, '$1') : ''
      if (!requested) throw new MolingError('缺少 path 参数')
      let full = resolve(requested)
      if (!existsSync(full) && !extname(full) && existsSync(`${full}.tex`)) full = `${full}.tex`
      if (!isFile(full)) throw new MolingError(`文件不存在：${full}`)
      const root = dirname(full)
      openedRoots.add(root)
      return { root, file: readTextFile(root, basename(full)), allowedRoots: allowedRoots(), workspaces: workspacesView() }
    },

    tree(payload) {
      const root = acceptRoot(payload?.root)
      const result = scan(root)
      return {
        root,
        count: result.files.length,
        total: result.total,
        skipped: result.skipped,
        truncated: result.truncated,
        files: result.files,
        tree: result.tree
      }
    },

    'read-file'(payload) {
      const root = acceptRoot(payload?.root)
      return readTextFile(root, payload?.path)
    },

    'write-file'(payload) {
      const root = acceptRoot(payload?.root)
      return writeTextFile(root, payload?.path, payload?.content, {
        baseMtime: payload?.baseMtime,
        force: payload?.force === true
      })
    },

    /* 文件树右键的四个动作（新建 / 重命名 / 删除 / 复制）——面板「文件树」抽屉用 */
    'new-file'(payload) {
      const root = acceptRoot(payload?.root)
      return createFile(root, payload?.path, payload?.content)
    },

    'new-dir'(payload) {
      const root = acceptRoot(payload?.root)
      return createDir(root, payload?.path)
    },

    'rename-path'(payload) {
      const root = acceptRoot(payload?.root)
      return renamePath(root, payload?.from, payload?.to)
    },

    'remove-path'(payload) {
      const root = acceptRoot(payload?.root)
      return removePath(root, payload?.path)
    },

    'copy-path'(payload) {
      const root = acceptRoot(payload?.root)
      const from = safeResolve(root, payload?.from)
      const to = safeResolve(root, payload?.to)
      if (!existsSync(from)) throw new MolingError('要复制的东西不存在：' + payload?.from, 'missing')
      if (existsSync(to)) throw new MolingError('目标已存在：' + payload?.to, 'exists')
      if (!existsSync(dirname(to))) mkdirSync(dirname(to), { recursive: true })
      // 目录也能复制（递归），但文件树右键里我们只对文件提供"复制"
      if (isDirectory(from)) {
        let count = 0
        const walkCopy = (src, dst) => {
          mkdirSync(dst, { recursive: true })
          for (const entry of readdirSync(src, { withFileTypes: true })) {
            const s = join(src, entry.name)
            const d = join(dst, entry.name)
            if (entry.isDirectory()) walkCopy(s, d)
            else { copyFileSync(s, d); count += 1 }
          }
        }
        walkCopy(from, to)
        return { rel: relative(root, to).split(sep).join('/'), kind: 'dir', files: count }
      }
      copyFileSync(from, to)
      return { rel: relative(root, to).split(sep).join('/'), kind: 'file' }
    },

    /**
     * 主文档查询（v2.0.2，只读）：给定项目根与一个 tex，回它该编的主文档
     * 以及它对应的 \include 目标（按章快速编译用）。算不出来时两个字段都是空串。
     */
    'main-tex'(payload) {
      const root = acceptRoot(payload?.root)
      const rel = String(payload?.file || '').replace(/\\/g, '/')
      const mainRel = findMainTex(root, rel)
      let scope = ''
      if (mainRel && rel && mainRel.toLowerCase() !== rel.toLowerCase()) {
        const mainText = readFileSync(join(root, mainRel), 'utf8')
        const entry = resolveIncludeFor(mainRel, rel, mainText)
        scope = entry && entry.kind === 'include' ? entry.target : ''
      }
      return { mainRel, scope }
    },

    /* 全项目替换（v2.0.2 起）：把搜索结果批量写到磁盘上，跟面板内的「文档内替换」互不相干。 */

    /** 全部替换：扫所有命中文件，逐个原子写盘。 */
    'replace-all'(payload) {
      const root = acceptRoot(payload?.root)
      return replaceProject(root, payload || {})
    },

    /** 只替换一处（点面板某一行）：按 {rel,line,col} 定位后单点替换。 */
    'replace-one'(payload) {
      const root = acceptRoot(payload?.root)
      return replaceProjectOne(root, payload || {})
    },

    /** 全项目搜索：一次请求回全部命中（面板「在项目里找」）。 */
    search(payload) {
      const root = acceptRoot(payload?.root)
      return searchProject(root, payload || {})
    },

    /**
     * 项目里所有 .bib 的文献条目（`\cite{` 补全用）。
     * 面板原来只扫当前文档的 `\bibitem`，用 BibTeX 的项目一个都补不出来。
     * 解析刻意写得宽松：只要 `@类型{key,` 就算一条，title/author/year 有就带上（给补全弹窗做副标题）。
     */
    bib(payload) {
      const root = acceptRoot(payload?.root)
      return { entries: readBibEntries(root) }
    },


    /* --- Git（v1.1.11）：改动痕迹 / 推送同步 / 提交历史 ------------------- */

    /** 这个目录是不是 git 仓库（顺带给出分支与 git 路径，面板据此启用/禁用按钮）。 */
    'git-repo'(payload, signal) {
      const root = acceptRoot(payload?.root)
      return gitRepoInfo(root, signal)
    },

    /**
     * 一次给出面板顶部要的全部东西：分支、领先/落后、改动文件列表。
     * 只读，不写盘、不改索引。
     */
    'git-status'(payload, signal) {
      const root = acceptRoot(payload?.root)
      return gitRepoInfo(root, signal).then(async (info) => {
        if (!info.isRepo) return Object.assign({}, info, { files: [], ahead: 0, behind: 0, upstream: '' })
        const status = await runGit(root, ['status', '--porcelain=v1', '-z'], { signal })
        const files = status.code === 0 ? parseGitStatus(status.stdout) : []
        // 领先/落后：没有 upstream 时 rev-list 会报错，这里吞掉当 0/0
        const counts = await runGit(root, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { signal })
        let behind = 0
        let ahead = 0
        let upstream = ''
        if (counts.code === 0) {
          const pieces = String(counts.stdout || '').trim().split(/\s+/)
          behind = Number(pieces[0]) || 0
          ahead = Number(pieces[1]) || 0
          const up = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { signal })
          if (up.code === 0) upstream = String(up.stdout || '').trim()
        }
        return Object.assign({}, info, {
          files,
          ahead,
          behind,
          upstream,
          dirty: files.length > 0,
          notice: status.code === 0 ? '' : gitFailure(status, '读改动')
        })
      })
    },

    /** 单个文件的 diff 文本（staged:true 看暂存区，false 看工作区；untracked 直接回内容）。 */
    'git-diff'(payload, signal) {
      const root = acceptRoot(payload?.root)
      const rel = String(payload?.rel || '').trim()
      if (!rel) throw new MolingError('缺少 rel 参数')
      const target = resolve(root, rel)
      if (!isUnder(root, target)) throw new MolingError('路径越界')
      const staged = payload?.staged === true
      return runGit(root, ['diff', '--no-color', '--no-ext-diff', staged ? '--cached' : '', '--', rel].filter(Boolean), { signal, timeoutMs: 30000 })
        .then((result) => {
          if (result.code !== 0) throw new MolingError(gitFailure(result, '读 diff') || '读 diff 失败', 'git-failed')
          const text = String(result.stdout || '')
          // 新文件（untracked）没有 diff：直接把内容当全增行，面板一样能看
          if (!text.trim() && existsSync(target) && isFile(target) && statSync(target).size <= MAX_TEXT_BYTES) {
            const content = readFileSync(target, 'utf8')
            return { rel, staged: false, untracked: true, text: content.split('\n').map((line) => '+' + line).join('\n') }
          }
          return { rel, staged, untracked: false, text }
        })
    },

    /** 最近的提交历史（默认 30 条）。 */
    'git-log'(payload, signal) {
      const root = acceptRoot(payload?.root)
      const limit = clampInt(payload?.limit, 1, 200, 30)
      return runGit(root, // %p = 父提交（空格分隔，根提交为空）：只有它能判出 Merge，用来画空心环 + Merge 标签
        ['log', '-n', String(limit), '--date=format:%m-%d %H:%M', '--pretty=format:%h%x09%ad%x09%p%x09%an%x09%s'], { signal })
        .then((result) => {
          if (result.code !== 0) {
            // 空仓库（还没有第一个提交）不算错误，回空列表 + 一句提示
            const detail = String(result.stderr || '')
            if (/does not have any commits yet|unknown revision|ambiguous argument/i.test(detail)) {
              return { commits: [], notice: '这个仓库还没有提交' }
            }
            throw new MolingError(gitFailure(result, '读提交历史') || '读提交历史失败', 'git-failed')
          }
          return { commits: parseGitLog(result.stdout), notice: '' }
        })
    },

    /** 某次提交改动了哪些文件（git show --stat 的机器可读版）。 */
    'git-show'(payload, signal) {
      const root = acceptRoot(payload?.root)
      const hash = String(payload?.hash || '').trim()
      if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) throw new MolingError('提交号不合法')
      return runGit(root, ['show', '--name-status', '--pretty=format:%h%x09%ad%x09%s', '--date=format:%m-%d %H:%M', hash], { signal })
        .then((result) => {
          if (result.code !== 0) throw new MolingError(gitFailure(result, '读提交') || '读提交失败', 'git-failed')
          const lines = String(result.stdout || '').split('\n')
          const head = lines.shift() || ''
          const files = []
          for (const line of lines) {
            const cut = line.split('\t')
            if (cut.length < 2) continue
            files.push({ status: cut[0], rel: cut.slice(1).join('/').split('\\').join('/') })
          }
          return { hash, head, files }
        })
    },

    /** 本地分支清单（面板顶部下拉用）。 */
    'git-branches'(payload, signal) {
      const root = acceptRoot(payload?.root)
      // 注意：git branch --format 不认 %x09（那是 pretty 格式的转义），这里传真正的制表符
      return runGit(root, ['branch', '--format=%(HEAD)%(refname:short)\t%(upstream:short)'], { signal })
        .then((result) => {
          if (result.code !== 0) throw new MolingError(gitFailure(result, '读分支') || '读分支失败', 'git-failed')
          const rows = String(result.stdout || '').split('\n').map((line) => {
            const cut = line.split('\t')
            const name = (cut[0] || '').replace(/^\*/, '').trim()
            if (!name) return null
            return { name, current: line.charAt(0) === '*', upstream: (cut[1] || '').trim() }
          }).filter(Boolean)
          return { branches: rows }
        })
    },

    /** 把改动全部加进暂存区（相当于 git add -A）。同步前要提交，提交前要暂存。 */
    'git-stage-all'(payload, signal) {
      const root = acceptRoot(payload?.root)
      return runGit(root, ['add', '-A'], { signal, timeoutMs: 30000 }).then((result) => {
        const failure = gitFailure(result, '暂存改动')
        return { ok: !failure, message: failure || '已暂存全部改动' }
      })
    },

    /**
     * 提交暂存区（git commit -m）。
     * 没有暂存内容时 git 会以 1 退出并说 nothing to commit —— 那不是错误，回 { empty: true }。
     */
    'git-commit'(payload, signal) {
      const root = acceptRoot(payload?.root)
      const message = String(payload?.message || '').trim()
      if (!message) throw new MolingError('提交信息不能为空')
      if (message.length > 4000) throw new MolingError('提交信息太长（>4000 字）')
      // 先 git add -A（把改动全放进暂存区）再 commit —— 面板只调这一个端点，
      // 少一个调用就少一个「宿主是旧版 → 未知端点」的失败点。
      return runGit(root, ['add', '-A'], { signal, timeoutMs: 30000 }).then((stage) => {
        const stageFailure = gitFailure(stage, '暂存改动')
        if (stageFailure) return { ok: false, empty: false, message: stageFailure }
        return runGit(root, ['commit', '-m', message], { signal, timeoutMs: 30000 })
      }).then((result) => {
        const output = String(result.stdout || '') + String(result.stderr || '')
        if (result.code !== 0 && /nothing to commit|no changes added to commit|nothing added to commit/i.test(output)) {
          return { ok: true, empty: true, message: '没有要提交的改动' }
        }
        const failure = gitFailure(result, '提交')
        return { ok: !failure, empty: false, message: failure || '已提交' }
      })
    },

    /**
     * 只 fetch（只读网络操作）：把远端的新提交拉到本地跟踪引用，
     * 之后 git-status 的 ↑领先 / ↓落后 才是最新的。
     * 面板打开时定时调它（VS Code 也是这么做的）。
     */
    'git-fetch'(payload, signal) {
      const root = acceptRoot(payload?.root)
      return runGit(root, ['-c', 'http.sslVerify=false', 'fetch', '--prune'], { signal, timeoutMs: 90000 })
        .then((result) => {
          const failure = gitFailure(result, '刷新远端状态')
          return {
            ok: !failure,
            message: failure || '已刷新远端状态',
            stdout: String(result.stdout || '').slice(0, 2000),
            stderr: String(result.stderr || '').slice(0, 2000)
          }
        })
    },

    /** 推送。默认带 -c http.sslVerify=false：本机 TLS 证书链校验失败，不加必崩。 */
    'git-push'(payload, signal) {
      const root = acceptRoot(payload?.root)
      const args = ['-c', 'http.sslVerify=false', 'push']
      const upstream = String(payload?.upstream || '').trim()
      if (!upstream) args.push('--set-upstream', 'origin', 'HEAD')
      return runGit(root, args, { signal, timeoutMs: 90000 }).then((result) => {
        const failure = gitFailure(result, '推送')
        return { ok: !failure, message: failure || '已推送', stdout: String(result.stdout || '').slice(0, 4000), stderr: String(result.stderr || '').slice(0, 4000) }
      })
    },

    /** 同步 = 先拉（默认 --rebase，保持历史线性）再推。两步都回执，中途失败停下。 */
    'git-sync'(payload, signal) {
      const root = acceptRoot(payload?.root)
      // 同步 = 把本地改动**先提交**再拉再推。
      // 原来只有 pull + push：未提交的改动不会被 push 带走，用户在 Overleaf 上就看不到更新
      // （用户 2026-12-01 反馈「单击同步之后 overleaf 并没有同步更新」就是这条）。
      const pullArgs = ['-c', 'http.sslVerify=false', 'pull', '--rebase', '--autostash']
      const commitMessage = String(payload?.message || '').trim() || ('同步：' + new Date().toISOString().slice(0, 16).replace('T', ' '))
      return runGit(root, ['add', '-A'], { signal, timeoutMs: 30000 }).then((stage) => {
        const stageFailure = gitFailure(stage, '暂存改动')
        if (stageFailure) return { ok: false, step: 'stage', message: stageFailure }
        return runGit(root, ['commit', '-m', commitMessage], { signal, timeoutMs: 30000 })
      }).then((commit) => {
        const output = String(commit.stdout || '') + String(commit.stderr || '')
        if (commit.code !== 0 && !/nothing to commit|no changes added to commit|nothing added to commit/i.test(output)) {
          return { ok: false, step: 'commit', message: gitFailure(commit, '提交') }
        }
        return runGit(root, pullArgs, { signal, timeoutMs: 90000 })
      }).then((pull) => {
        const pullFailure = gitFailure(pull, '拉取')
        if (pullFailure) {
          return { ok: false, step: 'pull', message: pullFailure, stdout: String(pull.stdout || '').slice(0, 4000), stderr: String(pull.stderr || '').slice(0, 4000) }
        }
        return runGit(root, ['-c', 'http.sslVerify=false', 'push', '--set-upstream', 'origin', 'HEAD'], { signal, timeoutMs: 90000 })
          .then((push) => {
            const pushFailure = gitFailure(push, '推送')
            return {
              ok: !pushFailure,
              step: 'push',
              message: pushFailure || '已同步',
              pullStdout: String(pull.stdout || '').slice(0, 2000),
              stdout: String(push.stdout || '').slice(0, 4000),
              stderr: String(push.stderr || '').slice(0, 4000)
            }
          })
      })
    },

    /** 切换分支（工作区有未提交改动时 git 自己会拒绝，原样把原因回给面板）。 */
    'git-switch'(payload, signal) {
      const root = acceptRoot(payload?.root)
      const branch = String(payload?.branch || '').trim()
      if (!branch || /[\s~^:?*\[\\]/.test(branch) || branch.startsWith('-')) throw new MolingError('分支名不合法')
      return runGit(root, ['switch', branch], { signal, timeoutMs: 30000 }).then((result) => {
        const failure = gitFailure(result, '切换分支')
        return { ok: !failure, message: failure || ('已切到 ' + branch) }
      })
    },

    /* --- A 组新增：全项目引用检查 ----------------------------------------- */

    refcheck(payload) {
      const root = acceptRoot(payload?.root)
      return checkRefs(root)
    },

    /**
     * 内置模板清单（启动页「模板」区用）。
     * 只回元数据与文件清单，**不回内容** —— 模板合计 1.1 MB，逐个传会让首屏变慢；
     * 内容在 `use-template` 落地时由宿主直接从磁盘拷。
     */
    templates() {
      const { templates, categories } = templateIndex()
      return {
        templates: templates.map((item) => ({
          id: item.id,
          name: item.name,
          category: item.category,
          engine: item.engine,
          description: item.description,
          accent: item.accent,
          layout: item.layout,
          main: item.main || 'main.tex',
          files: Array.isArray(item.files) ? item.files.length : 0,
          bytes: Number(item.bytes) || 0
        })),
        categories
      }
    },

    /**
     * 按模板落地一个新项目：把模板文件（主 tex + cls/sty/图片）拷进 root。
     * 目标里已有 main.tex 时自动换到 `<root>/<模板id>[-n]/`，不覆盖已有项目。
     */
    'use-template'(payload) {
      const root = acceptRoot(payload?.root)
      return useTemplate(root, payload?.template)
    },

    /**
     * 外部改动探测（面板「大模型改了 tex → 编辑区自动刷新」的轮询接口）：
     *   {root, paths:[rel…]} → {entries:{rel:{mtime,size,exists}}, dirs:'<目录指纹>'}
     * 只 stat 不读内容：N 次 statSync + 一次目录指纹，比整棵 tree 轻得多。
     * `dirs` 负责「新建/删除/重命名」（按目录里的名字表算，不依赖 mtime 粒度），
     * `entries` 负责已打开文件的内容改动。
     * 越界或不存在的路径回 exists:false，不让一个坏路径把整轮轮询掀翻。
     */
    stat(payload) {
      const root = acceptRoot(payload?.root)
      const wanted = Array.isArray(payload?.paths) ? payload.paths.slice(0, 64) : []
      const entries = {}
      for (const rel of wanted) {
        if (typeof rel !== 'string' || rel.length === 0) continue
        let full = null
        try { full = safeResolve(root, rel) } catch { full = null }
        let info = null
        if (full) { try { info = statSync(full) } catch { info = null } }
        entries[rel] = info && info.isFile()
          ? { exists: true, mtime: info.mtimeMs, size: info.size }
          : { exists: false, mtime: 0, size: 0 }
      }
      return { entries, dirs: dirFingerprint(root) }
    },

    /**
     * 编译（v2.0.2 起支持多文件工程）。
     *
     * payload 新增两个可选字段（不传时行为与以前**完全一致**）：
     *   scope   —— 按章快速编译的目标（\include 的路径，如 content/chap02）
     *   file    —— 用户当前看的 tex；若它是子文件，会自动改编主文档
     * 返回里多一个 compiledFile：真正被编译的那个相对路径（面板据此显示与关联 PDF）。
     */
    async compile(payload, signal) {
      const root = acceptRoot(payload?.root)
      const requested = safeResolve(root, payload?.file)
      if (!isFile(requested)) throw new MolingError(`源文件不存在：${requested}`)
      const requestedRel = relative(root, requested).split(sep).join('/')
      // 多文件工程：用户可能正看着 content/chap02.tex —— 那不是文档根，
      // 单编必报 \chapter 未定义。这里统一换成主文档（找不到主文档才退回原文件）。
      const mainRel = findMainTex(root, requestedRel)
      const target = mainRel ? safeResolve(root, mainRel) : requested
      const compiledRel = relative(root, target).split(sep).join('/')
      // 子文件自动按章编译：用户正在改 content/chap02.tex，就只排那一章（快 2~3 倍）。
      // 在 main.tex 里点编译则 scope 为空 → 全量，语义清楚。
      let autoScope = ''
      let scopeKind = ''
      if (compiledRel !== requestedRel) {
        try {
          const mainText = readFileSync(target, 'utf8')
          const entry = resolveIncludeFor(compiledRel, requestedRel, mainText)
          if (entry) {
            scopeKind = entry.kind
            // 只有 \include 才受 \includeonly 管辖；\input 注入没效果，硬编一份残缺 PDF 反而误导
            autoScope = entry.kind === 'include' ? entry.target : ''
          }
        } catch { autoScope = '' }
      }
      // 按章快速编译：用 **LaTeX 标准的 \includeonly**，对任何多文件工程都成立，
      // 不依赖项目里有任何自定义宏（H_博士毕业论文 那套 QuickBuildScope 只是它自己的封装）。
      let extraDefs = ''
      const scope = String(payload?.scope || autoScope || '').replace(/\\/g, '/').trim()
      if (scope) {
        extraDefs = '\\includeonly{' + scope + '}'
      }
      // 方案A（用户要求）：按章编子文件时，把输出 jobname 换成子文件基名，
      // 产物变成 <主文档目录>/<子文件基名>.pdf（如 chap02.pdf），不再覆盖 main.pdf。
      // 只在「确实按章编子文件」时生效；主文档本身（scope 空 / 就是它）不受影响。
      let jobname = ''
      if (scope && compiledRel !== requestedRel) {
        jobname = basename(requestedRel, extname(requestedRel))
      }
      const env = getTexEnv() || {}
      const engine = typeof payload?.engine === 'string' && payload.engine ? payload.engine : (env.engine || 'auto')
      const mode = ['quick', 'once', 'full', 'clean'].includes(payload?.mode) ? payload.mode : 'full'
      // 记下用户这次用的档位：工具侧（latex_compile）没显式传参时沿用它，
      // 免得两边一个 quick 一个 full、一个 xelatex 一个 pdflatex 编同一份文档。
      lastCompile = { root, file: target, mode, engine, at: Date.now() }
      // 编译现场：onStep 每换一步就更新，面板轮询 compile-status 拿它显示进度；
      // 结束时置 done，保留最后一次步骤给面板收尾（下一次编译再覆盖）。
      compileState = {
        file: compiledRel,
        root,
        engine,
        mode,
        startedAt: Date.now(),
        step: '准备中',
        done: false,
        ok: null,
        at: Date.now()
      }
      const result = await compileDocument({
        filePath: target,
        engine,
        mode,
        texlivePath: env.texlivePath || null,
        timeoutMs: Number.isFinite(payload?.timeoutMs) ? payload.timeoutMs : (env.timeoutMs || 120000),
        signal,
        extraDefs,
        jobname,
        onStep: (step) => {
          if (!compileState) return
          compileState.step = String(step || '')
          compileState.at = Date.now()
        }
      }).then((value) => {
        if (compileState) {
          compileState.done = true
          compileState.ok = Boolean(value && value.success)
          compileState.step = value && value.success ? '完成' : '失败'
          compileState.at = Date.now()
        }
        return value
      }, (error) => {
        if (compileState) {
          compileState.done = true
          compileState.ok = false
          compileState.step = '失败'
          compileState.at = Date.now()
        }
        throw error
      })
      const pdfRel = result.pdfPath ? relative(root, result.pdfPath).split(sep).join('/') : null
      const pdfMtime = result.pdfPath && existsSync(result.pdfPath) ? statSync(result.pdfPath).mtimeMs : null
      return { ...result, root, pdfRel, pdfMtime, compiledFile: compiledRel, requestedFile: requestedRel }
    },

    /** 编译进度：面板每 400ms 轮询它显示「编译中… 3.2s · 运行 xelatex」。 */
    'compile-status'() {
      if (!compileState) return { active: false }
      return {
        active: !compileState.done,
        done: compileState.done,
        ok: compileState.ok,
        file: compileState.file,
        engine: compileState.engine,
        mode: compileState.mode,
        step: compileState.step,
        // 用 elapsedMs 而不是绝对时间：面板和宿主在同一台机器，但省得前端自己减
        elapsedMs: Math.max(0, Date.now() - compileState.startedAt)
      }
    },

    /**
     * SyncTeX 正反向定位（面板的「tex ↔ pdf 互跳」用）。
     *   {direction:'forward', root, file, pdf, line} → {page, x, y}
     *   {direction:'backward', root, file, pdf, page, x, y} → {line, file}
     * 坐标单位是 PDF 点（1/72 英寸），y 自页面顶部算起（synctex edit 的约定）。
     */
    /**
     * SyncTeX（v2.0.2 起支持多文件工程）。
     *
     * 关键点：**源码文件用用户传的那个**（子文件也能正确反查），
     * PDF 优先用子文件自己的那份（方案A 独立 PDF，如 chap02.pdf），没有才退回主文档 PDF。
     * 实测 synctex 完全支持跨文件：`view -i "5:1:content/chap02.tex" -o main.pdf`
     * 能正常返回第 35 页。
     */
    async synctex(payload) {
      const root = acceptRoot(payload?.root)
      const texPath = safeResolve(root, payload?.file)
      if (!isFile(texPath)) throw new MolingError(`源文件不存在：${texPath}`)
      // 找不到主文档就退回「同名 PDF」（老行为）
      const texRel = relative(root, texPath).split(sep).join('/')
      const mainRel = findMainTex(root, texRel)
      const mainPdfRel = mainRel ? mainRel.replace(/\.(tex|ltx|latex)$/i, '.pdf') : ''
      // 方案A：子文件按章编译产出独立 PDF（<主文档目录>/<子文件基名>.pdf），同步优先用这一份，
      // 有了就不再拿 main.pdf 顶；没有才退回主文档 PDF / 同名 PDF（旧行为）。
      const mainDirRel = mainRel ? mainRel.split('/').slice(0, -1).join('/') : ''
      const ownPdfRel = mainRel && mainRel.toLowerCase() !== texRel.toLowerCase()
        ? (mainDirRel ? mainDirRel + '/' : '') + basename(texRel, extname(texRel)) + '.pdf'
        : ''
      // 反向定位（点 PDF）：客户端点的就是屏幕上这份 PDF，payload.pdf 是权威。
      // 不要再拿「源码文件反推的 ownPdfRel」抢先 —— 多级 tex 工程里活动标签可能是
      // main.tex，而屏幕上显示的是按章编出的 chap02.pdf（或反过来），反推会选错 PDF，
      // SyncTeX 回 No tag / 跳到别的文件，看起来就是「点击跳转失灵」。
      // 正向定位（源码→PDF）仍按 ownPdf 优先：那才是「这份源码属于哪个 PDF」的正确答案。
      const supplied = payload?.pdf ? safeResolve(root, payload.pdf) : null
      const suppliedOk = supplied && isFile(supplied)
      let pdfPath = null
      if (payload?.direction === 'backward' && suppliedOk) {
        pdfPath = supplied
      } else if (ownPdfRel && existsSync(join(root, ownPdfRel))) {
        pdfPath = join(root, ownPdfRel)
      } else if (supplied) {
        // 显式传了 pdf 但文件不存在：照旧报「PDF 还不存在」，不要悄悄退到 main.pdf
        pdfPath = supplied
      } else if (mainPdfRel && existsSync(join(root, mainPdfRel))) {
        pdfPath = join(root, mainPdfRel)
      } else {
        pdfPath = texPath.replace(/\.(tex|ltx|latex)$/i, '.pdf')
      }
      if (!isFile(pdfPath)) throw new MolingError('PDF 还不存在，先编译一次')
      // 把实际用的 PDF 回给客户端：父目录当工程根 / 主文档在子目录时客户端自己猜不出来，
      // 客户端不能拿猜测值去开关标签，得按宿主算出来的这一份来。
      const pdfRelUsed = relative(root, pdfPath).split(sep).join('/')
      const env = getTexEnv() || {}
      const options = { texlivePath: env.texlivePath || null }
      if (payload?.direction === 'backward') {
        const page = clampInt(payload?.page, 1, 9999, 1)
        const x = Number(payload?.x) || 0
        const y = Number(payload?.y) || 0
        const result = await synctexBackward(page, x, y, pdfPath, options)
        return { direction: 'backward', pdf: pdfRelUsed, ...result }
      }
      const line = clampInt(payload?.line, 1, 1000000, 1)
      const result = await synctexForward(texPath, line, pdfPath, options)
      return { direction: 'forward', pdf: pdfRelUsed, ...result }
    },

    clean(payload) {
      const root = acceptRoot(payload?.root)
      const target = safeResolve(root, payload?.file)
      if (!isFile(target)) throw new MolingError(`文件不存在：${target}`)
      // 手动清理也算收拾过了：脏标记一并撤掉，否则下次开编会再清一遍
      clearAuxDirty(target)
      return { file: target, deleted: cleanAuxFiles(target) }
    },

    /** 面板「提纲」：解析当前 .tex 的章节标题（\part…\paragraph）与行号。 */
    outline(payload) {
      const root = acceptRoot(payload?.root)
      const target = safeResolve(root, payload?.file)
      if (!isFile(target)) throw new MolingError(`文件不存在：${target}`)
      const ext = extname(target).toLowerCase()
      if (ext !== '.tex' && ext !== '.ltx' && ext !== '.latex') throw new MolingError('提纲只支持 .tex 文件')
      const size = statSync(target).size
      if (size > MAX_TEXT_BYTES) throw new MolingError(`文件过大（${size} 字节）`)
      const parsed = parseOutline(readFileSync(target, 'utf8'), target)
      return {
        rel: relative(root, target).split(sep).join('/'),
        sections: parsed.sections,
        lines: parsed.lines,
        labels: parsed.labels,
        cites: parsed.cites
      }
    },

    /**
     * 浏览器侧的静态资源（目前只有编辑器内核 lib/vendor/cm6.js）。
     * 只允许 vendor 目录下、名字是 `[a-z0-9._-].js|css` 的文件，不回显任何目录信息。
     */
    asset(payload) {
      const name = String(payload?.name || '')
      if (!/^[A-Za-z0-9._-]+\.(js|css)$/.test(name)) throw new MolingError(`非法资源名：${name || '(空)'}`)
      const full = join(VENDOR_DIR, name)
      if (!isFile(full)) throw new MolingError(`资源不存在：${name}`)
      const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8'
      return { __bytes: readFileSync(full), __type: type }
    },

    /** PDF 目录（书签）：面板「PDF 目录」按钮用。没有目录返回 entries: []。 */
    async 'pdf-outline'(payload) {
      const root = acceptRoot(payload?.root)
      const full = safeResolve(root, payload?.path)
      if (!isFile(full) || extname(full).toLowerCase() !== '.pdf') throw new MolingError('PDF 不存在')
      return readPdfOutline(full)
    },

    /** PDF 元信息 + 整份 base64（面板「新标签」与内置阅读器回退用）。 */
    async pdf(payload) {
      const root = acceptRoot(payload?.root)
      const meta = payload?.meta === true || payload?.meta === '1' || payload?.meta === 'true'
      const info = readPdf(root, payload?.path, { meta })
      const pdfInfo = await readPdfInfo(info.abs)
      return {
        ...info,
        pages: pdfInfo.pages,
        pageSize: pdfInfo.pageSize,
        // 逐页尺寸：幻灯片（4:3 / 16:9）与混合横竖页靠它算每页长宽比，
        // 不然一律按 A4 占位 → 页面图被纵向拉伸
        pageSizes: pdfInfo.pageSizes,
        raster: Boolean(popplerTool('pdftoppm')),
        dpi: PDF_DPI_DEFAULT
      }
    },

    /**
     * PDF 引用标记的命中框 + 对应参考文献条目（预览区悬停显示用）。
     * 结果按 PDF 路径 / mtime / 大小缓存；pdftotext 不在时抛错，前端静默忽略。
     */
    async 'pdf-citations'(payload) {
      const root = acceptRoot(payload?.root)
      const full = safeResolve(root, payload?.path)
      if (!isFile(full) || extname(full).toLowerCase() !== '.pdf') throw new MolingError('PDF 不存在')
      const st = statSync(full)
      const key = full + '|' + st.mtimeMs + '|' + st.size
      if (pdfCitationCache.has(key)) return pdfCitationCache.get(key)
      if (pdfCitationInflight.has(key)) return pdfCitationInflight.get(key)
      const tool = popplerTool('pdftotext')
      if (!tool) throw new MolingError('没找到 pdftotext，无法提取参考文献')
      const job = (async () => {
        const out = await Promise.all([
          runProcess(tool, ['-enc', 'UTF-8', '-bbox', full, '-'], { timeoutMs: 120000 }),
          runProcess(tool, ['-enc', 'UTF-8', '-layout', full, '-'], { timeoutMs: 120000 })
        ])
        const failed = out.find((r) => r.code !== 0 || r.error)
        if (failed) {
          const detail = String(failed.error || failed.stderr || '').trim().slice(0, 200)
          throw new MolingError('pdftotext 提取参考文献失败' + (detail ? '：' + detail : ''))
        }
        return buildPdfCitationIndex(String(out[0].stdout || ''), String(out[1].stdout || ''))
      })().finally(() => pdfCitationInflight.delete(key))
      pdfCitationInflight.set(key, job)
      const value = await job
      pdfCitationCache.set(key, value)
      while (pdfCitationCache.size > 8) pdfCitationCache.delete(pdfCitationCache.keys().next().value)
      return value
    },

    /**
     * 第 page 页的 PNG（GET 也可以：?root=&path=&page=&dpi=）。
     * 返回值带 __bytes，由 handler 直接写二进制，不走 JSON。
     */
    async 'pdf-page'(payload) {
      const root = acceptRoot(payload?.root)
      const full = safeResolve(root, payload?.path)
      if (!isFile(full) || extname(full).toLowerCase() !== '.pdf') throw new MolingError('PDF 不存在')
      const page = clampInt(payload?.page, 1, 9999, 1)
      const dpi = clampInt(payload?.dpi, PDF_DPI_MIN, PDF_DPI_MAX, PDF_DPI_DEFAULT)
      const png = await rasterizePdfPage(full, page, dpi)
      return { __bytes: png, __type: 'image/png' }
    }
  }

  return {
    endpoints, allowedRoots, acceptRoot, safeResolve, openedRoots, workspacesView, texStatus,
    // 只读：给自测断言用（最近一次编译档位 / 当前编译进度现场）
    lastCompileOf: () => lastCompile,
    compileStateOf: () => compileState
  }
}

/* ------------------------------------------------------------------ *
 * 入口：HTTP 前缀路由 /moling/api
 * ------------------------------------------------------------------ */

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function sendText(res, code, text) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}


function sendBytes(res, code, bytes, type, cache = 'no-store') {
  res.writeHead(code, { 'content-type': type, 'content-length': String(bytes.length), 'cache-control': cache })
  res.end(bytes)
}

/** 读请求体；解析失败明确报错，不再静默变成 `{}`。 */
export function readBody(req) {
  return new Promise((done) => {
    let raw = ''
    let tooLarge = false
    req.on('data', (chunk) => {
      raw += String(chunk)
      if (raw.length > MAX_BODY_BYTES) { tooLarge = true; req.destroy() }
    })
    req.on('end', () => {
      if (tooLarge) { done({ error: `请求体超过 ${MAX_BODY_BYTES} 字节` }); return }
      if (raw.length === 0) { done({ value: {} }); return }
      try {
        done({ value: JSON.parse(raw) })
      } catch (error) {
        done({ error: `请求体不是合法 JSON：${String(error?.message || error)}` })
      }
    })
    req.on('error', () => done({ error: '读取请求体失败' }))
  })
}

/**
 * 造一个符合 webServer.register 契约的 handler：`/moling/api/<endpoint>`。
 * 一律返回 JSON：成功 `{ ok: true, value }`，失败 `{ ok: false, error }`。
 * @param {object} deps 同 createPanelCore
 */
export function createPanelHandler(deps) {
  const core = createPanelCore(deps)

  const handle = async function handle(req, res) {
    let url
    try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch { sendJson(res, 400, { ok: false, error: '非法 URL' }); return }
    const method = (req.method || 'GET').toUpperCase()
    let endpoint = url.pathname.slice(API_PREFIX.length)
    if (endpoint.startsWith('/')) endpoint = endpoint.slice(1)
    if (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1)

    const fail = (code, message) => sendJson(res, code, { ok: false, error: message })

    if (!endpoint) { fail(404, '缺少端点名'); return }
    const action = core.endpoints[endpoint]
    if (typeof action !== 'function') { fail(404, `未知端点 ${endpoint}`); return }

    try {
      let payload = {}
      if (method === 'POST') {
        const parsed = await readBody(req)
        if (parsed.error) { fail(400, parsed.error); return }
        payload = parsed.value
      } else {
        // GET 允许用查询参数传参，方便 curl / 浏览器地址栏排查
        payload = Object.fromEntries(url.searchParams.entries())
        if (payload.root && payload.path) { /* 原样透传 */ }
      }
      // 客户端断开 = 取消：编译这类长任务靠它中止（AbortSignal 一路传到 runProcess 的 killProcessTree）。
      // 其它端点忽略第二个参数，行为不变。
      let controller = null
      try { if (typeof AbortController === 'function') controller = new AbortController() } catch (error) { controller = null }
      const onClose = () => {
        if (!controller) return
        // 正常响应结束也会触发 close；writableEnded 为 true 说明是我们自己写完的，不算取消
        if (res.writableEnded) return
        try { controller.abort() } catch (error) { /* 已 abort 过 */ }
      }
      if (typeof res.on === 'function') res.on('close', onClose)
      let value
      try {
        value = await action(payload, controller ? controller.signal : undefined)
      } finally {
        if (typeof res.off === 'function') res.off('close', onClose)
        else if (typeof res.removeListener === 'function') res.removeListener('close', onClose)
      }
      // 二进制端点（pdf-page）不走 JSON：URL 里带了 mtime 与 dpi，结果可以长期缓存
      if (value && Buffer.isBuffer(value.__bytes)) {
        sendBytes(res, 200, value.__bytes, value.__type || 'application/octet-stream', 'public, max-age=31536000, immutable')
        return
      }
      sendJson(res, 200, { ok: true, value })
    } catch (error) {
      const status = error instanceof MolingError ? 400 : 500
      const body = { ok: false, error: String(error?.message || error) }
      // code 是给面板分支用的（conflict = 磁盘版本变了，force 可覆盖；busy = 文件被占用）
      if (error instanceof MolingError && error.code && error.code !== 'bad-request') body.code = error.code
      sendJson(res, status, body)
    }
  }
  // 供宿主侧工具（latex_compile 等）解析相对路径用：不依赖会话 cwd
  handle.core = core
  return handle
}
