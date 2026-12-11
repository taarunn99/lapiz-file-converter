// Tool host: the tool bar on the drawing (View, Inspect, Measure, Markup, Layers, Find, Blocks), the tool panel
// (a side panel on computers, a bottom sheet on phones), the overlay canvas on top of the drawing and the
// routing of pointer and key events to the active tool. One host per open drawing.
//
// A tool module default-exports:
//   { id, label, icon, hint?, key?, kind?: 'pointer'|'panel', always? (draws its overlay and hears sheet changes before
//     it was first used, e.g. saved markups),
//     init?(ctx), panel?(container, ctx) -> cleanup, activate(ctx), deactivate(ctx),
//     onPointer(ev, ctx) -> boolean, drawOverlay(g, ctx), onKey?(e, ctx) -> boolean, onSheet?(ctx), onView?(ctx),
//     mount?(container, ctx) -> cleanup   (always-on widgets such as the scale readout),
//     exportOptions?(ctx) -> { layerOverrides?, overlays?, ... }  (merged into PDF and PNG export options) }
// Pointer events ev = { type, xmm, ymm, sx, sy, button, pointerType, shift, alt, ctrl, id }
//   type 'down' | 'move' | 'up' | 'cancel': a press. Return true from 'down' to own that press (its moves and
//        release come to the tool and the sheet does not move); return false and the press moves the sheet.
//   type 'tap': a short press that did not move (sent after the sheet saw it, to tools that did not own it).
//   type 'hover' | 'leave': the mouse moves over the sheet with no button pressed, or leaves it.
//   Two fingers always pinch and move the sheet: a press the tool owns gets 'cancel' when a second finger lands.
// Coordinates: xmm, ymm in sheet millimetres (origin at the sheet's bottom left corner, y up, the same space the
// engine draws in); sx, sy in CSS pixels from the drawing's top left corner. drawOverlay draws in CSS pixels.
import { ensureToolIcons, iconHTML } from './icons.js';
import { openFileStore, fileFingerprint } from './store.js';
import { esc } from './util.js';
import './tools.css';
import inspectTool from './inspect.js';
import measureTool from './measure.js';
import markupTool from './markup.js';
import layersTool from './layers.js';
import findTool from './find.js';
import blocksTool from './blocks.js';
import scaleWidget from './scale.js';

const VIEW = {
  id: 'view', label: 'View', icon: 'tool-view', key: 'v', kind: 'pointer',
  hint: { mouse: 'Drag to move, scroll to zoom', touch: 'Drag to move, pinch or double tap to zoom' },
  activate() {}, deactivate() {}, onPointer() { return false; }, drawOverlay() {},
};
export const DEFAULT_TOOLS = [VIEW, inspectTool, measureTool, markupTool, layersTool, findTool, blocksTool];
export const DEFAULT_WIDGETS = [scaleWidget];

const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const isTyping = (t) => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const TAP_MS = 600;

// Engine functions from the phase 2 contract. When the page was opened by a test with a mock engine
// (window.__lapizToolMock), the mock fills in what the real engine does not have yet.
function engineFor(engine) {
  const mock = typeof window !== 'undefined' && typeof window.__lapizToolMock === 'function' ? window.__lapizToolMock(engine) : null;
  if (!mock) return engine;
  return new Proxy(engine, { get(t, k) { return k in t ? t[k] : mock[k]; }, has(t, k) { return k in t || k in mock; } });
}

/**
 * createToolHost({ rec, engine, stage, canvas, viewer, toast, selectSheet, tools?, widgets? })
 *   rec: the open drawing ({ doc, name, bytes, sheetIdx }); stage: the .stage element; canvas: the drawing canvas;
 *   viewer: the SheetViewer; toast(msg, err, kind); selectSheet(idx): show another sheet (main.js).
 * Returns { ctx, ready, activate(id), setSheet(idx), show(on), destroy(), requestOverlay(), exportOptions() }.
 * The tool bar is there at once; per file settings are read in the background (ready), then tools' init(ctx) runs.
 */
