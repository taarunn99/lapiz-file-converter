// Exact curve geometry for measuring and snapping (src/core/query).
// Curves are kept in their exact form, never as the drawn Bezier approximations:
//   { k:'L', a, b }                       straight segment (3D points)
//   { k:'A', c, u, v, t0, t1 }            elliptical arc c + u cos t + v sin t, t from t0 to t1 (t1 < t0 = backwards).
//                                         Circles, arcs, ellipses and polyline bulges are all of this kind; the kind is
//                                         closed under affine maps, so block transforms (non-uniform scale, mirror,
//                                         nesting, extrusion) and views keep it exact.
//   { k:'N', p, U, P, W, a, b }           NURBS (degree p, knots U, control points P, weights W or null), t in [a, b];
//                                         also exact under affine maps (control points are mapped).
//   { k:'F', f, d, a, b }                 any other smooth curve given by functions (fit point splines): f(t), f'(t).
// Lengths are closed form for L and circular A; elliptical arcs and splines are integrated numerically with an
// error estimate (adaptive Gauss-Kronrod 7-15), reported as { value, exact:false, err }.

export const TAU = Math.PI * 2;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], (a[2] || 0) - (b[2] || 0)];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], (a[2] || 0) + (b[2] || 0)];
const mul = (a, s) => [a[0] * s, a[1] * s, (a[2] || 0) * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + (a[2] || 0) * (b[2] || 0);
const cross = (a, b) => [a[1] * (b[2] || 0) - (a[2] || 0) * b[1], (a[2] || 0) * b[0] - a[0] * (b[2] || 0), a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2] || 0);
export const V = { sub, add, mul, dot, cross, len };

// ---------- evaluation ----------
export function pointAt(c, t) {
  switch (c.k) {
    case 'L': return [c.a[0] + (c.b[0] - c.a[0]) * t, c.a[1] + (c.b[1] - c.a[1]) * t, (c.a[2] || 0) + ((c.b[2] || 0) - (c.a[2] || 0)) * t];
    case 'A': { const co = Math.cos(t), si = Math.sin(t); return [c.c[0] + c.u[0] * co + c.v[0] * si, c.c[1] + c.u[1] * co + c.v[1] * si, (c.c[2] || 0) + (c.u[2] || 0) * co + (c.v[2] || 0) * si]; }
    case 'N': return nurbsEval(c, t, false)[0];
    case 'F': return c.f(t);
  }
  return null;
}
export function derivAt(c, t) {
  switch (c.k) {
    case 'L': return sub(c.b, c.a);
    case 'A': { const co = Math.cos(t), si = Math.sin(t); return [-c.u[0] * si + c.v[0] * co, -c.u[1] * si + c.v[1] * co, -(c.u[2] || 0) * si + (c.v[2] || 0) * co]; }
    case 'N': return nurbsEval(c, t, true)[1];
    case 'F': return c.d(t);
  }
  return null;
}
export function range(c) {
  if (c.k === 'L') return [0, 1];
  if (c.k === 'A') return [c.t0, c.t1];
  return [c.a, c.b];
}
export const startPoint = (c) => (c.k === 'L' ? c.a : pointAt(c, range(c)[0]));
export const endPoint = (c) => (c.k === 'L' ? c.b : pointAt(c, range(c)[1]));
export function isClosedCurve(c, tol = 1e-12) {
  if (c.k === 'A') return Math.abs(Math.abs(c.t1 - c.t0) - TAU) < 1e-12;
  const a = startPoint(c), b = endPoint(c);
  return len(sub(a, b)) <= tol * Math.max(1, len(a));
}
// Is an A curve a true circle (equal perpendicular axes)?
export function isCircle(c, rel = 1e-12) {
  const lu = len(c.u), lv = len(c.v);
  return Math.abs(lu - lv) <= rel * Math.max(lu, lv) && Math.abs(dot(c.u, c.v)) <= rel * lu * lv;
}
// Principal semi-axes of an A curve: { a, b, ta } (a >= b; ta = parameter of a major axis end).
export function principal(c) {
  const uu = dot(c.u, c.u), vv = dot(c.v, c.v), uv = dot(c.u, c.v);
  const ta = 0.5 * Math.atan2(2 * uv, uu - vv);
  const r1 = len(derivAt({ k: 'A', c: [0, 0, 0], u: c.u, v: c.v }, ta + Math.PI / 2)); // |r(ta) - c|
  const p1 = len(add(mul(c.u, Math.cos(ta)), mul(c.v, Math.sin(ta))));
  const p2 = len(add(mul(c.u, Math.cos(ta + Math.PI / 2)), mul(c.v, Math.sin(ta + Math.PI / 2))));
  void r1;
  return p1 >= p2 ? { a: p1, b: p2, ta } : { a: p2, b: p1, ta: ta + Math.PI / 2 };
}

