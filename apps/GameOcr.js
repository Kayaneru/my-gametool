import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import YAML from 'yaml'
import plugin from '../../../lib/plugins/plugin.js'
import Config from '../components/Config.js'
import { analyze } from '../components/Analyzer.js'
import { normalizeName } from '../components/Affix.js'
import { loadReinforce, pickDungeon, resolveGrowth, reinforceAffixes } from '../components/Reinforce.js'
import { decodeAny } from '../components/ImagePrep.js'
import { renderCompareSections } from '../components/ImageRender.js'
import { ensurePanel, loadPanel, loadPowerConfig, powerOf, toPowerLines } from '../components/Power.js'
import { formatPanelReport, recognizePanel, writePanelRecord } from '../components/Panel.js'

/* ================================================================== *
 * 指令表
 *
 * 所有指令都在这里：正则、处理函数、说明。
 *   综合计算 / 战力计算：识别词条 + 按权重求和，并同时给出战力（同一功能，两个指令别名）。
 *   记录面板：识别角色面板截图（能力值詳細資訊 + 額外詳細資訊），写入面板记录表。
 *   更新面板：目前只预留指令。
 * 格式参照 my-plugin：可选的 / 或 # 前缀。
 * 指令后面可以带副本名，例如「#综合计算 伊卡洛斯」，用于估算强化满数值。
 * ================================================================== */

