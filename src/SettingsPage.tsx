import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { isBeta } from "./updates";
import { api } from "./api";
import type { AppUpdateState } from "./updates";
import { Icon, type IconName } from "./icons";
import { LANGUAGES, LangSetting, t } from "./i18n";
import { ACCENTS, CommitLength, Settings, SummaryModel, TERMINAL_SCALE_MAX, TERMINAL_SCALE_MIN, isNewerVersion, terminalFontSize, versionNumber } from "./model";
import { opensInApp } from "./files";
import { PLAIN_TEXT, displayName, type FormatChoice } from "./formats";
import { Menu } from "./ui";
import { SHORTCUTS, conflictOf, defaultKey, eventCombo, keyOf, keyParts, setGlobalKey, setRecording, usable, type ShortcutArea } from "./shortcuts";

interface Props {
  settings: Settings;
  dataDir: string;
  claudeVersion: string | null | undefined;
  claudeLatest: string | null | undefined;
  onChange: (s: Settings) => void;
  onRecheck: () => void;
  onInstall: () => void;
  onUpdate: () => void;
  /** Version of Gian Claudio, and the state of its own update check. */
  appVersion: string | null;
  appUpdate: AppUpdateState;
  onCheckAppUpdate: () => void;
  onInstallAppUpdate: () => void;
}

type GroupId = "look" | "window" | "chat" | "files" | "git" | "keys" | "updates" | "data";
const GROUPS: { id: GroupId; icon: IconName; label: () => string }[] = [
  { id: "look", icon: "palette", label: () => t("Appearance") },
  { id: "window", icon: "window", label: () => t("Window") },
  { id: "chat", icon: "chat", label: () => t("Chats and terminal") },
  { id: "files", icon: "code", label: () => t("Editor and files") },
  { id: "git", icon: "branch", label: () => t("Git") },
  { id: "keys", icon: "keyboard", label: () => t("Shortcuts") },
  { id: "updates", icon: "download", label: () => t("Updates") },
  { id: "data", icon: "database", label: () => t("Data") },
];

/** One setting: where it is, its title and description (searched), and its control. */
interface Row { group: GroupId; key: string; title: string; desc?: string; find?: string; wide?: boolean; control: ReactNode }

const DEV = import.meta.env.DEV;

