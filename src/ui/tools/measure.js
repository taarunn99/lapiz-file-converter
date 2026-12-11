// Measure tool: lengths (one or a running total), areas (tap corners or tap inside, add and take away),
// wall and upstand areas, angles, radius, counts, and the estimator's takeoff list (Excel, CSV, copy).
// Every number comes from the engine (measureDistance, measurePolygon, areaAt, info, countBlocks); this file
// only converts units and adds up. A point that did not snap to the drawing is marked approximate.
import './measure/measure.css';
import * as C from './measure/calc.js';
import { Takeoff } from './measure/takeoff.js';
import { toXLSX, toCSV, toTSV } from './measure/export.js';
import * as O from './measure/overlay.js';

const MODES = [
  { id: 'length', label: 'Length', icon: '<path d="M4.5 19.5 19.5 4.5"/><path d="m2.75 16.75 4.5 4.5M16.75 2.75l4.5 4.5"/><path d="m9 12 2.2 2.2M12 9l2.2 2.2"/>' },
  { id: 'area', label: 'Area', icon: '<path d="M4.5 8 11 4l8.5 4.5-2 11H6z"/><path d="m8 18 9-9M5.75 14.25 11.5 8.5M12 18.75l6.25-6.25" opacity=".55"/>' },
  { id: 'angle', label: 'Angle', icon: '<path d="M4 19.5h16.5M4 19.5 16 5"/><path d="M10.5 19.5a6.5 6.5 0 0 0-2-4.75"/>' },
  { id: 'radius', label: 'Radius', icon: '<circle cx="12" cy="12" r="8.25"/><path d="m12 12 5.8-5.8"/><circle cx="12" cy="12" r="1.2"/>' },
  { id: 'count', label: 'Count', icon: '<circle cx="7" cy="7.5" r="3"/><circle cx="17" cy="7.5" r="3"/><circle cx="7" cy="17" r="3"/><path d="M17 14v6M14 17h6"/>' },
];
const SVG = (body) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICON = {
  undo: '<path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>',
  done: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  save: '<path d="M12 4.5v11M7 10.5l5 5 5-5"/><path d="M4.5 19.5h15"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  edit: '<path d="M14.5 5.5 18.5 9.5 9 19H5v-4z"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5"/>',
  xls: '<rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="m8.5 8.5 7 7M15.5 8.5l-7 7"/>',
  csv: '<path d="M6 3.5h8.5L19 8v12.5H6z"/><path d="M14.5 3.5V8H19M9 13h7M9 16.5h7"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  clear: '<path d="M6 6l12 12M18 6 6 18"/>',
};
const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const verb = () => (coarse() ? 'Tap' : 'Click');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SNAP_ALL = ['endpoint', 'midpoint', 'center', 'quadrant', 'node', 'insertion', 'intersection', 'perpendicular', 'nearest'];
const SNAP_COUNT = ['insertion', 'center', 'node', 'endpoint'];
const DOUBLE_MS = 330, DOUBLE_PX = 26;
// Phones: a finger that moves before it has held still this long moves the drawing; held still, it shows the magnifier.
const HOLD_MS = 250, DRAG_PX = 10;

// ---------- per drawing state ----------
const states = new WeakMap();
function S(ctx) {
  let s = states.get(ctx);
  if (!s) {
    s = {
      ctx, takeoff: new Takeoff(ctx.store), loaded: null,
      mode: 'length', lengthKind: 'one', areaMethod: 'corners', areaSign: 1, curveNext: false, countKind: 'tap',
      pts: [], arcMid: null, parts: [], hover: null, hoverArea: null, picks: [], pick: null, markers: [], like: null,
      result: null, seq: 0, ix: new Map(), ixReady: new Map(), infoCache: new Map(), ixMsg: '',
      sheetIdx: ctx.sheetIdx, lastTap: null, ownDbl: false, saving: null, editing: null, selected: null,
      height: '', heightUnit: 'mm', panel: null, unitsOpen: false, confirmClear: false, confirmDel: null, busy: '',
    };
    s.loaded = s.takeoff.load().then(() => { refreshList(s); refreshUnits(s); ctx.viewer.requestOverlay(); });
    s.takeoff.onChange(() => { refreshList(s); ctx.viewer.requestOverlay(); });
    states.set(ctx, s);
  }
  return s;
}

// ---------- engine access ----------
function hasQuery(ctx) { return typeof ctx.engine.getQueryIndex === 'function'; }
function getIx(s) {
  const ctx = s.ctx, i = ctx.sheetIdx;
  if (!hasQuery(ctx)) return Promise.resolve(null);
  if (!s.ix.has(i)) {
    s.ixMsg = 'Getting the drawing ready for measuring';
    const p = Promise.resolve(ctx.engine.getQueryIndex(ctx.doc, i, {
      onProgress: (f) => { const pc = Math.round((typeof f === 'number' ? f : (f && f.fraction) || 0) * 100); s.ixMsg = 'Getting the drawing ready for measuring, ' + Math.max(0, Math.min(99, pc)) + '%'; hint(s); },
    })).then(ix => { s.ixReady.set(i, ix); s.ixMsg = ''; hint(s); return ix; })
      .catch(e => { console.error(e); s.ixMsg = ''; s.ix.delete(i); return null; });
    s.ix.set(i, p);
  }
  return s.ix.get(i);
}
function sheetInfo(s) {
  const ctx = s.ctx, i = ctx.sheetIdx;
  if (!s.sheetInfo || s.sheetInfo.idx !== i) {
    let v = null;
    try { v = ctx.engine.getSheetInfo ? ctx.engine.getSheetInfo(ctx.doc, i) : null; } catch (e) { v = null; }
    s.sheetInfo = { idx: i, v };
  }
  return s.sheetInfo.v;
}
function viewportOf(s, id) {
  const info = sheetInfo(s);
  if (!info || id == null) return null;
  return (info.viewports || []).find(v => v.id === id || v.handle === id) || null;
}
function infoOf(s, ix, id) {
  const k = s.ctx.sheetIdx + ':' + id;
  if (!s.infoCache.has(k)) { let v = null; try { v = ix.info(id); } catch (e) { v = null; } s.infoCache.set(k, v); }
  return s.infoCache.get(k);
}
const sheetName = (ctx, i) => { const sh = ctx.doc && ctx.doc.sheets && ctx.doc.sheets[i]; return sh ? (sh.name || (sh.kind === 'model' ? 'Model' : 'Sheet ' + (i + 1))) : 'Sheet ' + (i + 1); };
function scaleTextFor(s, p) {
  if (!p) return '';
  if (p.space === 'paper') return 'Paper';
  const vp = viewportOf(s, p.viewportId);
  if (vp) return vp.scaleText || ('1 paper mm = ' + C.fmt(vp.unitsPerMM, 4) + ' units');
  const sh = s.ctx.doc && s.ctx.doc.sheets && s.ctx.doc.sheets[s.ctx.sheetIdx];
  return sh && sh.kind === 'model' ? 'Model' : '';
}
function unitsOf(s, space) { return C.unitsFor(space, s.ctx.doc && s.ctx.doc.units, s.takeoff.units); }
const luprec = (s) => C.luprecOf(s.ctx.doc);

// A point under the finger or mouse: snapped to the drawing when something is close, otherwise free.
async function pointAt(s, xmm, ymm, pointerType, modes = SNAP_ALL) {
  const ctx = s.ctx;
  const ix = await getIx(s);
  const tolPx = pointerType === 'mouse' ? 12 : 26;
  const tol = tolPx / Math.max(1e-9, ctx.viewer.pxPerMM());
  const last = s.pts.length ? s.pts[s.pts.length - 1] : null;
  let sn = null;
  if (ix && ix.snap) { try { sn = await ix.snap(xmm, ymm, tol, { modes, from: last ? last.raw : null }); } catch (e) { console.warn(e); sn = null; } }
  if (sn && sn.world) {
    return { xmm: sn.xmm, ymm: sn.ymm, kind: sn.kind || 'nearest', world: sn.world, space: sn.space || 'model',
      viewportId: sn.viewportId == null ? null : sn.viewportId, raw: sn, exact: !!sn.kind && sn.kind !== 'nearest' };
  }
  let w = null;
  try { w = ix && ix.freePoint ? ix.freePoint(xmm, ymm) : ctx.engine.sheetToWorld ? await ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, xmm, ymm) : null; } catch (e) { w = null; }
  if (!w) return null;
  return { xmm, ymm, kind: null, world: { x: w.x, y: w.y, z: w.z || 0 }, space: w.space || 'model',
    viewportId: w.viewportId == null ? null : w.viewportId, raw: w, exact: false };
}
const withMids = (pts) => pts.flatMap(p => (p.midP ? [p, p.midP] : [p]));
const allExact = (pts) => withMids(pts).every(p => p.exact);
const sameView = (a, b) => a.space === b.space && (a.viewportId == null ? null : a.viewportId) === (b.viewportId == null ? null : b.viewportId);

async function distance(s, a, b) {
  const r = await s.ctx.engine.measureDistance(a.raw, b.raw);
  return r || { value: NaN };
}
// Area and perimeter of an outline of points (bulge on a point: the side from it to the next is an arc).
async function polygon(s, pts) {
  const E = s.ctx.engine;
  const raw = pts.map(p => (p.bulge ? { ...p.raw, bulge: p.bulge } : p.raw));
  const r = await E.measurePolygon(raw);
  if (!r || r.area == null || !Number.isFinite(r.area) || r.selfIntersecting) return { area: NaN, perimeter: NaN, exact: false };
  const out = { area: r.area, perimeter: r.perimeter, exact: r.exact !== false, curvesByTool: false, warning: r.warning || null, space: r.space || null };
  if (pts.some(p => p.bulge)) {
    // the engine may not know bulges: measure the straight outline too; if both agree, add the exact arc terms here
    const r0 = await E.measurePolygon(pts.map(p => p.raw));
    if (Math.abs(r0.area - r.area) <= 1e-12 * Math.max(1, Math.abs(r.area)) && Math.abs(r0.perimeter - r.perimeter) <= 1e-12 * Math.max(1, r.perimeter)) {
      const W = pts.map(p => ({ x: p.world.x, y: p.world.y }));
      let shoe = 0, segA = 0, chords = 0, arcs = 0;
      for (let i = 0; i < W.length; i++) {
        const p = W[i], q = W[(i + 1) % W.length];
        shoe += p.x * q.y - q.x * p.y;
        if (pts[i].bulge) { const sg = C.bulgeSegment(p, q, pts[i].bulge); segA += sg.area; chords += Math.hypot(q.x - p.x, q.y - p.y); arcs += sg.length; }
      }
      out.area = Math.abs(Math.sign(shoe || 1) * r0.area + segA);
      out.perimeter = r0.perimeter - chords + arcs;
      out.curvesByTool = true;
    }
  }
  return out;
}

// ---------- hints ----------
function hint(s) {
  const ctx = s.ctx;
  if (ctx.activeTool && ctx.activeTool !== 'measure') return;
  const v = verb();
  let h = '';
  if (s.ixMsg) h = s.ixMsg;
  else if (needsUnits(s)) h = 'Answer the units question in the panel first';
  else if (s.kept) h = 'Saved. Save it again as another item, or ' + v.toLowerCase() + ' the drawing to start a new one';
  else if (s.mode === 'length') {
    const n = s.pts.length;
    if (s.lengthKind === 'one') h = n === 0 ? v + ' where the length starts' : n === 1 ? 'Now ' + v.toLowerCase() + ' where it ends' : 'Save it, or ' + v.toLowerCase() + ' a new start point';
    else h = n === 0 ? v + ' the first point of the run' : v + ' the next point. Done or a double ' + v.toLowerCase() + ' finishes';
  } else if (s.mode === 'area') {
    const n = s.pts.length, cut = s.areaSign < 0;
    if (s.areaMethod === 'inside') h = cut ? v + ' inside the opening to take it away' : v + ' inside a closed outline or hatch';
    else if (s.arcMid) h = 'Now ' + v.toLowerCase() + ' where the curve ends';
    else if (s.curveNext && n) h = v + ' any point on the curve';
    else h = n === 0 ? v + (cut ? ' the first corner of the opening' : ' the first corner') : n < 3 ? v + ' the next corner' : v + ' the next corner, or Done to close the shape';
  } else if (s.mode === 'angle') h = s.picks.length === 1 ? v + ' the second line' : v + ' the first line';
  else if (s.mode === 'radius') h = v + ' an arc or a circle';
  else if (s.mode === 'count') h = s.countKind === 'like' ? v + ' one symbol, for example a drain, to count all the same ones' : v + ' each item to count it';
  if (ctx.ui && ctx.ui.setHint) ctx.ui.setHint(h);
  if (s.panel) { const el = s.panel.querySelector('.ms-sr'); if (el) el.textContent = h; }
}

