// ACIS (SAT / SAB) B-rep reader. Builds bodies -> faces -> loops -> coedges -> edges
// with analytic or NURBS geometry. Unknown / procedural geometry falls back gracefully.
import { tokenizeAcis } from './tokenize.js';
import { NurbsCurve, NurbsSurface } from './nurbs.js';
import * as G from './geom.js';

const PATTERN_TYPES = /^(body|lump|shell|subshell|face|loop|coedge|edge|vertex|point|wire|pcurve|transform)$|-(curve|surface|coedge|edge|vertex)$/;

export function parseAcis(input) {
  const tk = tokenizeAcis(input);
  const ver = tk.version;
  const recs = tk.records;
  // Subtype table (for { ref n })
  const subtypes = [];
  for (const r of recs) collectSubtypes(r.tokens, subtypes);

  const hdrLen = (type) => {
    let n = 1;
    if (ver >= 700) {
      n++;
      if (type !== 'transform' && PATTERN_TYPES.test(type)) n++;
    }
    return n;
  };

  const cache = new Map();
  const get = (idx) => {
    if (idx == null || idx < 0 || idx >= recs.length) return null;
    if (cache.has(idx)) return cache.get(idx);
    const r = recs[idx];
    const obj = { idx, type: r.type };
    cache.set(idx, obj);
    try { interpret(obj, r); } catch (e) { obj.error = e.message; }
    return obj;
  };

  function interpret(obj, r) {
    const c = new Cur(r.tokens);
    c.i = Math.min(hdrLen(r.type), r.tokens.length);
    // attrib pointer is always the first token
    obj.attrib = r.tokens[0] && r.tokens[0].k === 'ptr' ? r.tokens[0].v : -1;
    const t = r.type;
    if (t === 'body') {
      obj.lump = c.ptr(); obj.wire = c.ptr(); obj.transform = c.ptr();
    } else if (t === 'lump') {
      obj.next = c.ptr(); obj.shell = c.ptr(); obj.body = c.ptr();
    } else if (t === 'shell') {
      const ps = c.allPtrs();
      obj.next = ps[0]; obj.face = ps[2]; obj.wire = ps.length >= 5 ? ps[3] : -1;
    } else if (t === 'face') {
      obj.next = c.ptr(); obj.loop = c.ptr(); obj.shell = c.ptr(); c.ptr(); obj.surface = c.ptr();
      obj.reversed = c.bool(['reversed']);
      obj.double = c.bool(['double']);
    } else if (t === 'loop') {
      obj.next = c.ptr(); obj.coedge = c.ptr(); obj.face = c.ptr();
    } else if (t === 'coedge' || t.endsWith('-coedge')) {
      obj.next = c.ptr(); obj.prev = c.ptr(); obj.partner = c.ptr(); obj.edge = c.ptr();
      obj.reversed = c.bool(['reversed']);
      obj.loop = c.ptr();
    } else if (t === 'edge' || t.endsWith('-edge')) {
      obj.start = c.ptr();
      if (c.isNum()) obj.t0 = c.num();
      obj.end = c.ptr();
      if (c.isNum()) obj.t1 = c.num();
      obj.coedge = c.ptr(); obj.curve = c.ptr();
      obj.reversed = c.bool(['reversed']);
    } else if (t === 'vertex' || t.endsWith('-vertex')) {
      obj.edge = c.ptr(); c.skipInts(); obj.point = c.ptr();
    } else if (t === 'point') {
      obj.p = c.vec();
    } else if (t === 'transform') {
      const a = []; for (let k = 0; k < 12; k++) a.push(c.num());
      const s = c.isNum() ? c.num() : 1;
      obj.m = { a, s: isFinite(s) && s !== 0 ? s : 1 };
    } else if (t === 'straight-curve') {
      obj.geom = new G.Line(c.vec(), c.vec());
    } else if (t === 'ellipse-curve') {
      obj.geom = new G.Ellipse(c.vec(), c.vec(), c.vec(), c.num());
    } else if (t === 'intcurve-curve') {
      obj.curveReversed = c.bool(['reversed']);
      const blk = c.block();
      const nc = blk ? findBs3Curve(resolveRefs(blk, subtypes)) : null;
      obj.geom = nc ? new G.Spline(nc) : null;
    } else if (t === 'plane-surface') {
      obj.geom = new G.Plane(c.vec(), c.vec(), c.vec(), c.bool(['reverse_v']));
    } else if (t === 'cone-surface') {
      const center = c.vec(), axis = c.vec(), major = c.vec(), ratio = c.num();
      c.interval(); c.interval();
      const sin = c.num(), cos = c.num();
      obj.geom = new G.Cone(center, axis, major, ratio, sin, cos);
    } else if (t === 'sphere-surface') {
      const center = c.vec(), r = c.num(), uv = c.vec(), pole = c.vec();
      obj.geom = new G.Sphere(center, r, uv, pole);
    } else if (t === 'torus-surface') {
      const center = c.vec(), axis = c.vec(), R = c.num(), r = c.num(), uv = c.vec();
      obj.geom = new G.Torus(center, axis, R, r, uv);
    } else if (t === 'spline-surface') {
      obj.surfReversed = c.bool(['reversed']);
      const blk = c.block();
      const rb = blk ? resolveRefs(blk, subtypes) : null;
      const ns = rb ? findBs3Surface(rb) : null;
      obj.geom = ns ? new G.SplineSurf(ns) : (rb ? proceduralSurface(rb, subtypes) : null);
    } else if (/color-adesk-attrib|truecolor-adesk-attrib/.test(t)) {
      // ... next prev owner value
      const ptrs = r.tokens.filter(x => x.k === 'ptr').map(x => x.v);
      obj.owner = ptrs[ptrs.length - 1];
      const nums = r.tokens.filter(x => x.k === 'int' || x.k === 'dbl').map(x => x.v);
      obj.value = nums[nums.length - 1];
      obj.isTrue = t.startsWith('truecolor');
    }
  }

  // Walk bodies
  const bodies = [];
  const colorOf = new Map();
  for (let i = 0; i < recs.length; i++) {
    const ty = recs[i].type;
    if (/color-adesk-attrib/.test(ty)) {
      const o = get(i);
      if (o && o.owner >= 0) colorOf.set(o.owner, o.isTrue ? { rgb: o.value } : { aci: o.value });
    }
  }
  for (let i = 0; i < recs.length; i++) {
    if (recs[i].type !== 'body') continue;
    const b = get(i);
    const body = { faces: [], edges: [], wireEdges: [], matrix: null };
    const tr = get(b.transform);
    if (tr && tr.m) body.matrix = tr.m;
    const edgeMap = new Map();
    const getEdge = (ei) => {
      if (edgeMap.has(ei)) return edgeMap.get(ei);
      const e = get(ei);
      if (!e) return null;
      const sv = get(e.start), ev = get(e.end);
      const sp = sv && get(sv.point), ep = ev && get(ev.point);
      const cv = get(e.curve);
      const edge = {
        idx: ei,
        p0: sp ? sp.p : null, p1: ep ? ep.p : null,
        t0: e.t0, t1: e.t1,
        reversed: !!e.reversed,
        curve: cv ? cv.geom : null,
        curveReversed: cv ? !!cv.curveReversed : false,
        color: colorOf.get(ei) || null,
        closed: e.start === e.end,
      };
      edgeMap.set(ei, edge);
      body.edges.push(edge);
      return edge;
    };
    let lump = get(b.lump), guard = 0;
    while (lump && guard++ < 100000) {
      let shell = get(lump.shell), g2 = 0;
      while (shell && g2++ < 100000) {
        let face = get(shell.face), g3 = 0;
        while (face && g3++ < 1000000) {
          const surf = get(face.surface);
          const f = {
            idx: face.idx,
            surface: surf ? surf.geom : null,
            surfReversed: surf ? !!surf.surfReversed : false,
            reversed: !!face.reversed,
            double: !!face.double,
            loops: [],
            color: colorOf.get(face.idx) || null,
          };
          let loop = get(face.loop), g4 = 0;
          while (loop && g4++ < 100000) {
            const coedges = [];
            const first = loop.coedge;
            let ce = get(first), g5 = 0;
            while (ce && g5++ < 100000) {
              const edge = getEdge(ce.edge);
              if (edge) coedges.push({ edge, reversed: !!ce.reversed });
              if (ce.next === first || ce.next < 0) break;
              ce = get(ce.next);
            }
            f.loops.push(coedges);
            loop = get(loop.next);
          }
          body.faces.push(f);
          face = get(face.next);
        }
        // wire edges in shells (rare)
        shell = get(shell.next);
      }
      lump = get(lump.next);
    }
    bodies.push(body);
  }
  return { version: ver, bodies };
}

