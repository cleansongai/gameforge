import express from "express";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { installDevReload } from "./dev.js";
import { clearTokenCookie, login, logout, readToken, register, requireAuth, setTokenCookie, userFromRequest } from "./auth.js";
import { Studio, type SessionRunner } from "./cos.js";
import { ClaudeProvider, type ContentBlock, type ModelProvider } from "./llm.js";
import { DemoProvider } from "./mock.js";
import { closeAll, subscribe } from "./events.js";
import { activityFile, DATA_DIR, isValidId, listSessionIds, loadSession, readJsonSync, sessionDir, writeFileAtomic, writeJson } from "./store.js";
import { DEPARTMENTS, ROLES } from "./roster.js";
import { loadSkills } from "./skills.js";
import { gddToMarkdown } from "./gdd.js";
import type { Autonomy, SessionSettings } from "./types.js";

const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? "127.0.0.1";
const argv = process.argv.slice(2);
const DEMO = process.env.GAMEFORGE_MOCK === "1" || argv.includes("--demo");
// Dev mode: live browser reload, and sessions stopped by a code-change restart resume on their own.
const DEV = process.env.GAMEFORGE_DEV === "1" || argv.includes("--dev");
const DEV_RESTART_REASON = "Dev server restart";

const provider: ModelProvider = DEMO ? new DemoProvider() : new ClaudeProvider();
const studio = new Studio(provider);
const recovered = studio.recoverCrashed();

// Per-session secret for the game preview, so the sandboxed iframe (opaque
// origin, no cookies) can load the game without exposing the rest of the API.
const PLAY_KEYS_FILE = path.join(DATA_DIR, "play-keys.json");
const playKeys: Record<string, string> = readJsonSync(PLAY_KEYS_FILE, {});
function playKey(id: string): string {
  if (!playKeys[id]) {
    playKeys[id] = crypto.randomBytes(16).toString("hex");
    void writeJson(PLAY_KEYS_FILE, playKeys);
  }
  return playKeys[id];
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "25mb" }));
app.use((_, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

const wrap =
  (fn: (req: express.Request, res: express.Response) => Promise<unknown>) =>
  (req: express.Request, res: express.Response) =>
    fn(req, res).catch((err: unknown) => res.status(400).json({ error: err instanceof Error ? err.message : String(err) }));

// ---------------------------------------------------------------- auth
app.post("/api/register", wrap(async (req, res) => {
  const token = await register(String(req.body.username ?? ""), String(req.body.password ?? ""));
  setTokenCookie(res, token);
  res.json({ ok: true });
}));
app.post("/api/login", wrap(async (req, res) => {
  const token = await login(String(req.body.username ?? ""), String(req.body.password ?? ""));
  setTokenCookie(res, token);
  res.json({ ok: true });
}));
app.post("/api/logout", wrap(async (req, res) => {
  await logout(readToken(req));
  clearTokenCookie(res);
  res.json({ ok: true });
}));
app.get("/api/me", (req, res) => {
  const user = userFromRequest(req);
  res.json({ user, demo: DEMO, dev: DEV });
});

// ---------------------------------------------------------------- studio info
app.get("/api/roster", requireAuth, (_req, res) => {
  const skills = loadSkills();
  res.json({
    departments: DEPARTMENTS,
    roles: ROLES.map((r) => ({ ...r, skills: r.skills.map((n) => ({ name: n, description: skills.get(n)?.description ?? "" })) })),
  });
});

// ---------------------------------------------------------------- sessions
function owned(req: express.Request, res: express.Response): SessionRunner | null {
  const id = String(req.params.id);
  const r = isValidId(id) ? studio.get(id) : null;
  if (!r || r.state.owner !== res.locals.user) {
    res.status(404).json({ error: "Session not found" });
    return null;
  }
  return r;
}

app.get("/api/sessions", requireAuth, (_req, res) => {
  res.json(
    studio.list(res.locals.user).map((s) => ({
      id: s.id,
      title: s.title,
      phase: s.phase,
      status: s.status,
      statusDetail: s.statusDetail,
      updatedAt: s.updatedAt,
      createdAt: s.createdAt,
      tasksDone: s.tasks.filter((t) => t.status === "done").length,
      tasksTotal: s.tasks.length,
      costUsd: s.usage.costUsd,
    })),
  );
});

app.post("/api/sessions", requireAuth, wrap(async (req, res) => {
  const mode = req.body.mode === "upload" ? "upload" : "scratch";
  const autonomy: Autonomy = ["supervised", "semi", "full"].includes(req.body.autonomy) ? req.body.autonomy : "semi";
  const runner = await studio.create(res.locals.user, String(req.body.title ?? "").slice(0, 80), autonomy);
  const s = runner.state;
  s.gddSource = "interview";
  let content: ContentBlock[];
  if (mode === "upload") {
    const name = String(req.body.fileName ?? "gdd.md").replace(/[^\w.\- ]/g, "_").slice(0, 100);
    const b64 = String(req.body.fileBase64 ?? "");
    if (!b64) throw new Error("No file uploaded");
    const buf = Buffer.from(b64, "base64");
    if (buf.length > 20 * 1024 * 1024) throw new Error("File too large (20 MB max)");
    await writeFileAtomic(path.join(sessionDir(s.id), "uploads", name), buf);
    s.gddSource = "upload";
    const intro = `[Studio system] New session "${s.title}". The Director uploaded their own GDD ("${name}"). Reformat it into the studio's GDD sections with update_gdd_section, keeping their intent and wording. Then greet them, summarise what you captured, and ask about the gaps. If the document clearly names the game, set the title.`;
    if (/\.pdf$/i.test(name)) {
      content = [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 }, title: name }, { type: "text", text: intro }];
    } else {
      const text = buf.toString("utf8");
      if (text.includes("\u0000")) throw new Error("Upload a text, markdown or PDF file");
      content = [{ type: "text", text: `${intro}\n\n<uploaded_gdd name="${name}">\n${text}\n</uploaded_gdd>` }];
    }
  } else {
    content = [{
      type: "text",
      text: `[Studio system] New session "${s.title}". The Director wants to build a new game from scratch.${
        req.body.idea ? ` Their opening idea: ${String(req.body.idea).slice(0, 4000)}` : ""
      } Greet them in two or three sentences, explain how the studio will work together (GDD -> plan -> production with your team, with approval gates), then start the GDD interview with the first section.`,
    }];
  }
  await runner.save();
  await runner.kickoff(content);
  res.json({ id: s.id });
}));

