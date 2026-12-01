// The chat's header: its name (renamed in place), the folders and git chips,
// usage, and the chat's actions (sandbox, terminal, new chat, menu).
import { useRef, useState } from "react";
import { AccountLimits, ContextLine, GitState, api } from "./api";
import { FolderChip } from "./FolderChip";
import { GitChip, GitUntrustedChip, type StashHooks } from "./GitChip";
import { t } from "./i18n";
import { Icon } from "./icons";
import type { CommitLength, Context, GitPrefs } from "./model";
import { Menu } from "./ui";
import { ChatRef, UsageDonut } from "./Usage";

export function ChatHeader({ ctx, working, waiting, archiving, limits, line, chatRef, onUsage, onRename, onNewChat, onHistory, historyCount, onEdit, onDelete, shellOpen, shellHint, onToggleShell, shellCount, repo, repoDir, onRepoRefresh, proposeGit, commitLength, onCommitLength, gitPrefs, onSaveGitPrefs, stash, onDetach, onOpenFolder, sandboxCount, onSandboxes, changesCount, changesOpen, onToggleChanges }: {
  ctx: Context; working: boolean; waiting: boolean; archiving: boolean; limits: AccountLimits | null; line: ContextLine | null; chatRef: ChatRef | null; onUsage: () => void;
  onRename: (name: string) => void; onNewChat: () => void; onHistory: () => void; historyCount: number; onEdit: () => void; onDelete: () => void;
  shellOpen: boolean; shellHint: string; onToggleShell: () => void; shellCount: number;
  repo: GitState | null; repoDir: string; onRepoRefresh: () => void; proposeGit?: (paths: string[], language: string | null, length: CommitLength) => Promise<string | null>; stash: StashHooks;
  commitLength: CommitLength; onCommitLength: (l: CommitLength) => void;
  gitPrefs: Record<string, GitPrefs>; onSaveGitPrefs: (key: string, p: GitPrefs) => void;
  onDetach: () => void; onOpenFolder: () => void; sandboxCount: number; onSandboxes: () => void;
  changesCount: number; changesOpen: boolean; onToggleChanges: () => void;
}) {
  const sbx = ctx.sandbox;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const title = ctx.chat?.name ?? ctx.name;

  // Escape cancels: the blur that may follow must not save the draft.
  const cancelled = useRef(false);
  function commit() {
    if (!cancelled.current && draft.trim()) onRename(draft.trim());
    cancelled.current = false;
    setEditing(false);
  }

  return (
    <div className="chat-head">
      {editing ? (
        <input className="name-input" autoFocus value={draft} onChange={(e) => setDraft(e.target.value)}
          onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { cancelled.current = true; setEditing(false); } }} />
      ) : (
        <>
          <h1>{title}</h1>
          <button className="icon-btn" title={t("Rename chat")} onClick={() => { cancelled.current = false; setDraft(title); setEditing(true); }}><Icon name="pen" size={14} /></button>
        </>
      )}
      {sbx && (
        <button className="chip sbx" title={t("Open the folder: {path}", { path: sbx.root })} onClick={() => api.openFolder(sbx.root)}>
          <Icon name="box" size={13} />{t("Sandbox · from {chat}", { chat: sbx.origin })}
        </button>
      )}
      {!sbx && ctx.folders.length > 0 && (
        <>
          <FolderChip folders={ctx.folders.map((f) => f.path)} working={ctx.workingIndex} />
          {repo?.repo && <GitChip key={repoDir} status={repo.repo} dir={repoDir} onRefresh={onRepoRefresh} working={working} proposeMessage={proposeGit} length={commitLength} onLength={onCommitLength} stash={stash} prefs={gitPrefs} onSavePrefs={onSaveGitPrefs} />}
          {repo?.untrusted && <GitUntrustedChip path={repo.untrusted} onTrusted={onRepoRefresh} />}
        </>
      )}
      <div className="right">
        {archiving && <span className="why">{t("Saving the previous chat to the history…")}</span>}
        {waiting && <span className="why waiting-label"><span className="dot waiting" />{t("Claude is waiting for your answer")}</span>}
        <UsageDonut limits={limits} line={line} chat={chatRef} onOpenUsage={onUsage} />
        {!sbx && (
          <button className="btn icon" disabled={!ctx.chat} title={t("Detach into a Sandbox")} aria-label={t("Detach into a Sandbox")} onClick={onDetach}><Icon name="detach" /></button>
        )}
        {sbx && (
          <button className={`btn icon has-badge${changesOpen ? " on" : ""}`} title={t("What was done here")} aria-pressed={changesOpen} onClick={onToggleChanges}>
            <Icon name="changes" />{changesCount > 0 && <span className="badge">{changesCount}</span>}
          </button>
        )}
        <button className={`btn icon has-badge${shellOpen ? " on" : ""}`} aria-pressed={shellOpen} onClick={onToggleShell}
          title={shellCount > 0 ? `${t("Terminal")} (${shellHint}) · ${t("Open terminals: {n}", { n: shellCount })}` : `${t("Terminal")} (${shellHint})`}>
          <Icon name="terminal" />{shellCount > 0 && <span className="badge shells">{shellCount}</span>}
        </button>
        {!sbx && (
          <button className="btn pri icon" disabled={working} title={working ? t("Available when Claude is done") : t("New chat")} aria-label={t("New chat")} onClick={onNewChat}><Icon name="plus" /></button>
        )}
        <Menu items={sbx ? [
          { label: t("Open folder"), icon: "folder", onClick: onOpenFolder },
          { label: t("Throw away the sandbox…"), icon: "trash", danger: true, onClick: onDelete },
        ] : [
          { label: t("Past chats ({n})", { n: historyCount }), icon: "clock", onClick: onHistory },
          { label: t("Sandboxes ({n})", { n: sandboxCount }), icon: "box", onClick: onSandboxes },
          { label: t("Edit context"), icon: "pen", onClick: onEdit },
          { label: t("Delete context"), icon: "trash", danger: true, onClick: onDelete },
        ]} />
      </div>
    </div>
  );
}
