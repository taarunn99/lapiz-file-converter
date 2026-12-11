// Inspect: tap (or click) anything on the drawing to see what it is, in plain words: kind of object, layer, colour,
// real length, area, radius in the drawing's units and in metres, block name and its attributes.
// Drags still move the sheet. With a mouse, what a click would pick is outlined as the pointer moves.
import { esc, el, fmtNum, fmtLength, fmtArea, cssColor, strokeOutline, unitsInfo } from './util.js';
import { iconHTML } from './icons.js';
import { setLayerVisible, isolateLayer, layerShortName } from './layers.js';
import { luprecOf, SNAP_NAMES } from './measure/calc.js';
import './totals.css';

const NAMES = {
  LINE: ['Line', 'A straight line'], LWPOLYLINE: ['Polyline', 'Joined lines and arcs drawn as one object'],
  POLYLINE: ['Polyline', 'Joined lines drawn as one object'], '2DPOLYLINE': ['Polyline', 'Joined lines drawn as one object'],
  '3DPOLYLINE': ['3D polyline', 'Joined lines in 3D'], CIRCLE: ['Circle', ''], ARC: ['Arc', 'Part of a circle'],
  ELLIPSE: ['Ellipse', ''], SPLINE: ['Curve (spline)', 'A smooth curve'], TEXT: ['Text', ''], MTEXT: ['Text', 'A paragraph of text'],
  ATTRIB: ['Block text (attribute)', 'A value stored in a block, such as a door number'], ATTDEF: ['Attribute label', ''],
  INSERT: ['Symbol (block)', 'A shape drawn once and used many times, such as a door or a drain'], HATCH: ['Filled area (hatch)', 'A patterned or solid fill'],
  DIMENSION: ['Dimension', 'A measurement written on the drawing'], LEADER: ['Leader', 'An arrow pointing at a note'],
  MLEADER: ['Leader note', 'An arrow with a note'], MULTILEADER: ['Leader note', 'An arrow with a note'],
  SOLID: ['Filled shape', ''], '3DFACE': ['3D face', ''], '3DSOLID': ['3D solid', 'A 3D object'], REGION: ['Region', 'A flat closed area'],
  POINT: ['Point', ''], XLINE: ['Construction line', 'A line with no ends'], RAY: ['Ray', 'A line with one end'],
  VIEWPORT: ['View on the sheet (viewport)', 'A window on the sheet that shows part of the drawing at a scale'], IMAGE: ['Picture', ''], WIPEOUT: ['Wipeout', 'A white mask'],
  TABLE: ['Table', ''], ACAD_TABLE: ['Table', ''], OLE2FRAME: ['Embedded object', 'For example an Excel table'], MLINE: ['Multiline', 'Parallel lines'],
};
const ACI_NAMES = { 1: 'Red', 2: 'Yellow', 3: 'Green', 4: 'Cyan', 5: 'Blue', 6: 'Magenta', 7: 'Black or white', 8: 'Dark grey', 9: 'Light grey' };

const S = new WeakMap();
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { ix: null, ixKey: '', loading: null, sel: null, hover: null, hits: [], hitAt: null, pt: null }; S.set(ctx, s); } return s; };
const has = (ctx, f) => typeof ctx.engine[f] === 'function';

async function index(ctx, onProgress) {
  const s = st(ctx);
  const key = ctx.sheetIdx + '|' + (ctx.doc.modelPaper || 'auto');
  if (s.ixKey === key && s.ix) return s.ix;
  if (s.ixKey === key && s.loading) return s.loading;
  s.ixKey = key; s.ix = null;
  s.loading = Promise.resolve(ctx.engine.getQueryIndex(ctx.doc, ctx.sheetIdx, { onProgress })).then(ix => { if (s.ixKey === key) s.ix = ix; return ix; });
  return s.loading;
}
const tolMM = (ctx, ev) => (ev && ev.pointerType === 'mouse' ? 6 : 14) / ctx.viewer.pxPerMM();

