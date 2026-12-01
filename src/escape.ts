// Escape closes one thing at a time: the popup or dialog opened last. Each one
// registers here while open; a single listener, added before any other (so
// before the terminals' own), calls only the top one and stops the key there,
// so it neither closes what lies below nor reaches Claude's terminal.
import { useEffect, useRef } from "react";

const stack: { current: () => void }[] = [];

window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || stack.length === 0 || e.defaultPrevented) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stack[stack.length - 1].current();
  },
  true,
);

/** While `active`, Escape calls `onEscape` (when this is the topmost one open). */
export function useEscape(onEscape: () => void, active = true) {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const entry = { current: () => ref.current() };
    stack.push(entry);
    return () => {
      const i = stack.lastIndexOf(entry);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [active]);
}
