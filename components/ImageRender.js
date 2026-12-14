import fs from 'node:fs'
import path from 'node:path'
import { loadBank, loadVariants, applyVariants } from './GlyphBank.js'
import { encodePng } from './ImagePrep.js'
import { pluginRoot } from '../model/path.js'

/**
 * 把「当前 / 强化满」两列词条画成一张图
 *
 * - 两列都用同一套 12px 点阵字重绘，字距统一（原图字距本身不匀，复制像素反而不好看）；
 * - 左右两列按「等级 / 名称 / 数值 / 括号」四段对齐，段宽取两列较大者；
 * - 颜色从原图对应词条上采样；右列括号百分比按规则着色：<70 黑、70~90 黄、≥90 红。
 */

const PAD = 10
// 出图整体放大倍数：点阵字按整数倍放大，字形依旧清晰（2 倍后正文约 22px 高）
const SCALE = 2
const GAP = 22
const SEG_GAP = 5
// 词条本体与算式之间的间距（算式统一从这里开始，纵向对齐）
const EXTRA_GAP = 12
const HEADER_GAP = 6
// 表头用亮橙 + 粗体，突出最重要的综合数值
const HEADER_COLOR = [255, 109, 0]
// 词条综合贡献值：灰黑，和词条本身的配色区分开
const EXTRA_COLOR = [70, 70, 70]
const LINE_H = 16
const HEADER_H = 18

const FALLBACK = { level: [190, 120, 0], name: [30, 63, 143], value: [122, 43, 191], bracket: [192, 57, 43] }

// 字库里缺失但形状相同的字：O 与 0 在 MingLiU 12px 下是同一个位图
const GLYPH_ALIASES = { O: '0' }

let cache = null

/** 两套字形：正文用常规体，表头用粗体（更醒目） */
function glyphs() {
  if (cache) return cache
  const dir = path.resolve(pluginRoot, 'resources/fontbank')
  const banks = ['mingliu-12px.bin', 'mingliu-12px-bold.bin']
    .map((name) => loadBank(path.join(dir, name)))
    .filter(Boolean)
  const variants = loadVariants(path.join(dir, 'variants.json'))
  for (const bank of banks) applyVariants(bank, variants)

  const build = (sources) => {
    const map = new Map()
    for (const bank of sources) {
      for (const [key, ch] of bank.exact) {
        if (map.has(ch)) continue
        const sep = key.indexOf(':')
        const [w, h] = key.slice(0, sep).split('x').map(Number)
        map.set(ch, { w, h, rows: Buffer.from(key.slice(sep + 1), 'base64') })
      }
    }
    // 字库里 O 和 0 的位图完全相同，按位图去重后 O 被合并掉了，用 0 补上
    for (const [ch, alias] of Object.entries(GLYPH_ALIASES)) {
      if (!map.has(ch) && map.has(alias)) map.set(ch, map.get(alias))
    }
    return map
  }

  const normal = build(banks)
  const bold = build(banks.slice(1))
  cache = { normal, bold }
  return cache
}

function normalGlyphs() {
  return glyphs().normal
}

/** 表头用粗体；粗体里缺字时退回常规体 */
function boldMap() {
  const { normal, bold } = glyphs()
  return { get: (ch) => bold.get(ch) || normal.get(ch) }
}

/** 数学符号要按「中轴」居中，不能贴基线（= × ÷ 之类贴底会像下划线） */
const CENTERED = new Set(['=', '×', '÷', '≈', '≠', '≤', '≥', '±', '·', '-'])
const isCjk = (ch) => /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(ch || '')

/** 位图行：库里的 rows 是 Buffer，解码出来的字形是 Uint8Array，两种都兼容 */
function rowBits(rows, index) {
  if (typeof rows.readUInt16LE === 'function') return rows.readUInt16LE(index * 2)
  return rows[index * 2] | (rows[index * 2 + 1] << 8)
}

function drawGlyph(img, x, y, glyph, color) {
  for (let row = 0; row < glyph.h; row++) {
    const bits = rowBits(glyph.rows, row)
    for (let col = 0; col < glyph.w; col++) {
      if (!(bits & (1 << (15 - col)))) continue
      const gx = x + col
      const gy = y + row
      if (gx < 0 || gy < 0 || gx >= img.width || gy >= img.height) continue
      const px = (gy * img.width + gx) * 4
      img.data[px] = color[0]
      img.data[px + 1] = color[1]
      img.data[px + 2] = color[2]
      img.data[px + 3] = 255
    }
  }
}