// ---------- NURBS ----------
function findSpan(n, p, t, U) {
  if (t >= U[n + 1]) { let s = n; while (s > p && U[s] >= U[n + 1]) s--; return s; }
  if (t <= U[p]) { let s = p; while (s < n && U[s + 1] <= U[p]) s++; return s; }
  let lo = p, hi = n + 1, mid = (lo + hi) >> 1;
  while (t < U[mid] || t >= U[mid + 1]) { if (t < U[mid]) hi = mid; else lo = mid; mid = (lo + hi) >> 1; }
  return mid;
}
// basis functions and first derivatives (Piegl and Tiller A2.3, n = 1)
function dersBasis(s, t, p, U, N, D) {
  const left = new Float64Array(p + 1), right = new Float64Array(p + 1);
  const ndu = []; for (let i = 0; i <= p; i++) ndu.push(new Float64Array(p + 1));
  ndu[0][0] = 1;
  for (let j = 1; j <= p; j++) {
    left[j] = t - U[s + 1 - j]; right[j] = U[s + j] - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      ndu[j][r] = right[r + 1] + left[j - r];
      const tmp = ndu[j][r] ? ndu[r][j - 1] / ndu[j][r] : 0;
      ndu[r][j] = saved + right[r + 1] * tmp;
      saved = left[j - r] * tmp;
    }
    ndu[j][j] = saved;
  }
  for (let j = 0; j <= p; j++) N[j] = ndu[j][p];
  if (!D) return;
  for (let r = 0; r <= p; r++) {
    // first derivative: p * (N_{r-1,p-1}/(u_{s+r}-u_{s+r-p}) - N_{r,p-1}/(u_{s+r+1}-u_{s+r+1-p}))
    let d = 0;
    if (r >= 1) { const den = ndu[p][r - 1]; if (den) d += ndu[r - 1][p - 1] / den; }
    if (r <= p - 1) { const den = ndu[p][r]; if (den) d -= ndu[r][p - 1] / den; }
    D[r] = d * p;
  }
}
function nurbsEval(c, t, wantD) {
  const { p, U, P, W } = c;
  const n = P.length - 1;
  if (t < c.a) t = c.a; if (t > c.b) t = c.b;
  const s = findSpan(n, p, t, U);
  const N = new Float64Array(p + 1), D = wantD ? new Float64Array(p + 1) : null;
  dersBasis(s, t, p, U, N, D);
  let x = 0, y = 0, z = 0, w = 0, dx = 0, dy = 0, dz = 0, dw = 0;
  for (let j = 0; j <= p; j++) {
    const k = s - p + j, wk = W ? W[k] : 1, q = P[k];
    const b = N[j] * wk;
    x += b * q[0]; y += b * q[1]; z += b * (q[2] || 0); w += b;
    if (D) { const db = D[j] * wk; dx += db * q[0]; dy += db * q[1]; dz += db * (q[2] || 0); dw += db; }
  }
  const C = [x / w, y / w, z / w];
  if (!D) return [C];
  return [C, [(dx - dw * C[0]) / w, (dy - dw * C[1]) / w, (dz - dw * C[2]) / w]];
}
// NURBS curve from DXF style data, like spline.js nurbsFrom (clamped uniform knots when the count does not fit).
export function makeNurbs(degree, knots, cps, weights) {
  const P = cps.map(q => [q.x ?? q[0], q.y ?? q[1], (q.z ?? q[2]) || 0]);
  const p = Math.max(1, degree | 0 || 3);
  let U = (knots || []).slice();
  if (U.length !== P.length + p + 1) {
    U = [];
    for (let i = 0; i <= p; i++) U.push(0);
    const inner = P.length - p - 1;
    for (let i = 1; i <= inner; i++) U.push(i / (inner + 1));
    for (let i = 0; i <= p; i++) U.push(1);
  }
  const W = weights && weights.length === P.length && weights.some(w => w !== 1) ? weights.slice() : null;
  return { k: 'N', p, U, P, W, a: U[p], b: U[P.length] };
}
// distinct knot values in [a, b] (span breaks for integration)
function breaks(c) {
  if (c.k !== 'N') { const [a, b] = range(c); return [a, b]; }
  const out = [c.a];
  for (const u of c.U) if (u > out[out.length - 1] && u < c.b) out.push(u);
  out.push(c.b);
  return out;
}

