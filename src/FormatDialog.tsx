import { useEffect, useMemo, useRef, useState } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { Icon } from "./icons";
import { t, tn } from "./i18n";
import { Dialog } from "./ui";
import { accVars } from "./model";
import { filesApi } from "./files";
import {
  LANGUAGE_NAMES, PLAIN_TEXT, RULE_MATCHES, TOKEN_TYPES, displayName, guessFormats, highlight, loadLanguage, parseRules, rulesLanguage,
  type FormatChoice, type Rule, type RuleMatch, type TokenType,
} from "./formats";

/** How to ask Claude: the account of the file's context. */
export interface ClaudeAccess {
  configDir: string | null;
  apiKeyAccount: string | null;
  model: string;
  accountName: string;
  accountColor: string;
}

interface Props {
  path: string;
  ext: string;
  text: string;
  claude: ClaudeAccess | null;
  /** What is saved now (opened again from the ⋯ menu). */
  current: FormatChoice | null;
  onSave: (choice: FormatChoice) => void;
  /** Plain text, this time only: asked again next time. */
  onOnce: () => void;
  onSystem: () => void;
}

/** Lines of the file shown in the preview. */
const PREVIEW_LINES = 400;

const TYPE_LABEL: Record<TokenType, string> = {
  comment: "Comment", string: "String", keyword: "Keyword", number: "Number", section: "Section",
  key: "Key", variable: "Variable", type: "Type", function: "Function", operator: "Operator",
};
const MATCH_LABEL: Record<RuleMatch, string> = {
  "line-start": "line starting with", after: "from … to the end of the line", between: "between … and …",
  "line-between": "line between … and …", words: "words", before: "name before", prefix: "word starting with", numbers: "numbers",
};

