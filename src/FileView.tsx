import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Compartment, EditorState, RangeSet, RangeSetBuilder, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { EditorView, GutterMarker, drawSelection, gutter, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { SearchQuery, closeSearchPanel, findNext, findPrevious, openSearchPanel, replaceAll, replaceNext, search, setSearchQuery } from "@codemirror/search";
import { historyField } from "@codemirror/commands";
import { Icon } from "./icons";
import { t } from "./i18n";
import { api } from "./api";
import { poll } from "./poll";
import { useEscape } from "./escape";
import { Menu } from "./ui";
import { askApi, editApi, editors, filesApi, type ClaudeCall, type FileContent, type GitMarks, type LineMark, type StashRef } from "./files";
import { acceptItems, askExtensions, clearProgress, conflictAt, conflictTexts, detectIndent, discardItems, editingExtensions, endMerge, endProposal, mergeExtensions, mergeField, proposalField, replaceSmart, resolveConflict, setProposalHandlers, showProgress, startMerge, startProposal, type ProposalItem } from "./editing";
import { locate, parseAnswer, type AskAnswer } from "./askParse";
import { AskPopover, AskProposal, AskWorking, type AskScope } from "./AskClaude";
import { listen } from "@tauri-apps/api/event";
import { keyLabel, keyOf, matches, withKey } from "./shortcuts";
import { undo } from "@codemirror/commands";
import { lineHunks, merge3 } from "./merge3";
import { indentUnit } from "@codemirror/language";
import { baseName, extOf, highlight, resolveFormat, setPlainLabel, type FormatChoice, type Resolved } from "./formats";
import { FormatDialog, type ClaudeAccess } from "./FormatDialog";
import { ImageView } from "./ImageView";
import { DiffView, type DiffLayout, type DiffNav, type DiffStats } from "./DiffView";

/** What the differences compare the file with. */
export type DiffSource =
  /** A chat's file: the last commit. */
  | { kind: "head" }
  /** A sandbox's file: its counterpart in the main folder (what "apply" would change), or the sandbox's last commit. */
  | { kind: "sandbox"; mainPath: string | null; base: "main" | "head"; git: boolean; onBase: (b: "main" | "head") => void }
  /** A file's version in a stash (the tab shows it), compared with the folder's. */
  | { kind: "stash"; ref: StashRef };

/** The two sides of the differences, once read. */
type DiffData =
  | { error: string }
  | { original: string; modified: string; commit: string | null; subject: string | null; isNew: boolean };

interface Props {
  path: string;
  visible: boolean;
  /** Line to show (Ctrl+click on "file.ts:42"); `at` changes when asked again. */
  line?: { n: number; at: number };
  fontSize: number;
  wrap: boolean;
  onWrap: (on: boolean) => void;
  formats: Record<string, FormatChoice> | undefined;
  onSaveFormat: (ext: string, choice: FormatChoice) => void;
  /** How to ask Claude for coloring rules (the context's account); null when summaries are off. */
  claude: ClaudeAccess | null;
  /** The file's git letter, for its tab. */
  onGitStatus: (status: string) => void;
  diff: DiffSource;
  /** Asked to show the differences (Ctrl+right click); `at` changes when asked again. */
  showDiff?: { at: number };
  /** The tab's id: unsaved edits kept between runs are filed under it. */
  tabId: string;
  /** "Evergreen": unsaved edits stay, also after a restart, until saved or the tab is closed. */
  keepUnsaved: boolean;
  /** Claude is working in the context's chat (it may be the one changing the file). */
  claudeBusy: boolean;
  /** The tab has unsaved edits (its dot, and the question when it closes). */
  onDirty: (dirty: boolean) => void;
  /** The context's folders, the working one first ("Ask Claude" on the context). */
  dirs: string[];
  /** "Ask Claude": its changes go in at once, without the review. */
  askApplyNow: boolean;
  /** "Ask Claude" found other files to change: a new chat in the context does the whole job. */
  onHandoff: (task: string) => void;
}

/** What a merge started from: the disk's version, and the tab's edits before it. */
interface Merging { theirs: string; stamp: string; mine: string; content: FileContent }
/** A request to Claude being worked on: the text it was made on, and the selected lines. */
interface AskRun { id: string; scope: AskScope; prompt: string; text: string; within: { from: number; to: number } | null }
/** Claude's answer, shown over the text. */
interface Proposal { summary: string; others: { path: string; why: string }[]; applied: boolean; count: number; run: AskRun; answer: AskAnswer; items: ProposalItem[]; othersDone?: boolean }
/** Unsaved edits kept between runs ("evergreen"). */
interface Kept { base: string; text: string; stamp: string; state?: unknown }

/** CodeMirror splits lines at \r\n, \r and \n: the same text with \n only. */
const norm = (s: string) => s.replace(/\r\n?/g, "\n");

/** How often an open file is checked for changes on the disk. */
const RELOAD_MS = 1500;

// ---- git marks in the gutter ----------------------------------------------------

class GitMarker extends GutterMarker {
  constructor(readonly kind: string) { super(); }
  eq(o: GitMarker) { return o.kind === this.kind; }
  toDOM() {
    const d = document.createElement("div");
    d.className = `fv-gm fv-gm-${this.kind}`;
    return d;
  }
}
const MARKERS = { add: new GitMarker("add"), mod: new GitMarker("mod"), del: new GitMarker("del"), unsaved: new GitMarker("unsaved") };
const setMarks = StateEffect.define<LineMark[]>();
function buildMarks(doc: Text, marks: LineMark[]): RangeSet<GutterMarker> {
  const b = new RangeSetBuilder<GutterMarker>();
  let last = 0;
  for (const m of [...marks].sort((a, b) => a.line - b.line)) {
    const n = Math.min(Math.max(1, m.line), doc.lines);
    if (n === last) continue;
    last = n;
    b.add(doc.line(n).from, doc.line(n).from, MARKERS[m.kind]);
  }
  return b.finish();
}
const marksField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return buildMarks(tr.state.doc, e.value);
    return tr.docChanged ? v.map(tr.changes) : v;
  },
});
/** Lines changed and not saved yet: their own mark, over the git one. */
const setUnsavedLines = StateEffect.define<number[]>();
const unsavedField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(v, tr) {
    for (const e of tr.effects) {
      if (!e.is(setUnsavedLines)) continue;
      const b = new RangeSetBuilder<GutterMarker>();
      for (const n of e.value) if (n >= 1 && n <= tr.state.doc.lines) b.add(tr.state.doc.line(n).from, tr.state.doc.line(n).from, MARKERS.unsaved);
      return b.finish();
    }
    return tr.docChanged ? v.map(tr.changes) : v;
  },
});
const gitGutter = [marksField, unsavedField, gutter({ class: "fv-git", markers: (v) => RangeSet.join([v.state.field(marksField), v.state.field(unsavedField)]) })];
/** Lines of `doc` that differ from `base` (1-based). */
function changedLines(base: Text, doc: Text): number[] {
  const out: number[] = [];
  let delta = 0;
  for (const h of lineHunks(base.toJSON(), doc.toJSON())) {
    const start = h.from + delta + 1;
    if (h.lines.length === 0) out.push(Math.min(start, doc.lines));
    for (let k = 0; k < h.lines.length; k++) out.push(start + k);
    delta += h.lines.length - (h.to - h.from);
  }
  return out;
}

/** The search panel is ours (the find box above): CodeMirror's is an empty, hidden element. */
const hiddenPanel = () => { const dom = document.createElement("div"); dom.style.display = "none"; return { dom }; };

const MAX_COUNT = 9999;
/** No coloring: one constant, so the diff view isn't rebuilt at every render. */
const NO_LANG: never[] = [];
/** The reload veil stays at least this long, so it is seen even when reading is instant. */
const VEIL_MS = 300;