function colourText(c, layerName) {
  if (!c) return { text: '', css: null };
  const name = c.aci != null && ACI_NAMES[c.aci] ? ACI_NAMES[c.aci] : c.aci != null && c.aci > 0 && c.aci < 256 ? 'Colour ' + c.aci : c.rgb != null ? 'Custom colour' : '';
  const how = c.how === 'ByLayer' ? 'from its layer' + (layerName ? ' ' + layerName : '') : c.how === 'ByBlock' ? 'from the block it is in' : 'set on the object';
  return { text: (name ? name + ', ' : '') + how, css: c.rgb != null ? cssColor(c.rgb) : null };
}

function rowsFor(info, units) {
  const g = info.geom || {};
  const sp = info.space;
  const rows = [];
  const len = (label, v, help) => { if (v == null || !isFinite(v)) return; const f = fmtLength(v, units, sp); rows.push({ label, value: f.main, sub: f.metric, help, big: true }); };
  const area = (label, v) => { if (v == null || !isFinite(v)) return; const f = fmtArea(v, units, sp); rows.push({ label, value: f.main, sub: f.metric, big: true }); };
  if (g.text != null && g.text !== '') rows.push({ label: 'Text', value: g.text, text: true });
  // a dimension: the value AutoCAD stored when it was drawn
  if (g.measurement != null && isFinite(g.measurement)) {
    if (g.angleDeg != null) rows.push({ label: 'Measured angle', value: fmtNum(g.angleDeg, 4) + '°', big: true });
    else len('Measured value', g.measurement, 'The value AutoCAD stored for this dimension');
  }
  if (g.area != null) area('Area', g.area);
  if (g.length != null && g.measurement == null) len(g.closed || info.type === 'CIRCLE' ? 'Length all round' : 'Length', g.length);
  if (g.perimeter != null && g.perimeter !== g.length) len('Perimeter', g.perimeter);
  if (g.radius != null) len('Radius', g.radius);
  if (g.diameter != null) len('Diameter', g.diameter);
  if (g.totalAngleDeg != null) rows.push({ label: 'Angle', value: fmtNum(g.totalAngleDeg, 3) + '°', sub: g.startAngleDeg != null ? `from ${fmtNum(g.startAngleDeg, 2)}° to ${fmtNum(g.endAngleDeg, 2)}°` : '' });
  if (g.vertices != null) rows.push({ label: 'Corners', value: fmtNum(Array.isArray(g.vertices) ? g.vertices.length : g.vertices, 0) + (g.closed ? ', closed shape' : ', open') });
  else if (g.closed != null && info.type !== 'CIRCLE') rows.push({ label: 'Shape', value: g.closed ? 'Closed' : 'Open' });
  if (g.rotationDeg != null && Math.abs(g.rotationDeg) > 1e-9) rows.push({ label: 'Turned', value: fmtNum(g.rotationDeg, 2) + '°' });
  if (g.scale && (g.scale.x !== 1 || g.scale.y !== 1)) rows.push({ label: 'Symbol size', value: `${fmtNum(g.scale.x, 4)} × ${fmtNum(g.scale.y, 4)}`, sub: g.scale.x < 0 || g.scale.y < 0 ? 'Mirrored' : '' });
  const pt = (q) => { const p = Array.isArray(q) ? { x: q[0], y: q[1], z: q[2] || 0 } : q; return p ? `X ${fmtNum(p.x, 2)}, Y ${fmtNum(p.y, 2)}${p.z ? ', Z ' + fmtNum(p.z, 2) : ''}` : ''; }; // engine points are [x, y, z]
  if (g.center) rows.push({ label: 'Centre', value: pt(g.center), small: true });
  if (g.insertPoint) rows.push({ label: 'Placed at', value: pt(g.insertPoint), small: true });
  if (g.start && g.end && !g.closed) { rows.push({ label: 'Starts at', value: pt(g.start), small: true }); rows.push({ label: 'Ends at', value: pt(g.end), small: true }); }
  return rows;
}

