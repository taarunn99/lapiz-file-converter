// Edge sampling, face tessellation and isolines for ACIS bodies.
import cdt2d from 'cdt2d';
import Delaunator from 'delaunator';
import Constrainautor from '@kninnug/constrainautor';
import { dist, sub, add, mul, dot, cross, norm, len } from './geom.js';

const TAU = Math.PI * 2;

export function bodyExtent(body) {
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const e of body.edges) for (const p of [e.p0, e.p1]) if (p) for (let k = 0; k < 3; k++) { if (p[k] < mn[k]) mn[k] = p[k]; if (p[k] > mx[k]) mx[k] = p[k]; }
  if (!isFinite(mn[0])) {
    let r = 0;
    for (const f of body.faces) { const s = f.surface; if (!s) continue; if (s.kind === 'sphere') r = Math.max(r, 2 * s.r); else if (s.kind === 'torus') r = Math.max(r, 2 * (Math.abs(s.R) + s.r)); }
    return r || 1;
  }
  return Math.max(1e-9, dist(mn, mx));
}

// Parameter range of an edge on its curve, oriented from start vertex to end vertex.
export function edgeRange(edge) {
  const c = edge.curve;
  if (!c || !edge.p0 || !edge.p1) return null;
  if (c.kind === 'line') return { ta: c.project(edge.p0), tb: c.project(edge.p1) };
  const rev = edge.reversed !== edge.curveReversed;
  const closed = edge.closed || dist(edge.p0, edge.p1) < 1e-9 * (1 + len(edge.p0));
  if (c.kind === 'spline' && !c.period) {
    if (closed) return rev ? { ta: c.nc.t1, tb: c.nc.t0 } : { ta: c.nc.t0, tb: c.nc.t1 };
    return { ta: c.project(edge.p0), tb: c.project(edge.p1) };
  }
  let ta = c.project(edge.p0), tb = c.project(edge.p1);
  const P = c.period;
  if (P) {
    if (closed) tb = rev ? ta - P : ta + P;
    else if (!rev) { while (tb <= ta) tb += P; while (tb - ta > P) tb -= P; }
    else { while (tb >= ta) tb -= P; while (ta - tb > P) tb += P; }
  }
  return { ta, tb };
}

// maxAng (optional, radians): largest turn between two samples, so small curves stay round.
export function sampleEdge(edge, tol, maxAng) {
  if (edge._samples && edge._tol === tol && edge._ang === maxAng) return edge._samples;
  let pts;
  const c = edge.curve;
  const r = edgeRange(edge);
  if (!c || !r) {
    pts = edge.p0 && edge.p1 && !edge.closed ? [edge.p0, edge.p1] : [];
  } else if (c.kind === 'line') {
    pts = [edge.p0, edge.p1];
  } else if (c.kind === 'ellipse') {
    const R = Math.max(c.R, len(c.m));
    let dth = R > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / R)) : Math.PI / 4;
    if (maxAng > 0 && dth > maxAng) dth = maxAng;
    const n = Math.max(2, Math.min(2048, Math.ceil(Math.abs(r.tb - r.ta) / Math.max(dth, 1e-4))));
    pts = [];
    for (let i = 0; i <= n; i++) pts.push(c.eval(r.ta + (r.tb - r.ta) * i / n));
  } else {
    // spline: adaptive subdivision from 2 samples per control point, then the samples the tolerances do
    // not need are dropped (dense control nets would otherwise give the same count at any tolerance)
    pts = sampleCurveAdaptive((t) => c.eval(t), r.ta, r.tb, tol, Math.max(8, c.nc.P.length * 2), maxAng);
    pts = simplifyPolyline(pts, tol, maxAng);
  }
  if (pts.length >= 2 && edge.p0 && edge.p1) { pts[0] = edge.p0; pts[pts.length - 1] = edge.p1; }
  edge._samples = pts; edge._tol = tol; edge._ang = maxAng;
  return pts;
}

// Drop polyline points while every dropped point stays within tol of the new segment and the curve turns
// by at most maxAng along it. The end points are kept.
function simplifyPolyline(pts, tol, maxAng) {
  const n = pts.length;
  if (n <= 2) return pts;
  const cosA = maxAng > 0 ? Math.cos(maxAng) : -2;
  const fits = (i, k) => {
    const a = pts[i], ab = sub(pts[k], a), L2 = dot(ab, ab);
    for (let m = i + 1; m < k; m++) {
      const am = sub(pts[m], a);
      const t = L2 > 0 ? Math.max(0, Math.min(1, dot(am, ab) / L2)) : 0;
      if (dist(pts[m], add(a, mul(ab, t))) > tol) return false;
    }
    const d0 = sub(pts[i + 1], pts[i]), d1 = sub(pts[k], pts[k - 1]);
    return dot(d0, d1) >= cosA * len(d0) * len(d1);
  };
  const out = [pts[0]];
  let i = 0;
  while (i < n - 1) {
    let j = i + 1;
    while (j + 1 < n && fits(i, j + 1)) j++;
    out.push(pts[j]); i = j;
  }
  return out;
}

