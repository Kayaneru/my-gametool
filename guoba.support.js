import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import Config from './components/Config.js'
import { dictionaryFile } from './components/Affix.js'
import { invalidatePowerConfig, loadPanel, loadPowerConfig } from './components/Power.js'

/**
 * 锅巴（Guoba-Plugin）配置页支持
 *
 * 两个页面（锅巴的 SOFT_GROUP_BEGIN 分组）：
 *   1. 综合计算：默认权重 + 每个词条的权重（固定值 / 百分比各一个）+ 评分里的召唤攻击权重；
 *   2. 属性校准：顶部只读展示当前综合 / 直接 / 召唤战力；
 *      每个属性填「数值提升」和数值提升后的实际战力，保存时按
 *      「填写值 − 当前战力」算提升量，再用当前总战力 / 基础值换算 e 并写回 power.yaml。
 *      eSource 指向别的属性的（例如 全能 → 力魔）不单独列出，保存时自动同步；
 *      最近一次填写的数据保存到 data/calibration.yaml，再次打开时恢复。
 *
 * 注意：表单字段名统一用纯 ASCII、无点的形式（权重 w_ / wp_，校准 cal_stat_ / cal_power_ / cal_direct_ / cal_summon_，只读当前值 cal_current_），
 * 因为不同版本的锅巴/表单库对 "a.b" 这种带点字段名的解释不一致（有的按整串当 key，
 * 有的按路径拆分），用点位名会出现「文件里有值、面板上却是空白」的问题。
 */

const FIELD_FIXED = 'w_' // 固定值权重
const FIELD_PERCENT = 'wp_' // 带 % 的权重
const FIELD_RATING_WEIGHT = 'ratingSummonWeight' // 评分：召唤攻击权重（0-1）
const FIELD_CAL_STAT = 'cal_stat_' // 校准：数值提升
const FIELD_CAL_POWER = 'cal_power_' // 校准：数值提升后的实际综合战力
const FIELD_CAL_DIRECT = 'cal_direct_' // 校准：数值提升后的实际直接攻击
const FIELD_CAL_SUMMON = 'cal_summon_' // 校准：数值提升后的实际召唤攻击
const FIELD_CURRENT_POWER = 'cal_current_power' // 只读展示：当前综合战力
const FIELD_CURRENT_DIRECT = 'cal_current_direct' // 只读展示：当前直接攻击
const FIELD_CURRENT_SUMMON = 'cal_current_summon' // 只读展示：当前召唤攻击

/** 三个可校准的战力指标：旧 e 是综合战力，eDirect / eSummon 分别是直接攻击 / 召唤攻击 */
const CAL_METRICS = [
  {
    param: 'e',
    field: FIELD_CAL_POWER,
    label: '提升后综合战力',
    baseline: (panel) => panel?.power,
    missing: '当前战斗力（power）',
  },
  {
    param: 'eDirect',
    field: FIELD_CAL_DIRECT,
    label: '提升后直接攻击',
    baseline: (panel) => panel?.directAttack,
    missing: '直接攻击当前值（stats.直接攻击）',
  },
  {
    param: 'eSummon',
    field: FIELD_CAL_SUMMON,
    label: '提升后召唤攻击',
    baseline: (panel) => panel?.summonAttack,
    missing: '召唤攻击当前值（stats.召唤攻击）',
  },
]

/** 校准页输入保存到 data/calibration.yaml 时的字段名，顺序固定方便比较 */
const CAL_INPUT_FIELDS = [
  ['stat', FIELD_CAL_STAT],
  ['power', FIELD_CAL_POWER],
  ['direct', FIELD_CAL_DIRECT],
  ['summon', FIELD_CAL_SUMMON],
]
const CAL_INPUT_KEYS = CAL_INPUT_FIELDS.map(([key]) => key)

