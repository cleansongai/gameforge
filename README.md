# ⚒ GameForge

An AI game studio harness. A **Chief of Staff (CoS)** agent works with you, the Director, to build a Game Design Document. It then plans production and runs a **AAA-style team of 14 specialist sub-agents** across Design, Engineering, Art, Audio, QA and Release. Each specialist gets its own system prompt, its own skills and a task brief from the CoS.

Built on the Claude API (TypeScript SDK). Runs locally: a Node server plus a web UI.

## Quick start

```bash
npm install
```

**Try it free, with no API key.** Demo mode uses scripted agents that walk through the whole flow and build a small real game:

```bash
npm run demo
```

**Use your Claude Pro or Max plan, with no API key.** GameForge is also an MCP server, so your own Claude Code can connect to it and play the Chief of Staff:

1. Install [Claude Code](https://code.claude.com/docs/en/setup) and sign in with your Claude account.
2. Run `npm start`, open http://127.0.0.1:4173 and pick ⚙ Settings → AI provider → **Claude Code (Pro/Max)**.
3. In a second terminal, in this folder:

```bash
npm run claude
```

The first time, trust the folder and approve the `gameforge` server. Then say what you want to make, or name a session to continue.
- You talk to your Chief of Staff in Claude Code. The GameForge window is the live dashboard: GDD, board, files, the playable game and approvals. Notes you type there reach Claude Code at its next GameForge step.
- Specialists run as Claude Code sub-agents that can only use GameForge's tools.
- You can approve gates in the dashboard or in Claude Code, which asks you to confirm before it records your answer.
- Agents share your plan's normal usage limits. Lower **Parallel agents** in the session's ⚙ menu to use them more slowly. If you hit a limit, open the session again later.
- `npm run claude` ignores `ANTHROPIC_API_KEY`, because Claude Code would otherwise bill that key instead of using your plan.
- GameForge never sees your Claude sign-in. Claude Code connects to GameForge, not the other way round.
- To connect from any folder instead: `claude mcp add --scope user --transport http gameforge http://127.0.0.1:4173/mcp`

**Claude API mode** runs everything in the GameForge window, through your own API key:

```bash
npm start
```

Open http://127.0.0.1:4173. Pick ⚙ Settings → AI provider → **Claude API**, then paste a key from the [Claude Console](https://platform.claude.com/settings/keys). GameForge tests the key before saving it.
- The key is stored only on your computer, in `data/app-settings.json`, readable only by your user account. The app never sends it back to the browser.
- To remove the key, use **Remove saved key** in Settings.
- If `ANTHROPIC_API_KEY` is set in the environment, GameForge uses it whenever no key has been saved in the app.
- You can switch between **Claude Code**, **Claude API**, **OpenAI-compatible** and **Demo** mode in Settings at any time, without restarting.

**OpenAI-compatible providers** also work: OpenCode Zen, OpenRouter, OpenAI, Ollama, LM Studio, or any server with a `/chat/completions` endpoint that supports tool calls.
1. In ⚙ Settings → AI provider, pick **OpenAI-compatible** and choose a preset (or **Other** and type the base URL).
2. Paste the key. Local servers such as Ollama don't need one.
3. Press **Load models**, then pick a Chief of Staff model and a specialist model.
4. Optionally enter the model's price per million tokens, so each session's budget cap can track spend. At 0, spend isn't counted.
5. Press **Save & use**.

For OpenCode Zen, create a key in the [OpenCode Console](https://opencode.ai/console), and pick models that OpenCode serves on its chat-completions endpoint (Kimi, GLM, DeepSeek, Qwen and others).

Claude gives the best results: on other providers GameForge can't use adaptive thinking, server-side context compaction, prompt-cache hints or PDF reading. Very long sessions may hit the model's context limit, and uploaded PDF GDDs are skipped, so upload markdown or text instead. Pick strong models with reliable tool calling; small local models often can't drive a whole studio.

**Develop with live reload** (always-on dev server):

```bash
npm run dev        # real mode
npm run dev:demo   # demo mode
```

In dev mode:
- **CSS edits** in `public/` are swapped into the open page without a reload.
- **Other UI edits** in `public/` reload the browser.
- **Edits in `src/` or `skills/`** restart the server. Any session that was working is checkpointed first, then resumes by itself once the server is back, and the browser reloads on its own.
- A badge in the bottom-right corner shows the live-reload status.

GameForge is a local, single-user program: there is no sign-in. It only answers requests addressed to this computer.

## Web version (Claude artifact)

`npm run build:web` builds GameForge into one web page in `dist-web/`, made to be published as a Claude artifact. It runs the same Chief of Staff, specialists, gates and checkpoints inside the page:

- Agents run on the viewer's own Claude plan (or in Demo mode), so there is no key and nothing to install.
- Games are saved in that browser only. Use **Download project** in the Play tab to keep a copy.
- It can't read PDFs, use API keys or connect to Claude Code. Use the local app for those.

The browser stand-ins for the disk, the API and the server are in `web/`.

## Models and cost

The Chief of Staff makes the decisions, so it gets the strongest model. Specialists get a clear brief, their skills and a review, so they run on a model that costs about half as much per task.

| Role | Default | Why |
| --- | --- | --- |
| Chief of Staff | Opus 5.6, `medium` effort | Within 2 points of `high`, for about a quarter less |
| Specialists | Sonnet 5.6, `medium` effort | About half the cost per task of Opus 5.6 |

Independent results from [Artificial Analysis](https://artificialanalysis.ai/models/comparisons/claude-opus-5-6-vs-claude-sonnet-5-6), read in December 2026:

| Model, effort | Intelligence Index | Cost per benchmark task | Terminal-Bench 4.1 | FrontierCode-AA 2.0 |
| --- | --- | --- | --- | --- |
| Opus 5.6, low | 59 | $1.44 | 64.6% | 54.3% |
| Opus 5.6, medium | 59 | $1.62 | 66.2% | 52.9% |
| Opus 5.6, high | 61 | $2.20 | 67.7% | 53.2% |
| Sonnet 5.6, low | 46 | $0.56 | 46.0% | 44.6% |
| **Sonnet 5.6, medium** | 49 | $0.74 | 52.0% | 48.2% |
| Sonnet 5.6, high | 54 | $1.42 | 57.1% | 52.4% |
| [Haiku 5.5](https://artificialanalysis.ai/models/claude-haiku-5-5), max | 34 | $2.28 | 34.3% | 34.9% |

- **Want better specialists?** Choose Opus 5.6 at `low`, not Sonnet 5.6 at `high`: it costs the same and scores higher.
- **Haiku 5.5** is far cheaper per token, but scores much lower on long coding tasks. It also charges five times as much once a request passes 100K tokens.
- These are general benchmarks, not game-building tests. Your own costs depend on the game.

Each session has a **$25 budget cap**. You can change models, effort and the cap per session in ⚙ Settings. Claude Opus 5.6 needs your organization to have 30-day data retention; without it, pick Sonnet 5.6 for the Chief of Staff too. In Claude Code mode the same models are set in `studio/.claude/settings.json` and `studio/.claude/agents/gameforge-specialist.md`; type `/model` to change the Chief of Staff's for one session.

## The flow

1. **Open GameForge.** There is no sign-in. On first run, connect an AI provider (your Claude plan through Claude Code, a Claude API key, or an OpenAI-compatible provider such as OpenCode) or pick Demo mode.
2. **Pick a session** or start a new one. Every session resumes exactly where it stopped.
3. **GDD.** Either **upload** your own GDD (markdown, text or PDF), which the CoS maps into the studio's 14 GDD sections before asking about the gaps, or **build one from scratch** in a guided interview, section by section, with smart defaults. You sign off at the **GDD gate**.
4. **Production.** The CoS writes a milestone and task plan (you approve it at the **plan gate**). It then delegates tasks to specialists, running independent tasks **in parallel**, and reads every report. It also files follow-up tasks, runs a QA pass and asks you to sign off each **milestone**. You can watch progress on the Production board, the Team view and the live Activity feed. You can play the build in the **▶ Play** tab at any time. Runtime errors from the game show up there with a "Send to Chief of Staff" button.
5. **EMERGENCY CHECKPOINT** (⚙ Settings, in a session or on the sessions page). Use it before restarting your computer or updating the app. It stops every agent at a safe point, puts unfinished tasks back in the queue, writes everything to disk and snapshots each live project to `checkpoints/`. Then it tells you **"Safe to close"**. When you're back, press **Resume**.
   - Closing the app with Ctrl-C or SIGTERM, or logging out of the OS, runs the same checkpoint automatically.
   - After a hard crash, the session is recovered on the next start and can be resumed.
6. **Semi-autonomous by default.** You can set autonomy per session:
   - **Supervised:** you approve every round of delegation.
   - **Semi-autonomous:** the studio runs on its own and stops only at the GDD, plan and milestone gates.
   - **Full:** gates are approved automatically.
   - In every mode you can message the CoS mid-run. Your message is delivered at the next safe point. You can also Pause at any time.

## The team

| Department | Roles |
|---|---|
| Design | Lead Game Designer, Systems & Balance Designer, Level Designer, Narrative Designer, UX/UI Designer |
| Engineering | Technical Director, Gameplay Programmer, AI Programmer, UI Programmer |
| Art | Art Director, Technical Artist |
| Audio | Audio Designer & Composer |
| QA | QA Lead |
| Release | Release Engineer |

- **Roles** live in `src/roster.ts`: mission, files owned, role rules and skills.
- **Skills** are markdown files in `skills/`. For example: `html5-game-architecture`, `game-feel`, `webaudio`, `qa-testing` and `production-planning`.
- To add a skill, drop a new `.md` file into `skills/` and list it on a role.

Each specialist gets workspace tools: list, read, write, edit, delete and search files, plus `check_project`. `check_project` runs a JS syntax check on every module, checks that each import resolves and each imported name is really exported, and checks that the entry point works. Specialists finish by calling `submit_report`.

The default target is a **browser game**: HTML5 Canvas and vanilla ES modules, with no build step. That way it can be played right inside GameForge.

## How the safety works

- **Atomic writes everywhere.** Every write goes to a temp file, then fsync, then a rename. A forced quit can't leave a half-written file.
- **Safe-point history.** The CoS conversation is saved only after a complete assistant turn *and* all of its tool results. If a stop happens mid-delegation:
  - delegations that already finished keep their real reports;
  - delegations still running get an "interrupted" result and go back to *pending*.
  
  The conversation on disk is therefore always valid to resume.
- **Approval gates** hold the CoS's tool result until you answer. That state is persisted too, so a pending approval survives restarts.
- **Local only, no sign-in.**
  - The server listens on `127.0.0.1` and refuses requests addressed to any other host name, which blocks DNS-rebinding attacks.
  - The MCP endpoint refuses any request that comes from a web page.
  - Every other request that changes something must carry an `X-GameForge` header. A web page on another site can't add that header, so it can't drive your studio.
- **Clear API errors.** A rejected key, a model your key can't use, or a rate limit stops the studio with a plain message saying what to fix. Unfinished tasks go back in the queue, and you press Resume once it's sorted.
- **Untrusted paths.** Every file path a model supplies is confined to the session's workspace, symlinks included.
- **Sandboxed preview.** The game preview runs in a sandboxed iframe with no access to the GameForge API. It is served behind a per-session secret URL.

## Layout

```
src/server.ts     HTTP API, SSE, auth, game preview, signal handlers
src/cos.ts        Chief of Staff loop, gates, delegation, checkpoints, session registry
src/agents.ts     specialist sub-agent loop + workspace tools
src/roster.ts     departments, roles, role system prompts
src/mcp.ts        MCP server that lets Claude Code run the studio
studio/           The folder Claude Code opens: connection, permissions, specialist agent
src/apiconfig.ts  AI provider settings: key storage, Claude/OpenAI-compatible/Demo switch, connection tests
src/openai.ts     OpenAI-compatible provider: translates the studio's conversations to /chat/completions
src/llm.ts        Claude API calls (streaming, adaptive thinking, refusal fallbacks, compaction, caching), tool validation, cost tracking
src/workspace.ts  confined file ops + check_project
src/mock.ts       demo-mode scripted provider
src/dev.ts        dev-mode live reload
skills/           skill files loaded into agent prompts
public/           web UI (vanilla JS)
data/             users, sessions, workspaces, transcripts, checkpoints (git-ignored)
```

Each session's folder `data/sessions/<id>/` holds:
- `session.json`: state;
- `cos-history.json`: the CoS conversation;
- `workspace/`: the game;
- `agents/`: one transcript per specialist run;
- `activity.jsonl`;
- `checkpoints/`: the 5 most recent snapshots.

## Configuration

| Env var | Default | |
|---|---|---|
| `PORT` / `HOST` | `4173` / `127.0.0.1` | Bind address. Keep it on localhost: GameForge has no sign-in. |
| `ANTHROPIC_API_KEY` | unset | Used when no key has been saved in Settings |
| `GAMEFORGE_DATA` | `./data` | Where everything is stored |
| `GAMEFORGE_MOCK` | unset | `1` = demo mode (same as the `--demo` flag) |
| `GAMEFORGE_DEV` | unset | `1` = dev mode with live reload (same as the `--dev` flag) |
| `GAMEFORGE_DEMO_DELAY_MS` | `700` | Pacing of demo mode |
