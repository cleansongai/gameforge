---
name: game-feel
description: Juice - making every action feel responsive and satisfying.
---
- Respond to input on the same frame. Never gate movement behind animations.
- Acceleration and deceleration curves instead of instant velocity changes (but snappy: reach top speed in ~0.1-0.2 s).
- Forgiveness: coyote time, input buffering, generous hitboxes for the player, tight ones for hazards.
- Feedback layers for important events, from cheap to strong: sound, flash/tint, particles, squash & stretch, screen shake (small, 100-250 ms, decaying), hit-stop (30-80 ms freeze), camera kick.
- Ease everything that moves in UI: easeOutCubic for entrances, easeInCubic for exits.
- Make failure readable: the player must see what killed them (freeze a beat, highlight the cause).
- Provide a "reduce motion" flag in config that disables shake and flashes.
