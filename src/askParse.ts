// Claude's answer to "Ask Claude" on a file (format in edit.rs, ASK_PROMPT):
// a summary, changes as "replace these lines with those", other files to change.
// Read also while it is still being written, to show where Claude is.
import type { Text } from "@codemirror/state";

export interface AskEdit { title: string; why: string; old: string; insert: string; oldDone: boolean; done: boolean }
export interface AskAnswer { summary: string; edits: AskEdit[]; others: { path: string; why: string }[] }

export function parseAnswer(raw: string): AskAnswer {
  const text = raw.replace(/\r\n?/g, "\n").replace(/^```[a-z]*\n/, "").replace(/\n```\s*$/, "");
  const out: AskAnswer = { summary: "", edits: [], others: [] };
  let mode: "none" | "summary" | "old" | "new" = "none";
  let cur: AskEdit | null = null;
  const old: string[] = [], neu: string[] = [];
  const split = (s: string) => {
    const i = s.indexOf("|");
    return i < 0 ? [s.trim(), ""] : [s.slice(0, i).trim(), s.slice(i + 1).trim()];
  };
  for (const line of text.split("\n")) {
    if (mode === "old" || mode === "new") {
      if (line === "=======" && mode === "old") { mode = "new"; cur!.oldDone = true; cur!.old = old.join("\n"); continue; }
      if (line === ">>>>>>>" && mode === "new") { cur!.insert = neu.join("\n"); cur!.done = true; mode = "none"; continue; }
      (mode === "old" ? old : neu).push(line);
      if (mode === "new") cur!.insert = neu.join("\n");
      continue;
    }
    if (line.startsWith("@@SUMMARY")) { mode = "summary"; continue; }
    if (line.startsWith("@@EDIT")) {
      const [title, why] = split(line.slice(6));
      cur = { title, why, old: "", insert: "", oldDone: false, done: false };
      out.edits.push(cur);
      old.length = 0;
      neu.length = 0;
      mode = "none";
      continue;
    }
    if (line === "<<<<<<<" && cur) { mode = "old"; continue; }
    if (line.startsWith("@@OTHER")) {
      const [path, why] = split(line.slice(7));
      if (path) out.others.push({ path, why });
      mode = "none";
      continue;
    }
    if (mode === "summary") out.summary = (out.summary ? out.summary + " " : "") + line.trim();
  }
  out.summary = out.summary.trim();
  return out;
}

/**
 * Where `old` is in the document, as whole lines [from, to): searched in
 * `within` first (the selection), then anywhere; trailing spaces don't count.
 * `after`: changes come in order, so the next one is searched after the last.
 */
export function locate(doc: Text, old: string, within: { from: number; to: number } | null, after = 0): { from: number; to: number } | null {
  const want = old.split("\n").map((l) => l.trimEnd());
  if (!want.length || want.every((l) => l === "")) return null;
  const n = want.length;
  const search = (first: number, last: number) => {
    for (let a = first; a + n - 1 <= last; a++) {
      let ok = true;
      for (let k = 0; k < n && ok; k++) ok = doc.line(a + k).text.trimEnd() === want[k];
      if (ok) return { from: doc.line(a).from, to: doc.line(a + n - 1).to };
    }
    return null;
  };
  const start = doc.lineAt(Math.min(after, doc.length)).number;
  if (within) {
    const a = doc.lineAt(within.from).number, b = doc.lineAt(within.to).number;
    const r = search(Math.max(a, start), b) ?? search(a, b);
    if (r) return r;
  }
  return search(start, doc.lines) ?? search(1, doc.lines);
}
