// Query index of one sheet: hit testing, object snaps, object information, outlines and "area at a point", from the
// exact geometry of the entities (entgeom.js), never from the drawn Bezier approximations.
// Built lazily and in time slices (about 10 ms each) from the compiled primitives: each primitive carries its source
// entity (p.src) and its placement (p.cx: block transform M, block chain), see scene.js mkBase.
import { entityGeometry, dimLinearFactor } from './entgeom.js';
import { mapCurve, curveLength, pointAt, range, startPoint, endPoint, isCircle, principal, paramAtLength, TAU, V, sampleCurve } from './curves.js';
import { nearest, perpFeet, intersect, pointInPoly, polygonOf, distToPoly } from './ops2d.js';
import { sheetToView, worldToView, viewContains, isPlan, viewsAt, pointThrough, pickView } from './sheetinfo.js';
import { apply, mmul, ocsMatrix } from '../math3.js';
import { traceGen, runSync, runSliced } from './boundary.js';

const ANNO = new Set(['DIMENSION', 'ACAD_TABLE', 'TABLE', 'MULTILEADER']);
const POINT_KINDS = ['endpoint', 'intersection', 'midpoint', 'center', 'quadrant', 'node', 'insertion'];
const ALL_MODES = ['endpoint', 'midpoint', 'center', 'quadrant', 'node', 'insertion', 'intersection', 'perpendicular', 'nearest'];
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const nextTask = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r))
  : (typeof MessageChannel !== 'undefined' ? (() => { const ch = new MessageChannel(), q = []; ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); }; return () => new Promise(r => { q.push(r); ch.port2.postMessage(0); }); })() : () => new Promise(r => setTimeout(r, 0)));

// The entity and place an object stands for: dimensions, tables and multileaders are one object with everything
// drawn from their blocks; anything else is the entity itself in its block placement.
function annoCtx(cx) { for (let c = cx; c; c = c.parent) if (c.ins && ANNO.has(c.ins.type)) return c; return null; }

export class QueryIndex {
  constructor(doc, S, opts = {}) {
    this.doc = doc; this.S = S; this.fonts = opts.fonts || null;
    this.views = S.views.concat(S.paperView ? [S.paperView] : []);
    this.n = 0;
    this.cap = 1024;
    this.oView = new Int16Array(this.cap); this.oStart = new Int32Array(this.cap); this.oEnd = new Int32Array(this.cap);
    this.box = new Float64Array(this.cap * 4);
    this.geo = new Map(); // id -> exact geometry (lazy)
    this.clipPolys = new Map();
    this.handleMap = null;
  }
  grow() {
    const c = this.cap * 2;
    const g = (A, k) => { const B = new A.constructor(c * k); B.set(A); return B; };
    this.oView = g(this.oView, 1); this.oStart = g(this.oStart, 1); this.oEnd = g(this.oEnd, 1); this.box = g(this.box, 4);
    this.cap = c;
  }
  primsOf(vi) {
    const v = this.views[vi], sh = this.S.sheet;
    if (v.space === 'paper') return sh._paper || (sh._paper = sh.getPaperPrims());
    return sh.kind === 'model' ? sh.getPrims() : sh.getModelPrims();
  }
  key(p) {
    const a = annoCtx(p.cx);
    if (a) return [a.ins, a.parent];
    let e = p.src;
    if (e && e.type === 'MTEXT' && e.handle != null) { const r = this.realEntity(e); if (r) e = r; }
    return [e, p.cx];
  }
  realEntity(e) {
    if (!this.handleMap) {
      const m = new Map(), db = this.doc.drawing.db;
      for (const x of db.entities || []) if (x.handle != null) m.set(String(x.handle), x);
      for (const b of db.tables.BLOCK_RECORD.entries) for (const x of b.entities || []) { if (x.handle != null && !m.has(String(x.handle))) m.set(String(x.handle), x); for (const a of x.attribs || []) if (a.handle != null) m.set(String(a.handle), a); }
      this.handleMap = m;
    }
    const r = this.handleMap.get(String(e.handle));
    return r && r !== e && r.type !== 'MTEXT' ? r : null;
  }

