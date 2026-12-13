import zlib from 'node:zlib'

/**
 * 图片预处理：解码 -> 放大 -> 补白 -> 重新编码
 *
 * 目标场景是「纯色背景 + 点阵/标准字体」的游戏截图。这类图里的字往往只有
 * 10~13px 高，直接丢给 Tesseract 时笔画会被插值糊掉，数字和 % 最容易出错。
 * 实测把短边放大 2~3 倍收益最大：再大反而因为 LSTM 内部又缩回 32px 而掉点。
 *
 * 默认只内置 PNG 支持（零依赖）。如果插件目录里额外装了 jimp，
 * 会自动用它来处理 JPEG/WebP/BMP 等格式，无需改代码。
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * 放大后的「目标像素」上限
 *
 * 换算一下就知道该定多少：只有宽度 < 640 的图才会被放大（宽 ≥ 640 时
 * targetScale 被钳到 1，直接原图识别），所以放大后的宽基本就是 640，
 * 4M 意味着高度可以到 6000 多——正常装备面板连它的零头都用不到。
 *
 * 定得太大不会让识别变准，只会让 resize 的输出缓冲和 PNG 编码的中间
 * 缓冲一起变大；定得太小则会让长条截图放弃放大。
 */
const MAX_TARGET_PIXELS = 4 * 1024 * 1024

/**
 * 每个分带最多覆盖的源行数
 *
 * resize 的横趟结果按「输出行分带」临时保存：一带只算它需要的那几行源数据，
 * 带与带之间最多重叠 2×radius 行。这样中间缓冲和「图有多高」无关，
 * 只和带宽有关——放大时一带约 256 行，缩小时按半径自适应。
 */
const BAND_SRC_ROWS = 256

/* ------------------------------------------------------------------ *
 * 格式嗅探
 * ------------------------------------------------------------------ */

export function isPng(buf) {
  return buf.length > 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)
}

function isJpeg(buf) {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8
}

/** 从图片头部读出宽高与格式，读不出来时返回 null */
export function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null

  if (isPng(buf)) {
    if (buf.toString('ascii', 12, 16) !== 'IHDR') return { format: 'png' }
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }

  if (isJpeg(buf)) {
    let pos = 2
    while (pos + 9 < buf.length) {
      if (buf[pos] !== 0xff) {
        pos++
        continue
      }
      const marker = buf[pos + 1]
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        pos += 2
        continue
      }
      if (marker === 0xda) break // 进入扫描数据，后面不会再出现 SOF
      const len = buf.readUInt16BE(pos + 2)
      // SOF0~SOF15（排除 DHT/JPG/DAC）
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return {
          format: 'jpeg',
          height: buf.readUInt16BE(pos + 5),
          width: buf.readUInt16BE(pos + 7),
        }
      }
      pos += 2 + len
    }
    return { format: 'jpeg' }
  }

  if (
    buf.length > 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { format: 'webp' }
  }
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { format: 'bmp', width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) }
  }
  return null
}

/* ------------------------------------------------------------------ *
 * PNG 解码
 * ------------------------------------------------------------------ */

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function unfilter(filter, src, dst, prev, bpp) {
  const n = dst.length
  switch (filter) {
    case 0:
      src.copy(dst)
      break
    case 1:
      for (let i = 0; i < n; i++) dst[i] = (src[i] + (i >= bpp ? dst[i - bpp] : 0)) & 0xff
      break
    case 2:
      for (let i = 0; i < n; i++) dst[i] = (src[i] + (prev ? prev[i] : 0)) & 0xff
      break
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? dst[i - bpp] : 0
        const up = prev ? prev[i] : 0
        dst[i] = (src[i] + ((left + up) >> 1)) & 0xff
      }
      break
    case 4:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? dst[i - bpp] : 0
        const up = prev ? prev[i] : 0
        const ul = i >= bpp && prev ? prev[i - bpp] : 0
        dst[i] = (src[i] + paeth(left, up, ul)) & 0xff
      }
      break
    default:
      throw new Error(`不支持的 PNG 行过滤器：${filter}`)
  }
}

/**
 * 解码 8bit PNG，输出 RGBA
 * @returns {{width:number,height:number,data:Uint8ClampedArray}}
 */
