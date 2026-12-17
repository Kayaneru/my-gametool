import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import Config from './Config.js'
import { decodeAny } from './ImagePrep.js'
import { getBanks } from './Analyzer.js'
import { canonicalName, ensurePanel, loadPowerConfig } from './Power.js'
import { pluginRoot } from '../model/path.js'

/* ==========================================================================
 * 角色面板识别（#记录面板）
 *
 * 角色面板的字体和 UI 布局是固定的，所以这里不跑通用 OCR，而是和「综合计算」
 * 一样用字形库逐字匹配；区别只在于面板是「深色底 + 白字」，需要先把亮色文字
 * 从背景里分离出来（文本掩码），再按固定行序读取数值。
 *
 * 截图通常同时包含两块窗口：
 *   「能力值詳細資訊」：戰鬥力、命中率、貫穿力等
 *   「額外詳細資訊」：直接攻擊、力量、魔力、……、增加固定傷害等
 * 两块窗口的白色内容区会被自动定位，按内容区坐标解析固定行，不依赖图片在
 * 屏幕中的绝对位置（竖向上有少量抖动也能对齐）。
 *
 * 识别出的数值按两步写回：
 *   1. 先把提取后的 19 项完整写入 data/panel-record.yaml（记录表，每次覆盖最新）；
 *   2. 再由记录表更新 config/panel.yaml：
 *        power       ← 戰鬥力
 *        stats       ← 面板上的全部识别项
 *        attributes  ← 供 #战力计算 使用的基础值/加成（映射见 ATTRIBUTE_LINKS）
 *        weights 等其它字段保持不变。
 * ========================================================================== */

/** 字段 → 面板/输出里的显示名（顺序与 面板.yaml 一致） */
export const PANEL_FIELDS = {
  power: '战斗力',
  directAttack: '直接攻击',
  summonAttack: '召唤攻击',
  hitRate: '命中率',
  penetration: '贯穿力',
  strength: '力量',
  magic: '魔力',
  vitality: '体力',
  luck: '幸运',
  hp: 'HP',
  weaponAttack: '武器攻击力',
  attributePower: '属性力',
  normalMonsterDamage: '一般怪物伤害',
  bossMonsterDamage: 'BOSS怪物伤害',
  critDamage: '暴击伤害',
  minDamage: '最小伤害',
  maxDamage: '最大伤害',
  fixedDamage: '增加固定伤害',
  monsterDominance: '怪物支配力',
}

const FIELD_KEYS = Object.keys(PANEL_FIELDS)

/**
 * 识别项 → config/power.yaml 的属性键
 *
 * 力量 → 力魔，魔力 → 全能，属性力 → 表攻（表攻另外还要和武器攻击力比大小，
 * 见 writePanelRecord 里的 pickAttackStat）；武器攻击力与属性力同时记录在 stats。
 *
 * 目标可以给多个候选名：不同版本的 power.yaml 里「小怪额外伤害」「小怪支配力」
 * 等属性可能带 % 也可能不带。更新时优先找 panel.yaml 里已有的键，找不到才按
 * power.yaml 的 attributes 现有键新增，避免每次记录都多出一份重复属性。
 */
const ATTRIBUTE_LINKS = [
  [['爆伤'], 'critDamage'],
  [['最小'], 'minDamage'],
  [['最大'], 'maxDamage'],
  [['力魔'], 'strength'],
  [['全能'], 'magic'],
  [['固伤'], 'fixedDamage'],
  [['小怪额外伤害', '小怪额外伤害%'], 'normalMonsterDamage'],
  [['BOSS额外伤害', 'BOSS额外伤害%'], 'bossMonsterDamage'],
  [['HP'], 'hp'],
  [['体力'], 'vitality'],
]

const VALUE_CHARS = '0123456789%+~'
const PUNCT_CHARS = '.,'
const WHITE_MIN = 235
const INK_MIN = 195
const MAX_GLYPH_WIDTH = 8
const WHOLE_GLYPH_MIN = 0.6
const SEGMENT_MIN = 0.55
const SEGMENT_PENALTY = 0.35
const TOKEN_GAP = 6

/** 阈值/字形缓存：字形库对象由 Analyzer.getBanks() 缓存，这里只缓存拆出来的数字模板 */
let templateCache = { banks: null, templates: null }
let legacyCache = null

/**
 * 小字号（8px）兼容模板
 *
 * 部分分辨率/旧版本面板的数字比字库里的 9px 字形矮 1px。这里从
 * resources/panel/digits-8px.json 读取一份 8px 数字模板作为补充；
 * 主字库仍是 resources/fontbank，匹配时按尺寸罚分择优。
 */
