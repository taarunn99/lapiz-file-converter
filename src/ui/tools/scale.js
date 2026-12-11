// Scale readout: always on the drawing, bottom left. Shows the drawing's scale where the pointer (or the middle
// of the screen) is, for example "1:100" inside a layout viewport, a scale bar that stays true while zooming, the
// drawing units and, with a mouse, the pointer's coordinates in drawing units. Tapping a viewport on a layout in
// View mode shows its outline and scale for a moment. Tapping the readout opens "Scale and units".
// Views (viewports) that show nothing on the sheet (an empty or fully clipped window, often left under the real
// one) are left out of the list ("1 empty view hidden") and never give the readout its scale. The sheet's own scale
// text (title block "N.T.S", "As shown", "1:100") is compared with the views' real scales in plain words.
import { esc, fmtNum, unitsInfo, el } from './util.js';
import { iconHTML } from './icons.js';
import { layersVersion } from './layers.js';
import './lists.css';

const SINGULAR = { millimetres: 'millimetre', centimetres: 'centimetre', decimetres: 'decimetre', metres: 'metre', kilometres: 'kilometre', micrometres: 'micrometre', inches: 'inch', feet: 'foot', yards: 'yard', miles: 'mile' };
const S = new WeakMap(); // ctx -> state
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { info: null, infoKey: '', pointer: null, flash: null, raf: 0 }; S.set(ctx, s); } return s; };

