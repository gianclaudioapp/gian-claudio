// Files opened in the app's viewer: the Rust side (files.rs), tab ids, and
// the one place that decides "viewer or Windows' default app" for a path.
import { invoke } from "@tauri-apps/api/core";
import { extOf } from "./formats";

export interface FileContent {
  kind: "text" | "image" | "binary" | "large" | "missing" | "dir";
  text: string | null;
  dataUrl: string | null;
  encoding: string | null;
  size: number;
  mtime: number;
}
export interface LineMark { line: number; kind: "add" | "mod" | "del" }
export interface GitMarks { status: "" | "M" | "A"; added: number; removed: number; marks: LineMark[] }
export interface ListedFile { root: string; path: string }
/** A file as it is in a commit or a stash (`text` null: not there, a new file). */
export interface GitBase { text: string | null; commit: string | null; subject: string | null }

export const filesApi = {
  read: (path: string) => invoke<FileContent>("file_read", { path }),
  stat: (path: string) => invoke<[number, number, boolean] | null>("file_stat", { path }).catch(() => null),
  gitMarks: (path: string) => invoke<GitMarks | null>("file_git_marks", { path }).catch(() => null),
  /** The file as it is in `rev` (HEAD, a stash's sha); rejects outside a repo or for a binary file. */
  gitBase: (path: string, rev: string) => invoke<GitBase>("file_git_base", { path, rev }),
  list: (dirs: string[]) => invoke<ListedFile[]>("files_list", { dirs }).catch(() => [] as ListedFile[]),
  pasteTextFile: (text: string) => invoke<string>("paste_text_file", { text }),
  rulesAsk: (req: { path: string; ext: string; configDir: string | null; apiKeyAccount: string | null; model: string; instruction?: string; rules?: string; target?: string }) =>
    invoke<string>("format_rules_ask", { req }),
  openSystem: (path: string) => invoke("link_open", { target: path }),
};

/** A file inside a folder, as a Windows path ("src/a.ts" in "C:\x" → "C:\x\src\a.ts"). */
export const joinPath = (root: string, rel: string) => root.replace(/[\\/]+$/, "") + "\\" + rel.replace(/\//g, "\\");

/** A file's version in a stash, opened in its own tab (compared with the folder's). */
export interface StashRef { sha: string; untracked: boolean }

/** Tab of a file: "file:<contextId>:<full path>", plus "?stash=<sha>[&u]" for its version in a stash. */
export const fileTabId = (ctxId: string, path: string, stash?: StashRef) =>
  `file:${ctxId}:${path}${stash ? `?stash=${stash.sha}${stash.untracked ? "&u" : ""}` : ""}`;
export const pathOfFileTab = (id: string) => id.slice(id.indexOf(":", 5) + 1).replace(/\?stash=.*$/, "");
export function stashOfFileTab(id: string): StashRef | undefined {
  const m = /\?stash=([0-9a-f]+)(&u)?$/.exec(id);
  return m ? { sha: m[1], untracked: !!m[2] } : undefined;
}

/** Opened with Windows' app unless the user said otherwise: documents, archives, programs, media. */
const SYSTEM = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "xlsm", "ppt", "pptx", "odt", "ods", "odp", "rtf", "vsdx", "pbix", "msg", "eml",
  "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "iso", "cab",
  "exe", "dll", "msi", "msix", "appx", "lnk", "url", "sys", "pdb", "obj", "lib", "o", "a", "so", "dylib", "class", "jar", "war", "pyc", "wasm",
  "mp3", "wav", "flac", "ogg", "m4a", "aac", "mp4", "mkv", "mov", "avi", "webm", "wmv",
  "ttf", "otf", "woff", "woff2", "eot", "psd", "ai", "sketch", "fig", "xd", "blend", "fbx",
  "db", "sqlite", "mdb", "accdb", "bak",
]);

/** Where a file opens: the viewer, or Windows' default app (folders always go to Explorer). */
export function opensInApp(path: string, prefs: Record<string, "app" | "system"> | undefined): boolean {
  const ext = extOf(path);
  const pref = ext ? prefs?.[ext] : undefined;
  if (pref) return pref === "app";
  return !SYSTEM.has(ext);
}

/**
 * Who opens a file asked for from deep inside the UI (a terminal link, a paste,
 * a file in a panel): App registers the handler, so those parts need no props.
 */
export interface OpenOpts {
  line?: number;
  system?: boolean;
  /** Open on the differences (Ctrl+right click) instead of the file. */
  diff?: boolean;
  /** The file's version in this stash, compared with the folder's. */
  stash?: StashRef;
}
type Opener = (path: string, opts?: OpenOpts) => void;
let opener: Opener = (path) => { filesApi.openSystem(path).catch(() => {}); };
export function setFileOpener(f: Opener) { opener = f; }
export function openFile(path: string, opts?: OpenOpts) { opener(path, opts); }

/** Ctrl+right click on a file (a row, a link): its differences. For `onContextMenu`. */
export function diffOnCtrlRight(e: React.MouseEvent, path: string, opts?: OpenOpts): void {
  if (!e.ctrlKey) return;
  e.preventDefault();
  e.stopPropagation();
  openFile(path, { ...opts, diff: true });
}

// ---- editing ---------------------------------------------------------------------

/** How Claude is asked (the context's account). */
export interface ClaudeCall { configDir: string | null; apiKeyAccount: string | null; model: string }
export interface MergeConflictAsk { before: string; after: string; base: string; mine: string; theirs: string }

export const editApi = {
  setUnsaved: (on: boolean) => invoke("set_unsaved", { on }).catch(() => {}),
  /** Write the text; `changed`: the disk had a newer version than `expect`, nothing written. */
  write: (path: string, text: string, encoding: string, expect: string) =>
    invoke<{ stamp: string; changed: boolean }>("file_write", { path, text, encoding, expect }),
  keep: (tab: string, data: string) => invoke("buffer_keep", { tab, data }).catch(() => {}),
  kept: (tab: string) => invoke<string | null>("buffer_load", { tab }).catch(() => null),
  drop: (tab: string) => invoke("buffer_drop", { tab }).catch(() => {}),
  formatter: (path: string) => invoke<string | null>("file_formatter", { path }).catch(() => null),
  format: (path: string, text: string, claude: ClaudeCall | null) => invoke<string>("file_format", { path, text, claude }),
  mergeAsk: (path: string, conflicts: MergeConflictAsk[], claude: ClaudeCall) => invoke<string[]>("merge_ask", { req: { path, conflicts, claude } }),
};

/** An open editor, for its tab and for quitting: unsaved edits, and saving them. */
export interface OpenEditor { name: string; dirty: () => boolean; save: () => Promise<boolean>; discard: () => void }
/** Open editors by tab id (FileView adds itself). */
export const editors = new Map<string, OpenEditor>();

export interface FileAskReq {
  id: string; path: string; text: string; prompt: string; scope: "selection" | "folder" | "context";
  selFrom: number | null; selTo: number | null; dirs: string[]; claude: ClaudeCall;
}
export const askApi = {
  /** Claude's whole answer; meanwhile `file-ask-progress` events with what it has written. */
  ask: (req: FileAskReq) => invoke<string>("file_ask", { req }),
  stop: (id: string) => invoke("file_ask_stop", { id }).catch(() => {}),
};
/** Writes the task for a new chat to a file; its path. */
export const askHandoff = (text: string) => invoke<string>("ask_handoff", { text });
