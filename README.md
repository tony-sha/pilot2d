<p align="center">
  <strong><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a></strong>
</p>

<h1 align="center">pilot2d</h1>

<p align="center">
  Zero-dependency AI-agent-native 2D stylized game asset pipeline, visual aesthetics gate, and Godot 4 deterministic playtest CLI.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20">
</p>

`pilot2d` turns raw AI-generated 2D game art into **editable Godot 4 `.tres` combat animations & frame-data**, **pixel-locked multi-variant portraits**, **400% zoom anti-ugly aesthetic gates**, **zero-focus-steal off-screen verification**, and **5-platform / sandbox-iframe exports** — with `"dependencies": {}` and zero tracked binary assets in git.

---

## 1. Kill AI Sprite Teleport & Stiff Combat Motion

Raw AI sprite strips vary wildly in silhouette width when weapons swing forward. Naive `tight-bbox` cropping shifts the character's center every frame, making boots teleport across the floor. `pilot2d anim build` preserves artist cell anchors (`preserve-cell`), synthesizes directional motion-delta smears and body-only hit-flash silhouettes, remaps `WINDUP`/`ACTIVE`/`RECOVERY` frame indices automatically, and emits editable Godot 4 `SpriteFrames .tres` + `frame-data.json`.

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-animated.png" alt="pilot2d Crimson Ronin looping Before vs After combat motion comparison (105.3px to 7.1px boot drift, 14.8x less drift)" width="100%">
</p>

- **Hero A — Crimson Ronin (`hero.tres`)**: Boot drift drops **`105.3px → 7.1px`** (**`14.8×`** reduction; keyframes-only drift **`3.2px`**), max flood matte halo **`0.73%`**, validated `anim-rig-report.json`.

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-ronin-before-after-card.png" alt="Hero A Long-Blade Ronin Before vs After sprite sheet card" width="100%">
</p>

- **Hero B — Jade Polearm Lancer (`lancer.tres`, zero retuning)**: Same CLI pipeline reused on a second character — boot drift drops **`58.6px → 8.4px`** (**`7.0×`** reduction; keyframes-only drift **`0.6px`**), max flood matte halo **`0.37%`**, armor plates intact.

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/hero-lancer-before-after-card.png" alt="Hero B Jade Polearm Lancer zero-retuning reuse card" width="100%">
</p>

---

## 2. Pixel-Exact Portrait Variants & White-Lace Soft Matting

AI expression edits often shift head positions by 2–5 px or repaint garments, and global chroma keying eats white scarves, lace collars, and highlights. `pilot2d` pairs perceptual **OKLab soft flood matting** (`--matte flood` + optional `--clean-pockets` for trapped flat background triangles) with **`asset portrait-lock`** to auto-align AI shifts and guarantee zero drift outside the face ROI.

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/portrait-lock-studio-card.png" alt="Detective portrait OKLab flood matte preserving white lace and pixel-exact glance-left ROI lock" width="100%">
</p>

- **OKLab flood matte**: **`0.0%` halo**, white lace collar & silk scarf preserved cleanly.
- **Auto-aligned ROI patch**: Eliminated **`[-3, 0]px`** raw AI shift (`864×1152` canvas, `faceRoi [326, 238, 204, 104]`, `feather 6px`).
- **Exact outside guarantee**: **`maxOutsideDelta = 0`**, **`outsideChangedPixels = 0`**, **`silhouetteDriftPx = 0px`**, `insideChangedPct = 92.01%`, schema-validated `portrait-lock-report.json`.

---

## 3. End-to-End AI Agent 2D Verification & 5-Platform Export Moat

Run real Godot 4.8 gameplay replays without ever stealing OS focus, inspect high-density actor-ROI filmstrips with hitbox/phase annotations, gate sprites at 400% zoom, and ship headless native builds across 5 platforms — including offline single-file HTML5 inside strict sandboxed iframes.

