import fs from 'node:fs'

/**
 * 字形位图库：把游戏 UI 的点阵字（細明體 MingLiU 12px）逐像素查表成文字
 *
 * 库文件由 tools/build-glyphbank.ps1 在 Windows 上一次性生成，运行时只读不写。
 * 格式：
 *   magic "GBK1" | version u8 | px u8 | count u32 | (code u32, w u8, h u8, rows[h] u16)*
 * 每行用 16 位整数按「左对齐」打包 ink 像素（bit15 是第 0 列）。
 *
 * 同一套字有两份：常规体（正文）与粗体（装备名等标题），解码时按行择优。
 */

const MAGIC = 'GBK1'

/** 解析字形库 */
export function parseBank(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) throw new Error('字形库文件为空')
  if (buffer.toString('ascii', 0, 4) !== MAGIC) throw new Error('不是 my-plugin-latale-ocr 字形库文件')

  const version = buffer[4]
  const px = buffer[5]
  const count = buffer.readUInt32LE(6)
  const exact = new Map()
  const bySize = new Map()
  let maxWidth = 0

  let pos = 10
  for (let i = 0; i < count; i++) {
    if (pos + 6 > buffer.length) break
    const code = buffer.readUInt32LE(pos)
    pos += 4
    const w = buffer[pos++]
    const h = buffer[pos++]
    const rows = buffer.subarray(pos, pos + h * 2)
    pos += h * 2
    if (!w || !h || rows.length !== h * 2) continue

    const ch = String.fromCodePoint(code)
    if (w > maxWidth) maxWidth = w
    const key = `${w}x${h}:${rows.toString('base64')}`
    if (!exact.has(key)) exact.set(key, ch)

    const sizeKey = `${w}x${h}`
    let list = bySize.get(sizeKey)
    if (!list) {
      list = []
      bySize.set(sizeKey, list)
    }
    list.push({ ch, rows })
  }

  return { version, px, count, exact, bySize, maxWidth }
}

const cache = new Map()

/** 读入（并缓存）字形库；文件不存在时返回 null */
export function loadBank(file) {
  try {
    if (!file || !fs.existsSync(file)) return null
    const stat = fs.statSync(file)
    const cached = cache.get(file)
    if (cached && cached.mtime === stat.mtimeMs) return cached.bank
    const bank = parseBank(fs.readFileSync(file))
    cache.set(file, { mtime: stat.mtimeMs, bank })
    return bank
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 字形库加载失败：${err?.message || err}`)
    return null
  }
}

/**
 * 读入变体表（JSON）：游戏某些面板会把个别字渲染成和标准位图不同的样子
 * （实测：某些面板的 `.` 是 5×1 的短横、`5` 比标准位图窄一列）。
 * 格式：[{ "ch": "5", "w": 4, "h": 9, "bits": "<base64，每行 2 字节>" }]
 */
export function loadVariants(file) {
  const map = new Map()
  try {
    if (!file || !fs.existsSync(file)) return map
    const list = JSON.parse(fs.readFileSync(file, 'utf-8'))
    for (const item of Array.isArray(list) ? list : []) {
      if (!item?.ch || !item.w || !item.h || !item.bits) continue
      const rows = Buffer.from(item.bits, 'base64')
      if (rows.length !== item.h * 2) continue
      map.set(`${item.w}x${item.h}:${item.bits}`, item.ch)
    }
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 变体表加载失败：${err?.message || err}`)
  }
  return map
}

/** 把变体合并进字形库（精确匹配层） */
export function applyVariants(bank, variants) {
  if (!bank || !variants?.size) return bank
  for (const [key, ch] of variants) bank.exact.set(key, ch)
  return bank
}

/* ------------------------------------------------------------------ *
 * 解码
 * ------------------------------------------------------------------ */

/** 距离白色多远算「墨水」：对彩色文字比亮度阈值更稳；透明像素按白底算 */
function buildMask(image, threshold) {
  const { width, height, data } = image
  const mask = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (data[p + 3] < 128) continue
    const min = Math.min(data[p], data[p + 1], data[p + 2])
    mask[i] = 255 - min > threshold ? 1 : 0
  }
  return mask
}