const encodeName = (name) => Buffer.from(String(name), 'utf8').toString('base64url')
const decodeName = (code) => {
  try {
    return Buffer.from(String(code), 'base64url').toString('utf8')
  } catch {
    return ''
  }
}

/** 权重表路径与词典路径都走配置，避免这里再写一份默认值 */
const weightsPath = () => Config.weightsFile()

/** 词典里的词条名，按「# —— 分组 ——」切成若干段（词典没写分组时只有一段） */
function affixSections() {
  const sections = []
  try {
    const file = dictionaryFile()
    if (!file || !fs.existsSync(file)) return sections
    let current = { title: '词条权重', names: [] }
    sections.push(current)
    const seen = new Set()
    for (const raw of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      if (line.startsWith('#')) {
        const match = line.match(/^#\s*[—─\-]{2,}\s*(.+?)\s*[—─\-]{2,}\s*$/)
        if (match) {
          current = { title: match[1], names: [] }
          sections.push(current)
        }
        continue
      }
      if (seen.has(line)) continue // 词典里重复写的词条只显示一次
      seen.add(line)
      current.names.push(line)
    }
  } catch {
    /* 读不到就返回已解析的部分 */
  }
  return sections.filter((section) => section.names.length)
}

/** 权重既可以是数字（乘算），也可以是 /除数 或 ÷除数（除算，例如 /265.25） */
function parseWeightValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const division = text.match(/^([/÷])\s*(\d+(?:\.\d+)?)$/)
  if (division) {
    const divisor = Number(division[2])
    return Number.isFinite(divisor) && divisor > 0 ? `${division[1]}${division[2]}` : null
  }
  const num = Number(text)
  return Number.isFinite(num) ? num : null
}

/** 读取当前的权重表 */
function readWeights() {
  try {
    const file = weightsPath()
    if (!fs.existsSync(file)) return { default: 1, weights: {} }
    const parsed = YAML.parse(fs.readFileSync(file, 'utf-8')) || {}
    const weights = {}
    for (const [name, value] of Object.entries(parsed.weights || {})) {
      const parsedWeight = parseWeightValue(value)
      if (parsedWeight !== null) weights[name] = parsedWeight
    }
    const fallback = parseWeightValue(parsed.default)
    return { default: fallback ?? 1, weights }
  } catch {
    return { default: 1, weights: {} }
  }
}

/** 写回权重表（保留注释头） */
function writeWeights({ defaultWeight, weights }) {
  const header = [
    '# 词条权重表（由锅巴配置页生成，也可以手动编辑）',
    '#',
    '# 综合数值 = Σ(每条词条的数值 × 该词条的权重)',
    '# 同一个词条的固定值与百分比可以分别配置：「名称%」只对带百分号的数值生效。',
    '# 名字要和词条显示的一致（繁体）；没列出来的走 default。',
    '#',
    '# 单个词条也可以改用「除算」：写成 /265.25 表示「数值 ÷ 265.25」。',
    '# 适合权重很小、乘起来数字很长的情况（0.00377 → /265.25 更短）。',
    '# 两种写法算出的结果一致，只是算法和显示不同。',
    '',
  ].join('\n')
  const body = YAML.stringify({ default: defaultWeight, weights })
  fs.mkdirSync(path.dirname(weightsPath()), { recursive: true })
  fs.writeFileSync(weightsPath(), header + body, 'utf-8')
}

/** 名称里不能带点/换行（写进 YAML 和字段名都要干净） */
const validName = (name) => !!name && !name.includes('.') && !name.includes('\n')

/** config/power.yaml 的 attributes 下带 e、且不通过 eSource 取别的属性数据的属性（顺序与文件一致） */
function calibrationAttributes() {
  try {
    const config = loadPowerConfig()
    const list = []
    for (const [name, spec] of Object.entries(config.attributes || {})) {
      if (!spec || typeof spec !== 'object') continue
      if (spec.eSource) continue
      if (spec.e === undefined || spec.e === null || spec.e === '') continue
      if (!Number.isFinite(Number(spec.e))) continue
      list.push({ name, e: Number(spec.e), spec })
    }
    return list
  } catch (err) {
    globalThis.logger?.warn?.(`[latale-ocr] 读取可校准属性失败：${err?.message || err}`)
    return []
  }
}