function sampleCurveAdaptive(f, a, b, tol, n0, maxAng) {
  const out = [];
  const ts = []; for (let i = 0; i <= n0; i++) ts.push(a + (b - a) * i / n0);
  const P = ts.map(f);
  out.push(P[0]);
  const cosMax = maxAng > 0 ? Math.cos(maxAng / 2) : -2;
  const turns = (p0, pm, p1) => {
    // the two half chords turn by more than maxAng / 2 (the chord p0-p1 spans more than maxAng)
    const u = sub(pm, p0), v = sub(p1, pm), lu = len(u), lv = len(v);
    return lu > tol * 1e-3 && lv > tol * 1e-3 && dot(u, v) < cosMax * lu * lv;
  };
  const rec = (t0, p0, t1, p1, depth) => {
    const tm = (t0 + t1) / 2, pm = f(tm);
    const mid = mul(add(p0, p1), 0.5);
    if (depth < 10 && (dist(mid, pm) > tol || turns(p0, pm, p1))) { rec(t0, p0, tm, pm, depth + 1); rec(tm, pm, t1, p1, depth + 1); }
    else out.push(p1);
  };
  for (let i = 0; i < n0; i++) rec(ts[i], P[i], ts[i + 1], P[i + 1], 0);
  return out;
}

// ---------- face tessellation ----------

function loopPoints3D(loop, tol, maxAng) {
  const pts = [];
  for (const ce of loop) {
    let s = sampleEdge(ce.edge, tol, maxAng);
    if (!s.length) continue;
    if (ce.reversed) s = s.slice().reverse();
    for (let i = 0; i < s.length; i++) {
      if (pts.length && dist(pts[pts.length - 1], s[i]) < tol * 1e-3) continue;
      pts.push(s[i]);
    }
  }
  if (pts.length > 1 && dist(pts[0], pts[pts.length - 1]) < tol * 1e-3) pts.pop();
  return pts;
}

const wrapNear = (x, ref, P) => P ? x + Math.round((ref - x) / P) * P : x;

function isPolePoint(surf, uv) {
  if (surf.kind === 'sphere') return Math.abs(Math.abs(uv[1]) - Math.PI / 2) < 1e-6;
  if (surf.kind === 'cone') return Math.abs(surf.f(uv[1])) < 1e-6;
  return false;
}

function loopToUV(surf, pts) {
  const uv = [];
  let prev = null;
  for (const p of pts) {
    const q = surf.inverse(p, prev);
    if (!q || !isFinite(q[0]) || !isFinite(q[1])) { uv.push(null); continue; }
    uv.push(q);
    prev = q;
  }
  // fill nulls
  for (let i = 0; i < uv.length; i++) if (!uv[i]) uv[i] = uv[i - 1] || uv.find(x => x) || [0, 0];
  const pu = surf.periodU, pv = surf.periodV;
  // pole flags
  const pole = uv.map(q => isPolePoint(surf, q));
  // unwrap ignoring pole points
  let last = null;
  for (let i = 0; i < uv.length; i++) {
    if (pole[i]) continue;
    if (last) uv[i] = [wrapNear(uv[i][0], last[0], pu), wrapNear(uv[i][1], last[1], pv)];
    last = uv[i];
  }
  // replace pole points by two points carrying the neighbour u
  const out = [];
  const n = uv.length;
  for (let i = 0; i < n; i++) {
    if (!pole[i]) { out.push(uv[i]); continue; }
    let a = null, b = null;
    for (let k = 1; k < n; k++) { const q = (i - k + n) % n; if (!pole[q]) { a = uv[q]; break; } }
    for (let k = 1; k < n; k++) { const q = (i + k) % n; if (!pole[q]) { b = uv[q]; break; } }
    if (!a && !b) { out.push(uv[i]); continue; }
    const ua = a ? a[0] : b[0];
    let ub = b ? b[0] : a[0];
    // b may belong to the next period
    if (pu && b) ub = wrapNear(ub, ua, pu);
    out.push([ua, uv[i][1]]);
    if (Math.abs(ub - ua) > 1e-9) out.push([ub, uv[i][1]]);
  }
  // re-unwrap after pole edits for continuity
  for (let i = 1; i < out.length; i++) out[i] = [wrapNear(out[i][0], out[i - 1][0], pu), wrapNear(out[i][1], out[i - 1][1], pv)];
  // wrap counts
  const f = out[0], l = out[out.length - 1];
  const closeU = pu ? wrapNear(f[0], l[0], pu) - l[0] : 0;
  const closeV = pv ? wrapNear(f[1], l[1], pv) - l[1] : 0;
  const wu = pu ? Math.round((l[0] - f[0] + closeU) / pu) : 0;
  const wv = pv ? Math.round((l[1] - f[1] + closeV) / pv) : 0;
  return { uv: out, wu: -wu === 0 ? 0 : wu, wv: -wv === 0 ? 0 : wv };
}

