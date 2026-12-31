<p align="center">
  <strong><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a></strong>
</p>

<h1 align="center">pilot2d</h1>

<p align="center">
  零运行时依赖、面向 AI Agent 的 2D 风格化游戏资产管线、视觉审美门禁与 Godot 4 确定性实机验证 CLI。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20">
</p>

`pilot2d` 将 AI 生成的 2D 游戏美术转化为**可编辑的 Godot 4 `.tres` 战斗动画与帧数据**、**像素级锁定的多表情立绘变体**、**400% 放大防丑视觉门禁**、**零抢焦点离屏实机验证**以及**五端原生 / 沙箱 iframe 离线导出** — 全程 `"dependencies": {}`，仓库零二进制文件。

---

## 1. 终结 AI 精灵瞬移与僵硬战斗动作

AI 生成的序列帧在挥刀/突刺时剪影宽度剧烈变化。朴素的 `tight-bbox` 裁剪会逐帧偏移角色重心，导致脚底在地面上来回瞬移。`pilot2d anim build` 保留原始单元格锚点（`preserve-cell`），自动合成方向性运动残影（delta smear）与仅含本体的纯白受击闪白（hit-flash），自动重映射 `WINDUP`/`ACTIVE`/`RECOVERY` 帧索引，并导出可直接在 Godot 编辑器中调整的 `SpriteFrames .tres` 与 `frame-data.json`。

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-animated.png" alt="pilot2d 绯红浪人循环动态 Before vs After 对比（脚底漂移从 105.3px 降至 7.1px，降低 14.8 倍）" width="100%">
</p>

- **角色 A — 绯红浪人（`hero.tres`）**：脚底漂移 **`105.3px → 7.1px`**（**`14.8×`** 改善；仅关键帧漂移 **`3.2px`**），泛洪抠图最大白边 **`0.73%`**，通过 `anim-rig-report.json` 校验。

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-card.png" alt="角色 A 长刀浪人 Before vs After 序列帧对比卡" width="100%">
</p>

- **角色 B — 玉甲长枪手（`lancer.tres`，零调参复用）**：同一条 CLI 管线直接复用至第二个角色 — 脚底漂移 **`58.6px → 8.4px`**（**`7.0×`** 改善；仅关键帧漂移 **`0.6px`**），最大白边 **`0.37%`**，护甲完整保留。

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-lancer-before-after-card.png" alt="角色 B 长枪手零调参复用对比卡" width="100%">
</p>

---

## 2. 像素级立绘变体锁定与白蕾丝柔边抠图

AI 重绘表情时常出现 2–5 px 头部漂移或衣物篡改，而全局色键（chroma）会误删白丝巾、蕾丝领口与高光。`pilot2d` 结合感知空间的 **OKLab 柔边泛洪抠图**（`--matte flood`，配合可选 `--clean-pockets` 清除封闭平坦底色三角洞）与 **`asset portrait-lock`**，自动对齐偏移并严格保证面部 ROI 之外零像素变化。

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/portrait-lock-studio-card.png" alt="侦探立绘 OKLab 泛洪抠图完整保留白蕾丝与像素级眼神锁定对比卡" width="100%">
</p>

- **OKLab 泛洪抠图**：**`0.0%` 白边**，白色蕾丝领口与丝巾完整保留。
- **自动对齐 ROI 融合**：自动消除 **`[-3, 0]px`** 的 AI 原图偏移（`864×1152` 画布，`faceRoi [326, 238, 204, 104]`，`feather 6px`）。
- **外部零误差保证**：**`maxOutsideDelta = 0`**、**`outsideChangedPixels = 0`**、**`silhouetteDriftPx = 0px`**，`insideChangedPct = 92.01%`，`portrait-lock-report.json` 校验通过。

---

## 3. 端到端 AI Agent 2D 实机验证与五端导出护城河

无需抢占操作系统窗口焦点即可运行真实 Godot 4.8 战斗回放，自动合成带阶段标签与判定框的主角 ROI 16 帧胶片条，进行 400% 放大像素审计，并完成五端无头原生导出 — 包括可运行于严格沙箱 iframe 中的离线单文件 H5。

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/dojo-action-filmstrip.png" alt="Godot 4.8 神道道场 16 帧主角 ROI 战斗胶片条（含 WINDUP/ACTIVE/RECOVERY 标签与判定框叠加）" width="100%">
</p>

