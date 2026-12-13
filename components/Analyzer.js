import path from 'node:path'
import Config from './Config.js'
import { decodeAny, prepare } from './ImagePrep.js'
import { recognize } from './OcrEngine.js'
import { cleanupLines } from './TextCleaner.js'
import { configuredDictionary, fuseAffixes, parseAffixLines } from './Affix.js'
import { decodeImage, loadBank, loadVariants, applyVariants } from './GlyphBank.js'
import { pluginRoot } from '../model/path.js'

/**
 * 把「一张截图」跑成结果：优先走字形库（点阵字逐像素查表），失败再回落 OCR。
 *
 * 插件命令与 tools/dataset.mjs 都走这里，保证「评估的东西」和「线上跑的东西」是同一套逻辑。
 *
 * @param {Buffer} buffer 图片二进制
 * @param {object} cfg 配置（默认读 Config）
 * @param {{affix?:boolean, glyph?:boolean}} options
 * @returns {Promise<{source:'glyph'|'ocr', prep:object, main:object, lines:string[], affixes:object[], coverage?:number}>}
 */
export async function analyze(buffer, cfg = Config.get(), options = {}) {
  if (options.glyph !== false) {
    const glyph = await tryGlyph(buffer, cfg, options)
    if (glyph) return glyph
  }
  return analyzeWithOcr(buffer, cfg, options)
}

/* ------------------------------------------------------------------ *
 * 字形库通道
 * ------------------------------------------------------------------ */

let bankCache = { key: '', banks: null }

function getBanks(cfg) {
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
  const banks = getBanks(cfg)
  if (!banks || cfg.glyph?.enable === false) return null

  // PNG 走内置解码；JPEG/WebP 只有装了 jimp 才解得动，解不动就安静回落 OCR
  const image = await decodeAny(buffer)
  if (!image) return null

  const decoded = decodeImage(image, banks, cfg.glyph || {})
  if (!decoded.total) return null

  const coverage = decoded.matched / decoded.total
  if (coverage < (cfg.glyph?.minCoverage ?? 0.7)) return null

  const minLineRatio = cfg.glyph?.minLineRatio ?? 0.98
  const goodLines = decoded.lines.filter((line) => line.ratio >= minLineRatio)
  if (!goodLines.length) return null

  const lines = decoded.lines.map((line) => polishGlyphText(line.text)).filter((line) => keepGlyphLine(line))
  const result = {
    source: 'glyph',
    coverage,
    glyph: decoded,
    prep: { scale: 1, changed: false, note: '' },
    main: {
      text: lines.join('\n'),
      lines: decoded.lines.map(toOcrLikeLine).filter((line) => keepGlyphLine(line.text)),
    },
    lines: lines.filter((line) => line.trim()),
    affixes: [],
  }

  if (options.affix) {
    const parseOptions = { percentLimit: cfg.affix?.percentLimit ?? 100 }
    const pass = {
      lang: 'glyph',
      scale: 1,
      primary: true,
      items: parseAffixLines(
        decoded.lines
          .filter((line) => line.ratio >= minLineRatio)
          .map((line) => ({ text: polishGlyphText(line.text), y: (line.y0 + line.y1) / 2 })),
        parseOptions,
      ),
    }
    result.affixes = fuseAffixes([pass], {
      dictionary: configuredDictionary(),
      maxDistance: cfg.affix?.maxDistance ?? 2,
      percentLimit: cfg.affix?.percentLimit ?? 100,
    })
    // 一行词条都没认出来（可能不是装备面板），交给 OCR 兜底
    if (!result.affixes.length) return null
  }

  return result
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
  const prep = await prepare(buffer, cfg.preprocess)
  // 词条模式需要行坐标做跨通道对齐，所以统一要 blocks
  const main = await recognize(prep.buffer, { lang: cfg.lang, psm: cfg.psm, detail: true })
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
    const res = await recognize(prepared.buffer, { lang, psm: cfg.psm, detail: true })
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
      const alt = await prepare(buffer, {
        ...cfg.preprocess,
        targetWidth: Math.round((cfg.preprocess?.targetWidth ?? 640) * (4 / 3)),
        maxScale: Math.max(level * 2, 6),
      })
      await runPass(cfg.lang, alt)
      if (cfg.affix?.dualPass) await runPass('eng', alt)
    }
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 部分识别通道失败，使用已完成的通道：${err?.message || err}`)
  }

  result.affixes = fuseAffixes(passes, {
    dictionary: configuredDictionary(),
    maxDistance: cfg.affix?.maxDistance ?? 2,
    percentLimit: cfg.affix?.percentLimit ?? 100,
  })

  return result
}