function faceNormalAt(face, surf, u, v) {
  let n = surf.naturalNormal(u, v);
  if (face.surfReversed) n = mul(n, -1);
  if (face.reversed) n = mul(n, -1);
  return n;
}

function paramOrientation(face, surf, u, v) {
  const h = 1e-5;
  const su = sub(surf.eval(u + h, v), surf.eval(u - h, v));
  const sv = sub(surf.eval(u, v + h), surf.eval(u, v - h));
  const c = cross(su, sv);
  const n = faceNormalAt(face, surf, u, v);
  return dot(c, n) >= 0 ? 1 : -1;
}

function clipPeriodic(pts, a, P, ac) {
  // pts: closed polyline whose coordinate a wraps once (+P). Returns open polyline from a=ac to a=ac+P.
  const n = pts.length;
  const seq = [];
  for (let k = -2; k <= 2; k++) for (let i = 0; i < n; i++) { const p = pts[i].slice(); p[a] += k * P; seq.push(p); }
  const out = [];
  let started = false;
  for (let i = 1; i < seq.length; i++) {
    const p0 = seq[i - 1], p1 = seq[i];
    if (!started) {
      if (p0[a] <= ac && p1[a] > ac) {
        const t = (ac - p0[a]) / (p1[a] - p0[a]);
        out.push(lerp2(p0, p1, t)); started = true;
        if (p1[a] >= ac + P) { const t2 = (ac + P - p0[a]) / (p1[a] - p0[a]); out.push(lerp2(p0, p1, t2)); return out; }
        out.push(p1);
      }
    } else {
      if (p1[a] >= ac + P) { const t = (ac + P - p0[a]) / (p1[a] - p0[a]); out.push(lerp2(p0, p1, t)); return out; }
      out.push(p1);
    }
  }
  return out.length > 1 ? out : null;
}
const lerp2 = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

function centroid(pts) { let x = 0, y = 0; for (const p of pts) { x += p[0]; y += p[1]; } return [x / pts.length, y / pts.length]; }
function bbox2(pts) { let a = [Infinity, Infinity], b = [-Infinity, -Infinity]; for (const p of pts) { if (p[0] < a[0]) a[0] = p[0]; if (p[1] < a[1]) a[1] = p[1]; if (p[0] > b[0]) b[0] = p[0]; if (p[1] > b[1]) b[1] = p[1]; } return [a, b]; }
const shift = (pts, du, dv) => pts.map(p => [p[0] + du, p[1] + dv]);

