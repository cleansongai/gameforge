---
name: art-direction
description: Defining a coherent, readable visual identity.
---
- Palette: 8-16 colours with roles (background darks, midtones, player accent, danger, reward, UI text). Check contrast: player and hazards must contrast with the background.
- Shape language: e.g. round = friendly, spiky = danger, square = stable. Apply consistently.
- Value structure first: background lowest contrast, gameplay layer mid, interactive/threats highest.
- Style guide sections: mood words, palette (hex + role), shapes, line/outline rules, animation principles, UI style, do/don't list.
- src/art/palette.js exports named colours, e.g. `export const PALETTE = { bg: '#1b1b2f', player: '#f9c80e', danger: '#ff4365', ... }`.
