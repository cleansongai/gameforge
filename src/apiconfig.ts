// AI provider hookup for a local, single-user app. Four modes:
//  - claude: the Claude API with the Director's key (best results; all features)
//  - openai: any OpenAI-compatible endpoint (OpenCode Zen, OpenRouter, OpenAI, Ollama, LM Studio...)
//  - mcp:    GameForge calls no model; the Director's own Claude Code connects to it (see mcp.ts)
//  - demo:   scripted agents, no API calls
// Keys are stored only on this machine (data/app-settings.json, owner-only)
// and are never sent back to the browser.
import fs from "node:fs";
import path from "node:path";
import { ClaudeProvider, describeApiError, DEFAULT_MODEL, setExtraPrice, type CallOptions, type ModelMessage, type ModelProvider } from "./llm.js";
import { DemoProvider } from "./mock.js";
import { OpenAICompatProvider } from "./openai.js";
import { DATA_DIR, readJsonSync, writeFileAtomic } from "./store.js";

export type ApiMode = "claude" | "openai" | "mcp" | "demo";

export interface OpenAIPreset {
  id: string;
  label: string;
  baseUrl: string;
  modelsUrl?: string;
  keyUrl?: string;
  needsKey: boolean;
  hint: string;
}

export const OPENAI_PRESETS: OpenAIPreset[] = [
  {
    id: "opencode",
    label: "OpenCode Zen",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    modelsUrl: "https://opencode.ai/inference/v1/models",
    keyUrl: "https://opencode.ai/console",
    needsKey: true,
    hint: "Create a key in the OpenCode Console. Use models served on the chat-completions endpoint (e.g. Kimi, GLM, DeepSeek, Qwen). Free models only work inside OpenCode itself.",
  },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys", needsKey: true, hint: "Model ids look like vendor/model." },
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", keyUrl: "https://platform.openai.com/api-keys", needsKey: true, hint: "" },
  { id: "ollama", label: "Ollama (local)", baseUrl: "http://localhost:11434/v1", needsKey: false, hint: "Runs on your computer; no key needed. Pick a model with tool-calling support." },
  { id: "lmstudio", label: "LM Studio (local)", baseUrl: "http://localhost:1234/v1", needsKey: false, hint: "Start LM Studio's local server first. Pick a model with tool-calling support." },
  { id: "custom", label: "Other OpenAI-compatible", baseUrl: "", needsKey: false, hint: "Any server with a /chat/completions endpoint that supports tool calls." },
];

interface OpenAISettings {
  preset: string;
  baseUrl: string;
  modelsUrl?: string;
  apiKey?: string;
  cosModel: string;
  agentModel: string;
  /** $ per million tokens, so session budget caps still work. 0 = untracked. */
  priceIn: number;
  priceOut: number;
  maxTokens: number;
}

interface StoredSettings {
  mode: ApiMode;
  apiKey?: string; // Claude
  openai?: OpenAISettings;
}

export interface ApiStatus {
  mode: ApiMode;
  /** Started with --demo: mode can't be switched from the UI. */
  demoForced: boolean;
  /** Claude key: saved in GameForge, the ANTHROPIC_API_KEY env var, or nowhere. */
  keySource: "app" | "env" | "none";
  /** e.g. "sk-ant-…a1b2" - never the key itself. */
  keyHint: string | null;
  openai: Omit<OpenAISettings, "apiKey"> & { keyHint: string | null };
  presets: OpenAIPreset[];
  ready: boolean;
  /** One line describing what's connected, for the UI chip and logs. */
  label: string;
}

export interface OpenAIChange {
  preset?: string;
  baseUrl?: string;
  apiKey?: string;
  clearKey?: boolean;
  cosModel?: string;
  agentModel?: string;
  priceIn?: number;
  priceOut?: number;
  maxTokens?: number;
}

const FILE = path.join(DATA_DIR, "app-settings.json");

function hint(key: string): string {
  return key.length > 12 ? `${key.slice(0, 7)}…${key.slice(-4)}` : "…" + key.slice(-2);
}

