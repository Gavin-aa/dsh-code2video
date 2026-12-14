# 代码视频引擎（Code2Video engine）

## 它解决什么

代码生成视频的失败几乎都不是"渲染不出文件"，而是**文件出来了，但没人看、也没人验**。渲染退出码是 0，画面却是全黑、字幕糊出边界、旁白晚两秒。写代码的 agent 察觉不到，因为它没有眼睛。

这个插件补的就是眼睛和尺子：**抽帧让模型真的看见，确定性检查让质量有分数**。

## 四个工具

| 工具 | 作用 | 关键点 |
|---|---|---|
| `video_render` | 用 Manim 或 Remotion 渲染，返回 MP4 与 3 张关键帧 | 长渲染带超时；超时返回日志尾部以便缩小范围 |
| `video_inspect` | 元数据 + 定点抽帧 + 12 帧联系表 | 帧只给路径，用 `read_image` 打开——结果有界，不烧 token |
| `video_verify` | 黑帧 / 静帧 / 静音 / 爆音 / **响度(EBU R128)** / 安全区侵占 / **音画同步** / **taste(motion-density·still-window·saturation-budget·end-still·cps)**，逐项带 `fix` | 纯 ffmpeg 检测器，同一输入永远同一分数 |
| `video_diff` | 两次渲染逐帧 PSNR 对比 | `identical` / `changed` / `regressed`，用来证明改动生效且没弄坏别处 |

## 用法

```
video_render { project: "scenes/demo", engine: "manim", scene: "Demo", quality: "medium" }
video_inspect { path: ".code2video/demo-202612071830/frames/..." }
video_verify  { path: ".code2video/demo-202612071830/out.mp4", expectDuration: 12 }
video_diff    { a: "旧版.mp4", b: "新版.mp4", checkQuality: true }
```

配套的 `code2video` agent 预设（「视频导演」）已经写好门禁：**没看帧不算做完，未过 verify 不得 present**。

## 引擎与依赖

- **Manim**：默认用独立 venv `<dshHome>/tools/manim-venv`，可用 `manimPython` 覆盖。
- **Remotion**：要求工程目录里已有 `node_modules`（含 `remotion` 与 `@remotion/cli`），插件用 Node 直接跑 CLI 的 JS 入口，避免 `.cmd` 走 shell 的引号问题。
- **ffmpeg**：按 `ffmpegPath` → `C2V_FFMPEG` → `<dshHome>/tools/ffmpeg/bin` → `PATH` 解析。**不要指向 Remotion 自带的那份**——它是精简构建，没有 lavfi 与滤镜，只够自己拼帧。

## 已知边界（不要当成能用）

- **不读画面里的文字。** 所有检查都是像素与音频统计，没有 OCR、没有 ASR。字幕错一个字、把「2.5 倍」写成「25 倍」、贴错产品的截图——**全都能拿到 score 1.0**。内容正确性只能靠逐句对照脚本抽帧人审，并且交给没参与创作的人看。
- **响度只做测量，不做修正。** `loudness` 报积分响度/LRA/真峰并给两遍 `loudnorm` 的处方，但不自动改音频。
- **taste 只测五件事，且用相对阈值。** `motion-density` / `still-window` / `saturation-budget` / `end-still` / `cps`。静止判据是 `≤ max(0.05, 该片 P90 × 5%)`——绝对阈值在 Manim（P90≈1.0）与 Remotion（P90≈2.7）之间没有可比性。`cps` 需要传 `subtitles`（SRT），阈值取广播标准。`text-height`（需 OCR）、`focus-compete`（需连通域）**未实现**，会在 `skipped` 里显式说明。
- **查过开源生态，没有现成的这几项。** 视频帧上的最小字号校验、单帧多主体评分、运动密度指标、帧级 design-token 一致性，GitHub 上均无成品实现（只有显著性模型输出掩码、或网页/DESIGN.md 粒度的 linter）。所以这几项是自己写的，不是重复造轮子。
- **饱和度用的是平均 SATAVG，不是"高饱和区域面积占比"**。前者便宜确定，后者要逐像素直方图；阈值因此定得保守，只抓"整片发荧光"。

- **音画同步用相关性估计，不是逐字对齐**。做法是画面差分包络（0.1s 网格）与音频 RMS 包络做 ±1.5s 互相关，取 |r| 最大的滞后。合成素材实测：真值 0s 判 0.1s，真值 1.0s 判 1.1s。边界是——若两条包络没有共同结构（纯配乐、纯环境音），会报 `skipped` 而不是硬猜偏移。
- **安全区检查是代理指标**：靠画面外缘 6% 条带的亮度动态范围判断"内容压边"，不做 OCR，因此只是"疑似出框"，不是精确的文字包围盒。
- **LGPL ffmpeg 构建没有 libx264**（只有 openh264 / nvenc / qsv / MediaFoundation）。当前两条引擎都不需要它；若你后续要自己拼帧成 H.264，改用 `h264_mf` 或换 GPL 构建。
- **Remotion 的 TEMP 必须留在工作盘**。插件已强制把 TEMP/TMP 指到产物目录下的 `tmp/`；若手动跑 Remotion 而 TEMP 落在 `C:\Users\...\.dsh` 下，ffmpeg 会报 `Permission denied`。
- **Renders 是同步的**。默认 900 秒上限，超出即超时。需要更长的渲染请用 shell 工具跑后台任务。
- **Remotion 商业授权**：Remotion 的 license 不是 OSI 许可，公司规模超限需付费。要绕开可换 `revideo`(MIT) / `fframes`(MIT)，但那需要自己接引擎适配。
- 预设指向的 `<dshHome>/skills-video` 根里，`video-talkcraft` 与 `anything2explainer` 是 **PolyForm Noncommercial**，仅限个人非商用——它们不随本仓库分发。

## 产物布局

```
<workspace>/.code2video/
├── <name>-<timestamp>/
│   ├── out.mp4
│   ├── frames/frameXX-*.png + contact-sheet.png
│   └── render-manifest.json     schema 2：整树 hash + 输出 hash + 环境指纹
└── tmp/                         Remotion 的 TEMP
```

`render-manifest.json` 是复现性证据，schema 2 覆盖三件事：

| 字段 | 作用 |
|---|---|
| `projectTreeSha256` | 整棵工程树（排除 `node_modules`/产物），`projectFileCount` 记文件数 |
| `outSha256` | 输出 MP4 自身的 sha256 —— 没有它就别宣称"字节一致" |
| `env` | node / 平台 / 时区 / ffmpeg build / 引擎版本（manim、remotion） |
| `spec` | 宽高 / fps / 时长 / 编码 / 音轨 |
| `deterministic` | 只有前两者齐备时为 true |

实测：同一份源码重渲，`video_diff` 判 `identical`（PSNR = inf）。
