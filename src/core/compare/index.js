// Compare revisions: what changed between two drawings (the viewing equivalent of AutoCAD's DWG Compare).
//
// compareSheets(srcA, ia, srcB, ib, o) compares sheet ia of drawing A (the older revision, Rev A) with sheet ib of
// drawing B (the newer one, Rev B): the Model sheet with the Model sheet, or a layout with a layout.
//
// How (see pieces.js and match.js):
// - Both drawings are taken as the viewer shows them: layers the person hid in either drawing are left out of both.
// - Every object is compared as the renderer draws it, entity by entity in its block placement, by its geometry
//   (world coordinates; paper units for paper space) and its settings, never by its handle. Objects are the same when
//   every coordinate agrees within the tolerance: one ten-millionth (1e-7) of the drawing's size (the larger side of
//   the extents of both drawings' model space; of the sheet for paper space).
// - Model space objects are matched over the whole model space of both drawings, so on a layout an object that only
//   moved out of a view is not reported as removed. The objects that differ and show on the compared sheet are the
//   changes: green only in Rev A, red only in Rev B, grey the same in both (DWG Compare colours).
// - Changes are counted per top level object (a block reference with all its contents is one object). An object
//   only in A and one only in B with the same handle and kind, or of the same kind on the same layer in the same
//   change area, are counted as one changed object (handles only pair them for the count, never decide sameness).
// - Changes within a few millimetres of each other on the sheet form one change area (revision cloud).
// - A change made to a layer itself (colour, linetype, lineweight, on, frozen, printed) is listed once as a layer
//   change; objects that take that setting from the layer are not counted as changed for it.
import { collectPieces, pieceText } from './pieces.js';
import { matchPieces } from './match.js';
import { clusterBoxes, sortAreas } from './areas.js';
import { opsTo2D, projector } from '../../render/render.js';
import { viewTransform, PAPERS } from '../sheets.js';
import { ACI, rgbInt } from '../colors.js';
import { blockLabel } from '../catalog/names.js';

export const REL_TOL = 1e-7;
export const COLORS = { same: [160, 166, 176], a: [0, 150, 57], b: [222, 24, 24], cloud: [29, 78, 216] };

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const nextTask = typeof setImmediate === 'function' ? () => new Promise(r => setImmediate(r))
  : (typeof MessageChannel !== 'undefined' ? (() => { const ch = new MessageChannel(), q = []; ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); }; return () => new Promise(r => { q.push(r); ch.port2.postMessage(0); }); })() : () => new Promise(r => setTimeout(r, 0)));
// time slices of about 10 ms: the page keeps answering while a comparison runs
export const debug = { gap: null }; // tests: debug.gap(ms) hears how long the page was held before each pause
export function slicer(ms = 10) { let t0 = now(); return { due() { return now() - t0 > ms; }, async pause() { if (debug.gap) debug.gap(now() - t0); await nextTask(); t0 = now(); } }; }
export class Cancelled extends Error { constructor() { super('The comparison was stopped.'); this.cancelled = true; } }
export async function runSliced(gen, s, isCancelled) {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
    await s.pause();
    if (isCancelled && isCancelled()) throw new Cancelled();
  }
}

// ---------- layers ----------
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// names (lower case) of the layers the person hid in the viewer of one drawing
function hiddenByPerson(src) {
  const ov = src.overrides, out = new Map();
  if (!ov) return out;
  for (const name of src.drawing.layers.keys()) { const o = own(ov, name) ? ov[name] : ov['*']; if (o === false) out.set(String(name).toLowerCase(), name); }
  return out;
}
// the viewer's overrides of a drawing, plus the layers hidden in the other drawing (by name, case ignored)
function withOthers(src, other) {
  const ov = src.overrides ? { ...src.overrides } : {};
  for (const name of src.drawing.layers.keys()) if (other.has(String(name).toLowerCase())) ov[name] = false;
  return Object.keys(ov).length ? ov : null;
}
function layerRgbOf(L) {
  if (!L) return null;
  if (L.colorIndex === 256 || L.colorIndex == null) return rgbInt(L.color ?? 0xffffff);
  const ci = Math.abs(L.colorIndex) || 7;
  return ACI[ci] || ACI[7];
}
const LW_TABLE = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
function lwOf(i) {
  if (i == null || i === 31 || i === 29 || i === 30) return null;
  if (i >= 0 && i < LW_TABLE.length) return LW_TABLE[i] / 100;
  if (i > 31) return i / 100;
  return null;
}
function layerFinder(drawing) {
  const lower = new Map();
  for (const [name, L] of drawing.layers) lower.set(String(name).toLowerCase(), L);
  return (name) => drawing.layers.get(name) || lower.get(String(name).toLowerCase()) || drawing.layers.get('0') || null;
}
function envOf(drawing) {
  const find = layerFinder(drawing);
  const rgbCache = new Map(), lwCache = new Map();
  return {
    size: 1,
    layerRgb: (n) => { let v = rgbCache.get(n); if (v === undefined) { v = layerRgbOf(find(n)); rgbCache.set(n, v); } return v; },
    layerLw: (n) => { let v = lwCache.get(n); if (v === undefined) { const L = find(n); v = L ? lwOf(L.lineweight) : null; lwCache.set(n, v); } return v; },
  };
}