function needsUnits(s) {
  const d = s.ctx.doc;
  if (!d) return false;
  return C.needsUnitQuestion(d.units, s.takeoff.units) && !s.unitsSkipped;
}

// ---------- current measurement ----------
function resetCurrent(s, keepParts = false) {
  s.pts = []; s.arcMid = null; s.hover = null; s.hoverArea = null; s.picks = []; s.pick = null;
  s.markers = []; s.like = null; s.saving = null; s.finished = false; s.kept = false;
  if (!keepParts) s.parts = [];
  s.seq++;
  s.result = null;
  s.curveNext = false;
}
function setMode(s, m) {
  if (s.mode === m) return;
  resetCurrent(s);
  s.mode = m;
  renderAll(s);
  hint(s);
  s.ctx.viewer.requestOverlay();
}

// Recompute the reading from the engine. live: include the point under the mouse.
async function recompute(s, live = false) {
  const seq = ++s.seq;
  let r = null;
  try {
    if (s.mode === 'length') r = await readLength(s, live);
    else if (s.mode === 'area') r = await readArea(s, live);
    else if (s.mode === 'angle') r = readAngle(s);
    else if (s.mode === 'radius') r = readRadius(s);
    else if (s.mode === 'count') r = readCount(s);
  } catch (e) { console.error(e); r = { error: 'This could not be measured. Try other points.' }; }
  if (seq !== s.seq) return;
  if (r) r.live = live;
  s.result = r;
  renderReadout(s);
  renderActions(s);
  renderWall(s);
  s.ctx.viewer.requestOverlay();
}

function accuracyText(pts, engineExact, what) {
  const free = pts.filter(p => !p.exact);
  if (engineExact && !free.length) return { exact: true, text: (what || 'Every point') + ' snapped to the drawing.' };
  if (!engineExact && !free.length) return { exact: false, text: 'The engine could only work this out approximately.' };
  const near = free.some(p => p.kind === 'nearest');
  return { exact: false, text: (free.length === 1 ? 'One point is' : free.length + ' points are') + (near ? ' on a line but not at a corner or end.' : ' free taps, not snapped.') + ' Zoom in and ' + verb().toLowerCase() + ' near a corner or line end for an exact value.' };
}
function viewNote(s, p) {
  if (!p) return null;
  if (p.space === 'sheet') return 'Measured on the paper in paper millimetres.';
  if (p.space === 'paper') return 'Measured on the paper (the layout sheet), in paper millimetres.';
  const vp = viewportOf(s, p.viewportId);
  if (vp) return 'Measured in the drawing through a view (viewport)' + (vp.scaleText ? ' at ' + vp.scaleText : '') + ', so this is the real size.';
  return null;
}
function plainViewWarning(space) {
  return space === 'paper'
    ? 'These points are in different views (viewports) of the drawing, so this is measured on the paper in paper millimetres, as AutoCAD does. For real sizes, measure inside one view.'
    : 'These points are in different views of the drawing, which can have different scales. Measure inside one view.';
}
function unitsLine(u) {
  if (u.known) return null;
  return 'This drawing does not say its units, so values are in drawing units only.';
}
// Measured on the paper (a layout sheet): millimetres of paper, never shown as metres of the site.
const onPaper = (space) => space === 'paper' || space === 'sheet';
const PAPER_SUB = 'On the paper, not a real size';
function paperWhy(pts) {
  return (pts || []).some(p => p && p.space === 'model')
    ? 'Not a real size: the points are in different views of the drawing, so this is the distance on the sheet of paper. Measure inside one view for real sizes.'
    : 'Not a real size: this was measured on the sheet of paper, outside the views of the drawing.';
}

async function readLength(s, live) {
  let pts = s.pts.slice();
  if (live && s.hover && !s.finished && (s.lengthKind === 'chain' || pts.length === 1)) pts.push(s.hover);
  if (pts.length < 2) return null;
  const segs = [];
  for (let i = 0; i + 1 < pts.length; i++) segs.push(await distance(s, pts[i], pts[i + 1]));
  const total = segs.reduce((a, g) => a + g.value, 0);
  // the engine says in which space it measured (two viewports: on the paper, as AutoCAD does)
  const space = segs.find(g => g.space) ? segs.find(g => g.space).space : pts[0].space;
  const u = unitsOf(s, space), lp = C.lengthParts(total, u, luprec(s));
  const engineExact = segs.every(g => g.exact !== false);
  const mixed = pts.some(p => !sameView(p, pts[0]));
  const warning = segs.map(g => g.warning).find(Boolean) || (mixed ? plainViewWarning(space) : null);
  const lines = [];
  const paper = onPaper(space);
  if (lp.mm && u.name !== 'mm') lines.push(['Millimetres', lp.mm]);
  const inM = (v) => (paper ? C.fmt(v, luprec(s)) + ' mm' : u.toMeters ? C.fmt(v * u.toMeters, 2) + ' m' : C.fmt(v, luprec(s)));
  if (pts.length === 2) {
    const g = segs[0];
    if (Number.isFinite(g.dx)) lines.push(['Across (X)', inM(Math.abs(g.dx))]);
    if (Number.isFinite(g.dy)) lines.push(['Up or down (Y)', inM(Math.abs(g.dy))]);
    if (g.dz && Math.abs(g.dz) > 1e-9) lines.push(['Height (Z)', inM(Math.abs(g.dz))]);
    if (Number.isFinite(g.angleDeg)) lines.push(['Angle from flat', C.fmtAngle(g.angleDeg, Math.max(1, C.auprecOf(s.ctx.doc)))]);
  } else {
    lines.push(['Parts', String(segs.length)]);
    const last = C.lengthParts(segs[segs.length - 1].value, u, luprec(s));
    lines.push(['Last part', paper ? last.drawing : last.m || last.drawing]);
  }
  const acc = warning ? { exact: false, text: 'See the warning below.' } : accuracyText(pts, engineExact, pts.length === 2 ? 'Both ends' : 'Every point');
  return {
    kind: (s.lengthKind === 'chain' ? 'Running total length' : 'Length') + (paper ? ' on the paper' : ''),
    big: paper ? lp.drawing : lp.m || lp.drawing, sub: paper ? PAPER_SUB : lp.m ? lp.drawing + ' in the drawing' : null, lines, acc, warning, note: paper ? paperWhy(pts) : viewNote(s, { ...pts[0], space }) || unitsLine(u),
    qty: paper ? NaN : lp.valueM, unit: 'm', value: total, valueUnits: u.name, exact: acc.exact && !warning,
    baseM: paper ? NaN : lp.valueM, baseWord: 'length', pts, segValues: segs.map(g => g.value), units: u, paper,
    complete: !live && (s.lengthKind === 'one' ? s.pts.length === 2 : !!s.finished),
  };
}

async function readArea(s, live) {
  const parts = s.parts.slice();
  let cur = null;
  const pts = s.pts.slice();
  if (live && s.hover && !s.arcMid && s.areaMethod === 'corners') pts.push(s.hover);
  if (s.areaMethod === 'corners' && pts.length >= 3) {
    if (crosses(pts)) return CROSSING;
    const r = await polygon(s, pts);
    if (!Number.isFinite(r.area)) return CROSSING;
    const space = r.space || pts[0].space;
    const u = unitsOf(s, space);
    const mixed = pts.some(p => !sameView(p, pts[0]));
    cur = { sign: s.areaSign, area: r.area, perimeter: r.perimeter, units: u, exact: r.exact && allExact(pts) && !mixed,
      pts, curvesByTool: r.curvesByTool, warning: r.warning || (mixed ? plainViewWarning(space) : null), current: true };
  }
  const all = cur ? [...parts, cur] : parts;
  if (!all.length) {
    if (live && s.hoverArea && s.hoverArea.res) return hoverAreaReading(s);
    return null;
  }
  let netM2 = 0, addPerM = 0, known = true, netDraw = 0, sameU = true;
  const u0 = all[0].units;
  for (const p of all) {
    if (!p.units.known) known = false;
    if (p.units.name !== u0.name || p.units.toMeters !== u0.toMeters) sameU = false;
    const k = p.units.toMeters || 0;
    netM2 += p.sign * p.area * k * k;
    netDraw += p.sign * p.area;
    if (p.sign > 0) addPerM += p.perimeter * k;
  }
  const dec = luprec(s);
  // on the paper: paper mm2 only, never m2 of the site; paper and drawing parts cannot be added up
  const paperN = all.filter(p => p.units.source === 'paper').length, paper = paperN === all.length, mixedPaper = paperN > 0 && !paper;
  if (paper || mixedPaper) known = false;
  const big = mixedPaper ? 'Cannot add these' : paper ? C.areaParts(netDraw, u0, dec).drawing : known ? C.fmt(netM2, 2) + ' m²' : C.fmt(netDraw, dec) + ' sq units';
  const sub = paper ? PAPER_SUB : known && sameU ? C.areaParts(netDraw, u0, dec).drawing + ' in the drawing' : null;
  const lines = [];
  const perimDraw = all.filter(p => p.sign > 0).reduce((a, p) => a + p.perimeter, 0);
  if (known) lines.push([all.length > 1 ? 'Edge length of added areas' : 'Perimeter', C.fmt(addPerM, 2) + ' m']);
  else if (!mixedPaper) lines.push([all.length > 1 ? 'Edge length of added areas' : 'Perimeter', C.fmt(perimDraw, dec) + (paper ? ' mm' : ' units')]);
  const exact = all.every(p => p.exact);
  const warning = all.map(p => p.warning).find(Boolean) || (mixedPaper ? 'Some parts were measured on the paper and some in the drawing, so they cannot be added up. Undo the part on the paper, or measure every part inside the same view.' : null);
  const cornerPts = withMids(all.flatMap(p => p.pts || []));
  let acc;
  const traced = all.filter(p => p.traced);
  if (warning) acc = { exact: false, text: 'See the warning below.' };
  else if (exact && traced.length && all.every(p => p.method === 'inside')) acc = { exact: true, text: 'Area from the lines around the point.' };
  else if (exact) acc = { exact: true, text: all.every(p => p.method === 'inside') ? 'Taken from the outline of the object in the drawing.' : all.some(p => p.method === 'inside') ? 'Taken from outlines in the drawing and snapped corners.' : 'Every corner snapped to the drawing.' };
  else if (cornerPts.some(p => !p.exact)) acc = accuracyText(cornerPts, true, 'Every corner');
  else acc = { exact: false, text: 'The drawing only gives this approximately (for example a curve stored as an approximation).' };
  const curveNote = all.some(p => p.curvesByTool) ? 'Curved sides are added with exact arc formulas.' : null;
  return {
    kind: (all.length > 1 ? 'Area, total' : s.areaSign < 0 && cur ? 'Area to take away' : 'Area') + (paper ? ' on the paper' : ''),
    big, sub, lines, acc, warning, note: paper ? paperWhy(all.flatMap(p => p.pts || [p.ref])) : [viewNote(s, all[0].pts ? all[0].pts[0] : all[0].ref), curveNote, traced.length ? [acc.text === 'Area from the lines around the point.' ? null : 'Area from the lines around the point.', traced[0].note].filter(Boolean).join(' ') : null, known || mixedPaper ? null : unitsLine(u0)].filter(Boolean).join(' ') || null,
    qty: known ? netM2 : NaN, unit: 'm2', value: sameU && !mixedPaper ? netDraw : NaN, valueUnits: u0.name + '2', exact: exact && !warning,
    baseM: known ? addPerM : NaN, baseWord: 'perimeter', parts: all, paper,
    complete: !live && parts.length > 0 && !cur,
  };
}
// AutoCAD shows no area for an outline that crosses itself; neither do we.
const CROSSING = { kind: 'Area', big: 'No area', lines: [], acc: { exact: false, text: '' }, qty: NaN, unit: 'm2', crossing: true,
  warning: 'No area: the outline crosses itself. Undo the last corner and go round the shape in order.' };
function crosses(pts) { return C.selfIntersects(sheetOutline(pts, true).map(p => [p[0], p[1]])); }
function hoverAreaReading(s) {
  const h = s.hoverArea, u = h.units, k = u.toMeters || 0;
  // an outline that crosses or touches itself has no area (AutoCAD shows none): never show it as 0.00
  if (h.res.area == null || h.res.noArea || !Number.isFinite(h.res.area)) return { kind: 'Area under the pointer', big: 'No area', lines: [], acc: { exact: false, text: h.res.note || 'No area: the outline crosses or touches itself.' }, preview: true, qty: NaN, unit: 'm2' };
  const paper = u.source === 'paper', dec = luprec(s);
  return { kind: 'Area under the pointer' + (paper ? ', on the paper' : ''), big: paper ? C.fmt(h.res.area, dec) + ' mm²' : u.known ? C.fmt(h.res.area * k * k, 2) + ' m²' : C.fmt(h.res.area, dec) + ' sq units',
    lines: [['Perimeter', paper ? C.fmt(h.res.perimeter, dec) + ' mm' : u.known ? C.fmt(h.res.perimeter * k, 2) + ' m' : C.fmt(h.res.perimeter, dec) + ' units']],
    acc: { exact: h.res.exact !== false, text: verb() + ' to use this area.' + (paper ? ' ' + PAPER_SUB + '.' : '') }, preview: true, qty: NaN, unit: 'm2' };
}

