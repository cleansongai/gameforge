// GameForge web client. Plain JS, no build step.
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Minimal, safe markdown: escape first, then format.
function md(src) {
  const lines = esc(src).split("\n");
  let html = "", list = false;
  const inline = (s) => s.replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/(^|\W)_([^_]+)_(?=\W|$)/g, "$1<i>$2</i>");
  for (const raw of lines) {
    const l = raw.trimEnd();
    const bullet = l.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
    if (bullet) {
      if (!list) { html += "<ul>"; list = true; }
      html += `<li>${inline(bullet[1])}</li>`;
      continue;
    }
    if (list) { html += "</ul>"; list = false; }
    const h = l.match(/^#{1,6}\s+(.*)/);
    if (h) html += `<h4>${inline(h[1])}</h4>`;
    else if (l.trim()) html += `<p>${inline(l)}</p>`;
  }
  if (list) html += "</ul>";
  return html;
}

// Set by the one-page web version (web/main.ts), where the studio runs in the page itself.
const host = window.gfHost ?? null;

async function api(path, opts = {}) {
  if (host) return host.request(opts.method ?? (opts.body ? "POST" : "GET"), path, opts.body);
  const res = await fetch(path, {
    method: opts.method ?? (opts.body ? "POST" : "GET"),
    // Every call carries X-GameForge: the local server refuses state changes without it.
    headers: { "X-GameForge": "1", ...(opts.body ? { "Content-Type": "application/json" } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}

function toast(msg) {
  const el = document.createElement("div");
  el.className = "demo-banner";
  el.style.bottom = "50px";
  el.style.borderColor = "var(--bad)";
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// An in-page dialog: web pages shown inside other pages can't use confirm().
function ask(question, yes) {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "modal ask";
    box.innerHTML = `<div class="modal-card" role="alertdialog" aria-modal="true"><p>${esc(question)}</p><div class="modal-actions"><button class="btn" data-no>Cancel</button><button class="btn danger" data-yes>${esc(yes)}</button></div></div>`;
    const done = (v) => { box.remove(); resolve(v); };
    box.addEventListener("click", (e) => { if (e.target === box || e.target.closest("[data-no]")) done(false); else if (e.target.closest("[data-yes]")) done(true); });
    document.body.appendChild(box);
    $("[data-no]", box).focus();
  });
}

const app = { apiStatus: null, roster: null, session: null, es: null, streamingEl: null, activeTab: "gdd", fileOpen: null };

function show(view) {
  for (const v of $$(".view")) v.classList.add("hidden");
  $(`#view-${view}`).classList.remove("hidden");
}

// ===================================================================== sessions list
const PHASES = [["gdd", "GDD"], ["planning", "Plan"], ["production", "Production"], ["complete", "Complete"]];
const STATUS_LABEL = { idle: "Waiting for you", running: "Working", awaiting_approval: "Needs approval", paused: "Paused", checkpointed: "Checkpointed", error: "Error" };

async function showSessions() {
  closeStream();
  app.session = null;
  show("sessions");
  const list = await api("/api/sessions");
  const grid = $("#session-grid");
  grid.innerHTML = `<div class="session-card new" id="new-session">＋ New game</div>`;
  for (const s of list) {
    const pct = s.tasksTotal ? Math.round((100 * s.tasksDone) / s.tasksTotal) : 0;
    const card = document.createElement("div");
    card.className = "session-card";
    card.innerHTML = `
      <h3>${esc(s.title)}</h3>
      <div class="meta"><span class="step current">${esc(PHASES.find((p) => p[0] === s.phase)?.[1])}</span><span class="pill ${esc(s.status)}">${esc(STATUS_LABEL[s.status] ?? s.status)}</span></div>
      <div class="muted tiny">${s.tasksTotal ? `${s.tasksDone}/${s.tasksTotal} tasks` : "No plan yet"} · $${s.costUsd.toFixed(2)} · ${new Date(s.updatedAt).toLocaleString()}</div>
      ${s.statusDetail ? `<div class="muted tiny">${esc(s.statusDetail)}</div>` : ""}
      <div class="progress"><div style="width:${pct}%"></div></div>
      <button class="btn ghost del">Delete</button>`;
    card.addEventListener("click", () => openSession(s.id));
    card.querySelector(".del").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!(await ask(`Delete "${s.title}" and all its files? This cannot be undone.`, "Delete"))) return;
      try { await api(`/api/sessions/${s.id}`, { method: "DELETE" }); showSessions(); } catch (err) { toast(err.message); }
    });
    grid.appendChild(card);
  }
  $("#new-session").addEventListener("click", newSessionDialog);
  $("#hosted-card").classList.toggle("hidden", !host || list.length > 0 || app.apiStatus?.mode === "demo");
}

