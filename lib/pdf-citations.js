/**
 * PDF 引用悬停：从 pdftotext 的 -bbox XHTML 抽出引用标记词框，
 * 从 -layout 文本抽出编号参考文献条目。
 *
 * 只做解析（给定 pdftotext 输出），不跑进程、不碰磁盘 —— 便于单测。
 * 引用框坐标归一化到 0..1（x/y 是页面左上角起算的比例，w/h 是比例宽高）。
 */

/** pdftotext 的 XHTML 会转义 & < > 等字符；解码一次即可，不能反复解码。 */
export function decodeXmlText(text) {
  return String(text == null ? '' : text).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, function (all, body) {
    if (body[0] === '#') {
      var cp = (body[1] === 'x' || body[1] === 'X') ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!isFinite(cp) || cp < 0 || cp > 0x10ffff) return all
      try { return String.fromCodePoint(cp) } catch (_) { return all }
    }
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    return "'"
  })
}

/** 解析 pdftotext -bbox 输出。每页：{width,height,words:[{text,x,y,w,h}]}（单位 pt）。 */
export function parsePdfBbox(xml) {
  var src = String(xml == null ? '' : xml)
  var pages = []
  var pageRe = /<page\b([^>]*)>([\s\S]*?)<\/page>/g
  var pm
  while ((pm = pageRe.exec(src))) {
    var dm = /(?:^|\s)width="([^"]+)"[^>]*\bheight="([^"]+)"/.exec(pm[1])
    if (!dm) continue
    var width = Number(dm[1])
    var height = Number(dm[2])
    if (!(width > 0) || !(height > 0)) continue
    var words = []
    var wordRe = /<word\b([^>]*)>([\s\S]*?)<\/word>/g
    var wm
    while ((wm = wordRe.exec(pm[2]))) {
      var bm = /xMin="([^"]+)"\s+yMin="([^"]+)"\s+xMax="([^"]+)"\s+yMax="([^"]+)"/.exec(wm[1])
      if (!bm) continue
      var tx = decodeXmlText(wm[2]).trim()
      if (!tx) continue
      var x = Number(bm[1]), y = Number(bm[2]), x2 = Number(bm[3]), y2 = Number(bm[4])
      if (!isFinite(x) || !isFinite(y) || !isFinite(x2) || !isFinite(y2)) continue
      words.push({ text: tx, x: x, y: y, w: x2 - x, h: y2 - y })
    }
    pages.push({ width: width, height: height, words: words })
  }
  return pages
}

/**
 * 解析方括号里的编号引用：1 / 1,3 / 24–25,31–35 / 全角逗号等。
 * 只接受数字、逗号、分号和区间连字符；有别的字符（数学式 [0,1] / [1,n]）就返回 null。
 * 返回去重、按出现顺序展开的编号数组；不合法返回 null。
 */
export function parseCitationNumbers(inner) {
  var s = String(inner == null ? '' : inner).trim()
  if (!s || s.length > 120) return null
  s = s.replace(/[\u2010-\u2015\u2212\uFF0D]/g, '-')
  s = s.replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xfee0) })
  s = s.replace(/[，、；]/g, function (c) { return (c === '；' || c === ';') ? ';' : ',' })
  var parts = s.split(/[;,]/)
  var nums = []
  var seen = {}
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim()
    if (!p) return null
    var m = /^(\d+)\s*(?:-\s*(\d+))?$/.exec(p)
    if (!m) return null
    var a = Number(m[1])
    var b = m[2] === undefined ? a : Number(m[2])
    if (!(a >= 1) || !(b >= 1) || b < a || b - a > 200) return null
    for (var n = a; n <= b; n++) {
      if (!seen[n]) { seen[n] = true; nums.push(n) }
    }
  }
  return nums.length ? nums : null
}

function isReferenceHeading(line) {
  var t = String(line || '').trim().replace(/\s+/g, '')
  if (!t || t.length > 24) return false
  // 允许带章节号，如「7 参考文献」「7. 参考文献」「第7章 参考文献」。
  t = t.replace(/^第?[0-9一二三四五六七八九十]+[章节.、]*/, '')
  return /^(?:参考文献|references?|bibliography)$/i.test(t)
}

function isBackMatterHeading(line) {
  var t = String(line || '').trim()
  if (!t || t.length > 60) return false
  return /^(?:附录(?:\s*[A-Za-z0-9一二三四五六七八九十]+)?|致\s*谢| acknowledg(e)?ments?|作者简介|个人简历|攻读.*学位.*|学位论文.*(?:声明|数据集)|独创性声明|附\s*录|appendix\b)/i.test(t)
}

