// Dev mode (npm run dev): live reload for the web UI.
// - Files in public/ change  -> CSS is swapped in place, anything else reloads the page.
// - The server itself restarts (tsx watch, on a src/ or skills/ change) -> the browser's
//   event stream reconnects, sees a new boot id, and reloads.
import fs from "node:fs";
import crypto from "node:crypto";
import type { Express, Response } from "express";

const BOOT_ID = crypto.randomBytes(8).toString("hex");

export function installDevReload(app: Express, publicDir: string): void {
  const clients = new Set<Response>();

  app.get("/__dev/events", (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(`retry: 500\nevent: hello\ndata: ${JSON.stringify({ bootId: BOOT_ID })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
    });
  });

  // Never let the browser cache UI files while developing.
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api/") && !req.path.startsWith("/play/")) res.setHeader("Cache-Control", "no-store");
    next();
  });

  let timer: NodeJS.Timeout | null = null;
  const changed = new Set<string>();
  fs.watch(publicDir, { recursive: true }, (_event, file) => {
    if (!file) return;
    changed.add(String(file));
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const files = [...changed];
      changed.clear();
      const kind = files.every((f) => f.endsWith(".css")) ? "css" : "full";
      console.log(`[dev] ${files.join(", ")} changed -> ${kind === "css" ? "hot-swapping CSS" : "reloading browser"}`);
      for (const c of clients) c.write(`event: change\ndata: ${JSON.stringify({ kind, files })}\n\n`);
    }, 80);
  });
}