- **真实 Godot `4.8.0.stable` 实机采集**（`linux-vm-xvfb`，`Mesa llvmpipe`，零 macOS GUI 弹窗）：**16 帧主角 ROI 胶片条**（`F014–F074`，裁剪 `[306, 277, 709, 443]`，`1798×832`），`F038` 激活判定框并触发受击闪白，**`maxDrawCalls = 27`**、**`startupMs = 751ms`**、**`runtimeErrors = 0`**（诚实标注软件渲染器 `13.44 FPS` 提示）。
- **400% `aesthetic audit`**：像素级白边、接缝、顶部留空及法线贴图审计，自动输出 400% 最近邻放大检查表。
- **零抢焦点 Lima Linux VM 验证**：纯 CLI 零挂载（`mounts: []`）Apple `vz` ARM64 虚拟机（`Xvfb` + Mesa + Godot 4.8），另支持 SSH 远端 Windows GPU 卸载与纯无头 `--preflight-only`。
- **五端无头导出与离线单文件 H5**：原生无头打包 `web`（含 gzip+base64 `.wasm`/`.pck`、`DecompressionStream` 与 AudioWorklet shim 的 `--single-html`）、`macos`、`windows`、`ios`、`android`，内置无头 Chrome CDP WebGL2 冒烟测试并支持 **`--sandbox-iframe`**（`<iframe sandbox="allow-scripts">`）。

---

## `v0.3.0` 新增能力

- **`pilot2d web smoke --actions`**：静音、零抢焦点自动化浏览器输入/焦点 E2E 验证（`--action-timeout-ms`），支持 OOPIF 与 `<iframe sandbox="allow-scripts">` 子会话按键路由、POSIX 进程组防孤儿 Chrome 回收，以及 Node 26 `PipeWrap` 干净退出修复。
- **程序化音效、循环接缝检测与部件关节预览**：新增 `pilot2d audio sfx`（零依赖 `earshot` 薄适配层，默认串联 `audio prep` + `audio verify`）、`pilot2d audio verify --loop-check`（严格 `blockAlign` 与接缝爆音门禁）以及 `pilot2d anim sheet-ingest --facing <left|right> --strict-joints`（输出 `parts-rig-preview.png` 与关节重叠报告）。
- **电影级表现与打击感套件 + 穹顶法线贴图**：发布 `pilot2d asset normal-map`、三款 WebGL2 Compatibility 安全着色器（`pilot2d_cinema_grade.gdshader`、`pilot2d_sprite_rim_light.gdshader`、`pilot2d_transition.gdshader`）及 8 个 `pilot2d_presentation/` GDScript 脚本（`atmosphere_2d.gd`、`camera_rig_2d.gd`、`foley_player_2d.gd`、`juice_director_2d.gd`、`portrait_stage_2d.gd`、`transition_layer.gd`、`ui_polish.gd`、`vfx_burst_2d.gd`）。
- **核心加固与跨平台导出修复**：通过 `vertex()` 中的 `varying vec4 v_modulate` 修复 `pilot2d_sprite_rim_light.gdshader` 的 `tex^2`/`alpha^2` 变暗问题，对齐 Godot 4 2D `+Y down` 法线方向，新增不依赖 Xcode `lipo` 的纯 Node Mach-O/fat header 校验（`export --targets macos`），在沙箱/嵌入网页中以 `navigator.userActivation?.hasBeenActive` 守护 `canvas.focus()`，将 `plugin.cfg` 同步至 `0.3.0`，并完善 Node 20/26 测试兼容性。

## `v0.2.0` 新增能力

