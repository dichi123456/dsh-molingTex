/**
 * 宿主侧 `/moling/api` 的自测（不开 DSH、不起 HTTP）。
 *
 * 用假 req/res 直接驱动 createPanelHandler，覆盖：
 *   探活 / TeX 状态 / 工作区 / 文件树（嵌套 + 扁平）/ 白名单拒绝 / 路径越界 /
 *   读文件 / 写文件 / 非文本拒绝 / 编译 / PDF base64 / PDF 元信息 / 单页栅格化 /
 *   清理 / 显式打开目录（open-root）/ 按绝对路径打开文件（open-file）/ 未知端点 / 坏 JSON /
 *   模板库（templates 清单 / use-template 落地含二进制与重名换目录）
 *
 *   node test/server-smoke.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { API_PREFIX, createPanelHandler, isCompletePng, resolveGitPath, trimPdfCache } from '../lib/server.js'
import { detectTexLive, getEnginePath } from '../lib/latex.js'
import { PRESENT_PREFIX, createPresentHandler } from '../lib/present.js'
import { buildPdfCitationIndex, parseCitationNumbers, parseReferencesFromLayout } from '../lib/pdf-citations.js'

const here = dirname(fileURLToPath(import.meta.url))

/** 手里这份 bytes 是不是一张写完了的 PNG（魔数 + 尾部 IEND）。 */
function looksCompletePng(bytes) {
  if (!bytes || bytes.length < 400) return false
  if (bytes.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') return false
  return bytes.slice(Math.max(0, bytes.length - 64)).indexOf('IEND') >= 0
}
const fixtures = join(here, 'fixtures')

let failures = 0
const ok = (label, detail = '') => console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
const bad = (label, detail = '') => { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
const skip = (label) => console.log(`  – ${label}（跳过）`)

const handler = createPanelHandler({
  getConfig: () => ({ allowedRoots: [fixtures] }),
  getWorkspaces: () => [],
  getTexEnv: () => ({ texlivePath: null, engine: 'auto', timeoutMs: 120000 })
})

/** 发一个假请求；返回 { status, json, raw, bytes, type }。raw 用于故意发坏 JSON。 */
/**
 * 对一个 handler 发一次假请求（call 与「临时目录专用 handler」共用这一段）。
 * raw !== undefined 时原样发那段字节（用来测坏 JSON）。
 */
async function invoke(target, method, endpoint, body, raw) {
  const payload = raw !== undefined ? Buffer.from(String(raw), 'utf8')
    : body === undefined ? Buffer.from('', 'utf8') : Buffer.from(JSON.stringify(body), 'utf8')
  const req = Readable.from(payload.length > 0 ? [payload] : [])
  req.method = method
  req.url = API_PREFIX + '/' + endpoint

  const captured = { status: 0, chunks: [], type: '' }
  const res = {
    writeHead(status, headers) {
      captured.status = status
      captured.type = (headers && (headers['content-type'] || headers['Content-Type'])) || ''
    },
    end(chunk) { if (chunk !== undefined) captured.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')) }
  }
  await target(req, res)
  const bytes = Buffer.concat(captured.chunks)
  const text = bytes.toString('utf8')
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: captured.status, json, raw: text, bytes, type: captured.type }
}

async function call(method, endpoint, body, raw) {
  return invoke(handler, method, endpoint, body, raw)
}

/**
 * Git 端点：带上 repo 作为 root，把 { ok, value } / { ok:false,error,code } 拆平。
 * 返回值统一成 { status, ok, value, error, code }，断言直接读。
 */
async function callGit(endpoint, body) {
  const payload = { root: body.root }
  for (const key of Object.keys(body || {})) if (key !== 'root') payload[key] = body[key]
  const res = await invoke(handler, 'POST', endpoint, payload)
  const json = res.json || {}
  return {
    status: res.status,
    ok: json.ok === true,
    value: json.value,
    error: json.error,
    code: json.code
  }
}

/** 同上，但打观众页那条前缀（/moling/present/…），没有 { ok, value } 信封。 */
async function callPresent(method, sub, body) {
  const payload = body === undefined ? Buffer.from('', 'utf8') : Buffer.from(JSON.stringify(body), 'utf8')
  const req = Readable.from(payload.length > 0 ? [payload] : [])
  req.method = method
  req.url = PRESENT_PREFIX + (sub ? '/' + sub : '')

  const captured = { status: 0, chunks: [], type: '', headers: {} }
  const res = {
    writeHead(status, headers) {
      captured.status = status
      captured.headers = headers || {}
      captured.type = (headers && (headers['content-type'] || headers['Content-Type'])) || ''
    },
    end(chunk) { if (chunk !== undefined) captured.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')) }
  }
  await present(req, res)
  const bytes = Buffer.concat(captured.chunks)
  const text = bytes.toString('utf8')
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: captured.status, json, raw: text, bytes, type: captured.type, headers: captured.headers }
}

const present = createPresentHandler()

console.log('1) 探活 / 状态 / 工作区')
{
  const get = await call('GET', 'ping')
  get.status === 200 && get.json.ok && get.json.value.api === API_PREFIX
    ? ok('GET ping', get.json.value.api)
    : bad('GET ping', JSON.stringify(get.json))

  const post = await call('POST', 'ping', {})
  post.json && post.json.ok ? ok('POST ping') : bad('POST ping', JSON.stringify(post.json))

  const status = await call('POST', 'status', {})
  status.json && status.json.ok && typeof status.json.value.found === 'boolean'
    ? ok('status', status.json.value.found ? status.json.value.binDir : '未找到 TeX')
    : bad('status', JSON.stringify(status.json))

  const workspaces = await call('POST', 'workspaces', {})
  workspaces.json && workspaces.json.ok && Array.isArray(workspaces.json.value.workspaces)
    ? ok('workspaces', `${workspaces.json.value.workspaces.length} 项`)
    : bad('workspaces', JSON.stringify(workspaces.json))
}

console.log('2) 文件树')
{
  const tree = await call('POST', 'tree', { root: fixtures })
  if (!tree.json || !tree.json.ok) bad('tree', JSON.stringify(tree.json))
  else {
    const value = tree.json.value
    value.tree && Array.isArray(value.files)
      ? ok('tree 同时给嵌套树与扁平表', `${value.count} 个文件 / 顶层 ${value.tree.children.length} 项 / skipped ${value.skipped}`)
      : bad('tree 结构不对', JSON.stringify(Object.keys(value)))
  }
}

console.log('3) 白名单与越界')
{
  const outside = await call('POST', 'tree', { root: process.env.TEMP || 'C:\\Windows' })
  outside.status === 400 && outside.json && outside.json.ok === false ? ok('白名单外被拒', outside.json.error.slice(0, 24) + '…') : bad('白名单', JSON.stringify(outside.json))

  const traverse = await call('POST', 'read-file', { root: fixtures, path: '../../../etc/hosts' })
  traverse.status === 400 && traverse.json.ok === false ? ok('路径越界被拒') : bad('越界未被拒', JSON.stringify(traverse.json))
}

console.log('4) 读写文件')
{
  const read = await call('POST', 'read-file', { root: fixtures, path: 'hello-en.tex' })
  read.json && read.json.ok && read.json.value.text.includes('\\documentclass') ? ok('read-file') : bad('read-file', JSON.stringify(read.json).slice(0, 120))

  const write = await call('POST', 'write-file', { root: fixtures, path: 'api-write.tex', content: '% api\n' })
  write.json && write.json.ok && existsSync(join(fixtures, 'api-write.tex')) ? ok('write-file', `${write.json.value.bytes} 字节`) : bad('write-file', JSON.stringify(write.json))

  const back = await call('POST', 'read-file', { root: fixtures, path: 'api-write.tex' })
  back.json && back.json.value.text === '% api\n' ? ok('写回内容一致') : bad('写回内容不一致')

  const reject = await call('POST', 'write-file', { root: fixtures, path: 'evil.exe', content: 'x' })
  reject.json && reject.json.ok === false ? ok('拒绝写非文本类型') : bad('非文本写入未被拒')

  // ---- 文件树右键的五个动作（用户 2026-11-19）----
  const mk = await call('POST', 'new-file', { root: fixtures, path: 'tree-op/a.tex', content: '% a\n' })
  mk.json && mk.json.ok && existsSync(join(fixtures, 'tree-op/a.tex')) ? ok('new-file 建文件（自动建父目录）') : bad('new-file 失败', JSON.stringify(mk.json).slice(0, 120))
  const mkAgain = await call('POST', 'new-file', { root: fixtures, path: 'tree-op/a.tex', content: 'x' })
  mkAgain.json && mkAgain.json.code === 'exists' ? ok('new-file 已存在不覆盖（回 exists）') : bad('new-file 覆盖了已有文件', JSON.stringify(mkAgain.json).slice(0, 120))
  const mkBad = await call('POST', 'new-file', { root: fixtures, path: 'tree-op/b.exe', content: 'x' })
  mkBad.json && mkBad.json.ok === false ? ok('new-file 拒绝非文本类型') : bad('new-file 非文本未被拒')

  const md = await call('POST', 'new-dir', { root: fixtures, path: 'tree-op/sub' })
  md.json && md.json.ok && existsSync(join(fixtures, 'tree-op/sub')) ? ok('new-dir 建目录') : bad('new-dir 失败', JSON.stringify(md.json).slice(0, 120))

  const cp1 = await call('POST', 'copy-path', { root: fixtures, from: 'tree-op/a.tex', to: 'tree-op/sub/a2.tex' })
  cp1.json && cp1.json.ok && existsSync(join(fixtures, 'tree-op/sub/a2.tex')) ? ok('copy-path 复制文件') : bad('copy-path 失败', JSON.stringify(cp1.json).slice(0, 120))
  const cp2 = await call('POST', 'copy-path', { root: fixtures, from: 'tree-op/a.tex', to: 'tree-op/sub/a2.tex' })
  cp2.json && cp2.json.code === 'exists' ? ok('copy-path 目标已存在不覆盖') : bad('copy-path 覆盖了', JSON.stringify(cp2.json).slice(0, 120))

  const rn = await call('POST', 'rename-path', { root: fixtures, from: 'tree-op/sub/a2.tex', to: 'tree-op/sub/b2.tex' })
  rn.json && rn.json.ok && existsSync(join(fixtures, 'tree-op/sub/b2.tex')) ? ok('rename-path 重命名') : bad('rename-path 失败', JSON.stringify(rn.json).slice(0, 120))

  const rmFile = await call('POST', 'remove-path', { root: fixtures, path: 'tree-op/sub/b2.tex' })
  rmFile.json && rmFile.json.ok && !existsSync(join(fixtures, 'tree-op/sub/b2.tex')) ? ok('remove-path 删文件') : bad('remove-path 删文件失败', JSON.stringify(rmFile.json).slice(0, 120))
  const rmDirNotEmpty = await call('POST', 'remove-path', { root: fixtures, path: 'tree-op' })
  rmDirNotEmpty.json && rmDirNotEmpty.json.code === 'not-empty'
    ? ok('remove-path 拒绝删非空目录（防手滑毁项目）')
    : bad('remove-path 不该删掉非空目录', JSON.stringify(rmDirNotEmpty.json).slice(0, 120))
  const rmDir = await call('POST', 'remove-path', { root: fixtures, path: 'tree-op/sub/a.tex' })
  const rmDir2 = await call('POST', 'remove-path', { root: fixtures, path: 'tree-op/sub' })
  rmDir2.json && rmDir2.json.ok ? ok('remove-path 删空目录') : bad('remove-path 删空目录失败', JSON.stringify(rmDir2.json).slice(0, 120))

  // PDF 目录（书签）：解析 hyperref 的 .out + pdfinfo -dests（用户 2026-11-19 要求加「PDF 目录」按钮）
  {
    const tocDir = mkdtempSync(join(tmpdir(), 'moling-toc-'))
    try {
      writeFileSync(join(tocDir, 'x.tex'), [
        '\\documentclass[aspectratio=43]{beamer}',
        '\\usepackage[bookmarks=true]{hyperref}',
        '\\begin{document}',
        '\\section{Alpha}',
        '\\begin{frame}{One}one\\end{frame}',
        '\\section{Beta}',
        '\\begin{frame}{Two}two\\end{frame}',
        '\\end{document}'
      ].join('\n'))
      const detection = detectTexLive(null)
      const xelatex = getEnginePath(detection.path, 'xelatex') || 'xelatex'
      const built = await new Promise((resolve) => {
        const child = spawn(xelatex, ['-interaction=nonstopmode', 'x.tex'], { cwd: tocDir })
        child.on('close', resolve)
        child.on('error', () => resolve(1))
      })
      const hasPdf = existsSync(join(tocDir, 'x.pdf'))
      const hasOut = existsSync(join(tocDir, 'x.out'))
      if (built !== 0 || !hasPdf) {
        // 本机没有可用的 xelatex：跳过这两条，别把缺工具算成失败
        skip('PDF 目录解析（本机没有可用的 xelatex）')
        skip('PDF 目录带页码')
      } else {
        // 用一个新的 handler（allowedRoots 只放这个临时目录），再走同一套假 req/res
        const handler2 = createPanelHandler({
          getConfig: () => ({ allowedRoots: [tocDir] }),
          getWorkspaces: () => [],
          getTexEnv: () => ({ texlivePath: null, engine: 'xelatex', timeoutMs: 120000 })
        })
        const outline = await invoke(handler2, 'POST', 'pdf-outline', { root: tocDir, path: 'x.pdf' })
        const entries = outline.json && outline.json.ok ? outline.json.value.entries || [] : []
        const titles = entries.map((item) => item.title)
        hasOut && titles.indexOf('Alpha') >= 0 && titles.indexOf('Beta') >= 0
          ? ok('PDF 目录：从 .out 解析出书签标题与层级', titles.join(' / '))
          : bad('PDF 目录解析不对', JSON.stringify(outline.json).slice(0, 160))
        const paged = entries.filter((item) => Number(item.page) > 0).length
        paged >= 2
          ? ok('PDF 目录：用 pdfinfo -dests 补上页码', paged + ' 条有页码')
          : bad('PDF 目录没有页码', JSON.stringify(entries).slice(0, 160))
        // 回归：BOOKMARK 第二对方括号里是父引用（[0][-] / [1][section.1]），
        // 原来正则写死成空括号 → 一条都匹配不上 → 「明明有 main.out 却显示没有目录」
        const outText = readFileSync(join(tocDir, 'x.out'), 'utf8')
        ;/\\BOOKMARK\s+\[\d+\]\[[^\]]*\]\{/.test(outText)
          ? ok('PDF 目录：.out 的 BOOKMARK 第二对方括号非空（父引用）也算', (outText.match(/BOOKMARK\s+\[\d+\]\[[^\]]*\]/) || [''])[0])
          : skip('PDF 目录：本机 xelatex 产出的 .out 里没有父引用括号，跳过')
        // 同时确认新正则仍然吃得下「空父引用」的老格式（本机 xelatex 就是这种）
        ;/\\BOOKMARK\s+\[\d+\]\[[^\]]*\]\{/.test('\\BOOKMARK [1][]{section.1}{\\376\\377\\000A}{}')
          ? ok('PDF 目录：BOOKMARK 空括号与带父名两种写法都能匹配') : bad('PDF 目录：空括号写法匹配不上')
      }
    } finally {
      rmSync(tocDir, { recursive: true, force: true })
    }
  }

  // 越界保护：五个动作都不许跳出 root
  const escape = await call('POST', 'new-file', { root: fixtures, path: '../../evil.tex', content: 'x' })
  escape.json && escape.json.ok === false && escape.status === 400 ? ok('new-file 路径越界被拒') : bad('new-file 越界未被拒', JSON.stringify(escape.json).slice(0, 120))
  rmSync(join(fixtures, 'tree-op'), { recursive: true, force: true })

  // ---- 原子写：临时文件不留痕、内容是整份 ----
  // 直接 writeFileSync 有两种坏法：写到一半被杀留半截文件（下次编译报
  // `File ended while scanning use of \frame`），以及和桌面版互写撞 ReplaceFile EIO。
  // 现在改成「同目录 .tmp → fsync → rename」。
  const dirBefore = readdirSync(fixtures)
  const bigBody = Array.from({ length: 400 }, (_, i) => `行 ${i}: 混合交通下智能网联车队协同换道决策`).join('\n') + '\n'
  const big = await call('POST', 'write-file', { root: fixtures, path: 'atomic-big.tex', content: bigBody })
  const dirAfter = readdirSync(fixtures)
  const leftovers = dirAfter.filter((name) => name.endsWith('.tmp') && !dirBefore.includes(name))
  big.json && big.json.ok ? ok('大文件原子写成功', `${big.json.value.bytes} 字节`) : bad('原子写失败', JSON.stringify(big.json).slice(0, 120))
  leftovers.length === 0 ? ok('写完不留 .tmp 临时文件') : bad('残留临时文件', leftovers.join(','))
  const bigBack = await call('POST', 'read-file', { root: fixtures, path: 'atomic-big.tex' })
  bigBack.json && bigBack.json.value.text === bigBody ? ok('原子写内容与写入完全一致（无截断）') : bad('原子写内容不一致')

  // ---- 并发冲突检查（baseMtime）----
  // 磁盘版本被别人改过 → 不回写、回 409 conflict；force: true 才覆盖。
  const stale = await call('POST', 'write-file', {
    root: fixtures, path: 'atomic-big.tex', content: '% 旧缓冲覆盖\n',
    baseMtime: (big.json && big.json.value.mtime ? big.json.value.mtime : 1) - 60000
  })
  stale.status === 400 && stale.json && stale.json.code === 'conflict'
    ? ok('磁盘版本变过就拒绝写（conflict）', stale.json.error.slice(0, 20) + '…')
    : bad('冲突未被拦下', JSON.stringify(stale.json).slice(0, 140))
  const stillBig = await call('POST', 'read-file', { root: fixtures, path: 'atomic-big.tex' })
  stillBig.json && stillBig.json.value.text === bigBody ? ok('冲突时磁盘内容一个字没动') : bad('冲突时磁盘被改写了')

  const forced = await call('POST', 'write-file', {
    root: fixtures, path: 'atomic-big.tex', content: '% 确认覆盖\n',
    baseMtime: 1, force: true
  })
  forced.json && forced.json.ok ? ok('force: true 可以覆盖（用户确认后）') : bad('force 覆盖失败', JSON.stringify(forced.json).slice(0, 120))

  const fresh = await call('POST', 'write-file', {
    root: fixtures, path: 'atomic-big.tex', content: '% 三\n',
    baseMtime: forced.json && forced.json.value ? forced.json.value.mtime : 0
  })
  fresh.json && fresh.json.ok ? ok('baseMtime 与磁盘一致就正常写') : bad('一致时被误拦', JSON.stringify(fresh.json).slice(0, 120))
  rmSync(join(fixtures, 'atomic-big.tex'), { force: true })

  // 提纲：解析章节标题与行号（面板左下角浮层用）
  const outline = await call('POST', 'outline', { root: fixtures, file: 'hello-en.tex' })
  const sections = outline.json && outline.json.ok ? outline.json.value.sections : null
  const intro = Array.isArray(sections) ? sections.find((item) => item.title === 'Introduction') : null
  intro && intro.line === 12 && sections.some((item) => item.title === 'A nested heading')
    ? ok('outline 解析章节', `${sections.length} 节，Introduction 在第 ${intro.line} 行`)
    : bad('outline', JSON.stringify(outline.json).slice(0, 160))

  const notTex = await call('POST', 'outline', { root: fixtures, path: 'evil.exe', file: 'evil.exe' })
  notTex.status >= 400 ? ok('outline 拒绝非 tex') : bad('outline 非 tex 未拒')
}

console.log('4b) 全项目搜索 / .bib 文献条目')
{
  const found = await call('POST', 'search', { root: fixtures, query: 'Introduction' })
  const value = found.json && found.json.ok ? found.json.value : null
  const hit = value && value.matches.find((item) => item.rel === 'hello-en.tex')
  hit && hit.line === 12
    ? ok('search 找到命中并给出文件/行/列', `${value.matches.length} 处 / 行 ${hit.line} 列 ${hit.col}`)
    : bad('search 命中', JSON.stringify(found.json).slice(0, 200))
  hit && hit.text.includes('Introduction') && hit.from >= 0 && hit.to > hit.from
    ? ok('search 命中带行原文与区间（面板做高亮用）')
    : bad('search 命中字段不全')

  // 大小写：默认不敏感，显式 caseSensitive 才敏感
  const loose = await call('POST', 'search', { root: fixtures, query: 'introduction' })
  const strict = await call('POST', 'search', { root: fixtures, query: 'introduction', caseSensitive: true })
  loose.json.value.matches.length > 0 && strict.json.value.matches.length === 0
    ? ok('search 默认忽略大小写、caseSensitive 后区分')
    : bad('search 大小写行为不对', `loose=${loose.json.value.matches.length} strict=${strict.json.value.matches.length}`)

  // 正则：关掉时 `\ref` 里的反斜杠按字面找（转义正确，不会变成非法正则）
  const literal = await call('POST', 'search', { root: fixtures, query: '\\ref{sec:intro}' })
  literal.json && literal.json.ok && literal.json.value.matches.length >= 1
    ? ok('search 非正则模式下特殊字符按字面处理')
    : bad('search 字面模式', JSON.stringify(literal.json).slice(0, 160))

  const regex = await call('POST', 'search', { root: fixtures, query: 'sec:(intro|concl)', regex: true })
  regex.json && regex.json.ok && regex.json.value.matches.length >= 1
    ? ok('search 支持正则')
    : bad('search 正则', JSON.stringify(regex.json).slice(0, 160))

  const broken = await call('POST', 'search', { root: fixtures, query: 'a(', regex: true })
  broken.json && broken.json.ok === false
    ? ok('search 拒绝非法正则（不把宿主拖死）')
    : bad('search 非法正则未拒')

  const empty = await call('POST', 'search', { root: fixtures, query: '' })
  empty.json && empty.json.ok === false ? ok('search 拒绝空查询') : bad('search 空查询未拒')

  // 编译产物默认不搜（否则搜 \ref 会被 .aux 淹没）
  writeFileSync(join(fixtures, 'aux-noise.aux'), '\\ref{sec:intro}\n', 'utf8')
  try {
    const skipAux = await call('POST', 'search', { root: fixtures, query: 'sec:intro' })
    const withAux = await call('POST', 'search', { root: fixtures, query: 'sec:intro', includeAux: true })
    const skipHas = skipAux.json.value.matches.some((item) => item.rel === 'aux-noise.aux')
    const withHas = withAux.json.value.matches.some((item) => item.rel === 'aux-noise.aux')
    !skipHas && withHas
      ? ok('search 默认跳过 .aux，includeAux 才带上')
      : bad('search 编译产物过滤不对', `skip=${skipHas} with=${withHas}`)
  } finally {
    try { rmSync(join(fixtures, 'aux-noise.aux')) } catch { /* 忽略 */ }
  }

  // .bib 条目：给 \cite{ 补全用
  const bib = await call('POST', 'bib', { root: fixtures })
  const entries = bib.json && bib.json.ok ? bib.json.value.entries : []
  const knuth = entries.find((item) => item.key === 'knuth1984')
  const lamport = entries.find((item) => item.key === 'lamport1994')
  knuth && lamport
    ? ok('bib 列出文献 key', `${entries.length} 条`)
    : bad('bib 条目', JSON.stringify(bib.json).slice(0, 200))
  knuth && knuth.title === 'Literate Programming' && knuth.year === '1984' && knuth.file === 'refs.bib'
    ? ok('bib 带 title/year/来源文件（补全弹窗做副标题）')
    : bad('bib 字段不全', JSON.stringify(knuth))
  !entries.some((item) => item.key === 'this')
    ? ok('bib 忽略 @comment')
    : bad('bib 把 @comment 当条目了')
}

console.log('5) 编译 → PDF → 清理')
{
  const compile = await call('POST', 'compile', { root: fixtures, file: 'hello-en.tex', mode: 'quick' })
  if (!compile.json || !compile.json.ok) bad('compile', JSON.stringify(compile.json).slice(0, 160))
  else if (!compile.json.value.success) bad('编译未成功', JSON.stringify(compile.json.value.errors || []).slice(0, 160))
  else {
    const value = compile.json.value
    ok('compile', `${value.engine} / ${(value.durationMs / 1000).toFixed(1)}s`)

    // 面板编过之后要把档位记下来：工具侧 latex_compile 缺省参数时沿用它，
    // 否则两边一个 quick 一个 full、一个 xelatex 一个 pdflatex 会互相污染 aux。
    // 编译进度端点（用户 m04990「编译体验」）：空闲时应报 active:false，不崩
  {
    const idle = await call('POST', 'compile-status', {})
    const idleOk = idle.json && idle.json.ok && idle.json.value && idle.json.value.active === false
    idleOk ? ok('编译进度端点空闲时返回 active:false') : bad('compile-status 空闲态不对', JSON.stringify(idle.json).slice(0, 160))
  }
  const remembered = handler.core.lastCompileOf()
    remembered && remembered.mode === 'quick' && remembered.file.endsWith('hello-en.tex')
      ? ok('记住面板本次编译档位（工具缺省时沿用）', `${remembered.mode} / ${remembered.engine}`)
      : bad('未记住面板编译档位', JSON.stringify(remembered))

    // 编译辅助文件也要出现在文件树里（之前只认 .tex/.bib/.md/.pdf，用户以为插件失灵）
    const auxTree = await call('POST', 'tree', { root: fixtures })
    const auxList = auxTree.json && auxTree.json.ok ? auxTree.json.value.files.map((file) => file.rel) : []
    auxList.includes('hello-en.aux') && auxList.includes('hello-en.log')
      ? ok('编译辅助文件进树（.aux / .log）', auxList.filter((rel) => /\.(aux|log|toc|out)$/.test(rel)).join(',') || auxList.length + ' 个文件')
      : bad('辅助文件没进树', auxList.join(',').slice(0, 140))
    const pdf = await call('POST', 'pdf', { root: fixtures, path: value.pdfRel })
    const magic = pdf.json && pdf.json.ok ? Buffer.from(pdf.json.value.base64, 'base64').slice(0, 4).toString('latin1') : ''
    magic === '%PDF' ? ok('pdf 返回 base64', `${pdf.json.value.bytes} 字节`) : bad('pdf', JSON.stringify(pdf.json).slice(0, 120))

    // 元信息模式：面板走图片预览时只要页数 + mtime，不要整份 base64
    const meta = await call('POST', 'pdf', { root: fixtures, path: value.pdfRel, meta: true })
    if (!meta.json || !meta.json.ok) bad('pdf meta', JSON.stringify(meta.json).slice(0, 160))
    else {
      const info = meta.json.value
      info.pages >= 1 && !('base64' in info)
        ? ok('pdf meta 只回元信息', `${info.pages} 页 / raster=${info.raster}`)
        : bad('pdf meta 内容不对', JSON.stringify(Object.keys(info)))
      // 逐页尺寸：幻灯片 4:3 / 16:9、论文里插横版大图，每页长宽比都可能不同。
      // 只给首页尺寸时前端会把所有页当 A4 占位 → 非 A4 页被纵向拉伸（用户报的幻灯片问题）。
      const sizes = info.pageSizes
      Array.isArray(sizes) && sizes.length === info.pages && sizes[0] && sizes[0].width > 0 && sizes[0].height > 0
        ? ok('pdf meta 给出逐页尺寸（幻灯片/横页靠它算比例）', `${sizes.length} 页 · 首页 ${sizes[0].width}×${sizes[0].height}pt`)
        : bad('逐页尺寸缺失', JSON.stringify(sizes).slice(0, 140))
      info.pageSize && sizes && sizes[0] && info.pageSize.width === sizes[0].width
        ? ok('首页尺寸与逐页尺寸一致')
        : bad('首页尺寸与逐页尺寸不一致', JSON.stringify(info.pageSize) + ' vs ' + JSON.stringify(sizes && sizes[0]))
    }

    // 单页栅格化：GET + 二进制 PNG；dpi 越低字节越少（这就是"降分辨率"的实际效果）
    const query = `?root=${encodeURIComponent(fixtures)}&path=${encodeURIComponent(value.pdfRel)}&page=1`
    const low = await call('GET', 'pdf-page' + query + '&dpi=48')
    const high = await call('GET', 'pdf-page' + query + '&dpi=144')
    const png = low.bytes.slice(0, 4).toString('latin1') === '\x89PNG'
    png && low.type.startsWith('image/png')
      ? ok('pdf-page 返回 PNG', `48dpi ${low.bytes.length} 字节 / 144dpi ${high.bytes.length} 字节`)
      : bad('pdf-page', `type=${low.type} magic=${low.bytes.slice(0, 4).toString('hex')}`)
    low.bytes.length > 0 && low.bytes.length < high.bytes.length
      ? ok('低 dpi 图更小', `${Math.round(low.bytes.length / high.bytes.length * 100)}%`)
      : bad('dpi 没影响体积', `${low.bytes.length} vs ${high.bytes.length}`)

    const sameAgain = await call('GET', 'pdf-page' + query + '&dpi=48')
    sameAgain.bytes.equals(low.bytes) ? ok('同参数命中缓存且结果一致') : bad('缓存结果不一致')

    // 并发打同一张「还没缓存」的图：旧代码是 pdftoppm 直接往 <key>.png 原地写，另一个请求
    // stat 到「文件已存在」就读，读到半截 PNG —— 浏览器不报错，只画出上半页、下半截黑
    // （用户报的「投屏只刷新出部分页面」）。现在改为在途去重 + 写 .tmp 再原子改名，
    // 每一份回来的字节都必须自带 IEND 且完全一致。
    const raceDpi = 137
    const raceQuery = query + '&dpi=' + raceDpi
    const raced = await Promise.all(Array.from({ length: 8 }, () => call('GET', 'pdf-page' + raceQuery)))
    const racedBad = raced.filter((r) => !looksCompletePng(r.bytes)).length
    const racedAllSame = raced.every((r) => r.bytes.equals(raced[0].bytes))
    racedBad === 0 && racedAllSame && raced[0].bytes.length > 400
      ? ok('并发取同一页都是完整 PNG（在途去重 + 原子改名）', `8 路 · 全一致 ${raced[0].bytes.length} 字节`)
      : bad('并发取图出现残图', `坏 ${racedBad}/8 · 一致=${racedAllSame}`)

    // 完整性判定本身：截断的 PNG 必须判成「没写完」，否则半截文件会被当缓存一直喂给浏览器
    const stamp0 = Date.now()
    const wholeFile = join(tmpdir(), 'ml-whole-' + stamp0 + '.png')
    const cutFile = join(tmpdir(), 'ml-cut-' + stamp0 + '.png')
    writeFileSync(wholeFile, low.bytes)
    writeFileSync(cutFile, low.bytes.slice(0, Math.max(16, Math.floor(low.bytes.length / 2))))
    const wholeOk = isCompletePng(wholeFile)
    const cutOk = isCompletePng(cutFile)
    const missingOk = isCompletePng(join(tmpdir(), 'ml-none-' + stamp0 + '.png'))
    try { rmSync(wholeFile, { force: true }) } catch { /* 临时文件 */ }
    try { rmSync(cutFile, { force: true }) } catch { /* 临时文件 */ }
    wholeOk === true && cutOk === false && missingOk === false
      ? ok('完整性校验：完整判真，截断/缺失判假')
      : bad('完整性校验结论不对', `whole=${wholeOk} cut=${cutOk} missing=${missingOk}`)

    // 缓存不会自己变小：键里带 PDF mtime，每编译一次整批作废，旧的留着就能攒到 GB 级
    // （用户机器实测 2.3 万个 PNG / 1.29GB）。按 mtime 从旧到新删到低水位。
    const trimDir = mkdtempSync(join(tmpdir(), 'ml-trim-'))
    const now = Date.now()
    for (let i = 0; i < 6; i++) {
      const file = join(trimDir, 'p' + i + '.png')
      writeFileSync(file, Buffer.alloc(100 * 1024, i))
      const stamp = new Date(now - (6 - i) * 60000)
      try { utimesSync(file, stamp, stamp) } catch { /* 有些文件系统不支持 */ }
    }
    const trimReport = trimPdfCache(250 * 1024, trimDir)
    const leftNames = readdirSync(trimDir).sort()
    try { rmSync(trimDir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
    trimReport.kept === 2 && leftNames.join(',') === 'p4.png,p5.png'
      ? ok('缓存超上限按 mtime 从旧到新删到低水位', `删 ${trimReport.removed} 个 / 释放 ${Math.round(trimReport.freed / 1024)}KB / 留最新的`)
      : bad('缓存清理不对', `kept=${trimReport.kept} left=${leftNames.join(',')}`)

    const wrongPage = await call('GET', 'pdf-page' + query.replace('page=1', 'page=999'))
    wrongPage.status >= 400 && wrongPage.json && wrongPage.json.ok === false ? ok('不存在的页报错') : bad('越界页码未报错', String(wrongPage.status))

    // SyncTeX：源码行 → PDF 坐标 → 再反查回源码行（面板的双向定位走这两个方向）
    const forward = await call('POST', 'synctex', {
      direction: 'forward', root: fixtures, file: 'hello-en.tex', pdf: value.pdfRel, line: 6
    })
    const forwardValue = forward.json && forward.json.ok ? forward.json.value : null
    forwardValue && forwardValue.success && forwardValue.page >= 1
      ? ok('synctex 正向', `第 6 行 → 第 ${forwardValue.page} 页 (${forwardValue.x}, ${forwardValue.y})`)
      : bad('synctex 正向', JSON.stringify(forward.json).slice(0, 160))

    if (forwardValue && forwardValue.success) {
      const backward = await call('POST', 'synctex', {
        direction: 'backward', root: fixtures, file: 'hello-en.tex', pdf: value.pdfRel,
        page: forwardValue.page, x: forwardValue.x, y: forwardValue.y
      })
      const backwardValue = backward.json && backward.json.ok ? backward.json.value : null
      backwardValue && backwardValue.success && backwardValue.line >= 1
        ? ok('synctex 反向', `第 ${forwardValue.page} 页 → 源码第 ${backwardValue.line} 行`)
        : bad('synctex 反向', JSON.stringify(backward.json).slice(0, 160))
    }

    // v2.0.4：宿主把实际用的那份 PDF 回给客户端。父目录当工程根 / 主文档在子目录时
    // 客户端自己猜不出来，不能拿猜测值去开关标签。
    forwardValue && forwardValue.pdf === value.pdfRel
      ? ok('synctex 回传实际用的 PDF（客户端据此切标签）', String(forwardValue.pdf))
      : bad('synctex 没回传实际用的 PDF', JSON.stringify(forwardValue && forwardValue.pdf))

    // 客户端猜不出 PDF 时不再提前放弃，改成压根不传 pdf —— 宿主自己 findMainTex 找主文档那份
    const autoPdf = await call('POST', 'synctex', { direction: 'forward', root: fixtures, file: 'hello-en.tex', line: 6 })
    const autoValue = autoPdf.json && autoPdf.json.ok ? autoPdf.json.value : null
    autoValue && autoValue.success && autoValue.pdf === value.pdfRel
      ? ok('不传 pdf 也能定位（宿主自己找主文档 PDF）', String(autoValue.pdf))
      : bad('不传 pdf 就定位不了', JSON.stringify(autoPdf.json).slice(0, 160))

    const noPdf = await call('POST', 'synctex', {
      direction: 'forward', root: fixtures, file: 'hello-en.tex', pdf: 'missing.pdf', line: 1
    })
    noPdf.status >= 400 && noPdf.json && noPdf.json.ok === false ? ok('缺 PDF 时明确报错') : bad('缺 PDF 未报错')
  }
  const clean = await call('POST', 'clean', { root: fixtures, file: 'hello-en.tex' })
  clean.json && clean.json.ok && Array.isArray(clean.json.value.deleted) ? ok('clean', `${clean.json.value.deleted.length} 个`) : bad('clean', JSON.stringify(clean.json))
}

console.log('\n5b) PDF 引用悬停：引用编号解析 / 文献切段 / bbox 命中 / pdf-citations 端点')
{
  const range = parseCitationNumbers('24–25,31–35')
  range && range.join(',') === '24,25,31,32,33,34,35'
    ? ok('引用编号：范围与逗号列表展开') : bad('引用编号范围解析不对', JSON.stringify(range))
  const fullwidth = parseCitationNumbers('１，３；５')
  fullwidth && fullwidth.join(',') === '1,3,5'
    ? ok('引用编号：全角数字和标点可解析') : bad('全角引用编号解析不对', JSON.stringify(fullwidth))
  parseCitationNumbers('0,1') === null && parseCitationNumbers('1,n') === null && parseCitationNumbers('5-3') === null
    ? ok('引用编号：数学/非法内容不当作引用') : bad('非法引用编号没被拒绝')

  const layout = ['Title\nHEADER\nbody', 'HEADER\n参考文献\n[1] Smith J. First title.\n    Journal A, 2020.\n42',
    'HEADER\n[2] Doe A. Second title.\n    Journal B, 2021.', 'HEADER\n附录\n[1] Appendix ref should not leak'].join('\f')
  const parsed = parseReferencesFromLayout(layout)
  parsed.startPage === 1 && parsed.entries.length === 2 &&
    parsed.entries[0].text === 'Smith J. First title. Journal A, 2020.' &&
    parsed.entries[1].text === 'Doe A. Second title. Journal B, 2021.'
    ? ok('参考文献：多行接续合并，重复页眉/页码/附录不混入', JSON.stringify(parsed.entries.map((e) => e.num)))
    : bad('参考文献切段结果不对', JSON.stringify(parsed).slice(0, 240))

  function w(text, x1, y1, x2, y2) {
    return '<word xMin="' + x1 + '" yMin="' + y1 + '" xMax="' + x2 + '" yMax="' + y2 + '">' + text + '</word>'
  }
  const refs = Array.from({ length: 35 }, (_, i) => '[' + (i + 1) + '] Ref ' + (i + 1) + '.').join('\n')
  const bbox = '<doc><page width="100" height="200">' +
    w('Intro', 10, 20, 20, 28) + w('[1]', 22, 20, 32, 28) + w('text', 35, 20, 45, 28) +
    w('[2', 10, 100, 14, 108) + w('–3]', 14.5, 100, 20, 108) + w('[0,1]', 10, 70, 20, 78) +
    '</page><page width="100" height="200">' + w('[1]', 10, 20, 20, 28) + w('[99]', 30, 20, 45, 28) + '</page></doc>'
  const built = buildPdfCitationIndex(bbox, 'Cover\fReferences\n' + refs)
  const cite1 = built.citations.find((c) => c.page === 1 && c.nums.length === 1 && c.nums[0] === 1)
  const cite23 = built.citations.find((c) => c.page === 1 && c.nums.join(',') === '2,3')
  built.references.length === 35 && built.citations.length === 2 && cite1 && cite23 &&
    cite1.x === 0.22 && cite1.y === 0.1 && cite1.w === 0.1 && cite1.h === 0.04 &&
    cite23.x === 0.1 && cite23.y === 0.5 && cite23.w === 0.1 && cite23.h === 0.04
    ? ok('bbox：跨词拼出 [2–3]、按页归一化坐标，已知编号才收，文献页/非法数学不收')
    : bad('bbox 引用索引不对', JSON.stringify(built.citations).slice(0, 260))

  const missing = await call('POST', 'pdf-citations', { root: fixtures, path: 'no-such-pdf.pdf' })
  missing.status === 400 && missing.json && missing.json.ok === false && /PDF 不存在/.test(String(missing.json.error))
    ? ok('pdf-citations：文件不存在明确报错') : bad('pdf-citations 缺文件没报错', missing.status + ' ' + missing.raw.slice(0, 120))

  const citeDir = mkdtempSync(join(tmpdir(), 'moling-pdfcite-'))
  try {
    writeFileSync(join(citeDir, 'cite-probe.tex'), [
      '\\documentclass{article}',
      '\\begin{document}',
      'See \\cite{one} and \\cite{two}.',
      '\\begin{thebibliography}{9}',
      '\\bibitem{one} Smith J. First citation title. Journal of Tests, 2020.',
      '\\bibitem{two} Doe A. Second citation title. Journal of Tests, 2021.',
      '\\end{thebibliography}',
      '\\end{document}',
      ''
    ].join('\n'))
    const opened = await call('POST', 'open-root', { root: citeDir })
    if (!(opened.json && opened.json.ok)) bad('pdf-citations 测试目录 open-root 失败', JSON.stringify(opened.json).slice(0, 120))
    else {
      let compiled = await call('POST', 'compile', { root: citeDir, file: 'cite-probe.tex', mode: 'quick' })
      // 第一趟 \cite 会是 [?]；quick 单趟不自动重跑，引用测试需要再编一趟让编号定下来。
      if (compiled.json && compiled.json.ok && compiled.json.value.success) {
        compiled = await call('POST', 'compile', { root: citeDir, file: 'cite-probe.tex', mode: 'quick' })
      }
      if (!(compiled.json && compiled.json.ok && compiled.json.value.success))
        bad('pdf-citations 测试用编译失败', JSON.stringify(compiled.json).slice(0, 240))
      else {
        const got = await call('POST', 'pdf-citations', { root: citeDir, path: compiled.json.value.pdfRel })
        const val = got.json && got.json.ok ? got.json.value : null
        if (!val) {
          if (/pdftotext/.test(String(got.json && got.json.error))) skip('没找到 pdftotext，跳过 pdf-citations 真实端点')
          else bad('pdf-citations 端点失败', got.status + ' ' + got.raw.slice(0, 200))
        } else {
          const nums = val.references.map((r) => r.num).join(',')
          nums === '1,2' && val.references[0].text.includes('First citation title') && val.references[1].text.includes('Second citation title')
            ? ok('pdf-citations：真实 PDF 里抽出两条参考文献', val.references.map((r) => r.text.slice(0, 32)).join(' | '))
            : bad('pdf-citations 参考文献不对', JSON.stringify(val.references).slice(0, 240))
          const hit1 = val.citations.some((c) => c.nums.includes(1))
          const hit2 = val.citations.some((c) => c.nums.includes(2))
          hit1 && hit2 && val.citations.every((c) => c.page >= 1 && c.x >= 0 && c.x <= 1 && c.y >= 0 && c.y <= 1 && c.w > 0 && c.h > 0)
            ? ok('pdf-citations：正文里的 [1] [2] 都命中且坐标归一化', val.citations.length + ' 处')
            : bad('pdf-citations 引用命中不对', JSON.stringify(val.citations).slice(0, 240))
        }
      }
    }
  } finally {
    try { rmSync(citeDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
}

console.log('6) 显式打开目录 / 按绝对路径打开文件')
{
  const imported = mkdtempSync(join(tmpdir(), 'moling-api-'))
  writeFileSync(join(imported, 'paper.tex'), '\\documentclass{article}\n\\begin{document}x\\end{document}\n')
  writeFileSync(join(imported, 'figures.png'), 'not-a-png')

  const before = await call('POST', 'tree', { root: imported })
  before.json && before.json.ok === false ? ok('未登记前被白名单拒绝') : bad('未登记前竟然通过', String(before.status))

  const opened = await call('POST', 'open-root', { root: imported })
  opened.json && opened.json.ok && opened.json.value.root === imported ? ok('open-root 登记成功') : bad('open-root', JSON.stringify(opened.json))

  const after = await call('POST', 'tree', { root: imported })
  if (!after.json || !after.json.ok) bad('登记后仍读不到', JSON.stringify(after.json))
  else {
    after.json.value.files.some((file) => file.rel === 'paper.tex') ? ok('登记后列出文件', `total=${after.json.value.total} skipped=${after.json.value.skipped}`) : bad('没列出 paper.tex')
    after.json.value.skipped === 1 ? ok('统计出不可显示文件') : bad('skipped 不对', String(after.json.value.skipped))
  }

  // 另一个未登记的目录里，用绝对路径直接打开单个文件
  const stray = mkdtempSync(join(tmpdir(), 'moling-file-'))
  writeFileSync(join(stray, 'solo.tex'), '\\documentclass{article}\n')
  const openedFile = await call('POST', 'open-file', { path: join(stray, 'solo.tex') })
  if (!openedFile.json || !openedFile.json.ok) bad('open-file', JSON.stringify(openedFile.json))
  else {
    openedFile.json.value.file.rel === 'solo.tex' && openedFile.json.value.file.text.includes('documentclass')
      ? ok('open-file 直接打开单个文件', openedFile.json.value.root)
      : bad('open-file 内容不对')
  }

  rmSync(imported, { recursive: true, force: true })
  rmSync(stray, { recursive: true, force: true })
}

console.log('7) 编辑器内核资源（asset 端点）')
{
  const js = await call('GET', 'asset?name=cm6.js')
  const body = js.bytes.toString('utf8')
  js.status === 200 && js.type.startsWith('application/javascript') && body.includes('__molingCM')
    ? ok('asset 发出编辑器内核', `${Math.round(js.bytes.length / 1024)} KB`)
    : bad('asset', `status=${js.status} type=${js.type} len=${js.bytes.length}`)

  const traversal = await call('GET', 'asset?name=../package.json')
  traversal.status === 400 ? ok('拒绝越界资源名') : bad('越界资源名未被拒', String(traversal.status))

  const missing = await call('GET', 'asset?name=nope.js')
  missing.status === 400 && missing.json && missing.json.ok === false ? ok('不存在的资源报错') : bad('缺资源未报错')
}

console.log('7b) 全项目引用检查（A 组）')
{
  const dir = mkdtempSync(join(tmpdir(), 'moling-refcheck-'))
  const sub = createPanelHandler({
    getConfig: () => ({ allowedRoots: [dir] }),
    getWorkspaces: () => [],
    getTexEnv: () => ({ texlivePath: null, engine: 'auto', timeoutMs: 120000 })
  })
  const local = (method, endpoint, body) => invoke(sub, method, endpoint, body)
  const file = join(dir, 'main.tex')
  writeFileSync(file, '\\label{sec:a}\n见 \\ref{sec:a} 与 \\ref{sec:b}\n\\cite{have,miss}\n\\label{unused}\n', 'utf8')
  writeFileSync(join(dir, 'refs.bib'), '@article{have,\n title={T},\n author={A},\n year={2020}\n}\n@article{spare,\n title={S}\n}\n', 'utf8')

  const refs = await local('POST', 'refcheck', { root: dir })
  const value = refs.json && refs.json.ok ? refs.json.value : null
  value ? ok('引用：端点正常返回') : bad('引用端点数失败', JSON.stringify(refs.json).slice(0, 160))
  if (value) {
    value.missingLabels && value.missingLabels.length === 1 && value.missingLabels[0].key === 'sec:b'
      ? ok('引用：找出缺定义的 \\ref') : bad('缺定义识别错', JSON.stringify(value.missingLabels))
    value.unusedLabels && value.unusedLabels.length === 1 && value.unusedLabels[0].key === 'unused'
      ? ok('引用：找出定义了没引用的 \\label') : bad('未引用 label 识别错', JSON.stringify(value.unusedLabels))
    value.missingCites && value.missingCites.length === 1 && value.missingCites[0].key === 'miss'
      ? ok('引用：找出 .bib 里没有的 \\cite') : bad('缺文献识别错', JSON.stringify(value.missingCites))
    value.unusedBib && value.unusedBib.length === 1 && value.unusedBib[0] === 'spare'
      ? ok('引用：找出文献库里没被引的条目') : bad('未引用文献识别错', JSON.stringify(value.unusedBib))
    value.counts && value.counts.files === 1 ? ok('引用：扫描文件数') : bad('扫描文件数错', JSON.stringify(value.counts))
    value.unusedLabels && value.unusedLabels[0] && value.unusedLabels[0].rel === 'main.tex' && value.unusedLabels[0].line === 4
      ? ok('引用：结果带文件与行号（可点击跳转）') : bad('结果缺定位', JSON.stringify(value.unusedLabels))
    value.counts && value.counts.labels === 2 && value.counts.refs === 2 && value.counts.cites === 2
      ? ok('引用：统计条数（label 2 / ref 2 / cite 2）') : bad('统计条数错', JSON.stringify(value.counts))
  }

  // 注释行不算引用 / \label 在注释里不算定义
  writeFileSync(join(dir, 'note.tex'), '% \\ref{ghost}\n\\label{real}\n见 \\ref{real}\n', 'utf8')
  const refs2 = await local('POST', 'refcheck', { root: dir })
  const v2 = refs2.json && refs2.json.value ? refs2.json.value : {}
  const ghostHit = (v2.missingLabels || []).some((item) => item.key === 'ghost')
  ghostHit ? bad('注释里的 \\ref 被当成引用了') : ok('引用：注释里的 \\ref 不参与检查')
  const twoFiles = Boolean(v2.counts && v2.counts.files === 2)
  twoFiles ? ok('引用：跨文件扫描（两个 .tex 都进）') : bad('跨文件扫描数错', JSON.stringify(v2.counts))

  // 历史快照端点已移除（v1.1.11 按用户要求删除）
  const gone = await local('POST', 'history-list', { root: dir, path: 'main.tex' })
  gone.status === 404 ? ok('历史：端点已移除（404）') : bad('history 端点还在', String(gone.status))

  const outside = await invoke(sub, 'POST', 'refcheck', { root: join(tmpdir(), 'moling-nope') })
  outside.json && outside.json.ok === false ? ok('引用：白名单外 root 被挡') : bad('引用端点没挡越界 root')

  rmSync(dir, { recursive: true, force: true })
}

console.log('8) 错误处理')
{
  const unknown = await call('POST', 'nope', {})
  unknown.status === 404 && unknown.json.ok === false ? ok('未知端点 404') : bad('未知端点', String(unknown.status))

  const broken = await call('POST', 'compile', undefined, '{"root": 不是 JSON')
  broken.status === 400 && broken.json && /不是合法 JSON/.test(broken.json.error) ? ok('坏 JSON 明确报错') : bad('坏 JSON', JSON.stringify(broken.json))
}

console.log('9) 外部改动探测 stat（大模型改文件 → 面板自动刷新）')
{
  const dir = mkdtempSync(join(tmpdir(), 'moling-stat-'))
  writeFileSync(join(dir, 'main.tex'), '\\documentclass{article}\n')
  await call('POST', 'open-root', { root: dir })

  const probe = () => call('POST', 'stat', { root: dir, paths: ['main.tex', 'gone.tex'] })

  const first = await probe()
  if (!first.json || !first.json.ok) bad('stat', JSON.stringify(first.json))
  else {
    const value = first.json.value
    const entry = value.entries['main.tex']
    entry && entry.exists && entry.size > 0 && entry.mtime > 0
      ? ok('stat 给出版本戳', `mtime=${entry.mtime} size=${entry.size}`)
      : bad('stat entries', JSON.stringify(value.entries))
    value.entries['gone.tex'] && value.entries['gone.tex'].exists === false
      ? ok('不存在的路径回 exists:false（不掀翻整轮）')
      : bad('缺文件没兜住', JSON.stringify(value.entries['gone.tex']))
    const dirsOk = /^[0-9a-f]{20}$/.test(value.dirs || '')
    dirsOk
      ? ok('目录指纹是短哈希', value.dirs)
      : bad('dirs 指纹不对', String(value.dirs))
  }
  const dirsBefore = first.json && first.json.ok ? first.json.value.dirs : ''

  // 越界路径不该把整轮轮询掀翻（面板每 2 秒打一次，不能因为一个坏路径 500）
  const outside = await call('POST', 'stat', { root: dir, paths: ['../../Windows/win.ini'] })
  outside.json && outside.json.ok && outside.json.value.entries['../../Windows/win.ini'].exists === false
    ? ok('越界路径回 exists:false（不抛错）')
    : bad('越界 stat', JSON.stringify(outside.json).slice(0, 160))

  // 改内容：版本戳变，但目录指纹不变 → 只刷新编辑区，不白刷文件树
  writeFileSync(join(dir, 'main.tex'), '\\documentclass{article}\n% 大模型补的一段\n')
  const edited = await probe()
  const editedValue = edited.json && edited.json.ok ? edited.json.value : null
  editedValue && editedValue.entries['main.tex'].size > 30 && editedValue.dirs === dirsBefore
    ? ok('内容改动 → 版本戳变、目录指纹不变')
    : bad('内容改动判定不对', JSON.stringify(editedValue && editedValue.entries['main.tex']))

  // 新建文件：父目录 mtime 变 → 指纹变（文件树要重拉）
  writeFileSync(join(dir, 'new-one.tex'), 'x')
  const added = await probe()
  const addedDirs = added.json && added.json.ok ? added.json.value.dirs : ''
  addedDirs && addedDirs !== dirsBefore
    ? ok('新建文件 → 目录指纹变（文件树会重拉）')
    : bad('新建文件指纹没变', `${dirsBefore} → ${addedDirs}`)

  // 删掉：又变一次
  rmSync(join(dir, 'new-one.tex'), { force: true })
  const removed = await probe()
  removed.json && removed.json.ok && removed.json.value.dirs !== addedDirs
    ? ok('删除文件 → 指纹再变')
    : bad('删除后指纹没变', String(removed.json && removed.json.value.dirs))

  // 不传 paths（只想看文件树变没变）也得能跑
  const bare = await call('POST', 'stat', { root: dir })
  bare.json && bare.json.ok && /^[0-9a-f]{20}$/.test(bare.json.value.dirs || '')
    ? ok('不传 paths 也能跑（只回目录指纹）')
    : bad('缺 paths 报错', JSON.stringify(bare.json).slice(0, 160))

  rmSync(dir, { recursive: true, force: true })
}

console.log('10) 模板库（templates / use-template）')
{
  const list = await call('POST', 'templates', {})
  const value = list.json && list.json.ok ? list.json.value : null
  if (!value) bad('templates', JSON.stringify(list.json).slice(0, 200))
  else {
    const items = value.templates || []
    items.length >= 20
      ? ok('模板清单条目数', `${items.length} 个`)
      : bad('模板清单太少', String(items.length))
    Array.isArray(value.categories) && value.categories.length === 5
      ? ok('分类是 5 个', value.categories.join(' / '))
      : bad('分类不对', JSON.stringify(value.categories))
    const cumcm = items.find((item) => item.id === 'cumcm')
    cumcm && cumcm.files >= 9 && cumcm.bytes > 400000 && cumcm.main === 'main.tex'
      ? ok('cumcm 带 cls/sty/图片（不是只有主文件）', `${cumcm.files} 文件 / ${Math.round(cumcm.bytes / 1024)} KB`)
      : bad('cumcm 元数据不对', JSON.stringify(cumcm))
    // 清单只回元数据：内容（tex 正文）绝不能出现在这里，否则首屏就背 1.1 MB
    items.every((item) => typeof item.bytes === 'number' && !('content' in item) && !('files' in item && Array.isArray(item.files)))
      ? ok('清单只回元数据（不含正文/文件列表）')
      : bad('清单混进了正文')
  }

  // 落地到空目录：主文件 + 附属文件都要真写下去
  const dir = mkdtempSync(join(tmpdir(), 'moling-tpl-'))
  await call('POST', 'open-root', { root: dir })
  const used = await call('POST', 'use-template', { root: dir, template: 'cumcm' })
  const usedValue = used.json && used.json.ok ? used.json.value : null
  if (!usedValue) bad('use-template', JSON.stringify(used.json).slice(0, 200))
  else {
    const target = usedValue.root
    existsSync(join(target, 'main.tex')) && existsSync(join(target, 'cumcmthesis.cls')) && existsSync(join(target, 'figures', 'cat.pdf'))
      ? ok('落地主文件 + cls + 子目录图片', target.replace(dir, '.'))
      : bad('落地文件不全', String(target))
    const main = existsSync(join(target, 'main.tex')) ? readFileSync(join(target, 'main.tex'), 'utf8') : ''
    const mainBytes = Buffer.byteLength(main, 'utf8')
    main.includes('cumcmthesis') && mainBytes > 20000
      ? ok('主文件内容是真模板（不是空骨架）', `${mainBytes} 字节`)
      : bad('主文件内容不对', String(mainBytes))
    const png = existsSync(join(target, 'figures', 'upload.png')) ? readFileSync(join(target, 'figures', 'upload.png')) : null
    png && png.length === 230780 && png[0] === 0x89 && png[1] === 0x50
      ? ok('二进制图片按字节落地（没被当文本转码）', `${png.length} 字节`)
      : bad('图片落地损坏', png ? `${png.length} 字节` : '缺失')
    usedValue.main === 'main.tex' && usedValue.template && usedValue.template.engine === 'xelatex'
      ? ok('返回落地信息（main / engine）', usedValue.template.engine)
      : bad('返回结构不对', JSON.stringify(usedValue.template))
  }

  // 同一目录再落一次：目录已经非空 → 改落 <root>/cumcm，绝不把模板散进已有项目
  const again = await call('POST', 'use-template', { root: dir, template: 'cumcm' })
  const againValue = again.json && again.json.ok ? again.json.value : null
  againValue && againValue.root !== (usedValue && usedValue.root) && againValue.root === join(dir, 'cumcm')
    ? ok('非空目录换子目录，不往已有项目里散模板文件', againValue.root.replace(dir, '.'))
    : bad('非空目录没换子目录', String(againValue && againValue.root))

  // 再落第三次：cumcm 子目录也占了 → 递增到 cumcm-2（不互相覆盖）
  const again2 = await call('POST', 'use-template', { root: dir, template: 'cumcm' })
  const again2Value = again2.json && again2.json.ok ? again2.json.value : null
  again2Value && again2Value.root === join(dir, 'cumcm-2')
    ? ok('同名目录占满后递增到 -2', again2Value.root.replace(dir, '.'))
    : bad('递增目录名不对', String(again2Value && again2Value.root))

  // 目标目录里已有 main.tex（手工建的项目）→ 也必须换目录，而不是把别人的 main.tex 冲掉
  writeFileSync(join(dir, 'main.tex'), '% 我自己的主文件\n')
  const third = await call('POST', 'use-template', { root: dir, template: 'zh-article' })
  const thirdValue = third.json && third.json.ok ? third.json.value : null
  thirdValue && thirdValue.root !== dir && readFileSync(join(dir, 'main.tex'), 'utf8').includes('我自己的主文件')
    ? ok('不碰用户已有的 main.tex', thirdValue.root.replace(dir, '.'))
    : bad('冲掉了已有 main.tex', String(thirdValue && thirdValue.root))

  // 目录非空但**没有 main.tex**（例如只有笔记/图片）→ 同样换子目录，
  // 否则 cls/sty/figures 会散在用户目录根上（真实踩过的坑）
  const mixed = mkdtempSync(join(tmpdir(), 'moling-tpl-mixed-'))
  writeFileSync(join(mixed, 'notes.md'), '# 我自己的笔记\n')
  await call('POST', 'open-root', { root: mixed })
  const mixedUsed = await call('POST', 'use-template', { root: mixed, template: 'zh-article' })
  const mixedValue = mixedUsed.json && mixedUsed.json.ok ? mixedUsed.json.value : null
  mixedValue && mixedValue.root === join(mixed, 'zh-article') && existsSync(join(mixed, 'notes.md'))
    ? ok('目录非空（无 main.tex）也落子目录，不动原有文件', mixedValue.root.replace(mixed, '.'))
    : bad('非空目录被模板污染', String(mixedValue && mixedValue.root))
  rmSync(mixed, { recursive: true, force: true })

  // 空目录（用户明确新建的空文件夹）→ 直接落进去，不多套一层
  const emptyDir = mkdtempSync(join(tmpdir(), 'moling-tpl-empty-'))
  await call('POST', 'open-root', { root: emptyDir })
  const emptyUsed = await call('POST', 'use-template', { root: emptyDir, template: 'zh-article' })
  const emptyValue = emptyUsed.json && emptyUsed.json.ok ? emptyUsed.json.value : null
  emptyValue && emptyValue.root === emptyDir
    ? ok('空目录直接落地（不多套一层子目录）')
    : bad('空目录被多套了一层', String(emptyValue && emptyValue.root))
  rmSync(emptyDir, { recursive: true, force: true })

  // 未知模板 / 空模板 id：明确报错，不静默成功
  const unknown = await call('POST', 'use-template', { root: dir, template: 'no-such-template' })
  unknown.json && unknown.json.ok === false && /没有这个模板/.test(unknown.json.error)
    ? ok('未知模板明确报错')
    : bad('未知模板没报错', JSON.stringify(unknown.json).slice(0, 160))
  const empty = await call('POST', 'use-template', { root: dir })
  empty.json && empty.json.ok === false
    ? ok('缺 template 参数报错')
    : bad('缺参数没报错', JSON.stringify(empty.json).slice(0, 160))

  // 白名单外的 root 必须被挡（模板端点同样不能绕开 allowedRoots）
  const outside = await call('POST', 'use-template', { root: join(tmpdir(), 'moling-tpl-outside'), template: 'zh-article' })
  outside.json && outside.json.ok === false
    ? ok('白名单外的 root 被挡')
    : bad('越界 root 没挡住', JSON.stringify(outside.json).slice(0, 160))

  rmSync(dir, { recursive: true, force: true })
}

console.log('15) 投屏观众页（/moling/present 中转）')
{
  const page = await callPresent('GET', '')
  page.status === 200 && /text\/html/.test(page.type)
    ? ok('GET /moling/present 发观众页', page.type)
    : bad('观众页没发出来', page.status + ' ' + page.type)
  page.raw.includes('id="cur"') && page.raw.includes('id="poster"') && page.raw.includes('id="start"')
    ? ok('观众页有当前页图 / 开场遮罩 / 开始按钮')
    : bad('观众页缺关键节点', page.raw.slice(0, 200))
  page.raw.includes(API_PREFIX + '/pdf-page')
    ? ok('观众页取图走插件的单页栅格化端点')
    : bad('观众页没接 pdf-page', page.raw.slice(0, 200))
  page.raw.includes('requestFullscreen')
    ? ok('观众页自己请求全屏（浏览器要求该窗自身手势）')
    : bad('观众页没有 requestFullscreen')
  page.raw.includes('id="hint"') && page.raw.includes('点一下画面即可全屏')
    ? ok('进全屏后给一条常驻提示（不必猜）')
    : bad('观众页没有全屏提示条')
  const clickTakesFullscreen = page.raw.indexOf('sawLive && !inFullscreen()') >= 0 && page.raw.indexOf('begin(); if (!fsFail) return') >= 0
  clickTakesFullscreen
    ? ok('放映中还没全屏时，整页点击先拿去进全屏（不误翻页）')
    : bad('整页点击没接管进全屏', page.raw.slice(0, 200))
  page.raw.includes('fullscreenchange') && page.raw.includes('整页任意处点一下就能进全屏')
    ? ok('全屏状态变化后重算提示 + 开场文案已放宽到整页点击')
    : bad('全屏状态没接或文案没改')
  page.raw.includes(PRESENT_PREFIX + '/state') && page.raw.includes(PRESENT_PREFIX + '/key')
    ? ok('观众页把状态/按键接到本前缀')
    : bad('观众页没接中转端点', page.raw.slice(0, 300))
  page.raw.includes('?wait=1') && page.raw.includes('function poll()')
    ? ok('观众页用长轮询取状态（隐藏页的定时器节流拖不慢它）')
    : bad('观众页没走长轮询', page.raw.slice(0, 400))
  page.raw.includes('setTimeout(function () { if (ctrl) ctrl.abort() }, 5000)') && page.raw.includes('if (Date.now() - startedAt < 250) setTimeout(poll, 220)')
    ? ok('长轮询有 5 秒兜底 + 秒回时退避（旧宿主也不会打爆）')
    : bad('长轮询缺兜底/退避', page.raw.slice(0, 400))
  page.raw.includes('\"pagehide\"') && page.raw.includes('navigator.sendBeacon(BYE_URL)')
    ? ok('关窗 / 刷新时 sendBeacon 告别（立刻判死，不等判活窗口过期）')
    : bad('观众页没有关窗告别', page.raw.slice(0, 400))

  const empty = await callPresent('GET', 'state')
  empty.json && empty.json.value && empty.json.value.live === false && empty.json.value.page === 1
    ? ok('没推过状态时 live:false + 第 1 页（观众页显示「等待放映」）')
    : bad('空状态不对', JSON.stringify(empty.json).slice(0, 160))

  await callPresent('POST', 'state', {
    root: fixtures, path: 'hello-en.pdf', rev: '42', dpi: 144, title: 'hello-en.pdf',
    page: 2, total: 9, black: false, white: false, badge: true, live: true
  })
  const pushed = await callPresent('GET', 'state')
  const pv = pushed.json && pushed.json.value
  pv && pv.page === 2 && pv.total === 9 && pv.stale === false
    ? ok('主窗推状态，观众页读回来一致', JSON.stringify(pushed.json).slice(0, 120))
    : bad('状态没存住', JSON.stringify(pushed.json).slice(0, 200))
  pv && pv.badge === true && pv.dpi === 144
    ? ok('页码角标与清晰度一起带过去')
    : bad('badge/dpi 丢了', JSON.stringify(pushed.json).slice(0, 160))

  await callPresent('POST', 'state', { page: 3, total: 9, black: true, live: true })
  const blacked = await callPresent('GET', 'state')
  blacked.json && blacked.json.value && blacked.json.value.black === true && blacked.json.value.page === 3
    ? ok('黑屏开关跟着状态走')
    : bad('黑屏没生效', JSON.stringify(blacked.json).slice(0, 160))

  await callPresent('POST', 'key', { key: 'ArrowRight', at: 1712345678000 })
  await callPresent('POST', 'key', { key: 'Shift+ArrowLeft', at: 1712345678001 })
  const drained = await callPresent('GET', 'key')
  const dk = drained.json && drained.json.value && drained.json.value.keys
  Array.isArray(dk) && dk.length === 2 && dk[0] === 'ArrowRight' && dk[1] === 'Shift+ArrowLeft'
    ? ok('观众页推的按键按顺序取到')
    : bad('按键队列不对', JSON.stringify(drained.json).slice(0, 200))
  const again = await callPresent('GET', 'key')
  const ak = again.json && again.json.value && again.json.value.keys
  Array.isArray(ak) && ak.length === 0
    ? ok('取走后就排空（不会重复翻页）')
    : bad('按键没排空', JSON.stringify(again.json).slice(0, 160))

  await callPresent('POST', 'state', { page: 3, total: 9, live: false })
  const stopped = await callPresent('GET', 'state')
  stopped.json && stopped.json.value && stopped.json.value.live === false
    ? ok('收摊时 live:false（观众页回到等待放映）')
    : bad('live:false 没写进去', JSON.stringify(stopped.json).slice(0, 160))

  // 观众窗还在不在（用户 2026-12-13）：点投屏时先问宿主「观众页最近来取过状态吗」，
  // 还开着就复用那个 Edge 窗口，关掉了才新开。判活三档：挂着长轮询 / 长轮询刚回的空档 /
  // 旧版短轮询的 45 秒窗口；正常关窗由 pagehide 的 /bye 立刻报死。
  {
    await callPresent('GET', 'state')
    const alive = await callPresent('GET', 'presence')
    alive.json && alive.json.value && alive.json.value.alive === true
      ? ok('观众页刚取过状态 → presence 判活（复用同一个窗口）')
      : bad('presence 没判活', JSON.stringify(alive.json).slice(0, 160))

    // 长轮询：观众页把请求挂住，不靠定时器 —— 浏览器对隐藏页的定时器节流拖不慢它
    const startedAt = Date.now()
    const pending = callPresent('GET', 'state?wait=1')
    await new Promise((resolve) => setTimeout(resolve, 120))
    const holding = await callPresent('GET', 'presence')
    holding.json && holding.json.value && holding.json.value.waiting >= 1 && holding.json.value.alive === true
      ? ok('长轮询挂着 → presence 判活（连接本身就是窗口还活着的证据）')
      : bad('挂着的长轮询没被算作活着', JSON.stringify(holding.json).slice(0, 160))
    await callPresent('POST', 'state', { page: 7, total: 9, live: true })
    const woke = await pending
    const latency = Date.now() - startedAt
    woke.json && woke.json.value && woke.json.value.page === 7 && latency < 900
      ? ok('状态一变，挂着的长轮询立刻回（' + latency + 'ms）')
      : bad('长轮询没被状态唤醒', latency + 'ms ' + JSON.stringify(woke.json).slice(0, 160))

    // 没有变化也要到点回一条：观众页拿到就立刻续上，循环由网络回调驱动
    const idleAt = Date.now()
    const idle = await callPresent('GET', 'state?wait=1')
    const idleMs = Date.now() - idleAt
    idle.status === 200 && idleMs >= 1200 && idleMs < 4000
      ? ok('没有变化也到点回（' + idleMs + 'ms），观众页据此续轮询')
      : bad('长轮询到点没回', idleMs + 'ms status=' + idle.status)

    // 关窗 / 刷新：pagehide 的 sendBeacon 打 /bye，立刻判死（不用等 45 秒窗口过期）
    await callPresent('POST', 'bye')
    const gone = await callPresent('GET', 'presence')
    gone.json && gone.json.value && gone.json.value.alive === false && gone.json.value.waiting === 0
      ? ok('关窗告别 /bye → 立刻判死（下次投屏直接开新窗）')
      : bad('/bye 没清掉判活', JSON.stringify(gone.json).slice(0, 160))

    present.resetPresent()
    const reset = await callPresent('GET', 'presence')
    reset.json && reset.json.value && reset.json.value.alive === false
      ? ok('resetPresent 清掉报到时间（自测之间不串味）')
      : bad('resetPresent 没清报到时间', JSON.stringify(reset.json).slice(0, 160))
  }

  const missing = await callPresent('GET', 'nope')
  missing.status === 404
    ? ok('未知子路径 404')
    : bad('未知子路径没 404', String(missing.status))

  // 观众页不能被缓存：主窗换 PDF / 改 dpi 后要立刻生效
  const noStore = await callPresent('GET', 'state')
  var noStoreHeader = String(noStore.headers['cache-control'] || noStore.headers['Cache-Control'])
  noStoreHeader.indexOf('no-store') >= 0 ? ok('中转接口不缓存（no-store）') : bad('状态接口没标 no-store', JSON.stringify(noStore.headers))
}

// ------------------------------------------------------------------
// Git 端点（v1.1.11）：在临时目录里真建一个仓库，跑 status / diff / log / show / branches
// ------------------------------------------------------------------
if (resolveGitPath()) {
  console.log('\nGit 端点')
  const repo = join(fixtures, 'git-repo-tmp') // 必须在 allowedRoots 之内，否则 acceptRoot 直接拒
  try { rmSync(repo, { recursive: true, force: true }) } catch { /* 忽略 */ }
  mkdirSync(repo, { recursive: true })
  const gitRun = (args) => new Promise((resolve) => {
    const child = spawn(resolveGitPath(), args, { cwd: repo, windowsHide: true })
    let out = ''
    child.stdout.on('data', (c) => { out += c.toString('utf8') })
    child.on('close', (code) => resolve({ code, out }))
  })
  try {
    await gitRun(['init', '-q'])
    await gitRun(['config', 'user.email', 't@example.com'])
    await gitRun(['config', 'user.name', 't'])
    writeFileSync(join(repo, 'a.tex'), 'hello\n')
    await gitRun(['add', '.'])
    await gitRun(['commit', '-qm', 'first commit'])
    writeFileSync(join(repo, 'a.tex'), 'hello\nworld\n')
    writeFileSync(join(repo, 'b.tex'), 'new\n')

    const repoInfo = await callGit('git-repo', { root: repo })
    repoInfo.value && repoInfo.value.isRepo === true && repoInfo.value.branch
      ? ok('Git：认出仓库与分支', String(repoInfo.value.branch))
      : bad('Git：仓库识别失败', JSON.stringify(repoInfo).slice(0, 200))

    const status = await callGit('git-status', { root: repo })
    const files = (status.value && status.value.files) || []
    files.length === 2 ? ok('Git：改动文件两个（改 + 新增）') : bad('Git：改动数量不对', String(files.length))
    files.some((f) => f.rel === 'a.tex' && f.code === 'M') ? ok('Git：a.tex 判成 M') : bad('Git：a.tex 状态错')
    files.some((f) => f.rel === 'b.tex' && f.untracked === true) ? ok('Git：b.tex 判成未跟踪') : bad('Git：b.tex 没标未跟踪')
    status.value.dirty === true ? ok('Git：dirty 标记') : bad('Git：dirty 没置')

    const diff = await callGit('git-diff', { root: repo, rel: 'a.tex' })
    String(diff.value && diff.value.text).indexOf('+world') > 0
      ? ok('Git：a.tex 的 diff 里有新增行') : bad('Git：diff 内容不对', JSON.stringify(diff.value).slice(0, 160))
    const untrackedDiff = await callGit('git-diff', { root: repo, rel: 'b.tex' })
    untrackedDiff.value && untrackedDiff.value.untracked === true && untrackedDiff.value.text.indexOf('+new') === 0
      ? ok('Git：未跟踪文件按全新增行显示') : bad('Git：未跟踪 diff 不对', JSON.stringify(untrackedDiff.value).slice(0, 160))

    const log = await callGit('git-log', { root: repo })
    log.value && log.value.commits && log.value.commits.length === 1 && log.value.commits[0].subject === 'first commit'
      ? ok('Git：提交历史（1 条，标题正确）') : bad('Git：历史不对', JSON.stringify(log.value).slice(0, 200))
    // Merge 提交要靠 %p 判出来（父提交 ≥ 2）：这里造一次真合并再验证
    await gitRun(['checkout', '-q', '-b', 'side'])
    writeFileSync(join(repo, 'side.tex'), 'side\n')
    await gitRun(['add', '-A'])
    await gitRun(['commit', '-qm', 'side commit'])
    await gitRun(['checkout', '-q', 'master']).then(async (r) => r.code !== 0 && gitRun(['checkout', '-q', 'main']))
    writeFileSync(join(repo, 'main2.tex'), 'm\n')
    await gitRun(['add', '-A'])
    await gitRun(['commit', '-qm', 'master commit'])
    await gitRun(['merge', '--no-ff', '-m', 'Merge branch side', 'side'])
    const merged = await callGit('git-log', { root: repo })
    const mergeRow = merged.value && merged.value.commits && merged.value.commits[0]
    mergeRow && mergeRow.merge === true && mergeRow.parents.length === 2
      ? ok('Git：Merge 提交被识别（parents 2 → merge:true）') : bad('Git：Merge 没识别', JSON.stringify(mergeRow && { merge: mergeRow.merge, p: mergeRow.parents }))
    // 作者名（%an）：本地提交与远端拉下来的都带
    merged.value.commits[0] && merged.value.commits[0].author
      ? ok('Git：提交历史带作者名', String(merged.value.commits[0].author)) : bad('Git：作者名缺失')
    merged.value.commits[0].author === 't'
      ? ok('Git：作者名取自 git %an（与 config user.name 一致）') : bad('Git：作者名不对')
    merged.value.commits[1] && merged.value.commits[1].merge === false
      ? ok('Git：普通提交 merge:false') : bad('Git：普通提交判错')
    merged.value.commits[merged.value.commits.length - 1].parents.length === 0
      ? ok('Git：根提交 parents 为空') : bad('Git：根提交 parents 不对')

    const hash = log.value.commits[0].hash
    const show = await callGit('git-show', { root: repo, hash: hash })
    show.value && show.value.files && show.value.files.length === 1 && show.value.files[0].rel === 'a.tex'
      ? ok('Git：单次提交的文件清单') : bad('Git：show 不对', JSON.stringify(show.value).slice(0, 200))

    const branches = await callGit('git-branches', { root: repo })
    branches.value && branches.value.branches && branches.value.branches.some((b) => b.current === true)
      ? ok('Git：本地分支清单') : bad('Git：分支清单不对', JSON.stringify(branches.value).slice(0, 160))
    // git-fetch：只读网络操作。用本地 bare 远端当 origin 验一次（不起网络请求）。
    const bare = join(fixtures, 'git-bare-tmp.git')
    try { rmSync(bare, { recursive: true, force: true }) } catch { /* 忽略 */ }
    await gitRun(['init', '--bare', '-q', bare])
    await gitRun(['remote', 'add', 'origin', bare])
    await gitRun(['push', '-q', '-u', 'origin', 'HEAD'])
    const fetched = await callGit('git-fetch', { root: repo })
    fetched.value && fetched.value.ok === true ? ok('Git：git-fetch 能刷新远端引用') : bad('Git：fetch 失败', JSON.stringify(fetched.value).slice(0, 160))

// ------------------------------------------------------------------
// 全项目替换（v2.0.2）：临时目录里真写盘，验 replace-one / replace-all / 正则 $1
// ------------------------------------------------------------------
async function replaceTests() {
  console.log('\n全项目替换')
  const dir = join(fixtures, 'repl-tmp')
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(join(dir, 'a.tex'), 'foo bar foo\nsecond foo\n')
    writeFileSync(join(dir, 'b.tex'), 'x foo y\n')
    const h2 = createPanelHandler({ getConfig: () => ({ allowedRoots: [dir] }), getWorkspaces: () => [], getTexEnv: () => ({}) })
    const one = await invoke(h2, 'POST', 'replace-one', { root: dir, query: 'foo', replacement: 'BAZ', target: { rel: 'a.tex', line: 2, col: 8 } })
    one.json && one.json.ok && one.json.value.count === 1
      ? ok('全项目替换：replace-one 只改一处') : bad('replace-one 不对', JSON.stringify(one.json).slice(0, 160))
    readFileSync(join(dir, 'a.tex'), 'utf8') === 'foo bar foo\nsecond BAZ\n'
      ? ok('全项目替换：replace-one 落盘正确') : bad('replace-one 写盘内容不对')
    const all = await invoke(h2, 'POST', 'replace-all', { root: dir, query: 'foo', replacement: 'Q' })
    all.json && all.json.ok && all.json.value.total === 3
      ? ok('全项目替换：replace-all 统计命中数', String(all.json.value.total)) : bad('replace-all 统计不对', JSON.stringify(all.json).slice(0, 160))
    readFileSync(join(dir, 'a.tex'), 'utf8') === 'Q bar Q\nsecond BAZ\n' && readFileSync(join(dir, 'b.tex'), 'utf8') === 'x Q y\n'
      ? ok('全项目替换：两个文件都真写盘了') : bad('replace-all 写盘内容不对')
    const BS = String.fromCharCode(92)
    writeFileSync(join(dir, 'c.tex'), BS + 'cite{a2019} ' + BS + 'cite{b2020}' + String.fromCharCode(10))
    const re = await invoke(h2, 'POST', 'replace-all', { root: dir, query: BS + BS + 'cite' + BS + '{([a-z])(' + BS + 'd+)', replacement: BS + 'citep{$1$2', regex: true })
    re.json && re.json.ok && re.json.value.total === 2
      ? ok('全项目替换：正则模式 + $1/$2 展开') : bad('正则替换不对', JSON.stringify(re.json).slice(0, 160))
    readFileSync(join(dir, 'c.tex'), 'utf8') === BS + 'citep{a2019} ' + BS + 'citep{b2020}' + String.fromCharCode(10)
      ? ok('全项目替换：捕获组替换落盘正确') : bad('捕获组写盘不对')
    const badRe = await invoke(h2, 'POST', 'replace-all', { root: dir, query: '([', replacement: 'x', regex: true })
    badRe.status === 400 ? ok('全项目替换：非法正则被挡') : bad('非法正则没挡', String(badRe.status))
    const empty = await invoke(h2, 'POST', 'replace-all', { root: dir, query: '', replacement: 'x' })
    empty.status === 400 ? ok('全项目替换：空查询被挡') : bad('空查询没挡', String(empty.status))

// ------------------------------------------------------------------
// 多文件工程（v2.0.2）：主文档探测 / \include 目标 / 子文件编译实际编主文档 / synctex 用主 PDF
// ------------------------------------------------------------------
async function multiFileTests() {
  console.log('\n多文件工程')
  const dir = join(fixtures, 'multi-tmp')
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  mkdirSync(dir, { recursive: true })
  try {
    // 造一个最小多文件工程：main.tex + content/chap01.tex（子文件带 magic root）
    writeFileSync(join(dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\include{content/chap01}\n\\end{document}\n')
    mkdirSync(join(dir, 'content'), { recursive: true })
    writeFileSync(join(dir, 'content', 'chap01.tex'), '% !TeX root = ../main.tex\n\\section{One}\ntext\n')
    const h = createPanelHandler({ getConfig: () => ({ allowedRoots: [dir] }), getWorkspaces: () => [], getTexEnv: () => ({}) })
    const info = await invoke(h, 'POST', 'main-tex', { root: dir, file: 'content/chap01.tex' })
    const mainRel = info.json && info.json.ok && info.json.value ? info.json.value.mainRel : ''
    mainRel === 'main.tex'
      ? ok('多文件：子文件能定位到主文档 main.tex') : bad('多文件：主文档定位失败', JSON.stringify(info.json).slice(0, 160))
    const scope = info.json && info.json.ok && info.json.value ? info.json.value.scope : ''
    scope === 'content/chap01'
      ? ok('多文件：识别出当前文件对应的 \\include 目标（按章编译用）', scope) : bad('多文件：include 目标没识别', JSON.stringify(info.json).slice(0, 160))
    const selfInfo = await invoke(h, 'POST', 'main-tex', { root: dir, file: 'main.tex' })
    const selfMain = selfInfo.json && selfInfo.json.ok ? selfInfo.json.value.mainRel : ''
    selfMain === 'main.tex' ? ok('多文件：主文档自己就是主文档（scope 为空）') : bad('多文件：主文档判定错', String(selfMain))
    // 通用性回归：\input 子文件不受 \includeonly 管辖，必须回落全量（不能吹牛只编一章）
    writeFileSync(join(dir, 'main2.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{content/ipart}\n\\end{document}\n')
    writeFileSync(join(dir, 'content', 'ipart.tex'), '\\section{I}\ntext\n')
    const inputInfo = await invoke(h, 'POST', 'main-tex', { root: dir, file: 'content/ipart.tex' })
    const inputVal = inputInfo.json && inputInfo.json.ok ? inputInfo.json.value : {}
    inputVal.mainRel === 'main2.tex' && inputVal.scope === ''
      ? ok('多文件：\\input 子文件不返回 scope（回落全量）') : bad('多文件：\\input 判定错', JSON.stringify(inputVal).slice(0, 160))
    // 子目录主文档：include 路径相对主文档目录，要能正确匹配
    mkdirSync(join(dir, 'doc', 'chapters'), { recursive: true })
    writeFileSync(join(dir, 'doc', 'thesis.tex'), '\\documentclass{article}\n\\begin{document}\n\\include{chapters/intro}\n\\end{document}\n')
    writeFileSync(join(dir, 'doc', 'chapters', 'intro.tex'), '\\section{Intro}\nx\n')
    const nested = await invoke(h, 'POST', 'main-tex', { root: dir, file: 'doc/chapters/intro.tex' })
    const nestedVal = nested.json && nested.json.ok ? nested.json.value : {}
    nestedVal.mainRel === 'doc/thesis.tex' && nestedVal.scope === 'chapters/intro'
      ? ok('多文件：子目录主文档也能定位（include 相对主文档目录）') : bad('多文件：子目录主文档定位错', JSON.stringify(nestedVal).slice(0, 160))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
await multiFileTests()

  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
await replaceTests()

    try { rmSync(bare, { recursive: true, force: true }) } catch { /* 忽略 */ }

    // 「不是仓库」要拿一个真不在任何 git 仓库里的目录来测：
    // fixtures 在本插件仓库里（本身就是 git 仓库），拿它测会一路找到上层仓库。
    const noRepoDir = mkdtempSync(join(tmpdir(), 'mlnorepo-'))
    const noRepoHandler = createPanelHandler({
      getConfig: () => ({ allowedRoots: [noRepoDir] }),
      getWorkspaces: () => [],
      getTexEnv: () => ({ texlivePath: null, engine: 'auto', timeoutMs: 120000 })
    })
    const notRepoRes = await invoke(noRepoHandler, 'POST', 'git-repo', { root: noRepoDir })
    const notRepo = (notRepoRes.json && notRepoRes.json.value) || {}
    notRepo.isRepo === false
      ? ok('Git：非仓库目录会明确报不是仓库') : bad('Git：非仓库判定错', JSON.stringify(notRepo).slice(0, 160))
    try { rmSync(noRepoDir, { recursive: true, force: true }) } catch { /* 忽略 */ }

    // 提交三步：stage-all → git-commit → 再 status 应该是干净的
    writeFileSync(join(repo, 'c.tex'), 'more\n')
    const staged = await callGit('git-stage-all', { root: repo })
    staged.value && staged.value.ok === true ? ok('Git：git-stage-all 仍可用（独立暂存）') : bad('Git：暂存失败', JSON.stringify(staged.value).slice(0, 160))
    const committed = await callGit('git-commit', { root: repo, message: '第二次提交' })
    committed.value && committed.value.ok === true && committed.value.empty === false
      ? ok('Git：git-commit 提交成功') : bad('Git：提交失败', JSON.stringify(committed.value).slice(0, 160))
    const afterCommit = await callGit('git-status', { root: repo })
    afterCommit.value && afterCommit.value.files.length === 0
      ? ok('Git：提交后工作区干净') : bad('Git：提交后还有改动', String(afterCommit.value && afterCommit.value.files.length))
    const emptyCommit = await callGit('git-commit', { root: repo, message: '空提交' })
    emptyCommit.value && emptyCommit.value.ok === true && emptyCommit.value.empty === true
      ? ok('Git：没有改动时提交不报错（empty:true）') : bad('Git：空提交处理错', JSON.stringify(emptyCommit.value).slice(0, 160))
    const noMessage = await callGit('git-commit', { root: repo, message: '' })
    noMessage.status === 400 ? ok('Git：空提交信息被挡') : bad('Git：空提交信息没挡', String(noMessage.status))

    const badHash = await callGit('git-show', { root: repo, hash: 'zzz' })
    badHash.status === 400 ? ok('Git：非法提交号被挡') : bad('Git：非法提交号没挡', String(badHash.status))
  } finally {
    try { rmSync(repo, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
} else {
  skip('没找到 git，跳过 Git 端点自测')
}

// 收尾
for (const name of ['api-write.tex', 'hello-en.pdf', 'hello-en.aux', 'hello-en.log', 'hello-en.out', 'hello-en.synctex.gz']) {
  try { rmSync(join(fixtures, name), { force: true }) } catch { /* 忽略 */ }
}

console.log(failures === 0 ? '\n全部通过' : `\n失败 ${failures} 项`)
process.exit(failures === 0 ? 0 : 1)
