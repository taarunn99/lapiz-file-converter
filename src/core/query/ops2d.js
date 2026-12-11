// 2D operations on exact curves (curves.js) projected into a view plane: nearest point, perpendicular feet and
// intersections. Lines with lines, lines with circles / elliptical arcs and circles with circles are solved in closed
// form; everything else (ellipse with ellipse, splines) by bracketing on fine samples and Newton refinement to machine
// precision.
import { pointAt, derivAt, range, sampleCurve, isCircle, TAU } from './curves.js';

const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// parameter t of an A curve inside its range? (angles taken modulo 2 pi). Returns the in-range value or null.
function inArc(c, t, eps = 1e-12) {
  const lo = Math.min(c.t0, c.t1), hi = Math.max(c.t0, c.t1);
  if (hi - lo >= TAU - 1e-12) return t;
  let x = lo + ((((t - lo) % TAU) + TAU) % TAU);
  if (x <= hi + eps) return Math.min(x, hi);
  if (x >= lo + TAU - eps) return lo;
  return null;
}
const clampL = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);

// Inverse of the 2D frame [u v] of an A curve: q -> (cos, sin) coordinates.
function frameInv(c) {
  const det = c.u[0] * c.v[1] - c.u[1] * c.v[0];
  if (!(Math.abs(det) > 1e-300)) return null;
  return (p) => { const x = p[0] - c.c[0], y = p[1] - c.c[1]; return [(c.v[1] * x - c.v[0] * y) / det, (-c.u[1] * x + c.u[0] * y) / det]; };
}

// Newton refinement of a stationary point of |r(t) - q|^2 (nearest / perpendicular), t kept in [lo, hi].
function refineFoot(c, q, t, lo, hi) {
  for (let i = 0; i < 50; i++) {
    const p = pointAt(c, t), d = derivAt(c, t);
    const e = [p[0] - q[0], p[1] - q[1]];
    const g = e[0] * d[0] + e[1] * d[1];
    // second derivative by a small central difference of the derivative
    const h = 1e-6 * (Math.abs(hi - lo) || 1);
    const d1 = derivAt(c, Math.min(hi, t + h)), d0 = derivAt(c, Math.max(lo, t - h));
    const dd = [(d1[0] - d0[0]) / (Math.min(hi, t + h) - Math.max(lo, t - h)), (d1[1] - d0[1]) / (Math.min(hi, t + h) - Math.max(lo, t - h))];
    const gp = d[0] * d[0] + d[1] * d[1] + e[0] * dd[0] + e[1] * dd[1];
    if (!(Math.abs(gp) > 1e-300)) break;
    let nt = t - g / gp;
    if (nt < lo) nt = lo; if (nt > hi) nt = hi;
    if (Math.abs(nt - t) <= 1e-16 * (Math.abs(t) + Math.abs(hi - lo))) { t = nt; break; }
    t = nt;
  }
  return t;
}

// Nearest point of curve c (2D) to q: { t, p, d }.
export function nearest(c, q) {
  if (c.k === 'L') {
    const dx = c.b[0] - c.a[0], dy = c.b[1] - c.a[1], L2 = dx * dx + dy * dy;
    const t = L2 > 0 ? clampL(((q[0] - c.a[0]) * dx + (q[1] - c.a[1]) * dy) / L2) : 0;
    const p = pointAt(c, t); return { t, p, d: d2(p, q) };
  }
  if (c.k === 'A' && isCircle2(c)) {
    const inv = frameInv(c);
    const w = inv(q);
    let best = null;
    const tryT = (t) => { if (t == null) return; const p = pointAt(c, t); const d = d2(p, q); if (!best || d < best.d) best = { t, p, d }; };
    if (Math.hypot(w[0], w[1]) > 0) tryT(inArc(c, Math.atan2(w[1], w[0])));
    tryT(c.t0); tryT(c.t1);
    return best;
  }
  const [lo0, hi0] = range(c);
  const lo = Math.min(lo0, hi0), hi = Math.max(lo0, hi0);
  const S = sampleCurve(c, 24);
  let bi = 0, bd = Infinity;
  for (let i = 0; i < S.length; i++) { const d = Math.hypot(S[i][1] - q[0], S[i][2] - q[1]); if (d < bd) { bd = d; bi = i; } }
  let best = null;
  for (const k of [bi - 1, bi, bi + 1]) {
    if (k < 0 || k >= S.length) continue;
    const t = refineFoot(c, q, S[k][0], lo, hi);
    const p = pointAt(c, t), d = d2(p, q);
    if (!best || d < best.d) best = { t, p, d };
  }
  for (const t of [lo0, hi0]) { const p = pointAt(c, t), d = d2(p, q); if (d < best.d) best = { t, p, d }; }
  return best;
}
function isCircle2(c) { return isCircle({ u: [c.u[0], c.u[1], 0], v: [c.v[0], c.v[1], 0] }); }