function legacyTemplates() {
  if (legacyCache) return legacyCache
  legacyCache = { numeric: [], punct: [] }
  try {
    const file = path.join(pluginRoot, 'resources', 'panel', 'digits-8px.json')
    if (!fs.existsSync(file)) return legacyCache
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) || {}
    for (const [ch, variants] of Object.entries(parsed.chars || {})) {
      const numeric = VALUE_CHARS.includes(ch)
      const punctuation = PUNCT_CHARS.includes(ch)
      if (!numeric && !punctuation) continue
      for (const glyph of [].concat(variants || [])) {
        if (!glyph?.rows?.length || !glyph.width || !glyph.height) continue
        if (numeric && glyph.width > MAX_GLYPH_WIDTH) continue
        if (punctuation && (glyph.width > 4 || glyph.height > 4)) continue
        const bits = new Uint16Array(glyph.height)
        for (let y = 0; y < glyph.height; y++) {
          const row = glyph.rows[y] || ''
          let value = 0
          for (let x = 0; x < glyph.width; x++) {
            if (row[x] === '1') value |= 1 << (15 - x)
          }
          bits[y] = value
        }
        const template = { ch, w: glyph.width, h: glyph.height, bits }
        if (numeric) legacyCache.numeric.push(template)
        if (punctuation) legacyCache.punct.push(template)
      }
    }
  } catch (err) {
    globalThis.logger?.warn?.(`[latale-ocr] 读取面板兼容字形失败：${err?.message || err}`)
    legacyCache = { numeric: [], punct: [] }
  }
  return legacyCache
}

function templatesOf(banks) {
  if (templateCache.banks === banks) return templateCache.templates
  const templates = []
  const punct = []
  for (const bank of banks || []) {
    for (const [key, ch] of bank.exact || []) {
      const numeric = VALUE_CHARS.includes(ch)
      const punctuation = PUNCT_CHARS.includes(ch)
      if (!numeric && !punctuation) continue
      const sep = key.indexOf(':')
      if (sep < 0) continue
      const [w, h] = key.slice(0, sep).split('x').map(Number)
      if (!w || !h) continue
      if (numeric && w > MAX_GLYPH_WIDTH) continue
      if (punctuation && (w > 4 || h > 4)) continue
      const rows = Buffer.from(key.slice(sep + 1), 'base64')
      if (rows.length !== h * 2) continue
      const bits = new Uint16Array(h)
      for (let y = 0; y < h; y++) bits[y] = rows.readUInt16LE(y * 2)
      const template = { ch, w, h, bits }
      if (numeric) templates.push(template)
      else punct.push(template)
    }
  }
  const legacy = legacyTemplates()
  for (const template of legacy.numeric) templates.push(template)
  for (const template of legacy.punct) punct.push(template)
  // 标点只用于「整段小墨迹」的识别，不能参与数字拆分（否则 + 号会被拆成 dot）
  templates.punct = punct
  templateCache = { banks, templates }
  return templates
}

/* -------------------------------------------------------------------------- *
 * 字形匹配
 * -------------------------------------------------------------------------- */

function bitAt(template, x, y) {
  if (x < 0 || x >= template.w || y < 0 || y >= template.h) return 0
  return (template.bits[y] >> (15 - x)) & 1
}

/** 模板重合度（允许 ±1px 平移），再加一点尺寸惩罚，避免把半个字当成另一个字 */
function templateScore(template, w, h, pixels) {
  const width = Math.max(w, template.w)
  const height = Math.max(h, template.h)
  let best = 0
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      let both = 0
      let either = 0
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const a = x < w && y < h ? pixels[y * w + x] : 0
          const b = bitAt(template, x + dx, y + dy)
          both += a & b
          either += a | b
        }
      }
      if (either && both / either > best) best = both / either
    }
  }
  return best - Math.abs(template.w - w) * 0.02 - Math.abs(template.h - h) * 0.02
}

function classify(w, h, pixels, templates) {
  let best = null
  for (const template of templates) {
    const score = templateScore(template, w, h, pixels)
    if (!best || score > best.score) best = { ch: template.ch, score }
  }
  return best
}

/* -------------------------------------------------------------------------- *
 * 文本掩码 / 行切分
 *
 * 面板是彩色深底 + 亮色文字，直接按「深色算墨迹」会失败。这里先取高亮像素，
 * 再用连通域把白色背景、边框、分隔线等大块过滤掉，只留下文字笔画。
 * -------------------------------------------------------------------------- */

function textMask(image, x0, x1, y0, y1) {
  const left = Math.max(0, x0)
  const right = Math.min(image.width - 1, x1)
  const top = Math.max(0, y0)
  const bottom = Math.min(image.height - 1, y1)
  if (right < left || bottom < top) return null

  const w = right - left + 1
  const h = bottom - top + 1
  const { data, width } = image
  const bright = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = ((top + y) * width + left + x) * 4
      if (Math.max(data[p], data[p + 1], data[p + 2]) >= INK_MIN) bright[y * w + x] = 1
    }
  }

  const maxArea = 400
  const maxWidth = 24
  const maxHeight = 18
  const seen = new Uint8Array(w * h)
  const mask = new Uint8Array(w * h)
  const tiny = []
  const stack = []
  for (let start = 0; start < bright.length; start++) {
    if (!bright[start] || seen[start]) continue
    seen[start] = 1
    stack.push(start)
    const component = []
    let minX = w
    let maxX = 0
    let minY = h
    let maxY = 0
    while (stack.length) {
      const p = stack.pop()
      component.push(p)
      const x = p % w
      const y = (p / w) | 0
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      const neighbours = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]
      for (const q of neighbours) {
        if (q >= 0 && q < bright.length && bright[q] && !seen[q]) {
          seen[q] = 1
          stack.push(q)
        }
      }
    }
    const area = component.length
    const cw = maxX - minX + 1
    const ch = maxY - minY + 1
    if (area === 1) {
      // 小数点/逗号可能只有 1 个像素（8px 字号）。单独收起来，不参与数字拼字，
      // 避免把数字里被阈值切碎的单个像素当成字的一部分。
      tiny.push({ x: left + minX, y: top + minY })
    } else if (area <= maxArea && cw <= maxWidth && ch <= maxHeight) {
      for (const p of component) mask[p] = 1
    }
  }

  return { x0: left, y0: top, w, h, mask, tiny }
}

