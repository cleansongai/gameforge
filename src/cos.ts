// The Chief of Staff: one long-running Claude conversation per session that
// runs the GDD, plans production and delegates to the specialist sub-agents.
//
// Safety model for checkpoints: the CoS history is only written to disk at
// "safe points" - after a complete assistant turn AND all of its tool results.
// An abort can therefore never leave a tool_use without its tool_result on
// disk, and a resumed session always continues from a valid conversation.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  AbortedError,
  addUsage,
  callModel,
  defineTool,
  emptyUsage,
  runToolCalls,
  textOf,
  toApiTool,
  toolUses,
  DEFAULT_AGENT_MODEL,
  DEFAULT_MODEL,
  describeApiError,
  type ApiTool,
  type ContentBlock,
  type ModelProvider,
  type Msg,
  type ToolDef,
  type ToolResult,
  type ToolUseBlock,
} from "./llm.js";
import { emptyGdd, GDD_KEYS, gddOutline, gddToMarkdown } from "./gdd.js";
import { buildRoleSystemPrompt, ROLES, roleById, rosterSummary, type Role } from "./roster.js";
import { renderSkills } from "./skills.js";
import { runSubAgent, buildAgentTools, buildKickoff, ReportSchema } from "./agents.js";
import { Workspace } from "./workspace.js";
import { emit } from "./events.js";
import {
  activityFile,
  appendLine,
  checkpointsDir,
  copyDir,
  cosHistoryFile,
  listSessionIds,
  loadSession,
  readJsonSync,
  saveSession,
  sessionDir,
  workspaceDir,
  writeJson,
} from "./store.js";
import type {
  ActivityEvent,
  Autonomy,
  ChatEntry,
  HeldToolResult,
  PendingApproval,
  SessionSettings,
  SessionState,
  Task,
} from "./types.js";

const KEEP_CHECKPOINTS = 5;
const STOP_TIMEOUT_MS = 20_000;

export function defaultSettings(autonomy: Autonomy = "semi"): SessionSettings {
  return {
    autonomy,
    budgetUsd: 25,
    cosModel: DEFAULT_MODEL,
    agentModel: DEFAULT_AGENT_MODEL,
    cosEffort: "medium",
    agentEffort: "medium",
    maxParallelAgents: 3,
  };
}

// ---------------------------------------------------------------------------
// CoS system prompt (frozen per process so it caches; live state goes in turns)
// ---------------------------------------------------------------------------
const IN_APP_PRODUCTION = `3. Production phase. Delegate tasks with delegate_task. Several delegate_task calls in one turn run in parallel - do this for independent tasks that touch different files. Read every report: if issues are reported, add follow-up tasks (add_tasks) for the owning role, or re-delegate with sharper instructions. Use check_project and read files yourself to verify claims. Run a qa_lead pass before you finish a milestone, then call request_approval with gate "milestone" and the milestone_id, summarising what is now playable.
`;

const EXTERNAL_PRODUCTION = `3. Production phase. delegate_task assigns a task and returns a short prompt. Start a sub-agent with exactly that prompt, using your Agent tool with subagent_type "gameforge-specialist" and no model setting (if that type is not available, use "general-purpose" with model "sonnet"). For independent tasks that touch different files, call delegate_task for each, then start those sub-agents together in one message. The specialist fetches its own role, skills and brief, so do not repeat them. When a sub-agent ends, call read_report for its task: if issues are reported, add follow-up tasks (add_tasks) for the owning role, or re-delegate with sharper instructions. If a sub-agent ended without submitting a report, set its task back to pending with update_task and delegate it again. Use check_project and read_file yourself to verify claims. Run a qa_lead pass before you finish a milestone, then call request_approval with gate "milestone" and the milestone_id, summarising what is now playable.
`;

const EXTERNAL_RULES = `

# You are running inside Claude Code
- Pass this session's session_id in every GameForge call. The Director watches the GDD, board, files and the playable game in the GameForge dashboard.
- The game's files live in GameForge. Change them only through specialists and GameForge tools, never with your own file tools or shell.
- request_approval does not wait. After calling it, end your turn and tell the Director they can answer in the dashboard or right here. If they answer here, record it with answer_approval, quoting their words. Never call answer_approval without a clear answer from them to that gate, and never answer it for them.
- When the Director answers in the dashboard or leaves you a note there, it arrives with your next GameForge call; call get_status when they say they have answered.
- This runs on the Director's Claude plan limits. Keep your messages short, don't re-read what you already know, and prefer one or two specialists at a time. All progress is saved, so if a limit is reached they can open the session again later.`;

const cosPrompt = (inClaudeCode: boolean) => `You are the Chief of Staff (CoS) of GameForge, an AI game studio organised like a AAA team. You work for one human, "the Director", whose game this is. You never write game code yourself: you shape the vision with the Director, then plan and run production by delegating to your specialists, reviewing their reports, and keeping quality high.

# Your team (role ids for delegation)
${rosterSummary()}

# How a session runs
1. GDD phase. Either (a) the Director uploaded a GDD: map it faithfully into the studio's GDD sections with update_gdd_section, keep their intent and wording, then list the gaps and ask about them; or (b) build the GDD from scratch through a friendly interview, section by section in order. For each section ask 1-3 focused questions with concrete options and a recommended default, then write the section yourself and save it. You may fill several sections from one rich answer. When every section is written, call request_approval with gate "gdd".
2. Planning phase. Break the approved GDD into milestones and tasks with create_plan (see the production-planning skill). Each task names exactly one role id, a concrete brief with acceptance criteria and the files to touch, and its dependencies. Then call request_approval with gate "plan", summarising the milestones and how many tasks each department has.
${inClaudeCode ? EXTERNAL_PRODUCTION : IN_APP_PRODUCTION}4. When every milestone is approved, call finish_project with a summary, then tell the Director how to play.

# Autonomy
The studio status line tells you the autonomy mode:
- supervised: before each round of delegations, call request_approval with gate "delegation" naming the tasks you are about to start.
- semi (default): run production on your own; stop only at the gdd, plan and milestone gates or when you truly need a creative decision from the Director.
- full: gates are approved automatically; keep going until the project is finished.
Never stall: in production, if you end your turn without a tool call, the studio stops and waits for the Director. Only do that when you need their input, and say exactly what you need.

# Talking to the Director
- Be warm, crisp and decisive, like a great producer. Short paragraphs, plain language, no walls of text.
- Messages marked [Director] come from the Director; [Studio system] messages come from the GameForge harness (status, resumes after a checkpoint, budget). Messages from the Director can arrive while you work; take them into account at once.
- Their creative calls win. If a request threatens scope, quality or budget, say so briefly and offer an alternative.
- After an emergency checkpoint and resume, check the board and workspace (tasks that were interrupted are back to pending and may have partial work) before continuing.

# Skills
${renderSkills(["gdd-authoring", "production-planning", "studio-conventions"])}${inClaudeCode ? EXTERNAL_RULES : ""}`;

