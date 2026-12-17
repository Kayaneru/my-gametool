import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import Config from './Config.js'
import { normalizeName } from './Affix.js'

/* ==========================================================================
 * 战力计算（从「装备小助手」的 src/power.mjs 移植）
 *
 * 在原有综合战力的基础上，支持直接攻击 / 召唤攻击两套战力：
 *   - e            → 综合战力（基准：panel.power）
 *   - eDirect      → 直接攻击（基准：panel.directAttack，来自 stats.直接攻击）
 *   - eSummon      → 召唤攻击（基准：panel.summonAttack，来自 stats.召唤攻击）
 *   - 评分：以 1% 爆伤对应的战力为基准，直接评分 / 召唤评分分别计算，
 *     再用 config.yaml 的 rating.summonWeight 加权得到总评分
 * 另外：
 *   - 不包含装备评分、品质、强化满、血量等计算；
 *   - 角色面板数据直接读取 config/panel.yaml（#记录面板 识别并写入，
 *     识别逻辑在 components/Panel.js）；
 *   - 游戏属性的显示名、别名和系数统一在 config/power.yaml 维护。
 *
 * 词条行转换约定：
 *   affix.name 是截图里识别到的属性名（词汇由 Affix.js 做联想校正），
 *   affix.value 形如 "+175%" / "+13801" / "-3"。
 *   toPowerLines() 会先用 aliases 归一成算法属性键，再交给 powerOf()。
 * ========================================================================== */

/* -------------------------------------------------------------------------- *
 * 配置读取
 * -------------------------------------------------------------------------- */

const configCache = { file: '', mtime: 0, value: null }

/** 清空属性配置缓存（锅巴校准页写完 power.yaml 后调用，避免同毫秒写入读到旧值） */
export function invalidatePowerConfig() {
  configCache.file = ''
  configCache.mtime = 0
  configCache.value = null
}

/** 属性配置表绝对路径 */
export function powerFilePath() {
  return Config.powerFile()
}

/** 面板记录表绝对路径 */
export function panelFilePath() {
  return Config.panelFile()
}

/** 建构别名索引：同时支持精确写法与「去空白/标点/大小写」后的写法 */
export function buildAliasIndex(aliases = {}) {
  const exact = new Map()
  const normalized = new Map()
  for (const [name, target] of Object.entries(aliases || {})) {
    if (!name || target === null || target === undefined) continue
    const canonical = String(target).trim()
    if (!canonical) continue
    const key = String(name).trim()
    if (!key) continue
    exact.set(key, canonical)
    const loose = normalizeName(key)
    if (loose && !normalized.has(loose)) normalized.set(loose, canonical)
  }
  return { exact, normalized }
}

/** 读取 config/power.yaml（属性表）。文件变化时自动重载。 */
export function loadPowerConfig(file = Config.powerFile()) {
  if (!fs.existsSync(file)) throw new Error(`缺少属性配置表：${file}`)
  const stat = fs.statSync(file)
  if (configCache.file === file && configCache.mtime === stat.mtimeMs) return configCache.value

  const parsed = YAML.parse(fs.readFileSync(file, 'utf-8')) || {}
  const percentLines = parsed.percentLines && typeof parsed.percentLines === 'object' ? parsed.percentLines : {}
  if (!percentLines.map || typeof percentLines.map !== 'object') percentLines.map = {}
  const config = {
    ...parsed,
    attributes: parsed.attributes && typeof parsed.attributes === 'object' ? parsed.attributes : {},
    percentLines,
    aliases: parsed.aliases && typeof parsed.aliases === 'object' ? parsed.aliases : {},
    defaults: parsed.defaults && typeof parsed.defaults === 'object' ? parsed.defaults : {},
  }
  config.aliasIndex = buildAliasIndex(config.aliases)

  configCache.file = file
  configCache.mtime = stat.mtimeMs
  configCache.value = config
  return config
}

/* -------------------------------------------------------------------------- *
 * 词条名归一
 * -------------------------------------------------------------------------- */

function lookupAlias(raw, percent, index) {
  const name = String(raw ?? '').trim()
  if (!name) return ''

  const candidates = []
  // 与原项目一致：数值带 % 时，先找「名称%」；找不到再退回名称本身
  if (percent) candidates.push(`${name}%`)
  candidates.push(name)
  if (name.includes('%') || name.includes('％')) candidates.push(name.replace(/[%％]+$/g, ''))

  for (const candidate of candidates) {
    if (index.exact.has(candidate)) return index.exact.get(candidate)
    const loose = normalizeName(candidate)
    if (loose && index.normalized.has(loose)) return index.normalized.get(loose)
  }
  return name
}

