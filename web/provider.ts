// Runs the studio on the viewer's own Claude plan, through claude.ai's `sample` capability.
import { ProviderError, type CallOptions, type ModelMessage, type ModelProvider } from "../src/llm.js";
import { buildTurns, parseReply } from "./protocol.js";

interface SampleResult {
  text: string;
  truncated: boolean;
  modelApplied?: string;
}
type Sample = (input: unknown, options: Record<string, unknown>) => Promise<SampleResult>;
type Capabilities = { use(name: string): Promise<unknown> };

export const claudeUse = async <T>(name: string): Promise<T | null> => {
  const c = (window as unknown as { claude?: Capabilities }).claude;
  return c ? ((await c.use(name).catch(() => null)) as T | null) : null;
};

const EXPLAIN: Record<string, string> = {
  not_granted: "GameForge needs your permission to use Claude. Reload this page and choose Allow when it asks.",
  sampling_disabled: "Claude isn't available to artifacts on this account.",
  session_expired: "Your Claude sign-in expired. Sign in again.",
  prompt_too_large: "This conversation grew too long for one request. Pause, then start a new session with your GDD.",
  empty_completion: "Claude sent back an empty answer.",
  upstream_error: "The connection to Claude was interrupted.",
};

let ids = 0;

export class SampleProvider implements ModelProvider {
  private sample = claudeUse<Sample>("sample");
  constructor(private onFallback: (asked: string) => void) {}

  available(): Promise<boolean> {
    return this.sample.then((s) => !!s);
  }

  async call(o: CallOptions): Promise<ModelMessage> {
    const sample = await this.sample;
    if (!sample) throw new ProviderError("This view can't reach Claude. Open the page on claude.ai, or switch to Demo mode in Settings.", true);
    const turns = buildTurns(o.system, o.tools, o.messages);
    let shown = 0;
    let r: SampleResult;
    try {
      r = await sample(turns, {
        cache: false,
        signal: o.signal,
        model: o.model,
        modelTier: o.actor.kind === "cos" ? "complex" : "default",
        effort: o.effort === "xhigh" || o.effort === "max" ? "high" : o.effort,
        onText: ({ text }: { text: string }) => {
          // Stream only the message, never the tool calls that follow it.
          const cut = text.search(/^<{1,3}(?:call|$)/m);
          const visible = cut < 0 ? text : text.slice(0, cut);
          if (visible.length > shown) o.onText?.(visible.slice(shown));
          shown = Math.max(shown, visible.length);
        },
      });
    } catch (e) {
      const { code, message, reason } = e as { code?: string; message?: string; reason?: string };
      if (code === "refused") return this.message(o, [], "refusal", turns, "");
      if (code === "rate_limited")
        throw new ProviderError(
          reason === "usage_limit" ? "You've reached your Claude plan's usage limit. Everything is saved; come back when it resets." : "Claude is getting too many requests from this page. Wait a minute.",
          true,
        );
      throw new ProviderError(EXPLAIN[code ?? ""] ?? `Claude couldn't answer (${code ?? "unknown"}): ${message ?? ""}`, true);
    }
    if (r.modelApplied !== o.model) this.onFallback(o.model);
    const { text, calls, cutOff } = parseReply(r.text, o.tools, r.truncated);
    const content: unknown[] = text ? [{ type: "text", text }] : [];
    // Finished calls in a cut-off reply still run; the model carries on from their results.
    const list = calls.length || !cutOff ? calls : [{ name: cutOff, input: {} }];
    for (const c of list) content.push({ type: "tool_use", id: `toolu_web_${Date.now().toString(36)}_${ids++}`, name: c.name, input: c.input });
    return this.message(o, content, calls.length ? "tool_use" : cutOff ? "max_tokens" : "end_turn", turns, r.text);
  }

  private message(o: CallOptions, content: unknown[], stop_reason: string, turns: Array<{ content: string }>, reply: string): ModelMessage {
    // claude.ai doesn't report tokens: estimate them so the budget cap still works as a brake.
    const tokens = (n: number) => Math.round(n / 3.5);
    return {
      id: `msg_web_${ids++}`,
      type: "message",
      role: "assistant",
      model: o.model,
      content,
      stop_reason,
      stop_sequence: null,
      usage: { input_tokens: tokens(turns.reduce((n, t) => n + t.content.length, 0)), output_tokens: tokens(reply.length), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as ModelMessage;
  }
}
