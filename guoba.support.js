import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import Config from './components/Config.js'
import { dictionaryFile } from './components/Affix.js'

/**
 * 锅巴（Guoba-Plugin）配置页支持
 *
 * 只暴露「综合计算」相关的配置：默认权重 + 每个词条的权重（固定值 / 百分比各一个）。
 * 词条清单来自 resources/affix/affix.txt，权重存 config/weights.yaml。
 *
 * 注意：表单字段名统一用「w_ / wp_ + base64url(词条名)」这种纯 ASCII、无点的形式。
 * 因为不同版本的锅巴/表单库对 "a.b" 这种带点字段名的解释不一致（有的按整串当 key，
 * 有的按路径拆分），用点位名会出现「文件里有值、面板上却是空白」的问题。
 */

const FIELD_FIXED = 'w_' // 固定值
const FIELD_PERCENT = 'wp_' // 带 % 的权重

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

/** 读取当前的权重表 */
function readWeights() {
  try {
    const file = weightsPath()
    if (!fs.existsSync(file)) return { default: 1, weights: {} }
    const parsed = YAML.parse(fs.readFileSync(file, 'utf-8')) || {}
    const weights = {}
    for (const [name, value] of Object.entries(parsed.weights || {})) {
      const num = Number(value)
      if (Number.isFinite(num)) weights[name] = num
    }
    const fallback = Number(parsed.default)
    return { default: Number.isFinite(fallback) ? fallback : 1, weights }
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
    '',
  ].join('\n')
  const body = YAML.stringify({ default: defaultWeight, weights })
  fs.mkdirSync(path.dirname(weightsPath()), { recursive: true })
  fs.writeFileSync(weightsPath(), header + body, 'utf-8')
}

/** 名称里不能带点/换行（写进 YAML 和字段名都要干净） */
const validName = (name) => !!name && !name.includes('.') && !name.includes('\n')

export function supportGuoba() {
  const sections = affixSections()
  const names = sections.flatMap((section) => section.names).filter(validName)
  const knownKeys = new Set(names.flatMap((name) => [name, `${name}%`]))

  const weightField = (field, label, placeholder) => ({
    field,
    label,
    component: 'InputNumber',
    componentProps: { min: 0, step: 0.1, precision: 6, placeholder },
  })

  const schemas = [
    {
      component: 'Divider',
      label: '综合计算',
      componentProps: { orientation: 'left', plain: true },
    },
    {
      field: 'defaultWeight',
      label: '默认权重',
      bottomHelpMessage:
        '综合数值 = Σ(词条数值 × 权重)；没有单独配置的词条按这个值计算。同一个词条可以分别配「固定值」和「百分比」',
      component: 'InputNumber',
      componentProps: { min: 0, step: 0.1, precision: 6 },
    },
  ]

  for (const section of sections) {
    schemas.push({
      component: 'Divider',
      label: section.title,
      componentProps: { orientation: 'left', plain: true },
    })
    for (const name of section.names.filter(validName)) {
      schemas.push(weightField(`${FIELD_FIXED}${encodeName(name)}`, `${name} · 固定值`, '不填则使用默认权重'))
      schemas.push(weightField(`${FIELD_PERCENT}${encodeName(name)}`, `${name} · 百分比`, '不填则沿用固定值的权重'))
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
      bottomHelpMessage: '词典里没有的词条写在这里，一行一个：词条名=权重；百分比写成 词条名%=权重',
      component: 'Input',
      componentProps: {
        type: 'textarea',
        rows: 5,
        placeholder: '例：\n某词条名=1.5\n某词条名%=0.2',
      },
    },
  )

  return {
    pluginInfo: {
      name: 'my-plugin-latale-ocr',
      title: '装备截图识别',
      description: '识别游戏装备截图里的词条，并按权重计算综合数值',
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
        return data
      },
      setConfigData(data, { Result }) {
        // 默认权重只存在权重表里：页面没提交时沿用文件里的值，避免误清
        const submitted = data.defaultWeight ?? data['defaultWeight']
        const fallbackDefault = submitted === undefined || submitted === null || submitted === '' ? readWeights().default : Number(submitted)
        const defaultWeight = Number.isFinite(fallbackDefault) ? fallbackDefault : 1
        const weights = {}

        /** 记录一个权重；空值表示「不单独配置」，直接跳过 */
        const push = (name, value) => {
          if (!validName(name)) return
          if (value === '' || value === null || value === undefined) return
          const num = Number(value)
          if (Number.isFinite(num)) weights[name] = num
        }

        for (const [key, value] of Object.entries(data || {})) {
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
        for (const line of String(data.extra || '').split(/\r?\n/)) {
          const text = line.trim()
          if (!text || text.startsWith('#')) continue
          const index = text.lastIndexOf('=')
          if (index <= 0) continue
          push(text.slice(0, index).trim(), text.slice(index + 1).trim())
        }

        try {
          writeWeights({ defaultWeight, weights })
          return Result.ok({}, '保存成功~')
        } catch (err) {
          logger?.error(`[latale-ocr] 保存权重失败：${err?.message || err}`)
          return Result.error('保存失败，请查看日志')
        }
      },
    },
  }
}