function readAngle(s) {
  if (s.picks.length < 2) {
    if (s.picks.length === 1) {
      const a = s.picks[0];
      return { kind: 'First line', big: C.fmtAngle(a.dirDeg, 2), lines: [['Direction from flat', C.fmtAngle(a.dirDeg, 2)]], acc: { exact: a.exact, text: 'Now ' + verb().toLowerCase() + ' the second line.' }, qty: NaN };
    }
    return null;
  }
  const [a, b] = s.picks;
  const d1 = { x: a.b.x - a.a.x, y: a.b.y - a.a.y }, d2 = { x: b.b.x - b.a.x, y: b.b.y - b.a.y };
  const cr = d1.x * d2.y - d1.y * d2.x, l1 = Math.hypot(d1.x, d1.y), l2 = Math.hypot(d2.x, d2.y);
  let ang, note = null;
  if (Math.abs(cr) <= 1e-12 * l1 * l2) { ang = 0; note = 'The two lines are parallel.'; }
  else {
    // AutoCAD measures the angle on the side of the two picked points, from where the lines meet
    const t = ((b.a.x - a.a.x) * d2.y - (b.a.y - a.a.y) * d2.x) / cr;
    const X = { x: a.a.x + d1.x * t, y: a.a.y + d1.y * t };
    const proj = (L, P, d, l) => { const k = ((P.x - L.a.x) * d.x + (P.y - L.a.y) * d.y) / (l * l); return { x: L.a.x + d.x * k - X.x, y: L.a.y + d.y * k - X.y }; };
    let v1 = proj(a, a.tap, d1, l1), v2 = proj(b, b.tap, d2, l2);
    if (Math.hypot(v1.x, v1.y) < 1e-12 * l1) v1 = d1;
    if (Math.hypot(v2.x, v2.y) < 1e-12 * l2) v2 = d2;
    ang = Math.acos(Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y))))) * 180 / Math.PI;
  }
  const dec = Math.max(2, C.auprecOf(s.ctx.doc));
  const warning = !sameView(a, b) ? 'The two lines are in different viewports or spaces.' : null;
  return { kind: 'Angle between the lines', big: C.fmt(ang, dec) + '°', lines: [['Other side', C.fmt(180 - ang, dec) + '°'], ['First line runs at', C.fmtAngle(a.dirDeg, dec)], ['Second line runs at', C.fmtAngle(b.dirDeg, dec)]],
    acc: a.exact && b.exact ? { exact: true, text: 'Taken from the two lines in the drawing.' } : { exact: false, text: 'One of the lines is only known approximately.' },
    warning, note, qty: NaN, complete: true };
}
function readRadius(s) {
  const p = s.pick;
  if (!p) return null;
  const g = p.info.geom || {};
  const space = p.info.space || p.space, paper = onPaper(space);
  const u = unitsOf(s, space);
  const dec = luprec(s);
  const L = (v) => { const lp = C.lengthParts(v, u, dec); return lp.m && !paper ? lp.m + (u.name !== 'm' ? '  (' + lp.drawing + ')' : '') : lp.drawing; };
  const lines = [];
  if (Number.isFinite(g.diameter) || Number.isFinite(g.radius)) lines.push(['Diameter', L(Number.isFinite(g.diameter) ? g.diameter : 2 * g.radius)]);
  const isArc = Number.isFinite(g.totalAngleDeg) && Math.abs(g.totalAngleDeg) < 359.999999;
  if (Number.isFinite(g.length)) lines.push([isArc ? 'Arc length' : 'Round the edge', L(g.length)]);
  if (isArc) lines.push(['Arc angle', C.fmt(g.totalAngleDeg, 2) + '°']);
  const lp = C.lengthParts(g.radius, u, dec);
  const exact = p.info.exact !== false;
  // the radius in the drawing's own units too (AutoCAD shows it with LUPREC decimals): 0.06 m alone hides 56.25 mm
  return { kind: (isArc ? 'Radius of the arc' : 'Radius of the circle') + (paper ? ' on the paper' : ''), big: 'R ' + (paper ? lp.drawing : lp.m || lp.drawing),
    sub: paper ? PAPER_SUB : lp.m && u.name !== 'm' ? 'R ' + lp.drawing + ' in the drawing' : null, lines,
    acc: { exact, text: exact ? 'Taken from the ' + (isArc ? 'arc' : 'circle') + ' in the drawing.' : (p.info.note || 'This value is approximate.') },
    note: paper ? paperWhy([p]) : viewNote(s, p) || unitsLine(u),
    qty: Number.isFinite(g.length) && u.toMeters && !paper ? g.length * u.toMeters : NaN, unit: 'm', value: g.length, valueUnits: u.name, exact, paper,
    saveLabel: isArc ? 'arc length' : 'edge length', complete: true };
}
function readCount(s) {
  if (s.countKind === 'like') {
    const l = s.like;
    if (!l) return null;
    if (l.error) return { kind: 'Count', big: '0 nos', lines: [], acc: { exact: false, text: l.error }, qty: NaN };
    const lines = [['Whole drawing', C.fmt(l.total, 0) + ' nos']];
    if (l.layers && l.layers.length) lines.push(['Layer', l.layers.slice(0, 3).join(', ')]);
    return { kind: 'All "' + l.name + '" on this sheet', big: C.fmt(l.sheet, 0) + ' nos', lines, alts: l.alts,
      acc: { exact: true, text: 'Counted from the drawing, including copies inside other blocks.' },
      qty: l.sheet, unit: 'nos', exact: true, note: l.sheet !== l.total ? 'Other sheets show more of them. The whole drawing count is ' + l.total + '.' : null, complete: true };
  }
  const n = s.markers.length;
  if (!n) return null;
  return { kind: 'Count', big: n + ' nos', lines: [], acc: { exact: true, text: 'Each ' + verb().toLowerCase() + ' adds one numbered marker. Undo removes the last one.' }, qty: n, unit: 'nos', exact: true, complete: true };
}

// ---------- taps ----------
async function onTap(s, ev) {
  if (needsUnits(s)) { s.ctx.ui.toast('First answer the units question in the measure panel.'); return; }
  if (s.saving && !s.editing) { s.saving = null; renderSave(s); }
  // the saved measurement stays on screen (to save it again, e.g. a room's m2 and then its edge as an upstand); a new tap starts a new one
  if (s.kept) resetCurrent(s);
  const ctx = s.ctx;
  if (!ctx.engine.measureDistance && s.mode !== 'count') { ctx.ui.toast('Measuring is not available in this version of the page. Reload it and try again.', true); return; }
  if (s.mode === 'length' || (s.mode === 'area' && s.areaMethod === 'corners')) {
    const p = await pointAt(s, ev.xmm, ev.ymm, ev.pointerType);
    if (!p) { ctx.ui.toast(verb() + ' on the drawing itself.'); return; }
    if (s.mode === 'length') {
      if ((s.lengthKind === 'one' && s.pts.length >= 2) || s.finished) { s.pts = []; s.finished = false; }
      s.pts.push(p);
      s.hover = null;
      await recompute(s, false);
    } else {
      if (s.curveNext && s.pts.length && !s.arcMid) { s.arcMid = p; hint(s); ctx.viewer.requestOverlay(); return; }
      if (s.arcMid) {
        const prev = s.pts[s.pts.length - 1];
        prev.bulge = C.bulgeFrom3(prev.world, s.arcMid.world, p.world);
        prev.midSheet = [s.arcMid.xmm, s.arcMid.ymm];
        // any point on a real arc fixes the arc exactly, so a snap 'on the line' counts here
        prev.midP = { ...s.arcMid, exact: !!s.arcMid.kind };
        s.arcMid = null; s.curveNext = false;
        renderOptions(s);
      }
      s.pts.push(p);
      s.hover = null;
      await recompute(s, false);
    }
  } else if (s.mode === 'area') {
    await tapInside(s, ev);
  } else if (s.mode === 'angle') {
    await pickLine(s, ev);
  } else if (s.mode === 'radius') {
    await pickArc(s, ev);
  } else if (s.mode === 'count') {
    if (s.countKind === 'like') await countLike(s, ev);
    else {
      const p = await pointAt(s, ev.xmm, ev.ymm, ev.pointerType, SNAP_COUNT);
      const q = p || { xmm: ev.xmm, ymm: ev.ymm, kind: null };
      s.markers.push({ xmm: q.xmm, ymm: q.ymm, n: s.markers.length + 1, space: p && p.space, viewportId: p && p.viewportId });
      await recompute(s, false);
    }
  }
  hint(s);
}

async function tapInside(s, ev) {
  const ctx = s.ctx;
  const ix = await getIx(s);
  if (!ix || !ix.areaAt) { ctx.ui.toast('Tap inside is not available here. Use Tap corners instead.'); return; }
  s.busy = 'Finding the area'; renderActions(s);
  let r = null;
  try { r = await ix.areaAt(ev.xmm, ev.ymm, { sliced: true }); } catch (e) { console.error(e); r = null; }
  s.busy = '';
  if (!r) { ctx.ui.toast('No closed outline or hatch around that point. ' + verb() + ' inside a closed shape, or use Tap corners.'); renderActions(s); return; }
  if (r.area == null || r.noArea || !Number.isFinite(r.area)) { ctx.ui.toast(r.note || 'No area: the outline around that point crosses itself.', true); renderActions(s); return; }
  const info = infoOf(s, ix, r.id) || {};
  let w = null;
  const ownView = r.viewportId != null ? r.viewportId : info.viewportId != null ? info.viewportId : undefined;
  try { w = await ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, ev.xmm, ev.ymm, ownView); } catch (e) { w = null; }
  const space = r.space || info.space || (w && w.space) || 'model';
  const viewportId = r.viewportId != null ? r.viewportId : info.viewportId != null ? info.viewportId : (w ? w.viewportId : null);
  let polys = [];
  if (r.id == null && r.loops) polys = capPolys(r.loops); // traced from the lines around the point: its own outline
  else { try { polys = (await ix.outline(r.id)) || []; } catch (e) { polys = []; } polys = capPolys(C.chainPolys(polys)); }
  const units = unitsOf(s, space);
  s.parts.push({ sign: s.areaSign, area: r.area, perimeter: r.perimeter, units, exact: r.exact !== false, method: 'inside', traced: r.method === 'boundary',
    polys, ref: { space, viewportId, xmm: ev.xmm, ymm: ev.ymm }, type: info.type || r.type || '', id: r.id, note: r.note || info.note || null });
  s.hoverArea = null;
  await recompute(s, false);
}
function capPolys(polys, max = 20000) {
  let n = 0;
  const out = [];
  for (const pl of polys) {
    if (!pl || pl.length < 2) continue;
    if (n + pl.length > max) { const step = Math.ceil(pl.length / Math.max(8, max - n)); out.push(pl.filter((_, i) => i % step === 0)); break; }
    out.push(pl.map(p => [p[0], p[1]])); n += pl.length;
  }
  return out;
}