<p align="center">
  <img src="https://github.com/tony-sha/pilot2d/releases/download/v0.1.0/dojo-action-filmstrip.png" alt="Godot 4.8 Shrine Dojo 16-frame actor-ROI action filmstrip with WINDUP/ACTIVE/RECOVERY pills and hitbox overlay" width="100%">
</p>

- **Real Godot `4.8.0.stable` capture** (`linux-vm-xvfb`, `Mesa llvmpipe`, zero macOS GUI spawns): **16-frame actor-ROI filmstrip** (`F014–F074`, `crop [306, 277, 709, 443]`, `1798×832`), active hitbox trigger on `F038`, **`maxDrawCalls = 27`**, **`startupMs = 751ms`**, **`runtimeErrors = 0`** (`13.44 FPS` honest software-renderer timing advisory).
- **400% `aesthetic audit`**: Pixel-level halo, seam, top-void, and normal-map audit with nearest-neighbor 400% zoom inspection sheets.
- **Zero-focus-steal Lima Linux VM verify**: Pure-CLI `mounts: []` Apple `vz` ARM64 VM (`Xvfb` + Mesa + Godot 4.8) plus optional SSH remote Windows GPU offload and pure-headless `--preflight-only`.
- **5-platform headless export & offline H5**: Native Godot 4.8 packaging for `web` (including self-contained `--single-html` with gzip+base64 `.wasm`/`.pck`, `DecompressionStream`, and AudioWorklet shim), `macos`, `windows`, `ios`, and `android`, verified via headless Chrome CDP WebGL2 smoke including **`--sandbox-iframe`** (`<iframe sandbox="allow-scripts">`).

---

## What's New in `v0.3.0`

- **`pilot2d web smoke --actions`**: muted, zero-focus-steal automated browser input/focus E2E verification (`--action-timeout-ms`), OOPIF and `<iframe sandbox="allow-scripts">` keypress routing, POSIX process-group anti-orphan Chrome cleanup, and clean Node 26 teardown (`closeAllConnections` + stdio destroy/unref).
- **Procedural SFX, loop-seam check & parts-rig joint preview**: added `pilot2d audio sfx` (thin `earshot` adapter chaining `audio prep` + `audio verify`), `pilot2d audio verify --loop-check` (strict WAV `blockAlign` + seam click gate), and `pilot2d anim sheet-ingest --facing <left|right> --strict-joints` emitting `parts-rig-preview.png`.
- **Cinema Presentation & Juice Layer + dome normal maps**: shipped `pilot2d asset normal-map`, three WebGL2 Compatibility-safe shaders (`pilot2d_cinema_grade.gdshader`, `pilot2d_sprite_rim_light.gdshader`, `pilot2d_transition.gdshader`), and the 8-script `pilot2d_presentation/` suite (`atmosphere_2d.gd`, `camera_rig_2d.gd`, `foley_player_2d.gd`, `juice_director_2d.gd`, `portrait_stage_2d.gd`, `transition_layer.gd`, `ui_polish.gd`, `vfx_burst_2d.gd`).
- **Hardening & export fixes**: fixed `pilot2d_sprite_rim_light.gdshader` `tex^2`/`alpha^2` darkening via `vertex()` `varying vec4 v_modulate`, aligned `+Y down` 2D normal-map lighting, added pure-Node Mach-O/fat header verification for `export --targets macos` (no Xcode `lipo` required), guarded sandboxed/framed `canvas.focus()` with `navigator.userActivation?.hasBeenActive`, synced `plugin.cfg` to `0.3.0`, and hardened Node 20/26 compatibility.

## What's New in `v0.2.0`

