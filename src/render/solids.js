// 3D solids (ACIS) preparation and drawing: wireframe, hidden line, shaded.
import { parseAcis } from '../acis/model.js';
import { tessellateFace, bodyExtent, sampleEdge, faceIsolines } from '../acis/tess.js';
import { Raster } from './raster.js';
import { apply } from '../core/math3.js';

const ISOLINES = 4;

function acisXf(m, p) {
  if (!m) return p;
  const a = m.a, s = m.s;
  return [
    (p[0] * a[0] + p[1] * a[3] + p[2] * a[6]) * s + a[9],
    (p[0] * a[1] + p[1] * a[4] + p[2] * a[7]) * s + a[10],
    (p[0] * a[2] + p[1] * a[5] + p[2] * a[8]) * s + a[11],
  ];
}
function acisXfDir(m, n) {
  if (!m) return n;
  const a = m.a;
  const v = [n[0] * a[0] + n[1] * a[3] + n[2] * a[6], n[0] * a[1] + n[1] * a[4] + n[2] * a[7], n[0] * a[2] + n[1] * a[5] + n[2] * a[8]];
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function mDir(M, n) {
  // normal transform: use linear part (assume no strong shear); renormalise
  const v = [M[0] * n[0] + M[3] * n[1] + M[6] * n[2], M[1] * n[0] + M[4] * n[1] + M[7] * n[2], M[2] * n[0] + M[5] * n[1] + M[8] * n[2]];
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function mDet(M) {
  return M[0] * (M[4] * M[8] - M[7] * M[5]) - M[3] * (M[1] * M[8] - M[7] * M[2]) + M[6] * (M[1] * M[5] - M[4] * M[2]);
}

// Parse + tessellate every ACIS prim once. tolHint: absolute chord tolerance in WCS units (optional).
export function prepareSolids(prims, tolHint) {
  for (const p of prims) {
    if (p.t !== 'acis' || p._bodies) continue;
    p._bodies = [];
    let model;
    try { model = parseAcis(p.data); } catch (e) { p._error = e.message; continue; }
    const M = p.M;
    const ms = M ? Math.cbrt(Math.abs(mDet(M))) || 1 : 1;
    const flip = M ? mDet(M) < 0 : false;
    for (const b of model.bodies) {
      const bs = b.matrix ? Math.abs(b.matrix.s) || 1 : 1;
      let tol = bodyExtent(b) * 4e-4;
      if (tolHint > 0) tol = Math.min(tol, tolHint / (ms * bs));
      tol = Math.max(tol, bodyExtent(b) * 2e-5);
      const W = (q) => { const r = acisXf(b.matrix, q); return M ? apply(M, r[0], r[1], r[2]) : r; };
      const WN = (n) => { const r = acisXfDir(b.matrix, n); return M ? mDir(M, r) : r; };
      const out = { faces: [], edges: [], isolines: [] };
      for (const f of b.faces) {
        let t = null;
        try { t = tessellateFace(f, tol); } catch (e) { t = null; }
        if (t && t.tris.length) {
          const tris = flip ? t.tris.map(x => [x[0], x[2], x[1]]) : t.tris;
          out.faces.push({ pos: t.pos.map(W), nrm: t.nrm.map(WN), tris, color: f.color });
          try { for (const l of faceIsolines(f, t, ISOLINES, tol)) out.isolines.push(l.map(W)); } catch (e) { /* ignore */ }
        }
      }
      for (const e of b.edges) {
        try { const s = sampleEdge(e, tol); if (s.length >= 2) out.edges.push(s.map(W)); } catch (err) { /* ignore */ }
      }
      p._bodies.push(out);
    }
  }
}

export function solidExtents(prim) {
  prepareSolids([prim]);
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const add = (q) => { for (let k = 0; k < 3; k++) { if (q[k] < mn[k]) mn[k] = q[k]; if (q[k] > mx[k]) mx[k] = q[k]; } };
  for (const b of prim._bodies || []) {
    for (const e of b.edges) for (const q of e) add(q);
    for (const f of b.faces) for (const q of f.pos) add(q);
  }
  return [mn[0], mn[1], mn[2], mx[0], mx[1], mx[2]];
}

const WIRE = /^(2dwireframe|wireframe|2d wireframe|)$/i;
const HIDDEN = /hidden|sketchy/i;
const EDGES_ON = /with edges|realistic|conceptual|shades of gray|x-ray|sketchy/i;

function polyOps(pts, P) {
  const ops = [];
  for (let i = 0; i < pts.length; i++) { const q = P(pts[i]); ops.push(i ? 1 : 0, q[0], q[1]); }
  return ops;
}

export function drawSolids(prims, view, device, opts = {}) {
  const solids = prims.filter(p => p.t === 'acis');
  if (!solids.length) return;
  prepareSolids(solids, opts.tolHint || (view.scale > 0 ? 0.05 / view.scale : 0));
  const A = view.A, t = view.t;
  const P = (p) => [A[0] * p[0] + A[1] * p[1] + A[2] * p[2] + t[0], A[3] * p[0] + A[4] * p[1] + A[5] * p[2] + t[1]];
  const V = view.V || { z: [0, 0, 1] };
  const D = (p) => V.z[0] * p[0] + V.z[1] * p[1] + V.z[2] * p[2];
  const vs = String(opts.visualStyle || '');
  const styleFor = opts.styleFor || ((p) => ({ stroke: p.color ? p.color.rgb : [0, 0, 0], lw: p.lw || 0.18, cap: 'round', join: 'round' }));

  if (WIRE.test(vs)) {
    for (const p of solids) {
      const st = styleFor(p);
      for (const b of p._bodies || []) {
        const ops = [];
        for (const e of b.edges) ops.push(...polyOps(e, P));
        for (const l of b.isolines) ops.push(...polyOps(l, P));
        if (ops.length) device.path(ops, { ...st, fill: null });
      }
    }
    return;
  }

  // raster over clip rect
  let [x0, y0, x1, y1] = opts.clipRectMM || bboxOf(solids, P);
  const bb = bboxOf(solids, P);
  x0 = Math.max(x0, bb[0]); y0 = Math.max(y0, bb[1]); x1 = Math.min(x1, bb[2]); y1 = Math.min(y1, bb[3]);
  if (!(x1 > x0 && y1 > y0)) return;
  let ppm = opts.pxPerMM || 8;
  const maxPx = opts.maxPx || 4000;
  if ((x1 - x0) * ppm > maxPx) ppm = maxPx / (x1 - x0);
  if ((y1 - y0) * ppm > maxPx) ppm = maxPx / (y1 - y0);
  const W = Math.max(1, Math.ceil((x1 - x0) * ppm)), H = Math.max(1, Math.ceil((y1 - y0) * ppm));
  const R = new Raster(W, H, [0, 0, 0, 0]);
  // screen: x right, y down, z larger = closer (depth along view dir towards viewer)
  const S = (p) => { const q = P(p); return [(q[0] - x0) * ppm, (y1 - q[1]) * ppm, D(p) * view.scale * ppm]; };
  const shaded = !HIDDEN.test(vs);
  const L = norm3(add3(add3(V.z, mul3(V.y, 0.6)), mul3(V.x, -0.5)));
  const gray = /gray|grey/i.test(vs);
  for (const p of solids) {
    const base = p.color && p.color.rgb ? p.color.rgb : [200, 200, 200];
    const c0 = (base[0] > 245 && base[1] > 245 && base[2] > 245) ? [200, 200, 200] : base;
    for (const b of p._bodies || []) {
      for (const f of b.faces) {
        const Ps = f.pos.map(S);
        let C;
        if (shaded) {
          const fc = f.color && f.color.rgb ? f.color.rgb : c0;
          C = f.nrm.map(n => {
            let d = Math.abs(dot3(n, L));
            const k = 0.3 + 0.7 * d;
            let c = [fc[0] * k, fc[1] * k, fc[2] * k];
            if (gray) { const g = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]; c = [g, g, g]; }
            return c;
          });
        } else C = f.pos.map(() => [255, 255, 255]);
        R.fillTriangles(Ps, C, f.tris, true);
      }
    }
  }
  if (shaded) {
    if (/x-ray/i.test(vs)) for (let i = 3; i < R.rgba.length; i += 4) if (R.rgba[i]) R.rgba[i] = 128;
    device.image({ rgba: R.rgba, w: W, h: H }, [W / ppm, 0, 0, H / ppm, x0, y1 - H / ppm]);
  } else if (opts.hiddenFillWhite) {
    device.image({ rgba: R.rgba, w: W, h: H }, [W / ppm, 0, 0, H / ppm, x0, y1 - H / ppm]);
  }
  if (shaded && !EDGES_ON.test(vs)) return;
  // visible edges as vectors
  const bias = Math.max(1.5, ppm * 0.15);
  for (const p of solids) {
    const st = styleFor(p);
    for (const b of p._bodies || []) {
      const ops = [];
      for (const e of b.edges) visiblePieces(e, S, R, bias, ppm, x0, y1, ops);
      for (const e of silhouettes(b, V.z)) visiblePieces(e, S, R, bias, ppm, x0, y1, ops);
      if (ops.length) device.path(ops, { ...st, fill: null });
    }
  }
}

// silhouette segments of curved faces for a view direction
function silhouettes(b, vz) {
  const out = [];
  for (const f of b.faces) {
    if (f.tris.length < 2) continue;
    // planar faces have no silhouettes
    const n0 = f.nrm[0];
    let planar = true;
    for (let i = 1; i < f.nrm.length; i += Math.max(1, (f.nrm.length / 16) | 0)) { const n = f.nrm[i]; if (Math.abs(n[0] * n0[0] + n[1] * n0[1] + n[2] * n0[2]) < 0.9999) { planar = false; break; } }
    if (planar) continue;
    const side = f.tris.map(([a, b2, c]) => {
      const n = [f.nrm[a][0] + f.nrm[b2][0] + f.nrm[c][0], f.nrm[a][1] + f.nrm[b2][1] + f.nrm[c][1], f.nrm[a][2] + f.nrm[b2][2] + f.nrm[c][2]];
      return (n[0] * vz[0] + n[1] * vz[1] + n[2] * vz[2]) >= 0 ? 1 : -1;
    });
    const em = new Map();
    f.tris.forEach((t, ti) => {
      for (let k = 0; k < 3; k++) {
        const a = t[k], c = t[(k + 1) % 3];
        const key = a < c ? a * 1048576 + c : c * 1048576 + a;
        const o = em.get(key);
        if (o === undefined) em.set(key, ti);
        else if (o >= 0) { if (side[o] !== side[ti]) out.push([f.pos[a], f.pos[c]]); em.set(key, -1); }
      }
    });
  }
  return out;
}

function visiblePieces(pts, S, R, bias, ppm, x0, y1, ops) {
  // subdivide each segment into ~0.5px steps and keep visible runs
  let run = false;
  const emit = (q, move) => { ops.push(move ? 0 : 1, q[0] / ppm + x0, y1 - q[1] / ppm); };
  for (let i = 1; i < pts.length; i++) {
    const a = S(pts[i - 1]), b = S(pts[i]);
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(L / 0.75));
    for (let k = (i === 1 ? 0 : 1); k <= n; k++) {
      const u = k / n;
      const q = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
      const vis = R.isVisible(q[0], q[1], q[2], bias);
      if (vis) {
        if (!run) { emit(q, true); run = true; }
        else if (k === n || k % 8 === 0) emit(q, false);
      } else if (run) {
        emit(q, false); run = false;
      }
    }
    if (run) { /* continue run across vertices */ }
  }
}

function bboxOf(solids, P) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of solids) for (const b of p._bodies || []) {
    for (const f of b.faces) for (const q of f.pos) { const r = P(q); if (r[0] < x0) x0 = r[0]; if (r[1] < y0) y0 = r[1]; if (r[0] > x1) x1 = r[0]; if (r[1] > y1) y1 = r[1]; }
    for (const e of b.edges) for (const q of e) { const r = P(q); if (r[0] < x0) x0 = r[0]; if (r[1] < y0) y0 = r[1]; if (r[0] > x1) x1 = r[0]; if (r[1] > y1) y1 = r[1]; }
  }
  return [x0 - 1, y0 - 1, x1 + 1, y1 + 1];
}
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