// ---------- compiling (in slices) ----------
async function modelPrimsOf(sh, s, cancel) {
  if (sh.kind === 'model') return sh.getPrimsG ? runSliced(sh.getPrimsG(s), s, cancel) : sh.getPrims();
  return sh.getModelPrimsG ? runSliced(sh.getModelPrimsG(s), s, cancel) : sh.getModelPrims();
}
async function paperPrimsOf(sh, s, cancel) {
  if (!sh._paper) { const r = sh.getPaperPrimsG ? await runSliced(sh.getPaperPrimsG(s), s, cancel) : sh.getPaperPrims(); if (!sh._paper) sh._paper = r; }
  return sh._paper;
}
// Extents of a drawing from its pieces' boxes [x0, y0, x1, y1] (view coordinates), leaving out isolated strays the
// way the Model sheet does (src/render/render.js viewExtents): single objects many times larger than the bulk of the
// drawing, and a few objects far away from all the others. Generator (time slices).
function* robustBoxG(boxes, slice) {
  if (!boxes.length) return null;
  const bboxOf = (arr) => { const r = [Infinity, Infinity, -Infinity, -Infinity]; for (const b of arr) { if (b[0] < r[0]) r[0] = b[0]; if (b[1] < r[1]) r[1] = b[1]; if (b[2] > r[2]) r[2] = b[2]; if (b[3] > r[3]) r[3] = b[3]; } return r; };
  if (boxes.length < 10) return bboxOf(boxes);
  const few = Math.max(3, Math.ceil(boxes.length * 0.002));
  let set = boxes;
  {
    const cx = Float64Array.from(boxes, b => (b[0] + b[2]) / 2).sort(), cy = Float64Array.from(boxes, b => (b[1] + b[3]) / 2).sort();
    const q = (arr, f) => arr[Math.floor((arr.length - 1) * f)];
    const Sq = Math.max(q(cx, 0.99) - q(cx, 0.01), q(cy, 0.99) - q(cy, 0.01));
    const huge = (b) => Math.max(b[2] - b[0], b[3] - b[1]) > 4 * Sq;
    if (Sq > 0) { const n = boxes.filter(huge).length; if (n && n <= few) set = boxes.filter(b => !huge(b)); }
  }
  for (let iter = 0, changed = true; changed && iter < 20; iter++) {
    changed = false;
    for (let ax = 0; ax < 2 && !changed; ax++) {
      if (slice && slice.due()) yield 0.5;
      const so = set.slice().sort((a, b) => a[ax] - b[ax]);
      let reach = so[0][ax + 2];
      for (let i = 1; i < so.length && !changed; i++) {
        const gap = so[i][ax] - reach;
        if (gap > 0 && (i <= few || so.length - i <= few)) {
          const keep = i <= few ? so.slice(i) : so.slice(0, i);
          const kb = bboxOf(keep);
          if (gap > 0.5 * Math.max(kb[2] - kb[0], kb[3] - kb[1])) { set = keep; changed = true; }
        }
        reach = Math.max(reach, so[i][ax + 2]);
      }
    }
  }
  return bboxOf(set);
}
// boxes of the pieces seen through a view transform (infinite lines left out)
function* viewBoxesG(pieces, vt, slice) {
  const out = [];
  for (let i = 0; i < pieces.length; i++) {
    if (slice && (i & 1023) === 1023 && slice.due()) yield 0.5;
    const pc = pieces[i];
    if (pc.type === 'XLINE' || pc.type === 'RAY') continue;
    out.push(project(vt, pc.box));
  }
  return out;
}
const unionBox = (a, b) => (!a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
const PLAN_VT = viewTransform([0, 0, 1], 0, [0, 0, 0], 1, [0, 0], [0, 0]);
const MARGIN_MM = 8; // as the Model sheet (render.js)

// model space pieces of a pair of drawings, matched once and kept for the other sheets of the same pair
const modelCache = new WeakMap();

// ---------- sheet boxes ----------
// 2D sheet box of a 3D box seen through a view transform
function project(vt, b) {
  const A = vt.A, t = vt.t;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < 8; k++) {
    const x = k & 1 ? b[3] : b[0], y = k & 2 ? b[4] : b[1], z = k & 4 ? b[5] : b[2];
    const X = A[0] * x + A[1] * y + A[2] * z + t[0], Y = A[3] * x + A[4] * y + A[5] * z + t[1];
    if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
  }
  return [x0, y0, x1, y1];
}
const clipBox = (b, r) => [Math.max(b[0], r[0]), Math.max(b[1], r[1]), Math.min(b[2], r[2]), Math.min(b[3], r[3])];
const overlaps = (b, r) => b[2] >= r[0] && b[0] <= r[2] && b[3] >= r[1] && b[1] <= r[3];
const union = (a, b) => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b.slice());
// where a piece shows on the sheet: [{ view (index in the views list), box (sheet mm) }]
function placesOf(pc, views) {
  const out = [];
  for (let v = 0; v < views.length; v++) {
    const w = views[v];
    if (w.space !== pc.space) continue;
    if (w.frozen && w.frozen.size && pc.prims.every(p => p.layers && p.layers.some(l => w.frozen.has(l)))) continue;
    // paper space pieces are measured on the sheet already (pieces.js placed)
    const b = pc.env && pc.env.xf ? [pc.box[0], pc.box[1], pc.box[3], pc.box[4]] : project(w.vt, pc.box);
    if (w.rect && !overlaps(b, w.rect)) continue;
    out.push({ view: v, box: w.rect ? clipBox(b, w.rect) : b });
  }
  return out;
}
// The views of a sheet: model views (the Model sheet frame, or each layout viewport) and the paper.
function viewsOf(g, kind, frameVt) {
  if (kind === 'model') { const it = g.items[0]; return [{ space: 'model', vt: frameVt || it.vt, rect: null, clipRect: [0, 0, g.widthMM, g.heightMM], dashScale: it.dashScale, visualStyle: it.visualStyle, frozen: null }]; }
  const out = [];
  for (const it of g.items) {
    if (it.model) out.push({ space: 'model', vt: it.vt, rect: it.clipRect, clipRect: it.clipRect, dashScale: it.dashScale, visualStyle: it.visualStyle, frozen: it.frozen, vp: it.vp });
    else if (it.paper) out.push({ space: 'paper', vt: it.vt, rect: null, clipRect: it.clipRect, dashScale: it.dashScale, visualStyle: null, frozen: null });
  }
  return out;
}

