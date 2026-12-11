// Print to scale (engine.exportPDF / exportPNG options scale, paper, window): the sheet as shown, or a window of it,
// placed on a chosen paper at an exact scale.
// - window { x0, y0, x1, y1 } in sheet mm (lower left origin, y up) of the sheet as the viewer shows it; default: the
//   whole sheet.
// - scale { unitsPerMM }: drawing units per printed mm. Model sheet: model units (1:100 in a drawing in mm is
//   unitsPerMM 100; in metres 0.1). Layout sheet: paper units of the layout (mm layouts: 1 = full size, 2 = half).
//   Without a scale the window is fitted to the paper (inside a margin of 8 mm).
// - paper: 'A4' .. 'A0' (or another name of sheets.js PAPERS) or { w, h } in mm; turned to the window's orientation.
//   Without a paper: the smallest of A4 to A0 that holds the scaled window with an 8 mm margin, else the window
//   size plus the margin.
// The scaled window is centred on the paper; only the window prints (anything outside it is cut off).
import { PAPERS } from '../sheets.js';

export const PRINT_MARGIN_MM = 8;

export function hasPrintOptions(o) { return !!(o && (o.scale || o.paper || o.window)); }

// Printed mm per drawing unit of the sheet: model sheet: mm per model unit; layout: mm per paper unit.
function unitMMOf(g, sheet) {
  if (sheet.kind === 'model') { const it = g.items.find(x => x.prims); return it ? it.vt.scale : 1; }
  return sheet.unitMM || 1;
}

// Paper of the print: [w, h] in mm.
function paperOf(paper, ww, wh, needW, needH) {
  let pw, ph;
  if (paper && typeof paper === 'object' && paper.w > 0 && paper.h > 0) { pw = paper.w; ph = paper.h; }
  else if (typeof paper === 'string' && PAPERS[paper]) [pw, ph] = PAPERS[paper];
  else if (needW != null) {
    const m = 2 * PRINT_MARGIN_MM;
    for (const k of ['A4', 'A3', 'A2', 'A1', 'A0']) {
      const [a, b] = PAPERS[k];
      if ((needW + m <= a && needH + m <= b) || (needW + m <= b && needH + m <= a)) { pw = a; ph = b; break; }
    }
    if (pw == null) { pw = needW + m; ph = needH + m; }
  } else [pw, ph] = PAPERS.A3;
  // orientation: landscape for a wide window
  if ((ww > wh) !== (pw > ph) && Math.abs(ww - wh) > 1e-9) { const t = pw; pw = ph; ph = t; }
  return [pw, ph];
}

// geometry g (render.js sheetGeometry result, possibly with layer view prims) -> geometry of the print.
// Returns { geometry, k (printed mm per sheet mm), offset [ox, oy], window, paper: [w, h], unitsPerMM, scaleExact }
export function printGeometry(g, sheet, o) {
  const W = g.widthMM, H = g.heightMM;
  const w = o.window || null;
  const win = w ? [Math.min(w.x0, w.x1), Math.min(w.y0, w.y1), Math.max(w.x0, w.x1), Math.max(w.y0, w.y1)] : [0, 0, W, H];
  const ww = win[2] - win[0], wh = win[3] - win[1];
  if (!(ww > 0 && wh > 0)) throw new Error('The print window is empty.');
  const unitMM = unitMMOf(g, sheet); // sheet mm per drawing unit
  let k; // printed mm per sheet mm
  const upm = o.scale && +o.scale.unitsPerMM;
  if (upm > 0) k = 1 / (upm * unitMM);
  let pw, ph;
  if (k) [pw, ph] = paperOf(o.paper, ww, wh, ww * k, wh * k);
  else {
    [pw, ph] = paperOf(o.paper || 'A3', ww, wh);
    k = Math.min((pw - 2 * PRINT_MARGIN_MM) / ww, (ph - 2 * PRINT_MARGIN_MM) / wh);
  }
  const ox = pw / 2 - k * (win[0] + win[2]) / 2, oy = ph / 2 - k * (win[1] + win[3]) / 2;
  const T = (x, y) => [k * x + ox, k * y + oy];
  const tRect = (r) => { const a = T(r[0], r[1]), b = T(r[2], r[3]); return [a[0], a[1], b[0], b[1]]; };
  const tvt = (vt) => {
    const A = vt.A.map(v => v * k);
    return { ...vt, A, t: [k * vt.t[0] + ox, k * vt.t[1] + oy], scale: vt.scale * k };
  };
  const items = g.items.map(it => ({ ...it, vt: tvt(it.vt), clipRect: it.clipRect ? tRect(it.clipRect) : it.clipRect, dashScale: it.dashScale * k }));
  const winP = tRect(win);
  let pc = g.plotClip ? tRect(g.plotClip) : [0, 0, pw, ph];
  pc = [Math.max(pc[0], winP[0]), Math.max(pc[1], winP[1]), Math.min(pc[2], winP[2]), Math.min(pc[3], winP[3])];
  return {
    geometry: { ...g, widthMM: pw, heightMM: ph, items, plotClip: pc },
    k, offset: [ox, oy], window: win, paper: [pw, ph], unitsPerMM: 1 / (k * unitMM), scaleExact: !!(upm > 0),
  };
}
