import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from "react";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { MergeView, getChunks, getOriginalDoc, goToNextChunk, goToPreviousChunk, unifiedMergeView } from "@codemirror/merge";
import { highlight } from "./formats";
import { t } from "./i18n";

export type DiffLayout = "unified" | "split";

/** Where the reader is among the changes, for the toolbar and the status bar. */
export interface DiffStats { total: number; current: number; added: number; removed: number }
export interface DiffNav { next(): void; prev(): void; focus(): void; /** Line of the new side the cursor is on. */ line(): number }

interface Props {
  /** The old side (the commit, the main folder, the folder for a stash) and the new one. */
  original: string;
  modified: string;
  layout: DiffLayout;
  /** The format's coloring. */
  lang: Extension;
  fontSize: number;
  wrap: boolean;
  /** Line of the new side to show first (where the reader was in the file). */
  startLine: number;
  onStats: (s: DiffStats) => void;
  nav: Ref<DiffNav>;
}

/** Unchanged stretches longer than this are folded, keeping a few lines around the changes. */
const COLLAPSE = { margin: 3, minSize: 6 };

/** Lines touched by the range [from, to) of a document (a chunk's side). */
function lineCount(doc: Text, from: number, to: number): number {
  if (to <= from) return 0;
  return doc.lineAt(Math.max(from, to - 1)).number - doc.lineAt(from).number + 1;
}

/** The differences of two texts: one column (removed lines above the added ones) or two side by side. */
export function DiffView(p: Props) {
  const host = useRef<HTMLDivElement>(null);
  // The editor with the new side: it has the cursor, the chunks and the navigation.
  const main = useRef<EditorView | null>(null);
  const oldDoc = useRef<() => Text>(() => EditorState.create().doc);
  const statsRef = useRef(p.onStats);
  statsRef.current = p.onStats;

  function stats(state: EditorState) {
    const info = getChunks(state);
    if (!info) return;
    const head = state.selection.main.head;
    const a = oldDoc.current();
    let current = 0, added = 0, removed = 0;
    info.chunks.forEach((c, i) => {
      added += lineCount(state.doc, c.fromB, c.toB);
      removed += lineCount(a, c.fromA, c.toA);
      if (head >= c.fromB && head <= Math.max(c.fromB, c.toB)) current = i + 1;
    });
    statsRef.current({ total: info.chunks.length, current, added, removed });
  }

  useLayoutEffect(() => {
    if (!host.current) return;
    const step = (forward: boolean) => (v: EditorView) => (forward ? goToNextChunk : goToPreviousChunk)({ state: v.state, dispatch: v.dispatch });
    const base: Extension[] = [
      EditorState.readOnly.of(true),
      EditorState.phrases.of({ "$ unchanged lines": t("$ unchanged lines") }),
      lineNumbers(),
      highlightActiveLine(),
      drawSelection(),
      highlight,
      p.lang,
      EditorView.theme({ "&": { fontSize: `${p.fontSize}px` } }),
      p.wrap ? EditorView.lineWrapping : [],
      keymap.of([{ key: "F7", run: step(true), shift: step(false) }]),
    ];
    const listen = EditorView.updateListener.of((u) => { if (u.selectionSet || u.docChanged) stats(u.state); });
    let destroy: () => void;
    if (p.layout === "unified") {
      const v = new EditorView({
        parent: host.current,
        state: EditorState.create({
          doc: p.modified,
          extensions: [...base, listen, unifiedMergeView({
            original: p.original, mergeControls: false, highlightChanges: true, gutter: true,
            syntaxHighlightDeletions: true, collapseUnchanged: COLLAPSE,
          })],
        }),
      });
      main.current = v;
      oldDoc.current = () => getOriginalDoc(v.state);
      destroy = () => v.destroy();
    } else {
      const mv = new MergeView({
        a: { doc: p.original, extensions: base },
        b: { doc: p.modified, extensions: [...base, listen] },
        parent: host.current,
        highlightChanges: true, gutter: true, collapseUnchanged: COLLAPSE,
      });
      main.current = mv.b;
      oldDoc.current = () => mv.a.state.doc;
      destroy = () => mv.destroy();
    }
    // Start where the reader was in the file.
    const v = main.current;
    const line = v.state.doc.line(Math.min(Math.max(1, p.startLine), v.state.doc.lines));
    v.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
    stats(v.state);
    return () => { destroy(); main.current = null; };
  }, [p.original, p.modified, p.layout, p.lang, p.fontSize, p.wrap]);

  useImperativeHandle(p.nav, () => ({
    next: () => { const v = main.current; if (v) { goToNextChunk({ state: v.state, dispatch: v.dispatch }); v.focus(); } },
    prev: () => { const v = main.current; if (v) { goToPreviousChunk({ state: v.state, dispatch: v.dispatch }); v.focus(); } },
    focus: () => main.current?.focus(),
    line: () => { const v = main.current; return v ? v.state.doc.lineAt(v.state.selection.main.head).number : 1; },
  }), []);

  useEffect(() => { requestAnimationFrame(() => main.current?.focus()); }, [p.layout]);

  return <div ref={host} className={`dv dv-${p.layout}`} />;
}