app.get("/api/sessions/:id", requireAuth, (req, res) => {
  const r = owned(req, res);
  if (r) res.json({ ...r.state, busy: r.busy, playKey: playKey(r.state.id) });
});

app.delete("/api/sessions/:id", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await studio.remove(r.state.id);
  res.json({ ok: true });
}));

app.get("/api/sessions/:id/events", requireAuth, (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  const off = subscribe(r.state.id, res.locals.user, res);
  req.on("close", off);
});

app.get("/api/sessions/:id/activity", requireAuth, (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(activityFile(r.state.id), "utf8").trim().split("\n").filter(Boolean);
  } catch {}
  res.json(lines.slice(-400).map((l) => JSON.parse(l)));
});

app.post("/api/sessions/:id/message", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  const text = String(req.body.text ?? "").trim();
  if (!text) throw new Error("Empty message");
  await r.userMessage(text.slice(0, 20_000));
  res.json({ ok: true });
}));

app.post("/api/sessions/:id/approval", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await r.answerApproval(!!req.body.approve, String(req.body.feedback ?? "").slice(0, 10_000));
  res.json({ ok: true });
}));

app.post("/api/sessions/:id/pause", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await r.pause();
  res.json({ ok: true });
}));

app.post("/api/sessions/:id/resume", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await r.resume();
  res.json({ ok: true });
}));

app.patch("/api/sessions/:id/settings", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  const st = r.state.settings;
  const b = req.body as Partial<SessionSettings> & { title?: string };
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  if (b.autonomy && ["supervised", "semi", "full"].includes(b.autonomy)) st.autonomy = b.autonomy;
  if (typeof b.budgetUsd === "number" && b.budgetUsd >= 0 && b.budgetUsd <= 10_000) st.budgetUsd = b.budgetUsd;
  if (typeof b.cosModel === "string" && /^claude-[a-z0-9-]+$/.test(b.cosModel)) st.cosModel = b.cosModel;
  if (typeof b.agentModel === "string" && /^claude-[a-z0-9-]+$/.test(b.agentModel)) st.agentModel = b.agentModel;
  if (b.cosEffort && efforts.includes(b.cosEffort)) st.cosEffort = b.cosEffort;
  if (b.agentEffort && efforts.includes(b.agentEffort)) st.agentEffort = b.agentEffort;
  if (typeof b.maxParallelAgents === "number") st.maxParallelAgents = Math.min(6, Math.max(1, Math.round(b.maxParallelAgents)));
  if (typeof b.title === "string" && b.title.trim()) r.state.title = b.title.trim().slice(0, 80);
  await r.save();
  res.json(st);
}));

app.get("/api/sessions/:id/files", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (r) res.json(await r.ws.listFiles());
}));

app.get("/api/sessions/:id/file", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (r) res.type("text/plain").send(await r.ws.readRaw(String(req.query.path ?? "")));
}));

app.get("/api/sessions/:id/gdd.md", requireAuth, (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  res.setHeader("Content-Disposition", `attachment; filename="GDD.md"`);
  res.type("text/markdown").send(gddToMarkdown(r.state.gdd, r.state.title));
});