- **`pilot2d anim sheet-ingest`**（帧序列与 `--mode parts` 部件切分）：支持 `.png`/`.jpg`/`.jpeg`/`.webp` 多帧动作表与剪纸骨骼部件表，集成 OKLab 泛洪抠图（`--clean-pockets`）、高度锁定、脚底锚定、Godot 4 `.tres`、棋盘格预览/跑步机 APNG 与自动锚点推断 `parts-manifest.json`。
- **`pilot2d anim audit-motion`**：抗背景纹理干扰的 `STATIC_SPRITE_SLIDE` 静态滑步审计（`60%×65%` 内核 ROI、`±2px` 局部配准与严格双侧背景见证），输出 `motion-filmstrip.png`、`motion-showcase.apng` 与 `motion-audit-report.json`。
- **Godot 4 活体表演手感库**：`locomotion_2d.gd`、`secondary_motion_2d.gd` 与 `quadruped_rig_2d.gd`（新增可选 `shoulder_max_offset_x` 肩关节水平偏移钳制，适配圆肩剪纸骨骼），由 `pilot2d init --template godot4-2d` 自动复制。
- **确定性 `aesthetic audit` 分类优先级与 `pilot2d --version`**：严格按 `screenshots -> sprites -> props -> backgrounds` 去重归类，并动态输出版本号 `0.2.0`。

## 电影级光影、打击感与美术 UI 表现层（P8）

- **`pilot2d asset normal-map`**：零依赖球面穹顶欧氏距离场（EDT）+ 内部钳制 3×3 Sobel 切线空间法线贴图生成器（`--suffix` 默认 `*_n.png`、`--volume`、`--detail`、`--strength`、`--bevel-px`、`--invert-y`），保留源图 Alpha 通道、透明区严格中性 `(128, 128, 255)`，输出可校验的 `normal-map-report.json`（`pilot2d validate normal-map-report <file>`）。
- **WebGL2 Compatibility 安全着色器**：`pilot2d_cinema_grade.gdshader`（单次 `hint_screen_texture`，9 次采样）、`pilot2d_sprite_rim_light.gdshader`（严格受光侧定向轮廓光 + 保留 `Sprite2D.modulate`/顶点 `COLOR` + 原生 `void light()` `PointLight2D` 法线受光 + 双通道焦点高亮）与 `pilot2d_transition.gdshader`（`fade`、`iris`、`cinema_wipe`、`ink_dissolve`，0 次屏幕纹理采样）。
- **`pilot2d_presentation/` GDScript 套件**（由 `pilot2d init --template godot4-2d` 自动安装，支持脚本相对路径独立迁移）：`Pilot2DAtmosphere2D`（含 `darkroom_safelight` 在内 5 套氛围预设、柔焦环境粒子与 `attach_lit_sprite`）、`Pilot2DCameraRig2D`、`Pilot2DJuiceDirector2D`（全局引用计数保证退树/多实例恢复的真实时间顿帧、护眼 `flash_exposure`、NaN/尖峰安全的 `AnalyticalSpring`）、`Pilot2DVfx2D`（冲击环、火花、尘土与渐细刀光丝带）、`Pilot2DTransitionLayer`、`Pilot2DUIPolish`（`FOCUS_NONE` 防误触、高可读禁用态底色与高对比度四态编辑主题、无缺字矢量三角光标的 `TypewriterBox`）、`Pilot2DPortraitStage2D` 与 `Pilot2DFoleyPlayer2D`（支持 `base_volume_db` 基础音量偏移）。

---

## 60 秒快速上手（100% 原创 MIT 资产）

仅需 **Node.js `>= 20.0.0`**，无需安装任何运行时依赖。

```sh
# 克隆仓库
git clone https://github.com/tony-sha/pilot2d.git
cd pilot2d

# 生成两名原创 MIT 角色（浪人 + 长枪手），执行抠图/审美审计、
# 构建 Before vs After 动画管线（.tres）、初始化可运行 Godot 4.8 工程并执行无头预检
node examples/combat-motion-showcase/run-showcase.mjs \
  --out /tmp/pilot2d-showcase \
  --second-character

# 可选：在 Lima Linux VM 中采集真实 16 帧带标注的 action-filmstrip.png
npx pilot2d vm up
node examples/combat-motion-showcase/run-showcase.mjs \
  --out /tmp/pilot2d-showcase-vm \
  --second-character \
  --vm
npx pilot2d vm down
```

### MIT 演示管线实测数据

直接采集自 `examples/combat-motion-showcase/run-showcase.mjs --second-character --vm`（Godot `4.8.0.stable`，macOS ARM64 宿主 + 零挂载 Lima `vz` Linux VM `Mesa llvmpipe`，`0` 次本地 macOS GUI Godot 启动）：

