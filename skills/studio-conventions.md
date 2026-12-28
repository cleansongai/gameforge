---
name: studio-conventions
description: Shared rules every GameForge specialist follows.
---
## Project layout (web target)
```
index.html            entry point; loads src/main.js as an ES module
ARCHITECTURE.md       module map, owned by the Technical Director
src/main.js           boot: create canvas, load data, start the loop
src/engine/           loop, scenes, input, camera, collision, math helpers
src/game/             gameplay entities, rules, states
src/ai/               enemy / NPC behaviour
src/ui/               menus, HUD, overlays
src/art/              palette.js, procedural sprites, particles, VFX
src/audio/            Web Audio SFX + music
data/config.js        every tunable number (export default {...})
data/levels.js        level data
data/text.js          every player-facing string
design/ art/ qa/      specs, style guide, test plan, bug list (markdown)
```
- Plain ES modules with relative imports that include the `.js` extension. No bundler, no npm, no CDN.
- Each module has a short header comment saying what it owns.
- Keep files focused (under ~400 lines). Split rather than grow a god-file.
- Before importing from a module, read it and use its real export names.
- Wrap localStorage access in try/catch (the studio preview runs the game in a sandbox) and never let a storage failure stop the game.
- Never delete or rewrite another role's file wholesale; make the smallest edit and mention it in your report.

## Reports
`submit_report` fields: summary (what now works), files (paths touched), decisions, issues (honest list of risks, gaps, bugs), handoff (what the next specialist needs to know).
