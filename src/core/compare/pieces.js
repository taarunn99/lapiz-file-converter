// Pieces of a drawing for "Compare revisions": every object the drawing draws, as the renderer draws it (the compiled
// primitives of src/core/scene.js), described by numbers that can be compared between two drawings.
//
// A piece is one entity in its block placement: a line inside a door block placed twice gives two pieces. Dimensions,
// tables and multileaders are one piece each with everything drawn from their blocks (as the query index treats them).
// Each piece also knows its top level object (the block reference, dimension or entity in model or paper space that
// holds it): changes are counted per top level object.
//
// What a piece looks like, compared between the drawings:
// - its kind of object, its layer, and per primitive: the kind of primitive, the colour, lineweight and linetype as
//   set on the object, the text characters and font, and every coordinate (world coordinates, block placement
//   applied; paper units in paper space).
// - colour, lineweight and linetype "as set on the object": an object that takes them from its layer (ByLayer, also
//   through ByBlock from a block reference that is ByLayer) is described by the layer's name, not the layer's colour.
//   A change made to a layer itself is listed once as a layer change (see index.js), not as a change of every object
//   on that layer.
import { olePoints } from '../../render/oleDraw.js';

const ANNO = new Set(['DIMENSION', 'ACAD_TABLE', 'TABLE', 'MULTILEADER']);
// innermost dimension, table or multileader the primitive belongs to
function annoCtx(cx) { for (let c = cx; c; c = c.parent) if (c.ins && ANNO.has(c.ins.type)) return c; return null; }

// The top level object holding the primitive: the entity in the space itself, or the block reference (dimension,
// table) placed in the space that contains it, through every level of nesting.
export function topOf(p) {
  let c = p.cx;
  if (!c) return p.src || null;
  if (c.depth === 0) return c.attOf || p.src || null; // an attribute belongs to its block reference
  while (c.parent && c.parent.depth > 0) c = c.parent;
  return c.ins || p.src || null;
}

// ---------- settings as set on the object ----------
const BYLAYER_CI = (ci) => ci == null || ci === 256 || ci === 257;
const effLayer = (e, cx) => ((e.layer === '0' && cx && cx.inheritLayer) ? cx.inheritLayer : (e.layer || '0'));
// The settings of the block reference an object with a ByBlock setting takes: the reference and the place it is drawn
// in. Attributes take them from their block reference, drawn in the same place as the attribute.
function byBlockOwner(cx, inAtt) {
  if (!cx) return null;
  if (cx.attOf && !inAtt) return { e: cx.attOf, cx, inAtt: true };
  if (!cx.ins) return null; // ByBlock in model or paper space itself: a fixed colour
  return { e: cx.ins, cx: cx.parent, inAtt: false };
}
// Layer an object's colour comes from (ByLayer, or ByBlock from a ByLayer block reference), or null (its own colour).
function colourLayer(e, cx) {
  let inAtt = false;
  for (let k = 0; k < 128 && e; k++) {
    const ci = e.colorIndex;
    if (typeof e.color === 'number' && ci !== 0) return null; // true colour
    if (ci === 0) { const o = byBlockOwner(cx, inAtt); if (!o) return null; e = o.e; cx = o.cx; inAtt = o.inAtt; continue; }
    return BYLAYER_CI(ci) ? effLayer(e, cx) : null;
  }
  return null;
}
function weightLayer(e, cx) {
  let inAtt = false;
  for (let k = 0; k < 128 && e; k++) {
    const i = e.lineweight;
    if (i === 30) { const o = byBlockOwner(cx, inAtt); if (!o) return null; e = o.e; cx = o.cx; inAtt = o.inAtt; continue; }
    return i == null || i === 29 ? effLayer(e, cx) : null;
  }
  return null;
}
// linetype as set: 'L@layer' (ByLayer), the linetype's name, or '' (continuous by default)
function linetypeOf(e, cx) {
  let inAtt = false, sc = 1;
  for (let k = 0; k < 128 && e; k++) {
    if (e.lineTypeScale > 0) sc *= e.lineTypeScale;
    const lt = String(e.lineType || 'ByLayer'), l = lt.toLowerCase();
    if (l === 'byblock') { const o = byBlockOwner(cx, inAtt); if (!o) return 'continuous|' + fmtS(sc); e = o.e; cx = o.cx; inAtt = o.inAtt; continue; }
    if (l === 'bylayer') return 'L@' + effLayer(e, cx).toLowerCase() + '|' + fmtS(sc);
    return l + '|' + fmtS(sc);
  }
  return '';
}
const fmtS = (v) => (typeof v === 'number' && isFinite(v) ? +v.toPrecision(9) : 0);
const rgbKey = (c) => (c && c.rgb ? c.rgb[0] + ',' + c.rgb[1] + ',' + c.rgb[2] : '-');