  // ---------- build ----------
  async build(onProgress) {
    let t0 = now();
    const slice = async (f) => { if (now() - t0 > 10) { if (onProgress) try { onProgress({ phase: 'index', fraction: f, message: 'Preparing measuring' }); } catch (e) { /* ignore */ } await nextTask(); t0 = now(); } };
    const fonts = this.fonts;
    for (let vi = 0; vi < this.views.length; vi++) {
      const v = this.views[vi];
      const prims = this.primsOf(vi);
      const A = v.vt.A, T = v.vt.t;
      const r = v.rect, frozen = v.frozen && v.frozen.size ? v.frozen : null;
      let curKey0 = null, curKey1 = null, id = -1;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      const P = (x, y, z) => { const X = A[0] * x + A[1] * y + A[2] * z + T[0], Y = A[3] * x + A[4] * y + A[5] * z + T[1]; if (X < bx0) bx0 = X; if (X > bx1) bx1 = X; if (Y < by0) by0 = Y; if (Y > by1) by1 = Y; };
      const flush = () => {
        if (id < 0) return;
        // a dimension's definition points can lie well away from the lines it draws: the object's box must hold
        // them, or a snap zoomed in on a definition point would not find the dimension
        if (curKey0 && curKey0.type === 'DIMENSION') {
          try { for (const w of entityGeometry(curKey0, (curKey1 && curKey1.M) || [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], { lite: true }).nodes) P(w[0], w[1], w[2] || 0); } catch (e) { /* keep the drawn box */ }
        }
        const b = this.box, k = id * 4;
        b[k] = bx0; b[k + 1] = by0; b[k + 2] = bx1; b[k + 3] = by1;
        // not visible in this view: drop it
        if (!(bx1 >= r[0] && bx0 <= r[2] && by1 >= r[1] && by0 <= r[3]) || !isFinite(bx0)) this.n--;
        id = -1;
      };
      for (let i = 0; i < prims.length; i++) {
        if ((i & 255) === 255) await slice((vi + i / prims.length) / this.views.length);
        const p = prims[i];
        if (!p.src && p.t !== 'xline') continue;
        if (p.t === 'face' && p.meshFace) continue;
        if (frozen && p.layers && p.layers.some(l => frozen.has(l))) continue;
        const [k0, k1] = this.key(p);
        if (id < 0 || k0 !== curKey0 || k1 !== curKey1 || this.oView[id] !== vi) {
          flush();
          if (this.n >= this.cap) this.grow();
          id = this.n++;
          this.oView[id] = vi; this.oStart[id] = i; this.oEnd[id] = i + 1;
          curKey0 = k0; curKey1 = k1;
          bx0 = by0 = Infinity; bx1 = by1 = -Infinity;
        } else this.oEnd[id] = i + 1;
        if (p.t === 'acis' || p.t === 'xline') { bx0 = Math.min(bx0, r[0]); by0 = Math.min(by0, r[1]); bx1 = Math.max(bx1, r[2]); by1 = Math.max(by1, r[3]); }
        else primBox(p, P, fonts, r);
      }
      flush();
    }
    // grid (cells of about the median object size, at most 1024 x 1024), CSR layout; objects spanning many cells
    // are kept in a short list checked for every query
    const n = this.n, W = this.S.W, H = this.S.H;
    const side = Math.max(4, Math.min(1024, Math.ceil(Math.sqrt(n / 2))));
    this.gx = side; this.gy = side; this.cw = W / side || 1; this.ch = H / side || 1;
    const counts = new Int32Array(side * side + 1);
    const big = [];
    const cellsOf = (id, cb) => {
      const b = this.box, k = id * 4;
      const i0 = Math.max(0, Math.floor(b[k] / this.cw)), i1 = Math.min(side - 1, Math.floor(b[k + 2] / this.cw));
      const j0 = Math.max(0, Math.floor(b[k + 1] / this.ch)), j1 = Math.min(side - 1, Math.floor(b[k + 3] / this.ch));
      if (i1 < i0 || j1 < j0) return false;
      if ((i1 - i0 + 1) * (j1 - j0 + 1) > 64) return null;
      for (let j = j0; j <= j1; j++) for (let ii = i0; ii <= i1; ii++) cb(j * side + ii);
      return true;
    };
    for (let id = 0; id < n; id++) {
      if ((id & 1023) === 1023) await slice(1);
      const r = cellsOf(id, (c) => { counts[c + 1]++; });
      if (r === null) big.push(id);
    }
    for (let c = 0; c < side * side; c++) counts[c + 1] += counts[c];
    const fill = new Int32Array(counts[side * side]);
    const pos = counts.slice(0, side * side);
    for (let id = 0; id < n; id++) {
      if ((id & 1023) === 1023) await slice(1);
      cellsOf(id, (c) => { fill[pos[c]++] = id; });
    }
    this.cellStart = counts; this.cellIds = fill; this.big = Int32Array.from(big);
    this.perView = new Int32Array(this.views.length);
    for (let id = 0; id < n; id++) this.perView[this.oView[id]]++;
    this.stamp = new Uint32Array(n); this.stampN = 0;
    return this;
  }

