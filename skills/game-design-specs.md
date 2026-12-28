---
name: game-design-specs
description: How to write mechanic specs engineers can implement without guessing.
---
For each mechanic write a block:
- **Intent** - what the player is trying to do and why it is fun.
- **Input** - exact keys/buttons/gestures, hold vs tap, buffering windows (e.g. jump buffer 100 ms, coyote time 80 ms).
- **Rules** - state machine or numbered rules. Include every number with units (px/s, s, %), and name the config key it lives under.
- **Edge cases** - simultaneous events, pausing mid-action, dying during an action, boundaries.
- **Feedback** - what the player sees and hears on start, success, failure (link to game-feel).
- **Acceptance test** - 2-4 checks QA can perform ("holding right for 1 s moves the player ~240 px").
Core loop doc: describe the 30-second loop, the 5-minute loop and the session loop, and what changes between them.
