// HATCH boundary + pattern line generation.
import { apply, applyDir, Path3, arcToPath } from './math3.js';
import { nurbsFrom } from './spline.js';

const TAU = Math.PI * 2;

// returns list of loops, each a list of 2D points (OCS), approximated finely for bbox; plus exact Path3 in WCS
export function buildHatch(e, M, z) {
  const loops2d = [];
  const path = new Path3();
  for (const bp of e.boundaryPaths || []) {
    if (bp.vertices) {
      const vs = bp.vertices; if (vs.length < 2) continue;
      const pts = [];
      path.moveTo(apply(M, vs[0].x, vs[0].y, z));
      const n = vs.length;
      for (let i = 0; i < n; i++) {
        const a = vs[i], b = vs[(i + 1) % n];
        if (i === n - 1 && !bp.isClosed && !(a.x === vs[0].x && a.y === vs[0].y)) { /* implicit close */ }
        pts.push([a.x, a.y]);
        const bulge = bp.hasBulge ? (a.bulge || 0) : 0;
        if (i === n - 1 && Math.hypot(a.x - b.x, a.y - b.y) < 1e-12) continue;
        segTo(path, M, z, a, b, bulge, pts);
      }
      path.close();
      loops2d.push(pts);
    } else if (bp.edges) {
      // build segments, then chain
      const segs = [];
      for (const ed of bp.edges) {
        const s = edgeSegment(ed);
        if (s && s.length >= 2) segs.push(s);
      }
      if (!segs.length) continue;
      const chain = chainSegments(segs);
      for (const loop of chain) {
        loop.forEach((p, i) => { const w = apply(M, p[0], p[1], z); if (i === 0) path.moveTo(w); else path.lineTo(w); });
        path.close();
        loops2d.push(loop);
      }
    }
  }
  if (!loops2d.length) return null;
  const solid = e.solidFill === 1 || /^solid$/i.test(e.patternName || '');
  const lines = solid ? [] : patternLines(e, loops2d, M, z);
  return { boundary: path.d, lines, solid, loops2d };
}

function segTo(path, M, z, a, b, bulge, pts) {
  if (!bulge) { path.lineTo(apply(M, b.x, b.y, z)); return; }
  const th = 4 * Math.atan(bulge);
  const dx = b.x - a.x, dy = b.y - a.y, ch = Math.hypot(dx, dy);
  if (ch < 1e-15) return;
  const r = ch / (2 * Math.sin(th / 2));
  const h = r * Math.cos(th / 2);
  const cx = (a.x + b.x) / 2 - dy / ch * h, cy = (a.y + b.y) / 2 + dx / ch * h;
  const a0 = Math.atan2(a.y - cy, a.x - cx);
  const R = Math.abs(r);
  arcToPath(path, apply(M, cx, cy, z), applyDir(M, R, 0, 0), applyDir(M, 0, R, 0), a0, a0 + th, false);
  const n = Math.max(2, Math.ceil(Math.abs(th) / (Math.PI / 32)));
  for (let i = 1; i < n; i++) { const t = a0 + th * i / n; pts.push([cx + R * Math.cos(t), cy + R * Math.sin(t)]); }
}

function edgeSegment(ed) {
  switch (ed.type) {
    case 1: return [[ed.start.x, ed.start.y], [ed.end.x, ed.end.y]];
    case 2: {
      let s = ed.startAngle, t = ed.endAngle;
      if (Math.abs(s) > TAU * 1.01 || Math.abs(t) > TAU * 1.01) { s = s * Math.PI / 180; t = t * Math.PI / 180; }
      if (ed.isCCW === false) { const s2 = TAU - t, t2 = TAU - s; s = s2; t = t2; }
      while (t <= s) t += TAU;
      const n = Math.max(4, Math.ceil((t - s) / (Math.PI / 90)));
      const out = []; for (let i = 0; i <= n; i++) { const a = s + (t - s) * i / n; out.push([ed.center.x + ed.radius * Math.cos(a), ed.center.y + ed.radius * Math.sin(a)]); }
      if (ed.isCCW === false) out.reverse();
      return out;
    }
    case 3: {
      let s = ed.startAngle, t = ed.endAngle;
      if (Math.abs(s) > TAU * 1.01 || Math.abs(t) > TAU * 1.01) { s = s * Math.PI / 180; t = t * Math.PI / 180; }
      if (ed.isCCW === false) { const s2 = TAU - t, t2 = TAU - s; s = s2; t = t2; }
      while (t <= s) t += TAU;
      const mx = ed.end.x, my = ed.end.y, ratio = ed.lengthOfMinorAxis;
      const R = Math.hypot(mx, my); const ux = mx, uy = my, vx = -my * ratio, vy = mx * ratio;
      void R;
      // ellipse params from angles
      const par = (a) => Math.atan2(Math.sin(a) / (ratio || 1), Math.cos(a));
      let ps = par(s), pt = par(t); while (pt <= ps) pt += TAU;
      if (Math.abs((t - s) - TAU) < 1e-9) pt = ps + TAU;
      const n = Math.max(8, Math.ceil((pt - ps) / (Math.PI / 90)));
      const out = []; for (let i = 0; i <= n; i++) { const a = ps + (pt - ps) * i / n; out.push([ed.center.x + ux * Math.cos(a) + vx * Math.sin(a), ed.center.y + uy * Math.cos(a) + vy * Math.sin(a)]); }
      if (ed.isCCW === false) out.reverse();
      return out;
    }
    case 4: {
      try {
        let cps = ed.controlPoints || [];
        if (!cps.length && ed.fitDatum && ed.fitDatum.length) return ed.fitDatum.map(p => [p.x, p.y]);
        const w = cps.map(p => p.weight ?? 1);
        const nc = nurbsFrom(ed.degree || 3, ed.knots || [], cps, w);
        const n = Math.max(16, cps.length * 8);
        const out = []; for (let i = 0; i <= n; i++) { const q = nc.eval(nc.t0 + (nc.t1 - nc.t0) * i / n); out.push([q[0], q[1]]); }
        return out;
      } catch (e) { return null; }
    }
  }
  return null;
}

