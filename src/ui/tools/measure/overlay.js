// Drawing of the measure tool on the overlay canvas (screen px). Never touches the drawing itself.
import { SNAP_NAMES } from './calc.js';

export const INK = '#172036';
export const LIVE = '#1343c0';      // the measurement being made: Lapiz Blue
export const SNAP = '#e8590c';      // snap marker: site marking orange, seen on any drawing colour
export const CUT = '#c92a2a';       // parts taken away

const FONT = '600 12px "Montserrat UI", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

function hexA(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(91,95,151,${a})`;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
}

function path(g, V, pts, closed) {
  g.beginPath();
  pts.forEach((p, i) => { const s = V.sheetToScreen(p[0], p[1]); if (i) g.lineTo(s.x, s.y); else g.moveTo(s.x, s.y); });
  if (closed) g.closePath();
}
function haloStroke(g, color, w, dash) {
  g.save();
  g.lineJoin = 'round'; g.lineCap = 'round';
  g.setLineDash([]);
  g.strokeStyle = 'rgba(255,255,255,0.92)'; g.lineWidth = w + 3.5; g.stroke();
  if (dash) g.setLineDash(dash);
  g.strokeStyle = color; g.lineWidth = w; g.stroke();
  g.restore();
}
let hatchCache = new Map();
function hatch(g, color) {
  if (hatchCache.has(color)) return hatchCache.get(color);
  const c = document.createElement('canvas'); c.width = c.height = 10;
  const h = c.getContext('2d');
  h.strokeStyle = hexA(color, 0.55); h.lineWidth = 1.5;
  h.beginPath(); h.moveTo(-2, 12); h.lineTo(12, -2); h.moveTo(-2, 2); h.lineTo(2, -2); h.moveTo(8, 12); h.lineTo(12, 8); h.stroke();
  const p = g.createPattern(c, 'repeat');
  hatchCache.set(color, p);
  return p;
}

// A pill with text at screen point (x, y); anchor 'c' centred, 'ne' up and right of the point.
export function pill(g, x, y, text, { bg = INK, fg = '#fff', anchor = 'c', small = false } = {}) {
  g.save();
  g.font = small ? FONT.replace('12px', '11px') : FONT;
  const w = Math.ceil(g.measureText(text).width) + 14, h = small ? 20 : 22;
  let bx = x - w / 2, by = y - h / 2;
  if (anchor === 'ne') { bx = x + 12; by = y - h - 10; }
  const W = g.canvas.width / (g.getTransform ? g.getTransform().a || 1 : 1), H = g.canvas.height / (g.getTransform ? g.getTransform().d || 1 : 1);
  bx = Math.max(4, Math.min(W - w - 4, bx)); by = Math.max(4, Math.min(H - h - 4, by));
  g.beginPath();
  if (g.roundRect) g.roundRect(bx, by, w, h, h / 2); else g.rect(bx, by, w, h);
  g.fillStyle = bg; g.shadowColor = 'rgba(23,32,54,.25)'; g.shadowBlur = 6; g.fill();
  g.shadowBlur = 0;
  g.fillStyle = fg; g.textBaseline = 'middle'; g.textAlign = 'left';
  g.fillText(text, bx + 7, by + h / 2 + 0.5);
  g.restore();
}

// AutoCAD style snap glyphs, so a user who has seen AutoCAD recognises them, with the name in words beside.
export function snapGlyph(g, x, y, kind, big) {
  const r = big ? 9 : 7;
  g.save();
  g.lineJoin = 'round'; g.lineCap = 'round';
  const draw = () => {
    g.beginPath();
    switch (kind) {
      case 'endpoint': g.rect(x - r, y - r, 2 * r, 2 * r); break;
      case 'midpoint': g.moveTo(x, y - r); g.lineTo(x + r, y + r * 0.8); g.lineTo(x - r, y + r * 0.8); g.closePath(); break;
      case 'center': g.arc(x, y, r, 0, Math.PI * 2); g.moveTo(x + 1.5, y); g.arc(x, y, 1.5, 0, Math.PI * 2); break;
      case 'quadrant': g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath(); break;
      case 'node': g.arc(x, y, r, 0, Math.PI * 2); g.moveTo(x - r * 0.7, y - r * 0.7); g.lineTo(x + r * 0.7, y + r * 0.7); g.moveTo(x + r * 0.7, y - r * 0.7); g.lineTo(x - r * 0.7, y + r * 0.7); break;
      case 'insertion': g.rect(x - r, y - r, r * 1.2, r * 1.2); g.rect(x - r * 0.2, y - r * 0.2, r * 1.2, r * 1.2); break;
      case 'intersection': g.moveTo(x - r, y - r); g.lineTo(x + r, y + r); g.moveTo(x + r, y - r); g.lineTo(x - r, y + r); break;
      case 'perpendicular': g.moveTo(x - r, y - r); g.lineTo(x - r, y + r); g.lineTo(x + r, y + r); g.moveTo(x - r, y); g.lineTo(x, y); g.lineTo(x, y + r); break;
      case 'nearest': g.moveTo(x - r, y - r); g.lineTo(x + r, y - r); g.lineTo(x - r, y + r); g.lineTo(x + r, y + r); g.closePath(); break;
      default: g.moveTo(x - r - 3, y); g.lineTo(x - 3, y); g.moveTo(x + 3, y); g.lineTo(x + r + 3, y); g.moveTo(x, y - r - 3); g.lineTo(x, y - 3); g.moveTo(x, y + 3); g.lineTo(x, y + r + 3);
    }
  };
  draw();
  g.strokeStyle = 'rgba(255,255,255,0.95)'; g.lineWidth = 5; g.stroke();
  draw();
  g.strokeStyle = kind ? SNAP : '#6b7489'; g.lineWidth = 2.25; g.stroke();
  g.restore();
}
export function snapLabel(kind) {
  if (!kind) return 'Free point, approximate';
  if (kind === 'nearest') return 'On the line, approximate';
  return SNAP_NAMES[kind] || kind;
}

function dot(g, x, y, color, r = 4) {
  g.beginPath(); g.arc(x, y, r + 2, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill();
  g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = color; g.fill();
}
export function numbered(g, x, y, n, color, big) {
  const r = big ? 13 : 11;
  g.save();
  g.beginPath(); g.arc(x, y, r + 2, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill();
  g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = color; g.fill();
  g.font = FONT.replace('12px', String(n).length > 2 ? '10px' : '12px');
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(String(n), x, y + 0.5);
  g.restore();
}

// A saved or current shape: { parts: [{ pts: [[xmm,ymm],...], closed, sign }], markers: [[xmm,ymm,n]], label: [xmm,ymm] }
export function drawShape(g, V, shape, color, { label, strong = false, live = false } = {}) {
  if (!shape) return;
  for (const part of shape.parts || []) {
    if (part.polys) { // an outline from the drawing (a hatch may have islands: even-odd fill)
      g.beginPath();
      for (const pl of part.polys) { pl.forEach((p, i) => { const s = V.sheetToScreen(p[0], p[1]); if (i) g.lineTo(s.x, s.y); else g.moveTo(s.x, s.y); }); if (part.closed) g.closePath(); }
      if (part.closed) {
        g.fillStyle = part.sign < 0 ? hatch(g, CUT) : hexA(color, strong ? 0.26 : 0.18);
        g.fill('evenodd');
      }
      haloStroke(g, part.sign < 0 ? CUT : color, strong ? 3.5 : 2.5, part.sign < 0 ? [7, 5] : null);
      continue;
    }
    if (!part.pts || part.pts.length < 1) continue;
    if (part.closed && part.pts.length > 2) {
      path(g, V, part.pts, true);
      if (part.sign < 0) { g.fillStyle = hatch(g, CUT); g.fill(); }
      else { g.fillStyle = hexA(color, strong ? 0.26 : live ? 0.14 : 0.18); g.fill(); }
    }
    if (part.pts.length > 1) {
      path(g, V, part.pts, part.closed);
      haloStroke(g, part.sign < 0 ? CUT : color, strong ? 3.5 : 2.5, part.sign < 0 ? [7, 5] : null);
    }
    if (live) for (const p of part.pts.filter(p => p[2] !== 'arc')) { const s = V.sheetToScreen(p[0], p[1]); dot(g, s.x, s.y, part.sign < 0 ? CUT : color, 3.5); }
  }
  for (const m of shape.markers || []) { const s = V.sheetToScreen(m[0], m[1]); numbered(g, s.x, s.y, m[2], color, strong); }
  if (label && shape.label) { const s = V.sheetToScreen(shape.label[0], shape.label[1]); pill(g, s.x, s.y, label, { bg: color }); }
}

// Highlight of an object from ix.outline: polylines in sheet mm.
export function drawOutline(g, V, polys, color = LIVE) {
  for (const pl of polys || []) {
    if (!pl || pl.length < 2) continue;
    path(g, V, pl, false);
    haloStroke(g, color, 3);
  }
}

// Magnifier for fingers: a round window above the finger showing the drawing around the point, enlarged, with
// the snap marker in its middle. L = { sx, sy, p } (finger in CSS px, point found there or null).
export function drawLoupe(g, V, L, kind, label) {
  const R = 58, Z = 2.5, d = V.dpr || 1;
  const W = g.canvas.width / d, H = g.canvas.height / d;
  const c = L.p ? V.sheetToScreen(L.p.xmm, L.p.ymm) : { x: L.sx, y: L.sy };
  // keep it in the part of the drawing that is not under the panel (on phones the panel covers the lower half):
  // above the finger, else below it, else beside it
  const vr = V.visibleRect ? V.visibleRect() : null;
  const top = (vr ? Math.max(0, vr.y0) : 0) + 6, bot = (vr ? Math.min(H, vr.y1) : H) - 6;
  const left = (vr ? Math.max(0, vr.x0) : 0) + 6, right = (vr ? Math.min(W, vr.x1) : W) - 6;
  const below = label ? 30 : 0; // the label under the loupe
  const clampX = (x) => Math.max(left + R, Math.min(right - R, x));
  let cx = clampX(L.sx), cy = L.sy - 118;
  if (cy - R < top) {
    cy = L.sy + 118;
    if (cy + R + below > bot) { cy = Math.max(top + R, Math.min(bot - R - below, L.sy)); cx = clampX(L.sx > (left + right) / 2 ? L.sx - 118 : L.sx + 118); }
  }
  g.save();
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2);
  g.shadowColor = 'rgba(23,32,54,.35)'; g.shadowBlur = 14; g.shadowOffsetY = 3;
  g.fillStyle = '#fff'; g.fill();
  g.shadowColor = 'transparent';
  g.save(); g.clip();
  const dc = g.canvas.previousElementSibling;
  if (dc && dc.tagName === 'CANVAS') {
    const half = R / Z;
    g.imageSmoothingEnabled = true;
    try { g.drawImage(dc, (c.x - half) * d, (c.y - half) * d, 2 * half * d, 2 * half * d, cx - R, cy - R, 2 * R, 2 * R); } catch (e) { /* outside the canvas */ }
  }
  g.restore();
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2);
  g.lineWidth = 4; g.strokeStyle = '#fff'; g.stroke();
  g.lineWidth = 1.75; g.strokeStyle = kind && kind !== 'nearest' && kind !== 'pick' ? SNAP : INK; g.stroke();
  snapGlyph(g, cx, cy, kind, true);
  if (label) pill(g, cx, cy + R + 16, label, { bg: kind && kind !== 'nearest' && kind !== 'pick' ? SNAP : INK, small: true });
  g.restore();
}
