// Three-way merge by lines: the version read when the tab opened (base), the
// tab's edits (mine) and the file now on the disk (theirs). Changes that don't
// touch the same lines are taken from both sides; where both changed the same
// lines with different results, a conflict keeps the two versions.
import { diff } from "@codemirror/merge";

export type Segment =
  | { kind: "same"; lines: string[]; from: "base" | "mine" | "theirs" }
  | { kind: "conflict"; base: string[]; mine: string[]; theirs: string[] };

/** A change of `base[from, to)` into `lines`. */
interface Hunk { from: number; to: number; lines: string[] }

/**
 * Lines changed from `a` to `b`. Each distinct line becomes one character, so
 * the character diff of @codemirror/merge works on lines.
 */
export function lineHunks(a: string[], b: string[]): Hunk[] {
  const ids = new Map<string, number>();
  const code = (l: string) => {
    let id = ids.get(l);
    if (id == null) {
      id = ids.size;
      ids.set(l, id);
    }
    // Skip the surrogates: one UTF-16 unit per line.
    return String.fromCharCode(0x100 + (id < 0xd800 - 0x100 ? id : id + 0x800));
  };
  if (new Set([...a, ...b]).size > 0xfff0 - 0x900) return [{ from: 0, to: a.length, lines: b }];
  const sa = a.map(code).join(""), sb = b.map(code).join("");
  return diff(sa, sb, { scanLimit: 5000 }).map((c) => ({ from: c.fromA, to: c.toA, lines: b.slice(c.fromB, c.toB) }));
}

/** `base[from, to)` with the hunks (all inside it) applied. */
function apply(base: string[], from: number, to: number, hunks: Hunk[]): string[] {
  const out: string[] = [];
  let at = from;
  for (const h of hunks) {
    out.push(...base.slice(at, h.from), ...h.lines);
    at = h.to;
  }
  out.push(...base.slice(at, to));
  return out;
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i]);

export function merge3(base: string[], mine: string[], theirs: string[]): Segment[] {
  const hm = lineHunks(base, mine).map((h) => ({ ...h, side: "mine" as const }));
  const ht = lineHunks(base, theirs).map((h) => ({ ...h, side: "theirs" as const }));
  const all = [...hm, ...ht].sort((x, y) => x.from - y.from || x.to - y.to);
  const out: Segment[] = [];
  let at = 0;
  const push = (s: Segment) => {
    const last = out[out.length - 1];
    if (s.kind === "same" && last?.kind === "same" && last.from === s.from) last.lines.push(...s.lines);
    else if (s.kind !== "same" || s.lines.length) out.push(s);
  };
  let i = 0;
  while (i < all.length) {
    // A region: hunks that overlap (or insert at the same place).
    const from = all[i].from;
    let to = all[i].to;
    const group = [all[i++]];
    while (i < all.length && (all[i].from < to || (all[i].from === to && (all[i].from === all[i].to || group.some((g) => g.from === g.to && g.from === to))))) {
      to = Math.max(to, all[i].to);
      group.push(all[i++]);
    }
    push({ kind: "same", lines: base.slice(at, from), from: "base" });
    const m = group.filter((g) => g.side === "mine"), t = group.filter((g) => g.side === "theirs");
    const mine = m.length ? apply(base, from, to, m) : null;
    const theirs = t.length ? apply(base, from, to, t) : null;
    if (!mine) push({ kind: "same", lines: theirs!, from: "theirs" });
    else if (!theirs) push({ kind: "same", lines: mine, from: "mine" });
    else if (same(mine, theirs)) push({ kind: "same", lines: mine, from: "mine" });
    else out.push({ kind: "conflict", base: base.slice(from, to), mine, theirs });
    at = to;
  }
  push({ kind: "same", lines: base.slice(at), from: "base" });
  return out;
}
