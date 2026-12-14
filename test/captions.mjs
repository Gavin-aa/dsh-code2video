/**
 * 字幕指标测试：CPS、最短条长、条间间隔。
 *
 * 阈值取自广播成文标准（BBC 17 / Netflix 成人向 20 / YouTube 21 CPS，最短 833ms，间隔 83ms），
 * 所以测试就是拿"刚好达标"和"明显超标"两组字幕去撞这些线。
 *
 * 用法：node test/captions.mjs
 */
import { parseSrt, captionMetrics } from '../lib/captions.js'
import { DEFAULT_TASTE } from '../lib/taste.js'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { verify } from '../lib/verify.js'

const WORK = 'D:/thinking/code2video/research/_smoke/caption-test'
mkdirSync(WORK, { recursive: true })

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

const T = DEFAULT_TASTE

console.log('[1] SRT 解析')
const srt = [
  '1',
  '00:00:01,000 --> 00:00:03,000',
  '这是一句正常长度的字幕',
  '',
  '2',
  '00:00:03,200 --> 00:00:04,000',
  '短',
  '',
  '3',
  '00:00:04,050 --> 00:00:05,050',
  '这一条塞了非常非常多的字进去所以每秒字数一定会超标',
  '',
].join('\n')
const cues = parseSrt(srt)
check('解析出 3 条 cue', cues.length === 3, String(cues.length))
check('时间码换算正确', cues[0].startMs === 1000 && cues[0].endMs === 3000, `${cues[0].startMs}-${cues[0].endMs}`)
check('正文保留', cues[2].text.startsWith('这一条'), cues[2].text.slice(0, 12))

console.log('\n[2] CPS 判定')
const m = captionMetrics(cues, T)
console.log(`  mean=${m.meanCps} max=${m.maxCps} violations=${m.violations.length}`)
const kinds = m.violations.map((v) => `${v.kind}:${v.severity}`)
check('长句被判 cps 超标', m.violations.some((v) => v.kind === 'cps' && v.index === 3), kinds.join(','))
check('第 3 条是 error 级', m.violations.some((v) => v.kind === 'cps' && v.index === 3 && v.severity === 'error'))
check('短条被判 min-cue', m.violations.some((v) => v.kind === 'min-cue' && v.index === 2), kinds.join(','))
check('间隔 50ms 被判 min-gap', m.violations.some((v) => v.kind === 'min-gap'), kinds.join(','))
check('第 1 条（6 字/2s=3 CPS）不违规', !m.violations.some((v) => v.index === 1))

console.log('\n[3] 干净字幕不该报')
const clean = parseSrt([
  '1', '00:00:01,000 --> 00:00:04,000', '这是一句正常长度的字幕', '',
  '2', '00:00:04,200 --> 00:00:07,200', '这一句也没有问题', '',
].join('\n'))
const mc = captionMetrics(clean, T)
check('干净字幕无违规', mc.violations.length === 0, JSON.stringify(mc.violations.map((v) => v.kind)))

console.log('\n[4] 接进 verify（cps 是 opt-in，且缺字幕时显式 skipped）')
const srtPath = join(WORK, 'subs.srt')
writeFileSync(srtPath, srt)
const vNo = await verify({ path: 'D:/thinking/code2video/research/_smoke/taste-test/moving.mp4', config: {}, checks: ['cps'], dir: WORK })
check('未给字幕时报 skipped', vNo.skipped.some((s) => s.check === 'cps'), JSON.stringify(vNo.skipped))
const vYes = await verify({ path: 'D:/thinking/code2video/research/_smoke/taste-test/moving.mp4', config: {}, checks: ['cps'], dir: WORK, subtitlesText: srt })
check('给了字幕就出 cps 失败项', vYes.failures.some((f) => f.check === 'cps'), JSON.stringify(vYes.failures.map((f) => f.detail)))
check('失败项带 fix', vYes.failures.filter((f) => f.check === 'cps').every((f) => f.fix.length > 15))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