// ---------- integration ----------
const XK = [0, 0.207784955007898467600689403773245, 0.405845151377397166906606412076961, 0.586087235467691130294144845693013, 0.741531185599394439863864773280788, 0.864864423359769072789712788640926, 0.949107912342758524526189684047851, 0.991455371120812639206854697526329];
const WK = [0.209482141084727828012999174891714, 0.204432940075298892414161999234649, 0.190350578064785409913256402421014, 0.169004726639267902826583426598550, 0.140653259715525918745189590510238, 0.104790010322250183839876322541518, 0.063092092629978553290700663189204, 0.022935322010529224963732008058970];
const WG = [0.417959183673469387755102040816327, 0, 0.381830050505118944950369775488975, 0, 0.279705391489276667901467771423780, 0, 0.129484966168869693270611432679082, 0];
function gk15(f, a, b) {
  const c = (a + b) / 2, h = (b - a) / 2;
  const f0 = f(c);
  let k = f0 * WK[0], g = f0 * WG[0];
  for (let i = 1; i < 8; i++) {
    const s = f(c - h * XK[i]) + f(c + h * XK[i]);
    k += s * WK[i]; g += s * WG[i];
  }
  return [k * h, Math.abs((k - g) * h)];
}
// Adaptive integral of f over the given breaks, relative tolerance rel. Returns { value, err }.
export function integrate(f, br, rel = 1e-12, maxSeg = 2000) {
  let segs = [];
  for (let i = 0; i + 1 < br.length; i++) if (br[i + 1] > br[i] || br[i + 1] < br[i]) { const [v, e] = gk15(f, br[i], br[i + 1]); segs.push({ a: br[i], b: br[i + 1], v, e }); }
  let total = 0, err = 0, prev = Infinity, stall = 0;
  for (let it = 0; it < 40; it++) {
    total = 0; err = 0;
    for (const s of segs) { total += s.v; err += s.e; }
    if (err <= rel * Math.abs(total) + 1e-300 || segs.length > maxSeg) break;
    // rounding noise floor reached: splitting further does not help
    if (err > 0.5 * prev) { if (++stall >= 3) break; } else stall = 0;
    prev = err;
    // split the worse half of the segments
    const next = [];
    const lim = err / segs.length;
    for (const s of segs) {
      if (s.e < lim * 0.5 || s.e <= 1e-17 * Math.abs(total)) { next.push(s); continue; }
      const m = (s.a + s.b) / 2;
      const [v1, e1] = gk15(f, s.a, m), [v2, e2] = gk15(f, m, s.b);
      next.push({ a: s.a, b: m, v: v1, e: e1 }, { a: m, b: s.b, v: v2, e: e2 });
    }
    if (next.length === segs.length) break;
    segs = next;
  }
  return { value: total, err };
}

// ---------- length ----------
// { value, exact, err }: exact closed forms for lines and circular arcs.
// curve moved next to the origin: derivatives and sums lose no digits to large coordinates
function local(c) {
  if (c.k === 'N') return translateCurve(c, mul(c.P[0], -1));
  if (c.k === 'F') return translateCurve(c, mul(c.f(c.a), -1));
  return c;
}
export function curveLength(c) {
  if (c.k === 'L') return { value: len(sub(c.b, c.a)), exact: true, err: 0 };
  c = local(c);
  if (c.k === 'A') {
    const sweep = Math.abs(c.t1 - c.t0);
    if (isCircle(c)) return { value: len(c.u) * sweep, exact: true, err: 0 };
    // elliptical: incomplete elliptic integral of the second kind (Carlson), to machine precision
    return { value: Math.abs(ellipseArcLen(c, c.t0, c.t1)), exact: true, err: 0, method: 'elliptic integral' };
  }
  const r = integrate((t) => len(derivAt(c, t)), c.k === 'N' ? splitBreaks(breaks(c), 2) : splitBreaks([c.a, c.b], 16));
  return { value: Math.abs(r.value), exact: false, err: r.err };
}
function splitBreaks(br, k) { const out = [br[0]]; for (let i = 0; i + 1 < br.length; i++) for (let j = 1; j <= k; j++) out.push(br[i] + (br[i + 1] - br[i]) * j / k); return out; }
// Arc length from the start to parameter t.
export function lengthTo(c, t) {
  const [a] = range(c);
  c = local(c);
  if (c.k === 'L') return len(sub(c.b, c.a)) * t;
  if (c.k === 'A' && isCircle(c)) return len(c.u) * Math.abs(t - a);
  if (c.k === 'A') return Math.abs(ellipseArcLen(c, a, t));
  return Math.abs(integrate((x) => len(derivAt(c, x)), [a, t], 1e-14).value);
}
// Parameter at arc length s from the start (Newton on lengthTo).
export function paramAtLength(c, s, total) {
  const [a, b] = range(c);
  if (c.k === 'L') return total > 0 ? s / total : 0;
  if (c.k === 'A' && isCircle(c)) { const R = len(c.u); return a + Math.sign(b - a) * s / R; }
  let t = a + (b - a) * (total > 0 ? s / total : 0.5);
  for (let i = 0; i < 40; i++) {
    const f = lengthTo(c, t) - s, sp = len(derivAt(c, t)) || 1e-300;
    const dt = f / sp * Math.sign(b - a);
    t -= dt;
    if (t < Math.min(a, b)) t = Math.min(a, b); if (t > Math.max(a, b)) t = Math.max(a, b);
    if (Math.abs(dt) <= 1e-15 * (Math.abs(t) + 1)) break;
  }
  return t;
}

