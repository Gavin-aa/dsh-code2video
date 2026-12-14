/**
 * taste 的可测代理指标。
 *
 * 设计立场（来自 taste-coverage 审计）：
 *  1. 不由工具判断"好不好看"，只负责测；阈值由项目自己的 design-language 提供，缺省用内置值。
 *  2. 只用 node + ffmpeg，不引入 OCR / OpenCV —— 这样 Manim、Remotion、Three.js 三条链路
 *     都能吃到同一套门禁，这是 taste 从"三个 skill"变成"全场景能力"的前提。
 *  3. 只做能被确定性复算的那部分。需要 OCR 的（最小字高）和需要连通域的（主焦点竞争）
 *     明确不在这里假装实现。
 *
 * 指标来源：`motionEnvelope` = 相邻帧差分的平均亮度（YAVG），已按真实帧率规整到 0.1s 网格。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './ffmpeg.js'
import { motionEnvelope } from './sync.js'

/** 内置缺省阈值。项目可用 design-language.json 覆盖任意一项。 */
export const DEFAULT_TASTE = {
  /**
   * "没在动"的判据用**相对阈值**，不能用绝对值。
   * 实测：Remotion 片 p90≈2.67，Manim 黑底小圆 p90≈1.00，纯黑片 p90=0 —— 同一个绝对值
   * 在三条链路上含义完全不同。所以取 max(绝对地板, 该片自身 P90 × 比例)。
   */
  stillFloor: 0.05,
  stillRel: 0.05,
  /** 全片"没在动"的时间占比。 */
  motionDensityWarn: 0.20,
  motionDensityError: 0.35,
  /** 最长连续静止时长（秒）。 */
  stillWarnSec: 2.5,
  stillErrorSec: 3.0,
  /** 画面平均饱和度（signalstats SATAVG，0–~180）超过它说明配色过吵。 */
  saturationWarn: 110,
  /** 结尾落位收束：最后 N 秒内不该还有运动。 */
  endWindowSec: 1.0,
  /** 字幕每秒字数。来自广播成文标准：BBC 17、Netflix 成人向 20、YouTube 21。 */
  cpsWarn: 17,
  cpsError: 20,
  /** 单条字幕最短时长 / 条间最小间隔（毫秒）。 */
  minCueMs: 833,
  minGapMs: 83,
}

const BIN_SEC = 0.1

/**
 * 读项目自己的阈值。
 * 约定：`design-language.md` 是人读的，`design-language.json` 是机器读的；工具只认后者。
 * 查找顺序：显式传入 → <dir>/design-language.json → <dir>/.code2video/design-language.json。
 */
export function loadTasteThresholds(dir) {
  const candidates = [
    dir ? join(dir, 'design-language.json') : null,
    dir ? join(dir, '.code2video', 'design-language.json') : null,
  ].filter(Boolean)
  for (const path of candidates) {
    if (!existsSync(path)) continue
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      const taste = parsed?.taste ?? parsed ?? {}
      const merged = { ...DEFAULT_TASTE }
      for (const key of Object.keys(DEFAULT_TASTE)) {
        if (typeof taste[key] === 'number') merged[key] = taste[key]
      }
      return { thresholds: merged, source: path }
    } catch { /* 坏 JSON 就直接跳过，用缺省 */ }
  }
  return { thresholds: { ...DEFAULT_TASTE }, source: null }
}

/** 把 0.1s 网格的动能量转成「静止区间」。floor 由调用方按该片自身量级算出。 */
function stillRuns(bins, floor) {
  const runs = []
  let start = null
  for (let i = 0; i < bins.length; i++) {
    const isStill = !(bins[i] > floor)
    if (isStill && start === null) start = i
    if (!isStill && start !== null) { runs.push({ start, end: i }); start = null }
  }
  if (start !== null) runs.push({ start, end: bins.length })
  return runs.map((r) => ({
    startSec: Number((r.start * BIN_SEC).toFixed(2)),
    durationSec: Number(((r.end - r.start) * BIN_SEC).toFixed(2)),
  }))
}

/** 该片自身的 90 分位动能量，用来把绝对阈值归一化。 */
function p90(bins) {
  if (bins.length === 0) return 0
  const sorted = [...bins].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))]
}

/**
 * 运动类指标：运动密度与最长静止。
 * @returns {{ motionDensity: number, longestStill: object|null, stillCount: number, bins: number }}
 */
