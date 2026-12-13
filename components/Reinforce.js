import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { normalizeName, formatAffix } from './Affix.js'
import { pluginRoot } from '../model/path.js'

/**
 * 强化满数值估算
 *
 * 装备强化满之后，词条等级还能继续往上走（比如 Lv.4 → Lv.5）。
 * 每个副本产出的几件装备共用一套「每提升 1 级增加多少」的增量表；
 * 不同部位（手套/上衣/靴子…）的个别词条增量可能不同，用 pieces 单独覆盖。
 * 数据存在 config/reinforce.yaml，由使用方维护真实数值。
 */

const TEMPLATE = `# 强化满数值估算（config/reinforce.yaml）
#
# 整体结构：
#   defaultDungeon: <副本名>                # 可选；不带副本名时的兜底副本
#   maxLevel: <数字>                        # 全局满级
#   dungeons:                               # 副本表，键 = 副本名
#     <副本名>:
#       items: [<标题关键字>, ...]           # 标题里出现任一关键字就命中该副本
#       maxLevel: <数字>                    # 可选；覆盖全局满级
#       growth:                             # 词条增量表
#         <词条名>: <数字>                   # 固定增长：每级都加这么多
#         <词条名>: [<数字>, ...]            # 逐级增长：第 1 项 Lv.1→2，第 2 项 Lv.2→3…
#         <词条名>%: <数字>                  # 只对带 % 的数值生效
#         default: <数字>                   # 可选；没列出的词条用这个（不写按 0）
#       fullValues:                         # 可选；强化满时的满值，用于算强化满后的百分比
#         <词条名>: <数字>                   # 百分比 = 强化满数值 ÷ 满值 × 100（向下取整）
#       pieces:                             # 可选；同一副本里按部位覆盖
#         - items: [<部位关键字>, ...]       # 标题里出现该关键字就用这一套
#           maxLevel: <数字>                # 可选；覆盖副本满级
#           growth:                         # 写法同上面的 growth
#             <词条名>: <数字>               # 只覆盖写到的词条，其余沿用副本 growth
#           fullValues:                     # 可选；写法同上面的 fullValues
#             <词条名>: <数字>
#
# 取值规则：
#   选副本：指令里的副本名 → 标题匹配 dungeons.*.items → defaultDungeon
#   选增量：副本 growth，被匹配到的 pieces.growth 覆盖
#   满级：  全局 maxLevel → 副本 maxLevel → piece maxLevel（就近覆盖）
#   增量：  数字 = 每级固定；数组 = 逐级累加；未列出的词条用 default
#   百分比：强化满数值 ÷ fullValues 向下取整；没配 fullValues 的词条保持识别到的原括号
#
# 改完下一次命令即生效，不用重启 bot。

# 默认副本名，留空表示不启用
defaultDungeon: ''

# 全局满级；副本里可以单独覆盖
maxLevel: 5

dungeons:
  # 示例（换成真实数值后取消注释）：
  # 伊卡洛斯:
  #   items: [伊卡洛斯]      # 标题里出现这些关键字就算命中
  #   maxLevel: 5
  #   growth:
  #     力量/魔力: 3218
  #     所有能力值: 3
  #     所有能力值%: 2.5
  #     default: 0
  #   pieces:
  #     - items: [靴子]
  #       growth:
  #         物理/魔法爆擊傷害: 20
`

export function reinforceFile() {
  return path.resolve(pluginRoot, 'config', 'reinforce.yaml')
}