// ---------- token cursor ----------
class Cur {
  constructor(t) { this.t = t; this.i = 0; }
  peek() { return this.t[this.i]; }
  isNum() { const x = this.t[this.i]; return !!x && (x.k === 'dbl' || x.k === 'int'); }
  ptr() {
    // skip stray ints (history ids / ref counts) in front of an expected pointer
    let x = this.t[this.i];
    while (x && x.k === 'int' && this.t[this.i + 1] && this.t[this.i + 1].k === 'ptr') { this.i++; x = this.t[this.i]; }
    if (!x || x.k !== 'ptr') return -1;
    this.i++; return x.v;
  }
  allPtrs() { const out = []; while (this.i < this.t.length) { const x = this.t[this.i++]; if (x.k === 'ptr') out.push(x.v); } return out; }
  num() {
    const x = this.t[this.i];
    if (x && (x.k === 'dbl' || x.k === 'int')) { this.i++; return x.v; }
    if (x && x.k === 'enum') { this.i++; return x.v; }
    return NaN;
  }
  skipInts() { while (this.t[this.i] && this.t[this.i].k === 'int') this.i++; }
  vec() {
    const x = this.t[this.i];
    if (x && (x.k === 'pos' || x.k === 'vec')) { this.i++; return x.v.slice(); }
    return [this.num(), this.num(), this.num()];
  }
  bool(trueWords) {
    const x = this.t[this.i];
    if (!x) return false;
    if (x.k === 'bool') { this.i++; return x.v; }
    if (x.k === 'int' || x.k === 'enum') { this.i++; return x.v !== 0; }
    if (x.k === 'id') { this.i++; return trueWords.includes(x.v); }
    return false;
  }
  interval() {
    const x = this.t[this.i];
    if (!x) return null;
    if ((x.k === 'id' && x.v === 'I') || (x.k === 'bool' && x.v === false)) { this.i++; return null; }
    if ((x.k === 'id' && x.v === 'F') || (x.k === 'bool' && x.v === true)) { this.i++; return this.num(); }
    return null;
  }
  block() {
    // find next '{' and return tokens until matching '}'
    while (this.i < this.t.length && this.t[this.i].k !== '{') this.i++;
    if (this.i >= this.t.length) return null;
    let depth = 0; const start = this.i;
    for (; this.i < this.t.length; this.i++) {
      const k = this.t[this.i].k;
      if (k === '{') depth++;
      else if (k === '}') { depth--; if (depth === 0) { this.i++; return this.t.slice(start + 1, this.i - 1); } }
    }
    return this.t.slice(start + 1);
  }
}

