// GameForge as an MCP server, so Claude Code can play the Chief of Staff.
//
// Claude Code connects to GameForge, never the other way round: the Director
// runs their own Claude Code, signed in however they like (e.g. a Pro or Max
// plan). GameForge never sees, stores or uses that sign-in; it only answers
// tool calls. The rules (gates, dependencies, checkpoints) are the same ones
// the in-app studio follows, enforced in SessionRunner.
import fsp from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { buildAgentTools, ReportSchema } from "./agents.js";
import { APPROVAL_TOOL, externalPlaybook, SessionRunner, type Studio } from "./cos.js";
import { defineTool, type ToolDef } from "./llm.js";
import { isValidId, sessionDir } from "./store.js";
import type { Workspace } from "./workspace.js";

export interface McpOptions {
  studio: Studio;
  /** Is GameForge set to be driven from Claude Code? */
  enabled: () => boolean;
  dashboardUrl: string;
  createSession: (title: string, autonomy: "supervised" | "semi" | "full") => Promise<SessionRunner>;
}

/** Large results (role prompt + GDD, source files) would otherwise be cut at Claude Code's default limit. */
const MAX_RESULT_CHARS = 200_000;
const READ_ONLY = new Set(["list_sessions", "read_report", "read_uploaded_gdd", "get_assignment", "get_status", "read_gdd", "list_files", "read_file", "search_files", "check_project"]);

const sessionId = z.string().describe("The GameForge session id");
const taskId = z.string().describe("The task you are assigned to");
const withIds = (schema: z.ZodType, ids: z.ZodRawShape) => (schema as z.ZodObject).extend(ids);

type Handler = (input: any) => Promise<string>;
interface McpTool {
  def: ToolDef;
  /** Calls made by the Chief of Staff (not a specialist) also deliver the Director's dashboard notes. */
  fromCos: (input: any) => boolean;
}

function buildTools(o: McpOptions): Map<string, McpTool> {
  const tools = new Map<string, McpTool>();
  const add = (name: string, description: string, schema: z.ZodType, run: Handler, fromCos: McpTool["fromCos"] = () => true) =>
    tools.set(name, { def: defineTool({ name, description, schema, run }), fromCos });
  const runner = (id: string) => findRunner(o.studio, id);

  // ----- sessions
  add("list_sessions", "List the Director's game sessions.", z.object({}), async () => {
    const list = o.studio.list();
    return list.length
      ? list.map((s) => `- ${s.id}: "${s.title}" - phase ${s.phase}, ${s.status}, ${s.tasks.filter((t) => t.status === "done").length}/${s.tasks.length} tasks, updated ${s.updatedAt}`).join("\n")
      : "No sessions yet. Use create_session.";
  }, () => false);
  add(
    "create_session",
    "Start a new game session. Then call open_session.",
    z.object({
      title: z.string().max(80).describe("Working title, or empty"),
      autonomy: z.enum(["supervised", "semi", "full"]).default("semi").describe("Use semi unless the Director asks otherwise"),
    }),
    async (i) => `Created. session_id: ${(await o.createSession(i.title, i.autonomy)).state.id}`,
    () => false,
  );
  add(
    "open_session",
    "Open a session as its Chief of Staff. Always call this first: it returns your playbook and the current state.",
    z.object({ session_id: sessionId }),
    async (i) => {
      const r = runner(i.session_id);
      const state = await r.externalOpen();
      return `${externalPlaybook()}\n\n# This session\nsession_id: ${r.state.id}\nTitle: ${r.state.title}\nDashboard: ${o.dashboardUrl}/#/s/${r.state.id}\n${
        r.state.uploadedGdd ? "The Director uploaded their own GDD: read_uploaded_gdd returns it.\n" : ""
      }\n${state}`;
    },
  );
  add("resume_session", "Resume a paused or checkpointed session. Only when the Director asks to continue.", z.object({ session_id: sessionId }), async (i) => {
    await runner(i.session_id).resume();
    return "Resumed.";
  });
  add(
    "emergency_checkpoint",
    "Stop all work and snapshot every open session, so the Director can restart their computer or close GameForge. Only when they ask.",
    z.object({}),
    async () => {
      const done = await o.studio.checkpointAll("Emergency checkpoint requested by the Director in Claude Code");
      return `Safe to close. Saved: ${done.map((d) => `"${d.title}" (${d.files} files)`).join(", ") || "nothing was open"}. Any specialist still running must stop.`;
    },
    () => false,
  );

  // ----- the Chief of Staff's own tools, unchanged apart from the session id
  const fileTools = buildAgentTools(null as unknown as Workspace, new Set());
  const fileToolNames = new Set(fileTools.map((t) => t.name));
  for (const t of SessionRunner.toolDefs()) {
    if (fileToolNames.has(t.name)) continue;
    const description =
      t.name === "delegate_task" ? "Assign a pending task to its specialist. Returns the prompt to start their sub-agent with; it does not wait for their report." : t.description;
    add(t.name, description, withIds(t.schema, { session_id: sessionId }), async ({ session_id, ...input }) => runner(session_id).externalCosTool(t.name, input));
  }
  add(
    "request_approval",
    "Ask the Director to approve a gate: gdd (whole GDD written), plan (production plan ready), milestone (milestone complete; give milestone_id), delegation (supervised mode only: next round of tasks). Does not wait for the answer.",
    withIds(APPROVAL_TOOL.schema, { session_id: sessionId }),
    async ({ session_id, ...input }) => runner(session_id).externalRequestApproval(input),
  );
  add(
    "answer_approval",
    "Record the Director's own answer to the waiting gate, when they gave it in this conversation. Never decide for them.",
    z.object({
      session_id: sessionId,
      approve: z.boolean(),
      director_words: z.string().min(1).describe("What the Director said, word for word"),
    }),
    async (i) => {
      await runner(i.session_id).answerApproval(i.approve, i.director_words);
      return "Recorded."; // the effect follows from the inbox
    },
  );
  add("read_report", "Read a specialist's report on a finished task.", z.object({ session_id: sessionId, task_id: z.string() }), async (i) => {
    const t = runner(i.session_id).state.tasks.find((x) => x.id === i.task_id);
    if (!t) throw new Error(`No task ${i.task_id}`);
    return `${t.id} [${t.status}] ${t.title}\n${t.report ?? "No report submitted."}`;
  });
  add("read_uploaded_gdd", "Read the GDD the Director uploaded in the dashboard.", z.object({ session_id: sessionId }), async (i) => {
    const s = runner(i.session_id).state;
    if (!s.uploadedGdd) throw new Error("No GDD was uploaded for this session.");
    const file = path.join(sessionDir(s.id), "uploads", path.basename(s.uploadedGdd));
    if (/\.pdf$/i.test(file)) return `It is a PDF. Open it with your own Read tool: ${file}`;
    return fsp.readFile(file, "utf8");
  });

  // ----- specialists
  const never = () => false;
  add("get_assignment", "For a specialist sub-agent: get your role, skills, project and task.", z.object({ session_id: sessionId, task_id: taskId }), async (i) => runner(i.session_id).externalAssignment(i.task_id), never);
  for (const t of fileTools) {
    const schema = withIds(t.schema, {
      session_id: sessionId,
      task_id: READ_ONLY.has(t.name) ? taskId.optional().describe("Specialists: the task you are assigned to. The CoS leaves it out.") : taskId,
    });
    add(t.name, t.description, schema, async ({ session_id, task_id, ...input }) => runner(session_id).externalFileTool(t.name, input, task_id), (i) => !i.task_id);
  }
  add(
    "submit_report",
    "For a specialist sub-agent: call exactly once when your task is finished.",
    withIds(ReportSchema, { session_id: sessionId, task_id: taskId }),
    async ({ session_id, task_id, ...report }) => runner(session_id).externalReport(task_id, report),
    never,
  );
  return tools;
}