- **`pilot2d anim sheet-ingest`** (frames & `--mode parts`): ingest `.png`/`.jpg`/`.jpeg`/`.webp` multi-frame strips or cutout puppet anatomy sheets with OKLab flood matting (`--clean-pockets`), height lock, bottom-center anchoring, Godot 4 `.tres`, preview & treadmill APNGs, and pivot-inferred `parts-manifest.json`.
- **`pilot2d anim audit-motion`**: background-texture-immune `STATIC_SPRITE_SLIDE` detection using core ROI (`60%×65%`), `±2px` local registration, and strict dual background witness verification, emitting `motion-filmstrip.png`, `motion-showcase.apng`, and `motion-audit-report.json`.
- **Godot 4 living performance rigs**: `locomotion_2d.gd`, `secondary_motion_2d.gd`, and `quadruped_rig_2d.gd` (with opt-in `shoulder_max_offset_x` pivot clamp for rounded cutout shoulders) auto-copied by `pilot2d init --template godot4-2d`.
- **Deterministic `aesthetic audit` precedence & `pilot2d --version`**: strict `screenshots -> sprites -> props -> backgrounds` bucket deduplication and dynamic `0.2.0` version output.

## Presentation & Juice Layer (P8)

- **`pilot2d asset normal-map`**: zero-dependency spherical-dome EDT + interior-clamped 3×3 Sobel tangent-space normal-map generator (`--suffix` defaulting to `*_n.png`, `--volume`, `--detail`, `--strength`, `--bevel-px`, `--invert-y`), preserving source alpha with neutral `(128, 128, 255)` exterior and schema-validated `normal-map-report.json` (`pilot2d validate normal-map-report <file>`).
- **WebGL2 Compatibility-safe cinema shaders**: `pilot2d_cinema_grade.gdshader` (1 `hint_screen_texture` pass, 9 taps), `pilot2d_sprite_rim_light.gdshader` (strictly directional lit-side rim + `Sprite2D.modulate`/vertex `COLOR` preservation + native `void light()` `PointLight2D` normal-map shading + dual-channel focus highlight), and `pilot2d_transition.gdshader` (`fade`, `iris`, `cinema_wipe`, `ink_dissolve`, 0 screen taps).
- **Drop-in `pilot2d_presentation/` GDScript suite** (installed by `pilot2d init --template godot4-2d`, script-relative vendoring-safe): `Pilot2DAtmosphere2D` (5 moods including `darkroom_safelight`, bokeh ambient particles, `attach_lit_sprite`), `Pilot2DCameraRig2D`, `Pilot2DJuiceDirector2D` (global ref-counted real-time hitstop with guaranteed restore, eye-safe `flash_exposure`, NaN/spike-safe `AnalyticalSpring`), `Pilot2DVfx2D` (rings, sparks, dust, tapered motion ribbons), `Pilot2DTransitionLayer`, `Pilot2DUIPolish` (`FOCUS_NONE`, explicit 4-state editorial themes with high-opacity disabled backgrounds, `TypewriterBox` with font-independent vector caret), `Pilot2DPortraitStage2D`, and `Pilot2DFoleyPlayer2D` (with `base_volume_db` support).

---

## 60-Second Quickstart (100% Original MIT Art)

Requires **Node.js `>= 20.0.0`**. No runtime dependencies are installed.

```sh
# Install or run from a clone
git clone https://github.com/tony-sha/pilot2d.git
cd pilot2d

# Generate two original MIT fighters (Ronin + Lancer), run matting/aesthetic audits,
# build Before vs After rigs (.tres), scaffold a playable Godot 4.8 project, and preflight
node examples/combat-motion-showcase/run-showcase.mjs \
  --out /tmp/pilot2d-showcase \
  --second-character

# Optional: capture a live 16-frame annotated action-filmstrip.png inside the Lima Linux VM
npx pilot2d vm up
node examples/combat-motion-showcase/run-showcase.mjs \
  --out /tmp/pilot2d-showcase-vm \
  --second-character \
  --vm
npx pilot2d vm down
```

### Freshly Measured MIT Showcase Benchmark

Measured directly from `examples/combat-motion-showcase/run-showcase.mjs --second-character --vm` on Godot `4.8.0.stable` (macOS ARM64 host + zero-mount Lima `vz` Linux VM `Mesa llvmpipe`, `0` local macOS GUI Godot spawns):