function hamming(a, b) {
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    let v = a[i] ^ b[i]
    while (v) {
      diff += v & 1
      v >>= 1
    }
  }
  return diff
}

function matchGlyph(bank, rows, w, h) {
  const key = `${w}x${h}:${Buffer.from(rows).toString('base64')}`
  const hit = bank.exact.get(key)
  if (hit) return { ch: hit, exact: true, distance: 0 }

  // 边缘像素被压缩噪声改动时，退一步在「同尺寸」候选里找最近邻
  const candidates = bank.bySize.get(`${w}x${h}`)
  if (!candidates) return null
  let best = null
  for (const item of candidates) {
    const distance = hamming(rows, item.rows)
    if (!best || distance < best.distance) best = { ch: item.ch, distance }
    if (distance === 1) break
  }
  if (best && best.distance <= Math.max(2, Math.round(w * h * 0.06))) {
    return { ch: best.ch, exact: false, distance: best.distance }
  }
  return null
}

/** 在给定列/行窗口里裁出 ink bbox 的位图 */
function extractGlyph(mask, width, x0, y0, x1, y1) {
  let bx0 = x1
  let bx1 = x0
  let by0 = y1
  let by1 = y0
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (!mask[y * width + x]) continue
      if (x < bx0) bx0 = x
      if (x > bx1) bx1 = x
      if (y < by0) by0 = y
      if (y > by1) by1 = y
    }
  }
  const w = bx1 - bx0 + 1
  const h = by1 - by0 + 1
  if (w <= 0 || h <= 0 || w > 16 || h > 16) return null

  const rows = new Uint8Array(h * 2)
  for (let y = 0; y < h; y++) {
    let bits = 0
    for (let x = 0; x < w; x++) if (mask[(by0 + y) * width + (bx0 + x)]) bits |= 1 << (15 - x)
    rows[y * 2] = bits & 0xff
    rows[y * 2 + 1] = (bits >> 8) & 0xff
  }
  return { w, h, rows, x0: bx0, y0: by0 }
}

/**
 * 解一行
 *
 * 不能只按「空白列」切字：点阵字里很多字形内部本来就有整列空白（性、物、化），
 * 按列切会把一个字劈成两半。这里从当前位置试各种宽度，取先命中的最宽匹配，
 * 宽度必须首尾都有墨，既切得出完整的字，也不会把相邻两字粘成一个。
 */
function decodeBand(mask, width, y0, y1, bank, spaceGap) {
  const colInk = new Uint32Array(width)
  for (let y = y0; y <= y1; y++) {
    for (let x = 0; x < width; x++) if (mask[y * width + x]) colInk[x]++
  }

  const maxWidth = Math.min(16, bank.maxWidth || 16)
  const glyphs = []
  let matched = 0
  let gap = 0

  /** 全角标点本身很宽但墨迹窄，两侧的空白不是词间空格 */
  const isWidePunct = (ch) => !!ch && /[\u3000-\u303f\uff00-\uffef]/.test(ch)
  const lastChar = () => {
    for (let i = glyphs.length - 1; i >= 0; i--) if (!glyphs[i].space) return glyphs[i].ch
    return null
  }

  for (let x = 0; x < width; ) {
    if (!colInk[x]) {
      gap++
      x++
      continue
    }

    let hit = null
    for (let w = Math.min(maxWidth, width - x); w >= 1; w--) {
      if (!colInk[x + w - 1]) continue
      const glyph = extractGlyph(mask, width, x, y0, x + w - 1, y1)
      if (!glyph || glyph.w !== w) continue
      const found = matchGlyph(bank, glyph.rows, glyph.w, glyph.h)
      if (found) {
        hit = { ...glyph, ...found, x }
        break
      }
    }

    if (hit) {
      // 组与组之间的宽间隙才是空格，汉字之间的 1px 间隙不算；行首缩进也不算
      const needSpace =
        glyphs.some((g) => !g.space) &&
        gap >= spaceGap &&
        !isWidePunct(hit.ch) &&
        !isWidePunct(lastChar())
      if (needSpace) {
        glyphs.push({ ch: ' ', x: x - gap, y: y0, w: 0, h: 0, space: true })
      }
      glyphs.push({ ch: hit.ch, exact: hit.exact, x, y: hit.y0, w: hit.w, h: hit.h, rows: hit.rows })
      gap = 0
      matched++
      x += hit.w
      continue
    }

    // 匹配不上：吃掉这一列连续墨迹，记一个未知字，继续往后
    const runStart = x
    let end = x
    while (end < width && colInk[end]) end++
    const unknown = extractGlyph(mask, width, runStart, y0, end - 1, y1)
    glyphs.push({
      ch: null,
      exact: false,
      x: unknown?.x0 ?? runStart,
      y: unknown?.y0 ?? y0,
      w: unknown?.w ?? end - runStart,
      h: unknown?.h ?? y1 - y0 + 1,
      rows: unknown?.rows || null,
    })
    gap = 0
    x = end
  }

  const total = glyphs.filter((g) => !g.space).length
  return {
    text: glyphs.map((g) => g.ch ?? '□').join('').trim(),
    y0,
    y1,
    height: y1 - y0 + 1,
    matched,
    total,
    ratio: total ? matched / total : 0,
    glyphs,
  }
}

