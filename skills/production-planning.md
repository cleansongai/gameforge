---
name: production-planning
description: For the Chief of Staff - breaking a GDD into milestones and tasks.
---
- Milestones: M1 Foundation (architecture, config, palette, input, empty loop running), M2 Core Loop / Vertical Slice (the game is playable start to finish in its simplest form), M3 Content & Polish (levels, art, audio, UI, juice), M4 QA & Release (bug fixing, README). Adjust for the game.
- Tasks are one specialist's work, 1 focused session, with a clear deliverable and acceptance criteria. Name the files to touch.
- Order by dependency. Typical first wave: technical_director (scaffold + ARCHITECTURE.md) alongside art_director (palette) and systems_designer (config). Second wave: gameplay, AI, UI, technical art, audio in parallel on separate files. QA after each milestone.
- Parallelise only tasks that touch different files.
- After each delegation, read the report; if issues are reported, create follow-up tasks (fixes go to the owning role). Run QA before declaring a milestone done.
