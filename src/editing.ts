// What the internal editor needs to edit a file: VS Code's usual keys and
// helpers, and the merge of the tab's edits with a newer version on the disk
// (the conflicts, kept in the text with both versions).
import { EditorSelection, EditorState, StateEffect, StateField, type Extension, type Range, type Text, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType, crosshairCursor, keymap, rectangularSelection, type Command } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from "@codemirror/commands";
import { autocompletion, closeBrackets, closeBracketsKeymap, completeAnyWord, completionKeymap } from "@codemirror/autocomplete";
import { bracketMatching, foldGutter, foldKeymap, getIndentUnit, indentOnInput, indentUnit } from "@codemirror/language";
import { highlightSelectionMatches, selectNextOccurrence } from "@codemirror/search";
import { lineHunks, type Segment } from "./merge3";
import { t } from "./i18n";

/** Undo keeps at least this many steps (keys typed in a row count as one). */
export const UNDO_DEPTH = 1000;

/** Writing like in VS Code: same keys, brackets, completion, folding, multiple cursors. */
/**
 * Tab like VS Code: with nothing selected it indents at the cursor (up to the
 * next tab stop); with a selection it indents the selected lines.
 */
const tab: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  if (state.selection.ranges.some((r) => !r.empty)) return indentMore(view);
  const unit = state.facet(indentUnit);
  view.dispatch(state.changeByRange((r) => {
    let insert = unit;
    if (unit !== "\t") {
      const line = state.doc.lineAt(r.head);
      const col = r.head - line.from;
      const size = getIndentUnit(state);
      insert = " ".repeat(size - (col % size));
    }
    return { changes: { from: r.head, insert }, range: EditorSelection.cursor(r.head + insert.length) };
  }), { scrollIntoView: true, userEvent: "input" });
  return true;
};

/** The file's own indentation: tabs, or the smallest step of spaces (2 when it can't tell). */
export function detectIndent(text: string): string {
  let tabs = 0, spaces = 0, step = 0;
  for (const line of text.split("\n", 2000)) {
    if (line.startsWith("\t")) tabs++;
    else {
      const m = /^( +)\S/.exec(line);
      if (m && m[1].length >= 2) {
        spaces++;
        const n = m[1].length;
        step = step ? Math.min(step, n) : n;
      }
    }
  }
  if (tabs > spaces) return "\t";
  return " ".repeat(step >= 2 && step <= 8 ? step : 2);
}

export function editingExtensions(): Extension {
  return [
    history({ minDepth: UNDO_DEPTH }),
    EditorState.allowMultipleSelections.of(true),
    foldGutter({ openText: "⌄", closedText: "›" }),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    autocompletion({ override: [completeAnyWord], activateOnTyping: true }),
    rectangularSelection(),
    crosshairCursor(),
    highlightSelectionMatches(),
    keymap.of([
      { key: "Mod-d", run: selectNextOccurrence, preventDefault: true },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      { key: "Tab", run: tab, shift: indentLess },
    ]),
  ];
}

/** Put `next` in place of the document with the fewest changes (the cursor stays near its line). */
export function replaceSmart(doc: Text, next: string): TransactionSpec {
  // Lines with their newline (the last one has none): positions are plain sums.
  const withNl = (lines: string[]) => lines.map((l, i) => (i < lines.length - 1 ? l + "\n" : l));
  const a = withNl(doc.toJSON()), b = withNl(next.split("\n"));
  const starts: number[] = [0];
  for (const l of a) starts.push(starts[starts.length - 1] + l.length);
  const changes = lineHunks(a, b).map((h) => ({ from: starts[h.from], to: starts[h.to], insert: h.lines.join("") }));
  return { changes };
}

// ---- the merge ------------------------------------------------------------------

/** A conflict in the text: the tab's version [from, mid), the disk's [mid, to). */
export interface Conflict { from: number; mid: number; to: number; base: string }
/** Where each kind of line came from, for the color next to it. */
type Origin = "mine" | "theirs" | "claude";

const setMerge = StateEffect.define<{ conflicts: Conflict[]; origins: Range<Decoration>[] } | null>();
const resolved = StateEffect.define<{ index: number; claude: boolean }>();

