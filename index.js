/**
 * @local/dsh-code2video —— 代码生成视频的引擎层。
 *
 * 四个工具：
 *   video_render  起一次渲染（Manim / Remotion），出 MP4 + 自动抽 3 帧
 *   video_inspect 读元数据 + 定点抽帧 + 可选联系表，让模型真的「看见」
 *   video_verify  确定性质检：黑帧/静帧/静音/爆音/安全区，带 fix 建议
 *   video_diff    两次渲染逐帧 PSNR 对比，识别 identical / changed / regressed
 *
 * 设计约定：
 *  - 不 import 任何 @deepseek-ai 包（与 dsh-research-preset 一致），只需 ctx。
 *    defineTool 从 DSH_INSTALL_DIR 解析，取不到就降级成恒等函数 —— 工具定义本身
 *    就是定义在文档里描述的那个普通对象形状。
 *  - 图像不塞进工具结果，只返回路径，由 read_image 打开：结果有界、不烧 token。
 */
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'

import { renderManim, renderRemotion, detectEngine, hashTree, hashFile, envFingerprint, writeManifest } from './lib/render.js'
import { inspect, diff } from './lib/analysis.js'
import { verify } from './lib/verify.js'
import { artifactRoot, makeRunDirs, resolveFfmpeg } from './lib/resolve.js'

/** Cordis 插件名，出现在 Loader 诊断里。 */
export const name = 'code2video'

/** 需要的服务；缺任何一个这一行就保持休眠，而不是抛错。 */
export const inject = ['tools', 'fs', 'workingDirectory']

/** 从 dsh 安装目录解析 defineTool；失败时降级为恒等。 */
function resolveDefineTool() {
  const anchor = process.env.DSH_INSTALL_DIR
    ? join(process.env.DSH_INSTALL_DIR, 'package.json')
    : import.meta.url
  try {
    const req = createRequire(anchor)
    const mod = req('@deepseek-ai/dsh-tools')
    if (typeof mod?.defineTool === 'function') return mod.defineTool
  } catch { /* 落到降级 */ }
  return (definition) => definition
}

const TEXT = (text) => [{ type: 'text', text }]
const fmt = (n, p = 2) => (Number.isFinite(n) ? Number(n.toFixed(p)) : n)

/** 工作目录：优先用会话 cwd，取不到就 process.cwd()。 */
async function sessionCwd(ctx, exec) {
  try {
    if (exec?.agent && ctx.workingDirectory?.ensure) {
      return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    }
  } catch { /* 忽略，用兜底 */ }
  return process.cwd()
}