// ---------- per primitive ----------
// Path ops (scene.js Path3): 0 move (x,y,z), 1 line (x,y,z), 2 cubic (3 points), 3 close.
function pathShape(d, nums) {
  let nSub = 0, nL = 0, nC = 0, nZ = 0, i = 0;
  while (i < d.length) {
    const op = d[i];
    if (op === 0) { nSub++; if (nums) nums.push(d[i + 1], d[i + 2], d[i + 3]); i += 4; }
    else if (op === 1) { nL++; if (nums) nums.push(d[i + 1], d[i + 2], d[i + 3]); i += 4; }
    else if (op === 2) { nC++; if (nums) for (let k = 1; k <= 9; k++) nums.push(d[i + k]); i += 10; }
    else { nZ++; i += 1; }
  }
  return nSub + '.' + nL + '.' + nC + '.' + nZ;
}

// Token of one primitive: everything that is not a coordinate (kind, settings as set on the object, text, font).
// env: { layerRgb(name) -> [r,g,b] | null, layerLw(name) -> mm | null, size (drawing size) }.
export function primTok(p, env) {
  const e = p.src || null, cx = p.cx || null;
  const lay = p.layers && p.layers.length ? p.layers[p.layers.length - 1] : '0';
  // colour as set: from a layer (by its name) or the colour itself; the drawn colour must be the layer's colour, or
  // the object changed it in a way the setting does not show (MTEXT colour codes): then the colour itself
  let col = rgbKey(p.color);
  if (p.color && p.color.bg) col = 'bg';
  else if (e) {
    const L = colourLayer(e, cx);
    const lr = L != null ? env.layerRgb(L) : null;
    if (lr && p.color && p.color.rgb && lr[0] === p.color.rgb[0] && lr[1] === p.color.rgb[1] && lr[2] === p.color.rgb[2]) col = 'L@' + String(L).toLowerCase();
  }
  let lw = p.lw == null ? 'd' : String(fmtS(p.lw));
  if (e) {
    const L = weightLayer(e, cx);
    if (L != null && (env.layerLw(L) ?? null) === (p.lw ?? null)) lw = 'L@' + String(L).toLowerCase();
  }
  const lt = e ? linetypeOf(e, cx) : (p.dash ? p.dash.map(fmtS).join(',') : '');
  const tr = p.tr ? fmtS(p.tr) : 0;
  let kind;
  switch (p.t) {
    case 'path': {
      kind = 'P' + pathShape(p.d, null) + (p.fill ? 'f' : '') + (p.stroke === false ? 'n' : '') + (p.evenodd === false ? 'z' : '') + (p.widthW ? 'w' : '');
      if (p.holes && p.holes.length) { kind += 'h' + p.holes.length; for (const h of p.holes) kind += '.' + pathShape(h, null); }
      if (p.gradient) kind += 'g' + JSON.stringify(p.gradient.colors || []) + (p.gradient.name || '');
      break;
    }
    case 'hatch': {
      const h = e || {};
      kind = 'H' + pathShape(p.d, null) + '|' + (h.patternName || '') + '|' + fmtS(h.patternAngle || 0) + '|' + fmtS(h.patternScale || 1) + '|' + (p.lines ? p.lines.length : 0);
      if (p.holes && p.holes.length) { kind += 'h' + p.holes.length; for (const q of p.holes) kind += '.' + pathShape(q, null); }
      break;
    }
    case 'text': kind = 'T' + p.font + '|' + (p.stk || 0) + '|' + p.s; break;
    case 'point': kind = 'O' + (p.mode | 0) + '|' + (p.size > 0 ? 's' : fmtS(p.rel || 0)); break;
    case 'xline': kind = 'X' + (p.ray ? 'r' : ''); break;
    case 'ole': {
      // what the pasted picture holds (its parts and its text)
      const what = (p.groups || []).map(g => (g.items || []).map(it => it.k + (it.k === 'path' ? (it.d ? it.d.length : 0) : (it.s || it.str || it.text || ''))).join(',')).join(';');
      kind = 'E' + (p.frame ? p.frame.map(fmtS).join(',') : '') + '|' + hashOf(what);
      break;
    }
    case 'acis': kind = 'S' + (p.kind || '') + '|' + hashOf(p.data); break;
    default: kind = '?' + p.t; break;
  }
  return kind + '\u0001' + col + '\u0001' + lw + '\u0001' + lt + '\u0001' + tr + '\u0001' + String(lay).toLowerCase();
}