/** 画一段文字（带基线对齐），返回结束 x；map 不传时用常规体 */
function drawText(img, x, y, text, color, map = normalGlyphs()) {
  let cx = x
  for (const ch of String(text)) {
    if (ch === ' ') {
      cx += 4
      continue
    }
    const glyph = map.get(ch)
    if (!glyph) {
      cx += 5
      continue
    }
    const dy = isCjk(ch) ? 11 - glyph.h : CENTERED.has(ch) ? Math.round((11 - glyph.h) / 2) : 10 - glyph.h
    drawGlyph(img, cx, y + dy, glyph, color)
    cx += glyph.w + 1
  }
  return cx
}

function textWidth(text, map = normalGlyphs()) {
  let width = 0
  for (const ch of String(text)) {
    if (ch === ' ') {
      width += 4
      continue
    }
    const glyph = map.get(ch)
    width += glyph ? glyph.w + 1 : 5
  }
  return width
}

/** 把一行词条拆成 等级 / 名称 / 数值 / 括号 四段 */
function splitSegments(text) {
  const match = String(text).match(/^(Lv\.\d+)\s+(.*?)\s+([+-][\d.]+%?)\s*(\[[^\]]*\])?$/)
  if (!match) return { level: '', name: String(text), value: '', bracket: '' }
  return { level: match[1], name: match[2], value: match[3], bracket: match[4] || '' }
}

/** 取某个字形在源图里的主色（忽略接近白色的底） */
function glyphColor(image, glyph) {
  const counts = new Map()
  for (let row = 0; row < glyph.h; row++) {
    const bits = rowBits(glyph.rows, row)
    for (let col = 0; col < glyph.w; col++) {
      if (!(bits & (1 << (15 - col)))) continue
      const x = glyph.x + col
      const y = glyph.y + row
      if (x < 0 || y < 0 || x >= image.width || y >= image.height) continue
      const i = (y * image.width + x) * 4
      const r = image.data[i]
      const g = image.data[i + 1]
      const b = image.data[i + 2]
      if (r > 235 && g > 235 && b > 235) continue
      const key = `${r},${g},${b}`
      counts.set(key, (counts.get(key) || 0) + 1)
    }
  }
  let best = null
  for (const [key, count] of counts) if (!best || count > best.count) best = { key, count }
  return best ? best.key.split(',').map(Number) : null
}

