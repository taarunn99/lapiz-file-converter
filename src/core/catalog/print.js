// Print to scale (engine.exportPDF / exportPNG options), following AutoCAD's PLOT dialog:
// - area ("What to plot"): 'layout' / 'sheet' (default: the whole sheet as the viewer shows it), 'extents' (the
//   drawn objects only), 'window' or 'display' (o.window { x0, y0, x1, y1 } in sheet mm, lower left origin, y up,
//   of the sheet as the viewer shows it; o.window alone means 'window').
// - scale: { unitsPerMM } drawing units per printed mm. Model sheet: model units (1:100 in a drawing in mm is
//   unitsPerMM 100; in metres 0.1). Layout sheet: paper units of the layout (mm layouts: 1 = full size, 2 = half).
//   'fit' (or none, from Model): the area is fitted to the paper inside an 8 mm margin. From a layout the default
//   is 1:1, as in AutoCAD.
// - paper: 'A4' .. 'A0' (or another name of sheets.js PAPERS) or { w, h } in mm, turned to the area's orientation.
//   None: a layout keeps its own paper; otherwise the smallest of A4 to A0 that holds the scaled area with an 8 mm
//   margin (else the area plus the margin), or A3 for fit.
// - orientation: 'landscape' or 'portrait' turns the paper that way; none: landscape for a wide area.
// - center (default true): the area is centred on the paper. Not for the 'layout' area (AutoCAD offers no centring
//   there): a layout prints from the paper's lower left corner. center false: the area's lower left corner goes to
//   o.offset { x, y } mm from the paper's lower left corner (default 8 mm, 0 for a layout).
// Only the area prints (anything outside it is cut off). Lineweights stay in mm, as AutoCAD plots them.
import { PAPERS } from '../sheets.js';
import { viewExtents, opsTo2D, projector } from '../../render/render.js';

export const PRINT_MARGIN_MM = 8;

export function hasPrintOptions(o) { return !!(o && (o.scale || o.paper || o.window || o.area || o.center === false || o.offset)); }

// Printed mm per drawing unit of the sheet: model sheet: mm per model unit; layout: mm per paper unit.
function unitMMOf(g, sheet) {
  if (sheet.kind === 'model') { const it = g.items.find(x => x.prims); return it ? it.vt.scale : 1; }
  return sheet.unitMM || 1;
}

// Paper of the print: [w, h] in mm.
function paperOf(paper, ww, wh, needW, needH, orient) {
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
  // orientation: as asked (orient 'landscape' or 'portrait'), else landscape for a wide area
  if (orient === 'landscape' || orient === 'portrait') { if ((orient === 'landscape') !== (pw > ph) && pw !== ph) { const t = pw; pw = ph; ph = t; } }
  else if ((ww > wh) !== (pw > ph) && Math.abs(ww - wh) > 1e-9) { const t = pw; pw = ph; ph = t; }
  return [pw, ph];
}

// Drawn extents of the sheet in sheet mm. paperPrims(): paper space prims of a layout.
export function sheetExtents(g, sheet, paperPrims) {
  let b = null;
  const grow = (x0, y0, x1, y1) => { b = b ? [Math.min(b[0], x0), Math.min(b[1], y0), Math.max(b[2], x1), Math.max(b[3], y1)] : [x0, y0, x1, y1]; };
  for (const it of g.items) {
    if (it.prims) {
      const e = viewExtents(it.prims, it.vt.V, (p) => p.t !== 'xline' && !p.meshFace);
      if (e) { const s = it.vt.scale; grow(s * e.box[0] + it.vt.t[0], s * e.box[1] + it.vt.t[1], s * e.box[2] + it.vt.t[0], s * e.box[3] + it.vt.t[1]); }
    } else if (it.model && it.clipRect) grow(...it.clipRect);
    else if (it.paper && paperPrims) {
      const P = projector(it.vt);
      for (const p of paperPrims() || []) {
        if (p.d) { const o = opsTo2D(p.d, P); for (let i = 0; i < o.length;) { const op = o[i], n = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0; for (let k = 0; k < n; k++) grow(o[i + 1 + 2 * k], o[i + 2 + 2 * k], o[i + 1 + 2 * k], o[i + 2 + 2 * k]); i += 1 + 2 * n; } }
        else if (p.org) { const q = P(...p.org); grow(q[0], q[1], q[0], q[1]); }
      }
    }
  }
  return b || [0, 0, g.widthMM, g.heightMM];
}

