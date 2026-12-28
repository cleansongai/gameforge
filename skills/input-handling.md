---
name: input-handling
description: Keyboard, mouse, touch and gamepad input.
---
- Map physical inputs to actions (`move_left`, `jump`, `confirm`, `pause`) in one bindings table; gameplay reads actions, never raw keys.
- Use `event.code` (layout independent). Support WASD + arrows, Space/Enter to confirm, Esc/P to pause.
- preventDefault for game keys so the page doesn't scroll.
- Optional gamepad via navigator.getGamepads() polled each frame; touch: on-screen buttons sized >= 48 px.
- Clear all held state on window blur to avoid stuck keys.
