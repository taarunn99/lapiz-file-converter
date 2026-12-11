// Proof: every DIMENSION's measurement from its definition points vs the value AutoCAD stored (DXF 42).
// stdin: file list. Real drawings (R*.dwg) are opened with openDrawing (converted when LibreDWG cannot read them).
import fs from 'fs'; import path from 'path';
import * as E from '../src/engine.js';
import { readDb } from '../src/core/dwgread.js';
import { dimensionMeasure, dimLinearFactor } from '../src/core/query/entgeom.js';
await E.initEngine();
const files = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean);
const stats = {}; const mism = []; let filesWithDims = 0, total = 0, noStored = 0, unread = 0, failed = 0;
for (const f of files) {
  let db;
  try {
    if (/\/real\//.test(f)) db = (await E.openDrawing(fs.readFileSync(f), path.basename(f))).drawing.db;
    else db = readDb(new Uint8Array(fs.readFileSync(f)), path.basename(f)).db;
  } catch (e) { failed++; console.log('READFAIL', f, e.message); continue; }
  const seen = new Set(); let n = 0;
  const ds = new Map(((db.tables.DIMSTYLE || {}).entries || []).map(d => [String(d.name).toLowerCase(), d]));
  const visit = (e) => {
    if (!e || e.type !== 'DIMENSION' || seen.has(e)) return; seen.add(e);
    n++; total++;
    const d = dimensionMeasure(e, null);
    const k = d.kind || ('type' + ((e.dimensionType | 0) & 7));
    const st = stats[k] || (stats[k] = { n: 0, compared: 0, maxAbs: 0, maxRel: 0, over: 0 });
    st.n++;
    if (d.stored == null || !isFinite(d.stored)) { noStored++; return; }
    // 0 or negative: the program that wrote the file stored no measurement (AutoCAD always does)
    if (!(d.stored > 0) && d.value > 1e-9) { noStored++; st.noStored = (st.noStored || 0) + 1; return; }
    if (d.value == null) { unread++; st.unread = (st.unread || 0) + 1; return; }
    const lf = /angular/.test(k) ? 1 : dimLinearFactor(e, ds);
    if (lf !== 1) { st.dimlfac = (st.dimlfac || 0) + 1; d.value *= lf; }
    st.compared++;
    const abs = Math.abs(d.value - d.stored), rel = abs / Math.max(Math.abs(d.stored), 1e-300);
    if (abs > st.maxAbs) st.maxAbs = abs; if (rel > st.maxRel && d.stored !== 0) st.maxRel = rel;
    if (rel > 1e-6 && abs > 1e-9) { st.over++; mism.push(`${path.basename(f)} ${e.handle} ${k} type=${e.dimensionType} stored=${d.stored} ours=${d.value} rel=${rel.toExponential(2)} text=${JSON.stringify(e.text || '')} block=${e.name}`); }
  };
  for (const e of db.entities) visit(e);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) visit(e);
  if (n) filesWithDims++;
}
console.log(JSON.stringify({ files: files.length, failed, filesWithDims, total, noStoredMeasurement: noStored, definitionPointsUnread: unread, compared: total - noStored - unread }));
for (const [k, s] of Object.entries(stats)) console.log(k, JSON.stringify(s));
console.log('mismatches above 1e-6 relative:', mism.length);
console.log(mism.join('\n'));
