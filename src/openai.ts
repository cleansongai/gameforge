// OpenAI-compatible provider (OpenCode, OpenRouter, OpenAI, Ollama, LM Studio...).
// The studio's conversations are kept in the Claude Messages format; this
// adapter translates each request to /chat/completions and the streamed reply
// back, so the CoS and every specialist run unchanged on any compatible server.
import crypto from "node:crypto";
import type { CallOptions, ModelMessage, ModelProvider } from "./llm.js";

export interface OpenAICompatConfig {
  baseUrl: string; // e.g. https://opencode.ai/inference/openai/v1
  modelsUrl?: string; // when the model list isn't at {baseUrl}/models
  apiKey?: string; // optional for local servers
  cosModel: string;
  agentModel: string;
  maxTokens: number;
}

export class OpenAICompatError extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message);
  }
}

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

const MAX_RETRIES = 4;

export class OpenAICompatProvider implements ModelProvider {
  constructor(private cfg: OpenAICompatConfig) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.apiKey) h.Authorization = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  private url(p: string): string {
    return this.cfg.baseUrl.replace(/\/+$/, "") + p;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetch(this.cfg.modelsUrl || this.url("/models"), { headers: this.headers(), signal });
    if (!res.ok) throw await httpError(res);
    const body = (await res.json()) as { data?: Array<{ id: string; type?: string }> };
    return (body.data ?? [])
      .filter((m) => !m.type || !/image|video|transcription|speech|embedding/i.test(m.type))
      .map((m) => m.id)
      .sort();
  }

  async call(o: CallOptions): Promise<ModelMessage> {
    const model = o.actor.kind === "cos" ? this.cfg.cosModel : this.cfg.agentModel;
    const body: Record<string, unknown> = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: Math.min(o.maxTokens, this.cfg.maxTokens),
      messages: toChatMessages(o.system, o.messages),
      tools: o.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } })),
    };
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(this.url("/chat/completions"), { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: o.signal });
      } catch (err) {
        if (o.signal.aborted) throw err;
        if (attempt < MAX_RETRIES) {
          await backoff(attempt, o.signal);
          continue;
        }
        throw new OpenAICompatError(null, `Couldn't reach ${this.cfg.baseUrl}: ${err instanceof Error ? err.message : err}`);
      }
      if (res.ok) return await readStream(res, model, o);
      const err = await httpError(res);
      // Some servers reject stream_options; drop it once and retry.
      if (res.status === 400 && "stream_options" in body && /stream_options/i.test(err.message)) {
        delete body.stream_options;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        await backoff(attempt, o.signal, Number(res.headers.get("retry-after")) || 0);
        continue;
      }
      throw err;
    }
  }
}

async function httpError(res: Response): Promise<OpenAICompatError> {
  let detail = "";
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      detail = (typeof j.error === "string" ? j.error : j.error?.message) ?? j.message ?? text;
    } catch {
      detail = text;
    }
  } catch {
    /* no body */
  }
  return new OpenAICompatError(res.status, `HTTP ${res.status}${detail ? `: ${detail.slice(0, 500)}` : ""}`);
}

function backoff(attempt: number, signal: AbortSignal, retryAfterS = 0): Promise<void> {
  const ms = Math.max(retryAfterS * 1000, 500 * 2 ** attempt + Math.random() * 250);
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, Math.min(ms, 30_000));
    signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))), { once: true });
  });
}

// ---------------------------------------------------------------- request translation
type Block = Record<string, unknown>;

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((b) => (b.type === "text" ? String(b.text) : b.type === "document" ? "[An attached PDF was omitted: this AI provider can't read PDFs.]" : ""))
    .filter(Boolean)
    .join("\n");
}

export function toChatMessages(system: string, messages: CallOptions["messages"]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    const role = m.role as string;
    if (typeof m.content === "string") {
      out.push({ role: role === "assistant" ? "assistant" : "user", content: m.content });
      continue;
    }
    const blocks = m.content as unknown as Block[];
    if (role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text)).join("\n");
      const calls: ChatToolCall[] = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: String(b.id), type: "function", function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
      if (!text && !calls.length) continue; // e.g. a turn that only held thinking blocks
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // User turn: tool results must come first, as separate "tool" messages.
    for (const b of blocks.filter((x) => x.type === "tool_result")) {
      const content = blockText(b.content);
      out.push({ role: "tool", tool_call_id: String(b.tool_use_id), content: (b.is_error ? "ERROR: " : "") + (content || "(empty)") });
    }
    const text = blockText(blocks.filter((x) => x.type !== "tool_result"));
    if (text) out.push({ role: "user", content: text });
  }
  return out;
}

// ---------------------------------------------------------------- streamed reply
interface PartialCall {
  id: string;
  name: string;
  args: string;
}

async function readStream(res: Response, model: string, o: CallOptions): Promise<ModelMessage> {
  let text = "";
  const calls = new Map<number, PartialCall>();
  let finish: string | null = null;
  let usage = { prompt_tokens: 0, completion_tokens: 0, cached: 0 };
  let buffer = "";
  const decoder = new TextDecoder();
  const reader = res.body!.getReader();

  const handle = (data: string) => {
    if (data === "[DONE]") return;
    let chunk: {
      error?: { message?: string };
      choices?: Array<{ delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.error) throw new OpenAICompatError(null, chunk.error.message ?? "The provider reported an error mid-stream");
    if (chunk.usage)
      usage = {
        prompt_tokens: chunk.usage.prompt_tokens ?? 0,
        completion_tokens: chunk.usage.completion_tokens ?? 0,
        cached: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
      };
    for (const choice of chunk.choices ?? []) {
      const d = choice.delta ?? {};
      if (d.content) {
        text += d.content;
        o.onText?.(d.content);
      }
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? 0;
        const cur = calls.get(i) ?? { id: "", name: "", args: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(i, cur);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.startsWith("data:")) handle(line.slice(5).trim());
    }
  }
  if (buffer.trim().startsWith("data:")) handle(buffer.trim().slice(5).trim());

  const content: Block[] = [];
  if (text.trim()) content.push({ type: "text", text, citations: null });
  const seen = new Set<string>();
  for (const c of [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c)) {
    if (!c.name) continue;
    let input: unknown = {};
    try {
      input = c.args.trim() ? JSON.parse(c.args) : {};
    } catch {
      input = { __invalid_json__: c.args.slice(0, 200) };
    }
    // Tool ids must be [A-Za-z0-9_-] to stay valid if the session later switches to Claude.
    let id = (c.id || `call_${crypto.randomBytes(6).toString("hex")}`).replace(/[^A-Za-z0-9_-]/g, "_");
    while (seen.has(id)) id += "_";
    seen.add(id);
    content.push({ type: "tool_use", id, name: c.name, input });
  }
  const hasCalls = content.some((b) => b.type === "tool_use");
  const stop_reason = finish === "length" ? "max_tokens" : hasCalls ? "tool_use" : finish === "content_filter" ? "refusal" : "end_turn";

  return {
    id: `msg_oai_${crypto.randomBytes(6).toString("hex")}`,
    type: "message",
    role: "assistant",
    model, // the requested id (prices are keyed by it); servedModel can carry a provider suffix
    content,
    stop_reason,
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, usage.prompt_tokens - usage.cached),
      output_tokens: usage.completion_tokens,
      cache_read_input_tokens: usage.cached,
      cache_creation_input_tokens: 0,
    },
  } as unknown as ModelMessage;
}
