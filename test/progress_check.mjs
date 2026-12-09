// node test/progress_check.mjs file : prints the progress events of openDrawing and exports (checks monotonic)
import { initEngine, openDrawing, exportPDF, exportPNG } from '../src/engine.js';
import fs from 'fs'; import path from 'path';
await initEngine();
const file = process.argv[2];
let last = -1, bad = 0, n = 0, lastT = performance.now(), maxGap = 0;
const t0 = performance.now();
const on = (p) => {
  n++; const t = performance.now(); maxGap = Math.max(maxGap, t - lastT); lastT = t;
  if (p.fraction < last) bad++; last = p.fraction;
  if (process.env.V) console.log(Math.round(t - t0), p.phase, p.fraction.toFixed(3), String(p));
};
const doc = await openDrawing(fs.readFileSync(file), path.basename(file), { onProgress: on });
console.log('open events', n, 'backwards', bad, 'max gap ms', Math.round(maxGap), 'last', last, 'sheets', doc.sheets.length, 'entities', doc.drawing.db.entities.length);
last = -1; n = 0; bad = 0; maxGap = 0; lastT = performance.now();
const pdf = await exportPDF(doc, { onProgress: on, async: true });
console.log('pdf events', n, 'backwards', bad, 'max gap', Math.round(maxGap), 'bytes', pdf.length);
last = -1; n = 0; bad = 0; maxGap = 0; lastT = performance.now();
const png = await exportPNG(doc, 0, { dpi: 60, onProgress: on, async: true });
console.log('png events', n, 'backwards', bad, 'max gap', Math.round(maxGap), 'bytes', png.bytes.length);
process.exit(0);
