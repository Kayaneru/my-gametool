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

/** 已入队但尚未结束的任务数（含正在跑的那一个），用于背压 */
let inflight = 0

/**
 * 排队上限
 *
 * 正常情况下一次识别只要 1~4 秒，队列不会堆积。但低配机器 + 多用户同时发图时，
 * 无上限的队列会让后来的人等上几分钟——快速失败比让人干等更体面。
 */
const MAX_INFLIGHT = 8

/* ------------------------------------------------------------------ *
 * 取消
 *
 * tesseract.js 没有中断推理的接口，已经开跑的那一轮没法真正掐掉；
 * 但可以在「轮到本任务时」和「每一轮之间」检查取消标记，
 * 让那些已经超时、没人再等的请求不再推进后续轮次。
 * ------------------------------------------------------------------ */

/** 任务被调用方取消（通常是超时）时抛出，用来和「识别失败」区分 */
export class OcrCancelled extends Error {
  constructor(message = '识别已取消') {
    super(message)
    this.name = 'OcrCancelled'
    this.cancelled = true
  }
}

export function isCancelled(err) {
  return err instanceof OcrCancelled || err?.cancelled === true
}

/** 多轮识别之间调用：已取消就立刻退出，不再浪费一次 WASM 推理 */
export function assertNotCancelled(signal, message) {
  if (signal?.aborted) throw new OcrCancelled(message)
}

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
 * @param {{lang?:string, psm?:number, detail?:boolean, signal?:AbortSignal}} options
 *   detail=true 时额外返回每行置信度；signal 被 abort 后，尚未开始的任务会直接跳过
 * @returns {Promise<{text:string, lines:{text:string,confidence:number}[], elapsed:number}>}
 */
export async function recognize(buffer, options = {}) {
  const lang = options.lang || Config.get().lang || 'chi_tra'
  const psm = String(options.psm ?? Config.get().psm ?? 6)
  const signal = options.signal

  // 排队前就已经取消的，连队列都不进
  assertNotCancelled(signal)
  if (inflight >= MAX_INFLIGHT) {
    throw new Error(`识别队列已满（${inflight} 个任务在排队），请稍后再发`)
  }

  inflight++
  const task = queue
    .then(async () => {
      // 排队期间被取消：跳过，不再占用一次完整的 WASM 推理
      assertNotCancelled(signal)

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
    .finally(() => {
      inflight--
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