function newSessionDialog() {
  openModal(`
    <h2>New game</h2>
    <form id="new-form">
      <label>Working title<input name="title" placeholder="e.g. Moonlit Courier" maxlength="80" /></label>
      <div class="muted tiny">How do you want to start?</div>
      <label class="choice"><input type="radio" name="mode" value="scratch" checked /><span><b>Build the GDD with my Chief of Staff</b><small>A guided interview, section by section, with smart defaults.</small></span></label>
      <label class="choice"><input type="radio" name="mode" value="upload" /><span><b>Upload my own GDD</b><small>${host ? "Markdown or text" : "Markdown, text or PDF"}. The CoS reformats it and asks about gaps.</small></span></label>
      <div id="idea-wrap"><label>Your idea (optional)<textarea name="idea" rows="3" placeholder="A cozy farming game where crops are musical notes…"></textarea></label></div>
      <div id="file-wrap" class="hidden"><label>GDD file<input type="file" name="file" accept="${host ? ".md,.markdown,.txt,.json" : ".md,.markdown,.txt,.pdf,.json"}" /></label></div>
      <div class="muted tiny" style="margin-top:10px">Autonomy</div>
      <label class="choice"><input type="radio" name="autonomy" value="supervised" /><span><b>Supervised</b><small>You approve every round of delegation.</small></span></label>
      <label class="choice"><input type="radio" name="autonomy" value="semi" checked /><span><b>Semi-autonomous</b> (recommended)<small>The studio runs itself; you sign off on the GDD, the plan and each milestone.</small></span></label>
      <label class="choice"><input type="radio" name="autonomy" value="full" /><span><b>Full autonomy</b><small>Gates are auto-approved. You can still step in any time.</small></span></label>
      <p class="error" id="new-error"></p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary" type="submit">Start session</button></div>
    </form>`);
  const form = $("#new-form");
  form.addEventListener("change", () => {
    const upload = form.mode.value === "upload";
    $("#idea-wrap").classList.toggle("hidden", upload);
    $("#file-wrap").classList.toggle("hidden", !upload);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { title: form.title.value.trim(), mode: form.mode.value, autonomy: form.autonomy.value, idea: form.idea.value.trim() };
    try {
      if (body.mode === "upload") {
        const file = form.file.files[0];
        if (!file) throw new Error("Choose a GDD file to upload");
        if (file.size > 20 * 1024 * 1024) throw new Error("File too large (20 MB max)");
        body.fileName = file.name;
        body.fileBase64 = await fileToBase64(file);
      }
      form.querySelector("[type=submit]").disabled = true;
      const { id } = await api("/api/sessions", { body });
      closeModal();
      openSession(id);
    } catch (err) {
      $("#new-error").textContent = err.message;
      form.querySelector("[type=submit]").disabled = false;
    }
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(new Error("Could not read the file"));
    r.readAsDataURL(file);
  });
}

// ===================================================================== studio
async function openSession(id) {
  location.hash = `#s-${id}`;
  show("studio");
  if (!app.roster) app.roster = await api("/api/roster");
  app.session = await api(`/api/sessions/${id}`);
  app.fileOpen = null;
  $("#chat-log").innerHTML = "";
  for (const c of app.session.chat) addChat(c);
  renderAll();
  loadActivity();
  openStream(id);
  setTab(app.activeTab);
}

function openStream(id) {
  closeStream();
  const es = new (host?.EventSource ?? EventSource)(`/api/sessions/${id}/events`);
  app.es = es;
  es.addEventListener("state", (e) => {
    app.session = { ...app.session, ...JSON.parse(e.data) };
    renderAll();
  });
  es.addEventListener("chat", (e) => {
    const c = JSON.parse(e.data);
    if (c.from === "cos" && app.streamingEl) {
      app.streamingEl.remove();
      app.streamingEl = null;
    }
    if (!app.session.chat.some((x) => x.id === c.id)) app.session.chat.push(c);
    addChat(c);
  });
  es.addEventListener("cos_start", () => {
    if (app.streamingEl) app.streamingEl.remove();
    app.streamingEl = document.createElement("div");
    app.streamingEl.className = "msg cos streaming";
    app.streamingEl.dataset.raw = "";
    $("#chat-log").appendChild(app.streamingEl);
  });
  es.addEventListener("cos_delta", (e) => {
    if (!app.streamingEl) return;
    app.streamingEl.dataset.raw += JSON.parse(e.data).text;
    app.streamingEl.innerHTML = md(app.streamingEl.dataset.raw);
    scrollChat();
  });
  es.addEventListener("cos_end", () => {
    if (app.streamingEl && !app.streamingEl.dataset.raw) { app.streamingEl.remove(); app.streamingEl = null; }
  });
  es.addEventListener("activity", (e) => addActivity(JSON.parse(e.data)));
  es.addEventListener("usage", (e) => { app.session.usage = JSON.parse(e.data); renderTopbar(); });
  es.addEventListener("files", () => { if (app.activeTab === "files") renderFiles(); });
}

function closeStream() {
  app.es?.close();
  app.es = null;
}

function scrollChat() {
  const log = $("#chat-log");
  log.scrollTop = log.scrollHeight;
}

function addChat(c) {
  const el = document.createElement("div");
  el.className = `msg ${c.from}`;
  el.innerHTML = md(c.text);
  $("#chat-log").appendChild(el);
  if (app.streamingEl) $("#chat-log").appendChild(app.streamingEl);
  scrollChat();
}

function renderAll() {
  if (!app.session) return;
  renderTopbar();
  renderApproval();
  renderGdd();
  renderBoard();
  renderTeam();
  renderClaudeCodeBanner();
}

function renderTopbar() {
  const s = app.session;
  $("#game-title").textContent = s.title;
  document.title = `${s.title} · GameForge`;
  const idx = PHASES.findIndex((p) => p[0] === s.phase);
  $("#stepper").innerHTML = PHASES.map((p, i) => `<span class="step ${i < idx || s.phase === "complete" ? "done" : i === idx ? "current" : ""}">${i < idx || s.phase === "complete" ? "✓ " : ""}${p[1]}</span>`).join("");
  const pill = $("#status-pill");
  pill.className = `pill ${s.status}`;
  pill.textContent = STATUS_LABEL[s.status] ?? s.status;
  pill.title = s.statusDetail ?? "";
  const pct = Math.min(100, (100 * s.usage.costUsd) / Math.max(0.01, s.settings.budgetUsd));
  $("#spend-fill").style.width = pct + "%";
  $("#spend-fill").style.background = pct > 90 ? "var(--bad)" : pct > 70 ? "var(--warn)" : "var(--ok)";
  const spend = `$${s.usage.costUsd.toFixed(2)} / $${s.settings.budgetUsd}`;
  $(".spend").title = inClaudeCode() ? "Claude Code uses your own Claude plan or key; GameForge can't see the cost" : onPlan() ? HOSTED_SPEND : "Spend against budget";
  $("#spend-text").textContent = inClaudeCode() ? "Your Claude plan" : onPlan() ? `${s.usage.calls} calls · est. ${spend}` : spend;
  const btn = $("#btn-pause");
  const stopped = ["paused", "checkpointed", "error"].includes(s.status);
  btn.textContent = s.status === "running" ? "Pause" : stopped ? "Resume" : "Pause";
  btn.disabled = !(s.status === "running" || stopped);
  btn.classList.toggle("primary", stopped);
}

