#!/usr/bin/env node
/**
 * 第 1 步（后半）：用人工标注评估当前识别效果
 *
 *   node plugins/my-plugin-latale-ocr/tools/evaluate.mjs [--dir plugins/my-plugin-latale-ocr/dataset]
 *
 * 输入：samples.json（dataset.mjs 生成）+ labels.json（review.html 导出）
 * 输出：终端摘要 + report.md（含每张图的 CER、词条字段准确率、字符混淆表）
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.join(__dirname, '..')

if (!global.logger) {
  global.logger = { info() {}, warn() {}, error: (...a) => console.error(...a) }
}

const { parseAffixLine } = await import('../components/Affix.js')

function parseArgs(argv) {
  const args = { dir: path.join(pluginRoot, 'dataset') }
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--dir') args.dir = path.resolve(argv[++i])
  return args
}

const args = parseArgs(process.argv.slice(2))
const samplesFile = path.join(args.dir, 'samples.json')
const labelsFile = path.join(args.dir, 'labels.json')

if (!fs.existsSync(samplesFile)) {
  console.error(`找不到 ${samplesFile}，先运行 dataset.mjs`)
  process.exit(1)
}
if (!fs.existsSync(labelsFile)) {
  console.error(`找不到 ${labelsFile}，先用浏览器打开 review.html 导出标注`)
  process.exit(1)
}

const { samples = [] } = JSON.parse(fs.readFileSync(samplesFile, 'utf-8'))
const labels = JSON.parse(fs.readFileSync(labelsFile, 'utf-8'))

const normalize = (text) =>
  String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/\u3000/g, '')

const toLines = (text) =>
  String(text ?? '')
    .split(/\r?\n/)
    .map((line) => normalize(line))
    .filter(Boolean)

/** 编辑距离 + 回溯，取得「原文 → 识别」的替换对 */
function align(truth, pred) {
  const n = truth.length
  const m = pred.length
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))
  for (let i = 0; i <= n; i++) dp[i][0] = i
  for (let j = 0; j <= m; j++) dp[0][j] = j
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = truth[i - 1] === pred[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  const pairs = []
  let i = n
  let j = m
  while (i > 0 && j > 0) {
    const cost = truth[i - 1] === pred[j - 1] ? 0 : 1
    if (dp[i][j] === dp[i - 1][j - 1] + cost) {
      if (cost === 1) pairs.push([truth[i - 1], pred[j - 1]])
      i--
      j--
    } else if (dp[i][j] === dp[i - 1][j] + 1) {
      pairs.push([truth[i - 1], '∅'])
      i--
    } else {
      pairs.push(['∅', pred[j - 1]])
      j--
    }
  }
  while (i > 0) pairs.push([truth[--i], '∅'])
  while (j > 0) pairs.push(['∅', pred[--j]])
  return { distance: dp[n][m], pairs }
}

const rows = []
const confusion = new Map()

for (const sample of samples) {
  const truth = labels[sample.id]
  if (truth === undefined) continue
  const truthText = normalize(truth)
  const predText = normalize(sample.text)
  if (!truthText) continue

  const { distance, pairs } = align(truthText, predText)
  for (const [from, to] of pairs) {
    const key = `${from}→${to}`
    confusion.set(key, (confusion.get(key) || 0) + 1)
  }

  // 行级：原文每一行在识别结果里都出现过才算对
  const truthLines = toLines(truth)
  const predLineSet = new Set(toLines(sample.text))
  const lineHits = truthLines.filter((line) => predLineSet.has(line)).length

  // 词条级：优先用词条模式的最终输出（含词典吸附与多尺度投票），没有则退回原文解析
  const truthAffix = truthLines.map((line) => parseAffixLine(line)).filter(Boolean)
  const predAffixSource = sample.affixText ? sample.affixText.split(/\r?\n/) : toLines(sample.text)
  const predAffix = predAffixSource.map((line) => parseAffixLine(line)).filter(Boolean)
  let affixName = 0
  let affixValue = 0
  let affixPercent = 0
  const mismatches = []
  truthAffix.forEach((truthItem, index) => {
    const predItem = predAffix[index]
    if (!predItem) {
      mismatches.push(`${truthItem.name}${truthItem.value || ''} → （漏识别）`)
      return
    }
    const nameOk = normalize(truthItem.name) === normalize(predItem.name)
    const valueOk = String(truthItem.value || '') === String(predItem.value || '')
    const percentOk = String(truthItem.bracket?.value ?? '') === String(predItem.bracket?.value ?? '')
    if (nameOk) affixName++
    if (valueOk) affixValue++
    if (percentOk) affixPercent++
    if (!nameOk || !valueOk || !percentOk) {
      const parts = []
      if (!nameOk) parts.push(`名「${truthItem.name}」→「${predItem.name}」`)
      if (!valueOk) parts.push(`值 ${truthItem.value || '∅'}→${predItem.value || '∅'}`)
      if (!percentOk) parts.push(`% ${truthItem.bracket?.value ?? '∅'}→${predItem.bracket?.value ?? '∅'}`)
      mismatches.push(`第${index + 1}条: ${parts.join('，')}`)
    }
  })

  rows.push({
    id: sample.id,
    name: sample.name,
    cer: distance / Math.max(1, truthText.length),
    distance,
    length: truthText.length,
    lineHits,
    lineTotal: truthLines.length,
    affix: { total: truthAffix.length, name: affixName, value: affixValue, percent: affixPercent },
    mismatches,
  })
}