// geometry g (render.js sheetGeometry result, possibly with layer view prims) -> geometry of the print.
// Returns { geometry, k (printed mm per sheet mm), offset [ox, oy], window, paper: [w, h], unitsPerMM, scaleExact,
// area, centered }
export function printGeometry(g, sheet, o, paperPrims) {
  const W = g.widthMM, H = g.heightMM;
  let area = o.area || (o.window ? 'window' : 'sheet');
  if (area === 'display') area = 'window';
  if (area === 'layout' && sheet.kind === 'model') area = 'sheet';
  let win;
  if (area === 'window') {
    const w = o.window;
    if (!w) throw new Error('Choose the area to print first.');
    win = [Math.min(w.x0, w.x1), Math.min(w.y0, w.y1), Math.max(w.x0, w.x1), Math.max(w.y0, w.y1)];
  } else if (area === 'extents') win = sheetExtents(g, sheet, paperPrims);
  else win = [0, 0, W, H];
  const ww = win[2] - win[0], wh = win[3] - win[1];
  if (!(ww > 0 && wh > 0)) throw new Error('The area to print is empty.');
  const unitMM = unitMMOf(g, sheet); // sheet mm per drawing unit
  const fit = o.scale === 'fit' || (o.scale && o.scale.fit) || (!o.scale && sheet.kind === 'model');
  const upm = !fit && o.scale && +o.scale.unitsPerMM > 0 ? +o.scale.unitsPerMM : null;
  let k = fit ? null : upm ? 1 / (upm * unitMM) : 1; // printed mm per sheet mm (layout default 1:1)
  const isLayoutArea = sheet.kind !== 'model' && (area === 'layout' || area === 'sheet');
  let pw, ph;
  if (k) {
    if (!o.paper && isLayoutArea && k === 1) [pw, ph] = [W, H];
    else [pw, ph] = paperOf(o.paper, ww, wh, ww * k, wh * k, o.orientation);
  } else {
    [pw, ph] = paperOf(o.paper || 'A3', ww, wh, null, null, o.orientation);
    k = Math.min((pw - 2 * PRINT_MARGIN_MM) / ww, (ph - 2 * PRINT_MARGIN_MM) / wh);
  }
  const center = o.center !== false && area !== 'layout' && !(isLayoutArea && !o.paper && k === 1);
  let ox, oy;
  if (center) { ox = pw / 2 - k * (win[0] + win[2]) / 2; oy = ph / 2 - k * (win[1] + win[3]) / 2; }
  else {
    const d = o.offset || (isLayoutArea ? { x: 0, y: 0 } : { x: PRINT_MARGIN_MM, y: PRINT_MARGIN_MM });
    ox = (+d.x || 0) - k * win[0]; oy = (+d.y || 0) - k * win[1];
  }
  const T = (x, y) => [k * x + ox, k * y + oy];
  const tRect = (r) => { const a = T(r[0], r[1]), b = T(r[2], r[3]); return [a[0], a[1], b[0], b[1]]; };
  const tvt = (vt) => ({ ...vt, A: vt.A.map(v => v * k), t: [k * vt.t[0] + ox, k * vt.t[1] + oy], scale: vt.scale * k });
  const items = g.items.map(it => ({ ...it, vt: tvt(it.vt), clipRect: it.clipRect ? tRect(it.clipRect) : it.clipRect, dashScale: it.dashScale * k }));
  const winP = tRect(win);
  let pc = g.plotClip ? tRect(g.plotClip) : [0, 0, pw, ph];
  pc = [Math.max(pc[0], winP[0]), Math.max(pc[1], winP[1]), Math.min(pc[2], winP[2]), Math.min(pc[3], winP[3])];
  return {
    geometry: { ...g, widthMM: pw, heightMM: ph, items, plotClip: pc },
    k, offset: [ox, oy], window: win, paper: [pw, ph], unitsPerMM: 1 / (k * unitMM), scaleExact: !fit, area, centered: center,
  };
}
