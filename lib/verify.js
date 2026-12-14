/**
 * 质检：把「片子看着不对」变成可复现的失败项 + 可执行的修复建议。
 *
 * 全部使用确定性手段（ffmpeg 检测器），不调用任何模型，因此同一份输入永远给同一个分数。
 * 这是这套集成真正的差异点：渲染好坏由分数说话，不由模型自评。
 */
import {
  detectBlack, detectFreeze, detectSilence, detectSafeArea, peakLevel, probe, measureLoudness,
} from './ffmpeg.js'
import { detectSync } from './sync.js'
import { taste } from './taste.js'
import { resolveFfmpeg, resolveFfprobe } from './resolve.js'

const SEVERITY_WEIGHT = { error: 0.25, warn: 0.08 }

function round(n, p = 3) {
  const f = 10 ** p
  return Math.round(n * f) / f
}

/**
 * @param {object} o
 * @param {string} o.path
 * @param {object} o.config
 * @param {object} [o.expect]  { durationSec, fps, minSafeArea }
 * @param {string[]} [o.checks]
 */
export async function verify(o, ctx = {}) {
  const config = o.config ?? {}
  const ff = resolveFfmpeg(config)
  const fp = resolveFfprobe(config)
  const path = o.path
  const checks = o.checks?.length
    ? o.checks
    : ['black', 'freeze', 'silence', 'clip', 'loudness', 'safe-area', 'sync', 'taste']

  const meta = await probe(ff.path, fp?.path, path, { signal: ctx.signal })
  if (!meta.ok) {
    return {
      ok: false,
      score: 0,
      passed: false,
      failures: [{ check: 'probe', severity: 'error', detail: '无法读取视频元数据', fix: '确认文件是完整编码的 mp4，且 ffmpeg 可用' }],
      skipped: [],
      meta,
    }
  }

  const failures = []
  const skipped = []
  const duration = meta.duration ?? 0

  const want = (c) => checks.includes(c)
  const signal = ctx.signal

  if (want('black')) {
    const black = await detectBlack(ff.path, path, { signal })
    for (const b of black) {
      const pct = duration ? b.duration / duration : 0
      const leading = (b.start ?? 0) <= 0.12
      // 片头黑场是正常手法：从 0 开始且不到 0.8s 的一律不算失败
      if (leading && b.duration <= 0.8) continue
      const severity = pct > 0.5 || b.duration > 0.8 ? 'error' : 'warn'
      failures.push({
        check: 'black',
        severity,
        at: round(b.start, 2),
        detail: `${round(b.duration, 2)}s 全黑画面（占时长 ${round(pct * 100, 1)}%）`,
        fix: '检查该时间段的场景是否漏画内容、图层可见性/透明度是否为 0，或渲染分辨率与画布不匹配导致全黑导出',
      })
    }
  }

  if (want('freeze')) {
    const freezes = await detectFreeze(ff.path, path, { signal })
    for (const f of freezes) {
      const d = f.duration ?? 0
      if (d < 1.2) continue
      failures.push({
        check: 'freeze',
        severity: d > 3 ? 'error' : 'warn',
        at: round(f.start, 2),
        detail: `画面冻结 ${round(d, 2)}s`,
        fix: '该镜头可能动画时长写错、时间轴重复帧，或 animate 目标值未变化；给这一镜补位移/透明度变化',
      })
    }
  }

  if (want('silence')) {
    if (!meta.audio) {
      skipped.push({ check: 'silence', reason: '无音频轨' })
    } else {
      const sil = await detectSilence(ff.path, path, { signal })
      const total = sil.reduce((s, r) => s + (r.duration ?? 0), 0)
      const pct = duration ? total / duration : 0
      if (pct > 0.95) {
        failures.push({
          check: 'silence', severity: 'error', at: 0,
          detail: '整片静音',
          fix: '音频轨为空或配音未成功合成，检查 TTS 输出的路径与采样率',
        })
      } else if (pct > 0.4) {
        failures.push({
          check: 'silence', severity: 'warn', at: round(sil[0].start ?? 0, 2),
          detail: `静音占比 ${round(pct * 100, 1)}%`,
          fix: '确认留白是设计意图；若配了旁白，检查旁白是否被裁短或时间轴对不上',
        })
      }
    }
  }

  if (want('clip')) {
    if (!meta.audio) {
      skipped.push({ check: 'clip', reason: '无音频轨' })
    } else {
      const peak = await peakLevel(ff.path, path, { signal })
      if (peak !== null && peak > -0.5) {
        failures.push({
          check: 'clip', severity: 'warn', at: 0,
          detail: `峰值电平 ${round(peak, 1)} dB，接近或达到 0 dB`,
          fix: '给音频轨降 3–6 dB，或在合成前加 loudnorm 归一化',
        })
      }
    }
  }

  if (want('loudness')) {
    if (!meta.audio) {
      skipped.push({ check: 'loudness', reason: '无音频轨，无法测响度' })
    } else {
      const m = await measureLoudness(ff.path, path, { signal })
      const target = o.expect?.targetLUFS ?? -14
      if (m.integratedLUFS === null) {
        skipped.push({ check: 'loudness', reason: 'ebur128 未返回积分响度' })
      } else {
        const dev = Math.abs(m.integratedLUFS - target)
        const measured = `${m.integratedLUFS.toFixed(1)} LUFS(I), LRA ${Number.isFinite(m.lra) ? m.lra.toFixed(1) : '?'} LU, 真峰 ${Number.isFinite(m.truePeak) ? m.truePeak.toFixed(1) : '?'} dBTP`
        if (dev > 6) {
          failures.push({
            check: 'loudness', severity: 'error', at: 0,
            detail: `积分响度偏离目标 ${dev.toFixed(1)} LU（目标 ${target}，实测 ${measured}）`,
            fix: '做两遍 loudnorm（单遍是动态模式会压瞬态）：第一遍测，第二遍用测得的 measured_* 做线性归一；'
              + '归一后补 -ar 48000，避免 loudnorm 内部升到 192kHz 后漏进 AAC',
          })
        } else if (dev > 3) {
          failures.push({
            check: 'loudness', severity: 'warn', at: 0,
            detail: `积分响度偏离目标 ${dev.toFixed(1)} LU（目标 ${target}，实测 ${measured}）`,
            fix: '按 loudnorm 两遍法归一到目标；平台会在上传后再压一次，偏离会被放大',
          })
        }
        if (Number.isFinite(m.truePeak) && m.truePeak > -1) {
          failures.push({
            check: 'loudness', severity: 'warn', at: 0,
            detail: `真峰 ${m.truePeak.toFixed(1)} dBTP，高于 -1.0 dBTP 容易在转码后削波`,
            fix: '在 loudnorm 里设 TP=-1.5；若是配乐叠人声导致，先给音乐轨降 3–6 dB 再混',
          })
        }
      }
    }
  }

  if (want('safe-area')) {
    const bands = await detectSafeArea(ff.path, path, duration, { signal })
    for (const b of bands) {
      if (b.span > 40) {
        failures.push({
          check: 'safe-area', severity: 'warn', at: 0,
          detail: `${b.side} 边缘 6% 区域亮度动态范围 ${b.span}（疑似内容压在边框上）`,
          fix: '给该侧留出安全边距；标题/字幕容器加 padding，或整体缩放 0.94 后重新排版',
        })
      }
    }
  }

  const TASTE_METRICS = ['motion-density', 'still-window', 'saturation-budget', 'end-still', 'text-height', 'focus-compete', 'cps']
  if (checks.includes('taste') || TASTE_METRICS.some((c) => want(c))) {
    // 'taste' 是家族开关，展开成两个最稳的指标；其余需显式点名
    const wanted = checks.includes('taste')
      ? ['motion-density', 'still-window', ...checks.filter((c) => TASTE_METRICS.includes(c))]
      : checks.filter((c) => TASTE_METRICS.includes(c))
    const t = await taste({
      ffmpegBin: ff.path,
      path,
      fps: meta.fps ?? 30,
      duration,
      dir: o.dir,
      subtitlesText: o.subtitlesText,
      wanted,
    }, { signal })
    failures.push(...t.failures)
    skipped.push(...t.skipped)
  }

  if (want('sync')) {
    if (!meta.audio) {
      skipped.push({ check: 'sync', reason: '无音频轨，无法判定音画同步' })
    } else {
      try {
        const s = await detectSync(ff.path, path, meta.fps ?? 30, { signal })
        if (!s.decided) {
          skipped.push({ check: 'sync', reason: '音画两条包络无共同结构（可能是纯配乐/纯环境音），不足以判定偏移' })
        } else if (Math.abs(s.offsetSec) > 0.4 && Math.abs(s.correlation) > 0.25) {
          failures.push({
            check: 'sync',
            severity: Math.abs(s.offsetSec) > 0.8 ? 'error' : 'warn',
            at: 0,
            detail: `音画偏移约 ${s.offsetSec}s（包络相关度 ${s.correlation}）`,
            fix: '把音频整体前后挪动这个偏移量；若是配音驱动，检查字级时间戳起算点（TTS 前置静音、首帧延迟）是否与画面 0 点一致',
          })
        }
      } catch (error) {
        skipped.push({ check: 'sync', reason: `检测失败：${error?.message ?? error}` })
      }
    }
  }

  if (o.expect?.durationSec !== undefined && duration) {
    const delta = Math.abs(duration - o.expect.durationSec)
    if (delta > Math.max(0.5, o.expect.durationSec * 0.05)) {
      failures.push({
        check: 'duration', severity: 'warn', at: 0,
        detail: `时长 ${round(duration, 2)}s，与预期 ${o.expect.durationSec}s 差 ${round(delta, 2)}s`,
        fix: '检查 fps 与帧数设置，或镜头时长之和不等于总时长',
      })
    }
  }

  const penalty = failures.reduce((s, f) => s + (SEVERITY_WEIGHT[f.severity] ?? 0), 0)
  const score = Math.max(0, round(1 - penalty))
  const passed = !failures.some((f) => f.severity === 'error') && score >= 0.8

  return { ok: true, score, passed, failures, skipped, meta }
}
