/**
 * 工具层测试：用 stub ctx 真正执行 `apply()`，再逐个调用四个工具的 execute。
 *
 * 这一层在 DSH 之外本来无法验证（要等 Host 装配），但 apply(ctx) 只依赖
 * ctx.tools / ctx.fs / ctx.workingDirectory 三个服务，用 stub 就能把整条路径跑穿：
 *   - defineTool 解析失败时是否安全降级
 *   - 四个工具是否都注册、schema 形状是否完整
 *   - output.render 是否返回合法的 text content part
 *   - execute 是否真的走通（含写产物、抽帧、质检、对比）
 *
 * 用法：node test/tools.mjs
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const WORK = 'D:/thinking/code2video/research/_smoke/tools-test'
const SMOKE = 'D:/thinking/code2video/research/_smoke'
const MANIM_PROJ = SMOKE
const REMO_PROJ = `${SMOKE}/remotion`
const MANIM_MP4 = `${SMOKE}/render-test/manim/media/videos/scene/480p15/Smoke.mp4`
const BROKEN = `${SMOKE}/c2v-test/broken.mp4`
const REMO1 = `${SMOKE}/render-test/remotion/out.mp4`
const REMO2 = `${SMOKE}/render-test/remotion/out2.mp4`

mkdirSync(WORK, { recursive: true })
process.chdir(WORK) // 产物落到 WORK/.code2video，不污染插件目录

let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${label}${extra ? '  — ' + extra : ''}`) }
  else { fail++; console.log(`  FAIL ${label}${extra ? '  — ' + extra : ''}`) }
}

// ---- stub ctx：只提供 apply 真正用到的三个服务 ----
const registered = new Map()
const ctx = {
  tools: { register: (def) => { registered.set(def.name, def) } },
  fs: {},
  workingDirectory: { ensure: async () => process.cwd() },
}
const exec = { signal: undefined, agent: undefined }

const { apply, name, inject } = await import('../index.js')
check('插件导出 name', name === 'code2video', String(name))
check('inject 声明三个服务', Array.isArray(inject) && inject.length === 3, inject.join(','))

try {
  apply(ctx, {})
} catch (error) {
  console.log('  apply 抛错:', error?.message)
  process.exit(1)
}

console.log('\n[1] 注册结果')
const expected = ['video_render', 'video_inspect', 'video_verify', 'video_diff']
check('四个工具都已注册', expected.every((n) => registered.has(n)), [...registered.keys()].join(', '))
check('工具数量正好 4', registered.size === 4, String(registered.size))

for (const [n, def] of registered) {
  const hasShape = typeof def.description === 'string' && def.description.length > 40
    && def.parameters && typeof def.parameters === 'object'
    && def.output && def.output.schema && typeof def.output.render === 'function'
    && typeof def.execute === 'function'
  check(`${n} 定义形状完整`, Boolean(hasShape))
}

console.log('\n[2] output.render 返回合法 content part')
const sample = {
  video_render: { ok: true, engine: 'manim', outPath: 'a.mp4', frames: ['x.png'], durationMs: 1234 },
  video_inspect: { ok: true, width: 854, height: 480, fps: 15, duration: 2.2, videoCodec: 'h264', frames: ['f.png'] },
  video_verify: { score: 0.92, passed: true, failures: [], skipped: ['sync: 未实现'] },
  video_diff: { verdict: 'identical', psnrAvg: 'inf', changedFrameCount: 0, changedFrames: [], structural: [] },
}
for (const [n, def] of registered) {
  const parts = def.output.render({}, sample[n])
  check(`${n} render 出文本`, Array.isArray(parts) && parts[0]?.type === 'text' && typeof parts[0].text === 'string', (parts?.[0]?.text ?? '').split('\n')[0])
}

console.log('\n[2b] output.schema 方言：属性节点不得使用 required: true')
// 实测过的失败：DSH 的 output.schema 是原生 JSON Schema，不支持在 boolean/string/array/number
// 属性上写 required: true（那是 parameters DSL 的写法）。写错会让插件激活抛 JsonSchemaError，
// 而 stub register 不校验 —— 所以必须在这里显式守。
function requiredViolations(node, path = '') {
  const out = []
  if (!node || typeof node !== 'object') return out
  if (node.required === true) out.push(path || '(root)')
  for (const [k, v] of Object.entries(node)) {
    if (k === 'required') continue
    if (Array.isArray(v)) v.forEach((item, i) => out.push(...requiredViolations(item, `${path}.${k}[${i}]`)))
    else if (v && typeof v === 'object') out.push(...requiredViolations(v, `${path}.${k}`))
  }
  return out
}
for (const [n, def] of registered) {
  const bad = requiredViolations(def.output.schema)
  check(`${n} 的 output.schema 无 required: true`, bad.length === 0, bad.join(', '))
}

console.log('\n[3] execute: video_inspect（真实 mp4）')
if (existsSync(MANIM_MP4)) {
  const r = await registered.get('video_inspect').execute({ path: MANIM_MP4, contactSheet: true }, exec)
  check('ok', r.ok === true)
  check('尺寸正确', r.width === 854 && r.height === 480, `${r.width}x${r.height}`)
  check('三帧且文件存在', r.frames.length === 3 && r.frames.every((p) => existsSync(p)))
  check('有联系表', Boolean(r.sheetPath) && existsSync(r.sheetPath))
} else check('前置产物存在', false, MANIM_MP4)

console.log('\n[4] execute: video_verify（故意做坏的片）')
if (existsSync(BROKEN)) {
  const r = await registered.get('video_verify').execute({ path: BROKEN }, exec)
  check('未通过', r.passed === false, `score=${r.score}`)
  check('有 black 失败项', r.failures.some((f) => f.check === 'black'))
  check('失败项带 fix', r.failures.every((f) => typeof f.fix === 'string'))
  check('skipped 说明 sync', r.skipped.some((s) => s.includes('sync')))
  const parts = registered.get('video_verify').output.render({}, r)
  check('render 能渲染失败项', parts[0].text.includes('fix:'))
} else check('前置产物存在', false, BROKEN)

console.log('\n[5] execute: video_diff（同源两次渲染）')
if (existsSync(REMO1) && existsSync(REMO2)) {
  const r = await registered.get('video_diff').execute({ a: REMO1, b: REMO2 }, exec)
  check('verdict = identical', r.verdict === 'identical', `psnr=${r.psnrAvg}`)
} else check('前置产物存在', false, `${REMO1} / ${REMO2}`)

console.log('\n[6] execute: video_render —— Manim')
const ra = await registered.get('video_render').execute({ project: MANIM_PROJ, engine: 'manim', file: 'scene.py', scene: 'Smoke', quality: 'low', outName: 'tools-manim' }, exec)
check('渲染成功', ra.ok === true, `${ra.durationMs}ms`)
check('出 mp4', Boolean(ra.outPath) && existsSync(ra.outPath), ra.outPath ?? '')
check('自动抽 3 帧', ra.frames.length === 3 && ra.frames.every((p) => existsSync(p)))
check('写 manifest', Boolean(ra.manifestPath) && existsSync(ra.manifestPath))
if (ra.manifestPath) {
  const m = JSON.parse((await import('node:fs')).readFileSync(ra.manifestPath, 'utf8'))
  check('manifest 是 schema 2', m.schema === 2, String(m.schema))
  check('整树 hash 为 64 位', typeof m.projectTreeSha256 === 'string' && m.projectTreeSha256.length === 64)
  check('整树计入了多个文件', m.projectFileCount > 1, `${m.projectFileCount} 个`)
  check('输出 hash 为 64 位', typeof m.outSha256 === 'string' && m.outSha256.length === 64)
  check('有环境指纹（node/ffmpeg/引擎版）',
    Boolean(m.env?.node && m.env?.ffmpeg && m.env?.manim), JSON.stringify(m.env).slice(0, 120))
  check('有规格指纹（尺寸/帧率/时长）',
    m.spec?.width > 0 && m.spec?.fps > 0 && m.spec?.durationSec > 0, JSON.stringify(m.spec).slice(0, 100))
  check('deterministic 标记为真', m.deterministic === true)
}

console.log('\n[7] execute: video_render —— Remotion（TEMP 重定向）')
const rb = await registered.get('video_render').execute({ project: REMO_PROJ, engine: 'remotion', compositionId: 'Smoke', outName: 'tools-remotion' }, exec)
check('渲染成功', rb.ok === true, `${rb.durationMs}ms`)
check('出 mp4', Boolean(rb.outPath) && existsSync(rb.outPath), rb.outPath ?? '')
check('自动抽 3 帧', rb.frames.length === 3)
if (!rb.ok) console.log('      log:', (rb.logTail ?? '').slice(-400))

console.log('\n[8] 引擎自动探测（不传 engine）')
const rd = await registered.get('video_render').execute({ project: REMO_PROJ, compositionId: 'Smoke', outName: 'tools-detect', timeoutMs: 300000 }, exec)
check('probe 出 remotion', rd.engine === 'remotion', String(rd.engine))
check('探测后仍渲染成功', rd.ok === true)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
