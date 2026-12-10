// The app's shortcuts: their defaults, the ones changed in Settings, and how a
// key press is matched. A combination is "Ctrl+Alt+Shift+<KeyboardEvent.code>"
// (modifiers in that order), so it doesn't depend on the keyboard layout.
import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

export type ShortcutArea = "general" | "chat" | "editor";
export interface ShortcutDef { id: string; area: ShortcutArea; label: () => string; key: string; global?: boolean }

export const SHORTCUTS: ShortcutDef[] = [
  { id: "showApp", area: "general", label: () => t("Show Gian Claudio from any program"), key: "Ctrl+Alt+KeyG", global: true },
  { id: "quickOpen", area: "general", label: () => t("Open a file of the context"), key: "Ctrl+KeyP" },
  { id: "cooking", area: "general", label: () => t("Cooking"), key: "Ctrl+Shift+Space" },
  { id: "fullscreen", area: "general", label: () => t("Full screen"), key: "F11" },
  { id: "shellPanel", area: "chat", label: () => t("Show or hide the terminal panel"), key: "Ctrl+Backquote" },
  { id: "save", area: "editor", label: () => t("Save"), key: "Ctrl+KeyS" },
  { id: "ask", area: "editor", label: () => t("Ask Claude"), key: "Ctrl+KeyK" },
  { id: "find", area: "editor", label: () => t("Find"), key: "Ctrl+KeyF" },
  { id: "replace", area: "editor", label: () => t("Replace"), key: "Ctrl+KeyH" },
  { id: "goto", area: "editor", label: () => t("Go to line"), key: "Ctrl+KeyG" },
  { id: "format", area: "editor", label: () => t("Format the file"), key: "Alt+Shift+KeyF" },
  { id: "wrap", area: "editor", label: () => t("Wrap long lines"), key: "Alt+KeyZ" },
];

/** Keys Claude Code uses in the chat's terminal: the app's own shortcuts (caught first) would take them. */
const CLAUDE_KEYS: Record<string, () => string> = {
  "Ctrl+KeyC": () => t("Claude Code: stop, or copy"),
  "Ctrl+KeyV": () => t("Claude Code: paste"),
  "Ctrl+KeyJ": () => t("Claude Code: new line in the prompt"),
  "Ctrl+KeyR": () => t("Claude Code: search the prompt history"),
  "Ctrl+KeyL": () => t("Claude Code: clear the screen"),
  "Ctrl+KeyO": () => t("Claude Code: show the transcript"),
  "Ctrl+KeyT": () => t("Claude Code: the task list"),
  "Ctrl+KeyB": () => t("Claude Code: run in the background"),
  "Ctrl+KeyG": () => t("Claude Code: edit the prompt in an editor"),
  "Ctrl+KeyS": () => t("Claude Code: set the prompt aside"),
  "Ctrl+KeyA": () => t("Claude Code: start of the line"),
  "Ctrl+KeyE": () => t("Claude Code: end of the line"),
  "Ctrl+KeyK": () => t("Claude Code: delete to the end of the line"),
  "Ctrl+KeyU": () => t("Claude Code: delete the line"),
  "Ctrl+KeyW": () => t("Claude Code: delete the word"),
  "Ctrl+KeyY": () => t("Claude Code: paste what was deleted"),
  "Ctrl+KeyD": () => t("Claude Code: quit"),
  "Alt+KeyP": () => t("Claude Code: change the model"),
  "Alt+KeyT": () => t("Claude Code: thinking on or off"),
  "Alt+KeyM": () => t("Claude Code: change the mode"),
  "Shift+Tab": () => t("Claude Code: change the mode"),
  "Escape": () => t("Claude Code: stop"),
  "Enter": () => t("Claude Code: send"),
  "Tab": () => t("Claude Code: complete"),
};
/** Keys the editor itself uses. */
const EDITOR_KEYS: Record<string, () => string> = {
  "Ctrl+KeyZ": () => t("Editor: undo"),
  "Ctrl+KeyY": () => t("Editor: redo"),
  "Ctrl+Shift+KeyZ": () => t("Editor: redo"),
  "Ctrl+KeyD": () => t("Editor: select the next occurrence"),
  "Ctrl+KeyA": () => t("Editor: select all"),
  "Ctrl+KeyC": () => t("Editor: copy"),
  "Ctrl+KeyV": () => t("Editor: paste"),
  "Ctrl+KeyX": () => t("Editor: cut"),
  "Ctrl+Slash": () => t("Editor: comment"),
  "Ctrl+Space": () => t("Editor: completion"),
  "Ctrl+Shift+KeyK": () => t("Editor: delete the line"),
  "Tab": () => t("Editor: indent"),
  "Shift+Tab": () => t("Editor: unindent"),
  "Enter": () => t("Editor: new line"),
  "Escape": () => t("Editor: close"),
};

