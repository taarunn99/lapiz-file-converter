// Change areas for "Compare revisions": changes close together on the sheet are grouped into one area with a
// revision cloud around it (AutoCAD DWG Compare calls them change sets), so a person can step through them.

// Boxes [x0, y0, x1, y1] (sheet mm) whose gap is at most `gap` mm join one group (through chains of near boxes).
// items: [{ box, ref }]. Generator (time slices); returns [{ box, refs: [ref...] }] in no particular order.
export function* clusterBoxes(items, gap, slice) {
  const n = items.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const join = (i, j) => { const a = find(i), b = find(j); if (a !== b) parent[a] = b; };
  const h = gap / 2;
  const B = items.map(it => [it.box[0] - h, it.box[1] - h, it.box[2] + h, it.box[3] + h]);
  const touch = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  // grid of cells about 4 gaps wide; boxes that cover very many cells are checked against every box
  const cell = Math.max(gap * 4, 1e-6);
  const grid = new Map(), big = [];
  for (let i = 0; i < n; i++) {
    if (slice && (i & 31) === 31 && slice.due()) yield 0.5 * i / n;
    const b = B[i];
    const i0 = Math.floor(b[0] / cell), i1 = Math.floor(b[2] / cell), j0 = Math.floor(b[1] / cell), j1 = Math.floor(b[3] / cell);
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 64) { big.push(i); continue; }
    for (let x = i0; x <= i1; x++) for (let y = j0; y <= j1; y++) {
      const k = x + ',' + y;
      const l = grid.get(k);
      if (!l) { grid.set(k, [i]); continue; }
      for (const j of l) if (find(i) !== find(j) && touch(b, B[j])) join(i, j);
      l.push(i);
    }
  }
  for (let q = 0; q < big.length; q++) {
    if (slice && slice.due()) yield 0.5 + 0.5 * q / big.length;
    const i = big[q];
    for (let j = 0; j < n; j++) if (j !== i && find(i) !== find(j) && touch(B[i], B[j])) join(i, j);
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let g = groups.get(r);
    if (!g) { g = { box: items[i].box.slice(), refs: [] }; groups.set(r, g); }
    else { const b = items[i].box; g.box[0] = Math.min(g.box[0], b[0]); g.box[1] = Math.min(g.box[1], b[1]); g.box[2] = Math.max(g.box[2], b[2]); g.box[3] = Math.max(g.box[3], b[3]); }
    g.refs.push(items[i].ref);
  }
  return [...groups.values()];
}

// Reading order on the sheet: from the top band down (bands of one sixth of the sheet height), left to right.
export function sortAreas(groups, sheetH) {
  const band = Math.max(sheetH / 6, 1e-9);
  const key = (g) => [Math.floor((sheetH - (g.box[1] + g.box[3]) / 2) / band), (g.box[0] + g.box[2]) / 2];
  return groups.map(g => ({ g, k: key(g) })).sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1]).map(x => x.g);
}

// The rectangle a cloud is drawn on: the area's box with room around it (sheet mm).
export function cloudRect(box) {
  const w = box[2] - box[0], h = box[3] - box[1];
  const pad = 2.5 + 0.04 * Math.max(w, h);
  return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
}
// Revision cloud: arcs bulging outwards along the rectangle (cubic Bezier path ops in sheet mm: 0 move, 2 curve,
// 3 close). Arc length about a sixteenth of the outline, between 2 and 12 mm.
export function cloudOps(r) {
  const [x0, y0, x1, y1] = r;
  const per = 2 * ((x1 - x0) + (y1 - y0));
  const s = Math.min(12, Math.max(2, per / 16));
  const C = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const ops = [0, x0, y0];
  for (let e = 0; e < 4; e++) {
    const a = C[e], b = C[(e + 1) % 4];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!(L > 0)) continue;
    const k = Math.max(1, Math.round(L / s)), seg = L / k;
    const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L, nx = uy, ny = -ux; // outward: right of the way round
    const bul = seg * 0.62;
    for (let i = 0; i < k; i++) {
      const px = a[0] + ux * seg * i, py = a[1] + uy * seg * i, qx = px + ux * seg, qy = py + uy * seg;
      ops.push(2, px + nx * bul, py + ny * bul, qx + nx * bul, qy + ny * bul, qx, qy);
    }
  }
  ops.push(3);
  return ops;
}
