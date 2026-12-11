// Layers: every layer of the drawing with its colour and how many objects it has; show or hide each one, show only
// one, or show all again. Choices are remembered for this file (in this browser) and go into downloads too, so a
// PDF can be made without, say, the furniture, when "Use my layer choices in downloads" is ticked (otherwise
// downloads stay exactly as the file was saved). "File's settings" puts the screen back as the file was saved.
import { esc, el, fmtNum, cssColor } from './util.js';
import { iconHTML } from './icons.js';

const S = new WeakMap();
const st = (ctx) => { let s = S.get(ctx); if (!s) { s = { list: null, ov: {}, prevIsolate: null, q: '', useInDownloads: false }; S.set(ctx, s); } return s; };
const can = (ctx) => typeof ctx.engine.listLayers === 'function' && typeof ctx.engine.setLayerOverrides === 'function';

function layers(ctx) {
  const s = st(ctx);
  if (!s.list) { try { s.list = ctx.engine.listLayers(ctx.doc) || []; } catch (e) { console.error(e); s.list = []; } }
  return s.list;
}
// visible as saved in the drawing (the engine's 'shown' when it gives it: on, thawed)
const savedVisible = (L) => (L.shown != null ? !!L.shown : L.on !== false && !L.frozen);
export const isVisible = (ctx, L) => { const o = st(ctx).ov[L.name]; return o == null ? savedVisible(L) : o; };

// changes every time the layers shown change (other tools cache counts and search results by it)
export const layersVersion = (ctx) => st(ctx).version || 0;
function apply(ctx) {
  const s = st(ctx);
  s.version = (s.version || 0) + 1;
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
  s.prevIsolate = { ...s.ov };
  const ov = {};
  for (const L of layers(ctx)) ov[L.name] = L.name === name;
  s.ov = ov;
  apply(ctx);
}
function showAll(ctx) {
  const s = st(ctx);
  const ov = {};
  for (const L of layers(ctx)) ov[L.name] = true;
  s.ov = ov; s.prevIsolate = null;
  apply(ctx);
}
function reset(ctx) { const s = st(ctx); s.ov = {}; s.prevIsolate = null; apply(ctx); }
const changedCount = (ctx) => Object.keys(st(ctx).ov).length;
const isolatedName = (ctx) => {
  const vis = layers(ctx).filter(L => isVisible(ctx, L));
  return vis.length === 1 && layers(ctx).length > 1 ? vis[0].name : null;
};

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
    const all = layers(ctx);
    box.innerHTML = `
      <label class="tp-search">${iconHTML('search')}<input type="search" placeholder="Search layers" aria-label="Search layers" autocomplete="off" spellcheck="false"></label>
      <div class="ly-summary"><p class="tp-count-line"></p>
        <div class="tp-row-actions"><button class="btn small ly-all" type="button">${iconHTML('eye')}<span>Show all</span></button>
        <button class="btn small ghost ly-reset" type="button" title="Show the layers as the file was saved">${iconHTML('reset')}<span>File's settings</span></button></div>
        <label class="ly-dl"><input type="checkbox"><span>Use my layer choices in downloads</span></label></div>
      <ul class="tp-list ly-list" aria-label="Layers"></ul>`;
    const input = box.querySelector('input'), list = box.querySelector('.ly-list'), count = box.querySelector('.tp-count-line');
    input.value = s.q || '';
    const draw = () => {
      const q = (s.q || '').trim().toLowerCase();
      const shown = q ? all.filter(L => L.name.toLowerCase().includes(q)) : all;
      const hidden = all.filter(L => !isVisible(ctx, L)).length;
      const iso = isolatedName(ctx);
      count.textContent = iso ? `Only ${iso} is shown` : `${fmtNum(all.length, 0)} ${all.length === 1 ? 'layer' : 'layers'}${hidden ? `, ${fmtNum(hidden, 0)} hidden` : ', all shown'}${q ? `. ${fmtNum(shown.length, 0)} match` : ''}`;
      box.querySelector('.ly-reset').disabled = !changedCount(ctx);
      box.querySelector('.ly-all').disabled = !hidden;
      if (!shown.length) { list.innerHTML = `<li class="tp-empty"><strong>No layer named like “${esc(s.q)}”</strong></li>`; return; }
      list.innerHTML = shown.map(L => {
        const on = isVisible(ctx, L);
        const note = L.frozen ? 'Frozen in the drawing' : L.on === false ? 'Off in the drawing' : L.plot === false ? 'Not printed' : '';
        return `<li class="ly-row${on ? '' : ' off'}" data-name="${esc(L.name)}">
          <button class="tp-icon-btn ly-eye" type="button" aria-pressed="${on}" aria-label="${on ? 'Hide' : 'Show'} layer ${esc(L.name)}" title="${on ? 'Hide' : 'Show'}">${iconHTML(on ? 'eye' : 'eye-off')}</button>
          <span class="tp-swatch" style="background:${cssColor(L.rgb)}"></span>
          <span class="ly-name"><span class="ly-n">${esc(L.name)}</span>${note ? `<span class="ly-note">${esc(note)}</span>` : ''}</span>
          <span class="ly-count" title="Objects on this layer">${fmtNum(L.count || 0, 0)}</span>
          <button class="tp-icon-btn ly-only" type="button" aria-label="Show only layer ${esc(L.name)}" title="Show only this layer"${iso === L.name ? ' aria-pressed="true"' : ''}>${iconHTML('target')}</button>
        </li>`;
      }).join('');
    };
    s.refresh = draw;
    input.addEventListener('input', () => { s.q = input.value; draw(); });
    list.addEventListener('click', (e) => {
      const row = e.target.closest('.ly-row'); if (!row) return;
      const name = row.dataset.name;
      const L = all.find(x => x.name === name); if (!L) return;
      if (e.target.closest('.ly-eye')) setLayerVisible(ctx, name, !isVisible(ctx, L));
      else if (e.target.closest('.ly-only')) {
        if (isolatedName(ctx) === name && s.prevIsolate) { s.ov = s.prevIsolate; s.prevIsolate = null; apply(ctx); }
        else isolateLayer(ctx, name);
      } else if (e.target.closest('.ly-name, .tp-swatch, .ly-count')) setLayerVisible(ctx, name, !isVisible(ctx, L));
    });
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
