# External 5-Developer Validation Checklist (`pilot2d` Pre-Open-Source)

This protocol validates whether an external Godot 4 / indie 2D developer can clone `pilot2d`, run the MIT Combat Motion Showcase unguided, import editable `.tres` combat animations into Godot 4, and voluntarily reuse the pipeline on a second character — **before** flipping the repository public or publishing to npm.

## Stop / Go Thresholds

| Metric | Target (GO) | Stop / Rework Trigger |
| --- | --- | --- |
| Cold setup → editable `.tres` imported in Godot 4 | **`>= 4 / 5` developers in `<= 10 min`** | `< 4 / 5` finish or median `> 10 min` |
| Voluntary reuse on a 2nd character (`--second-character` or own sprites) | **`>= 3 / 5` developers** | `< 3 / 5` see value beyond the first demo |
| Perceived output advantage over raw screenshot wrappers | Editable `.tres` + frame-data + pixel-locked variants + 400% zoom sheets cited unprompted | Feedback treats output as "just a screenshot script" |
| Zero blocker crashes / missing package files | `0` unresolved `ENOENT`, missing template, or host-path leaks | Any clean-machine crash or binary bloat |

## Unguided Session Script (10–15 min per developer)

**Setup**: Fresh shell with Node.js `>= 20` and Godot `4.8` installed. Do NOT offer coaching beyond sharing `README.md`.

1. **T+00:00 — First Impression (1 min)**:
   - Open `README.md` only. Ask: *"What problem does this solve, and what command would you run first?"*
2. **T+01:00 — Run the MIT Showcase (2 min)**:
   - Let the developer run `node examples/combat-motion-showcase/run-showcase.mjs --out /tmp/p2d-eval --second-character`.
   - Record exact wall-clock time and whether they inspect `before-after-slash-compare.png`, `hero-after/hero.tres`, and `hero-after/hero-frame-data.json`.
3. **T+03:00 — Open & Edit in Godot 4 (4 min)**:
   - Let them open `/tmp/p2d-eval/godot-project` (or import `hero.tres` into their own Godot 4 project) and tweak FPS or hitbox timing inside Godot or `hero-frame-data.json`.
   - Record timestamp when the animation plays cleanly with grounded boots.
4. **T+07:00 — Second Character Reuse Check (3 min)**:
   - Observe whether they inspect/run Hero B (`lancer.tres`) or ask how to plug in their own sprite folder.
   - Ask: *"Would you use this on a second character tomorrow? Why or why not?"*
5. **T+10:00 — Capture Friction Log**:
   - Note every hesitation, flag confusion, error message, or unexpected artifact.

## Recording Template

| Dev # | OS / Godot Version | Reached Editable `.tres`? | Time (`min:sec`) | Would Reuse on 2nd Char? | Top Friction / Quote |
| --- | --- | --- | --- | --- | --- |
| 1 | | Yes / No | | Yes / No | |
| 2 | | Yes / No | | Yes / No | |
| 3 | | Yes / No | | Yes / No | |
| 4 | | Yes / No | | Yes / No | |
| 5 | | Yes / No | | Yes / No | |

## Public-Launch Gate Checklist

Complete ALL items before flipping `tony-sha/pilot2d` public or running `npm publish`:

- [ ] External validation meets stop/go bar (`>= 4/5` in `<= 10 min`, `>= 3/5` 2nd-character reuse).
- [ ] `"dependencies": {}` verified with zero runtime dependencies.
- [ ] `npm pack --dry-run` verified clean (includes `bin/`, `src/`, `templates/`, `examples/`, `README.md`, `LICENSE`; excludes `tests/` and zero binaries).
- [ ] Zero tracked `.png`, `.gif`, `.wav`, `.ttf`, or `.zip` binaries in git history.
- [ ] Zero host paths, emails, secrets, private IPs, or internal project names anywhere in tracked files.
- [ ] `env -u PILOT2D_ALLOW_LOCAL_GUI npm test` passes 100% (`0` failures).
- [ ] `README.md` metrics come exclusively from freshly measured runs of the redistributable MIT showcase with separate timings (`spriteGenMs`, `pilot2dBuildMs`, `godotPreflightMs`, `vmVerifyMs`).
- [ ] Independent read-only review returns `P0=0, P1=0, Mergeable=true`.
- [ ] Owner explicitly approves flipping repository visibility to public.
