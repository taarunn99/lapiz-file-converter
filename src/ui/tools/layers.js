// Layers: every layer of the drawing with its colour and how many objects it has; show or hide each one, show only
// one, or show all again. Choices are remembered for this file (in this browser) and go into downloads too, so a
// PDF can be made without, say, the furniture, when "Use my layer choices in downloads" is ticked (otherwise
// downloads stay exactly as the file was saved). "File's settings" puts the screen back as the file was saved.
// Layers that came from an attached drawing (xref) are named after it, "3336 BRS2$0$ID720G 008_Furniture": the list
// shows the layer's own name ("ID720G 008_Furniture") under a heading with the attached drawing's name, and search
// looks at the own name (the full name only when asked), so "furn" finds furniture layers, not every layer of a file
// called "Furniture Layout". A search can be shown alone ("Show only these") or hidden ("Hide these"), and undone.
import { esc, fmtNum, cssColor } from './util.js';
import { iconHTML } from './icons.js';
import { layerLabel } from '../../core/catalog/names.js';
import { totalsView } from './totals-panel.js';
import './lists.css';

const S = new WeakMap();
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { list: null, ov: {}, prevIsolate: null, q: '', full: false, open: null, undo: null, useInDownloads: false }; S.set(ctx, s); } return s; };
const can = (ctx) => typeof ctx.engine.listLayers === 'function' && typeof ctx.engine.setLayerOverrides === 'function';

function layers(ctx) {
  const s = st(ctx);
  if (!s.list) {
    try { s.list = ctx.engine.listLayers(ctx.doc) || []; } catch (e) { console.error(e); s.list = []; }
    for (const L of s.list) L.lb = layerLabel(L.name);
  }
  return s.list;
}
// visible as saved in the drawing (the engine's 'shown' when it gives it: on, thawed)
const savedVisible = (L) => (L.shown != null ? !!L.shown : L.on !== false && !L.frozen);
export const isVisible = (ctx, L) => { const o = st(ctx).ov[L.name]; return o == null ? savedVisible(L) : o; };
// The name to show for a layer: its own name, without the attached drawing's name in front.
export const layerShortName = (name) => layerLabel(name).own;

// changes every time the layers shown change (other tools cache counts and search results by it)
export const layersVersion = (ctx) => st(ctx).version || 0;
function apply(ctx, undo = null) {
  const s = st(ctx);
  s.version = (s.version || 0) + 1;
  s.undo = undo;
  // keep only the changes from the drawing as saved
  const byName = new Map(layers(ctx).map(L => [L.name, L]));
  for (const k of Object.keys(s.ov)) { const L = byName.get(k); if (!L || s.ov[k] === savedVisible(L)) delete s.ov[k]; }
  try { ctx.engine.setLayerOverrides(ctx.doc, { ...s.ov }); } catch (e) { console.error(e); }
  ctx.store.set('layers', Object.keys(s.ov).length ? { ...s.ov } : undefined);
  ctx.viewer.requestRender();
  ctx.viewer.requestOverlay();
  if (s.refresh) s.refresh();
}
export function setLayerVisible(ctx, name, on) {
  if (!can(ctx)) return;
  st(ctx).ov[name] = on; st(ctx).prevIsolate = null;
  apply(ctx);
}
export function isolateLayer(ctx, name) {
  if (!can(ctx)) return;
  const s = st(ctx);
  const prev = { ...s.ov };
  s.prevIsolate = prev;
  const ov = {};
  for (const L of layers(ctx)) ov[L.name] = L.name === name;
  s.ov = ov;
  apply(ctx, { ov: prev, text: `Only the layer ${layerShortName(name)} is shown.` });
}
// Show only these layers (names), or hide them. Undo puts back what was shown before.
function showOnly(ctx, names, text) {
  const s = st(ctx);
  const prev = { ...s.ov };
  const keep = new Set(names);
  const ov = {};
  for (const L of layers(ctx)) ov[L.name] = keep.has(L.name);
  s.ov = ov; s.prevIsolate = null;
  apply(ctx, { ov: prev, text });
}
function hideThese(ctx, names, text) {
  const s = st(ctx);
  const prev = { ...s.ov };
  for (const n of names) s.ov[n] = false;
  s.prevIsolate = null;
  apply(ctx, { ov: prev, text });
}
function undo(ctx) {
  const s = st(ctx);
  if (!s.undo) return;
  s.ov = { ...s.undo.ov }; s.prevIsolate = null;
  apply(ctx);
}
function showAll(ctx) {
  const s = st(ctx);
  const prev = { ...s.ov };
  const ov = {};
  for (const L of layers(ctx)) ov[L.name] = true;
  s.ov = ov; s.prevIsolate = null;
  apply(ctx, { ov: prev, text: 'Every layer is shown, also the ones the drawing hides.' });
}
function reset(ctx) { const s = st(ctx); const prev = { ...s.ov }; s.ov = {}; s.prevIsolate = null; apply(ctx, { ov: prev, text: 'The layers are shown as the file was saved.' }); }
const changedCount = (ctx) => Object.keys(st(ctx).ov).length;
const isolatedName = (ctx) => {
  const vis = layers(ctx).filter(L => isVisible(ctx, L));
  return vis.length === 1 && layers(ctx).length > 1 ? vis[0].name : null;
};

