/**
 * ffmpeg / ffprobe 调用层。
 *
 * 只用 Node 内建模块，便于脱离 DSH 单独冒烟测试（见 test/smoke.mjs）。
 * 抽帧、探测、质检一律走这里解析到的「完整版」ffmpeg —— 不要用 Remotion 自带的精简
 * 构建（它没有 lavfi/滤镜，只够自己拼帧）。
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'

/** 运行一个子进程并收集输出。返回 { code, stdout, stderr, timedOut, aborted }。 */
export function run(bin, args, options = {}) {
  const { cwd, timeoutMs = 0, signal, env, shell } = options
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(bin, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
        shell: Boolean(shell),
      })
    } catch (error) {
      return resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error), spawnError: true })
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    const CAP = 256 * 1024 // 输出采样上限，避免长渲染把内存吃满

    child.stdout?.on('data', (b) => { if (stdout.length < CAP) stdout += b.toString() })
    child.stderr?.on('data', (b) => { if (stderr.length < CAP) stderr += b.toString() })

    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
      : null

    const onAbort = () => { aborted = true; child.kill('SIGKILL') }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolvePromise({ code: -1, stdout, stderr: stderr + String(error?.message ?? error), spawnError: true })
    })

    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolvePromise({ code: code ?? -1, stdout, stderr, timedOut, aborted })
    })
  })
}

const num = (v) => {
  const n = Number.parseFloat(v)
  return Number.isFinite(n) ? n : undefined
}

/** 解析 "fps=30/1" → 30 */
export function parseRate(raw) {
  if (!raw) return undefined
  const [a, b] = String(raw).split('/')
  const n = num(a)
  const d = b === undefined ? 1 : num(b)
  return n !== undefined && d ? n / d : undefined
}

/**
 * 读视频元数据。优先 ffprobe；没有 ffprobe 时用 `ffmpeg -i` 的 stderr 兜底解析。
 */
export async function probe(ffmpegBin, ffprobeBin, file, opts = {}) {
  const size = statSync(file).size
  if (ffprobeBin) {
    const r = await run(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration,bit_rate:stream=index,codec_type,codec_name,width,height,r_frame_rate,nb_frames,duration,channels,sample_rate',
      '-of', 'json', file,
    ], { timeoutMs: opts.timeoutMs ?? 30000, signal: opts.signal })
    if (r.code === 0) {
      try {
        const json = JSON.parse(r.stdout)
        const streams = json.streams ?? []
        const v = streams.find((s) => s.codec_type === 'video')
        const a = streams.find((s) => s.codec_type === 'audio')
        return {
          ok: true,
          bytes: size,
          duration: num(json.format?.duration) ?? num(v?.duration),
          fps: parseRate(v?.r_frame_rate),
          width: v?.width,
          height: v?.height,
          videoCodec: v?.codec_name,
          frames: v?.nb_frames ? num(v.nb_frames) : undefined,
          audio: a ? { codec: a.codec_name, channels: a.channels, sampleRate: num(a.sample_rate) } : null,
        }
      } catch { /* 落到下面的兜底 */ }
    }
  }

  const r = await run(ffmpegBin, ['-hide_banner', '-i', file], { timeoutMs: opts.timeoutMs ?? 30000, signal: opts.signal })
  const text = r.stderr
  const dur = /Duration:\s*(\d+):(\d+):(\d+\.?\d*)/.exec(text)
  const vid = /Stream #\d+:\d+.*?: Video: (\w+).*?, (\d+)x(\d+)/.exec(text)
  const rate = /,\s*([\d.]+)\s*fps/.exec(text)
  const aud = /Stream #\d+:\d+.*?: Audio: (\w+).*?, (\d+) Hz, (\w+)/.exec(text)
  return {
    ok: Boolean(dur || vid),
    bytes: size,
    duration: dur ? num(dur[1]) * 3600 + num(dur[2]) * 60 + num(dur[3]) : undefined,
    fps: rate ? num(rate[1]) : undefined,
    width: vid ? num(vid[2]) : undefined,
    height: vid ? num(vid[3]) : undefined,
    videoCodec: vid ? vid[1] : undefined,
    audio: aud ? { codec: aud[1], channels: aud[3], sampleRate: num(aud[2]) } : null,
  }
}