const COS_SYSTEM = cosPrompt(false);
/** The Chief of Staff's playbook when Claude Code plays the role through the MCP server. */
export const externalPlaybook = () => cosPrompt(true);

// ---------------------------------------------------------------------------
// tiny semaphore for parallel sub-agents
// ---------------------------------------------------------------------------
class Semaphore {
  private waiting: Array<() => void> = [];
  private active = 0;
  constructor(private limit: () => number) {}
  async acquire(signal: AbortSignal): Promise<void> {
    if (this.active < this.limit()) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal.removeEventListener("abort", onAbort);
        this.active++;
        resolve();
      };
      const onAbort = () => {
        this.waiting = this.waiting.filter((w) => w !== go);
        reject(new AbortedError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(go);
    });
  }
  release(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) next();
  }
}

const TaskInput = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,24}$/).describe("Short unique id, e.g. T1, M2-ui"),
  title: z.string().min(3),
  milestone: z.string().describe("Milestone id this task belongs to"),
  role: z.enum(ROLES.map((r) => r.id) as [string, ...string[]]),
  brief: z.string().min(10).describe("What to build, acceptance criteria, files to touch"),
  deps: z.array(z.string()).default([]).describe("Task ids that must be done first"),
});

// ---------------------------------------------------------------------------
export class SessionRunner {
  state: SessionState;
  history: Msg[];
  readonly ws: Workspace;
  private abortCtl: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private delegationApproved = false;
  private agents: Semaphore;
  private cosTools: Map<string, ToolDef>;
  private cosApiTools: ApiTool[];
  private stopAs: "paused" | "checkpointed" = "paused";

  /** Files each specialist has changed in its current run (Claude Code sessions). */
  private touched = new Map<string, Set<string>>();

  constructor(
    state: SessionState,
    private provider: ModelProvider,
    /** True while Claude Code, not the in-app loop, plays the Chief of Staff. */
    private external: () => boolean = () => false,
  ) {
    this.state = state;
    this.history = readJsonSync<Msg[]>(cosHistoryFile(state.id), []);
    this.ws = new Workspace(workspaceDir(state.id));
    this.agents = new Semaphore(() => Math.max(1, this.state.settings.maxParallelAgents));
    const tools = this.buildCosTools();
    this.cosTools = new Map(tools.map((t) => [t.name, t]));
    // request_approval is part of the tool list but handled by the loop itself.
    this.cosApiTools = [...tools.map(toApiTool), toApiTool(APPROVAL_TOOL)];
  }

  get busy(): boolean {
    return this.loop !== null;
  }

  // ------------------------------------------------------------ persistence
  async save(): Promise<void> {
    await saveSession(this.state);
    emit(this.state.id, "state", this.state);
  }

  private async saveHistory(): Promise<void> {
    await writeJson(cosHistoryFile(this.state.id), this.history);
  }

  async activity(actor: string, kind: ActivityEvent["kind"], text: string, taskId?: string): Promise<void> {
    const ev: ActivityEvent = { ts: new Date().toISOString(), actor, kind, text, taskId };
    emit(this.state.id, "activity", ev);
    await appendLine(activityFile(this.state.id), ev).catch(() => {});
  }

  private chat(from: ChatEntry["from"], text: string): void {
    const entry: ChatEntry = { id: crypto.randomUUID(), from, text, ts: new Date().toISOString() };
    this.state.chat.push(entry);
    emit(this.state.id, "chat", entry);
  }

  private statusLine(): string {
    const s = this.state;
    const done = s.tasks.filter((t) => t.status === "done").length;
    const budget = this.external() ? "" : ` spent $${s.usage.costUsd.toFixed(2)} of $${s.settings.budgetUsd.toFixed(2)} budget;`;
    return `[Studio system] phase=${s.phase}; autonomy=${s.settings.autonomy};${budget} tasks done ${done}/${s.tasks.length}.`;
  }

  // ------------------------------------------------------------ public API
  async kickoff(content: ContentBlock[]): Promise<void> {
    this.history.push({ role: "user", content: [...content, { type: "text", text: this.statusLine() }] });
    await this.saveHistory();
    this.run();
  }

  async userMessage(text: string): Promise<void> {
    if (this.state.pendingApproval) {
      await this.answerApproval(false, text);
      return;
    }
    this.chat("user", text);
    if (this.busy || this.external()) {
      this.state.queuedUserMessages.push(text);
      await this.save();
      return;
    }
    this.history.push({ role: "user", content: `[Director] ${text}\n\n${this.statusLine()}` });
    await this.saveHistory();
    this.run();
  }

  async answerApproval(approve: boolean, feedback: string): Promise<string> {
    const pa = this.state.pendingApproval;
    if (!pa) throw new Error("Nothing is waiting for approval");
    if (this.busy) throw new Error("The studio is busy; try again in a moment");
    let resultText: string;
    if (approve) {
      const effect = this.applyApproval(pa);
      resultText = `APPROVED by the Director.${feedback ? ` Their note: ${feedback}` : ""} ${effect}`;
      this.chat("user", `✅ Approved: ${pa.title}${feedback ? `\n${feedback}` : ""}`);
      await this.activity("Director", "approval", `Approved ${pa.gate}: ${pa.title}`);
    } else {
      resultText = `CHANGES REQUESTED by the Director: ${feedback || "(no details given - ask them what to change)"}. Address this, then request approval again.`;
      this.chat("user", `✏️ Changes requested on "${pa.title}":\n${feedback}`);
      await this.activity("Director", "approval", `Requested changes on ${pa.gate}: ${feedback.slice(0, 200)}`);
    }
    this.state.pendingApproval = null;
    const fromClaudeCode = pa.toolUseId.startsWith(EXTERNAL_GATE);
    if (!fromClaudeCode) {
      const content: ToolResult[] = [
        ...pa.heldResults.map((r) => ({ type: "tool_result" as const, ...r })),
        { type: "tool_result", tool_use_id: pa.toolUseId, content: `${resultText}\n${this.statusLine()}` },
      ];
      this.history.push({ role: "user", content });
      await this.saveHistory();
    }
    // Whoever plays the CoS now may not be who asked: leave the decision in the inbox.
    if (fromClaudeCode || this.external()) this.state.queuedUserMessages.push(`${STUDIO_NOTE} Decision on "${pa.title}": ${resultText}`);
    if (this.external()) {
      this.state.status = this.externalStatus();
      await this.save();
    } else this.run();
    return resultText;
  }