/**
 * 把截图里的属性名归一成战力算法的属性键。
 * @param {string} name 识别到的属性名
 * @param {boolean} percent 数值是否带 %
 * @param {object|null} config loadPowerConfig() 的结果（不传则现读配置）
 */
export function canonicalName(name, percent = false, config = null) {
  const index = config?.aliasIndex || buildAliasIndex(config?.aliases || loadPowerConfig().aliases)
  return lookupAlias(name, percent, index)
}

/** 解析词条数值："+175%" → { value: 175, percent: true } */
export function parseAffixValue(raw) {
  if (typeof raw === 'number') return { value: Number.isFinite(raw) ? raw : null, percent: false }
  const text = String(raw ?? '')
  const percent = text.includes('%') || text.includes('％')
  const match = text.replace(/[,，]/g, '').match(/[+-]?\s*\d+(?:\.\d+)?/)
  if (!match) return { value: null, percent }
  const value = Number(match[0].replace(/\s+/g, ''))
  return { value: Number.isFinite(value) ? value : null, percent }
}

/**
 * 识别结果 → 战力算法能吃的行
 *
 * 原项目的行来自 scoreItem()，带 status（Lv1 忽略 / 未计分等），powerOf() 会跳过
 * 非「计分」行。这里只保留与战力有关的最小规则：Lv.1 不算（和原评分约定一致）。
 * 权重类（背伤 / 状态异常 / 近距离）不受这条影响，powerOf() 会先处理它们。
 */
export function toPowerLines(affixes, config = loadPowerConfig(), options = {}) {
  const index = config?.aliasIndex || buildAliasIndex(config?.aliases)
  const minLevel = Number.isFinite(Number(options.minLevel)) ? Number(options.minLevel) : 2
  return (affixes || []).map((affix) => {
    const rawName = String(affix?.name ?? '').trim()
    const { value, percent } = parseAffixValue(affix?.value)
    const name = rawName ? lookupAlias(rawName, percent, index) : ''
    const level = Number(affix?.level) || 0
    let status = '计分'
    if (!name) status = '属性名未识别'
    else if (value === null) status = '无数值'
    else if (level > 0 && level < minLevel) status = 'Lv1 忽略'
    return {
      ...affix,
      originalName: rawName,
      name,
      value,
      percent,
      level,
      status,
    }
  })
}

/* -------------------------------------------------------------------------- *
 * 战力计算（移植自 src/power.mjs，只保留 powerOf）
 * -------------------------------------------------------------------------- */

/**
 * @param {object[]} lines toPowerLines() 的输出
 * @param {object} calibration config/power.yaml 的解析结果
 * @param {{power?:number, directAttack?:number, summonAttack?:number, amps?:object, bases?:object, weights?:object}|null} panel 角色面板
 * @param {{summonWeight?:number}} [options] 评分权重：summonWeight 是召唤攻击评分的占比（0-1）
 * @returns {{rows:object[], total:number, direct:number, summon:number, scoreDirect:number|null, scoreSummon:number|null, score:number|null, covered:number, missing:string[]}}
 */
