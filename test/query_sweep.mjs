// Robustness and speed of the query engine over many drawings: sheet info for every sheet, the index of the active
// sheet and of one layout, 60 random hit tests / snaps / infos / outlines / areas each. Any exception is a failure.
import fs from 'fs'; import path from 'path';
import * as E from '../src/engine.js';
const files = fs.readFileSync(0, 'utf8').trim().split('\n');
await E.initEngine();
let fails = 0, worstQ = 0, worstQf = '', worstIdx = 0, worstIdxF = '';
for (const f of files) {
  let doc;
  try { doc = await E.openDrawing(fs.readFileSync(f), path.basename(f)); } catch (e) { console.log('OPENFAIL', path.basename(f), e.message); continue; }
  try {
    for (const s of doc.sheets) E.getSheetInfo(doc, s.index);
    const sheets = [doc.activeSheet];
    const lay = doc.sheets.find(s => s.kind === 'layout' && s.index !== doc.activeSheet); if (lay) sheets.push(lay.index);
    for (const idx of sheets) {
      const t0 = Date.now(); let maxGap = 0, last = Date.now();
      const ix = await E.getQueryIndex(doc, idx, { onProgress: () => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; } });
      const ti = Date.now() - t0; if (ti > worstIdx) { worstIdx = ti; worstIdxF = path.basename(f) + ' #' + idx; }
      const si = E.getSheetInfo(doc, idx);
      let rnd = 7; const R = () => (rnd = (rnd * 16807) % 2147483647) / 2147483647;
      let hits = 0, snaps = 0, areas = 0, tq = 0;
      let prev = null;
      for (let k = 0; k < 60; k++) {
        const x = R() * si.paper.w, y = R() * si.paper.h;
        const a = Date.now();
        const h = ix.hitTest(x, y, 1.5);
        if (h.length) { hits++; const inf = ix.info(h[0].id); JSON.stringify(inf); ix.outline(h[0].id); }
        const sn = ix.snap(x, y, 1.5, { from: prev });
        if (sn) { snaps++; if (prev) E.measureDistance(prev, sn); prev = sn; }
        const ar = ix.areaAt(x, y, { budgetMs: +(process.env.QS_BUDGET || 4000) }); if (ar) areas++;
        const w = E.sheetToWorld(doc, idx, x, y); if (w) E.worldToSheet(doc, idx, w.x, w.y, w.z, w.viewportId);
        const d = Date.now() - a; tq += d; if (d > worstQ) { worstQ = d; worstQf = `${path.basename(f)} #${idx} (${x.toFixed(1)},${y.toFixed(1)})`; }
      }
      console.log('OK', path.basename(f), '#' + idx, 'objects', ix.n, 'index ms', ti, 'longest pause ms', maxGap, 'queries ms', tq, 'hits', hits, 'snaps', snaps, 'areas', areas);
    }
  } catch (e) { fails++; console.log('FAIL', path.basename(f), e.message, (e.stack || '').split('\n').slice(1, 3).join(' ')); }
}
console.log(`files ${files.length} failures ${fails} slowest index ${worstIdx} ms (${worstIdxF}) slowest query set ${worstQ} ms (${worstQf})`);
