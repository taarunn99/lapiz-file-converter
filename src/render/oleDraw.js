// Draws an 'ole' primitive (picture of an embedded OLE object, see src/core/ole.js) on a 2D device.
// The picture keeps its own colours: plot style tables do not apply to OLE objects. In "Black and white" lines and
// text print black and filled areas print as grey shades; in "Grayscale" every colour becomes a grey.

function gray(c) { const l = Math.round(0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]); return [l, l, l]; }
function colorFor(c, mode, isFill) {
  if (!c) return null;
  if (mode === 'gray') return gray(c);
  if (mode === 'mono') { if (isFill) return gray(c); return c[0] === 255 && c[1] === 255 && c[2] === 255 ? c : [0, 0, 0]; }
  return c;
}

// corners of the frame in world coordinates (for drawing extents)
export function olePoints(p, cb) {
  const [a, b, c] = p.corners;
  cb(a[0], a[1], a[2]); cb(b[0], b[1], b[2]); cb(c[0], c[1], c[2]);
  cb(b[0] + c[0] - a[0], b[1] + c[1] - a[1], b[2] + c[2] - a[2]);
}

// P: world -> device (mm) projector of the view
export function drawOle(p, P, device, colorMode) {
  const [UL, UR, LL] = p.corners;
  const p0 = P(...UL), p1 = P(...UR), p2 = P(...LL);
  const [fx0, fy0, fx1, fy1] = p.frame;
  const fw = (fx1 - fx0) || 1, fh = (fy1 - fy0) || 1;
  const ux = [(p1[0] - p0[0]) / fw, (p1[1] - p0[1]) / fw], vy = [(p2[0] - p0[0]) / fh, (p2[1] - p0[1]) / fh];
  const X = (x, y) => [p0[0] + (x - fx0) * ux[0] + (y - fy0) * vy[0], p0[1] + (x - fx0) * ux[1] + (y - fy0) * vy[1]];
  const L = (x, y) => [x * ux[0] + y * vy[0], x * ux[1] + y * vy[1]];
  const lwScale = Math.sqrt(Math.hypot(ux[0], ux[1]) * Math.hypot(vy[0], vy[1]));
  if (!(lwScale > 0) || !isFinite(lwScale)) return;
  const mapOps = (d) => {
    const out = [];
    for (let i = 0; i < d.length;) {
      const op = d[i];
      if (op === 0 || op === 1) { const q = X(d[i + 1], d[i + 2]); out.push(op, q[0], q[1]); i += 3; }
      else if (op === 2) { const a = X(d[i + 1], d[i + 2]), b = X(d[i + 3], d[i + 4]), c = X(d[i + 5], d[i + 6]); out.push(2, a[0], a[1], b[0], b[1], c[0], c[1]); i += 7; }
      else { out.push(3); i += 1; }
    }
    return out;
  };
  const rectOps = (rects) => { const out = []; for (const r of rects) out.push(...mapOps([0, r[0], r[1], 1, r[2], r[1], 1, r[2], r[3], 1, r[0], r[3], 3])); return out; };
  for (const g of p.groups) {
    let clipped = false;
    if (g.clip) {
      if (g.clip.rects && !g.clip.rects.length) continue; // empty clip: nothing visible
      device.save(); clipped = true;
      if (g.clip.rects) device.clip(rectOps(g.clip.rects), false);
      for (const c of g.clip.paths || []) device.clip(mapOps(c.d), c.evenodd);
    }
    for (const it of g.items) {
      if (it.k === 'path') {
        const fill = colorFor(it.fill, colorMode, true), stroke = colorFor(it.stroke, colorMode, false);
        if (!fill && !stroke) continue;
        device.path(mapOps(it.d), {
          stroke, fill, lw: stroke ? Math.max(it.lw * lwScale, 0.02) : 0, dash: it.dash ? it.dash.map(v => v * lwScale) : null, phase: 0,
          cap: it.cap || 'butt', join: it.join || 'miter', evenodd: it.evenodd !== false, alpha: 1,
        });
      } else if (it.k === 'text') {
        const o = X(it.org[0], it.org[1]), a = L(it.ax[0], it.ax[1]), b = L(it.ay[0], it.ay[1]);
        if (Math.hypot(b[0], b[1]) < 0.01) continue;
        device.text(it.s, it.font, [a[0], a[1], b[0], b[1], o[0], o[1]], colorFor(it.rgb, colorMode, false) || [0, 0, 0], 1);
      } else if (it.k === 'image' && device.image) {
        const img = colorMode === 'gray' || colorMode === 'mono' ? grayImage(it.img) : it.img;
        const o = X(it.x0, it.y1), a = L(it.x1 - it.x0, 0), b = L(0, it.y0 - it.y1);
        device.image(img, [a[0], a[1], b[0], b[1], o[0], o[1]]);
      }
    }
    if (clipped) device.restore();
  }
}

function grayImage(img) {
  if (img._gray) return img._gray;
  const out = new Uint8Array(img.rgba.length);
  for (let i = 0; i < out.length; i += 4) { const l = Math.round(0.299 * img.rgba[i] + 0.587 * img.rgba[i + 1] + 0.114 * img.rgba[i + 2]); out[i] = out[i + 1] = out[i + 2] = l; out[i + 3] = img.rgba[i + 3]; }
  const g = { rgba: out, w: img.w, h: img.h };
  try { Object.defineProperty(img, '_gray', { value: g, enumerable: false }); } catch (e) { /* ignore */ }
  return g;
}