const hasCalibrationInput = (value) => value !== undefined && value !== null && value !== ''

const roundE = (value) => Math.round(value * 1e6) / 1e6

/**
 * 根据锅巴提交的「数值提升 / 数值提升后的实际战力」计算 e / eDirect / eSummon
 *
 * 用户填写的是数值提升后的实际战力，程序先算提升量：
 *   gainX = 提升后X - 当前X
 * 与 powerOf 的公式对齐：
 *   powerX = eX × 当前X × 词条值 ÷ (基础值 × factor)
 *   factor = denominator === 'current' ? 1 + amp/100 : 1
 * 所以 eX = gainX × 基础值 × factor ÷ (当前X × 数值提升)。
 */
function collectCalibrationUpdates(data = {}) {
  const result = { updates: [], incomplete: [], invalid: [] }
  let panel = null
  try {
    const powerConfig = loadPowerConfig()
    for (const [name, spec] of Object.entries(powerConfig.attributes || {})) {
      if (!spec || typeof spec !== 'object') continue
      if (spec.eSource) continue
      if (spec.e === undefined || spec.e === null || spec.e === '') continue
      if (!Number.isFinite(Number(spec.e))) continue

      const code = encodeName(name)
      const rawStat = data[`${FIELD_CAL_STAT}${code}`]
      const rawPosts = CAL_METRICS.map((metric) => data[`${metric.field}${code}`])
      const hasAnyInput = hasCalibrationInput(rawStat) || rawPosts.some((raw) => hasCalibrationInput(raw))
      if (!hasAnyInput) continue

      const stat = hasCalibrationInput(rawStat) ? Number(rawStat) : null
      const postValues = rawPosts.map((raw) => (hasCalibrationInput(raw) ? Number(raw) : null))
      const numeric = [stat, ...postValues].filter((value) => value !== null)
      if (numeric.some((value) => !Number.isFinite(value) || value < 0)) {
        result.invalid.push(name)
        continue
      }
      // 有些表单会把未填的 InputNumber 当成 0；所有项都是空白或 0 时视为没有填写
      const allZeroOrBlank =
        (stat === null || stat === 0) && postValues.every((post) => post === null || post === 0)
      if (allZeroOrBlank) continue

      // 提升后实际战力填 0 或不填表示不改对应的 e；只有大于 0 的才视为填写
      const selected = CAL_METRICS.map((metric, index) => ({ metric, post: postValues[index] })).filter(
        ({ post }) => post !== null && post > 0,
      )
      if (stat === null || stat <= 0 || !selected.length) {
        result.incomplete.push(name)
        continue
      }

      if (!panel) panel = loadPanel()
      const base = Number(Number.isFinite(Number(panel?.bases?.[name])) ? panel.bases[name] : spec.base)
      if (!Number.isFinite(base) || base === 0) {
        result.invalid.push(name)
        continue
      }

      const amp = Number(Number.isFinite(Number(panel?.amps?.[name])) ? panel.amps[name] : spec.amp ?? 0)
      const factor = spec.denominator === 'current' ? 1 + amp / 100 : 1
      // 通过 eSource 指向本属性的其他属性，同步使用同一份 e / eDirect / eSummon
      const syncTargets = Object.entries(powerConfig.attributes || {})
        .filter(([target, targetSpec]) => target !== name && targetSpec?.eSource === name)
        .map(([target]) => target)
      for (const { metric, post } of selected) {
        const current = Number(metric.baseline(panel))
        if (!Number.isFinite(current) || current <= 0) {
          result.error = `无法计算 ${metric.param}：config/panel.yaml 缺少${metric.missing}，请先执行 #记录面板 或手动填写。`
          return result
        }
        const gain = post - current
        if (!Number.isFinite(gain) || gain <= 0) {
          result.invalid.push(name)
          break
        }
        const e = (gain * base * factor) / (current * stat)
        if (!Number.isFinite(e) || e < 0) {
          result.invalid.push(name)
          break
        }
        for (const target of [name, ...syncTargets]) {
          result.updates.push({ name: target, field: metric.param, value: roundE(e) })
        }
      }
    }
  } catch (err) {
    result.error = `读取面板或属性表失败：${err?.message || err}`
  }
  return result
}

