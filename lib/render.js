/**
 * 引擎适配层：Manim（Python）与 Remotion（Node/React）。
 *
 * 两个关键实现约束（来自本机实测）：
 *  1. Remotion 的 TEMP 必须指到工作盘的目录，继承父进程的 C:\Users\...\.dsh 会让
 *     ffmpeg 子进程写 pre-encode.mp4 时报 EACCES。
 *  2. Manim 需要 PATH 里能找到 ffmpeg，否则拼不出 mp4。
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { run } from './ffmpeg.js'
import { resolveFfmpeg, resolveManimPython } from './resolve.js'

/** 在目录里找最新生成的 mp4（Manim 的输出路径随质量档变化，不硬编码）。 */
function newestMp4(dir) {
  if (!existsSync(dir)) return null
  let best = null
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (extname(entry.name).toLowerCase() === '.mp4') {
        const m = statSync(p).mtimeMs
        if (!best || m > best.mtimeMs) best = { path: p, mtimeMs: m }
      }
    }
  }
  walk(dir)
  return best?.path ?? null
}

/** 整树 hash 时要跳过的目录：依赖、产物、VCS。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'out', 'dist', 'build', '.next', '.cache',
  '.code2video', 'media', '__pycache__', '.venv', 'venv',
])

/** 单个文件 sha256（小写十六进制）。 */
export function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 整棵工程树的确定性 hash。
 *
 * 为什么不能只 hash 入口文件：一个 Remotion 工程有几十个组件，改任何一个组件，
 * 只 hash 入口的 manifest 都察觉不到 —— 那样「同一份源码」这句话就是空话。
 *
 * 规则：按相对路径排序后逐个计入 `相对路径\0内容hash`，跳过依赖与产物目录；
 * 超过 maxFileBytes 的文件只计路径与大小（避免把几百 MB 素材读进内存），并单独计数。
 */
export function hashTree(projectDir, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? 8 * 1024 * 1024
  const root = resolve(projectDir)
  const entries = []
  let skippedLarge = 0
  const walk = (dir) => {
    let items
    try { items = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const item of items) {
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue
        walk(join(dir, item.name))
      } else if (item.isFile()) {
        const full = join(dir, item.name)
        const rel = full.slice(root.length + 1).split('\\').join('/')
        let size = 0
        try { size = statSync(full).size } catch { continue }
        if (size > maxFileBytes) { skippedLarge++; entries.push(`${rel}\0size:${size}`); continue }
        try { entries.push(`${rel}\0${hashFile(full)}`) } catch { /* 读不到就跳过，不计入 */ }
      }
    }
  }
  walk(root)
  entries.sort()
  const sha256 = createHash('sha256').update(entries.join('\n')).digest('hex')
  return { sha256, fileCount: entries.length, skippedLarge }
}

/** 环境指纹：换机器/换字体/换引擎版本导致画面悄悄变化时，manifest 里能看出来。 */
export function envFingerprint(projectDir, engine, config = {}) {
  const env = {
    schema: 2,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
  }
  const ff = resolveFfmpeg(config)
  const v = spawnSync(ff.path, ['-version'], { encoding: 'utf8', windowsHide: true })
  if (v?.stdout) {
    const first = v.stdout.split(/\r?\n/)[0] ?? ''
    env.ffmpeg = first.replace(/^ffmpeg version\s*/, '').trim().slice(0, 80)
  }
  if (engine === 'remotion') {
    try {
      const pkg = JSON.parse(readFileSync(join(resolve(projectDir), 'package.json'), 'utf8'))
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
      env.remotion = deps.remotion ?? deps['@remotion/cli'] ?? null
    } catch { env.remotion = null }
  }
  if (engine === 'manim') {
    const py = resolveManimPython(config)
    env.manimPython = py.path
    // 从 dist-info 目录名读版本，不启子进程（省一次 ~1s 的 python 冷启动）
    const sitePackages = join(dirname(dirname(py.path)), 'Lib', 'site-packages')
    try {
      const found = readdirSync(sitePackages).find((n) => /^manim-[\d.]+\.dist-info$/.test(n))
      env.manim = found ? found.replace(/^manim-/, '').replace(/\.dist-info$/, '') : null
    } catch { env.manim = null }
  }
  return env
}

/** 把一次渲染的关键事实落盘，便于日后审计「重渲是否一字节不差」。schema 2。 */
export function writeManifest(dir, data) {
  const path = join(dir, 'render-manifest.json')
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf8')
  return path
}