async function hits(s, ev, tolPx) {
  const ix = await getIx(s);
  if (!ix) return { ix: null, list: [] };
  const tol = tolPx / Math.max(1e-9, s.ctx.viewer.pxPerMM());
  let list = [];
  try { list = (await ix.hitTest(ev.xmm, ev.ymm, tol, { limit: 8 })) || []; } catch (e) { list = []; }
  return { ix, list };
}
// A straight piece of the object under the tap, in world units: a LINE, or the straight side of a polyline nearest
// the tap. The side is found on the object's outline (curved sides have many outline points, straight ones two)
// and its ends are taken from the object's own vertices, so the angle comes from the exact geometry.
const P2 = (v) => (Array.isArray(v) ? { x: v[0], y: v[1], z: v[2] || 0 } : v ? { x: v.x, y: v.y, z: v.z || 0 } : null);
async function straightPiece(s, info, polys, ev) {
  const g = info && info.geom;
  if (!g) return null;
  if (g.start && g.end && !Number.isFinite(g.radius) && !g.vertices) {
    const a = P2(g.start), b = P2(g.end);
    if (a && b && Math.hypot(b.x - a.x, b.y - a.y) > 0) return { a, b };
  }
  if (g.start && g.direction && !g.vertices) { const a = P2(g.start), d = P2(g.direction); return { a, b: { x: a.x + d.x, y: a.y + d.y, z: a.z } }; }
  // the straight outline piece nearest the tap (sheet mm)
  let best = null, bd = Infinity;
  for (const pl of polys || []) {
    if (!pl || pl.length !== 2) continue;
    const [a, b] = pl, dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    if (!l2) continue;
    const t = Math.max(0, Math.min(1, ((ev.xmm - a[0]) * dx + (ev.ymm - a[1]) * dy) / l2));
    const d = Math.hypot(a[0] + dx * t - ev.xmm, a[1] + dy * t - ev.ymm);
    if (d < bd) { bd = d; best = pl; }
  }
  if (!best) return null;
  const E = s.ctx.engine, doc = s.ctx.doc, idx = s.ctx.sheetIdx;
  const V = Array.isArray(g.vertices) ? g.vertices.map(P2) : [];
  if (V.length >= 2 && E.worldToSheet) {
    const tol = 1e-6 * Math.max(1, Math.abs(best[0][0]), Math.abs(best[0][1]));
    const vpId = info.space === 'paper' ? null : info.viewportId;
    const S = V.map(p => E.worldToSheet(doc, idx, p.x, p.y, p.z, vpId));
    const n = V.length, segs = g.closed ? n : n - 1;
    const same = (q, r) => q && Math.abs(q.xmm - r[0]) <= tol && Math.abs(q.ymm - r[1]) <= tol;
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % n;
      if ((same(S[i], best[0]) && same(S[j], best[1])) || (same(S[i], best[1]) && same(S[j], best[0]))) return { a: V[i], b: V[j] };
    }
  }
  // fall back: the piece's ends back into drawing coordinates
  const a = await E.sheetToWorld(doc, idx, best[0][0], best[0][1]), b = await E.sheetToWorld(doc, idx, best[1][0], best[1][1]);
  return a && b ? { a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y } } : null;
}
async function pickLine(s, ev) {
  const ctx = s.ctx;
  const { ix, list } = await hits(s, ev, ev.pointerType === 'mouse' ? 10 : 24);
  let w = null;
  try { w = await ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, ev.xmm, ev.ymm); } catch (e) { w = null; }
  if (!ix || !w) { ctx.ui.toast(verb() + ' on a line of the drawing.'); return; }
  for (const h of list) {
    const info = infoOf(s, ix, h.id);
    // the tap read through the line's own view (views of the model can overlap on a layout)
    if (info && (info.viewportId != null || info.space === 'paper')) {
      try { w = (await ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, ev.xmm, ev.ymm, info.space === 'paper' ? null : info.viewportId)) || w; } catch (e) { /* keep w */ }
    }
    let polys = [];
    try { polys = capPolys((await ix.outline(h.id)) || [], 4000); } catch (e) { polys = []; }
    const seg = await straightPiece(s, info, polys, ev);
    if (!seg) continue;
    const pick = { id: h.id, a: seg.a, b: seg.b, tap: { x: w.x, y: w.y }, dirDeg: Math.atan2(seg.b.y - seg.a.y, seg.b.x - seg.a.x) * 180 / Math.PI,
      exact: info.exact !== false, polys, space: info.space || w.space, viewportId: info.viewportId != null ? info.viewportId : w.viewportId };
    if (s.picks.length >= 2) s.picks = [];
    s.picks.push(pick);
    await recompute(s, false);
    return;
  }
  ctx.ui.toast('That is not a straight line. ' + verb() + ' on a straight line or a straight side of a shape.');
}
async function pickArc(s, ev) {
  const ctx = s.ctx;
  const { ix, list } = await hits(s, ev, ev.pointerType === 'mouse' ? 10 : 24);
  if (ix) for (const h of list) {
    const info = infoOf(s, ix, h.id);
    if (!info || !info.geom || !Number.isFinite(info.geom.radius)) continue;
    let polys = [];
    try { polys = capPolys((await ix.outline(h.id)) || [], 4000); } catch (e) { polys = []; }
    let w = null;
    try { w = await ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, ev.xmm, ev.ymm); } catch (e) { w = null; }
    s.pick = { id: h.id, info, polys, space: info.space || (w && w.space) || 'model', viewportId: info.viewportId != null ? info.viewportId : w && w.viewportId };
    await recompute(s, false);
    return;
  }
  ctx.ui.toast('No arc or circle there. ' + verb() + ' right on the curved line.');
}
// Blocks the tapped object is part of, the symbol itself first (innermost), then the bigger blocks around it.
// Drawings often keep the whole plan in one block (a bound xref): counting that outer block would give 1.
function blockChain(info) {
  const chain = (info.blockPath || []).map(b => b.name).reverse();
  if (info.type === 'ATTRIB' && info.insert && info.insert.name) { const i = chain.indexOf(info.insert.name); if (i > 0) chain.splice(i, 1); if (i !== 0) chain.unshift(info.insert.name); }
  if (!chain.length && info.insert && info.insert.name) chain.push(info.insert.name);
  return chain.filter((n, i) => n && chain.indexOf(n) === i);
}
async function countName(s, blockName, chain, polys) {
  const ctx = s.ctx;
  const here = await ctx.engine.countBlocks(ctx.doc, { sheetIdx: ctx.sheetIdx });
  const all = await ctx.engine.countBlocks(ctx.doc, { sheetIdx: null });
  // dynamic blocks: references are *U copies, counted under the block's own name (variants)
  const match = (e) => e && (e.name === blockName || e.displayName === blockName || (Array.isArray(e.names) && e.names.includes(blockName)) || (Array.isArray(e.variants) && e.variants.includes(blockName)));
  const a = (here || []).find(match), b = (all || []).find(match);
  const label = (n) => { const r = (all || []).find(e => e && (e.name === n || (Array.isArray(e.variants) && e.variants.includes(n)))); return (r && r.displayName) || n; };
  const name = (a && a.displayName) || (b && b.displayName) || blockName;
  return { name, sheet: a ? a.count : 0, total: b ? b.count : (a ? a.count : 0), layers: (a && a.layers) || [], polys, blockName,
    chain, alts: chain.filter(n => n !== blockName).map(n => ({ name: n, label: label(n) })) };
}
async function countLike(s, ev) {
  const ctx = s.ctx;
  const { ix, list } = await hits(s, ev, ev.pointerType === 'mouse' ? 10 : 24);
  let ins = null, hitId = null;
  if (ix) for (const h of list) {
    const info = infoOf(s, ix, h.id);
    const chain = info ? blockChain(info) : [];
    if (chain.length) { ins = { name: chain[0], chain, info }; hitId = h.id; break; }
  }
  if (!ins) { ctx.ui.toast('That is not a symbol (block). ' + verb() + ' on a drain or other symbol, or use Tap each one.'); return; }
  if (!ctx.engine.countBlocks) { ctx.ui.toast('Counting symbols is not available in this version of the page.'); return; }
  s.busy = 'Counting'; renderActions(s);
  try {
    let polys = [];
    try { polys = capPolys((await ix.outline(hitId)) || [], 4000); } catch (e) { polys = []; }
    s.like = await countName(s, ins.name, ins.chain, polys);
  } catch (e) { console.error(e); s.like = { error: 'The symbols could not be counted.' }; }
  s.busy = '';
  await recompute(s, false);
}

// Finish: a running total stops, an outline closes.
async function finish(s) {
  if (s.mode === 'length' && s.lengthKind === 'chain' && s.pts.length >= 2) { s.hover = null; s.finished = true; await recompute(s, false); s.ctx.ui.toast('Run finished. Save it to the list, or ' + verb().toLowerCase() + ' to start a new one.'); return true; }
  if (s.mode === 'area' && s.areaMethod === 'corners') {
    if (s.arcMid && s.pts.length >= 2) {
      const last = s.pts[s.pts.length - 1], first = s.pts[0];
      last.bulge = C.bulgeFrom3(last.world, s.arcMid.world, first.world);
      last.midSheet = [s.arcMid.xmm, s.arcMid.ymm];
      last.midP = { ...s.arcMid, exact: !!s.arcMid.kind };
      s.arcMid = null; s.curveNext = false;
    }
    if (s.pts.length < 3) { s.ctx.ui.toast('An area needs at least three corners.'); return false; }
    const pts = s.pts;
    if (crosses(pts)) { s.ctx.ui.toast(CROSSING.warning, true); return false; }
    const r = await polygon(s, pts);
    if (!Number.isFinite(r.area)) { s.ctx.ui.toast(CROSSING.warning, true); return false; }
    const u = unitsOf(s, r.space || pts[0].space);
    const mixed = pts.some(p => !sameView(p, pts[0]));
    s.parts.push({ sign: s.areaSign, area: r.area, perimeter: r.perimeter, units: u, exact: r.exact && allExact(pts) && !mixed,
      pts, method: 'corners', curvesByTool: r.curvesByTool, warning: r.warning || (mixed ? plainViewWarning(r.space || pts[0].space) : null) });
    s.pts = []; s.hover = null;
    renderOptions(s);
    await recompute(s, false);
    hint(s);
    return true;
  }
  return false;
}
function undo(s) {
  if (s.mode === 'area' && s.arcMid) s.arcMid = null;
  else if (s.mode === 'length' || s.mode === 'area') {
    if (s.pts.length) { s.pts.pop(); if (s.pts.length) { const l = s.pts[s.pts.length - 1]; delete l.bulge; delete l.midSheet; } }
    else if (s.mode === 'area' && s.parts.length) s.parts.pop();
  } else if (s.mode === 'angle') s.picks.pop();
  else if (s.mode === 'radius') s.pick = null;
  else if (s.mode === 'count') { if (s.countKind === 'like') s.like = null; else s.markers.pop(); }
  recompute(s, false);
  hint(s);
}
const canUndo = (s) => !!(s.pts.length || s.arcMid || s.parts.length || s.picks.length || s.pick || s.markers.length || s.like);

