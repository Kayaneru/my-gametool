import fs from 'node:fs'
import path from 'node:path'
import Config from './Config.js'
import { cleanupLine } from './TextCleaner.js'
import { pluginRoot } from '../model/path.js'

/**
 * 装备词条解析
 *
 * 词条行的固定形态是：
 *   Lv.2 物理/魔法爆擊傷害 +88% [87%]
 *   Lv.2 力量/魔力 +13801 [69%]
 * 但小字号截图里「+8%」常被识别成「+800」、把 `[` 认丢。
 * 因此这里做三件事：
 *   1. 宽容地把一行拆成「等级 / 名称 / 数值 / 括号百分比」，拆不出来就不算词条；
 *   2. 名称用词典做模糊吸附（编辑距离），把繁体异体和 OCR 错字拉回正确写法；
 *   3. 数值如果来自两个语言通道，按「谁的格式更完整」择优，而不是简单取一个。
 */

/* ------------------------------------------------------------------ *
 * 词典
 * ------------------------------------------------------------------ */

const dictionaryCache = { file: '', mtime: 0, list: [] }

/** 读取词条词典（一行一个，# 开头为注释），文件变化时自动重载 */
export function loadDictionary(file) {
  if (!file || !fs.existsSync(file)) return []
  const mtime = fs.statSync(file).mtimeMs
  if (dictionaryCache.file === file && dictionaryCache.mtime === mtime) return dictionaryCache.list

  const list = fs
    .readFileSync(file, 'utf-8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  dictionaryCache.file = file
  dictionaryCache.mtime = mtime
  dictionaryCache.list = list
  return list
}

/** 归一化：去空白与标点、转小写，只用于比对 */
export function normalizeName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[\\/:：、，,。.·\-–—_()（）\[\]【】<>《》"'“”‘’]/g, '')
}

/**
 * 编辑距离（带提前退出）
 */
export function levenshtein(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  let curr = new Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    let rowMin = curr[0]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      if (curr[j] < rowMin) rowMin = curr[j]
    }
    if (rowMin > 2) return rowMin
    ;[prev, curr] = [curr, prev]
  }
  return prev[b.length]
}

/**
 * 名称吸附：返回最接近的词典词条
 * @returns {{name:string, distance:number, snapped:boolean}}
 */
export function snapName(name, dictionary = [], maxDistance = 2) {
  const source = normalizeName(name)
  if (!source) return { name, distance: Infinity, snapped: false }

  let best = null
  for (const entry of dictionary) {
    const target = normalizeName(entry)
    if (!target) continue

    // 包含关系直接通过：OCR 常常吃掉或粘连一个偏旁
    if (source === target) return { name: entry, distance: 0, snapped: true }
    if (source.includes(target) || target.includes(source)) {
      const distance = Math.abs(source.length - target.length)
      if (!best || distance < best.distance) best = { name: entry, distance, snapped: true }
      continue
    }

    const limit = Math.min(maxDistance, Math.max(1, Math.floor(source.length / 4)))
    const distance = levenshtein(source, target)
    if (distance <= limit && (!best || distance < best.distance)) {
      best = { name: entry, distance, snapped: true }
    }
  }

  return best || { name, distance: Infinity, snapped: false }
}

/* ------------------------------------------------------------------ *
 * 解析
 * ------------------------------------------------------------------ */

const LV_RE = /^(Lv\.[\d]{1,2})\s*(.+)$/
const VALUE_RE = /[+\-＋－]\s*[0-9OoQDIli|SsBgqZzT,.]+\s*[%％]?/g
const BRACKET_OPEN = '[(（【'
const BRACKET_CLOSE = '])）】'

/** 数字段里的常见误识别，只在数值区做映射，正文不动 */
const DIGIT_FIX = {
  O: '0', o: '0', Q: '0', D: '0',
  I: '1', l: '1', i: '1', '|': '1',
  S: '5', s: '5',
  B: '8',
  g: '9', q: '9',
  Z: '2', z: '2',
  T: '7',
}

