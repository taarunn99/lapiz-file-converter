// Builds printable sheets (Model + paper space layouts with viewports) from a compiled drawing.
import { makeView } from '../render/raster.js';

export const PAPERS = {
  A4: [210, 297], A3: [297, 420], A2: [420, 594], A1: [594, 841], A0: [841, 1189],
  Letter: [215.9, 279.4], Tabloid: [279.4, 431.8], 'ANSI D': [558.8, 863.6], 'ANSI E': [863.6, 1117.6],
};

// view: { x:[3], y:[3], z:[3] } orthonormal; projects p -> (p-target)·x, (p-target)·y
export function viewTransform(dir, twist, target, scale, centerView, centerPaper) {
  const V = makeView(dir, twist);
  // paper = centerPaper + scale * ( [V.x;V.y] (p - target) - centerView )
  const A = [V.x[0] * scale, V.x[1] * scale, V.x[2] * scale, V.y[0] * scale, V.y[1] * scale, V.y[2] * scale];
  const tx = centerPaper[0] - scale * (V.x[0] * target[0] + V.x[1] * target[1] + V.x[2] * target[2] + centerView[0]);
  const ty = centerPaper[1] - scale * (V.y[0] * target[0] + V.y[1] * target[1] + V.y[2] * target[2] + centerView[1]);
  return { A, t: [tx, ty], V, scale, depth: (p) => V.z[0] * p[0] + V.z[1] * p[1] + V.z[2] * p[2] };
}

export function isPlanView(dir) {
  const l = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  return Math.abs(dir[0] / l) < 1e-9 && Math.abs(dir[1] / l) < 1e-9 && dir[2] > 0;
}

const pt3 = (p) => p ? [p.x || 0, p.y || 0, p.z || 0] : [0, 0, 0];
// View twist in radians: the raw VIEWTWIST read by engine.js (keyed by handle), else the converter's value.
function viewTwist(ex, obj, fallback) {
  const m = ex && ex.viewTwist;
  const t = m && obj && obj.handle != null ? m.get(String(obj.handle).toUpperCase()) : undefined;
  return typeof t === 'number' && isFinite(t) ? t : (typeof fallback === 'number' && isFinite(fallback) ? fallback : 0);
}
// Shade mode of drawings saved before visual styles (AutoCAD 2000 to 2006): VPORT / VIEWPORT render mode
// (DXF 281). Used when no visual style is set. 0 = classic 2D.
const RENDER_MODE_STYLE = [null, 'Wireframe', 'Hidden', 'Flat', 'Gouraud', 'FlatWithEdges', 'GouraudWithEdges'];
const renderModeStyle = (m) => RENDER_MODE_STYLE[m | 0] || null;

