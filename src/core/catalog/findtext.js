// Find text (engine.findText): every string the drawing shows, as drawn (the text prims of the compiled sheets, so
// MTEXT formatting, %% codes, fields, dimension text with overrides, attributes, multileaders, tables and the text of
// OLE schedules read exactly as on the sheet), found on every sheet where it is visible: the Model sheet and, on
// layouts, paper space and each viewport (inside the viewport's clip, not on a layer frozen in that viewport, inside
// block clips and the printed area). Sheet coordinates are mm from the lower left corner of the sheet, y up.
import { projector, opsTo2D } from '../../render/render.js';
import { WORD } from './words.js';

// ---------- text lines from prims ----------
// Text prims are runs (one font, one format); runs of the same object on one baseline are joined into a line.
// A gap wider than 0.3 of the text height (tabs, columns) counts as a space. Stacked fractions (p.stk 1 = upper,
// 2 = lower part) read as "upper/lower".
function runOf(p, fonts) {
  const ax = p.ax, ay = p.ay;
  const la = Math.hypot(ax[0], ax[1], ax[2]);
  if (!(la > 0)) return null;
  const u = [ax[0] / la, ax[1] / la, ax[2] / la];
  let w;
  try { w = fonts.width(p.s, p.font); } catch (e) { w = NaN; }
  if (!(w >= 0)) w = [...p.s].length * 0.6;
  let capF = 0.7;
  try { const m = fonts.metrics(p.font); if (m && m.cap > 0) capF = m.cap; } catch (e) { /* default */ }
  const em = Math.hypot(ay[0], ay[1], ay[2]);
  return { p, s: p.s, u, la, w: w * la, em, cap: em * capF };
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

function sameGroup(a, b) {
  return a.handle === b.handle && (a.clip || null) === (b.clip || null) && String(a.layers) === String(b.layers);
}

// lines: [{ s, runs: [{ r (run), i0, i1 (character range in s), a0, a1 (along the line, world units) }], O, u, v,
//   cap, p (first prim) }]
export function textLines(prims, fonts) {
  const lines = [];
  let cur = null;
  const close = () => { if (cur && cur.s.trim()) lines.push(cur); cur = null; };
  const start = (r, s) => {
    close();
    const v0 = r.p.ay, vu = dot(v0, r.u);
    let v = [v0[0] - r.u[0] * vu, v0[1] - r.u[1] * vu, v0[2] - r.u[2] * vu];
    const lv = Math.hypot(v[0], v[1], v[2]) || 1; v = v.map(x => x / lv);
    cur = { s: '', runs: [], O: r.p.org.slice(), u: r.u, v, cap: r.cap, em: r.em, p: r.p };
  };
  const append = (r, s, a0, a1, gap) => {
    if (gap && !/\s$/.test(cur.s) && !/^\s/.test(s)) cur.s += ' ';
    const i0 = cur.s.length;
    cur.s += s;
    cur.runs.push({ r, i0, i1: cur.s.length, a0, a1 });
  };
  const fits = (r, tolPerp) => {
    if (!cur || !sameGroup(cur.p, r.p)) return null;
    if (dot(cur.u, r.u) < 0.999) return null;
    const d = sub(r.p.org, cur.O);
    const along = dot(d, cur.u), perp = dot(d, cur.v);
    if (Math.abs(perp) > tolPerp * cur.em) return null;
    const last = cur.runs[cur.runs.length - 1];
    const end = last ? last.a1 : 0;
    // OLE pictures: each metafile text call is one cell, so only touching runs join
    if (along < end - 0.5 * cur.em || along > end + (r.p.ole ? 0.3 : 30) * cur.em) return null;
    return { along, gap: along - end > 0.3 * cur.em };
  };
  for (let i = 0; i < prims.length; i++) {
    const p = prims[i];
    if (p.t !== 'text' || !p.s) continue;
    const r = runOf(p, fonts);
    if (!r) continue;
    if (p.stk === 1) {
      // stacked fraction: upper runs then lower runs of the same object
      const up = [r], lo = [];
      let j = i + 1;
      for (; j < prims.length; j++) {
        const q = prims[j];
        if (q.t !== 'text') continue;
        if (q.handle !== p.handle || !(q.stk === 1 || q.stk === 2)) break;
        if (q.stk === 1 && lo.length) break;
        const rq = runOf(q, fonts); if (!rq) continue;
        (q.stk === 1 ? up : lo).push(rq);
      }
      i = j - 1;
      const all = up.concat(lo);
      const s = up.map(x => x.s).join('') + (lo.length ? '/' + lo.map(x => x.s).join('') : '');
      let f = fits(r, 1.2);
      if (!f) { start(r); f = { along: 0, gap: false }; }
      let a0 = Infinity, a1 = -Infinity;
      for (const x of all) { const al = dot(sub(x.p.org, cur.O), cur.u); a0 = Math.min(a0, al); a1 = Math.max(a1, al + x.w); }
      append({ ...r, s, w: a1 - a0, stack: all }, s, a0, a1, f.gap);
      continue;
    }
    let f = fits(r, 0.25);
    if (!f) { start(r); f = { along: 0, gap: false }; }
    append(r, r.s, f.along, f.along + r.w, f.gap);
  }
  close();
  return lines;
}

// Text items of OLE pictures (schedules pasted from Excel) as text prims in world coordinates.
export function oleTextPrims(p) {
  const out = [];
  const [UL, UR, LL] = p.corners;
  const [fx0, fy0, fx1, fy1] = p.frame;
  const fw = (fx1 - fx0) || 1, fh = (fy1 - fy0) || 1;
  const ux = sub(UR, UL).map(x => x / fw), vy = sub(LL, UL).map(x => x / fh);
  const X = (x, y) => [UL[0] + (x - fx0) * ux[0] + (y - fy0) * vy[0], UL[1] + (x - fx0) * ux[1] + (y - fy0) * vy[1], UL[2] + (x - fx0) * ux[2] + (y - fy0) * vy[2]];
  const L = (x, y) => [x * ux[0] + y * vy[0], x * ux[1] + y * vy[1], x * ux[2] + y * vy[2]];
  for (const g of p.groups || []) {
    if (g.clip && g.clip.rects && !g.clip.rects.length) continue;
    for (const it of g.items) {
      if (it.k !== 'text' || !it.s) continue;
      out.push({ t: 'text', s: it.s, font: it.font, org: X(it.org[0], it.org[1]), ax: L(it.ax[0], it.ax[1]), ay: L(it.ay[0], it.ay[1]), handle: p.handle, layers: p.layers, clip: p.clip, ole: true });
    }
  }
  return out;
}

const linesCache = new WeakMap();
export function linesOf(prims, fonts) {
  let L = linesCache.get(prims);
  if (L) return L;
  const text = [];
  for (const p of prims) {
    if (p.t === 'text') text.push(p);
    else if (p.t === 'ole') text.push(...oleTextPrims(p));
  }
  L = textLines(text, fonts);
  linesCache.set(prims, L);
  return L;
}

// ---------- where a sheet shows things ----------
// Flattened polygons (sheet mm) of a path in ops form (op 0 move, 1 line, 2 cubic, 3 close).
export function opsPolys(ops) {
  const polys = [];
  let cur = null, x = 0, y = 0;
  for (let i = 0; i < ops.length;) {
    const op = ops[i];
    if (op === 0) { cur = [[ops[i + 1], ops[i + 2]]]; polys.push(cur); x = ops[i + 1]; y = ops[i + 2]; i += 3; }
    else if (op === 1) { if (!cur) { cur = [[x, y]]; polys.push(cur); } x = ops[i + 1]; y = ops[i + 2]; cur.push([x, y]); i += 3; }
    else if (op === 2) {
      if (!cur) { cur = [[x, y]]; polys.push(cur); }
      const x0 = x, y0 = y, x1 = ops[i + 1], y1 = ops[i + 2], x2 = ops[i + 3], y2 = ops[i + 4], x3 = ops[i + 5], y3 = ops[i + 6];
      for (let k = 1; k <= 16; k++) {
        const t = k / 16, m = 1 - t;
        cur.push([m * m * m * x0 + 3 * m * m * t * x1 + 3 * m * t * t * x2 + t * t * t * x3, m * m * m * y0 + 3 * m * m * t * y1 + 3 * m * t * t * y2 + t * t * t * y3]);
      }
      x = x3; y = y3; i += 7;
    } else { if (cur && cur.length) { x = cur[0][0]; y = cur[0][1]; } cur = null; i += 1; }
  }
  return polys.filter(p => p.length >= 3);
}
// even-odd inside test over all polygons
export function insidePolys(polys, x, y) {
  let c = false;
  for (const P of polys) {
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
      const a = P[i], b = P[j];
      if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
    }
  }
  return c;
}
const alongNormal = (c, V) => Math.abs(V.z[0] * c.n[0] + V.z[1] * c.n[1] + V.z[2] * c.n[2]) > 0.999;
// true when sheet point (x, y) is inside every block clip (XCLIP) of the chain c, seen with view transform vt
export function insideBlockClips(c, vt, P, x, y) {
  for (let k = c; k; k = k.parent) {
    if (!alongNormal(k, vt.V)) continue; // drawn unclipped in other views (render.js)
    if (!k._fpolys || k._fvt !== vt) { k._fvt = vt; k._fpolys = opsPolys(opsTo2D(k.d, P)); }
    if (!insidePolys(k._fpolys, x, y)) return false;
  }
  return true;
}