/** 把带噪声的数值段归一成「+123」/「+8%」这种形式 */
export function normalizeNumber(raw) {
  let text = String(raw ?? '')
    .replace(/[＋]/g, '+')
    .replace(/[－—–]/g, '-')
    .replace(/[％]/g, '%')
    .replace(/[，,]/g, '')
  text = text
    .split('')
    .map((ch) => DIGIT_FIX[ch] ?? ch)
    .join('')
    .replace(/[^0-9+\-.%]/g, '')

  const sign = text.includes('-') ? '-' : '+'
  const percent = text.includes('%') ? '%' : ''
  const digits = text.replace(/[^0-9.]/g, '')
  if (!digits) return null
  return `${sign}${digits}${percent}`
}

function parseTail(text, percentLimit = 100) {
  const trimmed = text.trim()
  const openIndex = Math.max(...[...BRACKET_OPEN].map((ch) => trimmed.lastIndexOf(ch)))
  if (openIndex < 0) return { head: trimmed, bracket: null }

  const tail = trimmed.slice(openIndex + 1)
  const closeIndex = [...tail].findIndex((ch) => BRACKET_CLOSE.includes(ch))
  const closed = closeIndex >= 0
  const content = (closed ? tail.slice(0, closeIndex) : tail).trim()

  // 括号里应当只有数字（可带 %），夹杂字母多半是 OCR 把 % 认成了别的字符
  const match = content.match(/(\d{1,3})\s*(%?)/)
  let digits = match ? Number(match[1]) : null
  // 3 位数且超过上限：几乎都是把行尾的 % 读成了数字（85% → 857）
  if (digits !== null && percentLimit > 0 && digits > percentLimit && digits <= 999) {
    digits = Math.floor(digits / 10)
  }

  return {
    head: trimmed.slice(0, openIndex).trim(),
    bracket: {
      content,
      value: digits,
      hasPercent: /%/.test(content),
      closed,
      clean: digits !== null && /^\d{1,3}\s*%?$/.test(content),
    },
  }
}

/** 从「名称 + 数值」里拆出两段，数值段允许含 OCR 噪声 */
function splitValue(body) {
  VALUE_RE.lastIndex = 0
  let match
  let last = null
  while ((match = VALUE_RE.exec(body))) last = match
  if (!last) return { name: body.trim(), valueRaw: null, value: null }
  return {
    name: body.slice(0, last.index).trim(),
    valueRaw: last[0].trim(),
    value: normalizeNumber(last[0]),
  }
}

function scoreOf(parsed) {
  let score = 0
  if (parsed.value) {
    score += 2
    // 数值自带 % 时，和后面的括号百分比结构一致，可信度更高
    if (parsed.value.endsWith('%')) score += 3
  }
  if (parsed.bracket) {
    if (parsed.bracket.closed) score += 2
    if (parsed.bracket.hasPercent) score += 2
    if (parsed.bracket.clean) score += 1
  }
  return score
}

/**
 * 解析一行词条
 * @returns {null | {level:number, name:string, value:string|null, bracket:object|null, score:number}}
 */
export function parseAffixLine(raw, options = {}) {
  const line = cleanupLine(raw)

  // 行首常带小图标/边框残影（□ • · 〡 之类）。这些不是字母/汉字的前缀直接从「Lv.」起切；
  // 前面如果是成句的文字（比如「需要超越等級: Lv.9999」）就不算，避免误判成词条。
  const at = line.search(/Lv\.[\d]/)
  const isJunk = (s) => /^[^A-Za-z0-9\u3400-\u9fff]*$/u.test(s)
  const text = at > 0 && isJunk(line.slice(0, at)) ? line.slice(at) : line

  const m = text.match(LV_RE)
  if (!m) return null

  const level = Number(m[1].slice(3))
  const body = m[2].trim()
  const { head, bracket } = parseTail(body, options.percentLimit ?? 100)
  const { name, value } = splitValue(head)

  const cleanedName = name.replace(/[+＋\-\s]+$/g, '').trim()
  if (!cleanedName) return null

  return {
    level,
    name: cleanedName,
    value,
    bracket,
    score: scoreOf({ value, bracket }),
    raw: line,
  }
}