// Why a layer is hidden as saved, in plain words (AutoCAD's "frozen", "off" and "not plotted").
function savedNote(L) {
  if (L.frozen) return { short: 'Frozen: the drawing hides it', long: 'Frozen: the drawing hides this layer everywhere (in AutoCAD a frozen layer is hidden and skipped). You can still show it here: tap the eye.' };
  if (L.on === false) return { short: 'Off: the drawing hides it', long: 'Off: the drawing hides this layer (in AutoCAD the layer is switched off). You can still show it here: tap the eye.' };
  if (L.plot === false) return { short: 'Not printed: hidden as on paper', long: 'Not printed: this layer is set not to print, so it is hidden here as on the printed sheet. You can still show it here: tap the eye.' };
  return null;
}

// Layer search: the own name (what the list shows); with full, the whole name with the attached drawing's name.
export function matchLayers(list, q, full) {
  const t = String(q || '').trim().toLowerCase();
  if (!t) return list.slice();
  return list.filter(L => (full ? L.name : (L.lb || layerLabel(L.name)).own).toLowerCase().includes(t));
}
// Groups for the list: the drawing's own layers first, then one group per attached drawing (A to Z); in each group
// layers A to Z by own name.
export function groupLayers(list) {
  const groups = new Map();
  for (const L of list) {
    const lb = L.lb || layerLabel(L.name);
    const k = lb.from || '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(L);
  }
  const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const keys = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : cmp(a, b)));
  return keys.map(k => ({ from: k || null, layers: groups.get(k).sort((a, b) => cmp((a.lb || layerLabel(a.name)).own, (b.lb || layerLabel(b.name)).own) || cmp(a.name, b.name)) }));
}

// The panel's two views: "Show and hide" (the layer list) and "Quantities" (objects, lengths and areas of layers,
// totals-panel.js). layersPanel(box) builds the list view in box.
const canQty = (ctx) => typeof ctx.engine.layerTotals === 'function' && typeof ctx.engine.sumTotals === 'function';
function withViews(box, ctx, layersPanel) {
  const s = st(ctx);
  box.innerHTML = '<div class="tp-seg ly-views" role="group" aria-label="What the Layers panel shows"><button type="button" data-v="list">Show and hide</button><button type="button" data-v="qty">Quantities</button></div><div class="ly-body"></div>';
  const body = box.querySelector('.ly-body');
  body.dataset.lyView = '1';
  let clean = null;
  const show = () => {
    if (clean) { try { clean(); } catch (e) { console.error(e); } clean = null; }
    box.querySelectorAll('.ly-views button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === (s.view || 'list'))));
    body.innerHTML = '';
    if (s.view === 'qty') {
      const v = totalsView(body, ctx, { layers: () => layers(ctx), isVisible: (L) => isVisible(ctx, L), query: () => s.q || '', setQuery: (q) => { s.q = q; }, version: () => layersVersion(ctx), group: groupLayers });
      s.refresh = v.refresh;
      clean = () => { v.cleanup(); if (s.refresh === v.refresh) s.refresh = null; };
    } else { const c = layersPanel(body); clean = typeof c === 'function' ? c : null; }
  };
  box.querySelector('.ly-views').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b || (s.view || 'list') === b.dataset.v) return; s.view = b.dataset.v; show(); });
  show();
  return () => { if (clean) clean(); };
}