// The parts of a sheet: [{ kind: 'model' | 'paper', vt, P, prims, frozen (Set|null), viewportId, viewportHandle,
//   clip: polygons (sheet mm) | null, plot: [x0, y0, x1, y1] | null }]. scene = { sheet(idx), geometry(idx),
//   modelPrims(), paperPrims(idx) } for the drawing as shown (layer overrides included).
export function sheetParts(doc, idx, scene) {
  const g = scene.geometry(idx);
  const parts = [];
  const plot = g.plotClip ? g.plotClip.slice() : [0, 0, g.widthMM, g.heightMM];
  const pv = g.items.find(x => x.paper);
  for (const it of g.items) {
    if (it.prims) { parts.push({ kind: 'model', vt: it.vt, P: projector(it.vt), prims: it.prims, frozen: null, viewportId: null, clip: null, plot }); continue; }
    if (it.paper) { parts.push({ kind: 'paper', vt: it.vt, P: projector(it.vt), prims: scene.paperPrims(idx), frozen: null, viewportId: null, clip: null, plot }); continue; }
    if (it.model) {
      let clip = null;
      if (it.vp.clipHandle && pv) {
        const cp = scene.paperPrims(idx).find(p => p.handle && String(p.handle).toUpperCase() === String(it.vp.clipHandle).toUpperCase() && p.t === 'path');
        if (cp) clip = opsPolys(opsTo2D(cp.d, projector(pv.vt)));
      }
      const r = it.clipRect;
      if (!clip) clip = [[[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]]];
      const ve = it.vp.entity || {};
      parts.push({ kind: 'model', vt: it.vt, P: projector(it.vt), prims: scene.modelPrims(), frozen: it.frozen && it.frozen.size ? it.frozen : null, viewportId: ve.handle != null ? String(ve.handle) : null, clip, plot });
    }
  }
  return parts;
}
// Is sheet point (x, y) of prim p shown by this sheet part?
export function partShows(part, p, x, y) {
  if (part.frozen && p.layers && p.layers.some(l => part.frozen.has(l))) return false;
  const pl = part.plot;
  if (pl && (x < pl[0] || x > pl[2] || y < pl[1] || y > pl[3])) return false;
  if (part.clip && !insidePolys(part.clip, x, y)) return false;
  if (p.clip && !insideBlockClips(p.clip, part.vt, part.P, x, y)) return false;
  return true;
}