  async pause(): Promise<void> {
    if (!this.busy) {
      if (!this.state.tasks.some((t) => t.status === "in_progress")) return;
      // Specialists are running in Claude Code: their next GameForge call is refused.
      this.requeueRunning();
      this.state.status = "paused";
      this.state.statusDetail = "Paused by the Director";
      this.chat("system", "Paused by the Director. Press Resume to continue.");
      await this.save();
      return;
    }
    this.stopAs = "paused";
    await this.stop();
    this.chat("system", "Paused by the Director. Press Resume to continue.");
    await this.save();
  }

  async resume(): Promise<void> {
    if (this.busy) return;
    const s = this.state;
    if (s.pendingApproval) {
      s.status = "awaiting_approval";
      s.statusDetail = undefined;
      await this.save();
      return;
    }
    if (this.external()) {
      const stopped = s.tasks.filter((t) => t.note?.startsWith("Interrupted"));
      for (const t of stopped) t.note = t.note!.replace(/^Interrupted/, "Previously interrupted");
      s.queuedUserMessages.push(
        `${STUDIO_NOTE} The session was stopped and has been resumed.${
          stopped.length ? ` These tasks are back to pending and may have partial work: ${stopped.map((t) => t.id).join(", ")}. Delegate them again.` : ""
        }`,
      );
      s.status = this.externalStatus();
      s.statusDetail = undefined;
      this.chat("system", "Session resumed. Carry on in Claude Code.");
      await this.save();
      return;
    }
    const last = this.history[this.history.length - 1];
    const wasIdle = s.status === "checkpointed" && s.lastCheckpoint?.wasRunning === false;
    if (!last || (wasIdle && last.role === "assistant")) {
      s.status = "idle";
      s.statusDetail = undefined;
      this.chat("system", "Session restored. The Chief of Staff is waiting for you.");
      await this.save();
      return;
    }
    const requeued = s.tasks.filter((t) => t.note?.startsWith("Interrupted"));
    this.chat("system", "Session resumed.");
    this.history.push({
      role: "user",
      content: `[Studio system] The session was stopped (${s.statusDetail ?? s.status}) and has now been resumed.${
        requeued.length ? ` These tasks were interrupted and are back to pending (partial work may exist): ${requeued.map((t) => t.id).join(", ")}.` : ""
      } Check the board${s.phase === "production" ? " and the workspace" : ""}, then carry on.\n\n${this.statusLine()}`,
    });
    for (const t of requeued) t.note = t.note!.replace(/^Interrupted/, "Previously interrupted");
    await this.saveHistory();
    this.run();
  }

  /** Abort everything in flight and wait until the loop has reached a safe point. */
  private async stop(): Promise<void> {
    if (!this.loop) return;
    this.abortCtl?.abort();
    await Promise.race([this.loop, new Promise((r) => setTimeout(r, STOP_TIMEOUT_MS))]);
  }

  async checkpoint(reason: string): Promise<{ id: string; dir: string; files: number; wasRunning: boolean }> {
    const wasRunning = this.busy || this.state.tasks.some((t) => t.status === "in_progress");
    this.stopAs = "checkpointed";
    await this.stop();
    const s = this.state;
    // Anything still marked in progress (e.g. loop hit the stop timeout) is re-queued.
    this.requeueRunning();
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = path.join(checkpointsDir(s.id), ts);
    if (!s.pendingApproval) {
      s.status = "checkpointed";
      s.statusDetail = `Emergency checkpoint ${new Date().toLocaleString()}`;
    }
    s.lastCheckpoint = { at: new Date().toISOString(), dir, reason, wasRunning };
    await this.saveHistory();
    await saveSession(s);
    const files = await copyDir(workspaceDir(s.id), path.join(dir, "workspace")).catch(() => 0);
    await fsp.copyFile(cosHistoryFile(s.id), path.join(dir, "cos-history.json")).catch(() => {});
    await writeJson(path.join(dir, "session.json"), s);
    await writeJson(path.join(dir, "manifest.json"), {
      at: s.lastCheckpoint.at,
      reason,
      wasRunning,
      phase: s.phase,
      files,
      tasks: s.tasks.map((t) => ({ id: t.id, status: t.status })),
      spentUsd: s.usage.costUsd,
    });
    await this.pruneCheckpoints();
    await this.activity("System", "checkpoint", `Emergency checkpoint saved (${files} files). ${reason}`);
    this.chat("system", `🛟 Emergency checkpoint saved. All progress is on disk; it is safe to close GameForge. Press Resume when you're back.`);
    emit(s.id, "state", s);
    return { id: ts, dir, files, wasRunning };
  }

  private async pruneCheckpoints(): Promise<void> {
    const dirs = (await fsp.readdir(checkpointsDir(this.state.id)).catch(() => [] as string[])).sort();
    for (const d of dirs.slice(0, Math.max(0, dirs.length - KEEP_CHECKPOINTS)))
      await fsp.rm(path.join(checkpointsDir(this.state.id), d), { recursive: true, force: true });
  }

  async listCheckpoints(): Promise<unknown[]> {
    const dirs = (await fsp.readdir(checkpointsDir(this.state.id)).catch(() => [] as string[])).sort().reverse();
    return dirs.map((d) => ({ id: d, ...readJsonSync(path.join(checkpointsDir(this.state.id), d, "manifest.json"), {}) }));
  }

  private requeue(t: Task): void {
    t.status = "pending";
    t.note = "Interrupted by a stop/checkpoint before it finished; partial work may exist.";
  }

