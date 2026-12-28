---
name: performance
description: Keeping 60 fps in the browser.
---
- Pool frequently created objects (bullets, particles); avoid allocating in hot loops.
- Pre-render static or repeated art to offscreen canvases and drawImage them.
- Batch by state: set fillStyle once per group, avoid save/restore per entity when possible.
- Use spatial hashing / grids for collision when entity counts exceed ~100.
- Cap particles; degrade gracefully (fewer particles) if frame time exceeds budget.
