// Exact geometry of one entity placed by a matrix M (block coordinates -> world / paper coordinates): the curves it
// consists of (curves.js kinds), its closed outlines for areas, snap points, and the properties AutoCAD lists.
import { apply, applyDir, applyP, mmul, ocsMatrix, vnorm, vcross } from '../math3.js';
import { makeNurbs, mapCurve, curveLength, chainArea, startPoint, endPoint, isCircle, principal, TAU, V, pointAt, range } from './curves.js';
import { interpolateFitSpline } from '../spline.js';
import { decodeTextCodes, parseMText } from '../text.js';
import { polygonOf, pointInPoly, intersect, distToPoly } from './ops2d.js';

const P3 = (p) => (p ? [p.x || 0, p.y || 0, p.z || 0] : [0, 0, 0]);
const deg = (r) => r * 180 / Math.PI;
const normDeg = (d) => { d %= 360; if (d < 0) d += 360; return Math.abs(d - 360) < 1e-10 ? 0 : d; };

// Bulge segment in OCS (2D) mapped by Mo: a line or an arc (exact).
export function bulgeCurve(Mo, ax, ay, bx, by, bulge, z) {
  if (!bulge || Math.abs(bulge) < 1e-12) return { k: 'L', a: apply(Mo, ax, ay, z), b: apply(Mo, bx, by, z) };
  const th = 4 * Math.atan(bulge);
  const dx = bx - ax, dy = by - ay, ch = Math.hypot(dx, dy);
  if (ch < 1e-15) return null;
  const r = ch / (2 * Math.sin(th / 2));
  const h = r * Math.cos(th / 2);
  const cx = (ax + bx) / 2 - dy / ch * h, cy = (ay + by) / 2 + dx / ch * h;
  const a0 = Math.atan2(ay - cy, ax - cx), R = Math.abs(r);
  return { k: 'A', c: apply(Mo, cx, cy, z), u: applyDir(Mo, R, 0, 0), v: applyDir(Mo, 0, R, 0), t0: a0, t1: a0 + th, bulge: true };
}
function reverseCurve(c) {
  if (c.k === 'L') return { k: 'L', a: c.b, b: c.a };
  if (c.k === 'A') return { ...c, t0: c.t1, t1: c.t0 };
  if (c.k === 'N') { const s = c.a + c.b; return { ...c, U: c.U.map(u => s - u).reverse(), P: c.P.slice().reverse(), W: c.W ? c.W.slice().reverse() : null }; }
  if (c.k === 'F') { const f = c.f, d = c.d, s = c.a + c.b; return { ...c, f: (t) => f(s - t), d: (t) => V.mul(d(s - t), -1) }; }
  return c;
}
// Orders and orients edge curves head to tail (hatch edge loops written in any order).
function chain(curves) {
  if (curves.length < 2) return curves;
  const rest = curves.slice(1), out = [curves[0]];
  let ext = 0; for (const c of curves) { const p = startPoint(c); ext = Math.max(ext, Math.abs(p[0]), Math.abs(p[1])); }
  const tol = Math.max(1e-9, ext * 1e-9);
  // first curve: orient so that its end meets another curve
  const near = (a, b) => V.len(V.sub(a, b));
  {
    const e0 = endPoint(out[0]), s0 = startPoint(out[0]);
    const bestEnd = Math.min(...rest.map(c => Math.min(near(e0, startPoint(c)), near(e0, endPoint(c)))));
    const bestStart = Math.min(...rest.map(c => Math.min(near(s0, startPoint(c)), near(s0, endPoint(c)))));
    if (bestStart < bestEnd - tol) out[0] = reverseCurve(out[0]);
  }
  while (rest.length) {
    const e = endPoint(out[out.length - 1]);
    let bi = 0, bd = Infinity, rev = false;
    rest.forEach((c, i) => { const d1 = near(e, startPoint(c)), d2 = near(e, endPoint(c)); if (d1 < bd) { bd = d1; bi = i; rev = false; } if (d2 < bd) { bd = d2; bi = i; rev = true; } });
    const c = rest.splice(bi, 1)[0];
    out.push(rev ? reverseCurve(c) : c);
  }
  return out;
}

// Cubic interpolation through fit points with its derivative (the same curve as spline.js interpolateFitSpline,
// open splines only): returns an F curve, or null.
function fitSplineCurve(e) {
  const P = e.fitPoints.map(p => [p.x, p.y, p.z || 0]);
  const n = P.length;
  if (n < 2 || (e.flag & 4)) return null;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const kp = e.knotParameterization | 0;
  const step = (a, b) => { const d = dist(a, b); return (kp === 1 ? Math.sqrt(d) : kp === 2 ? 1 : d) || 1e-9; };
  const t = [0]; for (let i = 1; i < n; i++) t.push(t[i - 1] + step(P[i - 1], P[i]));
  let L = 0; for (let i = 1; i < n; i++) L += dist(P[i - 1], P[i]);
  const T = t[n - 1] || 1;
  const tan = (v) => { if (!v) return null; const l = Math.hypot(v.x, v.y, v.z || 0); return l > 1e-12 ? [v.x / l, v.y / l, (v.z || 0) / l] : null; };
  const t0 = tan(e.startTangent), t1 = tan(e.endTangent);
  if (n === 2 && !t0) return null;
  const sp = [0, 1, 2].map(k => cubic(t, P.map(p => p[k]), t0 ? t0[k] * L / T : null, t1 ? t1[k] * L / T : null));
  return { k: 'F', f: (x) => sp.map(s => s.f(x)), d: (x) => sp.map(s => s.d(x)), a: 0, b: T };
}
function cubic(x, y, d0, dn) {
  const n = x.length - 1;
  const h = []; for (let i = 0; i < n; i++) h.push(x[i + 1] - x[i] || 1e-12);
  const a = new Float64Array(n + 1), b = new Float64Array(n + 1), c = new Float64Array(n + 1), r = new Float64Array(n + 1);
  if (d0 == null) { b[0] = 1; } else { b[0] = 2 * h[0]; c[0] = h[0]; r[0] = 6 * ((y[1] - y[0]) / h[0] - d0); }
  for (let i = 1; i < n; i++) { a[i] = h[i - 1]; b[i] = 2 * (h[i - 1] + h[i]); c[i] = h[i]; r[i] = 6 * ((y[i + 1] - y[i]) / h[i] - (y[i] - y[i - 1]) / h[i - 1]); }
  if (dn == null) { b[n] = 1; } else { a[n] = h[n - 1]; b[n] = 2 * h[n - 1]; r[n] = 6 * (dn - (y[n] - y[n - 1]) / h[n - 1]); }
  for (let i = 1; i <= n; i++) { const m = a[i] / b[i - 1]; b[i] -= m * c[i - 1]; r[i] -= m * r[i - 1]; }
  const M = new Float64Array(n + 1);
  M[n] = r[n] / b[n];
  for (let i = n - 1; i >= 0; i--) M[i] = (r[i] - c[i] * M[i + 1]) / b[i];
  const seg = (xx) => { let i = 0; while (i < n - 1 && xx > x[i + 1]) i++; return i; };
  return {
    f: (xx) => { const i = seg(xx), hi = h[i], A = (x[i + 1] - xx) / hi, B = (xx - x[i]) / hi; return A * y[i] + B * y[i + 1] + ((A * A * A - A) * M[i] + (B * B * B - B) * M[i + 1]) * hi * hi / 6; },
    d: (xx) => { const i = seg(xx), hi = h[i], A = (x[i + 1] - xx) / hi, B = (xx - x[i]) / hi; return (y[i + 1] - y[i]) / hi + ((-3 * A * A + 1) * M[i] + (3 * B * B - 1) * M[i + 1]) * hi / 6; },
  };
}

