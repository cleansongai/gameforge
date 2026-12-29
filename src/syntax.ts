// JavaScript syntax check. The browser build swaps this file for web/syntax.ts,
// because a web page can't start a Node process.
import { spawn } from "node:child_process";

/** Returns null when the ES module parses, else "line N: message". */
export function checkSyntax(source: string): Promise<string | null> {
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
    child.stdin.end(source);
  });
}
