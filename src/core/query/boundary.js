// Area at a point from the lines around it, the way AutoCAD's BOUNDARY command and HATCH "pick an internal point"
// find it: island detection on (style Outer, AutoCAD's initial HPISLANDDETECTION = 1), gaps up to 1 mm closed (as
// AutoCAD's HPGAPTOL does when set; see GAP_MM),
// boundary set = everything visible in the view under the point (the viewport there, or paper space outside the
// viewports of a layout; frozen and off layers are not in the index, block clips and the view's own edge are
// respected). Lines, arcs, circles, ellipses, polylines (bulges as exact arcs), splines (followed within a stated
// tolerance, then marked not exact), multilines, rays and construction lines count, also inside blocks (through their
// placements); text, dimensions, leaders, tables, hatches and points do not.
//
// Method: the curves near the point are split where they cross or touch (a planar arrangement, tolerance relative
// to the size of the coordinates), the faces of the arrangement are walked with the face on the left, and the face
// containing the point is the smallest anticlockwise boundary around it. Closed shapes inside it (islands: other
// connected groups of curves) are taken out. Areas are exact: straight sides by the shoelace formula, arcs by their
// closed form (the circular or elliptical segment added), in drawing units of the view (model units through a
// viewport, never paper units). The search starts near the point and grows until the face closes inside it.
import { pointAt, derivAt, areaVec, curveLength, sampleCurve, translateCurve, integrate, TAU } from './curves.js';
import { intersect, nearest, pointInPoly } from './ops2d.js';
import { sheetToView, worldToView, viewsAt, isPlan } from './sheetinfo.js';

// the objects AutoCAD's boundary detection uses
const USE = new Set(['LINE', 'XLINE', 'RAY', 'ARC', 'CIRCLE', 'ELLIPSE', 'LWPOLYLINE', 'POLYLINE2D', 'POLYLINE3D', 'SPLINE', 'MLINE']);
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const TOO_SLOW = new Error('boundary search over its time budget');
const nextTask = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r))
  : (typeof MessageChannel !== 'undefined' ? (() => { const ch = new MessageChannel(), q = []; ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); }; return () => new Promise(r => { q.push(r); ch.port2.postMessage(0); }); })() : () => new Promise(r => setTimeout(r, 0)));
// splines are followed by straight pieces this close to the curve: 0.001 mm on the sheet (0.1 mm at 1:100)
export const SPLINE_TOL_MM = 1e-3;
const LIMIT_PIECES = 400000;

// ---------- 2D curve helpers (view coordinates) ----------
const cr = (a, b) => a[0] * b[1] - a[1] * b[0];
function normT(c, t) {
  const lo = Math.min(c.t0, c.t1), hi = Math.max(c.t0, c.t1);
  let x = lo + ((((t - lo) % TAU) + TAU) % TAU);
  if (hi - lo >= TAU - 1e-12) return x;
  if (x <= hi + 1e-12) return Math.min(x, hi);
  if (x >= lo + TAU - 1e-12) return lo;
  return null;
}
function arcBox(c) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (p) => { if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1]; if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1]; };
  add(pointAt(c, c.t0)); add(pointAt(c, c.t1));
  for (const k of [0, 1]) {
    const t = Math.atan2(c.v[k], c.u[k]);
    for (const tt of [t, t + Math.PI]) { const n = normT(c, tt); if (n != null) add(pointAt(c, n)); }
  }
  return b;
}
function ebox(e) { return e.k === 'L' ? [Math.min(e.a[0], e.b[0]), Math.min(e.a[1], e.b[1]), Math.max(e.a[0], e.b[0]), Math.max(e.a[1], e.b[1])] : arcBox(e); }
const isCirc = (c) => { const lu = Math.hypot(c.u[0], c.u[1]), lv = Math.hypot(c.v[0], c.v[1]); return Math.abs(lu - lv) <= 1e-12 * Math.max(lu, lv) && Math.abs(c.u[0] * c.v[0] + c.u[1] * c.v[1]) <= 1e-12 * lu * lv; };
// a spline as straight pieces within tol (drawing units)
function flatten(c, tol, out) {
  const S = sampleCurve(c, 4);
  const dev = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy); return L > 0 ? Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / L : Math.hypot(p[0] - a[0], p[1] - a[1]); };
  const seg = (t0, p0, t1, p1, d) => {
    const tm = (t0 + t1) / 2, pm = pointAt(c, tm);
    const q1 = pointAt(c, (t0 + tm) / 2), q2 = pointAt(c, (tm + t1) / 2);
    if (d >= 22 || out.length > 20000 || Math.max(dev(pm, p0, p1), dev(q1, p0, p1), dev(q2, p0, p1)) <= tol) { out.push([p0, p1, t0, t1]); return; }
    seg(t0, p0, tm, pm, d + 1); seg(tm, pm, t1, p1, d + 1);
  };
  for (let i = 1; i < S.length; i++) seg(S[i - 1][0], [S[i - 1][1], S[i - 1][2]], S[i][0], [S[i][1], S[i][2]], 0);
}
// pieces of a curve between the points where it crosses a polygon's sides, kept where keep(mid) holds
function clipCurve(c, polys, keep) {
  const ts = c.k === 'L' ? [0, 1] : [c.t0, c.t1];
  for (const P of polys) for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length];
    if (a[0] === b[0] && a[1] === b[1]) continue;
    let xs = []; try { xs = intersect(c, { k: 'L', a, b }); } catch (e) { xs = []; }
    for (const r of xs) { const t = c.k === 'L' ? r.t1 : normT(c, r.t1); if (t != null) ts.push(t); }
  }
  const dir = c.k === 'A' && c.t1 < c.t0 ? -1 : 1;
  ts.sort((x, y) => dir * (x - y));
  const out = [];
  for (let i = 1; i < ts.length; i++) {
    const t0 = ts[i - 1], t1 = ts[i];
    if (t1 === t0) continue;
    if (!keep(pointAt(c, (t0 + t1) / 2))) continue;
    out.push(c.k === 'L' ? { k: 'L', a: pointAt(c, t0), b: pointAt(c, t1), ...(c.src ? { src: c.src, s0: c.s0 + (c.s1 - c.s0) * t0, s1: c.s0 + (c.s1 - c.s0) * t1 } : null) } : { ...c, t0, t1 });
  }
  return out;
}

// ---------- tiny gaps between line ends (AutoCAD's gap tolerance, HPGAPTOL) ----------
// Real plans have line ends that miss the next line by a few thousandths of a mm (drawings attached from other files
// and turned keep their coordinates only that well). A region must not flow out through such a gap, so an end where
// no other line continues (a dead end) is joined by a straight bridge to the nearest point of another line no farther
// than the gap tolerance. The same rule is used by the walk and by the exact arrangement, so both find the same face.
// Size the bridges of a face are reported (result.gapsClosed, gapMax), and the area they can change: any other way of
// closing a gap of size g stays within g of it, so the area moves by at most pi g^2 per gap.
// The tolerance, 1 mm in the drawing: measured on the 16 real plans, the gaps between a line end and the next line
// on wall, finish, door and stair layers spread evenly from 0.0001 mm to 2 mm (1,561 ends; drafting slips, too
// small to see on any print), then more of them appear from 2 mm up (real details: joints, offsets), and real
// openings are hundreds of mm.
export const GAP_MM = 1; // gap tolerance, in mm (drawing units are converted; see gapTolOf)
export const GAP_REL = 1e-7; // drawings without units: of the distance from the drawing's origin
const fullCircle = (e) => e.k === 'A' && Math.abs(e.te - e.ts) >= TAU - 1e-9;
function prepEdge(e) {
  if (e.len != null) return e;
  const ts = e.k === 'L' ? 0 : e.t0, te = e.k === 'L' ? 1 : e.t1;
  e.ts = ts; e.te = te;
  e.len = e.k === 'L' ? Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]) : Math.max(Math.hypot(e.u[0], e.u[1]), Math.hypot(e.v[0], e.v[1])) * Math.abs(te - ts);
  e.pa = e.k === 'L' ? e.a : pointAt(e, ts); e.pb = e.k === 'L' ? e.b : pointAt(e, te);
  return e;
}
// direction (angle, signed curvature) of edge f leaving parameter u (0..1) in direction d, and the length left
function branchOf(f, u, d) {
  const rem = f.len * (d > 0 ? 1 - u : u);
  if (f.k === 'L') { const dx = (f.b[0] - f.a[0]) * d, dy = (f.b[1] - f.a[1]) * d; return { k: f.idx, f, u, d, ang: Math.atan2(dy, dx), kap: 0, rem }; }
  const t = f.ts + (f.te - f.ts) * u, s = (f.te > f.ts ? 1 : -1) * d;
  const D = derivAt(f, t), T = [D[0] * s, D[1] * s], co = Math.cos(t), si = Math.sin(t);
  const dd = [-(f.u[0] * co + f.v[0] * si), -(f.u[1] * co + f.v[1] * si)], L = Math.hypot(T[0], T[1]);
  return { k: f.idx, f, u, d, ang: Math.atan2(T[1], T[0]), kap: cr(T, dd) / (L * L * L), rem };
}
// two branches that stay within the tolerance of each other (the same line drawn twice, a hair apart) are one
function sameBranch(a, b, eps) { const r = Math.max(Math.min(a.rem, b.rem), eps); let da = Math.abs(a.ang - b.ang); if (da > Math.PI) da = 2 * Math.PI - da; return da * r <= 2 * eps && Math.abs(a.kap - b.kap) * r * r <= 4 * eps; }
// where edge f passes within eps of X: { u (0..1), d } or null
function footOn(f, X, eps) {
  let t, dd;
  if (f.k === 'L') { const rx = f.b[0] - f.a[0], ry = f.b[1] - f.a[1]; t = Math.max(0, Math.min(1, ((X[0] - f.a[0]) * rx + (X[1] - f.a[1]) * ry) / (rx * rx + ry * ry))); dd = Math.hypot(f.a[0] + rx * t - X[0], f.a[1] + ry * t - X[1]); }
  else { const r = nearest(f, X); if (!r) return null; t = normT(f, r.t); if (t == null) return null; dd = r.d; t = (t - f.ts) / (f.te - f.ts); }
  return dd <= eps ? { u: t, d: dd } : null;
}
// the branches leaving X along edge f, if f passes within eps of X
function branchesAt(X, f, eps, list) {
  if (f.len <= 4 * eps) return null; // shorter than the tolerance
  const ft = footOn(f, X, eps);
  if (!ft) return null;
  const uu = ft.u;
  const atS = uu * f.len <= 2 * eps || Math.hypot(f.pa[0] - X[0], f.pa[1] - X[1]) <= 2 * eps;
  const atE = (1 - uu) * f.len <= 2 * eps || Math.hypot(f.pb[0] - X[0], f.pb[1] - X[1]) <= 2 * eps;
  let fw = null, bw = null;
  if (fullCircle(f) && (atS || atE)) { fw = branchOf(f, 0, 1); bw = branchOf(f, 1, -1); } // a whole circle at its seam
  else { if (!atE) fw = branchOf(f, atS ? 0 : uu, 1); if (!atS) bw = branchOf(f, atE ? 1 : uu, -1); }
  if (fw) list.push(fw);
  if (bw) list.push(bw);
  return { fw, bw };
}
// An end where no other line continues: every line meeting there leaves it the same way (repeats of one line).
function deadEnd(X, cands, eps) {
  const list = [];
  for (const f of cands) if (!f.bridge) branchesAt(X, f, eps, list);
  return list.length > 0 && list.every(b => sameBranch(list[0], b, eps));
}
const nearBox = (b, X, r) => X[0] >= b[0] - r && X[0] <= b[2] + r && X[1] >= b[1] - r && X[1] <= b[3] + r;
// The bridge closing the gap at end X of edge e (cands: the lines near X), or null.
function bridgeAt(X, e, cands, eps, tol) {
  if (!(tol > eps) || !deadEnd(X, cands, eps)) return null;
  // a line that runs a hair past a line it crosses (an overrun at a corner) is joined already: no bridge. A spline is
  // one line (all its straight stand-ins), and the point where a piece joins the next piece of its own object is no
  // crossing (a polyline whose last piece is shorter than the tolerance still gets its gap closed).
  const own = e.src ? cands.filter(g => g.src === e.src && !g.bridge) : [e];
  const far = Math.hypot(e.pa[0] - X[0], e.pa[1] - X[1]) <= Math.hypot(e.pb[0] - X[0], e.pb[1] - X[1]) ? e.pb : e.pa;
  for (const f of cands) {
    if (f === e || f.bridge || (e.src && f.src === e.src) || !nearBox(f.box, X, tol)) continue;
    for (const g of own) {
      if (!nearBox(g.box, X, tol)) continue;
      for (const r of xsect(g, f, eps)) {
        const P = r.p || (g.k === 'L' ? [g.a[0] + (g.b[0] - g.a[0]) * r.t1, g.a[1] + (g.b[1] - g.a[1]) * r.t1] : pointAt(g, r.t1));
        const d = Math.hypot(P[0] - X[0], P[1] - X[1]);
        if (d <= eps || d > tol) continue;
        if (g === e && f.id === e.id && Math.hypot(P[0] - far[0], P[1] - far[1]) <= 2 * eps) continue;
        return null;
      }
    }
  }
  let best = null;
  for (const f of cands) {
    if (f === e || f.bridge || !nearBox(f.box, X, tol)) continue;
    const r = nearest(f, X);
    if (r && r.d > eps && r.d <= tol && (!best || r.d < best.d)) best = { p: r.p, d: r.d };
  }
  // an arc whose two ends nearly meet
  if (e.k === 'A' && !fullCircle(e)) { const O = Math.hypot(e.pa[0] - X[0], e.pa[1] - X[1]) <= eps ? e.pb : e.pa, d = Math.hypot(O[0] - X[0], O[1] - X[1]); if (d > eps && d <= tol && (!best || d < best.d)) best = { p: O, d }; }
  if (!best) return null;
  const b = { k: 'L', a: [X[0], X[1]], b: [best.p[0], best.p[1]], bridge: true, gap: best.d, id: -1 };
  b.box = ebox(b);
  return prepEdge(b);
}
// gap tolerance in the units of view v (drawing units through a view of the model, paper units on the paper)
export function gapTolOf(ix, v, q, opts = {}) {
  if (opts.gapTol != null) return opts.gapTol;
  const u = ix.doc && ix.doc.units;
  const mmPerUnit = v.space === 'paper' ? (v.unitMM || 1) : (u && u.toMeters ? u.toMeters * 1000 : null);
  if (mmPerUnit) return GAP_MM / mmPerUnit;
  return GAP_REL * Math.max(Math.hypot(q[0], q[1]), 1);
}