// ---------- lining up two layouts ----------
// Two layouts can print the same title block a little apart (a page placed 2 mm differently) or have their whole
// paper space moved. They are compared the way a person lays two prints on top of each other: Rev A is moved by the
// shift (sheet mm) that puts the most of its 300 largest paper objects (sheet border, title block frames, notes) on
// objects of Rev B of the same kind, size and text, within the tolerance. Candidate shifts come from the 40 largest
// objects of each sheet. No shift (as printed) unless another shift lines up more objects, and at least 3.
// Returns { dx, dy } or null.
function alignPaper(A, B, tol) {
  const size = (pc) => [pc.box[3] - pc.box[0], pc.box[4] - pc.box[1]];
  const order = (list) => list.map(pc => ({ pc, s: size(pc) })).sort((a, b) => (b.s[0] * b.s[1] - a.s[0] * a.s[1]) || (b.s[0] + b.s[1] - a.s[0] - a.s[1]));
  const oA = order(A), oB = order(B);
  const tA = oA.slice(0, 40), tB = oB.slice(0, 40);
  const cand = new Map();
  const q = Math.max(tol * 4, 1e-9);
  for (const a of tA) for (const b of tB) {
    if (a.pc.tok !== b.pc.tok || Math.abs(a.s[0] - b.s[0]) > tol || Math.abs(a.s[1] - b.s[1]) > tol) continue;
    const dx = b.pc.box[0] - a.pc.box[0], dy = b.pc.box[1] - a.pc.box[1];
    const k = Math.round(dx / q) + ',' + Math.round(dy / q);
    const c = cand.get(k);
    if (c) c.n++; else cand.set(k, { dx, dy, n: 1 });
  }
  if (!cand.size) return null;
  const byTok = new Map();
  for (const b of B) { const l = byTok.get(b.tok); if (l) l.push(b.box); else byTok.set(b.tok, [b.box]); }
  const sample = oA.slice(0, 300).map(x => x.pc);
  const t3 = 3 * tol;
  const score = (dx, dy) => {
    let n = 0;
    for (const a of sample) {
      const l = byTok.get(a.tok);
      if (!l) continue;
      const x0 = a.box[0] + dx, y0 = a.box[1] + dy, x1 = a.box[3] + dx, y1 = a.box[4] + dy;
      if (l.some(b => Math.abs(b[0] - x0) <= t3 && Math.abs(b[1] - y0) <= t3 && Math.abs(b[3] - x1) <= t3 && Math.abs(b[4] - y1) <= t3)) n++;
    }
    return n;
  };
  const best = [...cand.values()].sort((a, b) => b.n - a.n).slice(0, 5);
  const s0 = score(0, 0);
  let pick = null, ps = s0;
  for (const c of best) { if (Math.abs(c.dx) <= tol && Math.abs(c.dy) <= tol) continue; const sc = score(c.dx, c.dy); if (sc > ps && sc >= 3) { pick = c; ps = sc; } }
  return pick ? { dx: pick.dx, dy: pick.dy, lined: ps, asPrinted: s0 } : null;
}
function shiftView(w, dx, dy) {
  const r = (b) => (b ? [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy] : b);
  return { ...w, vt: { ...w.vt, t: [w.vt.t[0] + dx, w.vt.t[1] + dy] }, rect: r(w.rect), clipRect: r(w.clipRect) };
}

// ---------- plain words ----------
const KIND_WORDS = {
  LINE: 'line', LWPOLYLINE: 'polyline', POLYLINE2D: 'polyline', POLYLINE3D: '3D polyline', ARC: 'arc', CIRCLE: 'circle',
  ELLIPSE: 'ellipse', SPLINE: 'curve', TEXT: 'text', MTEXT: 'text', ATTRIB: 'block text', ATTDEF: 'block text field',
  INSERT: 'block', DIMENSION: 'dimension', HATCH: 'hatch', SOLID: 'filled shape', TRACE: 'filled shape', POINT: 'point',
  LEADER: 'leader arrow', MULTILEADER: 'leader note', ACAD_TABLE: 'table', TABLE: 'table', IMAGE: 'picture',
  OLE2FRAME: 'pasted table or picture', WIPEOUT: 'masking area', XLINE: 'construction line', RAY: 'construction line',
  MLINE: 'multiline', TOLERANCE: 'tolerance note', '3DFACE': '3D face', '3DSOLID': '3D object', REGION: 'region',
  BODY: '3D object', MESH: '3D mesh', VIEWPORT: 'view of the model (viewport)',
};
export function kindWords(type, name) {
  const w = KIND_WORDS[type] || String(type || 'object').toLowerCase();
  if (type === 'INSERT' && name) { const l = blockLabel(name); return l.unnamed ? 'block (unnamed symbol)' : 'block "' + l.label + '"'; }
  return w;
}
const ACI_NAMES = { 1: 'red', 2: 'yellow', 3: 'green', 4: 'cyan', 5: 'blue', 6: 'magenta', 7: 'black or white', 8: 'dark grey', 9: 'light grey' };
function colourWords(L) {
  if (!L) return 'none';
  if (L.colorIndex === 256 || L.colorIndex == null) { const c = rgbInt(L.color ?? 0xffffff); return 'RGB ' + c.join(', '); }
  const ci = Math.abs(L.colorIndex) || 7;
  return ACI_NAMES[ci] ? ACI_NAMES[ci] + ' (' + ci + ')' : 'colour ' + ci;
}
const lwWords = (L) => { const v = L ? lwOf(L.lineweight) : null; return v == null ? 'default' : v.toFixed(2) + ' mm'; };
function fmtTol(v) {
  if (!(v > 0)) return '0';
  const p = Math.floor(Math.log10(v));
  return p < -3 || p > 5 ? v.toExponential(1) : String(+v.toPrecision(2));
}