/** 首次运行生成模板文件 */
export function ensureReinforce() {
  const file = reinforceFile()
  if (fs.existsSync(file)) return file
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, TEMPLATE, 'utf-8')
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 生成强化表失败：${err?.message || err}`)
  }
  return file
}

/**
 * growth 段 → Map（键为归一化词条名，百分比词条保留结尾的 %）
 *
 * 值有两种写法：
 *   - 数字：每级固定增量（所有等级一样）
 *   - 数组：逐级增量，第 1 项是 Lv.1→2，第 2 项是 Lv.2→3……
 */
function parseGrowth(raw) {
  const growth = new Map()
  for (const [key, value] of Object.entries(raw || {})) {
    if (Array.isArray(value)) {
      const steps = value.map((step) => Number(step)).map((step) => (Number.isFinite(step) ? step : 0))
      if (steps.length) growth.set(normalizeName(key), { steps })
      continue
    }
    const num = Number(value)
    if (Number.isFinite(num)) growth.set(normalizeName(key), num)
  }
  return growth
}

/**
 * 满值表（强化满时的满值，用来算强化满后的百分比）
 * 键写法同 growth：名称、名称%
 */
function parseFullValues(raw) {
  const fullValues = new Map()
  for (const [key, value] of Object.entries(raw || {})) {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) fullValues.set(normalizeName(key), num)
  }
  return fullValues
}

/** 读取强化表 */
export function loadReinforce(file = reinforceFile()) {
  const result = { maxLevel: 5, defaultDungeon: '', dungeons: [] }
  try {
    const target = fs.existsSync(file) ? file : ensureReinforce()
    if (!fs.existsSync(target)) return result
    const parsed = YAML.parse(fs.readFileSync(target, 'utf-8')) || {}
    const maxLevel = Number(parsed.maxLevel)
    if (Number.isFinite(maxLevel) && maxLevel > 0) result.maxLevel = maxLevel
    if (typeof parsed.defaultDungeon === 'string') result.defaultDungeon = parsed.defaultDungeon.trim()

    for (const [name, entry] of Object.entries(parsed.dungeons || {})) {
      if (!entry || typeof entry !== 'object') continue
      const items = (Array.isArray(entry.items) ? entry.items : [])
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
      const dungeonMax = Number(entry.maxLevel)

      // 不同部位的覆盖规则
      const pieces = []
      for (const piece of Array.isArray(entry.pieces) ? entry.pieces : []) {
        if (!piece || typeof piece !== 'object') continue
        const pieceItems = (Array.isArray(piece.items) ? piece.items : [])
          .filter((item) => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
        if (!pieceItems.length) continue
        const pieceMax = Number(piece.maxLevel)
        pieces.push({
          items: pieceItems,
          growth: parseGrowth(piece.growth),
          fullValues: parseFullValues(piece.fullValues ?? piece['满值']),
          maxLevel: Number.isFinite(pieceMax) && pieceMax > 0 ? pieceMax : null,
        })
      }

      result.dungeons.push({
        name,
        items,
        maxLevel: Number.isFinite(dungeonMax) && dungeonMax > 0 ? dungeonMax : result.maxLevel,
        growth: parseGrowth(entry.growth),
        fullValues: parseFullValues(entry.fullValues ?? entry['满值']),
        pieces,
      })
    }
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 读取强化表失败：${err?.message || err}`)
  }
  return result
}

/**
 * 选副本：命令里指定的优先，其次标题关键字，最后 defaultDungeon
 * @param {object} rule loadReinforce() 的结果
 * @param {{hint?:string, title?:string}} ctx
 */
export function pickDungeon(rule, ctx = {}) {
  const find = (name) => rule.dungeons.find((item) => item.name === name) || null
  // 副本名（键）和 items 关键字都认：指令里写「伊卡洛斯」也能命中
  const matchItem = (text) =>
    rule.dungeons.find((item) => item.items.some((keyword) => text.includes(keyword))) || null

  const hint = (ctx.hint || '').trim()
  if (hint) {
    const hit = find(hint) || matchItem(hint)
    if (hit) return hit
  }

  const title = (ctx.title || '').trim()
  if (title) {
    const hit = matchItem(title)
    if (hit) return hit
  }

  return rule.defaultDungeon ? find(rule.defaultDungeon) : null
}

/**
 * 按标题里的部位关键字，把副本增量 + 部位覆盖合并成最终增量
 * @returns {{name:string, label:string, maxLevel:number, growth:Map, fullValues:Map}}
 */
export function resolveGrowth(dungeon, title = '') {
  const label = ''
  if (!dungeon) return { name: '', label, maxLevel: 0, growth: new Map(), fullValues: new Map() }

  const text = String(title || '')
  const piece = text
    ? (dungeon.pieces || []).find((item) => item.items.some((keyword) => text.includes(keyword)))
    : null
  if (!piece) {
    return {
      name: dungeon.name,
      label,
      maxLevel: dungeon.maxLevel,
      growth: dungeon.growth,
      fullValues: dungeon.fullValues || new Map(),
    }
  }

  const growth = new Map(dungeon.growth)
  for (const [key, value] of piece.growth) growth.set(key, value)
  const fullValues = new Map(dungeon.fullValues || [])
  for (const [key, value] of piece.fullValues || []) fullValues.set(key, value)
  return {
    name: dungeon.name,
    label: piece.items[0] || '',
    maxLevel: piece.maxLevel || dungeon.maxLevel,
    growth,
    fullValues,
  }
}

