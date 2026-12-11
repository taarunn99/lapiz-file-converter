// Sheet geometry for measuring: where each view of the model sits on the sheet, its scale, twist and clip, and the
// mapping between sheet mm and drawing coordinates. Sheet mm: origin at the sheet's lower-left corner, x right,
// y up (the same frame as the PDF page and render.js).
import { makeView } from '../../render/raster.js';
import { scaleTextOf } from './units.js';
import { pointInPoly } from './ops2d.js';

// Bezier and line ops (2D, x y pairs) -> polygon, curves flattened finely
function opsPolygon(ops) {
  const out = [];
  let cur = null;
  for (let i = 0; i < ops.length;) {
    const op = ops[i];
    if (op === 0 || op === 1) { cur = [ops[i + 1], ops[i + 2]]; out.push(cur); i += 3; }
    else if (op === 2) {
      const a = cur, b = [ops[i + 1], ops[i + 2]], c = [ops[i + 3], ops[i + 4]], d = [ops[i + 5], ops[i + 6]];
      for (let k = 1; k <= 32; k++) { const t = k / 32, s = 1 - t; out.push([s * s * s * a[0] + 3 * s * s * t * b[0] + 3 * s * t * t * c[0] + t * t * t * d[0], s * s * s * a[1] + 3 * s * s * t * b[1] + 3 * s * t * t * c[1] + t * t * t * d[1]]); }
      cur = d; i += 7;
    } else i += 1;
  }
  return out;
}
function opsFrom3(d, P) {
  const out = [];
  for (let i = 0; i < d.length;) {
    const op = d[i];
    if (op === 0 || op === 1) { const q = P(d[i + 1], d[i + 2], d[i + 3]); out.push(op, q[0], q[1]); i += 4; }
    else if (op === 2) { const a = P(d[i + 1], d[i + 2], d[i + 3]), b = P(d[i + 4], d[i + 5], d[i + 6]), c = P(d[i + 7], d[i + 8], d[i + 9]); out.push(2, a[0], a[1], b[0], b[1], c[0], c[1]); i += 10; }
    else { out.push(3); i += 1; }
  }
  return out;
}

// Views of one sheet: { kind, W, H, units, views: [...], paperView|null }. Each view:
// { id, space:'model'|'paper', vt (render.js view transform), s (mm per unit), t, V, rect [x0,y0,x1,y1] sheet mm,
//   clip (polygon, sheet mm) | null, frozen (Set) | null, vp (sheets.js viewport) | null, unitsName, unitMM }
export function sheetViews(doc, idx, g, shown = null) {
  const sheet = shown || doc.sheetsRaw[idx];
  const units = doc.units;
  const out = { kind: sheet.kind, W: g.widthMM, H: g.heightMM, views: [], paperView: null, sheet };
  if (sheet.kind === 'model') {
    const it = g.items[0];
    out.views.push({ id: null, space: 'model', vt: it.vt, s: it.vt.scale, t: it.vt.t, V: it.vt.V, rect: [0, 0, g.widthMM, g.heightMM], clip: null, frozen: null, vp: null, item: it, unitsName: units.name, fitted: true });
    return out;
  }
  let k = 0;
  for (const it of g.items) {
    if (it.model) {
      const vp = it.vp;
      let clip = null;
      if (vp.clipHandle) {
        const paper = sheet._paper || (sheet._paper = sheet.getPaperPrims());
        const cp = paper.find(p => p.handle && String(p.handle).toUpperCase() === String(vp.clipHandle).toUpperCase() && p.t === 'path');
        const pv = g.items.find(x => x.paper);
        if (cp && pv) { const A = pv.vt.A, tt = pv.vt.t; clip = opsPolygon(opsFrom3(cp.d, (x, y, z) => [A[0] * x + A[1] * y + A[2] * z + tt[0], A[3] * x + A[4] * y + A[5] * z + tt[1]])); }
      }
      out.views.push({ id: k++, space: 'model', vt: it.vt, s: it.vt.scale, t: it.vt.t, V: it.vt.V, rect: it.clipRect.slice(), clip, frozen: it.frozen, vp, item: it, unitsName: units.name });
    } else if (it.paper) {
      const u = sheet.unitMM || 1;
      out.paperView = { id: null, space: 'paper', vt: it.vt, s: it.vt.scale, t: it.vt.t, V: it.vt.V, rect: [0, 0, g.widthMM, g.heightMM], clip: null, frozen: null, vp: null, item: it, unitMM: u, unitsName: Math.abs(u - 1) < 1e-9 ? 'mm' : Math.abs(u - 25.4) < 1e-9 ? 'in' : units.name };
    }
  }
  return out;
}