// ---------- the curves near the point ----------
// Clip polygons (view coordinates) that cut an object: the view's own edge (a viewport on a layout) and block clips.
function clipPolysOf(ix, G, id) {
  const v = G.v, out = [];
  if (v.space === 'model' && ix.S.kind !== 'model') {
    const b = ix.box, k = id * 4, r = v.rect;
    if (v.clip) out.push(v.clip.map(p => sheetToView(v, p[0], p[1])));
    else if (!(b[k] >= r[0] && b[k + 2] <= r[2] && b[k + 1] >= r[1] && b[k + 3] <= r[3])) out.push([[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]].map(p => sheetToView(v, p[0], p[1])));
  }
  for (let c = G.clips; c; c = c.parent) {
    const Vw = v.V;
    if (Math.abs(Vw.z[0] * c.n[0] + Vw.z[1] * c.n[1] + Vw.z[2] * c.n[2]) <= 0.999) continue;
    let cur = null;
    for (let i = 0; i < c.d.length;) {
      const op = c.d[i];
      if (op === 0) { cur = []; out.push(cur); cur.push(worldToView(v, [c.d[i + 1], c.d[i + 2], c.d[i + 3]])); i += 4; }
      else if (op === 1) { cur.push(worldToView(v, [c.d[i + 1], c.d[i + 2], c.d[i + 3]])); i += 4; }
      else if (op === 2) i += 10; else i += 1;
    }
  }
  return out.filter(p => p.length >= 2);
}
// Edges (L and A curves, moved so that the point q is the origin) of object id whose curves reach into box (view
// coordinates; null = all). Each edge: { k, ..., id, approx, box }. Splines become straight stand-ins within tol that
// remember the spline (src) and their parameters on it.
function edgesOfObject(ix, id, q, tol, info, box, out) {
  const G = ix.geom(id), e = G.ent;
  if (!e || !USE.has(e.type)) return;
  if (e.type === 'POLYLINE2D' && ((e.flag || 0) & 80)) return; // meshes
  const inBox = (b) => !box || (b[2] >= box[0] && b[0] <= box[2] && b[3] >= box[1] && b[1] <= box[3]);
  const mv = (c) => (c.k === 'L' ? { k: 'L', a: [c.a[0] - q[0], c.a[1] - q[1]], b: [c.b[0] - q[0], c.b[1] - q[1]] } : { k: 'A', c: [c.c[0] - q[0], c.c[1] - q[1]], u: [c.u[0], c.u[1]], v: [c.v[0], c.v[1]], t0: c.t0, t1: c.t1 });
  let polys = null;
  for (const cu of G.curves) {
    let cs = [];
    const c = cu.c2;
    if (c.k === 'L') { if (c.a[0] === c.b[0] && c.a[1] === c.b[1]) continue; cs.push({ k: 'L', a: [c.a[0], c.a[1]], b: [c.b[0], c.b[1]] }); }
    else if (c.k === 'A') {
      if (!(Math.hypot(c.u[0], c.u[1]) > 0 && Math.hypot(c.v[0], c.v[1]) > 0) || Math.abs(cr(c.u, c.v)) <= 1e-14 * Math.hypot(c.u[0], c.u[1]) * Math.hypot(c.v[0], c.v[1])) { // seen edge on
        const S = sampleCurve(c, 8); for (let i = 1; i < S.length; i++) cs.push({ k: 'L', a: [S[i - 1][1], S[i - 1][2]], b: [S[i][1], S[i][2]], approx: true });
      } else cs.push({ k: 'A', c: [c.c[0], c.c[1]], u: [c.u[0], c.u[1]], v: [c.v[0], c.v[1]], t0: c.t0, t1: c.t1 });
    } else {
      // splines: straight pieces within tol, only where they reach into the box
      const segs = [];
      const S = sampleCurve(c, 8);
      let bb = [Infinity, Infinity, -Infinity, -Infinity];
      for (const s of S) { bb[0] = Math.min(bb[0], s[1]); bb[1] = Math.min(bb[1], s[2]); bb[2] = Math.max(bb[2], s[1]); bb[3] = Math.max(bb[3], s[2]); }
      if (c.k === 'N') for (const p of c.P) { bb[0] = Math.min(bb[0], p[0]); bb[1] = Math.min(bb[1], p[1]); bb[2] = Math.max(bb[2], p[0]); bb[3] = Math.max(bb[3], p[1]); }
      if (!inBox(bb)) continue;
      flatten(c, tol, segs);
      const src = translateCurve(c, [-q[0], -q[1], 0]); // the curve itself: areas and lengths along it, not its chords
      for (const [a, b, t0, t1] of segs) if (a[0] !== b[0] || a[1] !== b[1]) cs.push({ k: 'L', a, b, approx: true, src, s0: t0, s1: t1 });
      info.splines++;
    }
    for (let ce of cs) {
      if (!inBox(ebox(ce))) continue;
      if (polys === null) polys = clipPolysOf(ix, G, id);
      const pieces = polys.length ? clipCurve(ce, polys, (m) => ix.visible(G, m)) : [ce];
      if (polys.length && pieces.length !== 1) info.clipped = true;
      for (const pc of pieces) {
        const m = mv(pc);
        m.id = id; if (ce.approx) m.approx = true;
        if (pc.src) { m.src = pc.src; m.s0 = pc.s0; m.s1 = pc.s1; }
        m.box = ebox(m);
        out.push(m);
      }
    }
  }
}
// Edges of the objects of view vi whose curves reach into box (view coordinates, untranslated).
function* gather(ix, vi, box, q, info) {
  const v = ix.views[vi];
  const sb = [box[0] * v.s + v.t[0], box[1] * v.s + v.t[1], box[2] * v.s + v.t[0], box[3] * v.s + v.t[1]];
  const ids = ix.candidates(sb[0], sb[1], sb[2], sb[3]);
  const edges = [];
  const tol = SPLINE_TOL_MM / v.s;
  let n = 0;
  for (const id of ids) {
    if (ix.oView[id] !== vi) continue;
    if ((++n & 63) === 0) yield;
    edgesOfObject(ix, id, q, tol, info, box, edges);
  }
  return edges;
}

// Where two curves cross or touch, as intersect(); except where a straight line touches a circle or arc (its
// distance from the centre equals the radius within eps). The line and the curve then stay within the tolerance of
// each other for sqrt(2 R eps) on both sides of the touching point (half a mm for a door swing), so the crossings a
// solver finds there are rounding noise: they meet at one point, the touching point, or only at an end of one lying
// on the other (a door leaf's end and its swing are drawn this way), which the arrangement finds by itself.
function xsect(A, B, eps) {
  let xs = []; try { xs = intersect(A, B); } catch (e) { xs = []; }
  if (!xs.length || (A.k === 'L' && B.k === 'L')) return xs;
  // Crossings closer together than LENS (or to an end of one lying on the other) are one meeting: the two curves stay
  // within a hair of each other between them, and taken apart they would make a sliver whose sides cannot be ordered.
  const LENS = 64 * eps;
  const ptA = (r) => (A.k === 'L' ? [A.a[0] + (A.b[0] - A.a[0]) * r.t1, A.a[1] + (A.b[1] - A.a[1]) * r.t1] : pointAt(A, r.t1));
  const endsOn = [];
  const near = (c, P) => { const n = nearest(c, P); return n && n.d <= eps; };
  for (const P of A.k === 'L' ? [A.a, A.b] : [pointAt(A, A.t0), pointAt(A, A.t1)]) if (near(B, P)) endsOn.push(P);
  for (const P of B.k === 'L' ? [B.a, B.b] : [pointAt(B, B.t0), pointAt(B, B.t1)]) if (near(A, P)) endsOn.push(P);
  const kept = [], at = [];
  for (const r of xs) {
    const P = ptA(r);
    if (endsOn.some(Q => Math.hypot(P[0] - Q[0], P[1] - Q[1]) <= LENS)) continue; // the end contact is the meeting
    if (at.some(Q => Math.hypot(P[0] - Q[0], P[1] - Q[1]) <= LENS)) continue;
    kept.push(r); at.push(P);
  }
  xs = kept;
  if (!xs.length || (A.k === 'L') === (B.k === 'L')) return xs;
  const L = A.k === 'L' ? A : B, C = A.k === 'L' ? B : A;
  const R = Math.hypot(C.u[0], C.u[1]), lv0 = Math.hypot(C.v[0], C.v[1]);
  if (!(Math.abs(R - lv0) <= 1e-9 * R && Math.abs(C.u[0] * C.v[0] + C.u[1] * C.v[1]) <= 1e-9 * R * lv0)) return xs;
  const dx = L.b[0] - L.a[0], dy = L.b[1] - L.a[1], d2 = dx * dx + dy * dy;
  if (!(d2 > 0)) return xs;
  const t = ((C.c[0] - L.a[0]) * dx + (C.c[1] - L.a[1]) * dy) / d2, F = [L.a[0] + dx * t, L.a[1] + dy * t];
  const dc = Math.hypot(F[0] - C.c[0], F[1] - C.c[1]);
  if (!(Math.abs(dc - R) <= eps) || !(dc > 0)) return xs;
  // a line touching the circle: they meet at the touching point, or only at an end of one lying on the other (a door
  // leaf's end and its swing), which the arrangement finds by itself
  const T = [C.c[0] + (F[0] - C.c[0]) * R / dc, C.c[1] + (F[1] - C.c[1]) * R / dc];
  const zone = 2 * Math.sqrt(2 * R * eps) + 2 * eps;
  if (endsOn.some(P => Math.hypot(P[0] - T[0], P[1] - T[1]) <= zone)) return [];
  const tl = ((T[0] - L.a[0]) * dx + (T[1] - L.a[1]) * dy) / d2;
  if (tl < -1e-9 || tl > 1 + 1e-9) return [];
  const w = [T[0] - C.c[0], T[1] - C.c[1]];
  const ta = Math.atan2((w[0] * C.v[0] + w[1] * C.v[1]) / (R * R), (w[0] * C.u[0] + w[1] * C.u[1]) / (R * R));
  if (normT(C, ta) == null) return [];
  const r = { t1: Math.min(1, Math.max(0, tl)), t2: ta, p: T };
  return A.k === 'L' ? [r] : [{ t1: r.t2, t2: r.t1, p: T }];
}