/** 从原图的一行里按段采样颜色 */
function segmentColors(image, line) {
  const solid = (line?.glyphs || []).filter((glyph) => !glyph.space)
  if (!solid.length) return { ...FALLBACK }
  const idxLv = solid.findIndex((glyph) => glyph.ch === 'L')
  const idxName = solid.findIndex((glyph, i) => i > idxLv && glyph.ch && !/[\s.0-9LVlv]/.test(glyph.ch))
  const idxValue = solid.findIndex((glyph) => glyph.ch === '+' || glyph.ch === '-')
  const idxBracket = solid.findIndex((glyph, i) => i > idxValue && /[[（【！·]/.test(glyph.ch || ''))

  const colorOf = (from, to) => {
    const counts = new Map()
    for (let i = from; i < to; i++) {
      const color = glyphColor(image, solid[i])
      if (!color) continue
      const key = color.join(',')
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    let best = null
    for (const [key, count] of counts) if (!best || count > best.count) best = { key, count }
    return best ? best.key.split(',').map(Number) : null
  }

  return {
    level: colorOf(idxLv < 0 ? 0 : idxLv, idxName > 0 ? idxName : solid.length) || FALLBACK.level,
    name: colorOf(idxName > 0 ? idxName : 0, idxValue > 0 ? idxValue : solid.length) || FALLBACK.name,
    value: colorOf(idxValue > 0 ? idxValue : 0, idxBracket > 0 ? idxBracket : solid.length) || FALLBACK.value,
    bracket: colorOf(idxBracket > 0 ? idxBracket : 0, solid.length) || FALLBACK.bracket,
  }
}

const BRACKET_RULES = [
  { max: 70, fallback: [60, 60, 60] }, // <70 黑
  { max: 90, fallback: [214, 158, 0] }, // 70~90 黄
  { max: 101, fallback: [200, 40, 40] }, // >=90 红
]

function bracketRule(pct) {
  return BRACKET_RULES.find((rule) => pct < rule.max) || BRACKET_RULES[BRACKET_RULES.length - 1]
}

/** 从原图里按区间采样括号颜色（<70 / 70~90 / >=90） */
function bracketPalette(pairs) {
  const found = new Map()
  for (const pair of pairs) {
    const match = String(pair.current).match(/\[(\d+)%\]/)
    const colors = pair.colors?.bracket
    if (!match || !colors) continue
    const key = bracketRule(Number(match[1])).max
    if (!found.has(key)) found.set(key, colors)
  }
  return found
}

/**
 * @param {object} opts
 * @param {{width:number,height:number,data:Uint8Array}} opts.image 原图（用来取色）
 * @param {Array<{line:object, current:string, reinforced:string}>} opts.pairs
 * @param {number} [opts.currentTotal] 当前综合数值（写在左列表头括号里）
 * @param {number} [opts.reinforcedTotal] 强化满综合数值（写在右列表头括号里）
 */
export function renderCompare({ image, pairs, currentTotal, reinforcedTotal, scale = SCALE }) {
  if (!pairs.length) return null

  const rows = pairs.map((pair) => ({
    current: splitSegments(pair.current),
    reinforced: splitSegments(pair.reinforced),
    currentExtra: pair.currentExtra || '',
    reinforcedExtra: pair.reinforcedExtra || '',
    colors: pair.colors || segmentColors(image, pair.line),
  }))

  // 词条本体（等级+名称+数值+括号）单独算宽度；算式统一从固定的 x 开始，纵向对齐
  const affixWidth = (segs) => {
    const parts = [segs.level, segs.name, segs.value, segs.bracket].filter(Boolean)
    return parts.length ? parts.reduce((sum, part) => sum + textWidth(part), 0) + SEG_GAP * (parts.length - 1) : 0
  }
  const affixW = Math.max(...rows.map((row) => Math.max(affixWidth(row.current), affixWidth(row.reinforced))), 80)
  const extraW = Math.max(...rows.map((row) => Math.max(textWidth(row.currentExtra), textWidth(row.reinforcedExtra))), 0)
  const extraX = extraW ? affixW + EXTRA_GAP : affixW
  const colW = extraW ? extraX + extraW : affixW

  const leftName = '当前'
  const leftTag = currentTotal === undefined ? '' : `【${currentTotal}综合】`
  const rightName = '强化满'
  const rightTag = reinforcedTotal === undefined ? '' : `【${reinforcedTotal}综合】`
  const bold = boldMap()
  const headerWidth = (name, tag) => textWidth(name, bold) + (tag ? HEADER_GAP + textWidth(tag, bold) : 0)

  const palette = bracketPalette(pairs)
  const height = PAD * 2 + HEADER_H + LINE_H * rows.length
  const width = PAD * 2 + Math.max(colW * 2 + GAP, headerWidth(leftName, leftTag) + GAP + headerWidth(rightName, rightTag))

  const img = { width, height, data: new Uint8Array(width * height * 4).fill(255) }
  const rightX = PAD + colW + GAP
  const headColor = HEADER_COLOR
  drawText(img, PAD, PAD, leftName, headColor, bold)
  if (leftTag) drawText(img, PAD + textWidth(leftName, bold) + HEADER_GAP, PAD, leftTag, headColor, bold)
  drawText(img, rightX, PAD, rightName, headColor, bold)
  if (rightTag) drawText(img, rightX + textWidth(rightName, bold) + HEADER_GAP, PAD, rightTag, headColor, bold)

  const drawAffix = (x, y, segs, colors, bracketColor) => {
    let cx = x
    if (segs.level) cx = drawText(img, cx, y, segs.level, colors.level)
    if (segs.name) cx = drawText(img, cx + (cx > x ? SEG_GAP : 0), y, segs.name, colors.name)
    if (segs.value) cx = drawText(img, cx + SEG_GAP, y, segs.value, colors.value)
    if (segs.bracket) drawText(img, cx + SEG_GAP, y, segs.bracket, bracketColor)
  }

  rows.forEach((row, index) => {
    const top = PAD + HEADER_H + index * LINE_H
    drawAffix(PAD, top, row.current, row.colors, row.colors.bracket)
    if (row.currentExtra) drawText(img, PAD + extraX, top, row.currentExtra, EXTRA_COLOR)

    const pct = Number(String(row.reinforced.bracket || '').replace(/[^\d.]/g, ''))
    const rule = bracketRule(pct)
    drawAffix(PAD + colW + GAP, top, row.reinforced, row.colors, palette.get(rule.max) || rule.fallback)
    if (row.reinforcedExtra) drawText(img, PAD + colW + GAP + extraX, top, row.reinforcedExtra, EXTRA_COLOR)
  })

  return encodePng(upscale(img, scale))
}

/** 最近邻整数放大：像素字放大后仍是方块，不会糊 */
function upscale(img, factor) {
  if (!factor || factor === 1) return img
  const width = img.width * factor
  const height = img.height * factor
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const sy = Math.floor(y / factor)
    for (let x = 0; x < width; x++) {
      const sx = Math.floor(x / factor)
      const s = (sy * img.width + sx) * 4
      const d = (y * width + x) * 4
      data[d] = img.data[s]
      data[d + 1] = img.data[s + 1]
      data[d + 2] = img.data[s + 2]
      data[d + 3] = 255
    }
  }
  return { width, height, data }
}

export default { renderCompare }