// ---------- area ----------
// Vector area contribution 1/2 * integral of r x r' along the curve (closed form for L and A).
export function areaVec(c) {
  if (c.k === 'L') return mul(cross(c.a, c.b), 0.5);
  if (c.k === 'A') {
    const { t0, t1 } = c;
    const w = add(mul(c.u, Math.cos(t1) - Math.cos(t0)), mul(c.v, Math.sin(t1) - Math.sin(t0)));
    return mul(add(cross(c.c, w), mul(cross(c.u, c.v), t1 - t0)), 0.5);
  }
  const res = [0, 0, 0];
  let err = 0;
  for (let k = 0; k < 3; k++) {
    const r = integrate((t) => { const p = pointAt(c, t), d = derivAt(c, t); return 0.5 * cross(p, d)[k]; }, c.k === 'N' ? splitBreaks(breaks(c), 2) : splitBreaks([c.a, c.b], 16));
    res[k] = r.value; err += r.err;
  }
  res.err = err;
  return res;
}
// Area of a closed chain of curves (an open chain is closed with a straight line, as AutoCAD does), measured in the
// plane of the chain: |vector area|. Signed areas of opposite turning parts cancel (self-intersecting outlines), as
// AutoCAD's AREA and the Area property do. Returns { value, exact, err, normal }.
export function chainArea(curves) {
  if (!curves.length) return { value: 0, exact: true, err: 0, normal: [0, 0, 1] };
  const S = [0, 0, 0];
  let exact = true, err = 0;
  // relative to the first point: avoids cancellation far from the origin
  const o = startPoint(curves[0]);
  for (const c of curves) {
    const cc = translateCurve(c, mul(o, -1));
    const a = areaVec(cc);
    S[0] += a[0]; S[1] += a[1]; S[2] += a[2];
    if (a.err != null) { exact = false; err += a.err; }
  }
  const last = translateCurve({ k: 'L', a: endPoint(curves[curves.length - 1]), b: startPoint(curves[0]) }, mul(o, -1));
  const al = areaVec(last); S[0] += al[0]; S[1] += al[1]; S[2] += al[2];
  const value = len(S);
  return { value, exact, err, normal: value > 0 ? mul(S, 1 / value) : [0, 0, 1], vec: S };
}
export function translateCurve(c, d) {
  switch (c.k) {
    case 'L': return { k: 'L', a: add(c.a, d), b: add(c.b, d) };
    case 'A': return { ...c, c: add(c.c, d) };
    case 'N': return { ...c, P: c.P.map(q => add(q, d)) };
    case 'F': { const f = c.f; return { ...c, f: (t) => add(f(t), d) }; }
  }
  return c;
}
// Apply an affine map (12 number matrix, math3.js layout) to a curve: exact for every kind.
export function mapCurve(c, M) {
  const ap = (p) => [M[0] * p[0] + M[3] * p[1] + M[6] * (p[2] || 0) + M[9], M[1] * p[0] + M[4] * p[1] + M[7] * (p[2] || 0) + M[10], M[2] * p[0] + M[5] * p[1] + M[8] * (p[2] || 0) + M[11]];
  const ad = (p) => [M[0] * p[0] + M[3] * p[1] + M[6] * (p[2] || 0), M[1] * p[0] + M[4] * p[1] + M[7] * (p[2] || 0), M[2] * p[0] + M[5] * p[1] + M[8] * (p[2] || 0)];
  switch (c.k) {
    case 'L': return { k: 'L', a: ap(c.a), b: ap(c.b) };
    case 'A': return { ...c, c: ap(c.c), u: ad(c.u), v: ad(c.v) };
    case 'N': return { ...c, P: c.P.map(ap) };
    case 'F': { const f = c.f, d = c.d; return { ...c, f: (t) => ap(f(t)), d: (t) => ad(d(t)) }; }
  }
  return c;
}

