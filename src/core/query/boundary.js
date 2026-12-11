// Area at a point from the lines around it, the way AutoCAD's BOUNDARY command and HATCH "pick an internal point"
// find it: island detection on (style Outer, AutoCAD's initial HPISLANDDETECTION = 1), gap tolerance 0 (HPGAPTOL = 0),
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
import { pointAt, derivAt, areaVec, curveLength, sampleCurve, TAU } from './curves.js';
import { intersect, nearest, pointInPoly } from './ops2d.js';
import { sheetToView, worldToView, viewsAt, isPlan } from './sheetinfo.js';

// the objects AutoCAD's boundary detection uses
const USE = new Set(['LINE', 'XLINE', 'RAY', 'ARC', 'CIRCLE', 'ELLIPSE', 'LWPOLYLINE', 'POLYLINE2D', 'POLYLINE3D', 'SPLINE', 'MLINE']);
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const nextTask = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r))
  : (typeof MessageChannel !== 'undefined' ? (() => { const ch = new MessageChannel(), q = []; ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); }; return () => new Promise(r => { q.push(r); ch.port2.postMessage(0); }); })() : () => new Promise(r => setTimeout(r, 0)));
// splines are followed by straight pieces this close to the curve: 0.0001 mm on the sheet
export const SPLINE_TOL_MM = 1e-4;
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
    if (d >= 22 || out.length > 20000 || Math.max(dev(pm, p0, p1), dev(q1, p0, p1), dev(q2, p0, p1)) <= tol) { out.push([p0, p1]); return; }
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
    out.push(c.k === 'L' ? { k: 'L', a: pointAt(c, t0), b: pointAt(c, t1) } : { ...c, t0, t1 });
  }
  return out;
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
// Edges (L and A curves, moved so that the point q is the origin) of the objects of view vi whose curves reach into
// box (view coordinates). Each edge: { k, ..., id, approx }.
function* gather(ix, vi, box, q, info) {
  const v = ix.views[vi];
  const sb = [box[0] * v.s + v.t[0], box[1] * v.s + v.t[1], box[2] * v.s + v.t[0], box[3] * v.s + v.t[1]];
  const ids = ix.candidates(sb[0], sb[1], sb[2], sb[3]);
  const edges = [];
  const tol = SPLINE_TOL_MM / v.s;
  const inBox = (b) => b[2] >= box[0] && b[0] <= box[2] && b[3] >= box[1] && b[1] <= box[3];
  const mv = (c) => (c.k === 'L' ? { k: 'L', a: [c.a[0] - q[0], c.a[1] - q[1]], b: [c.b[0] - q[0], c.b[1] - q[1]] } : { k: 'A', c: [c.c[0] - q[0], c.c[1] - q[1]], u: [c.u[0], c.u[1]], v: [c.v[0], c.v[1]], t0: c.t0, t1: c.t1 });
  let n = 0;
  for (const id of ids) {
    if (ix.oView[id] !== vi) continue;
    if ((++n & 63) === 0) yield;
    const G = ix.geom(id), e = G.ent;
    if (!e || !USE.has(e.type)) continue;
    if (e.type === 'POLYLINE2D' && ((e.flag || 0) & 80)) continue; // meshes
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
        for (const [a, b] of segs) if (a[0] !== b[0] || a[1] !== b[1]) cs.push({ k: 'L', a, b, approx: true });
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
          m.box = ebox(m);
          edges.push(m);
        }
      }
    }
  }
  return edges;
}