export function powerOf(lines, calibration, panel = null, options = {}) {
  const attributes = calibration?.attributes ?? {}
  const percentMap = calibration?.percentLines?.map ?? {}
  const amps = panel?.amps ?? (panel && !panel.amps && !panel.bases ? panel : null) ?? {}
  const bases = panel?.bases ?? {}
  const combatPower = Number.isFinite(panel?.power) ? panel.power : null
  const directAttack = Number.isFinite(panel?.directAttack) ? panel.directAttack : null
  const summonAttack = Number.isFinite(panel?.summonAttack) ? panel.summonAttack : null

  // 三项战力共用同一套属性公式，只是「当前基准值」和各自的 e 不同：
  //   综合战力：panel.power   + e
  //   直接攻击：panel.directAttack + eDirect
  //   召唤攻击：panel.summonAttack + eSummon
  const metrics = [
    { key: 'total', eKey: 'e', field: 'power', baseline: combatPower },
    { key: 'direct', eKey: 'eDirect', field: 'powerDirect', baseline: directAttack },
    { key: 'summon', eKey: 'eSummon', field: 'powerSummon', baseline: summonAttack },
  ]
  const eFor = (spec, metric) => {
    if (!spec) return null
    const pick = (key) => {
      const raw = spec[key]
      if (raw === undefined || raw === null || raw === '') return null
      const value = Number(raw)
      return Number.isFinite(value) ? value : null
    }
    const own = pick(metric.eKey)
    if (own !== null) return own
    return metric.key === 'total' ? null : pick('e')
  }
  // 某个属性的 e / eDirect / eSummon 直接取另一个属性的数据（例如 全能 → 力魔），
  // 但 base / amp / k 等面板数据仍使用属性自己的配置。
  const eSpec = (name) => {
    const spec = attributes[name]
    if (!spec) return spec
    const source = spec.eSource
    if (!source) return spec
    const sourceSpec = attributes[source]
    if (!sourceSpec) return spec
    return {
      ...spec,
      e: sourceSpec.e ?? spec.e,
      eDirect: sourceSpec.eDirect ?? spec.eDirect,
      eSummon: sourceSpec.eSummon ?? spec.eSummon,
    }
  }

  // 「1 分」值多少战斗力 = 1% 爆伤（锚点属性可在 config/power.yaml 的 anchor 里改）
  const anchorName = calibration?.anchor || '爆伤'
  const boom = eSpec(anchorName)
  const boomBase = Number.isFinite(bases[anchorName]) ? bases[anchorName] : boom?.base
  const weightedUnits = metrics.map((metric) => {
    if (!metric.baseline) return null
    const e = eFor(boom, metric)
    return e !== null && Number.isFinite(boomBase) && boomBase ? (e * metric.baseline) / boomBase : null
  })

  // 评分基准：1 单位爆伤（1%）对应的战力。每项战力各自除自己的基准得到分。
  const boomAmp = Number.isFinite(amps[anchorName]) ? amps[anchorName] : boom?.amp ?? 0
  const boomFactor = boom?.denominator === 'current' ? 1 + boomAmp / 100 : 1
  const scoreUnits = metrics.map((metric) => {
    if (!metric.baseline || !boom) return null
    const e = eFor(boom, metric)
    if (e === null || !Number.isFinite(boomBase) || !boomBase) return null
    const unit = (e * metric.baseline) / (boomBase * boomFactor)
    return Number.isFinite(unit) && unit > 0 ? unit : null
  })

  const rawSummonWeight = Number(options?.summonWeight)
  const summonWeight = Number.isFinite(rawSummonWeight) ? Math.min(1, Math.max(0, rawSummonWeight)) : 0.5
  const scoreOf = (powerValue, unit) =>
    Number.isFinite(powerValue) && Number.isFinite(unit) && unit > 0 ? powerValue / unit : null
  const combineScore = (directScore, summonScore) =>
    Number.isFinite(directScore) && Number.isFinite(summonScore)
      ? directScore * (1 - summonWeight) + summonScore * summonWeight
      : null

  const rows = []
  for (const line of lines) {
    const name = line.name
    if (!name || !Number.isFinite(line.value)) {
      rows.push({ ...line, power: null, powerDirect: null, powerSummon: null, kind: null })
      continue
    }
    // 由用户设权重的伤害类（状态异常/近距离/背后）：1% = weight × (1% 爆伤)
    // 这条要在「状态过滤」之前处理——它们的权重来自用户，不依赖系数表。
    const weightedSpec = attributes[name]
    if (weightedSpec?.weighted) {
      const weight = Number.isFinite(panel?.weights?.[name]) ? panel.weights[name] : weightedSpec.weight ?? 0
      if (!weight || !weightedUnits[0]) {
        rows.push({
          ...line,
          power: 0,
          powerDirect: 0,
          powerSummon: 0,
          kind: 'weighted',
          weight: weight ?? 0,
          note: '权重为 0，不计分',
        })
        continue
      }
      const values = weightedUnits.map((unit) => (unit !== null ? weight * unit * line.value : 0))
      rows.push({
        ...line,
        power: round(values[0], 1),
        powerDirect: round(values[1], 1),
        powerSummon: round(values[2], 1),
        kind: 'weighted',
        weight,
      })
      continue
    }

    // 只有「计分」的行才产生战斗力（Lv1 忽略、未识别等都不算）
    if (line.status && line.status !== '计分') {
      rows.push({ ...line, power: null, powerDirect: null, powerSummon: null, kind: 'skipped' })
      continue
    }

    const linearSpec = attributes[name]

    // 「最小/最大伤害」这类合并词条：同时加两条，收益 = 各条之和
    if (linearSpec?.components) {
      const sums = { total: 0, direct: 0, summon: 0 }
      const parts = []
      let coveredAll = true
      for (const part of linearSpec.components) {
        const partSpec = attributes[part]
        if (!partSpec) {
          coveredAll = false
          continue
        }
        const base = Number.isFinite(bases[part]) ? bases[part] : partSpec.base
        const amp = Number.isFinite(amps[part]) ? amps[part] : partSpec.amp ?? 0
        const partCoeff = eSpec(part)
        const values = metrics.map((metric) => {
          if (Number.isFinite(base) && base && metric.baseline) {
            const e = eFor(partCoeff, metric)
            if (e !== null) return (e * metric.baseline * line.value) / base
          }
          if (metric.key !== 'total' && !metric.baseline) return 0
          return Number.isFinite(partSpec.k) ? line.value * (1 + amp / 100) * partSpec.k : null
        })
        if (values[0] === null) {
          coveredAll = false
          continue
        }
        parts.push({ part, value: round(values[0], 1) })
        sums.total += values[0]
        sums.direct += values[1] ?? 0
        sums.summon += values[2] ?? 0
      }
      if (coveredAll) {
        rows.push({
          ...line,
          power: round(sums.total, 1),
          powerDirect: round(sums.direct, 1),
          powerSummon: round(sums.summon, 1),
          kind: 'components',
          parts,
        })
        continue
      }
    }

    // 支配力：线性，1% ≈ 0.30% 当前战斗力（三角色实测）
    if (linearSpec?.linear && combatPower) {
      const values = metrics.map((metric) => {
        if (metric.key === 'total') return linearSpec.linear * combatPower * line.value
        return metric.baseline ? linearSpec.linear * metric.baseline * line.value : 0
      })
      rows.push({
        ...line,
        power: round(values[0], 1),
        powerDirect: round(values[1], 1),
        powerSummon: round(values[2], 1),
        kind: 'linear',
        note: `1% ≈ ${(linearSpec.linear * 100).toFixed(2)}% 战斗力`,
      })
      continue
    }

    // 伤害类：收益 = e × 当前战斗力 × 词条值 ÷ 分母
    //   denominator = "base"    → 词条加在基础值上，加成%会放大它，比例和基础值一致
    //   denominator = "current" → 词条直接加在当前值上（如武器攻击力），要除 (1+加成%)
    const eCoeffSpec = eSpec(name)
    if (eCoeffSpec?.e && combatPower) {
      const base = Number.isFinite(bases[name]) ? bases[name] : linearSpec.base
      if (Number.isFinite(base) && base) {
        const amp = Number.isFinite(amps[name]) ? amps[name] : linearSpec.amp ?? 0
        const factor = linearSpec.denominator === 'current' ? 1 + amp / 100 : 1
        const values = metrics.map((metric) => {
          if (!metric.baseline) return metric.key === 'total' ? null : 0
          const e = eFor(eCoeffSpec, metric)
          if (e === null)
            return metric.key === 'total' ? (eCoeffSpec.e * combatPower * line.value) / (base * factor) : 0
          return (e * metric.baseline * line.value) / (base * factor)
        })
        rows.push({
          ...line,
          power: round(values[0], 1),
          powerDirect: round(values[1], 1),
          powerSummon: round(values[2], 1),
          kind: 'power',
          base,
          e: eCoeffSpec.e,
          amp,
        })
        continue
      }
    }

    // 「表攻% / 力魔% / 全能% / 固伤% / 小怪额外伤害% / BOSS额外伤害%」这类才是
    // 「按基础值放大」的百分比词条；爆伤 +124%、最小伤害 +131% 这些的数值本身
    // 就是该属性的值（单位是 %），会在上面的 e 分支直接计算，不经过这里。
    const baseName = percentMap[name]
    if (baseName) {
      const spec = attributes[baseName]
      if (!spec) {
        rows.push({ ...line, power: null, powerDirect: null, powerSummon: null, kind: 'percent', missing: name })
        continue
      }
      const base = Number.isFinite(bases[baseName]) ? bases[baseName] : spec.base
      const amp = Number.isFinite(amps[baseName]) ? amps[baseName] : spec.amp ?? 0
      const coeffSpec = eSpec(baseName)
      const totalByE = Boolean(coeffSpec?.e && combatPower && base)
      const values = metrics.map((metric) => {
        if (metric.key === 'total') {
          if (totalByE) return (coeffSpec.e * combatPower * line.value) / (100 * (1 + amp / 100))
          return (line.value / 100) * base * spec.k
        }
        if (metric.baseline && Number.isFinite(base) && base) {
          const e = eFor(coeffSpec, metric)
          if (e !== null) return (e * metric.baseline * line.value) / (100 * (1 + amp / 100))
        }
        if (metric.key !== 'total' && !metric.baseline) return 0
        return (line.value / 100) * base * spec.k
      })
      if (totalByE) {
        rows.push({
          ...line,
          power: round(values[0], 1),
          powerDirect: round(values[1], 1),
          powerSummon: round(values[2], 1),
          kind: 'percent-power',
          baseName,
          base,
          amp,
          e: coeffSpec.e,
        })
      } else {
        rows.push({
          ...line,
          power: round(values[0], 1),
          powerDirect: round(values[1], 1),
          powerSummon: round(values[2], 1),
          kind: 'percent',
          baseName,
          base,
        })
      }
      continue
    }

    // 其余按实测系数
    const spec = attributes[name]
    if (!spec || !Number.isFinite(spec.k)) {
      rows.push({ ...line, power: null, powerDirect: null, powerSummon: null, kind: 'absolute', missing: name })
      continue
    }
    const amp = Number.isFinite(amps[name]) ? amps[name] : spec.amp
    const finalValue = line.value * (1 + amp / 100)
    const power = finalValue * spec.k
    const scaledPower = (metric) => (metric.key === 'total' || metric.baseline ? power : 0)
    rows.push({
      ...line,
      power: round(power, 1),
      powerDirect: round(scaledPower(metrics[1]), 1),
      powerSummon: round(scaledPower(metrics[2]), 1),
      kind: 'absolute',
      amp,
      finalValue: round(finalValue, 1),
    })
  }

  const usable = rows.filter((row) => row.power !== null)
  const sumField = (field) =>
    round(
      rows.reduce((sum, row) => sum + (Number.isFinite(row[field]) ? row[field] : 0), 0),
      1,
    )
  const total = sumField('power')
  const direct = sumField('powerDirect')
  const summon = sumField('powerSummon')
  const scoredRows = rows.map((row) => {
    const scoreDirect = scoreOf(row.powerDirect, scoreUnits[1])
    const scoreSummon = scoreOf(row.powerSummon, scoreUnits[2])
    return { ...row, scoreDirect, scoreSummon, score: combineScore(scoreDirect, scoreSummon) }
  })
  const scoreDirect = scoreOf(direct, scoreUnits[1])
  const scoreSummon = scoreOf(summon, scoreUnits[2])
  return {
    rows: scoredRows,
    total,
    direct,
    summon,
    scoreDirect,
    scoreSummon,
    score: combineScore(scoreDirect, scoreSummon),
    scoreUnits: { total: scoreUnits[0], direct: scoreUnits[1], summon: scoreUnits[2] },
    summonWeight,
    covered: usable.length,
    missing: [...new Set(rows.filter((row) => row.power === null && row.name).map((row) => row.name))],
  }
}