export function createToolHost(opts) {
  ensureToolIcons();
  const { rec, stage, canvas, viewer } = opts;
  const tools = opts.tools || DEFAULT_TOOLS;
  const widgets = opts.widgets || DEFAULT_WIDGETS;
  const engine = engineFor(opts.engine);
  // host state, declared first: the viewer may call back (onView, fitInsets) at any time once they are set
  let hidden = false, destroyed = false;
  let active = VIEW;
  const started = new Set(); // tools that have been active at least once (they may keep drawing, e.g. markups)
  let coverCache = null;     // what the tool bar and panel cover, until the layout changes
  const dropCover = () => { coverCache = null; };
  let overlayRaf = 0;
  // per file settings: in memory until the browser's copy is read, then the browser's copy (with any changes made
  // meanwhile on top)
  let fileStore = null;
  const memory = {};
  const store = {
    get: (k) => (fileStore ? fileStore.get(k) : memory[k]),
    set: (k, v) => { if (fileStore) fileStore.set(k, v); else memory[k] = v; },
    flush: () => (fileStore ? fileStore.flush() : Promise.resolve()),
    get persistent() { return !!(fileStore && fileStore.persistent); },
  };

  // ---------- DOM ----------
  stage.classList.add('has-tools');
  const overlay = document.createElement('canvas');
  overlay.className = 'tool-overlay'; overlay.setAttribute('aria-hidden', 'true');
  canvas.insertAdjacentElement('afterend', overlay);

  const bar = document.createElement('div');
  bar.className = 'tbar'; bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Drawing tools');
  bar.innerHTML = tools.map(t => {
    const key = t.key ? ` (${t.key.toUpperCase()})` : '';
    return `<button class="tbar-btn" type="button" data-tool="${esc(t.id)}" aria-pressed="false" title="${esc(t.label + key)}">${iconHTML(t.icon)}<span>${esc(t.label)}</span></button>`;
  }).join('');
  const hintEl = document.createElement('p');
  hintEl.className = 'tbar-hint'; hintEl.setAttribute('role', 'status'); hintEl.setAttribute('aria-live', 'polite');
  const widgetBox = document.createElement('div');
  widgetBox.className = 'tbar-widgets';
  const panel = document.createElement('aside');
  panel.className = 'tpanel'; panel.setAttribute('aria-labelledby', rec.id + '-tp-title'); panel.hidden = true;
  panel.innerHTML = `<button class="tpanel-grab" type="button" aria-label="Make the panel bigger or smaller"><span></span></button>
    <div class="tpanel-head"><span class="tpanel-ico"></span><h3 class="tpanel-title" id="${esc(rec.id)}-tp-title"></h3>
    <button class="tpanel-x" type="button" aria-label="Close panel" title="Close (Esc)">${iconHTML('x')}</button></div>
    <p class="tpanel-hint"></p><div class="tpanel-body"></div>`;
  stage.append(widgetBox, hintEl, panel, bar);
  // the original move and zoom hint is replaced by the tool hint
  const oldHint = stage.querySelector('.stage-hint');

  // ---------- context given to tools ----------
  const sheetH = () => viewer.getSheetSize().h;
  const V = {
    get dpr() { return viewer.dpr; },
    sheetToScreen(xmm, ymm) {
      const st = viewer.state; if (!st) return { x: 0, y: 0 };
      return { x: (st.x + xmm * st.s) / viewer.dpr, y: (st.y + (sheetH() - ymm) * st.s) / viewer.dpr };
    },
    screenToSheet(x, y) {
      const st = viewer.state; if (!st) return { xmm: 0, ymm: 0 };
      return { xmm: (x * viewer.dpr - st.x) / st.s, ymm: sheetH() - (y * viewer.dpr - st.y) / st.s };
    },
    pxPerMM() { return viewer.state ? viewer.state.s / viewer.dpr : 1; },
    requestOverlay: () => requestOverlay(),
    requestRender() { viewer.schedule(true); },
    fit() { viewer.fit(); },
    // show a sheet rectangle {x0,y0,x1,y1} (mm) on the screen, with a margin; o.maxZoom caps px per mm
    zoomTo(r, o = {}) {
      if (!r || !viewer.state) return;
      const W = canvas.width, H = canvas.height, d = viewer.dpr;
      const m = (o.margin != null ? o.margin : 48) * d;
      const w = Math.max(Math.abs(r.x1 - r.x0), 1e-3), h = Math.max(Math.abs(r.y1 - r.y0), 1e-3);
      const pad = panelCover();
      let s = Math.min((W - pad.right * d - pad.left * d - 2 * m) / w, (H - pad.bottom * d - pad.top * d - 2 * m) / h);
      if (o.maxZoom) s = Math.min(s, o.maxZoom * d);
      if (o.minZoom) s = Math.max(s, o.minZoom * d);
      s = Math.max(1e-4, Math.min(s, 4000));
      const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
      const vx = pad.left * d + (W - pad.right * d - pad.left * d) / 2, vy = pad.top * d + (H - pad.bottom * d - pad.top * d) / 2;
      viewer.animateTo({ s, x: vx - cx * s, y: vy - (sheetH() - cy) * s });
    },
    // the part of the drawing not covered by the panel, tool bar and readouts, in CSS px
    visibleRect() {
      const p = panelCover(), d = viewer.dpr;
      return { x0: p.left, y0: p.top, x1: canvas.width / d - p.right, y1: canvas.height / d - p.bottom };
    },
  };
  const ctx = {
    engine, rec, viewer: V, store,
    get doc() { return rec.doc; },
    get sheetIdx() { return rec.sheetIdx; },
    get sheet() { const s = rec.doc && rec.doc.sheets ? rec.doc.sheets[rec.sheetIdx] : null; return s || null; },
    activeTool: 'view',
    isPhone: false,
    ui: {
      toast: (msg, err = false, kind = '') => opts.toast && opts.toast(msg, err, kind),
      showPanel: (title, el, o) => showPanel(title, el, o),
      closePanel: () => closePanel(false),
      setHint: (text) => setHint(text),
      // show another sheet of this drawing; resolves when it is on screen
      selectSheet: (idx) => selectSheet(idx),
      icon: iconHTML,
    },
  };

  // ---------- overlay ----------
  function requestOverlay() { if (!overlayRaf && !destroyed) overlayRaf = requestAnimationFrame(drawOverlayNow); }
  function drawOverlayNow() {
    overlayRaf = 0;
    if (destroyed || hidden) return;
    const W = canvas.width, H = canvas.height;
    if (overlay.width !== W || overlay.height !== H) { overlay.width = W; overlay.height = H; }
    const g = overlay.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!viewer.state) return;
    const d = viewer.dpr;
    const order = [...widgets, ...tools.filter(t => t !== active && (started.has(t) || t.always)), active];
    for (const t of order) {
      if (!t || typeof t.drawOverlay !== 'function') continue;
      g.save();
      g.setTransform(d, 0, 0, d, 0, 0);
      try { t.drawOverlay(g, ctx); } catch (e) { console.error(t.id, e); }
      g.restore();
    }
  }
  // the view moved or zoomed (every frame of a gesture): tools and widgets follow without redrawing the drawing
  viewer.fitInsets = () => panelCover();
  viewer.onView = () => {
    requestOverlay();
    for (const w of widgets) if (w.onView) { try { w.onView(ctx); } catch (e) { console.error(e); } }
    if (active && active.onView) { try { active.onView(ctx); } catch (e) { console.error(e); } }
  };

  // ---------- tools ----------
  const byId = new Map(tools.map(t => [t.id, t]));
  const ready = (async () => {
    try {
      const fs = await openFileStore(await fileFingerprint(rec.name, rec.bytes));
      for (const [k, v] of Object.entries(memory)) fs.set(k, v);
      fileStore = fs;
    } catch (e) { /* settings stay in memory */ }
    if (destroyed) return;
    for (const t of [...tools, ...widgets]) if (t.init) { try { await t.init(ctx); } catch (e) { console.error(t.id, e); } }
    requestOverlay();
  })();
  const widgetCleanups = [];
  for (const w of widgets) if (w.mount) { try { const c = w.mount(widgetBox, ctx); if (typeof c === 'function') widgetCleanups.push(c); } catch (e) { console.error(w.id, e); } }

  function hintOf(t) {
    const h = t && t.hint;
    if (!h) return '';
    if (typeof h === 'string') return h;
    return coarse() ? (h.touch || h.mouse || '') : (h.mouse || h.touch || '');
  }
  let hintTimer = 0;
  function setHint(text, sticky) {
    clearTimeout(hintTimer);
    hintEl.textContent = text || '';
    hintEl.classList.toggle('on', !!text);
    // the View hint steps aside once the sheet has been touched (as before)
    if (!sticky && active === VIEW && stage.classList.contains('touched')) hintEl.classList.remove('on');
  }

  function activate(id) {
    const t = byId.get(id) || VIEW;
    if (t === active) {
      // tapping the active tool again: panel tools reopen their panel; others go back to View
      if (t !== VIEW && t.panel && panel.hidden) { openToolPanel(t); return; }
      if (t !== VIEW && t.kind === 'panel') { activate('view'); return; }
      return;
    }
    const prev = active;
    cancelPresses();
    if (prev && prev !== VIEW) { try { prev.deactivate && prev.deactivate(ctx); } catch (e) { console.error(e); } }
    closePanel(true);
    active = t;
    ctx.activeTool = t.id;
    started.add(t);
    for (const b of bar.querySelectorAll('.tbar-btn')) b.setAttribute('aria-pressed', String(b.dataset.tool === t.id));
    stage.dataset.tool = t.id;
    if (t !== VIEW) { try { t.activate && t.activate(ctx); } catch (e) { console.error(e); } }
    if (t.panel) openToolPanel(t);
    setHint(hintOf(t), t !== VIEW);
    requestOverlay();
  }

  // ---------- panel ----------
  let panelCleanup = null, panelOwner = null, panelSize = 'half';
  const pTitle = panel.querySelector('.tpanel-title'), pBody = panel.querySelector('.tpanel-body'),
    pHint = panel.querySelector('.tpanel-hint'), pIco = panel.querySelector('.tpanel-ico');
  function openToolPanel(t) {
    const box = document.createElement('div');
    box.className = 'tpanel-content';
    showPanel(t.label, box, { owner: t, icon: t.icon, hint: t.panelHint || hintOf(t) });
    try { const c = t.panel(box, ctx); panelCleanup = typeof c === 'function' ? c : null; } catch (e) { console.error(e); box.textContent = 'This tool could not start. Reload the page and try again.'; }
  }
  function showPanel(title, elm, o = {}) {
    if (panelCleanup && o.owner !== panelOwner) { const c = panelCleanup; panelCleanup = null; try { c(); } catch (e) { console.error(e); } }
    panelOwner = o.owner || active;
    pTitle.textContent = title || '';
    pIco.innerHTML = iconHTML(o.icon || (panelOwner && panelOwner.icon) || 'info');
    pHint.textContent = o.hint || '';
    pHint.hidden = !o.hint;
    pBody.innerHTML = '';
    if (elm) pBody.appendChild(elm);
    const wasHidden = panel.hidden;
    panel.hidden = false;
    stage.classList.add('panel-open');
    dropCover();
    if (wasHidden) { panelSize = o.size || 'half'; panel.dataset.size = panelSize; }
    requestOverlay();
  }
  // byHost: the host switches tools (keep the tool); otherwise the person closed it
  function closePanel(byHost) {
    if (panel.hidden) return;
    const c = panelCleanup; panelCleanup = null;
    if (c) { try { c(); } catch (e) { console.error(e); } }
    panel.hidden = true; panelOwner = null; dropCover();
    pBody.innerHTML = '';
    stage.classList.remove('panel-open');
    if (!byHost && active !== VIEW && active.kind === 'panel') activate('view');
    if (!byHost) { const b = bar.querySelector(`[data-tool="${active.id}"]`); if (b) b.focus({ preventScroll: true }); }
    requestOverlay();
  }
  panel.querySelector('.tpanel-x').addEventListener('click', () => closePanel(false));
  // phones: the grab bar switches between half and full height; dragging it down closes the panel
  const grab = panel.querySelector('.tpanel-grab');
  let drag = null;
  grab.addEventListener('pointerdown', (e) => { drag = { y: e.clientY, t: performance.now(), id: e.pointerId }; grab.setPointerCapture(e.pointerId); });
  grab.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y;
    panel.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
  });
  const endDrag = (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y, quick = performance.now() - drag.t < 300;
    drag = null; panel.style.transform = '';
    if (Math.abs(dy) < 8) { panelSize = panelSize === 'full' ? 'half' : 'full'; }
    else if (dy > 60) { if (panelSize === 'full' && !(quick && dy > 140)) panelSize = 'half'; else { closePanel(false); return; } }
    else if (dy < -40) panelSize = 'full';
    panel.dataset.size = panelSize;
    dropCover();
  };
  grab.addEventListener('pointerup', endDrag);
  panel.addEventListener('transitionend', dropCover);
  panel.addEventListener('animationend', dropCover);
  grab.addEventListener('pointercancel', () => { drag = null; panel.style.transform = ''; });

  // what the panel and bars cover on the drawing, CSS px (for zoomTo and Fit). Kept until the layout changes, so
  // readouts that ask on every frame of a gesture never make the browser lay the page out again.
  function panelCover() {
    if (coverCache) return coverCache;
    coverCache = measureCover();
    return coverCache;
  }
  function measureCover() {
    const sr = stage.getBoundingClientRect();
    const out = { top: 0, right: 0, bottom: 0, left: 0 };
    if (hidden || destroyed) return out;
    const bb = bar.getBoundingClientRect();
    if (ctx.isPhone) out.bottom = Math.max(0, sr.bottom - bb.top);
    else out.left = Math.max(0, bb.right - sr.left);
    if (!panel.hidden) {
      const pr = panel.getBoundingClientRect();
      if (ctx.isPhone) out.bottom = Math.max(out.bottom, sr.bottom - pr.top);
      else out.right = Math.max(0, sr.right - pr.left);
    }
    return out;
  }

  // ---------- layout: phone (bottom bar, bottom sheet) or computer (top bar, side panel) ----------
  function layout() {
    dropCover();
    const w = stage.clientWidth, h = stage.clientHeight;
    const phone = w < 700;
    if (phone !== ctx.isPhone) { ctx.isPhone = phone; stage.classList.toggle('tools-compact', phone); }
    // a short sheet on a computer or a phone held sideways: a smaller rail that still fits every tool
    stage.classList.toggle('tools-short', !phone && h < tools.length * 54 + 40);
  }
  const ro = new ResizeObserver(layout);
  ro.observe(stage);
  ctx.isPhone = null;
  layout();

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('.tbar-btn');
    if (b) activate(b.dataset.tool);
  });
  // arrow keys move along the tool bar (one tab stop)
  bar.addEventListener('keydown', (e) => {
    const bs = [...bar.querySelectorAll('.tbar-btn')];
    const i = bs.indexOf(document.activeElement);
    if (i < 0) return;
    let j = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % bs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + bs.length) % bs.length;
    else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = bs.length - 1;
    if (j < 0) return;
    e.preventDefault(); bs[j].focus();
  });

  // ---------- pointer routing ----------
  const presses = new Map();   // pointerId -> { x0, y0, t0, x, y, owned, moved, type }
  let multi = false;
  function evOf(e, type) {
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const p = V.screenToSheet(sx, sy);
    return { type, xmm: p.xmm, ymm: p.ymm, sx, sy, button: e.button, pointerType: e.pointerType || 'mouse',
      shift: !!e.shiftKey, alt: !!e.altKey, ctrl: !!(e.ctrlKey || e.metaKey), id: e.pointerId };
  }
  function send(t, ev) {
    if (!t || !t.onPointer) return false;
    try { return !!t.onPointer(ev, ctx); } catch (err) { console.error(t.id, err); return false; }
  }
  function sendAll(ev) {
    for (const w of widgets) send(w, ev);
    return active !== VIEW ? send(active, ev) : false;
  }
  function cancelPresses() {
    for (const [id, p] of presses) if (p.owned) { send(active, { type: 'cancel', id, xmm: 0, ymm: 0, sx: p.x, sy: p.y, pointerType: p.type }); p.owned = false; }
  }
  const onDown = (e) => {
    if (hidden || e.target !== canvas) return;
    stage.classList.add('touched');
    if (active === VIEW) hintEl.classList.remove('on');
    const p = { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), owned: false, moved: false, type: e.pointerType };
    presses.set(e.pointerId, p);
    if (presses.size >= 2) {
      // two fingers: the sheet pinches and moves; a press a tool owned is handed to the sheet
      multi = true;
      for (const [id, q] of presses) {
        if (!q.owned) continue;
        send(active, { ...evOf(e, 'cancel'), id });
        q.owned = false;
        if (viewer.adoptPointer) viewer.adoptPointer(id, q.x, q.y, q.type);
      }
      return;
    }
    multi = false;
    if (active === VIEW || e.button !== 0) return; // middle and right buttons always move the sheet
    if (send(active, evOf(e, 'down'))) {
      p.owned = true;
      e.stopPropagation(); e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
  };
  const onMove = (e) => {
    if (hidden) return;
    const p = presses.get(e.pointerId);
    if (p) {
      p.x = e.clientX; p.y = e.clientY;
      if (Math.hypot(p.x - p.x0, p.y - p.y0) > (p.type === 'mouse' ? 4 : 10)) p.moved = true;
      if (p.owned) { send(active, evOf(e, 'move')); e.stopPropagation(); }
      return;
    }
    if (e.target !== canvas) return;
    if (e.pointerType === 'touch') return;
    if (e.buttons) return;
    sendAll(evOf(e, 'hover'));
  };
  const onUp = (e) => {
    const p = presses.get(e.pointerId);
    if (!p) return;
    presses.delete(e.pointerId);
    if (p.owned) {
      send(active, evOf(e, e.type === 'pointercancel' ? 'cancel' : 'up'));
      e.stopPropagation();
      return;
    }
    if (e.type !== 'pointerup' || multi || presses.size) { if (!presses.size) multi = false; return; }
    if (!p.moved && performance.now() - p.t0 < TAP_MS && (e.button === 0 || e.pointerType !== 'mouse')) {
      const ev = evOf(e, 'tap');
      // after the sheet has seen the release (its double tap zoom keeps working)
      setTimeout(() => sendAll(ev), 0);
    }
  };
  const onLeave = (e) => { if (e.pointerType !== 'touch' && !presses.size) sendAll({ type: 'leave', xmm: 0, ymm: 0, sx: -1, sy: -1, pointerType: e.pointerType }); };
  stage.addEventListener('pointerdown', onDown, true);
  stage.addEventListener('pointermove', onMove, true);
  stage.addEventListener('pointerup', onUp, true);
  stage.addEventListener('pointercancel', onUp, true);
  canvas.addEventListener('pointerleave', onLeave);
  // a tool that owns presses: no browser gestures on the drawing
  const noCtx = (e) => { if (active !== VIEW && e.target === canvas) e.preventDefault(); };
  canvas.addEventListener('contextmenu', noCtx);

  // ---------- keys ----------
  const onKey = (e) => {
    if (e.defaultPrevented || hidden || destroyed || !stage.isConnected) return;
    const inStage = stage.contains(document.activeElement);
    const onPage = document.activeElement === document.body || document.activeElement == null;
    if (!inStage && !onPage) return;
    if (!rec.el || !rec.el.isConnected) return;
    const typing = isTyping(e.target);
    if (e.key === 'Escape') {
      if (!typing && active.onKey && active.onKey(e, ctx)) { e.preventDefault(); return; }
      if (!panel.hidden && (panel.contains(document.activeElement) || !typing)) { e.preventDefault(); closePanel(false); return; }
      if (active !== VIEW && !typing) { e.preventDefault(); activate('view'); }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === 'f' || e.key === 'F') && byId.has('find')) { e.preventDefault(); activate('find'); focusPanelInput(); return; }
    if (typing || mod || e.altKey) return;
    if (active !== VIEW && active.onKey) { try { if (active.onKey(e, ctx)) { e.preventDefault(); return; } } catch (err) { console.error(err); } }
    if (e.key === '/' && byId.has('find')) { e.preventDefault(); activate('find'); focusPanelInput(); return; }
    const k = e.key.length === 1 ? e.key.toLowerCase() : '';
    const t = k && tools.find(x => x.key === k);
    if (t) { e.preventDefault(); activate(t.id); }
  };
  document.addEventListener('keydown', onKey);
  function focusPanelInput() { requestAnimationFrame(() => { const i = panel.querySelector('input[type="search"], input[type="text"]'); if (i) i.focus(); }); }

  // ---------- sheets ----------
  let sheetWait = null;
  function selectSheet(idx) {
    if (idx === rec.sheetIdx && !rec.show3d) return Promise.resolve();
    return new Promise((resolve) => {
      sheetWait = resolve;
      opts.selectSheet(idx);
      // main.js calls setSheet(idx) and fits on the next frame
      setTimeout(() => { if (sheetWait === resolve) { sheetWait = null; resolve(); } }, 120);
    });
  }
  function setSheet() {
    cancelPresses();
    for (const t of [...widgets, ...tools]) if (t.onSheet && (started.has(t) || t.always || widgets.includes(t))) { try { t.onSheet(ctx); } catch (e) { console.error(t.id, e); } }
    requestOverlay();
    if (sheetWait) { const r = sheetWait; sheetWait = null; requestAnimationFrame(() => requestAnimationFrame(r)); }
  }

  function show(on) {
    hidden = !on;
    dropCover();
    stage.classList.toggle('tools-off', hidden);
    if (hidden) { cancelPresses(); presses.clear(); const g = overlay.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, overlay.width, overlay.height); }
    else requestOverlay();
  }
  function destroy() {
    destroyed = true;
    if (active !== VIEW) { try { active.deactivate && active.deactivate(ctx); } catch (e) { /* ignore */ } }
    closePanel(true);
    for (const c of widgetCleanups) { try { c(); } catch (e) { /* ignore */ } }
    for (const t of [...tools, ...widgets]) if (t.dispose) { try { t.dispose(ctx); } catch (e) { /* ignore */ } }
    store.flush && store.flush();
    ro.disconnect();
    document.removeEventListener('keydown', onKey);
    stage.removeEventListener('pointerdown', onDown, true);
    stage.removeEventListener('pointermove', onMove, true);
    stage.removeEventListener('pointerup', onUp, true);
    stage.removeEventListener('pointercancel', onUp, true);
    canvas.removeEventListener('pointerleave', onLeave);
    canvas.removeEventListener('contextmenu', noCtx);
    if (overlayRaf) cancelAnimationFrame(overlayRaf);
    viewer.onView = null; viewer.fitInsets = null;
    overlay.width = 0; overlay.height = 0;
    overlay.remove(); bar.remove(); hintEl.remove(); panel.remove(); widgetBox.remove();
    stage.classList.remove('has-tools', 'panel-open', 'tools-compact', 'tools-off');
    delete stage.dataset.tool;
  }

  if (oldHint) oldHint.setAttribute('hidden', '');
  setHint(hintOf(VIEW));
  stage.dataset.tool = 'view';
  bar.querySelector('[data-tool="view"]').setAttribute('aria-pressed', 'true');
  requestOverlay();
  // extra export options from the tools (for example { layerOverrides } or { overlays }), merged
  function exportOptions() {
    const out = {};
    for (const t of [...tools, ...widgets]) {
      if (!t.exportOptions) continue;
      try { Object.assign(out, t.exportOptions(ctx) || {}); } catch (e) { console.error(t.id, e); }
    }
    return out;
  }
  const host = { ctx, ready, activate, exportOptions, setSheet, show, destroy, requestOverlay, get active() { return active.id; }, closePanel: () => closePanel(false) };
  ctx.host = host;
  return host;
}