  candidates(x0, y0, x1, y1) {
    const out = [];
    if (!this.cellIds) return out;
    if (++this.stampN === 0xffffffff) { this.stamp.fill(0); this.stampN = 1; }
    const st = this.stamp, s = this.stampN, b = this.box;
    const take = (id) => {
      if (st[id] === s) return; st[id] = s;
      const k = id * 4;
      if (b[k] <= x1 && b[k + 2] >= x0 && b[k + 1] <= y1 && b[k + 3] >= y0) out.push(id);
    };
    const i0 = Math.max(0, Math.floor(x0 / this.cw)), i1 = Math.min(this.gx - 1, Math.floor(x1 / this.cw));
    const j0 = Math.max(0, Math.floor(y0 / this.ch)), j1 = Math.min(this.gy - 1, Math.floor(y1 / this.ch));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const c = j * this.gx + i; for (let q = this.cellStart[c]; q < this.cellStart[c + 1]; q++) take(this.cellIds[q]); }
    for (const id of this.big) take(id);
    return out;
  }

  // ---------- exact geometry of an object (lazy) ----------
  geom(id) {
    let G = this.geo.get(id);
    if (G) return G;
    const vi = this.oView[id], v = this.views[vi], prims = this.primsOf(vi);
    const p0 = prims[this.oStart[id]];
    const [ent, place] = this.key(p0);
    const M = (place && place.M) || [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
    const own = ent ? entityGeometry(ent, M, { lite: true }) : { curves: [], nodes: [], ins: [], geom: {}, exact: true };
    const parts = [];
    const anno = ent && ANNO.has(ent.type);
    if (anno) {
      // the lines, arcs and solids drawn from the dimension / table / leader block
      const seen = new Set();
      for (let i = this.oStart[id]; i < this.oEnd[id]; i++) {
        const p = prims[i];
        if (!p.src || p.src === ent || seen.has(p.src)) continue;
        seen.add(p.src);
        if (p.src.type === 'MTEXT' || p.src.type === 'TEXT' || p.src.type === 'ATTRIB') continue;
        const g = entityGeometry(p.src, p.cx.M, { lite: true });
        if (g.curves.length || g.nodes.length) parts.push(g);
      }
    }
    // 2D curves in view coordinates (world / paper units, view axes)
    const Vw = v.V;
    const F = [Vw.x[0], Vw.y[0], 0, Vw.x[1], Vw.y[1], 0, Vw.x[2], Vw.y[2], 0, 0, 0, 0];
    const all = [own, ...parts];
    const curves = [];
    for (const g of all) for (const c of g.curves) curves.push({ c3: c, c2: mapCurve(c, F), g });
    // infinite lines: the part inside the view's rectangle
    if (own.infinite) {
      const r = v.rect, a = sheetToView(v, r[0], r[1]), b = sheetToView(v, r[2], r[3]);
      const p2 = worldToView(v, own.infinite.p), q2 = worldToView(v, V.add(own.infinite.p, own.infinite.d));
      const d2 = [q2[0] - p2[0], q2[1] - p2[1]];
      const seg = clipLine(p2, d2, [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])], own.infinite.ray);
      if (seg) {
        const c3 = { k: 'L', a: V.add(own.infinite.p, V.mul(own.infinite.d, seg[0])), b: V.add(own.infinite.p, V.mul(own.infinite.d, seg[1])) };
        curves.push({ c3, c2: mapCurve(c3, F), g: own, noEnds: !own.infinite.ray || seg[0] > 0, noEnd2: true });
      }
    }
    // text: the boxes of its runs
    const boxes = [];
    const fonts = this.fonts;
    for (let i = this.oStart[id]; i < this.oEnd[id]; i++) {
      const p = prims[i];
      if (p.t !== 'text') continue;
      const w = fonts ? fonts.width(p.s, p.font) : [...p.s].length * 0.6;
      const fm = fonts ? fonts.metrics(p.font) : { cap: 0.7, desc: 0.2 };
      const q = [[0, -(fm.desc || 0.2)], [w, -(fm.desc || 0.2)], [w, fm.cap || 0.7], [0, fm.cap || 0.7]].map(([u, t]) => worldToView(v, [p.org[0] + p.ax[0] * u + p.ay[0] * t, p.org[1] + p.ax[1] * u + p.ay[1] * t, p.org[2] + p.ax[2] * u + p.ay[2] * t]));
      boxes.push(q);
    }
    const loops = (own.loops || []).map(L => polygonOf(L.map(c => mapCurve(c, F)), 16));
    G = { ent, place, M, own, parts, curves, boxes, loops, v, vi, clips: p0.clip || null, filled: !!(ent && (ent.type === 'HATCH' || ent.type === 'SOLID' || ent.type === 'TRACE')) };
    if (this.geo.size > 5000) this.geo.clear(); // memory: keep only recent objects
    this.geo.set(id, G);
    return G;
  }
  // lengths, areas and the rest of the properties (computed when asked for)
  full(G) {
    if (!G.fullG) G.fullG = G.ent ? (G.own.lazy || G.own.geom.length === undefined ? entityGeometry(G.ent, G.M) : G.own) : G.own;
    return G.fullG;
  }
  // a point (view coordinates of the object's view) is seen: inside the view's clip and every block clip
  visible(G, q) {
    const v = G.v;
    if (G.v.space === 'model' && this.S.kind !== 'model') {
      const X = q[0] * v.s + v.t[0], Y = q[1] * v.s + v.t[1];
      if (!viewContains(v, X, Y)) return false;
    }
    for (let c = G.clips; c; c = c.parent) {
      const Vw = v.V;
      if (Math.abs(Vw.z[0] * c.n[0] + Vw.z[1] * c.n[1] + Vw.z[2] * c.n[2]) <= 0.999) continue; // drawn unclipped in this view
      const key = c;
      let polys = this.clipPolys.get(key);
      if (!polys || polys.v !== v) {
        polys = [];
        let cur = null;
        for (let i = 0; i < c.d.length;) {
          const op = c.d[i];
          if (op === 0) { cur = []; polys.push(cur); cur.push(worldToView(v, [c.d[i + 1], c.d[i + 2], c.d[i + 3]])); i += 4; }
          else if (op === 1) { cur.push(worldToView(v, [c.d[i + 1], c.d[i + 2], c.d[i + 3]])); i += 4; }
          else if (op === 2) i += 10; else i += 1;
        }
        polys.v = v;
        this.clipPolys.set(key, polys);
      }
      let ins = false;
      for (const P of polys) if (pointInPoly(P, q[0], q[1])) ins = !ins;
      if (!ins) return false;
    }
    return true;
  }

  // Does view vi show anything? perView counts every object whose box reaches into the view, also objects cut away
  // by a block's clip (XCLIP) or outside a clipped view's outline; here at least one point of an object's outline
  // must be seen (the index's own visibility test). Cached per index (the index is rebuilt when layers change).
  viewShows(vi) {
    if (!this.perView || !(this.perView[vi] > 0)) return false;
    if (!this._shows) this._shows = new Map();
    if (this._shows.has(vi)) return this._shows.get(vi);
    const v = this.views[vi];
    let shows = false;
    for (let id = 0; id < this.n && !shows; id++) {
      if (this.oView[id] !== vi) continue;
      let G = null;
      try { G = this.geom(id); } catch (e) { G = null; }
      if (!G) continue;
      // nothing can cut it away: its box reaches into the view's rectangle
      if (!G.clips && !(v.clip && v.space === 'model' && this.S.kind !== 'model')) { shows = true; break; }
      let ol = [];
      try { ol = this.outline(id) || []; } catch (e) { ol = []; }
      if (!ol.some(pl => pl && pl.length)) { shows = true; break; } // nothing to test (a picture): counted as seen
      for (const pl of ol) {
        for (let k = 0; k < pl.length && !shows; k++) {
          const a = pl[k], b = pl[k + 1] || a, steps = b === a ? 1 : 16;
          for (let j = 0; j < steps && !shows; j++) if (this.visible(G, sheetToView(v, a[0] + (b[0] - a[0]) * j / steps, a[1] + (b[1] - a[1]) * j / steps))) shows = true;
        }
        if (shows) break;
      }
    }
    this._shows.set(vi, shows);
    return shows;
  }

  // ---------- queries ----------
  // A free (unsnapped) point: the drawing coordinates under a sheet point. Where two or more views of the model
  // overlap, the view is the one that shows something there: views showing nothing are skipped, then the view of the
  // nearest object within reach (up to 40 sheet mm) wins. When that still cannot tell, the point is read on the paper
  // and marked overlap: true, so a measurement never silently uses the wrong view's scale.
  freePoint(xmm, ymm) {
    const S = this.S, doc = this.doc;
    if (!isFinite(xmm) || !isFinite(ymm)) return null;
    let vs = viewsAt(S, xmm, ymm);
    if (vs.length <= 1) { const v = vs[0] || pickView(S, xmm, ymm); return v ? pointThrough(doc, S, v, xmm, ymm) : null; }
    const vi = (v) => this.views.indexOf(v);
    // views that show nothing here (nothing in them, or all of it cut away by a clip) are skipped
    const shown = this.perView ? vs.filter(v => this.viewShows(vi(v))) : vs;
    if (shown.length === 1) return pointThrough(doc, S, shown[0], xmm, ymm);
    if (shown.length === 0) return pointThrough(doc, S, vs[vs.length - 1], xmm, ymm);
    vs = shown;
    const ids = new Set(vs.map(vi));
    for (const tol of [2, 8, 40]) {
      const hits = this.hitTest(xmm, ymm, tol, { limit: 50 }).filter(h => ids.has(this.oView[h.id]));
      if (!hits.length) continue;
      const near = hits[0], others = hits.filter(h => this.oView[h.id] !== this.oView[near.id]);
      // two views with objects equally close: cannot tell
      if (others.length && others[0].dist - near.dist < 1e-6) break;
      return pointThrough(doc, S, this.views[this.oView[near.id]], xmm, ymm);
    }
    const p = S.paperView ? pointThrough(doc, S, S.paperView, xmm, ymm) : pointThrough(doc, S, vs[vs.length - 1], xmm, ymm);
    p.overlap = true;
    return p;
  }

  hitTest(xmm, ymm, tolMM = 2, opts = {}) {
    const limit = opts.limit || 20;
    const res = [];
    for (const id of this.candidates(xmm - tolMM, ymm - tolMM, xmm + tolMM, ymm + tolMM)) {
      const G = this.geom(id), v = G.v;
      const q = sheetToView(v, xmm, ymm);
      const tol = tolMM / v.s;
      let best = Infinity, at = null;
      for (const cu of G.curves) { const r = nearest(cu.c2, q); if (r && r.d < best) { best = r.d; at = r.p; } }
      for (const pts of [G.own.nodes, G.own.ins]) for (const p of pts) { const w = worldToView(v, p); const d = Math.hypot(w[0] - q[0], w[1] - q[1]); if (d < best) { best = d; at = w; } }
      for (const bq of G.boxes) { const d = pointInPoly(bq, q[0], q[1]) ? 0 : distToPoly(bq, q[0], q[1]); if (d < best) { best = d; at = q; } }
      if (G.filled && best > tol * 0.999) { let ins = false; for (const P of G.loops) if (pointInPoly(P, q[0], q[1])) ins = !ins; if (ins) { best = tol * 0.999; at = q; } }
      if (!(best <= tol) || !at || !this.visible(G, at)) continue;
      res.push({ id, dist: best * v.s });
    }
    res.sort((a, b) => a.dist - b.dist);
    return res.slice(0, limit);
  }

  snap(xmm, ymm, tolMM = 2, opts = {}) {
    const modes = new Set(opts.modes || ALL_MODES);
    const cands = [];
    const ids = this.candidates(xmm - tolMM, ymm - tolMM, xmm + tolMM, ymm + tolMM);
    const near = []; // curves near the cursor (for intersections)
    const add = (id, G, kind, w3, extra) => {
      const v = G.v, q = worldToView(v, w3);
      const X = q[0] * v.s + v.t[0], Y = q[1] * v.s + v.t[1];
      const d = Math.hypot(X - xmm, Y - ymm);
      if (d > tolMM) return;
      if (!this.visible(G, q)) return;
      cands.push({ id, G, kind, w3, X, Y, d, ...extra });
    };
    for (const id of ids) {
      const G = this.geom(id), v = G.v;
      if (G.own.noSnap) continue;
      const q = sheetToView(v, xmm, ymm), tol = tolMM / v.s;
      for (const cu of G.curves) {
        const c = cu.c3, c2 = cu.c2;
        const nr = nearest(c2, q);
        if (!nr || nr.d > tol) continue;
        near.push({ id, G, cu, nr });
        const [ta, tb] = range(c);
        const fullA = c.k === 'A' && Math.abs(Math.abs(tb - ta) - TAU) < 1e-12;
        if (modes.has('endpoint') && !fullA && !cu.noEnds) { add(id, G, 'endpoint', startPoint(c)); if (!cu.noEnd2) add(id, G, 'endpoint', endPoint(c)); }
        if (modes.has('midpoint') && !fullA && !cu.noEnds) {
          let m, exact = true;
          if (c.k === 'L') m = [(c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2, ((c.a[2] || 0) + (c.b[2] || 0)) / 2];
          else if (c.k === 'A' && isCircle(c)) m = pointAt(c, (ta + tb) / 2);
          else if (c.k === 'A') { const L = curveLength(c); m = pointAt(c, paramAtLength(c, L.value / 2, L.value)); }
          else {
            // splines: only when a rough midpoint (from samples) is near the cursor, then the exact one
            const S = sampleCurve(c2, 16); let tot = 0; const acc = [0];
            for (let k = 1; k < S.length; k++) { tot += Math.hypot(S[k][1] - S[k - 1][1], S[k][2] - S[k - 1][2]); acc.push(tot); }
            let k = acc.findIndex(x => x >= tot / 2); if (k < 0) k = S.length - 1;
            if (Math.hypot(S[k][1] - q[0], S[k][2] - q[1]) <= 3 * tol + (acc[k] - (acc[k - 1] || 0))) { const L = curveLength(c); m = pointAt(c, paramAtLength(c, L.value / 2, L.value)); exact = false; }
          }
          if (m) add(id, G, 'midpoint', m, { exact });
        }
        if (c.k === 'A') {
          if (modes.has('center')) add(id, G, 'center', c.c);
          if (modes.has('quadrant')) {
            const base = isCircle(c) ? 0 : principal(c).ta;
            for (let k = 0; k < 4; k++) {
              const t = base + k * Math.PI / 2;
              const tt = inRange(c, t);
              if (tt != null) add(id, G, 'quadrant', pointAt(c, tt));
            }
          }
        }
        if (modes.has('nearest')) cands.push({ id, G, kind: 'nearest', t: nr.t, c3: c, d: nr.d * v.s, late: 2 });
      }
      // centres of circles and arcs are offered when the cursor is on the curve (as AutoCAD does)
      if (modes.has('node')) for (const p of G.own.nodes) add(id, G, 'node', p);
      if (modes.has('node')) for (const g of G.parts) for (const p of g.nodes) add(id, G, 'node', p);
      if (modes.has('insertion')) {
        for (const p of G.own.ins) add(id, G, 'insertion', p);
        const top = outerInsert(G.place);
        if (top) add(id, G, 'insertion', top.p);
      }
      if (modes.has('center') && !G.curves.length) { /* nothing */ }
    }
    if (modes.has('intersection') && near.length > 1) {
      // the curves closest to the cursor only (dense places would otherwise mean thousands of pairs)
      near.sort((a, b) => a.nr.d * a.G.v.s - b.nr.d * b.G.v.s);
      const nn = Math.min(near.length, 24);
      for (let i = 0; i < nn; i++) for (let j = i + 1; j < nn; j++) {
        const a = near[i], b = near[j];
        if (a.G.v !== b.G.v) continue;
        const v = a.G.v, q = sheetToView(v, xmm, ymm), tl = tolMM / v.s;
        const win = [q[0] - tl, q[1] - tl, q[0] + tl, q[1] + tl];
        // pieces of one polyline meet at their vertices: those are endpoints, not intersections
        if (a.id === b.id && a.G.own.polyline) continue;
        let xs;
        try { xs = intersect(a.cu.c2, b.cu.c2, win); } catch (e) { xs = []; }
        for (const r of xs) {
          const w3 = pointAt(a.cu.c3, r.t1);
          const exact = isAnalytic(a.cu.c2, b.cu.c2);
          add(a.id, a.G, 'intersection', w3, { exact, ids: [a.id, b.id] });
        }
      }
    }
    // the best point kind nearest the cursor
    const pts = cands.filter(c => !c.late);
    let pick = null;
    if (pts.length) {
      pts.sort((a, b) => a.d - b.d || POINT_KINDS.indexOf(a.kind) - POINT_KINDS.indexOf(b.kind));
      pick = pts[0];
    }
    if (!pick && modes.has('center')) {
      // cursor on a circle or arc: its centre
      const on = near.filter(n => n.cu.c3.k === 'A').sort((a, b) => a.nr.d - b.nr.d)[0];
      if (on) { const v = on.G.v, q = worldToView(v, on.cu.c3.c); if (this.visible(on.G, q)) pick = { id: on.id, G: on.G, kind: 'center', w3: on.cu.c3.c, d: on.nr.d * v.s }; }
    }
    if (!pick && modes.has('perpendicular') && opts.from) {
      let best = null;
      for (const n of near) {
        const v = n.G.v;
        const f = fromView(this, opts.from, v);
        if (!f) continue;
        for (const r of perpFeet(n.cu.c2, f)) {
          const X = r.p[0] * v.s + v.t[0], Y = r.p[1] * v.s + v.t[1], d = Math.hypot(X - xmm, Y - ymm);
          if (d <= tolMM && (!best || d < best.d) && this.visible(n.G, r.p)) best = { id: n.id, G: n.G, kind: 'perpendicular', w3: pointAt(n.cu.c3, r.t), d, exact: n.cu.c2.k === 'L' || (n.cu.c2.k === 'A' && isCircle(n.cu.c2)) };
        }
      }
      pick = best;
    }
    if (!pick && modes.has('nearest')) {
      const ns = cands.filter(c => c.kind === 'nearest').sort((a, b) => a.d - b.d);
      for (const c of ns) { const w3 = pointAt(c.c3, c.t); const q = worldToView(c.G.v, w3); if (this.visible(c.G, q)) { pick = { ...c, w3, exact: false }; break; } }
    }
    if (!pick) return null;
    const v = pick.G.v, q = worldToView(v, pick.w3);
    const exact = pick.kind === 'nearest' ? false : pick.exact !== false && pick.G.own.exact !== false || ['endpoint', 'center', 'node', 'insertion'].includes(pick.kind);
    return {
      xmm: q[0] * v.s + v.t[0], ymm: q[1] * v.s + v.t[1], kind: pick.kind,
      world: { x: pick.w3[0], y: pick.w3[1], z: pick.w3[2] || 0 }, space: v.space, viewportId: v.id, id: pick.id,
      exact, units: v.unitsName, unitsPerMM: 1 / v.s, ...(pick.ids ? { ids: pick.ids } : {}),
      paperUnitMM: this.S.paperView ? this.S.paperView.unitMM : 1, paperUnits: this.S.paperView ? this.S.paperView.unitsName : 'mm',
    };
  }

  info(id) {
    if (!(id >= 0 && id < this.n)) return null;
    const G = this.geom(id), v = G.v, e = G.ent || {};
    const p0 = this.primsOf(G.vi)[this.oStart[id]];
    const doc = this.doc, layers = doc.drawing.layers;
    const how = e.colorIndex === 0 ? 'ByBlock' : (e.colorIndex == null || e.colorIndex === 256 || e.colorIndex === 257) && !(e.color != null && e.colorIndex !== 256 && e.colorIndex !== 257 && e.colorIndex != null) ? 'ByLayer' : 'explicit';
    const col = p0.color || {};
    const L = layers.get(e.layer || '0');
    let lt = e.lineType || 'ByLayer';
    const ltHow = /^bylayer$/i.test(lt) ? 'ByLayer' : /^byblock$/i.test(lt) ? 'ByBlock' : 'explicit';
    if (ltHow === 'ByLayer') lt = (L && L.lineType) || 'Continuous';
    const blockPath = [];
    for (let c = G.place; c; c = c.parent) if (c.ins && c.ins.type === 'INSERT') blockPath.unshift({ name: c.ins.name, handle: c.ins.handle != null ? String(c.ins.handle) : null });
    let insert = null;
    const top = outerInsert(G.place);
    const insEnt = top ? top.e : (e.type === 'INSERT' ? e : null);
    const attOwner = G.place && G.place.attOf;
    const ie = attOwner || insEnt;
    if (ie) insert = { name: ie.name, handle: ie.handle != null ? String(ie.handle) : null, attributes: (ie.attribs || []).map(a => ({ tag: a.tag || (a.text && a.text.tag) || '', value: typeof a.text === 'string' ? a.text : (a.text && a.text.text) || '' })) };
    const fg = this.full(G);
    const geom = { ...fg.geom };
    if (e.type === 'DIMENSION') {
      // DIMLFAC: the dimension's shown value is the measured size times this factor (AutoCAD's stored value includes it)
      const ds = new Map(((doc.drawing.db.tables.DIMSTYLE || {}).entries || []).map(d => [String(d.name).toLowerCase(), d]));
      const f = dimLinearFactor(e, ds);
      if (f !== 1 && geom.dimType !== 'angular' && geom.dimType !== 'angular3') { geom.scaleFactor = f; geom.measuredScaled = geom.measured != null ? geom.measured * f : null; }
    }
    const isPaper = v.space === 'paper';
    return {
      id, handle: e.handle != null ? String(e.handle) : null, type: e.type || p0.t, layer: e.layer || '0', effectiveLayer: p0.layers ? p0.layers[p0.layers.length - 1] : e.layer,
      color: { aci: col.aci != null ? col.aci : null, rgb: col.rgb || null, how },
      linetype: lt, linetypeHow: ltHow, lineweightMM: p0.lw != null ? p0.lw : (doc.drawing.lwDefault || 0.25),
      space: v.space, viewportId: v.id, blockPath, insert, geom, exact: fg.exact !== false, err: fg.err || 0, note: fg.note || null,
      units: isPaper ? v.unitsName : doc.units.name, unitsPerMM: 1 / v.s,
    };
  }

  outline(id) {
    if (!(id >= 0 && id < this.n)) return [];
    const G = this.geom(id), v = G.v;
    const out = [];
    const toS = (q) => [q[0] * v.s + v.t[0], q[1] * v.s + v.t[1]];
    for (const cu of G.curves) {
      const S = sampleCurve(cu.c2, cu.c2.k === 'L' ? 1 : 24);
      out.push(S.map(s => toS([s[1], s[2]])));
    }
    for (const b of G.boxes) out.push(b.concat([b[0]]).map(toS));
    for (const p of G.own.nodes.concat(G.own.ins)) { const q = toS(worldToView(v, p)); out.push([[q[0] - 1, q[1]], [q[0] + 1, q[1]]], [[q[0], q[1] - 1], [q[0], q[1] + 1]]); }
    return out;
  }

  // What a tap inside gives: the region the lines around the point enclose (boundary.js, method:'boundary') and the
  // closed objects and hatches that contain the point, as result.choices with plain labels. The default (the result
  // itself) is the region from the lines when the tap is in a closed region; a closed object with the same area is
  // that region, and is then the default itself. With no closed region (the lines stop or run out of the view), the
  // smallest closed object, or the reason there is no area (gap: true, gaps: the open ends nearest the point).
  // opts: { boundary: false (closed objects only), sliced: true (returns a Promise, works in time slices),
  //         islands: 'outer'|'normal'|'ignore' }
  areaAt(xmm, ymm, opts = {}) {
    const objs = [];
    // Inside a view of the model only the model counts (as in AutoCAD, where you work inside the viewport): a
    // paper-space outline around the view (a frame, a title block box) is not the room you tapped.
    const inViews = this.S.kind === 'model' ? null : new Set(viewsAt(this.S, xmm, ymm));
    for (const id of this.candidates(xmm, ymm, xmm, ymm)) {
      const G = this.geom(id), v = G.v;
      if (inViews && inViews.size && !inViews.has(v)) continue;
      if (!G.own.loops || !G.own.loops.length) continue;
      // a wipeout is a mask that hides what is under it, and a picture's frame is not a shape either
      if (G.ent && (G.ent.type === 'WIPEOUT' || G.ent.type === 'IMAGE')) continue;
      const q = sheetToView(v, xmm, ymm);
      let ins = false;
      for (const P of G.loops) if (pointInPoly(P, q[0], q[1])) ins = !ins;
      if (!ins || !this.visible(G, q)) continue;
      const g = this.full(G);
      const base = { id, type: G.ent && G.ent.type, space: v.space, viewportId: v.id, layer: G.ent ? G.ent.layer || '0' : null };
      if (g.geom.area == null) { objs.push({ ...base, rank: Infinity, area: null, perimeter: null, units: null, exact: false, note: g.note, noArea: true }); continue; }
      // areas of different views and paper space compared in sheet mm2
      objs.push({ ...base, rank: g.geom.area * v.s * v.s, area: g.geom.area, perimeter: g.geom.perimeter != null ? g.geom.perimeter : g.geom.length, units: v.space === 'paper' ? v.unitsName : this.doc.units.name, exact: g.exact !== false, err: g.err || 0, note: g.note || null });
    }
    objs.sort((a, b) => a.rank - b.rank);
    for (const o of objs) delete o.rank;
    if (opts.boundary === false) { const b = objs[0] || null; if (b) delete b.layer; return b; }
    const g = withBoundary(this, objs, xmm, ymm, opts);
    return opts.sliced ? runSliced(g) : runSync(g);
  }
}

