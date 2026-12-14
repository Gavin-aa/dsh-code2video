/**
 * 音画同步检测。
 *
 * 思路：画面变化量（时间差分的 YAVG）与声音能量（每 0.1s 的 RMS）各成一条包络曲线，
 * 在 ±1.5s 范围做互相关，取 |r| 最大的滞后量作为偏移。两条包络都规整到 0.1s 一个样本。
 *
 * 为什么不用模型：同步偏移是物理量，用相关性算出来是确定的、可复现的、能写进测试。
 */
import { run } from './ffmpeg.js'

const BIN = 0.1 // 秒/样本

function normalize(values) {
  const finite = values.filter((v) => Number.isFinite(v))
  if (finite.length < 3) return null
  const mean = finite.reduce((s, v) => s + v, 0) / finite.length
  const centered = values.map((v) => (Number.isFinite(v) ? v - mean : 0))
  const variance = centered.reduce((s, v) => s + v * v, 0) / centered.length
  const std = Math.sqrt(variance)
  if (!(std > 1e-9)) return null
  return centered.map((v) => v / std)
}

/** 皮尔逊相关，只在两段都非空的重叠区间上算。 */
function correlate(a, b) {
  const n = Math.min(a.length, b.length)
  if (n < 5) return 0
  let sa = 0; let sb = 0; let saa = 0; let sbb = 0; let sab = 0
  for (let i = 0; i < n; i++) {
    sa += a[i]; sb += b[i]; saa += a[i] * a[i]; sbb += b[i] * b[i]; sab += a[i] * b[i]
  }
  const cov = sab / n - (sa / n) * (sb / n)
  const va = saa / n - (sa / n) ** 2
  const vb = sbb / n - (sb / n) ** 2
  if (!(va > 1e-12) || !(vb > 1e-12)) return 0
  return cov / Math.sqrt(va * vb)
}

/** 抽音频能量包络（每 BIN 秒一个 RMS dB 值）。 */
export async function audioEnvelope(ffmpegBin, file, opts = {}) {
  const samplesPerBin = 800 // 8000 Hz × 0.1 s
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-af', `aresample=8000,asetnsamples=n=${samplesPerBin}:p=0,astats=metadata=1:reset=1,`
      + 'ametadata=mode=print:key=lavfi.astats.Overall.RMS_level',
    '-vn', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const values = [...(r.stdout + r.stderr).matchAll(/lavfi\.astats\.Overall\.RMS_level=(-?[\d.]+|-inf)/g)]
    .map((m) => (m[1] === '-inf' ? -100 : Number.parseFloat(m[1])))
  return values
}

/** 把逐帧序列按真实帧率重采样到 0.1s 网格（不能按「整 N 帧」粗分组，会引入时间基漂移）。 */
function resampleToBin(perFrame, fps, binSec) {
  if (!(fps > 0)) return []
  const duration = perFrame.length / fps
  const nBins = Math.max(1, Math.round(duration / binSec))
  const out = []
  for (let b = 0; b < nBins; b++) {
    const i0 = Math.floor((b * binSec) * fps)
    const i1 = Math.min(perFrame.length, Math.ceil(((b + 1) * binSec) * fps))
    let sum = 0
    let count = 0
    for (let i = i0; i < i1; i++) { sum += perFrame[i]; count++ }
    out.push(count ? sum / count : 0)
  }
  return out
}

/** 抽画面变化包络（相邻帧差分的平均亮度，再按真实帧率合并到 0.1s）。 */
export async function motionEnvelope(ffmpegBin, file, fps = 30, opts = {}) {
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-vf', 'tblend=all_mode=difference,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG',
    '-an', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const perFrame = [...(r.stdout + r.stderr).matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)].map((m) => Number.parseFloat(m[1]))
  return resampleToBin(perFrame, fps, BIN)
}

/**
 * 计算音画偏移。
 * @returns {{ offsetSec: number, correlation: number, decided: boolean }}
 *   decided=false 表示两条包络缺乏共同结构（例如纯配乐无人声），此时不应据此报错。
 */
export async function detectSync(ffmpegBin, file, fps = 30, opts = {}) {
  const audio = normalize(await audioEnvelope(ffmpegBin, file, opts))
  const motion = normalize(await motionEnvelope(ffmpegBin, file, fps, opts))
  if (!audio || !motion) return { offsetSec: 0, correlation: 0, decided: false }

  const maxLag = Math.round(1.5 / BIN)
  let best = { lag: 0, r: 0 }
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    // 约定：正 lag = 声音比画面「晚」 lag 秒
    const a = lag >= 0 ? audio.slice(lag) : audio.slice(0, audio.length + lag)
    const m = lag >= 0 ? motion.slice(0, motion.length - lag) : motion.slice(-lag)
    const r = correlate(a, m)
    if (Math.abs(r) > Math.abs(best.r)) best = { lag, r }
  }
  return { offsetSec: Number((best.lag * BIN).toFixed(2)), correlation: Number(best.r.toFixed(3)), decided: true }
}
