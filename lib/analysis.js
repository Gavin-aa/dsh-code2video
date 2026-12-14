/**
 * 看片与对比。
 *
 * inspect —— 抽帧 + 可选联系表，让模型真的「看见」渲染结果（帧写到磁盘，由 read_image 打开）。
 * diff    —— 用 ffmpeg 的 PSNR 统计逐帧比较两次渲染，回答「改动真的生效了吗、有没有弄坏别处」。
 */
import { join } from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
import {
  contactSheet, extractFrames, parseTime, probe, run,
} from './ffmpeg.js'
import { resolveFfmpeg, resolveFfprobe } from './resolve.js'
import { verify } from './verify.js'

/** 默认看三处：5%、中点、95%（避开首帧常见空白与末帧黑场）。 */
function defaultTimes(duration) {
  if (!duration) return [0, 0.5, 1]
  return [duration * 0.05, duration * 0.5, duration * 0.95]
}

/** 看片。返回元数据 + 帧路径 +（可选）联系表路径。 */
export async function inspect(o, ctx = {}) {
  const config = o.config ?? {}
  const ff = resolveFfmpeg(config)
  const fp = resolveFfprobe(config)
  const path = o.path

  const meta = await probe(ff.path, fp?.path, path, { signal: ctx.signal })
  if (!meta.ok) return { ok: false, reason: '无法读取视频元数据', meta }

  const dir = o.frameDir ?? join(o.workDir ?? '.', 'frames')
  mkdirSync(dir, { recursive: true })

  const duration = meta.duration ?? 0
  const rawTimes = o.at?.length ? o.at : defaultTimes(duration)
  const times = rawTimes
    .map((t) => parseTime(t, duration))
    .filter((t) => Number.isFinite(t) && t >= 0 && (duration === 0 || t <= duration + 0.05))

  const frames = await extractFrames(ff.path, path, times, dir, 'frame', { signal: ctx.signal })

  let sheetPath = null
  if (o.contactSheet && duration > 0.2) {
    sheetPath = await contactSheet(ff.path, path, duration, join(dir, 'contact-sheet.png'), { signal: ctx.signal })
  }

  return { ok: true, meta, frames, sheetPath }
}

const round = (n, p = 2) => Math.round(n * 10 ** p) / 10 ** p

/**
 * 逐帧比较两次渲染。
 * PSNR 越高越像；inf 表示逐像素完全相同。
 */
export async function diff(o, ctx = {}) {
  const config = o.config ?? {}
  const ff = resolveFfmpeg(config)
  const fp = resolveFfprobe(config)

  const a = await probe(ff.path, fp?.path, o.a, { signal: ctx.signal })
  const b = await probe(ff.path, fp?.path, o.b, { signal: ctx.signal })
  if (!a.ok || !b.ok) return { ok: false, reason: '至少一个文件无法读取', a, b }

  const structural = []
  if (a.width !== b.width || a.height !== b.height) structural.push(`分辨率 ${a.width}x${a.height} → ${b.width}x${b.height}`)
  if (a.fps !== b.fps) structural.push(`帧率 ${a.fps} → ${b.fps}`)
  const dDur = (b.duration ?? 0) - (a.duration ?? 0)
  if (Math.abs(dDur) > 0.05) structural.push(`时长 ${round(a.duration)}s → ${round(b.duration)}s`)

  let psnrAvg = null
  const changedFrames = []

  if (structural.length === 0) {
    // 关键：stats_file 里不能出现盘符冒号 —— ffmpeg 的 filtergraph 用 ':' 分隔参数。
    // 所以一律用相对文件名 + cwd 指定目录，不做任何转义。
    const statsName = 'psnr-frame.log'
    const r = await run(ff.path, [
      '-hide_banner', '-i', o.a, '-i', o.b,
      '-lavfi', `psnr=stats_file=${statsName}`,
      '-f', 'null', '-',
    ], { cwd: o.workDir, timeoutMs: 300000, signal: ctx.signal })

    const avg = /average:\s*([\d.]+|inf)/i.exec(r.stderr)
    if (avg) psnrAvg = avg[1].toLowerCase() === 'inf' ? Infinity : Number.parseFloat(avg[1])

    // 逐帧 PSNR：低于 45 dB 视为这一帧有可见变化
    try {
      const text = readFileSync(join(o.workDir ?? '.', statsName), 'utf8')
      const fps = a.fps || 30
      for (const line of text.split(/\r?\n/)) {
        const n = /n:(\d+)/.exec(line)
        const p = /psnr_avg:([\d.]+|inf)/i.exec(line)
        if (!n || !p) continue
        const value = p[1].toLowerCase() === 'inf' ? Infinity : Number.parseFloat(p[1])
        if (value < 45) changedFrames.push({ frame: Number(n[1]), time: round(Number(n[1]) / fps), psnr: value === Infinity ? null : round(value, 2) })
      }
    } catch { /* 没有 stats 文件就只给总量 */ }
  }

  // 质量回归判断：同一套质检，b 的分数低于 a 就是改坏了
  let regressed = false
  let quality = null
  if (o.checkQuality) {
    const va = await verify({ path: o.a, config }, ctx)
    const vb = await verify({ path: o.b, config }, ctx)
    quality = { before: va.score, after: vb.score }
    regressed = vb.score + 1e-9 < va.score
  }

  let verdict
  if (structural.length > 0) verdict = 'changed'
  else if (psnrAvg !== null && (psnrAvg === Infinity || psnrAvg > 60) && changedFrames.length === 0) verdict = 'identical'
  else if (regressed) verdict = 'regressed'
  else verdict = 'changed'

  return {
    ok: true,
    verdict,
    structural,
    psnrAvg: psnrAvg === Infinity ? 'inf' : psnrAvg,
    changedFrames: changedFrames.slice(0, 40),
    changedFrameCount: changedFrames.length,
    quality,
    regressed,
  }
}
