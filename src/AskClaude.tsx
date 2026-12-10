// "Ask Claude" in the editor: the box to write the request, the bar while Claude
// works, and the bar over its proposal.
import { useEffect, useRef, useState } from "react";
import { t } from "./i18n";
import { Icon } from "./icons";
import { Menu } from "./ui";
import { useEscape } from "./escape";

export type AskScope = "selection" | "folder" | "context";

const SCOPES: { id: AskScope; label: () => string; tip: () => string }[] = [
  { id: "selection", label: () => t("Selection"), tip: () => t("Claude changes only the selected lines") },
  { id: "folder", label: () => t("Folder"), tip: () => t("Claude can read the file's folder, and change the whole file") },
  { id: "context", label: () => t("Context"), tip: () => t("Claude can read all the context's folders, and change the whole file") },
];

/** The box under the toolbar: where Claude may look, the request, Send. */
export function AskPopover(p: {
  hasSelection: boolean; scope: AskScope; prompt: string; account: { name: string; color: string };
  onSend: (scope: AskScope, prompt: string) => void; onClose: () => void;
}) {
  const [scope, setScope] = useState<AskScope>(p.hasSelection ? p.scope : p.scope === "selection" ? "folder" : p.scope);
  const [prompt, setPrompt] = useState(p.prompt);
  const box = useRef<HTMLTextAreaElement>(null);
  useEscape(p.onClose, true);
  useEffect(() => { box.current?.focus(); box.current?.select(); }, []);
  const send = () => { if (prompt.trim()) p.onSend(scope, prompt.trim()); };
  return (
    <div className="ask-pop" role="dialog" aria-label={t("Ask Claude")}>
      <div className="ask-head">
        <Icon name="star4" size={14} />
        <b>{t("Ask Claude")}</b>
        <span className="ask-acc" title={t("The context's account")}><i style={{ background: p.account.color }}>{p.account.name.slice(0, 1).toUpperCase()}</i>{p.account.name}</span>
      </div>
      <div className="ask-scopes" role="radiogroup" aria-label={t("Where Claude works")}>
        {SCOPES.map((s) => {
          const off = s.id === "selection" && !p.hasSelection;
          return (
            <button key={s.id} role="radio" aria-checked={scope === s.id} className={scope === s.id ? "on" : ""} disabled={off}
              title={off ? t("Select some lines first") : s.tip()} onClick={() => setScope(s.id)}>{s.label()}</button>
          );
        })}
      </div>
      <textarea ref={box} value={prompt} rows={3} spellCheck={false} placeholder={t("What should Claude do on this file?")}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
      <div className="ask-foot">
        <button className="btn primary ask-send" disabled={!prompt.trim()} onClick={send} title={t("Send (Enter) · Shift+Enter: new line")}>
          <Icon name="arrowUp" size={14} />{t("Send")}
        </button>
      </div>
    </div>
  );
}

/** Over the text while Claude works: what on, and Stop. */
export function AskWorking({ scope, prompt, onStop }: { scope: AskScope; prompt: string; onStop: () => void }) {
  return (
    <div className="ask-bar working">
      <div className="ask-top">
        <span className="ask-spin" aria-hidden="true" />
        <span className="ask-msg" title={prompt}><b>{t("Claude is working")}</b> · {SCOPES.find((s) => s.id === scope)!.label()}</span>
        <button className="btn" onClick={onStop} title={t("Stop: nothing changes")}><Icon name="x" size={13} />{t("Stop")}</button>
      </div>
    </div>
  );
}

/** Over Claude's proposal: its summary, other files to change, the changes. */
export function AskProposal(p: {
  summary: string; total: number; current: number; others: { path: string; why: string }[]; applied: boolean;
  onAcceptAll: () => void; onDiscardAll: () => void; onAgain: () => void; onPrev: () => void; onNext: () => void;
  onHandoff: () => void; onOnlyThis: () => void; onUndo: () => void; onClose: () => void;
}) {
  const n = p.total;
  return (
    <div className="ask-bar">
      <div className="ask-top">
        <Icon name="star4" size={15} />
        <span className="ask-msg"><b>{p.applied ? (n === 1 ? t("Claude made 1 change") : t("Claude made {n} changes", { n })) : n === 1 ? t("Claude proposes 1 change") : t("Claude proposes {n} changes", { n })}</b></span>
        <button className="ib sm" title={t("Ask again: open the request, to correct it")} onClick={p.onAgain}><Icon name="refresh" size={14} /></button>
        {p.applied ? (
          <>
            <button className="btn" onClick={p.onUndo} title={t("Undo Claude's changes (Ctrl+Z)")}><Icon name="undo" size={13} />{t("Undo")}</button>
            <button className="ib sm" title={t("Close")} onClick={p.onClose}><Icon name="x" size={14} /></button>
          </>
        ) : (
          <>
            <button className="btn ask-accept" disabled={!n} onClick={p.onAcceptAll} title={t("Accept all the changes: then Ctrl+S saves")}><Icon name="check" size={14} />{t("Accept all")}</button>
            <Menu items={[{ label: t("Discard all"), icon: "x", danger: true, onClick: p.onDiscardAll }]} />
          </>
        )}
      </div>
      {p.summary && <p className="ask-sum">{p.summary}</p>}
      {p.others.length > 0 && (
        <div className="ask-more">
          <Icon name="alert" size={15} />
          <span className="ask-more-t">
            {t("To finish, these must change too:")}{" "}
            {p.others.map((o, i) => <span key={o.path}>{i > 0 && ", "}<code title={o.why || undefined}>{o.path}</code></span>)}.{" "}
            {t("Start a chat in the context to do it all?")}
          </span>
          <button className="btn ask-chat" onClick={p.onHandoff} title={t("A new chat in the context gets the request, this proposal and the list of files")}><Icon name="star4" size={13} />{t("Start a chat")}</button>
          <button className="btn" onClick={p.onOnlyThis}>{t("Only this file")}</button>
        </div>
      )}
      {!p.applied && n > 0 && (
        <div className="ask-row">
          <span className="ask-n">{t("{n} of {total} changes", { n: p.current || "–", total: n })}</span>
          <button className="fv-nav" title={t("Previous change")} onClick={p.onPrev}><Icon name="chevronUp" size={14} /></button>
          <button className="fv-nav" title={t("Next change")} onClick={p.onNext}><Icon name="chevronDown" size={14} /></button>
        </div>
      )}
    </div>
  );
}
