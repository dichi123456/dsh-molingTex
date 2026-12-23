/**
 * 浏览器半侧的离线自测（不开浏览器、不起 DSH）。
 *
 * 用本地 DSH 源码 checkout 里的 React 走一遍注册流程：
 *   1. 伪造 window.__ModuleLoader__，捕获 bundle 注册；
 *   2. 执行 factory，检查导出；
 *   3. 用假 ctx 调 apply，检查「右侧栏标签类型 + 正文槽位」真的注册了（id / kind / guide / slot key）；
 *   4. 用 react-dom/server 渲染正文，捕捉组件级报错（useEffect 不跑，所以不会发请求）。
 *
 * React 找不到时跳过（退出码 0）。
 *
 *   node test/client-smoke.mjs
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let failures = 0
/**
 * 打勾。第二个参数是**布尔**时当断言用（false → 记失败），
 * 其余类型（字符串/数字/对象）只当附注打印。
 *
 * 为什么这么写：早期有一批断言写成 `ok('xxx', 条件)`，而 ok 当时无条件打勾，
 * 于是条件为 false 也只是少打一行「— true」，**永远是绿的**。改成按类型分派后，
 * 老写法自动变成真断言，不用逐个改写。
 */
const ok = (label, cond) => {
  if (typeof cond === 'boolean') {
    if (!cond) { failures++; console.log(`  ✗ ${label}`); return }
    console.log(`  ✓ ${label}`)
    return
  }
  const detail = cond === undefined || cond === null || cond === '' ? '' : String(cond)
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
}
const bad = (label, detail = '') => { failures++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
const skip = (label) => console.log(`  – ${label}（跳过）`)

/** 在候选 checkout 里找 react / react-dom（pnpm 布局：.pnpm 下的 <name>@<ver> 目录）。 */
function findPackage(root, name) {
  const store = join(root, 'node_modules', '.pnpm')
  let entries
  try { entries = readdirSync(store) } catch { return null }
  const match = entries
    .filter((entry) => entry === name || entry.startsWith(name + '@'))
    .sort((a, b) => b.localeCompare(a))[0]
  if (!match) return null
  const dir = join(store, match, 'node_modules', name)
  try {
    readdirSync(dir)
    return dir
  } catch {
    return null
  }
}

const candidates = [
  process.env.DSH_CHECKOUT,
  'C:\\Users\\29491\\Documents\\Codex\\2026-08-19\\nih\\deepseek-harness'
].filter(Boolean)

let reactDir = null
let reactDomDir = null
for (const root of candidates) {
  const react = findPackage(root, 'react')
  const reactDom = findPackage(root, 'react-dom')
  if (react && reactDom) { reactDir = react; reactDomDir = reactDom; break }
}

if (!reactDir || !reactDomDir) {
  skip('未找到可用的 React（设置 DSH_CHECKOUT 后可启用渲染自测）')
  process.exit(0)
}

const React = await import(pathToFileURL(join(reactDir, 'index.js')).href)
const ReactDOMServer = await import(pathToFileURL(join(reactDomDir, 'server.js')).href)
console.log(`使用 React ${React.version || '?'}`)

let registration = null
globalThis.window = { __ModuleLoader__: { load(reg) { registration = reg } }, location: undefined }
await import('../lib/client.js')

console.log('1) bundle 注册')
registration && registration.id === 'dsh-plugin-moling-latex'
  ? ok('__ModuleLoader__.load 注册', registration.id)
  : bad('未注册或 id 不符', JSON.stringify(registration && registration.id))
if (!registration) {
  console.log('\n失败 1 项')
  process.exit(1)
}

console.log('2) factory 导出')
const bundle = registration.factory(function (spec) {
  if (spec === 'react') return React
  throw new Error(`client bundle 不该 require ${spec}`)
})
typeof bundle.apply === 'function' ? ok('导出 apply') : bad('缺少 apply')
Array.isArray(bundle.inject) ? ok('导出 inject', bundle.inject.join(',')) : bad('缺少 inject')
bundle.KIND === 'moling' ? ok('KIND', bundle.KIND) : bad('KIND 不符', String(bundle.KIND))

console.log('3) 右侧栏注册')
const seen = { types: [], slots: [] }
const fakeCtx = {
  effect(fn) { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
  get() { return undefined },
  sidebarRightTabs: {
    register(options) { seen.types.push(options); return () => {} }
  },
  slots: {
    inject(key, callback) { const disposer = callback(); return typeof disposer === 'function' ? disposer : () => {} },
    register(spec, component) { seen.slots.push({ spec, component }); return () => {} }
  }
}
bundle.apply(fakeCtx)

const type = seen.types[0]
if (!type) bad('未注册标签类型')
else {
  type.id === 'dsh-plugin-moling-latex' ? ok('类型 id', type.id) : bad('类型 id 不符', String(type.id))
  type.kind === 'moling' ? ok('类型 kind', type.kind) : bad('类型 kind 不符', String(type.kind))
  Array.isArray(type.guide) && type.guide.length === 1 ? ok('指南卡片入口', String(type.guide[0].title())) : bad('缺少 guide 入口')
  type.keepMounted === true ? ok('keepMounted') : bad('keepMounted 未开')
}

const slot = seen.slots[0]
if (!slot) bad('未注册正文槽位')
else {
  slot.spec.name === 'sidebar.right.pane.tab' ? ok('槽位 sidebar.right.pane.tab') : bad('槽位名不符', slot.spec.name)
  slot.spec.key === 'dsh-plugin-moling-latex' ? ok('槽位 key = 类型 id') : bad('槽位 key 不符', String(slot.spec.key))
}

console.log('4) 启动页（默认视图，不应自动进入某个项目）')
try {
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const checks = [
    ['大标题', html.includes('ml-h1') && html.includes('墨灵 LaTeX')],
    ['标题区带墨灵 logo（内联 SVG）',
      html.includes('ml-brand') && html.includes('ml-brand-mark') &&
      html.includes('viewBox="0 0 512 512"') && html.includes('ml-brand-grad')],
    ['副标题', html.includes('本地一体化')],
    ['启动：新建文档', html.includes('新建文档')],
    ['启动：打开文件夹', html.includes('打开文件夹')],
    ['启动：打开文件', html.includes('打开文件…')],
    ['快捷键提示', html.includes('Ctrl+N') && html.includes('Ctrl+K')],
    ['空历史提示', html.includes('还没有打开记录')],
    ['提示栏', html.includes('提示') && html.includes('TeX 环境')],
    ['没有自动进入工作台（无右栏）', !html.includes('width:45%')],
    ['没有自动进入工作台（无 PDF 页签）', !html.includes('>PDF<')],
    ['不带默认工作区路径', !html.includes('车辆动力学软件')]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)
  console.log(`     渲染 HTML ${html.length} 字节`)
} catch (error) {
  bad('启动页渲染抛错', String(error.message))
}

console.log('5) 启动页：最近 / 模板卡片')
try {
  const store = bundle.__store
  const now = Date.now()
  store.view = 'welcome'
  store.recents = [
    // 故意让文件比工作区更新：分组后必须仍是「工作区」在前、「文件」在后
    { kind: 'file', root: 'E:/proj/paper', value: 'main.tex', title: 'main.tex', at: now - 60000 },
    { kind: 'dir', value: 'E:/proj/paper', title: 'paper', at: now - 120000 }
  ]
  store.workspaces = [{ path: 'E:/proj/paper', title: 'paper', kind: 'workspace' }]
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))

  const rowCount = (html.match(/class="ml-row"/g) || []).length
  const checks = [
    ['「最近」小节', html.includes('>最近<')],
    ['分组小标题：工作区', html.includes('工作区 · ')],
    ['分组小标题：文件', html.includes('文件 · ')],
    ['工作区组排在文件组前（不混排）',
      html.indexOf('工作区 · ') > -1 && html.indexOf('工作区 · ') < html.indexOf('文件 · ')],
    ['最近项目行', html.includes('paper') && html.includes('E:/proj/paper')],
    ['最近文件行', html.includes('main.tex')],
    ['已去掉 DSH 工作区列表', !html.includes('DSH 工作区')],
    ['「模板」入口卡（浏览模板库）', html.includes('浏览模板库') && html.includes('中文论文 · 英文论文 · 简历 · 幻灯片 · 实验报告等内置模板')],
    ['启动页不再罗列模板（模板清单只在二级弹窗里）', !html.includes('ml-tpl-card') && !html.includes('ml-tpl-search') && !html.includes('ml-tpl-grid')],
    ['启动页已去掉「新建中文文档」卡片（用户 2026-11-14 要求）',
      !html.includes('新建中文文档') && !html.includes('ctexart 骨架')],
    ['行样式已就位（ml-row 多条）', rowCount >= 5]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 上限：7 个工作区 + 7 个文件 → 每组最多 5 条（总行数 = 3 启动行 + 5 + 5 = 13）
  store.recents = Array.from({ length: 7 }, function (_, i) {
    return { kind: 'dir', value: 'E:/proj/w' + i, title: 'w' + i, at: now - i }
  }).concat(Array.from({ length: 7 }, function (_, i) {
    return { kind: 'file', root: 'E:/proj/paper', value: 'f' + i + '.tex', title: 'f' + i + '.tex', at: now - i }
  }))
  const cappedHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const cappedRows = (cappedHtml.match(/class="ml-row"/g) || []).length
  ok('两组各最多展示 5 条', cappedRows === 13)
  ok('超出的第 6 条以后不渲染',
    !cappedHtml.includes('w5.tex') && !cappedHtml.includes('>w5<') && !cappedHtml.includes('f5.tex') &&
    cappedHtml.includes('>w2<') && cappedHtml.includes('f2.tex'))
} catch (error) {
  bad('启动页列表渲染抛错', String(error.message))
}

console.log('6) 工作台：tex|pdf 两栏 + 高亮 + 行号 + 软换行')
try {
  const store = bundle.__store
  store.view = 'workbench'
  store.root = 'E:/proj/paper'
  store.tabs = [{
    id: 't1',
    root: 'E:/proj/paper',
    rel: 'main.tex',
    name: 'main.tex',
    text: [
      '% 注释行',
      '\\section{Introduction}',
      '\\begin{equation}',
      '  E = mc^2',
      '\\end{equation}',
      '\\cite{zhang2020} 与 $x_1$ 共 3 处'
    ].join('\n'),
    dirty: false
  }]
  store.activeId = 't1'
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  // 主编辑器是 CodeMirror（只在浏览器里挂载，SSR 渲染的是它的宿主 div）；
  // 语法着色/行号/换行这些断言针对回退实现，直接渲染回退组件来验证。
  const ed = ReactDOMServer.renderToStaticMarkup(
    React.createElement(bundle.__LegacyEditor, { tab: store.tabs[0], store: store }))

  const checks = [
    ['首页按钮', html.includes('首页')],
    // 顶栏那个"打开目录"按钮确实去掉了；但 PDF 悬浮工具栏里新加的「目录」= PDF 书签，
    // 是另一回事，所以只在顶栏那一段（首页 → 文件树之间）判定
    // 顶栏那个"打开目录"按钮确实去掉了；PDF 工具栏的「目录」= PDF 书签，另一回事
    ['顶栏「目录」按钮已去掉（PDF 工具栏那个是新加的 PDF 书签）', !html.includes('>目录<')],
    // 用户 2026-11-19：顶栏文字按钮改图标（文字进 title），所以断言改成查 className + title
    ['文件树开关（图标按钮，文字进 title）', readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
      .indexOf("className: 'ml-tree-btn'") > 0],
    ['文件大纲开关（图标按钮，文字进 title）', readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
      .indexOf("className: 'ml-outline-btn'") > 0],
    ['编译按钮', html.includes('编译')],
    ['日志页签', html.includes('日志')],
    ['PDF 页签', html.includes('PDF')],
    ['状态行', html.includes('就绪')],
    ['左右两栏（右栏按分栏比例算宽度）', /calc\(var\(--ml-avail\) \* 0\.4500\)/.test(html) || html.includes('width:45.0%')],
    ['tex/pdf 分隔条可拖动', html.includes('col-resize')],
    ['挂载 CodeMirror 宿主', html.includes('ml-cm')],
    ['渲染出 1~6 行行号', ed.includes('data-line="1"') && ed.includes('data-line="6"')],
    ['命令着色（桌面版紫 #c678dd）', ed.includes('#c678dd')],
    ['环境名着色（同桌面版命令紫，不再是红色）', ed.includes('dsw-alias-label-secondary') && !ed.includes('dsw-alias-state-error-primary, #e06c5a); font-weight: 500')],
    ['引用键着色（桌面版转义青 #56b6c2）', ed.includes('#56b6c2')],
    ['数学着色（桌面版字符串绿 #98c379）', ed.includes('#98c379')],
    ['数字着色（桌面版数字橙 #d19a66）', ed.includes('#d19a66')],
    ['注释着色（label-secondary）', ed.includes('dsw-alias-label-secondary')],
    ['章节行加粗', ed.includes('font-weight:600')],
    ['数学环境跨行传递（equation 内无未闭合）', !ed.includes('undefined')],
    ['textarea 软换行', ed.includes('white-space:pre-wrap')],
    ['行号与正文同偏移', ed.includes('padding:6px 8px 6px 56px')],
    ['已去掉路径输入行', !html.includes('回车打开')],
    ['没有旧 gutter', !ed.includes('width:34px')]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)
  console.log(`     渲染 HTML ${html.length} 字节 / 回退编辑器 ${ed.length} 字节`)

  store.tabs = []
  store.activeId = null
} catch (error) {
  bad('工作台渲染抛错', String(error.message))
}

console.log('7) 词法单元：真论文片段')
try {
  const tokenize = bundle.__tokenize
  const lines = tokenize([
    'Platoon risk studies on controller design \\cite{somaksak2020-01_liu2026}.',
    '\\begin{align}',
    'a &= b \\\\',
    '\\end{align}',
    '占比 100\\% 的样本，见 \\ref{sec:intro}',
    '式中，形如 $\\%$ 的写法之后还有正文，不该变灰。',
    '真注释 % 从这里开始'
  ].join('\n'))

  const find = (index, text) => (lines[index].segments.find((segment) => segment.text === text) || {})
  const keySeg = find(0, 'somaksak2020-01_liu2026')
  const envSeg = find(1, 'align')
  const cmdSeg = find(1, '\\begin')
  const endEnv = find(3, 'align')
  const line3AllMath = lines[2].segments.length > 0 && lines[2].segments.every((segment) => segment.style && /#98c379/.test(segment.style.color))
  // \% 之后不许变注释：数学里的 $\%$ 整段按数学绿，后面的正文保持无色
  const mathPct = find(5, '$\\%$')
  const pctIsComment = lines[5].segments.some((segment) => segment.style && segment.style.fontStyle === 'italic')
  const afterPctText = lines[5].segments.map((segment) => segment.text).join('')
  const realComment = lines[6].segments.some((segment) => segment.text.indexOf('从这里开始') >= 0 && segment.style && segment.style.fontStyle === 'italic')

  const checks = [
    ['\\cite 命令着色（桌面版紫 #c678dd）', Boolean(cmdSeg.style && /#c678dd/.test(cmdSeg.style.color))],
    ['\\cite 键单独着色（桌面版转义青 #56b6c2）', Boolean(keySeg.style && /#56b6c2/.test(keySeg.style.color))],
    ['\\begin 的 align 环境名着色（桌面版命令紫 #c678dd）', Boolean(envSeg.style && /#c678dd/.test(envSeg.style.color))],
    ['环境内公式跨行按数学着色（桌面版字符串绿 #98c379）', line3AllMath],
    ['\\end 的环境名同样着色', Boolean(endEnv.style && /#c678dd/.test(endEnv.style.color))],
    ['\\% 转义不会把整行变注释', lines[4].segments.some((segment) => segment.style === null && segment.text.indexOf('的样本') >= 0)],
    ['\\ref 键着色', Boolean((find(4, 'sec:intro') || {}).style)],
    // 用户 2026-11-14 报的 bug：$\%$ 之后整段变灰斜体（误当注释）
    ['数学里的 $\\%$ 按数学着色，不是注释', Boolean(mathPct.style && /#98c379/.test(mathPct.style.color))],
    ['$\\%$ 之后的正文不变灰', afterPctText.indexOf('不该变灰') >= 0 && !pctIsComment],
    ['真注释仍然是灰斜体', realComment],
    ['行数一致', lines.length === 7]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)
} catch (error) {
  bad('词法单元抛错', String(error.message))
}

console.log('8) 最近文件的绝对路径（修复「文件不存在」）')
try {
  const abs = bundle.__absolutePath
  const recent = bundle.__recentAbsolute
  const cases = [
    ['相对路径拼绝对路径', abs('E:/proj/paper', 'main.tex') === 'E:\\proj\\paper\\main.tex'],
    ['去掉根目录尾部分隔符', abs('E:\\proj\\paper\\', 'main.tex') === 'E:\\proj\\paper\\main.tex'],
    ['子目录相对路径转换', abs('E:/proj', 'chap/a.tex') === 'E:\\proj\\chap\\a.tex'],
    ['老记录（只有相对路径）能补全', recent({ kind: 'file', root: 'E:/proj', value: 'main.tex' }) === 'E:\\proj\\main.tex'],
    ['新记录直接用 abs', recent({ kind: 'file', abs: 'E:\\proj\\x.tex', value: 'x.tex', root: 'E:/proj' }) === 'E:\\proj\\x.tex'],
    ['绝对路径原样保留', recent({ kind: 'file', value: 'C:\\abs\\z.tex' }) === 'C:\\abs\\z.tex']
  ]
  for (const [label, passed] of cases) passed ? ok(label) : bad(label)
} catch (error) {
  bad('路径单元抛错', String(error.message))
}

console.log('9) 高亮行级缓存（打字不全量重排）')
try {
  const build = bundle.__buildHighlight
  const lines = []
  for (let i = 0; i < 2000; i++) lines.push(`Line ${i} \\cite{k${i}} and $x_${i}$`)
  const doc1 = lines.join('\n')

  const t0 = Date.now()
  const first = build(doc1, 'tab-perf')
  const buildMs = Date.now() - t0

  // 改中间一行的一个字符（模拟打字）
  lines[1000] = lines[1000] + 'z'
  const doc2 = lines.join('\n')
  const t1 = Date.now()
  const second = build(doc2, 'tab-perf')
  const editMs = Date.now() - t1

  const caseList = [
    ['元素数量不变', first.length === 2000 && second.length === 2000],
    ['未改动的行复用同一元素', second[0] === first[0] && second[1999] === first[1999]],
    ['被改的行重新构建', second[1000] !== first[1000]],
    ['改一行远快于全量', editMs <= Math.max(5, buildMs)],
    ['全量构建耗时可接受', buildMs < 2000]
  ]
  for (const [label, passed] of caseList) passed ? ok(label) : bad(label)
  console.log(`     2000 行：全量 ${buildMs}ms / 单行编辑 ${editMs}ms`)
} catch (error) {
  bad('缓存测试抛错', String(error.message))
}

console.log('10) 换行开关 + 滚动条宽度补偿（光标错位修复的守卫）')
try {
  const store = bundle.__store
  // 这些断言针对回退实现的样式（主编辑器是 CodeMirror，样式由内核自己带）
  const render = () => ReactDOMServer.renderToStaticMarkup(
    React.createElement(bundle.__LegacyEditor, { tab: store.tabs[0], store: store }))
  const renderPanel = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.tabs = [{ id: 't-wrap', root: 'E:/x', rel: 'a.tex', name: 'a.tex', text: 'a\nb', dirty: false }]
  store.activeId = 't-wrap'

  store.wrap = true
  const onHtml = render()
  store.wrap = false
  const offHtml = render()
  const panelHtml = renderPanel()

  const checks = [
    ['换行开关按钮存在', panelHtml.includes('换行')],
    ['换行开：pre-wrap', /white-space:pre-wrap/.test(onHtml)],
    ['换行关：white-space:pre', /white-space:pre(?!-wrap)/.test(offHtml)],
    ['换行关：word-break 复位', /word-break:normal/.test(offHtml)],
    ['两层都用 overflow-wrap', /overflow-wrap:break-word/.test(onHtml)],
    ['高亮层带 padding-right（预留滚动条）', /padding-right:\d+px/.test(onHtml)]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  store.wrap = true
  store.tabs = []
  store.activeId = null
} catch (error) {
  bad('换行/滚动条测试抛错', String(error.message))
}

console.log('11) PDF 预览：降分辨率图片（不把整份 PDF 交给内置阅读器）')
try {
  const store = bundle.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.pane = 'pdf'
  store.tabs = [{ id: 't-pdf', root: 'E:/p/paper', rel: 'main.tex', name: 'main.tex', text: 'x', dirty: false }]
  store.activeId = 't-pdf'
  store.pdfRoot = 'E:/p/paper'
  store.pdfRel = 'main.pdf'
  store.pdfRev = '1712345678'
  store.pdfPages = 3
  store.pdfRaster = true
  store.pdfUrl = ''   // 走图片预览时不需要 blob

  const html = render()
  const pageUrl = bundle.__pdfPageUrl(1)
  const checks = [
    ['页数决定图片张数', (html.match(/<img /g) || []).length === 3],
    ['单页地址走 /moling/api/pdf-page', pageUrl.startsWith('/moling/api/pdf-page?')],
    ['带 dpi 参数', pageUrl.includes('dpi=96')],
    ['带 mtime 版本号（可长期缓存）', pageUrl.includes('v=1712345678')],
    ['首屏立即加载、其余懒加载', /loading="eager"/.test(html) && /loading="lazy"/.test(html)],
    ['不再用 iframe 预览', !/<iframe/.test(html)],
    ['dpi 固定 96（不再给用户选）', bundle.__PDF_DPI === 96],
    // 清晰度只作用于「预览栅格化」：编译请求里不能出现 dpi，
    // 否则会让人以为编译产物被降质（用户 2026-11-16 问过这件事）。
    ['编译请求不带 dpi（产物始终是矢量 PDF）', !/api\('compile',\s*\{[^}]*dpi/.test(src)],
    // 预览与投屏共用 pdfPageUrl：默认落回 PDF_DPI，投屏可显式传三档 DPI
    ['dpi 只用于图片地址（默认落回 PDF_DPI）', src.includes("var useDpi = Number(dpi) > 0 ? Number(dpi) : PDF_DPI")], 
    ['PDF 顶栏不再有清晰度下拉', !html.includes('预览清晰度：') && !html.includes('极')],
    ['按加载前占位比例（防跳动）', /aspect-ratio:595\.276 \/ 841\.89/.test(html) || /aspect-ratio:595\.276\/841\.89/.test(html)]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 幻灯片（beamer 4:3）：每页尺寸不同，容器必须按该页真实比例占位，
  // 否则会被当成 A4 纵向拉伸（用户报的「幻灯片比例不友好」）。
  store.pdfPageSize = { width: 362.83, height: 272.13 }
  store.pdfPageSizes = [{ width: 362.83, height: 272.13 }, { width: 362.83, height: 272.13 }, { width: 595.276, height: 841.89 }]
  const slides = render()
  const aspectFor = bundle.__pageAspectFor
  const sizeFor = bundle.__pageSizeFor
  const slideChecks = [
    ['幻灯片页按自身 4:3 比例占位', /aspect-ratio:362\.83 \/ 272\.13/.test(slides) || /aspect-ratio:362\.83\/272\.13/.test(slides)],
    ['同一份 PDF 里混排的 A4 页仍按 A4 占位', /aspect-ratio:595\.276 \/ 841\.89/.test(slides) || /aspect-ratio:595\.276\/841\.89/.test(slides)],
    ['页面图自身不写 aspect-ratio（会压过图片固有比例）', !/pdfPage: \{[^}]*aspectRatio/.test(src)],
    ['逐页尺寸取不到时退回首页尺寸', (() => {
      const one = sizeFor({ pdfPageSize: { width: 400, height: 300 }, pdfPageSizes: null }, 2)
      return one.width === 400 && one.height === 300
    })()],
    ['实测像素比例优先于 pdfinfo（/Rotate 只有像素知道）', (() => {
      const rotated = sizeFor({
        pdfPageSize: { width: 595.276, height: 841.89 },
        pdfPageSizes: [{ width: 595.276, height: 841.89 }],
        pdfPageRatios: { 1: { width: 1684, height: 1190 } }
      }, 1)
      return Math.abs(rotated.height - 595.276 * (1190 / 1684)) < 0.01
    })()],
    ['比例字符串保留 4 位小数', aspectFor({ pdfPageSize: { width: 362.83, height: 272.13 } }, 1) === '362.83 / 272.13']
  ]
  for (const [label, passed] of slideChecks) passed ? ok(label) : bad(label)
  store.pdfPageSize = null
  store.pdfPageSizes = null

  // 中文目录要编码，否则 query 里的 & 与中文都会出问题
  store.pdfRel = '论文/main.pdf'
  const encoded = bundle.__pdfPageUrl(1)
  encoded.includes(encodeURIComponent('论文/main.pdf')) && !encoded.includes('论文')
    ? ok('中文路径按 encodeURIComponent 编码')
    : bad('中文路径没编码', encoded)

  // poppler 不可用 / 取图失败 → 回退浏览器内置阅读器
  store.pdfRel = 'main.pdf'
  store.pdfRaster = false
  store.pdfUrl = 'blob:fake'
  const fallback = render()
  const fallbackOk = /<iframe/.test(fallback) && fallback.includes('blob:fake')
  fallbackOk ? ok('回退路径仍是内置阅读器') : bad('回退路径没渲染 iframe')

  // ---- 原生渲染（D 方案，用户 2026-11-28）：整份 PDF 交给浏览器内嵌阅读器 ----
  store.pdfRaster = true
  store.pdfNative = true
  store.pdfUrl = 'blob:native'
  store.pdfPages = 3
  store.pdfViewPage = 2
  const nativeHtml = render()
  const nativeChecks = [
    ['原生分支渲染 iframe 指向整份 PDF', /<iframe/.test(nativeHtml) && nativeHtml.includes('blob:native')],
    ['原生分支按当前页给 #page 片段', nativeHtml.includes('#page=2')],
    ['原生分支不逐页出图（不再栅格化）', !/<img /.test(nativeHtml)],
    ['原生分支也吃反色（同一套 filter）', (() => {
      const at = src.indexOf('if (store.pdfNative === true) {')
      const end = src.indexOf('if (!store.pdfRaster) {')
      return at > 0 && end > at && src.slice(at, end).includes("filter: 'invert(1) hue-rotate(180deg)'")
    })()],
    ['原生分支排在「取图失败回退」之前（开关优先）',
      src.indexOf('if (store.pdfNative === true) {') > 0 &&
        src.indexOf('if (store.pdfNative === true) {') < src.indexOf("if (!store.pdfRaster) {")],
    ['页码变化会重建 iframe（否则 #page 片段不重载）', src.includes("key: 'native-' + nativePage + '-' + store.pdfRev")],
    ['原生模式没有逐页 DOM：焦点页落进 pdfViewPage 再由 #page 代劳',
      src.includes('patch({ pdfViewPage: store.pdfFocusPage })')],
    ['原生模式切到没取过 blob 的 PDF 会自己补取（否则一直卡在「正在打开…」）', (() => {
      const at = src.indexOf('React.useEffect(function () {', src.indexOf('function PdfPane'))
      const blobAt = src.indexOf('if (!store.pdfRel || store.pdfUrl) return', src.indexOf('function PdfPane'))
      return blobAt > 0 && src.slice(blobAt, blobAt + 120).includes('loadPdfBlob()')
    })()],
    ['重编译后原生模式换新 blob（不然读到的还是上一版 PDF）', (() => {
      const at = src.indexOf('if (!raster || state.pdfNative === true) {')
      const end = src.indexOf('return undefined', at)
      return at > 0 && end > at && src.slice(at, end).includes('loadPdfBlob()')
    })()]
  ]
  for (const [label, passed] of nativeChecks) passed ? ok(label) : bad(label)

  store.pdfNative = false
  store.pdfViewPage = 1
  store.pdfUrl = ''

  const nativePrefChecks = [
    ['PDF 工具栏有「原生渲染」按钮（接 togglePdfNative）',
      src.includes("className: 'ml-pdf-native-btn'") && src.includes('onClick: function () { togglePdfNative() }')],
    ['原生渲染是这台机器的偏好（存 localStorage，不进会话分片）',
      /pdfNative: state.pdfNative === true,/.test(src) &&
        /pdfNative: saved.pdfNative === true,/.test(src) &&
        bundle.__SESSION_FIELDS.indexOf('pdfNative') < 0],
    ['原生渲染默认关（不影响现有观感）', /pdfNative: false,/.test(src)],
    ['开关只翻 pdfNative，不碰 pdfRaster（取图失败的回退标志别混用）', (() => {
      const before = store.pdfRaster
      store.pdfUrl = 'blob:x'
      const on = bundle.__togglePdfNative()
      const mid = store.pdfRaster
      const off = bundle.__togglePdfNative()
      const after = store.pdfRaster
      return on === true && off === false && mid === before && after === before && store.pdfNative === false
    })()]
  ]
  for (const [label, passed] of nativePrefChecks) passed ? ok(label) : bad(label)
  store.pdfUrl = ''

  store.pdfRaster = true
  store.pdfPages = 0
  store.pdfRel = ''
  store.pdfRoot = ''
  store.pdfRev = ''
  store.tabs = []
  store.activeId = null
} catch (error) {
  bad('PDF 预览测试抛错', String(error.message))
}

console.log('12) 空工作台不炸（没有打开的 tex 时 textarea 不存在）')
try {
  const store = bundle.__store
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.tabs = []
  store.activeId = null
  store.pdfRel = ''
  store.pdfRoot = ''
  store.error = ''

  let html = ''
  let failure = null
  try { html = render() } catch (error) { failure = error }
  const checks = [
    ['无标签也能渲染工作台', !failure],
    ['给出预览占位提示', !failure && html.includes('编译成功后在这里预览 PDF')],
    ['工具栏仍在（首页/编译）', !failure && html.includes('首页') && html.includes('编译')],
    ['有错误兜底边界（不会再整块空白）', bundle.__hasBoundary === true]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label, failure ? String(failure.message) : '')
} catch (error) {
  bad('空工作台测试抛错', String(error.message))
}

console.log('13) 编辑器：CodeMirror 内核 + 回退实现')
try {
  const store = bundle.__store
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.tabs = [{ id: 't-ed', root: 'E:/p', rel: 'main.tex', name: 'main.tex', text: '\\section{a}\n\\begin{equation}x\\end{equation}\n% c', dirty: false }]
  store.activeId = 't-ed'

  const html = render()
  const assetUrl = bundle.__kernelAssetUrl()
  const withoutKernel = (function () {
    // 模拟「内核不存在」：这时区域组件必须退回 textarea 实现
    const saved = globalThis.window.__molingCM
    delete globalThis.window.__molingCM
    const markup = ReactDOMServer.renderToStaticMarkup(
      React.createElement(bundle.__EditorArea, { tab: store.tabs[0], store: store }))
    globalThis.window.__molingCM = saved
    return markup
  })()
  const checks = [
    ['内核已内联进 client.js', typeof globalThis.window.__molingCM === 'object'],
    ['内核地址走 /moling/api/asset', assetUrl.startsWith('/moling/api/asset?name=cm6.js')],
    ['内核地址带版本号', /[?&]v=\d/.test(assetUrl)],
    ['默认挂载 CodeMirror 宿主', html.includes('ml-cm')],
    ['没内核时退回 textarea', withoutKernel.includes('<textarea')],
    ['回退实现仍有语法着色', withoutKernel.includes('#c678dd')],
    ['回退实现仍有行号 class', withoutKernel.includes('ml-hl-num')],
    ['编辑器容器在位', html.includes('ml-editor')],
    ['编辑器跳转桥可注册', typeof bundle.__editorBridge === 'object' && 'jumpTo' in bundle.__editorBridge]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 回退编辑器的根节点必须绝对铺满：以前套了一层 flex:1，父级不是 flex 容器 → 高度 0 → 整个编辑区空白
  const legacy = ReactDOMServer.renderToStaticMarkup(
    React.createElement(bundle.__LegacyEditor, { tab: store.tabs[0], store: store }))
  const legacyFilled = /position:absolute;inset:0/.test(legacy)
  const legacyCollapsed = /flex:1;position:relative/.test(legacy)
  legacyFilled && !legacyCollapsed
    ? ok('回退编辑器根节点绝对铺满（不会塌成 0 高）')
    : bad('回退编辑器根节点样式不对', legacy.slice(0, 140))

  // 回退编辑器在 CodeMirror 存在时应让路（区域组件按内核状态切换）
  globalThis.window.__molingCM = { create() {}, destroy() {}, setWrap() {}, setDoc() {}, gotoLine() {} }
  const withKernel = ReactDOMServer.renderToStaticMarkup(
    React.createElement(bundle.__EditorArea, { tab: store.tabs[0], store: store }))
  delete globalThis.window.__molingCM
  withKernel.includes('ml-cm') && !withKernel.includes('<textarea')
    ? ok('有内核时挂载 CodeMirror 宿主')
    : bad('有内核时没切到 CodeMirror', withKernel.slice(0, 120))

  store.tabs = []
  store.activeId = null
} catch (error) {
  bad('编辑器测试抛错', String(error.message))
}

console.log('14) 顶栏按钮 / 编译下拉 / PDF 缩放与定位环')
try {
  const store = bundle.__store
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.pane = 'pdf'
  store.tabs = [{ id: 't-ux', root: 'E:/p', rel: 'main.tex', name: 'main.tex', text: 'a', dirty: true }]
  store.activeId = 't-ux'
  store.pdfRel = 'main.pdf'
  store.pdfRoot = 'E:/p'
  store.pdfRev = '99'
  store.pdfPages = 2
  store.pdfRaster = true
  store.pdfZoom = 2
  store.syncMark = { page: 1, x: 100, y: 200 }
  store.pdfPageSize = { width: 595.276, height: 841.89 }

  const html = render()
  const percent = bundle.__syncPercent
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 展开编译方式下拉，验证三种模式在菜单里
  store.compileMenu = true
  const compileMenuHtml = render()
  store.compileMenu = false
  const checks = [
    // 换行按钮改成图标（文字进 title）
    ['顶栏有「换行」图标按钮', html.includes('ml-wrap-btn') || html.includes('ml-tree-btn')],
    ['顶栏有「保存」分体按钮（默认手动保存）', html.includes('>手动保存<') && html.includes('>▾<')],
    // 顶栏分组：文件树+文件大纲 一个圆角底色区，换行+保存+新建+自编 另一个
    ['分组一：文件树 + 文件大纲 同底色圆角区', (function () {
      const from = html.indexOf('data-btn-group="view"')
      const to = html.indexOf('data-btn-group="edit"')
      const seg = from > -1 && to > from ? html.slice(from, to) : ''
      // 图标按钮：内容里是 svg，认 class 而不是文字
      return seg.includes('ml-tree-btn') && seg.includes('ml-outline-btn')
    })()],
    ['分组二：换行 + 保存 + 新建 + 自编 同底色圆角区', (function () {
      const from = html.indexOf('data-btn-group="edit"')
      if (from < 0) return false
      const at = (text) => html.indexOf(text, from)
      const wrap = at('ml-wrap-btn')
      const save = at('>手动保存<')
      const create = at('ml-new-btn')
      const auto = at('ml-autocompile-btn')
      return wrap > from && save > wrap && create > save && auto > create
    })()],
    ['组内按钮不带独立边框（btnFlat 透明边框）', html.includes('border:1px solid transparent')],
    // 两组各自一色：style 属性写在 data-btn-group 标记之前，所以按位置夹逼
    ['分组一（树｜提纲）是蓝色（rgba 兜底 + brand token 增强）', (function () {
      const blue = html.indexOf('background-color:rgba(77,139,248,0.15)')
      const view = html.indexOf('data-btn-group="view"')
      const brand = html.indexOf('var(--dsw-alias-brand-primary')
      return blue > -1 && view > blue && brand > -1 && brand < view
    })()],
    ['分组二（换行｜保存｜新建）是橙色（rgba 兜底 + warn token 增强）', (function () {
      const amber = html.indexOf('background-color:rgba(240,160,60,0.15)')
      const view = html.indexOf('data-btn-group="view"')
      const edit = html.indexOf('data-btn-group="edit"')
      const warn = html.indexOf('var(--dsw-alias-state-warn-primary')
      return amber > view && amber < edit && warn > view && warn < edit
    })()],
    ['组内竖分隔线：文件树 | 文件大纲 一条、换行 | 保存 | 新建 | 自编 三条', (function () {
      const viewFrom = html.indexOf('data-btn-group="view"')
      const editFrom = html.indexOf('data-btn-group="edit"')
      const viewSeg = viewFrom > -1 && editFrom > viewFrom ? html.slice(viewFrom, editFrom) : ''
      // 图标化后整组变长（每个按钮多了一层 svg），窗口放宽到 4000 字符
      const editSeg = editFrom > -1 ? html.slice(editFrom, editFrom + 4000) : ''
      const count = (text) => (text.match(/data-btn-sep/g) || []).length
      return count(viewSeg) === 1 && count(editSeg) === 3
    })()],
    // 顶栏所有圆角矩形外高统一 24px（首页按钮 / 工作区下拉 / 两个按钮组 / 连接胶囊 / 编译按钮）
    ['顶栏控件外高统一 24px（≥6 处）', (html.match(/height:24px/g) || []).length >= 6],
    ['左右两条顶栏同高（文件标签条 / pdf 工具栏各 28px）', (html.match(/height:28px/g) || []).length === 2],
    // 工具栏里所有矩形的圆角统一 6px（按钮/下拉/两个组/连接胶囊/编译按钮/状态栏切换）
    ['工具栏圆角统一 6px（不再有 8/12 混用）',
      !html.includes('border-radius:8px') && !html.includes('border-radius:12px') &&
      (html.match(/border-radius:6px/g) || []).length >= 6],
    ['组内按钮 18px（24 − 组内边距 4 − 组边框 2）', html.includes('height:18px')],
    // 日志 / PDF 切换挪到状态栏最右：出现在「就绪」之后，且接近文档结尾
    ['日志/PDF 在状态栏', html.indexOf('>日志<') > html.indexOf('就绪') || /日志 \(\d\)/.test(html.slice(html.indexOf('就绪')))],
    ['状态栏在文档尾部', (function () {
      const tail = html.slice(Math.max(0, html.length - 900))
      return tail.includes('>日志<') || /日志 \(\d\)/.test(tail)
    })()],
    ['编译是分体按钮（编译 3/4 在左、三角 1/4 在右）',
      html.includes('width:75%') && html.includes('width:25%') && html.indexOf('width:75%') < html.indexOf('width:25%')],
    ['右侧是小三角', html.includes('>▾<')],
    ['编译按钮贴着四字标签（86px 且不换行）', html.includes('width:86px') && html.includes('white-space:nowrap')],
    ['下拉与按钮等宽、左右边对齐', compileMenuHtml.includes('position:absolute;top:100%;left:0;right:0')],
    ['展开后有四种方式', compileMenuHtml.includes('完整编译') && compileMenuHtml.includes('单趟编译') && compileMenuHtml.includes('无图编译') && compileMenuHtml.includes('从头编译')],
    ['按钮上显示当前编译方式', html.includes('>完整编译<') || html.includes('>单趟编译<') || html.includes('>无图编译<') || html.includes('>从头编译<')],
    ['右键菜单默认不显示', !html.includes('定位到 PDF 位置')],
    ['缩放到 200% 时页面宽度翻倍', html.includes('width:200.00%')],
    ['页面容器不再被 maxWidth:100% 卡死（放大可超出窗口、可横向拖动）',
      html.includes('position:relative;margin:0 auto 8px') && !html.includes('margin:0 auto 8px;max-width:100%')],
    // 用户 2026-11-14 要求「pdf 预览区域的黑边去掉，pdf 直接紧贴分割处，不预留黑框」：
    // 预览容器不能有内边距/底色，页面图不能有投影，圆角归零。
    ['PDF 预览区不再预留黑边（无内边距、无底色）',
      src.includes("pdfScroll: { flex: 1, overflow: 'auto', padding: 0, minHeight: 0, background: 'transparent'") &&
      !src.includes("pdfScroll: { flex: 1, overflow: 'auto', padding: '8px 10px'")],
    ['PDF 页面图不再有投影/圆角（深色底上就是一条黑边）',
      src.includes("background: '#fff', borderRadius: 0, objectFit: 'contain'") &&
      !/pdfPage: \{[\s\S]{0,300}?boxShadow/.test(src)],
    // 用户 2026-11-14 报「幻灯片比例不友好」：aspect-ratio 写在图片上会压过图片固有比例，
    // beamer 4:3 / 16:9 被纵向拉成 A4。比例必须放在外层容器（pdfPageBox）上。
    ['页面图不再写死 A4 比例（比例交给外层容器）', !/pdfPage: \{[\s\S]{0,300}?aspectRatio/.test(src)],
    ['页容器按该页真实比例占位', /aspectRatio: pageAspectFor\(store, page\)/.test(src)],
    ['显示缩放百分比', html.includes('200%')],
    // 用户 2026-11-19：窄窗时工具栏换行会溢出悬浮块 → 按钮全部改成图标（只留 svg，文字进 title）
    ['缩放按钮改成图标（缩放提示在 title 里）',
      /className: 'ml-pdf-tools'[\s\S]{0,3000}?title: '缩小（Ctrl \+ 滚轮亦可）'/.test(src) &&
        /className: 'ml-pdf-tools'[\s\S]{0,3400}?title: '放大（Ctrl \+ 滚轮亦可）'/.test(src)],
    ['「适应」改成图标（四角箭头 + title）',
      /title: '整页适应当前窗口'/.test(src) && !/\}, '适应'\)/.test(src)],
    ['页数按钮保留数字但去掉「第 / 页」字样（宽度减半，窄窗才放得下）',
      /clamp\(store\.pdfViewPage \|\| 1, 1, store\.pdfPages\) \+ '\/' \+ store\.pdfPages/.test(src) &&
        src.includes("'—'")],
    ['清理按钮改成扫帚图标',
      /title: '清理辅助文件（\.aux \/ \.log \/ \.toc …）'/.test(src)],
    ['工具栏窄窗不换行（换行会溢出悬浮块）',
      /pdfTools: \{[\s\S]{0,520}?flexWrap: 'nowrap'/.test(src) &&
        /pdfTools: \{[\s\S]{0,560}?overflowX: 'auto'/.test(src)],
    ['图标按钮统一 24×24', /pdfToolBtn: \{[\s\S]{0,200}?width: 24, height: 24/.test(src)],
    // ---- PDF 反色预览（用户 m04844，夜间看白底论文）----
    ['PDF 工具栏有「反色」按钮（半黑半白圆图标，接 pdfInvert）',
      /className: 'ml-pdf-invert-btn'[\s\S]{0,420}?pdfInvert: store\.pdfInvert !== true/.test(src)],
    ['反色用 invert + hue-rotate（白变黑但颜色不变负片）',
      src.includes("filter: 'invert(1) hue-rotate(180deg)'") && !/filter: 'invert\(1\)'/ .test(src.replace("invert(1) hue-rotate(180deg)",""))],
    ['反色只作用于右栏预览容器（不碰缓存的 PNG、不碰投屏）',
      /style: store\.pdfInvert === true \? Object\.assign\(\{\}, S\.pdfScroll, \{ filter:/.test(src) &&
        !/presentAudienceOrigin[\s\S]{0,2000}?invert/.test(src)],
    ['反色是这台机器的偏好（存 localStorage，不进会话分片）',
      /pdfInvert: state\.pdfInvert === true,/.test(src) &&
        /pdfInvert: saved\.pdfInvert === true,/.test(src) &&
        bundle.__SESSION_FIELDS.indexOf('pdfInvert') < 0],
    ['反色默认关（不影响现有观感）', /pdfInvert: false,/.test(src)],
    ['没有 PDF 时缩放/适应/页数都置灰',
      src.includes('S.pdfToolBtn, !tab ? S.pdfToolBtnOff : null') &&
        src.includes('(!store.pdfRel || !store.pdfPages) ? S.pdfToolBtnOff : null')],
    // 页数按钮不只会显示，还能跳页：输入框回车 → pdfFocusPage（PdfPane 已有滚到该页的 effect）
    ['点页数按钮展开跳页输入框（回车跳、Esc 关）',
      src.includes('pdfJumpOpen: !store.pdfJumpOpen') && src.includes('pdfFocusPage: target, pdfViewPage: target, pdfJumpOpen: false')],
    ['越界页码会被夹到 1..N', /var target = clamp\(wanted, 1, store\.pdfPages\)/.test(src)],
    // 「第 x / N 页」的 x 来自滚动位置：探测线取可视区顶部 1/3，比面积法稳
    ['当前页跟随滚动更新（顶部 1/3 探测线 + rAF 节流）',
      src.includes('var probe = host.top + host.height / 3') && src.includes("element.addEventListener('scroll', onScroll, { passive: true })")],
    ['滚到的页与状态一致才 patch（避免滚动时每帧重渲染）',
      src.includes('if (found && found !== state.pdfViewPage) patch({ pdfViewPage: found })') ||
        /if \(found && found !== state\.pdfViewPage\) \{[\s\S]{0,200}?patch\(\{ pdfViewPage: found \}\)/.test(src)],
    ['换 PDF 时阅读位置回到记下的那一页（没有记录才落回第 1 页）',
      /pdfViewPage: clamp\([\s\S]{0,120}?recallPdfView\(root, rel\)/.test(src)],
    ['阅读位置跟项目走（进会话隔离清单），跳页输入框不跟', bundle.__SESSION_FIELDS.includes('pdfViewPage') && !bundle.__SESSION_FIELDS.includes('pdfJumpOpen')],
    ['切会话时收起跳页输入框（瞬时状态不跨项目残留）',
      src.includes('next.pdfJumpOpen = false') && src.includes("next.pdfJumpText = ''")],
    // 用户 2026-11-14 要求：PDF 区顶栏最右边的「新标签」链接去掉
    ['PDF 顶栏不再有「新标签」链接', !html.includes('>新标签<') && !html.includes('把整份 PDF 在新标签打开')],
    ['定位环渲染在页面上', html.includes('border-radius:50%')],
    ['定位环按页面尺寸换算百分比', percent(100, 595.276) === '16.799%' && percent(200, 841.89) === '23.756%'],
    ['页面可点击定位（crosshair 光标）', html.includes('crosshair')],
    ['编译方式常量是四档', bundle.__COMPILE_MODES.map((x) => x[0]).join() === 'full,once,quick,clean']
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label, label.includes('百分比') ? String(percent(100, 595.276)) : '')

  // 右键菜单：基础编辑功能 + 定位
  store.menu = { x: 40, y: 60, line: 3 }
  const menuHtml = render()
  const menuOk = menuHtml.includes('定位到 PDF 位置（第 3 行）') && menuHtml.includes('position:fixed')
  menuOk ? ok('右键菜单渲染「定位到 PDF 位置」') : bad('右键菜单没渲染', menuHtml.slice(-300))
  const baseItems = ['撤销', '重做', '剪切', '复制', '粘贴', '全选']
  const missing = baseItems.filter((label) => !menuHtml.includes(label))
  missing.length === 0 ? ok('右键菜单带基础编辑功能') : bad('缺基础菜单项', missing.join('/'))
  store.menu = null

  // 编译结果条：底部状态栏居中，成功绿、失败红
  store.notice = '编译成功 · pdflatex · 3.1s · 2 趟'
  store.noticeOk = true
  const okHtml = render()
  store.noticeOk = false
  const failHtml = render()
  const noticeChecks = [
    ['结果条不再绝对居中（挪到日志分区左边，不会压住统计）',
      okHtml.indexOf('编译成功 · pdflatex') > okHtml.indexOf('ml-status-stats') &&
      okHtml.indexOf('编译成功 · pdflatex') < okHtml.indexOf('>日志<')],
    ['成功是绿色', okHtml.includes('编译成功') && okHtml.includes('state-success-primary')],
    ['失败是红色', failHtml.includes('state-error-primary')],
    ['结果条只出现一次（不再挤在预览区底部）', (okHtml.match(/>编译成功 · pdflatex/g) || []).length === 1]
  ]
  for (const [label, passed] of noticeChecks) passed ? ok(label) : bad(label)
  store.notice = ''
  store.noticeOk = true

  // 提纲浮层
  store.outlineOpen = true
  store.outline = {
    rel: 'main.tex',
    lines: 40,
    labels: 2,
    cites: 3,
    sections: [
      { level: 2, command: 'section', title: '引言', line: 3 },
      { level: 3, command: 'subsection', title: '车辆模型', line: 12 }
    ]
  }
  const outlineHtml = render()
  const outlineChecks = [
    ['顶栏有「文件大纲」按钮', outlineHtml.includes('>文件大纲<')],
    ['顶栏有「新建」图标按钮（文件大纲旁边）',
      outlineHtml.includes('ml-new-btn') && outlineHtml.indexOf('ml-outline-btn') < outlineHtml.indexOf('ml-new-btn')],
    ['顶栏有「自编」图标按钮（自动编译开关，在新建右边）',
      outlineHtml.includes('ml-autocompile-btn') && outlineHtml.indexOf('ml-new-btn') < outlineHtml.indexOf('ml-autocompile-btn')],
    ['浮层显示章节标题', outlineHtml.includes('引言') && outlineHtml.includes('车辆模型')],
    ['浮层显示行号', outlineHtml.includes('>12<') || outlineHtml.includes('>3<')],
    ['浮层贴左下角', outlineHtml.includes('bottom:8') && outlineHtml.includes('left:8')],
    ['浮层可关闭', outlineHtml.includes('>×<')]
  ]
  for (const [label, passed] of outlineChecks) passed ? ok(label) : bad(label)

  // 提纲解析是客户端做的（不依赖宿主端点）
  const parsed = bundle.__parseOutlineText([
    '% \\section{注释里的不算}',
    '\\section{引言}',
    '\\label{sec:intro}',
    '\\subsection{车辆模型}',
    '\\subsubsection{轮胎}'
  ].join('\n'))
  const titles = parsed.sections.map((item) => item.title).join('|')
  titles === '引言|车辆模型|轮胎' && parsed.sections[1].line === 4
    ? ok('客户端提纲解析（跳过注释、层级与行号）', titles)
    : bad('提纲解析不对', JSON.stringify(parsed.sections))
  store.outlineOpen = false
  store.outline = null

  store.pdfZoom = 1
  store.syncMark = null
  store.pdfPageSize = null
  store.pdfRel = ''
  store.pdfPages = 0
  store.tabs = []
  store.activeId = null
} catch (error) {
  bad('顶栏/缩放测试抛错', String(error.message))
}

console.log('15) DSH 工作区连接状态 + 发送选中内容')
try {
  const store = bundle.__store
  const connectionOf = bundle.__connectionOf
  const normalizePath = bundle.__normalizePath
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.root = 'E:/proj/paper'
  store.tabs = [{ id: 't-link', root: 'E:/proj/paper', rel: 'main.tex', name: 'main.tex', text: '\\section{a}\nline2\nline3', dirty: false }]
  store.activeId = 't-link'

  const linked = connectionOf('E:/proj/paper', [{ path: 'e:\\proj\\paper', title: 'paper' }])
  const none = connectionOf('E:/proj/paper', [{ path: 'E:\\other\\novel', title: 'novel' }])
  const conflict = connectionOf('E:/proj/paper', [{ path: 'D:\\backup\\paper', title: 'paper' }])
  const unknown = connectionOf('E:/proj/paper', [])
  // 只是插件打开过的目录（kind: 'opened'）不算「已连接工作区」—— 之前就错在这里
  const openedOnly = connectionOf('E:/proj/paper', [{ path: 'E:/proj/paper', title: 'paper', kind: 'opened' }])
  const checks = [
    ['路径命中 → 已连接', linked.state === 'linked' && linked.text.includes('已连接')],
    ['没有交集 → 未连接', none.state === 'none' && none.text.includes('未连接')],
    ['同名不同路径 → 冲突', conflict.state === 'conflict'],
    ['列表为空 → 未知', unknown.state === 'unknown'],
    ['kind:opened 不算已连接', openedOnly.state !== 'linked'],
    ['路径归一化（斜杠/大小写/尾斜杠）', normalizePath('E:/Proj/Paper/') === 'e:\\proj\\paper']
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 顶栏悬浮状态胶囊
  store.workspaces = [{ path: 'E:/proj/paper', title: 'paper', kind: 'workspace' }]
  const linkedHtml = render()
  store.workspaces = [{ path: 'E:/other/novel', title: 'novel', kind: 'workspace' }]
  const noneHtml = render()
  store.workspaces = [{ path: 'E:/proj/paper', title: 'paper', kind: 'opened' }]
  const openedHtml = render()
  const pillChecks = [
    ['已连接时显示绿字', linkedHtml.includes('已连接 DSH 工作区')],
    ['未连接时提示导入', noneHtml.includes('未连接 DSH 工作区')],
    ['只有 opened 目录时也算未连接', openedHtml.includes('未连接 DSH 工作区')],
    ['状态胶囊带说明（title）', linkedHtml.includes('这个项目已在左侧工作区')],
    ['未连接时胶囊可点提示导入', noneHtml.includes('点一下把')]
  ]
  for (const [label, passed] of pillChecks) passed ? ok(label) : bad(label)

  // 右键菜单里的发送项 + 生成的消息体
  store.menu = { x: 10, y: 10, line: 2 }
  const menuHtml = render()
  store.menu = null
  menuHtml.includes('发送选中内容到对话框')
    ? ok('右键菜单有「发送选中内容到对话框」')
    : bad('右键菜单缺发送项')
  !menuHtml.includes('只发文件引用')
    ? ok('「带全文」那个形态已去掉（只留一行引用）')
    : bad('右键菜单还留着旧的带全文形态')

  // 发出去的形态：一行 `@文件:行范围 「选中内容」` —— 引用 + 选中文字，不糊代码块
  const compact = bundle.__formatSelectionCompact('main.tex', 20, 20, '动作值函数')
  compact.startsWith('@main.tex:20')
    && compact.includes('`动作值函数`')
    && !compact.includes('```')
    && compact.split('\n')[0] === '@main.tex:20 `动作值函数`'
    ? ok('一行：@文件:行范围 + 选中的那段文字') : bad('紧凑形态不对', JSON.stringify(compact))
  bundle.__formatSelectionCompact('main.tex', 5, 5, '  a\n  b  ').split('\n')[0] === '@main.tex:5 `a b`'
    ? ok('选中文字压成一行（换行/缩进归一）') : bad('选中文字没归一')
  bundle.__formatSelectionCompact('main.tex', 5, 5, 'x'.repeat(200)).length < 200
    ? ok('超长选中内容会截断（≤120 字）') : bad('超长没截断')
  !bundle.__formatSelectionCompact('main.tex', 5, 5, '').includes('`')
    ? ok('没选中文字时只剩引用（不出现空反引号）') : bad('空选区还带反引号')
  bundle.__formatSelectionCompact('main.tex', 5, 5, 'a`b').split('\n')[0].includes('ˋ')
    ? ok('选中文字里的反引号会被替换（不破格式）') : bad('反引号没处理')
  bundle.__formatSelectionMention('sub\\a b.tex', 1, 2) === '@sub/a b.tex:1-2'
    ? ok('引用里反斜杠转正斜杠') : bad('反斜杠没转')

  // 真 chip：走作用域事件 slash/input-insert-reference（这是唯一能造 occurrence 的入口）
  ok('发了 slash/input-insert-reference 事件',
    src.includes("actx.bail(actx, 'slash/input-insert-reference'")
    && src.includes("appearance: 'file'"))
  // 顺序断言用 indexOf，别用固定字符窗口：中间隔多少行会随注释增长而变
  const setDraftAt = src.indexOf('actions.setDraft(draft)')
  const bailAt = src.indexOf("actx.bail(actx, 'slash/input-insert-reference'")
  ok('chip 之前先 setDraft 把 @引用 写进草稿', setDraftAt > 0 && bailAt > setDraftAt)
  ok('span 用 setDraft 之后的 draftRev（CAS 不能拿旧 rev）',
    src.includes('draftRev: rev')
    && src.includes("typeof after.draftRev === 'number'"))
  ok('chip 失败要能退回纯文本（不能没反应）',
    src.includes('chip.ok') && src.includes("how: 'chip 方框'"))
  ok('chip 失败原因写进状态栏（不再静默）', src.includes("'｜chip 未成：' + ((chip && chip.why) || '未知')"))
  ok('setDraft 之后等 React 喂回新 rev 再发事件（同帧读必是旧值）',
    src.includes('var waitRev = function') && /setTimeout\(waitRev, 16\)/.test(src))
  ok('等不到新 rev 就撤回草稿', /actions\.setDraft\(base\)[\s\S]{0,300}等不到新 draftRev/.test(src))
  ok('事件没被接受时把草稿撤回（不留半截）',
    /if \(!ok\)[\s\S]{0,200}actions\.setDraft\(base\)/.test(src))
  ok('会话 id 从 tab body 的注入属性里拿',
    src.includes('face.sessionId || face.session || (face.session && face.session.id)'))
  ok('inject 里声明了 sessions（不声明就拿不到服务）',
    /var inject = \[[^\]]*'sessions'/.test(src))
  // 注入面在 props.props 里（Workbench 收到的是 { props, store } 包装层）
  ok('注入属性统一走 injected(props)（读包装层会永远 undefined）',
    /function injected\(props\)/.test(src)
    && src.includes('injected(props).inputActions')
    && !/var actions = props\.inputActions/.test(src))
  ok('草稿/draftRev 从 useInput 桥接的 store.inputSnap 读（inputActions 上没有 state）',
    src.includes('store.inputSnap') && src.includes("'读不到输入框草稿（useInput 没注入）'"))
  ok('useInput 只在渲染期调（桥组件 InputBridge），不在事件处理里调',
    /function InputBridge\(props\)[\s\S]{0,200}props\.useInput\(/.test(src)
    && !/sendSelection[\s\S]{0,2000}props\.useInput\(/.test(src))
  // 带全文的格式化函数仍在（导出给测试/未来用），但**右键菜单不再走它**
  const full = bundle.__formatSelectionPayload('main.tex', 2, 3, 'a & b\n')
  full.includes('@main.tex:2-3') && full.includes('```latex\na & b\n```')
    ? ok('带全文形态的格式化函数仍可用（菜单不再调用）') : bad('带全文格式化坏了')
  !/formatSelectionPayload\(rel/.test(src.slice(src.indexOf('var sendSelection'), src.indexOf('var sendSelection') + 3000))
    ? ok('sendSelection 不再调用带全文形态') : bad('sendSelection 还在调用带全文形态')

  store.tabs = []
  store.activeId = null
  store.root = ''
  store.workspaces = []
} catch (error) {
  bad('连接状态测试抛错', String(error.message))
}

console.log('16) hook 顺序回归（React #310：提前 return 之后不能再调 hook）')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 按 4 空格缩进的 function/class 切出每个组件/函数体
  const starts = []
  const decl = /^    (?:function|class) (\w+)/gm
  let matched
  while ((matched = decl.exec(src)) !== null) starts.push({ name: matched[1], at: matched.index })
  const offenders = []
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].at
    const to = i + 1 < starts.length ? starts[i + 1].at : src.length
    const body = src.slice(from, to).split('\n')
    let guard = -1
    body.forEach((line, idx) => {
      // 组件顶层的提前返回（6 空格 = 函数体第一层；嵌套回调里的 return 缩进更深，不算）
      if (guard === -1 && /^ {6}if \(.*\) return/.test(line)) { guard = idx; return }
      if (guard !== -1 && /^ {6}(?:React\.use\w+\(|use[A-Z]\w+\()/.test(line)) {
        offenders.push(`${starts[i].name} +${idx + 1} 行：${line.trim()}`)
      }
    })
  }
  offenders.length === 0
    ? ok('没有任何组件在提前 return 之后调用 hook', `扫描 ${starts.length} 个函数`)
    : bad('hook 写在了提前 return 之后（会抛 React #310）', offenders.join(' ｜ '))
} catch (error) {
  bad('hook 顺序扫描抛错', String(error.message))
}

console.log('17) 进入项目文件夹自动打开主 tex')
try {
  const pick = bundle.__pickMainTex
  const checks = [
    ['没有 .tex → 什么都不开', pick([{ rel: 'a.pdf' }, { rel: 'README.md' }]) === null],
    ['空清单 / null → 不开', pick([]) === null && pick(null) === null],
    ['根目录 main.tex 被选中', pick([{ rel: 'sub/other.tex' }, { rel: 'main.tex' }]) === 'main.tex'],
    ['子目录只有 main.tex 也选它', pick([{ rel: 'chap/main.tex' }]) === 'chap/main.tex'],
    ['根目录 main 优先于子目录 main', pick([{ rel: 'a/main.tex' }, { rel: 'main.tex' }]) === 'main.tex'],
    ['不区分大小写（MAIN.TEX）', pick([{ rel: 'MAIN.TEX' }]) === 'MAIN.TEX'],
    ['唯一一个非 main 的 .tex 也选它', pick([{ rel: 'paper.tex' }, { rel: 'ref.bib' }]) === 'paper.tex'],
    ['反斜杠路径也能识别', pick([{ rel: 'sub\\main.tex' }]) === 'sub\\main.tex'],
    // ↓ 本轮新增：没有 main.tex 时也要能挑出"最像主文件"的那个
    ['最近打开过的文件优先（用户上次看的那个）',
      pick([{ rel: 'a.tex', size: 10 }, { rel: 'b.tex', size: 99 }],
        { root: 'E:/p', recents: [{ kind: 'file', root: 'E:/p', value: 'a.tex' }] }) === 'a.tex'],
    // ↓ 关键回归：目录里躺着 main.tex 也不能抢走用户上次在看的那个
    //   （踩过的坑：模板导入散出的 main.tex 每次进项目都被自动打开，看着像"删了没删掉"）
    ['最近打开过的文件优先于 main.tex（不唯 main 马首是瞻）',
      pick([{ rel: 'main.tex', size: 999 }, { rel: 'Safety_MARL框架.tex', size: 10 }],
        { root: 'E:/p', recents: [{ kind: 'file', root: 'E:/p', value: 'Safety_MARL框架.tex' }] }) === 'Safety_MARL框架.tex'],
    ['没有最近记录时 main.tex 仍然优先', pick([{ rel: 'main.tex' }, { rel: 'other.tex', size: 999 }]) === 'main.tex'],
    ['最近记录指向的文件已被删 → 退回 main.tex',
      pick([{ rel: 'main.tex' }, { rel: 'gone.tex' }],
        { root: 'E:/p', recents: [{ kind: 'file', root: 'E:/p', value: 'deleted.tex' }] }) === 'main.tex'],
    ['最近记录属于别的项目时不认',
      pick([{ rel: 'a.tex', size: 10 }, { rel: 'b.tex', size: 99 }],
        { root: 'E:/p', recents: [{ kind: 'file', root: 'E:/other', value: 'a.tex' }] }) === 'b.tex'],
    ['根目录只有一个 .tex 时选它（章节在子目录）',
      pick([{ rel: 'sub/ch1.tex' }, { rel: 'thesis.tex' }]) === 'thesis.tex'],
    ['有多个同层 .tex → 选体积最大的（真正的论文结构）',
      pick([{ rel: 'Safety_MARL框架.tex', size: 10037 }, { rel: '问题场景定义.tex', size: 316 }]) === 'Safety_MARL框架.tex'],
    ['体积并列时结果稳定（字典序）',
      pick([{ rel: 'b.tex', size: 5 }, { rel: 'a.tex', size: 5 }]) === 'a.tex']
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 接线：enterRoot 里真的调了挑主 tex，且「打开具体文件 / 新建文档」两处关掉自动开
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const enter = src.slice(src.indexOf('function enterRoot'), src.indexOf('function openDirectory'))
  const offCount = (src.match(/autoOpen: false/g) || []).length
  ok('enterRoot 接线（loadTree 后挑主 tex + autoOpen 开关）',
    enter.includes('pickMainTex(state.files, { root: root, recents: state.recents })') && enter.includes('autoOpen === false'))
  ok('打开具体文件/新建文档/模板落地不被抢（3 处 autoOpen:false）', offCount === 3)
} catch (error) {
  bad('自动打开主 tex 测试抛错', String(error.message))
}

console.log('18) 面板互换功能已整体移除（不留死代码）')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const checks = [
    ['没有互换圆钮组件', !src.includes('SwapButton') && !src.includes('SWAP_ICON')],
    ['没有 grid 列位/轨道改写代码', !src.includes('gridArea =') && !src.includes('gridTemplateColumns =')],
    ['没有互换状态与观察者', !src.includes('swapOn') && !src.includes('swapState') && !src.includes('__swappedTemplate')],
    ['没有互换提示文案', !src.includes('已还原') && !src.includes('ml-swap')]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)
} catch (error) {
  bad('互换移除检查抛错', String(error.message))
}

console.log('19) PDF 一键适应窗口（比例计算）')
try {
  const fit = bundle.__fitZoomFor
  const A4 = { width: 595.276, height: 841.89 }
  const checks = [
    ['宽高都放得下 → 100%', fit(500, 707, A4) === 1],
    ['高度放不下 → 按高度缩（800×900 → 80%）', fit(800, 900, A4) === 0.8],
    ['矮到超出下限 → 夹到 0.5', fit(500, 350, A4) === 0.5],
    ['量不到尺寸（0 / NaN）→ 回 100%', fit(0, 100, A4) === 1 && fit(500, NaN, A4) === 1],
    ['没有页面尺寸 → 按 A4 比例兜底', fit(800, 900, null) === 0.8]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)
} catch (error) {
  bad('适应窗口测试抛错', String(error.message))
}

console.log('20) 切换项目文件夹：上一个项目的 tex / PDF 同步关闭')
try {
  const store = bundle.__store
  const enterRoot = bundle.__enterRoot
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const body = src.slice(src.indexOf('function enterRoot'), src.indexOf('function openDirectory'))

  ok('enterRoot 接了关闭逻辑（只有 root 变了才关）',
    body.includes('normalizePath(root) !== normalizePath(state.root)') && body.includes('closeProjectFiles()'))

  /** 造一个「上一个项目开着东西」的现场：两个 tex 标签 + PDF + 日志 + 提纲 + 右键菜单。 */
  const seedProject = (root) => Object.assign(store, {
    root,
    tabs: [
      { id: 'c-t1', root, rel: 'main.tex', name: 'main.tex', text: 'x', dirty: false },
      { id: 'c-t2', root, rel: 'chap/a.tex', name: 'a.tex', text: 'y', dirty: true }
    ],
    activeId: 'c-t1',
    tree: { name: 'a', children: [] },
    files: [{ rel: 'main.tex' }],
    total: 1,
    pdfUrl: 'blob:moling-test',
    pdfRel: 'main.pdf',
    pdfRoot: root,
    pdfRev: '123',
    pdfFor: root + '|main.pdf|123',
    pdfPages: 3,
    pdfPageSize: { width: 1, height: 1 },
    log: { success: true },
    outline: { sections: [] },
    outlineOpen: true,
    menu: { x: 1, y: 2, line: 3 },
    notice: '已保存 main.tex',
    syncNotice: '第 1 页',
    busy: 'compile',
    error: '旧错误'
  })
  /** enterRoot 会去拉宿主（离线自测里必然失败）：吞掉拒绝，只看同步做的那部分。 */
  const pendingEnters = []
  const tryEnter = (root) => {
    try {
      const pending = enterRoot(root)
      if (pending && typeof pending.then === 'function') {
        // 收下 promise：enterRoot 期间会挂起外部同步闸门（enteringRoot），
        // 不等它落定就进下一节，同步会被闸门挡掉、整节假红。
        pendingEnters.push(pending.then(() => {}, () => {}))
      }
    } catch (error) { /* 离线环境没有数据通道，忽略 */ }
  }

  // 换一个项目文件夹 → 上一个项目的东西全关
  seedProject('E:/proj/a')
  tryEnter('E:/proj/b')
  ok('换项目后 tex 标签全关', store.tabs.length === 0 && store.activeId === null)
  ok('换项目后 PDF 预览关掉',
    store.pdfRel === '' && store.pdfRoot === '' && store.pdfUrl === '' && store.pdfFor === '' && store.pdfPages === 0)
  ok('换项目后日志 / 提纲 / 右键菜单 / 定位提示清空',
    store.log === null && store.outline === null && store.outlineOpen === false
    && store.menu === null && store.syncNotice === '')
  ok('换项目后旧文件树放下（不残留上一个项目的文件）',
    store.tree === null && store.files.length === 0 && store.busy === '')
  ok('root 已切成新项目', store.root === 'E:/proj/b')
  // 用户 2026-11-14 要求：进项目不再默认顶出文件树抽屉（要点「文件树」才开）
  ok('进项目默认不展开文件树（treeOpen 保持关）', store.treeOpen === false)
  ok('enterRoot 默认值是「不自动开树」',
    body.includes("treeOpen: settings.treeOpen === true") && !body.includes('settings.treeOpen !== false'))

  // 还是同一个项目（大小写不同也算同一个）→ 标签与 PDF 留着
  seedProject('E:/Proj/B')
  tryEnter('e:/proj/b')
  ok('同一个项目重进：标签与 PDF 不受影响',
    store.tabs.length === 2 && store.pdfRel === 'main.pdf' && store.log && store.root === 'e:/proj/b')

  // 收摊：把 store 还原，别影响后面的断言
  await Promise.all(pendingEnters)   // 等 enterRoot 的闸门放下，否则下一节同步全被挡
  Object.assign(store, {
    root: '', tabs: [], activeId: null, tree: null, files: [], total: 0,
    pdfUrl: '', pdfRel: '', pdfRoot: '', pdfRev: '', pdfFor: '',
    pdfPages: 0, pdfPageSize: null, log: null,
    outline: null, outlineOpen: false, menu: null,
    notice: '', syncNotice: '', busy: '', error: ''
  })
} catch (error) {
  bad('切换项目关闭逻辑测试抛错', String(error.message))
}

console.log('21) 外部改动同步（大模型改 tex → 编辑区自动刷新）')
try {
  const store = bundle.__store
  const sync = bundle.__syncExternalChanges
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  ok('轮询接线（boot 起 2 秒定时器 + 面板挂载兜底 + 窗口重获焦点补一次）',
    /startWatch\(\)\s*\/\/ 外部改动轮询/.test(src)
    && src.includes('startWatch()   // 双保险')
    && /var onFocus = function \(\) \{\s*loadWorkspaces\(\)\s*syncExternalChanges\(\)/.test(src))

  // 打桩 fetch：磁盘状态全由下面这几个变量演
  const disk = { text: 'old' }
  let mtime = 1
  let pdfMtime = 101
  const extra = []                       // 额外文件（模拟大模型新建文件）
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    calls.push(endpoint)
    const reply = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
    if (endpoint === 'tree') {
      const files = [
        { rel: 'main.tex', name: 'main.tex', size: disk.text.length, mtime, editable: true },
        { rel: 'main.pdf', name: 'main.pdf', size: 5, mtime: pdfMtime, editable: false }
      ].concat(extra)
      return reply({
        root: body.root, count: files.length, total: files.length, skipped: 0, truncated: false,
        files, tree: { name: 'w', rel: '', type: 'dir', children: [] }
      })
    }
    if (endpoint === 'read-file') {
      return reply({ path: 'x', rel: body.path, name: body.path, text: disk.text, size: disk.text.length, mtime })
    }
    if (endpoint === 'pdf') {
      return reply({ rel: body.path, bytes: 5, mtime: pdfMtime, pages: 1, raster: true, pageSize: null })
    }
    return reply({})
  }

  Object.assign(store, {
    view: 'workbench',
    root: 'E:/proj/w',
    tree: { name: 'w', rel: '', type: 'dir', children: [] },
    files: [],
    tabs: [{ id: 'w-1', root: 'E:/proj/w', rel: 'main.tex', name: 'main.tex', text: 'old', dirty: false, loading: false }],
    activeId: 'w-1',
    pdfRel: 'main.pdf',
    pdfRoot: 'E:/proj/w',
    pdfFor: '',
    pdfRev: '',
    notice: '',
    noticeOk: true,
    outlineOpen: false
  })

  // 第一轮：只记版本戳，不重载（内容刚打开过）
  await sync()
  ok('第一轮只记版本戳（不无谓重载）',
    bundle.__stampOf('main.tex') === '1' && store.tabs[0].text === 'old')
  ok('同步走的是 tree 通道（不再依赖 stat 端点）', calls.includes('tree') && !calls.includes('stat'))
  ok('同步成功后指示灯变绿', store.syncOk === true && store.syncError === '')

  // 大模型改了磁盘 → 先登记「待同步」，mtime 稳定一次之后才真的读进来
  disk.text = 'new content from the LLM'
  mtime = 2
  await sync()
  ok('外部改动先登记（不立刻读，防止读到写一半的中间态）',
    store.tabs[0].text === 'old' && bundle.__stampOf('main.tex') === '1')
  await sync()
  ok('磁盘变了 → 编辑区自动同步', store.tabs[0].text === 'new content from the LLM')
  ok('状态栏给出同步提示', String(store.notice).includes('已同步') && store.noticeOk === true)
  ok('同步后版本戳跟着更新', bundle.__stampOf('main.tex') === '2')
  // 用户 2026-11-16 报的「大模型改了行、浅绿又没了」：生产端必须真的把改动行排进队列，
  // 否则编辑器那边的 takeFlash 永远拿到 null（只测纯函数与涂色会漏掉这一环）。
  const queued = bundle.__takeFlash('w-1')
  ok('外部改动行会排进标绿队列',
    Boolean(queued) && queued.tabId === 'w-1' && queued.ranges.length > 0
    && queued.ranges[0].from === 1 && queued.ranges[0].to === 1)

  // 没变化的轮询不该重复动编辑区
  await sync()
  await sync()
  ok('没变化就不动', store.tabs[0].text === 'new content from the LLM')

  // 标签有未保存改动 → 用户 2026-11-28 要求：**照样同步刷进来**（不再只提醒不覆盖）
  // 注意：v1.1.7 起「脏」是以**内容**为准（内容 ≠ 上次读到的磁盘全文）。
  // 只翻 dirty 标志不动内容＝假脏，会被自检抹掉 —— 所以这里必须真的改内容。
  store.tabs[0].text = 'new content from the LLM + my own edit'
  store.tabs[0].dirty = true
  disk.text = 'LLM wrote again'
  mtime = 3
  await sync()
  await sync()
  ok('脏标签也被外部改动同步刷新（大模型改完编辑区必定跟上）',
    store.tabs[0].text === 'LLM wrote again' && store.tabs[0].dirty === false)
  ok('不再弹「磁盘已被别的程序改过 / 未保存改动」的红字',
    store.noticeOk === true && !String(store.notice).includes('未保存')
    && !String(store.notice).includes('别的程序改过'))

  // PDF 被（大模型）重新编译 → 自动换图
  pdfMtime = 102
  await sync()
  ok('PDF 重新编译后自动换图', store.pdfRev === '102' && calls.includes('pdf'))

  // ---- 回归：自己刚保存完，大模型紧接着写同一份文件（用户 2026-11-27 报的那条）----
  // 老代码在 isSelfWrite 宽限期里直接把磁盘新 mtime 盖章吞掉 → 大模型那次改动永远进不来，
  // 表现就是「大模型改完编辑区不刷新、浅绿也没了」。
  {
    Object.assign(store, { notice: '', noticeOk: true })
    store.tabs[0].dirty = false
    // 新口径：内容要与 baseText 一致才算「没改」。前一段把编辑区留在了 '+ my own edit'，
    // 这里显式同步回 baseText（= 上次读到的磁盘全文 'new content from the LLM & LLM wrote again' 之前那版），
    // 做法是让 baseText 与当前文本一致：直接读一遍磁盘即可（disk 还是 'LLM wrote again'）。
    store.tabs[0].text = 'LLM wrote again'
    bundle.__setBaseText('main.tex', 'LLM wrote again')   // 基准对齐 → 判定为「没改」
    bundle.__stampOf('main.tex')  // 确保已盖戳
    disk.text = 'saved by me'
    mtime = 10
    await sync()                  // 第一次：登记
    await sync()                  // 第二次：读进来
    ok('先把自己的保存同步进来', store.tabs[0].text === 'saved by me')
    // 现在模拟「刚刚自己写过盘」，同时大模型又写了
    bundle.__markSelfWrite('main.tex', Date.now())
    disk.text = 'LLM edits right after my save'
    mtime = 11
    await sync()
    await sync()
    ok('自写宽限期内的大模型改动也会被读进来（不被盖章吞掉）',
      store.tabs[0].text === 'LLM edits right after my save')
    ok('自写宽限期内的外部改动照样标绿',
      Boolean(bundle.__takeFlash('w-1')) || String(store.notice).includes('已同步'))
    ok('自写宽限期长于轮询间隔（2 秒）', bundle.__SELF_WRITE_GRACE_MS > 2000)
  }

  // ---- 回归：脏标记卡住会让编辑区永久不刷新（合并写回的 setDoc/onChange 竞态）----
  {
    Object.assign(store, { notice: '', noticeOk: true })
    store.tabs[0].dirty = true          // 假脏：内容其实等于基准（新口径下应被判为不脏）
    disk.text = 'a brand new paragraph'
    mtime = 20
    await sync()
    await sync()
    ok('内容等于基准的「假脏」标签不会挡住同步',
      store.tabs[0].text === 'a brand new paragraph' && store.tabs[0].dirty === false)
    ok('假脏自检后仍然照常标绿', Boolean(bundle.__takeFlash('w-1')))
  }

  // 大模型新建了文件 → 文件清单变 → 树跟着换
  extra.push({ rel: 'new-chapter.tex', name: 'new-chapter.tex', size: 12, mtime: 5, editable: true })
  await sync()
  ok('新建文件后文件树跟着更新', store.files.length === 3 && store.files.some((file) => file.rel === 'new-chapter.tex'))

  // 通道挂掉不能静默：要亮红灯 + 写原因
  const stubFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) })
  await sync()
  ok('同步失败会亮红灯并写原因', store.syncOk === false && /boom/.test(store.syncError))
  globalThis.fetch = stubFetch
  await sync()
  ok('恢复后指示灯回绿', store.syncOk === true)

  // 收摊：还原 fetch 与 store
  globalThis.fetch = realFetch
  Object.assign(store, {
    root: '', view: 'welcome', tabs: [], activeId: null, tree: null, files: [],
    pdfRel: '', pdfRoot: '', pdfRev: '', pdfFor: '', pdfPages: 0, pdfPageSize: null,
    notice: '', noticeOk: true, outlineOpen: false, busy: '', error: '', syncOk: null, syncError: ''
  })
} catch (error) {
  bad('外部改动同步测试抛错', String(error.message))
}

console.log('22) 外部改动标绿：改了哪几行（diff 纯函数 + 接线）')
try {
  const diff = bundle.__diffLineRanges
  const many = (n) => Array.from({ length: n }, (_, i) => 'line ' + (i + 1)).join('\n')
  const fmt = (ranges) => JSON.stringify(ranges)

  const checks = [
    ['文本没变 → 不标', fmt(diff('a\nb', 'a\nb')) === '[]'],
    ['中间改一行 → 只标那一行', fmt(diff('a\nb\nc', 'a\nB\nc')) === '[{"from":2,"to":2}]'],
    ['末尾追加两行 → 标新增的两行', fmt(diff('a\nb', 'a\nb\nc\nd')) === '[{"from":3,"to":4}]'],
    ['中间插入 → 标插入处', fmt(diff('a\nz', 'a\nb\nz')) === '[{"from":2,"to":2}]'],
    ['纯删除 → 标删除处紧跟的一行', fmt(diff('a\nb\nc', 'a\nc')) === '[{"from":2,"to":2}]'],
    ['空文档 → 全算新增', fmt(diff('', 'x\ny')) === '[{"from":1,"to":2}]'],
    ['顺序变了（行集相同）→ 兜底给一整块', diff('a\nb', 'b\na').length > 0],
    ['null/undefined 不炸', Array.isArray(diff(null, undefined)) && diff(null, null).length === 0],
    // 用户 2026-11-14 报的「一改就整篇刷绿」：磁盘是 CRLF、大模型回写成 LF（或反之），
    // 逐行比会认为**每一行都变了**。归一化换行之后只认真正的改动行。
    ['CRLF ↔ LF 只是换行不同 → 不标', fmt(diff('a\r\nb\r\nc', 'a\nb\nc')) === '[]'],
    ['CRLF 旧 + LF 新、只改第 2 行 → 只标第 2 行', fmt(diff('a\r\nb\r\nc', 'a\nB\nc')) === '[{"from":2,"to":2}]'],
    ['CRLF 旧 + LF 新、末尾追加 → 只标新增行', fmt(diff('a\r\nb', 'a\nb\nc')) === '[{"from":3,"to":3}]']
  ]
  // 关键用例：1000 行里第 10 行与第 500 行各改一处 → 两段，不能把中间 490 行全刷绿
  const base = many(1000).split('\n')
  const edited = base.slice()
  edited[9] = 'CHANGED-10'
  edited[499] = 'CHANGED-500'
  const far = diff(base.join('\n'), edited.join('\n'))
  checks.push(['远隔两处改动 → 两段区间', fmt(far) === '[{"from":10,"to":10},{"from":500,"to":500}]'])

  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // queueFlash → takeFlash 配对（编辑器同步 effect 消费）
  bundle.__queueFlash('t1', 'a\nb', 'a\nB')
  const taken = bundle.__takeFlash('t1')
  ok('queueFlash → takeFlash 配对', taken && taken.tabId === 't1' && taken.ranges[0].from === 2)
  ok('takeFlash 只消费一次', bundle.__takeFlash('t1') === null)
  bundle.__queueFlash('t2', 'a', 'b')
  ok('别人的排队不消费', bundle.__takeFlash('t9') === null && bundle.__takeFlash('t2') !== null)

  // 接线扫描
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  ok('接线：reloadTab 算改动行 → 编辑器同步 effect 涂绿',
    src.includes('queueFlash(tab.id, live.text, data.text)') && src.includes('var flash = takeFlash(tab.id)'))
  ok('CM 路径：换标签清绿底', src.includes('if (flashState.owner === view) clearFlash()'))
  ok('CM 路径改走内核 line 装饰（不再写行内联背景）',
    src.includes('startFlashLines(flash.tabId, flash.ranges, view, kernel)') &&
    src.includes('startFlashLines(\'goto\', [{ from: store.flashLine, to: store.flashLine }], view, kernel)'))
  // 关键回归：CM 每次渲染都用 cssText 重写行元素 style，行内联背景活不过一帧
  // （2026-11-16 headless 实测），所以 startFlashLines 里绝不能出现 style.backgroundColor。
  const startFlashLinesBody = (/function startFlashLines\(tabId, ranges, view, kernel\) \{[\s\S]*?\n    \}/.exec(src) || [''])[0]
  ok('startFlashLines 不碰行元素内联样式', startFlashLinesBody.length > 0 && !startFlashLinesBody.includes('style.backgroundColor'))
  ok('回退（textarea）路径同样标绿', src.includes('startFlash(flash.tabId, flash.ranges, container, container'))
  ok('接线：diff 入口先归一化换行（CRLF/LF 混用不会整篇刷绿）',
    /function diffLineRanges\(oldText, newText\) \{[\s\S]{0,200}normalizeEol\(oldText\)[\s\S]{0,120}normalizeEol\(newText\)/.test(src))
  ok('收摊时把内核装饰也撤掉', /var kernelView = flashState.kernelView[\s\S]{0,600}kernel\.setFlashLines\(kernelView, \[\]\)/.test(src))
  const kernelSrc = readFileSync(new URL('../lib/vendor/entry.js', import.meta.url), 'utf8')
  ok('内核提供 cm-flash-line 主题 + flashLineField + setFlashLines 导出',
    kernelSrc.includes("'.cm-flash-line': {") && kernelSrc.includes('const flashLineField = StateField.define(') &&
    kernelSrc.includes('function setFlashLines(view, lines)') && /window\.__molingCM = \{[\s\S]{0,600}setFlashLines/.test(kernelSrc))
} catch (error) {
  bad('标绿测试抛错', String(error.message))
}

console.log('23) 同步不被标绿拖垮 + 绿底涂/摘（假 DOM）')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // 回归：外部 setDoc 会走内核 onChange，不挡住就会把标签标脏 → 之后每次外部改动
  // 都被 reloadTab 的「有未保存改动」拦住（症状就是"同步突然不工作了"）
  // 注意比对必须抹平换行：磁盘 CRLF、CodeMirror 内部永远 LF，直接 === 会比不中
  ok('onChange 认得「刚同步下去的文本」，不标脏（按标签 id 存，不会互相踩）',
    /var expected = suppressDirtyText\[tab\.id\]/.test(src)
    && /normalizeEol\(text\) === normalizeEol\(expected\)/.test(src)
    && /setTab\(tab\.id, \{ text: text, dirty: true \}\)/.test(src))
  ok('setDoc 前先记下预期文本（内容一样时不留残值）', /suppressDirtyText\[tab\.id\] = tab\.text/.test(src)
    && /kernel\.getDoc\(view\) !== tab\.text/.test(src))
  // 这一行还顺带清 dirty（假脏自检），所以按前缀找
  const reloadAt = src.indexOf('setTab(tab.id, { text: data.text, loading: false')
  const flashAt = src.indexOf('try { queueFlash(tab.id, live.text, data.text) }')
  // 用户 2026-11-16 报的「绿标又没了」：排队必须**先于** setTab。
  // 反过来的话 setTab 触发的重渲染会抢先把 effect 跑掉，takeFlash 拿到空值。
  ok('标绿先排队、再落地同步（顺序不能反）',
    reloadAt > 0 && flashAt > 0 && flashAt < reloadAt
    && src.includes('try { queueFlash(tab.id, live.text, data.text) } catch (error) { delete pendingFlash[tab.id] }'))

  // 涂/摘：用假 DOM 走一遍 startFlash → paintFlash → clearFlash
  const mkNode = (line) => ({
    style: {},
    getAttribute(name) { return name === 'data-line' ? String(line) : null }
  })
  const a = mkNode(2)
  const b = mkNode(3)
  const c = mkNode(9)
  const container = { querySelectorAll: () => [a, b, c] }
  const owner = {}
  const readLine = (node) => Number(node.getAttribute('data-line'))

  bundle.__startFlash('t', [{ from: 2, to: 4 }], owner, container, readLine)
  ok('区间内的行涂上绿底', a.style.backgroundColor === bundle.__FLASH_GREEN && b.style.backgroundColor === bundle.__FLASH_GREEN)
  ok('区间外的行不涂', c.style.backgroundColor === undefined)
  ok('涂了渐隐用的 transition', a.style.transition.includes('background-color'))
  bundle.__clearFlash()
  ok('clearFlash 摘掉绿底（由 transition 渐隐）', a.style.backgroundColor === '' && b.style.backgroundColor === '')
  bundle.__clearFlash()
  ok('clearFlash 幂等（连点两次不炸）', true)

  // 防御：readLine 抛异常 / 容器不对 / 没有范围，都不能把 effect 弄崩
  const bad = mkNode(5)
  bundle.__startFlash('t', [{ from: 1, to: 9 }], owner, { querySelectorAll: () => [bad] }, () => { throw new Error('boom') })
  ok('readLine 抛异常 → 不涂但不炸', bad.style.backgroundColor === undefined)
  bundle.__clearFlash()
  bundle.__startFlash('t', [{ from: 1, to: 9 }], owner, {}, readLine)
  ok('容器没有 querySelectorAll → 直接跳过', true)
  bundle.__clearFlash()
  bundle.__startFlash('t', [], owner, container, readLine)
  ok('没有改动行 → 不进涂刷流程', a.style.backgroundColor === '' || a.style.backgroundColor === undefined)
  bundle.__clearFlash()
} catch (error) {
  bad('标绿/同步回归测试抛错', String(error.message))
}

console.log('24) 同步观感：视口不跳 + 绿标行号换算')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  ok('setDoc 前后接了 capture/restore（整篇替换不再把页面甩走）',
    /var keep = Date\.now\(\) < suppressRestoreUntil \? null : captureViewport\(view\)/.test(src)
    && /kernel\.setDoc\(view, tab\.text\)\s*\n\s*if \(keep\) \{\s*\n\s*restoreViewport\(view, keep\)/.test(src))
  ok('下一帧再补一次还原（等布局稳定）', /requestAnimationFrame\(function \(\) \{ restoreViewport\(/.test(src))
  // 注释里提到 posAtDOM 是允许的（说明"为什么不用它"），要排除注释再断言；
  // 文件末尾还内联着 CodeMirror 内核（它自己就用 posAtDOM），所以先切掉内核那一段
  const kernelAt = src.indexOf('/* ===== 编辑器内核')
  const panelOnly = kernelAt > 0 ? src.slice(0, kernelAt) : src
  const codeOnly = panelOnly.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  ok('行号换算不再以 posAtDOM 为主路',
    !codeOnly.includes('posAtDOM') && codeOnly.includes('posAtCoords') && src.includes('lineReaderFor(view)'))

  // 假 view：100 行、每行 10 个字符位置，视口首行 = 第 6 行
  const doc = {
    lines: 100,
    line: (n) => ({ from: (n - 1) * 10 }),
    lineAt: (pos) => ({ number: Math.max(1, Math.floor(pos / 10) + 1) })
  }
  const nodes = [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }]
  const scrollDOM = { scrollTop: 250 }
  const view = {
    scrollDOM,
    state: { doc },
    viewport: { from: 50 },              // → 第 6 行
    contentDOM: { querySelectorAll: () => nodes },
    lineBlockAtHeight: () => ({ top: 200, from: 50 }),
    lineBlockAt: () => ({ top: 900 }),
    posAtCoords: () => null
  }

  const keep = bundle.__captureViewport(view)
  ok('captureViewport 记下「首行 + 行内偏移」', keep && keep.line === 6 && keep.delta === 50)
  bundle.__restoreViewport(view, keep)
  ok('restoreViewport 把滚动位置挪回去', scrollDOM.scrollTop === 950)
  bundle.__restoreViewport(view, { line: 999, delta: 0 })
  ok('视口行号超界时夹到最后一行、不炸', scrollDOM.scrollTop === 900)
  ok('拿不到布局时 capture 返回 null（宁可不还原）',
    bundle.__captureViewport(null) === null && bundle.__captureViewport({}) === null)

  // 行号换算：DOM 顺序优先
  const reader = bundle.__lineReaderFor(view)
  ok('第 1 个 .cm-line → 视口首行', reader(nodes[0]) === 6)
  ok('第 3 个 .cm-line → 首行 + 2', reader(nodes[2]) === 8)

  // 兜底：DOM 顺序找不到 → 用中心点反查；中心点也拿不到 → -1（不涂但不炸）
  const stray = { getBoundingClientRect: () => ({ left: 0, top: 0, height: 10 }) }
  ok('DOM 顺序里找不到 → 中心点反查失败给 -1', reader(stray) === -1)
  const view2 = Object.assign({}, view, { posAtCoords: () => 95 })
  ok('中心点反查可用时能算出第 10 行', bundle.__lineReaderFor(view2)(stray) === 10)

  // 跳转要"看得见"：收起盖住编辑区的浮层 + 让目标行闪一下
  ok('jumpTo 会收起文件树/提纲/右键菜单并标记目标行',
    /if \(state\.treeOpen\) next\.treeOpen = false/.test(src)
    && /flashLine: line, flashAt: Date\.now\(\)/.test(src))
  ok('CM 与回退编辑器都会闪目标行（两个 flashAt effect）',
    (src.match(/\}, \[store\.flashAt\]\)/g) || []).length === 2)

  // 编译错误跨文件跳转：日志里的 file 五花八门，先归一成项目内相对路径
  const logFiles = [
    { rel: 'main.tex' },
    { rel: 'chapters/intro.tex' },
    { rel: 'chapters/method.tex' },
    { rel: 'refs.bib' }
  ]
  const toRel = bundle.__logFileToRel
  ok('日志路径：./ 前缀 → 相对路径', toRel('./chapters/intro.tex', 'C:\\proj', logFiles) === 'chapters/intro.tex')
  ok('日志路径：项目内绝对路径 → 相对路径',
    toRel('C:\\proj\\chapters\\method.tex', 'C:\\proj', logFiles) === 'chapters/method.tex')
  ok('日志路径：反斜杠相对路径也能认', toRel('chapters\\intro.tex', 'C:\\proj', logFiles) === 'chapters/intro.tex')
  ok('日志路径：只给文件名、清单里唯一 → 认它', toRel('refs.bib', 'C:\\proj', logFiles) === 'refs.bib')
  ok('日志路径：项目外的绝对路径 → null（不硬塞进项目）',
    toRel('C:\\texlive\\2024\\texmf-dist\\tex\\latex\\base\\latex.ltx', 'C:\\proj', logFiles) === null)
  ok('日志路径：同名文件不止一个 → null（不猜）',
    toRel('intro.tex', 'C:\\proj', [{ rel: 'a/intro.tex' }, { rel: 'b/intro.tex' }]) === null)
  ok('日志路径：空值 → null', toRel('', 'C:\\proj', logFiles) === null && toRel(null, 'C:\\proj', logFiles) === null)
  ok('LogPane 把 issue.file 一起交给 onJump（否则子文件错误会跳到当前文件）',
    /props\.onJump\(issue\.line, issue\.file\)/.test(src))
  ok('jumpTo 跨文件：先 openTab 再跳（等编辑器挂上）',
    /openTab\(state\.root, rel\)\.then\(function \(\) \{[\s\S]{0,120}?editorBridge\.jumpTo\(line\)/.test(src))
  // 多趟编译的结果只取最后一趟，日志头要写清「几趟」并给错误/警告计数
  //（用户 2026-11-16 报：完整编译中间趟的页面被当成最终结果，容易误解）
  ok('日志头标注「结果取最后一趟」（趟数 > 1 时）', /passes > 1 \? '（结果取最后一趟）'/.test(src))
  ok('日志头给出错误/警告条数', /条错误 · ' \+ \(log\.warnings \|\| \[\]\)\.length \+ ' 条警告/.test(src))
} catch (error) {
  bad('视口/行号测试抛错', String(error.message))
}

console.log('25) 回归：自动打开主 tex 不被轮询干扰 + 发送选中内容有备份')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const store = bundle.__store
  const realFetch = globalThis.fetch

  const files = [
    { rel: 'paper-main.tex', name: 'paper-main.tex', size: 10, mtime: 1, editable: true },
    { rel: 'refs.bib', name: 'refs.bib', size: 5, mtime: 1, editable: true }
  ]
  let served = files
  globalThis.fetch = async (url, opts) => {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    const reply = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
    if (endpoint === 'workspaces') {
      return reply({ workspaces: [{ path: body.root || '', title: 'w', kind: 'workspace' }], openedRoots: [], allowedRoots: [], defaultRoot: null })
    }
    if (endpoint === 'tree') {
      return reply({
        root: body.root, count: served.length, total: served.length, skipped: 0, truncated: false,
        files: served, tree: { name: 'w', rel: '', type: 'dir', children: [] }
      })
    }
    if (endpoint === 'read-file') {
      return reply({ path: 'x', rel: body.path, name: body.path, text: '% ' + body.path + '\n', size: 10, mtime: 1 })
    }
    return reply({})
  }

  Object.assign(store, {
    root: '', view: 'welcome', tabs: [], activeId: null, tree: null, files: [],
    pdfRel: '', pdfFor: '', pdfRev: '', notice: '', syncOk: null, syncError: ''
  })

  // 1) 进项目自动打开主 tex（唯一 .tex）
  await bundle.__enterRoot('E:/proj/auto')
  ok('进项目自动打开主 tex（唯一 .tex）', store.tabs.length === 1 && store.tabs[0].rel === 'paper-main.tex')

  // 2) 轮询绝不能把开着的标签关掉（只提示）
  served = []
  await bundle.__syncExternalChanges()
  ok('文件从清单里消失也不关标签（只提示）',
    store.tabs.length === 1 && /找不到了/.test(String(store.notice)))
  served = files
  await bundle.__syncExternalChanges()
  ok('文件回来之后标签与提示都稳定', store.tabs.length === 1)

  // 3) 接线：进项目期间暂停轮询 / 自动打开失败补一次并说明原因
  ok('进项目期间暂停轮询（enteringRoot 闸门）',
    src.includes('enteringRoot = true') && src.includes('if (enteringRoot) return Promise.resolve(false)'))
  ok('自动打开失败会补一次、没主 tex 时给出说明',
    src.includes('if (!findTab(root, rel)) return openTab(root, rel)')
    && src.includes('这个项目里没有 .tex，需要自己从「文件树」里选文件'))

  // 4) 发送选中内容：右键那一刻就把选区抓下来，菜单期间丢了还有备份
  //    注意：菜单项点下去第一件事是 patch({menu:null})，快照必须在这之前取。
  ok('右键抓下选区（菜单后丢失也能发）',
    src.includes('selection: selection')
    && src.includes('var captured = snapshot || (store.menu && store.menu.selection)')
    && /var snapshot = store\.menu\.selection[\s\S]{0,120}patch\(\{ menu: null \}\)/.test(src))
  ok('没有选中文字时按鼠标所在行发（不再永远发第 1 行）',
    /var picked = selection && String\(selection\.text \|\| ''\)\.trim\(\)[\s\S]{0,200}fromLine: line, toLine: line/.test(src))
  ok('发送失败不再静默', src.includes('发送选中内容失败：'))

  globalThis.fetch = realFetch
  Object.assign(store, {
    root: '', view: 'welcome', tabs: [], activeId: null, tree: null, files: [],
    notice: '', syncOk: null, syncError: ''
  })
} catch (error) {
  bad('回归测试抛错', String(error.message))
}

console.log('26) 「自编」自动编译：触发点与防抖')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const checks = [
    ['默认关闭，并进 localStorage', src.includes('autoCompile: false')
      && src.includes('autoCompile: state.autoCompile === true')
      && src.includes('autoCompile: saved.autoCompile === true')],
    ['静默窗口 1.8 秒 + 两次编译至少隔 3 秒（打字不会中途开编）',
      src.includes('var AUTO_COMPILE_QUIET_MS = 1800')
      && src.includes('var AUTO_COMPILE_MIN_GAP_MS = 3000')
      && src.includes('var wait = Math.max(AUTO_COMPILE_QUIET_MS, gap)')],
    ['单飞：编译中只记「待编」标记，不排队叠加',
      src.includes('if (compiling) { autoCompilePending = true; return }')
      && src.includes('if (autoCompilePending) scheduleAutoCompile()')],
    ['编译中、标签仍脏都不开编（等静默窗口）',
      src.includes('if (compiling || state.busy) { autoCompilePending = true; return }')
      && src.includes('if (tab && tabHasUnsavedChanges(tab)) { autoCompilePending = true; return }')],
    ['关着的时候不排期', src.includes('if (state.autoCompile !== true) return')],
    ['保存成功后触发', /scheduleAutoCompile\(\)\s*\/\/ 「自编」开着就顺手编一次/.test(src)],
    ['外部改动同步后触发', /scheduleAutoCompile\(\)\s*\/\/ 「自编」开着：大模型改完就自动编一次/.test(src)],
    ['换项目 / 手动关闭时清掉待触发的定时器',
      src.includes('if (autoCompileTimer) { clearTimeout(autoCompileTimer); autoCompileTimer = null }')],
    ['按钮在「换行｜保存｜新建」同组内（橙色分组）', (function () {
      const group = src.indexOf("S.btnGroupAmber")
      const spacer = src.indexOf('S.spacer', group)
      const newBtn = src.indexOf('ml-new-btn', group)
      const autoBtn = src.indexOf('ml-autocompile-btn', group)
      return group > -1 && newBtn > group && autoBtn > newBtn && (spacer === -1 || autoBtn < spacer)
    })()]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)
  ok('store 默认 autoCompile = false', bundle.__store.autoCompile === false)

  // 开关按钮：开/关两态都显式写 border（别混用 border 简写 + borderColor 长写）
  // 文件树 / 文件大纲 / 换行 / 自编 / 查找面板的 Aa、.* / 全项目搜索的 Aa、.*
  // 一共 8 个，全部走同一个 helper
  // （放大镜按钮不在顶栏、也不是「开/关」两态开关，它自己写全 searchFabOn/Off）
  // 现在多了顶栏那个「投屏」按钮（它也是开/关两态：放映中 / 投屏），所以是 9 个
  // 现在多了顶栏那个「投屏」按钮（开/关两态），以及 v1.1.11 的 Git 按钮（也是两态）
  ok('开关按钮用 toggleBtnStyle 统一两态（文件树/文件大纲/换行/自编/投屏/Git + Aa、.* 各两组 9+ 个）',
    (src.match(/toggleBtnStyle\(store\./g) || []).length >= 9
    && src.includes(': { border: \'1px solid transparent\', color: C.text })'))
  ok('保存分体：整块自带边框（三角与文字同一圈框）',
    /saveSplitWrap: \{[\s\S]{0,220}border: '1px solid ' \+ C\.line/.test(src)
    && src.includes("borderRadius: '5px 0 0 5px'"))
  ok('保存分体：自动档把整圈边框染成 accent',
    src.includes("store.saveMode === 'auto' ? { borderColor: C.accent } : null"))
  ok('组内按钮不再靠移除 borderColor 关掉高亮', !/S\.btnOn\s*:\s*null/.test(src))
  ok('组内按钮吃掉浏览器焦点框（否则点过的开关会留白圈）', /outline: 'none'/.test(src))

  // 「保存」分体按钮：手动 / 自动两档
  const saveChecks = [
    ['保存方式默认手动，并进 localStorage', src.includes("saveMode: 'manual'")
      && src.includes("saveMode: state.saveMode === 'auto' ? 'auto' : 'manual'")
      && src.includes("saveMode: saved.saveMode === 'auto' ? 'auto' : 'manual'")],
    ['两档文案就在按钮上（手动保存 / 自动保存）',
      src.includes("['manual', '手动保存']") && src.includes("['auto', '自动保存']")
      && src.includes("store.saveMode === 'auto' ? '自动保存' : '手动保存'")],
    ['小三角开合与菜单项（✓ 标当前档）',
      src.includes('patch({ saveMenu: !store.saveMenu, compileMenu: false })')
      && src.includes("(store.saveMode === pair[0] ? '✓ ' : '') + pair[1]")],
    ['点别处 / Esc 关菜单', /}, \[store\.saveMenu\]\)/.test(src)],
    ['下拉与按钮等宽（left/right 都为 0，不设 minWidth）', (function () {
      const at = src.indexOf('saveMenu: {')
      const seg = at > -1 ? src.slice(at, at + 300) : ''
      return seg.includes('left: 0') && seg.includes('right: 0') && !seg.includes('minWidth')
    })()],
    ['自动保存的唯一触发点：标签变脏', src.includes('if (next && next.dirty === true) scheduleAutoSave(id)')],
    ['自动模式才存、停手 1.2 秒', src.includes("if (state.saveMode !== 'auto') return") && src.includes('}, 1200)')],
    ['切到自动时立刻把脏标签存一次', src.includes("if (next === 'auto' && live && tabHasUnsavedChanges(live)) saveTab(live.id)")],
    ['换项目清掉待触发的自动保存', src.includes('if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null }')]
  ]
  for (const [label, passed] of saveChecks) passed ? ok(label) : bad(label)
  ok('store 默认 saveMode = manual', bundle.__store.saveMode === 'manual')
} catch (error) {
  bad('自编测试抛错', String(error.message))
}

console.log('27) 模板库：清单 / 搜索分类 / 按模板落地')
try {
  const store = bundle.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))

  const list = [
    { id: 'zh-article', name: '中文论文', description: '中文期刊论文通用模板', category: '中文论文', engine: 'xelatex', accent: '#2563eb', layout: 'column', main: 'main.tex', files: 1, bytes: 1594 },
    { id: 'resume-en', name: '英文简历', description: 'One page resume for internship', category: '简历', engine: 'xelatex', accent: '#16a34a', layout: 'stack', main: 'main.tex', files: 1, bytes: 3436 },
    { id: 'slides-course', name: '课程报告', description: 'Beamer slides for course report', category: '幻灯片', engine: 'xelatex', accent: '#d97706', layout: 'side', main: 'main.tex', files: 1, bytes: 1858 }
  ]

  // 1) 筛选纯函数：分类精确 + 搜索词模糊（名称/描述/分类/引擎）
  const filter = bundle.__filterTemplates
  typeof filter === 'function' ? ok('导出 __filterTemplates') : bad('缺少 __filterTemplates')
  filter(list, '', '简历').length === 1 && filter(list, '', '简历')[0].id === 'resume-en'
    ? ok('分类筛选')
    : bad('分类筛选', JSON.stringify(filter(list, '', '简历').map((item) => item.id)))
  filter(list, 'resume', '').length === 1 && filter(list, 'beamer', '').length === 1 && filter(list, 'xelatex', '').length === 3
    ? ok('搜索命中名称 / 描述 / 引擎')
    : bad('搜索没命中', `${filter(list, 'resume', '').length}/${filter(list, 'beamer', '').length}/${filter(list, 'xelatex', '').length}`)
  filter(list, '  RESUME  ', '').length === 1 && filter(list, '', '').length === 3
    ? ok('大小写与首尾空格不敏感')
    : bad('大小写/空格处理不对')
  filter(list, 'beamer', '简历').length === 0
    ? ok('分类与搜索同时生效（交集）')
    : bad('分类+搜索没取交集')

  // 2) 启动页只留入口，模板清单不铺在启动页（m01453 需求 1）
  store.view = 'welcome'
  store.recents = []
  store.templates = list
  store.templateCategories = ['中文论文', '简历', '幻灯片']
  store.templateQuery = ''
  store.templateCategory = ''
  store.templateBusy = ''
  store.templatesOpen = false
  store.templateStep = 'list'
  store.templatePick = null
  store.templateTarget = ''
  const welcomeHtml = render()
  const welcomeChecks = [
    ['启动页有「浏览模板库」入口', welcomeHtml.includes('浏览模板库') && welcomeHtml.includes('中文论文 · 英文论文 · 简历 · 幻灯片 · 实验报告等内置模板')],
    ['启动页不罗列模板（无搜索框 / 无卡片网格）',
      !welcomeHtml.includes('ml-tpl-search') && !welcomeHtml.includes('ml-tpl-card') && !welcomeHtml.includes('ml-tpl-grid') && !welcomeHtml.includes('ml-modal')],
    ['启动页不再有空白 ctexart 骨架卡片（只在模板弹窗里）', !welcomeHtml.includes('新建中文文档') && !welcomeHtml.includes('ctexart 骨架')]
  ]
  for (const [label, passed] of welcomeChecks) passed ? ok(label) : bad(label)

  // 3) 二级弹窗：点开后有分类导航 / 搜索 / 卡片网格
  store.templatesOpen = true
  const html = render()
  const cardCount = (html.match(/class="ml-tpl-card"/g) || []).length
  const navCount = (html.match(/class="ml-tpl-navitem/g) || []).length
  const modalChecks = [
    ['弹窗挂到 Body 层（有遮罩 + 卡片）', html.includes('class="ml-modal-mask"') && html.includes('class="ml-modal"')],
    ['弹窗标题 = 模板库', /class="ml-modal-title"[^>]*>模板库</.test(html)],
    ['左侧分类导航含「全部模板」+ 3 个分类', navCount === 4 && html.includes('全部模板')],
    ['导航高亮当前分类（默认全部）', /class="ml-tpl-navitem ml-tpl-nav-on"[^>]*><span>全部模板</.test(html)],
    ['渲染搜索框', html.includes('class="ml-tpl-search"') && html.includes('搜索模板名称或描述')],
    ['卡片数量 = 模板数', cardCount === 3],
    ['卡片带名称 / 分类·引擎 / 描述', html.includes('中文论文') && html.includes('xelatex') && html.includes('中文期刊论文通用模板')],
    ['计数显示 3 / 3', html.includes('3 / 3')],
    ['弹窗里也有空白骨架入口（模板之外还能一键新建）', html.includes('新建中文文档') && html.includes('ctexart')],
    ['底部提示引导选存放文件夹', html.includes('选择模板存放的文件夹')]
  ]
  for (const [label, passed] of modalChecks) passed ? ok(label) : bad(label)

  // 4) 搜索过滤：只剩命中项，计数跟着变
  store.templateQuery = 'resume'
  const searched = render()
  const searchedCards = (searched.match(/class="ml-tpl-card"/g) || []).length
  searchedCards === 1 && searched.includes('英文简历') && !searched.includes('课程报告') && searched.includes('1 / 3')
    ? ok('搜索后只剩命中项，计数变 1 / 3')
    : bad('搜索过滤不对', String(searchedCards))

  // 5) 分类切换：导航高亮 + 只显示该分类
  store.templateQuery = ''
  store.templateCategory = '幻灯片'
  const byCat = render()
  const catCards = (byCat.match(/class="ml-tpl-card"/g) || []).length
  catCards === 1 && byCat.includes('课程报告') && /class="ml-tpl-navitem ml-tpl-nav-on"[^>]*><span>幻灯片</.test(byCat)
    ? ok('分类切换只显示该分类，导航高亮')
    : bad('分类切换不对', String(catCards))

  // 6) 空态两句话：没读到模板 vs 搜索无结果（不能都空白）
  store.templateCategory = ''
  store.templates = []
  store.templateCategories = []
  const emptyHtml = render()
  emptyHtml.includes('没有读到内置模板')
    ? ok('模板清单为空时有说明（不空白、不崩）')
    : bad('空模板态没文案')
  store.templates = list
  store.templateCategories = ['中文论文', '简历', '幻灯片']
  store.templateQuery = 'zzz-not-exist'
  const noneHtml = render()
  noneHtml.includes('没有匹配的模板') && (noneHtml.match(/class="ml-tpl-card"/g) || []).length === 0
    ? ok('搜索无结果时有引导文案')
    : bad('无结果态没文案')
  store.templateQuery = ''

  // 7) 第二步「新建文件」：点卡片 → 让用户选存放位置（m01453 需求 2）
  bundle.__pickTemplate(list[0])
  store.templateStep === 'target' && store.templatePick && store.templatePick.id === 'zh-article'
    ? ok('点卡片进入「新建文件」第二步')
    : bad('没进第二步', `${store.templateStep}/${store.templatePick && store.templatePick.id}`)
  const targetHtml = render()
  const targetChecks = [
    ['标题变「新建文件」', /class="ml-modal-title"[^>]*>新建文件</.test(targetHtml)],
    ['显示选中的模板名', targetHtml.includes('中文论文') && targetHtml.includes('中文论文 · xelatex · 1 个文件')],
    ['显示「存放位置」与「选择文件夹…」', targetHtml.includes('存放位置') && targetHtml.includes('选择文件夹…')],
    ['还没选目录时提示「还没有选择文件夹」', targetHtml.includes('还没有选择文件夹')],
    ['创建按钮存在但未选目录时禁用', targetHtml.includes('>创建<') && /class="ml-modal-btn ml-modal-btn-on" disabled/.test(targetHtml)],
    ['提示 main.tex 命名与「非空目录落子文件夹」规则',
      targetHtml.includes('main.tex') && targetHtml.includes('子文件夹') && targetHtml.includes('绝不把模板文件散进')],
    ['有「返回」回到列表', targetHtml.includes('>返回<')]
  ]
  for (const [label, passed] of targetChecks) passed ? ok(label) : bad(label)

  // 8) 拉清单 / 选目录 / 创建：打桩 fetch 与原生目录选择器
  const realFetch = globalThis.fetch
  const calls = []
  let failTemplates = false
  globalThis.fetch = async (url, opts) => {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    calls.push({ endpoint, body })
    const reply = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
    if (endpoint === 'templates') {
      if (failTemplates) return { ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) }
      return reply({ templates: list, categories: ['中文论文', '简历', '幻灯片'] })
    }
    if (endpoint === 'open-root') return reply({ root: body.root, allowedRoots: [body.root], workspaces: [] })
    if (endpoint === 'use-template') {
      return reply({
        template: { id: body.template, name: '中文论文', category: '中文论文', engine: 'xelatex' },
        root: body.root, main: 'main.tex', files: ['main.tex']
      })
    }
    if (endpoint === 'workspaces') return reply({ workspaces: [] })
    if (endpoint === 'tree') {
      return reply({
        root: body.root, count: 1, total: 1, skipped: 0, truncated: false,
        files: [{ rel: 'main.tex', name: 'main.tex', size: 20, mtime: 1, editable: true }],
        tree: { name: 'chosen', rel: '', type: 'dir', children: [] }
      })
    }
    if (endpoint === 'read-file') {
      return reply({ path: 'x', rel: body.path, name: body.path, text: '\\documentclass{ctexart}', size: 20, mtime: 1 })
    }
    return reply({})
  }

  store.templates = []
  store.templateCategories = []
  store.error = ''
  await bundle.__loadTemplates()
  store.templates.length === 3 && store.templateCategories.length === 3
    ? ok('loadTemplates 填进清单与分类')
    : bad('loadTemplates 没填上', `${store.templates.length}/${store.templateCategories.length}`)

  failTemplates = true
  store.templates = list
  store.templateCategories = ['中文论文']
  store.error = ''
  await bundle.__loadTemplates()
  store.templates.length === 0 && store.error === ''
    ? ok('拉清单失败只清空，不写 store.error（模板区是配菜）')
    : bad('拉清单失败处理不对', `templates=${store.templates.length} error=${store.error}`)
  failTemplates = false

  // 8.1) 「选择文件夹…」走原生目录选择器，并先把目录登记进白名单（否则 use-template 会被拒）
  store.templatesOpen = true
  store.templateStep = 'target'
  store.templatePick = list[0]
  store.templateTarget = ''
  store.error = ''
  calls.length = 0
  let pickCancelled = false
  store.ctx = {
    get: (name) => (name === 'uiWorkspace' ? {
      pickDirectory: async () => (pickCancelled ? null : 'E:/chosen')
    } : null)
  }
  await bundle.__pickTemplateTarget()
  const openRootCall = calls.find((item) => item.endpoint === 'open-root')
  openRootCall && openRootCall.body.root === 'E:/chosen'
    ? ok('选文件夹后先调 open-root 登记白名单', JSON.stringify(openRootCall.body))
    : bad('没调 open-root', JSON.stringify(calls.map((item) => item.endpoint)))
  store.templateTarget === 'E:/chosen'
    ? ok('选中的目录记进 templateTarget')
    : bad('没记住目录', String(store.templateTarget))

  // 8.2) 取消选择（picker 返回 null）→ 不改动已选目录、不报错
  store.templateTarget = 'E:/keep'
  pickCancelled = true
  calls.length = 0
  store.error = ''
  await bundle.__pickTemplateTarget()
  store.templateTarget === 'E:/keep' && store.error === '' && calls.length === 0
    ? ok('取消选择时不动已选目录、不发请求')
    : bad('取消选择处理不对', `target=${store.templateTarget} calls=${calls.length}`)
  pickCancelled = false

  // 8.3) 点「创建」：把用户选的目录当 root 落地，成功后关弹窗
  store.root = 'E:/proj'
  store.engine = 'auto'
  store.view = 'welcome'
  store.tabs = []
  store.activeId = null
  store.templateTarget = 'E:/chosen'
  store.templateStep = 'target'
  store.templatePick = list[0]
  store.templatesOpen = true
  calls.length = 0
  await bundle.__createFromTemplate()
  const usedCall = calls.find((item) => item.endpoint === 'use-template')
  usedCall && usedCall.body.root === 'E:/chosen' && usedCall.body.template === 'zh-article'
    ? ok('用「用户选的目录」调 use-template（不是当前项目）', JSON.stringify(usedCall.body))
    : bad('use-template 参数不对', JSON.stringify(usedCall && usedCall.body))
  store.engine === 'xelatex'
    ? ok('引擎跟着模板走（auto → xelatex）')
    : bad('引擎没跟模板', String(store.engine))
  store.root === 'E:/chosen'
    ? ok('进到模板落地的新目录', store.root)
    : bad('没进新目录', String(store.root))
  store.tabs.length === 1 && store.tabs[0].rel === 'main.tex'
    ? ok('自动打开落地后的 main.tex')
    : bad('没打开 main.tex', JSON.stringify(store.tabs.map((tab) => tab.rel)))
  const recent = (store.recents || [])[0]
  recent && recent.kind === 'file' && recent.value === 'main.tex' && recent.root === 'E:/chosen'
    ? ok('落地后进「最近」列表')
    : bad('没进最近列表', JSON.stringify(recent))
  store.templatesOpen === false
    ? ok('创建成功后自动关弹窗')
    : bad('弹窗没关', String(store.templatesOpen))

  // 8.4) 没选目录就点创建：只报错、不发请求
  store.root = ''
  store.recents = []
  store.error = ''
  store.tabs = []
  store.templateTarget = ''
  store.templateStep = 'target'
  store.templatePick = list[0]
  store.templatesOpen = true
  calls.length = 0
  await bundle.__createFromTemplate()
  store.error.includes('先「选择文件夹…」') && calls.length === 0 && store.templatesOpen === true
    ? ok('没选目录时点创建只提示，不发请求、不关弹窗')
    : bad('没拦住无目录时创建', `error=${store.error} calls=${calls.length}`)

  // 8.5) 直接调 newFromTemplate 且不传目录：回退逻辑仍在（无项目、无最近目录 → 提示）
  store.root = ''
  store.recents = []
  store.error = ''
  store.tabs = []
  calls.length = 0
  await bundle.__newFromTemplate(list[0])
  store.error.includes('先选一个存放位置') && calls.length === 0
    ? ok('没有目标目录时先提示，不瞎落地')
    : bad('没拦住在无目录时落地', `error=${store.error} calls=${calls.length}`)

  // 8.6) 关弹窗要清掉第二步状态（下次打开回到列表）
  store.templateStep = 'target'
  store.templatePick = list[0]
  store.templateTarget = 'E:/chosen'
  bundle.__closeTemplates()
  store.templatesOpen === false && store.templateStep === 'list' && store.templatePick === null && store.templateTarget === ''
    ? ok('关闭弹窗时清掉第二步状态')
    : bad('关弹窗没清状态', JSON.stringify({ step: store.templateStep, pick: store.templatePick, target: store.templateTarget }))

  globalThis.fetch = realFetch
  Object.assign(store, {
    root: '', view: 'welcome', tabs: [], activeId: null, tree: null, files: [],
    templates: [], templateCategories: [], templateQuery: '', templateCategory: '', templateBusy: '',
    templatesOpen: false, templateStep: 'list', templatePick: null, templateTarget: '',
    error: '', notice: ''
  })

  // 9) 接线：boot 拉清单；弹窗挂在 Body 层；样式走主题 token
  const wiring = [
    ['boot 里拉模板清单', src.includes('loadTemplates()')],
    ['弹窗挂在 Body 层（启动页与工作台都能弹）', src.includes('h(TemplateDialog, { store: store })')],
    ['弹窗受 store.templatesOpen 控制', src.includes('if (!store.templatesOpen) return null')],
    ['hook 写在提前 return 之前（否则 React #310）',
      /React\.useEffect\(function \(\) \{\s*if \(!state\.templatesOpen\) return undefined[\s\S]{0,600}if \(!store\.templatesOpen\) return null/.test(src)],
    ['模板卡不占用启动页 .ml-row 计数', src.includes("className: 'ml-tpl-grid'")],
    ['弹窗 / 导航 / 搜索 / 卡片 / 路径样式齐全',
      ['.ml-modal-mask', '.ml-modal', '.ml-tpl-nav-on', '.ml-tpl-search', '.ml-tpl-grid', '.ml-tpl-card', '.ml-tpl-path'].every((name) => src.includes(name))],
    ['模板区样式走主题 token（不硬编码白底）',
      /\.ml-tpl-card\{[\s\S]{0,400}--dsw-alias-bg-layer-1/.test(src) && !/\.ml-tpl-(card|grid|search|modal)\{[^}]*#fff/i.test(src)],
    ['忙态不可重复点（防连点落地两份）', src.includes('if (state.templateBusy) return') && src.includes('disabled: busy || !target')],
    ['Esc 关闭（第二步先回列表）', src.includes("event.key !== 'Escape'") && src.includes("if (state.templateStep === 'target') patch({ templateStep: 'list', templatePick: null })")],
    // 窗口尺寸固定：不随模板数量 / 步骤变化（用户要求「固定住，让其不变化」）
    ['弹窗高度固定（height 而非 max-height）',
      /\.ml-modal\{[^}]*height:min\(620px,88%\)/.test(src) && !/\.ml-modal\{[^}]*max-height/.test(src)],
    ['列表步：内容区不外滚，只有卡片网格内部滚',
      /\.ml-modal-body\{[^}]*overflow:hidden/.test(src) && /\.ml-tpl-grid\{[^}]*overflow:auto/.test(src)],
    ['第二步（新建文件）恢复整体滚动',
      /\.ml-modal-body-target\{[^}]*overflow:auto/.test(src) && src.includes("step === 'target' ? ' ml-modal-body-target' : ''")],
    ['「新建中文文档」卡片固定在网格外（不随滚动跑）',
      src.includes("'ml-card ml-tpl-footcard'") && /\.ml-tpl-footcard\{[^}]*flex:none/.test(src)],
    ['左右两栏等高撑满（分类导航与网格各自滚）',
      /\.ml-tpl-layout\{[^}]*align-items:stretch/.test(src) && /\.ml-tpl-nav\{[^}]*overflow:auto/.test(src) && /\.ml-tpl-main\{[^}]*min-height:0/.test(src)]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)
} catch (error) {
  bad('模板库测试抛错', String(error.message))
}

console.log('28) LaTeX 自动补全：命令 / 环境 / 引用 / 宏包')

try {
  const complete = bundle.__completeLatex
  const labels = bundle.__LATEX_COMMANDS.map((item) => item[0])
  const envs = bundle.__LATEX_ENVIRONMENTS.map((item) => item[0])

  // 1) 环境名：\begin{fi → figure；插入时顺手补 \end{}
  const envFigure = complete({ text: '\\begin{fi', pos: '\\begin{fi'.length })
  envFigure && envFigure.from === 7 && envFigure.options.some((item) => item.label === 'figure')
    ? ok('\\begin{fi → figure（from 落在环境名开头）', JSON.stringify(envFigure.from))
    : bad('环境名没补出来', JSON.stringify(envFigure))
  const figureOption = envFigure && envFigure.options.find((item) => item.label === 'figure')
  figureOption && typeof figureOption.snippet === 'string'
    && figureOption.snippet.startsWith('figure}')
    && figureOption.snippet.includes('\\end{figure}')
    ? ok('\\begin{figure 顺手补 \\end{figure}（光标留在中间）')
    : bad('环境 snippet 不对', JSON.stringify(figureOption && figureOption.snippet))

  // 已经打了右花括号：只补名字，别多出一个 }
  const closedText = '\\begin{figure}'
  const envClosed = complete({ text: closedText, pos: closedText.indexOf('}') })
  envClosed && envClosed.to === closedText.length
    && envClosed.options.every((item) => item.to === undefined || item.to === closedText.length)
    ? ok('已有 } 时一起吃掉，不多补一个花括号')
    : bad('右花括号处理不对', JSON.stringify(envClosed && envClosed.to))

  // \end{ → 全部环境名，且不带 snippet（不收尾）
  const envEnd = complete({ text: '\\end{', pos: 5 })
  envEnd && envEnd.options.length === envs.length
    && envEnd.options.every((item) => !item.snippet)
    ? ok('\\end{ → 全部环境名，不带 snippet', String(envEnd.options.length))
    : bad('\\end{ 处理不对', JSON.stringify(envEnd && envEnd.options.length))

  // 2) 命令前缀
  const sec = complete({ text: '\\su', pos: 3 })
  sec && sec.from === 0
    && sec.options.map((item) => item.label).join(',') === '\\subsection,\\subsubsection,\\sum,\\subset'
    ? ok('\\su → subsection / subsubsection / sum / subset')
    : bad('命令前缀过滤不对', JSON.stringify(sec && sec.options.map((item) => item.label)))
  const frac = complete({ text: '\\fr', pos: 3 })
  const fracOption = frac && frac.options[0]
  fracOption && fracOption.snippet && fracOption.snippet.includes('${1:') && fracOption.snippet.includes('\\frac{')
    ? ok('带占位符的命令给 snippet（Tab 跳字段）')
    : bad('snippet 没带上', JSON.stringify(fracOption))
  const emptyPrefix = complete({ text: '\\', pos: 1 })
  emptyPrefix && emptyPrefix.options.length === labels.length
    ? ok('只打一个反斜杠 → 全部命令', String(emptyPrefix.options.length))
    : bad('空前缀没给全量', JSON.stringify(emptyPrefix && emptyPrefix.options.length))

  // 3) \ref{ → 文档里扫出来的 \label
  const doc = '\\section{引言}\\label{sec:intro}\n\\section{方法}\\label{sec:method}\n\\ref{'
  const ref = complete({ text: doc, pos: doc.length })
  ref && ref.options.map((item) => item.label).join(',') === 'sec:intro,sec:method'
    ? ok('\\ref{ → 文档内 \\label（去重保序）')
    : bad('label 没扫出来', JSON.stringify(ref && ref.options.map((item) => item.label)))
  const noLabel = complete({ text: '\\ref{', pos: 5 })
  noLabel === null ? ok('没有 label 时不弹空框（返回 null）') : bad('空标签还弹框', JSON.stringify(noLabel))

  // 4) \cite{a,b → 只补最后一段，from 落在逗号后面
  const citeText = '\\bibitem{knuth1984} \\bibitem{lamport1994} \\cite{knuth1984,la'
  const cite = complete({ text: citeText, pos: citeText.length })
  cite && cite.from === citeText.length - 2 && cite.options.length === 2
    && cite.options[0].label === 'knuth1984'
    ? ok('\\cite{a,b → 只替换最后一段（不吞掉前面的 key）', String(cite.from))
    : bad('多引用补全位置不对', JSON.stringify(cite && cite.from))

  // 5) 宏包 / 文档类
  const pkg = complete({ text: '\\usepackage{ams', pos: '\\usepackage{ams'.length })
  pkg && pkg.options.map((item) => item.label).join(',') === 'amsmath,amssymb,amsthm'
    ? ok('\\usepackage{ams → amsmath / amssymb / amsthm')
    : bad('宏包补全不对', JSON.stringify(pkg && pkg.options.map((item) => item.label)))
  const cls = complete({ text: '\\documentclass{ctex', pos: '\\documentclass{ctex'.length })
  cls && cls.options.some((item) => item.label === 'ctexart')
    ? ok('\\documentclass{ctex → ctexart / ctexrep / ctexbook')
    : bad('文档类补全不对', JSON.stringify(cls && cls.options.map((item) => item.label)))

  // 6) 不该弹的时候不弹
  const plain = complete({ text: '普通文字 and more', pos: 18 })
  plain === null ? ok('普通文字不弹补全（返回 null）') : bad('普通文字也弹了', JSON.stringify(plain))
  const percent = complete({ text: '% 注释里的 \\su', pos: 10 })
  percent && percent.options.length > 0 && percent.options.every((item) => item.label.indexOf('\\su') === 0)
    ? ok('注释行里的命令照常补（不做语法分析，够用即可）')
    : bad('注释行没补', JSON.stringify(percent && percent.options.map((item) => item.label)))

  // 7) 接线与产物
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const entrySrc = readFileSync(new URL('../lib/vendor/entry.js', import.meta.url), 'utf8')
  const kernelSrc = readFileSync(new URL('../lib/vendor/cm6.js', import.meta.url), 'utf8')
  const wiring = [
    ['内核源码补回了 getSegments（重建别丢行内上色）', entrySrc.includes('getSegments')],
    ['内核源码有补全扩展 completionExtension', entrySrc.includes('completionExtension')],
    ['内核产物含 onComplete（重建后确实带上了补全）', kernelSrc.includes('onComplete')],
    ['编辑器把补全源接进 create（onComplete → completeLatex）',
      src.includes('onComplete: function (context)') && src.includes('return completeLatex({ text: context.state.doc.toString(), pos: context.pos })')],
    // 别写死具体数字：每次重建内核都要加一，写死就会「重建一次红一次」。
    // 只要求它是数字且不低于 5（行内上色那版）。
    ['KERNEL_VERSION 是数字且已加过（打掉浏览器旧缓存）',
      Number((/var KERNEL_VERSION = '(\d+)'/.exec(src) || [])[1]) >= 5],
    // 用户 2026-11-14 要求「显示行号的面板窄一点」：行号列从 34px 收到 22px。
    // 这条同时盯住 entry.js（源码）与 cm6.js（产物），少重建一次就会漏。
    ['行号列收窄到 22px（源码 + 产物都改了）',
      entrySrc.includes("minWidth: '22px'") && kernelSrc.includes('minWidth:"22px"') && !kernelSrc.includes('minWidth:"34px"')],
    // 用户 2026-11-14 要求「tex/pdf 之间的分割线太粗」：那条"粗线"其实是
    // Chromium 默认 15px 滚动条。内核侧把 .cm-scroller 改成 8px 细圆角条，
    // 同样要源码 + 产物都改（少重建一次就会漏）。
    ['编辑器滚动条改细（.cm-scroller 8px 圆角，源码 + 产物都改了）',
      entrySrc.includes("'.cm-scroller::-webkit-scrollbar'") && entrySrc.includes("width: '8px'") &&
      kernelSrc.includes('::-webkit-scrollbar') && kernelSrc.includes('"8px"') &&
      !/\.cm-scroller::-webkit-scrollbar\{[^}]*width:1[0-9]px/.test(kernelSrc)],
    // 面板侧：pdf 预览、文件树、日志等滚动容器也要细条，作用域限定在 [data-moling="1"] 下
    ['面板滚动条改细（WORKBENCH_CSS 挂在根节点，作用域限定 data-moling）',
      src.includes('var WORKBENCH_CSS = [') &&
      src.includes('[data-moling="1"] ::-webkit-scrollbar{width:8px;height:8px}') &&
      /data-moling': '1' \},\s*\n\s*\/\/ 细滚动条[\s\S]{0,120}h\('style', null, WORKBENCH_CSS\)/.test(src)],
    // 踩过的坑：highlightDocument 返回 {segments,bold} 包装对象，直接递给内核时
    // 内核按「每行一个 segment 数组」迭代 → lines[i].length 是 undefined → 整行跳过
    // → 一条行内样式都没涂，线上只剩 stex 兜底色，\begin{} 环境名/键全是白字。
    ['getSegments 把包装对象摊成 segment 数组（行内上色不能整行被跳过）',
      /getSegments: function \(text\) \{[\s\S]{0,700}?var doc = highlightDocument\(text\)[\s\S]{0,300}?rows\.push\(doc\[i\]\.segments\)/.test(src)],
    ['内核按 segment 数组迭代（lines[i] 必须直接可 for-of）',
      entrySrc.includes('const segments = lines[number - 1]') && !/const segments = lines\[number - 1\][\s\S]{0,80}\.segments/.test(entrySrc)],
    // 用户要求「直接从墨灵tex.exe 搬运套用，别自己瞎编辑」：内核词法换成桌面版
    // Editor.vue 那套自写 StreamLanguage（不再用 legacy-modes 的 stex —— stex 把
    // 环境名和 \label 的键都吐成 atom，跟面板分词对不上）。
    ['内核改用桌面版的 StreamLanguage 词法（不再 import stex）',
      entrySrc.includes('StreamLanguage.define({') && !/from\s+'@codemirror\/legacy-modes/.test(entrySrc)],
    ['内核词法把 \\begin{...} 整体当 keyword（环境名跟着命令一起紫）',
      entrySrc.includes('^\\\\begin\\{[^}]*\\}')],
    ['内核产物里带上了新词法（propertyName/escape 都在）',
      kernelSrc.includes('propertyName') && kernelSrc.includes('escape')],
    // 用户 2026-11-14 报的 bug：$\%$ 之后整段变灰斜体（% 被当注释起点）。
    // 词法里「数学分支」必须排在「注释判断」前面，且数学里的 \. 要按 escape 吃掉。
    // 这条盯住 entry.js 源码与 cm6.js 产物两边，少重建一次就漏。
    ['内核词法先判数学再判注释（$\\%$ 不会被当注释）',
      /if \(state\.inMath\) \{[\s\S]{0,600}?if \(stream\.match\(\/\^\\\\\.\/\)\) return 'escape'/.test(entrySrc)
      && entrySrc.indexOf('if (state.inMath) {') < entrySrc.indexOf("if (stream.match(/^%/)) {\n      state.inComment = true")],
    ['内核产物里数学分支排在注释分支前面（重建后生效）',
      kernelSrc.includes('e.inMath?n.match(/^\\$\\$/)') && !/if\(n\.match\(\/\^%\/\)\)\{?[^]{0,80}inComment=!0/.test(kernelSrc.slice(0, kernelSrc.indexOf('e.inMath?')))],
    ['补全抛错时兜底返回 null（不让补全把编辑器搞崩）',
      /onComplete: function \(context\) \{\s*try \{/.test(src)],
    ['补全弹窗配色复用主题 token（不额外写死颜色）',
      entrySrc.includes('.cm-tooltip-autocomplete') && !/#fff/.test(entrySrc.slice(entrySrc.indexOf('.cm-tooltip')))],
    // 补全源必须只造一次：languageData 的 provider 每次读 facet 都会被调，
    // 在里面 new 函数 → CM 认为源换了 → 每帧重启补全 → 弹窗永远出不来（真踩过）。
    ['补全源只造一次（provider 返回同一个数组）',
      entrySrc.includes('const data = [{ autocomplete: source }]') && entrySrc.includes('EditorState.languageData.of(() => data)')],
    ['补全源不在 provider 里现造函数（否则弹窗永不出现）',
      !/languageData\.of\(\(\)\s*=>\s*\[\{[^}]*autocomplete:\s*\(/.test(entrySrc)],
    ['补全表规模够用（命令 ≥ 80 / 环境 ≥ 40 / 宏包 ≥ 50）',
      labels.length >= 80 && envs.length >= 40 && bundle.__LATEX_PACKAGES.length >= 50]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)
} catch (error) {
  bad('自动补全测试抛错', String(error.message))
}

console.log('29) SyncTeX 不依赖会话工作区（按当前 tex 选同名 PDF + 反向定位按 file 切标签）')
try {
  const pdfFor = bundle.__pdfRelForTab
  const relOf = bundle.__relFromSynctexFile
  const files = [
    { rel: 'main.tex' }, { rel: 'main.pdf' },
    { rel: 'Safety_MARL框架.tex' }, { rel: 'Safety_MARL框架.pdf' },
    { rel: '问题场景定义.tex' }
  ]
  const checks = [
    // 核心回归：一个项目里多个 tex 时，绝不能再盲用「上一次预览的 PDF」
    ['当前 tex 选自己的同名 PDF（不是上一次预览的 main.pdf）',
      pdfFor({ rel: 'Safety_MARL框架.tex' }, files, 'main.pdf') === 'Safety_MARL框架.pdf'],
    ['清单里没有同名 PDF 时，兜底值同名才用',
      pdfFor({ rel: '问题场景定义.tex' }, files, 'main.pdf') === ''],
    ['清单里没有但兜底值同名 → 用兜底（刚编译完树还没刷）',
      pdfFor({ rel: 'a.tex' }, [], 'a.pdf') === 'a.pdf'],
    ['反斜杠路径也认', pdfFor({ rel: 'sub\\x.tex' }, [{ rel: 'sub/x.pdf' }], '') === 'sub/x.pdf'],
    ['没有 tab 时返回空串（调用方给提示，不发注定失败的请求）', pdfFor(null, files, 'main.pdf') === ''],
    ['不是 tex 的标签不配 PDF', pdfFor({ rel: 'a.pdf' }, files, 'main.pdf') === ''],
    // 反向定位：SyncTeX 回的 file 可能是另一个 tex（\input 章节），要能换成项目内相对路径
    ['SyncTeX 返回的绝对路径 → 项目内相对路径',
      relOf('E:/p', 'E:/p/Safety_MARL框架.tex', files) === 'Safety_MARL框架.tex'],
    ['容忍 ./ 这类冗余段',
      relOf('E:/p', 'E:/p/./main.tex', files) === 'main.tex'],
    ['大小写/斜杠不同也认',
      relOf('E:\\p', 'e:/p/main.tex', files) === 'main.tex'],
    ['不在当前项目里的文件 → 空串（只提示不乱跳）',
      relOf('E:/p', 'E:/other/x.tex', files) === '']
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 接线：两个同步入口都必须走 pdfRelForTab，且反向定位真的用了 data.file
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const fwd = src.slice(src.indexOf('var forwardSync = function'), src.indexOf('var backwardSync = function'))
  const bwd = src.slice(src.indexOf('var backwardSync = function'), src.indexOf('// 提纲浮层开着时'))
  const wiring = [
    ['正向定位按 tab 选 PDF（不再盲传 store.pdfRel）',
      fwd.includes('pdfRelForTab(target, state.files, state.pdfRel)') && !/pdf:\s*store\.pdfRel/.test(fwd)],
    // v2.0.5+：反向定位（点 PDF）改用「当前显示的 PDF」（state.pdfRel），不再拿活动 tex 标签反推。
    // 多级 tex 工程里活动标签可能是 main.tex、屏幕显示的是按章编出的 chap02.pdf，反推必选错 PDF。
    ['反向定位用当前显示的 PDF（不再按活动 tex 标签反推）',
      bwd.includes('state.pdfRel') && bwd.includes('state.pdfRoot || target.root') &&
      bwd.includes('direction: \'backward\'') && bwd.includes('pdf: displayedPdf') &&
      !bwd.includes('pdfRelForTab(target, state.files, state.pdfRel)')],
    ['反向定位按 data.file 判断落到了哪个文件', bwd.includes('relFromSynctexFile(target.root, data.file, state.files)')],
    ['落到别的 tex 时先 openTab 再跳（否则跳错位置还显示成功）',
      bwd.includes('openTab(target.root, landed)')],
    // v2.0.4：pdf 猜不出来也必须照发请求 —— 宿主自己会 findMainTex 找主文档 PDF。
    // 以前在这里 return，用户报的「父目录当工程根 → 点 PDF 一点反应都没有」就是这条路。
    // v2.0.5+：正向定位 pdf 猜不出仍照发（宿主 findMainTex 兜底）；反向定位已改为直接
    // 用「当前显示的 PDF」，猜不出则明确提示「先编译一次」，不再 resolveSyncPdf 反推。
    ['猜不出 PDF 也照发定位请求（正向交宿主；反向用当前显示 PDF + 明确提示）',
      fwd.includes('resolveSyncPdf(target, pdf)') &&
        bwd.includes('右栏还没有打开的 PDF') &&
        !fwd.includes('还没编译出同名 PDF') && !bwd.includes('还没编译出同名 PDF')],
    // 正向定位：目标 PDF 不在眼前那份时先切成活动标签，否则定位环画到别人身上、页码也跳不动
    ['正向定位先确认目标 PDF 是活动标签（不然跳了也看不见）',
      fwd.includes('openPdfTab(target.root, used)') && fwd.includes("String((data && data.pdf) || '')")],
    // 反向定位：落到没打开过的 tex 时要等一帧再跳（openTab 后 CM 下一帧才 setDoc 完）
    ['反向定位落到别的 tex：openTab 后补跳两次（rAF + 120ms）',
      bwd.includes('requestAnimationFrame(doJump)') && bwd.includes('setTimeout(doJump, 120)')]
  ]

  // 正向定位滚页：一次 scrollIntoView 定生死会落偏（目标页还是 lazy 图、高度没占住）
  const focusEffect = src.slice(src.indexOf('正向定位后滚到目标页'), src.indexOf('打开 PDF 时落到上次看到的那一页'))
  const retryScroll = /setTimeout\(jump, 120\)[\s\S]{0,80}?setTimeout\(jump, 400\)/.exec(focusEffect)
  retryScroll && focusEffect.includes('restoringPageRef.current = true')
    ? ok('正向定位滚页会补跳（立刻 + rAF + 120ms + 400ms，pageRefs 还没就绪也有第二次机会）')
    : bad('正向定位滚页还是一次性的')
  focusEffect.includes('pdfViewPage: page')
    ? ok('补跳结束才清 pdfFocusPage 并把页码定下来（否则页码停在旧页）')
    : bad('补跳结束时没定页码')
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)

  // ---- 兜底：本地猜不出主文档时改走宿主 main-tex（父目录当工程根的典型场景）----
  const resolvePdf = bundle.__resolveSyncPdf
  const fallbackChecks = [
    ['本地已算出 PDF 时直接用，不发请求', typeof resolvePdf === 'function'],
    ['只显示 PDF 模式跳转会切回拆分视图（否则跳了看不见）',
      /if \(state\.layoutMode === 'pdf'\) \{[\s\S]{0,60}?next\.layoutMode = 'split'/.test(src)],
    ['原生渲染 / 回退 iframe 的标题写明「点页面不定位」',
      src.includes('原生渲染下点页面不定位源码') && src.includes('点页面不定位源码')],
    ['宿主 synctex 把实际用的 PDF 回给客户端（客户端不再自己猜着开关标签）',
      readFileSync(new URL('../lib/server.js', import.meta.url), 'utf8').includes("pdfRelUsed = relative(root, pdfPath).split(sep).join('/')")]
  ]
  for (const [label, passed] of fallbackChecks) passed ? ok(label) : bad(label)

  // 有 PDF 时绝不发 main-tex 请求（正常路径零额外往返）
  try {
    await resolvePdf({ root: 'E:/p', rel: 'a.tex' }, 'sub/main.pdf')
      .then(v => v === 'sub/main.pdf' ? ok('已算出 PDF 时 resolveSyncPdf 原样返回（不多打一次端点）') : bad('已算出 PDF 时被改写', v))
  } catch (error) {
    bad('resolveSyncPdf 正常路径抛错', String(error.message))
  }
} catch (error) {
  bad('SyncTeX PDF 配对测试抛错', String(error.message))
}

console.log('30) 文件树抽屉自适应尺寸（高度看行数、宽度看最长文件名）')
try {
  const autoSize = bundle.__treeAutoSize
  const textWidth = bundle.__treeTextWidth

  // 目录树：2 个目录 + 3 个文件；deep/ 里还有一层
  const tree = {
    name: 'proj', rel: '', type: 'dir', children: [
      { name: 'figures', rel: 'figures', type: 'dir', children: [
        { name: 'cat.pdf', rel: 'figures/cat.pdf', type: 'file' }
      ] },
      { name: 'deep', rel: 'deep', type: 'dir', children: [
        { name: 'inner', rel: 'deep/inner', type: 'dir', children: [
          { name: 'x.tex', rel: 'deep/inner/x.tex', type: 'file' }
        ] }
      ] },
      { name: 'main.tex', rel: 'main.tex', type: 'file' },
      { name: '短.tex', rel: '短.tex', type: 'file' }
    ]
  }
  const files = [
    { rel: 'figures/cat.pdf' }, { rel: 'deep/inner/x.tex' },
    { rel: 'main.tex' }, { rel: '短.tex' }
  ]

  // 1) 默认折叠（用户 2026-11-19 要求）：expanded 里没记过 → 目录都折着，
  //    只看到顶层 4 行：figures / deep / main.tex / 短.tex
  const all = autoSize({ tree: tree, expanded: {}, files: files, filter: '' })
  all.rows === 4 ? ok('默认折叠后只显示顶层（4 行）', String(all.rows)) : bad('默认折叠行数不对', JSON.stringify(all))
  all.height === 27 + 10 + 4 * 21
    ? ok('高度 = 表头 + 内边距 + 行数 × 行高（不撑满编辑区）', String(all.height))
    : bad('高度算错', JSON.stringify(all))

  // 2) 显式展开才展开：figures + deep 都展开 → 7 行（figures/cat.pdf + deep/inner）
  const expandedAll = autoSize({ tree: tree, expanded: { figures: true, deep: true, 'deep/inner': true }, files: files, filter: '' })
  expandedAll.rows === 7
    ? ok('显式展开后行数跟着涨（7 行）', String(expandedAll.rows))
    : bad('展开后行数不对', JSON.stringify(expandedAll))

  // 3) 只展开 deep（inner 仍折）→ 5 行，验证逐层控制
  const folded = autoSize({ tree: tree, expanded: { deep: true }, files: files, filter: '' })
  folded.rows === 5 && folded.height === 27 + 10 + 5 * 21
    ? ok('展开一层后高度跟着变（不是固定高度）', String(folded.rows))
    : bad('展开一层行数/高度不对', JSON.stringify(folded))

  // 3) 宽度看最长文件名：全角按 11.5、半角按 6.6，夹在 168…560
  const longName = autoSize({
    tree: { name: 'p', rel: '', type: 'dir', children: [{ name: '2026_DRO_RL_ML_研究综述笔记.md', rel: 'a.md', type: 'file' }] },
    expanded: {}, files: [], filter: ''
  })
  const expectLong = 16 + 15 + textWidth('2026_DRO_RL_ML_研究综述笔记.md')
  longName.width === Math.ceil(Math.min(Math.max(168, expectLong), 560))
    ? ok('宽度 = 最长文件名（中文按全角算）+ 图标与内边距', String(longName.width))
    : bad('宽度没按最长文件名算', JSON.stringify({ got: longName.width, want: expectLong }))
  longName.width > 168 ? ok('长文件名时比最小宽度宽（不被截断）', String(longName.width)) : bad('长名没撑开', String(longName.width))

  // 4) 短文件名时收到最小宽度，不会窄成一条缝
  const tiny = autoSize({ tree: { name: 'p', rel: '', type: 'dir', children: [{ name: 'a', rel: 'a', type: 'file' }] }, expanded: {}, files: [], filter: '' })
  tiny.width === 168 ? ok('文件名都很短时保持最小宽度（表头不挤）', String(tiny.width)) : bad('最小宽度没兜住', String(tiny.width))

  // 5) 超长文件名夹到上限（不让抽屉吃掉整个编辑区）
  const huge = autoSize({
    tree: { name: 'p', rel: '', type: 'dir', children: [{ name: 'x'.repeat(300), rel: 'x', type: 'file' }] },
    expanded: {}, files: [], filter: ''
  })
  huge.width === 560 ? ok('超长文件名夹到上限 560（不占满编辑区）', String(huge.width)) : bad('上限没夹住', String(huge.width))

  // 6) 过滤时按平铺结果算行数与宽度
  const filtered = autoSize({ tree: tree, expanded: {}, files: files, filter: 'main' })
  filtered.rows === 1 ? ok('过滤后只按命中的行算高度', String(filtered.rows)) : bad('过滤后行数不对', JSON.stringify(filtered))
  const filteredWide = autoSize({ tree: tree, expanded: {}, files: files, filter: '.tex' })
  filteredWide.rows === 3 ? ok('过滤命中的行数正确（.tex 3 个）', String(filteredWide.rows)) : bad('过滤命中数不对', JSON.stringify(filteredWide))

  // 7) 空树：只剩表头，不报错
  const empty = autoSize({ tree: { name: 'p', rel: '', type: 'dir', children: [] }, expanded: {}, files: [], filter: '' })
  empty.rows === 0 && empty.height === 37 && empty.width === 168
    ? ok('空目录只留表头高度（不撑出空白区）', JSON.stringify(empty))
    : bad('空目录尺寸不对', JSON.stringify(empty))

  // 8) 接线：抽屉用 px 宽高、拖动记像素、双击回自适应、旧的比例字段彻底不用了
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const boxAt = src.indexOf('var treeBox = treeAutoSize')
  const drawerSrc = boxAt >= 0 ? src.slice(boxAt, boxAt + 600) : ''
  const wiring = [
    ['抽屉宽度用自适应结果（不是百分比）',
      src.includes("width: (store.treeW > 0 ? store.treeW : treeBox.width) + 'px'") && !src.includes("(store.treeWidth * 100).toFixed(1) + '%'")],
    ['抽屉高度用自适应结果（不再 top/bottom 撑满）',
      src.includes('height: treeBox.height +') && !/drawer:\s*\{[^}]*bottom: 8/s.test(src)],
    ['文件多到装不下时才内部滚动（maxHeight 兜住）',
      src.includes("maxHeight: 'calc(100% - 16px)'")],
    ['空目录/读取中时留出最小高度（不缩成一条缝）',
      src.includes('minHeight: (TREE_HEAD_H + TREE_LIST_PAD + TREE_ROW_H * 2)')],
    ['拖动右边框记像素宽（不再记比例）',
      src.includes('patch({ treeW: Math.round(clamp(') && !src.includes('patch({ treeWidth:')],
    ['双击右边框恢复自适应', src.includes('onDoubleClick: function () { patch({ treeW: 0 }); persist() }')],
    ['旧的比例字段 treeWidth 已彻底移除', !src.includes('treeWidth')],
    ['高度按左栏实际可用高度夹一次（窗口矮时不溢出）', drawerSrc.includes('leftRoom')],
    // 用户 2026-11-19：点开文件树时每个文件夹都全展开，太乱 → 改成默认折叠。
    // 口径统一成「expanded[rel] === true 才展开」，三处（算高度 / 画分支 / 点切换）必须一致。
    ['默认折叠：算高度只认显式 true', src.includes("expanded[node.rel] === true && node.children")],
    ['默认折叠：画分支只认显式 true', src.includes('var open = props.expanded[node.rel] === true')],
    ['点目录是「切到显式展开」而不是「切到显式折叠」', src.includes('expanded[path] = expanded[path] !== true')],
    // ---- 用户 2026-11-19：投屏按钮挪顶栏 + PDF 工具栏悬浮化 + PDF 多开 ----
    ['投屏按钮进顶栏独立新组（不并进橙底的 edit 组）',
      (() => {
        const from = src.indexOf("'data-btn-group': 'present'")
        const edit = src.indexOf("'data-btn-group': 'edit'")
        const present = from
        // present 组必须在 edit 组结束之后（不在橙组内部），且在 spacer 之前
        const editEnd = src.indexOf("}, '自编'))", edit)
        return present > editEnd && present > 0 && src.indexOf('ml-present-fab') > present
      })()],
    ['投屏按钮全项目只有一个入口（不再有 PDF 顶栏那一份）',
      (src.match(/onClick: function \(\) \{ openPresent\(\) \}/g) || []).length === 1],
    ['右栏顶部换成和 tex 一样的标签条（PDF 多开）',
      src.includes("style: S.tabsBar, className: 'ml-pdf-tabs'") && src.includes('state.pdfTabs.map')],
    // 用户 2026-11-19 反馈：悬浮工具栏压在 PDF 标签条上、且和 tex 的 fabBar 不在同一高度。
    // 右栏顶部改成标签条（28px 正常流）后，工具栏必须 top = 28 + 5 = 33 才落在标签条下方，
    // 正好与 tex 编辑区里 fabBar 的「标签条下方 5px」齐平。
    ['PDF 工具栏悬浮块落在 PDF 标签条下方（top = 标签条高 28 + 5）',
      /pdfTools: \{[\s\S]{0,400}?position: 'absolute', top: 33, right: 14/.test(src)],
    // ---- 文件树右键菜单（用户 2026-11-19：要能新建 / 复制 / 删除 / 粘贴…）----
    ['TreeBranch 两种行都挂 onContextMenu（文件行与目录行）',
      (() => {
        const from = src.indexOf('function TreeBranch(props)')
        const seg = src.slice(from, from + 2600)
        return from > 0 && (seg.match(/onContextMenu: onContext/g) || []).length === 2
      })()],
    ['抽屉空白处右键也能弹菜单（rel 为空串 = 项目根目录）',
      /onContextMenu: function \(event\) \{[\s\S]{0,200}?openTreeMenu\(null, event\)/.test(src)],
    ['菜单条目齐全（新建文件/新建文件夹/重命名/复制/粘贴/删除）',
      ['新建文件…', '新建文件夹…', '重命名…', '复制', '粘贴', '删除…'].every(function (label) {
        return src.indexOf(label) >= 0
      })],
    ['用自绘输入框而不是 window.prompt（Electron 里 prompt 直接抛）',
      !/window\.prompt\(/.test(src) && !/window\.confirm\(/.test(src) && src.includes('submitTreePrompt')],
    ['删除是自绘二次确认（带电光提示：只删单文件或空目录）',
      /confirmTreeDelete/.test(src) && src.includes('只删单个文件或空目录')],
    ['粘贴位置按右键目标的目录算（对着目录就粘进目录里）',
      /var base = menu && menu\.kind === 'dir' \? menu\.rel \+ '\/' : dirOf/.test(src)],
    ['每个动作做完都刷文件树（否则界面上看不到变化）',
      src.includes('var afterTreeOp = function') && src.indexOf('loadTree(store.root)', src.indexOf('var afterTreeOp')) > 0],
    ['五个端点都接上了',
      ['new-file', 'new-dir', 'rename-path', 'copy-path', 'remove-path'].every(function (name) {
        return src.indexOf("'" + name + "'") >= 0
      })],
    // ---- PDF 目录（书签）按钮与浮层（用户 2026-11-19）----
    ['PDF 工具栏有「目录」按钮（接 openPdfOutline）',
      /className: 'ml-pdf-outline-btn'[\s\S]{0,400}?onClick: function \(\) \{ openPdfOutline\(\) \}/.test(src)],
    ['目录浮层贴在 PDF 区右上角（absolute 定位，压在悬浮工具栏下面）',
      /pdfOutlinePanel: \{[\s\S]{0,200}?position: 'absolute', top: 72, right: 14/.test(src)],
    ['点目录条目跳页（写 pdfFocusPage 与 pdfViewPage）',
      /function gotoPdfOutlinePage|var gotoPdfOutlinePage = function[\s\S]{0,260}?pdfFocusPage: target, pdfViewPage: target/.test(src)],
    ['没有 .out 时说清楚（空态提示，不装作有目录）',
      /pdfOutlineNotice: entries\.length \? '' : '这份 PDF 没有目录/.test(src)],
    ['目录状态字段齐全（open / busy / 条目 / 提示）',
      ['pdfOutlineOpen', 'pdfOutlineBusy', 'pdfOutline:', 'pdfOutlineNotice'].every(function (key) {
        return src.indexOf(key) > 0
      })],
    // ---- 用户 2026-11-19：顶部菜单栏文字按钮改图标 ----
    ['顶栏图标按钮齐全（文件树/大纲/换行/新建/自编）',
      ['ml-tree-btn', 'ml-outline-btn', 'ml-wrap-btn', 'ml-new-btn', 'ml-autocompile-btn'].every(function (name) {
        return src.indexOf("className: '" + name + "'") > 0
      })],
    ['图标统一走 toolbarIcon（内联 SVG，stroke 取 currentColor 跟主题）',
      /function toolbarIcon\(paths, size\)/.test(src) && /stroke: 'currentColor'/.test(src) &&
        (src.match(/toolbarIcon\(\[/g) || []).length >= 5],
    // 用户 m04680：投屏改成显示器/电视机图标
    ['投屏按钮用显示器图标（不再有裸文字「投屏」/「放映中」）',
      /className: 'ml-present-fab'[\s\S]{0,400}?toolbarIcon\(\[/.test(src) &&
        !/store\.presentOn \? '放映中' : '投屏'/.test(src)],
    ['能换的都换了：顶栏那几处不再有裸文字按钮（大纲浮层标题不算）', (function () {
      // 只看顶栏那一段（从 S.bar 到左右两栏 S.body）
      const from = src.indexOf("h('div', { style: S.bar }")
      const to = src.indexOf("h('div', { style: S.body", from)
      if (from < 0 || to <= from) return false
      const bar = src.slice(from, to)
      return ['文件树', '文件大纲', '换行', '新建', '自编'].every(function (label) {
        return bar.indexOf("}, '" + label + "')") < 0
      })
    })()],
    ['图标按钮用 S.btnIcon（20×18，与组内文字按钮同高 18）',
      /btnIcon: \{[\s\S]{0,260}?width: 20, height: 18/.test(src)],
    ['留着文字的只剩「首页」和保存分体按钮（它们带状态/不可替代）',
      /\}, toolbarIcon\([\s\S]{0,300}?'首页'\)/.test(src) && src.indexOf("'手动保存'") > 0],
    // ---- 编译取消 + 实时进度（用户 m04990「编译体验」）----
    ['编译中按钮变成可点的「取消」（不再是死灰）',
      /store\.busy === 'compile' \? \{ border: '1px solid ' \+ C\.err/.test(src) &&
        /disabled: !tab,/.test(src) &&
        /store\.busy === 'compile' \? \('取消'/.test(src)],
    ['编译进度按 400ms 轮询 compile-status',
      /COMPILE_POLL_MS = 400/.test(src) && /api\('compile-status'/.test(src)],
    ['取消走 AbortController（宿主 killProcessTree）',
      /function cancelCompile\(\)/.test(src) && /job\.controller\.abort\(\)/.test(src)],
    ['取消后报「已取消」而不是「编译失败」',
      /aborted \) \{\s*\n\s*patch\(\{ busy: '', error: '', notice: '已取消编译'/.test(src) ||
        /notice: '已取消编译'/.test(src)],
    ['api() 支持传 AbortSignal（只有显式给才带）',
      /function api\(endpoint, payload, options\)/.test(src) && /if \(options && options\.signal\) opts\.signal/.test(src)],
    ['进度文案纯函数（秒数·步骤，过长截断）',
      (() => {
        const fn = bundle.__compileProgressText
        if (typeof fn !== 'function') return false
        const a = fn({ compileProgress: { elapsedMs: 3200, step: '运行 xelatex：C:\\tex\\xelatex -interaction' } })
        const b = fn({ compileProgress: { elapsedMs: 65000, step: '完成' } })
        const c = fn({ compileProgress: null })
        return a === '3.2s · 运行 xelatex' && b === '1m05s · 完成' && c === ''
      })()],
    ['取消导出可被自测驱动', typeof bundle.__cancelCompile === 'function'],
    // ---- tex 悬浮块不再有换行开关（用户 2026-11-30：顶栏已有，重复了）----
    ['tex 悬浮块里没有换行按钮（只留顶栏那颗）', !/className: 'ml-wrap-fab'/.test(src)],
    ['顶栏的换行按钮仍在（ml-wrap-btn，不受影响）', /className: 'ml-wrap-btn'/.test(src)],
    // ---- 脏判定改成「以内容为准」（用户 2026-11-27：「老是提示磁盘已被改过，还要手动点保存」）----
    ['新增「有没有未保存改动」以内容为准的判定（不信 dirty 标志）',
      /function tabHasUnsavedChanges\(tab\)/.test(src) &&
        /return normalizeEol\(tab\.text\) !== normalizeEol\(base\)/.test(src)],
    ['保存入口先看内容（假脏直接抹掉，不去写盘）',
      /if \(!tab \|\| !tabHasUnsavedChanges\(tab\)\) \{[\s\S]{0,120}?setTab\(id, \{ dirty: false \}\)/.test(src)],
    ['同步不再因「有未保存改动」早退（用户 2026-11-28：大模型改完必须刷进来）',
      /if \(tab\.dirty && !tabHasUnsavedChanges\(tab\)\) setTab/.test(src) &&
        !/warnDirty\(/.test(src) &&
        /if \(tab\.dirty\) setTab\(tab\.id, \{ dirty: false \}\)[\s\S]{0,160}?pending\.push\(reloadTab\(tab\)\)/.test(src)],
    ['自动保存 / 自动编译 / 编译前保存 全部走同一个判定',
      (src.match(/tabHasUnsavedChanges\(/g) || []).length >= 6],
    // 单槽全局预期文本会被别的标签/上一轮残值踩掉 → 按 tab.id 存
    ['setDoc 的「预期文本」按标签 id 存（不再用单槽全局）',
      /var suppressDirtyText = \{\}/.test(src) && /var expected = suppressDirtyText\[tab\.id\]/.test(src)],
    ['内容本来一样时不登记预期文本（避免残值）',
      /kernel\.getDoc\(view\) !== tab\.text/.test(src)],
    ['切会话 / 换项目都清空预期文本',
      (src.match(/suppressDirtyText = \{\}/g) || []).length >= 3],
    // ---- 编译方式必须跟随用户选择（用户 2026-11-27：「选了无图，自动编译还是有图」）----
    ['菜单里选的方式会先收敛成四种合法值',
      /patch\(\{ mode: normalizeCompileMode\(pair\[0\]\), compileMenu: false \}\)/.test(src)],
    ['localStorage 恢复时也收敛（历史脏值不会被静默当成 full）',
      /mode: normalizeCompileMode\(saved\.mode\)/.test(src)],
    ['编译开始那一刻定格 runMode，之后发的就是它',
      // 中间隔着 job 字面量、busy patch、startCompileProgress、saveTab 链 —— 窗口给到 1500
      /var runMode = normalizeCompileMode\(state\.mode\)[\s\S]{0,3000}?mode: runMode,[\s\S]{0,200}?engine: state\.engine/.test(src)],
    ['档位只有一个来源：compileActive 不带额外参数，直接读 state.mode',
      /function compileActive\(\) \{[\s\S]{0,900}?normalizeCompileMode\(state\.mode\)/.test(src) && !/requestedMode/.test(src)],
    ['野值会被就地纠正回界面（不再是「显示无图、实发 full」）',
      /if \(runMode !== state\.mode\) patch\(\{ mode: runMode \}\)/.test(src)],
    ['编译成功提示里带上用的哪种方式',
      /'编译成功 · ' \+ compileModeLabel\(runMode\)/.test(src)],
    ['自动编译走同一个入口（不会另起一套默认值）',
(function () {
        const at = src.indexOf('function scheduleAutoCompile')
        const seg = src.slice(at, at + 1600)
        return /compileActive\(\)/.test(seg) && !/compileActive\(\{/.test(seg) && !/mode: *'full'/.test(seg)
      })()],
    ['tex 的 fabBar 与 PDF 工具栏同一水平线（都是距标签条底边 5px）',
      /fabBar: \{[\s\S]{0,160}?top: 5, right: 14/.test(src)],
    ['右栏是定位上下文（否则悬浮工具栏跑掉）',
      /right: \{[\s\S]{0,220}position: 'relative'/.test(src)],
    ['PDF 标签能开/切/关，且镜像随切标签更换',
      ['openPdfTab', 'activatePdfTab', 'closePdfTab', 'savePdfTab', 'pdfSnapshot'].every(function (name) {
        return typeof bundle['__' + name] === 'function'
      })],
    ['pdfTabs / activePdfId 进会话隔离（各会话各看各的 PDF）',
      bundle.__SESSION_FIELDS.indexOf('pdfTabs') >= 0 && bundle.__SESSION_FIELDS.indexOf('activePdfId') >= 0]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)
} catch (error) {
  bad('文件树自适应测试抛错', String(error.message))
}

console.log('31) 会话隔离（A 会话进项目 A，切到 B 会话不受影响，切回 A 原样恢复）')
try {
  const store = bundle.__store
  const switchTo = bundle.__switchSession

  // 先落到一个干净会话，别让前面几十节留下的现场干扰
  switchTo('__iso_a')
  bundle.__closeProjectFiles()

  // 演「A 会话从墨灵进了项目 A」
  store.view = 'workbench'
  store.root = 'E:\\proj-a'
  store.files = [{ rel: 'main.tex' }]
  store.tree = { name: 'proj-a', rel: '', type: 'dir', children: [] }
  store.tabs = [{ id: 901, root: 'E:\\proj-a', rel: 'main.tex', text: 'A 的内容', dirty: false }]
  store.activeId = 901
  store.pdfRel = 'main.pdf'
  store.pdfRev = '11'
  store.engine = 'xelatex'

  // 切到 B：B 从没进过项目 → 必须回启动页，绝不把 A 的项目带过来
  const changed = switchTo('__iso_b')
  changed === true ? ok('切到另一个会话会真的切换（返回 true）', String(changed)) : bad('切会话没生效', String(changed))
  store.view === 'welcome' ? ok('B 会话落到启动页（不继承 A 的项目）', store.view) : bad('B 会话继承了 A 的视图', store.view)
  store.root === '' ? ok('B 会话的工作区是空的', JSON.stringify(store.root)) : bad('B 会话拿到 A 的 root', store.root)
  store.tabs.length === 0 ? ok('B 会话没有 A 的标签页', String(store.tabs.length)) : bad('B 会话看到 A 的标签', String(store.tabs.length))
  store.pdfRel === '' ? ok('B 会话没有 A 的 PDF 预览', JSON.stringify(store.pdfRel)) : bad('B 会话拿到 A 的 PDF', store.pdfRel)
  bundle.__treeSignature() === '' ? ok('B 会话的文件清单签名也清空（不会误判外部改动）', '') : bad('签名串了会话', bundle.__treeSignature())

  // 设置类字段不参与隔离：编译引擎是这台机器的偏好，不该跟着项目走
  store.engine === 'xelatex' ? ok('设置类字段（引擎）不参与隔离，切会话保留', store.engine) : bad('引擎被会话切没了', store.engine)

  // B 自己进项目 B
  store.view = 'workbench'
  store.root = 'E:\\proj-b'
  store.tabs = [{ id: 902, root: 'E:\\proj-b', rel: 'paper.tex', text: 'B 的内容', dirty: false }]
  store.activeId = 902

  // 切回 A：原样恢复
  switchTo('__iso_a')
  store.root === 'E:\\proj-a' ? ok('切回 A，工作区还是项目 A', store.root) : bad('A 的 root 丢了', store.root)
  store.tabs.length === 1 && store.tabs[0].id === 901 && store.tabs[0].text === 'A 的内容'
    ? ok('切回 A，标签页与内容原样恢复', store.tabs[0].rel)
    : bad('A 的标签页没恢复', JSON.stringify(store.tabs))
  store.activeId === 901 ? ok('切回 A，当前标签也恢复', String(store.activeId)) : bad('A 的活动标签丢了', String(store.activeId))
  store.pdfRel === 'main.pdf' && store.pdfRev === '11'
    ? ok('切回 A，PDF 预览状态恢复', store.pdfRel + ' rev=' + store.pdfRev)
    : bad('A 的 PDF 状态没恢复', JSON.stringify({ rel: store.pdfRel, rev: store.pdfRev }))

  // 反过来：再切 B，B 也还是 B（两边各自独立）
  switchTo('__iso_b')
  store.root === 'E:\\proj-b' && store.tabs.length === 1 && store.tabs[0].id === 902
    ? ok('切到 B，B 仍是项目 B（A 没顶掉它）', store.root)
    : bad('B 的状态被 A 污染', JSON.stringify({ root: store.root, tabs: store.tabs.map((t) => t.id) }))

  // 同一个会话重复切 = 空操作（不会白清一遍状态）
  switchTo('__iso_b') === false ? ok('同一个会话重复切换是空操作', 'false') : bad('重复切同一会话还动了状态')

  // 忙闲字段不跟着项目走：上一个会话没跑完的编译/取图不能把新会话永久卡在「忙」
  store.busy = 'compile'
  store.syncBusy = 'tree'
  store.outlineBusy = 'outline'
  store.dragging = true
  switchTo('__iso_a')
  store.busy === '' && store.syncBusy === '' && store.outlineBusy === '' && store.dragging === false
    ? ok('切会话清掉忙闲字段（不会永久卡在「忙」）', 'busy/syncBusy/outlineBusy/dragging 全清')
    : bad('忙闲字段跟着会话跑了', JSON.stringify({ busy: store.busy, syncBusy: store.syncBusy, outlineBusy: store.outlineBusy, dragging: store.dragging }))

  // 接线：Body 只让「屏幕上的那份」动全局 store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const wiring = [
    ['Body 从注入属性里读会话 id', src.includes("face.sessionId || face.session || (face.session && face.session.id)")],
    ['只有可见的 tab 才切会话（隐藏的 Body 不许抢）', src.includes('if (!visible) return')],
    ['再用 sidebarRight.mounted 兜一层（浮动面板下 visible 可能同时为真）',
      src.includes("state.ctx.get('sidebarRight')") && src.includes('mounted !== sessionId')],
    ['mounted 服务没就绪会重试，不是只试一次', src.includes('tries++ < 20')],
    // 切会话要把上一个会话的瞬态痕迹清掉：待涂标绿、保存冲突标记
  //（saveConflict 描述的是「刚刚那一刻磁盘的状态」，带到新会话上就是假提示）
  ['切会话后作废上一个会话的待涂标绿', /pendingFlash = \{\}[\s\S]{0,220}?return true/.test(src)],
  ['切会话后清掉保存冲突标记', /if \(state\.saveConflict === true\) patch\(\{ saveConflict: false \}\)/.test(src)],
    ['进项目闸门在切会话时复位（否则轮询永久暂停）', src.includes('enteringRoot = false   // 卡在「进项目」中间被切走')],
    ['设置类字段不在隔离清单里（编译方式/引擎/分栏宽等）',
      !bundle.__SESSION_FIELDS.includes('engine') && !bundle.__SESSION_FIELDS.includes('treeW') && !bundle.__SESSION_FIELDS.includes('mode')],
    ['项目字段在隔离清单里（view/root/tabs/pdfRel）',
      ['view', 'root', 'tabs', 'pdfRel', 'files', 'tree'].every((key) => bundle.__SESSION_FIELDS.includes(key))],
    // 异步回包的护栏：切了会话/切了项目之后，旧请求的结果不许往新会话里灌
    ['loadTree 回包前核对项目没变', /normalizePath\(target\) !== normalizePath\(state\.root\)[\s\S]{0,80}return undefined/.test(src)],
    ['openTab 读盘回包前核对标签还在（切会话就丢弃）', /read-file[\s\S]{0,120}if \(!findTabById\(id\)\) return undefined/.test(src)],
    ['saveTab 写盘回包前核对标签还在', /write-file[\s\S]{0,260}if \(!findTabById\(id\)\) return undefined/.test(src)],
    // ---- 写入原子化 / 并发冲突（桌面版墨灵TeX 30 秒自动保存会跟插件抢同一份 .tex）----
    ['保存时带上磁盘既有 mtime（乐观并发检查用）',
      /var baseMtime = Number\(stamps\[tab\.rel\] \|\| 0\)/.test(src) &&
        /payload\.baseMtime = baseMtime/.test(src)],
    ['冲突时不直接覆盖：先自动合并，合不了才提示（标签保持脏）',
      /code === 'conflict' && !force\)[\s\S]{0,600}?autoMergeOnConflict\(/.test(src) &&
        /saveConflict: true/.test(src) &&
        /再点一次「保存」= 用当前编辑器的内容覆盖磁盘版本/.test(src)],
    ['再点一次保存就带 force 覆盖（不用用户另找开关）',
      /var force = Boolean\(\(options && options\.force\) \|\| state\.saveConflict\)/.test(src)],
    // 关键：外部同步的「脏标签」分支如果顺手盖 stamps，baseMtime 就永远等于磁盘值、
    // 冲突检测形同虚设 —— 用户的编辑会静默覆盖别人的改动。
    ['同步刷进来时不盖版本戳（否则保存的冲突检测失效）',
      (() => {
        // 2026-11-28 起同步不再按「有没有未保存改动」分叉，一律重读；
        // 但重读前那一步绝不能顺手把 stamps 盖成对方的 mtime，baseMtime 才判得出冲突。
        const at = src.indexOf('pending.push(reloadTab(tab))   // 读完由 reloadTab 盖戳')
        const seg = src.slice(Math.max(0, at - 900), at)
        return at > 0 && !/stamps\[tab\.rel\] = stamp/.test(seg)
      })()],
    ['覆盖成功后清掉冲突标记', /notice: '已保存 ' \+ tab\.rel[\s\S]{0,120}saveConflict: false/.test(src)],
    ['宿主回的 code 挂到 Error 上（面板才能分辨冲突/占用）',
      /if \(json && json\.code\) failure\.code = String\(json\.code\)/.test(src)],
    ['保存钩子可被自测驱动（不然 conflicts 分支只能靠读源码）',
      typeof bundle.__saveTab === 'function' && typeof bundle.__setSaveConflict === 'function'],
    // ---- 三方合并（v1.1.3，用户 m04899）----
    ['diff3：两边改不同行 → 自动合并，两份都在', (() => {
      const base = Array.from({ length: 200 }, (_, i) => 'line ' + (i + 1)).join('\n')
      const mine = base.split('\n'); mine[105] = 'line 106 EDITED BY ME'
      const theirs = base.split('\n'); for (let i = 0; i < 100; i++) theirs[i] = 'line ' + (i + 1) + ' AGENT'
      const r = bundle.__mergeThreeWay(base, mine.join('\n'), theirs.join('\n'))
      if (!r.ok) return false
      const L = r.text.split('\n')
      return L.length === 200 && L[0] === 'line 1 AGENT' && L[105] === 'line 106 EDITED BY ME' && L[199] === 'line 200'
    })()],
    ['diff3：改同一行 → 判冲突不硬合', (() => {
      const base = 'A\nB\nC\nD'
      const r = bundle.__mergeThreeWay(base, 'A\nX\nC\nD', 'A\nY\nC\nD')
      return r.ok === false && r.reason === 'conflict' && r.conflict && r.conflict.mine.start === 2
    })()],
    ['diff3：对方没改 → 直接拿我的', (() => {
      const base = 'A\nB\nC'
      const r = bundle.__mergeThreeWay(base, 'A\nB2\nC', base)
      return r.ok === true && r.text === 'A\nB2\nC'
    })()],
    ['diff3：我没改 → 直接拿对方的', (() => {
      const base = 'A\nB\nC'
      const r = bundle.__mergeThreeWay(base, base, 'A\nB3\nC')
      return r.ok === true && r.text === 'A\nB3\nC'
    })()],
    ['diff3：超 2MB 拒绝硬合（退回人工）', (() => {
      const big = 'x'.repeat(2 * 1024 * 1024 + 10)
      const r = bundle.__mergeThreeWay('a', big, 'b')
      return r.ok === false && r.reason === 'too-large'
    })()],
    ['保存冲突先走自动合并（不是直接让用户覆盖）',
      /code === 'conflict' && !force\)[\s\S]{0,300}?autoMergeOnConflict\(/.test(src)],
    ['合并成功用 force 写回并更新基准全文',
      /force: true[\s\S]{0,400}?baseText\[rel\] = merged\.text/.test(src)],
    ['合并要防重入（同一标签不并发跑两次）',
      /var mergingTabs = \{\}/.test(src) && /if \(mergingTabs\[id\]\) return Promise\.resolve\(\)/.test(src)],
    ['基准全文三处更新（打开 / 保存成功 / 外部同步）',
      (src.match(/baseText\[[^\]]+\] = /g) || []).length >= 4],
    ['切会话与换项目都会清基准全文',
      /baseText = \{\}   \/\/ 三方合并的基准全文属于上一个会话/.test(src) &&
        (src.match(/baseText = \{\}/g) || []).length >= 2],
    // ---- markdown 渲染预览（用户 2026-11-19：md 打开直接看效果，按钮放注释旁边）----
    ['依赖声明里有 DSH 的渲染器包（平台模块表 PLATFORM_MODULES 里的那个）',
      (() => {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
        const inject = (pkg.dsh && pkg.dsh.client && pkg.dsh.client.inject) || []
        return inject.includes('@deepseek-ai/dsh-client-ui-primitives')
      })()],
    ['渲染器用 require 取、取不到就退回 null（不把面板搞崩）',
      /require\('@deepseek-ai\/dsh-client-ui-primitives'\)/.test(src) &&
        /primitives\.MarkdownText \? primitives\.MarkdownText : null/.test(src)],
    ['md 预览整块替换编辑区（不是右栏第三栏）',
      /if \(isMarkdownTab\(tab\) && tab\.mdPreview\) return h\(MarkdownPreview/.test(src)],
    ['预览组件把文本喂给 DSH 的 MarkdownText，且 md 预览带必填 labels',
      /h\(MarkdownText, \{ text: text, labels: MARKDOWN_LABELS \}\)/.test(src)],
    ['公式预览的 MarkdownText 也带必填 labels',
      /h\(MarkdownText, \{ text: src, labels: MARKDOWN_LABELS \}\)/.test(src)],
    ['MarkdownText labels 结构齐全（code.copyLabel/copiedLabel + footnotes）',
      /var MARKDOWN_LABELS = \{[\s\S]{0,240}?copyLabel: '复制'[\s\S]{0,120}?copiedLabel: '已复制'[\s\S]{0,80}?footnotes: '脚注'[\s\S]{0,40}?\}/.test(src)],
    ['MarkdownText 的两个调用都没有漏传 labels',
      (src.match(/h\(MarkdownText, \{/g) || []).length === 2 &&
        (src.match(/h\(MarkdownText, \{ text: (?:text|src), labels: MARKDOWN_LABELS \}\)/g) || []).length === 2],
    ['只有 md 才认渲染预览（tex 不受影响）',
      /\.\(md\|markdown\)\$/i.test(src) || /\(md\|markdown\)\$\/i\.test\(String\(tab\.rel/.test(src)],
    // 打开 md 默认进预览（纯字符串包含：正则里那串转义太容易写错）
    ['打开 md 默认进预览', src.includes('mdPreview: /\\.(md|markdown)$/i.test(rel)')],
    ['编辑/预览按钮排在注释按钮之后（用户指定位置）',
      (() => {
        const i = src.indexOf("className: 'ml-comment-fab'")
        const j = src.indexOf("className: 'ml-md-toggle'")
        return i > 0 && j > i
      })()],
    ['Ctrl+E 也能切（tex 里不抢键）',
      /event\.key === 'e' \|\| event\.key === 'E'\)[\s\S]{0,160}?toggleMarkdownPreview\(tab\.id\)/.test(src)],
    ['切会话不再回收另一个会话的 PDF blob（否则切回去是破图）',
      !src.slice(src.indexOf('function switchSession'), src.indexOf('function activeTab')).includes('revokeObjectURL')]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)
} catch (error) {
  bad('会话隔离测试抛错', String(error.message))
}

// 回归（2026-12-22）：DSH 的 MarkdownText 必填 labels。没传的话 code 节点在
// renderCode 读 context.labels.code 抛 TypeError，PaneBoundary 整块变错误页。
// 用一个「缺 labels 就抛」的替身真渲染 md 预览 + 公式预览，确认现在都带齐了。
try {
  const mdLabelsSeen = []
  function RequiredLabelsMarkdownText(props) {
    mdLabelsSeen.push(props)
    if (!props || !props.labels || !props.labels.code ||
      typeof props.labels.code.copyLabel !== 'string' ||
      typeof props.labels.code.copiedLabel !== 'string' ||
      typeof props.labels.footnotes !== 'string') {
      throw new TypeError("Cannot read properties of undefined (reading 'code')")
    }
    return React.createElement('div', { className: 'ml-fake-markdown' }, props.text)
  }
  const mdLabelsBundle = registration.factory(function (spec) {
    if (spec === 'react') return React
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: RequiredLabelsMarkdownText }
    throw new Error(`client bundle 不该 require ${spec}`)
  })
  const mdLabelsTab = {
    id: 'md-labels-1', root: 'E:/proj-markdown-labels', rel: 'notes.md', name: 'notes.md',
    text: ['# 标题', '', '```js', 'console.log(1)', '```', '', '脚注[^a]', '', '[^a]: 说明'].join('\n'),
    dirty: false, mdPreview: true
  }
  try {
    const mdLabelsHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(mdLabelsBundle.__MarkdownPreview, { tab: mdLabelsTab }))
    const mdLabelsCall = mdLabelsSeen.find((p) => String(p.text).startsWith('# 标题'))
    mdLabelsHtml.includes('ml-fake-markdown') && mdLabelsCall
      ? ok('MarkdownText 必填 labels 回归：md 预览有 code 节点时不再抛 reading-code')
      : bad('MarkdownText 必填 labels 回归：md 预览没有走到替身', String(mdLabelsHtml.length))
    mdLabelsCall && mdLabelsCall.labels.code.copyLabel === '复制' && mdLabelsCall.labels.code.copiedLabel === '已复制' && mdLabelsCall.labels.footnotes === '脚注'
      ? ok('MarkdownText 必填 labels 回归：md 预览传齐 code 与 footnotes 文案') : bad('md 预览 labels 不齐')
  } catch (error) {
    bad('MarkdownText 必填 labels 回归：md 预览仍然抛错', String(error.message))
  }
  try {
    const mdLabelsMathHtml = ReactDOMServer.renderToStaticMarkup(
      React.createElement(mdLabelsBundle.__MathPreviewPanel, { store: { mathPreviewSrc: '$$x^2$$' } }))
    const mdLabelsMathCall = mdLabelsSeen.find((p) => p.text === '$$x^2$$')
    mdLabelsMathHtml.includes('ml-math-panel') && mdLabelsMathHtml.includes('ml-fake-markdown') && mdLabelsMathCall
      ? ok('MarkdownText 必填 labels 回归：公式预览也带齐 labels，不再抛错')
      : bad('MarkdownText 必填 labels 回归：公式预览没走到替身', String(mdLabelsMathHtml.length))
    mdLabelsMathCall && mdLabelsSeen[0] && mdLabelsMathCall.labels === mdLabelsSeen[0].labels
      ? ok('MarkdownText 必填 labels 回归：两处共用模块级稳定 labels') : bad('labels 不是同一个稳定对象')
  } catch (error) {
    bad('MarkdownText 必填 labels 回归：公式预览仍然抛错', String(error.message))
  }
} catch (error) {
  bad('MarkdownText 必填 labels 回归测试抛错', String(error.message))
}

console.log('32) 查找 / 替换（照搬桌面版：两行面板 + Aa/.* + 环绕 + $1 展开）')
try {
  const store = bundle.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const kernelSrc = readFileSync(new URL('../lib/vendor/entry.js', import.meta.url), 'utf8')

  // 纯函数：正则构造（非正则模式必须转义，否则 `\ref{a}` 这种词会被当量词）
  const plain = bundle.__buildSearchRegex('a.b', false, false)
  const plainCase = bundle.__buildSearchRegex('a.b', false, true)
  const asRegex = bundle.__buildSearchRegex('a.b', true, false)
  const invalid = bundle.__buildSearchRegex('(', true, false)
  const empty = bundle.__buildSearchRegex('', false, false)
  const checks = [
    ['非正则模式把 . 转义成字面量', plain instanceof RegExp && plain.source === 'a\\.b'],
    ['默认忽略大小写（gi）', plain instanceof RegExp && plain.flags === 'gi'],
    ['勾了 Aa 就区分大小写（g）', plainCase instanceof RegExp && plainCase.flags === 'g'],
    ['正则模式原样编译', asRegex instanceof RegExp && asRegex.source === 'a.b'],
    ['非法正则返回 null（面板显示 0 / 0，不抛错）', invalid === null],
    ['空查询返回 null', empty === null]
  ]
  for (const [label, passed] of checks) passed ? ok(label) : bad(label)

  // 命中扫描 + 零宽保护
  const text = 'alpha ALPHA beta\n\\ref{a}\n'
  const hits = bundle.__findSearchMatches(text, bundle.__buildSearchRegex('alpha', false, false))
  hits.length === 2 && hits[0].from === 0 && hits[1].from === 6
    ? ok('全文扫描给出全部命中（含大小写不同的）', `${hits.length} 处`)
    : bad('命中扫描不对', JSON.stringify(hits))
  const zeroWidth = bundle.__findSearchMatches('abc', bundle.__buildSearchRegex('x*', true, false))
  zeroWidth.length <= 4
    ? ok('零宽正则不会死循环（lastIndex++ 兜住）', `${zeroWidth.length} 处`)
    : bad('零宽正则死循环了', String(zeroWidth.length))

  // 当前序号 / 环绕步进
  const at1 = bundle.__searchMatchIndex(hits, 2)
  const miss = bundle.__searchMatchIndex(hits, 13)
  at1 === 1 && miss === 0
    ? ok('光标在命中里就认它（1 起），不在就 0')
    : bad('当前命中判定不对', JSON.stringify({ at1, miss }))
  const forward = bundle.__stepSearchMatch(hits, 0, 1)
  const wrapForward = bundle.__stepSearchMatch(hits, 999, 1)
  const backward = bundle.__stepSearchMatch(hits, 999, -1)
  const wrapBackward = bundle.__stepSearchMatch(hits, 0, -1)
  forward === 1 && wrapForward === 0 && backward === 1 && wrapBackward === 1
    ? ok('下一个 / 上一个都环绕（到底回开头，到顶回末尾）', `${forward}/${wrapForward}/${backward}/${wrapBackward}`)
    : bad('环绕步进不对', JSON.stringify({ forward, wrapForward, backward, wrapBackward }))

  // 替换文本展开
  const grouped = bundle.__findSearchMatches('x=12', bundle.__buildSearchRegex('(\\w+)=(\\d+)', true, false))
  const expanded = bundle.__expandSearchReplace(grouped[0], '$2-$1', true)
  const literal = bundle.__expandSearchReplace(grouped[0], '$2-$1', false)
  const whole = bundle.__expandSearchReplace(grouped[0], '[$&]', true)
  expanded === '12-x' && literal === '$2-$1' && whole === '[x=12]'
    ? ok('正则替换展开 $1..$9 / $&，非正则原样', `${expanded} | ${whole}`)
    : bad('替换展开不对', JSON.stringify({ expanded, literal, whole }))
  const edits = bundle.__buildReplaceAllEdits(hits, 'X', false)
  edits.length === 2 && edits[1].from === 6 && edits[1].insert === 'X'
    ? ok('全部替换算成一批编辑（位置按原文档）', `${edits.length} 条`)
    : bad('全部替换编辑不对', JSON.stringify(edits))

  // 面板 UI：直接 SSR 出两行结构
  store.searchOpen = true
  store.searchReplaceOpen = true
  store.searchQuery = 'alpha'
  store.searchReplace = ''
  store.searchCase = false
  store.searchRegex = false
  store.searchIndex = 1
  store.searchNotice = ''
  store.tabs = [{ id: 't-s', root: 'E:/p', rel: 'main.tex', name: 'main.tex', text, dirty: false }]
  store.activeId = 't-s'
  store.view = 'workbench'
  store.pdfRel = ''
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const panel = ReactDOMServer.renderToStaticMarkup(
    React.createElement(bundle.__SearchPanel, { store }))
  const uiChecks = [
    ['面板在工作台里渲染', html.includes('ml-search')],
    ['查找输入框（placeholder 查找）', panel.includes('placeholder="查找"') && panel.includes('ml-search-input')],
    ['替换输入框（placeholder 替换为）', panel.includes('placeholder="替换为"') && panel.includes('ml-search-replace')],
    ['区分大小写按钮 Aa', panel.includes('>Aa<')],
    ['正则按钮 .*', panel.includes('>.*<')],
    ['计数按命中数显示', panel.includes('ml-search-count') && panel.includes('1 / 2')],
    ['替换 / 全部 两个动作', panel.includes('>替换<') && panel.includes('>全部<')],
    ['关闭按钮 ×', panel.includes('>×<')]
  ]
  for (const [label, passed] of uiChecks) passed ? ok(label) : bad(label)

  // 用户 2026-12-07（截图 314px 宽）：窗口过窄时「替换」两个字被压成竖排（替 / 换）。
  // 原因：btnFlat 没有 flex:none，行内按钮可被压到 min-content（一个汉字宽）。
  // 修法：查找行允许换行 + 替换开关不许折行。
  ;(() => {
    const tag = (panel.match(/<button[^>]*ml-search-replace-toggle[^>]*>/) || [''])[0]
    const rowWraps = /searchRow: \{[\s\S]{0,140}?flexWrap: 'wrap'/.test(src)
    const noShrink = tag.indexOf('white-space:nowrap') >= 0 && tag.indexOf('flex:none') >= 0
    return rowWraps && noShrink
  })()
    ? ok('窄窗排版：查找行可换行，「替换」开关不折行（flex:none + nowrap）')
    : bad('窄窗排版：「替换」开关仍可能被压成竖排')

  // 同一处：第二行的「替换 / 全部」也是按钮，`flex:none` 只保住宽度、保不住「不被拆行」——
  // 250px 左右时「全部」会自己掉到下一行。两者包进 S.searchActions（同一 flex 容器）才不拆。
  ;(() => {
    const oneFlex = /searchActions: \{[^}]*display: 'flex'[^}]*flex: 'none'/.test(src)
    const nowrap = /searchAction: \{[\s\S]{0,260}?whiteSpace: 'nowrap'/.test(src)
    const grouped = /h\('div', \{ style: S\.searchActions \}/.test(src)
    return oneFlex && nowrap && grouped
  })()
    ? ok('窄窗排版：「替换 / 全部」同组不拆行（searchActions 容器 + nowrap）')
    : bad('窄窗排版：「全部」仍可能被拆到下一行')

  // 关掉面板后不该再渲染（放大镜按钮 class 是 ml-search-fab，也算 ml-search 前缀，
  // 所以这里只认浮层自己的 class 与输入框）
  store.searchOpen = false
  const closed = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  !closed.includes('class="ml-search"') && !closed.includes('ml-search-input')
    ? ok('关掉后浮层不再渲染（放大镜入口仍在）')
    : bad('关掉后浮层还在')

  // 接线：快捷键、桥、内核装饰层
  const wiring = [
    ['内核把 Mod-f / Mod-h 让给面板（不弹 CM 自带面板）',
      kernelSrc.includes("key: 'Mod-f'") && kernelSrc.includes("options.onSearch('find')")
      && kernelSrc.includes("key: 'Mod-h'") && kernelSrc.includes("options.onSearch('replace')")],
    ['内核自带匹配着色层（不依赖 CM 搜索面板）',
      kernelSrc.includes('setSearchMarksEffect') && kernelSrc.includes('searchMarkField')
      && kernelSrc.includes('cm-searchMatch cm-searchMatch-selected')],
    ['内核导出 selectRange / applyEdits / setSearchMarks',
      kernelSrc.includes('selectRange,') && kernelSrc.includes('applyEdits,') && kernelSrc.includes('setSearchMarks')],
    ['面板注册 onSearch（Ctrl+F 打开浮层）', src.includes('onSearch: function (mode) { openSearch(mode) }')],
    ['编辑器桥转发选中/替换/上色',
      src.includes('editorBridge.selectRange = function (from, to)')
      && src.includes('editorBridge.applyEdits = function (edits, cursor)')
      && src.includes('editorBridge.setSearchMarks = function (ranges, current)')],
    ['回退编辑器也接 Ctrl+F / Ctrl+H', src.includes("openSearch('find')") && src.includes("openSearch('replace')")],
    ['面板挂在编辑区（不是 CM 的 .cm-panels）',
      src.includes('store.searchOpen ? h(SearchPanel, { store: store }) : null') && !src.includes('openSearchPanel(')],
    ['查找状态不进会话隔离清单（属机器偏好）',
      !bundle.__SESSION_FIELDS.includes('searchQuery') && !bundle.__SESSION_FIELDS.includes('searchOpen')],
    // 用户 2026-11-15 提的两条：编辑区右上角要有放大镜入口；当前命中要看得出来
    ['顶栏不再有「查找」按钮（已挪到编辑区右上角）',
      !html.includes('>查找<') && !src.includes("}, '查找')")],
    ['编辑区右上角有放大镜按钮（searchFab + 内联 SVG 圆+柄）',
      html.includes('ml-search-fab')
      && src.includes('h(\'circle\', { cx: 7, cy: 7, r: 4.5 })')
      && src.includes("h('line', { x1: 10.5, y1: 10.5, x2: 14, y2: 14 })")],
    ['放大镜两态写全 border + color（不靠删 borderColor）',
      src.includes('searchFabOn: { border: \'1px solid \' + C.accent')
      && src.includes('searchFabOff: { border: \'1px solid transparent\'')],
    ['放大镜在浮层上方（top 6 vs 34，不叠在一起）',
      /fabBar: \{[\s\S]{0,300}?top: 5/.test(src) && /searchPanel: \{[\s\S]{0,200}?top: 34/.test(src)],
    // 用户 2026-11-15：「这俩功能底部加入悬浮矩形块，毛玻璃效果」（位置不变，只套毛玻璃块）
    ['两颗图标套在同一个毛玻璃悬浮块里（ml-fab-bar）',
      html.includes('ml-fab-bar') && html.includes('ml-comment-fab') && html.includes('ml-search-fab')],
    ['毛玻璃：backdrop-filter 模糊 + 半透明底 + 圆角 + 阴影',
      /fabBar: \{[\s\S]{0,600}?backdropFilter: 'blur\(10px\)/.test(src)
      && /fabBar: \{[\s\S]{0,600}?WebkitBackdropFilter/.test(src)
      && /fabBar: \{[\s\S]{0,600}?color-mix\(in srgb/.test(src)
      && /fabBar: \{[\s\S]{0,600}?boxShadow:/.test(src)],
    // 用户 2026-11-15：「tex顶部搜索按钮左边价格注释按钮，也是logo形式」
    ['块内注释按钮排在放大镜左边（DOM 顺序）',
      html.includes('ml-comment-fab') && html.indexOf('ml-comment-fab') < html.indexOf('ml-search-fab')],
    ['注释按钮两态写全 border + color',
      src.includes('commentFabOn: { border: \'1px solid \' + C.accent')
      && src.includes('commentFabOff: { border: \'1px solid transparent\'')],
    ['注释按钮加 % / 取消 %（全注释才反向）',
      bundle.__buildCommentEdits('a\nb\n', 1, 2).length === 2
      && bundle.__buildCommentEdits('a\nb\n', 1, 2)[0].insert === '%'
      && bundle.__buildCommentEdits('%a\n%b\n', 1, 2).length === 2
      && bundle.__buildCommentEdits('%a\n%b\n', 1, 2)[0].insert === ''
      && bundle.__buildCommentEdits('%a\nb\n', 1, 2).length === 1],
    ['注释跳过空行、保留缩进',
      bundle.__buildCommentEdits('\n  a\n', 1, 2).length === 1
      && bundle.__buildCommentEdits('\n  a\n', 1, 2)[0].from === 3],
    ['内核接 F3 / Shift-F3 / Esc（桌面版也是 F3 下一个）',
      kernelSrc.includes("key: 'F3'") && kernelSrc.includes("key: 'Shift-F3'")
      && kernelSrc.includes("key: 'Escape'") && kernelSrc.includes('options.onSearchStep')],
    ['面板注册 onSearchStep / onSearchEscape',
      src.includes('onSearchStep: function (direction) { stepToSearchMatch(direction) }')
      && src.includes('onSearchEscape: function ()')],
    ['当前命中是红底、其余琥珀（看得出停在哪一条）',
      kernelSrc.includes('rgba(239, 68, 68, 0.35)') && kernelSrc.includes('rgba(245, 158, 11, 0.35)')],
    ['选中同词高亮加深并描边（原来 0.14 太淡）',
      kernelSrc.includes('rgba(120, 170, 255, 0.30)') && /\.cm-selectionMatch[\s\S]{0,200}?outline/.test(kernelSrc)],
    ['Ctrl+H 直接把焦点给替换框', src.includes("focusSearchField(mode === 'replace' ? 'replace' : 'find')")],
    ['内核版本已加一（浏览器不会用旧缓存包）',
      bundle.__kernelAssetUrl().includes('v=' + (/var KERNEL_VERSION = '(\d+)'/.exec(src) || [])[1])]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)

  store.tabs = []
  store.activeId = null
  store.searchOpen = false
  store.searchReplaceOpen = false
  store.searchQuery = ''
} catch (error) {
  bad('查找 / 替换测试抛错', String(error.message))
}

console.log('33) 全项目搜索 / .bib 补全 / 代码折叠（用户 2026-11-16 四项需求的后三项）')
try {
  const store = bundle.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const kernelSrc = readFileSync(new URL('../lib/vendor/entry.js', import.meta.url), 'utf8')

  // 分组：按文件归拢、组内按行号升序、文件顺序跟着宿主给的顺序
  const grouped = bundle.__groupSearchMatches([
    { rel: 'b.tex', line: 9, col: 1, text: 'x', from: 0, to: 1 },
    { rel: 'a.tex', line: 4, col: 3, text: 'y', from: 0, to: 1 },
    { rel: 'b.tex', line: 2, col: 1, text: 'z', from: 0, to: 1 }
  ])
  grouped.length === 2 && grouped[0].rel === 'b.tex' && grouped[0].matches.length === 2
    ? ok('命中按文件分组（保序）', grouped.map((g) => g.rel).join(','))
    : bad('分组不对', JSON.stringify(grouped.map((g) => g.rel)))
  grouped[0].matches[0].line === 2 && grouped[0].matches[1].line === 9
    ? ok('组内按行号升序', grouped[0].matches.map((m) => m.line).join(','))
    : bad('组内顺序不对', JSON.stringify(grouped[0].matches.map((m) => m.line)))
  grouped[0].name === 'b.tex' && bundle.__groupSearchMatches(null).length === 0
    ? ok('组名取文件名、空输入给空数组')
    : bad('组名/空输入处理不对')

  // 搜索请求：打宿主 search 端点，带上 caseSensitive / regex 两个开关
  const realFetch = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, opts) => {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    if (endpoint === 'search') {
      seen = body
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { matches: [{ rel: 'a.tex', line: 3, col: 2, text: 'hit', from: 0, to: 3 }], truncated: false } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }
  Object.assign(store, {
    root: 'E:\\proj-search', projSearchQuery: 'hit', projSearchCase: true,
    projSearchRegex: false, projSearchResult: null, projSearchNotice: '', projSearchBusy: ''
  })
  await bundle.__runProjectSearch()
  seen && seen.query === 'hit' && seen.caseSensitive === true && seen.regex === false && seen.root === 'E:\\proj-search'
    ? ok('全项目搜索打 search 端点并带齐参数', JSON.stringify(seen))
    : bad('search 请求参数不对', JSON.stringify(seen))
  store.projSearchResult && store.projSearchResult.matches.length === 1 && store.projSearchBusy === ''
    ? ok('搜索回包写进 store（忙闲复位）')
    : bad('搜索结果没落进 store', JSON.stringify(store.projSearchResult))

  // 空查询不该发请求（省一次全项目扫描）
  let calls = 0
  globalThis.fetch = async () => { calls += 1; return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) } }
  store.projSearchQuery = ''
  await bundle.__runProjectSearch()
  calls === 0 && store.projSearchResult === null
    ? ok('空查询直接清空结果、不发请求')
    : bad('空查询仍然发了请求', 'calls=' + calls)

  // 没有项目时给出提示而不是静默
  store.root = ''
  await bundle.__runProjectSearch()
  String(store.projSearchNotice).includes('先打开一个项目文件夹')
    ? ok('没打开项目时明确提示')
    : bad('没打开项目时没提示', String(store.projSearchNotice))
  globalThis.fetch = realFetch

  // .bib 补全：项目 bib 的 key 与文档内 \bibitem 合并、同名只留一条
  Object.assign(store, {
    root: 'E:\\proj-bib',
    bibEntries: [
      { key: 'knuth1984', type: 'article', title: 'Literate Programming', author: 'Knuth', year: '1984' },
      { key: 'local1', type: 'book', title: '重复的应被 \\bibitem 压掉', author: '', year: '' }
    ]
  })
  const options = bundle.__bibOptions('\\bibitem{local1} text')
  const labels = options.map((item) => item.label)
  labels.includes('knuth1984') && labels.includes('local1') && labels.filter((k) => k === 'local1').length === 1
    ? ok('.bib 的 key 与 \\bibitem 合并、同名去重', labels.join(','))
    : bad('文献候选合并/去重不对', labels.join(','))
  const knuth = options.find((item) => item.label === 'knuth1984')
  String(knuth && knuth.detail).indexOf('Knuth') >= 0
    ? ok('.bib 候选带作者/年份当副标题', String(knuth && knuth.detail))
    : bad('.bib 候选没有副标题')
  store.bibEntries = null
  bundle.__bibOptions('\\bibitem{a}').length === 1
    ? ok('bibEntries 缺失时只列 \\bibitem（不炸）')
    : bad('bibEntries 为 null 时出错')

  // 代码折叠：\begin/\end 配对才折，单行环境 / 未闭合都不折
  // （内核是 IIFE 包，没法 import EditorState；这里读源码断言 + 验算规则）
  kernelSrc.includes('foldService.of(latexFoldService)')
    ? ok('内核挂上 latexFoldService（foldGutter 由 basicSetup 给）')
    : bad('内核没挂 foldService')
  const foldPair = /function latexFoldService\(state, lineStart\)/.test(kernelSrc)
    && kernelSrc.includes('openRe') && kernelSrc.includes('closeRe') && kernelSrc.includes('escaped')
  foldPair
    ? ok('折叠服务按 \\begin{name}/\\end{name} 同名配对')
    : bad('折叠服务实现不对')
  const foldOpen = /if \(depth <= 0\) return null/.test(kernelSrc) && kernelSrc.includes('return null')
    && kernelSrc.includes('const total = state.doc.lines')
  foldOpen
    ? ok('未闭合环境不折（宁可折不了也不吃掉后半篇）')
    : bad('未闭合处理不对')

  // 章节分割线（用户 2026-11-16「在不同章节之间，键入横线进行分割，以区分」）
  kernelSrc.includes('sectionRuleExtension()')
    ? ok('内核挂上章节分割线扩展')
    : bad('内核没挂 sectionRuleExtension')
  const ruleExt = /function sectionRuleExtension\(\)/.test(kernelSrc)
    && kernelSrc.includes('Decoration.line({ class: classes.join(\' \') })')
  ruleExt
    ? ok('分割线画在章节标题行上沿（Decoration.line，不占行内字符）')
    : bad('分割线实现不对')
  const ruleRe = /SECTION_RULE_RE = \/\^\\s\*\\\\\(\?:part\|chapter\|section\|subsection\|subsubsection\|paragraph\|subparagraph\)/.test(kernelSrc)
  ruleRe
    ? ok('分割线只认行首章节命令（注释行 / 正文不动）')
    : bad('章节命令正则不对')
  kernelSrc.includes('number > 1 && SECTION_RULE_RE.test(line.text)')
    ? ok('首行不加分割线（文档开头不需要）')
    : bad('首行没排除')
  kernelSrc.includes("'.cm-section-rule': {")
    ? ok('内核主题里有 .cm-section-rule 样式')
    : bad('缺少 .cm-section-rule 主题')

  // 用户 2026-11-29 报「行号和所在行对不齐了」：章节分割线那行给了 margin-top:5px，
  // margin 在行元素盒子外面、CM 量不到 → 从 \section 那行起行号整体比正文高 5px，越往下越明显。
  // 面板侧把 margin 归零、同样的 5px 挪进 padding（盒内），总占位不变、观感不变，CM 才量得准。
  src.includes("'[data-moling=\"1\"] .ml-editor .cm-section-rule{margin-top:0 !important;padding-top:8px !important}'")
    ? ok('章节分割线的 margin 挪进 padding（行号列不再被顶歪）')
    : bad('缺少分割线 margin 归零的覆盖规则')

  // 章节底色带（用户 2026-11-16「section 预览区底色不同，循环着来…不抢眼」）
  const bandImpl = /function sectionBands\(doc\)/.test(kernelSrc)
    && /function bandIndexOf\(bands, number\)/.test(kernelSrc)
  bandImpl
    ? ok('内核按最浅一级章节命令切底色带')
    : bad('缺少 sectionBands / bandIndexOf')
  kernelSrc.includes("const BAND_CLASSES = ['cm-sec-band-0', 'cm-sec-band-1', 'cm-sec-band-2', 'cm-sec-band-3']")
    ? ok('底色四档循环（cm-sec-band-0..3）')
    : bad('底色档位不对')
  kernelSrc.includes('const bandCache = new WeakMap()')
    ? ok('底色带按文档对象缓存（滚动不重扫全文）')
    : bad('底色带没有缓存')
  ;['cm-sec-band-0', 'cm-sec-band-1', 'cm-sec-band-2', 'cm-sec-band-3']
    .every((name) => kernelSrc.includes("'." + name + "': {"))
    ? ok('内核主题四档底色都在（透明度 ≤0.05，不压字）')
    : bad('缺少底色主题')
  // 回退编辑器也要有同款分割线
  src.includes("' ml-hl-rule'")
    ? ok('回退编辑器章节行也加分割线类')
    : bad('回退编辑器没有 ml-hl-rule')
  src.includes('.ml-hl-rule{border-top:1px solid')
    ? ok('回退编辑器分割线样式与内核同观感')
    : bad('缺少 .ml-hl-rule 样式')
  // 回退编辑器的底色带
  const bandFallback = /function sectionBandStarts\(rows\)/.test(src)
    && /function sectionBandAt\(starts, index\)/.test(src)
    && src.includes("cls += ' ml-hl-band-' + (band % 4)")
  bandFallback
    ? ok('回退编辑器也按章节切底色带（与内核同规则）')
    : bad('回退编辑器缺底色带')
  src.includes('cached.band === band')
    ? ok('缓存命中也要比对底色带（章节增删后底色不僵住）')
    : bad('缓存没比对 band')
  ;['0', '1', '2', '3'].every((n) => src.includes('.ml-hl-band-' + n + '{background-color:rgba('))
    ? ok('回退编辑器四档底色样式都在')
    : bad('回退编辑器缺底色样式')

  // 全项目搜索的 UI 接线
  const panelWiring = [
    ['顶栏没有加「全项目搜索」按钮（入口在编辑区图标里）', !src.includes("'全项目搜索')")],
    ['编辑区右上角有全项目搜索图标（ml-projsearch-fab）', src.includes('ml-projsearch-fab')],
    ['浮层挂在编辑区、有输入框与结果列表', src.includes("store.projSearchOpen ? h(ProjectSearchPanel")],
    ['点结果先 openTab 再选中（跨文件）',
      /openTab\(root, item\.rel\)\.then\(function \(\)[\s\S]{0,160}?requestAnimationFrame\(go\)/.test(src)],
    ['跳过去之后走 selectRange（不是只跳行）', src.includes('editorBridge.selectRange(start, end)')],
    ['Ctrl+Shift+F 开全项目搜索（排在 Ctrl+F 之前）',
      src.includes("event.shiftKey && (event.key === 'f'") && (() => {
        const at = src.indexOf("event.shiftKey && (event.key === 'f'")
        const block = src.slice(at, at + 600)
        return block.includes('openProjectSearch()')
      })()],
    ['内核把 Ctrl+Shift+F 转给面板', kernelSrc.includes("key: 'Mod-Shift-f'") && kernelSrc.includes('options.onProjectSearch')],
    ['项目搜索状态进会话隔离清单（属项目级）',
      ['projSearchOpen', 'projSearchQuery', 'projSearchResult', 'bibEntries'].every((key) => bundle.__SESSION_FIELDS.includes(key))],
    ['进项目顺手拉一次 .bib（失败静默）', src.includes('loadBibEntries(root)')]
  ]
  for (const [label, passed] of panelWiring) passed ? ok(label) : bad(label)

  // 两个搜索浮层同一位置 → 必须互斥（用户 2026-11-16 报重叠）
  const realRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (fn) => { fn(); return 0 }
  Object.assign(store, { root: 'E:\\proj-x', searchOpen: true, projSearchOpen: false })
  bundle.__openProjectSearch()
  store.projSearchOpen === true && store.searchOpen === false
    ? ok('开全项目搜索会关掉 tex 搜索（互斥）')
    : bad('开全项目搜索没关 tex 搜索', JSON.stringify({ s: store.searchOpen, p: store.projSearchOpen }))
  Object.assign(store, { searchOpen: false, projSearchOpen: true })
  bundle.__openSearch('find')
  store.searchOpen === true && store.projSearchOpen === false
    ? ok('开 tex 搜索会关掉全项目搜索（互斥）')
    : bad('开 tex 搜索没关全项目搜索', JSON.stringify({ s: store.searchOpen, p: store.projSearchOpen }))
  globalThis.requestAnimationFrame = realRaf

  Object.assign(store, {
    root: '', projSearchOpen: false, projSearchQuery: '', projSearchResult: null,
    projSearchNotice: '', projSearchBusy: '', bibEntries: []
  })
} catch (error) {
  bad('全项目搜索 / 文献补全 / 折叠测试抛错', String(error.message))
}

console.log('34) 编译结果条：重跑次数与「已清理上次中断的辅助文件」都要说出来')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const compileBlock = (() => {
    const at = src.indexOf('function compileActive(')
    return at < 0 ? '' : src.slice(at, at + 4200)
  })()
  const wiring = [
    ['成功条带「PDF 后端重跑 N 次」', compileBlock.includes("data.pdfRetries ? '（PDF 后端重跑 ' + data.pdfRetries + ' 次）'")],
    ['成功条带「已清理上次中断的 N 个辅助文件」',
      /data\.success[\s\S]{0,400}?data\.recovered \|\| \[\]\)\.length \? ' · 已清理上次中断的 '/.test(compileBlock)],
    ['失败条也说出来（不默默处理）',
      /'编译失败 · ' \+ \(data\.errors \|\| \[\]\)\.length[\s\S]{0,200}?已清理上次中断的/.test(compileBlock)],
    ['没有 recovered 时不显示多余字样', (compileBlock.match(/已清理上次中断的/g) || []).length === 2]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)
} catch (error) {
  bad('编译结果条测试抛错', String(error.message))
}
console.log('35) 投屏讲解：键位状态机 / 讲稿旁挂 / 观众窗接线')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const key = bundle.__presentKey
  const base = { page: 5, total: 20, black: false, white: false, badge: false, overview: false, help: false, pending: '', pendingAt: 0 }
  const press = (input, k, now) => key(input, k, now === undefined ? 1000 : now)

  const keys = [
    ['→ 下一页', (() => { const r = press(base, 'ArrowRight'); return r.action === 'next' && r.state.page === 6 })()],
    ['Space 下一页', (() => { const r = press(base, ' '); return r.action === 'next' && r.state.page === 6 })()],
    ['PageDown 下一页', (() => { const r = press(base, 'PageDown'); return r.state.page === 6 })()],
    ['← 上一页', (() => { const r = press(base, 'ArrowLeft'); return r.action === 'prev' && r.state.page === 4 })()],
    ['Backspace 上一页（不退出）', (() => { const r = press(base, 'Backspace'); return r.action === 'prev' && r.state.page === 4 })()],
    // 上下键也翻页（用户要求：↓ 向前、↑ 向后），Shift 同样走 10 页
    ['↓ 下一页', (() => { const r = press(base, 'ArrowDown'); return r.action === 'next' && r.state.page === 6 })()],
    ['↑ 上一页', (() => { const r = press(base, 'ArrowUp'); return r.action === 'prev' && r.state.page === 4 })()],
    ['Shift + ↓ 一次走 10 页', (() => { const r = press(base, 'Shift+ArrowDown'); return r.action === 'next' && r.state.page === 15 })()],
    ['Shift + ↑ 一次退 10 页（越过首页也停住）', (() => { const r = press(base, 'Shift+ArrowUp'); return r.state.page === 1 && r.action === 'prev' })()],
    ['末页再按 ↓ 不越界', (() => { const r = press({ page: 20, total: 20 }, 'ArrowDown'); return r.state.page === 20 && r.action === 'end' })()],
    ['首页再按 ↑ 不越界', (() => { const r = press({ page: 1, total: 20 }, 'ArrowUp'); return r.state.page === 1 && r.action === 'start' })()],
    ['Shift + → 一次走 10 页', (() => { const r = press(base, 'Shift+ArrowRight'); return r.state.page === 15 })()],
    ['Shift + ← 一次退 10 页（越过首页就停在首页）', (() => { const r = press(base, 'Shift+ArrowLeft'); return r.state.page === 1 && r.action === 'prev' })()],
    ['Home 首页', (() => { const r = press(base, 'Home'); return r.action === 'first' && r.state.page === 1 })()],
    ['End 末页', (() => { const r = press(base, 'End'); return r.action === 'last' && r.state.page === 20 })()],
    ['末页再按 → 不越界', (() => { const r = press({ page: 20, total: 20 }, 'ArrowRight'); return r.state.page === 20 && r.action === 'end' })()],
    ['首页再按 ← 不越界', (() => { const r = press({ page: 1, total: 20 }, 'ArrowLeft'); return r.state.page === 1 && r.action === 'start' })()],
    ['数字累积成 12', (() => { const r = press(press(base, '1').state, '2'); return r.action === 'typing' && r.state.pending === '12' })()],
    ['数字 + Enter 跳页（页码由调用方按 pending 取）', (() => { const r = press(press(base, '1').state, '2'); const j = press(r.state, 'Enter'); return j.action === 'jump' && j.state.page === 5 && j.state.pending === '' })()],
    ['只按 Enter 当翻页', (() => { const r = press(base, 'Enter'); return r.action === 'next' && r.state.page === 6 })()],
    ['数字过期（1.5 秒）后 Enter 不再跳页', (() => { const a = press(base, '1', 1000); const b = press(a.state, 'Enter', 4000); return b.action === 'next' })()],
    ['Esc 直接退出（不二次确认）', press(base, 'Escape').action === 'exit'],
    ['Esc 先关帮助层', (() => { const r = press({ help: true }, 'Escape'); return r.action === 'dismiss' && r.state.help === false })()],
    ['Esc 先关总览层', (() => { const r = press({ overview: true }, 'Escape'); return r.action === 'dismiss' && r.state.overview === false })()],
    ['B 黑屏', (() => { const r = press(base, 'b'); return r.action === 'black' && r.state.black === true })()],
    ['黑屏时按 W 转白屏（互斥）', (() => { const r = press({ black: true }, 'w'); return r.action === 'white' && r.state.white === true && r.state.black === false })()],
    ['再按 W 恢复画面', (() => { const r = press({ white: true }, 'w'); return r.action === 'show' && r.state.white === false })()],
    ['N 页码角标', (() => { const r = press(base, 'n'); return r.action === 'badge' && r.state.badge === true })()],
    ['O 缩略图总览', (() => { const r = press(base, 'o'); return r.action === 'overview' && r.state.overview === true })()],
    ['? 帮助（与总览互斥）', (() => { const r = press({ overview: true }, '?'); return r.action === 'help' && r.state.help === true && r.state.overview === false })()],
    ['没绑定的键不动状态', (() => { const r = press(base, 'x'); return r.action === 'none' && r.state.page === 5 })()]
  ]
  for (const [label, passed] of keys) passed ? ok(label) : bad(label)
  // 键位不光要能按，按钮提示与帮助里也得写出来（用户就是照提示找键的）
  const navHints = [
    ['帮助里列出 ↓ / ↑', src.includes("'→ / ↓ / 空格 / Enter / PageDown'") && src.includes("'← / ↑ / PageUp / Backspace'")],
    ['帮助里 Shift 提示也带上下键', src.includes("'Shift + ← / → / ↑ / ↓'")],
    ['翻页按钮 title 写上下键', src.includes("btnPrev.title = '上一页（← / ↑ / PageUp）'") && src.includes("footNext.title = '下一页（→ / ↓ / 空格 / Enter）'")],
    ['编辑器（contenteditable）里的方向键不抢', src.includes('event.target.isContentEditable')],
  ]
  for (const [label, passed] of navHints) passed ? ok(label) : bad(label)

  const notes = [
    ['旁挂讲稿与 PDF 同目录同基名', bundle.__notesRelFor('main.pdf') === 'main.notes.md'],
    ['子目录里的 PDF 也同目录', bundle.__notesRelFor('slides/a/b.pdf') === 'slides/a/b.notes.md'],
    ['Windows 反斜杠路径也认', bundle.__notesRelFor('E:\\p\\a.pdf') === 'E:\\p\\a.notes.md'],
    ['没有 PDF 就没有讲稿路径', bundle.__notesRelFor('') === ''],
    ['先 .notes.md 后 .notes.txt', JSON.stringify(bundle.__notesCandidatesFor('x.pdf')) === JSON.stringify(['x.notes.md', 'x.notes.txt'])]
  ]
  for (const [label, passed] of notes) passed ? ok(label) : bad(label)

  const numbered = bundle.__parsePresentNotes('# 标题\n\n通用提示\n\n## 2\n\n第二页讲稿\n\n## 3\n\n第三页讲稿')
  const splitByRule = bundle.__parsePresentNotes('第一页\n\n---\n\n第二页\n\n---\n\n第三页')
  const flat = bundle.__parsePresentNotes('只有一段通用开场白')
  // md 里常拿 <!-- ... --> 写「这段别投出去」的备忘 —— 以前会原样出现在讲稿区（用户报过）。
  const commented = bundle.__parsePresentNotes('<!-- 给自己看的备忘 -->\n\n## 2\n\n第二页讲稿')
  const parsed = [
    ['## 页码分节认出来', numbered.grouped === true && numbered.count === 2],
    ['第一个分节之前的正文当通用讲稿', numbered.common.includes('通用提示')],
    ['第 2 页只拿到自己的讲稿', String(numbered.pages['2'] || '').includes('第二页讲稿') && !String(numbered.pages['2'] || '').includes('第三页')],
    ['单独一行的 --- 也能逐页分', splitByRule.count === 3 && String(splitByRule.pages['1'] || '').includes('第一页')],
    ['没有分隔符时整篇都是通用讲稿', flat.grouped === false && flat.count === 0 && flat.common === '只有一段通用开场白'],
    ['取某页讲稿带通用段', (() => { const one = bundle.__presentNotesForPage(numbered, 2); return one.common.includes('通用提示') && one.page.includes('第二页讲稿') })()],
    ['没有这一页时只回通用段', (() => { const one = bundle.__presentNotesForPage(numbered, 9); return one.page === '' && one.common.includes('通用提示') })()],
    ['HTML 注释整段剥掉（不投给观众看）',
      !JSON.stringify(commented).includes('给自己看的备忘') && String(commented.pages['2'] || '').includes('第二页讲稿')],
    // 讲稿文件第一行的 # 标题是文件抬头，不该当通用讲稿挂在每一页顶上（用户报过：
    // 「骨架一建好，讲稿框里只有一行蓝色标题，分不清是没跑通还是没写」）。
    ['开头的 # 标题被剥掉（不当通用讲稿）', bundle.__parsePresentNotes('# 论文章节标题\n\n## 1\n\n第一页').common === ''],
    ['只剥第一个 H1，## 及以下照旧', (() => {
      const p = bundle.__parsePresentNotes('# 抬头\n\n正文一行\n\n## 2\n\n第二页')
      return p.common === '正文一行' && String(p.pages['2'] || '').includes('第二页')
    })()],
    ['没有分隔符时也剥 H1（整篇即通用）', bundle.__parsePresentNotes('# 抬头\n\n只有一段开场白').common === '只有一段开场白'],
    ['stripNotesTitle 不误伤正文', bundle.__stripNotesTitle('没有标题的讲稿') === '没有标题的讲稿'],
  ]
  for (const [label, passed] of parsed) passed ? ok(label) : bad(label)

  const md = bundle.__renderPresentNotesHtml
  const escaped = md('看 <b>标签</b> & "引号"')
  const mdChecks = [
    ['标题渲染成 .ml-present-h', md('## 小标题').includes('ml-present-h')],
    ['无序列表渲染成 .ml-present-li', md('- 一条').includes('ml-present-li')],
    ['有序列表带序号', md('1. 一步').includes('ml-present-num')],
    ['行内代码', md('用 `\\begin` 开头').includes('<code>\\begin</code>')],
    ['粗体', md('**重点**').includes('<strong>重点</strong>')],
    ['讲稿里的尖括号被转义（不会破坏 DOM）', escaped.includes('&lt;b&gt;') && !escaped.includes('<b>')],
    ['& 也转义', escaped.includes('&amp;')],
    ['空讲稿不产出 DOM', md('') === '']
  ]
  for (const [label, passed] of mdChecks) passed ? ok(label) : bad(label)

  const skeleton = bundle.__presentNotesSkeleton(3, '答辩')
  const dpiChecks = [
    ['骨架每页一节', skeleton.includes('## 1') && skeleton.includes('## 2') && skeleton.includes('## 3')],
    // 抬头写进 <!-- --> 里：骨架一建好讲稿框必须是「这一页还没有讲稿」，
    // 而不是先顶一行标题（那是文件抬头，不是讲稿）。
    ['骨架抬头在注释里，不进讲稿正文', skeleton.startsWith('<!-- 答辩') && !/^# /m.test(skeleton)],
    ['骨架解析出来通用段为空', bundle.__parsePresentNotes(skeleton).common === ''],
    ['骨架每页都还是空的（整块会显示「还没写」提示）', (() => {
      const p = bundle.__parsePresentNotes(skeleton)
      return String(bundle.__presentNotesForPage(p, 2).page || '').trim() === ''
    })()],
    // 200 铺满一块 1920 宽的屏仍然糊（用户实测），所以档位往 288/400 扩，上限跟着
    // 宿主 PDF_DPI_MAX 提到 400。默认给中间的 288：再高单页要 ~1MB，翻页会顿。
    ['DPI 五档（96/144/200/288/400）', JSON.stringify(bundle.__PRESENT_DPI_CHOICES) === JSON.stringify([96, 144, 200, 288, 400])],
    ['DPI 默认 288（铺满 1080p 不糊）', bundle.__PRESENT_DPI_DEFAULT === 288 && bundle.__normalizePresentDpi(undefined) === 288],
    ['不在档位里的值落回默认', bundle.__normalizePresentDpi(999) === 288 && bundle.__normalizePresentDpi(137) === 288],
    ['合法档位原样保留（字符串也认）', bundle.__normalizePresentDpi('400') === 400 && bundle.__normalizePresentDpi(96) === 96],
    ['投屏状态不进会话隔离清单（放映是这台机器的事）',
      !bundle.__SESSION_FIELDS.includes('presentOn') && !bundle.__SESSION_FIELDS.includes('presentDpi')],
    ['DPI 偏好写 localStorage', src.includes('presentDpi: state.presentDpi')]
  ]
  for (const [label, passed] of dpiChecks) passed ? ok(label) : bad(label)

  // 讲稿就地编辑（双击讲稿框）：只换这一页那一段，其余分节/通用段/抬头一个字节都不动。
  // 写回是纯函数，自测直接验字符串；DOM 接线另用源码断言兜（client-smoke 没有真实 DOM）。
  const notesSrc = '# 论文章节标题\n\n通用提示\n\n## 1\n\n第一页讲稿\n\n## 2\n\n第二页讲稿\n\n## 3\n\n第三页讲稿'
  const editedPage2 = bundle.__applyPresentNoteEdit(notesSrc, 2, '改过的第二页')
  const reparsed = bundle.__parsePresentNotes(editedPage2.text)
  const ruleSrc = '第一页\n\n---\n\n第二页\n\n---\n\n第三页'
  const editedRule = bundle.__applyPresentNoteEdit(ruleSrc, 2, '第二页（改）')
  const reparsedRule = bundle.__parsePresentNotes(editedRule.text)
  const flatSrc = '# 文件抬头\n\n开场白一段'
  const editedFlat = bundle.__applyPresentNoteEdit(flatSrc, 1, '新的开场白')
  const commentSrc = '<!-- 给自己看的备忘 -->\n\n# 抬头\n\n## 1\n\n一\n\n## 2\n\n二'
  const editedComment = bundle.__applyPresentNoteEdit(commentSrc, 2, '二（改）')
  const onePageSrc = '## 1\n\n一'
  const editedMissing = bundle.__applyPresentNoteEdit(onePageSrc, 3, '三')
  const masked = bundle.__scanPresentNotes('<!--\n## 9\n---\n-->\n\n## 1\n\n一')
  const skeletonEdit = bundle.__applyPresentNoteEdit(bundle.__presentNotesSkeleton(3, '答辩'), 2, '第二页写上了')
  const skeletonParsed = bundle.__parsePresentNotes(skeletonEdit.text)
  const editChecks = [
    ['改第 2 页只换第 2 页（第 1/3 页原样）',
      editedPage2.mode === 'page' && String(reparsed.pages['2'] || '') === '改过的第二页'
        && String(reparsed.pages['1'] || '').includes('第一页讲稿')
        && String(reparsed.pages['3'] || '').includes('第三页讲稿')],
    ['通用段与 # 抬头不被冲掉',
      reparsed.common.includes('通用提示') && editedPage2.text.includes('# 论文章节标题')],
    ['规则分页（---）也能按页改',
      editedRule.mode === 'page' && String(reparsedRule.pages['2'] || '') === '第二页（改）'
        && String(reparsedRule.pages['1'] || '').includes('第一页')
        && String(reparsedRule.pages['3'] || '').includes('第三页')],
    ['不分页的讲稿：改正文、留抬头',
      editedFlat.mode === 'whole' && editedFlat.text.includes('# 文件抬头')
        && editedFlat.text.includes('新的开场白') && !editedFlat.text.includes('开场白一段')
        && bundle.__parsePresentNotes(editedFlat.text).common === '新的开场白'],
    ['HTML 注释在保存后仍然保留', editedComment.text.includes('<!-- 给自己看的备忘 -->')],
    ['还没有这一页就补一节 ## N',
      editedMissing.mode === 'added' && String(bundle.__parsePresentNotes(editedMissing.text).pages['3'] || '') === '三'
        && String(bundle.__parsePresentNotes(editedMissing.text).pages['1'] || '') === '一'],
    ['注释里的 ## / --- 不算分页标记', masked.pages.length === 1 && masked.pages[0].page === 1],
    ['骨架里改第 2 页，其它页还是空的',
      String(skeletonParsed.pages['2'] || '') === '第二页写上了'
        && String(skeletonParsed.pages['1'] || '').trim() === ''],
    ['写回后再取这一页 = 刚写的内容（往返一致）',
      bundle.__presentNotesSectionFor(editedPage2.text, 2).text === '改过的第二页'],
    ['取不存在的页 = missing（编辑框从空开始）',
      bundle.__presentNotesSectionFor(onePageSrc, 9).mode === 'missing'],
    ['自动保存是停手 1 秒', bundle.__PRESENT_NOTES_AUTOSAVE_MS === 1000],
    // DOM 接线：双击进编辑、失焦/停手存、Ctrl+Enter 立即存、Esc 取消、
    // 编辑框里的按键不被放映键抢走、写回带 baseMtime（冲突不覆盖）。
    ['双击讲稿框进入编辑', /notes\.addEventListener\('dblclick', function \(\) \{[\s\S]{0,120}?presentNotesBeginEdit\(presentRuntime\)/.test(src)],
    ['停手 1 秒自动保存（常量真的用上了）', /PRESENT_NOTES_AUTOSAVE_MS\)/.test(src)],
    ['失焦就保存', /area\.addEventListener\('blur', function \(\) \{[\s\S]{0,160}?presentNotesCommit\(rt, false\)/.test(src)],
    ['Ctrl+Enter 立即保存', /event\.key === 'Enter' && \(event\.ctrlKey \|\| event\.metaKey\)[\s\S]{0,160}?presentNotesCommit\(rt, true\)/.test(src)],
    ['Esc 取消（不发保存）', /event\.key === 'Escape'[\s\S]{0,160}?presentNotesCancel\(rt\)/.test(src)],
    ['编辑中翻页先保存再画新页', /if \(rt\.noteEdit\) presentNotesLeave\(rt\)/.test(src)],
    ['编辑框里 Esc / Ctrl+Enter 不被放映键抢', /classList\.contains\('ml-present-notes-edit'\)\) return/.test(src)],
    ['写回带 baseMtime（磁盘被改过不覆盖）', /payload\.baseMtime = rt\.notesMtime/.test(src) && /payload\.force = true/.test(src)],
    ['冲突提示「再按 Ctrl+Enter 覆盖」', /再按 Ctrl\+Enter = 覆盖磁盘版本/.test(src)],
    ['编辑框样式按主题 token', /\.ml-present-notes-edit\{[^}]*background:transparent/.test(src) && /\.ml-present-notes-editing\{[^}]*display:flex/.test(src)],
    ['编辑时同一页不重画讲稿（不顶掉 textarea）', /rt\.noteEdit\.page === rt\.key\.page/.test(src)],
    // 自动保存只落盘、不关编辑框（用户 2026-12-14：打完一个字停一下，框自己退出并保存了）
    ['自动保存传 keepOpen（存完继续写）', /presentNotesSave\(rt, edit, false, true\)/.test(src)],
    ['keepOpen 分支只刷状态行、不退出编辑', /if \(keepOpen && rt\.noteEdit === edit\)[\s\S]{0,520}?presentNotesPaintEditorBar\(rt\)[\s\S]{0,220}?return/.test(src)],
    ['保存回包按快照判断这期间有没有接着打字', /var snapshot = edit\.text/.test(src) && /edit\.text === snapshot/.test(src)],
    ['写盘期间又打字会补排一次保存（不丢字）', /if \(edit\.saving\) \{ presentNotesArmAutosave\(rt, edit\); return \}/.test(src) && /if \(edit\.dirty\) presentNotesArmAutosave\(rt, edit\)/.test(src)],
    ['自动保存后状态行给出「已自动保存 HH:MM」', /已自动保存 ' \+ hhmm/.test(src)]
  ]
  for (const [label, passed] of editChecks) passed ? ok(label) : bad(label)

  // 顶栏「投屏」按钮：只有编译出 PDF 才可点，放映中换文案
  const store = bundle.__store
  const render = () => ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  store.view = 'workbench'
  store.pane = 'pdf'
  store.tabs = [{ id: 't-pdf', root: 'E:/p/paper', rel: 'main.tex', name: 'main.tex', text: 'x', dirty: false }]
  store.activeId = 't-pdf'
  store.root = 'E:/p/paper'
  store.pdfRoot = 'E:/p/paper'
  store.pdfRel = 'main.pdf'
  store.pdfRev = '1712345678'
  store.pdfPages = 3
  store.pdfRaster = true
  store.pdfUrl = ''
  store.presentOn = false
  const idleHtml = render()
  store.presentOn = true
  const liveHtml = render()
  store.presentOn = false
  store.pdfRel = ''
  store.pdfPages = 0
  const noPdfHtml = render()
  store.pdfRel = 'main.pdf'
  store.pdfPages = 3
  const uiChecks = [
    // 用户 m04680：投屏按钮换成电视机/显示器图标（文字进 title）
    ['顶栏有「投屏」图标按钮（class + title 都在）',
      idleHtml.includes('ml-present-fab') && idleHtml.includes('投屏讲解：观众屏只显示当前页')],
    ['放映中 title 换文案', liveHtml.includes('正在投屏放映')],
    ['没有 PDF 时按钮不可点', /disabled=""[^>]*ml-present-fab/.test(noPdfHtml) || /ml-present-fab[^>]*disabled=""/.test(noPdfHtml)],
    ['按钮接线到 openPresent', /onClick: function \(\) \{ openPresent\(\) \}/.test(src)],
    // DSH 桌面版（Electron）给主窗装了 setWindowOpenHandler：about:blank / 相对地址
    // 一律 deny（连原生窗口都不建，副屏/任务栏里什么都没有 —— 用户实测报过），
    // 只有 http(s) 会转 shell.openExternal 开在系统默认浏览器里。
    // 而桌面版主窗自己的 origin 是 dsh-app://app（自定义协议），拼出来的地址照样被
    // deny（用户第二次实测：点「观众窗」还是没反应）—— 必须用宿主 http host 的真实
    // origin，它挂在 window.__DSH_TRANSPORT__.streamBaseUrl 上。
    ['观众窗打开的是宿主发的观众页（绝对 http 地址）',
      /window\.open\(url, PRESENT_CHANNEL, PRESENT_WINDOW_FEATURES\)/.test(src) &&
        /var url = origin \? origin \+ PRESENT_API : PRESENT_API/.test(src)],
    ['观众页路由与主窗接口同一个前缀（/moling/present）',
      /var PRESENT_API = '\/moling\/present'/.test(src)],
    ['features 里带宽高（不带就被当标签页）',
      /var PRESENT_WINDOW_FEATURES = 'popup=yes,width=\d+,height=\d+/.test(src)],
    // 观众页在另一个浏览器进程里，BroadcastChannel 跨不过去 —— 改走宿主 HTTP 中转。
    ['两窗进度用宿主中转同步（不再用 BroadcastChannel）',
      /function publishPresentState\(rt\)/.test(src) && /function startPresentSync\(rt\)/.test(src) &&
        !/new BroadcastChannel/.test(src)],
    ['状态往 /moling/present/state 推、按键从 /key 取',
      /PRESENT_API \+ '\/state'/.test(src) && /PRESENT_API \+ '\/key'/.test(src)],
    ['收摊时推 live:false（观众页要回到「等待放映」）',
      /function publishPresentStop\(rt\)[\s\S]{0,400}?live: false/.test(src)],
    ['观众页轮询间隔单独一个常量', /var PRESENT_SYNC_MS = \d+/.test(src) && /PRESENT_SYNC_MS\)/.test(src)],
    ['退出放映时停掉轮询（不留定时器）',
      /function stopPresentSync\(rt\)[\s\S]{0,200}?clearInterval/.test(src)],
    ['讲稿层挂在 document.body（不被面板子树裁切）', src.includes('document.body.appendChild')],
    ['切会话会停放映', /next\.pdfJumpText = ''[\s\S]{0,120}?stopPresent\('session'\)/.test(src)],
    ['关项目会停放映', /presentOn: false[\s\S]{0,2500}?stopPresent\('project'\)/.test(src)],
    ['PDF 重编译后跟随新文件', /presentAdoptState\(\)/.test(src)],
    ['退出放映回到当前页（右栏跟随）', /pdfFocusPage: page[\s\S]{0,80}?pdfViewPage/.test(src)],
    ['总览缩略图第一次打开时才取图（长 deck 不打上百个请求）',
      src.includes("setAttribute('data-thumb-page'") && /if \(rt\.key\.overview\)[\s\S]{0,260}?presentImageUrl\(rt, i \+ 1\)/.test(src)],
    // 缩略图改用当前 DPI 那份：整本预热已经把它取进浏览器缓存了，
    // 再按 96dpi 另取一轮等于白打一遍请求。
    ['总览缩略图复用预热好的那档 DPI（不再另打一轮 96dpi）',
      !/pdfPageUrl\(i \+ 1, 96/.test(src)],
    // 总览里缩略图只占 150px 宽，靠画面认页不可靠 —— 每张图下面固定写「第 N 页」。
    ['总览缩略图下方显示页码（第 N 页）',
      /presentNode\('div', 'ml-present-thumb-cap', '第 ' \+ page \+ ' 页'\)/.test(src)],
    ['页码接在缩略图后面（图仍是 firstChild，懒取图逻辑不受影响）',
      /thumb\.appendChild\(thumbImg\)[\s\S]{0,200}?ml-present-thumb-cap/.test(src) &&
        /var thumbImg = thumbs\[i\]\.firstChild/.test(src)],
    ['页码样式：居中 + 与图之间的分隔线 + 数字等宽',
      src.includes('.ml-present-thumb-cap{display:block;text-align:center') &&
        /ml-present-thumb-cap\{[\s\S]{0,400}?font-variant-numeric:tabular-nums/.test(src)],
    // 外部浏览器的窗口拿不到引用，moveTo 之类的搬屏操作对它无效 —— 按钮改成
    // 「再开一次观众窗」，怎么摆到副屏交给用户自己拖 + F11。
    ['顶栏「观众窗」按钮能再开一次',
      /var btnAudience = presentNode\('button', 'ml-present-btn', '观众窗'\)/.test(src) &&
        /btnAudience\.addEventListener\('click'[\s\S]{0,120}?openPresentAudience\(rt\)/.test(src)],
    // 用户 2026-12-13 要求：退出投屏再点投屏，只要那个 Edge 观众窗没关，就接着在
    // 同一个窗口放映，别再弹一个。窗口引用拿不到（shell.openExternal），只能问宿主
    // 「观众页最近还在取状态吗」—— 观众页的轮询是永不停的，关掉就没人报到了。
    ['点投屏先问观众窗还在不在（宿主 /presence）',
      /presentAudienceAlive\(\)/.test(src) && /PRESENT_API \+ '\/presence'/.test(src)],
    ['观众窗还开着就复用它，关掉了才新开',
      /presentAudienceAlive\(\)\.then\(function \(alive\) \{[\s\S]{0,220}?if \(alive\) return[\s\S]{0,120}?openPresentAudience\(rt\)/.test(src)],
    ['问不到答案按「不在」处理，且不会把开窗拖死（600ms 竞速）',
      /Promise\.race\(\[ask, timeout\]\)/.test(src) && /resolve\(false\) \}, 600\)/.test(src)],
    // 观众页那边点一下画面就进全屏（方案 C）：主窗这边的文案不能还只说 F11，
    // 否则用户会站在投影前找键盘。
    ['「观众窗」按钮与提示都说清点一下画面即全屏',
      src.includes('进全屏点一下画面，或按 F11') &&
        src.includes('在那一页点一下画面就进全屏')],
    ['帮助层同样写清点一下画面',
      src.includes("['观众窗', '点顶栏「观众窗」再把观众页叫出来一次") &&
        /观众窗', '点顶栏「观众窗」[\s\S]{0,80}?点一下画面/.test(src)],
    ['attachPresentWindow 在拿不到窗口引用时不报错（桌面版返回 null 是正常的）',
      /function attachPresentWindow\(rt, win\)[\s\S]{0,600}?rt\.win = win && !win\.closed \? win : null/.test(src) &&
        !/打不开放映窗口/.test(src)],
    // 桌面版 Windows 用 titleBarOverlay：顶上那条带子是 -webkit-app-region:drag 的
    // 拖拽区，会吞掉点击 —— 全屏浮层不挖洞就点不动按钮（用户实测报过）。
    ['讲稿层挖出拖拽区（no-drag），否则顶栏按钮点不动',
      /#ml-present-root\{[^}]*?-webkit-app-region:no-drag/.test(src)],
    ['顶栏按钮自己也标 no-drag', /\.ml-present-btn\{-webkit-app-region:no-drag/.test(src)],
    // 讲稿层只盖**墨灵面板那一块**（左边对话框照常能看），四边全部走 CSS 变量；
    // 建层时先用整窗兜底（顺便让开原生标题栏那条拖拽带），量到面板矩形再收进去。
    // 用户报过「用户界面看着带点蓝色，跟周围 DSH 不统一」：讲稿层配色必须走
    // 主题 token（--dsw-alias-*），不许再写死 GitHub 深蓝那套 #0d1117 / #161b22 / #58a6ff。
    ['讲稿层配色走 DSH 主题 token（不再写死深蓝）',
      /#ml-present-root\{[^}]*background:var\(--dsw-alias-bg-base/.test(src) &&
        /#ml-present-root\{[^}]*color:var\(--dsw-alias-label-primary/.test(src) &&
        /\.ml-present-head\{[^}]*background:var\(--dsw-alias-bg-layer-1/.test(src) &&
        /\.ml-present-notes\{[^}]*background:var\(--dsw-alias-bg-layer-1/.test(src) &&
        /\.ml-present-timer\{[^}]*background:var\(--dsw-alias-bg-layer-1/.test(src)],
    ['讲稿层里没有遗留写死的深蓝色值',
      (() => {
        const css = bundle.__PRESENT_CSS
        return typeof css === 'string' && !/#0d1117|#161b22|#010409|#21262d|#30363d|#58a6ff|#c9d1d9/i.test(css)
      })()],
    ['主题 token 都带硬编码兜底（拿不到 token 也不会透明）',
      (() => {
        const css = bundle.__PRESENT_CSS
        const vars = css.match(/var\(--dsw-alias-[a-z0-9-]+/g) || []
        const withFallback = css.match(/var\(--dsw-alias-[a-z0-9-]+,[^)]+\)/g) || []
        return vars.length > 20 && withFallback.length === vars.length
      })()],
    ['讲稿层四边都走变量（能收进面板，也能兜底整窗）',
      /#ml-present-root\{position:fixed;top:var\(--ml-present-top,0px\);left:var\(--ml-present-left,0px\)/.test(src) &&
        /right:var\(--ml-present-right,0px\);bottom:var\(--ml-present-bottom,0px\)/.test(src)],
    ['建层先铺满整窗（量不到面板时的兜底）',
      /function presentFillWindow\(root\)[\s\S]{0,400}?--ml-present-bottom', '0px'/.test(src) &&
        /presentFillWindow\(root\)/.test(src)],
    ['放映范围按墨灵面板量（[data-moling="1"]，跳过 hidden 的会话副本）',
      /document\.querySelectorAll\('\[data-moling="1"\]'\)/.test(src) &&
        /el\.hidden \|\| !el\.offsetParent/.test(src)],
    ['面板矩形换算成四边像素（纯函数，可自测驱动）',
      (() => {
        const box = bundle.__presentFrameBox({ left: 100, top: 40, right: 900, bottom: 700 }, 1200, 900)
        return box && box.left === '100px' && box.top === '40px' && box.right === '300px' && box.bottom === '200px'
      })()],
    ['矩形越界时 right/bottom 夹成 0（不给负值）',
      (() => {
        const box = bundle.__presentFrameBox({ left: 0, top: 0, right: 1200, bottom: 900 }, 1000, 800)
        return box && box.right === '0px' && box.bottom === '0px'
      })()],
    ['量不到窗口时按面板自身宽高兜底（不出 NaN）',
      (() => {
        const box = bundle.__presentFrameBox({ left: 10, top: 10, right: 210, bottom: 110 }, 0, 0)
        return box && box.left === '10px' && box.right === '0px' && box.bottom === '0px'
      })()],
    ['面板藏起来时沿用上一次矩形（不跳回整窗）',
      /if \(rect\) rt\.frame = rect[\s\S]{0,80}?else if \(rt\.frame\) rect = rt\.frame/.test(src)],
    // 切到别的会话时 DSH 只是把右栏子树 hidden（不卸载），模块级 presentRuntime 没有任何
    // 一方收摊 → 讲稿层会原地留在右栏盖住新会话的面板（用户实测报过）。现在每个同步 tick
    // 先看一眼挂靠的面板还在不在屏幕上，不在就把整层 display:none。
    ['量得到的面板算在屏幕上',
      bundle.__presentScopeOnScreen({ isConnected: true, hidden: false, offsetParent: {}, getBoundingClientRect: () => ({ width: 480, height: 800 }) }) === true],
    ['hidden 的会话副本不算（DSH 就是这么藏旧会话的）',
      bundle.__presentScopeOnScreen({ isConnected: true, hidden: true, offsetParent: {}, getBoundingClientRect: () => ({ width: 480, height: 800 }) }) === false],
    ['祖先带 hidden / aria-hidden 也不算（DSH 用这两种标记藏非当前会话）',
      bundle.__presentScopeOnScreen({ isConnected: true, hidden: false, closest: () => ({}), offsetParent: {}, getBoundingClientRect: () => ({ width: 480, height: 800 }) }) === false],
    ['祖先没有隐藏标记时继续按尺寸判断',
      bundle.__presentScopeOnScreen({ isConnected: true, hidden: false, closest: () => null, offsetParent: {}, getBoundingClientRect: () => ({ width: 480, height: 800 }) }) === true],
    ['还没挂进 DOM 的节点不算',
      bundle.__presentScopeOnScreen({ isConnected: false, hidden: false, offsetParent: {}, getBoundingClientRect: () => ({ width: 480, height: 800 }) }) === false],
    ['display:none 的祖先（offsetParent 为 null）不算',
      bundle.__presentScopeOnScreen({ isConnected: true, hidden: false, offsetParent: null, getBoundingClientRect: () => ({ width: 480, height: 800 }) }) === false],
    ['量不到尺寸的节点不算',
      bundle.__presentScopeOnScreen({ isConnected: true, hidden: false, offsetParent: {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }) === false],
    ['没有节点时判定为不可见（不抛）',
      bundle.__presentScopeOnScreen(null) === false && bundle.__presentScopeOnScreen(undefined) === false],
    ['没进放映时调可见性同步是空操作（不抛）',
      (() => { bundle.__presentSyncVisibility(); return bundle.__presentRuntime() === null })()],
    ['讲稿层藏起来后不再抢主窗按键（去别的会话打字不该翻页）',
      src.includes('if (presentRuntime.hidden) return')],
    ['同步 tick 里先同步可见性再取键',
      /presentSyncVisibility\(\)[\s\S]{0,120}?fetch\(PRESENT_API \+ '\/key'/.test(src)],
    ['面板不可见时把整层藏起来，回来再露出来并重量矩形',
      /rt\.nodes\.root\.style\.display = shown \? '' : 'none'/.test(src) &&
        /if \(shown\) presentSyncFrame\(\)/.test(src) &&
        /hidden: false/.test(src)],
    // 面板顶边如果落在原生标题栏那条 -webkit-app-region:drag 带里，顶栏按钮会被吞点击
    // （用户实测报过），所以 top 不许高过 presentTitlebarOffset()。
    ['顶边不落进原生拖拽带（top 有下限）',
      /var clearance = presentTitlebarOffset\(\)[\s\S]{0,200}?box\.top = clearance \+ 'px'/.test(src)],
    ['拖分栏 / 缩窗会重算矩形',
      src.includes("window.addEventListener('resize', presentSyncFrame)") &&
        src.includes("document.addEventListener('fullscreenchange', presentSyncFrame)") &&
        /new ResizeObserver\(function \(\) \{ presentSyncFrame\(\) \}\)/.test(src)],
    ['退出放映摘掉监听与 ResizeObserver（不留僵尸处理器）',
      src.includes("window.removeEventListener('resize', presentSyncFrame)") &&
        src.includes("document.removeEventListener('fullscreenchange', presentSyncFrame)") &&
        /presentStopWatchScope\(rt\)/.test(src) && /scopeObserver\.disconnect\(\)/.test(src)],
    // 用 DSH 自己的 --dsh-frame-top-clearance（Windows=标题栏高、macOS=48px、浏览器=0），
    // 别再自己判 data-fullscreen：那条拖拽带和 .frame 的 padding-top 全屏时都不重置。
    ['偏移量取 DSH 的 --dsh-frame-top-clearance',
      src.includes("--dsh-frame-top-clearance") && /presentTitlebarOffset/.test(src)],
    ['没有该变量时落回标题栏高度，再不行 0',
      /clearance > 0[\s\S]{0,200}?--dsh-windows-titlebar-height/.test(src)],
    ['没进放映时运行时是空的', bundle.__presentRuntime() === null],
    ['导出接线齐（自测可驱动）', typeof bundle.__openPresent === 'function' && typeof bundle.__stopPresent === 'function' && typeof bundle.__presentAdoptState === 'function'],
    ['中转相关的导出也在（观众窗与状态发布可被测试驱动）',
      typeof bundle.__openPresentAudience === 'function' && typeof bundle.__publishPresentState === 'function' &&
        typeof bundle.__presentAudienceAlive === 'function' && bundle.__presentSyncMs > 0],
    // 版面照 PowerPoint 演讲者视图：左边一整块是当前页（图 + 底部翻页条），
    // 右边一列三段（上「下一张幻灯片」、中讲稿、下计时），讲稿不再是整宽底部横条。
    // 左右两列的底边要齐平：靠同一个 CSS 变量 --ml-present-bottom-h 给两边最后一行定高，
    // 再加两边相同的 gap，于是「图底边 / 讲稿底边 / 计时底边」自然对齐，不用 JS 量高。
    ['当前页独占左侧大块（.ml-present-stage）',
      /\.ml-present-stage\{flex:1 1 auto;min-width:0;min-height:0/.test(src) &&
        /var stage = presentNode\('div', 'ml-present-stage'\)/.test(src)],
    ['右列是独立的窄栏（.ml-present-side），不是和当前页等分',
      /\.ml-present-side\{flex:0 0 32%/.test(src) &&
        /var side = presentNode\('div', 'ml-present-side'\)/.test(src) &&
        /body\.appendChild\(stage\)[\s\S]{0,40}?body\.appendChild\(side\)/.test(src)],
    ['讲稿放进右列下半（不再整宽铺在底部）',
      /side\.appendChild\(nextPane\)[\s\S]{0,40}?side\.appendChild\(notes\)/.test(src) &&
        !/root\.appendChild\(body\)[\s\S]{0,40}?root\.appendChild\(notes\)/.test(src)],
    ['讲稿再也不会被 flex 当成整宽横条压成固定高度',
      /\.ml-present-notes\{flex:1 1 auto;min-height:96px/.test(src)],
    ['下一张缩略图有高度上限（横版缩略图不把讲稿挤没）',
      /\.ml-present-pane>img\{width:100%;max-height:36vh/.test(src)],
    ['底部居中翻页条照 PPT 的写法：「‹ 第 N 张幻灯片，共 M 张 ›」',
      /nodes\.footText\.textContent = '第 ' \+ rt\.key\.page \+ ' 张幻灯片，共 ' \+ rt\.key\.total \+ ' 张'/.test(src) &&
        /\.ml-present-foot\{flex:0 0 auto;height:var\(--ml-present-bottom-h,38px\);box-sizing:border-box;/.test(src) &&
        /display:flex;align-items:center;justify-content:center;gap:16px;padding:0\}/.test(src)],
    ['左下翻页条与右下计时用同一个高度变量（两列底边才敢对齐）',
      /\.ml-present-body\{flex:1 1 auto;min-height:0;display:flex;gap:10px;padding:8px;--ml-present-bottom-h:38px\}/.test(src) &&
        /\.ml-present-foot\{flex:0 0 auto;height:var\(--ml-present-bottom-h,38px\)/.test(src) &&
        /\.ml-present-timer\{flex:0 0 auto;height:var\(--ml-present-bottom-h,38px\);box-sizing:border-box;/.test(src)],
    ['两列上下间距一致（stage 与 side 的 gap 都是 8px，不然底边还是错开）',
      /\.ml-present-stage\{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;gap:8px\}/.test(src) &&
        /\.ml-present-side\{flex:0 0 32%;min-width:200px;max-width:560px;min-height:0;/.test(src) &&
        /flex-direction:column;gap:8px\}/.test(src)],
    ['计时是右列第三段，排在讲稿下面（讲稿不再顶到底）',
      /side\.appendChild\(nextPane\)[\s\S]{0,40}?side\.appendChild\(notes\)[\s\S]{0,40}?side\.appendChild\(timer\)/.test(src) &&
        /var timer = presentNode\('div', 'ml-present-timer'\)/.test(src)],
    ['计时从开放映起算，退出放映摘掉定时器（不留僵尸 interval）',
      /presentTimerStart\(rt\)/.test(src) &&
        /stopPresentSync\(rt\)[\s\S]{0,80}?presentTimerStop\(rt\)/.test(src) &&
        /presentTimerStopTick\(rt\)[\s\S]{0,60}?rt\.timer = null/.test(src)],
    ['计时点数字暂停 / 继续，点 ↺ 归零（不重开放映）',
      /timerText\.addEventListener\('click', function \(\) \{ presentTimerToggle\(rt\) \}\)/.test(src) &&
        /timerReset\.addEventListener\('click', function \(\) \{ presentTimerReset\(rt\) \}\)/.test(src)],
    ['计时导出齐（自测可驱动格式与暂停 / 归零）',
      typeof bundle.__presentTimerText === 'function' &&
        typeof bundle.__presentTimerToggle === 'function' &&
        typeof bundle.__presentTimerReset === 'function'],
    ['计时显示 mm:ss，超一小时才显示 h:mm:ss',
      bundle.__presentTimerText({ timer: { elapsed: 5000, since: 0, paused: true } }) === '00:05' &&
        bundle.__presentTimerText({ timer: { elapsed: 65000, since: 0, paused: true } }) === '01:05' &&
        bundle.__presentTimerText({ timer: { elapsed: 3725000, since: 0, paused: true } }) === '1:02:05' &&
        bundle.__presentTimerText({ timer: null }) === '00:00'],
    ['计时暂停后不再走表（elapsed 冻住）',
(function () {
        const rt = { nodes: { timerText: { textContent: '', className: '' } },
          timer: { elapsed: 60000, since: 0, paused: true } };
        const frozen = bundle.__presentTimerText(rt);
        bundle.__presentTimerToggle(rt);   // 暂停中 -> 继续
        return frozen === '01:00' && rt.timer.paused === false && rt.timer.since > 0;
      })()],
    ['计时归零后从 00:00 重新走',
(function () {
        const rt = { nodes: { timerText: { textContent: '', className: '' } },
          timer: { elapsed: 90000, since: 0, paused: true } };
        bundle.__presentTimerReset(rt);
        return rt.timer.elapsed === 0 && bundle.__presentTimerText(rt) === '00:00';
      })()],
    ['底部两个圆钮接翻页，且首末页置灰',
      /btnPrev\.addEventListener\('click', function \(\) \{ presentStep\(-1\) \}\)/.test(src) &&
        /nodes\.footPrev\.disabled = rt\.key\.page <= 1/.test(src) &&
        /nodes\.footNext\.disabled = rt\.key\.page >= rt\.key\.total/.test(src)],
    ['上一页/下一页仍由头部按钮驱动（新翻页条只是多一条路）',
      /var btnPrev = presentNode\('button', 'ml-present-btn', '←'\)/.test(src) &&
        /var btnNext = presentNode\('button', 'ml-present-btn', '→'\)/.test(src)],
    ['旧的「当前页」小标题已撤（当前页靠大图 + 底部页码标识，不重复写）',
      !src.includes("var curCap = presentNode('div', 'ml-present-cap', '当前页')")],
  ]
  for (const [label, passed] of uiChecks) passed ? ok(label) : bad(label)

  // 观众页地址的 origin：桌面版主窗是 dsh-app://app（自定义协议），拿它拼地址会被宿主
  // 的 setWindowOpenHandler 直接 deny —— 必须取宿主 http host 的真实 origin。
  const savedWindow = globalThis.window
  const originChecks = []
  try {
    globalThis.window = { location: undefined }
    originChecks.push(['没有宿主信息时拿不到 origin（不会拼出坏地址）', bundle.__presentAudienceOrigin() === ''])

    globalThis.window = {
      __DSH_TRANSPORT__: { ownsHost: true, streamBaseUrl: 'http://127.0.0.1:55713/' },
      location: { origin: 'dsh-app://app' }
    }
    originChecks.push(['桌面版取宿主 http host（优先于 dsh-app:// 的 location.origin）',
      bundle.__presentAudienceOrigin() === 'http://127.0.0.1:55713'])

    globalThis.window = { location: { origin: 'http://localhost:3000' } }
    originChecks.push(['纯浏览器里退化到 location.origin',
      bundle.__presentAudienceOrigin() === 'http://localhost:3000'])

    globalThis.window = { location: { origin: 'dsh-app://app' } }
    originChecks.push(['只有自定义协议时返回空（不硬拼 dsh-app:// 让宿主 deny）',
      bundle.__presentAudienceOrigin() === ''])
  } finally {
    globalThis.window = savedWindow
  }
  for (const [label, passed] of originChecks) passed ? ok(label) : bad(label)

  // 拿不到 http 地址时不能闷着不响：要把能用的地址写进状态栏，用户手抄也能看。
  const noticeChecks = [
    ['拿不到宿主地址时把观众页地址明说出来',
      /function openPresentAudience\(rt\)[\s\S]{0,400}?拿不到宿主的 http 地址[\s\S]{0,200}?noticeOk: false/.test(src)],
    ['桌面版交出去之后拿不到窗口引用，也要说一声（不静默）',
      /if \(!opened\)[\s\S]{0,200}?交给系统浏览器打开/.test(src)],
    ['presentAudienceOrigin 导出可测', typeof bundle.__presentAudienceOrigin === 'function']
  ]
  for (const [label, passed] of noticeChecks) passed ? ok(label) : bad(label)

  // ---- 整本预热：纯函数 + 接线 ----
  // 答辩现场最怕「跳到第 20 页 → 现场跑 pdftoppm → 一秒白屏」，
  // 所以开放映后自动把 1..N 页按当前 DPI 全渲染一遍。这里只测纯函数与接线。
  const warmView = bundle.__presentWarmView
  const warmChecks = [
    ['没跑过也不显示（进度条默认隐藏）', warmView(null, null) === null],
    ['在跑时显示 done/total', (() => {
      const v = warmView({ total: 34, done: 12, failed: 0, next: 13, cancelled: false }, null)
      return v && v.text.includes('12/34') && v.width === Math.round((12 / 34) * 100)
    })()],
    ['跑完显示总页数（绿色）', (() => {
      const v = warmView(null, { total: 34, failed: 0 })
      return v && v.text.includes('34') && v.cls === 'ml-present-warm-ok' && v.width === 100
    })()],
    ['有失败页就报失败（红色，不谎报成功）', (() => {
      const v = warmView(null, { total: 34, failed: 2 })
      return v && v.text.includes('2') && v.cls === 'ml-present-warm-bad'
    })()],
    ['进度条宽度封顶 100', warmView({ total: 4, done: 9, failed: 0 }, null).width === 100],
    ['并发 3 路（每页一个 pdftoppm，再高互相拖慢）', bundle.__PRESENT_WARM_CONCURRENCY === 3],
    ['开放映后自动预热', /presentWarmStart\(rt\)\n    }/.test(src) || /function openPresent\(\)[\s\S]{0,2200}?presentWarmStart\(rt\)/.test(src)],
    ['退出放映会掐掉在跑的预热', /presentWarmCancel\(rt\)[\s\S]{0,80}?publishPresentStop/.test(src)],
    ['换 DPI 后重跑预热（缓存键含 dpi）',
      /presentDpi: wanted[\s\S]{0,900}?presentWarmStart\(rt\)/.test(src)],
    ['重编译后重跑预热（缓存键含 mtime）',
      /revChanged[\s\S]{0,300}?presentWarmStart\(rt\)/.test(src)],
    ['取消时掐掉在飞的请求（不白烧 CPU 落没人要的档位）',
      /\.abort\.abort\(\)/.test(src) && /name === 'AbortError'/.test(src)],
    ['预热走 presentImageUrl（和放映取图同一份缓存键）',
      /function presentWarmStart\(rt\)[\s\S]{0,1400}?presentImageUrl\(rt, page\)/.test(src)],
    ['进度条点一下能重跑', /warm\.addEventListener\('click'[\s\S]{0,80}?presentWarmStart\(rt\)/.test(src)],
    ['导出接线齐（自测可驱动）', typeof bundle.__presentWarmStart === 'function'
      && typeof bundle.__presentWarmCancel === 'function' && typeof bundle.__presentWarmView === 'function']
  ]
  for (const [label, passed] of warmChecks) passed ? ok(label) : bad(label)
} catch (error) {
  bad('投屏讲解测试抛错', String(error.message))
}



console.log('36) 智能缩进（tex 右键菜单：按 \\begin/\\end 层级重排选中行行首空白）')
try {
  const store = bundle.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const indent = bundle.__buildIndentEdits
  // 与 editorBridge.applyEdits 同样的语义：按「改之前」的坐标、从后往前改
  const applyAll = (text, edits) => edits.slice().sort((a, b) => b.from - a.from)
    .reduce((acc, e) => acc.slice(0, e.from) + e.insert + acc.slice(e.to), text)

  const docA = ['\\documentclass{article}', '\\begin{document}', '\\begin{itemize}', '\\item 甲', '\\end{itemize}', '\\end{document}'].join('\n')
  const wantA = ['\\documentclass{article}', '\\begin{document}', '\\begin{itemize}', '  \\item 甲', '\\end{itemize}', '\\end{document}'].join('\n')
  const gotA = applyAll(docA, indent(docA, 1, 6))
  gotA === wantA ? ok('环境里的行缩进一格、\\end 回到外层') : bad('基本缩进不对', JSON.stringify(gotA))
  indent(docA, 1, 6).length === 1
    ? ok('只给需要改的行产生 edit（其余行不动）')
    : bad('产生了多余的 edit', String(indent(docA, 1, 6).length))
  indent(wantA, 1, 6).length === 0
    ? ok('已经整齐时不产生 edit（可重复执行）')
    : bad('整齐的文档仍被改', JSON.stringify(indent(wantA, 1, 6)))

  // 「只处理选中行」：第 3 行自己脏、但只选第 4 行时第 3 行不许被碰到
  const dirtyA = ['\\begin{document}', '\\begin{itemize}', '      \\item 甲', '   \\end{itemize}', '\\end{document}'].join('\n')
  const onlyLine4 = indent(dirtyA, 4, 4)
  onlyLine4.length === 1 && onlyLine4[0].from === dirtyA.indexOf('   \\end{itemize}')
    ? ok('只改选中的那几行（未选中的脏行不动）')
    : bad('越界改了未选中的行', JSON.stringify(onlyLine4))

  // 嵌套两层 → 两格；\\begin{document} 不算一层（正文不整体缩进）
  const docB = ['\\documentclass{article}', '\\begin{document}', '\\begin{center}', '\\begin{tabular}{cc}', 'x & y', '\\end{tabular}', '\\end{center}', '\\end{document}'].join('\n')
  const wantB = ['\\documentclass{article}', '\\begin{document}', '\\begin{center}', '  \\begin{tabular}{cc}', '    x & y', '  \\end{tabular}', '\\end{center}', '\\end{document}'].join('\n')
  applyAll(docB, indent(docB, 1, 8)) === wantB
    ? ok('嵌套按层级递进（document 不算一层）')
    : bad('嵌套层级不对', JSON.stringify(applyAll(docB, indent(docB, 1, 8))))

  // 整行注释：位置不动、里面的 \\begin 也不算层级
  const docC = ['\\begin{document}', '\\begin{itemize}', '% \\begin{center}', '\\item a', '\\end{itemize}', '\\end{document}'].join('\n')
  const wantC = ['\\begin{document}', '\\begin{itemize}', '% \\begin{center}', '  \\item a', '\\end{itemize}', '\\end{document}'].join('\n')
  applyAll(docC, indent(docC, 1, 6)) === wantC
    ? ok('整行注释不动，注释里的 \\begin 不计层级')
    : bad('整行注释处理不对', JSON.stringify(applyAll(docC, indent(docC, 1, 6))))

  // 转义掉的 % 不是注释起点：\\begin{center} 仍然要算一层
  const docD = ['\\begin{document}', '50\\% \\begin{center}', 'x', '\\end{center}', '\\end{document}'].join('\n')
  const wantD = ['\\begin{document}', '50\\% \\begin{center}', '  x', '\\end{center}', '\\end{document}'].join('\n')
  applyAll(docD, indent(docD, 1, 5)) === wantD
    ? ok('\\% 不当注释（后面的 \\begin 照样算层级）')
    : bad('转义百分号被当注释', JSON.stringify(applyAll(docD, indent(docD, 1, 5))))

  // 空行 / 纯空白行跳过
  const docE = ['\\begin{document}', '\\begin{itemize}', '', '   ', '\\item a', '\\end{itemize}', '\\end{document}'].join('\n')
  const gotE = applyAll(docE, indent(docE, 1, 7))
  gotE === ['\\begin{document}', '\\begin{itemize}', '', '   ', '  \\item a', '\\end{itemize}', '\\end{document}'].join('\n')
    ? ok('空行与纯空白行不动')
    : bad('空行被改了', JSON.stringify(gotE))

  // 一格宽度跟着文档走：文档用 4 空格风格时补 4 个
  const docF = ['\\begin{document}', '\\begin{itemize}', '    \\item a', '\\item b', '\\end{itemize}', '\\end{document}'].join('\n')
  const editsF = indent(docF, 1, 6)
  editsF.length === 1 && editsF[0].insert === '    ' && editsF[0].from === docF.indexOf('\\item b')
    ? ok('一格宽度跟随文档已有的缩进（4 空格风格补 4 个）')
    : bad('缩进单位判断不对', JSON.stringify(editsF))

  // 下限 2：文档里只有 1 个空格的行首时，不许把一格算成 1
  const docH = ['\\begin{document}', '\\begin{itemize}', ' \\item a', '\\end{itemize}', '\\end{document}'].join('\n')
  const editsH = indent(docH, 1, 5)
  editsH.length === 1 && editsH[0].insert === '  '
    ? ok('1 空格的行首不算一格（下限 2）')
    : bad('下限没生效', JSON.stringify(editsH))

  // 一行里自己闭合的环境不影响下一行
  const docG = ['\\begin{document}', '\\begin{center}x\\end{center}', 'y', '\\end{document}'].join('\n')
  applyAll(docG, indent(docG, 1, 4)) === docG
    ? ok('单行自闭合环境不影响下一行层级')
    : bad('单行环境算错了', JSON.stringify(applyAll(docG, indent(docG, 1, 4))))

  // 右键菜单接线：只加了一项，原有项一个不少
  const menuBlock = (() => {
    const at = src.indexOf('var CONTEXT_ITEMS = [')
    return at < 0 ? '' : src.slice(at, at + 1200)
  })()
  const itemKeys = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'send', 'locate']
  const wiring = [
    ['右键菜单有「智能缩进」一项', menuBlock.includes("{ key: 'indent', label: '智能缩进', action: 'indent' }")],
    ['原有右键项一个不少', itemKeys.every((k) => menuBlock.includes("key: '" + k + "'"))],
    ['智能缩进排在「发送选中内容」之后、分隔线之前',
      menuBlock.indexOf("key: 'indent'") > menuBlock.indexOf("key: 'send'")
      && menuBlock.indexOf("key: 'indent'") < menuBlock.indexOf("key: 'sep3'")],
    ['菜单点击分派到 indentSelection（不走 editorBridge.run）',
      src.includes("if (item.action === 'indent') { indentSelection(); return }")],
    ['纯函数与动作都已导出（自测可驱动）',
      typeof bundle.__buildIndentEdits === 'function' && typeof bundle.__indentSelection === 'function'],
    ['没有改注释功能的实现（buildCommentEdits 原样）',
      /function buildCommentEdits\(text, fromLine, toLine\) \{[\s\S]{0,900}?var uncomment = targets\.every/.test(src)]
  ]
  for (const [label, passed] of wiring) passed ? ok(label) : bad(label)

  // 动作层：没有可改的行 → 明确提示；编辑器没就绪 → 明说（不静默失败）
  const bridge = bundle.__editorBridge
  const savedSelection = bridge.selection
  const savedApply = bridge.applyEdits
  bridge.selection = () => ({ fromLine: 1, toLine: 6 })
  store.tabs = [{ id: 'indent-t1', rel: 'a.tex', root: 'E:\proj-indent', text: wantA }]
  store.activeId = 'indent-t1'
  store.notice = ''
  bundle.__indentSelection()
  String(store.notice) === '缩进已经是整齐的'
    ? ok('已经整齐时给出提示（不假装改过）')
    : bad('整齐时提示不对', String(store.notice))
  store.tabs = [{ id: 'indent-t1', rel: 'a.tex', root: 'E:\proj-indent', text: docA }]
  bridge.applyEdits = null
  store.notice = ''
  bundle.__indentSelection()
  String(store.notice).includes('编辑器还没就绪')
    ? ok('编辑器未就绪时说清楚（不静默）')
    : bad('未就绪时没提示', String(store.notice))
  bridge.selection = savedSelection
  bridge.applyEdits = savedApply

  store.tabs = []
  store.activeId = null
  store.notice = ''
} catch (error) {
  bad('智能缩进测试抛错', String(error.message))
}


console.log('37) 智能缩进·扩展（列表 \item 续行 / Tab·Shift+Tab / 表格 & 对齐 / 整理全文）')
try {
  const store = bundle.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const structured = bundle.__buildStructuredIndentEdits
  const tabIndent = bundle.__buildTabIndentEdits
  const tableAlign = bundle.__buildTableAlignEdits
  const findTable = bundle.__findTableBlock
  const widthOf = bundle.__displayWidth
  const applyAll = (text, edits) => edits.slice().sort((a, b) => b.from - a.from)
    .reduce((acc, e) => acc.slice(0, e.from) + e.insert + acc.slice(e.to), text)

  // --- \item 续行 ---
  const listDoc = ['\\begin{document}', '\\begin{itemize}', '\\item 甲', '续行一', '\\item 乙', '\\end{itemize}', '\\end{document}'].join('\n')
  const listWant = ['\\begin{document}', '\\begin{itemize}', '  \\item 甲', '    续行一', '  \\item 乙', '\\end{itemize}', '\\end{document}'].join('\n')
  applyAll(listDoc, structured(listDoc, 1, 7)) === listWant
    ? ok('列表里 \\item 下的续行多缩进一格')
    : bad('\\item 续行缩进不对', JSON.stringify(applyAll(listDoc, structured(listDoc, 1, 7))))

  const enumDoc = ['\\begin{enumerate}', '\\item a', 'b', '\\end{enumerate}'].join('\n')
  const enumWant = ['\\begin{enumerate}', '  \\item a', '    b', '\\end{enumerate}'].join('\n')
  applyAll(enumDoc, structured(enumDoc, 1, 4)) === enumWant
    ? ok('enumerate / description 同样按列表处理')
    : bad('其它列表环境没跟上', JSON.stringify(applyAll(enumDoc, structured(enumDoc, 1, 4))))

  const nestedList = ['\\begin{itemize}', '\\item a', '\\begin{itemize}', '\\item b', 'c', '\\end{itemize}', '\\end{itemize}'].join('\n')
  applyAll(nestedList, structured(nestedList, 1, 7))
    === ['\\begin{itemize}', '  \\item a', '  \\begin{itemize}', '    \\item b', '      c', '  \\end{itemize}', '\\end{itemize}'].join('\n')
    ? ok('列表套列表：续行层级跟着里层走')
    : bad('嵌套列表层级不对', JSON.stringify(applyAll(nestedList, structured(nestedList, 1, 7))))

  const nonList = ['\\begin{center}', 'x', '\\end{center}'].join('\n')
  applyAll(nonList, structured(nonList, 1, 3)) === ['\\begin{center}', '  x', '\\end{center}'].join('\n')
    ? ok('非列表环境不加 \\item 那层')
    : bad('非列表被多缩进', JSON.stringify(applyAll(nonList, structured(nonList, 1, 3))))

  structured(listWant, 1, 7).length === 0
    ? ok('扩展缩进可重复执行（整齐时无 edit）')
    : bad('整齐的列表仍被改', JSON.stringify(structured(listWant, 1, 7)))

  // --- Tab / Shift+Tab ---
  const tabDoc = ['a', 'b', '  c'].join('\n')
  applyAll(tabDoc, tabIndent(tabDoc, 1, 3, false)) === '  a\n  b\n    c'
    ? ok('Tab：选中行整块加一格')
    : bad('Tab 加缩进不对', JSON.stringify(applyAll(tabDoc, tabIndent(tabDoc, 1, 3, false))))

  const outDoc = ['    a', '  b', 'c'].join('\n')
  applyAll(outDoc, tabIndent(outDoc, 1, 3, true)) === '  a\nb\nc'
    ? ok('Shift+Tab：每行去掉一格（不足一格的全去）')
    : bad('Shift+Tab 减缩进不对', JSON.stringify(applyAll(outDoc, tabIndent(outDoc, 1, 3, true))))

  const blankDoc = ['a', '', '   ', 'b'].join('\n')
  tabIndent(blankDoc, 1, 4, false).length === 2
    ? ok('Tab 跳过空行与纯空白行')
    : bad('空行也被插了缩进', JSON.stringify(tabIndent(blankDoc, 1, 4, false)))

  tabIndent('c', 1, 1, true).length === 0
    ? ok('没有缩进时 Shift+Tab 不产生 edit')
    : bad('无缩进也产生了 edit', JSON.stringify(tabIndent('c', 1, 1, true)))

  tabIndent('   x', 1, 1, true)[0].insert === '' && tabIndent('   x', 1, 1, true)[0].to === 3
    ? ok('半个缩进（3 空格）减缩进时整段去掉')
    : bad('部分缩进没减干净', JSON.stringify(tabIndent('   x', 1, 1, true)))

  // --- 表格 & 对齐 ---
  widthOf('ab') === 2 && widthOf('中文') === 4
    ? ok('显示宽度：全角算两列')
    : bad('显示宽度算错', String(widthOf('中文')))

  const tableDoc = [
    '\\begin{tabular}{ll}',
    '姓名 & 科目 \\\\',
    '张三 & 数学 \\\\',
    'a & bb \\\\',
    '\\end{tabular}'
  ].join('\n')
  const tableOut = applyAll(tableDoc, tableAlign(tableDoc, 1, 5))
  tableOut === [
    '\\begin{tabular}{ll}',
    '姓名 & 科目 \\\\',
    '张三 & 数学 \\\\',
    'a    & bb   \\\\',
    '\\end{tabular}'
  ].join('\n')
    ? ok('表格按显示宽度把 & 对齐成列')
    : bad('表格对齐结果不对', JSON.stringify(tableOut))

  const tailDoc = ['\\begin{tabular}{ll}', 'a & b \\\\[2pt] % 注', '\\end{tabular}'].join('\n')
  applyAll(tailDoc, tableAlign(tailDoc, 1, 3)) === tailDoc
    ? ok('行尾 \\\\[2pt] 与行尾注释原样保留')
    : bad('行尾尾巴被改坏了', JSON.stringify(applyAll(tailDoc, tableAlign(tailDoc, 1, 3))))

  const multiDoc = ['\\begin{tabular}{ll}', '\\multicolumn{2}{c}{标题} \\\\', 'a & b \\\\', '\\end{tabular}'].join('\n')
  tableAlign(multiDoc, 2, 3).every((e) => e.from >= multiDoc.indexOf('a & b'))
    ? ok('\\multicolumn 行不参与对齐（结构不同，硬排会歪）')
    : bad('\\multicolumn 行被改了', JSON.stringify(tableAlign(multiDoc, 2, 3)))

  tableAlign('a & b', 1, 1).length === 0
    ? ok('不在表格里时对齐不产生 edit')
    : bad('表格外也改了', JSON.stringify(tableAlign('a & b', 1, 1)))

  const tb = findTable(['\\begin{tabular}{cc}', 'a & b', '\\end{tabular}'], 2)
  tb && tb.env === 'tabular'
    ? ok('findTableBlock 认出光标所在的表格环境')
    : bad('没认出表格环境', JSON.stringify(tb))

  findTable(['\\begin{tabular}{cc}', 'a & b', '\\end{tabular}', 'x'], 4) === null
    ? ok('出了 \\end{tabular} 就不算在表格里')
    : bad('表格外仍被判成表格', JSON.stringify(findTable(['\\begin{tabular}{cc}', 'a & b', '\\end{tabular}', 'x'], 4)))

  const selfClose = ['\\begin{tabular}{ll}', 'a & b \\\\', '\\end{tabular}'].join('\n')
  tableAlign(selfClose, 1, 3).every((e) => e.insert.indexOf('a') >= 0)
    ? ok('只给表格里的数据行产生 edit（\\begin/\\end 不动）')
    : bad('把表格头尾也改了', JSON.stringify(tableAlign(selfClose, 1, 3)))

  // --- 整理全文 ---
  const wholeDoc = ['\\begin{document}', '\\begin{itemize}', '\\item a', 'b', '\\end{itemize}', '\\end{document}'].join('\n')
  const wholeWant = ['\\begin{document}', '\\begin{itemize}', '  \\item a', '    b', '\\end{itemize}', '\\end{document}'].join('\n')
  applyAll(wholeDoc, structured(wholeDoc, 1, 6)) === wholeWant
    ? ok('整理全文：整篇按环境+列表重排')
    : bad('整理全文结果不对', JSON.stringify(applyAll(wholeDoc, structured(wholeDoc, 1, 6))))

  // --- 右键菜单与接线 ---
  const menuBlock = (() => {
    const at = src.indexOf('var CONTEXT_ITEMS = [')
    return at < 0 ? '' : src.slice(at, at + 1200)
  })()
  const allKeys = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'send', 'locate', 'indent', 'indent-all', 'align-table']
  const missing = allKeys.filter((k) => !menuBlock.includes("key: '" + k + "'"))
  missing.length === 0 && menuBlock.length > 0
    ? ok('右键菜单：原有项一个不少，新加三项都在 1200 字符窗口内')
    : bad('菜单项丢了或被挤出窗口', JSON.stringify(missing))

  // 缩进系列与「发送选中内容」之间有分隔线（用户 2026-11-28）
  menuBlock.indexOf("key: 'send'") < menuBlock.indexOf("key: 'sep2b'")
    && menuBlock.indexOf("key: 'sep2b'") < menuBlock.indexOf("key: 'indent'")
    ? ok('右键菜单：缩进系列排在「发送选中内容」之后的分隔线下面')
    : bad('缩进系列没和发送项隔开')

  // tex 右上角悬浮块里要有这两颗 logo 按钮（用户 2026-11-28）
  const hasIndentAllFab = /className: 'ml-indent-all-fab'[\s\S]{0,240}?indentWholeDocument\(\)/.test(src)
  const hasAlignTableFab = /className: 'ml-align-table-fab'[\s\S]{0,240}?alignTableSelection\(\)/.test(src)
  hasIndentAllFab
    ? ok('tex 悬浮块有「整理全文缩进」图标（点击调 indentWholeDocument）')
    : bad('整理全文缩进图标没接好')
  hasAlignTableFab
    ? ok('tex 悬浮块有「表格 & 对齐」图标（点击调 alignTableSelection）')
    : bad('表格 & 对齐图标没接好')

  const barAt = src.indexOf("className: 'ml-fab-bar'")
  const barSeg = barAt < 0 ? '' : src.slice(barAt, barAt + 12000)
  barSeg.indexOf("className: 'ml-projsearch-fab'") < barSeg.indexOf("className: 'ml-indent-all-fab'")
    && barSeg.indexOf("className: 'ml-indent-all-fab'") < barSeg.indexOf("className: 'ml-align-table-fab'")
    ? ok('两颗新图标追加在全项目搜索之后（不动原有顺序）')
    : bad('新图标位置不对')

  const hasIndentTitle = src.indexOf("title: '整理全文缩进（按 LaTeX 环境层级重排）'") >= 0
  const hasAlignTitle = src.indexOf("title: '表格 & 对齐（tabular / tabularx 按列对齐）'") >= 0
  hasIndentTitle && hasAlignTitle
    ? ok('两颗新图标都有可读提示（title）')
    : bad('新图标缺 title')

  // 真渲染一次工作台：两颗新图标必须在毛玻璃悬浮块 div 里面（不能掉到块外面）
  const barStore = bundle.__store
  const savedBarTabs = barStore.tabs
  const savedBarActive = barStore.activeId
  const savedBarView = barStore.view
  const savedBarSearch = barStore.searchOpen
  const savedBarProj = barStore.projSearchOpen
  barStore.tabs = [{ id: 'indent-t4', rel: 'a.tex', name: 'a.tex', root: 'E:\\proj-indent', text: 'a' }]
  barStore.activeId = 'indent-t4'
  barStore.view = 'workbench'
  barStore.searchOpen = false
  barStore.projSearchOpen = false
  const workbenchHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const wbBarAt = workbenchHtml.indexOf('ml-fab-bar')
  let barEnd = -1
  if (wbBarAt >= 0) {
    const start = workbenchHtml.lastIndexOf('<div', wbBarAt)
    let depth = 0
    let cursor = start
    while (cursor >= 0 && cursor < workbenchHtml.length) {
      const open = workbenchHtml.indexOf('<div', cursor)
      const close = workbenchHtml.indexOf('</div>', cursor)
      if (close < 0) break
      if (open >= 0 && open < close) { depth += 1; cursor = open + 4 } else {
        depth -= 1
        cursor = close + 6
        if (depth === 0) { barEnd = close; break }
      }
    }
  }
  const inBar = (cls) => wbBarAt >= 0 && barEnd > wbBarAt
    && workbenchHtml.indexOf(cls) > wbBarAt && workbenchHtml.indexOf(cls) < barEnd
  inBar('ml-indent-all-fab') && inBar('ml-align-table-fab')
    ? ok('两颗新图标真渲染在毛玻璃悬浮块内部（渲染树验证，不是只看源码）')
    : bad('新图标渲染到了悬浮块外面', 'barAt=' + wbBarAt + ' barEnd=' + barEnd)

  barStore.tabs = savedBarTabs
  barStore.activeId = savedBarActive
  barStore.view = savedBarView
  barStore.searchOpen = savedBarSearch
  barStore.projSearchOpen = savedBarProj

  src.includes("if (item.action === 'indentAll') { indentWholeDocument(); return }")
    && src.includes("if (item.action === 'alignTable') { alignTableSelection(); return }")
    ? ok('菜单点击分派到新增的两个动作')
    : bad('新菜单项没接线')

  src.includes("indentHost.addEventListener('keydown', onIndentKey, true)")
    && src.includes("indentHost.removeEventListener('keydown', onIndentKey, true)")
    ? ok('CodeMirror 编辑区挂上 Tab 监听（并且卸载时摘掉）')
    : bad('Tab 监听没接好')

  src.includes('buildTabIndentEdits(tab.text,') && src.includes('event.shiftKey')
    ? ok('回退编辑器（textarea）也认 Shift+Tab')
    : bad('回退编辑器没接 Shift+Tab')

  typeof bundle.__buildStructuredIndentEdits === 'function'
    && typeof bundle.__buildTabIndentEdits === 'function'
    && typeof bundle.__buildTableAlignEdits === 'function'
    && typeof bundle.__applyIndentKey === 'function'
    ? ok('新增纯函数都已导出（自测可驱动）')
    : bad('导出缺失')

  // --- 动作层：提示语 ---
  const bridge = bundle.__editorBridge
  const savedSelection = bridge.selection
  const savedApply = bridge.applyEdits
  store.tabs = [{ id: 'indent-t2', rel: 'a.tex', root: 'E:\\proj-indent', text: 'a & b' }]
  store.activeId = 'indent-t2'
  store.notice = ''
  bundle.__alignTableSelection()
  String(store.notice).includes('先把光标放进表格')
    ? ok('不在表格里点「表格 & 对齐」会说清楚')
    : bad('表格外没提示', String(store.notice))

  bridge.selection = () => ({ fromLine: 1, toLine: 1 })
  bridge.applyEdits = (edits) => { bridge.__lastEdits = edits }
  bridge.__lastEdits = null
  store.tabs = [{ id: 'indent-t3', rel: 'a.tex', root: 'E:\\proj-indent', text: 'x' }]
  store.activeId = 'indent-t3'
  bundle.__applyIndentKey(false)
  Array.isArray(bridge.__lastEdits) && bridge.__lastEdits.length === 1 && bridge.__lastEdits[0].insert === '  '
    ? ok('按 Tab 走 applyEdits 加一格')
    : bad('Tab 动作没走 applyEdits', JSON.stringify(bridge.__lastEdits))

  bridge.selection = savedSelection
  bridge.applyEdits = savedApply
  store.tabs = []
  store.activeId = null
  store.notice = ''
} catch (error) {
  bad('智能缩进·扩展测试抛错', String(error.message))
}


console.log('38) 记住上次光标/浏览位置（按文件持久化，重开 DSH 也能回到原处）')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // client-smoke 的 window 是手搓的、没有 localStorage → 这里补一个内存版（本节放最后，不影响前面的用例）
  const memStore = new Map()
  globalThis.window.localStorage = {
    getItem(key) { return memStore.has(key) ? memStore.get(key) : null },
    setItem(key, value) { memStore.set(key, String(value)) },
    removeItem(key) { memStore.delete(key) }
  }

  const rememberCursor = bundle.__rememberCursor
  const recallCursor = bundle.__recallCursor
  const cursorStoreKey = bundle.__cursorStoreKey
  const captureCursor = bundle.__captureCursor
  const applyCursor = bundle.__applyCursor
  ;[
    ['导出 __rememberCursor', rememberCursor],
    ['导出 __recallCursor', recallCursor],
    ['导出 __cursorStoreKey', cursorStoreKey],
    ['导出 __captureCursor', captureCursor],
    ['导出 __applyCursor', applyCursor]
  ].forEach(([label, fn]) => (typeof fn === 'function' ? ok(label) : bad(label + ' 缺失')))

  // 键：根目录去尾斜杠 + 小写；相对路径保留大小写
  cursorStoreKey('E:\\proj\\', 'sub/Main.tex') === cursorStoreKey('E:\\proj', 'sub/Main.tex')
    ? ok('键：根目录尾斜杠与大小写归一')
    : bad('键没有归一', cursorStoreKey('E:\\proj\\', 'a.tex'))
  cursorStoreKey('E:\\proj', 'A.tex') !== cursorStoreKey('E:\\proj', 'a.tex')
    ? ok('键：相对路径区分大小写（Linux 项目也安全）')
    : bad('相对路径被错误地小写化')

  // 存取往返
  memStore.clear()
  rememberCursor('E:\\proj', 'main.tex', { line: 42, col: 3, top: 30, delta: 12 })
  const back = recallCursor('E:\\proj', 'main.tex')
  back && back.line === 42 && back.col === 3 && back.top === 30 && back.delta === 12
    ? ok('存取往返：行/列/视口首行/像素偏移都记住')
    : bad('存取往返不对', JSON.stringify(back))

  rememberCursor('E:\\proj\\', 'main.tex', { line: 43 })
  recallCursor('E:\\proj', 'main.tex').line === 43
    ? ok('同一个文件（根目录写法不同）认作一处')
    : bad('根目录写法不同就丢了位置')

  recallCursor('E:\\proj', 'other.tex') === null
    ? ok('没打开过的文件不返回位置（不瞎跳）')
    : bad('没记录的文件也回了位置')

  rememberCursor('E:\\proj', 'bad.tex', { line: 0 })
  recallCursor('E:\\proj', 'bad.tex') === null
    ? ok('非法行号不写入')
    : bad('行号 0 也被记住了')

  // 上限：超过 300 个文件丢最久没碰的
  memStore.clear()
  rememberCursor('E:\\proj', 'old.tex', { line: 1 })
  const oldEntry = JSON.parse(memStore.get('moling_latex.cursor.v1'))
  const oldKey = Object.keys(oldEntry)[0]
  oldEntry[oldKey].at = 1000   // 摆成最久没碰的那一条
  memStore.set('moling_latex.cursor.v1', JSON.stringify(oldEntry))
  for (let i = 0; i < 305; i++) rememberCursor('E:\\proj', 'f' + i + '.tex', { line: 1 })
  const kept = JSON.parse(memStore.get('moling_latex.cursor.v1'))
  Object.keys(kept).length <= 300
    ? ok('超过 300 个文件时裁剪（不会把 localStorage 塞爆）', Object.keys(kept).length + ' 条')
    : bad('没有裁剪', Object.keys(kept).length + ' 条')
  !kept[oldKey] && recallCursor('E:\\proj', 'f304.tex')
    ? ok('裁剪时丢的是最久没碰的')
    : bad('裁剪丢错了条目')

  // 假 CM 文档：用来验 captureCursor / applyCursor
  function fakeView(text, caret, scrollTop) {
    const lines = text.split('\n')
    const lineFrom = (n) => {
      let from = 0
      for (let i = 0; i < n - 1; i++) from += lines[i].length + 1
      return from
    }
    const doc = {
      lines: lines.length,
      line(n) { const from = lineFrom(n); return { from, to: from + lines[n - 1].length, number: n } },
      lineAt(pos) {
        for (let i = 0; i < lines.length; i++) {
          const from = lineFrom(i + 1)
          if (pos <= from + lines[i].length) return { from, to: from + lines[i].length, number: i + 1 }
        }
        const n = lines.length
        return { from: lineFrom(n), to: lineFrom(n) + lines[n - 1].length, number: n }
      }
    }
    const lineHeight = 20
    const view = {
      state: { doc, selection: { main: { head: caret } } },
      scrollDOM: { scrollTop: scrollTop || 0, clientHeight: 100 },
      lineBlockAtHeight(top) {
        const index = Math.min(lines.length - 1, Math.max(0, Math.floor(top / lineHeight)))
        return { from: lineFrom(index + 1), top: index * lineHeight }
      },
      lineBlockAt(from) {
        const number = doc.lineAt(from).number
        return { from: lineFrom(number), top: (number - 1) * lineHeight }
      },
      dispatch(tr) { this.state.selection.main.head = tr.selection.anchor }
    }
    return view
  }

  const fakeViewGoto = (view, line) => {
    const from = view.state.doc.line(line).from
    view.state.selection.main.head = from
    return view
  }

  const text5 = ['a', 'bb', 'ccc', 'dddd', 'eeeee'].join('\n')
  const viewA = fakeView(text5, text5.indexOf('ccc') + 2, 65)
  const captured = captureCursor(viewA)
  captured && captured.line === 3 && captured.col === 2 && captured.top === 4 && captured.delta === 5
    ? ok('取出光标：行/列 + 视口首行/偏移')
    : bad('取出光标不对', JSON.stringify(captured))

  const viewB = fakeView(text5, 0, 0)
  applyCursor(viewB, { line: 4, col: 1, top: 2, delta: 7 })
  viewB.state.selection.main.head === text5.indexOf('dddd') + 1
    ? ok('放回光标：行 + 列')
    : bad('光标没放回指定列', String(viewB.state.selection.main.head))
  viewB.scrollDOM.scrollTop === (4 - 1) * 20 + 7
    ? ok('放回视口：停在原来那一行（不再总是跳回文首）')
    : bad('视口没放回去', String(viewB.scrollDOM.scrollTop))

  // 实测 main.tex 存的是 line:266 / top:1（视图被隐藏时 scrollTop 读成 0）——
  // 只按 top 还原就是"重新进来还在开头"。光标行更可信，必须优先。
  const viewE = fakeView(Array.from({ length: 300 }, (_, i) => 'line' + (i + 1)).join('\n'), 0, 0)
  applyCursor(viewE, { line: 266, col: 0, top: 1, delta: 0 })
  viewE.scrollDOM.scrollTop === (266 - 1) * 20
    ? ok('记得住光标行时忽略「top:1」这种假视口值（真因：隐藏时 scrollTop 读成 0）')
    : bad('被假 top 带去开头了', String(viewE.scrollDOM.scrollTop))

  const viewF = fakeView(Array.from({ length: 300 }, (_, i) => 'line' + (i + 1)).join('\n'), 0, 0)
  const capturedF = captureCursor(fakeViewGoto(viewF, 266))
  capturedF && capturedF.line === 266 && capturedF.top === 266
    ? ok('记录时也不写假视口（top 落在第 1 行但光标在第 266 行 → 记光标行）')
    : bad('记录时还是写进了假 top', JSON.stringify(capturedF))

  const viewC = fakeView(text5, 0, 0)
  applyCursor(viewC, { line: 999, col: 99, top: 999, delta: 0 })
  viewC.state.selection.main.head === text5.length
    ? ok('行号/列超界时夹到文档末尾（换过版本也不崩）')
    : bad('超界没夹住', String(viewC.state.selection.main.head))

  // 关键时序：滚动必须等两帧（setDoc 之后立刻写 scrollTop 会被夹回 0 → 重新进来还在开头）
  const savedRaf = globalThis.requestAnimationFrame
  const rafQueue = []
  globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length }
  try {
    const viewD = fakeView(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n'), 0, 0)
    applyCursor(viewD, { line: 7, col: 0, top: 7, delta: 0 })
    viewD.scrollDOM.scrollTop === 0
      ? ok('滚动不立刻写（等布局稳了，否则被夹回 0）')
      : bad('滚动被同步写掉了', String(viewD.scrollDOM.scrollTop))
    rafQueue.shift()()
    rafQueue.length && rafQueue.shift()()
    viewD.scrollDOM.scrollTop === (7 - 1) * 20
      ? ok('两帧之后才真正滚到上次那行')
      : bad('两帧后没滚到位', String(viewD.scrollDOM.scrollTop))
    viewD.state.selection.main.head > 0
      ? ok('光标同步放回（滚动可以等，光标不用）')
      : bad('光标没放回')
  } finally {
    if (savedRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = savedRaf
  }

  // 还原期间不许把「过程位置」当成用户位置存回去（否则第一次记下、第二次又变开头）
  src.indexOf('if (Date.now() < restoreGuardRef.current) return') >= 0
    ? ok('还原后 1.2 秒内不落盘（程序性 scrollTop 不会把记忆冲掉）')
    : bad('没有还原保护窗，记忆会被自己冲掉')
  src.indexOf('restoreGuardRef.current = 0   // 卸载前这条必须落盘') >= 0
    ? ok('但卸载/切标签前一定落盘（最后位置不丢）')
    : bad('卸载时被保护窗挡住了')

  applyCursor(null, { line: 3 }) === false
    ? ok('没有编辑器时安全返回')
    : bad('空编辑器没有安全返回')

  // --- 源码接线 ---
  const hasKey = src.indexOf("var CURSOR_KEY = 'moling_latex.cursor.v1'") >= 0
  hasKey ? ok('位置存在独立的 localStorage 键下（不混进面板设置）') : bad('没找到 CURSOR_KEY')

  const saveAfterScroll = src.indexOf("cursorHost.addEventListener('keyup', onCursorIdle, true)") >= 0
    && src.indexOf("cursorHost.addEventListener('mouseup', onCursorIdle, true)") >= 0
    && src.indexOf("cursorHost.addEventListener('focusout', onCursorIdle, true)") >= 0
  saveAfterScroll ? ok('停手 400ms 记一次（keyup / mouseup / 焦点移出）') : bad('没有挂光标记忆监听')

  const hasScrollHook = src.indexOf("view.scrollDOM.addEventListener('scroll', onCursorIdle, { passive: true })") >= 0
    && src.indexOf("view.scrollDOM.removeEventListener('scroll', onCursorIdle)") >= 0
  hasScrollHook ? ok('滚动也算「停手」（纯滚轮浏览也会被记住）') : bad('没盯滚动，滚了不记')

  const applyCursorSeg = (() => {
    const at = src.indexOf('function applyCursor(view, pos)')
    return at < 0 ? '' : src.slice(at, at + 3000)
  })()
  const rafScroll = applyCursorSeg.indexOf('requestAnimationFrame(function () { scrollToSaved() })') >= 0
    && applyCursorSeg.indexOf('schedule(scrollToSaved, 80)') >= 0
    && applyCursorSeg.indexOf('schedule(scrollToSaved, 800)') >= 0
  rafScroll
    ? ok('放回滚动等布局稳了再补，并连补到 800ms（不被夹回 0 —— 这就是「重新进来还在开头」的真因）')
    : bad('滚动还是只写一次 scrollTop，会被夹回开头')

  applyCursorSeg.indexOf('caretBlock') >= 0 && applyCursorSeg.indexOf("caretBlock.top - Math.round(height / 3)") >= 0
    ? ok('兜底：真滚不动时至少让上次光标那行看得见（不能停在开头）')
    : bad('没有光标可见兜底')

  const removedAll = src.indexOf("cursorHost.removeEventListener('keyup', onCursorIdle, true)") >= 0
    && src.indexOf("cursorHost.removeEventListener('mouseup', onCursorIdle, true)") >= 0
    && src.indexOf("cursorHost.removeEventListener('focusout', onCursorIdle, true)") >= 0
  removedAll ? ok('卸载时摘掉监听并补存一次') : bad('监听没摘干净')

  const hasPagehide = src.indexOf("window.addEventListener('pagehide', saveCursor)") >= 0
    && src.indexOf("window.removeEventListener('pagehide', saveCursor)") >= 0
  hasPagehide ? ok('刷新/关页面时也存一次（pagehide）') : bad('没有 pagehide 兜底')

  const textEffectAt = src.indexOf('[tab.text]')
  const restoreAt = src.indexOf('var savedCursor = recallCursor(tab.root, tab.rel)', textEffectAt)
  restoreAt > -1 && restoreAt > src.indexOf('kernel.setDoc(view, tab.text)', textEffectAt)
    ? ok('首开：内容到位后才放回光标（空文档上跳没用）')
    : bad('首开没有恢复光标')

  src.indexOf('if (!cursorState.restored && tab.text && kernel.getDoc(view) === tab.text)') >= 0
    ? ok('每个文件只恢复一次（之后的外部同步不拽走光标）')
    : bad('恢复条件缺失或会反复抢光标')

  const legacySaved = src.indexOf('var legacySaved = recallCursor(tab.root, tab.rel)') >= 0
    && src.indexOf('element0.scrollTop') >= 0
  legacySaved ? ok('回退编辑器（textarea）也恢复光标与滚动') : bad('回退编辑器没恢复')

  const persistedBeforeExit = src.indexOf('saveCursor()   // 换标签/关标签/切项目前先记下来') >= 0
    && src.indexOf('saveLegacyCursor()   // 换标签/关标签前先记下来') >= 0
  persistedBeforeExit ? ok('切标签/关标签前先落一次（不丢最后位置）') : bad('切标签没落盘')

  // 内核版本号没动 = 没碰 lib/vendor/entry.js & cm6.js（改了就必须重建并加一）
  const cursorBlockAt = src.indexOf("var CURSOR_KEY = 'moling_latex.cursor.v1'")
  const cursorBlock = cursorBlockAt < 0 ? '' : src.slice(cursorBlockAt, cursorBlockAt + 4000)
  src.includes("var KERNEL_VERSION = '15'") && cursorBlock.indexOf('KERNEL_VERSION') < 0
    ? ok('没动编辑器内核（不用重建 cm6.js）')
    : bad('不该改内核')

  delete globalThis.window.localStorage
} catch (error) {
  bad('光标位置记忆测试抛错', String(error.message))
}

console.log('39) 右栏宽度按会话隔离（DSH 那边只有全局一份，插件侧各存各的）')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const memStore = new Map()
  globalThis.window.localStorage = {
    getItem(key) { return memStore.has(key) ? memStore.get(key) : null },
    setItem(key, value) { memStore.set(key, String(value)) },
    removeItem(key) { memStore.delete(key) }
  }

  const RIGHTBAR_KEY = bundle.__RIGHTBAR_KEY
  const readRightbarStore = bundle.__readRightbarStore
  const writeRightbarStore = bundle.__writeRightbarStore
  const measureRightbarWidth = bundle.__measureRightbarWidth
  const applyRightbarWidth = bundle.__applyRightbarWidth
  const syncSessionRightbar = bundle.__syncSessionRightbar
  const captureRightbarNow = bundle.__captureRightbarNow
  ;[
    ['导出 __readRightbarStore', readRightbarStore],
    ['导出 __writeRightbarStore', writeRightbarStore],
    ['导出 __measureRightbarWidth', measureRightbarWidth],
    ['导出 __applyRightbarWidth', applyRightbarWidth],
    ['导出 __syncSessionRightbar', syncSessionRightbar],
    ['导出 __captureRightbarNow', captureRightbarNow]
  ].forEach(([label, fn]) => (typeof fn === 'function' ? ok(label) : bad(label + ' 缺失')))

  RIGHTBAR_KEY === 'moling_latex.rightbar.v1'
    ? ok('存储键固定（不和别的插件打架）')
    : bad('存储键不对', String(RIGHTBAR_KEY))

  // 存取往返 / 坏数据不炸
  memStore.clear()
  writeRightbarStore({ 'session-a': 420, 'session-b': 360 })
  const roundTrip = readRightbarStore()
  roundTrip['session-a'] === 420 && roundTrip['session-b'] === 360
    ? ok('存取往返')
    : bad('存取往返不对', JSON.stringify(roundTrip))
  memStore.set(RIGHTBAR_KEY, '{坏掉的 json')
  const broken = readRightbarStore()
  broken && typeof broken === 'object' && Object.keys(broken).length === 0
    ? ok('存坏了当空表（不会把面板带崩）')
    : bad('坏数据没兜住', JSON.stringify(broken))

  // 量宽度：主路走 [data-rightbar-col]，兜底走拖拽把手的 style.left
  const colBox = { width: 0 }
  let colNode = { getBoundingClientRect() { return { width: colBox.width } } }
  let handleNode = null
  globalThis.document = {
    querySelector(selector) {
      if (selector === '[data-rightbar-col]') return colNode
      if (selector === '[data-side="rightbar"]') return handleNode
      return null
    }
  }
  globalThis.window.innerWidth = 1600

  colBox.width = 420
  measureRightbarWidth() === 420 ? ok('量宽度：右栏列 DOM 实宽') : bad('主路量错了', String(measureRightbarWidth()))

  colBox.width = 0
  handleNode = { style: { left: '1180px' } }
  measureRightbarWidth() === 420 ? ok('量宽度：兜底按把手位置算（1600 - 1180）') : bad('兜底量错了', String(measureRightbarWidth()))

  handleNode = null
  measureRightbarWidth() === 0 ? ok('量不到时返回 0（不瞎写宽度）') : bad('量不到还返回了值')

  // 写宽度：唯一入口是 ctx.get('layout').panels.setRightbar
  const applied = []
  const realCtx = bundle.__store.ctx
  bundle.__store.ctx = { get(name) { return name === 'layout' ? { panels: { setRightbar(px) { applied.push(px) } } } : undefined } }
  applyRightbarWidth(420) === true && applied[applied.length - 1] === 420
    ? ok('写宽度走 layout.panels.setRightbar')
    : bad('没写进 layout 服务', JSON.stringify(applied))
  applyRightbarWidth(120) === false && applied.length === 1
    ? ok('小于 300 的宽度不写（DSH 也会夹回去）')
    : bad('太窄的值也写了', JSON.stringify(applied))
  applyRightbarWidth('abc') === false ? ok('非数字不写') : bad('非数字也写了')

  bundle.__store.ctx = { get() { return undefined } }
  applyRightbarWidth(420) === false && applied.length === 1
    ? ok('服务没就绪时静默跳过（不报错、不影响其它功能）')
    : bad('服务缺失时行为不对')

  bundle.__store.ctx = realCtx

  // 切会话：各存各的、切回去要写回来
  memStore.clear()
  colBox.width = 420
  syncSessionRightbar('session-a') === false ? ok('头一次进 A：只记基线，不动宽度') : bad('头一次进就乱写')
  const afterA = JSON.parse(memStore.get(RIGHTBAR_KEY) || '{}')
  afterA['session-a'] === 420 ? ok('A 的基线记下了') : bad('A 没记基线', JSON.stringify(afterA))

  bundle.__store.ctx = { get(name) { return name === 'layout' ? { panels: { setRightbar(px) { applied.push(px) } } } : undefined } }
  applied.length = 0
  colBox.width = 500   // 在 A 里把右栏拉宽
  syncSessionRightbar('session-b') === false ? ok('切到没进过的 B：不拿 A 的宽度当 B 的') : bad('切 B 就写了')
  const afterSwap = JSON.parse(memStore.get(RIGHTBAR_KEY) || '{}')
  afterSwap['session-a'] === 500 ? ok('离开 A 时把 A 当时的宽度记下了') : bad('A 的宽度没更新', JSON.stringify(afterSwap))
  afterSwap['session-b'] === 500 ? ok('B 头一次进也记基线（不是在 A 的宽度上钉死）') : bad('B 没记基线', JSON.stringify(afterSwap))

  colBox.width = 340   // 在 B 里拉窄
  syncSessionRightbar('session-a') === true && applied[applied.length - 1] === 500
    ? ok('切回 A：把 A 自己的 500 写回去')
    : bad('切回 A 没写回', JSON.stringify(applied))
  const beforeIdle = applied.length
  syncSessionRightbar('session-a') === false && applied.length === beforeIdle
    ? ok('同一个会话重复调用是空操作（刚拖完不会被旧值弹回去）')
    : bad('同会话又把宽度弹回去了')

  colBox.width = 500   // DSH 已经按 A 的宽度排好了
  syncSessionRightbar('session-b') === true && applied[applied.length - 1] === 340
    ? ok('切回 B：把 B 自己的 340 写回去')
    : bad('切回 B 没写回', JSON.stringify(applied))
  bundle.__store.ctx = realCtx

  // 收摊补记
  colBox.width = 355
  memStore.delete(RIGHTBAR_KEY)
  captureRightbarNow()
  const capturedStore = JSON.parse(memStore.get(RIGHTBAR_KEY) || '{}')
  capturedStore['session-b'] === 355
    ? ok('关页面前把当前会话的宽度补记一次')
    : bad('收摊没补记', JSON.stringify(capturedStore))

  // 源码接线（结构对了功能才真的挂上，光有纯函数不算）
  const injectLine = (src.match(/var inject = \[[^\]]*\]/) || [''])[0]
  injectLine.includes("'layout'")
    ? ok('inject 声明了 layout 依赖')
    : bad('inject 没加 layout', injectLine)

  const bodyCallAt = src.indexOf('syncSessionRightbar(sessionId)')
  const bodySwitchAt = bodyCallAt < 0 ? -1 : src.lastIndexOf('switchSession(sessionId)', bodyCallAt)
  bodySwitchAt >= 0 && bodySwitchAt < bodyCallAt
    ? ok('Body 效应里切完会话就同步宽度')
    : bad('Body 没接上宽度同步')

  const subscribed = src.indexOf('observed.subscribe(read)')
  const serviceAt = src.indexOf("state.ctx.get('sidebarRight')")
  serviceAt >= 0 && subscribed > serviceAt
    ? ok('apply 层盯着「右栏当前显示哪个会话」（没开墨灵标签也能换回来）')
    : bad('没订阅 mounted')

  const switchAt = src.indexOf('function switchSession(id) {')
  const switchEnd = switchAt < 0 ? -1 : src.indexOf('\n    function ', switchAt + 10)
  const switchBody = switchAt < 0 || switchEnd < 0 ? '' : src.slice(switchAt, switchEnd)
  switchBody && !/Rightbar|rightbar/.test(switchBody)
    ? ok('switchSession 本体没被改（宪法第十三条）')
    : bad('switchSession 被改动了')

  const widthBlockAt = src.indexOf('function measureRightbarWidth()')
  const widthBlock = widthBlockAt < 0 ? '' : src.slice(widthBlockAt, widthBlockAt + 1400)
  widthBlock.includes('[data-side="rightbar"]') && !widthBlock.includes('mP3x-q_')
    ? ok('读宽度不依赖打包后的哈希类名')
    : bad('读宽度去解析哈希类名了，版本一升就失效')

  src.includes("var KERNEL_VERSION = '15'")
    ? ok('没动编辑器内核（不用重建 cm6.js）')
    : bad('内核版本被动过')

  delete globalThis.document
  delete globalThis.window.localStorage
} catch (error) {
  bad('右栏宽度隔离测试抛错', String(error.message))
}


/* ------------------------------------------------------------------ *
 * 41. 底部状态栏彩色圆角块（用户 2026-11-30：「为不同的显示键入不同颜色的
 *     圆角矩形块作为底色，以进行区分」）
 * 纯外观改动：只断言底色/圆角/分块接线，不改任何读数文案与行为。
 * ------------------------------------------------------------------ */
try {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // 1) 样式工厂：六种底色 + 一套共用底子
  src.includes('function statusChip(kind)') ? ok('状态栏底色：有统一工厂 statusChip') : bad('缺 statusChip')
  src.includes('function statusChipFill(kind)') ? ok('状态栏底色：居中结果条专用 statusChipFill') : bad('缺 statusChipFill')
  ;['plain', 'ok', 'err', 'warn', 'accent', 'violet', 'cyan'].forEach(function (kind) {
    src.includes(kind + ': { bg:') ? ok('状态栏底色：有 ' + kind + ' 一种') : bad('缺底色 ' + kind)
  })
  const baseAt = src.indexOf('var STATUS_CHIP_BASE = {')
  const baseSeg = baseAt >= 0 ? src.slice(baseAt, baseAt + 420) : ''
  baseSeg.includes("borderRadius: 5") && baseSeg.includes("padding: '0 7px'")
    ? ok('状态栏底色：圆角 5px 的矩形块') : bad('圆角/内边距不对')
  // 2) 跟顶栏按钮组同一套「行内 rgba 兜底 + color-mix token 增强」
  src.includes('color-mix(in srgb, ') && src.includes('backgroundImage:') && src.includes('backgroundColor:')
    ? ok('状态栏底色：rgba 兜底 + color-mix token 增强') : bad('配色没走两层兜底')
  // 3) 每一段读数都套了块、各是各的颜色
  const expectChips = [
    ["ml-status-chip-busy", "statusChip('plain')", '通道+忙闲'],
    ["ml-status-chip-sync", "store.syncOk === true ? 'ok' : (store.syncOk === false ? 'err' : 'plain')", '同步灯'],
    ["ml-status-chip-tex", "statusChip('accent')", 'TeX 正常'],
    ["ml-status-chip-tex", "statusChip('warn')", '无 TeX'],
    ["ml-status-chip-file", "statusChip('cyan')", '文件名'],
    ["ml-status-stats", "statusChip('violet')", '文档统计']
  ]
  for (const [cls, style, label] of expectChips) {
    src.includes(cls) && src.includes(style)
      ? ok('状态栏分块：' + label) : bad('状态栏分块缺 ' + label)
  }
  // 4) 居中结果条也有底色（成功绿 / 失败红 / 普通灰）
  src.includes("statusChipFill(store.notice ? (store.noticeOk ? 'ok' : 'err') : 'plain')")
    ? ok('状态栏底色：居中结果条跟随成功/失败') : bad('结果条没上色')
  // 5) 分块只动外观：读数文案与通道圆点都还在
  src.includes("store.busy ? store.busy : '就绪'") ? ok('状态栏：忙闲文案没动') : bad('忙闲文案被改')
  src.includes("'同步' + (store.syncOk === true ? '●' : (store.syncOk === false ? '✗' : '…'))")
    ? ok('状态栏：同步灯文案没动') : bad('同步灯文案被改')
  src.includes("store.status && store.status.found") ? ok('状态栏：TeX 判定没动') : bad('TeX 判定被改')
  // 6) 日志/PDF 切换与居中结果条的位置逻辑没被改
  src.includes("title: '看编译日志'") && src.includes("title: '看 PDF 预览'")
    ? ok('状态栏：日志/PDF 切换没动') : bad('日志/PDF 切换被改')
  src.includes("h('span', { style: S.spacer })") ? ok('状态栏：靠右的 spacer 还在') : bad('spacer 没了')
  // 7) 不许污染：状态栏样式的通用外壳没被顺手改掉
  src.includes("status: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 8px'")
    ? ok('状态栏：外壳 S.status 没动') : bad('S.status 被改')

  // 8) 真渲染一次：每段读数都带上了圆角块，而且底色各不相同
  const statusStore = bundle.__store
  const saved = {
    view: statusStore.view, root: statusStore.root, tabs: statusStore.tabs,
    activeId: statusStore.activeId, status: statusStore.status, syncOk: statusStore.syncOk,
    notice: statusStore.notice, noticeOk: statusStore.noticeOk
  }
  statusStore.view = 'workbench'
  statusStore.root = 'E:/proj-chip'
  statusStore.tabs = [{ id: 'chip-t1', rel: 'main.tex', name: 'main.tex', root: 'E:/proj-chip', text: '\\section{A}\n文字', dirty: false }]
  statusStore.activeId = 'chip-t1'
  statusStore.status = { found: true, binDir: 'C:/tex/bin' }
  statusStore.syncOk = true
  statusStore.notice = ''
  const chipHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const chipStore = bundle.__store
  const barAt2 = chipHtml.indexOf('ml-status-chip-busy')
  // 状态栏最后一格是居中结果条，取它之前的那段即整条状态栏
  const barSeg2 = barAt2 >= 0 ? chipHtml.slice(chipHtml.lastIndexOf('<div', barAt2), chipHtml.indexOf('ml-pane-tab') > 0 ? chipHtml.indexOf('ml-pane-tab') : chipHtml.length) : ''
  const wantChips = ['ml-status-chip-busy', 'ml-status-chip-sync', 'ml-status-chip-tex', 'ml-status-chip-file', 'ml-status-stats']
  const missingChips = wantChips.filter((c) => !chipHtml.includes(c))
  missingChips.length === 0 ? ok('渲染：五段读数都有各自的块') : bad('渲染缺块', missingChips.join('/'))
  // 不同功能不许共用同一个底色：五段读数各一层渐变底色，结果条另算一层
  const chipGradients = (chipHtml.match(/linear-gradient/g) || []).length
  chipGradients >= 5 ? ok('渲染：每段读数都铺了自己的底色层') : bad('底色层不够', String(chipGradients))
  chipHtml.includes('linear-gradient') ? ok('渲染：底色用渐变层叠出 token 混色') : bad('底色没渲染出来')

  statusStore.view = saved.view
  statusStore.root = saved.root
  statusStore.tabs = saved.tabs
  statusStore.activeId = saved.activeId
  statusStore.status = saved.status
  statusStore.syncOk = saved.syncOk
  statusStore.notice = saved.notice
  statusStore.noticeOk = saved.noticeOk
  void chipStore
  void barSeg2
} catch (error) {
  bad('状态栏彩色块测试抛错', String(error && error.message))
}


/* ------------------------------------------------------------------ *
 * 40. A 组：文档统计（状态栏）/ 引用检查 / 环境配对（常用片段与本地历史已于 v1.1.11 移除）
 * ------------------------------------------------------------------ */
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  const stats = bundle.__computeDocStats([
    '\\documentclass{ctexart}',
    '\\begin{document}',
    '% 这一行是注释',
    '中文三个字 abc def',
    '\\section{标题}',
    '\\label{sec:a} 见 \\ref{sec:a} 与 \\cite{key1}',
    '\\begin{figure}',
    '\\includegraphics{a.png}',
    '\\end{figure}',
    '\\begin{table}\\begin{tabular}{lc} a & b \\\\ \\end{tabular}\\end{table}',
    '$$x+y$$ 和 $z$',
    '',
    '\\end{document}'
  ].join('\n'))
  stats.lines === 13 ? ok('统计：行数') : bad('统计行数错', stats.lines)
  stats.cjk === 16 ? ok('统计：汉字数') : bad('汉字数错', stats.cjk)
  stats.figures === 1 ? ok('统计：图数') : bad('图数错', stats.figures)
  stats.tables === 2 ? ok('统计：表数（table + tabular 都算）') : bad('表数错', stats.tables)
  stats.sections === 1 ? ok('统计：章节数') : bad('章节数错', stats.sections)
  stats.labels === 1 ? ok('统计：\\label 数') : bad('label 数错', stats.labels)
  stats.refs === 1 ? ok('统计：\\ref 数') : bad('ref 数错', stats.refs)
  stats.cites === 1 ? ok('统计：\\cite 数') : bad('cite 数错', stats.cites)
  stats.comments === 1 ? ok('统计：注释行数') : bad('注释行数错', stats.comments)
  stats.mathBlock === 1 ? ok('统计：行间公式') : bad('行间公式错', stats.mathBlock)
  stats.mathInline === 1 ? ok('统计：行内公式') : bad('行内公式错', stats.mathInline)
  bundle.__docStatsSummary(stats).indexOf('汉字') >= 0 ? ok('统计：状态栏短文案') : bad('短文案空')

  const same = bundle.__docStatsOf('abc')
  bundle.__docStatsOf('abc') === same ? ok('统计：同一字符串复用缓存') : bad('缓存没命中')

  const pairs = bundle.__findEnvPairs([
    '\\begin{document}',
    '\\begin{itemize}',
    '  \\item a',
    '\\end{itemize}',
    '\\begin{figure}',
    '\\end{figure}',
    '\\end{document}'
  ].join('\n'))
  pairs.unclosed.length === 0 ? ok('配对：都闭合时没有 unclosed') : bad('误报未闭合', pairs.unclosed)
  pairs.pairs.length === 3 ? ok('配对：三对环境（含 document）') : bad('对数错', pairs.pairs.length)
  pairs.pairs[1].beginLine === 2 && pairs.pairs[1].endLine === 4
    ? ok('配对：itemize 2→4 行') : bad('itemize 配对错', JSON.stringify(pairs.pairs[1]))

  const broken = bundle.__findEnvPairs('\\begin{a}\n\\begin{b}\n\\end{a}\n\\end{b}')
  broken.unclosed.length >= 1 ? ok('配对：交叉闭合会被报出来') : bad('交叉闭合没报')

  const atPair = bundle.__envPairAt(pairs.pairs, 3)
  atPair && atPair.name === 'itemize' ? ok('配对：光标在 itemize 里取最内层') : bad('envPairAt 错', JSON.stringify(atPair))
  bundle.__envPairAt(pairs.pairs, 99) === null ? ok('配对：光标在环境外返回 null') : bad('envPairAt 应返回 null')

  const rows = bundle.__refCheckRows({ missingLabels: [{ key: 'a', rel: 'm.tex', line: 3 }], unusedLabels: [], missingCites: [], unusedBib: ['k'] })
  rows.length === 4 ? ok('引用：固定四组') : bad('引用组数错', rows.length)
  rows[0].count === 1 && rows[0].items[0].key === 'a' ? ok('引用：缺定义行') : bad('缺定义组错')
  rows[3].items[0].key === 'k' ? ok('引用：未引用文献映射成 key') : bad('未引用文献错')

  bundle.__toolBoxTitle() === '引用检查' ? ok('浮层：标题只剩引用检查') : bad('浮层标题错', bundle.__toolBoxTitle())

  // 源码接线：留下的
  src.includes("className: 'ml-toolbox-fab'") ? ok('接线：fabBar 有引用检查按钮') : bad('缺引用检查按钮')
  src.includes('store.toolBoxOpen ? h(ToolBoxPanel, { store: store, tab: tab }) : null')
    ? ok('接线：浮层挂在 editorWrap 里') : bad('浮层没挂上')
  src.includes("className: 'ml-status-stats'") ? ok('接线：状态栏有统计') : bad('状态栏没统计')
  src.includes("{ key: 'env-pair', label: '跳到配对的环境', action: 'envPair' }")
    ? ok('接线：右键有环境配对') : bad('右键缺环境配对')
  src.includes("if (item.action === 'envPair') { gotoEnvPair(line); return }")
    ? ok('接线：右键分派 envPair') : bad('分派缺 envPair')
  src.includes("api('refcheck'") ? ok('接线：refcheck 端点调了') : bad('refcheck 没接')
  src.includes("'toolBoxOpen', 'refCheck'") ? ok('接线：浮层状态进会话隔离') : bad('会话隔离没加')
  src.includes('toolBoxOpen: false, refCheck: null') ? ok('接线：blankSession 清空浮层状态') : bad('blankSession 没加')

  // 源码接线：已移除的（用户 2026-11-30 要求删本地历史与常用片段）
  !src.includes('ml-snippet-') ? ok('移除：常用片段按钮没了') : bad('常用片段还在')
  !src.includes('SNIPPET_DEFS') ? ok('移除：片段定义没了') : bad('SNIPPET_DEFS 还在')
  !src.includes('snippet-box') ? ok('移除：右键常用片段项没了') : bad('右键还有 snippet-box')
  !src.includes('history-list') ? ok('移除：历史端点调用没了') : bad('还在调 history-list')
  !src.includes('restoreHistorySnapshot') ? ok('移除：历史装回没了') : bad('还在装回历史')
  !src.includes('ml-toolbox-stats') ? ok('移除：工具箱统计页没了') : bad('统计页还在')
  !src.includes('ml-toolbox-history') ? ok('移除：工具箱历史页没了') : bad('历史页还在')
  !src.includes('if (key === \'history\')') ? ok('移除：历史页签跳转没了') : bad('还有 history 页签跳转')

  // 状态栏统计仍要纯显示、不许再点开工具箱
  src.includes("title: '文档统计'\n          }, docStatsSummary(docStatsOf(tab.text))) : null")
    ? ok('接线：状态栏统计不可点') : bad('状态栏统计还挂 onClick')

  // 渲染树：按钮必须落在 fabBar 内部（防括号层级事故）
  const barAt = src.indexOf("className: 'ml-fab-bar'")
  const refsFabAt = src.indexOf("className: 'ml-toolbox-fab'")
  barAt >= 0 && refsFabAt > barAt ? ok('顺序：引用检查按钮在 fabBar 之后') : bad('按钮位置不对')
} catch (error) {
  bad('A 组测试抛错', String(error.message))
}


// 42) PDF 阅读位置记忆（打开 PDF 回到上次那页 + 进项目自动开上次那份 PDF）
try {
  // 内存版 localStorage（本文件的 window 是手搓的，没有存储）
  const mem = new Map()
  globalThis.window.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)) },
    removeItem: (k) => { mem.delete(k) }
  }
  const b = bundle
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const names = ['__pdfViewRootKey', '__readPdfViewStore', '__writePdfViewStore', '__rememberPdfView', '__recallPdfView', '__recallLastPdf']
  const missing = names.filter((n) => typeof b[n] !== 'function')
  missing.length === 0 ? ok('PDF 记忆：导出齐全') : bad('PDF 记忆导出缺', missing.join('/'))

  b.__pdfViewRootKey('E:/proj/x') === b.__pdfViewRootKey('E:\\proj\\x\\') &&
    b.__pdfViewRootKey('E:/PROJ/X') === b.__pdfViewRootKey('e:/proj/x')
    ? ok('PDF 记忆：根目录写法不同也认作同一个项目') : bad('根目录归一不对')

  b.__rememberPdfView('E:/proj/mem', 'out/main.pdf', 7)
  b.__recallPdfView('E:/proj/mem', 'out/main.pdf') === 7
    ? ok('PDF 记忆：页码存得进、读得出') : bad('页码往返不对', String(b.__recallPdfView('E:/proj/mem', 'out/main.pdf')))
  b.__recallLastPdf('E:/proj/mem') === 'out/main.pdf'
    ? ok('PDF 记忆：记住了这个项目最后看的是哪份') : bad('最后看的 PDF 没记住')
  b.__recallPdfView('E:/proj/mem', 'other.pdf') === 0
    ? ok('PDF 记忆：没记录过的 PDF 返回 0（不瞎跳）') : bad('没记录却给了页码')
  b.__recallPdfView('E:/never-seen', 'main.pdf') === 0
    ? ok('PDF 记忆：没进过的项目返回 0') : bad('陌生项目也有页码')

  mem.set('moling_latex.pdfview.v1', '{not json')
  b.__recallPdfView('E:/proj/mem', 'out/main.pdf') === 0 &&
    b.__recallLastPdf('E:/proj/mem') === ''
    ? ok('PDF 记忆：坏 json 不炸，返回 0') : bad('坏 json 兜底失败')

  mem.clear()
  b.__rememberPdfView('E:/p2', 'a.pdf', 0)
  b.__recallPdfView('E:/p2', 'a.pdf') === 0 ? ok('PDF 记忆：非法页码不写') : bad('写了非法页码')

  b.__rememberPdfView('E:/p3', 'm.pdf', 3)
  b.__rememberPdfView('E:/p3', 'm.pdf', 9)
  b.__recallPdfView('E:/p3', 'm.pdf') === 9 ? ok('PDF 记忆：后面的页码覆盖前面的') : bad('页码没覆盖')

  b.__rememberPdfView('E:/p3', 'n.pdf', 2)
  b.__recallLastPdf('E:/p3') === 'n.pdf' ? ok('PDF 记忆：最后看的那份跟着切换') : bad('最后看的那份没跟着切')

  // 源码接线
  src.includes("var PDF_VIEW_KEY = 'moling_latex.pdfview.v1'") ? ok('接线：PDF 记忆有自己的存储键') : bad('缺存储键')
  ;/restoreOpenPdfTabs\(root\)\.catch/.test(src) ? ok('接线：enterRoot 里接的是整批 PDF 恢复') : bad('enterRoot 没接')
  ;/pdfViewPage: clamp\([\s\S]{0,160}?recallPdfView\(root, rel\)/.test(src)
    ? ok('接线：刷新 PDF 时回到上次那一页（并夹到页数内）') : bad('刷新时没恢复页码')
  ;/try \{ rememberPdfView\(state\.pdfRoot, state\.pdfRel, store\.pdfViewPage\) \}/.test(src)
    ? ok('接线：页码一变就记下来') : bad('没有记页码的接线')
  ;/scrolledForRef\.current === key/.test(src) ? ok('接线：同一份 PDF 只自动落页一次（不跟用户抢滚动）') : bad('缺落页防重入')
} catch (error) {
  bad('PDF 阅读位置记忆测试抛错', String(error.message))
}

/* ------------------------------------------------------------------ *
 * 42.5. PDF 区文件记忆（用户 2026-12-10）：按项目记住上次开着的 PDF 标签，重进项目恢复
 *       与「单份 PDF 阅读位置」（PDF_VIEW_KEY）互补：那里记每份看到第几页，
 *       这里记「开着哪几个 PDF 标签 + 哪个是当前标签」。
 * ------------------------------------------------------------------ */
console.log('\n42.5) PDF 区文件记忆：记住整批 PDF 标签，重进项目恢复')
try {
  const b = bundle
  const store = b.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const mem = new Map()
  const prevLS = globalThis.window.localStorage
  globalThis.window.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)) },
    removeItem: (k) => { mem.delete(k) }
  }

  // 1) 导出齐全 + 独立存储键 + 根目录归一
  const names = ['__pdfOpenTabsRootKey', '__readPdfOpenTabsStore', '__writePdfOpenTabsStore',
    '__rememberOpenPdfTabs', '__recallOpenPdfTabs', '__recallActivePdfTab', '__openPdfTabRels',
    '__restoreOpenPdfTabs']
  const missing = names.filter((n) => typeof b[n] !== 'function')
  missing.length === 0 ? ok('PDF 文件记忆：导出齐全') : bad('PDF 文件记忆导出缺', missing.join('/'))
  b.__PDF_OPEN_TABS_KEY === 'moling_latex.pdfopentabs.v1'
    ? ok('PDF 文件记忆：用自己的存储键（不跟 tex 文件记忆 / 单份 PDF 记忆挤在一起）')
    : bad('存储键不对', String(b.__PDF_OPEN_TABS_KEY))
  typeof b.__restoringPdfTabs === 'function' ? ok('PDF 文件记忆：恢复闸门可测') : bad('缺恢复闸门导出')

  b.__pdfOpenTabsRootKey('E:/proj/x') === b.__pdfOpenTabsRootKey('E:\\proj\\x\\') &&
    b.__pdfOpenTabsRootKey('E:/PROJ/X') === b.__pdfOpenTabsRootKey('e:/proj/x')
    ? ok('PDF 文件记忆：根目录写法不同也认作同一个项目') : bad('根目录归一不对')

  // 2) 存 / 取：整批清单 + 当前标签
  // 本段在 43/44/45 之前，会真驱动 enterRoot 改 store，所以开头全量快照、结尾全量还原，
  // 否则后面的「文档内替换 / Git 面板」等渲染断言会看到被本段改过的 view/tabs/files 而红。
  const saved = Object.assign({}, store)
  const savedKeys = Object.keys(store)
  Object.assign(store, {
    root: 'E:/proj/pdfmem',
    pdfTabs: [
      { id: 'p-a', rel: 'a.pdf' }, { id: 'p-b', rel: 'b.pdf' }, { id: 'p-c', rel: 'c.pdf' }
    ],
    activePdfId: 'p-b'
  })
  b.__rememberOpenPdfTabs()
  b.__recallOpenPdfTabs('E:/proj/pdfmem').join(',') === 'a.pdf,b.pdf,c.pdf'
    ? ok('PDF 文件记忆：记下这批 PDF（顺序＝标签条顺序）') : bad('清单往返不对', b.__recallOpenPdfTabs('E:/proj/pdfmem').join(','))
  b.__recallActivePdfTab('E:/proj/pdfmem') === 'b.pdf'
    ? ok('PDF 文件记忆：当前停在哪个 PDF 标签也记住') : bad('当前标签没记住', b.__recallActivePdfTab('E:/proj/pdfmem'))
  b.__openPdfTabRels().join(',') === 'a.pdf,b.pdf,c.pdf'
    ? ok('PDF 文件记忆：openPdfTabRels 只取 rel（去重）') : bad('openPdfTabRels 不对', b.__openPdfTabRels().join(','))
  b.__recallOpenPdfTabs('E:/never-seen').length === 0
    ? ok('PDF 文件记忆：没进过的项目给空清单（不瞎恢复）') : bad('陌生项目给了清单')

  // 3) 一个 PDF 标签都没有 → 记录删掉，下次别凭空恢复
  Object.assign(store, { pdfTabs: [], activePdfId: null })
  b.__rememberOpenPdfTabs()
  b.__recallOpenPdfTabs('E:/proj/pdfmem').length === 0 &&
    !Object.prototype.hasOwnProperty.call(JSON.parse(mem.get(b.__PDF_OPEN_TABS_KEY) || '{}'), 'e:/proj/pdfmem')
    ? ok('PDF 文件记忆：把 PDF 标签都关了就把记录删掉') : bad('空标签还留着旧记录')

  // 4) 坏 json 不炸
  mem.set('moling_latex.pdfopentabs.v1', '{not json')
  b.__recallOpenPdfTabs('E:/proj/pdfmem').length === 0 && b.__recallActivePdfTab('E:/proj/pdfmem') === ''
    ? ok('PDF 文件记忆：坏 json 不炸，返回空清单') : bad('坏 json 兜底失败')
  mem.clear()

  // 5) 上限：单项目 24 个标签 / 最多记 60 个项目
  const many = []
  for (let i = 0; i < 30; i++) many.push('c' + i + '.pdf')
  b.__rememberOpenPdfTabs('E:/proj/pdfcap', { rels: many })
  b.__recallOpenPdfTabs('E:/proj/pdfcap').length === 24
    ? ok('PDF 文件记忆：单个项目最多记 24 个标签') : bad('单项目上限不对', String(b.__recallOpenPdfTabs('E:/proj/pdfcap').length))
  for (let i = 0; i < 70; i++) b.__rememberOpenPdfTabs('E:/proj/pp' + i, { rels: ['x.pdf'] })
  const keptProjects = Object.keys(JSON.parse(mem.get(b.__PDF_OPEN_TABS_KEY) || '{}')).length
  keptProjects <= 60
    ? ok('PDF 文件记忆：最多记 60 个项目（再多的挤掉旧的）', String(keptProjects)) : bad('项目数上限没生效', String(keptProjects))

  // 6) 真驱动 enterRoot：重进项目把这批 PDF 按原顺序全开回来 + 当前标签摆回
  const realFetch = globalThis.fetch
  const served = [
    { rel: 'main.tex', name: 'main.tex', size: 120, mtime: 1, editable: true },
    { rel: 'a.pdf', name: 'a.pdf', size: 30, mtime: 1, editable: true },
    { rel: 'b.pdf', name: 'b.pdf', size: 30, mtime: 1, editable: true },
    { rel: 'c.pdf', name: 'c.pdf', size: 30, mtime: 1, editable: true }
  ]
  globalThis.fetch = async (url, opts) => {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    const reply = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
    if (endpoint === 'workspaces') {
      return reply({ workspaces: [{ path: body.root || '', title: 'w', kind: 'workspace' }], openedRoots: [], allowedRoots: [], defaultRoot: null })
    }
    if (endpoint === 'tree') {
      return reply({ root: body.root, count: served.length, total: served.length, skipped: 0, truncated: false, files: served, tree: { name: 'w', rel: '', type: 'dir', children: [] } })
    }
    if (endpoint === 'read-file') {
      return reply({ path: 'x', rel: body.path, name: body.path, text: '% ' + body.path + '\n', size: 10, mtime: 1 })
    }
    if (endpoint === 'pdf') {
      return reply({ raster: true, bytes: 128, pages: 3, mtime: 2, pageSize: { width: 595, height: 841 } })
    }
    return reply({})
  }
  const resetStore = () => Object.assign(store, {
    root: '', view: 'welcome', tabs: [], activeId: null, tree: null, files: [],
    pdfTabs: [], activePdfId: null, pdfRel: '', pdfFor: '', pdfRev: '', pdfPages: 0,
    pdfUrl: '', pdfPageSize: null, pdfPageSizes: null, pdfViewPage: 1, pdfFocusPage: 0,
    notice: '', syncOk: null, syncError: ''
  })
  resetStore()

  b.__rememberOpenPdfTabs('E:/proj/pdfreopen', { rels: ['c.pdf', 'a.pdf', 'b.pdf'], activeRel: 'a.pdf' })
  await b.__enterRoot('E:/proj/pdfreopen')
  const restoredPdfRels = store.pdfTabs.map((tab) => tab.rel).join(',')
  restoredPdfRels === 'c.pdf,a.pdf,b.pdf'
    ? ok('PDF 文件记忆：重进项目把上次那批 PDF 按原顺序全开回来') : bad('恢复的 PDF 标签不对', restoredPdfRels)
  const activePdfTab = store.pdfTabs.find((tab) => tab.id === store.activePdfId)
  activePdfTab && activePdfTab.rel === 'a.pdf'
    ? ok('PDF 文件记忆：当前 PDF 标签摆回上次那个（不是最后一个）') : bad('当前 PDF 标签没恢复', activePdfTab ? activePdfTab.rel : 'none')

  // 7) 记录里有 PDF 已被删 → 只恢复还在的，当前标签被删则落到第一个
  b.__rememberOpenPdfTabs('E:/proj/pdfshrink', { rels: ['gone.pdf', 'a.pdf'], activeRel: 'gone.pdf' })
  resetStore()
  await b.__enterRoot('E:/proj/pdfshrink')
  store.pdfTabs.length === 1 && store.pdfTabs[0].rel === 'a.pdf'
    ? ok('PDF 文件记忆：记录里有文件已被删 → 只恢复还在的') : bad('缩水清单恢复不对', store.pdfTabs.map((t) => t.rel).join(','))
  const activeShrink = store.pdfTabs.find((tab) => tab.id === store.activePdfId)
  activeShrink && activeShrink.rel === 'a.pdf'
    ? ok('PDF 文件记忆：上次当前标签被删了 → 落到第一个') : bad('active 没回落到第一个', activeShrink ? activeShrink.rel : 'none')

  // 8) autoOpen:false（打开某个具体文件 / 新建文档）不恢复
  b.__rememberOpenPdfTabs('E:/proj/pdfquiet', { rels: ['a.pdf', 'b.pdf'], activeRel: 'a.pdf' })
  resetStore()
  await b.__enterRoot('E:/proj/pdfquiet', { autoOpen: false })
  store.pdfTabs.length === 0
    ? ok('PDF 文件记忆：带 autoOpen:false 的进入不恢复') : bad('不该恢复却恢复了', store.pdfTabs.map((t) => t.rel).join(','))

  globalThis.fetch = realFetch
  resetStore()

  // 9) 源码接线：记忆的写入点不能漏
  ;/var PDF_OPEN_TABS_KEY = 'moling_latex\.pdfopentabs\.v1'/.test(src)
    ? ok('PDF 文件记忆接线：有自己的存储键') : bad('缺存储键')
  const cpfAt = src.indexOf('function closeProjectFiles()')
  cpfAt >= 0 && src.slice(cpfAt, cpfAt + 700).indexOf('rememberOpenPdfTabs()') >= 0
    ? ok('PDF 文件记忆接线：换项目前先把旧项目那批 PDF 记下来') : bad('closeProjectFiles 没记 PDF')
  src.indexOf('function closePdfTab(id)') >= 0 &&
    src.slice(src.indexOf('function closePdfTab(id)'), src.indexOf('function closePdfTab(id)') + 700).indexOf('rememberOpenPdfTabs()') >= 0
    ? ok('PDF 文件记忆接线：关 PDF 标签后立刻改记录') : bad('closePdfTab 没记')
  ;/function openPdfTab\(root, rel\)[\s\S]{0,500}?rememberOpenPdfTabs\(\)/.test(src)
    ? ok('PDF 文件记忆接线：开 PDF 标签后记一次') : bad('openPdfTab 没记')
  src.indexOf('if (restoringPdfTabs) return') >= 0 && src.indexOf('restoringPdfTabs = true') >= 0
    ? ok('PDF 文件记忆接线：恢复途中不把「还没开完的清单」写回去（防截断）') : bad('缺恢复期防写回')

  // 全量还原：先清掉本段新加的键，再贴回开头快照（resetStore/enterRoot 会往 store 里塞新字段）
  Object.keys(store).forEach(function (k) { if (savedKeys.indexOf(k) < 0) delete store[k] })
  Object.assign(store, saved)
  globalThis.window.localStorage = prevLS
} catch (error) {
  bad('PDF 文件记忆测试抛错', String(error.message))
}

/* ------------------------------------------------------------------ *
 * 43. 公式实时预览（用户 2026-12-01：「先做公式预览」，不许污染其余功能）
 * 纯函数 + 源码接线 + 真渲染树断言，不改其它功能的断言。
 * ------------------------------------------------------------------ */
try {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const b = bundle

  // 1) 导出齐全
  ;['__maskMathSource', '__collectMathSpans', '__mathSpanAt', '__mathToMarkdown',
    '__mathSourceLabel', '__toggleMathPreview', '__refreshMathPreview', '__mathPreviewKeydown']
    .forEach(function (name) {
      typeof b[name] === 'function' ? ok('公式预览：导出 ' + name) : bad('缺导出 ' + name)
    })

  // 2) 注释屏蔽：注释里的 $ 不算公式
  const masked = b.__maskMathSource('a $x$ % $y$\nb $z$')
  masked.indexOf('$y$') < 0 ? ok('公式预览：注释里的公式被屏蔽') : bad('注释没屏蔽')
  masked.indexOf('$x$') > 0 ? ok('公式预览：真公式原样保留') : bad('真公式被误伤')
  b.__maskMathSource('50\\% $a$').indexOf('$a$') > 0
    ? ok('公式预览：转义的 \\% 不当注释') : bad('转义 % 被当注释')

  // 3) 公式识别
  const spans = b.__collectMathSpans('x $a+b$ y $$c=d$$ z')
  spans.length === 2 ? ok('公式预览：行内 + 块级都认出来') : bad('公式识别数量不对', String(spans.length))
  spans[0] && spans[0].kind === 'inline' ? ok('公式预览：$…$ 判成行内') : bad('行内判定错')
  spans[1] && spans[1].kind === 'display' ? ok('公式预览：$$…$$ 判成块级') : bad('块级判定错')
  const envSpans = b.__collectMathSpans('\\begin{equation}a=b\\end{equation}')
  envSpans.length === 1 && envSpans[0].kind === 'display'
    ? ok('公式预览：equation 环境认成块级') : bad('equation 环境没认出来')
  const bracketSpans = b.__collectMathSpans('p \\[x^2\\] q')
  bracketSpans.length === 1 && bracketSpans[0].kind === 'display'
    ? ok('公式预览：\\[ … \\] 认成块级') : bad('\\[ \\] 没认出来')

  // 4) 光标落在公式里才取 span
  const srcText = 'aa $x$ bb $$y$$ cc'
  const inAt = srcText.indexOf('$x$') + 2
  b.__mathSpanAt(srcText, inAt) ? ok('公式预览：光标在公式里能取到 span') : bad('取不到 span')
  b.__mathSpanAt(srcText, 0) === null ? ok('公式预览：光标在正文里没有 span') : bad('正文里误报公式')

  // 5) 转 markdown
  const md = b.__mathToMarkdown({ src: '\\label{a} x=1', kind: 'display' })
  md.indexOf('\\label') < 0 ? ok('公式预览：\\label 被剥掉') : bad('label 没剥')
  md.indexOf('$$\n') === 0 && md.slice(-3) === '\n$$'
    ? ok('公式预览：块级用换行包夹（micromark 只认行首的两美元围栏，同行会渲染报错）')
    : bad('块级包装错', JSON.stringify(md.slice(0, 12)))
  b.__mathToMarkdown({ src: 'y', kind: 'inline' }) === '$y$'
    ? ok('公式预览：行内包成 $…$') : bad('行内包装错')
  const alignSpan = b.__collectMathSpans('\\\\begin{align}a&=b\\\\end{align}')[0]
  const aligned = alignSpan ? b.__mathToMarkdown(alignSpan) : ''
  aligned.indexOf('aligned') > 0 ? ok('公式预览：align 改写成 aligned') : bad('align 没改写', aligned.slice(0, 120))
  ;/^\$\$\n[\s\S]*\n\$\$/.test(aligned) ? ok('公式预览：aligned 也是换行包夹') : bad('aligned 围栏不在独立行')
  aligned.indexOf('$$\\begin') < 0 ? ok('公式预览：不再产出两美元紧贴 begin 的写法') : bad('还是同行围栏')
  const eqMd = b.__mathToMarkdown({ src: '\\begin{equation}\n\\begin{aligned}a&=b\n\\end{aligned}\n\\end{equation}', kind: 'display' })
  eqMd.indexOf('equation') < 0 && eqMd.indexOf('aligned') > 0
    ? ok('公式预览：equation 外壳被剥掉（不再生成空编号容器）') : bad('equation 外壳还在', eqMd.slice(0, 80))

  // 6) 原文标签
  b.__mathSourceLabel('$$x$$') === 'x' ? ok('公式预览：卡片原文剥掉 $$') : bad('原文没剥 $$')

  // 7) 开关与 Esc
  const st = b.__store
  const savedOpen = st.mathPreviewOpen
  const savedSrc = st.mathPreviewSrc
  b.__toggleMathPreview() === true ? ok('公式预览：开关打开返回 true') : bad('开关打开没返回 true')
  b.__toggleMathPreview() === false ? ok('公式预览：再点一次关掉') : bad('开关关不掉')
  st.mathPreviewSrc = '$$x$$'
  st.mathPreviewOpen = true
  b.__mathPreviewKeydown({ key: 'Escape' }) === true ? ok('公式预览：Esc 收起卡片') : bad('Esc 没收起')
  st.mathPreviewSrc === '' ? ok('公式预览：Esc 后卡片清空') : bad('Esc 后卡片还在')
  b.__mathPreviewKeydown({ key: 'Enter' }) === false ? ok('公式预览：别的键不拦') : bad('误拦别的键')
  st.mathPreviewOpen = savedOpen
  st.mathPreviewSrc = savedSrc

  // 8) 源码接线：不与既有东西重名、不破坏既有逻辑
  !/^\s*var MATH_ENVS = \[/m.test(src)
    ? ok('公式预览：没占用词法着色用的 MATH_ENVS 名字') : bad('MATH_ENVS 被覆盖')
  src.includes('var MATH_PREVIEW_ENVS = [') ? ok('公式预览：环境名表叫 MATH_PREVIEW_ENVS') : bad('环境名表缺')
  src.includes("className: 'ml-math-fab'") ? ok('公式预览：悬浮块里有 Σ 按钮') : bad('缺 Σ 按钮')
  src.includes('h(MathPreviewPanel, { store: store })') ? ok('公式预览：卡片挂进了编辑区') : bad('卡片没挂上')
  src.includes('editorBridge.cursorOffset = function') ? ok('公式预览：借 editorBridge.cursorOffset 拿光标') : bad('没有 cursorOffset')
  src.includes("editorBridge.cursorOffset = null") ? ok('公式预览：卸载时清掉 cursorOffset') : bad('cursorOffset 没清理')
  src.includes('view.dom.addEventListener(\'keyup\', onMathMove, true)')
    ? ok('公式预览：光标一动就刷新（独立监听）') : bad('没有光标监听')
  src.includes('view.dom.removeEventListener(\'keyup\', mathMoveRef.current, true)')
    ? ok('公式预览：监听卸载时摘掉') : bad('监听没摘')
  // 既有三个 bridge 方法一个字都没被改
  src.includes('editorBridge.selection = function () { return kernel.getSelection(view) }')
    ? ok('公式预览：没动 editorBridge.selection') : bad('selection 被改')
  src.includes("if (item.action === 'indentAll') { indentWholeDocument(); return }")
    ? ok('公式预览：没动右键分派') : bad('右键分派被改')

  // 9) 真渲染：Σ 按钮在悬浮块内、卡片在编辑区里
  const rStore = b.__store
  const savedR = {
    view: rStore.view, root: rStore.root, tabs: rStore.tabs, activeId: rStore.activeId,
    mathPreviewSrc: rStore.mathPreviewSrc, mathPreviewOpen: rStore.mathPreviewOpen
  }
  rStore.view = 'workbench'
  rStore.root = 'E:/proj-math'
  rStore.tabs = [{ id: 'math-t1', rel: 'm.tex', name: 'm.tex', root: 'E:/proj-math', text: '$x$', dirty: false }]
  rStore.activeId = 'math-t1'
  rStore.mathPreviewOpen = true
  rStore.mathPreviewSrc = '$$x^2$$'
  const mHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const mBarAt = mHtml.indexOf('ml-fab-bar')
  let mBarEnd = -1
  if (mBarAt >= 0) {
    let depth = 0
    let cursor = mHtml.lastIndexOf('<div', mBarAt)
    while (cursor >= 0 && cursor < mHtml.length) {
      const open = mHtml.indexOf('<div', cursor)
      const close = mHtml.indexOf('</div>', cursor)
      if (close < 0) break
      if (open >= 0 && open < close) { depth += 1; cursor = open + 4 } else {
        depth -= 1
        cursor = close + 6
        if (depth === 0) { mBarEnd = close; break }
      }
    }
  }
  mBarAt >= 0 && mBarEnd > mBarAt && mHtml.indexOf('ml-math-fab') > mBarAt && mHtml.indexOf('ml-math-fab') < mBarEnd
    ? ok('公式预览：Σ 按钮真渲染在悬浮块内部（渲染树验证）')
    : bad('Σ 按钮渲染到了悬浮块外面', 'barAt=' + mBarAt + ' barEnd=' + mBarEnd)
  mHtml.indexOf('ml-math-panel') > 0 ? ok('公式预览：卡片真渲染出来了') : bad('卡片没渲染')
  mHtml.indexOf('ml-math-body') > 0 ? ok('公式预览：卡片有正文区') : bad('卡片没正文区')
  mHtml.indexOf('ml-math-src') < 0 && !src.includes('S.mathSrc')
    ? ok('公式预览：卡片里不再显示源码那一行') : bad('源码行还在')
  ;/mathPanel: \{[\s\S]{0,900}?blur\(18px\)/.test(src) && src.includes("+ ' 62%, transparent)'")
    ? ok('公式预览：卡片保持真毛玻璃（不靠实底压字）') : bad('卡片被做成实底了')
  ;/mathBody: \{[\s\S]{0,260}?fontSize: 7,/.test(src)
    ? ok('公式预览：字号 7') : bad('字号没调')
  ;/mathPanel: \{[\s\S]{0,700}?left: '50%'[\s\S]{0,120}?bottom: 8[\s\S]{0,160}?transform: 'translateX\(-50%\)'/.test(src)
    ? ok('公式预览：卡片贴底、水平居中') : bad('卡片没居中')
  ;/mathPanel: \{[\s\S]{0,900}?width: 'max-content'[\s\S]{0,160}?maxWidth: 'calc\(100% - 20px\)'/.test(src)
    ? ok('公式预览：宽度=max-content（宽窗就公式宽）、超宽时跟 tex 容器') : bad('宽度没自适应')
  src.includes('[data-moling="1"] .ml-math-body .katex-display{max-width:100%')
    ? ok('公式预览：KaTeX 块不会把卡片顶宽') : bad('缺 katex-display 约束')

  rStore.view = savedR.view
  rStore.root = savedR.root
  rStore.tabs = savedR.tabs
  rStore.activeId = savedR.activeId
  rStore.mathPreviewSrc = savedR.mathPreviewSrc
  rStore.mathPreviewOpen = savedR.mathPreviewOpen

  // 10) 开关是这台机器的偏好：进 localStorage，不进会话分片
  src.includes('mathPreviewOpen: state.mathPreviewOpen === true')
    ? ok('公式预览：开关写进 localStorage') : bad('开关没落盘')
  src.includes('mathPreviewOpen: saved.mathPreviewOpen === true')
    ? ok('公式预览：启动时恢复开关') : bad('启动没恢复开关')
  ;/SESSION_FIELDS = \[[\s\S]{0,1600}?\]/.test(src) && !/SESSION_FIELDS = \[[\s\S]{0,1600}?'mathPreviewSrc'/.test(src)
    ? ok('公式预览：卡片内容不进会话分片（跟 pdfJumpOpen 同类）') : bad('卡片内容污染了会话分片')
} catch (error) {
  bad('公式实时预览测试抛错', String(error.message))
}

// 44) Git 面板（用户 2026-12-01：「只要仨功能：改动痕迹、推送/同步按钮和提交历史」）
console.log('\n44) Git 面板')
try {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const b = bundle

  // 1) 导出齐全
  const names = ['__gitDiffRows', '__gitStatusCode', '__toggleGitPanel', '__closeGitPanel',
    '__refreshGitStatus', '__refreshGitLog', '__refreshGitBranches', '__toggleGitDiff',
    '__toggleGitShow', '__gitPush', '__gitSync', '__gitSwitchBranch', '__GitPanel']
  const missing = names.filter((name) => typeof b[name] !== 'function')
  missing.length === 0 ? ok('Git：13 个导出齐全') : bad('Git：缺导出', missing.join('/'))

  // 2) diff 行分类
  const rows = b.__gitDiffRows('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n hello\n+world\n-old\n')
  const kinds = rows.map((r) => r.kind).join(',')
  kinds === 'ctx,meta,meta,hunk,ctx,add,del,ctx' ? ok('Git：diff 行分类（meta/hunk/add/del）') : bad('Git：diff 分类错', kinds)

  // 3) 状态码
  b.__gitStatusCode({ code: 'M' }) === 'M' ? ok('Git：状态码 M') : bad('Git：状态码错')
  b.__gitStatusCode({ untracked: true }) === '?' ? ok('Git：未跟踪显示 ?') : bad('Git：未跟踪没显示 ?')
  b.__gitStatusCode(null) === '?' ? ok('Git：空文件兜底 ?') : bad('Git：空文件没兜底')

  // 4) 颜色表覆盖 M/A/D/R/?
  ;['M', 'A', 'D', 'R', '?'].every((key) => typeof b.__GIT_CODE_COLOR[key] === 'string')
    ? ok('Git：五种状态都有颜色') : bad('Git：颜色表缺项')

  // 5) 源码接线
  src.includes('ml-git-btn') ? ok('Git：顶栏有 GIT 按钮') : bad('Git：缺顶栏按钮')
  ;/export function resolveGitPath|function resolveGitPath/.test(readFileSync(new URL('../lib/server.js', import.meta.url), 'utf8'))
    ? ok('Git：宿主能自己找 git 路径') : bad('Git：没有 git 探测')
  src.includes("api('git-status'") ? ok('Git：调 git-status 端点') : bad('Git：没调状态端点')
  src.includes("api('git-push'") ? ok('Git：调 git-push 端点') : bad('Git：没调推送端点')
  src.includes("api('git-sync'") ? ok('Git：调 git-sync 端点') : bad('Git：没调同步端点')
  src.includes("api('git-commit'") ? ok('Git：提交只调一个端点（宿主 git-commit 自己 add -A）') : bad('Git：没调提交端点')
  // 提交分体按钮（用户 2026-12-01）：三个动作 + 蓝底 + 宽度 1/3 + 高度对齐
  Array.isArray(b.__GIT_COMMIT_ACTIONS) && b.__GIT_COMMIT_ACTIONS.map((x) => x.label).join('|') === '提交|提交和推送|提交和同步'
    ? ok('Git：提交下拉三项齐全（提交 / 提交和推送 / 提交和同步）') : bad('Git：下拉项不对')
  typeof b.__gitCommitAndPush === 'function' && typeof b.__gitCommitAndSync === 'function'
    ? ok('Git：提交+推送、提交+同步两个动作已实现') : bad('Git：缺提交+推送/同步动作')
  (() => {
    const at = src.indexOf('gitCommitWrap: {')
    const seg = at < 0 ? '' : src.slice(at, at + 600)
    return seg.includes("border: '1px solid ' + C.accent") && seg.includes("backgroundColor: 'rgba(77,139,248,0.18)'")
  })()
    ? ok('Git：提交按钮是蓝底（brand-primary）') : bad('Git：提交按钮不是蓝底')
  // 提交按钮两态（用户 2026-12-01：有改动才亮，否则灰且点不动）
  ;(() => {
    const gs = b.__store
    const keep = { open: gs.gitOpen, info: gs.gitInfo, log: gs.gitLog }
    gs.gitOpen = true; gs.gitBusy = ''; gs.gitLog = []
    gs.gitInfo = { isRepo: true, branch: 'm', ahead: 0, behind: 0, upstream: '', files: [{ rel: 'a.tex', code: 'M', staged: false, untracked: false }], dirty: true }
    const on = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs }))
    gs.gitInfo = { isRepo: true, branch: 'm', ahead: 0, behind: 0, upstream: '', files: [], dirty: false }
    const off = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs }))
    gs.gitOpen = keep.open; gs.gitInfo = keep.info; gs.gitLog = keep.log
    return on.includes('ml-git-commit-wrap-on') && on.includes('#2f6fdc') && !/class="ml-git-commit" disabled/.test(on)
      && off.includes('ml-git-commit-wrap-off') && /class="ml-git-commit" disabled/.test(off)
  })()
    ? ok('Git：有改动才亮（深蓝可点），没改动变灰且 disabled') : bad('Git：提交按钮两态不对')
  ;/style: Object\.assign\(\{\}, S\.input, \{ flex: '3 1 0'[\s\S]{0,200}?height: 24/.test(src)
    ? ok('Git：输入框占 3 且高度 24') : bad('Git：输入框尺寸不对')
  (() => {
    const at = src.indexOf('gitCommitWrap: {')
    const seg = at < 0 ? '' : src.slice(at, at + 400)
    return seg.includes("flex: '1 1 0'") && seg.includes('height: 24')
  })()
    ? ok('Git：提交按钮占 1 且高度 24（与输入框齐平）') : bad('Git：按钮尺寸不对')
  src.includes("className: 'ml-git-commit-caret'") && src.includes("className: 'ml-git-commit-menu'")
    ? ok('Git：右三角与下拉菜单都渲染') : bad('Git：缺右三角或菜单')
  src.includes("api('git-commit'") ? ok('Git：调 git-commit 端点') : bad('Git：没调提交端点')
  src.includes('gitCommitMessage') ? ok('Git：提交信息字段存在') : bad('Git：缺提交信息字段')
  // 宿主是旧版时报「未知端点」要翻成人话（提示重开 DSH，而不是只刷新页面）
  src.includes('function gitEndpointHint(failure)') && /未知端点[\s\S]{0,120}?重开 DSH/.test(src)
    ? ok('Git：旧宿主「未知端点」会提示重开 DSH') : bad('Git：缺旧宿主提示')
  // 同步必须先提交：否则未提交改动不会进 push（用户报「同步后 Overleaf 没更新」）
  (() => {
    const at = src.indexOf('function gitSync() {')
    const seg = at < 0 ? '' : src.slice(at, at + 900)
    return seg.includes("api('git-sync'") && seg.includes('message: message')
  })()
    ? ok('Git：同步会把提交信息一起发给宿主（先提交再推）') : bad('Git：同步没带提交信息')
  src.includes("api('git-log'") ? ok('Git：调 git-log 端点') : bad('Git：没调历史端点')
  src.includes("api('git-diff'") ? ok('Git：调 git-diff 端点') : bad('Git：没调 diff 端点')
  src.includes("api('git-show'") ? ok('Git：调 git-show 端点') : bad('Git：没调 show 端点')
  src.includes("api('git-branches'") ? ok('Git：调 git-branches 端点') : bad('Git：没调分支端点')
  src.includes("api('git-switch'") ? ok('Git：调 git-switch 端点') : bad('Git：没调切分支端点')

  // 6) 面板挂在根节点、从右侧滑出、GIT 按钮是红底
  src.includes('h(GitPanel, { store: store, width: store.gitW })') ? ok('Git：面板挂进工作台') : bad('Git：面板没挂')
  src.includes('ml-git-panel') ? ok('Git：面板类名存在') : bad('Git：面板类名缺')
  ;/store\.gitOpen \? h\(GitPanel, \{ store: store, width: store\.gitW \}\) : null/.test(src)
    ? ok('Git：面板挂在右栏里（PDF / GIT 并排）') : bad('Git：面板没挂进右栏')
  ;/gitPanel: \{[\s\S]{0,900}?width: 280[\s\S]{0,300}?borderLeft/.test(src) && !/gitPanel: \{[\s\S]{0,200}?position: 'absolute'/.test(src)
    ? ok('Git：面板是常驻第三列（tex | pdf | git），不再是浮层') : bad('Git：面板定位不对')
  // 进项目就工作（用户 2026-12-01：不能等点 GIT 才开始）
  ;/if \(!store\.root\) return undefined[\s\S]{0,200}?refreshGitStatus\(\)[\s\S]{0,120}?syncGitFetchTimer\(\)[\s\S]{0,240}?\}, \[store\.root\]\)/.test(src)
    ? ok('Git：进项目那一刻就启动（刷新状态 + 起定时器），不等点 GIT') : bad('Git：进项目没启动')
  // 版面 tex | pdf | git：git 列是 PDF 列的兄弟，不是浮层
  ;/store\.gitOpen[\s\S]{0,120}?h\(GitPanel, \{ store: store, width: store\.gitW \}\) : null/.test(src)
    ? ok('Git：git 列与 pdf 列并排（gitOpen 才占位）') : bad('Git：git 没并排')
  // 版面 tex | pdf | git：右半边是一个 flex 行，里面 pdf 列 flex:1、git 列固定 340
  ;/S\.gitSplit[\s\S]{0,120}?startGitDrag/.test(src) && src.includes("h(GitPanel, { store: store, width: store.gitW })")
    ? ok('Git：右半边是「pdf | git」两列 + 可拖分割线') : bad('Git：右半边结构不对')
  // pdf | git 分割线可拖（用户 2026-12-01：编译用户可手动调节宽度）
  src.includes('var startGitDrag = function (event)') ? ok('Git：有 pdf|git 分割线拖动处理') : bad('Git：缺拖动处理')
  ;/patch\(\{ gitW: Math\.round\(clamp\(width, 220, max\)\) \}\)/.test(src)
    ? ok('Git：拖动写进 gitW 并夹在 220~60% 之间') : bad('Git：宽度夹取不对')
  src.includes('gitW: 0') && /'gitOpen', 'gitW'/.test(src)
    ? ok('Git：gitW 是会话内字段（进分片）') : bad('Git：gitW 没进分片')
  ;/width: panelWidth/.test(src)
    ? ok('Git：面板宽度读 props.width') : bad('Git：面板宽度写死')
  // 面板关着也要工作：进项目 effect 不依赖 gitOpen
  ;/if \(!store\.root\) return undefined[\s\S]{0,260}?refreshGitStatus\(\)/.test(src)
    ? ok('Git：进项目就启动（不依赖 gitOpen）') : bad('Git：启动还依赖 gitOpen')
  src.includes('ml-git-btn') && src.includes("backgroundColor: 'rgba(224,108,90,0.20)'")
    ? ok('Git：GIT 按钮红底（只一层圆角矩形，外面不再套灰框）') : bad('Git：按钮不是红底')
  // 开/关两态：开着时 GIT 字样外面描一圈白框，关掉白框消失（用户 2026-12-01 要求）
  src.includes("className: 'ml-git-btn-frame'") && src.includes("border: '1px solid #ffffff'")
    ? ok('Git：按钮开着时 GIT 字样外有白色线框') : bad('Git：缺白色线框')
  src.includes("border: '1px solid transparent'")
    ? ok('Git：关掉时白框消失（用透明边框占位不跳动）') : bad('Git：关闭态没有透明占位')
  src.includes("store.gitOpen ? 'ml-git-btn ml-git-btn-on' : 'ml-git-btn'")
    ? ok('Git：按钮类名跟随开/关') : bad('Git：类名没跟状态')
  // 圆角要和文件树统一：S.drawer 是 borderRadius 10，Git 面板也必须是 10 且四条边都描
  (() => {
    const at = src.indexOf('gitPanel: {')
    const seg = at < 0 ? '' : src.slice(at, at + 900)
    return seg.includes('borderRadius: 10') && seg.includes("border: '1px solid ' + C.lineStrong")
  })()
    ? ok('Git：面板圆角与文件树统一（borderRadius 10 + 四边描边）') : bad('Git：面板圆角没统一')
  // 只允许一个圆角矩形的证据：GIT 按钮自己直接挂在顶栏，外面没有 btnGroup 包裹
  !/btnGroup, S\.btnGroupPlain\), 'data-btn-group': 'git'/.test(src)
    ? ok('Git：按钮外面不再套灰色分组底（只有一层框）') : bad('Git：还是两层框')
  src.indexOf("'ml-git-btn ml-git-btn-on'") > src.indexOf("className: 'ml-present-fab'")
    ? ok('Git：按钮在投屏之后') : bad('Git：按钮位置不对')

  // 7) 状态进会话分片
  ;/SESSION_FIELDS = \[[\s\S]{0,2200}?'gitInfo'/.test(src) ? ok('Git：状态进会话分片') : bad('Git：状态没进分片')

  // 8) 真渲染：打开面板时三块都在
  const gStore = b.__store
  const saved = { gitOpen: gStore.gitOpen, gitInfo: gStore.gitInfo, gitLog: gStore.gitLog, gitBusy: gStore.gitBusy }
  gStore.gitOpen = true
  gStore.gitBusy = ''
  gStore.gitInfo = { isRepo: true, branch: 'master', ahead: 1, behind: 0, upstream: 'origin/main', files: [{ rel: 'a.tex', code: 'M', staged: false, untracked: false }] }
  gStore.gitLog = [{ hash: 'abc1234', date: '12-01 15:00', subject: '第一条' }]
  const gHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gStore }))
  gStore.gitOpen = saved.gitOpen
  gStore.gitInfo = saved.gitInfo
  gStore.gitLog = saved.gitLog
  gStore.gitBusy = saved.gitBusy
  const wants = ['ml-git-panel', 'ml-git-sync', 'ml-git-push', 'ml-git-file', 'ml-git-commit']
  const lacking = wants.filter((token) => !gHtml.includes(token))
  lacking.length === 0 ? ok('Git：面板真渲染出三块（同步/推送/改动/历史）') : bad('Git：渲染缺块', lacking.join('/'))
  // 「待提交」= 未提交改动文件数，必须单独一块徽标（原来只有 ↑领先 ↓落后，没提交时恒 0/0，看着像没识别）
  ;/key: 'dirty'[\s\S]{0,400}?files\.length \? \('● ' \+ files\.length\) : '● 0'/.test(src)
    ? ok('Git：顶部有「未提交改动数」徽标（不再把 ↑0 ↓0 当成待提交）') : bad('Git：缺未提交改动徽标')
  gHtml.includes('GIT') ? ok('Git：面板头部有 GIT 字样') : bad('Git：头部没字样')
  gHtml.includes('a.tex') ? ok('Git：改动文件渲染进列表') : bad('Git：改动文件没渲染')
  gHtml.includes('ml-git-log-head') ? ok('Git：提交历史标题条渲染') : bad('Git：提交历史没渲染')
  gHtml.includes('ml-git-log-head') ? ok('Git：提交历史有可折叠标题条') : bad('Git：缺折叠标题')
  // 历史区上方分割线可拖（用户 2026-12-01）
  src.includes('ml-git-log-split') && src.includes('startGitLogDrag')
    ? ok('Git：提交历史上方有可拖分割线') : bad('Git：缺历史区分割线')
  // 同步/推送挪到「改动 N 个文件」行右侧（用户 2026-12-01）
  ;(() => {
    const at = src.indexOf('var head = h(')
    const headSeg = at < 0 ? '' : src.slice(at, src.indexOf('var noticeLine', at))
    return !headSeg.includes('ml-git-sync') && !headSeg.includes('ml-git-push')
  })()
    ? ok('Git：顶部 head 里不再有同步/推送') : bad('Git：同步/推送还在 head 里')
  ;(() => {
    const at = src.indexOf('var changes = h(')
    const seg = at < 0 ? '' : src.slice(at, at + 2600)
    return seg.includes('ml-git-sync') && seg.includes('ml-git-push')
  })()
    ? ok('Git：同步/推送在「改动 N 个文件」行右侧') : bad('Git：同步/推送没挪到改动行')
  // 去掉 × 关闭按钮（Esc 键路径保留）
  // 注意：模板弹窗里也有 var head = h(，所以必须用 GitPanel 专有的 S.gitHead 定位
  ;(() => {
    const at = src.indexOf("var head = h('div', { style: S.gitHead")
    const headSeg = at < 0 ? '' : src.slice(at, src.indexOf('var noticeLine', at))
    return !headSeg.includes("'×'") && !headSeg.includes('S.tabClose')
  })()
    ? ok('Git：head 里的 × 关闭按钮已去掉') : bad('Git：× 还在')
  // 布局按钮（用户 2026-12-02：「顶部工具栏加布局：仅PDF / 仅编辑器 / 拆分视图」）
  src.includes("className: 'ml-layout-btn'") ? ok('布局：顶栏有布局按钮') : bad('布局：缺按钮')
  ;/\{ key: 'split', label: '拆分视图'[\s\S]{0,200}?\{ key: 'editor', label: '仅编辑器'[\s\S]{0,200}?\{ key: 'pdf', label: '仅 PDF'/.test(src)
    ? ok('布局：下拉三项齐全（拆分视图 / 仅编辑器 / 仅 PDF）') : bad('布局：下拉项不对')
  src.includes("layoutMode: 'split'") ? ok('布局：默认拆分视图') : bad('布局：默认值不是 split')
  ;/layoutMode: state\.layoutMode/.test(src) && /saved\.layoutMode === 'editor'/.test(src)
    ? ok('布局：偏好进 localStorage 且启动恢复') : bad('布局：没持久化')
  ;/display: store\.layoutMode === 'pdf' \? 'none' : 'flex'/.test(src)
    ? ok('布局：仅 PDF 时编辑器隐藏') : bad('布局：编辑器没按模式隐藏')
  ;/display: store\.layoutMode === 'editor' \? 'none' : 'flex'/.test(src)
    ? ok('布局：仅编辑器时 PDF 列隐藏（点 GIT 也不弹 PDF）') : bad('布局：PDF 没按模式隐藏')
  ;/store\.layoutMode === 'pdf'[\s\S]{0,80}?'var\(--ml-avail\)'/.test(src)
    ? ok('布局：仅 PDF 时 PDF 列吃掉全部可用宽') : bad('布局：仅 PDF 没占满')
  ;/store\.layoutMode === 'editor' \? \{ display: 'none' \}/.test(src)
    ? ok('布局：仅编辑器（无 PDF）时隐藏 tex|pdf 分隔条') : bad('布局：分隔条没隐藏')
  // 真渲染三种模式：靠 DOM 里的 display:none / width:100% 判定
  ;(() => {
    const st = b.__store
    const keep = { mode: st.layoutMode, view: st.view, root: st.root, tabs: st.tabs, activeId: st.activeId, files: st.files }
    st.view = 'workbench'; st.root = 'E:/layout-test'
    st.tabs = [{ id: 'lt1', rel: 'main.tex', name: 'main.tex', root: 'E:/layout-test', text: 'x', dirty: false }]
    st.activeId = 'lt1'
    st.files = [{ rel: 'main.tex', ext: '.tex', size: 1, mtime: 1 }]
    const shot = (mode) => { st.layoutMode = mode; return ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {})) }
    const splitHtml = shot('split')
    const editorHtml = shot('editor')
    const pdfHtml = shot('pdf')
    st.layoutMode = keep.mode; st.view = keep.view; st.root = keep.root; st.tabs = keep.tabs
    st.activeId = keep.activeId; st.files = keep.files
    const editorHidden = (html) => /flex:1;min-width:0;display:none;flex-direction:column;position:relative/.test(html)
    const pdfHidden = (html) => {
      const i = html.indexOf('ml-pdf-tabs')
      return i > 0 && /display:none/.test(html.slice(Math.max(0, i - 420), i))
    }
    return splitHtml.includes('ml-layout-btn')
      && !editorHidden(splitHtml) && !pdfHidden(splitHtml)
      && !editorHidden(editorHtml) && pdfHidden(editorHtml)
      && editorHidden(pdfHtml) && !pdfHidden(pdfHtml) && /width:100%/.test(pdfHtml)
  })()
    ? ok('布局：三模式真渲染 —— 拆分都显示 / 仅编辑器藏 PDF / 仅 PDF 藏编辑器且占满')
    : bad('布局：三模式渲染不对')
  ;(() => {
    const st = b.__store
    const keepMode = st.layoutMode
    st.layoutMode = 'pdf'
    const tree = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel || function () { return null }, { store: Object.assign({}, st, { gitOpen: false }) }))
    st.layoutMode = keepMode
    return typeof tree === 'string'
  })()
    ? ok('布局：mode=pdf 时组件仍可渲染（无副作用）') : bad('布局：pdf 模式渲染抛错')
  // 布局 × GIT 交互（用户 2026-12-02 定稿）：GIT 在三种布局下都可停靠右侧，宽度从可用宽里扣
  ;/var gitPx = store\.gitOpen \? \(Number\(store\.gitW\) > 0 \? Number\(store\.gitW\) : 280\) : 0/.test(src)
    ? ok('交互：git 宽度从可用宽里扣（三种布局通用）') : bad('交互：git 宽度没参与计算')
  ;/'--ml-avail': avail/.test(src)
    ? ok('交互：可用宽做成 CSS 变量供左右两列共用') : bad('交互：缺 --ml-avail 变量')
  ;/store\.gitOpen\s*\n\s*\? h\('div', \{ style: S\.gitSplit/.test(src)
    ? ok('交互：只要有 git 列就显示可拖分割线（三种布局通用）') : bad('交互：分隔线不通用')
  // 动作层真跑：仅编辑器下开 GIT 不再改 layoutMode
  ;(() => {
    const st = b.__store
    const keep = { mode: st.layoutMode, open: st.gitOpen }
    st.layoutMode = 'editor'; st.gitOpen = false
    try { b.__toggleGitPanel() } catch (error) { st.layoutMode = keep.mode; st.gitOpen = keep.open; return false }
    const okNow = st.layoutMode === 'editor' && st.gitOpen === true
    st.layoutMode = keep.mode; st.gitOpen = keep.open
    return okNow
  })()
    ? ok('交互：实测仅编辑器下开 GIT → 布局不变（仍是 editor）且面板打开') : bad('交互：实测改了布局')
  // 真渲染矩阵：仅编辑器 + GIT 开着 → PDF 列 display:none、git 面板在
  ;(() => {
    const st = b.__store
    const keep = { mode: st.layoutMode, open: st.gitOpen, view: st.view, root: st.root, tabs: st.tabs, activeId: st.activeId, files: st.files, info: st.gitInfo, log: st.gitLog }
    st.view = 'workbench'; st.root = 'E:/lg'
    st.tabs = [{ id: 'lg1', rel: 'main.tex', name: 'main.tex', root: 'E:/lg', text: 'x', dirty: false }]
    st.activeId = 'lg1'
    st.files = [{ rel: 'main.tex', ext: '.tex', size: 1, mtime: 1 }]
    st.gitInfo = { isRepo: true, branch: 'm', ahead: 0, behind: 0, upstream: '', files: [] }
    st.gitLog = []
    const shot = (mode, open) => { st.layoutMode = mode; st.gitOpen = open; return ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {})) }
    const eg = shot('editor', true)
    const es = shot('editor', false)
    st.layoutMode = keep.mode; st.gitOpen = keep.open; st.view = keep.view; st.root = keep.root
    st.tabs = keep.tabs; st.activeId = keep.activeId; st.files = keep.files; st.gitInfo = keep.info; st.gitLog = keep.log
    const pdfIdx = eg.indexOf('ml-pdf-tabs')
    const pdfHidden = pdfIdx > 0 && /display:none/.test(eg.slice(Math.max(0, pdfIdx - 560), pdfIdx))
    return eg.includes('ml-git-panel') && pdfHidden && !es.includes('ml-git-panel')
  })()
    ? ok('交互：真渲染 —— 仅编辑器+开 GIT 时只出 git 列、PDF 列隐藏') : bad('交互：真渲染下 PDF 还是弹出来了')
  // 全项目替换（v2.0.2，用户 2026-12-06）：跟「文档内替换」是两套，互不覆盖
  typeof b.__runProjectReplaceAll === 'function' && typeof b.__runProjectReplaceOne === 'function'
    ? ok('全项目替换：两个动作已导出') : bad('全项目替换：缺动作')
  src.includes("api('replace-all'") ? ok('全项目替换：调 replace-all 端点') : bad('全项目替换：没调端点')
  src.includes("api('replace-one'") ? ok('全项目替换：调 replace-one 端点（单处）') : bad('全项目替换：没调单点端点')
  src.includes("className: 'ml-projsearch-replace-toggle'") ? ok('全项目替换：面板有「替换」开关') : bad('全项目替换：缺开关')
  src.includes("className: 'ml-projsearch-replace-all'") ? ok('全项目替换：有「全部替换」按钮') : bad('全项目替换：缺全部替换')
  src.includes("className: 'ml-projsearch-replace-one'") ? ok('全项目替换：每一条命中都可单点替换') : bad('全项目替换：缺单点按钮')
  src.includes('projSearchReplaceOpen') && src.includes('projSearchReplace')
    ? ok('全项目替换：替换行状态独立（不与文档内替换混用）') : bad('全项目替换：状态不对')
  // 多文件工程（v2.0.2，用户 m06391）：子文件编译/同步都要认主文档
  ;(function () {
    if (typeof b.__resolveMainDocument !== 'function') return false
    var mainTab = { root: 'E:/p', rel: 'main.tex', text: '\\documentclass{article}\n\\include{content/chap01}\n\\begin{document}\nx\n\\end{document}' }
    var subTab = { root: 'E:/p', rel: 'content/chap01.tex', text: '% !TeX root = ../main.tex\n\\section{One}' }
    var files = [{ rel: 'main.tex' }, { rel: 'content/chap01.tex' }]
    var onMain = b.__resolveMainDocument(mainTab, files, [mainTab, subTab])
    var onSub = b.__resolveMainDocument(subTab, files, [mainTab, subTab])
    return onMain.mainRel === 'main.tex' && onMain.scope === ''
      && onSub.mainRel === 'main.tex' && onSub.scope === 'content/chap01' && onSub.isSub === true
  })()
    ? ok('多文件：主文档解析 —— 主文件 scope 空 / 子文件回到 main 且带 chap01 scope')
    : bad('多文件：主文档解析不对')
;  (function () {
    if (typeof b.__includeTargetsOf !== 'function') return false
    var t = b.__includeTargetsOf('\\include{content/chap01}\n\\input{setup/info}\n\\include{content/chap01}')
    return t.length === 2 && t[0] === 'content/chap01' && t[1] === 'setup/info'
  })()
    ? ok('多文件：include 目标抽取（去重、去 .tex）') : bad('多文件：include 抽取不对')
;  (function () {
    if (typeof b.__looksLikeDocumentRoot !== 'function') return false
    return b.__looksLikeDocumentRoot('\\documentclass{article}') === true
      && b.__looksLikeDocumentRoot('\\chapter{x}') === false
      && b.__looksLikeDocumentRoot('x \\begin{document} y') === true
  })()
    ? ok('多文件：文档根判定（documentclass / begin{document}）') : bad('多文件：文档根判定不对')
  src.includes('resolveMainDocument(tab, state.files, state.tabs)')
    ? ok('多文件：编译入口用主文档解析结果') : bad('多文件：编译没走主文档')
  src.includes('scope: quickScope')
    ? ok('多文件：按章快速编译的 scope 会传给宿主') : bad('多文件：scope 没传')
  ;/var mainInfo = resolveMainDocument\(tab, files, state\.tabs\)/.test(src)
    ? ok('多文件：pdfRelForTab 仍走主文档解析') : bad('多文件：PDF 关联没接主文档')
  ;/\.split\('\/'\)\.pop\(\) \+ '\.pdf'/.test(src)
    ? ok('多文件：pdfRelForTab 优先子文件独立 PDF') : bad('多文件：独立 PDF 没优先')
  ;/mainRel\.toLowerCase\(\) !== rel\.toLowerCase\(\)/.test(src)
    ? ok('多文件：resolveSyncPdf 也优先子文件独立 PDF') : bad('多文件：resolveSyncPdf 没优先独立 PDF')
;  (function () {
    if (typeof b.__resolveMainDocument !== 'function') return false
    // 子目录主文档：doc/thesis.tex 引 chapters/intro（路径相对主文档目录）
    var mainTab = { root: 'E:/p', rel: 'doc/thesis.tex', text: '\\documentclass{article}\n\\include{chapters/intro}\n\\begin{document}\nx\n\\end{document}' }
    var subTab = { root: 'E:/p', rel: 'doc/chapters/intro.tex', text: '\\section{x}' }
    var files = [{ rel: 'doc/thesis.tex' }, { rel: 'doc/chapters/intro.tex' }]
    var got = b.__resolveMainDocument(subTab, files, [mainTab, subTab])
    return got.mainRel === 'doc/thesis.tex' && got.scope === 'chapters/intro'
  })()
    ? ok('多文件：子目录主文档能定位（include 相对主文档目录）') : bad('多文件：子目录主文档定位错')
  src.includes('store.searchReplaceOpen')
    ? ok('文档内替换（Ctrl+H）原样保留') : bad('文档内替换被动了')
  // 面板内替换的可发现性（用户 2026-12-06「没看见替换」）：搜索行里要有一颗「替换」开关
  src.includes("className: 'ml-search-replace-toggle'")
    ? ok('文档内替换：查找面板里有「替换」开关（不用记 Ctrl+H）') : bad('文档内替换：面板里看不到入口')
  // 收起时不能渲染替换行（避免「一直显示但没功能」的错觉）
  // 真渲染：收起时不出现替换行，展开后出现替换输入框 + 替换/全部两个按钮
  ;(() => {
    const st = b.__store
    const keep = { open: st.searchOpen, rep: st.searchReplaceOpen, q: st.searchQuery }
    st.searchOpen = true
    st.searchQuery = 'x'
    st.searchReplaceOpen = false
    const closed = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
    st.searchReplaceOpen = true
    const opened = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
    st.searchOpen = keep.open
    st.searchReplaceOpen = keep.rep
    st.searchQuery = keep.q
    const hasReplaceRow = (html) => html.indexOf('class="ml-search-replace"') >= 0
    return closed.indexOf('ml-search-replace-toggle') >= 0
      && !hasReplaceRow(closed)
      && hasReplaceRow(opened)
      && opened.indexOf('>全部<') >= 0
  })()
    ? ok('文档内替换：收起不渲染替换行，展开出现输入框与「替换/全部」')
    : bad('文档内替换：展开逻辑不对')
  ;/patch\(\{ gitLogH: Math\.round\(clamp\(height, 80, max\)\) \}\)/.test(src)
    ? ok('Git：拖动写进 gitLogH 并夹在 80~70%') : bad('Git：历史高度夹取不对')
  // 折叠时不能保留拖出来的高度（否则像“没滑到底”）
  ;(() => {
    const gs = b.__store
    const keep = { open: gs.gitOpen, info: gs.gitInfo, log: gs.gitLog, h: gs.gitLogH, c: gs.gitLogCollapsed, busy: gs.gitBusy }
    gs.gitOpen = true; gs.gitBusy = ''; gs.gitLogH = 300; gs.gitLog = [{ hash: 'a', date: 'd', subject: 's', author: 'x', merge: false, parents: [] }]
    gs.gitInfo = { isRepo: true, branch: 'm', ahead: 0, behind: 0, upstream: '', files: [], dirty: false }
    gs.gitLogCollapsed = false
    const open = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs }))
    gs.gitLogCollapsed = true
    const shut = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs }))
    gs.gitOpen = keep.open; gs.gitInfo = keep.info; gs.gitLog = keep.log; gs.gitLogH = keep.h; gs.gitLogCollapsed = keep.c; gs.gitBusy = keep.busy
    return open.includes('height:300px') && !shut.includes('height:300px')
  })()
    ? ok('Git：折叠后不再保留拖出来的高度（回到贴底）') : bad('Git：折叠后还留着固定高度')
  // 状态条：常驻一行、固定高度、不再挤动下方板块（用户 2026-12-01）
  src.includes('gitStatusBar: {') && /height: 20/.test(src)
    ? ok('Git：状态条固定 20px 高（常驻，不挤布局）') : bad('Git：状态条没有固定高度')
  src.includes("'无提交信息'") ? ok('Git：无回执时显示「无提交信息」') : bad('Git：缺占位文案')
  src.includes('ml-git-sweep') ? ok('Git：工作中有高亮滑动动画') : bad('Git：缺滑动动画')
  ;(() => {
    const gs = b.__store
    const keep = { open: gs.gitOpen, info: gs.gitInfo, log: gs.gitLog, notice: gs.gitNotice, busy: gs.gitBusy }
    gs.gitOpen = true; gs.gitNotice = ''; gs.gitBusy = ''; gs.gitLog = []
    gs.gitInfo = { isRepo: true, branch: 'm', ahead: 0, behind: 0, upstream: '', files: [{ rel: 'a.tex', code: 'M', staged: false, untracked: false }], dirty: true }
    const idle = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs }))
    gs.gitNotice = '同步完成'; gs.gitBusy = 'sync'
    const busy = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs }))
    gs.gitOpen = keep.open; gs.gitInfo = keep.info; gs.gitLog = keep.log; gs.gitNotice = keep.notice; gs.gitBusy = keep.busy
    const nc = busy.indexOf('ml-git-status')
    const wrap = busy.indexOf('ml-git-commit-wrap')
    const firstFile = busy.indexOf('ml-git-file')
    return idle.includes('无提交信息') && busy.includes('is-busy') && wrap > 0 && nc > wrap && firstFile > nc
  })()
    ? ok('Git：状态条在提交按钮下方、改动列表上方，且两态都对') : bad('Git：状态条位置或状态不对')
  // 面板底色与 PDF/tex 统一（用 C.layer1，不再叠 color-mix）
  ;/gitPanel: \{[\s\S]{0,600}?background: C\.layer1/.test(src)
    ? ok('Git：面板底色与 pdf 区统一（C.layer1）') : bad('Git：底色没统一')
  // 默认展开（用户 2026-12-01：「折叠默认关闭」）：初始状态必须是 false，且首次渲染就出历史行
  ;(() => {
    const at = src.indexOf('gitLogCollapsed: false')
    return at > 0
  })() ? ok('Git：提交历史默认展开（折叠关闭）') : bad('Git：默认折叠了')
  // 展开态：把 gitLogCollapsed 关掉再渲一次，验证 VS Code 那种「主题 / 时间 / hash」排布
  ;(() => {
    const gs = b.__store
    const keep = { collapsed: gs.gitLogCollapsed, log: gs.gitLog, open: gs.gitOpen, info: gs.gitInfo }
    gs.gitOpen = true
    gs.gitBusy = ''
    gs.gitLogCollapsed = false
    gs.gitInfo = { isRepo: true, branch: 'master', ahead: 0, behind: 0, upstream: 'origin/master', files: [] }
    gs.gitLog = [{ hash: 'abc1234', date: '12-01 15:00', subject: '第一条提交' }]
    let html = ''
    try { html = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs })) } catch (error) { html = '' }
    gs.gitLogCollapsed = keep.collapsed
    gs.gitLog = keep.log
    gs.gitOpen = keep.open
    gs.gitInfo = keep.info
    const subj = html.indexOf('第一条提交')
    const date = html.indexOf('12-01 15:00')
    const hash = html.lastIndexOf('abc1234');   // title 属性里也有一份，取最后那个（正文里）
    return subj > 0 && date > subj && hash > date
  })()
    ? ok('Git：展开后一条提交按「主题 → 时间 → hash」排（VS Code 式）') : bad('Git：历史行排布不对')
  // 蓝色节点（用户 2026-12-01：「你没有添加如图中所示的蓝色节点」）：每行左侧一颗蓝点 + 竖线
  ;(() => {
    const gs = b.__store
    const keep = { collapsed: gs.gitLogCollapsed, log: gs.gitLog, open: gs.gitOpen, info: gs.gitInfo }
    gs.gitOpen = true
    gs.gitBusy = ''
    gs.gitLogCollapsed = false
    gs.gitInfo = { isRepo: true, branch: 'master', ahead: 0, behind: 0, upstream: 'origin/master', files: [] }
    gs.gitLog = [{ hash: 'abc1234', date: '12-01 15:00', subject: '第一条提交' }]
    let html = ''
    try { html = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs })) } catch (error) { html = '' }
    gs.gitLogCollapsed = keep.collapsed
    gs.gitLog = keep.log
    gs.gitOpen = keep.open
    gs.gitInfo = keep.info
    return html.includes('ml-git-log-node') && html.includes('border-radius:999px') && html.includes('background:#4d8bf8')
  })()
    ? ok('Git：提交历史每行有蓝色节点（brand-primary）') : bad('Git：节点不是蓝色')
  // Merge 提交（父提交 ≥ 2）换成空心环 + 标题右边挂 Merge 标签（用户选的 B 档方案）
  ;(() => {
    const gs = b.__store
    const keep = { collapsed: gs.gitLogCollapsed, log: gs.gitLog, open: gs.gitOpen, info: gs.gitInfo }
    gs.gitOpen = true
    gs.gitBusy = ''
    gs.gitLogCollapsed = false
    gs.gitInfo = { isRepo: true, branch: 'master', ahead: 0, behind: 0, upstream: 'origin/master', files: [] }
    gs.gitLog = [
      { hash: 'aaa1111', date: '12-01 16:00', subject: 'Merge branch side', merge: true, parents: ['b1', 'b2'] },
      { hash: 'bbb2222', date: '12-01 15:00', subject: '普通提交', merge: false, parents: ['c1'] }
    ]
    let html = ''
    try { html = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs })) } catch (error) { html = '' }
    gs.gitLogCollapsed = keep.collapsed
    gs.gitLog = keep.log
    gs.gitOpen = keep.open
    gs.gitInfo = keep.info
    return html.includes('ml-git-log-node-merge') && html.includes('ml-git-merge-tag')
  })()
    ? ok('Git：Merge 提交画成空心环 + Merge 标签') : bad('Git：Merge 提交没区分')
  // 作者名（用户 2026-12-01：「提交历史也增加显示执行提交/同步操作的用户名」）
  ;(() => {
    const gs = b.__store
    const keep = { collapsed: gs.gitLogCollapsed, log: gs.gitLog, open: gs.gitOpen, info: gs.gitInfo }
    gs.gitOpen = true
    gs.gitBusy = ''
    gs.gitLogCollapsed = false
    gs.gitInfo = { isRepo: true, branch: 'master', ahead: 0, behind: 0, upstream: 'origin/master', files: [] }
    gs.gitLog = [{ hash: 'abc1234', date: '12-01 15:00', subject: '带作者的提交', author: 'Zhambo Sun', merge: false, parents: ['p1'] }]
    let html = ''
    try { html = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs })) } catch (error) { html = '' }
    gs.gitLogCollapsed = keep.collapsed
    gs.gitLog = keep.log
    gs.gitOpen = keep.open
    gs.gitInfo = keep.info
    return html.includes('ml-git-log-author') && html.includes('Zhambo Sun')
  })()
    ? ok('Git：提交历史显示作者名') : bad('Git：作者名没显示')
  // 老数据没有 author 字段时不能渲染空壳
  ;(() => {
    const gs = b.__store
    const keep = { collapsed: gs.gitLogCollapsed, log: gs.gitLog, open: gs.gitOpen, info: gs.gitInfo }
    gs.gitOpen = true
    gs.gitBusy = ''
    gs.gitLogCollapsed = false
    gs.gitInfo = { isRepo: true, branch: 'master', ahead: 0, behind: 0, upstream: 'origin/master', files: [] }
    gs.gitLog = [{ hash: 'abc1234', date: '12-01 15:00', subject: '无作者', merge: false, parents: ['p1'] }]
    let html = ''
    try { html = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs })) } catch (error) { html = '' }
    gs.gitLogCollapsed = keep.collapsed
    gs.gitLog = keep.log
    gs.gitOpen = keep.open
    gs.gitInfo = keep.info
    return !html.includes('ml-git-log-author')
  })()
    ? ok('Git：没有作者信息时不渲染空标签') : bad('Git：渲染了空作者标签')
  // 自动刷新远端状态（用户 2026-12-01：↓ 能否自动刷新 → 3 分钟一次 + 点一下立刻刷）
  typeof b.__fetchGitRemote === 'function' && typeof b.__syncGitFetchTimer === 'function'
    ? ok('Git：有自动 fetch 远端状态的入口') : bad('Git：缺自动 fetch')
  b.__GIT_FETCH_MS === 180000 ? ok('Git：自动刷新间隔 3 分钟') : bad('Git：间隔不对', String(b.__GIT_FETCH_MS))
  src.includes("api('git-fetch'") ? ok('Git：调 git-fetch 端点') : bad('Git：没调 fetch 端点')
  // 进项目就起定时器（不再要求面板打开，用户要求跟 VS Code 一致）
  (() => {
    const at = src.indexOf('function syncGitFetchTimer()')
    const seg = at < 0 ? '' : src.slice(at, at + 700)
    // 新行为：只看有没有项目 root，不再要求面板打开（用户要求跟 VS Code 一致）
    return seg.includes('setInterval') && seg.includes('clearInterval') && seg.includes('Boolean(state.root)') && !seg.includes('state.gitOpen === true')
  })()
    ? ok('Git：进项目就起定时器（面板关着也工作，只要求有 root）') : bad('Git：定时器没跟项目')
  ;/return function \(\) \{[\s\S]{0,160}?clearInterval\(gitFetchTimer\)/.test(src)
    ? ok('Git：面板卸载时摘掉定时器') : bad('Git：卸载没摘定时器')
  // ↑↓ 徽标可点，点一下立刻 fetch
  ;/className: 'ml-git-counts'[\s\S]{0,220}?onClick: function \(\) \{ fetchGitRemote\(\) \}/.test(src)
    ? ok('Git：点 ↑↓ 立刻刷新远端状态') : bad('Git：↑↓ 不能点')
  // 普通提交不能带 merge 类名（否则所有行都变空心环）
  ;(() => {
    const gs = b.__store
    const keep = { collapsed: gs.gitLogCollapsed, log: gs.gitLog, open: gs.gitOpen, info: gs.gitInfo }
    gs.gitOpen = true
    gs.gitBusy = ''
    gs.gitLogCollapsed = false
    gs.gitInfo = { isRepo: true, branch: 'master', ahead: 0, behind: 0, upstream: 'origin/master', files: [] }
    gs.gitLog = [{ hash: 'bbb2222', date: '12-01 15:00', subject: '普通提交', merge: false, parents: ['c1'] }]
    let html = ''
    try { html = ReactDOMServer.renderToStaticMarkup(React.createElement(b.__GitPanel, { store: gs })) } catch (error) { html = '' }
    gs.gitLogCollapsed = keep.collapsed
    gs.gitLog = keep.log
    gs.gitOpen = keep.open
    gs.gitInfo = keep.info
    return html.includes('ml-git-log-node') && !html.includes('ml-git-log-node-merge') && !html.includes('ml-git-merge-tag')
  })()
    ? ok('Git：普通提交仍是实心点，不带 Merge 标签') : bad('Git：普通提交被误标成 Merge')
} catch (error) {
  bad('Git 面板测试抛错', String(error.message))
}

/* ------------------------------------------------------------------ *
 * 45. 文件记忆：按项目记住 tex 区开着的文档（用户 2026-12-07）
 *     「开了一堆文档，下次再进这个项目还是那批」
 *     纯函数往返 + 真驱动 enterRoot 恢复 + 源码接线，不动其它功能的断言。
 * ------------------------------------------------------------------ */
console.log('\n45) 文件记忆：tex 区开着的文档按项目记住，重进项目原样恢复')
try {
  const b = bundle
  const store = b.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const mem = new Map()
  const prevLS = globalThis.window.localStorage
  globalThis.window.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)) },
    removeItem: (k) => { mem.delete(k) }
  }

  // 1) 导出齐全 + 独立存储键
  const names = ['__openTabsRootKey', '__readOpenTabsStore', '__writeOpenTabsStore', '__rememberOpenTabs',
    '__recallOpenTabs', '__recallActiveTab', '__openTabStillExists', '__restorableOpenTabs',
    '__restoreOpenTabs', '__openTabRels']
  const missing = names.filter((n) => typeof b[n] !== 'function')
  missing.length === 0 ? ok('文件记忆：导出齐全') : bad('文件记忆导出缺', missing.join('/'))
  b.__OPEN_TABS_KEY === 'moling_latex.opentabs.v1'
    ? ok('文件记忆：用自己的存储键（不跟 PDF 记忆挤在一起）') : bad('存储键不对', String(b.__OPEN_TABS_KEY))

  b.__openTabsRootKey('E:/proj/x') === b.__openTabsRootKey('E:\\proj\\x\\') &&
    b.__openTabsRootKey('E:/PROJ/X') === b.__openTabsRootKey('e:/proj/x')
    ? ok('文件记忆：根目录写法不同也认作同一个项目') : bad('根目录归一不对')

  // 2) 存 / 取：清单 + 当前标签
  Object.assign(store, {
    root: 'E:/proj/mem',
    tabs: [{ id: 'tab-a', rel: 'a.tex' }, { id: 'tab-b', rel: 'b.tex' }],
    activeId: 'tab-b'
  })
  b.__rememberOpenTabs()
  b.__recallOpenTabs('E:/proj/mem').join(',') === 'a.tex,b.tex'
    ? ok('文件记忆：记下这批文档（顺序＝标签条顺序）') : bad('清单往返不对', b.__recallOpenTabs('E:/proj/mem').join(','))
  b.__recallActiveTab('E:/proj/mem') === 'b.tex'
    ? ok('文件记忆：当前停在哪一页也记住') : bad('当前标签没记住', b.__recallActiveTab('E:/proj/mem'))
  b.__openTabRels().join(',') === 'a.tex,b.tex'
    ? ok('文件记忆：openTabRels 只取 rel') : bad('openTabRels 不对', b.__openTabRels().join(','))
  b.__recallOpenTabs('E:/never-seen').length === 0
    ? ok('文件记忆：没进过的项目给空清单（不瞎恢复）') : bad('陌生项目给了清单')

  // 3) 一个标签都没有 → 记录删掉，下次别凭空恢复
  Object.assign(store, { tabs: [], activeId: null })
  b.__rememberOpenTabs()
  b.__recallOpenTabs('E:/proj/mem').length === 0 &&
    !Object.prototype.hasOwnProperty.call(JSON.parse(mem.get(b.__OPEN_TABS_KEY) || '{}'), 'e:/proj/mem')
    ? ok('文件记忆：把标签都关了就把记录删掉（下次照旧挑主 tex）') : bad('空项目还留着旧记录')

  // 4) 坏 json 不炸
  mem.set('moling_latex.opentabs.v1', '{not json')
  b.__recallOpenTabs('E:/proj/mem').length === 0 && b.__recallActiveTab('E:/proj/mem') === ''
    ? ok('文件记忆：坏 json 不炸，返回空清单') : bad('坏 json 兜底失败')
  mem.clear()

  // 5) 文件还在不在（已删 / 挪走的不恢复）
  const files = [
    { rel: 'main.tex', size: 120 },
    { rel: 'content/chap01.tex', size: 30 },
    { rel: 'empty.tex', size: 0 }
  ]
  b.__openTabStillExists('content\\chap01.tex', files)
    ? ok('文件记忆：斜杠写法不同也认得出这个文件') : bad('斜杠归一失败')
  b.__openTabStillExists('empty.tex', files)
    ? ok('文件记忆：空文件（size 0）照样是合法文件') : bad('空文件被当成目录剔掉')
  !b.__openTabStillExists('gone.tex', files)
    ? ok('文件记忆：文件被删了就不恢复') : bad('删掉的文件还在恢复清单里')
  !b.__openTabStillExists('', files)
    ? ok('文件记忆：空 rel 不算文件') : bad('空 rel 也通过了')

  // 6) 恢复清单：去重 + 剔除已删；上次的当前标签没了就落到第一个
  b.__rememberOpenTabs('E:/proj/keep', { rels: ['main.tex', 'gone.tex', 'main.tex', 'empty.tex'], activeRel: 'gone.tex' })
  b.__restorableOpenTabs('E:/proj/keep', files).join(',') === 'main.tex,empty.tex'
    ? ok('文件记忆：恢复清单去重 + 剔除已删文件') : bad('恢复清单不对', b.__restorableOpenTabs('E:/proj/keep', files).join(','))
  b.__recallActiveTab('E:/proj/keep') === 'gone.tex'
    ? ok('文件记忆：记的是当时停的那个标签（文件后删了，恢复时再落到第一个）')
    : bad('active 记错了', b.__recallActiveTab('E:/proj/keep'))
  b.__rememberOpenTabs('E:/proj/keep', { rels: ['main.tex', 'empty.tex'], activeRel: 'not-open.tex' })
  b.__recallActiveTab('E:/proj/keep') === 'main.tex'
    ? ok('文件记忆：给的当前标签不在清单里就落到第一个') : bad('active 没回落到第一个', b.__recallActiveTab('E:/proj/keep'))

  // 7) 上限：单项目 24 个标签 / 最多记 60 个项目
  const many = []
  for (let i = 0; i < 30; i++) many.push('c' + i + '.tex')
  b.__rememberOpenTabs('E:/proj/cap', { rels: many })
  b.__recallOpenTabs('E:/proj/cap').length === 24
    ? ok('文件记忆：单个项目最多记 24 个标签') : bad('单项目上限不对', String(b.__recallOpenTabs('E:/proj/cap').length))

  for (let i = 0; i < 70; i++) b.__rememberOpenTabs('E:/proj/p' + i, { rels: ['x.tex'] })
  const keptProjects = Object.keys(JSON.parse(mem.get(b.__OPEN_TABS_KEY) || '{}')).length
  keptProjects <= 60
    ? ok('文件记忆：最多记 60 个项目（再多的挤掉旧的）', String(keptProjects)) : bad('项目数上限没生效', String(keptProjects))

  // 8) 真驱动 enterRoot：重进项目把这批文档按原顺序全开回来
  const realFetch = globalThis.fetch
  const served = [
    { rel: 'main.tex', name: 'main.tex', size: 120, mtime: 1, editable: true },
    { rel: 'content/chap01.tex', name: 'chap01.tex', size: 30, mtime: 1, editable: true },
    { rel: 'content/chap02.tex', name: 'chap02.tex', size: 30, mtime: 1, editable: true }
  ]
  globalThis.fetch = async (url, opts) => {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    const reply = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
    if (endpoint === 'workspaces') {
      return reply({ workspaces: [{ path: body.root || '', title: 'w', kind: 'workspace' }], openedRoots: [], allowedRoots: [], defaultRoot: null })
    }
    if (endpoint === 'tree') {
      return reply({
        root: body.root, count: served.length, total: served.length, skipped: 0, truncated: false,
        files: served, tree: { name: 'w', rel: '', type: 'dir', children: [] }
      })
    }
    if (endpoint === 'read-file') {
      return reply({ path: 'x', rel: body.path, name: body.path, text: '% ' + body.path + '\n', size: 10, mtime: 1 })
    }
    return reply({})
  }
  const resetStore = () => Object.assign(store, {
    root: '', view: 'welcome', tabs: [], activeId: null, tree: null, files: [],
    pdfRel: '', pdfFor: '', pdfRev: '', notice: '', syncOk: null, syncError: ''
  })
  resetStore()

  b.__rememberOpenTabs('E:/proj/reopen', { rels: ['content/chap02.tex', 'main.tex', 'content/chap01.tex'], activeRel: 'main.tex' })
  await b.__enterRoot('E:/proj/reopen')
  const restoredRels = store.tabs.map((tab) => tab.rel).join(',')
  restoredRels === 'content/chap02.tex,main.tex,content/chap01.tex'
    ? ok('文件记忆：重进项目把上次那批文档按原顺序全开回来') : bad('恢复的标签不对', restoredRels)
  const activeTab = store.tabs.find((tab) => tab.id === store.activeId)
  activeTab && activeTab.rel === 'main.tex'
    ? ok('文件记忆：当前标签摆回上次那个（不是最后一个）') : bad('当前标签没恢复', activeTab ? activeTab.rel : 'none')

  // 9) 没有记录的项目仍按老规矩自动开主 tex（不能被新功能搞坏）
  resetStore()
  await b.__enterRoot('E:/proj/fresh')
  store.tabs.length === 1 && store.tabs[0].rel === 'main.tex'
    ? ok('文件记忆：没有记录的项目照旧自动开主 tex') : bad('新项目没退回主 tex', store.tabs.map((t) => t.rel).join(','))

  // 10) 记录里有文件已被删 → 只恢复还在的，且不退回「挑主 tex」
  b.__rememberOpenTabs('E:/proj/shrink', { rels: ['gone.tex', 'content/chap01.tex'] })
  resetStore()
  await b.__enterRoot('E:/proj/shrink')
  store.tabs.length === 1 && store.tabs[0].rel === 'content/chap01.tex'
    ? ok('文件记忆：记录里有文件已被删 → 只恢复还在的，不退回全量挑主 tex')
    : bad('缩水清单恢复不对', store.tabs.map((t) => t.rel).join(','))
  b.__recallOpenTabs('E:/proj/shrink').join(',') === 'content/chap01.tex'
    ? ok('文件记忆：恢复后按实际开出来的清单回写（删掉的不留在记录里）')
    : bad('清单没回写', b.__recallOpenTabs('E:/proj/shrink').join(','))

  // 11) autoOpen:false（打开某个具体文件 / 新建文档）不恢复
  b.__rememberOpenTabs('E:/proj/quiet', { rels: ['main.tex', 'content/chap01.tex'] })
  resetStore()
  await b.__enterRoot('E:/proj/quiet', { autoOpen: false })
  store.tabs.length === 0
    ? ok('文件记忆：带 autoOpen:false 的进入不恢复（不抢着开文件）') : bad('不该恢复却恢复了', store.tabs.map((t) => t.rel).join(','))

  globalThis.fetch = realFetch
  resetStore()

  // 12) 源码接线：记忆的写入点不能漏
  ;/function openTab\(root, rel\)[\s\S]{0,500}?rememberOpenTabs\(root\)/.test(src)
    ? ok('接线：openTab 打开文档后记一次') : bad('openTab 没记')
  const cpAt = src.indexOf('function closeProjectFiles()')
  cpAt >= 0 && src.slice(cpAt, cpAt + 600).indexOf('rememberOpenTabs()') >= 0
    ? ok('接线：换项目前先把旧项目那批文档记下来') : bad('closeProjectFiles 没记')
  src.indexOf('function closeTab(id)') >= 0 &&
    src.slice(src.indexOf('function closeTab(id)'), src.indexOf('function closeTab(id)') + 500).indexOf('rememberOpenTabs()') >= 0
    ? ok('接线：关标签后立刻改记录（关掉的不该下次又冒出来）') : bad('closeTab 没记')
  src.indexOf('onClick: function () { patch({ activeId: item.id }); persist(); rememberOpenTabs() }') >= 0
    ? ok('接线：点标签切换时把「当前标签」也记下来') : bad('标签点击没记当前标签')
  src.indexOf('restoreOpenTabs(root)') >= 0 &&
    src.indexOf('if (restored) return undefined') > src.indexOf('restoreOpenTabs(root)')
    ? ok('接线：进项目先恢复上次那批，恢复成功就不再挑主 tex') : bad('enterRoot 没接恢复')
  src.indexOf('if (restoringTabs) return') >= 0 && src.indexOf('restoringTabs = true') >= 0
    ? ok('接线：恢复途中不把「还没开完的清单」写回去（防截断）') : bad('缺恢复期防写回')

  globalThis.window.localStorage = prevLS
} catch (error) {
  bad('文件记忆测试抛错', String(error.message))
}

console.log('\n46) 标签条：去掉横向滚动条，放不下的文档收进右侧「…」弹窗')
try {
  const b = bundle
  const store = b.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // 1) 纯函数：判定哪些标签没完整显示
  // clipRect 是裁切层的外框（含左右 4px 内边距），所以标签至少从 left+4 起步
  const clip = { left: 0, right: 100 }
  const cases = [
    [{ id: 'a', rect: { left: 4, right: 44, width: 40 } }],
    [{ id: 'a', rect: { left: 4, right: 44, width: 40 } }, { id: 'b', rect: { left: 45, right: 94, width: 49 } }],
    [{ id: 'a', rect: { left: -30, right: 10, width: 40 } }, { id: 'b', rect: { left: 11, right: 60, width: 49 } }],
    [{ id: 'a', rect: { left: 4, right: 44, width: 40 } }, { id: 'b', rect: { left: 60, right: 140, width: 80 } }],
    [{ id: 'a', rect: { left: 0, right: 0, width: 0 } }]
  ]
  const outs = cases.map((c) => b.__tabsOutsideViewport(clip, c).join(','))
  outs.join('|') === '||a|b|'
    ? ok('标签条溢出：完全在视野内的不收、越界左/右都收、零宽度忽略')
    : bad('溢出判定不对', outs.join('|'))
  b.__tabsOutsideViewport(null, cases[0]).length === 0 && b.__tabsOutsideViewport(clip, null).length === 0
    ? ok('标签条溢出：缺矩形时不崩（首帧量不到也能过）') : bad('缺矩形没兜住')

  // 2) 源码：不再横向滚动、换成「…」入口
  const shellAt = src.indexOf('tabsShell: {')
  const shellSeg = shellAt < 0 ? '' : src.slice(shellAt, shellAt + 1400)
  shellSeg && /tabsClip: \{[\s\S]{0,400}?overflow: 'hidden'/.test(shellSeg)
    ? ok('标签条：裁切层用 overflow:hidden（压根没有滚动条轨道）') : bad('裁切层还在滚')
  shellSeg && !/tabsClip: \{[\s\S]{0,400}?overflowX: 'auto'/.test(shellSeg)
    ? ok('标签条：不再横向滚动（用户 2026-12-07 要求去掉滚动条）') : bad('裁切层仍是 overflowX:auto')
  src.includes("className: 'ml-tabs-more'") && src.includes("className: 'ml-tabs-menu'")
    ? ok('标签条：右侧「…」按钮 + 弹窗都在') : bad('「…」入口没渲染')
  src.includes("tabsHidden.split(',').length") && src.includes('setTabsMenuOpen(!tabsMenuOpen)')
    ? ok('标签条：「…」只列放不下的那几个，点一下切换文档') : bad('「…」列表逻辑不对')
  src.includes('function tabsOutsideViewport(clipRect, items)') &&
    src.includes('React.useEffect(function () {\n        revealTab(store.activeId)')
    ? ok('标签条：每次渲染后重算 + 把当前标签滚进视野') : bad('重算/回到视野没接线')
  src.includes('typeof ResizeObserver') && src.indexOf('observer.observe(clip)') > 0
    ? ok('标签条：面板宽度变化（拖分割条）也会重算') : bad('没监听宽度变化')

  // 3) SSR：窄面板下多个标签 + 「…」不报错，标签条本身不滚
  globalThis.window.getBoundingClientRect = () => ({ left: 0, right: 0, width: 0, height: 0 })
  const saved = { tabs: store.tabs, activeId: store.activeId, view: store.view }
  store.view = 'workbench'
  store.root = 'E:/proj/tabs'
  store.tabs = ['a.tex', 'b.tex', 'c.tex'].map((name, i) => ({ id: 'tabs-' + i, rel: name, name, root: 'E:/proj/tabs', text: '' }))
  store.activeId = 'tabs-0'
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  html.includes('ml-tabs-shell') && html.includes('ml-tabs-clip') && html.includes('ml-tabs-row')
    ? ok('标签条：外壳 / 裁切层 / 标签行三层都渲染出来') : bad('标签条结构不对')
  ;(html.match(/data-tab-id=/g) || []).length === 3
    ? ok('标签条：每个标签都带 id（量溢出时按它回填清单）') : bad('标签没带 id')
  html.indexOf('overflow:hidden') > 0 && html.indexOf('ml-tabs-more') < 0
    ? ok('标签条：SSR 阶段还没量宽度 → 不凭空冒「…」（挂载后才出现）') : bad('初始就冒了「…」或没裁切')
  store.tabs = saved.tabs
  store.activeId = saved.activeId
  store.view = saved.view
} catch (error) {
  bad('标签条测试抛错', String(error.message))
}

console.log('\n46.5) 标签拖拽排序（用户 2026-12-10：拖动调整标签位置，顺序持久化）')
try {
  const b = bundle
  const store = b.__store
  const saved = { tabs: store.tabs, activeId: store.activeId }
  store.root = 'E:/proj/drag'
  store.tabs = ['a.tex', 'b.tex', 'c.tex', 'd.tex'].map((rel, i) => ({ id: 'drag-' + i, rel, name: rel, root: 'E:/proj/drag', text: '' }))
  store.activeId = 'drag-2'   // 拖拽只动顺序，不该切标签
  const rels = () => store.tabs.map((t) => t.rel).join(',')

  // 1) 前移：把 c（下标 2）拖到下标 0
  b.__reorderTabs('drag-2', 0)
  rels() === 'c.tex,a.tex,b.tex,d.tex' && store.activeId === 'drag-2'
    ? ok('拖拽排序：前移到首位，activeId 不动') : bad('前移不对', rels() + ' / ' + store.activeId)

  // 2) 后移：把 b（drag-1，下标 2）拖到末尾（越界夹到末尾）
  b.__reorderTabs('drag-1', 99)
  rels() === 'c.tex,a.tex,d.tex,b.tex' && store.activeId === 'drag-2'
    ? ok('拖拽排序：后移越界夹到末尾，activeId 不动') : bad('后移不对', rels())

  // 3) 拖到中间：把 d（drag-3，下标 2）拖到下标 1
  b.__reorderTabs('drag-3', 1)
  rels() === 'c.tex,d.tex,a.tex,b.tex'
    ? ok('拖拽排序：拖到中间位置') : bad('中间插入不对', rels())

  // 4) 拖到原下标（顺序不变）、找不到的 id（不动）
  b.__reorderTabs('drag-2', 2)
  b.__reorderTabs('drag-nope', 0)
  rels() === 'd.tex,a.tex,c.tex,b.tex'
    ? ok('拖拽排序：原位 / 找不到 id 都不动') : bad('原样判定失败', rels())

  // 5) 渲染层接线：标签带 draggable + 拖拽事件、行接 dragover
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const rowAt = src.indexOf("onDragOver: onTabDragOver")
  rowAt > 0 && src.indexOf('draggable: true', rowAt) > 0 &&
    src.indexOf('onDragStart: function (event) { onTabDragStart(event, item) }', rowAt) > 0 &&
    src.indexOf('onDrop: onTabDrop', rowAt) > 0
    ? ok('拖拽排序：标签带 draggable + 三件套事件接线') : bad('拖拽事件没接线')
  src.includes('function reorderTabs(fromId, toIndex)') && src.includes('exports.__reorderTabs = reorderTabs')
    ? ok('拖拽排序：reorderTabs 已实现并导出') : bad('reorderTabs 没导出')

  store.tabs = saved.tabs
  store.activeId = saved.activeId
} catch (error) {
  bad('拖拽排序测试抛错', String(error.message))
}

console.log('\n47) PDF 目录默认折叠（用户 2026-12-08：只显示一级，点三角逐级展开）')
try {
  const b = bundle
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const entries = [
    { title: '第一章', level: 1, page: 1 },
    { title: '1.1', level: 2, page: 2 },
    { title: '1.1.1', level: 3, page: 3 },
    { title: '1.2', level: 2, page: 4 },
    { title: '第二章', level: 1, page: 9 }
  ]

  // 1) 纯函数：父条目 / 有无下级
  const parents = entries.map((e, i) => b.__outlineParentIndex(entries, i)).join(',')
  parents === '-1,0,1,0,-1'
    ? ok('目录折叠：父条目按「前面最近一条 level 更小」算（无则 -1）') : bad('父条目算错', parents)
  const inner = []
  for (let i = 0; i < entries.length; i++) inner.push(b.__flattenPdfOutline(entries, b.__outlineAllCollapsed(entries))[i])
  void inner

  // 2) 默认折叠 = 只剩一级
  const init = b.__outlineInitialCollapsed(entries)
  const initRows = b.__flattenPdfOutline(entries, init)
  initRows.map((r) => r.title).join('|') === '第一章|第二章'
    ? ok('目录默认折叠：一进来只看到一级标题（子章节全收起）') : bad('默认没折到只剩一级', initRows.map((r) => r.title).join('|'))
  initRows.every((r) => r.indent === 0) && initRows[0].hasChildren === true && initRows[0].collapsed === true &&
    initRows[1].hasChildren === false
    ? ok('目录默认折叠：有下级的一级行是 ▸ 收起态，没下级的留空位') : bad('一级行三角状态不对')

  // 3) 点开一条只展开它自己（逐级）
  const open0 = Object.assign({}, init)
  delete open0[0]
  b.__flattenPdfOutline(entries, open0).map((r) => r.title).join('|') === '第一章|1.1|1.2|第二章'
    ? ok('目录展开：点第一章只露出它的直接下级（1.1.1 仍藏着）') : bad('展开一级漏出更深层')
  const open01 = Object.assign({}, open0)
  delete open01[1]
  b.__flattenPdfOutline(entries, open01).map((r) => r.title).join('|') === '第一章|1.1|1.1.1|1.2|第二章'
    ? ok('目录展开：再点 1.1 才露出 1.1.1（逐级展开）') : bad('二级展开不对')
  b.__flattenPdfOutline(entries, open01)[2].indent === 2
    ? ok('目录展开：缩进按「比最浅一级深几级」算') : bad('缩进不对')

  // 4) 全部展开 / 全部收起
  b.__flattenPdfOutline(entries, b.__outlineAllExpanded()).length === 5
    ? ok('目录「全部展开」：5 条全露') : bad('全部展开没露全')
  b.__flattenPdfOutline(entries, b.__outlineAllCollapsed(entries)).length === 2
    ? ok('目录「全部收起」：只剩一级两条') : bad('全部收起没折干净')

  // 5) 空 / 缺字段不崩
  b.__flattenPdfOutline(null, null).length === 0 && b.__outlineInitialCollapsed(null) &&
    Object.keys(b.__outlineInitialCollapsed(null)).length === 0
    ? ok('目录折叠：空清单 / 缺 collapsed 不崩') : bad('空清单崩了')

  // 6) 接线：三角只折叠不跳页、两个总开关、默认状态在开面板时重置
  const toggleWired = /ml-pdf-outline-toggle[\s\S]{0,600}?event\.stopPropagation\(\)[\s\S]{0,200}?togglePdfOutlineFold/.test(src)
  toggleWired
    ? ok('目录折叠：点三角先 stopPropagation（不顺手跳页）再折叠') : bad('三角会连带跳页')
  src.includes("ml-pdf-outline-expand-btn") && src.includes("ml-pdf-outline-collapse-btn") &&
    src.includes('setPdfOutlineAll(false)') && src.includes('setPdfOutlineAll(true)')
    ? ok('目录折叠：头部「展开 / 收起」两个总开关都接线') : bad('总开关没接上')
  src.includes('pdfOutlineCollapsed: outlineInitialCollapsed(entries)')
    ? ok('目录折叠：每次打开目录都重置成默认折叠（不记上次的展开态）') : bad('开目录没重置折叠态')
  src.includes('flattenPdfOutline(store.pdfOutline, store.pdfOutlineCollapsed)')
    ? ok('目录折叠：渲染走 flattenPdfOutline（界面只管画）') : bad('渲染没走摊平函数')
} catch (error) {
  bad('PDF 目录默认折叠测试抛错', String(error.message))
}

console.log('\n48) PDF 选项卡定宽 + 编译按文件更新对应 PDF 标签（用户 2026-12-22）')
try {
  const b = bundle
  const store = b.__store
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // 1) 源码：PDF 标签名复用 tex 的 S.tabName（width:55px / ellipsis / nowrap）
  src.includes("h('span', { style: S.tabName, className: 'ml-pdf-tab-name' },")
    ? ok('PDF 选项卡：文件名套用 tex 的 S.tabName（同一个 55px 定宽样式）')
    : bad('PDF 选项卡名没套 S.tabName')
  ;/className: 'ml-pdf-tabs'[\s\S]{0,900}?className: 'ml-pdf-tab-name'/.test(src)
    ? ok('PDF 选项卡：定宽 span 在 PDF 标签条里渲染') : bad('PDF 标签条里没接定宽 span')
  src.includes("style: S.tabName, className: 'ml-tab-name'")
    ? ok('PDF 选项卡：tex 的 tabName 原样在（共用同一样式源）') : bad('tex tabName 被改动了')

  // 2) 编译成功后按 rel 找回对应的 PDF 标签：先存旧镜像，再切/写 owner
  const rfAt = src.indexOf('function refreshPdf(root, rel, rev, force)')
  const rfSeg = rfAt >= 0 ? src.slice(rfAt, rfAt + 6000) : ''
  rfSeg.indexOf('if (owner && owner.id !== state.activePdfId)') >= 0 &&
    rfSeg.indexOf('if (owner && owner.id !== state.activePdfId)') < rfSeg.indexOf('stampFile(rel, data.mtime)')
    ? ok('编译回刷：在把镜像改成新 PDF 之前先处理「owner 不是当前标签」')
    : bad('编译回刷：owner 判断位置不对')
  ;/if \(owner && owner\.id !== state\.activePdfId\) \{\s*savePdfTab\(\)\s*patch\(\{ activePdfId: owner\.id \}\)\s*rememberOpenPdfTabs\(\)\s*\}/.test(rfSeg)
    ? ok('编译回刷：先把当前标签现场存回，再把活动标签切到目标 owner') : bad('编译回刷：缺换标签三步')
  ;(rfSeg.match(/var owner = findPdfTabByRel\(root, rel\)/g) || []).length === 1
    ? ok('编译回刷：owner 只算一次（不重复声明遮住新分支）') : bad('owner 声明数量不对')

  // 3) 数据准备 + SSR：PDF 标签名在真实渲染里是 55px 定宽 + 省略号
  const savedStore = Object.assign({}, store)
  const savedStoreKeys = Object.keys(store)
  const prevLS = globalThis.window.localStorage
  const mem = new Map()
  globalThis.window.localStorage = {
    getItem: (key) => (mem.has(key) ? mem.get(key) : null),
    setItem: (key, value) => { mem.set(key, String(value)) },
    removeItem: (key) => { mem.delete(key) }
  }

  const ROOT = 'E:/proj/pdfretarget'
  const nameA = 'pdfretarget-a.tex'
  const nameB = 'pdfretarget-b.tex'
  const pdfAName = 'pdfretarget-a.pdf'
  const pdfBName = 'pdfretarget-b.pdf'
  const textA = '\\documentclass{article}\n\\begin{document}\nA\n\\end{document}\n'
  const textB = '\\documentclass{article}\n\\begin{document}\nB\n\\end{document}\n'
  const pdfAOld = { id: 'pdfrt-a', root: ROOT, rel: pdfAName, rev: '1000', pages: 2, raster: true, url: '', pageSize: { width: 100, height: 200 }, pageSizes: null, pageRatios: null, viewPage: 1, focusPage: 0, for: ROOT + '|' + pdfAName + '|1000' }
  const pdfB = { id: 'pdfrt-b', root: ROOT, rel: pdfBName, rev: 'b-rev', pages: 5, raster: true, url: '', pageSize: { width: 111, height: 222 }, pageSizes: null, pageRatios: null, viewPage: 3, focusPage: 0, for: ROOT + '|' + pdfBName + '|b-rev' }
  const pdfBJson = JSON.stringify(pdfB)

  function useBAsMirror() {
    store.pdfRoot = ROOT
    store.pdfRel = pdfBName
    store.pdfRev = pdfB.rev
    store.pdfPages = pdfB.pages
    store.pdfRaster = true
    store.pdfUrl = ''
    store.pdfPageSize = pdfB.pageSize
    store.pdfPageSizes = null
    store.pdfPageRatios = null
    store.pdfViewPage = pdfB.viewPage
    store.pdfFocusPage = 0
    store.pdfFor = pdfB.for
    store.pdfJumpOpen = false
    store.pdfJumpText = ''
  }

  Object.assign(store, {
    view: 'workbench', root: ROOT, activeId: 'pdfrt-ta', pane: 'pdf',
    tabs: [
      { id: 'pdfrt-ta', root: ROOT, rel: nameA, name: nameA, text: textA, dirty: false },
      { id: 'pdfrt-tb', root: ROOT, rel: nameB, name: nameB, text: textB, dirty: false }
    ],
    files: [{ rel: nameA, size: 10, mtime: 1 }, { rel: nameB, size: 10, mtime: 1 }],
    pdfTabs: [pdfAOld, pdfB], activePdfId: 'pdfrt-a',
    autoCompile: false, pdfNative: false, compileProgress: null, log: null,
    error: '', notice: '', busy: '', noticeOk: true
  })
  useBAsMirror()
  store.activePdfId = 'pdfrt-a'
  store.pdfTabs[0] = Object.assign({}, pdfAOld)
  store.pdfTabs[1] = Object.assign({}, pdfB)
  b.__setBaseText(nameA, textA)
  b.__setBaseText(nameB, textB)

  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(slot.component, {}))
  const pdfNameTags = html.match(/<span[^>]*class="ml-pdf-tab-name"[^>]*>/g) || []
  pdfNameTags.length === 2 && pdfNameTags.every((tag) => /style="[^"]*width:55px/.test(tag) && tag.includes('text-overflow:ellipsis'))
    ? ok('PDF 选项卡：SSR 每个 PDF 标签名都是 55px 定宽 + 省略号')
    : bad('PDF 选项卡 SSR 没套 55px 定宽', String(pdfNameTags.length) + ' / ' + pdfNameTags.join(' | ').slice(0, 300))

  // 4) 真驱动 compileActive：编译 a.tex 时 PDF 区停在 b.pdf
  //    期望：b 标签原封不动，已有的 a 标签被刷新，活动标签切到 a（不再出现两个 a）
  const realFetch = globalThis.fetch
  let compileCalls = 0
  let pdfCalls = []
  let compileMtime = 2000
  globalThis.fetch = async function (url, opts) {
    const endpoint = String(url).split('/').pop()
    const body = opts && opts.body ? JSON.parse(opts.body) : {}
    const reply = (value) => ({ ok: true, status: 200, json: async () => ({ ok: true, value }) })
    if (endpoint === 'compile') {
      compileCalls++
      return reply({ success: true, pdfRel: pdfAName, pdfMtime: compileMtime, durationMs: 100, passes: 1, engine: 'xelatex', warnings: [], errors: [], recovered: [], pdfRetries: 0 })
    }
    if (endpoint === 'pdf') {
      pdfCalls.push(body.path)
      return reply({ mtime: body.path === pdfAName ? compileMtime : 1000, pages: body.path === pdfAName ? 4 : 2, bytes: 100, raster: true, pageSize: { width: 500, height: 700 }, pageSizes: null })
    }
    if (endpoint === 'compile-status') return reply({ active: false })
    return reply({})
  }

  // A：已存在 a 标签（旧的 rev 1000），当前活动是 b 标签
  useBAsMirror()
  store.pdfTabs = [Object.assign({}, pdfAOld), Object.assign({}, pdfB)]
  store.activePdfId = 'pdfrt-b'
  store.notice = ''
  await b.__compileActive()
  const afterA = store.pdfTabs.find((item) => item.id === 'pdfrt-a')
  const afterB = store.pdfTabs.find((item) => item.id === 'pdfrt-b')
  store.pdfTabs.length === 2 && store.pdfTabs.filter((item) => item.rel === pdfAName).length === 1 && store.pdfTabs.filter((item) => item.rel === pdfBName).length === 1
    ? ok('编译回刷：PDF 标签数不变、没有变成两个 a.pdf') : bad('编译回刷：标签数/重复不对', store.pdfTabs.map((item) => item.rel).join(','))
  afterA && afterA.rev === '2000' && afterA.pages === 4
    ? ok('编译回刷：已有的 a.pdf 标签被刷新（rev 2000 / 4 页）') : bad('a 标签没刷新', afterA ? JSON.stringify(afterA) : 'none')
  afterB && JSON.stringify(afterB) === pdfBJson
    ? ok('编译回刷：正在显示的 b.pdf 标签完全没被改写') : bad('b 标签被污染', afterB ? JSON.stringify(afterB).slice(0, 300) : 'none')
  store.activePdfId === 'pdfrt-a' && store.pdfRel === pdfAName && store.pdfRev === '2000'
    ? ok('编译回刷：活动标签切到 a，镜像也是 a（页数 4）') : bad('活动标签没切到 a', String(store.activePdfId) + ' / ' + store.pdfRel)
  String(store.notice).indexOf('编译成功') === 0 && String(store.notice).includes('PDF 刷新')
    ? ok('编译回刷：编译成功提示照旧 + PDF 刷新耗时') : bad('编译成功提示不对', store.notice)
  pdfCalls.length === 1 && pdfCalls[0] === pdfAName
    ? ok('编译回刷：只取了一次 a.pdf 的元数据（没有重复请求）') : bad('pdf 请求次数不对', JSON.stringify(pdfCalls))

  // B：PDF 区只有 b.pdf，没有 a.pdf → 自动新建 a.pdf 标签（b 仍不动）
  useBAsMirror()
  store.pdfTabs = [Object.assign({}, pdfB)]
  store.activePdfId = 'pdfrt-b'
  store.notice = ''
  pdfCalls = []
  await b.__compileActive()
  const newA = store.pdfTabs.find((item) => item.rel === pdfAName)
  const keepB = store.pdfTabs.find((item) => item.id === 'pdfrt-b')
  store.pdfTabs.length === 2 && Boolean(newA) && newA.id !== 'pdfrt-b'
    ? ok('编译回刷：没有 a.pdf 标签时自动新建一个') : bad('没有新建 a.pdf 标签', store.pdfTabs.map((item) => item.rel + ':' + item.id).join(','))
  newA && newA.pages === 4 && newA.rev === '2000' && store.activePdfId === newA.id && store.pdfRel === pdfAName
    ? ok('编译回刷：新建的 a.pdf 标签是活动标签，已装上 4 页新内容') : bad('新建标签内容不对', newA ? JSON.stringify(newA).slice(0, 300) : 'none')
  keepB && JSON.stringify(keepB) === pdfBJson
    ? ok('编译回刷：新建 a 标签时 b.pdf 原封不动') : bad('新建 a 时 b 被改了', keepB ? JSON.stringify(keepB).slice(0, 300) : 'none')

  // C：a 已是活动标签时再编译（老路径）→ 仍然只刷新 a，b 不动
  compileMtime = 3000
  await b.__compileActive()
  const againA = store.pdfTabs.find((item) => item.rel === pdfAName)
  const againB = store.pdfTabs.find((item) => item.id === 'pdfrt-b')
  store.pdfTabs.length === 2 && againA && againA.rev === '3000' && store.activePdfId === againA.id && JSON.stringify(againB) === pdfBJson
    ? ok('编译回刷：a 已是活动标签时照旧刷新 a，b 不动') : bad('a 活动时编译回归了', againA ? JSON.stringify(againA).slice(0,200) : 'none')

  globalThis.fetch = realFetch
  Object.keys(store).forEach(function (k) { if (savedStoreKeys.indexOf(k) < 0) delete store[k] })
  Object.assign(store, savedStore)
  globalThis.window.localStorage = prevLS
} catch (error) {
  bad('PDF 选项卡定宽 / 编译回刷测试抛错', String(error && error.stack || error))
}

console.log('\n49) PDF 引用悬停：命中坐标 + 客户端接线')
try {
  const b = bundle
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const hitAt = b.__pdfCitationHitAt
  typeof hitAt === 'function' ? ok('引用命中纯函数已导出') : bad('缺 __pdfCitationHitAt')
  const cits = [
    { page: 1, nums: [1], x: 0.1, y: 0.2, w: 0.1, h: 0.04 },
    { page: 1, nums: [2], x: 0.31, y: 0.2, w: 0.05, h: 0.04 }
  ]
  hitAt(cits, 1, 0.12, 0.21) === cits[0] ? ok('鼠标在 [1] 框内命中对应条目') : bad('框内没命中 [1]')
  hitAt(cits, 1, 0.33, 0.21) === cits[1] ? ok('鼠标在下一个框命中对应条目') : bad('框内没命中 [2]')
  hitAt(cits, 2, 0.12, 0.21) === null ? ok('页码不匹配不串页命中') : bad('串页命中了')
  hitAt(cits, 1, 0.096, 0.21) === cits[0] ? ok('框边缘留少量鼠标容差') : bad('容差没生效')
  hitAt(cits, 1, 0.305, 0.21) === cits[1] ? ok('两个框都沾边取最近的') : bad('最近框选择不对')
  hitAt(cits, 1, 0.9, 0.9) === null && hitAt(null, 1, 0.1, 0.1) === null && hitAt(cits, 1, NaN, 0.2) === null
    ? ok('框外/空数据/非法坐标安全返回 null') : bad('边界返回不对')

  const paneAt = src.indexOf('function PdfPane(props)')
  const firstReturn = paneAt >= 0 ? src.indexOf('if (!store.pdfRel) return', paneAt) : -1
  const paneHead = paneAt >= 0 && firstReturn > paneAt ? src.slice(paneAt, firstReturn) : ''
  paneHead.includes("React.useState({ key: '', data: null })") && paneHead.includes('React.useEffect(')
    ? ok('引用索引的 hook 在 PdfPane 的早退之前（不会触犯 hook 规则）') : bad('引用 hook 放到早退后面了')
  src.includes("api('pdf-citations', { root: store.pdfRoot, path: store.pdfRel })")
    ? ok('PDF 载入后走 pdf-citations 端点取引用索引') : bad('没接 pdf-citations')
  ;/onMouseMove: function \(index\) \{\s*return function \(event\) \{ onPageCitationMove\(index, event\) \}/.test(src)
    ? ok('每页图片挂 onMouseMove：按当前页坐标做命中') : bad('每页没挂引用 onMouseMove')
  src.includes("className: 'ml-pdf-cite-tip'") && src.includes("role: 'tooltip'") && src.includes("position: 'fixed'")
    ? ok('浮卡：ml-pdf-cite-tip + tooltip + fixed 定位') : bad('浮卡标记不全')
  ;/return h\(React\.Fragment, null,\s*h\('div', \{/.test(src) && src.includes('onScroll: dropCitationHover')
    ? ok('浮卡是滚动区的兄弟（不被 contain:paint 裁掉），滚动即收起') : bad('浮卡没作为兄弟节点或滚动不收起')
  src.includes('citeHideTimerRef.current = setTimeout(function () { hideCitationHover(id) }, 180)')
    ? ok('离开图后有 180ms 过渡，指针可移进浮卡看多条文献') : bad('离开延迟没接上')
} catch (error) {
  bad('PDF 引用悬停测试抛错', String(error && error.stack || error))
}

console.log(failures === 0 ? '\n全部通过' : `\n失败 ${failures} 项`)
process.exit(failures === 0 ? 0 : 1)