export function decodePng(buf) {
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 6
  let interlace = 0
  let palette = null
  let trns = null
  const idat = []

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len

    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'tRNS') {
      trns = data
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }

  if (!width || !height) throw new Error('PNG 缺少 IHDR')
  if (bitDepth !== 8) throw new Error(`暂不支持 ${bitDepth}bit PNG`)
  if (interlace !== 0) throw new Error('暂不支持隔行 PNG')
  const channels = CHANNELS[colorType]
  if (!channels) throw new Error(`暂不支持 colorType=${colorType} 的 PNG`)

  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < (stride + 1) * height) throw new Error('PNG 数据长度异常')

  const pixels = Buffer.alloc(stride * height)
  let rp = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]
    const row = raw.subarray(rp, rp + stride)
    rp += stride
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null
    unfilter(filter, row, pixels.subarray(y * stride, (y + 1) * stride), prev, channels)
  }

  const out = new Uint8ClampedArray(width * height * 4)
  for (let i = 0, p = 0; i < width * height; i++, p += channels) {
    let r
    let g
    let b
    let a = 255
    switch (colorType) {
      case 0:
        r = g = b = pixels[p]
        break
      case 2:
        r = pixels[p]
        g = pixels[p + 1]
        b = pixels[p + 2]
        break
      case 3: {
        const idx = pixels[p]
        if (!palette || idx * 3 + 2 >= palette.length) throw new Error('PNG 调色板数据缺失')
        r = palette[idx * 3]
        g = palette[idx * 3 + 1]
        b = palette[idx * 3 + 2]
        if (trns && idx < trns.length) a = trns[idx]
        break
      }
      case 4:
        r = g = b = pixels[p]
        a = pixels[p + 1]
        break
      default:
        r = pixels[p]
        g = pixels[p + 1]
        b = pixels[p + 2]
        a = pixels[p + 3]
    }
    const o = i * 4
    out[o] = r
    out[o + 1] = g
    out[o + 2] = b
    out[o + 3] = a
  }

  return { width, height, data: out }
}

/* ------------------------------------------------------------------ *
 * 缩放与补白
 * ------------------------------------------------------------------ */

const sinc = (x) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x))

/** Lanczos3 核：比双线性更能保住点阵字的笔画，实测数字与 % 更稳 */
function lanczos3(x) {
  if (x <= -3 || x >= 3) return 0
  return sinc(x) * sinc(x / 3)
}

/** 逐轴预计算采样权重，横竖两趟复用 */
function buildWeights(srcSize, dstSize) {
  const scale = dstSize / srcSize
  const radius = scale >= 1 ? 3 : 3 / scale
  const table = new Array(dstSize)
  for (let i = 0; i < dstSize; i++) {
    const center = (i + 0.5) / scale - 0.5
    const left = Math.floor(center - radius)
    const right = Math.ceil(center + radius)
    const indices = []
    const weights = []
    let sum = 0
    for (let j = left; j <= right; j++) {
      const weight = lanczos3((j - center) * (scale >= 1 ? 1 : scale))
      if (weight === 0) continue
      indices.push(Math.min(srcSize - 1, Math.max(0, j)))
      weights.push(weight)
      sum += weight
    }
    if (!indices.length) {
      indices.push(Math.min(srcSize - 1, Math.max(0, Math.round(center))))
      weights.push(1)
      sum = 1
    }
    for (let k = 0; k < weights.length; k++) weights[k] /= sum
    table[i] = { indices, weights }
  }
  return table
}

function clampByte(value) {
  if (value <= 0) return 0
  if (value >= 255) return 255
  return Math.round(value)
}

