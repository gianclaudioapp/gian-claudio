// Which colors a file gets in the viewer: a known language (CodeMirror's list),
// a format the user picked for an extension ("read .flow as INI"), or simple
// rules for an unknown format, written by Claude or by hand. Rules are data,
// never code: they are turned into a tokenizer here.
import { HighlightStyle, LanguageDescription, StreamLanguage, StringStream, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";
import { tags } from "@lezer/highlight";

export type TokenType = "comment" | "string" | "keyword" | "number" | "section" | "key" | "variable" | "type" | "function" | "operator";
export const TOKEN_TYPES: TokenType[] = ["comment", "string", "keyword", "number", "section", "key", "variable", "type", "function", "operator"];

export type Rule =
  | { type: TokenType; match: "line-start"; text: string }
  | { type: TokenType; match: "after"; text: string }
  | { type: TokenType; match: "between"; open: string; close: string }
  | { type: TokenType; match: "line-between"; open: string; close: string }
  | { type: TokenType; match: "words"; words: string[] }
  | { type: TokenType; match: "before"; text: string }
  | { type: TokenType; match: "prefix"; text: string }
  | { type: TokenType; match: "numbers" };
export type RuleMatch = Rule["match"];
export const RULE_MATCHES: RuleMatch[] = ["line-start", "after", "between", "line-between", "words", "before", "prefix", "numbers"];

/** What the user saved for an extension: read it as a known language, or with rules. */
export type FormatChoice =
  | { as: string }
  | { rules: Rule[]; byClaude?: boolean };

/** Extensions shown as plain text without asking (no colors needed). */
const PLAIN = new Set(["txt", "log", "csv", "tsv", "text", "out", "err", "lock", "license", "env", "gitignore", "gitattributes", "editorconfig", "npmrc", "nvmrc", "dockerignore", "prettierignore", "eslintignore"]);

/** Lower-case extension of a file name ("" when there is none). A leading dot alone (".env") counts as the extension. */
export function extOf(name: string): string {
  const base = name.replace(/^.*[\\/]/, "");
  const i = base.lastIndexOf(".");
  return i < 0 ? "" : base.slice(i + 1).toLowerCase();
}

export const baseName = (path: string) => path.replace(/[\\/]+$/, "").replace(/^.*[\\/]/, "");

/** All the language names offered in "Read it as…", A–Z. */
export const LANGUAGE_NAMES = [...new Set(languages.map((l) => l.name))].sort((a, b) => a.localeCompare(b));

export interface Resolved {
  /** Shown in the status bar: "TypeScript", "INI (as .flow)", "Plain text"… */
  label: string;
  extension: Extension | null;
  /** Nothing knows this extension and nothing was saved for it: ask the user. */
  unknown: boolean;
}

/** INI is "Properties files" in CodeMirror's list: the name people know is used. */
const DISPLAY: Record<string, string> = { "Properties files": "INI" };
export const displayName = (lang: string) => DISPLAY[lang] ?? lang;

export async function loadLanguage(name: string): Promise<Extension | null> {
  const d = LanguageDescription.matchLanguageName(languages, name, false);
  if (!d) return null;
  try {
    return await d.load();
  } catch {
    return null;
  }
}

/** How a file is colored, from its name and the user's saved choices. */
export async function resolveFormat(path: string, saved: Record<string, FormatChoice> | undefined): Promise<Resolved> {
  const name = baseName(path);
  const ext = extOf(name);
  const choice = ext ? saved?.[ext] : undefined;
  if (choice && "as" in choice) {
    if (choice.as === PLAIN_TEXT) return { label: plainLabel(), extension: null, unknown: false };
    return { label: displayName(choice.as), extension: await loadLanguage(choice.as), unknown: false };
  }
  if (choice && "rules" in choice) return { label: `.${ext}`, extension: rulesLanguage(choice.rules), unknown: false };
  const d = LanguageDescription.matchFilename(languages, name);
  if (d) {
    let extension: Extension | null = null;
    try { extension = await d.load(); } catch { /* shown without colors */ }
    return { label: displayName(d.name), extension, unknown: false };
  }
  return { label: plainLabel(), extension: null, unknown: !!ext && !PLAIN.has(ext) && !PLAIN.has(name.toLowerCase()) };
}

/** Saved choice meaning "plain text, don't ask again". */
export const PLAIN_TEXT = "Plain text";
let plainLabel = () => PLAIN_TEXT;
/** The page sets the translated "Plain text" label (formats.ts has no i18n of its own). */
export function setPlainLabel(f: () => string) { plainLabel = f; }

// ---- guessing a format from the content ------------------------------------------

/** The known formats this text looks most like, best first (at most 3). No Claude involved. */
export function guessFormats(text: string): string[] {
  const lines = text.split(/\r?\n/).slice(0, 300);
  const nonEmpty = lines.filter((l) => l.trim());
  const n = Math.max(1, nonEmpty.length);
  const count = (re: RegExp) => nonEmpty.filter((l) => re.test(l)).length / n;
  const head = text.trimStart();
  const scores: Record<string, number> = {};
  const add = (name: string, s: number) => { scores[name] = (scores[name] ?? 0) + s; };

  if (/^[[{]/.test(head)) {
    try { JSON.parse(text); add("JSON", 10); } catch { add("JSON", 1); }
  }
  if (/^<(\?xml|[A-Za-z!])/.test(head)) add(/<html|<!doctype html/i.test(head) ? "HTML" : "XML", 6);
  const sections = count(/^\s*\[[^\]]+\]\s*$/);
  const eq = count(/^\s*[\w.\-]+\s*=\s*\S/);
  const colon = count(/^\s*[\w.\-"']+\s*:(\s|$)/);
  const hashComments = count(/^\s*#/);
  if (sections > 0) { add("Properties files", 2 + sections * 6 + eq * 3); add("TOML", 1 + sections * 5 + eq * 3 + count(/=\s*("|\[|\d|true|false)/) * 3); }
  if (eq > 0.2) { add("Properties files", eq * 4); add("TOML", eq * 2); }
  if (colon > 0.25) add("YAML", colon * 6 + count(/^\s*- /) * 3);
  if (/^#!.*\b(sh|bash|zsh)\b/.test(head)) add("Shell", 10);
  if (/^#!.*\bpython/.test(head)) add("Python", 10);
  add("Shell", count(/^\s*(export|echo|if|fi|then|cd|set|for|done)\b/) * 6 + count(/\$\{?\w+/) * 2);
  add("PowerShell", count(/^\s*(\$\w+\s*=|function\s|param\s*\(|Write-Host|Get-)/i) * 6);
  add("Markdown", count(/^(#{1,6}\s|\s*[-*]\s|\s*\d+\.\s|>\s)/) * 3 + (/\n```/.test(text) ? 3 : 0));
  add("SQL", count(/^\s*(select|insert|update|delete|create|alter|drop|with)\b/i) * 8);
  add("JavaScript", count(/\b(function|const|let|var|=>|import|export)\b/) * 4);
  add("C", count(/^\s*#include\b|;\s*$/) * 2);
  if (hashComments > 0.05) { add("Shell", 0.5); add("Properties files", 0.5); add("YAML", 0.5); add("TOML", 0.5); }
  if (count(/^\s*(;|REM\b|@echo|set\s+\w+=|goto\s)/i) > 0.1) add("Properties files", 1);
  return Object.entries(scores)
    .filter(([, s]) => s >= 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name]) => name);
}

// ---- rules → tokenizer --------------------------------------------------------------

interface RuleState { block: number | null }

/** A CodeMirror language from the rules (tried in order at each position). */
export function rulesLanguage(rules: Rule[]): Extension {
  const wordSets = rules.map((r) => (r.match === "words" ? new Set(r.words) : null));
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = rules.map((r) => (r.match === "before" && r.text ? new RegExp(`^\\s*[\\w.\\-]+(?=\\s*${esc(r.text)})`) : null));

  const parser = {
    name: "rules",
    startState: (): RuleState => ({ block: null }),
    copyState: (s: RuleState): RuleState => ({ ...s }),
    token(stream: StringStream, state: RuleState): string | null {
      if (state.block != null) {
        const r = rules[state.block] as Extract<Rule, { match: "between" }>;
        const at = stream.string.indexOf(r.close, stream.pos);
        if (at < 0) { stream.skipToEnd(); return r.type; }
        stream.pos = at + r.close.length;
        state.block = null;
        return r.type;
      }
      if (stream.sol()) {
        const line = stream.string;
        const trimmed = line.trim();
        for (let i = 0; i < rules.length; i++) {
          const r = rules[i];
          if (r.match === "line-start" && r.text && trimmed.startsWith(r.text)) { stream.skipToEnd(); return r.type; }
          if (r.match === "line-between" && r.open && trimmed.startsWith(r.open) && trimmed.endsWith(r.close) && trimmed.length >= r.open.length + r.close.length) { stream.skipToEnd(); return r.type; }
          const re = before[i];
          if (re && stream.match(re)) return r.type;
        }
      }
      if (stream.eatSpace()) return null;
      for (let i = 0; i < rules.length; i++) {
        const r = rules[i];
        switch (r.match) {
          case "after":
            if (r.text && stream.match(r.text)) { stream.skipToEnd(); return r.type; }
            break;
          case "between":
            if (r.open && stream.match(r.open)) {
              const at = stream.string.indexOf(r.close, stream.pos);
              if (at < 0) { stream.skipToEnd(); state.block = i; } else stream.pos = at + r.close.length;
              return r.type;
            }
            break;
          case "prefix":
            if (r.text && stream.match(r.text)) { stream.eatWhile(/[\w.\-]/); return r.type; }
            break;
          case "numbers":
            if (/[\w]/.test(stream.string.charAt(stream.pos - 1) || " ")) break;
            if (stream.match(/^-?\d+(\.\d+)?(?![\w])/)) return r.type;
            break;
          case "words": {
            const m = stream.match(/^[\w-]+/, false) as RegExpMatchArray | null;
            if (m && wordSets[i]!.has(m[0]) && !/[\w-]/.test(stream.string.charAt(stream.pos - 1) || " ")) { stream.pos += m[0].length; return r.type; }
            break;
          }
        }
      }
      // A whole word at a time, so "words" rules see word starts only.
      if (!stream.match(/^[\w-]+/)) stream.next();
      return null;
    },
    tokenTable: {
      comment: tags.comment, string: tags.string, keyword: tags.keyword, number: tags.number,
      section: tags.heading, key: tags.propertyName, variable: tags.special(tags.variableName),
      type: tags.typeName, function: tags.function(tags.variableName), operator: tags.operator,
    },
  };
  return StreamLanguage.define(parser);
}

/** Check what Claude sent back: only well-formed rules are kept. */
export function parseRules(reply: string): Rule[] {
  const start = reply.indexOf("[");
  const end = reply.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  let raw: unknown;
  try { raw = JSON.parse(reply.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const out: Rule[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const type = o.type as TokenType;
    if (!TOKEN_TYPES.includes(type)) continue;
    switch (o.match) {
      case "line-start": case "after": case "before": case "prefix":
        if (str(o.text)) out.push({ type, match: o.match, text: str(o.text) });
        break;
      case "between": case "line-between":
        if (str(o.open) && str(o.close)) out.push({ type, match: o.match, open: str(o.open), close: str(o.close) });
        break;
      case "words": {
        const words = Array.isArray(o.words) ? o.words.filter((w): w is string => typeof w === "string" && !!w.trim()) : [];
        if (words.length) out.push({ type, match: "words", words });
        break;
      }
      case "numbers":
        out.push({ type, match: "numbers" });
        break;
    }
  }
  return out.slice(0, 30);
}

// ---- colors ------------------------------------------------------------------------

/** Syntax colors from the app's tokens (--s-*), so light and dark follow the theme. */
export const highlight = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.modifier], color: "var(--s-kw)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], color: "var(--s-str)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--s-num)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--s-com)", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.special(tags.variableName), tags.macroName], color: "var(--s-fn)" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.attributeName, tags.propertyName], color: "var(--s-type)" },
  { tag: [tags.tagName, tags.heading, tags.labelName], color: "var(--s-tag)", fontWeight: "600" },
  { tag: [tags.link, tags.url], color: "var(--s-num)", textDecoration: "underline" },
  { tag: [tags.meta, tags.processingInstruction, tags.operator, tags.punctuation], color: "var(--muted)" },
  { tag: tags.inserted, color: "var(--plus)" },
  { tag: tags.deleted, color: "var(--minus)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.invalid, color: "var(--danger)" },
]));