function buildDomain(face, surf, loops) {
  if (globalThis.DEBUG) console.log("buildDomain", loops.map(l => ({ n: l.uv.length, wu: l.wu, wv: l.wv, first: l.uv[0], last: l.uv[l.uv.length-1] })));
  const pu = surf.periodU, pv = surf.periodV;
  if (!loops.length) {
    // full periodic surface
    const ub = pu ? [0, pu] : surf.uRange;
    const vb = pv ? [0, pv] : (isFinite(surf.vBounds[0]) && isFinite(surf.vBounds[1]) ? surf.vBounds : surf.vRange);
    if (!ub || !vb) return null;
    // sides split in 16, so triangles at a pole (a side that is one point in 3D) fan out evenly
    const ring = [];
    const side = (p, q) => { for (let i = 0; i < 16; i++) ring.push([p[0] + (q[0] - p[0]) * i / 16, p[1] + (q[1] - p[1]) * i / 16]); };
    side([ub[0], vb[0]], [ub[1], vb[0]]); side([ub[1], vb[0]], [ub[1], vb[1]]); side([ub[1], vb[1]], [ub[0], vb[1]]); side([ub[0], vb[1]], [ub[0], vb[0]]);
    return [ring];
  }
  const wrapU = loops.filter(l => l.wu !== 0), wrapV = loops.filter(l => l.wv !== 0);
  if (!wrapU.length && !wrapV.length) {
    // Case A: align loops to the largest one
    let ref = loops[0], best = -1;
    for (const l of loops) { const [a, b] = bbox2(l.uv); const ar = (b[0] - a[0]) * surf.scaleU + (b[1] - a[1]) * surf.scaleV; if (ar > best) { best = ar; ref = l; } }
    const rc = centroid(ref.uv);
    return loops.map(l => {
      if (l === ref) return l.uv;
      const c = centroid(l.uv);
      return shift(l.uv, pu ? Math.round((rc[0] - c[0]) / pu) * pu : 0, pv ? Math.round((rc[1] - c[1]) / pv) * pv : 0);
    });
  }
  if (wrapU.length && wrapV.length) return null;
  const a = wrapU.length ? 0 : 1, b = 1 - a;
  const Pa = a === 0 ? pu : pv, Pb = b === 0 ? pu : pv;
  const wrapping = a === 0 ? wrapU : wrapV;
  const holes = loops.filter(l => !wrapping.includes(l));
  // orientation
  const probe = wrapping[0].uv[0];
  const j = paramOrientation(face, surf, probe[0], probe[1]);
  const bounds = b === 1 ? surf.vBounds : [-Infinity, Infinity];
  const info = wrapping.map(l => {
    const sigma = Math.sign(a === 0 ? l.wu : l.wv);
    let pts = l.uv;
    if (sigma < 0) pts = pts.slice().reverse();
    const side = sigma * j * (a === 0 ? 1 : -1);
    let mb = 0; for (const p of pts) mb += p[b]; mb /= pts.length;
    return { pts, side, mb };
  });
  // cut position: avoid holes
  let ac = info[0].pts[0][a];
  if (holes.length) {
    const ranges = holes.map(h => { const [lo, hi] = bbox2(h.uv); return [lo[a], hi[a]]; });
    const inHole = (x) => ranges.some(([lo, hi]) => { const k = Math.floor((x - lo) / Pa); const y = x - k * Pa; return y >= lo && y <= hi; });
    for (let k = 0; k < 64 && inHole(ac); k++) ac += Pa / 64;
  }
  const rings = [];
  const used = new Set();
  const order = info.slice().sort((x, y) => x.mb - y.mb);
  for (const A of order) {
    if (used.has(A)) continue;
    used.add(A);
    let bottom, top;
    const clipA = clipPeriodic(A.pts, a, Pa, ac);
    if (!clipA) continue;
    // find partner in direction A.side
    let B = null, bestD = Infinity, bShift = 0;
    for (const C of info) {
      if (C === A || used.has(C)) continue;
      let d = (C.mb - A.mb) * A.side, sh = 0;
      if (Pb) { const k = Math.floor(d / Pb); d -= k * Pb; sh = -k * Pb * A.side; if (d <= 0) { d += Pb; sh += Pb * A.side; } }
      if (d > 0 && d < bestD) { bestD = d; B = C; bShift = sh; }
    }
    let other;
    if (B) {
      used.add(B);
      const clipB = clipPeriodic(B.pts.map(p => { const q = p.slice(); q[b] += bShift; return q; }), a, Pa, ac);
      if (!clipB) continue;
      other = clipB;
    } else {
      const lim = A.side > 0 ? bounds[1] : bounds[0];
      if (!isFinite(lim)) {
        if (Pb) { // the strip wraps all the way around in b: bounded by A on both sides
          const sh = A.side * Pb;
          other = clipA.map(p => { const q = p.slice(); q[b] += sh; return q; });
        } else continue;
      } else {
        const p0 = [0, 0], p1 = [0, 0];
        p0[a] = ac; p0[b] = lim; p1[a] = ac + Pa; p1[b] = lim;
        // the bound (a pole on spheres and cones) split in 16 so its triangles fan out evenly
        other = [];
        for (let i = 0; i <= 16; i++) { const q = [0, 0]; q[a] = ac + Pa * i / 16; q[b] = lim; other.push(q); }
      }
    }
    // ring: clipA (a increasing) then other reversed (a decreasing)
    const ring = clipA.concat(other.slice().reverse());
    rings.push(ring);
  }
  if (!rings.length) return null;
  // holes: shift into the cut window and the strip
  const [rlo, rhi] = bbox2(rings.flat());
  const mid = [(rlo[0] + rhi[0]) / 2, (rlo[1] + rhi[1]) / 2];
  for (const h of holes) {
    const c = centroid(h.uv);
    const d = [0, 0];
    if (pu) d[0] = Math.round((mid[0] - c[0]) / pu) * pu;
    if (pv) d[1] = Math.round((mid[1] - c[1]) / pv) * pv;
    // keep a in [ac, ac+Pa)
    let ca = c[a] + d[a];
    while (ca < ac) { ca += Pa; d[a] += Pa; }
    while (ca >= ac + Pa) { ca -= Pa; d[a] -= Pa; }
    rings.push(shift(h.uv, d[0], d[1]));
  }
  return rings;
}

