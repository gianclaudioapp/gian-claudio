/* The image viewer's renderer: WebGL 2, one full-canvas triangle, and a fragment
   shader that samples the image with the chosen filter. Textures hold premultiplied
   alpha, so filters don't bleed the color of transparent pixels. */

export type Filter = "nearest" | "bilinear" | "trilinear" | "catmull" | "bspline" | "lanczos" | "sharp" | "epx" | "xbr";
export type Channel = "rgba" | "r" | "g" | "b" | "a";
export type Background = "checker" | "light" | "dark";

export const FILTERS: { id: Filter; name: string; desc: string; group: "sample" | "resample" | "pixel" }[] = [
  { id: "nearest", name: "Nearest", desc: "sharp pixels, no blending", group: "sample" },
  { id: "bilinear", name: "Bilinear", desc: "average of the 4 nearest: soft", group: "sample" },
  { id: "trilinear", name: "Trilinear", desc: "bilinear + mipmaps: clean when shrunk", group: "sample" },
  { id: "catmull", name: "Bicubic · Catmull-Rom", desc: "16 nearest: sharper than bilinear", group: "resample" },
  { id: "bspline", name: "Bicubic · B-spline", desc: "16 nearest: smoother, slightly blurred", group: "resample" },
  { id: "lanczos", name: "Lanczos-3", desc: "the most faithful on photos", group: "resample" },
  { id: "sharp", name: "Sharp bilinear", desc: "sharp pixels at any zoom, even not whole", group: "pixel" },
  { id: "epx", name: "Scale2x · EPX", desc: "rounds the stepped diagonals", group: "pixel" },
  { id: "xbr", name: "xBR", desc: "smooth curves, almost vector-like", group: "pixel" },
];
const FILTER_CODE: Record<Filter, number> = { nearest: 0, bilinear: 1, trilinear: 2, catmull: 3, bspline: 4, lanczos: 5, sharp: 6, epx: 7, xbr: 7 };
const CHANNEL_CODE: Record<Channel, number> = { rgba: 0, r: 1, g: 2, b: 3, a: 4 };
const BG_CODE: Record<Background, number> = { checker: 0, light: 1, dark: 2 };

const VS = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;   // the image, premultiplied, with mipmaps
uniform sampler2D uUp;    // the image upscaled 2x on the CPU (EPX, xBR)
uniform vec2 uSize;       // image size, pixels
uniform float uZoom;      // CSS px per image pixel
uniform vec2 uOrigin;     // image's top-left corner in the canvas, CSS px
uniform float uDpr;
uniform float uH;         // canvas height, device px
uniform int uFilter;
uniform int uChannel;
uniform int uBg;
uniform bool uGrid;
out vec4 o;

vec4 px(ivec2 q) { return texelFetch(uTex, clamp(q, ivec2(0), ivec2(uSize) - 1), 0); }

float mitchell(float x, float B, float C) {
  x = abs(x);
  if (x < 1.0) return ((12.0 - 9.0 * B - 6.0 * C) * x * x * x + (-18.0 + 12.0 * B + 6.0 * C) * x * x + (6.0 - 2.0 * B)) / 6.0;
  if (x < 2.0) return ((-B - 6.0 * C) * x * x * x + (6.0 * B + 30.0 * C) * x * x + (-12.0 * B - 48.0 * C) * x + (8.0 * B + 24.0 * C)) / 6.0;
  return 0.0;
}
vec4 cubic(vec2 t, float B, float C) {
  vec2 s = t - 0.5; vec2 b = floor(s); vec2 f = s - b;
  vec4 sum = vec4(0.0); float ws = 0.0;
  for (int j = -1; j <= 2; j++) {
    float wy = mitchell(float(j) - f.y, B, C);
    for (int i = -1; i <= 2; i++) {
      float w = mitchell(float(i) - f.x, B, C) * wy;
      sum += px(ivec2(b) + ivec2(i, j)) * w; ws += w;
    }
  }
  return sum / ws;
}
float sinc(float x) { if (abs(x) < 1e-5) return 1.0; float a = 3.14159265 * x; return sin(a) / a; }
vec4 lanczos(vec2 t) {
  vec2 s = t - 0.5; vec2 b = floor(s); vec2 f = s - b;
  vec4 sum = vec4(0.0); float ws = 0.0;
  for (int j = -2; j <= 3; j++) {
    float dy = float(j) - f.y; float wy = sinc(dy) * sinc(dy / 3.0);
    for (int i = -2; i <= 3; i++) {
      float dx = float(i) - f.x; float w = sinc(dx) * sinc(dx / 3.0) * wy;
      sum += px(ivec2(b) + ivec2(i, j)) * w; ws += w;
    }
  }
  return sum / ws;
}
// Sharp bilinear: nearest up to the whole zoom, bilinear only across the pixel's edge.
vec4 sharp(vec2 t) {
  float sc = max(floor(uZoom * uDpr), 1.0);
  vec2 fl = floor(t); vec2 c = fract(t) - 0.5;
  float rr = 0.5 - 0.5 / sc;
  vec2 f = (c - clamp(c, -rr, rr)) * sc + 0.5;
  return textureLod(uTex, (fl + f) / uSize, 0.0);
}