// ---------- the planar arrangement ----------
// Splits every edge where it crosses or touches another (eps: distance under which two points are one), merges
// end points, drops repeated pieces, and links half-edges into face boundaries (face on the left).
function* arrange(edges, eps, info, gapTol = 0) {
  edges = edges.filter(e => !e.bridge); // bridges are made here, by the same rule as the walk's
  let n = edges.length;
  // pairs from a grid over the edges' boxes
  let x0, y0, x1, y1, side, cw, ch, cnt, cell;
  const cellsOf = (b, f) => {
    const i0 = Math.max(0, Math.floor((b[0] - eps - x0) / cw)), i1 = Math.min(side - 1, Math.floor((b[2] + eps - x0) / cw));
    const j0 = Math.max(0, Math.floor((b[1] - eps - y0) / ch)), j1 = Math.min(side - 1, Math.floor((b[3] + eps - y0) / ch));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) f(j * side + i);
  };
  const mkGrid = () => {
    n = edges.length;
    x0 = Infinity; y0 = Infinity; x1 = -Infinity; y1 = -Infinity;
    for (const e of edges) { const b = e.box; if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1]; if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3]; }
    side = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(n / 2))));
    cw = (x1 - x0) / side || 1; ch = (y1 - y0) / side || 1;
    cnt = new Int32Array(side * side + 1);
    for (const e of edges) cellsOf(e.box, (c) => { cnt[c + 1]++; });
    for (let c = 0; c < side * side; c++) cnt[c + 1] += cnt[c];
    cell = new Int32Array(cnt[side * side]); const pos = cnt.slice(0, side * side);
    edges.forEach((e, i) => cellsOf(e.box, (c) => { cell[pos[c]++] = i; }));
  };
  mkGrid();
  // tiny gaps at dead ends: bridges (see bridgeAt)
  if (gapTol > eps && n) {
    const bridges = [], seen = new Int32Array(n).fill(-1), r = gapTol + eps;
    for (let i = 0; i < n; i++) {
      const e = prepEdge(edges[i]);
      if (fullCircle(e)) continue;
      for (let k = 0; k < 2; k++) {
        const X = k ? e.pb : e.pa, cands = [], st = 2 * i + k;
        cellsOf([X[0] - r, X[1] - r, X[0] + r, X[1] + r], (c) => { for (let q = cnt[c]; q < cnt[c + 1]; q++) { const j = cell[q]; if (seen[j] === st) continue; seen[j] = st; if (nearBox(edges[j].box, X, r)) cands.push(prepEdge(edges[j])); } });
        const br = bridgeAt(X, e, cands, eps, gapTol);
        if (br) { br.bid = bridges.length; bridges.push(br); }
      }
      if ((i & 255) === 255) { if (info.deadline && now() > info.deadline) throw TOO_SLOW; yield; }
    }
    if (bridges.length) { edges = edges.concat(bridges); mkGrid(); }
    info.bridges = bridges.length;
  }
  const splits = edges.map(() => []), cross = [];
  const stamp = new Int32Array(n).fill(-1);
  const addSplit = (i, t) => { const e = edges[i]; if (e.k === 'A') { t = normT(e, t); if (t == null) return; } else if (t < 0 || t > 1) { if (t < -1e-9 || t > 1 + 1e-9) return; t = Math.min(1, Math.max(0, t)); } splits[i].push(t); };
  for (const e of edges) if (e.k === 'A') e.ends = [pointAt(e, e.t0), pointAt(e, e.t1)];
  const ends = (e) => (e.k === 'L' ? [e.a, e.b] : e.ends);
  let tests = 0;
  for (let i = 0; i < n; i++) {
    const A = edges[i], ba = A.box;
    cellsOf(ba, (c) => {
      for (let q = cnt[c]; q < cnt[c + 1]; q++) {
        const j = cell[q];
        if (j <= i || stamp[j] === i) continue;
        stamp[j] = i;
        const B = edges[j], bb = B.box;
        if (bb[0] > ba[2] + eps || bb[2] < ba[0] - eps || bb[1] > ba[3] + eps || bb[3] < ba[1] - eps) continue;
        tests++;
        if (A.k === 'L' && B.k === 'L') { lineLine(A, B, i, j, eps, splits, cross); continue; }
        let xs = [];
        xs = xsect(A, B, eps);
        if (xs.length && A.k === 'A' && B.k === 'A' && !(isCirc(A) && isCirc(B))) { A.numeric = true; B.numeric = true; }
        for (const r of xs) { addSplit(i, r.t1); addSplit(j, r.t2); cross.push(r.p || (A.k === 'L' ? [A.a[0] + (A.b[0] - A.a[0]) * r.t1, A.a[1] + (A.b[1] - A.a[1]) * r.t1] : pointAt(A, r.t1))); }
        // an end of one on the other (T joints, pieces drawn over each other)
        for (const p of ends(A)) if (p[0] >= bb[0] - eps && p[0] <= bb[2] + eps && p[1] >= bb[1] - eps && p[1] <= bb[3] + eps) { const r = nearest(B, p); if (r && r.d <= eps) addSplit(j, r.t); }
        for (const p of ends(B)) if (p[0] >= ba[0] - eps && p[0] <= ba[2] + eps && p[1] >= ba[1] - eps && p[1] <= ba[3] + eps) { const r = nearest(A, p); if (r && r.d <= eps) addSplit(i, r.t); }
      }
    });
    if ((i & 7) === 7 && info.deadline && now() > info.deadline) throw TOO_SLOW;
    if ((i & 127) === 127) { if (info.deadline && now() > info.deadline) throw TOO_SLOW; yield; }
  }
  info.tests = tests;
  // A whole circle is cut in four (a piece must not come back to its start); a copy of it drawn over it (or an arc of
  // it) must be cut at the same points, or the two would leave those points as two lines in exactly the same direction
  for (let i = 0; i < n; i++) {
    const e = edges[i];
    if (e.k !== 'A' || Math.abs(e.t1 - e.t0) < TAU - 1e-9) continue;
    for (let k = 1; k < 4; k++) { const t = e.t0 + (e.t1 - e.t0) * k / 4; addSplit(i, t); cross.push(pointAt(e, t)); }
  }
  // Every crossing splits every line passing within eps of it: lines drawn over each other must be cut at the same
  // places, or a third line crossing them would meet only one of them (and the faces on the two sides would leak
  // into each other along the copy it does not meet).
  for (const P of cross) {
    cellsOf([P[0], P[1], P[0], P[1]], (c) => {
      for (let q = cnt[c]; q < cnt[c + 1]; q++) {
        const j = cell[q], b = edges[j].box;
        if (P[0] < b[0] - eps || P[0] > b[2] + eps || P[1] < b[1] - eps || P[1] > b[3] + eps) continue;
        const r = nearest(edges[j], P);
        if (r && r.d <= eps) addSplit(j, r.t);
      }
    });
  }
  // pieces between the split points, in each edge's own direction
  const pieces = [];
  for (let i = 0; i < n; i++) {
    const e = edges[i];
    let ts;
    if (e.k === 'L') ts = [0, 1, ...splits[i]].sort((a, b) => a - b);
    else {
      ts = [e.t0, e.t1, ...splits[i]];
      if (Math.abs(e.t1 - e.t0) >= TAU - 1e-9) for (let k = 1; k < 4; k++) ts.push(e.t0 + (e.t1 - e.t0) * k / 4); // closed: never one piece
      const d = e.t1 < e.t0 ? -1 : 1;
      ts.sort((a, b) => d * (a - b));
    }
    const P = ts.map(t => pointAt(e, t));
    // every cut is kept, even one a hair from another: the tiny piece between them is shrunk to a point when the
    // points are joined below, which joins whatever met each of them (an end lying on this line a hair from its end)
    const keep = [0];
    for (let k = 1; k < ts.length; k++) {
      const last = keep[keep.length - 1];
      if (P[k][0] === P[last][0] && P[k][1] === P[last][1]) { if (k === ts.length - 1 && keep.length > 1) keep[keep.length - 1] = k; continue; }
      keep.push(k);
    }
    for (let k = 1; k < keep.length; k++) {
      const ta = ts[keep[k - 1]], tb = ts[keep[k]];
      if (e.k === 'L') pieces.push({ k: 'L', a: P[keep[k - 1]], b: P[keep[k]], id: e.id, approx: e.approx, ...(e.src ? { src: e.src, s0: e.s0 + (e.s1 - e.s0) * ta, s1: e.s0 + (e.s1 - e.s0) * tb } : null), ...(e.bridge ? { bridge: true, gap: e.gap, bid: e.bid } : null), ...(e.virtual ? { virtual: true, width: e.width } : null) });
      else {
        const pc = { k: 'A', c: e.c, u: e.u, v: e.v, t0: ta, t1: tb, id: e.id, numeric: e.numeric };
        // a piece that comes back to its start: two halves
        if (Math.hypot(P[keep[k]][0] - P[keep[k - 1]][0], P[keep[k]][1] - P[keep[k - 1]][1]) <= eps * 4) { const tm = (ta + tb) / 2; pieces.push({ ...pc, t1: tm }, { ...pc, t0: tm }); }
        else pieces.push(pc);
      }
    }
  }
  { if (info.deadline && now() > info.deadline) throw TOO_SLOW; yield; }
  // end points -> vertices (points closer than eps are one)
  const m = pieces.length;
  const px = new Float64Array(2 * m), py = new Float64Array(2 * m);
  pieces.forEach((p, i) => {
    const a = p.k === 'L' ? p.a : pointAt(p, p.t0), b = p.k === 'L' ? p.b : pointAt(p, p.t1);
    px[2 * i] = a[0]; py[2 * i] = a[1]; px[2 * i + 1] = b[0]; py[2 * i + 1] = b[1];
  });
  const par = new Int32Array(2 * m); for (let i = 0; i < 2 * m; i++) par[i] = i;
  const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const cs = eps * 2, grid = new Map();
  const keyOf = (i, j) => i * 4194301 + j;
  for (let k = 0; k < 2 * m; k++) {
    const ci = Math.floor(px[k] / cs), cj = Math.floor(py[k] / cs);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const L = grid.get(keyOf(ci + di, cj + dj));
      if (!L) continue;
      for (const o of L) if (Math.hypot(px[o] - px[k], py[o] - py[k]) <= eps) { const ra = find(o), rb = find(k); if (ra !== rb) par[rb] = ra; }
    }
    const key = keyOf(ci, cj);
    const L = grid.get(key); if (L) L.push(k); else grid.set(key, [k]);
  }
  const vid = new Int32Array(2 * m).fill(-1), vx = [], vy = [];
  for (let k = 0; k < 2 * m; k++) { const r = find(k); if (vid[r] < 0) { vid[r] = vx.length; vx.push(px[r]); vy.push(py[r]); } vid[k] = vid[r]; }
  { if (info.deadline && now() > info.deadline) throw TOO_SLOW; yield; }
  // pieces about as short as the tolerance (where three lines nearly meet, they leave a crumb of a triangle) are
  // shrunk to a point: their directions are not reliable, and the order of lines around a point must be
  const vp = new Int32Array(vx.length); for (let i = 0; i < vx.length; i++) vp[i] = i;
  const vf = (x) => { while (vp[x] !== x) { vp[x] = vp[vp[x]]; x = vp[x]; } return x; };
  let shrunk = 0;
  for (let i = 0; i < m; i++) {
    const p = pieces[i], u = vid[2 * i], w = vid[2 * i + 1];
    if (u === w) continue;
    const L = p.k === 'L' ? Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]) : Math.max(Math.hypot(p.u[0], p.u[1]), Math.hypot(p.v[0], p.v[1])) * Math.abs(p.t1 - p.t0);
    // a closed gap's free end moves onto the line it was joined to, not that line's point onto the free end
    if (L <= 4 * eps) { const a = vf(u), b = vf(w); if (a !== b) { if (p.bridge) vp[a] = b; else vp[b] = a; shrunk++; } }
  }
  // Two short pieces between the same two points (a lens no wider than the tolerance: a line ending on a small arc a
  // hair past where it crosses it) are one point too: their directions at the two ends cannot be told apart reliably,
  // and taken as they come they would twist the faces around them.
  const lens = new Map(), LENS = 64 * eps;
  for (let i = 0; i < m; i++) {
    const p = pieces[i], u = vf(vid[2 * i]), w = vf(vid[2 * i + 1]);
    if (u === w) continue;
    const L = p.k === 'L' ? Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]) : Math.max(Math.hypot(p.u[0], p.u[1]), Math.hypot(p.v[0], p.v[1])) * Math.abs(p.t1 - p.t0);
    if (L > LENS) continue;
    const key = Math.min(u, w) * 4194301 + Math.max(u, w);
    const g = lens.get(key);
    if (g) { g.n++; if (p.k !== g.k || p.k === 'A') g.diff = true; } else lens.set(key, { u, w, n: 1, k: p.k, diff: false });
  }
  for (const g of lens.values()) if (g.n >= 2 && g.diff) { const a = vf(g.u), b = vf(g.w); if (a !== b) { vp[b] = a; shrunk++; } }
  if (shrunk) for (let k = 0; k < 2 * m; k++) vid[k] = vf(vid[k]);
  // repeated pieces (the same line drawn twice, overlapping lines after splitting) are kept once
  const seen = new Map(), P = [];
  for (let i = 0; i < m; i++) {
    const p = pieces[i], u = vid[2 * i], w = vid[2 * i + 1];
    if (u === w) continue;
    let key;
    if (p.k === 'L') key = Math.min(u, w) + ',' + Math.max(u, w) + ',L';
    else { const mp = pointAt(p, (p.t0 + p.t1) / 2), g = eps * 8; key = Math.min(u, w) + ',' + Math.max(u, w) + ',' + Math.round(mp[0] / g) + ',' + Math.round(mp[1] / g); }
    if (seen.has(key)) continue;
    seen.set(key, true);
    p.va = u; p.vb = w;
    P.push(p);
  }
  return { pieces: P, vx, vy, eps };
}