// plain name of a closed object for a choice: "Hatch on layer Floor tiles"
const KIND_WORD = { HATCH: 'Hatch', MPOLYGON: 'Hatch', LWPOLYLINE: 'Closed outline', POLYLINE2D: 'Closed outline', POLYLINE3D: 'Closed outline', POLYLINE: 'Closed outline', CIRCLE: 'Circle', ELLIPSE: 'Ellipse', SPLINE: 'Closed curve', SOLID: 'Filled shape', TRACE: 'Filled shape', REGION: 'Region', '3DFACE': 'Flat face' };
export const LINES_LABEL = 'Room outline from the lines';
function objectLabel(o) {
  const ly = o.layer != null ? String(o.layer).split('$0$').pop() : null;
  return (KIND_WORD[o.type] || 'Closed shape') + (ly ? ' on layer ' + ly : '');
}
const sameRegion = (o, b) => o.space === b.space && o.viewportId === b.viewportId && o.area != null && Math.abs(o.area - b.area) <= 1e-9 * Math.max(Math.abs(b.area), 1e-300);
function* withBoundary(ix, objs, xmm, ymm, opts) {
  const b = yield* traceGen(ix, xmm, ymm, opts);
  const oc = objs.filter(o => !o.noArea).slice(0, 4).map(o => { const c = { ...o, kind: 'object', label: objectLabel(o) }; delete c.layer; return c; });
  if (b && !b.gap) {
    const lines = { ...b, kind: 'lines', label: LINES_LABEL };
    const same = oc.find(o => sameRegion(o, b));
    const first = same ? { ...same, note: [same.note, b.note].filter(Boolean).join(' ') || null, traced: lines } : lines;
    const choices = [first];
    // the same outline with the closed shapes inside counted (furniture, columns: floor finishes often run under them)
    if (!same && b.islands > 0 && !oc.some(o => sameRegion(o, { ...b, area: b.outerArea }))) choices.push({ ...lines, kind: 'lines-whole', label: 'Room outline from the lines, shapes inside counted', area: b.outerArea, perimeter: b.outerPerimeter, islands: 0, islandArea: 0, loops: b.loops.slice(0, 1), note: 'The closed shapes inside (' + b.islands + ') are counted in this area.' });
    for (const o of oc) if (o !== same) choices.push(o);
    return { ...first, choices: choices.length > 1 ? choices : null, alternative: choices.length > 1 ? choices[1] : null };
  }
  const best = oc[0] || (objs[0] ? (() => { const c = { ...objs[0], kind: 'object' }; delete c.layer; return c; })() : null);
  if (best) {
    const lab = best.label || objectLabel(objs[0] || {});
    const lc = b && b.gap && b.choices ? b.choices : [];
    const choices = [{ ...best, label: lab }, ...lc, ...oc.filter(o => o.id !== best.id)];
    const res = { ...best, label: lab, choices: choices.length > 1 ? choices : null, alternative: choices.length > 1 ? choices[1] : null };
    // the lines around the point do not close: said so beside the closed object, in its note and as choices (the open
    // ends, for the screen)
    if (b && b.gap) {
      res.linesOpen = { note: b.note, gaps: b.gaps || [], openings: b.openings || null, choices: b.choices || null };
      if (b.note) res.note = [best.note, 'The area shown is the ' + lab.charAt(0).toLowerCase() + lab.slice(1) + '.', b.note].filter(Boolean).join(' ');
    }
    return res;
  }
  return b;
}

