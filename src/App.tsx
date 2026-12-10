import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { poll } from "./poll";
import { Tooltips } from "./Tooltips";
import { useChatStatus } from "./useChatStatus";
import { useShells } from "./useShells";
import { useStashes } from "./useStashes";
import { useSandboxPanel } from "./useSandboxPanel";
import { ChatHeader } from "./ChatHeader";
import { SearchPage } from "./SearchPage";
import { Rich } from "./ReadOnlyChat";
import { UsagePage } from "./Usage";
import { GitState, api } from "./api";
import { AccountsPage } from "./AccountsPage";
import { ContextForm, ContextInput } from "./ContextForm";
import { HistoryPage } from "./HistoryPage";
import { Icon, IconName } from "./icons";
import { Logo } from "./Logo";
import { AppMenu, AppMenuGroup } from "./AppMenu";
import { About } from "./About";
import { ShellPanel } from "./ShellPanel";
import { SandboxDialog, SandboxInput } from "./SandboxDialog";
import { SandboxPage } from "./SandboxPage";
import { ChangesPanel } from "./ChangesPanel";
import { BranchDialog } from "./BranchDialog";
import { Cooking, CookingItem } from "./Cooking";
import { StashPanel } from "./StashPanel";
import { terminalActions } from "./Terminal";
import { Account, AppState, Chat, CommitLength, Context, GitPrefs, HistoryEntry, repoKey, newId, timeAgo, accVars, uniqueDirName, workingDir, terminalFontSize, isNewerVersion, versionNumber, TERMINAL_SCALE_MAX, TERMINAL_SCALE_MIN, slug } from "./model";
import { ReadOnlyChat } from "./ReadOnlyChat";
import { FileView, type DiffSource } from "./FileView";
import { QuickOpen } from "./QuickOpen";
import { askHandoff, editApi, editors, fileTabId, filesApi, joinPath, opensInApp, pathOfFileTab, setFileOpener, stashOfFileTab, type OpenOpts } from "./files";
import { UnsavedDialog } from "./UnsavedDialog";
import { listen } from "@tauri-apps/api/event";
import { baseName, extOf } from "./formats";
import { SettingsPage } from "./SettingsPage";
import { defaultKey, keyLabel, keyOf, loadKeyboardLayout, matches, setGlobalKey, setShortcutOverrides } from "./shortcuts";
import { LaunchSpec, Terminal } from "./Terminal";
import { Confirm, ContextMenu, Dialog } from "./ui";
import { AppUpdateState, appVersion, checkAppUpdate, installAppUpdate, isBeta } from "./updates";
import { lang, resolveLang, setLang, t, tn } from "./i18n";

/*
 * Tab ids: "<contextId>" (its current chat), "new", "edit:<ctx>", "history:<ctx>",
 * "read:<ctx>:<sessionId>", "file:<ctx>:<path>", "accounts", "settings", "aux:<id>" (login/install terminals).
 */
const NEW = "new";
const ACCOUNTS = "accounts";
const SETTINGS = "settings";
const SEARCH = "search";
/** Fallback when hooks report nothing: output within this window means Claude is working. */
const ACTIVE_MS = 1500;
const INSTALL_CMD = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"];

const ctxOfTab = (t: string | null) =>
  !t ? null : t.startsWith("edit:") || t.startsWith("history:") || t.startsWith("sandboxes:") || t.startsWith("read:") || t.startsWith("file:") ? t.split(":")[1] : null;