export function buildSheets(drawing, { modelPaper = 'auto', extentsOf, visualStyleName } = {}) {
  const { db, blocks, blocksByHandle, layersByHandle } = drawing;
  const H = drawing.header;
  const ex = drawing.extra || {};
  const sheets = [];
  const ms = blocks.get('*Model_Space') || [...blocks.values()].find(b => /^\*model_space$/i.test(b.name));
  let modelPrims = null;
  const getModel = () => (modelPrims || (modelPrims = drawing.compileBlockRecord(ms || { entities: db.entities.filter(e => !e.isInPaperSpace) }, 'model')));
  // the same in time slices (see scene.js compileBlockRecordG)
  const getModelG = function* (slice) {
    if (!modelPrims) { const p = yield* drawing.compileBlockRecordG(ms || { entities: db.entities.filter(e => !e.isInPaperSpace) }, 'model', slice); if (!modelPrims) modelPrims = p; }
    return modelPrims;
  };

  const layouts = (db.objects.LAYOUT || []).slice().sort((a, b) => (a.tabOrder || 0) - (b.tabOrder || 0));
  // pre-R13 drawings keep paper space without LAYOUT objects: AutoCAD opens it as "Layout1" on the paper limits
  if (!layouts.length) { const pl = legacyPaperLayout(drawing); if (pl) layouts.push(pl); }
  const modelLayout = layouts.find(l => /^model$/i.test(l.layoutName)) || layouts.find(l => ms && String(l.paperSpaceTableId).toUpperCase() === String(ms.handle).toUpperCase());

  // ---- model sheet ----
  {
    const active = (db.tables.VPORT.entries || []).find(v => /^\*active$/i.test(v.name));
    let dir = active ? pt3(active.viewDirectionFromTarget) : [0, 0, 1];
    if (!(Math.hypot(...dir) > 1e-12)) dir = [0, 0, 1];
    const twist = active ? viewTwist(ex, active, active.viewTwistAngle) : 0;
    const target = active ? pt3(active.viewTarget) : [0, 0, 0];
    const vs = active && active.visualStyleObjectId ? visualStyleName && visualStyleName(active.visualStyleObjectId) : null;
    sheets.push({
      name: 'Model', kind: 'model', layout: modelLayout,
      paperChoice: modelPaper,
      ctb: modelLayout && modelLayout.plotSettings ? modelLayout.plotSettings.currentStyleSheet : '',
      getPrims: getModel, getPrimsG: getModelG, view: { dir, twist, target, visualStyle: vs || renderModeStyle(active && active.renderMode) || (isPlanView(dir) ? '2dWireframe' : null) },
      plot: modelPlot(modelLayout, active, H, dir, twist),
    });
  }

  // ---- layouts ----
  for (const lay of layouts) {
    if (lay === modelLayout) continue;
    const br = blocksByHandle.get(String(lay.paperSpaceTableId).toUpperCase());
    if (!br) continue;
    const ents = br.entities || [];
    const vps = ents.filter(e => e.type === 'VIEWPORT');
    const others = ents.filter(e => e.type !== 'VIEWPORT');
    // skip empty layouts (only the overall viewport)
    const realVps = vps.filter(v => !isOverallViewport(v, lay));
    if (!others.length && !realVps.length) continue;
    const ps = lay.plotSettings || {};
    // page: the plot settings paper, as AutoCAD plots it (paper-space limits only as a fallback)
    const { unitMM, x0, y0, x1, y1, clip: plotClip } = layoutPage(lay, vps.find(v => isOverallViewport(v, lay)));
    const widthMM = (x1 - x0) * unitMM, heightMM = (y1 - y0) * unitMM;
    const viewports = realVps.filter(v => !((v.statusBitFlags || 0) & 0x20000) && v.width > 0 && v.height > 0).map(v => {
      const vdir = pt3(v.viewDirection); if (!(Math.hypot(...vdir) > 1e-12)) vdir[2] = 1;
      const frozen = new Set((v.frozenLayerIds || []).map(h => layersByHandle.get(String(h).toUpperCase())).filter(Boolean).map(l => l.name));
      return {
        entity: v,
        center: [v.viewportCenter.x, v.viewportCenter.y], w: v.width, h: v.height,
        dir: vdir, twist: viewTwist(ex, v, v.viewTwistAngle), target: pt3(v.targetPoint),
        viewCenter: [v.displayCenter.x, v.displayCenter.y], viewHeight: v.viewHeight,
        frozen, clipHandle: (v.statusBitFlags & 0x10000) ? v.clippingBoundaryId : null,
        visualStyle: (v.visualStyleId && visualStyleName ? visualStyleName(v.visualStyleId) : null) || renderModeStyle(v.renderMode),
        renderMode: v.renderMode, shadePlotMode: v.shadePlotMode,
      };
    });
    sheets.push({
      name: lay.layoutName || 'Layout', kind: 'layout', layout: lay,
      unitMM, origin: [x0, y0], widthMM, heightMM, plotClip,
      ctb: ps.currentStyleSheet || '',
      getPaperPrims: () => drawing.compileBlockRecord({ entities: others }, 'paper'),
      getPaperPrimsG: (slice) => drawing.compileBlockRecordG({ entities: others }, 'paper', slice),
      getModelPrims: getModel, getModelPrimsG: getModelG,
      viewports,
      paperEntities: others,
    });
  }
  return sheets;
}

