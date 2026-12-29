// A sub-agent: one specialist from the roster, given one task by the CoS.
// Fresh context per task: role system prompt + skills + GDD + brief.
import { z } from "zod";
import path from "node:path";
import {
  AbortedError,
  addUsage,
  callModel,
  describeApiError,
  isFatalApiError,
  defineTool,
  runToolCalls,
  textOf,
  toApiTool,
  toolUses,
  type Msg,
  type ModelProvider,
  type ToolDef,
} from "./llm.js";
import { buildRoleSystemPrompt, type Role } from "./roster.js";
import { renderSkills } from "./skills.js";
import { gddToMarkdown } from "./gdd.js";
import { agentsDir, writeJson } from "./store.js";
import type { SessionState, Task } from "./types.js";
import type { Workspace } from "./workspace.js";

const MAX_TURNS = 60;

export interface AgentReport {
  outcome: "completed" | "incomplete" | "interrupted" | "error";
  summary: string;
  files: string[];
  decisions: string;
  issues: string;
  handoff: string;
  turns: number;
  costUsd: number;
}

export interface AgentContext {
  session: SessionState;
  task: Task;
  role: Role;
  instructions: string;
  workspace: Workspace;
  provider: ModelProvider;
  signal: AbortSignal;
  log: (kind: "tool" | "info" | "error", text: string) => void;
  onUsage: () => void;
}

export const ReportSchema = z.object({
  summary: z.string().describe("What now exists and works, in a few sentences"),
  files: z.array(z.string()).describe("Every file you created or changed"),
  decisions: z.string().describe("Notable decisions and why"),
  issues: z.string().describe("Honest list of known bugs, gaps, risks - or 'none'"),
  handoff: z.string().describe("What the next specialist or the CoS needs to know"),
});

export function buildAgentTools(ws: Workspace, touched: Set<string>): ToolDef[] {
  return [
    defineTool({
      name: "list_files",
      description: "List every file in the project with its size.",
      schema: z.object({}),
      run: async () => ws.tree(),
    }),
    defineTool({
      name: "read_file",
      description: "Read a project file with line numbers. Optionally pass a line range for big files.",
      schema: z.object({
        path: z.string().describe("Path relative to the project root, e.g. src/main.js"),
        start_line: z.number().int().positive().optional(),
        end_line: z.number().int().positive().optional(),
      }),
      run: async (i) => ws.read(i.path, i.start_line, i.end_line),
    }),
    defineTool({
      name: "write_file",
      description: "Create or fully overwrite a file. Write complete contents - never partial snippets or placeholders.",
      schema: z.object({ path: z.string(), content: z.string() }),
      run: async (i) => {
        const r = await ws.write(i.path, i.content);
        touched.add(i.path);
        return r;
      },
    }),
    defineTool({
      name: "edit_file",
      description: "Replace one exact, unique occurrence of old_text with new_text in a file. Read the file first and copy old_text exactly, including indentation.",
      schema: z.object({ path: z.string(), old_text: z.string().min(1), new_text: z.string() }),
      run: async (i) => {
        const r = await ws.edit(i.path, i.old_text, i.new_text);
        touched.add(i.path);
        return r;
      },
    }),
    defineTool({
      name: "delete_file",
      description: "Delete a file you created that is no longer needed.",
      schema: z.object({ path: z.string() }),
      run: async (i) => {
        touched.add(i.path);
        return ws.remove(i.path);
      },
    }),
    defineTool({
      name: "search_files",
      description: "Search all project files with a JavaScript regular expression; returns file:line matches.",
      schema: z.object({ pattern: z.string() }),
      run: async (i) => ws.search(i.pattern),
    }),
    defineTool({
      name: "check_project",
      description: "Static checks: JS syntax of every module, relative imports resolve, imported names are exported, index.html entry point. Run it after you change code.",
      schema: z.object({}),
      run: async () => ws.check(),
    }),
  ];
}

