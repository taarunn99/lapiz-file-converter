import fs from 'fs';
import * as E from '../src/engine.js';
const f = process.argv[2];
await E.initEngine();
const t0 = Date.now();
const doc = await E.openDrawing(fs.readFileSync(f), f.split('/').pop());
console.log('open ms', Date.now() - t0, 'units', JSON.stringify(doc.units), 'sheets', doc.sheets.map(s => s.name).join('|'));
for (const s of doc.sheets) {
  const si = E.getSheetInfo(doc, s.index);
  console.log('sheet', s.index, s.name, si.kind, JSON.stringify(si.paper), si.viewports.map(v => `vp${v.id} ${v.handle} ${v.scaleText} upm=${v.unitsPerMM.toFixed(6)} tw=${v.twistRad.toFixed(4)} rect=${[v.rect.x0, v.rect.y0, v.rect.x1, v.rect.y1].map(x => x.toFixed(1))} clip=${v.clip ? v.clip.length : 0}`).join('\n   '));
}
const idx = +(process.argv[3] ?? doc.activeSheet);
const t1 = Date.now();
let ticks = 0;
const ix = await E.getQueryIndex(doc, idx, { onProgress: () => ticks++ });
console.log('index ms', Date.now() - t1, 'objects', ix.n, 'ticks', ticks, 'big', ix.big.length, 'grid', ix.gx);
const si = E.getSheetInfo(doc, idx);
// probe: center of the first viewport or sheet
let hits = 0, snaps = 0, kinds = {};
const t2 = Date.now();
for (let k = 0; k < 400; k++) {
  const x = Math.random() * si.paper.w, y = Math.random() * si.paper.h;
  const h = ix.hitTest(x, y, 2);
  if (h.length) { hits++; const inf = ix.info(h[0].id); ix.outline(h[0].id); if (k < 4) console.log(JSON.stringify(inf).slice(0, 400)); }
  const sn = ix.snap(x, y, 2);
  if (sn) { snaps++; kinds[sn.kind] = (kinds[sn.kind] || 0) + 1; const w = E.worldToSheet(doc, idx, sn.world.x, sn.world.y, sn.world.z, sn.viewportId); if (Math.hypot(w.xmm - sn.xmm, w.ymm - sn.ymm) > 1e-6) console.log('roundtrip!', sn, w); }
  const a = ix.areaAt(x, y);
  if (a && k < 50) console.log('area', JSON.stringify(a));
  const sw = E.sheetToWorld(doc, idx, x, y);
  const back = E.worldToSheet(doc, idx, sw.x, sw.y, sw.z, sw.viewportId);
  if (Math.hypot(back.xmm - x, back.ymm - y) > 1e-6) console.log('s2w roundtrip!', x, y, sw, back);
}
console.log('queries ms', Date.now() - t2, 'hits', hits, 'snaps', snaps, JSON.stringify(kinds), 'mem MB', (process.memoryUsage().heapUsed / 1048576).toFixed(0));
