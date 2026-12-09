// Curve and surface geometry for ACIS bodies.
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a) => Math.hypot(a[0], a[1], a[2]);
export const norm = (a) => { const l = len(a); return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1]; };
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const TAU = Math.PI * 2;

// ---------------- curves ----------------
export class Line {
  constructor(root, dir) { this.root = root; this.dir = dir; this.kind = 'line'; this.period = 0; }
  eval(t) { return add(this.root, mul(this.dir, t)); }
  project(p) { const d2 = dot(this.dir, this.dir) || 1; return dot(sub(p, this.root), this.dir) / d2; }
}

export class Ellipse {
  constructor(center, normal, major, ratio) {
    this.kind = 'ellipse';
    this.c = center; this.n = norm(normal); this.M = major; this.ratio = ratio || 1;
    this.m = mul(cross(this.n, major), this.ratio);
    this.period = TAU;
    this.R = len(major);
  }
  eval(t) { return add(this.c, add(mul(this.M, Math.cos(t)), mul(this.m, Math.sin(t)))); }
  project(p) {
    const d = sub(p, this.c);
    const mm = dot(this.M, this.M) || 1, nn = dot(this.m, this.m) || 1;
    return Math.atan2(dot(d, this.m) / nn, dot(d, this.M) / mm);
  }
}

export class Spline {
  constructor(nc) {
    this.kind = 'spline'; this.nc = nc;
    this.period = nc.closure === 2 ? nc.t1 - nc.t0 : 0;
    this._grid = null;
  }
  eval(t) { return this.nc.eval(t); }
  grid() {
    if (this._grid) return this._grid;
    const n = Math.max(32, Math.min(2000, (this.nc.P.length) * 8));
    const g = [];
    for (let i = 0; i <= n; i++) { const t = this.nc.t0 + (this.nc.t1 - this.nc.t0) * i / n; g.push([t, this.nc.eval(t)]); }
    return (this._grid = g);
  }
  project(p, hint) {
    const g = this.grid();
    let best = 0, bd = Infinity;
    for (let i = 0; i < g.length; i++) { const d = dist(g[i][1], p); if (d < bd) { bd = d; best = i; } }
    let lo = g[Math.max(0, best - 1)][0], hi = g[Math.min(g.length - 1, best + 1)][0];
    // golden section refine
    for (let it = 0; it < 40; it++) {
      const a = lo + (hi - lo) * 0.382, b = lo + (hi - lo) * 0.618;
      if (dist(this.nc.eval(a), p) < dist(this.nc.eval(b), p)) hi = b; else lo = a;
    }
    return (lo + hi) / 2;
  }
}

// ---------------- surfaces ----------------
// Each surface exposes: eval(u,v), inverse(p, hint) -> [u,v], periodU, periodV,
// scaleU, scaleV (metric for triangulation), naturalNormal(u,v) (ACIS outward normal),
// vBounds [min,max] natural boundaries (poles/apex), curved flags for tessellation density.

export class Plane {
  constructor(root, normal, udir, reverseV) {
    this.kind = 'plane';
    this.o = root; this.n = norm(normal); this.ud = norm(udir);
    let vd = cross(this.n, this.ud); if (reverseV) vd = mul(vd, -1);
    this.vd = vd;
    this.periodU = 0; this.periodV = 0; this.scaleU = 1; this.scaleV = 1;
    this.curvedU = false; this.curvedV = false;
    this.vBounds = [-Infinity, Infinity];
  }
  eval(u, v) { return add(this.o, add(mul(this.ud, u), mul(this.vd, v))); }
  inverse(p) { const d = sub(p, this.o); return [dot(d, this.ud), dot(d, this.vd)]; }
  naturalNormal() { return this.n; }
}