function collectSubtypes(tokens, out) {
  // Record each { ... } block that is not a "ref", in order of the opening brace.
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const k = tokens[i].k;
    if (k === '{') {
      const nx = tokens[i + 1];
      const isRef = nx && (nx.k === 'id' || nx.k === 'type' || nx.k === 'str') && nx.v === 'ref';
      const entry = isRef ? null : { start: i + 1, end: -1, tokens };
      if (entry) out.push(entry);
      stack.push(entry);
    } else if (k === '}') {
      const e = stack.pop();
      if (e) e.end = i;
    }
  }
}

function resolveRefs(blk, subtypes, depth = 0) {
  if (depth > 20 || !blk.length) return blk;
  const f = blk[0];
  if (f && (f.k === 'id' || f.k === 'type' || f.k === 'str') && f.v === 'ref') {
    const n = blk[1] && blk[1].v;
    const st = subtypes[n];
    if (!st) return [];
    return resolveRefs(st.tokens.slice(st.start, st.end < 0 ? undefined : st.end), subtypes, depth + 1);
  }
  return blk;
}

const isWord = (x, ...w) => x && (x.k === 'id' || x.k === 'type' || x.k === 'str') && (w.length === 0 || w.includes(x.v));
const isNumTok = (x) => x && (x.k === 'int' || x.k === 'dbl');

