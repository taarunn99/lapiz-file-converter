// SPLINE evaluation (control points) and fit point interpolation.
import { NurbsCurve } from '../acis/nurbs.js';

function adaptive(f, t0, t1, n0, tolRel) {
  const out = [];
  const ts = []; for (let i = 0; i <= n0; i++) ts.push(t0 + (t1 - t0) * i / n0);
  const P = ts.map(f);
  let mn = [Infinity, Infinity], mx = [-Infinity, -Infinity];
  for (const p of P) { mn[0] = Math.min(mn[0], p[0]); mn[1] = Math.min(mn[1], p[1]); mx[0] = Math.max(mx[0], p[0]); mx[1] = Math.max(mx[1], p[1]); }
  const tol = Math.max(1e-12, Math.hypot(mx[0] - mn[0], mx[1] - mn[1]) * tolRel);
  out.push(P[0]);
  const rec = (a, pa, b, pb, d) => {
    const m = (a + b) / 2, pm = f(m);
    const mid = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
    if (d < 12 && Math.hypot(mid[0] - pm[0], mid[1] - pm[1], mid[2] - pm[2]) > tol) { rec(a, pa, m, pm, d + 1); rec(m, pm, b, pb, d + 1); }
    else out.push(pb);
  };
  for (let i = 0; i < n0; i++) rec(ts[i], P[i], ts[i + 1], P[i + 1], 0);
  return out;
}

export function nurbsFrom(degree, knots, cps, weights) {
  const pts = cps.map(p => [p.x ?? p[0], p.y ?? p[1], (p.z ?? p[2]) || 0]);
  const w = weights && weights.length === pts.length ? weights : pts.map(() => 1);
  let U = knots.slice();
  const need = pts.length + degree + 1;
  if (U.length !== need) {
    // build clamped uniform knots
    U = [];
    for (let i = 0; i <= degree; i++) U.push(0);
    const inner = pts.length - degree - 1;
    for (let i = 1; i <= inner; i++) U.push(i / (inner + 1));
    for (let i = 0; i <= degree; i++) U.push(1);
  }
  return new NurbsCurve(degree, U, pts, w, 0);
}

export function evalSpline(e, tolRel = 2e-5) {
  const nc = nurbsFrom(e.degree || 3, e.knots || [], e.controlPoints, e.weights);
  return adaptive((t) => nc.eval(t), nc.t0, nc.t1, Math.max(8, e.controlPoints.length * 4), tolRel);
}

// Cubic interpolation through fit points, as AutoCAD builds a spline from fit points (fit tolerance 0): a C2 cubic
// with a knot at every fit point, parameterised by e.knotParameterization (0 chord length = AutoCAD default and the
// only method before AutoCAD 2012, 1 square root of chord length, 2 uniform). A given start/end tangent fixes the end
// derivative (unit tangent x total chord / total parameter, i.e. unit speed for chord length), a missing (zero)
// tangent gives a natural end (second derivative 0), as AutoCAD does. Closed splines (flag 4) are periodic.
export function interpolateFitSpline(e, tolRel = 2e-5) {
  let P = e.fitPoints.map(p => [p.x, p.y, p.z || 0]);
  const closed = !!(e.flag & 4);
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  if (closed && P.length > 2 && dist(P[0], P[P.length - 1]) < 1e-12) P = P.slice(0, -1);
  const n = P.length;
  if (n === 2 && !e.startTangent) return P;
  const kp = e.knotParameterization | 0;
  const step = (a, b) => { const d = dist(a, b); return (kp === 1 ? Math.sqrt(d) : kp === 2 ? 1 : d) || 1e-9; };
  const t = [0];
  for (let i = 1; i < n; i++) t.push(t[i - 1] + step(P[i - 1], P[i]));
  let L = 0; for (let i = 1; i < n; i++) L += dist(P[i - 1], P[i]);
  if (closed && n >= 3) {
    const Pc = P.concat([P[0]]); t.push(t[n - 1] + step(P[n - 1], P[0]));
    const coeffs = [0, 1, 2].map(k => periodicCubicSpline(t, Pc.map(p => p[k])));
    return adaptive((x) => coeffs.map(c => c(x)), 0, t[n], Math.max(8, n * 6), tolRel);
  }
  const T = t[n - 1] || 1;
  const tan = (v) => v && Math.hypot(v.x, v.y, v.z || 0) > 1e-12 ? (() => { const l = Math.hypot(v.x, v.y, v.z || 0); return [v.x / l, v.y / l, (v.z || 0) / l]; })() : null;
  const t0 = tan(e.startTangent), t1 = tan(e.endTangent);
  // per coordinate cubic spline (clamped where tangent known, natural otherwise)
  const coeffs = [0, 1, 2].map(k => cubicSpline(t, P.map(p => p[k]), t0 ? t0[k] * L / T : null, t1 ? t1[k] * L / T : null));
  const f = (x) => coeffs.map(c => c(x));
  return adaptive(f, 0, T, Math.max(8, n * 6), tolRel);
}

