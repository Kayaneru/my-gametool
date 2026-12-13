#!/usr/bin/env node
/**
 * 第 1 步：把一批截图变成「可标注 + 可评估」的数据集
 *
 *   node plugins/my-plugin-latale-ocr/tools/dataset.mjs --dir ./截图目录
 *
 * 产物（默认放在 plugins/my-plugin-latale-ocr/dataset/）：
 *   samples.json  每张图的识别结果与图片信息（评估用）
 *   review.html   浏览器里逐张核对、修改后一键导出 labels.json
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.join(__dirname, '..')

if (!global.logger) {
  global.logger = { info() {}, warn() {}, error: (...a) => console.error(...a) }
}

const { analyze } = await import('../components/Analyzer.js')
const { toText } = await import('../components/TextCleaner.js')
const Config = (await import('../components/Config.js')).default

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp'])

function parseArgs(argv) {
  const args = { dir: '', out: path.join(pluginRoot, 'dataset'), lang: '', psm: 0, preview: true, affix: true }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (key === '--dir') args.dir = argv[++i]
    else if (key === '--out') args.out = path.resolve(argv[++i])
    else if (key === '--lang') args.lang = argv[++i]
    else if (key === '--psm') args.psm = Number(argv[++i])
    else if (key === '--no-preview') args.preview = false
    else if (key === '--no-affix') args.affix = false
  }
  return args
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      walk(full, out)
    } else if (IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) {
      out.push(full)
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (!args.dir || !fs.existsSync(args.dir)) {
  console.error('用法: node plugins/my-plugin-latale-ocr/tools/dataset.mjs --dir <截图目录> [--out dataset] [--lang chi_tra] [--psm 6]')
  process.exit(1)
}

const cfg = Config.get()
const lang = args.lang || cfg.lang || 'chi_tra'
const psm = args.psm || cfg.psm || 6
const runCfg = { ...cfg, lang, psm }

const files = walk(path.resolve(args.dir)).sort()
if (!files.length) {
  console.error(`目录里没有找到图片: ${args.dir}`)
  process.exit(1)
}

fs.mkdirSync(args.out, { recursive: true })
console.log(`共 ${files.length} 张图片，语言 ${lang}，PSM ${psm}\n`)

const samples = []
for (const [index, file] of files.entries()) {
  const started = Date.now()
  try {
    const buffer = fs.readFileSync(file)
    const res = await analyze(buffer, runCfg, { affix: args.affix })
    const id = `${String(index + 1).padStart(3, '0')}-${path.basename(file)}`
    samples.push({
      id,
      file,
      name: path.basename(file),
      size: buffer.length,
      scale: res.prep.scale || 1,
      changed: !!res.prep.changed,
      text: toText(res.lines),
      affixText: res.affixes.map((item) => item.text).join('\n'),
      affix: res.affixes.map((item) => ({
        level: item.level,
        name: item.name,
        value: item.value,
        percent: item.bracket?.value ?? null,
        uncertain: !!item.uncertain,
      })),
      lines: (res.main.lines || []).map((line) => ({ text: line.text.trim(), confidence: line.confidence })),
    })
    console.log(
      `[${String(index + 1).padStart(2)}/${files.length}] ${path.basename(file)}  ${Date.now() - started}ms  ` +
        `${res.lines.length} 行 / ${res.affixes.length} 条词条`,
    )
  } catch (err) {
    console.error(`[失败] ${file}: ${err.message}`)
  }
}

fs.writeFileSync(path.join(args.out, 'samples.json'), JSON.stringify({ lang, psm, samples }, null, 1), 'utf-8')
console.log(`\n已写入 ${path.join(args.out, 'samples.json')}`)

if (args.preview) {
  const html = renderReview(samples)
  const file = path.join(args.out, 'review.html')
  fs.writeFileSync(file, html, 'utf-8')
  console.log(`校对页面: ${file}`)
  console.log('用浏览器打开它，逐张核对文字，改完点「导出标注」，把 labels.json 存到同一目录，再运行 evaluate.mjs')
}

await import('../components/OcrEngine.js').then((m) => m.terminateAll())
process.exit(0)

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])
}

function renderReview(items) {
  const cards = items
    .map((item) => {
      const base64 = fs.readFileSync(item.file).toString('base64')
      const ext = path.extname(item.file).slice(1).toLowerCase()
      return `<section class="card" data-id="${escapeHtml(item.id)}">
  <header><b>${escapeHtml(item.name)}</b><span class="meta">${item.scale.toFixed(2)}x · ${item.lines.length} 行</span></header>
  <div class="body">
    <img src="data:image/${ext};base64,${base64}" alt="">
    <textarea spellcheck="false">${escapeHtml(item.text)}</textarea>
  </div>
</section>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>my-plugin-latale-ocr 标注校对</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.6 system-ui, sans-serif; margin: 0; padding: 16px 20px 80px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .tip { opacity: .7; margin-bottom: 16px; }
  .bar { position: fixed; left: 0; right: 0; bottom: 0; display: flex; gap: 12px; align-items: center;
         padding: 10px 20px; background: #1f2430; color: #fff; }
  .bar button { padding: 6px 14px; border-radius: 6px; border: 0; cursor: pointer; background: #3b82f6; color: #fff; }
  .bar button.ghost { background: #4b5563; }
  .card { border: 1px solid #8883; border-radius: 10px; margin-bottom: 14px; overflow: hidden; }
  .card header { display: flex; justify-content: space-between; padding: 6px 10px; background: #8881; }
  .card header .meta { opacity: .65; font-size: 12px; }
  .body { display: flex; gap: 12px; padding: 10px; align-items: flex-start; }
  .body img { max-width: 320px; max-height: 320px; image-rendering: pixelated; border: 1px solid #8884; border-radius: 6px; }
  .body textarea { flex: 1; min-height: 220px; font: 13px/1.5 ui-monospace, monospace; padding: 8px;
                   border: 1px solid #8886; border-radius: 6px; resize: vertical; }
  .card.done { border-color: #22c55e88; }
</style>
<h1>my-plugin-latale-ocr 标注校对</h1>
<div class="tip">
  每张图下面的文本框已经填好「机器识别结果」。你只需要把错的字改成截图里的原文，改完点右下角「导出标注」，
  把生成的 <code>labels.json</code> 放到 dataset 目录，然后运行 <code>evaluate.mjs</code>。
</div>
${cards}
<div class="bar">
  <strong id="progress">0 / ${items.length}</strong>
  <button id="export">导出标注 labels.json</button>
  <button class="ghost" id="reset">清空本地缓存</button>
  <span class="tip" style="margin:0;color:#cbd5e1">修改会实时存进浏览器本地缓存，刷新不丢</span>
</div>
<script>
const KEY = 'my-plugin-latale-ocr-labels-v1'
const store = JSON.parse(localStorage.getItem(KEY) || '{}')
const cards = [...document.querySelectorAll('.card')]
const progress = document.getElementById('progress')

function refresh() {
  let done = 0
  for (const card of cards) {
    const id = card.dataset.id
    const area = card.querySelector('textarea')
    if (store[id] !== undefined && store[id] !== area.defaultValue) done++
    card.classList.toggle('done', store[id] !== undefined && store[id] !== area.defaultValue)
  }
  progress.textContent = done + ' / ' + cards.length + ' 已修改'
}

for (const card of cards) {
  const id = card.dataset.id
  const area = card.querySelector('textarea')
  if (store[id] !== undefined) area.value = store[id]
  area.addEventListener('input', () => { store[id] = area.value; localStorage.setItem(KEY, JSON.stringify(store)); refresh() })
}
refresh()

document.getElementById('reset').onclick = () => {
  localStorage.removeItem(KEY)
  location.reload()
}

document.getElementById('export').onclick = async () => {
  const labels = {}
  for (const card of cards) labels[card.dataset.id] = card.querySelector('textarea').value
  const text = JSON.stringify(labels, null, 1)
  const blob = new Blob([text], { type: 'application/json' })
  try {
    if (window.showSaveFilePicker) {
      const handle = await window.showSaveFilePicker({ suggestedName: 'labels.json', types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }] })
      const writable = await handle.createWritable()
      await writable.write(blob)
      await writable.close()
      return
    }
  } catch (err) { /* 用户取消或被浏览器拒绝，退回下载 */ }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'labels.json'
  a.click()
}
</script>
</html>`
}
