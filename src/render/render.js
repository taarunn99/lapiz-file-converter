// Renders a sheet (model or layout) to a 2D device (canvas or PDF).
import { viewTransform, isPlanView, PAPERS, placePlot, PLOT_EDGE_MM } from '../core/sheets.js';
import { plotColorFallback } from './colorfallback.js';
import { drawOle, olePoints } from './oleDraw.js';
import { gradientShading } from './gradient.js';

let solidsMod = null;
export function setSolidsModule(m) { solidsMod = m; }

const MARGIN_MM = 8;

export function projector(vt) {
  const { A, t } = vt;
  return (x, y, z) => [A[0] * x + A[1] * y + A[2] * z + t[0], A[3] * x + A[4] * y + A[5] * z + t[1]];
}
export function opsTo2D(d, P) {
  const out = [];
  let i = 0;
  while (i < d.length) {
    const op = d[i];
    if (op === 0 || op === 1) { const q = P(d[i + 1], d[i + 2], d[i + 3]); out.push(op, q[0], q[1]); i += 4; }
    else if (op === 2) {
      const a = P(d[i + 1], d[i + 2], d[i + 3]), b = P(d[i + 4], d[i + 5], d[i + 6]), c = P(d[i + 7], d[i + 8], d[i + 9]);
      out.push(2, a[0], a[1], b[0], b[1], c[0], c[1]); i += 10;
    } else { out.push(3); i += 1; }
  }
  return out;
}

// ---- extents ----
function primPoints(p, cb) {
  if (p.t === 'path' || p.t === 'hatch') {
    const d = p.d; let i = 0;
    while (i < d.length) { const op = d[i]; const n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0; for (let k = 0; k < n; k++) cb(d[i + 1 + 3 * k], d[i + 2 + 3 * k], d[i + 3 + 3 * k]); i += 1 + 3 * n; }
  } else if (p.t === 'text') {
    const o = p.org; cb(o[0], o[1], o[2]);
    const L = Math.max(1, p.s.length * 0.6);
    cb(o[0] + p.ax[0] * L + p.ay[0], o[1] + p.ax[1] * L + p.ay[1], o[2] + p.ax[2] * L + p.ay[2]);
  } else if (p.t === 'point') cb(p.at[0], p.at[1], p.at[2]);
  else if (p.t === 'ole') olePoints(p, cb);
  else if (p.t === 'face') for (const q of p.pts) cb(q[0], q[1], q[2]);
  else if (p.t === 'acis' && solidsMod) {
    const e = solidsMod.solidExtents(p);
    if (e) { cb(e[0], e[1], e[2]); cb(e[3], e[4], e[5]); cb(e[0], e[4], e[2]); cb(e[3], e[1], e[5]); cb(e[0], e[1], e[5]); cb(e[3], e[4], e[2]); }
  }
}

