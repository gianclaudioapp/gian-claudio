// The "What was done here" panel of a sandbox: its changed files (refreshed
// while the sandbox is open), Claude's summary of them, Apply, and the branch
// with its commit message.
import { MutableRefObject, useEffect, useRef, useState } from "react";
import { api, type FileChange, type SandboxSummary } from "./api";
import type { BranchInput } from "./BranchDialog";
import { lang, t } from "./i18n";
import { commitLanguage, workingDir, type Account, type AppState, type CommitLength, type Context, type GitPrefs } from "./model";
import { poll } from "./poll";

interface Deps {
  state: AppState | null;
  stateRef: MutableRefObject<AppState | null>;
  accountOf: (id: string) => Account;
  ctxById: (id: string | null) => Context | undefined;
  patchContext: (id: string, patch: Partial<Context>) => void;
}

export function useSandboxPanel({ state, stateRef, accountOf, ctxById, patchContext }: Deps) {
  const [sbxFiles, setSbxFiles] = useState<Record<string, FileChange[]>>({});
  const [sbxSummary, setSbxSummary] = useState<Record<string, SandboxSummary | null>>({});
  const [summarizing, setSummarizing] = useState<Record<string, boolean>>({});
  const [changesOpen, setChangesOpen] = useState<Record<string, boolean>>({});

  // The open sandbox's changed files, refreshed while Claude may be working in it.
  const openSbx = state?.contexts.find((c) => c.id === state.activeTab && c.sandbox);
  useEffect(() => {
    const sb = openSbx?.sandbox;
    if (!openSbx || !sb) return;
    const id = openSbx.id;
    let alive = true;
    const stop = poll(() => api.sandboxChanges(sb.root, sb.base).then((f) => alive && setSbxFiles((x) => ({ ...x, [id]: f }))), 4000);
    return () => { alive = false; stop(); };
  }, [openSbx?.id, openSbx?.sandbox?.base]);

  // Its summary: the saved one when it still matches, else written once when the panel opens.
  const autoSummary = useRef(new Set<string>());
  const openSbxId = openSbx?.id ?? "";
  useEffect(() => {
    const sb = openSbx;
    if (!sb?.sandbox || !changesOpen[sb.id] || sbxSummary[sb.id] !== undefined) return;
    api.sandboxSummaryRead(sb.sandbox.meta).then((s) => {
      const fresh = s && s.base === sb.sandbox!.base ? s : null;
      setSbxSummary((x) => ({ ...x, [sb.id]: fresh }));
      if (!fresh && !autoSummary.current.has(sb.id) && (sbxFiles[sb.id]?.length ?? 0) > 0) {
        autoSummary.current.add(sb.id);
        summarizeSandbox(sb);
      }
    }, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSbxId, changesOpen[openSbxId], sbxSummary[openSbxId], sbxFiles[openSbxId]?.length]);

  /** Ask Claude for a short summary of the sandbox's changes (in a throwaway copy of its chat). */
  async function summarizeSandbox(sb: Context) {
    const s = stateRef.current;
    if (!sb.sandbox?.base || !sb.chat || !s || s.settings.summaryModel === "off") return;
    const acc = accountOf(sb.accountId);
    setSummarizing((x) => ({ ...x, [sb.id]: true }));
    try {
      const sum = await api.sandboxSummary({
        root: sb.sandbox.root, base: sb.sandbox.base, meta: sb.sandbox.meta, sessionId: sb.chat.sessionId, cwd: workingDir(sb),
        configDir: acc.configDir, apiKeyAccount: acc.kind === "apikey" ? acc.id : null,
        model: s.settings.summaryModel, language: lang() === "it" ? "Italian" : "English",
      });
      if (sum) setSbxSummary((x) => ({ ...x, [sb.id]: sum }));
    } catch {
      // No summary: the panel keeps offering to write it.
    }
    setSummarizing((x) => ({ ...x, [sb.id]: false }));
  }

  /** Bring the sandbox's changes into the context's folder; resolves with the files to fix by hand. */
  async function applySandbox(sb: Context): Promise<string[]> {
    const info = sb.sandbox!;
    const parent = ctxById(info.parentId);
    const target = info.repo ?? (parent ? workingDir(parent) : null);
    if (!info.base || !target) throw new Error(t("The context's folder isn't available."));
    const res = await api.sandboxApply({ root: info.root, base: info.base, meta: info.meta, target });
    patchContext(sb.id, { sandbox: { ...info, base: res.base } });
    setSbxSummary((x) => ({ ...x, [sb.id]: null }));
    setSbxFiles((x) => ({ ...x, [sb.id]: [] }));
    return res.conflicts;
  }

  /** Claude's proposal for the commit message of a sandbox's branch. */
  async function proposeCommitMessage(sb: Context, length: CommitLength): Promise<string | null> {
    const s = stateRef.current;
    const info = sb.sandbox;
    if (!info?.repo || !sb.chat || !s || s.settings.summaryModel === "off") return null;
    const acc = accountOf(sb.accountId);
    return api.sandboxCommitMessage({
      root: info.root, start: info.start ?? info.base ?? "", repo: info.repo, sessionId: sb.chat.sessionId, cwd: workingDir(sb),
      configDir: acc.configDir, apiKeyAccount: acc.kind === "apikey" ? acc.id : null, model: s.settings.summaryModel,
      language: commitLanguage(info.gitPrefs), length,
    });
  }

  async function branchSandbox(sb: Context, input: BranchInput) {
    const info = sb.sandbox!;
    const done = await api.sandboxBranch({
      root: info.root, repo: info.repo!, start: info.start ?? info.base ?? "", existing: info.branch ?? null, ...input,
      prefs: { ...(info.gitPrefs ?? {}) } as GitPrefs,
    });
    patchContext(sb.id, { sandbox: { ...info, branch: done.branch } });
    return done;
  }

  const toggleChanges = (id: string) => setChangesOpen((x) => ({ ...x, [id]: !x[id] }));
  const closeChanges = (id: string) => setChangesOpen((x) => ({ ...x, [id]: false }));

  return { sbxFiles, sbxSummary, summarizing, changesOpen, toggleChanges, closeChanges, summarizeSandbox, applySandbox, proposeCommitMessage, branchSandbox };
}
