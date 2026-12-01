// Git settings of a repo, or of a sandbox, kept by the app: author, signing,
// SSH key, remote and the language of the commit messages Claude proposes.
// Each one starts from "as git", and shows what git would use on its own.
// They are passed to the git commands the app runs (git -c, GIT_SSH_COMMAND):
// the repo's .git/config and the global configuration never change.
import { ReactNode, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Icon } from "./icons";
import { Dialog } from "./ui";
import { api, type GitDefaults } from "./api";
import { GIT_PREFS_DEFAULT, type CommitLength, type GitPrefs } from "./model";
import { t } from "./i18n";

const PICK = "\u0000pick";

/** git's error from the connection test, in words, for the cases that happen often. */
export function explainRemote(err: string, key: string | null): string | null {
  const keyName = key ? key.split(/[\\/]/).pop() : null;
  if (/publickey|public key authentication failed/i.test(err)) {
    return keyName
      ? t("The remote refused the key {key}: add {key}.pub to your SSH keys on the server, or pick another key.", { key: keyName })
      : t("The remote refused the SSH keys ssh tried on its own: pick the key registered on the server.");
  }
  if (/host key verification failed/i.test(err)) return t("The server's identity changed or can't be checked (known_hosts).");
  if (/could not resolve hostname|connection timed out|no answer from the remote/i.test(err)) return t("The server can't be reached: check the address and your network.");
  if (/passphrase|bad permissions|load key/i.test(err)) return t("ssh can't use this key without a passphrase: load it into ssh-agent (ssh-add), or pick another key.");
  if (/authentication failed|could not read username|403/i.test(err)) return t("The remote refused the credentials: sign in again with git's credential manager.");
  return null;
}

/** S / M / L next to "Propose": how long the next message Claude proposes is. */
export function LengthPicker({ value, onChange }: { value: CommitLength; onChange: (l: CommitLength) => void }) {
  const tips: Record<CommitLength, string> = {
    S: t("S · Short: the subject only"),
    M: t("M · Medium: subject and a short body"),
    L: t("L · Long: subject and a detailed body"),
  };
  return (
    <span className="len-pick" role="radiogroup" aria-label={t("Length of the proposed message")}>
      {(["S", "M", "L"] as const).map((l) => (
        <button key={l} type="button" role="radio" aria-checked={value === l} className={value === l ? "on" : ""}
          title={tips[l]} onClick={() => onChange(l)}>{l}</button>
      ))}
    </span>
  );
}

