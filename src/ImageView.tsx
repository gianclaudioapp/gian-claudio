import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons";
import { t } from "./i18n";
import { useEscape } from "./escape";
import { keepInside } from "./ui";
import { extOf } from "./formats";
import { FILTERS, ImageRenderer, type Background, type Channel, type Filter } from "./imageGl";
import { UPSCALE_MAX_PIXELS, upscale2x } from "./pixelScale";

interface Props {
  src: string;
  size: number;
  name: string;
  path: string;
  /** Where the image's tools go: the file tab's top bar. */
  slot: HTMLElement | null;
}

/** Space around the image, CSS px. */
const PAD = 24;
const MAX_ZOOM = 64;
/** Images up to this size (each side) start with Nearest. */
const SMALL = 256;
/** Pixels read for the color under the mouse and for the upscalers. */
const READ_MAX_PIXELS = 16_000_000;

interface FilePrefs { filter?: Filter; channel?: Channel }
const prefsKey = (path: string) => `gc.image:${path.toLowerCase()}`;
function loadPrefs(path: string): FilePrefs {
  try { return JSON.parse(localStorage.getItem(prefsKey(path)) ?? "{}"); } catch { return {}; }
}
function savePrefs(path: string, p: FilePrefs) {
  try { localStorage.setItem(prefsKey(path), JSON.stringify(p)); } catch { /* full: not worth an error */ }
}
const loadGlobal = <T extends string>(key: string, fallback: T): T => (localStorage.getItem(key) as T | null) ?? fallback;