// Coordinates of one primitive (x, y, z threes, then single lengths), read from the primitive when two candidates are
// compared (never kept: the primitives already hold them). size: the drawing's size (infinite lines, solids).
export function primNums(p, env) {
  const size = env ? env.size : 1;
  const nums = [];
  switch (p.t) {
    case 'path':
      pathShape(p.d, nums);
      if (p.holes && p.holes.length) for (const h of p.holes) pathShape(h, nums);
      if (p.widthW) nums.push(p.widthW);
      break;
    case 'hatch': {
      pathShape(p.d, nums);
      if (p.holes && p.holes.length) for (const q of p.holes) pathShape(q, nums);
      // where the pattern starts: its first and last line
      const L = p.lines || [];
      for (const ln of [L[0], L[L.length - 1]]) if (ln) nums.push(ln.p0[0], ln.p0[1], ln.p0[2] || 0, ln.p1[0], ln.p1[1], ln.p1[2] || 0);
      break;
    }
    case 'text': {
      // the run's corners, so a turn or a change of size moves points by about the text's length
      const n = Math.max(1, [...p.s].length);
      const o = p.org, ax = p.ax, ay = p.ay;
      nums.push(o[0], o[1], o[2] || 0, o[0] + ax[0] * n, o[1] + ax[1] * n, (o[2] || 0) + ax[2] * n, o[0] + ay[0] * n, o[1] + ay[1] * n, (o[2] || 0) + ay[2] * n);
      break;
    }
    case 'point': nums.push(p.at[0], p.at[1], p.at[2] || 0); if (p.size > 0) nums.push(p.size); break;
    case 'xline': { const D = size || 1; nums.push(p.p[0], p.p[1], p.p[2] || 0, p.p[0] + p.dir[0] * D, p.p[1] + p.dir[1] * D, (p.p[2] || 0) + p.dir[2] * D); break; }
    case 'ole': olePoints(p, (x, y, z) => nums.push(x, y, z || 0)); break;
    case 'acis': {
      const M = p.M || [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], D = size || 1;
      const ap = (x, y, z) => nums.push(M[0] * x + M[3] * y + M[6] * z + M[9], M[1] * x + M[4] * y + M[7] * z + M[10], M[2] * x + M[5] * y + M[8] * z + M[11]);
      ap(0, 0, 0); ap(D, 0, 0); ap(0, D, 0); ap(0, 0, D);
      break;
    }
    default: break;
  }
  return env && env.xf ? placed(nums, env.xf) : nums;
}
// Paper space is compared as printed: through the layout's placement on the sheet (xf = the paper view transform),
// so two layouts whose paper space was moved together with the page print the same and compare the same.
// Coordinates come in threes; a single length at the end (a width, a point size) is scaled.
function placed(nums, xf) {
  const A = xf.A, t = xf.t, n = nums.length - (nums.length % 3);
  for (let i = 0; i < n; i += 3) {
    const x = nums[i], y = nums[i + 1], z = nums[i + 2];
    nums[i] = A[0] * x + A[1] * y + A[2] * z + t[0]; nums[i + 1] = A[3] * x + A[4] * y + A[5] * z + t[1];
  }
  for (let i = n; i < nums.length; i++) nums[i] *= xf.scale || 1;
  return nums;
}
export function placedPath(d, xf) {
  if (!xf) return d;
  const o = d.slice();
  for (let i = 0; i < o.length;) {
    const op = o[i], n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let k = 0; k < n; k++) { const j = i + 1 + 3 * k, x = o[j], y = o[j + 1], z = o[j + 2]; o[j] = xf.A[0] * x + xf.A[1] * y + xf.A[2] * z + xf.t[0]; o[j + 1] = xf.A[3] * x + xf.A[4] * y + xf.A[5] * z + xf.t[1]; }
    i += 1 + 3 * n;
  }
  return o;
}
function textBoxNums(p, env) {
  const L = Math.max(1, [...p.s].length * 0.6), o = p.org, ax = p.ax, ay = p.ay, z = o[2] || 0;
  const a = [o[0], o[1], z, o[0] + ax[0] * L, o[1] + ax[1] * L, z + ax[2] * L, o[0] + ay[0], o[1] + ay[1], z + ay[2], o[0] + ax[0] * L + ay[0], o[1] + ax[1] * L + ay[1], z + ax[2] * L + ay[2]];
  return env && env.xf ? placed(a, env.xf) : a;
}
// Coordinates of a piece's block clip outlines (XCLIP), outermost last.
export function clipNumsOf(pc) {
  const out = [];
  for (let c = pc.prims[0].clip; c; c = c.parent) pathShape(c.d, out);
  return pc.env && pc.env.xf ? placed(out, pc.env.xf) : out;
}