// Where two straight pieces a + r t and b + s u cross: [t, u], or null. Decided by the signed distances of each
// one's ends from the other's line (robust for any angle): they cross only when both ends of each are clearly (more
// than eps) on opposite sides of the other; ends closer than eps are joints, found separately. The crossing is placed
// by the same distances, so nearly parallel lines are never cut at a point far off by rounding.
function llCross(ax, ay, rx, ry, bx, by, sx, sy, eps) {
  const lr = Math.hypot(rx, ry), ls = Math.hypot(sx, sy);
  if (!(lr > 0 && ls > 0)) return null;
  const o1 = (rx * (by - ay) - ry * (bx - ax)) / lr, o2 = (rx * (by + sy - ay) - ry * (bx + sx - ax)) / lr; // b ends from line a
  if (!((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps))) return null;
  const o3 = (sx * (ay - by) - sy * (ax - bx)) / ls, o4 = (sx * (ay + ry - by) - sy * (ax + rx - bx)) / ls; // a ends from line b
  if (!((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) return null;
  return [o3 / (o3 - o4), o1 / (o1 - o2)];
}
// Two straight edges: where they cross, and the ends of one lying on the other (within eps). No allocations.
function lineLine(A, B, i, j, eps, splits, cross = null) {
  const ax = A.a[0], ay = A.a[1], rx = A.b[0] - ax, ry = A.b[1] - ay;
  const bx = B.a[0], by = B.a[1], sx = B.b[0] - bx, sy = B.b[1] - by;
  const L1 = rx * rx + ry * ry, L2 = sx * sx + sy * sy;
  const X = llCross(ax, ay, rx, ry, bx, by, sx, sy, eps);
  if (X) { splits[i].push(X[0]); splits[j].push(X[1]); if (cross) cross.push([ax + rx * X[0], ay + ry * X[0]]); }
  const e2 = eps * eps;
  // ends of B on A
  for (let k = 0; k < 2; k++) {
    const px = k ? B.b[0] : bx, py = k ? B.b[1] : by;
    let t = ((px - ax) * rx + (py - ay) * ry) / L1;
    if (t <= 0 || t >= 1) continue;
    const dx = ax + rx * t - px, dy = ay + ry * t - py;
    if (dx * dx + dy * dy <= e2) splits[i].push(t);
  }
  for (let k = 0; k < 2; k++) {
    const px = k ? A.b[0] : ax, py = k ? A.b[1] : ay;
    let t = ((px - bx) * sx + (py - by) * sy) / L2;
    if (t <= 0 || t >= 1) continue;
    const dx = bx + sx * t - px, dy = by + sy * t - py;
    if (dx * dx + dy * dy <= e2) splits[j].push(t);
  }
}

// Order of lines leaving one point: by their direction a short way along them (64 x the tolerance, the distance
// within which two crossings are one meeting, see xsect), not at the point itself. Lines that leave in the same
// direction (a door leaf's end and its swing, tangent to each other) are then told apart by how they curve, whatever
// tiny rounding the directions carry in the frame of the view (the Model sheet and a layout view are turned
// differently); and two curves that touch (two crossings a hair apart, taken as one meeting) are ordered as they lie
// past it, not as they lie between the two crossings. A turn of k (1 / radius, positive to the left) moves the
// direction of the chord to distance r by k r / 2.
function pang(a, k, eps) { let x = a + k * 32 * eps; if (x > Math.PI) x -= 2 * Math.PI; else if (x <= -Math.PI) x += 2 * Math.PI; return x; }
// Half-edges, faces and their properties.
function topology(A) {
  const { pieces, vx, vy } = A, m = pieces.length, H = 2 * m, nv = vx.length;
  const org = new Int32Array(H), ang = new Float64Array(H), kap = new Float64Array(H);
  const plen = new Float64Array(m), parea = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const p = pieces[i];
    const U = [vx[p.va], vy[p.va]], W = [vx[p.vb], vy[p.vb]];
    org[2 * i] = p.va; org[2 * i + 1] = p.vb;
    if (p.k === 'L') {
      const d = [W[0] - U[0], W[1] - U[1]];
      ang[2 * i] = Math.atan2(d[1], d[0]); ang[2 * i + 1] = Math.atan2(-d[1], -d[0]);
      plen[i] = Math.hypot(d[0], d[1]);
      parea[i] = 0.5 * cr(U, W);
    } else {
      const s = p.t1 > p.t0 ? 1 : -1;
      const tan = (t) => { const d = derivAt(p, t); return [d[0] * s, d[1] * s]; };
      const kappa = (t) => { const d = tan(t), co = Math.cos(t), si = Math.sin(t), dd = [-(p.u[0] * co + p.v[0] * si), -(p.u[1] * co + p.v[1] * si)]; const L = Math.hypot(d[0], d[1]); return cr(d, dd) / (L * L * L); };
      const d0 = tan(p.t0), d1 = tan(p.t1);
      ang[2 * i] = Math.atan2(d0[1], d0[0]); kap[2 * i] = kappa(p.t0);
      ang[2 * i + 1] = Math.atan2(-d1[1], -d1[0]); kap[2 * i + 1] = -kappa(p.t1);
      plen[i] = curveLength({ k: 'A', c: [...p.c, 0], u: [...p.u, 0], v: [...p.v, 0], t0: p.t0, t1: p.t1 }).value;
      // closed form: the arc, joined to the merged end points by (tiny) straight pieces
      const a = pointAt(p, p.t0), b = pointAt(p, p.t1);
      const av = areaVec({ k: 'A', c: [p.c[0], p.c[1], 0], u: [p.u[0], p.u[1], 0], v: [p.v[0], p.v[1], 0], t0: p.t0, t1: p.t1 });
      parea[i] = 0.5 * cr(U, a) + av[2] + 0.5 * cr(b, W);
    }
  }
  // outgoing half-edges of each vertex, anticlockwise (same direction: the one turning left comes after)
  const deg = new Int32Array(nv + 1);
  for (let h = 0; h < H; h++) deg[org[h] + 1]++;
  for (let i = 0; i < nv; i++) deg[i + 1] += deg[i];
  const out = new Int32Array(H), fill = deg.slice(0, nv);
  for (let h = 0; h < H; h++) out[fill[org[h]]++] = h;
  const posIn = new Int32Array(H);
  for (let v = 0; v < nv; v++) {
    const a = deg[v], b = deg[v + 1];
    if (b - a > 1) {
      const L = Array.from(out.subarray(a, b));
      L.sort((x, y) => (pang(ang[x], kap[x], A.eps) - pang(ang[y], kap[y], A.eps)) || (kap[x] - kap[y]));
      for (let k = 0; k < L.length; k++) out[a + k] = L[k];
    }
    for (let k = a; k < b; k++) posIn[out[k]] = k;
  }
  // next half-edge around the face on the left: at the end vertex, the outgoing edge just clockwise of the way back
  const next = new Int32Array(H);
  for (let h = 0; h < H; h++) {
    const t = h ^ 1, v = org[t], a = deg[v], b = deg[v + 1];
    let k = posIn[t] - 1; if (k < a) k = b - 1;
    next[h] = out[k];
  }
  // cycles
  const cyc = new Int32Array(H).fill(-1), cycles = [];
  for (let h = 0; h < H; h++) {
    if (cyc[h] >= 0) continue;
    const id = cycles.length, list = [];
    let cur = h, guard = 0;
    do { cyc[cur] = id; list.push(cur); cur = next[cur]; } while (cur !== h && ++guard <= H);
    let area = 0;
    for (const e of list) area += (e & 1 ? -1 : 1) * parea[e >> 1];
    cycles.push({ id, list, area });
  }
  // connected groups of pieces
  const vp = new Int32Array(nv); for (let i = 0; i < nv; i++) vp[i] = i;
  const vf = (x) => { while (vp[x] !== x) { vp[x] = vp[vp[x]]; x = vp[x]; } return x; };
  for (const p of pieces) { const a = vf(p.va), b = vf(p.vb); if (a !== b) vp[b] = a; }
  for (const c of cycles) {
    c.comp = vf(org[c.list[0]]);
    let per = 0, b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const e of c.list) {
      const i = e >> 1;
      if (cyc[e ^ 1] !== c.id) per += plen[i];
      const p = pieces[i];
      const bx = p.k === 'L' ? [Math.min(p.a[0], p.b[0]), Math.min(p.a[1], p.b[1]), Math.max(p.a[0], p.b[0]), Math.max(p.a[1], p.b[1])] : arcBox(p);
      b[0] = Math.min(b[0], bx[0], vx[p.va], vx[p.vb]); b[1] = Math.min(b[1], bx[1], vy[p.va], vy[p.vb]); b[2] = Math.max(b[2], bx[2], vx[p.va], vx[p.vb]); b[3] = Math.max(b[3], bx[3], vy[p.va], vy[p.vb]);
    }
    c.perimeter = per; c.box = b;
  }
  return { ...A, H, org, next, cyc, cycles, plen, parea };
}
// polygon of a cycle (arcs sampled finely), for point in face tests and drawing
function polyOf(T, c, tol, skipDouble) {
  if (!skipDouble && c.poly) return c.poly;
  const { pieces, vx, vy, cyc } = T;
  const runs = []; let cur = [];
  for (const e of c.list) {
    const i = e >> 1, p = pieces[i], back = e & 1;
    if (skipDouble && cyc[e ^ 1] === c.id) { if (cur.length) { runs.push(cur); cur = []; } continue; }
    const s = back ? p.vb : p.va, t = back ? p.va : p.vb;
    if (!cur.length) cur.push([vx[s], vy[s]]);
    if (p.k === 'A') {
      const R = Math.max(Math.hypot(p.u[0], p.u[1]), Math.hypot(p.v[0], p.v[1]));
      const sweep = Math.abs(p.t1 - p.t0);
      const nseg = Math.max(2, Math.min(4096, Math.ceil(sweep * Math.sqrt(R / (8 * tol)))));
      for (let k = 1; k < nseg; k++) { const f = back ? 1 - k / nseg : k / nseg; const q = pointAt(p, p.t0 + (p.t1 - p.t0) * f); cur.push([q[0], q[1]]); }
    }
    cur.push([vx[t], vy[t]]);
  }
  if (cur.length) runs.push(cur);
  if (skipDouble) return runs;
  c.poly = runs[0] || [];
  return c.poly;
}
const boxHas = (b, x, y) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];