function renderApproval() {
  $('[data-tab="chat"]').classList.toggle("alert", !!app.session.pendingApproval);
  const pa = app.session.pendingApproval;
  const box = $("#approval");
  if (!pa) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  if (box.dataset.for === pa.toolUseId && !box.classList.contains("hidden")) return;
  box.dataset.for = pa.toolUseId;
  box.classList.remove("hidden");
  box.innerHTML = `
    <h4>🟡 ${esc(pa.title)}</h4>
    <div class="md tiny">${md(pa.summary)}</div>
    <textarea id="approval-feedback" rows="2" placeholder="Optional note, or what to change…"></textarea>
    <div class="row"><button class="btn primary" id="btn-approve">Approve</button><button class="btn" id="btn-changes">Request changes</button></div>`;
  const send = async (approve) => {
    const feedback = $("#approval-feedback").value.trim();
    if (!approve && !feedback) { $("#approval-feedback").focus(); $("#approval-feedback").placeholder = "Tell the CoS what to change…"; return; }
    try {
      await api(`/api/sessions/${app.session.id}/approval`, { body: { approve, feedback } });
      box.classList.add("hidden");
    } catch (err) { toast(err.message); }
  };
  $("#btn-approve").addEventListener("click", () => send(true));
  $("#btn-changes").addEventListener("click", () => send(false));
}

function renderGdd() {
  const s = app.session;
  const done = s.gdd.filter((x) => x.content).length;
  $("#tab-gdd").innerHTML = `
    <div class="gdd-head"><h2>Game Design Document</h2><span class="muted">${done}/${s.gdd.length} sections written${s.gddSource === "upload" ? " · from your upload" : ""}</span><div class="spacer"></div>${host ? `<button class="btn ghost" id="btn-gdd-md">⬇ Download .md</button>` : `<a class="btn ghost" href="/api/sessions/${s.id}/gdd.md">⬇ Download .md</a>`}</div>
    <div class="gdd-grid">${s.gdd
      .map((sec) => `<div class="gdd-sec ${sec.content ? "" : "empty"}"><h3>${esc(sec.title)} <span class="badge ${sec.status}">${sec.status}</span></h3>
        <div class="md">${sec.content ? md(sec.content) : `<p class="muted">${esc(sec.guidance)}</p>`}</div></div>`)
      .join("")}</div>`;
  $("#btn-gdd-md")?.addEventListener("click", () => host.downloadGdd(s.id).catch((e) => toast(e.message)));
}

const roleInfo = (id) => app.roster?.roles.find((r) => r.id === id) ?? { title: id, department: "" };
const STATUS_COLS = [["pending", "To do"], ["in_progress", "In progress"], ["done", "Done"], ["failed", "Failed / blocked"]];

function renderBoard() {
  const s = app.session;
  const el = $("#tab-board");
  if (!s.milestones.length) {
    el.innerHTML = `<div class="empty-state"><div class="big">🗂</div><p>No production plan yet.</p><p class="tiny">The Chief of Staff drafts it once the GDD is approved.</p></div>`;
    return;
  }
  el.innerHTML = s.milestones
    .map((m) => {
      const tasks = s.tasks.filter((t) => t.milestone === m.id);
      const col = (st) => tasks.filter((t) => (st === "failed" ? t.status === "failed" || t.status === "blocked" : t.status === st));
      return `<div class="milestone"><h3>${esc(m.id)} · ${esc(m.name)} <span class="badge ${m.status === "done" ? "approved" : m.status === "active" ? "draft" : ""}">${esc(m.status)}</span></h3>
        <div class="muted">${esc(m.goal)}</div>
        <div class="kanban">${STATUS_COLS.map(([st, label]) => `<div class="col"><h4>${label} (${col(st).length})</h4>${col(st).map(taskCard).join("")}</div>`).join("")}</div></div>`;
    })
    .join("");
  $$(".task", el).forEach((c) => c.addEventListener("click", () => taskDialog(c.dataset.id)));
}

function taskCard(t) {
  const r = roleInfo(t.role);
  return `<div class="task dept-${esc(r.department)} ${esc(t.status)}" data-id="${esc(t.id)}">
    <div class="tid">${esc(t.id)}${t.attempts > 1 ? ` · attempt ${t.attempts}` : ""}</div>
    <div class="ttl">${esc(t.title)}</div>
    <span class="role-tag">${esc(r.title)}</span>
    ${t.note ? `<div class="note">${esc(t.note)}</div>` : ""}</div>`;
}

function taskDialog(id) {
  const t = app.session.tasks.find((x) => x.id === id);
  if (!t) return;
  const r = roleInfo(t.role);
  openModal(`<h2>${esc(t.id)} · ${esc(t.title)}</h2>
    <p><span class="role-tag">${esc(r.title)}</span> <span class="muted">${esc(r.department)} · ${esc(t.status)} · milestone ${esc(t.milestone)}${t.deps.length ? ` · depends on ${esc(t.deps.join(", "))}` : ""}</span></p>
    <h4>Brief</h4><div class="md">${md(t.brief)}</div>
    ${t.note ? `<h4>Note</h4><p>${esc(t.note)}</p>` : ""}
    ${t.report ? `<h4>Latest report</h4><pre class="report">${esc(t.report)}</pre>` : ""}
    <div class="modal-actions"><button class="btn" data-close>Close</button></div>`);
}

