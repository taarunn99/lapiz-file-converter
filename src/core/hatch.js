// HATCH boundary + pattern line generation.
import { apply, applyDir, Path3, arcToPath } from './math3.js';
import { nurbsFrom } from './spline.js';
import { ACI } from './colors.js';

const TAU = Math.PI * 2;

// Boundary path type flags (DXF 92) and hatch styles (DXF 75), as AutoCAD defines them.
const LOOP_EXTERNAL = 1, LOOP_TEXTBOX = 8, LOOP_OUTERMOST = 16;
// Which loops take part in the fill for each hatch style: 0 Normal (odd parity, all loops), 1 Outer (external and
// outermost loops only), 2 Ignore (external loops only). Text box loops are never filled (see buildHatch).
function fillLoopsFor(paths, style) {
  const own = paths.filter(bp => !(bp.boundaryPathTypeFlag & LOOP_TEXTBOX));
  const mask = style === 1 ? (LOOP_EXTERNAL | LOOP_OUTERMOST) : style === 2 ? LOOP_EXTERNAL : 0;
  if (!mask) return own;
  const sel = own.filter(bp => bp.boundaryPathTypeFlag & mask);
  return sel.length ? sel : own; // loops without these flags (other writers): keep all, as before
}

// returns list of loops, each a list of 2D points (OCS), approximated finely for bbox; plus exact Path3 in WCS.
// holes: one WCS path per text box loop; the renderer keeps those areas unfilled whatever the island nesting.
export function buildHatch(e, M, z) {
  const paths = e.boundaryPaths || [];
  const fillSet = new Set(fillLoopsFor(paths, e.hatchStyle | 0));
  const holes = [];
  const loops2d = [];
  let path = new Path3();
  for (const bp of paths) {
    const isText = (bp.boundaryPathTypeFlag & LOOP_TEXTBOX) !== 0;
    if (!isText && !fillSet.has(bp)) continue;
    const main = path, mainLoops = loops2d.length;
    if (isText) path = new Path3();
    loopTo(bp, path, loops2d, M, z);
    if (isText) { if (path.d.length) holes.push(path.d); path = main; loops2d.length = mainLoops; }
  }
  if (!loops2d.length) return null;
  const solid = e.solidFill === 1 || /^solid$/i.test(e.patternName || '');
  const lines = solid ? [] : patternLines(e, loops2d, M, z);
  return { boundary: path.d, lines, solid, loops2d, holes };
}

