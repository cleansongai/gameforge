import type { GddSection } from "./types.js";

const SECTIONS: Array<[string, string, string]> = [
  ["vision", "Vision & Pitch", "One-line hook, elevator pitch, target audience, the feeling players should leave with, 2-3 reference games."],
  ["pillars", "Design Pillars", "3-4 pillars every decision is checked against, each with a one-line 'this means / this does not mean'."],
  ["platform", "Genre, Platform & Session", "Genre, platform (default: web browser, keyboard), camera/perspective, expected session length."],
  ["core_loop", "Core Gameplay Loop", "The 30-second loop, the 5-minute loop and the long-term loop. What does the player do, again and again, and why?"],
  ["mechanics", "Mechanics & Rules", "Every player verb and system: movement, actions, win/lose conditions, scoring, with first-pass numbers."],
  ["controls", "Controls & Feel", "Input mapping for each action; how movement and actions should feel (snappy, floaty, weighty...)."],
  ["world_story", "World, Story & Characters", "Setting, premise, tone, main characters, how story is delivered (or why there is none)."],
  ["content", "Levels & Content", "Levels/stages/waves/encounters, how many, how content escalates, pacing."],
  ["progression", "Progression, Difficulty & Economy", "Difficulty curve, unlocks, upgrades, currencies, scoring, replay hooks."],
  ["art", "Art Direction", "Visual style, palette mood, shape language, readability priorities, animation style, references."],
  ["audio", "Audio Direction", "Music mood and style, key sound effects, adaptive audio ideas."],
  ["ui_ux", "UI / UX & Accessibility", "Screens and flow (title, HUD, pause, game over...), onboarding, accessibility options."],
  ["tech", "Technical Scope & Constraints", "Engine/tech (default: HTML5 Canvas + vanilla JS, no build step), performance targets, save data, scope risks and cuts."],
  ["milestones", "Milestones & Definition of Done", "What 'done' means for this game; must-have vs nice-to-have features."],
];

export function emptyGdd(): GddSection[] {
  return SECTIONS.map(([key, title, guidance]) => ({ key, title, guidance, content: "", status: "empty" as const }));
}

export const GDD_KEYS = SECTIONS.map(([k]) => k);

export function gddToMarkdown(gdd: GddSection[], title: string): string {
  return (
    `# ${title} - Game Design Document\n\n` +
    gdd
      .map((s) => `## ${s.title}\n${s.content.trim() || "_(not written yet)_"}\n`)
      .join("\n")
  );
}

export function gddOutline(gdd: GddSection[]): string {
  return gdd
    .map((s) => `- ${s.key} | ${s.title} | status: ${s.status}${s.content ? "" : " | guidance: " + s.guidance}`)
    .join("\n");
}