/** 掩码的横向投影 → 文本行（合并相邻 1~2px 的断带，防止武器攻击力的 `~` 把一行拆开） */
function rowBands(maskInfo, minInk = 2, mergeGap = 2) {
  if (!maskInfo) return []
  const { w, h, mask, y0 } = maskInfo
  const raw = []
  let start = -1
  for (let y = 0; y <= h; y++) {
    let ink = 0
    if (y < h) {
      for (let x = 0; x < w; x++) ink += mask[y * w + x]
    }
    const on = ink >= minInk
    if (on && start < 0) start = y
    else if (!on && start >= 0) {
      raw.push([start, y - 1])
      start = -1
    }
  }
  const merged = []
  for (const [a, b] of raw) {
    const last = merged[merged.length - 1]
    if (last && a - last[1] <= mergeGap) last[1] = b
    else merged.push([a, b])
  }
  return merged.map(([a, b]) => ({ y: y0 + a, y1: y0 + b, height: b - a + 1 }))
}

/* -------------------------------------------------------------------------- *
 * 行内取字
 * -------------------------------------------------------------------------- */

/** 在掩码里切出 xa..xb（相对掩码坐标）这一段的墨迹，并和数字模板比对 */
function matchPiece(maskInfo, band, xa, xb, templates) {
  const { w, mask, y0 } = maskInfo
  const gy0 = band.y - y0
  const gy1 = band.y1 - y0
  let top = gy1
  let bottom = gy0
  for (let y = gy0; y <= gy1; y++) {
    for (let x = xa; x <= xb; x++) {
      if (!mask[y * w + x]) continue
      if (y < top) top = y
      if (y > bottom) bottom = y
    }
  }
  if (bottom < top) return null

  const width = xb - xa + 1
  const height = bottom - top + 1
  const pixels = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels[y * width + x] = mask[(top + y) * w + xa + x] ? 1 : 0
  }
  const hit = classify(width, height, pixels, templates)
  if (!hit) return null
  return { ...hit, width, height }
}

/**
 * 一段连续墨迹（中间没有空白列）→ 一个或多个字
 *
 * 大多数数字各自就是一段；但不同字体缩放（或 `+` 与数字贴在一起）时，
 * 一段里可能有多个字。整段能认出来就直接用，否则用简单的动态规划拆分。
 */
function decodeRun(maskInfo, band, a, b, templates) {
  const n = b - a + 1
  if (n <= MAX_GLYPH_WIDTH) {
    const whole = matchPiece(maskInfo, band, a, b, templates)
    if (whole && whole.score >= WHOLE_GLYPH_MIN) return [{ ...whole, x: a, x1: b }]
  }

  const dp = new Array(n + 1).fill(-Infinity)
  const back = new Array(n + 1).fill(null)
  dp[0] = 0
  for (let x = 0; x < n; x++) {
    if (!Number.isFinite(dp[x])) continue
    for (let width = 1; width <= Math.min(MAX_GLYPH_WIDTH, n - x); width++) {
      const hit = matchPiece(maskInfo, band, a + x, a + x + width - 1, templates)
      if (!hit || hit.score < SEGMENT_MIN) continue
      const value = dp[x] + hit.score - SEGMENT_PENALTY
      if (value > dp[x + width]) {
        dp[x + width] = value
        back[x + width] = { from: x, hit }
      }
    }
  }
  if (!Number.isFinite(dp[n])) return null

  const glyphs = []
  let x = n
  while (x > 0) {
    const prev = back[x]
    if (!prev) return null
    glyphs.unshift({ ch: prev.hit.ch, score: prev.hit.score, x: a + prev.from, x1: a + x - 1 })
    x = prev.from
  }
  return glyphs
}