function closureOf(x) {
  if (!x) return 0;
  if (x.k === 'enum' || x.k === 'int') return x.v; // 0 open, 1 closed, 2 periodic
  return x.v === 'periodic' ? 2 : x.v === 'closed' ? 1 : 0;
}

// Scan top level tokens of a subtype block for the first bs3_curve.
function findBs3Curve(tokens) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    if (x.k === '{') { depth++; continue; }
    if (x.k === '}') { depth--; continue; }
    if (depth !== 0) continue;
    if (isWord(x, 'nubs', 'nurbs')) {
      const deg = tokens[i + 1];
      const nx = tokens[i + 2];
      if (!isNumTok(deg)) continue;
      if (isNumTok(nx) && nx.k === 'int') continue; // a surface
      try { return readBs3Curve(tokens, i); } catch (e) { return null; }
    }
    if (isWord(x, 'nullbs')) return null;
  }
  return null;
}

function readBs3Curve(t, i) {
  const rational = t[i].v === 'nurbs';
  const deg = t[i + 1].v;
  const closure = closureOf(t[i + 2]);
  const nk = t[i + 3].v;
  let j = i + 4;
  const knots = [];
  for (let k = 0; k < nk; k++) {
    const kv = t[j++].v, m = t[j++].v;
    for (let q = 0; q < m; q++) knots.push(kv);
  }
  const nctrl = knots.length - deg + 1;
  const dim = rational ? 4 : 3;
  const pts = [], w = [];
  for (let k = 0; k < nctrl; k++) {
    let x = t[j];
    if (x && (x.k === 'pos' || x.k === 'vec')) { pts.push(x.v.slice()); j++; }
    else { pts.push([t[j].v, t[j + 1].v, t[j + 2].v]); j += 3; }
    if (rational) { w.push(t[j].v); j++; } else w.push(1);
  }
  const full = [knots[0], ...knots, knots[knots.length - 1]];
  if (pts.some(p => p.some(v => !isFinite(v)))) throw new Error('bad ctrl');
  return new NurbsCurve(deg, full, pts, w, closure);
}

function findBs3Surface(tokens) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    if (x.k === '{') { depth++; continue; }
    if (x.k === '}') { depth--; continue; }
    if (depth !== 0) continue;
    if (isWord(x, 'nubs', 'nurbs')) {
      const d1 = tokens[i + 1], d2 = tokens[i + 2];
      if (isNumTok(d1) && d2 && d2.k === 'int') {
        try { return readBs3Surface(tokens, i); } catch (e) { /* keep looking */ }
      }
    }
  }
  return null;
}

function readBs3Surface(t, i) {
  const rational = t[i].v === 'nurbs';
  const du = t[i + 1].v, dv = t[i + 2].v;
  let j = i + 3;
  // count non numeric tokens until the next int
  const words = [];
  while (j < t.length && !(t[j].k === 'int' || t[j].k === 'dbl')) { words.push(t[j]); j++; }
  // words: [form?] closureU closureV singU singV
  const off = words.length >= 5 ? words.length - 4 : 0;
  const form = off ? words[0] : null;
  const cu = closureOf(words[off]), cv = closureOf(words[off + 1]);
  const nku = t[j++].v, nkv = t[j++].v;
  const ku = [], kv = [];
  for (let k = 0; k < nku; k++) { const v = t[j++].v, m = t[j++].v; for (let q = 0; q < m; q++) ku.push(v); }
  for (let k = 0; k < nkv; k++) { const v = t[j++].v, m = t[j++].v; for (let q = 0; q < m; q++) kv.push(v); }
  const nu = ku.length - du + 1, nv = kv.length - dv + 1;
  // rationality: "nurbs" with form "both"/"u"/"v" or none -> 4 values per point
  const isRat = rational && !(form && isWord(form, 'none', 'polynomial'));
  const pts = [], w = [];
  for (let k = 0; k < nu * nv; k++) {
    const x = t[j];
    if (x && (x.k === 'pos' || x.k === 'vec')) { pts.push(x.v.slice()); j++; }
    else { pts.push([t[j].v, t[j + 1].v, t[j + 2].v]); j += 3; }
    if (isRat) { w.push(t[j].v); j++; } else w.push(1);
  }
  if (pts.some(p => p.some(v => !isFinite(v)))) throw new Error('bad ctrl');
  const fu = [ku[0], ...ku, ku[ku.length - 1]];
  const fv = [kv[0], ...kv, kv[kv.length - 1]];
  // ACIS stores points with u varying fastest
  return new NurbsSurface(du, dv, fu, fv, nu, nv, pts, w, cu, cv);
}