export function viewExtents(prims, V, filter) {
  // returns robust bbox in view coords
  const boxes = [];
  for (const p of prims) {
    if (filter && !filter(p)) continue;
    let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
    primPoints(p, (x, y, z) => {
      const u = V.x[0] * x + V.x[1] * y + V.x[2] * z, v = V.y[0] * x + V.y[1] * y + V.y[2] * z;
      if (u < mnx) mnx = u; if (u > mxx) mxx = u; if (v < mny) mny = v; if (v > mxy) mxy = v;
    });
    let vis = null;
    if (p.clip) { // only the part inside a block clip (XCLIP) is visible; outliers are still judged on the whole prim
      const cb = clipExtents(p.clip, V);
      if (cb) { vis = [Math.max(mnx, cb[0]), Math.max(mny, cb[1]), Math.min(mxx, cb[2]), Math.min(mxy, cb[3])]; if (vis[0] > vis[2] || vis[1] > vis[3]) continue; }
    }
    if (isFinite(mnx) && isFinite(mny) && Math.abs(mnx) < 1e15 && Math.abs(mxy) < 1e15) { const b = [mnx, mny, mxx, mxy]; if (vis) b.v = vis; boxes.push(b); }
  }
  if (!boxes.length) return null;
  const full = boxes.reduce((a, b) => { b = b.v || b; return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]; }, [Infinity, Infinity, -Infinity, -Infinity]);
  if (boxes.length < 10) return { box: full, dropped: 0 };
  // Drop only isolated stray objects (e.g. one block 100 m from the building), never real groups such as schedules,
  // notes or title blocks: split the objects at empty gaps along x or y; a side holding very few objects is dropped
  // when its gap to the rest is wider than half the size of the rest. Repeated until nothing changes.
  const few = Math.max(3, Math.ceil(boxes.length * 0.002));
  const bboxOf = (arr) => arr.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
  let set = boxes;
  // first, single objects many times larger than the bulk of the drawing (broken hatch boundaries, stray long lines)
  {
    const cx = boxes.map(b => (b[0] + b[2]) / 2).sort((a, b) => a - b), cy = boxes.map(b => (b[1] + b[3]) / 2).sort((a, b) => a - b);
    const q = (arr, f) => arr[Math.floor((arr.length - 1) * f)];
    const Sq = Math.max(q(cx, 0.99) - q(cx, 0.01), q(cy, 0.99) - q(cy, 0.01));
    const huge = (b) => Math.max(b[2] - b[0], b[3] - b[1]) > 4 * Sq;
    if (Sq > 0) { const n = boxes.filter(huge).length; if (n && n <= few) set = boxes.filter(b => !huge(b)); }
  }
  for (let iter = 0, changed = true; changed && iter < 20; iter++) {
    changed = false;
    for (let ax = 0; ax < 2 && !changed; ax++) {
      const s = set.slice().sort((a, b) => a[ax] - b[ax]);
      let reach = s[0][ax + 2];
      for (let i = 1; i < s.length && !changed; i++) {
        const gap = s[i][ax] - reach;
        if (gap > 0 && (i <= few || s.length - i <= few)) {
          const keep = i <= few ? s.slice(i) : s.slice(0, i);
          const kb = bboxOf(keep);
          if (gap > 0.5 * Math.max(kb[2] - kb[0], kb[3] - kb[1])) { set = keep; changed = true; }
        }
        reach = Math.max(reach, s[i][ax + 2]);
      }
    }
  }
  return { box: bboxOf(set.map(b => b.v || b)), dropped: boxes.length - set.length }; // visible part of clipped prims
}

// ---- block clipping (XCLIP) ----
// Prims inside a clipped block reference carry p.clip = { d (3D path, world), evenodd, n (clip normal), parent }.
// A clip is exact when it is seen along its normal; in other views the block is drawn unclipped.
const alongNormal = (c, V) => Math.abs(V.z[0] * c.n[0] + V.z[1] * c.n[1] + V.z[2] * c.n[2]) > 0.999;
function clipExtents(c, V) {
  if (c._eV === V) return c._ebox;
  let box = c.parent ? clipExtents(c.parent, V) : null;
  if (alongNormal(c, V)) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    primPoints({ t: 'path', d: c.d }, (x, y, z) => {
      const u = V.x[0] * x + V.x[1] * y + V.x[2] * z, v = V.y[0] * x + V.y[1] * y + V.y[2] * z;
      if (u < b[0]) b[0] = u; if (u > b[2]) b[2] = u; if (v < b[1]) b[1] = v; if (v > b[3]) b[3] = v;
    });
    box = box ? [Math.max(box[0], b[0]), Math.max(box[1], b[1]), Math.min(box[2], b[2]), Math.min(box[3], b[3])] : b;
  }
  c._eV = V; c._ebox = box;
  return box;
}
// Keeps the device clip stack equal to the clip chain of the current prim (nested clips intersect).
function clipper(device, vt, P) {
  const stack = [];
  return {
    cur: null, box: null,
    set(c) {
      const chain = [];
      for (let k = c; k; k = k.parent) chain.unshift(k);
      let k = 0;
      while (k < stack.length && k < chain.length && stack[k] === chain[k]) k++;
      while (stack.length > k) { device.restore(); stack.pop(); }
      for (; k < chain.length; k++) {
        const ck = chain[k];
        device.save(); stack.push(ck);
        if (ck._vt !== vt) { ck._vt = vt; ck._ops = alongNormal(ck, vt.V) ? opsTo2D(ck.d, P) : null; ck._box = ck._ops ? opsBox(ck._ops) : null; }
        if (ck._ops) device.clip(ck._ops, ck.evenodd);
      }
      this.cur = c;
      // sheet-space box of the active clips: prims entirely outside it are not written (no hidden text or paths in the PDF)
      this.box = null;
      for (const ck of stack) if (ck._box) this.box = this.box ? [Math.max(this.box[0], ck._box[0]), Math.max(this.box[1], ck._box[1]), Math.min(this.box[2], ck._box[2]), Math.min(this.box[3], ck._box[3])] : ck._box;
    },
    // true when prim p certainly draws nothing inside the active clips (conservative box, 1.5 mm margin for line widths)
    hides(p) {
      const b = this.box;
      if (!b) return false;
      let q = null;
      if ((p.t === 'path' || p.t === 'hatch') && !p.widthW) q = opsBox(opsTo2D(p.d, P));
      else if (p.t === 'text') {
        const n = [...p.s].length * 1.2 + 0.5, o = p.org, ax = p.ax, ay = p.ay;
        const pts = [[-0.5, -0.5], [n, -0.5], [n, 1.5], [-0.5, 1.5]].map(([u, v]) => P(o[0] + ax[0] * u + ay[0] * v, o[1] + ax[1] * u + ay[1] * v, o[2] + ax[2] * u + ay[2] * v));
        q = [Math.min(...pts.map(t => t[0])), Math.min(...pts.map(t => t[1])), Math.max(...pts.map(t => t[0])), Math.max(...pts.map(t => t[1]))];
      }
      if (!q || !isFinite(q[0])) return false;
      const m = 1.5;
      return q[2] < b[0] - m || q[0] > b[2] + m || q[3] < b[1] - m || q[1] > b[3] + m;
    },
  };
}
function opsBox(ops) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < ops.length;) {
    const op = ops[i]; const n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let k = 0; k < n; k++) { const x = ops[i + 1 + 2 * k], y = ops[i + 2 + 2 * k]; if (x < b[0]) b[0] = x; if (x > b[2]) b[2] = x; if (y < b[1]) b[1] = y; if (y > b[3]) b[3] = y; }
    i += 1 + 2 * n;
  }
  return b;
}

