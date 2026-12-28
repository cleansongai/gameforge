---
name: html5-game-architecture
description: Robust structure for browser games without a build step.
---
- index.html: a full-viewport `<canvas id="game">`, `<script type="module" src="src/main.js">`, CSS that removes margins and sets `image-rendering: pixelated` for pixel art.
- Fixed-timestep loop: accumulate `dt` from requestAnimationFrame, step simulation at 1/60 s (cap at 5 steps per frame to avoid the spiral of death), render with interpolation alpha. Clamp dt after tab switches.
- Scene manager: scenes implement enter(data), exit(), update(dt), render(ctx, alpha); manager handles transitions.
- Entities: plain objects or small classes with update/render; store in arrays; remove with swap-pop or filtered rebuilds once per frame, never mid-iteration.
- Input module records key state per frame: isDown, wasPressed, wasReleased; cleared at end of step.
- Resize: fit a fixed logical resolution (e.g. 480x270 or 1280x720) into the window, letterboxed; handle devicePixelRatio.
- Pause the loop on `visibilitychange`.
- Guard against errors: wrap boot in try/catch and draw an error message on the canvas so failures are visible.