function defaultOpenAI(): OpenAISettings {
  const p = OPENAI_PRESETS[0];
  return { preset: p.id, baseUrl: p.baseUrl, modelsUrl: p.modelsUrl, cosModel: "", agentModel: "", priceIn: 0, priceOut: 0, maxTokens: 32000 };
}

function validBaseUrl(u: string): string {
  const url = new URL(u.trim()); // throws on garbage
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The base URL must start with https:// or http://");
  return url.toString().replace(/\/+$/, "");
}

/** The one ModelProvider every session uses; it routes to the selected provider. */
export class ApiConfig implements ModelProvider {
  private settings: StoredSettings;
  private claude: ClaudeProvider | null = null;
  private oai: OpenAICompatProvider | null = null;
  private demo = new DemoProvider();

  constructor(private demoForced: boolean) {
    this.settings = readJsonSync<StoredSettings>(FILE, { mode: "claude" });
    if (!["claude", "openai", "mcp", "demo"].includes(this.settings.mode)) this.settings.mode = "claude";
    this.settings.openai = { ...defaultOpenAI(), ...this.settings.openai };
    this.applyPrices();
  }

  get mode(): ApiMode {
    return this.demoForced ? "demo" : this.settings.mode;
  }

  private get o(): OpenAISettings {
    return this.settings.openai!;
  }

  private envKey(): string | undefined {
    return process.env.ANTHROPIC_API_KEY?.trim() || undefined;
  }

  status(): ApiStatus {
    const app = this.settings.apiKey;
    const env = this.envKey();
    const keySource = app ? "app" : env ? "env" : "none";
    const key = app ?? env;
    const { apiKey: oaiKey, ...openai } = this.o;
    const preset = OPENAI_PRESETS.find((p) => p.id === openai.preset);
    const openaiReady = !!openai.baseUrl && !!openai.cosModel && !!openai.agentModel && (!!oaiKey || !preset?.needsKey);
    const mode = this.mode;
    const ready = mode === "demo" || mode === "mcp" || (mode === "claude" ? keySource !== "none" : openaiReady);
    const label =
      mode === "demo" ? "Demo mode" : mode === "mcp" ? "Claude Code" : mode === "claude" ? "Claude API" : `${preset && preset.id !== "custom" ? preset.label : "OpenAI-compatible"}${openai.cosModel ? ` · ${openai.cosModel}` : ""}`;
    return {
      mode,
      demoForced: this.demoForced,
      keySource,
      keyHint: key ? hint(key) : null,
      openai: { ...openai, keyHint: oaiKey ? hint(oaiKey) : null },
      presets: OPENAI_PRESETS,
      ready,
      label,
    };
  }

  async call(o: CallOptions): Promise<ModelMessage> {
    if (this.mode === "mcp") throw new Error("The studio is being run from Claude Code.");
    if (this.mode === "demo") return this.demo.call(o);
    if (this.mode === "openai") return this.openaiProvider().call(o);
    return this.claudeProvider().call(o);
  }

  private claudeProvider(): ClaudeProvider {
    if (!this.claude) this.claude = new ClaudeProvider(this.settings.apiKey);
    return this.claude;
  }

  private openaiProvider(cfg: OpenAISettings = this.o): OpenAICompatProvider {
    if (cfg !== this.o) return new OpenAICompatProvider(cfg);
    if (!this.oai) this.oai = new OpenAICompatProvider(cfg);
    return this.oai;
  }

  private applyPrices(): void {
    for (const m of [this.o.cosModel, this.o.agentModel]) if (m) setExtraPrice(m, this.o.priceIn, this.o.priceOut);
  }