/** 一行里的所有墨迹段 → 带坐标的字形 */
function bandGlyphs(maskInfo, band, templates) {
  const { w, mask, x0, y0, tiny = [] } = maskInfo
  const gy0 = band.y - y0
  const gy1 = band.y1 - y0
  const cols = new Uint8Array(w)
  for (let y = gy0; y <= gy1; y++) {
    for (let x = 0; x < w; x++) if (mask[y * w + x]) cols[x] = 1
  }
  const runs = []
  let start = -1
  for (let x = 0; x <= w; x++) {
    const on = x < w && cols[x]
    if (on && start < 0) start = x
    else if (!on && start >= 0) {
      runs.push([start, x - 1])
      start = -1
    }
  }
  const glyphs = []
  const punctTemplates = templates.punct || []
  for (const [a, b] of runs) {
    let top = gy1
    let bottom = gy0
    for (let y = gy0; y <= gy1; y++) {
      for (let x = a; x <= b; x++) {
        if (!mask[y * w + x]) continue
        if (y < top) top = y
        if (y > bottom) bottom = y
      }
    }
    const runWidth = b - a + 1
    const runHeight = bottom - top + 1

    // 小数点和千分位逗号单独识别；它们不参与数字拆分，只在数字之间保留“.”/“,”
    if (punctTemplates.length && runWidth <= 4 && runHeight <= 4) {
      const punct = matchPiece(maskInfo, band, a, b, punctTemplates)
      if (punct && punct.score >= 0.8) {
        glyphs.push({ ch: punct.ch, score: punct.score, x: x0 + a, x1: x0 + b })
        continue
      }
      // 阈值处理后 2×2 的逗号很常见，形状和模板差一点；这种小墨迹直接当分隔符
      if (runWidth <= 3 && runHeight <= 3) {
        glyphs.push({ ch: '.', score: 0.5, x: x0 + a, x1: x0 + b })
        continue
      }
    }

    const decoded = decodeRun(maskInfo, band, a, b, templates)
    if (!decoded) continue
    for (const glyph of decoded) {
      glyphs.push({ ch: glyph.ch, score: glyph.score, x: x0 + glyph.x, x1: x0 + glyph.x1 })
    }
  }

  // 8px 字号的小数点/逗号可能只有 1 个像素：只取文本行最底部的孤立像素，
  // 且它不能落在某个数字笔画段内部，避免把数字碎片当成标点。
  for (const item of tiny) {
    // 真正的 1px 小数点在数字所在行的最底行；第二行以下的小点多是数字笔画碎片
    if (item.y !== band.y1) continue
    const tx = item.x - x0
    if (runs.some(([a, b]) => tx >= a && tx <= b)) continue
    glyphs.push({ ch: '.', score: 1, x: item.x, x1: item.x })
  }

  return glyphs.sort((a, b) => a.x - b.x)
}

/** 按横向间隙把字形拼成 token */
function glyphTokens(glyphs) {
  const tokens = []
  let current = null
  for (const glyph of glyphs) {
    if (!current || glyph.x - current.x1 - 1 > TOKEN_GAP) {
      current = { text: '', x0: glyph.x, x1: glyph.x1 }
      tokens.push(current)
    }
    current.text += glyph.ch
    current.x1 = Math.max(current.x1, glyph.x1)
  }
  // 行首/行尾误留下来的孤立标点（可能是图标碎片）不属于数字
  for (const token of tokens) token.text = token.text.replace(/^[.,]+|[.,]+$/g, '')
  return tokens
}

/**
 * 解析识别到的数字文本
 *
 * 面板里既有千分位（5,661,019），也有 49.8 这种小数。OCR 会把逗号/小数点
 * 识别成任意一种分隔符，所以这里用「最后一段是不是正好 3 位」来区分：
 * 3 位当作千分位，1~2 位当作小数。
 */
function parseNumberText(raw) {
  const text = String(raw ?? '').replace(/[%％\s]/g, '')
  if (!/[.,]/.test(text)) return Number(text)
  const lastSeparator = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','))
  const fraction = text.slice(lastSeparator + 1)
  if (fraction.length === 3) return Number(text.replace(/[.,]/g, ''))
  const whole = text.slice(0, lastSeparator).replace(/[.,]/g, '')
  return Number(`${whole}.${fraction}`)
}

/** token → 数字（`%` 单独成 token 时归到它前面的数字） */
function tokenNumbers(tokens) {
  const numbers = []
  for (const token of tokens) {
    const matches = token.text.matchAll(/\d[\d.,]*%?/g)
    for (const match of matches) {
      const raw = match[0]
      const percent = /%$/.test(raw)
      const value = parseNumberText(raw)
      if (Number.isFinite(value)) numbers.push({ value, percent, x: token.x0, raw })
    }
  }
  for (const token of tokens) {
    if (!/^%+$/.test(token.text)) continue
    const prev = [...numbers].reverse().find((item) => item.x < token.x0)
    if (prev && !prev.percent) {
      prev.percent = true
      prev.raw += '%'
    }
  }
  return numbers.sort((a, b) => a.x - b.x)
}

/** 读一个内容区里的所有文本行及每行的数字 */
function readNumericRows(image, x0, x1, y0, y1, templates) {
  const mask = textMask(image, x0, x1, y0, y1)
  if (!mask) return []
  const rows = []
  for (const band of rowBands(mask)) {
    const tokens = glyphTokens(bandGlyphs(mask, band, templates))
    const numbers = tokenNumbers(tokens)
    if (numbers.length) rows.push({ ...band, numbers })
  }
  return rows
}

/* -------------------------------------------------------------------------- *
 * 面板定位
 * -------------------------------------------------------------------------- */

/** 找白色内容区（角色面板的已展开内容），过滤标题/按钮等小块 */
function findContentBlocks(image) {
  const { width, height, data } = image
  const mask = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    if (data[p] >= WHITE_MIN && data[p + 1] >= WHITE_MIN && data[p + 2] >= WHITE_MIN - 5) mask[i] = 1
  }
  const seen = new Uint8Array(width * height)
  const stack = []
  const blocks = []
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue
    seen[start] = 1
    stack.push(start)
    let area = 0
    let minX = width
    let maxX = 0
    let minY = height
    let maxY = 0
    while (stack.length) {
      const p = stack.pop()
      area++
      const x = p % width
      const y = (p / width) | 0
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      const neighbours = [
        x > 0 ? p - 1 : -1,
        x < width - 1 ? p + 1 : -1,
        y > 0 ? p - width : -1,
        y < height - 1 ? p + width : -1,
      ]
      for (const q of neighbours) {
        if (q >= 0 && q < mask.length && mask[q] && !seen[q]) {
          seen[q] = 1
          stack.push(q)
        }
      }
    }
    const w = maxX - minX + 1
    const h = maxY - minY + 1
    // 角色面板内容区宽约 353px（左右两块一样）；装备/物品提示框通常更窄或更宽，
    // 用尺寸把交易行、物品提示框之类的白色区域先挡掉，减少误识别。
    if (area >= 1500 && w >= 300 && w <= 450 && h >= 250) {
      blocks.push({ area, x: minX, y: minY, width: w, height: h })
    }
  }
  return blocks.sort((a, b) => b.area - a.area)
}

