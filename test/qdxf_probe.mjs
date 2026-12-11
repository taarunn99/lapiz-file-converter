import fs from 'fs'; import * as E from '../src/engine.js';
await E.initEngine();
const f = process.argv[2];
const doc = await E.openDrawing(fs.readFileSync(f), f.split('/').pop());
console.log('units', JSON.stringify(doc.units), 'sheets', doc.sheets.map(s => s.name + ':' + s.kind).join(','), 'warn', doc.warnings.slice(0, 3));
for (const s of doc.sheets) {
  console.log(JSON.stringify(E.getSheetInfo(doc, s.index)).slice(0, 600));
  const ix = await E.getQueryIndex(doc, s.index);
  for (let id = 0; id < ix.n; id++) { const i = ix.info(id); console.log(id, i.type, i.handle, i.space, i.viewportId, JSON.stringify(i.geom).slice(0, 260), i.note || ''); }
}