// ---------- the planar arrangement ----------
// Splits every edge where it crosses or touches another (eps: distance under which two points are one), merges
// end points, drops repeated pieces, and links half-edges into face boundaries (face on the left).
function* arrange(edges, eps, info) {
  const n = edges.length;
  const splits = edges.map(() => []);
  // pairs from a grid over the edges' boxes
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of edges) { const b = e.box; if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1]; if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3]; }
  const side = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(n / 2))));
  const cw = (x1 - x0) / side || 1, ch = (y1 - y0) / side || 1;
  const cellsOf = (b, f) => {
    const i0 = Math.max(0, Math.floor((b[0] - eps - x0) / cw)), i1 = Math.min(side - 1, Math.floor((b[2] + eps - x0) / cw));
    const j0 = Math.max(0, Math.floor((b[1] - eps - y0) / ch)), j1 = Math.min(side - 1, Math.floor((b[3] + eps - y0) / ch));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) f(j * side + i);
  };
  const cnt = new Int32Array(side * side + 1);
  for (const e of edges) cellsOf(e.box, (c) => { cnt[c + 1]++; });
  for (let c = 0; c < side * side; c++) cnt[c + 1] += cnt[c];
  const cell = new Int32Array(cnt[side * side]), pos = cnt.slice(0, side * side);
  edges.forEach((e, i) => cellsOf(e.box, (c) => { cell[pos[c]++] = i; }));
  const stamp = new Int32Array(n).fill(-1);
  const addSplit = (i, t) => { const e = edges[i]; if (e.k === 'A') { t = normT(e, t); if (t == null) return; } else if (t < 0 || t > 1) { if (t < -1e-9 || t > 1 + 1e-9) return; t = Math.min(1, Math.max(0, t)); } splits[i].push(t); };
  const ends = (e) => (e.k === 'L' ? [e.a, e.b] : [pointAt(e, e.t0), pointAt(e, e.t1)]);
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
        let xs = [];
        try { xs = intersect(A, B); } catch (err) { xs = []; }
        if (xs.length && A.k === 'A' && B.k === 'A' && !(isCirc(A) && isCirc(B))) { A.numeric = true; B.numeric = true; }
        for (const r of xs) { addSplit(i, r.t1); addSplit(j, r.t2); }
        // an end of one on the other (T joints, pieces drawn over each other)
        for (const p of ends(A)) { const r = nearest(B, p); if (r && r.d <= eps) addSplit(j, r.t); }
        for (const p of ends(B)) { const r = nearest(A, p); if (r && r.d <= eps) addSplit(i, r.t); }
      }
    });
    if ((i & 127) === 127) yield;
  }
  info.tests = tests;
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
    const keep = [0];
    for (let k = 1; k < ts.length; k++) {
      const last = keep[keep.length - 1];
      if (Math.hypot(P[k][0] - P[last][0], P[k][1] - P[last][1]) <= eps) { if (k === ts.length - 1 && keep.length > 1) keep[keep.length - 1] = k; continue; }
      keep.push(k);
    }
    for (let k = 1; k < keep.length; k++) {
      const ta = ts[keep[k - 1]], tb = ts[keep[k]];
      if (e.k === 'L') pieces.push({ k: 'L', a: P[keep[k - 1]], b: P[keep[k]], id: e.id, approx: e.approx });
      else {
        const pc = { k: 'A', c: e.c, u: e.u, v: e.v, t0: ta, t1: tb, id: e.id, numeric: e.numeric };
        // a piece that comes back to its start: two halves
        if (Math.hypot(P[keep[k]][0] - P[keep[k - 1]][0], P[keep[k]][1] - P[keep[k - 1]][1]) <= eps * 4) { const tm = (ta + tb) / 2; pieces.push({ ...pc, t1: tm }, { ...pc, t0: tm }); }
        else pieces.push(pc);
      }
    }
  }
  yield;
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
  yield;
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
  return { pieces: P, vx, vy };
}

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
      L.sort((x, y) => (Math.abs(ang[x] - ang[y]) <= 1e-12 ? kap[x] - kap[y] : ang[x] - ang[y]));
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

// ---------- one view ----------
function* traceView(ix, vi, xmm, ymm, opts) {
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
  const mag = Math.max(Math.abs(q[0]), Math.abs(q[1]), Math.abs(fb[0]), Math.abs(fb[1]), Math.abs(fb[2]), Math.abs(fb[3]));
  const eps = Math.max(mag, fb[2] - fb[0], fb[3] - fb[1]) * 1e-9;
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
    const A = yield* arrange(edges, eps, info);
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
    for (const c of cand) if (pointInPoly(polyOf(T, c, ptol), 0, 0)) { Fo = c; break; }
    // inside the search box with room to spare: nothing outside it can change this face (the view's own edge is a
    // hard limit: nothing is seen beyond it)
    const m8 = eps * 8;
    const hardAt = [box[0] <= fb[0], box[1] <= fb[1], box[2] >= fb[2], box[3] >= fb[3]];
    const fits = (b) => (b[0] > tb[0] + m8 || hardAt[0]) && (b[1] > tb[1] + m8 || hardAt[1]) && (b[2] < tb[2] - m8 || hardAt[2]) && (b[3] < tb[3] - m8 || hardAt[3]);
    if (Fo && fits(Fo.box)) return { v, vi, q, T, Fo, info, eps, ptol, rounds: round + 1, pieces: T.pieces.length };
    if (whole || now() - t0 > budget) {
      if (opts.capSheet) return { v, vi, q, none: true };
      if (Fo) return { v, vi, q, gap: true, tooBig: true };
      return { v, vi, q, T, Fo: null, info, eps, ptol, gap: true, rounds: round + 1, outOfTime: !whole };
    }
    h = Fo ? Math.max(h * 2, 1.3 * Math.max(-Fo.box[0], -Fo.box[1], Fo.box[2], Fo.box[3])) : h * 2;
  }
}

