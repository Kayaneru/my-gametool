import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { pluginRoot, rootPath } from '../model/path.js'

const defaultConfig = {
  enable: true,
  lang: 'chi_tra',
  tessdata: '',
  psm: 6,
  timeout: 60000,
  preprocess: {
    enable: true,
    targetWidth: 640,
    maxScale: 3,
    padding: 24,
  },
  output: {
    maxChars: 800,
    // 是否把「当前 / 强化满」的对比结果画成图片发送；false 则用文字
    image: true,
    // 出图放大倍数（整数，1 = 原始点阵大小）
    imageScale: 2,
  },
  glyph: {
    enable: true,
    dir: 'resources/fontbank',
    minCoverage: 0.7,
    minLineRatio: 0.98,
    // 含 Lv. 的行放宽一点：行首常带小图标/格子残影，差几个字符也不该整行丢掉
    minAffixLineRatio: 0.5,
    // 截图带了面板外的 UI 时，自动找「文字面板」区域再识别
    autoCrop: true,
  },
  ocr: {
    // 字形库认不出时是否回落到 OCR。默认关闭：OCR 精度差，宁可提示没认出。
    // 需要先在插件目录装 tesseract.js。
    enable: false,
  },
  affix: {
    enable: true,
    dictionary: 'resources/affix/affix.txt',
    maxDistance: 2,
    percentLimit: 100,
    dualPass: true,
    fusion: true,
    // 左右对比布局时只看哪一侧：left / right / both
    compareSide: 'left',
    // 同一块面板里 Lv. 行左边缘的允许偏差（像素），超过就算另一块面板
    compareGap: 24,
  },
  score: {
    // 权重表路径；表里的 default 就是默认权重，不再在 config.yaml 里重复配置
    weights: 'config/weights.yaml',
  },
}

/** 深合并：数组整体替换，对象递归，其余直接覆盖 */
function merge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra ?? base
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null) continue
    const prev = out[key]
    out[key] =
      prev && typeof prev === 'object' && !Array.isArray(prev) && typeof value === 'object' && !Array.isArray(value)
        ? merge(prev, value)
        : value
  }
  return out
}

class Config {
  constructor() {
    this.file = path.join(pluginRoot, 'config', 'config.yaml')
    this.cache = null
    this.mtime = 0
  }

  /** 读取配置，文件缺失时回落到默认值并自动生成一份 */
  get() {
    try {
      if (fs.existsSync(this.file)) {
        const stat = fs.statSync(this.file)
        if (this.cache && stat.mtimeMs === this.mtime) return this.cache
        const parsed = YAML.parse(fs.readFileSync(this.file, 'utf-8')) || {}
        this.cache = merge(defaultConfig, parsed)
        this.mtime = stat.mtimeMs
        return this.cache
      }
      this.ensure()
    } catch (err) {
      logger?.error(`[latale-ocr] 读取配置失败：${err}`)
    }
    return merge(defaultConfig, {})
  }

  /** 首次运行生成配置文件，方便用户按需修改 */
  ensure() {
    if (fs.existsSync(this.file)) return
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, YAML.stringify(defaultConfig), 'utf-8')
    } catch (err) {
      logger?.error(`[latale-ocr] 生成配置文件失败：${err}`)
    }
  }

  /** 把配置里的相对路径解析成绝对路径 */
  resolve(target, fallback = rootPath) {
    if (!target) return fallback
    return path.isAbsolute(target) ? target : path.resolve(rootPath, target)
  }

  /** 权重表路径（配置里写相对路径时按插件根目录解析） */
  weightsFile() {
    const raw = this.get().score?.weights || 'config/weights.yaml'
    return path.isAbsolute(raw) ? raw : path.resolve(pluginRoot, raw)
  }
}

export default new Config()
