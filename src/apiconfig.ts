// Claude API hookup for a local, single-user app: the Director pastes an API
// key in Settings; it is stored only on this machine (data/app-settings.json,
// readable by the owner only) and never sent back to the browser.
import fs from "node:fs";
import path from "node:path";
import { ClaudeProvider, describeApiError, DEFAULT_MODEL, type CallOptions, type ModelMessage, type ModelProvider } from "./llm.js";
import { DemoProvider } from "./mock.js";
import { DATA_DIR, readJsonSync, writeFileAtomic } from "./store.js";

export type ApiMode = "claude" | "demo";

interface StoredSettings {
  mode: ApiMode;
  apiKey?: string;
}

export interface ApiStatus {
  mode: ApiMode;
  /** Started with --demo: mode can't be switched from the UI. */
  demoForced: boolean;
  /** Where the key comes from: saved in GameForge, the ANTHROPIC_API_KEY env var, or nowhere. */
  keySource: "app" | "env" | "none";
  /** e.g. "sk-ant-…a1b2" - never the key itself. */
  keyHint: string | null;
  ready: boolean;
}

const FILE = path.join(DATA_DIR, "app-settings.json");

function hint(key: string): string {
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

/** The one ModelProvider every session uses; it routes to Claude or demo mode. */
export class ApiConfig implements ModelProvider {
  private settings: StoredSettings;
  private claude: ClaudeProvider | null = null;
  private demo = new DemoProvider();

  constructor(private demoForced: boolean) {
    this.settings = readJsonSync<StoredSettings>(FILE, { mode: "claude" });
    if (this.settings.mode !== "demo") this.settings.mode = "claude";
  }

  get mode(): ApiMode {
    return this.demoForced ? "demo" : this.settings.mode;
  }

  private envKey(): string | undefined {
    return process.env.ANTHROPIC_API_KEY?.trim() || undefined;
  }

  status(): ApiStatus {
    const app = this.settings.apiKey;
    const env = this.envKey();
    const keySource = app ? "app" : env ? "env" : "none";
    const key = app ?? env;
    return {
      mode: this.mode,
      demoForced: this.demoForced,
      keySource,
      keyHint: key ? hint(key) : null,
      ready: this.mode === "demo" || keySource !== "none",
    };
  }

  call(o: CallOptions): Promise<ModelMessage> {
    return this.mode === "demo" ? this.demo.call(o) : this.claudeProvider().call(o);
  }

  private claudeProvider(): ClaudeProvider {
    if (!this.claude) this.claude = new ClaudeProvider(this.settings.apiKey);
    return this.claude;
  }

  private async persist(): Promise<void> {
    await writeFileAtomic(FILE, JSON.stringify(this.settings, null, 2));
    try {
      fs.chmodSync(FILE, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
  }

  async update(change: { apiKey?: string; clearKey?: boolean; mode?: ApiMode }): Promise<ApiStatus> {
    if (change.clearKey) delete this.settings.apiKey;
    if (typeof change.apiKey === "string" && change.apiKey.trim()) {
      const key = change.apiKey.trim();
      if (/\s/.test(key) || key.length < 20) throw new Error("That doesn't look like an API key. Copy the whole key from the Claude Console.");
      this.settings.apiKey = key;
    }
    if (change.mode === "claude" || change.mode === "demo") {
      if (this.demoForced && change.mode === "claude") throw new Error("GameForge was started with --demo. Restart it without --demo to use Claude.");
      this.settings.mode = change.mode;
    }
    this.claude = null; // next call picks up the new key
    await this.persist();
    return this.status();
  }

  /** Check the key and model access with a free Models API lookup. */
  async test(model = DEFAULT_MODEL, apiKey?: string): Promise<{ ok: boolean; message: string }> {
    const provider = apiKey?.trim() ? new ClaudeProvider(apiKey.trim()) : this.claudeProvider();
    try {
      const m = await provider.client.models.retrieve(model);
      return { ok: true, message: `Connected. Your key can use ${m.display_name} (${m.id}).` };
    } catch (err) {
      return { ok: false, message: describeApiError(err, model) };
    }
  }
}