function polyCurves(verts, closed, Mo, z, bulgeOf) {
  const out = [];
  const n = verts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = verts[i], b = verts[(i + 1) % n];
    if (i === n - 1 && Math.hypot(a.x - b.x, a.y - b.y) < 1e-15) continue;
    const c = bulgeCurve(Mo, a.x, a.y, b.x, b.y, bulgeOf(a), z);
    if (c) out.push(c);
  }
  return out;
}
const sumLen = (cs) => { let v = 0, exact = true, err = 0; for (const c of cs) { const l = curveLength(c); v += l.value; if (!l.exact) { exact = false; err += l.err; } } return { value: v, exact, err }; };

// Hatch boundary loops as exact curves in OCS -> world.
export function hatchLoops(e, Mo, z) {
  const loops = [];
  for (const bp of e.boundaryPaths || []) {
    let cs = [], exact = true;
    if (bp.vertices) {
      const vs = bp.vertices; if (vs.length < 2) continue;
      cs = polyCurves(vs, true, Mo, z, (a) => (bp.hasBulge ? a.bulge || 0 : 0));
    } else if (bp.edges) {
      for (const ed of bp.edges) {
        const ccw = !(ed.isCCW === false || ed.isCCW === 0);
        if (ed.type === 1) cs.push({ k: 'L', a: apply(Mo, ed.start.x, ed.start.y, z), b: apply(Mo, ed.end.x, ed.end.y, z) });
        else if (ed.type === 2) {
          let a, b;
          if (ccw) { a = ed.startAngle; b = ed.endAngle; while (b <= a) b += TAU; } else { a = TAU - ed.startAngle; b = TAU - ed.endAngle; while (b >= a) b -= TAU; }
          if (!(isFinite(a) && isFinite(b))) continue;
          const R = ed.radius;
          cs.push({ k: 'A', c: apply(Mo, ed.center.x, ed.center.y, z), u: applyDir(Mo, R, 0, 0), v: applyDir(Mo, 0, R, 0), t0: a, t1: b });
        } else if (ed.type === 3) {
          let s = ed.startAngle, t = ed.endAngle;
          if (!ccw) { const s2 = TAU - t, t2 = TAU - s; s = s2; t = t2; }
          while (t <= s) t += TAU;
          const ratio = ed.lengthOfMinorAxis, mx = ed.end.x, my = ed.end.y;
          const par = (x) => Math.atan2(Math.sin(x) / (ratio || 1), Math.cos(x));
          let ps = par(s), pt = par(t); while (pt <= ps) pt += TAU;
          if (Math.abs((t - s) - TAU) < 1e-9) pt = ps + TAU;
          const c = { k: 'A', c: apply(Mo, ed.center.x, ed.center.y, z), u: applyDir(Mo, mx, my, 0), v: applyDir(Mo, -my * ratio, mx * ratio, 0), t0: ccw ? ps : pt, t1: ccw ? pt : ps };
          cs.push(c);
        } else if (ed.type === 4) {
          const cps = ed.controlPoints || [];
          if (cps.length >= 2) cs.push(mapCurve(makeNurbs(ed.degree || 3, ed.knots || [], cps.map(p => [p.x, p.y, z]), cps.map(p => p.weight ?? 1)), Mo));
          else if (ed.fitDatum && ed.fitDatum.length >= 2) { exact = false; for (let i = 1; i < ed.fitDatum.length; i++) cs.push({ k: 'L', a: apply(Mo, ed.fitDatum[i - 1].x, ed.fitDatum[i - 1].y, z), b: apply(Mo, ed.fitDatum[i].x, ed.fitDatum[i].y, z) }); }
        }
      }
      cs = chain(cs);
    }
    if (cs.length) loops.push({ curves: cs, flag: bp.boundaryPathTypeFlag | 0, exact });
  }
  return loops;
}
// Does a chain of curves cross or touch itself? (AutoCAD 2010 and later show no area for such outlines.) Curves that
// follow each other may only meet at their shared end; any other common point counts, and so do overlapping
// straight pieces. closed: the last curve meets the first.
export function selfIntersects(curves, closed) {
  const cs = curves.filter(c => !(c.k === 'L' && V.len(V.sub(c.a, c.b)) === 0));
  const n = cs.length;
  if (n < 2) return false;
  const a = chainArea(cs), nrm = a.normal;
  const ex = Math.abs(nrm[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1];
  const fx = vnorm(vcross(ex, nrm)), fy = vcross(nrm, fx);
  const F = [fx[0], fy[0], 0, fx[1], fy[1], 0, fx[2], fy[2], 0, 0, 0, 0];
  const c2 = cs.map(c => mapCurve(c, F));
  let size = 0;
  const boxes = c2.map(c => {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    const S = c.k === 'L' ? [[0, ...c.a], [1, ...c.b]] : sampleCurveQ(c);
    for (const q of S) { b[0] = Math.min(b[0], q[1]); b[1] = Math.min(b[1], q[2]); b[2] = Math.max(b[2], q[1]); b[3] = Math.max(b[3], q[2]); }
    size = Math.max(size, Math.abs(b[0]), Math.abs(b[1]), Math.abs(b[2]), Math.abs(b[3]), b[2] - b[0], b[3] - b[1]);
    return b;
  });
  const tol = Math.max(1e-12, size * 1e-9);
  // an open outline drawn back to its start point is a ring: its last and first sides meet there, which is not a
  // crossing (AutoCAD gives such a polyline its area)
  if (!closed) { const e = endPoint(c2[n - 1]), s0 = startPoint(c2[0]); if (Math.hypot(e[0] - s0[0], e[1] - s0[1]) <= tol * 10) closed = true; }
  const order = boxes.map((b, i) => i).sort((i, j) => boxes[i][0] - boxes[j][0]);
  for (let ii = 0; ii < n; ii++) {
    const i = order[ii], bi = boxes[i];
    for (let jj = ii + 1; jj < n; jj++) {
      const j = order[jj], bj = boxes[j];
      if (bj[0] > bi[2] + tol) break;
      if (bj[1] > bi[3] + tol || bj[3] < bi[1] - tol) continue;
      const lo = Math.min(i, j), hi = Math.max(i, j);
      const adj = hi === lo + 1 || (closed && lo === 0 && hi === n - 1);
      const A = c2[lo], B = c2[hi];
      if (A.k === 'L' && B.k === 'L' && collinearOverlap(A, B, tol)) return true;
      if (A.k === 'A' && B.k === 'A' && arcOverlap(A, B, tol)) return true;
      let xs; try { xs = intersect(A, B); } catch (e) { xs = []; }
      // shared ends: the end of lo meets the start of hi, and (closing) the end of the last meets the start of the first
      const shared = [];
      if (hi === lo + 1) shared.push(endPoint(A));
      if (closed && lo === 0 && hi === n - 1) shared.push(startPoint(A));
      for (const r of xs) {
        if (adj && shared.some(sh => Math.hypot(r.p[0] - sh[0], r.p[1] - sh[1]) <= tol * 10)) continue;
        return true;
      }
    }
  }
  return false;
}
function sampleCurveQ(c) { const out = []; const [a, b] = range(c); for (let i = 0; i <= 16; i++) { const p = pointAt(c, a + (b - a) * i / 16); out.push([0, p[0], p[1]]); } if (c.k === 'N') for (const q of c.P) out.push([0, q[0], q[1]]); return out; }
// Two arcs of the same circle that share more than a point (an outline running back along its own arc).
function arcOverlap(A, B, tol) {
  const r = Math.hypot(A.u[0], A.u[1]);
  const circ = (c) => Math.abs(Math.hypot(c.u[0], c.u[1]) - Math.hypot(c.v[0], c.v[1])) <= tol && Math.abs(c.u[0] * c.v[0] + c.u[1] * c.v[1]) <= tol * r;
  if (!(r > 0) || !circ(A) || !circ(B) || Math.hypot(A.c[0] - B.c[0], A.c[1] - B.c[1]) > tol || Math.abs(Math.hypot(B.u[0], B.u[1]) - r) > tol) return false;
  // the angles each arc covers, as increasing intervals
  const span = (c) => { const s = Math.sign(c.u[0] * c.v[1] - c.u[1] * c.v[0]) || 1, b = Math.atan2(c.u[1], c.u[0]); const a0 = b + s * c.t0, a1 = b + s * c.t1; return a0 <= a1 ? [a0, a1] : [a1, a0]; };
  const [p0, p1] = span(A), [q0, q1] = span(B);
  let best = 0;
  for (let k = -2; k <= 2; k++) best = Math.max(best, Math.min(p1, q1 + k * TAU) - Math.max(p0, q0 + k * TAU));
  return best * r > tol * 10;
}
function collinearOverlap(A, B, tol) {
  const d = [A.b[0] - A.a[0], A.b[1] - A.a[1]], L = Math.hypot(d[0], d[1]);
  if (!(L > 0)) return false;
  const u = [d[0] / L, d[1] / L];
  const off = (p) => Math.abs((p[0] - A.a[0]) * u[1] - (p[1] - A.a[1]) * u[0]);
  if (off(B.a) > tol || off(B.b) > tol) return false;
  const s = (p) => (p[0] - A.a[0]) * u[0] + (p[1] - A.a[1]) * u[1];
  const b0 = Math.min(s(B.a), s(B.b)), b1 = Math.max(s(B.a), s(B.b));
  return Math.min(L, b1) - Math.max(0, b0) > tol * 10; // they share more than a point
}

// Hatch area as AutoCAD's Area property: the loops taking part in the fill (hatch style: 0 Normal = every loop,
// 1 Outer = external and outermost loops, 2 Ignore = external loops), each counted + or - by how many other counted
// loops enclose it (odd parity: islands are subtracted, islands in islands added back).
export function hatchArea(e, loops) {
  const style = e.hatchStyle | 0;
  const mask = style === 1 ? 17 : style === 2 ? 1 : 0;
  let use = loops;
  if (mask) { const sel = loops.filter(l => l.flag & mask); if (sel.length) use = sel; }
  const info = use.map(l => {
    const a = chainArea(l.curves);
    const n = a.normal;
    // plane frame for containment tests
    const ex = Math.abs(n[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1];
    const fx = vnorm(vcross(ex, n)), fy = vcross(n, fx);
    return { l, a, fx, fy };
  });
  if (!info.length) return { value: 0, exact: true, err: 0, perimeter: 0 };
  if (use.some(l => selfIntersects(l.curves, true))) return { value: null, exact: true, err: 0, perimeter: null, selfIntersecting: true, loops: use.length };
  const { fx, fy } = info[0];
  const to2 = (p) => [V.dot(p, fx), V.dot(p, fy)];
  const polys = info.map(x => polygonOf(x.l.curves.map(c => mapCurve(c, [fx[0], fy[0], 0, fx[1], fy[1], 0, fx[2], fy[2], 0, 0, 0, 0])), 12));
  let value = 0, err = 0, exact = true, perimeter = 0;
  const pb = polys.map(P => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const q of P) { if (q[0] < b[0]) b[0] = q[0]; if (q[1] < b[1]) b[1] = q[1]; if (q[0] > b[2]) b[2] = q[0]; if (q[1] > b[3]) b[3] = q[1]; } return b; });
  // Test points of each loop, exact ones first: ends and middles of straight sides lie exactly on the loop (and
  // exactly on a side another loop shares), points on curved sides come next.
  const diag = Math.hypot(...[0, 1].map(k => Math.max(...pb.map(b => b[k + 2])) - Math.min(...pb.map(b => b[k])))) || 1;
  const testPts = info.map(x => {
    const lin = [], cur = [];
    for (const c of x.l.curves) {
      const [r0, r1] = range(c);
      const ps = [pointAt(c, r0), pointAt(c, (r0 + r1) / 2), pointAt(c, r0 + (r1 - r0) / 3)].map(to2);
      (c.k === 'L' ? lin : cur).push(...ps);
    }
    return [lin, cur];
  });
  // Is loop i inside loop j? Loops of a hatch do not cross, so the first test point clearly inside or clearly
  // outside j decides; points on j's outline (a shared side) say nothing. A point in the middle of a side that
  // lies on another loop's side used to count as inside or outside by chance.
  const inside = (i, j) => {
    const P = polys[j], b = pb[j];
    for (const [pts, eps] of [[testPts[i][0], 1e-9 * diag], [testPts[i][1], 1e-4 * diag]]) {
      for (const q of pts) {
        if (q[0] < b[0] - eps || q[0] > b[2] + eps || q[1] < b[1] - eps || q[1] > b[3] + eps) return false;
        if (distToPoly(P, q[0], q[1]) <= eps) continue;
        return pointInPoly(P, q[0], q[1]);
      }
    }
    // every test point is on j's outline: the same loop twice (counted as nested, so the two cancel)
    return i > j;
  };
  info.forEach((x, i) => {
    let depth = 0;
    polys.forEach((P, j) => { if (j !== i && inside(i, j)) depth++; });
    value += (depth % 2 ? -1 : 1) * x.a.value;
    if (!x.a.exact || !x.l.exact) exact = false;
    err += x.a.err || 0;
    const L = sumLen(x.l.curves); perimeter += L.value; if (!L.exact) exact = false;
  });
  return { value: Math.abs(value), exact, err, perimeter, loops: info.length };
}