/**
 * Lanczos3 缩放（横竖分离，先横后竖）
 *
 * 中间缓冲不再是 `dw × sh` 的整幅 Float32，而是按「输出行分带」处理：
 * 一带只用它覆盖的那几行源数据（带与带最多重叠 2×radius 行），缓冲只按
 * 最大带宽分配一次、各带复用。
 * 结果与原实现逐字节一致（只是把同一批运算分批做），但峰值内存从
 * 「和整图高度成正比」变成「和带宽成正比」。
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 */
export function resize(img, dw, dh) {
  const { width: sw, height: sh, data: src } = img
  if (sw === dw && sh === dh) return img

  const xTable = buildWeights(sw, dw)
  const yTable = buildWeights(sh, dh)
  const rowBytes = dw * 4
  const out = new Uint8ClampedArray(dw * dh * 4)

  // 竖趟每行要读的「带内行偏移」预先算好复用，避免在内层循环里做乘法和分配
  let maxTaps = 1
  for (let y = 0; y < dh; y++) if (yTable[y].indices.length > maxTaps) maxTaps = yTable[y].indices.length
  const offsets = new Int32Array(maxTaps)

  // 先规划分带：一带 = 连续若干输出行 + 它们用到的源行区间
  const bands = []
  let maxRows = 1
  for (let by = 0; by < dh; ) {
    let s0 = sh
    let s1 = -1
    let be = by
    while (be < dh) {
      const { indices } = yTable[be]
      let n0 = s0
      let n1 = s1
      for (let k = 0; k < indices.length; k++) {
        const row = indices[k]
        if (row < n0) n0 = row
        if (row > n1) n1 = row
      }
      // 至少保留一行输出，避免空转
      if (be > by && n1 - n0 + 1 > BAND_SRC_ROWS) break
      s0 = n0
      s1 = n1
      be++
    }
    const rows = s1 - s0 + 1
    if (rows > maxRows) maxRows = rows
    bands.push({ by, be, s0, s1 })
    by = be
  }

  // 中间缓冲只按「最大带宽」分配一次，各带复用：
  // 分带本来就是为了省内存，不能反过来指望 GC 及时回收每一带的小缓冲
  const tmp = new Float32Array(rowBytes * maxRows)

  for (const { by, be, s0, s1 } of bands) {
    // 横趟：只算这一带用到的源行
    for (let sy = s0; sy <= s1; sy++) {
      const rowIn = sy * sw * 4
      const rowOut = (sy - s0) * rowBytes
      for (let x = 0; x < dw; x++) {
        const { indices, weights } = xTable[x]
        const at = rowOut + x * 4
        let r = 0
        let g = 0
        let b = 0
        let a = 0
        for (let k = 0; k < indices.length; k++) {
          const p = rowIn + indices[k] * 4
          const w = weights[k]
          r += src[p] * w
          g += src[p + 1] * w
          b += src[p + 2] * w
          a += src[p + 3] * w
        }
        tmp[at] = r
        tmp[at + 1] = g
        tmp[at + 2] = b
        tmp[at + 3] = a
      }
    }

    // 竖趟：从带内取源行，下标统一减去 s0
    for (let y = by; y < be; y++) {
      const { indices, weights } = yTable[y]
      const rowOut = y * rowBytes
      for (let k = 0; k < indices.length; k++) offsets[k] = (indices[k] - s0) * rowBytes
      for (let x = 0; x < rowBytes; x++) {
        let sum = 0
        for (let k = 0; k < weights.length; k++) sum += tmp[offsets[k] + x] * weights[k]
        out[rowOut + x] = clampByte(sum)
      }
    }
  }

  return { width: dw, height: dh, data: out }
}

/** 补白宽度：放大倍数越大，留白按比例跟着涨 */
function padFor(scale, padding) {
  return Math.round(padding * Math.max(1, scale / 2))
}

/** 四周补白，Tesseract 对贴边的文字行识别更差 */
export function padWhite(img, pad) {
  if (!pad) return img
  const dw = img.width + pad * 2
  const dh = img.height + pad * 2
  const out = new Uint8ClampedArray(dw * dh * 4).fill(255)
  for (let y = 0; y < img.height; y++) {
    const from = y * img.width * 4
    const to = ((y + pad) * dw + pad) * 4
    out.set(img.data.subarray(from, from + img.width * 4), to)
  }
  return { width: dw, height: dh, data: out }
}

/* ------------------------------------------------------------------ *
 * PNG 编码
 * ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** 按最终长度一次分配、逐块写入：避免每个 chunk 各复制一遍、再整体 concat 一遍 */
function writeChunk(out, offset, type, data) {
  out.writeUInt32BE(data.length, offset)
  out.write(type, offset + 4, 4, 'ascii')
  data.copy(out, offset + 8)
  const crcAt = offset + 8 + data.length
  out.writeUInt32BE(crc32(out.subarray(offset + 4, crcAt)), crcAt)
  return crcAt + 4
}

const EMPTY = Buffer.alloc(0)

export function encodePng(img) {
  const { width, height, data } = img
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const payload = zlib.deflateSync(raw, { level: 6 })

  // 8 字节签名 + 三个 chunk（各自 12 字节头尾）
  const out = Buffer.alloc(8 + (12 + 13) + (12 + payload.length) + (12 + EMPTY.length))
  PNG_SIGNATURE.copy(out, 0)
  let pos = 8
  pos = writeChunk(out, pos, 'IHDR', ihdr)
  pos = writeChunk(out, pos, 'IDAT', payload)
  writeChunk(out, pos, 'IEND', EMPTY)
  return out
}

