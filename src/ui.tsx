import { ReactNode, RefObject, useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import { t } from "./i18n";
import { useEscape } from "./escape";

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Keyboard focus stays inside a modal while it is open (Tab cycles within it,
 * so keys never reach the terminal behind), and goes back where it was after.
 */
export function useModalFocus(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const box = ref.current;
    if (box && !box.contains(document.activeElement)) {
      (box.querySelector<HTMLElement>("[autofocus]") ?? box.querySelector<HTMLElement>(FOCUSABLE) ?? box).focus();
    }
    const trap = (e: KeyboardEvent) => {
      const el = ref.current;
      if (!el) return;
      if (e.key !== "Tab") {
        // Typing while focus slipped out (e.g. a click on the backdrop) goes back in.
        if (!el.contains(document.activeElement)) el.focus();
        return;
      }
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
      if (items.length === 0) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      const inside = el.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", trap, true);
    return () => {
      window.removeEventListener("keydown", trap, true);
      if (before && document.contains(before)) before.focus();
    };
  }, [ref]);
}

/**
 * Callback ref for a popup opened under a chip or button: shifts it sideways when
 * it would stick out of the window, and again whenever its size or the window's
 * changes. (Heights are capped in CSS, so its body scrolls instead.)
 */
export function keepInside(el: HTMLElement | null) {
  if (!el) return;
  const fit = () => {
    el.style.translate = "";
    const r = el.getBoundingClientRect();
    const dx = r.right > window.innerWidth - 8 ? window.innerWidth - 8 - r.right : 0;
    const shift = Math.max(dx, 8 - r.left);
    if (shift) el.style.translate = `${shift}px 0`;
  };
  fit();
  const ro = new ResizeObserver(fit);
  ro.observe(el);
  window.addEventListener("resize", fit);
  return () => {
    ro.disconnect();
    window.removeEventListener("resize", fit);
  };
}

/** Modal shell: dimmed backdrop, Esc / backdrop click to close. */
export function Dialog({ title, lead, onClose, children, width = 560 }: {
  title: string; lead?: string; onClose: () => void; children: ReactNode; width?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEscape(onClose);
  useModalFocus(box);
  return (
    <div className="ov" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} style={{ width }}>
        <div className="dh">
          <div>
            <h2>{title}</h2>
            {lead && <p>{lead}</p>}
          </div>
          <button className="icon-btn" title={t("Close")} onClick={onClose}><Icon name="x" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Confirm({ title, text, confirmLabel, cancelLabel, danger, onConfirm, onClose }: {
  title: string; text: ReactNode; confirmLabel: string; cancelLabel?: string; danger?: boolean; onConfirm: () => void; onClose: () => void;
}) {
  return (
    <Dialog title={title} onClose={onClose} width={460}>
      <div className="dbody">{text}</div>
      <div className="dfoot">
        <div className="right">
          <button className="btn ghost" onClick={onClose}>{cancelLabel ?? t("Cancel")}</button>
          <button className={`btn ${danger ? "danger" : "pri"}`} autoFocus onClick={() => { onConfirm(); onClose(); }}>{confirmLabel}</button>
        </div>
      </div>
    </Dialog>
  );
}

type MenuItem = { label: string; icon?: Parameters<typeof Icon>[0]["name"]; danger?: boolean; disabled?: boolean; onClick: () => void };

/** Right-click menu at the pointer, kept inside the window. */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useEscape(onClose);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      const r = el.getBoundingClientRect();
      setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.min(y, window.innerHeight - r.height - 8) });
      el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", onClose);
    };
  }, [x, y, onClose]);
  return (
    <div ref={ref} className="menu ctx-menu" role="menu" style={pos} onContextMenu={(e) => e.preventDefault()} onKeyDown={arrows}>
      {items.map((it) => (
        <button key={it.label} role="menuitem" className={it.danger ? "danger" : ""} disabled={it.disabled}
          onClick={() => { onClose(); it.onClick(); }}>
          {it.icon && <Icon name={it.icon} size={15} />}{it.label}
        </button>
      ))}
    </div>
  );
}

/** Up / Down move between a menu's items, Home / End to the first / last. */
function arrows(e: React.KeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
  if (items.length === 0) return;
  e.preventDefault();
  const i = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
    : e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
  items[next].focus();
}

/** Small dropdown menu anchored to its trigger button. */
export function Menu({ items }: { items: { label: string; icon?: Parameters<typeof Icon>[0]["name"]; danger?: boolean; disabled?: boolean; title?: string; hint?: string; onClick: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEscape(() => { setOpen(false); trigger.current?.focus(); }, open);
  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  return (
    // stopPropagation: menus also sit inside clickable rows (sidebar items).
    <div className={`menu-wrap${open ? " open" : ""}`} ref={ref} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button ref={trigger} className="icon-btn" title={t("More actions")} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="dots" />
      </button>
      {open && (
        <div className="menu" role="menu" ref={keepInside} onKeyDown={arrows}>
          {items.map((it) => (
            <button key={it.label} role="menuitem" className={it.danger ? "danger" : ""} disabled={it.disabled} title={it.title}
              onClick={() => { setOpen(false); it.onClick(); }}>
              {it.icon && <Icon name={it.icon} size={15} />}{it.label}{it.hint && <kbd className="menu-hint">{it.hint}</kbd>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