/** Everything a specialist needs to know about its task, besides its role prompt. */
export async function buildKickoff(session: SessionState, task: Task, instructions: string, ws: Workspace): Promise<string> {
  const depReports = task.deps
    .map((d) => session.tasks.find((t) => t.id === d))
    .filter((t): t is Task => !!t && !!t.report)
    .map((t) => `### ${t.id} - ${t.title} (${t.role})\n${t.report}`)
    .join("\n\n");

  return `# Project: ${session.title}

${gddToMarkdown(session.gdd, session.title)}

# Current project files
${await ws.tree()}

# Your task: ${task.id} - ${task.title}
Milestone: ${task.milestone}
Brief: ${task.brief}

## Instructions from the Chief of Staff
${instructions || "(none beyond the brief)"}
${task.attempts > 1 ? `\nNote: this is attempt #${task.attempts}. ${task.note ?? ""} Check what already exists in the workspace before redoing work.` : ""}
${depReports ? `\n## Reports from tasks this one depends on\n${depReports}` : ""}

Start by looking at the files you need, then do the work, then call submit_report.`;
}

export async function runSubAgent(ctx: AgentContext): Promise<AgentReport> {
  const { session, task, role, workspace: ws } = ctx;
  const touched = new Set<string>();
  let report: z.infer<typeof ReportSchema> | null = null;

  const tools = buildAgentTools(ws, touched);
  tools.push(
    defineTool({
      name: "submit_report",
      description: "Call exactly once when your task is finished (or you cannot go further). Ends your work on this task.",
      schema: ReportSchema,
      run: async (i) => {
        report = i;
        return "Report received. Your task is complete; stop here.";
      },
    }),
  );
  const toolMap = new Map(tools.map((t) => [t.name, t as ToolDef]));
  const apiTools = tools.map((t) => toApiTool(t as ToolDef));
  const system = buildRoleSystemPrompt(role, renderSkills(role.skills));

  const kickoff = await buildKickoff(session, task, ctx.instructions, ws);
  const messages: Msg[] = [{ role: "user", content: kickoff }];
  let turns = 0;
  let nudges = 0;
  let cost = 0;
  let outcome: AgentReport["outcome"] = "incomplete";
  const transcriptFile = path.join(agentsDir(session.id), `${task.id}-attempt${task.attempts}-${role.id}.json`);

  try {
    while (turns < MAX_TURNS && !report) {
      turns++;
      const msg = await callModel(ctx.provider, {
        model: session.settings.agentModel,
        system,
        tools: apiTools,
        messages,
        effort: session.settings.agentEffort,
        maxTokens: 64_000,
        signal: ctx.signal,
        compaction: true,
        actor: { kind: "agent", roleId: role.id, taskId: task.id },
      });
      cost += addUsage(session.usage, session.settings.agentModel, msg);
      ctx.onUsage();
      messages.push({ role: "assistant", content: msg.content });

      const say = textOf(msg);
      if (say) ctx.log("info", say.slice(0, 400));

      if (msg.stop_reason === "pause_turn") continue;
      if (msg.stop_reason === "refusal") {
        outcome = "error";
        ctx.log("error", "The model declined this task.");
        break;
      }
      const calls = toolUses(msg);
      if (calls.length === 0) {
        // Ended its turn without reporting: nudge once, then give up.
        if (nudges++ >= 1) break;
        messages.push({ role: "user", content: "You ended your turn without calling submit_report. Finish the task if anything is left, then call submit_report." });
        continue;
      }
      if (msg.stop_reason !== "tool_use") {
        // e.g. max_tokens cut a tool call off: never run it.
        messages.push({
          role: "user",
          content: calls.map((c) => ({
            type: "tool_result" as const,
            tool_use_id: c.id,
            is_error: true,
            content: `Not run: your response stopped early (${msg.stop_reason}). Re-issue the call; split very large files into smaller modules.`,
          })),
        });
        continue;
      }
      const results = await runToolCalls(calls, toolMap, (call, r) => {
        if (call.name === "submit_report") return;
        const p = (call.input as { path?: string }).path;
        ctx.log(r.ok ? "tool" : "error", `${call.name}${p ? " " + p : ""}${r.ok ? "" : " - " + r.text.slice(0, 200)}`);
      });
      messages.push({ role: "user", content: results });
      if (ctx.signal.aborted) throw new AbortedError();
    }
    if (report) outcome = "completed";
  } catch (err) {
    if (err instanceof AbortedError || ctx.signal.aborted) outcome = "interrupted";
    else if (isFatalApiError(err)) {
      // A bad key or model access stops the whole studio; re-queue rather than fail the task.
      outcome = "interrupted";
      ctx.log("error", describeApiError(err, session.settings.agentModel));
    } else {
      outcome = "error";
      ctx.log("error", err instanceof Error ? err.message : String(err));
    }
  } finally {
    await writeJson(transcriptFile, { task: task.id, role: role.id, outcome, turns, costUsd: cost, messages }).catch(() => {});
  }

  const r = report as z.infer<typeof ReportSchema> | null;
  return {
    outcome,
    summary: r?.summary ?? (outcome === "interrupted" ? "Interrupted before finishing." : `Stopped after ${turns} turns without a report.`),
    files: [...new Set([...(r?.files ?? []), ...touched])],
    decisions: r?.decisions ?? "",
    issues: r?.issues ?? (outcome === "completed" ? "none" : "Task did not finish; check the files listed for partial work."),
    handoff: r?.handoff ?? "",
    turns,
    costUsd: cost,
  };
}