if (!rows.length) {
  console.error('labels.json 里没有能和 samples.json 对上的条目')
  process.exit(1)
}

const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0)
const totalLines = rows.reduce((sum, row) => sum + row.lineTotal, 0)
const hitLines = rows.reduce((sum, row) => sum + row.lineHits, 0)
const affixTotal = rows.reduce((sum, row) => sum + row.affix.total, 0)
const affixSum = (key) => rows.reduce((sum, row) => sum + row.affix[key], 0)
const cer = avg(rows.map((row) => row.cer))

const pct = (num, den) => (den ? ((num / den) * 100).toFixed(1) + '%' : '—')

console.log(`样本数        ${rows.length}`)
console.log(`平均 CER      ${(cer * 100).toFixed(2)}%`)
console.log(`行准确率      ${pct(hitLines, totalLines)}   (${hitLines}/${totalLines})`)
if (affixTotal) {
  console.log(`词条名        ${pct(affixSum('name'), affixTotal)}`)
  console.log(`词条数值      ${pct(affixSum('value'), affixTotal)}`)
  console.log(`括号百分比    ${pct(affixSum('percent'), affixTotal)}`)
}

const worst = [...rows].sort((a, b) => b.cer - a.cer).slice(0, 5)
console.log('\n错误最多的 5 张：')
for (const row of worst) {
  console.log(`  ${row.cer === 0 ? '  ok ' : (row.cer * 100).toFixed(1).padStart(5) + '%'}  ${row.name}`)
}

const topConfusion = [...confusion.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)
if (topConfusion.length) {
  console.log('\n高频混淆（原文→识别）：')
  console.log('  ' + topConfusion.map(([pair, count]) => `${pair}×${count}`).join('  '))
}

const report = [
  '# my-plugin-latale-ocr 评估报告',
  '',
  `- 样本数：${rows.length}`,
  `- 平均 CER：${(cer * 100).toFixed(2)}%`,
  `- 行准确率：${pct(hitLines, totalLines)}（${hitLines}/${totalLines}）`,
  affixTotal
    ? `- 词条名称：${pct(affixSum('name'), affixTotal)}；数值：${pct(affixSum('value'), affixTotal)}；百分比：${pct(affixSum('percent'), affixTotal)}（共 ${affixTotal} 条）`
    : '- 样本里没有 Lv.x 词条行',
  '',
  '## 逐图结果',
  '',
  '| 文件 | CER | 行命中 | 词条 |',
  '| --- | --- | --- | --- |',
  ...rows.map(
    (row) =>
      `| ${row.name} | ${(row.cer * 100).toFixed(1)}% | ${row.lineHits}/${row.lineTotal} | ${row.affix.total ? `${row.affix.value}/${row.affix.total}` : '—'} |`,
  ),
  '',
  '## 高频混淆',
  '',
  topConfusion.length ? topConfusion.map(([pair, count]) => `- ${pair} × ${count}`).join('\n') : '- 无',
  '',
  '## 词条错例',
  '',
  ...[...new Set(rows.flatMap((row) => row.mismatches))].slice(0, 30).map((line) => `- ${line}`),
  '',
].join('\n')

const reportFile = path.join(args.dir, 'report.md')
fs.writeFileSync(reportFile, report, 'utf-8')
console.log(`\n报告已写入 ${reportFile}`)
process.exit(0)