const COMMANDS = [
  {
    title: '综合计算',
    desc: '识别词条并按权重求和，同时显示综合数值与装备提供的战斗力',
    fnc: 'score',
    reg: /^(?:\/|#)?综合计算(?:\s+\S.*)?$/,
  },
  {
    title: '战力计算',
    desc: '与「综合计算」相同（保留的指令别名）',
    fnc: 'score',
    reg: /^(?:\/|#)?战力计算(?:\s+\S.*)?$/,
  },
  {
    title: '记录面板',
    desc: '识别角色面板截图，写入面板记录表（战斗力 / 属性 / 额外详细资讯）',
    fnc: 'recordPanel',
    reg: /^(?:\/|#)?记录面板(?:\s+\S.*)?$/,
  },
  {
    title: '更新面板',
    desc: '（预留）更新角色面板记录表',
    fnc: 'updatePanel',
    reg: /^(?:\/|#)?更新面板(?:\s+\S.*)?$/,
  },
]

/** 综合计算 / 战力计算 是同一条指令的两种写法，副本名解析要同时认 */
const CALC_KEYWORDS = ['综合计算', '战力计算']

/** 从指令后面取出副本名（没有就返回空串） */
function dungeonHint(msg, keywords = CALC_KEYWORDS) {
  const list = Array.isArray(keywords) ? keywords : [keywords]
  const match = String(msg || '')
    .trim()
    .match(new RegExp(`^(?:\\/|#)?(?:${list.join('|')})\\s+(.+)$`))
  return match ? match[1].trim() : ''
}

const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_CHUNKS = 3

/** 配了副本但没匹配上时给一句提示 */
const NO_DUNGEON_TIP =
  '提示：没匹配到副本，可在指令后带副本名（如「#综合计算 伊卡洛斯」或「#战力计算 伊卡洛斯」），或在 config/reinforce.yaml 里配 defaultDungeon。'

export class GameOcr extends plugin {
  constructor() {
    super({
      name: 'my-plugin-latale-ocr',
      dsc: '装备/角色面板截图识别：词条 / 综合数值 / 战力计算 / 记录面板',
      event: 'message',
      priority: 3000,
      // log: false —— 正常处理不刷屏，只有出错才写日志
      rule: COMMANDS.map(({ reg, fnc, desc }) => ({ reg, fnc, desc, log: false })),
    })
  }

  /* ================================================================ *
   * 综合计算：综合数值 = Σ(词条数值 × 权重)
   * ================================================================ */

  async score(e) {
    const cfg = Config.get()
    if (!cfg.enable) return false

    const images = await this.collectImages(e)
    if (!images.length) {
      return this.reply(
        [
          '没有找到图片。',
          '',
          '用法：发送装备截图并附上「#综合计算」或「#战力计算」，或引用一张图片再发命令。',
        ].join('\n'),
      )
    }

    try {
      const { buffer } = await this.loadImage(images[0])
      const passes = cfg.affix?.fusion ? 4 : 2
      const analysis = await this.withTimeout(
        (signal) => analyze(buffer, cfg, { affix: true, signal }),
        Number(cfg.timeout || 60000) * passes,
      )

      if (!analysis.affixes.length) {
        return this.reply('没有识别到 Lv. 开头的词条行，无法计算。')
      }

      // 左右对比布局：左边查看的装备、右边身上的装备分别算一段；普通截图只有一件
      const sides = []
      if (analysis.comparison?.left?.affixes?.length) {
        sides.push({ ...analysis.comparison.left, label: '【目标装备】' })
      }
      if (analysis.comparison?.right?.affixes?.length) {
        sides.push({ ...analysis.comparison.right, label: '【身上装备】' })
      }
      if (!sides.length) {
        sides.push({
          affixes: analysis.affixes,
          title: analysis.title || '',
          glyphLines: analysis.glyph?.lines || [],
        })
      }

      const weights = loadWeights()
      const ratingSummonWeight = Config.ratingSummonWeight()
      // 战力属性表 / 面板；读取失败时降级为只返回综合数值
      let powerContext = null
      try {
        const powerConfig = loadPowerConfig()
        const panel = loadPanel()
        powerContext = { powerConfig, panel }
      } catch (err) {
        logger?.warn?.(`[latale-ocr] 战力表读取失败，本次只返回综合数值：${err?.message || err}`)
      }
      const rule = loadReinforce()
      const ctx = { weights, powerContext, rule, hint: dungeonHint(e.msg), ratingSummonWeight }

      const sections = []
      for (const side of sides) sections.push(await this.buildEquipmentSection(side, ctx))

      // 图片模式：所有装备区块一起渲染，共用同一套列宽，上下多件装备左对齐
      const renderSections = sections.map((section) => section.render)
      if (cfg.output?.image !== false && global.segment?.image && renderSections.every(Boolean)) {
        try {
          const image = await decodeAny(buffer)
          if (image) {
            const png = renderCompareSections({
              image,
              sections: renderSections,
              scale: cfg.output?.imageScale ?? 2,
            })
            if (png) return this.reply(global.segment.image(png))
          }
        } catch (err) {
          logger?.warn?.(`[latale-ocr] 生成对比图失败：${err?.message || err}`)
        }
      }

      const texts = sections.map((section) => section.text)
      if (sections.some((section) => section.noDungeon) && rule.dungeons.length) texts.push(NO_DUNGEON_TIP)
      return this.replyChunks(texts.join('\n\n'))
    } catch (err) {
      logger?.error(`[latale-ocr] 综合/战力计算出错：${err?.stack || err}`)
      return this.reply(`计算失败：${err?.message || err}`)
    }
  }

  /**
   * 计算一件装备：当前综合/战力，按需再算强化满。
   * @param {{affixes:object[], title?:string, glyphLines?:object[]}} side
   * @param {{weights:object,powerContext:object|null,rule:object,hint:string}} ctx
   * @returns {Promise<{render:object|null, text:string, noDungeon:boolean}>}
   */
  async buildEquipmentSection(side, ctx) {
    const { weights, powerContext, rule, hint, ratingSummonWeight } = ctx
    const { affixes } = side
    const title = side.title || ''
    const label = side.label || ''
    const withLabel = (text) => (label ? `${label}\n${text}` : text)
    const result = scoreAffixes(affixes, weights)
    const powerFor = (list) =>
      powerContext
        ? powerOf(
            toPowerLines(list, powerContext.powerConfig),
            powerContext.powerConfig,
            powerContext.panel,
            { summonWeight: ratingSummonWeight },
          )
        : null
    const currentPower = powerFor(affixes)
    const sideAnalysis = { affixes, glyph: { lines: side.glyphLines || [] }, title }
    const formula = (item) => (item.counted ? formulaText(item) : '无数值')
    const currentExtras = result.items.map((item, index) =>
      withPowerPrefix(formula(item), currentPower?.rows?.[index], Boolean(currentPower)),
    )
    const currentBody = result.items.map((item, index) =>
      affixLine(item, index, currentPower?.rows?.[index], Boolean(currentPower)),
    )

    const dungeon = pickDungeon(rule, { hint, title })
    if (!dungeon) {
      const pairs = this.buildPairs(sideAnalysis, { affixes, maxLevel: 0 }, { current: currentExtras, reinforced: [] })
      return {
        render: pairs
          ? {
              pairs,
              label,
              currentTotal: result.total,
              currentPower: currentPower?.total,
              currentPowerDirect: currentPower?.direct,
              currentPowerSummon: currentPower?.summon,
              currentScore: currentPower?.score,
              summonWeight: ratingSummonWeight,
              single: true,
              singleLabel: '当前',
            }
          : null,
        noDungeon: true,
        text: withLabel(
          [
            `识别到 ${result.count} 条词条，综合数值：${result.total}${powerSummary(currentPower)}`,
            '',
            ...currentBody,
          ].join('\n'),
        ),
      }
    }

    const target = resolveGrowth(dungeon, title)
    const full = reinforceAffixes(affixes, target)
    const fullResult = scoreAffixes(full.affixes, weights)
    const maxed = affixes.every((item) => (Number(item.level) || 0) >= full.maxLevel)
    const fullPower = maxed ? currentPower : powerFor(full.affixes)
    const extras = {
      current: currentExtras,
      reinforced: fullResult.items.map((item, index) =>
        withPowerPrefix(formula(item), fullPower?.rows?.[index], Boolean(fullPower)),
      ),
    }
    const totals = {
      currentTotal: result.total,
      reinforcedTotal: maxed ? undefined : fullResult.total,
      currentPower: currentPower?.total,
      currentPowerDirect: currentPower?.direct,
      currentPowerSummon: currentPower?.summon,
      currentScore: currentPower?.score,
      reinforcedPower: maxed ? undefined : fullPower?.total,
      reinforcedPowerDirect: maxed ? undefined : fullPower?.direct,
      reinforcedPowerSummon: maxed ? undefined : fullPower?.summon,
      reinforcedScore: maxed ? undefined : fullPower?.score,
      summonWeight: ratingSummonWeight,
    }
    const pairs = this.buildPairs(sideAnalysis, full, extras)
    const render = pairs ? { pairs, label, ...totals, single: maxed } : null
    const fullBody = fullResult.items.map((item, index) =>
      affixLine(item, index, fullPower?.rows?.[index], Boolean(fullPower)),
    )

    if (maxed) {
      return {
        render,
        noDungeon: false,
        text: withLabel(
          [
            `识别到 ${result.count} 条词条（${target.name}${target.label ? ` · ${target.label}` : ''} · 已满级 Lv.${full.maxLevel}）`,
            `综合数值：${result.total}${powerSummary(currentPower)}`,
            '',
            ...currentBody,
          ].join('\n'),
        ),
      }
    }

    return {
      render,
      noDungeon: false,
      text: withLabel(
        [
          `识别到 ${result.count} 条词条（${target.name}${target.label ? ` · ${target.label}` : ''} · 满级 Lv.${full.maxLevel}）`,
          `综合数值：当前 ${result.total}${powerSummary(currentPower)} → 强化满 ${fullResult.total}${powerSummary(fullPower)}`,
          '',
          '当前：',
          ...currentBody,
          '',
          '强化满：',
          ...fullBody,
        ].join('\n'),
      ),
    }
  }

  /* ================================================================ *
   * 记录面板：识别角色面板截图 → 写入 config/panel.yaml
   *
   * 识别逻辑在 components/Panel.js：用字形库读固定布局的两块面板
   * （能力值詳細資訊 / 額外詳細資訊），字段与取值规则按 面板.yaml：
   *   - 直接攻击 / 召唤攻击 / 命中率 / 贯穿力：两列取较大；
   *   - 力量 / 魔力 / ... / 属性力 / 怪物伤害：基础值 + 百分比；
   *   - 武器攻击力：两段范围分别取平均；
   *   - 暴击伤害 / 最小 / 最大 / 增加固定伤害：物理、魔法两组取较大那组；
   *   - 怪物支配力：两个数字分别是小怪支配力 / BOSS支配力。
   *
   * 写回时先完整写入 data/panel-record.yaml（记录表，本次没识别到的保留原值），
   * 再由记录表更新 config/panel.yaml 的 power / stats / attributes，供 #战力计算
   * 使用；表攻取武器攻击力 / 属性力中数值较大的那个，weights 等其它内容保持不变。
   * ================================================================ */

  async recordPanel(e) {
    const cfg = Config.get()
    if (!cfg.enable) return false

    const images = await this.collectImages(e)
    if (!images.length) {
      return this.reply(
        ['没有找到图片。', '', '用法：发送角色面板截图并附上「#记录面板」，或引用一张图片再发命令。'].join('\n'),
      )
    }

    try {
      const { buffer } = await this.loadImage(images[0])
      const result = await this.withTimeout(
        () => recognizePanel(buffer, cfg),
        Number(cfg.timeout || 60000),
      )

      if (!result.count) {
        return this.reply(
          result.error
            ? `没有识别到角色面板：${result.error}`
            : '没有识别到角色面板，请确认截图包含「能力值詳細資訊」/「額外詳細資訊」面板。',
        )
      }

      const saved = writePanelRecord(result, Config.panelFile(), Config.panelRecordFile())
      return this.replyChunks(formatPanelReport(result, saved))
    } catch (err) {
      logger?.error(`[latale-ocr] 记录面板出错：${err?.stack || err}`)
      return this.reply(`记录失败：${err?.message || err}`)
    }
  }

  async updatePanel(e) {
    if (!Config.get().enable) return false
    return this.panelPlaceholder('更新面板')
  }

  async panelPlaceholder(title) {
    if (!Config.get().enable) return false
    try {
      const file = ensurePanel()
      return this.reply(
        [
          `「${title}」指令目前仍为预留，暂未实现单独的自动更新流程。`,
          `面板记录表：${file}`,
          '要更新面板，请发送角色面板截图并附上「#记录面板」；识别到的字段会写入这张表。',
        ].join('\n'),
      )
    } catch (err) {
      logger?.error(`[latale-ocr] ${title}出错：${err?.stack || err}`)
      return this.reply(`${title}失败：${err?.message || err}`)
    }
  }

  /* ================================================================ *
   * 输出辅助
   * ================================================================ */

  /**
   * 组装「当前 / 强化满」两列的词条对；没有字形数据时返回 null（由调用方退回文字）。
   */
  buildPairs(analysis, full, extras = {}) {
    const lines = analysis.glyph?.lines
    if (!lines?.length) return null

    // 词条列表和字形行按顺序对应；优先按「数值」精确匹配，匹配不到再用顺序
    const lvLines = lines.filter((line) => /Lv\.[\d]/.test(line.text))
    const normalize = (text) => String(text).replace(/％/g, '%').replace(/\s/g, '')
    const pickLine = (item, index) => {
      const want = normalize(item.value || '')
      if (want.length > 1) {
        const hit = lvLines.find((line) => normalize(line.text).includes(want))
        if (hit) return hit
      }
      return lvLines[index] || null
    }

    return analysis.affixes.map((item, index) => {
      const reinforced = full.affixes[index] || item
      return {
        line: pickLine(item, index),
        current: item.text,
        reinforced: reinforced.text,
        currentExtra: extras.current?.[index] || '',
        reinforcedExtra: extras.reinforced?.[index] || '',
        bracketValue: reinforced.bracket?.value ?? null,
      }
    })
  }

  /** 按长度分条发送，避免超长消息被平台截断 */
  async replyChunks(text) {
    const limit = Config.get().output?.maxChars || 800
    const lines = String(text).split('\n')
    const chunks = []
    let current = ''
    for (const line of lines) {
      if (current && current.length + line.length + 1 > limit) {
        chunks.push(current)
        current = line
      } else {
        current = current ? `${current}\n${line}` : line
      }
    }
    if (current) chunks.push(current)

    if (chunks.length <= MAX_CHUNKS) {
      return Promise.all(chunks.map((chunk) => this.reply(chunk)))
    }
    const shown = chunks.slice(0, MAX_CHUNKS)
    shown[MAX_CHUNKS - 1] += '\n……（内容较长，后面的部分已省略）'
    return Promise.all(shown.map((chunk) => this.reply(chunk)))
  }

  /* ================================================================ *
   * 取图
   * ================================================================ */

  /** 收集本消息与引用消息里的图片地址 */
  async collectImages(e) {
    const list = []
    if (Array.isArray(e.img)) list.push(...e.img.filter(Boolean))

    if (!list.length && typeof e.getReply === 'function') {
      try {
        const msg = await e.getReply()
        for (const item of msg?.message || []) {
          if (item?.type === 'image') list.push(item.url || item.file)
        }
      } catch {
        /* 引用消息取不到时按无图处理 */
      }
    }
    return list.filter((item) => typeof item === 'string' && item.trim())
  }

  /** 把各种形式的图片地址变成 Buffer */
  async loadImage(source) {
    if (source.startsWith('base64://')) {
      return { buffer: Buffer.from(source.slice('base64://'.length), 'base64'), source: 'base64' }
    }

    if (/^https?:\/\//i.test(source)) {
      const res = await fetch(source, { signal: AbortSignal.timeout(20000) })
      if (!res.ok) throw new Error(`图片下载失败（HTTP ${res.status}）`)
      const buffer = Buffer.from(await res.arrayBuffer())
      if (buffer.length > MAX_IMAGE_BYTES) throw new Error('图片过大')
      return { buffer, source }
    }

    const file = source.replace(/^file:\/\//, '')
    if (await exists(file)) {
      const stat = await fs.stat(file)
      if (stat.size > MAX_IMAGE_BYTES) throw new Error('图片过大')
      return { buffer: await fs.readFile(file), source: file }
    }

    // 部分适配器只给到临时文件名，这里再兜底找一次
    const tmp = path.join(os.tmpdir(), path.basename(file))
    if (await exists(tmp)) return { buffer: await fs.readFile(tmp), source: tmp }

    throw new Error('图片地址无法读取')
  }

  /**
   * 给一次分析加超时
   *
   * 超时后不只是「让调用方先走」，还会 abort 掉底层任务：
   * OcrEngine 的队列是串行的，如果超时的任务继续跑完剩下的轮次，
   * 后面所有人的请求都会排在一个「已经没人等」的任务后面。
   *
   * @param {(signal:AbortSignal) => Promise<any>} run 接收取消信号的执行函数
   * @param {number} ms 超时毫秒数
   */
  withTimeout(run, ms) {
    const timeout = Number(ms) > 0 ? Number(ms) : 60000
    const controller = new AbortController()
    let timer
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // 先 abort 再 reject：让底层任务知道「已经没人等了」，
        // 否则它会继续跑完剩下的几轮 OCR，把串行队列堵给后面的人
        controller.abort()
        reject(new Error(`识别超时（${timeout}ms）`))
      }, timeout)
    })
    // 用 Promise.resolve().then 包一层：同步抛出的错误也能进 work，
    // 不会因为 race 还没建立而漏成 unhandledRejection
    const work = Promise.resolve().then(() => run(controller.signal))
    // 超时后 work 的 reject 不再有人等，这里兜住，避免 unhandledRejection 刷日志
    work.catch(() => {})
    return Promise.race([work, guard]).finally(() => clearTimeout(timer))
  }
}

/* ================================================================== *
 * 权重表（默认放在 config/weights.yaml）
 * ================================================================== */

const weightsFile = () => Config.weightsFile()

const DEFAULT_WEIGHTS = `# 词条权重表
#
# 综合数值 = Σ(每条词条的数值 × 该词条的权重)
#
# 同一个词条可能出固定值（+32183）也可能出百分比（+16%），两者可以分别配权重：
#   所有能力值: 1        # 固定值用这个
#   所有能力值%: 0.2     # 带 % 的用这个；没写就回落到上面那个
# 名字要和词条显示的一致（繁体）；没列出来的走 default。
#
# 数值取「+」后面的数字：+205 → 205，+8% → 8，+13801 → 13801。

default: 1

weights:
`

/** 首次运行生成权重表模板 */
function ensureWeights() {
  const file = weightsFile()
  if (fsSync.existsSync(file)) return file
  try {
    fsSync.mkdirSync(path.dirname(file), { recursive: true })
    fsSync.writeFileSync(file, DEFAULT_WEIGHTS, 'utf-8')
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 生成权重表失败：${err?.message || err}`)
  }
  return file
}

/**
 * 解析一项权重：
 * - 数字（0.00377）→ 乘算：数值 × 0.00377
 * - 以 / 开头（/265.25）→ 除算：数值 ÷ 265.25（适合权重很小的词条，显示更短）
 */
function parseWeight(raw) {
  if (typeof raw === 'string') {
    const match = raw.trim().match(/^[/÷]\s*(\d+(?:\.\d+)?)$/)
    if (match) {
      const num = Number(match[1])
      if (num > 0) return { op: 'div', n: num }
      return null
    }
  }
  const num = Number(raw)
  return Number.isFinite(num) ? { op: 'mul', n: num } : null
}

/** 读权重表：{ default, map: Map<归一化词条名, {op, n}> }；带 % 的键是百分比专用 */
function loadWeights() {
  // 默认权重只认权重表里的 default，config.yaml 不再重复配置
  const result = { default: { op: 'mul', n: 1 }, map: new Map() }
  try {
    const file = ensureWeights()
    if (!fsSync.existsSync(file)) return result
    const parsed = YAML.parse(fsSync.readFileSync(file, 'utf-8')) || {}
    const defaultWeight = parseWeight(parsed.default)
    if (defaultWeight) result.default = defaultWeight
    for (const [name, weight] of Object.entries(parsed.weights || {})) {
      const term = parseWeight(weight)
      if (term) result.map.set(normalizeName(name), term)
    }
  } catch (err) {
    logger?.warn?.(`[latale-ocr] 读取权重表失败：${err?.message || err}`)
  }
  return result
}

/**
 * 取某条词条的计算方式
 * - 带 % 的数值：先找「名称%」，再找「名称」，最后 default
 * - 固定值：只找「名称」，再 default
 * @returns {{op:'mul'|'div', n:number}}
 */
function weightOf(weights, name, isPercent) {
  const key = normalizeName(name)
  if (isPercent && weights.map.has(`${key}%`)) return weights.map.get(`${key}%`)
  if (weights.map.has(key)) return weights.map.get(key)
  return weights.default
}

/** 从「+205」「+8%」「-3」里取出数字 */
function numericValue(value) {
  const match = String(value ?? '').match(/-?\d+(?:\.\d+)?/)
  return match ? Number(match[0]) : null
}

/** 计算明细：数值×权重=贡献，或 数值÷除数=贡献；权重为 0 时不显示算式 */
function formulaText(item) {
  if (!item.counted) return '无数值'
  if (item.op !== 'div' && item.weight === 0) return ''
  return `${item.value}${item.op === 'div' ? '÷' : '×'}${item.weight}=${item.contribution}`
}

/** 输出行：词条 + 可选算式（算式前带该词条提供的综合 / 直接 / 召唤战力） */
function affixLine(item, index, powerRow, hasPower = false) {
  const extra = withPowerPrefix(formulaText(item), powerRow, hasPower)
  return `${index + 1}. ${item.text}${extra ? `   ${extra}` : ''}`
}

/** 综合数值 = Σ(词条数值 × 权重) 或 Σ(词条数值 ÷ 除数) */
function scoreAffixes(affixes, weights) {
  const items = []
  let total = 0
  let scored = 0
  const round2 = (num) => Math.round(num * 100) / 100

  for (const affix of affixes) {
    const value = numericValue(affix.value)
    const isPercent = String(affix.value ?? '').includes('%')
    const term = weightOf(weights, affix.name, isPercent)
    if (value === null) {
      items.push({ ...affix, value: null, weight: term.n, op: term.op, contribution: 0, counted: false })
      continue
    }
    const contribution = round2(term.op === 'div' ? value / term.n : value * term.n)
    total = round2(total + contribution)
    scored++
    items.push({ ...affix, value, weight: term.n, op: term.op, contribution, counted: true })
  }

  return { items, total, scored, count: affixes.length }
}

/** 战力数字：保留 1 位小数，整数不显示 .0 */
function powerNumber(value, empty = '—') {
  if (!Number.isFinite(value)) return empty
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** 评分数字：保留最多 2 位小数，整数/末尾 0 不显示 */
function scoreNumber(value, empty = '—') {
  if (!Number.isFinite(value)) return empty
  return String(Math.round(value * 100) / 100)
}

/** 汇总里的战力括号，例如（317680战力 230000直接 280000召唤 123.4评分）；没有战力结果时返回空串 */
function powerSummary(power) {
  if (!power) return ''
  const parts = []
  if (Number.isFinite(power.total)) parts.push(`${powerNumber(power.total)}战力`)
  if (Number.isFinite(power.direct)) parts.push(`${powerNumber(power.direct)}直接`)
  if (Number.isFinite(power.summon)) parts.push(`${powerNumber(power.summon)}召唤`)
  if (Number.isFinite(power.score)) parts.push(`${scoreNumber(power.score)}评分`)
  return parts.length ? `（${parts.join(' ')}）` : ''
}

/**
 * 在综合算式前加「（X战力 Y直接 Z召唤）」
 * - 战力表读取失败（hasPower = false）时保持原算式；
 * - 词条没有战力（三项都未计入 / 都为 0）时不显示，只保留综合算式，
 *   和综合数值里「权重为 0 不显示算式」的处理一致。
 */
function withPowerPrefix(formula, powerRow, hasPower = false) {
  if (!hasPower) return formula
  const total = Number.isFinite(powerRow?.power) ? powerRow.power : null
  const direct = Number.isFinite(powerRow?.powerDirect) ? powerRow.powerDirect : null
  const summon = Number.isFinite(powerRow?.powerSummon) ? powerRow.powerSummon : null
  if (![total, direct, summon].some((value) => value !== null && value !== 0)) return formula
  const parts = []
  if (total !== null) parts.push(`${powerNumber(total)}战力`)
  if (direct !== null) parts.push(`${powerNumber(direct)}直接`)
  if (summon !== null) parts.push(`${powerNumber(summon)}召唤`)
  if (Number.isFinite(powerRow?.score)) parts.push(`${scoreNumber(powerRow.score)}评分`)
  return `（${parts.join(' ')}）${formula}`
}

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

export default GameOcr
