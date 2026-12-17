import path from 'node:path'
import Config from './Config.js'
import { decodeAny, prepare } from './ImagePrep.js'
import { recognize, assertNotCancelled, isCancelled } from './OcrEngine.js'
import { cleanupLines } from './TextCleaner.js'
import { configuredDictionary, fuseAffixes, parseAffixLines } from './Affix.js'
import { decodeImage, detectTextRegions, loadBank, loadVariants, applyVariants, buildOutlinedBank } from './GlyphBank.js'
import { pluginRoot } from '../model/path.js'

/**
 * 把「一张截图」跑成结果：优先走字形库（点阵字逐像素查表），失败再回落 OCR。
 *
 * 插件命令与 tools/dataset.mjs 都走这里，保证「评估的东西」和「线上跑的东西」是同一套逻辑。
 *
 * OCR 只作为最后手段：`ocr.enable` 默认关闭（旧配置里的 `glyph.ocrFallback` 仍然兼容），
 * 字形库认不出就直接返回空结果，由命令给出「没认出词条」的提示，而不是抛「OCR 不可用」。
 *
 * 传了 options.signal 时，超时（abort）会在这里尽早退出：
 * 已经没人等的结果没必要把后面的几轮 OCR 跑完。
 *
 * @param {Buffer} buffer 图片二进制
 * @param {object} cfg 配置（默认读 Config）
 * @param {{affix?:boolean, glyph?:boolean, signal?:AbortSignal}} options
 * @returns {Promise<{source:'glyph'|'ocr', prep:object, main:object, lines:string[], affixes:object[], coverage?:number}>}
 */
export async function analyze(buffer, cfg = Config.get(), options = {}) {
  // OCR 兜底开关：顶层 ocr.enable 优先，兼容旧配置 glyph.ocrFallback
  const ocrEnabled = cfg.ocr?.enable === true || cfg.glyph?.ocrFallback === true
  if (options.glyph !== false) {
    const glyph = await tryGlyph(buffer, cfg, options)
    if (glyph) {
      // 没认出词条、又不允许 OCR 时，直接把字形库的结果交回去（避免无谓的 OCR）
      if (!options.affix || glyph.affixes.length || !ocrEnabled) return glyph
    }
    assertNotCancelled(options.signal)
    if (!ocrEnabled) {
      return { source: 'glyph', coverage: 0, prep: { scale: 1, changed: false, note: '' }, main: { text: '', lines: [] }, lines: [], affixes: [] }
    }
  }
  return analyzeWithOcr(buffer, cfg, options)
}

/* ------------------------------------------------------------------ *
 * 字形库通道
 * ------------------------------------------------------------------ */

let bankCache = { key: '', banks: null }

export function getBanks(cfg) {
  const dir = cfg.glyph?.dir
    ? path.isAbsolute(cfg.glyph.dir)
      ? cfg.glyph.dir
      : path.resolve(pluginRoot, cfg.glyph.dir)
    : path.join(pluginRoot, 'resources', 'fontbank')

  const files = ['mingliu-12px.bin', 'mingliu-12px-bold.bin'].map((name) => path.join(dir, name))
  const key = files.join('|')
  if (bankCache.key === key && bankCache.banks) return bankCache.banks

  const banks = files.map((file) => loadBank(file)).filter(Boolean)
  if (banks.length) {
    const variants = loadVariants(path.join(dir, 'variants.json'))
    for (const bank of banks) applyVariants(bank, variants)
  }
  bankCache = { key, banks: banks.length ? banks : null }
  return bankCache.banks
}