function pointInRings(rings, x, y) {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const xi = r[i][0], yi = r[i][1], xj = r[j][0], yj = r[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function distToRings(rings, x, y, maxD) {
  let best = maxD;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const ax = r[j][0], ay = r[j][1], bx = r[i][0], by = r[i][1];
      if (Math.min(ax, bx) - best > x || Math.max(ax, bx) + best < x || Math.min(ay, by) - best > y || Math.max(ay, by) + best < y) continue;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      let t = l2 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
      if (d < best) best = d;
    }
  }
  return best;
}

// maxAng (optional, radians): largest angle a curved surface turns across one triangle.
export function tessellateFace(face, tol, maxAng) {
  const surf = face.surface;
  const loops3d = face.loops.map(l => loopPoints3D(l, tol, maxAng)).filter(p => p.length >= 2);
  if (!surf) return fallbackFace(face, loops3d, tol, maxAng);
  if (surf.kind === 'cone') surf.fitSlope(loops3d.flat());
  let loops;
  try { loops = loops3d.filter(p => p.length >= 2).map(p => loopToUV(surf, p)); } catch (e) { return fallbackFace(face, loops3d, tol, maxAng); }
  let rings = null;
  try { rings = buildDomain(face, surf, loops); } catch (e) { rings = null; }
  if (!rings) return fallbackFace(face, loops3d, tol, maxAng);
  const su = surf.scaleU || 1, sv = surf.scaleV || 1;
  // metric rings
  const mr = rings.map(r => r.map(p => [p[0] * su, p[1] * sv]));
  if (globalThis.DEBUG) console.log("rings", rings.map(r => r.length + ":" + JSON.stringify(r.slice(0,2)) + ".." + JSON.stringify(r.slice(-2))));
  const res = triangulateRings(mr, surf, tol, su, sv, maxAng);
  if (!res) return fallbackFace(face, loops3d, tol, maxAng);
  const { pts, tris } = res;
  const pos = [], nrm = [];
  for (const p of pts) {
    const u = p[0] / su, v = p[1] / sv;
    pos.push(surf.eval(u, v));
    let n = faceNormalAt(face, surf, u, v);
    nrm.push(n);
  }
  alignWinding(pos, nrm, tris);
  return { pos, nrm, tris, rings, surf };
}

// Orientation of triangles: the winding of every triangle must agree with its normals (the outward side).
// The face is turned as a whole by the area weighted vote of all its triangles, then any triangle that still
// points clearly against its own normals (a fold) is turned on its own.
function alignWinding(pos, nrm, tris) {
  // drop zero area triangles (three points in a line, at cone apexes): they have no winding
  let w = 0;
  for (let k = 0; k < tris.length; k++) {
    const [i0, i1, i2] = tris[k];
    const u = sub(pos[i1], pos[i0]), v = sub(pos[i2], pos[i0]);
    if (len(cross(u, v)) > 1e-12 * Math.max(dot(u, u), dot(v, v))) tris[w++] = tris[k];
  }
  tris.length = w;
  if (!tris.length) return;
  let vote = 0;
  const cs = new Float64Array(tris.length);
  for (let k = 0; k < tris.length; k++) {
    const [i0, i1, i2] = tris[k];
    const g = cross(sub(pos[i1], pos[i0]), sub(pos[i2], pos[i0]));
    const nn = add(add(nrm[i0], nrm[i1]), nrm[i2]);
    const ln = len(nn) || 1, d = dot(g, nn) / ln;
    vote += d;
    cs[k] = d / (len(g) || Infinity);
  }
  const all = vote < 0;
  for (let k = 0; k < tris.length; k++) {
    let f = all;
    if ((all ? -cs[k] : cs[k]) < -0.3) f = !f;
    if (f) { const t = tris[k]; const x = t[1]; t[1] = t[2]; t[2] = x; }
  }
}