function inRange(c, t) {
  const lo = Math.min(c.t0, c.t1), hi = Math.max(c.t0, c.t1);
  if (hi - lo >= TAU - 1e-12) return t;
  const x = lo + ((((t - lo) % TAU) + TAU) % TAU);
  return x <= hi + 1e-12 ? Math.min(x, hi) : null;
}
function isAnalytic(a, b) {
  const circ = (c) => c.k === 'A' && isCircle({ u: [c.u[0], c.u[1], 0], v: [c.v[0], c.v[1], 0] });
  if (a.k === 'L' && (b.k === 'L' || b.k === 'A')) return true;
  if (b.k === 'L' && a.k === 'A') return true;
  return circ(a) && circ(b);
}
// outermost block reference of a placement and its insertion point (world)
function outerInsert(place) {
  let top = null;
  for (let c = place; c; c = c.parent) if (c.ins && c.ins.type === 'INSERT' && c.parent) top = c;
  if (!top) return null;
  const e = top.ins, M = mmul(top.parent.M, ocsMatrix(e.extrusionDirection));
  return { e, p: apply(M, e.insertionPoint.x, e.insertionPoint.y, e.insertionPoint.z || 0) };
}
// a previous snap / free point as view coordinates of view v
function fromView(ix, f, v) {
  if (f.world && f.space === v.space && (v.space === 'paper' || f.viewportId === v.id || f.space === 'model')) return worldToView(v, [f.world.x, f.world.y, f.world.z || 0]);
  if (f.x != null && f.space === v.space) return worldToView(v, [f.x, f.y, f.z || 0]);
  if (f.xmm != null) return sheetToView(v, f.xmm, f.ymm);
  return null;
}
function clipLine(a, d, rect, ray) {
  let t0 = ray ? 0 : -Infinity, t1 = Infinity;
  const [x0, y0, x1, y1] = rect;
  const clip = (p, q) => { if (Math.abs(p) < 1e-15) return q >= 0; const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } return true; };
  if (!clip(-d[0], a[0] - x0) || !clip(d[0], x1 - a[0]) || !clip(-d[1], a[1] - y0) || !clip(d[1], y1 - a[1])) return null;
  if (!isFinite(t0) || !isFinite(t1)) return null;
  return [t0, t1];
}
// bounding box of a primitive on the sheet (P projects and grows the box)
function primBox(p, P, fonts, rect) {
  if (p.t === 'path' || p.t === 'hatch') {
    const d = p.d; let i = 0;
    while (i < d.length) { const op = d[i]; const n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0; for (let k = 0; k < n; k++) P(d[i + 1 + 3 * k], d[i + 2 + 3 * k], d[i + 3 + 3 * k]); i += 1 + 3 * n; }
  } else if (p.t === 'text') {
    const w = fonts ? fonts.width(p.s, p.font) : [...p.s].length * 0.6;
    const o = p.org, ax = p.ax, ay = p.ay;
    for (const [u, t] of [[0, -0.3], [w, -0.3], [w, 1], [0, 1]]) P(o[0] + ax[0] * u + ay[0] * t, o[1] + ax[1] * u + ay[1] * t, o[2] + ax[2] * u + ay[2] * t);
  } else if (p.t === 'point') P(p.at[0], p.at[1], p.at[2]);
  else if (p.t === 'face') for (const q of p.pts) P(q[0], q[1], q[2]);
  else if (p.t === 'ole' && p.corners) for (const q of p.corners) P(q[0], q[1], q[2] || 0);
  void rect;
}

