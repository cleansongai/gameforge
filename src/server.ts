import express from "express";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { installDevReload } from "./dev.js";
import { Studio, type SessionRunner } from "./cos.js";
import { DEFAULT_MODEL } from "./llm.js";
import { ApiConfig, type ApiMode, type OpenAIChange } from "./apiconfig.js";
import { mcpHandler } from "./mcp.js";
import { closeAll, subscribe } from "./events.js";
import { activityFile, DATA_DIR, isValidId, listSessionIds, loadSession, readJsonSync, sessionDir, writeJson } from "./store.js";
import { applySettings, LOCAL_OWNER, newSession, NO_GAME_HTML, rosterInfo, sessionSummary, withPreviewShim } from "./studioapi.js";
import { gddToMarkdown } from "./gdd.js";

const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? "127.0.0.1";
const argv = process.argv.slice(2);
const DEMO = process.env.GAMEFORGE_MOCK === "1" || argv.includes("--demo");
// Dev mode: live browser reload, and sessions stopped by a code-change restart resume on their own.
const DEV = process.env.GAMEFORGE_DEV === "1" || argv.includes("--dev");
const DEV_RESTART_REASON = "Dev server restart";

// GameForge is a local, single-user program: no accounts, one owner.
const api = new ApiConfig(DEMO);
const studio = new Studio(api, () => api.mode === "mcp");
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

// ---------------------------------------------------------------- local-only guard
// No sign-in, so make sure only this machine's browser can drive the studio:
// reject other Host names (DNS rebinding) and require a custom header on every
// state-changing call (a cross-site page can't send it without a CORS preflight,
// which this server never grants).
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", HOST.toLowerCase()]);
app.use((req, res, next) => {
  const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
  if (!LOCAL_HOSTS.has(host)) {
    res.status(403).send("GameForge only accepts connections addressed to this computer.");
    return;
  }
  if (req.path.startsWith("/api/") && req.method !== "GET" && req.headers["x-gameforge"] !== "1") {
    res.status(403).json({ error: "Missing X-GameForge header" });
    return;
  }
  next();
});

app.get("/api/me", (_req, res) => {
  res.json({ dev: DEV, api: api.status() });
});

// ---------------------------------------------------------------- Claude Code connection (MCP)
// Web pages always send an Origin on cross-site POSTs; Claude Code sends none.
const mcp = mcpHandler({
  studio,
  enabled: () => api.mode === "mcp",
  dashboardUrl: `http://${HOST}:${PORT}`,
  createSession: async (title, autonomy) => {
    const r = await studio.create(LOCAL_OWNER, title, autonomy);
    r.state.gddSource = "interview";
    await r.save();
    return r;
  },
});
app.post("/mcp", (req, res) => {
  if (req.headers.origin) {
    res.status(403).json({ error: "Web pages can't use the GameForge MCP server." });
    return;
  }
  mcp.handle(req, res).catch((err) => {
    console.error("MCP request failed:", err);
    if (!res.headersSent) res.status(500).end();
  });
});
app.all("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").end();
});
app.get("/api/mcp-status", (_req, res) => {
  res.json({ lastSeen: mcp.lastSeen() });
});

// ---------------------------------------------------------------- Claude API hookup
app.get("/api/api-settings", (_req, res) => {
  res.json(api.status());
});

app.put("/api/api-settings", wrap(async (req, res) => {
  const b = req.body as { apiKey?: unknown; clearKey?: unknown; mode?: unknown; openai?: unknown };
  const mode = (["claude", "openai", "mcp", "demo"] as const).find((m): m is ApiMode => m === b.mode);
  // Moving between the in-app CoS and Claude Code: stop the current one first.
  if (mode && !DEMO && (mode === "mcp") !== (api.mode === "mcp")) await studio.handover();
  res.json(
    await api.update({
      apiKey: typeof b.apiKey === "string" ? b.apiKey : undefined,
      clearKey: b.clearKey === true,
      mode,
      openai: openaiChange(b.openai),
    }),
  );
}));

function openaiChange(v: unknown): OpenAIChange | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
  const num = (k: string) => (typeof o[k] === "number" ? (o[k] as number) : undefined);
  return {
    preset: str("preset"),
    baseUrl: str("baseUrl"),
    apiKey: str("apiKey"),
    clearKey: o.clearKey === true,
    cosModel: str("cosModel"),
    agentModel: str("agentModel"),
    priceIn: num("priceIn"),
    priceOut: num("priceOut"),
    maxTokens: num("maxTokens"),
  };
}

// Lists an OpenAI-compatible provider's models (also checks the URL and key), with unsaved form values.
app.post("/api/api-settings/openai-models", wrap(async (req, res) => {
  res.json(await api.openaiModels(openaiChange(req.body)));
}));

// Tests the saved key, or a key typed into the form before saving it.
app.post("/api/api-settings/test", wrap(async (req, res) => {
  const model = typeof req.body.model === "string" && /^claude-[a-z0-9-]+$/.test(req.body.model) ? req.body.model : DEFAULT_MODEL;
  res.json(await api.test(model, typeof req.body.apiKey === "string" ? req.body.apiKey : undefined));
}));