function unitsOf(ctx) {
  const d = ctx.doc;
  if (!d) return null;
  if (!d.units && ctx.engine.getSheetInfo) { try { ctx.engine.getSheetInfo(d, ctx.sheetIdx); } catch (e) { /* ignore */ } }
  return d.units || null;
}
function sheetInfo(ctx) {
  const s = st(ctx);
  const key = ctx.sheetIdx + '|' + (ctx.doc && ctx.doc.modelPaper || 'auto');
  if (s.infoKey !== key) {
    s.infoKey = key; s.info = null;
    if (typeof ctx.engine.getSheetInfo === 'function') { try { s.info = ctx.engine.getSheetInfo(ctx.doc, ctx.sheetIdx); } catch (e) { console.warn(e); } }
  }
  return s.info;
}
const inRect = (r, x, y) => r && x >= Math.min(r.x0, r.x1) && x <= Math.max(r.x0, r.x1) && y >= Math.min(r.y0, r.y1) && y <= Math.max(r.y0, r.y1);
function pointInPoly(poly, x, y) {
  let inside = false;
  for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
    const [xa, ya] = poly[a], [xb, yb] = poly[b];
    if ((ya > y) !== (yb > y) && x < (xb - xa) * (y - ya) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}
// The viewport of a layout at a sheet point (the topmost one), or null for the paper itself. empty: indexes of
// views known to show nothing (left out).
export function viewportAt(info, x, y, empty = null) {
  if (!info || !info.viewports) return null;
  const list = info.viewports.filter((v, i) => v.on !== false && !(empty && empty.has(i)) && inRect(v.rect, x, y) && (!v.clip || v.clip.length < 3 || pointInPoly(v.clip, x, y)));
  return list.length ? list[list.length - 1] : null;
}

// Views of a layout that show nothing: the query index counts the objects each view sees (ix.perView, views in the
// order of getSheetInfo); a view whose objects are all cut away (a block's clip, XCLIP) shows nothing too, checked
// along each object's outline with the index's own visibility test when it offers one.
function emptyKey(ctx) { return ctx.sheetIdx + '|' + (ctx.doc && ctx.doc.modelPaper || 'auto') + '|' + layersVersion(ctx); }
export function emptyViewsOf(ix, nViews) {
  const out = new Set();
  const pv = ix && ix.perView;
  if (!pv) return out;
  const precise = typeof ix.geom === 'function' && typeof ix.visible === 'function' && typeof ix.outline === 'function' && !!ix.oView;
  const shows = new Array(nViews).fill(false);
  const todo = new Set();
  for (let i = 0; i < nViews; i++) if (pv[i] > 0) { if (precise) todo.add(i); else shows[i] = true; }
  for (let id = 0; id < ix.n && todo.size; id++) {
    const vi = ix.oView[id];
    if (!todo.has(vi)) continue;
    let G = null;
    try { G = ix.geom(id); } catch (e) { G = null; }
    if (!G || !G.v || !(G.v.s > 0)) { shows[vi] = true; todo.delete(vi); continue; }
    const v = G.v;
    let ol = null;
    try { ol = ix.outline(id) || []; } catch (e) { ol = []; }
    // an object without an outline to test (a picture, for example) counts as shown
    if (!ol.some(pl => pl && pl.length)) { shows[vi] = true; todo.delete(vi); continue; }
    let vis = false;
    for (const pl of ol) {
      for (let k = 0; k < pl.length && !vis; k++) {
        const a = pl[k], b = pl[k + 1] || a, steps = b === a ? 1 : 16;
        for (let j = 0; j < steps && !vis; j++) {
          const X = a[0] + (b[0] - a[0]) * j / steps, Y = a[1] + (b[1] - a[1]) * j / steps;
          if (ix.visible(G, [(X - v.t[0]) / v.s, (Y - v.t[1]) / v.s])) vis = true;
        }
      }
      if (vis) break;
    }
    if (vis) { shows[vi] = true; todo.delete(vi); }
  }
  for (let i = 0; i < nViews; i++) if (!shows[i]) out.add(i);
  return out;
}
async function findEmptyViews(ctx) {
  const s = st(ctx);
  const key = emptyKey(ctx);
  if (s.empty && s.empty.key === key) return s.empty.set;
  if (s.emptyP && s.emptyP.key === key) return s.emptyP.p;
  const info = sheetInfo(ctx);
  if (!info || info.kind !== 'layout' || typeof ctx.engine.getQueryIndex !== 'function') return null;
  const p = (async () => {
    const ix = await ctx.engine.getQueryIndex(ctx.doc, ctx.sheetIdx, {});
    const set = emptyViewsOf(ix, info.viewports.length);
    // a sheet whose every view shows nothing keeps them all listed (nothing better to say)
    if (set.size === info.viewports.length) set.clear();
    if (emptyKey(ctx) === key) { s.empty = { key, set }; later(ctx); }
    return set;
  })();
  s.emptyP = { key, p };
  p.catch(() => { if (s.emptyP && s.emptyP.p === p) s.emptyP = null; });
  return p;
}
const knownEmpty = (ctx) => { const s = st(ctx); return s.empty && s.empty.key === emptyKey(ctx) ? s.empty.set : null; };

// Scale written on the sheet (title block "Original Scale: N.T.S", "As Shown", view titles "SCALE 1:50"), found
// with Find: whole lines that are only a scale.
const SCALE_TEXT = /^\s*(?:(?:original\s+)?scale\s*[:=]?\s*)?(n\.?\s?t\.?\s?s\.?|not\s+to\s+scale|as\s+shown|as\s+indicated|1\s*:\s*\d+(?:[.,]\d+)?)\s*(?:@\s*a\d)?\s*$/i;
export function scaleTextKind(t) {
  const m = SCALE_TEXT.exec(String(t || ''));
  if (!m) return null;
  const v = m[1].replace(/\s+/g, ' ').trim();
  if (/^n/i.test(v)) return { kind: 'nts', text: v };
  if (/^as/i.test(v)) return { kind: 'shown', text: v };
  return { kind: 'ratio', text: v.replace(/\s/g, ''), ratio: parseFloat(v.split(':')[1].replace(',', '.')) };
}
async function sheetScaleTexts(ctx) {
  if (typeof ctx.engine.findText !== 'function') return [];
  const out = new Map();
  for (const q of ['N.T.S', 'NTS', 'not to scale', 'as shown', 'as indicated', '1:']) {
    let res = [];
    try { res = await ctx.engine.findText(ctx.doc, q, { sheets: [ctx.sheetIdx] }) || []; } catch (e) { res = []; }
    for (const r of res) {
      if (r.space && r.space !== 'paper') continue;
      const k = scaleTextKind(r.text);
      if (k && !out.has(k.text.toUpperCase())) out.set(k.text.toUpperCase(), k);
    }
    await new Promise(r => setTimeout(r, 0));
  }
  return [...out.values()];
}
// One plain sentence: the scale the sheet's text gives against the views' real scales.
export function titleScaleNote(found, viewScales) {
  const list = [...new Set(viewScales)], n = viewScales.length;
  const views = list.length ? list.slice(0, 4).join(', ').replace(/, ([^,]*)$/, ' and $1') + (list.length > 4 ? ' and more' : '') : '';
  const viewsPart = views ? `The ${n === 1 ? 'view is' : n + ' views are'} drawn at ${views}: worked out from the drawing itself, so measurements here are exact.` : 'Use the scale bar or measure to read real sizes.';
  if (!found.length) return list.length ? `The title block may give another scale, or none. ${viewsPart}` : '';
  const nts = found.find(f => f.kind === 'nts'), shown = found.find(f => f.kind === 'shown'), ratios = found.filter(f => f.kind === 'ratio');
  const said = found.slice(0, 3).map(f => '“' + f.text + '”').join(' and ');
  if (nts) return `The title block says ${said} (not to scale). ${viewsPart}`;
  if (shown && !ratios.length) return `The title block says ${said}: each view has its own scale, listed here. ${viewsPart}`;
  if (ratios.length && list.length && ratios.every(r => list.includes(r.text))) return `The sheet says ${said}, the same as the ${n === 1 ? 'view' : 'views'} here.`;
  return `The sheet says ${said}. ${viewsPart}`;
}
// Scale of a viewport in plain words. A standard scale (1:100) only when the ratio is one, within 1e-6; any other
// ratio is never rounded to a standard one: "Not a standard scale" with the exact ratio to 2 decimals.
// Uses the engine's fields (vp.standard, vp.ratio = real mm per paper mm) when it gives them.
const STANDARD = [1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500, 750, 1000, 1250, 1500, 2000, 2500, 5000, 10000, 20000, 25000, 50000, 100000];
export function scaleOf(vp, units) {
  if (!vp) return null;
  if (vp.perspective) return { text: '3D view', standard: false, ratio: null, plain: 'A 3D view, it has no scale' };
  const u = unitsInfo(units);
  let ratio = vp.ratio > 0 ? vp.ratio : (vp.unitsPerMM > 0 && u.toMeters != null ? vp.unitsPerMM * u.toMeters * 1000 : null);
  if (!(ratio > 0)) return { text: vp.scaleText || '', standard: !!vp.standard, ratio: null, plain: '' };
  let standard = vp.standard;
  if (standard == null) standard = ratio >= 1 ? STANDARD.some(n => Math.abs(ratio - n) <= n * 1e-6) : STANDARD.some(n => Math.abs(1 / ratio - n) <= n * 1e-6);
  const exact = ratio >= 1 ? '1:' + fmtNum(ratio, 2) : fmtNum(1 / ratio, 2) + ':1';
  const text = standard ? (vp.scaleText || (ratio >= 1 ? '1:' + fmtNum(Math.round(ratio), 0) : fmtNum(Math.round(1 / ratio), 0) + ':1')) : exact;
  const plain = ratio >= 1 ? `1 mm on paper is ${fmtNum(ratio, 2)} mm in reality` : `${fmtNum(1 / ratio, 2)} mm on paper is 1 mm in reality`;
  return { text, standard: !!standard, ratio, plain };
}
// What scale applies at a sheet point: { where, ratio, upm (drawing units per paper mm), space, vp }
function scaleAt(ctx, x, y) {
  const info = sheetInfo(ctx);
  const units = unitsOf(ctx);
  if (!info) return null;
  if (info.kind === 'model') {
    let upm = info.viewports && info.viewports[0] && info.viewports[0].unitsPerMM;
    if (!(upm > 0) && ctx.engine.sheetToWorld) {
      const a = ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, x, y), b = ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, x + 10, y);
      if (a && b) upm = Math.hypot(b.x - a.x, b.y - a.y) / 10;
    }
    return { where: 'Model', ratio: '', upm, space: 'model', vp: null, units };
  }
  const vp = viewportAt(info, x, y, knownEmpty(ctx));
  if (vp) { const sc = scaleOf(vp, units); return { where: 'Viewport', ratio: sc.text, standard: sc.standard, upm: vp.perspective ? null : vp.unitsPerMM, space: 'model', vp, units, perspective: !!vp.perspective }; }
  return { where: 'Sheet', ratio: '1:1', upm: 1, space: 'paper', vp: null, units: { name: 'mm', toMeters: 0.001 } };
}
// A round length for the scale bar, about 90 to 150 CSS px long. Returns { len (drawing units), label, px }.
function niceBar(upm, pxPerMM, units, space) {
  if (!(upm > 0) || !(pxPerMM > 0)) return null;
  const u = space === 'paper' ? unitsInfo({ name: 'mm', toMeters: 0.001 }) : unitsInfo(units);
  const unitsPerPx = upm / pxPerMM;
  const target = 120 * unitsPerPx; // drawing units for about 120 px
  // show metres for metric drawings (mm, cm, m), otherwise the drawing's own unit
  let f = 1, short = u.short;
  if (u.toMeters != null && /^(mm|cm|m|dm)$/.test(u.name)) {
    const m = target * u.toMeters;
    if (m >= 1) { f = u.toMeters; short = 'm'; } else if (m >= 0.01 && u.name !== 'mm') { f = u.toMeters * 100; short = 'cm'; } else { f = u.toMeters * 1000; short = 'mm'; }
    if (m >= 1000) { f = u.toMeters / 1000; short = 'km'; }
  }
  const tv = target * f;
  const p = Math.pow(10, Math.floor(Math.log10(tv)));
  const n = [1, 2, 5, 10].map(k => k * p).reduce((a, b) => (Math.abs(Math.log(b / tv)) < Math.abs(Math.log(a / tv)) ? b : a));
  const len = n / f;
  return { len, value: n, short, px: len / unitsPerPx };
}