/* ------------------------------------------------------------------ *
 * 可选：jimp（支持 JPEG / WebP / BMP）
 * ------------------------------------------------------------------ */

let jimpPromise

async function getJimp() {
  if (!jimpPromise) {
    jimpPromise = import('jimp')
      .then((mod) => mod.default || mod)
      .catch(() => null)
  }
  return jimpPromise
}

async function decodeWithJimp(buf) {
  const Jimp = await getJimp()
  if (!Jimp) return null
  const image = await Jimp.read(buf)
  return { width: image.bitmap.width, height: image.bitmap.height, data: image.bitmap.data }
}

/**
 * 把任意图片解码成 RGBA 像素（字形库通道需要原始像素）
 * PNG 走内置解码；其它格式只有装了 jimp 才解得动，否则返回 null。
 */
export async function decodeAny(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null
  if (isPng(buf)) {
    try {
      return decodePng(buf)
    } catch {
      /* 落到 jimp 再试一次 */
    }
  }
  try {
    return await decodeWithJimp(buf)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * 对外入口
 * ------------------------------------------------------------------ */

function targetScale(width, opts) {
  if (!width) return 1
  const base = (opts.targetWidth ?? 640) / width
  return Math.min(Math.max(base, 1), opts.maxScale ?? 3)
}

/**
 * 预处理一张图片
 * @returns {Promise<{buffer:Buffer, changed:boolean, note:string, width?:number, height?:number}>}
 */
export async function prepare(buf, options = {}) {
  const opts = { enable: true, targetWidth: 640, maxScale: 3, padding: 24, ...options }
  if (!opts.enable || !Buffer.isBuffer(buf) || !buf.length) {
    return { buffer: buf, changed: false, note: '' }
  }

  const meta = sniff(buf) || {}
  let scale = targetScale(meta.width, opts)

  // 像素预算：按目标像素反推允许的放大倍数，而不是按 0.5 逐级降档硬试
  // （逐级降档可能把 1.98 降到 1.5，白丢分辨率）
  if (meta.width && meta.height && meta.width * meta.height > 0) {
    const allowed = Math.sqrt(MAX_TARGET_PIXELS / (meta.width * meta.height))
    if (scale > allowed) scale = Math.max(1, Math.floor(allowed * 100) / 100)
  }

  if (scale <= 1.01) return { buffer: buf, changed: false, note: '', ...meta }

  let decoded = null
  let note = ''
  try {
    if (isPng(buf)) decoded = decodePng(buf)
  } catch (err) {
    note = `PNG 解码失败：${err.message}`
  }
  if (!decoded) {
    try {
      decoded = await decodeWithJimp(buf)
    } catch (err) {
      note = note || `图片解码失败：${err.message}`
    }
  }
  if (!decoded) {
    return {
      buffer: buf,
      changed: false,
      note: note || `暂不支持 ${meta.format || '该'} 格式的放大，按原图识别`,
    }
  }

  let dw = Math.round(decoded.width * scale)
  let dh = Math.round(decoded.height * scale)
  let pad = padFor(scale, opts.padding)
  // 预算按「补白后的最终图」算——那才是真正要编码、要交给 Tesseract 的那张。
  // 补白本身也有 48px 起的固定开销，长条图上占比不小，不能漏掉。
  while (scale > 1.01 && (dw + pad * 2) * (dh + pad * 2) > MAX_TARGET_PIXELS) {
    scale = Math.floor((scale - 0.01) * 100) / 100
    dw = Math.round(decoded.width * scale)
    dh = Math.round(decoded.height * scale)
    pad = padFor(scale, opts.padding)
  }
  if (scale <= 1.01) return { buffer: buf, changed: false, note: '图片过大，跳过放大', ...meta }

  const scaled = resize(decoded, dw, dh)
  decoded = null // 原图后面用不到了，尽早让 GC 回收，别和编码缓冲叠在一起
  const resized = padWhite(scaled, pad)
  return {
    buffer: encodePng(resized),
    changed: true,
    note,
    width: resized.width,
    height: resized.height,
    scale,
    format: meta.format,
  }
}
