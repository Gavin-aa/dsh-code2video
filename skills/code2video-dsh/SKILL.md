---
name: code2video-dsh
description: 在 DeepSeek Harness 里用代码做视频的操作规程：选引擎、定产物目录、渲染后必须看帧、质检门禁、以及 14 个已装 skill 的路由表。当用户要做视频/短片/宣传片/讲解片/口播片/动效，或要改已渲染的片子时使用。
whenToUse: 任务涉及产出 MP4、复现某个视觉风格、修改已渲染的视频，或在 Manim / Remotion / Three.js 之间选型时。
---

# code2video 在 DSH 里的操作规程

这套环境提供四个工具，**工具负责"确定性"，skill 负责"品味"**。不要把两者混用：镜头怎么设计去读对应 skill，渲染与验收用工具。

## 引擎路由

先判断内容类型，再选引擎，不要默认某一个：

| 内容类型 | 引擎 | 配套 skill |
|---|---|---|
| 讲解 / 数学 / 教育 / 定理可视化 | **Manim** | `manim-composer`（先出 scenes.md 再写码）→ `manimce-best-practices`（实现规范）+ `shot-composition`、`animation-principles` |
| 产品宣传 / 动效 / MG / 品牌短片 | **Remotion** | `video-shotcraft`（镜头卡 + 模板）、`remocn`（组件） |
| 竖屏口播 / 配音驱动 | Remotion | `video-talkcraft`（非商用） |
| 黑底科普 / 主题讲解长片 | Remotion | `anything2explainer`（非商用） |
| 3D / 空间 / 物理预演 | Three.js（与 Remotion 同链路） | `motion-background`、`shot-composition` |
| 动效"看着廉价"要救 | 任意 | `animation-principles` → `color-motion` → `beat-sync-editing` |

不确定时：先 `video_inspect` 用户给的参考片，用 `shot-composition` 拆镜头，再选引擎。

## 产物目录约定

```
<workspace>/.code2video/<name>-<timestamp>/
├── brief.md                     目标/受众/平台/画幅/时长/成功判据
├── script.json                  逐句文本 + 起止时间 + shot_id（唯一真源）
├── storyboard.md                镜头表：id/时长/镜头卡/素材/入场出场 + 节奏表
├── design-language.md           色板/字阶/栅格/幕底/运动语言/版式轮换
├── sources.md                   素材台账：路径/来源/授权/是否在盘
├── out.mp4
├── frames/                      抽出的关键帧 + contact-sheet.png
├── render-manifest.json         schema 2：整树 hash + 输出 hash + 环境指纹
└── review-report.md             独立审片结论（P0/P1/P2）
```

`tmp/` 在同一层（`<workspace>/.code2video/tmp`），Remotion 的 TEMP 必须指到那里。

**永远不要**把渲染产物写进用户工程目录；也不要改 `tmp/` 的位置——Remotion 的 TEMP 必须留在工作盘，指到 `C:\Users\...\.dsh` 下会让 ffmpeg 子进程报 EACCES。

## 开工三件产物（写码之前）

1. **`brief.md`** — 目标、受众、平台、画幅、时长、成功判据。一句话说不清的先问，不要猜。
2. **`script.json`** — 逐句文本 + 起止时间 + `shot_id`。**这是唯一真源**：字幕、配音、镜头时长、审片对照表全部由它派生，不允许在代码里另写一份文案。
3. **`storyboard.md`** — 镜头表（id / 时长 / 镜头卡 / 素材 / 入场出场）与节奏表。每个 `shot_id` 必须在 `script.json` 里出现过，否则是废镜。

没有这三份，改版时无法区分"是脚本变了还是实现变了"，也无法做分镜对账。

## 交付五件事

1. **响度归一** — 两遍 `loudnorm`（单遍是动态模式，会压瞬态）：-14 LUFS（短视频）/ -16（长片），TP ≤ -1.0，归一后补 `-ar 48000`，否则 loudnorm 内部升到 192kHz 会漏进 AAC。
2. **多画幅导出** — 16:9 / 9:16 / 1:1 各自重排安全区，**不做等比缩放**。
3. **字幕外挂** — SRT/VTT，时间轴取自 `script.json`。
4. **封面** — 含 390px 宽可读性检查。
5. **归档** — manifest v2 + `review-report.md` + 版本号与变更原因。

## 质检怎么读

`video_verify` 返回 `score` / `passed` / `failures[].fix`：

- `error` 项必须先修（黑帧、冻结超过 3s、整片静音、响度偏离 >6 LU）。
- `warn` 项自己判断：片头黑场、静音留白、边缘安全区、响度偏离 3–6 LU、真峰 > -1 dBTP 都可能是设计意图。
- `skipped` 说明哪些检查这次没做：无音轨、或音画两条包络没有共同结构（纯配乐）时 `sync` 会跳过。不要据此宣称"同步没问题"。

分数下限 `0.8`；`passed` 同时要求无 error 项。

**机器层满分也不代表内容正确。** 黑帧/冻结/静音/爆音/响度/安全区/同步都不读画面里的字。字幕错一个字、把「2.5 倍」写成「25 倍」、把 A 产品的截图贴进 B 产品的片子——这些都能拿到 1.0。内容层必须靠逐句对照 `script.json` 抽帧核对，并且**交给没参与创作的 reviewer**，不要自己审自己。