const LINE = {
  mine: Decoration.line({ class: "cm-mg-mine" }),
  theirs: Decoration.line({ class: "cm-mg-theirs" }),
  claude: Decoration.line({ class: "cm-mg-claude" }),
  cfMine: Decoration.line({ class: "cm-cf-mine" }),
  cfTheirs: Decoration.line({ class: "cm-cf-theirs" }),
};

class ConflictHead extends WidgetType {
  constructor(readonly n: number, readonly total: number) { super(); }
  eq(o: ConflictHead) { return o.n === this.n && o.total === this.total; }
  toDOM() {
    const d = document.createElement("div");
    d.className = "cm-cf-head";
    const b = document.createElement("b");
    b.textContent = t("Conflict {n} of {total}", { n: this.n, total: this.total });
    const l = document.createElement("span");
    l.className = "cm-cf-legend";
    l.innerHTML = `<i class="m"></i>${t("yours")}<i class="t"></i>${t("on the disk")}`;
    d.append(b, l);
    return d;
  }
  ignoreEvent() { return true; }
}

interface MergeState { conflicts: Conflict[]; origins: DecorationSet }

/** The open merge: its conflicts (mapped through the edits) and the origin of the merged lines. */
export const mergeField = StateField.define<MergeState | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setMerge)) return e.value && { conflicts: e.value.conflicts, origins: Decoration.set(e.value.origins, true) };
    }
    if (!v) return v;
    let conflicts = v.conflicts;
    let origins = v.origins;
    if (tr.docChanged) {
      conflicts = conflicts.map((c) => ({ ...c, from: tr.changes.mapPos(c.from, -1), mid: tr.changes.mapPos(c.mid, -1), to: tr.changes.mapPos(c.to, -1) }));
      origins = origins.map(tr.changes);
    }
    for (const e of tr.effects) {
      if (!e.is(resolved)) continue;
      const c = v.conflicts[e.value.index];
      conflicts = conflicts.filter((_, i) => i !== e.value.index);
      if (e.value.claude && c) {
        const doc = tr.state.doc;
        const from = tr.changes.mapPos(c.from, -1), to = tr.changes.mapPos(c.to, 1);
        const add: Range<Decoration>[] = [];
        for (let p = from; p < to && p <= doc.length;) {
          const l = doc.lineAt(p);
          add.push(LINE.claude.range(l.from));
          p = l.to + 1;
        }
        origins = origins.update({ add, sort: true });
      }
    }
    return { conflicts, origins };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => {
    if (!v) return Decoration.none;
    return v.origins;
  }),
});

/** The conflicts' colors and headers, from the field (rebuilt when it changes). */
const conflictDecos = EditorView.decorations.compute([mergeField, "doc"], (state) => {
  const m = state.field(mergeField);
  if (!m || !m.conflicts.length) return Decoration.none;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  m.conflicts.forEach((c, i) => {
    out.push(Decoration.widget({ widget: new ConflictHead(i + 1, m.conflicts.length), block: true, side: -1 }).range(c.from));
    for (let p = c.from; p < c.to;) {
      const l = doc.lineAt(p);
      out.push((l.from < c.mid ? LINE.cfMine : LINE.cfTheirs).range(l.from));
      if (l.to >= doc.length) break;
      p = l.to + 1;
    }
  });
  return Decoration.set(out, true);
});

export const mergeExtensions: Extension = [mergeField, conflictDecos];

/**
 * The merged text and the effect that starts the merge in the editor (put it
 * in the same transaction that replaces the document).
 */
export function startMerge(segments: Segment[]): { text: string; effect: StateEffect<unknown> } {
  const lines: string[] = [];
  const spans: { line: number; n: number; origin?: Origin; conflict?: { mine: number; theirs: number; base: string } }[] = [];
  for (const s of segments) {
    if (s.kind === "same") {
      spans.push({ line: lines.length, n: s.lines.length, origin: s.from === "base" ? undefined : s.from });
      lines.push(...s.lines);
    } else {
      spans.push({ line: lines.length, n: s.mine.length + s.theirs.length, conflict: { mine: s.mine.length, theirs: s.theirs.length, base: s.base.join("\n") } });
      lines.push(...s.mine, ...s.theirs);
    }
  }
  const text = lines.join("\n");
  // Line starts, to turn line numbers into positions.
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) { starts.push(at); at += l.length + 1; }
  const pos = (line: number) => (line < lines.length ? starts[line] : text.length);
  const conflicts: Conflict[] = [];
  const origins: Range<Decoration>[] = [];
  for (const sp of spans) {
    if (sp.conflict) {
      conflicts.push({ from: pos(sp.line), mid: pos(sp.line + sp.conflict.mine), to: pos(sp.line + sp.n), base: sp.conflict.base });
    } else if (sp.origin) {
      for (let k = 0; k < sp.n; k++) origins.push(LINE[sp.origin].range(pos(sp.line + k)));
    }
  }
  return { text, effect: setMerge.of({ conflicts, origins }) };
}

