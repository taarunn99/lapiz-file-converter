// Small software rasterizer with a depth buffer. Used for shaded / hidden views of 3D solids
// (and for hidden-line visibility tests). Screen space: x right, y down, z larger = closer.
export class Raster {
  constructor(w, h, bg = [255, 255, 255, 255]) {
    this.w = w; this.h = h;
    this.rgba = new Uint8ClampedArray(w * h * 4);
    this.z = new Float32Array(w * h).fill(-Infinity);
    for (let i = 0; i < w * h; i++) { this.rgba[i * 4] = bg[0]; this.rgba[i * 4 + 1] = bg[1]; this.rgba[i * 4 + 2] = bg[2]; this.rgba[i * 4 + 3] = bg[3]; }
  }
  // P: array of [x,y,z]; C: array of [r,g,b] (0..255) per vertex; tris: [[i,j,k]]
  fillTriangles(P, C, tris, writeColor = true) {
    const { w, h, rgba, z } = this;
    for (const t of tris) {
      const a = P[t[0]], b = P[t[1]], c = P[t[2]];
      const ca = C[t[0]], cb = C[t[1]], cc = C[t[2]];
      let minx = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), maxx = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      let miny = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), maxy = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      if (minx > maxx || miny > maxy) continue;
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (Math.abs(area) < 1e-12) continue;
      const inv = 1 / area;
      for (let y = miny; y <= maxy; y++) {
        const py = y + 0.5;
        for (let x = minx; x <= maxx; x++) {
          const px = x + 0.5;
          let w0 = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) * inv;
          let w1 = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) * inv;
          let w2 = 1 - w0 - w1;
          if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
          const zz = w0 * a[2] + w1 * b[2] + w2 * c[2];
          const i = y * w + x;
          if (zz <= z[i]) continue;
          z[i] = zz;
          if (writeColor) {
            const o = i * 4;
            rgba[o] = w0 * ca[0] + w1 * cb[0] + w2 * cc[0];
            rgba[o + 1] = w0 * ca[1] + w1 * cb[1] + w2 * cc[1];
            rgba[o + 2] = w0 * ca[2] + w1 * cb[2] + w2 * cc[2];
            rgba[o + 3] = 255;
          }
        }
      }
    }
  }
  // depth at pixel (nearest)
  depthAt(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y);
    if (xi < 0 || yi < 0 || xi >= this.w || yi >= this.h) return -Infinity;
    return this.z[yi * this.w + xi];
  }
  // visible if no surface in front within a small neighbourhood (robust to edge-on surfaces)
  isVisible(x, y, zz, bias) {
    const xi = Math.floor(x), yi = Math.floor(y);
    let best = -Infinity;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = xi + dx, Y = yi + dy;
      if (X < 0 || Y < 0 || X >= this.w || Y >= this.h) continue;
      const d = this.z[Y * this.w + X];
      if (dx === 0 && dy === 0) best = d; else if (d > best && d - zz > bias * 3) best = Math.max(best, d);
    }
    return !(best - zz > bias);
  }
  drawLine(a, b, col, width = 1, depthTest = false, bias = 0) {
    const { w, h, rgba } = this;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L = Math.hypot(dx, dy);
    const n = Math.max(1, Math.ceil(L * 2));
    const r = Math.max(0.5, width / 2);
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = a[0] + dx * t, y = a[1] + dy * t, zz = a[2] + (b[2] - a[2]) * t;
      if (depthTest && this.depthAt(x, y) - zz > bias) continue;
      const x0 = Math.floor(x - r + 0.5), x1 = Math.floor(x + r - 0.5), y0 = Math.floor(y - r + 0.5), y1 = Math.floor(y + r - 0.5);
      for (let yy = y0; yy <= Math.max(y0, y1); yy++) for (let xx = x0; xx <= Math.max(x0, x1); xx++) {
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const o = (yy * w + xx) * 4;
        rgba[o] = col[0]; rgba[o + 1] = col[1]; rgba[o + 2] = col[2]; rgba[o + 3] = 255;
      }
    }
  }
  // box downsample by factor f
  downsample(f) {
    const W = Math.floor(this.w / f), H = Math.floor(this.h / f);
    const out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) { const o = ((y * f + j) * this.w + x * f + i) * 4; r += this.rgba[o]; g += this.rgba[o + 1]; b += this.rgba[o + 2]; a += this.rgba[o + 3]; }
      const k = f * f, o = (y * W + x) * 4;
      out[o] = r / k; out[o + 1] = g / k; out[o + 2] = b / k; out[o + 3] = a / k;
    }
    return { rgba: out, w: W, h: H };
  }
}

// Orthographic view helper. dir: view direction (from target towards eye, like AutoCAD VIEWDIR), twist radians.
export function makeView(dir, twist = 0, up = null) {
  const d = normalize(dir);
  // AutoCAD: X axis of view = WCS Z cross viewdir (when not looking straight down)
  let xa;
  if (Math.abs(d[0]) < 1e-9 && Math.abs(d[1]) < 1e-9) xa = d[2] >= 0 ? [1, 0, 0] : [-1, 0, 0];
  else xa = normalize(cross([0, 0, 1], d));
  let ya = cross(d, xa);
  if (twist) {
    // AutoCAD VIEWTWIST turns the picture counterclockwise on screen, so the view X axis turns clockwise.
    const c = Math.cos(twist), s = Math.sin(twist);
    const x2 = [xa[0] * c - ya[0] * s, xa[1] * c - ya[1] * s, xa[2] * c - ya[2] * s];
    const y2 = [xa[0] * s + ya[0] * c, xa[1] * s + ya[1] * c, xa[2] * s + ya[2] * c];
    xa = x2; ya = y2;
  }
  return { x: xa, y: ya, z: d };
}
function normalize(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