/**
 * 两个通道（中文 / 数字）对同一行的解析结果择优
 * @returns 取格式更完整的那个；打平时优先中文通道
 */
export function pickBetter(primary, secondary) {
  if (!primary) return secondary
  if (!secondary) return primary
  return secondary.score > primary.score ? secondary : primary
}

/** 输出成一行可读文本 */
export function formatAffix(item) {
  const parts = [`Lv.${item.level}`, item.name]
  if (item.value) parts.push(item.value)
  if (item.bracket && item.bracket.value !== null && item.bracket.value !== undefined) {
    parts.push(`[${item.bracket.value}%]`)
  }
  return parts.join(' ')
}

/**
 * 从整段识别结果里抽取装备词条
 *
 * 名称永远取中文通道（英文通道认不出汉字），数值与百分比则在两个通道里择优：
 * 中文模型常把「+8%」读成「+800」，英文模型常把「[85%]」读成「(557%)」，
 * 所以按「括号是否闭合、是否带 %、括号内是否干净」挑格式最完整的那份。
 *
 * @param {string[]} lines 主通道（中文）行
 * @param {{altLines?:string[], dictionary?:string[], maxDistance?:number}} options
 */
export function extractAffixes(lines, options = {}) {
  const parseOptions = { percentLimit: options.percentLimit ?? 100 }
  return fuseAffixes(
    [
      { lang: 'primary', primary: true, scale: 1, items: parseAffixLines(lines, parseOptions) },
      {
        lang: 'alt',
        scale: 1,
        items: parseAffixLines(options.altLines || [], parseOptions),
      },
    ],
    options,
  )
}

/**
 * 把一轮识别的结果解析成词条，并带上纵坐标（原图坐标系）
 * @param {Array<string|{text:string,bbox?:object}>} lines
 */
export function parseAffixLines(lines, options = {}) {
  const items = []
  for (const line of lines) {
    const text = typeof line === 'string' ? line : line?.text
    if (!text) continue
    const item = parseAffixLine(text, options)
    if (!item) continue
    const bbox = typeof line === 'string' ? null : line.bbox
    items.push({ ...item, y: bbox ? (bbox.y0 + bbox.y1) / 2 : null })
  }
  return items
}

const hasCjk = (value) => /[\u3400-\u9fff]/.test(value || '')

/** 名称的可信度：汉字越多、越像「名字」分越高 */
function nameQuality(item) {
  const name = item.name || ''
  if (!hasCjk(name)) return -10
  let quality = 3 + Math.min((name.match(/[\u3400-\u9fff]/g) || []).length, 10)
  if (name.length >= 4) quality += 1
  if (/^[\s/\-+]+$/.test(name)) quality -= 10
  return quality
}

/** 在候选集里按「票数 → 结构完整度 → 主通道优先」挑一个值 */
function voteField(candidates, getValue, quality) {
  const groups = new Map()
  for (const item of candidates) {
    const value = getValue(item)
    if (value === null || value === undefined || value === '') continue
    const key = String(value)
    const group = groups.get(key) || { value, items: [] }
    group.items.push(item)
    groups.set(key, group)
  }
  const list = [...groups.values()]
  if (!list.length) return { value: null, count: 0, total: 0 }

  list.sort((a, b) => {
    if (b.items.length !== a.items.length) return b.items.length - a.items.length
    const qa = Math.max(...a.items.map(quality))
    const qb = Math.max(...b.items.map(quality))
    if (qb !== qa) return qb - qa
    const pa = a.items.some((item) => item.primary) ? 1 : 0
    const pb = b.items.some((item) => item.primary) ? 1 : 0
    if (pb !== pa) return pb - pa
    return Math.max(...b.items.map((i) => i.scale)) - Math.max(...a.items.map((i) => i.scale))
  })
  const total = list.reduce((sum, group) => sum + group.items.length, 0)
  return { value: list[0].value, count: list[0].items.length, total }
}

