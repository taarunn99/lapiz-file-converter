// Totals by layer and by kind (engine.layerTotals): what AutoCAD users get with QSELECT and the Properties palette
// (several hatches selected show "Cumulative Area"), for one layer or a set of layers, on the current sheet or in the
// whole drawing.
//
// Every object is measured from its exact geometry (query/entgeom.js), never from the drawn curves:
// - lengths: lines, arcs, circles (circumference), ellipses, polylines (2D, 3D; open ones by their length, closed
//   ones by their perimeter, which is their length as AutoCAD gives it) and splines;
// - areas: closed outlines (closed polylines, also polylines whose last point is their first, circles, whole
//   ellipses, closed splines) and filled areas (hatches, islands subtracted as the hatch style says). An outline or
//   a hatch boundary that crosses or touches itself has no area in AutoCAD: it is left out of the area and counted
//   as "no area". Open outlines count as length only. 2D solids, regions and 3D objects are counted, not measured
//   (AutoCAD's AREA does not report solids).
// - symbols (blocks) are taken apart through their placement (insertion point, scale, rotation, mirror, extrusion),
//   nested symbols too, and every copy of a block array (MINSERT); the symbol itself counts as one object of the
//   kind "symbol". Objects on layer 0 inside a symbol belong to the symbol's layer (as AutoCAD draws them).
//   Dimensions, tables and leader notes are one object each; their insides are not lines of the drawing.
// - what is hidden is left out unless asked (includeHidden), as AutoCAD draws it: an object whose layer is off,
//   frozen or not printed; everything inside a symbol whose layer is frozen; objects switched invisible. The
//   viewer's layer choices (overrides) count as the layers' states.
// Scopes: 'model' (model space), 'all' (model space and the paper of every sheet), 'sheet' (what sheet sheetIdx
// shows: on the Model sheet the model space, on a layout its paper and the model objects seen through its views,
// each object once however many views show it; an object partly outside the views counts whole and is counted in
// `partial`; layers frozen in a view stay hidden in that view).
// Paper objects (title blocks, notes on the sheet) are kept apart from the model: their sizes are paper mm.
import { entityGeometry } from '../query/entgeom.js';
import { mapCurve, sampleCurve } from '../query/curves.js';
import { pointInPoly } from '../query/ops2d.js';
import { mmul, translate, scale, rotZ, ocsMatrix, IDENT } from '../math3.js';
import { rootSpaces, layerStates, normalizeOverrides, overridesKey } from './layers.js';

// Object kinds, in the order they are listed, with plain names (one, many).
export const KINDS = [
  ['line', 'Line', 'Lines'], ['polyline', 'Polyline', 'Polylines'], ['arc', 'Arc', 'Arcs'], ['circle', 'Circle', 'Circles'],
  ['ellipse', 'Ellipse', 'Ellipses'], ['spline', 'Curve (spline)', 'Curves (splines)'], ['hatch', 'Filled area (hatch)', 'Filled areas (hatches)'],
  ['solid', 'Filled shape', 'Filled shapes'], ['region', 'Region or 3D object', 'Regions and 3D objects'], ['symbol', 'Symbol (block)', 'Symbols (blocks)'],
  ['text', 'Text', 'Texts'], ['dimension', 'Dimension', 'Dimensions'], ['leader', 'Leader', 'Leaders'], ['table', 'Table', 'Tables'],
  ['point', 'Point', 'Points'], ['other', 'Other object', 'Other objects'],
];
const TYPE_KIND = {
  LINE: 'line', ARC: 'arc', CIRCLE: 'circle', ELLIPSE: 'ellipse', LWPOLYLINE: 'polyline', POLYLINE2D: 'polyline', POLYLINE3D: 'polyline',
  SPLINE: 'spline', HATCH: 'hatch', SOLID: 'solid', TRACE: 'solid', '3DFACE': 'solid', REGION: 'region', '3DSOLID': 'region', BODY: 'region',
  SURFACE: 'region', MESH: 'region', INSERT: 'symbol', TEXT: 'text', MTEXT: 'text', ATTDEF: 'text', DIMENSION: 'dimension', LEADER: 'leader',
  MULTILEADER: 'leader', ACAD_TABLE: 'table', TABLE: 'table', POINT: 'point',
};
// kinds whose length is added up, and kinds that can be closed outlines
export const LENGTH_KINDS = ['line', 'polyline', 'arc', 'circle', 'ellipse', 'spline'];
export const OUTLINE_KINDS = ['polyline', 'circle', 'ellipse', 'spline'];
const MEASURED = new Set([...LENGTH_KINDS, 'hatch']);

