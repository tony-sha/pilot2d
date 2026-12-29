# Changelog

All notable changes to `pilot2d` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-29

Adds multi-frame sprite sheet ingestion (frames and cutout parts mode), background-immune motion-slide auditing, Godot 4 living performance rigs, opaque screenshot classification, deterministic `--project` aesthetic audit bucket precedence, and CLI `--version` reporting — still with zero runtime dependencies (`"dependencies": {}`).

### Added

- **Multi-Frame Sheet Ingest & Cutout Parts Mode (`pilot2d anim sheet-ingest`)**
  - Supports `.png`, `.jpg`, `.jpeg`, and `.webp` inputs via pure-Node `decodePng` plus `ffmpeg` / macOS `sips` fallback (zero runtime deps).
  - Frames mode slices `--grid <cols>x<rows>` sheets (`--slice-frames`, `--matte flood --clean-pockets`, `--trim-height-lock`, `--anchor bottom-center`), emitting `frames/`, horizontal strip, Godot 4 `.tres` + `-spriteframes.json`, checkerboard preview APNG, calibrated tick-ruler treadmill APNG, and schema-validated `sheet-ingest-report.json`.
  - Cutout parts mode (`--mode parts --part-names <csv>`) trims anatomy parts independently with inferred shoulder/head/tail pivots, emitting `parts/`, `parts-contact-sheet.png`, `parts-manifest.json`, and `sheet-ingest-report.json`.
- **Background-Immune Anti-Slide Motion Audit (`pilot2d anim audit-motion`)**
  - Detects frozen sliding actors (`STATIC_SPRITE_SLIDE`) over scrolling/textured floors using an inner `60% x 65%` core ROI, `±2px` local L1 registration search, exact `1px`-step 1D/2D background shift search with horizon-row splitting, and strict dual background witness verification (`isBgA && isBgB`), emitting `motion-filmstrip.png`, `motion-showcase.apng`, and schema-validated `motion-audit-report.json`.
- **Godot 4 Living Performance Runtime (`templates/godot4-2d/scripts/pilot2d_feel/`)**
  - Added `locomotion_2d.gd` (`Pilot2DLocomotion2D`), `secondary_motion_2d.gd` (`Pilot2DSecondaryMotion2D`), and `quadruped_rig_2d.gd` (`Pilot2DQuadrupedRig`) with velocity-driven gaits, traveling S-wave tail/ear motion, 2.5D parabolic jumps with height-decoupled shadows, freed-node safety, and `NaN`/`INF` velocity guards.
  - Added opt-in `@export var shoulder_max_offset_x: float = -1.0` on `Pilot2DQuadrupedRig` to clamp limb horizontal swing offsets relative to rest `position.x` (`< 0.0` or non-finite disables clamping; `0.0` locks limbs to pure rotational shoulder pivots while preserving vertical lift and rotation).
- **CLI Version Reporting (`pilot2d --version` / `-v`)**
  - Prints the package version dynamically from `package.json` (`0.2.0`; supports `--json`) without affecting `pilot2d export --version <x.y.z>`.

### Fixed

- **Deterministic `--project` Bucket Precedence (`pilot2d aesthetic audit`)**
  - Scans and deduplicates project assets by resolved path in strict priority order: `screenshots` -> `sprites` -> `props` -> `backgrounds`. Higher-specificity directories are never stolen by ancestor `--backgrounds-dir` or default background hints.
  - Overlapping or identical `--sprites-dir` and `--props-dir` directories classify as `sprite` (`backgroundsChecked === 0`) while continuing to run `AESTHETIC_1BIT_ALIASED_CLASH` and `AESTHETIC_STICKER_HALO` checks.
- **Opaque Viewport Screenshot Auto-Classification (`pilot2d aesthetic audit --input`)**
  - Fully opaque PNGs `>= 640x360` (or explicit `--as-screenshots`) classify as `screenshot` for `AESTHETIC_TOP_VOID_RATIO`, while smaller opaque tiles remain `sprite`.

## [0.1.0] - 2026-12-29

Initial public open-source release of `pilot2d` — a zero-runtime-dependency (`"dependencies": {}`) Node.js (`>=20`, ESM) CLI for AI-agent-native 2D stylized game asset pipelines, anti-ugly visual QA, deterministic Godot 4 verification, and cross-platform export.

### Added