/**
 * 多通道 / 多尺度融合
 *
 * 同一张图用「中文 @3x」「英文 @3x」「中文 @4x」「英文 @4x」分别识别，
 * 按行坐标聚成同一行，再逐字段投票。实测能把单通道下读错的数值补回来：
 * 例如 `+88%` 在一个尺度下被读成 `+8800`，另一个尺度仍读对，投票即可纠正。
 *
 * @param {Array<{lang?:string, scale?:number, primary?:boolean, items:object[]}>} passes
 * @param {{dictionary?:string[], maxDistance?:number, tolerance?:number, percentLimit?:number}} options
 */
export function fuseAffixes(passes, options = {}) {
  const dictionary = options.dictionary || []
  const maxDistance = options.maxDistance ?? 2
  const tolerance = options.tolerance ?? 8

  const flat = []
  for (const pass of passes) {
    const scale = pass.scale && pass.scale > 0 ? pass.scale : 1
    ;(pass.items || []).forEach((item, index) => {
      flat.push({
        ...item,
        lang: pass.lang || '',
        scale,
        primary: !!pass.primary,
        // 没有 bbox 时按「行序 × 15px」兜底，这个行距和该类截图一致
        y: item.y != null ? item.y / scale : index * 15,
      })
    })
  }
  if (!flat.length) return []
  flat.sort((a, b) => a.y - b.y)

  // 按纵坐标聚行：不同尺度下同一行的 y 会有几像素偏差
  const clusters = []
  for (const item of flat) {
    const last = clusters[clusters.length - 1]
    if (last && Math.abs(item.y - last.center) <= tolerance) {
      last.items.push(item)
      last.center = last.items.reduce((sum, it) => sum + it.y, 0) / last.items.length
    } else {
      clusters.push({ center: item.y, items: [item] })
    }
  }

  const results = []
  for (const cluster of clusters) {
    const candidates = cluster.items
    const level = voteField(candidates, (item) => item.level, () => 0)
    const valueVote = voteField(
      candidates,
      (item) => item.value,
      (item) => (item.value?.endsWith('%') ? 4 : 0) + (item.score || 0),
    )
    const percentVote = voteField(
      candidates,
      (item) => (item.bracket?.value ?? null),
      (item) => (item.bracket?.hasPercent ? 3 : 0) + (item.score || 0),
    )

    // 名称只取含汉字的候选（英文通道认不出中文）
    const nameCandidates = candidates.filter((item) => hasCjk(item.name))
    const pool = nameCandidates.length ? nameCandidates : candidates
    const best = pool.reduce((acc, item) => {
      if (!acc) return item
      const diff = nameQuality(item) - nameQuality(acc)
      if (diff > 0) return item
      if (diff < 0) return acc
      if ((item.score || 0) > (acc.score || 0)) return item
      if ((item.score || 0) === (acc.score || 0) && item.primary && !acc.primary) return item
      return acc
    }, null)

    if (!best || !best.name) continue
    const snap = snapName(best.name, dictionary, maxDistance)
    const uncertain =
      (valueVote.total > 1 && valueVote.count * 2 <= valueVote.total) ||
      (percentVote.total > 1 && percentVote.count * 2 <= percentVote.total)
    const item = {
      level: level.value ?? best.level,
      name: snap.name,
      value: valueVote.value,
      bracket: { value: percentVote.value },
      originalName: best.name,
      snapped: snap.snapped,
      uncertain,
      votes: candidates.length,
      text: '',
    }
    item.text = formatAffix(item) + (uncertain ? ' ⚠' : '')
    results.push(item)
  }

  return results
}

/** 当前配置下的词典文件路径 */
export function dictionaryFile() {
  const raw = Config.get().affix?.dictionary
  return raw ? (path.isAbsolute(raw) ? raw : path.resolve(pluginRoot, raw)) : ''
}

/** 当前配置下的词典列表 */
export function configuredDictionary() {
  return loadDictionary(dictionaryFile())
}