// One kind's numbers: n objects; length (sum) over lengthN of them; area (sum) over areaN closed ones; noArea:
// closed ones whose outline crosses itself (no area); open / closed: how many; approx: values worked out numerically
// (splines, ellipse arcs inside stretched symbols) rather than by a closed formula.
function newKind() { return { n: 0, length: 0, lengthN: 0, area: 0, areaN: 0, noArea: 0, open: 0, closed: 0, approx: 0 }; }
function newAcc() { return { objects: 0, partial: 0, kinds: {} }; }
function addTo(acc, kind, m) {
  acc.objects++;
  const k = acc.kinds[kind] || (acc.kinds[kind] = newKind());
  k.n++;
  if (!m) return;
  if (m.length != null && isFinite(m.length)) { k.length += m.length; k.lengthN++; }
  if (m.closed) k.closed++; else if (m.length != null) k.open++;
  if (m.area != null && isFinite(m.area)) { k.area += m.area; k.areaN++; }
  if (m.noArea) k.noArea++;
  if (m.approx) k.approx++;
}

// Length and area of one placed object as the Properties palette gives them (see the top of this file).
export function measureObject(e, M) {
  const kind = TYPE_KIND[e.type] || 'other';
  if (!MEASURED.has(kind)) return { kind, m: null };
  if ((e.type === 'POLYLINE2D') && ((e.flag || 0) & 80)) return { kind: 'region', m: null }; // polyface and polygon meshes: 3D objects
  const g = entityGeometry(e, M);
  const G = g.geom || {};
  const approx = g.exact === false;
  if (kind === 'hatch') {
    if (G.area == null) return { kind, m: { closed: true, noArea: true, approx } };
    return { kind, m: { area: G.area, closed: true, approx } };
  }
  const m = { length: G.length, closed: false, approx };
  if (kind === 'circle') { m.closed = true; m.area = G.area; }
  else if (kind === 'ellipse') { if (G.closed) { m.closed = true; m.area = G.area; } }
  else if (kind === 'polyline') {
    // closed: closed in the file, or drawn round to its first point (the outline "area at a point" uses too)
    let closed = !!G.closed;
    const P = G.vertices;
    if (!closed && e.type !== 'POLYLINE3D' && P && P.length > 2) { const a = P[0], b = P[P.length - 1]; closed = Math.hypot(a[0] - b[0], a[1] - b[1], (a[2] || 0) - (b[2] || 0)) <= 1e-9 * (1 + Math.hypot(a[0], a[1], a[2] || 0)); }
    if (closed && g.curves.length) { m.closed = true; if (G.area == null) m.noArea = true; else m.area = G.area; }
  } else if (kind === 'spline') {
    if (G.closed) { m.closed = true; if (G.area == null) m.noArea = true; else m.area = G.area; }
  }
  if (m.length == null || !isFinite(m.length)) m.length = null;
  return { kind, m };
}


