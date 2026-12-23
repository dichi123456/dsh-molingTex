/**
 * 冒烟测试：不起 DSH，直接用假 ctx 注册工具，然后真跑一遍编译链路。
 *
 *   node test/smoke.mjs            # 注册 / 识别 / status / outline / quick / 失败路径
 *   node test/smoke.mjs --full     # 额外跑 full、中文、SyncTeX、clean
 *
 * 退出码非 0 表示失败，便于人工回归。
 * 注意：本文件含中文，别用 PowerShell 的 Get-Content/Set-Content 往返改写（会变乱码）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'
import { API_PREFIX } from '../lib/server.js'
import { PRESENT_PREFIX } from '../lib/present.js'
import { compileDocument, parseTexRootComment, pickLatexEngine, pdfHasObjectStream, prepareFigureShadow } from '../lib/latex.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, 'fixtures')
const fullMode = process.argv.includes('--full')

let failures = 0
const ok = (label, detail = '') => console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
const bad = (label, detail = '') => { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }

/** 校验返回值是否满足 output.schema 的必填键与类型（够用的轻量检查）。 */
function checkSchema(tool, value) {
  const schema = tool.output.schema
  for (const key of schema.required || []) {
    if (!Object.hasOwn(value, key)) return `缺少返回值字段 ${key}`
  }
  for (const [key, node] of Object.entries(schema.properties || {})) {
    if (!Object.hasOwn(value, key)) continue
    const actual = value[key]
    const expected = node.type
    if (!expected) continue
    const typeOk = expected === 'array'
      ? Array.isArray(actual)
      : expected === 'integer'
        ? Number.isInteger(actual)
        : expected === 'null'
          ? actual === null
          : typeof actual === (expected === 'number' ? 'number' : expected)
    if (!typeOk) return `${key} 类型不符：期望 ${expected}，得到 ${Array.isArray(actual) ? 'array' : typeof actual}`
  }
  return null
}

/** 注册工具（假 ctx：只实现 tools.register；inject 故意不激活，模拟没有 webServer 的组合）。 */
const tools = new Map()
const ctx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    }
  },
  get: () => undefined,
  on: () => () => {},
  inject: () => {}
}
apply(ctx, {})

const call = async (name, args) => {
  const tool = tools.get(name)
  if (!tool) throw new Error(`工具未注册：${name}`)
  const value = await tool.execute(args, {
    signal: new AbortController().signal,
    arguments: args,
    name
  })
  const problem = checkSchema(tool, value)
  if (problem) throw new Error(`${name} 返回不符合 output.schema：${problem}`)
  const blocks = tool.output.render(args, value)
  if (!Array.isArray(blocks) || blocks[0]?.type !== 'text') throw new Error(`${name} render 未返回文本块`)
  return { value, rendered: blocks[0].text }
}

console.log('1) 工具注册')
const expected = ['latex_compile', 'latex_status', 'latex_synctex', 'latex_clean', 'latex_outline']
for (const toolName of expected) {
  tools.has(toolName) ? ok(toolName) : bad(`${toolName} 未注册`)
}

console.log('2) 引擎自动识别')
pickLatexEngine('\\documentclass[UTF8]{ctexart}') === 'xelatex'
  ? ok('ctex → xelatex')
  : bad('ctex 未识别为 xelatex', pickLatexEngine('\\documentclass[UTF8]{ctexart}'))
pickLatexEngine('\\documentclass{article}') === 'pdflatex'
  ? ok('article → pdflatex')
  : bad('article 未识别为 pdflatex', pickLatexEngine('\\documentclass{article}'))

console.log('3) latex_status')
try {
  const { value, rendered } = await call('latex_status', {})
  console.log(rendered.split('\n').map((line) => `     ${line}`).join('\n'))
  value.found ? ok('探测到 TeX 发行版', value.binDir) : bad('未探测到 TeX 发行版')
} catch (error) {
  bad('latex_status 抛错', String(error.message))
}

console.log('4) latex_outline')
try {
  const { value, rendered } = await call('latex_outline', { file: join(fixtures, 'hello-en.tex') })
  console.log(rendered.split('\n').map((line) => `     ${line}`).join('\n'))
  value.sections.length >= 4 ? ok('解析出章节', `${value.sections.length} 条`) : bad('章节数量异常', String(value.sections.length))
} catch (error) {
  bad('latex_outline 抛错', String(error.message))
}

console.log('5) latex_compile（quick）')
try {
  const { value, rendered } = await call('latex_compile', { file: join(fixtures, 'hello-en.tex'), mode: 'quick' })
  console.log(rendered.split('\n').slice(0, 12).map((line) => `     ${line}`).join('\n'))
  if (value.success && value.pdfPath && existsSync(value.pdfPath)) ok('产出 PDF', value.pdfPath)
  else bad('quick 编译未产出 PDF', `engine=${value.engine} exit=${value.exitCode} errors=${value.errors.length}`)
  value.engine === 'pdflatex' ? ok('自动选了 pdflatex') : bad('引擎自动识别结果异常', value.engine)
} catch (error) {
  bad('latex_compile 抛错', String(error.message))
}