// ---------- the comparison ----------
// src: { doc, name, drawing (as saved), overrides (the viewer's hidden layers) | null,
//        view(ov) -> { drawing, sheet(i), geometry(i) } (the drawing with layer overrides ov) }  (engine.js)
// o: { onProgress({ phase:'compare', fraction, message }), isCancelled(), modelPaper }
export async function compareSheets(srcA, ia, srcB, ib, o = {}) {
  const t0 = now();
  const s = slicer();
  const cancel = o.isCancelled || null;
  const prog = (f, m) => { if (o.onProgress) try { o.onProgress({ phase: 'compare', fraction: f, message: m }); } catch (e) { /* ignore */ } };
  const kA = srcA.doc.sheets[ia] && srcA.doc.sheets[ia].kind, kB = srcB.doc.sheets[ib] && srcB.doc.sheets[ib].kind;
  if (!kA || !kB) throw new Error('That sheet is not in the drawing.');
  if (kA !== kB) throw new Error('The Model sheet can only be compared with a Model sheet, and a layout with a layout.');
  const kind = kB;
  // layers the person hid in either drawing are left out of both
  const hidA = hiddenByPerson(srcA), hidB = hiddenByPerson(srcB);
  const hidden = [...new Map([...hidA, ...hidB]).values()].sort((x, y) => x.localeCompare(y));
  const vA = srcA.view(withOthers(srcA, hidB)), vB = srcB.view(withOthers(srcB, hidA));
  const shA = vA.sheet(ia), shB = vB.sheet(ib);
  prog(0.02, 'Reading both drawings');
  const mA = await modelPrimsOf(shA, s, cancel), mB = await modelPrimsOf(shB, s, cancel);
  const pA = kind === 'layout' ? await paperPrimsOf(shA, s, cancel) : null, pB = kind === 'layout' ? await paperPrimsOf(shB, s, cancel) : null;
  const gA = vA.geometry(ia), gB = vB.geometry(ib);

  // ---- model space: pieces of both drawings, matched (kept for the other sheets of this pair) ----
  let byA = modelCache.get(mA);
  if (!byA) { byA = new WeakMap(); modelCache.set(mA, byA); }
  let M = byA.get(mB);
  if (!M) {
    const envA = envOf(srcA.drawing), envB = envOf(srcB.drawing);
    prog(0.05, 'Listing the objects of the older drawing');
    const PA = await runSliced(collectPieces(mA, 'model', envA, s), s, cancel);
    prog(0.3, 'Listing the objects of the newer drawing');
    const PB = await runSliced(collectPieces(mB, 'model', envB, s), s, cancel);
    // the drawing size (larger side of the extents of both model spaces) and the tolerance
    prog(0.5, 'Measuring both drawings');
    const bA = await runSliced(robustBoxG(await runSliced(viewBoxesG(PA.pieces, PLAN_VT, s), s, cancel), s), s, cancel);
    const bB = await runSliced(robustBoxG(await runSliced(viewBoxesG(PB.pieces, PLAN_VT, s), s, cancel), s), s, cancel);
    const ub = unionBox(bA, bB);
    const size = ub ? Math.max(ub[2] - ub[0], ub[3] - ub[1]) : 0;
    envA.size = envB.size = size || 1;
    const tol = Math.max(REL_TOL * size, 1e-12);
    prog(0.55, 'Matching the objects');
    const same = await runSliced(matchPieces(PA.pieces, PB.pieces, tol, s), s, cancel);
    M = { PA, PB, tol, size, same, boxA: bA, boxB: bB };
    byA.set(mB, M);
  }
  // ---- paper space of the layouts ----
  let P = null;
  if (kind === 'layout') {
    // paper space as printed: sheet millimetres through each layout's own placement of its paper space
    const sizeP = Math.max(gA.widthMM, gA.heightMM, gB.widthMM, gB.heightMM);
    const tolP = Math.max(REL_TOL * sizeP, 1e-12);
    const pvA = gA.items.find(it => it.paper), pvB = gB.items.find(it => it.paper);
    prog(0.7, 'Comparing the sheet borders and notes');
    const eA = envOf(srcA.drawing), eB = envOf(srcB.drawing);
    eA.size = eB.size = sizeP || 1;
    eA.xf = pvA ? pvA.vt : null; eB.xf = pvB ? pvB.vt : null;
    const QA = await runSliced(collectPieces(pA, 'paper', eA, s), s, cancel);
    const QB = await runSliced(collectPieces(pB, 'paper', eB, s), s, cancel);
    // the two sheets lined up as a person lays two prints on top of each other (see alignPaper)
    const shift = alignPaper(QA.pieces, QB.pieces, tolP);
    if (shift) {
      eA.xf = { ...eA.xf, t: [eA.xf.t[0] + shift.dx, eA.xf.t[1] + shift.dy] };
      for (const pc of QA.pieces) { pc.box[0] += shift.dx; pc.box[3] += shift.dx; pc.box[1] += shift.dy; pc.box[4] += shift.dy; }
    }
    const same = await runSliced(matchPieces(QA.pieces, QB.pieces, tolP, s), s, cancel);
    P = { QA, QB, tol: tolP, size: sizeP, same, shift };
  }
  prog(0.8, 'Finding the changes');

  // ---- the frame everything is shown in: Rev B's sheet ----
  let frame, viewsA, viewsB;
  if (kind === 'model') {
    // the Model sheet of Rev B (its view and paper), fitted around both drawings: the same as Rev B's own Model sheet
    // when both drawings have the same extents
    const vw = shB.view || { dir: [0, 0, 1], twist: 0 };
    const probe = viewTransform(vw.dir, vw.twist, [0, 0, 0], 1, [0, 0], [0, 0]);
    const plan = probe.A[0] === 1 && probe.A[4] === 1 && !probe.A[1] && !probe.A[2] && !probe.A[3] && !probe.A[5];
    let box = plan ? unionBox(M.boxA, M.boxB) : unionBox(
      await runSliced(robustBoxG(await runSliced(viewBoxesG(M.PA.pieces, probe, s), s, cancel), s), s, cancel),
      await runSliced(robustBoxG(await runSliced(viewBoxesG(M.PB.pieces, probe, s), s, cancel), s), s, cancel));
    if (!box) box = [0, 0, 297, 210];
    const w = Math.max(box[2] - box[0], 1e-9), h = Math.max(box[3] - box[1], 1e-9);
    let pw = gB.widthMM, ph = gB.heightMM;
    if (o.modelPaper && PAPERS[o.modelPaper]) [pw, ph] = PAPERS[o.modelPaper];
    if ((w > h) !== (pw > ph)) { const t = pw; pw = ph; ph = t; }
    const sc = Math.min((pw - 2 * MARGIN_MM) / w, (ph - 2 * MARGIN_MM) / h);
    const vt = viewTransform(vw.dir, vw.twist, [0, 0, 0], sc, [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], [pw / 2, ph / 2]);
    const g = { widthMM: pw, heightMM: ph, items: [{ vt, dashScale: sc, visualStyle: vw.visualStyle }] };
    frame = { w: pw, h: ph, vt };
    viewsA = viewsOf(g, 'model', vt);
    viewsB = viewsOf(g, 'model', vt);
  } else {
    frame = { w: gB.widthMM, h: gB.heightMM };
    viewsA = viewsOf(gA, 'layout');
    if (P.shift) viewsA = viewsA.map(w => shiftView(w, P.shift.dx, P.shift.dy));
    viewsB = viewsOf(gB, 'layout');
  }
  await s.pause();
  if (cancel && cancel()) throw new Cancelled();

  // ---- what shows on the sheet ----
  prog(0.82, 'Placing the objects on the sheet');
  const placeA = new Map(), placeB = new Map();
  function* place(list, views, out) { for (let i = 0; i < list.length; i++) { if ((i & 511) === 511 && s.due()) yield 0.5; const pc = list[i]; const pl = placesOf(pc, views); if (pl.length) out.set(pc, pl); } }
  await runSliced(place(M.PA.pieces, viewsA, placeA), s, cancel); await runSliced(place(M.PB.pieces, viewsB, placeB), s, cancel);
  if (P) { await runSliced(place(P.QA.pieces, viewsA, placeA), s, cancel); await runSliced(place(P.QB.pieces, viewsB, placeB), s, cancel); }

  // ---- viewports of the layouts: compared as paper objects ----
  const vpChanges = kind === 'layout' ? compareViewports(viewsA, viewsB, P.tol) : { a: [], b: [], sameB: new Set() };

  // ---- change objects: the top level objects holding pieces that differ ----
  const objectsOf = (side, places) => {
    const map = new Map();
    for (const [pc, pl] of places) {
      if (pc.match) continue;
      const key = pc.top || pc;
      let c = map.get(key);
      if (!c) {
        const t = pc.top || pc.ent || {};
        c = { side, top: pc.top, space: pc.space, type: String(t.type || pc.type || ''), name: t.type === 'INSERT' ? t.name : null,
          handle: t.handle != null ? String(t.handle).toUpperCase() : null, layer: String(t.layer || pc.layer || '0'), pieces: [], boxes: [], box: null };
        map.set(key, c);
      }
      c.pieces.push(pc);
      for (const q of pl) { c.boxes.push(q.box); c.box = union(c.box, q.box); }
    }
    return [...map.values()];
  };
  const objA = objectsOf('a', placeA).concat(vpChanges.a);
  await s.pause();
  const objB = objectsOf('b', placeB).concat(vpChanges.b);
  await s.pause();
  // pair: same handle and kind (the same object, changed)
  const changes = [];
  const byHandle = new Map();
  for (const c of objA) if (c.handle) byHandle.set(c.space + '|' + c.type + '|' + c.handle, c);
  for (const c of objB) {
    const a = c.handle ? byHandle.get(c.space + '|' + c.type + '|' + c.handle) : null;
    if (a && !a.paired) { a.paired = c.paired = true; changes.push({ kind: 'changed', a, b: c }); }
  }
  for (const c of objA) if (!c.paired) changes.push({ kind: 'removed', a: c, b: null });
  for (const c of objB) if (!c.paired) changes.push({ kind: 'added', a: null, b: c });
  prog(0.86, 'Grouping the changes into areas');
  await s.pause();
  // areas
  const gap = Math.max(4, 0.008 * Math.hypot(frame.w, frame.h));
  const items = [];
  changes.forEach((ch, i) => { for (const c of [ch.a, ch.b]) if (c) for (const b of c.boxes) items.push({ box: b, ref: i }); });
  const groups = sortAreas(await runSliced(clusterBoxes(items, gap, s), s, cancel), frame.h);
  // pair what is left in each area: the same kind of object on the same layer, nearest first
  const drop = new Set(), mergedInto = new Map();
  await runSliced(pairInAreas(groups, changes, drop, mergedInto, s), s, cancel);
  // final list, numbered; area of each change
  const keep = [];
  const newId = new Map();
  changes.forEach((ch, i) => { if (!drop.has(i)) { newId.set(i, keep.length); keep.push(ch); } });
  const areas = groups.map((g, k) => ({ id: k + 1, box: g.box, changes: [] }));
  groups.forEach((g, k) => {
    const set = new Set();
    for (const r of g.refs) {
      const id = newId.get(mergedInto.has(r) ? mergedInto.get(r) : r); // a paired change counts once
      if (id != null) set.add(id);
    }
    areas[k].changes = [...set].sort((x, y) => x - y);
  });
  prog(0.92, 'Listing the changes');
  await s.pause();
  let list = keep.map((ch, i) => describe(ch, i));
  await s.pause();
  for (const ar of areas) for (const id of ar.changes) { const c = list[id]; if (!c.areas.includes(ar.id)) c.areas.push(ar.id); }
  // numbered in the order of the areas (reading order), then from the top left within an area
  const order = list.slice().sort((x, y) => (Math.min(...x.areas, 1e9) - Math.min(...y.areas, 1e9)) || (y.box[3] - x.box[3]) || (x.box[0] - y.box[0]));
  const renum = new Map(order.map((c, i) => [c.id, i]));
  list = order.map((c, i) => ({ ...c, id: i }));
  for (const ar of areas) ar.changes = ar.changes.map(id => renum.get(id)).sort((x, y) => x - y);

  await s.pause();
  // ---- layer changes ----
  const layerChanges = compareLayers(srcA.drawing, srcB.drawing, placeA, placeB);

  // ---- what to draw ----
  prog(0.96, 'Getting the drawing ready');
  const draw = await runSliced(drawListsG(vA, vB, mA, mB, pA, pB, M, P, viewsA, viewsB, placeA, placeB, vpChanges, s), s, cancel);
  const nSame = [...placeB.keys()].filter(pc => pc.match).length;
  const nA = [...placeA.keys()].filter(pc => !pc.match).length, nB = [...placeB.keys()].filter(pc => !pc.match).length;
  const units = (srcB.doc.units && srcB.doc.units.name) || '';
  const tolText = fmtTol(M.tol) + (units && units !== 'unitless' ? ' ' + units : ' drawing units');
  prog(1, 'Done');
  return {
    kind, frame: { w: frame.w, h: frame.h },
    names: { a: srcA.name, b: srcB.name, sheetA: srcA.doc.sheets[ia].name, sheetB: srcB.doc.sheets[ib].name },
    sheets: { a: ia, b: ib },
    tolerance: { model: M.tol, paper: P ? P.tol : null, relative: REL_TOL, text: tolText, paperText: P ? fmtTol(P.tol) + ' mm' : null, units },
    hiddenLayers: hidden,
    // Rev A's sheet moved by this much (mm, right and up) to line up with Rev B, or null (compared as printed)
    shift: P && P.shift ? { dx: P.shift.dx, dy: P.shift.dy } : null,
    changes: list, areas, layerChanges,
    counts: { changes: list.length, areas: areas.length, changed: list.filter(c => c.kind === 'changed').length, removed: list.filter(c => c.kind === 'removed').length, added: list.filter(c => c.kind === 'added').length, layers: layerChanges.length, samePieces: nSame, onlyAPieces: nA, onlyBPieces: nB },
    ms: Math.round(now() - t0),
    draw,
  };
}

