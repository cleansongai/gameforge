// Local accounts: GameForge runs on your own machine, so "logging on" is a
// username + password checked against scrypt hashes in data/users.json.
import crypto from "node:crypto";
import path from "node:path";
import type { Request, Response, NextFunction } from "express";
import { DATA_DIR, readJsonSync, writeJson } from "./store.js";

interface UserRecord {
  username: string;
  salt: string;
  hash: string;
  createdAt: string;
}
interface TokenRecord {
  username: string;
  expires: number;
}

const USERS_FILE = path.join(DATA_DIR, "users.json");
const TOKENS_FILE = path.join(DATA_DIR, "tokens.json");
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
const COOKIE = "gf_token";

const users: Record<string, UserRecord> = readJsonSync(USERS_FILE, {});
const tokens: Record<string, TokenRecord> = readJsonSync(TOKENS_FILE, {});

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

export function validUsername(u: string): boolean {
  return /^[a-zA-Z0-9_.-]{3,32}$/.test(u);
}

export async function register(username: string, password: string): Promise<string> {
  if (!validUsername(username)) throw new Error("Username: 3-32 letters, digits, . _ or -");
  if (password.length < 8) throw new Error("Password must be at least 8 characters");
  const key = username.toLowerCase();
  if (users[key]) throw new Error("That username is taken");
  const salt = crypto.randomBytes(16).toString("hex");
  users[key] = { username, salt, hash: hashPassword(password, salt), createdAt: new Date().toISOString() };
  await writeJson(USERS_FILE, users);
  return issueToken(username);
}

export async function login(username: string, password: string): Promise<string> {
  const rec = users[username.toLowerCase()];
  if (!rec) throw new Error("Wrong username or password");
  const a = Buffer.from(hashPassword(password, rec.salt), "hex");
  const b = Buffer.from(rec.hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error("Wrong username or password");
  return issueToken(rec.username);
}

async function issueToken(username: string): Promise<string> {
  const token = crypto.randomBytes(32).toString("hex");
  tokens[token] = { username, expires: Date.now() + TOKEN_TTL_MS };
  await writeJson(TOKENS_FILE, tokens);
  return token;
}

export async function logout(token: string | undefined): Promise<void> {
  if (token && tokens[token]) {
    delete tokens[token];
    await writeJson(TOKENS_FILE, tokens);
  }
}

export function readToken(req: Request): string | undefined {
  const cookie = req.headers.cookie ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

export function setTokenCookie(res: Response, token: string): void {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TOKEN_TTL_MS / 1000}`,
  );
}

export function clearTokenCookie(res: Response): void {
  res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

export function userFromRequest(req: Request): string | null {
  const t = readToken(req);
  if (!t) return null;
  const rec = tokens[t];
  if (!rec || rec.expires < Date.now()) return null;
  return rec.username;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const user = userFromRequest(req);
  if (!user) {
    res.status(401).json({ error: "Not logged in" });
    return;
  }
  res.locals.user = user;
  next();
}