// ---------------------------------------------------------------- studio info
app.get("/api/roster", (_req, res) => {
  res.json(rosterInfo());
});

// ---------------------------------------------------------------- sessions
function owned(req: express.Request, res: express.Response): SessionRunner | null {
  const id = String(req.params.id);
  const r = isValidId(id) ? studio.get(id) : null;
  if (!r) {
    res.status(404).json({ error: "Session not found" });
    return null;
  }
  return r;
}

app.get("/api/sessions", (_req, res) => {
  res.json(studio.list().map(sessionSummary));
});

app.post("/api/sessions", wrap(async (req, res) => {
  if (!api.status().ready) throw new Error("Connect an AI provider first (⚙ Settings → AI provider), or switch to Demo mode.");
  const { runner, content } = await newSession(studio, req.body ?? {});
  const s = runner.state;
  if (api.mode === "mcp") {
    // Claude Code reads the upload through read_uploaded_gdd; everything else is waiting in its inbox.
    const last = content[content.length - 1];
    if (last.type === "text") s.queuedUserMessages.push(last.text.split("\n\n<uploaded_gdd")[0]);
    await runner.save();
  } else await runner.kickoff(content);
  res.json({ id: s.id });
}));

app.get("/api/sessions/:id", (req, res) => {
  const r = owned(req, res);
  if (r) res.json({ ...r.state, busy: r.busy, playKey: playKey(r.state.id) });
});

app.delete("/api/sessions/:id", wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await studio.remove(r.state.id);
  res.json({ ok: true });
}));

app.get("/api/sessions/:id/events", (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  const off = subscribe(r.state.id, LOCAL_OWNER, res);
  req.on("close", off);
});

app.get("/api/sessions/:id/activity", (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(activityFile(r.state.id), "utf8").trim().split("\n").filter(Boolean);
  } catch {}
  res.json(lines.slice(-400).map((l) => JSON.parse(l)));
});

app.post("/api/sessions/:id/message", wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  const text = String(req.body.text ?? "").trim();
  if (!text) throw new Error("Empty message");
  await r.userMessage(text.slice(0, 20_000));
  res.json({ ok: true });
}));

app.post("/api/sessions/:id/approval", wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await r.answerApproval(!!req.body.approve, String(req.body.feedback ?? "").slice(0, 10_000));
  res.json({ ok: true });
}));

app.post("/api/sessions/:id/pause", wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await r.pause();
  res.json({ ok: true });
}));

app.post("/api/sessions/:id/resume", wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  await r.resume();
  res.json({ ok: true });
}));

app.patch("/api/sessions/:id/settings", wrap(async (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  const st = applySettings(r, req.body);
  await r.save();
  res.json(st);
}));

app.get("/api/sessions/:id/files", wrap(async (req, res) => {
  const r = owned(req, res);
  if (r) res.json(await r.ws.listFiles());
}));

app.get("/api/sessions/:id/file", wrap(async (req, res) => {
  const r = owned(req, res);
  if (r) res.type("text/plain").send(await r.ws.readRaw(String(req.query.path ?? "")));
}));

app.get("/api/sessions/:id/gdd.md", (req, res) => {
  const r = owned(req, res);
  if (!r) return;
  res.setHeader("Content-Disposition", `attachment; filename="GDD.md"`);
  res.type("text/markdown").send(gddToMarkdown(r.state.gdd, r.state.title));
});

app.get("/api/sessions/:id/checkpoints", wrap(async (req, res) => {
  const r = owned(req, res);
  if (r) res.json(await r.listCheckpoints());
}));

// ---------------------------------------------------------------- EMERGENCY CHECKPOINT
app.post("/api/emergency-checkpoint", wrap(async (_req, res) => {
  const started = Date.now();
  const results = await studio.checkpointAll("Emergency checkpoint requested by the Director");
  res.json({ ok: true, ms: Date.now() - started, sessions: results, safeToClose: true });
}));

// ---------------------------------------------------------------- game preview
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
      res.type("html").send(withPreviewShim(html));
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
  const st = api.status();
  console.log(`GameForge running at http://${HOST}:${PORT}`);
  console.log(
    st.mode === "demo"
      ? "Mode: DEMO (scripted agents, no API calls)"
      : st.mode === "mcp"
        ? "Mode: Claude Code - run `npm run claude` in another terminal to start your Chief of Staff"
        : st.mode === "openai"
        ? `Mode: ${st.label} at ${st.openai.baseUrl}${st.ready ? "" : " - not set up yet; finish it in Settings → AI provider"}`
        : st.keySource === "none"
        ? "Mode: Claude API - no key yet. Open the app and paste your key in Settings → Claude API."
        : `Mode: Claude API (key ${st.keyHint} from ${st.keySource === "app" ? "GameForge settings" : "ANTHROPIC_API_KEY"})`,
  );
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
