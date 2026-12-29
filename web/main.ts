// GameForge in one web page: the same Studio, agents, tools and gates as the
// local server, with the browser standing in for the disk, the API and HTTP.
import "./seed.js";
import { Studio, type SessionRunner } from "../src/cos.js";
import { closeAll, subscribe } from "../src/events.js";
import { gddToMarkdown } from "../src/gdd.js";
import type { CallOptions, ModelProvider } from "../src/llm.js";
import { DemoProvider } from "../src/mock.js";
import { activityFile, DATA_DIR, isValidId, readJsonSync, writeJson } from "../src/store.js";
import { applySettings, newSession, rosterInfo, sessionSummary } from "../src/studioapi.js";
import { buildPreview } from "./preview.js";
import { claudeUse, SampleProvider } from "./provider.js";
import fs, { flush, openDisk } from "./shims/fs.js";
import { zip } from "./zip.js";

const SETTINGS = `${DATA_DIR}/web-settings.json`;
const toast = (m: string) => dispatchEvent(new CustomEvent("gf-toast", { detail: m }));

// ---------------------------------------------------------------- AI provider
type Mode = "hosted" | "demo";
let mode: Mode = "hosted";
let reachable = true; // until the capability check says otherwise
let saved = true;
const warned = new Set<string>();
const claude = new SampleProvider((asked) => {
  if (warned.has(asked)) return;
  warned.add(asked);
  toast(`${asked} isn't available here right now, so Claude answered with another model.`);
});
const demo = new DemoProvider();
const provider: ModelProvider = { call: (o: CallOptions) => (mode === "demo" ? demo : claude).call(o) };
const status = () => ({
  mode,
  hosted: true,
  saved,
  ready: mode === "demo" || reachable,
  label: mode === "demo" ? "Demo mode" : "Your Claude plan",
});

const studio = new Studio(provider, () => false);

const ready = (async () => {
  // Two open copies would overwrite each other's progress, so only the first one saves.
  const alone = await new Promise<boolean>((ok) => {
    if (!navigator.locks) return ok(true);
    navigator.locks
      .request("gameforge-disk", { ifAvailable: true }, (lock) => {
        ok(!!lock);
        return lock ? new Promise(() => {}) : undefined;
      })
      .catch(() => ok(true));
  });
  saved = alone && (await openDisk("gameforge", toast));
  if (!alone) toast("GameForge is already open in another tab. Close this one: it can't see or save your games.");
  else if (!saved) toast("This browser won't let the page save. Your games will be lost when you close it.");
  mode = readJsonSync<{ mode: Mode }>(SETTINGS, { mode: "hosted" }).mode === "demo" ? "demo" : "hosted";
  studio.recoverCrashed();
  void claude.available().then((ok) => {
    reachable = ok;
    if (!ok) dispatchEvent(new CustomEvent("gf-status", { detail: status() }));
  });
})();
addEventListener("visibilitychange", () => document.hidden && void flush().catch(() => {}));