// ---------- saving ----------
function shapeOfResult(s) {
  const r = s.result;
  if (!r) return null;
  if (s.mode === 'length') {
    const pts = r.pts.map(p => [p.xmm, p.ymm]);
    let best = 0, bi = 0;
    for (let i = 0; i + 1 < pts.length; i++) { const d = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); if (d > best) { best = d; bi = i; } }
    return { parts: [{ pts, closed: false, sign: 1 }], label: [(pts[bi][0] + pts[bi + 1][0]) / 2, (pts[bi][1] + pts[bi + 1][1]) / 2] };
  }
  if (s.mode === 'area') return { parts: r.parts.map(p => partShape(p)), label: labelOfParts(r.parts) };
  if (s.mode === 'radius' && s.pick) return { parts: s.pick.polys.map(pl => ({ pts: pl, closed: false, sign: 1 })), label: s.pick.polys[0] ? s.pick.polys[0][Math.floor(s.pick.polys[0].length / 2)] : null };
  if (s.mode === 'count') {
    if (s.countKind === 'like' && s.like) return { parts: (s.like.polys || []).map(pl => ({ pts: pl, closed: false, sign: 1 })), label: s.like.polys && s.like.polys[0] ? s.like.polys[0][0] : null };
    return { parts: [], markers: s.markers.map(m => [m.xmm, m.ymm, m.n]) };
  }
  return null;
}
function partShape(p) {
  if (p.polys) return { polys: p.polys, closed: true, sign: p.sign };
  return { pts: sheetOutline(p.pts), closed: true, sign: p.sign };
}
// sheet outline of corner points, with curved sides drawn through their middle point
function sheetOutline(pts, closed = true) {
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    out.push([p.xmm, p.ymm]);
    const q = pts[(i + 1) % n];
    if (p.midSheet && (closed || i + 1 < n)) {
      const arc = C.arcPolyline({ x: p.xmm, y: p.ymm }, { x: p.midSheet[0], y: p.midSheet[1] }, { x: q.xmm, y: q.ymm }, 40);
      for (let k = 1; k < arc.length - 1; k++) out.push([arc[k].x, arc[k].y, 'arc']);
    }
  }
  return out;
}
function labelOfParts(parts) {
  const p = parts.find(x => x.sign > 0) || parts[0];
  if (!p) return null;
  const pts = p.polys ? p.polys[0] || [] : p.pts.map(q => [q.xmm, q.ymm]);
  if (!pts.length) return null;
  let x = 0, y = 0;
  for (const q of pts) { x += q[0]; y += q[1]; }
  return [x / pts.length, y / pts.length];
}
function openSave(s, kind) {
  const r = s.result;
  if (!r) return;
  const tk = s.takeoff;
  let qty = r.qty, unit = r.unit, word, cat = tk.lastCategory, note = '', value = r.value, valueUnits = r.valueUnits;
  if (kind === 'wall' || kind === 'height') {
    const h = C.parseHeightM(s.height, s.heightUnit);
    if (!h || !Number.isFinite(r.baseM)) { s.ctx.ui.toast('Pick or type the height first.'); return; }
    s.takeoff.addHeightPreset(h * 1000);
    const hmm = C.fmt(h * 1000, h * 1000 % 1 ? 1 : 0) + ' mm';
    word = s.mode === 'length' || kind === 'height' ? 'Upstand ' + hmm : 'Wall ' + hmm;
    cat = s.mode === 'length' || kind === 'height' ? 'Upstands' : 'Basement walls';
    if (kind === 'height') { // upstands and skirtings are billed in linear metres with the height stated
      qty = r.baseM; unit = 'm';
      if (s.mode !== 'length') { value = NaN; valueUnits = ''; }
      note = (s.mode === 'length' ? '' : 'Edge of the area outline, ') + 'height ' + hmm + ', upstand area ' + C.fmt(r.baseM, 2) + ' m x ' + C.fmt(h, 3) + ' m = ' + C.fmt(r.baseM * h, 2) + ' m²';
      note = note.charAt(0).toUpperCase() + note.slice(1);
    } else {
      qty = r.baseM * h; unit = 'm2';
      if (s.mode === 'length') word += ' area';
      note = (s.mode === 'length' ? 'Length ' : 'Perimeter ') + C.fmt(r.baseM, 2) + ' m x height ' + hmm;
      value = NaN; valueUnits = '';
    }
  } else {
    word = { length: s.lengthKind === 'chain' ? 'Run' : 'Length', area: 'Area', radius: r.saveLabel === 'arc length' ? 'Arc' : 'Circle edge', count: 'Count' }[s.mode] || 'Item';
    if (s.mode === 'count') { cat = 'Drains'; if (s.like) { word = s.like.name; note = 'All "' + s.like.name + '" on this sheet'; } }
    if (s.mode === 'area' && r.parts && r.parts.length > 1) {
      const add = r.parts.filter(p => p.sign > 0).length, cut = r.parts.length - add;
      note = add + (add === 1 ? ' area' : ' areas') + ' added' + (cut ? ', ' + cut + ' taken away' : '');
    }
    if (s.mode === 'length' && s.lengthKind === 'chain') note = r.segValues.length + ' parts';
  }
  if (!Number.isFinite(qty)) { s.ctx.ui.toast('This drawing does not say its units, so it cannot go in the list in metres. Choose the units below the list.'); return; }
  if (!tk.category(cat)) cat = tk.categories[0] ? tk.categories[0].name : 'Other';
  s.saving = { kind, qty, unit, word, name: s.mode === 'count' && s.like ? s.like.name : tk.nextName(word), category: cat, wastePct: tk.lastWaste[cat] != null ? tk.lastWaste[cat] : 0,
    note, value, valueUnits, exact: kind === 'wall' ? r.exact : r.exact, shape: shapeOfResult(s), firstPoint: (r.pts && r.pts[0]) || (r.parts && r.parts[0] && (r.parts[0].pts ? r.parts[0].pts[0] : r.parts[0].ref)) || s.pick || null };
  s.editing = null;
  renderSave(s);
}
function commitSave(s) {
  const f = s.saving, form = s.panel && s.panel.querySelector('.ms-save');
  if (!f || !form) return;
  const name = form.querySelector('[name="ms-name"]').value.trim() || f.name;
  const waste = parseFloat(String(form.querySelector('[name="ms-waste"]').value).replace(',', '.'));
  const ctx = s.ctx;
  if (s.editing) {
    s.takeoff.update(s.editing, { name, category: f.category, wastePct: Number.isFinite(waste) ? waste : 0 });
    s.editing = null; s.saving = null; renderSave(s);
    ctx.ui.toast('Saved the changes.');
    return;
  }
  const fp = f.firstPoint;
  s.takeoff.add({
    name, category: f.category, kind: f.kind === 'wall' ? (s.mode === 'length' ? 'upstand-area' : 'wall') : f.kind === 'height' ? 'upstand' : s.mode,
    qty: f.qty, unit: f.unit, wastePct: Number.isFinite(waste) ? waste : 0,
    sheetIdx: ctx.sheetIdx, sheetName: sheetName(ctx, ctx.sheetIdx), scaleText: scaleTextFor(s, fp), space: fp ? fp.space || null : null,
    exact: !!f.exact, value: Number.isFinite(f.value) ? f.value : null, valueUnits: f.valueUnits || '', note: f.note || '', shape: f.shape,
  });
  ctx.ui.toast('Saved to the takeoff list: ' + name + '.' + (s.mode === 'area' && f.kind !== 'height' ? ' The outline stays, so you can also save its edge as an upstand.' : ''));
  s.saving = null;
  s.kept = true;
  renderAll(s);
  hint(s);
  ctx.viewer.requestOverlay();
}

// ---------- entry point for other tools (Layers totals) ----------
// Adds an item to this drawing's takeoff list. it: { name, category, unit: 'm' | 'm2', value (drawing units, or
// square drawing units), space ('model' | 'paper'), sheetIdx, scaleText, note, exact }. Returns { ok: true, row } or
// { ok: false, message } (sizes on the paper are not real sizes; a drawing that does not say its units needs the
// units chosen in Measure first).
export async function addTakeoffItem(ctx, it) {
  const s = S(ctx);
  await s.loaded;
  if (it.space === 'paper') return { ok: false, message: 'Sizes on the sheet itself (paper) are not real sizes, so they cannot go in the takeoff list.' };
  const u = unitsOf(s, 'model');
  if (!u.toMeters) return { ok: false, message: 'This drawing does not say its units. Open Measure and choose the units below the takeoff list first.' };
  const k = it.unit === 'm2' ? u.toMeters * u.toMeters : u.toMeters;
  const tk = s.takeoff;
  const cat = tk.category(it.category) ? it.category : tk.lastCategory && tk.category(tk.lastCategory) ? tk.lastCategory : (tk.categories[0] || { name: 'Other' }).name;
  const row = tk.add({ name: String(it.name || '').trim() || tk.nextName(it.unit === 'm2' ? 'Area' : 'Length'), category: cat, kind: 'total', qty: it.value * k, unit: it.unit,
    wastePct: tk.lastWaste[cat] != null ? tk.lastWaste[cat] : 0, sheetIdx: it.sheetIdx != null ? it.sheetIdx : ctx.sheetIdx, sheetName: sheetName(ctx, it.sheetIdx != null ? it.sheetIdx : ctx.sheetIdx),
    scaleText: it.scaleText || '', space: 'model', exact: it.exact !== false, value: it.value, valueUnits: u.name + (it.unit === 'm2' ? '2' : ''), note: it.note || '', shape: null });
  return { ok: true, row };
}
// The takeoff categories, for a tool's own "add to the takeoff list" form.
export async function takeoffChoices(ctx) {
  const s = S(ctx);
  await s.loaded;
  return { categories: s.takeoff.categories.map(c => ({ name: c.name, color: c.color })), last: s.takeoff.lastCategory };
}

// ---------- export ----------
function download(data, name, type) {
  const blob = new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function baseName(s) { return String((s.ctx.rec && s.ctx.rec.name) || 'drawing').replace(/\.(dwg|dxf)$/i, '').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'drawing'; }
function unitsText(s) {
  const d = s.ctx.doc, u = d && d.units;
  if (u && u.toMeters && u.code !== 0) return C.unitWord(u.name) + ' (from the drawing)';
  if (s.takeoff.units) return C.unitWord(s.takeoff.units.name) + ' (your choice, the drawing does not say)';
  return 'not known';
}
function exportXLSX(s) {
  const tk = s.takeoff;
  if (!tk.rows.length) return;
  const data = toXLSX(tk.rows, tk.categories, { fileName: (s.ctx.rec && s.ctx.rec.name) || '', drawingUnits: unitsText(s), exportedAt: new Date() });
  download(data, baseName(s) + ' takeoff.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  s.ctx.ui.toast('Excel file ready: ' + baseName(s) + ' takeoff.xlsx');
}
function exportCSV(s) {
  const tk = s.takeoff;
  if (!tk.rows.length) return;
  download(toCSV(tk.rows), baseName(s) + ' takeoff.csv', 'text/csv;charset=utf-8');
  s.ctx.ui.toast('CSV file ready: ' + baseName(s) + ' takeoff.csv');
}
async function copyList(s) {
  const text = toTSV(s.takeoff.rows, s.takeoff.categories);
  let ok = false;
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); ok = true; } } catch (e) { ok = false; }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
  }
  s.ctx.ui.toast(ok ? 'Copied. Paste it into Excel, an email or WhatsApp.' : 'Copying is blocked in this browser. Use Excel or CSV instead.', !ok);
}

// ---------- panel ----------
function panel(box, ctx) {
  const s = S(ctx);
  const root = document.createElement('div');
  root.className = 'ms';
  root.innerHTML = `<p class="ms-sr" aria-live="polite"></p>
    <div class="ms-units" hidden></div>
    <div class="ms-modes" role="group" aria-label="What to measure">${MODES.map(m => `<button type="button" class="ms-mode" data-mode="${m.id}" aria-pressed="false">${SVG(m.icon)}<span>${m.label}</span></button>`).join('')}</div>
    <div class="ms-opts"></div>
    <div class="ms-read is-empty" aria-live="polite"></div>
    <div class="ms-acts">
      <button type="button" class="btn ms-undo">${SVG(ICON.undo)}<span>Undo</span></button>
      <button type="button" class="btn ms-done">${SVG(ICON.done)}<span>Done</span></button>
      <button type="button" class="btn primary ms-save-btn">${SVG(ICON.save)}<span>Save</span></button>
    </div>
    <div class="ms-wall" hidden></div>
    <div class="ms-save" hidden></div>
    <section class="ms-list" aria-label="Takeoff list"></section>
    <div class="ms-foot"></div>`;
  box.appendChild(root);
  s.panel = root;
  root.querySelector('.ms-modes').addEventListener('click', (e) => { const b = e.target.closest('.ms-mode'); if (b) setMode(s, b.dataset.mode); });
  root.querySelector('.ms-undo').addEventListener('click', () => undo(s));
  root.querySelector('.ms-done').addEventListener('click', () => queue(s, async () => {
    if (await finish(s)) { renderAll(s); return; }
    if (s.result || canUndo(s)) { resetCurrent(s); renderAll(s); hint(s); ctx.viewer.requestOverlay(); }
  }));
  root.querySelector('.ms-save-btn').addEventListener('click', () => openSave(s, 'main'));
  root.querySelector('.ms-read').addEventListener('click', (e) => {
    const b = e.target.closest('[data-like]');
    if (!b || !s.like || !s.like.chain) return;
    const l = s.like;
    queue(s, async () => { s.busy = 'Counting'; renderActions(s); try { s.like = await countName(s, b.dataset.like, l.chain, l.polys); } catch (err) { console.error(err); } s.busy = ''; await recompute(s, false); });
  });
  const list = root.querySelector('.ms-list');
  list.addEventListener('click', (e) => onListClick(s, e));
  list.addEventListener('change', (e) => { if (e.target.classList.contains('ms-show')) { s.takeoff.showOnDrawing = e.target.checked; s.takeoff.save(); } });
  renderAll(s);
  hint(s);
  return () => { if (s.panel === root) s.panel = null; };
}