// Periodic cubic spline through y[0..n] (y[n] === y[0]) at sites x[0..n]: cyclic tridiagonal system for the second derivatives.
function periodicCubicSpline(x, y) {
  const n = x.length - 1;
  const h = []; for (let i = 0; i < n; i++) h.push(x[i + 1] - x[i] || 1e-12);
  const hp = (i) => h[(i + n) % n];
  const a = new Float64Array(n), b = new Float64Array(n), c = new Float64Array(n), r = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const hm = hp(i - 1), hi = h[i], yp = y[(i - 1 + n) % n];
    a[i] = hm; b[i] = 2 * (hm + hi); c[i] = hi;
    r[i] = 6 * ((y[i + 1] - y[i]) / hi - (y[i] - yp) / hm);
  }
  // Sherman-Morrison: A = tridiag + corner terms a[0] (row 0, col n-1) and c[n-1] (row n-1, col 0)
  const solveTri = (aa, bb, cc, rr) => {
    const m = rr.length, cp = new Float64Array(m), dp = new Float64Array(m), xs = new Float64Array(m);
    cp[0] = cc[0] / bb[0]; dp[0] = rr[0] / bb[0];
    for (let i = 1; i < m; i++) { const den = bb[i] - aa[i] * cp[i - 1]; cp[i] = cc[i] / den; dp[i] = (rr[i] - aa[i] * dp[i - 1]) / den; }
    xs[m - 1] = dp[m - 1]; for (let i = m - 2; i >= 0; i--) xs[i] = dp[i] - cp[i] * xs[i + 1];
    return xs;
  };
  const alpha = c[n - 1], beta = a[0], gamma = -b[0];
  const bb = b.slice(); bb[0] = b[0] - gamma; bb[n - 1] = b[n - 1] - alpha * beta / gamma;
  const aa = a.slice(); aa[0] = 0; const cc = c.slice(); cc[n - 1] = 0;
  const X = solveTri(aa, bb, cc, r);
  const u = new Float64Array(n); u[0] = gamma; u[n - 1] = alpha;
  const Z = solveTri(aa, bb, cc, u);
  const fact = (X[0] + beta * X[n - 1] / gamma) / (1 + Z[0] + beta * Z[n - 1] / gamma);
  const M = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) M[i] = X[i] - fact * Z[i];
  M[n] = M[0];
  return (xx) => {
    let i = 0; while (i < n - 1 && xx > x[i + 1]) i++;
    const hi = h[i], A = (x[i + 1] - xx) / hi, B = (xx - x[i]) / hi;
    return A * y[i] + B * y[i + 1] + ((A * A * A - A) * M[i] + (B * B * B - B) * M[i + 1]) * hi * hi / 6;
  };
}

function cubicSpline(x, y, d0, dn) {
  const n = x.length - 1;
  const h = []; for (let i = 0; i < n; i++) h.push(x[i + 1] - x[i] || 1e-12);
  const a = new Float64Array(n + 1), b = new Float64Array(n + 1), c = new Float64Array(n + 1), r = new Float64Array(n + 1);
  if (d0 == null) { b[0] = 1; c[0] = 0; r[0] = 0; } else { b[0] = 2 * h[0]; c[0] = h[0]; r[0] = 6 * ((y[1] - y[0]) / h[0] - d0); }
  for (let i = 1; i < n; i++) { a[i] = h[i - 1]; b[i] = 2 * (h[i - 1] + h[i]); c[i] = h[i]; r[i] = 6 * ((y[i + 1] - y[i]) / h[i] - (y[i] - y[i - 1]) / h[i - 1]); }
  if (dn == null) { a[n] = 0; b[n] = 1; r[n] = 0; } else { a[n] = h[n - 1]; b[n] = 2 * h[n - 1]; r[n] = 6 * (dn - (y[n] - y[n - 1]) / h[n - 1]); }
  // Thomas
  for (let i = 1; i <= n; i++) { const m = a[i] / b[i - 1]; b[i] -= m * c[i - 1]; r[i] -= m * r[i - 1]; }
  const M = new Float64Array(n + 1);
  M[n] = r[n] / b[n];
  for (let i = n - 1; i >= 0; i--) M[i] = (r[i] - c[i] * M[i + 1]) / b[i];
  return (xx) => {
    let i = 0; while (i < n - 1 && xx > x[i + 1]) i++;
    const hi = h[i], A = (x[i + 1] - xx) / hi, B = (xx - x[i]) / hi;
    return A * y[i] + B * y[i + 1] + ((A * A * A - A) * M[i] + (B * B * B - B) * M[i + 1]) * hi * hi / 6;
  };
}
