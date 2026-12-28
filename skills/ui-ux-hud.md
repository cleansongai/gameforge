---
name: ui-ux-hud
description: Menus, HUD and accessibility for games.
---
- Screens: Title -> (Settings) -> Play -> Pause overlay -> Game Over/Victory -> Retry/Title. Every screen escapable (Esc/Back) and keyboard navigable (arrows + Enter), with a visible focus state.
- HUD shows only what the player needs this second; place it in corners, away from the action. Use the palette's UI colours and min font size 16 px at 1x.
- Onboarding: teach controls in context (first 10 s), not a manual. Show control hints on the title screen.
- Accessibility: don't rely on colour alone (add shape/icon), offer reduce-motion and volume settings, pause on window blur.
- Render UI in screen space after the world; scale with devicePixelRatio for crisp text.
