# `pilot2d` Milestone Checklist

Use this concise pre-release checklist for every stylized 2D game milestone.

## 1. De-AI Prose & UI Guard
- [ ] Keep project-specific forbidden jargon in `pilot2d/de-ai-rules.json` (`extendsBuiltin: true`).
- [ ] Run `pilot2d lint de-ai --project . --json` and confirm `ok: true` (`0` findings).
- [ ] Keep all player-facing UI copy concise (no chained `·`/`•` metadata walls or long design-note parentheticals).

## 2. Zero-Focus-Steal Verification
- [ ] Run static & de-AI preflight: `pilot2d verify --project . --script pilot2d/demo-replay.json --gate pilot2d/demo-gate.json --preflight-only --json`.
- [ ] Run local Linux VM verification (`--backend linux-vm --vm-auto-stop`) or remote GPU verification (`--host <sshHost>`).
- [ ] Confirm `0` unexpected local macOS GUI Godot spawns and inspect `contact-sheet.png` + `report.html`.
- [ ] Run `pilot2d vm down` when idle to release VM memory.

## 3. Art Pipeline & Shared GPU Discipline
- [ ] Start from `templates/specs/{portrait-rmbg,scene-style-lock,inpaint-variant}.json` and validate with `pilot2d validate art-gen-spec`.
- [ ] Check remote GPU busy state via `pilot2d comfy status --host <sshHost> --busy-procs <csv>`.
- [ ] Use `inpaint-variant` (`latent-noise-mask` + `regionsNorm`) for localized edits so unmasked pixels remain bit-locked (`maxUnmaskedDelta === 0`).
- [ ] Shut down idle remote ComfyUI instances via `pilot2d comfy down --host <sshHost>`.

## 4. Open-Source Font Subsetting & License Compliance
- [ ] Provision isolated tooling once via `pilot2d font setup --json` (`~/.cache/pilot2d/font-venv`).
- [ ] Use only verified SIL OFL / Apache / MIT licensed fonts (never bundle proprietary OS/system fonts).
- [ ] Run `pilot2d font subset --project . --font <path> [--symbols-font <path>] --out assets/fonts --json`.
- [ ] Commit paired `OFL.txt` (and `OFL-symbols.txt` when used) alongside the subset font and confirm `missingChars: []` (`exit 0`).

## 5. Web-First & Cross-Platform Export
- [ ] Export Web build first for fast playable smoke testing: `pilot2d export --project . --targets web --mode release --json`.
- [ ] Validate `export-report.json` with `pilot2d validate export-report` (`0` host paths).
- [ ] Package desktop/mobile Collector's builds (`macos`, `windows`, `ios`, `android`) only after Web & visual gates pass.
