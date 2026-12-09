// 3D affine helpers. Matrix layout (12 numbers): [a,b,c, d,e,f, g,h,i, tx,ty,tz]
// x' = a*x + d*y + g*z + tx ; y' = b*x + e*y + h*z + ty ; z' = c*x + f*y + i*z + tz
// i.e. columns are the images of the X, Y, Z unit vectors.
export const IDENT = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

export function mmul(A, B) { // A*B (apply B first)
  const r = new Array(12);
  for (let c = 0; c < 3; c++) for (let row = 0; row < 3; row++) {
    r[c * 3 + row] = A[row] * B[c * 3] + A[3 + row] * B[c * 3 + 1] + A[6 + row] * B[c * 3 + 2];
  }
  for (let row = 0; row < 3; row++) r[9 + row] = A[row] * B[9] + A[3 + row] * B[10] + A[6 + row] * B[11] + A[9 + row];
  return r;
}
export function apply(M, x, y, z = 0) {
  return [M[0] * x + M[3] * y + M[6] * z + M[9], M[1] * x + M[4] * y + M[7] * z + M[10], M[2] * x + M[5] * y + M[8] * z + M[11]];
}
export function applyP(M, p) { return apply(M, p.x ?? p[0], p.y ?? p[1], (p.z ?? p[2]) || 0); }
export function applyDir(M, x, y, z = 0) { return [M[0] * x + M[3] * y + M[6] * z, M[1] * x + M[4] * y + M[7] * z, M[2] * x + M[5] * y + M[8] * z]; }
export function translate(x, y, z = 0) { return [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z]; }
export function scale(sx, sy, sz = 1) { return [sx, 0, 0, 0, sy, 0, 0, 0, sz, 0, 0, 0]; }
export function rotZ(a) { const c = Math.cos(a), s = Math.sin(a); return [c, s, 0, -s, c, 0, 0, 0, 1, 0, 0, 0]; }
export function det3(M) {
  return M[0] * (M[4] * M[8] - M[7] * M[5]) - M[3] * (M[1] * M[8] - M[7] * M[2]) + M[6] * (M[1] * M[5] - M[4] * M[2]);
}
export function vlen(v) { return Math.hypot(v[0], v[1], v[2]); }
export function vnorm(v) { const l = vlen(v) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
export function vcross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
export function vdot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// Arbitrary axis algorithm: OCS -> WCS matrix for an extrusion direction.
export function ocsMatrix(n) {
  let N = n ? [n.x ?? n[0], n.y ?? n[1], n.z ?? n[2]] : [0, 0, 1];
  if (!isFinite(N[0]) || !isFinite(N[1]) || !isFinite(N[2]) || vlen(N) < 1e-12) return IDENT;
  N = vnorm(N);
  if (Math.abs(N[0]) < 1e-12 && Math.abs(N[1]) < 1e-12 && N[2] > 0) return IDENT;
  let Ax;
  if (Math.abs(N[0]) < 1 / 64 && Math.abs(N[1]) < 1 / 64) Ax = vnorm(vcross([0, 1, 0], N));
  else Ax = vnorm(vcross([0, 0, 1], N));
  const Ay = vnorm(vcross(N, Ax));
  return [Ax[0], Ax[1], Ax[2], Ay[0], Ay[1], Ay[2], N[0], N[1], N[2], 0, 0, 0];
}

// Mean linear scale of a matrix (for line type / width scaling)
export function meanScale(M) {
  const sx = Math.hypot(M[0], M[1], M[2]), sy = Math.hypot(M[3], M[4], M[5]);
  return Math.sqrt(sx * sy) || sx || 1;
}

// Path builder in 3D. ops: 0 M x y z | 1 L x y z | 2 C x1 y1 z1 x2 y2 z2 x y z | 3 Z
export class Path3 {
  constructor() { this.d = []; this.cur = null; this.start = null; }
  moveTo(p) { this.d.push(0, p[0], p[1], p[2]); this.cur = p; this.start = p; return this; }
  lineTo(p) { if (!this.cur) return this.moveTo(p); this.d.push(1, p[0], p[1], p[2]); this.cur = p; return this; }
  curveTo(a, b, p) { this.d.push(2, a[0], a[1], a[2], b[0], b[1], b[2], p[0], p[1], p[2]); this.cur = p; return this; }
  close() { this.d.push(3); this.cur = this.start; return this; }
  get empty() { return this.d.length === 0; }
}

// Append a 2D elliptical arc in a local frame (center c, axes u, v as 3D vectors) to a path as cubic Beziers.
// Angles in radians, sweeps from a0 to a1 (a1 may be < a0 for clockwise).
export function arcToPath(path, c, u, v, a0, a1, move = true) {
  const sweep = a1 - a0;
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
  const d = sweep / n;
  const k = (4 / 3) * Math.tan(d / 4);
  const pt = (a) => [c[0] + u[0] * Math.cos(a) + v[0] * Math.sin(a), c[1] + u[1] * Math.cos(a) + v[1] * Math.sin(a), c[2] + u[2] * Math.cos(a) + v[2] * Math.sin(a)];
  const tg = (a) => [-u[0] * Math.sin(a) + v[0] * Math.cos(a), -u[1] * Math.sin(a) + v[1] * Math.cos(a), -u[2] * Math.sin(a) + v[2] * Math.cos(a)];
  let p0 = pt(a0);
  if (move) path.moveTo(p0); else path.lineTo(p0);
  for (let i = 0; i < n; i++) {
    const t0 = a0 + d * i, t1 = t0 + d;
    const p1 = pt(t1), g0 = tg(t0), g1 = tg(t1);
    path.curveTo([p0[0] + g0[0] * k, p0[1] + g0[1] * k, p0[2] + g0[2] * k], [p1[0] - g1[0] * k, p1[1] - g1[1] * k, p1[2] - g1[2] * k], p1);
    p0 = p1;
  }
}

// Transform a Path3 by matrix M (returns new op array)
export function transformOps(d, M) {
  const out = new Array(d.length);
  let i = 0;
  while (i < d.length) {
    const op = d[i]; out[i] = op;
    const n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let k = 0; k < n; k++) {
      const j = i + 1 + k * 3;
      const p = apply(M, d[j], d[j + 1], d[j + 2]);
      out[j] = p[0]; out[j + 1] = p[1]; out[j + 2] = p[2];
    }
    i += 1 + n * 3;
  }
  return out;
}

// Bulge segment (2D in OCS) appended to a path in OCS->WCS via matrix M
export function bulgeTo(path, M, x0, y0, x1, y1, bulge, z = 0) {
  if (!bulge || Math.abs(bulge) < 1e-12) { path.lineTo(apply(M, x1, y1, z)); return; }
  const theta = 4 * Math.atan(bulge);
  const dx = x1 - x0, dy = y1 - y0, chord = Math.hypot(dx, dy);
  if (chord < 1e-15) return;
  const r = chord / (2 * Math.sin(theta / 2));
  // center
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const h = r * Math.cos(theta / 2);
  const nx = -dy / chord, ny = dx / chord;
  const cx = mx + nx * h, cy = my + ny * h;
  const a0 = Math.atan2(y0 - cy, x0 - cx);
  const a1 = a0 + theta;
  const R = Math.abs(r);
  const c = apply(M, cx, cy, z);
  const u = applyDir(M, R, 0, 0), v = applyDir(M, 0, R, 0);
  arcToPath(path, c, u, v, a0, a1, false);
}
