// Live updates to the browser over Server-Sent Events.
import type { Response } from "express";

type Client = { res: Response; user: string };
const clients = new Map<string, Set<Client>>(); // sessionId -> clients

export function subscribe(sessionId: string, user: string, res: Response): () => void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  const client = { res, user };
  if (!clients.has(sessionId)) clients.set(sessionId, new Set());
  clients.get(sessionId)!.add(client);
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  return () => {
    clearInterval(ping);
    clients.get(sessionId)?.delete(client);
  };
}

export function emit(sessionId: string, event: string, data: unknown): void {
  const set = clients.get(sessionId);
  if (!set) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of set) c.res.write(payload);
}

export function closeAll(): void {
  for (const set of clients.values()) for (const c of set) c.res.end();
  clients.clear();
}