/** 解析 '3.5' / '00:03.5' / 'p50' 成秒。pXX 需要 duration。 */
export function parseTime(raw, duration) {
  const s = String(raw).trim()
  const p = /^p(\d+(?:\.\d+)?)$/.exec(s)
  if (p && duration) return (Number.parseFloat(p[1]) / 100) * duration
  if (s.includes(':')) {
    const parts = s.split(':').map(Number)
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
    if (parts.length === 2) return parts[0] * 60 + parts[1]
  }
  const n = num(s)
  return n
}

/**
 * 在指定时刻抽帧。一次 ffmpeg 调用抽 1 帧，避免 -ss 漂移。
 * 返回 [{ time, path }]（失败的时刻会被跳过）。
 */
export async function extractFrames(ffmpegBin, file, times, frameDir, prefix = 'f', opts = {}) {
  const out = []
  for (let i = 0; i < times.length; i++) {
    const t = times[i]
    const path = `${frameDir}/${prefix}${String(i).padStart(2, '0')}-${t.toFixed(2)}s.png`
    const r = await run(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(t), '-i', file,
      '-frames:v', '1', '-update', '1', '-y', path,
    ], { timeoutMs: opts.timeoutMs ?? 60000, signal: opts.signal })
    // ffmpeg 在 -ss 超出末帧时会返回 0 但不写文件，必须校验文件本身
    if (r.code === 0 && existsSync(path) && statSync(path).size > 0) out.push({ time: t, path })
  }
  return out
}

/**
 * 联系人表：抽 12 帧拼成 4x3 一张图。用 ffmpeg 的 tile 滤镜，不依赖 Python/Pillow。
 */
export async function contactSheet(ffmpegBin, file, duration, outPath, opts = {}) {
  const cols = 4
  const rows = 3
  const total = cols * rows
  const step = Math.max(duration / total, 0.04)
  const vf = `fps=1/${step},scale=320:-1:flags=area,tile=${cols}x${rows}`
  const r = await run(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error',
    '-i', file, '-vf', vf, '-frames:v', '1', '-y', outPath,
  ], { timeoutMs: opts.timeoutMs ?? 120000, signal: opts.signal })
  return r.code === 0 ? outPath : null
}

/** 解析 detector 在 stderr 里打的区间。 */
function collectRanges(text, startRe, endRe, durRe) {
  const ranges = []
  let cur = null
  for (const line of text.split(/\r?\n/)) {
    const s = startRe.exec(line)
    if (s) { cur = { start: num(s[1]) }; continue }
    const e = endRe.exec(line)
    if (e && cur) { cur.end = num(e[1]); ranges.push(cur); cur = null; continue }
    const d = durRe.exec(line)
    if (d && cur) cur.duration = num(d[1])
  }
  if (cur) ranges.push(cur)
  return ranges.filter((r) => Number.isFinite(r.start))
}

/** 黑帧检测。 */
export async function detectBlack(ffmpegBin, file, opts = {}) {
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-vf', 'blackdetect=d=0.1:pix_th=0.10:pic_th=0.98', '-an', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const black = []
  for (const line of r.stderr.split(/\r?\n/)) {
    const m = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)\s+black_duration:\s*([\d.]+)/.exec(line)
    if (m) black.push({ start: num(m[1]), end: num(m[2]), duration: num(m[3]) })
  }
  return black
}