export async function motionMetrics(ffmpegBin, file, fps, thresholds, opts = {}) {
  const bins = await motionEnvelope(ffmpegBin, file, fps, opts)
  if (bins.length === 0) return { motionDensity: 0, longestStill: null, stillCount: 0, bins: 0 }
  const scale = p90(bins)
  const floor = Math.max(thresholds.stillFloor ?? 0.05, scale * (thresholds.stillRel ?? 0.05))
  const runs = stillRuns(bins, floor)
  const stillBins = runs.reduce((s, r) => s + Math.round(r.durationSec / BIN_SEC), 0)
  const longest = runs.reduce((best, r) => (!best || r.durationSec > best.durationSec ? r : best), null)
  return {
    motionDensity: Number((stillBins / bins.length).toFixed(3)),
    longestStill: longest,
    stillCount: runs.length,
    bins: bins.length,
    floor: Number(floor.toFixed(3)),
    p90: Number(scale.toFixed(2)),
    raw: bins,
  }
}

/**
 * 配色吵闹度：抽帧读 signalstats 的 SATAVG（0–~180）取均值。
 *
 * 注意口径：这是**平均**饱和度，不是"高饱和区域面积占比"。前者便宜且确定，
 * 后者需要逐像素直方图。所以它的默认阈值定得保守，只抓"整片都在发荧光"这种明显问题。
 */
export async function saturationMetrics(ffmpegBin, file, duration, opts = {}) {
  const step = Math.max(duration / 12, 0.2)
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-vf', `fps=1/${step},signalstats,metadata=mode=print:key=lavfi.signalstats.SATAVG`,
    '-an', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const values = [...`${r.stdout}${r.stderr}`.matchAll(/lavfi\.signalstats\.SATAVG=([\d.]+)/g)]
    .map((m) => Number.parseFloat(m[1]))
  if (values.length === 0) return { mean: null, peak: null, samples: 0 }
  const mean = values.reduce((s, v) => s + v, 0) / values.length
  return {
    mean: Number(mean.toFixed(1)),
    peak: Number(Math.max(...values).toFixed(1)),
    samples: values.length,
  }
}

/**
 * 运行 taste 家族。按名字挑子项，未实现的显式报 skipped 而不是静默放过。
 * @param {string[]} wanted 例如 ['motion-density','still-window','saturation-budget']
 */
