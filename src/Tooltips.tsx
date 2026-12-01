// The app's own tooltips, instead of Windows' ones. Elements keep using the
// plain `title` attribute: on hover (or keyboard focus) it is moved to
// `data-tip`, so the system tooltip never shows, and drawn here, in the app's
// style, above the element (below when there's no room), inside the window.
import { useEffect, useRef, useState } from "react";

const DELAY = 450;
/** Moving from one tooltip to the next shows it at once. */
const WARM = 300;
const MARGIN = 8;

type Tip = { text: string; rect: DOMRect };

/** The element whose tooltip applies at `node`, its `title` moved to `data-tip`. */
function owner(node: EventTarget | null): HTMLElement | null {
  const el = node instanceof Element ? node.closest<HTMLElement>("[title], [data-tip]") : null;
  if (!el || el.closest(".xterm")) return null;
  const title = el.getAttribute("title");
  if (title !== null) {
    if (title) el.dataset.tip = title;
    else delete el.dataset.tip;
    el.removeAttribute("title");
    // An icon-only button was named by its title: keep that name for screen readers.
    if (title && !el.hasAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", title);
  }
  return el.dataset.tip ? el : null;
}

export function Tooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let target: HTMLElement | null = null;
    let timer: number | undefined;
    let watch: number | undefined;
    let hiddenAt = 0;

    const hide = () => {
      window.clearTimeout(timer);
      window.clearInterval(watch);
      if (target) hiddenAt = Date.now();
      target = null;
      setTip(null);
    };
    const show = (el: HTMLElement, now: boolean) => {
      window.clearTimeout(timer);
      target = el;
      const open = () => {
        if (target !== el || !document.contains(el) || !el.dataset.tip) return;
        setTip({ text: el.dataset.tip, rect: el.getBoundingClientRect() });
        // Gone from under the pointer without a pointerout (re-rendered, closed): hide.
        window.clearInterval(watch);
        watch = window.setInterval(() => { if (!document.contains(el)) hide(); }, 300);
      };
      if (now || Date.now() - hiddenAt < WARM) open();
      else timer = window.setTimeout(open, DELAY);
    };

    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = owner(e.target);
      if (el === target) return;
      hide();
      if (el) show(el, false);
    };
    const out = (e: PointerEvent) => {
      if (target && !(e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) hide();
    };
    // Keyboard focus shows it too (only when focus came from the keyboard).
    const focus = (e: FocusEvent) => {
      const el = e.target instanceof HTMLElement && e.target.matches(":focus-visible") ? owner(e.target) : null;
      if (el && el === e.target) show(el, false);
    };
    const away = () => hide();

    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerout", out, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", away, true);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", away, true);
    document.addEventListener("wheel", away, true);
    window.addEventListener("blur", away);
    return () => {
      hide();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", away, true);
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", away, true);
      document.removeEventListener("wheel", away, true);
      window.removeEventListener("blur", away);
    };
  }, []);

  // Placed once its size is known: above, else below; kept inside the window.
  useEffect(() => {
    const el = box.current;
    if (!tip || !el) { setPos(null); return; }
    const { width, height } = el.getBoundingClientRect();
    const r = tip.rect;
    const above = r.top - height - 6;
    const top = above >= MARGIN ? above : Math.min(r.bottom + 6, window.innerHeight - height - MARGIN);
    const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - width / 2, window.innerWidth - width - MARGIN));
    setPos({ left, top });
  }, [tip]);

  if (!tip) return null;
  return (
    <div ref={box} className="app-tip" role="tooltip" style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: 0 }}>
      {tip.text}
    </div>
  );
}