// Main entry. M: block transform of the entity's place (world or paper coordinates). Returns
// { curves, loops (closed outlines for area tests), nodes, ins, geom, exact, note, noSnap, infinite }.
export function entityGeometry(e, M, ctx = {}) {
  const g = { curves: [], loops: null, nodes: [], ins: [], geom: {}, exact: true, note: null };
  const lite = !!ctx.lite; // curves and points only (hit tests, snaps): lengths and areas are left out
  const t = e.type;
  const Mo = () => mmul(M, ocsMatrix(e.extrusionDirection));
  try {
    switch (t) {
      case 'LINE': {
        const a = applyP(M, e.startPoint), b = applyP(M, e.endPoint);
        g.curves.push({ k: 'L', a, b });
        const d = V.sub(b, a);
        g.geom = { length: V.len(d), start: a, end: b, delta: d, angleDeg: normDeg(deg(Math.atan2(d[1], d[0]))) };
        break;
      }
      case 'XLINE': case 'RAY': {
        const p = applyP(M, e.firstPoint), d = applyDir(M, e.unitDirection.x, e.unitDirection.y, e.unitDirection.z || 0);
        g.infinite = { p, d, ray: t === 'RAY' };
        g.geom = { start: p, direction: d, angleDeg: normDeg(deg(Math.atan2(d[1], d[0]))), length: Infinity };
        g.ins.push(p);
        break;
      }
      case 'CIRCLE': case 'ARC': {
        const m = Mo();
        const c = apply(m, e.center.x, e.center.y, e.center.z || 0), R = e.radius;
        let a0 = 0, a1 = TAU;
        if (t === 'ARC') { a0 = e.startAngle; a1 = e.endAngle; if (!(Math.abs(a0) <= 1e3 && Math.abs(a1) <= 1e3)) { a0 %= TAU; a1 %= TAU; } while (a1 <= a0) a1 += TAU; }
        const cv = { k: 'A', c, u: applyDir(m, R, 0, 0), v: applyDir(m, 0, R, 0), t0: a0, t1: a1 };
        g.curves.push(cv);
        if (t === 'CIRCLE') g.loops = [[cv]];
        if (lite) { g.geom = { closed: t === 'CIRCLE', area: t === 'CIRCLE' ? Math.PI * V.len(V.cross(cv.u, cv.v)) : null }; break; }
        const L = curveLength(cv);
        const circ = isCircle(cv);
        const ar = chainArea([cv]);
        if (circ) {
          const r = V.len(cv.u);
          g.geom = { center: c, radius: r, diameter: 2 * r, length: L.value };
          if (t === 'CIRCLE') { g.geom.area = Math.PI * r * r; g.geom.perimeter = L.value; g.geom.closed = true; }
        } else {
          const pa = principal(cv);
          g.geom = { center: c, majorRadius: pa.a, minorRadius: pa.b, length: L.value };
          g.note = 'This ' + (t === 'CIRCLE' ? 'circle' : 'arc') + ' is in a block stretched more one way than the other, so it is really an ellipse.';
          if (t === 'CIRCLE') { g.geom.area = Math.PI * V.len(V.cross(cv.u, cv.v)); g.geom.perimeter = L.value; g.geom.closed = true; }
        }
        if (t === 'ARC') {
          const s = pointAt(cv, a1 >= a0 ? a0 : a1), en = pointAt(cv, a1 >= a0 ? a1 : a0);
          const n = V.cross(cv.u, cv.v);
          let sp = s, ep = en;
          if (n[2] < 0) { sp = en; ep = s; } // mirrored: the arc runs the other way round in the world
          g.geom.start = sp; g.geom.end = ep;
          if (circ) {
            g.geom.startAngleDeg = normDeg(deg(Math.atan2(sp[1] - c[1], sp[0] - c[0])));
            g.geom.endAngleDeg = normDeg(deg(Math.atan2(ep[1] - c[1], ep[0] - c[0])));
          }
          g.geom.totalAngleDeg = deg(Math.abs(a1 - a0));
          g.geom.area = ar.value; // closed by the chord, as AutoCAD's arc Area
          g.geom.closed = false;
        }
        if (!L.exact) { g.exact = false; g.err = L.err; }
        break;
      }
      case 'ELLIPSE': {
        const c = applyP(M, e.center);
        const maj = P3(e.majorAxisEndPoint);
        const N = e.extrusionDirection ? vnorm([e.extrusionDirection.x, e.extrusionDirection.y, e.extrusionDirection.z]) : [0, 0, 1];
        const mn = vcross(N, maj).map(x => x * e.axisRatio);
        let a0 = e.startAngle || 0, a1 = e.endAngle; if (a1 == null) a1 = TAU;
        while (a1 <= a0 + 1e-12) a1 += TAU;
        const full = Math.abs(a1 - a0 - TAU) < 1e-9;
        if (full) a1 = a0 + TAU;
        const cv = { k: 'A', c, u: applyDir(M, ...maj), v: applyDir(M, ...mn), t0: a0, t1: a1 };
        g.curves.push(cv);
        if (lite) { if (full) g.loops = [[cv]]; g.geom = { closed: full, area: full ? Math.PI * V.len(V.cross(cv.u, cv.v)) : null }; break; }
        const L = curveLength(cv), pa = principal(cv), ar = chainArea([cv]);
        if (full) g.loops = [[cv]];
        g.geom = { center: c, majorRadius: pa.a, minorRadius: pa.b, radiusRatio: pa.b / pa.a, length: L.value, area: full ? Math.PI * V.len(V.cross(cv.u, cv.v)) : ar.value, closed: full };
        if (full) g.geom.perimeter = L.value;
        else { g.geom.start = pointAt(cv, a0); g.geom.end = pointAt(cv, a1); g.geom.startAngleDeg = deg(a0); g.geom.endAngleDeg = deg(a1); g.geom.totalAngleDeg = deg(a1 - a0); }
        if (!L.exact) { g.exact = false; g.err = L.err; }
        break;
      }
      case 'LWPOLYLINE': case 'POLYLINE2D': {
        const flag = e.flag || 0;
        if (t === 'POLYLINE2D' && (flag & 64 || flag & 16)) { meshEdges(e, M, g); break; }
        const m = Mo();
        let verts = e.vertices || [];
        if (t === 'POLYLINE2D' && (flag & 4)) verts = verts.filter(v => !(v.flag & 16));
        // LWPOLYLINE: bit 512 is closed; bit 1 only says an extrusion is stored (LibreDWG gives DXF files the same bits)
        const closed = t === 'LWPOLYLINE' ? !!(flag & 0x200) : !!(flag & 1);
        const z = e.elevation || (t === 'POLYLINE2D' && verts[0] && verts[0].z) || 0;
        polyInto(g, verts, closed, m, z, (a) => a.bulge || 0, lite);
        if (verts.some(v => (v.startWidth || 0) > 0 || (v.endWidth || 0) > 0) || e.constantWidth > 0) g.note = 'Measured along the centre line of the wide polyline.';
        if (t === 'POLYLINE2D' && (flag & 4)) g.note = 'Spline-fit polyline: measured along its stored fitted points.';
        break;
      }
      case 'POLYLINE3D': {
        const flag = e.flag || 0;
        let verts = e.vertices || [];
        if (flag & 4) verts = verts.filter(v => !(v.flag & 16));
        const pts = verts.map(v => apply(M, v.x, v.y, v.z || 0));
        for (let i = 1; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i - 1], b: pts[i] });
        if (flag & 1 && pts.length > 2) g.curves.push({ k: 'L', a: pts[pts.length - 1], b: pts[0] });
        const L = sumLen(g.curves);
        g.geom = { length: L.value, closed: !!(flag & 1), vertices: pts };
        if (pts.length > 2) { const a = chainArea(g.curves); g.geom.area = a.value; if (flag & 1) g.loops = [g.curves]; }
        break;
      }
      case 'SPLINE': {
        let cv = null;
        if (e.controlPoints && e.controlPoints.length >= 2) cv = mapCurve(makeNurbs(e.degree || 3, e.knots || [], e.controlPoints, e.weights), M);
        else if (e.fitPoints && e.fitPoints.length >= 2) {
          cv = fitSplineCurve(e);
          if (cv) cv = mapCurve(cv, M);
          else {
            const pts = interpolateFitSpline(e, 1e-7).map(q => apply(M, q[0], q[1], q[2] || 0));
            for (let i = 1; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i - 1], b: pts[i] });
          }
          g.exact = false;
          g.note = 'This spline is stored as points it passes through; its shape is rebuilt the way AutoCAD builds it, so measurements are very close but not guaranteed exact.';
        }
        if (cv) g.curves.push(cv);
        if (!g.curves.length) break;
        if (lite) {
          const cl = !!(e.flag & 4) || V.len(V.sub(startPoint(g.curves[0]), endPoint(g.curves[g.curves.length - 1]))) <= 1e-10 * (1 + V.len(startPoint(g.curves[0])));
          if (cl) g.loops = [g.curves];
          g.geom = { closed: cl }; g.exact = false; g.lazy = true;
          break;
        }
        const L = sumLen(g.curves);
        const closed = !!(e.flag & 4) || (g.curves.length && V.len(V.sub(startPoint(g.curves[0]), endPoint(g.curves[g.curves.length - 1]))) <= 1e-10 * (1 + V.len(startPoint(g.curves[0]))));
        g.geom = { length: L.value, closed, degree: e.degree, controlPoints: (e.controlPoints || []).length, fitPoints: (e.fitPoints || []).length, start: startPoint(g.curves[0]), end: endPoint(g.curves[g.curves.length - 1]) };
        const a = chainArea(g.curves);
        g.geom.area = a.value;
        if (closed) { g.loops = [g.curves]; g.geom.perimeter = L.value; }
        if (selfIntersects(g.curves, closed)) { g.geom.area = null; g.note = 'No area: the outline crosses or touches itself (AutoCAD shows no area for it either).'; }
        g.exact = false; g.err = L.err + (a.err || 0);
        break;
      }
      case 'HATCH': {
        const loops = hatchLoops(e, Mo(), e.elevation || 0);
        g.loops = loops.map(l => l.curves);
        for (const l of loops) g.curves.push(...l.curves);
        g.noSnap = true; // AutoCAD ignores hatches for object snaps (OSNAPHATCH = 0)
        if (lite) { g.geom = { closed: true, loops: loops.length }; g.lazy = true; break; }
        const A = hatchArea(e, loops);
        g.geom = { area: A.value, perimeter: A.perimeter, loops: loops.length, pattern: e.patternName || null, closed: true };
        if (A.selfIntersecting) g.note = 'No area: a boundary of this hatch crosses or touches itself (AutoCAD shows no area for it either).';
        if (!A.exact) { g.exact = false; g.err = A.err; }
        break;
      }
      case 'SOLID': case 'TRACE': case '3DFACE': {
        const m = t === '3DFACE' ? M : Mo();
        const cs = t === '3DFACE' ? [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3] : [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3];
        let pts = cs.map(q => apply(m, q.x, q.y, q.z || 0));
        if (V.len(V.sub(pts[2], pts[3])) === 0) pts = pts.slice(0, 3);
        for (let i = 0; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i], b: pts[(i + 1) % pts.length] });
        g.loops = [g.curves];
        const a = chainArea(g.curves);
        let area = a.value;
        if (pts.length === 4) { // not flat: the two triangles
          const n = a.normal, off = Math.abs(V.dot(V.sub(pts[3], pts[0]), n));
          if (off > 1e-9 * (1 + V.len(V.sub(pts[2], pts[0])))) area = V.len(V.cross(V.sub(pts[1], pts[0]), V.sub(pts[2], pts[0]))) / 2 + V.len(V.cross(V.sub(pts[2], pts[0]), V.sub(pts[3], pts[0]))) / 2;
        }
        g.geom = { area, perimeter: sumLen(g.curves).value, vertices: pts, closed: true };
        g.note = 'Area computed by this tool; AutoCAD does not report an area for this kind of object.';
        break;
      }
      case 'POINT': { const p = applyP(M, e.position); g.nodes.push(p); g.geom = { position: p }; break; }
      case 'TEXT': case 'ATTRIB': case 'ATTDEF': {
        // ATTRIB / ATTDEF keep their text fields in e.text (libredwg-web), TEXT in the entity itself
        const tb = t !== 'TEXT' && e.text && typeof e.text === 'object' ? { ...e.text, extrusionDirection: e.text.extrusionDirection || e.extrusionDirection } : e;
        const m = mmul(M, ocsMatrix(tb.extrusionDirection)), z = tb.elevation || 0;
        const al = (tb.halign | 0) !== 0 || (tb.valign | 0) !== 0;
        const src = al && tb.endPoint ? tb.endPoint : tb.startPoint;
        if (!src) break;
        const p = apply(m, src.x, src.y, z);
        g.ins.push(p);
        const isM = t === 'ATTRIB' && e.mtextFlag && e.mtext && e.mtext.text;
        const raw = isM ? e.mtext.text : (t === 'ATTDEF' ? e.tag : tb.text);
        const s = isM ? plainMText(raw) : decodeTextCodes(typeof raw === 'string' ? raw : '').map(r => r.text).join('');
        const r = tb.rotation || 0, xd = applyDir(m, Math.cos(r), Math.sin(r), 0);
        g.geom = { text: s, insertPoint: p, height: (tb.textHeight || 0) * scaleOfDir(m, -Math.sin(r), Math.cos(r)), rotationDeg: normDeg(deg(Math.atan2(xd[1], xd[0]))) };
        if (t !== 'TEXT') { g.geom.tag = e.tag || tb.tag || null; }
        break;
      }
      case 'MTEXT': {
        const p = applyP(M, e.insertionPoint);
        g.ins.push(p);
        g.geom = { text: plainMText(e.text || ''), insertPoint: p, height: e.textHeight };
        break;
      }
      case 'INSERT': {
        const m = Mo();
        const p = apply(m, e.insertionPoint.x, e.insertionPoint.y, e.insertionPoint.z || 0);
        g.ins.push(p);
        g.geom = { name: e.name, insertPoint: p, scale: { x: e.xScale || 1, y: e.yScale || 1, z: e.zScale || 1 }, rotationDeg: normDeg(deg(e.rotation || 0)) };
        if ((e.rowCount || 1) > 1 || (e.columnCount || 1) > 1) g.geom.array = { rows: e.rowCount || 1, columns: e.columnCount || 1, rowSpacing: e.rowSpacing || 0, columnSpacing: e.columnSpacing || 0 };
        break;
      }
      case 'DIMENSION': {
        const d = dimensionMeasure(e, M);
        g.nodes.push(...d.points);
        g.geom = { dimType: d.kind, measurement: d.stored, measured: d.value, text: e.text || null, points: d.points };
        if (d.kind === 'angular' || d.kind === 'angular3') g.geom.angleDeg = d.value != null ? deg(d.value) : null;
        else g.geom.length = d.value;
        if (d.value == null) { g.exact = false; g.note = 'The measurement of this kind of dimension could not be checked.'; }
        break;
      }
      case 'LEADER': {
        const pts = (e.vertices || []).map(v => applyP(M, v));
        for (let i = 1; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i - 1], b: pts[i] });
        g.geom = { vertices: pts, length: sumLen(g.curves).value };
        break;
      }
      case 'MULTILEADER': {
        for (const sec of e.leaderSections || []) {
          const last = sec.lastLeaderLinePoint ? applyP(M, sec.lastLeaderLinePoint) : null;
          for (const ll of sec.leaderLines || []) {
            const pts = (ll.vertices || []).map(v => applyP(M, v)); if (last) pts.push(last);
            for (let i = 1; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i - 1], b: pts[i] });
          }
        }
        if (e.textAnchor) g.ins.push(applyP(M, e.textAnchor));
        g.geom = { text: e.textContent ? plainMText(e.textContent) : null, length: sumLen(g.curves).value };
        break;
      }
      case 'MLINE': {
        const vs = e.vertices || [];
        const nl = e.numberOfLines || (vs[0] && vs[0].lines ? vs[0].lines.length : 0);
        for (let k = 0; k < nl; k++) {
          const pts = vs.map(v => { const ln = v.lines && v.lines[k]; const off = ln && ln.segmentParams && ln.segmentParams.length ? ln.segmentParams[0] : 0; return apply(M, v.vertex.x + v.miterDirection.x * off, v.vertex.y + v.miterDirection.y * off, (v.vertex.z || 0) + (v.miterDirection.z || 0) * off); });
          for (let i = 1; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i - 1], b: pts[i] });
          if (e.flags & 2 && pts.length > 2) g.curves.push({ k: 'L', a: pts[pts.length - 1], b: pts[0] });
        }
        const axis = vs.map(v => applyP(M, v.vertex));
        let L = 0; for (let i = 1; i < axis.length; i++) L += V.len(V.sub(axis[i], axis[i - 1]));
        g.geom = { length: L, vertices: axis, lines: nl };
        break;
      }
      case 'WIPEOUT': case 'IMAGE': {
        const u = P3(e.uPixel), v = P3(e.vPixel), o = P3(e.position);
        let q;
        if (t === 'IMAGE') { const W = (e.imageSize && e.imageSize.x) || 1, Hh = (e.imageSize && e.imageSize.y) || 1; q = [[0, 0], [W, 0], [W, Hh], [0, Hh]]; }
        else {
          const hgt = (e.imageSize && e.imageSize.y) || 1;
          let pts = e.clippingBoundaryPath || [];
          if (e.clippingBoundaryType === 1 && pts.length === 2) { const [a, b] = pts; pts = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }]; }
          q = pts.map(p => [p.x + 0.5, hgt - p.y - 0.5]);
        }
        const pts = q.map(([x, y]) => apply(M, o[0] + u[0] * x + v[0] * y, o[1] + u[1] * x + v[1] * y, o[2] + u[2] * x + v[2] * y));
        for (let i = 0; i < pts.length; i++) g.curves.push({ k: 'L', a: pts[i], b: pts[(i + 1) % pts.length] });
        if (pts.length >= 3) { g.loops = [g.curves]; g.geom = { area: chainArea(g.curves).value, perimeter: sumLen(g.curves).value, vertices: pts, closed: true }; }
        break;
      }
      case 'OLE2FRAME': {
        const a = e.leftUpPoint, b = e.rightDownPoint;
        if (!a || !b) break;
        const pts = [[a.x, a.y], [b.x, a.y], [b.x, b.y], [a.x, b.y]].map(([x, y]) => apply(M, x, y, a.z || 0));
        for (let i = 0; i < 4; i++) g.curves.push({ k: 'L', a: pts[i], b: pts[(i + 1) % 4] });
        g.geom = { vertices: pts, area: chainArea(g.curves).value };
        break;
      }
      case 'ACAD_TABLE': case 'TABLE': {
        if (e.startPoint) { const p = applyP(M, e.startPoint); g.ins.push(p); g.geom = { insertPoint: p, rows: e.numRows || e.rowCount || null, columns: e.numCols || e.columnCount || null }; }
        break;
      }
      case 'MESH': {
        g.geom = {}; g.note = 'Mesh: edges only.';
        break;
      }
      case 'REGION': case '3DSOLID': case 'BODY': {
        g.exact = false; g.geom = { area: null };
        g.note = ctx.acisNote || 'Area of 3D solids and regions is not available yet.';
        break;
      }
      default: break;
    }
  } catch (err) { g.exact = false; g.note = 'Geometry could not be read: ' + err.message; }
  return g;
}
function scaleOfDir(m, x, y) { const d = applyDir(m, x, y, 0); return Math.hypot(d[0], d[1], d[2]); }
function plainMText(s) {
  try { return parseMText(s).map(p => p.items.map(it => it.text || (it.stack ? it.stack.a + '/' + it.stack.b : '')).join('')).join('\n'); } catch (e) { return String(s); }
}
function polyInto(g, verts, closed, m, z, bulgeOf, lite) {
  if (!verts.length) return;
  g.curves = polyCurves(verts, closed, m, z, bulgeOf);
  const pts = verts.map(v => apply(m, v.x, v.y, z));
  if (verts.length === 1) g.nodes.push(pts[0]);
  g.polyline = true;
  const n = pts.length;
  // drawn closed by its last point on its first: an outline too (for "area at a point")
  const shut = closed || (n > 2 && V.len(V.sub(pts[0], pts[n - 1])) <= 1e-9 * (1 + V.len(pts[0])));
  if (shut && g.curves.length) g.loops = [g.curves];
  if (lite) { g.geom = { closed, vertices: pts }; g.lazy = true; return; }
  const L = sumLen(g.curves);
  // an open polyline's area is taken as if closed with a straight line; its perimeter leaves that line out (AutoCAD)
  g.geom = { length: L.value, perimeter: L.value, closed, vertices: pts };
  if (g.curves.length) {
    const a = chainArea(g.curves);
    g.geom.area = a.value;
    if (g.curves.length > 1 && selfIntersects(g.curves, closed)) { g.geom.area = null; g.note = 'No area: the outline crosses or touches itself (AutoCAD shows no area for it either).'; }
  }
  if (!L.exact) { g.exact = false; g.err = L.err; }
}
function meshEdges(e, M, g) {
  const verts = e.vertices || [];
  if (e.flag & 64) {
    const pos = verts.filter(v => (v.flag & 64) && (v.flag & 128));
    for (const f of verts.filter(v => (v.flag & 128) && !(v.flag & 64))) {
      const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter(i => i);
      for (let k = 0; k < idx.length; k++) {
        const a = idx[k], b = idx[(k + 1) % idx.length];
        if (a < 0) continue;
        const A = pos[Math.abs(a) - 1], B = pos[Math.abs(b) - 1];
        if (A && B) g.curves.push({ k: 'L', a: apply(M, A.x, A.y, A.z || 0), b: apply(M, B.x, B.y, B.z || 0) });
      }
    }
  } else {
    const m = e.meshMVertexCount || 0, n = e.meshNVertexCount || 0;
    const P = (i, j) => { const q = verts[i * n + j]; return apply(M, q.x, q.y, q.z || 0); };
    if (m && n && verts.length >= m * n) {
      for (let i = 0; i < m; i++) for (let j = 1; j < n; j++) g.curves.push({ k: 'L', a: P(i, j - 1), b: P(i, j) });
      for (let j = 0; j < n; j++) for (let i = 1; i < m; i++) g.curves.push({ k: 'L', a: P(i - 1, j), b: P(i, j) });
    }
  }
  g.geom = {};
}

