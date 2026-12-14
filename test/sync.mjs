/**
 * 音画同步检测测试：用合成素材造出「同步」与「滞后 1 秒」两条片子，看能否被算出来。
 *
 * 造法：每整秒一次 0.15s 的白闪（画面）+ 同刻的 440Hz 短音（声音）。
 * bad 版本把音频整体延后 1000ms，其余完全一致。
 *
 * 用法：node test/sync.mjs
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../lib/ffmpeg.js'
import { detectSync } from '../lib/sync.js'
import { verify } from '../lib/verify.js'
import { resolveFfmpeg } from '../lib/resolve.js'

const WORK = 'D:/thinking/code2video/research/_smoke/sync-test'
mkdirSync(WORK, { recursive: true })
const ff = resolveFfmpeg({})

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

// 画面/声音的事件时刻：刻意不规则，否则周期性事件在 ±1s 处会自相关，滞后量不可辨识
const EVENTS = [[0.3, 0.5], [1.4, 1.6], [2.2, 2.4], [3.6, 3.8], [4.3, 4.5]]
// 滤镜图里的逗号必须转义
const step = (a, b) => `gt(t\\,${a})*lt(t\\,${b})`
const videoWindow = EVENTS.map(([a, b]) => step(a, b)).join('+')
const audioWindow = EVENTS.map(([a, b]) => step(a, b)).join('+')
const flashFilter = `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='${videoWindow}'`
const AUDIO = `aevalsrc='0.9*sin(440*2*PI*t)*(${audioWindow})':d=5:s=8000`

async function build(name, delayMs) {
  const out = join(WORK, name)
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=5',
    '-f', 'lavfi', '-i', AUDIO,
    '-vf', flashFilter,
    '-c:v', 'mpeg4', '-c:a', 'aac',
  ]
  if (delayMs) args.push('-af', `adelay=${delayMs}|${delayMs}`)
  args.push('-shortest', '-y', out)
  const r = await run(ff.path, args)
  check(`生成 ${name}`, r.code === 0 && existsSync(out), r.stderr.slice(0, 150))
  return out
}

console.log('[1] 造素材')
const good = await build('sync-good.mp4', 0)
const bad = await build('sync-late.mp4', 1000)

console.log('\n[2] detectSync 原始输出')
const g = await detectSync(ff.path, good, 25)
const b = await detectSync(ff.path, bad, 25)
console.log(`  good → offset=${g.offsetSec}s r=${g.correlation} decided=${g.decided}`)
console.log(`  bad  → offset=${b.offsetSec}s r=${b.correlation} decided=${b.decided}`)

check('good 判定有效', g.decided === true)
check('good 偏移接近 0', Math.abs(g.offsetSec) <= 0.2, `${g.offsetSec}s`)
check('good 有相关性', Math.abs(g.correlation) > 0.25, `r=${g.correlation}`)
check('bad 判定有效', b.decided === true)
check('bad 偏移约 +1s', Math.abs(b.offsetSec - 1) <= 0.3, `${b.offsetSec}s`)

console.log('\n[3] 接入 verify 后的表现')
const vg = await verify({ path: good, config: {} })
const vb = await verify({ path: bad, config: {} })
check('good 不报 sync 失败', !vg.failures.some((f) => f.check === 'sync'))
check('good sync 未被跳过', !vg.skipped.some((s) => s.check === 'sync'), JSON.stringify(vg.skipped))
check('bad 报 sync 失败', vb.failures.some((f) => f.check === 'sync'))
const sf = vb.failures.find((f) => f.check === 'sync')
check('sync 失败项带 fix', Boolean(sf?.fix && sf.fix.length > 10), sf?.detail ?? '')
check('bad 整体未通过', vb.passed === false, `score=${vb.score}`)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