// ---------- search ----------
// RegExp for the query: plain text, or with wildcards * (any characters) and ? (one character)
function queryRegex(q, o) {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const src = o.wildcards ? q.split(/([*?])/).map(t => (t === '*' ? '[^]*?' : t === '?' ? '.' : esc(t))).join('') : esc(q);
  return new RegExp(src, 'gu' + (o.matchCase ? '' : 'i'));
}
function matches(line, re, o) {
  const res = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(line.s))) {
    const i0 = m.index, i1 = m.index + m[0].length;
    if (i1 === i0) { re.lastIndex++; continue; }
    re.lastIndex = i0 + 1;
    if (o.wholeWord) {
      const b = [...line.s.slice(0, i0)].pop(), a = [...line.s.slice(i1)][0];
      const first = [...m[0]][0], last = [...m[0]].pop();
      if ((b && WORD.test(b) && WORD.test(first)) || (a && WORD.test(a) && WORD.test(last))) continue;
    }
    res.push([i0, i1]);
  }
  return res;
}
// along-line range (world units) of characters i0..i1 of a line
function spanOf(line, i0, i1, fonts) {
  let a0 = null, a1 = null;
  for (const run of line.runs) {
    if (run.i1 <= i0 || run.i0 >= i1) continue;
    const r = run.r;
    let s0 = run.a0, s1 = run.a1;
    if (!r.stack && !r.p.actual && r.w > 0) {
      const k0 = Math.max(0, i0 - run.i0), k1 = Math.min(r.s.length, i1 - run.i0);
      try {
        const total = fonts.width(r.s, r.p.font) || 1;
        s0 = run.a0 + (k0 ? fonts.width(r.s.slice(0, k0), r.p.font) / total : 0) * r.w;
        s1 = run.a0 + (k1 < r.s.length ? fonts.width(r.s.slice(0, k1), r.p.font) / total : 1) * r.w;
      } catch (e) { /* whole run */ }
    }
    a0 = a0 == null ? s0 : Math.min(a0, s0);
    a1 = a1 == null ? s1 : Math.max(a1, s1);
  }
  if (a0 == null) { const r = line.runs[0]; a0 = r.a0; a1 = r.a1; }
  return [a0, a1];
}

