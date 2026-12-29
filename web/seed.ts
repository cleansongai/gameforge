// Puts the skills on the page's disk. Imported first: the studio reads them as it loads.
import skillFiles from "virtual:skills";
import { mkdirSync, writeFileSync } from "./shims/fs.js";

mkdirSync("/skills");
for (const [name, text] of Object.entries(skillFiles)) writeFileSync(`/skills/${name}`, text);