app.get("/api/sessions/:id/checkpoints", requireAuth, wrap(async (req, res) => {
  const r = owned(req, res);
  if (r) res.json(await r.listCheckpoints());
}));

// ---------------------------------------------------------------- EMERGENCY CHECKPOINT
app.post("/api/emergency-checkpoint", requireAuth, wrap(async (_req, res) => {
  const started = Date.now();
  const results = await studio.checkpointAll("Emergency checkpoint requested by the Director", res.locals.user);
  res.json({ ok: true, ms: Date.now() - started, sessions: results, safeToClose: true });
}));

// ---------------------------------------------------------------- game preview
// Injected into the previewed index.html only (never into the project files):
// the sandboxed iframe has no storage, so give the game in-memory storage, and
// report runtime errors to the studio UI.
const PREVIEW_SHIM = `<script>(function(){
function mem(){var d={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){var k=Object.keys(d);return i<k.length?k[i]:null},get length(){return Object.keys(d).length}}}
["localStorage","sessionStorage"].forEach(function(n){try{window[n].getItem("x")}catch(e){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(_){}}});
function report(m){try{parent.postMessage({gameforge:"error",message:String(m).slice(0,500)},"*")}catch(_){}}
addEventListener("error",function(e){report((e.message||"Error")+(e.filename?" ("+e.filename.split("/").slice(-2).join("/")+":"+e.lineno+")":""))});
addEventListener("unhandledrejection",function(e){report("Unhandled promise rejection: "+(e.reason&&e.reason.message||e.reason))});
})();</script>`;
const NO_GAME_HTML = `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d17;color:#8d92b8;font:14px system-ui">No index.html yet - the team hasn't built a playable entry point.</body>`;

app.use("/play/:id/:key", (req, res, next) => {
  const id = String(req.params.id);
  if (!isValidId(id) || playKeys[id] !== req.params.key) {
    res.status(404).end();
    return;
  }
  // The iframe is sandboxed (opaque origin), so module scripts need CORS.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  if (req.path === "/" || req.path === "/index.html") {
    const file = path.join(sessionDir(id), "workspace", "index.html");
    fs.readFile(file, "utf8", (err, html) => {
      if (err) {
        res.status(404).type("html").send(NO_GAME_HTML);
        return;
      }
      const at = html.search(/<head[^>]*>/i);
      const out = at >= 0 ? html.replace(/<head[^>]*>/i, (m) => m + PREVIEW_SHIM) : PREVIEW_SHIM + html;
      res.type("html").send(out);
    });
    return;
  }
  express.static(path.join(sessionDir(id), "workspace"), { dotfiles: "deny", index: "index.html" })(req, res, next);
});

// ---------------------------------------------------------------- UI
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
if (DEV) installDevReload(app, PUBLIC_DIR);
app.use(express.static(PUBLIC_DIR));

const server = app.listen(PORT, HOST, () => {
  console.log(`GameForge running at http://${HOST}:${PORT}${DEMO ? "  [DEMO MODE: scripted agents, no API calls]" : ""}`);
  if (recovered.length) console.log(`Recovered ${recovered.length} session(s) that were running when GameForge last stopped.`);
  if (DEV) {
    console.log("[dev] live reload on: edits to public/ reload the browser; edits to src/ or skills/ restart the server.");
    void resumeAfterDevRestart();
  }
});

// A code change restarts the dev server mid-run. Sessions that were working when
// that happened pick up again by themselves, so the studio feels always-on.
async function resumeAfterDevRestart(): Promise<void> {
  for (const id of listSessionIds()) {
    const s = loadSession(id);
    if (s?.status !== "checkpointed" || !s.lastCheckpoint?.wasRunning || !s.lastCheckpoint.reason.startsWith(DEV_RESTART_REASON)) continue;
    const runner = studio.get(id);
    if (!runner) continue;
    await runner.resume().catch((err) => console.error(`[dev] could not resume ${id}:`, err));
    console.log(`[dev] resumed "${s.title}"`);
  }
}

// Closing the terminal / restarting the machine sends SIGTERM/SIGINT/SIGHUP:
// run the same emergency checkpoint before exiting.
let shuttingDown = false;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, async () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    console.log(`\n${sig}: running emergency checkpoint...`);
    try {
      // tsx watch restarts the dev server with SIGTERM; Ctrl-C (SIGINT) is a real stop.
      const reason = DEV && sig === "SIGTERM" ? `${DEV_RESTART_REASON} (code changed)` : `Automatic checkpoint on ${sig} (app closing)`;
      const r = await studio.checkpointAll(reason);
      console.log(`Checkpointed ${r.length} live session(s). Safe to close.`);
    } catch (err) {
      console.error("Checkpoint failed:", err);
    }
    closeAll();
    server.close();
    process.exit(0);
  });
}
