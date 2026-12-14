# dsh-code2video — 代码视频引擎

**用代码做视频，最坑的不是渲染不出来，而是渲染成功了却没人看**：画面全黑、字幕糊出画外、旁白晚两秒、某一镜静帧卡了四秒——退出码是 0，文件也在，写代码的 agent 就此宣布完成。它没有眼睛。

这个插件补的就是眼睛和尺子：**抽帧让模型真的看见，确定性检查让质量有一个分数**。四个工具 + 一个「视频导演」预设，预设里写死三条门禁——没看帧不算做完，没过分不得交付，改一版必须证明只改了该改的。

## 四个工具

| 工具 | 作用 | 关键点 |
|---|---|---|
| `video_render` | 用 Manim 或 Remotion 起一次渲染，返回 MP4 和 3 张关键帧 | 长渲染带超时；超时返回日志尾部，好让你缩小范围重来 |
| `video_inspect` | 元数据 + 定点抽帧 + 12 帧联系表 | 只返回**帧的路径**，让模型用 `read_image` 自己去看——结果有界，不烧 token |
| `video_verify` | 黑帧 / 静帧 / 静音 / 爆音 / 响度（EBU R128）/ 安全区侵占 / 音画同步 / 构图密度·静止窗口·饱和度·结尾静止·字幕速度，逐项带 `fix` | 纯 ffmpeg 检测器，同一份输入永远同一个分数 |
| `video_diff` | 两次渲染逐帧 PSNR 对比 | `identical` / `changed` / `regressed`——用来证明改动生效、而且没弄坏别处 |

`video_verify` 的分数是**编译错误级别的信号**，不是建议：它只做机器能判的事，判不了的（字幕错别字、贴错产品图）会在 `skipped` 里明说，不假装通过。

## 视频导演预设

装完预设列表里多一个「视频导演」（`id: code2video`）。人物设定里三条不可协商的规矩：

1. 渲染后必须 `video_inspect` + `read_image` 看帧——没看过的片子不算做完；
2. 未过 `video_verify` 不得 `present`；
3. 改一版必须 `video_diff`，证明只改了该改的地方。

引擎按内容选：讲解 / 数学 / 教育 → Manim；产品 / 动效 / 宣传 → Remotion；3D / 空间 → Three.js。全流程、产物目录、镜头与动效的路由表都在 `code2video-dsh` 这个 skill 里，开工先读它。

## 安装

```powershell
git clone https://github.com/Gavin-aa/dsh-code2video
```

DSH 里 **插件 → 添加插件** 选目录，或者：

```
plugin_manager  action=install_bundle  target=<克隆下来的目录>
plugin_manager  action=set_bundle      target=@local/dsh-code2video  enabled=true
```

（包名是 `@local/dsh-code2video`，所以 `set_bundle` 填这个名字。）

**重启 DSH**，然后选「视频导演」预设。

依赖：

- **ffmpeg**：按 `ffmpegPath` → 环境变量 `C2V_FFMPEG` → `<dshHome>/tools/ffmpeg/bin` → `PATH` 的顺序找。**别指向 Remotion 自带那份**——那是精简构建，没有 lavfi 和滤镜，只够自己拼帧。
- **Manim**：默认用独立 venv `<dshHome>/tools/manim-venv`，可以用 `manimPython` 指到别处。
- **Remotion**：工程目录里要有 `node_modules`（含 `remotion` 和 `@remotion/cli`）。插件直接跑 CLI 的 JS 入口，绕开 `.cmd` 走 shell 的引号问题。

## 产物

```
<workspace>/.code2video/
├── <name>-<timestamp>/
│   ├── out.mp4
│   ├── frames/frameXX-*.png + contact-sheet.png
│   └── render-manifest.json   整树 hash + 输出 hash + 环境指纹
└── tmp/                       Remotion 的 TEMP
```

`render-manifest.json` 是复现性证据：工程树 sha256、输出 MP4 自身 sha256、node/平台/时区/ffmpeg 构建/引擎版本、编码参数。同一份源码重渲，`video_diff` 判 `identical`（PSNR = inf）——没有这层证据，"字节一致"这句话是不能说的。

## 边界

完整清单在 [docs/DETAIL.md](docs/DETAIL.md)，最要紧的几条：

- **它不读画面里的文字。** 没有 OCR、没有 ASR。字幕错一个字、把「2.5 倍」写成「25 倍」、贴错截图——**都能拿到 1.0 分**。内容对不对只能靠抽帧逐句对照，并且交给没参与创作的人看。
- **响度只测不改。** 给出积分响度/LRA/真峰和两遍 `loudnorm` 的处方，但不会替你改音频。
- **音画同步是相关性估计**：画面差分包络与音频 RMS 包络做 ±1.5 秒互相关，取 |r| 最大的滞后（实测真值 0 秒判 0.1 秒，真值 1.0 秒判 1.1 秒）。两条包络没有共同结构时（纯配乐、纯环境音）报 `skipped`，不硬猜。
- **安全区是代理指标**：靠画面外缘 6% 条带的亮度动态范围判断「内容压边」，所以只能说疑似出框，不给精确包围盒。
- **渲染是同步的**，默认 900 秒上限。更长的片子请用 shell 工具跑后台任务。
- **skill 根要你自己备**：预设把技能根指向 `<dshHome>/skills-video` 并关掉了默认根（否则通用 skill 会把目录从十几个灌到四十几个，路由表再好也被噪音淹掉）。仓库只带 `code2video-dsh` 这一个（路由 + 门禁），镜头/动效/讲解类 skill 请自行放进那个目录。
- **Remotion 的授权不是 OSI 许可**，公司规模超限要付费；想绕开可以换 `revideo`（MIT），但引擎适配要自己写。

## 许可

MIT