function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/* -------------------------------------------------------------------------- *
 * 面板记录表（config/panel.yaml）
 * -------------------------------------------------------------------------- */

function yamlKey(key) {
  return JSON.stringify(String(key))
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/** 生成面板记录表模板（默认值来自 config/power.yaml 的 attributes / defaults） */
export function panelTemplate(config = loadPowerConfig()) {
  const attributes = config?.attributes || {}
  const lines = [
    '# 角色面板记录表（config/panel.yaml）',
    '#',
    '# 由 #记录面板 自动识别并写入；#战力计算 会直接读取它作为角色面板。',
    '# #记录面板 先写完整记录表（data/panel-record.yaml），再同步到这张表。',
    '# stats 是面板识别结果（含「直接攻击 / 召唤攻击」当前值），attributes 供综合 / 直接 / 召唤战力换算使用。',
    '#',
    '# power:      角色当前综合战斗力',
    '# stats.直接攻击 / stats.召唤攻击: 当前直接攻击 / 召唤攻击值，用于另外两套战力计算',
    '# attributes:',
    '#   <属性键>:',
    '#     base:    面板「额外详细资讯」里的基础值',
    '#     amp:     该属性的加成（百分比，只写数字，例如 42 表示 +42%）',
    '#   属性键建议与 config/power.yaml 的 attributes 保持一致；',
    '#   写游戏显示名也可以（会按 aliases 归一）。',
    '# weights:    伤害类词条权重：1% 该词条 = weight% 爆伤，不填按 0（不计分）',
    '#',
    '# 下面的数值是按 config/power.yaml 的默认值生成的示例，',
    '# 请改成自己角色的面板后再使用。改完下一次指令即生效。',
    '',
  ]

  const power = finiteNumber(config?.defaults?.power)
  lines.push(`power: ${power ?? 0}`)
  lines.push('stats: {}')
  lines.push('attributes:')
  for (const [name, spec] of Object.entries(attributes)) {
    const base = finiteNumber(spec?.base)
    const amp = finiteNumber(spec?.amp)
    if (base === null && amp === null) continue
    lines.push(`  ${yamlKey(name)}:`)
    if (base !== null) lines.push(`    base: ${base}`)
    if (amp !== null) lines.push(`    amp: ${amp}`)
  }
  lines.push('weights:')
  for (const [name, spec] of Object.entries(attributes)) {
    if (!spec?.weighted) continue
    lines.push(`  ${yamlKey(name)}: ${finiteNumber(spec.weight) ?? 0}`)
  }
  return `${lines.join('\n')}\n`
}

/** 面板表不存在时生成模板（存在就原样保留，不覆盖手动修改） */
export function ensurePanel(file = Config.panelFile(), config = loadPowerConfig()) {
  if (fs.existsSync(file)) return file
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, panelTemplate(config), 'utf-8')
  return file
}

