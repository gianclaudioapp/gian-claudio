// The terminal panel next to Claude: each context's shells (tabs), which one
// is shown, whether the panel is open, and dragging its size.
import { MouseEvent as ReactMouseEvent, MutableRefObject, RefObject, useRef, useState } from "react";
import type { ShellInfo } from "./api";
import { newId, workingDir, type AppState, type Context } from "./model";
import type { ContextShells } from "./ShellPanel";
import { terminalActions, type LaunchSpec } from "./Terminal";

interface Deps {
  runs: Record<string, LaunchSpec>;
  /** The tab shown now. */
  activeRef: MutableRefObject<string | null>;
  /** The box holding Claude's terminal and the panel (for dragging the size). */
  workRef: RefObject<HTMLDivElement | null>;
  state: AppState | null;
  update: (fn: (s: AppState) => AppState) => void;
}

export function useShells({ runs, activeRef, workRef, state, update }: Deps) {
  const [shells, setShells] = useState<Record<string, ContextShells>>({});
  const [shellList, setShellList] = useState<ShellInfo[]>([]);
  /** The shell to focus when it appears (just opened or picked), not on a context switch. */
  const shellFocus = useRef<string | null>(null);

  /** Open one more shell for the context, in its working folder, and show the panel. */
  function addShell(ctx: Context) {
    const info = shellList.find((s) => s.id === (ctx.shell ?? "powershell") && s.available)
      ?? shellList.find((s) => s.id === "powershell");
    const ptyId = `shell-${newId()}`;
    shellFocus.current = ptyId;
    const tab = {
      ptyId, shellId: info?.id ?? "powershell", title: null,
      spec: { ptyId, cwd: workingDir(ctx), args: [], env: info?.env ?? {}, program: info?.argv.length ? info.argv : ["powershell.exe", "-NoLogo"] },
    };
    setShells((all) => {
      const cs = all[ctx.id] ?? { tabs: [], active: null, open: true };
      return { ...all, [ctx.id]: { tabs: [...cs.tabs, tab], active: ptyId, open: true } };
    });
  }

  function patchShells(ctxId: string, fn: (cs: ContextShells) => ContextShells) {
    setShells((all) => (all[ctxId] ? { ...all, [ctxId]: fn(all[ctxId]) } : all));
  }

  /** A context is gone: unmounting its terminals ends its shells. */
  function dropShells(ctxId: string) {
    setShells((all) => {
      if (!all[ctxId]) return all;
      const next = { ...all };
      delete next[ctxId];
      return next;
    });
  }

  /** Back to Claude's terminal when the panel goes away. */
  function focusClaude(ctxId: string) {
    const ptyId = runs[ctxId]?.ptyId;
    if (ptyId) setTimeout(() => terminalActions.get(ptyId)?.focus(), 0);
  }

  /** Show or hide the panel; the first time it starts a shell. */
  function toggleShell(ctx: Context) {
    const cs = shells[ctx.id];
    if (!cs || cs.tabs.length === 0) addShell(ctx);
    else {
      if (!cs.open) shellFocus.current = cs.active;
      else focusClaude(ctx.id);
      patchShells(ctx.id, (c) => ({ ...c, open: !c.open }));
    }
  }

  function closeShell(ctxId: string, ptyId: string) {
    if (shells[ctxId]?.tabs.length === 1 && ctxId === activeRef.current) focusClaude(ctxId);
    patchShells(ctxId, (cs) => {
      const tabs = cs.tabs.filter((x) => x.ptyId !== ptyId);
      const i = cs.tabs.findIndex((x) => x.ptyId === ptyId);
      const active = cs.active === ptyId ? (tabs[Math.min(i, tabs.length - 1)]?.ptyId ?? null) : cs.active;
      return { tabs, active, open: cs.open && tabs.length > 0 };
    });
  }

  /** Drag the handle between Claude and the panel. */
  function resizeShell(e: ReactMouseEvent) {
    e.preventDefault();
    const box = workRef.current?.getBoundingClientRect();
    if (!box || !state) return;
    const side = state.settings.shellPanel?.side ?? "bottom";
    const move = (ev: MouseEvent) => {
      const size = side === "bottom"
        ? Math.min(box.height - 150, Math.max(120, box.bottom - ev.clientY - 4))
        : Math.min(box.width - 320, Math.max(260, box.right - ev.clientX - 4));
      update((s) => ({ ...s, settings: { ...s.settings, shellPanel: { side, size: Math.round(size) } } }));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove(side === "bottom" ? "resizing-row" : "resizing-col");
    };
    document.body.classList.add(side === "bottom" ? "resizing-row" : "resizing-col");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  return { shells, shellList, setShellList, shellFocus, addShell, patchShells, dropShells, focusClaude, toggleShell, closeShell, resizeShell };
}