let overrides: Record<string, string> = {};
/** The changed ones, from the settings (App sets them). */
export function setShortcutOverrides(o: Record<string, string> | undefined) { overrides = o ?? {}; }

export const defaultKey = (id: string) => SHORTCUTS.find((s) => s.id === id)?.key ?? "";
export const keyOf = (id: string, o: Record<string, string> = overrides) => o[id] ?? defaultKey(id);

const MOD_CODES = new Set(["ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight", "OSLeft", "OSRight"]);

/** The combination of a key press; null for a modifier alone. */
export function eventCombo(e: KeyboardEvent | React.KeyboardEvent): string | null {
  if (MOD_CODES.has(e.code) || !e.code) return null;
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.code].filter(Boolean).join("+");
}

/** Settings is waiting for a new combination: no shortcut runs meanwhile. */
let recording = false;
export const setRecording = (on: boolean) => { recording = on; };

/** The key press is the shortcut `id`. */
export function matches(e: KeyboardEvent | React.KeyboardEvent, id: string): boolean {
  if (e.metaKey || recording) return false;
  const k = keyOf(id);
  return !!k && eventCombo(e) === k;
}

/** Can be a shortcut: with Ctrl or Alt, or a function key. */
export function usable(combo: string): boolean {
  const parts = combo.split("+");
  const code = parts[parts.length - 1];
  return parts.includes("Ctrl") || parts.includes("Alt") || /^F\d+$/.test(code);
}

/** What else the combination does, if anything: another shortcut of the app, or a key Claude Code or the editor use. */
export function conflictOf(id: string, combo: string, o: Record<string, string>): string | null {
  const me = SHORTCUTS.find((s) => s.id === id)!;
  for (const s of SHORTCUTS) {
    // The others are caught everywhere, also in the editor: the same keys always clash.
    if (s.id !== id && keyOf(s.id, o) === combo) return s.label();
  }
  if (me.global) return null;
  if (me.area !== "editor" && CLAUDE_KEYS[combo]) return CLAUDE_KEYS[combo]();
  if (EDITOR_KEYS[combo]) return EDITOR_KEYS[combo]();
  return null;
}

// ---- how a combination is shown ---------------------------------------------------

let layout: Map<string, string> | null = null;
/** The keyboard's own characters (the key above Tab is "\" on an Italian keyboard). */
export async function loadKeyboardLayout() {
  try {
    const kb = (navigator as unknown as { keyboard?: { getLayoutMap: () => Promise<Map<string, string>> } }).keyboard;
    if (kb) layout = await kb.getLayoutMap();
  } catch { /* the default names */ }
}

const NAMES: Record<string, () => string> = {
  Space: () => t("Space"), Enter: () => t("Enter"), Escape: () => "Esc", Tab: () => "Tab", Backspace: () => "⌫", Delete: () => t("Del"),
  ArrowUp: () => "↑", ArrowDown: () => "↓", ArrowLeft: () => "←", ArrowRight: () => "→", Home: () => t("Home"), End: () => t("End"),
  PageUp: () => t("PgUp"), PageDown: () => t("PgDn"), Insert: () => t("Ins"),
  Backquote: () => "`", Minus: () => "-", Equal: () => "=", BracketLeft: () => "[", BracketRight: () => "]", Backslash: () => "\\",
  Semicolon: () => ";", Quote: () => "'", Comma: () => ",", Period: () => ".", Slash: () => "/", IntlBackslash: () => "<",
};

/** One key's name: "Ctrl", "Shift" ("Maiusc"), "G", "\"… */
export function keyName(part: string): string {
  if (part === "Ctrl" || part === "Alt") return part;
  if (part === "Shift") return t("Shift");
  const fromLayout = layout?.get(part);
  if (fromLayout && !/^\s$/.test(fromLayout)) return fromLayout.toUpperCase();
  if (/^Key[A-Z]$/.test(part)) return part.slice(3);
  if (/^Digit\d$/.test(part)) return part.slice(5);
  if (/^Numpad/.test(part)) return `Num ${part.slice(6)}`;
  return NAMES[part]?.() ?? part;
}
export const keyParts = (combo: string) => (combo ? combo.split("+").map(keyName) : []);
/** "Ctrl+Alt+G", for tooltips. */
export const keyLabel = (combo: string) => keyParts(combo).join("+");
/** The current keys of a shortcut, for tooltips: "Save (Ctrl+S)". */
export const withKey = (label: string, id: string) => { const k = keyOf(id); return k ? `${label} (${keyLabel(k)})` : label; };

/** The global shortcut registered last (so it isn't registered twice). */
let registered: string | null = null;
/** Registers the global shortcut (outside the app) in place of the old one; fails when another program owns it. */
export async function setGlobalKey(combo: string) {
  if (combo === registered) return;
  registered = combo;
  await invoke("global_hotkey_set", { combo });
}
