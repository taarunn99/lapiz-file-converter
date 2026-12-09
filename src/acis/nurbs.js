// Minimal NURBS curve / surface evaluation (rational, clamped or not).

function findSpan(n, p, u, U) {
  // n = number of control points - 1
  if (u >= U[n + 1]) return n;
  if (u <= U[p]) return p;
  let lo = p, hi = n + 1, mid = (lo + hi) >> 1;
  while (u < U[mid] || u >= U[mid + 1]) {
    if (u < U[mid]) hi = mid; else lo = mid;
    mid = (lo + hi) >> 1;
  }
  return mid;
}

function basis(span, u, p, U, N) {
  const left = new Float64Array(p + 1), right = new Float64Array(p + 1);
  N[0] = 1;
  for (let j = 1; j <= p; j++) {
    left[j] = u - U[span + 1 - j];
    right[j] = U[span + j] - u;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const den = right[r + 1] + left[j - r];
      const temp = den !== 0 ? N[r] / den : 0;
      N[r] = saved + right[r + 1] * temp;
      saved = left[j - r] * temp;
    }
    N[j] = saved;
  }
}

export class NurbsCurve {
  constructor(degree, knots, pts, weights, closure = 0) {
    this.p = degree; this.U = knots; this.P = pts; this.W = weights; this.closure = closure;
    this.n = pts.length - 1;
    this.t0 = knots[degree]; this.t1 = knots[this.n + 1];
    this.N = new Float64Array(degree + 1);
  }
  eval(t) {
    const { p, U, P, W, N } = this;
    if (t < this.t0) t = this.t0; if (t > this.t1) t = this.t1;
    const s = findSpan(this.n, p, t, U);
    basis(s, t, p, U, N);
    let x = 0, y = 0, z = 0, w = 0;
    for (let j = 0; j <= p; j++) {
      const k = s - p + j, b = N[j] * W[k];
      x += b * P[k][0]; y += b * P[k][1]; z += b * P[k][2]; w += b;
    }
    return w ? [x / w, y / w, z / w] : [x, y, z];
  }
}

export class NurbsSurface {
  constructor(du, dv, U, V, nu, nv, pts, w, cu, cv) {
    this.du = du; this.dv = dv; this.U = U; this.V = V; this.nu = nu; this.nv = nv;
    this.P = pts; this.W = w; this.cu = cu; this.cv = cv;
    this.u0 = U[du]; this.u1 = U[nu]; this.v0 = V[dv]; this.v1 = V[nv];
    this.Nu = new Float64Array(du + 1); this.Nv = new Float64Array(dv + 1);
  }
  eval(u, v) {
    const { du, dv, U, V, P, W, Nu, Nv, nu } = this;
    if (u < this.u0) u = this.u0; if (u > this.u1) u = this.u1;
    if (v < this.v0) v = this.v0; if (v > this.v1) v = this.v1;
    const su = findSpan(this.nu - 1, du, u, U), sv = findSpan(this.nv - 1, dv, v, V);
    basis(su, u, du, U, Nu); basis(sv, v, dv, V, Nv);
    let x = 0, y = 0, z = 0, w = 0;
    for (let l = 0; l <= dv; l++) {
      const vi = sv - dv + l;
      for (let k = 0; k <= du; k++) {
        const ui = su - du + k;
        const idx = vi * nu + ui;
        const b = Nu[k] * Nv[l] * W[idx];
        const q = P[idx];
        x += b * q[0]; y += b * q[1]; z += b * q[2]; w += b;
      }
    }
    return w ? [x / w, y / w, z / w] : [x, y, z];
  }
}
