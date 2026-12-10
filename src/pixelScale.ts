/* Pixel-art upscalers, done once on the CPU: they turn an image into one twice
   as large, then shown with Nearest. Input and output are RGBA, not premultiplied. */

export type Upscaler = "epx" | "xbr";

/** Images up to this many pixels can be upscaled (pixel art is small). */
export const UPSCALE_MAX_PIXELS = 1_000_000;

export function upscale2x(src: ImageData, kind: Upscaler): ImageData {
  return kind === "epx" ? epx(src) : xbr(src);
}

/** Scale2x / EPX: each pixel becomes 4, taking a neighbor's color where two neighbors agree. */
function epx(src: ImageData): ImageData {
  const { width: w, height: h } = src;
  const s = new Uint32Array(src.data.buffer, src.data.byteOffset, w * h);
  const out = new ImageData(w * 2, h * 2);
  const o = new Uint32Array(out.data.buffer);
  const at = (x: number, y: number) => s[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = s[y * w + x];
      const a = at(x, y - 1), b = at(x + 1, y), c = at(x - 1, y), d = at(x, y + 1);
      const i = y * 2 * (w * 2) + x * 2;
      o[i] = c === a && c !== d && a !== b ? a : p;
      o[i + 1] = a === b && a !== c && b !== d ? b : p;
      o[i + w * 2] = d === c && d !== b && c !== a ? c : p;
      o[i + w * 2 + 1] = b === d && b !== a && d !== c ? d : p;
    }
  }
  return out;
}

/** xBR (level 1, 2×): finds edges by comparing the color distances along both diagonals
   of each corner, and blends the corner toward the side the edge runs along. */
function xbr(src: ImageData): ImageData {
  const { width: w, height: h } = src;
  const d8 = src.data;
  const n = w * h;
  // YUV of every pixel, for the distance xBR uses.
  const Y = new Float32Array(n), U = new Float32Array(n), V = new Float32Array(n), A = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = d8[i * 4], g = d8[i * 4 + 1], b = d8[i * 4 + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    U[i] = -0.169 * r - 0.331 * g + 0.5 * b;
    V[i] = 0.5 * r - 0.419 * g - 0.081 * b;
    A[i] = d8[i * 4 + 3];
  }
  const idx = (x: number, y: number) => Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x));
  const dist = (i: number, j: number) =>
    48 * Math.abs(Y[i] - Y[j]) + 7 * Math.abs(U[i] - U[j]) + 6 * Math.abs(V[i] - V[j]) + 32 * Math.abs(A[i] - A[j]);

  const out = new ImageData(w * 2, h * 2);
  const o = out.data;
  const W2 = w * 2;
  // The four corners: the bottom-right case, rotated. (u, v) → offset.
  const rot: ((u: number, v: number) => [number, number])[] = [
    (u, v) => [u, v],
    (u, v) => [-v, u],
    (u, v) => [-u, -v],
    (u, v) => [v, -u],
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const e = y * w + x;
      for (const r of rot) {
        const P = (u: number, v: number) => { const [dx, dy] = r(u, v); return idx(x + dx, y + dy); };
        const B = P(0, -1), C = P(1, -1), D = P(-1, 0), F = P(1, 0), G = P(-1, 1), H = P(0, 1), I = P(1, 1);
        const F4 = P(2, 0), I4 = P(2, 1), H5 = P(0, 2), I5 = P(1, 2);
        const [cx, cy] = r(1, 1);
        const ox = x * 2 + (cx > 0 ? 1 : 0), oy = y * 2 + (cy > 0 ? 1 : 0);
        const k = (oy * W2 + ox) * 4;
        let from = e, to = e, mix = 0;
        if (dist(e, F) > 0 && dist(e, H) > 0) {
          const wd1 = dist(e, C) + dist(e, G) + dist(I, F4) + dist(I, H5) + 4 * dist(H, F);
          const wd2 = dist(H, D) + dist(H, I5) + dist(F, I4) + dist(F, B) + 4 * dist(e, I);
          if (wd1 < wd2) { to = dist(e, F) <= dist(e, H) ? F : H; mix = 0.5; }
        }
        for (let c = 0; c < 4; c++) o[k + c] = d8[from * 4 + c] * (1 - mix) + d8[to * 4 + c] * mix;
      }
    }
  }
  return out;
}
