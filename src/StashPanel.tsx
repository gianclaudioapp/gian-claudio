// A stash's detail, beside the chat (like a sandbox's "What was done here"):
// title, where it was made, Claude's summary, the files and their diff, and
// Apply / Pop / Delete.
import { useEffect, useMemo, useState } from "react";
import { api, type StashEntry, type StashFile } from "./api";
import { Icon, type IconName } from "./icons";
import { Confirm } from "./ui";
import { diffOnCtrlRight, joinPath, openFile } from "./files";
import { t } from "./i18n";
import { timeAgo } from "./model";

interface Props {
  dir: string;
  sha: string;
  /** Claude is writing this stash's summary. */
  summarizing: boolean;
  /** Claude can write summaries here. */
  canSummarize: boolean;
  /** Bumped when stashes change elsewhere, or a summary arrives. */
  version: number;
  onSummarize: (title: string | null) => void;
  /** The stashes or the folder changed: refresh the git chip. */
  onChanged: () => void;
  onClose: () => void;
}

const GROUPS: { status: StashFile["status"]; label: () => string }[] = [
  { status: "A", label: () => t("New") },
  { status: "M", label: () => t("Modified") },
  { status: "D", label: () => t("Deleted") },
];

function splitPath(p: string): [string, string] {
  const i = p.lastIndexOf("/");
  return i < 0 ? ["", p] : [p.slice(0, i + 1), p.slice(i + 1)];
}