// The point tapped, as AutoCAD's ID command gives it: X, Y (and Z when not 0) in the drawing's units, with LUPREC
// decimals. Snapped to an object point it is exact (model coordinates also through a view of a sheet); a free point
// is the point under the finger, marked approximate.
function pointText(ctx, p) {
  const lp = luprecOf(ctx.doc);
  const f = (v) => { const t = v.toFixed(lp); return Number(t) === 0 ? (0).toFixed(lp) : t; };
  return `X ${f(p.x)}   Y ${f(p.y)}${Math.abs(p.z) > 1e-12 ? '   Z ' + f(p.z) : ''}`;
}
function pointHTML(ctx, p) {
  if (!p) return '';
  const paper = p.space === 'paper';
  const u = paper ? 'paper mm' : unitsInfo(ctx.doc.units).short;
  let view = '';
  if (!paper && p.viewportId != null && typeof ctx.engine.getSheetInfo === 'function') {
    try { const vp = (ctx.engine.getSheetInfo(ctx.doc, ctx.sheetIdx).viewports || []).find(v => v.id === p.viewportId); if (vp && vp.scaleText) view = ` through the view at ${vp.scaleText}`; } catch (e) { /* no scale */ }
  }
  const how = p.snapped ? `${SNAP_NAMES[p.kind] || 'On the drawing'}${p.exact ? ', exact' : ', on a curve, very close'}` : (p.overlap ? 'Two views overlap here: read on the paper, approximate' : 'Not on a corner or end: approximate');
  const where = paper ? 'coordinates on the sheet itself (paper)' : `drawing coordinates (Model)${view}`;
  return `<div class="in-pt" title="The point you tapped, like AutoCAD's ID command"><div class="in-pt-r"><p class="in-pt-v">${esc(pointText(ctx, p))} <span class="in-pt-u">${esc(u)}</span></p><button class="btn small ghost in-pt-copy" type="button" title="Copy X, Y${Math.abs(p.z) > 1e-12 ? ', Z' : ''}" aria-label="Copy the coordinates">${iconHTML('table')}<span>Copy</span></button></div>
    <p class="in-pt-s ${p.snapped && p.exact ? 'ok' : 'warn'}">Point here: ${esc(how)}</p><p class="in-pt-s">Like AutoCAD ID, ${esc(where)}</p></div>`;
}
function wirePoint(ctx, box) {
  const s = st(ctx), b = box.querySelector('.in-pt-copy');
  if (!b || !s.pt) return;
  b.onclick = async () => {
    const p = s.pt, lp = luprecOf(ctx.doc);
    const t = [p.x, p.y].concat(Math.abs(p.z) > 1e-12 ? [p.z] : []).map(v => v.toFixed(lp)).join(',');
    try { await navigator.clipboard.writeText(t); ctx.ui.toast('Copied ' + t, false, 'ok'); } catch (e) { ctx.ui.toast('Copying is not allowed in this browser.', true); }
  };
}