/* -------------------------------------------------------------------------- *
 * 行数据 → 字段值
 * -------------------------------------------------------------------------- */

const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

function maxOfTwo(numbers) {
  if (numbers.length !== 2) return null
  return Math.max(numbers[0].value, numbers[1].value)
}

/** 把同一列里的两个数字拆成基础值/百分比：优先看 % 标记，丢失时按先后顺序 */
function pairOf(numbers) {
  if (numbers.length !== 2) return null
  const base = numbers.find((item) => !item.percent) || numbers[0]
  const amp = numbers.find((item) => item.percent) || numbers.find((item) => item !== base)
  if (!base || !amp) return null
  return { base: base.value, amp: amp.value }
}

/** 上面几行的「基础值 + %」：左列基础值，右列加成% */
function pairFromRow(numbers) {
  return pairOf(numbers)
}

/** 武器攻擊力：左列基础范围，右列百分比范围，都取平均（四个数字按 x 顺序） */
function weaponFromRow(numbers) {
  if (numbers.length !== 4) return null
  const left = numbers.slice(0, 2).map((item) => item.value)
  const right = numbers.slice(2, 4).map((item) => item.value)
  const baseRange = [Math.min(...left), Math.max(...left)]
  const ampRange = [Math.min(...right), Math.max(...right)]
  return {
    base: average(left),
    baseRange,
    amp: average(right),
    ampRange,
  }
}

/** 「物理 / 魔法」两组各取基础值较大的那组（四个数字按 x 顺序：物理基础/%、魔法基础/%） */
function biggerGroup(numbers) {
  if (numbers.length !== 4) return null
  const physical = pairOf(numbers.slice(0, 2))
  const magic = pairOf(numbers.slice(2, 4))
  if (!physical && !magic) return null
  if (!physical) return { ...magic, group: '魔法' }
  if (!magic) return { ...physical, group: '物理' }
  const pickPhysical =
    physical.base > magic.base || (physical.base === magic.base && physical.amp >= magic.amp)
  return pickPhysical ? { ...physical, group: '物理' } : { ...magic, group: '魔法' }
}

/* -------------------------------------------------------------------------- *
 * 两块窗口分别解析
 * -------------------------------------------------------------------------- */

/** 左侧「能力值詳細資訊」：战斗力、命中率、贯穿力 */
function parseLeftPanel(image, block, templates) {
  const stats = {}
  const x0 = block.x + Math.round(block.width * 0.34)
  const x1 = block.x + block.width - 2
  const y0 = 0
  const y1 = Math.min(image.height - 1, block.y + block.height - 1)
  const rows = readNumericRows(image, x0, x1, y0, y1, templates)

  const powerRow = rows.find((row) => row.y > block.y)
  if (powerRow && powerRow.numbers.length === 1) stats.power = powerRow.numbers[0].value

  const lower = rows.filter((row) => row.y > block.y + 180 && row.numbers.length === 2)
  if (lower[0]) stats.hitRate = Math.max(lower[0].numbers[0].value, lower[0].numbers[1].value)
  if (lower[1]) stats.penetration = Math.max(lower[1].numbers[0].value, lower[1].numbers[1].value)

  // 下方「一般 / BOSS」区的两行：怪物额外伤害、怪物支配力。
  // 排在它们前面的是一般/回避等 10 行（每行左右两个数字）。
  if (lower[11]) {
    stats.monsterDominance = {
      小怪支配力: lower[11].numbers[0].value,
      BOSS支配力: lower[11].numbers[1].value,
    }
  }
  return stats
}

/** 右侧「額外詳細資訊」：攻击、主属性、武器攻击、伤害类等 */
function parseRightPanel(image, block, templates) {
  const stats = {}
  const x0 = block.x + Math.round(block.width * 0.41)
  const x1 = block.x + block.width - 2
  const y0 = 0
  const y1 = Math.min(image.height - 1, block.y + block.height - 1)
  const rows = readNumericRows(image, x0, x1, y0, y1, templates)

  const anchorIndex = rows.findIndex((row) => row.y >= block.y)
  if (anchorIndex < 0) return stats

  const before = rows.slice(0, anchorIndex).filter((row) => rows[anchorIndex].y - row.y <= 80)
  if (before.length >= 2) {
    const direct = maxOfTwo(before[before.length - 2].numbers)
    const summon = maxOfTwo(before[before.length - 1].numbers)
    if (direct !== null) stats.directAttack = direct
    if (summon !== null) stats.summonAttack = summon
  }

  const after = rows.slice(anchorIndex)
  const upperKeys = [
    'strength',
    'magic',
    'vitality',
    'luck',
    'hp',
    'weaponAttack',
    'attributePower',
    'normalMonsterDamage',
    'bossMonsterDamage',
  ]
  upperKeys.forEach((key, index) => {
    const row = after[index]
    if (!row) return
    const value = key === 'weaponAttack' ? weaponFromRow(row.numbers) : pairFromRow(row.numbers)
    if (value) stats[key] = value
  })

  const lowerKeys = ['critDamage', 'minDamage', 'maxDamage', 'fixedDamage']
  const lowerRows = after.slice(upperKeys.length).filter((row) => row.numbers.length === 4)
  lowerKeys.forEach((key, index) => {
    const row = lowerRows[index]
    if (!row) return
    const value = biggerGroup(row.numbers)
    if (value) stats[key] = value
  })

  return stats
}