| 检查项 | Before（`tight-bbox`，无残影） | After（`preserve-cell` + `autoSmear` + `remapIndices`） | 改善 / 结果 |
| --- | ---: | ---: | --- |
| 角色 A — 长刀浪人（`slash`）脚底漂移 | `37.5 px` | `6.4 px` | **`5.9x`**（`4 -> 6` 帧 + `hero.tres` + 受击闪白） |
| 角色 A 质心抖动（`maxCentroidJitterPx`） | `17.25 px` | `11.82 px` | `indicesRemapped: true`, `aestheticAuditOk: true` |
| 角色 B — 长枪手（`thrust`，第二角色复用）脚底漂移 | `40.4 px` | `9.4 px` | **`4.3x`**（`4 -> 6` 帧 + `lancer.tres` + 受击闪白） |
| 角色 B 质心抖动（`maxCentroidJitterPx`） | `28.51 px` | `8.55 px` | **`3.3x`** 降低 |
| 鼠尾草绿（`#8FA69A`）白围巾泛洪抠图（`feather=18`） | — | `haloPct = 0%` | `auditOk: true`（`exit 0`） |
| 独立 Godot 4.8 工程预检（`--preflight-only`） | — | 检查 `11` 个脚本 | `ok: true`，`0` 次本地 GUI 启动 |
| Linux VM 实机 16 帧标注 `action-filmstrip.png` | — | `16` 帧（`WINDUP`/`ACTIVE`/`RECOVERY` + 判定框） | `gatePassed: true`, `runtimeErrors: 0` |

分阶段耗时（源自 `showcase-metrics.json`，冷启动总墙钟耗时 `7.8 s`）：

| 阶段 | 耗时 |
| --- | ---: |
| `spriteGenMs`（纯 Node 生成角色 A/B 及鼠尾草底抠图测试图） | `1638 ms` |
| `pilot2dBuildMs`（抠图预处理、审美审计、角色 A/B 动画构建与对比图） | `1710 ms` |
| `godotPreflightMs`（`pilot2d init` + 无头 Godot 4.8 脚本预检） | `845 ms` |
| `vmVerifyMs`（Lima Linux VM 增量同步 + 16 帧 Godot 4.8 采集） | `3638 ms` |

---

## CLI 命令参考