function renderInfo(ctx, box, info) {
  const s = st(ctx);
  const units = ctx.doc.units || null;
  const [name, help] = NAMES[info.type] || [info.type ? info.type.charAt(0) + info.type.slice(1).toLowerCase() : 'Object', ''];
  const title = info.insert && info.type === 'INSERT' ? 'Symbol: ' + info.insert.name : name;
  const col = colourText(info.color, '');
  const rows = rowsFor(info, units);
  const u = unitsInfo(units);
  const where = info.space === 'paper' ? 'Drawn on the sheet itself (paper), sizes are paper millimetres'
    : info.viewportId != null && ctx.sheet && ctx.sheet.kind !== 'model' ? 'Part of the drawing, seen through a viewport' : 'Part of the drawing (Model)';
  let html = `<div class="in-head"><div class="in-kind"><strong>${esc(title)}</strong>${help ? `<span>${esc(help)}</span>` : ''}</div></div>`;
  html += pointHTML(ctx, s.pt);
  if (rows.length) {
    html += '<dl class="in-rows">' + rows.map(r => `<div class="in-row${r.big ? ' big' : ''}${r.small ? ' small' : ''}"><dt>${esc(r.label)}</dt><dd>${r.text ? `<span class="in-text">${esc(r.value)}</span>` : esc(r.value)}${r.sub ? `<span class="in-sub">${esc(r.sub)}</span>` : ''}</dd></div>`).join('') + '</dl>';
  }
  if (info.note || info.err) html += `<p class="tp-note warn">${iconHTML('info')} ${esc(info.note || info.err)}</p>`;
  else if (info.exact === false && rows.some(r => r.big)) html += `<p class="tp-note warn">${iconHTML('info')} These sizes are approximate (worked out from the curve as drawn).</p>`;
  // block
  const ins = info.insert;
  if (ins) {
    const atts = (ins.attributes || []).filter(a => a && (a.tag || a.value));
    if (info.type !== 'INSERT') html += `<div class="in-sec"><p class="in-sec-h">${iconHTML('tool-blocks')} Part of the symbol <strong>${esc(ins.name)}</strong></p></div>`;
    if (atts.length) html += `<div class="in-sec"><p class="in-sec-h">Values in this symbol</p><dl class="in-atts">${atts.map(a => `<div><dt>${esc(a.tag)}</dt><dd>${esc(a.value)}</dd></div>`).join('')}</dl></div>`;
  }
  if (info.blockPath && info.blockPath.length > 1) html += `<p class="tp-note">Inside: ${info.blockPath.map(b => esc(b.name)).join(' › ')}</p>`;
  // layer and look
  html += `<dl class="in-rows in-look">
    <div class="in-row"><dt>Layer</dt><dd class="in-layer"><span class="in-lname" title="${esc(info.layer || '0')}">${esc(layerShortName(info.layer || '0'))}</span>${info.effectiveLayer && info.effectiveLayer !== info.layer ? `<span class="in-sub">shown with the symbol's layer ${esc(info.effectiveLayer)}</span>` : ''}</dd></div>
    ${col.text ? `<div class="in-row"><dt>Colour</dt><dd>${col.css ? `<span class="tp-swatch" data-css="background:${col.css}"></span>` : ''}${esc(col.text)}</dd></div>` : ''}
    ${info.linetype ? `<div class="in-row"><dt>Line style</dt><dd>${esc(/^continuous$/i.test(info.linetype) ? 'Solid' : info.linetype === 'ByLayer' ? 'From its layer' : info.linetype)}</dd></div>` : ''}
    ${info.lineweightMM != null && info.lineweightMM >= 0 ? `<div class="in-row"><dt>Line thickness</dt><dd>${fmtNum(info.lineweightMM, 2)} mm when printed</dd></div>` : ''}
    <div class="in-row small"><dt>Where</dt><dd>${esc(where)}</dd></div>
    ${info.space !== 'paper' ? `<div class="in-row small"><dt>Units</dt><dd>${esc(u.long)}</dd></div>` : ''}
  </dl>
  <div class="tp-row-actions in-actions">
    <button class="btn small in-hide" type="button">${iconHTML('eye-off')}<span>Hide this layer</span></button>
    <button class="btn small in-only" type="button">${iconHTML('target')}<span>Only this layer</span></button>
  </div>
  <div class="tp-row-actions">
    <button class="btn small ghost in-copy" type="button">${iconHTML('table')}<span>Copy details</span></button>
    ${s.hits.length > 1 ? `<button class="btn small ghost in-next" type="button">${iconHTML('reset')}<span>Something else here (${s.hits.length - 1})</span></button>` : ''}
  </div>
  ${info.handle ? `<p class="in-handle">AutoCAD handle ${esc(info.handle)}</p>` : ''}`;
  box.innerHTML = html;
  const canLayers = typeof ctx.engine.setLayerOverrides === 'function';
  const lay = info.effectiveLayer || info.layer;
  box.querySelector('.in-actions').hidden = !canLayers || !lay;
  box.querySelector('.in-hide').onclick = () => { setLayerVisible(ctx, lay, false); clear(ctx); ctx.ui.toast(`Layer ${layerShortName(lay)} is hidden. Show it again in Layers.`); };
  box.querySelector('.in-only').onclick = () => { isolateLayer(ctx, lay); ctx.ui.toast(`Only layer ${layerShortName(lay)} is shown. Tap Show all in Layers to bring the rest back.`); };
  box.querySelector('.in-copy').onclick = async () => {
    const lines = [title, ...(s.pt ? ['Point: ' + pointText(ctx, s.pt) + (s.pt.snapped && s.pt.exact ? '' : ' (approximate)')] : []), ...rows.map(r => `${r.label}: ${r.value}${r.sub ? ' (' + r.sub + ')' : ''}`), `Layer: ${info.layer}`, col.text ? 'Colour: ' + col.text : '', ins && ins.attributes && ins.attributes.length ? ins.attributes.map(a => `${a.tag}: ${a.value}`).join('\n') : ''].filter(Boolean);
    try { await navigator.clipboard.writeText(lines.join('\n')); ctx.ui.toast('Details copied.', false, 'ok'); } catch (e) { ctx.ui.toast('Copying is not allowed in this browser.', true); }
  };
  const nx = box.querySelector('.in-next');
  if (nx) nx.onclick = () => { const k = (s.hits.findIndex(h => h.id === s.sel.id) + 1) % s.hits.length; select(ctx, s.hits[k].id); };
  wirePoint(ctx, box);
}

function emptyState(box, phone, msg) {
  box.innerHTML = `<div class="tp-empty">${iconHTML('tool-inspect')}<strong>${esc(msg || (phone ? 'Tap a line, text or shape' : 'Click a line, text or shape'))}</strong>
    <span>You will see what it is, its layer, and its real length or area.</span></div>`;
}

function clear(ctx) { const s = st(ctx); s.sel = null; s.hits = []; s.pt = null; if (s.box) emptyState(s.box, ctx.isPhone); ctx.viewer.requestOverlay(); }

async function select(ctx, id) {
  const s = st(ctx);
  const ix = s.ix;
  if (!ix) return;
  let info = null, outline = [];
  try { info = ix.info(id); outline = ix.outline(id) || []; } catch (e) { console.error(e); }
  if (!info) { clear(ctx); return; }
  s.sel = { id, info, outline };
  ctx.viewer.requestOverlay();
  if (!s.box || !s.box.isConnected) {
    // panel was closed: open it again with the result
    const box = el('div', 'tpanel-content'); s.box = box;
    ctx.ui.showPanel('Inspect', box, { icon: 'tool-inspect' });
  }
  renderInfo(ctx, s.box, info);
}

async function pick(ctx, ev) {
  const s = st(ctx);
  if (!has(ctx, 'getQueryIndex')) return;
  let ix = s.ix;
  if (!ix) {
    if (s.box) s.box.innerHTML = '<div class="tp-empty"><strong>Getting the drawing ready</strong><span class="in-prog">Reading every object on this sheet, one moment.</span></div>';
    ix = await index(ctx, (p) => { const e = s.box && s.box.querySelector('.in-prog'); if (e && p && p.fraction != null) e.textContent = `Reading every object on this sheet: ${Math.round(p.fraction * 100)}%`; });
  }
  let hits = [];
  try { hits = ix.hitTest(ev.xmm, ev.ymm, tolMM(ctx, ev), { limit: 8 }) || []; } catch (e) { console.error(e); }
  s.pt = null;
  if (typeof ctx.engine.idPoint === 'function') { try { s.pt = ctx.engine.idPoint(ix, ev.xmm, ev.ymm, tolMM(ctx, ev)); } catch (e) { console.error(e); } }
  if (!hits.length) {
    s.sel = null; s.hits = [];
    if (s.box) { emptyState(s.box, ctx.isPhone, 'Nothing here. Tap right on a line or a letter.'); if (s.pt) { s.box.insertAdjacentHTML('afterbegin', pointHTML(ctx, s.pt)); wirePoint(ctx, s.box); } }
    ctx.viewer.requestOverlay();
    return;
  }
  // tapping the same place again picks the next object under the finger
  const same = s.hitAt && Math.hypot(s.hitAt.sx - ev.sx, s.hitAt.sy - ev.sy) < 6 && s.sel;
  s.hits = hits; s.hitAt = { sx: ev.sx, sy: ev.sy };
  let k = 0;
  if (same) { const i = hits.findIndex(h => h.id === s.sel.id); k = i >= 0 ? (i + 1) % hits.length : 0; }
  await select(ctx, hits[k].id);
}

export default {
  id: 'inspect', label: 'Inspect', icon: 'tool-inspect', key: 'i', kind: 'pointer',
  hint: { mouse: 'Click any line, text or shape to see what it is', touch: 'Tap any line, text or shape to see what it is' },
  panel(box, ctx) {
    const s = st(ctx);
    s.box = box;
    if (!has(ctx, 'getQueryIndex')) {
      box.innerHTML = '<div class="tp-empty">' + iconHTML('tool-inspect') + '<strong>Inspect is not ready in this version</strong><span>It will show what any line or text is. Please check again after the next update.</span></div>';
      return () => { s.box = null; };
    }
    if (s.sel) renderInfo(ctx, box, s.sel.info); else emptyState(box, ctx.isPhone);
    index(ctx).catch(e => console.error(e)); // start reading the sheet now
    return () => { if (s.box === box) s.box = null; };
  },
  activate() {},
  deactivate(ctx) { const s = st(ctx); s.sel = null; s.hover = null; s.hits = []; s.pt = null; },
  onSheet(ctx) { const s = st(ctx); s.sel = null; s.hover = null; s.hits = []; s.pt = null; s.ix = null; s.ixKey = ''; if (s.box) emptyState(s.box, ctx.isPhone); },
  onPointer(ev, ctx) {
    const s = st(ctx);
    if (ev.type === 'tap') { pick(ctx, ev); return false; }
    if (ev.type === 'hover') {
      if (!s.ix) return false;
      let h = null;
      try { const r = s.ix.hitTest(ev.xmm, ev.ymm, tolMM(ctx, ev), { limit: 1 }); h = r && r[0] ? r[0].id : null; } catch (e) { h = null; }
      if (h !== (s.hover && s.hover.id)) { s.hover = h != null ? { id: h, outline: s.ix.outline(h) } : null; ctx.viewer.requestOverlay(); }
      return false;
    }
    if (ev.type === 'leave' && s.hover) { s.hover = null; ctx.viewer.requestOverlay(); }
    return false;
  },
  onKey(e, ctx) {
    const s = st(ctx);
    if (e.key === 'Escape' && s.sel) { clear(ctx); return true; }
    return false;
  },
  drawOverlay(g, ctx) {
    if (ctx.activeTool !== 'inspect') return;
    const s = st(ctx);
    if (s.hover && (!s.sel || s.hover.id !== s.sel.id)) strokeOutline(g, ctx, s.hover.outline, { color: 'rgba(19, 67, 192, .75)', halo: 'rgba(19, 67, 192, .12)', width: 1.5, haloWidth: 6 });
    if (s.sel) strokeOutline(g, ctx, s.sel.outline, { color: '#1343c0', halo: 'rgba(19, 67, 192, .25)', width: 2.25, haloWidth: 9 });
    if (s.pt) {
      // the point read: a square on an object point (exact), a ring for a free point (approximate)
      const q = ctx.viewer.sheetToScreen(s.pt.xmm, s.pt.ymm), ok = s.pt.snapped && s.pt.exact, c = ok ? '#0f7a4f' : '#a86400';
      g.lineWidth = 4; g.strokeStyle = 'rgba(255, 255, 255, .9)';
      if (ok) g.strokeRect(q.x - 6, q.y - 6, 12, 12); else { g.beginPath(); g.arc(q.x, q.y, 7, 0, Math.PI * 2); g.stroke(); }
      g.lineWidth = 2; g.strokeStyle = c;
      if (ok) g.strokeRect(q.x - 6, q.y - 6, 12, 12); else { g.beginPath(); g.arc(q.x, q.y, 7, 0, Math.PI * 2); g.stroke(); }
      g.beginPath(); g.moveTo(q.x - 11, q.y); g.lineTo(q.x - 3, q.y); g.moveTo(q.x + 3, q.y); g.lineTo(q.x + 11, q.y); g.moveTo(q.x, q.y - 11); g.lineTo(q.x, q.y - 3); g.moveTo(q.x, q.y + 3); g.lineTo(q.x, q.y + 11); g.stroke();
    }
  },
};