export const endMerge = () => setMerge.of(null);

/** The conflict's two versions, as text (without the newline that ends them). */
export function conflictTexts(doc: Text, c: Conflict): { mine: string; theirs: string } {
  const strip = (s: string) => s.replace(/\n$/, "");
  return { mine: strip(doc.sliceString(c.from, c.mid)), theirs: strip(doc.sliceString(c.mid, c.to)) };
}

/** Resolve conflict `index` with `text` (the lines that replace both versions). */
export function resolveConflict(state: EditorState, index: number, text: string, claude = false): TransactionSpec | null {
  const m = state.field(mergeField, false);
  const c = m?.conflicts[index];
  if (!c) return null;
  const doc = state.doc;
  let from = c.from, insert = text;
  const atEnd = c.to >= doc.length && !doc.sliceString(c.to - 1, c.to).endsWith("\n");
  if (!atEnd) insert = text === "" ? "" : text + "\n";
  else if (text === "" && from > 0) from -= 1; // the last lines go: so does the newline before them
  return { changes: { from, to: c.to, insert }, effects: resolved.of({ index, claude }), selection: { anchor: from }, scrollIntoView: true };
}

/** The conflict the cursor is in, or -1. */
export function conflictAt(state: EditorState): number {
  const m = state.field(mergeField, false);
  if (!m) return -1;
  const h = state.selection.main.head;
  return m.conflicts.findIndex((c) => h >= c.from && (h < c.to || (h === c.to && c.to === state.doc.length)));
}

// ---- "Ask Claude": where it is writing, then its proposal ------------------------------

/** One change Claude proposes: whole lines [from, to) of the text, and what goes there. */
export interface ProposalItem { id: number; from: number; to: number; insert: string; title: string; why: string }

const setProgress = StateEffect.define<{ done: { from: number; to: number }[]; now: { from: number; to: number } | null }>();
const setProposal = StateEffect.define<ProposalItem[] | null>();
const dropItems = StateEffect.define<number[]>();

class ClaudeCaret extends WidgetType {
  eq() { return true; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-ask-caret";
    const tag = document.createElement("span");
    tag.className = "cm-ask-tag";
    tag.textContent = "Claude";
    s.append(document.createElement("i"), tag);
    return s;
  }
}

/** The lines Claude has written (and the one it is on) while it works. */
const progressField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    for (const e of tr.effects) {
      if (!e.is(setProgress)) continue;
      const doc = tr.state.doc;
      const out: Range<Decoration>[] = [];
      const lines = (r: { from: number; to: number }, cls: string) => {
        const a = doc.lineAt(Math.min(r.from, doc.length)).number, b = doc.lineAt(Math.min(Math.max(r.from, r.to - 1), doc.length)).number;
        for (let n = a; n <= b; n++) out.push(Decoration.line({ class: cls }).range(doc.line(n).from));
      };
      for (const r of e.value.done) lines(r, "cm-ask-done");
      if (e.value.now) {
        lines(e.value.now, "cm-ask-done cm-ask-now");
        const end = doc.lineAt(Math.min(Math.max(e.value.now.from, e.value.now.to - 1), doc.length)).to;
        out.push(Decoration.widget({ widget: new ClaudeCaret(), side: 1 }).range(end));
      }
      return Decoration.set(out, true);
    }
    return tr.docChanged ? v.map(tr.changes) : v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const showProgress = (done: { from: number; to: number }[], now: { from: number; to: number } | null) => setProgress.of({ done, now });
export const clearProgress = () => setProgress.of({ done: [], now: null });

/** What a click on a change's buttons does (set by the editor's owner). */
export interface ProposalHandlers { accept: (id: number) => void; discard: (id: number) => void }
const handlers = new WeakMap<EditorView, ProposalHandlers>();
export const setProposalHandlers = (view: EditorView, h: ProposalHandlers) => handlers.set(view, h);

