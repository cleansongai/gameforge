import fs from "node:fs";
import path from "node:path";

export const SKILLS_DIR = path.resolve(process.env.GAMEFORGE_SKILLS ?? "skills");

export interface Skill {
  name: string;
  description: string;
  body: string;
}

let cache: Map<string, Skill> | null = null;

export function loadSkills(): Map<string, Skill> {
  if (cache) return cache;
  cache = new Map();
  for (const file of fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md")).sort()) {
    const raw = fs.readFileSync(path.join(SKILLS_DIR, file), "utf8");
    const fm = raw.match(/^---\n([\s\S]*?)\n---\n?/);
    const meta: Record<string, string> = {};
    if (fm) for (const line of fm[1].split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    const name = meta.name ?? file.replace(/\.md$/, "");
    cache.set(name, { name, description: meta.description ?? "", body: (fm ? raw.slice(fm[0].length) : raw).trim() });
  }
  return cache;
}

export function renderSkills(names: string[]): string {
  const skills = loadSkills();
  return names
    .map((n) => {
      const s = skills.get(n);
      return s ? `## Skill: ${s.name}\n_${s.description}_\n\n${s.body}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}