/** The form, without its frame: used in the git chip's popup and in the sandbox's dialog. */
export function GitSettingsForm({ dir, prefs, head, onSave, onCancel }: {
  /** A folder of the repo: git's defaults and the connection test are read there. */
  dir: string;
  prefs: GitPrefs | null;
  head?: ReactNode;
  onSave: (p: GitPrefs) => void;
  onCancel: () => void;
}) {
  const [git, setGit] = useState<GitDefaults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [p, setP] = useState<GitPrefs>({ ...GIT_PREFS_DEFAULT, ...(prefs ?? {}) });
  const [test, setTest] = useState<{ busy: boolean; ok?: boolean; text?: string; details?: string }>({ busy: false });

  useEffect(() => { api.gitDefaults(dir).then(setGit, (e) => setError(String(e))); }, [dir]);

  const set = (patch: Partial<GitPrefs>) => { setP((x) => ({ ...x, ...patch })); setTest({ busy: false }); };
  const start = { ...GIT_PREFS_DEFAULT, ...(prefs ?? {}) };
  const dirty = JSON.stringify(p) !== JSON.stringify(start);
  const keys = git?.keys ?? [];
  const customKey = p.sshKey && !keys.some((k) => k.path.toLowerCase() === p.sshKey!.toLowerCase()) ? p.sshKey : null;
  const defaultRemote = git?.remotes.find((r) => r.name === "origin")?.name ?? git?.remotes[0]?.name ?? null;
  const source = git?.authorSource === "local" ? t("this repo's config") : git?.authorSource === "global" ? t("the global config") : git?.authorSource ?? null;

  async function pickKey(value: string) {
    if (value !== PICK) return set({ sshKey: value || null });
    const file = await open({ multiple: false, directory: false, title: t("Pick a private SSH key") }).catch(() => null);
    if (typeof file === "string") set({ sshKey: file });
  }

  async function runTest() {
    setTest({ busy: true });
    try {
      const n = await api.gitTestRemote(dir, p);
      setTest({ busy: false, ok: true, text: n === 1 ? t("Connection works: the remote answers (1 branch).") : t("Connection works: the remote answers ({n} branches).", { n }) });
    } catch (e) {
      const details = String(e).replace(/^Error:\s*/, "").trim();
      setTest({ busy: false, ok: false, text: explainRemote(details, p.sshKey) ?? details.split("\n")[0], details });
    }
  }

  const seg = <T extends string>(value: T, options: [T, string][], onPick: (v: T) => void) => (
    <div className="gs-seg" role="radiogroup">
      {options.map(([v, label]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? "on" : ""} onClick={() => onPick(v)}>{label}</button>
      ))}
    </div>
  );

  return (
    <>
      {head}
      <div className="gs">
        {error && <p className="git-err">{error}</p>}
        <div className="gs-f">
          <span className="gs-k">{t("Author")}</span>
          <div className="gs-v">
            <div className="gs-two">
              <input className="text" value={p.authorName} placeholder={git?.authorName || t("Name")} aria-label={t("Name")} onChange={(e) => set({ authorName: e.target.value })} />
              <input className="text" value={p.authorEmail} placeholder={git?.authorEmail || t("Email")} aria-label={t("Email")} onChange={(e) => set({ authorEmail: e.target.value })} />
            </div>
            <span className="gs-src">
              {git?.authorName || git?.authorEmail
                ? source ? t("Empty: as git, {who} from {source}.", { who: `${git.authorName} <${git.authorEmail}>`, source }) : t("Empty: as git, {who}.", { who: `${git.authorName} <${git.authorEmail}>` })
                : git ? t("Git has no author set: write one here.") : t("Reading git's configuration…")}
            </span>
          </div>
        </div>
        <div className="gs-f">
          <span className="gs-k">{t("Commit signing")}</span>
          <div className="gs-v">
            {seg(p.sign === null ? "git" : p.sign ? "yes" : "no", [["git", t("As git")], ["yes", t("Yes")], ["no", t("No")]],
              (v) => set({ sign: v === "git" ? null : v === "yes" }))}
            <span className="gs-src">{git ? (git.sign ? t("As git: signed (commit.gpgsign).") : t("As git: not signed.")) : ""}</span>
          </div>
        </div>
        <div className="gs-f">
          <span className="gs-k">{t("SSH key")}</span>
          <div className="gs-v">
            <div className="gs-row">
              <select className="text select" value={p.sshKey ?? ""} aria-label={t("SSH key")} onChange={(e) => pickKey(e.target.value)}>
                <option value="">{t("As git (automatic)")}</option>
                {keys.map((k) => <option key={k.path} value={k.path}>{[k.name, k.kind, k.comment].filter(Boolean).join(" · ")}</option>)}
                {customKey && <option value={customKey}>{customKey}</option>}
                <option value={PICK}>{t("Choose a file…")}</option>
              </select>
              <button className="btn" type="button" disabled={test.busy || !git?.remotes.length} onClick={runTest}
                title={git?.remotes.length ? t("Try the remote with these settings, saved or not") : t("The repository has no remote.")}>
                {test.busy ? <span className="git-spin" /> : <Icon name="refresh" size={14} />}{t("Test connection")}
              </button>
            </div>
            {test.text ? (
              <div className={`gs-res ${test.ok ? "ok" : "err"}`}>
                <Icon name={test.ok ? "check" : "alert"} size={14} />
                <span>{test.text}{!test.ok && test.details && test.details !== test.text && <pre>{test.details}</pre>}</span>
              </div>
            ) : (
              <span className="gs-src">{t("Only for SSH remotes. \"As git\" lets ssh choose (id_rsa, id_ed25519… or ~/.ssh/config).")}</span>
            )}
          </div>
        </div>
        <div className="gs-f">
          <span className="gs-k">{t("Remote")}</span>
          <div className="gs-v">
            <select className="text select" value={p.remote ?? ""} aria-label={t("Remote")} disabled={!git?.remotes.length} onChange={(e) => set({ remote: e.target.value || null })}>
              <option value="">{defaultRemote ? t("As git ({remote})", { remote: defaultRemote }) : t("none")}</option>
              {git?.remotes.map((r) => <option key={r.name} value={r.name}>{r.name} · {r.url}</option>)}
            </select>
            <span className="gs-src">{t("For pushing a branch without an upstream, fetching, and the connection test.")}</span>
          </div>
        </div>
        <div className="gs-f">
          <span className="gs-k">{t("Commit message")}</span>
          <div className="gs-v">
            {seg(p.commitLang, [["recent", t("As the recent commits")], ["it", t("Italian")], ["en", t("English")]], (v) => set({ commitLang: v }))}
            <span className="gs-src">{t("The language of the message Claude proposes.")}</span>
          </div>
        </div>
      </div>
      <div className="git-acts">
        {dirty && <span className="gs-dirty"><b>●</b> {t("Unsaved changes")}</span>}
        <button className="btn ghost" onClick={onCancel}>{t("Cancel")}</button>
        <button className="btn pri" disabled={!dirty} onClick={() => onSave(p)}>{t("Save")}</button>
      </div>
    </>
  );
}

/** The same settings for a sandbox, in a dialog of their own. */
export function GitSettingsDialog({ dir, prefs, name, onSave, onClose }: {
  dir: string; prefs: GitPrefs | null; name: string; onSave: (p: GitPrefs) => void; onClose: () => void;
}) {
  return (
    <Dialog title={t("Git settings · sandbox «{name}»", { name })} width={580} onClose={onClose}
      lead={t("This sandbox's own settings: copied from the repo's when it was detached, then separate.")}>
      <div className="gs-dlg">
        <GitSettingsForm dir={dir} prefs={prefs} onSave={(p) => { onSave(p); onClose(); }} onCancel={onClose} />
      </div>
    </Dialog>
  );
}