| Check | Before (`tight-bbox`, no smear) | After (`preserve-cell` + `autoSmear` + `remapIndices`) | Reduction / Result |
| --- | ---: | ---: | --- |
| Hero A — Long-Blade Ronin (`slash`) boot drift | `37.5 px` | `6.4 px` | **`5.9x`** (`4 -> 6` frames + `hero.tres` + hit-flash) |
| Hero A centroid jitter (`maxCentroidJitterPx`) | `17.25 px` | `11.82 px` | `indicesRemapped: true`, `aestheticAuditOk: true` |
| Hero B — Polearm Lancer (`thrust`, 2nd-char reuse) boot drift | `40.4 px` | `9.4 px` | **`4.3x`** (`4 -> 6` frames + `lancer.tres` + hit-flash) |
| Hero B centroid jitter (`maxCentroidJitterPx`) | `28.51 px` | `8.55 px` | **`3.3x`** reduction |
| Sage-green (`#8FA69A`) white-scarf cutout matte flood (`feather=18`) | — | `haloPct = 0%` | `auditOk: true` (`exit 0`) |
| Standalone Godot 4.8 project preflight (`--preflight-only`) | — | `11` scripts checked | `ok: true`, `0` local GUI Godot |
| Live Linux VM 16-frame annotated `action-filmstrip.png` | — | `16` frames (`WINDUP`/`ACTIVE`/`RECOVERY` + hitbox) | `gatePassed: true`, `runtimeErrors: 0` |

Separate stage timings from `showcase-metrics.json` (total cold wall-clock `7.8 s`):

| Stage | Time |
| --- | ---: |
| `spriteGenMs` (pure-Node Hero A + Hero B + sage cutout rasterization) | `1638 ms` |
| `pilot2dBuildMs` (matte prep, aesthetic audits, Hero A & B rigs, compare PNGs) | `1710 ms` |
| `godotPreflightMs` (`pilot2d init` + headless Godot 4.8 script preflight) | `845 ms` |
| `vmVerifyMs` (Lima Linux VM delta sync + 16-frame Godot 4.8 capture) | `3638 ms` |

---

## CLI Reference