export default {
  id: 'layers', label: 'Layers', icon: 'tool-layers', key: 'l', kind: 'panel',
  hint: 'Show or hide parts of the drawing. Your choice is kept for this file.',
  // put back the layers hidden on an earlier visit
  init(ctx) {
    if (!can(ctx)) return;
    st(ctx).useInDownloads = !!ctx.store.get('layersInDownloads');
    const saved = ctx.store.get('layers');
    if (!saved || typeof saved !== 'object' || !Object.keys(saved).length) return;
    st(ctx).ov = { ...saved };
    apply(ctx);
    const hidden = Object.values(st(ctx).ov).filter(v => v === false).length;
    if (hidden) ctx.ui.toast(`${hidden} ${hidden === 1 ? 'layer is' : 'layers are'} hidden, as you left this drawing. Open Layers to show ${hidden === 1 ? 'it' : 'them'}.`);
  },
  exportOptions(ctx) {
    const s = st(ctx);
    return s.useInDownloads && Object.keys(s.ov).length ? { layerOverrides: { ...s.ov } } : {};
  },
  panel(box, ctx) {
    const s = st(ctx);
    if (!can(ctx)) {
      box.innerHTML = '<div class="tp-empty">' + iconHTML('tool-layers') + '<strong>Layers are not ready in this version</strong><span>Please check again after the next update.</span></div>';
      return;
    }
    if (canQty(ctx) && !box.dataset.lyView && this && this.panel) return withViews(box, ctx, (b) => this.panel(b, ctx));
    const all = layers(ctx);
    const anyXref = all.some(L => L.lb.from);
    box.innerHTML = `
      <div class="ly-summary"><p class="tp-count-line"></p>
        <div class="tp-row-actions"><button class="btn small ly-all" type="button" title="Show every layer, also the ones the drawing hides">${iconHTML('eye')}<span>Show all</span></button>
        <button class="btn small ghost ly-reset" type="button" title="Show the layers as the file was saved">${iconHTML('reset')}<span>File's settings</span></button></div>
        <label class="ly-dl"><input type="checkbox"><span>Use my layer choices in downloads</span></label></div>
      <p class="ly-undo" role="status" aria-live="polite" hidden><span></span><button class="btn small ghost ly-undo-b" type="button">${iconHTML('reset')}<span>Undo</span></button></p>
      <label class="tp-search">${iconHTML('search')}<input type="search" placeholder="Search layers, for example furn or wall" aria-label="Search layers" autocomplete="off" spellcheck="false"></label>
      ${anyXref ? '<label class="ly-full"><input type="checkbox"><span>Also search the attached drawings’ names</span></label>' : ''}
      <div class="ly-bulk" hidden><p class="ly-bulk-n"></p><div class="ly-bulk-b">
        <button class="btn small ly-only-these" type="button">${iconHTML('target')}<span>Show only these</span></button>
        <button class="btn small ly-hide-these" type="button">${iconHTML('eye-off')}<span>Hide these</span></button></div></div>
      <ul class="tp-list ly-list" aria-label="Layers"></ul>`;
    const input = box.querySelector('input[type="search"]'), list = box.querySelector('.ly-list'), count = box.querySelector('.tp-count-line');
    const fullBox = box.querySelector('.ly-full input');
    const bulk = box.querySelector('.ly-bulk'), undoLine = box.querySelector('.ly-undo');
    input.value = s.q || '';
    if (fullBox) fullBox.checked = !!s.full;
    let shown = all;
    const draw = () => {
      const q = (s.q || '').trim();
      shown = matchLayers(all, q, s.full);
      const hidden = all.filter(L => !isVisible(ctx, L)).length;
      const iso = isolatedName(ctx);
      count.textContent = iso ? `Only ${layerShortName(iso)} is shown` : `${fmtNum(all.length, 0)} ${all.length === 1 ? 'layer' : 'layers'}${hidden ? `, ${fmtNum(hidden, 0)} hidden` : ', all shown'}`;
      box.querySelector('.ly-reset').disabled = !changedCount(ctx);
      box.querySelector('.ly-all').disabled = !hidden;
      // the search result as a whole
      bulk.hidden = !q || !shown.length;
      if (q && shown.length) {
        const vis = shown.filter(L => isVisible(ctx, L)).length;
        box.querySelector('.ly-bulk-n').textContent = `${fmtNum(shown.length, 0)} ${shown.length === 1 ? 'layer matches' : 'layers match'} “${q}”${vis < shown.length ? `, ${fmtNum(vis, 0)} shown` : ''}`;
        box.querySelector('.ly-hide-these').disabled = !vis;
      }
      undoLine.hidden = !s.undo;
      if (s.undo) undoLine.querySelector('span').textContent = s.undo.text;
      if (!shown.length) { list.innerHTML = `<li class="tp-empty"><strong>No layer named like “${esc(s.q)}”</strong>${anyXref && !s.full ? '<span>Tick “Also search the attached drawings’ names” to search the whole names.</span>' : ''}</li>`; return; }
      const groups = groupLayers(shown);
      let html = '';
      for (const g of groups) {
        if (anyXref) {
          const head = g.from ? `<span class="ly-g-t">Attached drawing</span><span class="ly-g-n">${esc(g.from)}</span>` : '<span class="ly-g-n">This drawing’s own layers</span>';
          html += `<li class="ly-group"><p class="ly-g-h"${g.from ? ` title="${esc('Layers of the drawing ' + g.from + ', attached to this one (an external reference, xref)')}"` : ''}>${head}<span class="tp-pill">${fmtNum(g.layers.length, 0)}</span></p></li>`;
        }
        for (const L of g.layers) {
          const on = isVisible(ctx, L);
          const note = savedNote(L);
          const ovr = s.ov[L.name];
          const noteText = note ? (ovr === true ? note.short.replace(/: .*/, '') + ' in the drawing, shown here by you' : note.short) : '';
          const open = s.open === L.name;
          const sub = L.lb.inside.length ? `inside ${L.lb.inside.join(' › ')}` : '';
          html += `<li class="ly-row${on ? '' : ' off'}${open ? ' open' : ''}" data-name="${esc(L.name)}">
          <div class="ly-main"><button class="tp-icon-btn ly-eye" type="button" aria-pressed="${on}" aria-label="${on ? 'Hide' : 'Show'} layer ${esc(L.lb.own)}" title="${on ? 'Hide' : 'Show'}">${iconHTML(on ? 'eye' : 'eye-off')}</button>
          <span class="tp-swatch" data-css="background:${cssColor(L.rgb)}"></span>
          <button type="button" class="ly-name" title="${esc(L.name)}" aria-expanded="${open}"><span class="ly-n">${esc(L.lb.own)}</span>${sub ? `<span class="ly-sub">${esc(sub)}</span>` : ''}${noteText ? `<span class="ly-note">${esc(noteText)}</span>` : ''}</button>
          <span class="ly-count" title="Objects drawn on this layer">${fmtNum(L.count || 0, 0)}</span>
          <button class="tp-icon-btn ly-only" type="button" aria-label="Show only layer ${esc(L.lb.own)}" title="Show only this layer"${isolatedName(ctx) === L.name ? ' aria-pressed="true"' : ''}>${iconHTML('target')}</button></div>`;
          if (open) {
            html += '<div class="ly-det">';
            html += `<p class="ly-line"><span>Full name</span><b>${esc(L.name)}</b></p>`;
            if (L.lb.from) html += `<p class="ly-line"><span>Comes from</span>the attached drawing ${esc(L.lb.from)}${L.lb.inside.length ? ', inside ' + esc(L.lb.inside.join(' › ')) : ''}. An attached drawing (external reference, xref) is another file drawn into this one.</p>`;
            html += `<p class="ly-line"><span>Objects</span>${fmtNum(L.count || 0, 0)} drawn on this layer (the parts of a symbol count once for every copy of it; symbol values such as door numbers count too)${L.ownCount != null && L.ownCount !== L.count ? `, ${fmtNum(L.ownCount, 0)} stored in the file` : ''}</p>`;
            html += `<p class="ly-line"><span>In the file</span>${esc(note ? note.long : 'Shown and printed.')}</p>`;
            html += `<div class="ly-det-b"><button class="btn small ly-d-eye" type="button">${iconHTML(on ? 'eye-off' : 'eye')}<span>${on ? 'Hide this layer' : 'Show this layer'}</span></button>
              <button class="btn small ghost ly-d-only" type="button">${iconHTML('target')}<span>Show only this layer</span></button></div></div>`;
          }
          html += '</li>';
        }
      }
      list.innerHTML = html;
    };
    s.refresh = draw;
    input.addEventListener('input', () => { s.q = input.value; draw(); });
    if (fullBox) fullBox.onchange = () => { s.full = fullBox.checked; draw(); };
    list.addEventListener('click', (e) => {
      const row = e.target.closest('.ly-row'); if (!row) return;
      const name = row.dataset.name;
      const L = all.find(x => x.name === name); if (!L) return;
      if (e.target.closest('.ly-eye, .ly-d-eye')) setLayerVisible(ctx, name, !isVisible(ctx, L));
      else if (e.target.closest('.ly-only, .ly-d-only')) {
        if (isolatedName(ctx) === name && s.prevIsolate) { s.ov = s.prevIsolate; s.prevIsolate = null; apply(ctx); }
        else isolateLayer(ctx, name);
      } else if (e.target.closest('.ly-name, .tp-swatch, .ly-count')) { s.open = s.open === name ? null : name; draw(); }
    });
    const said = (n) => `${fmtNum(n, 0)} ${n === 1 ? 'layer' : 'layers'} named like “${(s.q || '').trim()}”`;
    box.querySelector('.ly-only-these').onclick = () => { const names = shown.map(L => L.name); if (names.length) showOnly(ctx, names, `Only the ${said(names.length)} ${names.length === 1 ? 'is' : 'are'} shown.`); };
    box.querySelector('.ly-hide-these').onclick = () => { const names = shown.map(L => L.name); if (names.length) hideThese(ctx, names, `The ${said(names.length)} ${names.length === 1 ? 'is' : 'are'} hidden.`); };
    box.querySelector('.ly-undo-b').onclick = () => undo(ctx);
    const dl = box.querySelector('.ly-dl input');
    dl.checked = s.useInDownloads;
    dl.onchange = () => { s.useInDownloads = dl.checked; ctx.store.set('layersInDownloads', dl.checked || undefined); ctx.ui.toast(dl.checked ? 'Downloads will leave out the layers you hide.' : 'Downloads will show the drawing as the file was saved.'); };
    box.querySelector('.ly-all').onclick = () => showAll(ctx);
    box.querySelector('.ly-reset').onclick = () => reset(ctx);
    draw();
    if (!ctx.isPhone) requestAnimationFrame(() => input.focus({ preventScroll: true }));
    return () => { s.refresh = null; };
  },
  activate() {}, deactivate() {},
  onPointer() { return false; },
  drawOverlay() {},
};