export function apply(ctx, config = {}) {
  const defineTool = resolveDefineTool()
  const cfg = {
    ffmpegPath: config.ffmpegPath || '',
    manimPython: config.manimPython || '',
    artifactRoot: config.artifactRoot || '',
    defaultEngine: config.defaultEngine || '',
    renderTimeoutMs: Number(config.renderTimeoutMs) || 900000,
  }

  /* ---------------------------------------------------------------- render */
  ctx.tools.register(defineTool({
    name: 'video_render',
    description: 'Render a video from source code and return the MP4 path plus three extracted stills. '
      + 'Engines: manim (Python scene) or remotion (React composition). '
      + 'Long renders run to completion or hit a timeout; a timed-out render returns its log tail so you can shrink scope. '
      + 'Afterwards open the returned stills with read_image: a render that exited 0 can still look wrong.',
    parameters: {
      project: { type: 'string', required: true, description: 'Directory containing the video source. Relative paths use the Session working directory.' },
      engine: { type: 'string', description: "manim or remotion. Omit to detect from the project (scene.py/main.py → manim, remotion dependency → remotion)." },
      outName: { type: 'string', description: 'Base name for the output file and working directory.' },
      quality: { type: 'string', description: 'manim only: low (480p15), medium (720p30), high (1080p60). Defaults to low.' },
      file: { type: 'string', description: 'manim only: scene file relative to project. Defaults to scene.py.' },
      scene: { type: 'string', description: 'manim only: Scene class name. Defaults to the file basename.' },
      entry: { type: 'string', description: 'remotion only: entry point relative to project. Defaults to src/index.ts.' },
      compositionId: { type: 'string', description: 'remotion only: composition id. Defaults to Main.' },
      timeoutMs: { type: 'number', description: 'Hard timeout for the render. Defaults to the plugin setting (900000).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          engine: { type: 'string' },
          outPath: { type: 'string' },
          frames: { type: 'array', items: { type: 'string' } },
          sheetPath: { type: 'string' },
          manifestPath: { type: 'string' },
          durationMs: { type: 'number' },
          command: { type: 'string' },
          timedOut: { type: 'boolean' },
          logTail: { type: 'string' },
        },
      },
      render: (_a, v) => TEXT(v.ok
        ? `rendered with ${v.engine} in ${fmt(v.durationMs / 1000, 1)}s\nmp4: ${v.outPath}\n` +
          `stills:\n${v.frames.map((f) => `- ${f}`).join('\n')}` +
          (v.sheetPath ? `\ncontact sheet: ${v.sheetPath}` : '') +
          `\nopen the stills with read_image before you trust this render`
        : `render failed (${v.engine})${v.timedOut ? ' — timed out' : ''}\n${v.logTail ?? ''}`),
    },
    async execute(args, exec) {
      const cwd = await sessionCwd(ctx, exec)
      const projectDir = resolve(cwd, args.project)
      const engineUsed = args.engine || detectEngine(projectDir) || cfg.defaultEngine
      if (!engineUsed) {
        return { ok: false, engine: 'unknown', frames: [], durationMs: 0, logTail: '无法判断引擎：工程里既没有 scene.py/main.py，也没有 remotion 依赖。请显式传 engine。' }
      }
      const root = artifactRoot({ artifactRoot: cfg.artifactRoot }, cwd)
      const { dir, frameDir, tmpDir } = makeRunDirs(root, args.outName || `${engineUsed}-render`)
      const outName = args.outName || 'out'
      const timeoutMs = args.timeoutMs ?? cfg.renderTimeoutMs

      const common = { project: projectDir, outName, workDir: dir, frameDir, tmpDir, timeoutMs }
      const result = engineUsed === 'manim'
        ? await renderManim({ ...common, file: args.file, scene: args.scene, quality: args.quality }, cfg, exec)
        : await renderRemotion({ ...common, entry: args.entry, compositionId: args.compositionId }, cfg, exec)

      let frames = []
      let sheetPath = null
      let manifestPath = null

      if (result.ok && result.outPath) {
        const looked = await inspect({ path: result.outPath, config: cfg, frameDir, contactSheet: true }, exec)
        frames = (looked.frames ?? []).map((f) => f.path)
        sheetPath = looked.sheetPath ?? null
        const tree = hashTree(projectDir)
        const outSha256 = hashFile(result.outPath)
        manifestPath = writeManifest(dir, {
          // schema 2：整树 hash + 输出 hash + 环境指纹。旧 manifest 缺这三样，
          // 证明不了「重渲一字节不差」，所以必须用 schema 字段区分两代。
          schema: 2,
          engine: result.engine,
          command: result.command,
          outPath: result.outPath,
          outSha256,
          projectTreeSha256: tree.sha256,
          projectFileCount: tree.fileCount,
          skippedLargeFiles: tree.skippedLarge,
          env: envFingerprint(projectDir, result.engine, cfg),
          spec: {
            width: looked.meta.width,
            height: looked.meta.height,
            fps: looked.meta.fps,
            durationSec: looked.meta.duration,
            videoCodec: looked.meta.videoCodec,
            audio: looked.meta.audio,
          },
          propsSha256: null,
          deterministic: Boolean(outSha256 && tree.sha256),
          durationMs: result.durationMs,
          renderedAt: new Date().toISOString(),
        })
      }

      return {
        ok: result.ok,
        engine: result.engine,
        outPath: result.outPath ?? undefined,
        frames,
        sheetPath: sheetPath ?? undefined,
        manifestPath: manifestPath ?? undefined,
        durationMs: result.durationMs,
        command: result.command,
        timedOut: result.timedOut || undefined,
        logTail: result.ok ? undefined : result.logTail,
      }
    },
  }))

  /* --------------------------------------------------------------- inspect */
  ctx.tools.register(defineTool({
    name: 'video_inspect',
    description: 'Read a rendered video and write stills to disk: duration, fps, size, audio, plus frames at chosen times '
      + 'and optionally a 12-frame contact sheet. Frames are paths; open them with read_image. '
      + 'Run this after every render — it is how you find out what a viewer actually sees.',
    parameters: {
      path: { type: 'string', required: true, description: 'Video file path.' },
      at: { type: 'array', items: { type: 'string' }, description: "Times as '3.5', '00:03.5' or 'p50'. Defaults to first, middle, last." },
      contactSheet: { type: 'boolean', description: 'Also write one 4x3 contact sheet PNG.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          duration: { type: 'number' },
          fps: { type: 'number' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          videoCodec: { type: 'string' },
          audio: { type: 'string' },
          frames: { type: 'array', items: { type: 'string' } },
          sheetPath: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      render: (_a, v) => TEXT(v.ok
        ? `${v.width}x${v.height} ${fmt(v.fps, 1)}fps ${fmt(v.duration, 2)}s ${v.videoCodec ?? ''} audio=${v.audio ?? 'none'}\n` +
          v.frames.map((f) => `frame ${f}`).join('\n') +
          (v.sheetPath ? `\ncontact sheet ${v.sheetPath}` : '')
        : `inspect failed: ${v.reason ?? 'unknown'}`),
    },
    async execute(args, exec) {
      const cwd = await sessionCwd(ctx, exec)
      const root = artifactRoot({ artifactRoot: cfg.artifactRoot }, cwd)
      const { frameDir } = makeRunDirs(root, 'inspect')
      const looked = await inspect({ path: resolve(cwd, args.path), config: cfg, frameDir, at: args.at, contactSheet: args.contactSheet }, exec)
      if (!looked.ok) return { ok: false, frames: [], reason: looked.reason }
      const m = looked.meta
      return {
        ok: true,
        duration: m.duration, fps: m.fps, width: m.width, height: m.height,
        videoCodec: m.videoCodec,
        audio: m.audio ? `${m.audio.codec}/${m.audio.channels}ch` : undefined,
        frames: looked.frames.map((f) => f.path),
        sheetPath: looked.sheetPath ?? undefined,
      }
    },
  }))

  /* ---------------------------------------------------------------- verify */
  ctx.tools.register(defineTool({
    name: 'video_verify',
    description: 'Run deterministic quality checks on a rendered video and return a score with per-failure fixes. '
      + 'Checks: black frames, frozen frames, silence, audio clipping, loudness (EBU R128), safe-area intrusion, and audio/frame sync offset. '
      + 'A render that exits successfully can still fail here — treat a failing score as a compile error, not a suggestion. '
      + 'Machine checks cannot tell whether the words on screen are correct; review frames yourself for that.',
    parameters: {
      path: { type: 'string', required: true, description: 'Video file path.' },
      checks: { type: 'array', items: { type: 'string' }, description: "Subset of black, freeze, silence, clip, loudness, safe-area, sync, taste, motion-density, still-window, saturation-budget. 'taste' expands to motion-density + still-window. Defaults to all of them except the opt-in taste metrics." },
      expectDuration: { type: 'number', description: 'Intended duration in seconds; a large deviation is reported.' },
      targetLUFS: { type: 'number', description: 'Target integrated loudness for the loudness check. Defaults to -14 (short video); use -16 for long form.' },
      subtitles: { type: 'string', description: 'SRT path. Needed for the cps check (characters per second, minimum cue length, caption gaps).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          score: { type: 'number' },
          passed: { type: 'boolean' },
          failures: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                check: { type: 'string' },
                severity: { type: 'string' },
                at: { type: 'number' },
                detail: { type: 'string' },
                fix: { type: 'string' },
              },
            },
          },
          skipped: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_a, v) => {
        const lines = [`score ${v.score}  ${v.passed ? 'PASSED' : 'FAILED'}`]
        for (const f of v.failures) lines.push(`[${f.severity}] ${f.check}${f.at !== undefined ? ` @${f.at}s` : ''}: ${f.detail}\n  fix: ${f.fix}`)
        if (v.skipped.length) lines.push(`skipped: ${v.skipped.join(', ')}`)
        return TEXT(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const cwd = await sessionCwd(ctx, exec)
      let subtitlesText
      if (args.subtitles) {
        try {
          subtitlesText = readFileSync(resolve(cwd, args.subtitles), 'utf8')
        } catch {
          subtitlesText = undefined // 读不到就当没提供，cps 会报 skipped 说明原因
        }
      }
      const r = await verify({
        path: resolve(cwd, args.path),
        config: cfg,
        checks: args.checks,
        dir: cwd,
        subtitlesText,
        expect: { durationSec: args.expectDuration, targetLUFS: args.targetLUFS },
      }, exec)
      return {
        score: r.score,
        passed: r.passed,
        failures: r.failures.map((f) => ({ check: f.check, severity: f.severity, at: f.at, detail: f.detail, fix: f.fix })),
        skipped: r.skipped.map((s) => `${s.check}: ${s.reason}`),
      }
    },
  }))

  /* ------------------------------------------------------------------ diff */
  ctx.tools.register(defineTool({
    name: 'video_diff',
    description: 'Compare two renders frame by frame with PSNR to prove what a change actually did. '
      + 'verdict identical means no pixel changed; changed lists the frames that moved; regressed means the quality score dropped. '
      + 'Use it after every fix so you can show the change landed and nothing else broke.',
    parameters: {
      a: { type: 'string', required: true, description: 'Baseline video path.' },
      b: { type: 'string', required: true, description: 'New video path.' },
      checkQuality: { type: 'boolean', description: 'Also re-run quality checks on both and report a regression. Slower.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          verdict: { type: 'string' },
          psnrAvg: { type: 'string' },
          changedFrameCount: { type: 'integer' },
          changedFrames: { type: 'array', items: { type: 'string' } },
          structural: { type: 'array', items: { type: 'string' } },
          quality: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      render: (_a, v) => TEXT([
        `verdict: ${v.verdict}`,
        v.psnrAvg ? `average PSNR: ${v.psnrAvg}` : '',
        `changed frames: ${v.changedFrameCount}`,
        v.changedFrames.length ? v.changedFrames.slice(0, 12).join('\n') : '',
        v.structural.length ? `structural: ${v.structural.join('; ')}` : '',
        v.quality ? `quality: ${v.quality}` : '',
      ].filter(Boolean).join('\n')),
    },
    async execute(args, exec) {
      const cwd = await sessionCwd(ctx, exec)
      const root = artifactRoot({ artifactRoot: cfg.artifactRoot }, cwd)
      const { dir } = makeRunDirs(root, 'diff')
      const r = await diff({
        a: resolve(cwd, args.a),
        b: resolve(cwd, args.b),
        config: cfg,
        workDir: dir,
        checkQuality: args.checkQuality,
      }, exec)
      if (!r.ok) return { verdict: 'unknown', psnrAvg: undefined, changedFrameCount: 0, changedFrames: [], structural: [], quality: undefined, reason: r.reason }
      return {
        verdict: r.verdict,
        psnrAvg: String(r.psnrAvg),
        changedFrameCount: r.changedFrameCount,
        changedFrames: (r.changedFrames ?? []).map((f) => `${f.time}s (psnr ${f.psnr ?? 'n/a'})`),
        structural: r.structural,
        quality: r.quality ? `before ${r.quality.before} → after ${r.quality.after}` : undefined,
      }
    },
  }))
}