// ---- procedural surfaces without stored approximation ----
// Parse an inline curve definition at tokens[i]: returns { curve, next }
function inlineCurve(t, i, subtypes) {
  const w = t[i];
  if (!w) return null;
  const v = w.v;
  const nums = (k, n) => { const out = []; let j = k; while (out.length < n && j < t.length) { const x = t[j]; if (x.k === 'pos' || x.k === 'vec') { out.push(...x.v); j++; } else if (x.k === 'dbl' || x.k === 'int') { out.push(x.v); j++; } else break; } return { out, j }; };
  const skipInterval = (j) => { for (let q = 0; q < 2; q++) { const x = t[j]; if (!x) break; if ((x.k === 'id' && x.v === 'I') || (x.k === 'bool' && !x.v)) j++; else if ((x.k === 'id' && x.v === 'F') || (x.k === 'bool' && x.v)) j += 2; } return j; };
  if (v === 'straight') {
    const { out, j } = nums(i + 1, 6);
    return { curve: new G.Line(out.slice(0, 3), out.slice(3, 6)), next: skipInterval(j) };
  }
  if (v === 'ellipse') {
    const { out, j } = nums(i + 1, 10);
    return { curve: new G.Ellipse(out.slice(0, 3), out.slice(3, 6), out.slice(6, 9), out[9]), next: skipInterval(j) };
  }
  if (v === 'intcurve') {
    let j = i + 2; // sense
    if (!t[j] || t[j].k !== '{') { while (j < t.length && t[j].k !== '{') j++; }
    let depth = 0, k = j;
    for (; k < t.length; k++) { if (t[k].k === '{') depth++; else if (t[k].k === '}') { depth--; if (depth === 0) break; } }
    const blk = resolveRefs(t.slice(j + 1, k), subtypes);
    const nc = findBs3Curve(blk);
    return { curve: nc ? new G.Spline(nc) : null, next: skipInterval(k + 1) };
  }
  return null;
}

function readRange(t, j) {
  const out = [];
  for (let q = 0; q < 2 && j < t.length; q++) {
    const x = t[j];
    if ((x.k === 'id' && x.v === 'F') || (x.k === 'bool' && x.v)) { out.push(t[j + 1].v); j += 2; }
    else if ((x.k === 'id' && x.v === 'I') || (x.k === 'bool' && !x.v)) { out.push(null); j++; }
    else break;
  }
  return { r: out, j };
}

function proceduralSurface(tokens, subtypes) {
  const name = tokens[0] && tokens[0].v;
  try {
    if (name === 'sumsur') {
      const a = inlineCurve(tokens, 1, subtypes);
      if (!a || !a.curve) return null;
      const b = inlineCurve(tokens, a.next, subtypes);
      if (!b || !b.curve) return null;
      let j = b.next;
      const P = [];
      while (P.length < 3 && j < tokens.length) { const x = tokens[j]; if (x.k === 'pos' || x.k === 'vec') { P.push(...x.v); j++; } else if (x.k === 'dbl' || x.k === 'int') { P.push(x.v); j++; } else break; }
      while (j < tokens.length && !(tokens[j].k === 'id' && (tokens[j].v === 'F' || tokens[j].v === 'I')) && tokens[j].k !== 'bool') j++;
      const ru = readRange(tokens, j); const rv = readRange(tokens, ru.j);
      const c1 = a.curve, c2 = b.curve;
      const rangeOf = (c, r) => {
        if (c.kind === 'spline') return [c.nc.t0, c.nc.t1];
        if (r && r[0] != null && r[1] != null) return r;
        return c.kind === 'ellipse' ? [0, Math.PI * 2] : [-1e3, 1e3];
      };
      const [u0, u1] = rangeOf(c1, ru.r), [v0, v1] = rangeOf(c2, rv.r);
      const f = (u, v) => G.sub(G.add(c1.eval(u), c2.eval(v)), P);
      return new G.FuncSurf(f, u0, u1, v0, v1);
    }
  } catch (e) { return null; }
  return null;
}