// Feet of the perpendiculars from f onto curve c (2D): [{ t, p }] (only points on the curve's own extent).
export function perpFeet(c, f) {
  if (c.k === 'L') {
    const dx = c.b[0] - c.a[0], dy = c.b[1] - c.a[1], L2 = dx * dx + dy * dy;
    if (!(L2 > 0)) return [];
    const t = ((f[0] - c.a[0]) * dx + (f[1] - c.a[1]) * dy) / L2;
    return t >= -1e-12 && t <= 1 + 1e-12 ? [{ t: clampL(t), p: pointAt(c, clampL(t)) }] : [];
  }
  if (c.k === 'A' && isCircle2(c)) {
    const inv = frameInv(c), w = inv(f);
    if (!(Math.hypot(w[0], w[1]) > 0)) return [];
    const a = Math.atan2(w[1], w[0]);
    return [a, a + Math.PI].map(t => inArc(c, t)).filter(t => t != null).map(t => ({ t, p: pointAt(c, t) }));
  }
  const [lo0, hi0] = range(c);
  const lo = Math.min(lo0, hi0), hi = Math.max(lo0, hi0);
  const S = sampleCurve(c, 32);
  const g = (t) => { const p = pointAt(c, t), d = derivAt(c, t); return (p[0] - f[0]) * d[0] + (p[1] - f[1]) * d[1]; };
  const out = [];
  let prev = g(S[0][0]);
  for (let i = 1; i < S.length; i++) {
    const cur = g(S[i][0]);
    if (prev === 0 || prev * cur < 0) {
      let a = S[i - 1][0], b = S[i][0];
      const t = refineFoot(c, f, bisect(g, a, b, 30), lo, hi);
      if (!out.some(o => Math.abs(o.t - t) < 1e-12 * (Math.abs(t) + 1))) out.push({ t, p: pointAt(c, t) });
    }
    prev = cur;
  }
  return out;
}
function bisect(g, a, b, n) {
  let ga = g(a);
  for (let i = 0; i < n; i++) { const m = (a + b) / 2, gm = g(m); if ((gm < 0) === (ga < 0)) { a = m; ga = gm; } else b = m; }
  return (a + b) / 2;
}

