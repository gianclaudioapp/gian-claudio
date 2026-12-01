/**
 * Call `fn` every `ms`: never twice at once (a slow call makes the next tick
 * wait instead of piling up), errors swallowed (the next tick tries again), and
 * skipped while the window is hidden or minimized, unless `always` (the hook
 * status that drives notifications). Returns the function that stops it.
 */
export function poll(fn: () => unknown, ms: number, opts: { always?: boolean; now?: boolean } = {}): () => void {
  let busy = false;
  let stopped = false;
  const tick = async () => {
    if (busy || stopped || (!opts.always && document.hidden)) return;
    busy = true;
    try {
      await fn();
    } catch {
      /* the next tick tries again */
    } finally {
      busy = false;
    }
  };
  if (opts.now !== false) tick();
  const timer = setInterval(tick, ms);
  // Back in view: catch up at once instead of waiting for the next tick.
  const onShow = () => { if (!document.hidden) tick(); };
  document.addEventListener("visibilitychange", onShow);
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onShow);
  };
}