export function FileView(p: Props) {
  setPlainLabel(() => t("Plain text"));
  const [content, setContent] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [git, setGit] = useState<GitMarks | null>(null);
  const [format, setFormat] = useState<Resolved | null>(null);
  const [asking, setAsking] = useState<"auto" | "menu" | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [reloading, setReloading] = useState(false);
  const reloadingRef = useRef(false);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1, lines: 1 });
  const [find, setFind] = useState<{ open: boolean; text: string; caseSensitive: boolean; wholeWord: boolean; regexp: boolean; replace: boolean; with: string }>({ open: false, text: "", caseSensitive: false, wholeWord: false, regexp: false, replace: false, with: "" });
  const [hits, setHits] = useState<{ total: number; current: number; lines: number[] }>({ total: 0, current: 0, lines: [] });
  const [gotoOpen, setGotoOpen] = useState(false);
  // ---- editing
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  /** The disk's version the edits are based on (what Save compares with). */
  const baseDoc = useRef<Text | null>(null);
  /** The last version seen on the disk ("size:mtime"), for the poll. */
  const seen = useRef("");
  const [merging, setMerging] = useState<Merging | null>(null);
  const mergingRef = useRef<Merging | null>(null);
  mergingRef.current = merging;
  const [conflicts, setConflicts] = useState({ total: 0, current: 0 });
  const [busy, setBusy] = useState<null | "save" | "format" | "claude">(null);
  const [note, setNote] = useState<string | null>(null);
  const [flash, setFlash] = useState(0);
  const [formatter, setFormatter] = useState<string | null>(null);
  const kept = useRef<Kept | null>(null);
  // ---- "Ask Claude" state
  const [askOpen, setAskOpen] = useState(false);
  const askLast = useRef<{ scope: AskScope; prompt: string }>({ scope: "selection", prompt: "" });
  const [askRun, setAskRun] = useState<AskRun | null>(null);
  const askRunRef = useRef<AskRun | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [items, setItems] = useState({ total: 0, current: 0 });
  const [hasSel, setHasSel] = useState(false);
  const comp2 = useMemo(() => ({ readOnly: new Compartment() }), []);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const comp = useMemo(() => ({ lang: new Compartment(), wrap: new Compartment(), font: new Compartment() }), []);
  const findInput = useRef<HTMLInputElement>(null);
  const stamp = useRef<string>("");
  const firstLine = useRef(p.line?.n);
  const name = baseName(p.path);
  const ext = extOf(name);
  const stash = p.diff.kind === "stash" ? p.diff.ref : null;
  // The stash's message, for the tab's pill and the diff's header.
  const [stashSubject, setStashSubject] = useState<string | null>(null);
  const [mode, setMode] = useState<"file" | "diff">(p.showDiff ? "diff" : "file");
  const [layout, setLayout] = useState<DiffLayout>("unified");
  const [diffData, setDiffData] = useState<DiffData | null>(null);
  const [diffStats, setDiffStats] = useState<DiffStats>({ total: 0, current: 0, added: 0, removed: 0 });
  const diffNav = useRef<DiffNav>(null);
  const diffLine = useRef(1);

  // ---- load and reload ---------------------------------------------------------
  async function load(initial: boolean) {
    const started = performance.now();
    // With unsaved edits the tab isn't reloaded: the disk's version is merged with them.
    if (!initial && dirtyRef.current && !stash) {
      try {
        const c = await filesApi.read(p.path);
        seen.current = stampOf(c);
        if (c.kind === "text" && !mergingRef.current) beginMerge(norm(c.text ?? ""), stampOf(c), c);
      } catch { /* read again at the next change */ }
      return;
    }
    if (!initial) { reloadingRef.current = true; setReloading(true); }
    try {
      const c = stash ? await stashContent(p.path, stash, setStashSubject) : await filesApi.read(p.path);
      if (!stash) stamp.current = seen.current = stampOf(c);
      if (initial && !stash && c.kind === "text") {
        // Edits kept from the last run ("evergreen"): back in the tab.
        const raw = await editApi.kept(p.tabId);
        if (raw && p.keepUnsaved) { try { kept.current = JSON.parse(raw); } catch { kept.current = null; } }
        else if (raw) editApi.drop(p.tabId);
      }
      if (!initial) await new Promise((r) => window.setTimeout(r, Math.max(0, VEIL_MS - (performance.now() - started))));
      setContent(c);
      setError(null);
      if (!initial) {
        setReloaded(true);
        window.setTimeout(() => setReloaded(false), 4000);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      if (!initial) { reloadingRef.current = false; setReloading(false); }
    }
    if (!stash) filesApi.gitMarks(p.path).then((g) => { setGit(g); p.onGitStatus(g?.status ?? ""); });
  }
  useEffect(() => { load(true); }, [p.path]);
  useEffect(() => {
    if (!p.visible || stash) return;
    return poll(async () => {
      const s = await filesApi.stat(p.path);
      const now = s ? `${s[0]}:${s[1]}` : "";
      if (seen.current && now && now !== seen.current) await load(false);
    }, RELOAD_MS, { now: false });
  }, [p.visible, p.path]);
  // Back to the tab: the git marks may have changed meanwhile (a commit, a stash).
  useEffect(() => {
    if (p.visible && content && !stash) filesApi.gitMarks(p.path).then((g) => { setGit(g); p.onGitStatus(g?.status ?? ""); });
  }, [p.visible]);

  // ---- format ------------------------------------------------------------------
  const savedChoice = ext ? p.formats?.[ext] : undefined;
  useEffect(() => {
    let alive = true;
    resolveFormat(p.path, p.formats).then((r) => alive && setFormat(r));
    return () => { alive = false; };
  }, [p.path, JSON.stringify(savedChoice)]);

  // ---- the editor ----------------------------------------------------------------
  const text = content?.kind === "text" ? content.text ?? "" : null;
  const editable = text != null && !stash;
  useEffect(() => { if (editable) editApi.formatter(p.path).then(setFormatter); }, [p.path, editable]);

  // ---- differences ---------------------------------------------------------------
  const diffKey = p.diff.kind === "sandbox" ? `sandbox:${p.diff.base}:${p.diff.mainPath}` : p.diff.kind;
  // In a chat, only a file changed since the last commit has differences.
  const diffOff = text == null ? t("Not a text file")
    : p.diff.kind !== "head" ? null
    : git == null ? t("Not in a git repository")
    : git.status === "" && !dirty ? t("No changes since the last commit") : null;
  async function loadDiff(modified: string) {
    const src = p.diff;
    try {
      if (src.kind === "stash") {
        const now = await filesApi.read(p.path);
        setDiffData({ original: now.kind === "text" ? now.text ?? "" : "", modified, commit: null, subject: null, isNew: now.kind === "missing" });
      } else if (src.kind === "sandbox" && src.base === "main") {
        if (!src.mainPath) throw new Error(t("The context's folder isn't available."));
        const main = await filesApi.read(src.mainPath);
        if (main.kind !== "text" && main.kind !== "missing") throw new Error(t("This file isn't text."));
        setDiffData({ original: main.text ?? "", modified, commit: null, subject: null, isNew: main.kind === "missing" });
      } else {
        const b = await filesApi.gitBase(p.path, "HEAD");
        setDiffData({ original: b.text ?? "", modified, commit: b.commit, subject: b.subject, isNew: b.text == null });
      }
    } catch (e) {
      setDiffData({ error: String(e).replace(/^Error:\s*/, "") });
    }
  }
  // Read again when shown, when the file changes and when the comparison changes.
  useEffect(() => {
    if (mode === "diff" && text != null && p.visible) loadDiff(view.current && !stash ? view.current.state.doc.toString() : text);
  }, [mode, text, diffKey, p.visible]);
  // Asked to show the differences again (Ctrl+right click on an open file).
  useEffect(() => { if (p.showDiff) showDiffs(); }, [p.showDiff?.at]);
  function showDiffs() {
    diffLine.current = view.current ? view.current.state.doc.lineAt(view.current.state.selection.main.head).number : (firstLine.current ?? 1);
    setFind((f) => ({ ...f, open: false }));
    setGotoOpen(false);
    setMode("diff");
  }
  function showFile() {
    const line = diffNav.current?.line();
    setMode("file");
    if (line) requestAnimationFrame(() => { view.current?.requestMeasure(); goTo(String(line)); });
  }
  useLayoutEffect(() => {
    if (text == null || !host.current) return;
    const disk = norm(text);
    const v = view.current;
    if (v) {
      // A newer version on the disk, and no edits: shown as it is.
      if (!dirtyRef.current && v.state.doc.toString() !== disk) {
        const sel = v.state.selection.main;
        const top = v.scrollDOM.scrollTop, left = v.scrollDOM.scrollLeft;
        v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: disk }, selection: { anchor: Math.min(sel.anchor, disk.length) } });
        v.scrollDOM.scrollTop = top;
        v.scrollDOM.scrollLeft = left;
        requestAnimationFrame(() => { v.scrollDOM.scrollTop = top; v.scrollDOM.scrollLeft = left; });
      }
      if (!dirtyRef.current) baseDoc.current = v.state.doc;
      return;
    }
    const extensions = [
      comp2.readOnly.of(EditorState.readOnly.of(!editable)),
      gitGutter,
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      highlight,
      search({ createPanel: hiddenPanel }),
      comp.lang.of([]),
      comp.wrap.of(p.wrap ? EditorView.lineWrapping : []),
      comp.font.of(fontTheme(p.fontSize)),
      keymap.of([
        // The app's shortcuts (they can be changed in Settings).
        { any: (_v, e) => act.current.editorKey(e) },
        { key: "F3", run: (v) => findRef.current.open && findNext(v), shift: (v) => findRef.current.open && findPrevious(v) },
      ]),
      ...(editable ? [editingExtensions(), mergeExtensions, askExtensions, indentUnit.of(detectIndent(kept.current?.text ?? disk))] : []),
      EditorView.updateListener.of((u) => {
        if (u.selectionSet || u.docChanged) {
          const h = u.state.selection.main.head;
          const l = u.state.doc.lineAt(h);
          setCursor({ line: l.number, col: h - l.from + 1, lines: u.state.doc.lines });
          if (findRef.current.open) countHits(u.state);
          const m = u.state.field(mergeField, false);
          if (m !== undefined) setConflicts({ total: m?.conflicts.length ?? 0, current: conflictAt(u.state) + 1 });
          setHasSel(!u.state.selection.main.empty);
        }
        const pr = u.state.field(proposalField, false);
        if (pr !== undefined && (pr !== u.startState.field(proposalField, false) || u.selectionSet)) act.current.proposalChanged(u.state);
        if (u.docChanged) act.current.changed(u.state);
      }),
    ];
    let state: EditorState;
    const k = kept.current;
    kept.current = null;
    if (k && editable) {
      // Back from the last run: the edits, their undo history, and the version they were made on.
      try { state = EditorState.fromJSON(k.state as never, { extensions }, { history: historyField }); }
      catch { state = EditorState.create({ doc: k.text, extensions }); }
      baseDoc.current = Text.of(k.base.split("\n"));
      stamp.current = k.stamp;
    } else {
      state = EditorState.create({ doc: disk, extensions });
      baseDoc.current = state.doc;
    }
    const nv = new EditorView({ parent: host.current, state });
    view.current = nv;
    setProposalHandlers(nv, {
      accept: (id) => { const spec = acceptItems(nv.state, [id]); if (spec) nv.dispatch(spec); },
      discard: (id) => nv.dispatch({ effects: discardItems([id]) }),
    });
    setCursor({ line: 1, col: 1, lines: nv.state.doc.lines });
    if (k && editable) {
      act.current.changed(nv.state);
      // The file changed on the disk since: merged with the edits.
      if (k.base !== disk && content) beginMerge(disk, seen.current, content);
    }
    if (firstLine.current) goTo(String(firstLine.current), false);
  }, [text]);
  useEffect(() => () => { view.current?.destroy(); view.current = null; }, []);
  // Opened again on another line: go there.
  useEffect(() => { if (p.line && view.current) goTo(String(p.line.n)); }, [p.line?.at]);
  const wrapRef = useRef(p.wrap);
  wrapRef.current = p.wrap;
  const findRef = useRef(find);
  findRef.current = find;

  useEffect(() => { view.current?.dispatch({ effects: comp.wrap.reconfigure(p.wrap ? EditorView.lineWrapping : []) }); }, [p.wrap, !!view.current]);
  useEffect(() => { view.current?.dispatch({ effects: comp.font.reconfigure(fontTheme(p.fontSize)) }); }, [p.fontSize, !!view.current]);
  useEffect(() => { view.current?.dispatch({ effects: comp.lang.reconfigure(format?.extension ?? []) }); }, [format, !!view.current]);
  useEffect(() => { if (!dirtyRef.current) view.current?.dispatch({ effects: setMarks.of(git?.marks ?? []) }); }, [git, text, !!view.current]);
  useEffect(() => { view.current?.dispatch({ effects: comp2.readOnly.reconfigure(EditorState.readOnly.of(!editable || !!askRun)) }); }, [editable, !!askRun, !!view.current]);

  // ---- editing -------------------------------------------------------------------
  const marksTimer = useRef(0);
  const keepTimer = useRef(0);
  function markDirty(d: boolean) {
    if (d === dirtyRef.current) return;
    dirtyRef.current = d;
    setDirty(d);
    p.onDirty(d);
  }
  /** After every edit: unsaved or not, the marks of the unsaved lines, the kept copy. */
  function changed(state: EditorState) {
    const base = baseDoc.current;
    markDirty(!!mergingRef.current || (!!base && !state.doc.eq(base)));
    window.clearTimeout(marksTimer.current);
    marksTimer.current = window.setTimeout(() => {
      const v = view.current, b = baseDoc.current;
      if (!v || !b) return;
      const lines = dirtyRef.current && !mergingRef.current && v.state.doc.lines < 200_000 ? changedLines(b, v.state.doc) : [];
      v.dispatch({ effects: setUnsavedLines.of(lines) });
    }, 250);
    if (p.keepUnsaved) {
      window.clearTimeout(keepTimer.current);
      keepTimer.current = window.setTimeout(keepNow, 800);
    }
  }
  /** "Evergreen": the edits (and undo history) to a file of the data folder; or no file when saved. */
  function keepNow() {
    const v = view.current, b = baseDoc.current;
    if (!v || !b || !p.keepUnsaved) return;
    if (!dirtyRef.current) { editApi.drop(p.tabId); return; }
    const m = mergingRef.current;
    const data: Kept = m
      // During a merge the edits from before it are kept: the merge starts again next time.
      ? { base: b.toString(), text: m.mine, stamp: stamp.current }
      : { base: b.toString(), text: v.state.doc.toString(), stamp: stamp.current, state: v.state.toJSON({ history: historyField }) };
    editApi.keep(p.tabId, JSON.stringify(data));
  }
  useEffect(() => { if (!p.keepUnsaved) editApi.drop(p.tabId); else keepNow(); }, [p.keepUnsaved]);

  async function save(): Promise<boolean> {
    const v = view.current;
    if (!v || !editable || !content) return false;
    if (mergingRef.current) { setFlash(Date.now()); return false; }
    if (!dirtyRef.current) return true;
    if (savingRef.current) return false;
    savingRef.current = true;
    const doc = v.state.doc;
    const eol = crlf ? "\r\n" : "\n";
    const out = doc.sliceString(0, doc.length, eol);
    setBusy("save");
    setNote(null);
    try {
      const r = await editApi.write(p.path, out, content.encoding ?? "UTF-8", content.kind === "missing" ? "" : stamp.current);
      if (r.changed) {
        // Someone else wrote it meanwhile: nothing written, merge first.
        await load(false);
        setFlash(Date.now());
        return false;
      }
      stamp.current = seen.current = r.stamp;
      baseDoc.current = doc;
      changed(v.state);
      const [size, mtime] = r.stamp.split(":").map(Number);
      setContent((c) => (c ? { ...c, text: out, size, mtime } : c));
      editApi.drop(p.tabId);
      filesApi.gitMarks(p.path).then((g) => { setGit(g); p.onGitStatus(g?.status ?? ""); });
      return true;
    } catch (e) {
      setNote(t("Not saved: {error}", { error: String(e).replace(/^Error:\s*/, "") }));
      return false;
    } finally {
      savingRef.current = false;
      setBusy(null);
    }
  }
  const savingRef = useRef(false);

  const claudeCall = (): ClaudeCall | null => (p.claude ? { configDir: p.claude.configDir, apiKeyAccount: p.claude.apiKeyAccount, model: p.claude.model } : null);
  async function formatFile() {
    const v = view.current;
    if (!v || !editable || busy || mergingRef.current) return;
    if (!formatter && !p.claude) { setNote(t("No formatter in the project, and Claude is off.")); return; }
    const before = v.state.doc.toString();
    setBusy(formatter ? "format" : "claude");
    setNote(null);
    try {
      const out = norm(await editApi.format(p.path, before, claudeCall()));
      if (v.state.doc.toString() !== before) { setNote(t("Not formatted: the text changed meanwhile.")); return; }
      if (out !== before) v.dispatch({ ...replaceSmart(v.state.doc, out), userEvent: "format" });
    } catch (e) {
      setNote(t("Not formatted: {error}", { error: String(e).replace(/^Error:\s*/, "") }));
    } finally {
      setBusy(null);
    }
  }

  // ---- merge with the disk's version -----------------------------------------------
  function beginMerge(theirs: string, theirsStamp: string, c: FileContent) {
    const v = view.current, b = baseDoc.current;
    if (!v || !b) return;
    const mine = v.state.doc.toString();
    if (theirs === b.toString()) { stamp.current = theirsStamp; return; }
    const segs = merge3(b.toJSON(), v.state.doc.toJSON(), theirs.split("\n"));
    const { text: merged, effect } = startMerge(segs);
    const m = { theirs, stamp: theirsStamp, mine, content: c };
    mergingRef.current = m;
    setMerging(m);
    setMode("file");
    v.dispatch({ ...replaceSmart(v.state.doc, merged), effects: effect, annotations: Transaction.addToHistory.of(false) });
    markDirty(true);
    const st = v.state.field(mergeField, false);
    setConflicts({ total: st?.conflicts.length ?? 0, current: conflictAt(v.state) + 1 });
    if (st?.conflicts.length) goToConflict(0);
  }
  /** The merge is over: the edits now stand on the disk's version. */
  function finishMerge(textNow?: string) {
    const v = view.current, m = mergingRef.current;
    if (!v || !m) return;
    const spec = textNow != null ? replaceSmart(v.state.doc, textNow) : {};
    mergingRef.current = null;
    setMerging(null);
    baseDoc.current = Text.of(m.theirs.split("\n"));
    stamp.current = m.stamp;
    v.dispatch({ ...spec, effects: endMerge() });
    changed(v.state);
    setContent(m.content);
    setConflicts({ total: 0, current: 0 });
  }
  function goToConflict(i: number) {
    const v = view.current;
    const cs = v?.state.field(mergeField, false)?.conflicts;
    if (!v || !cs?.length) return;
    const c = cs[((i % cs.length) + cs.length) % cs.length];
    v.dispatch({ selection: { anchor: c.from }, effects: EditorView.scrollIntoView(c.from, { y: "center" }) });
    v.focus();
  }
  function choose(kind: "mine" | "theirs" | "both") {
    const v = view.current;
    if (!v) return;
    const i = conflictAt(v.state);
    const c = v.state.field(mergeField, false)?.conflicts[i];
    if (!c) return;
    const { mine, theirs } = conflictTexts(v.state.doc, c);
    const text = kind === "mine" ? mine : kind === "theirs" ? theirs : [mine, theirs].filter((x) => x !== "").join("\n");
    const spec = resolveConflict(v.state, i, text);
    if (spec) v.dispatch(spec);
    // On to the next one, if any.
    if (v.state.field(mergeField, false)?.conflicts.length) goToConflict(Math.min(i, v.state.field(mergeField)!.conflicts.length - 1));
    else v.focus();
  }
  async function askClaude() {
    const v = view.current, call = claudeCall();
    const cs = v?.state.field(mergeField, false)?.conflicts;
    if (!v || !call || !cs?.length || busy) return;
    const doc = v.state.doc;
    const around = (pos: number, dir: -1 | 1) => {
      const l = doc.lineAt(Math.max(0, Math.min(pos, doc.length)));
      const from = dir < 0 ? Math.max(1, l.number - 3) : l.number, to = dir < 0 ? l.number - 1 : Math.min(doc.lines, l.number + 2);
      return to < from ? "" : doc.sliceString(doc.line(from).from, doc.line(to).to);
    };
    const ask = cs.map((c) => ({ ...conflictTexts(doc, c), base: c.base, before: around(c.from, -1), after: c.to >= doc.length ? "" : around(c.to, 1) }));
    const before = doc.toString();
    setBusy("claude");
    setNote(null);
    try {
      const out = await editApi.mergeAsk(p.path, ask, call);
      if (v.state.doc.toString() !== before) { setNote(t("Claude's answer wasn't used: the text changed meanwhile.")); return; }
      // From the last one: the positions of the others don't move.
      for (let i = out.length - 1; i >= 0; i--) {
        const spec = resolveConflict(v.state, i, norm(out[i]).replace(/\n$/, ""), true);
        if (spec) v.dispatch(spec);
      }
    } catch (e) {
      setNote(t("Claude couldn't resolve the conflicts: {error}", { error: String(e).replace(/^Error:\s*/, "") }));
    } finally {
      setBusy(null);
    }
  }

  // ---- "Ask Claude" -------------------------------------------------------------
  function openAsk() {
    if (!editableRef.current || !p.claude || mergingRef.current || askRunRef.current) return;
    setGotoOpen(false);
    setAskOpen(true);
  }
  function selectedLines(): { from: number; to: number } | null {
    const v = view.current;
    if (!v || v.state.selection.main.empty) return null;
    const { from, to } = v.state.selection.main;
    const doc = v.state.doc;
    const a = doc.lineAt(from).number;
    // A selection ending at the start of a line doesn't take that line.
    const b = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to).number;
    return { from: a, to: b };
  }
  async function sendAsk(scope: AskScope, prompt: string) {
    const v = view.current, call = claudeCall();
    if (!v || !call || askRunRef.current) return;
    askLast.current = { scope, prompt };
    setAskOpen(false);
    // A new request replaces the proposal still open.
    if (v.state.field(proposalField, false)) v.dispatch({ effects: endProposal() });
    setProposal(null);
    const sel = scope === "selection" ? selectedLines() : null;
    const doc = v.state.doc;
    const run: AskRun = {
      id: `${p.tabId}:${Date.now()}`, scope, prompt, text: doc.toString(),
      within: sel ? { from: doc.line(sel.from).from, to: doc.line(sel.to).to } : null,
    };
    askRunRef.current = run;
    setAskRun(run);
    setNote(null);
    try {
      const raw = await askApi.ask({
        id: run.id, path: p.path, text: run.text, prompt, scope: sel ? "selection" : scope === "selection" ? "folder" : scope,
        selFrom: sel?.from ?? null, selTo: sel?.to ?? null, dirs: p.dirs, claude: call,
      });
      if (askRunRef.current?.id !== run.id) return;
      const vv = view.current;
      if (!vv) return;
      vv.dispatch({ effects: clearProgress() });
      showAnswer(vv, parseAnswer(raw), run);
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      if (msg !== "stopped" && askRunRef.current?.id === run.id) setNote(t("Claude couldn't do it: {error}", { error: msg }));
      view.current?.dispatch({ effects: clearProgress() });
    } finally {
      if (askRunRef.current?.id === run.id) { askRunRef.current = null; setAskRun(null); }
    }
  }
  function stopAsk() {
    const run = askRunRef.current;
    if (!run) return;
    askApi.stop(run.id);
    askRunRef.current = null;
    setAskRun(null);
    view.current?.dispatch({ effects: clearProgress() });
    view.current?.focus();
  }
  // While Claude writes: where it is.
  useEffect(() => {
    if (!askRun) return;
    let last = 0;
    const off = listen<{ id: string; text: string }>("file-ask-progress", (e) => {
      const v = view.current, run = askRunRef.current;
      if (!v || !run || e.payload.id !== run.id) return;
      const now = Date.now();
      if (now - last < 150) return;
      last = now;
      const a = parseAnswer(e.payload.text);
      const done: { from: number; to: number }[] = [];
      let now2: { from: number; to: number } | null = null, after = run.within?.from ?? 0;
      for (const ed of a.edits) {
        if (!ed.oldDone) break;
        const r = locate(v.state.doc, ed.old, run.within, after);
        if (!r) continue;
        after = r.to;
        if (ed.done) done.push(r);
        else now2 = r;
      }
      v.dispatch({ effects: showProgress(done, now2) });
      const at = now2 ?? done[done.length - 1];
      if (at) v.dispatch({ effects: EditorView.scrollIntoView(at.from, { y: "nearest", yMargin: 60 }) });
    });
    return () => { off.then((f) => f()); };
  }, [askRun]);
  // Claude's answer: its changes, placed in the text, to review (or applied at once).
  function showAnswer(v: EditorView, a: AskAnswer, run: AskRun) {
    // The text may have changed while it worked (it is read-only, but a reload can happen).
    if (v.state.doc.toString() !== run.text) { setNote(t("Claude's answer wasn't used: the text changed meanwhile.")); return; }
    const out: ProposalItem[] = [];
    let after = run.within?.from ?? 0, lost = 0;
    a.edits.forEach((ed, i) => {
      if (!ed.done) { lost++; return; }
      const r = locate(v.state.doc, ed.old, run.within, after);
      if (!r || out.some((o) => r.from <= o.to && r.to >= o.from)) { lost++; return; }
      after = r.to;
      if (v.state.doc.sliceString(r.from, r.to) === ed.insert) return;
      out.push({ id: i, from: r.from, to: r.to, insert: ed.insert, title: ed.title, why: ed.why });
    });
    out.sort((x, y) => x.from - y.from);
    if (lost) setNote(lost === 1 ? t("1 change by Claude couldn't be placed in the text.") : t("{n} changes by Claude couldn't be placed in the text.", { n: lost }));
    if (!out.length && !a.others.length) {
      if (!lost) setNote(a.summary ? t("No changes: {summary}", { summary: a.summary }) : t("Claude didn't change anything."));
      return;
    }
    const applied = p.askApplyNow && out.length > 0;
    setProposal({ summary: a.summary, others: a.others, applied, count: out.length, run, answer: a, items: out });
    if (!out.length) return;
    v.dispatch({ effects: startProposal(out) });
    if (applied) {
      const spec = acceptItems(v.state, null);
      if (spec) v.dispatch(spec);
    } else {
      v.dispatch({ selection: { anchor: out[0].from }, effects: EditorView.scrollIntoView(out[0].from, { y: "center" }) });
    }
    v.focus();
  }
  function proposalChanged(state: EditorState) {
    const list = state.field(proposalField, false);
    if (!list) { setItems({ total: 0, current: 0 }); return; }
    const head = state.selection.main.head;
    const i = list.findIndex((it) => head >= it.from && head <= Math.max(it.to, it.from));
    setItems({ total: list.length, current: i + 1 });
    // All accepted or discarded: the bar stays only for other files to change.
    if (!list.length) {
      setProposal((pr) => (pr && (pr.applied || (pr.others.length && !pr.othersDone)) ? pr : null));
      requestAnimationFrame(() => { const v = view.current; if (v?.state.field(proposalField, false)?.length === 0) v.dispatch({ effects: endProposal() }); });
    }
  }
  function goToItem(i: number) {
    const v = view.current;
    const list = v?.state.field(proposalField, false);
    if (!v || !list?.length) return;
    const it = list[(i + list.length) % list.length];
    v.dispatch({ selection: { anchor: it.from }, effects: EditorView.scrollIntoView(it.from, { y: "center" }) });
    v.focus();
  }
  function closeProposal() {
    const v = view.current;
    if (v?.state.field(proposalField, false)) v.dispatch({ effects: endProposal() });
    setProposal(null);
    v?.focus();
  }
  function handoff() {
    const pr = proposal;
    if (!pr) return;
    const edits = pr.answer.edits.filter((e) => e.done).map((e) => `### ${e.title}\n${e.why}\n\nReplace:\n\`\`\`\n${e.old}\n\`\`\`\nwith:\n\`\`\`\n${e.insert}\n\`\`\``).join("\n\n");
    const scope = pr.run.scope === "selection" && pr.run.within ? "the selected lines" : pr.run.scope === "context" ? "the whole project" : "the file's folder";
    const task = [
      "# Task from the editor",
      "",
      `In Gian Claudio's editor, the user asked Claude to change the file \`${p.path}\` (looking at ${scope}):`,
      "",
      `> ${pr.run.prompt.replace(/\n/g, "\n> ")}`,
      "",
      "Claude, changing only that file, proposed what follows, and found that other files must change too. Do the whole job: the changes to that file (they were NOT applied: the file is as it is on disk) and to the other files, then say what you did.",
      "",
      "## Summary",
      pr.summary || "(none)",
      "",
      "## Proposed changes to the file",
      edits || "(none)",
      "",
      "## Other files to change",
      ...pr.others.map((o) => `- \`${o.path}\`${o.why ? `: ${o.why}` : ""}`),
      "",
    ].join("\n");
    p.onHandoff(task);
    closeProposal();
  }
  // Stop Claude when the tab goes.
  useEffect(() => () => { const r = askRunRef.current; if (r) askApi.stop(r.id); }, []);

  // Up to date functions for the keymap (made once, with the view).
  const act = useRef({ save, formatFile, changed, openAsk, proposalChanged, editorKey });
  act.current = { save, formatFile, changed, openAsk, proposalChanged, editorKey };
  // The tab's entry, for closing it and for quitting.
  useEffect(() => {
    if (!editable) return;
    editors.set(p.tabId, {
      name,
      dirty: () => dirtyRef.current,
      save: () => act.current.save(),
      discard: () => { window.clearTimeout(keepTimer.current); dirtyRef.current = false; editApi.drop(p.tabId); },
    });
    return () => { editors.delete(p.tabId); };
  }, [p.tabId, editable, name]);
  useEffect(() => () => { window.clearTimeout(marksTimer.current); window.clearTimeout(keepTimer.current); }, []);
  // Shown again: measure (it was hidden) and take the keyboard, so Ctrl+F works at once.
  useEffect(() => { if (p.visible) requestAnimationFrame(() => { view.current?.requestMeasure(); if (!findRef.current.open) view.current?.focus(); }); }, [p.visible, !!view.current]);

  // ---- find ----------------------------------------------------------------------
  function query(f = findRef.current) {
    return new SearchQuery({ search: f.text, caseSensitive: f.caseSensitive, wholeWord: f.wholeWord, regexp: f.regexp, replace: f.with });
  }
  function countHits(state: EditorState) {
    const q = query();
    if (!q.valid) { setHits({ total: 0, current: 0, lines: [] }); return; }
    const sel = state.selection.main;
    const cur = q.getCursor(state);
    let total = 0, current = 0;
    const lines: number[] = [];
    for (let r = cur.next(); !r.done && total < MAX_COUNT; r = cur.next()) {
      total++;
      if (r.value.from === sel.from && r.value.to === sel.to) current = total;
      if (lines.length < 400) lines.push(state.doc.lineAt(r.value.from).number);
    }
    setHits({ total, current, lines });
  }
  function openFind(replace = false) {
    const v = view.current;
    const sel = v ? v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to) : "";
    setFind((f) => ({ ...f, open: true, replace: replace && editableRef.current, text: sel && !sel.includes("\n") ? sel : f.text }));
    setGotoOpen(false);
    requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
  }
  function closeFind() {
    setFind((f) => ({ ...f, open: false }));
    if (view.current) { closeSearchPanel(view.current); view.current.focus(); }
  }
  // Every change of the find box: new query, jump to the first match from the cursor.
  useEffect(() => {
    const v = view.current;
    if (!v || !find.open) return;
    openSearchPanel(v);
    v.dispatch({ effects: setSearchQuery.of(query(find)) });
    if (find.text) {
      const from = v.state.selection.main.from;
      v.dispatch({ selection: { anchor: from } });
      findNext(v);
    }
    countHits(v.state);
  }, [find.open, find.text, find.caseSensitive, find.wholeWord, find.regexp]);
  // The replacement only changes the query, not the position.
  useEffect(() => { const v = view.current; if (v && find.open) v.dispatch({ effects: setSearchQuery.of(query(find)) }); }, [find.with]);
  const editableRef = useRef(editable);
  editableRef.current = editable;
  function replaceOne(all: boolean) {
    const v = view.current;
    if (!v || !editable) return;
    (all ? replaceAll : replaceNext)(v);
    countHits(v.state);
  }
  useEscape(closeFind, find.open && p.visible);
  const step = (back: boolean) => { const v = view.current; if (v) { (back ? findPrevious : findNext)(v); countHits(v.state); } };

  // ---- go to line ----------------------------------------------------------------
  function goTo(value: string, focus = true) {
    const v = view.current;
    const m = value.trim().match(/^(\d+)(?:[:,](\d+))?$/);
    if (!v || !m) return;
    const line = v.state.doc.line(Math.min(Math.max(1, +m[1]), v.state.doc.lines));
    const pos = Math.min(line.from + Math.max(0, (+(m[2] ?? 1)) - 1), line.to);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    if (focus) v.focus();
  }
  useEscape(() => { setGotoOpen(false); view.current?.focus(); }, gotoOpen && p.visible);

  /** The editor's shortcuts (see shortcuts.ts); true when the key was one. */
  function editorKey(e: KeyboardEvent): boolean {
    if (matches(e, "save")) save();
    else if (matches(e, "find")) openFind();
    else if (matches(e, "replace")) { if (!editableRef.current) return false; openFind(true); }
    else if (matches(e, "goto")) { setGotoOpen(true); setFind((f) => ({ ...f, open: false })); }
    else if (matches(e, "format")) formatFile();
    else if (matches(e, "wrap")) p.onWrap(!wrapRef.current);
    else if (matches(e, "ask")) openAsk();
    else return false;
    return true;
  }
  // Shortcuts also work when the focus is on the toolbar, not in the text.
  function onKey(e: React.KeyboardEvent) {
    if (e.key === "F7" && mode === "diff" && !(e.target as HTMLElement).closest(".cm-editor")) {
      e.preventDefault();
      (e.shiftKey ? diffNav.current?.prev : diffNav.current?.next)?.();
      return;
    }
    // In the text the editor's keymap had it already.
    if (e.defaultPrevented || (e.target as HTMLElement).closest(".fv-code .cm-editor")) return;
    if (mode === "diff" && (matches(e, "find") || matches(e, "goto") || matches(e, "replace"))) { e.preventDefault(); showFile(); return; }
    if (editorKey(e.nativeEvent)) e.preventDefault();
  }

  // ---- unknown format ----------------------------------------------------------
  const askNow = asking ?? (format?.unknown && !dismissed && text != null ? "auto" : null);

  const openSystem = () => filesApi.openSystem(p.path).catch(() => {});
  const crlf = text != null && text.includes("\r\n");
  const ruler = text != null && cursor.lines > 1;

  return (
    <div className="fv" onKeyDown={onKey} onKeyDownCapture={(e) => { if (reloadingRef.current) { e.preventDefault(); e.stopPropagation(); } }}>
      <div className="fv-bar">
        <span className="fv-name" title={p.path}>{name}</span>
        {stash && <span className="fv-pill" title={t("The file as it is in this stash")}><Icon name="stash" size={12} />{stashSubject ? `«${stashSubject}»` : t("Stash")}</span>}
        {git?.status === "M" && (
          <span className="fv-pill git" title={t("Changes since the last commit")}><b className="m">M</b><span className="a">+{git.added}</span><span className="d">−{git.removed}</span></span>
        )}
        {git?.status === "A" && <span className="fv-pill git" title={t("Not in the last commit yet")}><b className="a">A</b>{t("new")}</span>}
        <div className={`fv-actions${reloading ? " busy" : ""}`} inert={reloading || undefined}>
          {content?.kind === "image" && <div className="fv-slot" ref={setSlot} />}
          {content?.kind === "text" && (
            <span className="fv-seg" role="group" aria-label={t("Show")}>
              <button className={mode === "file" ? "on" : ""} title={t("File")} aria-pressed={mode === "file"} onClick={showFile}><Icon name="file" size={15} /></button>
              <button className={mode === "diff" ? "on" : ""} disabled={!!diffOff && mode !== "diff"} aria-pressed={mode === "diff"}
                title={diffOff && mode !== "diff" ? `${t("Differences")}: ${diffOff}` : t("Differences (Ctrl+right click on a file)")} onClick={showDiffs}><Icon name="diff" size={15} /></button>
            </span>
          )}
          {content?.kind === "text" && mode === "diff" && (
            <>
              <span className="fv-sep" />
              <span className="fv-seg" role="group" aria-label={t("Layout")}>
                <button className={layout === "unified" ? "on" : ""} title={t("Unified")} aria-pressed={layout === "unified"} onClick={() => setLayout("unified")}><Icon name="diffUnified" size={15} /></button>
                <button className={layout === "split" ? "on" : ""} title={t("Side by side")} aria-pressed={layout === "split"} onClick={() => setLayout("split")}><Icon name="diffSplit" size={15} /></button>
              </span>
              <span className="fv-dnav">
                {diffStats.total > 0 && <span>{t("{n} of {total}", { n: diffStats.current || "–", total: diffStats.total })}</span>}
                <button className="fv-nav" title={t("Previous change (Shift+F7)")} disabled={!diffStats.total} onClick={() => diffNav.current?.prev()}><Icon name="chevronUp" size={14} /></button>
                <button className="fv-nav" title={t("Next change (F7)")} disabled={!diffStats.total} onClick={() => diffNav.current?.next()}><Icon name="chevronDown" size={14} /></button>
              </span>
              <span className="fv-sep" />
            </>
          )}
          {content?.kind === "text" && mode === "file" && (
            <>
              <span className="fv-sep" />
              <button className={`ib${find.open ? " on" : ""}`} title={withKey(t("Find"), "find")} onClick={() => (find.open ? closeFind() : openFind())}><Icon name="search" size={15} /></button>
              <button className={`ib${gotoOpen ? " on" : ""}`} title={withKey(t("Go to line"), "goto")} onClick={() => setGotoOpen((o) => !o)}><Icon name="hash" size={15} /></button>
              <button className={`ib${p.wrap ? " on" : ""}`} title={withKey(p.wrap ? t("Wrap long lines: on") : t("Wrap long lines: off"), "wrap")} aria-pressed={p.wrap} onClick={() => p.onWrap(!p.wrap)}><Icon name="wrap" size={15} /></button>
              <span className="fv-sep" />
            </>
          )}
          {editable && (
            <>
              <button className={`ib ask${askOpen || askRun || proposal ? " on" : ""}`} disabled={!p.claude || !!merging || !!askRun}
                title={!p.claude ? t("Ask Claude: Claude is off") : merging ? t("Ask Claude: first finish the merge") : withKey(t("Ask Claude"), "ask")}
                onClick={() => (askOpen ? setAskOpen(false) : openAsk())}><Icon name="star4" size={15} /></button>
              <button className={`ib${dirty && !merging ? " save" : ""}`} disabled={!dirty || !!merging || busy === "save"} onClick={() => save()}
                title={merging ? t("Save: first finish the merge") : dirty ? withKey(t("Save"), "save") : t("Saved")}><Icon name="save" size={15} /></button>
            </>
          )}
          <button className="ib" title={t("Open with the default app")} onClick={openSystem}><Icon name="arrowUpRight" size={15} /></button>
          <Menu items={[
            ...(editable ? [{
              label: `${t("Format the file")} · ${formatter ?? "Claude"}`, icon: formatter ? "wrench" as const : "star4" as const, hint: keyLabel(keyOf("format")),
              disabled: !!merging || !!busy || (!formatter && !p.claude),
              title: formatter ? t("With the project's formatter") : p.claude ? t("No formatter in the project: Claude formats it") : t("No formatter in the project, and Claude is off"),
              onClick: () => { formatFile(); },
            }] : []),
            { label: t("Show in Explorer"), icon: "folder", onClick: () => api.revealFile(p.path).catch(() => {}) },
            { label: t("Copy path"), icon: "copy", onClick: () => navigator.clipboard.writeText(p.path).catch(() => {}) },
            ...(content?.kind === "text" && ext ? [{ label: t("Read .{ext} files as…", { ext }), icon: "fileQuestion" as const, onClick: () => setAsking("menu") }] : []),
          ]} />
        </div>
      </div>

      {merging && (
        <MergeBar key={flash} total={conflicts.total} current={conflicts.current} claudeBusy={p.claudeBusy} busy={busy === "claude"} claude={!!p.claude}
          onPrev={() => goToConflict((conflicts.current || 1) - 2)} onNext={() => goToConflict(conflicts.current)}
          onChoose={choose} onAsk={askClaude} onMerge={() => finishMerge()}
          onReload={() => { const m = mergingRef.current; if (m) finishMerge(m.theirs); }}
          onKeepMine={() => { const m = mergingRef.current; if (m) finishMerge(m.mine); }} />
      )}

      {askRun && <AskWorking scope={askRun.within ? "selection" : askRun.scope === "selection" ? "folder" : askRun.scope} prompt={askRun.prompt} onStop={stopAsk} />}
      {proposal && !askRun && (
        <AskProposal summary={proposal.summary} total={proposal.applied ? proposal.count : items.total} current={items.current} applied={proposal.applied}
          others={proposal.othersDone ? [] : proposal.others}
          onAcceptAll={() => { const v = view.current; const spec = v && acceptItems(v.state, null); if (v && spec) v.dispatch(spec); }}
          onDiscardAll={() => { const v = view.current; const list = v?.state.field(proposalField, false); if (v && list) v.dispatch({ effects: discardItems(list.map((x) => x.id)) }); closeProposal(); }}
          onAgain={() => { closeProposal(); openAsk(); }}
          onPrev={() => goToItem((items.current || 1) - 2)} onNext={() => goToItem(items.current)}
          onHandoff={handoff}
          onOnlyThis={() => setProposal((pr) => (pr && (pr.applied || items.total) ? { ...pr, othersDone: true } : null))}
          onUndo={() => { const v = view.current; if (v) undo(v); closeProposal(); }}
          onClose={closeProposal} />
      )}

      <div className="fv-body">
        {askOpen && p.claude && (
          <AskPopover hasSelection={hasSel} scope={askLast.current.scope} prompt={askLast.current.prompt}
            account={{ name: p.claude.accountName, color: p.claude.accountColor }}
            onSend={sendAsk} onClose={() => { setAskOpen(false); view.current?.focus(); }} />
        )}
        {content?.kind === "text" && (
          <>
            <div ref={host} className="fv-code" style={mode === "diff" ? { display: "none" } : undefined} />
            {mode === "diff" && (
              <div className="fv-diff">
                <DiffHead source={p.diff} data={diffData} stashSubject={stashSubject} />
                {diffData && "error" in diffData ? (
                  <div className="fv-empty"><Icon name="alert" size={22} /><b>{t("The differences can't be shown.")}</b><code>{diffData.error}</code></div>
                ) : diffData ? (
                  <>
                    <DiffView original={diffData.original} modified={diffData.modified} layout={layout} lang={format?.extension ?? NO_LANG}
                      fontSize={p.fontSize} wrap={p.wrap} startLine={diffLine.current} onStats={setDiffStats} nav={diffNav} />
                    {diffStats.total === 0 && <div className="fv-nodiff"><Icon name="check" size={14} />{t("No differences")}</div>}
                  </>
                ) : null}
              </div>
            )}
            {ruler && mode === "file" && (
              <div className="fv-ruler" aria-hidden="true">
                {git?.marks.map((m, i) => <i key={`g${i}`} className={`fv-gm-${m.kind}`} style={{ top: `${((m.line - 1) / cursor.lines) * 100}%` }} />)}
                {find.open && hits.lines.map((l, i) => <i key={`f${i}`} className="hit" style={{ top: `${((l - 1) / cursor.lines) * 100}%` }} />)}
              </div>
            )}
            {find.open && (
              <div className={`fv-find${find.replace ? " two" : ""}`} role="search">
                <label className="fv-in">
                  <Icon name="search" size={14} />
                  <input ref={findInput} value={find.text} placeholder={t("Find")} spellCheck={false}
                    onChange={(e) => setFind((f) => ({ ...f, text: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === "F3") { e.preventDefault(); step(e.shiftKey); } }} />
                </label>
                <button className={`fv-opt${find.caseSensitive ? " on" : ""}`} title={t("Match case")} aria-pressed={find.caseSensitive} onClick={() => setFind((f) => ({ ...f, caseSensitive: !f.caseSensitive }))}>Aa</button>
                <button className={`fv-opt${find.wholeWord ? " on" : ""}`} title={t("Whole word")} aria-pressed={find.wholeWord} onClick={() => setFind((f) => ({ ...f, wholeWord: !f.wholeWord }))}>ab</button>
                <button className={`fv-opt${find.regexp ? " on" : ""}`} title={t("Regular expression")} aria-pressed={find.regexp} onClick={() => setFind((f) => ({ ...f, regexp: !f.regexp }))}>.*</button>
                <span className="fv-cnt">{!find.text ? "" : hits.total === 0 ? t("No results") : t("{n} of {total}", { n: hits.current || "–", total: hits.total >= MAX_COUNT ? `${MAX_COUNT}+` : hits.total })}</span>
                <button className="fv-nav" title={t("Previous (Shift+Enter)")} disabled={!hits.total} onClick={() => step(true)}><Icon name="chevronUp" size={14} /></button>
                <button className="fv-nav" title={t("Next (Enter)")} disabled={!hits.total} onClick={() => step(false)}><Icon name="chevronDown" size={14} /></button>
                <button className="fv-nav" title={t("Close (Esc)")} onClick={closeFind}><Icon name="x" size={14} /></button>
                {find.replace && (
                  <div className="fv-repl">
                    <label className="fv-in">
                      <Icon name="replace" size={14} />
                      <input value={find.with} placeholder={t("Replace with")} spellCheck={false} autoFocus
                        onChange={(e) => setFind((f) => ({ ...f, with: e.target.value }))}
                        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); replaceOne(e.ctrlKey && e.altKey); } }} />
                    </label>
                    <button className="fv-nav" title={t("Replace (Enter)")} disabled={!hits.total} onClick={() => replaceOne(false)}><Icon name="replace" size={14} /></button>
                    <button className="fv-nav" title={t("Replace all (Ctrl+Alt+Enter)")} disabled={!hits.total} onClick={() => replaceOne(true)}><Icon name="replaceAll" size={14} /></button>
                  </div>
                )}
              </div>
            )}
            {gotoOpen && <GoTo lines={cursor.lines} onGo={(v) => { goTo(v); setGotoOpen(false); }} />}
          </>
        )}
        {content?.kind === "image" && content.dataUrl && <ImageView src={content.dataUrl} size={content.size} name={name} path={p.path} slot={slot} />}
        {content && content.kind !== "text" && content.kind !== "image" && (
          <div className="fv-empty">
            <Icon name={content.kind === "missing" ? "alert" : "file"} size={22} />
            <b>{content.kind === "missing" ? t("The file isn't there anymore.") : content.kind === "dir" ? t("This is a folder.") : content.kind === "large" ? t("The file is too large to show here.") : t("This file isn't text.")}</b>
            {content.kind !== "missing" && <button className="btn" onClick={openSystem}><Icon name="arrowUpRight" size={14} />{content.kind === "dir" ? t("Open in Explorer") : t("Open with the default app")}</button>}
          </div>
        )}
        {!content && error && <div className="fv-empty"><Icon name="alert" size={22} /><b>{t("The file can't be read.")}</b><code>{error}</code></div>}
        {reloading && <div className="fv-veil" aria-busy="true" aria-label={t("Reloading the file")}><span className="fv-veil-spin" /></div>}
      </div>

      {content?.kind === "text" && (
        <div className="fv-status">
          <span>{format?.label ?? ""}</span>
          {mode === "diff" ? (
            <>
              <span>{layout === "unified" ? t("Differences · unified") : t("Differences · side by side")}</span>
              <span>{diffStats.total === 1 ? t("1 change") : t("{n} changes", { n: diffStats.total })}</span>
              <span className="fv-st-ln"><span className="a">+{diffStats.added}</span> <span className="d">−{diffStats.removed}</span></span>
            </>
          ) : (<>
          <span>{t("Line {line}, col {col}", { line: cursor.line, col: cursor.col })}</span>
          <span>{cursor.lines === 1 ? t("1 line") : t("{n} lines", { n: cursor.lines.toLocaleString() })}</span>
          <span>{content.encoding}</span>
          <span>{crlf ? "CRLF" : "LF"}</span>
          </>)}
          <span className="r">
            {note ? <span className="err" title={note}>{note}</span>
              : busy === "format" ? <span>{t("Formatting…")}</span>
              : busy === "claude" ? <span>{merging ? t("Claude is resolving the conflicts…") : t("Claude is formatting the file…")}</span>
              : busy === "save" ? <span>{t("Saving…")}</span>
              : askRun ? <span className="ask-st"><Icon name="lock" size={12} />{t("Read-only while Claude works")}</span>
              : proposal && !proposal.applied && items.total > 0 ? <span className="dirty ask-st"><i />{items.total === 1 ? t("Claude's proposal: 1 change") : t("Claude's proposal: {n} changes", { n: items.total })}</span>
              : merging ? <span className="dirty"><i />{conflicts.total === 1 ? t("Merge: 1 conflict") : t("Merge: {n} conflicts", { n: conflicts.total })}</span>
              : dirty ? <span className="dirty"><i />{t("Unsaved · Ctrl+S")}</span>
              : reloaded && <span className="ok"><Icon name="refresh" size={12} />{t("Reloaded: the file changed on the disk")}</span>}
          </span>
        </div>
      )}

      {askNow && text != null && ext && (
        <FormatDialog path={p.path} ext={ext} text={text} claude={p.claude} current={askNow === "menu" ? savedChoice ?? null : null}
          onSave={(choice) => { p.onSaveFormat(ext, choice); setAsking(null); setDismissed(true); }}
          onOnce={() => { setAsking(null); setDismissed(true); }}
          onSystem={() => { setAsking(null); setDismissed(true); openSystem(); }} />
      )}
    </div>
  );
}