const BACKGROUNDS: { id: Background; label: string }[] = [
  { id: "checker", label: "Checkerboard" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];
const CHANNELS: Channel[] = ["rgba", "r", "g", "b", "a"];

export function ImageView(p: Props) {
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [vp, setVp] = useState({ w: 0, h: 0 });
  const [prefs, setPrefs] = useState<FilePrefs>(() => loadPrefs(p.path));
  const [background, setBackground] = useState<Background>(() => loadGlobal("gc.image.bg", "checker"));
  const [grid, setGrid] = useState(() => localStorage.getItem("gc.image.grid") !== "0");
  const [gl, setGl] = useState<ImageRenderer | null | "none">(null);
  const [hover, setHover] = useState<{ x: number; y: number; rgba: [number, number, number, number] | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const img = useRef<HTMLImageElement | null>(null);
  const pixels = useRef<ImageData | null>(null);
  const upscaled = useRef<{ kind: Filter; ok: boolean } | null>(null);
  const anchor = useRef<{ mx: number; my: number; ix: number; iy: number } | null>(null);
  const frame = useRef(0);

  const isGif = extOf(p.name) === "gif";
  const small = !!natural && natural.w <= SMALL && natural.h <= SMALL;
  const filter: Filter = prefs.filter ?? (small ? "nearest" : "trilinear");
  const channel: Channel = prefs.channel ?? "rgba";
  const webgl = gl && gl !== "none" ? gl : null;
  const canUpscale = !!natural && natural.w * natural.h <= UPSCALE_MAX_PIXELS;

  // ---- load ----------------------------------------------------------------------
  useEffect(() => {
    let alive = true;
    const im = new Image();
    im.onload = () => {
      if (!alive) return;
      img.current = im;
      const w = im.naturalWidth || 300, h = im.naturalHeight || 150;
      setNatural({ w, h });
      if (w * h <= READ_MAX_PIXELS) {
        try {
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const x = c.getContext("2d", { willReadFrequently: true })!;
          x.drawImage(im, 0, 0, w, h);
          pixels.current = x.getImageData(0, 0, w, h);
        } catch { pixels.current = null; }
      }
    };
    im.src = p.src;
    return () => { alive = false; };
  }, [p.src]);

  // The renderer, once the image is there (GIFs stay an <img>, to keep moving).
  useEffect(() => {
    if (!natural || !canvas.current || isGif) { if (natural && isGif) setGl("none"); return; }
    const r = ImageRenderer.create(canvas.current);
    if (!r || natural.w > r.maxSize || natural.h > r.maxSize || !img.current) { r?.dispose(); setGl("none"); return; }
    r.setImage(img.current);
    upscaled.current = null;
    setGl(r);
    return () => { r.dispose(); setGl(null); };
  }, [natural]);

  // ---- the viewport ----------------------------------------------------------------
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setVp({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitZoom = natural && vp.w ? Math.min(1, (vp.w - PAD * 2) / natural.w, (vp.h - PAD * 2) / natural.h) : 1;
  const z = zoom === "fit" ? Math.max(fitZoom, 0.01) : zoom;
  const dispW = (natural?.w ?? 0) * z, dispH = (natural?.h ?? 0) * z;
  const spacerW = Math.max(dispW + PAD * 2, vp.w), spacerH = Math.max(dispH + PAD * 2, vp.h);
  const origin = () => {
    const el = scroller.current;
    return {
      x: spacerW > vp.w ? PAD - (el?.scrollLeft ?? 0) : (vp.w - dispW) / 2,
      y: spacerH > vp.h ? PAD - (el?.scrollTop ?? 0) : (vp.h - dispH) / 2,
    };
  };

  // Ctrl+wheel zooms around the mouse: keep that image point under it.
  useLayoutEffect(() => {
    const a = anchor.current, el = scroller.current;
    if (!a || !el) return;
    anchor.current = null;
    if (spacerW > vp.w) el.scrollLeft = PAD - (a.mx - a.ix * z);
    if (spacerH > vp.h) el.scrollTop = PAD - (a.my - a.iy * z);
  }, [z]);

  // ---- drawing -------------------------------------------------------------------
  function draw() {
    if (!webgl || !natural || !vp.w) return;
    const o = origin();
    webgl.draw(vp.w, vp.h, natural.w, natural.h, window.devicePixelRatio || 1, { zoom: z, originX: o.x, originY: o.y, filter, channel, background, grid });
  }
  const schedule = () => { cancelAnimationFrame(frame.current); frame.current = requestAnimationFrame(draw); };
  useEffect(() => {
    // An upscaler's image is made once, when first picked.
    if (webgl && (filter === "epx" || filter === "xbr") && upscaled.current?.kind !== filter) {
      const ok = canUpscale && !!pixels.current;
      if (ok) webgl.setUpscaled(upscale2x(pixels.current!, filter));
      upscaled.current = { kind: filter, ok };
    }
    schedule();
  });
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // ---- input -----------------------------------------------------------------------
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !natural) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      const o = origin();
      anchor.current = { mx, my, ix: (mx - o.x) / z, iy: (my - o.y) / z };
      setZoom(Math.min(MAX_ZOOM, Math.max(0.02, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15))));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });

  const drag = useRef<{ x: number; y: number; sl: number; st: number; moved: boolean } | null>(null);
  function pixelAt(e: React.PointerEvent) {
    const el = scroller.current;
    if (!el || !natural) return null;
    const r = el.getBoundingClientRect();
    const o = origin();
    const x = Math.floor((e.clientX - r.left - o.x) / z), y = Math.floor((e.clientY - r.top - o.y) / z);
    if (x < 0 || y < 0 || x >= natural.w || y >= natural.h) return null;
    const d = pixels.current;
    const i = (y * natural.w + x) * 4;
    return { x, y, rgba: d ? [d.data[i], d.data[i + 1], d.data[i + 2], d.data[i + 3]] as [number, number, number, number] : null };
  }
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || !scroller.current) return;
    drag.current = { x: e.clientX, y: e.clientY, sl: scroller.current.scrollLeft, st: scroller.current.scrollTop, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current, el = scroller.current;
    if (d && el) {
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
      if (d.moved) { el.scrollLeft = d.sl - dx; el.scrollTop = d.st - dy; }
    }
    setHover(pixelAt(e));
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) {
      const px = pixelAt(e);
      if (px?.rgba) { navigator.clipboard.writeText(hex(px.rgba)).catch(() => {}); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }
    }
  };

  // ---- choices ---------------------------------------------------------------------
  const setFilePref = (patch: FilePrefs) => { const next = { ...prefs, ...patch }; setPrefs(next); savePrefs(p.path, next); };
  const pickBg = (b: Background) => { setBackground(b); localStorage.setItem("gc.image.bg", b); };
  const toggleGrid = () => { setGrid((g) => { localStorage.setItem("gc.image.grid", g ? "0" : "1"); return !g; }); };
  const available = (f: Filter) => webgl ? (f !== "epx" && f !== "xbr") || (canUpscale && !!pixels.current) : f === "nearest" || f === "bilinear";
  const shownFilter: Filter = available(filter) ? filter : webgl ? "bilinear" : filter === "nearest" ? "nearest" : "bilinear";
  const filterName = FILTERS.find((f) => f.id === shownFilter)!.name;

  const fallback = gl === "none";
  const tools = (
    <div className="iv-tools">
      <Pop label={<><span className="l">{t("Filter")}</span>{filterName}</>} title={t("How the image's pixels are sampled when zoomed")} wide>
        {(close) => (["sample", "resample", "pixel"] as const).map((g) => (
          <div key={g} className="iv-grp">
            <div className="iv-gh">{g === "sample" ? t("Sampling") : g === "resample" ? t("Resampling") : t("Pixel art")}</div>
            {FILTERS.filter((f) => f.group === g).map((f) => (
              <button key={f.id} role="menuitemradio" aria-checked={shownFilter === f.id} className={`iv-it${shownFilter === f.id ? " on" : ""}`} disabled={!available(f.id)}
                title={!available(f.id) ? (fallback ? t("Needs WebGL 2 (not available here)") : t("Only for images up to 1 megapixel")) : undefined}
                onClick={() => { setFilePref({ filter: f.id }); close(); }}>
                <span className="ck">{shownFilter === f.id && <Icon name="check" size={13} />}</span>
                <b>{f.name}</b><small>{t(f.desc)}</small>
              </button>
            ))}
          </div>
        ))}
      </Pop>
      {!fallback && (
        <>
          <span className="iv-chs" role="radiogroup" aria-label={t("Channels")}>
            {CHANNELS.map((c) => (
              <button key={c} role="radio" aria-checked={channel === c} className={channel === c ? "on" : ""} title={c === "rgba" ? t("All channels") : c === "a" ? t("Alpha only (transparency), in gray") : t("Only the {c} channel, in gray", { c: c.toUpperCase() })}
                onClick={() => setFilePref({ channel: c })}>{c.toUpperCase()}</button>
            ))}
          </span>
          <button className={`ib${grid ? " on" : ""}`} aria-pressed={grid} title={t("Pixel grid (from 800%)")} onClick={toggleGrid}><Icon name="grid" size={15} /></button>
        </>
      )}
      <Pop label={<><span className="l">{t("Background")}</span><i className={`iv-sw bg-${background}`} /></>} title={t("Background behind transparent pixels")}>
        {(close) => BACKGROUNDS.map((b) => (
          <button key={b.id} role="menuitemradio" aria-checked={background === b.id} className={`iv-it sm${background === b.id ? " on" : ""}`} onClick={() => { pickBg(b.id); close(); }}>
            <span className="ck">{background === b.id && <Icon name="check" size={13} />}</span><i className={`iv-sw bg-${b.id}`} />{t(b.label)}
          </button>
        ))}
      </Pop>
      <span className="seg">
        <button className={zoom === "fit" ? "on" : ""} onClick={() => setZoom("fit")}>{t("Fit")}</button>
        <button className={zoom === 1 ? "on" : ""} onClick={() => setZoom(1)}>100%</button>
      </span>
    </div>
  );

  const fmt = extOf(p.name).toUpperCase().replace("JPEG", "JPG");
  const left = spacerW > vp.w ? PAD : (vp.w - dispW) / 2;
  const top = spacerH > vp.h ? PAD : (vp.h - dispH) / 2;
  const big = spacerW > vp.w || spacerH > vp.h;
  return (
    <div className="fv-img-wrap">
      {p.slot && createPortal(tools, p.slot)}
      <div className="iv-stage">
        <div ref={scroller} className={`iv-scroll${big ? " pan" : ""}`} onScroll={schedule}
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setHover(null)}>
          <div style={{ width: spacerW, height: spacerH, position: "relative" }}>
            {fallback && natural && (
              <img src={p.src} alt={p.name} draggable={false} className={`iv-img bg-${background}`}
                style={{ left, top, width: dispW, height: dispH, imageRendering: shownFilter === "nearest" ? "pixelated" : "auto" }} />
            )}
          </div>
        </div>
        <canvas ref={canvas} className="iv-canvas" style={{ width: vp.w, height: vp.h, display: fallback ? "none" : undefined }} />
      </div>
      <div className="fv-status">
        {natural && <span>{natural.w} × {natural.h}</span>}
        <span>{fmt}</span>
        <span>{fileSize(p.size)}</span>
        {hover && (
          <span className="iv-px">
            x {hover.x}, y {hover.y}
            {hover.rgba && <><i style={{ background: `rgba(${hover.rgba[0]},${hover.rgba[1]},${hover.rgba[2]},${hover.rgba[3] / 255})` }} />{hex(hover.rgba)} · α {hover.rgba[3]}</>}
          </span>
        )}
        <span className="r">
          {copied && <span className="ok"><Icon name="check" size={12} />{t("Color copied")}</span>}
          <span>{t("Zoom {n}%", { n: Math.round(z * 100) })}</span>
        </span>
      </div>
    </div>
  );
}

function hex([r, g, b, a]: [number, number, number, number]): string {
  const h = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}${a < 255 ? h(a) : ""}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** A small dropdown in the top bar. */
function Pop({ label, title, wide, children }: { label: ReactNode; title: string; wide?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEscape(() => { setOpen(false); trigger.current?.focus(); }, open);
  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLButtonElement>('[aria-checked="true"], button:not(:disabled)')?.focus();
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  const arrows = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>(".iv-pop button:not(:disabled)") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };
  return (
    <div className="iv-dd" ref={ref}>
      <button ref={trigger} className={`iv-sel${open ? " on" : ""}`} title={title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {label}<Icon name="chevronDown" size={12} />
      </button>
      {open && <div className={`iv-pop${wide ? " wide" : ""}`} role="menu" ref={keepInside} onKeyDown={arrows}>{children(() => setOpen(false))}</div>}
    </div>
  );
}