function loopTo(bp, path, loops2d, M, z) {
  {
    if (bp.vertices) {
      const vs = bp.vertices; if (vs.length < 2) return;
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
      if (!segs.length) return;
      const chain = chainSegments(segs);
      for (const loop of chain) {
        loop.forEach((p, i) => { const w = apply(M, p[0], p[1], z); if (i === 0) path.moveTo(w); else path.lineTo(w); });
        path.close();
        loops2d.push(loop);
      }
    }
  }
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

// Arc and ellipse edge angles: LibreDWG gives radians for both sources (DWG stores radians; its DXF reader converts
// groups 50/51 from degrees). Clockwise edges (isCCW 0, libredwg-web gives a number 0/1) are stored as 2*PI - angle,
// so values up to 4*PI are normal. Ellipse edge angles are real angles, turned into ellipse parameters below.
function edgeSegment(ed) {
  const ccw = !(ed.isCCW === false || ed.isCCW === 0);
  switch (ed.type) {
    case 1: return [[ed.start.x, ed.start.y], [ed.end.x, ed.end.y]];
    case 2: {
      let s = ed.startAngle, t = ed.endAngle;
      if (!ccw) { const s2 = TAU - t, t2 = TAU - s; s = s2; t = t2; }
      if (!(Math.abs(s) <= 1e3 && Math.abs(t) <= 1e3)) { s %= TAU; t %= TAU; if (!(isFinite(s) && isFinite(t))) return null; } // damaged angle
      while (t <= s) t += TAU;
      const n = Math.max(4, Math.ceil((t - s) / (Math.PI / 90)));
      const out = []; for (let i = 0; i <= n; i++) { const a = s + (t - s) * i / n; out.push([ed.center.x + ed.radius * Math.cos(a), ed.center.y + ed.radius * Math.sin(a)]); }
      if (!ccw) out.reverse();
      return out;
    }
    case 3: {
      let s = ed.startAngle, t = ed.endAngle;
      if (!ccw) { const s2 = TAU - t, t2 = TAU - s; s = s2; t = t2; }
      if (!(Math.abs(s) <= 1e3 && Math.abs(t) <= 1e3)) { s %= TAU; t %= TAU; if (!(isFinite(s) && isFinite(t))) return null; } // damaged angle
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
      if (!ccw) out.reverse();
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
    const ang = d.angle || 0; // radians for DWG and DXF input (LibreDWG converts DXF group 53)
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

// ---- gradient fill ----
// Returns { name, colors:[c1,c2], shift, o, u, w, a, b, d } or null. The gradient is shaded in a frame made of the
// fill loops' extent along the gradient angle (u) and across it (w, to the left of u), about the middle of that
// extent, in OCS (a, b = half extents along u and w; d = half diagonal of the OCS bounding box). o is the frame
// centre and u, w the WCS images of one OCS unit along each axis. One colour gradients blend colour 1 with the same
// colour at the hatch's luminance (tint) value: 0 black, 1 white.
export function hatchGradient(e, loops2d, M, z, fallback) {
  const cols = (e.gradientColors || []).map(gc => gradColor(gc, fallback));
  if (!cols.length) return null;
  const c1 = cols[0];
  const c2 = e.gradientColorFlag === 1 || !cols[1] ? withLuminance(c1, e.colorTint) : cols[1];
  const th = e.gradientRotation || 0, cs = Math.cos(th), sn = Math.sin(th);
  let u0 = Infinity, u1 = -Infinity, w0 = Infinity, w1 = -Infinity, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const l of loops2d) for (const p of l) {
    const u = p[0] * cs + p[1] * sn, w = -p[0] * sn + p[1] * cs;
    if (u < u0) u0 = u; if (u > u1) u1 = u; if (w < w0) w0 = w; if (w > w1) w1 = w;
    if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
  }
  const a = (u1 - u0) / 2, b = (w1 - w0) / 2;
  const base = { name: 'LINEAR', colors: [c1, c2] };
  if (!(a > 1e-9 && b > 1e-9 && isFinite(a) && isFinite(b))) return base;
  const mu = (u0 + u1) / 2, mw = (w0 + w1) / 2;
  return {
    ...base, name: String(e.gradientName || 'LINEAR').trim().toUpperCase(),
    shift: Math.max(0, Math.min(1, e.gradientDefinition || 0)),
    o: apply(M, mu * cs - mw * sn, mu * sn + mw * cs, z), u: applyDir(M, cs, sn, 0), w: applyDir(M, -sn, cs, 0),
    a, b, d: Math.hypot((x1 - x0) / 2, (y1 - y0) / 2),
  };
}

// DWG gradient colours carry the CMC method byte (0xC2 true colour, 0xC3 ACI, 0xC0/0xC1 by layer/block); DXF gives the
// plain 24-bit value of group 421. ACI 7 plots black on paper.
function gradColor(gc, fallback) {
  const fb = () => (fallback && fallback.aci === 7 ? [0, 0, 0] : (fallback && fallback.rgb) || [0, 0, 0]);
  const aci = (i) => (i === 7 ? [0, 0, 0] : ACI[i] || fb());
  const v = gc && gc.rgb;
  if (typeof v === 'number') {
    const m = (v >>> 24) & 255;
    if (m === 0xC3) return aci(v & 255);
    if (m === 0xC0 || m === 0xC1) return fb();
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }
  if (gc && gc.colorIndex > 0 && gc.colorIndex < 256) return aci(gc.colorIndex);
  return fb();
}

// same hue and saturation (HSL), lightness = L
function withLuminance(c, L) {
  L = Math.max(0, Math.min(1, L == null ? 1 : L));
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), dd = mx - mn, l0 = (mx + mn) / 2;
  const S = dd === 0 ? 0 : dd / (1 - Math.abs(2 * l0 - 1));
  const C = (1 - Math.abs(2 * L - 1)) * S, m = L - C / 2;
  return [r, g, b].map(v => Math.round((m + C * (dd > 0 ? (v - mn) / dd : 0)) * 255));
}
