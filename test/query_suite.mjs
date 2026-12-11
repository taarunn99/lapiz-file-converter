// Hand-written DXF suite (test/qdxf/gen.py) with analytic answers: measuring, areas, snaps, sheets and viewports.
import fs from 'fs';
import * as E from '../src/engine.js';
import * as C from '../src/core/query/curves.js';
const dir = new URL('./qdxf/', import.meta.url).pathname;
const X = JSON.parse(fs.readFileSync(dir + 'expected.json', 'utf8'));
await E.initEngine();
let pass = 0, fail = 0; const out = [];
const rel = (a, b) => Math.abs(a - b) / Math.max(1e-300, Math.abs(b));
const check = (name, ours, want, tolRel = 1e-12, absTol = 1e-9) => {
  const ok = want === null ? ours === null || ours === undefined : (typeof ours === 'number' && (rel(ours, want) <= tolRel || Math.abs(ours - want) <= absTol));
  if (ok) pass++; else fail++;
  out.push(`${ok ? 'PASS' : 'FAIL'} ${name}: ours ${ours} expected ${want}${ok || want === null ? '' : ' rel ' + rel(ours, want).toExponential(2)}`);
};
const doc = await E.openDrawing(fs.readFileSync(dir + 'suite.dxf'), 'suite.dxf');
const ix = await E.getQueryIndex(doc, 0);
const S = (x, y) => E.worldToSheet(doc, 0, x, y, 0, null);
const at = (x, y) => { const s = S(x, y); const h = ix.hitTest(s.xmm, s.ymm, 0.05); return h.length ? ix.info(h[0].id) : null; };
const G = (name, x, y, fields) => { const i = at(x, y); if (!i) { fail++; out.push(`FAIL ${name}: nothing hit`); return; } for (const [k, f] of Object.entries(fields)) check(`${name}.${f}`, i.geom[f], X[name][k], k === 'length' || k === 'perimeter' ? 1e-11 : 1e-12); return i; };
G('line', 3, 4, { length: 'length' });
G('rect', 5000, 0, { area: 'area', perimeter: 'perimeter' });
G('half', 20000, 0, { area: 'area', perimeter: 'perimeter' });
G('open', 32000, 0, { area: 'area', length: 'length', perimeter: 'perimeter' });
G('eight', 40000, 0, { area: 'area' });
G('circle', 50600, 0, { area: 'area', length: 'length', diameter: 'diameter' });
G('arc', 60100, 0, { length: 'length', area: 'area' });
const el = G('ellipse', 73000, 0, { area: 'area', length: 'length' });
if (el) out.push(`  ellipse perimeter error bound reported: ${el.err} (relative ${(el.err / el.geom.length).toExponential(2)}), exact:${el.exact}`);
G('ellarc', 83000, 0, { length: 'length', area: 'area' });
G('spline1', 90000, 0, { length: 'length' });
G('spline2', 91000, 0, { length: 'length', area: 'area' });
const area = (name, x, y, f = 'area') => { const s = S(x, y); const a = ix.areaAt(s.xmm, s.ymm); check(`areaAt ${name}`, a ? a.area : null, X[name][f]); if (a && X[name].perimeter) check(`areaAt ${name} perimeter`, a.perimeter, X[name].perimeter, 1e-12); return a; };
area('hatch', 101000, 1000);
area('hatchE', 120000, 700);
area('rect', 1000, 1000);
area('circle', 50000, 100);
const sol = area('solid', 180050, 25); out.push('  solid note: ' + (sol && sol.note));
G('ins', X.ins_corner[0], X.ins_corner[1], { area: 'area', perimeter: 'perimeter' });
G('nested', 140000, 0, { area: 'area', perimeter: 'perimeter' });
G('stretch', 150200, 0, { area: 'area', length: 'length' });
G('mirror', 170000, 100, { length: 'length' });
{ const i = at(170000, 100); if (i) { check('mirror.start.x', i.geom.start[0], X.mirror.start[0]); check('mirror.start.y', i.geom.start[1], X.mirror.start[1]); check('mirror.end.x', i.geom.end[0], X.mirror.end[0]); check('mirror.end.y', i.geom.end[1], X.mirror.end[1], 1e-12, 1e-9); } }
// MINSERT: 6 squares of area 1e6 with block path SQ
{
  let n = 0; for (let id = 0; id < ix.n; id++) { const i = ix.info(id); if (i.blockPath.length === 1 && i.blockPath[0].name === 'SQ' && i.insert && i.geom.area != null && Math.abs(i.geom.area - 1e6) < 1e-6 && i.geom.vertices[0][0] >= 160000 && i.geom.vertices[0][0] < 165000) n++; }
  check('minsert.count', n, X.minsert.count);
}
// snaps: exact analytic points (1e-9)
const snap = (name, x, y, modes, want, from) => {
  const s = S(x, y); const r = ix.snap(s.xmm, s.ymm, 0.5, { modes, from });
  if (!r) { fail++; out.push(`FAIL snap ${name}: no snap`); return; }
  const d = Math.hypot(r.world.x - want[0], r.world.y - want[1], r.world.z - (want[2] || 0));
  const ok = d <= 1e-9 * Math.max(1, Math.hypot(want[0], want[1]));
  if (ok) pass++; else fail++;
  out.push(`${ok ? 'PASS' : 'FAIL'} snap ${name} ${r.kind} exact:${r.exact}: ours (${r.world.x}, ${r.world.y}, ${r.world.z}) expected (${want}) dist ${d.toExponential(2)}`);
  return r;
};
snap('endpoint block corner', X.ins_corner[0] + 3, X.ins_corner[1] + 3, ['endpoint'], X.ins_corner);
snap('endpoint MINSERT cell r1 c2', X.minsert.corner_r1c2[0] + 2, X.minsert.corner_r1c2[1] - 2, ['endpoint'], X.minsert.corner_r1c2);
snap('center OCS circle', -100, 0, ['center'], X.ocs.center);
snap('center from edge', -150, 0, ['center'], X.ocs.center);
snap('node point', 190000 + 2, 1, ['node'], X.point);
snap('insertion text', 191000 + 1, 1, ['insertion'], X.text);
snap('insertion block', 130000 + 3, 2, ['insertion'], [130000, 0]);
snap('intersection line/line', X.x_ll[0] + 0.1, X.x_ll[1], ['intersection'], X.x_ll);
snap('intersection line/circle', X.x_lc[0], X.x_lc[1] + 3, ['intersection'], X.x_lc);
snap('intersection circle/circle', X.x_cc[0] + 2, X.x_cc[1], ['intersection'], X.x_cc);
snap('intersection line/ellipse', X.x_le[0] + 3, X.x_le[1] - 2, ['intersection'], X.x_le);
snap('midpoint line', 5000 + 3, 2, ['midpoint'], [5000, 0]);
snap('quadrant circle', 50000 + 3, 600, ['quadrant'], [50000, 600]);
snap('perpendicular', 3000 + 2, 3, ['perpendicular'], [3000, 0], { world: { x: 3000, y: -3000, z: 0 }, space: 'model', viewportId: null });
{ const s = S(50000 + 430, 430); const r = ix.snap(s.xmm, s.ymm, 0.5, { modes: ['nearest'] }); const d = r ? Math.hypot(r.world.x - 50000, r.world.y) : NaN; check('nearest on circle |p-c|', d, 600, 1e-14); out.push('  nearest exact flag: ' + (r && r.exact)); }
// measuring
{ const a = ix.snap(S(0, 0).xmm, S(0, 0).ymm, 0.3, { modes: ['endpoint'] }), b = ix.snap(S(10000, 5000).xmm, S(10000, 5000).ymm, 0.3, { modes: ['endpoint'] });
  const m = E.measureDistance(a, b); check('measureDistance diagonal', m.value, Math.hypot(10000, 5000)); out.push(`  measureDistance exact:${m.exact} units:${m.units} warning:${m.warning}`);
  const c = ix.snap(S(10000, 0).xmm, S(10000, 0).ymm, 0.3, { modes: ['endpoint'] }), d = ix.snap(S(0, 5000).xmm, S(0, 5000).ymm, 0.3, { modes: ['endpoint'] });
  const p = E.measurePolygon([a, c, b, d]); check('measurePolygon area', p.area, 5e7); check('measurePolygon perimeter', p.perimeter, 30000);
  const p3 = E.measurePolygon([a, c, b]); check('measurePolygon picked 3 points perimeter (closing line counted)', p3.perimeter, 10000 + 5000 + Math.hypot(10000, 5000)); }
