// Tool use as plain text. The page asks Claude through claude.ai, which takes a
// prompt and returns text, so tools are described in the prompt and calls come
// back in a line-based format that carries whole source files without escaping.
import type { ApiTool, Msg } from "../src/llm.js";

export interface ParsedCall {
  name: string;
  input: Record<string, unknown>;
}
interface Schema {
  type?: string;
  enum?: unknown[];
  properties?: Record<string, Schema>;
}

const CALL = /^<<<call ([\w-]+)>>>\s*$/;
const ARG = /^<<<arg ([\w-]+)>>>[ \t]*(.*)$/;
const END = /^<<<end>>>\s*$/;

const RULES = `# How to use your tools
You act only by writing tool calls in your reply, in exactly this format. Every marker is on a line of its own, and a value starts on the line after its marker:

<<<call write_file>>>
<<<arg path>>>
src/example.js
<<<arg content>>>
export const answer = 42;
<<<end>>>

- Text values are written as they are: no quotes, no escaping, no code fences. Values of any other type (numbers, booleans, arrays, objects) are written as JSON.
- Write any message to the reader first, then your calls. You may make several calls in one reply; they run together, and the results come back in the next message as <<<result ...>>> blocks.
- After your last <<<end>>>, stop. Never write a <<<result ...>>> block yourself, and never claim a tool's outcome before you have seen its result.
- Your reply can be cut off if it is very long. Keep each file under about 300 lines, and write at most about 500 lines of files per reply; carry on in the next one.
- Older file contents in this conversation may be shortened. Use a read tool when you need them again.

# Your tools
`;

export function toolGuide(tools: ApiTool[]): string {
  return RULES + tools.map((t) => `## ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.input_schema)}`).join("\n\n");
}

/** Reads the calls in a reply. `cutOff` names a call that was still being written when the reply was cut short. */
export function parseReply(reply: string, tools: ApiTool[], truncated: boolean): { text: string; calls: ParsedCall[]; cutOff: string | null } {
  const text: string[] = [];
  const calls: ParsedCall[] = [];
  let cur: { name: string; args: Array<{ key: string; lines: string[] }> } | null = null;
  let started = false;
  const close = () => {
    if (cur) calls.push({ name: cur.name, input: toInput(cur.args, tools.find((t) => t.name === cur!.name)) });
    cur = null;
  };
  for (const line of reply.replace(/\r\n/g, "\n").split("\n")) {
    const call = CALL.exec(line);
    if (call) {
      close();
      started = true;
      cur = { name: call[1], args: [] };
    } else if (cur && END.test(line)) close();
    else if (cur) {
      const arg = ARG.exec(line);
      if (arg) cur.args.push({ key: arg[1], lines: arg[2] ? [arg[2]] : [] });
      else cur.args[cur.args.length - 1]?.lines.push(line);
    } else if (!started) text.push(line);
  }
  const open = cur as { name: string } | null;
  if (open && !truncated) close();
  return { text: text.join("\n").replace(/\n?```\w*\s*$/, "").trim(), calls, cutOff: open && truncated ? open.name : null };
}

function toInput(args: Array<{ key: string; lines: string[] }>, tool?: ApiTool): Record<string, unknown> {
  const props = (tool?.input_schema as Schema | undefined)?.properties ?? {};
  const input: Record<string, unknown> = {};
  for (const { key, lines } of args) {
    const raw = lines.join("\n");
    const p = props[key];
    if (!p || p.type === "string") {
      input[key] = p?.enum || /^(path|.*_id|key|role)$/.test(key) ? raw.trim() : raw;
      continue;
    }
    // A value that isn't valid JSON goes through as text, and the tool's own validation asks for it again.
    try {
      input[key] = JSON.parse(raw.trim().replace(/^```\w*\n|\n```$/g, ""));
    } catch {
      input[key] = raw.trim();
    }
  }
  return input;
}

// ---------------------------------------------------------------- history → prompt
export interface Turn {
  role: "user" | "assistant";
  content: string;
}
const SHORTEN_ABOVE = 120_000; // characters: past this, old file contents are shortened
const HARD_LIMIT = 215_000; // bytes: claude.ai accepts 256 KiB
const KEEP_RECENT = 6;
const bytes = (s: string) => new TextEncoder().encode(s).length;
const shorten = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n[${s.length - max} more characters not shown here]` : s);

export function buildTurns(system: string, tools: ApiTool[], messages: Msg[]): Turn[] {
  const lead: Turn = { role: "user", content: `${system}\n\n${toolGuide(tools)}\n\n# The conversation starts here` };
  let turns = render(messages, Infinity);
  if (turns.reduce((n, t) => n + t.content.length, 0) > SHORTEN_ABOVE) turns = render(messages, messages.length - KEEP_RECENT);
  // Still too long: keep the opening message and the most recent turns.
  let total = bytes(lead.content) + turns.reduce((n, t) => n + bytes(t.content), 0);
  let dropped = false;
  while (total > HARD_LIMIT && turns.length > 3) {
    total -= bytes(turns.splice(1, 1)[0].content);
    dropped = true;
  }
  if (dropped) turns.splice(1, 0, { role: "user", content: "[Studio system] Earlier parts of this conversation were left out to save space. The project's files, GDD and plan are all saved; read them with your tools if you need them." });
  if (turns[turns.length - 1]?.role !== "user") turns.push({ role: "user", content: "[Studio system] Continue." });
  return [lead, ...turns];
}

function render(messages: Msg[], shortenBefore: number): Turn[] {
  const names = new Map<string, string>();
  return messages.map((m, i): Turn => {
    const old = shortenBefore !== Infinity && i > 0 && i < shortenBefore;
    if (typeof m.content === "string") return { role: m.role as Turn["role"], content: m.content || "(empty)" };
    const parts: string[] = [];
    for (const b of m.content ?? []) {
      if (b.type === "text") parts.push(b.text);
      else if (b.type === "tool_use") {
        names.set(b.id, b.name);
        const args = Object.entries((b.input ?? {}) as Record<string, unknown>).map(([k, v]) => {
          const s = typeof v === "string" ? v : JSON.stringify(v);
          return `<<<arg ${k}>>>\n${old ? shorten(s, 400) : s}`;
        });
        parts.push([`<<<call ${b.name}>>>`, ...args, "<<<end>>>"].join("\n"));
      } else if (b.type === "tool_result") {
        const s = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "");
        parts.push(`<<<result ${names.get(b.tool_use_id) ?? "tool"}${b.is_error ? " (error)" : ""}>>>\n${old ? shorten(s, 600) : s}\n<<<end>>>`);
      }
    }
    return { role: m.role as Turn["role"], content: parts.join("\n\n") || "(empty)" };
  });
}
