// node test/bench_open.mjs file.dwg : open time and first canvas draw (1600 px wide) of the first layout or model
import { initEngine, openDrawing, renderSheetToCanvas, sheetSize } from '../src/engine.js';
import fs from 'fs'; import path from 'path';
import { createCanvas } from '@napi-rs/canvas';
await initEngine();
const file = process.argv[2];
const t0 = performance.now();
const doc = await openDrawing(fs.readFileSync(file), path.basename(file));
const t1 = performance.now();
const idx = (doc.sheets.find(s => s.kind === 'layout') || doc.sheets[0]).index;
const [w, h] = sheetSize(doc, idx);
const k = 1600 / w;
const c = createCanvas(1600, Math.max(1, Math.round(h * k)));
let t2 = performance.now();
renderSheetToCanvas(doc, idx, c, { pxPerMM: k });
const t3 = performance.now();
renderSheetToCanvas(doc, idx, c, { pxPerMM: k * 3, offsetX: -800, offsetY: -400 });
const t4 = performance.now();
console.log(JSON.stringify({ file: path.basename(file), open: Math.round(t1 - t0), firstDraw: Math.round(t3 - t2), zoomDraw: Math.round(t4 - t3), sheets: doc.sheets.length, timings: doc.timings || null, heapMB: Math.round(process.memoryUsage().heapUsed / 1e6) }));