function render(ctx) {
  const s = st(ctx);
  s.raf = 0;
  const box = s.box;
  if (!box || !ctx.doc) return;
  const V = ctx.viewer;
  const vr = V.visibleRect();
  const ref = s.pointer || V.screenToSheet((vr.x0 + vr.x1) / 2, (vr.y0 + vr.y1) / 2);
  const sc = ref ? scaleAt(ctx, ref.xmm, ref.ymm) : null;
  if (!sc) { if (!box.hidden) box.hidden = true; return; }
  if (box.hidden) box.hidden = false;
  const bar = niceBar(sc.upm, V.pxPerMM(), sc.units, sc.space);
  const u = unitsInfo(unitsOf(ctx));
  // the page is only touched where something changed (this runs on every frame of a zoom)
  const set = (e, t) => { if (e.textContent !== t) e.textContent = t; };
  set(s.ratioEl, sc.perspective ? '3D view' : (sc.ratio || (sc.space === 'model' ? 'Model' : '')));
  set(s.whereEl, sc.space === 'paper' ? 'Sheet, real paper size'
    : sc.where === 'Viewport' ? (sc.perspective ? 'no scale' : sc.standard ? 'View scale' : 'Not a standard scale')
      : 'Units: ' + u.long);
  const odd = sc.where === 'Viewport' && !sc.standard && !sc.perspective;
  if (s.box.classList.contains('odd') !== odd) s.box.classList.toggle('odd', odd);
  if (bar && !sc.perspective) {
    if (s.barEl.hidden) s.barEl.hidden = false;
    const w = Math.round(bar.px) + 'px';
    if (s.barEl.style.width !== w) s.barEl.style.width = w;
    set(s.barLbl, fmtNum(bar.value, 3) + ' ' + bar.short);
    set(s.barMid, fmtNum(bar.value / 2, 3));
  } else if (!s.barEl.hidden) s.barEl.hidden = true;
  // coordinates of the pointer, in drawing units
  if (s.pointer && ctx.engine.sheetToWorld) {
    let w = null;
    try { w = ctx.engine.sheetToWorld(ctx.doc, ctx.sheetIdx, s.pointer.xmm, s.pointer.ymm); } catch (e) { w = null; }
    if (w) {
      const d = w.space === 'paper' ? 1 : Math.max(0, Math.min(4, Math.ceil(-Math.log10((sc.upm || 1) / Math.max(V.pxPerMM(), 1e-6)))));
      const un = w.space === 'paper' ? 'mm on the sheet' : u.short;
      set(s.xyEl, `X ${fmtNum(w.x, d, true)}   Y ${fmtNum(w.y, d, true)}  ${un}`);
      if (s.xyEl.hidden) s.xyEl.hidden = false;
    } else if (!s.xyEl.hidden) s.xyEl.hidden = true;
  } else if (!s.xyEl.hidden) s.xyEl.hidden = true;
}
const later = (ctx) => { const s = st(ctx); if (!s.raf) s.raf = requestAnimationFrame(() => render(ctx)); };