export class Cone {
  constructor(center, axis, major, ratio, sin, cos) {
    this.kind = 'cone';
    this.c = center; this.n = norm(axis); this.M = major; this.ratio = ratio || 1;
    this.m = mul(cross(this.n, major), this.ratio);
    this.R0 = len(major);
    this.sin = isFinite(sin) ? sin : 0; this.cos = isFinite(cos) ? cos : 1;
    this.k = Math.abs(this.cos) > 1e-12 ? (this.sin / this.cos) / (this.R0 || 1) : 0;
    this.inward = this.cos < 0;
    this.periodU = TAU; this.periodV = 0;
    this.scaleU = this.R0 || 1; this.scaleV = 1;
    this.curvedU = true; this.curvedV = false;
    this.isCylinder = Math.abs(this.sin) < 1e-12;
    this.updateBounds();
  }
  updateBounds() {
    if (this.k !== 0) {
      const hApex = -1 / this.k;
      this.vBounds = hApex > 0 ? [-Infinity, hApex] : [hApex, Infinity];
    } else this.vBounds = [-Infinity, Infinity];
  }
  f(h) { return 1 + h * this.k; }
  eval(u, h) {
    const f = this.f(h);
    return add(add(this.c, mul(this.n, h)), mul(add(mul(this.M, Math.cos(u)), mul(this.m, Math.sin(u))), f));
  }
  inverse(p) {
    const d = sub(p, this.c);
    const h = dot(d, this.n);
    const r = sub(d, mul(this.n, h));
    const mm = dot(this.M, this.M) || 1, nn = dot(this.m, this.m) || 1;
    const u = Math.atan2(dot(r, this.m) / nn, dot(r, this.M) / mm);
    return [u, h];
  }
  // fit the radius slope from points actually on the surface (robust to sign conventions)
  fitSlope(points) {
    if (this.isCylinder || !points.length) return;
    let sxx = 0, sxy = 0;
    for (const p of points) {
      const d = sub(p, this.c); const h = dot(d, this.n);
      const r = sub(d, mul(this.n, h));
      const mm = dot(this.M, this.M) || 1, nn = dot(this.m, this.m) || 1;
      const a = dot(r, this.M) / mm, b = dot(r, this.m) / nn;
      const f = Math.hypot(a, b);
      sxx += h * h; sxy += h * (f - 1);
    }
    if (sxx > 1e-12) { this.k = sxy / sxx; this.updateBounds(); }
  }
  naturalNormal(u, h) {
    const radial = add(mul(this.M, Math.cos(u)), mul(this.m, Math.sin(u)));
    // tilt for cone: normal = radial_unit*cos - axis*sin*R... use numerical derivative
    const su = mul(add(mul(this.M, -Math.sin(u)), mul(this.m, Math.cos(u))), this.f(h));
    const sv = add(this.n, mul(radial, this.k));
    let nrm = norm(cross(su, sv));
    if (dot(nrm, radial) < 0) nrm = mul(nrm, -1);
    if (this.k !== 0 && this.f(h) < 0) nrm = mul(nrm, -1);
    return this.inward ? mul(nrm, -1) : nrm;
  }
}

export class Sphere {
  constructor(center, r, uvOrigin, pole) {
    this.kind = 'sphere';
    this.c = center; this.r = Math.abs(r); this.inward = r < 0;
    this.P = norm(pole);
    let U = norm(uvOrigin);
    U = norm(sub(U, mul(this.P, dot(U, this.P))));
    this.U = U; this.V = cross(this.P, U);
    this.periodU = TAU; this.periodV = 0;
    this.scaleU = this.r; this.scaleV = this.r;
    this.curvedU = true; this.curvedV = true;
    this.vBounds = [-Math.PI / 2, Math.PI / 2];
  }
  eval(u, v) {
    const cv = Math.cos(v), sv = Math.sin(v);
    return add(this.c, mul(add(mul(add(mul(this.U, Math.cos(u)), mul(this.V, Math.sin(u))), cv), mul(this.P, sv)), this.r));
  }
  inverse(p) {
    const d = sub(p, this.c);
    const z = dot(d, this.P), x = dot(d, this.U), y = dot(d, this.V);
    return [Math.atan2(y, x), Math.atan2(z, Math.hypot(x, y))];
  }
  isPole(v) { return Math.abs(Math.abs(v) - Math.PI / 2) < 1e-7; }
  naturalNormal(u, v) { const n = norm(sub(this.eval(u, v), this.c)); return this.inward ? mul(n, -1) : n; }
}