/** "Read .flow files as…": a known format (guessed from the content, no Claude), or rules. */
export function FormatDialog(p: Props) {
  const guesses = useMemo(() => guessFormats(p.text), [p.text]);
  const initial = p.current && "as" in p.current ? p.current.as : guesses[0] ?? PLAIN_TEXT;
  const [as, setAs] = useState<string>(initial);
  const [rules, setRules] = useState<Rule[] | null>(p.current && "rules" in p.current ? p.current.rules : null);
  const [byClaude, setByClaude] = useState(!!(p.current && "rules" in p.current && p.current.byClaude));
  const [edited, setEdited] = useState(false);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Asking Claude for more rules, or to change one (dragged into the box).
  const [instruction, setInstruction] = useState("");
  const [attached, setAttached] = useState<Rule | null>(null);
  const [marked, setMarked] = useState<Set<Rule>>(new Set());
  const [undo, setUndo] = useState<Rule[][]>([]);
  const [drag, setDrag] = useState<{ rule: Rule; x: number; y: number; over: boolean } | null>(null);
  const askBox = useRef<HTMLDivElement>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  const options = [...new Set([...guesses, ...(initial !== PLAIN_TEXT && !guesses.includes(initial) ? [initial] : []), PLAIN_TEXT])];

  async function ask() {
    if (!p.claude) return;
    setAsking(true);
    setAskError(null);
    try {
      const reply = await filesApi.rulesAsk({ path: p.path, ext: p.ext, configDir: p.claude.configDir, apiKeyAccount: p.claude.apiKeyAccount, model: p.claude.model });
      const parsed = parseRules(reply);
      if (!parsed.length) throw new Error(t("Claude's answer had no usable rules."));
      setRules(parsed);
      setByClaude(true);
      setEdited(false);
      setMarked(new Set());
      setUndo([]);
    } catch (e) {
      setAskError(e instanceof Error ? e.message : String(e));
    } finally {
      setAsking(false);
    }
  }

  /** New rules from the instruction, or the attached rule changed. */
  async function askChange() {
    if (!p.claude || !rules || !instruction.trim()) return;
    setAsking(true);
    setAskError(null);
    try {
      const reply = await filesApi.rulesAsk({
        path: p.path, ext: p.ext, configDir: p.claude.configDir, apiKeyAccount: p.claude.apiKeyAccount, model: p.claude.model,
        instruction: instruction.trim(), rules: JSON.stringify(rules), target: attached ? JSON.stringify(attached) : undefined,
      });
      const parsed = parseRules(reply);
      if (!parsed.length) throw new Error(t("Claude's answer had no usable rules."));
      const at = attached ? rules.indexOf(attached) : -1;
      setUndo((u) => [...u, rules]);
      setRules(at >= 0 ? [...rules.slice(0, at), ...parsed, ...rules.slice(at + 1)] : [...rules, ...parsed]);
      setMarked((m) => new Set([...m, ...parsed]));
      setEdited(true);
      setInstruction("");
      setAttached(null);
    } catch (e) {
      setAskError(e instanceof Error ? e.message : String(e));
    } finally {
      setAsking(false);
    }
  }
  const undoLast = () => {
    const prev = undo[undo.length - 1];
    if (!prev) return;
    setRules(prev);
    setUndo(undo.slice(0, -1));
    if (attached && !prev.includes(attached)) setAttached(null);
  };

  // Dragging a rule by its handle into the box: pointer events (the window takes HTML drag and drop for files).
  const overBox = (x: number, y: number) => {
    const r = askBox.current?.getBoundingClientRect();
    return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };
  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => setDrag((d) => d && { ...d, x: e.clientX, y: e.clientY, over: overBox(e.clientX, e.clientY) });
    const up = (e: PointerEvent) => {
      const d = dragRef.current;
      setDrag(null);
      if (d && overBox(e.clientX, e.clientY)) attach(d.rule);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  }, [!!drag]);
  const attach = (r: Rule) => { setAttached(r); requestAnimationFrame(() => askBox.current?.querySelector("textarea")?.focus()); };

  const patchRule = (i: number, r: Rule) => {
    const old = rules?.[i];
    setRules((rs) => rs && rs.map((x, j) => (j === i ? r : x)));
    setEdited(true);
    // Still the same rule: keep its mark and its place in the box.
    if (old && marked.has(old)) setMarked((m) => new Set([...m].map((x) => (x === old ? r : x))));
    if (old && attached === old) setAttached(r);
  };
  const removeRule = (i: number) => {
    if (rules && attached === rules[i]) setAttached(null);
    setRules((rs) => rs && rs.filter((_, j) => j !== i));
    setEdited(true);
  };
  const addRule = () => { setRules((rs) => [...(rs ?? []), { type: "keyword", match: "words", words: [] }]); setEdited(true); };

  const save = () => p.onSave(rules ? { rules: rules.filter(complete), byClaude } : { as });

  return (
    <Dialog title={t("How should .{ext} files be read?", { ext: p.ext })} width={900} onClose={p.onOnce}
      lead={t("The app doesn't know this format. Pick how to color it: the choice applies to every .{ext} file.", { ext: p.ext })}>
      <div className="fd">
        <div className="fd-prev">
          <div className="fd-lab">
            <span>{t("Preview")} · <b>{rules ? t("rules for .{ext}", { ext: p.ext }) : as === PLAIN_TEXT ? t("Plain text") : t("read as {name}", { name: displayName(as) })}</b></span>
            <span>{p.path.replace(/^.*[\\/]/, "")}</span>
          </div>
          <Preview text={p.text} as={rules ? null : as} rules={rules} />
        </div>
        <div className={`fd-side${rules ? " with-rules" : ""}`}>
          {!rules ? (
            <>
              <div>
                <h3>{t("Read it as…")}</h3>
                <p className="fd-hint">{guesses.length ? t("The app's guess, from the file's content.") : t("Nothing known looks like this file.")}</p>
                <div className="fd-opts" role="radiogroup">
                  {options.map((o) => (
                    <button key={o} role="radio" aria-checked={as === o} className={`fd-opt${as === o ? " on" : ""}`} onClick={() => setAs(o)}>
                      <span className="rd" />{o === PLAIN_TEXT ? t("Plain text") : displayName(o)}
                      {o === guesses[0] && <small className="why">{t("closest")}</small>}
                    </button>
                  ))}
                  {showAll ? (
                    <select className="text select fd-all" autoFocus value={options.includes(as) ? "" : as} onChange={(e) => e.target.value && setAs(e.target.value)}>
                      <option value="">{t("All formats…")}</option>
                      {LANGUAGE_NAMES.map((n) => <option key={n} value={n}>{displayName(n)}</option>)}
                    </select>
                  ) : (
                    <button className="fd-opt more" onClick={() => setShowAll(true)}>{t("All formats…")}<Icon name="chevronRight" size={14} /></button>
                  )}
                  {showAll && !options.includes(as) && <div className="fd-opt on"><span className="rd" />{displayName(as)}</div>}
                </div>
              </div>
              <div className="fd-ask">
                <h3><Icon name="sparkle" size={14} />{t("None of these fits?")}</h3>
                <p>{t("Claude writes rules made for .{ext}, looking at this file. You see them and can change them before saving.", { ext: p.ext })}</p>
                <button className="btn" disabled={!p.claude || asking} onClick={ask}>
                  {asking ? <span className="fd-spin" /> : <Icon name="sparkle" size={14} />}{asking ? t("Claude is writing the rules…") : t("Ask Claude")}
                </button>
                {askError && <p className="fd-err">{askError}</p>}
                {p.claude && (
                  <div className="fd-meta">{tn("Account of the context {account}", { account: <span className="tag acc-c" style={accVars(p.claude.accountColor)}>{p.claude.accountName}</span> })}</div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="fd-rules-h">
                <h3>{t("Rules for .{ext}", { ext: p.ext })}</h3>
                {byClaude && <span className="fd-badge"><Icon name="sparkle" size={11} />{edited ? t("by Claude · changed") : t("by Claude")}</span>}
              </div>
              <div className="fd-rules">
                {rules.map((r, i) => (
                  <RuleRow key={i} rule={r} isNew={marked.has(r)} dragging={drag?.rule === r || attached === r}
                    onGrab={p.claude ? (e) => { e.preventDefault(); setDrag({ rule: r, x: e.clientX, y: e.clientY, over: false }); } : undefined}
                    onAttach={p.claude ? () => attach(r) : undefined}
                    onChange={(x) => patchRule(i, x)} onRemove={() => removeRule(i)} />
                ))}
                {rules.length === 0 && <p className="fd-hint">{t("No rules: the file is shown without colors.")}</p>}
              </div>
              <div className="fd-row">
                <button className="fd-add" onClick={addRule}><Icon name="plus" size={13} />{t("Add rule")}</button>
                {undo.length > 0 && <button className="fd-link" disabled={asking} onClick={undoLast}><Icon name="refresh" size={13} />{t("Undo the last one")}</button>}
                <button className="fd-link back" onClick={() => setRules(null)}>{t("Back to “Read it as…”")}</button>
              </div>
              {askError && <p className="fd-err">{askError}</p>}
              {p.claude && (
                <div ref={askBox} className={`fd-askbox${drag ? " drop" : ""}${drag?.over ? " over" : ""}`}>
                  {attached && (
                    <span className="fd-attach">
                      <i className={`fd-sw t-${attached.type}`} />{t("Change: {rule}", { rule: t(TYPE_LABEL[attached.type]) })}<code>{ruleValue(attached)}</code>
                      <button title={t("Remove")} onClick={() => setAttached(null)}><Icon name="x" size={11} /></button>
                    </span>
                  )}
                  <textarea value={instruction} rows={2} disabled={asking} spellCheck={false}
                    placeholder={attached ? t("How should Claude change this rule?") : t("Ask Claude for new rules… (drag a rule here to change it)")}
                    onChange={(e) => setInstruction(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); askChange(); } }} />
                  <div className="fd-askrow">
                    {tn("Account of the context {account}", { account: <span className="tag acc-c" style={accVars(p.claude.accountColor)}>{p.claude.accountName}</span> })}
                    <button className="fd-send" disabled={asking || !instruction.trim()} onClick={askChange}>
                      {asking ? <span className="fd-spin light" /> : <Icon name="sparkle" size={12} />}{t("Send")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {drag && (
        <div className="fd-ghost" style={{ left: drag.x + 12, top: drag.y + 8 }}>
          <i className={`fd-sw t-${drag.rule.type}`} />{t(TYPE_LABEL[drag.rule.type])}<code>{ruleValue(drag.rule)}</code>
        </div>
      )}
      <div className="dfoot">
        <button className="btn ghost" onClick={p.onSystem}><Icon name="arrowUpRight" size={14} />{t("Open with the Windows app")}</button>
        <div className="right">
          <button className="btn" onClick={p.onOnce}>{t("This time only")}</button>
          <button className="btn pri" onClick={save}><Icon name="check" size={14} />{t("Save for every .{ext}", { ext: p.ext })}</button>
        </div>
      </div>
    </Dialog>
  );
}

/** A rule with what it needs filled in (an empty one is dropped on save). */
function complete(r: Rule): boolean {
  switch (r.match) {
    case "between": case "line-between": return !!r.open && !!r.close;
    case "words": return r.words.length > 0;
    case "numbers": return true;
    default: return !!r.text;
  }
}

/** What a rule matches, short, for the box and the drag ghost. */
function ruleValue(r: Rule): string {
  switch (r.match) {
    case "between": case "line-between": return `${r.open} … ${r.close}`;
    case "words": return r.words.join(" ");
    case "numbers": return "0-9";
    default: return r.text;
  }
}

function RuleRow({ rule, isNew, dragging, onGrab, onAttach, onChange, onRemove }: {
  rule: Rule; isNew: boolean; dragging: boolean;
  onGrab?: (e: React.PointerEvent) => void; onAttach?: () => void;
  onChange: (r: Rule) => void; onRemove: () => void;
}) {
  const setMatch = (m: RuleMatch) => {
    const type = rule.type;
    const text = "text" in rule ? rule.text : "open" in rule ? rule.open : "";
    switch (m) {
      case "between": case "line-between": onChange({ type, match: m, open: "open" in rule ? rule.open : text, close: "close" in rule ? rule.close : text }); break;
      case "words": onChange({ type, match: "words", words: text ? [text] : [] }); break;
      case "numbers": onChange({ type, match: "numbers" }); break;
      default: onChange({ type, match: m, text });
    }
  };
  return (
    <div className={`fd-rule${onGrab ? " grab" : ""}${isNew ? " new" : ""}${dragging ? " drag" : ""}`}>
      {onGrab && (
        <button className="fd-grip" title={t("Drag into the box below to ask Claude to change it (or press Enter)")}
          onPointerDown={onGrab} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onAttach?.(); } }}>
          <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true"><circle cx="2" cy="2" r="1.2" /><circle cx="6" cy="2" r="1.2" /><circle cx="2" cy="6" r="1.2" /><circle cx="6" cy="6" r="1.2" /><circle cx="2" cy="10" r="1.2" /><circle cx="6" cy="10" r="1.2" /></svg>
        </button>
      )}
      <label className="fd-ty">
        <i className={`fd-sw t-${rule.type}`} />
        <select value={rule.type} onChange={(e) => onChange({ ...rule, type: e.target.value as TokenType })} aria-label={t("Color")}>
          {TOKEN_TYPES.map((x) => <option key={x} value={x}>{t(TYPE_LABEL[x])}</option>)}
        </select>
      </label>
      <div className="fd-how">
        <select value={rule.match} onChange={(e) => setMatch(e.target.value as RuleMatch)} aria-label={t("What to color")}>
          {RULE_MATCHES.map((x) => <option key={x} value={x}>{t(MATCH_LABEL[x])}</option>)}
        </select>
        {"text" in rule && <input className="fd-v" value={rule.text} spellCheck={false} onChange={(e) => onChange({ ...rule, text: e.target.value })} />}
        {"open" in rule && (
          <>
            <input className="fd-v sm" value={rule.open} spellCheck={false} aria-label={t("Opens with")} onChange={(e) => onChange({ ...rule, open: e.target.value })} />
            <input className="fd-v sm" value={rule.close} spellCheck={false} aria-label={t("Closes with")} onChange={(e) => onChange({ ...rule, close: e.target.value })} />
          </>
        )}
        {rule.match === "words" && (
          <input className="fd-v" value={rule.words.join(" ")} spellCheck={false} placeholder={t("words separated by spaces")}
            onChange={(e) => onChange({ ...rule, words: e.target.value.split(/\s+/).filter(Boolean) })} />
        )}
        {isNew && <span className="fd-new">{t("added")}</span>}
      </div>
      <button className="fd-del" title={t("Remove rule")} onClick={onRemove}><Icon name="x" size={13} /></button>
    </div>
  );
}

function Preview({ text, as, rules }: { text: string; as: string | null; rules: Rule[] | null }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const lang = useMemo(() => new Compartment(), []);
  useEffect(() => {
    if (!host.current) return;
    const doc = text.split(/\r?\n/).slice(0, PREVIEW_LINES).join("\n");
    view.current = new EditorView({
      parent: host.current,
      state: EditorState.create({ doc, extensions: [EditorState.readOnly.of(true), lineNumbers(), highlight, lang.of([])] }),
    });
    return () => { view.current?.destroy(); view.current = null; };
  }, [text]);
  useEffect(() => {
    let alive = true;
    (async () => {
      const ext = rules ? rulesLanguage(rules.filter(complete)) : as && as !== PLAIN_TEXT ? await loadLanguage(as) : null;
      if (alive) view.current?.dispatch({ effects: lang.reconfigure(ext ?? []) });
    })();
    return () => { alive = false; };
  }, [as, JSON.stringify(rules)]);
  return <div ref={host} className="fd-code" />;
}
