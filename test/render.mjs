/**
 * 渲染路径冒烟测试：直接驱动 lib/render.js，不经过 DSH。
 *
 * 验证三件最容易坏的事：
 *  1. Manim 能否找到 ffmpeg 并产出 mp4
 *  2. Remotion 的 TEMP 重定向是否真的解决问题（继承 .dsh 下的 TEMP 会 EACCES）
 *  3. 渲染完能否立刻 inspect + verify
 *
 * 用法：node test/render.mjs
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { renderManim, renderRemotion } from '../lib/render.js'
import { inspect } from '../lib/analysis.js'
import { verify } from '../lib/verify.js'
import { probe } from '../lib/ffmpeg.js'
import { resolveFfmpeg, resolveFfprobe } from '../lib/resolve.js'

const WORK = 'D:/thinking/code2video/research/_smoke/render-test'
const MANIM_PROJ = 'D:/thinking/code2video/research/_smoke'
const REMO_PROJ = 'D:/thinking/code2video/research/_smoke/remotion'

const config = {}
const ff = resolveFfmpeg(config)
const fp = resolveFfprobe(config)

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

mkdirSync(WORK, { recursive: true })

console.log('[A] Manim 渲染')
const dirA = join(WORK, 'manim')
const tmpA = join(WORK, 'tmp')
mkdirSync(dirA, { recursive: true }); mkdirSync(tmpA, { recursive: true })
const a = await renderManim({ project: MANIM_PROJ, file: 'scene.py', scene: 'Smoke', quality: 'low', workDir: dirA, frameDir: join(dirA, 'frames'), tmpDir: tmpA, timeoutMs: 300000 }, config)
check('渲染成功', a.ok === true, `ok=${a.ok} ${a.durationMs}ms`)
check('产物是 mp4', Boolean(a.outPath) && existsSync(a.outPath), a.outPath ?? '')
if (a.ok) {
  const m = await probe(ff.path, fp?.path, a.outPath)
  check('probe 可读', m.ok && m.width === 854, `${m.width}x${m.height} ${m.fps}fps`)
  const looked = await inspect({ path: a.outPath, config, frameDir: join(dirA, 'frames') })
  check('渲染后可立即抽帧', looked.frames.length === 3)
  const v = await verify({ path: a.outPath, config })
  check('质检给分', typeof v.score === 'number', `score=${v.score} passed=${v.passed}`)
} else {
  console.log('      log:', (a.logTail ?? '').slice(-400))
}

console.log('\n[B] Remotion 渲染（重点：TEMP 必须重定向到工作盘）')
const dirB = join(WORK, 'remotion')
const tmpB = join(WORK, 'tmp')
mkdirSync(dirB, { recursive: true })
const b = await renderRemotion({ project: REMO_PROJ, entry: 'src/index.ts', compositionId: 'Smoke', outName: 'out', workDir: dirB, tmpDir: tmpB, timeoutMs: 600000 }, config)
check('渲染成功', b.ok === true, `ok=${b.ok} ${b.durationMs}ms`)
check('产物是 mp4', Boolean(b.outPath) && existsSync(b.outPath), b.outPath ?? '')
if (b.ok) {
  const m = await probe(ff.path, fp?.path, b.outPath)
  check('probe 可读', m.ok && m.width === 1280, `${m.width}x${m.height} ${m.fps}fps`)
} else {
  console.log('      log:', (b.logTail ?? '').slice(-500))
}

console.log('\n[C] 两次同源 Remotion 渲染是否逐帧一致')
const b2 = await renderRemotion({ project: REMO_PROJ, entry: 'src/index.ts', compositionId: 'Smoke', outName: 'out2', workDir: dirB, tmpDir: tmpB, timeoutMs: 600000 }, config)
if (b.ok && b2.ok) {
  const { diff } = await import('../lib/analysis.js')
  const d = await diff({ a: b.outPath, b: b2.outPath, config, workDir: dirB })
  check('判定 identical', d.verdict === 'identical', `psnr=${d.psnrAvg}`)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
