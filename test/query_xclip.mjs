// Block clipping (XCLIP): parts of clipped blocks outside the clip boundary must not be hit or snapped.
// For every object drawn inside a clipped block on a sheet: points on its exact curves inside and outside the clip
// boundary (tested with an independent even-odd test on the boundary path) are hit-tested and snapped.
import fs from 'fs'; import path from 'path';
import * as E from '../src/engine.js';
import { pointAt, range } from '../src/core/query/curves.js';
const f = process.argv[2];
await E.initEngine();
const doc = await E.openDrawing(fs.readFileSync(f), path.basename(f));
let objs = 0, inPts = 0, outPts = 0, inHit = 0, outHit = 0, outSnap = 0;
for (const s of doc.sheets) {
  const ix = await E.getQueryIndex(doc, s.index);
  for (let id = 0; id < ix.n; id++) {
    const prims = ix.primsOf(ix.oView[id]);
    const p0 = prims[ix.oStart[id]];
    if (!p0.clip) continue;
    const G = ix.geom(id), v = G.v;
    if (Math.abs(v.V.z[0] * p0.clip.n[0] + v.V.z[1] * p0.clip.n[1] + v.V.z[2] * p0.clip.n[2]) <= 0.999) continue;
    objs++;
    // independent even-odd test on the clip chain (sheet coordinates through the view transform)
    const inside = (w) => {
      for (let c = p0.clip; c; c = c.parent) {
        const pts = []; const polys = [pts];
        for (let i = 0; i < c.d.length;) { const op = c.d[i]; if (op === 0 || op === 1) { if (op === 0 && pts.length) polys.push([]); polys[polys.length - 1].push(E.worldToSheet(doc, s.index, c.d[i + 1], c.d[i + 2], c.d[i + 3], v.id)); i += 4; } else i += op === 2 ? 10 : 1; }
        const q = E.worldToSheet(doc, s.index, w[0], w[1], w[2], v.id);
        let ins = false;
        for (const P of polys) for (let a = 0, b = P.length - 1; a < P.length; b = a++) { const A = P[a], B = P[b]; if ((A.ymm > q.ymm) !== (B.ymm > q.ymm) && q.xmm < (B.xmm - A.xmm) * (q.ymm - A.ymm) / (B.ymm - A.ymm) + A.xmm) ins = !ins; }
        if (!ins) return false;
      }
      return true;
    };
    for (const cu of G.curves.slice(0, 4)) {
      const [a, b] = range(cu.c3);
      for (const t of [0.13, 0.5, 0.87]) {
        const w = pointAt(cu.c3, a + (b - a) * t);
        const q = E.worldToSheet(doc, s.index, w[0], w[1], w[2], v.id);
        // skip points within 0.05 mm of the clip boundary or outside the viewport
        const ins = inside(w);
        const hit = ix.hitTest(q.xmm, q.ymm, 0.01, { limit: 50 }).some(h => h.id === id);
        if (ins) { inPts++; if (hit) inHit++; }
        else { outPts++; if (hit) outHit++; const sn = ix.snap(q.xmm, q.ymm, 0.01, { modes: ['nearest'] }); if (sn && sn.id === id) outSnap++; }
      }
    }
  }
}
console.log(JSON.stringify({ file: path.basename(f), clippedObjects: objs, pointsInside: inPts, insideHit: inHit, pointsOutside: outPts, outsideHit: outHit, outsideSnapped: outSnap }));
