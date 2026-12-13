import fs from 'node:fs'
import path from 'node:path'
import Config from './Config.js'
import { pluginRoot } from '../model/path.js'

/**
 * Tesseract 引擎封装（tesseract.js，纯 WASM，离线可用）
 *
 * - 每个语言组合只保留一个常驻 worker，避免每次识别都重新加载 30MB+ 模型
 * - 识别请求串行排队：WASM 单实例并发识别反而更慢，低配机器容易 OOM
 * - 语言包从插件 resources/tessdata 读取，不依赖任何网络下载
 *
 * 注意：tesseract.js 是「OCR 兜底通道」，字形库通道不需要它。
 * 所以这里懒加载——没装依赖时插件照常跑，只有真正要用 OCR 时才报错。
 */

let tesseract = null

async function loadTesseract() {
  if (tesseract) return tesseract
  try {
    tesseract = await import('tesseract.js')
    return tesseract
  } catch (err) {
    throw new Error(
      `OCR 兜底通道不可用（${err?.message || err}）；需要时在插件目录执行 pnpm add tesseract.js`,
    )
  }
}

/** lang -> Promise<worker> */
const workers = new Map()

/** lang -> 当前 worker 的 psm，避免无谓地重复 setParameters */
const workerPsm = new Map()

/** 所有识别串行执行 */
let queue = Promise.resolve()

function tessdataDir() {
  const configured = Config.get().tessdata
  if (!configured) return path.join(pluginRoot, 'resources', 'tessdata')
  if (path.isAbsolute(configured)) return configured
  // 相对路径先按插件目录解析，找不到再按仓库根目录解析
  const inPlugin = path.resolve(pluginRoot, configured)
  return fs.existsSync(inPlugin) ? inPlugin : path.resolve(process.cwd(), configured)
}

function checkLangs(lang, dir) {
  const missing = lang
    .split('+')
    .filter((item) => !fs.existsSync(path.join(dir, `${item}.traineddata`)))
  if (missing.length) {
    throw new Error(`缺少语言包 ${missing.join('、')}（应该放在 ${dir}）`)
  }
}

async function createEngine(lang) {
  const dir = tessdataDir()
  checkLangs(lang, dir)

  const { createWorker } = await loadTesseract()
  const psm = String(Config.get().psm ?? 6)
  const worker = await createWorker(lang.split('+'), 1, {
    langPath: dir,
    gzip: false,
    cacheMethod: 'none',
  })
  await worker.setParameters({
    tessedit_pageseg_mode: psm,
    preserve_interword_spaces: '1',
  })
  workerPsm.set(lang, psm)
  logger?.debug?.(`[latale-ocr] OCR 引擎已就绪（${lang}）`)
  return worker
}

function getWorker(lang) {
  if (!workers.has(lang)) {
    const promise = createEngine(lang).catch((err) => {
      workers.delete(lang)
      workerPsm.delete(lang)
      throw err
    })
    workers.set(lang, promise)
  }
  return workers.get(lang)
}

/**
 * 识别一张图片
 * @param {Buffer} buffer 图片二进制
 * @param {{lang?:string, psm?:number, detail?:boolean}} options detail=true 时额外返回每行置信度
 * @returns {Promise<{text:string, lines:{text:string,confidence:number}[], elapsed:number}>}
 */
export async function recognize(buffer, options = {}) {
  const lang = options.lang || Config.get().lang || 'chi_tra'
  const psm = String(options.psm ?? Config.get().psm ?? 6)

  const task = queue.then(async () => {
    const started = Date.now()
    const worker = await getWorker(lang)
    if (workerPsm.get(lang) !== psm) {
      await worker.setParameters({
        tessedit_pageseg_mode: psm,
        preserve_interword_spaces: '1',
      })
      workerPsm.set(lang, psm)
    }
    const output = options.detail ? { text: true, blocks: true } : { text: true }
    const { data } = await worker.recognize(buffer, {}, output)
    return {
      text: data.text || '',
      lines: (data.blocks || [])
        .flatMap((block) => block.paragraphs || [])
        .flatMap((para) => para.lines || [])
        .map((line) => ({
          text: line.text || '',
          confidence: Math.round(line.confidence ?? 0),
          bbox: line.bbox || null,
        }))
        .filter((line) => line.text.trim()),
      elapsed: Date.now() - started,
    }
  })

  // 无论成功失败都要把队列放行，否则一次报错会卡死后续请求
  queue = task.catch(() => {})
  return task
}

/** 进程退出时释放 WASM 实例 */
export async function terminateAll() {
  const all = [...workers.values()]
  workers.clear()
  await Promise.allSettled(
    all.map(async (promise) => {
      try {
        const worker = await promise
        await worker.terminate()
      } catch {
        /* 初始化失败的 worker 无需释放 */
      }
    }),
  )
}

process.once('exit', () => {
  for (const promise of workers.values()) promise.then((worker) => worker.terminate?.()).catch(() => {})
  workers.clear()
})