// ---------- the walk ----------
// Every object of the spaces asked for, placed (matrix M: block coordinates -> world or paper coordinates), with its
// layer as drawn (eff), the layers of the symbols it is in (chain), and whether it is shown.
// cb(e, M, eff, chain, space, shown) ; returns nothing. A generator: yields now and then (time slices).
function* walkSpace(drawing, entities, space, S, cb, budget) {
  const { blocks } = drawing;
  const z = S.get('0') || { frozen: false, hide: false };
  const st = (n) => S.get(n) || z;
  let work = 0;
  function* walk(ents, M, inherit, chain, frozenAbove, depth, stack) {
    for (const e of ents || []) {
      if (!e || !e.type || e.type === 'VIEWPORT' || e.type === 'ATTRIB') continue;
      if (e.type === 'ATTDEF' && depth > 0) continue; // inside a symbol: drawn by its block references as their values
      if (e.isVisible === false) continue;
      if ((++work & 255) === 0) yield;
      if (budget.n-- <= 0) return;
      const eff = e.layer === '0' && inherit != null ? inherit : (e.layer || '0');
      const shown = !frozenAbove && !st(eff).hide;
      cb(e, M, eff, chain, space, shown);
      if (e.type !== 'INSERT' || !e.name) continue;
      const b = blocks.get(e.name);
      if (!b || depth >= 100 || stack.includes(e.name)) continue;
      const frozen = frozenAbove || st(eff).frozen;
      if (frozen) continue; // a frozen symbol hides everything in it
      const bp = b.basePoint || { x: 0, y: 0, z: 0 };
      const Mo = mmul(M, ocsMatrix(e.extrusionDirection));
      const ip = e.insertionPoint || { x: 0, y: 0, z: 0 };
      const rows = Math.max(1, e.rowCount || 1), cols = Math.max(1, e.columnCount || 1);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        let Mi = mmul(Mo, translate(ip.x, ip.y, ip.z || 0));
        Mi = mmul(Mi, rotZ(e.rotation || 0));
        if (rows > 1 || cols > 1) Mi = mmul(Mi, translate(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0), 0));
        Mi = mmul(Mi, scale(e.xScale || 1, e.yScale || 1, e.zScale || 1));
        Mi = mmul(Mi, translate(-bp.x, -bp.y, -(bp.z || 0)));
        yield* walk(b.entities, Mi, eff, chain.concat(eff), frozen, depth + 1, stack.concat(e.name));
      }
    }
  }
  yield* walk(entities, IDENT, null, [], false, 0, []);
}