function triangulateRings(mr, surf, tol, su, sv, maxAng) {
  // clean rings
  const rings = [];
  let [lo, hi] = [[Infinity, Infinity], [-Infinity, -Infinity]];
  for (const r of mr) for (const p of r) { if (p[0] < lo[0]) lo[0] = p[0]; if (p[1] < lo[1]) lo[1] = p[1]; if (p[0] > hi[0]) hi[0] = p[0]; if (p[1] > hi[1]) hi[1] = p[1]; }
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1]);
  if (!(span > 0) || !isFinite(span)) return null;
  const eps = span * 1e-9;
  for (const r of mr) {
    const c = [];
    for (const p of r) if (!c.length || Math.hypot(p[0] - c[c.length - 1][0], p[1] - c[c.length - 1][1]) > eps) c.push(p);
    while (c.length > 1 && Math.hypot(c[0][0] - c[c.length - 1][0], c[0][1] - c[c.length - 1][1]) <= eps) c.pop();
    if (c.length >= 3) rings.push(c);
  }
  if (!rings.length) return null;
  // global point dedupe
  const pts = [], edges = [];
  const key = new Map();
  const q = span * 1e-9;
  const idx = (p) => {
    const k = Math.round(p[0] / q) + ',' + Math.round(p[1] / q);
    let i = key.get(k);
    if (i === undefined) { i = pts.length; pts.push([p[0], p[1]]); key.set(k, i); }
    return i;
  };
  for (const r of rings) {
    const ids = r.map(idx);
    for (let i = 0; i < ids.length; i++) { const a = ids[i], b = ids[(i + 1) % ids.length]; if (a !== b) edges.push([a, b]); }
  }
  // Steiner points
  const curvedU = surf.curvedU, curvedV = surf.curvedV;
  // step along a curved direction; the 1/200 floor is taken from the face's own width in that direction (a
  // long thin cylinder needs its points around, whatever its length)
  const stepFor = (scale, width) => { const R = Math.max(scale, tol); let d = 2 * Math.acos(Math.max(-1, 1 - tol / R)); if (maxAng > 0 && d > maxAng) d = maxAng; return Math.max(R * d, width / 200); };
  let stU = curvedU ? stepFor(su, hi[0] - lo[0]) : Infinity, stV = curvedV ? stepFor(sv, hi[1] - lo[1]) : Infinity;
  if (surf.kind === 'spline') {
    stU = Math.min(stU, (hi[0] - lo[0]) / Math.max(4, surf.ns.nu * 2));
    stV = Math.min(stV, (hi[1] - lo[1]) / Math.max(4, surf.ns.nv * 2));
  }
  if (!isFinite(stU)) stU = isFinite(stV) ? stV * 3 : Infinity;
  if (!isFinite(stV)) stV = isFinite(stU) ? stU * 3 : Infinity;
  if (isFinite(stU) && isFinite(stV)) {
    if (curvedU && !curvedV) stV = Math.max(stV, (hi[1] - lo[1]) / 6);
    if (curvedV && !curvedU) stU = Math.max(stU, (hi[0] - lo[0]) / 6);
    stU = Math.max(stU, (hi[0] - lo[0]) / 120); stV = Math.max(stV, (hi[1] - lo[1]) / 120);
    const maxPts = 6000;
    const est = ((hi[0] - lo[0]) / stU) * ((hi[1] - lo[1]) / stV);
    if (est > maxPts) { const f = Math.sqrt(est / maxPts); stU *= f; stV *= f; }
    const minD = Math.min(stU, stV) * 0.3;
    if (surf.kind === 'sphere') {
      // parallels shrink towards the poles (radius r cos v): wider steps along them keep the points even
      for (let y = lo[1] + stV / 2; y < hi[1]; y += stV) {
        const sx = Math.min(stU / Math.max(0.05, Math.cos(y / sv)), (hi[0] - lo[0]) / 8); // 8 or more per row: no folds
        for (let x = lo[0] + sx / 2; x < hi[0]; x += sx) {
          if (!pointInRings(rings, x, y)) continue;
          if (distToRings(rings, x, y, minD) < minD) continue;
          idx([x, y]);
        }
      }
    } else for (let x = lo[0] + stU / 2; x < hi[0]; x += stU) {
      for (let y = lo[1] + stV / 2; y < hi[1]; y += stV) {
        if (!pointInRings(rings, x, y)) continue;
        if (distToRings(rings, x, y, minD) < minD) continue;
        idx([x, y]);
      }
    }
  }
  let tris = fastCDT(pts, edges);
  if (!tris) {
    try { tris = cdt2d(pts, edges, { exterior: false }); } catch (e) { return null; }
  }
  if (!tris || !tris.length) return null;
  return { pts, tris };
}