// ---------------------------------------------------------------- routes
type Body = Record<string, any>;
async function route(method: string, url: string, body: Body): Promise<unknown> {
  await ready;
  const u = new URL(url, "https://gameforge.local");
  const [, , area, id, action] = u.pathname.split("/");
  const at = `${method} ${area}`;
  if (at === "GET me") return { dev: false, api: status() };
  if (at === "GET api-settings") return status();
  if (at === "PUT api-settings") {
    if (body.mode === "demo" || body.mode === "hosted") mode = body.mode;
    await writeJson(SETTINGS, { mode });
    return status();
  }
  if (at === "GET roster") return rosterInfo();
  if (at === "POST emergency-checkpoint") {
    const started = Date.now();
    const sessions = await studio.checkpointAll("Emergency checkpoint requested by the Director");
    if (!saved) throw new Error("The agents are stopped, but this browser won't let the page save. Download your project before you close it.");
    await flush();
    return { ok: true, ms: Date.now() - started, sessions, safeToClose: true };
  }
  if (area !== "sessions") throw new Error("Not found");
  if (!id) {
    if (method === "GET") return studio.list().map(sessionSummary);
    if (!status().ready) throw new Error("This view can't reach Claude. Open the page on claude.ai, or switch to Demo mode.");
    if (/\.pdf$/i.test(String(body.fileName ?? ""))) throw new Error("This web version can't read PDFs. Save your GDD as text or Markdown and upload that.");
    const { runner, content } = await newSession(studio, body);
    await runner.kickoff(content);
    return { id: runner.state.id };
  }
  const r = runnerOf(id);
  switch (`${method} ${action ?? ""}`) {
    case "GET ":
      return { ...r.state, busy: r.busy };
    case "DELETE ":
      await studio.remove(id);
      return { ok: true };
    case "GET activity": {
      let text = "";
      try {
        text = fs.readFileSync(activityFile(id), "utf8");
      } catch {}
      return text.trim().split("\n").filter(Boolean).slice(-400).map((l) => JSON.parse(l));
    }
    case "POST message": {
      const text = String(body.text ?? "").trim();
      if (!text) throw new Error("Empty message");
      await r.userMessage(text.slice(0, 20_000));
      return { ok: true };
    }
    case "POST approval":
      await r.answerApproval(!!body.approve, String(body.feedback ?? "").slice(0, 10_000));
      return { ok: true };
    case "POST pause":
      await r.pause();
      return { ok: true };
    case "POST resume":
      await r.resume();
      return { ok: true };
    case "PATCH settings": {
      const st = applySettings(r, body);
      await r.save();
      return st;
    }
    case "GET files":
      return r.ws.listFiles();
    case "GET file":
      return r.ws.readRaw(u.searchParams.get("path") ?? "");
    case "GET checkpoints":
      return r.listCheckpoints();
  }
  throw new Error("Not found");
}

function runnerOf(id: string): SessionRunner {
  const r = isValidId(id) ? studio.get(id) : null;
  if (!r) throw new Error("Session not found");
  return r;
}

async function projectFiles(id: string): Promise<Map<string, string>> {
  const { ws } = runnerOf(id);
  const out = new Map<string, string>();
  for (const f of await ws.listFiles()) out.set(f.path, await ws.readRaw(f.path));
  return out;
}

// ---------------------------------------------------------------- live updates (the EventSource app.js expects)
class LiveEvents extends EventTarget {
  private off: () => void;
  constructor(url: string) {
    super();
    const res = {
      writeHead() {},
      end() {},
      write: (chunk: string) => {
        const m = /^event: (.*)\ndata: (.*)\n\n$/s.exec(chunk);
        if (m) this.dispatchEvent(new MessageEvent(m[1], { data: m[2] }));
      },
    };
    this.off = subscribe(url.split("/")[3], "local", res as never);
  }
  close() {
    this.off();
  }
}
addEventListener("pagehide", (e) => !e.persisted && closeAll());

// ---------------------------------------------------------------- what app.js uses in place of the server
async function save(filename: string, data: string | Blob): Promise<void> {
  const downloads = await claudeUse<{ save(o: object): Promise<unknown> }>("downloads");
  if (!downloads) throw new Error("This view can't save files. Open the page on claude.ai in a browser.");
  await downloads.save({ filename, data }).catch((e: { code?: string; message?: string }) => {
    if (e.code !== "declined") throw new Error(e.message ?? "The download failed");
  });
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game";

(window as unknown as { gfHost: object }).gfHost = {
  request: (method: string, url: string, body?: Body) => route(method, url, body ? structuredClone(body) : {}).then((v) => structuredClone(v)),
  EventSource: LiveEvents,
  gameHtml: async (id: string) => buildPreview(await projectFiles(id)),
  downloadGdd: (id: string) => {
    const s = runnerOf(id).state;
    return save(`${slug(s.title)}-gdd.md`, gddToMarkdown(s.gdd, s.title));
  },
  downloadProject: async (id: string) => {
    const files = await projectFiles(id);
    if (!files.size) throw new Error("There are no project files yet.");
    const s = runnerOf(id).state;
    if (!files.has("GDD.md")) files.set("GDD.md", gddToMarkdown(s.gdd, s.title));
    return save(`${slug(s.title)}.zip`, zip(files));
  },
};