// curves level: rational quadratic quarter circle (DXF import does not carry spline weights), ellipse perimeter bound
{ const q = C.makeNurbs(2, [0, 0, 0, 1, 1, 1], [[1, 0, 0], [1, 1, 0], [0, 1, 0]], [1, Math.SQRT1_2, 1]);
  const L = C.curveLength(q); check('rational NURBS quarter circle length', L.value, X.splineR.length, 1e-12); out.push(`  bound ${L.err.toExponential(2)}`);
  check('rational NURBS quarter circle area (closed by chord)', C.chainArea([q]).value, X.splineR.area, 1e-12);
  for (const ratio of [0.999, 0.5, 0.1, 0.01, 0.001]) { const c = { k: 'A', c: [0, 0, 0], u: [1, 0, 0], v: [0, ratio, 0], t0: 0, t1: 2 * Math.PI }; const L2 = C.curveLength(c); out.push(`  ellipse ratio ${ratio}: length ${L2.value} bound/length ${(L2.err / L2.value).toExponential(2)}`); if (L2.err / L2.value < 1e-9) pass++; else { fail++; out.push('FAIL bound'); } }
}
// ---- layout: viewport 1:50 twisted 30 degrees ----
{
  const d2 = await E.openDrawing(fs.readFileSync(dir + 'layout.dxf'), 'layout.dxf');
  const li = d2.sheets.findIndex(s => s.kind === 'layout');
  const info = E.getSheetInfo(d2, li);
  const vp = info.viewports[0];
  out.push(`  layout viewport: ${vp.scaleText} ratio ${vp.ratio} standard ${vp.standard} twist ${vp.twistRad}`);
  check('viewport ratio', vp.ratio, X.layout.scale); check('viewport twist', vp.twistRad, Math.PI / 6);
  const w = E.worldToSheet(d2, li, 10000, 5000, 0, vp.id);
  check('worldToSheet corner x (AutoCAD twist convention)', w.xmm, X.layout.corner_paper[0], 1e-12, 1e-9); check('worldToSheet corner y', w.ymm, X.layout.corner_paper[1], 1e-12, 1e-9);
  const back = E.sheetToWorld(d2, li, w.xmm, w.ymm); check('sheetToWorld back x', back.x, 10000, 1e-12, 1e-8); check('sheetToWorld back y', back.y, 5000, 1e-12, 1e-8);
  const ix2 = await E.getQueryIndex(d2, li);
  const sa = ix2.snap(w.xmm + 0.4, w.ymm - 0.3, 1, { modes: ['endpoint'] });
  check('snap through twisted viewport x', sa && sa.world.x, 10000, 0, 1e-9); check('snap through twisted viewport y', sa && sa.world.y, 5000, 0, 1e-9);
  const o = E.worldToSheet(d2, li, 0, 5000, 0, vp.id);
  const sb = ix2.snap(o.xmm - 0.4, o.ymm + 0.2, 1, { modes: ['endpoint'] });
  const m = E.measureDistance(sa, sb) || {}; check('distance through viewport (model units)', m.value, X.layout.side, 1e-13); out.push(`  space ${m.space} units ${m.units} warning ${m.warning}`);
  const fa = E.sheetToWorld(d2, li, w.xmm, w.ymm), fb = E.sheetToWorld(d2, li, o.xmm, o.ymm);
  const mf = E.measureDistance(fa, fb); check('free clicks in one view measure the model (approximate)', mf.value, X.layout.side, 1e-12, 1e-6); check('free clicks marked approximate', mf.exact === false && /approximate/.test(mf.warning || '') ? 1 : 0, 1, 0);
  const ff = ix2.freePoint(w.xmm, w.ymm); check('freePoint equals sheetToWorld (one view)', ff.x, fa.x, 0, 1e-12); out.push(`  free: space ${mf.space} units ${mf.units} warning: ${mf.warning}`);
  const ar = ix2.areaAt((w.xmm + o.xmm) / 2 - 3, (w.ymm + o.ymm) / 2 - 3); out.push('  areaAt through viewport: ' + JSON.stringify(ar));
  check('areaAt through viewport', ar && ar.area, 5e7);
}
console.log(out.join('\n'));
console.log(`PASS ${pass} FAIL ${fail}`);