// ---------- the boundary walk ----------
// Finds which lines matter without building the arrangement of everything around: a ray from the point to the
// nearest line, then the boundary of the point's face is walked (at every meeting point the sharpest turn to the left,
// so the face stays on the left), looking only at lines near the walk (a lazy grid of cells). An anticlockwise walk is
// the face's outline; a clockwise one is an island (the ray goes on past it). The face is then computed exactly by
// the arrangement of the lines of its outline and those inside it.
const RAY = 0.3517; // ray direction (radians): an odd angle, so it practically never runs along a line or through a corner
class Walk {
  constructor(ix, vi, q, eps, opts, info) {
    const v = ix.views[vi];
    this.ix = ix; this.vi = vi; this.v = v; this.q = q; this.eps = eps; this.info = info;
    this.tol = SPLINE_TOL_MM / v.s;
    // cells of 2 mm on the sheet, at most 200 mm in the drawing (the Model sheet shows a whole plan at a small scale)
    this.cs = Math.min((opts.cellMM || 2) / v.s, opts.cellMax || Infinity);
    this.cells = new Map(); this.objs = new Map(); this.edges = [];
    this.mark = new Int32Array(1024); this.st = 0;
    this.steps = 0;
    this.capT = opts.capT || null;
    this.gt = opts.gt || 0; // gap tolerance (bridges at dead ends)
    this.raw = new Map(); this.bfrom = new Map();
    // the search's deadline, and where two lines meet (worked out once per pair: on curves it takes a solver)
    this.deadline = opts.deadline || Infinity; this.xmemo = new Map(); this.tc = 0;
  }
  objEdges(id) {
    let L = this.objs.get(id);
    if (L) return L;
    const out = [];
    edgesOfObject(this.ix, id, this.q, this.tol, this.info, null, out);
    L = [];
    for (const e of out) {
      e.idx = this.edges.length; this.edges.push(e); L.push(e.idx);
      const ts = e.k === 'L' ? 0 : e.t0, te = e.k === 'L' ? 1 : e.t1;
      e.ts = ts; e.te = te;
      e.len = e.k === 'L' ? Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]) : Math.max(Math.hypot(e.u[0], e.u[1]), Math.hypot(e.v[0], e.v[1])) * Math.abs(te - ts);
      e.pa = e.k === 'L' ? e.a : pointAt(e, ts); e.pb = e.k === 'L' ? e.b : pointAt(e, te);
    }
    if (this.mark.length < this.edges.length) { const m = new Int32Array(this.edges.length * 2); m.set(this.mark); this.mark = m; }
    this.objs.set(id, L);
    return L;
  }
  // the lines of cell (i, j) and the bridges reaching into it (from dead ends in it or its 8 neighbours)
  cell(i, j) {
    const key = (i + 524288) * 1048576 + (j + 524288);
    let C = this.cells.get(key);
    if (C) return C;
    C = this.rawCell(i, j);
    if (this.gt > this.eps) {
      C = C.slice();
      const cs = this.cs, e = this.eps, x0 = i * cs - e, y0 = j * cs - e, x1 = (i + 1) * cs + e, y1 = (j + 1) * cs + e;
      const nb = Math.ceil((this.gt + e) / cs);
      for (let a = i - nb; a <= i + nb; a++) for (let b = j - nb; b <= j + nb; b++) for (const k of this.bridgesFrom(a, b)) { const bb = this.edges[k].box; if (bb[2] >= x0 && bb[0] <= x1 && bb[3] >= y0 && bb[1] <= y1) C.push(k); }
    }
    this.cells.set(key, C);
    return C;
  }
  // bridges from the dead ends lying in cell (a, b) (each end belongs to the one cell it lies in), made once
  bridgesFrom(a, b) {
    const key = (a + 524288) * 1048576 + (b + 524288);
    let L = this.bfrom.get(key);
    if (L) return L;
    L = [];
    this.bfrom.set(key, L);
    const cs = this.cs, eps = this.eps, r = this.gt + eps;
    for (const k of this.rawCell(a, b)) {
      const e = this.edges[k];
      if (e.bridge || fullCircle(e)) continue;
      for (const X of [e.pa, e.pb]) {
        if (Math.floor(X[0] / cs) !== a || Math.floor(X[1] / cs) !== b) continue;
        const st = ++this.st, cands = [];
        for (let jj = Math.floor((X[1] - r) / cs); jj <= Math.floor((X[1] + r) / cs); jj++) for (let ii = Math.floor((X[0] - r) / cs); ii <= Math.floor((X[0] + r) / cs); ii++) {
          for (const k2 of this.rawCell(ii, jj)) { if (this.mark[k2] === st) continue; this.mark[k2] = st; const f = this.edges[k2]; if (nearBox(f.box, X, r)) cands.push(f); }
        }
        const br = bridgeAt(X, e, cands, eps, this.gt);
        if (br) {
          br.idx = this.edges.length; br.bid = br.idx; this.edges.push(br); L.push(br.idx);
          if (this.mark.length < this.edges.length) { const m = new Int32Array(this.edges.length * 2); m.set(this.mark); this.mark = m; }
        }
      }
    }
    return L;
  }
  rawCell(i, j) {
    const key = (i + 524288) * 1048576 + (j + 524288);
    let C = this.raw.get(key);
    if (C) return C;
    // a search reaching across a huge number of cells (a construction line kilometres long, a drawing far from its
    // origin) is given up: never a hang and never memory running out
    if (this.raw.size > 400000 || ((this.raw.size & 1023) === 1023 && now() > this.deadline)) throw TOO_SLOW;
    C = [];
    const cs = this.cs, e = this.eps, v = this.v, q = this.q, ix = this.ix;
    const x0 = i * cs - e, y0 = j * cs - e, x1 = (i + 1) * cs + e, y1 = (j + 1) * cs + e;
    const ids = ix.candidates((x0 + q[0]) * v.s + v.t[0], (y0 + q[1]) * v.s + v.t[1], (x1 + q[0]) * v.s + v.t[0], (y1 + q[1]) * v.s + v.t[1]);
    for (const id of ids) {
      if (ix.oView[id] !== this.vi) continue;
      for (const k of this.objEdges(id)) { const b = this.edges[k].box; if (b[2] >= x0 && b[0] <= x1 && b[3] >= y0 && b[1] <= y1) C.push(k); }
    }
    this.raw.set(key, C);
    return C;
  }
  // cells crossed by the segment a -> b in order, with the segment parameter where each is left: f(i, j, tExit) -> true to stop
  dda(a, b, f) {
    const cs = this.cs;
    let i = Math.floor(a[0] / cs), j = Math.floor(a[1] / cs);
    const ib = Math.floor(b[0] / cs), jb = Math.floor(b[1] / cs);
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const si = dx > 0 ? 1 : -1, sj = dy > 0 ? 1 : -1;
    const tdx = dx !== 0 ? Math.abs(cs / dx) : Infinity, tdy = dy !== 0 ? Math.abs(cs / dy) : Infinity;
    let tx = dx !== 0 ? ((dx > 0 ? (i + 1) * cs : i * cs) - a[0]) / dx : Infinity;
    let ty = dy !== 0 ? ((dy > 0 ? (j + 1) * cs : j * cs) - a[1]) / dy : Infinity;
    for (let n = 0; n < 1e6; n++) {
      const tExit = Math.min(tx, ty, 1);
      if (f(i, j, tExit)) return;
      if (i === ib && j === jb) return;
      if (tx < ty) { i += si; tx += tdx; } else { j += sj; ty += tdy; }
      if (Math.min(tx, ty) - Math.max(tdx, tdy) > 1 + 1e-12 && tExit >= 1) return;
    }
  }
  each(cellList, fn) {
    const st = ++this.st;
    for (const C of cellList) for (const k of C) { if (this.mark[k] === st) continue; this.mark[k] = st; fn(k); }
  }
  ua(e, t) { return (t - e.ts) / (e.te - e.ts); }
  pt(e, u) { return e.k === 'L' ? [e.a[0] + (e.b[0] - e.a[0]) * u, e.a[1] + (e.b[1] - e.a[1]) * u] : pointAt(e, e.ts + (e.te - e.ts) * u); }
  // The next point along edge ei from u0 in direction d where another line crosses or touches it, or its end.
  next(ei, u0, d) {
    const e = this.edges[ei], eps = this.eps;
    const duMin = 2 * eps / Math.max(e.len, 1e-300);
    let bestDu = d > 0 ? 1 - u0 : u0;
    const consider = (t) => { const du = (this.ua(e, t) - u0) * d; if (du > duMin && du < bestDu) bestDu = du; };
    const test = (k) => {
      if (k === ei) return;
      const f = this.edges[k];
      const fb = f.box, eb = e.box;
      if (fb[0] > eb[2] + eps || fb[2] < eb[0] - eps || fb[1] > eb[3] + eps || fb[3] < eb[1] - eps) return;
      if (e.k === 'L' && f.k === 'L') {
        const ax = e.a[0], ay = e.a[1], rx = e.b[0] - ax, ry = e.b[1] - ay, bx = f.a[0], by = f.a[1], sx = f.b[0] - bx, sy = f.b[1] - by;
        const L1 = rx * rx + ry * ry;
        const Xc = llCross(ax, ay, rx, ry, bx, by, sx, sy, eps);
        if (Xc) consider(Xc[0]);
        for (const p of [f.a, f.b]) { const t = ((p[0] - ax) * rx + (p[1] - ay) * ry) / L1; if (t < 0 || t > 1) continue; const dx = ax + rx * t - p[0], dy = ay + ry * t - p[1]; if (dx * dx + dy * dy <= eps * eps) consider(t); }
        return;
      }
      const mk = ei + ':' + k;
      let xs = this.xmemo.get(mk);
      if (!xs) {
        if ((++this.tc & 15) === 0 && now() > this.deadline) throw TOO_SLOW;
        xs = xsect(e, f, eps); this.xmemo.set(mk, xs);
      }
      for (const r of xs) { const t = e.k === 'A' ? normT(e, r.t1) : r.t1; if (t != null) consider(t); }
      for (const p of [f.pa, f.pb]) if (p[0] >= eb[0] - eps && p[0] <= eb[2] + eps && p[1] >= eb[1] - eps && p[1] <= eb[3] + eps) { const r = nearest(e, p); if (r && r.d <= eps) consider(e.k === 'A' ? normT(e, r.t) : r.t); }
    };
    const st = ++this.st;
    const visit = (i, j) => { for (const k of this.cell(i, j)) { if (this.mark[k] === st) continue; this.mark[k] = st; test(k); } };
    if (e.k === 'L') {
      const a = this.pt(e, u0), b = this.pt(e, d > 0 ? 1 : 0);
      const span = d > 0 ? 1 - u0 : u0;
      this.dda(a, b, (i, j, tExit) => { visit(i, j); return bestDu <= tExit * span; });
    } else {
      const lo = Math.min(u0, d > 0 ? 1 : 0), hi = Math.max(u0, d > 0 ? 1 : 0);
      const sub = { ...e, t0: e.ts + (e.te - e.ts) * lo, t1: e.ts + (e.te - e.ts) * hi };
      const b = arcBox(sub), cs = this.cs;
      for (let j = Math.floor((b[1] - eps) / cs); j <= Math.floor((b[3] + eps) / cs); j++) for (let i = Math.floor((b[0] - eps) / cs); i <= Math.floor((b[2] + eps) / cs); i++) visit(i, j);
    }
    return u0 + d * bestDu;
  }
  // direction (angle, signed curvature) of edge k leaving parameter u in direction d
  branch(k, u, d) {
    const f = this.edges[k];
    const rem = f.len * (d > 0 ? 1 - u : u);
    if (f.k === 'L') { const dx = (f.b[0] - f.a[0]) * d, dy = (f.b[1] - f.a[1]) * d; return { k, u, d, ang: Math.atan2(dy, dx), kap: 0, rem }; }
    const t = f.ts + (f.te - f.ts) * u, s = (f.te > f.ts ? 1 : -1) * d;
    const D = derivAt(f, t), T = [D[0] * s, D[1] * s], co = Math.cos(t), si = Math.sin(t);
    const dd = [-(f.u[0] * co + f.v[0] * si), -(f.u[1] * co + f.v[1] * si)], L = Math.hypot(T[0], T[1]);
    return { k, u, d, ang: Math.atan2(T[1], T[0]), kap: cr(T, dd) / (L * L * L), rem };
  }
  // Leaving point X after arriving along edge ei (at u, direction d): the branch just clockwise of the way back.
  turn(X, ei, u, d) {
    const eps = this.eps, cs = this.cs, list = [];
    const cells = [];
    for (let j = Math.floor((X[1] - eps) / cs); j <= Math.floor((X[1] + eps) / cs); j++) for (let i = Math.floor((X[0] - eps) / cs); i <= Math.floor((X[0] + eps) / cs); i++) cells.push(this.cell(i, j));
    let back = null;
    const far = [];
    const add = (k, uu) => {
      const f = this.edges[k];
      if (f.len <= 4 * eps) return; // shorter than the tolerance
      const atS = uu * f.len <= 2 * eps || Math.hypot(f.pa[0] - X[0], f.pa[1] - X[1]) <= 2 * eps;
      const atE = (1 - uu) * f.len <= 2 * eps || Math.hypot(f.pb[0] - X[0], f.pb[1] - X[1]) <= 2 * eps;
      let fw = null, bw = null;
      if (f.k === 'A' && Math.abs(f.te - f.ts) >= TAU - 1e-9 && (atS || atE)) { fw = this.branch(k, 0, 1); bw = this.branch(k, 1, -1); } // a whole circle at its seam
      else { if (!atE) fw = this.branch(k, atS ? 0 : uu, 1); if (!atS) bw = this.branch(k, atE ? 1 : uu, -1); }
      if (k === ei) back = d > 0 ? bw : fw;
      // what is left of a line beyond this point is as short as the tolerance: its end is this point too (as in the
      // arrangement, where such a piece shrinks to a point)
      if (fw && fw.rem <= 4 * eps && k !== ei) { if (far.length < 8) far.push(f.pb); fw = null; }
      if (bw && bw.rem <= 4 * eps && k !== ei) { if (far.length < 8) far.push(f.pa); bw = null; }
      if (fw) list.push(fw);
      if (bw) list.push(bw);
    };
    add(ei, u);
    // A line as short as the tolerance (a bridge over a gap of a few tolerances) is a point, as in the arrangement:
    // what meets at its far end meets here too.
    const done = new Set([ei]);
    const collect = (P, cl) => this.each(cl, (k) => {
      if (done.has(k)) return;
      const f = this.edges[k], b = f.box;
      if (P[0] < b[0] - eps || P[0] > b[2] + eps || P[1] < b[1] - eps || P[1] > b[3] + eps) return;
      let t, dd;
      if (f.k === 'L') { const rx = f.b[0] - f.a[0], ry = f.b[1] - f.a[1]; t = Math.max(0, Math.min(1, ((P[0] - f.a[0]) * rx + (P[1] - f.a[1]) * ry) / (rx * rx + ry * ry))); dd = Math.hypot(f.a[0] + rx * t - P[0], f.a[1] + ry * t - P[1]); }
      else { const r = nearest(f, P); if (!r) return; t = normT(f, r.t); if (t == null) return; dd = r.d; t = this.ua(f, t); }
      if (dd > eps) return;
      done.add(k);
      if (f.len <= 4 * eps) { if (far.length < 8) far.push(Math.hypot(f.pa[0] - P[0], f.pa[1] - P[1]) > Math.hypot(f.pb[0] - P[0], f.pb[1] - P[1]) ? f.pa : f.pb); return; }
      add(k, t);
    });
    collect(X, cells);
    for (let i = 0; i < far.length; i++) {
      const Y = far[i], cl = [];
      for (let j = Math.floor((Y[1] - eps) / cs); j <= Math.floor((Y[1] + eps) / cs); j++) for (let ii = Math.floor((Y[0] - eps) / cs); ii <= Math.floor((Y[0] + eps) / cs); ii++) cl.push(this.cell(ii, j));
      collect(Y, cl);
    }
    if (!back) back = this.branch(ei, u, -d);
    // anticlockwise order; the same direction: the one turning left comes after
    const cmp = (a, b) => (pang(a.ang, a.kap, eps) - pang(b.ang, b.kap, eps)) || (a.kap - b.kap);
    // two branches that stay within the tolerance of each other (the same line drawn twice, a hair apart) are one
    const same = (a, b) => { const r = Math.max(Math.min(a.rem, b.rem), eps); let da = Math.abs(a.ang - b.ang); if (da > Math.PI) da = 2 * Math.PI - da; return da * r <= 2 * eps && Math.abs(a.kap - b.kap) * r * r <= 4 * eps; };
    if (!list.includes(back)) list.push(back);
    list.sort(cmp);
    // Branches that stay within the tolerance of each other (the same line drawn twice, a hair apart) are one way out.
    // Groups of them are made from the order alone (never from the way the walk came in), and each group leaves by its
    // longest member, so every visit of a point turns the same way (the walk is then sure to come back to its start).
    const n = list.length;
    let s0 = -1;
    for (let i = 0; i < n; i++) if (!same(list[(i - 1 + n) % n], list[i])) { s0 = i; break; }
    if (s0 < 0 || n === 1) return { b: back, dead: true };
    const groups = [];
    for (let k = 0; k < n; k++) { const i = (s0 + k) % n; if (k === 0 || !same(list[(i - 1 + n) % n], list[i])) groups.push([]); groups[groups.length - 1].push(list[i]); }
    if (groups.length === 1) return { b: back, dead: true };
    const rep = (g) => g.reduce((a, b) => (b.rem > a.rem || (b.rem === a.rem && (b.k < a.k || (b.k === a.k && b.d < a.d))) ? b : a));
    const ib = groups.findIndex(g => g.includes(back));
    return { b: rep(groups[(ib - 1 + groups.length) % groups.length]), dead: false };
  }
  // Walk the face on the left of edge ei leaving u in direction d. Returns { pieces, closed, area, edges, dead, box }.
  walk(ei, u, d, maxSteps) {
    const eps = this.eps;
    let un = this.next(ei, u, d);
    let X = this.pt(this.edges[ei], un);
    let t = this.turn(X, ei, un, d);
    const start = { X, b: t.b };
    const dead = t.dead ? [X] : [];
    let cur = t.b, Xp = X;
    const pieces = [], used = new Set(), seen = new Set();
    let area = 0;
    for (let n = 0; n < maxSteps; n++) {
      this.steps++;
      // the same edge left the same way twice without closing: the turns were not consistent (rounding); give up
      const key = cur.k * 4 + (cur.d > 0 ? 1 : 0) + ':' + Math.round(cur.u * 1e9);
      if (seen.has(key)) return { pieces, closed: false, area, used, dead, broken: true, at: n };
      seen.add(key);
      const e = this.edges[cur.k];
      un = this.next(cur.k, cur.u, cur.d);
      X = this.pt(e, un);
      pieces.push({ k: cur.k, u0: cur.u, u1: un, A: Xp, B: X });
      used.add(cur.k);
      if (e.k === 'L') area += 0.5 * cr(Xp, X);
      else {
        const t0 = e.ts + (e.te - e.ts) * cur.u, t1 = e.ts + (e.te - e.ts) * un;
        const av = areaVec({ k: 'A', c: [e.c[0], e.c[1], 0], u: [e.u[0], e.u[1], 0], v: [e.v[0], e.v[1], 0], t0, t1 });
        area += 0.5 * cr(Xp, pointAt(e, t0)) + av[2] + 0.5 * cr(pointAt(e, t1), X);
      }
      if (this.capT && (X[0] < this.capT[0] || X[1] < this.capT[1] || X[0] > this.capT[2] || X[1] > this.capT[3])) return { pieces, closed: false, area, used, dead, outside: true };
      t = this.turn(X, cur.k, un, cur.d);
      if (t.dead) dead.push(X);
      if (Math.hypot(X[0] - start.X[0], X[1] - start.X[1]) <= 2 * eps && ((t.b.k === start.b.k && t.b.d === start.b.d) || (Math.abs(t.b.ang - start.b.ang) * Math.max(Math.min(t.b.rem, start.b.rem), eps) <= 2 * eps && Math.abs(t.b.kap - start.b.kap) <= 1e-9 * Math.max(Math.abs(t.b.kap), 1e-300)))) {
        area += 0.5 * cr(X, start.X);
        return { pieces, closed: true, area, used, dead };
      }
      cur = t.b; Xp = X;
    }
    return { pieces, closed: false, area, used, dead };
  }
  // the first line the ray from the origin meets after distance s0: { k, u, d (the point on the left), s } or null
  ray(s0, smax) {
    const dir = [Math.cos(RAY), Math.sin(RAY)], eps = this.eps;
    const a = [dir[0] * s0, dir[1] * s0], b = [dir[0] * smax, dir[1] * smax];
    const R = { k: 'L', a, b };
    const len = smax - s0;
    let best = null;
    const st = ++this.st;
    this.dda(a, b, (i, j, tExit) => {
      for (const k of this.cell(i, j)) {
        if (this.mark[k] === st) continue; this.mark[k] = st;
        const f = this.edges[k];
        let xs = []; try { xs = intersect(R, f); } catch (er) { xs = []; }
        for (const r of xs) {
          const s = s0 + r.t1 * len;
          if (s <= s0 + 2 * eps || (best && s >= best.s)) continue;
          const t = f.k === 'A' ? normT(f, r.t2) : r.t2;
          if (t == null) continue;
          best = { k, t, s };
        }
      }
      return best && best.s <= s0 + tExit * len;
    });
    if (!best) return null;
    const f = this.edges[best.k], u = f.k === 'L' ? best.t : this.ua(f, best.t);
    const T = this.branch(best.k, u, 1);
    // the point is on the left of the walk direction: cross(direction, -ray) > 0
    const left = Math.cos(T.ang) * -dir[1] - Math.sin(T.ang) * -dir[0] > 0;
    return { k: best.k, u, d: left ? 1 : -1, s: best.s };
  }
  // farthest point where the ray crosses the pieces of a walk
  rayExit(pieces) {
    const dir = [Math.cos(RAY), Math.sin(RAY)], far = 1e300;
    let sMax = 0;
    let ext = 0; for (const p of pieces) ext = Math.max(ext, Math.abs(p.A[0]), Math.abs(p.A[1]));
    const R = { k: 'L', a: [0, 0], b: [dir[0] * ext * 4, dir[1] * ext * 4] };
    void far;
    for (const p of pieces) {
      const e = this.edges[p.k];
      const lo = Math.min(p.u0, p.u1), hi = Math.max(p.u0, p.u1);
      const sub = e.k === 'L' ? { k: 'L', a: this.pt(e, lo), b: this.pt(e, hi) } : { ...e, t0: e.ts + (e.te - e.ts) * lo, t1: e.ts + (e.te - e.ts) * hi };
      let xs = []; try { xs = intersect(R, sub); } catch (er) { xs = []; }
      for (const r of xs) sMax = Math.max(sMax, r.t1 * ext * 4);
    }
    return sMax;
  }
  polygon(pieces, ptol) {
    const out = [];
    for (const p of pieces) {
      const e = this.edges[p.k];
      if (!out.length) out.push(p.A);
      if (e.k === 'A') {
        const R = Math.max(Math.hypot(e.u[0], e.u[1]), Math.hypot(e.v[0], e.v[1])), sweep = Math.abs(e.te - e.ts) * Math.abs(p.u1 - p.u0);
        const n = Math.max(2, Math.min(4096, Math.ceil(sweep * Math.sqrt(R / (8 * ptol)))));
        for (let k = 1; k < n; k++) out.push(this.pt(e, p.u0 + (p.u1 - p.u0) * k / n));
      }
      out.push(p.B);
    }
    return out;
  }
}