async function tryGlyph(buffer, cfg, options = {}) {
  assertNotCancelled(options.signal)

  const banks = getBanks(cfg)
  if (!banks || cfg.glyph?.enable === false) return null

  // PNG 走内置解码；JPEG/WebP 只有装了 jimp 才解得动，解不动就安静回落 OCR
  const image = await decodeAny(buffer)
  if (!image) return null

  const minCoverage = cfg.glyph?.minCoverage ?? 0.7
  const minLineRatio = cfg.glyph?.minLineRatio ?? 0.98
  // 词条行常带小图标/格子的干扰，命中率会明显偏低；只要结构像词条就放宽得多
  const minAffixRatio = cfg.glyph?.minAffixLineRatio ?? 0.5
  const acceptLine = (line) =>
    line.ratio >= minLineRatio || (/Lv\.[\d]/.test(line.text) && line.ratio >= minAffixRatio)
  const parseOptions = { percentLimit: cfg.affix?.percentLimit ?? 100 }
  const dictionary = options.affix ? configuredDictionary() : null
  const parseFrom = (decodedLines) => {
    const pass = {
      lang: 'glyph',
      scale: 1,
      primary: true,
      items: parseAffixLines(
        decodedLines
          .filter(acceptLine)
          .map((line) => ({ text: polishGlyphText(line.text), y: (line.y0 + line.y1) / 2 })),
        parseOptions,
      ),
    }
    return fuseAffixes([pass], {
      dictionary,
      maxDistance: cfg.affix?.maxDistance ?? 2,
      percentLimit: cfg.affix?.percentLimit ?? 100,
    })
  }

  // 截图可能带了背包/按钮：整图之外，再试「文字面板」区域，按识别到的词条数择优
  const regions =
    cfg.glyph?.autoCrop === false
      ? [{ x0: 0, x1: image.width - 1, full: true }]
      : detectTextRegions(image, cfg.glyph || {})

  let best = null
  for (const region of regions) {
    assertNotCancelled(options.signal)
    const decoded = decodeImage(image, banks, { ...(cfg.glyph || {}), crop: region })
    if (!decoded.total) continue

    const coverage = decoded.matched / decoded.total
    if (coverage < minCoverage) continue

    if (!decoded.lines.some(acceptLine)) continue
    const affixes = options.affix ? parseFrom(decoded.lines) : []

    const score = affixes.length * 1000 + coverage
    if (!best || score > best.score) best = { decoded, coverage, affixes, score, region }
  }

  if (!best) return null

  let { decoded, coverage, affixes, region } = best

  // 左右对比布局：把两侧分别裁出来解码；命令需要同时拿到两件装备
  const compare = options.affix ? detectComparison(decoded.lines, cfg, image.width) : null
  let comparison = null
  if (compare) {
    const sides = {}
    for (const [key, target] of Object.entries(compare)) {
      const sub = decodeImage(image, banks, { ...(cfg.glyph || {}), crop: target })
      if (!sub.total) continue
      const subCoverage = sub.matched / sub.total
      if (subCoverage < minCoverage) continue
      const subAffixes = parseFrom(sub.lines)
      if (!subAffixes.length) continue
      sides[key] = {
        side: key,
        affixes: subAffixes,
        glyphLines: sub.lines,
        coverage: subCoverage,
        title: titleFromLines(sub.lines) || extractTitle(image, target, banks, cfg),
        region: target,
      }
    }
    if (sides.left || sides.right) {
      comparison = sides
      const preferred = cfg.affix?.compareSide ?? 'left'
      const keys = preferred === 'both' ? ['left', 'right'] : [preferred === 'right' ? 'right' : 'left']
      const parts = keys.map((key) => sides[key]).filter(Boolean)
      const chosen = parts.length ? parts : Object.values(sides)
      decoded = { lines: chosen.flatMap((part) => part.glyphLines) }
      coverage = chosen.reduce((sum, part) => sum + part.coverage, 0) / chosen.length
      affixes = chosen.flatMap((part) => part.affixes)
      region = {
        x0: Math.min(...chosen.map((part) => part.region.x0)),
        x1: Math.max(...chosen.map((part) => part.region.x1)),
      }
    }
  }
  const lines = decoded.lines.map((line) => polishGlyphText(line.text)).filter((line) => keepGlyphLine(line))
  return {
    source: 'glyph',
    coverage,
    crop: region,
    glyph: decoded,
    prep: { scale: 1, changed: false, note: '' },
    main: {
      text: lines.join('\n'),
      lines: decoded.lines.map(toOcrLikeLine).filter((line) => keepGlyphLine(line.text)),
    },
    lines: lines.filter((line) => line.trim()),
    affixes,
    title: titleFromLines(decoded.lines) || extractTitle(image, region, banks, cfg),
    comparison,
  }
}

let titleBanksCache = { banks: null, titleBanks: null }

/** 标题是加粗+描边的艺术字：在原库基础上补一份「描边版」，不用单独维护 .bin */
function getTitleBanks(banks) {
  if (titleBanksCache.banks === banks) return titleBanksCache.titleBanks
  const outlined = banks.map((bank) => buildOutlinedBank(bank, 1)).filter(Boolean)
  titleBanksCache = { banks, titleBanks: outlined.length ? [...banks, ...outlined] : banks }
  return titleBanksCache.titleBanks
}