| Command | Purpose & Key Flags |
| --- | --- |
| `pilot2d doctor` | Probe Node, `ffmpeg`, `ffprobe`, Godot, `uv`, matting venv, Chrome, Lima VM, export toolchain, and optional `--host <sshHost>`. |
| `pilot2d setup <matting\|godot>` | Dry-run or install optional isolated tools (`--yes`, `--dry-run`, `--json`). |
| `pilot2d init <dir> --template godot4-2d` | Scaffold a self-contained `1920×1080` Godot 4 project with `Pilot2DRunner`, combat & living performance feel library (`locomotion_2d.gd`, `secondary_motion_2d.gd`, `quadruped_rig_2d.gd`), and stylized 2D shaders. |
| `pilot2d asset prep <input.png> --art-bible <file> --out <dir>` | Soft OKLab matting (`--matte chroma\|flood\|ai\|none`, `--key-color #RRGGBB\|auto`, `--feather <0..120>`, `--tolerance <0..255>`, **`--clean-pockets`** to remove enclosed flat key-color pockets in `flood` mode while protecting shaded interior art), palette calibration, SDF normal map, and `--godot-tres`. |
| `pilot2d asset portrait-lock --base <png> --variants <csv> --out <dir>` | Auto-align and pixel-lock multi-variant portraits (`--mode patch\|verify`, `--face-roi x,y,w,h`, `--feather 4`, `--max-outside-delta 0`, `--no-zoom`). |
| `pilot2d asset atlas <dir> --out <dir>` | MaxRects paired diffuse+normal atlas packer with pixel extrusion (`--extrude 2`, `--format godot\|generic`). |
| `pilot2d asset gen --spec <file> --out <dir>` | ComfyUI `ArtGenSpec v1` pipeline (`--backend mock\|comfyui-local\|comfyui-remote`, `--candidates 1..4`, `--prep`). |
| `pilot2d comfy <status\|up\|down> --host <sshHost>` | Inspect or manage a remote Windows ComfyUI host over SSH (`--comfy-dir`, `--port 8188`, `--busy-procs`). |
| `pilot2d anim --input <dir\|sheet.png> --out <dir>` | Slice and align sprite sheets with Foot-Pivot Lock (`--align-mode tight-bbox\|preserve-cell`, `--matte`, `--fps`, `--emit-frames`). |
| `pilot2d anim build --rig <anim-rig.json> --out <dir>` | Compile multi-clip rigs into unified Godot 4 `SpriteFrames .tres`, `frame-data.json`, smears, hit-flash, and anti-stiff gates. |
| `pilot2d anim smear --from <a.png> --to <b.png> --out <dir>` | Pure-Node directional motion smear, `--emit-inbetween`, and binary-alpha `#FFFFFF` `--emit-hit-flash`. |
| `pilot2d anim sheet-ingest --in <sheet> --grid <c>x<r> --out <dir>` | Ingest `.png`/`.jpg`/`.jpeg`/`.webp` multi-frame sheets (`--slice-frames`, `--matte flood --clean-pockets`, `--trim-height-lock`, `--anchor bottom-center`) emitting `frames/`, strip, `.tres`, preview & treadmill APNGs, OR `--mode parts --part-names <csv> [--facing left\|right] [--strict-joints]` for cutout puppet anatomy sheets (`parts/`, `parts-contact-sheet.png`, `parts-rig-preview.png`, `parts-manifest.json`). |
| `pilot2d anim audit-motion --frames-dir <dir> --actor-boxes <json> --out <dir>` | Background-texture-immune `STATIC_SPRITE_SLIDE` audit (inner 60%×65% core ROI + ±2px registration) emitting `motion-filmstrip.png`, `motion-showcase.apng`, and `motion-audit-report.json`. |
| `pilot2d aesthetic audit (--project <dir> \| --input <path>)` | Anti-ugly pixel audit (`--max-halo-pct 2.5`, `--max-seam-delta 18`, `--max-top-void-pct 35`, `--pixel-art`, `--as-screenshots`; opaque PNGs `>= 640×360` auto-classified as screenshots) with 400% zoom sheet. |
| `pilot2d lint de-ai --project <dir>` | Scan player-facing copy and UI strings for design-doc jargon and structural anti-patterns (`--rules <file>`). |
| `pilot2d shader audit (--project <dir> \| --input <gdshader>)` | Static WebGL2 / GLES300 `.gdshader` compatibility and tap-budget auditor. |
| `pilot2d level lint (--input <json> \| --from-tscn <tscn>)` | Collision, two-pass reachability BFS (static vs destructible), softlock, and occluder lint. |
| `pilot2d font <setup\|subset>` | Isolated `uv` `fonttools` setup and OpenType license-gated font subsetting (`--symbols-font`, `--dry-run`). |
| `pilot2d audio prep <input> --role <sfx\|bgm\|ambience> --out <dir>` | Safe silence trim + 2-pass linear EBU R128 `loudnorm` / transient peak normalization (`ffmpeg`). |
| `pilot2d audio sfx --prompt "<desc>" --out <file.wav\|ogg>` | Thin zero-dep adapter for `Leonxlnx/earshot` (`--count 1..5`, `--no-prep`, `--no-verify`, `--earshot-bin`, `--dry-run`); chains `audio prep` + `audio verify` and emits `audio-sfx-report.json`. |
| `pilot2d audio verify --input <file\|dir>` | Pure-Node radix-2 FFT band SNR + `ffmpeg` EBU R128 LUFS / True Peak / clip / DC-offset gate, plus optional `--loop-check [--max-loop-click-db -50]` loop-seam click detector. |
| `pilot2d sim-fuzz --project <dir> --script <res://fuzz.gd> --runs <n>` | Multi-core pure-headless Godot 4 Monte Carlo simulation fuzzer (zero GUI / zero focus steal). |
| `pilot2d vm <status\|setup\|up\|down>` | Manage the zero-mount local ARM64 Lima `vz` Linux verification VM (`--name pilot2d-verify`, `--cpus`, `--memory`, `--disk`). |
| `pilot2d verify --project <dir> --script <replay> --gate <gate>` | Deterministic verification via `--backend linux-vm`, `--host <sshHost>`, `--preflight-only`, or explicit `--allow-local-gui`. Supports `--debug-overlay`, `--debug-collisions`, `--no-de-ai`, `--strict-fps`, `--video`. |
| `pilot2d templates <status\|install>` | Inspect or zip-slip-safely install official Godot 4.8 export templates. |
| `pilot2d export --project <dir> --targets <csv\|all>` | Headless native export for `web` (`--web-theme`, `--single-html`, `--web-max-gzip-mb`), `macos`, `windows`, `ios`, and `android`. |
| `pilot2d web smoke (--dir <dir> \| --file <single.html>) --out <dir>` | Zero-focus-steal muted headless Chrome CDP WebGL2 smoke test with POSIX process-group cleanup (`--actions <steps.json>`, `--action-timeout-ms`, `--sandbox-iframe`, `--coop-coep`, `--timeout-ms`). |
| `pilot2d perf (--dir <dir> \| --file <single.html>)` | Headless Chrome CDP WebGL2 FPS, p99 frame time, heap-slope, and custom metric budget gate. |
| `pilot2d evaluate <telemetry.json> --gate <gate.json>` | Evaluate telemetry and frames against gate, art-bible, and replay contracts. |
| `pilot2d compose <telemetry.json> --frames-dir <dir> --out-dir <dir>` | Compose `contact-sheet.svg`, `contact-sheet.png`, CSP-locked `report.html`, and optional `replay.mp4`. |
| `pilot2d validate <schema-type> <file>` | Strict JSON schema validator with JSON Pointer errors, 10 MiB cap, and prototype-pollution rejection. |