// In each area, an object only in A and one only in B of the same kind on the same layer (and the same block) become
// one changed object, nearest first. Large groups are paired among near neighbours in x (bounded work).
function* pairInAreas(groups, changes, drop, mergedInto, slice) {
  const areaOf = new Map();
  groups.forEach((g, k) => { for (const r of g.refs) { const l = areaOf.get(r); if (!l) areaOf.set(r, [k]); else if (!l.includes(k)) l.push(k); } });
  const kindKey = (c) => c.space + '|' + c.type + '|' + c.layer.toLowerCase() + '|' + (c.name || '');
  const cx = (b) => (b[0] + b[2]) / 2, cy = (b) => (b[1] + b[3]) / 2;
  const only = (r) => (areaOf.get(r) || []).length === 1;
  for (const g of groups) {
    if (slice.due()) yield 0.5;
    const by = new Map();
    for (const r of new Set(g.refs)) {
      const ch = changes[r];
      if ((ch.kind !== 'removed' && ch.kind !== 'added') || !only(r)) continue;
      const k = kindKey(ch.a || ch.b);
      let e = by.get(k);
      if (!e) { e = { rem: [], add: [] }; by.set(k, e); }
      (ch.kind === 'removed' ? e.rem : e.add).push(r);
    }
    for (const { rem, add } of by.values()) {
      if (!rem.length || !add.length) continue;
      if (slice.due()) yield 0.5;
      const pairs = [];
      const pt = (r) => { const b = (changes[r].a || changes[r].b).box; return [cx(b), cy(b)]; };
      const P = new Map([...rem, ...add].map(r => [r, pt(r)]));
      const d = (r, q) => { const a = P.get(r), b = P.get(q); return Math.hypot(a[0] - b[0], a[1] - b[1]); };
      if (rem.length * add.length <= 40000) { for (const r of rem) for (const q of add) pairs.push([d(r, q), r, q]); }
      else {
        // sorted by x: each removed object is paired among the 32 added objects nearest to it in x
        const sa = add.slice().sort((x, y) => P.get(x)[0] - P.get(y)[0]);
        const xs = sa.map(q => P.get(q)[0]);
        for (const r of rem) {
          const x = P.get(r)[0];
          let lo = 0, hi = xs.length;
          while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m] < x) lo = m + 1; else hi = m; }
          for (let j = Math.max(0, lo - 16); j < Math.min(sa.length, lo + 16); j++) pairs.push([d(r, sa[j]), r, sa[j]]);
        }
        if (slice.due()) yield 0.5;
      }
      pairs.sort((x, y) => x[0] - y[0]);
      for (const [, r, q] of pairs) {
        if (drop.has(r) || drop.has(q) || changes[r].kind !== 'removed' || changes[q].kind !== 'added') continue;
        changes[r] = { kind: 'changed', a: changes[r].a, b: changes[q].b };
        drop.add(q); mergedInto.set(q, r);
      }
    }
  }
}

