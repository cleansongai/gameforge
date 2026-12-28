// The project workspace the studio builds the game in. Every path that comes
// from a model is untrusted: it is resolved and confined to the workspace root.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { writeFileAtomic } from "./store.js";

const MAX_FILE_BYTES = 400_000;
const IGNORED = new Set([".git", "node_modules"]);

export class Workspace {
  readonly root: string;
  // Per-file lock so two agents writing the same file at once serialise.
  private locks = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.root = path.resolve(root);
    fs.mkdirSync(this.root, { recursive: true });
  }

  resolve(rel: string): string {
    if (typeof rel !== "string" || rel.length === 0 || rel.length > 300) throw new Error("Invalid path");
    if (rel.includes("\0")) throw new Error("Invalid path");
    const target = path.resolve(this.root, rel.replace(/^\/+/, ""));
    const relative = path.relative(this.root, target);
    if (relative === "" || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error(`Path escapes the project root: ${rel}`);
    }
    // Refuse symlinks inside the workspace that point outside it.
    let probe = target;
    while (probe.startsWith(this.root) && probe !== this.root) {
      if (fs.existsSync(probe)) {
        const real = fs.realpathSync(probe);
        if (!real.startsWith(fs.realpathSync(this.root))) throw new Error(`Path escapes the project root: ${rel}`);
        break;
      }
      probe = path.dirname(probe);
    }
    return target;
  }

  private async withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(file) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    this.locks.set(file, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(file) === next) this.locks.delete(file);
    }
  }

  async listFiles(): Promise<Array<{ path: string; bytes: number }>> {
    const out: Array<{ path: string; bytes: number }> = [];
    const walk = async (dir: string) => {
      let entries: fs.Dirent[] = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (IGNORED.has(e.name) || e.name.endsWith(".tmp")) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.isFile()) out.push({ path: path.relative(this.root, full).split(path.sep).join("/"), bytes: (await fsp.stat(full)).size });
      }
    };
    await walk(this.root);
    return out;
  }

  async tree(): Promise<string> {
    const files = await this.listFiles();
    if (files.length === 0) return "(empty project)";
    return files.map((f) => `${f.path} (${f.bytes} B)`).join("\n");
  }

  async read(rel: string, startLine?: number, endLine?: number): Promise<string> {
    const file = this.resolve(rel);
    const text = await fsp.readFile(file, "utf8");
    const lines = text.split("\n");
    const s = Math.max(1, startLine ?? 1);
    const e = Math.min(lines.length, endLine ?? lines.length);
    return lines
      .slice(s - 1, e)
      .map((l, i) => `${String(s + i).padStart(4)}| ${l}`)
      .join("\n");
  }

  async readRaw(rel: string): Promise<string> {
    return fsp.readFile(this.resolve(rel), "utf8");
  }

  async write(rel: string, content: string): Promise<string> {
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error(`File too large (max ${MAX_FILE_BYTES} bytes); split it into modules`);
    const file = this.resolve(rel);
    await this.withLock(file, () => writeFileAtomic(file, content));
    return `Wrote ${rel} (${content.split("\n").length} lines)`;
  }

  async edit(rel: string, oldText: string, newText: string): Promise<string> {
    const file = this.resolve(rel);
    return this.withLock(file, async () => {
      const text = await fsp.readFile(file, "utf8");
      const count = text.split(oldText).length - 1;
      if (count === 0) throw new Error(`old_text not found in ${rel}. Read the file again and copy the text exactly.`);
      if (count > 1) throw new Error(`old_text occurs ${count} times in ${rel}; include more surrounding lines so it is unique.`);
      await writeFileAtomic(file, text.replace(oldText, () => newText));
      return `Edited ${rel}`;
    });
  }

  async remove(rel: string): Promise<string> {
    const file = this.resolve(rel);
    await this.withLock(file, () => fsp.rm(file, { force: true }));
    return `Deleted ${rel}`;
  }

  async search(pattern: string): Promise<string> {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch {
      throw new Error("Invalid regular expression");
    }
    const hits: string[] = [];
    for (const f of await this.listFiles()) {
      if (f.bytes > MAX_FILE_BYTES) continue;
      const lines = (await this.readRaw(f.path)).split("\n");
      lines.forEach((l, i) => {
        if (re.test(l) && hits.length < 200) hits.push(`${f.path}:${i + 1}: ${l.trim().slice(0, 200)}`);
      });
    }
    return hits.length ? hits.join("\n") : "No matches";
  }

  // Static checks for a no-build web game: JS syntax (via `node --check`),
  // relative import resolution, named-export existence, and the HTML entry point.
  async check(): Promise<string> {
    const files = await this.listFiles();
    const problems: string[] = [];
    const jsFiles = files.filter((f) => /\.(m?js)$/.test(f.path));
    const exportsOf = new Map<string, Set<string> | "any">();

    for (const f of jsFiles) {
      const full = this.resolve(f.path);
      const err = await nodeCheck(full);
      if (err) problems.push(`SYNTAX ${f.path}: ${err}`);
      const src = await fsp.readFile(full, "utf8");
      exportsOf.set(f.path, collectExports(src));
    }

    for (const f of jsFiles) {
      const src = await this.readRaw(f.path);
      for (const imp of collectImports(src)) {
        if (!imp.spec.startsWith(".")) {
          if (!/^https?:/.test(imp.spec)) problems.push(`IMPORT ${f.path}: bare specifier "${imp.spec}" will not resolve without a bundler`);
          continue;
        }
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(f.path), imp.spec));
        if (!exportsOf.has(target)) {
          problems.push(`IMPORT ${f.path}: "${imp.spec}" -> ${target} does not exist${target.endsWith(".js") ? "" : " (did you forget the .js extension?)"}`);
          continue;
        }
        const ex = exportsOf.get(target)!;
        if (ex === "any") continue;
        for (const name of imp.names) {
          if (!ex.has(name)) problems.push(`IMPORT ${f.path}: "${name}" is not exported by ${target} (exports: ${[...ex].join(", ") || "none"})`);
        }
      }
    }

    const index = files.find((f) => f.path === "index.html");
    if (!index) problems.push("ENTRY index.html is missing");
    else {
      const html = await this.readRaw("index.html");
      for (const m of html.matchAll(/<script[^>]*src=["']([^"']+)["']/g)) {
        const rel = m[1].replace(/^\.\//, "");
        if (!/^https?:/.test(rel) && !files.some((f) => f.path === rel)) problems.push(`ENTRY index.html references missing script ${m[1]}`);
        if (/^https?:/.test(rel)) problems.push(`ENTRY index.html loads a remote script (${m[1]}); the studio ships without external dependencies`);
      }
    }

    return problems.length
      ? `check_project found ${problems.length} problem(s):\n${problems.join("\n")}`
      : `check_project passed: ${jsFiles.length} JS file(s) parse, all relative imports and named exports resolve, entry point OK.`;
  }
}