### Exit Codes

- `0`: Pass
- `1`: Schema validation, preflight syntax, runtime error, or gate failure
- `2`: Usage, missing binary, security violation, or runtime crash

---

## Security & Hygiene by Default

- **Zero runtime npm dependencies** (`"dependencies": {}`) and **zero tracked binaries** in git.
- **Zero shell interpolation**: all subprocess calls use `execFile` / `spawn` argument arrays with `shell: false`.
- **Path containment & symlink escape guards** across inputs, outputs, `override.cfg`, `export_presets.cfg`, ZIP archives, and PNG decompression (`64M` pixels / `256 MiB` inflated cap).
- **Focus-safe macOS default**: `pilot2d verify --driver godot4` fails closed (`LOCAL_GUI_BLOCKED_ON_MACOS`, exit `2`) unless `--backend linux-vm`, `--host`, `--preflight-only`, or explicit `--allow-local-gui` is provided.
- **Markup escaping** on all SVG/HTML reports with strict script-free CSP.

## Requirements

- **Node.js `>= 20.0.0`** (Node `22+` recommended for built-in `WebSocket` CDP in `web smoke` and `perf`).
- Optional external tools: `ffmpeg` & `ffprobe` (audio/video), `uv` (isolated `rembg` matting and `fonttools` subsetting), Godot `4.x` (live verification & export), and Lima (`pilot2d vm` zero-focus-steal Linux backend on macOS).

## Documentation & Links

- [`CHANGELOG.md`](CHANGELOG.md) — release history (`v0.3.0`, `v0.2.0`, `v0.1.0`)
- [`examples/combat-motion-showcase/README.md`](examples/combat-motion-showcase/README.md) — reproducible MIT showcase
- [`docs/2d-industrialization-sop.md`](docs/2d-industrialization-sop.md) — full stylized 2D industrialization SOP
- [`docs/EXTERNAL-VALIDATION-CHECKLIST.md`](docs/EXTERNAL-VALIDATION-CHECKLIST.md) — unguided 5-developer validation protocol
- [`templates/godot4-2d/`](templates/godot4-2d/) & [`templates/specs/`](templates/specs/) — starter project template & ComfyUI specs

## License

MIT — Copyright (c) 2026 tony-sha. See [LICENSE](LICENSE).
