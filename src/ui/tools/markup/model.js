// Markup editing without the page: creating, finding, moving and resizing markups, undo and redo, and the stored
// form. Everything is in sheet millimetres (y up), see src/render/markupDraw.js for the markup fields.
import { buildMarkup, envFor, simplify, segDist, unitOf, stampLayout, noteLayout, STAMPS, KIND_NAMES, commentText, fmtDate, stampTitle, COMPANY } from '../../../render/markupDraw.js';

export { STAMPS, KIND_NAMES, commentText, fmtDate, unitOf, stampTitle, COMPANY };

let seq = 0;
export function newId() { return 'mk' + Date.now().toString(36) + (++seq).toString(36) + Math.random().toString(36).slice(2, 6); }

// Colour presets (red first: the default). Highlighter yellow is its own default.
export const COLORS = [
  { id: 'red', name: 'Red', rgb: [220, 38, 38] },
  { id: 'blue', name: 'Blue', rgb: [29, 78, 216] },
  { id: 'green', name: 'Green', rgb: [21, 128, 61] },
  { id: 'orange', name: 'Orange', rgb: [234, 88, 12] },
  { id: 'black', name: 'Black', rgb: [23, 23, 23] },
  { id: 'yellow', name: 'Yellow', rgb: [250, 204, 21] },
];
export const HIGHLIGHT_RGB = [250, 204, 21];
// Line thickness presets, in units of the sheet size (unitOf): thin, medium, thick.
export const WIDTHS = [{ id: 'thin', name: 'Thin', k: 0.5 }, { id: 'medium', name: 'Medium', k: 1 }, { id: 'thick', name: 'Thick', k: 2 }];
const HIGHLIGHT_K = { thin: 3, medium: 5, thick: 8 };
export const TEXT_K = 8; // letter size of notes and callouts, in units
export const STAMP_K = 7; // letter size of the stamp title, in units
export const CLOUD_K = 10; // arc size of clouds, in units

// Line width (mm) of a new markup of this kind.
export function widthFor(kind, widthId, u) {
  if (kind === 'highlight') return (HIGHLIGHT_K[widthId] || HIGHLIGHT_K.medium) * u;
  const w = WIDTHS.find(x => x.id === widthId) || WIDTHS[1];
  return w.k * u;
}

// A new markup. base: { color, lw, author, date, u }.
export function makeItem(kind, geom, base) {
  const u = base.u || 1;
  const it = { id: newId(), kind, color: (base.color || COLORS[0].rgb).slice(), lw: base.lw || u, author: base.author || '', date: base.date || new Date().toISOString(), text: '' };
  Object.assign(it, geom);
  if (kind === 'cloud' && !it.arc) it.arc = CLOUD_K * u;
  if ((kind === 'text' || kind === 'callout') && !it.size) it.size = TEXT_K * u;
  if (kind === 'stamp') { if (!it.size) it.size = STAMP_K * u; if (!it.stamp) it.stamp = 'approved'; if (it.rot == null) it.rot = 0; }
  return it;
}

// Points of a free hand stroke, simplified (tolerance in mm, about half a screen pixel).
export function finishStroke(pts, tolMM) {
  const s = simplify(pts, tolMM);
  return s.length >= 2 ? s : [pts[0], pts[pts.length - 1] || pts[0]];
}