// Constrained Delaunay with delaunator + constrainautor, interior chosen by crossing parity.
export function fastCDT(pts, edges) {
  try {
    const flat = new Float64Array(pts.length * 2);
    for (let i = 0; i < pts.length; i++) { flat[2 * i] = pts[i][0]; flat[2 * i + 1] = pts[i][1]; }
    const d = new Delaunator(flat);
    const con = new Constrainautor(d);
    con.constrainAll(edges);
    const T = d.triangles, H = d.halfedges, nt = T.length / 3;
    const state = new Int8Array(nt).fill(-1);
    const queue = [];
    for (let e = 0; e < H.length; e++) {
      if (H[e] !== -1) continue;
      const t = (e / 3) | 0;
      if (state[t] !== -1) continue;
      state[t] = con.isConstrained(e) ? 1 : 0;
      queue.push(t);
    }
    while (queue.length) {
      const t = queue.pop();
      for (let k = 0; k < 3; k++) {
        const e = 3 * t + k, o = H[e];
        if (o === -1) continue;
        const u = (o / 3) | 0;
        if (state[u] !== -1) continue;
        state[u] = con.isConstrained(e) ? 1 - state[t] : state[t];
        queue.push(u);
      }
    }
    const out = [];
    for (let t = 0; t < nt; t++) if (state[t] === 1) out.push([T[3 * t], T[3 * t + 1], T[3 * t + 2]]);
    return out;
  } catch (e) {
    return null;
  }
}

function newellNormal(pts) {
  return norm(newellVector(pts));
}
// Newell vector of a closed loop: its length is twice the loop's area.
function newellVector(pts) {
  let n = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return n;
}

function resampleByLength(pts, n) {
  const L = [0]; for (let i = 1; i < pts.length; i++) L.push(L[i - 1] + dist(pts[i - 1], pts[i]));
  const tot = L[L.length - 1] || 1; const out = []; let k = 1;
  for (let i = 0; i <= n; i++) {
    const s = (tot * i) / n;
    while (k < pts.length - 1 && L[k] < s) k++;
    const a = pts[k - 1], b = pts[k]; const seg = (L[k] - L[k - 1]) || 1; const t = Math.min(1, Math.max(0, (s - L[k - 1]) / seg));
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
  }
  out[0] = pts[0]; out[n] = pts[pts.length - 1];
  return out;
}

// Coons patch for faces bounded by one loop of 3 or 4 edges (blends / fillets without stored geometry)
function coonsFace(face, tol, maxAng) {
  if (face.loops.length !== 1) return null;
  const loop = face.loops[0];
  const sides = loop.map(ce => { let s = sampleEdge(ce.edge, tol, maxAng); if (ce.reversed) s = s.slice().reverse(); return s; }).filter(s => s.length >= 2);
  if (sides.length === 3) sides.splice(2, 0, [sides[2][0], sides[2][0]]); // degenerate side
  if (sides.length !== 4) return null;
  const ns = Math.max(2, Math.min(200, Math.max(sides[0].length, sides[2].length) - 1));
  const nt = Math.max(2, Math.min(200, Math.max(sides[1].length, sides[3].length) - 1));
  const bottom = resampleByLength(sides[0], ns), right = resampleByLength(sides[1], nt);
  const top = resampleByLength(sides[2], ns).reverse(), left = resampleByLength(sides[3], nt).reverse();
  const P00 = bottom[0], P10 = bottom[ns], P11 = top[ns], P01 = top[0];
  const pos = [];
  for (let j = 0; j <= nt; j++) for (let i = 0; i <= ns; i++) {
    const s = i / ns, t = j / nt;
    const p = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      p[k] = (1 - t) * bottom[i][k] + t * top[i][k] + (1 - s) * left[j][k] + s * right[j][k]
        - ((1 - s) * (1 - t) * P00[k] + s * (1 - t) * P10[k] + (1 - s) * t * P01[k] + s * t * P11[k]);
    }
    pos.push(p);
  }
  const tris = [];
  const id = (i, j) => j * (ns + 1) + i;
  for (let j = 0; j < nt; j++) for (let i = 0; i < ns; i++) { tris.push([id(i, j), id(i + 1, j), id(i + 1, j + 1)]); tris.push([id(i, j), id(i + 1, j + 1), id(i, j + 1)]); }
  // vertex normals from the grid
  const nrm = pos.map((_, k) => {
    const i = k % (ns + 1), j = Math.floor(k / (ns + 1));
    const a = pos[id(Math.min(ns, i + 1), j)], b = pos[id(Math.max(0, i - 1), j)], c = pos[id(i, Math.min(nt, j + 1))], d = pos[id(i, Math.max(0, j - 1))];
    return norm(cross(sub(a, b), sub(c, d)));
  });
  alignWinding(pos, nrm, tris);
  return { pos, nrm, tris, rings: null, surf: null };
}

