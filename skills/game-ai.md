---
name: game-ai
description: Readable, fair enemy behaviour.
---
- Finite state machines (idle, patrol, alert, attack, recover) with explicit transitions; log/debug-draw the current state behind a config flag.
- Telegraph attacks (wind-up 300-600 ms with a visual cue) and leave recovery windows the player can punish.
- Steering behaviours (seek, flee, arrive, separation) for movement; keep speeds below the player's unless designed otherwise.
- Difficulty knobs: reaction time, aim error, aggression, count - all from config.
- Avoid perfect information unless it's the design; use line of sight and memory with decay.