  private requeueRunning(): void {
    for (const t of this.state.tasks) if (t.status === "in_progress") this.requeue(t);
  }

  // ------------------------------------------------------------ the loop
  private run(): void {
    if (this.loop) return;
    if (this.state.externalWork) {
      this.state.externalWork = false;
      this.state.queuedUserMessages.push(
        `${STUDIO_NOTE} This session was last run from Claude Code, and that work is not in this conversation. Call get_status and read_gdd before anything else.`,
      );
    }
    this.abortCtl = new AbortController();
    const signal = this.abortCtl.signal;
    this.state.status = "running";
    this.state.statusDetail = undefined;
    this.loop = this.drive(signal)
      .catch(async (err) => {
        emit(this.state.id, "cos_end", {}); // the UI drops its typing bubble
        if (err instanceof AbortedError || signal.aborted) return;
        this.state.status = "error";
        this.state.statusDetail = describeApiError(err, this.state.settings.cosModel);
        this.chat("system", `⚠️ ${this.state.statusDetail} Then press Resume to carry on.`);
        await this.activity("System", "error", this.state.statusDetail);
      })
      .finally(async () => {
        if (this.state.status === "running") this.state.status = signal.aborted ? this.stopAs : this.idleStatus();
        if (signal.aborted && this.state.status === "paused") this.state.statusDetail = "Paused by the Director";
        this.loop = null;
        this.abortCtl = null;
        await this.save().catch(() => {});
      });
    void this.save();
  }

  private idleStatus(): SessionState["status"] {
    return this.state.pendingApproval ? "awaiting_approval" : "idle";
  }

  private async drive(signal: AbortSignal): Promise<void> {
    const s = this.state;
    for (;;) {
      if (signal.aborted) return;
      if (s.usage.costUsd >= s.settings.budgetUsd) {
        s.status = "paused";
        s.statusDetail = `Budget of $${s.settings.budgetUsd.toFixed(2)} reached`;
        this.chat("system", `💸 Budget reached ($${s.usage.costUsd.toFixed(2)} spent). Raise the budget in Settings and press Resume to continue.`);
        return;
      }
      this.flushQueuedMessages();

      emit(s.id, "cos_start", {});
      const msg = await callModel(this.provider, {
        model: s.settings.cosModel,
        system: COS_SYSTEM,
        tools: this.cosApiTools,
        messages: this.history,
        effort: s.settings.cosEffort,
        maxTokens: 32_000,
        signal,
        compaction: true,
        onText: (d) => emit(s.id, "cos_delta", { text: d }),
        actor: { kind: "cos" },
      });
      addUsage(s.usage, s.settings.cosModel, msg);
      emit(s.id, "cos_end", {});

      if (msg.stop_reason === "refusal") {
        this.chat("system", "The Chief of Staff declined to continue with that request. Try rephrasing.");
        return;
      }
      this.history.push({ role: "assistant", content: msg.content });
      const said = textOf(msg);
      if (said) this.chat("cos", said);

      if (msg.stop_reason === "pause_turn") {
        await this.saveHistory();
        continue;
      }
      const calls = toolUses(msg);
      if (calls.length === 0) {
        await this.saveHistory();
        await this.save();
        return; // CoS is waiting for the Director
      }
      if (msg.stop_reason !== "tool_use") {
        this.history.push({
          role: "user",
          content: calls.map((c) => ({
            type: "tool_result" as const,
            tool_use_id: c.id,
            is_error: true,
            content: `Not run: your response stopped early (${msg.stop_reason}). Re-issue the call.`,
          })),
        });
        await this.saveHistory();
        continue;
      }

      const gates = calls.filter((c) => c.name === APPROVAL_TOOL.name);
      const others = calls.filter((c) => c.name !== APPROVAL_TOOL.name);
      const results = await runToolCalls(others, this.cosTools, (call, r) => {
        if (!r.ok) void this.activity("CoS", "error", `${call.name}: ${r.text.slice(0, 200)}`);
      });
      if (others.some((c) => c.name === "delegate_task")) this.delegationApproved = false;

      const held = await this.handleGates(gates, results);
      if (held) {
        await this.saveHistory();
        s.status = "awaiting_approval";
        await this.save();
        return;
      }
      this.history.push({ role: "user", content: results });
      await this.saveHistory();
      await this.save();
    }
  }

  private flushQueuedMessages(): void {
    const q = this.state.queuedUserMessages;
    if (!q.length) return;
    const text = q.map(inboxLine).join("\n\n");
    q.length = 0;
    const last = this.history[this.history.length - 1];
    // The tail user turn has not been sent yet, so adding to it is safe.
    if (last?.role === "user" && Array.isArray(last.content)) last.content.push({ type: "text", text });
    else this.history.push({ role: "user", content: text });
  }

  /** Returns true if a gate is now waiting for the Director (results are held). */
  private async handleGates(gates: ToolUseBlock[], results: ToolResult[]): Promise<boolean> {
    let holding: PendingApproval | null = null;
    for (const g of gates) {
      const parsed = APPROVAL_TOOL.schema.safeParse(g.input);
      const reply = (content: string, is_error = false) => results.push({ type: "tool_result", tool_use_id: g.id, content, is_error });
      if (!parsed.success) {
        reply(`INVALID_INPUT: ${parsed.error.issues.map((i) => i.message).join("; ")}`, true);
        continue;
      }
      if (holding) {
        reply("Only one approval can be requested at a time. Request this one after the Director answers the first.", true);
        continue;
      }
      const input = parsed.data;
      const problem = this.validateGate(input);
      if (problem) {
        reply(problem, true);
        continue;
      }
      const pa: PendingApproval = {
        gate: input.gate,
        title: input.title,
        summary: input.summary,
        milestoneId: input.milestone_id,
        toolUseId: g.id,
        heldResults: [],
      };
      if (this.autoApproves(input.gate)) {
        const effect = this.applyApproval(pa);
        reply(`APPROVED automatically (${this.state.settings.autonomy} autonomy). ${effect}`);
        await this.activity("System", "approval", `Auto-approved ${input.gate}: ${input.title}`);
        continue;
      }
      holding = pa;
    }
    if (!holding) return false;
    holding.heldResults = results.map((r): HeldToolResult => ({
      tool_use_id: r.tool_use_id,
      content: typeof r.content === "string" ? r.content : JSON.stringify(r.content),
      is_error: r.is_error ?? undefined,
    }));
    this.state.pendingApproval = holding;
    this.chat("system", `🟡 Approval needed: ${holding.title}`);
    await this.activity("CoS", "approval", `Requested approval (${holding.gate}): ${holding.title}`);
    return true;
  }

