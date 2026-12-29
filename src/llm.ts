// Claude API layer: one streaming call helper shared by the Chief of Staff and
// every sub-agent, plus a generic tool loop the sub-agents run in.
import Anthropic from "@anthropic-ai/sdk";
import { OpenAICompatError } from "./openai.js";
import { z } from "zod";
import type { Usage } from "./types.js";

export type Msg = Anthropic.Beta.Messages.BetaMessageParam;
export type ModelMessage = Anthropic.Beta.Messages.BetaMessage;
export type ApiTool = Anthropic.Beta.Messages.BetaTool;
export type ToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock;
export type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;
export type ContentBlock = Anthropic.Beta.Messages.BetaContentBlockParam;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const DEFAULT_MODEL = "claude-opus-5-6";
/** Specialists get a clear brief, their skills and a reviewer, so a cheaper model is enough (see README, "Models and cost"). */
export const DEFAULT_AGENT_MODEL = "claude-sonnet-5-6";

// ---------- tools ----------
export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>) => Promise<string>;
}

export function defineTool<S extends z.ZodType>(t: ToolDef<S>): ToolDef<S> {
  return t;
}

export function toApiTool(t: ToolDef): ApiTool {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(t.schema) as Record<string, unknown>;
  return {
    name: t.name,
    description: t.description,
    input_schema: schema as ApiTool["input_schema"],
    // Large file contents stream as they are generated; we validate every
    // input with zod ourselves before running it (the server no longer does).
    eager_input_streaming: true,
  };
}

/** Validate and run every tool call of one assistant turn, concurrently. */
export async function runToolCalls(
  calls: ToolUseBlock[],
  tools: Map<string, ToolDef>,
  onCall?: (call: ToolUseBlock, outcome: { ok: boolean; text: string }) => void,
): Promise<ToolResult[]> {
  return Promise.all(
    calls.map(async (call): Promise<ToolResult> => {
      const tool = tools.get(call.name);
      let ok = false;
      let text: string;
      if (!tool) text = `Unknown tool ${call.name}`;
      else {
        const parsed = tool.schema.safeParse(call.input);
        if (!parsed.success) {
          text = `INVALID_INPUT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}. Re-issue the call with complete, valid arguments.`;
        } else {
          try {
            text = await tool.run(parsed.data);
            ok = true;
          } catch (err) {
            text = err instanceof Error ? err.message : String(err);
          }
        }
      }
      onCall?.(call, { ok, text });
      return { type: "tool_result", tool_use_id: call.id, content: truncate(text, 60_000), is_error: !ok };
    }),
  );
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + `\n...[truncated ${s.length - max} chars]` : s;
}

// ---------- model calls ----------
export interface CallOptions {
  model: string;
  system: string;
  tools: ApiTool[];
  messages: Msg[];
  effort: Effort;
  maxTokens: number;
  signal: AbortSignal;
  compaction?: boolean;
  onText?: (delta: string) => void;
  /** Who is calling - used by the offline demo provider. */
  actor: { kind: "cos" } | { kind: "agent"; roleId: string; taskId: string };
}

export interface ModelProvider {
  call(o: CallOptions): Promise<ModelMessage>;
}

export class ClaudeProvider implements ModelProvider {
  readonly client: Anthropic;

  /** With no key, the SDK falls back to ANTHROPIC_API_KEY from the environment. */
  constructor(apiKey?: string) {
    this.client = apiKey ? new Anthropic({ apiKey, maxRetries: 4 }) : new Anthropic({ maxRetries: 4 });
  }

  async call(o: CallOptions): Promise<ModelMessage> {
    const betas: Anthropic.Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01"];
    if (o.compaction) betas.push("compact-2026-01-12");
    const stream = this.client.beta.messages.stream(
      {
        model: o.model,
        max_tokens: o.maxTokens,
        betas,
        // If a safety classifier declines, the API re-runs on its default fallback model.
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: o.effort },
        // Frozen system prompt + tool list is cached; the conversation tail is auto-cached.
        system: [{ type: "text", text: o.system, cache_control: { type: "ephemeral" } }],
        cache_control: { type: "ephemeral" },
        tools: o.tools,
        messages: o.messages,
        ...(o.compaction ? { context_management: { edits: [{ type: "compact_20260112" as const }] } } : {}),
      },
      { signal: o.signal },
    );
    if (o.onText) stream.on("text", o.onText);
    return stream.finalMessage();
  }
}

/** An error a provider has already explained in plain words. Never retried automatically. */
export class ProviderError extends Error {
  constructor(message: string, readonly fatal: boolean) {
    super(message);
  }
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
  }
}

/**
 * One model turn with the retries the SDK can't do for us: a tool input that
 * streamed in unparseable, or a connection dropped mid-stream, re-issues the
 * same turn (up to twice). API errors (auth, 400s...) are rethrown.
 */