function fontTheme(size: number) {
  return EditorView.theme({ "&": { fontSize: `${size}px` } });
}

function GoTo({ lines, onGo }: { lines: number; onGo: (v: string) => void }) {
  const [v, setV] = useState("");
  return (
    <div className="fv-goto">
      <label className="fv-in">
        <Icon name="hash" size={14} />
        <input autoFocus value={v} inputMode="numeric" placeholder={t("Line")} onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onGo(v); } }} />
      </label>
      <p>{t("Line 1 to {n} · also line:column · Enter to go", { n: lines.toLocaleString() })}</p>
    </div>
  );
}

/** A file's version in a stash, as the tab's content (`setSubject` gets the stash's message). */
async function stashContent(path: string, ref: StashRef, setSubject: (s: string | null) => void): Promise<FileContent> {
  const b = await filesApi.gitBase(path, ref.untracked ? `${ref.sha}^3` : ref.sha);
  setSubject(b.subject?.replace(/^(On|WIP on) [^:]*:\s*/, "") || null);
  return b.text == null
    ? { kind: "missing", text: null, dataUrl: null, encoding: null, size: 0, mtime: 0 }
    : { kind: "text", text: b.text, dataUrl: null, encoding: "UTF-8", size: b.text.length, mtime: 0 };
}