export function viewContains(v, x, y) {
  const r = v.rect;
  if (x < r[0] || x > r[2] || y < r[1] || y > r[3]) return false;
  return v.clip ? pointInPoly(v.clip, x, y) : true;
}

// engine.getSheetInfo
export function sheetInfo(doc, S) {
  const units = doc.units;
  const vps = [];
  if (S.kind === 'model') {
    const v = S.views[0];
    vps.push({ id: null, handle: null, rect: { x0: 0, y0: 0, x1: S.W, y1: S.H }, clip: null, unitsPerMM: 1 / v.s, scaleText: null, ratio: null, standard: false, fitted: true, twistRad: S.sheet.view ? S.sheet.view.twist || 0 : 0, perspective: false, on: true, units: units.name });
    return { kind: 'model', paper: { w: S.W, h: S.H }, units, viewports: vps };
  }
  const u = S.paperView ? S.paperView.unitMM : 1;
  for (const v of S.views) {
    const vp = v.vp, ent = vp.entity || {};
    const upm = 1 / v.s;
    const sc = scaleTextOf(upm, units, u);
    vps.push({
      id: v.id, handle: ent.handle != null ? String(ent.handle) : null,
      rect: { x0: v.rect[0], y0: v.rect[1], x1: v.rect[2], y1: v.rect[3] }, clip: v.clip ? v.clip.map(p => [p[0], p[1]]) : null,
      unitsPerMM: upm, scaleText: sc.text, ratio: sc.ratio, standard: !!sc.standard, scaleAssumed: sc.assumed,
      twistRad: vp.twist || 0, perspective: !!((ent.statusBitFlags || 0) & 1), on: true,
      planView: isPlan(v.V), units: units.name, frozenLayers: vp.frozen ? [...vp.frozen] : [],
    });
  }
  return { kind: 'layout', paper: { w: S.W, h: S.H }, paperUnitMM: u, units, viewports: vps };
}
export const isPlan = (V) => Math.abs(V.z[0]) < 1e-12 && Math.abs(V.z[1]) < 1e-12 && V.z[2] > 0;

// view coordinates <-> world
export function viewToWorld(v, a, b) {
  const V = v.V;
  const p = [a * V.x[0] + b * V.y[0], a * V.x[1] + b * V.y[1], a * V.x[2] + b * V.y[2]];
  // on the plane z = 0 (the drawing's XY plane) when the view sees it, else on the plane through the target
  if (Math.abs(V.z[2]) > 1e-9) { const lam = -p[2] / V.z[2]; return [p[0] + lam * V.z[0], p[1] + lam * V.z[1], p[2] + lam * V.z[2]]; }
  const tg = (v.vp && v.vp.target) || [0, 0, 0];
  const lam = (tg[0] * V.z[0] + tg[1] * V.z[1] + tg[2] * V.z[2]);
  return [p[0] + lam * V.z[0], p[1] + lam * V.z[1], p[2] + lam * V.z[2]];
}
export function sheetToView(v, x, y) { return [(x - v.t[0]) / v.s, (y - v.t[1]) / v.s]; }
export function worldToView(v, p) { const V = v.V; return [V.x[0] * p[0] + V.x[1] * p[1] + V.x[2] * (p[2] || 0), V.y[0] * p[0] + V.y[1] * p[1] + V.y[2] * (p[2] || 0)]; }
export function worldToSheetV(v, p) { const q = worldToView(v, p); return [q[0] * v.s + v.t[0], q[1] * v.s + v.t[1]]; }
// paper space: view coordinates are paper space drawing coordinates (V = identity)
export function pickView(S, x, y) {
  for (let i = S.views.length - 1; i >= 0; i--) if (S.kind === 'model' || viewContains(S.views[i], x, y)) return S.views[i];
  return S.paperView;
}
// The model views of a layout whose window contains the sheet point (the Model sheet: its one view).
export function viewsAt(S, x, y) { return S.kind === 'model' ? S.views.slice(0, 1) : S.views.filter(v => viewContains(v, x, y)); }
// Drawing coordinates of a sheet point seen through view v (or paper space), in the sheetToWorld result shape.
export function pointThrough(doc, S, v, xmm, ymm) {
  const q = sheetToView(v, xmm, ymm);
  const w = viewToWorld(v, q[0], q[1]);
  return { x: w[0], y: w[1], z: w[2], space: v.space, viewportId: v.id, xmm, ymm, units: v.space === 'paper' ? v.unitsName : doc.units.name, unitsPerMM: 1 / v.s, exact: false,
    paperUnitMM: S.paperView ? S.paperView.unitMM : 1, paperUnits: S.paperView ? S.paperView.unitsName : 'mm' };
}
export { makeView };
