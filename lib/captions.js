/**
 * 字幕文本指标：CPS（每秒字数）、单条时长、条间间隔。
 *
 * 阈值不是拍脑袋定的，来自广播/平台成文标准（Netflix 成人向 20 CPS、儿童 17、
 * BBC 17、YouTube 21；最短 cue 833ms；最小间隔 83ms）。这些数字可直接抄，
 * 实现自己写——不引入第三方依赖。
 */

/** 解析 SRT 时间码 `00:00:01,000` / `00:00:01.000` → 毫秒。 */
function parseTimecode(raw) {
  const m = /^(\d+):(\d{2}):(\d{2})[,.](\d{3})$/.exec(raw.trim())
  if (!m) return null
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4])
}

/**
 * 解析 SRT 全文。
 * @returns {{ index: number, startMs: number, endMs: number, text: string }[]}
 */
export function parseSrt(source) {
  const clean = String(source).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const cues = []
  for (const block of clean.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim().length > 0)
    if (lines.length < 2) continue
    const timeLineIndex = lines.findIndex((l) => l.includes('-->'))
    if (timeLineIndex < 0) continue
    const [from, to] = lines[timeLineIndex].split('-->')
    const startMs = parseTimecode(from)
    const endMs = parseTimecode(to)
    if (startMs === null || endMs === null) continue
    const text = lines.slice(timeLineIndex + 1).join('\n')
    cues.push({ index: cues.length + 1, startMs, endMs, text })
  }
  return cues
}

/** 可见字符数：去掉空白后按码点计（CJK 一个字算一个）。 */
function visibleLength(text) {
  return [...text.replace(/\s+/g, '')].length
}

/**
 * 逐条算 CPS，并按阈值判定。
 * @param {{startMs,endMs,text}[]} cues
 * @param {object} t 阈值：cpsWarn / cpsError / minCueMs / minGapMs
 */
export function captionMetrics(cues, t) {
  if (cues.length === 0) return { cueCount: 0, meanCps: null, maxCps: null, violations: [] }
  const violations = []
  let totalChars = 0
  let totalSeconds = 0
  let maxCps = 0

  cues.forEach((cue, i) => {
    const seconds = Math.max((cue.endMs - cue.startMs) / 1000, 0.001)
    const chars = visibleLength(cue.text)
    const cps = chars / seconds
    totalChars += chars
    totalSeconds += seconds
    if (cps > maxCps) maxCps = cps

    if (cps > t.cpsError) {
      violations.push({ kind: 'cps', severity: 'error', index: i + 1, at: cue.startMs / 1000, value: Number(cps.toFixed(1)), text: cue.text })
    } else if (cps > t.cpsWarn) {
      violations.push({ kind: 'cps', severity: 'warn', index: i + 1, at: cue.startMs / 1000, value: Number(cps.toFixed(1)), text: cue.text })
    }
    if (cue.endMs - cue.startMs < t.minCueMs) {
      violations.push({ kind: 'min-cue', severity: 'warn', index: i + 1, at: cue.startMs / 1000, value: cue.endMs - cue.startMs, text: cue.text })
    }
    const next = cues[i + 1]
    if (next && next.startMs - cue.endMs < t.minGapMs) {
      violations.push({ kind: 'min-gap', severity: 'warn', index: i + 1, at: cue.endMs / 1000, value: next.startMs - cue.endMs, text: cue.text })
    }
  })

  return {
    cueCount: cues.length,
    meanCps: Number((totalChars / Math.max(totalSeconds, 0.001)).toFixed(1)),
    maxCps: Number(maxCps.toFixed(1)),
    violations,
  }
}