function joinReferenceLines(lines) {
  var out = ''
  for (var i = 0; i < (lines || []).length; i++) {
    var line = String(lines[i] == null ? '' : lines[i]).replace(/\s+/g, ' ').trim()
    if (!line) continue
    if (!out) { out = line; continue }
    var a = out.charAt(out.length - 1)
    var b = line.charAt(0)
    var cjkA = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f]/.test(a)
    var cjkB = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f]/.test(b)
    var noSpace = cjkA || cjkB || /[-–—/_\[]$/.test(out) || /^[,.;:!?)\]，。；：！？）】、]/.test(line)
    out += noSpace ? line : (' ' + line)
  }
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * 从 pdftotext -layout 全文抽出 [1] [2] ... 连续编号的参考文献条目。
 * 只认连续递增的编号（遇到附录的 [1] 之类断号就停）；
 * 过滤页眉/页码等每页重复的装饰行。返回 { entries:[{num,text}], startPage:0-based|null }。
 */
export function parseReferencesFromLayout(text) {
  var rawPages = String(text == null ? '' : text).split('\f')
  var pages = rawPages.map(function (p) { return p.split(/\r?\n/) })
  var startHeading = ''

  // 同一行在 >=3 个页面出现 → 判定为页眉/页脚；只统计短行（长正文偶尔重复不算）。
  var freq = new Map()
  for (var f = 0; f < pages.length; f++) {
    var seen = new Set()
    for (var fi = 0; fi < pages[f].length; fi++) {
      var ft = pages[f][fi].trim()
      if (!ft || ft.length > 120 || /^\d+$/.test(ft) || seen.has(ft)) continue
      seen.add(ft)
      freq.set(ft, (freq.get(ft) || 0) + 1)
    }
  }

  var startPage = -1, startLine = -1
  outer: for (var p = 0; p < pages.length; p++) {
    for (var i = 0; i < pages[p].length; i++) {
      if (!isReferenceHeading(pages[p][i])) continue
      // 标题后同一页（或紧接的下一页）应有 [1] 条目；没有的话可能是目录/正文里提到「参考文献」。
      for (var q = p; q < Math.min(pages.length, p + 2); q++) {
        var from = q === p ? i + 1 : 0
        for (var j = from; j < pages[q].length; j++) {
          if (/^\[1\]\s*\S/.test(pages[q][j].trim())) { startPage = q; startLine = j; startHeading = pages[p][i].trim(); break outer }
        }
      }
    }
  }
  if (startPage < 0) return { entries: [], startPage: null, startHeading: '' }

  var entries = []
  var cur = null
  var expected = 1
  var ended = false
  for (var pg = startPage; pg < pages.length && !ended; pg++) {
    if (pg > startPage) {
      // 下一页里找不到「下一个编号」就说明文献表已结束（后面是附录/致谢）。
      var hasNext = pages[pg].some(function (l) {
        var mm = /^\[(\d+)\]/.exec(l.trim())
        return mm && Number(mm[1]) === expected
      })
      if (!hasNext) break
    }
    var lines = pages[pg]
    for (var li = pg === startPage ? startLine : 0; li < lines.length; li++) {
      var t = lines[li].trim()
      if (!t) continue
      var m = /^\[(\d+)\]\s*(.*)$/.exec(t)
      if (m) {
        var n = Number(m[1])
        if (n !== expected) { ended = true; break }
        cur = { num: n, lines: m[2] ? [m[2]] : [] }
        entries.push(cur)
        expected++
        continue
      }
      if (!cur) continue
      if (/^\d{1,4}$/.test(t)) continue
      if (freq.get(t) >= 3 && t.length <= 120) continue
      if (isBackMatterHeading(t)) { ended = true; break }
      cur.lines.push(t)
    }
  }

  return {
    entries: entries.map(function (e) {
      return { num: e.num, text: joinReferenceLines(e.lines).slice(0, 2000) }
    }),
    startPage: startPage
    , startHeading: startHeading
  }
}

