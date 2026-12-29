# 2D Stylized Game Industrialization SOP

This standard operating procedure defines the repeatable, genre-agnostic engineering workflow for shipping stylized 2D Godot 4 games with `pilot2d`.

## Overview: Four Industrialized Pillars

1. **Automated De-AI Prose & UI Guard** (`pilot2d lint de-ai`)
2. **Zero-Focus-Steal Verification** (`pilot2d verify --backend linux-vm` / `--host` / `--preflight-only`)
3. **Style-Locked ComfyUI Asset Pipeline** (`pilot2d asset gen` + `templates/specs/`)
4. **OFL Font Subsetting & License Gate** (`pilot2d font setup` / `pilot2d font subset`)

Followed by a **Web-First, Desktop Collector's Second** release flow (`pilot2d export`).

---

## Pillar 1: De-AI Prose & UI Guard

Player-facing text must never leak internal design-doc jargon, LLM reasoning vocabulary, or cluttered UI metadata chains.

### Built-in & Project-Local Rules
- `pilot2d` ships built-in, genre-agnostic ZH/EN jargon detectors plus two structural UI anti-pattern rules:
  - `chained-middle-dots`: flags single UI strings containing `>= 3` chained middle-dots (`·` / `•`) separated by text (default `maxChainedDots: 2`).
  - `meta-parenthetical`: flags long parenthetical notes (`（...）` or `(...)`) exceeding design-note length thresholds or containing explanatory meta markers.
- Project-specific lore, character names, or genre-specific banned terms live **strictly** in `<project>/pilot2d/de-ai-rules.json` (scaffolded automatically by `pilot2d init`).
- Smart file-type scanners inspect:
  - `data/**/*.json` (all string values with exact 1-based line numbers)
  - `scripts/**/*.gd` (quoted string literals only; `#` comment lines and trailing `#` comments are skipped)
  - `scenes/**/*.tscn` (quoted property strings; `;` comments and `res://`/`uid://` paths are skipped)
  - `project.godot` (quoted config values; `;` comments and `res://` paths are skipped)

### Commands
```sh
# Validate project rulepack
pilot2d validate de-ai-rules pilot2d/de-ai-rules.json --json

# Run standalone lint (exit 0 clean, exit 1 findings, exit 2 bad args/regex/symlink)
pilot2d lint de-ai --project . --json
```

`pilot2d verify` (including `--preflight-only`, `--host`, and `--backend linux-vm`) runs `lint de-ai` **by default** and fails fast with exit `1` if violations are found. Pass `--no-de-ai` only for temporary debugging.

---

## Pillar 2: Zero-Focus-Steal Verification (Lima VM & Remote GPU)

Automated verification on macOS must never steal window or keyboard focus from the developer.

### Policy
- Local macOS GUI Godot spawns are **blocked by default** (`LOCAL_GUI_BLOCKED_ON_MACOS`, exit `2`).
- Use one of three safe execution paths:
  1. **Local pure-headless preflight** (`--preflight-only`): runs `--headless --audio-driver Dummy` GDScript syntax checks plus `lint de-ai`, with zero GUI windows and zero `override.cfg` writes.
  2. **Local Linux ARM64 VM** (`--backend linux-vm`): runs Godot inside a zero-host-mount Apple `vz` Lima VM (`pilot2d-verify`, `mounts: []`, `Xvfb` + Mesa software rendering + CJK font support). Real FPS and startup timings are recorded verbatim; software-renderer timing misses emit `advisories[]` unless `--strict-fps` is set, while visual, palette, ROI contrast, diff, draw-call, and runtime-error checks remain strictly blocking.
  3. **Remote GPU host** (`--host <sshHost>`): delta-syncs via POSIX ustar over SSH preserving `.godot/`, checks remote GPU busy processes (`--busy-procs`), executes Godot off-screen, restores `override.cfg` in `finally`, and pulls validated artifacts.

### VM Lifecycle Discipline
```sh
# One-time provisioning (pure CLI, zero host mounts)
pilot2d vm setup --name pilot2d-verify --json

# Verify and auto-stop VM afterward to reclaim RAM
pilot2d verify --project . --script pilot2d/demo-replay.json --gate pilot2d/demo-gate.json \
  --art-bible pilot2d/demo-art-bible.json --driver godot4 --backend linux-vm --vm-auto-stop --json

# Check or explicitly stop VM when idle
pilot2d vm status --name pilot2d-verify --json
pilot2d vm down --name pilot2d-verify --json
```

---

## Pillar 3: Style-Lock Generation vs. Bespoke Hero Art

### Ready-to-Use Templates (`templates/specs/`)
| Template | Mode | Recommended Use |
| --- | --- | --- |
| `templates/specs/portrait-rmbg.json` | `portrait-cutout` | Stylized character portraits with IP-Adapter style lock and RMBG cutout into `asset prep --matte none`. |
| `templates/specs/scene-style-lock.json` | `style-txt2img` | Consistent environment backdrops locked to a master style keyframe. |
| `templates/specs/inpaint-variant.json` | `inpaint-variant` | Localized prop/state variants using `latent-noise-mask`, `regionsNorm`, `featherPx`, and bit-exact unmasked pixel locking (`maxUnmaskedDelta === 0`). |

Validate every spec before running generation:
```sh
pilot2d validate art-gen-spec templates/specs/scene-style-lock.json --json
```

