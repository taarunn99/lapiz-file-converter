import fs from 'fs';
import * as E from '../src/engine.js';
import * as C from '../src/core/query/curves.js';
const f = process.argv[2];
await E.initEngine();
const doc = await E.openDrawing(fs.readFileSync(f), f.split('/').pop());
const idx = +(process.argv[3]);
const x = +process.argv[4], y = +process.argv[5];
const ix = await E.getQueryIndex(doc, idx);
const ids = ix.candidates(x - 2, y - 2, x + 2, y + 2);
let tot = 0;
for (const id of ids) { const t = Date.now(); const G = ix.geom(id); const d = Date.now() - t; tot += d; if (d > 20) console.log('geom', id, G.ent && G.ent.type, G.curves.length, d); }
console.log('geom total', tot);
const near = [];
for (const id of ids) { const G = ix.geom(id); for (const cu of G.curves) { const t = Date.now(); const L = cu.c2.k === 'L' ? 0 : C.curveLength(cu.c3); const d = Date.now() - t; if (d > 20) console.log('len', id, G.ent.type, cu.c3.k, d, cu.c3.k === 'N' ? [cu.c3.p, cu.c3.P.length, cu.c3.U.length] : ''); } }
const t = Date.now(); const s = ix.snap(x, y, 2); console.log('snap', Date.now() - t, JSON.stringify(s));
