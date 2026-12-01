import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "./icons";
import { t, tn } from "./i18n";
import { api, type BranchEntry, type GitDefaults, type RepoFile, type RepoStatus, type StashEntry } from "./api";
import { commitLanguage, repoKey, slug, timeAgo, type CommitLength, type GitPrefs } from "./model";
import { TYPES } from "./BranchDialog";
import { GitSettingsForm, LengthPicker, explainRemote } from "./GitSettings";
import { useEscape } from "./escape";
import { keepInside } from "./ui";

interface Props {
  status: RepoStatus;
  /** The repo folder: file paths are relative to it. */
  dir: string;
  /** Asked when the popup opens and after every action, so it shows the current state. */
  onRefresh: () => void;
  /** Claude is working in this chat: actions that change the files wait for it. */
  working: boolean;
  /** Asks Claude for a commit message for these paths, in a language (null: as the recent commits); absent when summaries are off. */
  proposeMessage?: (paths: string[], language: string | null, length: CommitLength) => Promise<string | null>;
  /** Length of the proposed messages (S, M, L), remembered by the app. */
  length: CommitLength;
  onLength: (l: CommitLength) => void;
  stash?: StashHooks;
  /** The app's git settings of each repo, by `repoKey` of its root. */
  prefs: Record<string, GitPrefs>;
  onSavePrefs: (key: string, p: GitPrefs) => void;
}

/**
 * A popup under a chip: closes on a click outside or Escape. `onEscape` may
 * handle Escape first (going back from a sub-view) by returning true.
 */
function usePopup(onEscape?: { current: () => boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEscape(() => { if (!onEscape?.current()) setOpen(false); }, open);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", outside);
    return () => window.removeEventListener("mousedown", outside);
  }, [open]);
  return { open, setOpen, ref };
}

/**
 * The working folder is a repo git refuses to read (owned by another Windows
 * user). Shown when the chat opens, so git can be unblocked here once, for the
 * chip and for sandboxes alike.
 */