function* walkView(ix, vi, q, fb, eps, opts, info) {
  const W = new Walk(ix, vi, q, eps, { ...opts, deadline: now() + (opts.budgetMs || 4000) }, info);
  const ptol = SPLINE_TOL_MM / W.v.s;
  // the ray goes no further than the view
  const dir = [Math.cos(RAY), Math.sin(RAY)];
  const tb = [fb[0] - q[0], fb[1] - q[1], fb[2] - q[0], fb[3] - q[1]];
  let smax = Infinity;
  for (const [k, lim] of [[0, tb[0]], [0, tb[2]], [1, tb[1]], [1, tb[3]]]) { const s = dir[k] !== 0 ? lim / dir[k] : Infinity; if (s > 0 && s < smax) smax = s; }
  if (!(smax > 0 && isFinite(smax))) return { none: true };
  const maxSteps = opts.maxSteps || 20000;
  const t0 = now(), budget = opts.budgetMs || 4000;
  let s0 = 0, hit, deadAll = [], walks = 0;
  try {
  while ((hit = W.ray(s0, smax))) {
    const w = W.walk(hit.k, hit.u, hit.d, maxSteps);
    walks++;
    yield;
    deadAll = deadAll.concat(w.dead);
    if (w.broken) return { W, broken: true };
    if (!w.closed) return { W, open: true, tooBig: true, dead: deadAll };
    if (w.area > eps * 1e-3) return { W, w, ptol, walks };
    s0 = W.rayExit(w.pieces) + 2 * eps; // an island: the face's outline is further along the ray
    if (now() - t0 > budget) return { W, open: true, tooBig: true, dead: deadAll };
  }
  } catch (e) {
    // too many curves to meet within the time allowed: say the area is too big to trace, never hang
    if (e === TOO_SLOW) return { W, open: true, tooBig: true, dead: deadAll };
    throw e;
  }
  return walks ? { W, open: true, dead: deadAll } : { none: true };
}

// Points closer than this are one point (rounding of the coordinates): 1e-9 of the distance of the point from the
// drawing's origin, the same on the Model sheet and through any view of a layout (they are only turned and moved).
const jointTol = (q) => Math.max(Math.hypot(q[0], q[1]), 1) * 1e-9;

// ---------- one view ----------
function* traceViewBox(ix, vi, xmm, ymm, opts) {
  const v = ix.views[vi], S = ix.S;
  const q = sheetToView(v, xmm, ymm);
  // the view's area (view coordinates): everything the search can ever reach
  const R = v.rect;
  const full = [sheetToView(v, R[0], R[1]), sheetToView(v, R[2], R[3])];
  const fb = [Math.min(full[0][0], full[1][0]), Math.min(full[0][1], full[1][1]), Math.max(full[0][0], full[1][0]), Math.max(full[0][1], full[1][1])];
  // a closed object around the point (opts.capSheet, sheet mm): search inside it only (its sides are soft limits:
  // a face must stay clear of them, there may be lines beyond)
  let cap = fb;
  if (opts.capSheet) {
    const c = opts.capSheet, a = sheetToView(v, c[0], c[1]), b = sheetToView(v, c[2], c[3]);
    cap = [Math.max(fb[0], Math.min(a[0], b[0])), Math.max(fb[1], Math.min(a[1], b[1])), Math.min(fb[2], Math.max(a[0], b[0])), Math.min(fb[3], Math.max(a[1], b[1]))];
    if (!(cap[2] > cap[0] && cap[3] > cap[1])) return { v, vi, q, none: true };
  }
  let h = (opts.startMM || Math.max(6, Math.min(S.W, S.H) / 40)) / v.s;
  const eps = jointTol(q), gt = gapTolOf(ix, v, q, opts);
  const t0 = now(), budget = opts.budgetMs || 4000;
  for (let round = 0; ; round++) {
    const box = [Math.max(cap[0], q[0] - h), Math.max(cap[1], q[1] - h), Math.min(cap[2], q[0] + h), Math.min(cap[3], q[1] + h)];
    const whole = box[0] <= cap[0] && box[1] <= cap[1] && box[2] >= cap[2] && box[3] >= cap[3];
    const info = { splines: 0, clipped: false, numeric: false };
    const prof = opts.profile, tp = prof ? now() : 0;
    const edges = yield* gather(ix, vi, box, q, info);
    if (prof) prof.push(['gather', now() - tp, edges.length]);
    const tb = [box[0] - q[0], box[1] - q[1], box[2] - q[0], box[3] - q[1]];
    if (edges.length > LIMIT_PIECES) return { v, vi, q, gap: true, tooBig: true };
    const ta = prof ? now() : 0;
    info.deadline = now() + 2 * budget;
    let A;
    try { A = yield* arrange(edges, eps, info, gt); } catch (e) { if (e === TOO_SLOW) return { v, vi, q, gap: true, tooBig: true, slow: true }; throw e; }
    if (prof) prof.push(['arrange', now() - ta, A.pieces.length, info.tests]);
    yield;
    const tt = prof ? now() : 0;
    const T = topology(A);
    if (prof) prof.push(['topology', now() - tt, T.cycles.length]);
    yield;
    const ptol = SPLINE_TOL_MM / v.s;
    // the smallest anticlockwise boundary around the point
    const cand = T.cycles.filter(c => c.area > eps * c.perimeter * 4 && boxHas(c.box, 0, 0)).sort((a, b) => a.area - b.area);
    let Fo = null;
    for (const c of cand) if (pointInPoly(polyOf(T, c, ptol), 0, 0)) { Fo = pruneLobes(T, c, ptol); break; }
    // inside the search box with room to spare: nothing outside it can change this face (the view's own edge is a
    // hard limit: nothing is seen beyond it)
    const m8 = eps * 8 + gt; // a gap bridged to a line outside the box could change the face
    const hardAt = [box[0] <= fb[0], box[1] <= fb[1], box[2] >= fb[2], box[3] >= fb[3]];
    const fits = (b) => (b[0] > tb[0] + m8 || hardAt[0]) && (b[1] > tb[1] + m8 || hardAt[1]) && (b[2] < tb[2] - m8 || hardAt[2]) && (b[3] < tb[3] - m8 || hardAt[3]);
    if (Fo && fits(Fo.box)) return { v, vi, q, T, Fo, info, eps, gt, ptol, rounds: round + 1, pieces: T.pieces.length };
    if (whole || now() - t0 > budget) {
      if (opts.capSheet) return { v, vi, q, none: true };
      if (Fo) return { v, vi, q, gap: true, tooBig: true };
      return { v, vi, q, T, Fo: null, info, eps, gt, ptol, gap: true, rounds: round + 1, outOfTime: !whole };
    }
    h = Fo ? Math.max(h * 2, 1.3 * Math.max(-Fo.box[0], -Fo.box[1], Fo.box[2], Fo.box[3])) : h * 2;
  }
}

// One view: the walk finds the outline and the lines inside it; the face is then computed exactly from those lines
// only. If the walk and the exact computation disagree (never seen), the search box method decides.
function* traceView(ix, vi, xmm, ymm, opts) {
  if (opts.method === 'box') return yield* traceViewBox(ix, vi, xmm, ymm, opts);
  const v = ix.views[vi];
  const q = sheetToView(v, xmm, ymm);
  const R0 = v.rect, c0 = sheetToView(v, R0[0], R0[1]), c1 = sheetToView(v, R0[2], R0[3]);
  let fb = [Math.min(c0[0], c1[0]), Math.min(c0[1], c1[1]), Math.max(c0[0], c1[0]), Math.max(c0[1], c1[1])];
  const eps = jointTol(q), gt = gapTolOf(ix, v, q, opts);
  let cap = null;
  if (opts.capSheet) {
    const c = opts.capSheet, a = sheetToView(v, c[0], c[1]), b = sheetToView(v, c[2], c[3]);
    cap = [Math.min(a[0], b[0]) - q[0], Math.min(a[1], b[1]) - q[1], Math.max(a[0], b[0]) - q[0], Math.max(a[1], b[1]) - q[1]];
    fb = [Math.max(fb[0], cap[0] + q[0]), Math.max(fb[1], cap[1] + q[1]), Math.min(fb[2], cap[2] + q[0]), Math.min(fb[3], cap[3] + q[1])];
  }
  const info = { splines: 0, clipped: false, numeric: false };
  const prof = opts.profile, tp = prof ? now() : 0;
  const u = ix.doc && ix.doc.units, cellMax = v.space === 'model' && u && u.toMeters ? 0.2 / u.toMeters : Infinity;
  const R = yield* walkView(ix, vi, q, fb, eps, { ...opts, capT: cap, gt, cellMax }, info);
  if (prof) prof.push(['walk', now() - tp, R.W ? R.W.steps : 0, R.W ? R.W.edges.length : 0]);
  if (R.broken) { if (prof) prof.push(['walk lost its way: search box used']); return yield* traceViewBox(ix, vi, xmm, ymm, opts); }
  if (R.none || (cap && R.open)) return { v, vi, q, none: true };
  if (R.open) return { v, vi, q, gap: true, tooBig: R.tooBig, dead: R.dead };
  const W = R.W, w = R.w, ptol = R.ptol;
  const poly = W.polygon(w.pieces, ptol);
  const bx = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of poly) { if (p[0] < bx[0]) bx[0] = p[0]; if (p[1] < bx[1]) bx[1] = p[1]; if (p[0] > bx[2]) bx[2] = p[0]; if (p[1] > bx[3]) bx[3] = p[1]; }
  if (cap && (bx[0] < cap[0] || bx[1] < cap[1] || bx[2] > cap[2] || bx[3] > cap[3])) return { v, vi, q, none: true };
  // Every line reaching into the outline's box (a little larger): the face is computed exactly from these, and kept
  // only if it lies clearly inside that box (then no line outside the box can change it), whatever the walk did.
  const m = Math.max(4 * W.cs, 0.02 * Math.max(bx[2] - bx[0], bx[3] - bx[1]));
  const gb = [bx[0] - m, bx[1] - m, bx[2] + m, bx[3] + m];
  const set = new Set(), cs = W.cs, ti = now();
  for (let j = Math.floor(gb[1] / cs); j <= Math.floor(gb[3] / cs); j++) {
    for (let i = Math.floor(gb[0] / cs); i <= Math.floor(gb[2] / cs); i++) for (const k of W.cell(i, j)) set.add(k);
    if ((j & 7) === 0) yield;
  }
  const edges = [...set].filter(k => !W.edges[k].bridge).map(k => ({ ...W.edges[k] }));
  if (prof) prof.push(['box of the outline', now() - ti, edges.length]);
  const ta = prof ? now() : 0;
  // the exact face may take at most twice the time allowed for the search; past that the area is not given
  info.deadline = now() + 2 * (opts.budgetMs || 4000);
  let A;
  try { A = yield* arrange(edges, eps, info, gt); } catch (e) { if (e === TOO_SLOW) return { v, vi, q, gap: true, tooBig: true, slow: true }; throw e; }
  const T = topology(A);
  if (prof) prof.push(['arrange', now() - ta, A.pieces.length, info.tests, info.bridges]);
  const cand = T.cycles.filter(c => c.area > eps * c.perimeter * 4 && boxHas(c.box, 0, 0)).sort((a, b) => a.area - b.area);
  let Fo = null;
  for (const c of cand) if (pointInPoly(polyOf(T, c, ptol), 0, 0)) { Fo = pruneLobes(T, c, ptol); break; }
  const m8 = eps * 8 + gt;
  // the cells cover gb completely, so lines outside them lie wholly outside gb (and a bridge to them could reach
  // no further than the gap tolerance into it)
  const inside = Fo && Fo.box[0] > gb[0] + m8 && Fo.box[1] > gb[1] + m8 && Fo.box[2] < gb[2] - m8 && Fo.box[3] < gb[3] - m8;
  // A face lying clearly inside the box of every line reaching into it is final: no line outside can split or change
  // it (the walk only told where to look; if it went round a larger region, the box was just larger).
  if (!inside) {
    if (prof) prof.push(['exact face not inside the box of the walk: search box used', Fo ? Fo.area : null, w.area]);
    return yield* traceViewBox(ix, vi, xmm, ymm, opts);
  }
  if (prof && Math.abs(Fo.area - w.area) > 1e-6 * Math.abs(w.area)) prof.push(['walk went round a different region', Fo.area, w.area]);
  return { v, vi, q, T, Fo, info, eps, gt, ptol, rounds: 1, pieces: T.pieces.length, steps: W.steps };
}