// Plain description of one change.
function describe(ch, i) {
  const c = ch.b || ch.a;
  const words = kindWords(c.type, c.name);
  const tA = ch.a ? textOf(ch.a) : '', tB = ch.b ? textOf(ch.b) : '';
  let what;
  if (ch.kind === 'changed') what = (tA && tB && tA !== tB) ? 'Changed ' + words + ': "' + clip(tA) + '" is now "' + clip(tB) + '"' : 'Changed ' + words + ' (moved, resized or redrawn)';
  else if (ch.kind === 'removed') what = 'Only in Rev A: ' + words + (tA ? ' "' + clip(tA) + '"' : '');
  else what = 'Only in Rev B: ' + words + (tB ? ' "' + clip(tB) + '"' : '');
  const box = ch.a && ch.b ? union(ch.a.box, ch.b.box) : c.box.slice();
  return { id: i, kind: ch.kind, type: c.type, words, what, layer: c.layer, space: c.space, textA: tA || null, textB: tB || null, handleA: ch.a ? ch.a.handle : null, handleB: ch.b ? ch.b.handle : null, box, areas: [] };
}
const clip = (s) => (s.length > 60 ? s.slice(0, 57) + '...' : s);
function textOf(c) {
  if (!/^(TEXT|MTEXT|ATTRIB|DIMENSION|INSERT|MULTILEADER|ACAD_TABLE|TABLE)$/.test(c.type)) return '';
  const parts = [];
  for (const pc of c.pieces) { const t = pieceText(pc); if (t) parts.push(t); }
  return parts.join(' ').trim();
}

