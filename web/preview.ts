// Turns a project of separate files into one self-contained HTML document, so a
// game can run in a sandboxed frame with no server behind it.
import { transform } from "sucrase";
import { NO_GAME_HTML, withPreviewShim } from "../src/studioapi.js";
import { dirname, join, normalize } from "./shims/path.js";

const MIME: Record<string, string> = { svg: "image/svg+xml", json: "application/json", css: "text/css", js: "text/javascript", txt: "text/plain", html: "text/html" };
const mime = (p: string) => MIME[p.split(".").pop()!.toLowerCase()] ?? "text/plain";
const inlineJs = (s: string) => s.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
const local = (u: string) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(u);
const clean = (u: string) => normalize(decodeURIComponent(u.split(/[?#]/)[0]).replace(/^\/+/, ""));
const dataUri = (p: string, text: string) => `data:${mime(p)};charset=utf-8,${encodeURIComponent(text)}`;

const RUNTIME = `<script>(function(){
var F=@@FILES@@,D={},C={};
function N(p){var o=[];p.split("/").forEach(function(x){if(x===".."){o.pop()}else if(x&&x!=="."){o.push(x)}});return o.join("/")}
function R(from,s){if(/^\\.{0,2}\\//.test(s)){return N(s[0]==="/"?s:from.split("/").slice(0,-1).join("/")+"/"+s)}return s}
function load(id){if(C[id])return C[id].exports;var m=C[id]={exports:{}};
if(D[id]){D[id](m.exports,function(s){return load(R(id,s))},m,{url:"https://game.local/"+id})}
else if(/\\.json$/.test(id)&&id in F){m.exports.__esModule=true;m.exports.default=JSON.parse(F[id])}
else{throw new Error("Module not found: "+id)}return m.exports}
window.__gf={def:function(id,f){D[id]=f},run:load};
var of=window.fetch;window.fetch=function(u,o){var s=typeof u==="string"?u:u&&(u.url||u.href)||"";var p=N(s.replace(/^https:\\/\\/game\\.local\\//,"").split(/[?#]/)[0]);
if(p in F)return Promise.resolve(new Response(F[p]));if(/^(data|blob):/.test(s))return of.call(window,u,o);return Promise.resolve(new Response("Not found",{status:404}))};
})();</script>`;

/** `files` maps project paths to their text. */
export function buildPreview(files: Map<string, string>): string {
  const index = files.get("index.html");
  if (index === undefined) return NO_GAME_HTML;
  const problems: string[] = [];
  const defined = new Set<string>();
  let defs = "";
  const define = (id: string, src: string) => {
    let code: string;
    try {
      code = transform(src, { transforms: ["imports"], production: true, disableESTransforms: true, preserveDynamicImport: false } as Parameters<typeof transform>[1]).code;
    } catch (e) {
      problems.push(`${id}: ${e instanceof Error ? e.message : e}`);
      code = "";
    }
    code = code.replace(/\bimport\.meta\b/g, "__meta");
    // One script per module, so an error names the module and can't stop the others from loading.
    defs += `<script>__gf.def(${JSON.stringify(id)},function(exports,require,module,__meta){${inlineJs(code)}\n});</script>`;
    defined.add(id);
  };
  for (const [p, src] of files) if (/\.m?js$/.test(p)) define(p, src);

  let inline = 0;
  let html = index.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (whole, attrs: string, body: string) => {
    const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
    const isModule = /\btype\s*=\s*["']?module/i.test(attrs);
    if (/\btype\s*=\s*["']?(importmap|application\/)/i.test(attrs)) return whole;
    if (!isModule) {
      const p = src && local(src) ? clean(src) : null;
      return p && files.has(p) ? `<script>${inlineJs(files.get(p)!)}</script>` : whole;
    }
    let id = src ? clean(src) : `index-inline-${inline++}.js`;
    if (!src) define(id, body);
    else if (!defined.has(id)) problems.push(`index.html loads ${src}, which does not exist`);
    // Module scripts are deferred: run after the document is parsed.
    return defined.has(id) ? `<script>addEventListener("DOMContentLoaded",function(){__gf.run(${JSON.stringify(id)})})</script>` : "";
  });
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
    if (!href || !local(href) || !files.has(clean(href))) return tag;
    const p = clean(href);
    return /stylesheet/i.test(tag) ? `<style>${cssUrls(files, p)}</style>` : tag.replace(href, dataUri(p, files.get(p)!));
  });
  html = html.replace(/(<(?:img|image|source)\b[^>]*\b(?:src|href)\s*=\s*["'])([^"']+)(["'])/gi, (whole, a: string, u: string, z: string) =>
    local(u) && files.has(clean(u)) ? a + dataUri(clean(u), files.get(clean(u))!) + z : whole);

  const data = Object.fromEntries([...files].filter(([p]) => !/\.(m?js|html)$/.test(p)));
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const report = problems.map((p) => `<script>setTimeout(function(){throw new Error(${JSON.stringify(p).replace(/</g, "\\u003c")})})</script>`).join("");
  return withPreviewShim(html, RUNTIME.replace("@@FILES@@", () => json) + defs + report);
}

function cssUrls(files: Map<string, string>, p: string): string {
  return files.get(p)!.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (whole, u: string) => {
    const t = local(u) ? join(dirname(p), u.split(/[?#]/)[0]) : "";
    return files.has(t) ? `url("${dataUri(t, files.get(t)!)}")` : whole;
  });
}
