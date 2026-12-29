// Browser stand-in for src/syntax.ts.
import { parse } from "acorn";

export async function checkSyntax(source: string): Promise<string | null> {
  try {
    parse(source, { ecmaVersion: "latest", sourceType: "module" });
    return null;
  } catch (e) {
    const { loc, message } = e as { loc?: { line: number }; message: string };
    return `${loc ? `line ${loc.line}: ` : ""}SyntaxError: ${message.replace(/ \(\d+:\d+\)$/, "")}`;
  }
}