// ---------- distances and polygons (engine.measureDistance / measurePolygon) ----------
const ptOf = (a) => (a.world ? [a.world.x, a.world.y, a.world.z || 0] : [a.x, a.y, a.z || 0]);
const OVERLAP_NOTE = 'Two views of the model overlap where you clicked, so the tool cannot tell which one you meant. The distance shown is measured on the paper in mm. Snap to an object to measure the real size.';
export function measureDistance(a, b) {
  if (!a || !b) return null;
  const sa = a.space || 'model', sb = b.space || 'model';
  let warning = null, value, d;
  const exact = a.exact !== false && b.exact !== false && !!a.kind && !!b.kind && a.kind !== 'nearest' && b.kind !== 'nearest';
  if (sa !== sb) {
    // different spaces: only the distance on the sheet means something
    d = [(b.xmm ?? 0) - (a.xmm ?? 0), (b.ymm ?? 0) - (a.ymm ?? 0), 0];
    value = Math.hypot(d[0], d[1]);
    warning = (a.overlap || b.overlap) ? OVERLAP_NOTE
      : 'The two points are in different parts of the sheet (one inside a view of the model, one on the sheet itself). The distance shown is measured on the paper in mm.';
    return { value, dx: d[0], dy: d[1], dz: 0, angleDeg: ang(d), units: 'mm', space: 'sheet', exact: false, warning };
  }
  // On a layout, model space is measured (in model units) only between two points snapped to objects in the same
  // view, as AutoCAD does; two views, or a free click, measure on the paper.
  if (sa === 'model' && a.viewportId != null && b.viewportId != null) {
    // A free click inside the same view is measured in the model (like measuring inside the viewport in AutoCAD),
    // marked approximate; only two different views fall back to the paper.
    const twoViews = a.viewportId !== b.viewportId, free = !a.kind || !b.kind;
    if (!twoViews && free) warning = 'A point was not snapped to an object, so this distance is approximate. Snap both points to objects for the exact size.';
    if (twoViews && a.xmm != null && b.xmm != null) {
      const k = a.paperUnitMM || 1;
      d = [(b.xmm - a.xmm) / k, (b.ymm - a.ymm) / k, 0];
      value = Math.hypot(d[0], d[1]);
      warning = 'The two points are in two different views of the model, so the distance is measured on the paper (as AutoCAD does).';
      return { value, dx: d[0], dy: d[1], dz: 0, angleDeg: ang(d), units: a.paperUnits || 'mm', space: 'paper', exact: false, warning };
    }
  }
  if (a.overlap || b.overlap) warning = OVERLAP_NOTE;
  const p = ptOf(a), q = ptOf(b);
  d = [q[0] - p[0], q[1] - p[1], (q[2] || 0) - (p[2] || 0)];
  value = Math.hypot(d[0], d[1], d[2]);
  return { value, dx: d[0], dy: d[1], dz: d[2], angleDeg: ang(d), units: a.units || b.units || null, space: sa, exact, warning };
}
const ang = (d) => { let x = Math.atan2(d[1], d[0]) * 180 / Math.PI; if (x < 0) x += 360; return x; };
// Area and perimeter of a polygon through the points (closed back to the first), projected on the XY plane of its
// space, as AutoCAD's AREA command measures in the current coordinate system.
export function measurePolygon(points) {
  const pts = (points || []).filter(Boolean);
  if (pts.length < 2) return { area: 0, perimeter: 0, units: null, exact: false };
  const sp = pts[0].space || 'model';
  const vid = (p) => (p.viewportId == null ? null : p.viewportId);
  const twoViews = sp === 'model' && pts.some(p => vid(p) !== vid(pts[0]));
  if (twoViews || pts.some(p => (p.space || 'model') !== sp)) {
    const P = pts.map(p => [p.xmm, p.ymm]);
    const r = polyAP(P.map(p => [p[0], p[1], 0])), k = twoViews && pts[0].paperUnitMM ? pts[0].paperUnitMM : 1;
    return { area: r.area / (k * k), perimeter: r.perimeter / k, units: twoViews ? (pts[0].paperUnits || 'mm') : 'mm', space: twoViews ? 'paper' : 'sheet', exact: false,
      warning: pts.some(p => p.overlap) ? 'Two views of the model overlap where you clicked, so the area is measured on the paper. Snap to objects to measure the real size.'
        : twoViews ? 'The points are in two different views of the model, so the area is measured on the paper (as AutoCAD does).'
        : 'The points are in different parts of the sheet; the area is measured on the paper in mm.' };
  }
  const P = pts.map(ptOf);
  const r = polyAP(P);
  return { area: r.area, perimeter: r.perimeter, units: pts[0].units || null, space: sp, exact: pts.every(p => p.kind && p.kind !== 'nearest' && p.exact !== false),
    warning: pts.some(p => p.overlap) ? 'Two views of the model overlap where you clicked, so the area is measured on the paper. Snap to objects to measure the real size.' : null };
}
function polyAP(P) {
  let a = 0, per = 0;
  const o = P[0];
  for (let i = 0; i < P.length; i++) {
    const p = P[i], q = P[(i + 1) % P.length];
    a += (p[0] - o[0]) * (q[1] - o[1]) - (q[0] - o[0]) * (p[1] - o[1]);
    per += Math.hypot(q[0] - p[0], q[1] - p[1], (q[2] || 0) - (p[2] || 0));
  }
  return { area: Math.abs(a) / 2, perimeter: per };
}
export { isPlan };