function countFields(stats) {
  return FIELD_KEYS.filter((key) => stats[key] !== undefined).length
}

/**
 * 解析一张已经解码的图片
 * @param {{width:number,height:number,data:Uint8ClampedArray}} image
 * @param {object} cfg
 */
export function parsePanelImage(image, cfg = Config.get()) {
  const empty = () => ({
    ok: false,
    stats: {},
    missing: FIELD_KEYS.map((key) => PANEL_FIELDS[key]),
    count: 0,
    panels: { left: false, right: false },
  })

  const banks = getBanks(cfg)
  if (!banks || !banks.length) return { ...empty(), error: '字形库不可用，检查 config.yaml 的 glyph.dir' }
  const templates = templatesOf(banks)
  if (!templates.length) return { ...empty(), error: '字形库里没有可用的数字模板' }

  const blocks = findContentBlocks(image).slice(0, 2)
  if (!blocks.length) return { ...empty(), error: '没有找到角色面板内容区' }

  // 最多两块候选内容区。每块都可以尝试当作左/右面板，取识别字段最多的组合，
  // 这样只截了右侧「額外詳細資訊」或面板位置变化时也能认对。
  const parsed = blocks.map((block) => ({
    left: parseLeftPanel(image, block, templates),
    right: parseRightPanel(image, block, templates),
  }))
  const assignments = []
  if (blocks.length === 1) {
    assignments.push({ left: parsed[0].left, right: {} })
    assignments.push({ left: {}, right: parsed[0].right })
  } else {
    assignments.push({ left: parsed[0].left, right: parsed[1].right })
    assignments.push({ left: parsed[1].left, right: parsed[0].right })
  }

  let best = null
  for (const assignment of assignments) {
    const stats = { ...assignment.left, ...assignment.right }
    const score = countFields(stats)
    if (!best || score > best.score) {
      best = {
        score,
        stats,
        panels: { left: countFields(assignment.left) > 0, right: countFields(assignment.right) > 0 },
      }
    }
  }
  if (!best || best.score === 0) {
    return { ...empty(), panels: best?.panels || { left: false, right: false }, error: '没有识别到面板数值' }
  }

  // 只有左半边时允许只认到这 3 项；完整面板/右侧面板至少要有一组像样的字段，
  // 避免把别的白色窗口里碰巧读到的几个数字当成角色面板。
  const leftOnly =
    best.panels.left &&
    !best.panels.right &&
    best.stats.power !== undefined &&
    best.stats.hitRate !== undefined &&
    best.stats.penetration !== undefined
  if (best.score < 5 && !leftOnly) {
    return { ...empty(), panels: best.panels, error: '没有识别到足够的角色面板字段' }
  }

  return {
    ok: true,
    stats: best.stats,
    missing: FIELD_KEYS.filter((key) => best.stats[key] === undefined).map((key) => PANEL_FIELDS[key]),
    count: best.score,
    panels: best.panels,
  }
}

/**
 * 识别角色面板截图
 * @param {Buffer} buffer 图片二进制
 * @param {object} cfg 插件配置
 */
export async function recognizePanel(buffer, cfg = Config.get()) {
  if (cfg.glyph?.enable === false) throw new Error('识别角色面板需要开启字形库（config.yaml 的 glyph.enable）')
  const image = await decodeAny(buffer)
  if (!image) throw new Error('图片解码失败（面板截图需要 PNG；JPEG/WebP 需要安装 jimp）')
  return parsePanelImage(image, cfg)
}

/* -------------------------------------------------------------------------- *
 * 面板记录表读写（config/panel.yaml）
 * -------------------------------------------------------------------------- */

/** 写进记录表/stats 的最终值：只保留基础值与加成，不带范围/物理魔法分组等中间信息 */
function statsValue(key, value) {
  if (key === 'monsterDominance' && value && typeof value === 'object') {
    return { 小怪支配力: value.小怪支配力, BOSS支配力: value.BOSS支配力 }
  }
  if (value && typeof value === 'object') return { base: value.base, amp: value.amp }
  return value
}

const DEFAULT_RECORD_HEADER = [
  '# 角色面板完整记录表',
  '#',
  '# 由 #记录面板 自动识别并写入，每次覆盖为最新结果。',
  '# 字段顺序和 面板.yaml 一致，数值为按规则提取后的最终值：',
  '#   - 直接攻击 / 召唤攻击 / 命中率 / 贯穿力：两列中较大的值；',
  '#   - 其余成对字段：base 为基础值，amp 为加成百分比；',
  '#   - 武器攻击力：两段范围分别取平均；',
  '#   - 暴击伤害 / 最小 / 最大 / 增加固定伤害：解析时取较大的物理/魔法组；',
  '#   - 怪物支配力：小怪支配力 / BOSS支配力 两个数。',
  '# 未识别到的字段保留原值。',
  '',
].join('\n')

