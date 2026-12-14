/**
 * 响度检查测试。
 *
 * 用两个已知幅度的 1kHz 正弦（0.9 与 0.03，差 30dB）验证三件事：
 *  1. ebur128 解析拿到积分响度、LRA、真峰
 *  2. 方向正确：响的必须比轻的明显更高
 *  3. 阈值生效：目标值对齐时不报，偏离超过 6 LU 报 error
 *
 * 用法：node test/loudness.mjs
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { run, measureLoudness } from '../lib/ffmpeg.js'
import { verify } from '../lib/verify.js'
import { resolveFfmpeg } from '../lib/resolve.js'

const WORK = 'D:/thinking/code2video/research/_smoke/loudness-test'
mkdirSync(WORK, { recursive: true })
const ff = resolveFfmpeg({})

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

async function build(name, amp) {
  const out = join(WORK, name)
  const r = await run(ff.path, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=2',
    '-f', 'lavfi', '-i', `aevalsrc=${amp}*sin(1000*2*PI*t):d=2:s=48000`,
    '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', '-y', out,
  ])
  check(`生成 ${name}`, r.code === 0 && existsSync(out), r.stderr.slice(0, 120))
  return out
}

console.log('[1] 造素材：满幅 vs 低 30dB')
const loud = await build('loud.mp4', 0.9)
const quiet = await build('quiet.mp4', 0.03)

console.log('\n[2] ebur128 解析')
const L = await measureLoudness(ff.path, loud)
const Q = await measureLoudness(ff.path, quiet)
console.log(`  loud  : I=${L.integratedLUFS} LUFS  LRA=${L.lra} LU  TP=${L.truePeak} dBTP`)
console.log(`  quiet : I=${Q.integratedLUFS} LUFS  LRA=${Q.lra} LU  TP=${Q.truePeak} dBTP`)
check('响的解析到积分响度', Number.isFinite(L.integratedLUFS))
check('轻的解析到积分响度', Number.isFinite(Q.integratedLUFS))
check('响的解析到真峰', Number.isFinite(L.truePeak))
check('方向正确（响的高 20 LU 以上）', L.integratedLUFS - Q.integratedLUFS > 20,
  `差 ${(L.integratedLUFS - Q.integratedLUFS).toFixed(1)} LU`)

console.log('\n[3] verify 集成')
const exact = await verify({ path: quiet, config: {}, checks: ['loudness'], expect: { targetLUFS: Q.integratedLUFS } })
check('目标对齐时不报 loudness', !exact.failures.some((f) => f.check === 'loudness'),
  JSON.stringify(exact.failures.map((f) => f.detail)))

const off = await verify({ path: quiet, config: {}, checks: ['loudness'], expect: { targetLUFS: Q.integratedLUFS + 10 } })
const offFail = off.failures.find((f) => f.check === 'loudness')
check('偏离 10 LU 报 error', offFail?.severity === 'error', offFail?.detail ?? '无失败项')
check('失败项带 fix', Boolean(offFail?.fix && offFail.fix.length > 20), offFail?.fix?.slice(0, 40))

const peakCheck = await verify({ path: loud, config: {}, checks: ['loudness'], expect: { targetLUFS: L.integratedLUFS } })
check('满幅信号报真峰风险', peakCheck.failures.some((f) => f.check === 'loudness' && /dBTP/.test(f.detail)),
  JSON.stringify(peakCheck.failures.map((f) => f.detail)))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