export async function callModel(provider: ModelProvider, o: CallOptions): Promise<ModelMessage> {
  let attempts = 0;
  for (;;) {
    if (o.signal.aborted) throw new AbortedError();
    try {
      return await provider.call(o);
    } catch (err) {
      if (o.signal.aborted) throw new AbortedError();
      if (err instanceof Anthropic.APIError || err instanceof ProviderError || attempts++ >= 2) throw err;
    }
  }
}

// ---------- pricing ----------
const PRICES: Record<string, [number, number, number, number]> = {
  // [input, output, cache read, cache write (5m)] in $ per million tokens
  "claude-opus-5-6": [4, 20, 0.2, 5],
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-sonnet-5-6": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
  "claude-fable-5-2": [8, 40, 0.2, 10],
};

/** Haiku charges five times as much for a request whose whole prompt, cached parts included, is over 100K tokens. */
const HAIKU_LONG_PROMPT: [number, number, number, number] = [0.5, 2.5, 0.05, 0.625];

/** Prices for non-Claude models, set from Settings ($ per million input/output tokens). */
const EXTRA_PRICES = new Map<string, [number, number, number, number]>();
export function setExtraPrice(model: string, input: number, output: number): void {
  EXTRA_PRICES.set(model, [input, output, input / 4, input]);
}

export function addUsage(total: Usage, model: string, msg: ModelMessage): number {
  const u = msg.usage;
  // Cost follows the model that actually answered (it differs from the session's Claude model on other providers).
  let p = PRICES[msg.model] ?? EXTRA_PRICES.get(msg.model) ?? PRICES[model] ?? PRICES[DEFAULT_MODEL];
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const cr = u.cache_read_input_tokens ?? 0;
  const cw = u.cache_creation_input_tokens ?? 0;
  if (p === PRICES["claude-haiku-5-5"] && input + cr + cw > 100_000) p = HAIKU_LONG_PROMPT;
  const cost = (input * p[0] + output * p[1] + cr * p[2] + cw * p[3]) / 1e6;
  total.inputTokens += input;
  total.outputTokens += output;
  total.cacheReadTokens += cr;
  total.cacheWriteTokens += cw;
  total.costUsd += cost;
  total.calls += 1;
  return cost;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, calls: 0 };
}

export function textOf(msg: ModelMessage): string {
  return msg.content
    .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function toolUses(msg: ModelMessage): ToolUseBlock[] {
  return msg.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
}

// ---------- errors ----------
/** Errors no retry can fix: the studio should stop and tell the Director. */
export function isFatalApiError(err: unknown): boolean {
  if (err instanceof ProviderError) return err.fatal;
  if (err instanceof OpenAICompatError) return err.status === 401 || err.status === 403 || err.status === 404;
  return (
    err instanceof Anthropic.AuthenticationError ||
    err instanceof Anthropic.PermissionDeniedError ||
    err instanceof Anthropic.NotFoundError ||
    (err instanceof Error && /api key|apiKey|authentication/i.test(err.message) && !(err instanceof Anthropic.APIError))
  );
}

/** Turn an SDK error into one plain sentence that says what to do. */
export function describeApiError(err: unknown, model?: string): string {
  const detail = err instanceof Error ? err.message : String(err);
  if (err instanceof ProviderError) return detail;
  if (err instanceof OpenAICompatError) {
    if (err.status === 401) return `The AI provider rejected the API key. Open Settings → AI provider and check the key. (${detail})`;
    if (err.status === 403) return `The AI provider refused access${model ? ` to ${model}` : ""}. Check the key's plan or credits. (${detail})`;
    if (err.status === 404) return `The AI provider couldn't find the model or the endpoint. Check the base URL and model names in Settings → AI provider. (${detail})`;
    if (err.status === 429) return `The AI provider is rate-limiting this key (or credits ran out). Wait a minute, then press Resume. (${detail})`;
    if (err.status === null) return `${detail}. Check the base URL in Settings → AI provider, then press Resume.`;
    return `AI provider error: ${detail}`;
  }
  if (err instanceof Anthropic.AuthenticationError)
    return "Claude rejected the API key. Open Settings → Claude API and paste a valid key.";
  if (err instanceof Anthropic.PermissionDeniedError)
    return `This API key isn't allowed to use ${model ?? "that model"}. Pick another model in the session's settings, or check the key's workspace in the Claude Console. (${detail})`;
  if (err instanceof Anthropic.NotFoundError) return `Model ${model ?? ""} wasn't found for this key. Pick another model in the session's settings.`;
  if (err instanceof Anthropic.RateLimitError) return "Claude is rate-limiting this key right now. Wait a minute, then press Resume.";
  if (err instanceof Anthropic.BadRequestError)
    return `Claude refused the request: ${detail}${/retention/i.test(detail) ? " (this model needs 30-day data retention on your organization; pick another model in the session's settings)" : ""}`;
  if (err instanceof Anthropic.InternalServerError) return "Claude's API had a server error. Press Resume to try again.";
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach the Claude API. Check your internet connection, then press Resume.";
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ""}: ${detail}`;
  if (/api key|apiKey|authentication/i.test(detail)) return "No Claude API key is set up. Open Settings → Claude API and paste your key, or switch to Demo mode.";
  return detail;
}
