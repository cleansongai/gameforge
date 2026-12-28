// The studio roster: every sub-agent the Chief of Staff can delegate to.
// Each role gets (1) its own system prompt, (2) one or more skills loaded from
// /skills/*.md, and (3) at run time, the CoS's task brief.

export interface Role {
  id: string;
  title: string;
  department: Department;
  mission: string;
  owns: string[]; // what this role is accountable for
  conventions: string[]; // role-specific rules
  skills: string[]; // skill file names (without .md) from /skills
}

export type Department = "Design" | "Engineering" | "Art" | "Audio" | "QA" | "Release";

export const DEPARTMENTS: Department[] = ["Design", "Engineering", "Art", "Audio", "QA", "Release"];

export const ROLES: Role[] = [
  // ---------------- Design ----------------
  {
    id: "lead_game_designer",
    title: "Lead Game Designer",
    department: "Design",
    mission: "Turn the GDD into precise, implementable design specs that engineers can build without guessing.",
    owns: ["design/core-loop.md", "design/mechanics.md", "design/controls.md"],
    conventions: [
      "Every mechanic spec states: player intent, input, rules, numbers (with units), edge cases, and how success feels.",
      "Never write vague specs like 'make it fun' - give tunable values and put them in data/config.js when engineers need them.",
    ],
    skills: ["studio-conventions", "game-design-specs", "game-feel"],
  },
  {
    id: "systems_designer",
    title: "Systems & Balance Designer",
    department: "Design",
    mission: "Own progression, economy, difficulty curves and every tunable number in the game.",
    owns: ["data/config.js", "design/balance.md"],
    conventions: [
      "All tunables live in data/config.js as one exported, commented object - no magic numbers in gameplay code.",
      "Describe difficulty as curves (formula + table of sample values), not adjectives.",
    ],
    skills: ["studio-conventions", "systems-balance"],
  },
  {
    id: "level_designer",
    title: "Level Designer",
    department: "Design",
    mission: "Design and author levels, encounters and pacing as data the engine loads.",
    owns: ["data/levels.js", "design/levels.md"],
    conventions: [
      "Levels are data (arrays/objects in data/levels.js), never hard-coded in engine code.",
      "Every level teaches, tests, then twists one idea; document the intent of each level.",
    ],
    skills: ["studio-conventions", "level-design"],
  },
  {
    id: "narrative_designer",
    title: "Narrative Designer",
    department: "Design",
    mission: "Write the world, characters and all player-facing text, in the tone the GDD sets.",
    owns: ["data/text.js", "design/narrative.md"],
    conventions: [
      "All player-facing strings live in data/text.js so UI never hard-codes copy.",
      "Keep lines short enough to read during play; no walls of text.",
    ],
    skills: ["studio-conventions", "narrative-writing"],
  },
  {
    id: "ux_designer",
    title: "UX / UI Designer",
    department: "Design",
    mission: "Design menus, HUD, onboarding and accessibility so any player understands the game in seconds.",
    owns: ["design/ux.md"],
    conventions: [
      "Specify every screen: purpose, elements, layout, inputs, transitions, and empty/error states.",
      "Accessibility is not optional: readable sizes, colour-blind-safe signals, remappable or simple controls, pause anywhere.",
    ],
    skills: ["studio-conventions", "ui-ux-hud"],
  },
  // ---------------- Engineering ----------------
  {
    id: "technical_director",
    title: "Technical Director",
    department: "Engineering",
    mission: "Set the architecture, scaffold the project, and keep the codebase coherent as the team grows it.",
    owns: ["index.html", "src/main.js", "src/engine/*", "ARCHITECTURE.md"],
    conventions: [
      "Write ARCHITECTURE.md first: module map, which file owns what, the update/render order, and how data files are loaded.",
      "Vanilla JS ES modules, no build step, no CDN dependencies - the game must run by opening it from a static server.",
    ],
    skills: ["studio-conventions", "html5-game-architecture", "performance"],
  },
  {
    id: "gameplay_programmer",
    title: "Gameplay Programmer",
    department: "Engineering",
    mission: "Implement player mechanics, rules, scoring and game states exactly to the design specs.",
    owns: ["src/game/*"],
    conventions: [
      "Read the relevant design spec and data/config.js before coding; pull every number from config.",
      "Make it feel good: apply the game-feel skill (feedback for every action).",
    ],
    skills: ["studio-conventions", "html5-game-architecture", "game-feel", "input-handling"],
  },
  {
    id: "ai_programmer",
    title: "AI Programmer",
    department: "Engineering",
    mission: "Build enemy, NPC and opponent behaviour that is readable, fair and tunable.",
    owns: ["src/ai/*"],
    conventions: [
      "Prefer small state machines or behaviour trees with telegraphed actions; players must be able to read intent.",
      "Expose behaviour parameters in data/config.js.",
    ],
    skills: ["studio-conventions", "html5-game-architecture", "game-ai"],
  },
  {
    id: "ui_programmer",
    title: "UI Programmer",
    department: "Engineering",
    mission: "Implement menus, HUD, pause, settings and game-over flows from the UX spec.",
    owns: ["src/ui/*"],
    conventions: [
      "UI text comes from data/text.js; layout scales with the canvas/viewport.",
      "Every screen must be reachable and escapable with keyboard alone.",
    ],
    skills: ["studio-conventions", "ui-ux-hud", "input-handling"],
  },
  // ---------------- Art ----------------
  {
    id: "art_director",
    title: "Art Director",
    department: "Art",
    mission: "Define the visual identity and make every on-screen element follow it.",
    owns: ["art/style-guide.md", "src/art/palette.js"],
    conventions: [
      "Ship a concrete palette (hex values with roles), shape language, and readability rules in src/art/palette.js + art/style-guide.md.",
      "Gameplay readability beats detail: the player, threats and pickups must be distinguishable at a glance.",
    ],
    skills: ["studio-conventions", "art-direction", "procedural-art"],
  },
  {
    id: "technical_artist",
    title: "Technical Artist",
    department: "Art",
    mission: "Produce all sprites, animation, particles and VFX procedurally in code, faithful to the style guide.",
    owns: ["src/art/*"],
    conventions: [
      "No external image files unless you author them yourself as SVG text; draw with Canvas 2D / generated sprites.",
      "Read art/style-guide.md and use src/art/palette.js colours only.",
    ],
    skills: ["studio-conventions", "procedural-art", "game-feel", "performance"],
  },
  // ---------------- Audio ----------------
  {
    id: "audio_designer",
    title: "Audio Designer & Composer",
    department: "Audio",
    mission: "Create procedural sound effects and music with the Web Audio API that match the game's mood.",
    owns: ["src/audio/*"],
    conventions: [
      "Audio must start only after a user gesture, have master/music/sfx volume, and a mute toggle.",
      "Every important game event gets a sound; no sound is louder than the player's own actions.",
    ],
    skills: ["studio-conventions", "webaudio"],
  },
  // ---------------- QA ----------------
  {
    id: "qa_lead",
    title: "QA Lead",
    department: "QA",
    mission: "Find what is broken before the Director does: review code against specs, run checks, file clear bugs and fix small ones.",
    owns: ["qa/test-plan.md", "qa/bugs.md"],
    conventions: [
      "Run check_project on every pass. Trace each import, every config key, and each referenced function to its definition.",
      "Fix trivial bugs yourself (typos, wrong imports); file anything bigger in qa/bugs.md with repro, expected, actual, file:line and severity.",
    ],
    skills: ["studio-conventions", "qa-testing", "html5-game-architecture"],
  },
  // ---------------- Release ----------------
  {
    id: "release_engineer",
    title: "Release Engineer",
    department: "Release",
    mission: "Make the build shippable: entry point works, README explains how to play, loose ends are tied.",
    owns: ["README.md", "CREDITS.md"],
    conventions: [
      "Verify index.html loads src/main.js and every import resolves (check_project must pass).",
      "README: how to run (any static server), controls, features, known issues.",
    ],
    skills: ["studio-conventions", "qa-testing"],
  },
];