console.log('6) 同一份文档并发编译被串行化（面板与工具不会互相踩 aux）')
try {
  const { compileDocument } = await import('../lib/latex.js')
  const scratch = mkdtempSync(join(tmpdir(), 'latex-tools-lock-'))
  const doc = join(scratch, 'locked.tex')
  writeFileSync(doc, [
    '\\documentclass{article}',
    '\\begin{document}',
    'serialized',
    '\\end{document}',
    ''
  ].join('\n'))
  // 两趟同时发起：没排队时两个引擎会抢同一批 aux，后写的那趟读到半截文件。
  const [a, b] = await Promise.all([
    compileDocument({ filePath: doc, mode: 'quick' }),
    compileDocument({ filePath: doc, mode: 'quick' })
  ])
  a.success && b.success
    ? ok('并发两趟都编译成功（按主文件名串行）', `${(a.durationMs / 1000).toFixed(1)}s + ${(b.durationMs / 1000).toFixed(1)}s`)
    : bad('并发编译失败', `${a.success}/${b.success} ${(a.errors[0] || {}).message || ''}`)
  rmSync(scratch, { recursive: true, force: true })
} catch (error) {
  bad('并发编译抛错', String(error.message))
}

console.log('7) latex_compile（失败路径：错误必须带 file:line）')
try {
  const scratch = mkdtempSync(join(tmpdir(), 'latex-tools-smoke-'))
  const broken = join(scratch, 'broken.tex')
  writeFileSync(broken, [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Broken}',
    'This line has a deliberate error: \\undefinedcommandhere',
    '\\end{document}',
    ''
  ].join('\n'))
  const { value, rendered } = await call('latex_compile', { file: broken, mode: 'quick' })
  console.log(rendered.split('\n').slice(0, 7).map((line) => `     ${line}`).join('\n'))
  if (value.success) bad('坏文件竟然编译成功')
  else if (value.errors.some((issue) => issue.line === 4)) ok('错误带出行号', 'L4')
  else bad('错误缺少行号', JSON.stringify(value.errors))
  rmSync(scratch, { recursive: true, force: true })
} catch (error) {
  bad('失败路径抛错', String(error.message))
}

console.log('8) 工具相对路径不依赖会话 cwd（墨灵打开的项目优先）')
try {
  // 用户切到别的对话框项目时，墨灵面板仍开着 fixtures 这个项目：
  // `latex_outline({file:'hello-en.tex'})` 必须还能找到，而不是按会话 cwd 报文件不存在。
  const other = new Map()
  const otherCtx = {
    tools: { register(definition) { other.set(definition.name, definition); return () => other.delete(definition.name) } },
    get: () => undefined,
    on: () => () => {},
    inject: () => {}
  }
  apply(otherCtx, { allowedRoots: [fixtures] })
  const scratchCwd = mkdtempSync(join(tmpdir(), 'latex-tools-cwd-'))
  const exec = {
    signal: new AbortController().signal,
    arguments: { file: 'hello-en.tex' },
    name: 'latex_outline',
    agent: { session: { header: { cwd: scratchCwd } } }
  }
  const value = await other.get('latex_outline').execute({ file: 'hello-en.tex' }, exec)
  value.sections.length >= 4
    ? ok('会话 cwd 之外也能解析相对路径', `${value.sections.length} 条章节 / cwd=${scratchCwd}`)
    : bad('相对路径仍绑在会话 cwd 上', JSON.stringify(value).slice(0, 120))
  rmSync(scratchCwd, { recursive: true, force: true })
} catch (error) {
  bad('相对路径兜底抛错', String(error.message))
}

