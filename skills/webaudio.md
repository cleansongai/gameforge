---
name: webaudio
description: Procedural sound effects and music with the Web Audio API.
---
- One AudioContext, created/resumed on the first user gesture. Master gain -> (music gain, sfx gain).
- SFX recipes: oscillator (square/triangle/saw) + gain envelope (attack 5 ms, decay 50-300 ms) + optional frequency sweep; noise buffer + bandpass for hits/explosions; slight random pitch (+-5%) to avoid repetition.
- Music: a simple step sequencer scheduled ahead with `audioCtx.currentTime` (lookahead ~100 ms), patterns as arrays of notes; loop; adapt intensity by enabling layers.
- Expose play(name), setVolume(channel, v), mute toggle; persist volumes in localStorage.
- Never throw if audio is unavailable; fail silently.