export class Torus {
  constructor(center, axis, R, r, uvOrigin) {
    this.kind = 'torus';
    this.c = center; this.n = norm(axis); this.R = R; this.r = Math.abs(r); this.inward = r < 0;
    let U = norm(uvOrigin);
    U = norm(sub(U, mul(this.n, dot(U, this.n))));
    this.U = U; this.V = cross(this.n, U);
    this.periodU = TAU; this.periodV = TAU;
    this.scaleU = Math.abs(R) + this.r; this.scaleV = this.r;
    this.curvedU = true; this.curvedV = true;
    this.vBounds = [-Infinity, Infinity];
  }
  eval(u, v) {
    const rad = add(mul(this.U, Math.cos(u)), mul(this.V, Math.sin(u)));
    return add(add(this.c, mul(rad, this.R + this.r * Math.cos(v))), mul(this.n, this.r * Math.sin(v)));
  }
  inverse(p) {
    const d = sub(p, this.c);
    const z = dot(d, this.n), x = dot(d, this.U), y = dot(d, this.V);
    const u = Math.atan2(y, x);
    const rho = Math.hypot(x, y);
    const v = Math.atan2(z, rho - this.R);
    return [u, v];
  }
  naturalNormal(u, v) {
    const rad = add(mul(this.U, Math.cos(u)), mul(this.V, Math.sin(u)));
    const tubeC = add(this.c, mul(rad, this.R));
    const n = norm(sub(this.eval(u, v), tubeC));
    return this.inward ? mul(n, -1) : n;
  }
}

