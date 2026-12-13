/**
 * OCR 文本清理
 *
 * Tesseract 的中文识别会在每个汉字之间插入空格（因为它按“词”切分），
 * 直接发给用户会很难看；另外 Lv / lv / lv. 这类前缀经常被识别成 Iv、1v、Lv-，
 * 这里统一归一，但不动真正的正文。
 */

/** 汉字与全角标点，用于判断空格两侧是不是“应该连在一起” */
const CJK = '\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uff00-\\uffef'

/** 合并汉字之间的空格，但保留汉字与拉丁字母/数字之间的空格 */
export function squeezeCjkSpaces(line) {
  const re = new RegExp(`([${CJK}])\\s+(?=[${CJK}])`, 'g')
  let prev
  do {
    prev = line
    line = line.replace(re, '$1')
  } while (line !== prev)
  return line
}

/** 统一 Lv 前缀的各种误识别 */
export function normalizeLevel(line) {
  return line
    .replace(/\b[I1l|][vV]\s*[.．·:：\-_]?\s*(?=\d)/g, 'Lv.')
    .replace(/\b[Ll][vV]\s*[.．·:：\-_]?\s*(\d)/g, 'Lv.$1')
    .replace(/Lv\.\./g, 'Lv.')
}

/** 全角字母数字转半角（标点不动，避免破坏中文标点） */
export function normalizeWidth(line) {
  return line.replace(/[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  )
}

/** 逐行清理 */
export function cleanupLine(line) {
  let out = String(line ?? '').replace(/\r/g, '')
  out = normalizeWidth(out)
  out = out.replace(/\u00a0/g, ' ')
  out = out.replace(/[ \t]+/g, ' ').trim()
  out = squeezeCjkSpaces(out)
  out = normalizeLevel(out)
  // 行尾 / 括号尾的「&」多半是 % 被切掉了一半
  out = out.replace(/(\d)&(?=\s*[\]\)）】]?\s*$)/g, '$1%')
  out = out.replace(/([(\[（【])\s+/g, '$1')
  return out.trim()
}

/**
 * 清理整段 OCR 结果
 * @returns {string[]} 非空行
 */
export function cleanupLines(text) {
  return String(text ?? '')
    .split('\n')
    .map(cleanupLine)
    .filter((line) => line.length)
}

/** 合并为可读文本，最多保留 maxBlank 个连续空行 */
export function toText(lines, { maxBlank = 1 } = {}) {
  const out = []
  let blank = 0
  for (const line of lines) {
    if (!line.trim()) {
      blank++
      if (blank > maxBlank) continue
    } else {
      blank = 0
    }
    out.push(line)
  }
  return out.join('\n').trim()
}