/**
 * 单独解一遍标题（装备名）
 *
 * 标题行常和右上角的徽标/边框粘在一起，整图按行切时会被并进一大块而丢掉；
 * 这里只取面板顶部的窄条重新解码，标题就能干净地切出来。
 */
/** 从一组已解码行里取装备标题（最上面那行装备名）；没解出来就返回空串 */
function titleFromLines(lines) {
  for (const line of lines) {
    const text = polishGlyphText(line?.text)
    if (!text) continue
    if (/需要超越|強化耐久|鑲嵌屬性|封印中/.test(text)) break
    if (/^[\[［【（(]/.test(text)) continue
    if ((text.match(/[\u3400-\u9fff]/g) || []).length >= 2) return text
  }
  return ''
}

function extractTitle(image, region, banks, cfg) {
  const { width, height, data } = image
  const x0 = Math.max(0, region?.x0 ?? 0)
  const x1 = Math.min(width - 1, region?.x1 ?? width - 1)
  if (x1 - x0 < 8) return ''

  const regionWidth = x1 - x0 + 1
  let top = -1
  for (let y = 0; y < Math.min(height, 300) && top < 0; y++) {
    let ink = 0
    let runs = 0
    let prev = 0
    for (let x = x0; x <= x1; x++) {
      const i = (y * width + x) * 4
      const on = 255 - Math.min(data[i], data[i + 1], data[i + 2]) > 40 ? 1 : 0
      if (on) {
        ink++
        if (!prev) runs++
      }
      prev = on
    }
    // 标题行的特征：若干段分开的墨迹；整行一条线的是边框/横幅，几粒的是噪点
    if (ink >= 6 && runs >= 4 && ink < regionWidth * 0.5) top = y
  }
  if (top < 0) return ''

  const start = Math.max(0, top - 2)
  const stripHeight = Math.min(16, height - start)
  if (stripHeight < 8) return ''
  const strip = { width, height: stripHeight, data: data.subarray(start * width * 4, (start + stripHeight) * width * 4) }

  // 标题可能命中常规体、粗体或描边版，而误命中时「拆碎的字形」也可能拼出很高的命中率。
  // 逐个字库单独解，优先取真正含有汉字/字母、字符数更多且拆得最少的那一行。
  let best = null
  for (const bank of getTitleBanks(banks)) {
    try {
      const decoded = decodeImage(strip, [bank], { ...(cfg.glyph || {}), crop: { x0, x1 } })
      const line = decoded.lines.find((item) => {
        const text = polishGlyphText(item.text)
        return /[\u3400-\u9fffA-Za-z]/.test(text)
      })
      if (!line) continue
      const text = polishGlyphText(line.text)
      const letters = (text.match(/[\u3400-\u9fffA-Za-z]/g) || []).length
      const ratio = Number.isFinite(line.ratio) ? line.ratio : 0
      const total = Number.isFinite(line.total) ? line.total : Infinity
      const better =
        !best ||
        letters > best.letters ||
        (letters === best.letters && ratio > best.ratio) ||
        (letters === best.letters && ratio === best.ratio && total < best.total)
      if (better) best = { text, letters, ratio, total }
    } catch {
      /* 某个字重解不出来就试下一个 */
    }
  }
  return best?.text || ''
}

/**
 * 左右对比布局：同一屏里两块并排的装备面板
 *
 * 判断依据：含 Lv. 的行按左边缘聚成两簇，两簇的纵向范围明显重叠（并排而不是上下）。
 * @returns {{left:{x0:number,x1:number}, right:{x0:number,x1:number}} | null}
 */
function detectComparison(lines, cfg, width) {
  const candidates = lines.filter((line) => /Lv\.[\d]/.test(line.text) && line.total >= 6)
  if (candidates.length < 4) return null

  // 同一块面板的 Lv. 行左边缘基本对齐；两块面板会明显错开几百像素
  const tolerance = cfg.affix?.compareGap ?? 24
  const clusters = []
  for (const line of [...candidates].sort((a, b) => a.x0 - b.x0)) {
    const last = clusters[clusters.length - 1]
    if (last && Math.abs(line.x0 - last.origin) <= tolerance) {
      last.lines.push(line)
      last.x1 = Math.max(last.x1, line.x1)
      last.y0 = Math.min(last.y0, line.y0)
      last.y1 = Math.max(last.y1, line.y1)
    } else {
      clusters.push({ lines: [line], origin: line.x0, x0: line.x0, x1: line.x1, y0: line.y0, y1: line.y1 })
    }
  }
  if (clusters.length < 2) return null

  const left = clusters[0]
  const right = clusters[clusters.length - 1]
  const overlap = Math.min(left.y1, right.y1) - Math.max(left.y0, right.y0)
  const minHeight = Math.min(left.y1 - left.y0, right.y1 - right.y0)
  if (overlap < minHeight * 0.5) return null
  if (left.lines.length < 2 || right.lines.length < 2) return null

  const pad = (c) => ({ x0: Math.max(0, c.x0 - 10), x1: Math.min(width - 1, c.x1 + 10) })
  return { left: pad(left), right: pad(right) }
}

/** 让字形通道的结果长得像 OCR 的结果，方便上层统一处理 */
function toOcrLikeLine(line) {
  return {
    text: polishGlyphText(line.text),
    confidence: Math.round((line.ratio || 0) * 100),
    bbox: { x0: 0, y0: line.y0, x1: 0, y1: line.y1 },
  }
}

/** 字形解码出来的文本已经足够干净，只需要几处确定性的归一 */
function polishGlyphText(text) {
  return String(text ?? '')
    .replace(/％/g, '%')
    .replace(/：/g, ':')
    .replace(/([A-Z])0(?=[A-Z])/g, '$1O') // B0SS → BOSS（MingLiU 的 O 与 0 位图相同）
    .trim()
}

/** 纯装饰符号行（界面上下的花纹）不算文字 */
function keepGlyphLine(text) {
  if (!text || !text.trim()) return false
  return /[\u3400-\u9fffA-Za-z0-9]/.test(text)
}

/* ------------------------------------------------------------------ *
 * OCR 通道
 * ------------------------------------------------------------------ */

async function analyzeWithOcr(buffer, cfg, options = {}) {
  const signal = options.signal

  assertNotCancelled(signal)
  const prep = await prepare(buffer, cfg.preprocess)
  assertNotCancelled(signal)

  // 词条模式需要行坐标做跨通道对齐，所以统一要 blocks
  const main = await recognize(prep.buffer, { lang: cfg.lang, psm: cfg.psm, detail: true, signal })
  const lines = cleanupLines(main.text)
  const result = { source: 'ocr', prep, main, lines, affixes: [] }

  if (!options.affix || cfg.affix?.enable === false) return result

  const parseOptions = { percentLimit: cfg.affix?.percentLimit ?? 100 }
  const passes = [
    {
      lang: cfg.lang,
      scale: prep.scale || 1,
      primary: true,
      items: parseAffixLines(main.lines || [], parseOptions),
    },
  ]

  const runPass = async (lang, prepared) => {
    // 每轮开始前检查一次：超时后剩下的轮次直接不跑
    assertNotCancelled(signal)
    const res = await recognize(prepared.buffer, { lang, psm: cfg.psm, detail: true, signal })
    passes.push({
      lang,
      scale: prepared.scale || 1,
      items: parseAffixLines(res.lines || [], parseOptions),
    })
  }

  try {
    if (cfg.affix?.dualPass) await runPass('eng', prep)
    if (cfg.affix?.fusion) {
      // 换一个放大倍数再认一遍：同一行不同尺度下的错误往往不重叠，投票能互补
      const level = cfg.preprocess?.maxScale ?? 3
      assertNotCancelled(signal)
      const alt = await prepare(buffer, {
        ...cfg.preprocess,
        targetWidth: Math.round((cfg.preprocess?.targetWidth ?? 640) * (4 / 3)),
        maxScale: Math.max(level * 2, 6),
      })
      await runPass(cfg.lang, alt)
      if (cfg.affix?.dualPass) await runPass('eng', alt)
    }
  } catch (err) {
    // 取消不是「通道失败」：必须往上抛，否则会继续跑完剩下的轮次
    if (isCancelled(err)) throw err
    logger?.warn?.(`[latale-ocr] 部分识别通道失败，使用已完成的通道：${err?.message || err}`)
  }

  result.affixes = fuseAffixes(passes, {
    dictionary: configuredDictionary(),
    maxDistance: cfg.affix?.maxDistance ?? 2,
    percentLimit: cfg.affix?.percentLimit ?? 100,
  })

  return result
}
