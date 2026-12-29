# MIT Combat Motion Showcase (`examples/combat-motion-showcase/`)

A 100% original, text-only, zero-dependency, MIT-licensed showcase proving `pilot2d`'s end-to-end 2D combat asset & Godot 4 verification workflow without any external images or binary blobs in git.

## What It Generates & Verifies

1. **Pure-Node Sprites (`generate-demo-sprites.mjs`)**:
   - **Hero A — Long-Blade Ronin (`hero`)**: `idle` (4f), `run` (6f), `slash` (4 asymmetric keys where the glowing katana swings `+105px` forward while boots remain planted at `x=128`), `parry` (2f), plus a `#8FA69A` sage-green white-scarf cutout sprite.
   - **Hero B — Polearm Lancer (`lancer`, with `--second-character`)**: `idle` (4f), `run` (6f), `thrust` (4 asymmetric lunge keys extending `+115px`), `guard` (2f).
2. **Real `pilot2d` Processing & Gates**:
   - `asset prep --matte flood --key-color '#8FA69A' --feather 18` → `aesthetic audit` (preserves white scarf interior while keeping halo clean).
   - **Before** (`hero-rig-before.json`, `tight-bbox`, no smear) vs **After** (`hero-rig.json`, `preserve-cell` + `autoSmear` + `emitInbetween` + `remapIndices` + `autoHitFlash`).
   - Emits editable Godot 4 `hero.tres` (`SpriteFrames`) + `hero-frame-data.json`, validates via `pilot2d validate anim-rig-report` and `pilot2d aesthetic audit`, and renders `before-after-slash-compare.png` (plus `lancer-before-after-compare.png` for 2nd-character reuse).
3. **Standalone Godot 4.8 Project + Zero-GUI Preflight**:
   - Scaffolds `<out>/godot-project` via `pilot2d init`, wires `Pilot2DActionFSM`, `Pilot2DMotionJuice2D`, `Pilot2DSlashArc2D`, keyboard controls (`A`/`D` move, `J` slash, `K` parry), and `Pilot2DRunner` replay hooks, then runs `pilot2d verify --preflight-only`.
4. **Optional Live Linux VM Filmstrip Capture (`--vm`)**:
   - Captures a real 16-frame annotated `action-filmstrip.png` (`WINDUP` / `ACTIVE` / `RECOVERY` pills, scaled hitbox overlays, centroid deltas) inside the zero-mount `pilot2d-verify` Lima VM (`0` local macOS GUI windows).

## Quickstart

```sh
# Fast offline run (both characters + Godot 4 headless preflight)
node examples/combat-motion-showcase/run-showcase.mjs \
  --out /tmp/pilot2d-showcase \
  --second-character

# Full run including live 16-frame Linux VM capture
pilot2d vm up
node examples/combat-motion-showcase/run-showcase.mjs \
  --out /tmp/pilot2d-showcase-vm \
  --second-character \
  --vm
pilot2d vm down
```

All outputs (`before-after-slash-compare.png`, `lancer-before-after-compare.png`, `hero-after/hero.tres`, `hero-after/hero-frame-data.json`, `showcase-metrics.json`, and `vm-verify/action-filmstrip.png` when `--vm` is passed) are written into `--out` so the repository stays 100% binary-free.