function fallbackFace(face, loops3d, tol, maxAng) {
  if (!loops3d.length) return null;
  if (face.loops.length === 1 && (face.loops[0].length === 4 || face.loops[0].length === 3)) {
    try { const c = coonsFace(face, tol, maxAng); if (c) return c; } catch (e) { /* fall through */ }
  }
  // outer loop: the one enclosing the largest area (not the one with the most points, which can be a hole)
  const outer = loops3d.reduce((a, b) => (len(newellVector(b)) > len(newellVector(a)) ? b : a));
  const n = newellNormal(outer);
  let ax = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const U = norm(cross(n, ax)), V = cross(n, U);
  const o = outer[0];
  const rings = loops3d.map(l => l.map(p => { const d = sub(p, o); return [dot(d, U), dot(d, V)]; }));
  const fake = { kind: 'plane', curvedU: false, curvedV: false };
  const res = triangulateRings(rings, fake, 1, 1, 1);
  if (!res) return null;
  const pos = res.pts.map(p => add(o, add(mul(U, p[0]), mul(V, p[1]))));
  const nrm = pos.map(() => n);
  alignWinding(pos, nrm, res.tris);
  return { pos, nrm, tris: res.tris, rings: null, surf: null };
}

// ---------- isolines ----------
export function faceIsolines(face, tess, count, tol, maxAng) {
  const surf = tess && tess.surf;
  if (!surf || !tess.rings || surf.kind === 'plane' || count <= 0) return [];
  const rings = tess.rings;
  const [lo, hi] = bbox2(rings.flat());
  const out = [];
  const lines = [];
  // which directions get isolines
  const dirs = [];
  if (surf.kind === 'cone') dirs.push(0);
  else if (surf.kind === 'sphere' || surf.kind === 'torus' || surf.kind === 'spline') dirs.push(0, 1);
  for (const a of dirs) {
    const P = a === 0 ? surf.periodU : surf.periodV;
    let values = [];
    if (P) {
      const base = 0;
      for (let k = 0; k < count; k++) {
        const v0 = base + (k * P) / count;
        for (let n = Math.floor((lo[a] - v0) / P) - 1; n <= Math.ceil((hi[a] - v0) / P) + 1; n++) {
          const v = v0 + n * P; if (v > lo[a] && v < hi[a]) values.push(v);
        }
      }
      if (surf.kind === 'sphere' && a === 1) values = [];
    } else {
      const r = a === 0 ? (surf.uRange || [lo[0], hi[0]]) : (surf.vRange || [lo[1], hi[1]]);
      if (surf.kind === 'sphere' && a === 1) {
        // parallels on sphere
        for (let k = 1; k < count; k++) { const v = -Math.PI / 2 + (Math.PI * k) / count; if (v > lo[1] && v < hi[1]) values.push(v); }
      } else {
        const n = count + 1;
        for (let k = 1; k < n; k++) { const v = r[0] + ((r[1] - r[0]) * k) / n; if (v > lo[a] && v < hi[a]) values.push(v); }
      }
    }
    for (const val of values) lines.push([a, val]);
  }
  for (const [a, val] of lines) {
    const b = 1 - a;
    const hits = [];
    for (const r of rings) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const p = r[j], q = r[i];
        if ((p[a] > val) !== (q[a] > val)) {
          const t = (val - p[a]) / (q[a] - p[a]);
          hits.push(p[b] + (q[b] - p[b]) * t);
        }
      }
    }
    hits.sort((x, y) => x - y);
    for (let k = 0; k + 1 < hits.length; k += 2) {
      const b0 = hits[k], b1 = hits[k + 1];
      if (b1 - b0 < 1e-12) continue;
      const f = (t) => { const uv = [0, 0]; uv[a] = val; uv[b] = t; return surf.eval(uv[0], uv[1]); };
      out.push(sampleCurveAdaptive(f, b0, b1, tol, 8, maxAng));
    }
  }
  return out;
}