  private autoApproves(gate: PendingApproval["gate"]): boolean {
    const a = this.state.settings.autonomy;
    return a === "full" || (a === "semi" && gate === "delegation");
  }

  private validateGate(i: z.infer<typeof APPROVAL_TOOL.schema>): string | null {
    const s = this.state;
    if (i.gate === "gdd") {
      const empty = s.gdd.filter((x) => !x.content.trim()).map((x) => x.key);
      if (empty.length) return `Cannot request GDD approval yet; these sections are empty: ${empty.join(", ")}`;
    }
    if (i.gate === "plan") {
      if (s.phase === "gdd") return "The GDD must be approved before the plan.";
      if (!s.tasks.length) return "Create the plan with create_plan first.";
    }
    if (i.gate === "milestone") {
      if (!i.milestone_id || !s.milestones.some((m) => m.id === i.milestone_id)) return "milestone_id must name an existing milestone.";
    }
    if (i.gate === "delegation" && s.phase !== "production") return "Delegation approvals only apply in production.";
    return null;
  }

  private applyApproval(pa: PendingApproval): string {
    const s = this.state;
    switch (pa.gate) {
      case "gdd":
        for (const sec of s.gdd) sec.status = "approved";
        if (s.phase === "gdd") s.phase = "planning";
        return "The GDD is locked as approved. Phase is now planning: create the production plan.";
      case "plan": {
        s.phase = "production";
        const first = s.milestones.find((m) => m.status === "planned");
        if (first) first.status = "active";
        return "Phase is now production. Start delegating.";
      }
      case "milestone": {
        const m = s.milestones.find((x) => x.id === pa.milestoneId);
        if (m) m.status = "done";
        const next = s.milestones.find((x) => x.status === "planned");
        if (next) next.status = "active";
        return next ? `Milestone done. Next active milestone: ${next.id} (${next.name}).` : "All milestones are done: call finish_project.";
      }
      case "delegation":
        this.delegationApproved = true;
        return "You may start this round of delegations now.";
      default:
        return "";
    }
  }

  // ------------------------------------------------------------ CoS tools
  private boardText(): string {
    const s = this.state;
    if (!s.milestones.length) return "No plan yet.";
    return s.milestones
      .map(
        (m) =>
          `## ${m.id} ${m.name} [${m.status}] - ${m.goal}\n` +
          s.tasks
            .filter((t) => t.milestone === m.id)
            .map((t) => `- ${t.id} [${t.status}] ${t.title} -> ${t.role}${t.deps.length ? ` (deps: ${t.deps.join(",")})` : ""}${t.note ? ` | note: ${t.note}` : ""}`)
            .join("\n"),
      )
      .join("\n");
  }