// ---- styling ----
function makeStyler(drawing, opts, dashScaleMM) {
  const lwDefault = drawing.lwDefault || 0.25;
  const LT = drawing.LTSCALE || 1;
  const pc = opts.plotColor || plotColorFallback;
  return (p, scaleMM) => {
    const col = pc(p.color, opts.colorMode, opts.ctb, p);
    let lw = p.lw == null ? lwDefault : p.lw;
    if (opts.ctb && opts.plotLineweight) { const l = opts.plotLineweight(p.color, opts.colorMode, opts.ctb, p); if (l != null) lw = l; }
    if (opts.plotLineweights === false) lw = 0; // page setup does not plot lineweights: thinnest line
    if (opts.screenLw) { // on-screen Model sheet (engine.js screenLwOf): pixel widths as AutoCAD's Model tab
      const v = opts.screenLw, px = 1 / v.pxPerMM;
      lw = v.display ? Math.max(Math.min(lw, lw * v.fitPxPerMM / v.pxPerMM), px) : px;
    }
    let dash = null;
    if (p.dash && opts.linetypes !== false) {
      const f = LT * dashScaleMM;
      dash = [];
      let total = 0;
      for (const v of p.dash) { const L = Math.abs(v) * f; total += L; dash.push(v === 0 ? 0 : L); }
      // build on/off array starting with "on"
      const arr = [];
      let on = true;
      for (const v of p.dash) {
        const isOn = v >= 0;
        const L = Math.abs(v) * f;
        if (isOn === on) { arr.push(L); on = !on; }
        else { if (arr.length) arr[arr.length - 1] += L; else { arr.push(0, L); on = true; continue; } }
      }
      if (arr.length % 2) arr.push(0);
      dash = total > 0.05 ? arr : null;
    }
    const style = { stroke: p.stroke === false ? null : col, lw, dash, phase: 0, cap: dash && dash.some(v => v === 0) ? 'round' : 'butt', join: 'round', fill: null, evenodd: p.evenodd !== false, alpha: p.tr ? 1 - p.tr : 1 };
    if (p.widthW) { style.lw = Math.max(p.widthW * scaleMM, lw); style.cap = 'butt'; style.join = 'miter'; }
    if (p.fill) style.fill = col;
    if (p.fill && opts.ctb && opts.plotFillStyle) { const f = opts.plotFillStyle(p.color, opts.ctb, p); if (f && f !== 'solid') style.fillStyle = f; }
    return style;
  };
}