| 命令 | 用途与关键参数 |
| --- | --- |
| `pilot2d doctor` | 探测 Node、`ffmpeg`、`ffprobe`、Godot、`uv`、抠图 venv、Chrome、Lima VM、导出模板及可选 `--host <sshHost>`。 |
| `pilot2d setup <matting\|godot>` | 预演或安装可选隔离工具（`--yes`、`--dry-run`、`--json`）。 |
| `pilot2d init <dir> --template godot4-2d` | 生成自包含 `1920×1080` Godot 4 工程，内置 `Pilot2DRunner`、战斗与活体表演手感库（含 `locomotion_2d.gd`、`secondary_motion_2d.gd`、`quadruped_rig_2d.gd`）与风格化 2D Shader。 |
| `pilot2d asset prep <input.png> --art-bible <file> --out <dir>` | 柔边 OKLab 抠图（`--matte chroma\|flood\|ai\|none`、`--key-color #RRGGBB\|auto`、`--feather <0..120>`、`--tolerance <0..255>`、**`--clean-pockets`** 在 `flood` 模式下安全清除封闭平坦底色三角洞并保护内部阴影/白蕾丝）、调色板校准、SDF 法线贴图与 `--godot-tres`。 |
| `pilot2d asset portrait-lock --base <png> --variants <csv> --out <dir>` | 自动对齐并像素锁定多表情立绘（`--mode patch\|verify`、`--face-roi x,y,w,h`、`--feather 4`、`--max-outside-delta 0`、`--no-zoom`）。 |
| `pilot2d asset atlas <dir> --out <dir>` | MaxRects 成对漫反射+法线图集打包（`--extrude 2`、`--format godot\|generic`）。 |
| `pilot2d asset gen --spec <file> --out <dir>` | ComfyUI `ArtGenSpec v1` 生成控制面（`--backend mock\|comfyui-local\|comfyui-remote`、`--candidates 1..4`、`--prep`）。 |
| `pilot2d comfy <status\|up\|down> --host <sshHost>` | 通过 SSH 检查或启停远端 Windows ComfyUI（`--comfy-dir`、`--port 8188`、`--busy-procs`）。 |
| `pilot2d anim --input <dir\|sheet.png> --out <dir>` | 脚底锚点锁定切图与对齐（`--align-mode tight-bbox\|preserve-cell`、`--matte`、`--fps`、`--emit-frames`）。 |
| `pilot2d anim build --rig <anim-rig.json> --out <dir>` | 编译多动作配置为统一 Godot 4 `SpriteFrames .tres`、`frame-data.json`、残影、闪白及防僵硬门禁。 |
| `pilot2d anim smear --from <a.png> --to <b.png> --out <dir>` | 纯 Node 方向性运动残影合成、可选 `--emit-inbetween` 与纯白剪影 `--emit-hit-flash`。 |
| `pilot2d anim sheet-ingest --in <sheet> --grid <c>x<r> --out <dir>` | 导入 `.png`/`.jpg`/`.jpeg`/`.webp` 多帧动作表（`--slice-frames`、`--matte flood --clean-pockets`、`--trim-height-lock`、`--anchor bottom-center`），输出 `frames/`、长条图、`.tres`、棋盘格预览与跑步机校验 APNG；或 `--mode parts --part-names <csv> [--facing left\|right] [--strict-joints]` 切分剪纸骨骼部件表（`parts/`、`parts-contact-sheet.png`、`parts-rig-preview.png`、`parts-manifest.json`）。 |
| `pilot2d anim audit-motion --frames-dir <dir> --actor-boxes <json> --out <dir>` | 抗背景纹理干扰的 `STATIC_SPRITE_SLIDE` 静态滑步审计（中心 60%×65% 内核 ROI + ±2px 配准），输出 `motion-filmstrip.png`、`motion-showcase.apng` 与 `motion-audit-report.json`。 |
| `pilot2d aesthetic audit (--project <dir> \| --input <path>)` | 防丑像素审计（`--max-halo-pct 2.5`、`--max-seam-delta 18`、`--max-top-void-pct 35`、`--pixel-art`、`--as-screenshots`；`>= 640×360` 不透明 PNG 自动识别为截图）及 400% 放大拼图。 |
| `pilot2d lint de-ai --project <dir>` | 检查玩家可见文案与 UI 字符串中的设计腔术语及结构反模式（`--rules <file>`）。 |
| `pilot2d shader audit (--project <dir> \| --input <gdshader>)` | WebGL2 / GLES300 `.gdshader` 静态兼容性与纹理采样预算审计。 |
| `pilot2d level lint (--input <json> \| --from-tscn <tscn>)` | 碰撞检测、两阶段可达性 BFS（静态/可破坏障碍）、软锁与遮挡检查。 |
| `pilot2d font <setup\|subset>` | 隔离 `uv` `fonttools` 环境安装与 OpenType 开源协议校验子集化（`--symbols-font`、`--dry-run`）。 |
| `pilot2d audio prep <input> --role <sfx\|bgm\|ambience> --out <dir>` | 安全静音裁剪 + 两遍线性 EBU R128 `loudnorm` / 短瞬态峰值归一化（`ffmpeg`）。 |
| `pilot2d audio sfx --prompt "<desc>" --out <file.wav\|ogg>` | 零依赖 `Leonxlnx/earshot` 音效薄适配层（`--count 1..5`、`--no-prep`、`--no-verify`、`--earshot-bin`、`--dry-run`），默认串联 `audio prep` + `audio verify` 并输出 `audio-sfx-report.json`。 |
| `pilot2d audio verify --input <file\|dir>` | 纯 Node 基-2 FFT 频带信噪比 + `ffmpeg` EBU R128 LUFS / 真峰值 / 削波 / 直流偏移门禁，可选 `--loop-check [--max-loop-click-db -50]` 循环接缝爆音检测。 |
| `pilot2d sim-fuzz --project <dir> --script <res://fuzz.gd> --runs <n>` | 多核纯无头 Godot 4 蒙特卡洛仿真模糊测试（零 GUI / 零抢焦点）。 |
| `pilot2d vm <status\|setup\|up\|down>` | 管理零挂载本地 ARM64 Lima `vz` Linux 验证虚拟机（`--name pilot2d-verify`、`--cpus`、`--memory`、`--disk`）。 |
| `pilot2d verify --project <dir> --script <replay> --gate <gate>` | 确定性实机验证：支持 `--backend linux-vm`、`--host <sshHost>`、`--preflight-only` 或显式 `--allow-local-gui`；支持 `--debug-overlay`、`--debug-collisions`、`--no-de-ai`、`--strict-fps`、`--video`。 |
| `pilot2d templates <status\|install>` | 探测或防 zip-slip 安全安装官方 Godot 4.8 导出模板。 |
| `pilot2d export --project <dir> --targets <csv\|all>` | 无头原生打包导出：`web`（含 `--web-theme`、`--single-html`、`--web-max-gzip-mb`）、`macos`、`windows`、`ios`、`android`。 |
| `pilot2d web smoke (--dir <dir> \| --file <single.html>) --out <dir>` | 零抢焦点静音无头 Chrome CDP WebGL2 冒烟测试与 POSIX 进程组防孤儿回收（`--actions <steps.json>`、`--action-timeout-ms`、`--sandbox-iframe`、`--coop-coep`、`--timeout-ms`）。 |
| `pilot2d perf (--dir <dir> \| --file <single.html>)` | 无头 Chrome CDP WebGL2 帧率、p99 帧耗时、堆斜率与自定义指标预算门禁。 |
| `pilot2d evaluate <telemetry.json> --gate <gate.json>` | 根据门禁、美术圣经与回放契约评估遥测与截图。 |
| `pilot2d compose <telemetry.json> --frames-dir <dir> --out-dir <dir>` | 生成 `contact-sheet.svg`、`contact-sheet.png`、CSP 锁定 `report.html` 与可选 `replay.mp4`。 |
| `pilot2d validate <schema-type> <file>` | 严格 JSON Schema 校验器，支持 JSON Pointer 错误、10 MiB 上限与原型链污染拦截。 |

