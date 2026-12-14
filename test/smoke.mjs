/**
 * 离线冒烟测试：不加载 DSH，直接驱动 lib 里的纯模块。
 *
 * 覆盖四件事：probe 元数据、抽帧、确定性质检（含故意做坏的片子）、两次渲染的逐帧对比。
 * 用法：node test/smoke.mjs
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { run, probe, contactSheet } from '../lib/ffmpeg.js'
import { inspect, diff } from '../lib/analysis.js'
import { verify } from '../lib/verify.js'
import { resolveFfmpeg, resolveFfprobe } from '../lib/resolve.js'

const SMOKE = 'D:/thinking/code2video/research/_smoke'
const MANIM = `${SMOKE}/media/videos/scene/480p15/Smoke.mp4`
const REMO1 = `${SMOKE}/remotion/out/smoke.mp4`
const REMO2 = `${SMOKE}/remotion/out/smoke2.mp4`
const WORK = `${SMOKE}/c2v-test`

const config = {}
const ff = resolveFfmpeg(config)
const fp = resolveFfprobe(config)

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

console.log(`ffmpeg: ${ff.path}  (${ff.source})`)
console.log(`ffprobe: ${fp?.path ?? '无'}  (${fp?.source ?? '-'})`)
mkdirSync(WORK, { recursive: true })

console.log('\n[1] probe')
for (const f of [MANIM, REMO1]) {
  if (!existsSync(f)) { console.log(`  跳过缺失文件 ${f}`); continue }
  const m = await probe(ff.path, fp?.path, f)
  check(`probe ${f.split('/').pop()}`, m.ok && m.width > 0 && m.fps > 0, `${m.width}x${m.height} ${m.fps}fps ${m.duration}s`)
}

console.log('\n[2] inspect + 抽帧 + 联系表')
if (existsSync(MANIM)) {
  const r = await inspect({ path: MANIM, config, frameDir: join(WORK, 'frames'), contactSheet: true })
  check('inspect ok', r.ok === true)
  check('抽到 3 帧', r.frames.length === 3, r.frames.map((x) => x.time).join(', '))
  check('帧文件存在', r.frames.every((x) => existsSync(x.path)))
  check('联系表生成', Boolean(r.sheetPath) && existsSync(r.sheetPath))
}

console.log('\n[3] 造一条故意做坏的片子（全黑 3s + 满幅正弦 → 应触发 black 与 clip）')
const broken = join(WORK, 'broken.mp4')
// 注意：本机 ffmpeg 是 LGPL 构建，没有 libx264；用 mpeg4 兜底编码即可
const mk = await run(ff.path, [
  '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=3',
  // 满幅正弦（0.99 幅度），专门用来触发 clip 检查
  '-f', 'lavfi', '-i', 'aevalsrc=0.99*sin(440*2*PI*t):d=3:s=44100',
  '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', '-y', broken,
])
check('生成 broken.mp4', mk.code === 0 && existsSync(broken), mk.stderr.slice(0, 120))
if (!existsSync(broken)) { console.log('  跳过后续质检'); process.exit(1) }

const vb = await verify({ path: broken, config })
check('broken 未通过', vb.passed === false, `score=${vb.score}`)
check('命中 black', vb.failures.some((f) => f.check === 'black'))
check('命中 clip', vb.failures.some((f) => f.check === 'clip'))
check('每条失败都带 fix', vb.failures.every((f) => typeof f.fix === 'string' && f.fix.length > 10))
for (const f of vb.failures) console.log(`       · [${f.severity}] ${f.check}: ${f.detail}`)

console.log('\n[4] 正常片子的质检')
if (existsSync(MANIM)) {
  const v = await verify({ path: MANIM, config })
  check('manim 片子分数合理', v.score >= 0.8, `score=${v.score} passed=${v.passed}`)
  check('skipped 里有 sync 说明', v.skipped.some((s) => s.check === 'sync'))
  for (const f of v.failures) console.log(`       · [${f.severity}] ${f.check}: ${f.detail}`)
}

console.log('\n[5] diff：两次同源 Remotion 渲染应判 identical')
if (existsSync(REMO1) && existsSync(REMO2)) {
  const d = await diff({ a: REMO1, b: REMO2, config, workDir: WORK })
  check('verdict = identical', d.verdict === 'identical', `psnr=${d.psnrAvg} changed=${d.changedFrameCount}`)
  const d2 = await diff({ a: REMO1, b: MANIM, config, workDir: WORK })
  check('跨引擎对比识别结构差异', d2.verdict === 'changed' && d2.structural.length > 0, d2.structural.join('; '))
}

console.log('\n[6] 确定性：同一输入两次质检必须同分')
if (existsSync(MANIM)) {
  const scoreA = (await verify({ path: MANIM, config })).score
  const scoreB = (await verify({ path: MANIM, config })).score
  check('分数可复现', scoreA === scoreB, `${scoreA} == ${scoreB}`)
}

console.log('\n[7] 安全区检测必须真的产出测量值（防回归：曾因解析错流而静默返回空）')
if (existsSync(REMO1)) {
  const { detectSafeArea } = await import('../lib/ffmpeg.js')
  const bands = await detectSafeArea(ff.path, REMO1, 2.0)
  check('四个方向都有测量', bands.length === 4, JSON.stringify(bands))
  check('检测到右侧内容压边（该片文字滑到右缘）', bands.some((b) => b.side === 'right' && b.span > 40), JSON.stringify(bands.find((b) => b.side === 'right')))
} else check('前置产物存在', false, REMO1)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