// ---- drawing primitives ----
// ctx.slice (optional, sliced drawing): the loop yields the share of prims done whenever ctx.slice.due() says
// the page needs the thread back. Without it the generator never yields; renderSheet runs it straight through.
function* drawPrims(prims, vt, device, styler, ctx) {
  const P = projector(vt);
  const scale = vt.scale;
  const solids = [];
  const clips = clipper(device, vt, P);
  const slice = ctx.slice || null;
  let count = 0;
  for (const p of prims) {
    if (slice && (++count & 3) === 0 && slice.due()) yield count / prims.length;
    if (ctx.frozen && ctx.frozen.size && p.layers && p.layers.some(l => ctx.frozen.has(l))) continue;
    if ((p.clip || null) !== clips.cur) clips.set(p.clip || null);
    if (p.clip && clips.box && clips.hides(p)) continue;
    switch (p.t) {
      case 'path': {
        const st = styler(p, scale);
        const ops = opsTo2D(p.d, P);
        let shading = null;
        if (p.gradient) {
          const gc = (c) => ctx.colorMode === 'mono' ? [0, 0, 0] : ctx.colorMode === 'gray' ? gray(c) : c;
          shading = device.gradientFill ? gradientShading(p.gradient, P, gc) : null;
          st.fill = gc(p.gradient.colors[0]);
        }
        if (p.fill && !p.stroke) st.stroke = null;
        if (!p.fill && !st.stroke) break;
        if (p.holes && p.holes.length) { device.save(); clipHoles(device, p.holes, ops, P); }
        if (shading) device.gradientFill(ops, st.evenodd, shading, st.alpha);
        else if (st.fillStyle && st.fill && !p.gradient) { fillStyled(device, ops, st); if (st.stroke) device.path(ops, { ...st, fill: null }); }
        else device.path(ops, st);
        if (p.holes && p.holes.length) device.restore();
        break;
      }
      case 'hatch': {
        const st = styler(p, scale);
        const clip = opsTo2D(p.d, P);
        if (device.isOutside && device.isOutside(clip)) break; // PDF: boundary outside the viewport, nothing shows
        device.save();
        device.clip(clip, true);
        clipHoles(device, p.holes, clip, P);
        // group by dash pattern
        const groups = new Map();
        for (const ln of p.lines) {
          const a = P(...ln.p0), b = P(...ln.p1);
          let dash = null, extend = 0;
          const wl = Math.hypot(ln.p1[0] - ln.p0[0], ln.p1[1] - ln.p0[1], ln.p1[2] - ln.p0[2]);
          const pl = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const k = wl > 0 ? pl / wl : scale;
          if (ln.dash) {
            const arr = []; let on = true;
            for (const v of ln.dash) {
              const isOn = v >= 0, L = Math.abs(v) * k;
              if (isOn === on) { arr.push(L); on = !on; } else if (arr.length) arr[arr.length - 1] += L; else { arr.push(0, L); on = true; }
            }
            if (arr.length % 2) arr.push(0);
            const tot = arr.reduce((s, v) => s + v, 0);
            if (tot > 0.05) { dash = arr; extend = (ln.phase || 0) * k; }
          }
          const key = dash ? dash.map(v => v.toFixed(4)).join(',') : '-';
          let g = groups.get(key); if (!g) { g = { dash, ops: [] }; groups.set(key, g); }
          let sx = a[0], sy = a[1];
          if (extend && pl > 0) { sx -= (b[0] - a[0]) / pl * extend; sy -= (b[1] - a[1]) / pl * extend; }
          g.ops.push(0, sx, sy, 1, b[0], b[1]);
        }
        for (const g of groups.values()) {
          device.path(g.ops, { ...st, fill: null, dash: g.dash, phase: 0, cap: g.dash && g.dash.some(v => v === 0) ? 'round' : 'butt', hatch: true });
        }
        device.restore();
        break;
      }
      case 'text': {
        const o = P(...p.org);
        const x1 = P(p.org[0] + p.ax[0], p.org[1] + p.ax[1], p.org[2] + p.ax[2]);
        const y1 = P(p.org[0] + p.ay[0], p.org[1] + p.ay[1], p.org[2] + p.ay[2]);
        const m = [x1[0] - o[0], x1[1] - o[1], y1[0] - o[0], y1[1] - o[1], o[0], o[1]];
        const sz = Math.hypot(m[2], m[3]);
        if (sz < 0.01) break; // too small to see at any zoom of interest (<0.01 mm em)
        const st = styler(p, scale);
        device.text(p.s, p.font, m, st.stroke || [0, 0, 0], st.alpha, p.actual);
        break;
      }
      case 'point': {
        const st = styler(p, scale);
        const c = P(...p.at);
        const mode = p.mode | 0;
        let size = p.size > 0 ? p.size * scale : (p.rel < 0 ? -p.rel / 100 * ctx.heightMM : ctx.heightMM * 0.05);
        const h = size / 2;
        const ops = [];
        const base = mode & 7;
        if (base === 0) { const r = Math.max(st.lw, 0.1) / 2; device.path(circleOps(c, r), { ...st, stroke: null, fill: st.stroke }); }
        if (base === 2) ops.push(0, c[0] - h, c[1], 1, c[0] + h, c[1], 0, c[0], c[1] - h, 1, c[0], c[1] + h);
        if (base === 3) ops.push(0, c[0] - h, c[1] - h, 1, c[0] + h, c[1] + h, 0, c[0] - h, c[1] + h, 1, c[0] + h, c[1] - h);
        if (base === 4) ops.push(0, c[0], c[1], 1, c[0], c[1] + h);
        if (mode & 32) ops.push(...circleOps(c, h));
        if (mode & 64) ops.push(0, c[0] - h, c[1] - h, 1, c[0] + h, c[1] - h, 1, c[0] + h, c[1] + h, 1, c[0] - h, c[1] + h, 3);
        if (ops.length) device.path(ops, { ...st, dash: null });
        break;
      }
      case 'xline': {
        const st = styler(p, scale);
        const a = P(...p.p), b = P(p.p[0] + p.dir[0], p.p[1] + p.dir[1], p.p[2] + p.dir[2]);
        const seg = clipInfinite(a, [b[0] - a[0], b[1] - a[1]], ctx.clipRect, p.ray);
        if (seg) device.path([0, seg[0], seg[1], 1, seg[2], seg[3]], st);
        break;
      }
      case 'ole': drawOle(p, P, device, ctx.colorMode); break;
      case 'acis': solids.push(p); break;
      case 'face': break;
      default: break;
    }
  }
  clips.set(null);
  if (solids.length && solidsMod) {
    const groups = new Map(); // solids of clipped block references are drawn inside their clip
    for (const s of solids) { const k = s.clip || null; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
    for (const [c, list] of groups) {
      clips.set(c);
      try {
        solidsMod.drawSolids(list, vt, device, { visualStyle: ctx.visualStyle, styleFor: (p) => styler(p, scale), clipRectMM: ctx.clipRect, tolMM: 0.05, isolines: ctx.isolines });
      } catch (e) { if (ctx.warn) ctx.warn('3D: ' + e.message); }
    }
    clips.set(null);
  }
}

function gray(c) { const l = Math.round(0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]); return [l, l, l]; }
// Plot style fill styles (fillPatterns.ctb): solids, solid hatches and other filled areas plot with a line or
// dot pattern (1 mm on paper) instead of solid ink.
function fillStyled(device, ops, st) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < ops.length;) {
    const op = ops[i], n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let k = 0; k < n; k++) { const x = ops[i + 1 + 2 * k], y = ops[i + 2 + 2 * k]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    i += 1 + 2 * n;
  }
  if (!(x1 > x0) && !(y1 > y0)) return;
  const f = st.fillStyle;
  let s = 1;
  while (((x1 - x0) / s + 1) * ((y1 - y0) / s + 1) > 200000) s *= 2;
  const lines = [], dots = [];
  const family = (deg) => {
    const a = deg * Math.PI / 180, dx = Math.cos(a), dy = Math.sin(a), nx = -dy, ny = dx;
    const cs = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const dn = cs.map(c => c[0] * nx + c[1] * ny), dt = cs.map(c => c[0] * dx + c[1] * dy);
    const t0 = Math.min(...dt), t1 = Math.max(...dt);
    for (let d = Math.ceil(Math.min(...dn) / s) * s; d <= Math.max(...dn); d += s) lines.push(0, nx * d + dx * t0, ny * d + dy * t0, 1, nx * d + dx * t1, ny * d + dy * t1);
  };
  const squares = (size, every) => {
    for (let i = Math.floor(x0 / s); i * s <= x1; i++) for (let j = Math.floor(y0 / s); j * s <= y1; j++) {
      if (every && ((i + j) & 1)) continue;
      const x = i * s, y = j * s;
      dots.push(0, x, y, 1, x + size, y, 1, x + size, y + size, 1, x, y + size, 3);
    }
  };
  if (f === 'horizontal' || f === 'crosshatch') family(0);
  if (f === 'vertical' || f === 'crosshatch') family(90);
  if (f === 'slantright' || f === 'diamonds') family(45);
  if (f === 'slantleft' || f === 'diamonds') family(135);
  if (f === 'checkerboard') squares(s, true);
  if (f === 'squaredots') squares(s / 4, false);
  device.save();
  device.clip(ops, st.evenodd);
  if (lines.length) device.path(lines, { stroke: st.fill, lw: 0.1, dash: null, fill: null, cap: 'butt', join: 'miter', alpha: st.alpha });
  if (dots.length) device.path(dots, { stroke: null, fill: st.fill, lw: 0, dash: null, cap: 'butt', join: 'miter', alpha: st.alpha, evenodd: false });
  device.restore();
}
// Hatch text box loops stay unfilled: clip to the outside of each one (even-odd of a rectangle around both paths).
function clipHoles(device, holes, ops, P) {
  if (!holes || !holes.length) return;
  for (const h of holes) {
    const ho = opsTo2D(h, P);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const o of [ops, ho]) {
      for (let i = 0; i < o.length;) {
        const n = o[i] === 0 || o[i] === 1 ? 1 : o[i] === 2 ? 3 : 0;
        for (let k = 0; k < n; k++) { const x = o[i + 1 + 2 * k], y = o[i + 2 + 2 * k]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        i += 1 + 2 * n;
      }
    }
    if (!isFinite(x0) || !ho.length) continue;
    x0 -= 1; y0 -= 1; x1 += 1; y1 += 1;
    device.clip([0, x0, y0, 1, x1, y0, 1, x1, y1, 1, x0, y1, 3, ...ho], true);
  }
}
function circleOps(c, r) {
  const k = 0.5522847498 * r, [x, y] = c;
  return [0, x + r, y, 2, x + r, y + k, x + k, y + r, x, y + r, 2, x - k, y + r, x - r, y + k, x - r, y, 2, x - r, y - k, x - k, y - r, x, y - r, 2, x + k, y - r, x + r, y - k, x + r, y, 3];
}
function clipInfinite(a, d, rect, ray) {
  if (!rect) return null;
  let t0 = ray ? 0 : -Infinity, t1 = Infinity;
  const [x0, y0, x1, y1] = rect;
  const clip = (p, q) => { if (Math.abs(p) < 1e-15) return q >= 0; const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } return true; };
  if (!clip(-d[0], a[0] - x0) || !clip(d[0], x1 - a[0]) || !clip(-d[1], a[1] - y0) || !clip(d[1], y1 - a[1])) return null;
  if (!isFinite(t0) || !isFinite(t1)) return null;
  return [a[0] + d[0] * t0, a[1] + d[1] * t0, a[0] + d[0] * t1, a[1] + d[1] * t1];
}