function renderAll(s) {
  if (!s.panel) return;
  for (const b of s.panel.querySelectorAll('.ms-mode')) b.setAttribute('aria-pressed', String(b.dataset.mode === s.mode));
  refreshUnits(s); renderOptions(s); renderReadout(s); renderActions(s); renderWall(s); if (!s.saving) renderSave(s); refreshList(s);
}
function seg(name, items, value) {
  return `<div class="tp-seg" role="group" aria-label="${esc(name)}">${items.map(([v, l]) => `<button type="button" data-v="${esc(v)}" aria-pressed="${v === value}">${esc(l)}</button>`).join('')}</div>`;
}
function renderOptions(s) {
  const box = s.panel && s.panel.querySelector('.ms-opts');
  if (!box) return;
  let h = '';
  if (s.mode === 'length') h = seg('Kind of length', [['one', 'One length'], ['chain', 'Running total']], s.lengthKind);
  else if (s.mode === 'area') {
    h = seg('How to outline', [['corners', 'Tap corners'], ['inside', 'Tap inside']], s.areaMethod) +
      seg('Add or take away', [['1', 'Add area'], ['-1', 'Take away opening']], String(s.areaSign));
    if (s.areaMethod === 'corners') h += `<label class="ms-check"><input type="checkbox" class="ms-curve" ${s.curveNext ? 'checked' : ''} ${s.pts.length ? '' : 'disabled'}> Next side is curved (${verb().toLowerCase()} a point on the curve, then its end)</label>`;
  } else if (s.mode === 'count') h = seg('How to count', [['tap', 'Tap each one'], ['like', 'Count all like this']], s.countKind);
  box.innerHTML = h;
  box.hidden = !h;
  const segs = box.querySelectorAll('.tp-seg');
  segs.forEach((sg, i) => sg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const v = b.dataset.v;
    if (s.mode === 'length') { if (s.lengthKind !== v) { s.lengthKind = v; resetCurrent(s); } }
    else if (s.mode === 'area' && i === 0) { if (s.areaMethod !== v) { s.areaMethod = v; s.pts = []; s.arcMid = null; s.curveNext = false; s.hoverArea = null; recompute(s); } }
    else if (s.mode === 'area' && i === 1) { s.areaSign = +v; if (s.pts.length >= 3) recompute(s); }
    else if (s.mode === 'count') { if (s.countKind !== v) { s.countKind = v; resetCurrent(s); } }
    renderAll(s); hint(s); s.ctx.viewer.requestOverlay();
  }));
  const cb = box.querySelector('.ms-curve');
  if (cb) cb.addEventListener('change', () => { s.curveNext = cb.checked; if (!cb.checked) s.arcMid = null; hint(s); s.ctx.viewer.requestOverlay(); });
}
function renderReadout(s) {
  const box = s.panel && s.panel.querySelector('.ms-read');
  if (!box) return;
  const r = s.result;
  if (!r || r.error) {
    box.classList.add('is-empty');
    const what = { length: 'A length shows here, in metres and in the drawing\'s own units.', area: 'The area shows here in m², with its perimeter. Take away openings to get the net area.', angle: 'The angle between two lines shows here.', radius: 'The radius, diameter and length of an arc or circle show here.', count: 'The number of items shows here.' }[s.mode];
    box.innerHTML = `<p class="ms-empty-msg">${esc(r && r.error ? r.error : what)}</p>`;
    return;
  }
  box.classList.remove('is-empty');
  const chip = r.acc && !r.preview ? `<span class="ms-chip ${r.acc.exact ? 'exact' : 'approx'}">${r.acc.exact ? 'Exact' : 'Approximate'}</span>` : '';
  let h = `<div class="ms-top"><span class="ms-kind">${esc(r.kind)}</span>${chip}</div><div class="ms-big${r.live ? ' live' : ''}">${esc(r.big)}</div>`;
  if (r.sub) h += `<div class="ms-sub">${esc(r.sub)}</div>`;
  if (r.lines && r.lines.length) h += `<dl class="ms-lines">${r.lines.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
  if (r.parts && r.parts.length > 1) {
    h += `<ul class="ms-parts">${r.parts.map((p, i) => { const k = p.units.toMeters || 0; const v = p.units.source === 'paper' ? C.fmt(p.area, luprec(s)) + ' mm²' : p.units.known ? C.fmt(p.area * k * k, 2) + ' m²' : C.fmt(p.area, luprec(s)); return `<li class="${p.sign < 0 ? 'cut' : ''}"><span>${p.sign < 0 ? 'Taken away' : 'Added'}${p.current ? ' (being drawn)' : ''}</span><span>${p.sign < 0 ? '-' : '+'}${esc(v)}</span></li>`; }).join('')}</ul>`;
  }
  if (r.acc && r.acc.text && (!r.acc.exact || r.preview)) h += `<div class="ms-acc ${r.acc.exact ? 'exact' : 'approx'}"><span class="dot"></span><span>${esc(r.acc.text)}</span></div>`;
  else if (r.acc && r.acc.exact && r.acc.text) h += `<p class="ms-why">${esc(r.acc.text)}</p>`;
  if (r.warning) h += `<div class="ms-warn" role="alert">${esc(r.warning)}</div>`;
  if (r.note) h += `<p class="tp-note" data-css="margin-top:8px">${esc(r.note)}</p>`;
  if (r.alts && r.alts.length) h += `<p class="tp-note" data-css="margin-top:8px">This symbol is part of a bigger block. To count the bigger one instead, tap its name:</p><div class="ms-cats">${r.alts.map(a => `<button type="button" class="ms-cat" data-like="${esc(a.name)}">${esc(a.label)}</button>`).join('')}</div>`;
  box.innerHTML = h;
}
function renderActions(s) {
  if (!s.panel) return;
  const r = s.result;
  const undoB = s.panel.querySelector('.ms-undo'), doneB = s.panel.querySelector('.ms-done'), saveB = s.panel.querySelector('.ms-save-btn');
  undoB.disabled = !canUndo(s);
  const drawing = (s.mode === 'length' && s.lengthKind === 'chain' && s.pts.length >= 2) || (s.mode === 'area' && s.areaMethod === 'corners' && s.pts.length >= 3);
  doneB.disabled = !drawing && !r;
  doneB.querySelector('span').textContent = drawing ? (s.mode === 'area' ? 'Close shape' : 'Done') : 'Clear';
  doneB.querySelector('svg').innerHTML = drawing ? ICON.done : ICON.clear;
  const canSave = !!r && !r.preview && Number.isFinite(r.qty) && r.qty !== 0 && !(s.mode === 'area' && s.pts.length > 0);
  saveB.disabled = !canSave || !!s.busy;
  saveB.querySelector('span').textContent = s.busy ? s.busy + '...' : 'Save';
}
function renderWall(s) {
  const box = s.panel && s.panel.querySelector('.ms-wall');
  if (!box) return;
  const r = s.result;
  const show = r && !r.preview && Number.isFinite(r.baseM) && r.baseM > 0 && (s.mode === 'length' || s.mode === 'area') && !(s.mode === 'area' && s.pts.length);
  box.hidden = !show;
  if (!show) return;
  const len = s.mode === 'length';
  const key = s.mode + ':' + s.takeoff.heightPresets.join(',');
  if (box.dataset.for !== key) {
    box.dataset.for = key;
    box.innerHTML = `<div class="ms-wall-h">${len ? 'Upstand or skirting height' : 'Upstand or wall height along the edge (perimeter x height)'}</div>
      <div class="ms-cats ms-presets" role="group" aria-label="Height">${s.takeoff.heightPresets.map(mm => `<button type="button" class="ms-cat" data-mm="${mm}" aria-pressed="false">${C.fmt(mm, 0)} mm</button>`).join('')}</div>
      <label class="ms-field"><span>Or type a height</span>
      <div class="ms-wall-row"><input type="text" inputmode="decimal" name="ms-height" autocomplete="off" placeholder="${len ? 'for example 250' : 'for example 3.2'}">
      ${seg('Height unit', [['mm', 'mm'], ['m', 'm']], s.heightUnit)}</div></label>
      <div class="ms-wall-out" aria-live="polite"></div>
      <div class="ms-acts" data-css="grid-template-columns:1fr 1fr"><button type="button" class="btn ms-len-save">${SVG(ICON.save)}<span>${len ? 'Save length, m' : 'Save edge as upstand, m'}</span></button><button type="button" class="btn ms-wall-save">${SVG(ICON.save)}<span>${len ? 'Save area, m²' : 'Save wall area, m²'}</span></button></div>`;
    const inp = box.querySelector('input');
    inp.value = s.height;
    inp.addEventListener('input', () => { s.height = inp.value; wallOut(s); });
    box.querySelector('.ms-presets').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mm]'); if (!b) return;
      s.height = b.dataset.mm; s.heightUnit = 'mm'; inp.value = s.height;
      for (const x of box.querySelectorAll('.tp-seg button')) x.setAttribute('aria-pressed', String(x.dataset.v === 'mm'));
      wallOut(s);
    });
    box.querySelector('.tp-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; s.heightUnit = b.dataset.v; for (const x of box.querySelectorAll('.tp-seg button')) x.setAttribute('aria-pressed', String(x === b)); wallOut(s); });
    box.querySelector('.ms-wall-save').addEventListener('click', () => openSave(s, 'wall'));
    const ls = box.querySelector('.ms-len-save');
    if (ls) ls.addEventListener('click', () => openSave(s, 'height'));
  }
  wallOut(s);
}
function wallOut(s) {
  const box = s.panel && s.panel.querySelector('.ms-wall');
  const r = s.result;
  if (!box || !r) return;
  const h = C.parseHeightM(s.height, s.heightUnit);
  const out = box.querySelector('.ms-wall-out');
  const btns = box.querySelectorAll('.ms-wall-save, .ms-len-save');
  for (const b of box.querySelectorAll('[data-mm]')) b.setAttribute('aria-pressed', String(!!h && Math.abs(h * 1000 - +b.dataset.mm) < 1e-9));
  if (!h) { out.textContent = s.height ? 'Type the height as a number, for example 300 mm or 0.3 m.' : 'Pick or type a height to get the area.'; for (const b of btns) b.disabled = true; return; }
  out.innerHTML = `${C.fmt(r.baseM, 2)} m x ${C.fmt(h, 3)} m = <b>${C.fmt(r.baseM * h, 2)} m²</b>`;
  for (const b of btns) b.disabled = false;
}
function renderSave(s) {
  const box = s.panel && s.panel.querySelector('.ms-save');
  if (!box) return;
  const f = s.saving;
  box.hidden = !f;
  if (!f) { box.innerHTML = ''; return; }
  const tk = s.takeoff;
  const qtyText = C.fmt(f.qty, f.unit === 'nos' ? 0 : 2) + ' ' + C.UNIT_LABEL[f.unit];
  box.innerHTML = `<h4>${s.editing ? 'Change ' + esc(f.name) : 'Save ' + esc(qtyText) + ' to the takeoff list'}</h4>
    <label class="ms-field">Name<input type="text" name="ms-name" maxlength="80" autocomplete="off"></label>
    <div class="ms-field">Category<div class="ms-cats" role="group" aria-label="Category">${tk.categories.map(c => `<button type="button" class="ms-cat" data-cat="${esc(c.name)}" aria-pressed="${c.name === f.category}"><i data-css="background:${esc(c.color)}"></i>${esc(c.name)}</button>`).join('')}<button type="button" class="ms-cat add">${SVG(ICON.plus)}New category</button></div></div>
    <div class="ms-new" hidden><label class="ms-field">New category name<input type="text" name="ms-newcat" maxlength="60" autocomplete="off" placeholder="for example Podium deck"></label></div>
    <div class="ms-two"><label class="ms-field">Waste or overlap, %<input type="text" inputmode="decimal" name="ms-waste" autocomplete="off"></label>
      <div class="ms-field">With waste<div class="ms-wall-out ms-ww" data-css="min-height:44px;display:flex;align-items:center"></div></div></div>
    <div class="ms-acts"><button type="button" class="btn ms-cancel">Cancel</button><button type="button" class="btn primary ms-commit">${SVG(ICON.done)}<span>${s.editing ? 'Save changes' : 'Save to list'}</span></button></div>`;
  const nameI = box.querySelector('[name="ms-name"]'), wasteI = box.querySelector('[name="ms-waste"]');
  nameI.value = f.name; wasteI.value = String(f.wastePct || 0);
  const ww = () => { const w = parseFloat(String(wasteI.value).replace(',', '.')) || 0; box.querySelector('.ms-ww').textContent = C.fmt(C.withWaste(f.qty, w), f.unit === 'nos' ? 0 : 2) + ' ' + C.UNIT_LABEL[f.unit]; };
  ww();
  wasteI.addEventListener('input', ww);
  box.querySelector('.ms-cats').addEventListener('click', (e) => {
    const b = e.target.closest('.ms-cat'); if (!b) return;
    if (b.classList.contains('add')) { const n = box.querySelector('.ms-new'); n.hidden = false; n.querySelector('input').focus(); return; }
    f.category = b.dataset.cat;
    if (tk.lastWaste[f.category] != null && !s.editing) { wasteI.value = String(tk.lastWaste[f.category]); ww(); }
    for (const x of box.querySelectorAll('.ms-cat[data-cat]')) x.setAttribute('aria-pressed', String(x === b));
  });
  const newI = box.querySelector('[name="ms-newcat"]');
  const addCat = () => { const c = tk.addCategory(newI.value); if (c) { f.name = nameI.value; f.category = c.name; f.wastePct = wasteI.value; renderSave(s); } };
  newI.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addCat(); } });
  newI.addEventListener('change', addCat);
  box.querySelector('.ms-cancel').addEventListener('click', () => { s.saving = null; s.editing = null; renderSave(s); });
  box.querySelector('.ms-commit').addEventListener('click', () => commitSave(s));
  for (const i of [nameI, wasteI]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitSave(s); } });
  if (!coarse()) requestAnimationFrame(() => { nameI.focus(); nameI.select(); });
  revealInPanel(box);
}
// Scroll the panel (not the page) so el is in view.
function revealInPanel(el) {
  let sc = el.parentElement;
  while (sc && !(sc.scrollHeight > sc.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
  if (!sc || sc === document.body || sc === document.documentElement) return;
  const r = el.getBoundingClientRect(), b = sc.getBoundingClientRect();
  if (r.top < b.top) sc.scrollTop -= b.top - r.top + 8;
  else if (r.bottom > b.bottom) sc.scrollTop += Math.min(r.bottom - b.bottom + 8, r.top - b.top - 8);
}
function refreshUnits(s) {
  const box = s.panel && s.panel.querySelector('.ms-units');
  if (!box) return;
  const need = needsUnits(s) || s.unitsOpen;
  box.hidden = !need;
  if (need) {
    box.innerHTML = s.unitsChoose || s.unitsOpen
      ? `<p>Which units is this drawing in? Pick one. You can change it later.</p><div class="ms-unit-list">${C.UNIT_CHOICES.map(u => `<button type="button" class="btn" data-u="${u.name}">${u.label}</button>`).join('')}</div>`
      : `<p>This drawing does not say its units. Most UAE drawings are in millimetres. Use millimetres?</p>
         <div class="ms-acts"><button type="button" class="btn primary" data-u="mm">Yes, millimetres</button><button type="button" class="btn ms-other">No, choose</button></div>`;
    box.onclick = (e) => {
      if (e.target.closest('.ms-other')) { s.unitsChoose = true; refreshUnits(s); return; }
      const b = e.target.closest('[data-u]'); if (!b) return;
      const u = C.UNIT_CHOICES.find(x => x.name === b.dataset.u);
      s.takeoff.setUnits(u); s.unitsChoose = false; s.unitsOpen = false;
      refreshUnits(s); hint(s); recompute(s);
      s.ctx.ui.toast('Measuring in ' + u.label.toLowerCase() + ' for this drawing.');
    };
  }
  const foot = s.panel.querySelector('.ms-foot');
  const d = s.ctx.doc, u = d && d.units;
  const fromDrawing = u && u.toMeters && u.code !== 0;
  foot.innerHTML = `<span>Drawing units: ${esc(unitsText(s))}</span>` + (!fromDrawing && s.takeoff.units ? '<button type="button" class="ms-link">Change</button>' : '');
  const ch = foot.querySelector('.ms-link');
  if (ch) ch.onclick = () => { s.unitsOpen = true; s.unitsChoose = true; refreshUnits(s); };
}
function refreshList(s) {
  const box = s.panel && s.panel.querySelector('.ms-list');
  if (!box) return;
  const tk = s.takeoff, rows = tk.rows, ctx = s.ctx;
  if (!rows.length) {
    box.innerHTML = `<div class="ms-list-head"><h4>Takeoff list</h4></div><p class="ms-list-empty">Saved measurements go here, grouped by category with totals, ready for Excel. They stay on the drawing in their colour and are kept in this browser for this file.</p>`;
    return;
  }
  const tot = C.totals(rows, tk.categories);
  const groups = [];
  for (const c of [...tk.categories, ...rows.filter(r => !tk.category(r.category)).map(r => ({ name: r.category, color: r.color }))]) {
    if (groups.some(g => g.name === c.name)) continue;
    const rs = rows.filter(r => r.category === c.name);
    if (rs.length) groups.push({ ...c, rows: rs, totals: tot.filter(t => t.category === c.name) });
  }
  const q = (v, u) => C.fmt(v, u === 'nos' ? 0 : 2) + ' ' + C.UNIT_LABEL[u];
  box.innerHTML = `<div class="ms-list-head"><h4>Takeoff list, ${rows.length} ${rows.length === 1 ? 'item' : 'items'}</h4>
      <label class="ms-check" data-css="min-height:44px;font-size:13px"><input type="checkbox" class="ms-show" ${tk.showOnDrawing ? 'checked' : ''}> On drawing</label></div>
    ${groups.map(g => `<div class="ms-group" data-css="--c:${esc(g.color)}"><div class="ms-group-h"><strong>${esc(g.name)}</strong><div class="ms-group-t">${g.totals.map(t => `${esc(q(t.qty, t.unit))}${Math.abs(t.withWaste - t.qty) > 1e-12 ? `<span>${esc(q(t.withWaste, t.unit))} with waste</span>` : ''}`).join('<br>')}</div></div>
      <ul class="ms-rows">${g.rows.map(r => `<li class="ms-row${s.selected === r.id ? ' sel' : ''}" data-id="${esc(r.id)}">
        <button type="button" class="ms-row-main" title="Show it on the drawing"><span class="ms-row-name">${esc(r.name)}</span>
        <span class="ms-row-sub">${esc(r.sheetIdx !== ctx.sheetIdx ? r.sheetName : (r.scaleText || r.sheetName || ''))}${r.wastePct ? ', waste ' + esc(C.fmt(+r.wastePct, 1)) + '%' : ''}${r.exact ? '' : '<span class="ms-tag approx">Approximate</span>'}</span></button>
        <span class="ms-row-q">${esc(q(r.qty, r.unit))}</span>
        <button type="button" class="tp-icon-btn ms-edit" aria-label="Change ${esc(r.name)}" title="Change name, category or waste">${SVG(ICON.edit)}</button>
        <button type="button" class="tp-icon-btn ms-del${s.confirmDel === r.id ? ' danger' : ''}" aria-label="${s.confirmDel === r.id ? 'Tap again to delete' : 'Delete'} ${esc(r.name)}" title="${s.confirmDel === r.id ? 'Tap again to delete' : 'Delete'}">${SVG(ICON.trash)}</button></li>`).join('')}</ul></div>`).join('')}
    <div class="ms-export">
      <button type="button" class="btn ms-xlsx">${SVG(ICON.xls)}<span>Excel</span></button>
      <button type="button" class="btn ms-csv">${SVG(ICON.csv)}<span>CSV</span></button>
      <button type="button" class="btn ms-copy">${SVG(ICON.copy)}<span>Copy</span></button>
    </div>
    <button type="button" class="ms-link ms-clear" data-css="align-self:flex-start">${s.confirmClear ? 'Tap again to delete all ' + rows.length + ' items' : 'Delete the whole list'}</button>`;
}
function onListClick(s, e) {
  const tk = s.takeoff, ctx = s.ctx;
  const t = e.target;
  if (t.closest('.ms-xlsx')) return exportXLSX(s);
  if (t.closest('.ms-csv')) return exportCSV(s);
  if (t.closest('.ms-copy')) return copyList(s);
  if (t.closest('.ms-clear')) {
    if (!s.confirmClear) { s.confirmClear = true; refreshList(s); setTimeout(() => { if (s.confirmClear) { s.confirmClear = false; refreshList(s); } }, 4000); return; }
    s.confirmClear = false; tk.clearAll(); ctx.ui.toast('The takeoff list is empty now.');
    return;
  }
  const li = t.closest('.ms-row'); if (!li) return;
  const r = tk.rows.find(x => x.id === li.dataset.id); if (!r) return;
  if (t.closest('.ms-del')) {
    if (s.confirmDel !== r.id) { s.confirmDel = r.id; refreshList(s); setTimeout(() => { if (s.confirmDel === r.id) { s.confirmDel = null; refreshList(s); } }, 4000); return; }
    s.confirmDel = null; tk.remove(r.id); ctx.ui.toast('Deleted ' + r.name + '.');
    return;
  }
  if (t.closest('.ms-edit')) {
    s.editing = r.id;
    s.saving = { kind: r.kind, qty: r.qty, unit: r.unit, name: r.name, category: r.category, wastePct: r.wastePct || 0 };
    renderSave(s);
    return;
  }
  if (t.closest('.ms-row-main')) showRow(s, r);
}
async function showRow(s, r) {
  const ctx = s.ctx;
  s.selected = r.id;
  if (r.sheetIdx !== ctx.sheetIdx && ctx.ui.selectSheet) await ctx.ui.selectSheet(r.sheetIdx);
  const b = shapeBounds(r.shape);
  if (b && ctx.viewer.zoomTo) ctx.viewer.zoomTo(b, { margin: 64 });
  refreshList(s);
  ctx.viewer.requestOverlay();
}
function shapeBounds(sh) {
  if (!sh) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (p) => { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; };
  for (const part of sh.parts || []) { for (const p of part.pts || []) add(p); for (const pl of part.polys || []) for (const p of pl) add(p); }
  for (const m of sh.markers || []) add(m);
  if (!Number.isFinite(x0)) return null;
  const pad = Math.max(x1 - x0, y1 - y0) * 0.08 + 2;
  return { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad };
}

// ---------- overlay ----------
function drawOverlay(g, ctx) {
  const s = S(ctx), V = ctx.viewer, tk = s.takeoff;
  const active = ctx.activeTool === 'measure';
  // saved measurements of this sheet
  if (tk.showOnDrawing || !active) {
    if (tk.showOnDrawing) for (const r of tk.rows) {
      if (r.sheetIdx !== ctx.sheetIdx || !r.shape) continue;
      const lbl = active || s.selected === r.id ? r.name + ': ' + C.fmt(r.qty, r.unit === 'nos' ? 0 : 2) + ' ' + C.UNIT_LABEL[r.unit] : null;
      O.drawShape(g, V, r.shape, r.color || tk.colorOf(r.category), { label: lbl, strong: s.selected === r.id });
    }
  }
  if (!active) return;
  // the measurement being made
  const col = O.LIVE;
  if (s.mode === 'length' && s.pts.length) {
    const pts = s.pts.map(p => [p.xmm, p.ymm]);
    O.drawShape(g, V, { parts: [{ pts, closed: false, sign: 1 }] }, col, { live: true });
    if (s.result && s.result.segValues && s.pts.length >= 2 && s.result.units) {
      for (let i = 0; i + 1 < s.pts.length && i < s.result.segValues.length && s.pts.length <= 40; i++) {
        const a = V.sheetToScreen(s.pts[i].xmm, s.pts[i].ymm), b = V.sheetToScreen(s.pts[i + 1].xmm, s.pts[i + 1].ymm);
        if (Math.hypot(b.x - a.x, b.y - a.y) < 70) continue;
        const lp = C.lengthParts(s.result.segValues[i], s.result.units, luprec(s));
        O.pill(g, (a.x + b.x) / 2, (a.y + b.y) / 2, s.result.paper ? lp.drawing : lp.m || lp.drawing, { bg: col, small: true });
      }
    }
  }
  if (s.mode === 'area') {
    for (const p of s.parts) O.drawShape(g, V, { parts: [partShape(p)] }, col, {});
    if (s.pts.length) {
      const pts = sheetOutline(s.pts, false);
      if (s.arcMid) pts.push([s.arcMid.xmm, s.arcMid.ymm]);
      O.drawShape(g, V, { parts: [{ pts, closed: s.pts.length >= 3 && !s.hover, sign: s.areaSign }] }, col, { live: true });
    }
    if (s.hoverArea && s.hoverArea.polys) O.drawShape(g, V, { parts: [{ polys: s.hoverArea.polys, closed: true, sign: s.areaSign }] }, col, {});
    if (s.result && !s.result.preview && s.parts.length && !s.pts.length) {
      const l = labelOfParts(s.parts);
      if (l) { const sc = V.sheetToScreen(l[0], l[1]); O.pill(g, sc.x, sc.y, s.result.big, { bg: col }); }
    }
  }
  if (s.mode === 'angle') for (const p of s.picks) O.drawOutline(g, V, p.polys, col);
  if (s.mode === 'radius' && s.pick) O.drawOutline(g, V, s.pick.polys, col);
  if (s.mode === 'count') {
    if (s.countKind === 'like' && s.like && s.like.polys) O.drawOutline(g, V, s.like.polys, col);
    for (const m of s.markers) { const sc = V.sheetToScreen(m.xmm, m.ymm); O.numbered(g, sc.x, sc.y, m.n, col); }
  }
  // rubber band and snap marker under the mouse
  const h = s.hover;
  if (h) {
    const last = s.mode === 'length' || (s.mode === 'area' && s.areaMethod === 'corners') ? (s.arcMid || s.pts[s.pts.length - 1]) : null;
    const hs = V.sheetToScreen(h.xmm, h.ymm);
    if (last && !(s.mode === 'length' && (s.finished || (s.lengthKind === 'one' && s.pts.length >= 2)))) {
      const ls = V.sheetToScreen(last.xmm, last.ymm);
      g.save(); g.beginPath(); g.moveTo(ls.x, ls.y); g.lineTo(hs.x, hs.y);
      g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 5; g.stroke();
      g.setLineDash([8, 5]); g.strokeStyle = col; g.lineWidth = 2; g.stroke(); g.restore();
      if (s.mode === 'area' && s.pts.length >= 2 && !s.arcMid) {
        const fs = V.sheetToScreen(s.pts[0].xmm, s.pts[0].ymm);
        g.save(); g.beginPath(); g.moveTo(hs.x, hs.y); g.lineTo(fs.x, fs.y); g.setLineDash([3, 5]); g.strokeStyle = col; g.lineWidth = 1.5; g.stroke(); g.restore();
      }
      if (s.result && s.result.live && s.mode === 'length') O.pill(g, (ls.x + hs.x) / 2, (ls.y + hs.y) / 2, s.result.big, { bg: col });
    }
    if (!s.loupe) {
      O.snapGlyph(g, hs.x, hs.y, h.kind, false);
      O.pill(g, hs.x, hs.y, O.snapLabel(h.kind), { anchor: 'ne', bg: h.kind && h.kind !== 'nearest' ? O.SNAP : '#6b7489', small: true });
    }
  }
  if (s.loupe) {
    const L = s.loupe, pm = pointMode(s);
    O.drawLoupe(g, V, L, pm ? (L.p ? L.p.kind : null) : 'pick', pm ? (L.p ? O.snapLabel(L.p.kind) + ', lift to place' : 'Lift to place') : 'Lift to pick what is here');
  } else if (!h && s.lastPlaced && performance.now() - s.lastPlaced.t < 1600 && (s.mode === 'length' || s.mode === 'area')) {
    // phones have no hover: show what the last tap snapped to for a moment
    const p = s.lastPlaced.p, sc = V.sheetToScreen(p.xmm, p.ymm);
    O.snapGlyph(g, sc.x, sc.y, p.kind, true);
    O.pill(g, sc.x, sc.y, O.snapLabel(p.kind), { anchor: 'ne', bg: p.kind && p.kind !== 'nearest' ? O.SNAP : '#6b7489', small: true });
    clearTimeout(s.fadeT); s.fadeT = setTimeout(() => ctx.viewer.requestOverlay(), 1650);
  }
}

// ---------- pointer ----------
let hoverBusy = false, hoverNext = null;
async function onHover(s, ev) {
  if (hoverBusy) { hoverNext = ev; return; }
  hoverBusy = true;
  try {
    if (needsUnits(s)) return;
    if (s.mode === 'length' || (s.mode === 'area' && s.areaMethod === 'corners')) {
      const p = await pointAt(s, ev.xmm, ev.ymm, 'mouse');
      s.hover = p;
      if (p && ((s.mode === 'length' && s.pts.length && !s.finished && !(s.lengthKind === 'one' && s.pts.length >= 2)) || (s.mode === 'area' && s.pts.length >= 2 && !s.arcMid))) await recompute(s, true);
      else s.ctx.viewer.requestOverlay();
    } else if (s.mode === 'area' && s.areaMethod === 'inside') {
      const ix = s.ixReady.get(s.ctx.sheetIdx);
      if (ix && ix.areaAt) {
        let r = null;
        try { r = await ix.areaAt(ev.xmm, ev.ymm, { sliced: true, budgetMs: 400 }); } catch (e) { r = null; }
        if (r && r.gap) r = null;
        if (!r) { if (s.hoverArea) { s.hoverArea = null; if (!s.parts.length) { s.result = null; renderReadout(s); renderActions(s); } s.ctx.viewer.requestOverlay(); } }
        else if (!s.hoverArea || s.hoverArea.id !== (r.id != null ? r.id : r.key)) {
          let polys = [];
          if (r.id == null && r.loops) polys = capPolys(r.loops, 6000);
          else try { polys = capPolys(C.chainPolys((await ix.outline(r.id)) || []), 6000); } catch (e) { polys = []; }
          const info = infoOf(s, ix, r.id) || {};
          s.hoverArea = { id: r.id != null ? r.id : r.key, res: r, polys, units: unitsOf(s, info.space || r.space || 'model') };
          if (!s.parts.length) await recompute(s, true); else s.ctx.viewer.requestOverlay();
        }
      } else getIx(s);
    } else if (s.hover) { s.hover = null; s.ctx.viewer.requestOverlay(); }
  } finally {
    hoverBusy = false;
    if (hoverNext) { const n = hoverNext; hoverNext = null; onHover(s, n); }
  }
}
// Taps, double taps and Done run one after another, so a quick double tap never finishes before its point is in.
function queue(s, fn) {
  s.q = (s.q || Promise.resolve()).then(fn).catch(e => { console.error(e); s.ctx.ui.toast('That did not work. Try again a little away from that point.', true); });
  return s.q;
}
function place(s, ev) {
  return queue(s, async () => {
    await onTap(s, ev);
    renderAll(s); s.ctx.viewer.requestOverlay();
  });
}
function finishQueued(s) { return queue(s, async () => { await finish(s); renderAll(s); hint(s); }); }
const finishesOnDouble = (s) => (s.mode === 'length' && s.lengthKind === 'chain') || (s.mode === 'area' && s.areaMethod === 'corners');
const pointMode = (s) => s.mode === 'length' || (s.mode === 'area' && s.areaMethod === 'corners') || (s.mode === 'count' && s.countKind === 'tap');

// Phones and pens: the finger owns the press, a magnifier shows what is under it, the point is placed when the
// finger lifts. Two fingers still move and zoom the drawing (the host hands them to the sheet).
async function loupeAt(s, ev) {
  s.loupe = { sx: ev.sx, sy: ev.sy, xmm: ev.xmm, ymm: ev.ymm, p: s.loupe ? s.loupe.p : null };
  s.ctx.viewer.requestOverlay();
  if (!pointMode(s)) return;
  if (s.loupeBusy) { s.loupeNext = ev; return; }
  s.loupeBusy = true;
  try {
    const p = await pointAt(s, ev.xmm, ev.ymm, ev.pointerType, s.mode === 'count' ? SNAP_COUNT : SNAP_ALL);
    if (!s.loupe) return;
    s.loupe.p = p;
    if (s.mode !== 'count') {
      s.hover = p;
      const live = p && ((s.mode === 'length' && s.pts.length && !s.finished && !(s.lengthKind === 'one' && s.pts.length >= 2)) || (s.mode === 'area' && s.pts.length >= 2 && !s.arcMid));
      if (live) await recompute(s, true); else s.ctx.viewer.requestOverlay();
    } else s.ctx.viewer.requestOverlay();
  } finally {
    s.loupeBusy = false;
    if (s.loupeNext && s.loupe) { const n = s.loupeNext; s.loupeNext = null; loupeAt(s, n); } else s.loupeNext = null;
  }
}
function endLoupe(s) { s.loupe = null; s.loupeNext = null; s.hover = null; s.ctx.viewer.requestOverlay(); }

function onPointer(ev, ctx) {
  const s = S(ctx);
  if (s.sheetIdx !== ctx.sheetIdx) onSheet(ctx);
  const touchy = ev.pointerType && ev.pointerType !== 'mouse';
  switch (ev.type) {
    case 'hover': if (!touchy) onHover(s, ev); return false;
    case 'leave': if (s.hover || s.hoverArea) { s.hover = null; s.hoverArea = null; if (s.result && s.result.live) recompute(s, false); ctx.viewer.requestOverlay(); } return false;
    case 'down': {
      if (touchy) {
        if (needsUnits(s) || (ev.button != null && ev.button > 0)) return false;
        // a quick tap places a point; a finger that holds still shows the magnifier first; a finger that drags
        // straight away moves the drawing (handed back to the sheet), so it never drops a stray point
        const canPan = !!(ctx.host && ctx.host.releasePress);
        clearTimeout(s.holdT);
        s.press = { id: ev.id, sx: ev.sx, sy: ev.sy, t0: performance.now(), held: !canPan, ev };
        if (canPan) s.holdT = setTimeout(() => { const p = s.press; if (p && p.id === ev.id && !p.held) { p.held = true; loupeAt(s, p.ev); } }, HOLD_MS);
        else loupeAt(s, ev);
        return true;
      }
      // the second click of a double click finishes; owning it keeps the sheet from moving
      const l = s.lastTap, now = performance.now();
      if (finishesOnDouble(s) && l && now - l.t < DOUBLE_MS && Math.hypot(ev.sx - l.sx, ev.sy - l.sy) < DOUBLE_PX && ev.button === 0) { s.ownDbl = true; return true; }
      return false;
    }
    case 'move':
      if (s.press && ev.id === s.press.id) {
        const p = s.press;
        if (p.held) { loupeAt(s, ev); return true; }
        p.ev = ev;
        if (Math.hypot(ev.sx - p.sx, ev.sy - p.sy) > DRAG_PX && ctx.host.releasePress(ev.id)) { clearTimeout(s.holdT); s.press = null; }
        return true;
      }
      return s.ownDbl;
    case 'cancel':
      clearTimeout(s.holdT);
      if (s.press) { s.press = null; endLoupe(s); if (s.result && s.result.live) recompute(s, false); }
      s.ownDbl = false; return true;
    case 'up': {
      if (s.press && ev.id === s.press.id) {
        clearTimeout(s.holdT);
        s.press = null;
        endLoupe(s);
        const now = performance.now(), l = s.lastTap;
        s.lastTapAt = now;
        if (finishesOnDouble(s) && l && now - l.t < DOUBLE_MS + 90 && Math.hypot(ev.sx - l.sx, ev.sy - l.sy) < DOUBLE_PX + 14) { s.lastTap = null; finishQueued(s); return true; }
        s.lastTap = { t: now, sx: ev.sx, sy: ev.sy };
        place(s, ev).then(() => {
          const p = (s.mode === 'length' || s.mode === 'area') && s.pts.length ? s.pts[s.pts.length - 1] : null;
          if (p) { s.lastPlaced = { p, t: performance.now() }; ctx.viewer.requestOverlay(); }
        });
        return true;
      }
      if (s.ownDbl) { s.ownDbl = false; s.lastTap = null; finishQueued(s); return true; }
      return false;
    }
    case 'tap': {
      if (touchy) return false; // owned presses are placed on 'up'
      s.lastTap = { t: performance.now(), sx: ev.sx, sy: ev.sy };
      s.lastTapAt = s.lastTap.t;
      place(s, ev);
      return true;
    }
  }
  return false;
}
function onKey(e, ctx) {
  const s = S(ctx);
  if (e.key === 'Escape') {
    if (s.saving) { s.saving = null; s.editing = null; renderSave(s); return true; }
    if (canUndo(s)) { resetCurrent(s); renderAll(s); hint(s); ctx.viewer.requestOverlay(); return true; }
    return false;
  }
  if (e.key === 'Backspace' || e.key === 'Delete' || ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey))) { if (canUndo(s)) { undo(s); renderAll(s); return true; } return false; }
  if (e.key === 'Enter') { queue(s, async () => { const done = await finish(s); if (!done && s.result && Number.isFinite(s.result.qty)) openSave(s, 'main'); renderAll(s); }); return true; }
  return false;
}
function onSheet(ctx) {
  const s = S(ctx);
  s.sheetIdx = ctx.sheetIdx;
  resetCurrent(s);
  s.sheetInfo = null;
  renderAll(s);
  hint(s);
  if (ctx.activeTool === 'measure') getIx(s);
}

export default {
  id: 'measure', label: 'Measure', icon: 'tool-measure', key: 'm', kind: 'pointer',
  hint: { mouse: 'Click where the length starts', touch: 'Tap where the length starts' },
  panelHint: 'Lengths, areas, angles and counts, saved to a takeoff list for your quote.',
  init(ctx) { S(ctx); },
  panel,
  activate(ctx) {
    const s = S(ctx);
    s.sheetIdx = ctx.sheetIdx;
    s.loaded.then(() => { refreshUnits(s); hint(s); });
    getIx(s);
    Promise.resolve().then(() => hint(s)); // after the host has shown the tool's default hint
    if (!s.dbl) {
      // a double click on the drawing finishes a shape here; it must not also fit the sheet
      s.dbl = (e) => { if (ctx.activeTool === 'measure' && e.target && e.target.classList && e.target.classList.contains('view2d') && performance.now() - (s.lastTapAt || 0) < 900) { e.stopPropagation(); e.preventDefault(); } };
      document.addEventListener('dblclick', s.dbl, true);
    }
  },
  deactivate(ctx) {
    const s = S(ctx);
    s.hover = null; s.hoverArea = null; s.ownDbl = false;
    if (s.dbl) { document.removeEventListener('dblclick', s.dbl, true); s.dbl = null; }
    ctx.viewer.requestOverlay();
  },
  onPointer, onKey, onSheet, drawOverlay,
};

// for tests (node and the browser test page)
export const _test = { S, readAngle, shapeBounds };