export function StashPanel({ dir, sha, summarizing, canSummarize, version, onSummarize, onChanged, onClose }: Props) {
  const [entry, setEntry] = useState<StashEntry | null | undefined>(undefined);
  const [files, setFiles] = useState<StashFile[] | undefined>(undefined);
  const [picked, setPicked] = useState<string | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const [busy, setBusy] = useState<"apply" | "pop" | "drop" | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDrop, setConfirmDrop] = useState(false);

  useEffect(() => {
    let alive = true;
    api.gitStashList(dir).then((l) => alive && setEntry(l.find((s) => s.sha === sha) ?? null), () => alive && setEntry(null));
    return () => { alive = false; };
  }, [dir, sha, version, summarizing]);

  useEffect(() => {
    let alive = true;
    setFiles(undefined);
    setPicked(null);
    setResult(null);
    api.gitStashFiles(dir, sha).then((f) => alive && setFiles(f), () => alive && setFiles([]));
    return () => { alive = false; };
  }, [dir, sha]);

  const shownFile = files?.find((f) => f.path === picked) ?? files?.[0] ?? null;
  useEffect(() => {
    if (!shownFile) return setDiff(null);
    let alive = true;
    api.gitStashDiff(dir, sha, shownFile.path, shownFile.untracked).then((d) => alive && setDiff(d), () => alive && setDiff(""));
    return () => { alive = false; };
  }, [dir, sha, shownFile?.path, shownFile?.untracked]);

  const diffLines = useMemo(
    () => (diff ?? "").split("\n").filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity|\\ No newline)/.test(l)).slice(0, 800),
    [diff],
  );

  async function act(action: "apply" | "pop" | "drop") {
    if (!entry) return;
    setBusy(action);
    setResult(null);
    try {
      await api.gitStashDo(dir, entry.index, sha, action);
      onChanged();
      if (action === "apply") setResult({ ok: true, text: t("Applied: the changes are back in the folder, and the stash stays.") });
      else onClose();
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      setResult({
        ok: false,
        text: /would be overwritten|already exists/i.test(msg) ? t("Git can't put the changes back over the ones in the folder: commit or stash those first.")
          : /conflict/i.test(msg) ? t("Applied with conflicts: open the files marked by git and fix them.") : msg,
      });
      if (/conflict/i.test(msg)) onChanged();
    }
    setBusy(null);
  }

  const count = files?.length ?? 0;
  const note = entry?.note ?? null;
  const option = (icon: IconName, title: string, text: string, button: React.ReactNode) => (
    <div className="chg-opt">
      <span className="chg-oi"><Icon name={icon} /></span>
      <span className="chg-ot"><b>{title}</b><span>{text}</span></span>
      {button}
    </div>
  );

  return (
    <aside className="chg" aria-label={t("Stash")}>
      <div className="chg-h">
        <h3 className="stp-h"><Icon name="stash" size={15} />{t("Stash")}</h3>
        {files && <span className="pill">{count === 1 ? t("1 file") : t("{n} files", { n: count })}</span>}
        <span className="chg-sp" />
        <button className="icon-btn" title={t("Close")} onClick={onClose}><Icon name="x" /></button>
      </div>

      {entry === undefined && <p className="chg-note">{t("Loading…")}</p>}
      {entry === null && <p className="chg-note">{t("This stash isn't there anymore.")}</p>}

      {entry && (
        <>
          <div className="stp-title">
            <b>{note?.title || entry.message}</b>
            <span>
              {entry.branch && <>{t("from")} <code>{entry.branch}</code> · </>}
              {entry.base && <>{t("on «{s}»", { s: entry.base })} · </>}
              {timeAgo(entry.time * 1000)}
            </span>
          </div>

          <div className="chg-sum">
            <div className="chg-meta">
              <Icon name="sparkle" size={13} />
              {summarizing ? t("Claude is writing the summary…")
                : note?.summary ? t("Claude's summary · {time}", { time: new Date(note.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) })
                : canSummarize ? t("No summary yet") : t("No summary: summaries are off, or there's no chat here")}
              {canSummarize && (
                <button className="chg-link" disabled={summarizing} onClick={() => onSummarize(note?.title ?? null)}>
                  <Icon name="refresh" size={13} />{note?.summary ? t("Update") : t("Write it")}
                </button>
              )}
            </div>
            {note?.summary && <p>{note.summary}</p>}
          </div>

          {files === undefined && <p className="chg-note">{t("Loading…")}</p>}
          {count > 0 && (
            <div className="chg-files">
              {GROUPS.map(({ status, label }) => {
                const list = files!.filter((f) => f.status === status);
                if (!list.length) return null;
                return (
                  <div key={status}>
                    <div className="chg-grp">{label()} · {list.length}</div>
                    {list.map((f) => {
                      const [d, n] = splitPath(f.path);
                      return (
                        <button key={f.path} className={`chg-file${f.path === shownFile?.path ? " on" : ""}`} onClick={() => setPicked(f.path)} title={f.path}
                          onContextMenu={(e) => f.status !== "D" && diffOnCtrlRight(e, joinPath(dir, f.path), { stash: { sha, untracked: f.untracked } })}>
                          <span className={`chg-k ${status}`}>{status}</span>
                          <span className="chg-path"><i>{d}</i>{n}</span>
                          <span className="chg-n">
                            {f.added ? <span className="a">+{f.added}</span> : null}
                            {f.removed ? <span className="r">−{f.removed}</span> : null}
                            {f.added === null && <span>{t("binary")}</span>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}

          {count > 0 && (
            <div className="chg-diff">
              {shownFile && shownFile.status !== "D" && (
                <div className="chg-diff-h">
                  <span>{shownFile.path}</span>
                  <button className="btn sm icon" title={t("Differences between the stash and the folder (Ctrl+right click on a file)")}
                    onClick={() => openFile(joinPath(dir, shownFile.path), { diff: true, stash: { sha, untracked: shownFile.untracked } })}>
                    <Icon name="diff" size={13} />
                  </button>
                  <button className="btn sm" title={t("Open the file as it is now in the folder")} onClick={() => openFile(joinPath(dir, shownFile.path))}>
                    <Icon name="arrowUpRight" size={13} />{t("Open file")}
                  </button>
                </div>
              )}
              {shownFile && diff === "" && <p className="chg-note">{t("No preview for this file.")}</p>}
              {diffLines.map((l, i) => (
                <div key={i} className={l.startsWith("@@") ? "hh" : l.startsWith("+") ? "ad" : l.startsWith("-") ? "rm" : ""}>{l || " "}</div>
              ))}
            </div>
          )}

          <div className="chg-opts">
            {option("download", t("Apply"), t("Puts the changes back in the folder and keeps the stash."),
              <button className="btn" disabled={!!busy} onClick={() => act("apply")}>{busy === "apply" ? t("Working…") : t("Apply")}</button>)}
            {option("arrowUp", t("Pop"), t("Puts the changes back and removes the stash from the list."),
              <button className="btn pri" disabled={!!busy} onClick={() => act("pop")}>{busy === "pop" ? t("Working…") : t("Pop")}</button>)}
            {option("trash", t("Delete"), t("Throws the stash and its summary away."),
              <button className="btn stp-del" disabled={!!busy} onClick={() => setConfirmDrop(true)}>{t("Delete…")}</button>)}
            {result && <p className={result.ok ? "chg-ok" : "chg-warn"}>{result.text}</p>}
          </div>
        </>
      )}

      {confirmDrop && (
        <Confirm title={t("Delete this stash?")} text={t("Its changes are lost for good, together with Claude's summary.")}
          confirmLabel={t("Delete")} danger onConfirm={() => { setConfirmDrop(false); act("drop"); }} onClose={() => setConfirmDrop(false)} />
      )}
    </aside>
  );
}