export function GitUntrustedChip({ path, onTrusted }: { path: string; onTrusted: () => void }) {
  const { open, setOpen, ref } = usePopup();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function trust() {
    setBusy(true);
    setError(null);
    try {
      await api.gitTrust(path);
      setOpen(false);
      onTrusted();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="git" ref={ref}>
      <button className={`chip git-chip git-warn${open ? " on" : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}
        title={t("Git doesn't trust this folder")}>
        <Icon name="alert" size={13} /><span>{t("Git: folder not trusted")}</span>
      </button>
      {open && (
        <div className="git-pop" role="dialog" aria-label={t("Git doesn't trust this folder")}>
          <div className="git-trust">
            <p>{t("Git refuses to read this repository because it belongs to another Windows user (\"dubious ownership\"). Until it is marked as safe, the branch and the changes can't be shown, and sandboxes can't use git.")}</p>
            <code>{path}</code>
            {error && <p className="git-err">{error}</p>}
            <div className="git-trust-a">
              <button className="btn" disabled={busy} onClick={trust}>{busy ? t("Working…") : t("Mark this folder as safe")}</button>
              <span className="hint">{t("Adds it to git's safe.directory list, as git itself suggests.")}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type View = "status" | "commit" | "stash" | "branch" | "settings";
type Sync = "fetch" | "pull" | "push";
/** The outcome of the last action, shown in the popup's footer. */
type Result = { ok: boolean; text: string; details?: string };

/** git's message in words, for the cases that happen often; null otherwise. */
function explain(err: string): string | null {
  if (/would be overwritten/i.test(err)) return t("Your uncommitted changes would be lost: commit or stash them first.");
  if (/not possible to fast-forward|diverg/i.test(err)) return t("The local and remote branches have diverged: sort it out from the terminal (rebase or merge).");
  if (/\[rejected\]|non-fast-forward|fetch first/i.test(err)) return t("The remote has commits you don't have: pull first.");
  if (/publickey|public key authentication failed|host key verification|could not resolve hostname/i.test(err)) return `${explainRemote(err, null)} ${t("The SSH key is picked in the git settings (gear, bottom right).")}`;
  if (/authentication failed|could not read username|permission denied|403/i.test(err)) return t("The remote refused access: check your git credentials.");
  if (/no remote|no configured push destination|does not appear to be a git repository/i.test(err)) return t("The repository has no remote.");
  if (/conflict/i.test(err)) return t("There are conflicts: open the files marked by git and fix them.");
  return null;
}

function failure(title: string, e: unknown): Result {
  const details = String(e).replace(/^Error:\s*/, "").trim();
  return { ok: false, text: `${title}: ${explain(details) ?? details.split("\n")[0]}`, details };
}

/** Paths for a commit: renames need their old path too. */
const commitPaths = (files: RepoFile[]) => files.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path]));

/** Branch and uncommitted changes of the working folder; the popup lists the files and runs git's everyday actions. */
export function GitChip({ status, dir, onRefresh, working, proposeMessage, length, onLength, stash, prefs: allPrefs, onSavePrefs }: Props) {
  const [view, setView] = useState<View>("status");
  const escape = useRef<() => boolean>(() => false);
  escape.current = () => {
    if (view === "status") return false;
    setView("status");
    return true;
  };
  const { open, setOpen, ref } = usePopup(escape);
  const [sync, setSync] = useState<Sync | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  // The commit being written survives closing the popup.
  const [draft, setDraft] = useState("");
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  // What git does on its own here, and the repo's root (the settings are kept by it).
  const [defaults, setDefaults] = useState<GitDefaults | null>(null);
  useEffect(() => { api.gitDefaults(dir).then(setDefaults, () => setDefaults(null)); }, [dir]);
  const key = defaults ? repoKey(defaults.root) : null;
  const prefs = key ? allPrefs[key] ?? null : null;

  const added = status.files.reduce((n, f) => n + (f.added ?? 0), 0);
  const removed = status.files.reduce((n, f) => n + (f.removed ?? 0), 0);
  const name = status.branch ?? status.head ?? t("no commits");
  const clean = status.files.length === 0;
  const tip = clean
    ? t("{branch} · no uncommitted changes", { branch: name })
    : status.files.length === 1 ? t("{branch} · 1 file not committed", { branch: name }) : t("{branch} · {n} files not committed", { branch: name, n: status.files.length });

  function toggle() {
    if (!open) {
      onRefresh();
      setView("status");
      setResult(null);
    }
    setOpen(!open);
  }

  function done(r: Result) {
    setResult(r);
    setShowDetails(false);
    setView("status");
    onRefresh();
  }

  async function runSync(kind: Sync) {
    setSync(kind);
    setResult(null);
    const ahead = status.ahead;
    try {
      if (kind === "fetch") await api.gitFetch(dir, prefs);
      if (kind === "pull") await api.gitPull(dir, prefs);
      if (kind === "push") await api.gitPush(dir, prefs);
      done({
        ok: true,
        text: kind === "fetch" ? t("Fetched from the remote.") : kind === "pull" ? t("Pulled.")
          : status.upstream ? (ahead === 1 ? t("Pushed 1 commit.") : t("Pushed {n} commits.", { n: ahead })) : t("Branch published on the remote."),
      });
    } catch (e) {
      done(failure(kind === "fetch" ? t("Fetch failed") : kind === "pull" ? t("Pull failed") : t("Push failed"), e));
    } finally {
      setSync(null);
    }
  }

  const head = (icon: IconName, title: React.ReactNode) => (
    <div className="git-h">
      <button className="git-back" title={t("Back to the git status (Esc)")} onClick={() => setView("status")}>
        <Icon name="chevronLeft" size={14} />{name}
      </button>
      <span className="git-bsep" />
      <Icon name={icon} size={14} />
      <span className="git-title">{title}</span>
      <button className="git-x" title={t("Close")} onClick={() => setOpen(false)}><Icon name="x" size={14} /></button>
    </div>
  );

  const busyTip = t("Wait until Claude has finished");
  const canPull = status.upstream && !!status.branch;
  const pushTip = !status.branch ? t("Not on a branch") : status.upstream
    ? t("Push: send the commits to the remote") : t("Publish the branch on the remote");

  return (
    <div className="git" ref={ref}>
      <button className={`chip git-chip${open ? " on" : ""}`} title={tip} aria-expanded={open} onClick={toggle}>
        <Icon name="branch" size={13} />
        <span className="git-name">{name}</span>
        {!status.branch && status.head && <span className="git-faint">{t("detached")}</span>}
        {clean ? <span className="git-faint git-ok"><Icon name="check" size={13} /></span> : (
          <><span className="git-sep" /><span className="git-plus">+{added}</span><span className="git-minus">−{removed}</span></>
        )}
      </button>
      {open && (
        <div className={`git-pop${view === "status" ? "" : " sub"}`} ref={keepInside} role="dialog" aria-label={t("Git status")}>
          {view === "status" && (
            <>
              <div className="git-h">
                <Icon name="branch" size={14} />
                <b>{name}</b>
                {!status.branch && status.head && <span className="git-faint">{t("detached HEAD")}</span>}
                <span className="git-tb">
                  <button className="gb" disabled={working || clean} title={working ? busyTip : clean ? t("Nothing to commit") : t("Commit the changes")}
                    onClick={() => setView("commit")}><Icon name="commit" size={14} />{t("Commit")}</button>
                  <button className="gb" disabled={working} title={working ? busyTip : t("Put the changes aside, or bring them back")}
                    onClick={() => setView("stash")}><Icon name="stash" size={14} />{t("Stash")}</button>
                  <button className="gb" disabled={working || !status.head} title={working ? busyTip : t("Switch branch or create one")}
                    onClick={() => setView("branch")}><Icon name="branch" size={14} />{t("Branch")}</button>
                  <span className="git-vsep" />
                  <button className="gb ic" disabled={!!sync} title={t("Fetch: update the counts from the remote")} onClick={() => runSync("fetch")}>
                    {sync === "fetch" ? <span className="git-spin" /> : <Icon name="refresh" size={14} />}
                  </button>
                  {canPull && (
                    <button className={`gb n${status.behind ? " hot" : " zero"}`} disabled={working || !!sync}
                      title={working ? busyTip : t("Pull: bring in the remote's commits")} onClick={() => runSync("pull")}>
                      {sync === "pull" ? <span className="git-spin" /> : <Icon name="arrowDown" size={13} />}{status.behind}
                    </button>
                  )}
                  <button className={`gb n${!status.upstream || status.ahead ? " hot" : " zero"}`} disabled={!!sync || !status.branch}
                    title={pushTip} onClick={() => runSync("push")}>
                    {sync === "push" ? <span className="git-spin" /> : <Icon name="arrowUp" size={13} />}{status.upstream ? status.ahead : ""}
                  </button>
                </span>
              </div>
              {working && <div className="git-wait"><Icon name="info" size={14} /><span>{t("Claude is working in this chat. Commit, stash, branch and pull come back when it has finished.")}</span></div>}
              {clean ? (
                <div className="git-empty"><Icon name="check" size={14} />{t("No uncommitted changes.")}</div>
              ) : (
                <>
                  <div className="git-sec"><b>{t("Not committed")}</b>· {status.files.length === 1 ? t("1 file") : t("{n} files", { n: status.files.length })}</div>
                  <div className="git-rows">{status.files.map((f) => <FileRow key={f.path} f={f} dir={dir} />)}</div>
                </>
              )}
              <div className="git-f">
                {sync ? (
                  <span className="git-res"><span className="git-spin" />{sync === "fetch" ? t("Fetching…") : sync === "pull" ? t("Pulling…") : t("Pushing…")}</span>
                ) : result ? (
                  <span className={`git-res ${result.ok ? "ok" : "err"}`}>
                    <Icon name={result.ok ? "check" : "alert"} size={14} />
                    <span>{result.text}{showDetails && result.details && <pre>{result.details}</pre>}</span>
                    {result.details && <button className="link-btn" onClick={() => setShowDetails((v) => !v)}>{showDetails ? t("Hide") : t("Details")}</button>}
                  </span>
                ) : (
                  <span className="git-last">{status.lastSubject ? t("Last commit: «{s}» · {when}", { s: status.lastSubject, when: timeAgo(status.lastTime ? status.lastTime * 1000 : null) }) : t("No commits yet")}</span>
                )}
                <button className="git-gear" title={t("Git settings of this repo")} aria-label={t("Git settings of this repo")} disabled={!defaults} onClick={() => setView("settings")}>
                  <Icon name="gear" size={15} />
                </button>
              </div>
            </>
          )}
          {view === "commit" && (
            <CommitView head={head} status={status} dir={dir} draft={draft} setDraft={setDraft} excluded={excluded} setExcluded={setExcluded}
              defaults={defaults} prefs={prefs} onSettings={() => setView("settings")}
              proposeMessage={proposeMessage} length={length} onLength={onLength} onDone={(r) => { setDraft(""); setExcluded(new Set()); done(r); }} onCancel={() => setView("status")} />
          )}
          {view === "stash" && <StashView head={head} status={status} dir={dir} hooks={stash} onChanged={onRefresh} onClose={() => setOpen(false)} />}
          {view === "branch" && <BranchView head={head} status={status} dir={dir} onDone={done} />}
          {view === "settings" && defaults && key && (
            <GitSettingsForm dir={dir} prefs={prefs}
              head={head("gear", <>{t("Git settings")} <i>· {defaults.root.split("\\").pop()}</i></>)}
              onSave={(p) => { onSavePrefs(key, p); setResult({ ok: true, text: t("Git settings saved.") }); setView("status"); }}
              onCancel={() => setView("status")} />
          )}
        </div>
      )}
    </div>
  );
}

function FileRow({ f, dir }: { f: RepoFile; dir: string }) {
  const slash = f.path.lastIndexOf("/");
  const body = (
    <>
      <span className={`chg-k ${f.status}`}>{f.status}</span>
      <span className="git-fn"><i>{f.path.slice(0, slash + 1)}</i>{f.path.slice(slash + 1)}</span>
      <Lines f={f} />
      {f.status !== "D" && <span className="git-open"><Icon name="arrowUpRight" size={14} /></span>}
    </>
  );
  return f.status === "D"
    ? <div className="git-row" title={t("Deleted file")}>{body}</div>
    : <button className="git-row" title={t("Open {file}", { file: f.path })}
        onClick={() => api.openPath(`${dir.replace(/[\\/]+$/, "")}\\${f.path.replace(/\//g, "\\")}`).catch(() => {})}>{body}</button>;
}

function Lines({ f }: { f: RepoFile }) {
  return (
    <span className="git-ln">
      {!!f.added && <span className="git-plus">+{f.added}</span>}
      {!!f.removed && <span className="git-minus">−{f.removed}</span>}
    </span>
  );
}

type Head = (icon: IconName, title: React.ReactNode) => React.ReactNode;

// ---- Commit --------------------------------------------------------------------------

function CommitView({ head, status, dir, draft, setDraft, excluded, setExcluded, defaults, prefs, onSettings, proposeMessage, length, onLength, onDone, onCancel }: {
  head: Head; status: RepoStatus; dir: string;
  draft: string; setDraft: (s: string) => void;
  excluded: Set<string>; setExcluded: (s: Set<string>) => void;
  defaults: GitDefaults | null; prefs: GitPrefs | null; onSettings: () => void;
  proposeMessage?: (paths: string[], language: string | null, length: CommitLength) => Promise<string | null>;
  length: CommitLength;
  onLength: (l: CommitLength) => void;
  onDone: (r: Result) => void;
  onCancel: () => void;
}) {
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState<"commit" | "push" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const picked = status.files.filter((f) => !excluded.has(f.path));
  const all = picked.length === status.files.length;
  // Who the commit is by: the repo's settings in the app, else git's own.
  const authorName = prefs?.authorName.trim() || defaults?.authorName || "";
  const authorEmail = prefs?.authorEmail.trim() || defaults?.authorEmail || "";
  const sign = prefs?.sign ?? defaults?.sign ?? false;
  const hasRemote = !!defaults?.remotes.length;
  const ready = picked.length > 0 && !!draft.trim() && !!authorName && !!authorEmail && !busy;

  function toggleFile(path: string) {
    const next = new Set(excluded);
    if (next.has(path)) next.delete(path); else next.add(path);
    setExcluded(next);
  }

  async function propose() {
    if (!proposeMessage) return;
    setWriting(true);
    setError(null);
    const m = await proposeMessage(commitPaths(picked), commitLanguage(prefs), length).catch(() => null);
    setWriting(false);
    if (m) setDraft(m);
    else setError(t("Claude couldn't propose a message."));
  }

  async function commit(push: boolean) {
    setBusy(push ? "push" : "commit");
    setError(null);
    try {
      const res = await api.gitCommit({
        dir, paths: commitPaths(picked), message: draft, prefs, push,
      });
      if (res.warning) onDone(failure(t("Committed {c}, but the push failed", { c: res.commit }), res.warning));
      else onDone({ ok: true, text: res.pushed ? t("Committed {c} and pushed.", { c: res.commit }) : t("Committed {c}.", { c: res.commit }) });
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      setError(explain(msg) ?? msg);
      setBusy(null);
    }
  }

  return (
    <>
      {head("commit", tn("Commit on {branch}", { branch: <i>{status.branch ?? status.head}</i> }))}
      <div className="git-sec">
        <input type="checkbox" className="git-cb" checked={all} ref={(el) => { if (el) el.indeterminate = !all && picked.length > 0; }}
          aria-label={t("All files")} onChange={() => setExcluded(all ? new Set(status.files.map((f) => f.path)) : new Set())} />
        <b>{t("Files in the commit")}</b>· {t("{n} of {m}", { n: picked.length, m: status.files.length })}
      </div>
      {(
        <div className="git-rows pick">
          {status.files.map((f) => {
            const slash = f.path.lastIndexOf("/");
            const on = !excluded.has(f.path);
            return (
              <label key={f.path} className={`git-row${on ? "" : " off"}`}>
                <input type="checkbox" className="git-cb" checked={on} onChange={() => toggleFile(f.path)} />
                <span className={`chg-k ${f.status}`}>{f.status}</span>
                <span className="git-fn"><i>{f.path.slice(0, slash + 1)}</i>{f.path.slice(slash + 1)}</span>
                <Lines f={f} />
              </label>
            );
          })}
        </div>
      )}
      <div className="git-body">
        <div className="git-lbl">
          <label htmlFor="git-msg">{t("Message")}</label>
          {proposeMessage && (
            <span className="r len-row">
              <LengthPicker value={length} onChange={onLength} />
              <button className="btn sm" disabled={writing || picked.length === 0} onClick={propose}>
                <Icon name="sparkle" size={14} />{writing ? t("Claude is writing…") : t("Propose")}
              </button>
            </span>
          )}
        </div>
        <textarea id="git-msg" className="text area" rows={4} value={draft} autoFocus
          placeholder={t("Subject, blank line, details")} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && e.ctrlKey && ready) commit(false); }} />
        {error && <p className="git-err">{error}</p>}
      </div>
      <div className="git-who">
        {defaults ? tn("Author {name}", { name: <b>{authorName || t("not set")}</b> }) : t("Reading git's configuration…")}
        {defaults && <> · {sign ? t("signed") : t("not signed")}</>}
        <button className="link-btn" onClick={onSettings}>{t("Settings")}</button>
      </div>
      <div className="git-acts">
        <button className="btn ghost" disabled={!!busy} onClick={onCancel}>{t("Cancel")}</button>
        <button className="btn" disabled={!ready} onClick={() => commit(false)}>{busy === "commit" ? t("Working…") : t("Commit")}</button>
        {hasRemote && (
          <button className="btn pri" disabled={!ready} onClick={() => commit(true)}>
            <Icon name="arrowUp" size={14} />{busy === "push" ? t("Working…") : t("Commit and push")}
          </button>
        )}
      </div>
    </>
  );
}

// ---- Stash ---------------------------------------------------------------------------

/** What the stash view needs from the app: Claude's summaries and the detail panel. */
export interface StashHooks {
  /** Stashes (by commit) Claude is summarizing now. */
  summarizing: Record<string, boolean>;
  /** Bumped when stashes change outside the popup (the detail panel). */
  version: number;
  /** Claude can write summaries here (a chat, and summaries on in Settings). */
  canSummarize: boolean;
  /** A stash was just made: `name` is what the user typed (maybe empty). */
  onStashed: (sha: string, name: string) => void;
  onOpen: (sha: string) => void;
}

function StashView({ head, status, dir, hooks, onChanged, onClose }: {
  head: Head; status: RepoStatus; dir: string; hooks?: StashHooks; onChanged: () => void; onClose: () => void;
}) {
  const [list, setList] = useState<StashEntry[] | null>(null);
  const [name, setName] = useState("");
  const [untracked, setUntracked] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newFiles = status.files.filter((f) => f.status === "A").length;
  const summarizing = hooks?.summarizing ?? {};

  const load = () => api.gitStashList(dir).then(setList, (e) => { setList([]); setError(String(e)); });
  // Reloaded when a summary arrives or the panel changes the stashes.
  const doneKey = Object.keys(summarizing).filter((k) => summarizing[k]).join(",");
  useEffect(() => { load(); }, [dir, hooks?.version, doneKey]);

  async function stash() {
    if (busy || status.files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const sha = await api.gitStashPush(dir, name, untracked && newFiles > 0);
      hooks?.onStashed(sha, name.trim());
      setName("");
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      setError(explain(msg) ?? msg);
    }
    setBusy(false);
    onChanged();
    load();
  }

  const n = status.files.length;
  return (
    <>
      {head("stash", t("Stash"))}
      <div className="git-sec"><b>{t("Put aside")}</b>· {n === 1 ? t("1 file") : t("{n} files", { n })}</div>
      {n > 0 && (
        <div className="git-rows pick">
          {status.files.map((f) => (
            <div key={f.path} className={f.status === "A" && !untracked ? "git-skip" : undefined}
              title={f.status === "A" && !untracked ? t("Stays in the folder: new files aren't included") : undefined}>
              <FileRow f={f} dir={dir} />
            </div>
          ))}
        </div>
      )}
      <div className="git-body">
        <input className="text" value={name} aria-label={t("Stash name")} disabled={n === 0} autoFocus
          placeholder={hooks?.canSummarize ? t("Name (optional: Claude proposes one)") : t("Name (optional)")}
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && stash()} />
        {newFiles > 0 && (
          <label className="git-chk"><input type="checkbox" checked={untracked} onChange={(e) => setUntracked(e.target.checked)} />
            {t("Include the new files ({n})", { n: newFiles })}</label>
        )}
        <div className="git-line">
          <button className="btn pri" disabled={n === 0 || busy} onClick={stash}>
            <Icon name="stash" size={14} />{busy ? t("Working…") : n === 1 ? t("Stash 1 file") : t("Stash {n} files", { n })}
          </button>
          <span className="hint">{n === 0 ? t("Nothing to put aside.") : hooks?.canSummarize ? t("Claude writes the summary afterwards, without making you wait.") : t("The folder goes back to the last commit; you find the changes below.")}</span>
        </div>
        {error && <p className="git-err">{error}</p>}
      </div>
      <div className="git-sec"><b>{t("Put aside earlier")}</b>· {list?.length ?? "…"}</div>
      <div className="git-rows">
        {list?.length === 0 && <div className="git-none">{t("No stashes.")}</div>}
        {list?.map((s) => (
          <button key={s.sha} className="git-stash" title={t("Open the stash's detail")} onClick={() => { hooks?.onOpen(s.sha); onClose(); }}>
            <span className="tx">
              <span className="nm">{s.note?.title || s.message}</span>
              {summarizing[s.sha] ? (
                <span className="sm"><span className="git-spin" />{t("Claude is writing the summary…")}</span>
              ) : s.note?.summary ? (
                <span className="sm">{s.note.summary}</span>
              ) : null}
              <span className="mt">{s.branch && `${s.branch} · `}{timeAgo(s.time * 1000)} · {s.files === 1 ? t("1 file") : t("{n} files", { n: s.files })}</span>
            </span>
            <span className="go"><Icon name="chevronRight" size={14} /></span>
          </button>
        ))}
      </div>
    </>
  );
}
// ---- Branch --------------------------------------------------------------------------

function Match({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark>{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
}

function BranchView({ head, status, dir, onDone }: { head: Head; status: RepoStatus; dir: string; onDone: (r: Result) => void }) {
  const [list, setList] = useState<BranchEntry[] | null>(null);
  const [q, setQ] = useState("");
  const [type, setType] = useState("feature/");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { api.gitBranches(dir).then(setList, (e) => { setList([]); setError(String(e)); }); }, [dir]);

  const query = q.trim();
  const shown = useMemo(() => (list ?? []).filter((b) => !query || b.name.toLowerCase().includes(query.toLowerCase())), [list, query]);
  const local = shown.filter((b) => !b.remote);
  const remote = shown.filter((b) => b.remote);
  const newName = `${type}${query.split("/").map((p) => slug(p)).filter(Boolean).join("/")}`;
  const canCreate = !!query && !(list ?? []).some((b) => b.name === query || b.name === newName);

  async function go(name: string, create: boolean, remoteName: string | null) {
    setBusy(true);
    setError(null);
    try {
      await api.gitSwitch(dir, name, create, remoteName);
      onDone({ ok: true, text: create ? t("Created {b}: you're on it now.", { b: name }) : t("You're on {b} now.", { b: name }) });
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      setError(explain(msg) ?? (/stash/i.test(msg) || /overwritten/i.test(msg) ? t("Your uncommitted changes can't follow: stash them first.") : msg));
      setBusy(false);
    }
  }

  function enter() {
    if (busy) return;
    if (canCreate && local.length + remote.length === 0) go(newName, true, null);
    else if (local.length + remote.length === 1) {
      const b = local[0] ?? remote[0];
      if (!b.current) go(b.name, false, b.remote);
    }
  }

  const row = (b: BranchEntry) => (
    <button key={`${b.remote ?? ""}/${b.name}`} className={`git-br${b.current ? " cur" : ""}`} disabled={busy || b.current}
      title={b.current ? t("The current branch") : b.remote ? t("Create a local branch tracking {r}/{b}", { r: b.remote, b: b.name }) : t("Switch to {b}", { b: b.name })}
      onClick={() => go(b.name, false, b.remote)}>
      <Icon name={b.remote ? "cloud" : "branch"} size={14} />
      <span className="bn"><Match text={b.name} q={query} /></span>
      {b.current ? <span className="cur-ic"><Icon name="check" size={14} /></span> : <span className="when">{timeAgo(b.time * 1000)}</span>}
    </button>
  );

  return (
    <>
      {head("branch", t("Branch"))}
      <div className="git-body tight">
        <div className="git-search">
          <Icon name="search" size={14} />
          <input value={q} placeholder={t("Search or create a branch")} aria-label={t("Search or create a branch")} autoFocus
            onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && enter()} />
        </div>
      </div>
      <div className="git-brs">
        {list === null && <div className="git-none">{t("Loading…")}</div>}
        {local.length > 0 && <><div className="git-sec"><b>{t("Local")}</b></div><div className="git-rows">{local.map(row)}</div></>}
        {remote.length > 0 && <><div className="git-sec"><b>{t("Only on the remote")}</b></div><div className="git-rows">{remote.map(row)}</div></>}
        {list !== null && shown.length === 0 && !canCreate && <div className="git-none">{t("No branches.")}</div>}
      </div>
      {canCreate && (
        <div className="git-create">
          <Icon name="plus" size={14} />{t("Create")}
          <select className="text select" value={type} onChange={(e) => setType(e.target.value)} aria-label={t("Branch type")}>
            {TYPES.map((x) => <option key={x} value={x}>{x || t("no prefix")}</option>)}
          </select>
          <code>{newName.slice(type.length) || "…"}</code>
          <span className="from">{t("from {b}", { b: status.branch ?? status.head ?? "HEAD" })}</span>
          <button className="btn sm pri" disabled={busy || newName === type} onClick={() => go(newName, true, null)}>{t("Create and switch")}</button>
        </div>
      )}
      {error && <div className="git-body"><p className="git-err">{error}</p></div>}
      {status.files.length > 0 && (
        <div className="git-f">{status.files.length === 1 ? t("The uncommitted change follows you to the branch you pick.") : t("The {n} uncommitted changes follow you to the branch you pick.", { n: status.files.length })}</div>
      )}
    </>
  );
}