/** 探测工程类型，给 router 一个建议（模型仍可覆盖）。 */
export function detectEngine(projectDir) {
  if (existsSync(join(projectDir, 'scene.py')) || existsSync(join(projectDir, 'main.py'))) return 'manim'
  const pkg = join(projectDir, 'package.json')
  if (existsSync(pkg)) {
    try {
      const json = JSON.parse(readFileSync(pkg, 'utf8'))
      const deps = { ...(json.dependencies ?? {}), ...(json.devDependencies ?? {}) }
      if (deps.remotion || deps['@remotion/cli']) return 'remotion'
    } catch { /* 忽略 */ }
  }
  if (existsSync(join(projectDir, 'src', 'index.ts')) || existsSync(join(projectDir, 'src', 'index.tsx'))) return 'remotion'
  return null
}

/**
 * 渲染 Manim 场景。
 * @param {object} o
 * @param {string} o.project  工程目录
 * @param {string} o.file     相对工程目录的场景文件名
 * @param {string} o.scene    场景类名
 * @param {'low'|'medium'|'high'} o.quality
 */
export async function renderManim(o, config, ctx = {}) {
  const py = resolveManimPython(config)
  const ff = resolveFfmpeg(config)
  const projectDir = resolve(o.project)
  const file = o.file ?? 'scene.py'
  const scene = o.scene ?? basename(file, extname(file))
  const qualityFlag = { low: '-ql', medium: '-qm', high: '-qh' }[o.quality ?? 'low']
  const mediaDir = join(o.workDir, 'media')
  const pathWithFfmpeg = `${dirname(ff.path)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`

  const args = ['-m', 'manim', 'render', qualityFlag, '--media_dir', mediaDir, file, scene]
  const started = Date.now()
  const r = await run(py.path, args, {
    cwd: projectDir,
    timeoutMs: o.timeoutMs ?? 600000,
    signal: ctx.signal,
    env: { PATH: pathWithFfmpeg, PYTHONUTF8: '1' },
  })
  const outPath = newestMp4(join(mediaDir, 'videos'))
  return {
    ok: r.code === 0 && Boolean(outPath),
    engine: 'manim',
    command: `${basename(py.path)} ${args.join(' ')}`,
    toolSource: py.source,
    outPath,
    durationMs: Date.now() - started,
    logTail: r.stderr.slice(-2000),
    timedOut: r.timedOut,
    aborted: r.aborted,
  }
}

/**
 * 渲染 Remotion 合成。
 * TEMP/TMP 强制指向工作盘（见文件头注释）。
 */
export async function renderRemotion(o, config, ctx = {}) {
  const projectDir = resolve(o.project)
  const entry = o.entry ?? 'src/index.ts'
  const compositionId = o.compositionId ?? 'Main'
  const outPath = join(o.workDir, `${o.outName ?? 'out'}.mp4`)
  const ff = resolveFfmpeg(config)
  const pathWithFfmpeg = `${dirname(ff.path)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`

  const cliJs = join(projectDir, 'node_modules', '@remotion', 'cli', 'remotion-cli.js')
  if (!existsSync(cliJs)) {
    return {
      ok: false,
      engine: 'remotion',
      command: 'remotion render',
      toolSource: 'missing',
      outPath: null,
      durationMs: 0,
      logTail: `找不到 ${cliJs}。请先在 ${projectDir} 里执行 npm install（需要 remotion 与 @remotion/cli），或把 project 指到已装好依赖的 Remotion 工程。`,
    }
  }
  const args = [cliJs, 'render', entry, compositionId, outPath]

  const started = Date.now()
  // 用 node 直接跑 CLI 的 JS 入口：避免 .cmd 走 shell 带来的引号问题
  const r = await run(process.execPath, args, {
    cwd: projectDir,
    timeoutMs: o.timeoutMs ?? 900000,
    signal: ctx.signal,
    env: {
      TEMP: o.tmpDir,
      TMP: o.tmpDir,
      PATH: pathWithFfmpeg,
    },
  })
  return {
    ok: r.code === 0 && existsSync(outPath),
    engine: 'remotion',
    command: `remotion render ${entry} ${compositionId}`,
    toolSource: 'project node_modules',
    outPath: existsSync(outPath) ? outPath : null,
    durationMs: Date.now() - started,
    logTail: (r.stderr + r.stdout).slice(-2000),
    timedOut: r.timedOut,
    aborted: r.aborted,
  }
}