function findRunner(studio: Studio, id: string): SessionRunner {
  const r = isValidId(id) ? studio.get(id) : null;
  if (!r) throw new Error(`No session ${id}. Call list_sessions.`);
  return r;
}

function listing(tools: Map<string, McpTool>): Tool[] {
  return [...tools.values()].map(({ def }) => {
    const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(def.schema, { io: "input" }) as Record<string, unknown>;
    return {
      name: def.name,
      description: def.description,
      inputSchema: inputSchema as Tool["inputSchema"],
      annotations: { readOnlyHint: READ_ONLY.has(def.name), openWorldHint: false },
      _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS, "anthropic/alwaysLoad": true },
    };
  });
}

const INSTRUCTIONS =
  "GameForge is the Director's local AI game studio. When they want to make or continue a game, you are its Chief of Staff: call list_sessions, then open_session (or create_session first) and follow the playbook it returns. If you were started as a GameForge specialist, call get_assignment instead.";
const START_PROMPT = { name: "start", description: "Open your GameForge studio and carry on with a game" };

export function mcpHandler(o: McpOptions): { handle: (req: Request, res: Response) => Promise<void>; lastSeen: () => string | null } {
  const tools = buildTools(o);
  const toolList = listing(tools);
  let lastSeen: string | null = null;

  const call = async (name: string, args: unknown): Promise<{ text: string; ok: boolean }> => {
    const tool = tools.get(name);
    if (!tool) return { ok: false, text: `Unknown tool ${name}` };
    if (!o.enabled())
      return { ok: false, text: "GameForge is not set to be run from Claude Code. Ask the Director to pick Settings → AI provider → Claude Code in the GameForge dashboard." };
    const parsed = tool.def.schema.safeParse(args ?? {});
    if (!parsed.success) return { ok: false, text: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}` };
    let text: string;
    let ok = true;
    try {
      text = await tool.def.run(parsed.data);
    } catch (err) {
      ok = false;
      text = err instanceof Error ? err.message : String(err);
    }
    const id = (parsed.data as { session_id?: string }).session_id;
    if (id && isValidId(id) && tool.fromCos(parsed.data)) {
      const inbox = await o.studio.get(id)?.takeInbox();
      if (inbox) text += `\n\n# New from the dashboard\n${inbox}`;
    }
    return { ok, text };
  };

  // Stateless: every request gets its own server object, so restarting GameForge never strands Claude Code.
  const handle = async (req: Request, res: Response) => {
    lastSeen = new Date().toISOString();
    const server = new Server({ name: "gameforge", version: "0.1.0" }, { capabilities: { tools: {}, prompts: {} }, instructions: INSTRUCTIONS });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      const { text, ok } = await call(r.params.name, r.params.arguments);
      return { content: [{ type: "text", text }], isError: !ok };
    });
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [START_PROMPT] }));
    server.setRequestHandler(GetPromptRequestSchema, async () => ({
      messages: [{ role: "user", content: { type: "text", text: "Open my GameForge studio: list my sessions and ask which one to continue, or whether to start a new game." } }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
  return { handle, lastSeen: () => lastSeen };
}