// ---------- flattening (for containment, bounding boxes and seeding the numeric searches) ----------
// Points [t, x, y, z] along the curve, n per span / per quarter turn.
export function sampleCurve(c, n = 16) {
  const out = [];
  if (c.k === 'L') { out.push([0, ...c.a], [1, ...c.b]); return out; }
  let br;
  if (c.k === 'A') { const k = Math.max(1, Math.ceil(Math.abs(c.t1 - c.t0) / (Math.PI / 2))); br = []; for (let i = 0; i <= k; i++) br.push(c.t0 + (c.t1 - c.t0) * i / k); }
  else if (c.k === 'N') br = breaks(c);
  else br = splitBreaks([c.a, c.b], 8);
  for (let i = 0; i + 1 < br.length; i++) {
    for (let j = i ? 1 : 0; j <= n; j++) { const t = br[i] + (br[i + 1] - br[i]) * j / n; const p = pointAt(c, t); out.push([t, p[0], p[1], p[2] || 0]); }
  }
  return out;
}

// ---------- elliptic integrals (Carlson's symmetric forms; B. C. Carlson, Numer. Algorithms 10, 1995) ----------
function carlsonRF(x, y, z) {
  for (let i = 0; i < 200; i++) {
    const lam = Math.sqrt(x * y) + Math.sqrt(y * z) + Math.sqrt(z * x);
    x = (x + lam) / 4; y = (y + lam) / 4; z = (z + lam) / 4;
    const mu = (x + y + z) / 3, e = Math.max(Math.abs(x - mu), Math.abs(y - mu), Math.abs(z - mu)) / mu;
    if (e < 1e-4) {
      const X = 1 - x / mu, Y = 1 - y / mu, Z = 1 - z / mu, E2 = X * Y - Z * Z, E3 = X * Y * Z;
      return (1 - E2 / 10 + E3 / 14 + E2 * E2 / 24 - 3 * E2 * E3 / 44) / Math.sqrt(mu);
    }
  }
  return NaN;
}
function carlsonRD(x, y, z) {
  let sum = 0, f = 1;
  for (let i = 0; i < 200; i++) {
    const lam = Math.sqrt(x * y) + Math.sqrt(y * z) + Math.sqrt(z * x);
    sum += f / (Math.sqrt(z) * (z + lam));
    f /= 4;
    x = (x + lam) / 4; y = (y + lam) / 4; z = (z + lam) / 4;
    const mu = (x + y + 3 * z) / 5, e = Math.max(Math.abs(x - mu), Math.abs(y - mu), Math.abs(z - mu)) / mu;
    if (e < 1e-4) {
      const X = 1 - x / mu, Y = 1 - y / mu, Z = 1 - z / mu;
      const ea = X * Y, eb = Z * Z, ec = ea - eb, ed = ea - 6 * eb, ee = ed + ec + ec;
      const s1 = ed * (-3 / 14 + 9 / 88 * ed - 9 / 52 * Z * ee);
      const s2 = Z * (ee / 6 + Z * (-9 / 22 * ec + Z * 3 / 26 * ea));
      return 3 * sum + f * (1 + s1 + s2) / (mu * Math.sqrt(mu));
    }
  }
  return NaN;
}
// E(phi | m) for any real phi
export function ellipticE(phi, m) {
  const k = Math.round(phi / Math.PI), p = phi - k * Math.PI;
  const s = Math.sin(p), c = Math.cos(p), q = 1 - m * s * s;
  const part = s * carlsonRF(c * c, q, 1) - (m / 3) * s * s * s * carlsonRD(c * c, q, 1);
  const full = k ? 2 * k * (carlsonRF(0, 1 - m, 1) - (m / 3) * carlsonRD(0, 1 - m, 1)) : 0;
  return full + part;
}
// Length of an elliptical arc c + u cos t + v sin t from t = a to t = b (signed by b - a).
function ellipseArcLen(c, a, b) {
  const pa = principal(c);
  if (!(pa.a > 0)) return 0;
  const m = 1 - (pa.b / pa.a) * (pa.b / pa.a);
  // with t' = t - ta (from the major axis) the speed is A sqrt(1 - m cos^2 t'); theta = t' - pi / 2
  const th = (t) => t - pa.ta - Math.PI / 2;
  return pa.a * (ellipticE(th(b), m) - ellipticE(th(a), m));
}
