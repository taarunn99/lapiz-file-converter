// Compare exact geometry (src/core/query/entgeom.js) with AutoCAD's own property dumps (LibreDWG test-data *.txt,
// ActiveX properties printed to 6 significant digits).
import fs from 'fs'; import path from 'path';
import * as E from '../src/engine.js';
import { readDb } from '../src/core/dwgread.js';
import { entityGeometry } from '../src/core/query/entgeom.js';
const ID = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const root = '/home/claude/samples/lr/test/test-data';
await E.initEngine();
const files = fs.readdirSync(root).filter(d => fs.statSync(path.join(root, d)).isDirectory()).flatMap(d => fs.readdirSync(path.join(root, d)).filter(f => f.endsWith('.txt')).map(f => path.join(root, d, f)));
let cmp = 0, bad = 0, skipped = 0;
const PROPS = { 'Length': ['length'], 'ArcLength': ['length'], 'Area': ['area'], 'Circumference': ['length'], 'Radius': ['radius'], 'Diameter': ['diameter'], 'TotalAngle': ['totalAngleDeg', Math.PI / 180], 'MajorRadius': ['majorRadius'], 'MinorRadius': ['minorRadius'], 'Measurement': ['measured'] };
const sig6 = (a, b) => { if (b === 0) return Math.abs(a) < 5e-7; const s = Math.pow(10, Math.floor(Math.log10(Math.abs(b))) - 5); return Math.abs(a - b) <= 0.5 * s * 1.0001; };
const notes = [];
for (const txt of files) {
  const dwg = txt.replace(/\.txt$/, '.dwg');
  if (!fs.existsSync(dwg)) continue;
  const { db } = readDb(new Uint8Array(fs.readFileSync(dwg)), path.basename(dwg));
  const all = new Map();
  for (const e of db.entities) all.set(String(e.handle).toUpperCase(), e);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) all.set(String(e.handle).toUpperCase(), e);
  const blocks = fs.readFileSync(txt, 'latin1').replace(/\r/g, '').split(/^#<VLA-OBJECT /m).slice(1);
  for (const blk of blocks) {
    const name = (blk.match(/ObjectName \(RO\) = "(\w+)"/) || [])[1];
    const h = (blk.match(/Handle \(RO\) = "(\w+)"/) || [])[1];
    if (!h) continue;
    const e = all.get(h.toUpperCase());
    for (const m of blk.matchAll(/^;\s+(\w+)( \(RO\))? = (-?[\d.]+(?:e[-+]?\d+)?)\s*$/gm)) {
      const key = m[1], val = +m[3];
      if (!PROPS[key]) continue;
      if (!e) { skipped++; notes.push(`${path.relative(root, txt)} ${name} ${h}: entity not read`); continue; }
      const g = entityGeometry(e, ID);
      const [f, k] = PROPS[key];
      let ours = g.geom[f];
      if (ours == null && key === 'Measurement') ours = g.geom.measured;
      if (ours == null) { skipped++; notes.push(`${path.relative(root, txt)} ${name} ${h} ${key}=${val}: not computed (${e.type})`); continue; }
      if (k) ours *= k;
      if (key === 'Measurement' && /Angular/.test(name)) { /* radians */ }
      cmp++;
      const ok = sig6(ours, val);
      if (!ok) { bad++; notes.push(`MISMATCH ${path.relative(root, txt)} ${name} ${h} ${key}: AutoCAD ${val} ours ${ours}`); }
      else if (process.env.V) console.log('ok', path.relative(root, txt), name, key, val, ours);
    }
  }
}
console.log(notes.join('\n'));
console.log(`compared ${cmp}, mismatches ${bad}, not compared ${skipped}`);