/** 只替换 power.yaml 里对应属性的 e / eDirect / eSummon 数值，保留注释和其余内容 */
function writeCalibrationE(updates) {
  if (!updates?.length) return
  const file = Config.powerFile()
  const doc = YAML.parseDocument(fs.readFileSync(file, 'utf-8'))
  if (doc.errors?.length) throw new Error(`power.yaml 解析失败：${doc.errors[0].message}`)
  for (const { name, field, value } of updates) {
    if (!doc.hasIn(['attributes', name])) {
      throw new Error(`power.yaml 的 attributes.${name} 里找不到该属性`)
    }
    doc.setIn(['attributes', name, field], value)
  }
  fs.writeFileSync(file, doc.toString(), 'utf-8')
  invalidatePowerConfig()
}

/** 只保留正数输入；属性名排序，方便比较两次填写是否一致 */
function cleanCalibrationInputs(inputs = {}) {
  const out = {}
  for (const name of Object.keys(inputs || {}).sort()) {
    const entry = inputs[name]
    if (!entry || typeof entry !== 'object') continue
    const record = {}
    for (const key of CAL_INPUT_KEYS) {
      const value = Number(entry[key])
      if (Number.isFinite(value) && value > 0) record[key] = value
    }
    if (Object.keys(record).length) out[name] = record
  }
  return out
}

/** 读取锅巴校准页上次填写的输入；names 可限定只返回当前可校准属性 */
function readCalibrationInputs(names = null) {
  try {
    const file = Config.calibrationFile()
    if (!fs.existsSync(file)) return {}
    const parsed = YAML.parse(fs.readFileSync(file, 'utf-8')) || {}
    const raw = parsed.attributes && typeof parsed.attributes === 'object' ? parsed.attributes : {}
    const allowed = names ? new Set(names) : null
    const filtered = {}
    for (const [name, entry] of Object.entries(raw)) {
      if (allowed && !allowed.has(name)) continue
      filtered[name] = entry
    }
    return cleanCalibrationInputs(filtered)
  } catch (err) {
    globalThis.logger?.warn?.(`[latale-ocr] 读取校准输入失败：${err?.message || err}`)
    return {}
  }
}

/** 把锅巴表单里的校准输入整理成 { 属性名: { stat, power, direct, summon } } */
function calibrationInputsFromForm(data = {}, calibration = []) {
  const out = {}
  for (const { name } of calibration) {
    const code = encodeName(name)
    const entry = {}
    for (const [key, field] of CAL_INPUT_FIELDS) entry[key] = data[`${field}${code}`]
    out[name] = entry
  }
  return cleanCalibrationInputs(out)
}

/** 提交数据里是否包含校准页输入字段（权重页单独提交时可能没有） */
function hasCalibrationFormFields(data = {}) {
  const prefixes = CAL_INPUT_FIELDS.map(([, field]) => field)
  return Object.keys(data).some((key) => prefixes.some((prefix) => key.startsWith(prefix)))
}

/** 写回最近一次填写的校准输入，只保留正数，每次覆盖旧文件 */
function writeCalibrationInputs(inputs = {}) {
  const file = Config.calibrationFile()
  const clean = cleanCalibrationInputs(inputs)
  const header = [
    '# 属性校准页最近一次填写的输入（由锅巴配置页自动保存，只保留最新一份）',
    '# stat / power / direct / summon 分别对应 数值提升 / 提升后综合战力 / 提升后直接攻击 / 提升后召唤攻击',
    '',
  ].join('\n')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, header + YAML.stringify({ attributes: clean }), 'utf-8')
}