function isOverallViewport(v, lay) {
  if (v.viewportId === 1) return true;
  if (lay && lay.viewportId && String(lay.viewportId).toUpperCase() === String(v.handle).toUpperCase()) return true;
  return false;
}

// ---- plot settings (page setup) as AutoCAD plots them ----
// Paper sizes, margins and plot offset are stored in mm for the unturned paper; plotRotation turns the plot on it
// (1 = 90 deg counterclockwise, 2 = upside down, 3 = 90 deg clockwise). Everything below is on the page as seen,
// x right, y up, in mm. Returns null when no paper size is set.
export function plotSetup(ps) {
  ps = ps || {};
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const rot = ((Math.round(num(ps.plotRotation)) % 4) + 4) % 4;
  const swap = rot === 1 || rot === 3;
  const pw = num(swap ? ps.paperHeight : ps.paperWidth), ph = num(swap ? ps.paperWidth : ps.paperHeight);
  if (!(pw > 0 && ph > 0)) return null;
  const m = [num(ps.marginLeft), num(ps.marginBottom), num(ps.marginRight), num(ps.marginTop)]; // L B R T of the paper
  // margins of the turned page (left, bottom, right, top)
  const M = [[0, 1, 2, 3], [3, 0, 1, 2], [2, 3, 0, 1], [1, 2, 3, 0]][rot].map(k => m[k]);
  let pr = [M[0], M[1], pw - M[2], ph - M[3]];
  if (!(pr[2] - pr[0] > 1 && pr[3] - pr[1] > 1)) pr = [0, 0, pw, ph];
  const flags = num(ps.layoutFlag);
  const fit = !!(flags & 16) && num(ps.standardScaleType) === 0;
  let s = (flags & 16) ? num(ps.scaleFactor) : (num(ps.printScaleDenominator) ? num(ps.printScaleNominator) / num(ps.printScaleDenominator) : 0);
  if (!(s > 1e-9 && s < 1e9)) s = 1;
  const baseMM = ps.plotPaperUnit === 0 ? 25.4 : 1;
  const cfg = String(ps.configName || '').trim().toLowerCase();
  return {
    rot, pw, ph, pr, baseMM, mmPerUnit: baseMM * s, fit, centered: !!(flags & 4), type: num(ps.plotType),
    off: [num(ps.plotOriginX), num(ps.plotOriginY)],
    // a page setup that names a real output device (not the template's "none_device")
    device: cfg !== '' && cfg !== 'none_device' && cfg !== 'none' && cfg !== '\u65e0',
  };
}

// Plot offset turned onto the page: the paper's x/y axes run along these page directions.
function turnedOffset(P) {
  const [ox, oy] = P.off;
  return [[ox, oy], [-oy, ox], [-ox, -oy], [oy, -ox]][P.rot];
}

// Lower-left page position (mm) of a plotted area aw x ah mm: centred in the printable area, or at the plot offset
// from the printable-area corner that is the lower-left corner of the unturned paper.
export function placePlot(P, aw, ah) {
  const pr = P.pr;
  if (P.centered) return [pr[0] + (pr[2] - pr[0] - aw) / 2, pr[1] + (pr[3] - pr[1] - ah) / 2];
  const d = turnedOffset(P);
  const ref = [[pr[0], pr[1]], [pr[2] - aw, pr[1]], [pr[2] - aw, pr[3] - ah], [pr[0], pr[3] - ah]][P.rot];
  return [ref[0] + d[0], ref[1] + d[1]];
}

export const PLOT_EDGE_MM = 1.5;
const isect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];

