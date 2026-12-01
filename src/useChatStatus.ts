// What the running chats report back: their hooks' state (working, waiting,
// idle) with the notifications it drives, and Claude Code's status line
// (context fill per chat, plan limits per account) and chat titles.
import { MutableRefObject, useEffect, useRef, useState } from "react";
import { AccountLimits, ContextLine, HookStatus, api } from "./api";
import { t } from "./i18n";
import type { Account, AppState, Context } from "./model";
import { workingDir } from "./model";
import { poll } from "./poll";
import type { LaunchSpec } from "./Terminal";

export type HookState = "working" | "waiting" | "idle";

interface Deps {
  runs: Record<string, LaunchSpec>;
  runsRef: MutableRefObject<Record<string, LaunchSpec>>;
  stateRef: MutableRefObject<AppState | null>;
  accountOf: (id: string) => Account;
  ctxById: (id: string | null) => Context | undefined;
  /** A title Claude Code wrote for a chat (generated, or set with /rename). */
  onTitle: (tabId: string, title: string, fromTranscript: boolean) => void;
}

export function useChatStatus(deps: Deps) {
  const [hook, setHook] = useState<Record<string, HookState>>({});
  /** The hooks' last report per chat (what it's doing, what it asks). */
  const [hookInfo, setHookInfo] = useState<Record<string, HookStatus>>({});
  const [lines, setLines] = useState<Record<string, ContextLine>>({});
  const [limits, setLimits] = useState<Record<string, AccountLimits>>({});
  // The latest callbacks, for the polls that live across renders.
  const cb = useRef(deps);
  cb.current = deps;

  // Context fill per chat and plan limits per account, from Claude Code's status line.
  useEffect(() => poll(async () => {
    const { runsRef, stateRef, accountOf } = cb.current;
    const entries = Object.entries(runsRef.current).filter(([id]) => !id.startsWith("aux:"));
    const [l, lim] = await Promise.all([
      api.statusLineRead(entries.map(([, s]) => s.ptyId)),
      api.accountLimitsRead((stateRef.current?.accounts ?? []).map((a) => a.id)),
    ]);
    const byTab: Record<string, ContextLine> = {};
    for (const [tabId, spec] of entries) if (l[spec.ptyId]) byTab[tabId] = l[spec.ptyId];
    setLines((old) => (JSON.stringify(old) === JSON.stringify(byTab) ? old : byTab));
    setLimits((old) => (JSON.stringify(old) === JSON.stringify(lim) ? old : lim));
    // Chat titles Claude Code writes in the transcript (generated, or set with /rename).
    const naming = (stateRef.current?.contexts ?? []).filter((c) => runsRef.current[c.id] && c.chat && !c.chat.nameLocked);
    const titles = await api.sessionTitles(naming.map((c) => ({
      configDir: accountOf(c.accountId).configDir, cwd: workingDir(c), sessionId: c.chat!.sessionId,
    })));
    for (const c of naming) {
      const title = titles[c.chat!.sessionId];
      if (title) cb.current.onTitle(c.id, title, true);
    }
  }, 2000), []);

  // Always, even with the window hidden: it drives the "Claude is done" notifications.
  const prevHook = useRef<Record<string, HookState>>({});
  const { runs } = deps;
  useEffect(() => poll(async () => {
    const entries = Object.entries(runs).filter(([id]) => !id.startsWith("aux:"));
    if (entries.length === 0) return;
    const read = await api.statusRead(entries.map(([, s]) => s.ptyId));
    const next: Record<string, HookState> = {};
    const info: Record<string, HookStatus> = {};
    for (const [tabId, spec] of entries) {
      const st = read[spec.ptyId]?.state as HookState | undefined;
      if (st) next[tabId] = st;
      if (read[spec.ptyId]) info[tabId] = read[spec.ptyId];
    }
    setHookInfo((h) => (JSON.stringify(h) === JSON.stringify(info) ? h : info));
    // Notify when a chat stops working while the user is looking elsewhere.
    const { stateRef, ctxById } = cb.current;
    for (const [tabId, st] of Object.entries(next)) {
      const before = prevHook.current[tabId];
      if (before === st || (st !== "idle" && st !== "waiting") || (before !== "working" && st === "idle")) continue;
      const looking = document.hasFocus() && stateRef.current?.activeTab === tabId;
      const ctx = ctxById(tabId);
      if (!looking && ctx) {
        api.notify(
          st === "waiting" ? t("{context}: Claude is waiting for you", { context: ctx.name }) : t("{context}: Claude is done", { context: ctx.name }),
          ctx.chat?.name ?? "",
        );
      }
    }
    prevHook.current = next;
    setHook((h) => (JSON.stringify(h) === JSON.stringify(next) ? h : next));
  }, 700, { always: true, now: false }), [runs]);

  /** A chat (re)started: forget what its previous run reported. */
  function forget(tabId: string) {
    setHook((h) => {
      if (!(tabId in h)) return h;
      const next = { ...h };
      delete next[tabId];
      return next;
    });
  }

  return { hook, hookInfo, lines, limits, forget };
}