// Intersections of two 2D curves: [{ t1, t2, p }] (points on both curves' own extents).
// win: optional [x0, y0, x1, y1]: only intersections inside it are wanted (limits the numeric search).
export function intersect(c1, c2, win = null) {
  if (c1.k === 'L' && c2.k === 'L') return lineLine(c1, c2);
  if (c1.k === 'L' && c2.k === 'A') return lineArc(c1, c2);
  if (c1.k === 'A' && c2.k === 'L') return lineArc(c2, c1).map(r => ({ t1: r.t2, t2: r.t1, p: r.p }));
  if (c1.k === 'A' && c2.k === 'A' && isCircle2(c1) && isCircle2(c2)) return circleCircle(c1, c2);
  return numeric(c1, c2, win);
}
function lineLine(a, b) {
  const r = [a.b[0] - a.a[0], a.b[1] - a.a[1]], s = [b.b[0] - b.a[0], b.b[1] - b.a[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  const L = Math.hypot(...r) * Math.hypot(...s);
  if (!(Math.abs(den) > 1e-14 * L)) return [];
  const q = [b.a[0] - a.a[0], b.a[1] - a.a[1]];
  const t = (q[0] * s[1] - q[1] * s[0]) / den, u = (q[0] * r[1] - q[1] * r[0]) / den;
  const e = 1e-12;
  if (t < -e || t > 1 + e || u < -e || u > 1 + e) return [];
  const p = [a.a[0] + r[0] * t, a.a[1] + r[1] * t];
  return [{ t1: clampL(t), t2: clampL(u), p }];
}
function lineArc(l, c) {
  const inv = frameInv(c);
  if (!inv) return [];
  const A = inv(l.a), B = inv(l.b);
  const d = [B[0] - A[0], B[1] - A[1]];
  const qa = d[0] * d[0] + d[1] * d[1], qb = 2 * (A[0] * d[0] + A[1] * d[1]), qc = A[0] * A[0] + A[1] * A[1] - 1;
  if (!(qa > 0)) return [];
  const disc = qb * qb - 4 * qa * qc;
  if (disc < -1e-12 * qb * qb) return [];
  const sq = Math.sqrt(Math.max(0, disc));
  // stable roots
  const qq = -0.5 * (qb + (qb >= 0 ? sq : -sq));
  const roots = disc <= 0 ? [-qb / (2 * qa)] : [qq / qa, qa !== 0 && qq !== 0 ? qc / qq : -qb / qa - qq / qa];
  const out = [];
  for (const s of roots) {
    if (s < -1e-12 || s > 1 + 1e-12) continue;
    const w = [A[0] + d[0] * s, A[1] + d[1] * s];
    const t = inArc(c, Math.atan2(w[1], w[0]));
    if (t == null) continue;
    const sl = clampL(s);
    out.push({ t1: sl, t2: t, p: [l.a[0] + (l.b[0] - l.a[0]) * sl, l.a[1] + (l.b[1] - l.a[1]) * sl] });
  }
  return out;
}
function circleCircle(a, b) {
  const r1 = Math.hypot(a.u[0], a.u[1]), r2 = Math.hypot(b.u[0], b.u[1]);
  const dx = b.c[0] - a.c[0], dy = b.c[1] - a.c[1], D = Math.hypot(dx, dy);
  if (!(D > 0) || D > r1 + r2 + 1e-12 * (r1 + r2) || D < Math.abs(r1 - r2) - 1e-12 * (r1 + r2)) return [];
  const x = (D * D + r1 * r1 - r2 * r2) / (2 * D);
  const h = Math.sqrt(Math.max(0, r1 * r1 - x * x));
  const ux = dx / D, uy = dy / D;
  const pts = h > 0 ? [[a.c[0] + ux * x - uy * h, a.c[1] + uy * x + ux * h], [a.c[0] + ux * x + uy * h, a.c[1] + uy * x - ux * h]] : [[a.c[0] + ux * x, a.c[1] + uy * x]];
  const out = [];
  const ia = frameInv(a), ib = frameInv(b);
  for (const p of pts) {
    const wa = ia(p), wb = ib(p);
    const t1 = inArc(a, Math.atan2(wa[1], wa[0])), t2 = inArc(b, Math.atan2(wb[1], wb[0]));
    if (t1 == null || t2 == null) continue;
    out.push({ t1, t2, p });
  }
  return out;
}
// General case: segment crossings of fine samples, refined with Newton on F(s, t) = c1(s) - c2(t).
function numeric(c1, c2, win) {
  const keep = (S) => {
    if (!win) return S;
    // sample pieces that reach into the window (with their neighbours), as separate runs
    const out = [];
    for (let i = 1; i < S.length; i++) {
      const a = S[i - 1], b = S[i];
      if (Math.max(a[1], b[1]) < win[0] || Math.min(a[1], b[1]) > win[2] || Math.max(a[2], b[2]) < win[1] || Math.min(a[2], b[2]) > win[3]) continue;
      out.push(a, b, null);
    }
    return out;
  };
  const S1 = keep(sampleCurve(c1, c1.k === 'L' ? 1 : 48)), S2 = keep(sampleCurve(c2, c2.k === 'L' ? 1 : 48));
  const out = [];
  const r1 = range(c1), r2 = range(c2);
  const lo1 = Math.min(...r1), hi1 = Math.max(...r1), lo2 = Math.min(...r2), hi2 = Math.max(...r2);
  for (let i = 1; i < S1.length; i++) {
    const a0 = S1[i - 1], a1 = S1[i];
    if (!a0 || !a1) continue;
    const ax0 = Math.min(a0[1], a1[1]), ax1 = Math.max(a0[1], a1[1]), ay0 = Math.min(a0[2], a1[2]), ay1 = Math.max(a0[2], a1[2]);
    for (let j = 1; j < S2.length; j++) {
      const b0 = S2[j - 1], b1 = S2[j];
      if (!b0 || !b1) continue;
      const pad = 0.05 * (Math.hypot(a1[1] - a0[1], a1[2] - a0[2]) + Math.hypot(b1[1] - b0[1], b1[2] - b0[2]));
      if (Math.max(b0[1], b1[1]) < ax0 - pad || Math.min(b0[1], b1[1]) > ax1 + pad || Math.max(b0[2], b1[2]) < ay0 - pad || Math.min(b0[2], b1[2]) > ay1 + pad) continue;
      const seg = lineLine({ a: [a0[1], a0[2]], b: [a1[1], a1[2]] }, { a: [b0[1], b0[2]], b: [b1[1], b1[2]] });
      // near misses (tangent touches) are tried too
      const s0 = seg.length ? a0[0] + (a1[0] - a0[0]) * seg[0].t1 : (a0[0] + a1[0]) / 2;
      const t0 = seg.length ? b0[0] + (b1[0] - b0[0]) * seg[0].t2 : (b0[0] + b1[0]) / 2;
      if (!seg.length && pad === 0) continue;
      const r = newton2(c1, c2, s0, t0, lo1, hi1, lo2, hi2);
      if (!r) continue;
      if (!seg.length && r.res > 1e-9 * (1 + Math.abs(r.p[0]) + Math.abs(r.p[1]))) continue;
      if (out.some(o => d2(o.p, r.p) <= 1e-9 * (1 + Math.abs(r.p[0]) + Math.abs(r.p[1])))) continue;
      out.push(r);
    }
  }
  return out;
}
function newton2(c1, c2, s, t, lo1, hi1, lo2, hi2) {
  let res = Infinity;
  for (let i = 0; i < 60; i++) {
    const p = pointAt(c1, s), q = pointAt(c2, t), dp = derivAt(c1, s), dq = derivAt(c2, t);
    const F = [p[0] - q[0], p[1] - q[1]];
    res = Math.hypot(F[0], F[1]);
    const det = -dp[0] * dq[1] + dp[1] * dq[0];
    if (!(Math.abs(det) > 1e-300)) break;
    const ds = (-F[0] * -dq[1] + dq[0] * -F[1]) / det;
    const dt = (dp[0] * -F[1] - dp[1] * -F[0]) / det;
    s += ds; t += dt;
    if (s < lo1 - 1e-9 || s > hi1 + 1e-9 || t < lo2 - 1e-9 || t > hi2 + 1e-9) return null;
    s = Math.min(hi1, Math.max(lo1, s)); t = Math.min(hi2, Math.max(lo2, t));
    if (Math.abs(ds) <= 1e-15 * (Math.abs(s) + 1) && Math.abs(dt) <= 1e-15 * (Math.abs(t) + 1)) break;
  }
  const p = pointAt(c1, s), q = pointAt(c2, t);
  res = Math.hypot(p[0] - q[0], p[1] - q[1]);
  const scale = 1 + Math.abs(p[0]) + Math.abs(p[1]);
  if (res > 1e-9 * scale) return null;
  return { t1: s, t2: t, p: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], res };
}

// Point in a closed outline given as curves (even-odd on fine samples).
export function polygonOf(curves, n = 24) {
  const pts = [];
  for (const c of curves) { const S = sampleCurve(c, c.k === 'L' ? 1 : n); for (let i = pts.length ? 1 : 0; i < S.length; i++) pts.push([S[i][1], S[i][2]]); }
  return pts;
}
export function pointInPoly(pts, x, y) {
  let ins = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) ins = !ins;
  }
  return ins;
}
export function distToPoly(pts, x, y, closed = true) {
  let best = Infinity;
  const n = pts.length;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
    const t = L2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L2)) : 0;
    const d = Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y);
    if (d < best) best = d;
  }
  return best;
}
