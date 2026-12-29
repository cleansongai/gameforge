// The studio's disk in the browser: files live in memory (so the code can read
// them synchronously) and everything under /data is saved to IndexedDB.
import { dirname, resolve } from "./path.js";

type Data = string | Uint8Array;
const PERSISTED = "/data/";
const files = new Map<string, Data>();
const dirs = new Set<string>(["/"]);
const dirty = new Set<string>();
let db: IDBDatabase | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let writing: Promise<void> = Promise.resolve();
let onError: (message: string) => void = () => {};

const err = (code: string, p: string) => Object.assign(new Error(`${code}: ${p}`), { code });
const sizeOf = (d: Data) => (typeof d === "string" ? new TextEncoder().encode(d).length : d.length);

function put(path: string, data: Data): void {
  const p = resolve(path);
  if (!dirs.has(dirname(p))) throw err("ENOENT", p);
  files.set(p, data);
  touch(p);
}
function del(p: string): void {
  if (files.delete(p)) touch(p);
}
function get(path: string): Data {
  const d = files.get(resolve(path));
  if (d === undefined) throw err("ENOENT", path);
  return d;
}
function touch(p: string): void {
  if (!db || !p.startsWith(PERSISTED) || p.endsWith(".tmp")) return;
  dirty.add(p);
  timer ??= setTimeout(() => void flush(), 250);
}

/** Load saved files. Returns false when this browser won't keep them. */
export async function openDisk(name: string, report: (message: string) => void): Promise<boolean> {
  onError = report;
  try {
    db = await new Promise<IDBDatabase>((ok, no) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("files");
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
      setTimeout(() => no(new Error("timed out")), 8000);
    });
    const store = db.transaction("files").objectStore("files");
    const read = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
    const [keys, values] = await Promise.all([read(store.getAllKeys()), read(store.getAll())]);
    keys.forEach((k, i) => {
      const p = String(k);
      mkdirSync(dirname(p));
      files.set(p, values[i] as Data);
    });
    return true;
  } catch {
    db = null;
    return false;
  }
}

/** Write every pending change to IndexedDB; resolves once it is durable. */
export function flush(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  writing = writing.then(async () => {
    if (!db || !dirty.size) return;
    const batch = [...dirty];
    dirty.clear();
    try {
      await new Promise<void>((ok, no) => {
        const tx = db!.transaction("files", "readwrite");
        const store = tx.objectStore("files");
        for (const p of batch) files.has(p) ? store.put(files.get(p), p) : store.delete(p);
        tx.oncomplete = () => ok();
        tx.onerror = tx.onabort = () => no(tx.error);
      });
    } catch (e) {
      for (const p of batch) dirty.add(p);
      onError(`This browser couldn't save your progress: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
  });
  const result = writing;
  writing = writing.catch(() => {});
  return result;
}

export function mkdirSync(path: string, _o?: unknown): void {
  for (let p = resolve(path); !dirs.has(p); p = dirname(p)) dirs.add(p);
}
export const existsSync = (p: string) => files.has(resolve(p)) || dirs.has(resolve(p));
export const realpathSync = (p: string) => resolve(p);
export function readFileSync(p: string, enc?: string): any {
  const d = get(p);
  return enc && typeof d !== "string" ? new TextDecoder().decode(d) : d;
}
export const writeFileSync = (p: string, d: Data) => put(p, d);
function names(path: string): string[] {
  const p = resolve(path);
  if (!dirs.has(p)) throw err("ENOENT", path);
  const pre = p === "/" ? "/" : p + "/";
  const out = new Set<string>();
  for (const k of [...files.keys(), ...dirs]) if (k !== p && k.startsWith(pre)) out.add(k.slice(pre.length).split("/")[0]);
  return [...out];
}
export function readdirSync(p: string, o?: { withFileTypes?: boolean }): any {
  if (!o?.withFileTypes) return names(p);
  return names(p).map((name) => {
    const full = resolve(p, name);
    return { name, isFile: () => files.has(full), isDirectory: () => dirs.has(full) };
  });
}

export const mkdir = async (p: string, o?: unknown) => mkdirSync(p, o);
export const readdir = async (p: string, o?: { withFileTypes?: boolean }) => readdirSync(p, o);
export const readFile = async (p: string, enc?: string) => readFileSync(p, enc);
export const stat = async (p: string) => ({ size: sizeOf(get(p)) });
export const copyFile = async (a: string, b: string) => put(b, get(a));
export const appendFile = async (p: string, s: string) => put(p, (files.has(resolve(p)) ? readFileSync(p, "utf8") : "") + s);
export async function rename(a: string, b: string): Promise<void> {
  put(b, get(a));
  del(resolve(a));
}
export async function rm(path: string, o: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
  const p = resolve(path);
  if (!o.force && !existsSync(p)) throw err("ENOENT", path);
  del(p);
  if (!o.recursive) return;
  for (const k of [...files.keys()]) if (k.startsWith(p + "/")) del(k);
  for (const d of [...dirs]) if (d === p || d.startsWith(p + "/")) dirs.delete(d);
}
export async function open(p: string, _mode: string) {
  put(p, "");
  return { writeFile: async (d: Data) => put(p, d), sync: async () => {}, close: async () => {} };
}

const all = { mkdirSync, existsSync, realpathSync, readFileSync, readdirSync, mkdir, readdir, readFile, stat, copyFile, appendFile, rename, rm, open };
export default all;