// Signed area and outline length of a cycle with spline sides taken along the spline itself (between the points where
// its straight stand-ins were cut), not along the stand-ins. Runs of stand-ins of one spline are integrated at once.
function splineFix(T, c) {
  let area = c.area, per = c.perimeter;
  const L = c.list, n = L.length;
  // a run must not start in the middle of one: start after a piece that is not the same spline
  let s0 = 0;
  const at = (k) => { const e = L[(k + n) % n], p = T.pieces[e >> 1], back = e & 1; return { e, p, a: back ? p.s1 : p.s0, b: back ? p.s0 : p.s1 }; };
  if (L.some(e => T.pieces[e >> 1].src)) {
    for (let k = 0; k < n; k++) { const x = at(k), y = at(k - 1); if (!x.p.src || !y.p.src || y.p.src !== x.p.src || y.b !== x.a) { s0 = k; break; } }
  } else return { area, perimeter: per };
  for (let k = 0; k < n;) {
    const x = at(s0 + k);
    if (!x.p.src) { k++; continue; }
    let j = k + 1, chord = 0, chordLen = 0, onEdge = T.cyc[x.e ^ 1] !== c.id;
    const first = x; let last = x;
    chord += (x.e & 1 ? -1 : 1) * T.parea[x.e >> 1]; chordLen += onEdge ? T.plen[x.e >> 1] : 0;
    while (j < n) {
      const y = at(s0 + j);
      if (y.p.src !== x.p.src || y.a !== last.b || (T.cyc[y.e ^ 1] !== c.id) !== onEdge) break;
      chord += (y.e & 1 ? -1 : 1) * T.parea[y.e >> 1]; chordLen += onEdge ? T.plen[y.e >> 1] : 0;
      last = y; j++;
    }
    const C = x.p.src, a = first.a, b = last.b;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    if (hi > lo) {
      // integrated span by span (between the spline's knots), so the adaptive rule never misses a turn of the curve
      const br = [lo];
      if (C.k === 'N') { for (const u of C.U) if (u > br[br.length - 1] && u < hi) br.push(u); }
      else for (let k = 1; k < 16; k++) br.push(lo + (hi - lo) * k / 16);
      br.push(hi);
      const I = integrate((t) => { const p = pointAt(C, t), d = derivAt(C, t); return 0.5 * (p[0] * d[1] - p[1] * d[0]); }, br, 1e-13).value * (b >= a ? 1 : -1);
      const ue = first.e & 1 ? first.p.vb : first.p.va, we = last.e & 1 ? last.p.va : last.p.vb;
      const U = [T.vx[ue], T.vy[ue]], W = [T.vx[we], T.vy[we]];
      area += 0.5 * cr(U, pointAt(C, a)) + I + 0.5 * cr(pointAt(C, b), W) - chord;
      if (onEdge) per += curveLength({ ...C, a: lo, b: hi }).value - chordLen;
    }
    k = j;
  }
  return { area, perimeter: per };
}

// The face around the point, without parts that touch it at a single point only. Lines drawn twice a hair apart can
// leave such a part joined to the face's outline at one point (a wall cavity hanging on a corner); a region that
// touches the face only at a point is not part of it (AutoCAD's boundary does not take it either). The outline is
// cut into simple loops where it comes back to a point it passed: of the loops that enclose area, only the one around
// the point is kept, with the holes and lines hanging inside it.
function pruneLobes(T, c, ptol) {
  const L = c.list;
  if (L.length < 4) return c;
  const pos = new Map(), st = [], loops = [];
  for (const e of L) {
    const v = T.org[e];
    if (pos.has(v)) { const lp = st.splice(pos.get(v)); for (const h of lp) pos.delete(T.org[h]); loops.push(lp); }
    pos.set(v, st.length); st.push(e);
  }
  if (!loops.length) return c;
  loops.push(st);
  const areaOf = (lp) => { let a = 0; for (const e of lp) a += (e & 1 ? -1 : 1) * T.parea[e >> 1]; return a; };
  const As = loops.map(areaOf), tol = T.eps * 4;
  const pos2 = loops.map((lp, i) => As[i] > tol * 1e3 ? i : -1).filter(i => i >= 0);
  if (pos2.length < 2) return c;
  const keep = pos2.find(i => pointInPoly(polyOf(T, { list: loops[i] }, ptol), 0, 0));
  if (keep == null) return c;
  const KP = polyOf(T, { list: loops[keep] }, ptol);
  const mid = (e) => { const p = T.pieces[e >> 1]; return p.k === 'L' ? [(T.vx[p.va] + T.vx[p.vb]) / 2, (T.vy[p.va] + T.vy[p.vb]) / 2] : pointAt(p, (p.t0 + p.t1) / 2); };
  const kept = new Set(loops[keep]);
  loops.forEach((lp, i) => {
    if (i === keep || pos2.includes(i)) return;
    let best = lp[0], bl = -1;
    for (const e of lp) if (T.plen[e >> 1] > bl) { bl = T.plen[e >> 1]; best = e; }
    const m = mid(best);
    if (pointInPoly(KP, m[0], m[1])) for (const e of lp) kept.add(e);
  });
  const list = L.filter(e => kept.has(e));
  let area = 0, per = 0;
  for (const e of list) { area += (e & 1 ? -1 : 1) * T.parea[e >> 1]; if (T.cyc[e ^ 1] !== c.id) per += T.plen[e >> 1]; }
  return { ...c, list, area, perimeter: per, poly: undefined, lobes: pos2.length - 1 };
}

// Islands of the face (style 'outer': closed groups directly inside it; 'normal': nested ones alternate; 'ignore').
function islandsOf(T, Fo, ptol, style, eps) {
  if (style === 'ignore') return [];
  const fb = Fo.box, FP = polyOf(T, Fo, ptol);
  const inF = (c) => c.box[0] >= fb[0] && c.box[2] <= fb[2] && c.box[1] >= fb[1] && c.box[3] <= fb[3];
  // closed groups inside the face's outline: their outer boundaries (clockwise cycles of other groups)
  const holes = [], subs = [];
  for (const c of T.cycles) {
    if (c === Fo || c.id === Fo.id || !inF(c)) continue;
    if (c.comp === Fo.comp) { if (c.area > 0) subs.push(c); continue; } // shapes hanging on the outline itself
    if (!(c.area < -eps * c.perimeter * 4)) continue; // open lines only (no area): not an island
    const p0 = [T.vx[T.org[c.list[0]]], T.vy[T.org[c.list[0]]]];
    if (!pointInPoly(FP, p0[0], p0[1])) continue;
    holes.push({ c, p0 });
  }
  const out = [];
  for (const H of holes) {
    const [x, y] = H.p0;
    if (subs.some(G => boxHas(G.box, x, y) && pointInPoly(polyOf(T, G, ptol), x, y))) continue;
    let depth = 0;
    for (const K of holes) if (K !== H && K.c.comp !== H.c.comp && boxHas(K.c.box, x, y) && pointInPoly(polyOf(T, K.c, ptol), x, y)) depth++;
    if (style === 'outer' && depth > 0) continue;
    out.push({ c: H.c, depth });
  }
  return out;
}

// Plain words for closed gaps: how many, the largest, the tolerance, and the most the area can move because of them.
const fmtLen = (x) => { if (!(x > 0)) return '0'; const d = Math.max(0, Math.min(8, 1 - Math.floor(Math.log10(x)))); return x.toFixed(d).replace(/0+$/, '').replace(/\.$/, ''); };
function gapNote(n, gmax, garea, tol, units) {
  const u = units || 'drawing units';
  return (n === 1 ? '1 tiny gap between line ends was' : n + ' tiny gaps between line ends were') + ' closed' + (n > 1 ? ' (the largest ' : ' (') + fmtLen(gmax) + ' ' + u
    + '): gaps up to ' + fmtLen(tol) + ' ' + u + ' are treated as closed, like the gap tolerance in AutoCAD. This changes the area by at most ' + fmtLen(garea) + ' square ' + u + '.';
}
// Result in the shape of QueryIndex.areaAt, plus method:'boundary', loops (sheet mm), islands, what bounded it.
function resultOf(ix, R, style) {
  const { v, q, T, Fo, info } = R;
  const toS = (p) => [(p[0] + q[0]) * v.s + v.t[0], (p[1] + q[1]) * v.s + v.t[1]];
  const units = v.space === 'paper' ? v.unitsName : ix.doc.units.name;
  const isl = islandsOf(T, Fo, R.ptol, style, R.eps);
  const FoA = splineFix(T, Fo);
  let area = FoA.area, islandArea = 0, per = FoA.perimeter;
  for (const I of isl) { const F = splineFix(T, I.c), a = -F.area; area += (I.depth % 2 ? 1 : -1) * a; islandArea += I.depth % 2 ? -a : a; per += F.perimeter; }
  const used = [Fo, ...isl.map(I => I.c)];
  let approx = false, numeric = false, arcs = 0;
  const objs = new Set(), gaps = new Map(), gapAt = [];
  for (const c of used) for (const e of c.list) {
    if (T.cyc[e ^ 1] === c.id) continue; // a line hanging into the face: not part of its outline
    const p = T.pieces[e >> 1];
    if (p.bridge) { if (!gaps.has(p.bid)) gapAt.push({ xmm: (T.vx[p.va] + q[0]) * v.s + v.t[0], ymm: (T.vy[p.va] + q[1]) * v.s + v.t[1], size: p.gap }); gaps.set(p.bid, p.gap); continue; } // a tiny gap closed (not an object)
    if (p.virtual) continue; // an opening closed for the test of leakOf
    if (p.approx) approx = true;
    if (p.numeric) numeric = true;
    if (p.k === 'A') arcs++;
    objs.add(p.id);
  }
  const layers = new Map(), types = {}, blocks = new Map();
  let doorArcs = 0;
  for (const id of objs) {
    const G = ix.geom(id), e = G.ent || {};
    const ly = e.layer || '0';
    layers.set(ly, (layers.get(ly) || 0) + 1);
    types[e.type] = (types[e.type] || 0) + 1;
    let top = null; for (let c = G.place; c; c = c.parent) if (c.ins && c.ins.type === 'INSERT' && c.parent) top = c.ins;
    if (top) blocks.set(top.name, (blocks.get(top.name) || 0) + 1);
    if ((e.type === 'ARC' || e.type === 'CIRCLE' || e.type === 'ELLIPSE') && (/door|dr\b/i.test(ly) || (top && /door|dr\b/i.test(top.name || '')))) doorArcs++;
  }
  const plan = isPlan(v.V);
  // closed gaps whose bound could show in the 9th digit make the value approximate (tiny ones keep it exact)
  let gapArea0 = 0; for (const g of gaps.values()) gapArea0 += Math.PI * g * g;
  const exact = !approx && !numeric && plan && !(gapArea0 > 1e-9 * Math.abs(area));
  const loops = [];
  for (const c of used) for (const run of polyOf(T, c, R.ptol, true)) if (run.length > 1) loops.push(run.map(toS));
  const notes = [];
  if (isl.length) notes.push(isl.length + (isl.length === 1 ? ' closed shape inside was' : ' closed shapes inside were') + ' taken out, as AutoCAD does.');
  if (doorArcs) notes.push('Door swing lines bound part of this area, as they do in AutoCAD.');
  // which layers the outline follows (a grid or furniture layer can be hidden to measure without its lines)
  const short = (n) => String(n).split('$0$').pop();
  const ln = [...layers.keys()].sort((a, b) => layers.get(b) - layers.get(a)).map(short).filter((x, i, A) => A.indexOf(x) === i);
  if (ln.length) notes.push('The outline follows lines on the layer' + (ln.length > 1 ? 's ' : ' ') + (ln.length > 4 ? ln.slice(0, 4).join(', ') + ' and ' + (ln.length - 4) + ' more' : ln.length > 1 ? ln.slice(0, -1).join(', ') + ' and ' + ln[ln.length - 1] : ln[0]) + '.');
  let gapMax = 0, gapArea = 0;
  for (const g of gaps.values()) { gapMax = Math.max(gapMax, g); gapArea += Math.PI * g * g; }
  if (gaps.size) notes.push(gapNote(gaps.size, gapMax, gapArea, R.gt, units));
  if (approx) notes.push('Some sides are curves stored as splines: their area is added along the curve, and where they meet other lines is found within ' + SPLINE_TOL_MM + ' mm on the sheet, so the value is very close but not exact.');
  if (!plan) notes.push('Measured as seen in this view, which does not look straight down on the drawing.');
  return {
    id: null, method: 'boundary', area: Math.abs(area), perimeter: per, units, exact, err: 0,
    note: notes.join(' ') || null, type: 'BOUNDARY', space: v.space, viewportId: v.id,
    loops, outerArea: FoA.area, outerPerimeter: FoA.perimeter, islands: isl.length, islandArea, islandStyle: style,
    gapsClosed: gaps.size, gapMax, gapTol: R.gt || 0, gapAreaMax: gapArea, gapPoints: gapAt.sort((a, b) => b.size - a.size).slice(0, 20),
    bounding: { objects: objs.size, layers: [...layers].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })), types, blocks: [...blocks].map(([name, n]) => ({ name, n })), arcs, doorArcs },
    key: 'b' + v.id + ':' + Fo.area.toPrecision(15) + ':' + Fo.box.map(x => (x + 0).toPrecision(10)).join(','),
    stats: { pieces: R.pieces, rounds: R.rounds, splines: info.splines, walkSteps: R.steps != null ? R.steps : null },
    _face: { vi: R.vi, outer: polyOf(T, Fo, R.ptol).map(p => [p[0] + q[0], p[1] + q[1]]), holes: isl.map(I => polyOf(T, I.c, R.ptol).map(p => [p[0] + q[0], p[1] + q[1]])) },
  };
}

