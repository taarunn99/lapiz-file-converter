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

export function buildSheets(drawing, { modelPaper = 'auto', extentsOf, visualStyleName } = {}) {
  const { db, blocks, blocksByHandle, layersByHandle } = drawing;
  const H = drawing.header;
  const ex = drawing.extra || {};
  const sheets = [];
  const ms = blocks.get('*Model_Space') || [...blocks.values()].find(b => /^\*model_space$/i.test(b.name));
  let modelPrims = null;
  const getModel = () => (modelPrims || (modelPrims = drawing.compileBlockRecord(ms || { entities: db.entities.filter(e => !e.isInPaperSpace) }, 'model')));

  const layouts = (db.objects.LAYOUT || []).slice().sort((a, b) => (a.tabOrder || 0) - (b.tabOrder || 0));
  const modelLayout = layouts.find(l => /^model$/i.test(l.layoutName)) || layouts.find(l => ms && String(l.paperSpaceTableId).toUpperCase() === String(ms.handle).toUpperCase());

  // ---- model sheet ----
  {
    const active = (db.tables.VPORT.entries || []).find(v => /^\*active$/i.test(v.name));
    let dir = active ? pt3(active.viewDirectionFromTarget) : [0, 0, 1];
    if (!(Math.hypot(...dir) > 1e-12)) dir = [0, 0, 1];
    const twist = active ? (active.viewTwistAngle || 0) : 0;
    const target = active ? pt3(active.viewTarget) : [0, 0, 0];
    const vs = active && active.visualStyleObjectId ? visualStyleName && visualStyleName(active.visualStyleObjectId) : null;
    sheets.push({
      name: 'Model', kind: 'model', layout: modelLayout,
      paperChoice: modelPaper,
      ctb: modelLayout && modelLayout.plotSettings ? modelLayout.plotSettings.currentStyleSheet : '',
      getPrims: getModel, view: { dir, twist, target, visualStyle: vs || (isPlanView(dir) ? '2dWireframe' : null) },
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
    // paper units
    let unitMM = 1;
    const limW = (lay.maxLimit && lay.minLimit) ? lay.maxLimit.x - lay.minLimit.x : 0;
    const limH = (lay.maxLimit && lay.minLimit) ? lay.maxLimit.y - lay.minLimit.y : 0;
    const pw = ps.paperWidth || 0, ph = ps.paperHeight || 0;
    const rot = ps.plotRotation || 0;
    let paperW = (rot === 1 || rot === 3) ? ph : pw, paperH = (rot === 1 || rot === 3) ? pw : ph;
    if (ps.plotPaperUnit === 0) unitMM = 25.4;
    else if (limW > 0 && paperW > 0 && Math.abs(limW * 25.4 - paperW) < paperW * 0.02) unitMM = 25.4;
    // extents of the sheet in paper space units
    let x0, y0, x1, y1;
    if (limW > 1e-6 && limH > 1e-6 && limW < 1e5) {
      x0 = lay.minLimit.x; y0 = lay.minLimit.y; x1 = lay.maxLimit.x; y1 = lay.maxLimit.y;
    } else if (paperW > 0 && paperH > 0) {
      x0 = -(ps.marginLeft || 0) / unitMM; y0 = -(ps.marginBottom || 0) / unitMM;
      x1 = x0 + paperW / unitMM; y1 = y0 + paperH / unitMM;
    } else { x0 = 0; y0 = 0; x1 = 420; y1 = 297; }
    // if paper size known and limits roughly match the other orientation, keep limits
    const widthMM = (x1 - x0) * unitMM, heightMM = (y1 - y0) * unitMM;
    const viewports = realVps.filter(v => !((v.statusBitFlags || 0) & 0x20000) && v.width > 0 && v.height > 0).map(v => {
      const vdir = pt3(v.viewDirection); if (!(Math.hypot(...vdir) > 1e-12)) vdir[2] = 1;
      const frozen = new Set((v.frozenLayerIds || []).map(h => layersByHandle.get(String(h).toUpperCase())).filter(Boolean).map(l => l.name));
      return {
        entity: v,
        center: [v.viewportCenter.x, v.viewportCenter.y], w: v.width, h: v.height,
        dir: vdir, twist: v.viewTwistAngle || 0, target: pt3(v.targetPoint),
        viewCenter: [v.displayCenter.x, v.displayCenter.y], viewHeight: v.viewHeight,
        frozen, clipHandle: (v.statusBitFlags & 0x10000) ? v.clippingBoundaryId : null,
        visualStyle: v.visualStyleId && visualStyleName ? visualStyleName(v.visualStyleId) : null,
        renderMode: v.renderMode, shadePlotMode: v.shadePlotMode,
      };
    });
    sheets.push({
      name: lay.layoutName || 'Layout', kind: 'layout', layout: lay,
      unitMM, origin: [x0, y0], widthMM, heightMM,
      ctb: ps.currentStyleSheet || '',
      getPaperPrims: () => drawing.compileBlockRecord({ entities: others }, 'paper'),
      getModelPrims: getModel,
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