// owner of an object inside a dimension / table block, for the handle and the kind of text reported
export function ownerIndex(drawing) {
  if (drawing._catOwners) return drawing._catOwners;
  const byHandle = new Map(), ownerOf = new Map();
  const blockOwner = new Map(); // block name -> DIMENSION / TABLE / MULTILEADER referencing it
  const all = [];
  for (const b of drawing.db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) all.push([e, b]);
  for (const e of drawing.db.entities || []) all.push([e, null]);
  for (const [e, b] of all) {
    if (e.handle != null) byHandle.set(String(e.handle).toUpperCase(), e);
    for (const a of e.attribs || []) if (a.handle != null) byHandle.set(String(a.handle).toUpperCase(), a);
    if ((e.type === 'DIMENSION' || e.type === 'ACAD_TABLE' || e.type === 'TABLE') && e.name) blockOwner.set(e.name, e);
  }
  for (const b of drawing.db.tables.BLOCK_RECORD.entries) {
    const own = blockOwner.get(b.name);
    if (own) for (const e of b.entities || []) if (e.handle != null) ownerOf.set(String(e.handle).toUpperCase(), own);
  }
  drawing._catOwners = { byHandle, ownerOf };
  return drawing._catOwners;
}
const KIND = { TEXT: 'text', MTEXT: 'mtext', ATTRIB: 'attribute', ATTDEF: 'attribute definition', DIMENSION: 'dimension', ACAD_TABLE: 'table', TABLE: 'table', MULTILEADER: 'multileader', OLE2FRAME: 'schedule (OLE)', TOLERANCE: 'tolerance', LEADER: 'leader' };