/**
 * 把一张图解码成文本行
 * @param {{width:number,height:number,data:Uint8Array}} image RGBA
 * @param {object|object[]} banks 字形库（可传多个字重，按行择优）
 * @param {{inkThreshold?:number, spaceGap?:number, minLineGlyphs?:number}} options
 */
export function decodeImage(image, banks, options = {}) {
  const inkThreshold = options.inkThreshold ?? 40
  const spaceGap = options.spaceGap ?? 4
  const minLineGlyphs = options.minLineGlyphs ?? 1
  const bankList = (Array.isArray(banks) ? banks : [banks]).filter(Boolean)
  if (!bankList.length) return { lines: [], matched: 0, total: 0 }

  const { width, height } = image
  const mask = buildMask(image, inkThreshold)

  // 去掉贯穿整图的竖线（面板边框、滚动条）：否则行投影永远不为 0，
  // 整张图会被当成一行，切字全乱。单个字形的一列墨迹最多十几像素，不会误伤。
  if (height > 24) {
    const colCount = new Uint32Array(width)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (mask[y * width + x]) colCount[x]++
    }
    for (let x = 0; x < width; x++) {
      if (colCount[x] <= height * 0.6) continue
      for (let y = 0; y < height; y++) mask[y * width + x] = 0
    }
  }

  // 行分割：横向投影
  const rowInk = new Uint32Array(height)
  for (let y = 0; y < height; y++) {
    let count = 0
    for (let x = 0; x < width; x++) count += mask[y * width + x]
    rowInk[y] = count
  }

  const bands = []
  let start = -1
  for (let y = 0; y < height; y++) {
    if (rowInk[y] > 0 && start < 0) start = y
    else if (rowInk[y] === 0 && start >= 0) {
      bands.push([start, y - 1])
      start = -1
    }
  }
  if (start >= 0) bands.push([start, height - 1])

  // 异常高的「行」多半是残存的横线把几行粘在一起，按弱墨迹行再切一次
  const splitBands = []
  for (const [y0, y1] of bands) {
    if (y1 - y0 < 24) {
      splitBands.push([y0, y1])
      continue
    }
    const weak = Math.max(1, Math.round(width * 0.02))
    let partStart = -1
    for (let y = y0; y <= y1; y++) {
      const weakRow = rowInk[y] <= weak
      if (!weakRow && partStart < 0) partStart = y
      else if (weakRow && partStart >= 0) {
        splitBands.push([partStart, y - 1])
        partStart = -1
      }
    }
    if (partStart >= 0) splitBands.push([partStart, y1])
  }

  const lines = []
  let matchedTotal = 0
  let glyphTotal = 0

  for (const [y0, y1] of splitBands) {
    let best = null
    for (const bank of bankList) {
      const line = decodeBand(mask, width, y0, y1, bank, spaceGap)
      if (!best || line.ratio > best.ratio + 1e-9) best = line
      if (best.ratio >= 0.999) break // 已经全中，不必再试别的字重
    }
    if (!best || best.total < minLineGlyphs) continue
    matchedTotal += best.matched
    glyphTotal += best.total
    lines.push(best)
  }

  return { lines, matched: matchedTotal, total: glyphTotal }
}