// "Scale and units" panel: units, this sheet's viewports with their scales (tap to show one).
function openDetails(ctx) {
  const info = sheetInfo(ctx);
  const u = unitsInfo(unitsOf(ctx));
  const box = el('div', 'tpanel-content scale-details');
  const unitLine = u.toMeters != null && u.name !== 'unitless'
    ? `The file says it is drawn in ${esc(u.long)}: one drawing unit is one ${esc(SINGULAR[u.long] || u.long)}. Lengths are shown in ${esc(u.long)}${u.name === 'm' ? '' : ' and in metres'}.`
    : 'The file does not say which unit it uses. Lengths are shown in drawing units; check one known size (a door, a grid line) against a dimension to be sure.';
  let html = `<div class="sd-units"><span class="sd-big">Units: ${esc(u.long)}</span><p class="tp-note">${unitLine}</p></div>`;
  if (info && info.kind === 'layout') {
    const vps = (info.viewports || []).map((v, i) => ({ v, i })).filter(x => x.v.on !== false);
    let empty = knownEmpty(ctx), showEmpty = false, tbNote = null;
    const draw = () => {
      const shown = vps.filter(x => !(empty && empty.has(x.i)));
      const hid = vps.filter(x => empty && empty.has(x.i));
      let h = html;
      h += `<p class="tp-count-line">${shown.length ? (shown.length === 1 ? 'This sheet shows the drawing through 1 view (viewport). Tap it to see where it is.' : `This sheet shows the drawing through ${shown.length} views (viewports). Each view has its own scale. Tap one to see where it is.`) : 'This sheet has no views of the drawing: everything on it is drawn on the paper at real size.'}</p>`;
      const row = (x, n) => {
        const v = x.v, sc = scaleOf(v, unitsOf(ctx));
        const head = sc.standard || v.perspective ? sc.text : 'Not a standard scale';
        const isEmpty = !!(empty && empty.has(x.i));
        const sub = (isEmpty ? 'Shows nothing on this sheet. ' : '') + (sc.standard || v.perspective ? '' : 'About ' + sc.text + '. ') + (sc.plain ? sc.plain + '.' : '') + (v.twistRad ? ' Turned ' + fmtNum(v.twistRad * 180 / Math.PI, 1) + '°.' : '');
        return `<li><button type="button" class="sd-vp${sc.standard ? '' : ' odd'}${isEmpty ? ' empty' : ''}" data-i="${x.i}">${iconHTML('target')}<span class="sd-vp-t"><strong>${isEmpty ? 'Empty view' : 'View ' + n}: ${esc(head)}</strong><span>${esc(sub)}</span></span>${iconHTML('chev-right')}</button></li>`;
      };
      h += '<ul class="tp-list sd-vps">' + shown.map((x, k) => row(x, k + 1)).join('') + (showEmpty ? hid.map(x => row(x, 0)).join('') : '') + '</ul>';
      if (!empty && vps.length > 1) h += '<p class="tp-note sd-check">Checking which views show something...</p>';
      if (hid.length) h += `<p class="tp-note sd-empty-n"><span>${hid.length} empty ${hid.length === 1 ? 'view' : 'views'} hidden: ${hid.length === 1 ? 'it shows' : 'they show'} nothing on this sheet.</span><button class="btn small ghost sd-empty-b" type="button">${showEmpty ? 'Hide' : 'Show'}</button></p>`;
      if (tbNote) h += `<p class="sd-tb">${esc(tbNote)}</p>`;
      if (shown.some(x => !scaleOf(x.v, unitsOf(ctx)).standard && !x.v.perspective)) h += '<p class="tp-note">A view that is not at a standard scale was zoomed by hand in AutoCAD. Measurements are still exact: this tool works them out from the real drawing.</p>';
      box.innerHTML = h;
      box.querySelectorAll('.sd-vp').forEach(b => b.addEventListener('click', () => {
        const v = info.viewports[+b.dataset.i];
        flashViewport(ctx, v);
        ctx.viewer.zoomTo(v.rect, { margin: 32 });
      }));
      const eb = box.querySelector('.sd-empty-b');
      if (eb) eb.onclick = () => { showEmpty = !showEmpty; draw(); };
    };
    draw();
    const viewScales = () => vps.filter(x => !(empty && empty.has(x.i)) && !x.v.perspective).map(x => scaleOf(x.v, unitsOf(ctx)).text).filter(Boolean);
    (async () => {
      if (vps.length > 1) { try { empty = (await findEmptyViews(ctx)) || new Set(); } catch (e) { console.warn(e); empty = new Set(); } }
      else empty = empty || new Set();
      draw();
      let found = [];
      try { found = await sheetScaleTexts(ctx); } catch (e) { found = []; }
      tbNote = titleScaleNote(found, viewScales()) || null;
      draw();
    })();
  } else {
    html += '<p class="tp-count-line">The Model sheet shows the whole drawing. It is not printed to a fixed scale, so use the scale bar or measure to read real sizes.</p>';
    box.innerHTML = html;
  }
  ctx.ui.showPanel('Scale and units', box, { icon: 'ruler', hint: 'The scale bar on the drawing always shows real sizes, whatever the zoom.' });
}
function flashViewport(ctx, vp) {
  const s = st(ctx);
  clearTimeout(s.flashT);
  s.flash = vp;
  ctx.viewer.requestOverlay();
  s.flashT = setTimeout(() => { s.flash = null; ctx.viewer.requestOverlay(); }, 2600);
}