/** Over the differences: what is compared with what. In a sandbox, the old side is picked here. */
function DiffHead({ source, data, stashSubject }: { source: DiffSource; data: DiffData | null; stashSubject: string | null }) {
  const info = data && !("error" in data) ? data : null;
  const commit = info?.commit
    ? <>{t("Last commit")} <code className="fv-sha" title={info.subject ?? undefined}>{info.commit}</code></>
    : t("Last commit");
  let left: React.ReactNode, right: React.ReactNode;
  if (source.kind === "stash") {
    left = t("The folder now");
    right = stashSubject ? t("The stash «{s}»", { s: stashSubject }) : t("The stash");
  } else if (source.kind === "sandbox") {
    left = source.git ? (
      <select className="fv-dsel" value={source.base} aria-label={t("Compare with")} title={t("Compare with")}
        onChange={(e) => source.onBase(e.target.value as "main" | "head")}>
        <option value="main">{t("Main folder")}</option>
        <option value="head">{t("Last commit (HEAD)")}</option>
      </select>
    ) : t("Main folder");
    if (source.base === "head" && info?.commit) left = <>{left} <code className="fv-sha" title={info.subject ?? undefined}>{info.commit}</code></>;
    right = t("The file in the sandbox");
  } else {
    left = commit;
    right = t("The file on disk");
  }
  return (
    <div className="fv-dhead">
      <span className="fv-dside"><span className="fv-dsg d">−</span>{left}{info?.isNew && <i>{source.kind === "head" ? t("(new file)") : t("(not there)")}</i>}</span>
      <span className="fv-darr">→</span>
      <span className="fv-dside"><span className="fv-dsg a">+</span>{right}</span>
    </div>
  );
}