export async function taste(o, ctx = {}) {
  const { thresholds, source } = loadTasteThresholds(o.dir)
  const failures = []
  const skipped = []
  const measured = { thresholdsFrom: source ?? 'builtin' }

  const motionWanted = o.wanted.includes('motion-density') || o.wanted.includes('still-window') || o.wanted.includes('end-still')
  let motion = null
  if (motionWanted) {
    motion = await motionMetrics(o.ffmpegBin, o.path, o.fps, thresholds, { signal: ctx.signal })
    measured.motionDensity = motion.motionDensity
    measured.longestStillSec = motion.longestStill?.durationSec ?? 0
  }

  if (o.wanted.includes('motion-density') && motion) {
    const d = motion.motionDensity
    if (d > thresholds.motionDensityError) {
      failures.push({
        check: 'motion-density', severity: 'error', at: motion.longestStill?.startSec ?? 0,
        detail: `全片 ${(d * 100).toFixed(0)}% 的时间里画面没在动（阈值 ${(thresholds.motionDensityError * 100).toFixed(0)}%）`,
        fix: '不是给静止物体加漂浮/呼吸来凑数——那是假动作。要么给该镜设计真实的相机推进（scale 1.00→1.04~1.06），要么删掉这段没必要的时间',
      })
    } else if (d > thresholds.motionDensityWarn) {
      failures.push({
        check: 'motion-density', severity: 'warn', at: motion.longestStill?.startSec ?? 0,
        detail: `全片 ${(d * 100).toFixed(0)}% 的时间里画面没在动（warn 阈值 ${(thresholds.motionDensityWarn * 100).toFixed(0)}%）`,
        fix: '检查这几段是否本该有运镜或信息变化；若是有意的留白，把阈值写进 design-language.json 并说明理由',
      })
    }
  }

  if (o.wanted.includes('still-window') && motion?.longestStill) {
    const s = motion.longestStill
    if (s.durationSec > thresholds.stillErrorSec) {
      failures.push({
        check: 'still-window', severity: 'error', at: s.startSec,
        detail: `${s.startSec}s 起连续静止 ${s.durationSec}s（error 阈值 ${thresholds.stillErrorSec}s）`,
        fix: '该镜头的相机极缓推拉可能漏了；末拍落位后建议保留 30–45 帧静止作为收束，但整镜不该这么长',
      })
    } else if (s.durationSec > thresholds.stillWarnSec) {
      failures.push({
        check: 'still-window', severity: 'warn', at: s.startSec,
        detail: `${s.startSec}s 起连续静止 ${s.durationSec}s（warn 阈值 ${thresholds.stillWarnSec}s）`,
        fix: '确认这窗里什么在动；答不出来就该加运镜或缩短这一段',
      })
    }
  }

  if (o.wanted.includes('saturation-budget')) {
    const sat = await saturationMetrics(o.ffmpegBin, o.path, o.duration, { signal: ctx.signal })
    measured.saturationMean = sat.mean
    if (sat.mean === null) {
      skipped.push({ check: 'saturation-budget', reason: 'signalstats 未返回 SATAVG' })
    } else if (sat.mean > thresholds.saturationWarn) {
      failures.push({
        check: 'saturation-budget', severity: 'warn', at: 0,
        detail: `平均饱和度 ${sat.mean}（阈值 ${thresholds.saturationWarn}），画面偏荧光`,
        fix: '把霓虹色收进品牌色板，主体用低饱和底 + 一处高饱和强调；别让整片都在喊',
      })
    }
  }

  if (o.wanted.includes('end-still') && motion?.raw?.length) {
    const n = Math.max(2, Math.round(thresholds.endWindowSec / BIN_SEC))
    const tail = motion.raw.slice(-n)
    const active = tail.filter((v) => v > motion.floor).length
    measured.endWindowActiveBins = active
    if (active > 0) {
      failures.push({
        check: 'end-still', severity: 'warn', at: Number(((motion.raw.length - n) * BIN_SEC).toFixed(2)),
        detail: `结尾 ${thresholds.endWindowSec}s 内仍有 ${active}/${tail.length} 格画面在动，没有落位收束`,
        fix: '末拍落位后保留 30–45 帧静止再结束；不要在最后一个动作还没停稳时切走',
      })
    }
  }

  if (o.wanted.includes('cps')) {
    if (!o.subtitlesText) {
      skipped.push({ check: 'cps', reason: '未提供字幕文件（SRT），无法算每秒字数；用 subtitles 参数传入' })
    } else {
      const { parseSrt, captionMetrics } = await import('./captions.js')
      const m = captionMetrics(parseSrt(o.subtitlesText), thresholds)
      measured.cps = { cueCount: m.cueCount, mean: m.meanCps, max: m.maxCps }
      if (m.cueCount === 0) {
        skipped.push({ check: 'cps', reason: '字幕文件解析出 0 条 cue' })
      }
      for (const v of m.violations) {
        if (v.kind === 'cps') {
          failures.push({
            check: 'cps', severity: v.severity, at: v.at,
            detail: `第 ${v.index} 条 ${v.value} 字/秒（阈值 warn ${thresholds.cpsWarn} / error ${thresholds.cpsError}）：${v.text.slice(0, 30)}`,
            fix: '拆成多条 cue 或延长这条的时长；儿童向内容用 17 CPS 上限',
          })
        } else if (v.kind === 'min-cue') {
          failures.push({
            check: 'cps', severity: v.severity, at: v.at,
            detail: `第 ${v.index} 条只有 ${v.value}ms，低于最短 ${thresholds.minCueMs}ms`,
            fix: '合并到相邻 cue，或延长显示时间；一闪而过的字幕等于没有',
          })
        } else {
          failures.push({
            check: 'cps', severity: v.severity, at: v.at,
            detail: `第 ${v.index} 条结束后只隔 ${v.value}ms（最小 ${thresholds.minGapMs}ms）`,
            fix: '两条字幕之间留出至少 2 帧空隙，否则会被读成一条',
          })
        }
      }
    }
  }

  // 明确不做，避免"看起来验过了"
  for (const name of o.wanted) {
    if (name === 'text-height') {
      skipped.push({ check: 'text-height', reason: '需要 OCR，本工具只做 pixels/audio 统计；请用 read_image 人眼核最小字高' })
    }
    if (name === 'focus-compete') {
      skipped.push({ check: 'focus-compete', reason: '需要连通域分析（OpenCV 级），当前不引入该依赖' })
    }
  }

  return { failures, skipped, measured }
}