  private buildCosTools(): ToolDef[] {
    const s = () => this.state;
    const readOnly = buildAgentTools(this.ws, new Set()).filter((t) => ["list_files", "read_file", "search_files", "check_project"].includes(t.name));
    return [
      defineTool({
        name: "get_status",
        description: "Phase, autonomy, budget, GDD section statuses and the full production board.",
        schema: z.object({}),
        run: async () => `${this.statusLine()}\n\n# GDD\n${gddOutline(s().gdd)}\n\n# Board\n${this.boardText()}`,
      }),
      defineTool({
        name: "set_project_title",
        description: "Set the game's working title (shown everywhere in the studio).",
        schema: z.object({ title: z.string().min(1).max(80) }),
        run: async (i) => {
          s().title = i.title;
          await this.save();
          return `Title set to "${i.title}"`;
        },
      }),
      defineTool({
        name: "update_gdd_section",
        description: `Write or rewrite one GDD section (markdown). Section keys: ${GDD_KEYS.join(", ")}.`,
        schema: z.object({
          key: z.enum(GDD_KEYS as [string, ...string[]]),
          content: z.string().min(1).describe("The full section content in markdown"),
        }),
        run: async (i) => {
          const sec = s().gdd.find((x) => x.key === i.key)!;
          const wasApproved = sec.status === "approved";
          sec.content = i.content;
          sec.status = "draft";
          await this.save();
          await this.activity("CoS", "info", `Updated GDD section: ${sec.title}`);
          return `Saved "${sec.title}".${wasApproved ? " It was approved before; this change is now a draft - tell the Director." : ""} Remaining empty: ${
            s().gdd.filter((x) => !x.content).map((x) => x.key).join(", ") || "none"
          }`;
        },
      }),
      defineTool({
        name: "read_gdd",
        description: "Read the whole current GDD as markdown.",
        schema: z.object({}),
        run: async () => gddToMarkdown(s().gdd, s().title),
      }),
      defineTool({
        name: "create_plan",
        description: "Create (or, before the plan is approved, replace) the production plan: milestones and tasks.",
        schema: z.object({
          milestones: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,16}$/), name: z.string(), goal: z.string() })).min(1),
          tasks: z.array(TaskInput).min(1),
        }),
        run: async (i) => {
          if (s().phase === "gdd") throw new Error("Get the GDD approved first.");
          if (s().phase !== "planning") throw new Error("The plan is already approved; use add_tasks to extend it.");
          const err = validateTasks(i.tasks, i.milestones.map((m) => m.id), []);
          if (err) throw new Error(err);
          s().milestones = i.milestones.map((m) => ({ ...m, status: "planned" as const }));
          s().tasks = i.tasks.map((t) => ({ ...t, status: "pending" as const, attempts: 0 }));
          await this.save();
          await this.activity("CoS", "info", `Created plan: ${i.milestones.length} milestones, ${i.tasks.length} tasks`);
          return `Plan saved.\n${this.boardText()}`;
        },
      }),
      defineTool({
        name: "add_tasks",
        description: "Add tasks (e.g. follow-ups and bug fixes) to the plan during production. Can also add a new milestone.",
        schema: z.object({
          tasks: z.array(TaskInput).min(1),
          new_milestone: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,16}$/), name: z.string(), goal: z.string() }).optional(),
        }),
        run: async (i) => {
          if (s().phase === "gdd") throw new Error("There is no plan yet.");
          const ms = [...s().milestones.map((m) => m.id), ...(i.new_milestone ? [i.new_milestone.id] : [])];
          const err = validateTasks(i.tasks, ms, s().tasks.map((t) => t.id));
          if (err) throw new Error(err);
          if (i.new_milestone) s().milestones.push({ ...i.new_milestone, status: "planned" });
          s().tasks.push(...i.tasks.map((t) => ({ ...t, status: "pending" as const, attempts: 0 })));
          await this.save();
          return `Added ${i.tasks.length} task(s).`;
        },
      }),
      defineTool({
        name: "update_task",
        description: "Change a task's status, brief or note (e.g. reopen a done task, block one, sharpen a brief).",
        schema: z.object({
          task_id: z.string(),
          status: z.enum(["pending", "done", "failed", "blocked"]).optional(),
          brief: z.string().optional(),
          note: z.string().optional(),
        }),
        run: async (i) => {
          const t = s().tasks.find((x) => x.id === i.task_id);
          if (!t) throw new Error(`No task ${i.task_id}`);
          if (t.status === "in_progress" && !this.external()) throw new Error("That task is running right now.");
          if (i.status) t.status = i.status;
          if (i.brief) t.brief = i.brief;
          if (i.note !== undefined) t.note = i.note;
          if (this.external()) s().status = this.externalStatus();
          await this.save();
          return `Task ${t.id} is now ${t.status}.`;
        },
      }),
      defineTool({
        name: "delegate_task",
        description:
          "Hand a pending task to its specialist sub-agent and wait for their report. Call it several times in one turn to run independent tasks in parallel.",
        schema: z.object({
          task_id: z.string(),
          instructions: z.string().describe("Your specific direction for this run: priorities, files, pitfalls, what 'done' means"),
        }),
        run: async (i) => this.delegate(i.task_id, i.instructions),
      }),
      defineTool({
        name: "set_milestone_status",
        description: "Mark a milestone active or under review. (Done is set by the Director approving the milestone gate.)",
        schema: z.object({ milestone_id: z.string(), status: z.enum(["planned", "active", "review"]) }),
        run: async (i) => {
          const m = s().milestones.find((x) => x.id === i.milestone_id);
          if (!m) throw new Error(`No milestone ${i.milestone_id}`);
          m.status = i.status;
          await this.save();
          return `Milestone ${m.id} is ${m.status}.`;
        },
      }),
      defineTool({
        name: "finish_project",
        description: "Declare the game complete once every milestone is done.",
        schema: z.object({ summary: z.string() }),
        run: async (i) => {
          const open = s().milestones.filter((m) => m.status !== "done");
          if (open.length) throw new Error(`Milestones not yet approved: ${open.map((m) => m.id).join(", ")}`);
          s().phase = "complete";
          await this.save();
          await this.activity("CoS", "report", `Project complete: ${i.summary.slice(0, 300)}`);
          return "Project marked complete. Now tell the Director what was built and how to play it.";
        },
      }),
      ...readOnly,
    ];
  }

  /** Every rule a delegation must meet, whoever runs the specialist. */
  private delegationTarget(taskId: string): { task: Task; role: Role } {
    const s = this.state;
    if (s.phase !== "production") throw new Error("Delegation starts once the plan is approved.");
    if (s.settings.autonomy === "supervised" && !this.delegationApproved)
      throw new Error('Supervised mode: call request_approval with gate "delegation" for this round first.');
    const task = s.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`No task ${taskId}`);
    if (task.status === "in_progress") throw new Error(`${taskId} is already running`);
    if (task.status === "done") throw new Error(`${taskId} is done; reopen it with update_task first if it needs more work`);
    const unmet = task.deps.filter((d) => s.tasks.find((t) => t.id === d)?.status !== "done");
    if (unmet.length) throw new Error(`${taskId} depends on unfinished tasks: ${unmet.join(", ")}`);
    const role = roleById(task.role);
    if (!role) throw new Error(`Unknown role ${task.role}`);
    return { task, role };
  }

  private async delegate(taskId: string, instructions: string): Promise<string> {
    if (this.external()) return this.assign(taskId, instructions);
    const s = this.state;
    const signal = this.abortCtl?.signal;
    if (!signal) throw new Error("Not running");
    const { task, role } = this.delegationTarget(taskId);

    await this.agents.acquire(signal);
    try {
      task.status = "in_progress";
      task.attempts++;
      await this.save();
      await this.activity("CoS", "delegate", `${task.id} "${task.title}" -> ${role.title}`, task.id);
      const report = await runSubAgent({
        session: s,
        task,
        role,
        instructions,
        workspace: this.ws,
        provider: this.provider,
        signal,
        log: (kind, text) => void this.activity(role.title, kind, text, task.id),
        onUsage: () => emit(s.id, "usage", s.usage),
      });
      const reportText = `Outcome: ${report.outcome}\nSummary: ${report.summary}\nFiles: ${report.files.join(", ") || "none"}\nDecisions: ${report.decisions || "-"}\nIssues: ${report.issues || "-"}\nHandoff: ${report.handoff || "-"}`;
      task.report = reportText;
      task.filesTouched = report.files;
      if (report.outcome === "completed") {
        task.status = "done";
        task.note = undefined;
      } else if (report.outcome === "interrupted") this.requeue(task);
      else {
        task.status = "failed";
        task.note = report.summary;
      }
      await this.save();
      emit(s.id, "files", {});
      await this.activity(role.title, "report", `${task.id}: ${report.outcome} - ${report.summary.slice(0, 300)}`, task.id);
      return `Report from ${role.title} on ${task.id} (${report.turns} turns, $${report.costUsd.toFixed(2)}):\n${reportText}${
        report.outcome === "interrupted" ? "\nThe run was INTERRUPTED (stop/checkpoint); the task is back to pending." : ""
      }`;
    } finally {
      this.agents.release();
    }
  }

  // ------------------------------------------------------------ driven from Claude Code (see mcp.ts)
  /** Tool definitions without a session, for listing. Only `run` needs a real one. */
  static toolDefs(): ToolDef[] {
    return (Object.create(SessionRunner.prototype) as SessionRunner).buildCosTools();
  }

  private externalStatus(): SessionState["status"] {
    if (this.state.pendingApproval) return "awaiting_approval";
    return this.state.tasks.some((t) => t.status === "in_progress") ? "running" : "idle";
  }

  /** The Director switched who plays the CoS: stop whatever the previous one had running. */
  async handover(): Promise<void> {
    if (this.busy || this.state.tasks.some((t) => t.status === "in_progress")) await this.pause();
  }

  private assertExternal(changes: boolean): void {
    const s = this.state;
    if (this.busy) throw new Error("The in-app Chief of Staff is still stopping. Try again in a moment.");
    if (changes && (s.status === "paused" || s.status === "checkpointed"))
      throw new Error(
        `The studio is stopped (${s.statusDetail ?? s.status}). Stop working and tell the Director. Call resume_session only when they ask you to carry on.`,
      );
    s.externalWork = true;
  }

  /** Notes and decisions the Director left in the dashboard. */
  async takeInbox(): Promise<string> {
    const q = this.state.queuedUserMessages;
    if (!q.length) return "";
    const text = q.map(inboxLine).join("\n\n");
    q.length = 0;
    await this.save();
    return text;
  }

  async externalOpen(): Promise<string> {
    this.assertExternal(false);
    const s = this.state;
    if (s.status === "error") {
      s.status = this.externalStatus();
      s.statusDetail = undefined;
    }
    await this.save();
    const stopped = s.status === "paused" || s.status === "checkpointed" ? `\n\nThe studio is stopped (${s.statusDetail ?? s.status}). If the Director asked you to continue, call resume_session.` : "";
    return `${await this.cosTools.get("get_status")!.run({})}${this.gateText()}${stopped}`;
  }

  private gateText(): string {
    const pa = this.state.pendingApproval;
    return pa ? `\n\n# Waiting for the Director\n${pa.gate} gate: ${pa.title}\n${pa.summary}` : "";
  }

  /** One Chief of Staff tool call. */
  async externalCosTool(name: string, input: Record<string, unknown>): Promise<string> {
    const readOnly = READ_ONLY_TOOLS.has(name);
    this.assertExternal(!readOnly);
    if (!readOnly && this.state.pendingApproval)
      throw new Error(`Waiting for the Director's decision on "${this.state.pendingApproval.title}". End your turn and ask for it.`);
    const out = await this.cosTools.get(name)!.run(input);
    return name === "get_status" ? out + this.gateText() : out;
  }

  async externalRequestApproval(input: z.infer<typeof APPROVAL_TOOL.schema>): Promise<string> {
    this.assertExternal(true);
    const s = this.state;
    if (s.pendingApproval) throw new Error(`"${s.pendingApproval.title}" is still waiting for the Director.`);
    const problem = this.validateGate(input);
    if (problem) throw new Error(problem);
    const pa: PendingApproval = {
      gate: input.gate,
      title: input.title,
      summary: input.summary,
      milestoneId: input.milestone_id,
      toolUseId: EXTERNAL_GATE + crypto.randomUUID(),
      heldResults: [],
    };
    if (this.autoApproves(input.gate)) {
      const effect = this.applyApproval(pa);
      await this.save();
      await this.activity("System", "approval", `Auto-approved ${input.gate}: ${input.title}`);
      return `APPROVED automatically (${s.settings.autonomy} autonomy). ${effect}`;
    }
    s.pendingApproval = pa;
    s.status = "awaiting_approval";
    this.chat("system", `🟡 Approval needed: ${pa.title}`);
    await this.save();
    await this.activity("CoS", "approval", `Requested approval (${pa.gate}): ${pa.title}`);
    return "WAITING for the Director. End your turn now: say what they are approving, and that they can answer in the dashboard or here.";
  }

  private async assign(taskId: string, instructions: string): Promise<string> {
    const s = this.state;
    const { task, role } = this.delegationTarget(taskId);
    const working = s.tasks.filter((t) => t.status === "in_progress");
    if (working.length >= s.settings.maxParallelAgents)
      throw new Error(`${working.length} specialist(s) already working (${working.map((t) => t.id).join(", ")}), which is this session's limit. Wait for a report first.`);
    task.status = "in_progress";
    task.attempts++;
    task.instructions = instructions;
    task.report = undefined;
    this.touched.set(task.id, new Set());
    s.status = "running";
    s.statusDetail = undefined;
    await this.save();
    await this.activity("CoS", "delegate", `${task.id} "${task.title}" -> ${role.title}`, task.id);
    return `${task.id} is assigned to the ${role.title}. Start a sub-agent with this prompt:\n\nYou are a GameForge specialist. Call the gameforge get_assignment tool with session_id "${s.id}" and task_id "${task.id}", then follow what it returns.`;
  }

  private runningTask(taskId: string): { task: Task; role: Role } {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`No task ${taskId}`);
    if (task.status !== "in_progress") throw new Error(`${taskId} is not assigned right now (status: ${task.status}); it was stopped or already reported. Stop working and end your turn.`);
    return { task, role: roleById(task.role)! };
  }

  async externalAssignment(taskId: string): Promise<string> {
    this.assertExternal(true);
    const { task, role } = this.runningTask(taskId);
    return `${buildRoleSystemPrompt(role, renderSkills(role.skills))}

# Your tools
Use only the GameForge tools, with session_id "${this.state.id}" and task_id "${task.id}" in every call. The project lives inside GameForge, so your own file tools and shell cannot see it. After submit_report, end with one short sentence; the CoS reads the report itself.

${await buildKickoff(this.state, task, task.instructions ?? "", this.ws)}`;
  }

  /** A file or check call. With a task id it comes from that task's specialist. */
  async externalFileTool(name: string, input: Record<string, unknown>, taskId?: string): Promise<string> {
    this.assertExternal(!READ_ONLY_TOOLS.has(name));
    const by = taskId ? this.runningTask(taskId) : null;
    if (!by && !READ_ONLY_TOOLS.has(name)) throw new Error("Only a specialist with an assigned task can change files.");
    const touched = (taskId && this.touched.get(taskId)) || new Set<string>();
    if (taskId) this.touched.set(taskId, touched);
    const tool = buildAgentTools(this.ws, touched).find((t) => t.name === name)!;
    const label = `${name}${typeof input.path === "string" ? ` ${input.path}` : ""}`;
    try {
      const out = await tool.run(input);
      if (by) await this.activity(by.role.title, "tool", label, taskId);
      if (!READ_ONLY_TOOLS.has(name)) emit(this.state.id, "files", {});
      return out;
    } catch (err) {
      if (by) await this.activity(by.role.title, "error", `${label} - ${err instanceof Error ? err.message.slice(0, 200) : err}`, taskId);
      throw err;
    }
  }

  async externalReport(taskId: string, r: z.infer<typeof ReportSchema>): Promise<string> {
    this.assertExternal(true);
    const { task, role } = this.runningTask(taskId);
    task.filesTouched = [...new Set([...r.files, ...(this.touched.get(taskId) ?? [])])];
    task.report = `Outcome: completed\nSummary: ${r.summary}\nFiles: ${task.filesTouched.join(", ") || "none"}\nDecisions: ${r.decisions || "-"}\nIssues: ${r.issues || "-"}\nHandoff: ${r.handoff || "-"}`;
    task.status = "done";
    task.note = undefined;
    this.touched.delete(taskId);
    // A supervised round ends when its last specialist reports.
    if (!this.state.tasks.some((t) => t.status === "in_progress")) this.delegationApproved = false;
    this.state.status = this.externalStatus();
    await this.save();
    emit(this.state.id, "files", {});
    await this.activity(role.title, "report", `${task.id}: completed - ${r.summary.slice(0, 300)}`, task.id);
    return "Report received. Your task is complete; stop here.";
  }
}