/** "size:mtime" of a read file ("" when it isn't there). */
function stampOf(c: FileContent): string {
  return c.kind === "missing" ? "" : `${c.size}:${c.mtime}`;
}

/** Over the text during a merge: the message, Ask Claude, Merge, ⋯; below, the conflicts. */
function MergeBar(p: {
  total: number; current: number; claudeBusy: boolean; busy: boolean; claude: boolean;
  onPrev: () => void; onNext: () => void; onChoose: (k: "mine" | "theirs" | "both") => void;
  onAsk: () => void; onMerge: () => void; onReload: () => void; onKeepMine: () => void;
}) {
  const none = p.total === 0;
  const on = p.current > 0;
  return (
    <div className={`fv-merge${none ? " ok" : ""}`}>
      <div className="fv-mg-top">
        <Icon name={none ? "check" : "alert"} size={15} />
        <span className="fv-mg-msg">
          {none ? <><b>{t("No conflicts.")}</b> {t("The disk's changes and yours are together.")}</>
            : <><b>{t("Changed on the disk")}</b> {t("while you had unsaved edits")}</>}
          {p.claudeBusy && <span className="fv-mg-busy"><span className="dot" />{t("Claude is working")}</span>}
        </span>
        <button className="btn fv-ask" disabled={none || !p.claude || p.busy} onClick={p.onAsk}
          title={!p.claude ? t("Claude is off (summaries are off)") : none ? t("No conflicts to resolve") : t("Ask Claude to resolve the conflicts")}>
          <Icon name="star4" size={14} />{p.busy ? t("Claude is working…") : t("Ask Claude")}
        </button>
        <button className="btn fv-go" disabled={!none} onClick={p.onMerge} title={none ? t("Merge: then Ctrl+S saves") : t("First resolve the conflicts")}>
          <Icon name="merge" size={14} />{t("Merge")}
        </button>
        <Menu items={[
          { label: t("Reload from the disk (discard my edits)"), icon: "refresh", danger: true, onClick: p.onReload },
          { label: t("Keep only my edits"), icon: "user", onClick: p.onKeepMine },
        ]} />
      </div>
      <div className="fv-mg-row">
        <span className="fv-mg-n">{none ? t("0 conflicts") : t("{n} of {total} conflicts", { n: p.current || "–", total: p.total })}</span>
        <button className="fv-nav" title={t("Previous conflict")} disabled={none} onClick={p.onPrev}><Icon name="chevronUp" size={14} /></button>
        <button className="fv-nav" title={t("Next conflict")} disabled={none} onClick={p.onNext}><Icon name="chevronDown" size={14} /></button>
        <span className="fv-sep" />
        <button className="fv-cfb" disabled={!on} title={t("Keep mine")} onClick={() => p.onChoose("mine")}><Icon name="user" size={14} />{t("Mine")}</button>
        <button className="fv-cfb" disabled={!on} title={t("Keep the one on the disk")} onClick={() => p.onChoose("theirs")}><Icon name="disk" size={14} />{t("Disk")}</button>
        <button className="fv-cfb" disabled={!on} title={t("Keep both")} onClick={() => p.onChoose("both")}><Icon name="layers" size={14} />{t("Both")}</button>
      </div>
    </div>
  );
}
