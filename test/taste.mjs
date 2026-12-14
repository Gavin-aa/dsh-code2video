/**
 * taste 指标测试。
 *
 * 用两条极端素材验证「运动/静止」方向性，用两条纯色验证饱和度口径：
 *   static : 5s 纯黑 → 全片没在动 → motion-density error + still-window error
 *   moving : 5s testsrc2（持续运动）→ 两项都不该报
 *   magenta vs gray → SATAVG 明显更高
 *
 * 另外验证阈值确实能被 design-language.json 覆盖（这是这套指标能跨项目用的前提）。
 *
 * 用法：node test/taste.mjs
 */
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../lib/ffmpeg.js'
import { verify } from '../lib/verify.js'
import { motionMetrics, saturationMetrics, loadTasteThresholds, DEFAULT_TASTE } from '../lib/taste.js'
import { resolveFfmpeg } from '../lib/resolve.js'

const WORK = 'D:/thinking/code2video/research/_smoke/taste-test'
mkdirSync(WORK, { recursive: true })
const ff = resolveFfmpeg({})

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

async function make(name, source, extra = []) {
  const out = join(WORK, name)
  const r = await run(ff.path, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', source, '-t', '5',
    '-c:v', 'mpeg4', '-y', out, ...extra,
  ])
  check(`生成 ${name}`, r.code === 0 && existsSync(out), r.stderr.slice(0, 120))
  return out
}

console.log('[1] 造素材')
const still = await make('static.mp4', 'color=c=black:s=320x240:d=5:r=25')
const moving = await make('moving.mp4', 'testsrc2=s=320x240:d=5:r=25')
const magenta = await make('magenta.mp4', 'color=c=magenta:s=320x240:d=2:r=25')
const gray = await make('gray.mp4', 'color=c=gray:s=320x240:d=2:r=25')

console.log('\n[2] 运动指标（默认阈值）')
const t = DEFAULT_TASTE
const mStill = await motionMetrics(ff.path, still, 25, t)
const mMoving = await motionMetrics(ff.path, moving, 25, t)
console.log(`  static : density=${mStill.motionDensity}  longestStill=${mStill.longestStill?.durationSec}s`)
console.log(`  moving : density=${mMoving.motionDensity}  longestStill=${mMoving.longestStill?.durationSec ?? 0}s`)
check('static 运动密度接近 1', mStill.motionDensity > 0.9, String(mStill.motionDensity))
check('static 最长静止接近全片', (mStill.longestStill?.durationSec ?? 0) >= 4.5, `${mStill.longestStill?.durationSec}s`)
check('moving 运动密度低', mMoving.motionDensity < 0.2, String(mMoving.motionDensity))
check('moving 最长静止短', (mMoving.longestStill?.durationSec ?? 0) < 1.0, `${mMoving.longestStill?.durationSec ?? 0}s`)

console.log('\n[3] 接进 verify 的方向性')
const vStill = await verify({ path: still, config: {}, checks: ['taste'], dir: WORK })
check('static 报 motion-density', vStill.failures.some((f) => f.check === 'motion-density'),
  vStill.failures.find((f) => f.check === 'motion-density')?.detail)
check('static 报 still-window', vStill.failures.some((f) => f.check === 'still-window'))
check('static 两项都是 error', vStill.failures.filter((f) => ['motion-density', 'still-window'].includes(f.check)).every((f) => f.severity === 'error'))
check('每条都带 fix', vStill.failures.every((f) => typeof f.fix === 'string' && f.fix.length > 15))
const vMoving = await verify({ path: moving, config: {}, checks: ['taste'], dir: WORK })
check('moving 不报 taste', !vMoving.failures.some((f) => ['motion-density', 'still-window'].includes(f.check)),
  JSON.stringify(vMoving.failures.map((f) => f.detail)))

console.log('\n[3b] end-still：结尾落位收束')
const vEndStill = await verify({ path: still, config: {}, checks: ['end-still'], dir: WORK })
check('全静止片结尾不算"还在动"', !vEndStill.failures.some((f) => f.check === 'end-still'),
  JSON.stringify(vEndStill.failures.map((f) => f.detail)))
const vEndMoving = await verify({ path: moving, config: {}, checks: ['end-still'], dir: WORK })
const es = vEndMoving.failures.find((f) => f.check === 'end-still')
check('一直运动到结尾的片报 end-still', Boolean(es), es?.detail)
check('end-still 是 warn 级', es?.severity === 'warn')

console.log('\n[4] 饱和度口径')
const sMag = await saturationMetrics(ff.path, magenta, 2)
const sGray = await saturationMetrics(ff.path, gray, 2)
console.log(`  magenta SATAVG=${sMag.mean}  gray SATAVG=${sGray.mean}`)
check('magenta 明显比 gray 高', (sMag.mean ?? 0) > (sGray.mean ?? 0) + 30, `${sMag.mean} vs ${sGray.mean}`)
const vSat = await verify({ path: magenta, config: {}, checks: ['saturation-budget'], dir: WORK })
check('高饱和片报 saturation-budget', vSat.failures.some((f) => f.check === 'saturation-budget'), String(sMag.mean))

console.log('\n[5] 未实现的指标必须显式 skipped，不许静默')
const vSkip = await verify({ path: moving, config: {}, checks: ['text-height', 'focus-compete', 'cps'], dir: WORK })
check('text-height 报 skipped', vSkip.skipped.some((s) => s.check === 'text-height'))
check('focus-compete 报 skipped', vSkip.skipped.some((s) => s.check === 'focus-compete'))
check('cps 报 skipped', vSkip.skipped.some((s) => s.check === 'cps'))

console.log('\n[6] 阈值可被项目 design-language.json 覆盖')
const proj = join(WORK, 'proj')
mkdirSync(proj, { recursive: true })
const { thresholds: before } = loadTasteThresholds(proj)
check('无 json 时用内置缺省', before.stillErrorSec === DEFAULT_TASTE.stillErrorSec, String(before.stillErrorSec))
writeFileSync(join(proj, 'design-language.json'), JSON.stringify({ taste: { stillErrorSec: 9, motionDensityError: 0.95 } }))
const { thresholds: after, source } = loadTasteThresholds(proj)
check('json 覆盖生效', after.stillErrorSec === 9 && after.motionDensityError === 0.95, JSON.stringify(after))
check('记录来源路径', Boolean(source), String(source))
// 阈值放宽后，同一条 static 片的 still-window 应从 error 降级为 warn
const vLoose = await verify({ path: still, config: {}, checks: ['taste'], dir: proj })
const sw = vLoose.failures.find((f) => f.check === 'still-window')
check('放宽阈值后 still-window 降级为 warn', sw?.severity === 'warn', `${sw?.severity} — ${sw?.detail}`)
check('不再有 still-window 的 error', !vLoose.failures.some((f) => f.check === 'still-window' && f.severity === 'error'))
rmSync(join(proj, 'design-language.json'))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