/** 静帧（画面冻住）检测。 */
export async function detectFreeze(ffmpegBin, file, opts = {}) {
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-vf', 'freezedetect=n=-60dB:d=0.8', '-map', '0:v', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const text = r.stderr
  const starts = [...text.matchAll(/freeze_start[:=]\s*([\d.]+)/g)].map((m) => num(m[1]))
  const durs = [...text.matchAll(/freeze_duration[:=]\s*([\d.]+)/g)].map((m) => num(m[1]))
  return starts.map((start, i) => ({ start, duration: durs[i] }))
}

/** 静音（无人声）检测。 */
export async function detectSilence(ffmpegBin, file, opts = {}) {
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-af', 'silencedetect=noise=-50dB:d=0.6', '-vn', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  return collectRanges(r.stderr, /silence_start:\s*([\d.-]+)/, /silence_end:\s*([\d.]+)/, /silence_duration:\s*([\d.]+)/)
}

/** 音频峰值电平（dB）。用于抓爆音。 */
export async function peakLevel(ffmpegBin, file, opts = {}) {
  const r = await run(ffmpegBin, [
    '-hide_banner', '-i', file,
    '-af', 'astats=metadata=1:reset=0', '-vn', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const peaks = [...r.stderr.matchAll(/Peak level dB:\s*(-?[\d.]+)/g)].map((m) => num(m[1]))
  if (peaks.length === 0) return null
  return Math.max(...peaks.filter((v) => Number.isFinite(v)))
}

/**
 * 响度测量（EBU R128 / ITU-R BS.1770）。
 *
 * 返回 { integratedLUFS, lra, truePeak }。取 stderr 里最后一次 Summary 的值
 * （ebur128 会周期性打印瞬时值，只认最后那组）。
 */
export async function measureLoudness(ffmpegBin, file, opts = {}) {
  const r = await run(ffmpegBin, [
    '-hide_banner', '-nostats', '-i', file,
    '-af', 'ebur128=peak=true', '-vn', '-f', 'null', '-',
  ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
  const text = `${r.stdout}${r.stderr}`
  const last = (re) => {
    const all = [...text.matchAll(re)]
    return all.length ? all[all.length - 1][1] : null
  }
  const parse = (v) => (v === null ? null : v === '-inf' ? -Infinity : Number.parseFloat(v))
  return {
    integratedLUFS: parse(last(/^\s*I:\s*(-?[\d.]+|-inf)\s*LUFS/gm)),
    lra: parse(last(/^\s*LRA:\s*(-?[\d.]+|-inf)\s*LU/gm)),
    truePeak: parse(last(/^\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/gm)),
  }
}

/**
 * 安全区侵占检测：取画面外侧 6% 条带，若条带内亮度动态范围很大，说明有内容压到了边缘。
 * 这是「文字出框」的代理指标，不做 OCR —— 便宜、可复现、不需要额外依赖。
 */
export async function detectSafeArea(ffmpegBin, file, duration, opts = {}) {
  const band = 0.06
  const samples = 8
  const step = Math.max(duration / samples, 0.1)
  const results = []
  for (const [name, crop] of [
    ['top', `crop=iw:ih*${band}:0:0`],
    ['bottom', `crop=iw:ih*${band}:0:ih-ih*${band}`],
    ['left', `crop=iw*${band}:ih:0:0`],
    ['right', `crop=iw*${band}:ih:iw-iw*${band}`],
  ]) {
    const vf = `fps=1/${step},${crop},signalstats,metadata=print`
    const r = await run(ffmpegBin, [
      '-hide_banner', '-i', file, '-vf', vf, '-an', '-frames:v', String(samples), '-f', 'null', '-',
    ], { timeoutMs: opts.timeoutMs ?? 180000, signal: opts.signal })
    const combined = r.stdout + r.stderr
    const maxes = [...combined.matchAll(/YMAX=(\d+)/g)].map((m) => num(m[1]))
    const mins = [...combined.matchAll(/YMIN=(\d+)/g)].map((m) => num(m[1]))
    if (maxes.length && mins.length) {
      const span = Math.max(...maxes) - Math.min(...mins)
      results.push({ side: name, span })
    }
  }
  return results
}