function renderTeam() {
  if (!app.roster) return;
  const working = new Map(app.session.tasks.filter((t) => t.status === "in_progress").map((t) => [t.role, t]));
  const counts = {};
  for (const t of app.session.tasks) counts[t.role] = (counts[t.role] ?? 0) + (t.status === "done" ? 1 : 0);
  const deptColor = (d) => `var(--${d.toLowerCase()})`;
  $("#tab-team").innerHTML = `
    <div class="org-cos"><b>Chief of Staff</b> <span class="muted tiny">· ${inClaudeCode() ? "Claude Code" : `${esc(app.session.settings.cosModel)} · effort ${esc(app.session.settings.cosEffort)}`}</span>
      <div class="tiny">Owns the GDD with you, plans production, delegates, reviews every report and runs QA before each milestone gate.</div></div>
    <div class="org">${app.roster.departments
      .map((d) => `<div class="dept" style="border-top-color:${deptColor(d)}"><h3>${esc(d)}</h3>${app.roster.roles
        .filter((r) => r.department === d)
        .map((r) => `<div class="role"><div class="rt">${esc(r.title)} ${working.has(r.id) ? `<span class="working">● working on ${esc(working.get(r.id).id)}</span>` : counts[r.id] ? `<span class="muted tiny">${counts[r.id]} done</span>` : ""}</div>
          <div class="tiny muted">${esc(r.mission)}</div>
          <div class="skills">${r.skills.map((s) => `<span class="skill" title="${esc(s.description)}">${esc(s.name)}</span>`).join("")}</div></div>`)
        .join("")}</div>`)
      .join("")}</div>`;
}

async function renderFiles() {
  const files = await api(`/api/sessions/${app.session.id}/files`);
  const ul = $("#file-list");
  ul.innerHTML = files.length ? "" : `<li class="muted">No files yet</li>`;
  for (const f of files) {
    const li = document.createElement("li");
    li.innerHTML = `<span>${esc(f.path)}</span><span class="muted">${f.bytes < 1024 ? f.bytes + " B" : (f.bytes / 1024).toFixed(1) + " KB"}</span>`;
    li.classList.toggle("active", f.path === app.fileOpen);
    li.addEventListener("click", async () => {
      app.fileOpen = f.path;
      $$("#file-list li").forEach((x) => x.classList.remove("active"));
      li.classList.add("active");
      $("#file-view").classList.remove("muted");
      $("#file-view").textContent = await api(`/api/sessions/${app.session.id}/file?path=${encodeURIComponent(f.path)}`);
    });
    ul.appendChild(li);
  }
}

function gameUrl() {
  return `/play/${app.session.id}/${app.session.playKey}/index.html`;
}

const gameErrors = [];
function renderGameErrors() {
  const box = $("#game-errors");
  box.classList.toggle("hidden", !gameErrors.length);
  if (!gameErrors.length) return;
  box.innerHTML = `<b>The game reported ${gameErrors.length} error(s)</b><ul>${gameErrors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul><button class="btn" id="btn-send-errors">Send to Chief of Staff</button>`;
  $("#btn-send-errors").addEventListener("click", async () => {
    const text = `The game preview shows these runtime errors - please get them fixed:\n${gameErrors.map((e) => `- ${e}`).join("\n")}`;
    try { await api(`/api/sessions/${app.session.id}/message`, { body: { text } }); gameErrors.length = 0; renderGameErrors(); } catch (err) { toast(err.message); }
  });
}
window.addEventListener("message", (e) => {
  if (e.source !== $("#game-frame").contentWindow || e.data?.gameforge !== "error") return;
  if (!gameErrors.includes(e.data.message) && gameErrors.length < 10) gameErrors.push(String(e.data.message));
  renderGameErrors();
});

function loadGame() {
  gameErrors.length = 0;
  renderGameErrors();
  if (host) {
    const id = app.session.id;
    host.gameHtml(id).then((html) => { if (app.session?.id === id) $("#game-frame").srcdoc = html; }).catch((e) => toast(e.message));
    return;
  }
  $("#game-frame").src = gameUrl() + `?t=${Date.now()}`;
  $("#btn-open-game").href = gameUrl();
}

async function loadActivity() {
  $("#activity-log").innerHTML = "";
  const list = await api(`/api/sessions/${app.session.id}/activity`);
  for (const a of list) addActivity(a, false);
}

function addActivity(a, live = true) {
  const li = document.createElement("li");
  li.innerHTML = `<span class="ts">${new Date(a.ts).toLocaleTimeString()}</span><span class="actor">${esc(a.actor)}</span><span class="k-${esc(a.kind)}">${esc(a.text)}</span>`;
  const log = $("#activity-log");
  log.prepend(li);
  while (log.children.length > 500) log.lastChild.remove();
  if (live && a.kind === "report" && app.activeTab === "play") loadGame();
}

// On narrow screens the chat is one of the tabs instead of a side panel.
const narrow = matchMedia("(max-width: 900px)");
narrow.addEventListener("change", () => { if (!narrow.matches && app.activeTab === "chat") setTab("gdd"); });

function setTab(tab) {
  app.activeTab = tab;
  $(".studio-body").dataset.tab = tab;
  $$("#work-tabs .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  $$(".work-panel .tab-body").forEach((b) => b.classList.toggle("hidden", b.id !== `tab-${tab}`));
  if (tab === "files") renderFiles();
  if (tab === "play") loadGame();
  if (tab === "chat") scrollChat();
}
$$("#work-tabs .tab").forEach((t) => t.addEventListener("click", () => setTab(t.dataset.tab)));
$("#btn-reload-game").addEventListener("click", loadGame);
$("#btn-back").addEventListener("click", () => { location.hash = ""; showSessions(); });

$("#chat-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  try {
    await api(`/api/sessions/${app.session.id}/message`, { body: { text } });
    if (app.session.status === "running" || inClaudeCode()) {
      const q = document.createElement("div");
      q.className = "queued";
      q.textContent = inClaudeCode() ? "Noted: Claude Code reads this at its next GameForge step" : "Queued: the CoS will read this at the next safe point";
      $("#chat-log").appendChild(q);
      scrollChat();
    }
  } catch (err) {
    input.value = text;
    toast(err.message);
  }
});
$("#chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("#chat-form").requestSubmit();
  }
});