// scene: see sheetParts. Returns [{ text, match:[i0,i1], sheetIdx, xmm, ymm, hMM, rotDeg, layer, handle, kind,
//   box:[[x,y] x4], viewportId, space }]
export function findText(doc, scene, fonts, query, o = {}) {
  const q = String(query == null ? '' : query).trim();
  if (!q) return [];
  const own = ownerIndex(doc.drawing);
  const out = [];
  const re = queryRegex(q, o);
  const want = (kind, inBlock, layer) => {
    if (o.includeText === false && (kind === 'text' || kind === 'mtext')) return false;
    if (o.includeAttributes === false && /^attribute/.test(kind)) return false;
    if (o.includeDimensions === false && kind === 'dimension') return false;
    if (o.includeTables === false && kind === 'table') return false;
    if (o.includeLeaders === false && (kind === 'multileader' || kind === 'leader')) return false;
    if (o.includeOle === false && kind === KIND.OLE2FRAME) return false;
    if (o.includeBlocks === false && inBlock) return false;
    if (o.includeXrefs === false && /\|/.test(layer)) return false;
    return true;
  };
  const sheets = o.sheets && o.sheets.length ? o.sheets : doc.sheets.map(s => s.index);
  for (const idx of sheets) {
    for (const part of sheetParts(doc, idx, scene)) {
      const lines = linesOf(part.prims, fonts);
      for (const line of lines) {
        const ms = matches(line, re, o);
        if (!ms.length) continue;
        for (const [i0, i1] of ms) {
          const [a0, a1] = spanOf(line, i0, i1, fonts);
          const W = (a, b) => [line.O[0] + line.u[0] * a + line.v[0] * b, line.O[1] + line.u[1] * a + line.v[1] * b, line.O[2] + line.u[2] * a + line.v[2] * b];
          const h = line.cap;
          const box = [W(a0, 0), W(a1, 0), W(a1, h), W(a0, h)].map(w => part.P(w[0], w[1], w[2]));
          const cx = (box[0][0] + box[2][0]) / 2, cy = (box[0][1] + box[2][1]) / 2;
          const p = line.p;
          // render.js does not draw text smaller than 0.01 mm (em) on the sheet
          const e0 = part.P(p.org[0], p.org[1], p.org[2]), e1 = part.P(p.org[0] + p.ay[0], p.org[1] + p.ay[1], p.org[2] + p.ay[2]);
          if (Math.hypot(e1[0] - e0[0], e1[1] - e0[1]) < 0.01) continue;
          if (!partShows(part, p, cx, cy)) continue;
          const hk = p.handle != null ? String(p.handle).toUpperCase() : null;
          const ent = hk ? own.byHandle.get(hk) : null;
          const owner = hk ? own.ownerOf.get(hk) : null;
          const top = owner || ent;
          const kind = p.ole ? KIND.OLE2FRAME : top ? (KIND[top.type] || String(top.type).toLowerCase()) : 'text';
          const layer = p.layers && p.layers.length ? p.layers[p.layers.length - 1] : '0';
          const inBlock = !!(p.layers && p.layers.length > 1 && !owner && !(ent && ent.type === 'ATTRIB' && p.layers.length === 1));
          if (!want(kind, inBlock, layer)) continue;
          const rot = Math.atan2(box[1][1] - box[0][1], box[1][0] - box[0][0]) * 180 / Math.PI;
          out.push({
            text: line.s, match: [i0, i1], sheetIdx: idx, xmm: cx, ymm: cy,
            hMM: Math.hypot(box[3][0] - box[0][0], box[3][1] - box[0][1]), rotDeg: Math.round(((rot % 360) + 360) % 360 * 1e6) / 1e6,
            layer, // as drawn (layer 0 in blocks: the block reference's layer)
            handle: top && top.handle != null ? String(top.handle) : (p.handle != null ? String(p.handle) : null),
            kind, inBlock, box, viewportId: part.viewportId, space: part.kind,
          });
        }
      }
    }
  }
  return out;
}