export function SettingsPage({ settings, dataDir, claudeVersion, claudeLatest, onChange, onRecheck, onInstall, onUpdate, appVersion, appUpdate, onCheckAppUpdate, onInstallAppUpdate }: Props) {
  const [checking, setChecking] = useState(false);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autostartErr, setAutostartErr] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [current, setCurrent] = useState<GroupId>("look");
  const body = useRef<HTMLDivElement>(null);
  const findBox = useRef<HTMLInputElement>(null);
  useEffect(() => setChecking(false), [claudeVersion, claudeLatest]);
  const busy = claudeVersion === undefined || claudeLatest === undefined || checking;
  const outdated = !busy && isNewerVersion(claudeVersion, claudeLatest);
  useEffect(() => {
    api.autostartGet().then(setAutostart);
  }, []);
  // Ctrl+F: the search.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.code === "KeyF") { e.preventDefault(); findBox.current?.focus(); findBox.current?.select(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const set = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });
  const q = query.trim().toLowerCase();
  /** The text, with what is searched marked. */
  const hl = (text: string): ReactNode => {
    if (!q) return text;
    const out: ReactNode[] = [];
    const low = text.toLowerCase();
    let at = 0;
    for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, at)) {
      out.push(text.slice(at, i), <mark key={i}>{text.slice(i, i + q.length)}</mark>);
      at = i + q.length;
    }
    out.push(text.slice(at));
    return out;
  };

  async function toggleAutostart(on: boolean) {
    setAutostartErr(null);
    try {
      await api.autostartSet(on);
      setAutostart(on);
    } catch (e) {
      setAutostartErr(String(e));
    }
  }

  // Built during render so the labels follow the current language.
  const models: { id: SummaryModel; label: string; desc: string }[] = [
    { id: "sonnet", label: "Sonnet", desc: t("Accurate summaries. Recommended.") },
    { id: "haiku", label: "Haiku", desc: t("Faster and cheaper, less precise.") },
    { id: "off", label: t("Off"), desc: t("Past chats are saved without a summary.") },
  ];
  const accentName = ACCENTS.find((a) => a.color === settings.accent)?.name;
  const languages: { id: LangSetting; name: string }[] = [{ id: "system", name: t("System") }, ...LANGUAGES];
  const panel = settings.shellPanel ?? { side: "bottom" as const, size: 260 };
  const lengths: { id: CommitLength; tip: string }[] = [
    { id: "S", tip: t("Short: the title only") },
    { id: "M", tip: t("Medium: a title and a few lines") },
    { id: "L", tip: t("Long: a title and a detailed description") },
  ];
  const length = settings.commitLength ?? "M";

  const rows: Row[] = [
    {
      group: "look", key: "lang", title: t("Language"), desc: t("The interface language. System follows Windows, and falls back to English."),
      control: <Seg label={t("Language")} items={languages.map((l) => ({ id: l.id, label: l.name }))} value={settings.language} onPick={(language) => set({ language })} />,
    },
    {
      group: "look", key: "theme", title: t("Theme"), desc: t("You can also switch it from the button next to Settings, bottom left."),
      control: <Seg label={t("Theme")} items={[{ id: "light", label: t("Light"), icon: "sun" }, { id: "dark", label: t("Dark"), icon: "moon" }]} value={settings.theme} onPick={(theme) => set({ theme })} />,
    },
    {
      group: "look", key: "accent", title: t("Accent color"), desc: t("Used for the logo, the main buttons and the active tab."),
      control: (
        <>
          <div className="swatches" role="radiogroup" aria-label={t("Accent color")}>
            {ACCENTS.map((a) => (
              <button key={a.color} role="radio" aria-checked={settings.accent === a.color} title={t(a.name)}
                className={`sw${settings.accent === a.color ? " on" : ""}`} style={{ background: a.color }}
                onClick={() => set({ accent: a.color })}>
                {settings.accent === a.color && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
          <span className="hint">{accentName ? t(accentName) : settings.accent}</span>
        </>
      ),
    },
    {
      group: "window", key: "tray", title: t("Closing the window"), desc: t("Chats in progress keep running. To quit for real, use “Quit” from the icon near the clock."),
      find: t("Minimize to the system tray when closed"),
      control: <Toggle on={settings.closeToTray && !DEV} disabled={DEV} label={t("Minimize to the system tray")} onChange={(closeToTray) => set({ closeToTray })} />,
    },
    {
      group: "window", key: "autostart", title: t("Start with Windows"), desc: t("Starts minimized in the system tray."),
      control: (
        <>
          <Toggle on={!!autostart} disabled={autostart === null || DEV} label={autostart ? t("On") : t("Off")} onChange={toggleAutostart} />
          {autostartErr && <span className="err">{autostartErr}</span>}
        </>
      ),
    },
    {
      group: "chat", key: "scale", title: t("Terminal text size"), desc: t("Applies to every chat, straight away."),
      control: (
        <>
          <div className="scale-row">
            <span className="scale-a small" aria-hidden="true">A</span>
            <input type="range" className="scale" min={TERMINAL_SCALE_MIN} max={TERMINAL_SCALE_MAX} step={5}
              value={settings.terminalScale} aria-label={t("Terminal text size")} aria-valuetext={`${settings.terminalScale}%`}
              onChange={(e) => set({ terminalScale: Number(e.target.value) })} />
            <span className="scale-a big" aria-hidden="true">A</span>
            <output className="scale-val">{settings.terminalScale}%</output>
            {settings.terminalScale !== 100 && <button className="btn ghost" onClick={() => set({ terminalScale: 100 })}>{t("Reset")}</button>}
          </div>
          <span className="scale-preview" style={{ fontSize: terminalFontSize(settings.terminalScale) }}>{t("● Claude: done, the tests pass (7/7).")}</span>
        </>
      ),
    },
    {
      group: "chat", key: "panel", title: t("Terminal panel"), desc: t("The terminals next to Claude: below the chat or on its right."),
      control: (
        <Seg label={t("Terminal panel")} items={[{ id: "bottom", label: t("Below") }, { id: "right", label: t("On the right") }]} value={panel.side}
          onPick={(side) => side !== panel.side && set({ shellPanel: { side, size: side === "bottom" ? 260 : 480 } })} />
      ),
    },
    {
      group: "chat", key: "summary", title: t("Summaries of past chats"), desc: t("When you start a new chat, Claude summarizes the previous one before saving it to history."),
      find: models.map((m) => `${m.label} ${m.desc}`).join(" "),
      control: (
        <div className="set-ctl col" role="radiogroup" aria-label={t("Summary model")}>
          {models.map((m) => (
            <button key={m.id} className="rad" role="radio" aria-checked={settings.summaryModel === m.id} onClick={() => set({ summaryModel: m.id })}>
              <span className={`radio${settings.summaryModel === m.id ? " on" : ""}`} />
              <span><b>{m.label}</b><span className="rad-p">{m.desc}</span></span>
            </button>
          ))}
        </div>
      ),
    },
    {
      group: "files", key: "wrap", title: t("Wrap long lines"), desc: t("In the editor, long lines wrap. The shortcut changes it on the fly."),
      control: <Toggle on={settings.editorWrap ?? true} label={(settings.editorWrap ?? true) ? t("On") : t("Off")} onChange={(editorWrap) => set({ editorWrap })} />,
    },
    {
      group: "files", key: "evergreen", title: t("Keep unsaved edits (evergreen)"), desc: t("Unsaved edits stay, also after quitting the app, until you save or close the file's tab. Quitting doesn't ask about them."),
      control: <Toggle on={!!settings.keepUnsaved} label={settings.keepUnsaved ? t("On") : t("Off")} onChange={(keepUnsaved) => set({ keepUnsaved })} />,
    },
    {
      group: "files", key: "askNow", title: t("Apply Claude's changes at once"), desc: t("\"Ask Claude\" in the editor: the changes go in the text without stopping for the review (not saved; Ctrl+Z undoes them all together)."),
      control: <Toggle on={!!settings.askApplyNow} label={settings.askApplyNow ? t("On") : t("Off")} onChange={(askApplyNow) => set({ askApplyNow })} />,
    },
    {
      group: "files", key: "open", wide: true, title: t("How files open"),
      desc: t("Per extension: in the internal editor or with Windows' default app, and how they are read (the colors, chosen from the file with “Read as…”). Extensions not listed: text and images in the editor, the rest with Windows."),
      find: [...Object.keys(settings.fileOpen ?? {}), ...Object.keys(settings.formats ?? {})].join(" "),
      control: <FileTable settings={settings} onChange={onChange} />,
    },
    {
      group: "git", key: "commit", title: t("Commit message"), desc: t("How long the message Claude proposes is, to start with. It can also be changed next to “Propose”."),
      control: (
        <>
          <Seg label={t("Commit message")} items={lengths.map((l) => ({ id: l.id, label: l.id, title: l.tip }))} value={length} onPick={(commitLength) => set({ commitLength })} />
          <span className="hint">{lengths.find((l) => l.id === length)!.tip}</span>
        </>
      ),
    },
    {
      group: "git", key: "repos", title: t("Repository settings"), desc: t("Author, signing, SSH key, remote and the message's language are per repository."),
      control: <span className="hint">{t("From the gear in the git chip, over the chat.")}</span>,
    },
    {
      group: "keys", key: "keys", wide: true, title: "", find: SHORTCUTS.map((s) => `${s.label()} ${keyParts(keyOf(s.id, settings.keys)).join("+")}`).join(" "),
      control: <Shortcuts settings={settings} onChange={onChange} query={q} hl={hl} />,
    },
    {
      group: "updates", key: "app", title: "Gian Claudio", desc: t("The app checks for new versions when it starts. Updating restarts it; open chats resume afterwards."),
      control: (
        <div className="set-ctl col">
          <div className="set-line">
            <span className="st ok"><span className="sdot" />{appVersion ? t("Version {version}", { version: appVersion }) : "—"}</span>
            {isBeta(appVersion) && <span className="beta-tag">BETA</span>}
            <button className="btn" disabled={appUpdate.status === "checking" || appUpdate.status === "installing"} onClick={onCheckAppUpdate}>
              <Icon name="refresh" size={14} />{t("Check for updates")}
            </button>
          </div>
          {appUpdate.status === "checking" && <span className="hint">{t("Checking…")}</span>}
          {appUpdate.status === "none" && <span className="hint">{t("This is the latest version.")}</span>}
          {appUpdate.status === "failed" && <span className="hint">{t("Couldn't check for updates (are you offline?).")}</span>}
          {appUpdate.status === "available" && (
            <div className="set-line">
              <span className="hint">{t("Version {version} is available.", { version: appUpdate.update.version })}</span>
              <button className="btn pri" onClick={onInstallAppUpdate}><Icon name="download" size={14} />{t("Update and restart")}</button>
            </div>
          )}
          {appUpdate.status === "installing" && (
            <span className="hint">{appUpdate.percent === null ? t("Downloading the update…") : t("Downloading the update… {n}%", { n: Math.round(appUpdate.percent) })}</span>
          )}
        </div>
      ),
    },
    {
      group: "updates", key: "channel", title: t("Versions offered"), desc: t("The versions of Gian Claudio you are offered."),
      control: (
        <>
          <Seg label={t("Versions offered")} items={[{ id: "stable", label: t("Stable") }, { id: "beta", label: t("Beta") }]} value={settings.updateChannel ?? "stable"} onPick={(updateChannel) => set({ updateChannel })} />
          <span className="hint">{settings.updateChannel === "beta"
            ? t("You also get the test versions, as soon as they are out: they may have some rough edges. Stable versions arrive anyway.")
            : t("Only the stable versions. Choose Beta to try the new ones first.")}</span>
        </>
      ),
    },
    {
      group: "updates", key: "claude", title: "Claude Code", desc: t("The claude CLI that the app starts in every chat. The app checks for updates when it starts."),
      control: (
        <div className="set-ctl col">
          <div className="set-line">
            {busy ? <span className="st">{t("Checking…")}</span>
              : claudeVersion ? <span className="st ok"><span className="sdot" />{t("Version {version}", { version: versionNumber(claudeVersion) })}</span>
              : <span className="st exp"><Icon name="alert" size={14} />{t("Not found")}</span>}
            <button className="btn" disabled={busy} onClick={() => { setChecking(true); onRecheck(); }}><Icon name="refresh" size={14} />{t("Check for updates")}</button>
            {claudeVersion === null && !busy && <button className="btn pri" onClick={onInstall}><Icon name="download" size={14} />{t("Install")}</button>}
          </div>
          {!busy && claudeVersion && (
            outdated ? (
              <div className="set-line">
                <span className="hint">{t("Version {version} is available.", { version: versionNumber(claudeLatest!) })}</span>
                <button className="btn pri" onClick={onUpdate}><Icon name="download" size={14} />{t("Update")}</button>
              </div>
            ) : (
              <span className="hint">{claudeLatest ? t("This is the latest version.") : t("Couldn't check for updates (are you offline?).")}</span>
            )
          )}
        </div>
      ),
    },
    {
      group: "data", key: "dir", title: t("Data folder"), desc: t("App state, accounts and context history."),
      control: (
        <>
          <code className="path">{dataDir}</code>
          <button className="btn" onClick={() => api.openFolder(dataDir)}><Icon name="folder" size={14} />{t("Open folder")}</button>
        </>
      ),
    },
  ];

  const hit = (r: Row) => !q || `${r.title} ${r.desc ?? ""} ${r.find ?? ""} ${GROUPS.find((g) => g.id === r.group)!.label()}`.toLowerCase().includes(q);
  const shown = rows.filter(hit);
  const counts: Partial<Record<GroupId, number>> = {};
  {
    const c = counts;
    for (const r of shown) c[r.group] = (c[r.group] ?? 0) + (r.key === "keys" && q ? SHORTCUTS.filter((s) => `${s.label()} ${keyParts(keyOf(s.id, settings.keys)).join("+")}`.toLowerCase().includes(q)).length || 1 : 1);
  }
  const groups = GROUPS.filter((g) => shown.some((r) => r.group === g.id));

  // The index follows the scrolling: the group at the top.
  function onScroll() {
    const b = body.current;
    if (!b) return;
    const top = b.getBoundingClientRect().top + 24;
    let at: GroupId = groups[0]?.id ?? "look";
    for (const el of b.querySelectorAll<HTMLElement>("[data-group]")) if (el.getBoundingClientRect().top <= top) at = el.dataset.group as GroupId;
    // At the bottom, the last group.
    if (b.scrollTop + b.clientHeight >= b.scrollHeight - 4 && groups.length) at = groups[groups.length - 1].id;
    setCurrent(at);
  }
  useEffect(onScroll, [q]);
  function jump(id: GroupId) {
    const b = body.current, el = b?.querySelector<HTMLElement>(`[data-group="${id}"]`);
    if (!b || !el) return;
    b.scrollTo({ top: el.offsetTop - 4, behavior: "smooth" });
    setCurrent(id);
  }

  return (
    <div className="page set-page">
      <div className="page-head">
        <h1>{t("Settings")}</h1>
        <label className={`set-find${q ? " on" : ""}`}>
          <Icon name="search" size={15} />
          <input ref={findBox} value={query} placeholder={t("Search the settings")} spellCheck={false} aria-label={t("Search the settings")}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery(""); } }} />
          {query ? <button className="set-find-x" title={t("Clear (Esc)")} onClick={() => { setQuery(""); findBox.current?.focus(); }}><Icon name="x" size={14} /></button>
            : <span className="set-find-k"><kbd>Ctrl</kbd><kbd>F</kbd></span>}
        </label>
      </div>
      <div className="set-wrap">
        <nav className="set-nav" aria-label={t("Settings groups")}>
          {GROUPS.map((g) => {
            const n = counts[g.id] ?? 0;
            return (
              <button key={g.id} className={`${current === g.id && (!q || n) ? "on" : ""}${q && !n ? " dim" : ""}`} disabled={!!q && !n}
                aria-current={current === g.id ? "true" : undefined} onClick={() => jump(g.id)}>
                <Icon name={g.icon} size={15} />{g.label()}{q && n > 0 && <span className="n">{n}</span>}
              </button>
            );
          })}
          <span className="set-nav-gap" />
          {appVersion && <span className="set-nav-ver">Gian Claudio {appVersion}</span>}
        </nav>
        <div className="set-body" ref={body} onScroll={onScroll}>
          {groups.length === 0 && <p className="set-none">{t("No setting matches “{q}”.", { q: query.trim() })}</p>}
          {groups.map((g) => (
            <section key={g.id} className="set-grp" data-group={g.id}>
              <h2><Icon name={g.icon} size={16} />{g.label()}</h2>
              {g.id === "window" && <p className="set-gsub">{DEV ? t("Development build: the global shortcut and starting with Windows stay with the installed app.") : null}</p>}
              {g.id === "keys" && <p className="set-gsub">{t("The keys of Gian Claudio. Claude Code's, inside the terminal, are its own and aren't here.")}</p>}
              {shown.filter((r) => r.group === g.id).map((r) => (
                r.wide ? (
                  <div key={r.key} className="set-row wide">
                    {r.title && <div><h3>{hl(r.title)}</h3>{r.desc && <p>{hl(r.desc)}</p>}</div>}
                    <div className="set-ctl">{r.control}</div>
                  </div>
                ) : (
                  <div key={r.key} className="set-row">
                    <div><h3>{hl(r.title)}</h3>{r.desc && <p>{hl(r.desc)}</p>}</div>
                    <div className="set-ctl">{r.control}</div>
                  </div>
                )
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

/** A switch with its state written next to it. */
function Toggle({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button className="tgl" role="switch" aria-checked={on} disabled={disabled} onClick={() => onChange(!on)}>
      <span className={`tgl-k${on ? " on" : ""}`} /><span>{label}</span>
    </button>
  );
}

/** Segmented choice. */
function Seg<T extends string>({ label, items, value, onPick }: { label: string; items: { id: T; label: string; icon?: IconName; title?: string }[]; value: T; onPick: (v: T) => void }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {items.map((i) => (
        <button key={i.id} role="radio" aria-checked={value === i.id} className={value === i.id ? "on" : ""} title={i.title} onClick={() => onPick(i.id)}>
          {i.icon && <Icon name={i.icon} size={14} />}{i.label}
        </button>
      ))}
    </div>
  );
}

// ---- how files open --------------------------------------------------------------

function readAs(choice: FormatChoice | undefined): string {
  if (!choice) return t("Automatic");
  if ("as" in choice) return choice.as === PLAIN_TEXT ? t("Plain text") : displayName(choice.as);
  return choice.byClaude ? t("Rules by Claude") : t("Own rules");
}

function FileTable({ settings, onChange }: { settings: Settings; onChange: (s: Settings) => void }) {
  const [adding, setAdding] = useState<string | null>(null);
  const open = settings.fileOpen ?? {};
  const formats = settings.formats ?? {};
  const exts = [...new Set([...Object.keys(open), ...Object.keys(formats)])].sort();
  const setOpen = (ext: string, how: "app" | "system") => onChange({ ...settings, fileOpen: { ...open, [ext]: how } });
  function reset(ext: string) {
    const o = { ...open }, f = { ...formats };
    delete o[ext];
    delete f[ext];
    onChange({ ...settings, fileOpen: o, formats: f });
  }
  function add() {
    const ext = (adding ?? "").trim().replace(/^\*?\./, "").toLowerCase();
    setAdding(null);
    if (!ext || /[\\/:*?"<>|\s]/.test(ext) || exts.includes(ext)) return;
    setOpen(ext, opensInApp(`x.${ext}`, undefined) ? "app" : "system");
  }
  return (
    <div className="ft">
      <div className="ft-h"><span>{t("Extension")}</span><span>{t("Read as")}</span><span>{t("Opens with")}</span><span /></div>
      {exts.map((ext) => {
        const app = opensInApp(`x.${ext}`, open);
        return (
          <div key={ext} className="ft-r">
            <code>.{ext}</code>
            <span className="ft-how">{readAs(formats[ext])}</span>
            <div className="seg sm" role="radiogroup" aria-label={t("Opens with")}>
              <button role="radio" aria-checked={app} className={app ? "on" : ""} title={t("In Gian Claudio's editor")} onClick={() => setOpen(ext, "app")}>{t("Internal")}</button>
              <button role="radio" aria-checked={!app} className={!app ? "on" : ""} title={t("With Windows' default app")} onClick={() => setOpen(ext, "system")}>Windows</button>
            </div>
            <Menu items={[
              ...(formats[ext] ? [{ label: t("Forget how it is read"), icon: "fileQuestion" as const, title: t("The next time the file opens, the app guesses again"), onClick: () => { const f = { ...formats }; delete f[ext]; onChange({ ...settings, formats: f }); } }] : []),
              { label: t("Back to the default"), icon: "undo", onClick: () => reset(ext) },
            ]} />
          </div>
        );
      })}
      {exts.length === 0 && adding === null && <div className="ft-empty">{t("No extension changed yet.")}</div>}
      {adding !== null ? (
        <div className="ft-add on">
          <Icon name="plus" size={14} />
          <input autoFocus value={adding} placeholder={t("Extension, e.g. .log")} spellCheck={false} onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") add(); if (e.key === "Escape") { e.stopPropagation(); setAdding(null); } }} onBlur={add} />
        </div>
      ) : (
        <button className="ft-add" onClick={() => setAdding("")}><Icon name="plus" size={14} />{t("Add an extension")}</button>
      )}
    </div>
  );
}

// ---- shortcuts -------------------------------------------------------------------

const AREAS: { id: ShortcutArea; label: () => string }[] = [
  { id: "general", label: () => t("General") },
  { id: "chat", label: () => t("Tabs and chats") },
  { id: "editor", label: () => t("Editor") },
];

function Keys({ combo }: { combo: string }) {
  const parts = keyParts(combo);
  if (!parts.length) return <span className="sk-none">{t("None")}</span>;
  return <>{parts.map((k, i) => <Fragment key={i}>{i > 0 && "+"}<kbd>{k}</kbd></Fragment>)}</>;
}

function Shortcuts({ settings, onChange, query, hl }: { settings: Settings; onChange: (s: Settings) => void; query: string; hl: (s: string) => ReactNode }) {
  const [only, setOnly] = useState(false);
  const [rec, setRec] = useState<{ id: string; combo: string | null; clash: string | null; bad: boolean } | null>(null);
  const [err, setErr] = useState<{ id: string; msg: string } | null>(null);
  const keys = settings.keys ?? {};
  const changed = SHORTCUTS.filter((s) => s.id in keys && keys[s.id] !== s.key);

  function save(id: string, combo: string, moveFrom: string | null) {
    const next: Record<string, string> = { ...keys };
    const put = (k: string, v: string) => { if (v === defaultKey(k)) delete next[k]; else next[k] = v; };
    put(id, combo);
    // "Use it anyway" over another shortcut of the app: that one is left without keys.
    if (moveFrom) put(moveFrom, "");
    onChange({ ...settings, keys: next });
    setRec(null);
    setRecording(false);
    if (id === "showApp" || moveFrom === "showApp") {
      const g = id === "showApp" ? combo : "";
      setGlobalKey(g).then(() => setErr(null), (e) => setErr({ id: "showApp", msg: t("Not available: another program uses it ({error}).", { error: String(e) }) }));
    }
  }

  // While waiting for the keys: the next combination, Esc to cancel.
  useEffect(() => {
    if (!rec || rec.combo) return;
    setRecording(true);
    const key = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) { setRec(null); setRecording(false); return; }
      const combo = eventCombo(e);
      if (!combo) return;
      if (!usable(combo)) { setRec((r) => r && { ...r, bad: true }); return; }
      const clash = conflictOf(rec.id, combo, keys);
      if (clash) setRec((r) => r && { ...r, combo, clash, bad: false });
      else save(rec.id, combo, null);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [rec?.id, rec?.combo]);
  useEffect(() => () => setRecording(false), []);

  const list = SHORTCUTS.filter((s) => (!only || (s.id in keys && keys[s.id] !== s.key))
    && (!query || `${s.label()} ${keyParts(keyOf(s.id, keys)).join("+")}`.toLowerCase().includes(query)));
  return (
    <div className="sk">
      <div className="sk-bar">
        <div className="seg" role="radiogroup" aria-label={t("Show")}>
          <button role="radio" aria-checked={!only} className={!only ? "on" : ""} onClick={() => setOnly(false)}>{t("All")}</button>
          <button role="radio" aria-checked={only} className={only ? "on" : ""} disabled={!changed.length} onClick={() => setOnly(true)}>{t("Only the changed ones ({n})", { n: changed.length })}</button>
        </div>
        <button className="btn" disabled={!changed.length} onClick={() => { onChange({ ...settings, keys: {} }); setOnly(false); if ("showApp" in keys) setGlobalKey(defaultKey("showApp")).catch(() => {}); }}>
          <Icon name="undo" size={14} />{t("Reset all")}
        </button>
      </div>
      <div className="sk-t">
        {AREAS.map((a) => {
          const items = list.filter((s) => s.area === a.id);
          if (!items.length) return null;
          return (
            <Fragment key={a.id}>
              <div className="sk-sub">{a.label()}</div>
              {items.map((s) => {
                const combo = keyOf(s.id, keys);
                const mod = s.id in keys && keys[s.id] !== s.key;
                const r = rec?.id === s.id ? rec : null;
                return (
                  <div key={s.id} className={`sk-r${r ? " rec" : ""}`}>
                    <span className="sk-nm">
                      {s.global && <span className="sk-glob" title={t("Works also outside the app")}>{t("Global")}</span>}
                      {hl(s.label())}
                      {mod && <i className="sk-dot" title={t("Changed")} />}
                    </span>
                    <span className="sk-keys">
                      {r ? (
                        <>
                          <span className="sk-box">{r.combo ? <Keys combo={r.combo} /> : t("Press the keys…")}</span>
                          <span className="sk-esc">{r.bad ? t("Use Ctrl or Alt, or a function key") : t("Esc cancels")}</span>
                        </>
                      ) : <Keys combo={combo} />}
                    </span>
                    <span className="sk-acts">
                      {mod && !r && <button className="ib sm" title={t("Back to {keys}", { keys: keyParts(s.key).join("+") })} onClick={() => save(s.id, s.key, null)}><Icon name="undo" size={14} /></button>}
                      {!r && <button className="ib sm" title={t("Change")} onClick={() => { setErr(null); setRec({ id: s.id, combo: null, clash: null, bad: false }); }}><Icon name="pen" size={14} /></button>}
                      {r && <button className="ib sm" title={t("Cancel (Esc)")} onClick={() => { setRec(null); setRecording(false); }}><Icon name="x" size={14} /></button>}
                    </span>
                    {r?.combo && r.clash && (
                      <div className="sk-warn">
                        <Icon name="alert" size={15} />
                        <span><b>{keyParts(r.combo).join("+")}</b> {t("is already “{what}”: it would lose it.", { what: r.clash })}</span>
                        <span className="sk-gap" />
                        <button className="btn" onClick={() => save(s.id, r.combo!, SHORTCUTS.find((x) => x.id !== s.id && keyOf(x.id, keys) === r.combo)?.id ?? null)}>{t("Use it anyway")}</button>
                        <button className="btn ghost" onClick={() => setRec({ id: s.id, combo: null, clash: null, bad: false })}>{t("Choose another")}</button>
                      </div>
                    )}
                    {err?.id === s.id && <div className="sk-warn err"><Icon name="alert" size={15} /><span>{err.msg}</span></div>}
                  </div>
                );
              })}
            </Fragment>
          );
        })}
        {!list.length && <div className="sk-none-row">{only ? t("No shortcut changed.") : t("No shortcut matches.")}</div>}
      </div>
    </div>
  );
}