$("#btn-pause").addEventListener("click", async () => {
  const s = app.session;
  const btn = $("#btn-pause");
  btn.disabled = true;
  try {
    if (s.status === "running") {
      btn.textContent = "Pausing…";
      await api(`/api/sessions/${s.id}/pause`, { body: {} });
    } else await api(`/api/sessions/${s.id}/resume`, { body: {} });
  } catch (err) { toast(err.message); }
  btn.disabled = false;
});

// ===================================================================== settings + EMERGENCY CHECKPOINT
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MODELS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-2"];
const opt = (list, v) => list.map((x) => `<option ${x === v ? "selected" : ""}>${x}</option>`).join("");

function emergencyBlock() {
  return `<div class="danger-zone">
    <h3>Emergency checkpoint</h3>
    <p class="tiny muted">Need to restart your computer or update the app? This stops every agent at a safe point, re-queues unfinished tasks, writes all progress to disk and snapshots each live session's project. Then it's safe to close GameForge; press Resume on a session when you're back.</p>
    <button class="btn emergency" id="btn-emergency">🛟 EMERGENCY CHECKPOINT</button>
    <ul class="cp-list" id="cp-list"></ul>
  </div>`;
}

$("#btn-global-settings").addEventListener("click", () => {
  openModal(`<h2>Settings</h2>${apiBlock()}<p class="muted tiny" style="margin-top:18px">Per-session settings (autonomy, budget, models) live in each session's ⚙ menu.</p>${emergencyBlock()}<div class="modal-actions"><button class="btn" data-close>Close</button></div>`);
  wireApiBlock();
  $("#btn-emergency").addEventListener("click", emergencyCheckpoint);
});

// ===================================================================== AI provider hookup
const HOSTED_SPEND = "Runs on your Claude plan, so there is nothing extra to pay. The dollar figure is a rough estimate of the same work at API prices; the budget cap uses it to stop long runs.";
const onPlan = () => app.apiStatus?.mode === "hosted";
function renderApiStatus() {
  const st = app.apiStatus;
  if (!st) return;
  for (const chip of $$(".mode-chip")) {
    chip.className = `mode-chip ${st.mode === "demo" ? "demo" : st.ready ? "ok" : "off"}`;
    chip.textContent = st.mode === "demo" ? "Demo mode" : st.hosted && !st.ready ? "○ Claude not available here" : st.ready ? `● ${st.label}` : st.mode === "claude" ? "○ Claude not connected" : "○ AI provider not set up";
  }
  $("#connect-card")?.classList.toggle("hidden", st.ready || !!host);
  document.body.classList.toggle("mode-mcp", st.mode === "mcp");
  renderClaudeCodeBanner();
}

const inClaudeCode = () => app.apiStatus?.mode === "mcp";

// In Claude Code mode the conversation happens there; this window is the dashboard.
function renderClaudeCodeBanner() {
  const box = $("#cc-banner");
  box.classList.toggle("hidden", !inClaudeCode());
  $("#chat-input").placeholder = inClaudeCode()
    ? "Leave a note for your Chief of Staff… (read at its next step)"
    : "Talk to your Chief of Staff…  (Enter to send, Shift+Enter for a new line)";
  if (inClaudeCode() && app.session)
    box.innerHTML = `<b>Your Chief of Staff is in Claude Code.</b> Run <code>npm run claude</code> in the GameForge folder and say: <code>Open "${esc(app.session.title)}"</code>. You can approve gates here or there.`;
}

function apiBlock() {
  return apiBlockHtml(app.apiStatus);
}

function keySourceText(st) {
  return st.keySource === "app" ? `Saved in GameForge (${esc(st.keyHint)})` : st.keySource === "env" ? `From the ANTHROPIC_API_KEY environment variable (${esc(st.keyHint)})` : "No key yet";
}

function presetOf(st, id) {
  return st.presets.find((p) => p.id === id) ?? st.presets[st.presets.length - 1];
}