if (fullMode) {
  console.log('9) latex_compile（full）')
  try {
    const { value, rendered } = await call('latex_compile', { file: join(fixtures, 'hello-en.tex'), mode: 'full' })
    console.log(rendered.split('\n').slice(0, 10).map((line) => `     ${line}`).join('\n'))
    value.success ? ok('full 编译成功', `${value.passes} 趟 / ${(value.durationMs / 1000).toFixed(1)}s`) : bad('full 编译失败')
  } catch (error) {
    bad('full 编译抛错', String(error.message))
  }

  console.log('10) latex_compile（中文 / xelatex）')
  try {
    const { value, rendered } = await call('latex_compile', { file: join(fixtures, 'hello-zh.tex'), mode: 'full' })
    console.log(rendered.split('\n').slice(0, 10).map((line) => `     ${line}`).join('\n'))
    value.engine === 'xelatex' ? ok('选了 xelatex') : bad('中文文档未选 xelatex', value.engine)
    value.success ? ok('中文编译成功') : bad('中文编译失败', `${value.errors.length} 条错误`)
  } catch (error) {
    bad('中文编译抛错', String(error.message))
  }

  console.log('11) latex_compile（once 单趟编译）')
  try {
    // 用户 2026-11-16 要求：「新增一个只编译一次，带图的编译方式」（后去掉「带图」字样）
    // once = 一趟完整排版（不 draft，图片照常插入），不跑 bibtex、不补趟
    const { value, rendered } = await call('latex_compile', { file: join(fixtures, 'hello-en.tex'), mode: 'once' })
    console.log(rendered.split('\n').slice(0, 10).map((line) => `     ${line}`).join('\n'))
    value.success ? ok('once 编译成功', `${value.passes} 趟 / ${(value.durationMs / 1000).toFixed(1)}s`) : bad('once 编译失败')
    value.passes <= 2 ? ok('once 只排版一趟（最多多一次 PDF 后端）', `passes=${value.passes}`) : bad('once 跑了多趟', `passes=${value.passes}`)
    const noBib = !value.bibtex || value.bibtex.ran === false
    noBib ? ok('once 不跑 bibtex') : bad('once 竟然跑了 bibtex')
  } catch (error) {
    bad('once 编译抛错', String(error.message))
  }

  console.log('12) latex_synctex（forward）')
  try {
    const { value, rendered } = await call('latex_synctex', {
      direction: 'forward',
      tex: join(fixtures, 'hello-en.tex'),
      line: 20,
      pdf: join(fixtures, 'hello-en.pdf')
    })
    console.log(`     ${rendered}`)
    value.success ? ok('正向同步拿到页码', `page=${value.page}`) : bad('正向同步失败', value.error || '')
  } catch (error) {
    bad('latex_synctex 抛错', String(error.message))
  }

  console.log('13) latex_clean')
  try {
    const { value, rendered } = await call('latex_clean', { file: join(fixtures, 'hello-en.tex') })
    console.log(`     ${rendered.split('\n')[0]}`)
    ok('清理辅助文件', `${value.deleted.length} 个`)
    existsSync(join(fixtures, 'hello-en.tex')) ? ok('未误删 .tex') : bad('.tex 被删除')
  } catch (error) {
    bad('latex_clean 抛错', String(error.message))
  }

  console.log('14) 日志解析：带 file:line 的警告不能被当成错误')
  try {
    const { parseLog } = await import('../lib/latex.js')
    // -file-line-error 下警告也是「文件:行: 内容」格式，以前一律进 errors
    // → 面板报「编译失败 · N 条」而 PDF 明明成功（用户 2026-11-16 报）
    const log = [
      './main.tex:12: Package hyperref Warning: Token not allowed in a PDF string (Unicode):',
      './main.tex:274: Underfull \\hbox (badness 10000) in paragraph at lines 274--274',
      './main.tex:5: LaTeX Warning: Reference `fig1\' on page 1 undefined on input line 5.',
      './main.tex:88: ! Undefined control sequence.',
      '\\badmacro ->\\foo',
      'l.88 \\badmacro'
    ].join('\n')
    const parsed = parseLog(log, 'E:\\proj\\main.tex')
    parsed.errors.length === 1 && /Undefined control sequence/.test(parsed.errors[0].message)
      ? ok('只有真错误进 errors', `${parsed.errors.length} 条错误`)
      : bad('警告被当成错误了', JSON.stringify(parsed.errors.map((e) => e.message)))
    parsed.warnings.length === 3
      ? ok('三条警告都归到 warnings（hyperref / Underfull / LaTeX Warning）', `${parsed.warnings.length} 条`)
      : bad('警告数量不对', JSON.stringify(parsed.warnings.map((w) => w.message)))
    parsed.warnings[0].line === 12 && parsed.errors[0].line === 88
      ? ok('警告与错误都保留行号（可点击跳转）')
      : bad('行号丢了', JSON.stringify(parsed.warnings[0]))
  } catch (error) {
    bad('日志解析测试抛错', String(error.message))
  }

  console.log('15) 编译失败兜底：PDF 后端崩了要给可读原因，不能只说「编译失败」')
  try {
    const { parseLog, pdfBackendFatal, PDF_BACKEND_RETRIES } = await import('../lib/latex.js')
    // 用户 m05857 的真实症状：exit≠0、.log 里零 LaTeX 错误、只显示「编译失败」
    pdfBackendFatal('xdvipdfmx:fatal: pdf_link_obj(): passed invalid object.')
      === 'PDF 写出失败（xdvipdfmx）：pdf_link_obj(): passed invalid object.'
      ? ok('识别 xdvipdfmx fatal 并给出原文')
      : bad('xdvipdfmx fatal 没被识别', String(pdfBackendFatal('xdvipdfmx:fatal: pdf_link_obj(): passed invalid object.')))
    const noOutput = pdfBackendFatal('No output PDF file written.')
    noOutput !== null && noOutput.indexOf('No output PDF file written') >= 0
      ? ok('识别「没有生成输出文件」')
      : bad('No output PDF file written 没被识别', String(noOutput))
    pdfBackendFatal('fwrite: Broken pipe') !== null
      ? ok('识别管道中断（fwrite: Broken pipe）')
      : bad('Broken pipe 没被识别')
    pdfBackendFatal('This is just a normal log\nwith nothing wrong') === null
      ? ok('普通日志不误判为后端故障')
      : bad('普通日志被误判了')
    PDF_BACKEND_RETRIES === 2
      ? ok('自动重跑上限是 2 趟（不是死循环）')
      : bad('PDF_BACKEND_RETRIES 不是 2', String(PDF_BACKEND_RETRIES))
    // 排版本身成功、只是 PDF 后端崩：日志里确实没有 LaTeX 错误
    parseLog('xdvipdfmx:fatal: pdf_link_obj(): passed invalid object.\nNo output PDF file written.', 'E:\\proj\\main.tex').errors.length === 0
      ? ok('PDF 后端故障不会被 parseLog 误记成 LaTeX 错误（由兜底单独给原因）')
      : bad('后端故障被 parseLog 当成了 LaTeX 错误')
    const src = readFileSync(new URL('../lib/latex.js', import.meta.url), 'utf8')
    const hasFallback = src.indexOf('if (!success && !parsed.errors.length && !aborted') >= 0
    hasFallback
      ? ok('exit≠0 且无错误条目时补兜底 error')
      : bad('缺失败兜底分支')
    const hasRetry = src.indexOf('pdfRetries += 1') >= 0 && src.indexOf('while (attempt < PDF_BACKEND_RETRIES)') >= 0
    hasRetry
      ? ok('重试循环接线（attempt 计数 + 上限）')
      : bad('重试循环没接线')
    const guarded = src.indexOf('parseLog(lastLog, filePath).errors.length) break') >= 0
    guarded
      ? ok('重试只针对「没有 LaTeX 错误」的失败，真错误不重跑')
      : bad('重试条件缺「无 LaTeX 错误」保护')

    // 提速改造（m06257）：中间趟只排版不写 PDF，最后单独调一次 xdvipdfmx
    const noPdfFlag = src.indexOf("const noPdfIntermediate = engine === 'xelatex' && mode !== 'quick'") >= 0
    noPdfFlag
      ? ok('中间趟 -no-pdf 只对 xelatex 且非 quick 生效（pdflatex 不受影响）')
      : bad('缺 noPdfIntermediate 判定')
    const noPdfArgs = src.indexOf("if (noPdfIntermediate) args = ['-no-pdf', ...args]") >= 0
    noPdfArgs
      ? ok('中间趟参数真的带上 -no-pdf')
      : bad('-no-pdf 没接进 args')
    const hasBackend = src.indexOf('const runPdfBackend = async () => {') >= 0
      && src.indexOf("const args = ['-q', `${base}.xdv`]") >= 0
    hasBackend
      ? ok('最后单独调一次 xdvipdfmx 写 PDF（复用同一份 .xdv）')
      : bad('缺 runPdfBackend 或它的参数')
    const backendGuarded = src.indexOf('if (!aborted && noPdfIntermediate) {') >= 0
      && src.indexOf('const backend = await runPdfBackend()') >= 0
    backendGuarded
      ? ok('写 PDF 那一步也受 noPdfIntermediate 保护（不会对 pdflatex 跑 xdvipdfmx）')
      : bad('runPdfBackend 调用没被 noPdfIntermediate 包住')
    const typesetOnly = src.indexOf("passes.filter((item) => item.backend !== 'xdvipdfmx')") >= 0
      && src.indexOf('lastTypeset.code === undefined || lastTypeset.code === 0') >= 0
    typesetOnly
      ? ok('成败看最后一趟排版，写 PDF 那趟单独算（否则会被后端故障判死）')
      : bad('success 判定没排除 xdvipdfmx 那一趟')
    // 新增「单趟编译」模式：只跑一趟完整排版，不 draft、不跑 bibtex、不补趟
    const onceBranch = src.indexOf("} else if (mode === 'once') {") >= 0
    onceBranch
      ? ok('latex.js 有 once 分支（单趟编译）')
      : bad('缺 once 分支')
    const onceNoDraft = src.indexOf("const first = await runEngine(false)\n    aborted = first.aborted\n    if (!aborted && noPdfIntermediate) {") >= 0
    onceNoDraft
      ? ok('once 用完整排版（runEngine(false)，图片照常插入）')
      : bad('once 走了 draft 或没接 PDF 后端')
    const onceNoBib = /else if \(mode === 'once'\) \{[\s\S]{0,400}?\n  \} else \{/.test(src)
      && !/else if \(mode === 'once'\) \{[\s\S]{0,400}?runBibtex/.test(src)
    onceNoBib
      ? ok('once 不跑 bibtex（省一趟等待）')
      : bad('once 分支里跑了 bibtex')
    // 用户 m00001 报「编译子 tex 出来的还是全量 PDF」：quick 档走 runEngine(true)，
    // 而 argv 分支顺序让 draft 先命中 → \includeonly 被丢掉 → 选「无图编译」就退回全量。
    const scopeWithDraft = src.indexOf('} else if (draft || extraDefs) {') >= 0
    scopeWithDraft
      ? ok('无图编译（draft）与按章 scope 走同一个分支（不再互相挡）')
      : bad('draft 分支仍然把 extraDefs 挡掉了')
    const bothInArgs = src.indexOf('const draftPrefix = draft ?') >= 0
      && src.indexOf('${draftPrefix}${extraDefs}') > src.indexOf('const draftPrefix = draft ?')
    bothInArgs
      ? ok('argv 里 draft 宏前缀与 extraDefs 拼进同一条 -jobname 命令')
      : bad('draft 宏前缀没和 extraDefs 拼在一起')
  } catch (error) {
    bad('编译失败兜底测试抛错', String(error.message))
  }

  console.log('16) 辅助文件脏标记：失败只标脏、下次开编先清、手动 clean 撤标记')
  try {
    const {
      auxDamageLikely,
      markAuxDirty,
      isAuxDirty,
      recoverDirtyAux,
      clearAuxDirty
    } = await import('../lib/latex.js')
    const dir = join(fixtures, 'dirty-proj')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const main = join(dir, 'main.tex')
    writeFileSync(main, '\\documentclass{article}\n\\begin{document}hi\\end{document}\n')
    writeFileSync(join(dir, 'main.aux'), '\\relax\n\\@writefile{toc}{半截')
    writeFileSync(join(dir, 'main.nav'), 'partial')
    writeFileSync(join(dir, 'main.toc'), 'keep-me')

    isAuxDirty(main) === null
      ? ok('一开始没有脏标记')
      : bad('初始就有脏标记', JSON.stringify(isAuxDirty(main)))

    // 「这一趟死在半路」的四种信号都要认，普通 LaTeX 错误不许认（否则每次报错都清文件）
    const signals = [
      ['Emergency stop', '! Emergency stop.'],
      ['fatal', 'xdvipdfmx:fatal: pdf_link_obj(): passed invalid object.'],
      ['No output PDF file written', 'No output PDF file written.'],
      ['中断', 'anything']
    ]
    let signalOk = true
    for (const [label, log] of signals) {
      if (!auxDamageLikely(log, label === '中断')) {
        signalOk = false
        bad(`没认出「${label}」这种中断`)
      }
    }
    if (signalOk) ok('Emergency stop / fatal / No output PDF / 中断 都算「这趟死在半路」')
    auxDamageLikely('! Undefined control sequence.', false) === false
      ? ok('普通 LaTeX 错误不算半路中断（不该清辅助文件）')
      : bad('普通错误被当成中断了')

    markAuxDirty(main, ['main.aux', 'main.nav'])
    const entry = isAuxDirty(main)
    entry && entry.files.length === 2
      ? ok('标记写进临时目录后能读回来')
      : bad('标记读不回来', JSON.stringify(entry))

    const recovered = recoverDirtyAux(main)
    recovered.length === 2 && recovered.includes('main.aux') && recovered.includes('main.nav')
      ? ok('下次开编前把标记过的两个辅助文件清掉')
      : bad('恢复清错了', JSON.stringify(recovered))
    !existsSync(join(dir, 'main.aux')) && !existsSync(join(dir, 'main.nav'))
      ? ok('半截的 .aux / .nav 真的删了')
      : bad('该删的辅助文件还在')
    existsSync(join(dir, 'main.toc'))
      ? ok('没被标记的 .toc 一根毫毛都没动（不是无脑 clean）')
      : bad('把没标记的 .toc 也删了')
    isAuxDirty(main) === null
      ? ok('清完标记一起撤掉（不会反复清）')
      : bad('清完标记还在')

    markAuxDirty(main, ['main.aux'])
    clearAuxDirty(main) === true && clearAuxDirty(main) === false
      ? ok('手动 clean 撤标记：第一次 true、再撤 false')
      : bad('clearAuxDirty 幂等性不对')

    // 章节级辅助文件在子目录里（content/chap01.aux）：要按相对路径清，别被 basename 拍平
    mkdirSync(join(dir, 'content'), { recursive: true })
    writeFileSync(join(dir, 'content', 'chap01.aux'), '\\relax\n\\@writefile{toc}{半截')
    markAuxDirty(main, ['content/chap01.aux'])
    const subRecovered = recoverDirtyAux(main)
    subRecovered.length === 1 && !existsSync(join(dir, 'content', 'chap01.aux'))
      ? ok('子目录里的章节 .aux 也清得掉（按相对路径，不拍平到主目录）')
      : bad('子目录 .aux 没清掉', JSON.stringify(subRecovered))

    writeFileSync(join(dir, 'main.aux'), 'x')
    markAuxDirty(join(dir, 'MAIN.TEX'), ['main.aux'])
    isAuxDirty(main) !== null
      ? ok('Windows 路径大小写不敏感（MAIN.TEX 与 main.tex 算同一份）')
      : bad('大小写不同就认不出同一份文档了')
    recoverDirtyAux(main)
    rmSync(dir, { recursive: true, force: true })

    // 真编译跑一遍完整回合：把 .aux 截断在宏中间 → 下一趟必然编不过，
    // 而这一趟「读到坏 aux 就退出」，自己根本没写过它（mtime 没变），
    // 光看「这一趟写过谁」认不出来 → 必须靠日志认出坏的是哪个 aux。
    const status = await call('latex_status', {})
    const binDir = status && status.value && status.value.binDir ? status.value.binDir : ''
    if (!binDir) {
      console.log('     （没探测到 TeX 发行版，跳过真编译回合）')
    } else {
      const proj = mkdtempSync(join(tmpdir(), 'moling-auxdirty-'))
      const mainTex = join(proj, 'main.tex')
      writeFileSync(mainTex, [
        '\\documentclass{article}',
        '\\begin{document}',
        'root',
        '\\end{document}',
        ''
      ].join('\n'))
      const opts = { filePath: mainTex, engine: 'pdflatex', mode: 'once', texlivePath: binDir }
      const first = await compileDocument(opts)
      first.success
        ? ok('回合 1：先编通一次（留下一份正常的 aux）')
        : bad('回合 1 没编通', JSON.stringify(first.errors).slice(0, 200))
      const auxFile = join(proj, 'main.aux')
      const good = readFileSync(auxFile, 'utf8')
      writeFileSync(auxFile, good.slice(0, Math.max(20, Math.floor(good.length * 0.5))))
      const second = await compileDocument(opts)
      !second.success
        ? ok('回合 2：aux 被截断后确实编不过（用户遇到的现场）')
        : bad('截断 aux 居然还编通了')
      const marked = isAuxDirty(mainTex)
      marked && marked.files.includes('main.aux')
        ? ok('回合 2：失败后把日志点名的 main.aux 记成脏（不再只看 mtime）')
        : bad('坏 aux 没被记成脏', JSON.stringify(marked))
      const third = await compileDocument(opts)
      third.success && third.recovered.includes('main.aux')
        ? ok('回合 3：不用手点「从头编译」，下一趟自己清掉脏 aux 就编通了')
        : bad('回合 3 还得手动清理', 'success=' + third.success + ' recovered=' + JSON.stringify(third.recovered))
      rmSync(proj, { recursive: true, force: true })
    }

    // 接线：失败分支标脏、成功分支撤标记、开编前先恢复
    const src = readFileSync(new URL('../lib/latex.js', import.meta.url), 'utf8')
    src.indexOf('const recovered = mode === \'clean\' ? [] : recoverDirtyAux(filePath)') >= 0
      ? ok('开编前先恢复上次的脏文件（clean 模式跳过，它本来就全清）')
      : bad('开编前没调 recoverDirtyAux')
    // 判据从「像半路中断」放宽到「只要没编通」：.aux 被截断在宏中间时日志里只有一句
    // 普通排版错误，以前不算中断 → 不标脏 → 下一趟继续读半截 .aux，每次都得手点从头编译。
    const markBlock = /if \(!success\) \{[\s\S]{0,300}?markAuxDirty\(filePath, damaged\)/.exec(src)
    markBlock
      ? ok('只要没编通就标记这一趟写坏的辅助文件（不再只认半路中断）')
      : bad('失败分支没标脏')
    src.indexOf('if (!success && auxDamageLikely(lastLog, aborted))') < 0
      ? ok('不再用 auxDamageLikely 把关失败标脏（普通排版错误也要标）')
      : bad('失败标脏还被 auxDamageLikely 卡着')
    const clearOnSuccess = /else if \(success\) \{[\s\S]{0,80}?clearAuxDirty\(filePath\)/.exec(src)
    clearOnSuccess
      ? ok('编通了就撤掉旧标记')
      : bad('成功分支没撤标记')
    src.indexOf('recovered,') >= 0
      ? ok('返回值带上 recovered（面板要告诉用户清过什么）')
      : bad('返回值缺 recovered')
    const serverSrc = readFileSync(new URL('../lib/server.js', import.meta.url), 'utf8')
    const serverClearsDirty = /clean\(payload\)[\s\S]{0,300}?clearAuxDirty\(target\)/.test(serverSrc)
    serverClearsDirty
      ? ok('面板「清理」按钮也撤脏标记')
      : bad('server clean 没撤标记')
    const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    indexSrc.indexOf("'passCodes', 'pdfRetries'") >= 0
      ? ok('latex_compile 输出 schema 声明了 passCodes / pdfRetries（code mode 不再判整次失败）')
      : bad('schema 还缺 passCodes / pdfRetries')
    indexSrc.indexOf("'recovered'") >= 0
      ? ok('schema 也声明了 recovered')
      : bad('schema 缺 recovered')
    // synctex.exe 在中文 Windows 上吐 GBK：按 UTF-8 解出来的中文路径全是 U+FFFD，
    // 客户端就永远匹配不到文件 → 点 PDF 只会在已打开的 tex 之间来回滚。
    const synctexSrc = readFileSync(new URL('../lib/synctex.js', import.meta.url), 'utf8')
    const gbkArg = synctexSrc.slice(synctexSrc.indexOf('runProcess(bin, args'))
    gbkArg.indexOf("encoding: 'gbk'") >= 0 && gbkArg.indexOf("encoding: 'gbk'") < 120
      ? ok('synctex 输出按 GBK 解码（中文路径才对得上）')
      : bad('synctex 还用 UTF-8 解输出')
  } catch (error) {
    bad('辅助文件脏标记测试抛错', String(error.message))
  }

  console.log('17) 插图净化：含对象流的 PDF 图重写成扁平结构（消除 xdvipdfmx 缺陷）')
  try {
    const dir = mkdtempSync(join(tmpdir(), 'moling-fig-'))
    const flat = join(dir, 'flat.pdf')
    const objstm = join(dir, 'objstm.pdf')
    writeFileSync(flat, '%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n%%EOF\n')
    writeFileSync(objstm, '%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 3 >>\nendobj\n2 0 obj\n<< /Type /XRef >>\nendobj\n%%EOF\n')

    pdfHasObjectStream(flat) === false
      ? ok('扁平 PDF 不算含对象流')
      : bad('扁平 PDF 被判成含对象流了')
    pdfHasObjectStream(objstm) === true
      ? ok('带 /ObjStm 的 PDF 能认出来')
      : bad('认不出 /ObjStm')
    writeFileSync(join(dir, 'xref-only.pdf'), '%PDF-1.5\n9 0 obj\n<< /Type /XRef /Size 9 >>\nendobj\n%%EOF\n')
    pdfHasObjectStream(join(dir, 'xref-only.pdf')) === true
      ? ok('只有 /Type /XRef（无 /ObjStm）也算（同样会触发缺陷）')
      : bad('漏判 /Type /XRef')
    pdfHasObjectStream(join(dir, 'nope.pdf')) === false
      ? ok('文件不存在时安全返回 false（不抛错）')
      : bad('读不到文件时应该返回 false')

    // 没有含对象流的图 → 不该建影子目录，编译行为保持原样
    writeFileSync(join(dir, 'doc.tex'), '\\documentclass{article}\\begin{document}x\\end{document}\n')
    const none = await prepareFigureShadow(join(dir, 'doc.tex'), {})
    none === null
      ? ok('没有需要净化的图时返回 null（编译路径完全不变）')
      : bad('本该返回 null', JSON.stringify(none))

    // 有含对象流的图但 pdftocairo 不可用 → 也不该炸，返回 null 或空重写
    writeFileSync(
      join(dir, 'doc2.tex'),
      '\\documentclass{article}\\begin{document}\\includegraphics{objstm.pdf}\\end{document}\n'
    )
    let degraded = null
    try {
      degraded = await prepareFigureShadow(join(dir, 'doc2.tex'), { texlivePath: 'Z:\\no-such-texlive' })
    } catch (error) {
      bad('pdftocairo 缺失时抛错了', String(error.message))
    }
    if (degraded === null || degraded.rewritten.length === 0) {
      ok('pdftocairo 不可用时安静退化（不改编译行为）')
    } else {
      bad('没有 pdftocairo 却声称重写过', JSON.stringify(degraded.rewritten))
    }

    // 接线：TEXINPUTS 必须在排版之前拼好，否则 .xdv 里记的还是原图路径
    const src = readFileSync(new URL('../lib/latex.js', import.meta.url), 'utf8')
    const texinputsIdx = src.indexOf('env.TEXINPUTS = `${figureShadow.shadowDir}')
    const firstRunIdx = src.indexOf('await runEngine(')
    texinputsIdx >= 0 && firstRunIdx > texinputsIdx
      ? ok('TEXINPUTS 在第一次排版之前就设好（后端阶段再设无效）')
      : bad('TEXINPUTS 拼接位置不对', `texinputs=${texinputsIdx} run=${firstRunIdx}`)
    src.indexOf('await prepareFigureShadow(filePath, { texlivePath, signal })') >= 0
      ? ok('开编前先准备净化插图')
      : bad('没调 prepareFigureShadow')
    const shadowGuard = /if \(engine !== 'latexmk'\) \{[\s\S]{0,300}?prepareFigureShadow/.exec(src)
    shadowGuard
      ? ok('latexmk 引擎跳过净化（它自己管图）')
      : bad('没对 latexmk 做跳过')

    const indexSrc2 = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    indexSrc2.indexOf("'figuresRewritten'") >= 0
      ? ok('schema 声明了 figuresRewritten')
      : bad('schema 缺 figuresRewritten')
    indexSrc2.indexOf('已净化 ${value.figuresRewritten}') >= 0
      ? ok('结果里会说明净化了几张图（不默默处理）')
      : bad('结果没提净化数量')
    src.indexOf('figuresRewritten: figureShadow ? figureShadow.rewritten.length : 0') >= 0
      ? ok('返回值带上 figuresRewritten')
      : bad('返回值缺 figuresRewritten')
    const swallowGuard = src.indexOf('} catch { figureShadow = null }') >= 0
    swallowGuard
      ? ok('净化失败不影响编译（异常吞掉退回原图）')
      : bad('净化异常没兜住')

    rmSync(dir, { recursive: true, force: true })
  } catch (error) {
    bad('插图净化测试抛错', String(error.message))
  }

  console.log('18) 多级工程：编子 tex 要认主文档并只编这一章（\includeonly）')
  try {
    const dir = mkdtempSync(join(tmpdir(), 'moling-multifile-'))
    mkdirSync(join(dir, 'content'), { recursive: true })
    writeFileSync(join(dir, 'main.tex'), [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\include{content/chap01}',
      '\\include{content/chap02}',
      '\\end{document}',
      ''
    ].join('\n'))
    writeFileSync(join(dir, 'content', 'chap01.tex'), 'CHAPONE-MARK\n')
    writeFileSync(join(dir, 'content', 'chap02.tex'), 'CHAPTWO-MARK\n')

    // 不开编译器，只验「认主文档 + 算出 \includeonly 目标」这一段决策
    const { resolveCompileTarget, resolveScopeFor } = await import('../lib/latex.js')
    const existsRel = (rel) => existsSync(join(dir, rel))
    const readText = (rel) => { try { return readFileSync(join(dir, rel), 'utf8') } catch { return '' } }
    const listTexFiles = () => ['main.tex', 'content/chap01.tex', 'content/chap02.tex']
    const mainRel = resolveCompileTarget({ currentRel: 'content/chap02.tex', existsRel, readText, listTexFiles })
    mainRel === 'main.tex'
      ? ok('子 tex 认出主文档', mainRel)
      : bad('没认出主文档', JSON.stringify(mainRel))
    const scope = resolveScopeFor(mainRel, 'content/chap02.tex', readText(mainRel))
    scope === 'content/chap02'
      ? ok('算出 \includeonly 目标', scope)
      : bad('\includeonly 目标不对', JSON.stringify(scope))
    resolveScopeFor('main.tex', 'content/chap01.tex', readText('main.tex')) === 'content/chap01'
      ? ok('换一章目标也跟着换')
      : bad('换章后目标没跟着换')
    resolveCompileTarget({ currentRel: 'main.tex', existsRel, readText, listTexFiles }) === 'main.tex'
      ? ok('编主文档本身时不改目标')
      : bad('主文档被改成了别的文件')
    parseTexRootComment('') === ''
      ? ok('magic comment 纯函数可用')
      : bad('magic comment 纯函数异常')

    // 工具侧接线：latex_compile 必须把 \includeonly 交给 compileDocument
    const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    indexSrc.indexOf('extraDefs: plan.scope') >= 0
      ? ok('latex_compile 传了 extraDefs（compileDocument 收到 \\includeonly）')
      : bad('latex_compile 没传 extraDefs —— 编子 tex 仍会出全量 PDF')
    indexSrc.indexOf("'includeScope'") >= 0 && indexSrc.indexOf("'compiledFile'") >= 0
      ? ok('输出 schema 声明了 compiledFile / includeScope')
      : bad('schema 缺 compiledFile / includeScope')
    rmSync(dir, { recursive: true, force: true })
  } catch (error) {
    bad('多级工程测试抛错', String(error.message))
  }

  // 中文用例与生成的 PDF 一并收尾，让 fixtures 里只剩 .tex
  for (const name of ['hello-zh.aux', 'hello-zh.log', 'hello-zh.out', 'hello-zh.synctex.gz', 'hello-zh.pdf', 'hello-en.pdf']) {
    try { rmSync(join(fixtures, name), { force: true }) } catch { /* 忽略 */ }
  }
}

console.log('17) HTTP 路由的认证声明（观众页开在系统浏览器里，没有面板 Cookie）')
{
  const routes = []
  const routeCtx = {
    tools: { register: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    inject(services, callback) {
      if (!services.includes('webServer')) return
      callback({
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          }
        },
        effect(fn) {
          const dispose = fn()
          return () => { if (typeof dispose === 'function') dispose() }
        }
      })
    }
  }
  apply(routeCtx, {})
  const present = routes.find((route) => route.path === PRESENT_PREFIX)
  const api = routes.find((route) => route.path === API_PREFIX)
  const decide = (rule, method, pathname) => (typeof rule === 'function'
    ? rule({ method, url: new URL('http://127.0.0.1:1' + pathname) })
    : rule)
  present && present.auth === 'anonymous'
    ? ok('观众页前缀声明 anonymous（否则系统浏览器 401）')
    : bad('观众页前缀没声明 anonymous', JSON.stringify(present && present.auth))
  api && typeof api.auth === 'function'
    ? ok('面板 API 用策略函数（不是整段放开）')
    : bad('面板 API 没走 auth 策略函数', typeof (api && api.auth))
  decide(api && api.auth, 'GET', API_PREFIX + '/pdf-page') === 'anonymous'
    ? ok('放映取图 pdf-page 允许匿名 GET')
    : bad('pdf-page 仍被认证拦住')
  decide(api && api.auth, 'POST', API_PREFIX + '/pdf-page') === 'required'
    ? ok('pdf-page 的非 GET 仍要求认证')
    : bad('pdf-page 把 POST 也放开了')
  decide(api && api.auth, 'POST', API_PREFIX + '/write-file') === 'required'
    ? ok('写文件等 POST 仍要求认证')
    : bad('面板 API 写操作被匿名放开')
  decide(api && api.auth, 'GET', API_PREFIX + '/read-file') === 'required'
    ? ok('读源码仍要求认证')
    : bad('读源码被匿名放开')
}

console.log(failures === 0 ? '\n全部通过' : `\n失败 ${failures} 项`)
process.exit(failures === 0 ? 0 : 1)