/** 读取面板记录表，并转换成 powerOf() 需要的 { power, amps, bases, weights } */
export function loadPanel(file = Config.panelFile()) {
  if (!fs.existsSync(file)) ensurePanel(file)
  const parsed = YAML.parse(fs.readFileSync(file, 'utf-8')) || {}
  const config = loadPowerConfig()
  const index = config.aliasIndex || buildAliasIndex(config.aliases)
  const panel = { power: null, directAttack: null, summonAttack: null, amps: {}, bases: {}, weights: {}, stats: {} }

  const power = finiteNumber(parsed.power ?? parsed.currentPower ?? parsed['战斗力'])
  if (power !== null) panel.power = power

  // 面板记录里的「直接攻击 / 召唤攻击」是计算这两个战力的当前基准值
  const stats = parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : {}
  panel.stats = stats
  const directAttack = finiteNumber(
    stats['直接攻击'] ??
      stats['直接攻擊'] ??
      stats.directAttack ??
      parsed.directAttack ??
      parsed['直接攻击'] ??
      parsed['直接攻擊'],
  )
  const summonAttack = finiteNumber(
    stats['召唤攻击'] ??
      stats['召喚攻擊'] ??
      stats.summonAttack ??
      parsed.summonAttack ??
      parsed['召唤攻击'] ??
      parsed['召喚攻擊'],
  )
  if (directAttack !== null) panel.directAttack = directAttack
  if (summonAttack !== null) panel.summonAttack = summonAttack

  // 新格式：attributes.<属性名>.base / .amp
  for (const [rawName, entry] of Object.entries(parsed.attributes || {})) {
    if (!entry || typeof entry !== 'object') continue
    const name = lookupAlias(rawName, false, index)
    const base = finiteNumber(entry.base ?? entry['基础值'])
    const amp = finiteNumber(entry.amp ?? entry['加成'])
    if (base !== null) panel.bases[name] = base
    if (amp !== null) panel.amps[name] = amp
  }

  // 兼容扁平写法：bases.<属性名> / amps.<属性名>
  for (const [rawName, value] of Object.entries(parsed.bases || {})) {
    const name = lookupAlias(rawName, false, index)
    const num = finiteNumber(value)
    if (num !== null) panel.bases[name] = num
  }
  for (const [rawName, value] of Object.entries(parsed.amps || {})) {
    const name = lookupAlias(rawName, false, index)
    const num = finiteNumber(value)
    if (num !== null) panel.amps[name] = num
  }

  for (const [rawName, value] of Object.entries(parsed.weights || {})) {
    const name = lookupAlias(rawName, false, index)
    const num = finiteNumber(value)
    if (num !== null) panel.weights[name] = num
  }

  return panel
}