// true when any primitive has a point inside box (view coordinates)
function anyPrimIn(prims, V, a) {
  for (const p of prims) {
    if (p.t === 'xline') continue;
    let hit = false;
    primPoints(p, (x, y, z) => {
      if (hit) return;
      const u = V.x[0] * x + V.x[1] * y + V.x[2] * z, v = V.y[0] * x + V.y[1] * y + V.y[2] * z;
      if (u >= a[0] && u <= a[2] && v >= a[1] && v <= a[3]) hit = true;
    });
    if (hit) return true;
  }
  return false;
}

// ---- sheet geometry (computed once per sheet) ----
export function sheetGeometry(drawing, sheet, opts = {}) {
  if (sheet.kind === 'model') {
    const prims = sheet.getPrims();
    const vw = sheet.view;
    const probe = viewTransform(vw.dir, vw.twist, [0, 0, 0], 1, [0, 0], [0, 0]);
    const ext = viewExtents(prims, probe.V, (p) => p.t !== 'xline' && !p.meshFace);
    let box = ext ? ext.box : [0, 0, 297, 210];
    // paper
    let paper = opts.modelPaper || sheet.paperChoice || 'auto';
    // "auto" with a Model page setup that names an output device: plot what AutoCAD plots (plot area, paper, scale,
    // offset). Otherwise (template page setup "none_device", or a chosen paper size): fit the whole drawing.
    // The Model sheet always shows the whole drawing (robust extents): the Model tab's own plot window is not
    // applied, because its coordinates could not be checked against AutoCAD output (see sheets.js modelPlot).
    const mp = null;
    const area = mp && mp.area && anyPrimIn(prims, probe.V, mp.area) ? mp.area : null;
    if (area) box = area;
    let w = Math.max(box[2] - box[0], 1e-9), h = Math.max(box[3] - box[1], 1e-9);
    if (mp && mp.page) {
      const P = mp.page;
      const sc = P.fit ? Math.min((P.pr[2] - P.pr[0]) / w, (P.pr[3] - P.pr[1]) / h) : P.mmPerUnit;
      const [px, py] = placePlot(P, w * sc, h * sc);
      const cView = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
      const vt = viewTransform(vw.dir, vw.twist, [0, 0, 0], sc, cView, [px + w * sc / 2, py + h * sc / 2]);
      const e = PLOT_EDGE_MM;
      const pc = area ? [Math.max(P.pr[0], px - e), Math.max(P.pr[1], py - e), Math.min(P.pr[2], px + w * sc + e), Math.min(P.pr[3], py + h * sc + e)] : P.pr.slice();
      return { widthMM: P.pw, heightMM: P.ph, plotClip: pc, items: [{ prims, vt, clipRect: [0, 0, P.pw, P.ph], dashScale: sc, visualStyle: vw.visualStyle, frozen: null }], dropped: ext ? ext.dropped : 0 };
    }
    let pw, ph;
    if (paper === 'auto') {
      const ps = sheet.layout && sheet.layout.plotSettings;
      if (ps && ps.paperWidth > 50 && ps.paperHeight > 50 && Math.max(ps.paperWidth, ps.paperHeight) >= 297) { pw = ps.paperWidth; ph = ps.paperHeight; }
      else { pw = 297; ph = 420; }
      // A3 minimum, scale up for large drawings is handled by vector output anyway
    } else { [pw, ph] = PAPERS[paper] || PAPERS.A3; }
    // orientation to match drawing
    if ((w > h) !== (pw > ph)) { const t = pw; pw = ph; ph = t; }
    const sc = Math.min((pw - 2 * MARGIN_MM) / w, (ph - 2 * MARGIN_MM) / h);
    const cView = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
    const vt = viewTransform(vw.dir, vw.twist, [0, 0, 0], sc, cView, [pw / 2, ph / 2]);
    return { widthMM: pw, heightMM: ph, items: [{ prims, vt, clipRect: [0, 0, pw, ph], dashScale: sc, visualStyle: vw.visualStyle, frozen: null }], dropped: ext ? ext.dropped : 0 };
  }
  // layout
  const u = sheet.unitMM, o = sheet.origin;
  const W = sheet.widthMM, H = sheet.heightMM;
  const items = [];
  const PS = drawing.header.PSLTSCALE ?? 1;
  for (const vp of sheet.viewports) {
    const sc = (vp.h / (vp.viewHeight || vp.h)) * u;
    const cPaper = [(vp.center[0] - o[0]) * u, (vp.center[1] - o[1]) * u];
    const vt = viewTransform(vp.dir, vp.twist, vp.target, sc, vp.viewCenter, cPaper);
    const rect = [cPaper[0] - vp.w * u / 2, cPaper[1] - vp.h * u / 2, cPaper[0] + vp.w * u / 2, cPaper[1] + vp.h * u / 2];
    items.push({ model: true, vp, vt, clipRect: rect, dashScale: PS ? u : sc, visualStyle: vp.visualStyle || (isPlanView(vp.dir) ? null : null), frozen: vp.frozen });
  }
  const pvt = viewTransform([0, 0, 1], 0, [0, 0, 0], u, [0, 0], [-o[0] * u, -o[1] * u]);
  items.push({ paper: true, vt: pvt, clipRect: [0, 0, W, H], dashScale: u });
  return { widthMM: W, heightMM: H, items, plotClip: sheet.plotClip || null };
}