/** 写入评分里召唤攻击的权重到 config/config.yaml 的 rating.summonWeight */
function writeRatingSummonWeight(value) {
  const file = Config.configFile()
  if (!fs.existsSync(file)) Config.ensure()
  const doc = YAML.parseDocument(fs.readFileSync(file, 'utf-8'))
  if (doc.errors?.length) throw new Error(`config.yaml 解析失败：${doc.errors[0].message}`)
  doc.setIn(['rating', 'summonWeight'], value)
  fs.writeFileSync(file, doc.toString(), 'utf-8')
}

export function supportGuoba() {
  const sections = affixSections()
  const names = sections.flatMap((section) => section.names).filter(validName)
  const knownKeys = new Set(names.flatMap((name) => [name, `${name}%`]))

  const weightField = (field, label, placeholder) => ({
    field,
    label,
    // 权重除数字外还支持 /除数 的除算写法，所以用文本框而不是 InputNumber
    component: 'Input',
    componentProps: { placeholder },
  })

  const calibration = calibrationAttributes()
  const grouped = calibration.length > 0
  const schemas = []

  // 有校准页时用 SOFT_GROUP_BEGIN 分组，锅巴会把它们渲染成两个页签；
  // 没有可校准属性时保持原来的单页布局。
  if (grouped) {
    schemas.push({ component: 'SOFT_GROUP_BEGIN', label: '综合计算' })
  } else {
    schemas.push({
      component: 'Divider',
      label: '综合计算',
      componentProps: { orientation: 'left', plain: true },
    })
  }

  schemas.push({
    field: 'defaultWeight',
    label: '默认权重',
    bottomHelpMessage:
      '综合数值 = Σ(词条数值 × 权重)；支持数字（乘算）或 /除数（除算，如 /265.25）。没有单独配置的词条按这个值计算；同一个词条可以分别配「固定值」和「百分比」',
    component: 'Input',
    componentProps: { placeholder: '数字，或 /除数（如 /265.25）' },
  })
  schemas.push({
    field: FIELD_RATING_WEIGHT,
    label: '评分：召唤攻击权重（0-1）',
    bottomHelpMessage:
      '总评分 = 直接攻击评分 × (1 - 该值) + 召唤攻击评分 × 该值；0 = 只看直接攻击，1 = 只看召唤攻击',
    component: 'InputNumber',
    componentProps: { min: 0, max: 1, step: 0.05, precision: 4 },
  })

  for (const section of sections) {
    schemas.push({
      component: 'Divider',
      label: section.title,
      componentProps: { orientation: 'left', plain: true },
    })
    for (const name of section.names.filter(validName)) {
      schemas.push(
        weightField(
          `${FIELD_FIXED}${encodeName(name)}`,
          `${name} · 固定值`,
          '数字或 /除数（如 /265.25）；不填则使用默认权重',
        ),
      )
      schemas.push(
        weightField(
          `${FIELD_PERCENT}${encodeName(name)}`,
          `${name} · 百分比`,
          '数字或 /除数（如 /265.25）；不填则沿用固定值的权重',
        ),
      )
    }
  }

  schemas.push(
    {
      component: 'Divider',
      label: '其他词条',
      componentProps: { orientation: 'left', plain: true },
    },
    {
      field: 'extra',
      label: '额外权重',
      bottomHelpMessage:
        '词典里没有的词条写在这里，一行一个：词条名=权重；权重支持数字或 /除数（如 /265.25）；百分比写成 词条名%=权重',
      component: 'Input',
      componentProps: {
        type: 'textarea',
        rows: 5,
        placeholder: '例：\n某词条名=1.5\n某词条名%=0.2\n某词条名=/265.25',
      },
    },
  )

  if (grouped) {
    schemas.push({ component: 'SOFT_GROUP_BEGIN', label: '属性校准' })
    schemas.push({
      component: 'Divider',
      label: '当前战力（只读，来自 config/panel.yaml）',
      componentProps: { orientation: 'left', plain: true },
    })
    schemas.push(
      {
        field: FIELD_CURRENT_POWER,
        label: '当前综合战力',
        component: 'InputNumber',
        componentProps: { disabled: true, controls: false, placeholder: '面板中未记录' },
      },
      {
        field: FIELD_CURRENT_DIRECT,
        label: '当前直接攻击',
        component: 'InputNumber',
        componentProps: { disabled: true, controls: false, placeholder: '面板中未记录' },
      },
      {
        field: FIELD_CURRENT_SUMMON,
        label: '当前召唤攻击',
        component: 'InputNumber',
        componentProps: { disabled: true, controls: false, placeholder: '面板中未记录' },
      },
    )
    schemas.push({
      component: 'Divider',
      label: 'e 参数校准（填写数值提升后的实际战力，提升量由程序计算）',
      componentProps: { orientation: 'left', plain: true },
    })
    for (const { name } of calibration) {
      schemas.push({
        component: 'Divider',
        label: name,
        subLabel: name === '力魔' ? '全能会自动同步使用这里的数据' : undefined,
        componentProps: { orientation: 'left', plain: true },
      })
      schemas.push({
        field: `${FIELD_CAL_STAT}${encodeName(name)}`,
        label: '数值提升',
        component: 'InputNumber',
        componentProps: { min: 0, step: 1, precision: 6, placeholder: '本次测试中该属性的提升量' },
        bottomHelpMessage:
          '与下方「提升后」战力配合填写；请填实际战力而不是提升量，程序会按「填写值 − 当前战力」计算提升量；留空的项不改动',
      })
      schemas.push({
        field: `${FIELD_CAL_POWER}${encodeName(name)}`,
        label: '提升后综合战力',
        component: 'InputNumber',
        componentProps: { min: 0, step: 1, precision: 6, placeholder: '本次数值提升后的实际综合战力' },
      })
      schemas.push({
        field: `${FIELD_CAL_DIRECT}${encodeName(name)}`,
        label: '提升后直接攻击',
        component: 'InputNumber',
        componentProps: { min: 0, step: 1, precision: 6, placeholder: '本次数值提升后的实际直接攻击' },
      })
      schemas.push({
        field: `${FIELD_CAL_SUMMON}${encodeName(name)}`,
        label: '提升后召唤攻击',
        component: 'InputNumber',
        componentProps: { min: 0, step: 1, precision: 6, placeholder: '本次数值提升后的实际召唤攻击' },
      })
    }
  }

  return {
    pluginInfo: {
      name: 'my-plugin-latale-ocr',
      title: '装备截图识别',
      description:
        '识别游戏装备截图里的词条，同时计算综合数值、评分与综合 / 直接 / 召唤战力，并支持记录角色面板和校准三套 e 参数',
      author: '',
      link: '',
      isV3: true,
      isV2: false,
      showInMenu: 'auto',
      icon: 'mdi:image-text',
      iconColor: '#4f8cff',
    },
    configInfo: {
      schemas,
      getConfigData() {
        const { default: defaultWeight, weights } = readWeights()
        const extraNames = Object.keys(weights).filter((name) => validName(name) && !knownKeys.has(name))

        // 全部用扁平的、无点的字段名，避免不同版本表单库对 "a.b" 的解释差异
        const data = {
          defaultWeight,
          [FIELD_RATING_WEIGHT]: Config.ratingSummonWeight(),
          extra: extraNames.map((name) => `${name}=${weights[name]}`).join('\n'),
        }
        for (const [name, value] of Object.entries(weights)) {
          if (name.endsWith('%')) {
            const base = name.slice(0, -1)
            if (validName(base)) data[`${FIELD_PERCENT}${encodeName(base)}`] = value
          } else if (validName(name)) {
            data[`${FIELD_FIXED}${encodeName(name)}`] = value
          }
        }

        // 顶部只读展示当前面板的三项战力；校准输入读取上次保存的填写数据
        if (grouped) {
          try {
            const panel = loadPanel()
            const current = (value) => (Number.isFinite(value) ? value : null)
            data[FIELD_CURRENT_POWER] = current(panel?.power)
            data[FIELD_CURRENT_DIRECT] = current(panel?.directAttack)
            data[FIELD_CURRENT_SUMMON] = current(panel?.summonAttack)
          } catch (err) {
            globalThis.logger?.warn?.(`[latale-ocr] 读取当前战力失败：${err?.message || err}`)
            data[FIELD_CURRENT_POWER] = null
            data[FIELD_CURRENT_DIRECT] = null
            data[FIELD_CURRENT_SUMMON] = null
          }
        }
        const calibrationNames = calibration.map(({ name }) => name)
        const savedInputs = readCalibrationInputs(calibrationNames)
        for (const { name } of calibration) {
          const code = encodeName(name)
          const input = savedInputs[name] || {}
          data[`${FIELD_CAL_STAT}${code}`] = input.stat ?? null
          data[`${FIELD_CAL_POWER}${code}`] = input.power ?? null
          data[`${FIELD_CAL_DIRECT}${code}`] = input.direct ?? null
          data[`${FIELD_CAL_SUMMON}${code}`] = input.summon ?? null
        }
        return data
      },
      setConfigData(data, { Result }) {
        const input = data || {}

        // 评分权重：0-1；只有提交了且与当前值不同才写 config.yaml
        let ratingValue = null
        if (Object.prototype.hasOwnProperty.call(input, FIELD_RATING_WEIGHT)) {
          const raw = input[FIELD_RATING_WEIGHT]
          if (raw !== null && raw !== undefined && raw !== '') {
            const value = Number(raw)
            if (!Number.isFinite(value) || value < 0 || value > 1) {
              return Result.error('评分：召唤攻击权重必须是 0 到 1 之间的数字。')
            }
            if (value !== Config.ratingSummonWeight()) ratingValue = value
          }
        }
        const ratingChanged = ratingValue !== null

        // 权重页和校准页共用同一个表单：只提交当前页字段时，不要重写另一页的数据。
        // 判断依据：提交内容里有没有权重相关字段。
        const weightSubmitted = Object.keys(input).some(
          (key) =>
            key === 'defaultWeight' ||
            key === 'extra' ||
            key.startsWith(FIELD_FIXED) ||
            key.startsWith(FIELD_PERCENT) ||
            key.startsWith('weights.'),
        )

        let weightsPayload = null
        if (weightSubmitted) {
          // 默认权重只存在权重表里：页面没提交时沿用文件里的值，避免误清
          const submitted = input.defaultWeight ?? input['defaultWeight']
          let defaultWeight
          if (submitted === undefined || submitted === null || submitted === '') {
            defaultWeight = readWeights().default
          } else {
            defaultWeight = parseWeightValue(submitted)
            if (defaultWeight === null) {
              return Result.error(
                `默认权重格式无效：${String(submitted).trim()}；请填写数字或 /除数（如 /265.25）。`,
              )
            }
          }
          const weights = {}
          const invalidWeights = []

          /** 记录一个权重；空值表示「不单独配置」，直接跳过 */
          const push = (name, value) => {
            if (!validName(name)) return
            if (value === '' || value === null || value === undefined) return
            const parsed = parseWeightValue(value)
            if (parsed === null) {
              invalidWeights.push(`${name}=${String(value).trim()}`)
              return
            }
            weights[name] = parsed
          }

          for (const [key, value] of Object.entries(input)) {
            if (key.startsWith(FIELD_PERCENT)) {
              const name = decodeName(key.slice(FIELD_PERCENT.length))
              if (name) push(`${name}%`, value)
            } else if (key.startsWith(FIELD_FIXED)) {
              const name = decodeName(key.slice(FIELD_FIXED.length))
              if (name) push(name, value)
            } else if (key.startsWith('weights.')) {
              // 兼容旧版字段名（weights.词条名）
              push(key.slice('weights.'.length), value)
            }
          }

          // 额外权重：一行一个「名称=权重」
          for (const line of String(input.extra || '').split(/\r?\n/)) {
            const text = line.trim()
            if (!text || text.startsWith('#')) continue
            const index = text.lastIndexOf('=')
            if (index <= 0) continue
            push(text.slice(0, index).trim(), text.slice(index + 1).trim())
          }

          if (invalidWeights.length) {
            return Result.error(
              `以下权重格式无效：${invalidWeights.join('、')}；请填写数字或 /除数（如 /265.25）。`,
            )
          }

          weightsPayload = { defaultWeight, weights }
        }

        // 读取上次保存的校准输入，判断本次是否修改了校准输入。
        // 权重页单独提交时可能不含校准字段，此时不要清空或重算校准数据。
        const calibrationNames = calibration.map(({ name }) => name)
        const calibrationSubmitted = hasCalibrationFormFields(input)
        const savedInputs = calibrationSubmitted ? readCalibrationInputs(calibrationNames) : {}
        const submittedInputs = calibrationSubmitted ? calibrationInputsFromForm(input, calibration) : {}
        const calibrationInputsChanged =
          calibrationSubmitted && JSON.stringify(submittedInputs) !== JSON.stringify(savedInputs)

        // 只有校准输入发生变化时才重新计算 e；否则保存权重页时不会误改已有 e。
        // 有错就整体不保存，避免只更新一半。
        const calibrationResult = calibrationInputsChanged
          ? collectCalibrationUpdates(input)
          : { updates: [], incomplete: [], invalid: [] }
        if (calibrationResult.error) return Result.error(calibrationResult.error)

        const problems = []
        if (calibrationResult.incomplete.length) {
          problems.push(
            `以下属性缺少「数值提升」或没有填写任何「提升后」实际战力（综合 / 直接 / 召唤），请补全：${calibrationResult.incomplete.join('、')}`,
          )
        }
        if (calibrationResult.invalid.length) {
          problems.push(
            `以下属性的输入无效（数值提升需大于 0，填写的提升后实际战力必须大于当前战力，且当前面板里要有有效的基础值）：${calibrationResult.invalid.join('、')}`,
          )
        }
        if (problems.length) return Result.error(problems.join('；'))

        if (!weightsPayload && !calibrationInputsChanged && !ratingChanged) {
          return Result.error('没有可保存的改动：请先调整权重 / 评分权重，或填写要校准属性的「数值提升」和任意一项「提升后」实际战力（综合 / 直接 / 召唤）。')
        }

        try {
          const messages = []
          if (weightsPayload) {
            writeWeights(weightsPayload)
            messages.push('权重已保存')
          }
          if (ratingChanged) {
            writeRatingSummonWeight(ratingValue)
            messages.push(`评分权重已保存（召唤攻击 ${ratingValue}）`)
          }
          if (calibrationResult.updates.length) {
            writeCalibrationE(calibrationResult.updates)
            messages.push(
              `e 已更新：${calibrationResult.updates.map(({ name, field, value }) => `${name}.${field}=${value}`).join('、')}`,
            )
          }
          if (calibrationInputsChanged) {
            writeCalibrationInputs(submittedInputs)
            messages.push('校准输入已保存')
          }
          return Result.ok({}, messages.join('；'))
        } catch (err) {
          logger?.error(`[latale-ocr] 保存配置失败：${err?.message || err}`)
          return Result.error('保存失败，请查看日志')
        }
      },
    },
  }
}
