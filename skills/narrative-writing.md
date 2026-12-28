---
name: narrative-writing
description: World, characters, and player-facing text.
---
- One-paragraph world premise, then each character: want, need, voice (3 sample lines).
- Show story through play: level names, item descriptions, short barks, end screens.
- UI copy is clear before clever: buttons are verbs ("Play", "Retry"), errors say what to do.
- data/text.js exports nested keys (menu.play, hud.score, story.intro[...]); never hard-code strings elsewhere.
- Lines: 1-2 short sentences, readable in 3 seconds.