void main() {
  vec2 css = vec2(gl_FragCoord.x, uH - gl_FragCoord.y) / uDpr;
  vec2 rel = css - uOrigin;
  vec2 t = rel / uZoom;
  if (t.x < 0.0 || t.y < 0.0 || t.x >= uSize.x || t.y >= uSize.y) { o = vec4(0.0); return; }
  vec2 uv = t / uSize;
  vec4 c;
  if (uFilter == 0) c = px(ivec2(floor(t)));
  else if (uFilter == 1) c = textureLod(uTex, uv, 0.0);
  else if (uFilter == 2) {
    float g = 1.0 / (uZoom * uDpr);
    c = textureGrad(uTex, uv, vec2(g / uSize.x, 0.0), vec2(0.0, g / uSize.y));
  }
  else if (uFilter == 3) c = cubic(t, 0.0, 0.5);
  else if (uFilter == 4) c = cubic(t, 1.0, 0.0);
  else if (uFilter == 5) c = lanczos(t);
  else if (uFilter == 6) c = sharp(t);
  else c = texelFetch(uUp, clamp(ivec2(floor(t * 2.0)), ivec2(0), ivec2(uSize * 2.0) - 1), 0);
  // Cubic and Lanczos overshoot: keep a valid premultiplied color.
  c = clamp(c, 0.0, 1.0); c.rgb = min(c.rgb, vec3(c.a));

  vec3 rgb; float a;
  if (uChannel == 0) { rgb = c.rgb; a = c.a; }
  else {
    vec3 u = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
    float v = uChannel == 1 ? u.r : uChannel == 2 ? u.g : uChannel == 3 ? u.b : c.a;
    rgb = vec3(v); a = 1.0;
  }
  vec3 bg;
  if (uBg == 1) bg = vec3(1.0);
  else if (uBg == 2) bg = vec3(0.114, 0.114, 0.129);
  else { vec2 cell = floor(rel / 8.0); bg = mod(cell.x + cell.y, 2.0) < 1.0 ? vec3(1.0) : vec3(0.898, 0.898, 0.886); }
  vec3 col = rgb + bg * (1.0 - a);
  if (uGrid && uZoom >= 8.0) {
    vec2 d = fract(t) * uZoom * uDpr;
    if (d.x < 1.0 || d.y < 1.0) col = mix(col, uBg == 2 ? vec3(1.0) : vec3(0.0), 0.2);
  }
  o = vec4(col, 1.0);
}`;

export interface View {
  zoom: number;
  originX: number;
  originY: number;
  filter: Filter;
  channel: Channel;
  background: Background;
  grid: boolean;
}

export class ImageRenderer {
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private tex: WebGLTexture;
  private up: WebGLTexture;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  readonly maxSize: number;

  /** Null when WebGL 2 isn't there. */
  static create(canvas: HTMLCanvasElement): ImageRenderer | null {
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, alpha: true, antialias: false });
    if (!gl) return null;
    try { return new ImageRenderer(gl); } catch { return null; }
  }

  private constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "program");
    this.prog = prog;
    gl.useProgram(prog);
    for (const n of ["uTex", "uUp", "uSize", "uZoom", "uOrigin", "uDpr", "uH", "uFilter", "uChannel", "uBg", "uGrid"]) this.loc[n] = gl.getUniformLocation(prog, n);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture()!;
    this.up = gl.createTexture()!;
    gl.uniform1i(this.loc.uTex, 0);
    gl.uniform1i(this.loc.uUp, 1);
    // An empty upscaled texture until one is made.
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.up);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    this.nearest();
  }

  private nearest() {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  setImage(img: TexImageSource) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** The 2x image of an upscaler (RGBA, not premultiplied). */
  setUpscaled(data: ImageData) {
    const gl = this.gl;
    const pm = new Uint8Array(data.data.length);
    const s = data.data;
    for (let i = 0; i < s.length; i += 4) {
      const a = s[i + 3] / 255;
      pm[i] = s[i] * a; pm[i + 1] = s[i + 1] * a; pm[i + 2] = s[i + 2] * a; pm[i + 3] = s[i + 3];
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.up);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, data.width, data.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pm);
    this.nearest();
  }

  draw(width: number, height: number, imgW: number, imgH: number, dpr: number, v: View) {
    const gl = this.gl;
    const canvas = gl.canvas as HTMLCanvasElement;
    const bw = Math.max(1, Math.round(width * dpr)), bh = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    gl.viewport(0, 0, bw, bh);
    gl.useProgram(this.prog);
    gl.uniform2f(this.loc.uSize, imgW, imgH);
    gl.uniform1f(this.loc.uZoom, v.zoom);
    gl.uniform2f(this.loc.uOrigin, v.originX, v.originY);
    gl.uniform1f(this.loc.uDpr, bw / width);
    gl.uniform1f(this.loc.uH, bh);
    gl.uniform1i(this.loc.uFilter, FILTER_CODE[v.filter]);
    gl.uniform1i(this.loc.uChannel, CHANNEL_CODE[v.channel]);
    gl.uniform1i(this.loc.uBg, BG_CODE[v.background]);
    gl.uniform1i(this.loc.uGrid, v.grid ? 1 : 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteTexture(this.tex);
    gl.deleteTexture(this.up);
    gl.deleteProgram(this.prog);
  }
}