// Measurement of a dimension from its definition points (in its own coordinates when M is the identity), and the
// value AutoCAD stored. kind: linear, aligned, angular (2 lines), angular3, diameter, radius, ordinate.
export function dimensionMeasure(e, M = null) {
  const ap = (p) => (p ? (M ? applyP(M, p) : P3(p)) : null);
  const type = (e.dimensionType | 0) & 7;
  const p10 = ap(e.definitionPoint), p13 = ap(e.subDefinitionPoint1), p14 = ap(e.subDefinitionPoint2), p15 = ap(e.centerPoint), p16 = ap(e.arcPoint);
  const stored = typeof e.measurement === 'number' ? e.measurement : null;
  const pts = [p10, p13, p14, p15].filter(Boolean);
  const dist = (a, b) => V.len(V.sub(a, b));
  let kind = null, value = null;
  if (type === 0 && p13 && p14) {
    kind = 'linear';
    const Mo = ocsMatrix(e.extrusionDirection);
    const r = e.rotationAngle || 0;
    let dir = applyDir(Mo, Math.cos(r), Math.sin(r), 0);
    if (M) dir = applyDir(M, ...dir);
    const dl = V.len(dir);
    value = Math.abs(V.dot(V.sub(p14, p13), dir)) / dl;
  } else if (type === 1 && p13 && p14) { kind = 'aligned'; value = dist(p13, p14); }
  else if (type === 2 && p13 && p14 && p10 && p15) {
    kind = 'angular';
    // first line 13-14, second line 15-10 (DXF); the measured angle is the one between the lines, at the arc point side
    const d1 = V.sub(p14, p13), d2 = V.sub(p10, p15);
    if (!(V.len(d1) > 0) || !(V.len(d2) > 0)) return { kind, value: null, stored, points: pts, unread: true }; // first line not read (13 = 14)
    const ang = Math.acos(Math.max(-1, Math.min(1, V.dot(d1, d2) / (V.len(d1) * V.len(d2)))));
    value = ang;
    if (stored != null && Math.abs(Math.PI - ang - stored) < Math.abs(ang - stored)) value = Math.PI - ang; // supplementary side
  } else if (type === 5 && p13 && p14 && p15) {
    kind = 'angular3';
    const d1 = V.sub(p13, p15), d2 = V.sub(p14, p15);
    value = Math.acos(Math.max(-1, Math.min(1, V.dot(d1, d2) / (V.len(d1) * V.len(d2)))));
    if (stored != null && Math.abs(TAU - value - stored) < Math.abs(value - stored)) value = TAU - value; // reflex angle side
  } else if (type === 3 && p10 && p15) { kind = 'diameter'; value = dist(p10, p15); }
  else if (type === 4 && p10 && p15) { kind = 'radius'; value = dist(p10, p15); }
  else if (type === 6 && p10 && p13) {
    kind = 'ordinate';
    const Mo = ocsMatrix(e.extrusionDirection);
    // X or Y ordinate: flag 64 (DXF). LibreDWG does not carry that bit from DWG files, so without it the leader
    // decides, as when AutoCAD made it: a leader running mostly along Y belongs to an X ordinate.
    let xType = !!(e.dimensionType & 64);
    if (!xType && p14) { const d = V.sub(p14, p13), lx = Math.abs(V.dot(d, applyDir(Mo, 1, 0, 0))), ly = Math.abs(V.dot(d, applyDir(Mo, 0, 1, 0))); if (ly > lx) xType = true; }
    const ax = xType ? applyDir(Mo, 1, 0, 0) : applyDir(Mo, 0, 1, 0);
    value = Math.abs(V.dot(V.sub(p13, p10), ax));
  }
  void p16;
  return { kind, value, stored, points: pts };
}

// Linear scale factor (DIMLFAC) of a dimension: its own override (ACAD DSTYLE xdata, code 144), else its dimension
// style's. AutoCAD's stored measurement includes it (not for angular dimensions).
export function dimLinearFactor(e, dimstyles) {
  for (const x of e.xdata || []) {
    const v = x.value || [];
    if (!v.length || v[0].value !== 'DSTYLE') continue;
    for (let i = 0; i + 1 < v.length; i++) if (v[i].code === 1070 && v[i].value === 144 && v[i + 1].code === 1040) return v[i + 1].value;
  }
  const st = dimstyles && dimstyles.get(String(e.styleName || '').toLowerCase());
  return st && typeof st.DIMLFAC === 'number' && st.DIMLFAC !== 0 ? st.DIMLFAC : 1;
}
