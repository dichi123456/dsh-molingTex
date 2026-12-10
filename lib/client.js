/**
 * dsh-plugin-moling-latex —— 浏览器半侧（右侧栏标签页）
 *
 * 形态：在 DSH 右侧栏注册一个「墨灵 LaTeX」标签页类型（与 文档 / 文件 / 指南 并列），
 * 指南页里有一张入口卡片。
 *
 * 布局（对齐墨灵TeX 桌面版）：
 *   ┌ 顶栏：工作区 / 目录 / 文件 / 树 / 保存 / 编译 ─────────────┐
 *   ├ 左：标签条 + 编辑器（占满）      ┬ 右：日志 ↔ PDF 切换       ┤
 *   │   · 文件树是浮在这一栏上的抽屉   │   （主文件 tex | pdf 左右） │
 *   └ 状态行 ──────────────────────────────────────────────────┘
 *
 * 主题：只用 DSH 的主题 token（--dsw-alias-*），因此亮/暗两套自动跟随，
 * 不在样式里写死颜色（PDF 页面本身的白底来自 PDF 内容）。
 *
 * 数据：同源 fetch('/moling/api/<endpoint>')，与同机插件 dsh-drawai 的做法一致。
 * 状态：模块级 store（组件卸载/重建不丢）+ localStorage。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-moling-latex',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement
    /**
     * DSH 自带的 markdown 渲染器（平台模块表 PLATFORM_MODULES 里的
     * `@deepseek-ai/dsh-client-ui-primitives`）。用它而不是自己写：GFM 表格、
     * 代码高亮、任务列表、脚注、KaTeX 公式它全都有，而且样式跟着主题走。
     * 拿不到就退回 null —— 预览按钮会相应地消失，绝不因为缺依赖把面板搞崩。
     */
    var MarkdownText = (function () {
      try {
        var primitives = require('@deepseek-ai/dsh-client-ui-primitives')
        return primitives && primitives.MarkdownText ? primitives.MarkdownText : null
      } catch (error) {
        return null
      }
    })()

    /** 标签类型身份（也是正文槽位的 key）。 */
    var ID = 'dsh-plugin-moling-latex'
    /** 标签种类（右栏按 kind 派发正文）。 */
    var KIND = 'moling'
    var API = '/moling/api'
    var STORE_KEY = 'moling_latex.panel.v3'
    var LINE_H = 18
    /**
     * 编辑器两层的行号栏宽度（px）：textarea 靠 padding-left 让位，高亮层靠负 text-indent 拉回。
     * 两边必须一致，否则第一列字就整体错位。
     */
    var GUTTER = 56

    /**
     * 平台滚动条宽度（一次探测：塞一个隐藏的 overflow:scroll 元素量 offsetWidth - clientWidth）。
     *
     * 为什么必须两边一样宽：textarea 有滚动条时内容宽度少一个滚动条（约 15px），
     * 高亮层没有滚动条 → 两层换行点不同 → 视觉字形与光标所在字符整体错位，
     * 删除会删到前面去。以前靠 ResizeObserver 量，可文本从空变成有内容时
     * textarea 的**边框盒**没变、观察器不触发 → 量到 0，补偿失效。
     * 现在：textarea 用 `scrollbar-gutter: stable` 永远预留那条槽，
     * 高亮层永远补同样宽度 —— 与内容多少无关，恒定相等。
     */
    var scrollbarProbe = { width: null }

    function scrollbarWidthPx() {
      if (scrollbarProbe.width !== null) return scrollbarProbe.width
      var width = 0
      try {
        var probe = document.createElement('div')
        probe.style.cssText = 'position:absolute;top:-9999px;left:-9999px;width:100px;height:100px;overflow:scroll'
        document.body.appendChild(probe)
        width = Math.max(0, probe.offsetWidth - probe.clientWidth)
        document.body.removeChild(probe)
      } catch (error) {
        width = 0
      }
      scrollbarProbe.width = width
      return width
    }
    /**
     * 预览栅格化的 dpi（固定值，不再给用户选）。
     * 96 ≈ 屏幕 1:1，够看清正文又远小于设备像素级渲染的成本；
     * 降分辨率是刻意的——PDF 阅读器按设备像素渲染，滚动时整页重绘，成本压不下来。
     * 用户 2026-11-16 要求去掉顶栏的清晰度下拉，这里固定一档。
     */
    var PDF_DPI = 96

    /* ------------------------------------------------------------------ *
     * 数据通道
     * ------------------------------------------------------------------ */

    function describe(failure) {
      var message = String(failure && failure.message ? failure.message : failure)
      if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
        return '连不上宿主的数据通道（' + message + '）。多半是插件未挂载：在「设置 → 插件」里确认 moling_latex 已启用，或重开 DSH。'
      }
      return message
    }

    function api(endpoint, payload, options) {
      var opts = { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) }
      // 只有明确传了 signal 才带上（编译取消用）；别无条件加，免得老调用处行为变化
      if (options && options.signal) opts.signal = options.signal
      return fetch(API + '/' + endpoint, opts).catch(function (failure) {
        throw new Error(describe(failure))
      }).then(function (response) {
        return response.json().catch(function () { return null }).then(function (json) {
          if (!response.ok || !json || json.ok !== true) {
            var failure = new Error((json && json.error) || ('HTTP ' + response.status))
            // 宿主会把 conflict（磁盘版本变了）/ busy（文件被占用）这类可分辨错误
            // 放进 code，面板据此给出不同的处理方式，而不是一律当成"保存失败"
            if (json && json.code) failure.code = String(json.code)
            throw failure
          }
          return json.value
        })
      })
    }

    function base64ToBlobUrl(base64, type) {
      var binary = atob(base64)
      var bytes = new Uint8Array(binary.length)
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return URL.createObjectURL(new Blob([bytes], { type: type }))
    }

    /* ------------------------------------------------------------------ *
     * 亮/暗：按页面实际底色判断，交给原生控件（select 弹层、滚动条、光标）
     * 一个匹配的 color-scheme；并在 <html> 属性变化时重新判断。
     * ------------------------------------------------------------------ */

    function detectScheme() {
      try {
        var probes = [document.body, document.documentElement]
        for (var i = 0; i < probes.length; i++) {
          if (!probes[i]) continue
          var bg = getComputedStyle(probes[i]).backgroundColor || ''
          var match = bg.match(/(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
          if (!match) continue
          var luma = (0.299 * Number(match[1]) + 0.587 * Number(match[2]) + 0.114 * Number(match[3])) / 255
          return luma < 0.5 ? 'dark' : 'light'
        }
      } catch (error) { /* 读不到就按暗色 */ }
      return 'dark'
    }

    function watchScheme() {
      // 只在「主题相关属性」变化时重算，且用 rAF 合并：
      // 外壳做面板动画时会连续改 <html> 的 style，跟着每条都 getComputedStyle 会强制重排 → 全局卡顿。
      var pending = false
      var applyScheme = function () {
        pending = false
        var next = detectScheme()
        if (next !== state.scheme) patch({ scheme: next })
      }
      var schedule = function () {
        if (pending) return
        pending = true
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyScheme)
        else setTimeout(applyScheme, 60)
      }
      applyScheme()
      var observer = null
      try {
        observer = new MutationObserver(schedule)
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'data-appearance']
        })
      } catch (error) { /* 没有 MutationObserver 就只在装载时判断一次 */ }
      return function () { if (observer) observer.disconnect() }
    }

    /* ------------------------------------------------------------------ *
     * 模块级 store
     * ------------------------------------------------------------------ */

    var state = {
      ctx: null,
      view: 'welcome',       // 'welcome' 启动页 | 'workbench' tex|pdf 工作台
      online: '',
      status: null,
      workspaces: [],
      root: '',
      tree: null,
      files: [],
      total: 0,
      skipped: 0,
      truncated: false,
      expanded: {},
      treeOpen: false,
      filter: '',
      tabs: [],
      activeId: null,
      log: null,
      pane: 'pdf',
      pdfUrl: '',           // 回退用：整份 PDF 的 blob（浏览器内置阅读器）
      pdfRel: '',
      pdfRoot: '',
      pdfRev: '',           // PDF mtime，作为图片的缓存键
      pdfPages: 0,          // 页数（0 = 还不知道 / 拿不到）
      pdfRaster: true,      // true = 降分辨率图片预览；false = 回退内置阅读器
      // 原生渲染（D 方案，用户 2026-11-28）：true = 整份 PDF 交给浏览器内嵌阅读器（矢量、
      // 不用 pdftoppm），最快；代价是拿不到页码/点击定位，所以默认关，按需打开。
      pdfNative: false,
      pdfZoom: 1,           // 预览缩放（Ctrl + 滚轮，0.5–3）
      // PDF 反色预览（夜间看白底论文刺眼）：只影响右栏预览，投屏/观众窗不受影响
      pdfInvert: false,
      // 编译进行中：{ step, startedAt, file, engine } —— 顶栏按钮显示「编译中… 3.2s」并可点取消
      compileProgress: null,
      // 当前正在看第几页（滚到哪页就是哪页）：顶栏「第 x / N 页」按钮显示它。
      // 只是阅读位置，不进会话隔离清单，也不写 localStorage。
      pdfViewPage: 1,
      pdfJumpOpen: false,   // 顶栏页数按钮展开的「跳到第 N 页」输入框
      pdfJumpText: '',
      pdfPageSize: null,    // 首页尺寸（PDF 点），定位环换算百分比要用
      // 逐页尺寸（pt，宿主 pdfinfo 逐页给）：幻灯片 4:3 / 16:9、论文里插横版大图，
      // 每页长宽比都可能不同，一律按 A4 占位就会把页面拉变形。
      pdfPageSizes: null,
      // 实测覆盖：图片 onLoad 后按 naturalWidth/naturalHeight 记下真实比例。
      // pdfinfo 的 Page size 不含 /Rotate，而 pdftoppm 会把旋转烘进像素 —— 以像素为准。
      pdfPageRatios: null,
      pdfFocusPage: 0,      // 需要滚到第几页（0 = 不动）
      // 投屏放映（PPT 放映 + 演讲者视图）。presentOn 只用来让顶栏按钮换文案，
      // presentDpi 是这台机器的偏好（写 localStorage），**都不进 SESSION_FIELDS**：
      // 放映窗只认点「投屏」那一刻的快照，切会话一律停。
      presentOn: false,
      presentDpi: 144,
      syncMark: null,       // {page,x,y}：SyncTeX 定位点（PDF 点坐标，用于画环）
      flashLine: 0,         // 跳转/定位的目标行（让编辑器把它闪一下，跳了才看得见）
      flashAt: 0,           // 触发时间戳：同一个行号重复跳也要重新闪
      syncBusy: '',
      syncNotice: '',       // 定位结果显示在底部状态栏（不占用预览区）
      menu: null,           // 编辑器右键菜单 {x, y, line}
      compileMenu: false,   // 编译分体按钮的小三角展开状态
      outlineOpen: false,   // 「提纲」浮层
      outline: null,        // {sections:[{level,title,line}], lines, labels, cites}
      outlineBusy: '',
      // 查找 / 替换浮层（照搬墨灵桌面版那套 UI，见 SearchPanel）：
      // 这些是「这台机器上的使用偏好」，跟具体项目无关 → 不进 SESSION_FIELDS。
      searchOpen: false,
      searchReplaceOpen: false,   // 第二行（替换）是否展开
      searchQuery: '',
      searchReplace: '',
      searchCase: false,          // Aa 区分大小写
      searchRegex: false,         // .* 正则
      searchIndex: 0,             // 当前命中序号（1 起；0 = 没有）
      searchNotice: '',
      // 全项目搜索（宿主 search 端点）：结果属于「这个项目」，所以进 SESSION_FIELDS。
      projSearchOpen: false,
      projSearchQuery: '',
      projSearchCase: false,
      projSearchRegex: false,
      projSearchBusy: '',
      projSearchResult: null,     // { matches, truncated, scanned, files, query }
      projSearchNotice: '',
      // 全项目替换（v2.0.2，用户 2026-12-06）：跟「文档内替换」是两套，互不覆盖
      projSearchReplaceOpen: false,   // 第二行（替换）展开
      projSearchReplace: '',          // 替换为
      projReplaceBusy: '',            // '' | 'replace' | 'replaceOne'
      projReplaceNotice: '',          // 结果/错误

      // 项目里所有 .bib 的文献 key（宿主 bib 端点，\cite 补全用）；也是项目级
      bibEntries: [],
      // A 组新增：引用检查浮层（跨文件扫 \ref / \cite）。独立于上面所有面板，互不干扰。
      toolBoxOpen: false,          // 引用检查浮层开着没
      // 公式实时预览（新增）：光标停在公式里，右下角浮一张 KaTeX 卡。
      // 开关是这台机器的偏好 → 跟着 persist 走；卡片内容属于「此刻在看什么」→ 不进 SESSION_FIELDS。
      mathPreviewOpen: false,      // 开关（fabBar 里的 Σ）
      mathPreviewSrc: '',          // 此刻卡片里的公式源码（空 = 不显示卡片）
      mathPreviewKind: '',         // 'inline' | 'display'（决定卡片标题与字号）
      // Git 面板（v1.1.11）：默认收着，点顶栏红色「GIT」按钮从右侧滑出。
      // 现场类（面板开着没 / 当前展开哪个文件 / diff 文本）进 SESSION_FIELDS，
      // 因为每个项目仓库的改动各不相同；纯偏好不进。
      // 工作台布局（用户 2026-12-02）：'split' 拆分（现状）| 'editor' 仅编辑器 | 'pdf' 仅 PDF
      layoutMode: 'split',
      layoutMenu: false,      // 布局下拉展开状态
      gitOpen: false,
      // Git 列宽度（用户 2026-12-01：pdf | git 之间那条线要能拖）。0 = 用默认 340px。
      gitW: 0,
      gitCommitMessage: '',   // 面板里的提交信息（同步时用它，空则自动生成）
      gitCommitMenu: false,   // 提交分体按钮右三角的下拉展开状态
      // 提交历史折叠（用户 2026-12-01：照 VS Code 的历史样式 + 可折叠）。
      // 默认**展开**（折叠关闭）—— 用户后来明确「折叠默认关闭」；折叠后历史条贴面板底部。
      gitLogCollapsed: false,
      // 提交历史区高度（用户 2026-12-01：历史区上方那条线要能拖）。0 = 自动分配。
      gitLogH: 0,
      gitInfo: null,          // { isRepo, gitPath, top, branch, ahead, behind, upstream, files, notice }
      gitBusy: '',            // '' | 'status' | 'push' | 'sync' | 'switch' | 'log' | 'diff' | 'show'
      gitNotice: '',
      gitSelected: '',        // 当前展开 diff 的文件 rel
      gitDiff: null,          // { rel, staged, untracked, text }
      gitLog: null,           // [{ hash, date, subject }]
      gitLogNotice: '',
      gitBranches: [],        // [{ name, current, upstream }]
      gitShowHash: '',        // 展开的提交号（空 = 没展开）
      gitShowFiles: null,
      refCheck: null,             // 宿主 refcheck 端点的结果
      refCheckBusy: '',
      refCheckNotice: '',
      pdfFor: '',
      // PDF 多开：每个 PDF 自己一份现场（root/rel/rev/页数/回退 blob/阅读位置）。
      // 上面那批 pdf* 字段永远是「当前活动 PDF 标签」的镜像 —— 切标签时把旧的一份
      // 存回 pdfTabs 里、把新的一份装上，跟会话分片（sessionShards）是同一套路。
      pdfTabs: [],
      activePdfId: null,
      mode: 'full',
      engine: 'auto',
      busy: '',
      error: '',
      notice: '',
      noticeOk: true,     // 编译/保存结果：true 绿色、false 红色（显示在底部状态栏居中）
      recents: [],
      scheme: 'dark',
      // 模板库（宿主 templates 端点拉来）：清单 + 分类 + 搜索词 + 当前分类
      templates: [],
      templateCategories: [],
      templateQuery: '',
      templateCategory: '',
      templateBusy: '',
      // 模板库二级弹窗：启动页只留一个入口，点开后在弹窗里挑模板
      templatesOpen: false,
      templateStep: 'list',   // 'list' 挑模板 | 'target' 选存放位置（新建文件）
      templatePick: null,     // 选中的模板对象；{ blank: true } 表示空白 ctexart 骨架
      templateTarget: '',     // 第二步选中的存放目录（空 = 还没选）
      // 右栏（PDF/日志）占正文区的比例
      split: 0.45,
      // 文件树抽屉：0 = 自适应（高度按可见行数、宽度按最长文件名）；
      // 用户拖过右边框后记像素宽度，双击边框恢复自适应。
      treeW: 0,
      wrap: true,          // 编辑器软换行（大文件可关掉换行减轻原生 textarea 重排）
      autoCompile: false,  // 「自编」：保存 / 外部同步后自动编译一次（默认关）
      sessionId: '',       // 当前会话 id（造真 chip 时用来取会话作用域 ctx）
      inputSnap: null,     // 输入框 InputState 快照（由 InputBridge 渲染期桥接进来）
      saveMode: 'manual',  // 保存方式：'manual' 手动（Ctrl+S/点按钮）| 'auto' 停止输入后自动存
      saveMenu: false,     // 保存分体按钮的小三角展开状态
      // 上一次保存被「磁盘版本变了」拦下：再点一次保存就带 force 覆盖（瞬态，不进会话分片）
      saveConflict: false,
      // 文件树右键菜单：{ x, y, rel, kind, name }（rel 为空串 = 空白处右键 → 在根目录新建）
      treeMenu: null,
      // 文件树"复制"的剪贴板：{ root, rel, kind }（只记路径，粘贴时才真正拷）
      treeClip: null,
      // 文件树的新建 / 重命名输入框与删除确认（Electron 不支持 window.prompt / confirm，
      // 所以这两步都在面板里自绘；见 treeNewFile / treeDelete 那段注释）
      treePrompt: null,
      treeConfirm: null,
      // PDF 目录（书签）浮层：open / busy / 条目 / 空态提示
      pdfOutlineOpen: false,
      pdfOutlineBusy: false,
      pdfOutline: [],
      // 折叠状态：{ 条目下标: true } = 这一条的下级收起（默认只露一级，见 outlineInitialCollapsed）
      pdfOutlineCollapsed: {},
      pdfOutlineNotice: '',
      dragging: false,
      booted: false,
      // 自动同步指示灯：null=还没跑过 / true=通 / false=失败（syncError 是原因）
      syncOk: null,
      syncError: ''
    }

    var listeners = new Set()
    var nextId = 1

    /* 外部改动同步（大模型 / 别的编辑器改磁盘 → 面板自己跟上）：
       stamps = 每个文件上次见到的「mtime|size」版本戳，treeSignature = 文件清单签名。 */
    var stamps = {}
    var treeSignature = ''
    var missingNoticed = {}   // 文件在清单里消失时只提示一次（不关标签，见 applySyncSnapshot）
    var enteringRoot = false  // 正在进项目：这期间暂停轮询，避免同步把刚打开的主 tex 当成"已删除"
    var watchTimer = null
    var watchBusy = false
    var watchStartedAt = 0     // 本轮请求开始的时刻：请求万一卡死，6 秒后放行，不会永久锁住
    var syncFailAt = 0         // 失败红字的节流时间
    /* 「这次改动是不是我自己写下去的」——分开自写与外部改（用户 2026-11-16 报的抽搐）：
       · writtenAt[rel] = 自己 write-file 落盘的时刻；这之后 2 秒内的 mtime 变化一律不算外部改
       · knownHash[rel] = 标签里那份文本的指纹；reloadTab 读回来先比指纹，
         内容一样就只盖戳、绝不 setDoc（setDoc 会把视口带到光标处，正在打字就被打断） */
    var writtenAt = {}
    var knownHash = {}
    var pendingChange = {}
    /* 三方合并（v1.1.3）：baseText[rel] = 上一次「从磁盘读到 / 自己写成功」的**全文**。
       只存指纹（knownHash）没法做 diff3 —— 必须留全文才能算出「我改了什么、他改了什么」。
       更新点三处：openTab 读盘成功、saveTab 写盘成功、reloadTab 重读成功；切会话要清。 */
    var baseText = {}
    // 自写宽限期必须 > 轮询间隔（2 秒）一倍：原来是 2000ms，正好卡在边界 ——
    // 保存落盘后下一轮轮询经常刚好超过 2 秒，于是「自己写的内容」被当成外部改动：
    // 编辑区整篇 setDoc（视口跳）、状态栏误报「已同步」、还把标绿队列冲掉。
    // 用户 2026-11-27 报的「大模型改完不刷新 / 浅绿又没了」有一半是这个。
    var SELF_WRITE_GRACE_MS = 6000
    /* 编译进行中：比 state.busy 可靠（busy 会被 save/pdf/open 改写），
       编译期间冻结外部同步，等编译结束只刷一次最终结果 */
    var compiling = false
    var pendingSyncAfterCompile = false

    function emit() {
      listeners.forEach(function (listener) {
        try { listener() } catch (error) { /* 单个订阅者出错不影响其它 */ }
      })
    }

    function patch(next) {
      Object.assign(state, next)
      emit()
    }

    function subscribe(listener) {
      listeners.add(listener)
      return function () { listeners.delete(listener) }
    }

    /* ------------------------------------------------------------------ *
     * 会话隔离（用户需求：A 会话进项目 A，切到 B 会话进项目 B，两边互不影响）
     *
     * 右栏 tab body 的槽位是 `scope:'session'`，每个会话各挂一份 Body；
     * 但这份 store 是**模块级**的，所有 Body 共用同一个对象 —— 于是在 A 会话
     * 进了项目 A，切到 B 会话照样显示项目 A。
     *
     * 做法：切会话时把「项目相关」的那批字段整块存进 shards[旧会话]，
     * 再把 shards[新会话] 装回来（没存过 → 回启动页，绝不把上一个会话的项目带过来）。
     * 设置类字段（编译方式/引擎/分栏宽/清晰度/最近打开…）**不参与隔离**：
     * 它们是这台机器的偏好，不是某个项目的状态。
     * ------------------------------------------------------------------ */

    /** 参与会话隔离的字段（其余字段全局共享）。 */
    var SESSION_FIELDS = [
      'view', 'root', 'tree', 'files', 'total', 'skipped', 'truncated',
      'expanded', 'treeOpen', 'filter', 'tabs', 'activeId', 'log', 'pane',
      'pdfUrl', 'pdfRel', 'pdfRoot', 'pdfRev', 'pdfPages', 'pdfRaster',
      'pdfPageSize', 'pdfPageSizes', 'pdfPageRatios', 'pdfFocusPage', 'pdfViewPage', 'pdfFor', 'syncMark', 'syncNotice',
      'pdfTabs', 'activePdfId',
      'outline', 'outlineOpen', 'menu', 'compileMenu', 'notice', 'noticeOk',
      'syncOk', 'syncError', 'error',
      'projSearchOpen', 'projSearchQuery', 'projSearchCase', 'projSearchRegex',
      'projSearchBusy', 'projSearchResult', 'projSearchNotice', 'bibEntries',
      'projSearchReplaceOpen', 'projSearchReplace', 'projReplaceBusy', 'projReplaceNotice',
      'toolBoxOpen', 'refCheck', 'refCheckBusy', 'refCheckNotice',
      // Git 面板现场：每个项目的改动/历史各不相同，必须跟着会话（项目）走
      'gitOpen', 'gitW', 'gitLogH', 'gitInfo', 'gitBusy', 'gitNotice', 'gitSelected', 'gitDiff',
      'gitLog', 'gitLogNotice', 'gitBranches', 'gitShowHash', 'gitShowFiles', 'gitCommitMessage', 'gitCommitMenu', 'gitLogCollapsed'
    ]

    var sessionShards = {}
    var currentSession = ''

    /** 一份空会话：除设置类字段外，全部回到「刚打开面板」的样子。 */
    function blankSession() {
      return {
        view: 'welcome', root: '', tree: null, files: [], total: 0, skipped: 0,
        truncated: false, expanded: {}, treeOpen: false, filter: '',
        tabs: [], activeId: null, log: null, pane: 'pdf',
        pdfUrl: '', pdfRel: '', pdfRoot: '', pdfRev: '', pdfPages: 0,
        pdfRaster: true, pdfPageSize: null, pdfPageSizes: null, pdfPageRatios: null,
        pdfFocusPage: 0, pdfViewPage: 1, pdfFor: '', pdfTabs: [], activePdfId: null,
        syncMark: null, syncNotice: '', outline: null, outlineOpen: false,
        menu: null, compileMenu: false, notice: '', noticeOk: true,
        syncOk: null, syncError: '', error: '',
        projSearchOpen: false, projSearchQuery: '', projSearchCase: false,
        projSearchRegex: false, projSearchBusy: '', projSearchResult: null,
        projSearchNotice: '', bibEntries: [],
        projSearchReplaceOpen: false, projSearchReplace: '', projReplaceBusy: '',
        projReplaceNotice: '',
        toolBoxOpen: false, refCheck: null, refCheckBusy: '',
        refCheckNotice: '',
        gitOpen: false, gitW: 0, gitLogH: 0, gitCommitMessage: '', gitCommitMenu: false, gitLogCollapsed: false, gitInfo: null, gitBusy: '', gitNotice: '', gitSelected: '',
        gitDiff: null, gitLog: null, gitLogNotice: '', gitBranches: [], gitShowHash: '',
        gitShowFiles: null,
        stamps: {}, treeSignature: ''
      }
    }

    /** 把当前项目状态整块摘下来（含外部同步用的版本戳）。 */
    function captureSession() {
      var snap = {}
      for (var i = 0; i < SESSION_FIELDS.length; i++) snap[SESSION_FIELDS[i]] = state[SESSION_FIELDS[i]]
      snap.stamps = stamps
      snap.treeSignature = treeSignature
      return snap
    }

    /**
     * 切到某个会话：先存旧的、再装新的。
     * 只在该会话的右栏可见时调用 —— 隐藏着的那份不许抢当前指针。
     * @returns 是否真的切换了（同一个会话重复调用是空操作）
     */
    function switchSession(id) {
      var key = String(id || '')
      if (!key || key === currentSession) return false
      if (currentSession) sessionShards[currentSession] = captureSession()
      currentSession = key
      var snap = sessionShards[key]
      if (!snap) {
        // 这个会话还没进过项目：回启动页。
        // 注意**不要**回收 state.pdfUrl：它属于刚被摘走的那个会话（已经在 shard 里），
        // 回收了下次切回去 PDF 预览就是一张破图。blob 的生命周期由 refreshPdf 管。
        snap = blankSession()
      }
      var next = {}
      for (var i = 0; i < SESSION_FIELDS.length; i++) next[SESSION_FIELDS[i]] = snap[SESSION_FIELDS[i]]
      next.sessionId = key   // 造 @ 引用 chip 时要用当前会话 id
      // 忙闲类字段是"某个请求正在跑"，不跟着项目走：切换时一律清掉，
      // 否则上一个会话里没跑完的编译/取图会让新会话永久卡在「忙」。
      next.busy = ''
      next.syncBusy = ''
      next.outlineBusy = ''
      next.dragging = false
      // 跳页输入框是瞬时的：跟着项目走的只有 pdfViewPage，展开态不能跨会话残留
      next.pdfJumpOpen = false
      next.pdfJumpText = ''
      // 放映是「眼下这块屏幕在干嘛」，不跟着项目走：切会话先收摊
      stopPresent('session')
      patch(next)
      stamps = snap.stamps || {}
      treeSignature = snap.treeSignature || ''
      baseText = {}   // 三方合并的基准全文属于上一个会话的项目，别带到新会话
      suppressDirtyText = {}   // 同上：预期文本也别带过去
      // 提醒记录与待触发的定时器都属于上一个会话的项目，作废
      missingNoticed = {}
      enteringRoot = false   // 卡在「进项目」中间被切走 → 别让轮询永久暂停
      if (autoCompileTimer) { clearTimeout(autoCompileTimer); autoCompileTimer = null }
      if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null }
      pendingFlash = {}
      // 保存冲突是「刚刚这一刻」的提示，切换会话时不带到新会话上
      if (state.saveConflict === true) patch({ saveConflict: false })
      return true
    }

    function activeTab() {
      for (var i = 0; i < state.tabs.length; i++) if (state.tabs[i].id === state.activeId) return state.tabs[i]
      return null
    }

    function findTab(root, rel) {
      for (var i = 0; i < state.tabs.length; i++) {
        if (state.tabs[i].root === root && state.tabs[i].rel === rel) return state.tabs[i]
      }
      return null
    }

    function findTabById(id) {
      for (var i = 0; i < state.tabs.length; i++) if (state.tabs[i].id === id) return state.tabs[i]
      return null
    }

    function setTab(id, next) {
      patch({ tabs: state.tabs.map(function (tab) { return tab.id === id ? Object.assign({}, tab, next) : tab }) })
      // 自动保存的唯一触发点：任何「变脏」的改动（打字、粘贴、Tab 缩进…）都走这里
      if (next && next.dirty === true) scheduleAutoSave(id)
    }

    /**
     * 切 markdown 的「编辑 ⇄ 预览」。状态挂在**标签**上（tab.mdPreview）而不是全局：
     * 同时开着两个 md 时各切各的，切走再回来也保持。
     */
    function toggleMarkdownPreview(id) {
      var tab = findTabById(id)
      if (!tab || !isMarkdownTab(tab)) return
      // 预览期间 CodeMirror 是卸载的；切回源码会重新挂载并按 tab.text 初始化，
      // 所以这里只要翻标志位，不用手动 setDoc（setDoc 反而会把视口带到光标处）。
      setTab(id, { mdPreview: !tab.mdPreview })
    }

    function persist() {
      try {
        window.localStorage.setItem(STORE_KEY, JSON.stringify({
          mode: state.mode,
          engine: state.engine,
          pane: state.pane,
          filter: state.filter,
          expanded: state.expanded,
          split: state.split,
          layoutMode: state.layoutMode,
          treeW: state.treeW,
          gitW: state.gitW,
          gitLogH: state.gitLogH,
          wrap: state.wrap !== false,
          autoCompile: state.autoCompile === true,
          saveMode: state.saveMode === 'auto' ? 'auto' : 'manual',
          pdfZoom: state.pdfZoom,
          pdfInvert: state.pdfInvert === true,
          pdfNative: state.pdfNative === true,
          // 公式实时预览的开关也是这台机器的偏好（照 pdfNative 的处理）
          mathPreviewOpen: state.mathPreviewOpen === true,
          presentDpi: state.presentDpi,
          // 只记「最近打开」，不再自动恢复上次的文件与工作区：
          // 每次进来先落在启动页，由用户点一个项目再进工作台。
          recents: state.recents.slice(0, 16)
        }))
      } catch (error) { /* 隐私模式忽略 */ }
    }

    function restored() {
      try {
        var raw = window.localStorage.getItem(STORE_KEY)
        return raw ? JSON.parse(raw) : null
      } catch (error) {
        return null
      }
    }

    /** 数值夹取。 */
    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    /**
     * 通用拖动：按下后接管 mousemove/mouseup。
     * 拖动期间把 iframe 的指针事件关掉（store.dragging），否则鼠标滑到 PDF 预览上会丢事件。
     */
    function beginDrag(event, onMove, onDone) {
      event.preventDefault()
      var previousSelect = document.body.style.userSelect
      document.body.style.userSelect = 'none'
      patch({ dragging: true })
      var move = function (moveEvent) { onMove(moveEvent) }
      var up = function () {
        document.removeEventListener('mousemove', move)
        document.removeEventListener('mouseup', up)
        document.body.style.userSelect = previousSelect
        patch({ dragging: false })
        if (typeof onDone === 'function') onDone()
      }
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', up)
    }

    /** 记一条「最近打开」：kind = 'dir' | 'file'。
        dir 的 value 是目录绝对路径；file 额外带 abs（文件绝对路径），
        因为宿主 open-file 端点要的是绝对路径——只存相对路径会报「文件不存在」。 */
    function pushRecent(entry) {
      var recents = state.recents.filter(function (item) {
        return !(item.kind === entry.kind && item.value === entry.value && item.root === entry.root)
      })
      recents.unshift(Object.assign({ at: Date.now() }, entry))
      return recents.slice(0, 16)
    }

    /** 相对路径 + 根目录 → 绝对路径（统一成 Windows 反斜杠）。 */
    function absolutePath(root, rel) {
      if (!root) return String(rel || '')
      // 根目录与相对路径都统一成反斜杠：宿主 open-file 收的是 Windows 绝对路径
      var base = String(root).replace(/[\\/]+$/, '').split('/').join('\\')
      var tail = String(rel || '').replace(/^[\\/]+/, '').split('/').join('\\')
      return tail ? base + '\\' + tail : base
    }

    /** 最近文件条目 → 绝对路径（兼容老版本只存了相对路径的记录）。 */
    function recentAbsolute(entry) {
      if (!entry) return ''
      if (entry.abs) return entry.abs
      var value = String(entry.value || '')
      if (/^[A-Za-z]:[\\/]/.test(value) || value.charAt(0) === '/') return value
      return absolutePath(entry.root, value)
    }

    /** 相对时间，给启动页用。 */
    function timeAgo(at) {
      if (!at) return ''
      var delta = Math.max(0, Date.now() - at)
      var minute = 60000
      var hour = 60 * minute
      var day = 24 * hour
      if (delta < minute) return '刚刚'
      if (delta < hour) return Math.floor(delta / minute) + ' 分钟前'
      if (delta < day) return Math.floor(delta / hour) + ' 小时前'
      if (delta < 30 * day) return Math.floor(delta / day) + ' 天前'
      var date = new Date(at)
      return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
    }

    /** 目录/文件的显示名。 */
    function basename(path) {
      var text = String(path || '')
      var index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
      return index >= 0 ? text.slice(index + 1) : text
    }

    /* ------------------------------------------------------------------ *
     * 动作
     * ------------------------------------------------------------------ */

    /** 只刷新工作区列表（欢迎页与顶栏下拉用），不自动选根目录。 */
    function loadWorkspaces(preferRoot) {
      return api('workspaces', {}).then(function (data) {
        var list = (data.workspaces || []).slice()
        patch({ workspaces: list, online: 'ok', root: preferRoot || state.root })
        return preferRoot || state.root
      })
    }

    function loadStatus() {
      return api('status', {}).then(function (data) { patch({ status: data }) })
    }

    /**
     * 拉模板清单（启动页「模板」区）。
     * 只回元数据：模板文件合计 1.1 MB，落地时才由宿主从磁盘拷。
     * 失败不写 store.error —— 模板区只是启动页的一块配菜，不该把整页染红。
     */
    function loadTemplates() {
      return api('templates', {}).then(function (data) {
        patch({
          templates: Array.isArray(data.templates) ? data.templates : [],
          templateCategories: Array.isArray(data.categories) ? data.categories : []
        })
      }).catch(function () {
        patch({ templates: [], templateCategories: [] })
      })
    }

    function loadTree(root) {
      var target = root || state.root
      if (!target) return Promise.resolve()
      patch({ busy: 'tree' })
      return api('tree', { root: target }).then(function (data) {
        // 取树期间切了会话/切了项目：这份清单属于上一个项目，丢掉（否则新会话被旧文件树覆盖）
        if (normalizePath(target) !== normalizePath(state.root)) return undefined
        patch({
          root: target,
          tree: data.tree || null,
          files: data.files || [],
          total: data.total || 0,
          skipped: data.skipped || 0,
          truncated: Boolean(data.truncated),
          busy: '',
          error: '',
          online: 'ok'
        })
        persist()
        return undefined
      }).catch(function (failure) {
        if (normalizePath(target) !== normalizePath(state.root)) return
        patch({ files: [], tree: null, busy: '', error: describe(failure), online: 'error' })
      })
    }

    /**
     * 把项目里所有 `.bib` 的文献 key 拉下来（宿主 bib 端点）。
     * 失败不打扰用户：补全少几个候选而已，不值得弹错误条。
     */
    function loadBibEntries(root) {
      var target = root || state.root
      if (!target) return Promise.resolve()
      return api('bib', { root: target }).then(function (data) {
        // 取 bib 期间切了会话/切了项目：这份清单属于上一个项目，丢掉
        if (normalizePath(target) !== normalizePath(state.root)) return undefined
        patch({ bibEntries: (data && data.entries) || [] })
        return undefined
      }).catch(function () { return undefined })
    }

    function openTab(root, rel) {
      var existing = findTab(root, rel)
      if (existing) {
        patch({ activeId: existing.id, treeOpen: false, view: 'workbench' })
        persist()
        rememberOpenTabs(root)   // 文件记忆：当前标签也算「这次开了它」
        return Promise.resolve(existing)
      }
      if (/\.pdf$/i.test(rel)) {
        // PDF 走自己的标签条（同 tex 标签一样可多开、可关）
        return openPdfTab(root, rel)
      }
      var id = 'tab-' + (nextId++)
      patch({
        tabs: state.tabs.concat([{
          id: id, root: root, rel: rel, name: rel.split('/').pop(), text: '', dirty: false, loading: true,
          // 渲染预览只对 markdown 有意义；打开 md 默认直接看渲染结果（用户 2026-11-19 要求）
          mdPreview: /\.(md|markdown)$/i.test(rel)
        }]),
        activeId: id,
        busy: 'open',
        error: '',
        treeOpen: false,
        view: 'workbench'
      })
      return api('read-file', { root: root, path: rel }).then(function (data) {
        // 读盘期间切了会话/切了项目：这个标签已经不在当前会话里了，别往新会话里塞
        if (!findTabById(id)) return undefined
        stampFile(rel, data.mtime)   // 记版本戳，轮询拿它比对
        knownHash[rel] = textHash(data.text)   // 刚读进来的内容就是「基准」，轮询先比它
        baseText[rel] = data.text   // 三方合并的基准全文（diff3 要它）
        setTab(id, { text: data.text, loading: false })
        patch({
          busy: '',
          notice: null,
          recents: pushRecent({
            kind: 'file',
            value: rel,
            root: root,
            abs: absolutePath(root, rel),
            title: rel.split('/').pop()
          })
        })
        persist()
        rememberOpenTabs(root)   // 文件记忆：读盘成功才记（失败会撤标签，记了也是空的）
        return undefined
      }).catch(function (failure) {
        if (!findTabById(id)) return
        patch({
          busy: '',
          error: describe(failure),
          tabs: state.tabs.filter(function (tab) { return tab.id !== id }),
          activeId: state.tabs.length > 1 ? state.tabs[0].id : null
        })
      })
    }

    function closeTab(id) {
      var rest = state.tabs.filter(function (tab) { return tab.id !== id })
      patch({ tabs: rest, activeId: state.activeId === id ? (rest.length ? rest[0].id : null) : state.activeId })
      persist()
      rememberOpenTabs()   // 文件记忆：关掉的标签不该在下次进项目时又冒出来
    }

    /**
     * 拖拽排序（用户 2026-12-10）：把 fromId 那个标签移动到第 toIndex 位。
     * 只改顺序、不动 activeId（拖拽不该顺带切标签）；顺序随 rememberOpenTabs
     * 一起持久化，下次进项目按新顺序恢复。
     */
    function reorderTabs(fromId, toIndex) {
      var from = -1
      for (var i = 0; i < state.tabs.length; i++) if (state.tabs[i].id === fromId) { from = i; break }
      if (from < 0) return
      var list = state.tabs.slice()
      var moved = list.splice(from, 1)[0]
      var to = Math.max(0, Math.min(list.length, Number(toIndex) || 0))
      list.splice(to, 0, moved)
      patch({ tabs: list })
      rememberOpenTabs()   // 顺序是标签条现场的一部分，随「开着哪些文档」一起记
    }

    /**
     * 保存一个标签。
     *
     * 写入前带上 `baseMtime`（= 面板上次从磁盘读到 / 上次写成功时的 mtime），宿主据此做
     * 乐观并发检查：磁盘在这期间被别的程序改过就回 `conflict`，**不写**。
     *
     * 为什么要这道闸：用户报过「我写入成功、你那边看还是原样（回滚）」—— 桌面版墨灵TeX 开着
     * 同一份 .tex，每 30 秒把它那份旧缓冲写回磁盘，两边都以为自己写成功了。
     * 现在的行为：先告诉用户"磁盘上已经变了"，让他决定要不要覆盖；覆盖时带 force 再写。
     */
    function saveTab(id, options) {
      var tab = findTabById(id)
      // 用内容判定而不是只看 dirty 标志：假脏（内容其实没变）时不用真去写盘
      if (!tab || !tabHasUnsavedChanges(tab)) {
        if (tab && tab.dirty) setTab(id, { dirty: false })   // 顺手把假脏抹掉
        return Promise.resolve()
      }
      // 上一次保存因为「磁盘版本变了」被拦下（saveConflict），这次就是用户的确认：
      // 不管是从哪儿触发的（按钮 / Ctrl+S / 自动保存 / 编译前自动存），一律带 force 覆盖。
      var force = Boolean((options && options.force) || state.saveConflict)
      patch({ busy: 'save' })
      var text = tab.text
      var payload = { root: tab.root, path: tab.rel, content: text }
      // 磁盘上的既有 mtime：第一次保存（stamps 还没有）就不做检查
      var baseMtime = Number(stamps[tab.rel] || 0)
      if (!force && baseMtime > 0) payload.baseMtime = baseMtime
      return api('write-file', payload).then(function (data) {
        // 写盘期间切了会话：标签与版本戳都属于上一个会话，这里一律不动
        //（动了就会把旧项目的 notice/戳写进新会话）
        if (!findTabById(id)) return undefined
        // 自己写的：盖戳 + 记内容指纹 + 记写入时刻，别下一轮又当外部改动
        //（以前只盖 mtime，轮询刚好在保存落地前拍快照就对不上 → 整篇 setDoc → 光标被拽走）
        stampWritten(tab.rel, data.mtime, text)
        baseText[tab.rel] = text   // 写成功的这份就是下次合并的基准
        setTab(id, { dirty: false })
        patch({ busy: '', error: '', notice: '已保存 ' + tab.rel + '（' + (data.bytes || 0) + ' 字节）', saveConflict: false })
        scheduleAutoCompile()   // 「自编」开着就顺手编一次
        return undefined
      }).catch(function (failure) {
        if (!findTabById(id)) return
        var code = String((failure && failure.code) || '')
        if (code === 'conflict' && !force) {
          // 磁盘被别处改过 —— 先试**三方合并**（v1.1.3）：
          // base = 上次读到/写成功的全文，mine = 编辑器里的，theirs = 磁盘现在的。
          // 两边改的行不重叠就自动合（Agent 改 1–100、你改 106 → 两份都在）；
          // 重叠 / 太大 / 没有 base 才退回「再点一次保存=覆盖」。
          return autoMergeOnConflict(id, tab.rel, tab.root)
        }
        patch({ busy: '', error: describe(failure) })
      })
    }

    /**
     * 保存撞上「磁盘被别处改过」时的自动三方合并（v1.1.3）。
     *
     * 流程：read-file 拿磁盘最新全文 → mergeThreeWay(baseText, mine, theirs)
     *   · ok        → 用合并结果 setTab + force 写回（一次保存两边都有），状态栏报「已自动合并」
     *   · conflict  → 不写，提示哪一段撞了，仍可再点保存强制覆盖（原行为不变）
     *   · 没 base / 太大 / 读不到 → 退回原提示（再点一次=覆盖）
     */
    var mergingTabs = {}   // 防重入：同一标签同时只跑一次合并

    function autoMergeOnConflict(id, rel, root) {
      if (mergingTabs[id]) return Promise.resolve()
      var tab = findTabById(id)
      var base = baseText[rel]
      if (!tab || typeof base !== 'string') {
        // 没有基准全文（比如标签是刷新前就一直开着的）→ 老实退回「再点一次覆盖」
        patch({
          busy: '',
          error: '',
          notice: rel + ' 在磁盘上已被别的程序改过 —— 再点一次「保存」= 用当前编辑器的内容覆盖磁盘版本',
          noticeOk: false,
          saveConflict: true
        })
        return Promise.resolve()
      }
      mergingTabs[id] = true
      return api('read-file', { root: root, path: rel }).then(function (data) {
        delete mergingTabs[id]
        var live = findTabById(id)
        if (!live) return undefined
        var merged = mergeThreeWay(base, live.text, data.text)
        if (!merged.ok && merged.reason === 'conflict') {
          patch({
            busy: '',
            error: '',
            notice: '两边改到了同一段，没法自动合并（我改第 ' + merged.conflict.mine.start + ' 行附近，'
              + '磁盘改第 ' + merged.conflict.theirs.start + ' 行附近）。再点一次「保存」= 用编辑器的内容覆盖磁盘版本。',
            noticeOk: false,
            saveConflict: true
          })
          return undefined
        }
        if (!merged.ok) {
          patch({
            busy: '',
            error: '',
            notice: rel + ' 太大或结构太复杂，没法自动合并 —— 再点一次「保存」= 覆盖磁盘版本',
            noticeOk: false,
            saveConflict: true
          })
          return undefined
        }
        // 合并成功：先落到编辑器（让用户看见结果），再 force 写盘
        setTab(id, { text: merged.text, dirty: true })
        patch({ busy: 'save', notice: '已自动合并磁盘上的改动，正在写回…', noticeOk: true, saveConflict: false })
        return api('write-file', {
          root: root,
          path: rel,
          content: merged.text,
          baseMtime: Number(stamps[rel] || 0),
          force: true
        }).then(function (written) {
          var still = findTabById(id)
          if (!still) return undefined
          stampWritten(rel, written.mtime, merged.text)
          baseText[rel] = merged.text
          setTab(id, { dirty: false })
          patch({
            busy: '',
            error: '',
            notice: '已自动合并 ' + rel + '（Agent 的改动和你的改动都保留了，' + (written.bytes || 0) + ' 字节）',
            noticeOk: true,
            saveConflict: false
          })
          scheduleAutoCompile()
          return undefined
        }).catch(function (failure) {
          patch({ busy: '', error: describe(failure), noticeOk: false })
        })
      }).catch(function (failure) {
        delete mergingTabs[id]
        patch({ busy: '', error: describe(failure), noticeOk: false })
      })
    }

    /* ---------------- 编译取消 + 进度 ---------------- */

    // 正在跑的这次编译：{ controller, timer }（模块级，切会话/换项目也能停）
    var compileJob = null
    var COMPILE_POLL_MS = 400

    function stopCompileProgress() {
      if (!compileJob) return
      if (compileJob.timer) { clearInterval(compileJob.timer); compileJob.timer = null }
    }

    /**
     * 轮询宿主 compile-status，把「当前步骤 + 已用秒数」写进 store。
     * 用轮询而不是 SSE/WebSocket：宿主只有普通 HTTP 路由，轮询最省事且掉线不影响编译本身。
     */
    function startCompileProgress(job) {
      if (typeof setInterval !== 'function') return
      job.timer = setInterval(function () {
        if (compileJob !== job) { stopCompileProgress(); return }
        api('compile-status', {}).then(function (info) {
          if (compileJob !== job || !info) return
          if (!info.active) return
          patch({ compileProgress: { step: info.step || '', elapsedMs: info.elapsedMs || 0, file: info.file || '', engine: info.engine || '' } })
        }).catch(function () { /* 轮询失败不打断编译，下一秒再试 */ })
      }, COMPILE_POLL_MS)
    }

    /** 取消正在跑的编译：abort 请求 → 宿主 killProcessTree；状态报「已取消」而不是「失败」。 */
    function cancelCompile() {
      if (!compileJob) return
      var job = compileJob
      job.cancelled = true
      try { if (job.controller) job.controller.abort() } catch (error) { /* 已 abort */ }
      stopCompileProgress()
      patch({ compileProgress: null, notice: '已取消编译', noticeOk: false })
    }

    function compileActive() {
      var tab = activeTab()
      if (!tab) { patch({ error: '先打开一个 .tex 文件' }); return Promise.resolve() }
      // 已经在编：再点就是取消（按钮在 busy === 'compile' 时显示「取消」）
      if (compileJob) { cancelCompile(); return Promise.resolve() }
      compiling = true                  // 编译期间冻结外部同步（见 syncExternalChanges）
      var controller = null
      try { if (typeof AbortController === 'function') controller = new AbortController() } catch (error) { controller = null }
      // 这一次编译到底用哪种方式：在**开始那一刻**就定格。
      // 读取路径统一过 normalizeCompileMode —— 野值会被宿主静默当 full（有图）。
      var runMode = normalizeCompileMode(state.mode)
      if (runMode !== state.mode) patch({ mode: runMode })   // 顺手把界面上的野值纠正回来
      var job = { controller: controller, timer: null, cancelled: false, mode: runMode }
      compileJob = job
      patch({ busy: 'compile', error: '', notice: '正在编译 ' + tab.rel + '（' + compileModeLabel(runMode) + '）…', noticeOk: true, compileProgress: { step: '准备中', elapsedMs: 0, file: tab.rel, engine: compileModeLabel(runMode) } })
      startCompileProgress(job)
      var chain = tabHasUnsavedChanges(tab) ? saveTab(tab.id) : Promise.resolve()
      // 多文件工程：子文件（chap02.tex 这种没有导言区）改成编主文档；
      // 若当前文件正好是主文档某个 \include 目标，顺手带上 scope 走「按章快速编译」。
      var mainInfo = resolveMainDocument(tab, state.files, state.tabs)
      var compileRel = mainInfo.mainRel || tab.rel
      var quickScope = mainInfo.scope || ''
      if (compileRel !== tab.rel) {
        patch({
          notice: '正在编译 ' + compileRel + (quickScope ? '（按章：' + quickScope + '）' : '') + '（' + compileModeLabel(runMode) + '）…',
          noticeOk: true
        })
      }
      return chain.then(function () {
        return api('compile', {
          root: tab.root,
          // 发**原始文件**：宿主据此判断「这是子文件 → 编主文档 + 自动按章」。
          // 之前这里发的是已替换成的主文档，宿主看不出来源，scope 永远算空 → PDF 一直是全量。
          file: tab.rel,
          mode: runMode,
          engine: state.engine,
          scope: quickScope
        }, { signal: controller ? controller.signal : undefined })
      }).then(function (data) {
        // 编译期间切了项目：结果属于上一个项目，丢掉（旧日志/旧 PDF 不跟过来）
        if (normalizePath(tab.root) !== normalizePath(state.root)) return undefined
        patch({
          log: data,
          busy: '',
          error: '',
          pane: data.success ? 'pdf' : 'log',
          noticeOk: Boolean(data.success),
          notice: data.success
            ? '编译成功 · ' + compileModeLabel(runMode) + ' · ' + data.engine + ' · ' + (data.durationMs / 1000).toFixed(1) + 's · ' + data.passes + ' 趟'
              + (data.pdfRetries ? '（PDF 后端重跑 ' + data.pdfRetries + ' 次）' : '')
              + ((data.warnings || []).length ? ' · ' + data.warnings.length + ' 条警告' : '')
              + ((data.recovered || []).length ? ' · 已清理上次中断的 ' + data.recovered.length + ' 个辅助文件' : '')
            : '编译失败 · ' + (data.errors || []).length + ' 条错误'
              + ((data.recovered || []).length ? ' · 已清理上次中断的 ' + data.recovered.length + ' 个辅助文件' : '')
        })
        // 只刷最后这一份 PDF：中间趟（第一趟 / bibtex / 补趟）的产物一概不进预览，
        // 用户 2026-11-16 报的「连续跳动刷新、中间还显示 PDF 不存在」就是中间态被当结果了。
        // force=true：这一趟就是最终结果，别被「编译中不换图」的护栏挡掉。
        if (data.success && data.pdfRel) {
          // A 方案（用户 2026-11-28）：把「换 PDF / 出预览」那段耗时单独报出来，
          // 一眼就能分出慢在 xelatex 还是慢在取图（data.durationMs 只是编译本身）。
          var pdfStartedAt = Date.now()
          return refreshPdf(tab.root, data.pdfRel, data.pdfMtime, true).then(function () {
            if (normalizePath(tab.root) !== normalizePath(state.root)) return undefined
            if (String(state.notice || '').indexOf('编译成功') !== 0) return undefined
            patch({ notice: state.notice + ' · PDF 刷新 ' + ((Date.now() - pdfStartedAt) / 1000).toFixed(1) + 's' })
            return undefined
          })
        }
        return undefined
      }).catch(function (failure) {
        // 取消是用户主动行为：不是「编译失败」，别弹红字 + 别切到日志页
        var aborted = job.cancelled || (failure && failure.name === 'AbortError')
        if (aborted) {
          patch({ busy: '', error: '', notice: '已取消编译', noticeOk: false, pane: state.pane, compileProgress: null })
          return
        }
        patch({ busy: '', error: describe(failure), notice: '编译失败', noticeOk: false, pane: 'log', compileProgress: null })
      }).then(function (value) {
        compiling = false
        lastCompileAt = Date.now()
        if (compileJob === job) { stopCompileProgress(); compileJob = null }
        if (state.compileProgress) patch({ compileProgress: null })
        // 编译期间攒下的外部改动：现在补一轮（只补一次，不叠加）
        if (pendingSyncAfterCompile) {
          pendingSyncAfterCompile = false
          try { syncExternalChanges() } catch (error) { /* 补同步失败不追究，下一轮轮询还会来 */ }
        }
        // 编译期间又改过文档：等静默窗口到了再编下一次
        if (autoCompilePending) scheduleAutoCompile()
        return value
      })
    }

    /**
     * 「自编」= 自动编译。用户 2026-11-16 报「打一个字就编一次、抽搐、光标被拽走」，根因是
     * 防抖太短 + 没有静默窗口 + 编译中又排队。现在改成三件事：
     *   · **静默窗口**：保存成功后要再等 1.8 秒，期间又有改动就重置计时（打字再快也不会中途开编）
     *   · **单飞**：正在编译就不排队，只记一个「待编」标记；本次编译结束后重新走静默窗口
     *   · **间隔下限**：两次自动编译至少隔 3 秒，避免刚编完立刻又编
     */
    var AUTO_COMPILE_QUIET_MS = 1800
    var AUTO_COMPILE_MIN_GAP_MS = 3000
    var autoCompileTimer = null
    var autoCompilePending = false   // 编译中又被改动：等这一趟结束再排
    var lastCompileAt = 0            // 上一次编译结束的时刻（间隔下限用）
    function scheduleAutoCompile() {
      if (state.autoCompile !== true) return
      if (typeof setTimeout !== 'function') return
      if (autoCompileTimer) { clearTimeout(autoCompileTimer); autoCompileTimer = null }
      if (compiling) { autoCompilePending = true; return }
      var gap = Math.max(0, AUTO_COMPILE_MIN_GAP_MS - (Date.now() - lastCompileAt))
      var wait = Math.max(AUTO_COMPILE_QUIET_MS, gap)
      autoCompileTimer = setTimeout(function () {
        autoCompileTimer = null
        if (state.autoCompile !== true) return
        if (!activeTab()) return
        // 还在忙（编译/存盘/读盘）：记标记，等这一趟结束再说，绝不排队叠加
        if (compiling || state.busy) { autoCompilePending = true; return }
        // 还有没存的改动：先让自动保存走完，别拿旧文本去编
        var tab = activeTab()
        if (tab && tabHasUnsavedChanges(tab)) { autoCompilePending = true; return }
        autoCompilePending = false
        compileActive()
      }, wait)
    }

    /** 保存方式（分体按钮的菜单项）：手动 / 自动。 */
    var SAVE_MODES = [
      ['manual', '手动保存'],
      ['auto', '自动保存']
    ]
    var autoSaveTimer = null
    /**
     * 自动保存：编辑（标签变脏）之后停手 1.2 秒存一次。
     * 手动模式什么都不做；面板忙（编译中）也先不打断，等下一轮编辑再存。
     */
    function scheduleAutoSave(id) {
      if (state.saveMode !== 'auto') return
      if (typeof setTimeout !== 'function') return
      if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null }
      autoSaveTimer = setTimeout(function () {
        autoSaveTimer = null
        if (state.saveMode !== 'auto') return
        // 编译中不插队：存盘会改 mtime 又触发一轮同步，等编译结束再说
        if (compiling) { autoCompilePending = true; return }
        var tab = findTabById(id)
        if (!tab || !tabHasUnsavedChanges(tab)) return
        saveTab(tab.id)
      }, 1200)
    }

    /** 「提纲」用的章节命令（长命令排前面，避免 \section 抢了 \subsection 的前缀）。 */
    var OUTLINE_COMMANDS = [
      ['subsubsection', 4], ['subsection', 3], ['section', 2],
      ['chapter', 1], ['part', 1], ['paragraph', 5]
    ]

    /**
     * 从内存里的源码解析提纲（不往宿主跑：文件本来就在手里，省一次往返也省得重启）。
     * 与宿主 lib/latex.js 的 parseOutline 同一套规则：跳过注释行，取 {} 里的标题与行号。
     */
    function parseOutlineText(text) {
      var lines = String(text || '').split('\n')
      var sections = []
      var labels = 0
      var cites = 0
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i]
        if (/^\s*%/.test(line)) continue
        for (var j = 0; j < OUTLINE_COMMANDS.length; j++) {
          var name = OUTLINE_COMMANDS[j][0]
          var match = line.match(new RegExp('(^|[^A-Za-z@\\\\])\\\\' + name + '\\*?\\s*(?:\\[[^\\]]*\\])?\\s*\\{([^}]*)\\}'))
          if (match) {
            sections.push({ level: OUTLINE_COMMANDS[j][1], command: name, title: match[2].trim(), line: i + 1 })
            break
          }
        }
        labels += (line.match(/\\label\s*\{/g) || []).length
        cites += (line.match(/\\cite[a-zA-Z]*\s*(?:\[[^\]]*\])*\s*\{/g) || []).length
      }
      return { sections: sections, lines: lines.length, labels: labels, cites: cites }
    }

    /* PDF 目录（书签）的层级折叠 —— 用户 2026-12-08：「pdf 目录改为默认折叠」。

       规则：**一级标题默认展开，二级及以下默认收起**；点条目前的三角逐级展开，
       标题条右侧再给「全部展开 / 全部收起」两个按钮。

       hyperref 的 \BOOKMARK 只给 level（第几级），**同级之间没有唯一 id**，
       所以折叠状态不能拿标题当键，只能用条目在数组里的下标：
         collapsed[i] === true  →  第 i 条的下级（整棵子树）收起
       可见性 = 往上找「父条目」（前面最近一条 level 更小的），任一祖先收起就不可见。

       摊平结果带 indent（相对最浅一级的缩进级数），UI 只管画，不用再算层级。 */

    /** 父条目下标：前面最近一条 level 比它小的（没有 → -1，即最外层）。 */
    function outlineParentIndex(entries, index) {
      var list = Array.isArray(entries) ? entries : []
      var level = Number((list[index] || {}).level) || 1
      for (var i = index - 1; i >= 0; i--) {
        if ((Number((list[i] || {}).level) || 1) < level) return i
      }
      return -1
    }

    /** 这一条后面紧跟的是不是它的下级（有下级才画三角）。 */
    function outlineHasChildren(entries, index) {
      var list = Array.isArray(entries) ? entries : []
      var next = list[index + 1]
      if (!next) return false
      return (Number(next.level) || 1) > (Number((list[index] || {}).level) || 1)
    }

    /** 某条目现在可不可见：任何一个祖先被收起就看不见。 */
    function outlineVisible(entries, index, collapsed) {
      var folds = collapsed || {}
      var parent = outlineParentIndex(entries, index)
      var guard = 0
      while (parent >= 0 && guard++ < 500) {
        if (folds[parent] === true) return false
        parent = outlineParentIndex(entries, parent)
      }
      return true
    }

    /** 默认折叠状态：凡是有下级的条目全收起 —— 屏幕上只剩一级标题（用户 2026-12-08 选的「只显示一级」）。 */
    function outlineInitialCollapsed(entries) {
      return outlineAllCollapsed(entries)
    }

    /** 「全部展开」：一个折叠标记都不留。 */
    function outlineAllExpanded() {
      return {}
    }

    /** 「全部收起」：每个有下级的条目都折起来（只剩最外层那一排）。 */
    function outlineAllCollapsed(entries) {
      var list = Array.isArray(entries) ? entries : []
      var collapsed = {}
      for (var i = 0; i < list.length; i++) {
        if (outlineHasChildren(list, i)) collapsed[i] = true
      }
      return collapsed
    }

    /**
     * 摊平成要渲染的行（只看可见的）。每行
     *   { index, title, page, level, indent, hasChildren, collapsed }
     */
    function flattenPdfOutline(entries, collapsed) {
      var list = Array.isArray(entries) ? entries : []
      var folds = collapsed || {}
      var base = 0
      for (var b = 0; b < list.length; b++) {
        var lv = Number((list[b].level) || 1)
        if (b === 0 || lv < base) base = lv
      }
      var rows = []
      for (var i = 0; i < list.length; i++) {
        if (!outlineVisible(list, i, folds)) continue
        var level = Number(list[i].level) || 1
        rows.push({
          index: i,
          title: list[i].title,
          page: list[i].page,
          level: level,
          indent: Math.max(0, level - base),
          hasChildren: outlineHasChildren(list, i),
          collapsed: folds[i] === true
        })
      }
      return rows
    }

    /** 「提纲」：解析当前 tex 的章节标题（\part…\paragraph），供左下角浮层显示。 */
    function loadOutline() {
      var tab = activeTab()
      if (!tab) { patch({ outline: null }); return Promise.resolve() }
      patch({ outline: parseOutlineText(tab.text), outlineBusy: '' })
      return Promise.resolve()
    }

    /** 路径归一化：统一反斜杠、去尾部斜杠、大小写不敏感（Windows）。 */
    function normalizePath(value) {
      return String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    }

    /** 取路径最后一段（目录名）。 */
    function baseNameOf(value) {
      var text = String(value || '').replace(/\//g, '\\').replace(/\\+$/, '')
      var index = text.lastIndexOf('\\')
      return index >= 0 ? text.slice(index + 1) : text
    }

    /**
     * 编译日志里的文件路径 → 项目内的相对路径（`chapters/intro.tex` 这种）。
     * 日志里的形态五花八门：`./chapters/intro.tex`、`chapters/intro.tex`、
     * `C:\proj\chapters\intro.tex`、甚至只有 `intro.tex`（子目录里的文件没带路径）。
     * 顺序：① 绝对路径且落在项目里 → 直接取相对段；
     *       ② 去掉 ./ 前缀后与文件清单精确比（大小写不敏感）；
     *       ③ 只给了文件名 → 在清单里按 basename 找，唯一命中才算（多个同名文件不猜）。
     * 返回 null 表示"不知道是哪个文件"，调用方就当它是当前文件。
     */
    function logFileToRel(file, root, files) {
      var raw = String(file || '').trim().replace(/^"(.*)"$/, '$1')
      if (!raw) return null
      var list = Array.isArray(files) ? files : []
      var slash = raw.split('\\').join('/').replace(/^\.\//, '')
      var rootSlash = String(root || '').split('\\').join('/').replace(/\/+$/, '')
      if (rootSlash && slash.toLowerCase().indexOf(rootSlash.toLowerCase() + '/') === 0) {
        slash = slash.slice(rootSlash.length + 1)
      } else if (/^[A-Za-z]:\//.test(slash) || slash.charAt(0) === '/') {
        // 项目外的绝对路径（比如 TeX 发行版里的宏包）：不往项目里硬塞
        return null
      }
      var wanted = slash.toLowerCase()
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].rel || '').toLowerCase() === wanted) return list[i].rel
      }
      var base = wanted.split('/').pop()
      var hits = list.filter(function (entry) {
        return String(entry.rel || '').split('/').pop().toLowerCase() === base
      })
      return hits.length === 1 ? hits[0].rel : null
    }

    /* ------------------------------------------------------------------ *
     * 文件树抽屉的自适应尺寸（用户要求：高度看文件数量、宽度看最长文件名）
     * 下面几个常量跟 S.drawerHead / S.row 的 padding、fontSize 对齐，
     * 改样式时要一起改，否则宽度会估短、行高会估矮。
     * ------------------------------------------------------------------ */
    var TREE_ROW_H = 21        // S.row：padding 3+3 + 行高 15
    var TREE_INDENT = 10       // 每层缩进（TreeBranch 的 depth * 10）
    var TREE_ROW_PAD = 16      // 行左内边距 3 + 右 8 + 余量
    var TREE_MARK_W = 15       // 行首图标 9 + gap 6
    var TREE_HEAD_H = 27       // S.drawerHead：padding 4+4 + 行高 15 + 下边框 1
    var TREE_LIST_PAD = 10     // S.drawerList：padding 4 + 6
    var TREE_MIN_W = 168       // 表头「文件 N 个 + 过滤框 + ×」至少要这么宽
    var TREE_MAX_W = 560       // 再长的文件名也不让抽屉占满整个编辑区

    /** 估一段文本的像素宽：中文/全角按全角算，其余按半角。只用来挑抽屉宽度。 */
    function treeTextWidth(text) {
      var width = 0
      var value = String(text || '')
      for (var index = 0; index < value.length; index += 1) {
        width += value.charCodeAt(index) > 0x2e7f ? 11.5 : 6.6
      }
      return width
    }

    /**
     * 算出文件树抽屉「刚好装下内容」的尺寸。
     *   rows   —— 当前展开状态下可见的行数（过滤时按过滤结果算）
     *   width  —— 最长那行的名字宽度（夹在 TREE_MIN_W…TREE_MAX_W 之间）
     *   height —— 表头 + 所有行
     * 纯函数：不读 DOM，测试里直接调。
     */
    function treeAutoSize(options) {
      var tree = options && options.tree
      var expanded = (options && options.expanded) || {}
      var files = (options && options.files) || []
      var filter = String((options && options.filter) || '').trim().toLowerCase()
      var entries = []
      var index
      if (filter) {
        for (index = 0; index < files.length; index += 1) {
          var rel = String(files[index].rel || '')
          if (rel.toLowerCase().indexOf(filter) >= 0) entries.push({ name: rel, depth: 0 })
        }
      } else if (tree && tree.children) {
        var walk = function (nodes, depth) {
          for (var cursor = 0; cursor < nodes.length; cursor += 1) {
            var node = nodes[cursor]
            entries.push({ name: String(node.name || node.rel || ''), depth: depth })
            // 默认折叠（用户 2026-11-19：一打开文件树，每个文件夹全展开，太乱）。
          // 约定：expanded[rel] === true 才算展开，没记过的一律当折叠。
          if (node.type !== 'file' && expanded[node.rel] === true && node.children && node.children.length) {
              walk(node.children, depth + 1)
            }
          }
        }
        walk(tree.children, 0)
      }
      var width = TREE_MIN_W
      for (index = 0; index < entries.length; index += 1) {
        var need = TREE_ROW_PAD + TREE_MARK_W + entries[index].depth * TREE_INDENT +
          treeTextWidth(entries[index].name)
        if (need > width) width = need
      }
      return {
        rows: entries.length,
        width: Math.ceil(Math.min(width, TREE_MAX_W)),
        height: Math.ceil(TREE_HEAD_H + TREE_LIST_PAD + entries.length * TREE_ROW_H)
      }
    }

    /**
     * 当前项目是否已经在左侧 DSH 工作区里打开。
     *   linked   —— 路径命中某个**工作区**
     *   conflict —— 有同名工作区，但路径不是它（换个副本，别把内容发错项目）
     *   none     —— 没有同名也没有同路径
     *   unknown  —— 工作区列表还没拿到
     *
     * 注意：宿主返回的列表里既有 kind:'workspace'（左侧真正的工作区），
     * 也有 kind:'opened'（只是插件自己打开过的目录）。后者**不算连接** ——
     * 之前没过滤，导致"没在工作区里"也显示已连接。
     */
    function connectionOf(root, workspaces) {
      var all = Array.isArray(workspaces) ? workspaces : []
      var list = all.filter(function (entry) {
        return entry && (!entry.kind || entry.kind === 'workspace')
      })
      if (!root) return { state: 'none', text: '未打开项目', detail: '先打开一个项目目录' }
      if (!list.length) {
        return {
          state: 'unknown',
          text: '未连接 DSH 工作区',
          detail: all.length ? '这些目录只是插件打开过，还没进左侧工作区（点一下加入）' : '没拿到 DSH 工作区列表（点一下重试）'
        }
      }
      var target = normalizePath(root)
      var base = baseNameOf(root).toLowerCase()
      var sameName = null
      for (var i = 0; i < list.length; i++) {
        var path = list[i] && list[i].path
        if (!path) continue
        if (normalizePath(path) === target) {
          return {
            state: 'linked',
            text: '已连接 DSH 工作区',
            detail: '这个项目已在左侧工作区：' + (list[i].title || baseNameOf(path)),
            workspace: list[i]
          }
        }
        if (baseNameOf(path).toLowerCase() === base) sameName = list[i]
      }
      if (sameName) {
        return {
          state: 'conflict',
          text: '同名工作区不同路径',
          detail: '左侧有同名工作区但路径不同：' + normalizePath(sameName.path) + '\n点一下把当前路径也加进工作区'
        }
      }
      return { state: 'none', text: '未连接 DSH 工作区', detail: '点一下把「' + baseNameOf(root) + '」加进左侧工作区' }
    }

    /**
     * 把 `@文件:行范围` 变成 DSH 输入框里的**真 chip**（圆角方框那种）。
     *
     * DSH 的 chip = InputState.occurrences 的一条记录，只能由
     * `slash/input-insert-reference` 这个**作用域事件**（`actx.bail`）把某段 token span
     * 替换成 ReferenceInsert 才会生成。公共的 inputActions 看不到这条路径，
     * 但只要拿得到会话作用域 ctx（`ctx.get('sessions').scope(sessionId)`）就能自己发。
     *
     * 步骤：先 setDraft 把 `@文件:行范围` 写进草稿 → 再发事件把这整段 span 换成 chip。
     * 任何一步不行就返回 false，调用方退回纯文本（宁可不好看，也不能没反应）。
     */
    /**
     * 把 `@文件:行范围` 变成 DSH 输入框里的**真 chip**（圆角方框那种）。
     *
     * chip = InputState.occurrences 的一条，只能由 `slash/input-insert-reference`
     * 这个**作用域事件**（`actx.bail`）把某段 token span 换成 ReferenceInsert 才生成。
     *
     * 关键坑：`inputActions` 上没有 `state`，草稿与 draftRev 只能从注入的 useInput 读，
     * 而 useInput 是 **React 渲染后才更新**的 —— setDraft 之后同帧读到的还是旧 rev，
     * span 的 CAS 必然被拒（`setDraft 后读不到新的 draftRev` 就是这么来的）。
     * 所以这里 setDraft 之后**等一帧/两帧**再读 rev，然后才发事件。
     *
     * @param {string} mention - `@文件:行范围`（chip 只覆盖这一段）
     * @param {string} tail - chip 后面紧跟的文字（选中的原文）；DSH 的 @ 语法只能表达
     *   「文件:行」，表达不了行内片段，所以精确选区必须紧跟在 chip 之后一起写进草稿。
     * @returns {Promise<{ok:boolean, why:string}>} 永不 reject
     */
    function tryInsertReferenceChip(mention, actions, ctx, sessionId, inputSnapshot, props, tail) {
      return new Promise(function (resolve) {
        var settle = function (value) { resolve(value) }
        try {
          if (!actions) {
            settle({ ok: false, why: '没拿到 inputActions ｜ ' + describeRuntime(props, ctx, sessionId) })
            return
          }
          if (typeof actions.setDraft !== 'function') { settle({ ok: false, why: 'inputActions 没有 setDraft' }); return }
          if (!ctx || typeof ctx.get !== 'function') { settle({ ok: false, why: '插件 ctx 不可用' }); return }
          var sessions = ctx.get('sessions')
          if (!sessions) { settle({ ok: false, why: 'ctx 取不到 sessions 服务' }); return }
          if (typeof sessions.scope !== 'function') { settle({ ok: false, why: 'sessions 没有 scope()' }); return }
          if (!sessionId) { settle({ ok: false, why: '没拿到当前会话 id' }); return }
          var actx = sessions.scope(sessionId)
          if (!actx) { settle({ ok: false, why: 'scope 返回空' }); return }
          if (typeof actx.bail !== 'function') { settle({ ok: false, why: '会话 ctx 没有 bail()' }); return }
          var read = function () {
            try { return typeof inputSnapshot === 'function' ? inputSnapshot() : null } catch (error) { return null }
          }
          var snap = read()
          if (!snap || typeof snap.draft !== 'string') {
            settle({ ok: false, why: '读不到输入框草稿（useInput 没注入）' })
            return
          }
          var base = snap.draft
          var draft = base + (base && !/\s$/.test(base) ? ' ' : '') + mention + ' '
          var start = draft.length - mention.length - 1
          actions.setDraft(draft)
          // 等 React 把新状态喂回来，再读新 rev（同帧读必然是旧值）
          var tries = 0
          var waitRev = function () {
            var after = read()
            var rev = after && typeof after.draftRev === 'number' ? after.draftRev : 0
            var draftOk = Boolean(after) && after.draft === draft
            if ((!rev || !draftOk) && tries < 6) {
              tries += 1
              setTimeout(waitRev, 16)
              return
            }
            if (!rev || !draftOk) {
              try { actions.setDraft(base) } catch (error) { /* 忽略 */ }
              settle({ ok: false, why: '等不到新 draftRev（rev=' + rev + ' 草稿' + (draftOk ? '已更新' : '未更新') + '）' })
              return
            }
            var ok = false
            try {
              ok = actx.bail(actx, 'slash/input-insert-reference', {
                reference: {
                  source: 'reference',
                  ref: mention,
                  label: mention.replace(/^@/, ''),
                  appearance: 'file',
                  clipboardText: mention
                },
                span: { start: start, end: start + mention.length, draftRev: rev }
              }) === true
            } catch (error) {
              settle({ ok: false, why: '发事件抛错：' + describe(error) })
              return
            }
            if (!ok) {
              try { actions.setDraft(base) } catch (error) { /* 忽略 */ }
              settle({ ok: false, why: '事件没被接受（rev=' + rev + ' start=' + start + '）' })
              return
            }
            settle({ ok: true, why: '' })
          }
          setTimeout(waitRev, 16)
        } catch (error) {
          settle({ ok: false, why: '抛错：' + describe(error) })
        }
      })
    }

    /**
     * 取「注入属性」：Workbench 收到的是 `{ props, store }` 这层包装，
     * 真正的注入面（inputActions / useInput / sessionId）在 `props.props` 里。
     * 之前一直读 `props.inputActions` —— 读的是包装层，永远 undefined
     * （状态栏那句 `props=[props,...]` 就是这么暴露的）。两层都试，别写死。
     */
    function injected(props) {
      if (!props) return {}
      var inner = props.props
      if (inner && typeof inner === 'object') return inner
      return props
    }

    /**
     * 运行时探测：右栏 tab body 到底被注入了什么（chip 失败时写进状态栏，别再靠猜）。
     */
    function describeRuntime(props, ctx, sessionId) {
      var bits = []
      var face = injected(props)
      try {
        bits.push('props=[' + (props ? Object.keys(props).join(',') : '空') + ']')
        bits.push('注入=[' + (face && face !== props ? Object.keys(face).join(',') : '同上') + ']')
      } catch (error) { bits.push('props=?') }
      bits.push('sessionId=' + (sessionId ? String(sessionId).slice(0, 8) : '无'))
      try {
        var sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : null
        bits.push('sessions=' + (sessions ? (typeof sessions.scope === 'function' ? '有scope' : '无scope') : '无'))
        if (sessions && typeof sessions.scope === 'function' && sessionId) {
          var actx = sessions.scope(sessionId)
          bits.push('actx=' + (actx ? '有' : '无'))
          if (actx && typeof actx.get === 'function') {
            // 会话作用域上最可能有输入门面的两个名字
            bits.push('actx.conversation=' + (actx.get('conversation') ? '有' : '无'))
            bits.push('actx.input=' + (actx.get('input') ? '有' : '无'))
          }
        }
      } catch (error) { bits.push('探测抛错') }
      return bits.join(' ')
    }
    /**
     * 直接把输入框草稿写成 `@文件:行范围` 并**立刻**取回新的 draftRev。
     *
     * 为什么不走 useInput 桥接：那是异步的（React 渲染后才有新快照），
     * setDraft 之后立刻读到的还是旧 rev → span 的 CAS 必然失败（踩过）。
     * 正确做法是会话作用域上的 SessionInputShell.state（SnapshotStore）——
     * 它的 `getSnapshot()` 是**同步**的，setDraft 之后马上就能读到新 rev。
     *
     * 拿不到就返回 null，调用方退回 useInput 桥接值。
     */
    function liveInputState(ctx, sessionId) {
      try {
        if (!ctx || typeof ctx.get !== 'function' || !sessionId) return null
        var sessions = ctx.get('sessions')
        if (!sessions || typeof sessions.scope !== 'function') return null
        var actx = sessions.scope(sessionId)
        if (!actx || typeof actx.get !== 'function') return null
        // DSH 里输入门面挂在会话作用域的 conversation 服务上（见 ui-conversation/input/hub）
        var conversation = actx.get('conversation')
        if (conversation && conversation.input && typeof conversation.input.getSnapshot === 'function') {
          return conversation.input
        }
        if (conversation && conversation.input && conversation.input.state
          && typeof conversation.input.state.getSnapshot === 'function') {
          return conversation.input.state
        }
        return null
      } catch (error) {
        return null
      }
    }

    /**
     * 把输入框的 InputState 桥接进 store。
     *
     * `useInput` 是 React hook，只能在**渲染期**调用 —— 事件处理里调它属于违规。
     * 所以单独做一个只渲染 null 的桥组件：父级只在 `props.useInput` 存在时才挂它，
     * 组件内部无条件调用 hook（条件渲染子组件是合法的，条件调用 hook 才不合法）。
     */
    function InputBridge(props) {
      var snap = props.useInput(function (value) { return value })
      React.useEffect(function () { patch({ inputSnap: snap }) }, [snap])
      return null
    }
    function formatSelectionMention(rel, fromLine, toLine) {
      var path = String(rel || 'tex').replace(/\\/g, '/')
      var range = fromLine > 0 ? (fromLine === toLine ? ':' + fromLine : ':' + fromLine + '-' + toLine) : ''
      return '@' + path + range
    }

    function formatSelectionPayload(rel, fromLine, toLine, text) {
      var body = String(text || '').replace(/\s+$/, '')
      return formatSelectionMention(rel, fromLine, toLine) + '\n\n```latex\n' + body + '\n```\n\n'
    }

    /**
     * 送进对话框的形态：**一行** `@文件:行范围 「选中的那段文字」`。
     *   · 前半是 DSH 原生的文件引用写法（模型会自己去 read）；
     *   · 后半把**真正选中的那段**原样带上 —— 只选了一行里几个字时就只带那几个字，
     *     不能因为"整行引用"把用户的选区吞掉（用户明确抱怨过这点）。
     * 只占一行、不糊代码块；选中内容超过 120 字才截断。
     */
    function formatSelectionCompact(rel, fromLine, toLine, text) {
      var mention = formatSelectionMention(rel, fromLine, toLine)
      var picked = String(text || '').replace(/\s+/g, ' ').trim()
      if (picked.length > 120) picked = picked.slice(0, 120) + '…'
      return mention + (picked ? ' `' + picked.replace(/`/g, 'ˋ') + '`' : '') + '\n\n'
    }

    /**
     * 把文本送进 DSH 的对话框输入框。
     *
     * 三条路，从"官方"到"兜底"：
     *   1. 右栏 tab body 的注入属性 inputActions（不同版本方法名不同，逐个探）
     *   2. DOM：找到页面里可见的 contenteditable / textarea（排除面板自己），插到光标处
     *   3. 复制到剪贴板，让用户自己粘贴
     * 返回 { ok, how, report } —— report 用于失败时把探测到的情况写进状态栏。
     */
    function insertIntoChatInput(payload, actions) {
      var report = []
      // 只试"写入"类方法，不试 send/submit —— 自动发送不是我们要的行为
      var names = ['appendText', 'insertText', 'setText', 'setInput', 'setValue', 'setDraft', 'writeText', 'replaceText', 'append', 'insert']
      var keys = []
      try { keys = actions ? Object.keys(actions) : [] } catch (error) { keys = [] }
      report.push('inputActions:' + (actions ? (keys.length ? keys.join(',') : '空对象') : '无'))
      for (var i = 0; i < names.length; i++) {
        if (actions && typeof actions[names[i]] === 'function') {
          try {
            actions[names[i]](payload)
            return { ok: true, how: 'inputActions.' + names[i], report: report.join(' / ') }
          } catch (error) { report.push(names[i] + ' 抛错') }
        }
      }

      // DOM 兜底：页面里可见的富文本/文本域输入框（跳过面板自己的）
      if (typeof document !== 'undefined') {
        var ours = function (element) {
          return element && element.closest && element.closest('[data-moling="1"]')
        }
        var visible = function (element) {
          var rect = element.getBoundingClientRect()
          return rect.width > 80 && rect.height > 12
        }
        var areas = document.querySelectorAll('[contenteditable="true"], [contenteditable=""]')
        for (var a = areas.length - 1; a >= 0; a--) {
          var area = areas[a]
          if (ours(area) || !visible(area)) continue
          try {
            area.focus()
            var selection = window.getSelection()
            var range = document.createRange()
            range.selectNodeContents(area)
            range.collapse(false)
            selection.removeAllRanges()
            selection.addRange(range)
            if (document.execCommand('insertText', false, payload)) {
              report.push('DOM:contenteditable')
              return { ok: true, how: 'DOM contenteditable', report: report.join(' / ') }
            }
          } catch (error) { /* 试下一个 */ }
        }
        report.push('contenteditable:没插进去')

        var fields = document.querySelectorAll('textarea')
        for (var t = fields.length - 1; t >= 0; t--) {
          var field = fields[t]
          if (ours(field) || !visible(field)) continue
          try {
            field.focus()
            var proto = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
            var next = field.value + payload
            if (proto && proto.set) proto.set.call(field, next)
            else field.value = next
            field.dispatchEvent(new Event('input', { bubbles: true }))
            report.push('DOM:textarea')
            return { ok: true, how: 'DOM textarea', report: report.join(' / ') }
          } catch (error) { /* 试下一个 */ }
        }
        report.push('textarea:没插进去')
      }
      return { ok: false, how: '', report: report.join(' / ') }
    }

    /** 把当前项目目录登记成 DSH 工作区（左侧列表里出现）。 */
    function connectWorkspace() {
      var root = state.root
      if (!root) { patch({ syncNotice: '先打开一个项目目录' }); return Promise.resolve() }
      var ctx = state.ctx
      var service = ctx && typeof ctx.get === 'function' ? ctx.get('workspaces') : null
      if (!service || typeof service.create !== 'function') {
        patch({ syncNotice: '当前组合没有工作区服务，无法自动连接（请手动在左侧添加）' })
        return Promise.resolve()
      }
      patch({ syncNotice: '正在把「' + baseNameOf(root) + '」加进 DSH 工作区…' })
      return service.create({ path: root }).then(function (view) {
        patch({ syncNotice: '已连接：' + ((view && view.title) || baseNameOf(root)) })
        return loadWorkspaces()
      }).catch(function (failure) {
        patch({ syncNotice: '连接失败：' + describe(failure) })
      })
    }

    /**
     * 刷新 PDF 预览。
     *
     * 默认走「降分辨率图片」：只用 `meta` 拿到页数与 mtime，真正的像素由宿主用
     * pdftoppm 按所选 dpi 栅格化成一页一张 PNG，交给 <img> 加载（浏览器只做缩放，
     * 不做 PDF 解析与整页重绘）。下面这些开销因此全部消失：
     *   · 整份 PDF 转 base64（48MB 的 PDF 是 64MB 字符串）
     *   · PDFium 按设备像素渲染整页、滚动时重绘
     * 拿不到 poppler（`raster: false`）或第一页取图失败时，退回内置阅读器的 blob 预览。
     */
    /**
     * 换 PDF 预览。用户 2026-11-16 报的「连续跳动刷新 + 中间显示 PDF 不存在」：
     *   · **编译中不换**（中间趟的 PDF 可能写一半 / 还没生成）→ 直接跳过，等编译结束那一次
     *   · 取不到就**保留旧图**、不报错、不退回内置阅读器（旧图比空白有用）
     *   · 不再强制切到 PDF 页（`pane:'pdf'` 会把用户正在看的日志顶掉）
     */
    /* ---------------- PDF 多开（用户 2026-11-19） ----------------
     * 每个 PDF 自己一份现场，存在 pdfTabs 里；state 上那批 pdf* 字段永远是
     * 「当前活动 PDF 标签」的镜像 —— 切标签时把旧镜像存回 pdfTabs、把新的一份装上。
     * 这样 PdfPane / 投屏 / SyncTeX 全都不用改（它们只读镜像）。
     */
    function pdfSnapshot() {
      return {
        root: state.pdfRoot, rel: state.pdfRel, rev: state.pdfRev,
        pages: state.pdfPages, raster: state.pdfRaster !== false, url: state.pdfUrl,
        pageSize: state.pdfPageSize, pageSizes: state.pdfPageSizes, pageRatios: state.pdfPageRatios,
        viewPage: state.pdfViewPage, focusPage: state.pdfFocusPage, for: state.pdfFor
      }
    }

    function pdfRestore(snap) {
      patch({
        pdfRoot: snap.root || '',
        pdfRel: snap.rel || '',
        pdfRev: snap.rev || '',
        pdfPages: Number(snap.pages) || 0,
        pdfRaster: snap.raster !== false,
        pdfUrl: snap.url || '',
        pdfPageSize: snap.pageSize || null,
        pdfPageSizes: snap.pageSizes || null,
        pdfPageRatios: snap.pageRatios || null,
        pdfViewPage: Number(snap.viewPage) || 1,
        pdfFocusPage: Number(snap.focusPage) || 0,
        pdfFor: snap.for || '',
        pdfJumpOpen: false,
        pdfJumpText: ''
      })
    }

    function findPdfTab(id) {
      for (var i = 0; i < state.pdfTabs.length; i++) if (state.pdfTabs[i].id === id) return state.pdfTabs[i]
      return null
    }

    function findPdfTabByRel(root, rel) {
      var want = normalizePath(String(rel || '')).toLowerCase()
      for (var i = 0; i < state.pdfTabs.length; i++) {
        var item = state.pdfTabs[i]
        if (normalizePath(String(item.root || '')).toLowerCase() !== normalizePath(String(root || '')).toLowerCase()) continue
        if (normalizePath(String(item.rel || '')).toLowerCase() === want) return item
      }
      return null
    }

    /** 把当前镜像写回它所属的 PDF 标签（换页 / 缩放 / 刷新之后都要叫一次）。 */
    function savePdfTab() {
      if (!state.activePdfId) return
      var snap = pdfSnapshot()
      patch({
        pdfTabs: state.pdfTabs.map(function (item) {
          return item.id === state.activePdfId ? Object.assign({}, item, snap) : item
        })
      })
    }

    /** 切到某个 PDF 标签：存旧的、装新的；新标签还没取过图就拉一次。 */
    function activatePdfTab(id) {
      if (!id || id === state.activePdfId) return Promise.resolve()
      savePdfTab()
      var target = findPdfTab(id)
      if (!target) return Promise.resolve()
      patch({ activePdfId: id, pane: 'pdf' })
      pdfRestore(target)
      if (!target.pages) return refreshPdf(target.root, target.rel, target.rev, true)
      presentAdoptState()   // 放映中切了 PDF：把放映的 ctx 换过去
      return Promise.resolve()
    }

    /** 打开（或切到已有的）PDF 标签。 */
    function openPdfTab(root, rel) {
      var existing = findPdfTabByRel(root, rel)
      if (existing) return activatePdfTab(existing.id)
      var id = 'pdf-' + (nextId++)
      patch({
        pdfTabs: state.pdfTabs.concat([{
          id: id, root: root, rel: rel, rev: '', pages: 0, raster: true, url: '',
          pageSize: null, pageSizes: null, pageRatios: null, viewPage: 1, focusPage: 0, for: ''
        }]),
        activePdfId: id,
        pane: 'pdf',
        view: 'workbench',
        treeOpen: false
      })
      return refreshPdf(root, rel, '', true)
    }

    function closePdfTab(id) {
      var rest = state.pdfTabs.filter(function (item) { return item.id !== id })
      if (!rest.length) {
        patch({ pdfTabs: [], activePdfId: null, pdfRel: '', pdfRoot: '', pdfRev: '', pdfPages: 0, pdfUrl: '', pdfFor: '', pdfPageSize: null, pdfPageSizes: null, pdfPageRatios: null, pdfViewPage: 1, pdfFocusPage: 0 })
        return
      }
      var fallbackId = state.activePdfId === id ? rest[0].id : state.activePdfId
      patch({ pdfTabs: rest })
      if (state.activePdfId === id) {
        patch({ activePdfId: null })
        activatePdfTab(fallbackId)
      }
    }

    function refreshPdf(root, rel, rev, force) {
      var key = root + '|' + rel + '|' + (rev || '')
      // force=true（编译刚结束）不吃早退：同毫秒重编译时 mtime 不变，早退会留着上一版图。
      if (force !== true && state.pdfFor === key && (state.pdfPages > 0 || state.pdfUrl)) return Promise.resolve()
      if (compiling && force !== true) return Promise.resolve()   // 编译中：等最后一趟结束再换图
      var hadPdf = Boolean(state.pdfRel && state.pdfPages > 0)
      if (!hadPdf) patch({ busy: 'pdf' })
      return api('pdf', { root: root, path: rel, meta: true }).then(function (data) {
        // 取图期间切了项目：这份 PDF 属于上一个项目，丢掉结果
        // （否则 closeProjectFiles 刚关干净，旧 PDF 又自己冒出来）
        if (normalizePath(root) !== normalizePath(state.root)) return undefined
        if (compiling && force !== true) return undefined   // 取图期间又开编了：这一份不要了
        var raster = data.raster !== false && Number(data.pages) > 0
        if (!raster || !(Number(data.bytes) > 0)) {
          // 空文件 / 拿不到页数：编译可能还没收尾。保留旧图，静默等下一轮
          if (!hadPdf) patch({ busy: '' })
          return undefined
        }
        stampFile(rel, data.mtime)   // 自己编译出来的：盖戳，免得又被轮询换一次
        patch({
          pdfRoot: root,
          pdfRel: rel,
          pdfRev: String(data.mtime || rev || ''),
          pdfPages: Number(data.pages) || 0,
          pdfPageSize: data.pageSize || null,
          // 逐页尺寸（老宿主没这个字段 → null，前端退回首页/A4 比例）
          pdfPageSizes: Array.isArray(data.pageSizes) && data.pageSizes.length ? data.pageSizes : null,
          // 换了 PDF：实测比例全部作废，按新图的 naturalWidth/Height 重新记
          pdfPageRatios: null,
          // 阅读位置：同一个项目里优先回到上次看到的那一页（被夹到页数范围内）。
          // 页数变了/记录没了就落回第 1 页 —— 用户 2026-11-30 要求「打开 PDF 也回到上次位置」。
          pdfViewPage: clamp(
            recallPdfView(root, rel) || 1,
            1,
            Math.max(1, Number(data.pages) || 1)
          ),
          pdfJumpOpen: false,
          pdfRaster: raster,
          pdfFor: key,
          busy: '',
          error: ''
        })
        // PDF 多开：这份图属于哪个标签，就把镜像同步回那个标签（切走再切回不用重取）。
        // 编译完成后是直接 refreshPdf 的（没走 openTab），所以要顺手把标签建出来。
        var owner = findPdfTabByRel(root, rel)
        if (!owner) {
          var newId = 'pdf-' + (nextId++)
          patch({
            pdfTabs: state.pdfTabs.concat([{
              id: newId, root: root, rel: rel, rev: '', pages: 0, raster: true, url: '',
              pageSize: null, pageSizes: null, pageRatios: null, viewPage: 1, focusPage: 0, for: ''
            }]),
            activePdfId: newId
          })
        } else if (state.activePdfId !== owner.id && !state.activePdfId) {
          patch({ activePdfId: owner.id })
        }
        savePdfTab()
        // 放映中重新编译了：换 rev、夹页码，别让观众屏拿着旧图
        presentAdoptState()
        if (!raster || state.pdfNative === true) {
          // 原生渲染读的是 blob：重编译后必须换新的一份，否则看到的是上一版 PDF。
          // 先把旧的作废（loadPdfBlob 里也会 revoke，这里清空是为了让 iframe 立刻卸掉旧内容）。
          var stale = state.pdfUrl
          if (stale) patch({ pdfUrl: '' })
          return loadPdfBlob().then(function () {
            if (stale && stale.indexOf('blob:') === 0 && stale !== state.pdfUrl) {
              try { URL.revokeObjectURL(stale) } catch (error) { /* 忽略 */ }
            }
            return undefined
          })
        }
        return undefined
      }).catch(function (failure) {
        // 旧图还在就什么都不做（PDF 正在被写 / 还没生成都属于这一档，不值得报红）
        if (hadPdf) return undefined
        patch({ busy: '', error: describe(failure) })
      })
    }

    /** 回退路径：一次取整份 PDF 的 base64 → blob，交给浏览器内置阅读器。 */
    function loadPdfBlob() {
      if (!state.pdfRoot || !state.pdfRel) return Promise.resolve()
      var root = state.pdfRoot
      var rel = state.pdfRel
      return api('pdf', { root: root, path: rel }).then(function (data) {
        if (!data.base64) return undefined
        // 取整份 PDF 期间切了项目：旧项目的 blob 不往回挂
        if (normalizePath(root) !== normalizePath(state.root)) return undefined
        var url = base64ToBlobUrl(data.base64, 'application/pdf')
        var previous = state.pdfUrl
        patch({ pdfUrl: url })
        if (previous && previous.indexOf('blob:') === 0) {
          try { URL.revokeObjectURL(previous) } catch (error) { /* 忽略 */ }
        }
        return undefined
      }).catch(function (failure) {
        patch({ error: describe(failure) })
      })
    }

    /** 原生渲染开关（D 方案）：打开时按需取一份整份 PDF 的 blob，关掉立刻回栅格图。
     *  纯开关，不动 pdfRaster —— 那条是「取图失败」的回退标志，别混用。 */
    function togglePdfNative() {
      var next = state.pdfNative !== true
      patch({ pdfNative: next })
      persist()
      if (next && !state.pdfUrl) loadPdfBlob()
      return next
    }

    /** 单页图片地址：带 mtime 与 dpi，宿主那边可以长期缓存。
     *  dpi 省略 = 预览那档固定 96；ctx 省略 = 用当前正在预览的 PDF。
     *  投屏放映自己记一份 root/rel/rev 传进来：放映期间用户可能切走项目，
     *  不能跟着 state 漂。 */
    function pdfPageUrl(page, dpi, ctx) {
      var box = ctx || state
      var useDpi = Number(dpi) > 0 ? Number(dpi) : PDF_DPI
      return API + '/pdf-page?root=' + encodeURIComponent(box.pdfRoot)
        + '&path=' + encodeURIComponent(box.pdfRel)
        + '&page=' + page + '&dpi=' + useDpi
        + (box.pdfRev ? '&v=' + encodeURIComponent(box.pdfRev) : '')
    }

    /** 任何一页取图失败就整体退回内置阅读器（比如 poppler 被删了）。
     *  但**编译中不退回**：中间趟 PDF 正在被写，取图失败是正常的，退回内置阅读器
     *  就会把 DSH 的预览器弹出来（用户 2026-11-16 报的「抽搐厉害时卡出内置 pdf 预览器」）。 */
    function onPdfPageError() {
      if (!state.pdfRaster) return
      if (compiling) return
      patch({ pdfRaster: false, error: '降分辨率预览不可用（取图失败），已退回浏览器内置 PDF 阅读器' })
      loadPdfBlob()
    }

    function cleanActive() {      var tab = activeTab()
      if (!tab) return Promise.resolve()
      patch({ busy: 'clean' })
      return api('clean', { root: tab.root, file: tab.rel }).then(function (data) {
        patch({ busy: '', error: '', notice: '已清理 ' + (data.deleted || []).length + ' 个辅助文件' })
      }).catch(function (failure) {
        patch({ busy: '', error: describe(failure) })
      })
    }

    /**
     * 在文件清单里挑「主 tex」：
     *   1) **最近在这个项目里打开过的 .tex**（用户上次看的那个就是他要继续的"主文件"，
     *      哪怕目录里躺着一个 main.tex —— 踩过的坑：main.tex 排第一时，用户删掉模板
     *      产物、重进目录又被 main.tex 抢走，看着像"删了没删掉"）；
     *   2) `main.tex`（不区分大小写；根目录优先、浅的优先、同深取字典序前）；
     *   3) 整个项目只有一个 .tex → 选它；
     *   4) 根目录（rel 不含 "/"）只有一个 .tex → 选它；
     *   5) 还有多个候选 → 选**体积最大**的（论文章节/片段通常远小于主文件）；
     *   6) 一个 .tex 都没有 → null（什么都不开）。
     * 返回相对路径（rel），不是 file 对象。
     */
    function pickMainTex(files, options) {
      var settings = options || {}
      var tex = (files || []).filter(function (file) { return /\.tex$/i.test(String(file.rel || '')) })
      if (!tex.length) return null
      var norm = function (file) { return String(file.rel || '').replace(/\\/g, '/') }
      var depth = function (file) { return norm(file).split('/').length }
      // 1) 最近打开过：同一项目里上次在看的那个文件，就是"主文件"（优先于 main.tex）
      var recents = Array.isArray(settings.recents) ? settings.recents : []
      var root = settings.root ? String(settings.root) : ''
      for (var r = 0; r < recents.length; r++) {
        var entry = recents[r]
        if (!entry || entry.kind !== 'file') continue
        if (root && entry.root && normalizePath(entry.root) !== normalizePath(root)) continue
        var wanted = String(entry.value || '').replace(/\\/g, '/').toLowerCase()
        if (!wanted) continue
        for (var i = 0; i < tex.length; i++) {
          if (norm(tex[i]).toLowerCase() === wanted) return tex[i].rel
        }
      }
      // 2) main.tex（根目录优先、浅的优先、同深取字典序前）
      var mains = tex.filter(function (file) {
        return norm(file).split('/').pop().toLowerCase() === 'main.tex'
      })
      if (mains.length) {
        mains.sort(function (a, b) {
          return depth(a) - depth(b) || norm(a).localeCompare(norm(b))
        })
        return mains[0].rel
      }
      if (tex.length === 1) return tex[0].rel
      // 4) 根目录只有一个 .tex（章节都在子目录里时，根目录那个就是入口）
      var top = tex.filter(function (file) { return depth(file) === 1 })
      if (top.length === 1) return top[0].rel
      // 5) 兜底：体积最大的（并列取字典序最小的，保证结果稳定）
      var sorted = tex.slice().sort(function (a, b) {
        return (Number(b.size) || 0) - (Number(a.size) || 0) || norm(a).localeCompare(norm(b))
      })
      return sorted[0].rel
    }

    /**
     * 当前标签页对应的 PDF（相对路径）。
     * 必须按**同名**找，不能盲用 store.pdfRel —— 后者是"上一次编译/预览的 PDF"，
     * 一个项目里多个 tex 时必然配错：正向定位报 SyncTeX「No tag for …」，
     * 反向定位跳到另一个文件的行号（而且 success:true，界面上看不出错）。
     * 顺序：① 文件清单里有同名 PDF → 用它；② 清单还没刷新（刚编译完）但上一次
     * 预览/编译的 PDF 恰好同名 → 用它；③ 都没有 → 空串（调用方给出明确提示）。
     */
    function pdfRelForTab(tab, files, fallback) {
      if (!tab) return ''
      var rel = String(tab.rel || '').replace(/\\/g, '/')
      if (!/\.(tex|ltx|latex)$/i.test(rel)) return ''
      // 多文件工程（v2.0.2）：子文件退回主文档那份。
      // 方案A（独立 PDF）：子文件按章编译产出 <主文档目录>/<子文件基名>.pdf，优先用它，
      // 没有才退回 main.pdf。resolveMainDocument 只认已打开的 tab / 根目录 main.tex，够用且不扫盘。
      try {
        var mainInfo = resolveMainDocument(tab, files, state.tabs)
        if (mainInfo.mainRel && normalizeRelPath(mainInfo.mainRel) !== rel) {
          var mainDir = normalizeRelPath(mainInfo.mainRel).split('/').slice(0, -1).join('/')
          var ownPdf = (mainDir ? mainDir + '/' : '') + rel.replace(/\.(tex|ltx|latex)$/i, '').split('/').pop() + '.pdf'
          var listA = Array.isArray(files) ? files : []
          for (var a = 0; a < listA.length; a++) {
            var candA = String((listA[a] && listA[a].rel) || '').replace(/\\/g, '/')
            if (candA.toLowerCase() === ownPdf.toLowerCase()) return listA[a].rel
          }
          var mainPdf = normalizeRelPath(mainInfo.mainRel).replace(/\.(tex|ltx|latex)$/i, '.pdf')
          var list0 = Array.isArray(files) ? files : []
          for (var m = 0; m < list0.length; m++) {
            var candidate0 = String((list0[m] && list0[m].rel) || '').replace(/\\/g, '/')
            if (candidate0.toLowerCase() === mainPdf.toLowerCase()) return list0[m].rel
          }
        }
      } catch (error) { /* 算不出来就按老逻辑走 */ }
      var wanted = rel.replace(/\.(tex|ltx|latex)$/i, '.pdf')
      var list = Array.isArray(files) ? files : []
      for (var i = 0; i < list.length; i++) {
        var candidate = String((list[i] && list[i].rel) || '').replace(/\\/g, '/')
        if (candidate.toLowerCase() === wanted.toLowerCase()) return list[i].rel
      }
      if (fallback) {
        var last = String(fallback).replace(/\\/g, '/')
        if (last.toLowerCase() === wanted.toLowerCase()) return fallback
      }
      return ''
    }

    /**
     * 双向同步用哪一份 PDF（Promise<相对路径>，空串 = 拿不到，调用方只提示）。
     *
     * pdfRelForTab 是**同步+只认已打开标签**的，遇到这两种最常见的用法就算不出来：
     *   · 工程根是父目录（E:\A_研究工作\J_博论外审与答辩），主文档在子目录
     *     （E-博论答辩PPT/main.tex），而用户只打开了 ch2_research.tex ——
     *     resolveMainDocument ③ 只扫已打开的标签、④ 只认根目录 main.tex，于是返回空，
     *     两个同步入口谁都没发出请求，用户看到的就是「点了没反应」。
     *   · 刚编译完文件清单还没刷到时。
     * 所以这里按顺序兜底：① 本地快路径 ② 宿主 main-tex 端点（服务端会全盘扫）③ 不传 pdf。
     * ③ 是有意的：宿主 synctex 自己会 findMainTex 找主文档 PDF，客户端的猜测
     * 只是「尽量先确认目标是哪一份，好把标签切过去」，猜不到就该让宿主接手，
     * 别再像以前那样直接判死刑。
     */
    function resolveSyncPdf(tab, pdf) {
      if (pdf) return Promise.resolve(pdf)
      if (!tab || !tab.root || !tab.rel) return Promise.resolve('')
      return Promise.resolve(api('main-tex', { root: tab.root, file: tab.rel })).then(function (info) {
        var mainRel = info && info.mainRel ? String(info.mainRel).replace(/\\/g, '/') : ''
        if (!mainRel) return ''
        var rel = String(tab.rel || '').replace(/\\/g, '/')
        var list = Array.isArray(state.files) ? state.files : []
        // 方案A：子文件独立 PDF 优先（<主文档目录>/<子文件基名>.pdf），再退回主文档 PDF
        if (mainRel.toLowerCase() !== rel.toLowerCase()) {
          var mainDir = mainRel.split('/').slice(0, -1).join('/')
          var ownPdf = (mainDir ? mainDir + '/' : '') + rel.replace(/\.(tex|ltx|latex)$/i, '').split('/').pop() + '.pdf'
          for (var a = 0; a < list.length; a++) {
            var candA = String((list[a] && list[a].rel) || '').replace(/\\/g, '/')
            if (candA.toLowerCase() === ownPdf.toLowerCase()) return list[a].rel
          }
        }
        var mainPdf = mainRel.replace(/\.(tex|ltx|latex)$/i, '.pdf')
        for (var i = 0; i < list.length; i++) {
          var candidate = String((list[i] && list[i].rel) || '').replace(/\\/g, '/')
          if (candidate.toLowerCase() === mainPdf.toLowerCase()) return list[i].rel
        }
        return mainPdf
      }).catch(function () { return '' })
    }

    /**
     * SyncTeX 反向定位返回的 `file`（绝对路径，可能是 `E:/a/./b.tex` 这种）→ 项目内相对路径。
     * 返回空串表示"不在当前项目里"，调用方只提示、不乱跳。
     */
    function relFromSynctexFile(root, file, files) {
      var target = normalizePath(String(file || '').replace(/\/\.\//g, '/'))
      if (!target || !root) return ''
      var list = Array.isArray(files) ? files : []
      for (var i = 0; i < list.length; i++) {
        var rel = (list[i] && list[i].rel) || ''
        if (!rel) continue
        if (normalizePath(absolutePath(root, rel)) === target) return rel
      }
      var base = normalizePath(root)
      if (target.indexOf(base + '\\') === 0) return target.slice(base.length + 1).replace(/\\/g, '/')
      return ''
    }

    /**
     * 切到**另一个**项目文件夹时，把上一个项目里打开的东西一并关掉：
     *   · 编辑区：所有 tex 标签（与单个关标签一致，不做提示，也不替你保存）
     *   · 右栏：PDF 预览（含回退 blob 地址要回收）与编译日志
     *   · 挂在「某个文件」上的状态：提纲、右键菜单、SyncTeX 定位点与提示
     * 不动的：分栏宽度 / 换行 / 预览清晰度 / 编译方式这些全局设置。
     * 同一个项目里换文件不走这里（root 没变就不调）。
     */
    function closeProjectFiles() {
      // 关掉旧项目的标签之前，先把「开着哪几个文档」记进文件记忆（此刻 state.root
      // 还是旧项目，state.tabs 还是旧项目那批）。用户 2026-12-07 要求。
      rememberOpenTabs()
      var previous = state.pdfUrl
      if (previous && previous.indexOf('blob:') === 0) {
        try { URL.revokeObjectURL(previous) } catch (error) { /* 忽略 */ }
      }
      patch({
        tabs: [],
        activeId: null,
        busy: '',
        // 旧项目的文件树也一并放下：不然新 root都挂上了，抽屉里还是上一个项目的文件
        tree: null,
        files: [],
        total: 0,
        skipped: 0,
        truncated: false,
        pdfUrl: '',
        pdfRel: '',
        pdfRoot: '',
        pdfRev: '',
        pdfFor: '',
        pdfTabs: [],
        activePdfId: null,
        pdfPages: 0,
        pdfPageSize: null,
        pdfPageSizes: null,
        pdfPageRatios: null,
        pdfFocusPage: 0,
        pdfViewPage: 1,
        pdfJumpOpen: false,
        pdfJumpText: '',
        presentOn: false,
        syncMark: null,
        syncBusy: '',
        syncNotice: '',
        log: null,
        outline: null,
        outlineOpen: false,
        outlineBusy: '',
        menu: null,
        compileMenu: false,
        notice: null
      })
      // 换项目了：旧项目的版本戳与提醒记录一并作废
      stamps = {}
      writtenAt = {}
      knownHash = {}
      baseText = {}
      suppressDirtyText = {}   // 预期文本属于旧项目，别带到新项目
      pendingChange = {}
      compiling = false
      pendingSyncAfterCompile = false
      autoCompilePending = false
      treeSignature = ''
      missingNoticed = {}
      if (autoCompileTimer) { clearTimeout(autoCompileTimer); autoCompileTimer = null }
      if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null }
      // 项目都关了，放映自然也没了（讲稿层/观众窗一并拆掉，不留僵尸窗口）
      if (presentRuntime) stopPresent('project')
    }

    /** 记一个文件当前的版本戳（读盘 / 保存 / 外部同步之后都盖一次）。
     *  只认 mtime：`read-file` 与 `tree` 的 size 口径万一不同（CRLF、编码、并发改），
     *  带 size 就会互相打架 → 每 2 秒重读一次，白折腾还可能打断阅读。 */
    function stampFile(rel, mtime) {
      if (rel) stamps[rel] = String(mtime || 0)
    }

    /** 文本指纹：只用来判断「磁盘上这份和标签里这份是不是同一份内容」。
     *  不用 crypto（要异步），这里只要够快、够稳：FNV-1a 32 位 + 长度。 */
    function textHash(text) {
      var source = normalizeEol(text)
      var hash = 0x811c9dc5
      for (var i = 0; i < source.length; i++) {
        hash ^= source.charCodeAt(i)
        hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0
      }
      return source.length + ':' + hash.toString(16)
    }

    /** 自己写盘成功：盖戳 + 记指纹 + 记写入时刻（这之后一小段的 mtime 变化不算外部改）。 */
    function stampWritten(rel, mtime, text) {
      if (!rel) return
      stampFile(rel, mtime)
      knownHash[rel] = textHash(text)
      writtenAt[rel] = Date.now()
    }

    /** 刚自己写过盘：这段时间内的 mtime 变化一定是自己造成的，别当外部改。 */
    function isSelfWrite(rel) {
      var at = writtenAt[rel]
      return Boolean(at) && Date.now() - at < SELF_WRITE_GRACE_MS
    }

    /** 把磁盘上的新内容读进标签。 */
    function reloadTab(tab) {
      return api('read-file', { root: tab.root, path: tab.rel }).then(function (data) {
        if (state.root !== tab.root) return
        var live = findTabById(tab.id)
        if (!live || live.dirty) return   // 读回来这一瞬你开始打了，别盖
        stampFile(tab.rel, data.mtime)
        // 内容一样就到此为止：**绝不 setDoc**。setDoc 是整篇替换，CodeMirror 会把视口
        // 带到光标处 —— 用户 2026-11-16 报的「刚键入文字光标就卡到别的位置」就是这条。
        //（磁盘 CRLF / 内存 LF 的差异由 textHash 内部归一化抹掉）
        var hash = textHash(data.text)
        if (knownHash[tab.rel] === hash || textHash(live.text) === hash) {
          knownHash[tab.rel] = hash
          return
        }
        knownHash[tab.rel] = hash
        baseText[tab.rel] = data.text   // 外部改动同步进来的就是新基准
        // 标绿只是配菜：先排队再 setTab —— 顺序反过来的话，setTab 触发的重渲染可能
        // 抢在排队之前把 effect 跑掉，takeFlash 拿到空值，浅绿就再也不出现
        //（用户 2026-11-16 报的「大模型改了行、绿标又没了」）。自己兜住异常，
        // 算不出改动行也绝不能反过来把同步拖垮。
        try { queueFlash(tab.id, live.text, data.text) } catch (error) { delete pendingFlash[tab.id] }
        // 显式清 dirty：这条路径本来只对没脏的标签跑，但合并写回后 setDoc 与 onChange
        // 有竞态，偶尔会留下「内容已经等于磁盘、却还标着脏」的标签 —— 一旦卡住，
        // 之后每次外部改动都会落进「脏标签只提醒不重读」分支，编辑区就再也不刷新了。
        setTab(tab.id, { text: data.text, loading: false, dirty: false })
        patch({ notice: '已同步 ' + tab.rel + '（磁盘上有新版本）', noticeOk: true })
        scheduleAutoCompile()   // 「自编」开着：大模型改完就自动编一次
        if (state.outlineOpen && state.activeId === tab.id) loadOutline()
      }).catch(function () { /* 文件正被占用 / 读失败：下一轮再试 */ })
    }

    /**
     * 外部改动同步（核心）：磁盘一变，面板 2 秒内跟上。
     * 走 `tree` 而不是专门的 stat 端点 —— 文件树是面板一直在用的通道（一定能通），
     * 一次请求同时给出「每个文件的 mtime/size」和「目录里增删改了什么」，还省掉一个会静默死掉的依赖。
     *   · 打开着的 tex / bib …：版本戳变了就重新读进来（有未保存改动也照样刷，用户 2026-11-28 要求）
     *   · 正在预览的 PDF：被（大模型）重新编译过就换图
     *   · 文件清单变了：文件树跟着换（新建 / 删除 / 重命名立刻可见）
     * 失败会亮红灯并在状态栏写原因，绝不再静默吞掉。
     */
    function syncExternalChanges() {
      var root = state.root
      if (!root) return Promise.resolve(false)
      if (enteringRoot) return Promise.resolve(false)   // 正在进项目，别拿旧快照去比新文件
      if (!state.tabs.length && !state.pdfRel && !state.tree) return Promise.resolve(false)
      // 编译进行中：**只更新文件树，不刷 tex、不换 PDF**。
      // 编译每一趟都会重写 .aux/.log/.pdf，这些中间态要是被当成"外部改动"，
      // 就是用户 2026-11-16 报的「抽搐式刷新、中间显示 PDF 不存在、光标被拽走」。
      if (compiling) {
        pendingSyncAfterCompile = true
        return Promise.resolve(false)
      }
      // 上一轮还没回来：卡住超过 6 秒就放行（一次卡死的请求不该把轮询永久锁死）
      if (watchBusy && Date.now() - watchStartedAt < 6000) return Promise.resolve(false)
      watchBusy = true
      watchStartedAt = Date.now()
      var request
      try {
        request = api('tree', { root: root })
      } catch (failure) {
        watchBusy = false
        failSync(failure)
        return Promise.resolve(false)
      }
      return request.then(function (data) {
        watchBusy = false
        if (state.syncOk !== true) patch({ syncOk: true, syncError: '' })
        if (state.root !== root) return false          // 途中切了项目，这份结果作废
        try {
          return applySyncSnapshot(root, data)
        } catch (error) {
          try { console.error('[moling_latex] 同步处理出错', error) } catch (error2) { /* 忽略 */ }
          return false
        }
      }).catch(function (failure) {
        watchBusy = false
        failSync(failure)
        return false
      })
    }

    /** 同步失败要看得见（状态栏红灯 + 60 秒内一次红字），否则功能悄悄死掉没人知道。 */
    function failSync(failure) {
      var message = describe(failure)
      if (state.syncOk !== false || state.syncError !== message) patch({ syncOk: false, syncError: message })
      if (Date.now() - syncFailAt < 60000) return
      syncFailAt = Date.now()
      try { console.error('[moling_latex] 自动同步失败', failure) } catch (error) { /* 忽略 */ }
      patch({ notice: '自动同步失败：' + message, noticeOk: false })
    }

    /** 拿一份 tree 快照比对：开着的文件变没变、PDF 是否重编译过、文件清单是否增删。 */
    function applySyncSnapshot(root, data) {
      var files = (data && data.files) || []
      var byKey = {}
      var rels = []
      for (var i = 0; i < files.length; i++) {
        var rel = String(files[i].rel || '')
        if (!rel) continue
        var key = rel.toLowerCase()
        byKey[key] = files[i]
        rels.push(key)
      }
      var signature = rels.join('\n')
      var truncated = Boolean(data && data.truncated)
      var touched = 0
      // 读文件 / 换 PDF 图都是异步的：收进这里，让调用方能等它们落地（否则
      // 「同步完了」只是快照比完，编辑区还没换，自测和自编都会抢跑）。
      var pending = []

      // 1) 文件清单：增删 / 改名才换（只改内容不重画树，避免每 2 秒刷一次）
      if (state.tree && signature !== treeSignature) {
        if (treeSignature !== '') touched += 1
        treeSignature = signature
        patch({
          tree: (data && data.tree) || state.tree,
          files: files,
          total: (data && data.total) || files.length,
          skipped: (data && data.skipped) || 0,
          truncated: truncated
        })
      } else if (!treeSignature) {
        treeSignature = signature
      }

      // 2) 编辑区里开着的文件
      state.tabs.slice().forEach(function (tab) {
        var entry = byKey[String(tab.rel || '').toLowerCase()]
        if (!entry) {
          if (truncated) return
          // 只提示、**不关标签**：删文件是少见操作，误判一次就把用户（或自动打开的）
          // 主 tex 关掉，代价太大。想清掉就手动关。
          if (missingNoticed[tab.rel]) return
          missingNoticed[tab.rel] = true
          patch({ notice: tab.rel + ' 在磁盘上找不到了（标签保留，可手动关闭）', noticeOk: false })
          return
        }
        delete missingNoticed[tab.rel]   // 又出现了
        var stamp = String(entry.mtime)   // 只认 mtime：size 与 read-file 口径不同时不会互相打架
        var known = stamps[tab.rel]
        if (known === undefined) { stamps[tab.rel] = stamp; return }   // 第一次见到：只记戳（内容刚读过）
        if (known === stamp) return                                    // 没动过
        // 先自检：标着脏、但内容其实和「上次读到的磁盘全文」一模一样 → 这个 dirty 是假的
        //（合并写回/外部同步的 setDoc 与 onChange 竞态留下的），清掉它继续走正常同步。
        // **必须排在下面两个分支之前**：isSelfWrite 分支靠 reloadTab 落地，而 reloadTab
        // 见到 dirty 会直接早退 —— 假脏没清掉，宽限期内的改动就永远同步不进来。
        if (tab.dirty && !tabHasUnsavedChanges(tab)) setTab(tab.id, { dirty: false })
        // 自己刚写下去的：宽限期内**不把它当「可疑中间态」**（正常写盘也会有短暂的
        // 中间 mtime），但**不能直接盖章吞掉** —— 大模型完全可能在同一个宽限窗口里
        // 紧跟着写同一份文件，吞掉就等于永久丢它那次改动（用户 2026-11-27 报的
        // 「大模型改完编辑区不刷新、浅绿也没了」正是这条）。
        // 办法：照常读一次。reloadTab 内部先比内容指纹 —— 内容一样只盖章静默早退
        //（不会 setDoc，视口不跳），确实变了才走正常的外部改动路径（setTab + 标绿 + 提示）。
        if (isSelfWrite(tab.rel)) { pending.push(reloadTab(tab)); return }
        // 外部改动（大模型写盘）要**稳定一次**再同步：第一次见到新 mtime 只登记，
        // 下一轮（2 秒后）mtime 还是这个值才真的读 —— 写一半的中间态不会被读进来。
        // 注意这里**先不盖 stamps**：盖了下一轮就变成「没动过」，永远等不到稳定。
        if (pendingChange[tab.rel] !== stamp) {
          pendingChange[tab.rel] = stamp
          return
        }
        delete pendingChange[tab.rel]
        // 用户 2026-11-28 要求：**取消**「磁盘被别的程序改过 + 这儿有未保存改动 → 只提醒不覆盖」
        // 这条限制。大模型每次改完 tex，编辑区就必须同步刷新，不能有时停在旧内容上。
        // reloadTab 认的是 dirty 标志（「读回来这一瞬你开始打了，别盖」），所以要清掉它才放得进来；
        // 清在这一刻（真要读了）而不是更早，免得中间留一段「明明有改动却显示已保存」的空窗。
        // **仍然不动 stamps**：保存时的 baseMtime 乐观检查要拿它判冲突（见 saveTab）。
        if (tab.dirty) setTab(tab.id, { dirty: false })
        touched += 1
        pending.push(reloadTab(tab))   // 读完由 reloadTab 盖戳
      })

      // 3) 正在预览的 PDF（大模型跑完 latex_compile 之后自动换新图）
      //    编译中直接跳过：中间趟的 PDF 可能写一半 / 还没生成，换上去就是抽搐 + 「PDF 不存在」
      if (state.pdfRel && !compiling) {
        var pdfEntry = byKey[String(state.pdfRel).toLowerCase()]
        if (pdfEntry) {
          var pdfStamp = String(pdfEntry.mtime)
          var knownPdf = stamps[state.pdfRel]
          stamps[state.pdfRel] = pdfStamp
          if (knownPdf !== undefined && knownPdf !== pdfStamp) {
            touched += 1
            pending.push(refreshPdf(root, state.pdfRel, pdfEntry.mtime))
          }
        }
      }
      // 等读写落地再报「这一轮同步完了」（reloadTab/refreshPdf 自己会吞失败，不会在这里炸）
      if (!pending.length) return Promise.resolve(touched > 0)
      return Promise.all(pending).then(function () { return touched > 0 }, function () { return touched > 0 })
    }

    /** 起轮询（boot 里调一次）：2 秒一轮。 */
    function startWatch() {
      if (watchTimer !== null || typeof setInterval !== 'function') return
      watchTimer = setInterval(function () { syncExternalChanges() }, 2000)
    }

    /* ------------------------------------------------------------------ *
     * 外部改动的「标绿 → 渐隐」提示：大模型改了哪几行，就在哪几行涂一层绿，
     * 停留几秒后自己退掉。
     *
     * 两条路，别混：
     *  - CodeMirror（主路径）：走**内核 line 装饰**（`kernel.setFlashLines`）。
     *    CM 每次渲染都用 cssText 整体重写行元素的 style 属性，面板写上去的
     *    `node.style.backgroundColor` 活不过一帧（2026-11-16 headless 实测：
     *    设完立刻读有值，一个 requestAnimationFrame 之后 inline 变成空、
     *    computed 回到 0 或主题色）→ 用户看到的就是「绿标闪一下就没了」。
     *    装饰由 CM 自己维护，滚动/重排/doc 变化都不会掉。
     *  - 回退编辑器（LegacyEditor，纯 DOM）：仍用下面的内联样式那套。
     * ------------------------------------------------------------------ */

    var FLASH_GREEN = 'rgba(87, 180, 107, 0.34)'   // 半透明绿底，亮/暗主题都看得清
    var FLASH_HOLD_MS = 4000                        // 涂绿停留多久再隐去
    var flashState = { tabId: null, owner: null, kernelView: null, ranges: [], until: 0, els: null, paint: null, timer: null }
    // 待涂的标绿：按 tabId 存。原来只有一个槽，同一轮同步两个标签就会互相顶掉；
    // 更要紧的是**必须先排队再 setTab**（见 reloadTab），否则 effect 可能先消费到空。
    var pendingFlash = {}
    /**
     * 外部同步时刚推进编辑器的那份文本。
     * 内核的 setDoc 是直接 dispatch，会照常走 onChange —— 不挡住的话，**第一次外部同步
     * 就把标签标成 dirty**，之后每次改动都被 reloadTab 的「有未保存改动」拦下，
     * 表现就是"同步突然不工作了"。撞上这份文本的 onChange 只更新文本、不标脏。
     */
    // 按**标签 id** 存「这次 setDoc 推下去的预期文本」。
    // 原来是个单槽全局变量：两个标签同轮同步、或 setDoc 因为内容本来就一样而早退，
    // 槽里的值就会残留 / 被别的标签消费掉 —— 于是真正的外部同步反而把标签标脏，
    // 或用户真敲字时被判成「自己推下去的」而不标脏。按 id 存 + 用完即删，两种都消失。
    var suppressDirtyText = {}
    /** 跳转（SyncTeX / 日志点行）之后的这 600ms 内不要 restoreViewport，
     *  否则外部同步刚好插一脚会把编辑器又拽回原来的滚动位置，看起来就是"跳转没生效"。 */
    var suppressRestoreUntil = 0

    /**
     * 标签到底有没有「未保存的改动」——**以内容为准，不信 dirty 标志**。
     *
     * 为什么不再信标志：dirty 是靠 onChange 事件置位的，而外部同步的 setDoc 也会走
     * onChange，只能靠 suppressDirtyText 这个「单槽」去挡；一旦这个槽被别的标签、
     * 被重挂载、被上一轮没消费掉的同步覆盖，就会留下**假的 dirty**：
     *   · 同步看到 dirty → 只提醒不重读 → 大模型改完编辑区不刷新；
     *   · 保存看到 dirty → 带着 baseMtime 去写 → 撞 conflict → 又提示「磁盘已被改过」。
     * 用户反复报的「大模型改完要手动点保存 / 浅绿又没了」根子都在这。
     *
     * 现在改成：**只有「编辑器内容 ≠ 上次读到的磁盘全文」才算脏**。
     * 内容一样时，dirty 标志说什么都不算 —— 这些假脏会自己失效，不需要用户去点保存。
     */
    function tabHasUnsavedChanges(tab) {
      if (!tab) return false
      var base = baseText[tab.rel]
      // 没有基准全文（本会话没读过盘，例如刷新前就开着的标签）→ 只能信标志
      if (typeof base !== 'string') return tab.dirty === true
      return normalizeEol(tab.text) !== normalizeEol(base)
    }

    /** 行号是否落在改动区间里（行号 1 起、闭区间）。 */
    function inRanges(lineNo, ranges) {
      for (var i = 0; i < ranges.length; i++) {
        if (lineNo >= ranges[i].from && lineNo <= ranges[i].to) return true
      }
      return false
    }

    /**
     * 换行归一化：只用于「算哪几行变了」，不参与把文本推给编辑器。
     * 编辑器里的文本永远走 CodeMirror 的 `state.lineBreak`（`\n`），磁盘上的 tex
     * 很可能是 CRLF —— 不归一化的话**每一行都判成改动**，一同步就整篇刷绿
     *（用户 2026-11-14 报的「标记区域变成了整个 tex」就是这个）。
     */
    function normalizeEol(text) {
      return String(text == null ? '' : text).replace(/\r\n?/g, '\n')
    }

    /**
     * 三方差分（diff3）：base 是基准，mine 是我改的，theirs 是磁盘上别人改的。
     *
     * 做法（**行级、保守**）：
     *   1. 对 base→mine 与 base→theirs 各算一次「改动块」{start,end,lines}（行号 1 起，end 可小于 start 表示纯插入点）；
     *   2. 两组块按行号区间判重叠 —— 只要有任何一对**重叠**就判冲突（宁可多报，不硬合）；
     *   3. 不重叠 → 把两边改动按行号顺序拼回去（都相对 base 的行号，所以拼装很直接）。
     *
     * 返回 { ok, text, mineBlocks, theirsBlocks, conflict }：
     *   ok=true  → text 是合并结果；ok=false → conflict 说明哪两块撞了。
     * 文本过大（> 2MB）或行数过多（> 20000）直接 ok=false（叫人工处理，别拿浏览器堆栈硬算）。
     */
    var DIFF3_MAX_BYTES = 2 * 1024 * 1024
    var DIFF3_MAX_LINES = 20000

    /** 单侧差分：base 的行 vs 目标的行 → 相对 base 的改动块（按行号升序，互不重叠）。 */
    function diffBlocks(baseLines, nextLines) {
      var n = baseLines.length
      var m = nextLines.length
      // 先掐公共前缀/后缀，把需要细算的窗口缩到最小
      var head = 0
      while (head < n && head < m && baseLines[head] === nextLines[head]) head += 1
      var tail = 0
      while (tail < n - head && tail < m - head && baseLines[n - 1 - tail] === nextLines[m - 1 - tail]) tail += 1
      var a = baseLines.slice(head, n - tail)
      var b = nextLines.slice(head, m - tail)
      if (!a.length && !b.length) return []
      if (!a.length) return [{ start: head + 1, end: head, lines: b }]      // 纯插入
      if (!b.length) return [{ start: head + 1, end: head + a.length, lines: [] }] // 纯删除

      // 中间块用 LCS 求最长公共子序列（块通常很小；太大就走兜底：整块替换）
      var LIMIT = 400
      if (a.length > LIMIT || b.length > LIMIT) {
        return [{ start: head + 1, end: head + a.length, lines: b }]
      }
      var dp = []
      for (var i = 0; i <= a.length; i++) { dp.push(new Array(b.length + 1).fill(0)) }
      for (i = a.length - 1; i >= 0; i--) {
        for (var j = b.length - 1; j >= 0; j--) {
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
        }
      }
      var blocks = []
      var cur = null   // 正在累积的改动块
      var x = 0
      var y = 0
      var pushCur = function () { if (cur) { blocks.push(cur); cur = null } }
      while (x < a.length || y < b.length) {
        if (x < a.length && y < b.length && a[x] === b[y]) {
          pushCur(); x += 1; y += 1
        } else if (y < b.length && (x >= a.length || dp[x][y + 1] >= dp[x + 1][y])) {
          if (!cur) cur = { start: head + x + 1, end: head + x, lines: [] }   // 插入点
          cur.lines.push(b[y]); y += 1
        } else {
          if (!cur) cur = { start: head + x + 1, end: head + x + 1, lines: [] }
          cur.end = head + x + 1
          x += 1
        }
      }
      pushCur()
      return blocks
    }

    /** 两个改动块是否重叠（纯插入的 end 可能 < start，按「点」处理）。 */
    function blocksOverlap(p, q) {
      var pStart = p.start
      var pEnd = Math.max(p.end, p.start - 1)
      var qStart = q.start
      var qEnd = Math.max(q.end, q.start - 1)
      // 纯插入点落在对方区间内部也算冲突
      if (pEnd < pStart) return qStart <= pStart && pStart <= qEnd
      if (qEnd < qStart) return pStart <= qStart && qStart <= pEnd
      return !(pEnd < qStart || qEnd < pStart)
    }

    /**
     * 三方合并。返回 { ok, text, mineBlocks, theirsBlocks, conflict, reason }
     */
    function mergeThreeWay(baseTextSrc, mineText, theirsText) {
      var base = normalizeEol(baseTextSrc)
      var mine = normalizeEol(mineText)
      var theirs = normalizeEol(theirsText)
      if (mine === theirs) return { ok: true, text: mine, mineBlocks: [], theirsBlocks: [] }
      if (base === mine) return { ok: true, text: theirs, mineBlocks: [], theirsBlocks: [] }   // 我没改 → 直接拿他的
      if (base === theirs) return { ok: true, text: mine, mineBlocks: [], theirsBlocks: [] }   // 他没改 → 直接拿我的
      if (base.length > DIFF3_MAX_BYTES || mine.length > DIFF3_MAX_BYTES || theirs.length > DIFF3_MAX_BYTES) {
        return { ok: false, reason: 'too-large', conflict: null }
      }
      var baseLines = base.split('\n')
      if (baseLines.length > DIFF3_MAX_LINES) return { ok: false, reason: 'too-large', conflict: null }
      var mineBlocks = diffBlocks(baseLines, mine.split('\n'))
      var theirsBlocks = diffBlocks(baseLines, theirs.split('\n'))
      for (var i = 0; i < mineBlocks.length; i++) {
        for (var k = 0; k < theirsBlocks.length; k++) {
          if (blocksOverlap(mineBlocks[i], theirsBlocks[k])) {
            return { ok: false, reason: 'conflict', conflict: { mine: mineBlocks[i], theirs: theirsBlocks[k] } }
          }
        }
      }
      // 不重叠 → 按 base 行号顺序把两边改动拼回去
      var all = []
      mineBlocks.forEach(function (b) { all.push({ block: b, side: 'mine' }) })
      theirsBlocks.forEach(function (b) { all.push({ block: b, side: 'theirs' }) })
      all.sort(function (p, q) { return p.block.start - q.block.start })
      var out = []
      var cursor = 0   // 已输出到 base 的第几行（0 基）
      all.forEach(function (item) {
        var b = item.block
        var from = b.start - 1
        if (from > cursor) out.push.apply(out, baseLines.slice(cursor, from))
        out.push.apply(out, b.lines)
        cursor = Math.max(cursor, Math.max(b.end, b.start - 1))
      })
      if (cursor < baseLines.length) out.push.apply(out, baseLines.slice(cursor))
      return { ok: true, text: out.join('\n'), mineBlocks: mineBlocks, theirsBlocks: theirsBlocks }
    }

    /**
     * 比较两篇文本，算出「新文档里哪些行被改了」（1 起、闭区间，可多段）。
     * 做法：先掐掉公共前缀/后缀（大模型通常只动几行，掐完剩下很小一块），
     * 再对中间那块按行做多重集比对 —— 出现过的算没动，没出现过的就是改动行。
     * 这样「第 10 行和第 500 行各改一处」会得到两段，不会把中间 490 行全刷绿。
     */
    function diffLineRanges(oldText, newText) {
      // 先把 CRLF 抹平成 LF 再比：否则「同内容不同换行」会被算成整篇改动
      var oldFlat = normalizeEol(oldText)
      var newFlat = normalizeEol(newText)
      if (oldFlat === newFlat) return []
      var a = oldFlat.split('\n')
      var b = newFlat.split('\n')
      var head = 0
      var maxHead = Math.min(a.length, b.length)
      while (head < maxHead && a[head] === b[head]) head += 1
      var tail = 0
      while (tail < maxHead - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
      var aMid = a.slice(head, a.length - tail)
      var bMid = b.slice(head, b.length - tail)
      if (bMid.length === 0) {
        // 纯删除：新文档里没有对应行，标删除处紧跟的那一行（没有就标最后一行）
        var anchor = Math.min(head + 1, b.length)
        return anchor >= 1 ? [{ from: anchor, to: anchor }] : []
      }
      var left = new Map()
      for (var i = 0; i < aMid.length; i++) left.set(aMid[i], (left.get(aMid[i]) || 0) + 1)
      var ranges = []
      var start = -1
      var end = -1
      for (var k = 0; k < bMid.length; k++) {
        var count = left.get(bMid[k]) || 0
        var changed = count === 0
        if (count > 0) left.set(bMid[k], count - 1)
        var lineNo = head + k + 1
        if (changed) {
          if (start < 0) start = lineNo
          end = lineNo
        } else if (start >= 0) {
          ranges.push({ from: start, to: end })
          start = -1
        }
      }
      if (start >= 0) ranges.push({ from: start, to: end })
      // 兜底：中间块行数没变、只是顺序变了（多重集相同）→ 至少给一整块，别让调用方以为没动
      if (ranges.length === 0) ranges.push({ from: head + 1, to: Math.min(head + bMid.length, b.length) })
      return ranges
    }

    /** 外部同步进来时算好「改了哪几行」，交给编辑器的同步 effect 去涂。 */
    function queueFlash(tabId, oldText, newText) {
      if (!tabId) return
      var ranges = diffLineRanges(oldText, newText)
      if (ranges.length) pendingFlash[tabId] = { tabId: tabId, ranges: ranges }
      else delete pendingFlash[tabId]
    }

    /** 撤掉一个行元素的绿底（transition 让它渐隐，1 秒后再撤 transition）。 */
    function unflashNode(node) {
      try {
        node.style.backgroundColor = ''
        setTimeout(function () {
          try { node.style.transition = '' } catch (error) { /* 忽略 */ }
        }, 1000)
      } catch (error) { /* 元素已销毁，忽略 */ }
    }

    /** 把当前改动行涂到 container 里的行元素上（readLine 把元素翻译成行号）。 */
    function paintFlash(container, readLine) {
      if (!flashState.ranges.length || !container || !container.querySelectorAll) return
      if (Date.now() > flashState.until) { clearFlash(); return }
      var nodes
      try { nodes = container.querySelectorAll('.cm-line,[data-line]') } catch (error) { return }
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i]
        var lineNo = -1
        try { lineNo = readLine(node) } catch (error) { lineNo = -1 }
        var hit = lineNo > 0 && inRanges(lineNo, flashState.ranges)
        var on = flashState.els.has(node)
        if (hit && !on) {
          try {
            node.style.transition = 'background-color 900ms ease'
            node.style.backgroundColor = FLASH_GREEN
          } catch (error) { continue }
          flashState.els.add(node)
        } else if (!hit && on) {
          unflashNode(node)
          flashState.els.delete(node)
        }
      }
    }

    /** 开一轮标绿：涂 →停 FLASH_HOLD_MS → 渐隐。owner 用来判断该不该被清掉。 */
    function startFlash(tabId, ranges, owner, container, readLine) {
      clearFlash()
      if (!ranges || !ranges.length || !owner || !container) return
      flashState.tabId = tabId
      flashState.owner = owner
      flashState.ranges = ranges
      flashState.until = Date.now() + FLASH_HOLD_MS
      flashState.els = new Set()
      flashState.paint = function () { paintFlash(container, readLine) }
      flashState.paint()
      if (typeof setTimeout === 'function') flashState.timer = setTimeout(clearFlash, FLASH_HOLD_MS)
    }

    /**
     * 开一轮标绿（CodeMirror 路径）：交给内核的 line 装饰，不碰行元素样式。
     * 见上面那段注释 —— 内联 background 在 CM 里活不过一帧。
     */
    function startFlashLines(tabId, ranges, view, kernel) {
      clearFlash()
      if (!ranges || !ranges.length || !view || !kernel) return
      if (typeof kernel.setFlashLines !== 'function') return
      var lines = []
      for (var i = 0; i < ranges.length; i++) {
        var range = ranges[i]
        if (!range) continue
        var from = Math.max(1, Number(range.from) || 1)
        var to = Math.max(from, Number(range.to) || from)
        for (var line = from; line <= to; line++) lines.push(line)
      }
      if (!lines.length) return
      flashState.tabId = tabId
      flashState.owner = view
      flashState.kernelView = view
      flashState.ranges = ranges
      flashState.until = Date.now() + FLASH_HOLD_MS
      flashState.els = null
      flashState.paint = null
      try { kernel.setFlashLines(view, lines) } catch (error) { /* 编辑器已销毁，忽略 */ }
      if (typeof setTimeout === 'function') flashState.timer = setTimeout(clearFlash, FLASH_HOLD_MS)
    }

    /** 收摊：撤掉所有绿底与定时器（幂等，随时可调）。 */
    function clearFlash() {
      if (flashState.timer) { clearTimeout(flashState.timer); flashState.timer = null }
      var els = flashState.els
      var kernelView = flashState.kernelView
      flashState.tabId = null
      flashState.owner = null
      flashState.kernelView = null
      flashState.ranges = []
      flashState.until = 0
      flashState.els = null
      flashState.paint = null
      if (kernelView) {
        try {
          var kernel = typeof window === 'undefined' ? null : window.__molingCM
          if (kernel && typeof kernel.setFlashLines === 'function') kernel.setFlashLines(kernelView, [])
        } catch (error) { /* 编辑器已销毁，忽略 */ }
      }
      if (!els) return
      els.forEach(function (node) { unflashNode(node) })
    }

    /** 行元素挪了位置 / 视口滚动出新行时补涂（窗口期内才有效）。 */
    function repaintFlash() {
      if (flashState.paint) flashState.paint()
    }

    /** 消费掉排队中的标绿（编辑器的文本同步 effect 里调）。 */
    function takeFlash(tabId) {
      var flash = pendingFlash[tabId]
      if (!flash) return null
      delete pendingFlash[tabId]
      return flash
    }

    /**
     * 记住当前视口：首行行号 + 行内像素偏移。
     * `setDoc` 是整篇替换，CM 会带着视口跑到别处（观感就是"页面滑走了"）——
     * 换文档前后各调一次 capture/restore，就能停在原来那几行上。
     */
    function captureViewport(view) {
      try {
        if (!view || !view.scrollDOM) return null
        var top = view.scrollDOM.scrollTop || 0
        var block = view.lineBlockAtHeight(top)
        return { line: view.state.doc.lineAt(block.from).number, delta: top - block.top }
      } catch (error) {
        return null
      }
    }

    /** 整篇替换之后把视口挪回原来那一行（内容变短就夹到最后一行）。 */
    function restoreViewport(view, keep) {
      if (!keep || !view) return
      try {
        var doc = view.state.doc
        var lineNo = Math.min(Math.max(keep.line, 1), doc.lines)
        var info = view.lineBlockAt(doc.line(lineNo).from)
        if (view.scrollDOM) view.scrollDOM.scrollTop = Math.max(0, info.top + keep.delta)
      } catch (error) { /* 拿不到布局就算了，宁可不动 */ }
    }

    /* ---- 记住每个文件上次的光标 / 浏览位置（按文件持久化，重开 DSH 也生效） ---- */

    var CURSOR_KEY = 'moling_latex.cursor.v1'
    var CURSOR_MAX = 300

    function cursorStoreKey(root, rel) {
      return String(root || '').replace(/[\\/]+$/, '').toLowerCase() + '|' + String(rel || '')
    }

    function readCursorStore() {
      try {
        var raw = window.localStorage.getItem(CURSOR_KEY)
        var map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' ? map : {}
      } catch (error) { return {} }
    }

    function writeCursorStore(map) {
      try { window.localStorage.setItem(CURSOR_KEY, JSON.stringify(map)) } catch (error) { /* 隐私模式忽略 */ }
    }

    /** 记下这个文件的光标行/列 + 视口首行（超过 300 个文件就丢最久没碰的）。 */
    function rememberCursor(root, rel, cursor) {
      if (!root || !rel || !cursor || !(Number(cursor.line) > 0)) return
      var map = readCursorStore()
      var key = cursorStoreKey(root, rel)
      map[key] = {
        line: Number(cursor.line) || 1,
        col: Math.max(0, Number(cursor.col) || 0),
        top: Math.max(1, Number(cursor.top) || Number(cursor.line) || 1),
        delta: Number(cursor.delta) || 0,
        at: Date.now()
      }
      var keys = Object.keys(map)
      if (keys.length > CURSOR_MAX) {
        keys.sort(function (a, b) { return (map[b].at || 0) - (map[a].at || 0) })
        for (var i = CURSOR_MAX; i < keys.length; i++) delete map[keys[i]]
      }
      writeCursorStore(map)
    }

    function recallCursor(root, rel) {
      if (!root || !rel) return null
      var pos = readCursorStore()[cursorStoreKey(root, rel)]
      return pos && Number(pos.line) > 0 ? pos : null
    }

    /** 当前光标行/列 + 视口首行（1 起）。 */
    function captureCursor(view) {
      try {
        if (!view || !view.state) return null
        var head = view.state.selection.main.head
        var info = view.state.doc.lineAt(head)
        var viewport = captureViewport(view)
        // 视图被隐藏/刚重挂时 scrollTop 读成 0 → 视口首行=1，但那不是用户真实的位置。
        // 光标还在第 266 行、视口却记成第 1 行，下次还原就"回到开头"（实测就是这个）。
        var scroller = view.scrollDOM
        var measurable = !!scroller && (scroller.clientHeight || 0) > 0
        var bogusTop = !viewport || (viewport.line <= 1 && info.number > 1)
        return {
          line: info.number,
          col: Math.max(0, head - info.from),
          top: bogusTop ? info.number : viewport.line,
          delta: bogusTop || !measurable ? 0 : viewport.delta
        }
      } catch (error) { return null }
    }

    /**
     * 把光标坐回去，并让视口停在原来那一行（行号超界就夹到最后一行）。
     *
     * 滚动**不能**紧接着 setDoc 就写 scrollTop：那时这份文档还没测量，
     * scrollHeight 还是旧的（甚至是 0），写多大都被浏览器夹回 0 ——
     * 症状就是「明明记下了第 800 行，重新进来还是开头」。
     * 所以先放光标，滚动丢到 rAF 里等布局稳了再做，并连做两帧。
     */
    function applyCursor(view, pos) {
      if (!view || !pos) return false
      var ok = false
      var doc = null
      var lineCount = 1
      try {
        doc = view.state.doc
        lineCount = doc.lines
      } catch (error) { return false }
      var targetLine = Math.min(Math.max(Number(pos.line) || 1, 1), lineCount)
      // 存下来的「视口首行」不能单独信：视图被隐藏/重挂时 scrollTop 读成 0，
      // 记录里就成了 top=1（实测 main.tex 存的是 line:266 / top:1）——
      // 只按它还原就是"重新进来还在开头"。取两者较大的那个，至少保证回到光标那一行。
      var topLine = Math.min(Math.max(Math.max(Number(pos.top) || 1, targetLine), 1), lineCount)

      // 主路：借内核的 gotoLine —— 它走的是 CodeMirror 自己的 scrollIntoView，
      // 由 CM 在自己测量完之后落地，不会被后续布局冲掉（自己写 scrollTop 会被冲回开头）。
      try {
        var kernel = typeof window !== 'undefined' ? window.__molingCM : null
        if (kernel && typeof kernel.gotoLine === 'function') kernel.gotoLine(view, topLine)
      } catch (error) { /* 内核没有就退回手写滚动 */ }

      try {
        var info = doc.line(targetLine)
        var anchor = Math.min(info.from + Math.max(0, Number(pos.col) || 0), info.to)
        view.dispatch({ selection: { anchor: anchor } })
        ok = true
      } catch (error) { ok = false }

      var scrollToSaved = function () {
        try {
          var target = view
          if (!target || !target.state) return
          var lines = target.state.doc.lines
          var topLine = Math.min(Math.max(Number(pos.top) || Number(pos.line) || 1, Number(pos.line) || 1, 1), lines)
          var block = target.lineBlockAt(target.state.doc.line(topLine).from)
          if (target.scrollDOM) target.scrollDOM.scrollTop = Math.max(0, block.top + (Number(pos.delta) || 0))
          // 兜底：万一滚动又被夹住（文档刚换完、行高还在估），至少保证**上次光标那一行**看得见。
          // 宁可"停在光标行"，也不能"停在开头"——后者会被当成功能没生效。
          var scroller = target.scrollDOM
          if (!scroller) return
          var lineNo = Math.min(Math.max(Number(pos.line) || 1, 1), lines)
          var caretBlock = target.lineBlockAt(target.state.doc.line(lineNo).from)
          var top = scroller.scrollTop
          var height = scroller.clientHeight || 0
          if (top + 4 < caretBlock.top - height || top > caretBlock.top + caretBlock.height) {
            scroller.scrollTop = Math.max(0, caretBlock.top - Math.round(height / 3))
          }
        } catch (error) { /* 拿不到布局就算了，宁可不动 */ }
      }
      // 连补多次：CM 换文档后会自己跑几轮测量，谁最后写 scrollTop 谁说了算。
      // 只在开头补一两次经常会被它后面的测量冲回 0（症状就是"重新进来还在开头"）。
      var schedule = function (fn, ms) {
        if (typeof setTimeout === 'function') setTimeout(fn, ms)
        else fn()
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(function () { scrollToSaved() })
      } else {
        scrollToSaved()
      }
      schedule(scrollToSaved, 80)
      schedule(scrollToSaved, 200)
      schedule(scrollToSaved, 450)
      schedule(scrollToSaved, 800)
      return ok
    }

    /* ---- 右栏宽度按会话隔离（DSH 的 layoutInfo.rightbar 是全局一份，切会话会连带） ---- */

    var RIGHTBAR_KEY = 'moling_latex.rightbar.v1'
    var RIGHTBAR_MIN_PX = 300   // 与 DSH 的 RIGHTBAR_MIN 对齐，太窄的值写进去也会被它夹回来
    var rightbarSessionId = ''   // 现在这份宽度算在哪个会话头上

    function readRightbarStore() {
      try {
        var raw = window.localStorage.getItem(RIGHTBAR_KEY)
        var map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' ? map : {}
      } catch (error) { return {} }
    }

    function writeRightbarStore(map) {
      try { window.localStorage.setItem(RIGHTBAR_KEY, JSON.stringify(map)) } catch (error) { /* 隐私模式忽略 */ }
    }

    /**
     * 量当前右栏的宽度（px）。量不到返回 0。
     * 主路：右栏列 DOM 的实宽（最准）。
     * 兜底：拖拽把手的 style.left（DSH 写的是 left = 视口宽 - 右栏宽），不依赖打包后的哈希类名。
     */
    function measureRightbarWidth() {
      try {
        if (typeof document === 'undefined' || !document.querySelector) return 0
        var col = document.querySelector('[data-rightbar-col]')
        if (col && typeof col.getBoundingClientRect === 'function') {
          var width = Math.round(col.getBoundingClientRect().width || 0)
          if (width > 0) return width
        }
        var handle = document.querySelector('[data-side="rightbar"]')
        var left = handle && handle.style ? parseFloat(handle.style.left) : NaN
        var inner = typeof window !== 'undefined' && window ? Number(window.innerWidth) || 0 : 0
        if (isFinite(left) && inner > 0) {
          var byHandle = Math.round(inner - left)
          if (byHandle > 0) return byHandle
        }
      } catch (error) { /* 量不到就当没有，绝不因此报错 */ }
      return 0
    }

    /** 把某个会话的右栏宽度写回 DSH。写不进去（服务没就绪 / 版本不提供）返回 false，静默跳过。 */
    function applyRightbarWidth(px) {
      var width = Math.round(Number(px) || 0)
      if (!(width >= RIGHTBAR_MIN_PX)) return false
      try {
        var layout = state.ctx && typeof state.ctx.get === 'function' ? state.ctx.get('layout') : null
        var panels = layout && layout.panels
        if (!panels || typeof panels.setRightbar !== 'function') return false
        panels.setRightbar(width)
        return true
      } catch (error) { return false }
    }

    /**
     * 切会话时把右栏宽度「各归各」：离开哪个会话就记下它当时的宽度，进来就把这个会话存过的那份写回。
     * 同一个会话重复调用是空操作（否则用户刚拖过就又被旧值弹回去）。
     */
    function syncSessionRightbar(nextId) {
      var key = String(nextId || '').trim()
      if (!key) return false
      if (key === rightbarSessionId) return false   // 没换人：不写、也不弹回旧值
      var prev = rightbarSessionId
      var width = measureRightbarWidth()
      var map = readRightbarStore()
      if (prev && width >= RIGHTBAR_MIN_PX) {
        map[prev] = width
        writeRightbarStore(map)
      }
      rightbarSessionId = key
      var saved = Math.round(Number(map[key]) || 0)
      if (!(saved >= RIGHTBAR_MIN_PX)) {
        // 头一次见这个会话：把此刻的宽度当它的基线记下来。
        // 不记的话，「在 A 拉宽 → 切到从没进过的 B」就只能沿用 A 的宽度，而且离开时还会把错的值钉在 B 头上。
        if (width >= RIGHTBAR_MIN_PX) {
          map[key] = width
          writeRightbarStore(map)
        }
        return false
      }
      if (width > 0 && Math.abs(width - saved) <= 1) return false
      return applyRightbarWidth(saved)
    }

    /** 收摊时把当前会话的宽度补记一次（关 DSH 前没切过会话也不会丢）。 */
    function captureRightbarNow() {
      if (!rightbarSessionId) return
      var width = measureRightbarWidth()
      if (!(width >= RIGHTBAR_MIN_PX)) return
      var map = readRightbarStore()
      map[rightbarSessionId] = width
      writeRightbarStore(map)
    }

    /* ---- 记住每个项目上次看的那份 PDF + 看到第几页（按项目持久化，重开 DSH 也生效） ---- */

    var PDF_VIEW_KEY = 'moling_latex.pdfview.v1'
    var PDF_VIEW_MAX = 60

    function pdfViewRootKey(root) {
      // 反斜杠统一成正斜杠再比：同一个项目可能一会是 E:\\a\\b、一会是 E:/a/b
      return String(root || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    function readPdfViewStore() {
      try {
        var raw = window.localStorage.getItem(PDF_VIEW_KEY)
        var map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' ? map : {}
      } catch (error) { return {} }
    }

    function writePdfViewStore(map) {
      try { window.localStorage.setItem(PDF_VIEW_KEY, JSON.stringify(map)) } catch (error) { /* 隐私模式忽略 */ }
    }

    /** 记下「这个项目最后在看哪份 PDF、看到第几页」。 */
    function rememberPdfView(root, rel, page) {
      if (!root || !rel) return
      if (!(Number(page) > 0)) return   // 非法页码（0/NaN）不写，免得把记录冲成第 1 页
      var map = readPdfViewStore()
      var key = pdfViewRootKey(root)
      var entry = map[key] && typeof map[key] === 'object' ? map[key] : null
      var pages = entry && entry.pages && typeof entry.pages === 'object' ? entry.pages : {}
      pages[String(rel)] = Math.max(1, Number(page) || 1)
      map[key] = { last: String(rel), pages: pages, at: Date.now() }
      var keys = Object.keys(map)
      if (keys.length > PDF_VIEW_MAX) {
        keys.sort(function (a, b) { return (map[b].at || 0) - (map[a].at || 0) })
        for (var i = PDF_VIEW_MAX; i < keys.length; i++) delete map[keys[i]]
      }
      writePdfViewStore(map)
    }

    /** 这个项目的这份 PDF 上次看到第几页（没记录 / 坏记录返回 0）。 */
    function recallPdfView(root, rel) {
      if (!root || !rel) return 0
      var entry = readPdfViewStore()[pdfViewRootKey(root)]
      if (!entry || typeof entry !== 'object') return 0
      var pages = entry.pages && typeof entry.pages === 'object' ? entry.pages : {}
      var page = Math.floor(Number(pages[String(rel)]) || 0)
      return page > 0 ? page : 0
    }

    /** 这个项目最后在看哪份 PDF（返回相对路径；没记录返回空串）。 */
    function recallLastPdf(root) {
      if (!root) return ''
      var entry = readPdfViewStore()[pdfViewRootKey(root)]
      if (!entry || typeof entry !== 'object') return ''
      return typeof entry.last === 'string' ? entry.last : ''
    }

    /**
     * 进项目时把「上次在看的那份 PDF」自动打开 —— 用户 2026-11-30 要求：
     * 从起始页进来，右栏就该直接是上次编译好的那份 PDF，而不是「编译成功后在这里预览」。
     * 只在文件树里确实还有这份 PDF 时才开（被删了就别开一个空标签）。
     */
    function reopenPdfForRoot(root) {
      if (!root) return Promise.resolve()
      var rel = recallLastPdf(root)
      if (!rel) {
        // 没有「上次看的那份」记录时，退回猜一份：当前主 tex 同名 .pdf
        // （main.tex → main.pdf）；文件树里没有就不开，绝不凭空造标签。
        var active = null
        for (var t = 0; t < state.tabs.length; t++) if (state.tabs[t].id === state.activeId) active = state.tabs[t]
        if (!active || !active.rel) return Promise.resolve()
        rel = String(active.rel).replace(/\.tex$/i, '.pdf')
        if (rel === active.rel) return Promise.resolve()
      }
      var present = (state.files || []).some(function (file) {
        return normalizePath(String(file.rel || '')).toLowerCase() === normalizePath(rel).toLowerCase()
      })
      if (!present) return Promise.resolve()
      // 这个项目里已经有这份 PDF 的标签了（同一个项目重进）：切过去即可
      var exist = findPdfTabByRel(root, rel)
      if (exist) return activatePdfTab(exist.id)
      return openPdfTab(root, rel)
    }

    /* ---- 记住每个项目上次开着哪几个 tex 标签 + 哪个是当前标签（按项目持久化） ----
       用户 2026-12-07 要求：tex 区开了一堆文档，下次再进这个项目还是那批文档。
       只记**文本标签**（.tex/.md 等，走 tabs）；PDF 标签另有 PDF_VIEW_KEY 那套，
       两边各记各的，互不覆盖。 */

    var OPEN_TABS_KEY = 'moling_latex.opentabs.v1'
    var OPEN_TABS_MAX = 60      // 最多记多少个项目
    var OPEN_TABS_PER_PROJECT = 24   // 单个项目最多恢复多少个标签
    // 恢复途中为 true：逐个 openTab 会各自触发 rememberOpenTabs，
    // 那时清单还没开完，写回去等于把记录截断。
    var restoringTabs = false

    /** 项目根目录 → 存储键（写法/大小写/尾斜杠不同也认作同一个项目）。 */
    function openTabsRootKey(root) {
      return String(root || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    function readOpenTabsStore() {
      try {
        var raw = window.localStorage.getItem(OPEN_TABS_KEY)
        var map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' ? map : {}
      } catch (error) { return {} }
    }

    function writeOpenTabsStore(map) {
      try { window.localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(map)) } catch (error) { /* 隐私模式忽略 */ }
    }

    /**
     * 标签条溢出判定（用户 2026-12-07 去掉横向滚动条后新增）：
     * 传可视区矩形与每个标签的矩形，返回**没能完整显示**的标签 id（保持原顺序）。
     * 纯函数、不碰 DOM，方便单测；clipRect 是标签条的 getBoundingClientRect()。
     * 左右各留 3.5px 容差：标签贴边但实际切了一两个像素也算放不下。
     */
    function tabsOutsideViewport(clipRect, items) {
      var out = []
      if (!clipRect || !Array.isArray(items)) return out
      var left = Number(clipRect.left) || 0
      var right = Number(clipRect.right) || 0
      for (var i = 0; i < items.length; i++) {
        var item = items[i] || {}
        var rect = item.rect || {}
        if (!item.id || !rect.width) continue
        if (rect.left < left + 3.5 || rect.right > right - 3.5) out.push(String(item.id))
      }
      return out
    }

    /** 现在开着的文本标签（去掉 PDF；顺序就是标签条顺序）。 */
    function openTabRels() {
      var rels = []
      for (var i = 0; i < state.tabs.length; i++) {
        var rel = String(state.tabs[i].rel || '')
        if (rel) rels.push(rel)
      }
      return rels
    }

    /**
     * 记下「这个项目现在开着哪些文档、哪个是当前的」。
     * 传 root 覆盖目标（换项目时 state.root 已经是新的了，得记旧的）；
     * 空项目（一个标签都没有）就把这条记录删掉 —— 下次进项目不该凭空恢复。
     */
    function rememberOpenTabs(root, options) {
      if (restoringTabs) return   // 恢复途中别把「还没开完的清单」写回去
      var settings = options || {}
      var target = String(root || state.root || '')
      if (!target) return
      var key = openTabsRootKey(target)
      var map = readOpenTabsStore()
      var rels = Array.isArray(settings.rels) ? settings.rels.slice(0, OPEN_TABS_PER_PROJECT) : openTabRels()
      var active = typeof settings.activeRel === 'string'
        ? settings.activeRel
        : (function () {
            for (var i = 0; i < state.tabs.length; i++) {
              if (state.tabs[i].id === state.activeId) return String(state.tabs[i].rel || '')
            }
            return ''
          })()
      if (!rels.length) {
        if (map[key]) { delete map[key]; writeOpenTabsStore(map) }
        return
      }
      map[key] = { rels: rels, active: rels.indexOf(active) >= 0 ? active : rels[0], at: Date.now() }
      var keys = Object.keys(map)
      if (keys.length > OPEN_TABS_MAX) {
        keys.sort(function (a, b) { return ((map[b] && map[b].at) || 0) - ((map[a] && map[a].at) || 0) })
        for (var i = 0; i < keys.length; i++) {
          if (i >= OPEN_TABS_MAX) delete map[keys[i]]
        }
      }
      writeOpenTabsStore(map)
    }

    /** 这个项目上次开着哪些文档（坏记录 / 没记录 → 空数组）。 */
    function recallOpenTabs(root) {
      if (!root) return []
      var entry = readOpenTabsStore()[openTabsRootKey(root)]
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.rels)) return []
      return entry.rels.filter(function (rel) { return typeof rel === 'string' && rel.length > 0 })
        .slice(0, OPEN_TABS_PER_PROJECT)
    }

    /** 这个项目上次停在哪个标签上（没记录返回空串）。 */
    function recallActiveTab(root) {
      if (!root) return ''
      var entry = readOpenTabsStore()[openTabsRootKey(root)]
      if (!entry || typeof entry !== 'object') return ''
      return typeof entry.active === 'string' ? entry.active : ''
    }

    /** 这条记录还能不能用：文件树里还有这个文件（已删除 / 被移动的不恢复）。
        files 里只有文件、不含目录（目录在 tree 里），所以空文件（size 0）也是合法的。 */
    function openTabStillExists(rel, files) {
      var wanted = normalizePath(rel)
      if (!wanted) return false
      var list = Array.isArray(files) ? files : []
      for (var i = 0; i < list.length; i++) {
        var file = list[i]
        if (!file || typeof file.rel !== 'string') continue
        if (normalizePath(file.rel) === wanted) return true
      }
      return false
    }

    /** 要恢复的文档清单（剔除本机上已经不存在 / 已经被删掉的）。 */
    function restorableOpenTabs(root, files) {
      var rels = recallOpenTabs(root)
      var out = []
      for (var i = 0; i < rels.length; i++) {
        if (out.indexOf(rels[i]) >= 0) continue
        if (openTabStillExists(rels[i], files)) out.push(rels[i])
      }
      return out
    }

    /** 恢复完把 activeId 摆到「上次那个标签」上（非当前标签 id 一律不动）。 */
    function focusRestoredTab(root, rel) {
      if (!root || !rel) return
      var tab = findTab(root, rel)
      if (!tab) return
      if (state.activeId === tab.id) return
      patch({ activeId: tab.id })
    }

    /**
     * 进项目时把上次开着的文档全部开回来（用户 2026-12-07）。
     * 逐条 openTab：不在文件树里的跳过、打开失败的跳过（openTab 自己会撤标签），
     * 全部跑完再把当前标签摆回上次那个。任何一步失败都不影响进项目主链路。
     */
    function restoreOpenTabs(root) {
      var target = String(root || '')
      if (!target) return Promise.resolve([])
      var rels = restorableOpenTabs(target, state.files)
      if (!rels.length) return Promise.resolve([])
      var active = recallActiveTab(target)
      var chain = Promise.resolve()
      rels.forEach(function (rel) {
        chain = chain.then(function () {
          if (state.root !== target) return undefined   // 途中又切了目录，剩下的别开
          return openTab(target, rel).catch(function () { return undefined })
        })
      })
      return chain.then(function () {
        if (state.root !== target) return []
        var opened = []
        for (var i = 0; i < rels.length; i++) if (findTab(target, rels[i])) opened.push(rels[i])
        focusRestoredTab(target, opened.indexOf(active) >= 0 ? active : opened[0])
        return opened
      })
    }

    /**
     * 把 `.cm-line` 元素翻译成行号（标绿用）。
     * 主路：元素中心点 → `posAtCoords` → 行号（最准，不依赖 DOM 顺序）。
     * 兜底：按 DOM 顺序推 —— 虚拟化下第 i 个 `.cm-line` 就是「视口首行 + i」。
     * （早先用 `view.posAtDOM` 当主路，在某些内核/布局状态下拿不到有效位置 → 一行都没涂上。）
     */
    function lineReaderFor(view) {
      var firstVisible = 0
      try { firstVisible = view.state.doc.lineAt(view.viewport.from).number } catch (error) { firstVisible = 0 }
      return function (node) {
        try {
          var rect = node.getBoundingClientRect()
          var pos = view.posAtCoords({ x: rect.left + 2, y: rect.top + rect.height / 2 })
          if (pos != null) return view.state.doc.lineAt(pos).number
        } catch (error) { /* 走兜底 */ }
        if (firstVisible > 0) {
          try {
            var nodes = view.contentDOM.querySelectorAll('.cm-line')
            for (var i = 0; i < nodes.length; i++) {
              if (nodes[i] === node) return firstVisible + i
            }
          } catch (error2) { /* 忽略 */ }
        }
        return -1
      }
    }

    /** 进工作台：选中某个根目录、拉文件树（抽屉不自动开，用户要时点「文件树」）。 */
    function enterRoot(root, options) {
      if (!root) return Promise.resolve()
      var settings = options || {}
      // 进项目期间暂停轮询：同步若拿旧快照比对，会把刚打开的主 tex 当成"外部删除"。
      enteringRoot = true
      // 换了项目文件夹（顶栏下拉 / 启动页最近 / 打开文件夹… 都走这里）：
      // 先把上一个项目打开的 tex 标签与 PDF/日志同步关掉，再挂新项目，
      // 免得新项目的树一加载完，编辑区还顶着旧项目、右栏还放着旧 PDF。
      if (normalizePath(root) !== normalizePath(state.root)) closeProjectFiles()
      // 抽屉默认不展开（用户 2026-11-14 要求：进项目别一上来就顶出文件树，要看再点「文件树」）
      patch({ root: root, view: 'workbench', treeOpen: settings.treeOpen === true, error: '' })
      var finish = function () { enteringRoot = false }
      // 同步抛错（数据通道起不来）也必须把闸门放下：否则 enteringRoot 永远 true，
      // 外部改动轮询从此静默失效（踩过：离线/通道异常时整块"自动同步不工作了"）。
      var chain
      try {
        chain = loadWorkspaces(root).then(function () { return loadTree(root) }).then(function () {
          // 文献 key 顺手拉一次（\cite 补全用）；失败静默，不挡进项目
          loadBibEntries(root)
          return undefined
        }).then(function () {
          // 先恢复「上次这个项目开着的那批文档」（用户 2026-12-07）。
          // 有条目就整批开回来（当前标签也摆回上次那个），没有才退回下面「挑主 tex」。
          if (settings.autoOpen === false) return undefined
          if (state.root !== root) return undefined
          restoringTabs = true
          return restoreOpenTabs(root).then(function (opened) {
            restoringTabs = false
            if (opened.length) {
              // 记录里的清单可能因为「文件被删」缩水了：按实际开出来的重写一遍
              rememberOpenTabs(root, { rels: opened })
              return true
            }
            return false
          }, function () { restoringTabs = false; return false })
        }).then(function (restored) {
          if (restored) return undefined
          // 自动打开主 tex：进了项目文件夹就把「你上次看的那个」顶到编辑区
          //（没有最近记录才退回 main.tex / 唯一 / 根目录唯一 / 体积最大）；
          // 明确带 autoOpen:false 的调用（打开某个具体文件 / 新建文档）除外。
          if (settings.autoOpen === false) return undefined
          if (state.root !== root) return undefined   // 途中又切了目录，别乱开
          var rel = pickMainTex(state.files, { root: root, recents: state.recents })
          if (!rel) {
            // 只有"一个 .tex 都没有"才会走到这里了（其余情况 pickMainTex 会给个最像主文件的）
            patch({ notice: '这个项目里没有 .tex，需要自己从「文件树」里选文件', noticeOk: true })
            return undefined
          }
          return openTab(root, rel).then(function () {
            // openTab 会顺手关抽屉；只有调用方明确要开（treeOpen:true）才开回来
            if (settings.treeOpen === true) patch({ treeOpen: true })
            // 打开失败（文件被占用等）openTab 会自己撤掉标签 → 补一次，别让自动打开"时灵时不灵"
            if (!findTab(root, rel)) return openTab(root, rel)
            return undefined
          })
        }).then(function () {
          // 顺手把上次看的那份 PDF 开回来（用户 2026-11-30：从起始页进来右栏就该有 PDF）。
          // 只在文件树里确实有这份 PDF 时才开；失败静默，不影响进项目主链路。
          if (settings.autoOpen === false) return undefined
          if (state.root !== root) return undefined
          try {
            return reopenPdfForRoot(root).catch(function () { return undefined })
          } catch (error) { return undefined }
        })
      } catch (failure) {
        finish()
        return Promise.reject(failure)
      }
      return chain.then(finish, function (failure) { finish(); throw failure })
    }

    /** 打开一个项目文件夹（原生目录选择）。 */
    function openDirectory() {
      var ctx = state.ctx
      var uiWorkspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
      if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== 'function') {
        patch({ error: '当前组合没有目录选择服务（缺少 @deepseek-ai/dsh-host-directory-picker）' })
        return
      }
      uiWorkspace.pickDirectory().then(function (picked) {
        if (!picked) return null
        return api('open-root', { root: picked }).then(function (data) { return data.root || picked })
      }).then(function (root) {
        if (!root) return undefined
        patch({ recents: pushRecent({ kind: 'dir', value: root, title: basename(root) }) })
        persist()
        return enterRoot(root)
      }).catch(function (failure) {
        patch({ error: describe(failure) })
      })
    }

    /** 启动页/顶栏里点一个项目文件夹（可能是最近项目，也可能是下拉里的工作区）。 */
    function openRootFolder(root) {
      patch({ error: '' })
      return api('open-root', { root: root })
        .catch(function () { return null })   // 已注册工作区无需登记
        .then(function () {
          patch({ recents: pushRecent({ kind: 'dir', value: root, title: basename(root) }) })
          persist()
          return enterRoot(root)
        })
        .catch(function (failure) { patch({ error: describe(failure) }) })
    }

    /** 启动页里点一个「最近的文件」：用绝对路径打开，登记其所在目录后进工作台。 */
    function openRecentFile(entry) {
      var target = recentAbsolute(entry)
      if (!target) { patch({ error: '这条记录缺少路径，请用「打开文件夹…」重新打开' }); return Promise.resolve() }
      patch({ busy: 'open', error: '' })
      return api('open-file', { path: target })
        .then(function (data) {
          patch({
            busy: '',
            recents: pushRecent({
              kind: 'file',
              value: data.file.rel,
              root: data.root,
              abs: absolutePath(data.root, data.file.rel),
              title: data.file.name
            })
          })
          persist()
          return enterRoot(data.root, { treeOpen: false, autoOpen: false }).then(function () {
            return openTab(data.root, data.file.rel)
          })
        })
        .catch(function (failure) { patch({ busy: '', error: describe(failure) }) })
    }

    /**
     * 在（最近的）工作区里新建一个 ctexart 骨架文档并打开。
     * @param {string} [targetRoot] 指定目录（模板库弹窗里选的存放位置）；
     *   注意这里直接当 onClick 用时第一个参数是事件对象，所以要判字符串。
     */
    function newDocument(targetRoot) {
      var root = typeof targetRoot === 'string' && targetRoot ? targetRoot : state.root
      if (!root) {
        var recentDir = (state.recents || []).filter(function (entry) { return entry.kind === 'dir' })[0]
        root = recentDir ? recentDir.value : ''
      }
      if (!root) {
        patch({ error: '先「打开文件夹…」选一个目录，再新建文档' })
        return Promise.resolve()
      }
      var body = [
        '\\documentclass[UTF8]{ctexart}',
        '\\usepackage{amsmath,amssymb,graphicx}',
        '',
        '\\title{未命名文档}',
        '\\author{}',
        '\\date{\\today}',
        '',
        '\\begin{document}',
        '\\maketitle',
        '',
        '\\section{引言}',
        '正文。',
        '',
        '\\end{document}',
        ''
      ].join('\n')

      patch({ busy: 'new', error: '' })
      return api('tree', { root: root }).then(function (data) {
        var used = {}
        ;(data.files || []).forEach(function (file) { used[file.rel] = true })
        var name = 'untitled.tex'
        var index = 2
        while (used[name]) { name = 'untitled-' + index + '.tex'; index += 1 }
        return api('write-file', { root: root, path: name, content: body }).then(function () {
          patch({
            busy: '',
            recents: pushRecent({ kind: 'file', value: name, root: root, abs: absolutePath(root, name), title: name })
          })
          persist()
          return enterRoot(root, { treeOpen: false, autoOpen: false }).then(function () { return openTab(root, name) })
        })
      }).catch(function (failure) {
        patch({ busy: '', error: describe(failure) })
      })
    }

    /**
     * 模板筛选（纯函数）：分类精确匹配 + 搜索词在 名称/描述/分类/引擎 里模糊包含。
     * 和桌面版 filterTemplates / searchTemplates 的口径一致，但合并成一个函数 —— 启动页要两个条件同时生效。
     */
    function filterTemplates(list, query, category) {
      var needle = String(query || '').trim().toLowerCase()
      return (list || []).filter(function (item) {
        if (category && item.category !== category) return false
        if (!needle) return true
        var hay = (item.name + ' ' + item.description + ' ' + item.category + ' ' + item.engine).toLowerCase()
        return hay.indexOf(needle) > -1
      })
    }

    /**
     * 用模板新建项目：把模板（主 tex + cls/sty/图片）落地到 root，然后进工作台打开主文件。
     * 目标里已有 main.tex 时宿主会自动换到 `<root>/<模板id>[-n]/`，不覆盖已有项目。
     * @param {object} template 模板元数据（id/name/engine…）；`{ blank: true }` 表示空白 ctexart 骨架
     * @param {string} [targetRoot] 落地目录（弹窗里用户选的）；缺省回退到当前项目 / 最近目录
     */
    function newFromTemplate(template, targetRoot) {
      if (!template) return Promise.resolve()
      var blank = template.blank === true || !template.id
      var root = targetRoot || state.root
      if (!root) {
        var recentDir = (state.recents || []).filter(function (entry) { return entry.kind === 'dir' })[0]
        root = recentDir ? recentDir.value : ''
      }
      if (!root) {
        patch({ error: '先选一个存放位置（「选择文件夹…」），再把模板落地进去' })
        return Promise.resolve()
      }
      // 空白骨架复用 newDocument 那套（在本目录里建不重名的 untitled[-n].tex）
      if (blank) return newDocument(root)
      patch({ busy: 'template', templateBusy: template.id, error: '' })
      return api('use-template', { root: root, template: template.id }).then(function (data) {
        var target = data.root || root
        var main = data.main || 'main.tex'
        patch({
          busy: '',
          templateBusy: '',
          // 引擎跟着模板走（xelatex / pdflatex），省得用户手点一次
          engine: template.engine || state.engine,
          recents: pushRecent({
            kind: 'file', value: main, root: target, abs: absolutePath(target, main), title: template.name || main
          })
        })
        persist()
        return enterRoot(target, { treeOpen: false, autoOpen: false }).then(function () { return openTab(target, main) })
      }).catch(function (failure) {
        patch({ busy: '', templateBusy: '', error: describe(failure) })
      })
    }

    /** 打开/关闭模板库弹窗（启动页只留入口，模板不罗列在启动页）。 */
    function openTemplates() {
      patch({ templatesOpen: true, templateStep: 'list', templatePick: null, error: '' })
      if (!(state.templates || []).length) loadTemplates()
    }

    function closeTemplates() {
      patch({ templatesOpen: false, templateStep: 'list', templatePick: null, templateTarget: '' })
    }

    /** 弹窗第一步点一张卡 → 进第二步「新建文件」，让用户选存放位置。 */
    function pickTemplate(template) {
      if (state.templateBusy) return
      patch({ templateStep: 'target', templatePick: template, templateTarget: state.root || '' })
    }

    /** 第二步「选择文件夹…」：走 DSH 的原生目录选择器（同「打开文件夹」）。 */
    function pickTemplateTarget() {
      var ctx = state.ctx
      var uiWorkspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
      if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== 'function') {
        patch({ error: '当前组合没有目录选择服务（缺少 @deepseek-ai/dsh-host-directory-picker）' })
        return Promise.resolve()
      }
      return uiWorkspace.pickDirectory().then(function (picked) {
        if (!picked) return undefined
        // 先把目录登记进白名单（acceptRoot 只认已登记目录），再让用户点「创建」
        return api('open-root', { root: picked })
          .catch(function () { return null })
          .then(function () { patch({ templateTarget: picked, error: '' }) })
      }).catch(function (failure) {
        patch({ error: describe(failure) })
      })
    }

    /** 第二步「创建」：落地到用户选的目录，成功就关弹窗进工作台。 */
    function createFromTemplate() {
      var template = state.templatePick
      if (!template) return Promise.resolve()
      var target = String(state.templateTarget || '').trim()
      if (!target) {
        patch({ error: '先「选择文件夹…」挑一个存放位置' })
        return Promise.resolve()
      }
      patch({ error: '' })
      return Promise.resolve(newFromTemplate(template, target)).then(function () {
        if (!state.error) closeTemplates()
      })
    }

    /** 「打开文件…」：进工作台并展开当前工作区的文件树。 */
    function openTreeOfRoot() {
      if (!state.root) {
        var recentDir = (state.recents || []).filter(function (entry) { return entry.kind === 'dir' })[0]
        if (recentDir) { openRootFolder(recentDir.value); return }
        patch({ error: '先「打开文件夹…」选一个目录' })
        return
      }
      patch({ view: 'workbench', treeOpen: true, error: '' })
      if (!state.tree) loadTree(state.root)
    }

    /** 首次装载：拉状态与工作区列表，落在启动页（不自动打开任何文件夹）。 */
    function boot(ctx) {
      if (state.booted) return
      state.booted = true
      state.ctx = ctx

      // 恢复本地设置这段单独兜住：localStorage 里有脏数据也不该把面板搞成空白
      try {
        var saved = restored()
        if (saved) {
          patch({
            // 必须收敛：localStorage 里可能是历史版本留下的野 mode，
            // 那种值发给宿主会被静默当成 full（有图）—— 见 normalizeCompileMode 的注释
            mode: normalizeCompileMode(saved.mode),
            engine: saved.engine || state.engine,
            pane: saved.pane || state.pane,
            filter: saved.filter || '',
            expanded: saved.expanded || {},
            split: clamp(Number(saved.split) || state.split, 0.2, 0.8),
          layoutMode: (saved.layoutMode === 'editor' || saved.layoutMode === 'pdf') ? saved.layoutMode : 'split',
          gitW: clamp(Number(saved.gitW) || 0, 0, 2000),
          gitLogH: clamp(Number(saved.gitLogH) || 0, 0, 2000),
            // 只恢复用户手动拖过的像素宽；0 = 自适应（旧版存的是比例，忽略即可）
            treeW: Number.isFinite(Number(saved.treeW)) && Number(saved.treeW) > 0
              ? clamp(Number(saved.treeW), 150, 1200)
              : 0,
            wrap: saved.wrap !== false,
            autoCompile: saved.autoCompile === true,
            saveMode: saved.saveMode === 'auto' ? 'auto' : 'manual',
            pdfZoom: (function () {
              var zoom = Number(saved.pdfZoom)
              return Number.isFinite(zoom) ? clamp(zoom, 0.5, 3) : 1
            })(),
            // 反色预览也是这台机器的偏好（晚上看论文），存 localStorage
            pdfInvert: saved.pdfInvert === true,
            // 原生渲染开关同理，是这台机器的偏好
            pdfNative: saved.pdfNative === true,
            // 公式实时预览开关：默认关（autofocus 时弹卡片会挡视线）
            mathPreviewOpen: saved.mathPreviewOpen === true,
            // 投屏清晰度是这台机器的偏好（换投影仪要换档），存 localStorage
            presentDpi: normalizePresentDpi(saved.presentDpi),
            recents: Array.isArray(saved.recents) ? saved.recents : []
          })
        }
      } catch (failure) {
        try { console.error('[moling_latex] 恢复本地设置失败', failure) } catch (error) { /* 忽略 */ }
      }
      patch({ view: 'welcome' })

      startWatch()   // 外部改动轮询：大模型改了 tex → 编辑区 2 秒内自动刷新
      loadStatus().catch(function (failure) { patch({ error: describe(failure), online: 'error' }) })
      loadWorkspaces().catch(function (failure) { patch({ error: describe(failure), online: 'error' }) })
      loadTemplates()
    }

    /* ------------------------------------------------------------------ *
     * 样式：全部走 DSH 主题 token（亮/暗自动跟随）
     * ------------------------------------------------------------------ */

    var C = {
      text: 'var(--dsw-alias-label-primary, #e6e6e6)',
      sub: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      line: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.28))',
      lineStrong: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.45))',
      layer1: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.10))',
      layer2: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.16))',
      overlay: 'var(--dsw-alias-bg-overlay, #2a2a2a)',
      accent: 'var(--dsw-alias-brand-primary, #4d8bf8)',
      ok: 'var(--dsw-alias-state-success-primary, #4f9d69)',
      warn: 'var(--dsw-alias-state-warn-primary, #d99a2b)',
      err: 'var(--dsw-alias-state-error-primary, #e06c5a)',
      idle: 'var(--dsw-alias-state-idle-primary, #8a8a8a)',
      /* 语法高亮调色板：**直接搬自桌面版墨灵TeX**（src/components/Editor.vue 的
         highlightStyle，One Dark 系）。用户明确要求「直接从墨灵tex.exe 搬运套用，
         别自己瞎编辑」，所以这里不再自编「命令蓝/环境金/键青绿/数学浅蓝」。
         为什么写死 hex：color-mix / 主题 token 混色在内联 style 里可能整条被丢弃
         （踩过，表现为"高亮没了"），编辑器深色底本来就该用固定配色。 */
      hlKeyword: '#c678dd',   // 命令、\begin{}/\end{}（含环境名）
      hlString: '#98c379',    // 数学区间
      hlNumber: '#d19a66',    // 数字
      hlProp: '#e06c75',      // 可选参数 [htbp]
      hlEscape: '#56b6c2',    // 转义 \\ \{ \%
      hlFunc: '#61afef'
    }
    /** 编译方式：下拉里用短标签（只有 1/4 宽度），title 里用全称。 */
    var COMPILE_MODES = [
      ['full', '完整编译', '完整'],
      ['once', '单趟编译', '单趟'],
      ['quick', '无图编译', '无图'],
      ['clean', '从头编译', '从头']
    ]

    var MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace'

    var S = {
      root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, color: C.text, fontSize: 12.5 },
      bar: { display: 'flex', alignItems: 'center', gap: 5, padding: '6px 8px', borderBottom: '1px solid ' + C.line, flexShrink: 0 },
      spacer: { flex: 1 },
      btn: { border: '1px solid ' + C.line, background: 'transparent', color: C.text, borderRadius: 6, padding: '2px 8px', fontSize: 11.5, cursor: 'pointer', lineHeight: '18px', boxSizing: 'border-box', height: 24 },
      btnOn: { borderColor: C.accent, color: C.accent },
      // 主按钮不实心填色：主题 accent 在深色主题下可能是浅色，
      // 「浅底 + 白字」会看不清。改用中性底 + accent 边框 + 主题文字色。
      btnPrimary: { border: '1px solid ' + C.accent, background: C.layer2, color: C.text, borderRadius: 6, padding: '2px 10px', fontSize: 11.5, cursor: 'pointer', lineHeight: '18px', fontWeight: 500 },
      dimmed: { opacity: 0.45, cursor: 'default' },
      // 顶栏按钮组：同一底色圆角矩形里放一组按钮（文件树+文件大纲 / 换行+保存+新建）。
      // btnGroup 只管几何（高 24、圆角、内边距），颜色由下面两个变体给：
      // 每组颜色都分两层，全部走行内样式（不依赖 <style>/class，少一个不生效的环节）：
      //   1) backgroundColor：rgba 兜底 —— 任何引擎都认，保证"一定有颜色"；
      //   2) backgroundImage：同色线性渐变，用 color-mix 把主题 token 淡染上去
      //      —— 认识 color-mix 的浏览器才覆盖增强，不认识 / token 取不到就整条
      //      声明作废，留在第 1 层的底色上。
      // 顶栏统一高度：所有圆角矩形外高 24px，boxSizing:border-box + height:24；
      // 圆角统一 6px（btn/select/splitWrap/组/胶囊 都是 6，分体按钮内角 5 = 6 − 边框 1）。
      btnGroup: {
        display: 'inline-flex', alignItems: 'center', gap: 2, padding: 2,
        borderRadius: 6, flexShrink: 0,
        boxSizing: 'border-box', height: 24
      },
      // 文件树｜文件大纲：蓝色（token = brand-primary）
      btnGroupBlue: {
        backgroundColor: 'rgba(77,139,248,0.15)',
        backgroundImage: 'linear-gradient(color-mix(in srgb, ' + C.accent + ' 22%, transparent), color-mix(in srgb, ' + C.accent + ' 22%, transparent))',
        border: '1px solid rgba(77,139,248,0.65)'
      },
      // 换行｜保存｜新建：橙黄色（token = state-warn-primary）
      btnGroupAmber: {
        backgroundColor: 'rgba(240,160,60,0.15)',
        backgroundImage: 'linear-gradient(color-mix(in srgb, ' + C.warn + ' 22%, transparent), color-mix(in srgb, ' + C.warn + ' 22%, transparent))',
        border: '1px solid rgba(240,160,60,0.65)'
      },
      // PDF 悬浮工具栏（用户 2026-11-19：从右栏顶栏搬出来，对齐 tex 的搜索浮层位置）。
      // 跟 S.fabBar 同一套毛玻璃 + 同一条线（top 5 / right 14），
      // 右边这条比左边 fabBar 宽，所以 zIndex 也要压过 PDF 页图。
      pdfTools: {
        // top = 标签条高 28 + 5：右栏顶部现在是 PDF 标签条（正常流），工具栏必须落在它下面，
        // 否则会压在标签上；而 tex 编辑区里的 S.fabBar 同样是「标签条下方 5px」，
        // 两边这样才在同一水平线上（用户 2026-11-19 反馈重叠 + 高度不齐）。
        position: 'absolute', top: 33, right: 14, zIndex: 26,
        // 窄窗时这一排**不许换行**（换行会溢出悬浮块的圆角外，很难看），
        // 内容真放不下就自己横向滚（按钮已全部改成图标，正常宽度下不会走到这一步）。
        maxWidth: 'calc(100% - 28px)',
        display: 'inline-flex', alignItems: 'center', gap: 2, flexWrap: 'nowrap',
        overflowX: 'auto', overflowY: 'hidden',
        // 横向滚动条会吃掉 ~15px 高度，看着就像换行了 → 藏起来（WORKBENCH_CSS 里也有 ::-webkit-scrollbar 规则）
        scrollbarWidth: 'none',
        padding: 2, borderRadius: 9, boxSizing: 'border-box',
        background: 'color-mix(in srgb, ' + C.layer2 + ' 78%, transparent)',
        border: '1px solid ' + C.line,
        boxShadow: '0 4px 14px rgba(0,0,0,0.28)',
        backdropFilter: 'blur(10px) saturate(150%)',
        WebkitBackdropFilter: 'blur(10px) saturate(150%)'
      },
      // PDF 工具栏里的图标按钮：24×24，只放 svg，文字全走 title 提示
      pdfToolBtn: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 24, height: 24, padding: 0, flex: '0 0 auto',
        borderRadius: 6, boxSizing: 'border-box',
        border: '1px solid transparent', background: 'transparent',
        color: C.text, cursor: 'pointer', outline: 'none'
      },
      pdfToolBtnOn: { border: '1px solid ' + C.accent, color: C.accent },
      pdfToolBtnOff: { opacity: 0.4, cursor: 'default' },
      // PDF 目录浮层：贴 PDF 区右上角，压在悬浮工具栏下面（top = 33 + 工具栏高 ~32）
      pdfOutlinePanel: {
        position: 'absolute', top: 72, right: 14, zIndex: 25,
        width: 280, maxHeight: '62%', display: 'flex', flexDirection: 'column',
        boxSizing: 'border-box', borderRadius: 9, overflow: 'hidden',
        background: 'color-mix(in srgb, ' + C.layer2 + ' 62%, transparent)',
        border: '1px solid ' + C.line,
        boxShadow: '0 8px 24px rgba(0,0,0,0.36)',
        backdropFilter: 'blur(10px) saturate(150%)',
        WebkitBackdropFilter: 'blur(10px) saturate(150%)'
      },
      pdfOutlineHead: {
        flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 6,
        padding: '4px 8px', borderBottom: '1px solid ' + C.line,
        fontSize: 11.5, color: C.text
      },
      pdfOutlineList: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '2px 0 4px' },
      pdfOutlineTools: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 4 },
      pdfOutlineTool: {
        height: 18, padding: '0 6px', fontSize: 10.5, lineHeight: '16px',
        boxSizing: 'border-box', borderRadius: 5, cursor: 'pointer', outline: 'none',
        border: '1px solid ' + C.line, background: 'transparent', color: C.sub
      },
      pdfOutlineItem: {
        display: 'flex', alignItems: 'center', gap: 6,
        padding: '3px 8px', fontSize: 11.5, color: C.text, cursor: 'pointer',
        whiteSpace: 'nowrap', overflow: 'hidden'
      },
      // 折叠三角：宽固定 12，没有下级时占位不显示（标题才不会参差）
      pdfOutlineToggle: {
        flex: '0 0 auto', width: 12, textAlign: 'center', fontSize: 9,
        lineHeight: '12px', color: C.sub, cursor: 'pointer', userSelect: 'none'
      },
      // 标题要自己吃掉剩余宽度再省略号（父层不能再写 textOverflow，否则页码会被挤没）
      pdfOutlineTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
      pdfOutlinePage: {
        flex: '0 0 auto', minWidth: 22, textAlign: 'right',
        color: C.sub, fontSize: 10.5, fontVariantNumeric: 'tabular-nums'
      },
      // 投屏：单独一个区（用户 2026-11-19：放在「自编」旁边，但不放进橙底那组）。
      // 用中性底 + 主题描边，跟蓝组（文件树/大纲）、橙组（换行/保存/新建/自编）都不撞色。
      btnGroupPlain: {
        backgroundColor: 'rgba(128,128,128,0.12)',
        backgroundImage: 'linear-gradient(color-mix(in srgb, ' + C.text + ' 10%, transparent), color-mix(in srgb, ' + C.text + ' 10%, transparent))',
        border: '1px solid ' + C.line
      },
      // 组内按钮：外高 24 - 组内边距 4 - 组边框 2 = 18
      // outline:none —— 否则点过的开关按钮会一直留着浏览器的焦点框（看着像"开着"的白圆角框）；
      // 键盘可达性由 :focus-visible 的外描边另行兜（见 toggleBtnStyle 的说明）
      btnFlat: {
        border: '1px solid transparent', background: 'transparent', color: C.text,
        borderRadius: 6, padding: '0 8px', fontSize: 11.5, cursor: 'pointer', lineHeight: '16px',
        boxSizing: 'border-box', height: 18, outline: 'none', WebkitTapHighlightColor: 'transparent'
      },
      // 组内图标按钮（用户 2026-11-19：顶栏文字按钮能换的都换图标）：
      // 18×18（与组内文字按钮同高）、不带左右 padding、图标居中
      btnIcon: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        border: '1px solid transparent', background: 'transparent', color: C.text,
        borderRadius: 6, padding: 0, width: 20, height: 18, cursor: 'pointer',
        boxSizing: 'border-box', outline: 'none', WebkitTapHighlightColor: 'transparent'
      },
      // 组内两个按钮之间的竖分隔线（文件树 | 文件大纲、换行 | 保存 | 新建）
      btnSep: { width: 1, height: 14, background: C.line, flexShrink: 0, opacity: 0.9 },
      // 编译分体按钮：左 3/4「编译」（点击即编译），右 1/4 小三角（点开选方式）。
      // 容器 position:relative 让下拉菜单贴在它下面，宽度跟按钮一致。
      splitWrap: {
        position: 'relative', display: 'inline-flex', alignItems: 'stretch',
        // 宽度贴着四字标签走：左 3/4 装「完整编译」等四字（nowrap 不许换行），
        // 右 1/4 放小三角。86px 时左区 ≈ 64px，四字 + 余量正好一行。
        width: 86, height: 24, border: '1px solid ' + C.accent, boxSizing: 'border-box',
        borderRadius: 6, overflow: 'visible', background: C.layer2
      },
      splitMain: {
        width: '75%', border: 0, borderRadius: '5px 0 0 5px', background: 'transparent',
        color: C.text, fontSize: 11.5, cursor: 'pointer', fontWeight: 500,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'clip'
      },
      splitCaret: {
        width: '25%', border: 0, borderLeft: '1px solid ' + C.line, borderRadius: '0 5px 5px 0',
        background: 'transparent', color: C.text, fontSize: 10, cursor: 'pointer', lineHeight: '18px',
        whiteSpace: 'nowrap'
      },
      splitCaretOn: { background: C.layer1 },
      // 「保存」分体按钮（在橙色按钮组里，所以比编译那个矮：外高 18）。
      // 整块自己带一圈边框：左「手动保存」+ 右「▾」共用一个框，三角不会看着飘在框外。
      saveSplitWrap: {
        position: 'relative', display: 'inline-flex', alignItems: 'stretch',
        height: 18, borderRadius: 6, border: '1px solid ' + C.line, boxSizing: 'border-box',
        overflow: 'visible'
      },
      saveCaret: {
        border: 0, borderLeft: '1px solid ' + C.line, background: 'transparent', color: C.text,
        fontSize: 10, cursor: 'pointer', padding: '0 4px', lineHeight: '15px', borderRadius: '0 5px 5px 0',
        whiteSpace: 'nowrap'
      },
      // 下拉与按钮**等宽**（left/right 都为 0，别再给 minWidth —— 否则会比按钮宽，边缘对不齐）
      saveMenu: {
        position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, padding: '3px 0',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 8, zIndex: 50,
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', fontSize: 11.5
      },
      // 下拉与按钮等宽、左右边对齐（left/right 都为 0）
      splitMenu: {
        position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 3, padding: '3px 0',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 8, zIndex: 50,
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', fontSize: 11.5
      },
      splitMenuItem: { padding: '5px 8px', cursor: 'pointer', color: C.text, whiteSpace: 'nowrap' },
      splitMenuItemOn: { color: C.accent },
      // 编辑器右键菜单
      // 编辑器右键菜单
      menu: {        position: 'fixed', zIndex: 60, minWidth: 200, padding: '4px 0',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 8,
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', fontSize: 12
      },
      menuItem: { padding: '5px 12px', cursor: 'pointer', color: C.text, whiteSpace: 'nowrap' },
      menuSep: { height: 1, margin: '4px 0', background: C.line },
      // 文件树右键菜单：顶部一行显示目标（灰色不可点），危险项染红，失效项半透明
      menuHead: { color: C.sub, fontSize: 10.5, cursor: 'default', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' },
      menuItemOff: { opacity: 0.38, cursor: 'default' },
      menuItemDanger: { color: C.err },
      // 自绘的输入框 / 确认框（Electron 里没有 window.prompt / window.confirm）
      modalMask: {
        position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(0,0,0,0.35)',
        display: 'flex', alignItems: 'center', justifyContent: 'center'
      },
      promptBox: {
        minWidth: 320, maxWidth: '80%', padding: 14, borderRadius: 10,
        background: C.layer2, border: '1px solid ' + C.line,
        boxShadow: '0 10px 30px rgba(0,0,0,0.45)', display: 'flex', flexDirection: 'column', gap: 8
      },
      promptTitle: { fontSize: 12, fontWeight: 600, color: C.text },
      promptHint: { fontSize: 11, color: C.sub, lineHeight: '16px' },
      promptInput: {
        border: '1px solid ' + C.line, background: 'transparent', color: C.text,
        borderRadius: 6, padding: '4px 8px', fontSize: 12, outline: 'none', width: '100%', boxSizing: 'border-box'
      },
      promptRow: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 },
      promptBtn: {
        border: '1px solid ' + C.line, background: 'transparent', color: C.text,
        borderRadius: 6, padding: '3px 12px', fontSize: 11.5, cursor: 'pointer'
      },
      promptBtnPrimary: { borderColor: C.accent, color: C.accent },
      promptBtnDanger: { borderColor: C.err, color: C.err },
      // 顶栏的「连接状态」小胶囊（外高同样 24px、圆角同样 6px，与其它圆角矩形对齐）
      linkPill: {
        display: 'inline-flex', alignItems: 'center', gap: 5, height: 24, padding: '0 8px',
        borderRadius: 6, border: '1px solid ' + C.line, background: C.layer1,
        fontSize: 10.5, cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap',
        boxSizing: 'border-box'
      },
      linkDot: { width: 6, height: 6, borderRadius: '50%', flex: 'none' },
      // 「提纲」浮层：贴编辑区左下角
      outlinePanel: {
        position: 'absolute', left: 8, bottom: 8, width: 260, maxWidth: '72%', maxHeight: '48%',
        display: 'flex', flexDirection: 'column', zIndex: 20,
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 10,
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)', overflow: 'hidden'
      },
      outlineHead: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px',
        borderBottom: '1px solid ' + C.line, fontSize: 11.5, flexShrink: 0
      },
      outlineList: { overflow: 'auto', padding: '4px 0 6px', minHeight: 0, fontSize: 11.5 },
      // 公式实时预览卡片：贴编辑区右下角（不遮行首、不压状态栏）
      mathPanel: {
        // 位置：贴编辑区底部、水平居中（用户 2026-12-01 要求「位置底部居中」）。
        // 宽度：width:max-content = 默认就缩到公式自己的宽度（tex 窗口很宽、全屏时就是这样）；
        // 一旦 tex 窗口变窄，maxWidth 把它压到「容器宽 - 20px」，于是又跟着 tex 宽度自适应。
        // 用 left:50% + translateX(-50%) 居中，不能用 left:0;right:0;margin:auto（那会撑满整行）。
        position: 'absolute', left: '50%', bottom: 8, transform: 'translateX(-50%)',
        width: 'max-content', maxWidth: 'calc(100% - 20px)', maxHeight: '46%',
        display: 'flex', flexDirection: 'column', zIndex: 21,
        // 毛玻璃：跟 S.fabBar 同一套配方（半透明底 + backdrop blur），压住底下的代码但不糊死。
        // 62% 是有意的：底下正文由 blur(18px) 兜着读不清；压得太实就没有玻璃感了
        background: 'color-mix(in srgb, ' + C.layer2 + ' 62%, transparent)',
        border: '1px solid ' + C.lineStrong,
        borderRadius: 10,
        boxShadow: '0 10px 30px rgba(0,0,0,0.42)',
        backdropFilter: 'blur(18px) saturate(170%)',
        WebkitBackdropFilter: 'blur(18px) saturate(170%)',
        overflow: 'hidden'
      },
      // 右上角那个小 ×：没有标题栏了，留一个不起眼的关闭钮（Esc 也能关）
      mathClose: {
        position: 'absolute', top: 2, right: 4, zIndex: 2, cursor: 'pointer',
        color: C.sub, fontSize: 13, lineHeight: '16px', padding: '0 4px', borderRadius: 5,
        userSelect: 'none'
      },
      mathBody: {
        // 右边留出角落 × 的位置，别让公式压在关按钮下面。
        // minWidth:0 很关键：flex 子项默认 min-width:auto，卡片按 max-content 定宽时
        // 它会把卡片顶宽、绕开 maxWidth，公式就又溢出去了。
        overflow: 'auto', minWidth: 0, padding: '10px 22px 10px 10px', minHeight: 0, fontSize: 7,
        color: C.text, lineHeight: 1.5
      },
      outlineItem: {
        display: 'flex', alignItems: 'baseline', gap: 8, padding: '3px 8px',
        cursor: 'pointer', color: C.text
      },
      outlineTitle: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      outlineNum: { flex: 'none', color: C.sub, fontFamily: MONO, fontSize: 10 },
      // 「查找 / 替换」浮层：贴编辑区右上角（桌面版是顶栏下方，这里没有毛玻璃工具栏，
      // 放右上角离滚动条远一点、也不挡正文开头）。放大镜按钮占住最上面一格，
      // 所以浮层从 top:34 开始，避免和按钮叠在一起。
      searchPanel: {
        position: 'absolute', top: 34, right: 18, zIndex: 25,
        display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 8px',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 10,
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)', fontSize: 11.5, maxWidth: '88%'
      },
      // 放大镜：搜索框的显示入口（用户 2026-11-15 要求从顶栏挪到编辑区右上角）
      searchFab: {
        position: 'absolute', top: 6, right: 18, zIndex: 26,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 22, height: 22, padding: 0, borderRadius: 6,
        border: '1px solid transparent', background: 'transparent', color: C.sub,
        cursor: 'pointer', outline: 'none', boxSizing: 'border-box'
      },
      // 注释按钮：和放大镜同一套外观，只是往左让一格（right 18 + 22 + 6）
      commentFab: {
        position: 'absolute', top: 6, right: 46, zIndex: 26,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 22, height: 22, padding: 0, borderRadius: 6,
        border: '1px solid transparent', background: 'transparent', color: C.sub,
        cursor: 'pointer', outline: 'none', boxSizing: 'border-box'
      },
      commentFabOn: { border: '1px solid ' + C.accent, color: C.accent, background: 'transparent' },
      commentFabOff: { border: '1px solid transparent', color: C.sub, background: 'transparent' },
      // 注释 + 查找两个图标的毛玻璃悬浮块（用户 2026-11-15：位置不变，套一个毛玻璃矩形）
      fabBar: {
        position: 'absolute', top: 5, right: 14, zIndex: 26,
        display: 'inline-flex', alignItems: 'center', gap: 2,
        padding: 2, borderRadius: 9, boxSizing: 'border-box',
        background: 'color-mix(in srgb, ' + C.layer2 + ' 72%, transparent)',
        border: '1px solid ' + C.line,
        boxShadow: '0 4px 14px rgba(0,0,0,0.28)',
        backdropFilter: 'blur(10px) saturate(150%)',
        WebkitBackdropFilter: 'blur(10px) saturate(150%)'
      },
      // 块内图标：静态定位，其余与右上角那两颗一致
      fabIcon: {
        position: 'static', top: 'auto', right: 'auto', zIndex: 'auto',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 22, height: 22, padding: 0, borderRadius: 6,
        border: '1px solid transparent', background: 'transparent', color: C.sub,
        cursor: 'pointer', outline: 'none', boxSizing: 'border-box'
      },

      // markdown 渲染预览：整块铺满编辑区，自己滚（DSH 的 MarkdownText 只画内容不管容器）
      mdPreview: {
        position: 'absolute', inset: 0, overflow: 'auto',
        padding: '12px 22px 48px', boxSizing: 'border-box',
        color: C.text, fontSize: 13.5, lineHeight: 1.75,
        // 长段落 / 代码块不许撑破面板
        overflowWrap: 'anywhere'
      },
      // 两态都写全 border + color（坑 16：不能靠删 borderColor 关高亮）
      searchFabOn: { border: '1px solid ' + C.accent, color: C.accent, background: 'transparent' },
      searchFabOff: { border: '1px solid transparent', color: C.sub, background: 'transparent' },
      // 窄窗里放不下就换行，绝不把按钮文字压成竖排（用户 2026-12-07 报「替换」折两行）
      searchRow: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' },
      searchInput: {
        border: '1px solid ' + C.line, background: 'transparent', color: C.text,
        borderRadius: 6, padding: '2px 6px', fontSize: 11.5, outline: 'none',
        width: 168, minWidth: 90, boxSizing: 'border-box'
      },
      searchCount: {
        flex: 'none', color: C.sub, fontFamily: MONO, fontSize: 10.5,
        minWidth: 44, textAlign: 'right', whiteSpace: 'nowrap'
      },
      searchBtn: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        height: 20, minWidth: 20, padding: '0 5px', borderRadius: 5,
        border: '1px solid transparent', background: 'transparent', color: C.sub,
        fontSize: 11, cursor: 'pointer', outline: 'none', flex: 'none', boxSizing: 'border-box'
      },
      searchBtnOn: { border: '1px solid ' + C.accent, color: C.text, background: 'transparent' },
      searchBtnOff: { border: '1px solid transparent', color: C.sub, background: 'transparent' },
      searchAction: {
        height: 20, padding: '0 8px', borderRadius: 5, border: '1px solid ' + C.line,
        background: 'transparent', color: C.text, fontSize: 11, cursor: 'pointer',
        outline: 'none', flex: 'none', boxSizing: 'border-box', whiteSpace: 'nowrap'
      },
      // 成对的按钮不许被拆到两行（窄窗里「全部」单独滚到下一行很难看）
      searchActions: { display: 'flex', alignItems: 'center', gap: 4, flex: 'none' },
      searchHint: { color: C.err, fontSize: 10.5, padding: '0 2px' },
      // 全项目搜索浮层：比「查找」宽，结果列表要放得下「文件:行 + 命中行文本」
      projSearchPanel: {
        position: 'absolute', top: 34, right: 18, zIndex: 25, width: 380, maxWidth: '88%',
        maxHeight: '70%', display: 'flex', flexDirection: 'column',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 10,
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)', fontSize: 11.5, overflow: 'hidden'
      },
      projSearchHead: {
        display: 'flex', alignItems: 'center', gap: 4, padding: '6px 8px',
        borderBottom: '1px solid ' + C.line, flexShrink: 0
      },
      projSearchList: { overflow: 'auto', minHeight: 0, padding: '4px 0 6px' },
      projSearchFile: {
        padding: '3px 8px 1px', color: C.sub, fontSize: 10.5, fontFamily: MONO,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
      },
      projSearchItem: {
        display: 'flex', alignItems: 'baseline', gap: 6, padding: '2px 8px 2px 16px',
        cursor: 'pointer', color: C.text
      },
      projSearchLine: { flex: 'none', color: C.accent, fontFamily: MONO, fontSize: 10 },
      projSearchText: {
        flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
        whiteSpace: 'pre', fontFamily: MONO, fontSize: 10.5, color: C.text
      },
      projSearchEmpty: { padding: '8px 10px', color: C.sub, fontSize: 11 },
      // Git 面板（v1.1.11）：从右侧边滑出，盖住 PDF 预览区那一带（用户 2026-12-01 指定）。
      // 毛玻璃 + 圆角与其它浮层同一套配方；宽度跟右栏差不多，窄窗时自己也收。
      // 顶栏「布局」下拉（用户 2026-12-02）
      layoutMenu: {
        position: 'absolute', top: '100%', right: 0, marginTop: 6, minWidth: 168, padding: '3px 0',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 8, zIndex: 60,
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', fontSize: 11.5
      },
      layoutItem: { padding: '5px 9px', cursor: 'pointer', color: C.text, whiteSpace: 'nowrap' },
      layoutItemOn: { color: C.accent, background: C.layer1 },
      gitPanel: {
        // v1.1.12（用户 2026-12-01）：从「右侧滑出浮层」改成**常驻第三列**，
        // 版面变成 tex | pdf | git，跟 PDF 预览并排、共享同一条底边。
        // 它是普通 flex 子项（不再是 absolute），所以 PDF 那栏会自动让位。
        // 默认不显示（gitOpen 为 false 时整列不渲染），点顶栏 GIT 才展开。
        flex: '0 0 auto', width: 280, minWidth: 220, maxWidth: '60%',
        display: 'flex', flexDirection: 'column', minHeight: 0,
        boxSizing: 'border-box', overflow: 'hidden',
        borderLeft: '1px solid ' + C.line,
        // 底色与 PDF 预览区/编辑区统一（用户 2026-12-01：git 原来更白，要一致）：
        // 用和 PDF 预览容器同一块 C.layer1，不再叠 color-mix，三块看起来是同一张纸。
        background: C.layer1,
        fontSize: 11.5
      },
      // pdf | git 的可拖分割线（横向拖，压在 git 列左边框上）
      gitSplit: {
        flex: 'none', width: 5, marginLeft: -3, cursor: 'col-resize',
        position: 'relative', zIndex: 6, background: 'transparent'
      },
      gitHead: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 9px',
        borderBottom: '1px solid ' + C.line, flexShrink: 0, flexWrap: 'wrap'
      },
      gitSection: { flexShrink: 0, borderBottom: '1px solid ' + C.line, padding: '5px 9px' },
      gitNote: { color: C.sub, fontSize: 10.5, padding: '3px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      gitRow: {
        display: 'flex', alignItems: 'baseline', gap: 7, padding: '2px 4px',
        cursor: 'pointer', color: C.text, borderRadius: 5
      },
      gitCode: { flex: 'none', width: 12, fontFamily: MONO, fontSize: 10.5, fontWeight: 600 },
      gitRel: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      gitBody: { flex: 1, minHeight: 0, overflow: 'auto', padding: '6px 9px 12px' },
      gitDiff: {
        margin: '2px 0 6px', padding: '5px 7px', borderRadius: 6, overflowX: 'auto',
        background: 'rgba(128,128,128,0.10)', border: '1px solid ' + C.line,
        fontFamily: MONO, fontSize: 10, lineHeight: 1.45, whiteSpace: 'pre'
      },
      gitButton: {
        border: '1px solid ' + C.line, background: 'transparent', color: C.text,
        borderRadius: 6, padding: '2px 9px', fontSize: 11, cursor: 'pointer', height: 22
      },
      gitButtonOn: { border: '1px solid ' + C.accent, color: C.accent },
      // 提交分体按钮（用户 2026-12-01）：左边「提交」直接执行，右边小三角展开
      // 「提交 / 提交和推送 / 提交和同步」。整块宽度 = 输入框的 1/3（3:1 布局），
      // 下拉菜单用 left:0/right:0 贴合按钮宽度。蓝底 = brand-primary。
      gitCommitWrap: {
        position: 'relative', flex: '1 1 0', minWidth: 0, height: 24,
        display: 'flex', alignItems: 'stretch', boxSizing: 'border-box',
        border: '1px solid ' + C.accent, borderRadius: 6,
        backgroundColor: 'rgba(77,139,248,0.18)',
        backgroundImage: 'linear-gradient(color-mix(in srgb, ' + C.accent + ' 24%, transparent), color-mix(in srgb, ' + C.accent + ' 24%, transparent))'
      },
      // 有未提交改动才亮：深蓝实底 + 白字（VS Code 的「提交」按钮就是这个观感）
      gitCommitWrapOn: {
        backgroundColor: '#2f6fdc',
        backgroundImage: 'linear-gradient(#2f6fdc, #2f6fdc)',
        border: '1px solid #2f6fdc'
      },
      // 没改动：灰底灰字，点不动（disabled 已经拦住事件，这里只负责长得像灰的）
      gitCommitWrapOff: {
        backgroundColor: 'rgba(128,128,128,0.16)',
        backgroundImage: 'linear-gradient(rgba(128,128,128,0.16), rgba(128,128,128,0.16))',
        border: '1px solid ' + C.line
      },
      gitCommitMain: {
        flex: 1, minWidth: 0, border: 0, background: 'transparent', color: C.accent,
        borderRadius: '5px 0 0 5px', fontSize: 11, cursor: 'pointer', outline: 'none',
        padding: '0 4px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        WebkitTapHighlightColor: 'transparent'
      },
      // 亮起态（有改动）的文字/箭头：白字压在深蓝底上
      gitCommitMainOn: { color: '#ffffff', cursor: 'pointer' },
      // 灰态（无改动）：文字与箭头都变灰，鼠标显示 not-allowed
      gitCommitMainOff: { color: C.sub, cursor: 'not-allowed', opacity: 0.75 },
      gitCommitCaret: {
        flex: 'none', width: 17, border: 0, borderLeft: '1px solid rgba(77,139,248,0.55)',
        background: 'transparent', color: C.accent, fontSize: 9, cursor: 'pointer',
        borderRadius: '0 5px 5px 0', outline: 'none', padding: 0,
        WebkitTapHighlightColor: 'transparent'
      },
      gitCommitCaretOn: { color: '#ffffff', cursor: 'pointer', borderLeft: '1px solid rgba(255,255,255,0.45)' },
      gitCommitCaretOff: { color: C.sub, cursor: 'not-allowed', borderLeft: '1px solid ' + C.line, opacity: 0.75 },
      gitCommitMenu: {
        // 用户要求「下拉框宽度和提交按钮宽度一致」：right:0 + left:0 撑满整个分体按钮。
        // 但菜单文字「提交和推送」比 1/3 宽度的按钮长，所以再给个 minWidth 兜底 ——
        // 只允许**变宽**（向左溢出到输入框那侧），绝不允许比按钮窄。
        position: 'absolute', top: '100%', left: 0, marginTop: 3, padding: '3px 0',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 8, zIndex: 60,
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', fontSize: 11,
        minWidth: '100%', width: 'max-content', maxWidth: 200, boxSizing: 'border-box',
        whiteSpace: 'nowrap'
      },
      gitCommitItem: { padding: '4px 8px', cursor: 'pointer', color: C.text, whiteSpace: 'nowrap' },
      // 提交历史（用户 2026-12-01 要求照 VS Code 的样子）：一行一条、字号小、
      // 提交信息在前（过长省略）、时间在右且灰；整块可折叠，折叠时贴到面板底部。
      // 历史区顶部那条「可拖分割线」（用户 2026-12-01：历史区上方分割线要能拖）。
      // 视觉上只是一条 1px 线，拖动热区放大到 6px（负 margin 压上去，不占布局高度）。
      // 提交/同步状态条（用户 2026-12-01）：常驻一行、固定高度，绝不挤动下方板块。
      // 宽度与「提交信息框 + 提交按钮」那一行对齐。
      gitStatusBar: {
        flex: 'none', height: 20, lineHeight: '20px', margin: '0 0 6px',
        // 左右 padding 与提交行保持一致（提交行没 padding，所以这里也是 0）→ 两者等宽
        padding: '0 6px', borderRadius: 5, boxSizing: 'border-box',
        overflow: 'hidden', fontSize: 10.5, whiteSpace: 'nowrap',
        background: 'rgba(128,128,128,0.10)'
      },
      gitStatusMarquee: { display: 'inline-block' },
      gitLogSplit: {
        flex: 'none', height: 6, marginTop: -3, marginBottom: -3, cursor: 'row-resize',
        position: 'relative', zIndex: 5, background: 'transparent'
      },
      gitLogSplitLine: { position: 'absolute', left: 0, right: 0, top: 2, height: 1, background: C.line },
      gitLogHead: {
        display: 'flex', alignItems: 'center', gap: 5, padding: '5px 9px',
        cursor: 'pointer', flexShrink: 0,
        fontSize: 10.5, color: C.sub, userSelect: 'none'
      },
      gitLogArrow: { flex: 'none', width: 10, fontSize: 9, color: C.sub },
      gitLogBody: { flex: 1, minHeight: 0, overflow: 'auto', padding: '0 4px 8px' },
      gitLogRow: {
        display: 'flex', alignItems: 'baseline', gap: 6, padding: '1px 5px',
        cursor: 'pointer', color: C.text, fontSize: 10.5, borderRadius: 4,
        lineHeight: '15px'
      },
      gitLogSubject: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      gitLogDate: { flex: 'none', color: C.sub, fontSize: 9.5, fontVariantNumeric: 'tabular-nums' },
      gitLogHash: { flex: 'none', color: C.sub, fontFamily: MONO, fontSize: 9, opacity: 0.75 },
      // 提交图节点（用户 2026-12-01：「你没有添加如图中所示的蓝色节点」）：
      // VS Code 的提交历史每行左侧一颗蓝点，行与行之间一根竖线串起来。
      gitLogNodeWrap: {
        flex: 'none', width: 12, alignSelf: 'stretch', position: 'relative',
        display: 'flex', justifyContent: 'center'
      },
      gitLogNodeLine: {
        // 连线与节点同色，同样用字面量
        position: 'absolute', top: 0, bottom: 0, left: 5, width: 1,
        background: 'rgba(77,139,248,0.55)'
      },
      gitLogNode: {
        // 蓝色圆点。**用字面量 #4d8bf8，不要再依赖 --dsw-alias-brand-primary**：
        // 那个 token 在某些主题下会被解析成浅色，渲染出来就是白的（用户 2026-12-01 反复说「还是白色的」）。
        // 同时关掉外圈那一层 panel 底色阴影 —— 2px 的浅色环会把 7px 的蓝点几乎包没。
        position: 'relative', zIndex: 1, width: 8, height: 8, borderRadius: 999,
        background: '#4d8bf8', marginTop: 4, flex: 'none', fontSize: 0, lineHeight: 0
      },

      // Merge 提交（父提交 ≥ 2）用**空心环**：外圈蓝、中间透底。
      // 用户 2026-12-01 选的是 B 档方案（识别 Merge 并换标记），不画多泳道曲线。
      gitLogNodeMerge: {
        position: 'relative', zIndex: 1, width: 8, height: 8, borderRadius: 999,
        border: '2px solid #4d8bf8', boxSizing: 'border-box',
        background: 'transparent', marginTop: 4, flex: 'none', fontSize: 0, lineHeight: 0
      },
      // 标题右边的 "Merge" 小标签
      gitLogMergeTag: {
        flex: 'none', fontSize: 9, lineHeight: '13px', padding: '0 4px', borderRadius: 3,
        border: '1px solid rgba(77,139,248,0.6)', color: '#4d8bf8',
        background: 'rgba(77,139,248,0.12)'
      },

      // 提交作者（用户 2026-12-01 要求显示「执行提交/同步操作的用户名」）。
      // 数据来自 git 的 %an —— 本地提交是 committer 自己，从 Overleaf 拉下来的就是那边的账号名。
      gitLogAuthor: {
        flex: 'none', color: C.sub, fontSize: 9.5, opacity: 0.85,
        maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
      },

      gitBadge: {
        flex: 'none', fontFamily: MONO, fontSize: 10, color: C.sub,
        padding: '0 4px', borderRadius: 4, background: 'rgba(128,128,128,0.14)'
      },
      // 引用检查浮层（A 组）：从编辑区右侧滑出，比全项目搜索更宽一点
      toolBox: {
        position: 'absolute', top: 34, right: 18, zIndex: 24, width: 420, maxWidth: '92%',
        maxHeight: '76%', display: 'flex', flexDirection: 'column',
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 10,
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)', fontSize: 11.5, overflow: 'hidden'
      },
      toolBoxHead: {
        display: 'flex', alignItems: 'center', gap: 4, padding: '5px 8px',
        borderBottom: '1px solid ' + C.line, flexShrink: 0
      },
      toolBoxTab: {
        padding: '2px 8px', borderRadius: 5, cursor: 'pointer', color: C.sub,
        border: '1px solid transparent', fontSize: 11
      },
      toolBoxTabOn: { color: C.accent, borderColor: C.accent },
      toolBoxBody: { overflow: 'auto', minHeight: 0, padding: '6px 8px 8px' },
      toolBoxRow: {
        display: 'flex', alignItems: 'baseline', gap: 8, padding: '2px 0',
        cursor: 'pointer', color: C.text
      },
      toolBoxKey: { flex: 'none', color: C.accent, fontFamily: MONO, fontSize: 10.5 },
      toolBoxNote: { color: C.sub, fontSize: 10.5, padding: '3px 0' },
      toolBoxSnippet: {
        display: 'block', width: '100%', textAlign: 'left', padding: '4px 8px',
        margin: '1px 0', borderRadius: 6, border: '1px solid ' + C.line,
        background: C.layer1, color: C.text, fontSize: 11, cursor: 'pointer'
      },
      statusStats: {
        color: C.sub, fontFamily: MONO, fontSize: 10, whiteSpace: 'nowrap',
        overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 0
      },
      select: { border: '1px solid ' + C.line, background: C.layer1, color: C.text, borderRadius: 6, padding: '1px 4px', fontSize: 11.5, maxWidth: 150 },
      input: { border: '1px solid ' + C.line, background: 'transparent', color: C.text, borderRadius: 6, padding: '2px 6px', fontSize: 11.5, width: '100%', outline: 'none' },
      body: { display: 'flex', flex: 1, minHeight: 0 },
      // 可拖动的竖直分隔条（压在右栏的左边框上）
      vsplit: {
        width: 5, marginLeft: -3, flex: 'none', cursor: 'col-resize',
        position: 'relative', zIndex: 6, background: 'transparent'
      },
      left: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', position: 'relative' },
      right: {
        width: '45%', minWidth: 160, borderLeft: '1px solid ' + C.line,
        display: 'flex', flexDirection: 'column', minHeight: 0,
        // PDF 悬浮工具栏是 absolute 定位，这里必须当定位上下文（用户 2026-11-19）
        position: 'relative'
      },
      // 预览区底部的状态条（编译结果 / 错误）
      paneStatus: {
        flexShrink: 0, borderTop: '1px solid ' + C.line, padding: '4px 9px',
        fontSize: 11, color: C.sub, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
      },
      paneStatusError: {
        flexShrink: 0, borderTop: '1px solid ' + C.line, padding: '4px 9px',
        fontSize: 11, color: C.err, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        maxHeight: 72, overflow: 'auto'
      },
      // 左右两条顶栏（左侧文件标签条 / 右侧 pdf·日志工具栏）外高统一 28px：
      // 之前 tabsBar 算出来 27px、rightHead 因内容 24px 按钮 + 上下 padding 算出来 31px，差 4px。
      tabsBar: {
        display: 'flex', alignItems: 'flex-end', gap: 1, borderBottom: '1px solid ' + C.line,
        overflowX: 'auto', padding: '2px 4px 0', flexShrink: 0,
        boxSizing: 'border-box', height: 28
      },
      // tex 标签条（用户 2026-12-07：去掉横向滚动条，放不下的收进右侧「…」按钮）。
      // 外壳负责下边线 + 定位；里面 clip 只裁不滚（overflow:hidden，压根没有滚动条）；
      // 放不下的标签靠 row 的负 marginLeft 滑出视野，再点「…」弹窗挑。
      tabsShell: {
        display: 'flex', alignItems: 'stretch', flexShrink: 0, position: 'relative',
        borderBottom: '1px solid ' + C.line, boxSizing: 'border-box', height: 28
      },
      // -webkit-app-region: no-drag —— 桌面版顶栏有一条原生拖拽带，别让标签条被当成
      // 窗口拖动把手（拖标签时窗口乱跑），与讲稿层那处同一处理。
      tabsClip: {
        display: 'flex', alignItems: 'flex-end', flex: 1, minWidth: 0,
        overflow: 'hidden', padding: '2px 4px 0', boxSizing: 'border-box',
        WebkitAppRegion: 'no-drag'
      },
      tabsRow: { display: 'flex', alignItems: 'flex-end', gap: 1, flex: 'none' },
      tabsMoreWrap: { position: 'relative', flex: 'none', display: 'flex', alignItems: 'center', paddingRight: 2 },
      tabsMore: {
        border: '1px solid transparent', background: 'transparent', color: C.sub,
        borderRadius: 6, width: 24, height: 20, padding: 0, cursor: 'pointer',
        fontSize: 13, lineHeight: '16px', outline: 'none'
      },
      tabsMoreOn: { borderColor: C.accent, color: C.accent },
      tabsMenu: {
        position: 'absolute', top: '100%', right: 0, marginTop: 4, minWidth: 150, maxWidth: 280,
        maxHeight: 240, overflowY: 'auto', padding: '3px 0', zIndex: 60,
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 8,
        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', fontSize: 11.5
      },
      tabsMenuItem: {
        padding: '5px 10px', cursor: 'pointer', color: C.text,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
      },
      tabsMenuItemOn: { color: C.accent },
      tab: { display: 'flex', alignItems: 'center', gap: 4, padding: '2px 6px', fontSize: 11.5, cursor: 'pointer', borderTop: '2px solid transparent', color: C.sub, whiteSpace: 'nowrap' },
      tabOn: { color: C.text, borderTop: '2px solid ' + C.accent, background: C.layer1 },
      tabClose: { opacity: 0.55, fontSize: 12, lineHeight: '12px', flex: 'none' },
      // 统一固定长度选项卡（用户 2026-12-10）：名字固定 55px，超长省略；
      // 关闭按钮 / 脏点固定不收缩，只裁名字本身。
      tabName: { width: 55, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 'none' },
      tabDirty: { flex: 'none', fontSize: 10, lineHeight: '12px' },
      // 拖拽排序时悬停标签左边画一条 2px 竖线（用 boxShadow 不占布局，标签不跳）
      tabDragOver: { boxShadow: 'inset 2px 0 0 ' + C.accent },
      editorWrap: { flex: 1, position: 'relative', minHeight: 0, overflow: 'hidden' },
      // 高亮层：与 textarea 同字体同字号同行高同换行，滚动由 textarea 驱动。
      // paddingRight 会在渲染时加上「textarea 滚动条宽度」——否则两层内容宽度差一个滚动条，
      // 换行点不一致 → 看到的字形与光标实际字符错位（删错字的元凶）。
      hlWrap: {
        position: 'absolute', inset: 0, margin: 0, overflow: 'hidden', pointerEvents: 'none',
        padding: '6px 8px 6px 0', fontFamily: MONO, fontSize: 12, lineHeight: LINE_H + 'px',
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'break-word',
        fontVariantLigatures: 'none', color: C.text, tabSize: 2,
        // 内容再多也不影响外面的布局/绘制，滚动与打字时省一大截重排
        contain: 'strict'
      },
      textareaOverlay: {
        position: 'absolute', inset: 0, width: '100%', height: '100%', boxSizing: 'border-box',
        resize: 'none', border: 'none', outline: 'none', background: 'transparent', color: 'transparent',
        caretColor: C.text, fontFamily: MONO, fontSize: 12, lineHeight: LINE_H + 'px',
        padding: '6px 8px 6px ' + GUTTER + 'px', tabSize: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        overflowWrap: 'break-word', fontVariantLigatures: 'none', overflow: 'auto',
        // 永远预留滚动条槽：内容多寡都不改内容宽度，高亮层才能用固定补偿对齐（错位的根治）
        scrollbarGutter: 'stable'
      },
      rightHead: {
        display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px',
        borderBottom: '1px solid ' + C.line, flexShrink: 0,
        boxSizing: 'border-box', height: 28
      },
      paneTab: { padding: '1px 7px', fontSize: 11.5, cursor: 'pointer', borderRadius: 6, color: C.sub },
      paneTabOn: { color: C.text, background: C.layer1 },
      pane: { flex: 1, overflow: 'auto', padding: '6px 8px', minHeight: 0 },
      // 降分辨率预览：一页一张 <img>，滚动容器自己滚（不是 PDF 阅读器）。
      // 不留内边距、不用底色 —— 用户要求「pdf 直接紧贴分割线，不预留黑框」（2026-11-14）。
      pdfScroll: { flex: 1, overflow: 'auto', padding: 0, minHeight: 0, background: 'transparent', contain: 'paint' },
      // 页面图本身**不写 aspect-ratio**：写了它会压过图片固有比例（Chromium 实测），
      // 于是 beamer 幻灯片（4:3 / 16:9）被纵向拉成 A4 —— 用户报「幻灯片比例不友好」。
      // 比例交给外层 pdfPageBox（按该页真实尺寸算），这里只负责填满 + contain 兜底：
      // 万一比例对不上也只是留白，绝不拉伸变形。
      pdfPage: {
        display: 'block', width: '100%', height: '100%', margin: '0',
        background: '#fff', borderRadius: 0, objectFit: 'contain',
        // 不再加投影：那一圈阴影在深色面板上就是一条黑边
        cursor: 'crosshair'
      },
      // 单页容器：缩放改它的宽度，定位环按百分比绝对定位在它上面。
      // 注意不能加 maxWidth:'100%' —— 它会把 width:(100*zoom)% 卡死在窗口宽，
      // 于是 100% 之后再怎么放大都只是百分比在涨、页面纹丝不动（已踩过）。
      // 页与页之间只留 8px 间隔（第一页与顶栏也紧贴），左右不留任何留白。
      pdfPageBox: { position: 'relative', margin: '0 auto 8px' },
      // SyncTeX 定位环
      syncRing: {
        position: 'absolute', width: 16, height: 16, marginLeft: -8, marginTop: -8,
        border: '2px solid var(--dsw-alias-state-warn-primary, #d99a2b)', borderRadius: '50%',
        boxShadow: '0 0 0 3px rgba(217, 154, 43, 0.25)', pointerEvents: 'none'
      },
      pre: { margin: 0, fontFamily: MONO, fontSize: 11, lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: C.sub },
      issue: { display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'transparent', color: C.err, cursor: 'pointer', font: 'inherit', fontFamily: MONO, fontSize: 11, padding: '1px 0' },
      warnIssue: { color: C.warn },
      hint: { color: C.sub, fontSize: 11.5 },
      // 内核未加载时的提示条（回退编辑器上方）
      kernelNotice: {
        flexShrink: 0, padding: '4px 9px', fontSize: 11, color: C.warn,
        borderBottom: '1px solid ' + C.line, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
      },
      // 兜底页：面板内部异常时显示（见 PaneBoundary）
      crash: { flex: 1, minHeight: 0, overflow: 'auto', padding: '14px 16px', fontSize: 12.5, color: C.text },
      crashText: { fontFamily: MONO, fontSize: 11.5, lineHeight: '17px', color: C.err, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      // 启动页
      welcome: { flex: 1, overflow: 'auto', padding: '14px 16px 24px', minHeight: 0 },
      welcomeTitle: { fontSize: 15, fontWeight: 600, marginBottom: 2 },
      welcomeSub: { color: C.sub, fontSize: 11.5, marginBottom: 14, lineHeight: '17px' },
      welcomeActions: { display: 'flex', gap: 6, marginBottom: 16, flexWrap: 'wrap' },      section: { marginBottom: 16 },
      sectionHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, color: C.sub, fontSize: 11.5 },
      card: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', marginBottom: 6,
        border: '1px solid ' + C.line, borderRadius: 8, cursor: 'pointer', background: C.layer1
      },
      cardTitle: { fontSize: 12.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      cardMeta: { fontSize: 11, color: C.sub, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      chip: { padding: '3px 9px', border: '1px solid ' + C.line, borderRadius: 999, fontSize: 11.5, cursor: 'pointer', color: C.text, background: 'transparent' },
      note: { padding: '3px 8px', fontSize: 11.5, color: C.sub, borderBottom: '1px solid ' + C.line, flexShrink: 0 },
      error: { padding: '4px 8px', fontSize: 11.5, color: C.err, borderBottom: '1px solid ' + C.line, whiteSpace: 'pre-wrap', wordBreak: 'break-word', flexShrink: 0 },
      status: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 8px', fontSize: 10.5, color: C.sub, borderTop: '1px solid ' + C.line, whiteSpace: 'nowrap', overflow: 'hidden', flexShrink: 0, position: 'relative' },
      // 状态栏里的结果条：普通 flex 项，排在日志/PDF 左边（v1.1.11 起不再绝对居中，
      // 居中会压住文档统计与日志切换）。占位空间不足时自己省略，不挤别人。
      statusNotice: {
        display: 'flex', alignItems: 'center', maxWidth: '46%', minWidth: 0, overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 1, fontWeight: 500,
        fontSize: 10.5, lineHeight: '16px', height: 16, boxSizing: 'border-box'
      },
      dot: { width: 7, height: 7, borderRadius: 999, display: 'inline-block', flexShrink: 0 },
      // 文件树：浮在编辑区上的卡片 —— 与「提纲」浮层同一套样式（圆角/描边/阴影/表头/行距）
      // 尺寸自适应：高度由行数决定（treeAutoSize），宽度由最长文件名决定；
      // 只有拖动右边框后 store.treeW 才有值，双击边框回到自适应。
      overlay: { position: 'absolute', inset: 0, display: 'flex', zIndex: 30 },
      drawer: {
        position: 'absolute', left: 8, top: 8, minWidth: 150,
        background: C.layer2, border: '1px solid ' + C.line, borderRadius: 10,
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)', overflow: 'hidden',
        display: 'flex', flexDirection: 'column'
      },
      hsplit: {
        position: 'absolute', top: 0, bottom: 0, right: -3, width: 6,
        cursor: 'col-resize', zIndex: 4, background: 'transparent'
      },
      drawerHead: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px',
        borderBottom: '1px solid ' + C.line, fontSize: 11.5, flexShrink: 0
      },
      drawerList: { flex: 1, overflow: 'auto', padding: '4px 0 6px', minHeight: 0, fontSize: 11.5 },
      backdrop: { flex: 1, background: 'rgba(0,0,0,0.18)' },
      row: {
        display: 'flex', alignItems: 'center', gap: 6, padding: '3px 8px',
        cursor: 'pointer', fontSize: 11.5, whiteSpace: 'nowrap', overflow: 'hidden', color: C.text
      },
      rowOn: { background: C.layer1, color: C.accent }
    }

    /* ------------------------------------------------------------------ *
     * 底部状态栏的彩色块（用户 2026-11-30：「为不同的显示键入不同颜色的
     * 圆角矩形块作为底色，以进行区分」）
     * 追加式实现：只给状态栏里的每一段读数套一层带底色的圆角块，
     * 读数本身怎么算、写什么文案一个字没动；日志/PDF 切换按钮也不动。
     * 配色跟顶栏两个按钮组同一套写法：行内 rgba 兜底 + color-mix token 增强层，
     * 纯内联 style、不依赖 <style>，深浅主题都跟得上。
     * ------------------------------------------------------------------ */
    var STATUS_CHIP_BASE = {
      display: 'inline-flex', alignItems: 'center', gap: 4,
      padding: '0 7px', height: 16, boxSizing: 'border-box',
      borderRadius: 5, flexShrink: 0, fontSize: 10.5, lineHeight: '16px'
    }
    // 每种底色：底色兜底 / token / 混色比例 / 边框兜底 / 文字色
    var STATUS_CHIP_KINDS = {
      plain: { bg: 'rgba(128,128,128,0.14)', tint: C.sub, pct: '16%', border: 'rgba(128,128,128,0.36)', color: C.sub },
      ok: { bg: 'rgba(79,157,105,0.16)', tint: C.ok, pct: '22%', border: 'rgba(79,157,105,0.5)', color: C.ok },
      err: { bg: 'rgba(224,108,90,0.16)', tint: C.err, pct: '22%', border: 'rgba(224,108,90,0.5)', color: C.err },
      warn: { bg: 'rgba(240,160,60,0.16)', tint: C.warn, pct: '22%', border: 'rgba(240,160,60,0.5)', color: C.warn },
      accent: { bg: 'rgba(77,139,248,0.16)', tint: C.accent, pct: '22%', border: 'rgba(77,139,248,0.5)', color: C.accent },
      violet: { bg: 'rgba(198,120,221,0.16)', tint: '#c678dd', pct: '22%', border: 'rgba(198,120,221,0.5)', color: '#c678dd' },
      cyan: { bg: 'rgba(86,182,194,0.16)', tint: '#56b6c2', pct: '22%', border: 'rgba(86,182,194,0.5)', color: '#56b6c2' }
    }
    /** 取一种底色的圆角块样式；kind 不认识就退中性灰。 */
    function statusChip(kind) {
      var spec = STATUS_CHIP_KINDS[kind] || STATUS_CHIP_KINDS.plain
      var mix = 'color-mix(in srgb, ' + spec.tint + ' ' + spec.pct + ', transparent)'
      return Object.assign({}, STATUS_CHIP_BASE, {
        backgroundColor: spec.bg,
        backgroundImage: 'linear-gradient(' + mix + ', ' + mix + ')',
        border: '1px solid ' + spec.border,
        color: spec.color
      })
    }
    /** 只要底色/描边/圆角，不接管高度与排布（给居中的结果条用）。 */
    function statusChipFill(kind) {
      var spec = STATUS_CHIP_KINDS[kind] || STATUS_CHIP_KINDS.plain
      var mix = 'color-mix(in srgb, ' + spec.tint + ' ' + spec.pct + ', transparent)'
      return {
        backgroundColor: spec.bg,
        backgroundImage: 'linear-gradient(' + mix + ', ' + mix + ')',
        border: '1px solid ' + spec.border,
        borderRadius: 5,
        padding: '0 8px'
      }
    }

    /* ------------------------------------------------------------------ *
     * LaTeX 语法高亮
     * 带状态的 LaTeX 词法：命令、环境名、引用/标签键、数学（$…$ 与数学环境）、
     * 注释、括号、数字；章节命令整行加粗。纯函数、无依赖；超长文件退化为纯文本。
     * ------------------------------------------------------------------ */

    /* 面板侧分词配色：**与桌面版墨灵TeX 的 highlightStyle 对齐**（见 C.hl* 注释）。
       命令紫、环境名（`\begin{}` 里的名字）紫、引用键青绿、数学绿、数字橙、
       注释灰斜体、括号灰、可选参数红。 */
    var TOKEN = {
      command: { color: C.hlKeyword, fontWeight: 500 },  // \section \item …（紫）
      env: { color: C.hlKeyword },                        // \begin{equation} 里的 environment 名（紫）
      key: { color: C.hlEscape },                         // \cite{} / \ref{} / \label{} 的键（青）
      math: { color: C.hlString },                        // 数学区间（绿）
      number: { color: C.hlNumber },                      // 数字（橙）
      prop: { color: C.hlProp },                          // 可选参数 [htbp]（红）
      comment: { color: C.sub, fontStyle: 'italic' },     // 注释（灰、斜体）
      brace: { color: C.sub }
    }
    var HL_MAX_CHARS = 300000

    /** 这些环境的正文按数学处理。 */
    var MATH_ENVS = {
      equation: 1, align: 1, gather: 1, eqnarray: 1, multline: 1, flalign: 1, alignat: 1,
      displaymath: 1, math: 1, split: 1, cases: 1, matrix: 1, pmatrix: 1, bmatrix: 1,
      'equation*': 1, 'align*': 1, 'gather*': 1, 'multline*': 1, 'eqnarray*': 1,
      'flalign*': 1, 'alignat*': 1
    }
    /** 这些命令的第一个 {…} 参数按「键」上色。 */
    var KEY_COMMANDS = {
      cite: 1, citep: 1, citet: 1, citeauthor: 1, citeyear: 1,
      ref: 1, eqref: 1, autoref: 1, cref: 1, Cref: 1, pageref: 1, nameref: 1,
      label: 1, input: 1, include: 1, includegraphics: 1,
      bibliography: 1, bibliographystyle: 1, url: 1, href: 1, hyperref: 1
    }
    // 捕获组是给「章节底色带」判断层级用的（sectionBandStarts 读 match[1]）；
    // 只做 .test() 的地方不受影响。
    var SECTIONING = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?/

    /**
     * 把一行 LaTeX 切成 [{ text, style }]，并推进跨行状态（数学区间）。
     * @param {string} line
     * @param {{math: null | {kind: 'dollar'} | {kind: 'env', name: string}}} state
     */
    function tokenizeLine(line, state) {
      var out = []
      var index = 0
      var length = line.length
      var push = function (text, style) { if (text) out.push({ text: text, style: style }) }

      while (index < length) {
        // ---- 数学区间未闭合：吞到结束标记为止 ----
        if (state.math) {
          var terminator = state.math.kind === 'env' ? '\\end{' + state.math.name + '}' : '$'
          var found = state.math.kind === 'env'
            ? line.indexOf(terminator, index)
            : line.indexOf('$', index)
          if (found < 0) {
            push(line.slice(index), TOKEN.math)
            break
          }
          if (state.math.kind === 'env') {
            push(line.slice(index, found), TOKEN.math)
            state.math = null
            index = found            // 让 \end{…} 走普通命令分支（环境名仍会上色）
            continue
          }
          push(line.slice(index, found + 1), TOKEN.math)
          state.math = null
          index = found + 1
          continue
        }

        var ch = line.charAt(index)
        // 注释吃掉整行
        if (ch === '%') { push(line.slice(index), TOKEN.comment); break }

        // 命令
        if (ch === '\\') {
          var match = /^\\(?:[A-Za-z@]+|.)/.exec(line.slice(index))
          var command = match ? match[0] : ch
          var name = command.slice(1)
          index += command.length

          // \begin{env} / \end{env}
          if ((name === 'begin' || name === 'end') && line.charAt(index) === '{') {
            var close = line.indexOf('}', index)
            if (close > index) {
              var env = line.slice(index + 1, close)
              push(command, TOKEN.command)
              push('{', TOKEN.brace)
              push(env, TOKEN.env)
              push('}', TOKEN.brace)
              index = close + 1
              if (name === 'begin' && MATH_ENVS[env]) {
                // 同一行后面若能找到 \end{env}，就不进入跨行数学状态
                if (line.indexOf('\\end{' + env + '}', index) < 0) state.math = { kind: 'env', name: env }
              }
              continue
            }
          }

          // \cite{key} / \ref{key} / \label{key} …
          if (KEY_COMMANDS[name]) {
            push(command, TOKEN.command)
            // 可选参数 [..] 按桌面版的 propertyName 上色（红）
            if (line.charAt(index) === '[') {
              var bracketEnd = line.indexOf(']', index)
              if (bracketEnd > index) {
                push(line.slice(index, bracketEnd + 1), TOKEN.prop)
                index = bracketEnd + 1
              }
            }
            if (line.charAt(index) === '{') {
              var keyEnd = line.indexOf('}', index)
              if (keyEnd > index) {
                push('{', TOKEN.brace)
                push(line.slice(index + 1, keyEnd), TOKEN.key)
                push('}', TOKEN.brace)
                index = keyEnd + 1
              }
            }
            continue
          }

          push(command, TOKEN.command)
          continue
        }

        // 数学：$$…$$ / $…$
        if (ch === '$') {
          var delimiter = line.charAt(index + 1) === '$' ? '$$' : '$'
          var end = line.indexOf(delimiter, index + delimiter.length)
          if (end > index) {
            push(line.slice(index, end + delimiter.length), TOKEN.math)
            index = end + delimiter.length
            continue
          }
          state.math = { kind: 'dollar' }
          push(ch, TOKEN.math)
          index += 1
          continue
        }

        if (ch === '{' || ch === '}' || ch === '[' || ch === ']') { push(ch, TOKEN.brace); index += 1; continue }

        var digits = /^\d+(?:\.\d+)?/.exec(line.slice(index))
        if (digits && (index === 0 || !/[A-Za-z]/.test(line.charAt(index - 1)))) {
          push(digits[0], TOKEN.number)
          index += digits[0].length
          continue
        }

        var rest = line.slice(index)
        var next = rest.search(/[\\%${}[\]]/)
        if (next > 0) { push(rest.slice(0, next), null); index += next; continue }
        push(ch, null)
        index += 1
      }
      return out
    }

    /** 整篇高亮：逐行分词并传递跨行状态；章节命令整行加粗。 */
    function highlightDocument(text) {
      var rows = text.split('\n')
      var state = { math: null }
      var lines = []
      for (var i = 0; i < rows.length; i++) {
        lines.push({ segments: tokenizeLine(rows[i], state), bold: SECTIONING.test(rows[i]) })
      }
      return lines
    }

    /* 行级缓存：行文本与「进入状态」都没变时，复用上一轮造好的 React 元素。
       收益是在大文件里打字只有被编辑的那一行（及其后状态相同的行）需要重建，
       3000 行 / 4.8 万 span 的文档也不会每敲一个字就全量重排。 */
    var hlCache = { key: null, lines: [] }

    /**
     * 章节底色带：按最浅一级章节命令（\part / \chapter / \section）把全文分段，
     * 相邻段轮换底色。与内核 lib/vendor/entry.js 的 sectionBands 同一套规则 ——
     * 用户 2026-11-16「section 预览区底色不同，循环着来，这样区分度更加明显，
     * 颜色当前选择不抢眼、不影响文字显示」。第一个章节之前的行返回 -1（不着色）。
     */
    var BAND_COMMANDS = { part: 0, chapter: 1, section: 2 }

    function sectionBandStarts(rows) {
      var shallow = 9
      var levels = []
      for (var i = 0; i < rows.length; i++) {
        var match = SECTIONING.exec(rows[i])
        if (!match) continue
        var rank = BAND_COMMANDS[match[1]]
        if (rank === undefined) continue
        if (rank < shallow) shallow = rank
        levels.push({ line: i, rank: rank })
      }
      var starts = []
      for (var j = 0; j < levels.length; j++) if (levels[j].rank === shallow) starts.push(levels[j].line)
      return starts
    }

    function sectionBandAt(starts, index) {
      var found = -1
      for (var i = 0; i < starts.length; i++) {
        if (starts[i] > index) break
        found = i
      }
      return found
    }

    function buildHighlight(text, cacheKey) {
      var rows = text.split('\n')
      if (hlCache.key !== cacheKey) hlCache = { key: cacheKey, lines: [] }
      var previous = hlCache.lines
      var record = new Array(rows.length)
      var state = { math: null }
      var bands = sectionBandStarts(rows)

      for (var i = 0; i < rows.length; i++) {
        var row = rows[i]
        var stateKey = state.math ? state.math.kind + ':' + (state.math.name || '') : ''
        var band = sectionBandAt(bands, i)
        var cached = previous[i]
        if (cached && cached.text === row && cached.stateKey === stateKey && cached.band === band) {
          state = { math: cached.stateOut.math ? Object.assign({}, cached.stateOut.math) : null }
          record[i] = cached
          continue
        }
        var bold = SECTIONING.test(row)
        var segments = tokenizeLine(row, state)
        var children = [h('span', { key: 'ln', className: 'ml-hl-num' }, i + 1)]
        for (var j = 0; j < segments.length; j++) {
          children.push(h('span', { key: j, style: segments[j].style }, segments[j].text))
        }
        var cls = bold ? 'ml-hl-line ml-hl-bold' : 'ml-hl-line'
        if (bold && i > 0) cls += ' ml-hl-rule'
        if (band >= 0) cls += ' ml-hl-band-' + (band % 4)
        record[i] = {
          text: row,
          stateKey: stateKey,
          band: band,
          stateOut: { math: state.math ? Object.assign({}, state.math) : null },
          element: h('div', {
            key: i,
            className: cls,
            'data-line': i + 1
          }, children)
        }
      }

      hlCache.lines = record
      var elements = new Array(record.length)
      for (var k = 0; k < record.length; k++) elements[k] = record[k].element
      return elements
    }

    /** 行号 → 字符偏移（1 起）。 */
    function lineOffset(text, line) {
      var index = 0
      for (var i = 1; i < line; i++) {
        var next = text.indexOf('\n', index)
        if (next < 0) return text.length
        index = next + 1
      }
      return index
    }

    /* ------------------------------------------------------------------ *
     * 组件
     * ------------------------------------------------------------------ */

    function useStore() {
      var pair = React.useState(0)
      var bump = pair[1]
      React.useEffect(function () {
        return subscribe(function () { bump(function (n) { return n + 1 }) })
      }, [])
      return state
    }

    /**
     * 文件树的一行。右键交给 props.onContext(node, event) —— 文件树抽屉的
     * 「新建 / 重命名 / 复制 / 粘贴 / 删除」都从那一份菜单里出（用户 2026-11-19 要求）。
     */
    function TreeBranch(props) {
      var node = props.node
      var depth = props.depth || 0
      var onContext = function (event) {
        if (!props.onContext) return
        event.preventDefault()
        event.stopPropagation()
        props.onContext(node, event)
      }
      if (node.type === 'file') {
        var selected = props.activeRel === node.rel
        return h('div', {
          style: Object.assign({}, S.row, selected ? S.rowOn : null, { paddingLeft: 3 + depth * 10 }),
          title: node.rel,
          onClick: function () { props.onOpen(node.rel) },
          onContextMenu: onContext
        }, h('span', { style: { opacity: 0.7, width: 9, display: 'inline-block' } }, node.editable ? '·' : '▤'), node.name)
      }
      // 与 treeAutoSize 保持同一口径：只有显式 true 才是展开，默认折叠
      var open = props.expanded[node.rel] === true
      return h('div', null,
        h('div', {
          style: Object.assign({}, S.row, { paddingLeft: 3 + depth * 10, fontWeight: 500 }),
          onClick: function () { props.onToggle(node.rel) },
          onContextMenu: onContext
        }, h('span', { style: { width: 9, display: 'inline-block', opacity: 0.8 } }, open ? '▾' : '▸'), node.name),
        open ? node.children.map(function (child) {
          return h(TreeBranch, {
            key: child.rel || child.name,
            node: child,
            depth: depth + 1,
            expanded: props.expanded,
            activeRel: props.activeRel,
            onOpen: props.onOpen,
            onToggle: props.onToggle,
            onContext: props.onContext
          })
        }) : null
      )
    }

    function LogPane(props) {
      var log = props.log
      if (!log) return h('div', { style: S.hint }, '还没有编译记录。按 F5 或点「编译」。')
      var children = [h('div', {
        key: 'head',
        style: { marginBottom: 4, color: log.success ? C.ok : C.err }
      }, (log.success ? '✓ 编译成功' : '✗ 编译失败') + ' · ' + log.engine + ' · '
        + (log.durationMs / 1000).toFixed(1) + 's · ' + log.passes + ' 趟'
        // 完整编译要跑好几趟，中间趟的日志不采信：明确写出来，免得用户以为这是全流程的结果
        + (log.passes > 1 ? '（结果取最后一趟）' : '')),
      h('div', { key: 'counts', style: Object.assign({}, S.hint, { marginBottom: 4 }) },
        (log.errors || []).length + ' 条错误 · ' + (log.warnings || []).length + ' 条警告')]

      ;(log.errors || []).forEach(function (issue, index) {
        // 错误可能出在 \input 进来的子文件里：把 file 一起交给 onJump，
        // 由它先把那个文件打开再跳行（否则点了会跳到当前文件的同号行，跳到错地方）。
        var short = issue.file ? String(issue.file).split(/[\\/]/).pop() : '?'
        children.push(h('button', {
          key: 'e' + index,
          style: S.issue,
          title: (issue.file ? String(issue.file) : '当前文件') + (issue.line ? ':' + issue.line : '') + ' — 点击跳转',
          onClick: function () { props.onJump(issue.line, issue.file) }
        }, short + (issue.line ? ':' + issue.line : '') + ' — ' + issue.message))
      })
      ;(log.warnings || []).slice(0, 20).forEach(function (issue, index) {
        var wShort = issue.file ? String(issue.file).split(/[\\/]/).pop() : '?'
        var wLabel = wShort + (issue.line ? ':' + issue.line : '') + ' — ' + issue.message
        // 警告也带行号了（-file-line-error 下 hyperref / Underfull 都有），能点就让它点
        if (issue.line) {
          children.push(h('button', {
            key: 'w' + index,
            style: Object.assign({}, S.issue, S.warnIssue),
            title: (issue.file ? String(issue.file) : '当前文件') + ':' + issue.line + ' — 点击跳转（警告，不影响成败）',
            onClick: function () { props.onJump(issue.line, issue.file) }
          }, wLabel))
        } else {
          children.push(h('div', { key: 'w' + index, style: Object.assign({}, S.pre, S.warnIssue) }, wLabel))
        }
      })
      if (log.logTail) {
        children.push(h('details', { key: 'log', style: { marginTop: 6 } },
          h('summary', { style: Object.assign({}, S.hint, { cursor: 'pointer' }) }, '日志尾部'),
          h('pre', { style: S.pre }, log.logTail)))
      }
      return h('div', null, children)
    }

    /**
     * PDF 预览区。
     * 首选「一页一张降分辨率 PNG」：宿主 poppler 按所选 dpi 栅格化，客户端只是 <img>
     * 等比缩放，不解析 PDF、不整页重绘，滚动也只解码可见的那几页（loading=lazy）。
     * 回退：poppler 不可用或取图失败 → 整份 PDF 的 blob 交给浏览器内置阅读器。
     *
     * 交互：
     *   · Ctrl + 滚轮 = 缩放（0.5×–3×），普通滚轮照常滚动；
     *   · 单击某页 = 反向定位（PDF 坐标 → 源码行，走 SyncTeX）；
     *   · store.syncMark 画出定位环（正向定位：源码行 → PDF），store.pdfFocusPage 滚到该页。
     */
    function PdfPane(props) {
      var store = props.store
      var scrollRef = React.useRef(null)
      var pageRefs = React.useRef({})
      // 以鼠标为锚点缩放：wheel 时记下指针位置与当时的滚动量，渲染完再补滚动量，
      // 让指针指着的那个点在放大前后停在同一个屏幕位置（否则缩放总锚在页面顶部）。
      var zoomAnchorRef = React.useRef(null)
      // 「上一次打开的 PDF 已经自动落过页」的标记（换 PDF 才重置），避免和用户抢滚动
      var scrolledForRef = React.useRef('')
      // 正在落回上次那一页（这期间不许滚动测量改页码，否则刚恢复就被冲成第 1 页）
      var restoringPageRef = React.useRef(false)

      // 原生渲染（D 方案）没有逐页 DOM 可滚：把「要跳哪页」落进 pdfViewPage，
      // 由 iframe 的 #page 片段代劳。必须排在下面那条 scrollIntoView effect 之前 ——
      // 那条会在同一提交里把 pdfFocusPage 清零。
      React.useEffect(function () {
        if (store.pdfNative !== true) return
        if (!store.pdfFocusPage) return
        patch({ pdfViewPage: store.pdfFocusPage })
      }, [store.pdfFocusPage, store.pdfNative])

      // 记住「这份 PDF 看到第几页」：栅格图靠滚动测量、原生靠 #page 片段，
      // 两条路径最后都落到 pdfViewPage 上，这里统一记一次。
      React.useEffect(function () {
        if (!store.pdfRel) return
        try { rememberPdfView(state.pdfRoot, state.pdfRel, store.pdfViewPage) } catch (error) { /* 忽略 */ }
      }, [store.pdfRoot, store.pdfRel, store.pdfViewPage])

      // 原生渲染要整份 PDF 的 blob：切到一份「从没取过 blob」的 PDF（多开标签 / 刚开开关）
      // 时补取一次，否则原生分支会一直停在「正在打开原生 PDF 预览…」。
      React.useEffect(function () {
        if (store.pdfNative !== true) return
        if (!store.pdfRel || store.pdfUrl) return
        loadPdfBlob()
      }, [store.pdfNative, store.pdfRel, store.pdfUrl])

      /**
       * 正向定位后滚到目标页。
       *
       * 以前只 scrollIntoView 一次就完事：目标页隔得远时那一页还是 lazy 图、高度没占住，
       * 滚动会落偏甚至完全没动，而 pdfFocusPage 已经被清成 0 —— 再也没有第二次机会。
       * 这就是用户说的「tex 跳 PDF 老是不灵」。改成和「打开 PDF 落回上次页」同一套补跳：
       * 立刻滚一次 + 下一帧 + 120ms 再各补一次，800ms 后才认这次定位结束。
       */
      React.useEffect(function () {
        var page = store.pdfFocusPage
        if (!page) return
        var jump = function () {
          var element = pageRefs.current[page]
          if (element && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'start' })
          }
        }
        restoringPageRef.current = true
        jump()
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(jump)
        if (typeof setTimeout === 'function') {
          setTimeout(jump, 120)
          setTimeout(jump, 400)
          setTimeout(function () {
            restoringPageRef.current = false
            // 补跳期间测页码的 effect 是跳过的（restoringPageRef），所以这里把页码一并定下来，
            // 否则「第 N 页」的显示和记住的阅读位置还停在旧页。
            patch({ pdfFocusPage: 0, pdfViewPage: page })
          }, 800)
        } else {
          restoringPageRef.current = false
          patch({ pdfFocusPage: 0 })
        }
      }, [store.pdfFocusPage, store.pdfPages])

      /**
       * 打开 PDF 时落到上次看到的那一页（用户 2026-11-30）。
       * 原生渲染走 #page 片段（pdfViewPage 已经带上了），这里只管栅格图这条路径：
       * 图片是 lazy 的，第一次 scrollIntoView 可能还没占住高度，所以补两次。
       */
      React.useEffect(function () {
        var page = store.pdfViewPage
        if (!page || page <= 1) return
        if (store.pdfNative === true) return
        var key = store.pdfRoot + '|' + store.pdfRel
        if (scrolledForRef.current === key) return   // 同一份 PDF 只自动落一次，别跟用户抢滚动
        scrolledForRef.current = key
        restoringPageRef.current = true
        var jump = function () {
          var element = pageRefs.current[page]
          if (element && typeof element.scrollIntoView === 'function') {
            element.scrollIntoView({ block: 'start' })
          }
        }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(jump)
        if (typeof setTimeout === 'function') {
          setTimeout(jump, 120)
          // 落完再开闸：图片是 lazy 的，第一跳可能还没占住高度，所以 400ms 后才允许按滚动改页码
          setTimeout(function () { restoringPageRef.current = false }, 400)
        } else {
          restoringPageRef.current = false
        }
      }, [store.pdfRel, store.pdfPages, store.pdfViewPage, store.pdfNative])

      /**
       * Ctrl + 滚轮缩放。
       * 必须用原生 addEventListener 并显式 `passive:false`：React 的 onWheel 是 passive 监听，
       * preventDefault() 不生效 → 浏览器会自己去缩放页面，PDF 反而不动。
       *
       * 注意：本组件下面有三处提前 return（没 PDF / 非栅格 / 还没生成页），
       * 所有 hook 必须放在这些 return **之前** —— 否则「没 PDF → 有 PDF」时
       * hook 数量从 3 变 4，React 直接抛 #310（Rendered more hooks…）整块崩掉。
       */
      React.useEffect(function () {
        var element = scrollRef.current
        if (!element) return undefined
        var onWheel = function (event) {
          if (!event.ctrlKey && !event.metaKey) return
          event.preventDefault()
          var current = state.pdfZoom || 1
          var next = clamp(current * (event.deltaY < 0 ? 1.12 : 1 / 1.12), 0.5, 3)
          next = Math.round(next * 100) / 100
          if (next !== current) {
            // 记锚点：指针在视口里的位置 + 此刻滚动量 + 缩放比（内容宽度按 zoom 线性缩放）
            var rect = element.getBoundingClientRect()
            zoomAnchorRef.current = {
              ratio: next / current,
              px: event.clientX - rect.left,
              py: event.clientY - rect.top,
              sl: element.scrollLeft,
              st: element.scrollTop
            }
          }
          patch({ pdfZoom: next })
          persist()
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return function () { element.removeEventListener('wheel', onWheel) }
      }, [store.pdfRel, store.pdfPages, store.pdfRaster])

      // 缩放渲染完后按锚点补滚动量（useEffect 在提交后跑，此时页面宽度已是新值）
      React.useEffect(function () {
        var anchor = zoomAnchorRef.current
        if (!anchor) return
        zoomAnchorRef.current = null
        var element = scrollRef.current
        if (!element) return
        var ratio = anchor.ratio
        if (!ratio || ratio === 1) return
        var left = (anchor.sl + anchor.px) * ratio - anchor.px
        var top = (anchor.st + anchor.py) * ratio - anchor.py
        // 没溢出的方向（scrollWidth == clientWidth）滚动量恒为 0，别写成负数
        element.scrollLeft = element.scrollWidth > element.clientWidth ? Math.max(0, left) : 0
        element.scrollTop = element.scrollHeight > element.clientHeight ? Math.max(0, top) : 0
      }, [store.pdfZoom])

      /**
       * 跟着滚动更新「当前第几页」，顶栏那个「第 x / N 页」按钮读它。
       * 判定：取滚动容器顶部往下 1/3 处那条线落在哪一页里 —— 比「谁占的面积最大」
       * 更稳（放大到 300% 时一屏连一页都放不下，面积法会一直跳）。
       * 节流：滚动事件很密，一帧最多算一次；patch 前先比一次，值没变就不重渲染。
       */
      React.useEffect(function () {
        var element = scrollRef.current
        if (!element) return undefined
        var frame = 0
        var measure = function () {
          frame = 0
          var boxes = pageRefs.current || {}
          var host = element.getBoundingClientRect()
          if (!host.height) return
          var probe = host.top + host.height / 3
          var found = 0
          for (var page = 1; page <= (state.pdfPages || 0); page++) {
            var node = boxes[page]
            if (!node || typeof node.getBoundingClientRect !== 'function') continue
            var rect = node.getBoundingClientRect()
            if (rect.height <= 0) continue
            if (rect.top <= probe && rect.bottom > probe) { found = page; break }
            // 探测线在首页之上 / 末页之下时的兜底
            if (!found && rect.bottom > probe) found = page
          }
          // 正在「落回上次那一页」的窗口期内不更新页码：图片还没撑开高度，
          // 这时量出来的"第 1 页"会把刚记住的页码冲掉（跟光标记忆踩的是同一个坑）。
          if (restoringPageRef.current) return
          if (found && found !== state.pdfViewPage) patch({ pdfViewPage: found })
        }
        var onScroll = function () {
          if (frame) return
          frame = requestAnimationFrame(measure)
        }
        element.addEventListener('scroll', onScroll, { passive: true })
        measure()
        return function () {
          if (frame) cancelAnimationFrame(frame)
          element.removeEventListener('scroll', onScroll)
        }
      }, [store.pdfRel, store.pdfPages, store.pdfRaster])

      if (!store.pdfRel) return h('div', { style: Object.assign({}, S.hint, { padding: 8 }) }, '编译成功后在这里预览 PDF。')

      // 原生渲染（D 方案）：整份 PDF 交给浏览器内嵌阅读器，矢量、无需 pdftoppm。
      // 代价：拿不到逐页 DOM，SyncTeX 定位环与「滚到某页」由 #page=N 片段代劳。
      if (store.pdfNative === true) {
        if (!store.pdfUrl) return h('div', { style: Object.assign({}, S.hint, { padding: 8 }) }, '正在打开原生 PDF 预览…')
        var nativePage = clamp(Number(store.pdfViewPage) || 1, 1, Math.max(1, store.pdfPages || 1))
        return h('div', {
          style: store.pdfInvert === true ? Object.assign({}, S.pdfScroll, { filter: 'invert(1) hue-rotate(180deg)' }) : S.pdfScroll,
          className: 'ml-pdf-scroll'
        }, h('iframe', {
          // key 带页码：换页时重建 iframe，浏览器才会重新吃 #page=N 片段（改 src 片段本身不重载）
          key: 'native-' + nativePage + '-' + store.pdfRev,
          src: store.pdfUrl + (nativePage > 1 ? '#page=' + nativePage : ''),
          // 内嵌 iframe 跨文档，拿不到 PDF 坐标 → 这两种模式下「点 PDF 跳源码」做不到，
          // 只能把话说清楚，绝不假装修好了（用户要的是可预期，不是神奇）。
          title: 'PDF 原生预览（原生渲染下点页面不定位源码，切回“图片预览”后可反向定位）',
          style: {
            width: '100%', height: '100%', border: 'none', background: '#fff',
            pointerEvents: store.dragging ? 'none' : 'auto'
          }
        }))
      }

      if (!store.pdfRaster) {
        return store.pdfUrl
          ? h('iframe', {
              src: store.pdfUrl,
              title: 'PDF 预览（回退模式：点页面不定位源码）',
              style: {
                width: '100%', height: '100%', border: 'none', background: '#fff',
                pointerEvents: store.dragging ? 'none' : 'auto'
              }
            })
          : h('div', { style: Object.assign({}, S.hint, { padding: 8 }) }, '正在用浏览器内置阅读器打开 PDF…')
      }

      if (!store.pdfPages) return h('div', { style: Object.assign({}, S.hint, { padding: 8 }) }, '正在生成本地预览…')

      var zoom = store.pdfZoom || 1
      var mark = store.syncMark

      /** 点在页面上的位置 → PDF 点（1/72 英寸），交给 SyncTeX 反查源码行。 */
      var onPageClick = function (page, event) {
        var image = event.currentTarget
        var rect = image.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        var naturalWidth = image.naturalWidth || rect.width
        var naturalHeight = image.naturalHeight || rect.height
        var xPx = (event.clientX - rect.left) / rect.width * naturalWidth
        var yPx = (event.clientY - rect.top) / rect.height * naturalHeight
        var scale = 72 / PDF_DPI
        if (props.onPick) props.onPick(page, xPx * scale, yPx * scale)
      }

      var pages = []
      for (var page = 1; page <= store.pdfPages; page++) {
        var pageMark = mark && mark.page === page ? mark : null
        // 这一页的真实尺寸：幻灯片 4:3 / 16:9、横版插页都按自己的比例占位，
        // 不再一律当 A4（那会把 beamer 页纵向拉长 —— 用户报的问题）。
        var pageSize = pageSizeFor(store, page)
        // 单页容器：缩放改它的宽度，定位环按百分比绝对定位在它上面。
        // ref 必须用 IIFE 捕获当前页码 —— 用闭包里的 var page 会让所有回调都写到最后一页，
        // 于是「源码 → PDF」滚不到目标页（这就是先前 tex→pdf 不跳的元凶）。
        pages.push(h('div', {
          key: page,
          style: Object.assign({}, S.pdfPageBox, {
            width: (100 * zoom).toFixed(2) + '%',
            // 长宽比放在容器上，图片自己不写 aspect-ratio（写了会压过图片固有比例）
            aspectRatio: pageAspectFor(store, page)
          }),
          ref: function (index) {
            return function (node) {
              if (node) pageRefs.current[index] = node
              else delete pageRefs.current[index]
            }
          }(page)
        },
          h('img', {
            src: pdfPageUrl(page),
            alt: '第 ' + page + ' 页',
            title: '第 ' + page + ' / ' + store.pdfPages + ' 页 · 点击可定位到源码',
            loading: page === 1 ? 'eager' : 'lazy',
            decoding: 'async',
            draggable: false,
            style: S.pdfPage,
            // 加载完记下真实比例（/Rotate 只有像素知道），下一帧容器就按它占位
            onLoad: function (index) {
              return function (event) { rememberPageRatio(index, event.currentTarget) }
            }(page),
            onClick: function (index) {
              return function (event) { onPageClick(index, event) }
            }(page),
            onError: onPdfPageError
          }),
          pageMark
            ? h('div', {
                style: Object.assign({}, S.syncRing, {
                  left: syncPercent(pageMark.x, pageSize.width),
                  top: syncPercent(pageMark.y, pageSize.height)
                })
              })
            : null))
      }

      return h('div', {
        // 反色预览：invert + hue-rotate 让白底翻黑底、但颜色不被反成负片（PDF 阅读器夜间模式惯用）
        style: store.pdfInvert === true ? Object.assign({}, S.pdfScroll, { filter: 'invert(1) hue-rotate(180deg)' }) : S.pdfScroll,
        className: 'ml-pdf-scroll',
        ref: scrollRef,
        title: 'Ctrl + 滚轮缩放；单击页面可定位到源码'
      }, pages, h('div', { style: { textAlign: 'right', fontSize: 10.5, color: C.sub, padding: '2px 2px 8px' } },
        Math.round(zoom * 100) + '%'))
    }

    /** 编辑器右键菜单项。action 交给编辑器桥，'locate'/'indent' 等由面板自己处理。 */
    var CONTEXT_ITEMS = [
      { key: 'undo', label: '撤销', hint: 'Ctrl+Z', action: 'undo' },
      { key: 'redo', label: '重做', hint: 'Ctrl+Y', action: 'redo' },
      { key: 'sep1', separator: true },
      { key: 'cut', label: '剪切', hint: 'Ctrl+X', action: 'cut' },
      { key: 'copy', label: '复制', hint: 'Ctrl+C', action: 'copy' },
      { key: 'paste', label: '粘贴', hint: 'Ctrl+V', action: 'paste' },
      { key: 'selectAll', label: '全选', hint: 'Ctrl+A', action: 'selectAll' },
      { key: 'sep2', separator: true },
      { key: 'send', label: '发送选中内容到对话框', action: 'send' },
      { key: 'sep2b', separator: true },
      { key: 'indent', label: '智能缩进', action: 'indent' },
      { key: 'indent-all', label: '整理全文缩进', action: 'indentAll' },
      { key: 'align-table', label: '表格 & 对齐', action: 'alignTable' },
      { key: 'env-pair', label: '跳到配对的环境', action: 'envPair' },
      { key: 'sep3', separator: true },
      { key: 'locate', label: '定位到 PDF 位置', action: 'locate' }
    ]

    /** 编译方式的显示名（完整编译 / 单趟编译 / 无图编译 / 从头编译）。 */    /**
     * 编译按钮上那截进度文案：秒数 + 当前步骤（步骤太长就截断，按钮放不下）。
     * 纯函数，自测直接调。进度拿不到就返回空串（按钮只显示「取消」）。
     */
    function compileProgressText(store) {
      var info = store && store.compileProgress
      if (!info) return ''
      var secs = Math.max(0, Math.floor((Number(info.elapsedMs) || 0) / 1000))
      var head = secs >= 60
        ? Math.floor(secs / 60) + 'm' + String(secs % 60).padStart(2, '0') + 's'
        : secs + '.' + Math.floor((Number(info.elapsedMs) % 1000) / 100) + 's'
      var step = String(info.step || '').trim()
      // 步骤里的命令行很长（「运行 xelatex：C:\...\xelatex -interaction=...」）→ 只留冒号前那半句
      var colon = step.indexOf('：')
      if (colon > 0) step = step.slice(0, colon)
      if (step.length > 18) step = step.slice(0, 17) + '…'
      return step ? (head + ' · ' + step) : head
    }

    /**
     * 把任意来源的编译方式收敛成四种合法值之一。
     *
     * 为什么必须有这一步：宿主的 compile 端点对 mode 做白名单校验
     * `['quick','once','full','clean'].includes(mode) ? mode : 'full'`
     * —— 也就是说**只要传进去的字符串不在这四个里，就会被静默改成 full（有图）**。
     * 而面板的 mode 来自 localStorage，历史版本可能存过别的名字（或用户手改坏了）。
     * 那种情况下按钮标签显示的是那个野字符串，看上去「我明明选了无图」，
     * 实际发给宿主的却是 full —— 用户 2026-11-27 报的「选了无图，自动编译还是有图」正是这类。
     */
    function normalizeCompileMode(mode) {
      var raw = String(mode == null ? '' : mode).trim()
      for (var i = 0; i < COMPILE_MODES.length; i++) {
        if (COMPILE_MODES[i][0] === raw) return raw
      }
      return 'full'
    }

    function compileModeLabel(mode) {
      for (var i = 0; i < COMPILE_MODES.length; i++) {
        if (COMPILE_MODES[i][0] === mode) return COMPILE_MODES[i][1]
      }
      return mode
    }

    /** 右键菜单定位：别让菜单跑出窗口。 */
    function menuPosition(menu) {
      var width = 220
      var height = 44
      // innerWidth 在 SSR/测试环境里是 undefined → 直接做减法会变 NaN，样式就废了
      var maxX = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth - width - 8 : 800
      var maxY = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight - height - 8 : 600
      var x = Number.isFinite(Number(menu.x)) ? Number(menu.x) : 4
      var y = Number.isFinite(Number(menu.y)) ? Number(menu.y) : 4
      return {
        left: Math.max(4, Math.min(x, maxX)),
        top: Math.max(4, Math.min(y, maxY))
      }
    }

    /**
     * 第 page 页的尺寸（PDF 点）。优先级：
     *   ① 该页实测比例（onLoad 记的 naturalWidth/Height，最可靠 —— 已含 /Rotate）
     *   ② 宿主逐页给的 pageSizes（pdfinfo `Page N size:`）
     *   ③ 首页尺寸 pdfPageSize
     *   ④ A4
     * ②③ 的宽度用来把百分比换算成 pt；① 只给比例、宽度沿用 ②③。
     */
    function pageSizeFor(store, page) {
      var fallback = { width: 595.276, height: 841.89 }
      if (!store) return fallback
      var sizes = store.pdfPageSizes
      var listed = Array.isArray(sizes) && sizes[page - 1] && Number(sizes[page - 1].width) > 0
        ? { width: Number(sizes[page - 1].width), height: Number(sizes[page - 1].height) }
        : null
      var first = store.pdfPageSize && Number(store.pdfPageSize.width) > 0
        ? { width: Number(store.pdfPageSize.width), height: Number(store.pdfPageSize.height) }
        : null
      var base = listed || first || fallback
      var ratios = store.pdfPageRatios
      var measured = ratios && ratios[page]
      if (measured && Number(measured.width) > 0 && Number(measured.height) > 0) {
        // 实测只提供长宽比；宽度沿用 pdfinfo（没有就用 A4 宽）
        var width = base.width
        return { width: width, height: width * (Number(measured.height) / Number(measured.width)) }
      }
      return base
    }

    /**
     * 第 page 页在容器上的 `aspect-ratio` 值。
     * 用真实比例占位：图片还没加载时容器就已经是正确形状（不会先跳成 A4 再弹回），
     * 加载完也不会有任何拉伸 —— 幻灯片 4:3 / 16:9、横版插页都能正常显示。
     */
    function pageAspectFor(store, page) {
      var size = pageSizeFor(store, page)
      var width = Number(size.width) > 0 ? Number(size.width) : 595.276
      var height = Number(size.height) > 0 ? Number(size.height) : 841.89
      // 保留 4 位小数足够（0.0001 的误差在 1000px 宽上不到 0.1px）
      return (Math.round(width * 10000) / 10000) + ' / ' + (Math.round(height * 10000) / 10000)
    }

    /**
     * 图片加载完：把真实长宽比记进 pdfPageRatios（同一页比例一致就不 patch，避免死循环）。
     * 为什么以像素为准：pdfinfo 的 `Page size` 不含 /Rotate，而 pdftoppm 栅格化时会把旋转
     * 烘进像素 —— 旋转过的横页只有看图片本身才知道它其实是横的。
     */
    function rememberPageRatio(page, image) {
      var naturalWidth = image && Number(image.naturalWidth)
      var naturalHeight = image && Number(image.naturalHeight)
      if (!(naturalWidth > 0) || !(naturalHeight > 0)) return
      var after = naturalWidth / naturalHeight
      // 容器当前用的比例已经对得上 → 不用 patch。
      // 这条很关键：没有逐页尺寸（老宿主）时，A4 文档每页都会走到这里，
      // 若一律记下来就是几十上百次多余的重渲染。
      var current = pageSizeFor(state, page)
      if (Number(current.width) > 0 && Number(current.height) > 0) {
        var before = Number(current.width) / Number(current.height)
        if (Math.abs(before - after) / after < 0.01) return
      }
      var next = Object.assign({}, state.pdfPageRatios || {})
      next[page] = { width: naturalWidth, height: naturalHeight }
      patch({ pdfPageRatios: next })
    }

    /**
     * PDF 点坐标 → 页面里的百分比。
     * 页面图按 dpi 栅格化，但我们只需要「点在整页里的相对位置」，
     * 所以用 PDF 点 / 页面点尺寸即可（不需要图片像素宽）。拿不到尺寸就退回 A4 宽高。
     */
    function syncPercent(value, totalPt) {
      var total = Number(totalPt)
      if (!Number.isFinite(total) || total <= 0) total = 595.276
      if (value == null || !Number.isFinite(Number(value))) return '50%'
      return Math.min(100, Math.max(0, Number(value) / total * 100)).toFixed(3) + '%'
    }

    /**
     * 「一键适应窗口」的比例：整页（宽 + 高）都放进可视区。
     * 页容器宽度是相对值（100% 就是贴满面板宽，任何窗口宽度下都成立），
     * 所以适应只会往下缩 —— 高度放不下时按高度算，放得下就是 1。
     * 结果夹在 0.5–3，与 Ctrl+滚轮 / －＋ 按钮同一档范围。
     */
    function fitZoomFor(contentW, contentH, pageSize) {
      if (!(contentW > 0) || !(contentH > 0)) return 1
      var size = pageSize || {}
      var width = Number(size.width) > 0 ? Number(size.width) : 595.276
      var height = Number(size.height) > 0 ? Number(size.height) : 841.89
      var fit = Math.min(1, contentH / (contentW * (height / width)))
      return Math.round(clamp(fit, 0.5, 3) * 100) / 100
    }

    /* ------------------------------------------------------------------ *
     * PDF 投屏讲解（PPT 放映 + 演讲者视图）
     *
     * 场景：答辩时 PDF 已经是「一页 = 一张幻灯片」（PDF 没有分步动画，所以
     * 不丢内容），要的是 PPT 放映那套 —— 一块屏给观众（只有当前页）、自己那块
     * 屏显示「当前页 + 下一页 + 讲稿备注」，能翻页、能黑屏。
     *
     * 三条务实取舍（都已与用户确认）：
     *  1) 讲稿是**旁挂文件**（<PDF 基名>.notes.md，没有就退 .notes.txt），不塞进
     *     PDF、不进 localStorage —— 讲稿是项目内容，跟着项目走；
      *     （实现已改为：观众页开在系统默认浏览器里，见 /moling/present 的注释；
      *     下面这条描述只保留「全屏必须由该窗自己一次手势」这个不变的前提。）
     *  2) 观众窗 = 一次 window.open 的**单弹窗**（连开两个会被拦截），窗里先盖一个
     *     「开始放映」遮罩（整页任意处点一下也算）：浏览器规定全屏必须由**该窗口
     *     自己的用户手势**触发，这一步无解，只能让观众屏那边点一下；
     *  3) 演讲者视图是**主窗 overlay**（不是第二个弹窗），用 vanilla DOM 挂在
     *     document.body 上 —— 面板子树会被裁切（overflow:hidden），浏览器半侧又拿不到
     *     react-dom（只 require react），所以这里不能走 React。**挂 body 但只盖墨灵
     *     面板那一块**：用 [data-moling="1"] 的 getBoundingClientRect 把四边写进
     *     --ml-present-{top,left,right,bottom}，左边对话框照常可见（用户要求）。
     * ------------------------------------------------------------------ */

    /**
     * 观众屏栅格化的档位（宿主 server.js 的 PDF_DPI_MAX = 400 是上限）。
     * 96 / 144 是右栏预览也在用的老档位；288 / 400 是给投屏加的 —— 一块 1920 宽的屏要
     * 铺满一张 4:3 幻灯片大概要 460dpi，200 一定糊（用户实测「200 还是糊」）。
     * 代价是单页 PNG 体积和渲染时间都随 dpi 线性涨（本机实测 4:3 页：
     * 144 约 229KB/0.65s，288 约 615KB/1.2s，400 约 958KB/1.6s），所以默认给中间的 288。
     */
    var PRESENT_DPI_CHOICES = [96, 144, 200, 288, 400]
    var PRESENT_DPI_DEFAULT = 288
    /** 数字累积跳页：停手超过这个时间就作废，免得下次误按数字时拼出个旧页码。 */
    var PRESENT_DIGIT_WINDOW_MS = 1500

    function normalizePresentDpi(value) {
      var wanted = Number(value)
      for (var i = 0; i < PRESENT_DPI_CHOICES.length; i++) {
        if (PRESENT_DPI_CHOICES[i] === wanted) return wanted
      }
      return PRESENT_DPI_DEFAULT
    }

    /**
     * 讲稿旁挂文件的相对路径：与 PDF 同目录、同基名，后缀换成 .notes.md。
     * PowerPoint 把备注存在 pptx 里，PDF 没这个容器，所以按「同名旁挂」约定。
     */
    function notesRelFor(pdfRel) {
      var rel = String(pdfRel || '')
      if (!rel) return ''
      var cut = Math.max(rel.lastIndexOf('/'), rel.lastIndexOf('\\'))
      var dir = cut >= 0 ? rel.slice(0, cut + 1) : ''
      var name = cut >= 0 ? rel.slice(cut + 1) : rel
      var dot = name.lastIndexOf('.')
      var base = dot > 0 ? name.slice(0, dot) : name
      return dir + base + '.notes.md'
    }

    /** 先找 .notes.md，再退 .notes.txt（用户手边是什么就是什么）。 */
    function notesCandidatesFor(pdfRel) {
      var md = notesRelFor(pdfRel)
      if (!md) return []
      var dot = md.lastIndexOf('.md')
      return dot > 0 ? [md, md.slice(0, dot) + '.txt'] : [md]
    }

    /**
     * 去掉讲稿开头的文档标题（单个 # 的一级标题）。
     *
     * 讲稿文件第一行习惯写 `# 论文题目`，那是给人看的文件抬头，不是讲稿正文。
     * 不剥掉的话它会当「通用讲稿」出现在每一页顶部（渲染成一行蓝色标题），
     * 「讲稿」新建出来的骨架正是这个形状 —— 用户看到讲稿框里只有一行标题，
     * 分不清是「功能没跑通」还是「还没写」（用户报过）。
     * 只剥**第一个** H1；`##` 及以下是内容，一律不动。
     */
    function stripNotesTitle(text) {
      var body = String(text == null ? '' : text).replace(/^\s+/, '')
      if (!/^#\s+/.test(body)) return String(text == null ? '' : text)
      var cut = body.indexOf('\n')
      return cut < 0 ? '' : body.slice(cut + 1).replace(/^\s+/, '')
    }

    /**
     * 讲稿 md → 分页讲稿。
     *
     * 认三种写法（都只用一眼能看懂的标记，不引 markdown 解析库）：
     *  - 「## 3」（也可以是「### 第 3 页」/ Page 3 / Slide 3）：这一节是第 3 页的讲稿；
     *  - 单独一行的 --- 或 *** 或 ___：分页，按顺序落到第 1、2、3… 页；
     *  - 都没有：整篇当「通用讲稿」，每页都显示（写开场白最省事）。
     * 第一个分节之前的那段：有编号分节时算通用讲稿，否则就是第 1 页。
     */
    function parsePresentNotes(src) {
      // 先把 HTML 注释整段剥掉：md 里常拿 <!-- ... --> 写「这段别投出去」的备忘，
      // 渲染时它会原样出现在讲稿区（用户报过）。多行注释也要吃掉，所以是整段正则。
      var text = String(src == null ? '' : src)
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\r\n?/g, '\n')
      var out = { common: '', pages: {}, count: 0, grouped: false }
      if (!text.trim()) return out
      var lines = text.split('\n')
      var sections = []
      var current = { page: 0, lines: [] }
      var sawSplit = false
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i]
        var numbered = /^\s*#{1,6}\s*(?:第\s*)?(\d+)\s*(?:页)?\s*$/.exec(line)
          || /^\s*#{1,6}\s*(?:page|slide|p)\s*[.:#]?\s*(\d+)\s*$/i.exec(line)
        var rule = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)
        if (numbered) {
          sections.push(current)
          current = { page: Number(numbered[1]), lines: [] }
          sawSplit = true
          continue
        }
        if (rule) {
          sections.push(current)
          current = { page: 0, lines: [] }
          sawSplit = true
          continue
        }
        current.lines.push(line)
      }
      sections.push(current)
      if (!sawSplit) {
        out.common = stripNotesTitle(text.trim())
        return out
      }
      out.grouped = true
      var hasNumbered = false
      for (var n = 0; n < sections.length; n++) if (sections[n].page > 0) hasNumbered = true
      var nextPage = 1
      for (var s = 0; s < sections.length; s++) {
        var section = sections[s]
        var body = section.lines.join('\n').replace(/^\n+/, '').replace(/\n+$/, '')
        if (!body.trim()) continue
        // 有编号分节、而第一段自己没编号 → 这段是通用讲稿（开场提示、时间提醒之类）
        if (s === 0 && hasNumbered && !(section.page > 0)) { out.common = stripNotesTitle(body); continue }
        var page = section.page > 0 ? section.page : nextPage
        nextPage = page + 1
        out.pages[page] = out.pages[page] ? out.pages[page] + '\n\n' + body : body
      }
      for (var key in out.pages) if (Object.prototype.hasOwnProperty.call(out.pages, key)) out.count++
      return out
    }

    /** 取某一页要显示的讲稿：{ common: 通用段, page: 该页正文 }。 */
    function presentNotesForPage(parsed, page) {
      var box = parsed || { common: '', pages: {} }
      var pages = box.pages || {}
      var key = String(Math.floor(Number(page) || 1))
      var own = Object.prototype.hasOwnProperty.call(pages, key) ? pages[key] : ''
      return { common: String(box.common || ''), page: String(own || '') }
    }

    /**
     * 极简 markdown → HTML（讲稿只用到标题/列表/粗体/行内代码/分隔线）。
     * 先转义再套标记：讲稿里出现 < 也不能把 overlay 的 DOM 弄坏。
     * 不引依赖 —— 浏览器半侧只允许 require('react')。
     */
    function renderPresentNotesHtml(markdown) {
      var text = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n')
      if (!text.trim()) return ''
      var lines = text.split('\n')
      var html = []
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i]
        if (!line.trim()) { html.push('<div class="ml-present-gap"></div>'); continue }
        if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { html.push('<div class="ml-present-hr"></div>'); continue }
        var heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading) { html.push('<div class="ml-present-h">' + renderPresentInline(heading[2]) + '</div>'); continue }
        var bullet = /^\s*[-*+]\s+(.*)$/.exec(line)
        if (bullet) { html.push('<div class="ml-present-li">' + renderPresentInline(bullet[1]) + '</div>'); continue }
        var ordered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line)
        if (ordered) {
          html.push('<div class="ml-present-li"><span class="ml-present-num">' + ordered[1] + '.</span>' + renderPresentInline(ordered[2]) + '</div>')
          continue
        }
        html.push('<div class="ml-present-p">' + renderPresentInline(line) + '</div>')
      }
      return html.join('')
    }

    /** 行内标记：转义 & < > " 之后套 code / strong。 */
    function renderPresentInline(text) {
      var out = String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      out = out.replace(/\x60([^\x60]+)\x60/g, '<code>$1</code>')
      out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      return out
    }

    /** 新建讲稿时落一份骨架：每页一节，填起来最快。 */
    function presentNotesSkeleton(total, title) {
      var count = Math.max(1, Math.min(120, Math.floor(Number(total) || 1)))
      // 标题写成注释：它只是给人看的文件抬头，不能当「通用讲稿」显示在每一页上
      // （否则骨架一建好，讲稿框里就顶着一行蓝色标题，看着像讲稿乱了）。
      var lines = [
        '<!-- ' + String(title || '讲稿') + '：最上面这段（第一个分节之前的正文）是每页都会显示的通用提示；下面用 "## 页码" 分节写逐页讲稿，也可以改用单独一行的 --- 逐页分隔。 -->',
        ''
      ]
      for (var page = 1; page <= count; page++) lines.push('## ' + page, '', '', '')
      return lines.join('\n')
    }

    /**
     * 放映键位状态机（纯函数，离线自测就靠它）。
     *
     * 与 PPT 放映对齐：→/Space/Enter/PageDown 下页、←/PageUp/Backspace 上页、
     * Home/End 首末页、数字累积 + Enter 跳页（1.5 秒不按就作废）、B 黑屏、W 白屏、
     * N 页码角标、O 缩略图总览、? 帮助、Esc 退出（先关掉帮助/总览这一层）。
     * Shift + ←/→ 一次走 10 页。
     *
     * 注意：B/W **只黑观众窗**，讲稿层照常可见（否则自己在台上也瞎了）。
     * @param {object} input { page, total, black, white, badge, overview, help, pending, pendingAt }
     * @param {string} key 事件里的 event.key（可带 'Shift+' 之类的修饰前缀）
     * @param {number} now 时间戳（毫秒）
     * @returns {{ state: object, action: string }}
     */
    function presentKey(input, key, now) {
      var src = input || {}
      var total = Math.max(1, Math.floor(Number(src.total) || 1))
      var next = {
        page: clamp(Math.floor(Number(src.page) || 1), 1, total),
        total: total,
        black: src.black === true,
        white: src.white === true,
        badge: src.badge === true,
        overview: src.overview === true,
        help: src.help === true,
        pending: String(src.pending || ''),
        pendingAt: Number(src.pendingAt) || 0
      }
      var stamp = Number(now) || 0
      var raw = String(key == null ? '' : key)
      var shift = false
      var parts = raw.split('+')
      if (parts.length > 1) {
        for (var m = 0; m < parts.length - 1; m++) if (/^\s*shift\s*$/i.test(parts[m])) shift = true
        raw = parts[parts.length - 1]
      }
      // 数字累积过期：只影响跳页输入，别的键照常处理
      if (next.pending && stamp - next.pendingAt > PRESENT_DIGIT_WINDOW_MS) { next.pending = ''; next.pendingAt = 0 }
      var lower = raw.toLowerCase()
      var nav = function (page, action) {
        next.page = clamp(page, 1, total)
        next.pending = ''
        next.pendingAt = 0
        return { state: next, action: action }
      }
      if (/^[0-9]$/.test(lower)) {
        next.pending = (next.pending + lower).slice(-4)
        next.pendingAt = stamp
        return { state: next, action: 'typing' }
      }
      if (lower === 'enter') {
        var wanted = parseInt(next.pending, 10)
        next.pending = ''
        next.pendingAt = 0
        // 只按了 Enter、没先打数字 → 照样当「下一页」（PPT 里 Enter 就是翻页）
        if (isFinite(wanted) && wanted >= 1) return { state: next, action: 'jump' }
        return nav(next.page + 1, next.page >= total ? 'end' : 'next')
      }
      if (lower === 'escape' || lower === 'esc') {
        if (next.help) { next.help = false; return { state: next, action: 'dismiss' } }
        if (next.overview) { next.overview = false; return { state: next, action: 'dismiss' } }
        return { state: next, action: 'exit' }
      }
      if (lower === 'b') {
        next.black = !next.black
        next.white = false
        return { state: next, action: next.black ? 'black' : 'show' }
      }
      if (lower === 'w') {
        next.white = !next.white
        next.black = false
        return { state: next, action: next.white ? 'white' : 'show' }
      }
      if (lower === 'n') { next.badge = !next.badge; return { state: next, action: 'badge' } }
      if (lower === 'o') {
        next.overview = !next.overview
        if (next.overview) next.help = false
        return { state: next, action: next.overview ? 'overview' : 'dismiss' }
      }
      if (lower === '?' || lower === '/') {
        next.help = !next.help
        if (next.help) next.overview = false
        return { state: next, action: next.help ? 'help' : 'dismiss' }
      }
      if (lower === ' ' || lower === 'space' || lower === 'spacebar' || lower === 'arrowright' || lower === 'right' || lower === 'pagedown') {
        return nav(next.page + (shift ? 10 : 1), next.page >= total ? 'end' : 'next')
      }
      if (lower === 'arrowleft' || lower === 'left' || lower === 'pageup' || lower === 'backspace') {
        return nav(next.page - (shift ? 10 : 1), next.page <= 1 ? 'start' : 'prev')
      }
      if (lower === 'home') return nav(1, 'first')
      if (lower === 'end') return nav(total, 'last')
      return { state: next, action: 'none' }
    }

    /* ------------------------------------------------------------------ *
     * 放映运行时（vanilla DOM，不进 React）
     *
     * 两半：主窗里 position:fixed 的讲稿层，和一块**独立的观众屏幕**。
     *
     * 观众那一半不是 window.open 出来的子文档 —— 桌面版主进程装了
     * setWindowOpenHandler 一律 deny，about:blank 的 window.open 连窗口都建不
     * 出来（用户实测：任务栏里连闪烁都没有）。所以观众页改由宿主直接发
     * （GET /moling/present），主窗只负责用 window.open 请求它：URL 是 http(s)，
     * 桌面版会转给 shell.openExternal，于是它在系统默认浏览器里开成真正独立的
     * 窗口，能拖到第二块屏、能 F11 全屏。
     *
     * 两边是两个浏览器进程，BroadcastChannel 跨不过去，所以状态同步走宿主
     * 中转：主窗 POST 放映状态（publishPresentState）、观众页 220ms 轮询；观众页
     * POST 按键、主窗 220ms 取走（startPresentSync）。这样焦点跑到被投出去的那块
     * 屏上，翻页键照样有效。
     * ------------------------------------------------------------------ */

    var PRESENT_CHANNEL = 'moling-present'
    // 观众页 + 中转端点（宿主 lib/present.js）。
    var PRESENT_API = '/moling/present'
    // 主窗多久取一次观众窗按下的键（观众页那边轮询状态也是 220ms）。
    var PRESENT_SYNC_MS = 220
    // 整本预热的并发路数：每页一个 pdftoppm 进程，纯 CPU + 磁盘，
    // 3 路在 34 页 / 288dpi 上约 5-8 秒；再高只会互相拖慢。
    var PRESENT_WARM_CONCURRENCY = 3
    // 观众页路径：宿主 lib/present.js 负责这一前缀。
    // 打开时**必须是绝对 http(s) URL**：about:blank 与相对路径都会被桌面版的
    // setWindowOpenHandler 直接 deny（原生窗口都不建），只有 http(s) 会走
    // shell.openExternal 开在系统浏览器里。顺手带上宽高：纯浏览器里这样才能
    // 开成独立窗口，而不是当前窗口里的一条新标签页。
    var PRESENT_WINDOW_FEATURES = 'popup=yes,width=1280,height=800,left=80,top=80,'
      + 'menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=no'
    var presentRuntime = null
    // 讲稿层画在哪块上：墨灵面板根节点（[data-moling="1"]）。只用它量矩形 + 挂 ResizeObserver。
    var presentScopeEl = null

    function presentSupported() {
      if (typeof window === 'undefined' || typeof document === 'undefined') return false
      return Boolean(document.body)
    }

    /**
     * 讲稿层的配色**只用 DSH 主题 token**（--dsw-alias-*），跟工作台/对话框一个色系，
     * 不再自带一套 GitHub 深蓝（用户说过「用户界面看着带点蓝色，和周围不统一」）。
     * 每个 var() 都留硬编码兜底：万一某些注入面拿不到 token 也不至于透明。
     */
    var PRESENT_CSS = [
      // 讲稿层只盖**墨灵面板那一块**，不是整个 DSH 窗口（答辩时左边对话框还能照着看）。
      // 四边全走 CSS 变量：建层时先铺满整窗，拿到面板矩形后由 presentSyncFrame 收进面板。
      // no-drag 不能省：桌面版 Windows 顶上那条 -webkit-app-region:drag 拖拽带会吞点击
      // （用户实测报过顶栏按钮点不动）。
      '#ml-present-root{position:fixed;top:var(--ml-present-top,0px);left:var(--ml-present-left,0px);',
      'right:var(--ml-present-right,0px);bottom:var(--ml-present-bottom,0px);',
      'z-index:2147483000;display:flex;flex-direction:column;',
      '-webkit-app-region:no-drag;color-scheme:inherit;',
      'background:var(--dsw-alias-bg-base,#1e1e1e);color:var(--dsw-alias-label-primary,#e6e6e6);',
      'font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}',
      '.ml-present-head{display:flex;align-items:center;gap:6px;flex:0 0 auto;',
      'padding:6px 10px;',
      'background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.10));',
      'border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28))}',
      '.ml-present-page{font-weight:600;min-width:70px;text-align:center;font-variant-numeric:tabular-nums}',
      '.ml-present-rel{font-weight:600}',
      '.ml-present-sub{color:var(--dsw-alias-label-secondary,#9aa0a6);max-width:38vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ml-present-spacer{flex:1 1 auto}',
      // 整本预热进度条（开放映后自动跑，见 presentWarmStart）
      '.ml-present-warm{display:flex;align-items:center;gap:6px;flex:0 0 auto;color:var(--dsw-alias-label-secondary,#9aa0a6);',
      'font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.ml-present-warm-bar{width:64px;height:4px;border-radius:2px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.28));overflow:hidden}',
      '.ml-present-warm-fill{height:100%;width:0;background:var(--dsw-alias-brand-primary,#4d8bf8);transition:width 120ms linear}',
      '.ml-present-warm-ok{color:var(--dsw-alias-state-success-primary,#4f9d69)}',
      '.ml-present-warm-bad{color:var(--dsw-alias-state-error-primary,#e06c5a)}',
      '.ml-present-btn{-webkit-app-region:no-drag;height:24px;padding:0 10px;border-radius:6px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));',
      'background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary,#e6e6e6);',
      'cursor:pointer;font:inherit;white-space:nowrap}',
      '.ml-present-btn:hover{border-color:var(--dsw-alias-brand-primary,#4d8bf8);color:var(--dsw-alias-brand-primary,#4d8bf8)}',
      '.ml-present-btn-on{border-color:var(--dsw-alias-brand-primary,#4d8bf8);color:var(--dsw-alias-brand-primary,#4d8bf8)}',
      '.ml-present-btn[disabled]{opacity:.45;cursor:default}',
      '.ml-present-select{height:24px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));',
      'background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit}',
      // 版面照 PowerPoint 演讲者视图排：左大块是当前页（图 + 底部居中翻页条），
      // 右边一列上下两段 —— 上「下一张幻灯片」缩略图，下讲稿备注吃掉剩余高度。
      // 底部那一行（左翻页条 / 右计时）统一高度，两边底边才敢对齐
      '.ml-present-body{flex:1 1 auto;min-height:0;display:flex;gap:10px;padding:8px;--ml-present-bottom-h:38px}',
      '.ml-present-stage{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;gap:8px}',
      '.ml-present-stage>img{flex:1 1 auto;min-height:0;width:100%;box-sizing:border-box;object-fit:contain;',
      'background:var(--dsw-alias-bg-base,#1e1e1e);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:6px}',
      '.ml-present-foot{flex:0 0 auto;height:var(--ml-present-bottom-h,38px);box-sizing:border-box;',
      'display:flex;align-items:center;justify-content:center;gap:16px;padding:0}',
      '.ml-present-nav{width:32px;height:32px;padding:0;border-radius:50%;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));',
      'background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary,#e6e6e6);',
      'cursor:pointer;font:inherit;font-size:15px;line-height:1;',
      'display:flex;align-items:center;justify-content:center}',
      '.ml-present-nav:hover{border-color:var(--dsw-alias-brand-primary,#4d8bf8);color:var(--dsw-alias-brand-primary,#4d8bf8)}',
      '.ml-present-nav[disabled]{opacity:.35;cursor:default;border-color:var(--dsw-alias-border-l1,rgba(128,128,128,.28));color:var(--dsw-alias-label-primary,#e6e6e6)}',
      '.ml-present-foot-text{color:var(--dsw-alias-label-primary,#e6e6e6);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.ml-present-side{flex:0 0 32%;min-width:200px;max-width:560px;min-height:0;',
      'display:flex;flex-direction:column;gap:8px}',
      '.ml-present-pane{flex:0 0 auto;min-width:0;display:flex;flex-direction:column;gap:4px}',
      '.ml-present-pane>img{width:100%;max-height:36vh;box-sizing:border-box;object-fit:contain;',
      'background:var(--dsw-alias-bg-base,#1e1e1e);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:6px}',
      '.ml-present-cap{flex:0 0 auto;color:var(--dsw-alias-label-secondary,#9aa0a6)}',
      '.ml-present-notes{flex:1 1 auto;min-height:96px;overflow:auto;padding:10px 14px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:6px;',
      'background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.10));font-size:15px;line-height:1.7}',
      '.ml-present-notes .ml-present-h{color:var(--dsw-alias-brand-primary,#4d8bf8);font-weight:600;margin:4px 0}',
      '.ml-present-notes .ml-present-p{margin:2px 0}',
      '.ml-present-notes .ml-present-li{margin:2px 0 2px 4px}',
      '.ml-present-notes .ml-present-num{color:var(--dsw-alias-label-secondary,#9aa0a6);margin-right:6px}',
      '.ml-present-notes .ml-present-gap{height:8px}',
      '.ml-present-notes .ml-present-hr{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));margin:8px 0}',
      '.ml-present-notes code{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));border-radius:4px;padding:0 4px}',
      '.ml-present-notes .ml-present-common{color:var(--dsw-alias-state-warn-primary,#d99a2b);margin-bottom:8px}',
      '.ml-present-empty{color:var(--dsw-alias-label-secondary,#9aa0a6);padding:8px 0}',
      // 右下角计时：和左边翻页条同高，讲稿框底边才能跟当前页底边齐平
      '.ml-present-timer{flex:0 0 auto;height:var(--ml-present-bottom-h,38px);box-sizing:border-box;',
      'display:flex;align-items:center;justify-content:center;gap:10px;padding:0 8px;',
      'border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:6px;',
      'background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.10));color:var(--dsw-alias-label-primary,#e6e6e6)}',
      '.ml-present-timer-time{font-variant-numeric:tabular-nums;font-weight:600;font-size:15px;letter-spacing:.5px}',
      '.ml-present-timer-paused{color:var(--dsw-alias-state-warn-primary,#d99a2b)}',
      '.ml-present-layer{position:absolute;inset:0;z-index:5;background:color-mix(in srgb,var(--dsw-alias-bg-base,#1e1e1e) 94%,transparent);',
      'display:flex;flex-direction:column;padding:18px;overflow:auto}',
      '.ml-present-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}',
      '.ml-present-thumb{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:6px;overflow:hidden;cursor:pointer;background:var(--dsw-alias-bg-base,#1e1e1e)}',
      '.ml-present-thumb img{display:block;width:100%}',
      '.ml-present-thumb-cur{border-color:var(--dsw-alias-brand-primary,#4d8bf8)}',
      '.ml-present-help{max-width:640px;margin:auto;line-height:2}',
      '.ml-present-help b{display:inline-block;min-width:150px;color:var(--dsw-alias-brand-primary,#4d8bf8)}'
    ].join('')

    /**
     * 桌面版把原生标题栏换成了 titleBarOverlay：窗口顶上那条带子既是
     * -webkit-app-region:drag 的拖拽区（会吞掉点击），又盖在页面最上面一行之上。
     * 讲稿层是全屏浮层，必须整块让开它，否则顶栏按钮收不到点击、右上角
     * 「退出放映」还会被原生最小化/最大化/关闭压住。
     *
     * 用 DSH 自己声明的 --dsh-frame-top-clearance（Windows = 标题栏高度 40px，
     * macOS = 48px 给红绿灯，纯浏览器里根本不声明 → 0）。别自己判
     * data-fullscreen：那条带子和 .frame 的 padding-top 全屏时都不重置，
     * 按 data-fullscreen 归零反而会把顶栏塞回拖拽带里。
     */
    function presentTitlebarOffset() {
      try {
        var doc = document.documentElement
        if (!doc) return 0
        var style = window.getComputedStyle(doc)
        var clearance = parseFloat(style.getPropertyValue('--dsh-frame-top-clearance'))
        if (!(Number.isFinite(clearance) && clearance > 0)) {
          clearance = parseFloat(style.getPropertyValue('--dsh-windows-titlebar-height'))
        }
        return Number.isFinite(clearance) && clearance > 0 ? clearance : 0
      } catch (error) {
        return 0
      }
    }

    /** 建一个带 class 的节点（讲稿层全部走 class + PRESENT_CSS，不写内联样式）。 */
    function presentNode(tag, className, text) {
      var node = document.createElement(tag)
      if (className) node.className = className
      if (text != null) node.textContent = String(text)
      return node
    }

    /**
     * 换图时**先预加载再换 src**：直接改 src 会立刻清空当前画面（投影上闪一下白），
     * 这在答辩现场很难看。加载失败就保留上一张，绝不留白屏。
     */
    function presentSwapImage(img, url) {
      if (!img) return
      if (!url) return
      if (img.getAttribute('data-src') === url) return
      img.setAttribute('data-src', url)
      var loader = new Image()
      loader.onload = function () {
        if (img.getAttribute('data-src') === url) img.src = url
      }
      loader.src = url
    }

    function presentImageUrl(rt, page) {
      return pdfPageUrl(page, rt.ctx.dpi, rt.ctx)
    }

    /**
     * 预热进度的纯函数（自测直接调）：返回 null 表示这一格不显示。
     * token = 正在跑；done = 已经跑完那次的结果（留着是给用户看「预热完成」，
     * 答辩现场最想看到的就是这一行字）。
     */
    function presentWarmView(token, done) {
      if (token) {
        var total = Math.max(1, token.total)
        return {
          text: '预热 ' + token.done + '/' + token.total,
          cls: '',
          width: Math.min(100, Math.round((token.done / total) * 100))
        }
      }
      if (done) {
        if (done.failed > 0) {
          return { text: '预热 ' + done.failed + ' 页失败', cls: 'ml-present-warm-bad', width: 100 }
        }
        return { text: '预热完成 ' + done.total + ' 页', cls: 'ml-present-warm-ok', width: 100 }
      }
      return null
    }

    function presentWarmPaint(rt) {
      if (!rt || !rt.nodes || !rt.nodes.warm) return
      var nodes = rt.nodes
      var view = presentWarmView(rt.warm, rt.warmDone)
      if (!view) { nodes.warm.style.display = 'none'; return }
      nodes.warm.style.display = 'flex'
      nodes.warmFill.style.width = view.width + '%'
      nodes.warmText.className = view.cls
      nodes.warmText.textContent = view.text
    }

    /** 停掉正在跑的预热（换 DPI / 重编译 / 退出放映都要先停，否则旧 rev 的图白跑）。 */
    function presentWarmCancel(rt) {
      if (!rt || !rt.warm) return
      rt.warm.cancelled = true
      // 掐掉在飞的请求：不掐的话宿主那边的 pdftoppm 还会把旧 DPI 的整本跑完，
      // 白烧几分钟 CPU（而且落进缓存的是没人再要的档位）。
      try { if (rt.warm.abort) rt.warm.abort.abort() } catch (error) { /* 已结束 */ }
      rt.warm = null
    }

    /**
     * 整本预热：按当前 DPI 把 1..N 页全栅格化一遍，之后任何跳页都是现成的。
     *
     * 为什么值得做：平时只预取 ±1 页，评委问「第 20 页那张图」时现场跑
     * pdftoppm（288dpi 约 0.2-0.5 秒/页）就是一秒白屏，答辩里很难看。
     *
     * 缓存键 = PDF 绝对路径 + mtime + dpi + 页码（宿主 lib/server.js:404），
     * 所以**重编译一次、换一次 DPI，预热就全作废** —— 这两种情况都在下面
     * 重新起一轮，不指望用户自己想明白。
     */
    function presentWarmStart(rt) {
      if (!rt || presentRuntime !== rt) return
      presentWarmCancel(rt)
      rt.warmDone = null
      var total = Math.max(1, rt.key.total)
      var token = { total: total, done: 0, failed: 0, next: 1, cancelled: false, abort: null }
      try { if (typeof AbortController === 'function') token.abort = new AbortController() } catch (error) { token.abort = null }
      rt.warm = token
      presentWarmPaint(rt)
      var launched = 0

      var finish = function () {
        if (token.cancelled || presentRuntime !== rt) return
        rt.warm = null
        rt.warmDone = { total: total, failed: token.failed }
        presentWarmPaint(rt)
      }

      var pump = function () {
        if (token.cancelled || presentRuntime !== rt) return
        while (launched < PRESENT_WARM_CONCURRENCY && token.next <= total) {
          launched++
          warmOne(token.next++)
        }
        if (launched === 0 && token.next > total) finish()
      }

      var warmOne = function (page) {
        var url = presentImageUrl(rt, page)
        // 走默认缓存语义：这一趟同时暖「宿主磁盘缓存」和「浏览器 HTTP 缓存」，
        // 之后 <img> 换图直接就命中，不用再走一趟网络。
        fetch(url, {
          credentials: 'same-origin',
          signal: token.abort ? token.abort.signal : undefined
        })
          .then(function (response) {
            if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : '?'))
            return response.arrayBuffer()
          })
          .catch(function (error) {
            // 自己取消的不算失败（换 DPI / 重编译 / 退出放映都会走到这）
            if (token.cancelled || (error && error.name === 'AbortError')) return
            token.failed++
          })
          .then(function () {
            launched--
            token.done++
            if (token.cancelled || presentRuntime !== rt) return
            presentWarmPaint(rt)
            if (launched === 0 && token.next > total) { finish(); return }
            pump()
          })
      }

      pump()
    }

    /**
     * 定位范围 = 墨灵面板（不是整个 DSH 窗口）。
     *
     * `[data-moling="1"]` 是面板根节点的标记（启动页 / 工作台 / 模板弹窗上都有），
     * 非当前会话的右栏子树是 `hidden` 隐藏的，所以从后往前挑第一个「真的占地方」的
     * （有矩形、offsetParent 不为空）—— 挑错了就会框到看不见的那份上。
     */
    function presentScopeElement() {
      try {
        if (typeof document.querySelectorAll !== 'function') return null
        var nodes = document.querySelectorAll('[data-moling="1"]')
        for (var i = nodes.length - 1; i >= 0; i--) {
          var el = nodes[i]
          if (!el || el.hidden || !el.offsetParent) continue
          var rect = el.getBoundingClientRect()
          if (rect && rect.width > 0 && rect.height > 0) return el
        }
      } catch (error) { /* 没有 DOM（自测里） */ }
      return null
    }

    /** 面板矩形（视口坐标）。拿不到返回 null —— 调用方回退整窗或沿用上一次的矩形。 */
    function presentFrameRect() {
      var el = presentScopeEl
      if (!el || !el.isConnected) el = presentScopeElement()
      if (!el) return null
      try {
        var rect = el.getBoundingClientRect()
        if (rect && rect.width > 0 && rect.height > 0) return rect
      } catch (error) { /* ignore */ }
      return null
    }

    /** 四边铺满整窗（建层初值，也是找不到面板时的兜底 —— 让开原生标题栏那条拖拽带）。 */
    function presentFillWindow(root) {
      if (!root || !root.style) return
      try {
        root.style.setProperty('--ml-present-left', '0px')
        root.style.setProperty('--ml-present-right', '0px')
        root.style.setProperty('--ml-present-bottom', '0px')
        root.style.setProperty('--ml-present-top', presentTitlebarOffset() + 'px')
      } catch (error) { /* 节点已经摘掉 */ }
    }

    /**
     * 面板矩形 → 讲稿层四边的 CSS 值（纯函数，自测直接驱动）。
     * 负数一律夹成 0；量不到窗口时按「面板多宽」兜底，不让 right/bottom 变成 NaN。
     */
    function presentFrameBox(rect, winW, winH) {
      if (!rect) return null
      var w = Number(winW) > 0 ? Number(winW) : Number(rect.right) || 0
      var h = Number(winH) > 0 ? Number(winH) : Number(rect.bottom) || 0
      return {
        left: Math.round(rect.left) + 'px',
        top: Math.round(rect.top) + 'px',
        right: Math.max(0, Math.round(w - rect.right)) + 'px',
        bottom: Math.max(0, Math.round(h - rect.bottom)) + 'px'
      }
    }

    /**
     * 把「墨灵面板的矩形」写进讲稿层的 CSS 变量（窗口尺寸 / 面板拖宽 / 全屏变化后重算）。
     *
     * 面板被藏起来（切走标签页、窗口最小化）时 getBoundingClientRect 会变成全 0，
     * 这时**沿用上一次的矩形**，不要跳回整窗 —— 否则一缩窗讲稿层就弹到对话框上去。
     */
    function presentSyncFrame() {
      var rt = presentRuntime
      if (!rt || !rt.nodes || !rt.nodes.root) return
      var root = rt.nodes.root
      var rect = presentFrameRect()
      if (rect) rt.frame = rect
      else if (rt.frame) rect = rt.frame
      if (!rect) { presentFillWindow(root); return }
      var box = presentFrameBox(rect, window.innerWidth || 0, window.innerHeight || 0)
      if (!box) { presentFillWindow(root); return }
      // 顶边不许落进原生标题栏那条拖拽带：桌面版 Windows 的 -webkit-app-region:drag
      // 会吞掉鼠标点击（用户实测报过「讲稿层顶栏按钮点不动」）。面板通常就贴在标题栏
      // 下面（top ≈ clearance），这条兜底正常不生效；真生效时宁可短一截也不能点不动。
      var clearance = presentTitlebarOffset()
      if (clearance > 0 && (parseFloat(box.top) || 0) < clearance) box.top = clearance + 'px'
      try {
        root.style.setProperty('--ml-present-left', box.left)
        root.style.setProperty('--ml-present-top', box.top)
        root.style.setProperty('--ml-present-right', box.right)
        root.style.setProperty('--ml-present-bottom', box.bottom)
      } catch (error) { /* 节点已经摘掉 */ }
    }

    /** 盯住墨灵面板的尺寸变化（拖分栏、缩放窗口都会改它）。 */
    function presentWatchScope(rt) {
      presentStopWatchScope(rt)
      if (!rt || typeof ResizeObserver !== 'function') return
      var el = presentScopeEl
      if (!el) return
      try {
        rt.scopeObserver = new ResizeObserver(function () { presentSyncFrame() })
        rt.scopeObserver.observe(el)
      } catch (error) { rt.scopeObserver = null }
    }

    function presentStopWatchScope(rt) {
      if (!rt || !rt.scopeObserver) return
      try { rt.scopeObserver.disconnect() } catch (error) { /* ignore */ }
      rt.scopeObserver = null
    }

    /** 建讲稿层（主窗）。只建一次；关掉时整块摘掉。 */
    function buildPresentOverlay(rt) {
      var root = presentNode('div')
      root.id = 'ml-present-root'
      // 先铺满整窗；openPresent 里会立刻 presentSyncFrame 收进墨灵面板
      presentFillWindow(root)
      var style = document.createElement('style')
      style.textContent = PRESENT_CSS
      root.appendChild(style)

      var head = presentNode('div', 'ml-present-head')
      var btnPrev = presentNode('button', 'ml-present-btn', '←')
      btnPrev.title = '上一页（← / PageUp）'
      var pageLabel = presentNode('span', 'ml-present-page', '')
      var btnNext = presentNode('button', 'ml-present-btn', '→')
      btnNext.title = '下一页（→ / 空格 / Enter）'
      var title = presentNode('span', 'ml-present-rel', rt.ctx.title || '')
      var sub = presentNode('span', 'ml-present-sub', '')
      var spacer = presentNode('span', 'ml-present-spacer')

      var dpiSelect = document.createElement('select')
      dpiSelect.className = 'ml-present-select'
      dpiSelect.title = '观众屏清晰度（只影响投屏取图的 DPI）'
      for (var d = 0; d < PRESENT_DPI_CHOICES.length; d++) {
        var option = document.createElement('option')
        option.value = String(PRESENT_DPI_CHOICES[d])
        option.textContent = PRESENT_DPI_CHOICES[d] + ' dpi'
        if (PRESENT_DPI_CHOICES[d] === rt.ctx.dpi) option.selected = true
        dpiSelect.appendChild(option)
      }
      dpiSelect.addEventListener('change', function () {
        var wanted = normalizePresentDpi(dpiSelect.value)
        rt.ctx.dpi = wanted
        patch({ presentDpi: wanted })
        persist()
        // 换 DPI 后所有已取过的图都要重取（含观众窗那张和总览缩略图）
        var imgs = root.querySelectorAll('img[data-src]')
        for (var i = 0; i < imgs.length; i++) imgs[i].removeAttribute('data-src')
        var thumbs = root.querySelectorAll('img[data-thumb-page]')
        for (var t = 0; t < thumbs.length; t++) thumbs[t].removeAttribute('src')
        // 观众页自己按 dpi 轮询取图，这边不用（也够不着）它的 DOM
        renderPresent()
        // 缓存键含 dpi：换了档，上一轮预热的图全用不上了，重跑一遍
        presentWarmStart(rt)
      })

      // 观众窗开在系统浏览器里：那个窗口我们拿不到引用，搬不了一点。
      // 这个按钮退化成「把那边重新叫出来」——关掉了 / 被浏览器拦了都能救一下。
      var btnAudience = presentNode('button', 'ml-present-btn', '观众窗')
      btnAudience.title = '再开一次观众窗口（拖到第二块屏；进全屏点一下画面，或按 F11）'
      btnAudience.addEventListener('click', function () {
        openPresentAudience(rt)
      })

      var btnBlack = presentNode('button', 'ml-present-btn', '黑屏')
      btnBlack.title = '观众屏全黑，讲稿照常可见（B）'
      var btnWhite = presentNode('button', 'ml-present-btn', '白屏')
      btnWhite.title = '观众屏全白（W）'
      var btnOverview = presentNode('button', 'ml-present-btn', '总览')
      btnOverview.title = '缩略图总览（O）'
      var btnNotes = presentNode('button', 'ml-present-btn', '讲稿')
      btnNotes.title = '打开 / 新建旁挂讲稿（<PDF 基名>.notes.md）'
      var btnHelp = presentNode('button', 'ml-present-btn', '?')
      btnHelp.title = '键位帮助（?）'
      var btnExit = presentNode('button', 'ml-present-btn', '退出放映')
      btnExit.title = '退出放映并停在这一页（Esc）'

      btnPrev.addEventListener('click', function () { presentStep(-1) })
      btnNext.addEventListener('click', function () { presentStep(1) })
      btnBlack.addEventListener('click', function () { presentToggle('black') })
      btnWhite.addEventListener('click', function () { presentToggle('white') })
      btnOverview.addEventListener('click', function () { presentToggle('overview') })
      btnHelp.addEventListener('click', function () { presentToggle('help') })
      btnNotes.addEventListener('click', function () { openPresentNotes() })
      btnExit.addEventListener('click', function () { stopPresent('user') })

      // 整本预热进度：开放映后自动跑（见 presentWarmStart），跑完变成「预热完成 N 页」
      var warm = presentNode('div', 'ml-present-warm')
      warm.style.display = 'none'
      warm.title = '整本预热：把全部页按当前 DPI 先渲染一遍，之后跳页零等待。点一下重新预热'
      var warmBar = presentNode('div', 'ml-present-warm-bar')
      var warmFill = presentNode('div', 'ml-present-warm-fill')
      warmBar.appendChild(warmFill)
      var warmText = presentNode('span', null, '')
      warm.appendChild(warmBar)
      warm.appendChild(warmText)
      warm.addEventListener('click', function () {
        if (presentRuntime === rt) presentWarmStart(rt)
      })

      head.appendChild(pageLabel)
      head.appendChild(btnPrev)
      head.appendChild(btnNext)
      head.appendChild(title)
      head.appendChild(sub)
      head.appendChild(warm)
      head.appendChild(spacer)
      head.appendChild(btnAudience)
      head.appendChild(dpiSelect)
      head.appendChild(btnBlack)
      head.appendChild(btnWhite)
      head.appendChild(btnOverview)
      head.appendChild(btnNotes)
      head.appendChild(btnHelp)
      head.appendChild(btnExit)

      // 左大块：当前页 + 底部居中「‹ 第 N 张幻灯片，共 M 张 ›」
      var body = presentNode('div', 'ml-present-body')
      var stage = presentNode('div', 'ml-present-stage')
      var curImg = document.createElement('img')
      curImg.alt = '当前页'
      var foot = presentNode('div', 'ml-present-foot')
      var footPrev = presentNode('button', 'ml-present-nav', '‹')
      footPrev.title = '上一页（← / PageUp）'
      var footText = presentNode('span', 'ml-present-foot-text', '')
      var footNext = presentNode('button', 'ml-present-nav', '›')
      footNext.title = '下一页（→ / 空格 / Enter）'
      footPrev.addEventListener('click', function () { presentStep(-1) })
      footNext.addEventListener('click', function () { presentStep(1) })
      foot.appendChild(footPrev)
      foot.appendChild(footText)
      foot.appendChild(footNext)
      stage.appendChild(curImg)
      stage.appendChild(foot)

      // 右列：上「下一张幻灯片」缩略图，下讲稿备注（吃掉剩余高度）
      var side = presentNode('div', 'ml-present-side')
      var nextPane = presentNode('div', 'ml-present-pane')
      var nextCap = presentNode('div', 'ml-present-cap', '下一张幻灯片')
      var nextImg = document.createElement('img')
      nextImg.alt = '下一张幻灯片'
      nextPane.appendChild(nextCap)
      nextPane.appendChild(nextImg)
      var notes = presentNode('div', 'ml-present-notes')
      // 右下角计时：高度和左边那条翻页条一样，讲稿框底边才跟当前页底边齐平。
      // 计时从开放映开始跑，点数字暂停/继续，点 ↺ 归零（答辩掐时间用）。
      var timer = presentNode('div', 'ml-present-timer')
      var timerText = presentNode('span', 'ml-present-timer-time', '00:00')
      timerText.title = '计时（从开放映起算）：点一下暂停 / 继续'
      timerText.addEventListener('click', function () { presentTimerToggle(rt) })
      var timerReset = presentNode('button', 'ml-present-btn', '↺')
      timerReset.title = '计时归零（重新计时不重开放映）'
      timerReset.addEventListener('click', function () { presentTimerReset(rt) })
      timer.appendChild(timerText)
      timer.appendChild(timerReset)
      side.appendChild(nextPane)
      side.appendChild(notes)
      side.appendChild(timer)
      body.appendChild(stage)
      body.appendChild(side)

      var overview = presentNode('div', 'ml-present-layer')
      overview.style.display = 'none'
      var overviewGrid = presentNode('div', 'ml-present-grid')
      for (var page = 1; page <= rt.key.total; page++) {
        var thumb = presentNode('div', 'ml-present-thumb')
        thumb.setAttribute('data-page', String(page))
        var thumbImg = document.createElement('img')
        thumbImg.alt = '第 ' + page + ' 页'
        thumbImg.setAttribute('data-thumb-page', String(page))
        thumbImg.loading = 'lazy'
        // 先不取图：总览第一次打开时才填（长 deck 一次打上百个图请求很费）
        thumb.appendChild(thumbImg)
        thumb.addEventListener('click', function (event) {
          var target = event.currentTarget
          presentGoto(Number(target.getAttribute('data-page')) || 1)
          rt.key.overview = false
          renderPresent()
        })
        overviewGrid.appendChild(thumb)
      }
      overview.appendChild(overviewGrid)

      var help = presentNode('div', 'ml-present-layer')
      help.style.display = 'none'
      var helpBox = presentNode('div', 'ml-present-help')
      var helpHtml = [
        ['→ / 空格 / Enter / PageDown', '下一页'],
        ['← / PageUp / Backspace', '上一页'],
        ['Shift + ← / →', '一次走 10 页'],
        ['Home / End', '首页 / 末页'],
        ['数字 + Enter', '跳到第 N 页（1.5 秒内连按有效）'],
        ['B / W', '观众屏黑屏 / 白屏（只影响观众屏）'],
        ['N', '观众屏页码角标'],
        ['观众窗', '点顶栏「观众窗」再把观众页叫出来一次（拖到第二块屏；在那一页点一下画面就进全屏）'],
        ['O', '缩略图总览'],
        ['?', '这份帮助'],
        ['Esc', '关掉帮助 / 总览，否则退出放映']
      ]
      for (var k = 0; k < helpHtml.length; k++) {
        var row = presentNode('div')
        row.appendChild(presentNode('b', null, helpHtml[k][0]))
        row.appendChild(presentNode('span', null, helpHtml[k][1]))
        helpBox.appendChild(row)
      }
      help.appendChild(helpBox)

      root.appendChild(head)
      root.appendChild(body)
      root.appendChild(overview)
      root.appendChild(help)
      // 讲稿层挂在 body 上：面板子树有 overflow 裁剪，挂进去会被切
      document.body.appendChild(root)

      rt.nodes = {
        root: root, pageLabel: pageLabel, title: title, sub: sub,
        curImg: curImg, nextImg: nextImg, nextCap: nextCap,
        footText: footText, footPrev: footPrev, footNext: footNext, timerText: timerText,
        notes: notes, overview: overview, help: help, overviewGrid: overviewGrid,
        btnBlack: btnBlack, btnWhite: btnWhite, btnOverview: btnOverview,
        btnHelp: btnHelp, btnAudience: btnAudience, dpiSelect: dpiSelect,
        warm: warm, warmFill: warmFill, warmText: warmText
      }
    }

    /**
     * 记下观众窗。
     *
     * 不再往里 document.write —— 观众页由宿主发（/moling/present），这个窗口
     * 是系统浏览器里的一个独立页面。桌面版里 window.open 会返回 null（主进程把
     * 开窗请求转给了 shell.openExternal），那**不算失败**：窗口确实开出来了，
     * 只是我们拿不到它的引用（也就不用再 close 它）。
     */
    function attachPresentWindow(rt, win) {
      rt.win = win && !win.closed ? win : null
      if (!rt.win) return
      try { rt.win.focus() } catch (error) { /* 有些窗口管理器不让抢焦点 */ }
    }

    /**
     * 把放映状态推给宿主，观众页那边 220ms 轮一次拿到它。
     *
     * 为什么不用 BroadcastChannel：观众页开在系统浏览器里，跟主窗是两个进程，
     * 通道跨不过去。所以状态走 HTTP 中转（同机 127.0.0.1，一个几十字节的 JSON）。
     */
    var presentPublishing = false
    var presentPendingPublish = false
    function publishPresentState(rt) {
      if (!rt) return
      if (presentPublishing) { presentPendingPublish = true; return }
      presentPublishing = true
      var body = {
        root: rt.ctx.pdfRoot,
        path: rt.ctx.pdfRel,
        rev: rt.ctx.pdfRev,
        dpi: rt.ctx.dpi,
        title: rt.ctx.title,
        page: rt.key.page,
        total: rt.key.total,
        black: Boolean(rt.key.black),
        white: Boolean(rt.key.white),
        badge: Boolean(rt.key.badge),
        live: true
      }
      fetch(PRESENT_API + '/state', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }).catch(function () { /* 宿主临时不在：下一轮心跳会补 */ })
        .then(function () {
          presentPublishing = false
          if (presentPendingPublish && presentRuntime === rt) {
            presentPendingPublish = false
            publishPresentState(rt)
          }
        })
    }

    /** 告诉观众页「收摊了」：它会把画面换成「放映已结束」。 */
    function publishPresentStop(rt) {
      if (!rt) return
      var body = { root: rt.ctx.pdfRoot, path: rt.ctx.pdfRel, rev: rt.ctx.pdfRev, page: rt.key.page, total: rt.key.total, live: false }
      try {
        fetch(PRESENT_API + '/state', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          keepalive: true
        }).catch(function () { /* ignore */ })
      } catch (error) { /* ignore */ }
    }

    /**
     * 轮询观众页按下的键。
     *
     * 观众页在另一块屏上、焦点也在那边，它的 keydown 只能 POST 回宿主；
     * 主窗这边 220ms 取一次，交给同一套 presentKey 状态机 —— 于是翻页、黑屏、
     * 退出这些在设计上和主窗自己按键完全一致。
     */
    function startPresentSync(rt) {
      stopPresentSync(rt)
      rt.syncTimer = setInterval(function () {
        if (presentRuntime !== rt) { stopPresentSync(rt); return }
        fetch(PRESENT_API + '/key', { credentials: 'same-origin', cache: 'no-store' })
          .then(function (response) { return response.json() })
          .then(function (json) {
            if (presentRuntime !== rt) return
            var value = (json && json.value) || null
            var keys = (value && value.keys) || []
            for (var i = 0; i < keys.length; i++) handlePresentKey(keys[i])
          })
          .catch(function () { /* 宿主临时不在：下一轮再取 */ })
      }, PRESENT_SYNC_MS)
    }

    function stopPresentSync(rt) {
      if (rt && rt.syncTimer) { clearInterval(rt.syncTimer); rt.syncTimer = null }
    }

    /**
     * 右下角计时（答辩掐时间用）。
     *
     * 从开放映那一刻起算，跟幻灯片无关：翻页、跳页都不重来，只有点 ↺ 才归零。
     * 走 500ms 一跳的纯文本刷新（分钟级），不碰 renderPresent —— 那里每帧要换图，
     * 计时每半秒调一次会把整块重画一遍，没必要。
     */
    function presentTimerText(rt) {
      var ms = rt.timer && rt.timer.elapsed ? rt.timer.elapsed : 0
      if (rt.timer && !rt.timer.paused && rt.timer.since) ms += Date.now() - rt.timer.since
      var total = Math.max(0, Math.floor(ms / 1000))
      var hh = Math.floor(total / 3600)
      var mm = Math.floor((total % 3600) / 60)
      var ss = total % 60
      var pad = function (n) { return (n < 10 ? '0' : '') + n }
      return hh > 0 ? (hh + ':' + pad(mm) + ':' + pad(ss)) : (pad(mm) + ':' + pad(ss))
    }

    function presentTimerPaint(rt) {
      if (!rt || !rt.nodes || !rt.nodes.timerText) return
      var paused = Boolean(rt.timer && rt.timer.paused)
      rt.nodes.timerText.textContent = presentTimerText(rt)
      rt.nodes.timerText.className = 'ml-present-timer-time' + (paused ? ' ml-present-timer-paused' : '')
    }

    function presentTimerStart(rt) {
      if (!rt || !rt.nodes) return
      rt.timer = { elapsed: 0, since: Date.now(), paused: false, tick: null }
      presentTimerStopTick(rt)
      rt.timer.tick = setInterval(function () {
        if (presentRuntime !== rt) { presentTimerStopTick(rt); return }
        presentTimerPaint(rt)
      }, 500)
      presentTimerPaint(rt)
    }

    function presentTimerStopTick(rt) {
      if (rt && rt.timer && rt.timer.tick) { clearInterval(rt.timer.tick); rt.timer.tick = null }
    }

    /** 退出放映：定时器必须摘掉，否则人会走但 interval 还在（僵尸定时器）。 */
    function presentTimerStop(rt) {
      presentTimerStopTick(rt)
      if (rt) rt.timer = null
    }

    /** 点数字：暂停 / 继续。 */
    function presentTimerToggle(rt) {
      if (!rt || !rt.timer) return
      if (rt.timer.paused) {
        rt.timer.since = Date.now()
        rt.timer.paused = false
      } else {
        rt.timer.elapsed += Date.now() - rt.timer.since
        rt.timer.since = 0
        rt.timer.paused = true
      }
      presentTimerPaint(rt)
    }

    /** 点 ↺：归零并继续跑（不重新开放映）。 */
    function presentTimerReset(rt) {
      if (!rt || !rt.timer) return
      rt.timer.elapsed = 0
      rt.timer.since = rt.timer.paused ? 0 : Date.now()
      presentTimerPaint(rt)
    }

    /** 讲稿层 + 观众窗一起重画（唯一出口，任何状态变化都走它）。 */
    function renderPresent() {
      var rt = presentRuntime
      if (!rt || !rt.nodes) return
      var nodes = rt.nodes
      nodes.pageLabel.textContent = rt.key.page + ' / ' + rt.key.total
      nodes.sub.textContent = rt.key.pending ? ('跳页：' + rt.key.pending + '（Enter 确认）') : (rt.notesRel || (rt.notesMissing ? '没有旁挂讲稿（点「讲稿」新建）' : ''))
      nodes.footText.textContent = '第 ' + rt.key.page + ' 张幻灯片，共 ' + rt.key.total + ' 张'
      nodes.footPrev.disabled = rt.key.page <= 1
      nodes.footNext.disabled = rt.key.page >= rt.key.total
      presentSwapImage(nodes.curImg, presentImageUrl(rt, rt.key.page))
      var hasNext = rt.key.page < rt.key.total
      nodes.nextImg.style.visibility = hasNext ? 'visible' : 'hidden'
      nodes.nextCap.textContent = hasNext ? ('下一张幻灯片 · 第 ' + (rt.key.page + 1) + ' 页') : '下一张幻灯片 · 已是最后一页'
      if (hasNext) presentSwapImage(nodes.nextImg, presentImageUrl(rt, rt.key.page + 1))

      var shown = presentNotesForPage(rt.notes, rt.key.page)
      var html = ''
      if (shown.common) html += '<div class="ml-present-common">' + renderPresentNotesHtml(shown.common) + '</div>'
      if (shown.page) html += renderPresentNotesHtml(shown.page)
      // 这一页自己没写讲稿 → 明说一句「还没写」。
      // 以前只有整块为空才提示，于是「骨架文件」（通用段有标题、逐页全空）看着像功能坏了：
      // 讲稿框里只有一行蓝色标题，用户分不清是没写还是没跑通（用户报过）。
      if (!String(shown.page || '').trim()) {
        html += '<div class="ml-present-empty">这一页还没有讲稿。点顶栏「讲稿」写一份，或直接写 <code>'
          + String(rt.ctx.title || '').replace(/\.[^./\\]*$/, '') + '.notes.md</code>（与 PDF 同目录）。</div>'
      }
      nodes.notes.innerHTML = html

      nodes.btnBlack.className = 'ml-present-btn' + (rt.key.black ? ' ml-present-btn-on' : '')
      nodes.btnWhite.className = 'ml-present-btn' + (rt.key.white ? ' ml-present-btn-on' : '')
      nodes.btnOverview.className = 'ml-present-btn' + (rt.key.overview ? ' ml-present-btn-on' : '')
      nodes.btnHelp.className = 'ml-present-btn' + (rt.key.help ? ' ml-present-btn-on' : '')
      nodes.overview.style.display = rt.key.overview ? 'flex' : 'none'
      nodes.help.style.display = rt.key.help ? 'flex' : 'none'
      var thumbs = nodes.overviewGrid.children
      for (var i = 0; i < thumbs.length; i++) {
        var on = (i + 1) === rt.key.page
        thumbs[i].className = 'ml-present-thumb' + (on ? ' ml-present-thumb-cur' : '')
        if (rt.key.overview) {
          // 缩略图直接用当前 DPI 那份（预热已经把它取进浏览器缓存了）：
          // 跳页后不再为总览额外打一轮 96dpi 请求。
          var thumbImg = thumbs[i].firstChild
          if (thumbImg && !thumbImg.getAttribute('src')) {
            thumbImg.src = presentImageUrl(rt, i + 1)
          }
        }
      }
      // 推给宿主，观众页那边轮询跟上（两窗是两个进程，没有共享内存可依赖）
      publishPresentState(rt)
      // 右栏 PDF 也跟到这一页（PdfPane 的 pdfFocusPage effect 会消费它）
      if (state.presentOn) patch({ pdfFocusPage: rt.key.page, pdfViewPage: rt.key.page })
    }

    function presentGoto(page) {
      var rt = presentRuntime
      if (!rt) return
      var next = presentKey({
        page: page, total: rt.key.total,
        black: rt.key.black, white: rt.key.white, badge: rt.key.badge,
        overview: rt.key.overview, help: rt.key.help
      }, 'Home', 0)
      rt.key = next.state
      rt.key.page = clamp(Math.floor(Number(page) || 1), 1, rt.key.total)
      renderPresent()
    }

    function presentStep(delta) {
      var rt = presentRuntime
      if (!rt) return
      presentGoto(rt.key.page + delta)
    }

    function presentToggle(flag) {
      var rt = presentRuntime
      if (!rt) return
      if (flag === 'black') { rt.key.black = !rt.key.black; rt.key.white = false }
      else if (flag === 'white') { rt.key.white = !rt.key.white; rt.key.black = false }
      else if (flag === 'overview') { rt.key.overview = !rt.key.overview; if (rt.key.overview) rt.key.help = false }
      else if (flag === 'help') { rt.key.help = !rt.key.help; if (rt.key.help) rt.key.overview = false }
      renderPresent()
    }

    /** 键位入口：主窗自己的 keydown 与观众窗 POST 回来的按键共用这一条。 */
    function handlePresentKey(key) {
      var rt = presentRuntime
      if (!rt) return
      var pendingBefore = rt.key.pending
      var result = presentKey(rt.key, key, Date.now())
      var action = result.action
      rt.key = result.state
      if (action === 'jump') {
        var wanted = parseInt(pendingBefore, 10)
        if (isFinite(wanted) && wanted >= 1) rt.key.page = clamp(wanted, 1, rt.key.total)
      } else if (action === 'exit') {
        stopPresent('exit')
        return
      }
      renderPresent()
    }

    function onPresentKeyDown(event) {
      if (!presentRuntime) return
      var tag = event.target && event.target.tagName ? String(event.target.tagName).toLowerCase() : ''
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        if (event.key === 'Escape') event.target.blur()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      var key = event.key
      if (key === 'F5' || key === 'F11' || key === 'F12' || key === 'Tab') return
      var composed = (event.shiftKey && key.length > 1 ? 'Shift+' : '') + key
      var handled = composed !== '' && presentKey(presentRuntime.key, composed, Date.now()).action !== 'none'
      if (!handled) return
      event.preventDefault()
      event.stopPropagation()
      handlePresentKey(composed)
    }

    /** 载入旁挂讲稿：先 .notes.md，再 .notes.txt，都没有就静默（不报红）。 */
    function loadPresentNotes() {
      var rt = presentRuntime
      if (!rt) return
      var candidates = notesCandidatesFor(rt.ctx.pdfRel)
      var index = 0
      function attempt() {
        if (!presentRuntime || presentRuntime !== rt) return
        if (index >= candidates.length) {
          rt.notes = null
          rt.notesRel = ''
          rt.notesMissing = true
          renderPresent()
          return
        }
        var rel = candidates[index++]
        api('read-file', { root: rt.ctx.pdfRoot, path: rel }).then(function (data) {
          if (!presentRuntime || presentRuntime !== rt) return
          rt.notesRel = rel
          rt.notesSource = String((data && data.text) || '')
          rt.notes = parsePresentNotes(rt.notesSource)
          rt.notesMissing = false
          renderPresent()
        }, function () { attempt() })
      }
      attempt()
    }

    /** 顶栏「讲稿」：有就打开编辑，没有就落一份骨架再打开。 */
    function openPresentNotes() {
      var rt = presentRuntime
      if (!rt) return
      if (rt.notesRel) {
        stopPresent('notes')
        openTab(rt.ctx.pdfRoot, rt.notesRel)
        return
      }
      var rel = notesRelFor(rt.ctx.pdfRel)
      if (!rel) return
      var skeleton = presentNotesSkeleton(rt.key.total, rt.ctx.title)
      var root = rt.ctx.pdfRoot
      patch({ notice: '正在新建讲稿 ' + rel + ' …', noticeOk: true })
      api('write-file', { root: root, path: rel, content: skeleton }).then(function () {
        if (!presentRuntime) return
        loadPresentNotes()
        patch({ notice: '已新建讲稿 ' + rel + '（与 PDF 同目录）', noticeOk: true })
        stopPresent('notes')
        openTab(root, rel)
      }, function (failure) {
        patch({ notice: '新建讲稿失败：' + describe(failure), noticeOk: false })
      })
    }

    /**
     * 把观众页叫出来 —— 必须开在**真正的 http(s) 地址**上。
     *
     * 桌面版主进程的 setWindowOpenHandler 会把 about:blank / 相对地址一律 deny
     * （连原生窗口都不建），只有 http(s) 才转给 shell.openExternal，在系统默认
     * 浏览器里开成真正的独立窗口 —— 那才是能拖到第二块屏、能 F11 全屏的观众屏。
     * 返回 null 是**正常的**：桌面版把开窗请求交出去之后本来就不给窗口引用。
     *
     * 桌面版主窗的 origin 是 `dsh-app://app`（自定义协议），拿它拼出的地址协议是
     * `dsh-app:`，不在宿主放行的 [http:, https:] 里 → `setWindowOpenHandler` 直接
     * deny，连原生窗口都不建 —— 表现就是点了「观众窗」一点反应都没有（用户实测报过）。
     *
     * 真正能交出去的是主窗背后那个本地 http host：地址在
     * `window.__DSH_TRANSPORT__.streamBaseUrl`（web 入口在注入插件脚本之前就写好，
     * 面板 boot 时一定读得到）。纯浏览器里没这个对象，退化到 location.origin。
     */
    function presentAudienceOrigin() {
      var raw = ''
      try {
        var transport = window && window.__DSH_TRANSPORT__
        if (transport && typeof transport.streamBaseUrl === 'string') raw = transport.streamBaseUrl
      } catch (error) {
        raw = ''
      }
      if (!/^https?:\/\//i.test(raw)) {
        raw = ''
        try {
          var origin = window.location && window.location.origin
          if (origin && origin !== 'null') raw = String(origin)
        } catch (error) {
          raw = ''
        }
      }
      if (!/^https?:\/\//i.test(raw)) return ''
      try {
        return new URL(raw).origin
      } catch (error) {
        return String(raw).replace(/\/+$/, '')
      }
    }

    function openPresentAudience(rt) {
      var origin = presentAudienceOrigin()
      var url = origin ? origin + PRESENT_API : PRESENT_API
      if (!origin) {
        // 拿不到宿主的 http 地址：开出去也只会被宿主 deny，不如把地址明说出来
        patch({ notice: '拿不到宿主的 http 地址，观众窗开不出来；在浏览器里打开 ' + url + ' 也能用', noticeOk: false })
        return null
      }
      var opened = null
      try {
        opened = window.open(url, PRESENT_CHANNEL, PRESENT_WINDOW_FEATURES)
      } catch (error) {
        opened = null
      }
      attachPresentWindow(rt, opened)
      // 桌面版把开窗交给系统浏览器之后拿不到窗口引用（null 是正常的），所以要说一声
      if (!opened) {
        patch({ notice: '观众窗已交给系统浏览器打开（没看到就看任务栏；在那一页点一下画面就进全屏）', noticeOk: true })
      }
      return opened
    }

    /** 开始放映：开观众窗 + 建讲稿层 + 挂键位。 */
    function openPresent() {
      if (!presentSupported()) return
      if (presentRuntime) { stopPresent('toggle'); return }
      if (!state.pdfRel || !state.pdfPages) {
        patch({ notice: '先编译出 PDF 再投屏（现在没有可放映的页）', noticeOk: false })
        return
      }
      var rt = {
        ctx: {
          pdfRoot: state.pdfRoot,
          pdfRel: state.pdfRel,
          pdfRev: state.pdfRev,
          dpi: normalizePresentDpi(state.presentDpi),
          title: state.pdfRel
        },
        key: {
          page: clamp(state.pdfViewPage || 1, 1, Math.max(1, state.pdfPages)),
          total: Math.max(1, state.pdfPages),
          black: false, white: false, badge: false,
          overview: false, help: false, pending: '', pendingAt: 0
        },
        notes: null, notesRel: '', notesSource: '', notesMissing: false,
        nodes: null, win: null, syncTimer: null,
        // 整本预热（presentWarmStart）：warm 是正在跑的那次，warmDone 是上次结果
        warm: null, warmDone: null,
        // 右下角计时：elapsed 是已累计毫秒，since 是本段开始时刻，paused 暂停中
        timer: null,
        // 讲稿层画在墨灵面板上：frame 是上一次量到的矩形（面板被藏起来时沿用它）
        frame: null, scopeObserver: null
      }
      presentRuntime = rt
      presentScopeEl = presentScopeElement()
      buildPresentOverlay(rt)
      // 建层默认铺满整窗，这里立刻收进墨灵面板（量不到就保持整窗，见 presentSyncFrame）
      presentSyncFrame()
      presentWatchScope(rt)
      openPresentAudience(rt)
      // 先把状态推上去，观众页第一次轮询就能拿到画面（不然会先闪一下「等待放映」）
      publishPresentState(rt)
      startPresentSync(rt)
      document.addEventListener('keydown', onPresentKeyDown, true)
      // 全屏 / 改窗口大小 / 拖分栏都会改面板矩形，跟着重算（Fullscreen 时面板会撑满整窗）
      window.addEventListener('resize', presentSyncFrame)
      document.addEventListener('fullscreenchange', presentSyncFrame)
      patch({ presentOn: true, pdfFocusPage: rt.key.page, pdfViewPage: rt.key.page })
      loadPresentNotes()
      renderPresent()
      presentTimerStart(rt)
      // 逐页预渲染整本（异步，不挡放映；进度显示在讲稿层顶栏）
      presentWarmStart(rt)
    }

    /**
     * 退出放映：拆讲稿层、告知观众窗、断管道，并**停在这一页**
     * （用户要求：退出回右栏 PDF 当前页，不要跳回第 1 页）。
     *
     * 观众窗开在系统浏览器里：我们能关掉的只有「同一浏览器进程里 window.open 出来
     * 的那个」（纯浏览器环境）。桌面版给了 null，那就只能推个 live:false 让那边自己
     * 换成「放映已结束」，窗口留给用户关。
     */
    function stopPresent(reason) {
      var rt = presentRuntime
      if (!rt) return
      presentRuntime = null
      try { document.removeEventListener('keydown', onPresentKeyDown, true) } catch (error) { /* 已卸载 */ }
      try { window.removeEventListener('resize', presentSyncFrame) } catch (error) { /* ignore */ }
      try { document.removeEventListener('fullscreenchange', presentSyncFrame) } catch (error) { /* ignore */ }
      presentStopWatchScope(rt)
      stopPresentSync(rt)
      presentTimerStop(rt)
      presentWarmCancel(rt)
      publishPresentStop(rt)
      if (rt.nodes && rt.nodes.root && rt.nodes.root.parentNode) {
        rt.nodes.root.parentNode.removeChild(rt.nodes.root)
      }
      if (rt.win && !rt.win.closed) { try { rt.win.close() } catch (error) { /* ignore */ } }
      presentScopeEl = null
      var page = rt.key && rt.key.page ? rt.key.page : 0
      patch({ presentOn: false, pdfFocusPage: page, pdfViewPage: Math.max(1, page), notice: reason === 'pdf' ? 'PDF 变了，放映已结束' : '', noticeOk: true })
    }

    /**
     * PDF 刷新后让放映跟上（重新编译后 rev 变了，旧图会过期）。
     * 换了文件就直接收摊，同一个文件就换 rev 并夹住页码。
     */
    function presentAdoptState() {
      var rt = presentRuntime
      if (!rt) return
      if (!state.pdfRel || !state.pdfPages || state.pdfRoot !== rt.ctx.pdfRoot || state.pdfRel !== rt.ctx.pdfRel) {
        stopPresent('pdf')
        return
      }
      // 重编译后 mtime 变了、缓存键跟着变：上一轮预热的图全部作废，得重跑。
      // 这也是「答辩前预热完就别再编译」的那条坑（预的是旧 rev，一编译全白跑）。
      var revChanged = String(state.pdfRev) !== String(rt.ctx.pdfRev)
      rt.ctx.pdfRev = state.pdfRev
      rt.key.total = Math.max(1, state.pdfPages)
      rt.key.page = clamp(rt.key.page, 1, rt.key.total)
      renderPresent()
      if (revChanged) presentWarmStart(rt)
    }

    /**
     * 查找用的正则（照搬桌面版 Editor.vue 的 buildSearchRegex）。
     * useRegex 关时把用户输入当纯文本 —— 必须转义，否则 `\ref{a}` 这种带花括号的
     * 搜索词会被当成量词语法直接抛错，或者匹配到完全不相干的东西。
     * 返回 null 表示输入为空或正则非法（面板据此显示「0 / 0」而不是报错）。
     */
    function buildSearchRegex(query, useRegex, matchCase) {
      var text = String(query == null ? '' : query)
      if (!text) return null
      var pattern = text
      if (!useRegex) pattern = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      var flags = matchCase ? 'g' : 'gi'
      try {
        return new RegExp(pattern, flags)
      } catch (error) {
        return null
      }
    }

    /**
     * 全文找命中区间 [{from,to}]。
     * 零宽匹配（比如正则 `^`、`\b`）必须手动 lastIndex++，否则 exec 永远停在同一处 → 死循环。
     */
    function findSearchMatches(text, regex) {
      var source = String(text == null ? '' : text)
      var matches = []
      if (!regex) return matches
      regex.lastIndex = 0
      var found = regex.exec(source)
      var guard = 0
      while (found && guard < 100000) {
        guard++
        var from = found.index
        var to = from + found[0].length
        matches.push({ from: from, to: to, text: found[0], groups: found.slice(1) })
        if (found[0].length === 0) regex.lastIndex++
        found = regex.exec(source)
      }
      return matches
    }

    /** 光标位置 pos 落在第几个命中里（1 起）；不在任何命中里返回 0。 */
    function searchMatchIndex(matches, pos) {
      if (!matches || !matches.length) return 0
      var at = Number(pos)
      if (!Number.isFinite(at)) return 0
      for (var i = 0; i < matches.length; i++) {
        if (at >= matches[i].from && at <= matches[i].to) return i + 1
      }
      return 0
    }

    /**
     * 下一个 / 上一个命中的下标（0 起），环绕。
     * direction 为 -1 时往上找；找不到就绕到最后一条 —— 与桌面版行为一致。
     */
    function stepSearchMatch(matches, pos, direction) {
      if (!matches || !matches.length) return -1
      var at = Number(pos)
      if (!Number.isFinite(at)) at = 0
      var i
      if (direction < 0) {
        for (i = matches.length - 1; i >= 0; i--) if (matches[i].to < at) return i
        return matches.length - 1
      }
      for (i = 0; i < matches.length; i++) if (matches[i].from > at) return i
      return 0
    }

    /**
     * 替换文本里的 `$1..$9` 与 `$&` 展开（只在正则模式下有意义）。
     * 非正则模式原样返回 —— 用户搜 `$1` 就该得到 `$1`。
     */
    function expandSearchReplace(match, template, useRegex) {
      var out = String(template == null ? '' : template)
      if (!useRegex || !match) return out
      var groups = match.groups || []
      out = out.replace(/\$(\d)/g, function (whole, digit) {
        var value = groups[Number(digit) - 1]
        return value == null ? '' : value
      })
      return out.replace(/\$&/g, match.text == null ? '' : match.text)
    }

    /**
     * 把「全部替换」算成一批编辑（不改文档，纯函数，方便直接测）。
     * 从后往前替换没必要 —— CM 的 changes 用原始坐标，一次 dispatch 全部应用。
     */
    function buildReplaceAllEdits(matches, template, useRegex) {
      var edits = []
      if (!matches) return edits
      for (var i = 0; i < matches.length; i++) {
        edits.push({
          from: matches[i].from,
          to: matches[i].to,
          insert: expandSearchReplace(matches[i], template, useRegex)
        })
      }
      return edits
    }


    /* ---------------------------- 查找 / 替换 ---------------------------- *
     * 照搬墨灵桌面版（src/components/Editor.vue）的交互：
     *   Ctrl+F 开查找、Ctrl+H 开替换（连带展开第二行）、Enter 下一个、Shift+Enter 上一个、Esc 关。
     * 面板是面板自己的浮层（不是 CodeMirror 的 .cm-panels）—— 桌面版那套两行布局
     * 在 CM 自带面板里做不出来，而用户要的就是「搬过来」。
     * 匹配在浏览器侧对 tab.text 全文算（纯函数），跳转/替换/上色走 editorBridge。
     * ------------------------------------------------------------------- */

    /** 查找 / 替换输入框的 DOM（打开面板时把焦点给对应那个）。 */
    var searchInputEl = null
    var searchReplaceEl = null
    /** 全项目搜索输入框的 DOM（浮层打开时给焦点）。 */
    var projSearchInputEl = null

    /** 当前文档文本（查找永远针对正在编辑的那个标签）。 */
    function searchDocText() {
      var tab = activeTab()
      return tab ? String(tab.text || '') : ''
    }

    /** 当前光标在文档里的偏移（CM 与回退编辑器都从桥里拿）。 */
    function searchCaret() {
      var selection = editorBridge.selection ? editorBridge.selection() : null
      if (!selection || !Number(selection.fromLine)) return 0
      var text = searchDocText()
      var index = lineOffset(text, selection.fromLine)
      return index
    }

    /** 按当前 state 算一遍命中（每次都是新的 regex 实例，lastIndex 干净）。 */
    function searchMatches() {
      var regex = buildSearchRegex(state.searchQuery, state.searchRegex, state.searchCase)
      if (!regex) return { regex: null, matches: [] }
      return { regex: regex, matches: findSearchMatches(searchDocText(), regex) }
    }

    /** 把命中涂到编辑器上（回退编辑器是空实现，那边靠选区本身看得见）。 */
    function paintSearchMarks(matches, current) {
      if (!editorBridge.setSearchMarks) return
      try {
        editorBridge.setSearchMarks(
          matches.map(function (item) { return { from: item.from, to: item.to } }),
          current > 0 ? current - 1 : -1
        )
      } catch (error) { /* 上色失败不能影响查找本身 */ }
    }

    /**
     * 重算计数与当前序号。光标落在某个命中里就认它，否则保持原序号（超范围就夹回去）。
     */
    function refreshSearch() {
      var result = searchMatches()
      var matches = result.matches
      var index = 0
      var notice = ''
      if (state.searchQuery && !result.regex) notice = '正则表达式无效'
      if (matches.length) {
        index = searchMatchIndex(matches, searchCaret())
        if (!index) index = clamp(state.searchIndex, 1, matches.length)
      }
      paintSearchMarks(matches, index)
      patch({ searchIndex: index, searchNotice: notice })
    }

    /** 打开浮层（mode: 'find' | 'replace'）。重复按 Ctrl+F 不重置已输入的词。 */
    function openSearch(mode) {
      patch({
        searchOpen: true,
        // 两个搜索浮层占同一个位置（top 34 / right 18），同时开会重叠 → 互斥
        projSearchOpen: false,
        searchReplaceOpen: mode === 'replace' ? true : state.searchReplaceOpen
      })
      refreshSearch()
      // 等 React 把浮层挂上再抢焦点：Ctrl+H 进来直接能打替换词
      focusSearchField(mode === 'replace' ? 'replace' : 'find')
    }

    /**
     * 把焦点交给查找框或替换框。React 挂载有一帧延迟，所以最多重试 6 帧
     * （只重试「还没挂上」，不反复抢用户已经移走的焦点）。
     */
    function focusSearchField(which) {
      var tries = 0
      var run = function () {
        var el = which === 'replace' ? searchReplaceEl : searchInputEl
        if (el && typeof el.focus === 'function') {
          el.focus()
          if (typeof el.select === 'function') el.select()
          return
        }
        if (tries++ < 6) requestAnimationFrame(run)
      }
      requestAnimationFrame(run)
    }

    /** 关浮层：顺手把命中色擦掉，别留在编辑器上。 */
    function closeSearch() {
      patch({ searchOpen: false, searchNotice: '' })
      if (editorBridge.setSearchMarks) {
        try { editorBridge.setSearchMarks([], -1) } catch (error) { /* 忽略 */ }
      }
    }

    /** 下一个 / 上一个（direction: 1 | -1），环绕。 */
    function stepToSearchMatch(direction) {
      var result = searchMatches()
      var matches = result.matches
      if (!matches.length) {
        patch({ searchIndex: 0, searchNotice: state.searchQuery ? '没有匹配' : '' })
        return
      }
      var at = searchCaret()
      var current = searchMatchIndex(matches, at)
      var next
      if (current > 0 && direction > 0) {
        // 光标已经停在某个命中上 → 从它之后找，不然 Enter 会原地不动
        next = stepSearchMatch(matches, matches[current - 1].to, 1)
      } else if (current > 0 && direction < 0) {
        next = stepSearchMatch(matches, matches[current - 1].from, -1)
      } else {
        next = stepSearchMatch(matches, at, direction)
      }
      if (next < 0) next = 0
      var target = matches[next]
      if (editorBridge.selectRange) editorBridge.selectRange(target.from, target.to)
      paintSearchMarks(matches, next + 1)
      patch({ searchIndex: next + 1, searchNotice: '' })
    }

    /** 替换当前命中（要求光标正好停在一个命中上，与桌面版一致）。 */
    function replaceCurrentMatch() {
      var result = searchMatches()
      var matches = result.matches
      if (!matches.length) { patch({ searchIndex: 0, searchNotice: '没有匹配' }); return }
      var index = searchMatchIndex(matches, searchCaret())
      if (!index) { stepToSearchMatch(1); return }
      var target = matches[index - 1]
      var insert = expandSearchReplace(target, state.searchReplace, state.searchRegex)
      if (editorBridge.applyEdits) {
        editorBridge.applyEdits([{ from: target.from, to: target.to, insert: insert }], target.from + insert.length)
      }
      refreshSearch()
      stepToSearchMatch(1)
    }

    /** 全部替换。改完光标停在最后一处改动的末尾附近。 */
    function replaceAllMatches() {
      var result = searchMatches()
      var matches = result.matches
      if (!matches.length) { patch({ searchIndex: 0, searchNotice: '没有匹配' }); return }
      var edits = buildReplaceAllEdits(matches, state.searchReplace, state.searchRegex)
      var cursor = edits.length ? edits[edits.length - 1].from : 0
      if (editorBridge.applyEdits) editorBridge.applyEdits(edits, cursor)
      refreshSearch()
    }

    /**
     * 注释 / 取消注释：给选中每一行行首（缩进之后）加 `%`；若这些行已经全被注释，
     * 就反向去掉 `%`（连带当初补的那个空格）。空行跳过。
     * 返回按「改之前」坐标算的 edits，交给 editorBridge.applyEdits 一次改完。
     */
    function buildCommentEdits(text, fromLine, toLine) {
      var source = String(text == null ? '' : text)
      var first = Math.max(1, Number(fromLine) || 1)
      var last = Math.max(first, Number(toLine) || first)
      var targets = []
      for (var line = first; line <= last; line++) {
        var start = lineOffset(source, line)
        var next = source.indexOf('\n', start)
        var end = next < 0 ? source.length : next
        var body = source.slice(start, end)
        if (body.trim() === '') continue          // 空行加 % 没意义
        var indent = body.length - body.replace(/^[ \t]+/, '').length
        targets.push({ start: start + indent, commented: body.charAt(indent) === '%' })
      }
      if (!targets.length) return []
      var uncomment = targets.every(function (item) { return item.commented })
      var edits = []
      for (var k = 0; k < targets.length; k++) {
        var item = targets[k]
        if (uncomment) {
          var after = source.charAt(item.start + 1)
          edits.push({ from: item.start, to: item.start + (after === ' ' ? 2 : 1), insert: '' })
        } else if (!item.commented) {
          edits.push({ from: item.start, to: item.start, insert: '%' })
        }
      }
      return edits
    }

    /** 编辑区右上角的注释按钮：选中行加 `%` / 取消 `%`。 */
    function toggleComment() {
      var tab = activeTab()
      if (!tab) return
      var selection = editorBridge.selection ? editorBridge.selection() : null
      var text = String(tab.text || '')
      var fromLine = selection && Number(selection.fromLine) ? Number(selection.fromLine) : 1
      var toLine = selection && Number(selection.toLine) ? Number(selection.toLine) : fromLine
      var edits = buildCommentEdits(text, fromLine, toLine)
      if (!edits.length) {
        patch({ notice: '没有可注释的行', noticeOk: false })
        return
      }
      if (!editorBridge.applyEdits) {
        patch({ notice: '编辑器还没就绪，稍后再试', noticeOk: false })
        return
      }
      editorBridge.applyEdits(edits, lineOffset(text, fromLine))
    }

    /* ------------------------------------------------------------------ *
     * 智能缩进（编辑器右键菜单）
     *
     * 按 LaTeX 结构重算选中行的行首空白：\begin{...} 之后 +1、\end{...} 行 -1
     * （看的是文档从第一行到当前行的环境收支，所以整个环境里的行都能排对）。
     * 只处理选中的行；空行、整行被 % 注释掉的行跳过。
     * ------------------------------------------------------------------ */

    var INDENT_DEFAULT_UNIT = 2

    /** 行首空白（只认空格和制表符）。 */
    function leadingWhitespace(line) {
      var match = /^[ \t]*/.exec(String(line == null ? '' : line))
      return match ? match[0] : ''
    }

    /**
     * 缩进的「一格」：选区里最窄的非零行首空白；选区里没有就退到全文；全都没有用 2。
     * （取最窄而不是最大公约数 —— 续行/手动对齐的空格会让公约数掉到 1，一格 1 个空格很难看。）
     */
    function detectIndentUnit(lines, selectedLines) {
      function narrowest(pool) {
        var best = 0
        for (var i = 0; i < pool.length; i++) {
          var body = String(pool[i] == null ? '' : pool[i]).trim()
          if (body === '') continue                 // 空行/纯空白行的空白不代表缩进风格
          var width = leadingWhitespace(pool[i]).length
          if (width > 0 && (best === 0 || width < best)) best = width
        }
        return best
      }
      var inSelection = narrowest(Array.isArray(selectedLines) ? selectedLines : [])
      var inDocument = narrowest(Array.isArray(lines) ? lines : [])
      var unit = inSelection || inDocument
      if (!unit) return INDENT_DEFAULT_UNIT
      // 下限 2：1 个空格的行首多半是续行/手工对齐的残留，不是「一层」，拿它当一格会缩得太窄
      return Math.max(2, Math.min(8, unit))
    }

    /** 把字符串重复 n 次（n 不是正数就给空串）。 */
    function repeatText(piece, times) {
      var count = Math.max(0, Math.floor(Number(times) || 0))
      var out = ''
      for (var i = 0; i < count; i++) out += piece
      return out
    }

    /** 去掉 LaTeX 行注释（被反斜杠转义掉的 % 不算注释起点）。 */
    function stripLatexComment(line) {
      var source = String(line == null ? '' : line)
      for (var i = 0; i < source.length; i++) {
        var ch = source.charAt(i)
        if (ch === '\\') { i++; continue }
        if (ch === '%') return source.slice(0, i)
      }
      return source
    }

    /** 一行的环境深度变化（\begin +1、\end -1；同一行里闭合互相抵消；document 不算一层）。 */
    function envDepthDelta(line) {
      var rest = stripLatexComment(line)
      var pattern = /\\(begin|end)\s*\{([^}]*)\}/g
      var delta = 0
      var match
      while ((match = pattern.exec(rest))) {
        if (match[2].trim() === 'document') continue   // 正文不跟着 \begin{document} 整体缩进
        delta += match[1] === 'begin' ? 1 : -1
      }
      return delta
    }

    /** 第 line 行开头时的环境深度（1 起；只看它前面的行）。 */
    function envDepthBefore(lines, line) {
      var scope = Array.isArray(lines) ? lines : []
      var depth = 0
      var stop = Math.min(scope.length, Math.max(0, (Number(line) || 1) - 1))
      for (var i = 0; i < stop; i++) depth += envDepthDelta(scope[i])
      return depth > 0 ? depth : 0
    }

    /**
     * 智能缩进：重算选中行的行首空白，返回按「改之前」坐标算的 edits。
     * 只改行首那段空白；算出来和原来一样的行不产生 edit。
     */
    function buildIndentEdits(text, fromLine, toLine) {
      var source = String(text == null ? '' : text)
      var lines = source.split('\n')
      var first = Math.max(1, Math.min(lines.length, Number(fromLine) || 1))
      var last = Math.max(first, Math.min(lines.length, Number(toLine) || first))
      var unit = detectIndentUnit(lines, lines.slice(first - 1, last))
      var pad = repeatText(' ', unit)
      var depth = envDepthBefore(lines, first)
      var edits = []
      for (var i = first; i <= last; i++) {
        var line = lines[i - 1]
        var body = line.replace(/^[ \t]+/, '')
        if (body === '') continue                    // 空行 / 纯空白行不动
        if (body.charAt(0) === '%') continue         // 整行注释：位置不动，也不算环境
        // \end 行先降一级；同一行后面又 \begin 的，由下面的 delta 再加回来
        var level = /^\\end\s*\{/.test(stripLatexComment(body)) ? depth - 1 : depth
        var indent = repeatText(pad, level > 0 ? level : 0)
        var from = lineOffset(source, i)
        var current = leadingWhitespace(line)
        if (current !== indent) edits.push({ from: from, to: from + current.length, insert: indent })
        depth += envDepthDelta(line)
      }
      return edits
    }

    /** 右键菜单的「智能缩进」：把选中行按 LaTeX 结构重排缩进。 */
    function indentSelection() {
      var tab = activeTab()
      if (!tab) return
      var selection = editorBridge.selection ? editorBridge.selection() : null
      var text = String(tab.text || '')
      var fromLine = selection && Number(selection.fromLine) ? Number(selection.fromLine) : 1
      var toLine = selection && Number(selection.toLine) ? Number(selection.toLine) : fromLine
      var edits = buildIndentEdits(text, fromLine, toLine)
      if (!edits.length) {
        patch({ notice: '缩进已经是整齐的', noticeOk: true })
        return
      }
      if (!editorBridge.applyEdits) {
        patch({ notice: '编辑器还没就绪，稍后再试', noticeOk: false })
        return
      }
      editorBridge.applyEdits(edits, lineOffset(text, fromLine))
    }

    /* ------------------------------------------------------------------ *
     * 智能缩进 · 扩展（Tab / Shift+Tab、表格 & 对齐、整理全文）
     *
     * 全部是新增：旧的 buildIndentEdits / indentSelection（右键「智能缩进」）
     * 一个字没动，这里只是复用同一套「一格宽度」，多认 \item 的层级、
     * 多一条按 & 对齐表格的路径。
     * ------------------------------------------------------------------ */

    var ITEM_LEAD_RE = /^[ \t]*\\item(?![a-zA-Z])/
    var ENV_TOKEN_SRC = /\\(begin|end)\s*\{([^}]*)\}/
    var TABLE_ENVS = { tabular: 1, 'tabular*': 1, tabularx: 1, longtable: 1, 'longtable*': 1 }
    var LIST_ENVS = { itemize: 1, enumerate: 1, description: 1 }

    /** 一行里按顺序出现的环境开关（document 不算一层）。 */
    function envEventsOf(line) {
      var rest = stripLatexComment(line)
      var pattern = new RegExp(ENV_TOKEN_SRC.source, 'g')
      var events = []
      var match
      while ((match = pattern.exec(rest))) {
        var name = match[2].trim()
        if (name === 'document') continue
        events.push({ kind: match[1], name: name })
      }
      return events
    }

    /** 把这一行的环境开关作用到栈上（\end 容忍不配对：从栈顶往回找同名的那层）。 */
    function applyEnvEvents(stack, line) {
      var events = envEventsOf(line)
      for (var i = 0; i < events.length; i++) {
        if (events[i].kind === 'begin') {
          stack.push(events[i].name)
        } else {
          var at = stack.lastIndexOf(events[i].name)
          if (at >= 0) stack.length = at
        }
      }
      return stack
    }

    /** 第 line 行开头时还开着哪些环境。 */
    function envStackBefore(lines, line) {
      var scope = Array.isArray(lines) ? lines : []
      var stop = Math.min(scope.length, Math.max(0, (Number(line) || 1) - 1))
      var stack = []
      for (var i = 0; i < stop; i++) applyEnvEvents(stack, scope[i])
      return stack
    }

    /** 一行开头的 \begin{环境名}（没有就空串）。 */
    function beginEnvOf(line) {
      var match = /^\s*\\begin\s*\{([^}]*)\}/.exec(stripLatexComment(line))
      return match ? match[1].trim() : ''
    }

    /** 一行开头的 \end{环境名}（没有就空串）。 */
    function endEnvOf(line) {
      var match = /^\s*\\end\s*\{([^}]*)\}/.exec(stripLatexComment(line))
      return match ? match[1].trim() : ''
    }

    /**
     * 一行的目标层级：环境深度；列表（itemize/enumerate/description）里
     * \item 下面的续行再进一格，\item 本身与 \begin/\end 保持原层级。
     */
    function indentTargetFor(line, depth, inList) {
      var body = stripLatexComment(line)
      if (!inList) return depth
      if (/^\s*\\(begin|end)\s*\{/.test(body)) return depth
      if (ITEM_LEAD_RE.test(body)) return depth
      return depth + 1
    }

    /**
     * 扩展缩进：环境层级 + \item 续行。参数与返回形状跟 buildIndentEdits 一样
     * （edits 的坐标按改之前的文档算）。旧函数不改，自测可以两边对比。
     */
    function buildStructuredIndentEdits(text, fromLine, toLine) {
      var source = String(text == null ? '' : text)
      var lines = source.split('\n')
      var first = Math.max(1, Math.min(lines.length, Number(fromLine) || 1))
      var last = Math.max(first, Math.min(lines.length, Number(toLine) || first))
      var unit = detectIndentUnit(lines, lines.slice(first - 1, last))
      var pad = repeatText(' ', unit)
      var stack = envStackBefore(lines, first)
      var edits = []
      for (var i = first; i <= last; i++) {
        var line = lines[i - 1]
        var body = line.replace(/^[ \t]+/, '')
        if (body !== '' && body.charAt(0) !== '%') {
          var depth = stack.length
          var inList = depth > 0 && LIST_ENVS[stack[depth - 1]] === 1
          // \end 行先降一级（跟旧实现同一套判定：比的是去掉行首空白后的正文）
          var level = /^\\end\s*\{/.test(stripLatexComment(body)) ? depth - 1 : indentTargetFor(line, depth, inList)
          if (level < 0) level = 0
          var indent = repeatText(pad, level)
          var from = lineOffset(source, i)
          var current = leadingWhitespace(line)
          if (current !== indent) edits.push({ from: from, to: from + current.length, insert: indent })
        }
        applyEnvEvents(stack, line)
      }
      return edits
    }

    /**
     * Tab / Shift+Tab：选中行整块加一格 / 减一格。
     * 只碰行首空白：加就插一格，减就去掉一格（不足一格就全去掉）；空行跳过。
     */
    function buildTabIndentEdits(text, fromLine, toLine, outdent) {
      var source = String(text == null ? '' : text)
      var lines = source.split('\n')
      var first = Math.max(1, Math.min(lines.length, Number(fromLine) || 1))
      var last = Math.max(first, Math.min(lines.length, Number(toLine) || first))
      var unit = detectIndentUnit(lines, lines.slice(first - 1, last))
      var pad = repeatText(' ', unit)
      var edits = []
      for (var i = first; i <= last; i++) {
        var line = lines[i - 1]
        var body = line.replace(/^[ \t]+/, '')
        if (body === '') continue
        var from = lineOffset(source, i)
        var current = leadingWhitespace(line)
        if (!outdent) {
          edits.push({ from: from, to: from, insert: pad })
          continue
        }
        if (!current) continue
        var cut = current.length >= unit && current.slice(0, unit) === pad ? unit : current.length
        edits.push({ from: from, to: from + cut, insert: '' })
      }
      return edits
    }

    /** 文字在等宽字体里占几列（中文/全角算 2，表格对齐靠它）。 */
    function displayWidth(value) {
      var text = String(value == null ? '' : value)
      var width = 0
      for (var i = 0; i < text.length; i++) {
        var code = text.charCodeAt(i)
        if (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) ||
          (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) ||
          (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) ||
          (code >= 0xffe0 && code <= 0xffe6))) width += 2
        else width += 1
      }
      return width
    }

    /** 按未转义的分隔符切（\& 不当分隔符）。 */
    function splitUnescaped(text, separator) {
      var source = String(text == null ? '' : text)
      var parts = []
      var buffer = ''
      for (var i = 0; i < source.length; i++) {
        var ch = source.charAt(i)
        if (ch === '\\' && i + 1 < source.length) { buffer += ch + source.charAt(i + 1); i++; continue }
        if (ch === separator) { parts.push(buffer); buffer = ''; continue }
        buffer += ch
      }
      parts.push(buffer)
      return parts
    }

    /** 光标所在行落进哪个表格环境（tabular / longtable 等），没有就 null。 */
    function findTableBlock(lines, line) {
      var scope = Array.isArray(lines) ? lines : []
      var at = Math.max(1, Math.min(scope.length, Number(line) || 1))
      var start = 0
      var env = ''
      for (var i = at; i >= 1; i--) {
        var begin = beginEnvOf(scope[i - 1])
        if (TABLE_ENVS[begin] === 1) { start = i; env = begin; break }
        if (i < at) {
          var end = endEnvOf(scope[i - 1])
          if (TABLE_ENVS[end] === 1) return null      // 先撞上收尾 → 已经在表格外面
        }
      }
      if (!start) return null
      var finish = scope.length
      for (var j = start + 1; j <= scope.length; j++) {
        if (endEnvOf(scope[j - 1]) === env) { finish = j; break }
      }
      return { start: start, end: finish, env: env }
    }

    /**
     * 表格 & 对齐：把选区里的表格行按列宽重排成「甲 & 乙 & 丙 \\」。
     * 跳过 \multicolumn（跨列结构不一样，硬排会歪）与没有 & 的行（\hline 之类）。
     * 行尾的 \\ 与 \\[2pt] 原样保留，行尾注释也保留。
     */
    function buildTableAlignEdits(text, fromLine, toLine) {
      var source = String(text == null ? '' : text)
      var lines = source.split('\n')
      var first = Math.max(1, Math.min(lines.length, Number(fromLine) || 1))
      var last = Math.max(first, Math.min(lines.length, Number(toLine) || first))
      var block = findTableBlock(lines, first)
      if (!block) return []
      var start = Math.max(block.start + 1, first)
      var finish = Math.min(block.end - 1, last)
      if (finish < start) return []
      var rows = []
      for (var i = start; i <= finish; i++) {
        var line = lines[i - 1]
        var code = stripLatexComment(line)
        if (code.indexOf('&') < 0) continue
        if (/^\s*\\multicolumn\b/.test(code)) continue
        var body = code.replace(/[ \t]+$/, '')
        var tail = ''
        var endMatch = /\\\\\s*(\[[^\]]*\])?\s*$/.exec(body)
        if (endMatch) {
          tail = ' \\\\' + (endMatch[1] ? endMatch[1] : '')
          body = body.slice(0, endMatch.index).replace(/[ \t]+$/, '')
        }
        var cells = splitUnescaped(body, '&').map(function (cell) { return cell.trim() })
        rows.push({ line: i, cells: cells, tail: tail, rest: line.slice(code.replace(/[ \t]+$/, '').length) })
      }
      if (!rows.length) return []
      var columns = 0
      for (var r = 0; r < rows.length; r++) columns = Math.max(columns, rows[r].cells.length)
      var widths = []
      for (var c = 0; c < columns; c++) widths.push(0)
      for (var r2 = 0; r2 < rows.length; r2++) {
        for (var c2 = 0; c2 < rows[r2].cells.length; c2++) {
          var seen = displayWidth(rows[r2].cells[c2])
          if (seen > widths[c2]) widths[c2] = seen
        }
      }
      var edits = []
      for (var r3 = 0; r3 < rows.length; r3++) {
        var pieces = []
        for (var c3 = 0; c3 < rows[r3].cells.length; c3++) {
          var cell = rows[r3].cells[c3]
          pieces.push(cell + repeatText(' ', Math.max(0, widths[c3] - displayWidth(cell))))
        }
        var rebuilt = pieces.join(' & ') + rows[r3].tail + rows[r3].rest
        var original = lines[rows[r3].line - 1]
        if (rebuilt !== original) {
          var offset = lineOffset(source, rows[r3].line)
          edits.push({ from: offset, to: offset + original.length, insert: rebuilt })
        }
      }
      return edits
    }

    /** 右键「整理全文缩进」：整篇按环境层级重排（\item 续行也算）。 */
    function indentWholeDocument() {
      var tab = activeTab()
      if (!tab) return
      var text = String(tab.text || '')
      var lines = text.split('\n')
      var edits = buildStructuredIndentEdits(text, 1, lines.length)
      if (!edits.length) {
        patch({ notice: '缩进已经是整齐的', noticeOk: true })
        return
      }
      if (!editorBridge.applyEdits) {
        patch({ notice: '编辑器还没就绪，稍后再试', noticeOk: false })
        return
      }
      editorBridge.applyEdits(edits)
    }

    /** 编辑器里按 Tab / Shift+Tab：选中行（或光标所在行）整块加减一格。 */
    function applyIndentKey(outdent) {
      if (!editorBridge.selection || !editorBridge.applyEdits) return 'native'
      var tab = activeTab()
      if (!tab) return 'native'
      var selection = editorBridge.selection()
      if (!selection) return 'native'
      var text = String(tab.text || '')
      var edits = buildTabIndentEdits(text, selection.fromLine, selection.toLine, outdent)
      if (!edits.length) return 'handled'
      // 不传 cursor：让 CodeMirror 自己把现有选区映射过这一次改动，光标不跳到行首
      editorBridge.applyEdits(edits)
      return 'handled'
    }

    /** 右键「表格 & 对齐」：选区落在表格里时按列宽排 &。 */
    function alignTableSelection() {
      var tab = activeTab()
      if (!tab) return
      var text = String(tab.text || '')
      var selection = editorBridge.selection ? editorBridge.selection() : null
      var fromLine = selection && Number(selection.fromLine) ? Number(selection.fromLine) : 1
      var toLine = selection && Number(selection.toLine) ? Number(selection.toLine) : fromLine
      var block = findTableBlock(text.split('\n'), fromLine)
      if (!block) {
        patch({ notice: '先把光标放进表格（tabular / longtable）里', noticeOk: false })
        return
      }
      var edits = buildTableAlignEdits(text, fromLine, toLine)
      if (!edits.length) {
        patch({ notice: '表格已经是对齐的', noticeOk: true })
        return
      }
      if (!editorBridge.applyEdits) {
        patch({ notice: '编辑器还没就绪，稍后再试', noticeOk: false })
        return
      }
      editorBridge.applyEdits(edits, lineOffset(text, fromLine))
    }

    /* ------------------------------------------------------------------ *
     * 公式实时预览（新增，独立代码块）
     *
     * 光标停在公式里 → 右下角浮一张卡片，用平台自带的 MarkdownText（内含 KaTeX）
     * 把这段公式排出来。**不动内核、不改既有编辑逻辑**：位置靠 editorBridge 新加的
     * cursorOffset()，渲染靠文件开头已经取到的 MarkdownText。
     * 纯函数一律导出 __xxx，自测直接调。
     * ------------------------------------------------------------------ */

    /** 把源码里「不会被排版」的区间按等长置空（注释），字符位置保持不变。 */
    function maskMathSource(text) {
      var src = String(text == null ? '' : text)
      var out = src.split('')
      var i = 0
      while (i < src.length) {
        var ch = src.charAt(i)
        if (ch === '\\') { i += 2; continue }   // 转义符跳过（\$ 不算公式起点）
        if (ch === '%') {
          while (i < src.length && src.charAt(i) !== '\n') { out[i] = ' '; i++ }
          continue
        }
        i++
      }
      return out.join('')
    }

    // 注意：不能叫 MATH_ENVS —— 文件上面词法着色那块已经用这个名字存了一个对象，
    // 同名 var 会把它覆盖掉，公式全变白（踩过一次）。
    var MATH_PREVIEW_ENVS = ['equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*', 'eqnarray', 'eqnarray*', 'displaymath', 'math', 'flalign', 'flalign*', 'alignat', 'alignat*']

    /** 找出全文里所有公式区间：[{from, to, src, kind}]，kind = 'inline' | 'display'。 */
    function collectMathSpans(text) {
      var masked = maskMathSource(text)
      var spans = []
      var add = function (from, to, kind, body) {
        if (to > from) spans.push({ from: from, to: to, src: body, kind: kind })
      }
      var i = 0
      var len = masked.length
      while (i < len) {
        var ch = masked.charAt(i)
        if (ch === '\\' && masked.charAt(i + 1) === '[') {
          var closeB = masked.indexOf('\\]', i + 2)
          if (closeB < 0) break
          add(i, closeB + 2, 'display', text.slice(i + 2, closeB))
          i = closeB + 2
          continue
        }
        if (ch === '\\' && masked.charAt(i + 1) === '(') {
          var closeP = masked.indexOf('\\)', i + 2)
          if (closeP < 0) break
          add(i, closeP + 2, 'inline', text.slice(i + 2, closeP))
          i = closeP + 2
          continue
        }
        if (ch === '\\' && masked.substr(i, 6) === '\\begin') {
          var nameMatch = /^\\begin\s*\{([^}]*)\}/.exec(masked.slice(i))
          if (nameMatch && MATH_PREVIEW_ENVS.indexOf(nameMatch[1].trim()) >= 0) {
            var closeTag = '\\end{' + nameMatch[1].trim() + '}'
            var closeAt = masked.indexOf(closeTag, i + nameMatch[0].length)
            if (closeAt < 0) break
            add(i, closeAt + closeTag.length, 'display', text.slice(i, closeAt + closeTag.length))
            i = closeAt + closeTag.length
            continue
          }
        }
        if (ch === '$' && masked.charAt(i + 1) === '$') {
          var closeD = masked.indexOf('$$', i + 2)
          if (closeD < 0) break
          add(i, closeD + 2, 'display', text.slice(i + 2, closeD))
          i = closeD + 2
          continue
        }
        if (ch === '$') {
          var closeS = -1
          for (var k = i + 1; k < len; k++) {
            var cur = masked.charAt(k)
            if (cur === '\n') break
            if (cur === '$') { closeS = k; break }
          }
          if (closeS < 0) { i++; continue }
          add(i, closeS + 1, 'inline', text.slice(i + 1, closeS))
          i = closeS + 1
          continue
        }
        i++
      }
      return spans
    }

    /** 光标（字符偏移）落在哪个公式里：取包含它的最小那个。 */
    function mathSpanAt(text, offset) {
      var at = Number(offset)
      if (!(at >= 0)) return null
      var spans = collectMathSpans(text)
      var found = null
      for (var i = 0; i < spans.length; i++) {
        var span = spans[i]
        if (at <= span.from || at >= span.to) continue
        if (!found || (span.to - span.from) < (found.to - found.from)) found = span
      }
      return found
    }

    /** 公式源码 → 交给 MarkdownText 的文本（KaTeX 认 $$…$$）。 */
    function mathToMarkdown(span) {
      if (!span || !span.src) return ''
      var body = String(span.src)
      body = body.replace(/\\label\s*\{[^}]*\}/g, '').replace(/\\(nonumber|notag)\b/g, '')
      body = body.replace(/\s+$/, '')
      if (!body.trim()) return ''
      // equation / equation\* / displaymath 这类环境在 KaTeX 里会额外造一个**空的编号容器**，
      // 卡片一窄它就挤到公式上（用户 2026-12-01 报的「公式和编号重叠」）。
      // 把外层壳剥掉、只留里面的 aligned —— 排版结果一样，但不再有那个空编号。
      body = body.replace(/^\s*\\begin\{(equation\*?|displaymath)\}/, '').replace(/\\end\{(equation\*?|displaymath)\}\s*$/, '')
      body = body.trim()
      if (!body.trim()) return ''
      var envLike = /^\s*\\begin\{(align|gather|multline|eqnarray|flalign|alignat)\*?\}/
      if (envLike.test(body)) {
        body = body.replace(/^\s*\\begin\{[^}]*\}/, '\\begin{aligned}').replace(/\\end\{[^}]*\}\s*$/, '\\end{aligned}')
        // 围栏必须独占一行：micromark 的 mathFlow 只认行首 `$$`，写成 `$$…$$` 同行会被当普通
        // 段落，KaTeX 收到带 $$ 残余的文本直接报错（用户截图里那一片红字就是这个）。
        return '$$\n' + body + '\n$$'
      }
      if (span.kind === 'display') return '$$\n' + body + '\n$$'
      return '$' + body + '$'
    }

    /** 开关：偏好落 localStorage（照 pdfNative 的做法），不写进会话分片。 */
    function toggleMathPreview() {
      var next = state.mathPreviewOpen !== true
      patch({ mathPreviewOpen: next, mathPreviewSrc: next ? state.mathPreviewSrc : '' })
      persist()
      if (next) refreshMathPreview()
      return next
    }

    /** 按当前光标重算卡片内容：光标不在公式里就收起（开关保持开着）。 */
    function refreshMathPreview() {
      if (state.mathPreviewOpen !== true) return ''
      var tab = activeTab()
      if (!tab) return ''
      var offset = editorBridge.cursorOffset ? editorBridge.cursorOffset() : -1
      if (!(offset >= 0)) return state.mathPreviewSrc
      var span = mathSpanAt(String(tab.text || ''), offset)
      var next = span ? mathToMarkdown(span) : ''
      var nextKind = span ? span.kind : ''
      if (next !== state.mathPreviewSrc || nextKind !== state.mathPreviewKind) patch({ mathPreviewSrc: next, mathPreviewKind: nextKind })
      return next
    }

    /** Esc 收起公式卡片（只在有卡片时裁掉，不影响编辑器自己的 Esc）。 */
    function mathPreviewKeydown(event) {
      if (!event || event.key !== 'Escape') return false
      if (!state.mathPreviewSrc) return false
      if (state.mathPreviewOpen !== true) return false
      patch({ mathPreviewSrc: '' })
      return true
    }

    /** 卡片里「原文」那一行：把 $…$ / $…$ 的包装剥回去。 */
    function mathSourceLabel(text) {
      var src = String(text == null ? '' : text).trim()
      if (src.length >= 4 && src.indexOf('$$') === 0 && src.lastIndexOf('$$') === src.length - 2) return src.slice(2, src.length - 2).trim()
      if (src.length >= 2 && src.charAt(0) === '$' && src.charAt(src.length - 1) === '$') return src.slice(1, src.length - 1).trim()
      return src
    }

    /* ------------------------------------------------------------------ *
     * 工具箱：文档统计 / 引用检查 / 本地历史 / 常用片段（A 组，2026-11-30）
     *
     * 这一整块是新增的独立逻辑：只读 tab.text 或调新端点，不改上面任何一个
     * 既有函数。所有计算都写成纯函数并导出 __xxx，方便自测直接调。
     * ------------------------------------------------------------------ */

    /** 文档统计：行数、字符、中文、英文词、命令、公式、图表、章节。 */
    function computeDocStats(text) {
      var src = String(text == null ? '' : text)
      var lines = src.split('\n')
      var stats = {
        lines: lines.length,
        chars: src.length,
        charsNoSpace: src.replace(/\s+/g, '').length,
        cjk: 0,
        words: 0,
        commands: 0,
        mathInline: 0,
        mathBlock: 0,
        figures: 0,
        tables: 0,
        sections: 0,
        labels: 0,
        refs: 0,
        cites: 0,
        envs: 0,
        comments: 0,
        blank: 0
      }
      var cjkRe = /[\u4e00-\u9fff\u3400-\u4dbf]/g
      var hit = src.match(cjkRe)
      stats.cjk = hit ? hit.length : 0
      // 英文词：先剥掉注释与命令，再按空白数
      var cleaned = ''
      for (var i = 0; i < lines.length; i++) {
        var raw = lines[i]
        if (!raw.trim()) { stats.blank++; continue }
        var body = stripLatexComment(raw)
        if (/^\s*%/.test(raw)) { stats.comments++; cleaned += '\n'; continue }
        cleaned += body + '\n'
      }
      var words = cleaned.replace(/\\[a-zA-Z@]+\*?/g, ' ').match(/[A-Za-z][A-Za-z'’-]*/g)
      stats.words = words ? words.length : 0
      for (var j = 0; j < lines.length; j++) {
        var one = stripLatexComment(lines[j])
        if (/^\s*%/.test(lines[j])) continue
        var cmds = one.match(/\\[a-zA-Z@]+\*?/g)
        stats.commands += cmds ? cmds.length : 0
        var begins = one.match(/\\(begin|end)\s*\{/g)
        stats.envs += begins ? begins.length : 0
      }
      // 公式：$$…$$ / \[…\] 记块级；$…$ / \(…\) 记行内。
      // 必须先剥注释与转义的 \$，再按分隔符**成对**数 —— 单个 $ 只是半个公式
      var formulaSrc = ''
      for (var f = 0; f < lines.length; f++) {
        formulaSrc += (/^\s*%/.test(lines[f]) ? '' : stripLatexComment(lines[f])) + '\n'
      }
      formulaSrc = formulaSrc.replace(/\\\$/g, '')
      var blockDollar = formulaSrc.match(/\$\$/g)
      stats.mathBlock = Math.floor((blockDollar ? blockDollar.length : 0) / 2) + (formulaSrc.match(/\\\[/g) || []).length
      var singles = formulaSrc.replace(/\$\$/g, '').match(/\$/g)
      stats.mathInline = Math.floor((singles ? singles.length : 0) / 2) + (formulaSrc.match(/\\\(/g) || []).length
      stats.figures = (src.match(/\\begin\s*\{figure\*?\}/g) || []).length
      stats.tables = (src.match(/\\begin\s*\{(table\*?|longtable\*?|tabular\*?|tabularx)\}/g) || []).length
      stats.sections = (src.match(/\\(part|chapter|section|subsection|subsubsection)\*?\s*(\[[^\]]*\])?\s*\{/g) || []).length
      stats.labels = (src.match(/\\label\s*\{[^}]*\}/g) || []).length
      stats.refs = (src.match(/\\(ref|eqref|autoref|cref|Cref|pageref|nameref)\*?\s*\{[^}]*\}/g) || []).length
      stats.cites = (src.match(/\\cite[a-zA-Z]*\*?\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/g) || []).length
      return stats
    }

    /** 同一个字符串只算一次（状态栏每帧都会取一遍）。 */
    var docStatsCache = { text: null, stats: null }
    function docStatsOf(text) {
      var src = String(text == null ? '' : text)
      if (docStatsCache.text === src && docStatsCache.stats) return docStatsCache.stats
      var stats = computeDocStats(src)
      docStatsCache.text = src
      docStatsCache.stats = stats
      return stats
    }

    /** 统计条要显示的那一行短文案。 */
    function docStatsSummary(stats) {
      if (!stats) return ''
      var parts = []
      parts.push(stats.lines + ' 行')
      parts.push(stats.cjk + ' 汉字')
      parts.push(stats.words + ' 词')
      parts.push(stats.figures + ' 图')
      parts.push(stats.tables + ' 表')
      return parts.join(' · ')
    }

    /**
     * \begin / \end 配对：按出现顺序压栈匹配，返回每对的行号。
     * 只在同一文件内配对，注释行与 % 之后的内容不参与。
     */
    function findEnvPairs(text) {
      var lines = String(text == null ? '' : text).split('\n')
      var stack = []
      var pairs = []
      var unclosed = []
      for (var i = 0; i < lines.length; i++) {
        var rest = stripLatexComment(lines[i])
        var re = /\\(begin|end)\s*\{([^}]*)\}/g
        var m
        while ((m = re.exec(rest)) !== null) {
          var kind = m[1]
          var name = m[2].trim()
          if (!name) continue
          if (kind === 'begin') {
            stack.push({ name: name, line: i + 1 })
          } else {
            // 往回找同名的那一层（容忍中间有没闭合的环境）
            var at = -1
            for (var k = stack.length - 1; k >= 0; k--) {
              if (stack[k].name === name) { at = k; break }
            }
            if (at < 0) {
              unclosed.push({ name: name, line: i + 1, kind: 'end' })
              continue
            }
            var open = stack[at]
            for (var d = stack.length - 1; d > at; d--) {
              unclosed.push({ name: stack[d].name, line: stack[d].line, kind: 'begin' })
            }
            stack.length = at
            pairs.push({ name: name, beginLine: open.line, endLine: i + 1 })
          }
        }
      }
      for (var n = 0; n < stack.length; n++) {
        unclosed.push({ name: stack[n].name, line: stack[n].line, kind: 'begin' })
      }
      pairs.sort(function (a, b) { return a.beginLine - b.beginLine || a.endLine - b.endLine })
      unclosed.sort(function (a, b) { return a.line - b.line })
      return { pairs: pairs, unclosed: unclosed }
    }

    /** 光标所在的最内层环境对（没有就 null）。 */
    function envPairAt(pairs, line) {
      var list = Array.isArray(pairs) ? pairs : []
      var at = Number(line) || 0
      var best = null
      for (var i = 0; i < list.length; i++) {
        var one = list[i]
        if (one.beginLine <= at && at <= one.endLine) {
          if (!best || (one.endLine - one.beginLine) <= (best.endLine - best.beginLine)) best = one
        }
      }
      return best
    }

    /** 引用检查结果 → 面板要的几组行（每组带标题与可点行）。 */
    function refCheckRows(result) {
      var data = result || {}
      var rows = []
      var add = function (title, list) {
        var items = Array.isArray(list) ? list : []
        rows.push({ title: title, count: items.length, items: items })
      }
      add('缺定义（\\ref 指向的 \\label 不存在）', data.missingLabels)
      add('定义了但没被引用', data.unusedLabels)
      add('缺文献（\\cite 指向的 key 不在 .bib）', data.missingCites)
      add('文献库里有、正文没引用', (data.unusedBib || []).map(function (key) { return { key: key } }))
      return rows
    }

    /** 浮层标题（现在只剩引用检查一页）。 */
    function toolBoxTitle() {
      return '引用检查'
    }

    /** 打开引用检查浮层（再点一次就是关）。 */
    function openToolBox() {
      if (state.toolBoxOpen) {
        patch({ toolBoxOpen: false })
        return false
      }
      patch({ toolBoxOpen: true })
      runRefCheck()
      return true
    }

    function closeToolBox() {
      patch({ toolBoxOpen: false })
    }

    /** 引用检查：跑宿主 refcheck（跨文件扫 .tex）。 */
    function runRefCheck() {
      var root = state.root
      if (!root) { patch({ refCheckNotice: '先打开一个项目文件夹' }); return Promise.resolve() }
      patch({ refCheckBusy: 'refcheck', refCheckNotice: '' })
      return api('refcheck', { root: root }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ refCheckBusy: '', refCheck: data, refCheckNotice: '' })
        return undefined
      }).catch(function (failure) {
        patch({ refCheckBusy: '', refCheckNotice: describe(failure) })
      })
    }


    /* ------------------------------------------------------------------ *
     * Git 面板（v1.1.11）：改动痕迹 / 推送·同步 / 提交历史
     *
     * 用户 2026-12-01 原话：「我不需要很复杂的，就需要仨功能：改动痕迹、
     * 推送/同步按钮和提交历史。」入口放顶栏投屏按钮旁（红底 GIT 文字），
     * 交互面板从右侧边滑出（PDF 预览区右边）。
     *
     * 这一整块是新增的独立逻辑：只调新加的 git-* 端点，不改上面任何一个既有函数。
     * ------------------------------------------------------------------ */

    /**
     * 宿主是旧版时的提示：lib/server.js 改过但没重开 DSH，会回「未知端点 xxx」。
     * 光刷新页面不够（面板代码是新的、宿主还是旧的），必须重开 DSH。
     */
    function gitEndpointHint(failure) {
      var message = describe(failure)
      if (/未知端点/.test(message)) {
        return message + '（宿主还在跑旧代码：lib/server.js 改过之后要**重开 DSH**，只刷新页面不生效）'
      }
      return message
    }

    /**
     * 打开 / 收起 Git 面板。打开时立刻刷一次状态与历史。
     * 用户 2026-12-02：「仅编辑器」布局下 GIT 点不出来（那一列本来就不显示）。
     * 现在遇到这种情况先把布局切回拆分视图，再打开面板 —— 不让点击落空。
     */
    function toggleGitPanel() {
      if (state.gitOpen) {
        patch({ gitOpen: false })
        syncGitFetchTimer()   // 关面板 → 停掉自动 fetch
        return false
      }
      // 用户 2026-12-02：仅编辑器下点 GIT，**只显示 git 列**，不要把 PDF 一起弹出来。
      // 具体渲染由右半边的 width/display 表达式负责（见 Workbench 的 body），这里只管开。
      patch({ gitOpen: true, gitNotice: '' })
      refreshGitStatus()
      refreshGitLog()
      fetchGitRemote()        // 顺手先拉一次，↑↓ 立刻是最新的（定时器本来就在跑）
      return true
    }

    function closeGitPanel() {
      patch({ gitOpen: false })
    }

    /** 面板打开时多久自动 fetch 一次（毫秒）。3 分钟照 VS Code 的节奏。 */
    var GIT_FETCH_MS = 180000
    /** 自动 fetch 的定时器（面板关掉就清掉，不在后台空转联网）。 */
    var gitFetchTimer = null

    /**
     * 静默 fetch 一次：只更新本地跟踪引用，让 ↑ / ↓ 反映远端真实状态。
     * 失败不弹红字（离线、没网很常见），只把原因留在 gitNotice 里。
     */
    function fetchGitRemote() {
      var root = state.root
      // 面板关着也要能刷：只要求「进着项目」，仓库判断交给 git-status（不是仓库会自己回 isRepo:false）
      if (!root) return Promise.resolve()
      if (state.gitBusy) return Promise.resolve()
      return api('git-fetch', { root: root }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        if (data && data.ok === false && data.message) patch({ gitNotice: data.message })
        refreshGitStatus()
        return undefined
      }).catch(function () { /* 静默：fetch 失败不影响面板 */ })
    }

    /**
     * 自动 fetch 的定时器（v1.1.12 起行为改了）：
     * **只要进了项目就工作**，不再要求 Git 面板打开 —— 用户 2026-12-01 明确
     * 「git 页面无论是否弹出，从起始页进入项目那一刻起 git 模块就要开始工作，
     * 和 VS Code 一致」。面板关着也在后台刷新，打开就是最新的。
     */
    function syncGitFetchTimer() {
      var wanted = Boolean(state.root)
      if (wanted && gitFetchTimer === null && typeof setInterval === 'function') {
        gitFetchTimer = setInterval(function () { fetchGitRemote() }, GIT_FETCH_MS)
      } else if (!wanted && gitFetchTimer !== null) {
        clearInterval(gitFetchTimer)
        gitFetchTimer = null
      }
    }


    function refreshGitStatus() {
      var root = state.root
      if (!root) { patch({ gitNotice: '先打开一个项目文件夹' }); return Promise.resolve() }
      patch({ gitBusy: 'status' })
      return api('git-status', { root: root }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({
          gitBusy: '',
          gitInfo: data,
          gitNotice: data.isRepo ? '' : (data.reason || '这个文件夹不是 git 仓库'),
          // 换了仓库或当前展开的文件没了：收起 diff
          gitSelected: data.isRepo ? state.gitSelected : '',
          gitDiff: data.isRepo ? state.gitDiff : null
        })
        if (data.isRepo) refreshGitBranches()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: describe(failure) })
      })
    }

    /** 本地分支清单（顶部下拉）。 */
    function refreshGitBranches() {
      var root = state.root
      if (!root) return Promise.resolve()
      return api('git-branches', { root: root }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBranches: data.branches || [] })
        return undefined
      }).catch(function () { /* 分支读不到不影响主流程 */ })
    }

    /** 提交历史。 */
    function refreshGitLog() {
      var root = state.root
      if (!root) return Promise.resolve()
      patch({ gitBusy: state.gitBusy || 'log' })
      return api('git-log', { root: root, limit: 40 }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({
          gitBusy: state.gitBusy === 'log' ? '' : state.gitBusy,
          gitLog: data.commits || [],
          gitLogNotice: data.notice || ''
        })
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: state.gitBusy === 'log' ? '' : state.gitBusy, gitLogNotice: describe(failure) })
      })
    }

    /** 点一个改动文件：展开 / 收起它的 diff（再点同一个就收起）。 */
    function toggleGitDiff(file) {
      var rel = file && file.rel ? file.rel : ''
      if (!rel) return Promise.resolve()
      if (state.gitSelected === rel) { patch({ gitSelected: '', gitDiff: null }); return Promise.resolve() }
      var root = state.root
      patch({ gitSelected: rel, gitDiff: null, gitBusy: 'diff' })
      return api('git-diff', { root: root, rel: rel, staged: file.staged === true }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitDiff: data })
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: describe(failure) })
      })
    }

    /** 推送（git-push）。 */
    function gitPush() {
      var root = state.root
      if (!root || state.gitBusy) return Promise.resolve()
      var info = state.gitInfo || {}
      patch({ gitBusy: 'push', gitNotice: '正在推送…' })
      return api('git-push', { root: root, upstream: info.upstream || '' }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitNotice: data.message || '' })
        refreshGitStatus()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: gitEndpointHint(failure) })
      })
    }

    /**
     * 同步 = 提交本地改动 → 拉取（--rebase --autostash）→ 推送。
     * 少了「提交」这一步，未提交的改动不会被 push 带走，远端（Overleaf）就看不到更新
     * —— 用户 2026-12-01 报的「点了同步 Overleaf 没动静」就是这条。
     */
    function gitSync() {
      var root = state.root
      if (!root || state.gitBusy) return Promise.resolve()
      var info = state.gitInfo || {}
      var count = (info.files || []).length
      // 提交信息：面板输入框有就用它，否则自动生成（带上改了几个文件，事后看得懂）
      var message = String(state.gitCommitMessage || '').trim()
        || ('同步 ' + count + ' 个文件（' + new Date().toISOString().slice(0, 16).replace('T', ' ') + '）')
      patch({ gitBusy: 'sync', gitNotice: '正在同步：提交 → 拉取 → 推送…' })
      return api('git-sync', { root: root, message: message }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitNotice: data.message || '', gitCommitMessage: data.ok ? '' : state.gitCommitMessage })
        refreshGitStatus()
        refreshGitLog()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: gitEndpointHint(failure) })
      })
    }

    /** 只提交不推送（面板里也有单独按钮：先攒几个提交再一起推）。 */
    function gitCommit() {
      var root = state.root
      if (!root || state.gitBusy) return Promise.resolve()
      var message = String(state.gitCommitMessage || '').trim()
      if (!message) { patch({ gitNotice: '先写提交信息' }); return Promise.resolve() }
      patch({ gitBusy: 'commit', gitNotice: '正在暂存并提交…' })
      // 只调一个端点：宿主那边 git-commit 自己会先 git add -A
      //（少一个调用就少一个「宿主是旧版→未知端点」的失败点）
      return api('git-commit', { root: root, message: message }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitNotice: data.message || '', gitCommitMessage: data.ok ? '' : state.gitCommitMessage })
        refreshGitStatus()
        refreshGitLog()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: gitEndpointHint(failure) })
      })
    }

    /** 提交全部改动，然后推送（远端没有新提交时用）。 */
    function gitCommitAndPush() {
      var root = state.root
      if (!root || state.gitBusy) return Promise.resolve()
      var message = String(state.gitCommitMessage || '').trim()
        || ('提交 ' + new Date().toISOString().slice(0, 16).replace('T', ' '))
      patch({ gitBusy: 'push', gitNotice: '正在提交并推送…' })
      return api('git-commit', { root: root, message: message }).then(function () {
        return api('git-push', { root: root, upstream: (state.gitInfo && state.gitInfo.upstream) || '' })
      }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitNotice: data.message || '', gitCommitMessage: '' })
        refreshGitStatus()
        refreshGitLog()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: gitEndpointHint(failure) })
      })
    }

    /** 提交全部改动，然后走完整同步（提交 → 拉取 → 推送）。 */
    function gitCommitAndSync() {
      var root = state.root
      if (!root || state.gitBusy) return Promise.resolve()
      var message = String(state.gitCommitMessage || '').trim()
        || ('同步 ' + new Date().toISOString().slice(0, 16).replace('T', ' '))
      patch({ gitBusy: 'sync', gitNotice: '正在提交并同步（提交 → 拉取 → 推送）…' })
      // 直接调 git-sync：它自己会 add -A + commit，然后把提交信息一起用上
      return api('git-sync', { root: root, message: message }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitNotice: data.message || '', gitCommitMessage: data.ok ? '' : state.gitCommitMessage })
        refreshGitStatus()
        refreshGitLog()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: gitEndpointHint(failure) })
      })
    }

    /** 切分支。 */
    function gitSwitchBranch(name) {
      var root = state.root
      var branch = String(name || '')
      if (!root || !branch || state.gitBusy) return Promise.resolve()
      if (state.gitInfo && state.gitInfo.branch === branch) return Promise.resolve()
      patch({ gitBusy: 'switch', gitNotice: '正在切到 ' + branch + '…' })
      return api('git-switch', { root: root, branch: branch }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitBusy: '', gitNotice: data.message || '' })
        refreshGitStatus()
        refreshGitLog()
        return undefined
      }).catch(function (failure) {
        patch({ gitBusy: '', gitNotice: describe(failure) })
      })
    }

    /** 展开某次提交的文件清单（再点一次收起）。 */
    function toggleGitShow(hash) {
      var key = String(hash || '')
      if (!key) return Promise.resolve()
      if (state.gitShowHash === key) { patch({ gitShowHash: '', gitShowFiles: null }); return Promise.resolve() }
      var root = state.root
      patch({ gitShowHash: key, gitShowFiles: null })
      return api('git-show', { root: root, hash: key }).then(function (data) {
        if (normalizePath(state.root) !== normalizePath(root)) return undefined
        patch({ gitShowFiles: data.files || [] })
        return undefined
      }).catch(function (failure) {
        patch({ gitNotice: describe(failure) })
      })
    }

    /** diff 文本 → 带颜色的行（纯函数，自测直接用）。 */
    function gitDiffRows(text) {
      var lines = String(text || '').split('\n')
      var rows = []
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i]
        var kind = 'ctx'
        if (line.indexOf('+++') === 0 || line.indexOf('---') === 0) kind = 'meta'
        else if (line.indexOf('@@') === 0) kind = 'hunk'
        else if (line.charAt(0) === '+') kind = 'add'
        else if (line.charAt(0) === '-') kind = 'del'
        rows.push({ text: line, kind: kind })
      }
      return rows
    }

    /** 改动文件的单字状态（M/A/D/R/?）→ 颜色。纯函数。 */
    function gitStatusCode(file) {
      if (!file) return '?'
      if (file.untracked) return '?'
      return String(file.code || 'M').charAt(0)
    }

    /** 提交分体按钮右三角展开的三项（用户 2026-12-01 指定）。 */
    var GIT_COMMIT_ACTIONS = [
      { key: 'commit', label: '提交', hint: '只提交到本地（git add -A + git commit）' },
      { key: 'push', label: '提交和推送', hint: '提交后立即 git push（远端没有新提交时用）' },
      { key: 'sync', label: '提交和同步', hint: '提交后先 git pull --rebase --autostash 再 push（远端可能有别人的改动时用）' }
    ]

    var GIT_CODE_COLOR = { M: '#d99a2b', A: '#4f9d69', D: '#e06c5a', R: '#4d8bf8', C: '#4d8bf8', '?': '#8a8a8a', U: '#c678dd' }

    /** 右键「跳到配对的 \\begin/\\end」：光标在环境里就跳到另一端。 */
    function gotoEnvPair(line) {
      var tab = activeTab()
      if (!tab) return
      var text = String(tab.text || '')
      var found = findEnvPairs(text)
      var pair = envPairAt(found.pairs, line)
      if (!pair) {
        patch({ notice: '光标不在 \\begin…\\end 配对里', noticeOk: false })
        return
      }
      // 离哪端近就跳另一端
      var fromBegin = Math.abs(line - pair.beginLine)
      var fromEnd = Math.abs(line - pair.endLine)
      var target = fromBegin <= fromEnd ? pair.endLine : pair.beginLine
      if (editorBridge.jumpTo) editorBridge.jumpTo(target)
      patch({ flashLine: target, flashAt: Date.now(), notice: '跳到 ' + target + ' 行（' + pair.name + ' 的' + (fromBegin <= fromEnd ? '结尾' : '开头') + '）', noticeOk: true })
    }

    /* ------------------------------------------------------------------ *
     * 全项目搜索（宿主 search 端点）
     *
     * 跟上面的「查找 / 替换」分工：那个只管当前标签、带替换；这个跨所有
     * .tex/.bib/.sty，只读、点了就跳。结果按文件分组，跳过编译产物
     * （.aux/.log 那些由宿主侧 AUX_EXT 滤掉，否则搜 \ref 全被中间文件淹掉）。
     * ------------------------------------------------------------------- */

    /** 按文件分组（保持宿主返回的先后顺序，组内按行号升序）。纯函数，方便自测。 */
    function groupSearchMatches(matches) {
      var list = Array.isArray(matches) ? matches : []
      var order = []
      var buckets = Object.create(null)
      for (var i = 0; i < list.length; i++) {
        var item = list[i]
        if (!item || !item.rel) continue
        var rel = String(item.rel)
        if (!buckets[rel]) { buckets[rel] = []; order.push(rel) }
        buckets[rel].push(item)
      }
      return order.map(function (rel) {
        var rows = buckets[rel].slice().sort(function (a, b) {
          return (Number(a.line) || 0) - (Number(b.line) || 0) ||
            (Number(a.col) || 0) - (Number(b.col) || 0)
        })
        return { rel: rel, name: rel.split('/').pop(), matches: rows }
      })
    }

    /* ------------------------------------------------------------------ *
     * 多文件工程（v2.0.2 起）：编译/同步都认「主文档」
     *
     * 用户 m06391：chap02.tex 这种子文件点编译会报 \chapter 未定义、双向同步也失效。
     * 这里在前端就把「当前 tab 属于哪个主文档 / 属于哪个 \include 目标」算好，
     * 传给宿主；算不出来时退回原来的行为（宿主也会再兜一层）。
     * ------------------------------------------------------------------ */

    /** 反斜杠转正斜杠 + 去 ./ 前缀（路径统一，避免 Windows 差异）。 */
    function normalizeRelPath(value) {
      return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '')
    }

    /**
     * 从主文档源码里抽 \include / \input 目标（去 .tex、正斜杠）。
     * 与宿主 parseIncludeTargets 同语义，前端也留一份（好让自测直接验）。
     */
    function includeTargetsOf(text) {
      var out = []
      var re = /\\(?:include|input)\s*\{([^}]+)\}/g
      var hit
      while ((hit = re.exec(String(text || ''))) !== null) {
        var target = normalizeRelPath(hit[1].trim()).replace(/\.tex$/i, '')
        if (target && out.indexOf(target) < 0) out.push(target)
      }
      return out
    }

    /** 这个 tex 文本是不是「文档根」（有 \documentclass 或 \begin{document}）。 */
    function looksLikeDocumentRoot(text) {
      var src = String(text || '')
      return /\\documentclass\b/.test(src) || /\\begin\s*\{document\}/.test(src)
    }

    /**
     * 求「当前这个 tex 该编哪个主文档、以及要不要按章快速编译」。
     * 返回 { mainRel, scope, isSub }
     *   mainRel —— 主文档相对路径（空 = 没找到，调用方退回原逻辑）
     *   scope   —— 当前文件对应的 \include 目标（空 = 不按章编译）
     */
    function resolveMainDocument(tab, files, tabs) {
      var empty = { mainRel: '', scope: '', isSub: false }
      if (!tab || !tab.root || !tab.rel) return empty
      var rel = normalizeRelPath(tab.rel)
      if (!/\.(tex|ltx|latex)$/i.test(rel)) return empty
      // ① 自己就是文档根
      if (looksLikeDocumentRoot(tab.text)) return { mainRel: rel, scope: '', isSub: false }
      // ② magic comment  % !TeX root = ../main.tex
      var head = String(tab.text || '').split(/\r?\n/).slice(0, 12).join('\n')
      var magic = head.match(/!\s*TeX\s+root\s*=\s*([^\s]+)/i)
      if (magic) {
        var baseDir = rel.split('/').slice(0, -1).join('/')
        var joined = normalizeRelPath((baseDir ? baseDir + '/' : '') + magic[1])
        // 把 ../ 折叠掉
        var parts = []
        var segs = joined.split('/')
        for (var i = 0; i < segs.length; i++) {
          var seg = segs[i]
          if (!seg || seg === '.') continue
          if (seg === '..') { parts.pop(); continue }
          parts.push(seg)
        }
        var resolved = parts.join('/')
        var exists = (files || []).some(function (file) {
          return normalizeRelPath(file.rel).toLowerCase() === resolved.toLowerCase()
        })
        if (exists) {
          // magic comment 只给出主文档，没给 include 目标 → 由主文档的 include 列表倒推
          var scopeGuess = ''
          for (var g = 0; g < (tabs || []).length; g++) {
            var guessTab = tabs[g]
            if (!guessTab || normalizePath(guessTab.root || '') !== normalizePath(tab.root)) continue
            if (normalizeRelPath(guessTab.rel).toLowerCase() !== resolved.toLowerCase()) continue
            if (!looksLikeDocumentRoot(guessTab.text)) continue
            scopeGuess = ''
            var guessTargets = includeTargetsOf(guessTab.text)
            for (var gt = 0; gt < guessTargets.length; gt++) {
              if (normalizeRelPath(guessTargets[gt]).toLowerCase() === rel.replace(/\.tex$/i, '').toLowerCase()) {
                scopeGuess = guessTargets[gt]
                break
              }
            }
            break
          }
          return { mainRel: resolved, scope: scopeGuess, isSub: true }
        }
      }
      // ③ 在已打开的同项目 tab 里找主文档（省一次扫盘，够用）
      var candidates = (tabs || []).filter(function (item) {
        return item && normalizePath(item.root || '') === normalizePath(tab.root) && normalizeRelPath(item.rel) !== rel
      })
      for (var c = 0; c < candidates.length; c++) {
        var candidate = candidates[c]
        if (!looksLikeDocumentRoot(candidate.text)) continue
        var targets = includeTargetsOf(candidate.text)
        // include 路径是相对**主文档所在目录**的（LaTeX 规则），要补上目录前缀再比
        var candidateDir = normalizeRelPath(candidate.rel).split('/').slice(0, -1).join('/')
        for (var t = 0; t < targets.length; t++) {
          var targetRel = normalizeRelPath((candidateDir ? candidateDir + '/' : '') + targets[t]).replace(/\.tex$/i, '').toLowerCase()
          if (targetRel === rel.replace(/\.tex$/i, '').toLowerCase()) {
            return { mainRel: normalizeRelPath(candidate.rel), scope: targets[t], isSub: true }
          }
        }
      }
      // ④ 项目根目录的 main.tex
      var mainEntry = (files || []).filter(function (file) {
        return normalizeRelPath(file.rel).toLowerCase() === 'main.tex'
      })[0]
      if (mainEntry) return { mainRel: 'main.tex', scope: '', isSub: true }
      return empty
    }

    /** 发一次全项目搜索。空查询直接清空结果，不打扰宿主。 */
    function runProjectSearch() {
      var root = state.root
      var query = String(state.projSearchQuery || '').trim()
      if (!root) { patch({ projSearchNotice: '先打开一个项目文件夹' }); return Promise.resolve() }
      if (!query) {
        patch({ projSearchResult: null, projSearchNotice: '', projSearchBusy: '' })
        return Promise.resolve()
      }
      patch({ projSearchBusy: 'search', projSearchNotice: '' })
      return api('search', {
        root: root,
        query: query,
        caseSensitive: state.projSearchCase === true,
        regex: state.projSearchRegex === true
      }).then(function (data) {
        // 回包期间切了会话/切了项目：这份结果属于上一个项目，丢掉
        if (normalizePath(root) !== normalizePath(state.root)) return undefined
        patch({
          projSearchBusy: '',
          projSearchResult: data || null,
          projSearchNotice: data && data.matches && data.matches.length
            ? (data.truncated ? '结果太多，只显示前 ' + data.matches.length + ' 条' : '')
            : '没有匹配'
        })
        return undefined
      }).catch(function (failure) {
        if (normalizePath(root) !== normalizePath(state.root)) return
        patch({ projSearchBusy: '', projSearchResult: null, projSearchNotice: describe(failure) })
      })
    }

    /**
     * 全项目「全部替换」：把当前查询在**所有命中文件**里批量替换并写盘。
     * 跟面板内的「文档内替换」完全独立（那个只改内存里的当前标签）。
     */
    function runProjectReplaceAll() {
      var root = state.root
      var query = String(state.projSearchQuery || '').trim()
      if (!root) { patch({ projReplaceNotice: '先打开一个项目文件夹' }); return Promise.resolve() }
      if (!query) { patch({ projReplaceNotice: '先输入要查找的内容' }); return Promise.resolve() }
      if (state.projReplaceBusy) return Promise.resolve()
      patch({ projReplaceBusy: 'replace', projReplaceNotice: '' })
      return api('replace-all', {
        root: root,
        query: query,
        replacement: String(state.projSearchReplace || ''),
        caseSensitive: state.projSearchCase === true,
        regex: state.projSearchRegex === true
      }).then(function (data) {
        if (normalizePath(root) !== normalizePath(state.root)) return undefined
        var files = (data && data.files) || []
        var total = (data && data.total) || 0
        patch({
          projReplaceBusy: '',
          projReplaceNotice: total
            ? ('已替换 ' + total + ' 处，涉及 ' + files.length + ' 个文件（已写盘）')
            : '没有可替换的内容'
        })
        // 替换完重跑一次搜索，让列表反映新内容
        runProjectSearch()
        // 打开的标签里若被改过，交给外部同步那条链路去刷（它每 2 秒一比）
        syncExternalChanges()
        return undefined
      }).catch(function (failure) {
        if (normalizePath(root) !== normalizePath(state.root)) return
        patch({ projReplaceBusy: '', projReplaceNotice: describe(failure) })
      })
    }

    /** 全项目「替换这一处」：按命中行的 rel/line/col 只改那一处。 */
    function runProjectReplaceOne(item) {
      var root = state.root
      var query = String(state.projSearchQuery || '').trim()
      if (!root || !item || !item.rel) return Promise.resolve()
      if (!query) { patch({ projReplaceNotice: '先输入要查找的内容' }); return Promise.resolve() }
      if (state.projReplaceBusy) return Promise.resolve()
      patch({ projReplaceBusy: 'replaceOne', projReplaceNotice: '' })
      return api('replace-one', {
        root: root,
        query: query,
        replacement: String(state.projSearchReplace || ''),
        caseSensitive: state.projSearchCase === true,
        regex: state.projSearchRegex === true,
        target: { rel: item.rel, line: item.line, col: item.col }
      }).then(function (data) {
        if (normalizePath(root) !== normalizePath(state.root)) return undefined
        var count = (data && data.count) || 0
        patch({ projReplaceBusy: '', projReplaceNotice: count ? '已替换 1 处' : '这一处没替换（内容已变？）' })
        runProjectSearch()
        syncExternalChanges()
        return undefined
      }).catch(function (failure) {
        if (normalizePath(root) !== normalizePath(state.root)) return
        patch({ projReplaceBusy: '', projReplaceNotice: describe(failure) })
      })
    }

    /** 打开全项目搜索浮层（顶栏「全项目搜索」/ Ctrl+Shift+F 进来）。 */
    function openProjectSearch() {
      // 与 tex 文档搜索互斥：两个浮层同一位置，同时开会重叠
      patch({ projSearchOpen: true, searchOpen: false, searchNotice: '' })
      var el = projSearchInputEl
      if (el && typeof el.focus === 'function') { el.focus(); if (el.select) el.select() }
      else requestAnimationFrame(function () { openProjectSearchFocus() })
    }

    function openProjectSearchFocus() {
      var el = projSearchInputEl
      if (el && typeof el.focus === 'function') { el.focus(); if (el.select) el.select() }
    }

    function closeProjectSearch() {
      patch({ projSearchOpen: false })
    }

    /** 点一条结果：打开那个文件（已开就切过去），等编辑器就绪再选中命中处。 */
    function openSearchResult(item) {
      if (!item || !item.rel) return Promise.resolve()
      var root = state.root
      if (!root) return Promise.resolve()
      var line = Math.max(1, Number(item.line) || 1)
      var current = activeTab()
      var go = function () {
        if (editorBridge.selectRange) {
          var text = searchDocText()
          var start = lineOffset(text, line) + Math.max(0, Number(item.col) || 1) - 1
          var end = Math.min(text.length, start + Math.max(1, (Number(item.to) || 0) - (Number(item.from) || 0)))
          editorBridge.selectRange(start, end)
        } else if (editorBridge.jumpTo) {
          editorBridge.jumpTo(line)
        }
        patch({ flashLine: line, flashAt: Date.now() })
      }
      patch({ projSearchOpen: false })
      if (current && current.rel === item.rel) { go(); return Promise.resolve() }
      return openTab(root, item.rel).then(function () {
        // openTab 读盘回来后编辑器按 tab.id 重建，这里等一帧再选中，否则跳在空文档上
        requestAnimationFrame(go)
        return undefined
      })
    }

    /**
     * 定位失败时的说明：宿主半侧没重启（缺 synctex 端点）是最常见的一种。 */
    function syncFailureText(failure, hint) {
      var message = describe(failure)
      if (/未知端点|404/i.test(message)) {
        return '宿主半侧还没有 synctex 端点：关闭 DSH 重新打开一次即可（不是刷新页面）'
      }
      // 「PDF 还不存在」是最常见的可自救失败：告诉用户下一步做什么，别只丢原始错误
      return '定位失败：' + message + (hint ? '（' + hint + '）' : '')
    }

    /* ------------------------------------------------------------------ *
     * 编辑器样式（用 class 而不是每行内联 style）
     * 1400 行的文件若每行都写内联 style，就是 2800+ 个 style 属性要解析与重算；
     * 换成固定 class 后打字/滚动时浏览器的样式重算明显便宜。
     * ------------------------------------------------------------------ */

    /* 面板内所有滚动容器的滚动条：细、圆角、半透明。
       为什么需要：Chromium 默认滚动条是 15px 宽、浅灰、方角的，落在 tex 与 pdf 的交界处
       就像一条粗分割线（用户 2026-11-14 报「分割线太粗」）。作用域用 [data-moling="1"]
       限定在面板自己的根节点下，别改 DSH 其它区域的滚动条。 */
    var WORKBENCH_CSS = [
      '[data-moling="1"] ::-webkit-scrollbar{width:8px;height:8px}',
      // PDF 悬浮工具栏：横向滚动条会让它凭空长高（看起来像换行），直接藏掉
      '[data-moling="1"] .ml-pdf-tools::-webkit-scrollbar{height:0;width:0}',
      '[data-moling="1"] ::-webkit-scrollbar-track{background:transparent}',
      '[data-moling="1"] ::-webkit-scrollbar-thumb{background:rgba(128,128,128,.42);border-radius:4px}',
      '[data-moling="1"] ::-webkit-scrollbar-thumb:hover{background:rgba(128,128,128,.62)}',
      '[data-moling="1"] ::-webkit-scrollbar-corner{background:transparent}',
      // Firefox / 新 Chromium 的标准属性（不支持 ::-webkit-scrollbar 时生效）
      '[data-moling="1"] *{scrollbar-width:thin;scrollbar-color:rgba(128,128,128,.45) transparent}',
      // 章节分割线那行的 `margin-top` 会把行号列顶歪（用户 2026-11-29 报「行号和所在行对不齐」）：
      // CodeMirror 按行元素的**盒子高度**排版，margin 在盒子外面、不计入高度，
      // 于是从 `\section` 那一行起，行号整体比正文高 5px，越往下越明显。
      // 修法：margin 归零、那 5px 挪进 padding（盒内），总占位仍是 9px（8 padding + 1 边框），
      // 观感一模一样，但 CM 量得到、行号就跟着对齐了。
      '[data-moling="1"] .ml-editor .cm-section-rule{margin-top:0 !important;padding-top:8px !important}',
      // 公式预览卡片：卡片宽度由 max-content 决定，但 KaTeX 的 .katex-display 默认
      // display:block + 内部 mtable 会很宽；这里让它最多铺满卡片，超出部分由卡片自己滚。
      '[data-moling="1"] .ml-math-body .katex-display{max-width:100%;overflow-x:auto;overflow-y:hidden;margin:0}',
      '[data-moling="1"] .ml-math-body .katex{font-size:1em}',
      // Git 状态条「高亮滑动」：工作中有回执时一条亮带从左扫到右（纯 CSS，不占布局）
      '@keyframes ml-git-sweep{0%{background-position:-120% 0}100%{background-position:220% 0}}',
      '[data-moling="1"] .ml-git-status.is-busy{background-image:linear-gradient(100deg,transparent 20%,rgba(217,154,43,0.55) 50%,transparent 80%);background-size:220% 100%;background-repeat:no-repeat;animation:ml-git-sweep 1.4s linear infinite}'
    ].join('')

    var EDITOR_CSS = [
      '.ml-hl-line{padding-left:' + GUTTER + 'px;text-indent:-48px}',
      '.ml-hl-bold{font-weight:600}',
      // 章节分割线（回退编辑器）：与内核的 .cm-section-rule 同一套观感 ——
      // 用户 2026-11-16「在不同章节之间，键入横线进行分割，以区分」。
      '.ml-hl-rule{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.30));' +
        'padding-top:3px;margin-top:5px}',
      // 章节底色带（回退编辑器）：与内核 .cm-sec-band-* 同四档、同透明度。
      '.ml-hl-band-0{background-color:rgba(120,170,255,.05)}',
      '.ml-hl-band-1{background-color:rgba(160,200,140,.05)}',
      '.ml-hl-band-2{background-color:rgba(217,154,43,.04)}',
      '.ml-hl-band-3{background-color:rgba(190,150,230,.045)}',
      '.ml-hl-num{display:inline-block;width:48px;box-sizing:border-box;padding-right:8px;' +
        'text-align:right;text-indent:0;color:var(--dsw-alias-label-secondary,#9aa0a6);user-select:none}',
      '.ml-editor textarea::selection{background:rgba(120,170,255,.35)}'
    ].join('')

    /* ------------------------------------------------------------------ *
     * 启动页（参照墨灵 TeX 桌面版欢迎页）：
     *   大标题 + 副标题 / 「启动」动作行（右对齐快捷键）/ 「最近」行
     *   （类型标签 + 名称 + 右对齐路径）/ 模板式卡片 / 右栏提示
     * ------------------------------------------------------------------ */

    /* 墨灵 logo（与桌面版 src/assets/logo.svg 同一图形）：浏览器侧是经典脚本，
       不能 import 图片，所以这里用内联 SVG 元素重画一份（深浅主题通用：logo 自带深底）。 */
    function BrandMark() {
      return h('svg', {
        className: 'ml-brand-mark',
        viewBox: '0 0 512 512',
        xmlns: 'http://www.w3.org/2000/svg',
        'aria-hidden': 'true',
        focusable: 'false'
      },
        h('defs', null,
          h('linearGradient', { id: 'ml-brand-grad', x1: '0', y1: '0', x2: '1', y2: '1' },
            h('stop', { offset: '0%', stopColor: '#38bdf8' }),
            h('stop', { offset: '100%', stopColor: '#818cf8' }))),
        h('rect', { width: 512, height: 512, rx: 112, fill: '#0f172a' }),
        h('rect', { x: 36, y: 36, width: 440, height: 440, rx: 88, fill: 'none', stroke: 'url(#ml-brand-grad)', strokeWidth: 10, opacity: 0.85 }),
        h('path', { d: 'M120 360 V152 L256 292 L392 152 V360', fill: 'none', stroke: '#f1f5f9', strokeWidth: 42, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('rect', { x: 120, y: 388, width: 272, height: 22, rx: 11, fill: 'url(#ml-brand-grad)' })
      )
    }

    var WELCOME_CSS = [
      '.ml-wrap{display:flex;flex-wrap:wrap;gap:22px 30px;align-items:flex-start}',
      '.ml-main{flex:1 1 340px;min-width:0}',
      '.ml-side{flex:0 1 240px;min-width:0}',
      // 标题区：logo（内联 SVG）+ 大标题 / 副标题
      '.ml-brand{display:flex;align-items:center;gap:12px;margin:2px 0 26px}',
      '.ml-brand-mark{flex:none;width:44px;height:44px;border-radius:11px;display:block}',
      '.ml-brand-text{min-width:0}',
      '.ml-brand-text .ml-h1{margin:0 0 4px}',
      '.ml-brand-text .ml-sub{margin-bottom:0}',
      '.ml-h1{font-size:25px;font-weight:600;letter-spacing:-.2px;margin:2px 0 4px}',
      '.ml-sub{font-size:12.5px;color:var(--dsw-alias-label-secondary);margin-bottom:26px}',
      '.ml-sec{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.6px;margin:20px 0 6px}',
      // 「最近」里的分组小标题：工作区 / 文件各一组
      '.ml-subsec{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.4px;margin:8px 0 1px;padding-left:9px;opacity:.9}',
      '.ml-row{display:flex;align-items:center;gap:10px;padding:7px 9px;border-radius:8px;cursor:pointer;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.ml-row:hover{background:var(--dsw-alias-bg-layer-1)}',
      '.ml-glyph{flex:none;width:18px;text-align:center;opacity:.75;font-size:13px}',
      '.ml-label{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ml-kbd{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.ml-badge{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);width:40px}',
      '.ml-path{flex:none;max-width:46%;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ml-card{display:flex;align-items:center;gap:10px;margin-top:10px;padding:11px 13px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;cursor:pointer}',
      '.ml-card:hover{background:var(--dsw-alias-bg-layer-1)}',
      '.ml-card-title{font-size:13px;font-weight:500}',
      '.ml-card-desc{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:2px}',
      '.ml-tip{display:flex;gap:9px;padding:6px 2px}',
      '.ml-tip-glyph{flex:none;width:16px;text-align:center;opacity:.75}',
      '.ml-tip-title{font-size:12.5px;font-weight:500;margin-bottom:2px}',
      '.ml-tip-desc{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.ml-empty{font-size:12px;color:var(--dsw-alias-label-secondary);padding:6px 9px;line-height:18px}'
    ].join('')

    /* 模板库弹窗的样式（挂在 Body 层，与启动页不同挂载点 → 单独一份，别塞进 WELCOME_CSS）。 */
    var TEMPLATE_CSS = [
      // 弹窗外壳：居中卡片
      '.ml-modal-mask{position:absolute;inset:0;z-index:40;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.38)}',
      // 固定高度（不随模板数量/步骤变），列表内容在内部滚动 —— 用户要求「窗口固定住」
      '.ml-modal{width:min(760px,94%);height:min(620px,88%);display:flex;flex-direction:column;background:var(--dsw-alias-bg-overlay,#2a2a2a);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;box-shadow:0 18px 48px rgba(0,0,0,.5);overflow:hidden;color:var(--dsw-alias-label-primary)}',
      '.ml-modal-head{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}',
      '.ml-modal-title{flex:1;font-size:13px;font-weight:600}',
      '.ml-modal-x{border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px;width:22px;height:22px;line-height:18px;font-size:15px;cursor:pointer;outline:none}',
      '.ml-modal-x:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l1)}',
      '.ml-modal-body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:10px 12px}',
      // 第二步内容短，恢复整体滚动、内容从顶部排（别在 620px 高的壳里垂直居中，看着空）
      '.ml-modal-body-target{overflow:auto;display:block}',
      '.ml-modal-foot{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--dsw-alias-border-l1);flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.ml-modal-btn{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:3px 10px;font-size:11.5px;line-height:16px;cursor:pointer;outline:none;box-sizing:border-box}',
      '.ml-modal-btn:hover{border-color:var(--dsw-alias-border-l2)}',
      '.ml-modal-btn-on{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
      '.ml-modal-btn:disabled{opacity:.45;cursor:default}',
      // 左导航 + 右内容
      '.ml-tpl-layout{display:flex;gap:12px;align-items:stretch;flex:1;min-height:0}',
      '.ml-tpl-nav{flex:none;width:98px;display:flex;flex-direction:column;gap:2px;overflow:auto}',
      '.ml-tpl-navitem{display:flex;align-items:center;gap:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:7px;padding:5px 8px;font-size:11.5px;text-align:left;cursor:pointer;outline:none;white-space:nowrap;overflow:hidden}',
      '.ml-tpl-navitem:hover{color:var(--dsw-alias-label-primary)}',
      '.ml-tpl-nav-on{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-brand-primary)}',
      '.ml-tpl-main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column}',
      // 搜索框 + 分类胶囊 + 卡片网格
      '.ml-tpl-bar{display:flex;gap:6px;align-items:center;margin:0 0 7px;flex:none}',
      '.ml-tpl-search{flex:1;min-width:0;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:4px 8px;font-size:12px;outline:none;box-sizing:border-box}',
      '.ml-tpl-search:focus{border-color:var(--dsw-alias-brand-primary)}',
      '.ml-tpl-count{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      // grid-auto-rows:max-content 必须写：默认 auto 行在「网格自身有高度约束」时会把行压到
      // 均分容器高（63px），卡片里的 flex 子项跟着被压 → 模板名只剩 8px 被裁掉半截。
      '.ml-tpl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(148px,1fr));grid-auto-rows:max-content;gap:8px;flex:1;min-height:0;overflow:auto;align-content:start;padding-right:2px}',
      '.ml-tpl-card>*{flex:none}',
      '.ml-tpl-footcard{flex:none;margin-top:10px}',
      '.ml-tpl-card{display:flex;flex-direction:column;gap:3px;padding:9px 10px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;cursor:pointer;position:relative;overflow:hidden;min-width:0;background:var(--dsw-alias-bg-layer-1)}',
      '.ml-tpl-card:hover{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2)}',
      '.ml-tpl-card[data-busy="1"]{opacity:.55;cursor:progress}',
      '.ml-tpl-card[data-on="1"]{border-color:var(--dsw-alias-brand-primary)}',
      '.ml-tpl-accent{position:absolute;left:0;top:0;bottom:0;width:3px;background:currentColor;opacity:.85}',
      '.ml-tpl-name{font-size:12.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-left:5px;line-height:18px;flex:none}',
      '.ml-tpl-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);padding-left:5px}',
      '.ml-tpl-desc{font-size:10.5px;line-height:14px;color:var(--dsw-alias-label-secondary);padding-left:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.ml-empty{font-size:12px;color:var(--dsw-alias-label-secondary);padding:6px 9px;line-height:18px}',
      // 第二步「新建文件」：模板摘要 + 存放位置
      '.ml-tpl-pick{display:flex;gap:12px;align-items:flex-start}',
      '.ml-tpl-preview{flex:none;width:120px;height:150px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);position:relative;overflow:hidden}',
      '.ml-tpl-preview-bar{position:absolute;left:12px;right:12px;top:16px;height:6px;border-radius:3px;background:currentColor;opacity:.85}',
      '.ml-tpl-preview-line{position:absolute;left:12px;right:12px;height:3px;border-radius:2px;background:var(--dsw-alias-border-l1)}',
      '.ml-tpl-fields{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px}',
      '.ml-tpl-field{display:flex;flex-direction:column;gap:4px}',
      '.ml-tpl-field-label{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.ml-tpl-pathrow{display:flex;gap:6px;align-items:center}',
      '.ml-tpl-path{flex:1;min-width:0;font-size:11.5px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:4px 8px;background:var(--dsw-alias-bg-layer-1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ml-tpl-path-empty{color:var(--dsw-alias-label-secondary);font-family:inherit}',
      '.ml-tpl-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}'
    ].join('')

    /* ------------------------------------------------------------------ *
     * 模板库弹窗（二级窗口）：启动页只留入口，模板清单在这里挑。
     *   第一步 'list'：左分类导航 + 搜索 + 卡片网格
     *   第二步 'target'：新建文件 —— 显示模板摘要 + 选存放目录 + 创建
     * ------------------------------------------------------------------ */

    function TemplateDialog(props) {
      var store = props.store

      // Esc 关闭：第二步先退回列表，第一步才真关。
      // hook 必须写在所有提前 return 之前（AGENTS.md 坑 12），所以先挂 effect 再判开合。
      React.useEffect(function () {
        if (!state.templatesOpen) return undefined
        var onKey = function (event) {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (state.templateStep === 'target') patch({ templateStep: 'list', templatePick: null })
          else closeTemplates()
        }
        document.addEventListener('keydown', onKey, true)
        return function () { document.removeEventListener('keydown', onKey, true) }
      }, [store.templatesOpen])

      if (!store.templatesOpen) return null

      var templates = store.templates || []
      var categories = store.templateCategories || []
      var query = String(store.templateQuery || '')
      var activeCat = store.templateCategory || ''
      var shown = filterTemplates(templates, query, activeCat)
      var navItems = [{ key: '', label: '全部模板', count: templates.length }].concat(categories.map(function (name) {
        return {
          key: name,
          label: name,
          count: templates.filter(function (item) { return item.category === name }).length
        }
      }))
      var busy = Boolean(store.templateBusy)
      var step = store.templateStep === 'target' && store.templatePick ? 'target' : 'list'
      var pick = store.templatePick

      var head = h('div', { className: 'ml-modal-head' },
        h('span', { className: 'ml-modal-title' }, step === 'target' ? '新建文件' : '模板库'),
        h('button', { className: 'ml-modal-x', title: '关闭（Esc）', onClick: closeTemplates }, '×')
      )

      var body = null
      var foot = null

      if (step === 'target') {
        var target = String(store.templateTarget || '')
        body = h('div', { className: 'ml-tpl-pick' },
          h('div', { className: 'ml-tpl-preview', style: { color: (pick && pick.accent) || C.accent } },
            h('div', { className: 'ml-tpl-preview-bar' }),
            [44, 62, 80, 98, 116, 134].map(function (top, index) {
              return h('div', {
                key: 'l' + index,
                className: 'ml-tpl-preview-line',
                style: { top: top, right: index % 3 === 2 ? 46 : 12 }
              })
            })
          ),
          h('div', { className: 'ml-tpl-fields' },
            h('div', { className: 'ml-tpl-field' },
              h('div', { className: 'ml-tpl-field-label' }, '模板'),
              h('div', { style: { fontSize: 13, fontWeight: 500 } }, (pick && pick.name) || '空白文档'),
              h('div', { className: 'ml-tpl-hint' }, pick && pick.blank
                ? 'ctexart 骨架：标题 · 作者 · 日期 · 一节正文'
                : [pick && pick.category, pick && pick.engine, pick && pick.files ? pick.files + ' 个文件' : '']
                  .filter(Boolean).join(' · '))),
            h('div', { className: 'ml-tpl-field' },
              h('div', { className: 'ml-tpl-field-label' }, '存放位置'),
              h('div', { className: 'ml-tpl-pathrow' },
                h('div', {
                  className: 'ml-tpl-path' + (target ? '' : ' ml-tpl-path-empty'),
                  title: target || ''
                }, target || '还没有选择文件夹'),
                h('button', {
                  className: 'ml-modal-btn',
                  disabled: busy,
                  onClick: function () { pickTemplateTarget() }
                }, '选择文件夹…'))),
            h('div', { className: 'ml-tpl-hint' }, pick && pick.blank
              ? '会在该目录里新建一个不重名的 untitled.tex。'
              : '主文件统一叫 main.tex。目录里已经有东西时，会落到该目录下的 <模板id> 子文件夹，绝不把模板文件散进你已有的项目。'))
        )
        foot = [
          h('span', { key: 'hint', style: { flex: 1 } }, '选一个文件夹，然后点「创建」'),
          h('button', {
            key: 'back',
            className: 'ml-modal-btn',
            disabled: busy,
            onClick: function () { patch({ templateStep: 'list', templatePick: null }) }
          }, '返回'),
          h('button', {
            key: 'ok',
            className: 'ml-modal-btn ml-modal-btn-on',
            disabled: busy || !target,
            onClick: function () { createFromTemplate() }
          }, busy ? '正在创建…' : '创建')
        ]
      } else {
        body = h('div', { className: 'ml-tpl-layout' },
          h('div', { className: 'ml-tpl-nav' }, navItems.map(function (item) {
            var on = item.key === activeCat
            return h('button', {
              key: 'nav-' + (item.key || 'all'),
              className: 'ml-tpl-navitem' + (on ? ' ml-tpl-nav-on' : ''),
              onClick: function () { patch({ templateCategory: item.key }) }
            },
              h('span', null, item.label),
              h('span', { style: { flex: 1 } }),
              h('span', { style: { opacity: 0.65 } }, item.count))
          })),
          h('div', { className: 'ml-tpl-main' },
            h('div', { className: 'ml-tpl-bar' },
              h('input', {
                className: 'ml-tpl-search',
                type: 'search',
                placeholder: '搜索模板名称或描述…',
                value: store.templateQuery || '',
                autoFocus: true,
                onChange: function (event) { patch({ templateQuery: event.target.value }) }
              }),
              h('span', { className: 'ml-tpl-count' }, shown.length + ' / ' + templates.length)),
            templates.length === 0
              ? h('div', { className: 'ml-empty' }, '没有读到内置模板（宿主 lib/templates 缺失）。')
              : (shown.length === 0
                ? h('div', { className: 'ml-empty' }, '没有匹配的模板。清掉搜索词或换一个分类看看。')
                : h('div', { className: 'ml-tpl-grid' }, shown.map(function (item) {
                  return h('div', {
                    key: item.id,
                    className: 'ml-tpl-card',
                    'data-busy': '0',
                    title: item.name + '（' + item.engine + '，' + item.files + ' 个文件 / ' + Math.max(1, Math.round(item.bytes / 1024)) + ' KB）\n' + item.description,
                    onClick: function () { pickTemplate(item) }
                  },
                    h('span', { className: 'ml-tpl-accent', style: { color: item.accent || C.accent } }),
                    h('div', { className: 'ml-tpl-name' }, item.name),
                    h('div', { className: 'ml-tpl-meta' }, item.category + ' · ' + item.engine),
                    h('div', { className: 'ml-tpl-desc' }, item.description))
                }))),
            h('div', { className: 'ml-card ml-tpl-footcard', onClick: function () { pickTemplate({ blank: true, name: '空白文档' }) } },
              h('span', { className: 'ml-glyph', style: { fontSize: 16 } }, '▤'),
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { className: 'ml-card-title' }, '新建中文文档'),
                h('div', { className: 'ml-card-desc' }, 'ctexart 骨架：标题 · 作者 · 日期 · 一节正文')),
              h('span', { className: 'ml-path' }, '→'))
          )
        )
        foot = [h('span', { key: 'hint', style: { flex: 1 } }, '点击模板后，选择模板存放的文件夹')]
      }

      return h('div', { style: { position: 'absolute', inset: 0 }, 'data-moling': '1' },
        h('style', null, TEMPLATE_CSS),
        h('div', {
          className: 'ml-modal-mask',
          onClick: function (event) { if (event.target === event.currentTarget) closeTemplates() }
        },
          h('div', { className: 'ml-modal' }, head, h('div', { className: 'ml-modal-body' + (step === 'target' ? ' ml-modal-body-target' : '') }, body), h('div', { className: 'ml-modal-foot' }, foot))
        )
      )
    }

    function Welcome(props) {
      var store = props.store

      // 启动页快捷键：Ctrl+N 新建 / Ctrl+K 打开文件夹 / Ctrl+O 文件树
      React.useEffect(function () {
        var onKey = function (event) {
          if (!(event.ctrlKey || event.metaKey) || event.altKey) return
          var key = String(event.key || '').toLowerCase()
          if (key === 'n') { event.preventDefault(); newDocument() }
          else if (key === 'k') { event.preventDefault(); openDirectory() }
          else if (key === 'o') { event.preventDefault(); openTreeOfRoot() }
        }
        document.addEventListener('keydown', onKey)
        return function () { document.removeEventListener('keydown', onKey) }
      }, [])

      var all = store.recents || []
      // 分类预览：工作区与文件各成一组（组内仍按时间倒序），互不混排。
      var recentDirs = all.filter(function (entry) { return entry.kind === 'dir' }).slice(0, 5)
      var recentFiles = all.filter(function (entry) { return entry.kind !== 'dir' }).slice(0, 5)
      function recentRows(list) {
        return list.map(function (entry) {
          var isDir = entry.kind === 'dir'
          return h('div', {
            key: entry.kind + ':' + (entry.root || '') + ':' + entry.value,
            className: 'ml-row',
            title: isDir ? entry.value : (entry.root ? entry.root + '\\' : '') + entry.value,
            onClick: function () { isDir ? openRootFolder(entry.value) : openRecentFile(entry) }
          },
            h('span', { className: 'ml-glyph' }, isDir ? '▦' : '▤'),
            h('span', { className: 'ml-label' }, entry.title || basename(entry.value)),
            h('span', { className: 'ml-path' }, isDir ? entry.value : (entry.root || ''))
          )
        })
      }
      var recentBlocks = []
      if (recentDirs.length) {
        recentBlocks.push(
          h('div', { className: 'ml-subsec', key: 'sub-dir' }, '工作区 · ' + recentDirs.length),
          h('div', { key: 'rows-dir' }, recentRows(recentDirs))
        )
      }
      if (recentFiles.length) {
        recentBlocks.push(
          h('div', { className: 'ml-subsec', key: 'sub-file' }, '文件 · ' + recentFiles.length),
          h('div', { key: 'rows-file' }, recentRows(recentFiles))
        )
      }

      /* 模板库入口：启动页**只放一张卡**，模板清单在二级弹窗里挑（列表不铺在启动页）。
         清单由宿主 templates 端点给（只元数据，1.1 MB 的素材不进城），
         弹窗里点一张卡 → 选存放位置 → use-template 端点把文件拷进去 → 进工作台打开 main.tex。 */
      var templateSection = [
        h('div', { className: 'ml-sec', key: 'tpl-sec' }, '模板'),
        h('div', { className: 'ml-card', key: 'tpl-entry', onClick: openTemplates },
          h('span', { className: 'ml-glyph', style: { fontSize: 16 } }, '▤'),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { className: 'ml-card-title' }, '浏览模板库'),
            h('div', { className: 'ml-card-desc' }, '中文论文 · 英文论文 · 简历 · 幻灯片 · 实验报告等内置模板')),
          h('span', { className: 'ml-path' }, '→'))
        // 「新建中文文档」卡片已从启动页移除（用户 2026-11-14 要求）：
        // 启动页「启动」区已有「新建文档 Ctrl+N」，模板区只留模板库一个入口；
        // 模板弹窗里那张空白 ctexart 骨架卡（.ml-tpl-footcard）仍在。
      ]

      // data-moling：面板根节点的标记（「发送选中内容」的 DOM 兜底靠它跳过面板自己的输入框）。
      return h('div', { style: Object.assign({}, S.welcome, { colorScheme: store.scheme }), 'data-moling': '1' },
        h('style', null, WELCOME_CSS),
        h('div', { className: 'ml-wrap' },
          h('div', { className: 'ml-main' },
            h('div', { className: 'ml-brand' },
              h(BrandMark, null),
              h('div', { className: 'ml-brand-text' },
                h('div', { className: 'ml-h1' }, '墨灵 LaTeX'),
                h('div', { className: 'ml-sub' }, '编辑 · 编译 · 预览 — 本地一体化 LaTeX 工作流'))),

            h('div', { className: 'ml-sec' }, '启动'),
            h('div', { className: 'ml-row', onClick: newDocument },
              h('span', { className: 'ml-glyph' }, '▤'),
              h('span', { className: 'ml-label' }, '新建文档'),
              h('span', { className: 'ml-kbd' }, 'Ctrl+N')),
            h('div', { className: 'ml-row', onClick: openDirectory },
              h('span', { className: 'ml-glyph' }, '▤'),
              h('span', { className: 'ml-label' }, '打开文件夹…'),
              h('span', { className: 'ml-kbd' }, 'Ctrl+K')),
            h('div', { className: 'ml-row', onClick: openTreeOfRoot },
              h('span', { className: 'ml-glyph' }, '▤'),
              h('span', { className: 'ml-label' }, '打开文件…'),
              h('span', { className: 'ml-kbd' }, 'Ctrl+O')),

            h('div', { className: 'ml-sec' }, '最近'),
            recentBlocks.length
              ? recentBlocks
              : h('div', { className: 'ml-empty' }, '还没有打开记录。点「打开文件夹…」选一个 LaTeX 项目目录，之后会出现在这里。'),

            templateSection
          ),

          // 右栏提示（窄时自动折到下方）
          h('div', { className: 'ml-side' },
            h('div', { className: 'ml-sec', style: { marginTop: 2 } }, '提示'),
            h('div', { className: 'ml-tip' },
              h('span', { className: 'ml-tip-glyph' }, '⌨'),
              h('div', null,
                h('div', { className: 'ml-tip-title' }, '快捷键'),
                h('div', { className: 'ml-tip-desc' }, 'F5 编译 · Ctrl+S 保存 · Ctrl+N 新建 · Ctrl+K 打开文件夹 · Ctrl+O 文件树'))),
            h('div', { className: 'ml-tip' },
              h('span', { className: 'ml-tip-glyph' }, '⚙'),
              h('div', null,
                h('div', { className: 'ml-tip-title' }, 'TeX 环境'),
                h('div', { className: 'ml-tip-desc' },
                  store.status && store.status.found
                    ? (String(store.status.version || 'TeX').split('(')[0].trim() + (store.status.binDir ? '\n' + store.status.binDir : ''))
                    : '未检测到 TeX 发行版；请在插件配置里指定 texlivePath'))),
            h('div', { className: 'ml-tip' },
              h('span', { className: 'ml-tip-glyph' }, '●'),
              h('div', null,
                h('div', { className: 'ml-tip-title' }, '数据通道'),
                h('div', { className: 'ml-tip-desc' },
                  store.online === 'ok' ? '正常（/moling/api）' : (store.online === 'error' ? '异常，检查插件是否已挂载' : '未连接'))))
          )
        ),

        store.error ? h('div', { style: Object.assign({}, S.error, { marginTop: 14 }) }, store.error) : null,
        store.busy ? h('div', { style: Object.assign({}, S.note, { marginTop: 10 }) }, store.busy === 'open' ? '正在打开…' : store.busy) : null
      )
    }

    /* ------------------------------------------------------------------ *
     * 编辑器
     *
     * 主路径 = CodeMirror 6（内核在 lib/vendor/cm6.js，宿主用 /moling/api/asset 发出来）。
     *   它只渲染视口内的行（虚拟化），1400 行的文件打字/滚动都不卡；
     *   光标由编辑器自己画，不存在「透明 textarea 叠高亮层」那种两层错位。
     * 回退 = 内核脚本加载失败时用老实现（透明 textarea + 高亮层），功能一样，大文件慢。
     * ------------------------------------------------------------------ */

    /** 内核资源版本：换了 cm6.js 就加一，避免浏览器命中旧缓存。 */
    var KERNEL_VERSION = '15'
    var kernelCache = { promise: null, failed: false }

    /** 内核资源地址（宿主 asset 端点发的文件；v 只用于打掉旧缓存）。 */
    function kernelAssetUrl() {
      return API + '/asset?name=cm6.js&v=' + KERNEL_VERSION
    }

    function loadEditorKernel() {
      if (kernelCache.promise) return kernelCache.promise
      kernelCache.promise = new Promise(function (resolve, reject) {
        if (typeof window !== 'undefined' && window.__molingCM) { resolve(window.__molingCM); return }
        var script = document.createElement('script')
        script.src = kernelAssetUrl()
        script.async = true
        script.onload = function () {
          if (window.__molingCM) resolve(window.__molingCM)
          else reject(new Error('编辑器内核加载后没有注册 __molingCM'))
        }
        script.onerror = function () { reject(new Error('编辑器内核加载失败（/moling/api/asset?name=cm6.js）')) }
        document.head.appendChild(script)
      })
      kernelCache.promise.catch(function () { kernelCache.failed = true })
      return kernelCache.promise
    }

    /** 日志里点错误行 → 交给当前编辑器跳转（CM 或回退 textarea 都注册到这里）。 */
    var editorBridge = { jumpTo: null, run: null, selection: null, cursorOffset: null }

    function useEditorKernel() {
      var pair = React.useState(function () {
        return typeof window !== 'undefined' && window.__molingCM ? 'ready' : 'loading'
      })
      var state = pair[0]
      var setState = pair[1]
      React.useEffect(function () {
        if (state !== 'loading') return undefined
        var alive = true
        loadEditorKernel().then(function () {
          if (alive) setState('ready')
        }).catch(function (failure) {
          try { console.error('[moling_latex] 编辑器内核不可用，回退到 textarea：', failure) } catch (error) { /* 忽略 */ }
          if (alive) setState('failed')
        })
        return function () { alive = false }
      }, [state])
      return state
    }

    /* ------------------------------------------------------------------ *
     * LaTeX 自动补全
     *
     * 纯函数：输入 { text, pos }，输出 { from, options } 或 null。
     * 内核（entry.js 的 completionExtension）把它挂进 CodeMirror 的 languageData，
     * basicSetup 里本来就装着 autocompletion，所以不需要再装一次扩展。
     *
     * 覆盖五种触发：
     *   ① `\begin{` / `\end{` → 环境名（`\begin` 顺手补 `\end{...}` 并把光标放中间）
     *   ② `\ref{` `\eqref{` … → 当前文档里的 `\label{...}`
     *   ③ `\cite{` … → 当前文档里的 `\bibitem{...}`（支持逗号分隔的多引用）
     *   ④ `\usepackage{` / `\documentclass{` → 常用宏包 / 文档类
     *   ⑤ `\` 开头 → 常用命令（带模板的项用 snippet，Tab 跳占位符）
     * ------------------------------------------------------------------ */

    /** 命令表：[标签, 说明, 插入模板（空 = 直接插入标签）]。 */
    var LATEX_COMMANDS = [
      ['\\documentclass', '文档类', '\\documentclass[${1:UTF8}]{${2:ctexart}}'],
      ['\\usepackage', '宏包', '\\usepackage{${1:amsmath}}'],
      ['\\title', '标题', '\\title{${1}}'],
      ['\\author', '作者', '\\author{${1}}'],
      ['\\date', '日期', '\\date{${1:\\today}}'],
      ['\\maketitle', '生成标题', ''],
      ['\\tableofcontents', '目录', ''],
      ['\\part', '章（部）', '\\part{${1}}'],
      ['\\chapter', '章', '\\chapter{${1}}'],
      ['\\section', '节', '\\section{${1}}'],
      ['\\subsection', '小节', '\\subsection{${1}}'],
      ['\\subsubsection', '小小节', '\\subsubsection{${1}}'],
      ['\\paragraph', '段标题', '\\paragraph{${1}}'],
      ['\\label', '标签', '\\label{${1}}'],
      ['\\ref', '引用标签', '\\ref{${1}}'],
      ['\\eqref', '引用公式', '\\eqref{${1}}'],
      ['\\pageref', '引用页码', '\\pageref{${1}}'],
      ['\\autoref', '智能引用', '\\autoref{${1}}'],
      ['\\cite', '文献引用', '\\cite{${1}}'],
      ['\\citep', '文献引用（括号）', '\\citep{${1}}'],
      ['\\citet', '文献引用（文本）', '\\citet{${1}}'],
      ['\\bibliography', '参考文献库', '\\bibliography{${1:refs}}'],
      ['\\bibliographystyle', '文献样式', '\\bibliographystyle{${1:plain}}'],
      ['\\textbf', '加粗', '\\textbf{${1}}'],
      ['\\textit', '斜体', '\\textit{${1}}'],
      ['\\texttt', '等宽', '\\texttt{${1}}'],
      ['\\underline', '下划线', '\\underline{${1}}'],
      ['\\emph', '强调', '\\emph{${1}}'],
      ['\\textcolor', '文字颜色', '\\textcolor{${1:red}}{${2}}'],
      ['\\footnote', '脚注', '\\footnote{${1}}'],
      ['\\url', '链接', '\\url{${1}}'],
      ['\\href', '带文字链接', '\\href{${1:url}}{${2:文字}}'],
      ['\\frac', '分式', '\\frac{${1:分子}}{${2:分母}}'],
      ['\\dfrac', '行间分式', '\\dfrac{${1:分子}}{${2:分母}}'],
      ['\\sqrt', '根号', '\\sqrt{${1}}'],
      ['\\sum', '求和', '\\sum_{${1}}^{${2}}'],
      ['\\prod', '连乘', '\\prod_{${1}}^{${2}}'],
      ['\\int', '积分', '\\int_{${1}}^{${2}}'],
      ['\\iint', '二重积分', ''],
      ['\\oint', '环路积分', ''],
      ['\\lim', '极限', '\\lim_{${1}}'],
      ['\\log', '对数', ''],
      ['\\ln', '自然对数', ''],
      ['\\exp', '指数', ''],
      ['\\sin', '正弦', ''],
      ['\\cos', '余弦', ''],
      ['\\tan', '正切', ''],
      ['\\left', '左定界符', '\\left(${1}\\right)'],
      ['\\right', '右定界符', ''],
      ['\\cdot', '点乘', ''],
      ['\\times', '叉乘', ''],
      ['\\div', '除号', ''],
      ['\\pm', '正负', ''],
      ['\\mp', '负正', ''],
      ['\\leq', '小于等于', ''],
      ['\\geq', '大于等于', ''],
      ['\\neq', '不等于', ''],
      ['\\approx', '约等于', ''],
      ['\\equiv', '恒等', ''],
      ['\\in', '属于', ''],
      ['\\notin', '不属于', ''],
      ['\\subset', '子集', ''],
      ['\\cup', '并集', ''],
      ['\\cap', '交集', ''],
      ['\\forall', '任意', ''],
      ['\\exists', '存在', ''],
      ['\\partial', '偏导', ''],
      ['\\nabla', '梯度算子', ''],
      ['\\infty', '无穷', ''],
      ['\\alpha', 'α', ''],
      ['\\beta', 'β', ''],
      ['\\gamma', 'γ', ''],
      ['\\delta', 'δ', ''],
      ['\\epsilon', 'ε', ''],
      ['\\lambda', 'λ', ''],
      ['\\mu', 'μ', ''],
      ['\\pi', 'π', ''],
      ['\\sigma', 'σ', ''],
      ['\\theta', 'θ', ''],
      ['\\omega', 'ω', ''],
      ['\\Delta', 'Δ', ''],
      ['\\Omega', 'Ω', ''],
      ['\\Sigma', 'Σ', ''],
      ['\\Theta', 'Θ', ''],
      ['\\item', '列表项', '\\item ${1}'],
      ['\\caption', '图表标题', '\\caption{${1}}'],
      ['\\centering', '居中', ''],
      ['\\includegraphics', '插图', '\\includegraphics[width=${1:0.8}\\linewidth]{${2:figure.pdf}}'],
      ['\\toprule', '表格顶线', ''],
      ['\\midrule', '表格中线', ''],
      ['\\bottomrule', '表格底线', ''],
      ['\\hline', '横线', ''],
      ['\\newpage', '新页', ''],
      ['\\clearpage', '清空浮动体换页', ''],
      ['\\vspace', '竖向间距', '\\vspace{${1:1em}}'],
      ['\\hspace', '横向间距', '\\hspace{${1:1em}}'],
      ['\\smallskip', '小间距', ''],
      ['\\medskip', '中间距', ''],
      ['\\bigskip', '大间距', ''],
      ['\\noindent', '不缩进', ''],
      ['\\par', '分段', ''],
      ['\\quad', '一个全角空格', ''],
      ['\\qquad', '两个全角空格', ''],
      ['\\today', '今天日期', ''],
      ['\\LaTeX', 'LaTeX 标志', ''],
      ['\\TeX', 'TeX 标志', ''],
      ['\\verb', '行内原样', '\\verb|${1}|']
    ]

    /** 环境名表：[名字, 说明]。 */
    var LATEX_ENVIRONMENTS = [
      ['document', '文档体'],
      ['abstract', '摘要'],
      ['itemize', '无序列表'],
      ['enumerate', '有序列表'],
      ['description', '描述列表'],
      ['figure', '图'],
      ['figure*', '图（跨栏）'],
      ['table', '表'],
      ['table*', '表（跨栏）'],
      ['tabular', '表格'],
      ['tabularx', '自适应宽表格'],
      ['longtable', '跨页表格'],
      ['equation', '行间公式'],
      ['equation*', '行间公式（无编号）'],
      ['align', '多行对齐公式'],
      ['align*', '多行对齐公式（无编号）'],
      ['gather', '多行居中公式'],
      ['gather*', '多行居中公式（无编号）'],
      ['multline', '多行折行公式'],
      ['cases', '分段函数'],
      ['matrix', '矩阵'],
      ['pmatrix', '圆括号矩阵'],
      ['bmatrix', '方括号矩阵'],
      ['vmatrix', '行列式'],
      ['theorem', '定理'],
      ['lemma', '引理'],
      ['definition', '定义'],
      ['corollary', '推论'],
      ['proof', '证明'],
      ['remark', '注'],
      ['example', '例'],
      ['center', '居中'],
      ['flushleft', '左对齐'],
      ['flushright', '右对齐'],
      ['quote', '引用块'],
      ['quotation', '引用块（首行缩进）'],
      ['verse', '诗句'],
      ['minipage', '分栏盒'],
      ['verbatim', '原样输出'],
      ['lstlisting', '代码块'],
      ['tikzpicture', 'TikZ 图'],
      ['algorithm', '算法'],
      ['algorithmic', '算法步骤'],
      ['columns', 'Beamer 分栏'],
      ['column', 'Beamer 单栏'],
      ['frame', 'Beamer 幻灯片'],
      ['block', 'Beamer 区块'],
      ['thebibliography', '参考文献'],
      ['appendix', '附录'],
      ['subfigure', '子图'],
      ['multicols', '多栏排版']
    ]

    /** 宏包 / 文档类候选。 */
    var LATEX_PACKAGES = [
      'ctex', 'xeCJK', 'fontspec', 'unicode-math', 'amsmath', 'amssymb', 'amsthm', 'mathtools', 'bm',
      'graphicx', 'geometry', 'xcolor', 'hyperref', 'booktabs', 'multirow', 'makecell', 'array',
      'longtable', 'tabularx', 'enumitem', 'listings', 'caption', 'subcaption', 'float', 'algorithm',
      'algorithmic', 'algorithm2e', 'tikz', 'pgfplots', 'siunitx', 'natbib', 'biblatex', 'cleveref',
      'microtype', 'setspace', 'titlesec', 'fancyhdr', 'parskip', 'indentfirst', 'threeparttable',
      'rotating', 'pdflscape', 'textcomp', 'gensymb', 'placeins', 'afterpage', 'tocloft', 'multicol',
      'wrapfig', 'subfig', 'adjustbox', 'etoolbox', 'article', 'report', 'book', 'ctexart', 'ctexrep',
      'ctexbook', 'beamer', 'IEEEtran', 'cas-dc', 'cas-sc', 'cumcmthesis'
    ]

    /** 从全文里扫某个命令的花括号参数（去重、保序）。 */
    function scanCommandArgs(text, command) {
      var pattern = new RegExp('\\\\' + command + '\\s*(?:\\[[^\\]]*\\])?\\s*\\{([^{}]*)\\}', 'g')
      var seen = Object.create(null)
      var out = []
      var match = pattern.exec(text)
      while (match) {
        var value = String(match[1] || '').trim()
        if (value && !seen[value]) { seen[value] = true; out.push(value) }
        match = pattern.exec(text)
      }
      return out
    }

    function labelOptions(text) {
      return scanCommandArgs(text, 'label').map(function (name) {
        return { label: name, type: 'variable', detail: '标签' }
      })
    }

    /**
     * `\cite{}` 的候选：文档内 `\bibitem` + 项目里所有 `.bib` 的 key（宿主 bib 端点）。
     * 同一个 key 只留一条（`\bibitem` 在前，手写文献优先）；`.bib` 那条带上
     * title/author/year 当副标题，不然一堆 key 在弹窗里长得一模一样。
     */
    function bibOptions(text) {
      var out = []
      var seen = Object.create(null)
      scanCommandArgs(text, 'bibitem').forEach(function (name) {
        if (seen[name]) return
        seen[name] = true
        out.push({ label: name, type: 'constant', detail: '文献（\\bibitem）' })
      })
      var entries = Array.isArray(state.bibEntries) ? state.bibEntries : []
      entries.forEach(function (entry) {
        var key = entry && entry.key ? String(entry.key) : ''
        if (!key || seen[key]) return
        seen[key] = true
        var detail = []
        if (entry.author) detail.push(entry.author)
        if (entry.year) detail.push(entry.year)
        if (entry.title) detail.push(entry.title)
        out.push({
          label: key,
          type: 'constant',
          detail: detail.length ? detail.join(' · ') : (entry.type || '文献')
        })
      })
      return out
    }

    /** `\begin{fig` → 环境名；插入时顺手补 `\end{...}`（光标落在中间那行）。 */
    function environmentCompletions(text, pos, typed, isEnd) {
      var from = pos - typed.length
      var closed = text.charAt(pos) === '}'
      var options = LATEX_ENVIRONMENTS
        .filter(function (item) { return !typed || item[0].indexOf(typed) === 0 })
        .map(function (item) {
          var name = item[0]
          var option = { label: name, type: 'class', detail: item[1] }
          if (!isEnd) {
            // 已经打了 `}` 就一起吃掉，避免多出一个花括号
            option.snippet = (closed ? name + '}' : name + '}\n\t${0}\n\\end{' + name + '}')
            if (closed) option.apply = undefined
            option.from = from
            option.to = closed ? pos + 1 : pos
          }
          return option
        })
      if (!options.length) return null
      return { from: from, to: closed && !isEnd ? pos + 1 : pos, options: options }
    }

    /**
     * 补全主函数：纯数据进、纯数据出，方便自测。
     * @param {{text:string, pos:number}} input
     * @returns {null | {from:number, to?:number, options:Array}}
     */
    function completeLatex(input) {
      var text = String((input && input.text) || '')
      var pos = Math.max(0, Math.min(text.length, Number(input && input.pos) || 0))
      var lineStart = text.lastIndexOf('\n', pos - 1) + 1
      var before = text.slice(lineStart, pos)
      var match = null

      // ① 环境名
      match = /\\begin\s*\{([a-zA-Z*]*)$/.exec(before)
      if (match) return environmentCompletions(text, pos, match[1], false)
      match = /\\end\s*\{([a-zA-Z*]*)$/.exec(before)
      if (match) return environmentCompletions(text, pos, match[1], true)

      // ② 标签引用
      match = /\\(?:ref|eqref|pageref|autoref|cref|Cref|nameref)\s*\{([^{}]*)$/.exec(before)
      if (match) {
        var labels = labelOptions(text)
        if (!labels.length) return null
        return { from: pos - match[1].length, options: labels }
      }

      // ③ 文献引用（支持 a,b,c 这种逗号列表，只补最后一段）
      match = /\\(?:cite|citep|citet|citeauthor|citeyear|parencite|textcite|autocite)\*?\s*(?:\[[^\]]*\]\s*)*\{([^{}]*)$/.exec(before)
      if (match) {
        var keys = bibOptions(text)
        if (!keys.length) return null
        var tail = match[1].split(',').pop() || ''
        return { from: pos - tail.length, options: keys }
      }

      // ④ 宏包 / 文档类
      match = /\\(?:usepackage|documentclass)\s*(?:\[[^\]]*\]\s*)?\{([a-zA-Z0-9-]*)$/.exec(before)
      if (match) {
        var typed = match[1]
        var packages = LATEX_PACKAGES
          .filter(function (name) { return !typed || name.indexOf(typed) === 0 })
          .map(function (name) { return { label: name, type: 'namespace', detail: '宏包 / 文档类' } })
        return packages.length ? { from: pos - typed.length, options: packages } : null
      }

      // ⑤ 命令
      match = /\\[a-zA-Z]*$/.exec(before)
      if (match) {
        var prefix = match[0]
        var commands = LATEX_COMMANDS
          .filter(function (item) { return item[0].indexOf(prefix) === 0 })
          .map(function (item) {
            var option = { label: item[0], type: 'keyword', detail: item[1] }
            if (item[2]) option.snippet = item[2]
            return option
          })
        return commands.length ? { from: pos - prefix.length, options: commands } : null
      }

      return null
    }

    /** CodeMirror 6 编辑器。 */
    function CodeMirrorEditor(props) {
      var tab = props.tab
      var store = props.store
      var hostRef = React.useRef(null)
      var viewRef = React.useRef(null)
      var emittedRef = React.useRef(null)
      // { text, lines }：分词结果的缓存（按文本内容比对，命中就不重算）
      var segmentsRef = React.useRef({ text: null, lines: [] })
      // 本次挂载有没有把光标/视口放回上次的位置（每个文件只放一次，之后别跟用户抢）
      var cursorStateRef = React.useRef({ tabId: null, restored: false })
      // 内核回调（onChange / onViewport）里要用它记位置；回调在 create() 时就定死了，
      // 只能通过 ref 拿到下面才定义好的 onCursorIdle。
      var cursorSaveRef = React.useRef(null)
      // 还原位置时程序性 scrollTop 也会触发 scroll 事件 → 400ms 后把「第 1 行」当成新位置存回去，
      // 记忆被自己冲掉（症状：第一次记下了，第二次进来还是开头）。还原后这段时间内不许保存。
      var restoreGuardRef = React.useRef(0)
      // 公式预览的光标监听（清理时要用，列表里的一堆监听不动）
      var mathMoveRef = React.useRef(null)
      var kernel = typeof window !== 'undefined' ? window.__molingCM : null

      // 换 tab 就重建实例：状态干净，大文件创建也只要几十毫秒
      React.useEffect(function () {
        var host = hostRef.current
        if (!host || !kernel) return undefined
        var view = kernel.create(host, {
          doc: tab.text,
          wrap: store.wrap,
          autofocus: true,
          onChange: function (text) {
            emittedRef.current = text
            // 外部同步（setDoc）也会走到这里：撞上刚推下去的同一份文本 → 只更新、不标脏。
            // 比对要抹平换行：磁盘上是 CRLF、CodeMirror 内部永远是 LF，
            // 直接 === 会比不中 → 第一次同步就把 CRLF 文件标脏 → 之后每次外部改动
            // 都被 reloadTab 的「有未保存改动」拦下（症状就是"同步突然不工作了"）。
            var expected = suppressDirtyText[tab.id]
            if (typeof expected === 'string' && normalizeEol(text) === normalizeEol(expected)) {
              delete suppressDirtyText[tab.id]
              setTab(tab.id, { text: text })
              return
            }
            // 不是自己推下去的那份 → 是用户真敲的，标脏（残留的预期值一并作废）
            delete suppressDirtyText[tab.id]
            setTab(tab.id, { text: text, dirty: true })
            // 打字也顺手记一下位置（DOM 的 keyup 有时被编辑器吃掉）
            if (cursorSaveRef.current) cursorSaveRef.current()
          },
          onSave: function () { saveTab(tab.id) },
          onCompile: function () { compileActive() },
          // Ctrl+F / Ctrl+H：内核把 CM 自带的搜索面板抢下来交给我们（用户要的是
          // 墨灵桌面版那套两行浮层，不是 CM 的 .cm-panels）
          onSearch: function (mode) { openSearch(mode) },
          // Ctrl+Shift+F：全项目搜索（跨文件，只读）
          onProjectSearch: function () { openProjectSearch() },
          // F3 / Shift+F3 与 Esc：桌面版里 F3 是「下一个」，这里也接上
          onSearchStep: function (direction) { stepToSearchMatch(direction) },
          onSearchEscape: function () {
            if (!state.searchOpen) return false
            closeSearch()
            return true
          },
          onContextMenu: function (line, event) { if (props.onMenu) props.onMenu(line, event) },
          // 视口滚出新行 / 行位置挪了 → 把窗口期内的「标绿」补涂到新出现的行上
          onViewport: function () {
            repaintFlash()
            // 滚动也会走到这里（内核每次 viewportChanged 都回调）→ 记一次位置
            if (cursorSaveRef.current) cursorSaveRef.current()
          },
          // 面板自己的分词 → 内核用行内 style 上色（不依赖 CodeMirror 的高亮样式类，
          // 那些类在 DSH 页面里会被别的 CodeMirror 实例覆盖，线上表现就是"一个字都不上色"）
          getSegments: function (text) {
            var cache = segmentsRef.current
            if (cache.text !== text) {
              // 内核要的是「每行一个 segment 数组」，highlightDocument 返回的是
              // {segments, bold} 包装对象 —— 早先直接把包装对象递过去，内核按数组迭代
              // 时 lines[i].length 是 undefined 就被整行跳过，结果一条行内样式都没涂，
              // 线上表现就是「只有 stex 那层兜底色，\begin{} 的环境名 / \label 的键全是白字」。
              var doc = highlightDocument(text)
              var rows = []
              for (var i = 0; i < doc.length; i++) rows.push(doc[i].segments)
              cache = { text: text, lines: rows }
              segmentsRef.current = cache
            }
            return cache.lines
          },
          // LaTeX 自动补全：内核把 CodeMirror 的补全上下文交过来，这里只做纯文本推断
          onComplete: function (context) {
            try {
              return completeLatex({ text: context.state.doc.toString(), pos: context.pos })
            } catch (err) {
              return null
            }
          }
        })
        viewRef.current = view
        editorBridge.jumpTo = function (line) { kernel.gotoLine(view, line) }
        editorBridge.run = function (name) { kernel.runCommand(view, name) }
        editorBridge.selection = function () { return kernel.getSelection(view) }
      // 光标绝对字符偏移（公式预览用）：内核只给行号，这里直接读 CM 的 state。
      // 纯读取，不改任何既有接口。
      editorBridge.cursorOffset = function () {
        try { return view.state.selection.main.head } catch (error) { return -1 }
      }

      // 公式预览：光标一动就跟一下（独立监听，不掺进原有的光标记忆逻辑）。
      var mathTimer = 0
      var onMathMove = function () {
        if (mathTimer) return
        mathTimer = setTimeout(function () {
          mathTimer = 0
          try { refreshMathPreview() } catch (error) { /* 预览出错不许影响编辑 */ }
        }, 260)
      }
      try {
        view.dom.addEventListener('keyup', onMathMove, true)
        view.dom.addEventListener('mouseup', onMathMove, true)
      } catch (error) { /* 忽略 */ }
      mathMoveRef.current = onMathMove
        // 查找浮层要的三件事：选中并滚到某段、替换、给全部命中上色
        editorBridge.selectRange = function (from, to) { kernel.selectRange(view, from, to) }
        editorBridge.applyEdits = function (edits, cursor) { kernel.applyEdits(view, edits, cursor) }
        editorBridge.setSearchMarks = function (ranges, current) { kernel.setSearchMarks(view, ranges, current) }
        // Tab / Shift+Tab：内核没有缩进键位（customKeys 里没绑 Tab），在宿主上挂 capture
        // 监听自己处理 —— 只走 editorBridge.applyEdits，内核一行不用改、不用重编 cm6.js。
        var indentHost = view.dom || host
        var onIndentKey = function (event) {
          if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return
          // 补全弹窗开着时 Tab 是「确认补全」，别抢
          if (host.querySelector && host.querySelector('.cm-tooltip-autocomplete')) return
          var result = applyIndentKey(event.shiftKey)
          if (result === 'handled') { event.preventDefault(); event.stopPropagation() }
        }
        indentHost.addEventListener('keydown', onIndentKey, true)

        // 记住这个文件上次停在哪儿：滚动/选中的变化没有内核回调可用（不改内核），
        // 就在 DOM 上听 keyup / mouseup / focusout，停手 400ms 记一次；换标签/刷新再存一次。
        cursorStateRef.current = { tabId: tab.id, restored: false }
        var saveCursor = function () {
          if (Date.now() < restoreGuardRef.current) return   // 正在还原，别把过程位置当成用户位置
          var current = viewRef.current
          if (!current || !tab.rel) return
          rememberCursor(tab.root, tab.rel, captureCursor(current))
        }
        var cursorTimer = null
        var onCursorIdle = function () {
          if (cursorTimer) clearTimeout(cursorTimer)
          cursorTimer = setTimeout(function () { cursorTimer = null; saveCursor() }, 400)
        }
        cursorSaveRef.current = onCursorIdle
        var cursorHost = view.dom || host
        cursorHost.addEventListener('keyup', onCursorIdle, true)
        cursorHost.addEventListener('mouseup', onCursorIdle, true)
        cursorHost.addEventListener('focusout', onCursorIdle, true)
        // 滚轮浏览不产生 keyup/mouseup，只靠上面三个会「滚了但没记」→ 直接盯滚动条
        if (view.scrollDOM) view.scrollDOM.addEventListener('scroll', onCursorIdle, { passive: true })
        if (typeof window !== 'undefined') window.addEventListener('pagehide', saveCursor)

        // 切回来时文档已经在手上（标签常驻）→ 立刻坐回去；首开是空文档，交给下面的 [tab.text] 效果
        var first = recallCursor(tab.root, tab.rel)
        restoreGuardRef.current = Date.now() + 1200
        if (first && kernel.getDoc(view)) {
          applyCursor(view, first)
          cursorStateRef.current.restored = true
        }

        return function () {
          if (cursorTimer) { clearTimeout(cursorTimer); cursorTimer = null }
          restoreGuardRef.current = 0   // 卸载前这条必须落盘（切标签时的位置就是用户最后的位置）
          saveCursor()   // 换标签/关标签/切项目前先记下来
          cursorHost.removeEventListener('keyup', onCursorIdle, true)
          cursorHost.removeEventListener('mouseup', onCursorIdle, true)
          cursorHost.removeEventListener('focusout', onCursorIdle, true)
          if (view.scrollDOM) view.scrollDOM.removeEventListener('scroll', onCursorIdle)
          cursorSaveRef.current = null
          if (typeof window !== 'undefined') window.removeEventListener('pagehide', saveCursor)
          indentHost.removeEventListener('keydown', onIndentKey, true)
          editorBridge.jumpTo = null
          editorBridge.run = null
          editorBridge.selection = null
          editorBridge.selectRange = null
          editorBridge.applyEdits = null
          editorBridge.setSearchMarks = null
          try {
            if (mathMoveRef.current) {
              view.dom.removeEventListener('keyup', mathMoveRef.current, true)
              view.dom.removeEventListener('mouseup', mathMoveRef.current, true)
            }
          } catch (error) { /* 忽略 */ }
          mathMoveRef.current = null
          editorBridge.cursorOffset = null
          viewRef.current = null
          if (flashState.owner === view) clearFlash()   // 换标签了，别把绿底留给下一个
          kernel.destroy(view)
        }
      }, [tab.id, kernel])

      // 换行开关
      React.useEffect(function () {
        if (viewRef.current && kernel) kernel.setWrap(viewRef.current, store.wrap)
      }, [store.wrap])

      // 外部改文本（例如重新从磁盘读）：同步进去；自己刚打出来的内容不用回灌
      React.useEffect(function () {
        var view = viewRef.current
        if (!view || !kernel) return
        // 先把「这一趟要不要真的换文档」算清楚：内容本来就一样时 setDoc 会早退，
        // 那就**别登记预期文本**（登记了没人消费 → 残留 → 下次真同步被误判成自己的）
        if (tab.text !== emittedRef.current && kernel.getDoc(view) !== tab.text) {
          suppressDirtyText[tab.id] = tab.text   // 这次 onChange 不算用户输入（否则标签被自己标脏）
          // setDoc 是整篇替换 → 视口会跳。先记下停在哪一行，换完再挪回去。
          // 刚做过跳转（SyncTeX/日志点行）的 600ms 内不还原，免得跟跳转抢滚动位置。
          var keep = Date.now() < suppressRestoreUntil ? null : captureViewport(view)
          kernel.setDoc(view, tab.text)
          if (keep) {
            restoreViewport(view, keep)
            // 布局要等一帧才稳（高度/换行重排），下一帧再补一次，观感上就不会"滑走"
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(function () { restoreViewport(viewRef.current || view, keep) })
            }
          }
        }
        // 首开（标签刚创建时 text 是空串）：内容到位后把光标/浏览位置放回上次的地方，
        // 每个文件只放一次 —— 之后的外部同步绝不能再把用户的光标拽走。
        var cursorState = cursorStateRef.current
        if (!cursorState.restored && tab.text && kernel.getDoc(view) === tab.text) {
          var savedCursor = recallCursor(tab.root, tab.rel)
          if (savedCursor) {
            restoreGuardRef.current = Date.now() + 1200
            applyCursor(view, savedCursor)
          }
          cursorState.restored = true
        }
        // 大模型改进来的那几行：涂绿提示（停几秒自己隐去）。
        // CM 路径必须走内核 line 装饰 —— 内联 background 会被 CM 下一帧抹掉。
        var flash = takeFlash(tab.id)
        if (flash) startFlashLines(flash.tabId, flash.ranges, view, kernel)
      }, [tab.text])

      // 跳转/定位之后把目标行闪一下：不闪的话"到底跳没跳"肉眼很难判断
      React.useEffect(function () {
        var view = viewRef.current
        if (!view || !kernel || !store.flashLine) return
        startFlashLines('goto', [{ from: store.flashLine, to: store.flashLine }], view, kernel)
      }, [store.flashAt])

      return h('div', { ref: hostRef, className: 'ml-cm', style: { position: 'absolute', inset: 0, overflow: 'hidden' } })
    }

    /**
     * 回退编辑器：透明 textarea 叠在高亮层上。
     * 关键是两层内容宽度必须完全相等（textarea 用 scrollbar-gutter 永久预留滚动条槽，
     * 高亮层按探测到的滚动条宽度补 padding-right），否则换行点不同 → 光标与字形错位。
     */
    function LegacyEditor(props) {
      var tab = props.tab
      var store = props.store
      var textareaRef = React.useRef(null)
      var preRef = React.useRef(null)
      var gutterWidth = scrollbarWidthPx()
      var tabText = tab ? tab.text : ''

      var highlighted = React.useMemo(function () {
        if (!tabText) return []
        if (tabText.length > HL_MAX_CHARS) {
          return tabText.split('\n').map(function (row, i) {
            return h('div', { key: i, className: 'ml-hl-line', 'data-line': i + 1 },
              h('span', { key: 'ln', className: 'ml-hl-num' }, i + 1), row)
          })
        }
        // 缓存键只认 tab id：带上文本长度会让每次按键都换 key → 整篇重排
        return buildHighlight(tabText, tab ? tab.id : '')
      }, [tabText])

      var syncScroll = function () {
        var element = textareaRef.current
        var pre = preRef.current
        if (!element || !pre) return
        pre.scrollTop = element.scrollTop
        pre.scrollLeft = element.scrollLeft
      }

      React.useEffect(function () { syncScroll() })

      // 回退编辑器：外部同步进来的改动行涂绿（没有虚拟化，渲染完直接补涂/回涂）
      React.useEffect(function () {
        if (!tab) return
        var container = preRef.current
        if (!container) return            // 还没挂上，等下一次
        var flash = takeFlash(tab.id)
        if (flash) {
          startFlash(flash.tabId, flash.ranges, container, container, function (node) {
            return Number(node.getAttribute('data-line')) || 0
          })
        } else {
          repaintFlash()                  // 文本重排后行元素是新的，把窗口期内的绿底补回去
        }
      }, [tabText])

      // 跳转/定位：把目标行闪一下（回退编辑器没有虚拟化，直接按 data-line 找）
      React.useEffect(function () {
        var container = preRef.current
        if (!container || !store.flashLine) return
        startFlash('goto', [{ from: store.flashLine, to: store.flashLine }], container, container, function (node) {
          return Number(node.getAttribute('data-line')) || 0
        })
      }, [store.flashAt])

      React.useEffect(function () {
        if (!tab) return undefined
        editorBridge.jumpTo = function (line) {
          var element = textareaRef.current
          if (!element || !line) return
          var index = lineOffset(tab.text, line)
          element.focus()
          element.setSelectionRange(index, index)
          var pre = preRef.current
          var lineEl = pre ? pre.querySelector('[data-line="' + line + '"]') : null
          if (pre && lineEl) {
            pre.scrollTop = Math.max(0, lineEl.offsetTop - pre.clientHeight / 2)
            element.scrollTop = pre.scrollTop
          }
        }
        // 回退编辑器的右键「基础功能」：直接作用在 textarea 上
        editorBridge.run = function (name) {
          var element = textareaRef.current
          if (!element) return
          element.focus()
          if (name === 'selectAll') { element.select(); return }
          if (name === 'paste') {
            var clip = window.navigator && window.navigator.clipboard
            if (clip && typeof clip.readText === 'function') {
              clip.readText().then(function (text) {
                if (text) element.setRangeText(text, element.selectionStart, element.selectionEnd, 'end')
                if (tab) setTab(tab.id, { text: element.value, dirty: true })
              }).catch(function () { /* 没权限就算了 */ })
              return
            }
          }
          try { document.execCommand(name) } catch (error) { /* 忽略 */ }
          if (tab) setTab(tab.id, { text: element.value, dirty: true })
        }
        // 记住这个文件上次停在哪儿（回退编辑器只记行号与滚动）
        var legacyView = function () {
          var element = textareaRef.current
          if (!element) return null
          var value = element.value
          var start = element.selectionStart
          var line = value.slice(0, start).split('\n').length
          var lineHeight = 18
          return { line: line, col: 0, top: Math.max(1, line - Math.round((element.scrollTop || 0) / lineHeight)), delta: (element.scrollTop || 0) % lineHeight }
        }
        var legacyTimer = null
        var saveLegacyCursor = function () {
          var pos = legacyView()
          if (pos && tab.rel) rememberCursor(tab.root, tab.rel, pos)
        }
        var onLegacyIdle = function () {
          if (legacyTimer) clearTimeout(legacyTimer)
          legacyTimer = setTimeout(function () { legacyTimer = null; saveLegacyCursor() }, 400)
        }
        var legacyHost = textareaRef.current
        if (legacyHost) {
          legacyHost.addEventListener('keyup', onLegacyIdle, true)
          legacyHost.addEventListener('mouseup', onLegacyIdle, true)
          legacyHost.addEventListener('focusout', onLegacyIdle, true)
        }
        // 打开这个文件时把光标/滚动放回上次的位置（回退编辑器是普通 textarea，直接算行高）
        var legacySaved = recallCursor(tab.root, tab.rel)
        if (legacySaved) {
          var element0 = textareaRef.current
          if (element0) {
            var caret = lineOffset(tab.text, legacySaved.line)
            try { element0.setSelectionRange(caret, caret) } catch (error) { /* 文本还没到位就跳过 */ }
            element0.scrollTop = Math.max(0, (Math.max(1, Number(legacySaved.top) || 1) - 1) * 18 + (Number(legacySaved.delta) || 0))
            syncScroll()
          }
        }

        // 选区（含行号），供「发送选中内容到对话框」用
        editorBridge.selection = function () {
          var element = textareaRef.current
          if (!element) return { text: '', fromLine: 0, toLine: 0 }
          var value = element.value
          var start = element.selectionStart
          var end = element.selectionEnd
          return {
            text: value.slice(start, end),
            fromLine: value.slice(0, start).split('\n').length,
            toLine: value.slice(0, end).split('\n').length
          }
        }
        // 光标绝对字符偏移（公式预览用），回退编辑器直接读 textarea
        editorBridge.cursorOffset = function () {
          var element = textareaRef.current
          if (!element) return -1
          return Math.max(0, Number(element.selectionStart) || 0)
        }
        // 查找浮层的三个动作在回退编辑器上也要有：直接操作 textarea 的选区与 value
        editorBridge.selectRange = function (from, to) {
          var element = textareaRef.current
          if (!element) return
          var start = clamp(Number(from) || 0, 0, element.value.length)
          var end = clamp(Number(to) || 0, start, element.value.length)
          element.focus()
          element.setSelectionRange(start, end)
          // 把命中滚到可视区中间（按行号估一个行高，够用）
          var line = element.value.slice(0, start).split('\n').length
          var lineHeight = 18
          var target = (line - 1) * lineHeight - element.clientHeight / 2
          element.scrollTop = Math.max(0, target)
          syncScroll()
        }
        editorBridge.applyEdits = function (edits, cursor) {
          var element = textareaRef.current
          if (!element || !edits || !edits.length) return
          var text = element.value
          // 从后往前改，前面的坐标才不会被搅乱
          var sorted = edits.slice().sort(function (a, b) { return b.from - a.from })
          for (var i = 0; i < sorted.length; i++) {
            text = text.slice(0, sorted[i].from) + sorted[i].insert + text.slice(sorted[i].to)
          }
          if (tab) setTab(tab.id, { text: text, dirty: true })
          element.value = text
          var at = clamp(Number(cursor) || 0, 0, text.length)
          element.setSelectionRange(at, at)
        }
        // 回退编辑器没有 decoration 层 → 命中着色只能不做（选区本身看得见）
        editorBridge.setSearchMarks = function () { }
        return function () {
          if (legacyTimer) { clearTimeout(legacyTimer); legacyTimer = null }
          saveLegacyCursor()   // 换标签/关标签前先记下来
          if (legacyHost) {
            legacyHost.removeEventListener('keyup', onLegacyIdle, true)
            legacyHost.removeEventListener('mouseup', onLegacyIdle, true)
            legacyHost.removeEventListener('focusout', onLegacyIdle, true)
          }
          editorBridge.jumpTo = null
          editorBridge.run = null
          editorBridge.selection = null
          editorBridge.selectRange = null
          editorBridge.applyEdits = null
          editorBridge.setSearchMarks = null
          editorBridge.cursorOffset = null
        }
      }, [tab && tab.id, tabText])

      var onEditorChange = function (event) {
        if (!tab) return
        setTab(tab.id, { text: event.target.value, dirty: true })
      }

      var onKeyDown = function (event) {
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === 'f' || event.key === 'F')) {
          // 全项目搜索：必须排在 Ctrl+F 之前判断（Shift 按下时 key 是 'F'，会先撞上下面那条）
          event.preventDefault()
          openProjectSearch()
        } else if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
          event.preventDefault()
          if (tab) saveTab(tab.id)
        } else if ((event.ctrlKey || event.metaKey) && (event.key === 'f' || event.key === 'F')) {
          // 与内核侧一致：Ctrl+F 开查找、Ctrl+H 开替换
          event.preventDefault()
          openSearch('find')
        } else if ((event.ctrlKey || event.metaKey) && (event.key === 'h' || event.key === 'H')) {
          event.preventDefault()
          openSearch('replace')
        } else if ((event.ctrlKey || event.metaKey) && (event.key === 'e' || event.key === 'E')) {
          // markdown 编辑 ⇄ 预览（只对 .md 标签生效，tex 里 Ctrl+E 不抢）
          if (tab && isMarkdownTab(tab)) {
            event.preventDefault()
            toggleMarkdownPreview(tab.id)
          }
        } else if (event.key === 'F5') {
          event.preventDefault()
          compileActive()
        } else if (event.key === 'Tab') {
          event.preventDefault()
          if (!tab) return
          var element = event.target
          var start = element.selectionStart
          var end = element.selectionEnd
          // 选中了整行（跨行或有内容）→ 整块加减一格；光标/插入点 → 照旧插两个空格
          if (start !== end && tab.text.slice(start, end).indexOf('\n') >= 0) {
            var tabEdits = buildTabIndentEdits(tab.text, tab.text.slice(0, start).split('\n').length,
              tab.text.slice(0, end).split('\n').length, event.shiftKey)
            if (editorBridge.applyEdits) editorBridge.applyEdits(tabEdits)
            return
          }
          setTab(tab.id, { text: tab.text.slice(0, start) + '  ' + tab.text.slice(end), dirty: true })
          requestAnimationFrame(function () { element.setSelectionRange(start + 2, start + 2) })
        }
      }

      /** 右键：回退编辑器也要能弹「定位到 PDF」菜单（光标所在行）。 */
      var onContextMenu = function (event) {
        if (!tab || !props.onMenu) return
        event.preventDefault()
        var element = event.currentTarget
        var upto = tab.text.slice(0, element.selectionStart)
        props.onMenu(upto.split('\n').length, event)
      }

      // 注意：外层 .ml-editor 已经是 position:relative 的定位容器，
      // 这里必须绝对铺满，不能再套一层 flex:1（父级不是 flex 容器 → 高度塌成 0 → 整个编辑区空白）
      return h('div', { style: { position: 'absolute', inset: 0 }, className: 'ml-legacy' },
        h('style', null, EDITOR_CSS),
        // 高亮层（含行号）：右侧多留一个滚动条宽度，保证与 textarea 内容宽度一致
        h('div', {
          style: Object.assign({}, S.hlWrap, {
            paddingRight: 8 + gutterWidth,
            whiteSpace: store.wrap ? 'pre-wrap' : 'pre',
            wordBreak: store.wrap ? 'break-word' : 'normal',
            overflowWrap: store.wrap ? 'break-word' : 'normal'
          }),
          ref: preRef,
          'aria-hidden': 'true'
        }, highlighted),
        h('textarea', {
          ref: textareaRef,
          style: Object.assign({}, S.textareaOverlay, {
            whiteSpace: store.wrap ? 'pre-wrap' : 'pre',
            wordBreak: store.wrap ? 'break-word' : 'normal',
            overflowWrap: store.wrap ? 'break-word' : 'normal'
          }),
          value: tab ? tab.text : '',
          spellCheck: false,
          wrap: store.wrap ? 'soft' : 'off',
          onChange: onEditorChange,
          onScroll: syncScroll,
          onKeyDown: onKeyDown,
          onContextMenu: onContextMenu
        }))
    }

    /**
     * 「查找 / 替换」浮层（照搬墨灵桌面版 Editor.vue 的 .search-panel）。
     * 两行：第一行 查找 + 计数 + Aa / .* / ↑ / ↓ / ✕；第二行 替换为 + 替换 / 全部。
     * 快捷键：Enter 下一个、Shift+Enter 上一个、Esc 关闭（都在输入框上拦）。
     */
    function SearchPanel(props) {
      var store = props.store
      var inputRef = React.useRef(null)
      var replaceRef = React.useRef(null)
      React.useEffect(function () { searchInputEl = inputRef.current || null })
      React.useEffect(function () { searchReplaceEl = replaceRef.current || null })
      React.useEffect(function () {
        return function () {
          if (searchInputEl === inputRef.current) searchInputEl = null
          if (searchReplaceEl === replaceRef.current) searchReplaceEl = null
        }
      }, [])

      var matches = searchMatches().matches
      var total = matches.length
      var current = total ? clamp(store.searchIndex, 1, total) : 0
      var countText = total ? (current + ' / ' + total) : '0 / 0'

      var onQueryKey = function (event) {
        if (event.key === 'Enter') {
          event.preventDefault()
          if (event.shiftKey) stepToSearchMatch(-1)
          else stepToSearchMatch(1)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          closeSearch()
        }
      }
      var onReplaceKey = function (event) {
        if (event.key === 'Enter') {
          event.preventDefault()
          if (event.shiftKey) replaceAllMatches()
          else replaceCurrentMatch()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          closeSearch()
        }
      }
      var onQueryChange = function (event) {
        patch({ searchQuery: event.target.value, searchIndex: 0 })
        refreshSearch()
      }
      var toggleCase = function () { patch({ searchCase: !state.searchCase, searchIndex: 0 }); refreshSearch() }
      var toggleRegex = function () { patch({ searchRegex: !state.searchRegex, searchIndex: 0 }); refreshSearch() }
      var arrow = function (up) {
        return h('polyline', {
          points: up ? '3,8 6,5 9,8' : '3,5 6,8 9,5',
          stroke: 'currentColor', strokeWidth: 1.3,
          strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none'
        })
      }

      return h('div', { style: S.searchPanel, className: 'ml-search' },
        h('div', { style: S.searchRow },
          h('input', {
            ref: inputRef,
            style: S.searchInput,
            className: 'ml-search-input',
            placeholder: '查找',
            value: store.searchQuery,
            spellCheck: false,
            autoFocus: true,
            onChange: onQueryChange,
            onKeyDown: onQueryKey
          }),
          h('span', { style: S.searchCount, className: 'ml-search-count' }, countText),
          // 替换开关（用户 2026-12-06「没看见替换」）：面板里直接给一颗按钮，
          // 不用记 Ctrl+H 也能把第二行叫出来
          h('button', {
            // flex:none + nowrap：窄窗里「替换」两个字不许竖着折（用户 2026-12-07）
            style: Object.assign({}, toggleBtnStyle(store.searchReplaceOpen, false), { flex: 'none', whiteSpace: 'nowrap' }),
            className: 'ml-search-replace-toggle',
            title: store.searchReplaceOpen ? '收起替换行' : '展开替换行（替换 / 全部替换，Ctrl+H）',
            onClick: function () { patch({ searchReplaceOpen: !store.searchReplaceOpen, searchNotice: '' }) }
          }, '替换'),
          h('button', {
            style: toggleBtnStyle(store.searchCase),
            title: '区分大小写',
            onClick: toggleCase
          }, 'Aa'),
          h('button', {
            style: toggleBtnStyle(store.searchRegex),
            title: '正则表达式',
            onClick: toggleRegex
          }, '.*'),
          h('button', {
            style: store.searchIndex > 1 ? S.searchBtn : S.searchBtnOff,
            title: '上一个（Shift+Enter）',
            disabled: total === 0,
            onClick: function () { stepToSearchMatch(-1) }
          }, h('svg', { width: 12, height: 12, viewBox: '0 0 12 12' }, arrow(true))),
          h('button', {
            style: store.searchIndex > 0 ? S.searchBtn : S.searchBtnOff,
            title: '下一个（Enter）',
            disabled: total === 0,
            onClick: function () { stepToSearchMatch(1) }
          }, h('svg', { width: 12, height: 12, viewBox: '0 0 12 12' }, arrow(false))),
          h('button', {
            style: Object.assign({}, S.searchBtn, { marginLeft: 2 }),
            title: '关闭（Esc）',
            onClick: closeSearch
          }, '×')),
        store.searchReplaceOpen
          ? h('div', { style: S.searchRow },
              h('input', {
                ref: replaceRef,
                style: S.searchInput,
                className: 'ml-search-replace',
                placeholder: '替换为',
                value: store.searchReplace,
                spellCheck: false,
                onChange: function (event) { patch({ searchReplace: event.target.value }) },
                onKeyDown: onReplaceKey
              }),
              h('div', { style: S.searchActions },
                h('button', {
                  style: S.searchAction,
                  title: '替换当前（Enter）',
                  onClick: replaceCurrentMatch
                }, '替换'),
                h('button', {
                  style: S.searchAction,
                  title: '全部替换（Shift+Enter）',
                  onClick: replaceAllMatches
                }, '全部')),
              store.searchRegex
                ? h('span', { style: Object.assign({}, S.searchCount, { minWidth: 0, fontSize: 10 }) }, '$1 / $&')
                : null)
          : null,
        store.searchNotice ? h('div', { style: S.searchHint }, store.searchNotice) : null)
    }

    /**
     * 全项目搜索浮层（跨文件、只读）。
     * 跟 SearchPanel 的区别：这里没有替换，命中按文件分组，点一条就开那个文件并选中。
     */
    function ProjectSearchPanel(props) {
      var store = props.store
      var inputRef = React.useRef(null)
      React.useEffect(function () {
        projSearchInputEl = inputRef.current || null
        return function () { if (projSearchInputEl === inputRef.current) projSearchInputEl = null }
      }, [])

      var result = store.projSearchResult
      var matches = result && Array.isArray(result.matches) ? result.matches : []
      var groups = groupSearchMatches(matches)
      var total = matches.length
      var busy = store.projSearchBusy === 'search'

      var onQueryKey = function (event) {
        if (event.key === 'Enter') {
          event.preventDefault()
          runProjectSearch()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          closeProjectSearch()
        }
      }
      var toggleCase = function () {
        patch({ projSearchCase: !state.projSearchCase })
        if (state.projSearchQuery) runProjectSearch()
      }
      var toggleRegex = function () {
        patch({ projSearchRegex: !state.projSearchRegex })
        if (state.projSearchQuery) runProjectSearch()
      }

      return h('div', { style: S.projSearchPanel, className: 'ml-projsearch' },
        h('div', { style: S.projSearchHead },
          h('input', {
            ref: inputRef,
            style: S.searchInput,
            className: 'ml-projsearch-input',
            placeholder: '全项目搜索',
            value: store.projSearchQuery,
            spellCheck: false,
            autoFocus: true,
            onChange: function (event) { patch({ projSearchQuery: event.target.value }) },
            onKeyDown: onQueryKey
          }),
          h('span', { style: S.searchCount, className: 'ml-projsearch-count' },
            busy ? '…' : (total ? total + ' 条 / ' + groups.length + ' 文件' : '0 / 0')),
          h('button', {
            style: toggleBtnStyle(store.projSearchCase),
            title: '区分大小写',
            onClick: toggleCase
          }, 'Aa'),
          h('button', {
            style: toggleBtnStyle(store.projSearchRegex),
            title: '正则表达式',
            onClick: toggleRegex
          }, '.*'),
          h('button', {
            style: toggleBtnStyle(store.projSearchReplaceOpen, false),
            className: 'ml-projsearch-replace-toggle',
            title: store.projSearchReplaceOpen ? '收起替换行' : '展开替换行（可批量替换）',
            onClick: function () { patch({ projSearchReplaceOpen: !store.projSearchReplaceOpen, projReplaceNotice: '' }) }
          }, '替换'),
          h('button', {
            style: S.searchAction,
            title: '搜索（Enter）',
            disabled: busy,
            onClick: function () { runProjectSearch() }
          }, '搜索'),
          h('button', {
            style: S.searchBtn,
            title: '关闭（Esc）',
            onClick: closeProjectSearch
          }, '×')),
        store.projSearchReplaceOpen
          ? h('div', { style: S.projSearchHead },
              h('input', {
                style: S.searchInput,
                className: 'ml-projsearch-replace',
                placeholder: '替换为（可留空 = 删除）',
                value: store.projSearchReplace,
                spellCheck: false,
                onChange: function (event) { patch({ projSearchReplace: event.target.value }) },
                onKeyDown: function (event) {
                  if (event.key === 'Enter') { event.preventDefault(); runProjectReplaceAll() }
                  else if (event.key === 'Escape') { event.preventDefault(); closeProjectSearch() }
                }
              }),
              h('button', {
                style: S.searchAction,
                className: 'ml-projsearch-replace-all',
                title: '全部替换：把所有命中文件里的匹配都换掉（直接写盘）',
                disabled: busy || store.projReplaceBusy,
                onClick: function () { runProjectReplaceAll() }
              }, store.projReplaceBusy === 'replace' ? '替换中…' : '全部替换'))
          : null,
        store.projReplaceNotice
          ? h('div', { style: Object.assign({}, S.projSearchEmpty, { color: C.warn }) }, store.projReplaceNotice)
          : null,
        h('div', { style: S.projSearchList },
          groups.length
            ? groups.map(function (group) {
                return h('div', { key: group.rel },
                  h('div', { style: S.projSearchFile, title: group.rel }, group.rel),
                  group.matches.map(function (item, index) {
                    return h('div', {
                      key: index,
                      style: S.projSearchItem,
                      title: group.rel + ':' + item.line + ':' + item.col,
                      onClick: function () { openSearchResult(item) }
                    },
                      h('span', { style: S.projSearchLine }, item.line),
                      h('span', { style: S.projSearchText }, String(item.text || '').trim() || ' '),
                      store.projSearchReplaceOpen
                        ? h('span', {
                            style: { flex: 'none', color: C.accent, fontSize: 10, padding: '0 2px', cursor: 'pointer' },
                            className: 'ml-projsearch-replace-one',
                            title: '只替换这一处',
                            onClick: function (event) { event.stopPropagation(); runProjectReplaceOne(item) }
                          }, '替换')
                        : null
                    )
                  })
                )
              })
            : h('div', { style: S.projSearchEmpty }, busy ? '搜索中…' : (store.projSearchNotice || '输入关键词后回车'))),
        store.projSearchNotice && groups.length
          ? h('div', { style: Object.assign({}, S.projSearchEmpty, { borderTop: '1px solid ' + C.line, flexShrink: 0 }) }, store.projSearchNotice)
          : null)
    }

    /* ------------------------------------------------------------------ *
     * 引用检查浮层（A 组，2026-11-30）：跨文件扫 \ref / \cite / .bib，
     * 列出「缺定义 / 定义了没引用 / 缺文献 / 文献库里有正文没引用」四组。
     * ------------------------------------------------------------------ */

    function ToolBoxPanel(props) {
      var store = props.store
      var rows = refCheckRows(store.refCheck)
      var busy = store.refCheckBusy === 'refcheck'
      var scanned = store.refCheck && store.refCheck.counts && store.refCheck.counts.files
      var body = h('div', { style: S.toolBoxBody, className: 'ml-toolbox-refs' },
        h('div', { style: S.toolBoxNote },
          busy
            ? '正在扫整个项目…'
            : (store.refCheckNotice || ('已扫 ' + (scanned || 0) + ' 个 .tex' + (store.refCheck && store.refCheck.truncated ? '（文件太多，只扫了一部分）' : '')))),
        rows.map(function (group) {
          return h('div', { key: group.title },
            h('div', { style: Object.assign({}, S.toolBoxNote, { color: group.count ? C.warn : C.sub }) }, group.title + '（' + group.count + '）'),
            group.items.slice(0, 200).map(function (item, index) {
              var label = item.key
              var where = item.rel ? item.rel + ':' + item.line : ''
              return h('div', {
                key: 'row-' + index,
                style: S.toolBoxRow,
                title: where || label,
                onClick: function () {
                  if (!item.rel) return
                  openSearchResult({ rel: item.rel, line: item.line, col: 1, from: 0, to: 0 })
                }
              },
                h('span', { style: S.toolBoxKey }, label),
                h('span', { style: { color: C.sub, fontFamily: MONO, fontSize: 10, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, where))
            }))
        }),
        h('button', {
          style: Object.assign({}, S.toolBoxSnippet, { marginTop: 6 }),
          disabled: busy,
          onClick: function () { runRefCheck() }
        }, '重新检查'))

      return h('div', { style: S.toolBox, className: 'ml-toolbox' },
        h('div', { style: S.toolBoxHead },
          h('span', { className: 'ml-toolbox-tab ml-toolbox-tab-refs', style: Object.assign({}, S.toolBoxTab, S.toolBoxTabOn), title: '引用检查' }, '引用检查'),
          h('span', { style: S.spacer }),
          h('span', { style: S.tabClose, title: '关闭', onClick: closeToolBox }, '×')),
        body)
    }


    /**
     * Git 面板（v1.1.11）。三块：顶部（分支 + 推送/同步）、改动痕迹（点开看 diff）、
     * 提交历史（点开看那次改了哪些文件）。只读 store 上的 git* 字段。
     */
    function GitPanel(props) {
      var store = props.store
      // 宽度由外层分割线拖出来的 store.gitW 决定（0 = 默认 280）
      var panelWidth = Number(props.width) > 0 ? Number(props.width) : 280
      var info = store.gitInfo
      var busy = store.gitBusy
      // 提交历史区高度拖动（用户 2026-12-01：历史区上方的分割线要能拖）
      var panelRef = React.useRef(null)
      var startGitLogDrag = function (event) {
        var host = panelRef.current
        if (!host) return
        var rect = host.getBoundingClientRect()
        beginDrag(event, function (moveEvent) {
          var height = rect.bottom - moveEvent.clientY
          var max = Math.max(120, Math.round(rect.height * 0.7))
          patch({ gitLogH: Math.round(clamp(height, 80, max)) })
        }, persist)
      }
      // Esc 关闭：hook 必须写在提前 return 之前（AGENTS.md 坑 12）
      React.useEffect(function () {
        if (!store.gitOpen) return undefined
        var onKey = function (event) {
          if (event.key !== 'Escape') return
          if (state.gitCommitMenu) { patch({ gitCommitMenu: false }); return }
          if (state.gitSelected) { patch({ gitSelected: '', gitDiff: null }); return }
          patch({ gitOpen: false })
        }
        document.addEventListener('keydown', onKey)
        return function () { document.removeEventListener('keydown', onKey) }
      }, [store.gitOpen, store.gitSelected])
      // 自动刷新远端状态（v1.1.12）：**跟项目走，不跟面板开关走**。
      // 进了项目就每 3 分钟 fetch 一次（GIT_FETCH_MS），面板关着也在后台刷；
      // 用户打开面板看到的就是最新状态，跟 VS Code 一致。
      React.useEffect(function () {
        syncGitFetchTimer()
        return function () {
          if (gitFetchTimer !== null) { clearInterval(gitFetchTimer); gitFetchTimer = null }
        }
      }, [store.root])

      // 提交下拉：点别处关掉（菜单内部的 mousedown 已经 stopPropagation，不会误关）
      React.useEffect(function () {
        if (!store.gitCommitMenu) return undefined
        var onDown = function () { patch({ gitCommitMenu: false }) }
        document.addEventListener('mousedown', onDown)
        return function () { document.removeEventListener('mousedown', onDown) }
      }, [store.gitCommitMenu])
      if (!store.gitOpen) return null

      var isRepo = Boolean(info && info.isRepo)
      var files = (info && info.files) || []
      var commits = store.gitLog || []

      var head = h('div', { style: S.gitHead, className: 'ml-git-head' },
        h('span', { style: { fontWeight: 600, color: '#e06c5a' } }, 'GIT'),
        isRepo
          ? [h('select', {
              key: 'branch',
              style: Object.assign({}, S.select, { height: 22, maxWidth: 150 }),
              value: (info && info.branch) || '',
              title: '切换分支',
              disabled: Boolean(busy),
              onChange: function (event) { gitSwitchBranch(event.target.value) }
            }, (store.gitBranches && store.gitBranches.length ? store.gitBranches : [{ name: (info && info.branch) || 'master', current: true }]).map(function (item) {
              return h('option', { key: item.name, value: item.name }, item.name)
            })),
            // 未提交改动数（红点）：这才是「待提交」——用户第一眼要看的是这个。
            // 原来这里只有 ↑领先 ↓落后（相对上游的**提交数**），没提交时永远是 0/0，
            // 看着像「改动没被识别」（用户 2026-12-01 反馈过）。
            h('span', {
              key: 'dirty',
              style: Object.assign({}, S.gitBadge, files.length ? { color: '#ff9d8f' } : null),
              title: '未提交的改动文件数'
            }, files.length ? ('● ' + files.length) : '● 0'),
            h('span', {
              key: 'counts',
              style: Object.assign({}, S.gitBadge, { cursor: 'pointer' }),
              className: 'ml-git-counts',
              title: '待推送 / 待拉取的提交数（相对上游分支）· 点一下立刻刷新远端状态',
              onClick: function () { fetchGitRemote() }
            }, '↑' + ((info && info.ahead) || 0) + ' ↓' + ((info && info.behind) || 0))]
          : h('span', { key: 'norepo', style: S.gitNote }, '不是 git 仓库'),
        )

      // 状态条（用户 2026-12-01）：原来只要 sync/push 有回执就插一段文字，
      // 会把下面所有板块往下顶。现在改成**常驻一行固定高度**：
      //   有回执 → 显示文字（busy 时暖色 + 高亮流动动画；成功绿；失败红）
      //   没回执 → 灰色「无提交信息」占位，布局纹丝不动
      // 位置放在提交信息框/提交按钮**下方**，左右与那行对齐。
      var gitStatusText = store.gitNotice || store.gitLogNotice || ''
      var statusColor = !gitStatusText ? C.sub : (store.gitBusy ? C.warn : C.ok)
      var noticeLine = h('div', {
        style: Object.assign({}, S.gitStatusBar, { color: statusColor }),
        className: gitStatusText ? (store.gitBusy ? 'ml-git-status is-busy' : 'ml-git-status') : 'ml-git-status is-idle',
        title: gitStatusText || '无提交信息'
      }, h('span', { style: S.gitStatusMarquee }, gitStatusText || '无提交信息'))

      var changes = h('div', { className: 'ml-git-changes' },
        // 「改动 N 个文件」这一行：左边是计数，右边放同步 / 推送（用户 2026-12-01 要求挪到这里）
        h('div', { style: Object.assign({}, S.gitNote, { padding: '4px 0', display: 'flex', alignItems: 'center', gap: 6 }) },
          h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            busy === 'status' ? '读取改动…' : ('改动 ' + files.length + ' 个文件' + (isRepo && info && info.dirty === false ? '（干净）' : ''))),
          isRepo
            ? h('button', {
                style: Object.assign({}, S.gitButton, busy ? { opacity: 0.6 } : null),
                className: 'ml-git-sync',
                disabled: Boolean(busy),
                title: '同步：先把本地改动提交（git add -A + commit），再 git pull --rebase --autostash，最后 git push',
                onClick: function () { gitSync() }
              }, busy === 'sync' ? '同步中…' : '同步')
            : null,
          isRepo
            ? h('button', {
                style: Object.assign({}, S.gitButton, S.gitButtonOn),
                className: 'ml-git-push',
                disabled: Boolean(busy),
                title: '推送：git push（本机 TLS 证书链问题，自动带 -c http.sslVerify=false）',
                onClick: function () { gitPush() }
              }, busy === 'push' ? '推送中…' : '推送')
            : null),
        // 提交信息 + 提交按钮：同步会先提交这些改动再推，所以这里能写说明最好；
        // 留空也能同步（自动生成「同步 N 个文件（时间）」）。
        isRepo
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '2px 0 6px' } },
              // 输入框占 3，按钮占 1（用户 2026-12-01 要求 3:1）
              h('input', {
                style: Object.assign({}, S.input, { flex: '3 1 0', minWidth: 0, height: 24, fontSize: 11, boxSizing: 'border-box' }),
                className: 'ml-git-message',
                placeholder: '提交信息（留空自动生成）',
                value: store.gitCommitMessage || '',
                onChange: function (event) { patch({ gitCommitMessage: event.target.value }) }
              }),
              // 分体按钮：左边直接「提交」，右边小三角展开三选一。
              // 整块 flex 1（输入框 flex 3）→ 宽度正好是输入框的 1/3。
              // 亮/灰两态（用户 2026-12-01「跟 VS Code 一致」）：
              //   有未提交改动 → 深蓝实底 + 白字，可点；没有改动（或正在忙）→ 灰底灰字，disabled 点不动。
              (function () {
                var canCommit = !busy && files.length > 0
                return h('span', {
                  style: Object.assign({}, S.gitCommitWrap, canCommit ? S.gitCommitWrapOn : S.gitCommitWrapOff),
                  className: canCommit ? 'ml-git-commit-wrap ml-git-commit-wrap-on' : 'ml-git-commit-wrap ml-git-commit-wrap-off',
                  title: canCommit ? ('有 ' + files.length + ' 个未提交改动') : '没有要提交的改动'
                },
                  h('button', {
                    style: Object.assign({}, S.gitCommitMain, canCommit ? S.gitCommitMainOn : S.gitCommitMainOff),
                    className: 'ml-git-commit',
                    disabled: !canCommit,
                    title: canCommit ? '提交（git add -A + git commit），不推送' : '没有要提交的改动',
                    onClick: function () { if (canCommit) gitCommit() }
                  }, busy === 'commit' ? '提交中…' : '提交'),
                  h('button', {
                    style: Object.assign({}, S.gitCommitCaret, canCommit ? S.gitCommitCaretOn : S.gitCommitCaretOff),
                    className: 'ml-git-commit-caret',
                    disabled: !canCommit,
                    title: canCommit ? '更多：提交 / 提交和推送 / 提交和同步' : '没有要提交的改动',
                    onClick: function (event) {
                      if (!canCommit) return
                      event.stopPropagation()
                      patch({ gitCommitMenu: !store.gitCommitMenu })
                    }
                  }, '▾'),
                store.gitCommitMenu
                  ? h('div', {
                      style: S.gitCommitMenu,
                      className: 'ml-git-commit-menu',
                      onMouseDown: function (event) { event.stopPropagation() }
                    }, GIT_COMMIT_ACTIONS.map(function (item) {
                      return h('div', {
                        key: item.key,
                        style: S.gitCommitItem,
                        className: 'ml-git-commit-item',
                        title: item.hint,
                        onClick: function () {
                          patch({ gitCommitMenu: false })
                          if (item.key === 'commit') gitCommit()
                          else if (item.key === 'push') gitCommitAndPush()
                          else gitCommitAndSync()
                        }
                      }, item.label)
                    }))
                  : null
                )
              })()
            )
          : null,
        noticeLine,
        files.length === 0
          ? h('div', { style: S.gitNote }, isRepo ? '工作区是干净的' : '这个文件夹不是 git 仓库')
          : files.map(function (file) {
              var on = store.gitSelected === file.rel
              return h('div', { key: 'f-' + file.rel },
                h('div', {
                  style: Object.assign({}, S.gitRow, on ? { background: 'rgba(128,128,128,0.12)' } : null),
                  className: 'ml-git-file',
                  title: file.rel + '（点开看改动）',
                  onClick: function () { toggleGitDiff(file) }
                },
                  h('span', { style: Object.assign({}, S.gitCode, { color: GIT_CODE_COLOR[gitStatusCode(file)] || C.sub }) }, gitStatusCode(file)),
                  h('span', { style: S.gitRel }, file.rel),
                  file.staged ? h('span', { style: S.gitBadge, title: '已暂存' }, 'S') : null),
                on
                  ? h('div', { style: S.gitDiff, className: 'ml-git-diff' },
                      store.gitBusy === 'diff'
                        ? '读取中…'
                        : (store.gitDiff && store.gitDiff.text
                            ? gitDiffRows(store.gitDiff.text).map(function (row, index) {
                                var color = row.kind === 'add' ? '#4f9d69'
                                  : row.kind === 'del' ? '#e06c5a'
                                    : row.kind === 'hunk' ? C.accent
                                      : row.kind === 'meta' ? C.sub : C.text
                                return h('div', { key: 'd-' + index, style: { color: color } }, row.text || ' ')
                              })
                            : '（没有可显示的改动）'))
                  : null)
            }))

      // 提交历史（照 VS Code 的「源代码管理」历史那种观感）：一行一条，信息在前、
      // 时间在右、hash 最右且很淡；整块可折叠，**默认折叠**，折叠后贴在面板底部。
      var logCollapsed = store.gitLogCollapsed !== false
      var logHeight = Number(store.gitLogH) > 0 ? Number(store.gitLogH) : 0
      // 折叠后必须回到「只占标题条高度」：原来把拖出来的高度原样留着，
      // 折叠时整块还是一根高高的空条，看着像「没滑到底」（用户 2026-12-01 报的）。
      // 所以折叠时 height 归 0、flex 归 none；展开时才用拖出来的高度。
      var history = h('div', {
        className: 'ml-git-log',
        style: {
          display: 'flex', flexDirection: 'column', minHeight: 0,
          flex: (logHeight > 0 && !logCollapsed) ? 'none' : (logCollapsed ? 'none' : 1),
          height: (logHeight > 0 && !logCollapsed) ? logHeight : 'auto'
        }
      },
        // 可拖的横向分割线（用户 2026-12-01：历史区上方那条线要能拖）
        h('div', {
          style: S.gitLogSplit,
          className: 'ml-git-log-split',
          onMouseDown: startGitLogDrag,
          title: '拖动调整提交历史区高度'
        }, h('div', { style: S.gitLogSplitLine })),
        h('div', {
          style: S.gitLogHead,
          className: 'ml-git-log-head',
          title: logCollapsed ? '展开提交历史' : '折叠提交历史',
          onClick: function () { patch({ gitLogCollapsed: !logCollapsed }) }
        },
          h('span', { style: S.gitLogArrow }, logCollapsed ? '▸' : '▾'),
          h('span', null, '提交历史'),
          commits.length ? h('span', { style: { opacity: 0.7 } }, '(' + commits.length + ')') : null),
        logCollapsed
          ? null
          : h('div', { style: S.gitLogBody, className: 'ml-git-log-body' },
              commits.length === 0
                ? h('div', { style: S.gitNote }, store.gitLogNotice || '还没有提交')
                : commits.map(function (commit) {
                    var on = store.gitShowHash === commit.hash
                    return h('div', { key: 'c-' + commit.hash },
                      h('div', {
                        style: Object.assign({}, S.gitLogRow, on ? { background: 'rgba(128,128,128,0.14)' } : null),
                        className: 'ml-git-log-item',   // 历史行（别和提交按钮的 ml-git-commit 撞）
                        title: commit.hash + '  ' + commit.subject,
                        onClick: function () { toggleGitShow(commit.hash) }
                      },
                        h('span', { style: S.gitLogNodeWrap },
                          h('span', { style: S.gitLogNodeLine }),
                          // Merge 提交用空心环（className 也带上 merge 后缀，自测与样式都能认）
                          commit.merge
                            ? h('span', { style: S.gitLogNodeMerge, className: 'ml-git-log-node ml-git-log-node-merge' })
                            : h('span', { style: S.gitLogNode, className: 'ml-git-log-node' })),
                        h('span', { style: S.gitLogSubject }, commit.subject),
                        // Merge 提交在标题右边挂一个小标签，一眼能看出「这里合并了」
                        commit.merge ? h('span', { style: S.gitLogMergeTag, className: 'ml-git-merge-tag' }, 'Merge') : null,
                        // 作者名（本地提交 = 你；Overleaf 拉下来的 = 对方账号）
                        commit.author ? h('span', { style: S.gitLogAuthor, className: 'ml-git-log-author', title: commit.author }, commit.author) : null,
                        h('span', { style: S.gitLogDate }, commit.date),
                        h('span', { style: S.gitLogHash }, commit.hash)),
                      on
                        ? h('div', { style: Object.assign({}, S.gitDiff, { whiteSpace: 'normal' }) },
                            store.gitShowFiles
                              ? store.gitShowFiles.map(function (item, index) {
                                  return h('div', { key: 'sf-' + index, style: { fontFamily: MONO, fontSize: 10 } }, item.status + '  ' + item.rel)
                                })
                              : '读取中…')
                        : null)
                  })))

      return h('div', {
        ref: panelRef,
        style: Object.assign({}, S.gitPanel, { width: panelWidth, minWidth: 220 }),
        className: 'ml-git-panel'
      },
        head,
        h('div', { style: S.gitBody }, changes),
        history)
    }

    /** 编辑器区域：有内核走 CodeMirror，没有就退回老实现。 */
    /** 这个标签是不是可以渲染预览的 markdown。 */
    function isMarkdownTab(tab) {
      return Boolean(tab && /\.(md|markdown)$/i.test(String(tab.rel || '')))
    }

    /**
     * markdown 渲染预览：直接换成编辑区那一整块，
     * 渲染交给 **DSH 自带的 MarkdownText**（平台模块 `@deepseek-ai/dsh-client-ui-primitives`）——
     * GFM 表格 / 代码高亮 / 任务列表 / 脚注 / KaTeX 公式它都自带，样式跟主题走。
     * 拿不到那个模块（老版本 DSH）就退回一句说明，并提示切回源码。
     */
    function MarkdownPreview(props) {
      var tab = props.tab
      var text = String((tab && tab.text) || '')
      if (!MarkdownText) {
        return h('div', { style: Object.assign({}, S.hint, { padding: 12, whiteSpace: 'pre-wrap' }) },
          '这个 DSH 版本没暴露 markdown 渲染器（@deepseek-ai/dsh-client-ui-primitives），先看源码吧。')
      }
      return h('div', { style: S.mdPreview, className: 'ml-md-preview' },
        text.trim()
          ? h(MarkdownText, { text: text })
          : h('div', { style: S.hint }, '这个文件还是空的。'))
    }

    /**
     * 公式实时预览卡片（右下角浮层）。
     *
     * 只读 store.mathPreviewSrc（由 refreshMathPreview 按光标算出来），
     * 用平台自带的 MarkdownText 交给 KaTeX 排版 —— 引擎、样式、主题全复用，
     * 面板侧不引入任何新依赖。
     */
    function MathPreviewPanel(props) {
      var store = props.store
      var src = String(store.mathPreviewSrc || '')
      var open = Boolean(src)
      // hook 必须写在提前 return 之前（AGENTS.md 坑 12）
      React.useEffect(function () {
        if (!open) return undefined
        var onKey = function (event) {
          if (!mathPreviewKeydown(event)) return
          event.stopPropagation()
          event.preventDefault()
        }
        document.addEventListener('keydown', onKey, true)
        return function () { document.removeEventListener('keydown', onKey, true) }
      }, [open])
      if (!open) return null
      var body = MarkdownText
        ? h(MarkdownText, { text: src })
        : h('div', { style: { fontFamily: MONO, fontSize: 11, opacity: 0.75 } }, mathSourceLabel(src))
      return h('div', { style: S.mathPanel, className: 'ml-math-panel' },
        // 没有标题栏（用户 2026-12-01 要求去掉「公式预览 / 块级」那一条），只留一个角落的 ×
        h('span', {
          style: S.mathClose,
          title: '关闭（Esc）',
          onClick: function () { patch({ mathPreviewSrc: '' }) }
        }, '×'),
        h('div', { style: S.mathBody, className: 'ml-math-body' }, body))
    }

    function EditorArea(props) {
      var kernelState = useEditorKernel()
      var tab = props.tab
      if (!tab) {
        return h('div', { style: Object.assign({}, S.hint, { padding: 10, whiteSpace: 'pre-wrap' }) },
          '点「文件树」打开文件列表，选一个 .tex 开始编辑。\nF5 编译 · Ctrl+S 保存 · 可同时开多个标签。')
      }
      // markdown 的「预览」态：不挂 CodeMirror，整块画渲染结果（切回源码才挂）
      if (isMarkdownTab(tab) && tab.mdPreview) return h(MarkdownPreview, { tab: tab })
      if (kernelState === 'ready') return h(CodeMirrorEditor, { tab: tab, store: props.store, onMenu: props.onMenu })
      if (kernelState === 'failed') {
        // 回退模式：说明为什么没上 CodeMirror，否则用户只会觉得"编辑器怪怪的"
        return h('div', { style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' } },
          h('div', { style: S.kernelNotice }, '编辑器内核（CodeMirror）未加载，正在用回退编辑器。关闭并重开 DSH 后生效。'),
          h('div', { style: { flex: 1, minHeight: 0, position: 'relative' } },
            h(LegacyEditor, { tab: tab, store: props.store, onMenu: props.onMenu })))
      }
      return h(LegacyEditor, { tab: tab, store: props.store, onMenu: props.onMenu })
    }

    /* ------------------------------------------------------------------ *
     * 工作台：左 tex / 右 pdf，文件树是浮层
     * ------------------------------------------------------------------ */

    /**
     * 面板内部的错误兜底。
     * 渲染或副作用里抛异常时，React 会卸载整棵子树 —— 表现就是「插件界面没了」，
     * 右栏只剩一个空标签页，控制台之外的线索全无。这里接住并画出来。
     */
    class PaneBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failure: null }
        this.reset = this.reset.bind(this)
      }
      static getDerivedStateFromError(failure) { return { failure: failure } }
      componentDidCatch(failure, info) {
        try { console.error('[moling_latex] 面板异常', failure, info) } catch (error) { /* 忽略 */ }
      }
      reset() {
        this.setState({ failure: null })
        patch({ view: 'welcome' })
      }
      render() {
        var failure = this.state.failure
        if (failure) {
          var message = String((failure && failure.message) || failure)
          return h('div', { style: S.crash },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '面板出错了（已兜住，没让整块变空白）'),
            h('div', { style: S.crashText }, message),
            h('button', { style: Object.assign({}, S.btnPrimary, { marginTop: 10 }), onClick: this.reset }, '回首页'))
        }
        return this.props.children
      }
    }

    /**
     * 「屏幕上那个会话」——DSH 的 sidebarRight 服务给出的 mounted 快照。
     * 右栏给每个会话都挂一份 Body（非当前的只是 hidden 不卸载），
     * 所以光看 tabInfo.visible 在浮动面板下可能多份同时为真；服务层的 mounted 才是权威。
     * 用订阅 + state 把它带进渲染，切会话时 effect 才会重跑（快照变了 = 该换人了）。
     */
    function useMountedSession() {
      var pair = React.useState('')
      var value = pair[0]
      var setValue = pair[1]
      React.useEffect(function () {
        var off = null
        var timer = null
        var tries = 0
        var read = function (observed) {
          var next = ''
          try {
            var snap = typeof observed.getSnapshot === 'function' ? observed.getSnapshot() : null
            next = typeof snap === 'string' ? snap : ''
          } catch (error) { next = '' }
          setValue(function (prev) { return prev === next ? prev : next })
        }
        // 服务可能比面板晚一步就绪（插件加载顺序不保证）→ 没拿到就再试几次，
        // 不能只试一次：只试一次的话 mounted 永远是空，浮动面板下两个会话会同时算"可见"。
        var attach = function () {
          var service = null
          try {
            service = state.ctx && typeof state.ctx.get === 'function' ? state.ctx.get('sidebarRight') : null
          } catch (error) { service = null }
          var observed = service && service.mounted
          if (!observed || typeof observed.subscribe !== 'function') {
            if (tries++ < 20 && typeof setTimeout === 'function') timer = setTimeout(attach, 50)
            return
          }
          read(observed)
          var stop = observed.subscribe(function () { read(observed) })
          off = typeof stop === 'function' ? stop : null
        }
        attach()
        return function () {
          if (timer) { clearTimeout(timer); timer = null }
          if (off) { try { off() } catch (error) { /* 忽略 */ } }
        }
      }, [])
      return value
    }

    function Body(props) {
      var store = useStore()
      var face = injected(props)
      // 这个 Body 属于哪个会话、现在是不是它显示着（右栏按会话各挂一份 Body）
      var sessionId = face && (face.sessionId || face.session || (face.session && face.session.id))
      sessionId = typeof sessionId === 'string' ? sessionId : ''
      var mounted = useMountedSession()
      var visible = true
      try {
        var info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
        if (info && info.tab && info.tab.visible === false) visible = false
      } catch (error) { visible = true }
      // 服务层明确说是别的会话 → 这份只是后台挂着的，不许动全局 store
      if (mounted && sessionId && mounted !== sessionId) visible = false
      React.useEffect(function () {
        if (!sessionId) return
        // 只有正在显示的那份才允许动全局 store —— 隐藏着的 Body 也挂着，
        // 让它也切会话的话，两个会话会互相把对方的状态顶掉。
        if (!visible) return
        boot(state.ctx)
        if (switchSession(sessionId)) {
          // 换了会话：旧项目的东西不能留在界面上
          pendingFlash = {}
        }
        syncSessionRightbar(sessionId)   // 右栏宽度各会话各一份（DSH 那边只有全局一份）
        startWatch()   // 双保险：面板真的挂上了就一定起轮询（boot 只跑一次，这里幂等）
      }, [sessionId, visible])
      return h(PaneBoundary, null,
        // useInput 是 hook，只能在渲染期调 → 交给桥组件，事件里读 store.inputSnap
        face && typeof face.useInput === 'function' ? h(InputBridge, { useInput: face.useInput }) : null,
        store.view === 'welcome'
          ? h(Welcome, { store: store })
          : h(Workbench, { props: props, store: store }),
        // 模板库二级弹窗挂在这一层：启动页与工作台都能弹
        h(TemplateDialog, { store: store }))
    }

    /**
     * 顶栏「开关按钮」的样式：开/关两种状态都**显式写全 border 与 color**。
     * 原来只写 `S.btnOn` 的 `borderColor`，关掉时靠 React 把这条 longhand 移除；
     * 而 `S.btnFlat` 里是 `border` 简写 —— 简写/长写混用，React 会警告
     * "Removing a style property during rerender (borderColor) when a conflicting property is set (border)"，
     * 实际表现就是点一下开关，那圈"开着"的框不消失。显式两态 → 不依赖移除。
     */
    function toggleBtnStyle(on, icon) {
      // icon=true → 组内图标按钮：撑满 18px 内高、不给左右 padding（否则图标被挤偏）
      var base = icon ? S.btnIcon : S.btnFlat
      return Object.assign({}, base, on
        ? { border: '1px solid ' + C.accent, color: C.accent }
        : { border: '1px solid transparent', color: C.text })
    }

    /**
     * 顶栏 / 工具栏的图标（16×16 线性，stroke 走 currentColor → 自动跟主题与开关态）。
     * 用内联 SVG 而不是图片：浏览器侧不能 import 素材，且 SVG 能继承 currentColor。
     */
    function toolbarIcon(paths, size) {
      return h('svg', {
        width: size || 13, height: size || 13, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true'
      }, paths.map(function (d, index) {
        return typeof d === 'string'
          ? h('path', { key: index, d: d })
          : h(d.tag, Object.assign({ key: index }, d))
      }))
    }

    function Workbench(props) {
      // 不再自己订阅：父级 Body 已订阅，这里只收 store，避免一次 patch 两次渲染
      var store = props.store
      var bodyRef = React.useRef(null)
      var leftRef = React.useRef(null)

      /**
       * tex 标签条溢出处理（用户 2026-12-07）：
       * 「tex 区域较窄、打开文档较多时会出现横向滚动条，碍眼，去掉。放不下的文档
       *  在标签条右侧自动形成一个「…」按钮，点它弹窗选文档即可。」
       * 做法：标签条不再横向滚动（overflow:hidden），放不下的靠「…」菜单兜住。
       * 不能用 overflow:scroll —— 哪怕隐藏滚动条，用户仍会看到一条灰带；
       * 这里连滚动条轨道都不存在，只保留程序化的 scrollLeft（点菜单里的文档时把
       * 它滚进视野，用户看不到任何滚动行为）。
       */
      var tabsClipRef = React.useRef(null)
      var tabsRowRef = React.useRef(null)
      var tabsHiddenRef = React.useRef('')
      var tabsHiddenPair = React.useState('')      // 放不下的标签 id，逗号分隔
      var tabsHidden = tabsHiddenPair[0]
      var setTabsHidden = tabsHiddenPair[1]
      var tabsMenuPair = React.useState(false)     // 「…」弹窗展开状态
      var tabsMenuOpen = tabsMenuPair[0]
      var setTabsMenuOpen = tabsMenuPair[1]
      // 标签拖拽排序（用户 2026-12-10）：dragTabIdRef 记源标签，dragOverIdx 记悬停插入位
      var dragTabIdRef = React.useRef('')
      var dragOverIdxPair = React.useState(-1)     // -1 = 没悬停在任何标签上
      var dragOverIdx = dragOverIdxPair[0]
      var setDragOverIdx = dragOverIdxPair[1]

      /** 由指针横坐标找到它落在第几个标签上（-1 = 落在标签之外/间隙）。 */
      var tabIndexAtPoint = function (clientX) {
        var row = tabsRowRef.current
        if (!row) return -1
        var kids = row.children || []
        for (var i = 0; i < kids.length; i++) {
          var rect = kids[i].getBoundingClientRect()
          if (rect.width > 0 && clientX >= rect.left && clientX <= rect.right) return i
        }
        return -1
      }

      var onTabDragStart = function (event, item) {
        var dt = event.dataTransfer
        if (dt) {
          dt.effectAllowed = 'move'
          try { dt.setData('text/plain', String(item.id)) } catch (error) { /* 只做视觉排序，不依赖 payload */ }
        }
        dragTabIdRef.current = String(item.id)
      }

      var onTabDragOver = function (event) {
        if (!dragTabIdRef.current) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        var idx = tabIndexAtPoint(event.clientX)
        if (idx !== dragOverIdx) setDragOverIdx(idx)
      }

      var onTabDrop = function (event) {
        event.preventDefault()
        var fromId = dragTabIdRef.current
        var toIndex = tabIndexAtPoint(event.clientX)
        dragTabIdRef.current = ''
        setDragOverIdx(-1)
        if (!fromId || toIndex < 0) return
        reorderTabs(fromId, toIndex)
      }

      var onTabDragEnd = function () {
        dragTabIdRef.current = ''
        setDragOverIdx(-1)
      }

      /** 量一遍：哪些标签没能完整显示（左右任一边越出可视区）= 要收进「…」。 */
      var measureTabOverflow = function () {
        var clip = tabsClipRef.current
        var row = tabsRowRef.current
        if (!clip || !row) return
        // 关标签后滚动位置可能超出末尾，先夹回来，否则右边会留一段空白
        var maxScroll = Math.max(0, clip.scrollWidth - clip.clientWidth)
        if (clip.scrollLeft > maxScroll) clip.scrollLeft = maxScroll
        var items = []
        var kids = row.children || []
        for (var i = 0; i < kids.length; i++) {
          items.push({ id: kids[i].getAttribute('data-tab-id') || '', rect: kids[i].getBoundingClientRect() })
        }
        var next = tabsOutsideViewport(clip.getBoundingClientRect(), items).join(',')
        if (next !== tabsHiddenRef.current) {
          tabsHiddenRef.current = next
          setTabsHidden(next)
        }
      }

      /** 把某个标签滚进视野（点「…」里的文档时用；没有滚动条，用户看不见滚动）。 */
      var revealTab = function (id) {
        var clip = tabsClipRef.current
        var row = tabsRowRef.current
        if (!clip || !row || !id) return
        var el = null
        for (var i = 0; i < row.children.length; i++) {
          if (row.children[i].getAttribute('data-tab-id') === String(id)) { el = row.children[i]; break }
        }
        if (!el) return
        var clipRect = clip.getBoundingClientRect()
        var rect = el.getBoundingClientRect()
        if (rect.left < clipRect.left + 3.5) clip.scrollLeft += (rect.left - clipRect.left - 4)
        else if (rect.right > clipRect.right - 3.5) clip.scrollLeft += (rect.right - clipRect.right + 4)
      }

      // 每次渲染后都重算一次（标签增减、改名、变脏加 ●、换当前标签都算），
      // 面板宽度变化由下面的 ResizeObserver 兜住。只在结果真的变了才 setState，
      // 所以不会自己触发自己。
      React.useEffect(function () {
        revealTab(store.activeId)
        measureTabOverflow()
      })

      React.useEffect(function () {
        var clip = tabsClipRef.current
        if (!clip || typeof ResizeObserver !== 'function') return undefined
        var observer = new ResizeObserver(function () { measureTabOverflow() })
        observer.observe(clip)
        return function () { observer.disconnect() }
      }, [])

      // 「…」弹窗：点别处 / Esc 关掉（跟保存、编译、布局三个下拉同一套做法）
      React.useEffect(function () {
        if (!tabsMenuOpen) return undefined
        var onDown = function () { setTabsMenuOpen(false) }
        var onKey = function (event) { if (event.key === 'Escape') setTabsMenuOpen(false) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [tabsMenuOpen])

      var info = null
      try { info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null } catch (error) { info = null }
      var tabInfo = info && info.tab ? info.tab : null
      var visible = tabInfo ? tabInfo.visible !== false : true

      // 文件树抽屉：Esc 关闭
      React.useEffect(function () {
        if (!store.treeOpen) return undefined
        var onKey = function (event) { if (event.key === 'Escape') patch({ treeOpen: false }) }
        document.addEventListener('keydown', onKey)
        return function () { document.removeEventListener('keydown', onKey) }
      }, [store.treeOpen])

      /**
       * Git 模块常驻（v1.1.12，用户 2026-12-01 要求「和 VS Code 一致」）：
       * 进了项目就立刻拉一次仓库状态，并起 3 分钟一轮的自动 fetch ——
       * **跟 GIT 面板开没开无关**，面板只是最后显示出来的那一块。
       */
      React.useEffect(function () {
        if (!store.root) return undefined
        refreshGitStatus()
        syncGitFetchTimer()
        return function () {
          if (gitFetchTimer !== null) { clearInterval(gitFetchTimer); gitFetchTimer = null }
        }
      }, [store.root])

      /** tex|pdf 分隔条拖动。 */
      var startSplitDrag = function (event) {
        var body = bodyRef.current
        if (!body) return
        var rect = body.getBoundingClientRect()
        beginDrag(event, function (moveEvent) {
          var ratio = (rect.right - moveEvent.clientX) / rect.width
          patch({ split: clamp(ratio, 0.2, 0.8) })
        }, persist)
      }

      /**
       * pdf | git 分割线拖动（v1.1.12 用户要求「编译用户可手动调节宽度」）。
       * 往左拖 = git 变宽；最窄 220、最宽不超过面板宽度的 60%。
       */
      var startGitDrag = function (event) {
        var body = bodyRef.current
        if (!body) return
        var rect = body.getBoundingClientRect()
        beginDrag(event, function (moveEvent) {
          var width = rect.right - moveEvent.clientX
          var max = Math.max(260, Math.round(rect.width * 0.6))
          patch({ gitW: Math.round(clamp(width, 220, max)) })
        }, persist)
      }

      /** 文件树抽屉右边框拖动：拖动后记像素宽（0 才是自适应，双击边框可回退）。 */
      var startTreeDrag = function (event) {
        var left = leftRef.current
        if (!left) return
        var rect = left.getBoundingClientRect()
        beginDrag(event, function (moveEvent) {
          var room = Math.max(TREE_MIN_W, rect.width - 16)
          var width = moveEvent.clientX - rect.left - 8
          patch({ treeW: Math.round(clamp(width, TREE_MIN_W, Math.min(TREE_MAX_W, room))) })
        }, persist)
      }

      var tab = activeTab()

      /**
       * 日志里点错误行：交给当前编辑器（CM 或回退 textarea）跳转。
       * `file` 是编译日志里的原始路径（可能是 ./chapters/intro.tex，也可能是绝对路径）：
       * 它在**别的文件**里时先把那个文件打开再跳，否则会跳到当前文件的同号行、跳错地方。
       */
      var jumpTo = function (line, file) {
        if (!line) return
        // 跳过去之后短时间里别再 restoreViewport（外部同步插一脚会把位置拽回去）
        suppressRestoreUntil = Date.now() + 600
        // 跳转要看得见：收起盖在编辑区上的浮层（文件树/提纲/右键菜单），并让目标行闪一下。
        // 之前"跳了但看不出来"的最大原因就是树抽屉正好盖住编辑区。
        var next = { flashLine: line, flashAt: Date.now() }
        if (state.treeOpen) next.treeOpen = false
        if (state.outlineOpen) next.outlineOpen = false
        if (state.menu) next.menu = null
        // 只显示 PDF（layoutMode === 'pdf'）时编辑器整块是 display:none —— 跳过去了也看不见，
        // 用户观感就是「点了没反应」。跳转一律切回拆分视图，让目标行真的出现在眼前。
        if (state.layoutMode === 'pdf') {
          next.layoutMode = 'split'
          persist()
        }
        patch(next)

        var rel = logFileToRel(file, state.root, state.files)
        var current = activeTab()
        if (rel && (!current || current.rel !== rel)) {
          // 换文件：等 read-file 回来、编辑器挂上再跳（编辑器按 tab.id 重建，提前跳会落空）
          openTab(state.root, rel).then(function () {
            if (editorBridge.jumpTo) editorBridge.jumpTo(line)
          })
          return
        }
        if (editorBridge.jumpTo) editorBridge.jumpTo(line)
      }

      /** 编辑器右键：记下行号与鼠标位置，弹出「定位到 PDF 位置」。 */
      var openMenu = function (line, event) {
        // 右键这一刻就把选中内容抓下来：菜单弹出后如果编辑器丢了选区
        //（重渲染、点空白、内核重排…），「发送选中内容」还有备份可用，不至于变成"失效"。
        var selection = null
        try {
          if (editorBridge.selection) selection = editorBridge.selection()
        } catch (error) { selection = null }
        // 没选中文字（只是右键某一行）时，选区是光标所在处、常常停在文首 ——
        // 内核给的 line 是**按鼠标位置**算的，这才是用户真正指的那一行。用它。
        var picked = selection && String(selection.text || '').trim()
        if (!picked) {
          selection = { text: '', fromLine: line, toLine: line }
        } else if (!(Number(selection.fromLine) > 0)) {
          selection = { text: selection.text, fromLine: line, toLine: line }
        }
        patch({ menu: { x: event.clientX, y: event.clientY, line: line, selection: selection } })
      }

      // 点别处 / Esc：关掉文件树右键菜单与自绘输入框（编辑器右键菜单走另一条监听）
      React.useEffect(function () {
        if (!store.treeMenu && !store.treePrompt && !store.treeConfirm) return undefined
        var onDown = function () {
          if (store.treeMenu) patch({ treeMenu: null })
        }
        var onKey = function (event) {
          if (event.key !== 'Escape') return
          if (store.treeMenu) patch({ treeMenu: null })
          else if (store.treePrompt) patch({ treePrompt: null })
          else if (store.treeConfirm) patch({ treeConfirm: null })
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey, true)
        return function () {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [store.treeMenu, store.treePrompt, store.treeConfirm])

      var connection = connectionOf(store.root, store.workspaces)

      /** 发一行 `@文件:行范围 「选中的文字」`：引用在前，选中内容原样带上。 */
      var sendSelection = function (snapshot) {
        try {
          var live = editorBridge.selection ? editorBridge.selection() : null
          // 菜单项点击时 store.menu 已经被清空了 —— 快照必须由调用方在清空前取出来传进来
          var captured = snapshot || (store.menu && store.menu.selection)
          // 优先「右键那一刻」抓的快照：菜单弹开后编辑器可能重排、或被外部同步 setDoc，
          // 实时选区会退化成「空选区 + 第 1 行」（症状：只发出一条 @main.tex:1）。
          var selection = (captured && Number(captured.fromLine) > 0) ? captured
            : (live && Number(live.fromLine) > 0 ? live : captured)
          if (!selection || !(Number(selection.fromLine) > 0)) { patch({ syncNotice: '先把光标放到要引用的行' }); return }
          if (connection.state === 'none' || connection.state === 'conflict') {
            patch({ syncNotice: '项目不在 DSH 工作区里：先点右上「' + connection.text + '」连接，再发送' })
            return
          }
          var target = activeTab()
          var rel = target ? target.rel : 'tex'
          var range = selection.fromLine === selection.toLine
            ? ('第 ' + selection.fromLine + ' 行')
            : ('第 ' + selection.fromLine + '–' + selection.toLine + ' 行')
          var actions = injected(props).inputActions || null
          var mention = formatSelectionMention(rel, selection.fromLine, selection.toLine)
          var payload = formatSelectionCompact(rel, selection.fromLine, selection.toLine, selection.text)
          // 先试真 chip；不行再退回纯文本（异步：要等 React 把新草稿喂回来才能拿到新 rev）
          tryInsertReferenceChip(mention, actions, state.ctx, state.sessionId, function () {
            return store.inputSnap || null
          }, props).then(function (chip) {
            var result = chip && chip.ok
              ? { ok: true, how: 'chip 方框', report: '' }
              : insertIntoChatInput(payload, actions)
            if (result.ok) {
              patch({
                syncNotice: '已送入引用（' + rel + ' ' + range + ' · ' + result.how + '）'
                  + (chip && chip.ok ? '' : '｜chip 未成：' + ((chip && chip.why) || '未知'))
              })
              return
            }
            try {
              if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(payload)
            } catch (error) { /* 忽略 */ }
            patch({ syncNotice: '没找到输入框通道，已复制到剪贴板，粘贴到对话即可 ｜ 探测：' + result.report })
          }).catch(function (failure) {
            patch({ syncNotice: '发送选中内容失败：' + describe(failure) })
          })
        } catch (failure) {
          // 任何意外都要出声，不能点了没反应
          patch({ syncNotice: '发送选中内容失败：' + describe(failure) })
        }
      }

      // 点别处/Esc 关掉右键菜单
      React.useEffect(function () {
        if (!store.menu) return undefined
        var onDown = function () { patch({ menu: null }) }
        var onKey = function (event) { if (event.key === 'Escape') patch({ menu: null }) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [store.menu])

      // 编译方式下拉开着时，点别处/Esc 收起
      React.useEffect(function () {
        if (!store.compileMenu) return undefined
        var onDown = function () { patch({ compileMenu: false }) }
        var onKey = function (event) { if (event.key === 'Escape') patch({ compileMenu: false }) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [store.compileMenu])

      // 保存方式下拉：点别处 / Esc 关掉
      React.useEffect(function () {
        if (!store.saveMenu) return undefined
        var onDown = function () { patch({ saveMenu: false }) }
        var onKey = function (event) { if (event.key === 'Escape') patch({ saveMenu: false }) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [store.saveMenu])

      // 布局下拉：点别处 / Esc 关掉（跟保存、编译两个下拉同一套做法）
      React.useEffect(function () {
        if (!store.layoutMenu) return undefined
        var onDown = function () { patch({ layoutMenu: false }) }
        var onKey = function (event) { if (event.key === 'Escape') patch({ layoutMenu: false }) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [store.layoutMenu])

      /** 编辑器右键：源码行 → PDF 页 + 坐标（双击不再触发，见右键菜单）。 */
      var forwardSync = function (line) {
        var target = activeTab()
        if (!target) { patch({ syncNotice: '先打开一个 tex 再定位' }); return }
        if (!line) return
        // 必须用「当前 tex 的同名 PDF」：一个项目里多个 tex 时，盲用上一次预览的
        // PDF 必然配错对，SyncTeX 会回 No tag / 跳到别的文件（踩过）。
        var pdf = pdfRelForTab(target, state.files, state.pdfRel)
        // pdf 为空不代表不能定位：宿主自己会找主文档那份 PDF。以前在这里直接 return，
        // 「工程根是父目录、主文档在子目录」就永远点不动（用户报的 PDF→tex 失灵）。
        patch({ syncBusy: 'forward', error: '', syncNotice: '正向定位：第 ' + line + ' 行 …' })
        return resolveSyncPdf(target, pdf).then(function (pdfRel) {
          var payload = { direction: 'forward', root: target.root, file: target.rel, line: line }
          if (pdfRel) payload.pdf = pdfRel
          return api('synctex', payload)
        }).then(function (data) {
          if (!data || !data.success) {
            patch({ syncBusy: '', syncNotice: '正向定位失败：' + ((data && data.error) || '未知原因') })
            return undefined
          }
          // 目标 PDF 可能不是眼前正显示的那一份（PDF 多开时刚切去看过别的）：
          // 不先把它切成活动标签，定位环会画到别人身上、页码也跳不动 —— 用户看到的就是「定位没反应」。
          // 实际用的那份 PDF 以宿主回的为准（它自己 findMainTex 找的，比客户端猜得准）
          var used = String((data && data.pdf) || '').replace(/\\/g, '/')
          var showing = !used || normalizePath(state.pdfRel || '') === normalizePath(used)
          var ready = showing ? Promise.resolve() : openPdfTab(target.root, used)
          return ready.then(function () {
            patch({
              syncBusy: '',
              pane: 'pdf',
              syncMark: { page: data.page, x: data.x, y: data.y },
              pdfFocusPage: data.page,
              syncNotice: '第 ' + line + ' 行 → 第 ' + data.page + ' 页'
            })
          })
        }).catch(function (failure) {
          patch({ syncBusy: '', syncNotice: syncFailureText(failure, '先编译一次再定位') })
        })
      }

      /** 反向定位：点 PDF 某处 → 跳到对应源码行。 */
      var backwardSync = function (page, x, y) {
        var target = activeTab()
        // 不再静默返回：点了没反应最难查
        if (!target) { patch({ syncBusy: '', syncNotice: '先在左边打开一个 tex，再点 PDF 定位' }); return }
        var pdf = pdfRelForTab(target, state.files, state.pdfRel)
        // 同正向：pdf 猜不出来也照发，宿主自己找主文档那份 PDF
        patch({ syncBusy: 'backward', error: '', syncMark: { page: page, x: x, y: y } })
        return resolveSyncPdf(target, pdf).then(function (pdfRel) {
          var payload = { direction: 'backward', root: target.root, file: target.rel, page: page, x: x, y: y }
          if (pdfRel) payload.pdf = pdfRel
          return api('synctex', payload)
        }).then(function (data) {
          if (!data || !data.success) {
            patch({ syncBusy: '', syncNotice: '反向定位失败：' + ((data && data.error) || '未知原因') })
            return
          }
          // SyncTeX 回的 file 可能是**同项目里的另一个 tex**（\input 进来的章节等）。
          // 以前只拿 line 去跳当前文件 → 跳到错位置还显示成功。现在按 file 切标签。
          var landed = relFromSynctexFile(target.root, data.file, state.files)
          if (landed && landed !== target.rel && /\.(tex|ltx|latex)$/i.test(landed)) {
            var line = data.line
            // 这个文件可能根本没打开过：openTab 会把它弹出来（用户 m03253：以前只会在
            // 已打开的 tex 之间来回滚）。openTab 返回时读盘内容已就位，但 CodeMirror
            // 还要一帧才 setDoc 完，所以下一帧再跳，120ms 补一次（同「打开 PDF 落回上次页」）。
            return openTab(target.root, landed).then(function () {
              var doJump = function () {
                if (editorBridge.jumpTo) jumpTo(line)
              }
              if (typeof requestAnimationFrame === 'function') requestAnimationFrame(doJump)
              else doJump()
              if (typeof setTimeout === 'function') setTimeout(doJump, 120)
              var ready = Boolean(editorBridge.jumpTo)
              patch({
                syncBusy: '',
                syncNotice: ready
                  ? ('PDF 第 ' + page + ' 页 → ' + landed + ' 第 ' + line + ' 行')
                  : ('定位到 ' + landed + ' 第 ' + line + ' 行，但编辑器还没就绪（再点一次）')
              })
            })
          }
          var ready = Boolean(editorBridge.jumpTo)
          if (ready) jumpTo(data.line)
          patch({
            syncBusy: '',
            syncNotice: ready
              ? ('PDF 第 ' + page + ' 页 → 源码第 ' + data.line + ' 行')
              : ('定位到源码第 ' + data.line + ' 行，但编辑器还没就绪（再点一次）')
          })
        }).catch(function (failure) {
          patch({ syncBusy: '', syncNotice: syncFailureText(failure, '先编译一次，再点 PDF 定位') })
        })
      }

      // 提纲浮层开着时，换文件要跟着换内容
      React.useEffect(function () {
        if (store.outlineOpen && store.activeId) loadOutline()
      }, [store.activeId])

      // 切回窗口时刷新工作区列表（用户可能在左侧新建/删除了工作区）
      React.useEffect(function () {
        if (!store.root) return undefined
        var onFocus = function () {
          loadWorkspaces()
          syncExternalChanges()   // 窗口隐藏期间漏掉的改动，回来立刻补一次
        }
        window.addEventListener('focus', onFocus)
        return function () { window.removeEventListener('focus', onFocus) }
      }, [store.root])

      /* ---------------- 文件树右键：新建 / 重命名 / 复制 / 粘贴 / 删除 ---------------- */

      /** 右键某个节点（或空白处，rel 为空串）→ 弹菜单。 */
      var openTreeMenu = function (node, event) {
        var rel = (node && node.rel) || ''
        patch({
          treeMenu: {
            x: event.clientX, y: event.clientY,
            rel: rel,
            kind: node ? (node.type === 'dir' ? 'dir' : 'file') : 'blank',
            name: node ? (node.name || rel) : ''
          }
        })
      }

      /** 执行完一个动作后统一收尾：关菜单 → 刷文件树 → 状态栏提示。 */
      var afterTreeOp = function (payload, okText) {
        patch({ treeMenu: null })
        return api(payload.endpoint, payload.body).then(function (value) {
          patch({ notice: okText, noticeOk: true, error: '' })
          return loadTree(store.root).then(function () { return value })
        }).catch(function (failure) {
          patch({ notice: '', error: describe(failure) })
          return undefined
        })
      }

      var dirOf = function (rel) {
        var cut = String(rel || '').lastIndexOf('/')
        return cut >= 0 ? rel.slice(0, cut + 1) : ''
      }

      // 注意：DSH 桌面版跑在 Electron 里，window.prompt 是**不支持**的（会直接抛
      // "prompt() is and will not be supported"），所以这里不用原生输入框，
      // 改成面板内自绘的一行输入（state.treePrompt），确认删除也自绘（state.treeConfirm）。
      var askTreeNewFile = function () {
        var menu = store.treeMenu
        if (!menu) return
        var base = menu.kind === 'dir' ? menu.rel + '/' : dirOf(menu.rel)
        patch({
          treeMenu: null,
          treePrompt: { title: '新建文件（在 ' + (base || '项目根目录') + '）', value: 'untitled.tex', base: base, action: 'new-file' }
        })
      }

      var askTreeNewDir = function () {
        var menu = store.treeMenu
        if (!menu) return
        var base = menu.kind === 'dir' ? menu.rel + '/' : dirOf(menu.rel)
        patch({
          treeMenu: null,
          treePrompt: { title: '新建文件夹（在 ' + (base || '项目根目录') + '）', value: 'figures', base: base, action: 'new-dir' }
        })
      }

      var askTreeRename = function () {
        var menu = store.treeMenu
        if (!menu || !menu.rel) return
        patch({
          treeMenu: null,
          treePrompt: { title: '重命名（项目内相对路径）', value: menu.rel, base: '', action: 'rename-path', from: menu.rel }
        })
      }

      /** 输入框回车 / 点确定：按 action 发对应端点。 */
      var submitTreePrompt = function () {
        var p = store.treePrompt
        if (!p) return
        var text = String(p.value || '').trim()
        if (!text) { patch({ treePrompt: null }); return }
        if (p.action === 'rename-path') {
          if (text === p.from) { patch({ treePrompt: null }); return }
          afterTreeOp({ endpoint: 'rename-path', body: { root: store.root, from: p.from, to: text } }, '已重命名为 ' + text)
          patch({ treePrompt: null })
          return
        }
        var rel = (p.base || '') + text.replace(/^\/+/, '')
        var endpoint = p.action === 'new-dir' ? 'new-dir' : 'new-file'
        patch({ treePrompt: null })
        afterTreeOp(
          { endpoint: endpoint, body: endpoint === 'new-dir' ? { root: store.root, path: rel } : { root: store.root, path: rel, content: '' } },
          (endpoint === 'new-dir' ? '已新建文件夹 ' : '已新建 ') + rel
        )
      }

      var treeCopy = function () {
        var menu = store.treeMenu
        if (!menu || !menu.rel) return
        patch({ treeMenu: null, treeClip: { root: store.root, rel: menu.rel, kind: menu.kind } })
        patch({ notice: '已复制 ' + menu.rel + '（右键目标文件夹 → 粘贴）', noticeOk: true })
      }

      var treePaste = function () {
        var menu = store.treeMenu
        var clip = store.treeClip
        if (!clip || clip.root !== store.root) { patch({ treeMenu: null }); return }
        var base = menu && menu.kind === 'dir' ? menu.rel + '/' : dirOf(menu ? menu.rel : '')
        var name = clip.rel.split('/').pop()
        var to = base + name
        if (to === clip.rel) { patch({ treeMenu: null, notice: '不能粘贴到原位置', noticeOk: false }); return }
        afterTreeOp({ endpoint: 'copy-path', body: { root: store.root, from: clip.rel, to: to } }, '已粘贴为 ' + to)
      }

      var askTreeDelete = function () {
        var menu = store.treeMenu
        if (!menu || !menu.rel) return
        patch({ treeMenu: null, treeConfirm: { rel: menu.rel, kind: menu.kind } })
      }

      var confirmTreeDelete = function () {
        var c = store.treeConfirm
        if (!c) return
        patch({ treeConfirm: null })
        afterTreeOp({ endpoint: 'remove-path', body: { root: store.root, path: c.rel } }, '已删除 ' + c.rel)
      }

      /* ---------------- PDF 目录（书签） ---------------- */

      /**
       * 打开 / 刷新当前 PDF 的目录。数据来自宿主 pdf-outline：
       * 解析 hyperref 的 .out（标题与层级）+ pdfinfo -dests（页码）。
       * 没有 .out 就返回空 —— 那就老实告诉用户「这份 PDF 没有可读目录」。
       */
      var openPdfOutline = function () {
        if (!store.pdfRel) return
        if (store.pdfOutlineOpen) { patch({ pdfOutlineOpen: false }); return }
        var root = state.pdfRoot
        var rel = state.pdfRel
        patch({ pdfOutlineOpen: true, pdfOutlineBusy: true, pdfOutline: [], pdfOutlineCollapsed: {}, pdfOutlineNotice: '' })
        api('pdf-outline', { root: root, path: rel }).then(function (data) {
          if (state.pdfRoot !== root || state.pdfRel !== rel) return
          var entries = (data && data.entries) || []
          patch({
            pdfOutlineBusy: false,
            pdfOutline: entries,
            // 每次都从「只露一级」开始：目录是给眼睛快速定位用的，一上来全展开就找不到章了
            pdfOutlineCollapsed: outlineInitialCollapsed(entries),
            pdfOutlineNotice: entries.length ? '' : '这份 PDF 没有目录（没找到同名的 .out 书签文件）'
          })
        }).catch(function (failure) {
          patch({ pdfOutlineBusy: false, pdfOutline: [], pdfOutlineNotice: describe(failure) })
        })
      }

      /** 点条目前的三角：展开 / 收起它的下级。 */
      var togglePdfOutlineFold = function (index) {
        var collapsed = Object.assign({}, store.pdfOutlineCollapsed)
        if (collapsed[index] === true) delete collapsed[index]
        else collapsed[index] = true
        patch({ pdfOutlineCollapsed: collapsed })
      }

      /** 目录头部的「全部展开 / 全部收起」。 */
      var setPdfOutlineAll = function (collapse) {
        patch({
          pdfOutlineCollapsed: collapse
            ? outlineAllCollapsed(store.pdfOutline)
            : outlineAllExpanded()
        })
      }

      var gotoPdfOutlinePage = function (page) {
        var target = clamp(Number(page) || 1, 1, Math.max(1, store.pdfPages || 1))
        patch({ pdfFocusPage: target, pdfViewPage: target, pane: 'pdf' })
        savePdfTab()
        patch({ pdfOutlineOpen: false })
      }

      var toggleDir = function (path) {
        var expanded = Object.assign({}, store.expanded)
        // 默认是折叠的（没记过 = 折），所以点一下就是「显式展开」
        expanded[path] = expanded[path] !== true
        patch({ expanded: expanded })
        persist()
      }

      var filtered = store.filter.trim()
        ? store.files.filter(function (file) { return file.rel.toLowerCase().indexOf(store.filter.trim().toLowerCase()) >= 0 })
        : null

      // 抽屉自适应尺寸：行数定高、最长文件名定宽；再按左栏实际可用高度夹一次
      var treeBox = treeAutoSize({
        tree: store.tree,
        expanded: store.expanded,
        files: store.files,
        filter: store.filter
      })
      var leftRect = leftRef.current ? leftRef.current.getBoundingClientRect() : null
      var leftRoom = leftRect && leftRect.height > 0 ? leftRect.height - 16 : 0
      if (leftRoom > 0 && treeBox.height > leftRoom) treeBox.height = Math.round(leftRoom)

      var treeContent = store.busy === 'tree'
        ? h('div', { style: Object.assign({}, S.hint, { padding: 4 }) }, '读取中…')
        : filtered
          ? (filtered.length
              ? filtered.map(function (file) {
                  return h('div', {
                    key: file.rel,
                    style: Object.assign({}, S.row, { paddingLeft: 6 }),
                    title: file.rel,
                    onClick: function () { openTab(store.root, file.rel) },
                    onContextMenu: function (event) {
                      event.preventDefault()
                      event.stopPropagation()
                      openTreeMenu({ rel: file.rel, name: file.rel.split('/').pop(), type: 'file' }, event)
                    }
                  }, (file.editable ? '·' : '▤'), file.rel)
                })
              : h('div', { style: Object.assign({}, S.hint, { padding: 4 }) }, '没有匹配的文件'))
          : store.tree && store.tree.children.length
            ? store.tree.children.map(function (child) {
                return h(TreeBranch, {
                  key: child.rel || child.name,
                  node: child,
                  depth: 0,
                  expanded: store.expanded,
                  activeRel: tab ? tab.rel : null,
                  onOpen: function (rel) { openTab(store.root, rel) },
                  onToggle: toggleDir,
                  onContext: openTreeMenu
                })
              })
            : h('div', { style: Object.assign({}, S.hint, { padding: 4, whiteSpace: 'pre-wrap' }) },
                store.root
                  ? (store.total > 0 ? '没有可显示的 .tex/.bib/.md/.pdf（另有 ' + store.skipped + ' 个其它文件）' : '这个目录是空的')
                  : '点顶栏「工作区…」切一个项目，或回「首页」用「打开文件夹…」（Ctrl+K）')

      return h('div', { style: Object.assign({}, S.root, { colorScheme: store.scheme }), 'data-moling': '1' },
        // 细滚动条（tex/pdf 交界处那条"粗分割线"其实就是默认滚动条）
        h('style', null, WORKBENCH_CSS),
        // 顶栏
        h('div', { style: S.bar },
          h('button', {
            style: Object.assign({}, S.btn, { display: 'inline-flex', alignItems: 'center', gap: 4 }),
            title: '返回启动页（最近打开的项目）',
            className: 'ml-home-btn',
            onClick: function () { patch({ view: 'welcome', treeOpen: false }) }
          }, toolbarIcon(['M2.6 7.4 8 2.8l5.4 4.6', 'M4.2 6.6v6.2a.9.9 0 0 0 .9.9h5.8a.9.9 0 0 0 .9-.9V6.6']), '首页'),
          h('select', {
            // 顶栏下拉也统一到 24px 外高（S.select 本身还给右栏头部用，不改它）
            style: Object.assign({}, S.select, { boxSizing: 'border-box', height: 24, padding: '0 6px' }),
            value: store.root,
            title: store.root || '选择工作区',
            onChange: function (event) {
              var next = event.target.value
              if (next) openRootFolder(next)
            }
          },
            h('option', { value: '' }, '工作区…'),
            store.workspaces.map(function (workspace) {
              return h('option', { key: workspace.path, value: workspace.path }, (workspace.title || workspace.path))
            })
          ),
          // 分组一：树 + 提纲（都是编辑区左侧的浮层，开一个关另一个）
          h('span', { style: Object.assign({}, S.btnGroup, S.btnGroupBlue), 'data-btn-group': 'view' },
            h('button', {
              style: toggleBtnStyle(store.treeOpen, true),
              className: 'ml-tree-btn',
              title: '文件树（浮在编辑区上）',
              onClick: function () {
                var next = !store.treeOpen
                // 文件树和提纲都浮在编辑区左侧，同时开会打架 → 开一个关另一个
                patch(next ? { treeOpen: true, outlineOpen: false } : { treeOpen: false })
                if (next && !store.tree && store.root) loadTree(store.root)
              }
            }, toolbarIcon([
              // 文件夹 + 里面几条线（树）
              'M2.2 4.4a1 1 0 0 1 1-1h2.5l1.3 1.4h5.6a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1z',
              'M4.6 8.2h6.4', 'M4.6 10.6h4.2'
            ])),
            h('span', { style: S.btnSep, 'data-btn-sep': '1' }),
            h('button', {
              style: toggleBtnStyle(store.outlineOpen, true),
              className: 'ml-outline-btn',
              disabled: !tab,
              title: '显示当前 tex 的标题提纲（左下角浮出）',
              onClick: function () {
                var next = !store.outlineOpen
                patch(next ? { outlineOpen: true, treeOpen: false } : { outlineOpen: false })
                if (next) loadOutline()
              }
            }, toolbarIcon([
              // 三根长短不一的横线（大纲）
              'M2.6 3.8h10.8', 'M4.4 7.2h9', 'M6.2 10.6h7.2', 'M8 13.2h5.4'
            ]))),
          // 分组二：换行 / 保存 / 新建（编辑相关的小动作；日志/PDF 切换在底部状态栏最右）
          h('span', { style: Object.assign({}, S.btnGroup, S.btnGroupAmber), 'data-btn-group': 'edit' },
            h('button', {
              style: toggleBtnStyle(store.wrap, true),
              className: 'ml-wrap-btn',
              title: store.wrap ? '软换行：开（点一下关掉，长行改为横向滚动）' : '软换行：关（点一下打开）',
              onClick: function () { patch({ wrap: !store.wrap }); persist() }
            }, toolbarIcon(['M2.4 4.2h11.2', 'M2.4 8h8.4a2 2 0 0 1 0 4H8', 'M9.6 10.6 8 12.2l1.6 1.6'])),
            h('span', { style: S.btnSep, 'data-btn-sep': '1' }),
            // 保存：分体按钮 —— 左边点一下立刻存（Ctrl+S 同效），右边小三角切「手动 / 自动」。
            // 三角与文字共用同一圈边框（边框挂在 saveSplitWrap 上，里面的按钮不再自带边框）。
            h('span', {
              style: Object.assign({}, S.saveSplitWrap, store.saveMode === 'auto' ? { borderColor: C.accent } : null)
            },
              h('button', {
                style: Object.assign({}, S.btnFlat, {
                  border: 0,
                  borderRadius: '5px 0 0 5px'
                }, store.saveMode === 'auto' ? { color: C.accent } : null),
                title: '保存当前 tex（Ctrl+S）。右边小三角切换 手动保存 / 自动保存',
                onClick: function () { if (tab) saveTab(tab.id) }
              }, store.saveMode === 'auto' ? '自动保存' : '手动保存'),
              h('button', {
                style: Object.assign({}, S.saveCaret, store.saveMenu ? S.splitCaretOn : null),
                title: '切换保存方式：手动保存 / 自动保存',
                onClick: function (event) {
                  event.stopPropagation()
                  patch({ saveMenu: !store.saveMenu, compileMenu: false })
                }
              }, '▾'),
              store.saveMenu
                ? h('div', {
                    style: S.saveMenu,
                    onMouseDown: function (event) { event.stopPropagation() }
                  }, SAVE_MODES.map(function (pair) {
                    return h('div', {
                      key: pair[0],
                      style: Object.assign({}, S.splitMenuItem, store.saveMode === pair[0] ? S.splitMenuItemOn : null),
                      onClick: function () {
                        var next = pair[0]
                        patch({ saveMode: next, saveMenu: false })
                        persist()
                        // 刚切到自动 + 当前有未保存改动 → 立刻存一次，别等下一次编辑
                        var live = activeTab()
                        if (next === 'auto' && live && tabHasUnsavedChanges(live)) saveTab(live.id)
                      }
                    }, (store.saveMode === pair[0] ? '✓ ' : '') + pair[1])
                  }))
                : null),
            h('span', { style: S.btnSep, 'data-btn-sep': '1' }),
            h('button', {
              style: Object.assign({}, S.btnIcon, store.busy === 'new' ? S.dimmed : null),
              className: 'ml-new-btn',
              disabled: store.busy === 'new',
              title: '在当前项目里新建一个 .tex（ctexart 骨架），Ctrl+N',
              onClick: function () { newDocument() }
            }, toolbarIcon(['M9.4 2.6H4.4a1 1 0 0 0-1 1v8.8a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.8z', 'M9.4 2.6v3.2h3.2', 'M8 9.4v3.4', 'M6.3 11.1h3.4'])),
            h('span', { style: S.btnSep, 'data-btn-sep': '1' }),
            // 「自编」：自动编译开关（保存 / 外部同步之后自动编一次）
            h('button', {
              style: toggleBtnStyle(store.autoCompile, true),
              className: 'ml-autocompile-btn',
              title: store.autoCompile
                ? '自动编译已开：保存或大模型改完文件后自动编一次（点一下关掉）'
                : '自动编译已关：点一下开启，保存 / 外部改动后自动编一次',
              onClick: function () {
                var next = store.autoCompile !== true
                if (!next && autoCompileTimer) { clearTimeout(autoCompileTimer); autoCompileTimer = null }
                patch({
                  autoCompile: next,
                  notice: next ? '自动编译已开启：保存或外部改动后自动编一次' : '自动编译已关闭',
                  noticeOk: true
                })
                persist()
              }
            }, toolbarIcon(['M8.8 2.4 4 9.4h3.4l-.9 4.2L11.8 6.8H8.4z']))),
          // 投屏：单独一个区（用户 2026-11-19：挨着「自编」，但不并进橙底那组）
          h('span', { style: Object.assign({}, S.btnGroup, S.btnGroupPlain), 'data-btn-group': 'present' },
            h('button', {
              style: toggleBtnStyle(store.presentOn, true),
              className: 'ml-present-fab',
              disabled: !store.pdfRel || !store.pdfPages,
              title: store.presentOn
                ? '正在投屏放映（点一下结束放映）'
                : '投屏讲解：观众屏只显示当前页，本屏显示当前页 + 下一页 + 讲稿（Esc 退出）',
              onClick: function () { openPresent() }
            }, toolbarIcon([
              // 显示器 / 电视机：屏幕 + 底座支脚
              'M3.4 4.4h9.2a1.3 1.3 0 0 1 1.3 1.3v5.2a1.3 1.3 0 0 1-1.3 1.3H3.4a1.3 1.3 0 0 1-1.3-1.3V5.7a1.3 1.3 0 0 1 1.3-1.3z',
              'M8 12.2v1.5',
              'M6.1 13.7h3.8'
            ]))),
          // 布局（用户 2026-12-02）：仅编辑器 / 仅 PDF / 拆分视图。
          // 单独一组灰底；按钮内是「三分栏」小图标，点开是下拉菜单。
          h('span', {
            style: Object.assign({}, S.btnGroup, S.btnGroupPlain, { position: 'relative' }),
            'data-btn-group': 'layout'
          },
            h('button', {
              style: toggleBtnStyle(store.layoutMenu, true),
              className: 'ml-layout-btn',
              title: '布局：拆分视图 / 仅编辑器 / 仅 PDF（当前：'
                + (store.layoutMode === 'editor' ? '仅编辑器' : (store.layoutMode === 'pdf' ? '仅 PDF' : '拆分视图')) + '）',
              onClick: function (event) {
                event.stopPropagation()
                patch({ layoutMenu: !store.layoutMenu, compileMenu: false, saveMenu: false })
              }
            }, toolbarIcon([
              'M2.2 3.4h11.6a1 1 0 0 1 1 1v7.2a1 1 0 0 1-1 1H2.2a1 1 0 0 1-1-1V4.4a1 1 0 0 1 1-1z',
              'M6.4 3.4v9.2'
            ])),
            store.layoutMenu
              ? h('div', {
                  style: S.layoutMenu,
                  className: 'ml-layout-menu',
                  onMouseDown: function (event) { event.stopPropagation() }
                }, [
                  { key: 'split', label: '拆分视图', hint: '编辑器和 PDF 同时显示' },
                  { key: 'editor', label: '仅编辑器', hint: '只看 tex，PDF 收起' },
                  { key: 'pdf', label: '仅 PDF', hint: '只看 PDF，编辑器收起' }
                ].map(function (item) {
                  return h('div', {
                    key: item.key,
                    style: Object.assign({}, S.layoutItem, store.layoutMode === item.key ? S.layoutItemOn : null),
                    className: 'ml-layout-item',
                    title: item.hint,
                    onClick: function () {
                      // 切到「仅编辑器」时 GIT 那一列本来就看不到 → 顺手收起，
                      // 免得用户以为面板还开着（用户 2026-12-02 要求两者交互一致）
                      if (item.key === 'editor') patch({ layoutMode: 'editor', layoutMenu: false, gitOpen: false })
                      else patch({ layoutMode: item.key, layoutMenu: false })
                      persist()
                    }
                  }, (store.layoutMode === item.key ? '✓ ' : '') + item.label)
                }))
              : null),
          // Git：红色文字按钮，放在投屏旁边（用户 2026-12-01 指定位置与配色）。
          // 只保留**一个**圆角矩形（就是按钮本身）：外面不再套灰色分组底。
          // 开/关状态（用户 2026-12-01 追加要求，参照顶栏换行按钮那种两态观感）：
          //   开 = GIT 字样外面多一圈**白色线框**；关 = 白框消失（红底始终在，认得出是入口）。
          h('button', {
            style: Object.assign({}, S.btn, {
              // 外高 24 与顶栏其它按钮一致（其它按钮也在 24px 这一档）
              boxSizing: 'border-box', height: 24, display: 'inline-flex',
              alignItems: 'center', justifyContent: 'center',
              backgroundColor: 'rgba(224,108,90,0.20)',
              backgroundImage: 'linear-gradient(color-mix(in srgb, ' + C.err + ' 26%, transparent), color-mix(in srgb, ' + C.err + ' 26%, transparent))',
              border: '1px solid rgba(224,108,90,0.78)',
              color: '#ff9d8f',
              fontWeight: 700,
              letterSpacing: 0.4,
              padding: '0 6px'
            }),
            className: store.gitOpen ? 'ml-git-btn ml-git-btn-on' : 'ml-git-btn',
            title: store.gitOpen
              ? 'Git 面板已打开（点一下收起）'
              : (store.layoutMode === 'editor'
                  ? 'Git：改动痕迹 / 提交·同步 / 提交历史（仅编辑器布局下会先切回拆分视图）'
                  : 'Git：改动痕迹 / 推送·同步 / 提交历史（点一下从右侧滑出）'),
            onClick: function () { toggleGitPanel() }
          },
            // 白框只包住 GIT 三个字母（不是整个按钮），跟「换行」那种「开着才描一圈」的观感一致
            h('span', {
              className: 'ml-git-btn-frame',
              style: store.gitOpen
                ? {
                    border: '1px solid #ffffff', borderRadius: 4,
                    padding: '0 5px', lineHeight: '14px', display: 'inline-block'
                  }
                : { padding: '0 5px', lineHeight: '14px', display: 'inline-block', border: '1px solid transparent' }
            }, 'GIT')),
          h('span', { style: S.spacer }),
          // 连接状态：项目是否已在左侧 DSH 工作区里打开（点一下连接/刷新）
          h('span', {
            style: Object.assign({}, S.linkPill, {
              color: connection.state === 'linked' ? C.ok : (connection.state === 'conflict' ? C.warn : C.sub),
              borderColor: connection.state === 'linked' ? C.ok : (connection.state === 'conflict' ? C.warn : C.line)
            }),
            title: connection.detail || '',
            onClick: function () {
              syncExternalChanges()   // 手动补一次同步（轮询万一没跑起来也能靠这一下）
              if (connection.state === 'linked') loadWorkspaces()
              else connectWorkspace()
            }
          },
            h('span', {
              style: Object.assign({}, S.linkDot, {
                background: connection.state === 'linked' ? C.ok : (connection.state === 'conflict' ? C.warn : C.idle)
              })
            }),
            connection.text),
          // 编译：一整块分体按钮 —— 左边 3/4 是「编译」（点一下就用当前方式编译），
          // 右边 1/4 是小三角，点开才列出四种方式（只切换方式，不触发编译）。
          h('span', { style: S.splitWrap },
            h('button', {
              // 编译中不再是死灰按钮：变成可点的「取消」，顺带显示已用秒数与当前步骤
              style: Object.assign({}, S.splitMain, !tab ? S.dimmed : null,
                store.busy === 'compile' ? { border: '1px solid ' + C.err, color: C.err } : null),
              disabled: !tab,
              title: store.busy === 'compile'
                ? ('取消编译' + (compileProgressText(store) ? '（' + compileProgressText(store) + '）' : ''))
                : '点一下按「' + compileModeLabel(store.mode) + '」编译（F5 同效）；右边小三角改方式',
              onClick: compileActive
            }, store.busy === 'compile' ? ('取消' + (compileProgressText(store) ? ' · ' + compileProgressText(store) : '')) : compileModeLabel(store.mode)),
            h('button', {
              style: Object.assign({}, S.splitCaret, store.compileMenu ? S.splitCaretOn : null),
              title: '选择编译方式',
              onClick: function (event) {
                event.stopPropagation()
                patch({ compileMenu: !store.compileMenu, saveMenu: false })
              }
            }, '▾'),
            store.compileMenu
              ? h('div', {
                  style: S.splitMenu,
                  onMouseDown: function (event) { event.stopPropagation() }
                }, COMPILE_MODES.map(function (pair) {
                  return h('div', {
                    key: pair[0],
                    style: Object.assign({}, S.splitMenuItem, store.mode === pair[0] ? S.splitMenuItemOn : null),
                    title: pair[1],
                    onClick: function () {
                      patch({ mode: normalizeCompileMode(pair[0]), compileMenu: false })
                      persist()
                    }
                  }, (store.mode === pair[0] ? '✓ ' : '') + pair[1])
                }))
              : null)
        ),

        // 左右两栏：左边 tex，右边 pdf/日志（中间分隔条可拖动）
        h('div', { style: S.body, ref: bodyRef },
          h('div', { style: Object.assign({}, S.left, {
            // 仅 PDF：编辑器整块不显示；其余：占掉 PDF 之外的可用宽
            display: store.layoutMode === 'pdf' ? 'none' : 'flex',
            width: store.layoutMode === 'editor'
              ? 'var(--ml-avail)'
              : 'calc(var(--ml-avail) * ' + (1 - store.split).toFixed(4) + ')'
          }), ref: leftRef },
            // 标签条：左边夹住所有标签（不滚动、没有滚动条），右边是「…」按钮，
            // 只在有标签放不下时才出现（用户 2026-12-07 要求）。
            h('div', { style: S.tabsShell, className: 'ml-tabs-shell' },
              h('div', { style: S.tabsClip, className: 'ml-tabs-clip', ref: tabsClipRef },
                store.tabs.length === 0
                  ? h('span', { style: Object.assign({}, S.hint, { padding: '2px 4px' }) }, '未打开文件')
                  : h('div', {
                      style: S.tabsRow, className: 'ml-tabs-row', ref: tabsRowRef,
                      onDragOver: onTabDragOver
                    },
                      store.tabs.map(function (item, index) {
                        return h('span', {
                          key: item.id,
                          'data-tab-id': item.id,
                          draggable: true,
                          style: Object.assign({}, S.tab, item.id === store.activeId ? S.tabOn : null, index === dragOverIdx ? S.tabDragOver : null),
                          title: item.root + '\\' + item.rel,
                          onClick: function () { patch({ activeId: item.id }); persist(); rememberOpenTabs() },
                          onDragStart: function (event) { onTabDragStart(event, item) },
                          onDragEnd: onTabDragEnd,
                          onDrop: onTabDrop
                        },
                          h('span', { style: S.tabName, className: 'ml-tab-name' }, item.name),
                          item.dirty ? h('span', { style: S.tabDirty, className: 'ml-tab-dirty' }, '●') : null,
                          h('span', { style: S.tabClose, onClick: function (event) { event.stopPropagation(); closeTab(item.id) } }, '×'))
                      }))
              ),
              tabsHidden
                ? h('span', {
                    style: S.tabsMoreWrap,
                    // 弹窗自己的点击不要传到 document，否则刚开就被关了
                    onMouseDown: function (event) { event.stopPropagation() }
                  },
                    h('button', {
                      style: Object.assign({}, S.tabsMore, tabsMenuOpen ? S.tabsMoreOn : null),
                      className: 'ml-tabs-more',
                      title: '还有 ' + tabsHidden.split(',').length + ' 个文档没显示全：点开列表选择',
                      onClick: function (event) {
                        event.stopPropagation()
                        setTabsMenuOpen(!tabsMenuOpen)
                      }
                    }, '…'),
                    tabsMenuOpen
                      ? h('div', { style: S.tabsMenu, className: 'ml-tabs-menu' },
                          store.tabs
                            .filter(function (item) { return tabsHidden.split(',').indexOf(String(item.id)) >= 0 })
                            .map(function (item) {
                              return h('div', {
                                key: item.id,
                                style: Object.assign({}, S.tabsMenuItem, item.id === store.activeId ? S.tabsMenuItemOn : null),
                                className: 'ml-tabs-menu-item',
                                title: item.root + '\\' + item.rel,
                                onClick: function () {
                                  setTabsMenuOpen(false)
                                  patch({ activeId: item.id })
                                  persist()
                                  rememberOpenTabs()
                                  // 选中的是滚出视野的那个 → 顺手滚回来，免得「点了但看不到」
                                  setTimeout(function () { revealTab(item.id); measureTabOverflow() }, 0)
                                }
                              }, item.name + (item.dirty ? ' ●' : ''))
                            }))
                      : null)
                : null
            ),
            h('div', { style: S.editorWrap, className: 'ml-editor' },
              h(EditorArea, { tab: tab, store: store, onMenu: openMenu }),
              // 注释 + 查找两颗图标：套在同一个毛玻璃悬浮块里（用户 2026-11-15：
              // 位置不变，只加毛玻璃矩形块）。
              h('div', { style: S.fabBar, className: 'ml-fab-bar' },
                h('button', {
                  style: Object.assign({}, S.fabIcon, S.commentFabOff),
                  className: 'ml-comment-fab',
                  disabled: !tab,
                  title: '注释 / 取消注释（选中行加 %）',
                  onClick: function () { toggleComment() }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.5,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('path', { d: 'M3.2 3.2h9.6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7.4L4.6 13.6v-2.4H3.2a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z' }),
                  h('path', { d: 'M6.1 5.4l3.8 4.2' }),
                  h('circle', { cx: 5.9, cy: 5.4, r: 0.9 }),
                  h('circle', { cx: 10.1, cy: 9.6, r: 0.9 }))),
                // 撤销：走编辑器桥的 run('undo')，CodeMirror 与回退 textarea 两条路都接上
                h('button', {
                  style: Object.assign({}, S.fabIcon, S.commentFabOff),
                  className: 'ml-undo-fab',
                  disabled: !tab,
                  title: '撤销（Ctrl+Z）',
                  onClick: function () { if (editorBridge.run) editorBridge.run('undo') }
                }, h('svg', {
                  width: 14, height: 14, viewBox: '0 0 24 24',
                  fill: 'currentColor'
                },
                  h('path', { d: 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z' }))),
                // 重做：与撤销成对，放注释按钮旁边（用户指定悬浮块内、注释旁）
                h('button', {
                  style: Object.assign({}, S.fabIcon, S.commentFabOff),
                  className: 'ml-redo-fab',
                  disabled: !tab,
                  title: '重做（Ctrl+Y）',
                  onClick: function () { if (editorBridge.run) editorBridge.run('redo') }
                }, h('svg', {
                  width: 14, height: 14, viewBox: '0 0 24 24',
                  fill: 'currentColor'
                },
                  h('path', { d: 'M18.4 10.6C16.55 8.99 14.15 8 11.5 8c-4.65 0-8.58 3.03-9.96 7.22L3.9 16c1.06-3.19 4.05-5.5 7.6-5.5 1.95 0 3.73.72 5.12 1.88L13 16h9V7l-3.6 3.6z' }))),
                // markdown 的「编辑 / 预览」切换：只在 .md 标签上出现，
                // 位置紧挨注释按钮（用户 2026-11-19 指定放注释旁边）。
                isMarkdownTab(tab)
                  ? h('button', {
                      style: Object.assign({}, S.fabIcon, tab.mdPreview ? S.commentFabOn : S.commentFabOff),
                      className: 'ml-md-toggle',
                      title: tab.mdPreview ? '切回源码编辑（Ctrl+E）' : '渲染预览（Ctrl+E）',
                      onClick: function () { toggleMarkdownPreview(tab.id) }
                    }, h('svg', {
                      width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                      stroke: 'currentColor', strokeWidth: 1.5,
                      strokeLinecap: 'round', strokeLinejoin: 'round'
                    },
                      tab.mdPreview
                        // 预览态：画笔（点它回到编辑）
                        ? h('path', { d: 'M2.6 13.4l3.3-.7 6.6-6.6a1.6 1.6 0 0 0-2.3-2.3L3.6 10.4z' })
                        // 编辑态：眼睛（点它看渲染结果）
                        : [h('path', { d: 'M1.6 8s2.4-4 6.4-4 6.4 4 6.4 4-2.4 4-6.4 4S1.6 8 1.6 8z' }),
                           h('circle', { cx: 8, cy: 8, r: 1.9 })]))
                  : null,
                // 放大镜：搜索框的显示入口（Ctrl+F 同效）。
                // 用户 2026-11-15：「查找按钮就不放进顶部菜单栏了，挪至 tex 预览区域
                // 右上角，用一个放大镜 logo 替换」—— 所以这里不用文字按钮。
                h('button', {
                  style: Object.assign({}, S.fabIcon, store.searchOpen ? S.searchFabOn : S.searchFabOff),
                  className: 'ml-search-fab',
                  disabled: !tab,
                  title: '查找 / 替换（Ctrl+F 查找，Ctrl+H 替换）',
                  onClick: function () {
                    if (store.searchOpen) closeSearch()
                    else openSearch('find')
                  }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.6,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('circle', { cx: 7, cy: 7, r: 4.5 }),
                  h('line', { x1: 10.5, y1: 10.5, x2: 14, y2: 14 }))),
                // 全项目搜索：放大镜里带个「全」字太挤，用文件夹 + 放大镜的组合图标
                h('button', {
                  style: Object.assign({}, S.fabIcon, store.projSearchOpen ? S.searchFabOn : S.searchFabOff),
                  className: 'ml-projsearch-fab',
                  disabled: !store.root,
                  title: '全项目搜索（Ctrl+Shift+F）',
                  onClick: function () {
                    if (store.projSearchOpen) closeProjectSearch()
                    else openProjectSearch()
                  }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.5,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('path', { d: 'M2 4.2h4.3l1.2 1.4h6.5v7.2a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z' }),
                  h('circle', { cx: 8, cy: 9, r: 2.1 }),
                  h('line', { x1: 9.6, y1: 10.6, x2: 11.2, y2: 12.2 }))),
                // 整理全文缩进：按 LaTeX 环境层级与列表层级把全文缩进重排一遍。
                // 用户 2026-11-28：「把整理全文缩进、表格 & 对齐写入 tex 右上角菜单栏，logo 指代」
                h('button', {
                  style: Object.assign({}, S.fabIcon, S.commentFabOff),
                  className: 'ml-indent-all-fab',
                  disabled: !tab,
                  title: '整理全文缩进（按 LaTeX 环境层级重排）',
                  onClick: function () {
                    indentWholeDocument()
                  }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.5,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('line', { x1: 6, y1: 3.5, x2: 14, y2: 3.5 }),
                  h('line', { x1: 9, y1: 8, x2: 14, y2: 8 }),
                  h('line', { x1: 6, y1: 12.5, x2: 14, y2: 12.5 }),
                  h('path', { d: 'M2 2.2v11.6' }))),
                // 表格 & 对齐：把光标所在 tabular 的 & 列按最宽单元格对齐。
                h('button', {
                  style: Object.assign({}, S.fabIcon, S.commentFabOff),
                  className: 'ml-align-table-fab',
                  disabled: !tab,
                  title: '表格 & 对齐（tabular / tabularx 按列对齐）',
                  onClick: function () {
                    alignTableSelection()
                  }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.5,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('rect', { x: 1.8, y: 2.5, width: 12.4, height: 11, rx: 1.2 }),
                  h('line', { x1: 1.8, y1: 6.4, x2: 14.2, y2: 6.4 }),
                  h('line', { x1: 1.8, y1: 10.2, x2: 14.2, y2: 10.2 }),
                  h('line', { x1: 6.4, y1: 2.5, x2: 6.4, y2: 13.5 }))),
                // 引用检查（A 组，2026-11-30）：跨文件扫 \ref / \cite，列出缺定义与缺文献
                h('button', {
                  style: Object.assign({}, S.fabIcon, store.toolBoxOpen ? S.searchFabOn : S.commentFabOff),
                  className: 'ml-toolbox-fab',
                  title: '引用检查（\\ref 缺定义 / \\cite 缺文献 / 文献库未引用）',
                  onClick: function () {
                    if (store.toolBoxOpen) closeToolBox()
                    else openToolBox()
                  }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.5,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('rect', { x: 1.8, y: 2.6, width: 12.4, height: 10.8, rx: 1.4 }),
                  h('line', { x1: 6.6, y1: 2.6, x2: 6.6, y2: 13.4 }),
                  h('line', { x1: 6.6, y1: 6.2, x2: 14.2, y2: 6.2 }),
                  h('line', { x1: 6.6, y1: 9.8, x2: 14.2, y2: 9.8 }))),
                // 公式实时预览（新增）：光标停在 $…$ / \[ \] / equation 里就浮卡片。
                h('button', {
                  style: Object.assign({}, S.fabIcon, store.mathPreviewOpen ? S.searchFabOn : S.commentFabOff),
                  className: 'ml-math-fab',
                  disabled: !tab,
                  title: store.mathPreviewOpen ? '公式实时预览：开（点一下关掉）' : '公式实时预览：关（光标停在公式里自动显示）',
                  onClick: function () { toggleMathPreview() }
                }, h('svg', {
                  width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none',
                  stroke: 'currentColor', strokeWidth: 1.5,
                  strokeLinecap: 'round', strokeLinejoin: 'round'
                },
                  h('path', { d: 'M11.6 2.6H4.4l3.3 5.4-3.3 5.4h7.2' }),
                  h('line', { x1: 9.2, y1: 11.4, x2: 13.2, y2: 11.4 })))),
              // 查找 / 替换浮层：贴编辑区右上角（Ctrl+F / Ctrl+H 打开）
              store.searchOpen ? h(SearchPanel, { store: store }) : null,
              // 全项目搜索浮层（Ctrl+Shift+F / 文件夹放大镜图标）
              store.projSearchOpen ? h(ProjectSearchPanel, { store: store }) : null,
              // 引用检查浮层
              store.toolBoxOpen ? h(ToolBoxPanel, { store: store, tab: tab }) : null,
              // 公式实时预览卡片：右下角（只读 store.mathPreviewSrc）
              h(MathPreviewPanel, { store: store })),

            // 「提纲」浮层：从编辑区左下角浮出，点标题跳到对应源码行
            store.outlineOpen
              ? h('div', { style: S.outlinePanel },
                  h('div', { style: S.outlineHead },
                    h('span', { style: { fontWeight: 500 } }, '文件大纲'),
                    store.outline && store.outline.sections
                      ? h('span', { style: { color: C.sub, fontSize: 10.5 } }, store.outline.sections.length + ' 节')
                      : null,
                    h('span', { style: S.spacer }),
                    h('span', {
                      style: S.tabClose,
                      title: '关闭',
                      onClick: function () { patch({ outlineOpen: false }) }
                    }, '×')),
                  h('div', { style: S.outlineList },
                    store.outlineBusy === 'outline'
                      ? h('div', { style: Object.assign({}, S.hint, { padding: 8 }) }, '解析中…')
                      : (store.outline && store.outline.sections && store.outline.sections.length
                        ? store.outline.sections.map(function (item, index) {
                            return h('div', {
                              key: index,
                              style: Object.assign({}, S.outlineItem, { paddingLeft: 8 + (Math.max(1, item.level) - 1) * 10 }),
                              title: '\\' + item.command + ' · 第 ' + item.line + ' 行',
                              onClick: function () { jumpTo(item.line) }
                            },
                              h('span', { style: S.outlineTitle }, item.title || '(无标题)'),
                              h('span', { style: S.outlineNum }, item.line))
                          })
                        : h('div', { style: Object.assign({}, S.hint, { padding: 8 }) },
                            store.outline ? '这个文件里没有 \\section 之类的章节命令' : '点「文件大纲」读取')))
                )
              : null,

            // 悬浮文件树（右边框可拖动；尺寸自适应，拖过之后记像素宽）
            store.treeOpen
              ? h('div', { style: S.overlay },
                  h('div', {
                    style: Object.assign({}, S.drawer, {
                      width: (store.treeW > 0 ? store.treeW : treeBox.width) + 'px',
                      height: treeBox.height + 'px',
                      // 空目录/读取中时别缩成一条缝，至少留两行位置给提示文字
                      minHeight: (TREE_HEAD_H + TREE_LIST_PAD + TREE_ROW_H * 2) + 'px',
                      // 文件多到装不下时才让列表内部滚动，抽屉本身不超出编辑区
                      maxWidth: 'calc(100% - 16px)',
                      maxHeight: 'calc(100% - 16px)'
                    })
                  },
                    h('div', { style: S.drawerHead },
                      h('span', { style: { fontWeight: 500 } }, '文件'),
                      store.files.length
                        ? h('span', { style: { color: C.sub, fontSize: 10.5 } }, store.files.length + ' 个')
                        : null,
                      h('input', {
                        style: Object.assign({}, S.input, {
                          flex: 1, minWidth: 0, width: 'auto', padding: '1px 6px', fontSize: 11
                        }),
                        placeholder: '过滤…',
                        value: store.filter,
                        autoFocus: true,
                        onChange: function (event) { patch({ filter: event.target.value }) }
                      }),
                      h('span', {
                        style: S.tabClose,
                        title: '关闭',
                        onClick: function () { patch({ treeOpen: false }) }
                      }, '×')
                    ),
                    // 空白处右键 = 在项目根目录新建（用户 2026-11-19：文件树要能右键操作）
                    h('div', {
                      style: S.drawerList,
                      title: '右键：新建 / 重命名 / 复制 / 粘贴 / 删除',
                      onContextMenu: function (event) {
                        if (event.target !== event.currentTarget && !event.currentTarget.contains(event.target)) return
                        event.preventDefault()
                        openTreeMenu(null, event)
                      }
                    }, treeContent),
                    store.truncated ? h('div', { style: Object.assign({}, S.hint, { padding: '0 8px 6px' }) }, '文件过多，已截断') : null,
                    h('div', {
                      style: S.hsplit,
                      onMouseDown: startTreeDrag,
                      onDoubleClick: function () { patch({ treeW: 0 }); persist() },
                      title: '拖动调整宽度（双击恢复自适应）'
                    })
                  ),
                  h('div', { style: S.backdrop, onClick: function () { patch({ treeOpen: false }) } })
                )
              : null
          ),

          // 可拖动的左右分隔条
          // tex | pdf 分隔条：仅编辑器（没 PDF）时没有意义，隐藏；其余（含仅 PDF 的左侧边界）保留
          h('div', { style: Object.assign({}, S.vsplit, store.layoutMode === 'editor' ? { display: 'none' } : null), onMouseDown: startSplitDrag, title: '拖动调整 tex / pdf 宽度' }),

          // 右半边（v1.1.12）：pdf 预览 | git，两列并排；git 关着时整列不占位。
          // PDF 那列保持原来的宽度逻辑（比例 split），git 列固定 280px（窄窗自动收）。
          // 三块直接用 flex 排：left | pdf | git（git 关着就两列），
          // 每块宽度都按「可用宽 = 100% − git 宽」来算，所以三种布局 + GIT 停靠都能拖（用户 2026-12-02）。
          // 下面这个 IIFE 只算宽度，不产生 DOM。
          h('div', { style: (function () {
            var gitPx = store.gitOpen ? (Number(store.gitW) > 0 ? Number(store.gitW) : 280) : 0
            var avail = 'calc(100% - ' + gitPx + 'px)'
            return { display: 'contents', '--ml-avail': avail }
          })() },            h('div', { style: Object.assign({}, S.right, {
              flex: 'none', minWidth: 0, borderLeft: 'none',
              // 宽度：仅 PDF 时吃掉「可用宽」（=100%−git）；其余按分栏比例；仅编辑器时 PDF 整块不显示
              display: store.layoutMode === 'editor' ? 'none' : 'flex',
              width: store.layoutMode === 'pdf'
                ? 'var(--ml-avail)'
                : 'calc(var(--ml-avail) * ' + store.split.toFixed(4) + ')'
            }) },
            // PDF 顶部：和左边 tex 一样的标签条（可多开、可关；用户 2026-11-19）
            h('div', { style: S.tabsBar, className: 'ml-pdf-tabs' },
              state.pdfTabs.length === 0
                ? h('span', { style: Object.assign({}, S.hint, { padding: '2px 4px' }) }, '未打开 PDF')
                : state.pdfTabs.map(function (item) {
                    var on = item.id === store.activePdfId
                    return h('span', {
                      key: item.id,
                      style: Object.assign({}, S.tab, on ? S.tabOn : null),
                      title: item.root + '\\' + item.rel,
                      onClick: function () { activatePdfTab(item.id) }
                    },
                      String(item.rel || '').split('/').pop() + (item.pages ? '' : ' …'),
                      h('span', { style: S.tabClose, onClick: function (event) { event.stopPropagation(); closePdfTab(item.id) } }, '×'))
                  })),
            // 悬浮工具栏：从右栏顶栏搬出来的（引擎 / 清理 / 缩放 / 适应 / 页数），
            // 位置对齐 tex 的搜索浮层（右上角），所以编辑区和 PDF 区看起来是同一条线。
            h('div', { style: S.pdfTools, className: 'ml-pdf-tools' },
              // 引擎下拉保留文字（select 本来就窄，换成图标反而认不出）；其余全改图标，
              // 窄窗摆不下时横向滚也不换行（用户 2026-11-19：换行后溢出悬浮块很难看）
              h('select', { style: Object.assign({}, S.select, { height: 24, flex: '0 0 auto' }), value: store.engine, title: '编译引擎', onChange: function (event) { patch({ engine: event.target.value }); persist() } },
                ['auto', 'xelatex', 'pdflatex', 'lualatex', 'latexmk'].map(function (name) {
                  return h('option', { key: name, value: name }, name)
                })),
              // 清理辅助文件：扫帚
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, !tab ? S.pdfToolBtnOff : null),
                disabled: !tab,
                title: '清理辅助文件（.aux / .log / .toc …）',
                onClick: cleanActive
              }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
                h('path', { d: 'M9.4 2.6l3.9 3.9' }),
                h('path', { d: 'M11.6 4.8L5.3 11.1a1.6 1.6 0 0 1-2.3 0l-1-1a1.6 1.6 0 0 1 0-2.3l6.3-6.3' }),
                h('path', { d: 'M2.2 13.8h3' }))),
              // 缩小 / 百分比 / 放大
              h('button', {
                style: S.pdfToolBtn,
                title: '缩小（Ctrl + 滚轮亦可）',
                onClick: function () { patch({ pdfZoom: clamp((store.pdfZoom || 1) / 1.2, 0.5, 3) }); persist(); savePdfTab() }
              }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' },
                h('line', { x1: 3.4, y1: 8, x2: 12.6, y2: 8 }))),
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, { width: 'auto', minWidth: 40, padding: '0 4px', fontSize: 10.5, fontVariantNumeric: 'tabular-nums' }),
                title: '点一下回到 100%',
                onClick: function () { patch({ pdfZoom: 1 }); persist(); savePdfTab() }
              }, Math.round((store.pdfZoom || 1) * 100) + '%'),
              h('button', {
                style: S.pdfToolBtn,
                title: '放大（Ctrl + 滚轮亦可）',
                onClick: function () { patch({ pdfZoom: clamp((store.pdfZoom || 1) * 1.2, 0.5, 3) }); persist(); savePdfTab() }
              }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' },
                h('line', { x1: 3.4, y1: 8, x2: 12.6, y2: 8 }),
                h('line', { x1: 8, y1: 3.4, x2: 8, y2: 12.6 }))),
              // 整页适应：四角向内的箭头
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, (!tab || store.pane !== 'pdf' || !store.pdfRel) ? S.pdfToolBtnOff : null),
                disabled: !tab || store.pane !== 'pdf' || !store.pdfRel,
                title: '整页适应当前窗口',
                onClick: function () {
                  var zoom = 1
                  try {
                    var scroll = document.querySelector('.ml-pdf-scroll')
                    if (scroll) {
                      var style = window.getComputedStyle(scroll)
                      var contentW = scroll.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0)
                      var contentH = scroll.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0)
                      // 按**首页**的真实比例算（幻灯片 16:9 与 A4 差很多，
                      // 用首页尺寸而不是写死 A4，否则「适应」对幻灯片是错的）
                      zoom = fitZoomFor(contentW, contentH, pageSizeFor(store, 1))
                    }
                  } catch (error) { zoom = 1 }
                  patch({ pdfZoom: zoom })
                  persist()
                  savePdfTab()
                }
              }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
                h('path', { d: 'M6 2.6H2.6V6' }),
                h('path', { d: 'M10 2.6h3.4V6' }),
                h('path', { d: 'M6 13.4H2.6V10' }),
                h('path', { d: 'M10 13.4h3.4V10' }))),
              // PDF 目录（书签）：列表图标
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, (!store.pdfRel || !store.pdfPages) ? S.pdfToolBtnOff : null,
                  store.pdfOutlineOpen ? S.pdfToolBtnOn : null),
                className: 'ml-pdf-outline-btn',
                disabled: !store.pdfRel || !store.pdfPages,
                title: 'PDF 目录（书签）：点开列出章节，点条目跳页',
                onClick: function () { openPdfOutline() }
              }, h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
                h('circle', { cx: 3.2, cy: 4, r: 0.9 }),
                h('circle', { cx: 3.2, cy: 8, r: 0.9 }),
                h('circle', { cx: 3.2, cy: 12, r: 0.9 }),
                h('line', { x1: 5.8, y1: 4, x2: 13.2, y2: 4 }),
                h('line', { x1: 5.8, y1: 8, x2: 13.2, y2: 8 }),
                h('line', { x1: 5.8, y1: 12, x2: 13.2, y2: 12 }))),
              // 反色预览（夜间看白底论文）：换亮度不改色相
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, store.pdfInvert === true ? S.pdfToolBtnOn : null),
                className: 'ml-pdf-invert-btn',
                title: store.pdfInvert === true
                  ? '反色预览：开（点一下恢复正常白底）'
                  : '反色预览：关（点一下变黑底白字，夜间看论文用）',
                onClick: function () { patch({ pdfInvert: store.pdfInvert !== true }); persist() }
              }, toolbarIcon([
                // 半黑半白的圆：反色 / 夜间模式的通用符号（右半实心，左半只描边）
                'M8 2.6a5.4 5.4 0 1 0 0 10.8 5.4 5.4 0 0 0 0-10.8z',
                { tag: 'path', d: 'M8 2.6a5.4 5.4 0 0 1 0 10.8z', fill: 'currentColor', stroke: 'none' }
              ])),
              // 原生渲染开关：整份 PDF 交给浏览器内嵌阅读器（矢量、免栅格化）
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, store.pdfNative === true ? S.pdfToolBtnOn : null),
                className: 'ml-pdf-native-btn',
                title: store.pdfNative === true
                  ? '原生渲染：开（矢量更清晰、翻页由浏览器负责；点一下回到图片预览）'
                  : '原生渲染：关（点一下改用浏览器内置 PDF 阅读器，免栅格化更快）',
                onClick: function () { togglePdfNative() }
              }, toolbarIcon([
                // 文档 + 播放三角：表示「交给阅读器直接打开」
                'M3.2 2.4h6.2l3.4 3.4v7.8H3.2z',
                'M9.4 2.4v3.6h3.6',
                { tag: 'path', d: 'M6.6 7.6l3.2 2-3.2 2z', fill: 'currentColor', stroke: 'none' }
              ])),
              // 页码：数字本身就是内容，保留文字；点开跳页输入框
              h('button', {
                style: Object.assign({}, S.pdfToolBtn, { width: 'auto', minWidth: 48, padding: '0 4px', fontSize: 10.5, fontVariantNumeric: 'tabular-nums' }, (!store.pdfRel || !store.pdfPages) ? S.pdfToolBtnOff : null),
                disabled: !store.pdfRel || !store.pdfPages,
                title: '当前第 ' + clamp(store.pdfViewPage || 1, 1, Math.max(1, store.pdfPages || 1))
                  + ' / ' + (store.pdfPages || 0) + ' 页 · 点一下跳到指定页',
                onClick: function () {
                  if (!store.pdfPages) return
                  patch({ pdfJumpOpen: !store.pdfJumpOpen, pdfJumpText: String(clamp(store.pdfViewPage || 1, 1, store.pdfPages)) })
                }
              }, (store.pdfPages ? clamp(store.pdfViewPage || 1, 1, store.pdfPages) + '/' + store.pdfPages : '—')),
              // 跳页输入框：Enter 跳、Esc 关；只认 1..N 的数字，越界自动夹住
              store.pdfJumpOpen && store.pdfPages
                ? h('input', {
                    style: Object.assign({}, S.input, { width: 52, flexShrink: 0, height: 24 }),
                    autoFocus: true,
                    value: store.pdfJumpText,
                    placeholder: '页码',
                    title: '输入页码后回车跳到该页（Esc 取消）',
                    onChange: function (event) { patch({ pdfJumpText: event.target.value }) },
                    onKeyDown: function (event) {
                      if (event.key === 'Escape') { event.preventDefault(); patch({ pdfJumpOpen: false }); return }
                      if (event.key !== 'Enter') return
                      event.preventDefault()
                      var wanted = parseInt(String(store.pdfJumpText || '').trim(), 10)
                      if (!isFinite(wanted)) { patch({ pdfJumpOpen: false }); return }
                      var target = clamp(wanted, 1, store.pdfPages)
                      patch({ pdfFocusPage: target, pdfViewPage: target, pdfJumpOpen: false })
                    },
                    onBlur: function () { patch({ pdfJumpOpen: false }) }
                  })
                : null),
            store.pdfOutlineOpen
              ? h('div', { style: S.pdfOutlinePanel, className: 'ml-pdf-outline', onMouseDown: function (event) { event.stopPropagation() } },
                  h('div', { style: S.pdfOutlineHead },
                    h('span', { style: { fontWeight: 500 } }, 'PDF 目录'),
                    h('span', { style: S.spacer }),
                    // 「全部展开 / 全部收起」：条目多时逐级点太烦，给两个总开关
                    (store.pdfOutline && store.pdfOutline.length
                      ? h('span', { style: S.pdfOutlineTools },
                          h('button', { style: S.pdfOutlineTool, className: 'ml-pdf-outline-expand-btn', title: '展开全部子目录', onClick: function () { setPdfOutlineAll(false) } }, '展开'),
                          h('button', { style: S.pdfOutlineTool, className: 'ml-pdf-outline-collapse-btn', title: '收起全部子目录（只留一级）', onClick: function () { setPdfOutlineAll(true) } }, '收起'))
                      : null),
                    h('span', { style: S.tabClose, title: '关闭', onClick: function () { patch({ pdfOutlineOpen: false }) } }, '×')),
                  h('div', { style: S.pdfOutlineList },
                    store.pdfOutlineBusy
                      ? h('div', { style: Object.assign({}, S.hint, { padding: '6px 8px' }) }, '读取中…')
                      : (store.pdfOutline.length
                          ? flattenPdfOutline(store.pdfOutline, store.pdfOutlineCollapsed).map(function (row) {
                              // 有下级才画三角（没有就留同宽空位，标题才不会参差）
                              return h('div', {
                                key: row.index,
                                className: 'ml-pdf-outline-item' + (row.hasChildren ? ' ml-pdf-outline-branch' : '') + (row.collapsed ? ' ml-pdf-outline-folded' : ''),
                                style: Object.assign({}, S.pdfOutlineItem, { paddingLeft: 6 + row.indent * 14 }),
                                title: (row.page ? ('第 ' + row.page + ' 页') : '没有页码信息') + (row.hasChildren ? ' · 点前面的三角展开/收起' : ''),
                                onClick: function () { if (row.page) gotoPdfOutlinePage(row.page) }
                              },
                                h('span', {
                                  style: Object.assign({}, S.pdfOutlineToggle, row.hasChildren ? null : { visibility: 'hidden' }),
                                  className: 'ml-pdf-outline-toggle',
                                  title: row.collapsed ? '展开' : '收起',
                                  onClick: function (event) {
                                    event.stopPropagation()   // 点三角只折叠，不跳页
                                    if (row.hasChildren) togglePdfOutlineFold(row.index)
                                  }
                                }, row.collapsed ? '▸' : '▾'),
                                h('span', { style: S.pdfOutlineTitle }, row.title),
                                h('span', { style: S.pdfOutlinePage }, row.page ? String(row.page) : '–'))
                            })
                          : h('div', { style: Object.assign({}, S.hint, { padding: '6px 8px', whiteSpace: 'pre-wrap' }) },
                              store.pdfOutlineNotice || '没有目录'))))
              : null,
            store.pane === 'log'
              ? h('div', { style: S.pane }, h(LogPane, { log: store.log, onJump: jumpTo }))
              : h('div', { style: Object.assign({}, S.pane, { padding: 0, background: C.layer1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }) },
                  h(PdfPane, { store: store, onPick: backwardSync })),
            // 编译结果挪到底部状态栏（居中 + 绿/红），这里只保留详细错误
            store.error ? h('div', { style: S.paneStatusError }, store.error) : null,
            ),
            // git 列左边那条可拖分割线：三种布局都通用（仅编辑器时它右边是编辑器，拖的是编辑器/git）
            store.gitOpen
              ? h('div', { style: S.gitSplit, className: 'ml-git-split', onMouseDown: startGitDrag, title: '拖动调整预览区 / GIT 宽度' })
              : null,
            // Git 列：默认不渲染（gitOpen 为 false），点顶栏 GIT 才出现 —— 版面变成 tex | pdf | git
            store.gitOpen ? h(GitPanel, { store: store, width: store.gitW }) : null
        ),
        ),

        // 状态行（每一段读数各套一层彩色圆角块：颜色 = 这一段的状态，块与块之间靠 S.status 的 gap 分开）
        h('div', { style: S.status },
          // ① 通道 + 忙闲：圆点颜色 = 数据通道状态，文字 = 当前在忙什么
          h('span', {
            style: statusChip('plain'),
            className: 'ml-status-chip ml-status-chip-busy',
            title: store.online === 'ok' ? '数据通道正常' : (store.online === 'error' ? '数据通道异常' : '未连接')
          },
            h('span', {
              style: Object.assign({}, S.dot, { background: store.online === 'ok' ? C.ok : (store.online === 'error' ? C.err : C.idle) }),
              title: store.online === 'ok' ? '数据通道正常' : (store.online === 'error' ? '数据通道异常' : '未连接')
            }),
            h('span', null, store.busy ? store.busy : '就绪')),
          // ② 自动同步指示灯：绿 = 通道通、红 = 失败（悬停看原因）、灰 = 还没跑起来
          h('span', {
            style: statusChip(store.syncOk === true ? 'ok' : (store.syncOk === false ? 'err' : 'plain')),
            className: 'ml-status-chip ml-status-chip-sync',
            title: store.syncOk === false
              ? '自动同步失败：' + (store.syncError || '未知原因')
              : (store.syncOk === true ? '自动同步正常：每 2 秒把磁盘上的改动拉进编辑区' : '自动同步还没跑起来')
          }, '同步' + (store.syncOk === true ? '●' : (store.syncOk === false ? '✗' : '…'))),
          // ③ TeX 引擎：找到了是蓝块，没找到是橙块（警告色）
          store.status && store.status.found
            ? h('span', {
                style: statusChip('accent'),
                className: 'ml-status-chip ml-status-chip-tex',
                title: store.status.binDir
              }, 'TeX')
            : h('span', {
                style: statusChip('warn'),
                className: 'ml-status-chip ml-status-chip-tex',
                title: '没找到 TeX 发行版'
              }, '无 TeX'),
          // ④ 当前文件名（等宽字体，青色块 —— 跟「就绪」那块灰的分开）
          tab ? h('span', {
            style: Object.assign(statusChip('cyan'), { fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis' }),
            className: 'ml-status-chip ml-status-chip-file'
          }, tab.rel) : null,
          // ⑤ 文档统计（A 组）：只在有 tex 标签时显示（纯显示，不可点）
          tab ? h('span', {
            style: Object.assign(statusChip('violet'), { fontFamily: MONO, fontWeight: 400 }),
            className: 'ml-status-stats',   // 类名保持原样：自测按这个字符串找状态栏统计
            title: '文档统计'
          }, docStatsSummary(docStatsOf(tab.text))) : null,
          h('span', { style: S.spacer }),
          // 编译结果 / 定位提示：紧挨着右边的日志分区（用户 2026-11-30：
          // 原来绝对居中，会和文档统计、日志/PDF 三块叠在一起打架）。
          // 改成普通流里的块：有内容才占位，空间不够时自己省略，不挤别人。
          (store.notice || store.syncNotice)
            ? h('span', {
                style: Object.assign({}, S.statusNotice,
                  statusChipFill(store.notice ? (store.noticeOk ? 'ok' : 'err') : 'plain'),
                  { color: store.notice ? (store.noticeOk ? C.ok : C.err) : C.sub }),
                className: 'ml-status-chip ml-status-notice',
                title: store.notice || store.syncNotice
              }, store.notice || store.syncNotice)
            : null,
          // 日志 / PDF 切换：状态栏最右边
          h('span', {
            style: Object.assign({}, S.paneTab, store.pane === 'log' ? S.paneTabOn : null),
            title: '看编译日志',
            onClick: function () { patch({ pane: 'log' }); persist() }
          }, '日志' + (store.log && store.log.errors && store.log.errors.length ? ' (' + store.log.errors.length + ')' : '')),
          h('span', {
            style: Object.assign({}, S.paneTab, store.pane === 'pdf' ? S.paneTabOn : null),
            title: '看 PDF 预览',
            onClick: function () { patch({ pane: 'pdf' }); persist() }
          }, 'PDF'),
          visible ? null : h('span', { style: { opacity: 0.7 } }, '后台')
        ),

        // 文件树右键菜单（用户 2026-11-19）
        store.treeMenu
          ? h('div', {
              style: Object.assign({}, S.menu, menuPosition(store.treeMenu)),
              className: 'ml-tree-menu',
              onMouseDown: function (event) { event.stopPropagation() },
              onContextMenu: function (event) { event.preventDefault() }
            },
              h('div', {
                style: Object.assign({}, S.menuItem, S.menuHead),
                title: store.treeMenu.name
              }, store.treeMenu.rel || '（项目根目录）'),
              h('div', { style: S.menuSep }),
              h('div', { style: S.menuItem, onClick: askTreeNewFile }, '新建文件…'),
              h('div', { style: S.menuItem, onClick: askTreeNewDir }, '新建文件夹…'),
              h('div', { style: S.menuSep }),
              h('div', {
                style: Object.assign({}, S.menuItem, store.treeMenu.rel ? null : S.menuItemOff),
                onClick: function () { if (store.treeMenu.rel) askTreeRename() }
              }, '重命名…'),
              h('div', {
                style: Object.assign({}, S.menuItem, store.treeMenu.rel ? null : S.menuItemOff),
                onClick: function () { if (store.treeMenu.rel) treeCopy() }
              }, '复制'),
              h('div', {
                style: Object.assign({}, S.menuItem, (store.treeClip && store.treeClip.root === store.root) ? null : S.menuItemOff),
                onClick: function () { if (store.treeClip && store.treeClip.root === store.root) treePaste() }
              }, '粘贴' + (store.treeClip ? '（' + store.treeClip.rel.split('/').pop() + '）' : '')),
              h('div', { style: S.menuSep }),
              h('div', {
                style: Object.assign({}, S.menuItem, S.menuItemDanger, store.treeMenu.rel ? null : S.menuItemOff),
                onClick: function () { if (store.treeMenu.rel) askTreeDelete() }
              }, '删除…'))
          : null,
        // 新建 / 重命名的一行输入（Electron 没有 window.prompt）
        store.treePrompt
          ? h('div', { style: S.modalMask, onMouseDown: function (event) { event.stopPropagation() } },
              h('div', { style: S.promptBox },
                h('div', { style: S.promptTitle }, store.treePrompt.title),
                h('input', {
                  style: S.promptInput,
                  autoFocus: true,
                  value: store.treePrompt.value,
                  onChange: function (event) { patch({ treePrompt: Object.assign({}, store.treePrompt, { value: event.target.value }) }) },
                  onKeyDown: function (event) {
                    if (event.key === 'Escape') { event.preventDefault(); patch({ treePrompt: null }); return }
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    submitTreePrompt()
                  }
                }),
                h('div', { style: S.promptRow },
                  h('button', { style: S.promptBtn, onClick: function () { patch({ treePrompt: null }) } }, '取消'),
                  h('button', { style: Object.assign({}, S.promptBtn, S.promptBtnPrimary), onClick: submitTreePrompt }, '确定'))))
          : null,
        // 删除确认（Electron 没有 window.confirm）
        store.treeConfirm
          ? h('div', { style: S.modalMask, onMouseDown: function (event) { event.stopPropagation() } },
              h('div', { style: S.promptBox },
                h('div', { style: S.promptTitle }, '删除 ' + store.treeConfirm.rel + '？'),
                h('div', { style: S.promptHint }, '只删单个文件或空目录，删了不进回收站。'),
                h('div', { style: S.promptRow },
                  h('button', { style: S.promptBtn, onClick: function () { patch({ treeConfirm: null }) } }, '取消'),
                  h('button', { style: Object.assign({}, S.promptBtn, S.promptBtnDanger), onClick: confirmTreeDelete }, '删除'))))
          : null,
        // 编辑器右键菜单：基础编辑功能 + 源码行 → PDF 位置
        store.menu
          ? h('div', {
              style: Object.assign({}, S.menu, menuPosition(store.menu)),
              onMouseDown: function (event) { event.stopPropagation() }
            },
              CONTEXT_ITEMS.map(function (item) {
                if (item.separator) {
                  return h('div', { key: item.key, style: S.menuSep })
                }
                return h('div', {
                  key: item.key,
                  style: S.menuItem,
                  title: item.hint || '',
                  onClick: function () {
                    var line = store.menu.line
                    var snapshot = store.menu.selection
                    patch({ menu: null })
                    if (item.action === 'locate') { forwardSync(line); return }
                    if (item.action === 'send') { sendSelection(snapshot); return }
                    if (item.action === 'indent') { indentSelection(); return }
                    // 新增的三个缩进动作（独立实现，不动上面那两条）
                    if (item.action === 'indentAll') { indentWholeDocument(); return }
                    if (item.action === 'alignTable') { alignTableSelection(); return }
                    // A 组新增（独立实现，不动上面任何一条）
                    if (item.action === 'envPair') { gotoEnvPair(line); return }
                    if (editorBridge.run) editorBridge.run(item.action)
                  }
                }, item.action === 'locate'
                  ? (item.label + '（第 ' + store.menu.line + ' 行）')
                  : (item.label + (item.hint ? '    ' + item.hint : '')))
              }))
          : null
      )
    }

    /* ------------------------------------------------------------------ *
     * 注册：右侧栏标签类型 + 正文
     * ------------------------------------------------------------------ */

    // sessions 必须显式声明：不写进 inject 的话 ctx.get('sessions') 拿不到服务，
    // 也就发不出 slash/input-insert-reference（chip 那一步会静默失败）。
    // layout 必须显式声明：右栏宽度按会话隔离要靠 ctx.get('layout').panels.setRightbar 写回。
    var inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'layout']

    function apply(ctx) {
      // 组件从模块级 store 取 ctx（外壳不会把插件 ctx 当 props 传进来）
      state.ctx = ctx

      // 亮/暗：按页面底色判断，写进 store.scheme，供原生控件用
      ctx.effect(function () { return watchScheme() })

      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          title: function () { return '墨灵 LaTeX' },
          guide: [{
            order: 40,
            title: function () { return '墨灵 LaTeX' },
            description: function () { return '本地 LaTeX 工程：编辑 / 编译 / PDF' }
          }],
          keepMounted: true
        })
      })

      ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID }, Body)
        })
      })

      // 右栏宽度按会话隔离：DSH 只存一份全局值（不按会话、也不落盘），
      // 所以盯着「右栏当前显示哪个会话」，一变就把宽度的归属换过去。
      // 挂在 apply 层而不是 Body：另一个工作区没开墨灵标签时也要能换回来。
      ctx.effect(function () {
        var stop = null
        var timer = null
        var tries = 0
        var attach = function () {
          var service = null
          try {
            service = state.ctx && typeof state.ctx.get === 'function' ? state.ctx.get('sidebarRight') : null
          } catch (error) { service = null }
          var observed = service && service.mounted
          if (!observed || typeof observed.subscribe !== 'function') {
            if (tries++ < 20 && typeof setTimeout === 'function') timer = setTimeout(attach, 50)
            return
          }
          var read = function () {
            var id = ''
            try {
              var snap = typeof observed.getSnapshot === 'function' ? observed.getSnapshot() : ''
              id = typeof snap === 'string' ? snap : ''
            } catch (error) { id = '' }
            if (id) syncSessionRightbar(id)
          }
          read()
          var off = observed.subscribe(read)
          stop = typeof off === 'function' ? off : null
        }
        attach()
        var onHide = function () { captureRightbarNow() }
        if (typeof window !== 'undefined' && window && window.addEventListener) window.addEventListener('pagehide', onHide)
        return function () {
          if (timer) clearTimeout(timer)
          if (stop) stop()
          if (typeof window !== 'undefined' && window && window.removeEventListener) window.removeEventListener('pagehide', onHide)
        }
      })
    }

    exports.apply = apply
    exports.inject = inject
    exports.ID = ID
    exports.KIND = KIND
    exports.__store = state
    // 会话隔离：切会话 + 当前会话 id + 分片表（自测直接演「A 进项目 → 切 B → 切回 A」）
    exports.__switchSession = switchSession
    exports.__currentSession = function () { return currentSession }
    exports.__sessionShards = function () { return sessionShards }
    exports.__SESSION_FIELDS = SESSION_FIELDS
    // 供离线自测直接验证词法与路径拼接（不依赖浏览器）
    exports.__tokenize = highlightDocument
    exports.__buildHighlight = buildHighlight
    exports.__absolutePath = absolutePath
    exports.__recentAbsolute = recentAbsolute
    exports.__pickMainTex = pickMainTex
    // 文件树抽屉自适应尺寸（高度看行数、宽度看最长文件名）
    exports.__treeAutoSize = treeAutoSize
    exports.__treeTextWidth = treeTextWidth
    // SyncTeX：按当前 tex 选同名 PDF（不盲用上一次预览的 PDF）+ 反向定位按 file 切标签
    exports.__pdfRelForTab = pdfRelForTab
    exports.__resolveSyncPdf = resolveSyncPdf
    exports.__relFromSynctexFile = relFromSynctexFile
    // PDF 预览：单页图片地址与清晰度档位（自测里验证 URL 拼装与档位一致性）
    exports.__pdfPageUrl = pdfPageUrl
    exports.__PDF_DPI = PDF_DPI
    // 原生渲染（D 方案）：开关动作与状态字段（自测里验证开关不碰 pdfRaster）
    exports.__togglePdfNative = togglePdfNative
    // 编辑器：内核地址、回退编辑器与区域组件（自测直接渲染它们，不需要真 DOM）
    exports.__kernelAssetUrl = kernelAssetUrl
    exports.__LegacyEditor = LegacyEditor
    exports.__EditorArea = EditorArea
    exports.__editorBridge = editorBridge
    exports.__syncPercent = syncPercent
    exports.__fitZoomFor = fitZoomFor
    // PDF 逐页比例：幻灯片 4:3 / 16:9、横版插页不再被当成 A4 拉伸
    exports.__pageSizeFor = pageSizeFor
    exports.__pageAspectFor = pageAspectFor
    // 查找 / 替换：纯函数（正则构造、命中扫描、环绕步进、$1 展开、全部替换编辑）
    exports.__buildSearchRegex = buildSearchRegex
    exports.__findSearchMatches = findSearchMatches
    exports.__searchMatchIndex = searchMatchIndex
    exports.__stepSearchMatch = stepSearchMatch
    exports.__expandSearchReplace = expandSearchReplace
    exports.__buildReplaceAllEdits = buildReplaceAllEdits
    exports.__resolveMainDocument = resolveMainDocument
    exports.__includeTargetsOf = includeTargetsOf
    exports.__looksLikeDocumentRoot = looksLikeDocumentRoot
    exports.__runProjectReplaceAll = runProjectReplaceAll
    exports.__runProjectReplaceOne = runProjectReplaceOne
    exports.__SearchPanel = SearchPanel
    exports.__openSearch = openSearch
    exports.__closeSearch = closeSearch
    // 注释 / 取消注释：纯函数（选中行加 % 或反向去掉 %）
    exports.__buildCommentEdits = buildCommentEdits
    exports.__toggleComment = toggleComment
    // 智能缩进：纯函数（按环境层级重排选中行行首空白）+ 右键菜单动作
    // Git 面板（v1.1.11）：纯函数 + 动作（自测直接调）
    exports.__gitDiffRows = gitDiffRows
    exports.__gitStatusCode = gitStatusCode
    exports.__GIT_CODE_COLOR = GIT_CODE_COLOR
    exports.__toggleGitPanel = toggleGitPanel
    exports.__closeGitPanel = closeGitPanel
    exports.__refreshGitStatus = refreshGitStatus
    exports.__refreshGitLog = refreshGitLog
    exports.__refreshGitBranches = refreshGitBranches
    exports.__toggleGitDiff = toggleGitDiff
    exports.__toggleGitShow = toggleGitShow
    exports.__gitPush = gitPush
    exports.__gitCommit = gitCommit
    exports.__gitCommitAndPush = gitCommitAndPush
    exports.__gitCommitAndSync = gitCommitAndSync
    exports.__GIT_COMMIT_ACTIONS = GIT_COMMIT_ACTIONS
    exports.__gitSync = gitSync
    exports.__gitSwitchBranch = gitSwitchBranch
    exports.__fetchGitRemote = fetchGitRemote
    exports.__syncGitFetchTimer = syncGitFetchTimer
    exports.__GIT_FETCH_MS = GIT_FETCH_MS
    exports.__GitPanel = GitPanel

    exports.__buildIndentEdits = buildIndentEdits
    exports.__indentSelection = indentSelection
    // 智能缩进·扩展：环境+列表层级、Tab/Shift+Tab、表格 & 对齐、整理全文
    exports.__buildStructuredIndentEdits = buildStructuredIndentEdits
    exports.__buildTabIndentEdits = buildTabIndentEdits
    exports.__buildTableAlignEdits = buildTableAlignEdits
    exports.__findTableBlock = findTableBlock
    exports.__displayWidth = displayWidth
    exports.__envStackBefore = envStackBefore
    exports.__indentTargetFor = indentTargetFor
    exports.__applyIndentKey = applyIndentKey
    exports.__indentWholeDocument = indentWholeDocument
    exports.__alignTableSelection = alignTableSelection
    exports.__COMPILE_MODES = COMPILE_MODES
    exports.__parseOutlineText = parseOutlineText
    exports.__connectionOf = connectionOf
    exports.__formatSelectionPayload = formatSelectionPayload
    exports.__formatSelectionCompact = formatSelectionCompact
    exports.__formatSelectionMention = formatSelectionMention
    exports.__normalizePath = normalizePath
    // 日志里的文件路径 → 项目相对路径（跨文件跳转用：唯一命中才认，不猜）
    exports.__logFileToRel = logFileToRel
    // 模板库：清单拉取与「按模板落地」（自测用假 fetch 打桩验证）
    exports.__loadTemplates = loadTemplates
    exports.__newFromTemplate = newFromTemplate
    exports.__filterTemplates = filterTemplates
    // 模板库二级弹窗：入口 / 关闭 / 选模板 / 选存放目录 / 创建
    exports.__openTemplates = openTemplates
    exports.__closeTemplates = closeTemplates
    exports.__pickTemplate = pickTemplate
    exports.__pickTemplateTarget = pickTemplateTarget
    exports.__createFromTemplate = createFromTemplate
    // LaTeX 自动补全：纯函数补全源（自测直接喂文本 + 光标位）
    exports.__completeLatex = completeLatex
    exports.__scanCommandArgs = scanCommandArgs
    exports.__LATEX_COMMANDS = LATEX_COMMANDS
    exports.__LATEX_ENVIRONMENTS = LATEX_ENVIRONMENTS
    exports.__LATEX_PACKAGES = LATEX_PACKAGES
    // 全项目搜索：分组是纯函数；搜索/跳转走宿主 search 端点 + editorBridge
    exports.__computeDocStats = computeDocStats
    exports.__docStatsOf = docStatsOf
    exports.__docStatsSummary = docStatsSummary
    exports.__findEnvPairs = findEnvPairs
    exports.__envPairAt = envPairAt
    exports.__refCheckRows = refCheckRows
    exports.__toolBoxTitle = toolBoxTitle
    exports.__openToolBox = openToolBox
    exports.__closeToolBox = closeToolBox
    exports.__runRefCheck = runRefCheck
    exports.__gotoEnvPair = gotoEnvPair
    exports.__ToolBoxPanel = ToolBoxPanel
    exports.__groupSearchMatches = groupSearchMatches
    exports.__runProjectSearch = runProjectSearch
    exports.__openSearchResult = openSearchResult
    exports.__openProjectSearch = openProjectSearch
    exports.__closeProjectSearch = closeProjectSearch
    // 文献补全：文档内 \bibitem + 项目 .bib 的 key 合并
    exports.__bibOptions = bibOptions
    exports.__loadBibEntries = loadBibEntries
    // 切项目文件夹：同步关闭上一个项目打开的 tex 标签与 PDF/日志（自测直接调）
    exports.__closeProjectFiles = closeProjectFiles
    exports.__enterRoot = enterRoot
    // 外部改动同步：轮询本体与版本戳（自测里用假 fetch 打桩验证）
    exports.__syncExternalChanges = syncExternalChanges
    // 自测诊断：同步为什么被跳过（进项目闸门 / 上一轮没回来）
    // 自写宽限期 / 自写判定：回归测试要能直接驱动（「大模型紧跟着写」那条 bug）
    exports.__SELF_WRITE_GRACE_MS = SELF_WRITE_GRACE_MS
    exports.__markSelfWrite = function (rel, at) { writtenAt[rel] = at === undefined ? Date.now() : at }
    exports.__isSelfWrite = isSelfWrite
    exports.__reloadTab = reloadTab
    exports.__syncProbe = function () {
      return { enteringRoot: enteringRoot, watchBusy: watchBusy, started: watchStartedAt, busyMs: watchBusy ? Date.now() - watchStartedAt : 0 }
    }
    exports.__stampOf = function (rel) { return stamps[rel] }
    // 三方合并（v1.1.3）：纯函数与基准全文缓存都导出，自测直接驱动
    exports.__diffBlocks = diffBlocks
    exports.__blocksOverlap = blocksOverlap
    exports.__mergeThreeWay = mergeThreeWay
    exports.__baseTextOf = function (rel) { return baseText[rel] }
    // 自测用：把某个文件的「基准全文」摆成指定内容（模拟「上次读到的就是这份」）
    exports.__pdfViewRootKey = pdfViewRootKey
    exports.__readPdfViewStore = readPdfViewStore
    exports.__writePdfViewStore = writePdfViewStore
    exports.__rememberPdfView = rememberPdfView
    exports.__recallPdfView = recallPdfView
    exports.__recallLastPdf = recallLastPdf
    exports.__reopenPdfForRoot = reopenPdfForRoot
    // 文件记忆（用户 2026-12-07）：按项目记住上次开着的 tex 标签，重进项目恢复
    exports.__OPEN_TABS_KEY = OPEN_TABS_KEY
    exports.__openTabsRootKey = openTabsRootKey
    exports.__readOpenTabsStore = readOpenTabsStore
    exports.__writeOpenTabsStore = writeOpenTabsStore
    exports.__rememberOpenTabs = rememberOpenTabs
    exports.__recallOpenTabs = recallOpenTabs
    exports.__recallActiveTab = recallActiveTab
    exports.__openTabStillExists = openTabStillExists
    exports.__restorableOpenTabs = restorableOpenTabs
    exports.__restoreOpenTabs = restoreOpenTabs
    exports.__openTabRels = openTabRels
    // 标签条溢出（用户 2026-12-07）：放不下的标签收进右侧「…」弹窗
    exports.__tabsOutsideViewport = tabsOutsideViewport
    // 标签拖拽排序（用户 2026-12-10）：只改 tabs 顺序、不动 activeId
    exports.__reorderTabs = reorderTabs
    exports.__setBaseText = function (rel, text) { baseText[rel] = String(text) }
    exports.__autoMergeOnConflict = autoMergeOnConflict
    // PDF 多开：标签操作可被自测驱动（切 / 开 / 关 / 存镜像）
    exports.__flattenPdfOutline = flattenPdfOutline
exports.__outlineInitialCollapsed = outlineInitialCollapsed
exports.__outlineAllCollapsed = outlineAllCollapsed
exports.__outlineAllExpanded = outlineAllExpanded
exports.__outlineParentIndex = outlineParentIndex

exports.__openPdfTab = openPdfTab
    exports.__activatePdfTab = activatePdfTab
    exports.__closePdfTab = closePdfTab
    exports.__savePdfTab = savePdfTab
    exports.__pdfSnapshot = pdfSnapshot
    // 保存链路的自测钩子：saveTab 里的 baseMtime / force 判断没法只靠读源码保证
    exports.__saveTab = function (id, options) { return saveTab(id, options) }
    exports.__setSaveConflict = function (value) { patch({ saveConflict: value === true }) }
    exports.__treeSignature = function () { return treeSignature }
    // 「改动行标绿」：diff 是纯函数，自测直接验区间算法；flash 用假 DOM 验涂/摘
    exports.__diffLineRanges = diffLineRanges
    exports.__queueFlash = queueFlash
    exports.__takeFlash = takeFlash
    exports.__startFlash = startFlash
    exports.__clearFlash = clearFlash
    exports.__FLASH_GREEN = FLASH_GREEN
    // 同步观感：整篇替换前后保住视口位置；以及「DOM 行 → 行号」的换算
    exports.__rememberCursor = rememberCursor
    exports.__recallCursor = recallCursor
    exports.__cursorStoreKey = cursorStoreKey
    exports.__captureCursor = captureCursor
    exports.__applyCursor = applyCursor
    exports.__captureViewport = captureViewport
    exports.__restoreViewport = restoreViewport
    exports.__lineReaderFor = lineReaderFor
    // 右栏宽度按会话隔离（DSH 的 layoutInfo.rightbar 只有全局一份）
    exports.__RIGHTBAR_KEY = RIGHTBAR_KEY
    exports.__readRightbarStore = readRightbarStore
    exports.__writeRightbarStore = writeRightbarStore
    exports.__measureRightbarWidth = measureRightbarWidth
    exports.__applyRightbarWidth = applyRightbarWidth
    exports.__syncSessionRightbar = syncSessionRightbar
    exports.__captureRightbarNow = captureRightbarNow
    // 投屏讲解：键位状态机 / 讲稿解析 / 旁挂路径都是纯函数，自测直接验
    exports.__presentKey = presentKey
    exports.__PRESENT_DPI_CHOICES = PRESENT_DPI_CHOICES
    exports.__PRESENT_DPI_DEFAULT = PRESENT_DPI_DEFAULT
    exports.__normalizePresentDpi = normalizePresentDpi
    exports.__notesRelFor = notesRelFor
    exports.__notesCandidatesFor = notesCandidatesFor
    exports.__parsePresentNotes = parsePresentNotes
    exports.__presentNotesForPage = presentNotesForPage
    exports.__renderPresentNotesHtml = renderPresentNotesHtml
    exports.__presentNotesSkeleton = presentNotesSkeleton
    exports.__stripNotesTitle = stripNotesTitle
    exports.__presentRuntime = function () { return presentRuntime }
    exports.__openPresent = openPresent
    exports.__stopPresent = stopPresent
    exports.__presentStep = presentStep
    exports.__presentGoto = presentGoto
    exports.__handlePresentKey = handlePresentKey
    exports.__presentToggle = presentToggle
    exports.__presentAdoptState = presentAdoptState
    exports.__openPresentAudience = openPresentAudience
    exports.__presentAudienceOrigin = presentAudienceOrigin
    exports.__presentImageUrl = presentImageUrl
    exports.__presentWarmView = presentWarmView
    exports.__presentWarmStart = presentWarmStart
    exports.__presentWarmCancel = presentWarmCancel
    exports.__PRESENT_WARM_CONCURRENCY = PRESENT_WARM_CONCURRENCY
    exports.__publishPresentState = publishPresentState
    // 配色自查用：讲稿层 CSS 原文（断言「不许再写死深蓝」）
    exports.__PRESENT_CSS = PRESENT_CSS
    exports.__presentFrameBox = presentFrameBox
    exports.__presentScopeElement = presentScopeElement
    exports.__presentSyncFrame = presentSyncFrame
    exports.__presentSyncMs = PRESENT_SYNC_MS
    exports.__presentTimerText = presentTimerText
    // 编译进度文案 / 取消（自测直接驱动）
    exports.__compileProgressText = compileProgressText
    // 自测：编译入口 / 自动编译排期（验证「自动编译是否跟随用户选的模式」）
    exports.__compileActive = compileActive
    exports.__scheduleAutoCompile = scheduleAutoCompile
    exports.__scheduleAutoSave = scheduleAutoSave
    exports.__compileJobOf = function () { return compileJob }
    exports.__cancelCompile = cancelCompile
    exports.__presentTimerToggle = presentTimerToggle
    exports.__presentTimerReset = presentTimerReset
    exports.__PRESENT_WINDOW_FEATURES = PRESENT_WINDOW_FEATURES
    // 自测用：确认面板有错误兜底（渲染/副作用抛异常时画出来，而不是整块空白）
    exports.__hasBoundary = typeof PaneBoundary === 'function'
    // 公式实时预览（自测直接驱动纯函数）
    exports.__maskMathSource = maskMathSource
    exports.__collectMathSpans = collectMathSpans
    exports.__mathSpanAt = mathSpanAt
    exports.__mathToMarkdown = mathToMarkdown
    exports.__mathSourceLabel = mathSourceLabel
    exports.__refreshMathPreview = refreshMathPreview
    exports.__toggleMathPreview = toggleMathPreview
    exports.__mathPreviewKeydown = mathPreviewKeydown
    return module.exports
  }
})

/* ===== 编辑器内核（CodeMirror 6 构建产物，勿手改；重建见 lib/vendor/BUILD.md） ===== */
;(()=>{var hr=[],ra=[];(()=>{let n="lc,34,7n,7,7b,19,,,,2,,2,,,20,b,1c,l,g,,2t,7,2,6,2,2,,4,z,,u,r,2j,b,1m,9,9,,o,4,,9,,3,,5,17,3,1n,9,16,o,,x,1i,3,,i,,7,a,2,t,3,1k,,,7,2,2,2,3,9,,a,2,q,,2,3,1k,,,5,4,2,2,3,3,,u,2,3,,b,3,1k,,,8,,3,,3,k,2,m,6,,3,1k,,,7,2,2,2,3,7,3,a,2,u,,1n,5,3,3,,4,9,,14,5,1j,,,7,,3,,4,7,2,b,2,t,3,1k,,,7,,3,,4,7,2,b,2,f,,c,4,1j,2,,7,,3,,4,9,,a,2,t,3,1y,,4,6,,,,8,i,2,1p,,,8,c,8,2q,,,a,b,7,21,2,r,,,,,,4,2,1d,k,,2,5,b,,10,9,,2u,b,,6,n,4,4,3,g,4,d,,,3,6,,f,,jj,3,qa,4,s,3,t,2,u,2,1s,w,9,,19,3,,,39,2,y,,3a,c,4,c,63,5,1l,a,,,,,2,o,2,,1c,1a,2,c,k,5,1b,h,12,9,c,3,u,d,1k,e,1c,k,48,3,,l,4,,6,,2,3,5i,1s,ek,,5f,x,2da,3,3x,,2o,w,fe,6,2x,2,n9w,4,,a,w,2,28,2,7k,,3,,4,,n,5,4,,2b,2,1e,i,q,i,d,,12,8,p,d,18,4,1b,e,10,,1v,e,c,,8,2,1a,,1f,,,3,2,2,5,2,,,15,5,5,2,6k,8,,2,fn4,,kh,g,g,g,a6,2,gt,,6a,,45,5,1ae,3,,2,5,4,14,3,4,,4l,2,fx,4,1t,5,8t,2,25,6,1y,b,1d,4,3e,3,1h,f,15,,2,2,a,4,19,b,7,,1p,3,10,e,g,2,18,,c,3,1c,e,8,4,,2,2k,c,6,,2,,4d,c,l,4,1j,2,,7,2,2,2,3,9,,a,2,2,7,3,5,1v,9,,,2,,,4,,5,,,e,2,2a,i,n,,29,k,6j,7,2,9,r,2,2a,h,2y,d,2t,3,2,a,74,f,6t,6,,2,2,4,,,,2,3x,7,2,7,3,,s,a,14,7,,4,8,,9,b,1a,g,5i,8,5j,8,,8,2a,m,,e,3e,6,3,,,2,,7,,,1u,5,,2,,5,9n,4,9,2,,,1c,7,3,5,n,,44l,,6,f,8ug,i,1xc,5,1n,7,t4,,,1j,7,4,29,,b,2,f57,2,3mp,1a,2,n,f2,5,3,6,8,8,2,7,u,4,44,3,1iz,1j,4,1e,8,,e,,m,5,,f,11s,7,,h,2,7,,2,,5,2s,,4g,7,af,,1p,4,e4,4,72,2,6r,,2,,7,2,5,,d6,7,31,7,240,5".split(",").map(e=>e?parseInt(e,36):1);for(let e=0,t=0;e<n.length;e++)(e%2?ra:hr).push(t=t+n[e])})();function Ju(n){if(n<768)return!1;for(let e=0,t=hr.length;;){let i=e+t>>1;if(n<hr[i])t=i;else if(n>=ra[i])e=i+1;else return!0;if(e==t)return!1}}function ia(n){return n>=127462&&n<=127487}var na=8205;function oa(n,e,t=!0,i=!0){return(t?la:Qu)(n,e,i)}function la(n,e,t){if(e==n.length)return e;e&&aa(n.charCodeAt(e))&&ha(n.charCodeAt(e-1))&&e--;let i=ar(n,e);for(e+=sa(i);e<n.length;){let s=ar(n,e);if(i==na||s==na||t&&Ju(s))e+=sa(s),i=s;else if(ia(s)){let r=0,o=e-2;for(;o>=0&&ia(ar(n,o));)r++,o-=2;if(r%2==0)break;e+=2}else break}return e}function Qu(n,e,t){for(;e>1;){let i=la(n,e-2,t);if(i<e)return i;e--}return 0}function ar(n,e){let t=n.charCodeAt(e);if(!ha(t)||e+1==n.length)return t;let i=n.charCodeAt(e+1);return aa(i)?(t-55296<<10)+(i-56320)+65536:t}function aa(n){return n>=56320&&n<57344}function ha(n){return n>=55296&&n<56320}function sa(n){return n<65536?1:2}var N=class n{lineAt(e){if(e<0||e>this.length)throw new RangeError(`Invalid position ${e} in document of length ${this.length}`);return this.lineInner(e,!1,1,0)}line(e){if(e<1||e>this.lines)throw new RangeError(`Invalid line number ${e} in ${this.lines}-line document`);return this.lineInner(e,!0,1,0)}replace(e,t,i){[e,t]=ii(this,e,t);let s=[];return this.decompose(0,e,s,2),i.length&&i.decompose(0,i.length,s,3),this.decompose(t,this.length,s,1),Zt.from(s,this.length-(t-e)+i.length)}append(e){return this.replace(this.length,this.length,e)}slice(e,t=this.length){[e,t]=ii(this,e,t);let i=[];return this.decompose(e,t,i,0),Zt.from(i,t-e)}eq(e){if(e==this)return!0;if(e.length!=this.length||e.lines!=this.lines)return!1;let t=this.scanIdentical(e,1),i=this.length-this.scanIdentical(e,-1),s=new Lt(this),r=new Lt(e);for(let o=t,l=t;;){if(s.next(o),r.next(o),o=0,s.lineBreak!=r.lineBreak||s.done!=r.done||s.value!=r.value)return!1;if(l+=s.value.length,s.done||l>=i)return!0}}iter(e=1){return new Lt(this,e)}iterRange(e,t=this.length){return new Dn(this,e,t)}iterLines(e,t){let i;if(e==null)i=this.iter();else{t==null&&(t=this.lines+1);let s=this.line(e).from;i=this.iterRange(s,Math.max(s,t==this.lines+1?this.length:t<=1?0:this.line(t-1).to))}return new On(i)}toString(){return this.sliceString(0)}toJSON(){let e=[];return this.flatten(e),e}constructor(){}static of(e){if(e.length==0)throw new RangeError("A document must have at least one line");return e.length==1&&!e[0]?n.empty:e.length<=32?new Ae(e):Zt.from(Ae.split(e,[]))}},Ae=class n extends N{constructor(e,t=Zu(e)){super(),this.text=e,this.length=t}get lines(){return this.text.length}get children(){return null}lineInner(e,t,i,s){for(let r=0;;r++){let o=this.text[r],l=s+o.length;if((t?i:l)>=e)return new fr(s,l,i,o);s=l+1,i++}}decompose(e,t,i,s){let r=e<=0&&t>=this.length?this:new n(ca(this.text,e,t),Math.min(t,this.length)-Math.max(0,e));if(s&1){let o=i.pop(),l=Tn(r.text,o.text.slice(),0,r.length);if(l.length<=32)i.push(new n(l,o.length+r.length));else{let a=l.length>>1;i.push(new n(l.slice(0,a)),new n(l.slice(a)))}}else i.push(r)}replace(e,t,i){if(!(i instanceof n))return super.replace(e,t,i);[e,t]=ii(this,e,t);let s=Tn(this.text,Tn(i.text,ca(this.text,0,e)),t),r=this.length+i.length-(t-e);return s.length<=32?new n(s,r):Zt.from(n.split(s,[]),r)}sliceString(e,t=this.length,i=`
`){[e,t]=ii(this,e,t);let s="";for(let r=0,o=0;r<=t&&o<this.text.length;o++){let l=this.text[o],a=r+l.length;r>e&&o&&(s+=i),e<a&&t>r&&(s+=l.slice(Math.max(0,e-r),t-r)),r=a+1}return s}flatten(e){for(let t of this.text)e.push(t)}scanIdentical(){return 0}static split(e,t){let i=[],s=-1;for(let r of e)i.push(r),s+=r.length+1,i.length==32&&(t.push(new n(i,s)),i=[],s=-1);return s>-1&&t.push(new n(i,s)),t}},Zt=class n extends N{constructor(e,t){super(),this.children=e,this.length=t,this.lines=0;for(let i of e)this.lines+=i.lines}lineInner(e,t,i,s){for(let r=0;;r++){let o=this.children[r],l=s+o.length,a=i+o.lines-1;if((t?a:l)>=e)return o.lineInner(e,t,i,s);s=l+1,i=a+1}}decompose(e,t,i,s){for(let r=0,o=0;o<=t&&r<this.children.length;r++){let l=this.children[r],a=o+l.length;if(e<=a&&t>=o){let h=s&((o<=e?1:0)|(a>=t?2:0));o>=e&&a<=t&&!h?i.push(l):l.decompose(e-o,t-o,i,h)}o=a+1}}replace(e,t,i){if([e,t]=ii(this,e,t),i.lines<this.lines)for(let s=0,r=0;s<this.children.length;s++){let o=this.children[s],l=r+o.length;if(e>=r&&t<=l){let a=o.replace(e-r,t-r,i),h=this.lines-o.lines+a.lines;if(a.lines<h>>4&&a.lines>h>>6){let c=this.children.slice();return c[s]=a,new n(c,this.length-(t-e)+i.length)}return super.replace(r,l,a)}r=l+1}return super.replace(e,t,i)}sliceString(e,t=this.length,i=`
`){[e,t]=ii(this,e,t);let s="";for(let r=0,o=0;r<this.children.length&&o<=t;r++){let l=this.children[r],a=o+l.length;o>e&&r&&(s+=i),e<a&&t>o&&(s+=l.sliceString(e-o,t-o,i)),o=a+1}return s}flatten(e){for(let t of this.children)t.flatten(e)}scanIdentical(e,t){if(!(e instanceof n))return 0;let i=0,[s,r,o,l]=t>0?[0,0,this.children.length,e.children.length]:[this.children.length-1,e.children.length-1,-1,-1];for(;;s+=t,r+=t){if(s==o||r==l)return i;let a=this.children[s],h=e.children[r];if(a!=h)return i+a.scanIdentical(h,t);i+=a.length+1}}static from(e,t=e.reduce((i,s)=>i+s.length+1,-1)){let i=0;for(let d of e)i+=d.lines;if(i<32){let d=[];for(let p of e)p.flatten(d);return new Ae(d,t)}let s=Math.max(32,i>>5),r=s<<1,o=s>>1,l=[],a=0,h=-1,c=[];function f(d){let p;if(d.lines>r&&d instanceof n)for(let m of d.children)f(m);else d.lines>o&&(a>o||!a)?(u(),l.push(d)):d instanceof Ae&&a&&(p=c[c.length-1])instanceof Ae&&d.lines+p.lines<=32?(a+=d.lines,h+=d.length+1,c[c.length-1]=new Ae(p.text.concat(d.text),p.length+1+d.length)):(a+d.lines>s&&u(),a+=d.lines,h+=d.length+1,c.push(d))}function u(){a!=0&&(l.push(c.length==1?c[0]:n.from(c,h)),h=-1,a=c.length=0)}for(let d of e)f(d);return u(),l.length==1?l[0]:new n(l,t)}};N.empty=new Ae([""],0);function Zu(n){let e=-1;for(let t of n)e+=t.length+1;return e}function Tn(n,e,t=0,i=1e9){for(let s=0,r=0,o=!0;r<n.length&&s<=i;r++){let l=n[r],a=s+l.length;a>=t&&(a>i&&(l=l.slice(0,i-s)),s<t&&(l=l.slice(t-s)),o?(e[e.length-1]+=l,o=!1):e.push(l)),s=a+1}return e}function ca(n,e,t){return Tn(n,[""],e,t)}var Lt=class{constructor(e,t=1){this.dir=t,this.done=!1,this.lineBreak=!1,this.value="",this.nodes=[e],this.offsets=[t>0?1:(e instanceof Ae?e.text.length:e.children.length)<<1]}nextInner(e,t){for(this.done=this.lineBreak=!1;;){let i=this.nodes.length-1,s=this.nodes[i],r=this.offsets[i],o=r>>1,l=s instanceof Ae?s.text.length:s.children.length;if(o==(t>0?l:0)){if(i==0)return this.done=!0,this.value="",this;t>0&&this.offsets[i-1]++,this.nodes.pop(),this.offsets.pop()}else if((r&1)==(t>0?0:1)){if(this.offsets[i]+=t,e==0)return this.lineBreak=!0,this.value=`
`,this;e--}else if(s instanceof Ae){let a=s.text[o+(t<0?-1:0)];if(this.offsets[i]+=t,a.length>Math.max(0,e))return this.value=e==0?a:t>0?a.slice(e):a.slice(0,a.length-e),this;e-=a.length}else{let a=s.children[o+(t<0?-1:0)];e>a.length?(e-=a.length,this.offsets[i]+=t):(t<0&&this.offsets[i]--,this.nodes.push(a),this.offsets.push(t>0?1:(a instanceof Ae?a.text.length:a.children.length)<<1))}}}next(e=0){return e<0&&(this.nextInner(-e,-this.dir),e=this.value.length),this.nextInner(e,this.dir)}},Dn=class{constructor(e,t,i){this.value="",this.done=!1,this.cursor=new Lt(e,t>i?-1:1),this.pos=t>i?e.length:0,this.from=Math.min(t,i),this.to=Math.max(t,i)}nextInner(e,t){if(t<0?this.pos<=this.from:this.pos>=this.to)return this.value="",this.done=!0,this;e+=Math.max(0,t<0?this.pos-this.to:this.from-this.pos);let i=t<0?this.pos-this.from:this.to-this.pos;e>i&&(e=i),i-=e;let{value:s}=this.cursor.next(e);return this.pos+=(s.length+e)*t,this.value=s.length<=i?s:t<0?s.slice(s.length-i):s.slice(0,i),this.done=!this.value,this}next(e=0){return e<0?e=Math.max(e,this.from-this.pos):e>0&&(e=Math.min(e,this.to-this.pos)),this.nextInner(e,this.cursor.dir)}get lineBreak(){return this.cursor.lineBreak&&this.value!=""}},On=class{constructor(e){this.inner=e,this.afterBreak=!0,this.value="",this.done=!1}next(e=0){let{done:t,lineBreak:i,value:s}=this.inner.next(e);return t&&this.afterBreak?(this.value="",this.afterBreak=!1):t?(this.done=!0,this.value=""):i?this.afterBreak?this.value="":(this.afterBreak=!0,this.next()):(this.value=s,this.afterBreak=!1),this}get lineBreak(){return!1}};typeof Symbol<"u"&&(N.prototype[Symbol.iterator]=function(){return this.iter()},Lt.prototype[Symbol.iterator]=Dn.prototype[Symbol.iterator]=On.prototype[Symbol.iterator]=function(){return this});var fr=class{constructor(e,t,i,s){this.from=e,this.to=t,this.number=i,this.text=s}get length(){return this.to-this.from}};function ii(n,e,t){return e=Math.max(0,Math.min(n.length,e)),[e,Math.max(e,Math.min(n.length,t))]}function ee(n,e,t=!0,i=!0){return oa(n,e,t,i)}function ed(n){return n>=56320&&n<57344}function td(n){return n>=55296&&n<56320}function ae(n,e){let t=n.charCodeAt(e);if(!td(t)||e+1==n.length)return t;let i=n.charCodeAt(e+1);return ed(i)?(t-55296<<10)+(i-56320)+65536:t}function Ri(n){return n<=65535?String.fromCharCode(n):(n-=65536,String.fromCharCode((n>>10)+55296,(n&1023)+56320))}function Me(n){return n<65536?1:2}var ur=/\r\n?|\n/,ne=(function(n){return n[n.Simple=0]="Simple",n[n.TrackDel=1]="TrackDel",n[n.TrackBefore=2]="TrackBefore",n[n.TrackAfter=3]="TrackAfter",n})(ne||(ne={})),rt=class n{constructor(e){this.sections=e}get length(){let e=0;for(let t=0;t<this.sections.length;t+=2)e+=this.sections[t];return e}get newLength(){let e=0;for(let t=0;t<this.sections.length;t+=2){let i=this.sections[t+1];e+=i<0?this.sections[t]:i}return e}get empty(){return this.sections.length==0||this.sections.length==2&&this.sections[1]<0}iterGaps(e){for(let t=0,i=0,s=0;t<this.sections.length;){let r=this.sections[t++],o=this.sections[t++];o<0?(e(i,s,r),s+=r):s+=o,i+=r}}iterChangedRanges(e,t=!1){dr(this,e,t)}get invertedDesc(){let e=[];for(let t=0;t<this.sections.length;){let i=this.sections[t++],s=this.sections[t++];s<0?e.push(i,s):e.push(s,i)}return new n(e)}composeDesc(e){return this.empty?e:e.empty?this:ma(this,e)}mapDesc(e,t=!1){return e.empty?this:pr(this,e,t)}mapPos(e,t=-1,i=ne.Simple){let s=0,r=0;for(let o=0;o<this.sections.length;){let l=this.sections[o++],a=this.sections[o++],h=s+l;if(a<0){if(h>e)return r+(e-s);r+=l}else{if(i!=ne.Simple&&h>=e&&(i==ne.TrackDel&&s<e&&h>e||i==ne.TrackBefore&&s<e||i==ne.TrackAfter&&h>e))return null;if(h>e||h==e&&t<0&&!l)return e==s||t<0?r:r+a;r+=a}s=h}if(e>s)throw new RangeError(`Position ${e} is out of range for changeset of length ${s}`);return r}touchesRange(e,t=e){for(let i=0,s=0;i<this.sections.length&&s<=t;){let r=this.sections[i++],o=this.sections[i++],l=s+r;if(o>=0&&s<=t&&l>=e)return s<e&&l>t?"cover":!0;s=l}return!1}toString(){let e="";for(let t=0;t<this.sections.length;){let i=this.sections[t++],s=this.sections[t++];e+=(e?" ":"")+i+(s>=0?":"+s:"")}return e}toJSON(){return this.sections}static fromJSON(e){if(!Array.isArray(e)||e.length%2||e.some(t=>typeof t!="number"))throw new RangeError("Invalid JSON representation of ChangeDesc");return new n(e)}static create(e){return new n(e)}},me=class n extends rt{constructor(e,t){super(e),this.inserted=t}apply(e){if(this.length!=e.length)throw new RangeError("Applying change set to a document with the wrong length");return dr(this,(t,i,s,r,o)=>e=e.replace(s,s+(i-t),o),!1),e}mapDesc(e,t=!1){return pr(this,e,t,!0)}invert(e){let t=this.sections.slice(),i=[];for(let s=0,r=0;s<t.length;s+=2){let o=t[s],l=t[s+1];if(l>=0){t[s]=l,t[s+1]=o;let a=s>>1;for(;i.length<a;)i.push(N.empty);i.push(o?e.slice(r,r+o):N.empty)}r+=o}return new n(t,i)}compose(e){return this.empty?e:e.empty?this:ma(this,e,!0)}map(e,t=!1){return e.empty?this:pr(this,e,t,!0)}iterChanges(e,t=!1){dr(this,e,t)}get desc(){return rt.create(this.sections)}filter(e){let t=[],i=[],s=[],r=new Et(this);e:for(let o=0,l=0;;){let a=o==e.length?1e9:e[o++];for(;l<a||l==a&&r.len==0;){if(r.done)break e;let c=Math.min(r.len,a-l);fe(s,c,-1);let f=r.ins==-1?-1:r.off==0?r.ins:0;fe(t,c,f),f>0&&ut(i,t,r.text),r.forward(c),l+=c}let h=e[o++];for(;l<h;){if(r.done)break e;let c=Math.min(r.len,h-l);fe(t,c,-1),fe(s,c,r.ins==-1?-1:r.off==0?r.ins:0),r.forward(c),l+=c}}return{changes:new n(t,i),filtered:rt.create(s)}}toJSON(){let e=[];for(let t=0;t<this.sections.length;t+=2){let i=this.sections[t],s=this.sections[t+1];s<0?e.push(i):s==0?e.push([i]):e.push([i].concat(this.inserted[t>>1].toJSON()))}return e}static of(e,t,i){let s=[],r=[],o=0,l=null;function a(c=!1){if(!c&&!s.length)return;o<t&&fe(s,t-o,-1);let f=new n(s,r);l=l?l.compose(f.map(l)):f,s=[],r=[],o=0}function h(c){if(Array.isArray(c))for(let f of c)h(f);else if(c instanceof n){if(c.length!=t)throw new RangeError(`Mismatched change set length (got ${c.length}, expected ${t})`);a(),l=l?l.compose(c.map(l)):c}else{let{from:f,to:u=f,insert:d}=c;if(f>u||f<0||u>t)throw new RangeError(`Invalid change range ${f} to ${u} (in doc of length ${t})`);let p=d?typeof d=="string"?N.of(d.split(i||ur)):d:N.empty,m=p.length;if(f==u&&m==0)return;f<o&&a(),f>o&&fe(s,f-o,-1),fe(s,u-f,m),ut(r,s,p),o=u}}return h(e),a(!l),l}static empty(e){return new n(e?[e,-1]:[],[])}static fromJSON(e){if(!Array.isArray(e))throw new RangeError("Invalid JSON representation of ChangeSet");let t=[],i=[];for(let s=0;s<e.length;s++){let r=e[s];if(typeof r=="number")t.push(r,-1);else{if(!Array.isArray(r)||typeof r[0]!="number"||r.some((o,l)=>l&&typeof o!="string"))throw new RangeError("Invalid JSON representation of ChangeSet");if(r.length==1)t.push(r[0],0);else{for(;i.length<s;)i.push(N.empty);i[s]=N.of(r.slice(1)),t.push(r[0],i[s].length)}}}return new n(t,i)}static createSet(e,t){return new n(e,t)}};function fe(n,e,t,i=!1){if(e==0&&t<=0)return;let s=n.length-2;s>=0&&t<=0&&t==n[s+1]?n[s]+=e:s>=0&&e==0&&n[s]==0?n[s+1]+=t:i?(n[s]+=e,n[s+1]+=t):n.push(e,t)}function ut(n,e,t){if(t.length==0)return;let i=e.length-2>>1;if(i<n.length)n[n.length-1]=n[n.length-1].append(t);else{for(;n.length<i;)n.push(N.empty);n.push(t)}}function dr(n,e,t){let i=n.inserted;for(let s=0,r=0,o=0;o<n.sections.length;){let l=n.sections[o++],a=n.sections[o++];if(a<0)s+=l,r+=l;else{let h=s,c=r,f=N.empty;for(;h+=l,c+=a,a&&i&&(f=f.append(i[o-2>>1])),!(t||o==n.sections.length||n.sections[o+1]<0);)l=n.sections[o++],a=n.sections[o++];e(s,h,r,c,f),s=h,r=c}}}function pr(n,e,t,i=!1){let s=[],r=i?[]:null,o=new Et(n),l=new Et(e);for(let a=-1;;){if(o.done&&l.len||l.done&&o.len)throw new Error("Mismatched change set lengths");if(o.ins==-1&&l.ins==-1){let h=Math.min(o.len,l.len);fe(s,h,-1),o.forward(h),l.forward(h)}else if(l.ins>=0&&(o.ins<0||a==o.i||o.off==0&&(l.len<o.len||l.len==o.len&&!t))){let h=l.len;for(fe(s,l.ins,-1);h;){let c=Math.min(o.len,h);o.ins>=0&&a<o.i&&o.len<=c&&(fe(s,0,o.ins),r&&ut(r,s,o.text),a=o.i),o.forward(c),h-=c}l.next()}else if(o.ins>=0){let h=0,c=o.len;for(;c;)if(l.ins==-1){let f=Math.min(c,l.len);h+=f,c-=f,l.forward(f)}else if(l.ins==0&&l.len<c)c-=l.len,l.next();else break;fe(s,h,a<o.i?o.ins:0),r&&a<o.i&&ut(r,s,o.text),a=o.i,o.forward(o.len-c)}else{if(o.done&&l.done)return r?me.createSet(s,r):rt.create(s);throw new Error("Mismatched change set lengths")}}}function ma(n,e,t=!1){let i=[],s=t?[]:null,r=new Et(n),o=new Et(e);for(let l=!1;;){if(r.done&&o.done)return s?me.createSet(i,s):rt.create(i);if(r.ins==0)fe(i,r.len,0,l),r.next();else if(o.len==0&&!o.done)fe(i,0,o.ins,l),s&&ut(s,i,o.text),o.next();else{if(r.done||o.done)throw new Error("Mismatched change set lengths");{let a=Math.min(r.len2,o.len),h=i.length;if(r.ins==-1){let c=o.ins==-1?-1:o.off?0:o.ins;fe(i,a,c,l),s&&c&&ut(s,i,o.text)}else o.ins==-1?(fe(i,r.off?0:r.len,a,l),s&&ut(s,i,r.textBit(a))):(fe(i,r.off?0:r.len,o.off?0:o.ins,l),s&&!o.off&&ut(s,i,o.text));l=(r.ins>a||o.ins>=0&&o.len>a)&&(l||i.length>h),r.forward2(a),o.forward(a)}}}}var Et=class{constructor(e){this.set=e,this.i=0,this.next()}next(){let{sections:e}=this.set;this.i<e.length?(this.len=e[this.i++],this.ins=e[this.i++]):(this.len=0,this.ins=-2),this.off=0}get done(){return this.ins==-2}get len2(){return this.ins<0?this.len:this.ins}get text(){let{inserted:e}=this.set,t=this.i-2>>1;return t>=e.length?N.empty:e[t]}textBit(e){let{inserted:t}=this.set,i=this.i-2>>1;return i>=t.length&&!e?N.empty:t[i].slice(this.off,e==null?void 0:this.off+e)}forward(e){e==this.len?this.next():(this.len-=e,this.off+=e)}forward2(e){this.ins==-1?this.forward(e):e==this.ins?this.next():(this.ins-=e,this.off+=e)}},Dt=class n{constructor(e,t,i,s){this.from=e,this.to=t,this.flags=i,this.goalColumn=s}get anchor(){return this.flags&32?this.to:this.from}get head(){return this.flags&32?this.from:this.to}get empty(){return this.from==this.to}get assoc(){return this.flags&8?-1:this.flags&16?1:0}get undirectional(){return(this.flags&64)>0}get bidiLevel(){let e=this.flags&7;return e==7?null:e}map(e,t=-1){let i,s;return this.empty?i=s=e.mapPos(this.from,t):(i=e.mapPos(this.from,1),s=e.mapPos(this.to,-1)),i==this.from&&s==this.to?this:new n(i,s,this.flags,this.goalColumn)}extend(e,t=e,i=0){if(e<=this.anchor&&t>=this.anchor)return y.range(e,t,void 0,void 0,i);let s=Math.abs(e-this.anchor)>Math.abs(t-this.anchor)?e:t;return y.range(this.anchor,s,void 0,void 0,i)}eq(e,t=!1){return this.anchor==e.anchor&&this.head==e.head&&this.goalColumn==e.goalColumn&&(!t||!this.empty||this.assoc==e.assoc)}toJSON(){return{anchor:this.anchor,head:this.head}}static fromJSON(e){if(!e||typeof e.anchor!="number"||typeof e.head!="number")throw new RangeError("Invalid JSON representation for SelectionRange");return y.range(e.anchor,e.head)}static create(e,t,i,s){return new n(e,t,i,s)}},y=class n{constructor(e,t){this.ranges=e,this.mainIndex=t}map(e,t=-1){return e.empty?this:n.create(this.ranges.map(i=>i.map(e,t)),this.mainIndex)}eq(e,t=!1){if(this.ranges.length!=e.ranges.length||this.mainIndex!=e.mainIndex)return!1;for(let i=0;i<this.ranges.length;i++)if(!this.ranges[i].eq(e.ranges[i],t))return!1;return!0}get main(){return this.ranges[this.mainIndex]}asSingle(){return this.ranges.length==1?this:new n([this.main],0)}addRange(e,t=!0){return n.create([e].concat(this.ranges),t?0:this.mainIndex+1)}replaceRange(e,t=this.mainIndex){let i=this.ranges.slice();return i[t]=e,n.create(i,this.mainIndex)}toJSON(){return{ranges:this.ranges.map(e=>e.toJSON()),main:this.mainIndex}}static fromJSON(e){if(!e||!Array.isArray(e.ranges)||typeof e.main!="number"||e.main>=e.ranges.length)throw new RangeError("Invalid JSON representation for EditorSelection");return new n(e.ranges.map(t=>Dt.fromJSON(t)),e.main)}static single(e,t=e){return new n([n.range(e,t)],0)}static create(e,t=0){if(e.length==0)throw new RangeError("A selection needs at least one range");for(let i=0,s=0;s<e.length;s++){let r=e[s];if(r.empty?r.from<=i:r.from<i)return n.normalized(e.slice(),t);i=r.to}return new n(e,t)}static cursor(e,t=0,i,s){return Dt.create(e,e,(t==0?0:t<0?8:16)|(i==null?7:Math.min(6,i)),s)}static range(e,t,i,s,r){let o=s==null?7:Math.min(6,s);return!r&&e!=t&&(r=t<e?1:-1),r&&(o|=r<0?8:16),t<e?Dt.create(t,e,o|32,i):Dt.create(e,t,o,i)}static undirectionalRange(e,t){return Dt.create(e,t,64,void 0)}static normalized(e,t=0){let i=e[t];e.sort((s,r)=>s.from-r.from),t=e.indexOf(i);for(let s=1;s<e.length;s++){let r=e[s],o=e[s-1];if(r.empty?r.from<=o.to:r.from<o.to){let l=o.from,a=Math.max(r.to,o.to);s<=t&&t--,e.splice(--s,2,r.anchor>r.head?n.range(a,l):n.range(l,a))}}return new n(e,t)}};function ga(n,e){for(let t of n.ranges)if(t.to>e)throw new RangeError("Selection points outside of document")}var Cr=0,M=class n{constructor(e,t,i,s,r){this.combine=e,this.compareInput=t,this.compare=i,this.isStatic=s,this.id=Cr++,this.default=e([]),this.extensions=typeof r=="function"?r(this):r}get reader(){return this}static define(e={}){return new n(e.combine||(t=>t),e.compareInput||((t,i)=>t===i),e.compare||(e.combine?(t,i)=>t===i:Ar),!!e.static,e.enables)}of(e){return new ei([],this,0,e)}compute(e,t){if(this.isStatic)throw new Error("Can't compute a static facet");return new ei(e,this,1,t)}computeN(e,t){if(this.isStatic)throw new Error("Can't compute a static facet");return new ei(e,this,2,t)}from(e,t){return t||(t=i=>i),this.compute([e],i=>t(i.field(e)))}};function Ar(n,e){return n==e||n.length==e.length&&n.every((t,i)=>t===e[i])}var ei=class{constructor(e,t,i,s){this.dependencies=e,this.facet=t,this.type=i,this.value=s,this.id=Cr++}dynamicSlot(e){var t;let i=this.value,s=this.facet.compareInput,r=this.id,o=e[r]>>1,l=this.type==2,a=!1,h=!1,c=[];for(let f of this.dependencies)f=="doc"?a=!0:f=="selection"?h=!0:(((t=e[f.id])!==null&&t!==void 0?t:1)&1)==0&&c.push(e[f.id]);return{create(f){return f.values[o]=i(f),1},update(f,u){if(a&&u.docChanged||h&&(u.docChanged||u.selection)||mr(f,c)){let d=i(f);if(l?!fa(d,f.values[o],s):!s(d,f.values[o]))return f.values[o]=d,1}return 0},reconfigure:(f,u)=>{let d,p=u.config.address[r];if(p!=null){let m=En(u,p);if(this.dependencies.every(g=>g instanceof M?u.facet(g)===f.facet(g):g instanceof Y?u.field(g,!1)==f.field(g,!1):!0)||(l?fa(d=i(f),m,s):s(d=i(f),m)))return f.values[o]=m,0}else d=i(f);return f.values[o]=d,1}}}get extension(){return this}};function fa(n,e,t){if(n.length!=e.length)return!1;for(let i=0;i<n.length;i++)if(!t(n[i],e[i]))return!1;return!0}function mr(n,e){let t=!1;for(let i of e)Oi(n,i)&1&&(t=!0);return t}function id(n,e,t){let i=t.map(a=>n[a.id]),s=t.map(a=>a.type),r=i.filter(a=>!(a&1)),o=n[e.id]>>1;function l(a){let h=[];for(let c=0;c<i.length;c++){let f=En(a,i[c]);if(s[c]==2)for(let u of f)h.push(u);else h.push(f)}return e.combine(h)}return{create(a){for(let h of i)Oi(a,h);return a.values[o]=l(a),1},update(a,h){if(!mr(a,r))return 0;let c=l(a);return e.compare(c,a.values[o])?0:(a.values[o]=c,1)},reconfigure(a,h){let c=mr(a,i),f=h.config.facets[e.id],u=h.facet(e);if(f&&!c&&Ar(t,f))return a.values[o]=u,0;let d=l(a);return e.compare(d,u)?(a.values[o]=u,0):(a.values[o]=d,1)}}}var Cn=M.define({static:!0}),Y=class n{constructor(e,t,i,s,r){this.id=e,this.createF=t,this.updateF=i,this.compareF=s,this.spec=r,this.provides=void 0}static define(e){let t=new n(Cr++,e.create,e.update,e.compare||((i,s)=>i===s),e);return e.provide&&(t.provides=e.provide(t)),t}create(e){let t=e.facet(Cn).find(i=>i.field==this);return(t?.create||this.createF)(e)}slot(e){let t=e[this.id]>>1;return{create:i=>(i.values[t]=this.create(i),1),update:(i,s)=>{let r=i.values[t],o=this.updateF(r,s);return this.compareF(r,o)?0:(i.values[t]=o,1)},reconfigure:(i,s)=>{let r=i.facet(Cn),o=s.facet(Cn),l;return(l=r.find(a=>a.field==this))&&l!=o.find(a=>a.field==this)?(i.values[t]=l.create(i),1):s.config.address[this.id]!=null?(i.values[t]=s.field(this),0):(i.values[t]=this.create(i),1)}}}init(e){return[this,Cn.of({field:this,create:e})]}get extension(){return this}},Ot={lowest:4,low:3,default:2,high:1,highest:0};function Di(n){return e=>new Bn(e,n)}var Ie={highest:Di(Ot.highest),high:Di(Ot.high),default:Di(Ot.default),low:Di(Ot.low),lowest:Di(Ot.lowest)},Bn=class{constructor(e,t){this.inner=e,this.prec=t}get extension(){return this}},Rt=class n{of(e){return new Bi(this,e)}reconfigure(e){return n.reconfigure.of({compartment:this,extension:e})}get(e){return e.config.compartments.get(this)}},Bi=class{constructor(e,t){this.compartment=e,this.inner=t}get extension(){return this}},Ln=class n{constructor(e,t,i,s,r,o){for(this.base=e,this.compartments=t,this.dynamicSlots=i,this.address=s,this.staticValues=r,this.facets=o,this.statusTemplate=[];this.statusTemplate.length<i.length;)this.statusTemplate.push(0)}staticFacet(e){let t=this.address[e.id];return t==null?e.default:this.staticValues[t>>1]}static resolve(e,t,i){let s=[],r=Object.create(null),o=new Map;for(let u of nd(e,t,o))u instanceof Y?s.push(u):(r[u.facet.id]||(r[u.facet.id]=[])).push(u);let l=Object.create(null),a=[],h=[];for(let u of s)l[u.id]=h.length<<1,h.push(d=>u.slot(d));let c=i?.config.facets;for(let u in r){let d=r[u],p=d[0].facet,m=c&&c[u]||[];if(d.every(g=>g.type==0))if(l[p.id]=a.length<<1|1,Ar(m,d))a.push(i.facet(p));else{let g=p.combine(d.map(b=>b.value));a.push(i&&p.compare(g,i.facet(p))?i.facet(p):g)}else{for(let g of d)g.type==0?(l[g.id]=a.length<<1|1,a.push(g.value)):(l[g.id]=h.length<<1,h.push(b=>g.dynamicSlot(b)));l[p.id]=h.length<<1,h.push(g=>id(g,p,d))}}let f=h.map(u=>u(l));return new n(e,o,f,l,a,r)}};function nd(n,e,t){let i=[[],[],[],[],[]],s=new Map;function r(o,l){let a=s.get(o);if(a!=null){if(a<=l)return;let h=i[a].indexOf(o);h>-1&&i[a].splice(h,1),o instanceof Bi&&t.delete(o.compartment)}if(s.set(o,l),Array.isArray(o))for(let h of o)r(h,l);else if(o instanceof Bi){if(t.has(o.compartment))throw new RangeError("Duplicate use of compartment in extensions");let h=e.get(o.compartment)||o.inner;t.set(o.compartment,h),r(h,l)}else if(o instanceof Bn)r(o.inner,o.prec);else if(o instanceof Y)i[l].push(o),o.provides&&r(o.provides,l);else if(o instanceof ei)i[l].push(o),o.facet.extensions&&r(o.facet.extensions,Ot.default);else{let h=o.extension;if(!h)throw new Error(`Unrecognized extension value in extension set (${o}).`);if(h==o)throw new Error(`Unrecognized extension value in extension set (${o}). This sometimes happens because multiple instances of @codemirror/state are loaded, breaking instanceof checks.`);r(h,l)}}return r(n,Ot.default),i.reduce((o,l)=>o.concat(l))}function Oi(n,e){if(e&1)return 2;let t=e>>1,i=n.status[t];if(i==4)throw new Error("Cyclic dependency between fields and/or facets");if(i&2)return i;n.status[t]=4;let s=n.computeSlot(n,n.config.dynamicSlots[t]);return n.status[t]=2|s}function En(n,e){return e&1?n.config.staticValues[e>>1]:n.values[e>>1]}var ba=M.define(),gr=M.define({combine:n=>n.some(e=>e),static:!0}),ya=M.define({combine:n=>n.length?n[0]:void 0,static:!0}),xa=M.define(),wa=M.define(),ka=M.define(),va=M.define({combine:n=>n.length?n[0]:!1}),we=class{constructor(e,t){this.type=e,this.value=t}static define(){return new br}},br=class{of(e){return new we(this,e)}},yr=class{constructor(e){this.map=e}of(e){return new L(this,e)}},L=class n{constructor(e,t){this.type=e,this.value=t}map(e){let t=this.type.map(this.value,e);return t===void 0?void 0:t==this.value?this:new n(this.type,t)}is(e){return this.type==e}static define(e={}){return new yr(e.map||(t=>t))}static mapEffects(e,t){if(!e.length)return e;let i=[];for(let s of e){let r=s.map(t);r&&i.push(r)}return i}};L.reconfigure=L.define();L.appendConfig=L.define();var te=class n{constructor(e,t,i,s,r,o){this.startState=e,this.changes=t,this.selection=i,this.effects=s,this.annotations=r,this.scrollIntoView=o,this._doc=null,this._state=null,i&&ga(i,t.newLength),r.some(l=>l.type==n.time)||(this.annotations=r.concat(n.time.of(Date.now())))}static create(e,t,i,s,r,o){return new n(e,t,i,s,r,o)}get newDoc(){return this._doc||(this._doc=this.changes.apply(this.startState.doc))}get newSelection(){return this.selection||this.startState.selection.map(this.changes)}get state(){return this._state||this.startState.applyTransaction(this),this._state}annotation(e){for(let t of this.annotations)if(t.type==e)return t.value}get docChanged(){return!this.changes.empty}get reconfigured(){return this.startState.config!=this.state.config}isUserEvent(e){let t=this.annotation(n.userEvent);return!!(t&&(t==e||t.length>e.length&&t.slice(0,e.length)==e&&t[e.length]=="."))}};te.time=we.define();te.userEvent=we.define();te.addToHistory=we.define();te.remote=we.define();function sd(n,e){let t=[];for(let i=0,s=0;;){let r,o;if(i<n.length&&(s==e.length||e[s]>=n[i]))r=n[i++],o=n[i++];else if(s<e.length)r=e[s++],o=e[s++];else return t;!t.length||t[t.length-1]<r?t.push(r,o):t[t.length-1]<o&&(t[t.length-1]=o)}}function Sa(n,e,t){var i;let s,r,o;return t?(s=e.changes,r=me.empty(e.changes.length),o=n.changes.compose(e.changes)):(s=e.changes.map(n.changes),r=n.changes.mapDesc(e.changes,!0),o=n.changes.compose(s)),{changes:o,selection:e.selection?e.selection.map(r):(i=n.selection)===null||i===void 0?void 0:i.map(s),effects:L.mapEffects(n.effects,s).concat(L.mapEffects(e.effects,r)),annotations:n.annotations.length?n.annotations.concat(e.annotations):e.annotations,scrollIntoView:n.scrollIntoView||e.scrollIntoView}}function xr(n,e,t){let i=e.selection,s=ti(e.annotations);return e.userEvent&&(s=s.concat(te.userEvent.of(e.userEvent))),{changes:e.changes instanceof me?e.changes:me.of(e.changes||[],t,n.facet(ya)),selection:i&&(i instanceof y?i:y.single(i.anchor,i.head)),effects:ti(e.effects),annotations:s,scrollIntoView:!!e.scrollIntoView}}function Ca(n,e,t){let i=xr(n,e.length?e[0]:{},n.doc.length);e.length&&e[0].filter===!1&&(t=!1);for(let r=1;r<e.length;r++){e[r].filter===!1&&(t=!1);let o=!!e[r].sequential;i=Sa(i,xr(n,e[r],o?i.changes.newLength:n.doc.length),o)}let s=te.create(n,i.changes,i.selection,i.effects,i.annotations,i.scrollIntoView);return od(t?rd(s):s)}function rd(n){let e=n.startState,t=!0;for(let s of e.facet(xa)){let r=s(n);if(r===!1){t=!1;break}Array.isArray(r)&&(t=t===!0?r:sd(t,r))}if(t!==!0){let s,r;if(t===!1)r=n.changes.invertedDesc,s=me.empty(e.doc.length);else{let o=n.changes.filter(t);s=o.changes,r=o.filtered.mapDesc(o.changes).invertedDesc}n=te.create(e,s,n.selection&&n.selection.map(r),L.mapEffects(n.effects,r),n.annotations,n.scrollIntoView)}let i=e.facet(wa);for(let s=i.length-1;s>=0;s--){let r=i[s](n);r instanceof te?n=r:Array.isArray(r)&&r.length==1&&r[0]instanceof te?n=r[0]:n=Ca(e,ti(r),!1)}return n}function od(n){let e=n.startState,t=e.facet(ka),i=n;for(let s=t.length-1;s>=0;s--){let r=t[s](n);r&&Object.keys(r).length&&(i=Sa(i,xr(e,r,n.changes.newLength),!0))}return i==n?n:te.create(e,n.changes,n.selection,i.effects,i.annotations,i.scrollIntoView)}var ld=[];function ti(n){return n==null?ld:Array.isArray(n)?n:[n]}var $=(function(n){return n[n.Word=0]="Word",n[n.Space=1]="Space",n[n.Other=2]="Other",n})($||($={})),ad=/[\u00df\u0587\u0590-\u05f4\u0600-\u06ff\u3040-\u309f\u30a0-\u30ff\u3400-\u4db5\u4e00-\u9fcc\uac00-\ud7af]/,wr;try{wr=new RegExp("[\\p{Alphabetic}\\p{Number}_]","u")}catch{}function hd(n){if(wr)return wr.test(n);for(let e=0;e<n.length;e++){let t=n[e];if(/\w/.test(t)||t>"\x80"&&(t.toUpperCase()!=t.toLowerCase()||ad.test(t)))return!0}return!1}function cd(n){return e=>{if(!/\S/.test(e))return $.Space;if(hd(e))return $.Word;for(let t=0;t<n.length;t++)if(e.indexOf(n[t])>-1)return $.Word;return $.Other}}var W=class n{constructor(e,t,i,s,r,o){this.config=e,this.doc=t,this.selection=i,this.values=s,this.status=e.statusTemplate.slice(),this.computeSlot=r,o&&(o._state=this);for(let l=0;l<this.config.dynamicSlots.length;l++)Oi(this,l<<1);this.computeSlot=null}field(e,t=!0){let i=this.config.address[e.id];if(i==null){if(t)throw new RangeError("Field is not present in this state");return}return Oi(this,i),En(this,i)}update(...e){return Ca(this,e,!0)}applyTransaction(e){let t=this.config,{base:i,compartments:s}=t;for(let l of e.effects)l.is(Rt.reconfigure)?(t&&(s=new Map,t.compartments.forEach((a,h)=>s.set(h,a)),t=null),s.set(l.value.compartment,l.value.extension)):l.is(L.reconfigure)?(t=null,i=l.value):l.is(L.appendConfig)&&(t=null,i=ti(i).concat(l.value));let r;t?r=e.startState.values.slice():(t=Ln.resolve(i,s,this),r=new n(t,this.doc,this.selection,t.dynamicSlots.map(()=>null),(a,h)=>h.reconfigure(a,this),null).values);let o=e.startState.facet(gr)?e.newSelection:e.newSelection.asSingle();new n(t,e.newDoc,o,r,(l,a)=>a.update(l,e),e)}replaceSelection(e){return typeof e=="string"&&(e=this.toText(e)),this.changeByRange(t=>({changes:{from:t.from,to:t.to,insert:e},range:y.cursor(t.from+e.length)}))}changeByRange(e){let t=this.selection,i=e(t.ranges[0]),s=this.changes(i.changes),r=[i.range],o=ti(i.effects);for(let l=1;l<t.ranges.length;l++){let a=e(t.ranges[l]),h=this.changes(a.changes),c=h.map(s);for(let u=0;u<l;u++)r[u]=r[u].map(c);let f=s.mapDesc(h,!0);r.push(a.range.map(f)),s=s.compose(c),o=L.mapEffects(o,c).concat(L.mapEffects(ti(a.effects),f))}return{changes:s,selection:y.create(r,t.mainIndex),effects:o}}changes(e=[]){return e instanceof me?e:me.of(e,this.doc.length,this.facet(n.lineSeparator))}toText(e){return N.of(e.split(this.facet(n.lineSeparator)||ur))}sliceDoc(e=0,t=this.doc.length){return this.doc.sliceString(e,t,this.lineBreak)}facet(e){let t=this.config.address[e.id];return t==null?e.default:(Oi(this,t),En(this,t))}toJSON(e){let t={doc:this.sliceDoc(),selection:this.selection.toJSON()};if(e)for(let i in e){let s=e[i];s instanceof Y&&this.config.address[s.id]!=null&&(t[i]=s.spec.toJSON(this.field(e[i]),this))}return t}static fromJSON(e,t={},i){if(!e||typeof e.doc!="string")throw new RangeError("Invalid JSON representation for EditorState");let s=[];if(i){for(let r in i)if(Object.prototype.hasOwnProperty.call(e,r)){let o=i[r],l=e[r];s.push(o.init(a=>o.spec.fromJSON(l,a)))}}return n.create({doc:e.doc,selection:y.fromJSON(e.selection),extensions:t.extensions?s.concat([t.extensions]):s})}static create(e={}){let t=Ln.resolve(e.extensions||[],new Map),i=e.doc instanceof N?e.doc:N.of((e.doc||"").split(t.staticFacet(n.lineSeparator)||ur)),s=e.selection?e.selection instanceof y?e.selection:y.single(e.selection.anchor,e.selection.head):y.single(0);return ga(s,i.length),t.staticFacet(gr)||(s=s.asSingle()),new n(t,i,s,t.dynamicSlots.map(()=>null),(r,o)=>o.create(r),null)}get tabSize(){return this.facet(n.tabSize)}get lineBreak(){return this.facet(n.lineSeparator)||`
`}get readOnly(){return this.facet(va)}phrase(e,...t){for(let i of this.facet(n.phrases))if(Object.prototype.hasOwnProperty.call(i,e)){e=i[e];break}return t.length&&(e=e.replace(/\$(\$|\d*)/g,(i,s)=>{if(s=="$")return"$";let r=+(s||1);return!r||r>t.length?i:t[r-1]})),e}languageDataAt(e,t,i=-1){let s=[];for(let r of this.facet(ba))for(let o of r(this,t,i))Object.prototype.hasOwnProperty.call(o,e)&&s.push(o[e]);return s}charCategorizer(e){let t=this.languageDataAt("wordChars",e);return cd(t.length?t[0]:"")}wordAt(e){let{text:t,from:i,length:s}=this.doc.lineAt(e),r=this.charCategorizer(e),o=e-i,l=e-i;for(;o>0;){let a=ee(t,o,!1);if(r(t.slice(a,o))!=$.Word)break;o=a}for(;l<s;){let a=ee(t,l);if(r(t.slice(l,a))!=$.Word)break;l=a}return o==l?null:y.range(o+i,l+i)}};W.allowMultipleSelections=gr;W.tabSize=M.define({combine:n=>n.length?n[0]:4});W.lineSeparator=ya;W.readOnly=va;W.phrases=M.define({compare(n,e){let t=Object.keys(n),i=Object.keys(e);return t.length==i.length&&t.every(s=>n[s]==e[s])}});W.languageData=ba;W.changeFilter=xa;W.transactionFilter=wa;W.transactionExtender=ka;Rt.reconfigure=L.define();function ue(n,e,t={}){let i={};for(let s of n)for(let r of Object.keys(s)){let o=s[r],l=i[r];if(l===void 0)i[r]=o;else if(!(l===o||o===void 0))if(Object.hasOwnProperty.call(t,r))i[r]=t[r](l,o);else throw new Error("Config merge conflict for field "+r)}for(let s in e)i[s]===void 0&&(i[s]=e[s]);return i}var Pe=class{eq(e){return this==e}range(e,t=e){return Li.create(e,t,this)}};Pe.prototype.startSide=Pe.prototype.endSide=0;Pe.prototype.point=!1;Pe.prototype.mapMode=ne.TrackDel;function Mr(n,e){return n==e||n.constructor==e.constructor&&n.eq(e)}var Li=class n{constructor(e,t,i){this.from=e,this.to=t,this.value=i}static create(e,t,i){return new n(e,t,i)}};function kr(n,e){return n.from-e.from||n.value.startSide-e.value.startSide}var vr=class n{constructor(e,t,i,s){this.from=e,this.to=t,this.value=i,this.maxPoint=s}get length(){return Qt(this.to)}findIndex(e,t,i,s=0){let r=i?this.to:this.from;for(let o=s,l=r.length;;){if(o==l)return o;let a=o+l>>1,h=r[a]-e||(i?this.value[a].endSide:this.value[a].startSide)-t;if(a==o)return h>=0?o:l;h>=0?l=a:o=a+1}}between(e,t,i,s){for(let r=this.findIndex(t,-1e9,!0),o=this.findIndex(i,1e9,!1,r);r<o;r++)if(s(this.from[r]+e,this.to[r]+e,this.value[r])===!1)return!1}map(e,t,i,s,r){let o=[],l=[],a=[],h=-1,c=-1;e:for(let f=0;f<this.value.length;f++){let u=this.value[f],d=this.from[f]+e,p=this.to[f]+e,m,g;if(d==p){let b=t.mapPos(d,u.startSide,u.mapMode);if(b==null||(m=g=b,u.startSide!=u.endSide&&(g=t.mapPos(d,u.endSide),g<m)))continue}else if(m=t.mapPos(d,u.startSide),g=t.mapPos(p,u.endSide),m>g||m==g&&u.startSide>0&&u.endSide<=0)continue;if(!((g-m||u.endSide-u.startSide)<0))if(h<0&&(h=m),u.point&&(c=Math.max(c,g-m)),(m-i||u.startSide-s)>=0)o.push(u),l.push(m-h),a.push(g-h),i=g,s=u.endSide;else{if(m==g)for(let b=o.length;b>0;b--){if((m-(a[b-1]+h)||u.startSide-o[b-1].endSide)>=0){o.splice(b,0,u),l.splice(b,0,m-h),a.splice(b,0,g-h);continue e}if((m-(l[b-1]+h)||u.endSide-o[b-1].startSide)>0)break}r(m,g,u)}}return{mapped:o.length?new n(l,a,o,c):null,pos:h}}},H=class n{constructor(e,t,i,s){this.chunkPos=e,this.chunk=t,this.nextLayer=i,this.maxPoint=s}static create(e,t,i,s){return new n(e,t,i,s)}get length(){let e=this.chunk.length-1;return e<0?0:Math.max(this.chunkEnd(e),this.nextLayer.length)}get size(){if(this.isEmpty)return 0;let e=this.nextLayer.size;for(let t of this.chunk)e+=t.value.length;return e}chunkEnd(e){return this.chunkPos[e]+this.chunk[e].length}update(e){let{add:t=[],sort:i=!1,filterFrom:s=0,filterTo:r=this.length}=e,o=e.filter;if(t.length==0&&!o)return this;if(i&&(t=t.slice().sort(kr)),this.isEmpty)return t.length?n.of(t):this;let l=new Rn(this,null,-1).goto(0),a=0,h=[],c=new le;for(;l.value||a<t.length;)if(a<t.length&&(l.from-t[a].from||l.startSide-t[a].value.startSide)>=0){let f=t[a++];c.addInner(f.from,f.to,f.value,!1)||h.push(f)}else l.rangeIndex==1&&l.chunkIndex<this.chunk.length&&(a==t.length||this.chunkEnd(l.chunkIndex)<t[a].from)&&(!o||s>this.chunkEnd(l.chunkIndex)||r<this.chunkPos[l.chunkIndex])&&c.addChunk(this.chunkPos[l.chunkIndex],this.chunk[l.chunkIndex])?l.nextChunk():((!o||s>l.to||r<l.from||o(l.from,l.to,l.value))&&(c.addInner(l.from,l.to,l.value,!1)||h.push(Li.create(l.from,l.to,l.value))),l.next());return c.finishInner(this.nextLayer.isEmpty&&!h.length?n.empty:this.nextLayer.update({add:h,filter:o,filterFrom:s,filterTo:r}))}map(e){if(e.empty||this.isEmpty)return this;let t=[],i=[],s=-1,r,o=(a,h,c)=>{r||(r=new le),r.addRange(a,h,c,!1)};for(let a=0;a<this.chunk.length;a++){let h=this.chunkPos[a],c=this.chunk[a],f=e.touchesRange(h,h+c.length);if(f===!1)s=Math.max(s,c.maxPoint),t.push(c),i.push(e.mapPos(h));else if(f===!0){let[u,d]=t.length?[Qt(i)+Qt(t).length,Qt(Qt(t).value).endSide]:[-1,-1],{mapped:p,pos:m}=c.map(h,e,u,d,o);p&&(s=Math.max(s,p.maxPoint),t.push(p),i.push(m))}}let l=this.nextLayer.map(e);return r&&(l=r.finishInner(l)),t.length==0?l:new n(i,t,l||n.empty,s)}between(e,t,i){if(!this.isEmpty){for(let s=0;s<this.chunk.length;s++){let r=this.chunkPos[s],o=this.chunk[s];if(t>=r&&e<=r+o.length&&o.between(r,e-r,t-r,i)===!1)return}this.nextLayer.between(e,t,i)}}iter(e=0){return Ei.from([this]).goto(e)}get isEmpty(){return this.nextLayer==this}static iter(e,t=0){return Ei.from(e).goto(t)}static compare(e,t,i,s,r=-1){let o=e.filter(f=>f.maxPoint>0||!f.isEmpty&&f.maxPoint>=r),l=t.filter(f=>f.maxPoint>0||!f.isEmpty&&f.maxPoint>=r),a=ua(o,l,i),h=new Bt(o,a,r),c=new Bt(l,a,r);i.iterGaps((f,u,d)=>da(h,f,c,u,d,s)),i.empty&&i.length==0&&da(h,0,c,0,0,s)}static eq(e,t,i=0,s){s==null&&(s=999999999);let r=e.filter(c=>!c.isEmpty&&t.indexOf(c)<0),o=t.filter(c=>!c.isEmpty&&e.indexOf(c)<0);if(r.length!=o.length)return!1;if(!r.length)return!0;let l=ua(r,o),a=new Bt(r,l,0).goto(i),h=new Bt(o,l,0).goto(i);for(;;){if(a.to!=h.to||!Sr(a.active,h.active)||a.point&&(!h.point||!Mr(a.point,h.point)))return!1;if(a.to>s)return!0;a.next(),h.next()}}static spans(e,t,i,s,r=-1){let o=new Bt(e,null,r).goto(t),l=t,a=o.openStart;for(;;){let h=Math.min(o.to,i);if(o.point){let c=o.activeForPoint(o.to),f=o.pointFrom<t?c.length+1:o.point.startSide<0?c.length:Math.min(c.length,a);s.point(l,h,o.point,c,f,o.pointRank),a=Math.min(o.openEnd(h),c.length)}else h>l&&(s.span(l,h,o.active,a),a=o.openEnd(h));if(o.to>i)return a+(o.point&&o.to>i?1:0);l=o.to,o.next()}}static of(e,t=!1){let i=new le;for(let s of e instanceof Li?[e]:t?fd(e):e)i.add(s.from,s.to,s.value);return i.finish()}static join(e){if(!e.length)return n.empty;let t=Qt(e);for(let i=e.length-2;i>=0;i--)for(let s=e[i];s!=n.empty;s=s.nextLayer)t=new n(s.chunkPos,s.chunk,t,Math.max(s.maxPoint,t.maxPoint));return t}};H.empty=new H([],[],null,-1);function Qt(n){return n[n.length-1]}function fd(n){if(n.length>1)for(let e=n[0],t=1;t<n.length;t++){let i=n[t];if(kr(e,i)>0)return n.slice().sort(kr);e=i}return n}H.empty.nextLayer=H.empty;var le=class n{finishChunk(e){this.chunks.push(new vr(this.from,this.to,this.value,this.maxPoint)),this.chunkPos.push(this.chunkStart),this.chunkStart=-1,this.setMaxPoint=Math.max(this.setMaxPoint,this.maxPoint),this.maxPoint=-1,e&&(this.from=[],this.to=[],this.value=[])}constructor(){this.chunks=[],this.chunkPos=[],this.chunkStart=-1,this.last=null,this.lastFrom=-1e9,this.lastTo=-1e9,this.from=[],this.to=[],this.value=[],this.maxPoint=-1,this.setMaxPoint=-1,this.nextLayer=null}add(e,t,i){this.addRange(e,t,i,!0)}addRange(e,t,i,s){this.addInner(e,t,i,s)||(this.nextLayer||(this.nextLayer=new n)).addRange(e,t,i,s)}addInner(e,t,i,s){let r=e-this.lastTo||i.startSide-this.last.endSide;if(s&&r<=0&&(e-this.lastFrom||i.startSide-this.last.startSide)<0)throw new Error("Ranges must be added sorted by `from` position and `startSide`");return r<0?!1:(this.from.length==250&&this.finishChunk(!0),this.chunkStart<0&&(this.chunkStart=e),this.from.push(e-this.chunkStart),this.to.push(t-this.chunkStart),this.last=i,this.lastFrom=e,this.lastTo=t,this.value.push(i),i.point&&(this.maxPoint=Math.max(this.maxPoint,t-e)),!0)}addChunk(e,t){if((e-this.lastTo||t.value[0].startSide-this.last.endSide)<0)return!1;this.from.length&&this.finishChunk(!0),this.setMaxPoint=Math.max(this.setMaxPoint,t.maxPoint),this.chunks.push(t),this.chunkPos.push(e);let i=t.value.length-1;return this.last=t.value[i],this.lastFrom=t.from[i]+e,this.lastTo=t.to[i]+e,!0}finish(){return this.finishInner(H.empty)}finishInner(e){if(this.from.length&&this.finishChunk(!1),this.chunks.length==0)return e;let t=H.create(this.chunkPos,this.chunks,this.nextLayer?this.nextLayer.finishInner(e):e,this.setMaxPoint);return this.from=null,t}};function ua(n,e,t){let i=new Map;for(let r of n)for(let o=0;o<r.chunk.length;o++)r.chunk[o].maxPoint<=0&&i.set(r.chunk[o],r.chunkPos[o]);let s=new Set;for(let r of e)for(let o=0;o<r.chunk.length;o++){let l=i.get(r.chunk[o]);l!=null&&(t?t.mapPos(l):l)==r.chunkPos[o]&&!t?.touchesRange(l,l+r.chunk[o].length)&&s.add(r.chunk[o])}return s}var Rn=class{constructor(e,t,i,s=0){this.layer=e,this.skip=t,this.minPoint=i,this.rank=s}get startSide(){return this.value?this.value.startSide:0}get endSide(){return this.value?this.value.endSide:0}goto(e,t=-1e9){return this.chunkIndex=this.rangeIndex=0,this.gotoInner(e,t,!1),this}gotoInner(e,t,i){for(;this.chunkIndex<this.layer.chunk.length;){let s=this.layer.chunk[this.chunkIndex];if(!(this.skip&&this.skip.has(s)||this.layer.chunkEnd(this.chunkIndex)<e||s.maxPoint<this.minPoint))break;this.chunkIndex++,i=!1}if(this.chunkIndex<this.layer.chunk.length){let s=this.layer.chunk[this.chunkIndex].findIndex(e-this.layer.chunkPos[this.chunkIndex],t,!0);(!i||this.rangeIndex<s)&&this.setRangeIndex(s)}this.next()}forward(e,t){(this.to-e||this.endSide-t)<0&&this.gotoInner(e,t,!0)}next(){for(;;)if(this.chunkIndex==this.layer.chunk.length){this.from=this.to=1e9,this.value=null;break}else{let e=this.layer.chunkPos[this.chunkIndex],t=this.layer.chunk[this.chunkIndex],i=e+t.from[this.rangeIndex];if(this.from=i,this.to=e+t.to[this.rangeIndex],this.value=t.value[this.rangeIndex],this.setRangeIndex(this.rangeIndex+1),this.minPoint<0||this.value.point&&this.to-this.from>=this.minPoint)break}}setRangeIndex(e){if(e==this.layer.chunk[this.chunkIndex].value.length){if(this.chunkIndex++,this.skip)for(;this.chunkIndex<this.layer.chunk.length&&this.skip.has(this.layer.chunk[this.chunkIndex]);)this.chunkIndex++;this.rangeIndex=0}else this.rangeIndex=e}nextChunk(){this.chunkIndex++,this.rangeIndex=0,this.next()}compare(e){return this.from-e.from||this.startSide-e.startSide||this.rank-e.rank||this.to-e.to||this.endSide-e.endSide}},Ei=class n{constructor(e){this.heap=e}static from(e,t=null,i=-1){let s=[];for(let r=0;r<e.length;r++)for(let o=e[r];!o.isEmpty;o=o.nextLayer)o.maxPoint>=i&&s.push(new Rn(o,t,i,r));return s.length==1?s[0]:new n(s)}get startSide(){return this.value?this.value.startSide:0}goto(e,t=-1e9){for(let i of this.heap)i.goto(e,t);for(let i=this.heap.length>>1;i>=0;i--)cr(this.heap,i);return this.next(),this}forward(e,t){for(let i of this.heap)i.forward(e,t);for(let i=this.heap.length>>1;i>=0;i--)cr(this.heap,i);(this.to-e||this.value.endSide-t)<0&&this.next()}next(){if(this.heap.length==0)this.from=this.to=1e9,this.value=null,this.rank=-1;else{let e=this.heap[0];this.from=e.from,this.to=e.to,this.value=e.value,this.rank=e.rank,e.value&&e.next(),cr(this.heap,0)}}};function cr(n,e){for(let t=n[e];;){let i=(e<<1)+1;if(i>=n.length)break;let s=n[i];if(i+1<n.length&&s.compare(n[i+1])>=0&&(s=n[i+1],i++),t.compare(s)<0)break;n[i]=t,n[e]=s,e=i}}var Bt=class{constructor(e,t,i){this.minPoint=i,this.active=[],this.activeTo=[],this.activeRank=[],this.minActive=-1,this.point=null,this.pointFrom=0,this.pointRank=0,this.to=-1e9,this.endSide=0,this.openStart=-1,this.cursor=Ei.from(e,t,i)}goto(e,t=-1e9){return this.cursor.goto(e,t),this.active.length=this.activeTo.length=this.activeRank.length=0,this.minActive=-1,this.to=e,this.endSide=t,this.openStart=-1,this.next(),this}forward(e,t){for(;this.minActive>-1&&(this.activeTo[this.minActive]-e||this.active[this.minActive].endSide-t)<0;)this.removeActive(this.minActive);this.cursor.forward(e,t)}removeActive(e){An(this.active,e),An(this.activeTo,e),An(this.activeRank,e),this.minActive=pa(this.active,this.activeTo)}addActive(e){let t=0,{value:i,to:s,rank:r}=this.cursor;for(;t<this.activeRank.length&&(r-this.activeRank[t]||s-this.activeTo[t])>0;)t++;Mn(this.active,t,i),Mn(this.activeTo,t,s),Mn(this.activeRank,t,r),e&&Mn(e,t,this.cursor.from),this.minActive=pa(this.active,this.activeTo)}next(){let e=this.to,t=this.point;this.point=null;let i=this.openStart<0?[]:null;for(;;){let s=this.minActive;if(s>-1&&(this.activeTo[s]-this.cursor.from||this.active[s].endSide-this.cursor.startSide)<0){if(this.activeTo[s]>e){this.to=this.activeTo[s],this.endSide=this.active[s].endSide;break}this.removeActive(s),i&&An(i,s)}else if(this.cursor.value)if(this.cursor.from>e){this.to=this.cursor.from,this.endSide=this.cursor.startSide;break}else{let r=this.cursor.value;if(!r.point)this.addActive(i),this.cursor.next();else if(t&&this.cursor.to==this.to&&this.cursor.from<this.cursor.to)this.cursor.next();else{this.point=r,this.pointFrom=this.cursor.from,this.pointRank=this.cursor.rank,this.to=this.cursor.to,this.endSide=r.endSide,this.cursor.next(),this.forward(this.to,this.endSide);break}}else{this.to=this.endSide=1e9;break}}if(i){this.openStart=0;for(let s=i.length-1;s>=0&&i[s]<e;s--)this.openStart++}}activeForPoint(e){if(!this.active.length)return this.active;let t=[];for(let i=this.active.length-1;i>=0&&!(this.activeRank[i]<this.pointRank);i--)(this.activeTo[i]>e||this.activeTo[i]==e&&this.active[i].endSide>=this.point.endSide)&&t.push(this.active[i]);return t.reverse()}openEnd(e){let t=0;for(let i=this.activeTo.length-1;i>=0&&this.activeTo[i]>e;i--)t++;return t}};function da(n,e,t,i,s,r){n.goto(e),t.goto(i);let o=i+s,l=i,a=i-e,h=!!r.boundChange;for(let c=!1;;){let f=n.to+a-t.to,u=f||n.endSide-t.endSide,d=u<0?n.to+a:t.to,p=Math.min(d,o);if(n.point||t.point?(n.point&&t.point&&Mr(n.point,t.point)&&Sr(n.activeForPoint(n.to),t.activeForPoint(t.to))||r.comparePoint(l,p,n.point,t.point),c=!1):(c&&r.boundChange(l),p>l&&!Sr(n.active,t.active)&&r.compareRange(l,p,n.active,t.active),h&&p<o&&(f||n.openEnd(d)!=t.openEnd(d))&&(c=!0)),d>o)break;l=d,u<=0&&n.next(),u>=0&&t.next()}}function Sr(n,e){if(n.length!=e.length)return!1;for(let t=0;t<n.length;t++)if(n[t]!=e[t]&&!Mr(n[t],e[t]))return!1;return!0}function An(n,e){for(let t=e,i=n.length-1;t<i;t++)n[t]=n[t+1];n.pop()}function Mn(n,e,t){for(let i=n.length-1;i>=e;i--)n[i+1]=n[i];n[e]=t}function pa(n,e){let t=-1,i=1e9;for(let s=0;s<e.length;s++)(e[s]-i||n[s].endSide-n[t].endSide)<0&&(t=s,i=e[s]);return t}function ot(n,e,t=n.length){let i=0;for(let s=0;s<t&&s<n.length;)n.charCodeAt(s)==9?(i+=e-i%e,s++):(i++,s=ee(n,s));return i}function Pn(n,e,t,i){for(let s=0,r=0;;){if(r>=e)return s;if(s==n.length)break;r+=n.charCodeAt(s)==9?t-r%t:1,s=ee(n,s)}return i===!0?-1:n.length}var Aa=typeof Symbol>"u"?"__\u037C":Symbol.for("\u037C"),Tr=typeof Symbol>"u"?"__styleSet"+Math.floor(Math.random()*1e8):Symbol("styleSet"),Ma=typeof globalThis<"u"?globalThis:typeof window<"u"?window:{},Ne=class{constructor(e,t){this.rules=[];let{finish:i}=t||{};function s(o){return/^@/.test(o)?[o]:o.split(/,\s*/)}function r(o,l,a,h){let c=[],f=/^@(\w+)\b/.exec(o[0]),u=f&&f[1]=="keyframes";if(f&&l==null)return a.push(o[0]+";");for(let d in l){let p=l[d];if(/&/.test(d))r(d.split(/,\s*/).map(m=>o.map(g=>m.replace(/&/,g))).reduce((m,g)=>m.concat(g)),p,a);else if(p&&typeof p=="object"){if(!f)throw new RangeError("The value of a property ("+d+") should be a primitive value.");r(s(d),p,c,u)}else p!=null&&c.push(d.replace(/_.*/,"").replace(/[A-Z]/g,m=>"-"+m.toLowerCase())+": "+p+";")}(c.length||u)&&a.push((i&&!f&&!h?o.map(i):o).join(", ")+" {"+c.join(" ")+"}")}for(let o in e)r(s(o),e[o],this.rules)}getRules(){return this.rules.join(`
`)}static newName(){let e=Ma[Aa]||1;return Ma[Aa]=e+1,"\u037C"+e.toString(36)}static mount(e,t,i){let s=e[Tr],r=i&&i.nonce;s?r&&s.setNonce(r):s=new Dr(e,r),s.mount(Array.isArray(t)?t:[t],e)}},Ta=new Map,Dr=class{constructor(e,t){let i=e.ownerDocument||e,s=i.defaultView;if(!e.head&&e.adoptedStyleSheets&&s.CSSStyleSheet){let r=Ta.get(i);if(r)return e[Tr]=r;this.sheet=new s.CSSStyleSheet,Ta.set(i,this)}else this.styleTag=i.createElement("style"),t&&this.styleTag.setAttribute("nonce",t);this.modules=[],e[Tr]=this}mount(e,t){let i=this.sheet,s=0,r=0;for(let o=0;o<e.length;o++){let l=e[o],a=this.modules.indexOf(l);if(a<r&&a>-1&&(this.modules.splice(a,1),r--,a=-1),a==-1){if(this.modules.splice(r++,0,l),i)for(let h=0;h<l.rules.length;h++)i.insertRule(l.rules[h],s++)}else{for(;r<a;)s+=this.modules[r++].rules.length;s+=l.rules.length,r++}}if(i)t.adoptedStyleSheets.indexOf(this.sheet)<0&&(t.adoptedStyleSheets=[this.sheet,...t.adoptedStyleSheets]);else{let o="";for(let a=0;a<this.modules.length;a++)o+=this.modules[a].getRules()+`
`;this.styleTag.textContent=o;let l=t.head||t;this.styleTag.parentNode!=l&&l.insertBefore(this.styleTag,l.firstChild)}}setNonce(e){this.styleTag&&this.styleTag.getAttribute("nonce")!=e&&this.styleTag.setAttribute("nonce",e)}};var lt={8:"Backspace",9:"Tab",10:"Enter",12:"NumLock",13:"Enter",16:"Shift",17:"Control",18:"Alt",20:"CapsLock",27:"Escape",32:" ",33:"PageUp",34:"PageDown",35:"End",36:"Home",37:"ArrowLeft",38:"ArrowUp",39:"ArrowRight",40:"ArrowDown",44:"PrintScreen",45:"Insert",46:"Delete",59:";",61:"=",91:"Meta",92:"Meta",106:"*",107:"+",108:",",109:"-",110:".",111:"/",144:"NumLock",145:"ScrollLock",160:"Shift",161:"Shift",162:"Control",163:"Control",164:"Alt",165:"Alt",173:"-",186:";",187:"=",188:",",189:"-",190:".",191:"/",192:"`",219:"[",220:"\\",221:"]",222:"'"},ni={48:")",49:"!",50:"@",51:"#",52:"$",53:"%",54:"^",55:"&",56:"*",57:"(",59:":",61:"+",173:"_",186:":",187:"+",188:"<",189:"_",190:">",191:"?",192:"~",219:"{",220:"|",221:"}",222:'"'},ud=typeof navigator<"u"&&/Mac/.test(navigator.platform),dd=typeof navigator<"u"&&/MSIE \d|Trident\/(?:[7-9]|\d{2,})\..*rv:(\d+)/.exec(navigator.userAgent);for(ie=0;ie<10;ie++)lt[48+ie]=lt[96+ie]=String(ie);var ie;for(ie=1;ie<=24;ie++)lt[ie+111]="F"+ie;var ie;for(ie=65;ie<=90;ie++)lt[ie]=String.fromCharCode(ie+32),ni[ie]=String.fromCharCode(ie);var ie;for(In in lt)ni.hasOwnProperty(In)||(ni[In]=lt[In]);var In;function Da(n){var e=ud&&n.metaKey&&n.shiftKey&&!n.ctrlKey&&!n.altKey||dd&&n.shiftKey&&n.key&&n.key.length==1||n.key=="Unidentified",t=!e&&n.key||(n.shiftKey?ni:lt)[n.keyCode]||n.key||"Unidentified";return t=="Esc"&&(t="Escape"),t=="Del"&&(t="Delete"),t=="Left"&&(t="ArrowLeft"),t=="Up"&&(t="ArrowUp"),t=="Right"&&(t="ArrowRight"),t=="Down"&&(t="ArrowDown"),t}function V(){var n=arguments[0];typeof n=="string"&&(n=document.createElement(n));var e=1,t=arguments[1];if(t&&typeof t=="object"&&t.nodeType==null&&!Array.isArray(t)){for(var i in t)if(Object.prototype.hasOwnProperty.call(t,i)){var s=t[i];typeof s=="string"?n.setAttribute(i,s):s!=null&&(n[i]=s)}e++}for(;e<arguments.length;e++)Oa(n,arguments[e]);return n}function Oa(n,e){if(typeof e=="string")n.appendChild(document.createTextNode(e));else if(e!=null)if(e.nodeType!=null)n.appendChild(e);else if(Array.isArray(e))for(var t=0;t<e.length;t++)Oa(n,e[t]);else throw new RangeError("Unsupported child node: "+e)}var ge=typeof navigator<"u"?navigator:{userAgent:"",vendor:"",platform:""},Fr=typeof document<"u"?document:{documentElement:{style:{}}},Hr=/Edge\/(\d+)/.exec(ge.userAgent),ph=/MSIE \d/.test(ge.userAgent),Wr=/Trident\/(?:[7-9]|\d{2,})\..*rv:(\d+)/.exec(ge.userAgent),ms=!!(ph||Wr||Hr),Ba=!ms&&/gecko\/(\d+)/i.test(ge.userAgent),Or=!ms&&/Chrome\/(\d+)/.exec(ge.userAgent),La="webkitFontSmoothing"in Fr.documentElement.style,Vr=!ms&&/Apple Computer/.test(ge.vendor),Ea=Vr&&(/Mobile\/\w+/.test(ge.userAgent)||ge.maxTouchPoints>2),D={mac:Ea||/Mac/.test(ge.platform),windows:/Win/.test(ge.platform),linux:/Linux|X11/.test(ge.platform),ie:ms,ie_version:ph?Fr.documentMode||6:Wr?+Wr[1]:Hr?+Hr[1]:0,gecko:Ba,gecko_version:Ba?+(/Firefox\/(\d+)/.exec(ge.userAgent)||[0,0])[1]:0,chrome:!!Or,chrome_version:Or?+Or[1]:0,ios:Ea,android:/Android\b/.test(ge.userAgent),webkit:La,webkit_version:La?+(/\bAppleWebKit\/(\d+)/.exec(ge.userAgent)||[0,0])[1]:0,safari:Vr,safari_version:Vr?+(/\bVersion\/(\d+(\.\d+)?)/.exec(ge.userAgent)||[0,0])[1]:0,tabSize:Fr.documentElement.style.tabSize!=null?"tab-size":"-moz-tab-size"};function Ro(n,e){for(let t in n)t=="class"&&e.class?e.class+=" "+n.class:t=="style"&&e.style?e.style+=";"+n.style:e[t]=n[t];return e}var Jn=Object.create(null);function Po(n,e,t){if(n==e)return!0;n||(n=Jn),e||(e=Jn);let i=Object.keys(n),s=Object.keys(e);if(i.length-(t&&i.indexOf(t)>-1?1:0)!=s.length-(t&&s.indexOf(t)>-1?1:0))return!1;for(let r of i)if(r!=t&&(s.indexOf(r)==-1||n[r]!==e[r]))return!1;return!0}function pd(n,e){for(let t=n.attributes.length-1;t>=0;t--){let i=n.attributes[t].name;e[i]==null&&n.removeAttribute(i)}for(let t in e){let i=e[t];t=="style"?n.style.cssText=i:n.getAttribute(t)!=i&&n.setAttribute(t,i)}}function Ra(n,e,t){let i=!1;if(e)for(let s in e)t&&s in t||(i=!0,s=="style"?n.style.cssText="":n.removeAttribute(s));if(t)for(let s in t)e&&e[s]==t[s]||(i=!0,s=="style"?n.style.cssText=t[s]:n.setAttribute(s,t[s]));return i}function md(n){let e=Object.create(null);for(let t=0;t<n.attributes.length;t++){let i=n.attributes[t];e[i.name]=i.value}return e}var be=class{eq(e){return!1}updateDOM(e,t,i){return!1}compare(e){return this==e||this.constructor==e.constructor&&this.eq(e)}get estimatedHeight(){return-1}get lineBreaks(){return 0}ignoreEvent(e){return!0}coordsAt(e,t,i){return null}get isHidden(){return!1}get editable(){return!1}destroy(e){}},ce=(function(n){return n[n.Text=0]="Text",n[n.WidgetBefore=1]="WidgetBefore",n[n.WidgetAfter=2]="WidgetAfter",n[n.WidgetRange=3]="WidgetRange",n})(ce||(ce={})),O=class extends Pe{constructor(e,t,i,s){super(),this.startSide=e,this.endSide=t,this.widget=i,this.spec=s}get heightRelevant(){return!1}static mark(e){return new Ui(e)}static widget(e){let t=Math.max(-1e4,Math.min(1e4,e.side||0)),i=!!e.block;return t+=i&&!e.inlineOrder?t>0?3e8:-4e8:t>0?1e8:-1e8,new Ft(e,t,t,i,e.widget||null,!1)}static replace(e){let t=!!e.block,i,s;if(e.isBlockGap)i=-5e8,s=4e8;else{let{start:r,end:o}=mh(e,t);i=(r?t?-3e8:-1:5e8)-1,s=(o?t?2e8:1:-6e8)+1}return new Ft(e,i,s,t,e.widget||null,!0)}static line(e){return new _i(e)}static set(e,t=!1){return H.of(e,t)}hasHeight(){return this.widget?this.widget.estimatedHeight>-1:!1}};O.none=H.empty;var Ui=class n extends O{constructor(e){let{start:t,end:i}=mh(e);super(t?-1:5e8,i?1:-6e8,null,e),this.tagName=e.tagName||"span",this.attrs=e.class&&e.attributes?Ro(e.attributes,{class:e.class}):e.class?{class:e.class}:e.attributes||Jn}eq(e){return this==e||e instanceof n&&this.tagName==e.tagName&&Po(this.attrs,e.attrs)}range(e,t=e){if(e>=t)throw new RangeError("Mark decorations may not be empty");return super.range(e,t)}};Ui.prototype.point=!1;var _i=class n extends O{constructor(e){super(-2e8,-2e8,null,e)}eq(e){return e instanceof n&&this.spec.class==e.spec.class&&Po(this.spec.attributes,e.spec.attributes)}range(e,t=e){if(t!=e)throw new RangeError("Line decoration ranges must be zero-length");return super.range(e,t)}};_i.prototype.mapMode=ne.TrackBefore;_i.prototype.point=!0;var Ft=class n extends O{constructor(e,t,i,s,r,o){super(t,i,r,e),this.block=s,this.isReplace=o,this.mapMode=s?t<=0?ne.TrackBefore:ne.TrackAfter:ne.TrackDel}get type(){return this.startSide!=this.endSide?ce.WidgetRange:this.startSide<=0?ce.WidgetBefore:ce.WidgetAfter}get heightRelevant(){return this.block||!!this.widget&&(this.widget.estimatedHeight>=5||this.widget.lineBreaks>0)}eq(e){return e instanceof n&&gd(this.widget,e.widget)&&this.block==e.block&&this.startSide==e.startSide&&this.endSide==e.endSide}range(e,t=e){if(this.isReplace&&(e>t||e==t&&this.startSide>0&&this.endSide<=0))throw new RangeError("Invalid range for replacement decoration");if(!this.isReplace&&t!=e)throw new RangeError("Widget decorations can only have zero-length ranges");return super.range(e,t)}};Ft.prototype.point=!0;function mh(n,e=!1){let{inclusiveStart:t,inclusiveEnd:i}=n;return t==null&&(t=n.inclusive),i==null&&(i=n.inclusive),{start:t??e,end:i??e}}function gd(n,e){return n==e||!!(n&&e&&n.compare(e))}function hi(n,e,t,i=0){let s=t.length-1;s>=0&&t[s]+i>=n?t[s]=Math.max(t[s],e):t.push(n,e)}var Qn=class n extends Pe{constructor(e,t,i){super(),this.tagName=e,this.attributes=t,this.rank=i}eq(e){return e==this||e instanceof n&&this.tagName==e.tagName&&Po(this.attributes,e.attributes)}static create(e){return new n(e.tagName,e.attributes||Jn,e.rank==null?50:Math.max(0,Math.min(e.rank,100)))}static set(e,t=!1){return H.of(e,t)}};Qn.prototype.startSide=Qn.prototype.endSide=-1;function Gi(n){let e;return n.nodeType==11?e=n.getSelection?n:n.ownerDocument:e=n,e.getSelection()}function zr(n,e){return e?n==e||n.contains(e.nodeType!=1?e.parentNode:e):!1}function Fi(n,e){if(!e.anchorNode)return!1;try{return zr(n,e.anchorNode)}catch{return!1}}function jn(n){return n.nodeType==3?Yi(n,0,n.nodeValue.length).getClientRects():n.nodeType==1?n.getClientRects():[]}function Hi(n,e,t,i){return t?Pa(n,e,t,i,-1)||Pa(n,e,t,i,1):!1}function mt(n){for(var e=0;;e++)if(n=n.previousSibling,!n)return e}function Zn(n){return n.nodeType==1&&/^(DIV|P|LI|UL|OL|BLOCKQUOTE|DD|DT|H\d|SECTION|PRE)$/.test(n.nodeName)}function Pa(n,e,t,i,s){for(;;){if(n==t&&e==i)return!0;if(e==(s<0?0:ct(n))){if(n.nodeName=="DIV")return!1;let r=n.parentNode;if(!r||r.nodeType!=1)return!1;e=mt(n)+(s<0?0:1),n=r}else if(n.nodeType==1){if(n=n.childNodes[e+(s<0?-1:0)],n.nodeType==1&&n.contentEditable=="false")return!1;e=s<0?ct(n):0}else return!1}}function ct(n){return n.nodeType==3?n.nodeValue.length:n.childNodes.length}function es(n,e){let{left:t,right:i}=n;if(t==i)return n;let s=e?t:i;return{left:s,right:s,top:n.top,bottom:n.bottom}}function bd(n){let e=n.visualViewport;return e?{left:0,right:e.width,top:0,bottom:e.height}:{left:0,right:n.innerWidth,top:0,bottom:n.innerHeight}}function gh(n,e){let t=e.width/n.offsetWidth,i=e.height/n.offsetHeight;return(t>.995&&t<1.005||!isFinite(t)||Math.abs(e.width-n.offsetWidth)<1)&&(t=1),(i>.995&&i<1.005||!isFinite(i)||Math.abs(e.height-n.offsetHeight)<1)&&(i=1),{scaleX:t,scaleY:i}}function yd(n,e,t,i,s,r,o,l){let a=n.ownerDocument,h=a.defaultView||window;for(let c=n,f=!1;c&&!f;)if(c.nodeType==1){let u,d=c==a.body,p=1,m=1;if(d)u=bd(h);else{if(/^(fixed|sticky)$/.test(getComputedStyle(c).position)&&(f=!0),c.scrollHeight<=c.clientHeight&&c.scrollWidth<=c.clientWidth){c=c.assignedSlot||c.parentNode;continue}let w=c.getBoundingClientRect();({scaleX:p,scaleY:m}=gh(c,w)),u={left:w.left,right:w.left+c.clientWidth*p,top:w.top,bottom:w.top+c.clientHeight*m}}let g=0,b=0;if(s=="nearest")e.top<u.top+o?(b=e.top-(u.top+o),t>0&&e.bottom>u.bottom+b&&(b=e.bottom-u.bottom+o)):e.bottom>u.bottom-o&&(b=e.bottom-u.bottom+o,t<0&&e.top-b<u.top&&(b=e.top-(u.top+o)));else{let w=e.bottom-e.top,x=u.bottom-u.top;b=(s=="center"&&w<=x?e.top+w/2-x/2:s=="start"||s=="center"&&t<0?e.top-o:e.bottom-x+o)-u.top}if(i=="nearest"?e.left<u.left+r?(g=e.left-(u.left+r),t>0&&e.right>u.right+g&&(g=e.right-u.right+r)):e.right>u.right-r&&(g=e.right-u.right+r,t<0&&e.left<u.left+g&&(g=e.left-(u.left+r))):g=(i=="center"?e.left+(e.right-e.left)/2-(u.right-u.left)/2:i=="start"==l?e.left-r:e.right-(u.right-u.left)+r)-u.left,g||b)if(d)h.scrollBy(g,b);else{let w=0,x=0;if(b){let B=c.scrollTop;c.scrollTop+=b/m,x=(c.scrollTop-B)*m}if(g){let B=c.scrollLeft;c.scrollLeft+=g/p,w=(c.scrollLeft-B)*p}e={left:e.left-w,top:e.top-x,right:e.right-w,bottom:e.bottom-x},w&&Math.abs(w-g)<1&&(i="nearest"),x&&Math.abs(x-b)<1&&(s="nearest")}if(d)break;(e.top<u.top||e.bottom>u.bottom||e.left<u.left||e.right>u.right)&&(e={left:Math.max(e.left,u.left),right:Math.min(e.right,u.right),top:Math.max(e.top,u.top),bottom:Math.min(e.bottom,u.bottom)}),c=c.assignedSlot||c.parentNode}else if(c.nodeType==11)c=c.host;else break}function bh(n,e=!0){let t=n.ownerDocument,i=null,s=null;for(let r=n.parentNode;r&&!(r==t.body||(!e||i)&&s);)if(r.nodeType==1)!s&&r.scrollHeight>r.clientHeight&&(s=r),e&&!i&&r.scrollWidth>r.clientWidth&&(i=r),r=r.assignedSlot||r.parentNode;else if(r.nodeType==11)r=r.host;else break;return{x:i,y:s}}var qr=class{constructor(){this.anchorNode=null,this.anchorOffset=0,this.focusNode=null,this.focusOffset=0}eq(e){return this.anchorNode==e.anchorNode&&this.anchorOffset==e.anchorOffset&&this.focusNode==e.focusNode&&this.focusOffset==e.focusOffset}setRange(e){let{anchorNode:t,focusNode:i}=e;this.set(t,Math.min(e.anchorOffset,t?ct(t):0),i,Math.min(e.focusOffset,i?ct(i):0))}set(e,t,i,s){this.anchorNode=e,this.anchorOffset=t,this.focusNode=i,this.focusOffset=s}};function yh(n){let e=[];for(let t=n;t;t=t.nodeType==11?t.host:t.parentNode)t.nodeType==1&&e.push({node:t,left:t.scrollLeft,top:t.scrollTop});return e}function xh(n,e=!0){for(let{node:t,left:i,top:s}of n)e&&t.scrollTop!=s&&(t.scrollTop=s),t.scrollLeft!=i&&(t.scrollLeft=i)}var Pt=null;D.safari&&D.safari_version>=26&&(Pt=!1);function wh(n){if(n.setActive)return n.setActive();if(Pt)return n.focus(Pt);let e=yh(n);n.focus(Pt==null?{get preventScroll(){return Pt={preventScroll:!0},!0}}:void 0),Pt||(Pt=!1,xh(e))}var Ia;function Yi(n,e,t=e){let i=Ia||(Ia=document.createRange());return i.setEnd(n,t),i.setStart(n,e),i}function ci(n,e,t,i){let s={key:e,code:e,keyCode:t,which:t,cancelable:!0};i&&({altKey:s.altKey,ctrlKey:s.ctrlKey,shiftKey:s.shiftKey,metaKey:s.metaKey}=i);let r=new KeyboardEvent("keydown",s);r.synthetic=!0,n.dispatchEvent(r);let o=new KeyboardEvent("keyup",s);return o.synthetic=!0,n.dispatchEvent(o),r.defaultPrevented||o.defaultPrevented}function xd(n){for(;n;){if(n&&(n.nodeType==9||n.nodeType==11&&n.host))return n;n=n.assignedSlot||n.parentNode}return null}function wd(n,e){let t=e.focusNode,i=e.focusOffset;if(!t||e.anchorNode!=t||e.anchorOffset!=i)return!1;for(i=Math.min(i,ct(t));;)if(i){if(t.nodeType!=1)return!1;let s=t.childNodes[i-1];s.contentEditable=="false"?i--:(t=s,i=ct(t))}else{if(t==n)return!0;i=mt(t),t=t.parentNode}}function kh(n){return n instanceof Window?n.pageYOffset>Math.max(0,n.document.documentElement.scrollHeight-n.innerHeight-4):n.scrollTop>Math.max(1,n.scrollHeight-n.clientHeight-4)}function vh(n,e){for(let t=n,i=e;;){if(t.nodeType==3&&i>0)return{node:t,offset:i};if(t.nodeType==1&&i>0){if(t.contentEditable=="false")return null;t=t.childNodes[i-1],i=ct(t)}else if(t.parentNode&&!Zn(t))i=mt(t),t=t.parentNode;else return null}}function Sh(n,e){for(let t=n,i=e;;){if(t.nodeType==3&&i<t.nodeValue.length)return{node:t,offset:i};if(t.nodeType==1&&i<t.childNodes.length){if(t.contentEditable=="false")return null;t=t.childNodes[i],i=0}else if(t.parentNode&&!Zn(t))i=mt(t)+1,t=t.parentNode;else return null}}var Ze=class n{constructor(e,t,i=!0){this.node=e,this.offset=t,this.precise=i}static before(e,t){return new n(e.parentNode,mt(e),t)}static after(e,t){return new n(e.parentNode,mt(e)+1,t)}},q=(function(n){return n[n.LTR=0]="LTR",n[n.RTL=1]="RTL",n})(q||(q={})),Ht=q.LTR,Io=q.RTL;function Ch(n){let e=[];for(let t=0;t<n.length;t++)e.push(1<<+n[t]);return e}var kd=Ch("88888888888888888888888888888888888666888888787833333333337888888000000000000000000000000008888880000000000000000000000000088888888888888888888888888888888888887866668888088888663380888308888800000000000000000000000800000000000000000000000000000008"),vd=Ch("4444448826627288999999999992222222222222222222222222222222222222222222222229999999999999999999994444444444644222822222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222999999949999999229989999223333333333"),Kr=Object.create(null),Qe=[];for(let n of["()","[]","{}"]){let e=n.charCodeAt(0),t=n.charCodeAt(1);Kr[e]=t,Kr[t]=-e}function Ah(n){return n<=247?kd[n]:1424<=n&&n<=1524?2:1536<=n&&n<=1785?vd[n-1536]:1774<=n&&n<=2220?4:8192<=n&&n<=8204?256:64336<=n&&n<=65023?4:1}var Sd=/[\u0590-\u05f4\u0600-\u06ff\u0700-\u08ac\ufb50-\ufdff]/,We=class{get dir(){return this.level%2?Io:Ht}constructor(e,t,i){this.from=e,this.to=t,this.level=i}side(e,t){return this.dir==t==e?this.to:this.from}forward(e,t){return e==(this.dir==t)}static find(e,t,i,s){let r=-1;for(let o=0;o<e.length;o++){let l=e[o];if(l.from<=t&&l.to>=t){if(l.level==i)return o;(r<0||(s!=0?s<0?l.from<t:l.to>t:e[r].level>l.level))&&(r=o)}}if(r<0)throw new RangeError("Index out of range");return r}};function Mh(n,e){if(n.length!=e.length)return!1;for(let t=0;t<n.length;t++){let i=n[t],s=e[t];if(i.from!=s.from||i.to!=s.to||i.direction!=s.direction||!Mh(i.inner,s.inner))return!1}return!0}var U=[];function Cd(n,e,t,i,s){for(let r=0;r<=i.length;r++){let o=r?i[r-1].to:e,l=r<i.length?i[r].from:t,a=r?256:s;for(let h=o,c=a,f=a;h<l;h++){let u=Ah(n.charCodeAt(h));u==512?u=c:u==8&&f==4&&(u=16),U[h]=u==4?2:u,u&7&&(f=u),c=u}for(let h=o,c=a,f=a;h<l;h++){let u=U[h];if(u==128)h<l-1&&c==U[h+1]&&c&24?u=U[h]=c:U[h]=256;else if(u==64){let d=h+1;for(;d<l&&U[d]==64;)d++;let p=h&&c==8||d<t&&U[d]==8?f==1?1:8:256;for(let m=h;m<d;m++)U[m]=p;h=d-1}else u==8&&f==1&&(U[h]=1);c=u,u&7&&(f=u)}}}function Ad(n,e,t,i,s){let r=s==1?2:1;for(let o=0,l=0,a=0;o<=i.length;o++){let h=o?i[o-1].to:e,c=o<i.length?i[o].from:t;for(let f=h,u,d,p;f<c;f++)if(d=Kr[u=n.charCodeAt(f)])if(d<0){for(let m=l-3;m>=0;m-=3)if(Qe[m+1]==-d){let g=Qe[m+2],b=g&2?s:g&4?g&1?r:s:0;b&&(U[f]=U[Qe[m]]=b),l=m;break}}else{if(Qe.length==189)break;Qe[l++]=f,Qe[l++]=u,Qe[l++]=a}else if((p=U[f])==2||p==1){let m=p==s;a=m?0:1;for(let g=l-3;g>=0;g-=3){let b=Qe[g+2];if(b&2)break;if(m)Qe[g+2]|=2;else{if(b&4)break;Qe[g+2]|=4}}}}}function Md(n,e,t,i){for(let s=0,r=i;s<=t.length;s++){let o=s?t[s-1].to:n,l=s<t.length?t[s].from:e;for(let a=o;a<l;){let h=U[a];if(h==256){let c=a+1;for(;;)if(c==l){if(s==t.length)break;c=t[s++].to,l=s<t.length?t[s].from:e}else if(U[c]==256)c++;else break;let f=r==1,u=(c<e?U[c]:i)==1,d=f==u?f?1:2:i;for(let p=c,m=s,g=m?t[m-1].to:n;p>a;)p==g&&(p=t[--m].from,g=m?t[m-1].to:n),U[--p]=d;a=c}else r=h,a++}}}function $r(n,e,t,i,s,r,o){let l=i%2?2:1;if(i%2==s%2)for(let a=e,h=0;a<t;){let c=!0,f=!1;if(h==r.length||a<r[h].from){let m=U[a];m!=l&&(c=!1,f=m==16)}let u=!c&&l==1?[]:null,d=c?i:i+1,p=a;e:for(;;)if(h<r.length&&p==r[h].from){if(f)break e;let m=r[h];if(!c)for(let g=m.to,b=h+1;;){if(g==t)break e;if(b<r.length&&r[b].from==g)g=r[b++].to;else{if(U[g]==l)break e;break}}if(h++,u)u.push(m);else{m.from>a&&o.push(new We(a,m.from,d));let g=m.direction==Ht!=!(d%2);jr(n,g?i+1:i,s,m.inner,m.from,m.to,o),a=m.to}p=m.to}else{if(p==t||(c?U[p]!=l:U[p]==l))break;p++}u?$r(n,a,p,i+1,s,u,o):a<p&&o.push(new We(a,p,d)),a=p}else for(let a=t,h=r.length;a>e;){let c=!0,f=!1;if(!h||a>r[h-1].to){let m=U[a-1];m!=l&&(c=!1,f=m==16)}let u=!c&&l==1?[]:null,d=c?i:i+1,p=a;e:for(;;)if(h&&p==r[h-1].to){if(f)break e;let m=r[--h];if(!c)for(let g=m.from,b=h;;){if(g==e)break e;if(b&&r[b-1].to==g)g=r[--b].from;else{if(U[g-1]==l)break e;break}}if(u)u.push(m);else{m.to<a&&o.push(new We(m.to,a,d));let g=m.direction==Ht!=!(d%2);jr(n,g?i+1:i,s,m.inner,m.from,m.to,o),a=m.from}p=m.from}else{if(p==e||(c?U[p-1]!=l:U[p-1]==l))break;p--}u?$r(n,p,a,i+1,s,u,o):p<a&&o.push(new We(p,a,d)),a=p}}function jr(n,e,t,i,s,r,o){let l=e%2?2:1;Cd(n,s,r,i,l),Ad(n,s,r,i,l),Md(s,r,i,l),$r(n,s,r,e,t,i,o)}function Td(n,e,t){if(!n)return[new We(0,0,e==Io?1:0)];if(e==Ht&&!t.length&&!Sd.test(n))return Th(n.length);if(t.length)for(;n.length>U.length;)U[U.length]=256;let i=[],s=e==Ht?0:1;return jr(n,s,s,t,0,n.length,i),i}function Th(n){return[new We(0,n,0)]}var Dh="";function Dd(n,e,t,i,s){var r;let o=i.head-n.from,l=We.find(e,o,(r=i.bidiLevel)!==null&&r!==void 0?r:-1,i.assoc),a=e[l],h=a.side(s,t);if(o==h){let u=l+=s?1:-1;if(u<0||u>=e.length)return null;a=e[l=u],o=a.side(!s,t),h=a.side(s,t)}let c=ee(n.text,o,a.forward(s,t));(c<a.from||c>a.to)&&(c=h),Dh=n.text.slice(Math.min(o,c),Math.max(o,c));let f=l==(s?e.length-1:0)?null:e[l+(s?1:-1)];return f&&c==h&&f.level+(s?0:1)<a.level?y.cursor(f.side(!s,t)+n.from,f.forward(s,t)?1:-1,f.level):y.cursor(c+n.from,a.forward(s,t)?-1:1,a.level)}function Od(n,e,t){for(let i=e;i<t;i++){let s=Ah(n.charCodeAt(i));if(s==1)return Ht;if(s==2||s==4)return Io}return Ht}var Oh=M.define(),Bh=M.define(),Lh=M.define(),Eh=M.define(),Ur=M.define(),Rh=M.define(),Ph=M.define(),No=M.define(),Fo=M.define(),Ih=M.define({combine:n=>n.some(e=>e)}),Nh=M.define({combine:n=>n.some(e=>e)}),Fh=M.define(),Wi=class n{constructor(e,t,i,s,r,o=!1){this.range=e,this.y=t,this.x=i,this.yMargin=s,this.xMargin=r,this.isSnapshot=o}map(e){return e.empty?this:new n(this.range.map(e),this.y,this.x,this.yMargin,this.xMargin,this.isSnapshot)}clip(e){return this.range.to<=e.doc.length?this:new n(y.cursor(e.doc.length),this.y,this.x,this.yMargin,this.xMargin,this.isSnapshot)}},Nn=L.define({map:(n,e)=>n.map(e)}),Hh=L.define();function he(n,e,t){let i=n.facet(Eh);i.length?i[0](e):window.onerror&&window.onerror(String(e),t,void 0,void 0,e)||(t?console.error(t+":",e):console.error(e))}var at=M.define({combine:n=>n.length?n[0]:!0}),Bd=0,ri=M.define({combine(n){return n.filter((e,t)=>{for(let i=0;i<t;i++)if(n[i].plugin==e.plugin)return!1;return!0})}}),_=class n{constructor(e,t,i,s,r){this.id=e,this.create=t,this.domEventHandlers=i,this.domEventObservers=s,this.baseExtensions=r(this),this.extension=this.baseExtensions.concat(ri.of({plugin:this,arg:void 0}))}of(e){return this.baseExtensions.concat(ri.of({plugin:this,arg:e}))}static define(e,t){let{eventHandlers:i,eventObservers:s,provide:r,decorations:o}=t||{};return new n(Bd++,e,i,s,l=>{let a=[];return o&&a.push(gs.of(h=>{let c=h.plugin(l);return c?o(c):O.none})),r&&a.push(r(l)),a})}static fromClass(e,t){return n.define((i,s)=>new e(i,s),t)}},Vi=class{constructor(e){this.spec=e,this.mustUpdate=null,this.value=null}get plugin(){return this.spec&&this.spec.plugin}update(e){if(this.value){if(this.mustUpdate){let t=this.mustUpdate;if(this.mustUpdate=null,this.value.update)try{this.value.update(t)}catch(i){if(he(t.state,i,"CodeMirror plugin crashed"),this.value.destroy)try{this.value.destroy()}catch{}this.deactivate()}}}else if(this.spec)try{this.value=this.spec.plugin.create(e,this.spec.arg)}catch(t){he(e.state,t,"CodeMirror plugin crashed"),this.deactivate()}return this}destroy(e){var t;if(!((t=this.value)===null||t===void 0)&&t.destroy)try{this.value.destroy()}catch(i){he(e.state,i,"CodeMirror plugin crashed")}}deactivate(){this.spec=this.value=null}},Wh=M.define(),Ho=M.define(),gs=M.define(),Vh=M.define(),Wo=M.define(),Xi=M.define(),zh=M.define();function Na(n,e){let t=n.state.facet(zh);if(!t.length)return t;let i=t.map(r=>r instanceof Function?r(n):r),s=[];return H.spans(i,e.from,e.to,{point(){},span(r,o,l,a){let h=r-e.from,c=o-e.from,f=s;for(let u=l.length-1;u>=0;u--,a--){let d=l[u].spec.bidiIsolate,p;if(d==null&&(d=Od(e.text,h,c)),a>0&&f.length&&(p=f[f.length-1]).to==h&&p.direction==d)p.to=c,f=p.inner;else{let m={from:h,to:c,direction:d,inner:[]};f.push(m),f=m.inner}}}}),s}var qh=M.define();function Vo(n){let e=0,t=0,i=0,s=0;for(let r of n.state.facet(qh)){let o=r(n);o&&(o.left!=null&&(e=Math.max(e,o.left)),o.right!=null&&(t=Math.max(t,o.right)),o.top!=null&&(i=Math.max(i,o.top)),o.bottom!=null&&(s=Math.max(s,o.bottom)))}return{left:e,right:t,top:i,bottom:s}}var Pi=M.define(),Ke=class n{constructor(e,t,i,s){this.fromA=e,this.toA=t,this.fromB=i,this.toB=s}join(e){return new n(Math.min(this.fromA,e.fromA),Math.max(this.toA,e.toA),Math.min(this.fromB,e.fromB),Math.max(this.toB,e.toB))}addToSet(e){let t=e.length,i=this;for(;t>0;t--){let s=e[t-1];if(!(s.fromA>i.toA)){if(s.toA<i.fromA)break;i=i.join(s),e.splice(t-1,1)}}return e.splice(t,0,i),e}static extendWithRanges(e,t){if(t.length==0)return e;let i=[];for(let s=0,r=0,o=0;;){let l=s<e.length?e[s].fromB:1e9,a=r<t.length?t[r]:1e9,h=Math.min(l,a);if(h==1e9)break;let c=h+o,f=h,u=c;for(;;)if(r<t.length&&t[r]<=f){let d=t[r+1];r+=2,f=Math.max(f,d);for(let p=s;p<e.length&&e[p].fromB<=f;p++)o=e[p].toA-e[p].toB;u=Math.max(u,d+o)}else if(s<e.length&&e[s].fromB<=f){let d=e[s++];f=Math.max(f,d.toB),u=Math.max(u,d.toA),o=d.toA-d.toB}else break;i.push(new n(c,u,h,f))}return i}},ts=class n{constructor(e,t,i){this.view=e,this.state=t,this.transactions=i,this.flags=0,this.startState=e.state,this.changes=me.empty(this.startState.doc.length);for(let r of i)this.changes=this.changes.compose(r.changes);let s=[];this.changes.iterChangedRanges((r,o,l,a)=>s.push(new Ke(r,o,l,a))),this.changedRanges=s}static create(e,t,i){return new n(e,t,i)}get viewportChanged(){return(this.flags&4)>0}get viewportMoved(){return(this.flags&8)>0}get heightChanged(){return(this.flags&2)>0}get geometryChanged(){return this.docChanged||(this.flags&18)>0}get focusChanged(){return(this.flags&1)>0}get docChanged(){return!this.changes.empty}get selectionSet(){return this.transactions.some(e=>e.selection)}get empty(){return this.flags==0&&this.transactions.length==0}},Ld=[],J=class{constructor(e,t,i=0){this.dom=e,this.length=t,this.flags=i,this.parent=null,e.cmTile=this}get breakAfter(){return this.flags&1}get children(){return Ld}isWidget(){return!1}get isHidden(){return!1}isComposite(){return!1}isLine(){return!1}isText(){return!1}isBlock(){return!1}get domAttrs(){return null}sync(e){if(this.flags|=2,this.flags&4){this.flags&=-5;let t=this.domAttrs;t&&pd(this.dom,t)}}toString(){return this.constructor.name+(this.children.length?`(${this.children})`:"")+(this.breakAfter?"#":"")}destroy(){this.parent=null}setDOM(e){this.dom=e,e.cmTile=this}get posAtStart(){return this.parent?this.parent.posBefore(this):0}get posAtEnd(){return this.posAtStart+this.length}posBefore(e,t=this.posAtStart){let i=t;for(let s of this.children){if(s==e)return i;i+=s.length+s.breakAfter}throw new RangeError("Invalid child in posBefore")}posAfter(e){return this.posBefore(e)+e.length}covers(e){return!0}coordsIn(e,t,i){return null}domPosFor(e,t){let i=mt(this.dom),s=this.length?e>0:t>0;return new Ze(this.parent.dom,i+(s?1:0),e==0||e==this.length)}markDirty(e){this.flags&=-3,e&&(this.flags|=4),this.parent&&this.parent.flags&2&&this.parent.markDirty(!1)}get overrideDOMText(){return null}get root(){for(let e=this;e;e=e.parent)if(e instanceof ui)return e;return null}static get(e){return e.cmTile}},fi=class extends J{constructor(e){super(e,0),this._children=[]}isComposite(){return!0}get children(){return this._children}get lastChild(){return this.children.length?this.children[this.children.length-1]:null}append(e){this.children.push(e),e.parent=this}sync(e){if(this.flags&2)return;super.sync(e);let t=this.dom,i=null,s,r=e?.node==t?e:null,o=0;for(let l of this.children){if(l.sync(e),o+=l.length+l.breakAfter,s=i?i.nextSibling:t.firstChild,r&&s!=l.dom&&(r.written=!0),l.dom.parentNode==t)for(;s&&s!=l.dom;)s=Fa(s);else t.insertBefore(l.dom,s);i=l.dom}for(s=i?i.nextSibling:t.firstChild,r&&s&&(r.written=!0);s;)s=Fa(s);this.length=o}};function Fa(n){let e=n.nextSibling;return n.parentNode.removeChild(n),e}var ui=class extends fi{constructor(e,t){super(t),this.view=e}owns(e){for(;e;e=e.parent)if(e==this)return!0;return!1}isBlock(){return!0}nearest(e){for(;;){if(!e)return null;let t=J.get(e);if(t&&this.owns(t))return t;e=e.parentNode}}blockTiles(e){for(let t=[],i=this,s=0,r=0;;)if(s==i.children.length){if(!t.length)return;i=i.parent,i.breakAfter&&r++,s=t.pop()}else{let o=i.children[s++];if(o instanceof ht)t.push(s),i=o,s=0;else{let l=r+o.length,a=e(o,r);if(a!==void 0)return a;r=l+o.breakAfter}}}resolveBlock(e,t){let i,s=-1,r,o=-1;if(this.blockTiles((l,a)=>{let h=a+l.length;if(e>=a&&e<=h){if(l.isWidget()&&t>=-1&&t<=1){if(l.flags&32)return!0;l.flags&16&&(i=void 0)}(a<e||e==h&&(t<-1?l.length:l.covers(1)))&&(!i||!l.isWidget()&&i.isWidget())&&(i=l,s=e-a),(h>e||e==a&&(t>1?l.length:l.covers(-1)))&&(!r||!l.isWidget()&&r.isWidget())&&(r=l,o=e-a)}}),!i&&!r)throw new Error("No tile at position "+e);return i&&t<0||!r?{tile:i,offset:s}:{tile:r,offset:o}}},ht=class n extends fi{constructor(e,t){super(e),this.wrapper=t}isBlock(){return!0}covers(e){return this.children.length?e<0?this.children[0].covers(-1):this.lastChild.covers(1):!1}get domAttrs(){return this.wrapper.attributes}static of(e,t){let i=new n(t||document.createElement(e.tagName),e);return t||(i.flags|=4),i}},di=class n extends fi{constructor(e,t){super(e),this.attrs=t}isLine(){return!0}static start(e,t,i){let s=new n(t||document.createElement("div"),e);return(!t||!i)&&(s.flags|=4),s}get domAttrs(){return this.attrs}resolveInline(e,t,i){let s=null,r=-1,o=null,l=-1;function a(c,f){for(let u=0,d=0;u<c.children.length&&d<=f;u++){let p=c.children[u],m=d+p.length;m>=f&&(p.isComposite()?a(p,f-d):(!o||o.isHidden&&(t>0&&!(o.flags&32)||i&&Rd(o,p)))&&(m>f||p.flags&32&&t<=1)?(o=p,l=f-d):(d<f||p.flags&16&&!p.isHidden&&t>=-1)&&(s=p,r=f-d)),d=m}}a(this,e);let h=(t<0?s:o)||s||o;return h?{tile:h,offset:h==s?r:l}:null}coordsIn(e,t,i){let s=this.resolveInline(e,t,!0);return s?s.tile.coordsIn(Math.max(0,s.offset),t,i):Ed(this)}domIn(e,t){let i=this.resolveInline(e,t);if(i){let{tile:s,offset:r}=i;if(this.dom.contains(s.dom))return s.isText()?new Ze(s.dom,Math.min(s.dom.nodeValue.length,r)):s.domPosFor(r,s.flags&16?1:s.flags&32?-1:t);let o=i.tile.parent,l=!1;for(let a of o.children){if(l)return new Ze(a.dom,0);a==i.tile&&(l=!0)}}return new Ze(this.dom,0)}};function Ed(n){let e=n.dom.lastChild;if(!e)return n.dom.getBoundingClientRect();let t=jn(e);return t[t.length-1]||null}function Rd(n,e){let t=n.coordsIn(0,1),i=e.coordsIn(0,1);return t&&i&&i.top<t.bottom}var ke=class n extends fi{constructor(e,t){super(e),this.mark=t}get domAttrs(){return this.mark.attrs}static of(e,t){let i=new n(t||document.createElement(e.tagName),e);return t||(i.flags|=4),i}},It=class n extends J{constructor(e,t){super(e,t.length),this.text=t}sync(e){this.flags&2||(super.sync(e),this.dom.nodeValue!=this.text&&(e&&e.node==this.dom&&(e.written=!0),this.dom.nodeValue=this.text))}isText(){return!0}toString(){return JSON.stringify(this.text)}coordsIn(e,t,i){let s=this.dom.nodeValue.length;e>s&&(e=s);let r=e,o=e,l=0;e==0&&t<0||e==s&&t>=0?D.chrome||D.gecko||(e?(r--,l=1):o<s&&(o++,l=-1)):t<0?r--:o<s&&o++;let a=Yi(this.dom,r,o).getClientRects();if(!a.length)return null;let h=a[(l?l<0:t>=0)?0:a.length-1];return D.safari&&!l&&h.width==0&&(h=Array.prototype.find.call(a,c=>c.width)||h),i==null?h:es(h,(l?l>0:t<0)==i)}static of(e,t){let i=new n(t||document.createTextNode(e),e);return t||(i.flags|=2),i}},Wt=class n extends J{constructor(e,t,i,s){super(e,t,s),this.widget=i}isWidget(){return!0}get isHidden(){return this.widget.isHidden}covers(e){return this.flags&48?!1:(this.flags&(e<0?64:128))>0}coordsIn(e,t){return this.coordsInWidget(e,t,!1)}coordsInWidget(e,t,i){let s=this.widget.coordsAt(this.dom,e,t);if(s)return s;if(i)return es(this.dom.getBoundingClientRect(),this.length?e==0:t<=0);{let r=this.dom.getClientRects(),o=null;if(!r.length)return null;let l=this.flags&16?!0:this.flags&32?!1:e>0;for(let a=l?r.length-1:0;o=r[a],!(e>0?a==0:a==r.length-1||o.top<o.bottom);a+=l?-1:1);return es(o,!l)}}get overrideDOMText(){if(!this.length)return N.empty;let{root:e}=this;if(!e)return N.empty;let t=this.posAtStart;return e.view.state.doc.slice(t,t+this.length)}destroy(){super.destroy(),this.widget.destroy(this.dom)}static of(e,t,i,s,r){return r||(r=e.toDOM(t),e.editable||(r.contentEditable="false")),new n(r,i,e,s)}},pi=class extends J{constructor(e){let t=document.createElement("img");t.className="cm-widgetBuffer",t.setAttribute("aria-hidden","true"),super(t,0,e)}get isHidden(){return!0}get overrideDOMText(){return N.empty}coordsIn(e,t,i){let s=this.dom.getBoundingClientRect();return i==null?s:es(s,t>0==i)}},_r=class{constructor(e){this.index=0,this.beforeBreak=!1,this.parents=[],this.tile=e}advance(e,t,i){let{tile:s,index:r,beforeBreak:o,parents:l}=this;for(;e||t>0;)if(s.isComposite())if(o){if(!e)break;i&&i.break(),e--,o=!1}else if(r==s.children.length){if(!e&&!l.length)break;i&&i.leave(s),o=!!s.breakAfter,{tile:s,index:r}=l.pop(),r++}else{let a=s.children[r],h=a.breakAfter;(t>0?a.length<=e:a.length<e)&&(!i||i.skip(a,0,a.length)!==!1||!a.isComposite)?(o=!!h,r++,e-=a.length):(l.push({tile:s,index:r}),s=a,r=0,i&&a.isComposite()&&i.enter(a))}else{let a=s.length;if(r<a&&e){let h=Math.min(e,a-r);i&&i.skip(s,r,r+h),e-=h,r+=h}if(r==a)o=!!s.breakAfter,{tile:s,index:r}=l.pop(),r++;else if(!e)break}return this.tile=s,this.index=r,this.beforeBreak=o,this}get root(){return this.parents.length?this.parents[0].tile:this.tile}},Gr=class{constructor(e,t,i,s){this.from=e,this.to=t,this.wrapper=i,this.rank=s}},Yr=class{constructor(e,t,i){this.cache=e,this.root=t,this.blockWrappers=i,this.curLine=null,this.lastBlock=null,this.afterWidget=null,this.pos=0,this.wrappers=[],this.wrapperPos=0}addText(e,t,i,s){var r;this.flushBuffer();let o=this.ensureMarks(t,i),l=o.lastChild;if(l&&l.isText()&&!(l.flags&8)&&l.length+e.length<512){this.cache.reused.set(l,2);let a=o.children[o.children.length-1]=new It(l.dom,l.text+e);a.parent=o}else o.append(s||It.of(e,(r=this.cache.find(It))===null||r===void 0?void 0:r.dom));this.pos+=e.length,this.afterWidget=null}addComposition(e,t){let i=this.curLine;i.dom!=t.line.dom&&(i.setDOM(this.cache.reused.has(t.line)?Br(t.line.dom):t.line.dom),this.cache.reused.set(t.line,2));let s=i;for(let l=t.marks.length-1;l>=0;l--){let a=t.marks[l],h=s.lastChild;if(h instanceof ke&&h.mark.eq(a.mark))h.dom!=a.dom&&h.setDOM(Br(a.dom)),s=h;else{if(this.cache.reused.get(a)){let f=J.get(a.dom);f&&f.setDOM(Br(a.dom))}let c=ke.of(a.mark,a.dom);s.append(c),s=c}this.cache.reused.set(a,2)}let r=J.get(e.text);r&&this.cache.reused.set(r,2);let o=new It(e.text,e.text.nodeValue);o.flags|=8,this.pos=e.range.toB,s.append(o)}addInlineWidget(e,t,i){let s=this.afterWidget&&e.flags&48&&(this.afterWidget.flags&48)==(e.flags&48);s||this.flushBuffer();let r=this.ensureMarks(t,i);!s&&!(e.flags&16)&&r.append(this.getBuffer(1)),r.append(e),this.pos+=e.length,this.afterWidget=e}addMark(e,t,i){this.flushBuffer(),this.ensureMarks(t,i).append(e),this.pos+=e.length,this.afterWidget=null}addBlockWidget(e){this.getBlockPos().append(e),this.pos+=e.length,this.lastBlock=e,this.endLine()}continueWidget(e){let t=this.afterWidget||this.lastBlock;t.length+=e,this.pos+=e}addLineStart(e,t){var i;e||(e=Kh);let s=di.start(e,t||((i=this.cache.find(di))===null||i===void 0?void 0:i.dom),!!t);this.getBlockPos().append(this.lastBlock=this.curLine=s)}addLine(e){this.getBlockPos().append(e),this.pos+=e.length,this.lastBlock=e,this.endLine()}addBreak(){this.lastBlock.flags|=1,this.endLine(),this.pos++}addLineStartIfNotCovered(e){this.blockPosCovered()||this.addLineStart(e)}ensureLine(e){this.curLine||this.addLineStart(e)}ensureMarks(e,t){var i;let s=this.curLine;for(let r=e.length-1;r>=0;r--){let o=e[r],l;if(t>0&&(l=s.lastChild)&&l instanceof ke&&l.mark.eq(o))s=l,t--;else{let a=ke.of(o,(i=this.cache.find(ke,h=>h.mark.eq(o)))===null||i===void 0?void 0:i.dom);s.append(a),s=a,t=0}}return s}endLine(){if(this.curLine){this.flushBuffer();let e=this.curLine.lastChild;(!e||!Ha(this.curLine,!1)||e.dom.nodeName!="BR"&&e.isWidget()&&!(D.ios&&Ha(this.curLine,!0)))&&this.curLine.append(this.cache.findWidget(Lr,0,32)||new Wt(Lr.toDOM(),0,Lr,32)),this.curLine=this.afterWidget=null}}updateBlockWrappers(){this.wrapperPos>this.pos+1e4&&(this.blockWrappers.goto(this.pos),this.wrappers.length=0);for(let e=this.wrappers.length-1;e>=0;e--)this.wrappers[e].to<this.pos&&this.wrappers.splice(e,1);for(let e=this.blockWrappers;e.value&&e.from<=this.pos;e.next())if(e.to>=this.pos){let t=e.rank*102+e.value.rank,i=new Gr(e.from,e.to,e.value,t),s=this.wrappers.length;for(;s>0&&(this.wrappers[s-1].rank-i.rank||this.wrappers[s-1].to-i.to)<0;)s--;this.wrappers.splice(s,0,i)}this.wrapperPos=this.pos}getBlockPos(){var e;this.updateBlockWrappers();let t=this.root;for(let i of this.wrappers){let s=t.lastChild;if(i.from<this.pos&&s instanceof ht&&s.wrapper.eq(i.wrapper))t=s;else{let r=ht.of(i.wrapper,(e=this.cache.find(ht,o=>o.wrapper.eq(i.wrapper)))===null||e===void 0?void 0:e.dom);t.append(r),t=r}}return t}blockPosCovered(){let e=this.lastBlock;return e!=null&&!e.breakAfter&&(!e.isWidget()||(e.flags&160)>0)}getBuffer(e){let t=2|(e<0?16:32),i=this.cache.find(pi,void 0,1);return i&&(i.flags=t),i||new pi(t)}flushBuffer(){this.afterWidget&&!(this.afterWidget.flags&32)&&(this.afterWidget.parent.append(this.getBuffer(-1)),this.afterWidget=null)}},Xr=class{constructor(e){this.skipCount=0,this.text="",this.textOff=0,this.cursor=e.iter()}skip(e){this.textOff+e<=this.text.length?this.textOff+=e:(this.skipCount+=e-(this.text.length-this.textOff),this.text="",this.textOff=0)}next(e){if(this.textOff==this.text.length){let{value:s,lineBreak:r,done:o}=this.cursor.next(this.skipCount);if(this.skipCount=0,o)throw new Error("Ran out of text content when drawing inline views");this.text=s;let l=this.textOff=Math.min(e,s.length);return r?null:s.slice(0,l)}let t=Math.min(this.text.length,this.textOff+e),i=this.text.slice(this.textOff,t);return this.textOff=t,i}},is=[Wt,di,It,ke,pi,ht,ui];for(let n=0;n<is.length;n++)is[n].bucket=n;var Jr=class{constructor(e){this.view=e,this.buckets=is.map(()=>[]),this.index=is.map(()=>0),this.reused=new Map}add(e){let t=e.constructor.bucket,i=this.buckets[t];i.length<6?i.push(e):i[this.index[t]=(this.index[t]+1)%6]=e}find(e,t,i=2){let s=e.bucket,r=this.buckets[s],o=this.index[s];for(let l=0;l<r.length;l++){let a=(l+o)%r.length,h=r[a];if((!t||t(h))&&!this.reused.has(h))return r.splice(a,1),a<o&&this.index[s]--,this.reused.set(h,i),h}return null}findWidget(e,t,i){let s=this.buckets[0];if(s.length)for(let r=0,o=0;;r++){if(r==s.length){if(o)return null;o=1,r=0}let l=s[r];if(!this.reused.has(l)&&(o==0?l.widget.compare(e):l.widget.constructor==e.constructor&&e.updateDOM(l.dom,this.view,l.widget)))return s.splice(r,1),r<this.index[0]&&this.index[0]--,l.widget==e&&l.length==t&&(l.flags&497)==i?(this.reused.set(l,1),l):(this.reused.set(l,2),new Wt(l.dom,t,e,l.flags&-498|i))}}reuse(e){return this.reused.set(e,1),e}maybeReuse(e,t=2){if(!this.reused.has(e))return this.reused.set(e,t),e.dom}clear(){for(let e=0;e<this.buckets.length;e++)this.buckets[e].length=this.index[e]=0}},Qr=class{constructor(e,t,i,s,r){this.view=e,this.decorations=s,this.disallowBlockEffectsFor=r,this.openWidget=!1,this.openMarks=0,this.cache=new Jr(e),this.text=new Xr(e.state.doc),this.builder=new Yr(this.cache,new ui(e,e.contentDOM),H.iter(i)),this.cache.reused.set(t,2),this.old=new _r(t),this.reuseWalker={skip:(o,l,a)=>{if(this.cache.add(o),o.isComposite())return!1},enter:o=>this.cache.add(o),leave:()=>{},break:()=>{}}}run(e,t){let i=t&&this.getCompositionContext(t.text);for(let s=0,r=0,o=0;;){let l=o<e.length?e[o++]:null,a=l?l.fromA:this.old.root.length;if(a>s){let h=a-s;this.preserve(h,!o,!l),s=a,r+=h}if(!l)break;t&&l.fromA<=t.range.fromA&&l.toA>=t.range.toA?(this.forward(l.fromA,t.range.fromA,t.range.fromA<t.range.toA?1:-1),this.emit(r,t.range.fromB),this.builder.flushBuffer(),this.cache.clear(),this.builder.addComposition(t,i),this.text.skip(t.range.toB-t.range.fromB),this.forward(t.range.fromA,l.toA),this.emit(t.range.toB,l.toB)):(this.forward(l.fromA,l.toA),this.emit(r,l.toB)),r=l.toB,s=l.toA}return this.builder.curLine&&this.builder.endLine(),this.builder.root}preserve(e,t,i){let s=Nd(this.old),r=this.openMarks;this.old.advance(e,i?1:-1,{skip:(o,l,a)=>{if(o.isWidget())if(this.openWidget)this.builder.continueWidget(a-l);else{let h=a>0||l<o.length?Wt.of(o.widget,this.view,a-l,o.flags&496,this.cache.maybeReuse(o)):this.cache.reuse(o);h.flags&256?(h.flags&=-2,this.builder.addBlockWidget(h)):(this.builder.ensureLine(null),this.builder.addInlineWidget(h,s,r),r=s.length)}else if(o.isText())this.builder.ensureLine(null),!l&&a==o.length&&!this.cache.reused.has(o)?this.builder.addText(o.text,s,r,this.cache.reuse(o)):(this.cache.add(o),this.builder.addText(o.text.slice(l,a),s,r)),r=s.length;else if(o.isLine())o.flags&=-2,this.cache.reused.set(o,1),this.builder.addLine(o);else if(o instanceof pi)this.cache.add(o);else if(o instanceof ke)this.builder.ensureLine(null),this.builder.addMark(o,s,r),this.cache.reused.set(o,1),r=s.length;else return!1;this.openWidget=!1},enter:o=>{o.isLine()?this.builder.addLineStart(o.attrs,this.cache.maybeReuse(o)):(this.cache.add(o),o instanceof ke&&s.unshift(o.mark)),this.openWidget=!1},leave:o=>{o.isLine()?s.length&&(s.length=r=0):o instanceof ke&&(s.shift(),r=Math.min(r,s.length))},break:()=>{this.builder.addBreak(),this.openWidget=!1}}),this.text.skip(e)}emit(e,t){let i=null,s=this.builder,r=-1,o=H.spans(this.decorations,e,t,{point:(l,a,h,c,f,u)=>{if(h instanceof Ft){if(this.disallowBlockEffectsFor[u]){if(h.block)throw new RangeError("Block decorations may not be specified via plugins");if(a>this.view.state.doc.lineAt(l).to)throw new RangeError("Decorations that replace line breaks may not be specified via plugins")}if(r=c.length,f>c.length)s.continueWidget(a-l);else{let d=h.widget||(h.block?gt.block:gt.inline),p=Pd(h),m=this.cache.findWidget(d,a-l,p)||Wt.of(d,this.view,a-l,p);h.block?(h.startSide>0&&s.addLineStartIfNotCovered(i),s.addBlockWidget(m)):(s.ensureLine(i),s.addInlineWidget(m,c,f))}i=null}else i=Id(i,h);a>l&&this.text.skip(a-l)},span:(l,a,h,c)=>{for(let f=l;f<a;){let u=this.text.next(Math.min(512,a-f));u==null?(s.addLineStartIfNotCovered(i),s.addBreak(),f++):(s.ensureLine(i),s.addText(u,h,f==l?c:h.length),f+=u.length),i=null}r=h.length}});r>-1&&(this.openWidget=o>r),this.openWidget||s.addLineStartIfNotCovered(i),this.openMarks=o}forward(e,t,i=1){t-e<=10?this.old.advance(t-e,i,this.reuseWalker):(this.old.advance(5,-1,this.reuseWalker),this.old.advance(t-e-10,-1),this.old.advance(5,i,this.reuseWalker))}getCompositionContext(e){let t=[],i=null;for(let s=e.parentNode;;s=s.parentNode){let r=J.get(s);if(s==this.view.contentDOM)break;r instanceof ke?t.push(r):r?.isLine()?i=r:r instanceof ht||(s.nodeName=="DIV"&&!i&&s!=this.view.contentDOM?i=new di(s,Kh):i||t.push(ke.of(new Ui({tagName:s.nodeName.toLowerCase(),attributes:md(s)}),s)))}return{line:i,marks:t}}};function Ha(n,e){let t=i=>{for(let s of i.children)if((e?s.isText():s.length)||t(s))return!0;return!1};return t(n)}function Pd(n){let e=n.isReplace?(n.startSide<0?64:0)|(n.endSide>0?128:0):n.startSide>0?32:16;return n.block&&(e|=256),e}var Kh={class:"cm-line"};function Id(n,e){let t=e.spec.attributes,i=e.spec.class;return!t&&!i||(n||(n={class:"cm-line"}),t&&Ro(t,n),i&&(n.class+=" "+i)),n}function Nd(n){let e=[];for(let t=n.parents.length;t>1;t--){let i=t==n.parents.length?n.tile:n.parents[t].tile;i instanceof ke&&e.push(i.mark)}return e}function Br(n){let e=J.get(n);return e&&e.setDOM(n.cloneNode()),n}var gt=class extends be{constructor(e){super(),this.tag=e}eq(e){return e.tag==this.tag}toDOM(){return document.createElement(this.tag)}updateDOM(e){return e.nodeName.toLowerCase()==this.tag}get isHidden(){return!0}};gt.inline=new gt("span");gt.block=new gt("div");var Lr=new class extends be{toDOM(){return document.createElement("br")}get isHidden(){return!0}get editable(){return!0}},ns=class{constructor(e){this.view=e,this.decorations=[],this.blockWrappers=[],this.dynamicDecorationMap=[!1],this.domChanged=null,this.hasComposition=null,this.editContextFormatting=O.none,this.lastCompositionAfterCursor=!1,this.minWidth=0,this.minWidthFrom=0,this.minWidthTo=0,this.impreciseAnchor=null,this.impreciseHead=null,this.forceSelection=!1,this.lastUpdate=Date.now(),this.updateDeco(),this.tile=new ui(e,e.contentDOM),this.updateInner([new Ke(0,0,0,e.state.doc.length)],null)}update(e){var t;let i=e.changedRanges;this.minWidth>0&&i.length&&(i.every(({fromA:c,toA:f})=>f<this.minWidthFrom||c>this.minWidthTo)?(this.minWidthFrom=e.changes.mapPos(this.minWidthFrom,1),this.minWidthTo=e.changes.mapPos(this.minWidthTo,1)):this.minWidth=this.minWidthFrom=this.minWidthTo=0),this.updateEditContextFormatting(e);let s=-1;this.view.inputState.composing>=0&&!this.view.observer.editContext&&(!((t=this.domChanged)===null||t===void 0)&&t.newSel?s=this.domChanged.newSel.head:!$d(e.changes,this.hasComposition)&&!e.selectionSet&&(s=e.state.selection.main.head));let r=s>-1?Hd(this.view,e.changes,s):null;if(this.domChanged=null,this.hasComposition){let{from:c,to:f}=this.hasComposition;i=new Ke(c,f,e.changes.mapPos(c,-1),e.changes.mapPos(f,1)).addToSet(i.slice())}this.hasComposition=r?{from:r.range.fromB,to:r.range.toB}:null,(D.ie||D.chrome)&&!r&&e&&e.state.doc.lines!=e.startState.doc.lines&&(this.forceSelection=!0);let o=this.decorations,l=this.blockWrappers;this.updateDeco();let a=zd(o,this.decorations,e.changes);a.length&&(i=Ke.extendWithRanges(i,a));let h=qd(l,this.blockWrappers,e.changes);return h.length&&(i=Ke.extendWithRanges(i,h)),r&&!i.some(c=>c.fromA<=r.range.fromA&&c.toA>=r.range.toA)&&(i=r.range.addToSet(i.slice())),this.tile.flags&2&&i.length==0?!1:(this.updateInner(i,r),e.transactions.length&&(this.lastUpdate=Date.now()),!0)}updateInner(e,t){this.view.viewState.mustMeasureContent=!0;let{observer:i}=this.view;i.ignore(()=>{if(t||e.length){let o=this.tile,l=new Qr(this.view,o,this.blockWrappers,this.decorations,this.dynamicDecorationMap);t&&J.get(t.text)&&l.cache.reused.set(J.get(t.text),2),this.tile=l.run(e,t),Zr(o,l.cache.reused)}this.tile.dom.style.height=this.view.viewState.contentHeight/this.view.scaleY+"px",this.tile.dom.style.flexBasis=this.minWidth?this.minWidth+"px":"";let r=D.chrome||D.ios?{node:i.selectionRange.focusNode,written:!1}:void 0;this.tile.sync(r),r&&(r.written||i.selectionRange.focusNode!=r.node||!this.tile.dom.contains(r.node))&&(this.forceSelection=!0),this.tile.dom.style.height=""});let s=[];if(this.view.viewport.from||this.view.viewport.to<this.view.state.doc.length)for(let r of this.tile.children)r.isWidget()&&r.widget instanceof zi&&s.push(r.dom);i.updateGaps(s)}updateEditContextFormatting(e){this.editContextFormatting=this.editContextFormatting.map(e.changes);for(let t of e.transactions)for(let i of t.effects)i.is(Hh)&&(this.editContextFormatting=i.value)}updateSelection(e=!1,t=!1){(e||!this.view.observer.selectionRange.focusNode)&&this.view.observer.readSelectionRange();let{dom:i}=this.tile,s=this.view.root.activeElement,r=s==i,o=!r&&!(this.view.state.facet(at)||i.tabIndex>-1)&&Fi(i,this.view.observer.selectionRange)&&!(s&&i.contains(s));if(!(r||t||o))return;let l=this.forceSelection;this.forceSelection=!1;let a=this.view.state.selection.main,h,c;if(a.empty?c=h=this.inlineDOMNearPos(a.anchor,a.assoc||1):(c=this.inlineDOMNearPos(a.head,a.head==a.from?1:-1),h=this.inlineDOMNearPos(a.anchor,a.anchor==a.from?1:-1)),D.gecko&&a.empty&&!this.hasComposition&&Fd(h)){let u=document.createTextNode("");this.view.observer.ignore(()=>h.node.insertBefore(u,h.node.childNodes[h.offset]||null)),h=c=new Ze(u,0),l=!0}let f=this.view.observer.selectionRange;(l||!f.focusNode||(!Hi(h.node,h.offset,f.anchorNode,f.anchorOffset)||!Hi(c.node,c.offset,f.focusNode,f.focusOffset))&&!this.suppressWidgetCursorChange(f,a))&&(this.view.observer.ignore(()=>{D.android&&D.chrome&&i.contains(f.focusNode)&&Kd(f.focusNode,i)&&(i.blur(),i.focus({preventScroll:!0}));let u=Gi(this.view.root);if(u)if(a.empty){if(D.gecko){let d=Wd(h.node,h.offset);if(d&&d!=3){let p=(d==1?vh:Sh)(h.node,h.offset);p&&(h=new Ze(p.node,p.offset))}}u.collapse(h.node,h.offset),a.bidiLevel!=null&&u.caretBidiLevel!==void 0&&(u.caretBidiLevel=a.bidiLevel)}else if(u.extend){u.collapse(h.node,h.offset);try{u.extend(c.node,c.offset)}catch{}}else{let d=document.createRange();a.anchor>a.head&&([h,c]=[c,h]),d.setEnd(c.node,c.offset),d.setStart(h.node,h.offset),u.removeAllRanges(),u.addRange(d)}o&&this.view.root.activeElement==i&&(i.blur(),s&&s.focus())}),this.view.observer.setSelectionRange(h,c)),this.impreciseAnchor=h.precise?null:new Ze(f.anchorNode,f.anchorOffset),this.impreciseHead=c.precise?null:new Ze(f.focusNode,f.focusOffset)}suppressWidgetCursorChange(e,t){return this.hasComposition&&t.empty&&Hi(e.focusNode,e.focusOffset,e.anchorNode,e.anchorOffset)&&this.posFromDOM(e.focusNode,e.focusOffset)==t.head}enforceCursorAssoc(){if(this.hasComposition)return;let{view:e}=this,t=e.state.selection.main,i=Gi(e.root),{anchorNode:s,anchorOffset:r}=e.observer.selectionRange;if(!i||!t.empty||!t.assoc||!i.modify)return;let o=this.lineAt(t.head,t.assoc);if(!o)return;let l=o.posAtStart;if(t.head==l||t.head==l+o.length)return;let a=this.coordsAt(t.head,-1),h=this.coordsAt(t.head,1);if(!a||!h||a.bottom>h.top)return;let c=this.domAtPos(t.head+t.assoc,t.assoc);i.collapse(c.node,c.offset),i.modify("move",t.assoc<0?"forward":"backward","lineboundary"),e.observer.readSelectionRange();let f=e.observer.selectionRange;e.docView.posFromDOM(f.anchorNode,f.anchorOffset)!=t.from&&i.collapse(s,r)}posFromDOM(e,t){let i=this.tile.nearest(e);if(!i)return this.tile.dom.compareDocumentPosition(e)&2?0:this.view.state.doc.length;let s=i.posAtStart;if(i.isComposite()){let r;if(e==i.dom)r=i.dom.childNodes[t];else{let o=ct(e)==0?0:t==0?-1:1;for(;;){let l=e.parentNode;if(l==i.dom)break;o==0&&l.firstChild!=l.lastChild&&(e==l.firstChild?o=-1:o=1),e=l}o<0?r=e:r=e.nextSibling}if(r==i.dom.firstChild)return s;for(;r&&!J.get(r);)r=r.nextSibling;if(!r)return s+i.length;for(let o=0,l=s;;o++){let a=i.children[o];if(a.dom==r)return l;l+=a.length+a.breakAfter}}else return i.isText()?e==i.dom?s+t:s+(t?i.length:0):s}domAtPos(e,t){let{tile:i,offset:s}=this.tile.resolveBlock(e,t);return i.isWidget()?i.domPosFor(s,t):i.domIn(s,t)}inlineDOMNearPos(e,t){let i,s=-1,r=!1,o,l=-1,a=!1;return this.tile.blockTiles((h,c)=>{if(h.isWidget()){if(h.flags&32&&c>=e)return!0;h.flags&16&&(r=!0)}else{let f=c+h.length;if(c<=e&&(i=h,s=e-c,r=f<e),f>=e&&!o&&(o=h,l=e-c,a=c>e),c>e&&o)return!0}}),!i&&!o?this.domAtPos(e,t):(r&&o?i=null:a&&i&&(o=null),i&&t<0||!o?i.domIn(s,t):o.domIn(l,t))}coordsAt(e,t,i){let{tile:s,offset:r}=this.tile.resolveBlock(e,t);return s.isWidget()?s.widget instanceof zi?null:s.coordsInWidget(r,t,!0):s.coordsIn(r,t,i)}lineAt(e,t){let{tile:i}=this.tile.resolveBlock(e,t);return i.isLine()?i:null}coordsForChar(e){let{tile:t,offset:i}=this.tile.resolveBlock(e,1);if(!t.isLine())return null;function s(r,o){if(r.isComposite())for(let l of r.children){if(l.length>=o){let a=s(l,o);if(a)return a}if(o-=l.length,o<0)break}else if(r.isText()&&o<r.length){let l=ee(r.text,o);if(l==o)return null;let a=Yi(r.dom,o,l).getClientRects();for(let h=0;h<a.length;h++){let c=a[h];if(h==a.length-1||c.top<c.bottom&&c.left<c.right)return c}}return null}return s(t,i)}measureVisibleLineHeights(e){let t=[],{from:i,to:s}=e,r=this.view.contentDOM.clientWidth,o=r>Math.max(this.view.scrollDOM.clientWidth,this.minWidth)+1,l=-1,a=this.view.textDirection==q.LTR,h=0,c=(f,u,d)=>{for(let p=0;p<f.children.length&&!(u>s);p++){let m=f.children[p],g=u+m.length,b=m.dom.getBoundingClientRect(),{height:w}=b;if(d&&!p&&(h+=b.top-d.top),m instanceof ht)g>i&&c(m,u,b);else if(u>=i&&(h>0&&t.push(-h),t.push(w+h),h=0,o)){let x=m.dom.lastChild,B=x?jn(x):[];if(B.length){let v=B[B.length-1],S=a?v.right-b.left:b.right-v.left;S>l&&(l=S,this.minWidth=r,this.minWidthFrom=u,this.minWidthTo=g)}}d&&p==f.children.length-1&&(h+=d.bottom-b.bottom),u=g+m.breakAfter}};return c(this.tile,0,null),t}textDirectionAt(e){let{tile:t}=this.tile.resolveBlock(e,1);return getComputedStyle(t.dom).direction=="rtl"?q.RTL:q.LTR}measureTextSize(){let e=this.tile.blockTiles(o=>{if(o.isLine()&&o.children.length&&o.length<=20){let l=0,a;for(let h of o.children){if(!h.isText()||/[^ -~]/.test(h.text))return;let c=jn(h.dom);if(c.length!=1)return;l+=c[0].width,a=c[0].height}if(l)return{lineHeight:o.dom.getBoundingClientRect().height,charWidth:l/o.length,textHeight:a}}});if(e)return e;let t=document.createElement("div"),i,s,r;return t.className="cm-line",t.style.width="99999px",t.style.position="absolute",t.textContent="abc def ghi jkl mno pqr stu",this.view.observer.ignore(()=>{this.tile.dom.appendChild(t);let o=jn(t.firstChild)[0];i=t.getBoundingClientRect().height,s=o&&o.width?o.width/27:7,r=o&&o.height?o.height:i,t.remove()}),{lineHeight:i,charWidth:s,textHeight:r}}computeBlockGapDeco(){let e=[],t=this.view.viewState;for(let i=0,s=0;;s++){let r=s==t.viewports.length?null:t.viewports[s],o=r?r.from-1:this.view.state.doc.length;if(o>i){let l=(t.lineBlockAt(o).bottom-t.lineBlockAt(i).top)/this.view.scaleY;e.push(O.replace({widget:new zi(l),block:!0,inclusive:!0,isBlockGap:!0}).range(i,o))}if(!r)break;i=r.to+1}return O.set(e)}updateDeco(){let e=1,t=this.view.state.facet(gs).map(r=>(this.dynamicDecorationMap[e++]=typeof r=="function")?r(this.view):r),i=!1,s=this.view.state.facet(Wo).map((r,o)=>{let l=typeof r=="function";return l&&(i=!0),l?r(this.view):r});for(s.length&&(this.dynamicDecorationMap[e++]=i,t.push(H.join(s))),this.decorations=[this.editContextFormatting,...t,this.computeBlockGapDeco(),this.view.viewState.lineGapDeco];e<this.decorations.length;)this.dynamicDecorationMap[e++]=!1;this.blockWrappers=this.view.state.facet(Vh).map(r=>typeof r=="function"?r(this.view):r)}scrollIntoView(e){if(e.isSnapshot){let h=this.view.viewState.lineBlockAt(e.range.head);this.view.scrollDOM.scrollTop=h.top-e.yMargin,this.view.scrollDOM.scrollLeft=e.xMargin;return}for(let h of this.view.state.facet(Fh))try{if(h(this.view,e.range,e))return!0}catch(c){he(this.view.state,c,"scroll handler")}let{range:t}=e,i=this.coordsAt(t.head,t.assoc||(t.head>t.anchor?-1:1)),s;if(!i)return;!t.empty&&(s=this.coordsAt(t.anchor,t.anchor>t.head?-1:1))&&(i={left:Math.min(i.left,s.left),top:Math.min(i.top,s.top),right:Math.max(i.right,s.right),bottom:Math.max(i.bottom,s.bottom)});let r=Vo(this.view),o={left:i.left-r.left,top:i.top-r.top,right:i.right+r.right,bottom:i.bottom+r.bottom},{offsetWidth:l,offsetHeight:a}=this.view.scrollDOM;if(yd(this.view.scrollDOM,o,t.head<t.anchor?-1:1,e.x,e.y,Math.max(Math.min(e.xMargin,l),-l),Math.max(Math.min(e.yMargin,a),-a),this.view.textDirection==q.LTR),window.visualViewport&&window.innerHeight-window.visualViewport.height>1&&(i.top>window.visualViewport.offsetTop+window.visualViewport.height||i.bottom<window.visualViewport.offsetTop)){let h=this.view.docView.lineAt(t.head,1);if(h){let c=yh(h.dom);h.dom.scrollIntoView({block:"nearest"}),xh(c,!1)}}}lineHasWidget(e){let t=i=>i.isWidget()||i.children.some(t);return t(this.tile.resolveBlock(e,1).tile)}destroy(){Zr(this.tile)}};function Zr(n,e){let t=e?.get(n);if(t!=1){t==null&&n.destroy();for(let i of n.children)Zr(i,e)}}function Fd(n){return n.node.nodeType==1&&n.node.firstChild&&(n.offset==0||n.node.childNodes[n.offset-1].contentEditable=="false")&&(n.offset==n.node.childNodes.length||n.node.childNodes[n.offset].contentEditable=="false")}function $h(n,e){let t=n.observer.selectionRange;if(!t.focusNode)return null;let i=vh(t.focusNode,t.focusOffset),s=Sh(t.focusNode,t.focusOffset),r=i||s;if(s&&i&&s.node!=i.node){let l=J.get(s.node);if(!l||l.isText()&&l.text!=s.node.nodeValue)r=s;else if(n.docView.lastCompositionAfterCursor){let a=J.get(i.node);!a||a.isText()&&a.text!=i.node.nodeValue||(r=s)}}if(n.docView.lastCompositionAfterCursor=r!=i,!r)return null;let o=e-r.offset;return{from:o,to:o+r.node.nodeValue.length,node:r.node}}function Hd(n,e,t){let i=$h(n,t);if(!i)return null;let{node:s,from:r,to:o}=i,l=s.nodeValue;if(/[\n\r]/.test(l)||n.state.doc.sliceString(i.from,i.to)!=l)return null;let a=e.invertedDesc;return{range:new Ke(a.mapPos(r),a.mapPos(o),r,o),text:s}}function Wd(n,e){return n.nodeType!=1?0:(e&&n.childNodes[e-1].contentEditable=="false"?1:0)|(e<n.childNodes.length&&n.childNodes[e].contentEditable=="false"?2:0)}var Vd=class{constructor(){this.changes=[]}compareRange(e,t){hi(e,t,this.changes)}comparePoint(e,t){hi(e,t,this.changes)}boundChange(e){hi(e,e,this.changes)}};function zd(n,e,t){let i=new Vd;return H.compare(n,e,t,i),i.changes}var eo=class{constructor(){this.changes=[]}compareRange(e,t){hi(e,t,this.changes)}comparePoint(){}boundChange(e){hi(e,e,this.changes)}};function qd(n,e,t){let i=new eo;return H.compare(n,e,t,i),i.changes}function Kd(n,e){for(let t=n;t&&t!=e;t=t.assignedSlot||t.parentNode)if(t.nodeType==1&&t.contentEditable=="false")return!0;return!1}function $d(n,e){let t=!1;return e&&n.iterChangedRanges((i,s)=>{i<e.to&&s>e.from&&(t=!0)}),t}var zi=class extends be{constructor(e){super(),this.height=e}toDOM(){let e=document.createElement("div");return e.className="cm-gap",this.updateDOM(e),e}eq(e){return e.height==this.height}updateDOM(e){return e.style.height=this.height+"px",!0}get editable(){return!0}get estimatedHeight(){return this.height}ignoreEvent(){return!1}};function jd(n,e,t=1){let i=n.charCategorizer(e),s=n.doc.lineAt(e),r=e-s.from;if(s.length==0)return y.cursor(e);r==0?t=1:r==s.length&&(t=-1);let o=r,l=r;t<0?o=ee(s.text,r,!1):l=ee(s.text,r);let a=i(s.text.slice(o,l));for(;o>0;){let h=ee(s.text,o,!1);if(i(s.text.slice(h,o))!=a)break;o=h}for(;l<s.length;){let h=ee(s.text,l);if(i(s.text.slice(l,h))!=a)break;l=h}return y.undirectionalRange(o+s.from,l+s.from)}function Ud(n,e,t,i,s){let r=Math.round((i-e.left)*n.defaultCharacterWidth);if(n.lineWrapping&&t.height>n.defaultLineHeight*1.5){let l=n.viewState.heightOracle.textHeight,a=Math.floor((s-t.top-(n.defaultLineHeight-l)*.5)/l);r+=a*n.viewState.heightOracle.lineLength}let o=n.state.sliceDoc(t.from,t.to);return t.from+Pn(o,r,n.state.tabSize)}function to(n,e,t){let i=n.lineBlockAt(e);if(Array.isArray(i.type)){let s;for(let r of i.type){if(r.from>e)break;if(!(r.to<e)){if(r.from<e&&r.to>e)return r;(!s||r.type==ce.Text&&(s.type!=r.type||(t<0?r.from<e:r.to>e)))&&(s=r)}}return s||i}return i}function _d(n,e,t,i){let s=to(n,e.head,e.assoc||-1),r=!i||s.type!=ce.Text||!(n.lineWrapping||s.widgetLineBreaks)?null:n.coordsAtPos(e.assoc<0&&e.head>s.from?e.head-1:e.head);if(r){let o=n.dom.getBoundingClientRect(),l=n.textDirectionAt(s.from),a=n.posAtCoords({x:t==(l==q.LTR)?o.right-1:o.left+1,y:(r.top+r.bottom)/2});if(a!=null)return y.cursor(a,t?-1:1)}return y.cursor(t?s.to:s.from,t?-1:1)}function Wa(n,e,t,i){let s=n.state.doc.lineAt(e.head),r=n.bidiSpans(s),o=n.textDirectionAt(s.from);for(let l=e,a=null;;){let h=Dd(s,r,o,l,t),c=Dh;if(!h){if(s.number==(t?n.state.doc.lines:1))return l;c=`
`,s=n.state.doc.line(s.number+(t?1:-1)),r=n.bidiSpans(s),h=n.visualLineSide(s,!t)}if(a){if(!a(c))return l}else{if(!i)return h;a=i(c)}l=h}}function Gd(n,e,t){let i=n.state.charCategorizer(e),s=i(t);return r=>{let o=i(r);return s==$.Space&&(s=o),s==o}}function Yd(n,e,t,i){let s=e.head,r=t?1:-1;if(s==(t?n.state.doc.length:0))return y.cursor(s,e.assoc);let o=e.goalColumn,l,a=n.contentDOM.getBoundingClientRect(),h=n.coordsAtPos(s,e.assoc||((e.empty?t:e.head==e.from)?1:-1)),c=n.documentTop;if(h)o==null&&(o=h.left-a.left),l=r<0?h.top:h.bottom;else{let p=n.viewState.lineBlockAt(s);o==null&&(o=Math.min(a.right-a.left,n.defaultCharacterWidth*(s-p.from))),l=(r<0?p.top:p.bottom)+c}let f=a.left+o,u=n.viewState.heightOracle.textHeight>>1,d=i??u;for(let p=0;;p+=u){let m=l+(d+p)*r,g=io(n,{x:f,y:m},!1,r);if(t?m>a.bottom:m<a.top)return y.cursor(g.pos,g.assoc);let b=n.coordsAtPos(g.pos,g.assoc),w=b?(b.top+b.bottom)/2:0;if(!b||(t?w>l:w<l))return y.cursor(g.pos,g.assoc,void 0,o)}}function qi(n,e,t){for(;;){let i=0;for(let s of n)s.between(e-1,e+1,(r,o,l)=>{if(e>r&&e<o){let a=i||t||(e-r<o-e?-1:1);e=a<0?r:o,i=a}});if(!i)return e}}function jh(n,e){let t=null;for(let i=0;i<e.ranges.length;i++){let s=e.ranges[i],r=null;if(s.empty){let o=qi(n,s.from,0);o!=s.from&&(r=y.cursor(o,-1))}else{let o=qi(n,s.from,-1),l=qi(n,s.to,1);(o!=s.from||l!=s.to)&&(s.undirectional?r=y.undirectionalRange(s.from,s.to):r=y.range(s.from==s.anchor?o:l,s.from==s.head?o:l))}r&&(t||(t=e.ranges.slice()),t[i]=r)}return t?y.create(t,e.mainIndex):e}function Er(n,e,t){let i=qi(n.state.facet(Xi).map(s=>s(n)),t.from,e.head>t.from?-1:1);return i==t.from?t:y.cursor(i,i<t.from?1:-1)}var He=class{constructor(e,t){this.pos=e,this.assoc=t}};function io(n,e,t,i){let s=n.contentDOM.getBoundingClientRect(),r=s.top+n.viewState.paddingTop,{x:o,y:l}=e,a=l-r,h;for(;;){if(a<0)return new He(0,1);if(a>n.viewState.docHeight)return new He(n.state.doc.length,-1);if(h=n.elementAtHeight(a),i==null)break;if(h.type==ce.Text){if(i<0?h.to<n.viewport.from:h.from>n.viewport.to)break;let u=n.docView.coordsAt(i<0?h.from:h.to,i>0?-1:1);if(u&&(i<0?u.top<=a+r:u.bottom>=a+r))break}let f=n.viewState.heightOracle.textHeight/2;a=i>0?h.bottom+f:h.top-f}if(n.viewport.from>=h.to||n.viewport.to<=h.from){if(t)return null;if(h.type==ce.Text){let f=Ud(n,s,h,o,l);return new He(f,f==h.from?1:-1)}}if(h.type!=ce.Text)return a<(h.top+h.bottom)/2?new He(h.from,1):new He(h.to,-1);let c=n.docView.lineAt(h.from,2);return(!c||c.length!=h.length)&&(c=n.docView.lineAt(h.from,-2)),new no(n,o,l,n.textDirectionAt(h.from)).scanTile(c,h.from)}var no=class{constructor(e,t,i,s){this.view=e,this.x=t,this.y=i,this.baseDir=s,this.line=null,this.spans=null}bidiSpansAt(e){return(!this.line||this.line.from>e||this.line.to<e)&&(this.line=this.view.state.doc.lineAt(e),this.spans=this.view.bidiSpans(this.line)),this}baseDirAt(e,t){let{line:i,spans:s}=this.bidiSpansAt(e);return s[We.find(s,e-i.from,-1,t)].level==this.baseDir}dirAt(e,t){let{line:i,spans:s}=this.bidiSpansAt(e);return s[We.find(s,e-i.from,-1,t)].dir}bidiIn(e,t){let{spans:i,line:s}=this.bidiSpansAt(e);return i.length>1||i.length&&(i[0].level!=this.baseDir||i[0].to+s.from<t)}scan(e,t,i=!1){let s=0,r=e.length-1,o=new Set,l=this.bidiIn(e[0],e[r]),a,h,c=-1,f=1e9,u;e:for(;s<r;){let p=r-s,m=s+r>>1;t:if(o.has(m)){for(let w=1;w<p;w++){let x=m+w;if(x>=r&&(x-=p),!o.has(x)){m=x;break t}}break e}o.add(m);let g=t(m),b=0;if(g)for(let w=0;w<g.length;w++){let x=g[w];if(!(x.width==0&&g.length>1))if(x.bottom<this.y)(!a||a.bottom<x.bottom)&&(a=x),b=1;else if(x.top>this.y)(!h||h.top>x.top)&&(h=x),b=-1;else{let B=x.left>this.x?this.x-x.left:x.right<this.x?this.x-x.right:0,v=Math.abs(B);v<f&&(c=m,f=v,u=x),B&&(b=B<0==(this.baseDir==q.LTR)?-1:1)}}b==-1&&(!l||this.baseDirAt(e[m],1))?r=m:b==1&&(!l||this.baseDirAt(e[m+1],-1))&&(s=m+1)}if(!u){if(!h&&!a)return{i:0,after:!1};let p=a&&(!h||this.y-a.bottom<h.top-this.y)?a:h;return this.y=(p.top+p.bottom)/2,this.scan(e,t,!0)}if(f&&!i){let{top:p,bottom:m}=u;if(a&&a.bottom>(p+p+m)/3)return this.y=a.bottom-1,this.scan(e,t,!0);if(h&&h.top<(p+m+m)/3)return this.y=h.top+1,this.scan(e,t,!0)}let d=(l?this.dirAt(e[c],1):this.baseDir)==q.LTR;return{i:c,after:this.x>(u.left+u.right)/2==d}}scanText(e,t){let i=[];for(let r=0;r<e.length;r=ee(e.text,r))i.push(t+r);i.push(t+e.length);let s=this.scan(i,r=>{let o=i[r]-t,l=i[r+1]-t;return Yi(e.dom,o,l).getClientRects()});return s.after?new He(i[s.i+1],-1):new He(i[s.i],1)}scanTile(e,t){if(!e.length)return new He(t,1);if(e.children.length==1){let l=e.children[0];if(l.isText())return this.scanText(l,t);if(l.isComposite())return this.scanTile(l,t)}let i=[t];for(let l=0,a=t;l<e.children.length;l++)i.push(a+=e.children[l].length);let s=this.scan(i,l=>{let a=e.children[l];return a.flags&48?null:(a.dom.nodeType==1?a.dom:Yi(a.dom,0,a.length)).getClientRects()}),r=e.children[s.i],o=i[s.i];return r.isText()?this.scanText(r,o):r.isComposite()?this.scanTile(r,o):s.after?new He(i[s.i+1],-1):new He(o,1)}},si="\uFFFF",so=class{constructor(e,t){this.points=e,this.view=t,this.text="",this.lineSeparator=t.state.facet(W.lineSeparator)}append(e){this.text+=e}lineBreak(){this.text+=si}readRange(e,t){if(!e)return this;let i=e.parentNode;for(let s=e;;){this.findPointBefore(i,s);let r=this.text.length;this.readNode(s);let o=J.get(s),l=s.nextSibling;if(l==t){o?.breakAfter&&!l&&i!=this.view.contentDOM&&this.lineBreak();break}let a=J.get(l);(o&&a?o.breakAfter:(o?o.breakAfter:Zn(s))||Zn(l)&&(s.nodeName!="BR"||o?.isWidget())&&this.text.length>r)&&!Jd(l,t)&&this.lineBreak(),s=l}return this.findPointBefore(i,t),this}readTextNode(e){let t=e.nodeValue;for(let i of this.points)i.node==e&&(i.pos=this.text.length+Math.min(i.offset,t.length));for(let i=0,s=this.lineSeparator?null:/\r\n?|\n/g;;){let r=-1,o=1,l;if(this.lineSeparator?(r=t.indexOf(this.lineSeparator,i),o=this.lineSeparator.length):(l=s.exec(t))&&(r=l.index,o=l[0].length),this.append(t.slice(i,r<0?t.length:r)),r<0)break;if(this.lineBreak(),o>1)for(let a of this.points)a.node==e&&a.pos>this.text.length&&(a.pos-=o-1);i=r+o}}readNode(e){let t=J.get(e),i=t&&t.overrideDOMText;if(i!=null){this.findPointInside(e,i.length);for(let s=i.iter();!s.next().done;)s.lineBreak?this.lineBreak():this.append(s.value)}else e.nodeType==3?this.readTextNode(e):e.nodeName=="BR"?e.nextSibling&&this.lineBreak():e.nodeType==1&&this.readRange(e.firstChild,null)}findPointBefore(e,t){for(let i of this.points)i.node==e&&e.childNodes[i.offset]==t&&(i.pos=this.text.length)}findPointInside(e,t){for(let i of this.points)(e.nodeType==3?i.node==e:e.contains(i.node))&&(i.pos=this.text.length+(Xd(e,i.node,i.offset)?t:0))}};function Xd(n,e,t){for(;;){if(!e||t<ct(e))return!1;if(e==n)return!0;t=mt(e)+1,e=e.parentNode}}function Jd(n,e){let t;for(;!(n==e||!n);n=n.nextSibling){let i=J.get(n);if(!i?.isWidget())return!1;i&&(t||(t=[])).push(i)}if(t)for(let i of t){let s=i.overrideDOMText;if(s?.length)return!1}return!0}var ss=class{constructor(e,t){this.node=e,this.offset=t,this.pos=-1}},ro=class{constructor(e,t,i,s){this.typeOver=s,this.bounds=null,this.text="",this.domChanged=t>-1;let{impreciseHead:r,impreciseAnchor:o}=e.docView,l=e.state.selection;if(e.state.readOnly&&t>-1)this.newSel=null;else if(t>-1&&(this.bounds=Uh(e.docView.tile,t,i,0))){let a=r||o?[]:Zd(e),h=new so(a,e);h.readRange(this.bounds.startDOM,this.bounds.endDOM),this.text=h.text,this.newSel=ep(a,this.bounds.from)}else{let a=e.observer.selectionRange,h=r&&r.node==a.focusNode&&r.offset==a.focusOffset||!zr(e.contentDOM,a.focusNode)?l.main.head:e.docView.posFromDOM(a.focusNode,a.focusOffset),c=o&&o.node==a.anchorNode&&o.offset==a.anchorOffset||!zr(e.contentDOM,a.anchorNode)?l.main.anchor:e.docView.posFromDOM(a.anchorNode,a.anchorOffset),f=e.viewport;if((D.ios||D.chrome)&&h!=c&&Math.min(h,c)<=l.main.from&&Math.max(h,c)>=l.main.to&&(f.from>0||f.to<e.state.doc.length)){let u=Math.min(h,c),d=Math.max(h,c),p=f.from-u,m=f.to-d;(p==0||p==1||u==0)&&(m==0||m==-1||d==e.state.doc.length)&&(h=0,c=e.state.doc.length)}if(e.inputState.composing>-1&&l.ranges.length>1)this.newSel=l.replaceRange(y.range(c,h));else if(e.lineWrapping&&c==h&&!(l.main.empty&&l.main.head==h)&&e.inputState.lastTouchTime>Date.now()-100){let u=e.coordsAtPos(h,-1),d=0;u&&(d=e.inputState.lastTouchY<=u.bottom?-1:1),this.newSel=y.create([y.cursor(h,d)])}else this.newSel=y.single(c,h)}}};function Uh(n,e,t,i){if(n.isComposite()){let s=-1,r=-1,o=-1,l=-1;for(let a=0,h=i,c=i;a<n.children.length;a++){let f=n.children[a],u=h+f.length;if(h<e&&u>t)return Uh(f,e,t,h);if(u>=e&&s==-1&&(s=a,r=h),h>t&&f.dom.parentNode==n.dom){o=a,l=c;break}c=u,h=u+f.breakAfter}return{from:r,to:l<0?i+n.length:l,startDOM:(s?n.children[s-1].dom.nextSibling:null)||n.dom.firstChild,endDOM:o<n.children.length&&o>=0?n.children[o].dom:null}}else return n.isText()?{from:i,to:i+n.length,startDOM:n.dom,endDOM:n.dom.nextSibling}:null}function _h(n,e){let t,{newSel:i}=e,{state:s}=n,r=s.selection.main,o=n.inputState.lastKeyTime>Date.now()-100?n.inputState.lastKeyCode:-1;if(e.bounds){let{from:l,to:a}=e.bounds,h=r.from,c=null;(o===8||D.android&&e.text.length<a-l)&&(h=r.to,c="end");let f=s.doc.sliceString(l,a,si),u,d;!r.empty&&r.from>=l&&r.to<=a&&(e.typeOver||f!=e.text)&&f.slice(0,r.from-l)==e.text.slice(0,r.from-l)&&f.slice(r.to-l)==e.text.slice(u=e.text.length-(f.length-(r.to-l)))?t={from:r.from,to:r.to,insert:N.of(e.text.slice(r.from-l,u).split(si))}:(d=Gh(f,e.text,h-l,c))&&(D.chrome&&o==13&&d.toB==d.from+2&&e.text.slice(d.from,d.toB)==si+si&&d.toB--,t={from:l+d.from,to:l+d.toA,insert:N.of(e.text.slice(d.from,d.toB).split(si))})}else i&&(!n.hasFocus&&s.facet(at)||rs(i,r))&&(i=null);if(!t&&!i)return!1;if((D.mac||D.android)&&t&&t.from==t.to&&t.from==r.head-1&&/^\. ?$/.test(t.insert.toString())&&n.contentDOM.getAttribute("autocorrect")=="off"?(i&&t.insert.length==2&&(i=y.single(i.main.anchor-1,i.main.head-1)),t={from:t.from,to:t.to,insert:N.of([t.insert.toString().replace("."," ")])}):s.doc.lineAt(r.from).to<r.to&&n.docView.lineHasWidget(r.to)&&n.inputState.insertingTextAt>Date.now()-50?t={from:r.from,to:r.to,insert:s.toText(n.inputState.insertingText)}:D.chrome&&t&&t.from==t.to&&t.from==r.head&&t.insert.toString()==`
 `&&n.lineWrapping&&(i&&(i=y.single(i.main.anchor-1,i.main.head-1)),t={from:r.from,to:r.to,insert:N.of([" "])}),t)return zo(n,t,i,o);if(i&&!rs(i,r)){let l=!1,a="select";return n.inputState.lastSelectionTime>Date.now()-50&&(n.inputState.lastSelectionOrigin=="select"&&(l=!0),a=n.inputState.lastSelectionOrigin,a=="select.pointer"&&(i=jh(s.facet(Xi).map(h=>h(n)),i))),n.dispatch({selection:i,scrollIntoView:l,userEvent:a}),!0}else return!1}function zo(n,e,t,i=-1){if(D.ios&&n.inputState.flushIOSKey(e))return!0;let s=n.state.selection.main;if(D.android&&(e.to==s.to&&(e.from==s.from||e.from==s.from-1&&n.state.sliceDoc(e.from,s.from)==" ")&&e.insert.length==1&&e.insert.lines==2&&ci(n.contentDOM,"Enter",13)||(e.from==s.from-1&&e.to==s.to&&e.insert.length==0||i==8&&e.insert.length<e.to-e.from&&e.to>s.head)&&ci(n.contentDOM,"Backspace",8)||e.from==s.from&&e.to==s.to+1&&e.insert.length==0&&ci(n.contentDOM,"Delete",46)))return!0;let r=e.insert.toString();n.inputState.composing>=0&&n.inputState.composing++;let o,l=()=>o||(o=Qd(n,e,t));return n.state.facet(Rh).some(a=>a(n,e.from,e.to,r,l))||n.dispatch(l()),!0}function Qd(n,e,t){let i,s=n.state,r=s.selection.main,o=-1;if(e.from==e.to&&e.from<r.from||e.from>r.to){let a=e.from<r.from?-1:1,h=a<0?r.from:r.to,c=qi(s.facet(Xi).map(f=>f(n)),h,a);e.from==c&&(o=c)}if(o>-1)i={changes:e,selection:y.cursor(e.from+e.insert.length,-1)};else if(e.from>=r.from&&e.to<=r.to&&e.to-e.from>=(r.to-r.from)/3&&(!t||t.main.empty&&t.main.from==e.from+e.insert.length)&&n.inputState.composing<0){let a=r.from<e.from?s.sliceDoc(r.from,e.from):"",h=r.to>e.to?s.sliceDoc(e.to,r.to):"";i=s.replaceSelection(n.state.toText(a+e.insert.sliceString(0,void 0,n.state.lineBreak)+h))}else{let a=s.changes(e),h=t&&t.main.to<=a.newLength?t.main:void 0;if(s.selection.ranges.length>1&&(n.inputState.composing>=0||n.inputState.compositionPendingChange)&&e.to<=r.to+10&&e.to>=r.to-10){let c=n.state.sliceDoc(e.from,e.to),f,u=t&&$h(n,t.main.head);if(u){let p=e.insert.length-(e.to-e.from);f={from:u.from,to:u.to-p}}else f=n.state.doc.lineAt(r.head);let d=r.to-e.to;i=s.changeByRange(p=>{if(p.from==r.from&&p.to==r.to)return{changes:a,range:h||p.map(a)};let m=p.to-d,g=m-c.length;if(n.state.sliceDoc(g,m)!=c||m>=f.from&&g<=f.to)return{range:p};let b=s.changes({from:g,to:m,insert:e.insert}),w=p.to-r.to;return{changes:b,range:h?y.range(Math.max(0,h.anchor+w),Math.max(0,h.head+w)):p.map(b)}})}else i={changes:a,selection:h&&s.selection.replaceRange(h)}}let l="input.type";return(n.composing||n.inputState.compositionPendingChange&&n.inputState.compositionEndedAt>Date.now()-50)&&(n.inputState.compositionPendingChange=!1,l+=".compose",n.inputState.compositionFirstChange&&(l+=".start",n.inputState.compositionFirstChange=!1)),s.update(i,{userEvent:l,scrollIntoView:!0})}function Gh(n,e,t,i){let s=Math.min(n.length,e.length),r=0;for(;r<s&&n.charCodeAt(r)==e.charCodeAt(r);)r++;if(r==s&&n.length==e.length)return null;let o=n.length,l=e.length;for(;o>0&&l>0&&n.charCodeAt(o-1)==e.charCodeAt(l-1);)o--,l--;if(i=="end"){let a=Math.max(0,r-Math.min(o,l));t-=o+a-r}if(o<r&&n.length<e.length){let a=t<=r&&t>=o?r-t:0;r-=a,l=r+(l-o),o=r}else if(l<r){let a=t<=r&&t>=l?r-t:0;r-=a,o=r+(o-l),l=r}return{from:r,toA:o,toB:l}}function Zd(n){let e=[];if(n.root.activeElement!=n.contentDOM)return e;let{anchorNode:t,anchorOffset:i,focusNode:s,focusOffset:r}=n.observer.selectionRange;return t&&(e.push(new ss(t,i)),(s!=t||r!=i)&&e.push(new ss(s,r))),e}function ep(n,e){if(n.length==0)return null;let t=n[0].pos,i=n.length==2?n[1].pos:t;return t>-1&&i>-1?y.single(t+e,i+e):null}function rs(n,e){return e.head==n.main.head&&e.anchor==n.main.anchor}var oo=class{setSelectionOrigin(e){this.lastSelectionOrigin=e,this.lastSelectionTime=Date.now()}constructor(e){this.view=e,this.lastKeyCode=0,this.lastKeyTime=0,this.touchActive=!1,this.lastTouchTime=0,this.lastTouchX=0,this.lastTouchY=0,this.lastFocusTime=0,this.lastScrollTop=0,this.lastScrollLeft=0,this.lastWheelEvent=0,this.pendingIOSKey=void 0,this.lastIOSMomentumScroll=0,this.tabFocusMode=-1,this.lastSelectionOrigin=null,this.lastSelectionTime=0,this.lastContextMenu=0,this.scrollHandlers=[],this.handlers=Object.create(null),this.composing=-1,this.compositionFirstChange=null,this.compositionEndedAt=0,this.compositionPendingKey=!1,this.compositionPendingChange=!1,this.insertingText="",this.insertingTextAt=0,this.mouseSelection=null,this.draggedContent=null,this.handleEvent=this.handleEvent.bind(this),this.notifiedFocused=e.hasFocus,D.safari&&e.contentDOM.addEventListener("input",()=>null),D.gecko&&mp(e.contentDOM.ownerDocument)}handleEvent(e){!ap(this.view,e)||this.ignoreDuringComposition(e)||e.type=="keydown"&&this.keydown(e)||(this.view.updateState!=0?Promise.resolve().then(()=>this.runHandlers(e.type,e)):this.runHandlers(e.type,e))}runHandlers(e,t){let i=this.handlers[e];if(i){for(let s of i.observers)s(this.view,t);for(let s of i.handlers){if(t.defaultPrevented)break;if(s(this.view,t)){t.preventDefault();break}}}}ensureHandlers(e){let t=ip(e),i=this.handlers,s=this.view.contentDOM;for(let r in t)if(r!="scroll"){let o=!t[r].handlers.length,l=i[r];l&&o!=!l.handlers.length&&(s.removeEventListener(r,this.handleEvent),l=null),l||s.addEventListener(r,this.handleEvent,{passive:o})}for(let r in i)r!="scroll"&&!t[r]&&s.removeEventListener(r,this.handleEvent);this.handlers=t}keydown(e){if(this.lastKeyCode=e.keyCode,this.lastKeyTime=Date.now(),e.keyCode==9&&this.tabFocusMode>-1&&(!this.tabFocusMode||Date.now()<=this.tabFocusMode))return!0;if(this.tabFocusMode>0&&e.keyCode!=27&&Xh.indexOf(e.keyCode)<0&&(this.tabFocusMode=-1),D.android&&D.chrome&&!e.synthetic&&(e.keyCode==13||e.keyCode==8))return this.view.observer.delayAndroidKey(e.key,e.keyCode),!0;if(D.ios&&!e.synthetic&&!e.altKey&&!e.metaKey&&(Yh.some(t=>t.keyCode==e.keyCode)&&!e.ctrlKey||np.indexOf(e.key)>-1&&e.ctrlKey)){let t={ctrlKey:e.ctrlKey,altKey:e.altKey,metaKey:e.metaKey,shiftKey:e.shiftKey};return t.shiftKey&&D.ios&&!/^(off|none)$/.test(this.view.contentDOM.autocapitalize)&&tp(this.view.win)&&(t.shiftKey=!1),this.pendingIOSKey={key:e.key,keyCode:e.keyCode,mods:t},setTimeout(()=>this.flushIOSKey(),50),!0}return e.keyCode!=229&&this.view.observer.forceFlush(),!1}flushIOSKey(e){let t=this.pendingIOSKey;return!t||this.view.observer.pendingRecords().length||t.key=="Enter"&&e&&e.from<e.to&&/^\S+$/.test(e.insert.toString())?!1:(this.pendingIOSKey=void 0,ci(this.view.contentDOM,t.key,t.keyCode,t.mods))}ignoreDuringComposition(e){return!/^key/.test(e.type)||e.synthetic?!1:this.composing>0?!0:D.safari&&!D.ios&&this.compositionPendingKey&&Date.now()-this.compositionEndedAt<100?(this.compositionPendingKey=!1,!0):!1}startMouseSelection(e){this.mouseSelection&&this.mouseSelection.destroy(),this.mouseSelection=e}update(e){this.view.observer.update(e),this.mouseSelection&&this.mouseSelection.update(e),this.draggedContent&&e.docChanged&&(this.draggedContent=this.draggedContent.map(e.changes)),e.transactions.length&&(this.lastKeyCode=this.lastSelectionTime=0)}destroy(){this.mouseSelection&&this.mouseSelection.destroy()}};function tp(n){return n.visualViewport?n.visualViewport.height*n.visualViewport.scale/n.document.documentElement.clientHeight<.85:!1}function Va(n,e){return(t,i)=>{try{return e.call(n,i,t)}catch(s){he(t.state,s)}}}function ip(n){let e=Object.create(null);function t(i){return e[i]||(e[i]={observers:[],handlers:[]})}for(let i of n){let s=i.spec,r=s&&s.plugin.domEventHandlers,o=s&&s.plugin.domEventObservers;if(r)for(let l in r){let a=r[l];a&&t(l).handlers.push(Va(i.value,a))}if(o)for(let l in o){let a=o[l];a&&t(l).observers.push(Va(i.value,a))}}for(let i in $e)t(i).handlers.push($e[i]);for(let i in ye)t(i).observers.push(ye[i]);return e}var Yh=[{key:"Backspace",keyCode:8,inputType:"deleteContentBackward"},{key:"Enter",keyCode:13,inputType:"insertParagraph"},{key:"Enter",keyCode:13,inputType:"insertLineBreak"},{key:"Delete",keyCode:46,inputType:"deleteContentForward"}],np="dthko",Xh=[16,17,18,20,91,92,224,225],Fn=6;function Hn(n){return Math.max(0,n)*.7+8}function sp(n,e){return Math.max(Math.abs(n.clientX-e.clientX),Math.abs(n.clientY-e.clientY))}var lo=class{constructor(e,t,i,s){this.view=e,this.startEvent=t,this.style=i,this.mustSelect=s,this.scrollSpeed={x:0,y:0},this.scrolling=-1,this.lastEvent=t,this.scrollParents=bh(e.contentDOM),this.atoms=e.state.facet(Xi).map(o=>o(e));let r=e.contentDOM.ownerDocument;r.addEventListener("mousemove",this.move=this.move.bind(this)),r.addEventListener("mouseup",this.up=this.up.bind(this)),this.extend=t.shiftKey,this.multiple=e.state.facet(W.allowMultipleSelections)&&rp(e,t),this.dragging=lp(e,t)&&Zh(t)==1?null:!1}start(e){this.dragging===!1&&this.select(e)}move(e){if(e.buttons==0)return this.destroy();if(this.dragging||this.dragging==null&&sp(this.startEvent,e)<10)return;this.select(this.lastEvent=e);let t=0,i=0,s=0,r=0,o=this.view.win.innerWidth,l=this.view.win.innerHeight;this.scrollParents.x&&({left:s,right:o}=this.scrollParents.x.getBoundingClientRect()),this.scrollParents.y&&({top:r,bottom:l}=this.scrollParents.y.getBoundingClientRect());let a=Vo(this.view);e.clientX-a.left<=s+Fn?t=-Hn(s-e.clientX):e.clientX+a.right>=o-Fn&&(t=Hn(e.clientX-o)),e.clientY-a.top<=r+Fn?i=-Hn(r-e.clientY):e.clientY+a.bottom>=l-Fn&&(i=Hn(e.clientY-l)),this.setScrollSpeed(t,i)}up(e){this.dragging==null&&this.select(this.lastEvent),this.dragging||e.preventDefault(),this.destroy()}destroy(){this.setScrollSpeed(0,0);let e=this.view.contentDOM.ownerDocument;e.removeEventListener("mousemove",this.move),e.removeEventListener("mouseup",this.up),this.view.inputState.mouseSelection=this.view.inputState.draggedContent=null}setScrollSpeed(e,t){this.scrollSpeed={x:e,y:t},e||t?this.scrolling<0&&(this.scrolling=setInterval(()=>this.scroll(),50)):this.scrolling>-1&&(clearInterval(this.scrolling),this.scrolling=-1)}scroll(){let{x:e,y:t}=this.scrollSpeed;e&&this.scrollParents.x&&(this.scrollParents.x.scrollLeft+=e,e=0),t&&this.scrollParents.y&&(this.scrollParents.y.scrollTop+=t,t=0),(e||t)&&this.view.win.scrollBy(e,t),this.dragging===!1&&this.select(this.lastEvent)}select(e){let{view:t}=this,i=jh(this.atoms,this.style.get(e,this.extend,this.multiple));(this.mustSelect||!i.eq(t.state.selection,this.dragging===!1))&&this.view.dispatch({selection:i,userEvent:"select.pointer"}),this.mustSelect=!1}update(e){e.transactions.some(t=>t.isUserEvent("input.type"))?this.destroy():this.style.update(e)&&setTimeout(()=>this.select(this.lastEvent),20)}};function rp(n,e){let t=n.state.facet(Oh);return t.length?t[0](e):D.mac?e.metaKey:e.ctrlKey}function op(n,e){let t=n.state.facet(Bh);return t.length?t[0](e):D.mac?!e.altKey:!e.ctrlKey}function lp(n,e){let{main:t}=n.state.selection;if(t.empty)return!1;let i=Gi(n.root);if(!i||i.rangeCount==0)return!0;let s=i.getRangeAt(0).getClientRects();for(let r=0;r<s.length;r++){let o=s[r];if(o.left<=e.clientX&&o.right>=e.clientX&&o.top<=e.clientY&&o.bottom>=e.clientY)return!0}return!1}function ap(n,e){if(!e.bubbles)return!0;if(e.defaultPrevented)return!1;for(let t=e.target,i;t!=n.contentDOM;t=t.parentNode)if(!t||t.nodeType==11||(i=J.get(t))&&i.isWidget()&&!i.isHidden&&i.widget.ignoreEvent(e))return!1;return!0}var $e=Object.create(null),ye=Object.create(null),Jh=D.ie&&D.ie_version<15||D.ios&&D.webkit_version<604;function hp(n){let e=n.dom.parentNode;if(!e)return;let t=e.appendChild(document.createElement("textarea"));t.style.cssText="position: fixed; left: -10000px; top: 10px",t.focus(),setTimeout(()=>{n.focus(),t.remove(),Qh(n,t.value)},50)}function bs(n,e,t){for(let i of n.facet(e))t=i(t,n);return t}function Qh(n,e){e=bs(n.state,No,e);let{state:t}=n,i,s=1,r=t.toText(e),o=r.lines==t.selection.ranges.length;if(ao!=null&&t.selection.ranges.every(a=>a.empty)&&ao==r.toString()){let a=-1;i=t.changeByRange(h=>{let c=t.doc.lineAt(h.from);if(c.from==a)return{range:h};a=c.from;let f=t.toText((o?r.line(s++).text:e)+t.lineBreak);return{changes:{from:c.from,insert:f},range:y.cursor(h.from+f.length)}})}else o?i=t.changeByRange(a=>{let h=r.line(s++);return{changes:{from:a.from,to:a.to,insert:h.text},range:y.cursor(a.from+h.length)}}):i=t.replaceSelection(r);n.dispatch(i,{userEvent:"input.paste",scrollIntoView:!0})}ye.scroll=n=>{let e=n.inputState;e.lastScrollTop=n.scrollDOM.scrollTop,e.lastScrollLeft=n.scrollDOM.scrollLeft,D.ios&&!e.touchActive&&(e.lastIOSMomentumScroll=Date.now())};ye.wheel=ye.mousewheel=n=>{n.inputState.lastWheelEvent=Date.now()};$e.keydown=(n,e)=>(n.inputState.setSelectionOrigin("select"),e.keyCode==27&&n.inputState.tabFocusMode!=0&&(n.inputState.tabFocusMode=Date.now()+2e3),!1);ye.touchstart=(n,e)=>{let t=n.inputState,i=e.targetTouches[0];t.touchActive=!0,t.lastTouchTime=Date.now(),i&&(t.lastTouchX=i.clientX,t.lastTouchY=i.clientY),t.setSelectionOrigin("select.pointer")};ye.touchmove=n=>{n.inputState.setSelectionOrigin("select.pointer")};ye.touchend=(n,e)=>{n.inputState.touchActive=!1};$e.mousedown=(n,e)=>{if(n.observer.flush(),n.inputState.lastTouchTime>Date.now()-2e3)return!1;let t=null;for(let i of n.state.facet(Lh))if(t=i(n,e),t)break;if(!t&&e.button==0&&(t=fp(n,e)),t){let i=!n.hasFocus;n.inputState.startMouseSelection(new lo(n,e,t,i)),i&&n.observer.ignore(()=>{wh(n.contentDOM);let r=n.root.activeElement;r&&!r.contains(n.contentDOM)&&r.blur()});let s=n.inputState.mouseSelection;if(s)return s.start(e),s.dragging===!1}else n.inputState.setSelectionOrigin("select.pointer");return!1};function za(n,e,t,i){if(i==1)return y.cursor(e,t);if(i==2)return jd(n.state,e,t);{let s=n.docView.lineAt(e,t),r=n.state.doc.lineAt(s?s.posAtEnd:e),o=s?s.posAtStart:r.from,l=s?s.posAtEnd:r.to;return l<n.state.doc.length&&l==r.to&&l++,y.undirectionalRange(o,l)}}var cp=D.ie&&D.ie_version<=11,qa=null,Ka=0,$a=0;function Zh(n){if(!cp)return n.detail;let e=qa,t=$a;return qa=n,$a=Date.now(),Ka=!e||t>Date.now()-400&&Math.abs(e.clientX-n.clientX)<2&&Math.abs(e.clientY-n.clientY)<2?(Ka+1)%3:1}function fp(n,e){let t=n.posAndSideAtCoords({x:e.clientX,y:e.clientY},!1),i=Zh(e),s=n.state.selection;return{update(r){r.docChanged&&(t.pos=r.changes.mapPos(t.pos),s=s.map(r.changes))},get(r,o,l){let a=n.posAndSideAtCoords({x:r.clientX,y:r.clientY},!1),h,c=za(n,a.pos,a.assoc,i);if(t.pos!=a.pos&&!o){let f=za(n,t.pos,t.assoc,i),u=Math.min(f.from,c.from),d=Math.max(f.to,c.to);c=u<c.from?y.range(u,d,c.assoc):y.range(d,u,c.assoc)}return o?s.replaceRange(s.main.extend(c.from,c.to,c.assoc)):l&&i==1&&s.ranges.length>1&&(h=up(s,a.pos))?h:l?s.addRange(c):y.create([c])}}}function up(n,e){for(let t=0;t<n.ranges.length;t++){let{from:i,to:s}=n.ranges[t];if(i<=e&&s>=e)return y.create(n.ranges.slice(0,t).concat(n.ranges.slice(t+1)),n.mainIndex==t?0:n.mainIndex-(n.mainIndex>t?1:0))}return null}$e.dragstart=(n,e)=>{let{selection:{main:t}}=n.state;if(e.target.draggable){let s=n.docView.tile.nearest(e.target);if(s&&s.isWidget()){let r=s.posAtStart,o=r+s.length;(r>=t.to||o<=t.from)&&(t=y.undirectionalRange(r,o))}}let{inputState:i}=n;return i.mouseSelection&&(i.mouseSelection.dragging=!0),i.draggedContent=t,e.dataTransfer&&(e.dataTransfer.setData("Text",bs(n.state,Fo,n.state.sliceDoc(t.from,t.to))),e.dataTransfer.effectAllowed="copyMove"),!1};$e.dragend=n=>(n.inputState.draggedContent=null,!1);function ja(n,e,t,i){if(t=bs(n.state,No,t),!t)return;let s=n.posAtCoords({x:e.clientX,y:e.clientY},!1),{draggedContent:r}=n.inputState,o=i&&r&&op(n,e)?{from:r.from,to:r.to}:null,l={from:s,insert:t},a=n.state.changes(o?[o,l]:l);n.focus(),n.dispatch({changes:a,selection:{anchor:a.mapPos(s,-1),head:a.mapPos(s,1)},userEvent:o?"move.drop":"input.drop"}),n.inputState.draggedContent=null}$e.drop=(n,e)=>{if(!e.dataTransfer)return!1;if(n.state.readOnly)return!0;let t=e.dataTransfer.files;if(t&&t.length){let i=Array(t.length),s=0,r=()=>{++s==t.length&&ja(n,e,i.filter(o=>o!=null).join(n.state.lineBreak),!1)};for(let o=0;o<t.length;o++){let l=new FileReader;l.onerror=r,l.onload=()=>{/[\x00-\x08\x0e-\x1f]{2}/.test(l.result)||(i[o]=l.result),r()},l.readAsText(t[o])}return!0}else{let i=e.dataTransfer.getData("Text");if(i)return ja(n,e,i,!0),!0}return!1};$e.paste=(n,e)=>{if(n.state.readOnly)return!0;n.observer.flush();let t=Jh?null:e.clipboardData;return t?(Qh(n,t.getData("text/plain")||t.getData("text/uri-list")),!0):(hp(n),!1)};function dp(n,e){let t=n.dom.parentNode;if(!t)return;let i=t.appendChild(document.createElement("textarea"));i.style.cssText="position: fixed; left: -10000px; top: 10px",i.value=e,i.focus(),i.selectionEnd=e.length,i.selectionStart=0,setTimeout(()=>{i.remove(),n.focus()},50)}function pp(n){let e=[],t=[],i=!1;for(let s of n.selection.ranges)s.empty||(e.push(n.sliceDoc(s.from,s.to)),t.push(s));if(!e.length){let s=-1;for(let{from:r}of n.selection.ranges){let o=n.doc.lineAt(r);o.number>s&&(e.push(o.text),t.push({from:o.from,to:Math.min(n.doc.length,o.to+1)})),s=o.number}i=!0}return{text:bs(n,Fo,e.join(n.lineBreak)),ranges:t,linewise:i}}var ao=null;$e.copy=$e.cut=(n,e)=>{if(!Fi(n.contentDOM,n.observer.selectionRange))return!1;let{text:t,ranges:i,linewise:s}=pp(n.state);if(!t&&!s)return!1;ao=s?t:null,e.type=="cut"&&!n.state.readOnly&&n.dispatch({changes:i,scrollIntoView:!0,userEvent:"delete.cut"});let r=Jh?null:e.clipboardData;return r?(r.clearData(),r.setData("text/plain",t),!0):(dp(n,t),!1)};var ec=we.define();function tc(n,e){let t=[];for(let i of n.facet(Ph)){let s=i(n,e);s&&t.push(s)}return t.length?n.update({effects:t,annotations:ec.of(!0)}):null}function ic(n){setTimeout(()=>{let e=n.hasFocus;if(e!=n.inputState.notifiedFocused){let t=tc(n.state,e);t?n.dispatch(t):n.update([])}},10)}ye.focus=n=>{n.inputState.lastFocusTime=Date.now(),!n.scrollDOM.scrollTop&&(n.inputState.lastScrollTop||n.inputState.lastScrollLeft)&&(n.scrollDOM.scrollTop=n.inputState.lastScrollTop,n.scrollDOM.scrollLeft=n.inputState.lastScrollLeft),ic(n)};ye.blur=n=>{n.observer.clearSelectionRange(),ic(n)};ye.compositionstart=ye.compositionupdate=n=>{n.observer.editContext||(n.inputState.compositionFirstChange==null&&(n.inputState.compositionFirstChange=!0),n.inputState.composing<0&&(n.inputState.composing=0))};ye.compositionend=n=>{n.observer.editContext||(n.inputState.composing=-1,n.inputState.compositionEndedAt=Date.now(),n.inputState.compositionPendingKey=!0,n.inputState.compositionPendingChange=n.observer.pendingRecords().length>0,n.inputState.compositionFirstChange=null,D.chrome&&D.android?n.observer.flushSoon():n.inputState.compositionPendingChange?Promise.resolve().then(()=>n.observer.flush()):setTimeout(()=>{n.inputState.composing<0&&n.docView.hasComposition&&n.update([])},50))};ye.contextmenu=n=>{n.inputState.lastContextMenu=Date.now()};$e.beforeinput=(n,e)=>{var t,i;if((e.inputType=="insertText"||e.inputType=="insertCompositionText")&&(n.inputState.insertingText=e.data,n.inputState.insertingTextAt=Date.now()),e.inputType=="insertReplacementText"&&n.observer.editContext){let r=(t=e.dataTransfer)===null||t===void 0?void 0:t.getData("text/plain"),o=e.getTargetRanges();if(r&&o.length){let l=o[0],a=n.posAtDOM(l.startContainer,l.startOffset),h=n.posAtDOM(l.endContainer,l.endOffset);return zo(n,{from:a,to:h,insert:n.state.toText(r)},null),!0}}let s;if(D.chrome&&D.android&&(s=Yh.find(r=>r.inputType==e.inputType))&&(n.observer.delayAndroidKey(s.key,s.keyCode),s.key=="Backspace"||s.key=="Delete")){let r=((i=window.visualViewport)===null||i===void 0?void 0:i.height)||0;setTimeout(()=>{var o;(((o=window.visualViewport)===null||o===void 0?void 0:o.height)||0)>r+10&&n.hasFocus&&(n.contentDOM.blur(),n.focus())},100)}return D.ios&&e.inputType=="deleteContentForward"&&n.observer.flushSoon(),D.safari&&e.inputType=="insertText"&&n.inputState.composing>=0&&setTimeout(()=>ye.compositionend(n,e),20),!1};var Ua=new Set;function mp(n){Ua.has(n)||(Ua.add(n),n.addEventListener("copy",()=>{}),n.addEventListener("cut",()=>{}))}var _a=["pre-wrap","normal","pre-line","break-spaces"],mi=!1;function Ga(){mi=!1}var ho=class{constructor(e){this.lineWrapping=e,this.doc=N.empty,this.heightSamples={},this.lineHeight=14,this.charWidth=7,this.textHeight=14,this.lineLength=30}heightForGap(e,t){let i=this.doc.lineAt(t).number-this.doc.lineAt(e).number+1;return this.lineWrapping&&(i+=Math.max(0,Math.ceil((t-e-i*this.lineLength*.5)/this.lineLength))),this.lineHeight*i}heightForLine(e){return this.lineWrapping?(1+Math.max(0,Math.ceil((e-this.lineLength)/Math.max(1,this.lineLength-5))))*this.lineHeight:this.lineHeight}setDoc(e){return this.doc=e,this}mustRefreshForWrapping(e){return _a.indexOf(e)>-1!=this.lineWrapping}mustRefreshForHeights(e){let t=!1;for(let i=0;i<e.length;i++){let s=e[i];s<0?i++:this.heightSamples[Math.floor(s*10)]||(t=!0,this.heightSamples[Math.floor(s*10)]=!0)}return t}refresh(e,t,i,s,r,o){let l=_a.indexOf(e)>-1,a=Math.abs(t-this.lineHeight)>.3||this.lineWrapping!=l;if(this.lineWrapping=l,this.lineHeight=t,this.charWidth=i,this.textHeight=s,this.lineLength=r,a){this.heightSamples={};for(let h=0;h<o.length;h++){let c=o[h];c<0?h++:this.heightSamples[Math.floor(c*10)]=!0}}return a}},co=class{constructor(e,t){this.from=e,this.heights=t,this.index=0}get more(){return this.index<this.heights.length}},qe=class n{constructor(e,t,i,s,r){this.from=e,this.length=t,this.top=i,this.height=s,this._content=r}get type(){return typeof this._content=="number"?ce.Text:Array.isArray(this._content)?this._content:this._content.type}get to(){return this.from+this.length}get bottom(){return this.top+this.height}get widget(){return this._content instanceof Ft?this._content.widget:null}get widgetLineBreaks(){return typeof this._content=="number"?this._content:0}join(e){let t=(Array.isArray(this._content)?this._content:[this]).concat(Array.isArray(e._content)?e._content:[e]);return new n(this.from,this.length+e.length,this.top,this.height+e.height,t)}},X=(function(n){return n[n.ByPos=0]="ByPos",n[n.ByHeight=1]="ByHeight",n[n.ByPosNoHeight=2]="ByPosNoHeight",n})(X||(X={})),Un=.001,Te=class n{constructor(e,t,i=2){this.length=e,this.height=t,this.flags=i}get outdated(){return(this.flags&2)>0}set outdated(e){this.flags=(e?2:0)|this.flags&-3}setHeight(e){this.height!=e&&(Math.abs(this.height-e)>Un&&(mi=!0),this.height=e)}replace(e,t,i){return n.of(i)}decomposeLeft(e,t){t.push(this)}decomposeRight(e,t){t.push(this)}applyChanges(e,t,i,s){let r=this,o=i.doc;for(let l=s.length-1;l>=0;l--){let{fromA:a,toA:h,fromB:c,toB:f}=s[l],u=r.lineAt(a,X.ByPosNoHeight,i.setDoc(t),0,0),d=u.to>=h?u:r.lineAt(h,X.ByPosNoHeight,i,0,0);for(f+=d.to-h,h=d.to;l>0&&u.from<=s[l-1].toA;)a=s[l-1].fromA,c=s[l-1].fromB,l--,a<u.from&&(u=r.lineAt(a,X.ByPosNoHeight,i,0,0));c+=u.from-a,a=u.from;let p=uo.build(i.setDoc(o),e,c,f);r=os(r,r.replace(a,h,p))}return r.updateHeight(i,0)}static empty(){return new Fe(0,0,0)}static of(e){if(e.length==1)return e[0];let t=0,i=e.length,s=0,r=0;for(;;)if(t==i)if(s>r*2){let l=e[t-1];l.break?e.splice(--t,1,l.left,null,l.right):e.splice(--t,1,l.left,l.right),i+=1+l.break,s-=l.size}else if(r>s*2){let l=e[i];l.break?e.splice(i,1,l.left,null,l.right):e.splice(i,1,l.left,l.right),i+=2+l.break,r-=l.size}else break;else if(s<r){let l=e[t++];l&&(s+=l.size)}else{let l=e[--i];l&&(r+=l.size)}let o=0;return e[t-1]==null?(o=1,t--):e[t]==null&&(o=1,i++),new fo(n.of(e.slice(0,t)),o,n.of(e.slice(i)))}};function os(n,e){return n==e?n:(n.constructor!=e.constructor&&(mi=!0),e)}Te.prototype.size=1;var gp=O.replace({}),ls=class extends Te{constructor(e,t,i){super(e,t),this.deco=i,this.spaceAbove=0}mainBlock(e,t){return new qe(t,this.length,e+this.spaceAbove,this.height-this.spaceAbove,this.deco||0)}blockAt(e,t,i,s){return this.spaceAbove&&e<i+this.spaceAbove?new qe(s,0,i,this.spaceAbove,gp):this.mainBlock(i,s)}lineAt(e,t,i,s,r){let o=this.mainBlock(s,r);return this.spaceAbove?this.blockAt(0,i,s,r).join(o):o}forEachLine(e,t,i,s,r,o){e<=r+this.length&&t>=r&&o(this.lineAt(0,X.ByPos,i,s,r))}setMeasuredHeight(e){let t=e.heights[e.index++];t<0?(this.spaceAbove=-t,t=e.heights[e.index++]):this.spaceAbove=0,this.setHeight(t)}updateHeight(e,t=0,i=!1,s){return s&&s.from<=t&&s.more&&this.setMeasuredHeight(s),this.outdated=!1,this}toString(){return`block(${this.length})`}},Fe=class n extends ls{constructor(e,t,i){super(e,t,null),this.collapsed=0,this.widgetHeight=0,this.breaks=0,this.spaceAbove=i}mainBlock(e,t){return new qe(t,this.length,e+this.spaceAbove,this.height-this.spaceAbove,this.breaks)}replace(e,t,i){let s=i[0];return i.length==1&&(s instanceof n||s instanceof pt&&s.flags&4)&&Math.abs(this.length-s.length)<10?(s instanceof pt?s=new n(s.length,this.height,this.spaceAbove):s.height=this.height,this.outdated||(s.outdated=!1),s):Te.of(i)}updateHeight(e,t=0,i=!1,s){return s&&s.from<=t&&s.more?this.setMeasuredHeight(s):(i||this.outdated)&&(this.spaceAbove=0,this.setHeight(Math.max(this.widgetHeight,e.heightForLine(this.length-this.collapsed))+this.breaks*e.lineHeight)),this.outdated=!1,this}toString(){return`line(${this.length}${this.collapsed?-this.collapsed:""}${this.widgetHeight?":"+this.widgetHeight:""})`}},pt=class n extends Te{constructor(e){super(e,0)}heightMetrics(e,t){let i=e.doc.lineAt(t).number,s=e.doc.lineAt(t+this.length).number,r=s-i+1,o,l=0;if(e.lineWrapping){let a=Math.min(this.height,e.lineHeight*r);o=a/r,this.length>r+1&&(l=(this.height-a)/(this.length-r-1))}else o=this.height/r;return{firstLine:i,lastLine:s,perLine:o,perChar:l}}blockAt(e,t,i,s){let{firstLine:r,lastLine:o,perLine:l,perChar:a}=this.heightMetrics(t,s);if(t.lineWrapping){let h=s+(e<t.lineHeight?0:Math.round(Math.max(0,Math.min(1,(e-i)/this.height))*this.length)),c=t.doc.lineAt(h),f=l+c.length*a,u=Math.max(i,e-f/2);return new qe(c.from,c.length,u,f,0)}else{let h=Math.max(0,Math.min(o-r,Math.floor((e-i)/l))),{from:c,length:f}=t.doc.line(r+h);return new qe(c,f,i+l*h,l,0)}}lineAt(e,t,i,s,r){if(t==X.ByHeight)return this.blockAt(e,i,s,r);if(t==X.ByPosNoHeight){let{from:d,to:p}=i.doc.lineAt(e);return new qe(d,p-d,0,0,0)}let{firstLine:o,perLine:l,perChar:a}=this.heightMetrics(i,r),h=i.doc.lineAt(e),c=l+h.length*a,f=h.number-o,u=s+l*f+a*(h.from-r-f);return new qe(h.from,h.length,Math.max(s,Math.min(u,s+this.height-c)),c,0)}forEachLine(e,t,i,s,r,o){e=Math.max(e,r),t=Math.min(t,r+this.length);let{firstLine:l,perLine:a,perChar:h}=this.heightMetrics(i,r);for(let c=e,f=s;c<=t;){let u=i.doc.lineAt(c);if(c==e){let p=u.number-l;f+=a*p+h*(e-r-p)}let d=a+h*u.length;o(new qe(u.from,u.length,f,d,0)),f+=d,c=u.to+1}}replace(e,t,i){let s=this.length-t;if(s>0){let r=i[i.length-1];r instanceof n?i[i.length-1]=new n(r.length+s):i.push(null,new n(s-1))}if(e>0){let r=i[0];r instanceof n?i[0]=new n(e+r.length):i.unshift(new n(e-1),null)}return Te.of(i)}decomposeLeft(e,t){t.push(new n(e-1),null)}decomposeRight(e,t){t.push(null,new n(this.length-e-1))}updateHeight(e,t=0,i=!1,s){let r=t+this.length;if(s&&s.from<=t+this.length&&s.more){let o=[],l=Math.max(t,s.from),a=-1;for(s.from>t&&o.push(new n(s.from-t-1).updateHeight(e,t));l<=r&&s.more;){let c=e.doc.lineAt(l).length;o.length&&o.push(null);let f=s.heights[s.index++],u=0;f<0&&(u=-f,f=s.heights[s.index++]),a==-1?a=f:Math.abs(f-a)>=Un&&(a=-2);let d=new Fe(c,f,u);d.outdated=!1,o.push(d),l+=c+1}l<=r&&o.push(null,new n(r-l).updateHeight(e,l));let h=Te.of(o);return(a<0||Math.abs(h.height-this.height)>=Un||Math.abs(a-this.heightMetrics(e,t).perLine)>=Un)&&(mi=!0),os(this,h)}else(i||this.outdated)&&(this.setHeight(e.heightForGap(t,t+this.length)),this.outdated=!1);return this}toString(){return`gap(${this.length})`}},fo=class extends Te{constructor(e,t,i){super(e.length+t+i.length,e.height+i.height,t|(e.outdated||i.outdated?2:0)),this.left=e,this.right=i,this.size=e.size+i.size}get break(){return this.flags&1}blockAt(e,t,i,s){let r=i+this.left.height;return e<r?this.left.blockAt(e,t,i,s):this.right.blockAt(e,t,r,s+this.left.length+this.break)}lineAt(e,t,i,s,r){let o=s+this.left.height,l=r+this.left.length+this.break,a=t==X.ByHeight?e<o:e<l,h=a?this.left.lineAt(e,t,i,s,r):this.right.lineAt(e,t,i,o,l);if(this.break||(a?h.to<l:h.from>l))return h;let c=t==X.ByPosNoHeight?X.ByPosNoHeight:X.ByPos;return a?h.join(this.right.lineAt(l,c,i,o,l)):this.left.lineAt(l,c,i,s,r).join(h)}forEachLine(e,t,i,s,r,o){let l=s+this.left.height,a=r+this.left.length+this.break;if(this.break)e<a&&this.left.forEachLine(e,t,i,s,r,o),t>=a&&this.right.forEachLine(e,t,i,l,a,o);else{let h=this.lineAt(a,X.ByPos,i,s,r);e<h.from&&this.left.forEachLine(e,h.from-1,i,s,r,o),h.to>=e&&h.from<=t&&o(h),t>h.to&&this.right.forEachLine(h.to+1,t,i,l,a,o)}}replace(e,t,i){let s=this.left.length+this.break;if(t<s)return this.balanced(this.left.replace(e,t,i),this.right);if(e>this.left.length)return this.balanced(this.left,this.right.replace(e-s,t-s,i));let r=[];e>0&&this.decomposeLeft(e,r);let o=r.length;for(let l of i)r.push(l);if(e>0&&Ya(r,o-1),t<this.length){let l=r.length;this.decomposeRight(t,r),Ya(r,l)}return Te.of(r)}decomposeLeft(e,t){let i=this.left.length;if(e<=i)return this.left.decomposeLeft(e,t);t.push(this.left),this.break&&(i++,e>=i&&t.push(null)),e>i&&this.right.decomposeLeft(e-i,t)}decomposeRight(e,t){let i=this.left.length,s=i+this.break;if(e>=s)return this.right.decomposeRight(e-s,t);e<i&&this.left.decomposeRight(e,t),this.break&&e<s&&t.push(null),t.push(this.right)}balanced(e,t){return e.size>2*t.size||t.size>2*e.size?Te.of(this.break?[e,null,t]:[e,t]):(this.left=os(this.left,e),this.right=os(this.right,t),this.setHeight(e.height+t.height),this.outdated=e.outdated||t.outdated,this.size=e.size+t.size,this.length=e.length+this.break+t.length,this)}updateHeight(e,t=0,i=!1,s){let{left:r,right:o}=this,l=t+r.length+this.break,a=null;return s&&s.from<=t+r.length&&s.more?a=r=r.updateHeight(e,t,i,s):r.updateHeight(e,t,i),s&&s.from<=l+o.length&&s.more?a=o=o.updateHeight(e,l,i,s):o.updateHeight(e,l,i),a?this.balanced(r,o):(this.height=this.left.height+this.right.height,this.outdated=!1,this)}toString(){return this.left+(this.break?" ":"-")+this.right}};function Ya(n,e){let t,i;n[e]==null&&(t=n[e-1])instanceof pt&&(i=n[e+1])instanceof pt&&n.splice(e-1,3,new pt(t.length+1+i.length))}var bp=5,uo=class n{constructor(e,t){this.pos=e,this.oracle=t,this.nodes=[],this.lineStart=-1,this.lineEnd=-1,this.covering=null,this.writtenTo=e}get isCovered(){return this.covering&&this.nodes[this.nodes.length-1]==this.covering}span(e,t){if(this.lineStart>-1){let i=Math.min(t,this.lineEnd),s=this.nodes[this.nodes.length-1];s instanceof Fe?s.length+=i-this.pos:(i>this.pos||!this.isCovered)&&this.nodes.push(new Fe(i-this.pos,-1,0)),this.writtenTo=i,t>i&&(this.nodes.push(null),this.writtenTo++,this.lineStart=-1)}this.pos=t}point(e,t,i){if(e<t||i.heightRelevant){let s=i.widget?i.widget.estimatedHeight:0,r=i.widget?i.widget.lineBreaks:0;s<0&&(s=this.oracle.lineHeight);let o=t-e;i.block?this.addBlock(new ls(o,s,i)):(o||r||s>=bp)&&this.addLineDeco(s,r,o)}else t>e&&this.span(e,t);this.lineEnd>-1&&this.lineEnd<this.pos&&(this.lineEnd=this.oracle.doc.lineAt(this.pos).to)}enterLine(){if(this.lineStart>-1)return;let{from:e,to:t}=this.oracle.doc.lineAt(this.pos);this.lineStart=e,this.lineEnd=t,this.writtenTo<e&&((this.writtenTo<e-1||this.nodes[this.nodes.length-1]==null)&&this.nodes.push(this.blankContent(this.writtenTo,e-1)),this.nodes.push(null)),this.pos>e&&this.nodes.push(new Fe(this.pos-e,-1,0)),this.writtenTo=this.pos}blankContent(e,t){let i=new pt(t-e);return this.oracle.doc.lineAt(e).to==t&&(i.flags|=4),i}ensureLine(){this.enterLine();let e=this.nodes.length?this.nodes[this.nodes.length-1]:null;if(e instanceof Fe)return e;let t=new Fe(0,-1,0);return this.nodes.push(t),t}addBlock(e){this.enterLine();let t=e.deco;t&&t.startSide>0&&!this.isCovered&&this.ensureLine(),this.nodes.push(e),this.writtenTo=this.pos=this.pos+e.length,t&&t.endSide>0&&(this.covering=e)}addLineDeco(e,t,i){let s=this.ensureLine();s.length+=i,s.collapsed+=i,s.widgetHeight=Math.max(s.widgetHeight,e),s.breaks+=t,this.writtenTo=this.pos=this.pos+i}finish(e){let t=this.nodes.length==0?null:this.nodes[this.nodes.length-1];this.lineStart>-1&&!(t instanceof Fe)&&!this.isCovered?this.nodes.push(new Fe(0,-1,0)):(this.writtenTo<this.pos||t==null)&&this.nodes.push(this.blankContent(this.writtenTo,this.pos));let i=e;for(let s of this.nodes)s instanceof Fe&&s.updateHeight(this.oracle,i),i+=s?s.length:1;return this.nodes}static build(e,t,i,s){let r=new n(i,e);return H.spans(t,i,s,r,0),r.finish(i)}};function yp(n,e,t){let i=new po;return H.compare(n,e,t,i,0),i.changes}var po=class{constructor(){this.changes=[]}compareRange(){}comparePoint(e,t,i,s){(e<t||i&&i.heightRelevant||s&&s.heightRelevant)&&hi(e,t,this.changes,5)}};function xp(n,e){let t=n.getBoundingClientRect(),i=n.ownerDocument,s=i.defaultView||window,r=Math.max(0,t.left),o=Math.min(s.innerWidth,t.right),l=Math.max(0,t.top),a=Math.min(s.innerHeight,t.bottom);for(let h=n.parentNode;h&&h!=i.body;)if(h.nodeType==1){let c=h,f=window.getComputedStyle(c);if((c.scrollHeight>c.clientHeight||c.scrollWidth>c.clientWidth)&&f.overflow!="visible"){let u=c.getBoundingClientRect();r=Math.max(r,u.left),o=Math.min(o,u.right),l=Math.max(l,u.top),a=Math.min(h==n.parentNode?s.innerHeight:a,u.bottom)}h=f.position=="absolute"||f.position=="fixed"?c.offsetParent:c.parentNode}else if(h.nodeType==11)h=h.host;else break;return{left:r-t.left,right:Math.max(r,o)-t.left,top:l-(t.top+e),bottom:Math.max(l,a)-(t.top+e)}}function wp(n){let e=n.getBoundingClientRect(),t=n.ownerDocument.defaultView||window;return e.left<t.innerWidth&&e.right>0&&e.top<t.innerHeight&&e.bottom>0}function kp(n,e){let t=n.getBoundingClientRect();return{left:0,right:t.right-t.left,top:e,bottom:t.bottom-(t.top+e)}}var Ki=class{constructor(e,t,i,s){this.from=e,this.to=t,this.size=i,this.displaySize=s}static same(e,t){if(e.length!=t.length)return!1;for(let i=0;i<e.length;i++){let s=e[i],r=t[i];if(s.from!=r.from||s.to!=r.to||s.size!=r.size)return!1}return!0}draw(e,t){return O.replace({widget:new mo(this.displaySize*(t?e.scaleY:e.scaleX),t)}).range(this.from,this.to)}},mo=class extends be{constructor(e,t){super(),this.size=e,this.vertical=t}eq(e){return e.size==this.size&&e.vertical==this.vertical}toDOM(){let e=document.createElement("div");return this.vertical?e.style.height=this.size+"px":(e.style.width=this.size+"px",e.style.height="2px",e.style.display="inline-block"),e}get estimatedHeight(){return this.vertical?this.size:-1}},as=class{constructor(e,t){this.view=e,this.state=t,this.pixelViewport={left:0,right:window.innerWidth,top:0,bottom:0},this.inView=!0,this.paddingTop=0,this.paddingBottom=0,this.contentDOMWidth=0,this.contentDOMHeight=0,this.editorHeight=0,this.editorWidth=0,this.scaleX=1,this.scaleY=1,this.scrollOffset=0,this.scrolledToBottom=!1,this.scrollAnchorPos=0,this.scrollAnchorHeight=-1,this.scaler=Xa,this.scrollTarget=null,this.printing=!1,this.mustMeasureContent=!0,this.defaultTextDirection=q.LTR,this.visibleRanges=[],this.mustEnforceCursorAssoc=!1;let i=t.facet(Ho).some(s=>typeof s!="function"&&s.class=="cm-lineWrapping");this.heightOracle=new ho(i),this.stateDeco=Ja(t),this.heightMap=Te.empty().applyChanges(this.stateDeco,N.empty,this.heightOracle.setDoc(t.doc),[new Ke(0,0,0,t.doc.length)]);for(let s=0;s<2&&(this.viewport=this.getViewport(0,null),!!this.updateForViewport());s++);this.updateViewportLines(),this.lineGaps=this.ensureLineGaps([]),this.lineGapDeco=O.set(this.lineGaps.map(s=>s.draw(this,!1))),this.scrollParent=e.scrollDOM,this.computeVisibleRanges()}updateForViewport(){let e=[this.viewport],{main:t}=this.state.selection;for(let i=0;i<=1;i++){let s=i?t.head:t.anchor;if(!e.some(({from:r,to:o})=>s>=r&&s<=o)){let{from:r,to:o}=this.lineBlockAt(s);e.push(new oi(r,o))}}return this.viewports=e.sort((i,s)=>i.from-s.from),this.updateScaler()}updateScaler(){let e=this.scaler;return this.scaler=this.heightMap.height<=7e6?Xa:new go(this.heightOracle,this.heightMap,this.viewports),e.eq(this.scaler)?0:2}updateViewportLines(){this.viewportLines=[],this.heightMap.forEachLine(this.viewport.from,this.viewport.to,this.heightOracle.setDoc(this.state.doc),0,0,e=>{this.viewportLines.push(Ii(e,this.scaler))})}update(e,t=null){this.state=e.state;let i=this.stateDeco;this.stateDeco=Ja(this.state);let s=e.changedRanges,r=Ke.extendWithRanges(s,yp(i,this.stateDeco,e?e.changes:me.empty(this.state.doc.length))),o=this.heightMap.height,l=this.scrolledToBottom?null:this.scrollAnchorAt(this.scrollOffset);Ga(),this.heightMap=this.heightMap.applyChanges(this.stateDeco,e.startState.doc,this.heightOracle.setDoc(this.state.doc),r),(this.heightMap.height!=o||mi)&&(e.flags|=2),l?(this.scrollAnchorPos=e.changes.mapPos(l.from,-1),this.scrollAnchorHeight=l.top):(this.scrollAnchorPos=-1,this.scrollAnchorHeight=o);let a=r.length?this.mapViewport(this.viewport,e.changes):this.viewport;(t&&(t.range.head<a.from||t.range.head>a.to)||!this.viewportIsAppropriate(a))&&(a=this.getViewport(0,t));let h=a.from!=this.viewport.from||a.to!=this.viewport.to;this.viewport=a,e.flags|=this.updateForViewport(),(h||!e.changes.empty||e.flags&2)&&this.updateViewportLines(),(this.lineGaps.length||this.viewport.to-this.viewport.from>4e3)&&this.updateLineGaps(this.ensureLineGaps(this.mapLineGaps(this.lineGaps,e.changes))),e.flags|=this.computeVisibleRanges(e.changes),t&&(this.scrollTarget=t),!this.mustEnforceCursorAssoc&&(e.selectionSet||e.focusChanged)&&e.view.lineWrapping&&e.state.selection.main.empty&&e.state.selection.main.assoc&&!e.state.facet(Nh)&&(this.mustEnforceCursorAssoc=!0)}measure(){let{view:e}=this,t=e.contentDOM,i=window.getComputedStyle(t),s=this.heightOracle,r=i.whiteSpace;this.defaultTextDirection=i.direction=="rtl"?q.RTL:q.LTR;let o=this.heightOracle.mustRefreshForWrapping(r)||this.mustMeasureContent==="refresh",l=t.getBoundingClientRect(),a=o||this.mustMeasureContent||this.contentDOMHeight!=l.height;this.contentDOMHeight=l.height,this.mustMeasureContent=!1;let h=0,c=0;if(l.width&&l.height){let{scaleX:v,scaleY:S}=gh(t,l);(v>.005&&Math.abs(this.scaleX-v)>.005||S>.005&&Math.abs(this.scaleY-S)>.005)&&(this.scaleX=v,this.scaleY=S,h|=16,o=a=!0)}let f=(parseInt(i.paddingTop)||0)*this.scaleY,u=(parseInt(i.paddingBottom)||0)*this.scaleY;(this.paddingTop!=f||this.paddingBottom!=u)&&(this.paddingTop=f,this.paddingBottom=u,h|=18),this.editorWidth!=e.scrollDOM.clientWidth&&(s.lineWrapping&&(a=!0),this.editorWidth=e.scrollDOM.clientWidth,h|=16);let d=bh(this.view.contentDOM,!1).y;d!=this.scrollParent&&(this.scrollParent=d,this.scrollAnchorHeight=-1,this.scrollOffset=0);let p=this.getScrollOffset();this.scrollOffset!=p&&(this.scrollAnchorHeight=-1,this.scrollOffset=p),this.scrolledToBottom=kh(this.scrollParent||e.win);let m=(this.printing?kp:xp)(t,this.paddingTop),g=m.top-this.pixelViewport.top,b=m.bottom-this.pixelViewport.bottom;this.pixelViewport=m;let w=this.pixelViewport.bottom>this.pixelViewport.top&&this.pixelViewport.right>this.pixelViewport.left;if(w!=this.inView&&(this.inView=w,w&&(a=!0)),!this.inView&&!this.scrollTarget&&!wp(e.dom))return 0;let x=l.width;if((this.contentDOMWidth!=x||this.editorHeight!=e.scrollDOM.clientHeight)&&(this.contentDOMWidth=l.width,this.editorHeight=e.scrollDOM.clientHeight,h|=16),a){let v=e.docView.measureVisibleLineHeights(this.viewport);if(s.mustRefreshForHeights(v)&&(o=!0),o||s.lineWrapping&&Math.abs(x-this.contentDOMWidth)>s.charWidth){let{lineHeight:S,charWidth:A,textHeight:R}=e.docView.measureTextSize();o=S>0&&s.refresh(r,S,A,R,Math.max(5,x/A),v),o&&(e.docView.minWidth=0,h|=16)}g>0&&b>0?c=Math.max(g,b):g<0&&b<0&&(c=Math.min(g,b)),Ga();for(let S of this.viewports){let A=S.from==this.viewport.from?v:e.docView.measureVisibleLineHeights(S);this.heightMap=(o?Te.empty().applyChanges(this.stateDeco,N.empty,this.heightOracle,[new Ke(0,0,0,e.state.doc.length)]):this.heightMap).updateHeight(s,0,o,new co(S.from,A))}mi&&(h|=2)}let B=!this.viewportIsAppropriate(this.viewport,c)||this.scrollTarget&&(this.scrollTarget.range.head<this.viewport.from||this.scrollTarget.range.head>this.viewport.to);return B&&(h&2&&(h|=this.updateScaler()),this.viewport=this.getViewport(c,this.scrollTarget),h|=this.updateForViewport()),(h&2||B)&&this.updateViewportLines(),(this.lineGaps.length||this.viewport.to-this.viewport.from>4e3)&&this.updateLineGaps(this.ensureLineGaps(o?[]:this.lineGaps,e)),h|=this.computeVisibleRanges(),this.mustEnforceCursorAssoc&&(this.mustEnforceCursorAssoc=!1,e.docView.enforceCursorAssoc()),h}get visibleTop(){return this.scaler.fromDOM(this.pixelViewport.top)}get visibleBottom(){return this.scaler.fromDOM(this.pixelViewport.bottom)}getViewport(e,t){let i=.5-Math.max(-.5,Math.min(.5,e/1e3/2)),s=this.heightMap,r=this.heightOracle,{visibleTop:o,visibleBottom:l}=this,a=new oi(s.lineAt(o-i*1e3,X.ByHeight,r,0,0).from,s.lineAt(l+(1-i)*1e3,X.ByHeight,r,0,0).to);if(t){let{head:h}=t.range;if(h<a.from||h>a.to){let c=Math.min(this.editorHeight,this.pixelViewport.bottom-this.pixelViewport.top),f=s.lineAt(h,X.ByPos,r,0,0),u;t.y=="center"?u=(f.top+f.bottom)/2-c/2:t.y=="start"||t.y=="nearest"&&h<a.from?u=f.top:u=f.bottom-c,a=new oi(s.lineAt(u-1e3/2,X.ByHeight,r,0,0).from,s.lineAt(u+c+1e3/2,X.ByHeight,r,0,0).to)}}return a}mapViewport(e,t){let i=t.mapPos(e.from,-1),s=t.mapPos(e.to,1);return new oi(this.heightMap.lineAt(i,X.ByPos,this.heightOracle,0,0).from,this.heightMap.lineAt(s,X.ByPos,this.heightOracle,0,0).to)}viewportIsAppropriate({from:e,to:t},i=0){if(!this.inView)return!0;let{top:s}=this.heightMap.lineAt(e,X.ByPos,this.heightOracle,0,0),{bottom:r}=this.heightMap.lineAt(t,X.ByPos,this.heightOracle,0,0),{visibleTop:o,visibleBottom:l}=this;return(e==0||s<=o-Math.max(10,Math.min(-i,250)))&&(t==this.state.doc.length||r>=l+Math.max(10,Math.min(i,250)))&&s>o-2*1e3&&r<l+2*1e3}mapLineGaps(e,t){if(!e.length||t.empty)return e;let i=[];for(let s of e)t.touchesRange(s.from,s.to)||i.push(new Ki(t.mapPos(s.from),t.mapPos(s.to),s.size,s.displaySize));return i}ensureLineGaps(e,t){let i=this.heightOracle.lineWrapping,s=i?1e4:2e3,r=s>>1,o=s<<1;if(this.defaultTextDirection!=q.LTR&&!i)return[];let l=[],a=(c,f,u,d)=>{if(f-c<r)return;let p=this.state.selection.main,m=[p.from];p.empty||m.push(p.to);for(let b of m)if(b>c&&b<f){a(c,b-10,u,d),a(b+10,f,u,d);return}let g=Sp(e,b=>b.from>=u.from&&b.to<=u.to&&Math.abs(b.from-c)<r&&Math.abs(b.to-f)<r&&!m.some(w=>b.from<w&&b.to>w));if(!g){if(f<u.to&&t&&i&&t.visibleRanges.some(x=>x.from<=f&&x.to>=f)){let x=t.moveToLineBoundary(y.cursor(f),!1,!0).head;x>c&&(f=x)}let b=this.gapSize(u,c,f,d),w=i||b<2e6?b:2e6;g=new Ki(c,f,b,w)}l.push(g)},h=c=>{if(c.length<o||c.type!=ce.Text)return;let f=vp(c.from,c.to,this.stateDeco);if(f.total<o)return;let u=this.scrollTarget?this.scrollTarget.range.head:null,d,p;if(i){let m=s/this.heightOracle.lineLength*this.heightOracle.lineHeight,g,b;if(u!=null){let w=Vn(f,u),x=((this.visibleBottom-this.visibleTop)/2+m)/c.height;g=w-x,b=w+x}else g=(this.visibleTop-c.top-m)/c.height,b=(this.visibleBottom-c.top+m)/c.height;d=Wn(f,g),p=Wn(f,b)}else{let m=f.total*this.heightOracle.charWidth,g=s*this.heightOracle.charWidth,b=0;if(m>2e6)for(let S of e)S.from>=c.from&&S.from<c.to&&S.size!=S.displaySize&&S.from*this.heightOracle.charWidth+b<this.pixelViewport.left&&(b=S.size-S.displaySize);let w=this.pixelViewport.left+b,x=this.pixelViewport.right+b,B,v;if(u!=null){let S=Vn(f,u),A=((x-w)/2+g)/m;B=S-A,v=S+A}else B=(w-g)/m,v=(x+g)/m;d=Wn(f,B),p=Wn(f,v)}d>c.from&&a(c.from,d,c,f),p<c.to&&a(p,c.to,c,f)};for(let c of this.viewportLines)Array.isArray(c.type)?c.type.forEach(h):h(c);return l}gapSize(e,t,i,s){let r=Vn(s,i)-Vn(s,t);return this.heightOracle.lineWrapping?e.height*r:s.total*this.heightOracle.charWidth*r}updateLineGaps(e){Ki.same(e,this.lineGaps)||(this.lineGaps=e,this.lineGapDeco=O.set(e.map(t=>t.draw(this,this.heightOracle.lineWrapping))))}computeVisibleRanges(e){let t=this.stateDeco;this.lineGaps.length&&(t=t.concat(this.lineGapDeco));let i=[];H.spans(t,this.viewport.from,this.viewport.to,{span(r,o){i.push({from:r,to:o})},point(){}},20);let s=0;if(i.length!=this.visibleRanges.length)s=12;else for(let r=0;r<i.length&&!(s&8);r++){let o=this.visibleRanges[r],l=i[r];(o.from!=l.from||o.to!=l.to)&&(s|=4,e&&e.mapPos(o.from,-1)==l.from&&e.mapPos(o.to,1)==l.to||(s|=8))}return this.visibleRanges=i,s}lineBlockAt(e){return e>=this.viewport.from&&e<=this.viewport.to&&this.viewportLines.find(t=>t.from<=e&&t.to>=e)||Ii(this.heightMap.lineAt(e,X.ByPos,this.heightOracle,0,0),this.scaler)}lineBlockAtHeight(e){return e>=this.viewportLines[0].top&&e<=this.viewportLines[this.viewportLines.length-1].bottom&&this.viewportLines.find(t=>t.top<=e&&t.bottom>=e)||Ii(this.heightMap.lineAt(this.scaler.fromDOM(e),X.ByHeight,this.heightOracle,0,0),this.scaler)}getScrollOffset(){return this.scrollParent==this.view.scrollDOM?this.scrollParent.scrollTop*this.scaleY:(this.scrollParent?this.scrollParent.getBoundingClientRect().top:0)-this.view.contentDOM.getBoundingClientRect().top}scrollAnchorAt(e){let t=this.lineBlockAtHeight(e+8);return t.from>=this.viewport.from||this.viewportLines[0].top-e>200?t:this.viewportLines[0]}elementAtHeight(e){return Ii(this.heightMap.blockAt(this.scaler.fromDOM(e),this.heightOracle,0,0),this.scaler)}get docHeight(){return this.scaler.toDOM(this.heightMap.height)}get contentHeight(){return this.docHeight+this.paddingTop+this.paddingBottom}},oi=class{constructor(e,t){this.from=e,this.to=t}};function vp(n,e,t){let i=[],s=n,r=0;return H.spans(t,n,e,{span(){},point(o,l){o>s&&(i.push({from:s,to:o}),r+=o-s),s=l}},20),s<e&&(i.push({from:s,to:e}),r+=e-s),{total:r,ranges:i}}function Wn({total:n,ranges:e},t){if(t<=0)return e[0].from;if(t>=1)return e[e.length-1].to;let i=Math.floor(n*t);for(let s=0;;s++){let{from:r,to:o}=e[s],l=o-r;if(i<=l)return r+i;i-=l}}function Vn(n,e){let t=0;for(let{from:i,to:s}of n.ranges){if(e<=s){t+=e-i;break}t+=s-i}return t/n.total}function Sp(n,e){for(let t of n)if(e(t))return t}var Xa={toDOM(n){return n},fromDOM(n){return n},scale:1,eq(n){return n==this}};function Ja(n){let e=n.facet(gs).filter(i=>typeof i!="function"),t=n.facet(Wo).filter(i=>typeof i!="function");return t.length&&e.push(H.join(t)),e}var go=class n{constructor(e,t,i){let s=0,r=0,o=0;this.viewports=i.map(({from:l,to:a})=>{let h=t.lineAt(l,X.ByPos,e,0,0).top,c=t.lineAt(a,X.ByPos,e,0,0).bottom;return s+=c-h,{from:l,to:a,top:h,bottom:c,domTop:0,domBottom:0}}),this.scale=(7e6-s)/(t.height-s);for(let l of this.viewports)l.domTop=o+(l.top-r)*this.scale,o=l.domBottom=l.domTop+(l.bottom-l.top),r=l.bottom}toDOM(e){for(let t=0,i=0,s=0;;t++){let r=t<this.viewports.length?this.viewports[t]:null;if(!r||e<r.top)return s+(e-i)*this.scale;if(e<=r.bottom)return r.domTop+(e-r.top);i=r.bottom,s=r.domBottom}}fromDOM(e){for(let t=0,i=0,s=0;;t++){let r=t<this.viewports.length?this.viewports[t]:null;if(!r||e<r.domTop)return i+(e-s)/this.scale;if(e<=r.domBottom)return r.top+(e-r.domTop);i=r.bottom,s=r.domBottom}}eq(e){return e instanceof n?this.scale==e.scale&&this.viewports.length==e.viewports.length&&this.viewports.every((t,i)=>t.from==e.viewports[i].from&&t.to==e.viewports[i].to):!1}};function Ii(n,e){if(e.scale==1)return n;let t=e.toDOM(n.top),i=e.toDOM(n.bottom);return new qe(n.from,n.length,t,i-t,Array.isArray(n._content)?n._content.map(s=>Ii(s,e)):n._content)}var zn=M.define({combine:n=>n.join(" ")}),bo=M.define({combine:n=>n.indexOf(!0)>-1}),yo=Ne.newName(),nc=Ne.newName(),sc=Ne.newName(),rc={"&light":"."+nc,"&dark":"."+sc};function xo(n,e,t){return new Ne(e,{finish(i){return/&/.test(i)?i.replace(/&\w*/,s=>{if(s=="&")return n;if(!t||!t[s])throw new RangeError(`Unsupported selector: ${s}`);return t[s]}):n+" "+i}})}var Cp=xo("."+yo,{"&":{position:"relative !important",boxSizing:"border-box","&.cm-focused":{outline:"1px dotted #212121"},display:"flex !important",flexDirection:"column"},".cm-scroller":{display:"flex !important",alignItems:"flex-start !important",fontFamily:"monospace",lineHeight:1.4,height:"100%",overflowX:"auto",position:"relative",zIndex:0,overflowAnchor:"none"},".cm-content":{margin:0,flexGrow:2,flexShrink:0,display:"block",whiteSpace:"pre",wordWrap:"normal",boxSizing:"border-box",minHeight:"100%",padding:"4px 0",outline:"none","&[contenteditable=true]":{WebkitUserModify:"read-write-plaintext-only"}},".cm-lineWrapping":{whiteSpace_fallback:"pre-wrap",whiteSpace:"break-spaces",wordBreak:"break-word",overflowWrap:"anywhere",flexShrink:1},"&light .cm-content":{caretColor:"black"},"&dark .cm-content":{caretColor:"white"},".cm-line":{display:"block",padding:"0 2px 0 6px"},".cm-layer":{userSelect:"none",position:"absolute",left:0,top:0,contain:"size style","& > *":{position:"absolute"}},"&light .cm-selectionBackground":{background:"#d9d9d9"},"&dark .cm-selectionBackground":{background:"#222"},"&light.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":{background:"#d7d4f0"},"&dark.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":{background:"#233"},".cm-cursorLayer":{pointerEvents:"none"},"&.cm-focused > .cm-scroller > .cm-cursorLayer":{animation:"steps(1) cm-blink 1.2s infinite"},"@keyframes cm-blink":{"0%":{},"50%":{opacity:0},"100%":{}},"@keyframes cm-blink2":{"0%":{},"50%":{opacity:0},"100%":{}},".cm-cursor, .cm-dropCursor":{borderLeft:"1.2px solid black",marginLeft:"-0.6px",pointerEvents:"none"},".cm-cursor":{display:"none"},"&dark .cm-cursor":{borderLeftColor:"#ddd"},".cm-selectionHandle":{backgroundColor:"currentColor",width:"1.5px"},".cm-selectionHandle-start::before, .cm-selectionHandle-end::before":{content:'""',backgroundColor:"inherit",borderRadius:"50%",width:"8px",height:"8px",position:"absolute",left:"-3.25px"},".cm-selectionHandle-start::before":{top:"-8px"},".cm-selectionHandle-end::before":{bottom:"-8px"},".cm-dropCursor":{position:"absolute"},"&.cm-focused > .cm-scroller > .cm-cursorLayer .cm-cursor":{display:"block"},".cm-iso":{unicodeBidi:"isolate"},".cm-announced":{position:"fixed",top:"-10000px"},"@media print":{".cm-announced":{display:"none"}},"&light .cm-activeLine":{backgroundColor:"#cceeff44"},"&dark .cm-activeLine":{backgroundColor:"#99eeff33"},"&light .cm-specialChar":{color:"red"},"&dark .cm-specialChar":{color:"#f78"},".cm-gutters":{flexShrink:0,display:"flex",height:"100%",boxSizing:"border-box",zIndex:200},".cm-gutters-before":{insetInlineStart:0},".cm-gutters-after":{insetInlineEnd:0},"&light .cm-gutters":{backgroundColor:"#f5f5f5",color:"#6c6c6c",border:"0px solid #ddd","&.cm-gutters-before":{borderRightWidth:"1px"},"&.cm-gutters-after":{borderLeftWidth:"1px"}},"&dark .cm-gutters":{backgroundColor:"#333338",color:"#ccc"},".cm-gutter":{display:"flex !important",flexDirection:"column",flexShrink:0,boxSizing:"border-box",minHeight:"100%",overflow:"hidden"},".cm-gutterElement":{boxSizing:"border-box"},".cm-lineNumbers .cm-gutterElement":{padding:"0 3px 0 5px",minWidth:"20px",textAlign:"right",whiteSpace:"nowrap"},"&light .cm-activeLineGutter":{backgroundColor:"#e2f2ff"},"&dark .cm-activeLineGutter":{backgroundColor:"#222227"},".cm-panels":{boxSizing:"border-box",position:"sticky",left:0,right:0,zIndex:300},"&light .cm-panels":{backgroundColor:"#f5f5f5",color:"black"},".cm-panels-top":{top:"0"},".cm-panels-bottom":{bottom:"0"},"&light .cm-panels-top":{borderBottom:"1px solid #ddd"},"&light .cm-panels-bottom":{borderTop:"1px solid #ddd"},"&dark .cm-panels":{backgroundColor:"#333338",color:"white"},".cm-dialog":{padding:"2px 19px 4px 6px",position:"relative","& label":{fontSize:"80%"}},".cm-dialog-close":{position:"absolute",top:"3px",right:"4px",backgroundColor:"inherit",border:"none",font:"inherit",fontSize:"14px",padding:"0"},".cm-tab":{display:"inline-block",overflow:"hidden",verticalAlign:"bottom"},".cm-widgetBuffer":{verticalAlign:"text-top",height:"1em",width:0,display:"inline"},".cm-placeholder":{color:"#888",display:"inline-block",verticalAlign:"top",userSelect:"none"},".cm-highlightSpace":{background:"radial-gradient(circle at 50% 55%, #aaa 20%, transparent 0) no-repeat",backgroundSize:".4em",backgroundPosition:"calc(min(50%, 0px)) center"},".cm-highlightTab":{backgroundImage:`url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="20"><path stroke="%23888" stroke-width="1" fill="none" d="M1 10H196L190 5M190 15L196 10M197 4L197 16"/></svg>')`,backgroundSize:"auto 100%",backgroundPosition:"right 90%",backgroundRepeat:"no-repeat"},".cm-trailingSpace":{backgroundColor:"#ff332255"},".cm-button":{verticalAlign:"middle",color:"inherit",fontSize:"70%",padding:".2em 1em",borderRadius:"1px"},"&light .cm-button":{backgroundImage:"linear-gradient(#eff1f5, #d9d9df)",border:"1px solid #888","&:active":{backgroundImage:"linear-gradient(#b4b4b4, #d0d3d6)"}},"&dark .cm-button":{backgroundImage:"linear-gradient(#393939, #111)",border:"1px solid #888","&:active":{backgroundImage:"linear-gradient(#111, #333)"}},".cm-textfield":{verticalAlign:"middle",color:"inherit",fontSize:"70%",border:"1px solid silver",padding:".2em .5em"},"&light .cm-textfield":{backgroundColor:"white"},"&dark .cm-textfield":{border:"1px solid #555",backgroundColor:"inherit"}},rc),Ap={childList:!0,characterData:!0,subtree:!0,attributes:!0,characterDataOldValue:!0},Rr=D.ie&&D.ie_version<=11,wo=class{constructor(e){this.view=e,this.active=!1,this.editContext=null,this.selectionRange=new qr,this.selectionChanged=!1,this.delayedFlush=-1,this.resizeTimeout=-1,this.queue=[],this.delayedAndroidKey=null,this.flushingAndroidKey=-1,this.lastChange=0,this.scrollTargets=[],this.intersection=null,this.resizeScroll=null,this.intersecting=!1,this.gapIntersection=null,this.gaps=[],this.printQuery=null,this.parentCheck=-1,this.dom=e.contentDOM,this.observer=new MutationObserver(t=>{for(let i of t)this.queue.push(i);(D.ie&&D.ie_version<=11||D.ios&&e.composing)&&t.some(i=>i.type=="childList"&&i.removedNodes.length||i.type=="characterData"&&i.oldValue.length>i.target.nodeValue.length)?this.flushSoon():this.flush()}),window.EditContext&&D.android&&e.constructor.EDIT_CONTEXT!==!1&&!(D.chrome&&D.chrome_version<126)&&(this.editContext=new ko(e),e.state.facet(at)&&(e.contentDOM.editContext=this.editContext.editContext)),Rr&&(this.onCharData=t=>{this.queue.push({target:t.target,type:"characterData",oldValue:t.prevValue}),this.flushSoon()}),this.onSelectionChange=this.onSelectionChange.bind(this),this.onResize=this.onResize.bind(this),this.onPrint=this.onPrint.bind(this),this.onScroll=this.onScroll.bind(this),window.matchMedia&&(this.printQuery=window.matchMedia("print")),typeof ResizeObserver=="function"&&(this.resizeScroll=new ResizeObserver(()=>{var t;((t=this.view.docView)===null||t===void 0?void 0:t.lastUpdate)<Date.now()-75&&this.onResize()}),this.resizeScroll.observe(e.scrollDOM)),this.addWindowListeners(this.win=e.win),this.start(),typeof IntersectionObserver=="function"&&(this.intersection=new IntersectionObserver(t=>{this.parentCheck<0&&(this.parentCheck=setTimeout(this.listenForScroll.bind(this),1e3)),t.length>0&&t[t.length-1].intersectionRatio>0!=this.intersecting&&(this.intersecting=!this.intersecting,this.intersecting!=this.view.inView&&this.onScrollChanged(document.createEvent("Event")))},{threshold:[0,.001]}),this.intersection.observe(this.dom),this.gapIntersection=new IntersectionObserver(t=>{t.length>0&&t[t.length-1].intersectionRatio>0&&this.onScrollChanged(document.createEvent("Event"))},{})),this.listenForScroll(),this.readSelectionRange()}onScrollChanged(e){this.view.inputState.runHandlers("scroll",e),this.intersecting&&this.view.measure()}onScroll(e){this.intersecting&&this.flush(!1),this.editContext&&this.view.requestMeasure(this.editContext.measureReq),this.onScrollChanged(e)}onResize(){this.resizeTimeout<0&&(this.resizeTimeout=setTimeout(()=>{this.resizeTimeout=-1,this.view.requestMeasure()},50))}onPrint(e){(e.type=="change"||!e.type)&&!e.matches||(this.view.viewState.printing=!0,this.view.measure(),setTimeout(()=>{this.view.viewState.printing=!1,this.view.requestMeasure()},500))}updateGaps(e){if(this.gapIntersection&&(e.length!=this.gaps.length||this.gaps.some((t,i)=>t!=e[i]))){this.gapIntersection.disconnect();for(let t of e)this.gapIntersection.observe(t);this.gaps=e}}onSelectionChange(e){let t=this.selectionChanged;if(!this.readSelectionRange()||this.delayedAndroidKey)return;let{view:i}=this,s=this.selectionRange;if(i.state.facet(at)?i.root.activeElement!=this.dom:!Fi(this.dom,s))return;let r=s.anchorNode&&i.docView.tile.nearest(s.anchorNode);if(r&&r.isWidget()&&r.widget.ignoreEvent(e)){t||(this.selectionChanged=!1);return}(D.ie&&D.ie_version<=11||D.android&&D.chrome)&&!i.state.selection.main.empty&&s.focusNode&&Hi(s.focusNode,s.focusOffset,s.anchorNode,s.anchorOffset)?this.flushSoon():this.flush(!1)}readSelectionRange(){let{view:e}=this,t=Gi(e.root);if(!t)return!1;let i=D.safari&&e.root.nodeType==11&&e.root.activeElement==this.dom&&Mp(this.view,t)||t;if(!i||this.selectionRange.eq(i))return!1;let s=Fi(this.dom,i);return s&&!this.selectionChanged&&e.inputState.lastFocusTime>Date.now()-200&&e.inputState.lastTouchTime<Date.now()-300&&wd(this.dom,i)?(this.view.inputState.lastFocusTime=0,e.docView.updateSelection(),!1):(this.selectionRange.setRange(i),s&&(this.selectionChanged=!0),!0)}setSelectionRange(e,t){this.selectionRange.set(e.node,e.offset,t.node,t.offset),this.selectionChanged=!1}clearSelectionRange(){this.selectionRange.set(null,0,null,0)}listenForScroll(){this.parentCheck=-1;let e=0,t=null;for(let i=this.dom;i;)if(i.nodeType==1)!t&&e<this.scrollTargets.length&&this.scrollTargets[e]==i?e++:t||(t=this.scrollTargets.slice(0,e)),t&&t.push(i),i=i.assignedSlot||i.parentNode;else if(i.nodeType==11)i=i.host;else break;if(e<this.scrollTargets.length&&!t&&(t=this.scrollTargets.slice(0,e)),t){for(let i of this.scrollTargets)i.removeEventListener("scroll",this.onScroll);for(let i of this.scrollTargets=t)i.addEventListener("scroll",this.onScroll)}}ignore(e){if(!this.active)return e();try{return this.stop(),e()}finally{this.start(),this.clear()}}start(){this.active||(this.observer.observe(this.dom,Ap),Rr&&this.dom.addEventListener("DOMCharacterDataModified",this.onCharData),this.active=!0)}stop(){this.active&&(this.active=!1,this.observer.disconnect(),Rr&&this.dom.removeEventListener("DOMCharacterDataModified",this.onCharData))}clear(){this.processRecords(),this.queue.length=0,this.selectionChanged=!1}delayAndroidKey(e,t){var i;if(!this.delayedAndroidKey){let s=()=>{let r=this.delayedAndroidKey;r&&(this.clearDelayedAndroidKey(),this.view.inputState.lastKeyCode=r.keyCode,this.view.inputState.lastKeyTime=Date.now(),!this.flush()&&r.force&&ci(this.dom,r.key,r.keyCode))};this.flushingAndroidKey=this.view.win.requestAnimationFrame(s)}(!this.delayedAndroidKey||e=="Enter")&&(this.delayedAndroidKey={key:e,keyCode:t,force:this.lastChange<Date.now()-50||!!(!((i=this.delayedAndroidKey)===null||i===void 0)&&i.force)})}clearDelayedAndroidKey(){this.win.cancelAnimationFrame(this.flushingAndroidKey),this.delayedAndroidKey=null,this.flushingAndroidKey=-1}flushSoon(){this.delayedFlush<0&&(this.delayedFlush=this.view.win.requestAnimationFrame(()=>{this.delayedFlush=-1,this.flush()}))}forceFlush(){this.delayedFlush>=0&&(this.view.win.cancelAnimationFrame(this.delayedFlush),this.delayedFlush=-1),this.flush()}pendingRecords(){for(let e of this.observer.takeRecords())this.queue.push(e);return this.queue}processRecords(){let e=this.pendingRecords();e.length&&(this.queue=[]);let t=-1,i=-1,s=!1;for(let r of e){let o=this.readMutation(r);o&&(o.typeOver&&(s=!0),t==-1?{from:t,to:i}=o:(t=Math.min(o.from,t),i=Math.max(o.to,i)))}return{from:t,to:i,typeOver:s}}readChange(){let{from:e,to:t,typeOver:i}=this.processRecords(),s=this.selectionChanged&&Fi(this.dom,this.selectionRange);if(e<0&&!s)return null;e>-1&&(this.lastChange=Date.now()),this.view.inputState.lastFocusTime=0,this.selectionChanged=!1;let r=new ro(this.view,e,t,i);return this.view.docView.domChanged={newSel:r.newSel?r.newSel.main:null},r}flush(e=!0){if(this.delayedFlush>=0||this.delayedAndroidKey)return!1;e&&this.readSelectionRange();let t=this.readChange();if(!t)return this.view.requestMeasure(),!1;let i=this.view.state,s=_h(this.view,t);return this.view.state==i&&(t.domChanged||t.newSel&&!rs(this.view.state.selection,t.newSel.main))&&this.view.update([]),s}readMutation(e){let t=this.view.docView.tile.nearest(e.target);if(!t||t.isWidget())return null;if(t.markDirty(e.type=="attributes"),e.type=="childList"){let i=Qa(t,e.previousSibling||e.target.previousSibling,-1),s=Qa(t,e.nextSibling||e.target.nextSibling,1);return{from:i?t.posAfter(i):t.posAtStart,to:s?t.posBefore(s):t.posAtEnd,typeOver:!1}}else return e.type=="characterData"?{from:t.posAtStart,to:t.posAtEnd,typeOver:e.target.nodeValue==e.oldValue}:null}setWindow(e){e!=this.win&&(this.removeWindowListeners(this.win),this.win=e,this.addWindowListeners(this.win))}addWindowListeners(e){e.addEventListener("resize",this.onResize),this.printQuery?this.printQuery.addEventListener?this.printQuery.addEventListener("change",this.onPrint):this.printQuery.addListener(this.onPrint):e.addEventListener("beforeprint",this.onPrint),e.addEventListener("scroll",this.onScroll),e.document.addEventListener("selectionchange",this.onSelectionChange)}removeWindowListeners(e){e.removeEventListener("scroll",this.onScroll),e.removeEventListener("resize",this.onResize),this.printQuery?this.printQuery.removeEventListener?this.printQuery.removeEventListener("change",this.onPrint):this.printQuery.removeListener(this.onPrint):e.removeEventListener("beforeprint",this.onPrint),e.document.removeEventListener("selectionchange",this.onSelectionChange)}update(e){this.editContext&&(this.editContext.update(e),e.startState.facet(at)!=e.state.facet(at)&&(e.view.contentDOM.editContext=e.state.facet(at)?this.editContext.editContext:null))}destroy(){var e,t,i;this.stop(),(e=this.intersection)===null||e===void 0||e.disconnect(),(t=this.gapIntersection)===null||t===void 0||t.disconnect(),(i=this.resizeScroll)===null||i===void 0||i.disconnect();for(let s of this.scrollTargets)s.removeEventListener("scroll",this.onScroll);this.removeWindowListeners(this.win),clearTimeout(this.parentCheck),clearTimeout(this.resizeTimeout),this.win.cancelAnimationFrame(this.delayedFlush),this.win.cancelAnimationFrame(this.flushingAndroidKey),this.editContext&&(this.view.contentDOM.editContext=null,this.editContext.destroy())}};function Qa(n,e,t){for(;e;){let i=J.get(e);if(i&&i.parent==n)return i;let s=e.parentNode;e=s!=n.dom?s:t>0?e.nextSibling:e.previousSibling}return null}function Za(n,e){let t=e.startContainer,i=e.startOffset,s=e.endContainer,r=e.endOffset,o=n.docView.domAtPos(n.state.selection.main.anchor,1);return Hi(o.node,o.offset,s,r)&&([t,i,s,r]=[s,r,t,i]),{anchorNode:t,anchorOffset:i,focusNode:s,focusOffset:r}}function Mp(n,e){if(e.getComposedRanges){let s=e.getComposedRanges(n.root)[0];if(s)return Za(n,s)}let t=null;function i(s){s.preventDefault(),s.stopImmediatePropagation(),t=s.getTargetRanges()[0]}return n.contentDOM.addEventListener("beforeinput",i,!0),n.dom.ownerDocument.execCommand("indent"),n.contentDOM.removeEventListener("beforeinput",i,!0),t?Za(n,t):null}var ko=class{constructor(e){this.from=0,this.to=0,this.pendingContextChange=null,this.handlers=Object.create(null),this.composing=null,this.resetRange(e.state);let t=this.editContext=new window.EditContext({text:e.state.doc.sliceString(this.from,this.to),selectionStart:this.toContextPos(Math.max(this.from,Math.min(this.to,e.state.selection.main.anchor))),selectionEnd:this.toContextPos(e.state.selection.main.head)});this.handlers.textupdate=i=>{let s=e.state.selection.main,{anchor:r,head:o}=s,l=this.toEditorPos(i.updateRangeStart),a=this.toEditorPos(i.updateRangeEnd);e.inputState.composing>=0&&!this.composing&&(this.composing={contextBase:i.updateRangeStart,editorBase:l,drifted:!1});let h=a-l>i.text.length;l==this.from&&r<this.from?l=r:a==this.to&&r>this.to&&(a=r);let c=Gh(e.state.sliceDoc(l,a),i.text,(h?s.from:s.to)-l,h?"end":null);if(!c){let u=y.single(this.toEditorPos(i.selectionStart),this.toEditorPos(i.selectionEnd));rs(u,s)||e.dispatch({selection:u,userEvent:"select"});return}let f={from:c.from+l,to:c.toA+l,insert:N.of(i.text.slice(c.from,c.toB).split(`
`))};if((D.mac||D.android)&&f.from==o-1&&/^\. ?$/.test(i.text)&&e.contentDOM.getAttribute("autocorrect")=="off"&&(f={from:l,to:a,insert:N.of([i.text.replace("."," ")])}),this.pendingContextChange=f,!e.state.readOnly){let u=this.to-this.from+(f.to-f.from+f.insert.length);zo(e,f,y.single(this.toEditorPos(i.selectionStart,u),this.toEditorPos(i.selectionEnd,u)))}this.pendingContextChange&&(this.revertPending(e.state),this.setSelection(e.state)),f.from<f.to&&!f.insert.length&&e.inputState.composing>=0&&!/[\\p{Alphabetic}\\p{Number}_]/.test(t.text.slice(Math.max(0,i.updateRangeStart-1),Math.min(t.text.length,i.updateRangeStart+1)))&&this.handlers.compositionend(i)},this.handlers.characterboundsupdate=i=>{let s=[],r=null;for(let o=this.toEditorPos(i.rangeStart),l=this.toEditorPos(i.rangeEnd);o<l;o++){let a=e.coordsForChar(o);r=a&&new DOMRect(a.left,a.top,a.right-a.left,a.bottom-a.top)||r||new DOMRect,s.push(r)}t.updateCharacterBounds(i.rangeStart,s)},this.handlers.textformatupdate=i=>{let s=[];for(let r of i.getTextFormats()){let o=r.underlineStyle,l=r.underlineThickness;if(!/none/i.test(o)&&!/none/i.test(l)){let a=this.toEditorPos(r.rangeStart),h=this.toEditorPos(r.rangeEnd);if(a<h){let c=`text-decoration: underline ${/^[a-z]/.test(o)?o+" ":o=="Dashed"?"dashed ":o=="Squiggle"?"wavy ":""}${/thin/i.test(l)?1:2}px`;s.push(O.mark({attributes:{style:c}}).range(a,h))}}}e.dispatch({effects:Hh.of(O.set(s))})},this.handlers.compositionstart=()=>{e.inputState.composing<0&&(e.inputState.composing=0,e.inputState.compositionFirstChange=!0)},this.handlers.compositionend=()=>{if(e.inputState.composing=-1,e.inputState.compositionFirstChange=null,this.composing){let{drifted:i}=this.composing;this.composing=null,i&&this.reset(e.state)}};for(let i in this.handlers)t.addEventListener(i,this.handlers[i]);this.measureReq={read:i=>{let s=Gi(i.root);s&&s.rangeCount&&this.editContext.updateSelectionBounds(s.getRangeAt(0).getBoundingClientRect())}}}applyEdits(e){let t=0,i=!1,s=this.pendingContextChange;return e.changes.iterChanges((r,o,l,a,h)=>{if(i)return;let c=h.length-(o-r);if(s&&o>=s.to)if(s.from==r&&s.to==o&&s.insert.eq(h)){s=this.pendingContextChange=null,t+=c,this.to+=c;return}else s=null,this.revertPending(e.state);if(r+=t,o+=t,o<=this.from)this.from+=c,this.to+=c;else if(r<this.to){if(r<this.from||o>this.to||this.to-this.from+h.length>3e4){i=!0;return}this.editContext.updateText(this.toContextPos(r),this.toContextPos(o),h.toString()),this.to+=c}t+=c}),s&&!i&&this.revertPending(e.state),!i}update(e){let t=this.pendingContextChange,i=e.startState.selection.main;this.composing&&(this.composing.drifted||!e.changes.touchesRange(i.from,i.to)&&e.transactions.some(s=>!s.isUserEvent("input.type")&&s.changes.touchesRange(this.from,this.to)))?(this.composing.drifted=!0,this.composing.editorBase=e.changes.mapPos(this.composing.editorBase)):!this.applyEdits(e)||!this.rangeIsValid(e.state)?(this.pendingContextChange=null,this.reset(e.state)):(e.docChanged||e.selectionSet||t)&&this.setSelection(e.state),(e.geometryChanged||e.docChanged||e.selectionSet)&&e.view.requestMeasure(this.measureReq)}resetRange(e){let{head:t}=e.selection.main;this.from=Math.max(0,t-1e4),this.to=Math.min(e.doc.length,t+1e4)}reset(e){this.resetRange(e),this.editContext.updateText(0,this.editContext.text.length,e.doc.sliceString(this.from,this.to)),this.setSelection(e)}revertPending(e){let t=this.pendingContextChange;this.pendingContextChange=null,this.editContext.updateText(this.toContextPos(t.from),this.toContextPos(t.from+t.insert.length),e.doc.sliceString(t.from,t.to))}setSelection(e){let{main:t}=e.selection,i=this.toContextPos(Math.max(this.from,Math.min(this.to,t.anchor))),s=this.toContextPos(t.head);(this.editContext.selectionStart!=i||this.editContext.selectionEnd!=s)&&this.editContext.updateSelection(i,s)}rangeIsValid(e){let{head:t}=e.selection.main;return!(this.from>0&&t-this.from<500||this.to<e.doc.length&&this.to-t<500||this.to-this.from>1e4*3)}toEditorPos(e,t=this.to-this.from){e=Math.min(e,t);let i=this.composing;return i&&i.drifted?i.editorBase+(e-i.contextBase):e+this.from}toContextPos(e){let t=this.composing;return t&&t.drifted?t.contextBase+(e-t.editorBase):e-this.from}destroy(){for(let e in this.handlers)this.editContext.removeEventListener(e,this.handlers[e])}},C=class n{get state(){return this.viewState.state}get viewport(){return this.viewState.viewport}get visibleRanges(){return this.viewState.visibleRanges}get inView(){return this.viewState.inView}get composing(){return!!this.inputState&&this.inputState.composing>0}get compositionStarted(){return!!this.inputState&&this.inputState.composing>=0}get root(){return this._root}get win(){return this.dom.ownerDocument.defaultView||window}constructor(e={}){var t;this.plugins=[],this.pluginMap=new Map,this.editorAttrs={},this.contentAttrs={},this.bidiCache=[],this.destroyed=!1,this.updateState=2,this.measureScheduled=-1,this.measureRequests=[],this.contentDOM=document.createElement("div"),this.scrollDOM=document.createElement("div"),this.scrollDOM.tabIndex=-1,this.scrollDOM.className="cm-scroller",this.scrollDOM.appendChild(this.contentDOM),this.announceDOM=document.createElement("div"),this.announceDOM.className="cm-announced",this.announceDOM.setAttribute("aria-live","polite"),this.dom=document.createElement("div"),this.dom.appendChild(this.announceDOM),this.dom.appendChild(this.scrollDOM),e.parent&&e.parent.appendChild(this.dom);let{dispatch:i}=e;this.dispatchTransactions=e.dispatchTransactions||i&&(s=>s.forEach(r=>i(r,this)))||(s=>this.update(s)),this.dispatch=this.dispatch.bind(this),this._root=e.root||xd(e.parent)||document,this.viewState=new as(this,e.state||W.create(e)),e.scrollTo&&e.scrollTo.is(Nn)&&(this.viewState.scrollTarget=e.scrollTo.value.clip(this.viewState.state)),this.plugins=this.state.facet(ri).map(s=>new Vi(s));for(let s of this.plugins)s.update(this);this.observer=new wo(this),this.inputState=new oo(this),this.inputState.ensureHandlers(this.plugins),this.docView=new ns(this),this.mountStyles(),this.updateAttrs(),this.updateState=0,this.requestMeasure(),!((t=document.fonts)===null||t===void 0)&&t.ready&&document.fonts.ready.then(()=>{this.viewState.mustMeasureContent="refresh",this.requestMeasure()})}dispatch(...e){let t=e.length==1&&e[0]instanceof te?e:e.length==1&&Array.isArray(e[0])?e[0]:[this.state.update(...e)];this.dispatchTransactions(t,this)}update(e){if(this.updateState!=0)throw new Error("Calls to EditorView.update are not allowed while an update is in progress");let t=!1,i=!1,s,r=this.state;for(let u of e){if(u.startState!=r)throw new RangeError("Trying to update state with a transaction that doesn't start from the previous state.");r=u.state}if(this.destroyed){this.viewState.state=r;return}let o=this.hasFocus,l=0,a=null;e.some(u=>u.annotation(ec))?(this.inputState.notifiedFocused=o,l=1):o!=this.inputState.notifiedFocused&&(this.inputState.notifiedFocused=o,a=tc(r,o),a||(l=1));let h=this.observer.delayedAndroidKey,c=null;if(h?(this.observer.clearDelayedAndroidKey(),c=this.observer.readChange(),(c&&!this.state.doc.eq(r.doc)||!this.state.selection.eq(r.selection))&&(c=null)):this.observer.clear(),r.facet(W.phrases)!=this.state.facet(W.phrases))return this.setState(r);s=ts.create(this,r,e),s.flags|=l;let f=this.viewState.scrollTarget;try{this.updateState=2;for(let u of e){if(f&&(f=f.map(u.changes)),u.scrollIntoView){let{main:d}=u.state.selection,{x:p,y:m}=this.state.facet(n.cursorScrollMargin);f=new Wi(d.empty?d:y.cursor(d.head,d.head>d.anchor?-1:1),"nearest","nearest",m,p)}for(let d of u.effects)d.is(Nn)&&(f=d.value.clip(this.state))}this.viewState.update(s,f),this.bidiCache=hs.update(this.bidiCache,s.changes),s.empty||(this.updatePlugins(s),this.inputState.update(s)),t=this.docView.update(s),this.state.facet(Pi)!=this.styleModules&&this.mountStyles(),i=this.updateAttrs(),this.showAnnouncements(e),this.docView.updateSelection(t,e.some(u=>u.isUserEvent("select.pointer")))}finally{this.updateState=0}if(s.startState.facet(zn)!=s.state.facet(zn)&&(this.viewState.mustMeasureContent=!0),(t||i||f||this.viewState.mustEnforceCursorAssoc||this.viewState.mustMeasureContent)&&this.requestMeasure(),t&&this.docViewUpdate(),!s.empty)for(let u of this.state.facet(Ur))try{u(s)}catch(d){he(this.state,d,"update listener")}(a||c)&&Promise.resolve().then(()=>{a&&this.state==a.startState&&this.dispatch(a),c&&!_h(this,c)&&h.force&&ci(this.contentDOM,h.key,h.keyCode)})}setState(e){if(this.updateState!=0)throw new Error("Calls to EditorView.setState are not allowed while an update is in progress");if(this.destroyed){this.viewState.state=e;return}this.updateState=2;let t=this.hasFocus;try{for(let i of this.plugins)i.destroy(this);this.viewState=new as(this,e),this.plugins=e.facet(ri).map(i=>new Vi(i)),this.pluginMap.clear();for(let i of this.plugins)i.update(this);this.docView.destroy(),this.docView=new ns(this),this.inputState.ensureHandlers(this.plugins),this.mountStyles(),this.updateAttrs(),this.bidiCache=[]}finally{this.updateState=0}t&&this.focus(),this.requestMeasure()}updatePlugins(e){let t=e.startState.facet(ri),i=e.state.facet(ri);if(t!=i){let s=[];for(let r of i){let o=t.indexOf(r);if(o<0)s.push(new Vi(r));else{let l=this.plugins[o];l.mustUpdate=e,s.push(l)}}for(let r of this.plugins)r.mustUpdate!=e&&r.destroy(this);this.plugins=s,this.pluginMap.clear()}else for(let s of this.plugins)s.mustUpdate=e;for(let s=0;s<this.plugins.length;s++)this.plugins[s].update(this);t!=i&&this.inputState.ensureHandlers(this.plugins)}docViewUpdate(){for(let e of this.plugins){let t=e.value;if(t&&t.docViewUpdate)try{t.docViewUpdate(this)}catch(i){he(this.state,i,"doc view update listener")}}}measure(e=!0){if(this.destroyed)return;if(this.measureScheduled>-1&&this.win.cancelAnimationFrame(this.measureScheduled),this.observer.delayedAndroidKey){this.measureScheduled=-1,this.requestMeasure();return}this.measureScheduled=0,e&&this.observer.forceFlush();let t=null,i=this.viewState.scrollParent,s=this.viewState.getScrollOffset(),{scrollAnchorPos:r,scrollAnchorHeight:o,scaleY:l}=this.viewState;Math.abs(s-this.viewState.scrollOffset)>1&&(o=-1),this.viewState.scrollAnchorHeight=-1;try{for(let a=0;;a++){if(o<0){if(kh(i||this.win))r=-1,o=this.viewState.heightMap.height/this.viewState.scaleY;else{let p=this.viewState.scrollAnchorAt(s);r=p.from,o=p.top}l=this.viewState.scaleY}this.updateState=1;let h=this.viewState.measure();if(!h&&!this.measureRequests.length&&this.viewState.scrollTarget==null)break;if(a>5){console.warn(this.measureRequests.length?"Measure loop restarted more than 5 times":"Viewport failed to stabilize");break}let c=[];h&4||([this.measureRequests,c]=[c,this.measureRequests]);let f=c.map(p=>{try{return p.read(this)}catch(m){return he(this.state,m),eh}}),u=ts.create(this,this.state,[]),d=!1;u.flags|=h,t?t.flags|=h:t=u,this.updateState=2,u.empty||(this.updatePlugins(u),this.inputState.update(u),this.updateAttrs(),d=this.docView.update(u),d&&this.docViewUpdate());for(let p=0;p<c.length;p++)if(f[p]!=eh)try{let m=c[p];m.write&&m.write(f[p],this)}catch(m){he(this.state,m)}if(d&&this.docView.updateSelection(!0),!u.viewportChanged&&this.measureRequests.length==0){if(this.viewState.editorHeight)if(this.viewState.scrollTarget){this.docView.scrollIntoView(this.viewState.scrollTarget),this.viewState.scrollTarget=null,o=-1;continue}else{let m=(r<0?this.viewState.heightMap.height:this.viewState.lineBlockAt(r).top)/this.viewState.scaleY-o/l;if((m>1||m<-1)&&!(D.ios&&this.inputState.lastIOSMomentumScroll>Date.now()-100)&&(i==this.scrollDOM||this.hasFocus||Math.max(this.inputState.lastWheelEvent,this.inputState.lastTouchTime)>Date.now()-100)){s=s+m,i?r<0?i.scrollTop=i.scrollHeight:i.scrollTop+=m:this.win.scrollBy(0,m),o=-1;continue}}break}}}finally{this.updateState=0,this.measureScheduled=-1}if(t&&!t.empty)for(let a of this.state.facet(Ur))a(t)}get themeClasses(){return yo+" "+(this.state.facet(bo)?sc:nc)+" "+this.state.facet(zn)}updateAttrs(){let e=th(this,Wh,{class:"cm-editor"+(this.hasFocus?" cm-focused ":" ")+this.themeClasses}),t={spellcheck:"false",autocorrect:"off",autocapitalize:"off",writingsuggestions:"false",translate:"no",contenteditable:this.state.facet(at)?"true":"false",class:"cm-content",style:`${D.tabSize}: ${this.state.tabSize}`,role:"textbox","aria-multiline":"true"};this.state.readOnly&&(t["aria-readonly"]="true"),th(this,Ho,t);let i=this.observer.ignore(()=>{let s=Ra(this.contentDOM,this.contentAttrs,t),r=Ra(this.dom,this.editorAttrs,e);return s||r});return this.editorAttrs=e,this.contentAttrs=t,i}showAnnouncements(e){let t=!0;for(let i of e)for(let s of i.effects)if(s.is(n.announce)){t&&(this.announceDOM.textContent=""),t=!1;let r=this.announceDOM.appendChild(document.createElement("div"));r.textContent=s.value}}mountStyles(){this.styleModules=this.state.facet(Pi);let e=this.state.facet(n.cspNonce);Ne.mount(this.root,this.styleModules.concat(Cp).reverse(),e?{nonce:e}:void 0)}readMeasured(){if(this.updateState==2)throw new Error("Reading the editor layout isn't allowed during an update");this.updateState==0&&this.measureScheduled>-1&&this.measure(!1)}requestMeasure(e){if(this.measureScheduled<0&&(this.measureScheduled=this.win.requestAnimationFrame(()=>this.measure())),e){if(this.measureRequests.indexOf(e)>-1)return;if(e.key!=null){for(let t=0;t<this.measureRequests.length;t++)if(this.measureRequests[t].key===e.key){this.measureRequests[t]=e;return}}this.measureRequests.push(e)}}plugin(e){let t=this.pluginMap.get(e);return(t===void 0||t&&t.plugin!=e)&&this.pluginMap.set(e,t=this.plugins.find(i=>i.plugin==e)||null),t&&t.update(this).value}get documentTop(){return this.contentDOM.getBoundingClientRect().top+this.viewState.paddingTop}get documentPadding(){return{top:this.viewState.paddingTop,bottom:this.viewState.paddingBottom}}get scaleX(){return this.viewState.scaleX}get scaleY(){return this.viewState.scaleY}elementAtHeight(e){return this.readMeasured(),this.viewState.elementAtHeight(e)}lineBlockAtHeight(e){return this.readMeasured(),this.viewState.lineBlockAtHeight(e)}get viewportLineBlocks(){return this.viewState.viewportLines}lineBlockAt(e){return this.viewState.lineBlockAt(e)}get contentHeight(){return this.viewState.contentHeight}moveByChar(e,t,i){return Er(this,e,Wa(this,e,t,i))}moveByGroup(e,t){return Er(this,e,Wa(this,e,t,i=>Gd(this,e.head,i)))}visualLineSide(e,t){let i=this.bidiSpans(e),s=this.textDirectionAt(e.from),r=i[t?i.length-1:0];return y.cursor(r.side(t,s)+e.from,r.forward(!t,s)?1:-1)}moveToLineBoundary(e,t,i=!0){return _d(this,e,t,i)}moveVertically(e,t,i){return Er(this,e,Yd(this,e,t,i))}domAtPos(e,t=1){return this.docView.domAtPos(e,t)}posAtDOM(e,t=0){return this.docView.posFromDOM(e,t)}posAtCoords(e,t=!0){this.readMeasured();let i=io(this,e,t);return i&&i.pos}posAndSideAtCoords(e,t=!0){return this.readMeasured(),io(this,e,t)}coordsAtPos(e,t=1){this.readMeasured();let i=this.state.doc.lineAt(e),s=this.bidiSpans(i),r=s[We.find(s,e-i.from,-1,t)];return this.docView.coordsAt(e,t,r.dir==q.RTL)}coordsForChar(e){return this.readMeasured(),this.docView.coordsForChar(e)}get defaultCharacterWidth(){return this.viewState.heightOracle.charWidth}get defaultLineHeight(){return this.viewState.heightOracle.lineHeight}get textDirection(){return this.viewState.defaultTextDirection}textDirectionAt(e){return!this.state.facet(Ih)||e<this.viewport.from||e>this.viewport.to?this.textDirection:(this.readMeasured(),this.docView.textDirectionAt(e))}get lineWrapping(){return this.viewState.heightOracle.lineWrapping}bidiSpans(e){if(e.length>Tp)return Th(e.length);let t=this.textDirectionAt(e.from),i;for(let r of this.bidiCache)if(r.from==e.from&&r.dir==t&&(r.fresh||Mh(r.isolates,i=Na(this,e))))return r.order;i||(i=Na(this,e));let s=Td(e.text,t,i);return this.bidiCache.push(new hs(e.from,e.to,t,i,!0,s)),s}get hasFocus(){var e;return(this.dom.ownerDocument.hasFocus()||D.safari&&((e=this.inputState)===null||e===void 0?void 0:e.lastContextMenu)>Date.now()-3e4)&&this.root.activeElement==this.contentDOM}focus(){this.observer.ignore(()=>{wh(this.contentDOM),this.docView.updateSelection()})}setRoot(e){this._root!=e&&(this._root=e,this.observer.setWindow((e.nodeType==9?e:e.ownerDocument).defaultView||window),this.mountStyles())}destroy(){this.root.activeElement==this.contentDOM&&this.contentDOM.blur();for(let e of this.plugins)e.destroy(this);this.plugins=[],this.inputState.destroy(),this.docView.destroy(),this.dom.remove(),this.observer.destroy(),this.measureScheduled>-1&&this.win.cancelAnimationFrame(this.measureScheduled),this.destroyed=!0}static scrollIntoView(e,t={}){var i,s,r,o;return Nn.of(new Wi(typeof e=="number"?y.cursor(e):e,(i=t.y)!==null&&i!==void 0?i:"nearest",(s=t.x)!==null&&s!==void 0?s:"nearest",(r=t.yMargin)!==null&&r!==void 0?r:5,(o=t.xMargin)!==null&&o!==void 0?o:5))}scrollSnapshot(){let{scrollTop:e,scrollLeft:t}=this.scrollDOM,i=this.viewState.scrollAnchorAt(e);return Nn.of(new Wi(y.cursor(i.from),"start","start",i.top-e,t,!0))}setTabFocusMode(e){e==null?this.inputState.tabFocusMode=this.inputState.tabFocusMode<0?0:-1:typeof e=="boolean"?this.inputState.tabFocusMode=e?0:-1:this.inputState.tabFocusMode!=0&&(this.inputState.tabFocusMode=Date.now()+e)}static domEventHandlers(e){return _.define(()=>({}),{eventHandlers:e})}static domEventObservers(e){return _.define(()=>({}),{eventObservers:e})}static theme(e,t){let i=Ne.newName(),s=[zn.of(i),Pi.of(xo(`.${i}`,e))];return t&&t.dark&&s.push(bo.of(!0)),s}static baseTheme(e){return Ie.lowest(Pi.of(xo("."+yo,e,rc)))}static findFromDOM(e){var t;let i=e.querySelector(".cm-content"),s=i&&J.get(i)||J.get(e);return((t=s?.root)===null||t===void 0?void 0:t.view)||null}};C.styleModule=Pi;C.inputHandler=Rh;C.clipboardInputFilter=No;C.clipboardOutputFilter=Fo;C.scrollHandler=Fh;C.focusChangeEffect=Ph;C.perLineTextDirection=Ih;C.exceptionSink=Eh;C.updateListener=Ur;C.editable=at;C.mouseSelectionStyle=Lh;C.dragMovesSelection=Bh;C.clickAddsSelectionRange=Oh;C.decorations=gs;C.blockWrappers=Vh;C.outerDecorations=Wo;C.atomicRanges=Xi;C.bidiIsolatedRanges=zh;C.cursorScrollMargin=M.define({combine:n=>{let e=5,t=5;for(let i of n)typeof i=="number"?e=t=i:{x:e,y:t}=i;return{x:e,y:t}}});C.scrollMargins=qh;C.darkTheme=bo;C.cspNonce=M.define({combine:n=>n.length?n[0]:""});C.contentAttributes=Ho;C.editorAttributes=Wh;C.lineWrapping=C.contentAttributes.of({class:"cm-lineWrapping"});C.announce=L.define();var Tp=4096,eh={},hs=class n{constructor(e,t,i,s,r,o){this.from=e,this.to=t,this.dir=i,this.isolates=s,this.fresh=r,this.order=o}static update(e,t){if(t.empty&&!e.some(r=>r.fresh))return e;let i=[],s=e.length?e[e.length-1].dir:q.LTR;for(let r=Math.max(0,e.length-10);r<e.length;r++){let o=e[r];o.dir==s&&!t.touchesRange(o.from,o.to)&&i.push(new n(t.mapPos(o.from,1),t.mapPos(o.to,-1),o.dir,o.isolates,!1,o.order))}return i}};function th(n,e,t){for(let i=n.state.facet(e),s=i.length-1;s>=0;s--){let r=i[s],o=typeof r=="function"?r(n):r;o&&Ro(o,t)}return t}var Dp=D.mac?"mac":D.windows?"win":D.linux?"linux":"key";function Op(n,e){let t=n.split(/-(?!$)/),i=t[t.length-1];i=="Space"&&(i=" ");let s,r,o,l;for(let a=0;a<t.length-1;++a){let h=t[a];if(/^(cmd|meta|m)$/i.test(h))l=!0;else if(/^a(lt)?$/i.test(h))s=!0;else if(/^(c|ctrl|control)$/i.test(h))r=!0;else if(/^s(hift)?$/i.test(h))o=!0;else if(/^mod$/i.test(h))e=="mac"?l=!0:r=!0;else throw new Error("Unrecognized modifier name: "+h)}return s&&(i="Alt-"+i),r&&(i="Ctrl-"+i),l&&(i="Meta-"+i),o&&(i="Shift-"+i),i}function qn(n,e,t){return e.altKey&&(n="Alt-"+n),e.ctrlKey&&(n="Ctrl-"+n),e.metaKey&&(n="Meta-"+n),t!==!1&&e.shiftKey&&(n="Shift-"+n),n}var Bp=Ie.default(C.domEventHandlers({keydown(n,e){return ac(oc(e.state),n,e,"editor")}})),bt=M.define({enables:Bp}),ih=new WeakMap;function oc(n){let e=n.facet(bt),t=ih.get(e);return t||ih.set(e,t=Ep(e.reduce((i,s)=>i.concat(s),[]))),t}function lc(n,e,t){return ac(oc(n.state),e,n,t)}var dt=null,Lp=4e3;function Ep(n,e=Dp){let t=Object.create(null),i=Object.create(null),s=(o,l)=>{let a=i[o];if(a==null)i[o]=l;else if(a!=l)throw new Error("Key binding "+o+" is used both as a regular binding and as a multi-stroke prefix")},r=(o,l,a,h,c)=>{var f,u;let d=t[o]||(t[o]=Object.create(null)),p=l.split(/ (?!$)/).map(b=>Op(b,e));for(let b=1;b<p.length;b++){let w=p.slice(0,b).join(" ");s(w,!0),d[w]||(d[w]={preventDefault:!0,stopPropagation:!1,run:[x=>{let B=dt={view:x,prefix:w,scope:o};return setTimeout(()=>{dt==B&&(dt=null)},Lp),!0}]})}let m=p.join(" ");s(m,!1);let g=d[m]||(d[m]={preventDefault:!1,stopPropagation:!1,run:((u=(f=d._any)===null||f===void 0?void 0:f.run)===null||u===void 0?void 0:u.slice())||[]});a&&g.run.push(a),h&&(g.preventDefault=!0),c&&(g.stopPropagation=!0)};for(let o of n){let l=o.scope?o.scope.split(" "):["editor"];if(o.any)for(let h of l){let c=t[h]||(t[h]=Object.create(null));c._any||(c._any={preventDefault:!1,stopPropagation:!1,run:[]});let{any:f}=o;for(let u in c)c[u].run.push(d=>f(d,vo))}let a=o[e]||o.key;if(a)for(let h of l)r(h,a,o.run,o.preventDefault,o.stopPropagation),o.shift&&r(h,"Shift-"+a,o.shift,o.preventDefault,o.stopPropagation)}return t}var vo=null;function ac(n,e,t,i){vo=e;let s=Da(e),r=ae(s,0),o=Me(r)==s.length&&s!=" ",l="",a=!1,h=!1,c=!1;dt&&dt.view==t&&dt.scope==i&&(l=dt.prefix+" ",Xh.indexOf(e.keyCode)<0&&(h=!0,dt=null));let f=new Set,u=g=>{if(g){for(let b of g.run)if(!f.has(b)&&(f.add(b),b(t)))return g.stopPropagation&&(c=!0),!0;g.preventDefault&&(g.stopPropagation&&(c=!0),h=!0)}return!1},d=n[i],p,m;return d&&(u(d[l+qn(s,e,!o)])?a=!0:o&&(e.altKey||e.metaKey||e.ctrlKey)&&!(D.windows&&e.ctrlKey&&e.altKey)&&!(D.mac&&e.altKey&&!(e.ctrlKey||e.metaKey))&&(p=lt[e.keyCode])&&p!=s?(u(d[l+qn(p,e,!0)])||e.shiftKey&&(m=ni[e.keyCode])!=s&&m!=p&&u(d[l+qn(m,e,!1)]))&&(a=!0):o&&e.shiftKey&&u(d[l+qn(s,e,!0)])&&(a=!0),!a&&u(d._any)&&(a=!0)),h&&(a=!0),a&&c&&e.stopPropagation(),vo=null,a}var Nt=class n{constructor(e,t,i,s,r){this.className=e,this.left=t,this.top=i,this.width=s,this.height=r}draw(){let e=document.createElement("div");return e.className=this.className,this.adjust(e),e}update(e,t){return t.className!=this.className?!1:(this.adjust(e),!0)}adjust(e){e.style.left=this.left+"px",e.style.top=this.top+"px",this.width!=null&&(e.style.width=this.width+"px"),e.style.height=this.height+"px"}eq(e){return this.left==e.left&&this.top==e.top&&this.width==e.width&&this.height==e.height&&this.className==e.className}static forRange(e,t,i){if(i.empty){let s=e.coordsAtPos(i.head,i.assoc||1);if(!s)return[];let r=hc(e);return[new n(t,s.left-r.left,s.top-r.top,null,s.bottom-s.top)]}else return Rp(e,t,i)}};function hc(n){let e=n.scrollDOM.getBoundingClientRect();return{left:(n.textDirection==q.LTR?e.left:e.right-n.scrollDOM.clientWidth*n.scaleX)-n.scrollDOM.scrollLeft*n.scaleX,top:e.top-n.scrollDOM.scrollTop*n.scaleY}}function nh(n,e,t,i){let s=n.coordsAtPos(e,t*2);if(!s)return i;let r=n.dom.getBoundingClientRect(),o=(s.top+s.bottom)/2,l=n.posAtCoords({x:r.left+1,y:o}),a=n.posAtCoords({x:r.right-1,y:o});return l==null||a==null?i:{from:Math.max(i.from,Math.min(l,a)),to:Math.min(i.to,Math.max(l,a))}}function Rp(n,e,t){if(t.to<=n.viewport.from||t.from>=n.viewport.to)return[];let i=Math.max(t.from,n.viewport.from),s=Math.min(t.to,n.viewport.to),r=n.textDirection==q.LTR,o=n.contentDOM,l=o.getBoundingClientRect(),a=hc(n),h=o.querySelector(".cm-line"),c=h&&window.getComputedStyle(h),f=l.left+(c?parseInt(c.paddingLeft)+Math.min(0,parseInt(c.textIndent)):0),u=l.right-(c?parseInt(c.paddingRight):0),d=to(n,i,1),p=to(n,s,-1),m=d.type==ce.Text?d:null,g=p.type==ce.Text?p:null;if(m&&(n.lineWrapping||d.widgetLineBreaks)&&(m=nh(n,i,1,m)),g&&(n.lineWrapping||p.widgetLineBreaks)&&(g=nh(n,s,-1,g)),m&&g&&m.from==g.from&&m.to==g.to)return w(x(t.from,t.to,m));{let v=m?x(t.from,null,m):B(d,!1),S=g?x(null,t.to,g):B(p,!0),A=[];return(m||d).to<(g||p).from-(m&&g?1:0)||d.widgetLineBreaks>1&&v.bottom+n.defaultLineHeight/2<S.top?A.push(b(f,v.bottom,u,S.top)):v.bottom<S.top&&n.elementAtHeight((v.bottom+S.top)/2).type==ce.Text&&(v.bottom=S.top=(v.bottom+S.top)/2),w(v).concat(A).concat(w(S))}function b(v,S,A,R){return new Nt(e,v-a.left,S-a.top,Math.max(0,A-v),R-S)}function w({top:v,bottom:S,horizontal:A}){let R=[];for(let F=0;F<A.length;F+=2)R.push(b(A[F],v,A[F+1],S));return R}function x(v,S,A){let R=1e9,F=-1e9,j=[];function I(z,G,pe,Ce,Xe){let oe=n.coordsAtPos(z,z==A.to?-2:2),Ee=n.coordsAtPos(pe,pe==A.from?2:-2);!oe||!Ee||(R=Math.min(oe.top,Ee.top,R),F=Math.max(oe.bottom,Ee.bottom,F),Xe==q.LTR?j.push(r&&G?f:oe.left,r&&Ce?u:Ee.right):j.push(!r&&Ce?f:Ee.left,!r&&G?u:oe.right))}let E=v??A.from,K=S??A.to;for(let z of n.visibleRanges)if(z.to>E&&z.from<K)for(let G=Math.max(z.from,E),pe=Math.min(z.to,K);;){let Ce=n.state.doc.lineAt(G);for(let Xe of n.bidiSpans(Ce)){let oe=Xe.from+Ce.from,Ee=Xe.to+Ce.from;if(oe>=pe)break;Ee>G&&I(Math.max(oe,G),v==null&&oe<=E,Math.min(Ee,pe),S==null&&Ee>=K,Xe.dir)}if(G=Ce.to+1,G>=pe)break}return j.length==0&&I(E,v==null,K,S==null,n.textDirection),{top:R,bottom:F,horizontal:j}}function B(v,S){let A=l.top+(S?v.top:v.bottom);return{top:A,bottom:A,horizontal:[]}}}function Pp(n,e){return n.constructor==e.constructor&&n.eq(e)}var So=class{constructor(e,t){this.view=e,this.layer=t,this.drawn=[],this.scaleX=1,this.scaleY=1,this.measureReq={read:this.measure.bind(this),write:this.draw.bind(this)},this.dom=e.scrollDOM.appendChild(document.createElement("div")),this.dom.classList.add("cm-layer"),t.above&&this.dom.classList.add("cm-layer-above"),t.class&&this.dom.classList.add(t.class),this.scale(),this.dom.setAttribute("aria-hidden","true"),this.setOrder(e.state),e.requestMeasure(this.measureReq),t.mount&&t.mount(this.dom,e)}update(e){e.startState.facet(_n)!=e.state.facet(_n)&&this.setOrder(e.state),(this.layer.update(e,this.dom)||e.geometryChanged)&&(this.scale(),e.view.requestMeasure(this.measureReq))}docViewUpdate(e){this.layer.updateOnDocViewUpdate!==!1&&e.requestMeasure(this.measureReq)}setOrder(e){let t=0,i=e.facet(_n);for(;t<i.length&&i[t]!=this.layer;)t++;this.dom.style.zIndex=String((this.layer.above?150:-1)-t)}measure(){return this.layer.markers(this.view)}scale(){let{scaleX:e,scaleY:t}=this.view;(e!=this.scaleX||t!=this.scaleY)&&(this.scaleX=e,this.scaleY=t,this.dom.style.transform=`scale(${1/e}, ${1/t})`)}draw(e){if(e.length!=this.drawn.length||e.some((t,i)=>!Pp(t,this.drawn[i]))){let t=this.dom.firstChild,i=0;for(let s of e)s.update&&t&&s.constructor&&this.drawn[i].constructor&&s.update(t,this.drawn[i])?(t=t.nextSibling,i++):this.dom.insertBefore(s.draw(),t);for(;t;){let s=t.nextSibling;t.remove(),t=s}this.drawn=e,D.webkit&&(this.dom.style.display=this.dom.firstChild?"":"none")}}destroy(){this.layer.destroy&&this.layer.destroy(this.dom,this.view),this.dom.remove()}},_n=M.define();function cc(n){return[_.define(e=>new So(e,n)),_n.of(n)]}var gi=M.define({combine(n){return ue(n,{cursorBlinkRate:1200,drawRangeCursor:!0,iosSelectionHandles:!0},{cursorBlinkRate:(e,t)=>Math.min(e,t),drawRangeCursor:(e,t)=>e||t})}});function fc(n={}){return[gi.of(n),Ip,Np,Hp,Nh.of(!0)]}function uc(n){return n.startState.facet(gi)!=n.state.facet(gi)}var Ip=cc({above:!0,markers(n){let{state:e}=n,t=e.facet(gi),i=[];for(let s of e.selection.ranges){let r=s==e.selection.main;if(s.empty||t.drawRangeCursor&&!(r&&D.ios&&t.iosSelectionHandles)){let o=r?"cm-cursor cm-cursor-primary":"cm-cursor cm-cursor-secondary",l=s.empty?s:y.cursor(s.head,s.assoc);for(let a of Nt.forRange(n,o,l))i.push(a)}}return i},update(n,e){n.transactions.some(i=>i.selection)&&(e.style.animationName=e.style.animationName=="cm-blink"?"cm-blink2":"cm-blink");let t=uc(n);return t&&sh(n.state,e),n.docChanged||n.selectionSet||t},mount(n,e){sh(e.state,n)},class:"cm-cursorLayer"});function sh(n,e){e.style.animationDuration=n.facet(gi).cursorBlinkRate+"ms"}var Np=cc({above:!1,markers(n){let e=[],{main:t,ranges:i}=n.state.selection;for(let s of i)if(!s.empty)for(let r of Nt.forRange(n,"cm-selectionBackground",s))e.push(r);if(D.ios&&!t.empty&&n.state.facet(gi).iosSelectionHandles){for(let s of Nt.forRange(n,"cm-selectionHandle cm-selectionHandle-start",y.cursor(t.from,1)))e.push(s);for(let s of Nt.forRange(n,"cm-selectionHandle cm-selectionHandle-end",y.cursor(t.to,1)))e.push(s)}return e},update(n,e){return n.docChanged||n.selectionSet||n.viewportChanged||uc(n)},class:"cm-selectionLayer"}),Fp=D.gecko&&D.gecko_version==153?"#ffffff01":"transparent",Hp=Ie.highest(C.theme({".cm-line":{"& ::selection, &::selection":{backgroundColor:`${Fp} !important`},caretColor:"transparent !important"},".cm-content":{caretColor:"transparent !important","& :focus":{caretColor:"initial !important","&::selection, & ::selection":{backgroundColor:"Highlight !important"}}}})),dc=L.define({map(n,e){return n==null?null:e.mapPos(n)}}),Ni=Y.define({create(){return null},update(n,e){return n!=null&&(n=e.changes.mapPos(n)),e.effects.reduce((t,i)=>i.is(dc)?i.value:t,n)}}),Wp=_.fromClass(class{constructor(n){this.view=n,this.cursor=null,this.measureReq={read:this.readPos.bind(this),write:this.drawCursor.bind(this)}}update(n){var e;let t=n.state.field(Ni);t==null?this.cursor!=null&&((e=this.cursor)===null||e===void 0||e.remove(),this.cursor=null):(this.cursor||(this.cursor=this.view.scrollDOM.appendChild(document.createElement("div")),this.cursor.className="cm-dropCursor"),(n.startState.field(Ni)!=t||n.docChanged||n.geometryChanged)&&this.view.requestMeasure(this.measureReq))}readPos(){let{view:n}=this,e=n.state.field(Ni),t=e!=null&&n.coordsAtPos(e);if(!t)return null;let i=n.scrollDOM.getBoundingClientRect();return{left:t.left-i.left+n.scrollDOM.scrollLeft*n.scaleX,top:t.top-i.top+n.scrollDOM.scrollTop*n.scaleY,height:t.bottom-t.top}}drawCursor(n){if(this.cursor){let{scaleX:e,scaleY:t}=this.view;n?(this.cursor.style.left=n.left/e+"px",this.cursor.style.top=n.top/t+"px",this.cursor.style.height=n.height/t+"px"):this.cursor.style.left="-100000px"}}destroy(){this.cursor&&this.cursor.remove()}setDropPos(n){this.view.state.field(Ni)!=n&&this.view.dispatch({effects:dc.of(n)})}},{eventObservers:{dragover(n){this.setDropPos(this.view.posAtCoords({x:n.clientX,y:n.clientY}))},dragleave(n){(n.target==this.view.contentDOM||!this.view.contentDOM.contains(n.relatedTarget))&&this.setDropPos(null)},dragend(){this.setDropPos(null)},drop(){this.setDropPos(null)}}});function pc(){return[Ni,Wp]}function rh(n,e,t,i,s){e.lastIndex=0;for(let r=n.iterRange(t,i),o=t,l;!r.next().done;o+=r.value.length)if(!r.lineBreak)for(;l=e.exec(r.value);)s(o+l.index,l)}function Vp(n,e){let t=n.visibleRanges;if(t.length==1&&t[0].from==n.viewport.from&&t[0].to==n.viewport.to)return t;let i=[];for(let{from:s,to:r}of t)s=Math.max(n.state.doc.lineAt(s).from,s-e),r=Math.min(n.state.doc.lineAt(r).to,r+e),i.length&&i[i.length-1].to>=s?i[i.length-1].to=r:i.push({from:s,to:r});return i}var Co=class{constructor(e){let{regexp:t,decoration:i,decorate:s,boundary:r,maxLength:o=1e3}=e;if(!t.global)throw new RangeError("The regular expression given to MatchDecorator should have its 'g' flag set");if(this.regexp=t,s)this.addMatch=(l,a,h,c)=>s(c,h,h+l[0].length,l,a);else if(typeof i=="function")this.addMatch=(l,a,h,c)=>{let f=i(l,a,h);f&&c(h,h+l[0].length,f)};else if(i)this.addMatch=(l,a,h,c)=>c(h,h+l[0].length,i);else throw new RangeError("Either 'decorate' or 'decoration' should be provided to MatchDecorator");this.boundary=r,this.maxLength=o}createDeco(e){let t=new le,i=t.add.bind(t);for(let{from:s,to:r}of Vp(e,this.maxLength))rh(e.state.doc,this.regexp,s,r,(o,l)=>this.addMatch(l,e,o,i));return t.finish()}updateDeco(e,t){let i=1e9,s=-1;return e.docChanged&&e.changes.iterChanges((r,o,l,a)=>{a>=e.view.viewport.from&&l<=e.view.viewport.to&&(i=Math.min(l,i),s=Math.max(a,s))}),e.viewportMoved||s-i>1e3?this.createDeco(e.view):s>-1?this.updateRange(e.view,t.map(e.changes),i,s):t}updateRange(e,t,i,s){for(let r of e.visibleRanges){let o=Math.max(r.from,i),l=Math.min(r.to,s);if(l>=o){let a=e.state.doc.lineAt(o),h=a.to<l?e.state.doc.lineAt(l):a,c=Math.max(r.from,a.from),f=Math.min(r.to,h.to);if(this.boundary){for(;o>a.from;o--)if(this.boundary.test(a.text[o-1-a.from])){c=o;break}for(;l<h.to;l++)if(this.boundary.test(h.text[l-h.from])){f=l;break}}let u=[],d,p=(m,g,b)=>u.push(b.range(m,g));if(a==h)for(this.regexp.lastIndex=c-a.from;(d=this.regexp.exec(a.text))&&d.index<f-a.from;)this.addMatch(d,e,d.index+a.from,p);else rh(e.state.doc,this.regexp,c,f,(m,g)=>this.addMatch(g,e,m,p));t=t.update({filterFrom:c,filterTo:f,filter:(m,g)=>m<c||g>f,add:u})}}return t}},Ao=/x/.unicode!=null?"gu":"g",zp=new RegExp(`[\0-\b
-\x7F-\x9F\xAD\u061C\u200B\u200E\u200F\u2028\u2029\u202D\u202E\u2066\u2067\u2069\uFEFF\uFFF9-\uFFFC]`,Ao),qp={0:"null",7:"bell",8:"backspace",10:"newline",11:"vertical tab",13:"carriage return",27:"escape",8203:"zero width space",8204:"zero width non-joiner",8205:"zero width joiner",8206:"left-to-right mark",8207:"right-to-left mark",8232:"line separator",8237:"left-to-right override",8238:"right-to-left override",8294:"left-to-right isolate",8295:"right-to-left isolate",8297:"pop directional isolate",8233:"paragraph separator",65279:"zero width no-break space",65532:"object replacement"},Pr=null;function Kp(){var n;if(Pr==null&&typeof document<"u"&&document.body){let e=document.body.style;Pr=((n=e.tabSize)!==null&&n!==void 0?n:e.MozTabSize)!=null}return Pr||!1}var Gn=M.define({combine(n){let e=ue(n,{render:null,specialChars:zp,addSpecialChars:null});return(e.replaceTabs=!Kp())&&(e.specialChars=new RegExp("	|"+e.specialChars.source,Ao)),e.addSpecialChars&&(e.specialChars=new RegExp(e.specialChars.source+"|"+e.addSpecialChars.source,Ao)),e}});function mc(n={}){return[Gn.of(n),$p()]}var oh=null;function $p(){return oh||(oh=_.fromClass(class{constructor(n){this.view=n,this.decorations=O.none,this.decorationCache=Object.create(null),this.decorator=this.makeDecorator(n.state.facet(Gn)),this.decorations=this.decorator.createDeco(n)}makeDecorator(n){return new Co({regexp:n.specialChars,decoration:(e,t,i)=>{let{doc:s}=t.state,r=ae(e[0],0);if(r==9){let o=s.lineAt(i),l=t.state.tabSize,a=ot(o.text,l,i-o.from);return O.replace({widget:new To((l-a%l)*this.view.defaultCharacterWidth/this.view.scaleX)})}return this.decorationCache[r]||(this.decorationCache[r]=O.replace({widget:new Mo(n,r)}))},boundary:n.replaceTabs?void 0:/[^]/})}update(n){let e=n.state.facet(Gn);n.startState.facet(Gn)!=e?(this.decorator=this.makeDecorator(e),this.decorations=this.decorator.createDeco(n.view)):this.decorations=this.decorator.updateDeco(n,this.decorations)}},{decorations:n=>n.decorations}))}var jp="\u2022";function Up(n){return n>=32?jp:n==10?"\u2424":String.fromCharCode(9216+n)}var Mo=class extends be{constructor(e,t){super(),this.options=e,this.code=t}eq(e){return e.code==this.code}toDOM(e){let t=Up(this.code),i=e.state.phrase("Control character")+" "+(qp[this.code]||"0x"+this.code.toString(16)),s=this.options.render&&this.options.render(this.code,i,t);if(s)return s;let r=document.createElement("span");return r.textContent=t,r.title=i,r.setAttribute("aria-label",i),r.className="cm-specialChar",r}ignoreEvent(){return!1}},To=class extends be{constructor(e){super(),this.width=e}eq(e){return e.width==this.width}toDOM(){let e=document.createElement("span");return e.textContent="	",e.className="cm-tab",e.style.width=this.width+"px",e}ignoreEvent(){return!1}};function gc(){return Gp}var _p=O.line({class:"cm-activeLine"}),Gp=_.fromClass(class{constructor(n){this.decorations=this.getDeco(n)}update(n){(n.docChanged||n.selectionSet)&&(this.decorations=this.getDeco(n.view))}getDeco(n){let e=-1,t=[];for(let i of n.state.selection.ranges){let s=n.lineBlockAt(i.head);s.from>e&&(t.push(_p.range(s.from)),e=s.from)}return O.set(t)}},{decorations:n=>n.decorations});var Do=2e3;function Yp(n,e,t){let i=Math.min(e.line,t.line),s=Math.max(e.line,t.line),r=[];if(e.off>Do||t.off>Do||e.col<0||t.col<0){let o=Math.min(e.off,t.off),l=Math.max(e.off,t.off);for(let a=i;a<=s;a++){let h=n.doc.line(a);h.length<=l&&r.push(y.range(h.from+o,h.to+l))}}else{let o=Math.min(e.col,t.col),l=Math.max(e.col,t.col);for(let a=i;a<=s;a++){let h=n.doc.line(a),c=Pn(h.text,o,n.tabSize,!0);if(c<0)r.push(y.cursor(h.to));else{let f=Pn(h.text,l,n.tabSize);r.push(y.range(h.from+c,h.from+f))}}}return r}function Xp(n,e){let t=n.coordsAtPos(n.viewport.from);return t?Math.round(Math.abs((t.left-e)/n.defaultCharacterWidth)):-1}function lh(n,e){let t=n.posAtCoords({x:e.clientX,y:e.clientY},!1),i=n.state.doc.lineAt(t),s=t-i.from,r=s>Do?-1:s==i.length?Xp(n,e.clientX):ot(i.text,n.state.tabSize,t-i.from);return{line:i.number,col:r,off:s}}function Jp(n,e){let t=lh(n,e),i=n.state.selection;return t?{update(s){if(s.docChanged){let r=s.changes.mapPos(s.startState.doc.line(t.line).from),o=s.state.doc.lineAt(r);t={line:o.number,col:t.col,off:Math.min(t.off,o.length)},i=i.map(s.changes)}},get(s,r,o){let l=lh(n,s);if(!l)return i;let a=Yp(n.state,t,l);return a.length?o?y.create(a.concat(i.ranges)):y.create(a):i}}:null}function bc(n){let e=n?.eventFilter||(t=>t.altKey&&t.button==0);return C.mouseSelectionStyle.of((t,i)=>e(i)?Jp(t,i):null)}var Qp={Alt:[18,n=>!!n.altKey],Control:[17,n=>!!n.ctrlKey],Shift:[16,n=>!!n.shiftKey],Meta:[91,n=>!!n.metaKey]},Zp={style:"cursor: crosshair"};function yc(n={}){let[e,t]=Qp[n.key||"Alt"],i=_.fromClass(class{constructor(s){this.view=s,this.isDown=!1}set(s){this.isDown!=s&&(this.isDown=s,this.view.update([]))}},{eventObservers:{keydown(s){this.set(s.keyCode==e||t(s))},keyup(s){(s.keyCode==e||!t(s))&&this.set(!1)},mousemove(s){this.set(t(s))}}});return[i,C.contentAttributes.of(s=>{var r;return!((r=s.plugin(i))===null||r===void 0)&&r.isDown?Zp:null})]}var Kn="-10000px",cs=class{constructor(e,t,i,s){this.facet=t,this.createTooltipView=i,this.removeTooltipView=s,this.input=e.state.facet(t),this.tooltips=this.input.filter(o=>o);let r=null;this.tooltipViews=this.tooltips.map(o=>r=i(o,r))}update(e,t){var i;let s=e.state.facet(this.facet),r=s.filter(a=>a);if(s===this.input){for(let a of this.tooltipViews)a.update&&a.update(e);return!1}let o=[],l=t?[]:null;for(let a=0;a<r.length;a++){let h=r[a],c=-1;if(h){for(let f=0;f<this.tooltips.length;f++){let u=this.tooltips[f];u&&u.create==h.create&&(c=f)}if(c<0)o[a]=this.createTooltipView(h,a?o[a-1]:null),l&&(l[a]=!!h.above);else{let f=o[a]=this.tooltipViews[c];l&&(l[a]=t[c]),f.update&&f.update(e)}}}for(let a of this.tooltipViews)o.indexOf(a)<0&&(this.removeTooltipView(a),(i=a.destroy)===null||i===void 0||i.call(a));return t&&(l.forEach((a,h)=>t[h]=a),t.length=l.length),this.input=s,this.tooltips=r,this.tooltipViews=o,!0}};function em(n){let e=n.dom.ownerDocument.documentElement;return{top:0,left:0,bottom:e.clientHeight,right:e.clientWidth}}var Ir=M.define({combine:n=>{var e,t,i;return{position:D.ios?"absolute":((e=n.find(s=>s.position))===null||e===void 0?void 0:e.position)||"fixed",parent:((t=n.find(s=>s.parent))===null||t===void 0?void 0:t.parent)||null,tooltipSpace:((i=n.find(s=>s.tooltipSpace))===null||i===void 0?void 0:i.tooltipSpace)||em}}}),ah=new WeakMap,qo=_.fromClass(class{constructor(n){this.view=n,this.above=[],this.inView=!0,this.madeAbsolute=!1,this.lastTransaction=0,this.measureTimeout=-1;let e=n.state.facet(Ir);this.position=e.position,this.parent=e.parent,this.classes=n.themeClasses,this.createContainer(),this.measureReq={read:this.readMeasure.bind(this),write:this.writeMeasure.bind(this),key:this},this.resizeObserver=typeof ResizeObserver=="function"?new ResizeObserver(()=>this.measureSoon()):null,this.manager=new cs(n,Ji,(t,i)=>this.createTooltip(t,i),t=>{this.resizeObserver&&this.resizeObserver.unobserve(t.dom),t.dom.remove()}),this.above=this.manager.tooltips.map(t=>!!t.above),this.intersectionObserver=typeof IntersectionObserver=="function"?new IntersectionObserver(t=>{Date.now()>this.lastTransaction-50&&t.length>0&&t[t.length-1].intersectionRatio<1&&this.measureSoon()},{threshold:[1]}):null,this.observeIntersection(),n.win.addEventListener("resize",this.measureSoon=this.measureSoon.bind(this)),this.maybeMeasure()}createContainer(){this.parent?(this.container=document.createElement("div"),this.container.style.position="relative",this.container.className=this.view.themeClasses,this.parent.appendChild(this.container)):this.container=this.view.dom}observeIntersection(){if(this.intersectionObserver){this.intersectionObserver.disconnect();for(let n of this.manager.tooltipViews)this.intersectionObserver.observe(n.dom)}}measureSoon(){this.measureTimeout<0&&(this.measureTimeout=setTimeout(()=>{this.measureTimeout=-1,this.maybeMeasure()},50))}update(n){n.transactions.length&&(this.lastTransaction=Date.now());let e=this.manager.update(n,this.above);e&&this.observeIntersection();let t=e||n.geometryChanged,i=n.state.facet(Ir);if(i.position!=this.position&&!this.madeAbsolute){this.position=i.position;for(let s of this.manager.tooltipViews)s.dom.style.position=this.position;t=!0}if(i.parent!=this.parent){this.parent&&this.container.remove(),this.parent=i.parent,this.createContainer();for(let s of this.manager.tooltipViews)this.container.appendChild(s.dom);t=!0}else this.parent&&this.view.themeClasses!=this.classes&&(this.classes=this.container.className=this.view.themeClasses);t&&this.maybeMeasure()}createTooltip(n,e){let t=n.create(this.view),i=e?e.dom:null;if(t.dom.classList.add("cm-tooltip"),n.arrow&&!t.dom.querySelector(".cm-tooltip > .cm-tooltip-arrow")){let s=document.createElement("div");s.className="cm-tooltip-arrow",t.dom.appendChild(s)}return t.dom.style.position=this.position,t.dom.style.top=Kn,t.dom.style.left="0px",this.container.insertBefore(t.dom,i),t.mount&&t.mount(this.view),this.resizeObserver&&this.resizeObserver.observe(t.dom),t}destroy(){var n,e,t;this.view.win.removeEventListener("resize",this.measureSoon);for(let i of this.manager.tooltipViews)i.dom.remove(),(n=i.destroy)===null||n===void 0||n.call(i);this.parent&&this.container.remove(),(e=this.resizeObserver)===null||e===void 0||e.disconnect(),(t=this.intersectionObserver)===null||t===void 0||t.disconnect(),clearTimeout(this.measureTimeout)}readMeasure(){let n=1,e=1,t=!1;if(this.position=="fixed"&&this.manager.tooltipViews.length){let{dom:r}=this.manager.tooltipViews[0];if(D.safari){let o=r.getBoundingClientRect();t=Math.abs(o.top+1e4)>1||Math.abs(o.left)>1}else t=!!r.offsetParent&&r.offsetParent!=this.container.ownerDocument.body}if(t||this.position=="absolute")if(this.parent){let r=this.parent.getBoundingClientRect();r.width&&r.height&&(n=r.width/this.parent.offsetWidth,e=r.height/this.parent.offsetHeight)}else({scaleX:n,scaleY:e}=this.view.viewState);let i=this.view.scrollDOM.getBoundingClientRect(),s=Vo(this.view);return{visible:{left:i.left+s.left,top:i.top+s.top,right:i.right-s.right,bottom:i.bottom-s.bottom},parent:this.parent?this.container.getBoundingClientRect():this.view.dom.getBoundingClientRect(),pos:this.manager.tooltips.map((r,o)=>{let l=this.manager.tooltipViews[o];return l.getCoords?l.getCoords(r.pos):this.view.coordsAtPos(r.pos)}),size:this.manager.tooltipViews.map(({dom:r})=>r.getBoundingClientRect()),space:this.view.state.facet(Ir).tooltipSpace(this.view),scaleX:n,scaleY:e,makeAbsolute:t}}writeMeasure(n){var e;if(n.makeAbsolute){this.madeAbsolute=!0,this.position="absolute";for(let l of this.manager.tooltipViews)l.dom.style.position="absolute"}let{visible:t,space:i,scaleX:s,scaleY:r}=n,o=[];for(let l=0;l<this.manager.tooltips.length;l++){let a=this.manager.tooltips[l],h=this.manager.tooltipViews[l],{dom:c}=h,f=n.pos[l],u=n.size[l];if(!f||a.clip!==!1&&(f.bottom<=Math.max(t.top,i.top)||f.top>=Math.min(t.bottom,i.bottom)||f.right<Math.max(t.left,i.left)-.1||f.left>Math.min(t.right,i.right)+.1)){c.style.top=Kn;continue}let d=a.arrow?h.dom.querySelector(".cm-tooltip-arrow"):null,p=d?7:0,m=u.right-u.left,g=(e=ah.get(h))!==null&&e!==void 0?e:u.bottom-u.top,b=h.offset||im,w=this.view.textDirection==q.LTR,x=u.width>i.right-i.left?w?i.left:i.right-u.width:w?Math.max(i.left,Math.min(f.left-(d?14:0)+b.x,i.right-m)):Math.min(Math.max(i.left,f.left-m+(d?14:0)-b.x),i.right-m),B=this.above[l];!a.strictSide&&(B?f.top-g-p-b.y<i.top:f.bottom+g+p+b.y>i.bottom)&&B==i.bottom-f.bottom>f.top-i.top&&(B=this.above[l]=!B);let v=(B?f.top-i.top:i.bottom-f.bottom)-p;if(v<g&&h.resize!==!1){if(v<this.view.defaultLineHeight){c.style.top=Kn;continue}ah.set(h,g),c.style.height=(g=v)/r+"px"}else c.style.height&&(c.style.height="");let S=B?f.top-g-p-b.y:f.bottom+p+b.y,A=x+m;if(h.overlap!==!0)for(let R of o)R.left<A&&R.right>x&&R.top<S+g&&R.bottom>S&&(S=B?R.top-g-2-p:R.bottom+p+2);if(this.position=="absolute"?(c.style.top=(S-n.parent.top)/r+"px",hh(c,(x-n.parent.left)/s)):(c.style.top=S/r+"px",hh(c,x/s)),d){let R=f.left+(w?b.x:-b.x)-(x+14-7);d.style.left=R/s+"px"}h.overlap!==!0&&o.push({left:x,top:S,right:A,bottom:S+g}),c.classList.toggle("cm-tooltip-above",B),c.classList.toggle("cm-tooltip-below",!B),h.positioned&&h.positioned(n.space)}}maybeMeasure(){if(this.manager.tooltips.length&&(this.view.inView&&this.view.requestMeasure(this.measureReq),this.inView!=this.view.inView&&(this.inView=this.view.inView,!this.inView)))for(let n of this.manager.tooltipViews)n.dom.style.top=Kn}},{eventObservers:{scroll(){this.maybeMeasure()}}});function hh(n,e){let t=parseInt(n.style.left,10);(isNaN(t)||Math.abs(e-t)>1)&&(n.style.left=e+"px")}var tm=C.baseTheme({".cm-tooltip":{zIndex:500,boxSizing:"border-box"},"&light .cm-tooltip":{border:"1px solid #bbb",backgroundColor:"#f5f5f5"},"&light .cm-tooltip-section:not(:first-child)":{borderTop:"1px solid #bbb"},"&dark .cm-tooltip":{backgroundColor:"#333338",color:"white"},".cm-tooltip-arrow":{height:"7px",width:"14px",position:"absolute",zIndex:-1,overflow:"hidden","&:before, &:after":{content:"''",position:"absolute",width:0,height:0,borderLeft:"7px solid transparent",borderRight:"7px solid transparent"},".cm-tooltip-above &":{bottom:"-7px","&:before":{borderTop:"7px solid #bbb"},"&:after":{borderTop:"7px solid #f5f5f5",bottom:"1px"}},".cm-tooltip-below &":{top:"-7px","&:before":{borderBottom:"7px solid #bbb"},"&:after":{borderBottom:"7px solid #f5f5f5",top:"1px"}}},"&dark .cm-tooltip .cm-tooltip-arrow":{"&:before":{borderTopColor:"#333338",borderBottomColor:"#333338"},"&:after":{borderTopColor:"transparent",borderBottomColor:"transparent"}}}),im={x:0,y:0},Ji=M.define({enables:[qo,tm]}),fs=M.define({combine:n=>n.reduce((e,t)=>e.concat(t),[])}),us=class n{static create(e){return new n(e)}constructor(e){this.view=e,this.mounted=!1,this.dom=document.createElement("div"),this.dom.classList.add("cm-tooltip-hover"),this.manager=new cs(e,fs,(t,i)=>this.createHostedView(t,i),t=>t.dom.remove())}createHostedView(e,t){let i=e.create(this.view);return i.dom.classList.add("cm-tooltip-section"),this.dom.insertBefore(i.dom,t?t.dom.nextSibling:this.dom.firstChild),this.mounted&&i.mount&&i.mount(this.view),i}mount(e){for(let t of this.manager.tooltipViews)t.mount&&t.mount(e);this.mounted=!0}positioned(e){for(let t of this.manager.tooltipViews)t.positioned&&t.positioned(e)}update(e){this.manager.update(e)}destroy(){var e;for(let t of this.manager.tooltipViews)(e=t.destroy)===null||e===void 0||e.call(t)}passProp(e){let t;for(let i of this.manager.tooltipViews){let s=i[e];if(s!==void 0){if(t===void 0)t=s;else if(t!==s)return}}return t}get offset(){return this.passProp("offset")}get getCoords(){return this.passProp("getCoords")}get overlap(){return this.passProp("overlap")}get resize(){return this.passProp("resize")}},nm=Ji.compute([fs],n=>{let e=n.facet(fs);return e.length===0?null:{pos:Math.min(...e.map(t=>t.pos)),end:Math.max(...e.map(t=>{var i;return(i=t.end)!==null&&i!==void 0?i:t.pos})),create:us.create,above:e[0].above,arrow:e.some(t=>t.arrow)}}),xc=M.define(),Oo=class{constructor(e,t,i,s,r,o){this.view=e,this.source=t,this.field=i,this.locked=s,this.setHover=r,this.hoverTime=o,this.hoverTimeout=-1,this.restartTimeout=-1,this.pending=null,this.lastMove={x:0,y:0,target:e.dom,time:0},this.checkHover=this.checkHover.bind(this),e.dom.addEventListener("mouseleave",this.mouseleave=this.mouseleave.bind(this)),e.dom.addEventListener("mousemove",this.mousemove=this.mousemove.bind(this))}update(e){this.pending&&(this.pending=null,clearTimeout(this.restartTimeout),this.restartTimeout=setTimeout(()=>this.startHover(),20))}get active(){return this.view.state.field(this.field)}checkHover(){if(this.hoverTimeout=-1,this.active.length)return;let e=Date.now()-this.lastMove.time;e<this.hoverTime?this.hoverTimeout=setTimeout(this.checkHover,this.hoverTime-e):this.startHover()}startHover(){clearTimeout(this.restartTimeout);let{view:e,lastMove:t}=this,i=e.docView.tile.nearest(t.target);if(!i)return;let s,r=1;if(i.isWidget())s=i.posAtStart;else{if(s=e.posAtCoords(t),s==null)return;let o=e.coordsAtPos(s);if(!o||t.y<o.top||t.y>o.bottom||t.x<o.left-e.defaultCharacterWidth||t.x>o.right+e.defaultCharacterWidth)return;let l=e.bidiSpans(e.state.doc.lineAt(s)).find(h=>h.from<=s&&h.to>=s),a=l&&l.dir==q.RTL?-1:1;r=t.x<o.left?-a:a}this.activateHover(e,s,r)}activateHover(e,t,i,s){let r=this.source(e,t,i),o=l=>{if(l&&!(Array.isArray(l)&&!l.length)){let a=Array.isArray(l)?l:[l];s&&this.locked.set(a,s),e.dispatch({effects:this.setHover.of(a)})}};if(r&&"then"in r){let l=this.pending={pos:t};r.then(a=>{this.pending==l&&(this.pending=null,o(a))},a=>he(e.state,a,"hover tooltip"))}else o(r)}get tooltip(){let e=this.view.plugin(qo),t=e?e.manager.tooltips.findIndex(i=>i.create==us.create):-1;return t>-1?e.manager.tooltipViews[t]:null}mousemove(e){var t,i;this.lastMove={x:e.clientX,y:e.clientY,target:e.target,time:Date.now()},this.hoverTimeout<0&&(this.hoverTimeout=setTimeout(this.checkHover,this.hoverTime));let{active:s,tooltip:r}=this;if(s.length&&!this.locked.has(s)&&r&&!sm(r.dom,e)||this.pending){let{pos:o}=s[0]||this.pending,l=(i=(t=s[0])===null||t===void 0?void 0:t.end)!==null&&i!==void 0?i:o;(o==l?this.view.posAtCoords(this.lastMove)!=o:!rm(this.view,o,l,e.clientX,e.clientY))&&(this.view.dispatch({effects:this.setHover.of([])}),this.pending=null)}}mouseleave(e){clearTimeout(this.hoverTimeout),this.hoverTimeout=-1;let{active:t}=this;if(t.length&&!this.locked.has(t)){let{tooltip:i}=this;i&&i.dom.contains(e.relatedTarget)?this.watchTooltipLeave(i.dom):this.view.dispatch({effects:this.setHover.of([])})}}watchTooltipLeave(e){let t=i=>{e.removeEventListener("mouseleave",t);let{active:s}=this;s.length&&!this.locked.has(s)&&!this.view.dom.contains(i.relatedTarget)&&this.view.dispatch({effects:this.setHover.of([])})};e.addEventListener("mouseleave",t)}destroy(){clearTimeout(this.hoverTimeout),clearTimeout(this.restartTimeout),this.view.dom.removeEventListener("mouseleave",this.mouseleave),this.view.dom.removeEventListener("mousemove",this.mousemove)}},$n=4;function sm(n,e){let{left:t,right:i,top:s,bottom:r}=n.getBoundingClientRect(),o;if(o=n.querySelector(".cm-tooltip-arrow")){let l=o.getBoundingClientRect();s=Math.min(l.top,s),r=Math.max(l.bottom,r)}return e.clientX>=t-$n&&e.clientX<=i+$n&&e.clientY>=s-$n&&e.clientY<=r+$n}function rm(n,e,t,i,s,r){let o=n.scrollDOM.getBoundingClientRect(),l=n.documentTop+n.documentPadding.top+n.contentHeight;if(o.left>i||o.right<i||o.top>s||Math.min(o.bottom,l)<s)return!1;let a=n.posAtCoords({x:i,y:s},!1);return a>=e&&a<=t}function wc(n,e={}){let t=L.define(),i=new WeakMap,s=Y.define({create(){return[]},update(o,l){let a=i.get(o);if(o.length&&(e.hideOnChange&&(l.docChanged||l.selection)?o=[]:a&&a(l)?o=[]:e.hideOn&&(o=o.filter(h=>!e.hideOn(l,h)))),l.docChanged&&o.length){let h=[];for(let c of o){let f=l.changes.mapPos(c.pos,-1,ne.TrackDel);if(f!=null){let u=Object.assign(Object.create(null),c);u.pos=f,u.end!=null&&(u.end=l.changes.mapPos(u.end)),h.push(u)}}o=h}for(let h of l.effects)h.is(t)&&(o=h.value,a=void 0),(h.is(om)&&!h.value||h.value==s)&&(o=[]);return o.length&&a&&i.set(o,a),o},provide:o=>fs.from(o)}),r=_.define(o=>new Oo(o,n,s,i,t,e.hoverTime||300));return{active:s,extension:[s,r,xc.of(r),nm]}}function kc(n,e,t,i={}){var s;let r=n.state.facet(xc).map(o=>n.plugin(o)).filter(o=>!!o);if(i.tooltip&&i.tooltip.active){let o=r.find(l=>l.field==i.tooltip.active);o&&(r=[o])}for(let o of r)o.activateHover(n,e,t,(s=i.until)!==null&&s!==void 0?s:(()=>!1))}function Ko(n,e){let t=n.plugin(qo);if(!t)return null;let i=t.manager.tooltips.indexOf(e);return i<0?null:t.manager.tooltipViews[i]}var om=L.define();var ch=M.define({combine(n){let e,t;for(let i of n)e=e||i.topContainer,t=t||i.bottomContainer;return{topContainer:e,bottomContainer:t}}});function bi(n,e){let t=n.plugin(vc),i=t?t.specs.indexOf(e):-1;return i>-1?t.panels[i]:null}var vc=_.fromClass(class{constructor(n){this.input=n.state.facet(Vt),this.specs=this.input.filter(t=>t),this.panels=this.specs.map(t=>t(n));let e=n.state.facet(ch);this.top=new li(n,!0,e.topContainer),this.bottom=new li(n,!1,e.bottomContainer),this.top.sync(this.panels.filter(t=>t.top)),this.bottom.sync(this.panels.filter(t=>!t.top));for(let t of this.panels)t.dom.classList.add("cm-panel"),t.mount&&t.mount()}update(n){let e=n.state.facet(ch);this.top.container!=e.topContainer&&(this.top.sync([]),this.top=new li(n.view,!0,e.topContainer)),this.bottom.container!=e.bottomContainer&&(this.bottom.sync([]),this.bottom=new li(n.view,!1,e.bottomContainer)),this.top.syncClasses(),this.bottom.syncClasses();let t=n.state.facet(Vt);if(t!=this.input){let i=t.filter(a=>a),s=[],r=[],o=[],l=[];for(let a of i){let h=this.specs.indexOf(a),c;h<0?(c=a(n.view),l.push(c)):(c=this.panels[h],c.update&&c.update(n)),s.push(c),(c.top?r:o).push(c)}this.specs=i,this.panels=s,this.top.sync(r),this.bottom.sync(o);for(let a of l)a.dom.classList.add("cm-panel"),a.mount&&a.mount()}else for(let i of this.panels)i.update&&i.update(n)}destroy(){this.top.sync([]),this.bottom.sync([])}},{provide:n=>C.scrollMargins.of(e=>{let t=e.plugin(n);return t&&{top:t.top.scrollMargin(),bottom:t.bottom.scrollMargin()}})}),li=class{constructor(e,t,i){this.view=e,this.top=t,this.container=i,this.dom=void 0,this.classes="",this.panels=[],this.syncClasses()}sync(e){for(let t of this.panels)t.destroy&&e.indexOf(t)<0&&t.destroy();this.panels=e,this.syncDOM()}syncDOM(){if(this.panels.length==0){this.dom&&(this.dom.remove(),this.dom=void 0);return}if(!this.dom){this.dom=document.createElement("div"),this.dom.className=this.top?"cm-panels cm-panels-top":"cm-panels cm-panels-bottom";let t=this.container||this.view.dom;t.insertBefore(this.dom,this.top?t.firstChild:null)}let e=this.dom.firstChild;for(let t of this.panels)if(t.dom.parentNode==this.dom){for(;e!=t.dom;)e=fh(e);e=e.nextSibling}else this.dom.insertBefore(t.dom,e);for(;e;)e=fh(e)}scrollMargin(){return!this.dom||this.container?0:Math.max(0,this.top?this.dom.getBoundingClientRect().bottom-Math.max(0,this.view.scrollDOM.getBoundingClientRect().top):Math.min(innerHeight,this.view.scrollDOM.getBoundingClientRect().bottom)-this.dom.getBoundingClientRect().top)}syncClasses(){if(!(!this.container||this.classes==this.view.themeClasses)){for(let e of this.classes.split(" "))e&&this.container.classList.remove(e);for(let e of(this.classes=this.view.themeClasses).split(" "))e&&this.container.classList.add(e)}}};function fh(n){let e=n.nextSibling;return n.remove(),e}var Vt=M.define({enables:vc});function Sc(n,e){let t,i=new Promise(o=>t=o),s=o=>lm(o,e,t);n.state.field(Yn,!1)?n.dispatch({effects:Ac.of(s)}):n.dispatch({effects:L.appendConfig.of(Yn.init(()=>[s]))});let r=Mc.of(s);return{close:r,result:i.then(o=>((n.win.queueMicrotask||(a=>n.win.setTimeout(a,10)))(()=>{n.state.field(Yn).indexOf(s)>-1&&n.dispatch({effects:r})}),o))}}function Cc(n,e){let t=n.state.field(Yn,!1)||[];for(let i of t){let s=bi(n,i);if(s&&s.dom.classList.contains(e))return s}return null}var Yn=Y.define({create(){return[]},update(n,e){for(let t of e.effects)t.is(Ac)?n=[t.value].concat(n):t.is(Mc)&&(n=n.filter(i=>i!=t.value));return n},provide:n=>Vt.computeN([n],e=>e.field(n))}),Ac=L.define(),Mc=L.define();function lm(n,e,t){let i=e.content?e.content(n,()=>o(null)):null;if(!i){if(i=V("form"),e.input){let l=V("input",e.input);/^(text|password|number|email|tel|url)$/.test(l.type)&&l.classList.add("cm-textfield"),l.name||(l.name="input"),i.appendChild(V("label",(e.label||"")+": ",l))}else i.appendChild(document.createTextNode(e.label||""));i.appendChild(document.createTextNode(" ")),i.appendChild(V("button",{class:"cm-button",type:"submit"},e.submitLabel||"OK"))}let s=i.nodeName=="FORM"?[i]:i.querySelectorAll("form");for(let l=0;l<s.length;l++){let a=s[l];a.addEventListener("keydown",h=>{h.keyCode==27?(h.preventDefault(),o(null)):h.keyCode==13&&(h.preventDefault(),o(a))}),a.addEventListener("submit",h=>{h.preventDefault(),o(a)})}let r=V("div",i,V("button",{onclick:()=>o(null),"aria-label":n.state.phrase("close"),class:"cm-dialog-close",type:"button"},["\xD7"]));e.class&&(r.className=e.class),r.classList.add("cm-dialog");function o(l){r.contains(r.ownerDocument.activeElement)&&n.focus(),t(l)}return{dom:r,top:e.top,mount:()=>{if(e.focus){let l;typeof e.focus=="string"?l=i.querySelector(e.focus):l=i.querySelector("input")||i.querySelector("button"),l&&"select"in l?l.select():l&&"focus"in l&&l.focus()}}}}var De=class extends Pe{compare(e){return this==e||this.constructor==e.constructor&&this.eq(e)}eq(e){return!1}destroy(e){}};De.prototype.elementClass="";De.prototype.toDOM=void 0;De.prototype.mapMode=ne.TrackBefore;De.prototype.startSide=De.prototype.endSide=-1;De.prototype.point=!0;var Xn=M.define(),am=M.define(),hm={class:"",renderEmptyElements:!1,elementStyle:"",markers:()=>H.empty,lineMarker:()=>null,widgetMarker:()=>null,lineMarkerChange:null,initialSpacer:null,updateSpacer:null,domEventHandlers:{},side:"before"},$i=M.define();function $o(n){return[Tc(),$i.of({...hm,...n})]}var Bo=M.define({combine:n=>n.some(e=>e)});function Tc(n){let e=[cm];return n&&n.fixed===!1&&e.push(Bo.of(!0)),e}var cm=_.fromClass(class{constructor(n){this.view=n,this.domAfter=null,this.prevViewport=n.viewport,this.dom=document.createElement("div"),this.dom.className="cm-gutters cm-gutters-before",this.dom.setAttribute("aria-hidden","true"),this.dom.style.minHeight=this.view.contentHeight/this.view.scaleY+"px",this.gutters=n.state.facet($i).map(e=>new ds(n,e)),this.fixed=!n.state.facet(Bo);for(let e of this.gutters)e.config.side=="after"?this.getDOMAfter().appendChild(e.dom):this.dom.appendChild(e.dom);this.fixed&&(this.dom.style.position="sticky"),this.syncGutters(!1),n.scrollDOM.insertBefore(this.dom,n.contentDOM)}getDOMAfter(){return this.domAfter||(this.domAfter=document.createElement("div"),this.domAfter.className="cm-gutters cm-gutters-after",this.domAfter.setAttribute("aria-hidden","true"),this.domAfter.style.minHeight=this.view.contentHeight/this.view.scaleY+"px",this.domAfter.style.position=this.fixed?"sticky":"",this.view.scrollDOM.appendChild(this.domAfter)),this.domAfter}update(n){if(this.updateGutters(n)){let e=this.prevViewport,t=n.view.viewport,i=Math.min(e.to,t.to)-Math.max(e.from,t.from);this.syncGutters(i<(t.to-t.from)*.8)}if(n.geometryChanged){let e=this.view.contentHeight/this.view.scaleY+"px";this.dom.style.minHeight=e,this.domAfter&&(this.domAfter.style.minHeight=e)}this.view.state.facet(Bo)!=!this.fixed&&(this.fixed=!this.fixed,this.dom.style.position=this.fixed?"sticky":"",this.domAfter&&(this.domAfter.style.position=this.fixed?"sticky":"")),this.prevViewport=n.view.viewport}syncGutters(n){let e=this.dom.nextSibling;n&&(this.dom.remove(),this.domAfter&&this.domAfter.remove());let t=H.iter(this.view.state.facet(Xn),this.view.viewport.from),i=[],s=this.gutters.map(r=>new Eo(r,this.view.viewport,-this.view.documentPadding.top));for(let r of this.view.viewportLineBlocks)if(i.length&&(i=[]),Array.isArray(r.type)){let o=!0;for(let l of r.type)if(l.type==ce.Text&&o){Lo(t,i,l.from);for(let a of s)a.line(this.view,l,i);o=!1}else if(l.widget)for(let a of s)a.widget(this.view,l)}else if(r.type==ce.Text){Lo(t,i,r.from);for(let o of s)o.line(this.view,r,i)}else if(r.widget)for(let o of s)o.widget(this.view,r);for(let r of s)r.finish();n&&(this.view.scrollDOM.insertBefore(this.dom,e),this.domAfter&&this.view.scrollDOM.appendChild(this.domAfter))}updateGutters(n){let e=n.startState.facet($i),t=n.state.facet($i),i=n.docChanged||n.heightChanged||n.viewportChanged||!H.eq(n.startState.facet(Xn),n.state.facet(Xn),n.view.viewport.from,n.view.viewport.to);if(e==t)for(let s of this.gutters)s.update(n)&&(i=!0);else{i=!0;let s=[];for(let r of t){let o=e.indexOf(r);o<0?s.push(new ds(this.view,r)):(this.gutters[o].update(n),s.push(this.gutters[o]))}for(let r of this.gutters)r.dom.remove(),s.indexOf(r)<0&&r.destroy();for(let r of s)r.config.side=="after"?this.getDOMAfter().appendChild(r.dom):this.dom.appendChild(r.dom);this.gutters=s}return i}destroy(){for(let n of this.gutters)n.destroy();this.dom.remove(),this.domAfter&&this.domAfter.remove()}},{provide:n=>C.scrollMargins.of(e=>{let t=e.plugin(n);if(!t||t.gutters.length==0||!t.fixed)return null;let i=t.dom.offsetWidth*e.scaleX,s=t.domAfter?t.domAfter.offsetWidth*e.scaleX:0;return e.textDirection==q.LTR?{left:i,right:s}:{right:i,left:s}})});function uh(n){return Array.isArray(n)?n:[n]}function Lo(n,e,t){for(;n.value&&n.from<=t;)n.from==t&&e.push(n.value),n.next()}var Eo=class{constructor(e,t,i){this.gutter=e,this.height=i,this.i=0,this.cursor=H.iter(e.markers,t.from)}addElement(e,t,i){let{gutter:s}=this,r=(t.top-this.height)/e.scaleY,o=t.height/e.scaleY;if(this.i==s.elements.length){let l=new ps(e,o,r,i);s.elements.push(l),s.dom.appendChild(l.dom)}else s.elements[this.i].update(e,o,r,i);this.height=t.bottom,this.i++}line(e,t,i){let s=[];Lo(this.cursor,s,t.from),i.length&&(s=s.concat(i));let r=this.gutter.config.lineMarker(e,t,s);r&&s.unshift(r);let o=this.gutter;s.length==0&&!o.config.renderEmptyElements||this.addElement(e,t,s)}widget(e,t){let i=this.gutter.config.widgetMarker(e,t.widget,t),s=i?[i]:null;for(let r of e.state.facet(am)){let o=r(e,t.widget,t);o&&(s||(s=[])).push(o)}s&&this.addElement(e,t,s)}finish(){let e=this.gutter;for(;e.elements.length>this.i;){let t=e.elements.pop();e.dom.removeChild(t.dom),t.destroy()}}},ds=class{constructor(e,t){this.view=e,this.config=t,this.elements=[],this.spacer=null,this.dom=document.createElement("div"),this.dom.className="cm-gutter"+(this.config.class?" "+this.config.class:"");for(let i in t.domEventHandlers)this.dom.addEventListener(i,s=>{let r=s.target,o;if(r!=this.dom&&this.dom.contains(r)){for(;r.parentNode!=this.dom;)r=r.parentNode;let a=r.getBoundingClientRect();o=(a.top+a.bottom)/2}else o=s.clientY;let l=e.lineBlockAtHeight(o-e.documentTop);t.domEventHandlers[i](e,l,s)&&s.preventDefault()});this.markers=uh(t.markers(e)),t.initialSpacer&&(this.spacer=new ps(e,0,0,[t.initialSpacer(e)]),this.dom.appendChild(this.spacer.dom),this.spacer.dom.style.cssText+="visibility: hidden; pointer-events: none")}update(e){let t=this.markers;if(this.markers=uh(this.config.markers(e.view)),this.spacer&&this.config.updateSpacer){let s=this.config.updateSpacer(this.spacer.markers[0],e);s!=this.spacer.markers[0]&&this.spacer.update(e.view,0,0,[s])}let i=e.view.viewport;return!H.eq(this.markers,t,i.from,i.to)||(this.config.lineMarkerChange?this.config.lineMarkerChange(e):!1)}destroy(){for(let e of this.elements)e.destroy()}},ps=class{constructor(e,t,i,s){this.height=-1,this.above=0,this.markers=[],this.dom=document.createElement("div"),this.dom.className="cm-gutterElement",this.update(e,t,i,s)}update(e,t,i,s){this.height!=t&&(this.height=t,this.dom.style.height=t+"px"),this.above!=i&&(this.dom.style.marginTop=(this.above=i)?i+"px":""),fm(this.markers,s)||this.setMarkers(e,s)}setMarkers(e,t){let i="cm-gutterElement",s=this.dom.firstChild;for(let r=0,o=0;;){let l=o,a=r<t.length?t[r++]:null,h=!1;if(a){let c=a.elementClass;c&&(i+=" "+c);for(let f=o;f<this.markers.length;f++)if(this.markers[f].compare(a)){l=f,h=!0;break}}else l=this.markers.length;for(;o<l;){let c=this.markers[o++];if(c.toDOM){c.destroy(s);let f=s.nextSibling;s.remove(),s=f}}if(!a)break;a.toDOM&&(h?s=s.nextSibling:this.dom.insertBefore(a.toDOM(e),s)),h&&o++}this.dom.className=i,this.markers=t}destroy(){this.setMarkers(null,[])}};function fm(n,e){if(n.length!=e.length)return!1;for(let t=0;t<n.length;t++)if(!n[t].compare(e[t]))return!1;return!0}var um=M.define(),dm=M.define(),ai=M.define({combine(n){return ue(n,{formatNumber:String,domEventHandlers:{}},{domEventHandlers(e,t){let i=Object.assign({},e);for(let s in t){let r=i[s],o=t[s];i[s]=r?(l,a,h)=>r(l,a,h)||o(l,a,h):o}return i}})}}),ji=class extends De{constructor(e){super(),this.number=e}eq(e){return this.number==e.number}toDOM(){return document.createTextNode(this.number)}};function Nr(n,e){return n.state.facet(ai).formatNumber(e,n.state)}var pm=$i.compute([ai],n=>({class:"cm-lineNumbers",renderEmptyElements:!1,markers(e){return e.state.facet(um)},lineMarker(e,t,i){return i.some(s=>s.toDOM)?null:new ji(Nr(e,e.state.doc.lineAt(t.from).number))},widgetMarker:(e,t,i)=>{for(let s of e.state.facet(dm)){let r=s(e,t,i);if(r)return r}return null},lineMarkerChange:e=>e.startState.facet(ai)!=e.state.facet(ai),initialSpacer(e){return new ji(Nr(e,dh(e.state.doc.lines)))},updateSpacer(e,t){let i=Nr(t.view,dh(t.view.state.doc.lines));return i==e.number?e:new ji(i)},domEventHandlers:n.facet(ai).domEventHandlers,side:"before"}));function Dc(n={}){return[ai.of(n),Tc(),pm]}function dh(n){let e=9;for(;e<n;)e=e*10+9;return e}var mm=new class extends De{constructor(){super(...arguments),this.elementClass="cm-activeLineGutter"}},gm=Xn.compute(["selection"],n=>{let e=[],t=-1;for(let i of n.selection.ranges){let s=n.doc.lineAt(i.head).from;s>t&&(t=s,e.push(mm.range(s)))}return H.of(e)});function Oc(){return gm}var bm=0,Qi=class{constructor(e,t){this.from=e,this.to=t}},P=class{constructor(e={}){this.id=bm++,this.perNode=!!e.perNode,this.deserialize=e.deserialize||(()=>{throw new Error("This node type doesn't define a deserialize function")}),this.combine=e.combine||null}add(e){if(this.perNode)throw new RangeError("Can't add per-node props to node types");return typeof e!="function"&&(e=xe.match(e)),t=>{let i=e(t);return i===void 0?null:[this,i]}}};P.closedBy=new P({deserialize:n=>n.split(" ")});P.openedBy=new P({deserialize:n=>n.split(" ")});P.group=new P({deserialize:n=>n.split(" ")});P.isolate=new P({deserialize:n=>{if(n&&n!="rtl"&&n!="ltr"&&n!="auto")throw new RangeError("Invalid value for isolate: "+n);return n||"auto"}});P.contextHash=new P({perNode:!0});P.lookAhead=new P({perNode:!0});P.mounted=new P({perNode:!0});var zt=class{constructor(e,t,i,s=!1){this.tree=e,this.overlay=t,this.parser=i,this.bracketed=s}static get(e){return e&&e.props&&e.props[P.mounted.id]}},ym=Object.create(null),xe=class n{constructor(e,t,i,s=0){this.name=e,this.props=t,this.id=i,this.flags=s}static define(e){let t=e.props&&e.props.length?Object.create(null):ym,i=(e.top?1:0)|(e.skipped?2:0)|(e.error?4:0)|(e.name==null?8:0),s=new n(e.name||"",t,e.id,i);if(e.props){for(let r of e.props)if(Array.isArray(r)||(r=r(s)),r){if(r[0].perNode)throw new RangeError("Can't store a per-node prop on a node type");t[r[0].id]=r[1]}}return s}prop(e){return this.props[e.id]}get isTop(){return(this.flags&1)>0}get isSkipped(){return(this.flags&2)>0}get isError(){return(this.flags&4)>0}get isAnonymous(){return(this.flags&8)>0}is(e){if(typeof e=="string"){if(this.name==e)return!0;let t=this.prop(P.group);return t?t.indexOf(e)>-1:!1}return this.id==e}static match(e){let t=Object.create(null);for(let i in e)for(let s of i.split(" "))t[s]=e[i];return i=>{for(let s=i.prop(P.group),r=-1;r<(s?s.length:0);r++){let o=t[r<0?i.name:s[r]];if(o)return o}}}};xe.none=new xe("",Object.create(null),0,8);var ws=class n{constructor(e){this.types=e;for(let t=0;t<e.length;t++)if(e[t].id!=t)throw new RangeError("Node type ids should correspond to array positions when creating a node set")}extend(...e){let t=[];for(let i of this.types){let s=null;for(let r of e){let o=r(i);if(o){s||(s=Object.assign({},i.props));let l=o[1],a=o[0];a.combine&&a.id in s&&(l=a.combine(s[a.id],l)),s[a.id]=l}}t.push(s?new xe(i.name,s,i.id,i.flags):i)}return new n(t)}},ys=new WeakMap,Bc=new WeakMap,Z;(function(n){n[n.ExcludeBuffers=1]="ExcludeBuffers",n[n.IncludeAnonymous=2]="IncludeAnonymous",n[n.IgnoreMounts=4]="IgnoreMounts",n[n.IgnoreOverlays=8]="IgnoreOverlays",n[n.EnterBracketed=16]="EnterBracketed"})(Z||(Z={}));var Q=class n{constructor(e,t,i,s,r){if(this.type=e,this.children=t,this.positions=i,this.length=s,this.props=null,r&&r.length){this.props=Object.create(null);for(let[o,l]of r)this.props[typeof o=="number"?o:o.id]=l}}toString(){let e=zt.get(this);if(e&&!e.overlay)return e.tree.toString();let t="";for(let i of this.children){let s=i.toString();s&&(t&&(t+=","),t+=s)}return this.type.name?(/\W/.test(this.type.name)&&!this.type.isError?JSON.stringify(this.type.name):this.type.name)+(t.length?"("+t+")":""):t}cursor(e=0){return new tn(this.topNode,e)}cursorAt(e,t=0,i=0){let s=ys.get(this)||this.topNode,r=new tn(s);return r.moveTo(e,t),ys.set(this,r._tree),r}get topNode(){return new et(this,0,0,null)}resolve(e,t=0){let i=Zi(ys.get(this)||this.topNode,e,t,!1);return ys.set(this,i),i}resolveInner(e,t=0){let i=Zi(Bc.get(this)||this.topNode,e,t,!0);return Bc.set(this,i),i}resolveStack(e,t=0){return xm(this,e,t)}iterate(e){let{enter:t,leave:i,from:s=0,to:r=this.length}=e,o=e.mode||0,l=(o&Z.IncludeAnonymous)>0;for(let a=this.cursor(o|Z.IncludeAnonymous);;){let h=!1;if(a.from<=r&&a.to>=s&&(!l&&a.type.isAnonymous||t(a)!==!1)){if(a.firstChild())continue;h=!0}for(;h&&i&&(l||!a.type.isAnonymous)&&i(a),!a.nextSibling();){if(!a.parent())return;h=!0}}}prop(e){return e.perNode?this.props?this.props[e.id]:void 0:this.type.prop(e)}get propValues(){let e=[];if(this.props)for(let t in this.props)e.push([+t,this.props[t]]);return e}balance(e={}){return this.children.length<=8?this:Jo(xe.none,this.children,this.positions,0,this.children.length,0,this.length,(t,i,s)=>new n(this.type,t,i,s,this.propValues),e.makeTree||((t,i,s)=>new n(xe.none,t,i,s)))}static build(e){return wm(e)}};Q.empty=new Q(xe.none,[],[],0);var jo=class n{constructor(e,t){this.buffer=e,this.index=t}get id(){return this.buffer[this.index-4]}get start(){return this.buffer[this.index-3]}get end(){return this.buffer[this.index-2]}get size(){return this.buffer[this.index-1]}get pos(){return this.index}next(){this.index-=4}fork(){return new n(this.buffer,this.index)}},yt=class n{constructor(e,t,i){this.buffer=e,this.length=t,this.set=i}get type(){return xe.none}toString(){let e=[];for(let t=0;t<this.buffer.length;)e.push(this.childString(t)),t=this.buffer[t+3];return e.join(",")}childString(e){let t=this.buffer[e],i=this.buffer[e+3],s=this.set.types[t],r=s.name;if(/\W/.test(r)&&!s.isError&&(r=JSON.stringify(r)),e+=4,i==e)return r;let o=[];for(;e<i;)o.push(this.childString(e)),e=this.buffer[e+3];return r+"("+o.join(",")+")"}findChild(e,t,i,s,r){let{buffer:o}=this,l=-1;for(let a=e;a!=t&&!(Rc(r,s,o[a+1],o[a+2])&&(l=a,i>0));a=o[a+3]);return l}slice(e,t,i){let s=this.buffer,r=new Uint16Array(t-e),o=0;for(let l=e,a=0;l<t;){r[a++]=s[l++],r[a++]=s[l++]-i;let h=r[a++]=s[l++]-i;r[a++]=s[l++]-e,o=Math.max(o,h)}return new n(r,o,this.set)}};function Rc(n,e,t,i){switch(n){case-2:return t<e;case-1:return i>=e&&t<e;case 0:return t<e&&i>e;case 1:return t<=e&&i>e;case 2:return i>e;case 4:return!0}}function Zi(n,e,t,i){for(var s;n.from==n.to||(t<1?n.from>=e:n.from>e)||(t>-1?n.to<=e:n.to<e);){let o=!i&&n instanceof et&&n.index<0?null:n.parent;if(!o)return n;n=o}let r=i?0:Z.IgnoreOverlays;if(i)for(let o=n,l=o.parent;l;o=l,l=o.parent)o instanceof et&&o.index<0&&((s=l.enter(e,t,r))===null||s===void 0?void 0:s.from)!=o.from&&(n=l);for(;;){let o=n.enter(e,t,r);if(!o)return n;n=o}}var ks=class{cursor(e=0){return new tn(this,e)}getChild(e,t=null,i=null){let s=Lc(this,e,t,i);return s.length?s[0]:null}getChildren(e,t=null,i=null){return Lc(this,e,t,i)}resolve(e,t=0){return Zi(this,e,t,!1)}resolveInner(e,t=0){return Zi(this,e,t,!0)}matchContext(e){return Uo(this.parent,e)}enterUnfinishedNodesBefore(e){let t=this.childBefore(e),i=this;for(;t;){let s=t.lastChild;if(!s||s.to!=t.to)break;s.type.isError&&s.from==s.to?(i=t,t=s.prevSibling):t=s}return i}get node(){return this}get next(){return this.parent}},et=class n extends ks{constructor(e,t,i,s){super(),this._tree=e,this.from=t,this.index=i,this._parent=s}get type(){return this._tree.type}get name(){return this._tree.type.name}get to(){return this.from+this._tree.length}nextChild(e,t,i,s,r=0){for(let o=this;;){for(let{children:l,positions:a}=o._tree,h=t>0?l.length:-1;e!=h;e+=t){let c=l[e],f=a[e]+o.from,u;if(!(!(r&Z.EnterBracketed&&c instanceof Q&&(u=zt.get(c))&&!u.overlay&&u.bracketed&&i>=f&&i<=f+c.length)&&!Rc(s,i,f,f+c.length))){if(c instanceof yt){if(r&Z.ExcludeBuffers)continue;let d=c.findChild(0,c.buffer.length,t,i-f,s);if(d>-1)return new en(new _o(o,c,e,f),null,d)}else if(r&Z.IncludeAnonymous||!c.type.isAnonymous||Xo(c)){let d;if(!(r&Z.IgnoreMounts)&&(d=zt.get(c))&&!d.overlay)return new n(d.tree,f,e,o);let p=new n(c,f,e,o);return r&Z.IncludeAnonymous||!p.type.isAnonymous?p:p.nextChild(t<0?c.children.length-1:0,t,i,s,r)}}}if(r&Z.IncludeAnonymous||!o.type.isAnonymous||(o.index>=0?e=o.index+t:e=t<0?-1:o._parent._tree.children.length,o=o._parent,!o))return null}}get firstChild(){return this.nextChild(0,1,0,4)}get lastChild(){return this.nextChild(this._tree.children.length-1,-1,0,4)}childAfter(e){return this.nextChild(0,1,e,2)}childBefore(e){return this.nextChild(this._tree.children.length-1,-1,e,-2)}prop(e){return this._tree.prop(e)}enter(e,t,i=0){let s;if(!(i&Z.IgnoreOverlays)&&(s=zt.get(this._tree))&&s.overlay){let r=e-this.from,o=i&Z.EnterBracketed&&s.bracketed;for(let{from:l,to:a}of s.overlay)if((t>0||o?l<=r:l<r)&&(t<0||o?a>=r:a>r))return new n(s.tree,s.overlay[0].from+this.from,-1,this)}return this.nextChild(0,1,e,t,i)}nextSignificantParent(){let e=this;for(;e.type.isAnonymous&&e._parent;)e=e._parent;return e}get parent(){return this._parent?this._parent.nextSignificantParent():null}get nextSibling(){return this._parent&&this.index>=0?this._parent.nextChild(this.index+1,1,0,4):null}get prevSibling(){return this._parent&&this.index>=0?this._parent.nextChild(this.index-1,-1,0,4):null}get tree(){return this._tree}toTree(){return this._tree}toString(){return this._tree.toString()}};function Lc(n,e,t,i){let s=n.cursor(),r=[];if(!s.firstChild())return r;if(t!=null){for(let o=!1;!o;)if(o=s.type.is(t),!s.nextSibling())return r}for(;;){if(i!=null&&s.type.is(i))return r;if(s.type.is(e)&&r.push(s.node),!s.nextSibling())return i==null?r:[]}}function Uo(n,e,t=e.length-1){for(let i=n;t>=0;i=i.parent){if(!i)return!1;if(!i.type.isAnonymous){if(e[t]&&e[t]!=i.name)return!1;t--}}return!0}var _o=class{constructor(e,t,i,s){this.parent=e,this.buffer=t,this.index=i,this.start=s}},en=class n extends ks{get name(){return this.type.name}get from(){return this.context.start+this.context.buffer.buffer[this.index+1]}get to(){return this.context.start+this.context.buffer.buffer[this.index+2]}constructor(e,t,i){super(),this.context=e,this._parent=t,this.index=i,this.type=e.buffer.set.types[e.buffer.buffer[i]]}child(e,t,i){let{buffer:s}=this.context,r=s.findChild(this.index+4,s.buffer[this.index+3],e,t-this.context.start,i);return r<0?null:new n(this.context,this,r)}get firstChild(){return this.child(1,0,4)}get lastChild(){return this.child(-1,0,4)}childAfter(e){return this.child(1,e,2)}childBefore(e){return this.child(-1,e,-2)}prop(e){return this.type.prop(e)}enter(e,t,i=0){if(i&Z.ExcludeBuffers)return null;let{buffer:s}=this.context,r=s.findChild(this.index+4,s.buffer[this.index+3],t>0?1:-1,e-this.context.start,t);return r<0?null:new n(this.context,this,r)}get parent(){return this._parent||this.context.parent.nextSignificantParent()}externalSibling(e){return this._parent?null:this.context.parent.nextChild(this.context.index+e,e,0,4)}get nextSibling(){let{buffer:e}=this.context,t=e.buffer[this.index+3];return t<(this._parent?e.buffer[this._parent.index+3]:e.buffer.length)?new n(this.context,this._parent,t):this.externalSibling(1)}get prevSibling(){let{buffer:e}=this.context,t=this._parent?this._parent.index+4:0;return this.index==t?this.externalSibling(-1):new n(this.context,this._parent,e.findChild(t,this.index,-1,0,4))}get tree(){return null}toTree(){let e=[],t=[],{buffer:i}=this.context,s=this.index+4,r=i.buffer[this.index+3];if(r>s){let o=i.buffer[this.index+1];e.push(i.slice(s,r,o)),t.push(0)}return new Q(this.type,e,t,this.to-this.from)}toString(){return this.context.buffer.childString(this.index)}};function Pc(n){if(!n.length)return null;let e=0,t=n[0];for(let r=1;r<n.length;r++){let o=n[r];(o.from>t.from||o.to<t.to)&&(t=o,e=r)}let i=t instanceof et&&t.index<0?null:t.parent,s=n.slice();return i?s[e]=i:s.splice(e,1),new Go(s,t)}var Go=class{constructor(e,t){this.heads=e,this.node=t}get next(){return Pc(this.heads)}};function xm(n,e,t){let i=n.resolveInner(e,t),s=null;for(let r=i instanceof et?i:i.context.parent;r;r=r.parent)if(r.index<0){let o=r.parent;(s||(s=[i])).push(o.resolve(e,t)),r=o}else{let o=zt.get(r.tree);if(o&&o.overlay&&o.overlay[0].from<=e&&o.overlay[o.overlay.length-1].to>=e){let l=new et(o.tree,o.overlay[0].from+r.from,-1,r);(s||(s=[i])).push(Zi(l,e,t,!1))}}return s?Pc(s):i}var tn=class{get name(){return this.type.name}constructor(e,t=0){if(this.buffer=null,this.stack=[],this.index=0,this.bufferNode=null,this.mode=t&~Z.EnterBracketed,e instanceof et)this.yieldNode(e);else{this._tree=e.context.parent,this.buffer=e.context;for(let i=e._parent;i;i=i._parent)this.stack.unshift(i.index);this.bufferNode=e,this.yieldBuf(e.index)}}yieldNode(e){return e?(this._tree=e,this.type=e.type,this.from=e.from,this.to=e.to,!0):!1}yieldBuf(e,t){this.index=e;let{start:i,buffer:s}=this.buffer;return this.type=t||s.set.types[s.buffer[e]],this.from=i+s.buffer[e+1],this.to=i+s.buffer[e+2],!0}yield(e){return e?e instanceof et?(this.buffer=null,this.yieldNode(e)):(this.buffer=e.context,this.yieldBuf(e.index,e.type)):!1}toString(){return this.buffer?this.buffer.buffer.childString(this.index):this._tree.toString()}enterChild(e,t,i){if(!this.buffer)return this.yield(this._tree.nextChild(e<0?this._tree._tree.children.length-1:0,e,t,i,this.mode));let{buffer:s}=this.buffer,r=s.findChild(this.index+4,s.buffer[this.index+3],e,t-this.buffer.start,i);return r<0?!1:(this.stack.push(this.index),this.yieldBuf(r))}firstChild(){return this.enterChild(1,0,4)}lastChild(){return this.enterChild(-1,0,4)}childAfter(e){return this.enterChild(1,e,2)}childBefore(e){return this.enterChild(-1,e,-2)}enter(e,t,i=this.mode){return this.buffer?i&Z.ExcludeBuffers?!1:this.enterChild(1,e,t):this.yield(this._tree.enter(e,t,i))}parent(){if(!this.buffer)return this.yieldNode(this.mode&Z.IncludeAnonymous?this._tree._parent:this._tree.parent);if(this.stack.length)return this.yieldBuf(this.stack.pop());let e=this.mode&Z.IncludeAnonymous?this.buffer.parent:this.buffer.parent.nextSignificantParent();return this.buffer=null,this.yieldNode(e)}sibling(e){if(!this.buffer)return this._tree._parent?this.yield(this._tree.index<0?null:this._tree._parent.nextChild(this._tree.index+e,e,0,4,this.mode)):!1;let{buffer:t}=this.buffer,i=this.stack.length-1;if(e<0){let s=i<0?0:this.stack[i]+4;if(this.index!=s)return this.yieldBuf(t.findChild(s,this.index,-1,0,4))}else{let s=t.buffer[this.index+3];if(s<(i<0?t.buffer.length:t.buffer[this.stack[i]+3]))return this.yieldBuf(s)}return i<0?this.yield(this.buffer.parent.nextChild(this.buffer.index+e,e,0,4,this.mode)):!1}nextSibling(){return this.sibling(1)}prevSibling(){return this.sibling(-1)}atLastNode(e){let t,i,{buffer:s}=this;if(s){if(e>0){if(this.index<s.buffer.buffer.length)return!1}else for(let r=0;r<this.index;r++)if(s.buffer.buffer[r+3]<this.index)return!1;({index:t,parent:i}=s)}else({index:t,_parent:i}=this._tree);for(;i;{index:t,_parent:i}=i)if(t>-1)for(let r=t+e,o=e<0?-1:i._tree.children.length;r!=o;r+=e){let l=i._tree.children[r];if(this.mode&Z.IncludeAnonymous||l instanceof yt||!l.type.isAnonymous||Xo(l))return!1}return!0}move(e,t){if(t&&this.enterChild(e,0,4))return!0;for(;;){if(this.sibling(e))return!0;if(this.atLastNode(e)||!this.parent())return!1}}next(e=!0){return this.move(1,e)}prev(e=!0){return this.move(-1,e)}moveTo(e,t=0){for(;(this.from==this.to||(t<1?this.from>=e:this.from>e)||(t>-1?this.to<=e:this.to<e))&&this.parent(););for(;this.enterChild(1,e,t););return this}get node(){if(!this.buffer)return this._tree;let e=this.bufferNode,t=null,i=0;if(e&&e.context==this.buffer)e:for(let s=this.index,r=this.stack.length;r>=0;){for(let o=e;o;o=o._parent)if(o.index==s){if(s==this.index)return o;t=o,i=r+1;break e}s=this.stack[--r]}for(let s=i;s<this.stack.length;s++)t=new en(this.buffer,t,this.stack[s]);return this.bufferNode=new en(this.buffer,t,this.index)}get tree(){return this.buffer?null:this._tree._tree}iterate(e,t){for(let i=0;;){let s=!1;if(this.type.isAnonymous||e(this)!==!1){if(this.firstChild()){i++;continue}this.type.isAnonymous||(s=!0)}for(;;){if(s&&t&&t(this),s=this.type.isAnonymous,!i)return;if(this.nextSibling())break;this.parent(),i--,s=!0}}}matchContext(e){if(!this.buffer)return Uo(this.node.parent,e);let{buffer:t}=this.buffer,{types:i}=t.set;for(let s=e.length-1,r=this.stack.length-1;s>=0;r--){if(r<0)return Uo(this._tree,e,s);let o=i[t.buffer[this.stack[r]]];if(!o.isAnonymous){if(e[s]&&e[s]!=o.name)return!1;s--}}return!0}};function Xo(n){return n.children.some(e=>e instanceof yt||!e.type.isAnonymous||Xo(e))}function wm(n){var e;let{buffer:t,nodeSet:i,maxBufferLength:s=1024,reused:r=[],minRepeatType:o=i.types.length}=n,l=Array.isArray(t)?new jo(t,t.length):t,a=i.types,h=0,c=0;function f(v,S,A,R,F,j){let{id:I,start:E,end:K,size:z}=l,G=c,pe=h;if(z<0)if(l.next(),z==-1){let st=r[I];A.push(st),R.push(E-v);return}else if(z==-3){h=I;return}else if(z==-4){c=I;return}else throw new RangeError(`Unrecognized record size: ${z}`);let Ce=a[I],Xe,oe,Ee=E-v;if(K-E<=s&&(oe=g(l.pos-S,F))){let st=new Uint16Array(oe.size-oe.skip),Re=l.pos-oe.size,Je=st.length;for(;l.pos>Re;)Je=b(oe.start,st,Je);Xe=new yt(st,K-oe.start,i),Ee=oe.start-v}else{let st=l.pos-z;l.next();let Re=[],Je=[],Tt=I>=o?I:-1,Jt=0,Sn=K;for(;l.pos>st;)Tt>=0&&l.id==Tt&&l.size>=0?(l.end<=Sn-s&&(p(Re,Je,E,Jt,l.end,Sn,Tt,G,pe),Jt=Re.length,Sn=l.end),l.next()):j>2500?u(E,st,Re,Je):f(E,st,Re,Je,Tt,j+1);if(Tt>=0&&Jt>0&&Jt<Re.length&&p(Re,Je,E,Jt,E,Sn,Tt,G,pe),Re.reverse(),Je.reverse(),Tt>-1&&Jt>0){let ta=d(Ce,pe);Xe=Jo(Ce,Re,Je,0,Re.length,0,K-E,ta,ta)}else Xe=m(Ce,Re,Je,K-E,G-K,pe)}A.push(Xe),R.push(Ee)}function u(v,S,A,R){let F=[],j=0,I=-1;for(;l.pos>S;){let{id:E,start:K,end:z,size:G}=l;if(G>4)l.next();else{if(I>-1&&K<I)break;I<0&&(I=z-s),F.push(E,K,z),j++,l.next()}}if(j){let E=new Uint16Array(j*4),K=F[F.length-2];for(let z=F.length-3,G=0;z>=0;z-=3)E[G++]=F[z],E[G++]=F[z+1]-K,E[G++]=F[z+2]-K,E[G++]=G;A.push(new yt(E,F[2]-K,i)),R.push(K-v)}}function d(v,S){return(A,R,F)=>{let j=0,I=A.length-1,E,K;if(I>=0&&(E=A[I])instanceof Q){if(!I&&E.type==v&&E.length==F)return E;(K=E.prop(P.lookAhead))&&(j=R[I]+E.length+K)}return m(v,A,R,F,j,S)}}function p(v,S,A,R,F,j,I,E,K){let z=[],G=[];for(;v.length>R;)z.push(v.pop()),G.push(S.pop()+A-F);v.push(m(i.types[I],z,G,j-F,E-j,K)),S.push(F-A)}function m(v,S,A,R,F,j,I){if(j){let E=[P.contextHash,j];I=I?[E].concat(I):[E]}if(F>25){let E=[P.lookAhead,F];I=I?[E].concat(I):[E]}return new Q(v,S,A,R,I)}function g(v,S){let A=l.fork(),R=0,F=0,j=0,I=A.end-s,E={size:0,start:0,skip:0};e:for(let K=A.pos-v;A.pos>K;){let z=A.size;if(A.id==S&&z>=0){E.size=R,E.start=F,E.skip=j,j+=4,R+=4,A.next();continue}let G=A.pos-z;if(z<0||G<K||A.start<I)break;let pe=A.id>=o?4:0,Ce=A.start;for(A.next();A.pos>G;){if(A.size<0)if(A.size==-3||A.size==-4)pe+=4;else break e;else A.id>=o&&(pe+=4);A.next()}F=Ce,R+=z,j+=pe}return(S<0||R==v)&&(E.size=R,E.start=F,E.skip=j),E.size>4?E:void 0}function b(v,S,A){let{id:R,start:F,end:j,size:I}=l;if(l.next(),I>=0&&R<o){let E=A;if(I>4){let K=l.pos-(I-4);for(;l.pos>K;)A=b(v,S,A)}S[--A]=E,S[--A]=j-v,S[--A]=F-v,S[--A]=R}else I==-3?h=R:I==-4&&(c=R);return A}let w=[],x=[];for(;l.pos>0;)f(n.start||0,n.bufferStart||0,w,x,-1,0);let B=(e=n.length)!==null&&e!==void 0?e:w.length?x[0]+w[0].length:0;return new Q(a[n.topID],w.reverse(),x.reverse(),B)}var Ec=new WeakMap;function xs(n,e){if(!n.isAnonymous||e instanceof yt||e.type!=n)return 1;let t=Ec.get(e);if(t==null){t=1;for(let i of e.children){if(i.type!=n||!(i instanceof Q)){t=1;break}t+=xs(n,i)}Ec.set(e,t)}return t}function Jo(n,e,t,i,s,r,o,l,a){let h=0;for(let p=i;p<s;p++)h+=xs(n,e[p]);let c=Math.ceil(h*1.5/8),f=[],u=[];function d(p,m,g,b,w){for(let x=g;x<b;){let B=x,v=m[x],S=xs(n,p[x]);for(x++;x<b;x++){let A=xs(n,p[x]);if(S+A>=c)break;S+=A}if(x==B+1){if(S>c){let A=p[B];d(A.children,A.positions,0,A.children.length,m[B]+w);continue}f.push(p[B])}else{let A=m[x-1]+p[x-1].length-v;f.push(Jo(n,p,m,B,x,v,A,null,a))}u.push(v+w-r)}}return d(e,t,i,s,0),(l||a)(f,u,o)}var qt=class n{constructor(e,t,i,s,r=!1,o=!1){this.from=e,this.to=t,this.tree=i,this.offset=s,this.open=(r?1:0)|(o?2:0)}get openStart(){return(this.open&1)>0}get openEnd(){return(this.open&2)>0}static addTree(e,t=[],i=!1){let s=[new n(0,e.length,e,0,!1,i)];for(let r of t)r.to>e.length&&s.push(r);return s}static applyChanges(e,t,i=128){if(!t.length)return e;let s=[],r=1,o=e.length?e[0]:null;for(let l=0,a=0,h=0;;l++){let c=l<t.length?t[l]:null,f=c?c.fromA:1e9;if(f-a>=i)for(;o&&o.from<f;){let u=o;if(a>=u.from||f<=u.to||h){let d=Math.max(u.from,a)-h,p=Math.min(u.to,f)-h;u=d>=p?null:new n(d,p,u.tree,u.offset+h,l>0,!!c)}if(u&&s.push(u),o.to>f)break;o=r<e.length?e[r++]:null}if(!c)break;a=c.toA,h=c.toA-c.toB}return s}},nn=class{startParse(e,t,i){return typeof e=="string"&&(e=new Yo(e)),i=i?i.length?i.map(s=>new Qi(s.from,s.to)):[new Qi(0,0)]:[new Qi(0,e.length)],this.createParse(e,t||[],i)}parse(e,t,i){let s=this.startParse(e,t,i);for(;;){let r=s.advance();if(r)return r}}},Yo=class{constructor(e){this.string=e}get length(){return this.string.length}chunk(e){return this.string.slice(e)}get lineChunks(){return!1}read(e,t){return this.string.slice(e,t)}};var Uy=new P({perNode:!0});var km=0,je=class n{constructor(e,t,i,s){this.name=e,this.set=t,this.base=i,this.modified=s,this.id=km++}toString(){let{name:e}=this;for(let t of this.modified)t.name&&(e=`${t.name}(${e})`);return e}static define(e,t){let i=typeof e=="string"?e:"?";if(e instanceof n&&(t=e),t?.base)throw new Error("Can not derive from a modified tag");let s=new n(i,[],null,[]);if(s.set.push(s),t)for(let r of t.set)s.set.push(r);return s}static defineModifier(e){let t=new As(e);return i=>i.modified.indexOf(t)>-1?i:As.get(i.base||i,i.modified.concat(t).sort((s,r)=>s.id-r.id))}},vm=0,As=class n{constructor(e){this.name=e,this.instances=[],this.id=vm++}static get(e,t){if(!t.length)return e;let i=t[0].instances.find(l=>l.base==e&&Sm(t,l.modified));if(i)return i;let s=[],r=new je(e.name,s,e,t);for(let l of t)l.instances.push(r);let o=Cm(t);for(let l of e.set)if(!l.modified.length)for(let a of o)s.push(n.get(l,a));return r}};function Sm(n,e){return n.length==e.length&&n.every((t,i)=>t==e[i])}function Cm(n){let e=[[]];for(let t=0;t<n.length;t++)for(let i=0,s=e.length;i<s;i++)e.push(e[i].concat(n[t]));return e.sort((t,i)=>i.length-t.length)}function Fc(n){let e=Object.create(null);for(let t in n){let i=n[t];Array.isArray(i)||(i=[i]);for(let s of t.split(" "))if(s){let r=[],o=2,l=s;for(let f=0;;){if(l=="..."&&f>0&&f+3==s.length){o=1;break}let u=/^"(?:[^"\\]|\\.)*?"|[^\/!]+/.exec(l);if(!u)throw new RangeError("Invalid path: "+s);if(r.push(u[0]=="*"?"":u[0][0]=='"'?JSON.parse(u[0]):u[0]),f+=u[0].length,f==s.length)break;let d=s[f++];if(f==s.length&&d=="!"){o=0;break}if(d!="/")throw new RangeError("Invalid path: "+s);l=s.slice(f)}let a=r.length-1,h=r[a];if(!h)throw new RangeError("Invalid path: "+s);let c=new $t(i,o,a>0?r.slice(0,a):null);e[h]=c.sort(e[h])}}return Hc.add(e)}var Hc=new P({combine(n,e){let t,i,s;for(;n||e;){if(!n||e&&n.depth>=e.depth?(s=e,e=e.next):(s=n,n=n.next),t&&t.mode==s.mode&&!s.context&&!t.context)continue;let r=new $t(s.tags,s.mode,s.context);t?t.next=r:i=r,t=r}return i}}),$t=class{constructor(e,t,i,s){this.tags=e,this.mode=t,this.context=i,this.next=s}get opaque(){return this.mode==0}get inherit(){return this.mode==1}sort(e){return!e||e.depth<this.depth?(this.next=e,this):(e.next=this.sort(e.next),e)}get depth(){return this.context?this.context.length:0}};$t.empty=new $t([],2,null);function tl(n,e){let t=Object.create(null);for(let r of n)if(!Array.isArray(r.tag))t[r.tag.id]=r.class;else for(let o of r.tag)t[o.id]=r.class;let{scope:i,all:s=null}=e||{};return{style:r=>{let o=s;for(let l of r)for(let a of l.set){let h=t[a.id];if(h){o=o?o+" "+h:h;break}}return o},scope:i}}function Am(n,e){let t=null;for(let i of n){let s=i.style(e);s&&(t=t?t+" "+s:s)}return t}function Wc(n,e,t,i=0,s=n.length){let r=new Zo(i,Array.isArray(e)?e:[e],t);r.highlightRange(n.cursor(),i,s,"",r.highlighters),r.flush(s)}var Zo=class{constructor(e,t,i){this.at=e,this.highlighters=t,this.span=i,this.class=""}startSpan(e,t){t!=this.class&&(this.flush(e),e>this.at&&(this.at=e),this.class=t)}flush(e){e>this.at&&this.class&&this.span(this.at,e,this.class)}highlightRange(e,t,i,s,r){let{type:o,from:l,to:a}=e;if(l>=i||a<=t)return;o.isTop&&(r=this.highlighters.filter(d=>!d.scope||d.scope(o)));let h=s,c=Mm(e)||$t.empty,f=Am(r,c.tags);if(f&&(h&&(h+=" "),h+=f,c.mode==1&&(s+=(s?" ":"")+f)),this.startSpan(Math.max(t,l),h),c.opaque)return;let u=e.tree&&e.tree.prop(P.mounted);if(u&&u.overlay){let d=e.node.enter(u.overlay[0].from+l,1),p=this.highlighters.filter(g=>!g.scope||g.scope(u.tree.type)),m=e.firstChild();for(let g=0,b=l;;g++){let w=g<u.overlay.length?u.overlay[g]:null,x=w?w.from+l:a,B=Math.max(t,b),v=Math.min(i,x);if(B<v&&m)for(;e.from<v&&(this.highlightRange(e,B,v,s,r),this.startSpan(Math.min(v,e.to),h),!(e.to>=x||!e.nextSibling())););if(!w||x>i)break;b=w.to+l,b>t&&(this.highlightRange(d.cursor(),Math.max(t,w.from+l),Math.min(i,b),"",p),this.startSpan(Math.min(i,b),h))}m&&e.parent()}else if(e.firstChild()){u&&(s="");do if(!(e.to<=t)){if(e.from>=i)break;this.highlightRange(e,t,i,s,r),this.startSpan(Math.min(i,e.to),h)}while(e.nextSibling());e.parent()}}};function Mm(n){let e=n.type.prop(Hc);for(;e&&e.context&&!n.matchContext(e.context);)e=e.next;return e||null}var T=je.define,vs=T(),xt=T(),Ic=T(xt),Nc=T(xt),wt=T(),Ss=T(wt),Qo=T(wt),nt=T(),Kt=T(nt),tt=T(),it=T(),el=T(),sn=T(el),Cs=T(),k={comment:vs,lineComment:T(vs),blockComment:T(vs),docComment:T(vs),name:xt,variableName:T(xt),typeName:Ic,tagName:T(Ic),propertyName:Nc,attributeName:T(Nc),className:T(xt),labelName:T(xt),namespace:T(xt),macroName:T(xt),literal:wt,string:Ss,docString:T(Ss),character:T(Ss),attributeValue:T(Ss),number:Qo,integer:T(Qo),float:T(Qo),bool:T(wt),regexp:T(wt),escape:T(wt),color:T(wt),url:T(wt),keyword:tt,self:T(tt),null:T(tt),atom:T(tt),unit:T(tt),modifier:T(tt),operatorKeyword:T(tt),controlKeyword:T(tt),definitionKeyword:T(tt),moduleKeyword:T(tt),operator:it,derefOperator:T(it),arithmeticOperator:T(it),logicOperator:T(it),bitwiseOperator:T(it),compareOperator:T(it),updateOperator:T(it),definitionOperator:T(it),typeOperator:T(it),controlOperator:T(it),punctuation:el,separator:T(el),bracket:sn,angleBracket:T(sn),squareBracket:T(sn),paren:T(sn),brace:T(sn),content:nt,heading:Kt,heading1:T(Kt),heading2:T(Kt),heading3:T(Kt),heading4:T(Kt),heading5:T(Kt),heading6:T(Kt),contentSeparator:T(nt),list:T(nt),quote:T(nt),emphasis:T(nt),strong:T(nt),link:T(nt),monospace:T(nt),strikethrough:T(nt),inserted:T(),deleted:T(),changed:T(),invalid:T(),meta:Cs,documentMeta:T(Cs),annotation:T(Cs),processingInstruction:T(Cs),definition:je.defineModifier("definition"),constant:je.defineModifier("constant"),function:je.defineModifier("function"),standard:je.defineModifier("standard"),local:je.defineModifier("local"),special:je.defineModifier("special")};for(let n in k){let e=k[n];e instanceof je&&(e.name=n)}var Yy=tl([{tag:k.link,class:"tok-link"},{tag:k.heading,class:"tok-heading"},{tag:k.emphasis,class:"tok-emphasis"},{tag:k.strong,class:"tok-strong"},{tag:k.keyword,class:"tok-keyword"},{tag:k.atom,class:"tok-atom"},{tag:k.bool,class:"tok-bool"},{tag:k.url,class:"tok-url"},{tag:k.labelName,class:"tok-labelName"},{tag:k.inserted,class:"tok-inserted"},{tag:k.deleted,class:"tok-deleted"},{tag:k.literal,class:"tok-literal"},{tag:k.string,class:"tok-string"},{tag:k.number,class:"tok-number"},{tag:[k.regexp,k.escape,k.special(k.string)],class:"tok-string2"},{tag:k.variableName,class:"tok-variableName"},{tag:k.local(k.variableName),class:"tok-variableName tok-local"},{tag:k.definition(k.variableName),class:"tok-variableName tok-definition"},{tag:k.special(k.variableName),class:"tok-variableName2"},{tag:k.definition(k.propertyName),class:"tok-propertyName tok-definition"},{tag:k.typeName,class:"tok-typeName"},{tag:k.namespace,class:"tok-namespace"},{tag:k.className,class:"tok-className"},{tag:k.macroName,class:"tok-macroName"},{tag:k.propertyName,class:"tok-propertyName"},{tag:k.operator,class:"tok-operator"},{tag:k.comment,class:"tok-comment"},{tag:k.meta,class:"tok-meta"},{tag:k.invalid,class:"tok-invalid"},{tag:k.punctuation,class:"tok-punctuation"}]);var il,yi=new P;function Tm(n){return M.define({combine:n?e=>e.concat(n):void 0})}var Dm=new P,Oe=class{constructor(e,t,i=[],s=""){this.data=e,this.name=s,W.prototype.hasOwnProperty("tree")||Object.defineProperty(W.prototype,"tree",{get(){return se(this)}}),this.parser=t,this.extension=[kt.of(this),W.languageData.of((r,o,l)=>{let a=Vc(r,o,l),h=a.type.prop(yi);if(!h)return[];let c=r.facet(h),f=a.type.prop(Dm);if(f){let u=a.resolve(o-a.from,l);for(let d of f)if(d.test(u,r)){let p=r.facet(d.facet);return d.type=="replace"?p:p.concat(c)}}return c})].concat(i)}isActiveAt(e,t,i=-1){return Vc(e,t,i).type.prop(yi)==this.data}findRegions(e){let t=e.facet(kt);if(t?.data==this.data)return[{from:0,to:e.doc.length}];if(!t||!t.allowsNesting)return[];let i=[],s=(r,o)=>{if(r.prop(yi)==this.data){i.push({from:o,to:o+r.length});return}let l=r.prop(P.mounted);if(l){if(l.tree.prop(yi)==this.data){if(l.overlay)for(let a of l.overlay)i.push({from:a.from+o,to:a.to+o});else i.push({from:o,to:o+r.length});return}else if(l.overlay){let a=i.length;if(s(l.tree,l.overlay[0].from+o),i.length>a)return}}for(let a=0;a<r.children.length;a++){let h=r.children[a];h instanceof Q&&s(h,r.positions[a]+o)}};return s(se(e),0),i}get allowsNesting(){return!0}};Oe.setState=L.define();function Vc(n,e,t){let i=n.facet(kt),s=se(n).topNode;if(!i||i.allowsNesting)for(let r=s;r;r=r.enter(e,t,Z.ExcludeBuffers|Z.EnterBracketed))r.type.isTop&&(s=r);return s}function se(n){let e=n.field(Oe.state,!1);return e?e.tree:Q.empty}var ol=class{constructor(e){this.doc=e,this.cursorPos=0,this.string="",this.cursor=e.iter()}get length(){return this.doc.length}syncTo(e){return this.string=this.cursor.next(e-this.cursorPos).value,this.cursorPos=e+this.string.length,this.cursorPos-this.string.length}chunk(e){return this.syncTo(e),this.string}get lineChunks(){return!0}read(e,t){let i=this.cursorPos-this.string.length;return e<i||t>=this.cursorPos?this.doc.sliceString(e,t):this.string.slice(e-i,t-i)}},rn=null,ln=class n{constructor(e,t,i=[],s,r,o,l,a){this.parser=e,this.state=t,this.fragments=i,this.tree=s,this.treeLen=r,this.viewport=o,this.skipped=l,this.scheduleOn=a,this.parse=null,this.tempSkipped=[]}static create(e,t,i){return new n(e,t,[],Q.empty,0,i,[],null)}startParse(){return this.parser.startParse(new ol(this.state.doc),this.fragments)}work(e,t){return t!=null&&t>=this.state.doc.length&&(t=void 0),this.tree!=Q.empty&&this.isDone(t??this.state.doc.length)?(this.takeTree(),!0):this.withContext(()=>{var i;if(typeof e=="number"){let s=Date.now()+e;e=()=>Date.now()>s}for(this.parse||(this.parse=this.startParse()),t!=null&&(this.parse.stoppedAt==null||this.parse.stoppedAt>t)&&t<this.state.doc.length&&this.parse.stopAt(t);;){let s=this.parse.advance();if(s)if(this.fragments=this.withoutTempSkipped(qt.addTree(s,this.fragments,this.parse.stoppedAt!=null)),this.treeLen=(i=this.parse.stoppedAt)!==null&&i!==void 0?i:this.state.doc.length,this.tree=s,this.parse=null,this.treeLen<(t??this.state.doc.length))this.parse=this.startParse();else return!0;if(e())return!1}})}takeTree(){let e,t;this.parse&&(e=this.parse.parsedPos)>=this.treeLen&&((this.parse.stoppedAt==null||this.parse.stoppedAt>e)&&this.parse.stopAt(e),this.withContext(()=>{for(;!(t=this.parse.advance()););}),this.treeLen=e,this.tree=t,this.fragments=this.withoutTempSkipped(qt.addTree(this.tree,this.fragments,!0)),this.parse=null)}withContext(e){let t=rn;rn=this;try{return e()}finally{rn=t}}withoutTempSkipped(e){for(let t;t=this.tempSkipped.pop();)e=zc(e,t.from,t.to);return e}changes(e,t){let{fragments:i,tree:s,treeLen:r,viewport:o,skipped:l}=this;if(this.takeTree(),!e.empty){let a=[];if(e.iterChangedRanges((h,c,f,u)=>a.push({fromA:h,toA:c,fromB:f,toB:u})),i=qt.applyChanges(i,a),s=Q.empty,r=0,o={from:e.mapPos(o.from,-1),to:e.mapPos(o.to,1)},this.skipped.length){l=[];for(let h of this.skipped){let c=e.mapPos(h.from,1),f=e.mapPos(h.to,-1);c<f&&l.push({from:c,to:f})}}}return new n(this.parser,t,i,s,r,o,l,this.scheduleOn)}updateViewport(e){if(this.viewport.from==e.from&&this.viewport.to==e.to)return!1;this.viewport=e;let t=this.skipped.length;for(let i=0;i<this.skipped.length;i++){let{from:s,to:r}=this.skipped[i];s<e.to&&r>e.from&&(this.fragments=zc(this.fragments,s,r),this.skipped.splice(i--,1))}return this.skipped.length>=t?!1:(this.reset(),!0)}reset(){this.parse&&(this.takeTree(),this.parse=null)}skipUntilInView(e,t){this.skipped.push({from:e,to:t})}static getSkippingParser(e){return new class extends nn{createParse(t,i,s){let r=s[0].from,o=s[s.length-1].to;return{parsedPos:r,advance(){let a=rn;if(a){for(let h of s)a.tempSkipped.push(h);e&&(a.scheduleOn=a.scheduleOn?Promise.all([a.scheduleOn,e]):e)}return this.parsedPos=o,new Q(xe.none,[],[],o-r)},stoppedAt:null,stopAt(){}}}}}isDone(e){e=Math.min(e,this.state.doc.length);let t=this.fragments;return this.treeLen>=e&&t.length&&t[0].from==0&&t[0].to>=e}static get(){return rn}};function zc(n,e,t){return qt.applyChanges(n,[{fromA:e,toA:t,fromB:e,toB:t}])}var an=class n{constructor(e){this.context=e,this.tree=e.tree}apply(e){if(!e.docChanged&&this.tree==this.context.tree)return this;let t=this.context.changes(e.changes,e.state),i=this.context.treeLen==e.startState.doc.length?void 0:Math.max(e.changes.mapPos(this.context.treeLen),t.viewport.to);return t.work(20,i)||t.takeTree(),new n(t)}static init(e){let t=Math.min(3e3,e.doc.length),i=ln.create(e.facet(kt).parser,e,{from:0,to:t});return i.work(20,t)||i.takeTree(),new n(i)}};Oe.state=Y.define({create:an.init,update(n,e){for(let t of e.effects)if(t.is(Oe.setState))return t.value;return e.startState.facet(kt)!=e.state.facet(kt)?an.init(e.state):n.apply(e)}});var Yc=n=>{let e=setTimeout(()=>n(),500);return()=>clearTimeout(e)};typeof requestIdleCallback<"u"&&(Yc=n=>{let e=-1,t=setTimeout(()=>{e=requestIdleCallback(n,{timeout:400})},100);return()=>e<0?clearTimeout(t):cancelIdleCallback(e)});var nl=typeof navigator<"u"&&(!((il=navigator.scheduling)===null||il===void 0)&&il.isInputPending)?()=>navigator.scheduling.isInputPending():null,Om=_.fromClass(class{constructor(e){this.view=e,this.working=null,this.workScheduled=0,this.chunkEnd=-1,this.chunkBudget=-1,this.work=this.work.bind(this),this.scheduleWork()}update(e){let t=this.view.state.field(Oe.state).context;(t.updateViewport(e.view.viewport)||this.view.viewport.to>t.treeLen)&&this.scheduleWork(),(e.docChanged||e.selectionSet)&&(this.view.hasFocus&&(this.chunkBudget+=50),this.scheduleWork()),this.checkAsyncSchedule(t)}scheduleWork(){if(this.working)return;let{state:e}=this.view,t=e.field(Oe.state);(t.tree!=t.context.tree||!t.context.isDone(e.doc.length))&&(this.working=Yc(this.work))}work(e){this.working=null;let t=Date.now();if(this.chunkEnd<t&&(this.chunkEnd<0||this.view.hasFocus)&&(this.chunkEnd=t+3e4,this.chunkBudget=3e3),this.chunkBudget<=0)return;let{state:i,viewport:{to:s}}=this.view,r=i.field(Oe.state);if(r.tree==r.context.tree&&r.context.isDone(s+1e5))return;let o=Date.now()+Math.min(this.chunkBudget,100,e&&!nl?Math.max(25,e.timeRemaining()-5):1e9),l=r.context.treeLen<s&&i.doc.length>s+1e3,a=r.context.work(()=>nl&&nl()||Date.now()>o,s+(l?0:1e5));this.chunkBudget-=Date.now()-t,(a||this.chunkBudget<=0)&&(r.context.takeTree(),this.view.dispatch({effects:Oe.setState.of(new an(r.context))})),this.chunkBudget>0&&!(a&&!l)&&this.scheduleWork(),this.checkAsyncSchedule(r.context)}checkAsyncSchedule(e){e.scheduleOn&&(this.workScheduled++,e.scheduleOn.then(()=>this.scheduleWork()).catch(t=>he(this.view.state,t)).then(()=>this.workScheduled--),e.scheduleOn=null)}destroy(){this.working&&this.working()}isWorking(){return!!(this.working||this.workScheduled>0)}},{eventHandlers:{focus(){this.scheduleWork()}}}),kt=M.define({combine(n){return n.length?n[0]:null},enables:n=>[Oe.state,Om,C.contentAttributes.compute([n],e=>{let t=e.facet(n);return t&&t.name?{"data-language":t.name}:{}})]});var Bm=M.define(),wi=M.define({combine:n=>{if(!n.length)return"  ";let e=n[0];if(!e||/\S/.test(e)||Array.from(e).some(t=>t!=e[0]))throw new Error("Invalid indent unit: "+JSON.stringify(n[0]));return e}});function vt(n){let e=n.facet(wi);return e.charCodeAt(0)==9?n.tabSize*e.length:e.length}function ki(n,e){let t="",i=n.tabSize,s=n.facet(wi)[0];if(s=="	"){for(;e>=i;)t+="	",e-=i;s=" "}for(let r=0;r<e;r++)t+=s;return t}function Ls(n,e){n instanceof W&&(n=new jt(n));for(let i of n.state.facet(Bm)){let s=i(n,e);if(s!==void 0)return s}let t=se(n.state);return t.length>=e?Lm(n,t,e):null}var jt=class{constructor(e,t={}){this.state=e,this.options=t,this.unit=vt(e)}lineAt(e,t=1){let i=this.state.doc.lineAt(e),{simulateBreak:s,simulateDoubleBreak:r}=this.options;return s!=null&&s>=i.from&&s<=i.to?r&&s==e?{text:"",from:e}:(t<0?s<e:s<=e)?{text:i.text.slice(s-i.from),from:s}:{text:i.text.slice(0,s-i.from),from:i.from}:i}textAfterPos(e,t=1){if(this.options.simulateDoubleBreak&&e==this.options.simulateBreak)return"";let{text:i,from:s}=this.lineAt(e,t);return i.slice(e-s,Math.min(i.length,e+100-s))}column(e,t=1){let{text:i,from:s}=this.lineAt(e,t),r=this.countColumn(i,e-s),o=this.options.overrideIndentation?this.options.overrideIndentation(s):-1;return o>-1&&(r+=o-this.countColumn(i,i.search(/\S|$/))),r}countColumn(e,t=e.length){return ot(e,this.state.tabSize,t)}lineIndent(e,t=1){let{text:i,from:s}=this.lineAt(e,t),r=this.options.overrideIndentation;if(r){let o=r(s);if(o>-1)return o}return this.countColumn(i,i.search(/\S|$/))}get simulatedBreak(){return this.options.simulateBreak||null}},Xc=new P;function Lm(n,e,t){let i=e.resolveStack(t),s=e.resolveInner(t,-1).resolve(t,0).enterUnfinishedNodesBefore(t);if(s!=i.node){let r=[];for(let o=s;o&&!(o.from<i.node.from||o.to>i.node.to||o.from==i.node.from&&o.type==i.node.type);o=o.parent)r.push(o);for(let o=r.length-1;o>=0;o--)i={node:r[o],next:i}}return Jc(i,n,t)}function Jc(n,e,t){for(let i=n;i;i=i.next){let s=Rm(i.node);if(s)return s(ll.create(e,t,i))}return 0}function Em(n){return n.pos==n.options.simulateBreak&&n.options.simulateDoubleBreak}function Rm(n){let e=n.type.prop(Xc);if(e)return e;let t=n.firstChild,i;if(t&&(i=t.type.prop(P.closedBy))){let s=n.lastChild,r=s&&i.indexOf(s.name)>-1;return o=>Fm(o,!0,1,void 0,r&&!Em(o)?s.from:void 0)}return n.parent==null?Pm:null}function Pm(){return 0}var ll=class n extends jt{constructor(e,t,i){super(e.state,e.options),this.base=e,this.pos=t,this.context=i}get node(){return this.context.node}static create(e,t,i){return new n(e,t,i)}get textAfter(){return this.textAfterPos(this.pos)}get baseIndent(){return this.baseIndentFor(this.node)}baseIndentFor(e){let t=this.state.doc.lineAt(e.from);for(;;){let i=e.resolve(t.from);for(;i.parent&&i.parent.from==i.from;)i=i.parent;if(Im(i,e))break;t=this.state.doc.lineAt(i.from)}return this.lineIndent(t.from)}continue(){return Jc(this.context.next,this.base,this.pos)}};function Im(n,e){for(let t=e;t;t=t.parent)if(n==t)return!0;return!1}function Nm(n){let e=n.node,t=e.childAfter(e.from),i=e.lastChild;if(!t)return null;let s=n.options.simulateBreak,r=n.state.doc.lineAt(t.from),o=s==null||s<=r.from?r.to:Math.min(r.to,s);for(let l=t.to;;){let a=e.childAfter(l);if(!a||a==i)return null;if(!a.type.isSkipped){if(a.from>=o)return null;let h=/^ */.exec(r.text.slice(t.to-r.from))[0].length;return{from:t.from,to:t.to+h}}l=a.to}}function Fm(n,e,t,i,s){let r=n.textAfter,o=r.match(/^\s*/)[0].length,l=i&&r.slice(o,o+i.length)==i||s==n.pos+o,a=e?Nm(n):null;return a?l?n.column(a.from):n.column(a.to):n.baseIndent+(l?0:n.unit*t)}var Hm=200;function Es(){return W.transactionFilter.of(n=>{if(!n.docChanged||!n.isUserEvent("input.type")&&!n.isUserEvent("input.complete"))return n;let e=n.startState.languageDataAt("indentOnInput",n.startState.selection.main.head);if(!e.length)return n;let t=n.newDoc,{head:i}=n.newSelection.main,s=t.lineAt(i);if(i>s.from+Hm)return n;let r=t.sliceString(s.from,i);if(!e.some(h=>h.test(r)))return n;let{state:o}=n,l=-1,a=[];for(let{head:h}of o.selection.ranges){let c=o.doc.lineAt(h);if(c.from==l)continue;l=c.from;let f=Ls(o,c.from);if(f==null)continue;let u=/^\s*/.exec(c.text)[0],d=ki(o,f);u!=d&&a.push({from:c.from,to:c.from+u.length,insert:d})}return a.length?[n,{changes:a,sequential:!0}]:n})}var pl=M.define(),Wm=new P;function Vm(n,e,t){let i=se(n);if(i.length<t)return null;let s=i.resolveStack(t,1),r=null;for(let o=s;o;o=o.next){let l=o.node;if(l.to<=t||l.from>t)continue;if(r&&l.from<e)break;let a=l.type.prop(Wm);if(a&&(l.to<i.length-50||i.length==n.doc.length||!zm(l))){let h=a(l,n);h&&h.from<=t&&h.from>=e&&h.to>t&&(r=h)}}return r}function zm(n){let e=n.lastChild;return e&&e.to==n.to&&e.type.isError}function Ms(n,e,t){for(let i of n.facet(pl)){let s=i(n,e,t);if(s)return s}return Vm(n,e,t)}function Qc(n,e){let t=e.mapPos(n.from,1),i=e.mapPos(n.to,-1);return t>=i?void 0:{from:t,to:i}}var Rs=L.define({map:Qc}),cn=L.define({map:Qc});function Zc(n){let e=[];for(let{head:t}of n.state.selection.ranges)e.some(i=>i.from<=t&&i.to>=t)||e.push(n.lineBlockAt(t));return e}var Ut=Y.define({create(){return O.none},update(n,e){e.isUserEvent("delete")&&e.changes.iterChangedRanges((i,s)=>n=qc(n,i,s)),n=n.map(e.changes);let t=[];for(let i of e.effects)i.is(Rs)&&!qm(n,i.value.from,i.value.to)?t.push(i.value):i.is(cn)&&(n=n.update({filter:(s,r)=>i.value.from!=s||i.value.to!=r,filterFrom:i.value.from,filterTo:i.value.to}));if(t.length){let{preparePlaceholder:i}=e.state.facet(ml),s=t.map(r=>(i?O.replace({widget:new al(i(e.state,r))}):Kc).range(r.from,r.to));n=n.update({add:s})}return e.selection&&(n=qc(n,e.selection.main.head)),n},provide:n=>C.decorations.from(n),toJSON(n,e){let t=[];return n.between(0,e.doc.length,(i,s)=>{t.push(i,s)}),t},fromJSON(n){if(!Array.isArray(n)||n.length%2)throw new RangeError("Invalid JSON for fold state");let e=[];for(let t=0;t<n.length;){let i=n[t++],s=n[t++];if(typeof i!="number"||typeof s!="number")throw new RangeError("Invalid JSON for fold state");e.push(Kc.range(i,s))}return O.set(e,!0)}});function qc(n,e,t=e){let i=!1;return n.between(e,t,(s,r)=>{s<t&&r>e&&(i=!0)}),i?n.update({filterFrom:e,filterTo:t,filter:(s,r)=>s>=t||r<=e}):n}function Ts(n,e,t){var i;let s=null;return(i=n.field(Ut,!1))===null||i===void 0||i.between(e,t,(r,o)=>{(!s||s.from>r)&&(s={from:r,to:o})}),s}function qm(n,e,t){let i=!1;return n.between(e,e,(s,r)=>{s==e&&r==t&&(i=!0)}),i}function ef(n,e){return n.field(Ut,!1)?e:e.concat(L.appendConfig.of(sf()))}var Km=n=>{for(let e of Zc(n)){let t=Ms(n.state,e.from,e.to);if(t)return n.dispatch({effects:ef(n.state,[Rs.of(t),tf(n,t)])}),!0}return!1},$m=n=>{if(!n.state.field(Ut,!1))return!1;let e=[];for(let t of Zc(n)){let i=Ts(n.state,t.from,t.to);i&&e.push(cn.of(i),tf(n,i,!1))}return e.length&&n.dispatch({effects:e}),e.length>0};function tf(n,e,t=!0){let i=n.state.doc.lineAt(e.from).number,s=n.state.doc.lineAt(e.to).number;return C.announce.of(`${n.state.phrase(t?"Folded lines":"Unfolded lines")} ${i} ${n.state.phrase("to")} ${s}.`)}var jm=n=>{let{state:e}=n,t=[];for(let i=0;i<e.doc.length;){let s=n.lineBlockAt(i),r=Ms(e,s.from,s.to);r&&t.push(Rs.of(r)),i=(r?n.lineBlockAt(r.to):s).to+1}return t.length&&n.dispatch({effects:ef(n.state,t)}),!!t.length},Um=n=>{let e=n.state.field(Ut,!1);if(!e||!e.size)return!1;let t=[];return e.between(0,n.state.doc.length,(i,s)=>{t.push(cn.of({from:i,to:s}))}),n.dispatch({effects:t}),!0};var nf=[{key:"Ctrl-Shift-[",mac:"Cmd-Alt-[",run:Km},{key:"Ctrl-Shift-]",mac:"Cmd-Alt-]",run:$m},{key:"Ctrl-Alt-[",run:jm},{key:"Ctrl-Alt-]",run:Um}],_m={placeholderDOM:null,preparePlaceholder:null,placeholderText:"\u2026"},ml=M.define({combine(n){return ue(n,_m)}});function sf(n){let e=[Ut,Ym];return n&&e.push(ml.of(n)),e}function rf(n,e){let{state:t}=n,i=t.facet(ml),s=o=>{let l=n.lineBlockAt(n.posAtDOM(o.target)),a=Ts(n.state,l.from,l.to);a&&n.dispatch({effects:cn.of(a)}),o.preventDefault()};if(i.placeholderDOM)return i.placeholderDOM(n,s,e);let r=document.createElement("span");return r.textContent=i.placeholderText,r.setAttribute("aria-label",t.phrase("folded code")),r.title=t.phrase("unfold"),r.className="cm-foldPlaceholder",r.onclick=s,r}var Kc=O.replace({widget:new class extends be{toDOM(n){return rf(n,null)}}}),al=class extends be{constructor(e){super(),this.value=e}eq(e){return this.value==e.value}toDOM(e){return rf(e,this.value)}},Gm={openText:"\u2304",closedText:"\u203A",markerDOM:null,domEventHandlers:{},foldingChanged:()=>!1},on=class extends De{constructor(e,t){super(),this.config=e,this.open=t}eq(e){return this.config==e.config&&this.open==e.open}toDOM(e){if(this.config.markerDOM)return this.config.markerDOM(this.open);let t=document.createElement("span");return t.textContent=this.open?this.config.openText:this.config.closedText,t.title=e.state.phrase(this.open?"Fold line":"Unfold line"),t}};function of(n={}){let e={...Gm,...n},t=new on(e,!0),i=new on(e,!1),s=_.fromClass(class{constructor(o){this.from=o.viewport.from,this.markers=this.buildMarkers(o)}update(o){(o.docChanged||o.viewportChanged||o.startState.facet(kt)!=o.state.facet(kt)||o.startState.field(Ut,!1)!=o.state.field(Ut,!1)||se(o.startState)!=se(o.state)||e.foldingChanged(o))&&(this.markers=this.buildMarkers(o.view))}buildMarkers(o){let l=new le;for(let a of o.viewportLineBlocks){let h=Ts(o.state,a.from,a.to)?i:Ms(o.state,a.from,a.to)?t:null;h&&l.add(a.from,a.from,h)}return l.finish()}}),{domEventHandlers:r}=e;return[s,$o({class:"cm-foldGutter",markers(o){var l;return((l=o.plugin(s))===null||l===void 0?void 0:l.markers)||H.empty},initialSpacer(){return new on(e,!1)},domEventHandlers:{...r,click:(o,l,a)=>{if(r.click&&r.click(o,l,a))return!0;let h=Ts(o.state,l.from,l.to);if(h)return o.dispatch({effects:cn.of(h)}),!0;let c=Ms(o.state,l.from,l.to);return c?(o.dispatch({effects:Rs.of(c)}),!0):!1}}}),sf()]}var Ym=C.baseTheme({".cm-foldPlaceholder":{backgroundColor:"#eee",border:"1px solid #ddd",color:"#888",borderRadius:".2em",margin:"0 1px",padding:"0 1px",cursor:"pointer"},".cm-foldGutter span":{padding:"0 1px",cursor:"pointer"}}),xi=class n{constructor(e,t){this.specs=e;let i;function s(l){let a=Ne.newName();return(i||(i=Object.create(null)))["."+a]=l,a}let r=typeof t.all=="string"?t.all:t.all?s(t.all):void 0,o=t.scope;this.scope=o instanceof Oe?l=>l.prop(yi)==o.data:o?l=>l==o:void 0,this.style=tl(e.map(l=>({tag:l.tag,class:l.class||s(Object.assign({},l,{tag:null}))})),{all:r}).style,this.module=i?new Ne(i):null,this.themeType=t.themeType}static define(e,t){return new n(e,t||{})}},hl=M.define(),lf=M.define({combine(n){return n.length?[n[0]]:null}});function sl(n){let e=n.facet(hl);return e.length?e:n.facet(lf)}function Ps(n,e){let t=[Xm],i;return n instanceof xi&&(n.module&&t.push(C.styleModule.of(n.module)),i=n.themeType),e?.fallback?t.push(lf.of(n)):i?t.push(hl.computeN([C.darkTheme],s=>s.facet(C.darkTheme)==(i=="dark")?[n]:[])):t.push(hl.of(n)),t}var cl=class{constructor(e){this.markCache=Object.create(null),this.tree=se(e.state),this.decorations=this.buildDeco(e,sl(e.state)),this.decoratedTo=e.viewport.to}update(e){let t=se(e.state),i=sl(e.state),s=i!=sl(e.startState),{viewport:r}=e.view,o=e.changes.mapPos(this.decoratedTo,1);t.length<r.to&&!s&&t.type==this.tree.type&&o>=r.to?(this.decorations=this.decorations.map(e.changes),this.decoratedTo=o):(t!=this.tree||e.viewportChanged||s)&&(this.tree=t,this.decorations=this.buildDeco(e.view,i),this.decoratedTo=r.to)}buildDeco(e,t){if(!t||!this.tree.length)return O.none;let i=new le;for(let{from:s,to:r}of e.visibleRanges)Wc(this.tree,t,(o,l,a)=>{i.add(o,l,this.markCache[a]||(this.markCache[a]=O.mark({class:a})))},s,r);return i.finish()}},Xm=Ie.high(_.fromClass(cl,{decorations:n=>n.decorations})),af=xi.define([{tag:k.meta,color:"#404740"},{tag:k.link,textDecoration:"underline"},{tag:k.heading,textDecoration:"underline",fontWeight:"bold"},{tag:k.emphasis,fontStyle:"italic"},{tag:k.strong,fontWeight:"bold"},{tag:k.strikethrough,textDecoration:"line-through"},{tag:k.keyword,color:"#708"},{tag:[k.atom,k.bool,k.url,k.contentSeparator,k.labelName],color:"#219"},{tag:[k.literal,k.inserted],color:"#164"},{tag:[k.string,k.deleted],color:"#a11"},{tag:[k.regexp,k.escape,k.special(k.string)],color:"#e40"},{tag:k.definition(k.variableName),color:"#00f"},{tag:k.local(k.variableName),color:"#30a"},{tag:[k.typeName,k.namespace],color:"#085"},{tag:k.className,color:"#167"},{tag:[k.special(k.variableName),k.macroName],color:"#256"},{tag:k.definition(k.propertyName),color:"#00c"},{tag:k.comment,color:"#940"},{tag:k.invalid,color:"#f00"}]),Jm=C.baseTheme({"&.cm-focused .cm-matchingBracket":{backgroundColor:"#328c8252"},"&.cm-focused .cm-nonmatchingBracket":{backgroundColor:"#bb555544"}}),hf=1e4,cf="()[]{}",ff=M.define({combine(n){return ue(n,{afterCursor:!0,brackets:cf,maxScanDistance:hf,renderMatch:eg})}}),Qm=O.mark({class:"cm-matchingBracket"}),Zm=O.mark({class:"cm-nonmatchingBracket"});function eg(n){let e=[],t=n.matched?Qm:Zm;return e.push(t.range(n.start.from,n.start.to)),n.end&&e.push(t.range(n.end.from,n.end.to)),e}function $c(n){let e=[],t=n.facet(ff);for(let i of n.selection.ranges){if(!i.empty)continue;let s=Ue(n,i.head,-1,t)||i.head>0&&Ue(n,i.head-1,1,t)||t.afterCursor&&(Ue(n,i.head,1,t)||i.head<n.doc.length&&Ue(n,i.head+1,-1,t));s&&(e=e.concat(t.renderMatch(s,n)))}return O.set(e,!0)}var tg=_.fromClass(class{constructor(n){this.paused=!1,this.decorations=$c(n.state)}update(n){(n.docChanged||n.selectionSet||this.paused)&&(n.view.composing?(this.decorations=this.decorations.map(n.changes),this.paused=!0):(this.decorations=$c(n.state),this.paused=!1))}},{decorations:n=>n.decorations}),ig=[tg,Jm];function uf(n={}){return[ff.of(n),ig]}var ng=new P;function fl(n,e,t){let i=n.prop(e<0?P.openedBy:P.closedBy);if(i)return i;if(n.name.length==1){let s=t.indexOf(n.name);if(s>-1&&s%2==(e<0?1:0))return[t[s+e]]}return null}function ul(n){let e=n.type.prop(ng);return e?e(n.node):n}function Ue(n,e,t,i={}){let s=i.maxScanDistance||hf,r=i.brackets||cf,o=se(n),l=o.resolveInner(e,t);for(let a=l;a;a=a.parent){let h=fl(a.type,t,r);if(h&&a.from<a.to){let c=ul(a);if(c&&(t>0?e>=c.from&&e<c.to:e>c.from&&e<=c.to))return sg(n,e,t,a,c,h,r)}}return rg(n,e,t,o,l.type,s,r)}function sg(n,e,t,i,s,r,o){let l=i.parent,a={from:s.from,to:s.to},h=0,c=l?.cursor();if(c&&(t<0?c.childBefore(i.from):c.childAfter(i.to)))do if(t<0?c.to<=i.from:c.from>=i.to){if(h==0&&r.indexOf(c.type.name)>-1&&c.from<c.to){let f=ul(c);return{start:a,end:f?{from:f.from,to:f.to}:void 0,matched:!0}}else if(fl(c.type,t,o))h++;else if(fl(c.type,-t,o)){if(h==0){let f=ul(c);return{start:a,end:f&&f.from<f.to?{from:f.from,to:f.to}:void 0,matched:!1}}h--}}while(t<0?c.prevSibling():c.nextSibling());return{start:a,matched:!1}}function rg(n,e,t,i,s,r,o){if(t<0?!e:e==n.doc.length)return null;let l=t<0?n.sliceDoc(e-1,e):n.sliceDoc(e,e+1),a=o.indexOf(l);if(a<0||a%2==0!=t>0)return null;let h={from:t<0?e-1:e,to:t>0?e+1:e},c=n.doc.iterRange(e,t>0?n.doc.length:0),f=0;for(let u=0;!c.next().done&&u<=r;){let d=c.value;t<0&&(u+=d.length);let p=e+u*t;for(let m=t>0?0:d.length-1,g=t>0?d.length:-1;m!=g;m+=t){let b=o.indexOf(d[m]);if(!(b<0||i.resolveInner(p+m,1).type!=s))if(b%2==0==t>0)f++;else{if(f==1)return{start:h,end:{from:p+m,to:p+m+1},matched:b>>1==a>>1};f--}}t>0&&(u+=d.length)}return c.done?{start:h,matched:!1}:null}function jc(n,e,t,i=0,s=0){e==null&&(e=n.search(/[^\s\u00a0]/),e==-1&&(e=n.length));let r=s;for(let o=i;o<e;o++)n.charCodeAt(o)==9?r+=t-r%t:r++;return r}var Ds=class{constructor(e,t,i,s){this.string=e,this.tabSize=t,this.indentUnit=i,this.overrideIndent=s,this.pos=0,this.start=0,this.lastColumnPos=0,this.lastColumnValue=0}eol(){return this.pos>=this.string.length}sol(){return this.pos==0}peek(){return this.string.charAt(this.pos)||void 0}next(){if(this.pos<this.string.length)return this.string.charAt(this.pos++)}eat(e){let t=this.string.charAt(this.pos),i;if(typeof e=="string"?i=t==e:i=t&&(e instanceof RegExp?e.test(t):e(t)),i)return++this.pos,t}eatWhile(e){let t=this.pos;for(;this.eat(e););return this.pos>t}eatSpace(){let e=this.pos;for(;/[\s\u00a0]/.test(this.string.charAt(this.pos));)++this.pos;return this.pos>e}skipToEnd(){this.pos=this.string.length}skipTo(e){let t=this.string.indexOf(e,this.pos);if(t>-1)return this.pos=t,!0}backUp(e){this.pos-=e}column(){return this.lastColumnPos<this.start&&(this.lastColumnValue=jc(this.string,this.start,this.tabSize,this.lastColumnPos,this.lastColumnValue),this.lastColumnPos=this.start),this.lastColumnValue}indentation(){var e;return(e=this.overrideIndent)!==null&&e!==void 0?e:jc(this.string,null,this.tabSize)}match(e,t,i){if(typeof e=="string"){let s=o=>i?o.toLowerCase():o,r=this.string.substr(this.pos,e.length);return s(r)==s(e)?(t!==!1&&(this.pos+=e.length),!0):null}else{let s=this.string.slice(this.pos).match(e);return s&&s.index>0?null:(s&&t!==!1&&(this.pos+=s[0].length),s)}}current(){return this.string.slice(this.start,this.pos)}};function og(n){return{name:n.name||"",token:n.token,blankLine:n.blankLine||(()=>{}),startState:n.startState||(()=>!0),copyState:n.copyState||lg,indent:n.indent||(()=>null),languageData:n.languageData||{},tokenTable:n.tokenTable||bl,mergeTokens:n.mergeTokens!==!1}}function lg(n){if(typeof n!="object")return n;let e={};for(let t in n){let i=n[t];e[t]=i instanceof Array?i.slice():i}return e}var Uc=new WeakMap,Os=class n extends Oe{constructor(e){let t=Tm(e.languageData),i=og(e),s,r=new class extends nn{createParse(o,l,a){return new dl(s,o,l,a)}};super(t,r,[],e.name),this.topNode=fg(t,this),s=this,this.streamParser=i,this.stateAfter=new P({perNode:!0}),this.tokenTable=e.tokenTable?new Bs(i.tokenTable):cg}static define(e){return new n(e)}getIndent(e){let t,{overrideIndentation:i}=e.options;i&&(t=Uc.get(e.state),t!=null&&t<e.pos-1e4&&(t=void 0));let s=gl(this,e.node.tree,e.node.from,e.node.from,t??e.pos),r,o;if(s?(o=s.state,r=s.pos+1):(o=this.streamParser.startState(e.unit),r=e.node.from),e.pos-r>1e4)return null;for(;r<e.pos;){let a=e.state.doc.lineAt(r),h=Math.min(e.pos,a.to);if(a.length){let c=i?i(a.from):-1,f=new Ds(a.text,e.state.tabSize,e.unit,c<0?void 0:c);for(;f.pos<h-a.from;)pf(this.streamParser.token,f,o)}else this.streamParser.blankLine(o,e.unit);if(h==e.pos)break;r=a.to+1}let l=e.lineAt(e.pos);return i&&t==null&&Uc.set(e.state,l.from),this.streamParser.indent(o,/^\s*(.*)/.exec(l.text)[1],e)}get allowsNesting(){return!1}};function gl(n,e,t,i,s){let r=t>=i&&t+e.length<=s&&e.prop(n.stateAfter);if(r)return{state:n.streamParser.copyState(r),pos:t+e.length};for(let o=e.children.length-1;o>=0;o--){let l=e.children[o],a=t+e.positions[o],h=l instanceof Q&&a<s&&gl(n,l,a,i,s);if(h)return h}return null}function df(n,e,t,i,s){if(s&&t<=0&&i>=e.length)return e;!s&&t==0&&e.type==n.topNode&&(s=!0);for(let r=e.children.length-1;r>=0;r--){let o=e.positions[r],l=e.children[r],a;if(o<i&&l instanceof Q){if(!(a=df(n,l,t-o,i-o,s)))break;return s?new Q(e.type,e.children.slice(0,r).concat(a),e.positions.slice(0,r+1),o+a.length):a}}return null}function ag(n,e,t,i,s){for(let r of e){let o=r.from+(r.openStart?25:0),l=r.to-(r.openEnd?25:0),a=o<=t&&l>t&&gl(n,r.tree,0-r.offset,t,l),h;if(a&&a.pos<=i&&(h=df(n,r.tree,t+r.offset,a.pos+r.offset,!1)))return{state:a.state,tree:h}}return{state:n.streamParser.startState(s?vt(s):4),tree:Q.empty}}var dl=class{constructor(e,t,i,s){this.lang=e,this.input=t,this.fragments=i,this.ranges=s,this.stoppedAt=null,this.chunks=[],this.chunkPos=[],this.chunk=[],this.chunkReused=void 0,this.rangeIndex=0,this.to=s[s.length-1].to;let r=ln.get(),o=s[0].from,{state:l,tree:a}=ag(e,i,o,this.to,r?.state);this.state=l,this.parsedPos=this.chunkStart=o+a.length;for(let h=0;h<a.children.length;h++)this.chunks.push(a.children[h]),this.chunkPos.push(a.positions[h]);r&&this.parsedPos<r.viewport.from-1e5&&s.some(h=>h.from<=r.viewport.from&&h.to>=r.viewport.from)&&(this.state=this.lang.streamParser.startState(vt(r.state)),r.skipUntilInView(this.parsedPos,r.viewport.from),this.parsedPos=r.viewport.from),this.moveRangeIndex()}advance(){let e=ln.get(),t=this.stoppedAt==null?this.to:Math.min(this.to,this.stoppedAt),i=Math.min(t,this.chunkStart+512);for(e&&(i=Math.min(i,e.viewport.to));this.parsedPos<i;)this.parseLine(e);return this.chunkStart<this.parsedPos&&this.finishChunk(),this.parsedPos>=t?this.finish():e&&this.parsedPos>=e.viewport.to?(e.skipUntilInView(this.parsedPos,t),this.finish()):null}stopAt(e){this.stoppedAt=e}lineAfter(e){let t=this.input.chunk(e);if(this.input.lineChunks)t==`
`&&(t="");else{let i=t.indexOf(`
`);i>-1&&(t=t.slice(0,i))}return e+t.length<=this.to?t:t.slice(0,this.to-e)}nextLine(){let e=this.parsedPos,t=this.lineAfter(e),i=e+t.length;for(let s=this.rangeIndex;;){let r=this.ranges[s].to;if(r>=i||(t=t.slice(0,r-(i-t.length)),s++,s==this.ranges.length))break;let o=this.ranges[s].from,l=this.lineAfter(o);t+=l,i=o+l.length}return{line:t,end:i}}skipGapsTo(e,t,i){for(;;){let s=this.ranges[this.rangeIndex].to,r=e+t;if(i>0?s>r:s>=r)break;let o=this.ranges[++this.rangeIndex].from;t+=o-s}return t}moveRangeIndex(){for(;this.ranges[this.rangeIndex].to<this.parsedPos;)this.rangeIndex++}emitToken(e,t,i,s){let r=4;if(this.ranges.length>1){s=this.skipGapsTo(t,s,1),t+=s;let l=this.chunk.length;s=this.skipGapsTo(i,s,-1),i+=s,r+=this.chunk.length-l}let o=this.chunk.length-4;return this.lang.streamParser.mergeTokens&&r==4&&o>=0&&this.chunk[o]==e&&this.chunk[o+2]==t?this.chunk[o+2]=i:this.chunk.push(e,t,i,r),s}parseLine(e){let{line:t,end:i}=this.nextLine(),s=0,{streamParser:r}=this.lang,o=new Ds(t,e?e.state.tabSize:4,e?vt(e.state):2);if(o.eol())r.blankLine(this.state,o.indentUnit);else for(;!o.eol();){let l=pf(r.token,o,this.state);if(l&&(s=this.emitToken(this.lang.tokenTable.resolve(l),this.parsedPos+o.start,this.parsedPos+o.pos,s)),o.start>1e4)break}this.parsedPos=i,this.moveRangeIndex(),this.parsedPos<this.to&&this.parsedPos++}finishChunk(){let e=Q.build({buffer:this.chunk,start:this.chunkStart,length:this.parsedPos-this.chunkStart,nodeSet:hg,topID:0,maxBufferLength:512,reused:this.chunkReused});e=new Q(e.type,e.children,e.positions,e.length,[[this.lang.stateAfter,this.lang.streamParser.copyState(this.state)]]),this.chunks.push(e),this.chunkPos.push(this.chunkStart-this.ranges[0].from),this.chunk=[],this.chunkReused=void 0,this.chunkStart=this.parsedPos}finish(){return new Q(this.lang.topNode,this.chunks,this.chunkPos,this.parsedPos-this.ranges[0].from).balance()}};function pf(n,e,t){e.start=e.pos;for(let i=0;i<10;i++){let s=n(e,t);if(e.pos>e.start)return s}throw new Error("Stream parser failed to advance stream.")}var bl=Object.create(null),hn=[xe.none],hg=new ws(hn),_c=[],Gc=Object.create(null),mf=Object.create(null);for(let[n,e]of[["variable","variableName"],["variable-2","variableName.special"],["string-2","string.special"],["def","variableName.definition"],["tag","tagName"],["attribute","attributeName"],["type","typeName"],["builtin","variableName.standard"],["qualifier","modifier"],["error","invalid"],["header","heading"],["property","propertyName"]])mf[n]=gf(bl,e);var Bs=class{constructor(e){this.extra=e,this.table=Object.assign(Object.create(null),mf)}resolve(e){return e?this.table[e]||(this.table[e]=gf(this.extra,e)):0}},cg=new Bs(bl);function rl(n,e){_c.indexOf(n)>-1||(_c.push(n),console.warn(e))}function gf(n,e){let t=[];for(let l of e.split(" ")){let a=[];for(let h of l.split(".")){let c=n[h]||k[h];c?typeof c=="function"?a.length?a=a.map(c):rl(h,`Modifier ${h} used at start of tag`):a.length?rl(h,`Tag ${h} used as modifier`):a=Array.isArray(c)?c:[c]:rl(h,`Unknown highlighting tag ${h}`)}for(let h of a)t.push(h)}if(!t.length)return 0;let i=e.replace(/ /g,"_"),s=i+" "+t.map(l=>l.id),r=Gc[s];if(r)return r.id;let o=Gc[s]=xe.define({id:hn.length,name:i,props:[Fc({[i]:t})]});return hn.push(o),o.id}function fg(n,e){let t=xe.define({id:hn.length,name:"Document",props:[yi.add(()=>n),Xc.add(()=>i=>e.getIndent(i))],top:!0});return hn.push(t),t}var n1={rtl:O.mark({class:"cm-iso",inclusive:!0,attributes:{dir:"rtl"},bidiIsolate:q.RTL}),ltr:O.mark({class:"cm-iso",inclusive:!0,attributes:{dir:"ltr"},bidiIsolate:q.LTR}),auto:O.mark({class:"cm-iso",inclusive:!0,attributes:{dir:"auto"},bidiIsolate:null})};var Ns=class{constructor(e,t,i,s){this.state=e,this.pos=t,this.explicit=i,this.view=s,this.abortListeners=[],this.abortOnDocChange=!1}tokenBefore(e){let t=se(this.state).resolveInner(this.pos,-1);for(;t&&e.indexOf(t.name)<0;)t=t.parent;return t?{from:t.from,to:this.pos,text:this.state.sliceDoc(t.from,this.pos),type:t.type}:null}matchBefore(e){let t=this.state.doc.lineAt(this.pos),i=Math.max(t.from,this.pos-250),s=t.text.slice(i-t.from,this.pos-t.from),r=s.search(Af(e,!1));return r<0?null:{from:i+r,to:this.pos,text:s.slice(r)}}get aborted(){return this.abortListeners==null}addEventListener(e,t,i){e=="abort"&&this.abortListeners&&(this.abortListeners.push(t),i&&i.onDocChange&&(this.abortOnDocChange=!0))}};function bf(n){let e=Object.keys(n).join(""),t=/\w/.test(e);return t&&(e=e.replace(/\w/g,"")),`[${t?"\\w":""}${e.replace(/[^\w\s]/g,"\\$&")}]`}function ug(n){let e=Object.create(null),t=Object.create(null);for(let{label:s}of n){e[s[0]]=!0;for(let r=1;r<s.length;r++)t[s[r]]=!0}let i=bf(e)+bf(t)+"*$";return[new RegExp("^"+i),new RegExp(i)]}function dg(n){let e=n.map(s=>typeof s=="string"?{label:s}:s),[t,i]=e.every(s=>/^\w+$/.test(s.label))?[/\w*$/,/\w+$/]:ug(e);return s=>{let r=s.matchBefore(i);return r||s.explicit?{from:r?r.from:s.pos,options:e,validFor:t}:null}}var Fs=class{constructor(e,t,i,s){this.completion=e,this.source=t,this.match=i,this.score=s}};function Gt(n){return n.selection.main.from}function Af(n,e){var t;let{source:i}=n,s=e&&i[0]!="^",r=i[i.length-1]!="$";return!s&&!r?n:new RegExp(`${s?"^":""}(?:${i})${r?"$":""}`,(t=n.flags)!==null&&t!==void 0?t:n.ignoreCase?"i":"")}var Bl=we.define();function pg(n,e,t,i){let{main:s}=n.selection,r=t-s.from,o=i-s.from;return{...n.changeByRange(l=>{if(l!=s&&t!=i&&n.sliceDoc(l.from+r,l.from+o)!=n.sliceDoc(t,i))return{range:l};let a=n.toText(e);return{changes:{from:l.from+r,to:i==s.from?l.to:l.from+o,insert:a},range:y.cursor(l.from+r+a.length)}}),scrollIntoView:!0,userEvent:"input.complete"}}var yf=new WeakMap;function mg(n){if(!Array.isArray(n))return n;let e=yf.get(n);return e||yf.set(n,e=dg(n)),e}var Hs=L.define(),fn=L.define(),kl=class{constructor(e){this.pattern=e,this.chars=[],this.folded=[],this.any=[],this.precise=[],this.byWord=[],this.score=0,this.matched=[];for(let t=0;t<e.length;){let i=ae(e,t),s=Me(i);this.chars.push(i);let r=e.slice(t,t+s),o=r.toUpperCase();this.folded.push(ae(o==r?r.toLowerCase():o,0)),t+=s}this.astral=e.length!=this.chars.length}ret(e,t){return this.score=e,this.matched=t,this}match(e){if(this.pattern.length==0)return this.ret(-100,[]);if(e.length<this.pattern.length)return null;let{chars:t,folded:i,any:s,precise:r,byWord:o}=this;if(t.length==1){let w=ae(e,0),x=Me(w),B=x==e.length?0:-100;if(w!=t[0])if(w==i[0])B+=-200;else return null;return this.ret(B,[0,x])}let l=e.indexOf(this.pattern);if(l==0)return this.ret(e.length==this.pattern.length?0:-100,[0,this.pattern.length]);let a=t.length,h=0;if(l<0){for(let w=0,x=Math.min(e.length,200);w<x&&h<a;){let B=ae(e,w);(B==t[h]||B==i[h])&&(s[h++]=w),w+=Me(B)}if(h<a)return null}let c=0,f=0,u=!1,d=0,p=-1,m=-1,g=/[a-z]/.test(e),b=!0;for(let w=0,x=Math.min(e.length,200),B=0;w<x&&f<a;){let v=ae(e,w);l<0&&(c<a&&v==t[c]&&(r[c++]=w),d<a&&(v==t[d]||v==i[d]?(d==0&&(p=w),m=w+1,d++):d=0));let S,A=v<255?v>=48&&v<=57||v>=97&&v<=122?2:v>=65&&v<=90?1:0:(S=Ri(v))!=S.toLowerCase()?1:S!=S.toUpperCase()?2:0;(!w||A==1&&g||B==0&&A!=0)&&(t[f]==v||i[f]==v&&(u=!0)?o[f++]=w:o.length&&(b=!1)),B=A,w+=Me(v)}return f==a&&o[0]==0&&b?this.result(-100+(u?-200:0),o,e):d==a&&p==0?this.ret(-200-e.length+(m==e.length?0:-100),[0,m]):l>-1?this.ret(-700-e.length,[l,l+this.pattern.length]):d==a?this.ret(-900-e.length,[p,m]):f==a?this.result(-100+(u?-200:0)+-700+(b?0:-1100),o,e):t.length==2?null:this.result((s[0]?-700:0)+-200+-1100,s,e)}result(e,t,i){let s=[],r=0;for(let o of t){let l=o+(this.astral?Me(ae(i,o)):1);r&&s[r-1]==o?s[r-1]=l:(s[r++]=o,s[r++]=l)}return this.ret(e-i.length,s)}},vl=class{constructor(e){this.pattern=e,this.matched=[],this.score=0,this.folded=e.toLowerCase()}match(e){if(e.length<this.pattern.length)return null;let t=e.slice(0,this.pattern.length),i=t==this.pattern?0:t.toLowerCase()==this.folded?-200:null;return i==null?null:(this.matched=[0,t.length],this.score=i+(e.length==this.pattern.length?0:-100),this)}},re=M.define({combine(n){return ue(n,{activateOnTyping:!0,activateOnCompletion:()=>!1,activateOnTypingDelay:100,selectOnOpen:!0,override:null,closeOnBlur:!0,maxRenderedOptions:100,defaultKeymap:!0,tooltipClass:()=>"",optionClass:()=>"",aboveCursor:!1,icons:!0,addToOptions:[],positionInfo:gg,filterStrict:!1,compareCompletions:(e,t)=>(e.sortText||e.label).localeCompare(t.sortText||t.label),interactionDelay:75,updateSyncTime:100},{defaultKeymap:(e,t)=>e&&t,closeOnBlur:(e,t)=>e&&t,icons:(e,t)=>e&&t,tooltipClass:(e,t)=>i=>xf(e(i),t(i)),optionClass:(e,t)=>i=>xf(e(i),t(i)),addToOptions:(e,t)=>e.concat(t),filterStrict:(e,t)=>e||t})}});function xf(n,e){return n?e?n+" "+e:n:e}function gg(n,e,t,i,s,r){let o=n.textDirection==q.RTL,l=o,a=!1,h="top",c,f,u=e.left-s.left,d=s.right-e.right,p=i.right-i.left,m=i.bottom-i.top;if(l&&u<Math.min(p,d)?l=!1:!l&&d<Math.min(p,u)&&(l=!0),p<=(l?u:d))c=Math.max(s.top,Math.min(t.top,s.bottom-m))-e.top,f=Math.min(400,l?u:d);else{a=!0,f=Math.min(400,(o?e.right:s.right-e.left)-30);let w=s.bottom-e.bottom;w>=m||w>e.top?c=t.bottom-e.top:(h="bottom",c=e.bottom-t.top)}let g=(e.bottom-e.top)/r.offsetHeight,b=(e.right-e.left)/r.offsetWidth;return{style:`${h}: ${c/g}px; max-width: ${f/b}px`,class:"cm-completionInfo-"+(a?o?"left-narrow":"right-narrow":l?"left":"right")}}var Ll=L.define();function bg(n){let e=n.addToOptions.slice();return n.icons&&e.push({render(t){let i=document.createElement("div");return i.classList.add("cm-completionIcon"),t.type&&i.classList.add(...t.type.split(/\s+/g).map(s=>"cm-completionIcon-"+s)),i.setAttribute("aria-hidden","true"),i},position:20}),e.push({render(t,i,s,r){let o=document.createElement("span");o.className="cm-completionLabel";let l=t.displayLabel||t.label,a=0;for(let h=0;h<r.length;){let c=r[h++],f=r[h++];c>a&&o.appendChild(document.createTextNode(l.slice(a,c)));let u=o.appendChild(document.createElement("span"));u.appendChild(document.createTextNode(l.slice(c,f))),u.className="cm-completionMatchedText",a=f}return a<l.length&&o.appendChild(document.createTextNode(l.slice(a))),o},position:50},{render(t){if(!t.detail)return null;let i=document.createElement("span");return i.className="cm-completionDetail",i.textContent=t.detail,i},position:80}),e.sort((t,i)=>t.position-i.position).map(t=>t.render)}function yl(n,e,t){if(n<=t)return{from:0,to:n};if(e<0&&(e=0),e<=n>>1){let s=Math.floor(e/t);return{from:s*t,to:(s+1)*t}}let i=Math.ceil((n-e)/t);return{from:n-i*t,to:n-(i-1)*t}}var Sl=class{constructor(e,t,i){this.view=e,this.stateField=t,this.applyCompletion=i,this.info=null,this.infoDestroy=null,this.placeInfoReq={read:()=>this.measureInfo(),write:a=>this.placeInfo(a),key:this},this.space=null,this.currentClass="";let s=e.state.field(t),{options:r,selected:o}=s.open,l=e.state.facet(re);this.optionContent=bg(l),this.optionClass=l.optionClass,this.tooltipClass=l.tooltipClass,this.range=yl(r.length,o,l.maxRenderedOptions),this.dom=document.createElement("div"),this.dom.className="cm-tooltip-autocomplete",this.updateTooltipClass(e.state),this.dom.addEventListener("mousedown",a=>{let{options:h}=e.state.field(t).open;for(let c=a.target,f;c&&c!=this.dom;c=c.parentNode)if(c.nodeName=="LI"&&(f=/-(\d+)$/.exec(c.id))&&+f[1]<h.length){this.applyCompletion(e,h[+f[1]]),a.preventDefault();return}if(a.target==this.list){let c=this.list.classList.contains("cm-completionListIncompleteTop")&&a.clientY<this.list.firstChild.getBoundingClientRect().top?this.range.from-1:this.list.classList.contains("cm-completionListIncompleteBottom")&&a.clientY>this.list.lastChild.getBoundingClientRect().bottom?this.range.to:null;c!=null&&(e.dispatch({effects:Ll.of(c)}),a.preventDefault())}}),this.dom.addEventListener("focusout",a=>{let h=e.state.field(this.stateField,!1);h&&h.tooltip&&e.state.facet(re).closeOnBlur&&a.relatedTarget!=e.contentDOM&&e.dispatch({effects:fn.of(null)})}),this.showOptions(r,s.id)}mount(){this.updateSel()}showOptions(e,t){this.list&&this.list.remove(),this.list=this.dom.appendChild(this.createListBox(e,t,this.range)),this.list.addEventListener("scroll",()=>{this.info&&this.view.requestMeasure(this.placeInfoReq)})}update(e){var t;let i=e.state.field(this.stateField),s=e.startState.field(this.stateField);if(this.updateTooltipClass(e.state),i!=s){let{options:r,selected:o,disabled:l}=i.open;(!s.open||s.open.options!=r)&&(this.range=yl(r.length,o,e.state.facet(re).maxRenderedOptions),this.showOptions(r,i.id)),this.updateSel(),l!=((t=s.open)===null||t===void 0?void 0:t.disabled)&&this.dom.classList.toggle("cm-tooltip-autocomplete-disabled",!!l)}}updateTooltipClass(e){let t=this.tooltipClass(e);if(t!=this.currentClass){for(let i of this.currentClass.split(" "))i&&this.dom.classList.remove(i);for(let i of t.split(" "))i&&this.dom.classList.add(i);this.currentClass=t}}positioned(e){this.space=e,this.info&&this.view.requestMeasure(this.placeInfoReq)}updateSel(){let e=this.view.state.field(this.stateField),t=e.open;(t.selected>-1&&t.selected<this.range.from||t.selected>=this.range.to)&&(this.range=yl(t.options.length,t.selected,this.view.state.facet(re).maxRenderedOptions),this.showOptions(t.options,e.id));let i=this.updateSelectedOption(t.selected);if(i){this.destroyInfo();let{completion:s}=t.options[t.selected],{info:r}=s;if(!r)return;let o=typeof r=="string"?document.createTextNode(r):r(s);if(!o)return;"then"in o?o.then(l=>{l&&this.view.state.field(this.stateField,!1)==e&&this.addInfoPane(l,s)}).catch(l=>he(this.view.state,l,"completion info")):(this.addInfoPane(o,s),i.setAttribute("aria-describedby",this.info.id))}}addInfoPane(e,t){this.destroyInfo();let i=this.info=document.createElement("div");if(i.className="cm-tooltip cm-completionInfo",i.id="cm-completionInfo-"+Math.floor(Math.random()*65535).toString(16),e.nodeType!=null)i.appendChild(e),this.infoDestroy=null;else{let{dom:s,destroy:r}=e;i.appendChild(s),this.infoDestroy=r||null}this.dom.appendChild(i),this.view.requestMeasure(this.placeInfoReq)}updateSelectedOption(e){let t=null;for(let i=this.list.firstChild,s=this.range.from;i;i=i.nextSibling,s++)i.nodeName!="LI"||!i.id?s--:s==e?i.hasAttribute("aria-selected")||(i.setAttribute("aria-selected","true"),t=i):i.hasAttribute("aria-selected")&&(i.removeAttribute("aria-selected"),i.removeAttribute("aria-describedby"));return t&&xg(this.list,t),t}measureInfo(){let e=this.dom.querySelector("[aria-selected]");if(!e||!this.info)return null;let t=this.dom.getBoundingClientRect(),i=this.info.getBoundingClientRect(),s=e.getBoundingClientRect(),r=this.space;if(!r){let o=this.dom.ownerDocument.documentElement;r={left:0,top:0,right:o.clientWidth,bottom:o.clientHeight}}return s.top>Math.min(r.bottom,t.bottom)-10||s.bottom<Math.max(r.top,t.top)+10?null:this.view.state.facet(re).positionInfo(this.view,t,s,i,r,this.dom)}placeInfo(e){this.info&&(e?(e.style&&(this.info.style.cssText=e.style),this.info.className="cm-tooltip cm-completionInfo "+(e.class||"")):this.info.style.cssText="top: -1e6px")}createListBox(e,t,i){let s=document.createElement("ul");s.id=t,s.setAttribute("role","listbox"),s.setAttribute("aria-expanded","true"),s.setAttribute("aria-label",this.view.state.phrase("Completions")),s.addEventListener("mousedown",o=>{o.target==s&&o.preventDefault()});let r=null;for(let o=i.from;o<i.to;o++){let{completion:l,match:a}=e[o],{section:h}=l;if(h){let u=typeof h=="string"?h:h.name;if(u!=r&&(o>i.from||i.from==0))if(r=u,typeof h!="string"&&h.header)s.appendChild(h.header(h));else{let d=s.appendChild(document.createElement("completion-section"));d.textContent=u}}let c=s.appendChild(document.createElement("li"));c.id=t+"-"+o,c.setAttribute("role","option");let f=this.optionClass(l);f&&(c.className=f);for(let u of this.optionContent){let d=u(l,this.view.state,this.view,a);d&&c.appendChild(d)}}return i.from&&s.classList.add("cm-completionListIncompleteTop"),i.to<e.length&&s.classList.add("cm-completionListIncompleteBottom"),s}destroyInfo(){this.info&&(this.infoDestroy&&this.infoDestroy(),this.info.remove(),this.info=null)}destroy(){this.destroyInfo()}};function yg(n,e){return t=>new Sl(t,n,e)}function xg(n,e){let t=n.getBoundingClientRect(),i=e.getBoundingClientRect(),s=t.height/n.offsetHeight;i.top<t.top?n.scrollTop-=(t.top-i.top)/s:i.bottom>t.bottom&&(n.scrollTop+=(i.bottom-t.bottom)/s)}function wf(n){return(n.boost||0)*100+(n.apply?10:0)+(n.info?5:0)+(n.type?1:0)}function wg(n,e){let t=[],i=null,s=null,r=c=>{t.push(c);let{section:f}=c.completion;if(f){i||(i=[]);let u=typeof f=="string"?f:f.name;i.some(d=>d.name==u)||i.push(typeof f=="string"?{name:u}:f)}},o=e.facet(re);for(let c of n)if(c.hasResult()){let f=c.result.getMatch;if(c.result.filter===!1)for(let u of c.result.options)r(new Fs(u,c.source,f?f(u):[],1e9-t.length));else{let u=e.sliceDoc(c.from,c.to),d,p=o.filterStrict?new vl(u):new kl(u);for(let m of c.result.options)if(d=p.match(m.label)){let g=m.displayLabel?f?f(m,d.matched):[]:d.matched,b=d.score+(m.boost||0);if(r(new Fs(m,c.source,g,b)),typeof m.section=="object"&&m.section.rank==="dynamic"){let{name:w}=m.section;s||(s=Object.create(null)),s[w]=Math.max(b,s[w]||-1e9)}}}}if(i){let c=Object.create(null),f=0,u=(d,p)=>(d.rank==="dynamic"&&p.rank==="dynamic"?s[p.name]-s[d.name]:0)||(typeof d.rank=="number"?d.rank:1e9)-(typeof p.rank=="number"?p.rank:1e9)||(d.name<p.name?-1:1);for(let d of i.sort(u))f-=1e5,c[d.name]=f;for(let d of t){let{section:p}=d.completion;p&&(d.score+=c[typeof p=="string"?p:p.name])}}let l=[],a=null,h=o.compareCompletions;for(let c of t.sort((f,u)=>u.score-f.score||h(f.completion,u.completion))){let f=c.completion;!a||a.label!=f.label||a.detail!=f.detail||a.type!=null&&f.type!=null&&a.type!=f.type||a.apply!=f.apply||a.boost!=f.boost?l.push(c):wf(c.completion)>wf(a)&&(l[l.length-1]=c),a=c.completion}return l}var Cl=class n{constructor(e,t,i,s,r,o){this.options=e,this.attrs=t,this.tooltip=i,this.timestamp=s,this.selected=r,this.disabled=o}setSelected(e,t){return e==this.selected||e>=this.options.length?this:new n(this.options,kf(t,e),this.tooltip,this.timestamp,e,this.disabled)}static build(e,t,i,s,r,o){if(s&&!o&&e.some(h=>h.isPending))return s.setDisabled();let l=wg(e,t);if(!l.length)return s&&e.some(h=>h.isPending)?s.setDisabled():null;let a=t.facet(re).selectOnOpen?0:-1;if(s&&s.selected!=a&&s.selected!=-1){let h=s.options[s.selected].completion;for(let c=0;c<l.length;c++)if(l[c].completion==h){a=c;break}}return new n(l,kf(i,a),{pos:e.reduce((h,c)=>c.hasResult()?Math.min(h,c.from):h,1e8),create:Mg,above:r.aboveCursor},s?s.timestamp:Date.now(),a,!1)}map(e){return new n(this.options,this.attrs,{...this.tooltip,pos:e.mapPos(this.tooltip.pos)},this.timestamp,this.selected,this.disabled)}setDisabled(){return new n(this.options,this.attrs,this.tooltip,this.timestamp,this.selected,!0)}},Al=class n{constructor(e,t,i){this.active=e,this.id=t,this.open=i}static start(){return new n(Cg,"cm-ac-"+Math.floor(Math.random()*2e6).toString(36),null)}update(e){let{state:t}=e,i=t.facet(re),r=(i.override||t.languageDataAt("autocomplete",Gt(t)).map(mg)).map(a=>(this.active.find(c=>c.source==a)||new ft(a,this.active.some(c=>c.state!=0)?1:0)).update(e,i));r.length==this.active.length&&r.every((a,h)=>a==this.active[h])&&(r=this.active);let o=this.open,l=e.effects.some(a=>a.is(El));o&&e.docChanged&&(o=o.map(e.changes)),e.selection||r.some(a=>a.hasResult()&&e.changes.touchesRange(a.from,a.to))||!kg(r,this.active)||l?o=Cl.build(r,t,this.id,o,i,l):o&&o.disabled&&!r.some(a=>a.isPending)&&(o=null),!o&&r.every(a=>!a.isPending)&&r.some(a=>a.hasResult())&&(r=r.map(a=>a.hasResult()?new ft(a.source,0):a));for(let a of e.effects)a.is(Ll)&&(o=o&&o.setSelected(a.value,this.id));return r==this.active&&o==this.open?this:new n(r,this.id,o)}get tooltip(){return this.open?this.open.tooltip:null}get attrs(){return this.open?this.open.attrs:this.active.length?vg:Sg}};function kg(n,e){if(n==e)return!0;for(let t=0,i=0;;){for(;t<n.length&&!n[t].hasResult();)t++;for(;i<e.length&&!e[i].hasResult();)i++;let s=t==n.length,r=i==e.length;if(s||r)return s==r;if(n[t++].result!=e[i++].result)return!1}}var vg={"aria-autocomplete":"list"},Sg={};function kf(n,e){let t={"aria-autocomplete":"list","aria-haspopup":"listbox","aria-controls":n};return e>-1&&(t["aria-activedescendant"]=n+"-"+e),t}var Cg=[];function Mf(n,e){if(n.isUserEvent("input.complete")){let i=n.annotation(Bl);if(i&&e.activateOnCompletion(i))return 12}let t=n.isUserEvent("input.type");return t&&e.activateOnTyping?5:t?1:n.isUserEvent("delete.backward")?2:n.selection?8:n.docChanged?16:0}var ft=class n{constructor(e,t,i=!1){this.source=e,this.state=t,this.explicit=i}hasResult(){return!1}get isPending(){return this.state==1}update(e,t){let i=Mf(e,t),s=this;(i&8||i&16&&this.touches(e))&&(s=new n(s.source,0)),i&4&&s.state==0&&(s=new n(this.source,1)),s=s.updateFor(e,i);for(let r of e.effects)if(r.is(Hs))s=new n(s.source,1,r.value);else if(r.is(fn))s=new n(s.source,0);else if(r.is(El))for(let o of r.value)o.source==s.source&&(s=o);return s}updateFor(e,t){return this.map(e.changes)}map(e){return this}touches(e){return e.changes.touchesRange(Gt(e.state))}},Ws=class n extends ft{constructor(e,t,i,s,r,o){super(e,3,t),this.limit=i,this.result=s,this.from=r,this.to=o}hasResult(){return!0}updateFor(e,t){var i;if(!(t&3))return this.map(e.changes);let s=this.result;s.map&&!e.changes.empty&&(s=s.map(s,e.changes));let r=e.changes.mapPos(this.from),o=e.changes.mapPos(this.to,1),l=Gt(e.state);if(l>o||!s||t&2&&(Gt(e.startState)==this.from||l<this.limit))return new ft(this.source,t&4?1:0);let a=e.changes.mapPos(this.limit);return Ag(s.validFor,e.state,r,o)?new n(this.source,this.explicit,a,s,r,o):s.update&&(s=s.update(s,r,o,new Ns(e.state,l,!1)))?new n(this.source,this.explicit,a,s,s.from,(i=s.to)!==null&&i!==void 0?i:Gt(e.state)):new ft(this.source,1,this.explicit)}map(e){if(e.empty)return this;let t=this.result.map?this.result.map(this.result,e):this.result;return t?new n(this.source,this.explicit,e.mapPos(this.limit),t,e.mapPos(this.from),e.mapPos(this.to,1)):new ft(this.source,0)}touches(e){return e.changes.touchesRange(this.from,this.to)}};function Ag(n,e,t,i){if(!n)return!1;let s=e.sliceDoc(t,i);return typeof n=="function"?n(s,t,i,e):Af(n,!0).test(s)}var El=L.define({map(n,e){return n.map(t=>t.map(e))}}),ve=Y.define({create(){return Al.start()},update(n,e){return n.update(e)},provide:n=>[Ji.from(n,e=>e.tooltip),C.contentAttributes.from(n,e=>e.attrs)]});function Rl(n,e){let t=e.completion.apply||e.completion.label,i=n.state.field(ve).active.find(s=>s.source==e.source);return i instanceof Ws?(typeof t=="string"?n.dispatch({...pg(n.state,t,i.from,i.to),annotations:Bl.of(e.completion)}):t(n,e.completion,i.from,i.to),!0):!1}var Mg=yg(ve,Rl);function Is(n,e="option"){return t=>{let i=t.state.field(ve,!1);if(!i||!i.open||i.open.disabled||Date.now()-i.open.timestamp<t.state.facet(re).interactionDelay)return!1;let s=1,r;e=="page"&&(r=Ko(t,i.open.tooltip))&&(s=Math.max(2,Math.floor(r.dom.offsetHeight/r.dom.querySelector("li").offsetHeight)-1));let{length:o}=i.open.options,l=i.open.selected>-1?i.open.selected+s*(n?1:-1):n?0:o-1;return l<0?l=e=="page"?0:o-1:l>=o&&(l=e=="page"?o-1:0),t.dispatch({effects:Ll.of(l)}),!0}}var Tg=n=>{let e=n.state.field(ve,!1);return n.state.readOnly||!e||!e.open||e.open.selected<0||e.open.disabled||Date.now()-e.open.timestamp<n.state.facet(re).interactionDelay?!1:Rl(n,e.open.options[e.open.selected])},xl=n=>n.state.field(ve,!1)?(n.dispatch({effects:Hs.of(!0)}),!0):!1,Dg=n=>{let e=n.state.field(ve,!1);return!e||!e.active.some(t=>t.state!=0)?!1:(n.dispatch({effects:fn.of(null)}),!0)},Ml=class{constructor(e,t){this.active=e,this.context=t,this.time=Date.now(),this.updates=[],this.done=void 0}},Og=50,Bg=1e3,Lg=_.fromClass(class{constructor(n){this.view=n,this.debounceUpdate=-1,this.running=[],this.debounceAccept=-1,this.pendingStart=!1,this.composing=0;for(let e of n.state.field(ve).active)e.isPending&&this.startQuery(e)}update(n){let e=n.state.field(ve),t=n.state.facet(re);if(!n.selectionSet&&!n.docChanged&&n.startState.field(ve)==e)return;let i=n.transactions.some(r=>{let o=Mf(r,t);return o&8||(r.selection||r.docChanged)&&!(o&3)});for(let r=0;r<this.running.length;r++){let o=this.running[r];if(i||o.context.abortOnDocChange&&n.docChanged||o.updates.length+n.transactions.length>Og&&Date.now()-o.time>Bg){for(let l of o.context.abortListeners)try{l()}catch(a){he(this.view.state,a)}o.context.abortListeners=null,this.running.splice(r--,1)}else o.updates.push(...n.transactions)}this.debounceUpdate>-1&&clearTimeout(this.debounceUpdate),n.transactions.some(r=>r.effects.some(o=>o.is(Hs)))&&(this.pendingStart=!0);let s=this.pendingStart?50:t.activateOnTypingDelay;if(this.debounceUpdate=e.active.some(r=>r.isPending&&!this.running.some(o=>o.active.source==r.source))?setTimeout(()=>this.startUpdate(),s):-1,this.composing!=0)for(let r of n.transactions)r.isUserEvent("input.type")?this.composing=2:this.composing==2&&r.selection&&(this.composing=3)}startUpdate(){this.debounceUpdate=-1,this.pendingStart=!1;let{state:n}=this.view,e=n.field(ve);for(let t of e.active)t.isPending&&!this.running.some(i=>i.active.source==t.source)&&this.startQuery(t);this.running.length&&e.open&&e.open.disabled&&(this.debounceAccept=setTimeout(()=>this.accept(),this.view.state.facet(re).updateSyncTime))}startQuery(n){let{state:e}=this.view,t=Gt(e),i=new Ns(e,t,n.explicit,this.view),s=new Ml(n,i);this.running.push(s),Promise.resolve(n.source(i)).then(r=>{s.context.aborted||(s.done=r||null,this.scheduleAccept())},r=>{this.view.dispatch({effects:fn.of(null)}),he(this.view.state,r)})}scheduleAccept(){this.running.every(n=>n.done!==void 0)?this.accept():this.debounceAccept<0&&(this.debounceAccept=setTimeout(()=>this.accept(),this.view.state.facet(re).updateSyncTime))}accept(){var n;this.debounceAccept>-1&&clearTimeout(this.debounceAccept),this.debounceAccept=-1;let e=[],t=this.view.state.facet(re),i=this.view.state.field(ve);for(let s=0;s<this.running.length;s++){let r=this.running[s];if(r.done===void 0)continue;if(this.running.splice(s--,1),r.done){let l=Gt(r.updates.length?r.updates[0].startState:this.view.state),a=Math.min(l,r.done.from+(r.active.explicit?0:1)),h=new Ws(r.active.source,r.active.explicit,a,r.done,r.done.from,(n=r.done.to)!==null&&n!==void 0?n:l);for(let c of r.updates)h=h.update(c,t);if(h.hasResult()){e.push(h);continue}}let o=i.active.find(l=>l.source==r.active.source);if(o&&o.isPending)if(r.done==null){let l=new ft(r.active.source,0);for(let a of r.updates)l=l.update(a,t);l.isPending||e.push(l)}else this.startQuery(o)}(e.length||i.open&&i.open.disabled)&&this.view.dispatch({effects:El.of(e)})}},{eventHandlers:{blur(n){let e=this.view.state.field(ve,!1);if(e&&e.tooltip&&this.view.state.facet(re).closeOnBlur){let t=e.open&&Ko(this.view,e.open.tooltip);(!t||!t.dom.contains(n.relatedTarget))&&setTimeout(()=>this.view.dispatch({effects:fn.of(null)}),10)}},compositionstart(){this.composing=1},compositionend(){this.composing==3&&setTimeout(()=>this.view.dispatch({effects:Hs.of(!1)}),20),this.composing=0}}}),Eg=typeof navigator=="object"&&/Win/.test(navigator.platform),Rg=Ie.highest(C.domEventHandlers({keydown(n,e){let t=e.state.field(ve,!1);if(!t||!t.open||t.open.disabled||t.open.selected<0||n.key.length>1||n.ctrlKey&&!(Eg&&n.altKey)||n.metaKey)return!1;let i=t.open.options[t.open.selected],s=t.active.find(o=>o.source==i.source),r=i.completion.commitCharacters||s.result.commitCharacters;return r&&r.indexOf(n.key)>-1&&Rl(e,i),!1}})),Tf=C.baseTheme({".cm-tooltip.cm-tooltip-autocomplete":{"& > ul":{fontFamily:"monospace",whiteSpace:"nowrap",overflow:"hidden auto",maxWidth_fallback:"700px",maxWidth:"min(700px, 95vw)",minWidth:"250px",maxHeight:"10em",height:"100%",listStyle:"none",margin:0,padding:0,"& > li, & > completion-section":{padding:"1px 3px",lineHeight:1.2},"& > li":{overflowX:"hidden",textOverflow:"ellipsis",cursor:"pointer"},"& > completion-section":{display:"list-item",borderBottom:"1px solid silver",paddingLeft:"0.5em",opacity:.7}}},"&light .cm-tooltip-autocomplete ul li[aria-selected]":{background:"#17c",color:"white"},"&light .cm-tooltip-autocomplete-disabled ul li[aria-selected]":{background:"#777"},"&dark .cm-tooltip-autocomplete ul li[aria-selected]":{background:"#347",color:"white"},"&dark .cm-tooltip-autocomplete-disabled ul li[aria-selected]":{background:"#444"},".cm-completionListIncompleteTop:before, .cm-completionListIncompleteBottom:after":{content:'"\xB7\xB7\xB7"',opacity:.5,display:"block",textAlign:"center",cursor:"pointer"},".cm-tooltip.cm-completionInfo":{position:"absolute",padding:"3px 9px",width:"max-content",maxWidth:"400px",boxSizing:"border-box",whiteSpace:"pre-line"},".cm-completionInfo.cm-completionInfo-left":{right:"100%"},".cm-completionInfo.cm-completionInfo-right":{left:"100%"},".cm-completionInfo.cm-completionInfo-left-narrow":{right:"30px"},".cm-completionInfo.cm-completionInfo-right-narrow":{left:"30px"},"&light .cm-snippetField":{backgroundColor:"#00000022"},"&dark .cm-snippetField":{backgroundColor:"#ffffff22"},".cm-snippetFieldPosition":{verticalAlign:"text-top",width:0,height:"1.15em",display:"inline-block",margin:"0 -0.7px -.7em",borderLeft:"1.4px dotted #888"},".cm-completionMatchedText":{textDecoration:"underline"},".cm-completionDetail":{marginLeft:"0.5em",fontStyle:"italic"},".cm-completionIcon":{fontSize:"90%",width:".8em",display:"inline-block",textAlign:"center",paddingRight:".6em",opacity:"0.6",boxSizing:"content-box"},".cm-completionIcon-function, .cm-completionIcon-method":{"&:after":{content:"'\u0192'"}},".cm-completionIcon-class":{"&:after":{content:"'\u25CB'"}},".cm-completionIcon-interface":{"&:after":{content:"'\u25CC'"}},".cm-completionIcon-variable":{"&:after":{content:"'\u{1D465}'"}},".cm-completionIcon-constant":{"&:after":{content:"'\u{1D436}'"}},".cm-completionIcon-type":{"&:after":{content:"'\u{1D461}'"}},".cm-completionIcon-enum":{"&:after":{content:"'\u222A'"}},".cm-completionIcon-property":{"&:after":{content:"'\u25A1'"}},".cm-completionIcon-keyword":{"&:after":{content:"'\u{1F511}\uFE0E'"}},".cm-completionIcon-namespace":{"&:after":{content:"'\u25A2'"}},".cm-completionIcon-text":{"&:after":{content:"'abc'",fontSize:"50%",verticalAlign:"middle"}}}),Tl=class{constructor(e,t,i,s){this.field=e,this.line=t,this.from=i,this.to=s}},Dl=class n{constructor(e,t,i){this.field=e,this.from=t,this.to=i}map(e){let t=e.mapPos(this.from,-1,ne.TrackDel),i=e.mapPos(this.to,1,ne.TrackDel);return t==null||i==null?null:new n(this.field,t,i)}},Ol=class n{constructor(e,t){this.lines=e,this.fieldPositions=t}instantiate(e,t){let i=[],s=[t],r=e.doc.lineAt(t),o=/^\s*/.exec(r.text)[0];for(let a of this.lines){if(i.length){let h=o,c=/^\t*/.exec(a)[0].length;for(let f=0;f<c;f++)h+=e.facet(wi);s.push(t+h.length-c),a=h+a.slice(c)}i.push(a),t+=a.length+1}let l=this.fieldPositions.map(a=>new Dl(a.field,s[a.line]+a.from,s[a.line]+a.to));return{text:i,ranges:l}}static parse(e){let t=[],i=[],s=[],r;for(let o of e.split(/\r\n?|\n/)){for(;r=/[#$]\{(?:(\d+)(?::([^{}]*))?|((?:\\[{}]|[^{}])*))\}/.exec(o);){let l=r[1]?+r[1]:null,a=r[2]||r[3]||"",h=-1;l===0&&(l=1e9);let c=a.replace(/\\[{}]/g,f=>f[1]);for(let f=0;f<t.length;f++)(l!=null?t[f].seq==l:c&&t[f].name==c)&&(h=f);if(h<0){let f=0;for(;f<t.length&&(l==null||t[f].seq!=null&&t[f].seq<l);)f++;t.splice(f,0,{seq:l,name:c}),h=f;for(let u of s)u.field>=h&&u.field++}for(let f of s)if(f.line==i.length&&f.from>r.index){let u=r[2]?3+(r[1]||"").length:2;f.from-=u,f.to-=u}s.push(new Tl(h,i.length,r.index,r.index+c.length)),o=o.slice(0,r.index)+a+o.slice(r.index+r[0].length)}o=o.replace(/\\([{}])/g,(l,a,h)=>{for(let c of s)c.line==i.length&&c.from>h&&(c.from--,c.to--);return a}),i.push(o)}return new n(i,s)}},Pg=O.widget({widget:new class extends be{toDOM(){let n=document.createElement("span");return n.className="cm-snippetFieldPosition",n}ignoreEvent(){return!1}}}),Ig=O.mark({class:"cm-snippetField"}),vi=class n{constructor(e,t){this.ranges=e,this.active=t,this.deco=O.set(e.map(i=>(i.from==i.to?Pg:Ig).range(i.from,i.to)),!0)}map(e){let t=[];for(let i of this.ranges){let s=i.map(e);if(!s)return null;t.push(s)}return new n(t,this.active)}selectionInsideField(e){return e.ranges.every(t=>this.ranges.some(i=>i.field==this.active&&i.from<=t.from&&i.to>=t.to))}},pn=L.define({map(n,e){return n&&n.map(e)}}),Ng=L.define(),un=Y.define({create(){return null},update(n,e){for(let t of e.effects){if(t.is(pn))return t.value;if(t.is(Ng)&&n)return new vi(n.ranges,t.value)}return n&&e.docChanged&&(n=n.map(e.changes)),n&&e.selection&&!n.selectionInsideField(e.selection)&&(n=null),n},provide:n=>C.decorations.from(n,e=>e?e.deco:O.none)});function Pl(n,e){return y.create(n.filter(t=>t.field==e).map(t=>y.range(t.from,t.to)))}function Fg(n){let e=Ol.parse(n);return(t,i,s,r)=>{let{text:o,ranges:l}=e.instantiate(t.state,s),{main:a}=t.state.selection,h={changes:{from:s,to:r==a.from?a.to:r,insert:N.of(o)},scrollIntoView:!0,annotations:i?[Bl.of(i),te.userEvent.of("input.complete")]:void 0};if(l.length&&(h.selection=Pl(l,0)),l.some(c=>c.field>0)){let c=new vi(l,0),f=h.effects=[pn.of(c)];t.state.field(un,!1)===void 0&&f.push(L.appendConfig.of([un,qg,Kg,Tf]))}t.dispatch(t.state.update(h))}}function Df(n){return({state:e,dispatch:t})=>{let i=e.field(un,!1);if(!i||n<0&&i.active==0)return!1;let s=i.active+n,r=n>0&&!i.ranges.some(o=>o.field==s+n);return t(e.update({selection:Pl(i.ranges,s),effects:pn.of(r?null:new vi(i.ranges,s)),scrollIntoView:!0})),!0}}var Hg=({state:n,dispatch:e})=>n.field(un,!1)?(e(n.update({effects:pn.of(null)})),!0):!1,Wg=Df(1),Vg=Df(-1);var zg=[{key:"Tab",run:Wg,shift:Vg},{key:"Escape",run:Hg}],vf=M.define({combine(n){return n.length?n[0]:zg}}),qg=Ie.highest(bt.compute([vf],n=>n.facet(vf)));function Of(n,e){return{...e,apply:Fg(n)}}var Kg=C.domEventHandlers({mousedown(n,e){let t=e.state.field(un,!1),i;if(!t||(i=e.posAtCoords({x:n.clientX,y:n.clientY}))==null)return!1;let s=t.ranges.find(r=>r.from<=i&&r.to>=i);return!s||s.field==t.active?!1:(e.dispatch({selection:Pl(t.ranges,s.field),effects:pn.of(t.ranges.some(r=>r.field>s.field)?new vi(t.ranges,s.field):null),scrollIntoView:!0}),!0)}});var dn={brackets:["(","[","{","'",'"'],before:")]}:;>",stringPrefixes:[]},_t=L.define({map(n,e){let t=e.mapPos(n,-1,ne.TrackAfter);return t??void 0}}),Il=new class extends Pe{};Il.startSide=1;Il.endSide=-1;var Bf=Y.define({create(){return H.empty},update(n,e){if(n=n.map(e.changes),e.selection){let t=e.state.doc.lineAt(e.selection.main.head);n=n.update({filter:i=>i>=t.from&&i<=t.to})}for(let t of e.effects)t.is(_t)&&(n=n.update({add:[Il.range(t.value,t.value+1)]}));return n}});function Lf(){return[jg,Bf]}var wl="()[]{}<>\xAB\xBB\xBB\xAB\uFF3B\uFF3D\uFF5B\uFF5D";function Ef(n){for(let e=0;e<wl.length;e+=2)if(wl.charCodeAt(e)==n)return wl.charAt(e+1);return Ri(n<128?n:n+1)}function Rf(n,e){return n.languageDataAt("closeBrackets",e)[0]||dn}var $g=typeof navigator=="object"&&/Android\b/.test(navigator.userAgent),jg=C.inputHandler.of((n,e,t,i)=>{if(($g?n.composing:n.compositionStarted)||n.state.readOnly)return!1;let s=n.state.selection.main;if(i.length>2||i.length==2&&Me(ae(i,0))==1||e!=s.from||t!=s.to)return!1;let r=_g(n.state,i);return r?(n.dispatch(r),!0):!1}),Ug=({state:n,dispatch:e})=>{if(n.readOnly)return!1;let i=Rf(n,n.selection.main.head).brackets||dn.brackets,s=null,r=n.changeByRange(o=>{if(o.empty){let l=Gg(n.doc,o.head);for(let a of i)if(a==l&&Vs(n.doc,o.head)==Ef(ae(a,0)))return{changes:{from:o.head-a.length,to:o.head+a.length},range:y.cursor(o.head-a.length)}}return{range:s=o}});return s||e(n.update(r,{scrollIntoView:!0,userEvent:"delete.backward"})),!s},Pf=[{key:"Backspace",run:Ug}];function _g(n,e){let t=Rf(n,n.selection.main.head),i=t.brackets||dn.brackets;for(let s of i){let r=Ef(ae(s,0));if(e==s)return r==s?Jg(n,s,i.indexOf(s+s+s)>-1,t):Yg(n,s,r,t.before||dn.before);if(e==r&&If(n,n.selection.main.from))return Xg(n,s,r)}return null}function If(n,e){let t=!1;return n.field(Bf).between(0,n.doc.length,i=>{i==e&&(t=!0)}),t}function Vs(n,e){let t=n.sliceString(e,e+2);return t.slice(0,Me(ae(t,0)))}function Gg(n,e){let t=n.sliceString(e-2,e);return Me(ae(t,0))==t.length?t:t.slice(1)}function Yg(n,e,t,i){let s=null,r=n.changeByRange(o=>{if(!o.empty)return{changes:[{insert:e,from:o.from},{insert:t,from:o.to}],effects:_t.of(o.to+e.length),range:y.range(o.anchor+e.length,o.head+e.length)};let l=Vs(n.doc,o.head);return!l||/\s/.test(l)||i.indexOf(l)>-1?{changes:{insert:e+t,from:o.head},effects:_t.of(o.head+e.length),range:y.cursor(o.head+e.length)}:{range:s=o}});return s?null:n.update(r,{scrollIntoView:!0,userEvent:"input.type"})}function Xg(n,e,t){let i=null,s=n.changeByRange(r=>r.empty&&Vs(n.doc,r.head)==t?{changes:{from:r.head,to:r.head+t.length,insert:t},range:y.cursor(r.head+t.length)}:i={range:r});return i?null:n.update(s,{scrollIntoView:!0,userEvent:"input.type"})}function Jg(n,e,t,i){let s=i.stringPrefixes||dn.stringPrefixes,r=null,o=n.changeByRange(l=>{if(!l.empty)return{changes:[{insert:e,from:l.from},{insert:e,from:l.to}],effects:_t.of(l.to+e.length),range:y.range(l.anchor+e.length,l.head+e.length)};let a=l.head,h=Vs(n.doc,a),c;if(h==e){if(Sf(n,a))return{changes:{insert:e+e,from:a},effects:_t.of(a+e.length),range:y.cursor(a+e.length)};if(If(n,a)){let u=t&&n.sliceDoc(a,a+e.length*3)==e+e+e?e+e+e:e;return{changes:{from:a,to:a+u.length,insert:u},range:y.cursor(a+u.length)}}}else{if(t&&n.sliceDoc(a-2*e.length,a)==e+e&&(c=Cf(n,a-2*e.length,s))>-1&&Sf(n,c))return{changes:{insert:e+e+e+e,from:a},effects:_t.of(a+e.length),range:y.cursor(a+e.length)};if(n.charCategorizer(a)(h)!=$.Word&&Cf(n,a,s)>-1&&!Qg(n,a,e,s))return{changes:{insert:e+e,from:a},effects:_t.of(a+e.length),range:y.cursor(a+e.length)}}return{range:r=l}});return r?null:n.update(o,{scrollIntoView:!0,userEvent:"input.type"})}function Sf(n,e){let t=se(n).resolveInner(e+1);return t.parent&&t.from==e}function Qg(n,e,t,i){let s=se(n).resolveInner(e,-1),r=i.reduce((o,l)=>Math.max(o,l.length),0);for(let o=0;o<5;o++){let l=n.sliceDoc(s.from,Math.min(s.to,s.from+t.length+r)),a=l.indexOf(t);if(!a||a>-1&&i.indexOf(l.slice(0,a))>-1){let c=s.firstChild;for(;c&&c.from==s.from&&c.to-c.from>t.length+a;){if(n.sliceDoc(c.to-t.length,c.to)==t)return!1;c=c.firstChild}return!0}let h=s.to==e&&s.parent;if(!h)break;s=h}return!1}function Cf(n,e,t){let i=n.charCategorizer(e);if(i(n.sliceDoc(e-1,e))!=$.Word)return e;for(let s of t){let r=e-s.length;if(n.sliceDoc(r,e)==s&&i(n.sliceDoc(r-1,r))!=$.Word)return r}return-1}function Nf(n={}){return[Rg,ve,re.of(n),Lg,Zg,Tf]}var Nl=[{key:"Ctrl-Space",run:xl},{mac:"Alt-`",run:xl},{mac:"Alt-i",run:xl},{key:"Escape",run:Dg},{key:"ArrowDown",run:Is(!0)},{key:"ArrowUp",run:Is(!1)},{key:"PageDown",run:Is(!0,"page")},{key:"PageUp",run:Is(!1,"page")},{key:"Enter",run:Tg}],Zg=Ie.highest(bt.computeN([re],n=>n.facet(re).defaultKeymap?[Nl]:[]));var e0=n=>{let{state:e}=n,t=e.doc.lineAt(e.selection.main.from),i=ql(n.state,t.from);return i.line?t0(n):i.block?n0(n):!1};function zl(n,e){return({state:t,dispatch:i})=>{if(t.readOnly)return!1;let s=n(e,t);return s?(i(t.update(s)),!0):!1}}var t0=zl(o0,0);var i0=zl(jf,0);var n0=zl((n,e)=>jf(n,e,r0(e)),0);function ql(n,e){let t=n.languageDataAt("commentTokens",e,1);return t.length?t[0]:{}}var mn=50;function s0(n,{open:e,close:t},i,s){let r=n.sliceDoc(i-mn,i),o=n.sliceDoc(s,s+mn),l=/\s*$/.exec(r)[0].length,a=/^\s*/.exec(o)[0].length,h=r.length-l;if(r.slice(h-e.length,h)==e&&o.slice(a,a+t.length)==t)return{open:{pos:i-l,margin:l&&1},close:{pos:s+a,margin:a&&1}};let c,f;s-i<=2*mn?c=f=n.sliceDoc(i,s):(c=n.sliceDoc(i,i+mn),f=n.sliceDoc(s-mn,s));let u=/^\s*/.exec(c)[0].length,d=/\s*$/.exec(f)[0].length,p=f.length-d-t.length;return c.slice(u,u+e.length)==e&&f.slice(p,p+t.length)==t?{open:{pos:i+u+e.length,margin:/\s/.test(c.charAt(u+e.length))?1:0},close:{pos:s-d-t.length,margin:/\s/.test(f.charAt(p-1))?1:0}}:null}function r0(n){let e=[];for(let t of n.selection.ranges){let i=n.doc.lineAt(t.from),s=t.to<=i.to?i:n.doc.lineAt(t.to);s.from>i.from&&s.from==t.to&&(s=t.to==i.to+1?i:n.doc.lineAt(t.to-1));let r=e.length-1;r>=0&&e[r].to>i.from?e[r].to=s.to:e.push({from:i.from+/^\s*/.exec(i.text)[0].length,to:s.to})}return e}function jf(n,e,t=e.selection.ranges){let i=t.map(r=>ql(e,r.from).block);if(!i.every(r=>r))return null;let s=t.map((r,o)=>s0(e,i[o],r.from,r.to));if(n!=2&&!s.every(r=>r))return{changes:e.changes(t.map((r,o)=>s[o]?[]:[{from:r.from,insert:i[o].open+" "},{from:r.to,insert:" "+i[o].close}]))};if(n!=1&&s.some(r=>r)){let r=[];for(let o=0,l;o<s.length;o++)if(l=s[o]){let a=i[o],{open:h,close:c}=l;r.push({from:h.pos-a.open.length,to:h.pos+h.margin},{from:c.pos-c.margin,to:c.pos+a.close.length})}return{changes:r}}return null}function o0(n,e,t=e.selection.ranges){let i=[],s=-1;e:for(let{from:r,to:o}of t){let l=i.length,a=1e9,h;for(let c=r;c<=o;){let f=e.doc.lineAt(c);if(h==null&&(h=ql(e,f.from).line,!h))continue e;if(f.from>s&&(r==o||o>f.from)){s=f.from;let u=/^\s*/.exec(f.text)[0].length,d=u==f.length,p=f.text.slice(u,u+h.length)==h?u:-1;u<f.text.length&&u<a&&(a=u),i.push({line:f,comment:p,token:h,indent:u,empty:d,single:!1})}c=f.to+1}if(a<1e9)for(let c=l;c<i.length;c++)i[c].indent<i[c].line.text.length&&(i[c].indent=a);i.length==l+1&&(i[l].single=!0)}if(n!=2&&i.some(r=>r.comment<0&&(!r.empty||r.single))){let r=[];for(let{line:l,token:a,indent:h,empty:c,single:f}of i)(f||!c)&&r.push({from:l.from+h,insert:a+" "});let o=e.changes(r);return{changes:o,selection:e.selection.map(o,1)}}else if(n!=1&&i.some(r=>r.comment>=0)){let r=[];for(let{line:o,comment:l,token:a}of i)if(l>=0){let h=o.from+l,c=h+a.length;o.text[c-o.from]==" "&&c++,r.push({from:h,to:c})}return{changes:r}}return null}var Hl=we.define(),l0=we.define(),a0=M.define(),Uf=M.define({combine(n){return ue(n,{minDepth:100,newGroupDelay:500,joinToEvent:(e,t)=>t},{minDepth:Math.max,newGroupDelay:Math.min,joinToEvent:(e,t)=>(i,s)=>e(i,s)||t(i,s)})}}),_f=Y.define({create(){return Yt.empty},update(n,e){let t=e.state.facet(Uf),i=e.annotation(Hl);if(i){let a=_e.fromTransaction(e,i.selection),h=i.side,c=h==0?n.undone:n.done;return a?c=qs(c,c.length,t.minDepth,a):c=Xf(c,e.startState.selection),new Yt(h==0?i.rest:c,h==0?c:i.rest)}let s=e.annotation(l0);if((s=="full"||s=="before")&&(n=n.isolate()),e.annotation(te.addToHistory)===!1)return e.changes.empty?n:n.addMapping(e.changes.desc);let r=_e.fromTransaction(e),o=e.annotation(te.time),l=e.annotation(te.userEvent);return r?n=n.addChanges(r,o,l,t,e):e.selection&&(n=n.addSelection(e.startState.selection,o,l,t.newGroupDelay)),(s=="full"||s=="after")&&(n=n.isolate()),n},toJSON(n){return{done:n.done.map(e=>e.toJSON()),undone:n.undone.map(e=>e.toJSON())}},fromJSON(n){return new Yt(n.done.map(_e.fromJSON),n.undone.map(_e.fromJSON))}});function Gf(n={}){return[_f,Uf.of(n),C.domEventHandlers({beforeinput(e,t){let i=e.inputType=="historyUndo"?gn:e.inputType=="historyRedo"?Si:null;return i?(e.preventDefault(),i(t)):!1}})]}function Ks(n,e){return function({state:t,dispatch:i}){if(!e&&t.readOnly)return!1;let s=t.field(_f,!1);if(!s)return!1;let r=s.pop(n,t,e);return r?(i(r),!0):!1}}var gn=Ks(0,!1),Si=Ks(1,!1),h0=Ks(0,!0),c0=Ks(1,!0);var _e=class n{constructor(e,t,i,s,r){this.changes=e,this.effects=t,this.mapped=i,this.startSelection=s,this.selectionsAfter=r}setSelAfter(e){return new n(this.changes,this.effects,this.mapped,this.startSelection,e)}toJSON(){var e,t,i;return{changes:(e=this.changes)===null||e===void 0?void 0:e.toJSON(),mapped:(t=this.mapped)===null||t===void 0?void 0:t.toJSON(),startSelection:(i=this.startSelection)===null||i===void 0?void 0:i.toJSON(),selectionsAfter:this.selectionsAfter.map(s=>s.toJSON())}}static fromJSON(e){return new n(e.changes&&me.fromJSON(e.changes),[],e.mapped&&rt.fromJSON(e.mapped),e.startSelection&&y.fromJSON(e.startSelection),e.selectionsAfter.map(y.fromJSON))}static fromTransaction(e,t){let i=Ve;for(let s of e.startState.facet(a0)){let r=s(e);r.length&&(i=i.concat(r))}return!i.length&&e.changes.empty?null:new n(e.changes.invert(e.startState.doc),i,void 0,t||e.startState.selection,Ve)}static selection(e){return new n(void 0,Ve,void 0,void 0,e)}};function qs(n,e,t,i){let s=e+1>t+20?e-t-1:0,r=n.slice(s,e);return r.push(i),r}function f0(n,e){let t=[],i=!1;return n.iterChangedRanges((s,r)=>t.push(s,r)),e.iterChangedRanges((s,r,o,l)=>{for(let a=0;a<t.length;){let h=t[a++],c=t[a++];l>=h&&o<=c&&(i=!0)}}),i}function u0(n,e){return n.ranges.length==e.ranges.length&&n.ranges.filter((t,i)=>t.empty!=e.ranges[i].empty).length===0}function Yf(n,e){return n.length?e.length?n.concat(e):n:e}var Ve=[],d0=200;function Xf(n,e){if(n.length){let t=n[n.length-1],i=t.selectionsAfter.slice(Math.max(0,t.selectionsAfter.length-d0));return i.length&&i[i.length-1].eq(e)?n:(i.push(e),qs(n,n.length-1,1e9,t.setSelAfter(i)))}else return[_e.selection([e])]}function p0(n){let e=n[n.length-1],t=n.slice();return t[n.length-1]=e.setSelAfter(e.selectionsAfter.slice(0,e.selectionsAfter.length-1)),t}function Fl(n,e){if(!n.length)return n;let t=n.length,i=Ve;for(;t;){let s=m0(n[t-1],e,i);if(s.changes&&!s.changes.empty||s.effects.length){let r=n.slice(0,t);return r[t-1]=s,r}else e=s.mapped,t--,i=s.selectionsAfter}return i.length?[_e.selection(i)]:Ve}function m0(n,e,t){let i=Yf(n.selectionsAfter.length?n.selectionsAfter.map(l=>l.map(e)):Ve,t);if(!n.changes)return _e.selection(i);let s=n.changes.map(e),r=e.mapDesc(n.changes,!0),o=n.mapped?n.mapped.composeDesc(r):r;return new _e(s,L.mapEffects(n.effects,e),o,n.startSelection.map(r),i)}var g0=/^(input\.type|delete)($|\.)/,Yt=class n{constructor(e,t,i=0,s=void 0){this.done=e,this.undone=t,this.prevTime=i,this.prevUserEvent=s}isolate(){return this.prevTime?new n(this.done,this.undone):this}addChanges(e,t,i,s,r){let o=this.done,l=o[o.length-1];return l&&l.changes&&!l.changes.empty&&e.changes&&(!i||g0.test(i))&&(!l.selectionsAfter.length&&t-this.prevTime<s.newGroupDelay&&s.joinToEvent(r,f0(l.changes,e.changes))||i=="input.type.compose")?o=qs(o,o.length-1,s.minDepth,new _e(e.changes.compose(l.changes),Yf(L.mapEffects(e.effects,l.changes),l.effects),l.mapped,l.startSelection,Ve)):o=qs(o,o.length,s.minDepth,e),new n(o,Ve,t,i)}addSelection(e,t,i,s){let r=this.done.length?this.done[this.done.length-1].selectionsAfter:Ve;return r.length>0&&t-this.prevTime<s&&i==this.prevUserEvent&&i&&/^select($|\.)/.test(i)&&u0(r[r.length-1],e)?this:new n(Xf(this.done,e),this.undone,t,i)}addMapping(e){return new n(Fl(this.done,e),Fl(this.undone,e),this.prevTime,this.prevUserEvent)}pop(e,t,i){let s=e==0?this.done:this.undone;if(s.length==0)return null;let r=s[s.length-1],o=r.selectionsAfter[0]||(r.startSelection?r.startSelection.map(r.changes.invertedDesc,1):t.selection);if(i&&r.selectionsAfter.length)return t.update({selection:r.selectionsAfter[r.selectionsAfter.length-1],annotations:Hl.of({side:e,rest:p0(s),selection:o}),userEvent:e==0?"select.undo":"select.redo",scrollIntoView:!0});if(r.changes){let l=s.length==1?Ve:s.slice(0,s.length-1);return r.mapped&&(l=Fl(l,r.mapped)),t.update({changes:r.changes,selection:r.startSelection,effects:r.effects,annotations:Hl.of({side:e,rest:l,selection:o}),filter:!1,userEvent:e==0?"undo":"redo",scrollIntoView:!0})}else return null}};Yt.empty=new Yt(Ve,Ve);var Jf=[{key:"Mod-z",run:gn,preventDefault:!0},{key:"Mod-y",mac:"Mod-Shift-z",run:Si,preventDefault:!0},{linux:"Ctrl-Shift-z",run:Si,preventDefault:!0},{key:"Mod-u",run:h0,preventDefault:!0},{key:"Alt-u",mac:"Mod-Shift-u",run:c0,preventDefault:!0}];function Ci(n,e){return y.create(n.ranges.map(e),n.mainIndex)}function Ge(n,e){return n.update({selection:e,scrollIntoView:!0,userEvent:"select"})}function Ye({state:n,dispatch:e},t){let i=Ci(n.selection,t);return i.eq(n.selection,!0)?!1:(e(Ge(n,i)),!0)}function $s(n,e){return y.cursor(e?n.to:n.from)}function Qf(n,e){return Ye(n,t=>t.empty?n.moveByChar(t,e):$s(t,e))}function de(n){return n.textDirectionAt(n.state.selection.main.head)==q.LTR}var Zf=n=>Qf(n,!de(n)),eu=n=>Qf(n,de(n));function tu(n,e){return Ye(n,t=>t.empty?n.moveByGroup(t,e):$s(t,e))}var b0=n=>tu(n,!de(n)),y0=n=>tu(n,de(n));var k1=typeof Intl<"u"&&Intl.Segmenter?new Intl.Segmenter(void 0,{granularity:"word"}):null;function x0(n,e,t){if(e.type.prop(t))return!0;let i=e.to-e.from;return i&&(i>2||/[^\s,.;:]/.test(n.sliceDoc(e.from,e.to)))||e.firstChild}function js(n,e,t){let i=se(n).resolveInner(e.head),s=t?P.closedBy:P.openedBy;for(let a=e.head;;){let h=t?i.childAfter(a):i.childBefore(a);if(!h)break;x0(n,h,s)?i=h:a=t?h.to:h.from}let r=i.type.prop(s),o,l;return r&&(o=t?Ue(n,i.from,1):Ue(n,i.to,-1))&&o.matched?l=t?o.end.to:o.end.from:l=t?i.to:i.from,y.cursor(l,t?-1:1)}var w0=n=>Ye(n,e=>js(n.state,e,!de(n))),k0=n=>Ye(n,e=>js(n.state,e,de(n)));function iu(n,e){return Ye(n,t=>{if(!t.empty)return $s(t,e);let i=n.moveVertically(t,e);return i.head!=t.head?i:n.moveToLineBoundary(t,e)})}var nu=n=>iu(n,!1),su=n=>iu(n,!0);function ru(n){let e=n.scrollDOM.clientHeight<n.scrollDOM.scrollHeight-2,t=0,i=0,s;if(e){for(let r of n.state.facet(C.scrollMargins)){let o=r(n);o?.top&&(t=Math.max(o?.top,t)),o?.bottom&&(i=Math.max(o?.bottom,i))}s=n.scrollDOM.clientHeight-t-i}else s=(n.dom.ownerDocument.defaultView||window).innerHeight;return{marginTop:t,marginBottom:i,selfScroll:e,height:Math.max(n.defaultLineHeight,s-5)}}function ou(n,e){let t=ru(n),{state:i}=n,s=Ci(i.selection,o=>o.empty?n.moveVertically(o,e,t.height):$s(o,e));if(s.eq(i.selection))return!1;let r;if(t.selfScroll){let o=n.coordsAtPos(i.selection.main.head),l=n.scrollDOM.getBoundingClientRect(),a=l.top+t.marginTop,h=l.bottom-t.marginBottom;o&&o.top>a&&o.bottom<h&&(r=C.scrollIntoView(s.main.head,{y:"start",yMargin:o.top-a}))}return n.dispatch(Ge(i,s),{effects:r}),!0}var Ff=n=>ou(n,!1),Wl=n=>ou(n,!0);function St(n,e,t){let i=n.lineBlockAt(e.head),s=n.moveToLineBoundary(e,t);if(s.head==e.head&&s.head!=(t?i.to:i.from)&&(s=n.moveToLineBoundary(e,t,!1)),!t&&s.head==i.from&&i.length){let r=/^\s*/.exec(n.state.sliceDoc(i.from,Math.min(i.from+100,i.to)))[0].length;r&&e.head!=i.from+r&&(s=y.cursor(i.from+r))}return s}var v0=n=>Ye(n,e=>St(n,e,!0)),S0=n=>Ye(n,e=>St(n,e,!1)),C0=n=>Ye(n,e=>St(n,e,!de(n))),A0=n=>Ye(n,e=>St(n,e,de(n))),M0=n=>Ye(n,e=>y.cursor(n.lineBlockAt(e.head).from,1)),T0=n=>Ye(n,e=>y.cursor(n.lineBlockAt(e.head).to,-1));function D0(n,e,t){let i=!1,s=Ci(n.selection,r=>{let o=Ue(n,r.head,-1)||Ue(n,r.head,1)||r.head>0&&Ue(n,r.head-1,1)||r.head<n.doc.length&&Ue(n,r.head+1,-1);if(!o||!o.end)return r;i=!0;let l=o.start.from==r.head?o.end.to:o.end.from;return t?y.range(r.anchor,l):y.cursor(l)});return i?(e(Ge(n,s)),!0):!1}var O0=({state:n,dispatch:e})=>D0(n,e,!1);function ze(n,e,t){let i=Ci(n.state.selection,s=>{s.undirectional&&s.head>=s.anchor!=e&&(s=y.range(s.head,s.anchor));let r=t(s);return y.range(s.anchor,r.head,r.goalColumn,r.bidiLevel||void 0,r.assoc)});return i.eq(n.state.selection)?!1:(n.dispatch(Ge(n.state,i)),!0)}function lu(n,e){return ze(n,e,t=>n.moveByChar(t,e))}var au=n=>lu(n,!de(n)),hu=n=>lu(n,de(n));function cu(n,e){return ze(n,e,t=>n.moveByGroup(t,e))}var B0=n=>cu(n,!de(n)),L0=n=>cu(n,de(n));var E0=n=>{let e=!de(n);return ze(n,e,t=>js(n.state,t,e))},R0=n=>{let e=de(n);return ze(n,e,t=>js(n.state,t,e))};function fu(n,e){return ze(n,e,t=>n.moveVertically(t,e))}var uu=n=>fu(n,!1),du=n=>fu(n,!0);function pu(n,e){return ze(n,e,t=>n.moveVertically(t,e,ru(n).height))}var Hf=n=>pu(n,!1),Wf=n=>pu(n,!0),P0=n=>ze(n,!0,e=>St(n,e,!0)),I0=n=>ze(n,!1,e=>St(n,e,!1)),N0=n=>{let e=!de(n);return ze(n,e,t=>St(n,t,e))},F0=n=>{let e=de(n);return ze(n,e,t=>St(n,t,e))},H0=n=>ze(n,!1,e=>y.cursor(n.lineBlockAt(e.head).from)),W0=n=>ze(n,!0,e=>y.cursor(n.lineBlockAt(e.head).to)),Vf=({state:n,dispatch:e})=>(e(Ge(n,{anchor:0})),!0),zf=({state:n,dispatch:e})=>(e(Ge(n,{anchor:n.doc.length})),!0),qf=({state:n,dispatch:e})=>(e(Ge(n,{anchor:n.selection.main.anchor,head:0})),!0),Kf=({state:n,dispatch:e})=>(e(Ge(n,{anchor:n.selection.main.anchor,head:n.doc.length})),!0),V0=({state:n,dispatch:e})=>(e(n.update({selection:{anchor:0,head:n.doc.length},userEvent:"select"})),!0),z0=({state:n,dispatch:e})=>{let t=Us(n).map(({from:i,to:s})=>y.undirectionalRange(i,Math.min(s+1,n.doc.length)));return e(n.update({selection:y.create(t),userEvent:"select"})),!0},q0=({state:n,dispatch:e})=>{let t=Ci(n.selection,i=>{let s=se(n),r=s.resolveStack(i.from,1);if(i.empty){let o=s.resolveStack(i.from,-1);o.node.from>=r.node.from&&o.node.to<=r.node.to&&(r=o)}for(let o=r;o;o=o.next){let{node:l}=o;if((l.from<i.from&&l.to>=i.to||l.to>i.to&&l.from<=i.from)&&o.next)return y.undirectionalRange(l.from,l.to)}return i});return t.eq(n.selection)?!1:(e(Ge(n,t)),!0)};function mu(n,e){let{state:t}=n,i=t.selection,s=t.selection.ranges.slice();for(let r of t.selection.ranges){let o=t.doc.lineAt(r.head);if(e?o.to<n.state.doc.length:o.from>0)for(let l=r;;){let a=n.moveVertically(l,e);if(a.head<o.from||a.head>o.to){s.some(h=>h.head==a.head)||s.push(a);break}else{if(a.head==l.head)break;l=a}}}return s.length==i.ranges.length?!1:(n.dispatch(Ge(t,y.create(s,s.length-1))),!0)}var K0=n=>mu(n,!1),$0=n=>mu(n,!0),j0=({state:n,dispatch:e})=>{let t=n.selection,i=null;return t.ranges.length>1?i=y.create([t.main]):t.main.empty||(i=y.create([y.cursor(t.main.head)])),i?(e(Ge(n,i)),!0):!1};function bn(n,e){if(n.state.readOnly)return!1;let t="delete.selection",{state:i}=n,s=i.changeByRange(r=>{let{from:o,to:l}=r;if(o==l){let a=e(r);a<o?(t="delete.backward",a=zs(n,a,!1)):a>o&&(t="delete.forward",a=zs(n,a,!0)),o=Math.min(o,a),l=Math.max(l,a)}else o=zs(n,o,!1),l=zs(n,l,!0);return o==l?{range:r}:{changes:{from:o,to:l},range:y.cursor(o,o<r.head?-1:1)}});return s.changes.empty?!1:(n.dispatch(i.update(s,{scrollIntoView:!0,userEvent:t,effects:t=="delete.selection"?C.announce.of(i.phrase("Selection deleted")):void 0})),!0)}function zs(n,e,t){if(n instanceof C)for(let i of n.state.facet(C.atomicRanges).map(s=>s(n)))i.between(e,e,(s,r)=>{s<e&&r>e&&(e=t?r:s)});return e}var gu=(n,e,t)=>bn(n,i=>{let s=i.from,{state:r}=n,o=r.doc.lineAt(s),l,a;if(t&&!e&&s>o.from&&s<o.from+200&&!/[^ \t]/.test(l=o.text.slice(0,s-o.from))){if(l[l.length-1]=="	")return s-1;let h=ot(l,r.tabSize),c=h%vt(r)||vt(r);for(let f=0;f<c&&l[l.length-1-f]==" ";f++)s--;a=s}else a=ee(o.text,s-o.from,e,e)+o.from,a==s&&o.number!=(e?r.doc.lines:1)?a+=e?1:-1:!e&&/[\ufe00-\ufe0f]/.test(o.text.slice(a-o.from,s-o.from))&&(a=ee(o.text,a-o.from,!1,!1)+o.from);return a}),Vl=n=>gu(n,!1,!0);var bu=n=>gu(n,!0,!1),yu=(n,e)=>bn(n,t=>{let i=t.head,{state:s}=n,r=s.doc.lineAt(i),o=s.charCategorizer(i);for(let l=null;;){if(i==(e?r.to:r.from)){i==t.head&&r.number!=(e?s.doc.lines:1)&&(i+=e?1:-1);break}let a=ee(r.text,i-r.from,e)+r.from,h=r.text.slice(Math.min(i,a)-r.from,Math.max(i,a)-r.from),c=o(h);if(l!=null&&c!=l)break;(h!=" "||i!=t.head)&&(l=c),i=a}return i}),xu=n=>yu(n,!1),U0=n=>yu(n,!0);var _0=n=>bn(n,e=>{let t=n.lineBlockAt(e.head).to;return e.head<t?t:Math.min(n.state.doc.length,e.head+1)});var G0=n=>bn(n,e=>{let t=n.moveToLineBoundary(e,!1).head;return e.head>t?t:Math.max(0,e.head-1)}),Y0=n=>bn(n,e=>{let t=n.moveToLineBoundary(e,!0).head;return e.head<t?t:Math.min(n.state.doc.length,e.head+1)});var X0=({state:n,dispatch:e})=>{if(n.readOnly)return!1;let t=n.changeByRange(i=>({changes:{from:i.from,to:i.to,insert:N.of(["",""])},range:y.cursor(i.from)}));return e(n.update(t,{scrollIntoView:!0,userEvent:"input"})),!0},J0=({state:n,dispatch:e})=>{if(n.readOnly)return!1;let t=n.changeByRange(i=>{if(!i.empty||i.from==0||i.from==n.doc.length)return{range:i};let s=i.from,r=n.doc.lineAt(s),o=s==r.from?s-1:ee(r.text,s-r.from,!1)+r.from,l=s==r.to?s+1:ee(r.text,s-r.from,!0)+r.from;return{changes:{from:o,to:l,insert:n.doc.slice(s,l).append(n.doc.slice(o,s))},range:y.cursor(l)}});return t.changes.empty?!1:(e(n.update(t,{scrollIntoView:!0,userEvent:"move.character"})),!0)};function Us(n){let e=[],t=-1;for(let i of n.selection.ranges){let s=n.doc.lineAt(i.from),r=n.doc.lineAt(i.to);if(!i.empty&&i.to==r.from&&(r=n.doc.lineAt(i.to-1)),t>=s.number){let o=e[e.length-1];o.to=r.to,o.ranges.push(i)}else e.push({from:s.from,to:r.to,ranges:[i]});t=r.number+1}return e}function wu(n,e,t){if(n.readOnly)return!1;let i=[],s=[];for(let r of Us(n)){if(t?r.to==n.doc.length:r.from==0)continue;let o=n.doc.lineAt(t?r.to+1:r.from-1),l=o.length+1;if(t){i.push({from:r.to,to:o.to},{from:r.from,insert:o.text+n.lineBreak});for(let a of r.ranges)s.push(y.range(Math.min(n.doc.length,a.anchor+l),Math.min(n.doc.length,a.head+l)))}else{i.push({from:o.from,to:r.from},{from:r.to,insert:n.lineBreak+o.text});for(let a of r.ranges)s.push(y.range(a.anchor-l,a.head-l))}}return i.length?(e(n.update({changes:i,scrollIntoView:!0,selection:y.create(s,n.selection.mainIndex),userEvent:"move.line"})),!0):!1}var Q0=({state:n,dispatch:e})=>wu(n,e,!1),Z0=({state:n,dispatch:e})=>wu(n,e,!0);function ku(n,e,t){if(n.readOnly)return!1;let i=[];for(let r of Us(n))t?i.push({from:r.from,insert:n.doc.slice(r.from,r.to)+n.lineBreak}):i.push({from:r.to,insert:n.lineBreak+n.doc.slice(r.from,r.to)});let s=n.changes(i);return e(n.update({changes:s,selection:n.selection.map(s,t?1:-1),scrollIntoView:!0,userEvent:"input.copyline"})),!0}var eb=({state:n,dispatch:e})=>ku(n,e,!1),tb=({state:n,dispatch:e})=>ku(n,e,!0),ib=n=>{if(n.state.readOnly)return!1;let{state:e}=n,t=e.changes(Us(e).map(({from:s,to:r})=>(s>0?s--:r<e.doc.length&&r++,{from:s,to:r}))),i=Ci(e.selection,s=>{let r;if(n.lineWrapping){let o=n.lineBlockAt(s.head),l=n.coordsAtPos(s.head,s.assoc||1);l&&(r=o.bottom+n.documentTop-l.bottom+n.defaultLineHeight/2)}return n.moveVertically(s,!0,r)}).map(t);return n.dispatch({changes:t,selection:i,scrollIntoView:!0,userEvent:"delete.line"}),!0};function nb(n,e){if(/\(\)|\[\]|\{\}/.test(n.sliceDoc(e-1,e+1)))return{from:e,to:e};let t=se(n).resolveInner(e),i=t.childBefore(e),s=t.childAfter(e),r;return i&&s&&i.to<=e&&s.from>=e&&(r=i.type.prop(P.closedBy))&&r.indexOf(s.name)>-1&&n.doc.lineAt(i.to).from==n.doc.lineAt(s.from).from&&!/\S/.test(n.sliceDoc(i.to,s.from))?{from:i.to,to:s.from}:null}var $f=vu(!1),sb=vu(!0);function vu(n){return({state:e,dispatch:t})=>{if(e.readOnly)return!1;let i=e.changeByRange(s=>{let{from:r,to:o}=s,l=e.doc.lineAt(r),a=!n&&r==o&&nb(e,r);n&&(r=o=(o<=l.to?l:e.doc.lineAt(o)).to);let h=new jt(e,{simulateBreak:r,simulateDoubleBreak:!!a}),c=Ls(h,r);for(c==null&&(c=ot(/^\s*/.exec(e.doc.lineAt(r).text)[0],e.tabSize));o<l.to&&/\s/.test(l.text[o-l.from]);)o++;a?{from:r,to:o}=a:r>l.from&&r<l.from+100&&!/\S/.test(l.text.slice(0,r))&&(r=l.from);let f=["",ki(e,c)];return a&&f.push(ki(e,h.lineIndent(l.from,-1))),{changes:{from:r,to:o,insert:N.of(f)},range:y.cursor(r+1+f[1].length)}});return t(e.update(i,{scrollIntoView:!0,userEvent:"input"})),!0}}function Kl(n,e){let t=-1;return n.changeByRange(i=>{let s=[];for(let o=i.from;o<=i.to;){let l=n.doc.lineAt(o);l.number>t&&(i.empty||i.to>l.from)&&(e(l,s,i),t=l.number),o=l.to+1}let r=n.changes(s);return{changes:s,range:y.range(r.mapPos(i.anchor,1),r.mapPos(i.head,1))}})}var rb=({state:n,dispatch:e})=>{if(n.readOnly)return!1;let t=Object.create(null),i=new jt(n,{overrideIndentation:r=>{let o=t[r];return o??-1}}),s=Kl(n,(r,o,l)=>{let a=Ls(i,r.from);if(a==null)return;/\S/.test(r.text)||(a=0);let h=/^\s*/.exec(r.text)[0],c=ki(n,a);(h!=c||l.from<r.from+h.length)&&(t[r.from]=a,o.push({from:r.from,to:r.from+h.length,insert:c}))});return s.changes.empty||e(n.update(s,{userEvent:"indent"})),!0},ob=({state:n,dispatch:e})=>n.readOnly?!1:(e(n.update(Kl(n,(t,i)=>{i.push({from:t.from,insert:n.facet(wi)})}),{userEvent:"input.indent"})),!0),lb=({state:n,dispatch:e})=>n.readOnly?!1:(e(n.update(Kl(n,(t,i)=>{let s=/^\s*/.exec(t.text)[0];if(!s)return;let r=ot(s,n.tabSize),o=0,l=ki(n,Math.max(0,r-vt(n)));for(;o<s.length&&o<l.length&&s.charCodeAt(o)==l.charCodeAt(o);)o++;i.push({from:t.from+o,to:t.from+s.length,insert:l.slice(o)})}),{userEvent:"delete.dedent"})),!0),ab=n=>(n.setTabFocusMode(),!0);var hb=[{key:"Ctrl-b",run:Zf,shift:au,preventDefault:!0},{key:"Ctrl-f",run:eu,shift:hu},{key:"Ctrl-p",run:nu,shift:uu},{key:"Ctrl-n",run:su,shift:du},{key:"Ctrl-a",run:M0,shift:H0},{key:"Ctrl-e",run:T0,shift:W0},{key:"Ctrl-d",run:bu},{key:"Ctrl-h",run:Vl},{key:"Ctrl-k",run:_0},{key:"Ctrl-Alt-h",run:xu},{key:"Ctrl-o",run:X0},{key:"Ctrl-t",run:J0},{key:"Ctrl-v",run:Wl}],cb=[{key:"ArrowLeft",run:Zf,shift:au,preventDefault:!0},{key:"Mod-ArrowLeft",mac:"Alt-ArrowLeft",run:b0,shift:B0,preventDefault:!0},{mac:"Cmd-ArrowLeft",run:C0,shift:N0,preventDefault:!0},{key:"ArrowRight",run:eu,shift:hu,preventDefault:!0},{key:"Mod-ArrowRight",mac:"Alt-ArrowRight",run:y0,shift:L0,preventDefault:!0},{mac:"Cmd-ArrowRight",run:A0,shift:F0,preventDefault:!0},{key:"ArrowUp",run:nu,shift:uu,preventDefault:!0},{mac:"Cmd-ArrowUp",run:Vf,shift:qf},{mac:"Ctrl-ArrowUp",run:Ff,shift:Hf},{key:"ArrowDown",run:su,shift:du,preventDefault:!0},{mac:"Cmd-ArrowDown",run:zf,shift:Kf},{mac:"Ctrl-ArrowDown",run:Wl,shift:Wf},{key:"PageUp",run:Ff,shift:Hf},{key:"PageDown",run:Wl,shift:Wf},{key:"Home",run:S0,shift:I0,preventDefault:!0},{key:"Mod-Home",run:Vf,shift:qf},{key:"End",run:v0,shift:P0,preventDefault:!0},{key:"Mod-End",run:zf,shift:Kf},{key:"Enter",run:$f,shift:$f},{key:"Mod-a",run:V0},{key:"Backspace",run:Vl,shift:Vl,preventDefault:!0},{key:"Delete",run:bu,preventDefault:!0},{key:"Mod-Backspace",mac:"Alt-Backspace",run:xu,preventDefault:!0},{key:"Mod-Delete",mac:"Alt-Delete",run:U0,preventDefault:!0},{mac:"Mod-Backspace",run:G0,preventDefault:!0},{mac:"Mod-Delete",run:Y0,preventDefault:!0}].concat(hb.map(n=>({mac:n.key,run:n.run,shift:n.shift}))),Su=[{key:"Alt-ArrowLeft",mac:"Ctrl-ArrowLeft",run:w0,shift:E0},{key:"Alt-ArrowRight",mac:"Ctrl-ArrowRight",run:k0,shift:R0},{key:"Alt-ArrowUp",run:Q0},{key:"Shift-Alt-ArrowUp",run:eb},{key:"Alt-ArrowDown",run:Z0},{key:"Shift-Alt-ArrowDown",run:tb},{key:"Mod-Alt-ArrowUp",run:K0},{key:"Mod-Alt-ArrowDown",run:$0},{key:"Escape",run:j0},{key:"Mod-Enter",run:sb},{key:"Alt-l",mac:"Ctrl-l",run:z0},{key:"Mod-i",run:q0,preventDefault:!0},{key:"Mod-[",run:lb},{key:"Mod-]",run:ob},{key:"Mod-Alt-\\",run:rb},{key:"Shift-Mod-k",run:ib},{key:"Shift-Mod-\\",run:O0},{key:"Mod-/",run:e0},{key:"Alt-A",mac:"Ctrl-A",run:i0},{key:"Ctrl-m",mac:"Shift-Alt-m",run:ab}].concat(cb);var Cu=typeof String.prototype.normalize=="function"?n=>n.normalize("NFKD"):n=>n,At=class{constructor(e,t,i=0,s=e.length,r,o){this.test=o,this.value={from:0,to:0,precise:!1},this.done=!1,this.matches=[],this.buffer="",this.bufferPos=0,this.iter=e.iterRange(i,s),this.bufferStart=i,this.normalize=r?l=>r(Cu(l)):Cu,this.query=this.normalize(t)}peek(){if(this.bufferPos==this.buffer.length){if(this.bufferStart+=this.buffer.length,this.iter.next(),this.iter.done)return-1;this.bufferPos=0,this.buffer=this.iter.value}return ae(this.buffer,this.bufferPos)}next(){for(;this.matches.length;)this.matches.pop();return this.nextOverlapping()}nextOverlapping(){for(;;){let e=this.peek();if(e<0)return this.done=!0,this;let t=Ri(e),i=this.bufferStart+this.bufferPos;this.bufferPos+=Me(e);let s=this.normalize(t);if(s.length)for(let r=0,o=i,l=!0;;r++){let a=s.charCodeAt(r),h=this.match(a,o,l,this.bufferPos+this.bufferStart,r==s.length-1);if(h)return this.value=h,this;if(r==s.length-1)break;l&&r<t.length&&t.charCodeAt(r)==a?o++:l=!1}}}match(e,t,i,s,r){let o=null;for(let l=0;l<this.matches.length;){let a=this.matches[l],h=!1;this.query.charCodeAt(a.index)==e&&(a.index==this.query.length-1?o={from:a.from,to:s,precise:r&&a.precise}:(a.index++,h=!0)),h?l++:this.matches.splice(l,1)}return this.query.charCodeAt(0)==e&&(this.query.length==1?o={from:t,to:s,precise:i&&r}:this.matches.push({from:t,index:1,precise:i})),o&&this.test&&!this.test(o.from,o.to,this.buffer,this.bufferStart)&&(o=null),o}};typeof Symbol<"u"&&(At.prototype[Symbol.iterator]=function(){return this});var Tu={from:-1,to:-1,match:/.*/.exec(""),precise:!0},Yl="gm"+(/x/.unicode==null?"":"u"),Ys=class{constructor(e,t,i,s=0,r=e.length){if(this.text=e,this.to=r,this.curLine="",this.done=!1,this.value=Tu,/\\[sWDnr]|\n|\r|\[\^/.test(t))return new Js(e,t,i,s,r);this.re=new RegExp(t,Yl+(i?.ignoreCase?"i":"")),this.test=i?.test,this.iter=e.iter();let o=e.lineAt(s);this.curLineStart=o.from,this.matchPos=Qs(e,s),this.getLine(this.curLineStart)}getLine(e){this.iter.next(e),this.iter.lineBreak?this.curLine="":(this.curLine=this.iter.value,this.curLineStart+this.curLine.length>this.to&&(this.curLine=this.curLine.slice(0,this.to-this.curLineStart)),this.iter.next())}nextLine(){this.curLineStart=this.curLineStart+this.curLine.length+1,this.curLineStart>this.to?this.curLine="":this.getLine(0)}next(){for(let e=this.matchPos-this.curLineStart;;){this.re.lastIndex=e;let t=this.matchPos<=this.to&&this.re.exec(this.curLine);if(t){let i=this.curLineStart+t.index,s=i+t[0].length;if(this.matchPos=Qs(this.text,s+(i==s?1:0)),i==this.curLineStart+this.curLine.length&&this.nextLine(),(i<s||i>this.value.to)&&(!this.test||this.test(i,s,t)))return this.value={from:i,to:s,precise:!0,match:t},this;e=this.matchPos-this.curLineStart}else if(this.curLineStart+this.curLine.length<this.to)this.nextLine(),e=0;else return this.done=!0,this}}},$l=new WeakMap,Xs=class n{constructor(e,t){this.from=e,this.text=t}get to(){return this.from+this.text.length}static get(e,t,i){let s=$l.get(e);if(!s||s.from>=i||s.to<=t){let l=new n(t,e.sliceString(t,i));return $l.set(e,l),l}if(s.from==t&&s.to==i)return s;let{text:r,from:o}=s;return o>t&&(r=e.sliceString(t,o)+r,o=t),s.to<i&&(r+=e.sliceString(s.to,i)),$l.set(e,new n(o,r)),new n(t,r.slice(t-o,i-o))}},Js=class{constructor(e,t,i,s,r){this.text=e,this.to=r,this.done=!1,this.value=Tu,this.matchPos=Qs(e,s),this.re=new RegExp(t,Yl+(i?.ignoreCase?"i":"")),this.test=i?.test,this.flat=Xs.get(e,s,this.chunkEnd(s+5e3))}chunkEnd(e){return e>=this.to?this.to:this.text.lineAt(e).to}next(){for(;;){let e=this.re.lastIndex=this.matchPos-this.flat.from,t=this.re.exec(this.flat.text);if(t&&!t[0]&&t.index==e&&(this.re.lastIndex=e+1,t=this.re.exec(this.flat.text)),t){let i=this.flat.from+t.index,s=i+t[0].length;if((this.flat.to>=this.to||t.index+t[0].length<=this.flat.text.length-10)&&(!this.test||this.test(i,s,t)))return this.value={from:i,to:s,precise:!0,match:t},this.matchPos=Qs(this.text,s+(i==s?1:0)),this}if(this.flat.to==this.to)return this.done=!0,this;this.flat=Xs.get(this.text,this.flat.from,this.chunkEnd(this.flat.from+this.flat.text.length*2))}}};typeof Symbol<"u"&&(Ys.prototype[Symbol.iterator]=Js.prototype[Symbol.iterator]=function(){return this});function fb(n){try{return new RegExp(n,Yl),!0}catch{return!1}}function Qs(n,e){if(e>=n.length)return e;let t=n.lineAt(e),i;for(;e<t.to&&(i=t.text.charCodeAt(e-t.from))>=56320&&i<57344;)e++;return e}var ub=n=>{let e=Cc(n,"cm-goto-line");if(e){let o=e.dom.querySelector("input[type=text]");return o&&o.select(),!0}let{state:t}=n,i=String(t.doc.lineAt(n.state.selection.main.head).number),{close:s,result:r}=Sc(n,{class:"cm-goto-line",label:t.phrase("Go to line"),input:{type:"text",name:"line",value:i},focus:!0,submitLabel:t.phrase("go")});return r.then(o=>{let l=o&&/^([+-])?(\d+)?(:\d+)?(%)?$/.exec(o.elements.line.value);if(!l){n.dispatch({effects:s});return}let a=t.doc.lineAt(t.selection.main.head),[,h,c,f,u]=l,d=f?+f.slice(1):0,p=c?+c:a.number;if(c&&u){let b=p/100;h&&(b=b*(h=="-"?-1:1)+a.number/t.doc.lines),p=Math.round(t.doc.lines*b)}else c&&h&&(p=p*(h=="-"?-1:1)+a.number);let m=t.doc.line(Math.max(1,Math.min(t.doc.lines,p))),g=y.cursor(m.from+Math.max(0,Math.min(d,m.length)));n.dispatch({effects:[s,C.scrollIntoView(g.from,{y:"center"})],selection:g})}),!0},db={highlightWordAroundCursor:!1,minSelectionLength:1,maxMatches:100,wholeWords:!1},Du=M.define({combine(n){return ue(n,db,{highlightWordAroundCursor:(e,t)=>e||t,minSelectionLength:Math.min,maxMatches:Math.min})}});function Ou(n){let e=[yb,bb];return n&&e.push(Du.of(n)),e}var pb=O.mark({class:"cm-selectionMatch"}),mb=O.mark({class:"cm-selectionMatch cm-selectionMatch-main"});function Au(n,e,t,i){return(t==0||n(e.sliceDoc(t-1,t))!=$.Word)&&(i==e.doc.length||n(e.sliceDoc(i,i+1))!=$.Word)}function gb(n,e,t,i){return n(e.sliceDoc(t,t+1))==$.Word&&n(e.sliceDoc(i-1,i))==$.Word}var bb=_.fromClass(class{constructor(n){this.decorations=this.getDeco(n)}update(n){(n.selectionSet||n.docChanged||n.viewportChanged)&&(this.decorations=this.getDeco(n.view))}getDeco(n){let e=n.state.facet(Du),{state:t}=n,i=t.selection;if(i.ranges.length>1)return O.none;let s=i.main,r,o=null;if(s.empty){if(!e.highlightWordAroundCursor)return O.none;let a=t.wordAt(s.head);if(!a)return O.none;o=t.charCategorizer(s.head),r=t.sliceDoc(a.from,a.to)}else{let a=s.to-s.from;if(a<e.minSelectionLength||a>200)return O.none;if(e.wholeWords){if(r=t.sliceDoc(s.from,s.to),o=t.charCategorizer(s.head),!(Au(o,t,s.from,s.to)&&gb(o,t,s.from,s.to)))return O.none}else if(r=t.sliceDoc(s.from,s.to),!r)return O.none}let l=[];for(let a of n.visibleRanges){let h=new At(t.doc,r,a.from,a.to);for(;!h.next().done;){let{from:c,to:f}=h.value;if((!o||Au(o,t,c,f))&&(s.empty&&c<=s.from&&f>=s.to?l.push(mb.range(c,f)):(c>=s.to||f<=s.from)&&l.push(pb.range(c,f)),l.length>e.maxMatches))return O.none}}return O.set(l)}},{decorations:n=>n.decorations}),yb=C.baseTheme({".cm-selectionMatch":{backgroundColor:"#99ff7780"},".cm-searchMatch .cm-selectionMatch":{backgroundColor:"transparent"}}),xb=({state:n,dispatch:e})=>{let{selection:t}=n,i=y.create(t.ranges.map(s=>n.wordAt(s.head)||y.cursor(s.head)),t.mainIndex);return i.eq(t)?!1:(e(n.update({selection:i})),!0)};function wb(n,e){let{main:t,ranges:i}=n.selection,s=n.wordAt(t.head),r=s&&s.from==t.from&&s.to==t.to;for(let o=!1,l=new At(n.doc,e,i[i.length-1].to);;)if(l.next(),l.done){if(o)return null;l=new At(n.doc,e,0,Math.max(0,i[i.length-1].from-1)),o=!0}else{if(o&&i.some(a=>a.from==l.value.from))continue;if(r){let a=n.wordAt(l.value.from);if(!a||a.from!=l.value.from||a.to!=l.value.to)continue}return l.value}}var kb=({state:n,dispatch:e})=>{let{ranges:t}=n.selection;if(t.some(r=>r.from===r.to))return xb({state:n,dispatch:e});let i=n.sliceDoc(t[0].from,t[0].to);if(n.selection.ranges.some(r=>n.sliceDoc(r.from,r.to)!=i))return!1;let s=wb(n,i);return s?(e(n.update({selection:n.selection.addRange(y.range(s.from,s.to),!1),effects:C.scrollIntoView(s.to)})),!0):!1},Ti=M.define({combine(n){return ue(n,{top:!1,caseSensitive:!1,literal:!1,regexp:!1,wholeWord:!1,createPanel:e=>new Gl(e),scrollToMatch:e=>C.scrollIntoView(e)})}});var Zs=class{constructor(e){this.search=e.search,this.caseSensitive=!!e.caseSensitive,this.literal=!!e.literal,this.regexp=!!e.regexp,this.replace=e.replace||"",this.valid=!!this.search&&(!this.regexp||fb(this.search)),this.unquoted=this.unquote(this.search),this.wholeWord=!!e.wholeWord,this.test=e.test}unquote(e){return this.literal?e:e.replace(/\\([nrt\\])/g,(t,i)=>i=="n"?`
`:i=="r"?"\r":i=="t"?"	":"\\")}eq(e){return this.search==e.search&&this.replace==e.replace&&this.caseSensitive==e.caseSensitive&&this.regexp==e.regexp&&this.wholeWord==e.wholeWord&&this.test==e.test}create(){return this.regexp?new Ul(this):new jl(this)}getCursor(e,t=0,i){let s=e.doc?e:W.create({doc:e});return i==null&&(i=s.doc.length),this.regexp?Mi(this,s,t,i):Ai(this,s,t,i)}},er=class{constructor(e){this.spec=e}};function vb(n,e,t){return(i,s,r,o)=>{if(t&&!t(i,s,r,o))return!1;let l=i>=o&&s<=o+r.length?r.slice(i-o,s-o):e.doc.sliceString(i,s);return n(l,e,i,s)}}function Ai(n,e,t,i){let s;return n.wholeWord&&(s=Sb(e.doc,e.charCategorizer(e.selection.main.head))),n.test&&(s=vb(n.test,e,s)),new At(e.doc,n.unquoted,t,i,n.caseSensitive?void 0:r=>r.toLowerCase(),s)}function Sb(n,e){return(t,i,s,r)=>((r>t||r+s.length<i)&&(r=Math.max(0,t-2),s=n.sliceString(r,Math.min(n.length,i+2))),(e(tr(s,t-r))!=$.Word||e(ir(s,t-r))!=$.Word)&&(e(ir(s,i-r))!=$.Word||e(tr(s,i-r))!=$.Word))}var jl=class extends er{constructor(e){super(e)}nextMatch(e,t,i){let s=Ai(this.spec,e,i,e.doc.length).nextOverlapping();if(s.done){let r=Math.min(e.doc.length,t+this.spec.unquoted.length);s=Ai(this.spec,e,0,r).nextOverlapping()}return s.done||s.value.from==t&&s.value.to==i?null:s.value}prevMatchInRange(e,t,i){for(let s=i;;){let r=Math.max(t,s-1e4-this.spec.unquoted.length),o=Ai(this.spec,e,r,s),l=null;for(;!o.nextOverlapping().done;)l=o.value;if(l)return l;if(r==t)return null;s-=1e4}}prevMatch(e,t,i){let s=this.prevMatchInRange(e,0,t);return s||(s=this.prevMatchInRange(e,Math.max(0,i-this.spec.unquoted.length),e.doc.length)),s&&(s.from!=t||s.to!=i)?s:null}getReplacement(e){return this.spec.unquote(this.spec.replace)}matchAll(e,t){let i=Ai(this.spec,e,0,e.doc.length),s=[];for(;!i.next().done;){if(s.length>=t)return null;s.push(i.value)}return s}highlight(e,t,i,s){let r=Ai(this.spec,e,Math.max(0,t-this.spec.unquoted.length),Math.min(i+this.spec.unquoted.length,e.doc.length));for(;!r.next().done;)s(r.value.from,r.value.to)}};function Cb(n,e,t){return(i,s,r)=>(!t||t(i,s,r))&&n(r[0],e,i,s)}function Mi(n,e,t,i){let s;return n.wholeWord&&(s=Ab(e.charCategorizer(e.selection.main.head))),n.test&&(s=Cb(n.test,e,s)),new Ys(e.doc,n.search,{ignoreCase:!n.caseSensitive,test:s},t,i)}function tr(n,e){return n.slice(ee(n,e,!1),e)}function ir(n,e){return n.slice(e,ee(n,e))}function Ab(n){return(e,t,i)=>!i[0].length||(n(tr(i.input,i.index))!=$.Word||n(ir(i.input,i.index))!=$.Word)&&(n(ir(i.input,i.index+i[0].length))!=$.Word||n(tr(i.input,i.index+i[0].length))!=$.Word)}var Ul=class extends er{nextMatch(e,t,i){let s=Mi(this.spec,e,i,e.doc.length).next();return s.done&&(s=Mi(this.spec,e,0,t).next()),s.done?null:s.value}prevMatchInRange(e,t,i){for(let s=1;;s++){let r=Math.max(t,i-s*1e4),o=Mi(this.spec,e,r,i),l=null;for(;!o.next().done;)l=o.value;if(l&&(r==t||l.from>r+10))return l;if(r==t)return null}}prevMatch(e,t,i){return this.prevMatchInRange(e,0,t)||this.prevMatchInRange(e,i,e.doc.length)}getReplacement(e){return this.spec.unquote(this.spec.replace).replace(/\$([$&]|\d+)/g,(t,i)=>{if(i=="&")return e.match[0];if(i=="$")return"$";for(let s=i.length;s>0;s--){let r=+i.slice(0,s);if(r>0&&r<e.match.length)return e.match[r]+i.slice(s)}return t})}matchAll(e,t){let i=Mi(this.spec,e,0,e.doc.length),s=[];for(;!i.next().done;){if(s.length>=t)return null;s.push(i.value)}return s}highlight(e,t,i,s){let r=Mi(this.spec,e,Math.max(0,t-250),Math.min(i+250,e.doc.length));for(;!r.next().done;)s(r.value.from,r.value.to)}},xn=L.define(),Xl=L.define(),Ct=Y.define({create(n){return new yn(_l(n).create(),null)},update(n,e){for(let t of e.effects)t.is(xn)?n=new yn(t.value.create(),n.panel):t.is(Xl)&&(n=new yn(n.query,t.value?Jl:null));return n},provide:n=>Vt.from(n,e=>e.panel)});var yn=class{constructor(e,t){this.query=e,this.panel=t}},Mb=O.mark({class:"cm-searchMatch"}),Tb=O.mark({class:"cm-searchMatch cm-searchMatch-selected"}),Db=_.fromClass(class{constructor(n){this.view=n,this.decorations=this.highlight(n.state.field(Ct))}update(n){let e=n.state.field(Ct);(e!=n.startState.field(Ct)||n.docChanged||n.selectionSet||n.viewportChanged)&&(this.decorations=this.highlight(e))}highlight({query:n,panel:e}){if(!e||!n.spec.valid)return O.none;let{view:t}=this,i=new le;for(let s=0,r=t.visibleRanges,o=r.length;s<o;s++){let{from:l,to:a}=r[s];for(;s<o-1&&a>r[s+1].from-500;)a=r[++s].to;n.highlight(t.state,l,a,(h,c)=>{let f=t.state.selection.ranges.some(u=>u.from==h&&u.to==c);i.add(h,c,f?Tb:Mb)})}return i.finish()}},{decorations:n=>n.decorations});function wn(n){return e=>{let t=e.state.field(Ct,!1);return t&&t.query.spec.valid?n(e,t):Eu(e)}}var nr=wn((n,{query:e})=>{let{to:t}=n.state.selection.main,i=e.nextMatch(n.state,t,t);if(!i)return!1;let s=y.single(i.from,i.to),r=n.state.facet(Ti);return n.dispatch({selection:s,effects:[Ql(n,i),r.scrollToMatch(s.main,n)],userEvent:"select.search"}),Lu(n),!0}),sr=wn((n,{query:e})=>{let{state:t}=n,{from:i}=t.selection.main,s=e.prevMatch(t,i,i);if(!s)return!1;let r=y.single(s.from,s.to),o=n.state.facet(Ti);return n.dispatch({selection:r,effects:[Ql(n,s),o.scrollToMatch(r.main,n)],userEvent:"select.search"}),Lu(n),!0}),Ob=wn((n,{query:e})=>{let t=e.matchAll(n.state,1e3);return!t||!t.length?!1:(n.dispatch({selection:y.create(t.map(i=>y.range(i.from,i.to))),userEvent:"select.search.matches"}),!0)}),Bb=({state:n,dispatch:e})=>{let t=n.selection;if(t.ranges.length>1||t.main.empty)return!1;let{from:i,to:s}=t.main,r=[],o=0;for(let l=new At(n.doc,n.sliceDoc(i,s));!l.next().done;){if(r.length>1e3)return!1;l.value.from==i&&(o=r.length),r.push(y.range(l.value.from,l.value.to))}return e(n.update({selection:y.create(r,o),userEvent:"select.search.matches"})),!0},Mu=wn((n,{query:e})=>{let{state:t}=n,{from:i,to:s}=t.selection.main;if(t.readOnly)return!1;let r=e.nextMatch(t,i,i);if(!r)return!1;let o=r,l=[],a,h,c=[];o.precise?o.from==i&&o.to==s&&(h=t.toText(e.getReplacement(o)),l.push({from:o.from,to:o.to,insert:h}),o=e.nextMatch(t,o.from,o.to),c.push(C.announce.of(t.phrase("replaced match on line $",t.doc.lineAt(i).number)+"."))):o=e.nextMatch(t,o.from,o.to);let f=n.state.changes(l);return o&&(a=y.single(o.from,o.to).map(f),c.push(Ql(n,o)),c.push(t.facet(Ti).scrollToMatch(a.main,n))),n.dispatch({changes:f,selection:a,effects:c,userEvent:"input.replace"}),!0}),Lb=wn((n,{query:e})=>{if(n.state.readOnly)return!1;let t=[];for(let s of e.matchAll(n.state,1e9)){let{from:r,to:o,precise:l}=s;l&&t.push({from:r,to:o,insert:e.getReplacement(s)})}if(!t.length)return!1;let i=n.state.phrase("replaced $ matches",t.length)+".";return n.dispatch({changes:t,effects:C.announce.of(i),userEvent:"input.replace.all"}),!0});function Jl(n){return n.state.facet(Ti).createPanel(n)}function _l(n,e){var t,i,s,r,o;let l=n.selection.main,a=l.empty||l.to>l.from+100?"":n.sliceDoc(l.from,l.to);if(e&&!a)return e;let h=n.facet(Ti);return new Zs({search:((t=e?.literal)!==null&&t!==void 0?t:h.literal)?a:a.replace(/\n/g,"\\n"),caseSensitive:(i=e?.caseSensitive)!==null&&i!==void 0?i:h.caseSensitive,literal:(s=e?.literal)!==null&&s!==void 0?s:h.literal,regexp:(r=e?.regexp)!==null&&r!==void 0?r:h.regexp,wholeWord:(o=e?.wholeWord)!==null&&o!==void 0?o:h.wholeWord})}function Bu(n){let e=bi(n,Jl);return e&&e.dom.querySelector("[main-field]")}function Lu(n){let e=Bu(n);e&&e==n.root.activeElement&&e.select()}var Eu=n=>{let e=n.state.field(Ct,!1);if(e&&e.panel){let t=Bu(n);if(t&&t!=n.root.activeElement){let i=_l(n.state,e.query.spec);i.valid&&n.dispatch({effects:xn.of(i)}),t.focus(),t.select()}}else n.dispatch({effects:[Xl.of(!0),e?xn.of(_l(n.state,e.query.spec)):L.appendConfig.of(Rb)]});return!0},Ru=n=>{let e=n.state.field(Ct,!1);if(!e||!e.panel)return!1;let t=bi(n,Jl);return t&&t.dom.contains(n.root.activeElement)&&n.focus(),n.dispatch({effects:Xl.of(!1)}),!0},Pu=[{key:"Mod-f",run:Eu,scope:"editor search-panel"},{key:"F3",run:nr,shift:sr,scope:"editor search-panel",preventDefault:!0},{key:"Mod-g",run:nr,shift:sr,scope:"editor search-panel",preventDefault:!0},{key:"Escape",run:Ru,scope:"editor search-panel"},{key:"Mod-Shift-l",run:Bb},{key:"Mod-Alt-g",run:ub},{key:"Mod-d",run:kb,preventDefault:!0}],Gl=class{constructor(e){this.view=e;let t=this.query=e.state.field(Ct).query.spec;this.commit=this.commit.bind(this),this.searchField=V("input",{value:t.search,placeholder:Be(e,"Find"),"aria-label":Be(e,"Find"),class:"cm-textfield",name:"search",form:"","main-field":"true",onchange:this.commit,onkeyup:this.commit}),this.replaceField=V("input",{value:t.replace,placeholder:Be(e,"Replace"),"aria-label":Be(e,"Replace"),class:"cm-textfield",name:"replace",form:"",onchange:this.commit,onkeyup:this.commit}),this.caseField=V("input",{type:"checkbox",name:"case",form:"",checked:t.caseSensitive,onchange:this.commit}),this.reField=V("input",{type:"checkbox",name:"re",form:"",checked:t.regexp,onchange:this.commit}),this.wordField=V("input",{type:"checkbox",name:"word",form:"",checked:t.wholeWord,onchange:this.commit});function i(s,r,o){return V("button",{class:"cm-button",name:s,onclick:r,type:"button"},o)}this.dom=V("div",{onkeydown:s=>this.keydown(s),class:"cm-search"},[this.searchField,i("next",()=>nr(e),[Be(e,"next")]),i("prev",()=>sr(e),[Be(e,"previous")]),i("select",()=>Ob(e),[Be(e,"all")]),V("label",null,[this.caseField,Be(e,"match case")]),V("label",null,[this.reField,Be(e,"regexp")]),V("label",null,[this.wordField,Be(e,"by word")]),...e.state.readOnly?[]:[V("br"),this.replaceField,i("replace",()=>Mu(e),[Be(e,"replace")]),i("replaceAll",()=>Lb(e),[Be(e,"replace all")])],V("button",{name:"close",onclick:()=>Ru(e),"aria-label":Be(e,"close"),type:"button"},["\xD7"])])}commit(){let e=new Zs({search:this.searchField.value,caseSensitive:this.caseField.checked,regexp:this.reField.checked,wholeWord:this.wordField.checked,replace:this.replaceField.value});e.eq(this.query)||(this.query=e,this.view.dispatch({effects:xn.of(e)}))}keydown(e){lc(this.view,e,"search-panel")?e.preventDefault():e.keyCode==13&&e.target==this.searchField?(e.preventDefault(),(e.shiftKey?sr:nr)(this.view)):e.keyCode==13&&e.target==this.replaceField&&(e.preventDefault(),Mu(this.view))}update(e){for(let t of e.transactions)for(let i of t.effects)i.is(xn)&&!i.value.eq(this.query)&&this.setQuery(i.value)}setQuery(e){this.query=e,this.searchField.value=e.search,this.replaceField.value=e.replace,this.caseField.checked=e.caseSensitive,this.reField.checked=e.regexp,this.wordField.checked=e.wholeWord}mount(){this.searchField.select()}get pos(){return 80}get top(){return this.view.state.facet(Ti).top}};function Be(n,e){return n.state.phrase(e)}var _s=30,Gs=/[\s\.,:;?!]/;function Ql(n,{from:e,to:t}){let i=n.state.doc.lineAt(e),s=n.state.doc.lineAt(t).to,r=Math.max(i.from,e-_s),o=Math.min(s,t+_s),l=n.state.sliceDoc(r,o);if(r!=i.from){for(let a=0;a<_s;a++)if(!Gs.test(l[a+1])&&Gs.test(l[a])){l=l.slice(a);break}}if(o!=s){for(let a=l.length-1;a>l.length-_s;a--)if(!Gs.test(l[a-1])&&Gs.test(l[a])){l=l.slice(0,a);break}}return C.announce.of(`${n.state.phrase("current match")}. ${l} ${n.state.phrase("on line")} ${i.number}.`)}var Eb=C.baseTheme({".cm-panel.cm-search":{padding:"2px 6px 4px",position:"relative","& [name=close]":{position:"absolute",top:"0",right:"4px",backgroundColor:"inherit",border:"none",font:"inherit",padding:0,margin:0},"& input, & button, & label":{margin:".2em .6em .2em 0"},"& input[type=checkbox]":{marginRight:".2em"},"& label":{fontSize:"80%",whiteSpace:"pre"}},"&light .cm-searchMatch":{backgroundColor:"#ffff0054"},"&dark .cm-searchMatch":{backgroundColor:"#00ffff8a"},"&light .cm-searchMatch-selected":{backgroundColor:"#ff6a0054"},"&dark .cm-searchMatch-selected":{backgroundColor:"#ff00ff8a"}}),Rb=[Ct,Ie.low(Db),Eb];var or=class{constructor(e,t,i){this.from=e,this.to=t,this.diagnostic=i}},Xt=class n{constructor(e,t,i){this.diagnostics=e,this.panel=t,this.selected=i}static init(e,t,i){let s=i.facet(kn).markerFilter;s&&(e=s(e,i));let r=e.slice().sort((d,p)=>d.from-p.from||d.to-p.to),o=new le,l=[],a=0,h=i.doc.iter(),c=0,f=i.doc.length;for(let d=0;;){let p=d==r.length?null:r[d];if(!p&&!l.length)break;let m,g;if(l.length)m=a,g=l.reduce((x,B)=>Math.min(x,B.to),p&&p.from>m?p.from:1e8);else{if(m=p.from,m>f)break;g=p.to,l.push(p),d++}for(;d<r.length;){let x=r[d];if(x.from==m&&(x.to>x.from||x.to==m))l.push(x),d++,g=Math.min(x.to,g);else{g=Math.min(x.from,g);break}}g=Math.min(g,f);let b=!1;if(l.some(x=>x.from==m&&(x.to==g||g==f))&&(b=m==g,!b&&g-m<10)){let x=m-(c+h.value.length);x>0&&(h.next(x),c=m);for(let B=m;;){if(B>=g){b=!0;break}if(!h.lineBreak&&c+h.value.length>B)break;B=c+h.value.length,c+=h.value.length,h.next()}}let w=$b(l);if(b)o.add(m,m,O.widget({widget:new Zl(w),diagnostics:l.slice()}));else{let x=l.reduce((B,v)=>v.markClass?B+" "+v.markClass:B,"");o.add(m,g,O.mark({class:"cm-lintRange cm-lintRange-"+w+x,diagnostics:l.slice(),inclusiveEnd:l.some(B=>B.to>g)}))}if(a=g,a==f)break;for(let x=0;x<l.length;x++)l[x].to<=a&&l.splice(x--,1)}let u=o.finish();return new n(u,t,Mt(u))}};function Mt(n,e=null,t=0){let i=null;return n.between(t,1e9,(s,r,{spec:o})=>{if(!(e&&o.diagnostics.indexOf(e)<0))if(!i)i=new or(s,r,e||o.diagnostics[0]);else{if(o.diagnostics.indexOf(i.diagnostic)<0)return!1;i=new or(i.from,r,i.diagnostic)}}),i}function Pb(n,e){let t=e.pos,i=e.end||t,s=n.state.facet(kn).hideOn(n,t,i);if(s!=null)return s;let r=n.startState.doc.lineAt(e.pos);return!!(n.effects.some(o=>o.is(Fu))||n.changes.touchesRange(r.from,Math.max(r.to,i)))}function Ib(n,e){return n.field(Le,!1)?e:e.concat(L.appendConfig.of(jb))}var Fu=L.define(),ea=L.define(),Hu=L.define(),Le=Y.define({create(){return new Xt(O.none,null,null)},update(n,e){if(e.docChanged&&n.diagnostics.size){let t=n.diagnostics.map(e.changes),i=null,s=n.panel;if(n.selected){let r=e.changes.mapPos(n.selected.from,1);i=Mt(t,n.selected.diagnostic,r)||Mt(t,null,r)}!t.size&&s&&e.state.facet(kn).autoPanel&&(s=null),n=new Xt(t,s,i)}for(let t of e.effects)if(t.is(Fu)){let i=e.state.facet(kn).autoPanel?t.value.length?vn.open:null:n.panel;n=Xt.init(t.value,i,e.state)}else t.is(ea)?n=new Xt(n.diagnostics,t.value?vn.open:null,n.selected):t.is(Hu)&&(n=new Xt(n.diagnostics,n.panel,t.value));return n},provide:n=>[Vt.from(n,e=>e.panel),C.decorations.from(n,e=>e.diagnostics)]});var Nb=O.mark({class:"cm-lintRange cm-lintRange-active"});function Fb(n,e,t){let{diagnostics:i}=n.state.field(Le),s,r=-1,o=-1;i.between(e-(t<0?1:0),e+(t>0?1:0),(a,h,{spec:c})=>{if(e>=a&&e<=h&&(a==h||(e>a||t>0)&&(e<h||t<0)))return s=c.diagnostics,r=a,o=h,!1});let l=n.state.facet(kn).tooltipFilter;return s&&l&&(s=l(s,n.state)),s?{pos:r,end:o,above:!0,create(){return{dom:Hb(n,s)}}}:null}function Hb(n,e){return V("ul",{class:"cm-tooltip-lint"},e.map(t=>zu(n,t,!1)))}var Wb=n=>{let e=n.state.field(Le,!1);(!e||!e.panel)&&n.dispatch({effects:Ib(n.state,[ea.of(!0)])});let t=bi(n,vn.open);return t&&t.dom.querySelector(".cm-panel-lint ul").focus(),!0},Iu=n=>{let e=n.state.field(Le,!1);return!e||!e.panel?!1:(n.dispatch({effects:ea.of(!1)}),!0)},Vb=n=>{let e=n.state.field(Le,!1);if(!e)return!1;let t=n.state.selection.main,i=Mt(e.diagnostics,null,t.to+1);return!i&&(i=Mt(e.diagnostics,null,0),!i||i.from==t.from&&i.to==t.to)?!1:(n.dispatch({selection:{anchor:i.from,head:i.to},scrollIntoView:!0}),kc(n,i.from,1,{tooltip:qu,until:s=>s.docChanged||s.newSelection.main.head<i.from||s.newSelection.main.head>i.to}),!0)};var Wu=[{key:"Mod-Shift-m",run:Wb,preventDefault:!0},{key:"F8",run:Vb}];var kn=M.define({combine(n){return{sources:n.map(e=>e.source).filter(e=>e!=null),...ue(n.map(e=>e.config),{delay:750,markerFilter:null,tooltipFilter:null,needsRefresh:null,hideOn:()=>null},{delay:Math.max,markerFilter:Nu,tooltipFilter:Nu,needsRefresh:(e,t)=>e?t?i=>e(i)||t(i):e:t,hideOn:(e,t)=>e?t?(i,s,r)=>e(i,s,r)||t(i,s,r):e:t,autoPanel:(e,t)=>e||t})}}});function Nu(n,e){return n?e?(t,i)=>e(n(t,i),i):n:e}function Vu(n){let e=[];if(n)e:for(let{name:t}of n){for(let i=0;i<t.length;i++){let s=t[i];if(/[a-zA-Z]/.test(s)&&!e.some(r=>r.toLowerCase()==s.toLowerCase())){e.push(s);continue e}}e.push("")}return e}function zu(n,e,t){var i;let s=t?Vu(e.actions):[];return V("li",{class:"cm-diagnostic cm-diagnostic-"+e.severity},V("span",{class:"cm-diagnosticText"},e.renderMessage?e.renderMessage(n):e.message),(i=e.actions)===null||i===void 0?void 0:i.map((r,o)=>{let l=!1,a=d=>{if(d.preventDefault(),l)return;l=!0;let p=Mt(n.state.field(Le).diagnostics,e);p&&r.apply(n,p.from,p.to)},{name:h}=r,c=s[o]?h.indexOf(s[o]):-1,f=c<0?h:[h.slice(0,c),V("u",h.slice(c,c+1)),h.slice(c+1)],u=r.markClass?" "+r.markClass:"";return V("button",{type:"button",class:"cm-diagnosticAction"+u,onclick:a,onmousedown:a,"aria-label":` Action: ${h}${c<0?"":` (access key "${s[o]})"`}.`},f)}),e.source&&V("div",{class:"cm-diagnosticSource"},e.source))}var Zl=class extends be{constructor(e){super(),this.sev=e}eq(e){return e.sev==this.sev}toDOM(){return V("span",{class:"cm-lintPoint cm-lintPoint-"+this.sev})}},lr=class{constructor(e,t){this.diagnostic=t,this.id="item_"+Math.floor(Math.random()*4294967295).toString(16),this.dom=zu(e,t,!0),this.dom.id=this.id,this.dom.setAttribute("role","option")}},vn=class n{constructor(e){this.view=e,this.items=[];let t=s=>{if(!(s.ctrlKey||s.altKey||s.metaKey)){if(s.keyCode==27)Iu(this.view),this.view.focus();else if(s.keyCode==38||s.keyCode==33)this.moveSelection((this.selectedIndex-1+this.items.length)%this.items.length);else if(s.keyCode==40||s.keyCode==34)this.moveSelection((this.selectedIndex+1)%this.items.length);else if(s.keyCode==36)this.moveSelection(0);else if(s.keyCode==35)this.moveSelection(this.items.length-1);else if(s.keyCode==13)this.view.focus();else if(s.keyCode>=65&&s.keyCode<=90&&this.selectedIndex>=0){let{diagnostic:r}=this.items[this.selectedIndex],o=Vu(r.actions);for(let l=0;l<o.length;l++)if(o[l].toUpperCase().charCodeAt(0)==s.keyCode){let a=Mt(this.view.state.field(Le).diagnostics,r);a&&r.actions[l].apply(e,a.from,a.to)}}else return;s.preventDefault()}},i=s=>{for(let r=0;r<this.items.length;r++)this.items[r].dom.contains(s.target)&&this.moveSelection(r)};this.list=V("ul",{tabIndex:0,role:"listbox","aria-label":this.view.state.phrase("Diagnostics"),onkeydown:t,onclick:i}),this.dom=V("div",{class:"cm-panel-lint"},this.list,V("button",{type:"button",name:"close","aria-label":this.view.state.phrase("close"),onclick:()=>Iu(this.view)},"\xD7")),this.update()}get selectedIndex(){let e=this.view.state.field(Le).selected;if(!e)return-1;for(let t=0;t<this.items.length;t++)if(this.items[t].diagnostic==e.diagnostic)return t;return-1}update(){let{diagnostics:e,selected:t}=this.view.state.field(Le),i=0,s=!1,r=null,o=new Set;for(e.between(0,this.view.state.doc.length,(l,a,{spec:h})=>{for(let c of h.diagnostics){if(o.has(c))continue;o.add(c);let f=-1,u;for(let d=i;d<this.items.length;d++)if(this.items[d].diagnostic==c){f=d;break}f<0?(u=new lr(this.view,c),this.items.splice(i,0,u),s=!0):(u=this.items[f],f>i&&(this.items.splice(i,f-i),s=!0)),t&&u.diagnostic==t.diagnostic?u.dom.hasAttribute("aria-selected")||(u.dom.setAttribute("aria-selected","true"),r=u):u.dom.hasAttribute("aria-selected")&&u.dom.removeAttribute("aria-selected"),i++}});i<this.items.length&&!(this.items.length==1&&this.items[0].diagnostic.from<0);)s=!0,this.items.pop();this.items.length==0&&(this.items.push(new lr(this.view,{from:-1,to:-1,severity:"info",message:this.view.state.phrase("No diagnostics")})),s=!0),r?(this.list.setAttribute("aria-activedescendant",r.id),this.view.requestMeasure({key:this,read:()=>({sel:r.dom.getBoundingClientRect(),panel:this.list.getBoundingClientRect()}),write:({sel:l,panel:a})=>{let h=a.height/this.list.offsetHeight;l.top<a.top?this.list.scrollTop-=(a.top-l.top)/h:l.bottom>a.bottom&&(this.list.scrollTop+=(l.bottom-a.bottom)/h)}})):this.selectedIndex<0&&this.list.removeAttribute("aria-activedescendant"),s&&this.sync()}sync(){let e=this.list.firstChild;function t(){let i=e;e=i.nextSibling,i.remove()}for(let i of this.items)if(i.dom.parentNode==this.list){for(;e!=i.dom;)t();e=i.dom.nextSibling}else this.list.insertBefore(i.dom,e);for(;e;)t()}moveSelection(e){if(this.selectedIndex<0)return;let t=this.view.state.field(Le),i=Mt(t.diagnostics,this.items[e].diagnostic);i&&this.view.dispatch({selection:{anchor:i.from,head:i.to},scrollIntoView:!0,effects:Hu.of(i)})}static open(e){return new n(e)}};function zb(n,e='viewBox="0 0 40 40"'){return`url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" ${e}>${encodeURIComponent(n)}</svg>')`}function rr(n){return zb(`<path d="m0 2.5 l2 -1.5 l1 0 l2 1.5 l1 0" stroke="${n}" fill="none" stroke-width=".7"/>`,'width="6" height="3"')}var qb=C.baseTheme({".cm-diagnostic":{padding:"3px 6px 3px 8px",marginLeft:"-1px",display:"block",whiteSpace:"pre-wrap"},".cm-diagnostic-error":{borderLeft:"5px solid #d11"},".cm-diagnostic-warning":{borderLeft:"5px solid orange"},".cm-diagnostic-info":{borderLeft:"5px solid #999"},".cm-diagnostic-hint":{borderLeft:"5px solid #66d"},".cm-diagnosticAction":{font:"inherit",border:"none",padding:"2px 4px",backgroundColor:"#444",color:"white",borderRadius:"3px",marginLeft:"8px",cursor:"pointer"},".cm-diagnosticSource":{fontSize:"70%",opacity:.7},".cm-lintRange":{backgroundPosition:"left bottom",backgroundRepeat:"repeat-x",paddingBottom:"0.7px"},".cm-lintRange-error":{backgroundImage:rr("#f11")},".cm-lintRange-warning":{backgroundImage:rr("orange")},".cm-lintRange-info":{backgroundImage:rr("#999")},".cm-lintRange-hint":{backgroundImage:rr("#66d")},".cm-lintRange-active":{backgroundColor:"#ffdd9980"},".cm-tooltip-lint":{padding:0,margin:0},".cm-lintPoint":{position:"relative","&:after":{content:'""',position:"absolute",bottom:0,left:"-2px",borderLeft:"3px solid transparent",borderRight:"3px solid transparent",borderBottom:"4px solid #d11"}},".cm-lintPoint-warning":{"&:after":{borderBottomColor:"orange"}},".cm-lintPoint-info":{"&:after":{borderBottomColor:"#999"}},".cm-lintPoint-hint":{"&:after":{borderBottomColor:"#66d"}},".cm-panel.cm-panel-lint":{position:"relative","& ul":{maxHeight:"100px",overflowY:"auto","& [aria-selected]":{backgroundColor:"#ddd","& u":{textDecoration:"underline"}},"&:focus [aria-selected]":{background_fallback:"#bdf",backgroundColor:"Highlight",color_fallback:"white",color:"HighlightText"},"& u":{textDecoration:"none"},padding:0,margin:0},"& [name=close]":{position:"absolute",top:"0",right:"2px",background:"inherit",border:"none",font:"inherit",padding:0,margin:0}},"&dark .cm-lintRange-active":{backgroundColor:"#86714a80"},"&dark .cm-panel.cm-panel-lint ul":{"& [aria-selected]":{backgroundColor:"#2e343e"}}});function Kb(n){return n=="error"?4:n=="warning"?3:n=="info"?2:1}function $b(n){let e="hint",t=1;for(let i of n){let s=Kb(i.severity);s>t&&(t=s,e=i.severity)}return e}var qu=wc(Fb,{hideOn:Pb}),jb=[Le,C.decorations.compute([Le],n=>{let{selected:e,panel:t}=n.field(Le);return!e||!t||e.from==e.to?O.none:O.set([Nb.range(e.from,e.to)])}),qu,qb];var Ku=[Dc(),Oc(),mc(),Gf(),of(),fc(),pc(),W.allowMultipleSelections.of(!0),Es(),Ps(af,{fallback:!0}),uf(),Lf(),Nf(),bc(),yc(),gc(),Ou(),bt.of([...Pf,...Su,...Pu,...Jf,...nf,...Nl,...Wu])];var Ub=Os.define({name:"latex",startState:()=>({inMath:!1,inComment:!1}),token(n,e){if(n.sol()&&(e.inComment=!1),e.inComment){for(;!n.eol();){if(n.match(/^.*?%/))return e.inComment=!1,"comment";n.next()}return"comment"}return e.inMath?n.match(/^\$\$/)||n.match(/^\$/)?(e.inMath=!1,"keyword"):n.match(/^\\./)?"escape":n.match(/^%.*$/)?"comment":(n.next(),"string"):n.match(/^\$\$/)||n.match(/^\$/)?(e.inMath=!0,"keyword"):n.match(/^\\begin\{[^}]*\}/)||n.match(/^\\end\{[^}]*\}/)||n.match(/^\\[a-zA-Z@]+\*?/)?"keyword":n.match(/^\\./)?"escape":n.match(/^%/)?(e.inComment=!0,n.skipToEnd(),"comment"):n.match(/^\\./)?"escape":n.match(/^[{}]/)?"brace":n.match(/^\[[^\]]*\]/)?"propertyName":(n.next(),null)},languageData:{commentTokens:{line:"%"},closeBrackets:{brackets:["(","[","{","'",'"']}}}),_b='ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace',Gb=C.theme({"&":{height:"100%",fontSize:"12px",backgroundColor:"transparent",color:"var(--dsw-alias-label-primary, #e6e6e6)"},"&.cm-focused":{outline:"none"},".cm-scroller":{fontFamily:_b,lineHeight:"18px",overflow:"auto",scrollbarWidth:"thin",scrollbarColor:"rgba(128,128,128,0.45) transparent"},".cm-scroller::-webkit-scrollbar":{width:"8px",height:"8px"},".cm-scroller::-webkit-scrollbar-track":{background:"transparent"},".cm-scroller::-webkit-scrollbar-thumb":{background:"rgba(128,128,128,0.42)",borderRadius:"4px"},".cm-scroller::-webkit-scrollbar-thumb:hover":{background:"rgba(128,128,128,0.62)"},".cm-scroller::-webkit-scrollbar-corner":{background:"transparent"},".cm-content":{padding:"6px 0",caretColor:"var(--dsw-alias-label-primary, #e6e6e6)"},".cm-line":{padding:"0 8px"},".cm-section-rule":{borderTop:"1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.30))",paddingTop:"3px",marginTop:"5px"},".cm-sec-band-0":{backgroundColor:"rgba(120, 170, 255, 0.05)"},".cm-sec-band-1":{backgroundColor:"rgba(160, 200, 140, 0.05)"},".cm-sec-band-2":{backgroundColor:"rgba(217, 154, 43, 0.04)"},".cm-sec-band-3":{backgroundColor:"rgba(190, 150, 230, 0.045)"},".cm-gutters":{backgroundColor:"transparent",border:"none",color:"var(--dsw-alias-label-secondary, #9aa0a6)",paddingLeft:"2px"},".cm-lineNumbers .cm-gutterElement":{padding:"0 6px 0 2px",minWidth:"22px"},".cm-activeLine":{backgroundColor:"transparent"},".cm-activeLineGutter":{backgroundColor:"transparent",color:"var(--dsw-alias-label-primary, #e6e6e6)"},".cm-cursor, .cm-dropCursor":{borderLeftColor:"var(--dsw-alias-label-primary, #e6e6e6)"},"&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":{backgroundColor:"rgba(120, 170, 255, 0.28)"},".cm-selectionMatch":{backgroundColor:"rgba(120, 170, 255, 0.30)",outline:"1px solid rgba(120, 170, 255, 0.45)",borderRadius:"2px"},".cm-matchingBracket, &.cm-focused .cm-matchingBracket":{backgroundColor:"rgba(120, 170, 255, 0.20)",outline:"none"},".cm-searchMatch":{backgroundColor:"rgba(245, 158, 11, 0.35)",outline:"1px solid rgba(245, 158, 11, 0.6)",borderRadius:"2px"},".cm-searchMatch.cm-searchMatch-selected":{backgroundColor:"rgba(239, 68, 68, 0.35)",outline:"1px solid rgba(239, 68, 68, 0.65)"},".cm-flash-line":{backgroundColor:"rgba(87, 180, 107, 0.34)"},".cm-panels":{backgroundColor:"var(--dsw-alias-bg-layer-1, #232323)",color:"var(--dsw-alias-label-primary, #e6e6e6)"},".cm-panels.cm-panels-top":{borderBottom:"1px solid var(--dsw-alias-border-l1, #3a3a3a)"},".cm-textfield":{backgroundColor:"transparent",color:"inherit",border:"1px solid var(--dsw-alias-border-l1, #3a3a3a)",borderRadius:"4px"},".cm-button":{backgroundImage:"none",backgroundColor:"transparent",color:"inherit",border:"1px solid var(--dsw-alias-border-l1, #3a3a3a)",borderRadius:"4px"},".cm-tooltip":{backgroundColor:"var(--dsw-alias-bg-overlay, #2b2b2b)",color:"var(--dsw-alias-label-primary, #e6e6e6)",border:"1px solid var(--dsw-alias-border-l1, #3a3a3a)"},".cm-tooltip-autocomplete > ul > li[aria-selected]":{backgroundColor:"var(--dsw-alias-bg-layer-2, #333)",color:"var(--dsw-alias-label-primary, #e6e6e6)"}},{dark:!0}),Se={comment:"var(--dsw-alias-label-secondary, #9aa0a6)",keyword:"#c678dd",string:"#98c379",number:"#d19a66",func:"#61afef",typeName:"#e5c07b",property:"#e06c75",invalid:"#f44747",escape:"#56b6c2"},Yb=xi.define([{tag:k.comment,color:Se.comment,fontStyle:"italic"},{tag:k.keyword,color:Se.keyword},{tag:k.operator,color:"var(--dsw-alias-label-primary, #e6e6e6)"},{tag:k.string,color:Se.string},{tag:k.number,color:Se.number},{tag:k.definition(k.variableName),color:Se.func},{tag:k.function(k.variableName),color:Se.func},{tag:k.typeName,color:Se.typeName},{tag:k.propertyName,color:Se.property},{tag:k.className,color:Se.typeName},{tag:k.invalid,color:Se.invalid},{tag:k.meta,color:Se.keyword},{tag:k.processingInstruction,color:Se.keyword},{tag:k.escape,color:Se.escape},{tag:k.brace,color:"var(--dsw-alias-label-secondary, #9aa0a6)"},{tag:k.emphasis,fontStyle:"italic"},{tag:k.strong,fontWeight:"bold"},{tag:k.link,color:Se.func,textDecoration:"underline"}]),Uu=new Rt,_u=new Rt;function Gu(n){return n?C.lineWrapping:[]}function Xb(n,e){let t=n.doc.lineAt(e),i=/^\s*\\begin\s*\{([^{}]+)\}/.exec(t.text);if(!i)return null;let s=i[1].trim();if(!s)return null;let r=s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),o=new RegExp("\\\\begin\\s*\\{"+r+"\\}","g"),l=new RegExp("\\\\end\\s*\\{"+r+"\\}","g"),a=(f,u)=>(f.match(u)||[]).length,h=a(t.text,o)-a(t.text,l);if(h<=0)return null;let c=n.doc.lines;for(let f=t.number+1;f<=c;f++){let u=n.doc.line(f);if(h+=a(u.text,o)-a(u.text,l),h<=0){let d=t.to,p=u.from;return p>d?{from:d,to:p}:null}}return null}var Jb=/^\s*\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\])?\s*\{/,Qb=/^\s*\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\])?\s*\{/,Zb={part:0,chapter:1,section:2},$u=["cm-sec-band-0","cm-sec-band-1","cm-sec-band-2","cm-sec-band-3"],ju=new WeakMap;function ey(n){let e=ju.get(n);if(e)return e;let t=9,i=[];for(let o=1;o<=n.lines;o++){let l=Qb.exec(n.line(o).text);if(!l)continue;let a=Zb[l[1]];a!==void 0&&(a<t&&(t=a),i.push({number:o,rank:a}))}let s=[];for(let o of i)o.rank===t&&s.push(o.number);let r={starts:s};return ju.set(n,r),r}function ty(n,e){let t=n.starts,i=-1;for(let s=0;s<t.length&&!(t[s]>e);s++)i=s;return i}function iy(){let n=t=>{let i=new le,s=ey(t.state.doc);for(let r of t.visibleRanges){let o=t.state.doc.lineAt(r.from).number,l=t.state.doc.lineAt(r.to).number;for(let a=o;a<=l;a++){let h=t.state.doc.line(a),c=a>1&&Jb.test(h.text),f=ty(s,a),u=[];c&&u.push("cm-section-rule"),f>=0&&u.push($u[f%$u.length]),u.length&&i.add(h.from,h.from,O.line({class:u.join(" ")}))}}return i.finish()};class e{constructor(i){this.decorations=n(i)}update(i){(i.docChanged||i.viewportChanged)&&(this.decorations=n(i.view))}}return _.fromClass(e,{decorations:t=>t.decorations})}function ny(n){let e=s=>Object.keys(s||{}).map(r=>r.replace(/[A-Z]/g,o=>"-"+o.toLowerCase())+": "+s[r]).join("; "),t=s=>{let r=new le,o=null;try{o=n.getSegments?n.getSegments(s.state.doc.toString()):null}catch{o=null}if(!o||!o.length)return r.finish();for(let l of s.visibleRanges){let a=s.state.doc.lineAt(l.from).number,h=s.state.doc.lineAt(l.to).number;for(let c=a;c<=h;c++){let f=o[c-1];if(!f||!f.length)continue;let u=s.state.doc.line(c),d=u.from;for(let p of f){let m=p&&p.text?p.text.length:0;if(m<=0)continue;let g=Math.min(d+m,u.to);if(g>d&&p.style&&r.add(d,g,O.mark({attributes:{style:e(p.style)}})),d=g,d>=u.to)break}}}return r.finish()};class i{constructor(r){this.decorations=t(r)}update(r){(r.docChanged||r.viewportChanged)&&(this.decorations=t(r.view))}}return _.fromClass(i,{decorations:s=>s.decorations})}function sy(n){if(!n.onComplete)return[];let t=[{autocomplete:i=>{let s=null;try{s=n.onComplete(i)}catch{s=null}return!s||!Array.isArray(s.options)||!s.options.length?null:{from:typeof s.from=="number"?s.from:i.pos,options:s.options.map(o=>o&&o.snippet?Of(o.snippet,o):o)}}}];return W.languageData.of(()=>t)}function ry(n,e){let t=e||{},i=bt.of([{key:"Mod-s",preventDefault:!0,run:()=>(t.onSave&&t.onSave(),!0)},{key:"F5",preventDefault:!0,run:()=>(t.onCompile&&t.onCompile(),!0)},{key:"Mod-f",preventDefault:!0,run:()=>(t.onSearch&&t.onSearch("find"),!0)},{key:"Mod-h",preventDefault:!0,run:()=>(t.onSearch&&t.onSearch("replace"),!0)},{key:"Mod-Shift-f",preventDefault:!0,run:()=>(t.onProjectSearch&&t.onProjectSearch(),!0)},{key:"F3",preventDefault:!0,run:()=>t.onSearchStep?(t.onSearchStep(1),!0):!1},{key:"Shift-F3",preventDefault:!0,run:()=>t.onSearchStep?(t.onSearchStep(-1),!0):!1},{key:"Escape",run:()=>t.onSearchEscape?t.onSearchEscape():!1}]),s=W.create({doc:t.doc||"",extensions:[i,Ku,Ub,Gb,Ps(Yb),Es(),ny(t),sy(t),iy(),uy,my,pl.of(Xb),_u.of(W.readOnly.of(!!t.readOnly)),Uu.of(Gu(t.wrap!==!1)),C.domEventHandlers({dblclick:(o,l)=>{if(!t.onDblClick)return!1;let a=l.posAtCoords({x:o.clientX,y:o.clientY});return a==null||t.onDblClick(l.state.doc.lineAt(a).number),!1},contextmenu:(o,l)=>{if(!t.onContextMenu)return!1;let a=l.posAtCoords({x:o.clientX,y:o.clientY});return a==null?!1:(o.preventDefault(),t.onContextMenu(l.state.doc.lineAt(a).number,o),!0)}}),C.updateListener.of(o=>{o.docChanged&&t.onChange&&t.onChange(o.state.doc.toString()),o.viewportChanged&&t.onViewport&&t.onViewport()})]}),r=new C({state:s,parent:n});return t.autofocus&&r.focus(),r}function oy(n,e){!n||n.state.doc.toString()===e||n.dispatch({changes:{from:0,to:n.state.doc.length,insert:e},selection:{anchor:Math.min(n.state.selection.main.anchor,e.length)}})}function ly(n){return n?n.state.doc.toString():""}function ay(n,e){n&&n.dispatch({effects:Uu.reconfigure(Gu(e!==!1))})}function hy(n,e){n&&n.dispatch({effects:_u.reconfigure(W.readOnly.of(!!e))})}function cy(n,e){if(!n)return;let t=n.state.doc.lines,i=Math.max(1,Math.min(t,Number(e)||1)),s=n.state.doc.line(i);n.dispatch({selection:{anchor:s.from},effects:C.scrollIntoView(s.from,{y:"center"})}),n.focus()}var Yu=L.define();function fy(n,e){let t=Array.isArray(n)?n:[],i=[];for(let s=0;s<t.length;s++){let r=t[s],o=Math.max(0,Number(r&&r.from)||0),l=Math.max(o,Number(r&&r.to)||0);l<=o||i.push(O.mark({class:s===e?"cm-searchMatch cm-searchMatch-selected":"cm-searchMatch"}).range(o,l))}return i.sort((s,r)=>s.from-r.from),O.set(i,!0)}var uy=Y.define({create(){return O.none},update(n,e){let t=n.map(e.changes);for(let i of e.effects)i.is(Yu)&&(t=fy(i.value.ranges,i.value.current));return t},provide:n=>C.decorations.from(n)});function dy(n,e,t){n&&n.dispatch({effects:Yu.of({ranges:e||[],current:Number(t)||0})})}var Xu=L.define();function py(n){let e=Array.isArray(n)?n:[],t=[];for(let i=0;i<e.length;i++){let s=Number(e[i]);!Number.isFinite(s)||s<1||t.push(s)}return t.sort((i,s)=>i-s),t}var my=Y.define({create(){return O.none},update(n,e){let t=n.map(e.changes);for(let i of e.effects){if(!i.is(Xu))continue;let s=e.state.doc,r=[],o=py(i.value.lines);for(let l=0;l<o.length;l++){let a=o[l];if(a>s.lines)continue;let h=s.line(a);r.push(O.line({class:"cm-flash-line"}).range(h.from))}t=O.set(r,!0)}return t},provide:n=>C.decorations.from(n)});function gy(n,e){n&&n.dispatch({effects:Xu.of({lines:e||[]})})}function by(n,e,t){if(!n)return;let i=n.state.doc.length,s=Math.max(0,Math.min(i,Number(e)||0)),r=Math.max(s,Math.min(i,Number(t)==null?s:Number(t)));n.dispatch({selection:{anchor:s,head:r},effects:C.scrollIntoView(s,{y:"center"})}),n.focus()}function yy(n,e,t){if(!n||!Array.isArray(e)||e.length===0)return;let i=[];for(let r=0;r<e.length;r++){let o=e[r];o&&i.push({from:Number(o.from)||0,to:Number(o.to)||0,insert:String(o.insert==null?"":o.insert)})}if(i.length===0)return;let s={changes:i};typeof t=="number"&&(s.selection={anchor:Math.max(0,Math.min(n.state.doc.length,t))}),n.dispatch(s),n.focus()}function xy(n){n&&n.focus()}function wy(n){n&&n.destroy()}function ky(n){n&&gn(n)}function vy(n){n&&Si(n)}function Sy(n,e){if(n){if(n.focus(),e==="selectAll"){n.dispatch({selection:{anchor:0,head:n.state.doc.length}});return}if(e==="undo"){gn(n);return}if(e==="redo"){Si(n);return}if(e==="paste"){let t=window.navigator&&window.navigator.clipboard;if(t&&typeof t.readText=="function"){t.readText().then(i=>{i&&n.dispatch(n.state.replaceSelection(i))}).catch(()=>{});return}try{document.execCommand("paste")}catch{}return}try{document.execCommand(e)}catch{}}}function Cy(n){if(!n)return{text:"",fromLine:0,toLine:0};let e=n.state.selection.main,t=n.state.sliceDoc(e.from,e.to),i=n.state.doc.lineAt(e.from).number,s=n.state.doc.lineAt(e.to).number;return{text:t,fromLine:i,toLine:s}}window.__molingCM={version:"6",create:ry,setDoc:oy,getDoc:ly,setWrap:ay,setReadOnly:hy,gotoLine:cy,focus:xy,destroy:wy,undo:ky,redo:vy,runCommand:Sy,getSelection:Cy,selectRange:by,applyEdits:yy,setSearchMarks:dy,setFlashLines:gy};})();