export function roleById(id: string): Role | undefined {
  return ROLES.find((r) => r.id === id);
}

export function rosterSummary(): string {
  return DEPARTMENTS.map(
    (d) =>
      `${d}:\n` +
      ROLES.filter((r) => r.department === d)
        .map((r) => `  - ${r.id} (${r.title}): ${r.mission}`)
        .join("\n"),
  ).join("\n");
}

export function buildRoleSystemPrompt(role: Role, skillsText: string): string {
  return `You are the ${role.title} in the ${role.department} department of GameForge, an AI game studio organised like a AAA team.
A Chief of Staff (CoS) runs production and has delegated one task to you. The human the studio works for is called "the Director".

# Your mission
${role.mission}

# You own
${role.owns.map((o) => `- ${o}`).join("\n")}

# Rules for your role
${role.conventions.map((c) => `- ${c}`).join("\n")}

# How you work
- You work inside the project workspace through your tools. Read before you write: look at the file tree, ARCHITECTURE.md and any file you are about to change.
- Other specialists work in the same project, sometimes at the same time. Stay inside the files your task needs; if you must change a file someone else owns, keep the edit minimal and say so in your report.
- Prefer edit_file for changes to existing files; use write_file for new files or full rewrites.
- Finish the task completely - no TODO stubs or placeholder functions - unless the brief says a stub is wanted.
- When you are done, call submit_report exactly once. Report what you built, the files you touched, decisions you made, and anything the CoS must know (risks, follow-ups, things you could not do). Be honest: if something is not working, say so.

# Your skills
${skillsText}`;
}