  private async persist(): Promise<void> {
    await writeFileAtomic(FILE, JSON.stringify(this.settings, null, 2));
    try {
      fs.chmodSync(FILE, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
  }

  /** Apply an OpenAI-compatible change to a copy of the settings (used by update and by test-before-save). */
  private mergeOpenAI(c: OpenAIChange | undefined): OpenAISettings {
    const next = { ...this.o };
    if (!c) return next;
    if (c.preset && c.preset !== next.preset) {
      const p = OPENAI_PRESETS.find((x) => x.id === c.preset);
      if (!p) throw new Error("Unknown provider preset");
      next.preset = p.id;
      next.baseUrl = p.baseUrl;
      next.modelsUrl = p.modelsUrl;
      // A key for one provider is useless on another.
      delete next.apiKey;
      next.cosModel = next.agentModel = "";
    }
    if (typeof c.baseUrl === "string" && c.baseUrl.trim() && c.baseUrl.trim() !== next.baseUrl) {
      next.baseUrl = validBaseUrl(c.baseUrl);
      const p = OPENAI_PRESETS.find((x) => x.id === next.preset);
      next.modelsUrl = p && p.baseUrl === next.baseUrl ? p.modelsUrl : undefined;
    }
    if (c.clearKey) delete next.apiKey;
    if (typeof c.apiKey === "string" && c.apiKey.trim()) {
      if (/\s/.test(c.apiKey.trim())) throw new Error("That doesn't look like an API key: it contains spaces.");
      next.apiKey = c.apiKey.trim();
    }
    const model = (m: unknown) => (typeof m === "string" && /^[\w.:/@+-]{1,128}$/.test(m.trim()) ? m.trim() : undefined);
    if (c.cosModel !== undefined) next.cosModel = model(c.cosModel) ?? "";
    if (c.agentModel !== undefined) next.agentModel = model(c.agentModel) ?? "";
    const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : undefined);
    next.priceIn = num(c.priceIn, 1000) ?? next.priceIn;
    next.priceOut = num(c.priceOut, 1000) ?? next.priceOut;
    next.maxTokens = Math.round(num(c.maxTokens, 200000) ?? next.maxTokens) || 32000;
    return next;
  }

  async update(change: { apiKey?: string; clearKey?: boolean; mode?: ApiMode; openai?: OpenAIChange }): Promise<ApiStatus> {
    if (change.clearKey) delete this.settings.apiKey;
    if (typeof change.apiKey === "string" && change.apiKey.trim()) {
      const key = change.apiKey.trim();
      if (/\s/.test(key) || key.length < 20) throw new Error("That doesn't look like an API key. Copy the whole key from the Claude Console.");
      this.settings.apiKey = key;
    }
    if (change.openai) this.settings.openai = this.mergeOpenAI(change.openai);
    if (change.mode) {
      if (this.demoForced && change.mode !== "demo") throw new Error("GameForge was started with --demo. Restart it without --demo to use a real AI provider.");
      this.settings.mode = change.mode;
    }
    this.claude = null; // next call picks up the new settings
    this.oai = null;
    this.applyPrices();
    await this.persist();
    return this.status();
  }

  /** Check the Claude key and model access with a free Models API lookup. */
  async test(model = DEFAULT_MODEL, apiKey?: string): Promise<{ ok: boolean; message: string }> {
    const provider = apiKey?.trim() ? new ClaudeProvider(apiKey.trim()) : this.claudeProvider();
    try {
      const m = await provider.client.models.retrieve(model);
      return { ok: true, message: `Connected. Your key can use ${m.display_name} (${m.id}).` };
    } catch (err) {
      return { ok: false, message: describeApiError(err, model) };
    }
  }

  /** List models on an OpenAI-compatible endpoint, with unsaved form values applied. */
  async openaiModels(change?: OpenAIChange): Promise<{ ok: boolean; models: string[]; message: string }> {
    let cfg: OpenAISettings;
    try {
      cfg = this.mergeOpenAI(change);
    } catch (err) {
      return { ok: false, models: [], message: err instanceof Error ? err.message : String(err) };
    }
    if (!cfg.baseUrl) return { ok: false, models: [], message: "Enter the provider's base URL first." };
    try {
      const models = await this.openaiProvider(cfg).listModels(AbortSignal.timeout(20_000));
      const missing = [cfg.cosModel, cfg.agentModel].filter((m) => m && models.length && !models.includes(m));
      return {
        ok: missing.length === 0,
        models,
        message: missing.length
          ? `Connected, but this provider doesn't list ${missing.join(" or ")}. Pick a model from the list.`
          : `Connected. ${models.length} model${models.length === 1 ? "" : "s"} available.`,
      };
    } catch (err) {
      return { ok: false, models: [], message: describeApiError(err) };
    }
  }
}