// A short fingerprint of long data (ACIS solids): its length and a 32-bit FNV hash of the text or bytes.
const hashCache = new WeakMap();
function hashOf(d) {
  if (d == null) return '0';
  if (typeof d === 'object' && hashCache.has(d)) return hashCache.get(d);
  let h = 0x811c9dc5, n = 0;
  if (typeof d === 'string') { n = d.length; for (let i = 0; i < n; i++) { h ^= d.charCodeAt(i); h = Math.imul(h, 16777619); } }
  else if (d.length != null) { n = d.length; for (let i = 0; i < n; i++) { h ^= d[i] & 255; h = Math.imul(h, 16777619); } }
  const r = n + ':' + (h >>> 0).toString(36);
  if (typeof d === 'object') hashCache.set(d, r);
  return r;
}

// ---------- pieces ----------
// Drawn primitives become pieces. Primitives that are not drawn in a 2D view (faces of meshes and 3D faces) are left
// out, as they show nothing on the sheet. Generator: yields while the page needs the thread back (slice.due()).
// Returns { pieces, byPrim } where byPrim maps a primitive to its piece.
export function* collectPieces(prims, space, env, slice) {
  const pieces = [];
  const byPrim = new Map();
  const groups = new Map(); // key entity -> Map(placement -> piece)
  for (let i = 0; i < prims.length; i++) {
    if (slice && (i & 255) === 255 && slice.due()) yield i / prims.length;
    const p = prims[i];
    if (p.t === 'face') continue;
    const a = annoCtx(p.cx);
    const k0 = a ? a.ins : (p.src || p), k1 = a ? a.parent : (p.cx || null);
    let m = groups.get(k0);
    if (!m) { m = new Map(); groups.set(k0, m); }
    let pc = m.get(k1);
    if (!pc) {
      const top = topOf(p);
      const ent = a ? a.ins : p.src;
      const layer = a ? (a.layerChain && a.layerChain.length ? a.layerChain[a.layerChain.length - 1] : (a.ins.layer || '0'))
        : (p.layers && p.layers.length ? p.layers[p.layers.length - 1] : '0');
      pc = { space, ent, top, type: ent ? String(ent.type || '') : p.t.toUpperCase(), layer: String(layer), prims: [], sig: null, box: null, match: null, id: pieces.length };
      // what holds it: the kind of top level object, its block name and the nesting depth (to prefer like partners)
      pc.holder = (top ? String(top.type || '') + '|' + (top.type === 'INSERT' ? String(top.name || '') : '') : '') + '|' + ((p.cx && p.cx.depth) || 0);
      m.set(k1, pc);
      pieces.push(pc);
    }
    pc.prims.push(p);
    byPrim.set(p, pc);
  }
  // signatures (sorted per piece, so primitives drawn in another order still match) and boxes
  for (let j = 0; j < pieces.length; j++) {
    if (slice && (j & 127) === 127 && slice.due()) yield j / pieces.length;
    finishPiece(pieces[j], env);
  }
  return { pieces, byPrim };
}