// Viewports (views of the model on a layout): the same when their frame, view and frozen layers are the same.
function compareViewports(viewsA, viewsB, tol) {
  const sig = (v) => {
    const e = v.vp, ent = e.entity || {};
    // the frame where it prints (sheet mm) and what it shows (model units)
    const nums = [...v.rect, e.viewCenter[0], e.viewCenter[1], e.viewHeight || e.h, ...e.target];
    const tok = [e.dir.map(x => +x.toPrecision(9)).join(','), +(+e.twist || 0).toPrecision(9), [...(e.frozen || [])].map(x => x.toLowerCase()).sort().join(','), String(ent.layer || '0').toLowerCase(), ent.isVisible === false ? 'off' : 'on', e.clipHandle ? 'clip' : ''].join('|');
    return { tok, nums };
  };
  const A = viewsA.filter(v => v.vp).map(v => ({ v, ...sig(v) })), B = viewsB.filter(v => v.vp).map(v => ({ v, ...sig(v) }));
  const used = new Set();
  const sameB = new Set();
  const out = { a: [], b: [], sameB };
  for (const b of B) {
    const a = A.find(x => !used.has(x) && x.tok === b.tok && x.nums.length === b.nums.length && x.nums.every((n, k) => Math.abs(n - b.nums[k]) <= tol));
    if (a) { used.add(a); sameB.add(b.v); continue; }
  }
  const obj = (side, v) => { const ent = v.vp.entity || {}; return { side, top: ent, space: 'paper', type: 'VIEWPORT', name: null, handle: ent.handle != null ? String(ent.handle).toUpperCase() : null, layer: String(ent.layer || '0'), pieces: [], boxes: [v.rect.slice()], box: v.rect.slice(), viewport: v }; };
  for (const a of A) if (!used.has(a)) out.a.push(obj('a', a.v));
  for (const b of B) if (!sameB.has(b.v)) out.b.push(obj('b', b.v));
  return out;
}