interface AuxTab {
  label: string;
  icon: IconName;
  onExit?: () => void;
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  /** The first load failed: shown instead of the logo, with a retry. */
  const [bootError, setBootError] = useState<string | null>(null);
  const [paths, setPaths] = useState({ dataDir: "", homeDir: "" });
  const [claudeVersion, setClaudeVersion] = useState<string | null | undefined>(undefined);
  /** Latest published Claude Code: undefined = not checked yet, null = unknown (offline). */
  const [claudeLatest, setClaudeLatest] = useState<string | null | undefined>(undefined);
  const [updateAsk, setUpdateAsk] = useState<{ installed: string; latest: string } | null>(null);
  /** Gian Claudio's own version and update (separate from Claude Code's). */
  const [appVer, setAppVer] = useState<string | null>(null);
  const [appUpdate, setAppUpdate] = useState<AppUpdateState>({ status: "idle" });
  const [appUpdateAsk, setAppUpdateAsk] = useState(false);
  const [about, setAbout] = useState(false);
  const [runs, setRuns] = useState<Record<string, LaunchSpec>>({});
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const [aux, setAux] = useState<Record<string, AuxTab>>({});
  const [readEntries, setReadEntries] = useState<Record<string, HistoryEntry>>({});
  /** File tabs: the line to show first, and the git letter of the file. */
  const [fileLines, setFileLines] = useState<Record<string, { n: number; at: number }>>({});
  // File tabs asked to show their differences (Ctrl+right click), and what a sandbox's files are compared with.
  const [fileDiffAsk, setFileDiffAsk] = useState<Record<string, { at: number }>>({});
  const [sbxDiffBase, setSbxDiffBase] = useState<Record<string, "main" | "head">>({});
  const [fileGit, setFileGit] = useState<Record<string, string>>({});
  /** File tabs with unsaved edits, and the question about them (closing a tab, or quitting). */
  const [fileDirty, setFileDirty] = useState<Record<string, boolean>>({});
  const [unsavedAsk, setUnsavedAsk] = useState<{ tabs: string[]; quitting: boolean } | null>(null);
  /** Files opened lately, per context (newest first), for Ctrl+P. */
  const [recentFiles, setRecentFiles] = useState<Record<string, string[]>>({});
  const [quickOpen, setQuickOpen] = useState(false);
  const [historyCounts, setHistoryCounts] = useState<Record<string, number>>({});
  const [historyVersion, setHistoryVersion] = useState(0);
  const [accountsVersion, setAccountsVersion] = useState(0);
  const [archiving, setArchiving] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState<Context | null>(null);
  /** Each sandbox's changed files, its summary, and whether its "what was done" panel is open. */
  /** Sandbox whose "create a branch" dialog is open. */
  const [branching, setBranching] = useState<Context | null>(null);
  /** Context whose chat is being detached into a sandbox (the dialog is open). */
  const [detaching, setDetaching] = useState<Context | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; ctx: Context } | null>(null);
  const [query, setQuery] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [cookingOpen, setCookingOpen] = useState(false);
  const [dropping, setDropping] = useState(false);
  /** Bumped once the keyboard's key names are read: the hints are drawn again. */
  const [, setKbReady] = useState(0);
  const workRef = useRef<HTMLDivElement>(null);
  const toggleShellRef = useRef<() => void>(() => {});
  /** The context Ctrl+P lists files of (the current tab's), if any. */
  const quickOpenCtxRef = useRef<() => Context | undefined>(() => undefined);
  /** For "x min ago" labels: a slow clock, so the whole app isn't redrawn twice a second. */
  const [now, setNow] = useState(Date.now());
  /** Chats that printed something in the last ACTIVE_MS: "working" until their hooks report. */
  const [outputting, setOutputting] = useState<Record<string, true>>({});
  const activeTimers = useRef<Record<string, number>>({});
  const spawnedAt = useRef<Record<string, number>>({});
  const pendingPrefill = useRef<Record<string, string>>({});
  const stateRef = useRef<AppState | null>(null);
  stateRef.current = state;

  // ---- load, persist, clock -------------------------------------------------
  useEffect(() => {
    (async () => {
      let s: AppState;
      try {
        const [loaded, p] = await Promise.all([api.loadState(), api.paths()]);
        s = loaded;
        setPaths(p);
        setState(s);
      } catch (e) {
        setBootError(String(e));
        return;
      }
      checkClaude(true);
      appVersion().then(setAppVer);
      api.shellsList().then(setShellList);
      // The keyboard's own key names, for the shortcut hints ("\\" above Tab on an Italian keyboard).
      loadKeyboardLayout().then(() => setKbReady((n) => n + 1));
      // Development builds are not installed: no update prompt there.
      if (!import.meta.env.DEV) checkApp(true);
      const counts = await Promise.all(s.contexts.map(async (c) => [c.id, (await api.historyList(c.dirName).catch(() => [])).length] as const));
      setHistoryCounts(Object.fromEntries(counts));
    })();
    return poll(() => setNow(Date.now()), 15000);
  }, []);

  useEffect(() => {
    if (!state) return;
    const save = setTimeout(() => api.saveState(state).catch(() => {}), 300);
    return () => clearTimeout(save);
  }, [state]);

  // Theme and accent live on <html> so every token in styles.css follows them.
  useEffect(() => {
    if (!state) return;
    const root = document.documentElement;
    root.dataset.theme = state.settings.theme;
    root.style.setProperty("--accent", state.settings.accent);
  }, [state?.settings.theme, state?.settings.accent]);

  // Shortcuts changed in the settings (read by `matches`); the global one is registered again.
  setShortcutOverrides(state?.settings.keys);
  const globalKey = state ? (state.settings.keys?.showApp ?? defaultKey("showApp")) : null;
  useEffect(() => { if (globalKey) setGlobalKey(globalKey).catch(() => {}); }, [globalKey]);

  // Ctrl + the key above Tab shows or hides the terminal panel (captured first,
  // so the terminal doesn't get it). Ctrl+J would be VS Code's, but Claude Code
  // uses it for a new line.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!matches(e, "shellPanel")) return;
      e.preventDefault();
      e.stopPropagation();
      toggleShellRef.current();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  // Ctrl+Shift+Space opens "Cooking" from anywhere (captured before the terminal).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!matches(e, "cooking")) return;
      e.preventDefault();
      e.stopPropagation();
      setCookingOpen((o) => !o);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  // Ctrl+P opens a file of the current context (captured before the terminal).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!matches(e, "quickOpen")) return;
      if (!quickOpenCtxRef.current()) return;
      e.preventDefault();
      e.stopPropagation();
      setQuickOpen((o) => !o);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  // F11 toggles full screen (captured first, so the terminal doesn't get it).
  useEffect(() => {
    const key = async (e: KeyboardEvent) => {
      if (!matches(e, "fullscreen")) return;
      e.preventDefault();
      e.stopPropagation();
      const w = getCurrentWindow();
      await w.setFullscreen(!(await w.isFullscreen()));
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  const historyRoot = useCallback((dirName: string) => `${paths.dataDir}\\contexts\\${dirName}\\history`, [paths.dataDir]);

  /** Installed and latest Claude Code; at startup, offer the update when there is one. */
  async function checkClaude(ask: boolean) {
    setClaudeVersion(undefined);
    setClaudeLatest(undefined);
    const [installed, latest] = await Promise.all([api.claudeCheck(), api.claudeLatest()]);
    setClaudeVersion(installed);
    setClaudeLatest(latest);
    if (ask && installed && latest && isNewerVersion(installed, latest)) setUpdateAsk({ installed, latest });
  }

  /** Look for a new Gian Claudio release; at startup, offer it when there is one. */
  async function checkApp(ask: boolean) {
    setAppUpdate({ status: "checking" });
    const r = await checkAppUpdate(stateRef.current?.settings.updateChannel ?? "stable");
    setAppUpdate(r);
    if (ask && r.status === "available") setAppUpdateAsk(true);
  }

  /** Download, install and restart. Chats resume when the app starts again. */
  async function installApp() {
    if (appUpdate.status !== "available") return;
    const update = appUpdate.update;
    setAppUpdate({ status: "installing", update, percent: null });
    try {
      await installAppUpdate((percent) => setAppUpdate({ status: "installing", update, percent }));
    } catch {
      setAppUpdate({ status: "failed" });
    }
  }

  // A new update channel: look again on it (not at startup, which has its own check).
  const channel = state?.settings.updateChannel ?? "stable";
  const channelSeen = useRef<string | null>(null);
  useEffect(() => {
    if (!state) return;
    if (channelSeen.current !== null && channelSeen.current !== channel) checkApp(false);
    channelSeen.current = channel;
  }, [channel, !!state]);

  // ---- helpers ----------------------------------------------------------------
  const update = (fn: (s: AppState) => AppState) => setState((s) => (s ? fn(s) : s));
  const accountOf = (id: string): Account => {
    const s = stateRef.current!;
    return s.accounts.find((a) => a.id === id) ?? s.accounts[0];
  };
  const ctxById = (id: string | null) => (id ? stateRef.current?.contexts.find((c) => c.id === id) : undefined);
  // What the running chats report: hooks (working / waiting / idle), status line, titles.
  const { hook, hookInfo, lines, limits, forget: forgetHook } = useChatStatus({ runs, runsRef, stateRef, accountOf, ctxById, onTitle });
  // Hooks give the exact state; output activity is the fallback until they report.
  const isWorking = (id: string) =>
    !!runs[id] && (hook[id] ? hook[id] === "working" : !!outputting[id]);

  /** Output from a chat: active now, quiet again ACTIVE_MS after the last output. */
  function markActive(id: string) {
    window.clearTimeout(activeTimers.current[id]);
    activeTimers.current[id] = window.setTimeout(() => markQuiet(id), ACTIVE_MS);
    setOutputting((a) => (a[id] ? a : { ...a, [id]: true }));
  }
  function markQuiet(id: string) {
    window.clearTimeout(activeTimers.current[id]);
    delete activeTimers.current[id];
    setOutputting((a) => {
      if (!a[id]) return a;
      const next = { ...a };
      delete next[id];
      return next;
    });
  }
  const isWaiting = (id: string) => !!runs[id] && hook[id] === "waiting";

  function patchContext(id: string, patch: Partial<Context>) {
    update((s) => ({ ...s, contexts: s.contexts.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  }

  function openTab(id: string) {
    update((s) => ({ ...s, openTabs: s.openTabs.includes(id) ? s.openTabs : [...s.openTabs, id], activeTab: id }));
  }

  /** Close a tab; a file with unsaved edits asks first. */
  function closeTab(id: string) {
    if (id.startsWith("file:") && editors.get(id)?.dirty()) {
      openTab(id);
      setUnsavedAsk({ tabs: [id], quitting: false });
      return;
    }
    closeTabNow(id);
  }

  function closeTabNow(id: string) {
    setFileDirty((f) => {
      if (!(id in f)) return f;
      const next = { ...f };
      delete next[id];
      return next;
    });
    setRuns((r) => {
      if (!(id in r)) return r;
      const next = { ...r };
      delete next[id];
      return next;
    });
    if (aux[id]) {
      aux[id].onExit?.();
      setAux((a) => {
        const next = { ...a };
        delete next[id];
        return next;
      });
    }
    update((s) => {
      const tabs = s.openTabs.filter((t) => t !== id);
      const i = s.openTabs.indexOf(id);
      const active = s.activeTab === id ? tabs[Math.min(i, tabs.length - 1)] ?? null : s.activeTab;
      return { ...s, openTabs: tabs, activeTab: active };
    });
  }

  // ---- chats ------------------------------------------------------------------
  /** Start `claude` for the context's chat: resume it when Claude Code has a transcript. */
  async function launch(ctx: Context, chat: Chat, fresh: boolean, firstPrompt?: string) {
    const acc = accountOf(ctx.accountId);
    const cwd = workingDir(ctx);
    let resume = !fresh && (await api.sessionExists(acc.configDir, cwd, chat.sessionId));
    // A sandbox's first start: its own copy of the chat it was detached from, written
    // as if it had always been in the sandbox folder (so Claude sees no move).
    let fork = false;
    if (!resume && ctx.sandbox) {
      const parent = ctxById(ctx.sandbox.parentId);
      resume = !!parent && (await api.sandboxFork(acc.configDir, workingDir(parent), ctx.sandbox.forkFrom, cwd, chat.sessionId));
      fork = !resume;
    }
    const args = resume ? ["--resume", chat.sessionId] : ["--session-id", chat.sessionId];
    if (fork) args.unshift("--resume", ctx.sandbox!.forkFrom, "--fork-session");
    ctx.folders.forEach((f, i) => {
      if (i !== ctx.workingIndex) args.push("--add-dir", f.path);
    });
    // Latest chat + important chats, summarized, plus where the history lives.
    // A file, not an argument: cmd.exe would cut long or multi-line text.
    let promptFile = await api.contextPromptFile(ctx.dirName);
    if (ctx.sandbox) {
      const parent = ctxById(ctx.sandbox.parentId);
      promptFile = await api.sandboxPromptFile(ctx.sandbox.meta, promptFile, parent ? workingDir(parent) : ctx.sandbox.root, cwd);
    }
    if (promptFile) args.push("--append-system-prompt-file", promptFile);
    // Hooks that report working / waiting / idle back to the app.
    const ptyId = newId();
    const statusFile = await api.statusSettingsFile(ptyId, acc.id);
    if (statusFile) args.push("--settings", statusFile);
    // A task to start with (a single line: cmd.exe cuts multi-line arguments).
    if (firstPrompt) args.push(firstPrompt.replace(/\s+/g, " "));
    const env: Record<string, string> = acc.configDir ? { CLAUDE_CONFIG_DIR: acc.configDir } : {};
    spawnedAt.current[ctx.id] = Date.now();
    markQuiet(ctx.id);
    forgetHook(ctx.id);
    setRuns((r) => ({ ...r, [ctx.id]: { ptyId, cwd, args, env, apiKeyAccount: acc.kind === "apikey" ? acc.id : null, chat: { configDir: acc.configDir, cwd, sessionId: chat.sessionId } } }));
  }

  /** Sessions whose title came from the transcript: it wins over the terminal title. */
  const transcriptTitled = useRef(new Set<string>());

  /**
   * Use Claude Code's title for the chat until the user renames it. It comes from
   * the transcript (reliable) or, before that, from the terminal title.
   */
  function onTitle(tabId: string, raw: string, fromTranscript = false) {
    const ctx = ctxById(tabId);
    if (!ctx?.chat || ctx.chat.nameLocked) return;
    if (fromTranscript) transcriptTitled.current.add(ctx.chat.sessionId);
    else if (transcriptTitled.current.has(ctx.chat.sessionId)) return;
    const title = raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
    if (!title || /^claude( code)?$/i.test(title) || /^[a-z]:[\\/]/i.test(title) || title === ctx.chat.name) return;
    patchContext(tabId, { chat: { ...ctx.chat, name: title.slice(0, 80) } });
  }

  function openContext(ctx: Context) {
    openTab(ctx.id);
    // A new chat being prepared starts by itself once the old one is archived.
    if (runs[ctx.id] || startingChat.current.has(ctx.id)) return;
    if (ctx.chat) launch(ctx, ctx.chat, false);
    else startNewChat(ctx);
  }

  /** Contexts whose new chat is being prepared (the old one archived): a second click waits for it. */
  const startingChat = useRef(new Set<string>());

  /**
   * Replace the context's chat with a new one. The old chat is stopped and
   * archived (with its summary) first, so the new chat starts knowing about it.
   */
  async function startNewChat(ctx: Context, firstPrompt?: string) {
    if (startingChat.current.has(ctx.id)) return;
    startingChat.current.add(ctx.id);
    try {
      await newChatSteps(ctx, firstPrompt);
    } finally {
      startingChat.current.delete(ctx.id);
    }
  }

  async function newChatSteps(ctx: Context, firstPrompt?: string) {
    const old = ctx.chat;
    const chat: Chat = { sessionId: newId(), name: t("New chat"), startedAt: Date.now() };
    const next = { ...ctx, chat, lastUsed: Date.now() };
    patchContext(ctx.id, { chat, lastUsed: next.lastUsed });
    if (old) {
      const acc = accountOf(ctx.accountId);
      setRuns((r) => {
        const rest = { ...r };
        delete rest[ctx.id];
        return rest;
      });
      setArchiving((a) => ({ ...a, [ctx.id]: true }));
      await api
        .historySave({
          contextDir: ctx.dirName,
          sessionId: old.sessionId,
          name: old.name,
          cwd: workingDir(ctx),
          configDir: acc.configDir,
          apiKeyAccount: acc.kind === "apikey" ? acc.id : null,
          summaryModel: stateRef.current?.settings.summaryModel ?? "sonnet",
          language: lang(),
        })
        .catch(() => null);
      setArchiving((a) => ({ ...a, [ctx.id]: false }));
      setHistoryVersion((v) => v + 1);
      const n = (await api.historyList(ctx.dirName).catch(() => [])).length;
      setHistoryCounts((c) => ({ ...c, [ctx.id]: n }));
      // The context may have been deleted, or its tab closed, meanwhile: the new
      // chat then starts when the context is opened again.
      const now = stateRef.current;
      if (!now?.contexts.some((c) => c.id === ctx.id) || !now.openTabs.includes(ctx.id)) return;
    }
    await launch(next, chat, true, firstPrompt);
  }

  /**
   * "Ask Claude" in the editor found that other files must change too: a new chat
   * in the context does the whole job. The task goes in a file the chat reads.
   */
  async function handoff(ctx: Context, task: string) {
    const path = await askHandoff(task);
    openTab(ctx.id);
    await startNewChat(ctx, t("Read the task in the file {path} and do it.", { path }));
  }

  /** Mark a past chat as important; the first time, Claude writes a detailed summary. */
  async function setImportant(ctx: Context, e: HistoryEntry, important: boolean): Promise<HistoryEntry> {
    const acc = accountOf(ctx.accountId);
    const updated = await api.historySetImportant({
      path: e.path,
      important,
      apiKeyAccount: acc.kind === "apikey" ? acc.id : null,
      model: stateRef.current?.settings.summaryModel ?? "sonnet",
      language: lang(),
    });
    setReadEntries((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.path === e.path ? updated : v])));
    setHistoryVersion((v) => v + 1);
    return updated;
  }

  function onActivity(tabId: string) {
    markActive(tabId);
    const text = pendingPrefill.current[tabId];
    if (text && Date.now() - (spawnedAt.current[tabId] ?? 0) > 2500 && runs[tabId]) {
      delete pendingPrefill.current[tabId];
      invoke("pty_write", { id: runs[tabId].ptyId, data: text }).catch(() => {});
    }
    const ctx = ctxById(tabId);
    if (ctx && Date.now() - (ctx.lastUsed ?? 0) > 60000) patchContext(tabId, { lastUsed: Date.now() });
  }

  /** "Continue in the current chat": pre-fill the prompt in the context's chat. */
  function resumeInCurrent(ctx: Context, prompt: string) {
    const run = runs[ctx.id];
    if (run && Date.now() - (spawnedAt.current[ctx.id] ?? 0) > 2500) {
      invoke("pty_write", { id: run.ptyId, data: prompt }).catch(() => {});
      openTab(ctx.id);
    } else {
      pendingPrefill.current[ctx.id] = prompt;
      openContext(ctx);
    }
  }

  // Files dropped on the window go to the active chat as quoted paths.
  const activeRef = useRef<string | null>(null);
  useEffect(() => {
    let off: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const tab = activeRef.current;
        const run = tab ? runsRef.current[tab] : undefined;
        if (e.payload.type === "over" || e.payload.type === "enter") setDropping(!!run);
        else if (e.payload.type === "leave") setDropping(false);
        else if (e.payload.type === "drop") {
          setDropping(false);
          if (run && e.payload.paths.length) {
            const text = e.payload.paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ") + " ";
            invoke("pty_write", { id: run.ptyId, data: text }).catch(() => {});
          }
        }
      })
      .then((u) => (off = u))
      .catch(() => {});
    return () => off?.();
  }, []);
  // The tray menu is built in Rust: send it the labels in the interface language.
  const uiLang = state ? resolveLang(state.settings.language) : null;
  useEffect(() => {
    if (!uiLang) return;
    setLang(uiLang);
    invoke("tray_set_labels", { open: t("Open Gian Claudio"), quit: t("Quit") }).catch(() => {});
  }, [uiLang]);

  // Close button behavior lives in Rust; keep it in sync with the setting.
  useEffect(() => {
    if (state) api.setCloseToTray(state.settings.closeToTray);
  }, [state?.settings.closeToTray]);

  // ---- contexts -----------------------------------------------------------------
  function createContext(input: ContextInput) {
    const s = stateRef.current!;
    const ctx: Context = {
      id: newId(),
      name: input.name,
      dirName: uniqueDirName(input.name, s.contexts.map((c) => c.dirName)),
      accountId: input.accountId,
      folders: input.folders.map((path) => ({ path })),
      workingIndex: input.workingIndex,
      chat: null,
      lastUsed: Date.now(),
      shell: input.shell,
    };
    update((st) => ({
      ...st,
      contexts: [ctx, ...st.contexts],
      openTabs: [...st.openTabs.filter((t) => t !== NEW), ctx.id],
      activeTab: ctx.id,
    }));
    startNewChat(ctx);
  }

  function saveContextEdit(ctx: Context, input: ContextInput) {
    patchContext(ctx.id, { name: input.name, folders: input.folders.map((path) => ({ path })), workingIndex: input.workingIndex, shell: input.shell });
    closeTab(`edit:${ctx.id}`);
    openTab(ctx.id);
    if (!runs[ctx.id] && ctx.chat) launch({ ...ctx, folders: input.folders.map((path) => ({ path })), workingIndex: input.workingIndex }, ctx.chat, false);
  }

  /** Remove a context and everything stored for it (its history). */
  function deleteContext(ctx: Context) {
    if (ctx.sandbox) {
      // After its terminals have closed: Windows won't delete a folder a process still uses.
      const sb = ctx.sandbox;
      const work = workingDir(ctx);
      const configDir = accountOf(ctx.accountId).configDir;
      setTimeout(() => api.sandboxRemove(sb.meta, sb.root, sb.repo, work, configDir).catch(() => {}), 800);
    } else {
      api.contextRemoveFiles(ctx.dirName).catch(() => {});
      stateRef.current?.contexts.filter((c) => c.sandbox?.parentId === ctx.id).forEach(deleteContext);
    }
    dropShells(ctx.id);
    const related = (t: string) => t === ctx.id || ctxOfTab(t) === ctx.id;
    setRuns((r) => {
      const next = { ...r };
      delete next[ctx.id];
      return next;
    });
    update((s) => {
      const tabs = s.openTabs.filter((t) => !related(t));
      return { ...s, contexts: s.contexts.filter((c) => c.id !== ctx.id), openTabs: tabs, activeTab: s.activeTab && related(s.activeTab) ? tabs[tabs.length - 1] ?? null : s.activeTab };
    });
  }

  // ---- sandboxes -----------------------------------------------------------------

  /** Detach the context's chat into a sandbox: its own folder, a copy of the chat, opened as a tab. */
  async function createSandbox(parent: Context, input: SandboxInput) {
    if (!parent.chat) return;
    const id = newId();
    const made = await api.sandboxCreate({ source: workingDir(parent), contextDir: parent.dirName, id, carry: input.carry, copy: input.copy });
    const now = Date.now();
    const sb: Context = {
      id,
      name: parent.name,
      dirName: parent.dirName,
      accountId: parent.accountId,
      // The sandbox is the working folder; the context's other folders stay as they are.
      folders: [{ path: made.work }, ...parent.folders.filter((_, i) => i !== parent.workingIndex)],
      workingIndex: 0,
      chat: { sessionId: newId(), name: input.name, startedAt: now, nameLocked: true },
      lastUsed: now,
      shell: parent.shell,
      sandbox: {
        parentId: parent.id, origin: parent.chat.name, createdAt: now, kind: made.kind,
        root: made.root, meta: made.meta, repo: made.repo, base: made.base, start: made.start ?? made.base, forkFrom: parent.chat.sessionId,
        gitPrefs: made.repo ? stateRef.current?.gitPrefs[repoKey(made.repo)] : undefined,
      },
    };
    update((s) => ({
      ...s,
      contexts: [...s.contexts.map((c) => (c.id === parent.id ? { ...c, sandboxCopy: input.copy } : c)), sb],
    }));
    setDetaching(null);
    openTab(id);
    launch(sb, sb.chat!, false);
  }

  /** Claude's proposal for a commit message of the working folder's changes (the git chip). */
  async function proposeGitMessage(ctx: Context, paths: string[], language: string | null, length: CommitLength): Promise<string | null> {
    const s = stateRef.current;
    if (!ctx.chat || !s || s.settings.summaryModel === "off") return null;
    const acc = accountOf(ctx.accountId);
    return api.gitCommitMessage({
      dir: workingDir(ctx), paths, sessionId: ctx.chat.sessionId, cwd: workingDir(ctx),
      configDir: acc.configDir, apiKeyAccount: acc.kind === "apikey" ? acc.id : null, model: s.settings.summaryModel,
      language, length,
    });
  }

  /** The length of the commit messages Claude proposes: the last one picked, everywhere. */
  const commitLength: CommitLength = state?.settings.commitLength ?? "M";
  const setCommitLength = (l: CommitLength) => update((s) => ({ ...s, settings: { ...s.settings, commitLength: l } }));

  // ---- a sandbox's "What was done here" panel ---------------------------------------
  const { sbxFiles, sbxSummary, summarizing, changesOpen, toggleChanges, closeChanges, summarizeSandbox, applySandbox, proposeCommitMessage, branchSandbox } =
    useSandboxPanel({ state, stateRef, accountOf, ctxById, patchContext });

  // ---- stashes of the working folder (git chip and detail panel) ---------------------
  const { stashOpen, stashSumm, stashVer, canSummarizeStash, summarizeStash, openStash, closeStash, stashesChanged } =
    useStashes(stateRef, accountOf);

  /** The app's git settings of a repo (the git chip), by `repoKey` of its root. */
  function saveGitPrefs(key: string, p: GitPrefs) {
    update((s) => ({ ...s, gitPrefs: { ...s.gitPrefs, [key]: p } }));
  }

  // ---- terminal panel (shells next to Claude) -------------------------------------
  const { shells, shellList, setShellList, shellFocus, addShell, patchShells, dropShells, focusClaude, toggleShell, closeShell, resizeShell } =
    useShells({ runs, activeRef, workRef, state, update });

  // ---- accounts & aux terminals -----------------------------------------------
  function openAux(id: string, tab: AuxTab, spec: Omit<LaunchSpec, "ptyId">) {
    setAux((a) => ({ ...a, [id]: tab }));
    setRuns((r) => ({ ...r, [id]: { ...spec, ptyId: newId() } }));
    openTab(id);
  }

  function login(a: Account) {
    openAux(`aux:login:${a.id}`, { label: t("Sign in · {account}", { account: a.name }), icon: "login", onExit: () => setAccountsVersion((v) => v + 1) }, {
      cwd: paths.homeDir,
      args: [],
      env: a.configDir ? { CLAUDE_CONFIG_DIR: a.configDir } : {},
    });
  }

  /** `claude update` in its own tab; versions are checked again when it closes. */
  function updateClaude() {
    openAux("aux:update", { label: t("Updating Claude Code"), icon: "download", onExit: () => checkClaude(false) }, {
      cwd: paths.homeDir,
      args: ["update"],
      env: {},
    });
  }

  function installClaude() {
    openAux("aux:install", { label: t("Installing Claude Code"), icon: "download", onExit: () => checkClaude(false) }, {
      cwd: paths.homeDir,
      args: [],
      env: {},
      program: INSTALL_CMD,
    });
  }

  async function addAccount(a: Account, key: string | null) {
    const dir = await api.accountDir(a.id);
    const acc = { ...a, configDir: dir };
    if (acc.kind === "apikey" && key) await api.apiKeySet(acc.id, key);
    update((s) => ({ ...s, accounts: [...s.accounts, acc] }));
    if (acc.kind === "subscription") login(acc);
    else setAccountsVersion((v) => v + 1);
  }

  async function updateAccount(a: Account, key: string | null) {
    if (a.kind === "apikey" && key) await api.apiKeySet(a.id, key);
    update((s) => ({ ...s, accounts: s.accounts.map((x) => (x.id === a.id ? a : x)) }));
    setAccountsVersion((v) => v + 1);
  }

  /** Remove an account together with its contexts (their chats are stopped first). */
  async function removeAccount(a: Account) {
    stateRef.current?.contexts.filter((c) => c.accountId === a.id).forEach(deleteContext);
    // Let the terminals close before deleting the config folder they use.
    await new Promise((r) => setTimeout(r, 400));
    await api.accountRemove(a.id, a.configDir).catch(() => {});
    update((s) => ({ ...s, accounts: s.accounts.filter((x) => x.id !== a.id) }));
  }

  // ---- restore tabs left open last time -------------------------------------
  const restored = useRef(false);
  useEffect(() => {
    if (!state || restored.current) return;
    restored.current = true;
    state.openTabs.forEach((id) => {
      const ctx = state.contexts.find((c) => c.id === id);
      if (ctx?.chat) launch(ctx, ctx.chat, false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // ---- git state of the open chat's working folder (not for sandboxes) ------------
  // Read when the chat is opened, when Claude ends a turn, and when the app gets the focus back.
  const gitCtx = state?.contexts.find((c) => c.id === state.activeTab && !c.sandbox);
  const gitDir = gitCtx ? workingDir(gitCtx) : "";
  const gitBusy = gitCtx ? isWorking(gitCtx.id) : false;
  const [repo, setRepo] = useState<Record<string, GitState>>({});
  const loadRepo = useCallback(() => {
    if (!gitDir) return;
    api.repoStatus(gitDir).then((r) => setRepo((x) => ({ ...x, [gitDir]: r })));
  }, [gitDir]);
  useEffect(() => {
    if (gitBusy) return;
    loadRepo();
  }, [loadRepo, gitBusy]);
  useEffect(() => {
    window.addEventListener("focus", loadRepo);
    return () => window.removeEventListener("focus", loadRepo);
  }, [loadRepo]);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...(state?.contexts ?? [])]
      .filter((c) => !c.sandbox)
      .filter((c) => !q || c.name.toLowerCase().includes(q) || (c.chat?.name ?? "").toLowerCase().includes(q))
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  }, [state?.contexts, query]);

  // Quitting with unsaved files (kept by "evergreen" they aren't lost): the question first.
  const anyUnsaved = !state?.settings.keepUnsaved && Object.values(fileDirty).some(Boolean);
  useEffect(() => { editApi.setUnsaved(anyUnsaved); }, [anyUnsaved]);
  useEffect(() => {
    const un = listen("quit-requested", () => {
      const tabs = Object.keys(fileDirtyRef.current).filter((id) => fileDirtyRef.current[id] && editors.get(id)?.dirty());
      if (stateRef.current?.settings.keepUnsaved || tabs.length === 0) { api.quitNow(); return; }
      setUnsavedAsk({ tabs, quitting: true });
    });
    return () => { un.then((f) => f()); };
  }, []);
  const fileDirtyRef = useRef(fileDirty);
  fileDirtyRef.current = fileDirty;

  if (!state) {
    return (
      <div className="boot">
        <div className="boot-in">
          <Logo height={56} />
          {bootError && (
            <>
              <p>{t("Gian Claudio couldn't start.")}</p>
              <code>{bootError}</code>
              <button className="btn pri" onClick={() => window.location.reload()}>{t("Try again")}</button>
            </>
          )}
        </div>
      </div>
    );
  }
  setLang(resolveLang(state.settings.language));

  // A stale active id (tab closed, context gone) falls back to the empty state.
  const active = state.activeTab && state.openTabs.includes(state.activeTab) && tabMeta(state.activeTab) ? state.activeTab : null;
  const dark = state.settings.theme === "dark";
  const activeCtx = active ? state.contexts.find((c) => c.id === active) : undefined;
  const showTerms = !!active && (!!activeCtx || active.startsWith("aux:"));
  activeRef.current = active;
  // Chats working or waiting for you, waiting ones first, the longest-running first.
  const cooking: CookingItem[] = Object.keys(runs)
    .filter((id) => !id.startsWith("aux:") && (isWaiting(id) || isWorking(id)))
    .flatMap((id) => {
      const c = ctxById(id);
      if (!c) return [];
      const parent = c.sandbox ? ctxById(c.sandbox.parentId) : undefined;
      return [{
        id, state: isWaiting(id) ? "waiting" as const : "working" as const,
        context: parent?.name ?? c.name, chat: c.chat?.name ?? c.name,
        account: accountOf(c.accountId), sandbox: !!c.sandbox, info: hookInfo[id] ?? null,
      }];
    })
    .sort((a, b) => (a.state === b.state ? (a.info?.since ?? 0) - (b.info?.since ?? 0) : a.state === "waiting" ? -1 : 1));
  const shellPanel = state.settings.shellPanel ?? { side: "bottom" as const, size: 260 };
  const shellOpen = !!activeCtx && !!shells[activeCtx.id]?.open;
  const shellHint = keyLabel(keyOf("shellPanel"));
  toggleShellRef.current = () => activeCtx && toggleShell(activeCtx);
  quickOpenCtxRef.current = () => ctxById(ctxOfTab(activeRef.current) ?? activeRef.current);
  const win = {
    minimize: () => getCurrentWindow().minimize(),
    toggleMaximize: () => getCurrentWindow().toggleMaximize(),
    close: () => getCurrentWindow().close(),
    toggleFullscreen: async () => {
      const w = getCurrentWindow();
      await w.setFullscreen(!(await w.isFullscreen()));
    },
  };

  /** The hamburger menu; read when it opens, so the Edit items see the current selection. */
  function menuGroups(): AppMenuGroup[] {
    const s = state!;
    const term = active && runs[active] ? terminalActions.get(runs[active].ptyId) : undefined;
    const setScale = (d: number) => update((x) => ({
      ...x, settings: { ...x.settings, terminalScale: Math.min(TERMINAL_SCALE_MAX, Math.max(TERMINAL_SCALE_MIN, x.settings.terminalScale + d)) },
    }));
    return [
      { label: t("File"), items: [
        { label: t("New context"), onClick: () => openTab(NEW) },
        { label: t("Accounts"), onClick: () => openTab(ACCOUNTS) },
        { label: t("Settings"), onClick: () => openTab(SETTINGS) },
        { label: t("Quit"), separator: true, onClick: () => api.quit() },
      ] },
      { label: t("Edit"), items: [
        { label: t("Copy"), hint: "Ctrl+C", disabled: !term?.hasSelection(), onClick: () => term?.copy() },
        { label: t("Paste"), hint: "Ctrl+V", disabled: !term, onClick: () => term?.paste() },
        { label: t("Select all"), disabled: !term, onClick: () => term?.selectAll() },
      ] },
      { label: t("View"), items: [
        { label: dark ? t("Light theme") : t("Dark theme"), onClick: () => update((x) => ({ ...x, settings: { ...x.settings, theme: dark ? "light" : "dark" } })) },
        { label: t("Larger terminal text"), disabled: s.settings.terminalScale >= TERMINAL_SCALE_MAX, onClick: () => setScale(10) },
        { label: t("Smaller terminal text"), disabled: s.settings.terminalScale <= TERMINAL_SCALE_MIN, onClick: () => setScale(-10) },
        { label: t("Full screen"), hint: keyLabel(keyOf("fullscreen")), separator: true, onClick: win.toggleFullscreen },
      ] },
      { label: t("Window"), items: [
        { label: t("Minimize"), onClick: win.minimize },
        { label: t("Maximize"), onClick: win.toggleMaximize },
        { label: s.settings.closeToTray && !import.meta.env.DEV ? t("Close to tray") : t("Close"), onClick: win.close },
      ] },
      { label: t("Help"), separator: true, items: [
        { label: t("About Gian Claudio"), onClick: () => setAbout(true) },
      ] },
    ];
  }

  function tabMeta(id: string): { label: string; icon?: IconName; dot?: boolean; waiting?: boolean; acc?: Account; sandbox?: boolean; title?: string; git?: string; unsaved?: boolean } | null {
    if (id === NEW) return { label: t("New context"), icon: "plus" };
    if (id === SEARCH) return { label: t("Search across past chats"), icon: "search" };
    if (id.startsWith("usage:")) {
      const a = stateRef.current?.accounts.find((x) => x.id === id.slice(6));
      return a ? { label: t("Usage · {account}", { account: a.name }), icon: "chart", acc: a } : null;
    }
    if (id === ACCOUNTS) return { label: t("Accounts"), icon: "user" };
    if (id === SETTINGS) return { label: t("Settings"), icon: "settings" };
    if (id.startsWith("aux:")) return aux[id] ? { label: aux[id].label, icon: aux[id].icon, dot: isWorking(id) } : null;
    const c = ctxById(ctxOfTab(id) ?? id);
    if (!c) return null;
    const acc = accountOf(c.accountId);
    if (id.startsWith("edit:")) return { label: t("Edit · {context}", { context: c.name }), icon: "pen" };
    if (id.startsWith("history:")) return { label: t("Past chats · {context}", { context: c.name }), icon: "clock", acc };
    if (id.startsWith("sandboxes:")) return { label: c.name, icon: "box", sandbox: true, acc };
    if (id.startsWith("read:")) return readEntries[id] ? { label: readEntries[id].name, icon: "lock", acc } : null;
    if (id.startsWith("file:")) {
      const path = pathOfFileTab(id);
      const img = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"].includes(extOf(path));
      if (stashOfFileTab(id)) return { label: baseName(path), icon: "stash", title: t("{path} · in a stash", { path }) };
      return { label: baseName(path), icon: img ? "image" : "file", title: path, git: fileGit[id] || undefined, unsaved: !!fileDirty[id] };
    }
    if (c.sandbox) return { label: c.chat?.name ?? c.name, icon: "box", sandbox: true, dot: isWorking(id), waiting: isWaiting(id), acc };
    return { label: c.chat?.name ?? c.name, dot: isWorking(id), waiting: isWaiting(id), acc };
  }

  function openSearch(q: string) {
    setSearchQuery(q);
    openTab(SEARCH);
  }

  /** Open a file in its tab, in the context `ctxId` (its folders, its account for Claude). */
  function openFileTab(ctxId: string, path: string, line?: number, opts?: OpenOpts) {
    const id = fileTabId(ctxId, path, opts?.stash);
    if (line) setFileLines((l) => ({ ...l, [id]: { n: line, at: Date.now() } }));
    if (opts?.diff) setFileDiffAsk((d) => ({ ...d, [id]: { at: Date.now() } }));
    setRecentFiles((r) => ({ ...r, [ctxId]: [path, ...(r[ctxId] ?? []).filter((x) => x.toLowerCase() !== path.toLowerCase())].slice(0, 12) }));
    openTab(id);
  }

  /** Open a file asked for anywhere (terminal link, paste, panel): the viewer or Windows' app. */
  async function openAnyFile(path: string, opts?: OpenOpts) {
    const ctx = ctxById(ctxOfTab(activeRef.current) ?? activeRef.current);
    // A stash's version: not on the disk, always in the viewer.
    if (ctx && opts?.stash) return openFileTab(ctx.id, path, opts.line, opts);
    const st = await filesApi.stat(path);
    if (opts?.system || !ctx || st?.[2] || !opensInApp(path, stateRef.current?.settings.fileOpen)) {
      filesApi.openSystem(path).catch(() => {});
      return;
    }
    openFileTab(ctx.id, path, opts?.line, opts);
  }

  /** What a file tab's differences compare with: the last commit, or for a sandbox's file the main folder (or its commit), or for a stash's version the folder. */
  function diffSourceOf(c: Context, id: string, path: string): DiffSource {
    const ref = stashOfFileTab(id);
    if (ref) return { kind: "stash", ref };
    const sb = c.sandbox;
    const norm = (p: string) => p.replace(/\//g, "\\").replace(/[\\]+$/, "").toLowerCase();
    if (sb && norm(path).startsWith(norm(sb.root) + "\\")) {
      const parent = ctxById(sb.parentId);
      const target = sb.repo ?? (parent ? workingDir(parent) : null);
      const rel = path.slice(norm(sb.root).length + 1);
      return {
        kind: "sandbox", mainPath: target ? joinPath(target, rel) : null, base: sb.kind === "git" ? sbxDiffBase[c.id] ?? "main" : "main",
        git: sb.kind === "git", onBase: (b) => setSbxDiffBase((x) => ({ ...x, [c.id]: b })),
      };
    }
    return { kind: "head" };
  }
  // Not a hook: this runs after the early return above. The opener always sees the latest state.
  setFileOpener(openAnyFile);

  /** Open a past chat (from history or search) read-only. */
  function openPast(ctxId: string, e: HistoryEntry) {
    const id = `read:${ctxId}:${e.sessionId || e.file}`;
    setReadEntries((r) => ({ ...r, [id]: e }));
    openTab(id);
  }

  const activeRelCtx = ctxOfTab(active) ?? (activeCtx ? activeCtx.sandbox?.parentId ?? activeCtx.id : null);
  const sandboxesOf = (ctxId: string) => state.contexts.filter((c) => c.sandbox?.parentId === ctxId);

  return (
    <div className="app">
      <Tooltips />
      <aside>
        <div className="brand" data-tauri-drag-region>
          <AppMenu groups={menuGroups} />
          <Logo height={20} />
          Gian Claudio
        </div>
        <button className="new-ctx" onClick={() => openTab(NEW)}><Icon name="plus" size={14} />{t("New context")}</button>
        <label className="search">
          <Icon name="search" />
          <input placeholder={t("Search")} value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && query.trim().length >= 2 && openSearch(query.trim())} />
        </label>
        <div className="sb-list">
          {query.trim().length >= 2 && (
            <button className="sb-search" onClick={() => openSearch(query.trim())}>
              <Icon name="search" size={14} /><span>{t("Search «{q}» in past chats", { q: query.trim() })}</span>
            </button>
          )}
          {sorted.length === 0 && <p className="sb-empty">{query ? t("No context with this name.") : t("No contexts yet. Create one to get started.")}</p>}
          {sorted.map((c) => {
            const acc = accountOf(c.accountId);
            const working = isWorking(c.id);
            const waiting = isWaiting(c.id);
            const histOn = !!active && (active === `history:${c.id}` || active.startsWith(`read:${c.id}:`));
            return (
              <div key={c.id} className={`sb-item${activeRelCtx === c.id ? " sel" : ""}`} role="button" tabIndex={0}
                onClick={() => openContext(c)} onKeyDown={(e) => e.key === "Enter" && openContext(c)}
                onContextMenu={(e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY, ctx: c }); }}>
                <div className="sb-main">
                  <div className="sb-r1">
                    <span className="sb-name">{c.name}</span>
                    <span className="tag acc-c" style={accVars(acc.color)}>{acc.name}</span>
                  </div>
                  <div className="sb-r2">
                    {working && <span className="dot" />}
                    {waiting && <span className="dot waiting" />}
                    <span className="sb-chat">{c.chat?.name ?? t("No chat")}</span>
                    {(shells[c.id]?.tabs.length ?? 0) > 0 && (
                      <span className="sb-shells" title={t("Open terminals: {n}", { n: shells[c.id].tabs.length })}><Icon name="terminal" size={13} />{shells[c.id].tabs.length}</span>
                    )}
                    {waiting ? <time className="waiting-label">{t("waiting for you")}</time> : <time>{working ? t("now") : timeAgo(c.lastUsed, now)}</time>}
                  </div>
                </div>
                {histOn && <span className="sb-mark" title={t("Past chats open")}><Icon name="clock" size={14} /></span>}
              </div>
            );
          })}
        </div>
        <div className="sb-foot">
          <button className={`nav${active === ACCOUNTS ? " sel" : ""}`} onClick={() => openTab(ACCOUNTS)}><Icon name="user" />{t("Accounts")}<span className="tag">{state.accounts.length}</span></button>
          <div className="sb-foot-row">
            <button className={`nav${active === SETTINGS ? " sel" : ""}`} onClick={() => openTab(SETTINGS)}><Icon name="settings" />{t("Settings")}</button>
            <button className="theme-toggle" title={dark ? t("Switch to light theme") : t("Switch to dark theme")}
              onClick={() => update((s) => ({ ...s, settings: { ...s.settings, theme: dark ? "light" : "dark" } }))}>
              <Icon name={dark ? "sun" : "moon"} />
            </button>
          </div>
        </div>
      </aside>

      <div className="wrap">
        <div className="titlebar" data-tauri-drag-region>
          <Cooking items={cooking} open={cookingOpen} now={now} shortcut={keyLabel(keyOf("cooking"))}
            onToggle={() => setCookingOpen((o) => !o)} onClose={() => setCookingOpen(false)}
            onOpen={(id) => { setCookingOpen(false); const c = ctxById(id); if (c) openContext(c); }} />
          {import.meta.env.DEV && (
            <span className="dev-badge" data-tauri-drag-region title={t("Development build")}>
              <Icon name="wrench" size={13} /><span>DEV</span>
            </span>
          )}
          {!import.meta.env.DEV && isBeta(appVer) && (
            <span className="dev-badge beta-badge" data-tauri-drag-region title={t("Beta version {version}", { version: appVer ?? "" })}>
              <Icon name="flask" size={13} /><span>BETA</span>
            </span>
          )}
          <div className="win">
            <button title={t("Minimize")} onClick={win.minimize}><Icon name="min" /></button>
            <button title={t("Maximize")} onClick={win.toggleMaximize}><Icon name="max" /></button>
            <button className="close" title={t("Close")} onClick={win.close}><Icon name="x" /></button>
          </div>
        </div>
        <main>
          <div className="tabs">
            {state.openTabs.map((id) => {
              const m = tabMeta(id);
              if (!m) return null;
              return (
                <div key={id} className={`tab${active === id ? " on" : ""}${m.sandbox ? " sbx" : ""}${m.unsaved ? " unsaved" : ""}`} onClick={() => openTab(id)} title={m.title ?? m.label}
                  onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(id); } }}>
                  {m.sandbox ? (
                    // The sandbox icon stays; the state is a dot on its corner.
                    <span className="sbx-ic"><Icon name="box" size={14} />{m.waiting ? <span className="dot waiting" /> : m.dot && <span className="dot" />}</span>
                  ) : m.waiting ? <span className="dot waiting" /> : m.dot ? <span className="dot" /> : m.icon && <Icon name={m.icon} size={14} />}
                  <span className="label">{m.label}</span>
                  {m.git && <span className={`tab-git s-${m.git}`}>{m.git}</span>}
                  {m.acc && <span className="ini acc-c" style={accVars(m.acc.color)}>{m.acc.name[0]?.toUpperCase()}</span>}
                  {m.unsaved && <span className="tab-unsaved" title={t("Unsaved")} />}
                  <button className="close" title={t("Close")} onClick={(e) => { e.stopPropagation(); closeTab(id); }}><Icon name="x" size={14} /></button>
                </div>
              );
            })}
          </div>

          {claudeVersion === null && (
            <div className="banner">
              <Icon name="alert" size={16} />
              <span>{t("Claude Code is not installed or cannot be reached: chats cannot start.")}</span>
              <div className="right">
                <button className="btn" onClick={() => checkClaude(false)}><Icon name="refresh" size={14} />{t("Check again")}</button>
                <button className="btn pri" onClick={installClaude}><Icon name="download" size={14} />{t("Install Claude Code")}</button>
              </div>
            </div>
          )}

          {active === NEW && (
            <ContextForm accounts={state.accounts} contexts={state.contexts} historyRoot={historyRoot} shells={shellList} onSubmit={createContext} onCancel={() => closeTab(NEW)} />
          )}
          {active?.startsWith("edit:") && ctxById(ctxOfTab(active)) && (() => {
            const c = ctxById(ctxOfTab(active))!;
            return <ContextForm key={active} accounts={state.accounts} contexts={state.contexts} initial={c} historyRoot={historyRoot} shells={shellList}
              onSubmit={(input) => saveContextEdit(c, input)} onCancel={() => closeTab(active)} />;
          })()}
          {active?.startsWith("sandboxes:") && ctxById(ctxOfTab(active)) && (() => {
            const c = ctxById(ctxOfTab(active))!;
            return <SandboxPage ctx={c} account={accountOf(c.accountId)} sandboxes={sandboxesOf(c.id)} now={now}
              stateOf={(id) => (isWaiting(id) ? "waiting" : isWorking(id) ? "working" : "idle")}
              onOpen={openContext} onDiscard={setDeleting} />;
          })()}
          {active?.startsWith("history:") && ctxById(ctxOfTab(active)) && (() => {
            const c = ctxById(ctxOfTab(active))!;
            return <HistoryPage key={c.id} ctx={c} account={accountOf(c.accountId)} historyRoot={historyRoot(c.dirName)} version={historyVersion}
              onToggleImportant={(e, on) => setImportant(c, e, on)}
              onOpen={(e) => openPast(c.id, e)} />;
          })()}
          {active === SEARCH && (
            <SearchPage initialQuery={searchQuery} contexts={state.contexts.filter((c) => !c.sandbox)} accountOf={accountOf}
              onOpen={(ctxId, e) => openPast(ctxId, e)} />
          )}
          {active?.startsWith("read:") && readEntries[active] && ctxById(ctxOfTab(active)) && (() => {
            const c = ctxById(ctxOfTab(active))!;
            return <ReadOnlyChat key={active} entry={readEntries[active]} currentChatBusy={isWorking(c.id)} onResume={(p) => resumeInCurrent(c, p)}
              onToggleImportant={(on) => setImportant(c, readEntries[active], on)} />;
          })()}
          {state.openTabs.filter((id) => id.startsWith("file:")).map((id) => {
            const c = ctxById(ctxOfTab(id));
            if (!c) return null;
            const acc = accountOf(c.accountId);
            return (
              <div key={id} className="fv-host" style={{ display: active === id ? "flex" : "none" }}>
                <FileView path={pathOfFileTab(id)} visible={active === id} line={fileLines[id]} fontSize={terminalFontSize(state.settings.terminalScale)}
                  diff={diffSourceOf(c, id, pathOfFileTab(id))} showDiff={fileDiffAsk[id]}
                  wrap={state.settings.editorWrap ?? true}
                  onWrap={(on) => update((s) => ({ ...s, settings: { ...s.settings, editorWrap: on } }))}
                  formats={state.settings.formats}
                  onSaveFormat={(ext, choice) => update((s) => ({ ...s, settings: { ...s.settings, formats: { ...(s.settings.formats ?? {}), [ext]: choice } } }))}
                  claude={{
                    configDir: acc.configDir, apiKeyAccount: acc.kind === "apikey" ? acc.id : null,
                    model: state.settings.summaryModel === "off" ? "sonnet" : state.settings.summaryModel,
                    accountName: acc.name, accountColor: acc.color,
                  }}
                  onGitStatus={(g) => setFileGit((f) => (f[id] === g ? f : { ...f, [id]: g }))}
                  tabId={id} keepUnsaved={!!state.settings.keepUnsaved} claudeBusy={isWorking(c.id)}
                  dirs={[workingDir(c), ...c.folders.filter((_, i) => i !== c.workingIndex).map((f) => f.path)]}
                  askApplyNow={!!state.settings.askApplyNow}
                  onHandoff={(task) => handoff(c, task)}
                  onDirty={(d) => setFileDirty((f) => (!!f[id] === d ? f : { ...f, [id]: d }))} />
              </div>
            );
          })}
          {active === ACCOUNTS && (
            <AccountsPage accounts={state.accounts} contexts={state.contexts.filter((c) => !c.sandbox)} version={accountsVersion}
              onAdd={addAccount} onUpdate={updateAccount} onRemove={removeAccount} onLogin={login}
              onUsage={(a) => openTab(`usage:${a.id}`)} />
          )}
          {active?.startsWith("usage:") && (() => {
            const a = state.accounts.find((x) => x.id === active.slice(6));
            return a ? <UsagePage key={a.id} account={a} contexts={state.contexts.filter((c) => c.accountId === a.id && !c.sandbox)} limits={limits[a.id] ?? null} /> : null;
          })()}
          {active === SETTINGS && (
            <SettingsPage settings={state.settings} dataDir={paths.dataDir} claudeVersion={claudeVersion} claudeLatest={claudeLatest}
              onChange={(settings) => update((s) => ({ ...s, settings }))}
              onRecheck={() => checkClaude(false)}
              onInstall={installClaude} onUpdate={updateClaude}
              appVersion={appVer} appUpdate={appUpdate} onCheckAppUpdate={() => checkApp(false)} onInstallAppUpdate={installApp} />
          )}

          {activeCtx && (
            <ChatHeader ctx={activeCtx} working={isWorking(activeCtx.id)} waiting={isWaiting(activeCtx.id)} archiving={!!archiving[activeCtx.id]}
              limits={limits[activeCtx.accountId] ?? null} line={lines[activeCtx.id] ?? null}
              chatRef={activeCtx.chat ? { configDir: accountOf(activeCtx.accountId).configDir, cwd: workingDir(activeCtx), sessionId: activeCtx.chat.sessionId } : null}
              onUsage={() => openTab(`usage:${activeCtx.accountId}`)}
              onRename={(name) => activeCtx.chat && patchContext(activeCtx.id, { chat: { ...activeCtx.chat, name, nameLocked: true } })}
              onNewChat={() => startNewChat(activeCtx)}
              onHistory={() => openTab(`history:${activeCtx.id}`)} historyCount={historyCounts[activeCtx.id] ?? 0}
              onEdit={() => openTab(`edit:${activeCtx.id}`)}
              onDelete={() => setDeleting(activeCtx)}
              shellOpen={shellOpen} shellHint={shellHint} onToggleShell={() => toggleShell(activeCtx)}
              shellCount={shells[activeCtx.id]?.tabs.length ?? 0}
              repo={activeCtx.sandbox ? null : repo[workingDir(activeCtx)] ?? null} repoDir={workingDir(activeCtx)} onRepoRefresh={loadRepo}
              proposeGit={activeCtx.chat && state.settings.summaryModel !== "off" ? (paths, language, length) => proposeGitMessage(activeCtx, paths, language, length) : undefined}
              commitLength={commitLength} onCommitLength={setCommitLength}
              gitPrefs={state.gitPrefs} onSaveGitPrefs={saveGitPrefs}
              stash={{
                summarizing: stashSumm, version: stashVer, canSummarize: canSummarizeStash(activeCtx),
                onStashed: (sha, name) => { summarizeStash(activeCtx, sha, name || null); },
                onOpen: (sha) => openStash(activeCtx.id, sha),
              }}
              sandboxCount={sandboxesOf(activeCtx.id).length} onSandboxes={() => openTab(`sandboxes:${activeCtx.id}`)}
              changesCount={sbxFiles[activeCtx.id]?.length ?? 0} changesOpen={!!changesOpen[activeCtx.id]}
              onToggleChanges={() => toggleChanges(activeCtx.id)}
              onDetach={() => setDetaching(activeCtx)} onOpenFolder={() => activeCtx.sandbox && api.openFolder(activeCtx.sandbox.root)} />
          )}
          {active?.startsWith("aux:") && aux[active] && (
            <div className="chat-head"><h1>{aux[active].label}</h1>
              {active.startsWith("aux:login:") && <span className="meta">{t("Follow Claude Code's instructions to sign in, then close the tab.")}</span>}
            </div>
          )}

          <div className="work-row" style={{ display: showTerms ? "flex" : "none" }}>
          <div ref={workRef} className={`work work-${shellPanel.side}`}>
          <div className="terms">
            {activeCtx && archiving[activeCtx.id] && !runs[activeCtx.id] && (
              <div className="term-wait">
                <span className="dot" />
                <div>
                  <b>{t("Saving and summarizing the previous chat…")}</b>
                  <p>{t("The new chat starts as soon as the summary is ready, so it knows what was done before.")}</p>
                </div>
              </div>
            )}
            {Object.entries(runs).map(([id, spec]) => (
              <Terminal key={spec.ptyId} spec={spec} visible={id === active}
                onActivity={() => onActivity(id)}
                onTitle={(t) => onTitle(id, t)}
                fontSize={terminalFontSize(state.settings.terminalScale)}
                onExit={() => { markQuiet(id); aux[id]?.onExit?.(); }} />
            ))}
            {dropping && showTerms && (
              <div className="drop-hint"><Icon name="file" size={18} />{t("Drop to insert the path into the chat")}</div>
            )}
          </div>
          {shellOpen && <div className="shell-grip" role="separator" aria-orientation={shellPanel.side === "bottom" ? "horizontal" : "vertical"} onMouseDown={resizeShell}><i /></div>}
          <ShellPanel shells={shells} activeCtx={activeCtx?.id ?? null} side={shellPanel.side}
            style={shellPanel.side === "bottom" ? { height: shellPanel.size } : { width: shellPanel.size }}
            folder={activeCtx ? workingDir(activeCtx) : ""} fontSize={terminalFontSize(state.settings.terminalScale)}
            onAdd={() => activeCtx && addShell(activeCtx)}
            onSelect={(ptyId) => { shellFocus.current = ptyId; if (activeCtx) patchShells(activeCtx.id, (cs) => ({ ...cs, active: ptyId })); }}
            claimFocus={(ptyId) => { const mine = shellFocus.current === ptyId; if (mine) shellFocus.current = null; return mine; }}
            onClose={closeShell}
            onTitle={(ctxId, ptyId, title) => patchShells(ctxId, (cs) => ({ ...cs, tabs: cs.tabs.map((x) => (x.ptyId === ptyId ? { ...x, title } : x)) }))}
            onToggleSide={() => update((s) => ({ ...s, settings: { ...s.settings, shellPanel: { side: shellPanel.side === "bottom" ? "right" : "bottom", size: shellPanel.side === "bottom" ? 480 : 260 } } }))}
            onHide={() => { if (activeCtx) { patchShells(activeCtx.id, (cs) => ({ ...cs, open: false })); focusClaude(activeCtx.id); } }} />
          </div>
          {activeCtx?.sandbox && changesOpen[activeCtx.id] && (
            <ChangesPanel files={sbxFiles[activeCtx.id]} root={activeCtx.sandbox.root} base={activeCtx.sandbox.base}
              summary={sbxSummary[activeCtx.id] ?? null} summarizing={!!summarizing[activeCtx.id]} summaryOff={state.settings.summaryModel === "off"}
              onSummarize={() => summarizeSandbox(activeCtx)} onApply={() => applySandbox(activeCtx)}
              onOpenFolder={() => api.openFolder(activeCtx.sandbox!.root)} onDiscard={() => setDeleting(activeCtx)}
              onClose={() => closeChanges(activeCtx.id)}
              branch={activeCtx.sandbox.branch}
              onBranch={activeCtx.sandbox.kind === "git" && activeCtx.sandbox.repo ? () => setBranching(activeCtx) : undefined} />
          )}
          {activeCtx && !activeCtx.sandbox && stashOpen[activeCtx.id] && (
            <StashPanel key={stashOpen[activeCtx.id]} dir={workingDir(activeCtx)} sha={stashOpen[activeCtx.id]}
              summarizing={!!stashSumm[stashOpen[activeCtx.id]]} canSummarize={canSummarizeStash(activeCtx)} version={stashVer}
              onSummarize={(title) => summarizeStash(activeCtx, stashOpen[activeCtx.id], title)}
              onChanged={() => { loadRepo(); stashesChanged(); }}
              onClose={() => closeStash(activeCtx.id)} />
          )}
          </div>

          {!active && (
            <div className="empty">
              <div className="box">
                <Logo height={72} />
                <h2>{t("No chat open")}</h2>
                <p>{t("Open a context from the sidebar, or create a new one by choosing folders and an account.")}</p>
                <button className="btn pri" onClick={() => openTab(NEW)}><Icon name="plus" size={14} />{t("New context")}</button>
              </div>
            </div>
          )}
        </main>
      </div>

      {quickOpen && (() => {
        const c = quickOpenCtxRef.current();
        if (!c) return null;
        const dir = workingDir(c);
        const dirs = c.sandbox ? [dir] : [dir, ...c.folders.map((f) => f.path).filter((x) => x.toLowerCase() !== dir.toLowerCase())];
        const changed = (repo[dir]?.repo?.files ?? []).filter((f) => f.status !== "D")
          .map((f) => ({ path: `${dir.replace(/[\\/]+$/, "")}\\${f.path.replace(/\//g, "\\")}`, status: f.status }));
        return <QuickOpen dirs={dirs} recent={recentFiles[c.id] ?? []} changed={changed}
          onOpen={(path, system) => (system ? filesApi.openSystem(path).catch(() => {}) : openFileTab(c.id, path))}
          onClose={() => setQuickOpen(false)} />;
      })()}
      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)} items={[
          { label: t("Past chats ({n})", { n: historyCounts[ctxMenu.ctx.id] ?? 0 }), icon: "clock", onClick: () => openTab(`history:${ctxMenu.ctx.id}`) },
          { label: t("Sandboxes ({n})", { n: sandboxesOf(ctxMenu.ctx.id).length }), icon: "box", onClick: () => openTab(`sandboxes:${ctxMenu.ctx.id}`) },
          { label: t("Edit context"), icon: "pen", onClick: () => openTab(`edit:${ctxMenu.ctx.id}`) },
          { label: t("Delete context"), icon: "trash", danger: true, onClick: () => setDeleting(ctxMenu.ctx) },
        ]} />
      )}
      {about && (
        <About appVersion={appVer} claudeVersion={claudeVersion} appUpdate={appUpdate} channel={channel}
          onCheck={() => checkApp(false)} onInstall={() => { setAbout(false); installApp(); }} onClose={() => setAbout(false)} />
      )}
      {appUpdateAsk && (appUpdate.status === "available" || appUpdate.status === "installing") && (
        <Dialog title={t("Update Gian Claudio?")} width={480} onClose={() => appUpdate.status !== "installing" && setAppUpdateAsk(false)}>
          <div className="dbody">
            <p>{tn("Gian Claudio {latest} is available (you have {current}). The app restarts to install it; open chats resume afterwards.", {
              latest: <b>{appUpdate.update.version}</b>, current: appUpdate.update.currentVersion,
            })}</p>
            {appUpdate.update.body && <div className="update-notes"><Rich text={appUpdate.update.body} /></div>}
          </div>
          <div className="dfoot">
            {appUpdate.status === "installing" && (
              <span className="info">{appUpdate.percent === null ? t("Downloading the update…") : t("Downloading the update… {n}%", { n: Math.round(appUpdate.percent) })}</span>
            )}
            <div className="right">
              <button className="btn ghost" disabled={appUpdate.status === "installing"} onClick={() => setAppUpdateAsk(false)}>{t("Not now")}</button>
              <button className="btn pri" autoFocus disabled={appUpdate.status === "installing"} onClick={installApp}>{t("Update and restart")}</button>
            </div>
          </div>
        </Dialog>
      )}
      {updateAsk && !appUpdateAsk && (
        <Confirm title={t("Update Claude Code?")} confirmLabel={t("Update")} cancelLabel={t("Not now")}
          onClose={() => setUpdateAsk(null)} onConfirm={updateClaude}
          text={<p>{tn("Claude Code {latest} is available (you have {installed}). The update opens in a tab; chats already open switch to the new version when you restart them.", { latest: <b>{versionNumber(updateAsk.latest)}</b>, installed: versionNumber(updateAsk.installed) })}</p>} />
      )}
      {deleting?.sandbox && (
        <Confirm title={t("Throw away the sandbox?")} danger confirmLabel={t("Throw away")} onClose={() => setDeleting(null)} onConfirm={() => deleteContext(deleting)}
          text={<p>{tn("The sandbox {name} is deleted with its folder and all the changes made in it; its chat is closed. The context's folder is not touched. This cannot be undone.", { name: <b>{deleting.chat?.name ?? deleting.name}</b> })}</p>} />
      )}
      {branching?.sandbox?.repo && (
        <BranchDialog repo={branching.sandbox.repo} start={branching.sandbox.start ?? branching.sandbox.base ?? "HEAD"} existing={branching.sandbox.branch}
          defaultName={slug(branching.chat?.name ?? "") || "sandbox"} proposeMessage={(l) => proposeCommitMessage(branching, l)}
          canPropose={!!branching.chat && state.settings.summaryModel !== "off"} length={commitLength} onLength={setCommitLength}
          sandboxName={branching.chat?.name ?? branching.name} prefs={branching.sandbox.gitPrefs ?? null}
          onSavePrefs={(p) => {
            patchContext(branching.id, { sandbox: { ...branching.sandbox!, gitPrefs: p } });
            setBranching((b) => (b && b.sandbox ? { ...b, sandbox: { ...b.sandbox, gitPrefs: p } } : b));
          }}
          onCreate={(input) => branchSandbox(branching, input)} onClose={() => setBranching(null)} />
      )}
      {detaching?.chat && (
        <SandboxDialog dir={workingDir(detaching)} defaultName={slug(detaching.chat.name) || "sandbox"} remembered={detaching.sandboxCopy}
          onCancel={() => setDetaching(null)} onCreate={(input) => createSandbox(detaching, input)} />
      )}
      {unsavedAsk && (
        <UnsavedDialog tabs={unsavedAsk.tabs} quitting={unsavedAsk.quitting} onDone={(ok, failed) => {
          const ask = unsavedAsk;
          setUnsavedAsk(null);
          if (failed) { openTab(failed); return; }
          if (!ok) return;
          if (ask.quitting) api.quitNow();
          else ask.tabs.forEach(closeTabNow);
        }} />
      )}
      {deleting && !deleting.sandbox && (
        <Confirm title={t("Delete the context?")} danger confirmLabel={t("Delete context")} onClose={() => setDeleting(null)} onConfirm={() => deleteContext(deleting)}
          text={<p>{tn("The context {name} is deleted together with its past chats; the current chat is closed. The project folders are not touched. This cannot be undone.", { name: <b>{deleting.name}</b> })}</p>} />
      )}
    </div>
  );
}