function chainSegments(segs) {
  const loops = [];
  const used = new Array(segs.length).fill(false);
  const close = (a, b, tol) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
  let ext = 0; for (const s of segs) for (const p of s) ext = Math.max(ext, Math.abs(p[0]), Math.abs(p[1]));
  const tol = Math.max(1e-9, ext * 1e-7);
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    let loop = segs[i].slice();
    let grew = true;
    while (grew) {
      grew = false;
      const end = loop[loop.length - 1];
      if (loop.length > 2 && close(end, loop[0], tol * 10)) break;
      let best = -1, rev = false, bd = Infinity;
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        const s = segs[j];
        const d1 = Math.hypot(s[0][0] - end[0], s[0][1] - end[1]), d2 = Math.hypot(s[s.length - 1][0] - end[0], s[s.length - 1][1] - end[1]);
        if (d1 < bd) { bd = d1; best = j; rev = false; }
        if (d2 < bd) { bd = d2; best = j; rev = true; }
      }
      if (best >= 0 && bd <= Math.max(tol * 1000, ext * 1e-5)) {
        used[best] = true;
        const s = rev ? segs[best].slice().reverse() : segs[best];
        loop = loop.concat(s.slice(1));
        grew = true;
      }
    }
    loops.push(loop);
  }
  return loops;
}

function patternLines(e, loops, M, z) {
  const defs = e.definitionLines || [];
  if (!defs.length) return [];
  let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
  for (const l of loops) for (const p of l) { if (p[0] < mnx) mnx = p[0]; if (p[1] < mny) mny = p[1]; if (p[0] > mxx) mxx = p[0]; if (p[1] > mxy) mxy = p[1]; }
  const corners = [[mnx, mny], [mxx, mny], [mxx, mxy], [mnx, mxy]];
  const out = [];
  let budget = 200000;
  for (const d of defs) {
    let ang = d.angle || 0;
    if (Math.abs(ang) > TAU * 1.01) ang = ang * Math.PI / 180;
    const dir = [Math.cos(ang), Math.sin(ang)], nrm = [-dir[1], dir[0]];
    const base = [d.base.x, d.base.y], off = [d.offset.x, d.offset.y];
    const spacing = off[0] * nrm[0] + off[1] * nrm[1];
    if (Math.abs(spacing) < 1e-12) continue;
    const shiftAlong = off[0] * dir[0] + off[1] * dir[1];
    const bn = base[0] * nrm[0] + base[1] * nrm[1];
    let lo = Infinity, hi = -Infinity;
    for (const c of corners) { const v = c[0] * nrm[0] + c[1] * nrm[1]; lo = Math.min(lo, v); hi = Math.max(hi, v); }
    let k0 = Math.ceil((lo - bn) / spacing), k1 = Math.floor((hi - bn) / spacing);
    if (k0 > k1) { const t = k0; k0 = k1; k1 = t; }
    const count = k1 - k0 + 1;
    if (count > budget) { k1 = k0 + budget; }
    budget -= Math.max(0, count);
    const dashes = (d.dashLengths || []).slice(0, d.numberOfDashLengths || (d.dashLengths || []).length);
    const patLen = dashes.reduce((s, v) => s + Math.abs(v), 0);
    const wd = applyDir(M, dir[0], dir[1], 0);
    const scl = Math.hypot(wd[0], wd[1], wd[2]) || 1;
    const dashW = dashes.length && patLen > 0 ? dashes.map(v => v * scl) : null;
    for (let k = k0; k <= k1; k++) {
      const q = [base[0] + off[0] * k, base[1] + off[1] * k];
      let tmin = Infinity, tmax = -Infinity;
      for (const c of corners) { const t = (c[0] - q[0]) * dir[0] + (c[1] - q[1]) * dir[1]; tmin = Math.min(tmin, t); tmax = Math.max(tmax, t); }
      // clip to the boundary to skip lines that miss it entirely
      const ints = intersectLine(loops, q, dir);
      if (ints.length < 2) continue;
      const a = Math.max(tmin, ints[0]), b = Math.min(tmax, ints[ints.length - 1]);
      if (!(b > a)) continue;
      const p0 = [q[0] + dir[0] * a, q[1] + dir[1] * a], p1 = [q[0] + dir[0] * b, q[1] + dir[1] * b];
      let phase = 0;
      if (dashW) { const L = patLen; phase = (((a % L) + L) % L) * scl; }
      out.push({ p0: apply(M, p0[0], p0[1], z), p1: apply(M, p1[0], p1[1], z), dash: dashW, phase });
      void shiftAlong;
    }
  }
  return out;
}

function intersectLine(loops, q, dir) {
  const ts = [];
  for (const l of loops) {
    for (let i = 0, j = l.length - 1; i < l.length; j = i++) {
      const a = l[j], b = l[i];
      const ex = b[0] - a[0], ey = b[1] - a[1];
      const den = dir[0] * ey - dir[1] * ex;
      if (Math.abs(den) < 1e-15) continue;
      const wx = a[0] - q[0], wy = a[1] - q[1];
      const t = (wx * ey - wy * ex) / den;
      const s = (wx * dir[1] - wy * dir[0]) / den;
      if (s >= 0 && s <= 1) ts.push(t);
    }
  }
  ts.sort((x, y) => x - y);
  return ts;
}