// Page of a layout sheet as AutoCAD plots it: mm per paper-space unit (unitMM), the paper outline in paper-space
// units (x0,y0)-(x1,y1) and the part of the page that prints (clip, page mm: printable area and plot area).
// The page is always the plot settings paper. Plot area: Layout (5), Extents (1), Limits (2), Window (4),
// Display (0); a named View (3) is not read, it uses the stored limits when they match the paper.
// Paper-space LIMITS are only a fallback when no paper size is set.
export function layoutPage(lay, overallVp) {
  const ps = (lay && lay.plotSettings) || {};
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const lmin = lay && lay.minLimit, lmax = lay && lay.maxLimit;
  const limW = lmin && lmax ? num(lmax.x) - num(lmin.x) : 0, limH = lmin && lmax ? num(lmax.y) - num(lmin.y) : 0;
  const limOk = limW > 1e-6 && limH > 1e-6 && limW < 1e5 && limH < 1e5;
  const P = plotSetup(ps);
  if (!P) {
    const baseMM = ps.plotPaperUnit === 0 ? 25.4 : 1;
    if (limOk) return { unitMM: baseMM, x0: lmin.x, y0: lmin.y, x1: lmax.x, y1: lmax.y, clip: null };
    return { unitMM: baseMM, x0: 0, y0: 0, x1: 420, y1: 297, clip: null };
  }
  const okBox = (b) => b && b.every(v => isFinite(v) && Math.abs(v) < 1e15) && b[2] - b[0] > 1e-9 && b[3] - b[1] > 1e-9 ? b : null;
  let area = null, known = true;
  const t = P.type;
  if (t === 4) area = okBox([num(ps.windowAreaXMin), num(ps.windowAreaYMin), num(ps.windowAreaXMax), num(ps.windowAreaYMax)]);
  else if (t === 1) area = okBox(lay.minExtent && lay.maxExtent ? [num(lay.minExtent.x), num(lay.minExtent.y), num(lay.maxExtent.x), num(lay.maxExtent.y)] : null);
  else if (t === 2) area = limOk ? [lmin.x, lmin.y, lmax.x, lmax.y] : null;
  else if (t === 0) {
    const v = overallVp;
    const h = v ? num(v.viewHeight) : 0, ar = v && num(v.height) > 0 ? num(v.width) / num(v.height) : 0;
    area = v && v.displayCenter && h > 0 && ar > 0 ? okBox([num(v.displayCenter.x) - h * ar / 2, num(v.displayCenter.y) - h / 2, num(v.displayCenter.x) + h * ar / 2, num(v.displayCenter.y) + h / 2]) : null;
    if (!area) known = false;
  } else if (t !== 5) known = false;
  if (!known) {
    // plot area not readable here: AutoCAD keeps the layout limits on the paper outline, use them if they agree
    for (const k of P.baseMM === 1 ? [P.mmPerUnit, 25.4 * P.mmPerUnit] : [P.mmPerUnit]) {
      if (limOk && Math.abs(limW * k - P.pw) <= Math.max(1, P.pw * 0.015) && Math.abs(limH * k - P.ph) <= Math.max(1, P.ph * 0.015)) {
        return { unitMM: k, x0: lmin.x, y0: lmin.y, x1: lmin.x + P.pw / k, y1: lmin.y + P.ph / k, clip: P.pr.slice() };
      }
    }
  }
  if (area) {
    const w = area[2] - area[0], h = area[3] - area[1];
    const mm = P.fit ? Math.min((P.pr[2] - P.pr[0]) / w, (P.pr[3] - P.pr[1]) / h) : P.mmPerUnit;
    const [px, py] = placePlot(P, w * mm, h * mm);
    const x0 = area[0] - px / mm, y0 = area[1] - py / mm;
    // lines lying on the window edge (title block frames) keep their full width
    const e = PLOT_EDGE_MM;
    return { unitMM: mm, x0, y0, x1: x0 + P.pw / mm, y1: y0 + P.ph / mm, clip: isect(P.pr, [px - e, py - e, px + w * mm + e, py + h * mm + e]) };
  }
  // Layout: paper-space origin at the printable-area corner plus the plot offset
  const mm = P.mmPerUnit, d = turnedOffset(P);
  const x0 = -(P.pr[0] + d[0]) / mm, y0 = -(P.pr[1] + d[1]) / mm;
  return { unitMM: mm, x0, y0, x1: x0 + P.pw / mm, y1: y0 + P.ph / mm, clip: P.pr.slice() };
}

