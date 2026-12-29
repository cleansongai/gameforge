// Builds the one-page version of GameForge into dist-web/ (npm run build:web).
// Same UI and studio code as the local app; web/shims stands in for Node.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = (...p) => path.join(root, ...p);
const out = at("dist-web");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);

const shim = { "node:fs": "fs", "node:fs/promises": "fs", "node:path": "path", "node:crypto": "crypto", "@anthropic-ai/sdk": "anthropic" };
await build({
  entryPoints: [at("web/main.ts")],
  outfile: path.join(out, "studio.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  charset: "utf8",
  legalComments: "none",
  inject: [at("web/shims/globals.ts")],
  logLevel: "warning",
  plugins: [{
    name: "browser",
    setup(b) {
      b.onResolve({ filter: /^(node:.*|@anthropic-ai\/sdk)$/ }, (a) => (shim[a.path] ? { path: at("web/shims", `${shim[a.path]}.ts`) } : { errors: [{ text: `No browser stand-in for ${a.path}` }] }));
      b.onResolve({ filter: /^\.\/syntax\.js$/ }, () => ({ path: at("web/syntax.ts") }));
      b.onResolve({ filter: /^virtual:skills$/ }, () => ({ path: "skills", namespace: "virtual" }));
      b.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
        loader: "json",
        contents: JSON.stringify(Object.fromEntries(fs.readdirSync(at("skills")).filter((f) => f.endsWith(".md")).map((f) => [f, fs.readFileSync(at("skills", f), "utf8")]))),
      }));
    },
  }],
});

let html = fs.readFileSync(at("public/index.html"), "utf8");
const swap = (a, b) => {
  if (!html.includes(a)) throw new Error(`public/index.html no longer contains: ${a}`);
  html = html.replace(a, b);
};
swap("<title>GameForge</title>", `<title>GameForge</title>
<meta name="claude:search" content="GameForge, an AI game studio in one page. Describe a game or upload a design document; a Chief of Staff agent writes the design with you, plans production and runs a team of specialist agents that build a playable browser game. Shows a chat, a task board, the team, project files and a live game preview on a dark screen." />`);
swap('<script src="app.js"></script>', '<script type="module" src="studio.js"></script>\n<script type="module" src="app.js"></script>');
swap('title="Settings">⚙ Settings</button>', 'title="Settings">⚙ Settings</button>\n    <claude-share></claude-share>');
fs.writeFileSync(path.join(out, "index.html"), html);
for (const f of ["app.js", "styles.css"]) fs.copyFileSync(at("public", f), path.join(out, f));
for (const f of fs.readdirSync(out)) console.log(`${(fs.statSync(path.join(out, f)).size / 1024).toFixed(0).padStart(5)} KB  dist-web/${f}`);