### ComfyUI Style-Lock vs. Bespoke Art
- **Use ComfyUI style-lock** for backgrounds, repeating props, state variants (`inpaint-variant`), and portrait sets anchored to an approved keyframe (`styleRef`).
- **Commission or hand-paint bespoke hero art** for title-screen focal illustrations, complex multi-character storytelling scenes, typography logos, and exact silhouette UI icons.

### Shared GPU Discipline
1. Always inspect GPU contention before booting or queuing work:
   ```sh
   pilot2d comfy status --host <sshHost> --busy-procs <csv> --json
   ```
2. Start ComfyUI only when the GPU is idle (`pilot2d comfy up --host <sshHost>`).
3. Always use `--candidates 1..4` and review the generated `contact-sheet.png` before committing final textures.
4. Shut down idle remote workers immediately after a batch finishes:
   ```sh
   pilot2d comfy down --host <sshHost> --json
   ```

---

## Pillar 4: OFL Font Subsetting & License Compliance

Full CJK font files commonly weigh 15–25 MiB each, bloating Web exports and initial load times. Subsetting reduces them to the exact Unicode glyphs used by the project while preserving open-source license compliance.

### Security & License Gate
- `pilot2d` inspects OpenType `SFNT` (`TTF`/`OTF`/`TTC`) `name` and `cmap` tables in pure Node **before** invoking `pyftsubset`.
- Proprietary system/commercial fonts (e.g. Apple `PingFang`/`SF Pro`/`Hiragino`, Microsoft `YaHei`/`SimSun`/`SimHei`, `Monotype`, `Founder`, `Hanyi`, unverified `Adobe`/`Apple` binaries) are **hard-blocked** with exit `2` (`PROPRIETARY_FONT_BLOCKED`).
- Only verified open-source licenses (`SIL Open Font License` / `OFL`, `Apache License`, `MIT License`) pass the gate, and paired `OFL.txt` (plus `OFL-symbols.txt` when `--symbols-font` is supplied) are copied into `--out`.
- `fonttools` runs strictly inside an isolated `uv` virtualenv (`~/.cache/pilot2d/font-venv`) using public PyPI — zero runtime npm dependencies and zero global Python mutation.

### Commands
```sh
# One-time isolated setup (never touches global Python)
pilot2d font setup --json

# Dry-run coverage preview (offline)
pilot2d font subset --project . --font /path/to/NotoSansSC-Regular.ttf \
  --license-file /path/to/OFL.txt --out assets/fonts --dry-run --json

# Subset primary font (+ optional fallback symbols font) and verify exact cmap coverage
pilot2d font subset --project . --font /path/to/NotoSansSC-Regular.ttf \
  --symbols-font /path/to/NotoSansSymbols2-Regular.ttf \
  --license-file /path/to/OFL.txt --symbols-license-file /path/to/symbols/OFL.txt \
  --out assets/fonts --include-ascii --extra-chars "0123456789%·—" --json

# Validate emitted report (zero host paths allowed)
pilot2d validate font-subset-report assets/fonts/font-subset-report.json --json
```

Exit codes: `0` when `missingChars` is empty, `1` when any required codepoint is missing from the subset output, `2` on license block, missing `OFL.txt`, or symlink escape.

---

## Web-First, Desktop Collector's Release Workflow

1. **Web First** (lowest friction playtesting & distribution):
   - Keep total export size lean via OFL font subsetting and clean `--exclude-filter` rules (`pilot2d/*,tests/*,docs/*`).
   - Run `pilot2d lint de-ai --project . --json`, `pilot2d verify --backend linux-vm --vm-auto-stop --json`, and `pilot2d export --project . --targets web --mode release --web-theme noir --slug <ascii-slug> --web-max-gzip-mb 30 [--single-html] --json` (newly generated `*.uid` files are cleaned up automatically in `finally`, while pre-existing `*.uid` files remain untouched). Pass `--single-html` to also emit a self-contained offline double-clickable `dist/web/<ascii-slug>-single.html` bundle.
   - Inspect `webAudit` (`gzipEstimateBytes`, `pckFileCount`, `topPckAssets`) plus optional `singleHtmlFile` / `singleHtmlBytes`, and validate `export-report.json` with `pilot2d validate export-report`.
   - Run the zero-focus-steal headless Chrome WebGL2 smoke gate: `pilot2d web smoke --dir dist/web --out dist/web-smoke --json` (or `pilot2d web smoke --file dist/web/<ascii-slug>-single.html --out dist/web-smoke-file --json` for direct `file://` verification), inspect `smoke-screenshot.png`, and validate `web-smoke-report.json` with `pilot2d validate web-smoke-report`.
   - For optional anonymous launch metrics, attach `addons/pilot2d_runtime/pilot2d_funnel.gd` (`Pilot2DFunnel`, `endpoint_url = ""` by default for zero network calls, auto-skipped during `Pilot2DRunner.is_verify_mode()`, HTTPS-only `navigator.sendBeacon` when opted in).
2. **Desktop & Mobile Collector's Builds** (after Web gameplay & visual sign-off):
   - Export `macos`, `windows`, `ios`, and `android` headless from the same tagged commit using `pilot2d export --targets macos,windows,ios,android --mode release`.
   - Pass Android release signing passwords strictly via environment variables (`PILOT2D_ANDROID_KEYSTORE_PASS`, `PILOT2D_ANDROID_KEY_PASS`) — never in CLI arguments.
