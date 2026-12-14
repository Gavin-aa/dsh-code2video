/**
 * 路径与外部工具解析。
 *
 * 解析顺序统一为：显式 config → 环境变量 → DSH_HOME 下的约定位置 → PATH。
 * 一律不改系统 PATH，也不写注册表。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir, platform } from 'node:os'

const isWin = platform() === 'win32'

/** DSH 配置根：$DSH_HOME 或 ~/.dsh */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** 本包自带/约定工具的根目录 */
export function toolsRoot(home = dshHome()) {
  return join(home, 'tools')
}

/** ffmpeg 可执行文件。返回 { path, source }，source 用于报错时说明来路。 */
export function resolveFfmpeg(config = {}) {
  const exe = isWin ? 'ffmpeg.exe' : 'ffmpeg'
  const candidates = []
  if (config.ffmpegPath) candidates.push({ path: config.ffmpegPath, source: 'config.ffmpegPath' })
  if (process.env.C2V_FFMPEG) candidates.push({ path: process.env.C2V_FFMPEG, source: 'env C2V_FFMPEG' })
  candidates.push({ path: join(toolsRoot(), 'ffmpeg', 'bin', exe), source: 'dshHome/tools/ffmpeg' })
  candidates.push({ path: join(toolsRoot(), 'ffmpeg', exe), source: 'dshHome/tools/ffmpeg (flat)' })
  candidates.push({ path: exe, source: 'PATH' })
  for (const c of candidates) {
    if (c.source === 'PATH') return c
    if (existsSync(c.path)) return c
  }
  return { path: exe, source: 'PATH (fallback)' }
}

/** 与 ffmpeg 同目录的 ffprobe；找不到就退化到用 ffmpeg -i 解析。 */
export function resolveFfprobe(config = {}) {
  const ff = resolveFfmpeg(config)
  if (ff.source === 'PATH' || ff.source.startsWith('PATH')) {
    return { path: isWin ? 'ffprobe.exe' : 'ffprobe', source: 'PATH' }
  }
  const probe = join(dirname(ff.path), isWin ? 'ffprobe.exe' : 'ffprobe')
  return existsSync(probe) ? { path: probe, source: ff.source } : null
}

/** Manim 用的 Python。默认指向独立 venv，避免污染系统解释器。 */
export function resolveManimPython(config = {}) {
  if (config.manimPython) return { path: config.manimPython, source: 'config.manimPython' }
  if (process.env.C2V_MANIM_PYTHON) return { path: process.env.C2V_MANIM_PYTHON, source: 'env C2V_MANIM_PYTHON' }
  const venv = isWin
    ? join(toolsRoot(), 'manim-venv', 'Scripts', 'python.exe')
    : join(toolsRoot(), 'manim-venv', 'bin', 'python')
  if (existsSync(venv)) return { path: venv, source: 'dshHome/tools/manim-venv' }
  return { path: isWin ? 'python.exe' : 'python3', source: 'PATH' }
}

/** 产物根目录：默认落在工作区的 .code2video 下，便于 git ignore 与清理。 */
export function artifactRoot(config = {}, cwd = process.cwd()) {
  const root = config.artifactRoot ? resolve(config.artifactRoot) : join(cwd, '.code2video')
  return root
}

/** 为一次渲染建独立子目录，返回 { dir, frameDir, tmpDir } 并确保存在。 */
export function makeRunDirs(root, outName) {
  const safe = String(outName || 'render').replace(/[^\w.-]+/g, '-').slice(0, 60)
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const dir = join(root, `${safe}-${stamp}`)
  const frameDir = join(dir, 'frames')
  const tmpDir = join(root, 'tmp')
  for (const d of [dir, frameDir, tmpDir]) mkdirSync(d, { recursive: true })
  return { dir, frameDir, tmpDir }
}