- **Pure-Node Imaging & Soft OKLab Matting (`src/imaging/`, `src/asset/prep.mjs`)**
  - Zero-dependency PNG & APNG codecs (`encodeApng`, `composeBeforeAfterApng`), OKLab/OKLCh/CIELAB color science, palette calibration, Euclidean SDF + Scharr normal map generator, and MaxRects paired diffuse+normal atlas packer.
  - Perceptual OKLab + normalized RGB matting (`--matte chroma|flood|ai|none`) with smooth anti-aliased alpha edges, un-premultiplied de-halo decontamination, OKLab spill suppression, and 3px RGB edge dilation.
  - Opt-in `--clean-pockets` flag on `pilot2d asset prep --matte flood`: clears enclosed flat key-color interior pockets (with tight mean distance, RGB Euclidean proximity, and per-channel standard-deviation guards so white garments, lace collars, straw, wood, and shaded armor stay intact) and returns `cleanedPocketCount` and `cleanedPocketPixels` (`0` by default).
- **Combat Motion, Delta Smear & Editable Godot 4 `.tres` Rigs (`pilot2d anim`)**
  - `pilot2d anim` and `pilot2d anim build --rig <anim-rig.json>` with Foot-Pivot Lock, `alignMode: "tight-bbox" | "preserve-cell"`, directional motion-delta smear (`autoSmear`), optional in-between synthesis, binary-alpha pure-white hit-flash sheets (`autoHitFlash`), automatic phase index remapping (`remapIndices`), unified Godot 4 `SpriteFrames .tres` export, and strict anti-stiff gates.
  - Godot 4 combat feel library under `templates/godot4-2d/scripts/pilot2d_feel/` (`Pilot2DActionFSM`, `Pilot2DMotionJuice2D`, `Pilot2DSlashArc2D`).
- **Pixel-Exact Multi-Variant Portraits (`pilot2d asset portrait-lock`)**
  - Automatic eye-line/head-shift alignment, feathered face-ROI compositing, `maxOutsideDelta === 0` verification, and adaptive integer-scale 400% zoom inspection sheets.
- **Automated Quality & Aesthetic Gates**
  - `pilot2d aesthetic audit` with 400% nearest-neighbor zoom inspection sheets, halo/seam/top-void checks, and light/normal-map checks.
  - `pilot2d lint de-ai` player-facing copy guard (built-in ZH/EN rules + safe custom regexes, default-on during `verify`).
  - `pilot2d shader audit`, `pilot2d level lint` (collision + two-pass reachability BFS), `pilot2d audio verify` (pure-Node FFT band SNR + EBU R128), `pilot2d font subset` (OpenType license gate + isolated `uv` `fonttools`), and `pilot2d sim-fuzz`.
- **Zero-Focus-Steal Verification & Replay v2 (`pilot2d verify`, `pilot2d vm`)**
  - Pure-headless `--preflight-only`, zero-mount local ARM64 Lima `vz` Linux VM backend (`--backend linux-vm`, `Xvfb` + Mesa + Godot 4.8 ARM64), SSH remote Windows GPU backend (`--host`), and macOS fail-closed local GUI guard (`LOCAL_GUI_BLOCKED_ON_MACOS`).
  - Replay v2 (`inputTape[]`), actor-ROI 16-frame annotated `action-filmstrip.png`, `contact-sheet.svg`/`.png`, CSP-locked script-free `report.html`, and optional `replay.mp4`.
- **5-Platform Headless Export & WebGL2 Smoke/Perf Gates (`pilot2d export`, `pilot2d web smoke`, `pilot2d perf`)**
  - Headless Godot 4.8 export across `web` (including offline `--single-html` with gzip+base64 `.wasm`/`.pck`, `DecompressionStream`, and AudioWorklet shim), `macos`, `windows`, `ios`, and `android`, plus zip-slip-safe `pilot2d templates status|install`.
  - Headless Chrome CDP WebGL2 smoke test (including `--sandbox-iframe` for `<iframe sandbox="allow-scripts">`) and heap/frame-time performance gate.
- **ComfyUI Art Control Plane (`pilot2d asset gen`, `pilot2d comfy`)**
  - Engine-agnostic `ArtGenSpec v1` / `ArtGenReport v1` supporting `mock`, loopback `comfyui-local`, and SSH-tunneled `comfyui-remote` workflows with candidate contact sheets.
- **Original MIT Combat Motion Showcase (`examples/combat-motion-showcase/`)**
  - Text-only pure-Node showcase reproducing two fighters (Long-Blade Ronin + Polearm Lancer), matte audits, Before vs After rigs, editable `.tres` assets, and optional Lima VM capture with zero tracked binaries in git.
- **Security & Privacy Hygiene**
  - Zero runtime npm dependencies, zero shell interpolation (strict argument-array subprocess execution with `shell: false`), strict path containment and symlink escape checks, ZIP traversal rejection, PNG decompression caps, and markup escaping across HTML/SVG reports.
