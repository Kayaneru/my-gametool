#!/usr/bin/env node
/**
 * 收集「变体字形」：扫描一批截图，把字形库里没有、或只能模糊命中的位图聚类，
 * 打印出来供人工确认，然后追加到 resources/fontbank/variants.json。
 *
 *   node plugins/my-plugin-latale-ocr/tools/variants.mjs --dir plugins/my-plugin-latale-ocr/tools/screenshot
 *
 * 典型用途：游戏某些面板会把个别字渲染成和标准 MingLiU 位图不同的样子
 * （实测：`.` 变成 5×1 短横、`5` 比标准位图窄一列），补一条变体就能正确识别。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.join(__dirname, '..')

if (!global.logger) {
  global.logger = { info() {}, warn() {}, error: (...a) => console.error(...a) }
}

const { decodeAny } = await import('../components/ImagePrep.js')
const { loadBank, loadVariants, applyVariants, decodeImage } = await import('../components/GlyphBank.js')

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp'])

function parseArgs(argv) {
  const args = { dir: '', out: path.join(pluginRoot, 'dataset', 'variants.draft.json'), minCount: 2 }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (key === '--dir') args.dir = argv[++i]
    else if (key === '--out') args.out = path.resolve(argv[++i])
    else if (key === '--min-count') args.minCount = Number(argv[++i])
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
  console.error('用法: node plugins/my-plugin-latale-ocr/tools/variants.mjs --dir <截图目录> [--out variants.draft.json] [--min-count 2]')
  process.exit(1)
}

const bankDir = path.join(pluginRoot, 'resources', 'fontbank')
const variants = loadVariants(path.join(bankDir, 'variants.json'))
const banks = [
  loadBank(path.join(bankDir, 'mingliu-12px.bin')),
  loadBank(path.join(bankDir, 'mingliu-12px-bold.bin')),
]
  .filter(Boolean)
  .map((bank) => applyVariants(bank, variants))

const files = walk(path.resolve(args.dir)).sort()
console.log(`扫描 ${files.length} 张图片\n`)

const clusters = new Map()
for (const file of files) {
  const image = await decodeAny(fs.readFileSync(file))
  if (!image) continue
  const res = decodeImage(image, banks)
  if (!res.total || res.matched / res.total < 0.7) continue
  for (const line of res.lines) {
    line.glyphs.forEach((glyph, index) => {
      if (glyph.space || !glyph.rows) return
      if (glyph.exact) return // 精确命中的不需要管
      const key = `${glyph.w}x${glyph.h}:${Buffer.from(glyph.rows).toString('base64')}`
      const item = clusters.get(key) || {
        w: glyph.w,
        h: glyph.h,
        rows: Buffer.from(glyph.rows).toString('base64'),
        count: 0,
        matched: glyph.ch,
        ctx: [],
      }
      item.count++
      if (item.ctx.length < 3) {
        const around = line.glyphs
          .slice(Math.max(0, index - 6), index + 4)
          .map((g) => g.ch ?? '□')
          .join('')
        item.ctx.push(`${path.basename(file)}: ${around}`)
      }
      clusters.set(key, item)
    })
  }
}

const list = [...clusters.values()].sort((a, b) => b.count - a.count)
const interesting = list.filter((item) => item.count >= args.minCount)

console.log(`可疑位图 ${list.length} 种，其中出现 ≥${args.minCount} 次的有 ${interesting.length} 种\n`)
for (const item of interesting.slice(0, 30)) {
  console.log(`--- ${item.w}x${item.h} ×${item.count}  当前命中=${JSON.stringify(item.matched)}`)
  console.log(`    ${item.ctx[0] || ''}`)
  const rows = Buffer.from(item.rows, 'base64')
  for (let y = 0; y < item.h; y++) {
    const bits = rows[y * 2] | (rows[y * 2 + 1] << 8)
    let line = ''
    for (let x = 0; x < item.w; x++) line += (bits >> (15 - x)) & 1 ? '#' : '.'
    console.log('    ' + line)
  }
  console.log('')
}

fs.mkdirSync(path.dirname(args.out), { recursive: true })
fs.writeFileSync(
  args.out,
  JSON.stringify(
    interesting.map((item) => ({
      w: item.w,
      h: item.h,
      count: item.count,
      matched: item.matched,
      ctx: item.ctx,
      bits: item.rows,
      ch: '',
    })),
    null,
    1,
  ),
)
console.log(`草稿已写入 ${args.out}`)
console.log('把确认后的条目填上 ch，追加到 resources/fontbank/variants.json 即可生效')
