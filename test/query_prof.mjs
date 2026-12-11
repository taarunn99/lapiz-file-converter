import fs from 'fs';
import * as E from '../src/engine.js';
const f = process.argv[2];
await E.initEngine();
const doc = await E.openDrawing(fs.readFileSync(f), f.split('/').pop());
global.gc && global.gc();
const m0 = process.memoryUsage().heapUsed;
const idx = +(process.argv[3] ?? doc.activeSheet);
const t1 = Date.now();
const ix = await E.getQueryIndex(doc, idx);
global.gc && global.gc();
console.log('index ms', Date.now() - t1, 'objects', ix.n, 'heap before MB', (m0 / 1048576).toFixed(0), 'after', (process.memoryUsage().heapUsed / 1048576).toFixed(0));
const si = E.getSheetInfo(doc, idx);
let rnd = 1; const R = () => (rnd = (rnd * 16807) % 2147483647) / 2147483647;
const P = []; for (let k = 0; k < 300; k++) P.push([R() * si.paper.w, R() * si.paper.h]);
for (const op of ['hitTest', 'snap', 'areaAt']) {
  const t = Date.now(); let worst = 0, wp = null, c = 0;
  for (const [x, y] of P) { if (++c % 50 === 0) console.log(op, c, Date.now() - t); const a = Date.now(); op === 'areaAt' ? ix.areaAt(x, y) : ix[op](x, y, 2); const d = Date.now() - a; if (d > worst) { worst = d; wp = [x, y]; } }
  console.log(op, 'avg ms', ((Date.now() - t) / P.length).toFixed(2), 'worst', worst, wp && wp.map(v => v.toFixed(1)).join(','), 'cands', wp && ix.candidates(wp[0] - 2, wp[1] - 2, wp[0] + 2, wp[1] + 2).length);
}