// Changes made to layers themselves, for layers that hold objects shown on the compared sheet.
function compareLayers(dA, dB, placeA, placeB) {
  // objects on each layer shown on the sheet: Rev B's count (Rev A's for a layer with nothing left in Rev B)
  const cnt = (m) => { const u = new Map(); for (const pc of m.keys()) { const k = pc.layer.toLowerCase(); u.set(k, (u.get(k) || 0) + 1); } return u; };
  const uA = cnt(placeA), uB = cnt(placeB);
  const used = new Map([...uA, ...uB]);
  const fA = layerFinder(dA), fB = layerFinder(dB);
  const out = [];
  const lowerA = new Map([...dA.layers.keys()].map(n => [String(n).toLowerCase(), n])), lowerB = new Map([...dB.layers.keys()].map(n => [String(n).toLowerCase(), n]));
  for (const [k, nameB] of lowerB) {
    if (!lowerA.has(k) || !used.has(k)) continue;
    const LA = fA(lowerA.get(k)), LB = fB(nameB);
    const diffs = [];
    const ra = layerRgbOf(LA), rb = layerRgbOf(LB);
    if (ra.join() !== rb.join()) diffs.push({ what: 'colour', from: colourWords(LA), to: colourWords(LB) });
    const lta = String(LA.lineType || 'Continuous'), ltb = String(LB.lineType || 'Continuous');
    if (lta.toLowerCase() !== ltb.toLowerCase()) diffs.push({ what: 'linetype', from: lta, to: ltb });
    if ((lwOf(LA.lineweight) ?? -1) !== (lwOf(LB.lineweight) ?? -1)) diffs.push({ what: 'lineweight', from: lwWords(LA), to: lwWords(LB) });
    if (!!LA.off !== !!LB.off) diffs.push({ what: 'shown', from: LA.off ? 'off' : 'on', to: LB.off ? 'off' : 'on' });
    if (!!LA.frozen !== !!LB.frozen) diffs.push({ what: 'frozen', from: LA.frozen ? 'frozen' : 'not frozen', to: LB.frozen ? 'frozen' : 'not frozen' });
    const pa = LA.plotFlag === 0 || LA.plotFlag === false, pb = LB.plotFlag === 0 || LB.plotFlag === false;
    if (pa !== pb) diffs.push({ what: 'printed', from: pa ? 'not printed' : 'printed', to: pb ? 'not printed' : 'printed' });
    for (const d of diffs) out.push({ layer: nameB, ...d, text: layerChangeText(d), objects: used.get(k) });
  }
  return out.sort((x, y) => x.layer.localeCompare(y.layer));
}
// A layer change in plain words, each word once: "colour 253 is now light grey (9)", "no longer frozen".
export function layerChangeText(d) {
  const named = (v) => /^colour |^RGB /.test(v) ? v.replace(/^RGB /, 'colour RGB ') : 'colour ' + v;
  if (d.what === 'colour') return named(d.from) + ' is now ' + d.to;
  if (d.what === 'linetype') return 'line type ' + d.from + ' is now ' + d.to;
  if (d.what === 'lineweight') return (d.from === 'default' ? 'the default line weight' : 'line weight ' + d.from) + ' is now ' + (d.to === 'default' ? 'the default' : d.to);
  if (d.what === 'shown') return 'now switched ' + d.to;
  if (d.what === 'frozen') return d.to === 'frozen' ? 'now frozen' : 'no longer frozen';
  if (d.what === 'printed') return d.to === 'printed' ? 'now printed' : 'now set not to print';
  return d.from + ' is now ' + d.to;
}

// ---------- what to draw ----------
// Lists of primitives per colour, each with the view it is drawn through: grey (the same, from Rev B), green (only in
// Rev A), red (only in Rev B). Wipeouts (white masks) are left out so nothing hides a change.
function* drawListsG(vA, vB, mA, mB, pA, pB, M, P, viewsA, viewsB, placeA, placeB, vpc, slice) {
  function* pick(prims, by, places, want) {
    const out = [];
    for (let i = 0; i < prims.length; i++) {
      if ((i & 1023) === 1023 && slice.due()) yield 0.5;
      const p = prims[i];
      if (p.t === 'face' || (p.color && p.color.bg)) continue;
      const pc = by.get(p);
      if (!pc || !places.has(pc)) continue;
      if (want === 'same' ? pc.match : !pc.match) out.push(p);
    }
    return out;
  }
  const passes = { same: [], a: [], b: [], frames: [] };
  const add = (cat, drawing, prims, w, clipOps) => { if (prims.length) passes[cat].push({ drawing, prims, vt: w.vt, clipRect: w.clipRect, dashScale: w.dashScale, visualStyle: w.visualStyle, frozen: w.frozen, clipOps, isVp: !!w.vp }); };
  const vpClip = (w, paper, views) => {
    if (!w.vp || !w.vp.clipHandle || !paper) return null;
    const cp = paper.find(p => p.handle && String(p.handle).toUpperCase() === String(w.vp.clipHandle).toUpperCase() && p.t === 'path');
    const pv = views.find(x => x.space === 'paper');
    return cp && pv ? opsTo2D(cp.d, projector(pv.vt)) : null;
  };
  for (const w of viewsB) {
    if (w.space === 'model') { const c = vpClip(w, pB, viewsB); add('same', vB.drawing, yield* pick(mB, M.PB.byPrim, placeB, 'same'), w, c); add('b', vB.drawing, yield* pick(mB, M.PB.byPrim, placeB, 'only'), w, c); }
    else { add('same', vB.drawing, yield* pick(pB, P.QB.byPrim, placeB, 'same'), w, null); add('b', vB.drawing, yield* pick(pB, P.QB.byPrim, placeB, 'only'), w, null); }
  }
  for (const w of viewsA) {
    if (w.space === 'model') add('a', vA.drawing, yield* pick(mA, M.PA.byPrim, placeA, 'only'), w, vpClip(w, pA, viewsA));
    else add('a', vA.drawing, yield* pick(pA, P.QA.byPrim, placeA, 'only'), w, null);
  }
  // viewport frames: grey when the same, green and red when changed
  for (const w of viewsB) if (w.vp) passes.frames.push({ cat: vpc.sameB.has(w) ? 'same' : 'b', rect: w.rect, clipOps: vpClip(w, pB, viewsB) });
  for (const c of vpc.a) passes.frames.push({ cat: 'a', rect: c.viewport.rect, clipOps: vpClip(c.viewport, pA, viewsA) });
  return passes;
}
