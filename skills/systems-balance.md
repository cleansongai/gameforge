---
name: systems-balance
description: Data-driven tuning, difficulty curves, economy.
---
- data/config.js exports one default object grouped by system (player, enemies, spawn, scoring, economy, difficulty). Comment every value with unit and intent.
- Difficulty as functions of time or level: e.g. `spawnInterval(t) = max(0.35, 1.2 * 0.97^t)`; include a table of sample values in design/balance.md.
- Aim for flow: first 30 s nearly impossible to lose, first failure around 1-3 min for a new player, mastery visible by score/progression.
- Economies need sources and sinks; list both and the expected earn rate per minute.
- Avoid hidden randomness that feels unfair: use seeded RNG or bags (shuffle bags) for spawns.
