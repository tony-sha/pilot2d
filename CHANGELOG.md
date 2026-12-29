# Changelog

All notable changes to `pilot2d` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