export class SplineSurf {
  constructor(ns) {
    this.kind = 'spline'; this.ns = ns;
    this.periodU = ns.cu === 2 || ns.cu === 1 ? ns.u1 - ns.u0 : 0;
    this.periodV = ns.cv === 2 || ns.cv === 1 ? ns.v1 - ns.v0 : 0;
    this.curvedU = true; this.curvedV = true;
    this.vBounds = [-Infinity, Infinity];
    this.uRange = [ns.u0, ns.u1]; this.vRange = [ns.v0, ns.v1];
    // metric scale: approximate surface length per unit parameter
    const pu = [], pv = [];
    const um = (ns.u0 + ns.u1) / 2, vm = (ns.v0 + ns.v1) / 2;
    let lu = 0, lv = 0; const N = 16;
    let prev = ns.eval(ns.u0, vm);
    for (let i = 1; i <= N; i++) { const q = ns.eval(ns.u0 + (ns.u1 - ns.u0) * i / N, vm); lu += dist(prev, q); prev = q; }
    prev = ns.eval(um, ns.v0);
    for (let i = 1; i <= N; i++) { const q = ns.eval(um, ns.v0 + (ns.v1 - ns.v0) * i / N); lv += dist(prev, q); prev = q; }
    this.scaleU = (lu || 1) / ((ns.u1 - ns.u0) || 1);
    this.scaleV = (lv || 1) / ((ns.v1 - ns.v0) || 1);
    this._grid = null;
  }
  wrapU(u) { const P = this.periodU; if (!P) return u; const a = this.ns.u0; return a + (((u - a) % P) + P) % P; }
  wrapV(v) { const P = this.periodV; if (!P) return v; const a = this.ns.v0; return a + (((v - a) % P) + P) % P; }
  eval(u, v) { return this.ns.eval(this.wrapU(u), this.wrapV(v)); }
  grid() {
    if (this._grid) return this._grid;
    const ns = this.ns;
    const nu = Math.min(80, Math.max(12, ns.nu * 3)), nv = Math.min(80, Math.max(12, ns.nv * 3));
    const g = { nu, nv, uv: [], p: [] };
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
      const u = ns.u0 + (ns.u1 - ns.u0) * i / nu, v = ns.v0 + (ns.v1 - ns.v0) * j / nv;
      g.uv.push([u, v]); g.p.push(ns.eval(u, v));
    }
    return (this._grid = g);
  }
  inverse(p, hint) {
    let best = null, bd = Infinity;
    if (hint) {
      const r = this.newton(p, hint[0], hint[1]);
      const d = dist(this.ns.eval(r[0], r[1]), p);
      if (d < 1e-6 * (this.scaleU + this.scaleV) + 1e-9) return r;
      best = r; bd = d;
    }
    const g = this.grid();
    let bi = 0, gd = Infinity;
    for (let i = 0; i < g.p.length; i++) { const d = dist(g.p[i], p); if (d < gd) { gd = d; bi = i; } }
    const r = this.newton(p, g.uv[bi][0], g.uv[bi][1]);
    const d = dist(this.ns.eval(r[0], r[1]), p);
    if (d < bd) { best = r; bd = d; }
    return best;
  }
  newton(p, u, v) {
    const ns = this.ns;
    const hu = (ns.u1 - ns.u0) * 1e-6, hv = (ns.v1 - ns.v0) * 1e-6;
    for (let it = 0; it < 30; it++) {
      const s = this.eval(u, v);
      const su = mul(sub(this.eval(u + hu, v), this.eval(u - hu, v)), 1 / (2 * hu));
      const sv = mul(sub(this.eval(u, v + hv), this.eval(u, v - hv)), 1 / (2 * hv));
      const r = sub(s, p);
      const a = dot(su, su), b = dot(su, sv), c = dot(sv, sv);
      const e = dot(r, su), f = dot(r, sv);
      const det = a * c - b * b;
      if (Math.abs(det) < 1e-30) break;
      let du = -(c * e - b * f) / det, dv = -(a * f - b * e) / det;
      // damp
      const maxStepU = (ns.u1 - ns.u0) * 0.25, maxStepV = (ns.v1 - ns.v0) * 0.25;
      if (Math.abs(du) > maxStepU) du = Math.sign(du) * maxStepU;
      if (Math.abs(dv) > maxStepV) dv = Math.sign(dv) * maxStepV;
      u = this.periodU ? this.wrapU(u + du) : Math.min(ns.u1, Math.max(ns.u0, u + du));
      v = this.periodV ? this.wrapV(v + dv) : Math.min(ns.v1, Math.max(ns.v0, v + dv));
      if (Math.abs(du) < hu * 1e-3 && Math.abs(dv) < hv * 1e-3) break;
    }
    return [u, v];
  }
  naturalNormal(u, v) {
    const ns = this.ns;
    const hu = (ns.u1 - ns.u0) * 1e-5, hv = (ns.v1 - ns.v0) * 1e-5;
    const uu = this.periodU ? u : Math.min(ns.u1 - hu, Math.max(ns.u0 + hu, u)), vv = this.periodV ? v : Math.min(ns.v1 - hv, Math.max(ns.v0 + hv, v));
    const su = sub(this.eval(uu + hu, vv), this.eval(uu - hu, vv));
    const sv = sub(this.eval(uu, vv + hv), this.eval(uu, vv - hv));
    return norm(cross(su, sv));
  }
}


// Generic parametric surface given by an evaluation function on a box domain.
export class FuncSurf extends SplineSurf {
  constructor(f, u0, u1, v0, v1, periodU = 0, periodV = 0) {
    const ns = { eval: f, u0, u1, v0, v1, nu: 8, nv: 8, cu: periodU ? 2 : 0, cv: periodV ? 2 : 0 };
    super(ns);
    this.kind = 'spline';
  }
}