function openaiFields(st, presetId) {
  const o = st.openai, p = presetOf(st, presetId);
  const same = presetId === o.preset;
  const keyNote = same && o.keyHint ? `Saved (${esc(o.keyHint)})` : p.needsKey ? "Required" : "Optional for local servers";
  return `
    <label>Provider<select id="oai-preset">${st.presets.map((x) => `<option value="${x.id}" ${x.id === presetId ? "selected" : ""}>${esc(x.label)}</option>`).join("")}</select></label>
    ${p.hint ? `<p class="tiny muted">${esc(p.hint)}</p>` : ""}
    <label>Base URL<input id="oai-base" spellcheck="false" value="${esc(same ? o.baseUrl : p.baseUrl)}" placeholder="https://…/v1" /></label>
    <label>API key <span class="tiny muted">· ${keyNote}</span>
      <input id="oai-key" type="password" autocomplete="off" spellcheck="false" placeholder="${same && o.keyHint ? "Paste a new key to replace the current one" : "Paste your key"}" /></label>
    ${p.keyUrl ? `<p class="tiny muted">Get a key: <a href="${esc(p.keyUrl)}" target="_blank" rel="noopener">${esc(p.keyUrl.replace(/^https:\/\//, ""))}</a></p>` : ""}
    <div class="row">
      <label>Chief of Staff model<input id="oai-cos" list="oai-models" spellcheck="false" value="${esc(same ? o.cosModel : "")}" placeholder="Load models, then pick one" /></label>
      <label>Specialist model<input id="oai-agent" list="oai-models" spellcheck="false" value="${esc(same ? o.agentModel : "")}" placeholder="Can be a cheaper model" /></label>
    </div>
    <datalist id="oai-models"></datalist>
    <div class="row">
      <label>Input price ($ / 1M tokens)<input id="oai-pin" type="number" min="0" step="0.01" value="${same ? o.priceIn : 0}" /></label>
      <label>Output price ($ / 1M tokens)<input id="oai-pout" type="number" min="0" step="0.01" value="${same ? o.priceOut : 0}" /></label>
    </div>
    <p class="tiny muted">Prices let each session's budget cap track spend. Leave them at 0 and spend isn't counted.</p>
    <div class="row-btns">
      <button class="btn primary" id="btn-oai-save">Save &amp; use</button>
      <button class="btn" id="btn-oai-models">Load models</button>
      ${same && o.keyHint ? `<button class="btn ghost" id="btn-oai-clear">Remove saved key</button>` : ""}
    </div>`;
}

function apiBlockHtml(st) {
  const choice = (value, title, text) =>
    `<label class="choice"><input type="radio" name="api-mode" value="${value}" ${st.mode === value ? "checked" : ""} ${st.demoForced && value !== "demo" ? "disabled" : ""} /><span><b>${title}</b><small>${text}</small></span></label>`;
  if (st.hosted) return `<div class="api-block">
    <h3>Who runs the agents</h3>
    <div class="mode-switch">
      ${choice("hosted", "Your Claude plan", "Real agents. Claude asks you once for permission, then uses your plan's limits.")}
      ${choice("demo", "Demo", "Scripted agents build a small sample game. Uses nothing.")}
    </div>
    <p id="api-msg" class="tiny"></p>
    <p class="tiny muted">${st.saved ? "Your games are saved in this browser only. Download a project to keep a copy or move it." : "This page can't save here: your games are lost when you close it. Download anything you want to keep."} The version you run on your computer also supports Claude Code, API keys and OpenAI-compatible providers.</p>
  </div>`;
  return `<div class="api-block">
    <h3>AI provider</h3>
    <div class="mode-switch">
      ${choice("mcp", "Claude Code (Pro/Max)", "Uses your Claude plan's limits. No API key. You chat in Claude Code.")}
      ${choice("claude", "Claude API", "Real agents on your Claude API key, all in this window.")}
      ${choice("openai", "OpenAI-compatible", "OpenCode, OpenRouter, OpenAI, Ollama, LM Studio…")}
      ${choice("demo", "Demo", "Scripted agents, no API calls, no cost.")}
    </div>
    ${st.demoForced ? `<p class="tiny warn-text">GameForge was started with --demo. Restart it without --demo to use a real AI provider.</p>` : ""}
    <div id="api-mcp-area" class="${st.mode === "mcp" ? "" : "hidden"}">
      <ol class="steps">
        <li>Install <a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noopener">Claude Code</a> and sign in with your Claude account (one time).</li>
        <li>In a second terminal, in the GameForge folder, run <code>npm run claude</code>.</li>
        <li>The first time, trust the folder and approve the <b>gameforge</b> server when asked. Then say what you want to make.</li>
      </ol>
      <p class="tiny" id="mcp-seen"></p>
      <p class="tiny muted">Agents share your plan's normal usage limits, and a team uses them quickly. If you hit a limit, progress is saved; open the session again later. GameForge never sees your Claude sign-in.</p>
    </div>
    <div id="api-claude-area" class="${st.mode === "claude" ? "" : "hidden"}">
      <label>Claude API key <span class="tiny muted" id="api-source">· ${keySourceText(st)}</span>
        <input id="api-key" type="password" autocomplete="off" spellcheck="false" placeholder="${st.keyHint ? "Paste a new key to replace the current one" : "sk-ant-api03-…"}" /></label>
      <div class="row-btns">
        <button class="btn primary" id="btn-key-save">Save key</button>
        <button class="btn" id="btn-key-test">Test connection</button>
        ${st.keySource === "app" ? `<button class="btn ghost" id="btn-key-clear">Remove saved key</button>` : ""}
      </div>
      <p class="tiny muted">Get a key in the Claude Console: <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">platform.claude.com → API keys</a>.</p>
    </div>
    <div id="api-openai-area" class="${st.mode === "openai" ? "" : "hidden"}">${openaiFields(st, st.openai.preset)}</div>
    <p id="api-msg" class="tiny"></p>
    <p class="tiny muted">Keys are stored only in <code>data/app-settings.json</code> on this computer and are never shown again in the app.</p>
  </div>`;
}

function wireApiBlock() {
  const msg = (text, ok) => { const el = $("#api-msg"); el.textContent = text; el.className = `tiny ${ok ? "ok-text" : "warn-text"}`; };
  const refresh = (st) => {
    app.apiStatus = st;
    renderApiStatus();
    const src = $("#api-source");
    if (src) src.textContent = `· ${keySourceText(st)}`;
  };
  for (const r of $$('input[name="api-mode"]')) r.addEventListener("change", async () => {
    $("#api-mcp-area")?.classList.toggle("hidden", r.value !== "mcp");
    $("#api-claude-area")?.classList.toggle("hidden", r.value !== "claude");
    $("#api-openai-area")?.classList.toggle("hidden", r.value !== "openai");
    msg("", true);
    try {
      refresh(await api("/api/api-settings", { method: "PUT", body: { mode: r.value } }));
      if (r.value === "openai" && !app.apiStatus.ready) msg("Pick a provider, paste its key, load its models and choose one, then press Save & use.", true);
    } catch (err) { toast(err.message); }
  });

  if (host) return;

  // ----- Claude Code
  const showSeen = async () => {
    const el = $("#mcp-seen");
    if (!el) return clearInterval(timer);
    const { lastSeen } = await api("/api/mcp-status").catch(() => ({}));
    el.textContent = lastSeen ? `● Claude Code last connected at ${new Date(lastSeen).toLocaleTimeString()}` : "○ Waiting for Claude Code to connect…";
    el.className = `tiny ${lastSeen ? "ok-text" : "muted"}`;
  };
  const timer = setInterval(showSeen, 3000);
  showSeen();

  // ----- Claude API
  $("#btn-key-save")?.addEventListener("click", async () => {
    const key = $("#api-key").value.trim();
    if (!key) return msg("Paste your API key first.", false);
    msg("Checking the key…", true);
    const t = await api("/api/api-settings/test", { body: { apiKey: key } }).catch((e) => ({ ok: false, message: e.message }));
    if (!t.ok) return msg(t.message, false);
    try {
      refresh(await api("/api/api-settings", { method: "PUT", body: { apiKey: key, mode: "claude" } }));
      $("#api-key").value = "";
      msg(`Saved. ${t.message}`, true);
    } catch (err) { msg(err.message, false); }
  });
  $("#btn-key-test")?.addEventListener("click", async () => {
    const key = $("#api-key").value.trim();
    msg("Testing…", true);
    const t = await api("/api/api-settings/test", { body: key ? { apiKey: key } : {} }).catch((e) => ({ ok: false, message: e.message }));
    msg(t.message, t.ok);
  });
  $("#btn-key-clear")?.addEventListener("click", async () => {
    if (!(await ask("Remove the saved Claude API key from this computer?", "Remove key"))) return;
    refresh(await api("/api/api-settings", { method: "PUT", body: { clearKey: true } }));
    openApiSettings();
  });

  // ----- OpenAI-compatible
  wireOpenAI(msg, refresh);
}

function wireOpenAI(msg, refresh) {
  const form = () => ({
    preset: $("#oai-preset").value,
    baseUrl: $("#oai-base").value.trim(),
    apiKey: $("#oai-key").value.trim() || undefined,
    cosModel: $("#oai-cos").value.trim(),
    agentModel: $("#oai-agent").value.trim(),
    priceIn: Number($("#oai-pin").value) || 0,
    priceOut: Number($("#oai-pout").value) || 0,
  });
  const fillModels = (models) => {
    $("#oai-models").innerHTML = models.map((m) => `<option value="${esc(m)}"></option>`).join("");
    if (models.length && !$("#oai-cos").value) $("#oai-cos").value = models[0];
    if (models.length && !$("#oai-agent").value) $("#oai-agent").value = $("#oai-cos").value;
  };
  $("#oai-preset").addEventListener("change", () => {
    $("#api-openai-area").innerHTML = openaiFields(app.apiStatus, $("#oai-preset").value);
    msg("", true);
    wireOpenAI(msg, refresh);
  });
  $("#btn-oai-models").addEventListener("click", async () => {
    msg("Connecting…", true);
    const { cosModel, agentModel, ...rest } = form();
    const r = await api("/api/api-settings/openai-models", { body: rest }).catch((e) => ({ ok: false, models: [], message: e.message }));
    fillModels(r.models);
    msg(r.models.length ? `${r.message} Pick models above (start typing to filter).` : r.message, r.models.length > 0);
  });
  $("#btn-oai-save").addEventListener("click", async () => {
    const f = form();
    if (!f.cosModel || !f.agentModel) return msg("Choose a Chief of Staff model and a specialist model (Load models lists them).", false);
    msg("Checking the connection…", true);
    const r = await api("/api/api-settings/openai-models", { body: f }).catch((e) => ({ ok: false, models: [], message: e.message }));
    // A server with no model list (some local servers) is fine; a failed connection isn't.
    if (!r.ok && !(r.models.length === 0 && /Connected/.test(r.message))) return msg(r.message, false);
    try {
      refresh(await api("/api/api-settings", { method: "PUT", body: { mode: "openai", openai: f } }));
      $("#oai-key").value = "";
      msg(`Saved. Agents now run on ${f.cosModel}${f.agentModel !== f.cosModel ? ` (specialists: ${f.agentModel})` : ""}.`, true);
    } catch (err) { msg(err.message, false); }
  });
  $("#btn-oai-clear")?.addEventListener("click", async () => {
    if (!(await ask("Remove the saved key for this provider from this computer?", "Remove key"))) return;
    refresh(await api("/api/api-settings", { method: "PUT", body: { openai: { clearKey: true } } }));
    openApiSettings();
  });
}

function openApiSettings() {
  openModal(`<h2>Settings</h2>${apiBlock()}<div class="modal-actions"><button class="btn" data-close>Done</button></div>`);
  wireApiBlock();
}
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-api]")) openApiSettings();
});
for (const b of $$(".try-demo")) b.addEventListener("click", async () => {
  try {
    app.apiStatus = await api("/api/api-settings", { method: "PUT", body: { mode: "demo" } });
    renderApiStatus();
    if (host) { $("#hosted-card").classList.add("hidden"); newSessionDialog(); }
  } catch (err) { toast(err.message); }
});

$("#btn-settings").addEventListener("click", async () => {
  const s = app.session, st = s.settings;
  openModal(`<h2>Session settings</h2>
    <form id="settings-form">
      <label>Title<input name="title" value="${esc(s.title)}" maxlength="80" /></label>
      <label>Autonomy<select name="autonomy">
        <option value="supervised" ${st.autonomy === "supervised" ? "selected" : ""}>Supervised: approve every delegation round</option>
        <option value="semi" ${st.autonomy === "semi" ? "selected" : ""}>Semi-autonomous: approve GDD, plan, milestones</option>
        <option value="full" ${st.autonomy === "full" ? "selected" : ""}>Full autonomy: auto-approve gates</option></select></label>
      <div class="row">
        <label>Budget cap (USD)<input name="budgetUsd" type="number" min="0" step="1" value="${st.budgetUsd}" /></label>
        <label>Parallel agents<input name="maxParallelAgents" type="number" min="1" max="6" value="${st.maxParallelAgents}" /></label>
      </div>
      <div class="row">
        <label>Chief of Staff model<select name="cosModel">${opt(MODELS, st.cosModel)}</select></label>
        <label>CoS effort<select name="cosEffort">${opt(EFFORTS, st.cosEffort)}</select></label>
      </div>
      <div class="row">
        <label>Specialist model<select name="agentModel">${opt(MODELS, st.agentModel)}</select></label>
        <label>Specialist effort<select name="agentEffort">${opt(EFFORTS, st.agentEffort)}</select></label>
      </div>
      <p class="tiny muted">${host ? `${esc(HOSTED_SPEND)} Effort above high runs as high here.` : app.apiStatus.mode === "openai" ? `<b>These model choices are not used right now:</b> agents run on ${esc(app.apiStatus.label)} (<a href="#" data-open-api>change</a>).` : app.apiStatus.mode === "mcp" ? `<b>Budget, model and effort are not used right now:</b> Claude Code decides them (<a href="#" data-open-api>change</a>).` : `Models run on your Claude API key (<a href="#" data-open-api>${app.apiStatus.mode === "demo" ? "currently Demo mode" : "change"}</a>).`}${host ? "" : " Claude Opus 5.6 needs your organization to have 30-day data retention; if a request is refused for that, pick another model."}</p>
      <p class="tiny muted">${onPlan() ? "Estimated so far" : "Spent so far"}: $${s.usage.costUsd.toFixed(2)} over ${s.usage.calls} model calls (${(s.usage.inputTokens / 1000).toFixed(0)}k in / ${(s.usage.outputTokens / 1000).toFixed(0)}k out, ${(s.usage.cacheReadTokens / 1000).toFixed(0)}k cached).</p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary" type="submit">Save</button></div>
    </form>
    ${emergencyBlock()}`);
  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api(`/api/sessions/${s.id}/settings`, {
        method: "PATCH",
        body: { title: f.title.value, autonomy: f.autonomy.value, budgetUsd: Number(f.budgetUsd.value), maxParallelAgents: Number(f.maxParallelAgents.value), cosModel: f.cosModel.value, cosEffort: f.cosEffort.value, agentModel: f.agentModel.value, agentEffort: f.agentEffort.value },
      });
      closeModal();
    } catch (err) { toast(err.message); }
  });
  $("#btn-emergency").addEventListener("click", emergencyCheckpoint);
  const cps = await api(`/api/sessions/${s.id}/checkpoints`).catch(() => []);
  $("#cp-list").innerHTML = cps.length ? cps.map((c) => `<li>${new Date(c.at).toLocaleString()} · ${c.files} files · ${esc(c.phase)}${c.wasRunning ? " · was running" : ""}</li>`).join("") : "<li>No checkpoints yet</li>";
});

async function emergencyCheckpoint() {
  closeModal();
  const ov = $("#safe-overlay");
  ov.classList.remove("hidden");
  $(".safe-card").classList.remove("done");
  $("#safe-title").textContent = "Checkpointing…";
  $("#safe-body").textContent = "Stopping every agent at a safe point and writing everything to disk.";
  $("#safe-close").classList.add("hidden");
  try {
    const r = await api("/api/emergency-checkpoint", { body: {} });
    $(".safe-card").classList.add("done");
    $("#safe-title").textContent = "✅ Safe to close";
    $("#safe-body").innerHTML = `<p>All progress is saved (${r.ms} ms).</p>${
      r.sessions.length ? `<ul>${r.sessions.map((s) => `<li><b>${esc(s.title)}</b> · ${s.files} files snapshotted${s.wasRunning ? " · stopped mid-work, will resume" : ""}</li>`).join("")}</ul>` : "<p>No sessions were open; everything was already on disk.</p>"
    }<p>You can restart now. When you're back, open a session and press <b>Resume</b>.</p>`;
  } catch (err) {
    $("#safe-title").textContent = "Checkpoint failed";
    $("#safe-body").textContent = err.message;
  }
  $("#safe-close").classList.remove("hidden");
}
$("#safe-close").addEventListener("click", () => $("#safe-overlay").classList.add("hidden"));

// ===================================================================== modal
function openModal(html) {
  $("#modal-card").innerHTML = html;
  $("#modal").classList.remove("hidden");
  $$("[data-close]", $("#modal-card")).forEach((b) => b.addEventListener("click", closeModal));
}
function closeModal() {
  $("#modal").classList.add("hidden");
  $("#modal-card").innerHTML = "";
}
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

// ===================================================================== dev live reload
// Only active under `npm run dev`. CSS edits are swapped in place; other UI edits
// reload the page; a server restart (backend edit) reloads once it is back up.
function startDevReload() {
  if (window.__gfDev) return;
  window.__gfDev = true;
  const badge = document.createElement("div");
  badge.className = "dev-badge";
  document.body.appendChild(badge);
  const set = (text, cls) => { badge.textContent = text; badge.className = `dev-badge ${cls}`; };
  let bootId = null;
  const es = new EventSource("/__dev/events");
  es.addEventListener("hello", (e) => {
    const id = JSON.parse(e.data).bootId;
    if (bootId && bootId !== id) return location.reload();
    bootId = id;
    set("⚡ live reload", "ok");
  });
  es.addEventListener("change", (e) => {
    const { kind } = JSON.parse(e.data);
    if (kind !== "css") return location.reload();
    for (const link of $$('link[rel="stylesheet"]')) link.href = link.href.split("?")[0] + "?v=" + Date.now();
    set("⚡ CSS updated", "ok");
    setTimeout(() => set("⚡ live reload", "ok"), 1200);
  });
  es.onerror = () => set("⟳ server restarting…", "wait");
}

// ===================================================================== one-page web version
if (host) {
  document.body.classList.add("hosted");
  addEventListener("gf-toast", (e) => toast(e.detail));
  addEventListener("gf-status", (e) => { app.apiStatus = e.detail; renderApiStatus(); });
  $("#btn-download-project").addEventListener("click", () => host.downloadProject(app.session.id).catch((e) => toast(e.message)));
  // A new version reloads the page: come back to the same session, with the unsent message.
  const hot = window.claude?.hot;
  hot?.snapshot?.(() => ({ hash: location.hash, draft: $("#chat-input").value }));
  if (hot?.data?.hash && !location.hash) location.hash = hot.data.hash;
  if (hot?.data?.draft) $("#chat-input").value = hot.data.draft;
}
if (narrow.matches) app.activeTab = "chat";

// ===================================================================== boot
async function boot() {
  const me = await api("/api/me");
  app.apiStatus = me.api;
  renderApiStatus();
  if (me.dev) startDevReload();
  const m = location.hash.match(/^#(?:\/s\/|s-)([a-z0-9-]+)/);
  if (m) {
    try { return await openSession(m[1]); } catch { location.hash = ""; }
  }
  showSessions();
}
boot();
