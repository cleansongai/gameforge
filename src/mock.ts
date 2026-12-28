// DEMO MODE (GAMEFORGE_MOCK=1): a scripted stand-in for the Claude API so the
// whole studio - GDD, approvals, parallel delegation, checkpoints - can be
// tried and tested with no API key and no cost. It builds a small real game.
import type { CallOptions, ModelMessage, ModelProvider } from "./llm.js";
import { GDD_KEYS } from "./gdd.js";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

let idCounter = 0;
const nextId = () => `toolu_demo_${Date.now().toString(36)}_${idCounter++}`;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), { once: true });
  });
}

function message(blocks: Block[], stop: "end_turn" | "tool_use"): ModelMessage {
  return {
    id: `msg_demo_${idCounter++}`,
    type: "message",
    role: "assistant",
    model: "demo",
    content: blocks,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as ModelMessage;
}

const DELAY = Number(process.env.GAMEFORGE_DEMO_DELAY_MS ?? 700);

export class DemoProvider implements ModelProvider {
  async call(o: CallOptions): Promise<ModelMessage> {
    await sleep(DELAY, o.signal);
    const blocks = o.actor.kind === "cos" ? cosTurn(o) : agentTurn(o, o.actor.roleId, o.actor.taskId);
    for (const b of blocks) if (b.type === "text" && o.onText) {
      for (const chunk of b.text.match(/.{1,24}/gs) ?? []) {
        o.onText(chunk);
        await sleep(15, o.signal);
      }
    }
    return message(blocks, blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
  }
}

// ---------------------------------------------------------------- history helpers
interface Call { name: string; input: Record<string, unknown>; result?: string }

function calls(o: CallOptions): Call[] {
  const out: Call[] = [];
  const byId = new Map<string, Call>();
  for (const m of o.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as unknown as Array<Record<string, unknown>>) {
      if (b.type === "tool_use") {
        const c = { name: String(b.name), input: b.input as Record<string, unknown> };
        byId.set(String(b.id), c);
        out.push(c);
      } else if (b.type === "tool_result") {
        const c = byId.get(String(b.tool_use_id));
        if (c) c.result = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
      }
    }
  }
  return out;
}

function lastUserText(o: CallOptions): string {
  const m = o.messages[o.messages.length - 1];
  if (typeof m.content === "string") return m.content;
  return (m.content as unknown as Array<Record<string, unknown>>)
    .map((b) => (b.type === "text" ? String(b.text) : b.type === "tool_result" ? String(typeof b.content === "string" ? b.content : "") : ""))
    .join("\n");
}

const tool = (name: string, input: Record<string, unknown>): Block => ({ type: "tool_use", id: nextId(), name, input });
const text = (t: string): Block => ({ type: "text", text: t });

// ---------------------------------------------------------------- the Chief of Staff
const PLAN = {
  milestones: [
    { id: "M1", name: "Foundation", goal: "Engine loop, input, palette and config in place; a canvas boots." },
    { id: "M2", name: "Playable Core", goal: "Dodge, collect, score, lose, retry - with sound - start to finish." },
  ],
  tasks: [
    { id: "T1", title: "Scaffold engine: index.html, loop, input, ARCHITECTURE.md", milestone: "M1", role: "technical_director", brief: "Fixed-timestep loop, action-based input, letterboxed canvas at 480x270, boot screen. Files: index.html, src/main.js, src/engine/*, ARCHITECTURE.md.", deps: [] },
    { id: "T2", title: "Neon palette + style guide", milestone: "M1", role: "art_director", brief: "Palette with roles and a glow helper in src/art/palette.js; art/style-guide.md.", deps: [] },
    { id: "T3", title: "Tunables in data/config.js", milestone: "M1", role: "systems_designer", brief: "Player, hazard spawn curve, orb scoring; design/balance.md with the curve table.", deps: [] },
    { id: "T4", title: "Core gameplay: dodge, collect, score, game over", milestone: "M2", role: "gameplay_programmer", brief: "src/game/game.js + wire into src/main.js. All numbers from config, colours from palette. Title -> play -> game over -> retry.", deps: ["T1", "T2", "T3"] },
    { id: "T5", title: "Procedural SFX", milestone: "M2", role: "audio_designer", brief: "src/audio/sfx.js with unlock(), play(name) for pickup, hit, start; mute toggle.", deps: ["T1"] },
    { id: "T6", title: "QA pass + wire audio", milestone: "M2", role: "qa_lead", brief: "Run check_project, trace the full flow, hook sfx into gameplay events, write qa/test-plan.md.", deps: ["T4", "T5"] },
    { id: "T7", title: "README and release check", milestone: "M2", role: "release_engineer", brief: "README.md with how to run, controls, features, known issues.", deps: ["T6"] },
  ],
};

function cosTurn(o: CallOptions): Block[] {
  const all = calls(o);
  const last = lastUserText(o);
  const directorSpoke = o.messages.some((m) => typeof m.content === "string" ? m.content.includes("[Director]") : JSON.stringify(m.content).includes("[Director]"));
  const approved = (gate: string, id?: string) =>
    all.some((c) => c.name === "request_approval" && c.input.gate === gate && (!id || c.input.milestone_id === id) && c.result?.startsWith("APPROVED"));
  const lastGate = [...all].reverse().find((c) => c.name === "request_approval");
  const changes = lastGate?.result?.startsWith("CHANGES REQUESTED") && last.includes("CHANGES REQUESTED");

  // Resume / interrupted handling is implicit: we always re-derive the next step from results.
  if (!all.some((c) => c.name === "update_gdd_section")) {
    if (!directorSpoke && !last.includes("uploaded_gdd"))
      return [text("Welcome to GameForge! I'm your Chief of Staff. Here's how we'll work: first we pin down a Game Design Document together, then I plan production and run a full studio team - design, engineering, art, audio, QA - with you signing off at each gate.\n\n**Let's start with the vision.** In a sentence or two: what game do you want to make? (Demo mode: any answer works - I'll draft a neon arcade dodger.)")];
    const sections: Record<string, string> = {
      vision: "**Neon Drift** - a one-more-try arcade dodger. Pilot a spark through a storm of falling neon shards, grabbing energy orbs. Audience: anyone with 3 minutes. Feeling: tense, flowing, 'I can beat that'. References: Super Hexagon, Downwell's readability.",
      pillars: "1. **Instantly readable** - you always see what hit you.\n2. **One more try** - retry in under a second.\n3. **Flow** - difficulty ramps smoothly, never spikes.",
      platform: "Arcade dodger, web browser, keyboard (WASD/arrows). Top-down 2D, fixed screen 480x270. Sessions of 1-5 minutes.",
      core_loop: "30 s: weave between shards, grab orbs. 5 min: chase a higher score as the storm speeds up. Long term: beat your best (saved locally).",
      mechanics: "- Move in 8 directions at 260 px/s.\n- Shards fall at 120-260 px/s; spawn interval starts 0.9 s and decays x0.97 per second to 0.25 s.\n- Orbs every 2.2 s, +10 score each; +1 score per second survived.\n- One hit = game over.",
      controls: "WASD / arrows move; Enter/Space start & retry; P/Esc pause; M mute. Snappy: full speed instantly, tiny trail for feel.",
      world_story: "No story; tone is synthwave night drive. Title text and game-over quips carry the mood.",
      content: "Single endless arena; content escalates through spawn rate and shard speed.",
      progression: "Score = survival seconds + orbs. Best score saved in localStorage. Curve table in design/balance.md.",
      art: "Dark navy background, hot pink shards, cyan player, gold orbs; additive glow; minimal shapes (diamonds = danger, circles = good).",
      audio: "Procedural synth blips: bright pickup, crunchy hit, rising start chime. Mute toggle.",
      ui_ux: "Title -> Play -> Pause overlay -> Game Over (score, best, retry). HUD: score top-left, best top-right. Keyboard only.",
      tech: "HTML5 Canvas + vanilla JS ES modules, no build step. 60 fps fixed step. Scope risk: none - tiny game by design.",
      milestones: "Done = playable loop with title, scoring, game over, retry, sound, README. Nice-to-have: particles, screen shake.",
    };
    return [
      text("Love it. I've drafted the whole GDD from that - check the GDD tab. I kept scope tight so we can make it really polished."),
      tool("set_project_title", { title: "Neon Drift" }),
      ...GDD_KEYS.map((key) => tool("update_gdd_section", { key, content: sections[key] })),
      tool("request_approval", { gate: "gdd", title: "GDD ready for sign-off", summary: "- Neon arcade dodger, keyboard, browser\n- One-hit, endless, ramping difficulty\n- Procedural art + audio, no external assets" }),
    ];
  }
  if (changes && lastGate) {
    const fb = (lastGate.result ?? "").replace(/^CHANGES REQUESTED by the Director:\s*/, "").split(". Address this")[0];
    const fix =
      lastGate.input.gate === "gdd"
        ? [tool("update_gdd_section", { key: "milestones", content: `Done = playable loop with title, scoring, game over, retry, sound, README.\n\nDirector's note folded in: ${fb}` })]
        : [];
    return [text(`Got it - "${fb}". I've folded that in.`), ...fix, tool("request_approval", { ...lastGate.input, title: `${lastGate.input.title} (revised)` })];
  }
  if (!approved("gdd")) return [text("The GDD is waiting on your sign-off - approve it or tell me what to change.")];
  if (!all.some((c) => c.name === "create_plan" && c.result?.startsWith("Plan saved")))
    return [
      text("GDD locked. Here's the production plan: two milestones, seven tasks across Engineering, Art, Design, Audio, QA and Release."),
      tool("create_plan", PLAN),
      tool("request_approval", { gate: "plan", title: "Production plan", summary: "- M1 Foundation: engine, palette, config (3 tasks in parallel)\n- M2 Playable Core: gameplay, audio, QA, release (4 tasks)" }),
    ];
  if (!approved("plan")) return [text("Waiting on the plan approval.")];

  // Production: derive task outcomes from delegate results.
  const outcome = new Map<string, string>();
  for (const c of all) if (c.name === "delegate_task" && c.result) outcome.set(String(c.input.task_id), /Outcome: (\w+)/.exec(c.result)?.[1] ?? (c.result.includes("depends on") ? "blocked" : "error"));
  const done = (id: string) => outcome.get(id) === "completed";
  const ready = PLAN.tasks.filter((t) => !done(t.id) && t.deps.every(done));
  const m1 = ["T1", "T2", "T3"];
  if (m1.every(done) && !approved("milestone", "M1")) {
    if (lastGate?.input.milestone_id === "M1" && !lastGate.result) return [text("Waiting on M1 sign-off.")];
    return [
      text("**M1 Foundation is done.** The engine boots, palette and config are in. Check the Play tab - you'll see the boot screen."),
      tool("check_project", {}),
      tool("request_approval", { gate: "milestone", milestone_id: "M1", title: "Milestone M1: Foundation", summary: "- Fixed-step loop + input\n- Neon palette & style guide\n- All tunables in data/config.js" }),
    ];
  }
  if (PLAN.tasks.every((t) => done(t.id))) {
    if (!approved("milestone", "M2"))
      return [
        text("**M2 Playable Core is complete** - Neon Drift is playable start to finish with sound. QA wired the audio and the release check passed."),
        tool("check_project", {}),
        tool("request_approval", { gate: "milestone", milestone_id: "M2", title: "Milestone M2: Playable Core", summary: "- Dodge, collect, score, game over, retry\n- Procedural SFX\n- QA pass + README" }),
      ];
    if (!all.some((c) => c.name === "finish_project" && c.result))
      return [tool("finish_project", { summary: "Neon Drift: a complete neon arcade dodger with procedural art and audio." })];
    return [text("🎉 **Neon Drift is finished.** Open the **Play** tab: Enter to start, WASD/arrows to dodge, grab the gold orbs, M to mute. Everything is in the Files tab, and the README explains how to run it anywhere. Want another round of polish (particles, screen shake), or a new game?")];
  }
  const wave = ready.filter((t) => m1.includes(t.id) || approved("milestone", "M1"));
  if (!wave.length) return [text("Waiting on the team.")];
  const extra = last.includes("[Director]") ? "Noted your message - I'll fold it into the next briefs. " : "";
  return [
    text(`${extra}Starting ${wave.map((t) => t.id).join(", ")}${wave.length > 1 ? " in parallel" : ""}.`),
    ...wave.map((t) => tool("delegate_task", { task_id: t.id, instructions: `Follow the brief exactly. ${t.brief}` })),
  ];
}

// ---------------------------------------------------------------- the specialists
function agentTurn(o: CallOptions, roleId: string, taskId: string): Block[] {
  const turn = o.messages.filter((m) => m.role === "assistant").length;
  const files = DEMO_FILES[taskId] ?? {};
  if (turn === 0) return [text("Reviewing the project before I start."), tool("list_files", {})];
  if (turn === 1) {
    const writes = Object.entries(files).map(([path, content]) => tool("write_file", { path, content }));
    if (taskId === "T6") writes.push(tool("edit_file", { path: "src/main.js", old_text: "const sfx = { unlock() {}, play() {} }; // audio is wired in by QA", new_text: 'import { sfx } from "./audio/sfx.js";' }));
    return [text(`Building ${taskId}.`), ...writes];
  }
  if (turn === 2 && roleId !== "art_director" && roleId !== "systems_designer") return [tool("check_project", {})];
  return [
    tool("submit_report", {
      summary: DEMO_SUMMARIES[taskId] ?? `Finished ${taskId}.`,
      files: Object.keys(files).concat(taskId === "T6" ? ["src/main.js"] : []),
      decisions: "Followed the brief and the studio conventions.",
      issues: "none",
      handoff: taskId === "T5" ? "sfx.js is ready but not yet wired into gameplay - QA should hook it up." : "Ready for the next task.",
    }),
  ];
}

const DEMO_SUMMARIES: Record<string, string> = {
  T1: "Engine scaffolded: letterboxed canvas, fixed-timestep loop, action-based input, boot screen. ARCHITECTURE.md documents the module map.",
  T2: "Neon palette with roles and a glow helper; style guide written.",
  T3: "All tunables in data/config.js; difficulty curve documented in design/balance.md.",
  T4: "Core loop playable: title, dodge, orbs, score, best score, pause, game over and retry.",
  T5: "Procedural SFX (start, pickup, hit) with unlock-on-gesture and mute toggle.",
  T6: "QA pass: check_project clean, flow traced end to end. Found sfx was never wired in - fixed main.js to import the real audio module.",
  T7: "README written; release check passed.",
};

const DEMO_FILES: Record<string, Record<string, string>> = {
  T1: {
    "index.html": `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Neon Drift</title>
<style>
  html, body { margin: 0; height: 100%; background: #070816; overflow: hidden; }
  canvas { display: block; margin: 0 auto; image-rendering: pixelated; }
</style>
</head>
<body>
<canvas id="game"></canvas>
<script type="module" src="src/main.js"></script>
</body>
</html>
`,
    "ARCHITECTURE.md": `# Neon Drift - Architecture
- index.html: canvas + loads src/main.js
- src/main.js: boot, scene switching
- src/engine/loop.js: fixed 60 Hz simulation, render every frame
- src/engine/input.js: action map (move_*, confirm, pause, mute)
- src/game/game.js: gameplay (owned by Gameplay)
- src/art/palette.js: colours (owned by Art)
- src/audio/sfx.js: sound (owned by Audio)
- data/config.js: all tunables (owned by Systems)
`,
    "src/engine/loop.js": `// Fixed-timestep game loop (owned by the Technical Director).
const STEP = 1 / 60;
export function startLoop(update, render) {
  let last = performance.now();
  let acc = 0;
  let paused = false;
  document.addEventListener("visibilitychange", () => { paused = document.hidden; last = performance.now(); });
  function frame(now) {
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    if (!paused) {
      acc += dt;
      let steps = 0;
      while (acc >= STEP && steps < 5) { update(STEP); acc -= STEP; steps++; }
    }
    render(acc / STEP);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

export function createCanvas(width, height) {
  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  function fit() {
    canvas.width = width; canvas.height = height;
    const s = Math.min(innerWidth / width, innerHeight / height);
    canvas.style.width = width * s + "px";
    canvas.style.height = height * s + "px";
    canvas.style.marginTop = (innerHeight - height * s) / 2 + "px";
  }
  addEventListener("resize", fit);
  fit();
  return { canvas, ctx };
}
`,
    "src/engine/input.js": `// Action-based input (owned by the Technical Director).
const BINDINGS = {
  left: ["ArrowLeft", "KeyA"], right: ["ArrowRight", "KeyD"], up: ["ArrowUp", "KeyW"], down: ["ArrowDown", "KeyS"],
  confirm: ["Enter", "Space"], pause: ["Escape", "KeyP"], mute: ["KeyM"],
};
const down = new Set();
const pressed = new Set();
export const input = {
  isDown: (action) => BINDINGS[action].some((k) => down.has(k)),
  wasPressed: (action) => BINDINGS[action].some((k) => pressed.has(k)),
  endFrame: () => pressed.clear(),
};
export function initInput() {
  addEventListener("keydown", (e) => {
    if (Object.values(BINDINGS).flat().includes(e.code)) e.preventDefault();
    if (!down.has(e.code)) pressed.add(e.code);
    down.add(e.code);
  });
  addEventListener("keyup", (e) => down.delete(e.code));
  addEventListener("blur", () => down.clear());
}
`,
    "src/main.js": `// Boot (owned by the Technical Director). Gameplay wires itself in here.
import { startLoop, createCanvas } from "./engine/loop.js";
import { initInput, input } from "./engine/input.js";

const { ctx } = createCanvas(480, 270);
initInput();
let t = 0;
startLoop((dt) => { t += dt; input.endFrame(); }, () => {
  ctx.fillStyle = "#070816";
  ctx.fillRect(0, 0, 480, 270);
  ctx.fillStyle = "#5ef6ff";
  ctx.font = "16px monospace";
  ctx.textAlign = "center";
  ctx.fillText("ENGINE ONLINE" + ".".repeat(1 + Math.floor(t * 2) % 3), 240, 140);
});
`,
  },
  T2: {
    "src/art/palette.js": `// Neon palette (owned by the Art Director). Use these roles only.
export const PALETTE = {
  bg: "#070816",
  grid: "#151a3d",
  player: "#5ef6ff",
  danger: "#ff3d8b",
  reward: "#ffd23f",
  text: "#e8ecff",
  dim: "#7a7fb0",
};
export function glow(ctx, color, blur = 12) {
  ctx.shadowColor = color;
  ctx.shadowBlur = blur;
  ctx.fillStyle = color;
}
export function noGlow(ctx) {
  ctx.shadowBlur = 0;
}
`,
    "art/style-guide.md": "# Style guide\nMood: synthwave night drive. Diamonds = danger (pink), circles = good (gold), player = cyan spark. Always glow interactive things; background stays dark and flat.\n",
  },
  T3: {
    "data/config.js": `// All tunables (owned by the Systems Designer). Units in comments.
export default {
  world: { width: 480, height: 270 },
  player: { speed: 260, radius: 6 }, // px/s, px
  shards: { startInterval: 0.9, minInterval: 0.25, decayPerSecond: 0.97, speedMin: 120, speedMax: 260, size: 7 },
  orbs: { interval: 2.2, radius: 5, score: 10 },
  score: { perSecond: 1 },
  reduceMotion: false,
};
`,
    "design/balance.md": "# Balance\nspawnInterval(t) = max(0.25, 0.9 * 0.97^t)\n\n| t (s) | interval (s) |\n|---|---|\n| 0 | 0.90 |\n| 20 | 0.49 |\n| 40 | 0.27 |\n| 60 | 0.25 |\n",
  },
  T4: {
    "src/game/game.js": `// Core gameplay (owned by the Gameplay Programmer).
import config from "../../data/config.js";
import { PALETTE, glow, noGlow } from "../art/palette.js";

const W = config.world.width, H = config.world.height;

export class Game {
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.state = "title";
    this.best = Number(localStorage.getItem("neon-drift-best") || 0);
    this.reset();
  }
  reset() {
    this.player = { x: W / 2, y: H - 40 };
    this.shards = [];
    this.orbs = [];
    this.time = 0;
    this.score = 0;
    this.spawnTimer = 0;
    this.orbTimer = config.orbs.interval;
    this.shake = 0;
  }
  update(dt, input) {
    if (this.state === "title" || this.state === "over") {
      if (input.wasPressed("confirm")) { this.reset(); this.state = "play"; this.hooks.onStart?.(); }
      return;
    }
    if (input.wasPressed("pause")) this.state = this.state === "paused" ? "play" : "paused";
    if (this.state === "paused") return;
    this.time += dt;
    this.score += config.score.perSecond * dt;
    const p = this.player, sp = config.player.speed;
    let dx = (input.isDown("right") ? 1 : 0) - (input.isDown("left") ? 1 : 0);
    let dy = (input.isDown("down") ? 1 : 0) - (input.isDown("up") ? 1 : 0);
    const len = Math.hypot(dx, dy) || 1;
    p.x = Math.max(8, Math.min(W - 8, p.x + (dx / len) * sp * dt));
    p.y = Math.max(8, Math.min(H - 8, p.y + (dy / len) * sp * dt));

    const s = config.shards;
    this.spawnTimer -= dt;
    if (this.spawnTimer <= 0) {
      this.spawnTimer = Math.max(s.minInterval, s.startInterval * Math.pow(s.decayPerSecond, this.time));
      this.shards.push({ x: Math.random() * W, y: -10, v: s.speedMin + Math.random() * (s.speedMax - s.speedMin), r: 0 });
    }
    this.orbTimer -= dt;
    if (this.orbTimer <= 0) {
      this.orbTimer = config.orbs.interval;
      this.orbs.push({ x: 20 + Math.random() * (W - 40), y: 20 + Math.random() * (H - 80), t: 0 });
    }
    for (const sh of this.shards) { sh.y += sh.v * dt; sh.r += dt * 3; }
    this.shards = this.shards.filter((sh) => sh.y < H + 12);
    for (const sh of this.shards) {
      if (Math.hypot(sh.x - p.x, sh.y - p.y) < s.size + config.player.radius - 2) {
        this.state = "over";
        this.shake = config.reduceMotion ? 0 : 0.3;
        this.best = Math.max(this.best, Math.floor(this.score));
        localStorage.setItem("neon-drift-best", String(this.best));
        this.hooks.onHit?.();
        return;
      }
    }
    this.orbs = this.orbs.filter((o) => {
      o.t += dt;
      if (Math.hypot(o.x - p.x, o.y - p.y) < config.orbs.radius + config.player.radius + 2) {
        this.score += config.orbs.score;
        this.hooks.onPickup?.();
        return false;
      }
      return o.t < 6;
    });
    this.shake = Math.max(0, this.shake - dt);
  }
  render(ctx) {
    ctx.save();
    if (this.shake > 0) ctx.translate((Math.random() - 0.5) * 8 * this.shake, (Math.random() - 0.5) * 8 * this.shake);
    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(-10, -10, W + 20, H + 20);
    ctx.strokeStyle = PALETTE.grid;
    for (let x = 0; x < W; x += 24) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let y = (this.time * 40) % 24; y < H; y += 24) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    for (const o of this.orbs) { glow(ctx, PALETTE.reward); ctx.beginPath(); ctx.arc(o.x, o.y, config.orbs.radius + Math.sin(o.t * 6), 0, Math.PI * 2); ctx.fill(); }
    for (const sh of this.shards) {
      glow(ctx, PALETTE.danger);
      ctx.save(); ctx.translate(sh.x, sh.y); ctx.rotate(sh.r);
      const z = config.shards.size;
      ctx.beginPath(); ctx.moveTo(0, -z); ctx.lineTo(z, 0); ctx.lineTo(0, z); ctx.lineTo(-z, 0); ctx.closePath(); ctx.fill();
      ctx.restore();
    }
    if (this.state !== "title") { glow(ctx, PALETTE.player, 16); ctx.beginPath(); ctx.arc(this.player.x, this.player.y, config.player.radius, 0, Math.PI * 2); ctx.fill(); }
    noGlow(ctx);
    ctx.fillStyle = PALETTE.text; ctx.font = "12px monospace"; ctx.textAlign = "left";
    ctx.fillText("SCORE " + Math.floor(this.score), 8, 16);
    ctx.textAlign = "right"; ctx.fillText("BEST " + this.best, W - 8, 16);
    ctx.textAlign = "center";
    if (this.state === "title") this.banner(ctx, "NEON DRIFT", "Enter to start  ·  WASD/arrows  ·  M mute");
    if (this.state === "paused") this.banner(ctx, "PAUSED", "P to resume");
    if (this.state === "over") this.banner(ctx, "GAME OVER", "Score " + Math.floor(this.score) + "  ·  Enter to retry");
    ctx.restore();
  }
  banner(ctx, title, sub) {
    glow(ctx, PALETTE.player, 18); ctx.font = "bold 28px monospace"; ctx.fillText(title, W / 2, H / 2 - 6);
    noGlow(ctx); ctx.fillStyle = PALETTE.dim; ctx.font = "11px monospace"; ctx.fillText(sub, W / 2, H / 2 + 18);
  }
}
`,
    "src/main.js": `// Boot (owned by the Technical Director; gameplay wired in by Gameplay).
import { startLoop, createCanvas } from "./engine/loop.js";
import { initInput, input } from "./engine/input.js";
import { Game } from "./game/game.js";
import config from "../data/config.js";
const sfx = { unlock() {}, play() {} }; // audio is wired in by QA

const { ctx } = createCanvas(config.world.width, config.world.height);
initInput();
const game = new Game({
  onStart: () => { sfx.unlock(); sfx.play("start"); },
  onPickup: () => sfx.play("pickup"),
  onHit: () => sfx.play("hit"),
});
startLoop((dt) => {
  if (input.wasPressed("mute")) sfx.toggleMute?.();
  game.update(dt, input);
  input.endFrame();
}, () => game.render(ctx));
`,
  },
  T5: {
    "src/audio/sfx.js": `// Procedural SFX (owned by the Audio Designer).
let ctx = null, master = null, muted = localStorage.getItem("neon-drift-muted") === "1";
function tone(freq, to, dur, type = "square", vol = 0.15) {
  if (!ctx || muted) return;
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, ctx.currentTime);
  o.frequency.exponentialRampToValueAtTime(to, ctx.currentTime + dur);
  g.gain.setValueAtTime(vol, ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
  o.connect(g).connect(master); o.start(); o.stop(ctx.currentTime + dur);
}
export const sfx = {
  unlock() {
    try {
      if (!ctx) { ctx = new AudioContext(); master = ctx.createGain(); master.gain.value = 0.6; master.connect(ctx.destination); }
      if (ctx.state === "suspended") ctx.resume();
    } catch { ctx = null; }
  },
  play(name) {
    const j = 1 + (Math.random() - 0.5) * 0.1;
    if (name === "start") { tone(330 * j, 990 * j, 0.25, "triangle"); }
    if (name === "pickup") { tone(880 * j, 1760 * j, 0.12, "square", 0.1); }
    if (name === "hit") { tone(220 * j, 40, 0.45, "sawtooth", 0.2); }
  },
  toggleMute() { muted = !muted; localStorage.setItem("neon-drift-muted", muted ? "1" : "0"); },
};
`,
  },
  T6: { "qa/test-plan.md": "# Test plan\n- Boot shows title\n- Enter starts; arrows/WASD move; orbs add 10\n- Shard hit -> game over, best saved\n- Enter retries; P pauses; M mutes\n\nBugs fixed: audio module was never imported (main.js used a stub).\n" },
  T7: { "README.md": "# Neon Drift\nA neon arcade dodger built by the GameForge studio.\n\n## Run\nServe this folder with any static server (e.g. `npx serve .`) and open it in a browser.\n\n## Controls\nWASD/arrows move · Enter start/retry · P pause · M mute\n\n## Known issues\nNone.\n" },
};