// Synthetic layout for paper space of drawings without LAYOUT objects (R11/R12 DWG and DXF): page = paper limits
// (PLIMMIN/PLIMMAX); limits that small can only be inches (e.g. 44 x 34 = ANSI E).
function legacyPaperLayout(drawing) {
  const { blocks } = drawing;
  const H = drawing.header || {};
  const ps = blocks.get('*Paper_Space') || [...blocks.values()].find(b => /^\*paper_space$/i.test(b.name));
  if (!ps || !(ps.entities || []).some(e => e.type !== 'VIEWPORT' || e.viewportId !== 1)) return null;
  const a = H.PLIMMIN, b = H.PLIMMAX;
  const ok = a && b && b.x - a.x > 1e-6 && b.y - a.y > 1e-6;
  const inch = ok && Math.max(b.x - a.x, b.y - a.y) < 100;
  return {
    layoutName: 'Layout1', tabOrder: 1, paperSpaceTableId: ps.handle, legacy: true,
    minLimit: ok ? a : undefined, maxLimit: ok ? b : undefined, plotSettings: { plotPaperUnit: inch ? 0 : 1 },
  };
}

// Plot of the Model sheet from the Model tab's page setup. area: what to plot, in view coordinates of the model view
// (x/y along the turned view axes, the same frame render.js uses for the model sheet); null = drawing extents.
// Display (0) is the Model tab's last view, Window (4) the plot window (display coordinates), Limits (2) the model
// limits. page: the page setup itself when it names a real output device, else null; render.js uses the area only
// together with such a page and otherwise fits the whole drawing (robust extents).
export function modelPlot(lay, active, H, dir, twist) {
  const ps = lay && lay.plotSettings;
  const P = ps ? plotSetup(ps) : null;
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const V = makeView(dir, twist);
  const tgt = active ? pt3(active.viewTarget) : [0, 0, 0];
  // display coordinates are relative to the view target
  const tu = V.x[0] * tgt[0] + V.x[1] * tgt[1] + V.x[2] * tgt[2], tv = V.y[0] * tgt[0] + V.y[1] * tgt[1] + V.y[2] * tgt[2];
  const okBox = (b) => b && b.every(v => isFinite(v) && Math.abs(v) < 1e15) && b[2] - b[0] > 1e-9 && b[3] - b[1] > 1e-9 ? b : null;
  let area = null;
  const t = ps ? num(ps.plotType) : -1;
  if (t === 0 && active && !((num(active.viewMode)) & 1)) {
    const h = num(active.viewHeight), ar = num(active.aspectRatio), c = active.center;
    if (c && h > 0 && ar > 0) area = okBox([num(c.x) + tu - h * ar / 2, num(c.y) + tv - h / 2, num(c.x) + tu + h * ar / 2, num(c.y) + tv + h / 2]);
  } else if (t === 4) {
    area = okBox([num(ps.windowAreaXMin) + tu, num(ps.windowAreaYMin) + tv, num(ps.windowAreaXMax) + tu, num(ps.windowAreaYMax) + tv]);
  } else if (t === 2) {
    const a = H && H.LIMMIN, b = H && H.LIMMAX;
    if (a && b && num(b.x) > num(a.x) && num(b.y) > num(a.y)) {
      let box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of [[a.x, a.y], [b.x, a.y], [b.x, b.y], [a.x, b.y]]) {
        const u = V.x[0] * x + V.x[1] * y, v = V.y[0] * x + V.y[1] * y;
        box = [Math.min(box[0], u), Math.min(box[1], v), Math.max(box[2], u), Math.max(box[3], v)];
      }
      area = okBox(box);
    }
  }
  return { area, page: P && P.device ? P : null };
}