function finishPiece(pc, env) {
  // per primitive: token and the corner of its box (for a stable order); the piece's box from all coordinates
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  const parts = new Array(pc.prims.length);
  let memoE = null, memoC = null, memoT = null;
  for (let i = 0; i < pc.prims.length; i++) {
    const p = pc.prims[i];
    // a text run's box: its baseline about 0.6 em per character long, one em high (the numbers compared reach further)
    const a = p.t === 'text' ? textBoxNums(p, env) : primNums(p, env);
    let sx = Infinity, sy = Infinity;
    const n = a.length - (a.length % 3); // single lengths (widths, point sizes) at the end are not coordinates
    for (let k = 0; k < n; k += 3) {
      const x = a[k], y = a[k + 1], z = a[k + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z;
      if (x < sx) sx = x; if (y < sy) sy = y;
    }
    // primitives of one entity in one place share their settings: worked out once
    let tok;
    const lay = p.layers && p.layers.length ? p.layers[p.layers.length - 1] : '0';
    if (p.t === 'text' && memoT && p.src === memoE && p.cx === memoC && p.color === memoT.color && p.lw === memoT.lw && p.tr === memoT.tr && lay === memoT.lay) tok = 'T' + p.font + '|' + (p.stk || 0) + '|' + p.s + memoT.rest;
    else {
      tok = primTok(p, env);
      if (p.t === 'text' && p.src) { memoE = p.src; memoC = p.cx; memoT = { color: p.color, lw: p.lw, tr: p.tr, lay, rest: tok.slice(tok.indexOf('\u0001')) }; }
    }
    parts[i] = { tok, p, sx, sy };
  }
  parts.sort((a, b) => (a.tok < b.tok ? -1 : a.tok > b.tok ? 1 : (a.sx - b.sx) || (a.sy - b.sy)));
  if (!isFinite(x0)) { x0 = y0 = z0 = x1 = y1 = z1 = 0; }
  pc.box = [x0, y0, z0, x1, y1, z1];
  pc.parts = parts;
  pc.env = env; // env.size (the drawing size) is set before matching
  let clipTok = '';
  for (let c = pc.prims[0].clip; c; c = c.parent) clipTok += 'c' + pathShape(c.d, null);
  pc.tok = pc.space + '\u0002' + pc.type + '\u0002' + pc.layer.toLowerCase() + '\u0002' + clipTok + '\u0002' + parts.map(x => x.tok).join('\u0003');
}

// The text a piece shows (text, attribute, dimension value, table cells), in drawing order.
export function pieceText(pc) {
  const s = [];
  for (const p of pc.prims) if (p.t === 'text' && p.s) s.push(p.s);
  return s.join(' ').replace(/\s+/g, ' ').trim();
}