// ---------- geometry for finding and editing ----------
// Polylines (sheet mm) along the markup's lines: curves sampled. For hit tests and the selection outline.
export function outlineOf(item, env) {
  const b = buildMarkup(item, env);
  const polys = [];
  for (const p of b.parts) {
    if (!p.path || !p.style.stroke) continue;
    polys.push(...flatten(p.path));
  }
  return polys;
}
export function flatten(ops) {
  const polys = [];
  let cur = null, start = null;
  for (let i = 0; i < ops.length;) {
    const op = ops[i];
    if (op === 0) { cur = [[ops[i + 1], ops[i + 2]]]; start = cur[0]; polys.push(cur); i += 3; }
    else if (op === 1) { if (cur) cur.push([ops[i + 1], ops[i + 2]]); i += 3; }
    else if (op === 2) {
      if (cur) {
        const p0 = cur[cur.length - 1];
        for (let k = 1; k <= 8; k++) {
          const t = k / 8, s = 1 - t;
          cur.push([s * s * s * p0[0] + 3 * s * s * t * ops[i + 1] + 3 * s * t * t * ops[i + 3] + t * t * t * ops[i + 5],
            s * s * s * p0[1] + 3 * s * s * t * ops[i + 2] + 3 * s * t * t * ops[i + 4] + t * t * t * ops[i + 6]]);
        }
      }
      i += 7;
    } else { if (cur && start) cur.push(start); i += 1; }
  }
  return polys;
}
function distToPolys(p, polys) {
  let d = Infinity;
  for (const pl of polys) for (let i = 1; i < pl.length; i++) d = Math.min(d, segDist(p, pl[i - 1], pl[i]));
  return d;
}
// Box of the markup [x0, y0, x1, y1].
export function boxOf(item, env) { return buildMarkup(item, env).box; }
// Distance (mm) from p to the markup: 0 inside notes and stamps, else the distance to its lines (minus half the line).
export function distanceTo(item, p, env) {
  if (item.kind === 'text' || item.kind === 'callout') {
    const L = noteLayout(item, env.measure);
    const b = L.box;
    if (p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]) return 0;
    if (item.kind === 'text') return Math.hypot(Math.max(b[0] - p[0], 0, p[0] - b[2]), Math.max(b[1] - p[1], 0, p[1] - b[3]));
  }
  if (item.kind === 'stamp') {
    const S = stampLayout(item, env.measure);
    const q = toLocal(S.M, p);
    if (Math.abs(q[0]) <= S.w / 2 && Math.abs(q[1]) <= S.h / 2) return 0;
    return Math.hypot(Math.max(Math.abs(q[0]) - S.w / 2, 0), Math.max(Math.abs(q[1]) - S.h / 2, 0));
  }
  const d = distToPolys(p, outlineOf(item, env));
  return Math.max(0, d - (item.lw || 0) / 2);
}
function toLocal(M, p) { // inverse of a rotation + translation matrix
  const x = p[0] - M[4], y = p[1] - M[5];
  return [M[0] * x + M[1] * y, M[2] * x + M[3] * y];
}
// The top markup within tol mm of p (last drawn wins on ties), or null.
export function hitTest(items, p, tol, env) {
  let best = null, bd = Infinity;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    const d = distanceTo(it, p, env);
    if (d <= tol && d < bd - 1e-9) { best = it; bd = d; if (d === 0) break; }
  }
  return best;
}

// Handles (resize points) of a markup: [{ key, p }].
export function handlesOf(item, env) {
  const k = item.kind;
  if (k === 'rect' || k === 'ellipse') return [
    { key: 'aa', p: [item.a[0], item.a[1]] }, { key: 'ab', p: [item.a[0], item.b[1]] },
    { key: 'bb', p: [item.b[0], item.b[1]] }, { key: 'ba', p: [item.b[0], item.a[1]] }];
  if (k === 'cloud' || k === 'polyline') return item.pts.map((p, i) => ({ key: 'p' + i, p }));
  if (k === 'line' || k === 'arrow') return [{ key: 'a', p: item.a }, { key: 'b', p: item.b }];
  if (k === 'callout') return [{ key: 'a', p: item.a }, { key: 'size', p: noteCorner(item, env) }];
  if (k === 'text') return [{ key: 'size', p: noteCorner(item, env) }];
  if (k === 'stamp') {
    const S = stampLayout(item, env.measure), M = S.M;
    const x = S.w / 2, y = -S.h / 2;
    return [{ key: 'size', p: [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]] }];
  }
  if (k === 'pen' || k === 'highlight') { const b = ptsBox(item.pts); return [{ key: 'size', p: [b[2], b[1]] }]; }
  return [];
}
function noteCorner(item, env) { const b = noteLayout(item, env.measure).box; return [b[2], b[1]]; }
function ptsBox(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  return [x0, y0, x1, y1];
}

