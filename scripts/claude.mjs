// Opens the Director's own Claude Code in studio/, where it is set up to
// connect to GameForge. API credentials are left out of its environment, so it
// uses the Claude account it is signed in with (e.g. a Pro or Max plan).
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const studio = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "studio");
const env = { ...process.env };
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
  if (!env[name]) continue;
  delete env[name];
  console.log(`Ignoring ${name} for this run, so Claude Code uses the account you are signed in with.`);
}
if (!env.GAMEFORGE_URL && env.PORT) env.GAMEFORGE_URL = `http://127.0.0.1:${env.PORT}`;

// On Windows, claude can be a .cmd file, which only a shell can start.
const child = spawn("claude", process.argv.slice(2), { cwd: studio, env, stdio: "inherit", shell: process.platform === "win32" });
child.on("error", (err) => {
  console.error(
    err.code === "ENOENT"
      ? "Claude Code isn't installed. Install it from https://code.claude.com/docs/en/setup, then run this again."
      : `Couldn't start Claude Code: ${err.message}`,
  );
  process.exit(1);
});
// Ctrl-C belongs to Claude Code while it runs.
process.on("SIGINT", () => {});
child.on("exit", (code) => process.exit(code ?? 1));
