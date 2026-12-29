// POSIX paths for the browser build. The working directory is always "/".
export const sep = "/";
export const isAbsolute = (p: string) => p.startsWith("/");
export function normalize(p: string): string {
  const abs = isAbsolute(p);
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && out.length && out[out.length - 1] !== "..") out.pop();
    else if (part !== ".." || !abs) out.push(part);
  }
  return (abs ? "/" : "") + out.join("/") || (abs ? "/" : ".");
}
export const join = (...parts: string[]) => normalize(parts.filter(Boolean).join("/"));
export function resolve(...parts: string[]): string {
  let p = "";
  for (const part of parts) p = isAbsolute(part) ? part : `${p}/${part}`;
  return normalize(isAbsolute(p) ? p : `/${p}`);
}
export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "." : i === 0 ? "/" : p.slice(0, i);
}
export function relative(from: string, to: string): string {
  const a = resolve(from).split("/").filter(Boolean), b = resolve(to).split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
}
export const posix = { sep, isAbsolute, normalize, join, resolve, dirname, relative };
export default { ...posix, posix };