// Where the lines around the point stop: the open ends on the boundary nearest the point (sheet mm).
function gapOf(ix, R) {
  const { v, q, T } = R;
  const toS = (p) => ({ xmm: (p[0] + q[0]) * v.s + v.t[0], ymm: (p[1] + q[1]) * v.s + v.t[1] });
  const base = { id: null, method: 'boundary', area: null, perimeter: null, noArea: true, gap: true, exact: false, type: 'BOUNDARY', space: v.space, viewportId: v.id, units: v.space === 'paper' ? v.unitsName : ix.doc.units.name };
  if (R.slow) return { ...base, gap: false, tooLong: true, note: 'There are too many curves around this point to work out the area in time. Zoom in and use Tap corners, or tap inside a simpler shape.' };
  if (R.tooBig) return { ...base, note: 'The lines around this point do not close near it (the area found would be too big). Tap inside a closed room, or use Tap corners.' };
  // the search ran out of time: say so, never that there is a gap
  if (R.outOfTime) return { ...base, gap: true, tooLong: true, note: 'The area around this point is very large (it may be the space outside the building), and the tool stopped before it found where its lines close. Tap inside a room, or use Tap corners.' };
  if (!T || !T.pieces.length) return null;
  // the nearest piece along a ray from the point, and the boundary walk on the point's side of it
  let hit = null;
  let far = 1;
  for (let i = 0; i < T.vx.length; i++) far = Math.max(far, Math.abs(T.vx[i]), Math.abs(T.vy[i]));
  far *= 1e3;
  for (const dir of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
    const ray = { k: 'L', a: [0, 0], b: [dir[0] * far, dir[1] * far] };
    for (let i = 0; i < T.pieces.length; i++) {
      const p = T.pieces[i];
      let xs = []; try { xs = intersect(ray, p); } catch (e) { xs = []; }
      for (const r of xs) if (r.t1 > 0 && (!hit || r.t1 < hit.t)) hit = { t: r.t1, i, tp: r.t2, dir };
    }
    if (hit) break;
  }
  if (!hit) return null;
  const p = T.pieces[hit.i];
  const d = p.k === 'L' ? [p.b[0] - p.a[0], p.b[1] - p.a[1]] : (() => { const s = p.t1 > p.t0 ? 1 : -1, dd = derivAt(p, hit.tp); return [dd[0] * s, dd[1] * s]; })();
  // the point is on the left of the half-edge: cross(d, -dir) > 0
  const h = 2 * hit.i + (cr(d, [-hit.dir[0], -hit.dir[1]]) > 0 ? 0 : 1);
  const cy = T.cycles[T.cyc[h]];
  const ends = [];
  for (const e of cy.list) if (T.next[e] === (e ^ 1)) { const w = T.org[e ^ 1]; ends.push([T.vx[w], T.vy[w]]); }
  ends.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
  const gaps = ends.slice(0, 2).map(toS);
  // ends on the edge of the view: the area runs out of the view
  const r = v.rect, onEdge = (g) => ix.S.kind !== 'model' && v.space === 'model' && Math.min(Math.abs(g.xmm - r[0]), Math.abs(g.xmm - r[2]), Math.abs(g.ymm - r[1]), Math.abs(g.ymm - r[3])) < 1e-6 * (r[2] - r[0] + r[3] - r[1]);
  if (gaps.length && gaps.every(onEdge)) return { ...base, gaps, note: 'The lines around this point run out of this view of the drawing, so there is no closed area here. Use Tap corners instead.' };
  if (!gaps.length) return { ...base, gaps, note: 'There is no closed outline around this point. Tap inside a closed room or shape, or use Tap corners.' };
  return { ...base, gaps, note: 'The lines around this point do not close: there is a gap near here. Close the gap in the drawing, or use Tap corners.' };
}

// Gap result from the open ends met by the walk (sheet mm, nearest the point first).
function gapFromDead(ix, R) {
  const { v, q } = R;
  const base = { id: null, method: 'boundary', area: null, perimeter: null, noArea: true, gap: true, exact: false, type: 'BOUNDARY', space: v.space, viewportId: v.id, units: v.space === 'paper' ? v.unitsName : ix.doc.units.name };
  // the walk went on too long without closing (a very large region): it cannot tell where it is open
  if (R.tooBig) return { ...base, gaps: [], tooLong: true, note: 'The area around this point is very large (it may be the space outside the building), and the tool stopped before it found where its lines close. Tap inside a room, or use Tap corners.' };
  const ends = R.dead.slice().sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
  const gaps = [];
  for (const p of ends) { if (gaps.length >= 2) break; const g = { xmm: (p[0] + q[0]) * v.s + v.t[0], ymm: (p[1] + q[1]) * v.s + v.t[1] }; if (!gaps.some(h => Math.hypot(h.xmm - g.xmm, h.ymm - g.ymm) < 1e-9)) gaps.push(g); }
  const r = v.rect, onEdge = (g) => ix.S.kind !== 'model' && v.space === 'model' && Math.min(Math.abs(g.xmm - r[0]), Math.abs(g.xmm - r[2]), Math.abs(g.ymm - r[1]), Math.abs(g.ymm - r[3])) < 1e-6 * (r[2] - r[0] + r[3] - r[1]);
  if (gaps.length && gaps.every(onEdge)) return { ...base, gaps, note: 'The lines around this point run out of this view of the drawing, so there is no closed area here. Use Tap corners instead.' };
  if (!gaps.length) return { ...base, gaps, note: R.tooBig ? 'The lines around this point do not close near it. Tap inside a closed room or shape, or use Tap corners.' : 'There is no closed outline around this point. Tap inside a closed room or shape, or use Tap corners.' };
  return { ...base, gaps, note: 'The lines around this point do not close: there is a gap near here. Close the gap in the drawing, or use Tap corners.' };
}

// ---------- regions that run out through an opening (an open terrace) ----------
// Lines that stop inside the region (a terrace edge drawn short of a column, a railing) leave an opening, and the
// region found runs on into the area beyond it. For this test only, each such open end is joined by a straight line
// to the nearest side of the region (no farther than OPEN_MAX_MM); if the part around the point is then less than
// half of the region, the lines around the point do not close: no area is given (gap: true, open: true), with the
// open ends (gaps, nearest the point first), the openings, and as choices the area with the openings closed by
// straight lines and the whole region the lines enclose.
const OPEN_MAX_MM = 5000;
const mmPerUnitOf = (ix, v) => { const u = ix.doc && ix.doc.units; return v.space === 'paper' ? (v.unitMM || 1) : (u && u.toMeters ? u.toMeters * 1000 : null); };
function areaText(a, mmU, units) {
  if (mmU) { const m2 = a * mmU * mmU / 1e6; return (m2 >= 100 ? m2.toFixed(1) : m2.toFixed(2)) + ' m2'; }
  return fmtLen(a) + ' square ' + (units || 'drawing units');
}
function* leakOf(ix, R, style, r) {
  const { T, Fo, eps, v, q } = R;
  const dead = [];
  for (const e of Fo.list) if (T.next[e] === (e ^ 1)) { const w = T.org[e ^ 1]; dead.push([T.vx[w], T.vy[w]]); }
  if (!dead.length) return null;
  const mmU = mmPerUnitOf(ix, v);
  const maxW = mmU ? OPEN_MAX_MM / mmU : 0.5 * Math.sqrt(Math.abs(Fo.area));
  // the sides of the region (not the lines hanging into it)
  const sides = [];
  for (const e of Fo.list) if (T.cyc[e ^ 1] !== Fo.id) sides.push(T.pieces[e >> 1]);
  const virt = [];
  for (const D of dead) {
    let best = null;
    for (const p of sides) { const x = nearest(p, D); if (x && x.d > 4 * eps && x.d <= maxW && (!best || x.d < best.d)) best = x; }
    if (best) virt.push({ k: 'L', a: [D[0], D[1]], b: [best.p[0], best.p[1]], virtual: true, id: -1, width: best.d });
  }
  if (!virt.length) return null;
  yield;
  // the region again, with the openings closed: its own lines (outline, lines hanging into it) and its islands are
  // all that can bound the part around the point
  const use = new Set();
  for (const e of Fo.list) use.add(e >> 1);
  for (const I of islandsOf(T, Fo, R.ptol, style === 'ignore' ? 'normal' : style, eps)) for (const e of I.c.list) use.add(e >> 1);
  const edges = [];
  for (const i of use) {
    const p = T.pieces[i];
    if (p.bridge) continue;
    const e = p.k === 'L' ? { k: 'L', a: [T.vx[p.va], T.vy[p.va]], b: [T.vx[p.vb], T.vy[p.vb]], id: p.id, approx: p.approx } : { k: 'A', c: p.c, u: p.u, v: p.v, t0: p.t0, t1: p.t1, id: p.id, numeric: p.numeric };
    if (p.src) { e.src = p.src; e.s0 = p.s0; e.s1 = p.s1; }
    if (p.virtual) { e.virtual = true; e.width = p.width; }
    e.box = ebox(e); edges.push(e);
  }
  for (const e of virt) { e.box = ebox(e); edges.push(e); }
  const info = { splines: 0, clipped: false, numeric: false };
  const A = yield* arrange(edges, eps, info, R.gt);
  const T2 = topology(A);
  const cand = T2.cycles.filter(c => c.area > eps * c.perimeter * 4 && boxHas(c.box, 0, 0)).sort((a, b) => a.area - b.area);
  let F2 = null;
  for (const c of cand) if (pointInPoly(polyOf(T2, c, R.ptol), 0, 0)) { F2 = pruneLobes(T2, c, R.ptol); break; }
  if (!F2 || !(F2.area < 0.5 * Fo.area)) return null;
  const r2 = resultOf(ix, { ...R, T: T2, Fo: F2, info }, style);
  delete r2._face;
  // the openings on the smaller region's outline, and their open ends
  const toS = (p) => ({ xmm: (p[0] + q[0]) * v.s + v.t[0], ymm: (p[1] + q[1]) * v.s + v.t[1] });
  const seen = new Set(), openings = [];
  for (const e of F2.list) {
    const p = T2.pieces[e >> 1];
    if (!p.virtual || seen.has(p)) continue;
    seen.add(p);
  }
  for (const w of virt) {
    const on = [...seen].some(p => Math.hypot(T2.vx[p.va] - w.a[0], T2.vy[p.va] - w.a[1]) <= 2 * eps || Math.hypot(T2.vx[p.vb] - w.a[0], T2.vy[p.vb] - w.a[1]) <= 2 * eps);
    if (on) openings.push({ a: toS(w.a), b: toS(w.b), width: w.width });
  }
  if (!openings.length) return null;
  openings.sort((x, y) => Math.hypot(x.a.xmm - toS([0, 0]).xmm, x.a.ymm - toS([0, 0]).ymm) - Math.hypot(y.a.xmm - toS([0, 0]).xmm, y.a.ymm - toS([0, 0]).ymm));
  const units = r.units;
  const n = openings.length;
  const note = 'The lines around this point are open: they stop short at ' + (n === 1 ? '1 place' : n + ' places') + ' near here (marked), so the area runs on past '
    + (n === 1 ? 'it' : 'them') + ' into a larger area of ' + areaText(r.area, mmU, units) + '. Use Tap corners to measure this part, or close the opening.';
  const closedNote = 'The opening' + (n === 1 ? ' is' : 's are') + ' closed with ' + (n === 1 ? 'a straight line' : 'straight lines') + ' from the end of the line' + (n === 1 ? '' : 's') + ' to the nearest side.';
  return {
    id: null, method: 'boundary', area: null, perimeter: null, noArea: true, gap: true, open: true, exact: false, type: 'BOUNDARY', space: v.space, viewportId: v.id, units,
    gaps: openings.map(o => o.a).slice(0, 2), openings, note,
    choices: [
      { ...r2, kind: 'lines-closed', label: 'If the opening is closed with a straight line', note: [closedNote, r2.note].filter(Boolean).join(' '), openingsClosed: n, exact: false },
      { ...r, kind: 'lines', label: 'Everything the lines enclose, past the opening' },
    ],
  };
}

// ---------- entry points ----------
// The face around a sheet point in each view there; the smallest closed one on the sheet wins. Returns the
// result, a gap result ({ gap:true, noArea:true, note, gaps }) or null (no lines around the point).
export function* traceGen(ix, xmm, ymm, opts = {}) {
  const S = ix.S, style = opts.islands || 'outer';
  let views;
  if (S.kind === 'model') views = [0];
  else {
    const at = viewsAt(S, xmm, ymm);
    if (at.length) views = at.map(v => ix.views.indexOf(v)).filter(i => i >= 0 && (ix.viewShows ? ix.viewShows(i) : ix.perView[i] > 0));
    else views = S.paperView ? [ix.views.indexOf(S.paperView)].filter(i => i >= 0) : [];
  }
  // a face found before that holds the point: no new search (faces kept are complete, whatever limited the search)
  const cache = ix._bcache || (ix._bcache = []);
  for (const C of cache) {
    if (C.style !== style || !views.includes(C.face.vi)) continue;
    const v = ix.views[C.face.vi], q = sheetToView(v, xmm, ymm);
    if (pointInPoly(C.face.outer, q[0], q[1]) && !C.face.holes.some(Hh => pointInPoly(Hh, q[0], q[1]))) return C.res;
  }
  let best = null, gap = null;
  for (const vi of views) {
    let R;
    try { R = yield* traceView(ix, vi, xmm, ymm, opts); }
    catch (e) { if (e !== TOO_SLOW) throw e; const v = ix.views[vi]; R = { v, vi, q: sheetToView(v, xmm, ymm), gap: true, tooBig: true, slow: true }; }
    if (R.none) continue;
    if (R.Fo && !R.gap) {
      const r = resultOf(ix, R, style);
      const rank = r.outerArea * R.v.s * R.v.s;
      if (!best || rank < best.rank) best = { rank, r, R };
    } else if (!gap) gap = R.dead ? gapFromDead(ix, R) : gapOf(ix, R);
  }
  if (best) {
    let r = best.r;
    const face = r._face; delete r._face;
    r.sheetArea = best.rank;
    // lines that stop inside the region: does it run out through an opening into a much larger area?
    if (opts.open !== false) { const tl = now(); const L = yield* leakOf(ix, best.R, style, r); if (opts.profile) opts.profile.push(['open test', now() - tl, !!L]); if (L) r = L; }
    cache.unshift({ style, face, res: r });
    if (cache.length > 12) cache.pop();
    return r;
  }
  return gap;
}
export function runSync(g) { let r = g.next(); while (!r.done) r = g.next(); return r.value; }
export async function runSliced(g, sliceMs = 12) {
  let t0 = now(), r = g.next();
  while (!r.done) { if (now() - t0 > sliceMs) { await nextTask(); t0 = now(); } r = g.next(); }
  return r.value;
}
// opts: { islands: 'outer'|'normal'|'ignore', capSheet: [x0,y0,x1,y1] sheet mm (search no further), startMM, budgetMs }
export function boundaryAt(ix, xmm, ymm, opts) { return runSync(traceGen(ix, xmm, ymm, opts)); }
export function boundaryAtSliced(ix, xmm, ymm, opts) { return runSliced(traceGen(ix, xmm, ymm, opts)); }