export function renderSheet(drawing, sheet, device, opts = {}) {
  const it = renderSheetSteps(drawing, sheet, device, opts, null);
  let r;
  while (!(r = it.next()).done);
  return r.value;
}
// The same drawing in time slices: slice.due() true = give the thread back (the generator yields), the caller resumes
// it (engine.js). Paper space is compiled in slices too when the sheet has not been drawn before.
export function renderSheetSliced(drawing, sheet, device, opts, slice) {
  return renderSheetSteps(drawing, sheet, device, opts, slice);
}
function* paperPrims(sheet, slice) {
  if (!sheet._paper) {
    const p = slice && sheet.getPaperPrimsG ? yield* sheet.getPaperPrimsG(slice) : sheet.getPaperPrims();
    if (!sheet._paper) sheet._paper = p;
  }
  return sheet._paper;
}
function* renderSheetSteps(drawing, sheet, device, opts, slice) {
  const g = opts.geometry || sheetGeometry(drawing, sheet, opts);
  device.begin(g.widthMM, g.heightMM);
  const warn = opts.warn;
  // only the printable area / plot area of the page prints (AutoCAD plot window, margins)
  const pcl = g.plotClip;
  if (pcl) { device.save(); device.clip([0, pcl[0], pcl[1], 1, pcl[2], pcl[1], 1, pcl[2], pcl[3], 1, pcl[0], pcl[3], 3], false); }
  for (const it of g.items) {
    const prims = it.paper ? yield* paperPrims(sheet, slice) : it.model ? (slice && sheet.getModelPrimsG ? yield* sheet.getModelPrimsG(slice) : sheet.getModelPrims()) : it.prims;
    const styler = makeStyler(drawing, opts, it.dashScale);
    device.save();
    if (it.model) {
      // clip to viewport (non rectangular boundary if available)
      let clipOps = null;
      if (it.vp.clipHandle) {
        const paper = yield* paperPrims(sheet, slice);
        const cp = paper.find(p => p.handle && String(p.handle).toUpperCase() === String(it.vp.clipHandle).toUpperCase() && p.t === 'path');
        const pv = g.items.find(x => x.paper);
        if (cp && pv) clipOps = opsTo2D(cp.d, projector(pv.vt));
      }
      const r = it.clipRect;
      device.clip(clipOps || [0, r[0], r[1], 1, r[2], r[1], 1, r[2], r[3], 1, r[0], r[3], 3], false);
    }
    // PDF: a viewport that lies wholly off the sheet shows nothing, skip its model
    if (!(it.model && device.isClipEmpty && device.isClipEmpty())) yield* drawPrims(prims, it.vt, device, styler, { frozen: it.frozen, clipRect: it.clipRect, visualStyle: it.visualStyle, heightMM: g.heightMM, colorMode: opts.colorMode, warn, isolines: drawing.extra && drawing.extra.ISOLINES, slice });
    device.restore();
    if (it.model) {
      // viewport frame (plotted unless its layer is off / not plottable)
      const ve = it.vp.entity;
      const L = drawing.layers.get(ve.layer || '0');
      if (ve.isVisible !== false && (!L || (!L.off && !L.frozen && !(drawing.noPlot && drawing.noPlot(L))))) {
        const r = it.clipRect;
        const col = { rgb: L ? (L.colorIndex === 256 ? [0, 0, 0] : null) : null, aci: ve.colorIndex > 0 && ve.colorIndex < 256 ? ve.colorIndex : (L ? Math.abs(L.colorIndex) : 7) };
        const pc = opts.plotColor || plotColorFallback;
        const rgb = pc({ rgb: col.rgb || [0, 0, 0], aci: col.aci }, opts.colorMode, opts.ctb, { layers: [ve.layer || '0'], handle: ve.handle });
        if (!it.vp.clipHandle) device.path([0, r[0], r[1], 1, r[2], r[1], 1, r[2], r[3], 1, r[0], r[3], 3], { stroke: rgb, lw: opts.plotLineweights === false ? 0 : (drawing.lwDefault || 0.25), dash: null, fill: null, cap: 'butt', join: 'miter', alpha: 1 });
      }
    }
  }
  if (pcl) device.restore();
  return device.end();
}