const DEFAULT_PANEL_HEADER = [
  '# 角色面板记录表（config/panel.yaml）',
  '#',
  '# 由 #记录面板 自动识别并写入；#战力计算 读取 power 与 attributes。',
  '#   power:      角色当前战斗力',
  '#   attributes: 各属性的 base（基础值）/ amp（加成%），供战力换算',
  '#   stats:      面板识别结果（与完整记录表同步）',
  '#   weights:    伤害类词条权重：1% 该词条 = weight% 爆伤，不填按 0',
  '#',
  '# 记录面板只覆盖本次识别到的字段；未识别的项保留原值，weights 不会改动。',
  '',
].join('\n')

/**
 * 写入完整记录表（data/panel-record.yaml）
 *
 * 本次识别到的字段按 面板.yaml 的顺序覆盖；没识别到的字段沿用旧记录。
 * 返回合并后的完整记录对象，后面的 config/panel.yaml 就用它来生成。
 */
function updateRecordTable(stats, file) {
  let previous = {}
  if (fs.existsSync(file)) {
    try {
      const parsed = YAML.parse(fs.readFileSync(file, 'utf-8'))
      if (parsed && typeof parsed === 'object') previous = parsed
    } catch (err) {
      globalThis.logger?.warn?.(`[latale-ocr] 读取面板完整记录表失败，将重建：${err?.message || err}`)
    }
  }

  const next = {}
  for (const key of FIELD_KEYS) {
    const label = PANEL_FIELDS[key]
    if (stats[key] !== undefined) next[label] = statsValue(key, stats[key])
    else if (previous[label] !== undefined) next[label] = previous[label]
  }
  for (const [label, value] of Object.entries(previous)) {
    if (!(label in next)) next[label] = value
  }

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${DEFAULT_RECORD_HEADER}${YAML.stringify(next)}`, 'utf-8')
  return next
}

/**
 * 更新 attributes 里的一个属性
 *
 * target 可以是一个名字或多个候选名（兼容带 % / 不带 % 的 power.yaml）。
 * 已有键如果本身或按 aliases 归一后命中候选名，就更新那个旧键；都没有时优先
 * 选用 power.yaml 的 attributes 里已经存在的候选名，避免制造重复属性。
 * 别名也指不到任何现有属性的旧重复键会被清掉。value 里只给 base 或 amp 时只更新该项。
 */
function applyAttribute(nextAttributes, target, powerConfig, value) {
  const base = Number.isFinite(value?.base) ? value.base : null
  const amp = Number.isFinite(value?.amp) ? value.amp : null
  if (base === null && amp === null) return

  const targets = (Array.isArray(target) ? target : [target]).filter(Boolean)
  if (!targets.length) return
  const targetSet = new Set(targets)
  const canonicalTargets = new Set(targets.map((name) => canonicalName(name, false, powerConfig)))

  const existingKeys = Object.keys(nextAttributes).filter((key) => {
    const entry = nextAttributes[key]
    if (!entry || typeof entry !== 'object') return false
    if (targetSet.has(key)) return true
    return canonicalTargets.has(canonicalName(key, false, powerConfig))
  })
  const attributes = powerConfig?.attributes || {}
  const hasAttribute = (name) => Object.prototype.hasOwnProperty.call(attributes, name)

  // 兼容 power.yaml 改过属性键名的情况：既不在 attributes 里、别名也指不到
  // 任何现有属性的旧键会被清理掉。
  const usableKeys = existingKeys.filter(
    (key) => hasAttribute(key) || hasAttribute(canonicalName(key, false, powerConfig)),
  )
  for (const key of existingKeys) {
    if (!usableKeys.includes(key)) delete nextAttributes[key]
  }

  let keys = usableKeys
  if (!keys.length) {
    const chosen = targets.find((name) => hasAttribute(name)) || targets[0]
    keys = [chosen]
  }

  for (const key of keys) {
    const entry = nextAttributes[key] && typeof nextAttributes[key] === 'object' ? { ...nextAttributes[key] } : {}
    if (base !== null) entry.base = base
    if (amp !== null) entry.amp = amp
    nextAttributes[key] = entry
  }
}

/** 表攻取「武器攻击力 / 属性力」中基础值较大的那个；基础值相同再比百分比 */
function pickAttackStat(stats) {
  const weapon = stats.weaponAttack
  const attribute = stats.attributePower
  if (!weapon) return attribute && typeof attribute === 'object' ? attribute : null
  if (!attribute) return typeof weapon === 'object' ? weapon : null

  const wBase = Number.isFinite(weapon.base) ? weapon.base : -Infinity
  const aBase = Number.isFinite(attribute.base) ? attribute.base : -Infinity
  if (wBase !== aBase) return wBase > aBase ? weapon : attribute
  const wAmp = Number.isFinite(weapon.amp) ? weapon.amp : -Infinity
  const aAmp = Number.isFinite(attribute.amp) ? attribute.amp : -Infinity
  return wAmp >= aAmp ? weapon : attribute
}

/**
 * 先写完整记录表，再由记录表生成 config/panel.yaml
 *
 * 1. data/panel-record.yaml：提取后的 19 项全部写入（本次没识别到的保留旧值）；
 * 2. config/panel.yaml：从合并后的记录表还原 power / stats / attributes 写入。
 *
 * 表攻取武器攻击力/属性力中数值较大的一项；怪物支配力的两个数字分别写入
 * 小怪支配力 / BOSS支配力（兼容带 % 的旧键）的 base。weights 等其它字段保持不变。
 *
 * @param {{stats:object}} result parsePanelImage()/recognizePanel() 的结果
 * @param {string} file 面板记录表路径
 * @param {string} recordFile 完整记录表路径
 */
export function writePanelRecord(result, file = Config.panelFile(), recordFile = Config.panelRecordFile()) {
  const recognized = result?.stats || {}
  if (!Object.keys(recognized).length) throw new Error('没有可写入的面板数据')

  // 第一步：完整记录表
  const record = updateRecordTable(recognized, recordFile)

  // 第二步：以记录表为准生成/更新 config/panel.yaml
  const stats = {}
  for (const key of FIELD_KEYS) {
    const value = record[PANEL_FIELDS[key]]
    if (value !== undefined && value !== null) stats[key] = value
  }

  if (!fs.existsSync(file)) ensurePanel(file)
  const text = fs.readFileSync(file, 'utf-8')
  const parsed = YAML.parse(text) || {}
  const next = {}

  if (Number.isFinite(stats.power)) next.power = stats.power
  else if (parsed.power !== undefined) next.power = parsed.power

  const previousStats = parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : {}
  const nextStats = { ...previousStats }
  for (const key of FIELD_KEYS) {
    if (stats[key] === undefined) continue
    nextStats[PANEL_FIELDS[key]] = statsValue(key, stats[key])
  }
  next.stats = nextStats

  const nextAttributes =
    parsed.attributes && typeof parsed.attributes === 'object' ? { ...parsed.attributes } : {}
  const powerConfig = loadPowerConfig()
  for (const [target, source] of ATTRIBUTE_LINKS) {
    const value = stats[source]
    if (!value || typeof value !== 'object') continue
    applyAttribute(nextAttributes, target, powerConfig, value)
  }

  // 表攻：取武器攻击力 / 属性力中数值较大的那个
  applyAttribute(nextAttributes, ['表攻'], powerConfig, pickAttackStat(stats))

  // 怪物支配力：两个数字分别是小怪支配力 / BOSS支配力
  const dominance = stats.monsterDominance
  if (dominance && typeof dominance === 'object') {
    applyAttribute(nextAttributes, ['小怪支配力', '小怪支配力%'], powerConfig, {
      base: dominance.小怪支配力,
    })
    applyAttribute(nextAttributes, ['BOSS支配力', 'BOSS支配力%'], powerConfig, {
      base: dominance.BOSS支配力,
    })
  }
  next.attributes = nextAttributes
  if (parsed.weights !== undefined) next.weights = parsed.weights
  for (const [key, value] of Object.entries(parsed)) {
    if (!(key in next)) next[key] = value
  }

  fs.writeFileSync(file, `${DEFAULT_PANEL_HEADER}${YAML.stringify(next)}`, 'utf-8')
  return { file, recordFile, power: Number.isFinite(stats.power) ? stats.power : null }
}

/* -------------------------------------------------------------------------- *
 * 输出
 * -------------------------------------------------------------------------- */

function formatNumber(value) {
  if (!Number.isFinite(value)) return '—'
  const rounded = Math.round(value * 100) / 100
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

function formatField(key, value) {
  if (value === null || value === undefined) return ''
  switch (key) {
    case 'power':
    case 'directAttack':
    case 'summonAttack':
    case 'hitRate':
    case 'penetration':
      return formatNumber(value)
    case 'weaponAttack':
      return `${formatNumber(value.base)}（${formatNumber(value.baseRange?.[0])} ~ ${formatNumber(
        value.baseRange?.[1],
      )}） / ${formatNumber(value.amp)}%（${formatNumber(value.ampRange?.[0])} ~ ${formatNumber(
        value.ampRange?.[1],
      )}）`
    case 'monsterDominance':
      return `小怪 ${formatNumber(value.小怪支配力)} / BOSS ${formatNumber(value.BOSS支配力)}`
    default:
      return `+${formatNumber(value.base)}（${formatNumber(value.amp)}%）`
  }
}

/** 记录面板的文字回执 */
export function formatPanelReport(result, saved = null) {
  const stats = result?.stats || {}
  const lines = [`识别到角色面板：${result?.count ?? countFields(stats)} / ${FIELD_KEYS.length} 项`, '']
  for (const key of FIELD_KEYS) {
    if (stats[key] === undefined) continue
    lines.push(`${PANEL_FIELDS[key]}：${formatField(key, stats[key])}`)
  }
  if (result?.missing?.length) lines.push('', `未识别：${result.missing.join('、')}（保留原记录）`)
  if (saved?.recordFile || saved?.file) {
    lines.push('')
    if (saved.recordFile) lines.push(`完整记录表：${saved.recordFile}`)
    if (saved.file) {
      lines.push(`面板记录表：${saved.file}`)
      lines.push('已按完整记录表更新 power / attributes，#战力计算 会直接读取新面板。')
    }
  }
  return lines.join('\n')
}