function nodeCheck(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    // Workspace .js files are ES modules; `--input-type=module` only applies to
    // stdin, so the source is piped in rather than passed as a path.
    const child = spawn(process.execPath, ["--check", "--input-type=module"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      if (code === 0) resolve(null);
      else {
        const line = err.match(/\[stdin\]:(\d+)/)?.[1];
        const msg = err.split("\n").find((l) => /^\w*Error:/.test(l.trim())) ?? "syntax error";
        resolve(`${line ? `line ${line}: ` : ""}${msg.trim()}`);
      }
    });
    child.on("error", () => resolve(null));
    fsp.readFile(file, "utf8").then((src) => child.stdin.end(src), () => child.stdin.end(""));
  });
}

function collectExports(src: string): Set<string> | "any" {
  const names = new Set<string>();
  if (/export\s+\*\s+from/.test(src)) return "any";
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+(?:const|let|var)\s*\{([^}]*)\}/g))
    for (const part of m[1].split(",")) {
      const n = part.split(":").pop()!.split("=")[0].trim();
      if (n) names.add(n);
    }
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g))
    for (const part of m[1].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const asMatch = p.match(/\bas\s+([\w$]+)$/);
      names.add(asMatch ? asMatch[1] : p.split(/\s+/)[0]);
    }
  if (/export\s+default\b/.test(src)) names.add("default");
  return names;
}

function collectImports(src: string): Array<{ spec: string; names: string[] }> {
  const out: Array<{ spec: string; names: string[] }> = [];
  const re = /import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']|import\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of src.matchAll(re)) {
    if (m[3] || m[4]) {
      out.push({ spec: (m[3] ?? m[4])!, names: [] });
      continue;
    }
    const clause = m[1].trim();
    const spec = m[2];
    const names: string[] = [];
    if (clause.startsWith("*")) {
      out.push({ spec, names });
      continue;
    }
    const braces = clause.match(/\{([\s\S]*)\}/);
    const beforeBrace = clause.split("{")[0].replace(/,\s*$/, "").trim();
    if (beforeBrace && !beforeBrace.startsWith("*")) names.push("default");
    if (braces)
      for (const part of braces[1].split(",")) {
        const p = part.trim();
        if (p) names.push(p.split(/\s+as\s+/)[0].trim());
      }
    out.push({ spec, names });
  }
  return out;
}
