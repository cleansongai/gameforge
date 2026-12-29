// What the HTTP server (server.ts) and the browser build (web/main.ts) share, so
// both start sessions, change settings and preview games in exactly the same way.
import path from "node:path";
import type { SessionRunner, Studio } from "./cos.js";
import type { ContentBlock } from "./llm.js";
import { DEPARTMENTS, ROLES } from "./roster.js";
import { loadSkills } from "./skills.js";
import { sessionDir, writeFileAtomic } from "./store.js";
import type { Autonomy, SessionSettings, SessionState } from "./types.js";

export const LOCAL_OWNER = "local";
const MAX_UPLOAD = 20 * 1024 * 1024;

export function rosterInfo() {
  const skills = loadSkills();
  return {
    departments: DEPARTMENTS,
    roles: ROLES.map((r) => ({ ...r, skills: r.skills.map((n) => ({ name: n, description: skills.get(n)?.description ?? "" })) })),
  };
}

export function sessionSummary(s: SessionState) {
  return {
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
  };
}

export interface NewSessionBody {
  title?: unknown;
  mode?: unknown;
  autonomy?: unknown;
  idea?: unknown;
  fileName?: unknown;
  fileBase64?: unknown;
}

/** Creates a session and the opening message for its Chief of Staff (the caller starts it). */
export async function newSession(studio: Studio, b: NewSessionBody): Promise<{ runner: SessionRunner; content: ContentBlock[] }> {
  const autonomy = (["supervised", "semi", "full"] as const).find((a): a is Autonomy => a === b.autonomy) ?? "semi";
  let upload: { name: string; b64: string; bytes: Uint8Array; text: string | null } | null = null;
  if (b.mode === "upload") {
    // Checked before the session exists, so a bad file leaves nothing behind.
    const name = String(b.fileName ?? "gdd.md").replace(/[^\w.\- ]/g, "_").slice(0, 100);
    const b64 = String(b.fileBase64 ?? "");
    if (!b64) throw new Error("No file uploaded");
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    if (bytes.length > MAX_UPLOAD) throw new Error("File too large (20 MB max)");
    const text = /\.pdf$/i.test(name) ? null : new TextDecoder().decode(bytes);
    if (text?.includes("\u0000")) throw new Error("Upload a text, markdown or PDF file");
    upload = { name, b64, bytes, text };
  }
  const runner = await studio.create(LOCAL_OWNER, String(b.title ?? "").slice(0, 80), autonomy);
  const s = runner.state;
  s.gddSource = "interview";
  let content: ContentBlock[];
  if (upload) {
    const { name, b64, bytes, text } = upload;
    await writeFileAtomic(path.join(sessionDir(s.id), "uploads", name), bytes);
    s.gddSource = "upload";
    s.uploadedGdd = name;
    const intro = `[Studio system] New session "${s.title}". The Director uploaded their own GDD ("${name}"). Reformat it into the studio's GDD sections with update_gdd_section, keeping their intent and wording. Then greet them, summarise what you captured, and ask about the gaps. If the document clearly names the game, set the title.`;
    content =
      text === null
        ? [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 }, title: name }, { type: "text", text: intro }]
        : [{ type: "text", text: `${intro}\n\n<uploaded_gdd name="${name}">\n${text}\n</uploaded_gdd>` }];
  } else {
    content = [{
      type: "text",
      text: `[Studio system] New session "${s.title}". The Director wants to build a new game from scratch.${
        b.idea ? ` Their opening idea: ${String(b.idea).slice(0, 4000)}` : ""
      } Greet them in two or three sentences, explain how the studio will work together (GDD -> plan -> production with your team, with approval gates), then start the GDD interview with the first section.`,
    }];
  }
  await runner.save();
  return { runner, content };
}

export function applySettings(r: SessionRunner, b: Partial<SessionSettings> & { title?: string }): SessionSettings {
  const st = r.state.settings;
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  if (b.autonomy && ["supervised", "semi", "full"].includes(b.autonomy)) st.autonomy = b.autonomy;
  if (typeof b.budgetUsd === "number" && b.budgetUsd >= 0 && b.budgetUsd <= 10_000) st.budgetUsd = b.budgetUsd;
  if (typeof b.cosModel === "string" && /^claude-[a-z0-9-]+$/.test(b.cosModel)) st.cosModel = b.cosModel;
  if (typeof b.agentModel === "string" && /^claude-[a-z0-9-]+$/.test(b.agentModel)) st.agentModel = b.agentModel;
  if (b.cosEffort && efforts.includes(b.cosEffort)) st.cosEffort = b.cosEffort;
  if (b.agentEffort && efforts.includes(b.agentEffort)) st.agentEffort = b.agentEffort;
  if (typeof b.maxParallelAgents === "number") st.maxParallelAgents = Math.min(6, Math.max(1, Math.round(b.maxParallelAgents)));
  if (typeof b.title === "string" && b.title.trim()) r.state.title = b.title.trim().slice(0, 80);
  return st;
}

// ---------------------------------------------------------------- game preview
// Injected into the previewed index.html only (never into the project files):
// the sandboxed iframe has no storage, so give the game in-memory storage, and
// report runtime errors to the studio UI.
export const PREVIEW_SHIM = `<script>(function(){
function mem(){var d={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){var k=Object.keys(d);return i<k.length?k[i]:null},get length(){return Object.keys(d).length}}}
["localStorage","sessionStorage"].forEach(function(n){try{window[n].getItem("x")}catch(e){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(_){}}});
function report(m){try{parent.postMessage({gameforge:"error",message:String(m).slice(0,500)},"*")}catch(_){}}
addEventListener("error",function(e){report((e.message||"Error")+(e.filename?" ("+e.filename.split("/").slice(-2).join("/")+":"+e.lineno+")":""))});
addEventListener("unhandledrejection",function(e){report("Unhandled promise rejection: "+(e.reason&&e.reason.message||e.reason))});
})();</script>`;
export const NO_GAME_HTML = `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d17;color:#8d92b8;font:14px system-ui">No index.html yet - the team hasn't built a playable entry point.</body>`;

export function withPreviewShim(html: string, extra = ""): string {
  const add = PREVIEW_SHIM + extra;
  const at = html.search(/<head[^>]*>/i);
  return at >= 0 ? html.replace(/<head[^>]*>/i, (m) => m + add) : add + html;
}