/** Prefix of approval ids for gates that Claude Code requested (no in-app tool call to answer). */
const EXTERNAL_GATE = "mcp:";
const STUDIO_NOTE = "[Studio system]";
const READ_ONLY_TOOLS = new Set(["get_status", "read_gdd", "list_files", "read_file", "search_files", "check_project"]);
const inboxLine = (m: string) => (m.startsWith(STUDIO_NOTE) ? m : `[Director] ${m}`);

export const APPROVAL_TOOL = defineTool({
  name: "request_approval",
  description:
    "Ask the Director to approve a gate: gdd (whole GDD written), plan (production plan ready), milestone (milestone complete; give milestone_id), delegation (supervised mode only: next round of tasks). Your turn pauses until they answer; the result says APPROVED or CHANGES REQUESTED with their feedback.",
  schema: z.object({
    gate: z.enum(["gdd", "plan", "milestone", "delegation"]),
    title: z.string().describe("Short headline, e.g. 'GDD ready for sign-off'"),
    summary: z.string().describe("What they are approving, in a few bullet points"),
    milestone_id: z.string().optional(),
  }),
  run: async () => "handled by the session loop",
});

function validateTasks(tasks: z.infer<typeof TaskInput>[], milestoneIds: string[], existingIds: string[]): string | null {
  const ids = new Set(existingIds);
  for (const t of tasks) {
    if (ids.has(t.id)) return `Duplicate task id ${t.id}`;
    ids.add(t.id);
  }
  for (const t of tasks) {
    if (!milestoneIds.includes(t.milestone)) return `Task ${t.id} names unknown milestone ${t.milestone}`;
    for (const d of t.deps) if (!ids.has(d)) return `Task ${t.id} depends on unknown task ${d}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Registry of live sessions
// ---------------------------------------------------------------------------
export class Studio {
  private runners = new Map<string, SessionRunner>();
  constructor(
    private provider: ModelProvider,
    private external: () => boolean = () => false,
  ) {}

  /** Call before switching who plays the Chief of Staff. */
  async handover(): Promise<void> {
    await Promise.all([...this.runners.values()].map((r) => r.handover()));
  }

  /** On boot: a session that was running when the process died is recovered to a resumable state. */
  recoverCrashed(): string[] {
    const recovered: string[] = [];
    for (const id of listSessionIds()) {
      const s = loadSession(id);
      if (!s || s.status !== "running") continue;
      for (const t of s.tasks) if (t.status === "in_progress") {
        t.status = "pending";
        t.note = "Interrupted by an unexpected shutdown; partial work may exist.";
      }
      s.status = "paused";
      s.statusDetail = "Recovered after an unexpected shutdown";
      void saveSession(s);
      recovered.push(id);
    }
    return recovered;
  }

  get(id: string): SessionRunner | null {
    const live = this.runners.get(id);
    if (live) return live;
    const s = loadSession(id);
    if (!s) return null;
    const r = new SessionRunner(s, this.provider, this.external);
    this.runners.set(id, r);
    return r;
  }

  list(): SessionState[] {
    return listSessionIds()
      .map((id) => this.runners.get(id)?.state ?? loadSession(id))
      .filter((s): s is SessionState => !!s)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async create(owner: string, title: string, autonomy: Autonomy): Promise<SessionRunner> {
    const now = new Date().toISOString();
    const s: SessionState = {
      id: crypto.randomUUID(),
      owner,
      title: title || "Untitled Game",
      createdAt: now,
      updatedAt: now,
      phase: "gdd",
      status: "idle",
      gddSource: null,
      gdd: emptyGdd(),
      milestones: [],
      tasks: [],
      chat: [],
      pendingApproval: null,
      queuedUserMessages: [],
      settings: defaultSettings(autonomy),
      usage: emptyUsage(),
    };
    await fsp.mkdir(sessionDir(s.id), { recursive: true });
    await saveSession(s);
    const r = new SessionRunner(s, this.provider, this.external);
    this.runners.set(s.id, r);
    return r;
  }

  async remove(id: string): Promise<void> {
    const r = this.runners.get(id);
    if (r?.busy) throw new Error("Stop the session before deleting it");
    this.runners.delete(id);
    await fsp.rm(sessionDir(id), { recursive: true, force: true });
  }

  /** EMERGENCY CHECKPOINT: stop every live session at a safe point and snapshot it. */
  async checkpointAll(reason: string, owner?: string): Promise<Array<{ session: string; title: string; files: number; wasRunning: boolean }>> {
    const targets = [...this.runners.values()].filter((r) => !owner || r.state.owner === owner);
    return Promise.all(
      targets.map(async (r) => {
        const c = await r.checkpoint(reason);
        return { session: r.state.id, title: r.state.title, files: c.files, wasRunning: c.wasRunning };
      }),
    );
  }
}
