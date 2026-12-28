---
name: procedural-art
description: Drawing sprites, animation and VFX in code.
---
- Generate sprites once at boot onto offscreen canvases (or from small pixel arrays with a palette legend) and cache them.
- Animation: frames as arrays of sprites, or parametric drawing (bob = sin(t*k), squash = 1 + 0.2*impact).
- Particles: pooled; each has pos, vel, life, size, colour; fade alpha and shrink over life; additive blending (`globalCompositeOperation = 'lighter'`) for glows.
- Backgrounds: layered parallax with procedural shapes (stars, hills, grids) drawn from seeded random.
- Outline or drop shadow keeps characters readable on any background.