// ---------- seen on a layout sheet ----------
// Does an object show in one of the sheet's views of the model? Its exact curves (and points) are mapped to the sheet
// and tested against each view's window (rectangle, or the clipped outline); a view where one of its layers is frozen
// does not show it. Returns 0 (not seen), 1 (seen whole in one view), 2 (seen, but partly outside the views).
const CHORD_MM = 0.005; // flattening of curves for this test only (never for values)
function sheetPolylines(g, v) {
  const s = v.s, t = v.t, V = v.V;
  const F = [V.x[0] * s, V.y[0] * s, 0, V.x[1] * s, V.y[1] * s, 0, V.x[2] * s, V.y[2] * s, 0, t[0], t[1], 0];
  const out = [];
  for (const c of g.curves) {
    const c2 = mapCurve(c, F);
    if (c2.k === 'L') { out.push([[c2.a[0], c2.a[1]], [c2.b[0], c2.b[1]]]); continue; }
    if (c2.k === 'A') {
      const R = Math.max(Math.hypot(c2.u[0], c2.u[1]), Math.hypot(c2.v[0], c2.v[1]));
      const dt = R > CHORD_MM ? 2 * Math.acos(1 - CHORD_MM / R) : Math.PI / 2;
      const n = Math.max(4, Math.min(20000, Math.ceil(Math.abs(c2.t1 - c2.t0) / dt)));
      const pl = [];
      for (let i = 0; i <= n; i++) { const a = c2.t0 + (c2.t1 - c2.t0) * i / n; pl.push([c2.c[0] + c2.u[0] * Math.cos(a) + c2.v[0] * Math.sin(a), c2.c[1] + c2.u[1] * Math.cos(a) + c2.v[1] * Math.sin(a)]); }
      out.push(pl);
      continue;
    }
    out.push(sampleCurve(c2, 64).map(q => [q[1], q[2]]));
  }
  for (const p of g.nodes.concat(g.ins)) { const q = [V.x[0] * p[0] + V.x[1] * p[1] + V.x[2] * (p[2] || 0), V.y[0] * p[0] + V.y[1] * p[1] + V.y[2] * (p[2] || 0)]; out.push([[q[0] * s + t[0], q[1] * s + t[1]]]); }
  return out;
}
function regionOf(v) {
  if (v._totRegion) return v._totRegion;
  const r = v.rect;
  const poly = v.clip && v.clip.length > 2 ? v.clip : [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
  v._totRegion = { poly, rect: r, inside: (x, y) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3] && (!v.clip || pointInPoly(v.clip, x, y)) };
  return v._totRegion;
}
const cross2 = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
function segsCross(a, b, c, d) {
  const d1 = cross2(c, d, a), d2 = cross2(c, d, b), d3 = cross2(a, b, c), d4 = cross2(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
function seenIn(pls, R, filledLoops) {
  let any = false, all = true;
  for (const pl of pls) for (const q of pl) { if (R.inside(q[0], q[1])) any = true; else all = false; }
  if (!any) {
    // a piece can pass through the window with both ends outside
    const E = R.poly;
    outer: for (const pl of pls) for (let i = 1; i < pl.length; i++) {
      const a = pl[i - 1], b = pl[i];
      if (Math.max(a[0], b[0]) < R.rect[0] || Math.min(a[0], b[0]) > R.rect[2] || Math.max(a[1], b[1]) < R.rect[1] || Math.min(a[1], b[1]) > R.rect[3]) continue;
      for (let k = 0; k < E.length; k++) if (segsCross(a, b, E[k], E[(k + 1) % E.length])) { any = true; break outer; }
    }
    // a filled area that covers the whole window
    if (!any && filledLoops) {
      for (const q of R.poly) { let ins = false; for (const L of filledLoops) if (pointInPoly(L, q[0], q[1])) ins = !ins; if (ins) { any = true; break; } }
    }
  }
  return any ? (all ? 1 : 2) : 0;
}
function seenOnSheet(e, M, layersOf, views) {
  let g;
  try { g = entityGeometry(e, M, { lite: true }); } catch (err) { return 0; }
  let best = 0;
  for (const v of views) {
    if (v.frozen && v.frozen.size && layersOf.some(l => v.frozen.has(l))) continue;
    const pls = sheetPolylines(g, v);
    if (!pls.length) continue;
    const filled = e.type === 'HATCH' || e.type === 'SOLID' || e.type === 'TRACE' ? pls.filter(pl => pl.length > 2) : null;
    const r = seenIn(pls, regionOf(v), filled && filled.length ? filled : null);
    if (r === 1) return 1;
    if (r) best = r;
  }
  return best;
}

// ---------- totals ----------
// o: { scope: 'sheet' | 'model' | 'all', sheetIdx, includeHidden, layerOverrides (default: the viewer's) }
// env: { views(idx) -> sheet views (query/sheetinfo.js sheetViews) } for the scope 'sheet' on a layout.
// Returns { scope, sheetIdx, units, paperUnits, layers: { [name]: { model: acc|null, paper: acc|null } }, objects,
//   approx }, acc = { objects, partial, kinds: { [kind]: { n, length, lengthN, area, areaN, noArea, open, closed,
//   approx } } }. Generator (yields between time slices).
export function* layerTotalsG(doc, o = {}, env = {}) {
  const drawing = doc.drawing;
  const { scope, ov, key } = totalsOptions(doc, o);
  const S = layerStates(drawing, ov);
  const roots = rootSpaces(drawing);
  const msRoot = roots[0];
  const sheet = o.sheetIdx != null ? doc.sheetsRaw[o.sheetIdx] : null;
  const jobs = []; // [entities, space]
  let views = null;
  if (scope === 'model' || (scope === 'sheet' && (!sheet || sheet.kind === 'model'))) jobs.push([msRoot.entities, 'model']);
  else if (scope === 'all') { jobs.push([msRoot.entities, 'model']); for (const r of roots.slice(1)) jobs.push([r.entities, 'paper']); }
  else {
    const Sv = env.views ? env.views(o.sheetIdx) : null;
    views = Sv ? Sv.views.filter(v => v.space === 'model') : [];
    if (views.length) jobs.push([msRoot.entities, 'model']);
    jobs.push([sheet.paperEntities || [], 'paper']);
  }
  const layers = {};
  let objects = 0, approx = 0;
  const budget = { n: 5e6 };
  const cb = (e, M, eff, chain, space, shown) => {
    if (!shown) return;
    let partial = false;
    if (views && space === 'model') {
      const r = seenOnSheet(e, M, chain.concat(eff), views);
      if (!r) return;
      partial = r === 2;
    }
    let res;
    try { res = measureObject(e, M); } catch (err) { res = { kind: TYPE_KIND[e.type] || 'other', m: null }; }
    const L = layers[eff] || (layers[eff] = { model: null, paper: null });
    const acc = L[space] || (L[space] = newAcc());
    addTo(acc, res.kind, res.m);
    if (partial) acc.partial++;
    objects++;
    if (res.m && res.m.approx) approx++;
  };
  for (const [ents, space] of jobs) yield* walkSpace(drawing, ents, space, S, cb, budget);
  const pu = sheet && sheet.kind === 'layout' ? sheet.unitMM || 1 : 1;
  return { scope, sheetIdx: o.sheetIdx != null ? o.sheetIdx : null, includeHidden: !!o.includeHidden, units: doc.units || null,
    paperUnits: { name: Math.abs(pu - 25.4) < 1e-9 ? 'in' : 'mm', unitMM: pu }, layers, objects, approx, truncated: budget.n <= 0, key };
}
// The scope, the layer overrides in force and a key for caching the result of these options.
export function totalsOptions(doc, o = {}) {
  const scope = o.scope === 'model' || o.scope === 'all' ? o.scope : 'sheet';
  const ov = o.includeHidden ? { '*': true } : normalizeOverrides(doc.drawing, Object.prototype.hasOwnProperty.call(o, 'layerOverrides') ? o.layerOverrides : doc.layerOverrides);
  const sheet = o.sheetIdx != null ? doc.sheetsRaw[o.sheetIdx] : null;
  // the Model sheet shows the model space: one result for both
  const sc = scope === 'sheet' && (!sheet || sheet.kind === 'model') ? 'model' : scope;
  return { scope, ov, key: [sc, sc === 'sheet' ? o.sheetIdx : '', o.includeHidden ? 1 : 0, overridesKey(ov)].join('|') };
}
export function layerTotals(doc, o, env) { const g = layerTotalsG(doc, o, env); let r; while (!(r = g.next()).done); return r.value; }

// ---------- adding up ----------
// The numbers of a set of layers (names; null = every layer) in one space: one acc, plus what the panel shows:
// length (lines, arcs, circles, ellipses, polylines, splines), outlineArea (closed outlines), hatchArea, noArea.
export function sumTotals(res, names, space = 'model') {
  const acc = newAcc();
  const list = names == null ? Object.keys(res.layers) : names;
  for (const n of list) {
    const L = res.layers[n];
    const a = L && L[space];
    if (!a) continue;
    acc.objects += a.objects; acc.partial += a.partial;
    for (const [k, v] of Object.entries(a.kinds)) {
      const t = acc.kinds[k] || (acc.kinds[k] = newKind());
      for (const f of Object.keys(t)) t[f] += v[f];
    }
  }
  return summary(acc);
}
export function summary(acc) {
  const K = acc.kinds, out = { ...acc, length: 0, lengthN: 0, outlineArea: 0, outlineN: 0, hatchArea: 0, hatchN: 0, noArea: 0, outlineNoArea: 0, hatchNoArea: 0, approx: 0 };
  for (const k of LENGTH_KINDS) if (K[k]) { out.length += K[k].length; out.lengthN += K[k].lengthN; }
  for (const k of OUTLINE_KINDS) if (K[k]) { out.outlineArea += K[k].area; out.outlineN += K[k].areaN; out.outlineNoArea += K[k].noArea; }
  if (K.hatch) { out.hatchArea = K.hatch.area; out.hatchN = K.hatch.areaN; out.hatchNoArea = K.hatch.noArea; }
  out.noArea = out.outlineNoArea + out.hatchNoArea;
  for (const k of Object.keys(K)) out.approx += K[k].approx;
  return out;
}
export const kindName = (k, n = 2) => { const r = KINDS.find(x => x[0] === k); return r ? (n === 1 ? r[1] : r[2]) : k; };