/** 在一页的词序列里找 [..] 候选（可能被空格/换行拆成多个 word，需要拼回去）。 */
function collectCitationTokens(page) {
  var out = []
  var words = page.words || []
  var pending = null
  for (var i = 0; i < words.length; i++) {
    var w = words[i]
    var s = w.text
    if (pending) {
      var mid = pending.y + pending.h / 2
      var wmid = w.y + w.h / 2
      if (Math.abs(mid - wmid) > Math.max(3, pending.h * 0.8)) pending = null
    }
    if (pending) {
      pending.text += s
      var nx1 = Math.min(pending.x, w.x)
      var ny1 = Math.min(pending.y, w.y)
      var nx2 = Math.max(pending.x + pending.w, w.x + w.w)
      var ny2 = Math.max(pending.y + pending.h, w.y + w.h)
      pending.x = nx1; pending.y = ny1; pending.w = nx2 - nx1; pending.h = ny2 - ny1
      pending.words++
      if (s.indexOf(']') >= 0) {
        var full = pending.text
        var close = full.indexOf(']')
        out.push({ text: full.slice(0, close + 1), x: pending.x, y: pending.y, w: pending.w, h: pending.h })
        pending = null
        // 同一个 word 里可能在 ] 之后还有下一个 [..]；继续用余下文本扫。
        var tail = full.slice(close + 1)
        if (tail.indexOf('[') >= 0) {
          var c2 = tail.indexOf(']')
          if (c2 >= 0) out.push({ text: tail.slice(tail.indexOf('['), c2 + 1), x: w.x, y: w.y, w: w.w, h: w.h })
        }
      } else if (pending.text.length > 120 || pending.words > 24) pending = null
      continue
    }
    var cursor = 0
    while (cursor < s.length) {
      var open = s.indexOf('[', cursor)
      if (open < 0) break
      var close2 = s.indexOf(']', open + 1)
      if (close2 >= 0) {
        // 若括号只占 word 的一部分，按字符比例收窄框（pdftotext 的 word 里常带标点）。
        var charW = w.w / Math.max(1, s.length)
        out.push({
          text: s.slice(open, close2 + 1),
          x: w.x + charW * open,
          y: w.y,
          w: charW * (close2 + 1 - open),
          h: w.h
        })
        cursor = close2 + 1
      } else {
        var cw = w.w / Math.max(1, s.length)
        pending = { text: s.slice(open), x: w.x + cw * open, y: w.y, w: w.w - cw * open, h: w.h, words: 1 }
        cursor = s.length
      }
    }
  }
  return out
}

function round6(v) { return Math.round(v * 1000000) / 1000000 }

/** 在 bbox 的词序列里从后往前找参考文献标题，返回标题起点的词下标（找不到 -1）。 */
function referenceHeadingCutoff(page, headingText) {
  var want = String(headingText || '').replace(/\s+/g, '').toLowerCase()
  if (!want) return -1
  var words = page.words || []
  for (var i = words.length - 1; i >= 0; i--) {
    var acc = ''
    for (var j = i; j < Math.min(words.length, i + 30); j++) {
      acc += String(words[j].text || '').replace(/\s+/g, '')
      if (acc.length > want.length) break
      if (acc.toLowerCase() === want) return i
    }
  }
  return -1
}

/**
 * 组出给前端用的索引：{references:[{num,text}], citations:[{page,nums,x,y,w,h}]}。
 * citations.page 是 1-based；坐标是相对页宽/高的 0..1 比例。
 */
export function buildPdfCitationIndex(bboxXml, layoutText) {
  var pages = parsePdfBbox(bboxXml)
  var refData = parseReferencesFromLayout(layoutText)
  var references = refData.entries || []
  var known = new Set()
  for (var i = 0; i < references.length; i++) known.add(references[i].num)
  var citations = []
  if (references.length) {
    for (var pi = 0; pi < pages.length; pi++) {
      if (refData.startPage !== null && pi > refData.startPage) break
      var page = pages[pi]
      if (!(page.width > 0) || !(page.height > 0)) continue
      var scanWords = page.words
      if (refData.startPage !== null && pi === refData.startPage) {
        // 和正文同页的参考文献：只扫描标题之前的词；找不到标题就不收这一页（宁可少收不误报）。
        var cut = referenceHeadingCutoff(page, refData.startHeading)
        if (cut < 0) break
        scanWords = (page.words || []).slice(0, cut)
      }
      var toks = collectCitationTokens({ width: page.width, height: page.height, words: scanWords })
      for (var ti = 0; ti < toks.length; ti++) {
        var tok = toks[ti]
        var m = /^\[([\s\S]+)\]$/.exec(tok.text.trim())
        if (!m) continue
        var nums = parseCitationNumbers(m[1])
        if (!nums) continue
        var allKnown = true
        for (var k = 0; k < nums.length; k++) if (!known.has(nums[k])) { allKnown = false; break }
        if (!allKnown) continue
        if (!(tok.w > 0) || !(tok.h > 0)) continue
        citations.push({
          page: pi + 1,
          nums: nums,
          x: round6(tok.x / page.width),
          y: round6(tok.y / page.height),
          w: round6(tok.w / page.width),
          h: round6(tok.h / page.height)
        })
      }
    }
  }
  return { references: references, citations: citations }
}

// 供单测使用的内部小工具（不影响对外接口）。
export { collectCitationTokens, joinReferenceLines }