// The markup with handle `key` dragged to p (start: the markup when the drag began). Returns a new object.
export function dragHandle(start, key, p, env) {
  const it = clone(start);
  const k = it.kind;
  if (k === 'rect' || k === 'ellipse') {
    const ax = key[0] === 'a' ? 'a' : 'b', ay = key[1] === 'a' ? 'a' : 'b';
    it[ax] = [p[0], it[ax][1]]; it[ay] = [it[ay][0], p[1]];
    return it;
  }
  if ((k === 'cloud' || k === 'polyline') && key[0] === 'p') { const i = +key.slice(1); if (it.pts[i]) it.pts[i] = [p[0], p[1]]; return it; }
  if ((k === 'line' || k === 'arrow' || k === 'callout') && (key === 'a' || key === 'b')) { it[key] = [p[0], p[1]]; return it; }
  if (key === 'size') {
    if (k === 'text' || k === 'callout') {
      // corner follows the finger: the letter size grows with the distance from the top left corner
      const c0 = noteCorner(start, env), o = start.b;
      const d0 = Math.hypot(c0[0] - o[0], c0[1] - o[1]), d1 = Math.hypot(p[0] - o[0], p[1] - o[1]);
      if (d0 > 0) it.size = clampSize(start.size * d1 / d0, env);
      return it;
    }
    if (k === 'stamp') {
      const h0 = handlesOf(start, env)[0].p, c = start.c;
      const d0 = Math.hypot(h0[0] - c[0], h0[1] - c[1]), d1 = Math.hypot(p[0] - c[0], p[1] - c[1]);
      if (d0 > 0) it.size = clampSize(start.size * d1 / d0, env);
      return it;
    }
    if (k === 'pen' || k === 'highlight') {
      const b = ptsBox(start.pts), o = [b[0], b[3]];
      const sx = (b[2] - o[0]) > 1e-6 ? (p[0] - o[0]) / (b[2] - o[0]) : 1, sy = (b[1] - o[1]) < -1e-6 ? (p[1] - o[1]) / (b[1] - o[1]) : 1;
      const fx = Math.max(0.05, sx), fy = Math.max(0.05, sy);
      it.pts = start.pts.map(q => [o[0] + (q[0] - o[0]) * fx, o[1] + (q[1] - o[1]) * fy]);
      return it;
    }
  }
  return it;
}
function clampSize(s, env) { const u = env.u || 1; return Math.max(1.5 * u, Math.min(s, 80 * u)); }

export function moveItem(start, dx, dy) {
  const it = clone(start);
  for (const key of ['a', 'b', 'c']) if (it[key]) it[key] = [it[key][0] + dx, it[key][1] + dy];
  if (it.pts) it.pts = it.pts.map(p => [p[0] + dx, p[1] + dy]);
  return it;
}
export function clone(it) { return JSON.parse(JSON.stringify(it)); }

// ---------- undo and redo: snapshots of the sheet's markups ----------
export class History {
  constructor(limit = 100) { this.undoStack = []; this.redoStack = []; this.limit = limit; }
  // call before a change, with the items as they are
  record(items) {
    this.undoStack.push(JSON.stringify(items));
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
  }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }
  undo(items) { if (!this.undoStack.length) return null; this.redoStack.push(JSON.stringify(items)); return JSON.parse(this.undoStack.pop()); }
  redo(items) { if (!this.redoStack.length) return null; this.undoStack.push(JSON.stringify(items)); return JSON.parse(this.redoStack.pop()); }
  clear() { this.undoStack.length = 0; this.redoStack.length = 0; }
}

// ---------- stored form ----------
// ctx.store key 'markup': { v: 1, sheets: { [sheetIdx]: { name, frame, items } } }
export const STORE_KEY = 'markup';
export function readStore(raw) {
  const out = { v: 1, sheets: {} };
  if (!raw || typeof raw !== 'object' || !raw.sheets) return out;
  for (const [k, s] of Object.entries(raw.sheets)) {
    if (!s || !Array.isArray(s.items)) continue;
    out.sheets[k] = { name: s.name || '', frame: s.frame || null, items: s.items.filter(validItem) };
  }
  return out;
}
const isPt = (p) => Array.isArray(p) && p.length >= 2 && isFinite(p[0]) && isFinite(p[1]);
export function validItem(it) {
  if (!it || typeof it !== 'object' || !KIND_NAMES[it.kind]) return false;
  const k = it.kind;
  if (k === 'cloud') return Array.isArray(it.pts) && it.pts.length >= 3 && it.pts.every(isPt);
  if (k === 'pen' || k === 'highlight' || k === 'polyline') return Array.isArray(it.pts) && it.pts.length >= 2 && it.pts.every(isPt);
  if (k === 'stamp') return isPt(it.c);
  if (k === 'text') return isPt(it.b);
  return isPt(it.a) && isPt(it.b);
}

// A short line for the markup list: "Cloud", "Note: Check the drain level".
export function listTitle(it) {
  if (it.kind === 'stamp') return 'Stamp ' + stampTitle(it);
  if (it.kind === 'cloud' && it.tag) return 'Cloud ' + it.tag;
  return KIND_NAMES[it.kind] || 'Markup';
}
// Next free cloud number on a sheet: 1, 2, 3, ...
export function nextTag(items) {
  let n = 0;
  for (const it of items) if (it.kind === 'cloud' && /^\d+$/.test(String(it.tag || ''))) n = Math.max(n, +it.tag);
  return String(n + 1);
}
export { envFor };