/** 取某条词条对应的增量定义：先找「名称%」，再找「名称」，最后 default */
function growthEntry(target, name, isPercent) {
  const growth = target?.growth
  if (!growth) return 0
  const key = normalizeName(name)
  if (isPercent && growth.has(`${key}%`)) return growth.get(`${key}%`)
  if (growth.has(key)) return growth.get(key)
  if (growth.has('default')) return growth.get('default')
  return 0
}

/**
 * 从 fromLevel 升到 toLevel 的总增量
 * - 数字：每级固定，直接乘级数
 * - 数组：逐级累加，steps[0] 是 Lv.1→2；超出数组长度按 0 算
 */
function gainBetween(entry, fromLevel, toLevel) {
  if (typeof entry === 'number') return entry * (toLevel - fromLevel)
  if (entry && Array.isArray(entry.steps)) {
    let sum = 0
    for (let level = fromLevel; level < toLevel; level++) {
      sum += Number(entry.steps[level - 1] ?? 0)
    }
    return sum
  }
  return 0
}

/** 「+15246」「+16%」→ 数值部分 + 后缀 */
function splitValue(value) {
  const match = String(value ?? '').match(/^([+-]?)(\d+(?:\.\d+)?)(%?)$/)
  if (!match) return null
  return { sign: match[1] || '+', number: Number(match[2]), percent: match[3] || '' }
}

/** 取某条词条的满值：先找「名称%」，再找「名称」 */
function fullValueOf(fullValues, name, isPercent) {
  if (!fullValues || !fullValues.size) return null
  const key = normalizeName(name)
  if (isPercent && fullValues.has(`${key}%`)) return fullValues.get(`${key}%`)
  if (fullValues.has(key)) return fullValues.get(key)
  return null
}

/**
 * 用配置的满值重算括号里的百分比：强化满数值 ÷ 满值
 * 原词条没有括号百分比、或没配满值时，保持原样。
 */
function withFullBracket(affix, fullValues) {
  const value = splitValue(affix.value)
  if (!value || !affix.bracket || affix.bracket.value === null || affix.bracket.value === undefined) return affix
  const full = fullValueOf(fullValues, affix.name, !!value.percent)
  if (!full) return affix
  // 百分比向下取整（不四舍五入），最高 100%
  const pct = Math.max(0, Math.min(100, Math.floor((value.number / full) * 100)))
  const bracket = { content: `${pct}%`, value: pct }
  const next = { ...affix, bracket }
  return { ...next, text: formatAffix(next) }
}

const round = (num) => Math.round(num * 100) / 100

/**
 * 把词条按「强化满」重算
 * @param {Array} affixes 识别出的词条
 * @param {{maxLevel:number, growth:Map, fullValues:Map}} target resolveGrowth() 的结果
 * @returns {{maxLevel:number, affixes:Array}} 每条都带 value/level/text 的满级版本
 */
export function reinforceAffixes(affixes, target) {
  const maxLevel = target?.maxLevel || 0
  const out = []
  for (const affix of affixes) {
    const level = Number(affix.level) || 0
    const value = splitValue(affix.value)
    let nextAffix = affix
    if (target && value && level < maxLevel) {
      const gain = gainBetween(growthEntry(target, affix.name, !!value.percent), level, maxLevel)
      const next = round(value.number + gain)
      nextAffix = { ...affix, level: maxLevel, value: `${value.sign}${next}${value.percent}` }
      nextAffix = { ...nextAffix, text: formatAffix(nextAffix) }
    }
    out.push(withFullBracket(nextAffix, target?.fullValues))
  }
  return { maxLevel, affixes: out }
}

export default { reinforceFile, ensureReinforce, loadReinforce, pickDungeon, resolveGrowth, reinforceAffixes }