### 退出码

- `0`：通过
- `1`：Schema 校验、预检语法、运行时错误或门禁失败
- `2`：参数用法错误、缺少外部二进制、安全拦截或运行时异常

---

## 默认安全与卫生准则

- **零运行时 npm 依赖**（`"dependencies": {}`），仓库**零追踪二进制文件**。
- **零 Shell 字符串拼接**：全部子进程调用均通过 `shell: false` 参数数组执行。
- **路径 containment 与软链逃逸防护**：覆盖输入、输出、`override.cfg`、`export_presets.cfg`、ZIP 归档及 PNG 解压上限（`64M` 像素 / `256 MiB`）。
- **macOS 焦点安全默认策略**：`pilot2d verify --driver godot4` 默认 fail-closed（`LOCAL_GUI_BLOCKED_ON_MACOS`，退出码 `2`），除非显式传入 `--backend linux-vm`、`--host`、`--preflight-only` 或 `--allow-local-gui`。
- **HTML/SVG 全量转义**与无脚本 CSP 锁定报告。

## 环境要求

- **Node.js `>= 20.0.0`**（推荐使用 Node `22+` 以启用 `web smoke` 与 `perf` 所需的内置 `WebSocket`）。
- 可选外部依赖：`ffmpeg` / `ffprobe`（音视频）、`uv`（隔离 `rembg` 抠图与 `fonttools` 字体子集化）、Godot `4.x`（实机验证与导出）、Lima（macOS 下的零抢焦点 `pilot2d vm` 后端）。

## 相关文档

- [`CHANGELOG.md`](CHANGELOG.md) — 发布日志（`v0.3.0`、`v0.2.0`、`v0.1.0`）
- [`examples/combat-motion-showcase/README.md`](examples/combat-motion-showcase/README.md) — 可复现 MIT 演示项目
- [`docs/2d-industrialization-sop.md`](docs/2d-industrialization-sop.md) — 风格化 2D 工业化 SOP
- [`docs/EXTERNAL-VALIDATION-CHECKLIST.md`](docs/EXTERNAL-VALIDATION-CHECKLIST.md) — 5 位开发者无引导验证清单
- [`templates/godot4-2d/`](templates/godot4-2d/) 与 [`templates/specs/`](templates/specs/) — 工程模板与 ComfyUI 规范

## 许可证

MIT — Copyright (c) 2026 tony-sha。详见 [LICENSE](LICENSE)。