// Islands of the face (style 'outer': closed groups directly inside it; 'normal': nested ones alternate; 'ignore').
function islandsOf(T, Fo, ptol, style, eps) {
  if (style === 'ignore') return [];
  const fb = Fo.box, FP = polyOf(T, Fo, ptol);
  const inF = (c) => c.box[0] >= fb[0] && c.box[2] <= fb[2] && c.box[1] >= fb[1] && c.box[3] <= fb[3];
  // closed groups inside the face's outline: their outer boundaries (clockwise cycles of other groups)
  const holes = [], subs = [];
  for (const c of T.cycles) {
    if (c === Fo || !inF(c)) continue;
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

// Result in the shape of QueryIndex.areaAt, plus method:'boundary', loops (sheet mm), islands, what bounded it.
function resultOf(ix, R, style) {
  const { v, q, T, Fo, info } = R;
  const toS = (p) => [(p[0] + q[0]) * v.s + v.t[0], (p[1] + q[1]) * v.s + v.t[1]];
  const units = v.space === 'paper' ? v.unitsName : ix.doc.units.name;
  const isl = islandsOf(T, Fo, R.ptol, style, R.eps);
  let area = Fo.area, islandArea = 0, per = Fo.perimeter;
  for (const I of isl) { const a = -I.c.area; area += (I.depth % 2 ? 1 : -1) * a; islandArea += I.depth % 2 ? -a : a; per += I.c.perimeter; }
  const used = [Fo, ...isl.map(I => I.c)];
  let approx = false, numeric = false, arcs = 0;
  const objs = new Set();
  for (const c of used) for (const e of c.list) {
    if (T.cyc[e ^ 1] === c.id) continue; // a line hanging into the face: not part of its outline
    const p = T.pieces[e >> 1];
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
  const exact = !approx && !numeric && plan;
  const loops = [];
  for (const c of used) for (const run of polyOf(T, c, R.ptol, true)) if (run.length > 1) loops.push(run.map(toS));
  const notes = [];
  if (isl.length) notes.push(isl.length + (isl.length === 1 ? ' closed shape inside was' : ' closed shapes inside were') + ' taken out, as AutoCAD does.');
  if (doorArcs) notes.push('Door swing lines bound part of this area, as they do in AutoCAD.');
  if (approx) notes.push('Some sides are curves stored as splines, followed within ' + SPLINE_TOL_MM + ' mm on the sheet.');
  if (!plan) notes.push('Measured as seen in this view, which does not look straight down on the drawing.');
  return {
    id: null, method: 'boundary', area: Math.abs(area), perimeter: per, units, exact, err: 0,
    note: notes.join(' ') || null, type: 'BOUNDARY', space: v.space, viewportId: v.id,
    loops, outerArea: Fo.area, outerPerimeter: Fo.perimeter, islands: isl.length, islandArea, islandStyle: style,
    bounding: { objects: objs.size, layers: [...layers].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })), types, blocks: [...blocks].map(([name, n]) => ({ name, n })), arcs, doorArcs },
    key: 'b' + v.id + ':' + Fo.area.toPrecision(15) + ':' + Fo.box.map(x => (x + 0).toPrecision(10)).join(','),
    stats: { pieces: R.pieces, rounds: R.rounds, splines: info.splines },
    _face: { vi: R.vi, outer: polyOf(T, Fo, R.ptol).map(p => [p[0] + q[0], p[1] + q[1]]), holes: isl.map(I => polyOf(T, I.c, R.ptol).map(p => [p[0] + q[0], p[1] + q[1]])) },
  };
}

// Where the lines around the point stop: the open ends on the boundary nearest the point (sheet mm).
function gapOf(ix, R) {
  const { v, q, T } = R;
  const toS = (p) => ({ xmm: (p[0] + q[0]) * v.s + v.t[0], ymm: (p[1] + q[1]) * v.s + v.t[1] });
  const base = { id: null, method: 'boundary', area: null, perimeter: null, noArea: true, gap: true, exact: false, type: 'BOUNDARY', space: v.space, viewportId: v.id, units: v.space === 'paper' ? v.unitsName : ix.doc.units.name };
  if (R.tooBig) return { ...base, note: 'The lines around this point do not close near it (the area found would be too big). Tap inside a closed room, or use Tap corners.' };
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

// ---------- entry points ----------
// The face around a sheet point in each view there; the smallest closed one on the sheet wins. Returns the
// result, a gap result ({ gap:true, noArea:true, note, gaps }) or null (no lines around the point).
export function* traceGen(ix, xmm, ymm, opts = {}) {
  const S = ix.S, style = opts.islands || 'outer';
  let views;
  if (S.kind === 'model') views = [0];
  else {
    const at = viewsAt(S, xmm, ymm);
    if (at.length) views = at.map(v => ix.views.indexOf(v)).filter(i => i >= 0 && ix.perView[i] > 0);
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
    const R = yield* traceView(ix, vi, xmm, ymm, opts);
    if (R.none) continue;
    if (R.Fo && !R.gap) {
      const r = resultOf(ix, R, style);
      const rank = r.outerArea * R.v.s * R.v.s;
      if (!best || rank < best.rank) best = { rank, r };
    } else if (!gap) gap = gapOf(ix, R);
  }
  if (best) {
    const r = best.r, face = r._face; delete r._face;
    r.sheetArea = best.rank;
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