## taste 门禁（审美不是形容词，是阈值）

`video_verify` 有一组 `taste` 检查，测的是**能被确定复算的审美代理指标**。它不判断"好不好看"，只负责把"该动的地方没动"变成数字。

| 指标 | 测什么 | 缺省阈值 |
|---|---|---|
| `motion-density` | 全片"画面没在动"的时间占比 | warn >20% / error >35% |
| `still-window` | 最长连续静止时长 | warn >2.5s / error >3s |
| `saturation-budget` | 画面平均饱和度（防"处处荧光"） | warn >110 |
| `end-still` | 结尾 1s 内是否还有运动（落位收束） | warn |
| `cps` | 字幕每秒字数 / 最短条长 / 条间间隔 | warn >17 / error >20 CPS；条长 <833ms；间隔 <50ms→83ms |

`checks: ['taste']` 展开成 `motion-density` + `still-window`；其余需显式点名（`end-still`、`cps`、`saturation-budget`）。`cps` 需要额外传 `subtitles: "<path>.srt"`。

**判定用的是相对阈值**，不是绝对值：`静止 = 动能量 ≤ max(0.05, 该片 P90 动能量 × 5%)`。因为黑底小圆的 Manim 片 P90 只有 1.0，而 Remotion 片能到 2.67——同一个绝对值在两条链路上含义完全不同。

### 阈值由项目提供，不由工具写死

在工程根放 `design-language.json`，工具按它覆盖缺省值（`design-language.md` 给人看，`.json` 给机器读）：

```json
{ "taste": { "motionDensityWarn": 0.2, "motionDensityError": 0.35,
             "stillWarnSec": 2.5, "stillErrorSec": 3.0,
             "saturationWarn": 110, "stillFloor": 0.05, "stillRel": 0.05 } }
```

这样 Manim、Remotion、Three.js 三条链路吃的是同一套门禁，而不是三份各自 Python 脚本。

### 铁律：不许用假动作消警告

报 `still-window` 时，唯一正确的处理是给该镜设计真实的相机推进（`scale 1.00 → 1.04~1.06`）或删掉这段没必要的时间。**不要给静止物体加漂浮、飘动、呼吸来凑数**——那是用假动作掩盖没有设计，比报警本身更糟。这条和 `video-talkcraft` 的 WARN 纪律、`anything2explainer` 的反作弊条款同源。

### 明确不测的两项（不要以为验过了）

- `text-height`（最小有效字高）—— 需要 OCR，本工具只做像素与音频统计。用 `read_image` 人眼核。
- `focus-compete`（主焦点竞争）—— 需要连通域分析（OpenCV 级），当前不引入。

`cps` 的阈值不是拍的：BBC 17、Netflix 成人向 20、YouTube 21 字/秒，最短 cue 833ms、条间最小间隔 83ms，都是广播成文标准。

这两项会出现在 `skipped` 里并说明原因，不会静默通过。

## 复现性：能证明才算

manifest 必须覆盖三样：**整树 hash**（排除 node_modules/产物）、**out.mp4 的 sha256**、**环境指纹**（引擎版本 / ffmpeg build / 字体 / fps / 分辨率）。缺 `outSha256` 就别宣称"字节一致"——那只是"这次看起来一样"。

同一份源码重渲，用 `video_diff` 判 `identical` 来证明，并把结论写进 changelog。

## 硬流程

1. **写码** → 2. `video_render` → 3. `video_inspect` + `read_image` 看帧 → 4. `video_verify` → 5. 不过就改 → 6. `video_diff` 证明只改了该改的 → 7. `present`

三条不能跳：

- **没看帧不算做完**。渲染退出码 0 也可能是一屏错位或全黑。
- **未过 verify 不得 present**。质检分数是交付门禁，不是建议。
- **改一版就要 diff**。`identical` 说明改动没生效；`regressed` 说明改坏了。

## 复用清单

已装的 14 个 skill 在 `<dshHome>/skills-video/`：

- 🟢 可商用：`video-shotcraft`、`remocn`、`remocn-video`、`animation-principles`、`shot-composition`、`remotion-video`、`beat-sync-editing`、`color-motion`、`motion-background`、`logo-animation`、`motion-art-direction`、`after-effects`
- 🟡 仅个人非商用：`video-talkcraft`、`anything2explainer`（PolyForm Noncommercial，见各自目录下 `_NONCOMMERCIAL-NOTICE.md`）。

**要商用时的替代路径**（不要只说"必须换"，得有去处）：

1. 流程骨架可以直接沿用——确认点、分镜对账、三重验收、迭代纪律、响度交付这些方法论与许可证无关，只是别拷它们的模板、代码与提示词正文。
2. 组件与渲染底座：`remocn`(MIT)、`revideo`(MIT)、`fframes`(MIT)；或买 Remotion 商业授权（公司规模超限需付费）。
3. 镜头与方法：`video-shotcraft`(Apache-2.0)、iart 的 9 个 skill(MIT) 都可商用，只是覆盖不到"字级时间戳口播"与"黑底科普长片"这两条最完整的流水线，需要自己补。

读 skill 的方式：`skill` 工具按名字加载；附属 `references/`、`template/`、`assets/` 都在同一个 skill 目录下，用相对路径引用。