export default {
  id: 'scale', always: true,
  mount(container, ctx) {
    const s = st(ctx);
    const box = el('button', 'scale-readout');
    box.type = 'button';
    box.title = 'Scale and units';
    box.setAttribute('aria-label', 'Scale and units');
    box.innerHTML = `<span class="sr-top"><span class="sr-ratio"></span><span class="sr-where"></span></span>
      <span class="sr-bar"><span class="sr-seg"></span><span class="sr-seg"></span><span class="sr-seg"></span><span class="sr-seg"></span>
      <span class="sr-l0">0</span><span class="sr-mid"></span><span class="sr-lbl"></span></span>
      <span class="sr-xy" hidden></span>`;
    container.appendChild(box);
    s.box = box; s.ratioEl = box.querySelector('.sr-ratio'); s.whereEl = box.querySelector('.sr-where');
    s.barEl = box.querySelector('.sr-bar'); s.barLbl = box.querySelector('.sr-lbl'); s.barMid = box.querySelector('.sr-mid'); s.xyEl = box.querySelector('.sr-xy');
    box.addEventListener('click', () => openDetails(ctx));
    box.hidden = true;
    later(ctx);
    return () => { box.remove(); if (s.raf) cancelAnimationFrame(s.raf); clearTimeout(s.flashT); S.delete(ctx); };
  },
  onView(ctx) { later(ctx); },
  onSheet(ctx) { const s = st(ctx); s.pointer = null; s.flash = null; later(ctx); },
  onPointer(ev, ctx) {
    const s = st(ctx);
    if (ev.type === 'hover') { s.pointer = { xmm: ev.xmm, ymm: ev.ymm }; later(ctx); }
    else if (ev.type === 'leave') { s.pointer = null; later(ctx); }
    else if (ev.type === 'tap') {
      if (ev.pointerType !== 'mouse') { s.pointer = { xmm: ev.xmm, ymm: ev.ymm }; later(ctx); }
      // View mode on a layout: show the tapped viewport and its scale
      if (ctx.activeTool === 'view') {
        const info = sheetInfo(ctx);
        if (info && info.kind === 'layout') { const vp = viewportAt(info, ev.xmm, ev.ymm); if (vp) flashViewport(ctx, vp); }
      }
    }
    return false;
  },
  drawOverlay(g, ctx) {
    const s = st(ctx);
    const vp = s.flash;
    if (!vp) return;
    const V = ctx.viewer;
    const pts = vp.clip && vp.clip.length > 2 ? vp.clip : [[vp.rect.x0, vp.rect.y0], [vp.rect.x1, vp.rect.y0], [vp.rect.x1, vp.rect.y1], [vp.rect.x0, vp.rect.y1]];
    g.beginPath();
    pts.forEach((p, i) => { const q = V.sheetToScreen(p[0], p[1]); if (i) g.lineTo(q.x, q.y); else g.moveTo(q.x, q.y); });
    g.closePath();
    g.fillStyle = 'rgba(174, 143, 65, .08)'; g.fill();
    g.setLineDash([8, 5]); g.lineWidth = 2; g.strokeStyle = '#ae8f41'; g.stroke(); g.setLineDash([]);
    const sc = scaleOf(vp, unitsOf(ctx));
    const label = vp.perspective ? '3D view' : sc.standard ? 'Scale ' + sc.text : 'Not a standard scale, ' + sc.text;
    const top = V.sheetToScreen(Math.min(vp.rect.x0, vp.rect.x1), Math.max(vp.rect.y0, vp.rect.y1));
    g.font = '600 13px system-ui, -apple-system, Segoe UI, sans-serif';
    const w = g.measureText(label).width + 20;
    const x = Math.max(4, top.x), y = Math.max(4, top.y - 30);
    g.fillStyle = '#6b5316';
    g.beginPath(); if (g.roundRect) g.roundRect(x, y, w, 26, 13); else g.rect(x, y, w, 26); g.fill();
    g.fillStyle = '#fff'; g.textBaseline = 'middle'; g.fillText(label, x + 10, y + 13.5);
  },
};