class ProposalHead extends WidgetType {
  constructor(readonly item: ProposalItem, readonly n: number, readonly total: number) { super(); }
  eq(o: ProposalHead) { return o.item.id === this.item.id && o.n === this.n && o.total === this.total && o.item.title === this.item.title; }
  toDOM(view: EditorView) {
    const d = document.createElement("div");
    d.className = "cm-pr-head";
    const n = document.createElement("span");
    n.className = "cm-pr-n";
    n.textContent = `${this.n}/${this.total}`;
    const title = document.createElement("b");
    title.textContent = this.item.title || t("Change");
    d.append(n, title);
    if (this.item.why) {
      const i = document.createElement("span");
      i.className = "cm-pr-info";
      i.textContent = "i";
      i.title = this.item.why;
      d.append(i);
    }
    const acts = document.createElement("span");
    acts.className = "cm-pr-acts";
    const btn = (cls: string, label: string, tip: string, run: () => void) => {
      const b = document.createElement("button");
      b.className = `cm-pr-btn ${cls}`;
      b.textContent = label;
      b.title = tip;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = (e) => { e.preventDefault(); run(); };
      return b;
    };
    acts.append(
      btn("ok", `✓ ${t("Accept")}`, t("Accept this change"), () => handlers.get(view)?.accept(this.item.id)),
      btn("no", `✕ ${t("Discard")}`, t("Discard this change"), () => handlers.get(view)?.discard(this.item.id)),
    );
    d.append(acts);
    return d;
  }
  ignoreEvent() { return false; }
}

class ProposalNew extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(o: ProposalNew) { return o.text === this.text; }
  toDOM() {
    const d = document.createElement("div");
    d.className = "cm-pr-new";
    for (const l of this.text === "" ? [] : this.text.split("\n")) {
      const row = document.createElement("div");
      row.textContent = l || " ";
      d.append(row);
    }
    return d;
  }
}

/** Claude's proposal: its changes, until each is accepted or discarded. */
export const proposalField = StateField.define<ProposalItem[] | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setProposal)) v = e.value;
    if (!v) return v;
    if (tr.docChanged) v = v.map((it) => ({ ...it, from: tr.changes.mapPos(it.from, 1), to: tr.changes.mapPos(it.to, -1) }));
    for (const e of tr.effects) if (e.is(dropItems)) v = v.filter((it) => !e.value.includes(it.id));
    return v;
  },
});

const proposalDecos = EditorView.decorations.compute([proposalField, "doc"], (state) => {
  const items = state.field(proposalField);
  if (!items?.length) return Decoration.none;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  items.forEach((it, i) => {
    out.push(Decoration.widget({ widget: new ProposalHead(it, i + 1, items.length), block: true, side: -1 }).range(it.from));
    if (it.to > it.from) {
      for (let p = it.from; p <= it.to && p <= doc.length;) {
        const l = doc.lineAt(p);
        out.push(Decoration.line({ class: "cm-pr-del" }).range(l.from));
        if (l.to >= it.to) break;
        p = l.to + 1;
      }
    }
    const end = doc.lineAt(Math.max(it.from, it.to)).to;
    out.push(Decoration.widget({ widget: new ProposalNew(it.insert), block: true, side: 1 }).range(end));
  });
  return Decoration.set(out, true);
});

export const askExtensions: Extension = [progressField, proposalField, proposalDecos];

export const startProposal = (items: ProposalItem[]) => setProposal.of(items);
export const endProposal = () => setProposal.of(null);

/** Accept some changes (all when `ids` is null): one undoable edit. */
export function acceptItems(state: EditorState, ids: number[] | null): TransactionSpec | null {
  const items = state.field(proposalField, false) ?? [];
  const pick = items.filter((it) => !ids || ids.includes(it.id));
  if (!pick.length) return null;
  return {
    // Lines taken away with nothing in their place: their line break goes too.
    changes: pick.map((it) => {
      if (it.insert !== "" || it.to <= it.from) return { from: it.from, to: it.to, insert: it.insert };
      if (it.to < state.doc.length) return { from: it.from, to: it.to + 1 };
      return { from: Math.max(0, it.from - 1), to: it.to };
    }),
    effects: dropItems.of(pick.map((it) => it.id)),
    userEvent: "input.claude",
  };
}
export const discardItems = (ids: number[]) => dropItems.of(ids);
