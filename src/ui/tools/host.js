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

// Phones: the panel is a bottom sheet with three heights. peek: the title and the main result only (about a quarter
// of the sheet area, the drawing stays visible above it); half; full (a strip of the drawing stays visible). The last
// height is remembered per tool in this browser.
const SIZES = ['peek', 'half', 'full'];
const SIZE_WORDS = { peek: 'small', half: 'half height', full: 'tall' };
const DEFAULT_SIZE = { inspect: 'peek' };
const SIZE_STORE = 'lfc-panel-size';
const TIP_STORE = 'lfc-tip-two-fingers';
// tools where one finger places points (two fingers move the sheet)
const ONE_FINGER = new Set(['measure', 'markup']);
const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private window: this visit only */ } };
function rememberedSize(key) {
  try { const m = JSON.parse(lsGet(SIZE_STORE) || '{}'); if (SIZES.includes(m[key])) return m[key]; } catch (e) { /* ignore */ }
  return DEFAULT_SIZE[key] || 'half';
}
function rememberSize(key, size) {
  let m = {};
  try { m = JSON.parse(lsGet(SIZE_STORE) || '{}') || {}; } catch (e) { m = {}; }
  m[key] = size;
  lsSet(SIZE_STORE, JSON.stringify(m));
}
// fn runs after the browser has painted the current frame (the panel shows before its content is built)
function afterPaint(fn) {
  let done = false;
  const go = () => { if (!done) { done = true; fn(); } };
  requestAnimationFrame(() => setTimeout(go, 0));
  setTimeout(go, 250); // background tab: no frames
}

// Engine functions from the phase 2 contract. When the page was opened by a test with a mock engine
// (window.__lapizToolMock), the mock fills in what the real engine does not have yet.
// gate(): a promise while a tool panel is being built; the query index (a long job) starts after it, so opening a
// panel never waits for it.
function engineFor(engine, gate) {
  const mock = typeof window !== 'undefined' && typeof window.__lapizToolMock === 'function' ? window.__lapizToolMock(engine) : null;
  const ixOf = (t) => {
    const f = t.getQueryIndex || (mock && mock.getQueryIndex);
    return typeof f !== 'function' ? f : (...a) => { const g = gate(); return g ? g.then(() => f.apply(t, a)) : f.apply(t, a); };
  };
  let ix = null;
  return new Proxy(engine, {
    get(t, k) {
      if (k === 'getQueryIndex') return ix || (ix = ixOf(t));
      return k in t ? t[k] : (mock ? mock[k] : undefined);
    },
    has(t, k) { return k in t || (!!mock && k in mock); },
  });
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
  let buildGate = null; // a promise while a tool panel is being built (see openToolPanel)
  const engine = engineFor(opts.engine, () => buildGate);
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
  panel.innerHTML = `<button class="tpanel-grab" type="button" aria-label="Panel size. Tap to change it"><span></span></button>
    <div class="tpanel-head"><span class="tpanel-ico"></span><h3 class="tpanel-title" id="${esc(rec.id)}-tp-title"></h3>
    <button class="tpanel-x" type="button" aria-label="Close panel" title="Close (Esc)">${iconHTML('x')}</button></div>
    <p class="tpanel-hint"></p><div class="tpanel-body"></div>`;
  // one-time tip on touch screens for the tools where one finger places points
  const tipEl = document.createElement('div');
  tipEl.className = 'tbar-tip'; tipEl.setAttribute('role', 'note'); tipEl.hidden = true;
  tipEl.innerHTML = `<p>One finger: place. Two fingers: move and zoom.</p><button class="tbar-tip-x" type="button" aria-label="Close this tip" title="Close">${iconHTML('x')}</button>`;
  stage.append(widgetBox, hintEl, tipEl, panel, bar);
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
      // hand a file the tool made to the person: phones that can share files get Share or Download, computers
      // download it (main.js deliver; the bytes are not changed)
      deliver: (data, name, type) => {
        if (opts.deliver) return opts.deliver(data, name, type);
        const blob = data instanceof Blob ? data : new Blob([data], { type });
        const url = URL.createObjectURL(blob), a = document.createElement('a');
        a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
      },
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
    stage.classList.toggle('tool-pointer', t !== VIEW && t.kind === 'pointer');
    // a tool that starts the query index when it is chosen (Measure) starts it after its panel is on screen
    if (t.panel) openGate();
    if (t !== VIEW) { try { t.activate && t.activate(ctx); } catch (e) { console.error(e); } }
    if (t.panel) openToolPanel(t);
    setHint(hintOf(t), t !== VIEW);
    showTip(ONE_FINGER.has(t.id) || !!t.oneFinger);
    requestOverlay();
  }

  // ---------- one-time tip: one finger places, two fingers move ----------
  let tipTimer = 0;
  function showTip(on) {
    clearTimeout(tipTimer);
    const want = on && !hidden && coarse() && !lsGet(TIP_STORE);
    tipEl.hidden = !want;
    stage.classList.toggle('tip-on', want);
    // seen long enough: remembered, it is not shown again
    if (want) tipTimer = setTimeout(() => { lsSet(TIP_STORE, '1'); showTip(false); }, 12000);
  }
  function tipSeen() { if (!tipEl.hidden) { lsSet(TIP_STORE, '1'); showTip(false); } }
  tipEl.querySelector('.tbar-tip-x').addEventListener('click', tipSeen);

  // ---------- panel ----------
  // Opening is quick: the panel (title, hint, a small "Preparing" line) is shown first; the tool builds its content
  // after that frame is on screen, and the query index starts only after the content is on screen too.
  let panelCleanup = null, panelOwner = null, panelSize = 'half', panelKey = '', panelToken = 0;
  let builtWaiters = [];
  const pTitle = panel.querySelector('.tpanel-title'), pBody = panel.querySelector('.tpanel-body'),
    pHint = panel.querySelector('.tpanel-hint'), pIco = panel.querySelector('.tpanel-ico');
  const grab = panel.querySelector('.tpanel-grab'), head = panel.querySelector('.tpanel-head');
  function whenBuilt(fn) { if (buildGate) builtWaiters.push(fn); else fn(); }
  function openGate() {
    if (buildGate) return;
    let done;
    buildGate = new Promise((res) => { done = res; });
    buildGate.done = done;
    buildGate.timer = setTimeout(closeGate, 3000); // never hold the index back for long
  }
  function closeGate() {
    const g = buildGate;
    if (!g) return;
    buildGate = null;
    clearTimeout(g.timer);
    g.done();
    const w = builtWaiters; builtWaiters = [];
    for (const f of w) { try { f(); } catch (e) { console.error(e); } }
  }
  function openToolPanel(t) {
    const box = document.createElement('div');
    box.className = 'tpanel-content';
    box.innerHTML = '<p class="tpanel-wait" role="status"><span class="tp-spin" aria-hidden="true"></span><span>Preparing</span></p>';
    showPanel(t.label, box, { owner: t, icon: t.icon, hint: t.panelHint || hintOf(t) });
    const tok = panelToken;
    openGate();
    afterPaint(() => {
      if (tok !== panelToken || destroyed || panel.hidden) { closeGate(); return; }
      box.innerHTML = '';
      try { const c = t.panel(box, ctx); panelCleanup = typeof c === 'function' ? c : null; } catch (e) { console.error(e); box.textContent = 'This tool could not start. Reload the page and try again.'; }
      afterPaint(closeGate);
    });
  }
  function showPanel(title, elm, o = {}) {
    panelToken++;
    if (panelCleanup && o.owner !== panelOwner) { const c = panelCleanup; panelCleanup = null; try { c(); } catch (e) { console.error(e); } }
    const wasHidden = panel.hidden;
    panelOwner = o.owner || active;
    pTitle.textContent = title || '';
    pIco.innerHTML = iconHTML(o.icon || (panelOwner && panelOwner.icon) || 'info');
    pHint.textContent = o.hint || '';
    pHint.hidden = !o.hint;
    pBody.innerHTML = '';
    if (elm) pBody.appendChild(elm);
    panel.hidden = false;
    stage.classList.add('panel-open');
    // the height this panel had last time (per tool), when it opens or shows another tool's content
    const key = o.owner ? o.owner.id : (active !== VIEW && title === active.label ? active.id : 'panel:' + (title || ''));
    if (wasHidden || key !== panelKey) { panelKey = key; setSize(o.size || rememberedSize(key), { remember: false }); }
    else dropCover();
    if (wasHidden) bringStageIntoView();
    fitPanelToWindow();
    requestOverlay();
  }

  // ---------- computers: the panel stays inside the window ----------
  // The side panel fills the drawing area from top to bottom. Where part of the drawing area is outside the window
  // (a short window, the page scrolled, the Model's extra settings row), the panel is cut to the part on screen, so
  // its buttons (Save, Undo, Close shape...) are never below the bottom of the window; its content scrolls inside
  // it (.tpanel-body). A panel keeps at least PANEL_MIN_H; then its bottom, where the buttons are, is kept in view.
  const PANEL_INSET = 12, PANEL_MIN_H = 260;
  let winRaf = 0;
  function fitPanelToWindow() {
    if (winRaf) { cancelAnimationFrame(winRaf); winRaf = 0; }
    const clear = () => { if (panel.style.top || panel.style.bottom) { panel.style.top = ''; panel.style.bottom = ''; } };
    if (panel.hidden || ctx.isPhone || destroyed || hidden) { clear(); return; }
    const sr = stage.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!sr.height || !vh) { clear(); return; }
    let top = Math.max(PANEL_INSET, Math.round(PANEL_INSET - sr.top));
    let bottom = Math.max(PANEL_INSET, Math.round(sr.bottom - vh + PANEL_INSET));
    if (sr.height - top - bottom < PANEL_MIN_H) {
      top = Math.max(PANEL_INSET, Math.round(sr.height - bottom - PANEL_MIN_H));
      if (sr.height - top - bottom < PANEL_MIN_H) bottom = Math.max(PANEL_INSET, Math.round(sr.height - top - PANEL_MIN_H));
    }
    if (top === PANEL_INSET && bottom === PANEL_INSET) { clear(); return; }
    panel.style.top = top + 'px'; panel.style.bottom = bottom + 'px';
  }
  // a panel that opens while the bottom of the drawing area is a little below the window: the page scrolls just
  // enough to show the whole drawing area (when it fits in the window), so the panel gets its full height
  function bringStageIntoView() {
    if (ctx.isPhone || stage.classList.contains('is-full') || document.fullscreenElement || document.webkitFullscreenElement) return;
    const sr = stage.getBoundingClientRect(), vh = window.innerHeight || 0;
    if (!vh || sr.bottom <= vh || sr.height > vh - 16) return;
    const dy = Math.round(Math.min(sr.bottom - vh + 8, sr.top - 8));
    if (dy > 0) window.scrollBy({ top: dy, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  const onWindowMove = () => { if (!winRaf && !panel.hidden && !ctx.isPhone) winRaf = requestAnimationFrame(fitPanelToWindow); };
  window.addEventListener('scroll', onWindowMove, { passive: true });
  window.addEventListener('resize', onWindowMove);
  // byHost: the host switches tools (keep the tool); otherwise the person closed it
  function closePanel(byHost) {
    if (panel.hidden) return;
    panelToken++;
    closeGate();
    const c = panelCleanup; panelCleanup = null;
    if (c) { try { c(); } catch (e) { console.error(e); } }
    panel.hidden = true; panelOwner = null; panelKey = ''; dropCover();
    panel.style.height = ''; panel.style.top = ''; panel.style.bottom = '';
    pBody.innerHTML = '';
    stage.classList.remove('panel-open');
    delete stage.dataset.panelSize;
    if (!byHost && active !== VIEW && active.kind === 'panel') activate('view');
    if (!byHost) { const b = bar.querySelector(`[data-tool="${active.id}"]`); if (b) b.focus({ preventScroll: true }); }
    requestOverlay();
  }
  panel.querySelector('.tpanel-x').addEventListener('click', () => closePanel(false));

  // heights of the bottom sheet (CSS px) for the stage as it is now
  let heights = null;
  function sheetHeights() {
    if (heights) return heights;
    const H = stage.clientHeight, bh = bar.offsetHeight || 60;
    const avail = Math.max(120, H - bh);
    const peek = Math.round(Math.min(avail * 0.5, Math.max(150, H * 0.25)));
    const half = Math.round(Math.min(avail, Math.max(peek + 48, Math.min(avail * 0.5, 440))));
    const full = Math.round(Math.min(avail, Math.max(half + 48, avail - Math.max(64, H * 0.12))));
    heights = { peek, half, full };
    return heights;
  }
  function applyHeight() {
    if (panel.hidden || !ctx.isPhone) { panel.style.height = ''; return; }
    panel.style.height = sheetHeights()[panelSize] + 'px';
  }
  // size: 'peek' | 'half' | 'full'. The drawing does not move (moving it would mean drawing it again, slow on
  // phones); Fit and the tools' "show it" (zoomTo) use the part of the drawing above the panel.
  function setSize(size, o = {}) {
    if (!SIZES.includes(size)) size = 'half';
    panelSize = size;
    panel.dataset.size = size;
    if (!panel.hidden && ctx.isPhone) stage.dataset.panelSize = size; else delete stage.dataset.panelSize;
    applyHeight();
    dropCover();
    grab.setAttribute('aria-label', `Panel size: ${SIZE_WORDS[size]}. Tap to change it`);
    if (o.remember !== false && panelKey) rememberSize(panelKey, size);
  }
  // the grab bar and the title row: drag to any height, or tap the grab bar for the next height
  // (small, half, tall); dragging a small panel down closes it
  let drag = null;
  const startDrag = (e, el) => {
    if (!ctx.isPhone || (e.button && e.button !== 0) || e.target.closest('.tpanel-x')) return;
    const h0 = panel.getBoundingClientRect().height;
    drag = { el, y0: e.clientY, h0, t0: performance.now(), id: e.pointerId, moved: false, v: 0, ly: e.clientY, lt: performance.now(), size: panelSize };
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  };
  const moveDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y0;
    if (!drag.moved && Math.abs(dy) < 6) return;
    if (!drag.moved) { drag.moved = true; panel.classList.add('dragging'); }
    const now = performance.now(), dt = Math.max(1, now - drag.lt);
    drag.v = drag.v * 0.5 + ((e.clientY - drag.ly) / dt) * 0.5; // px per ms, down is positive
    drag.ly = e.clientY; drag.lt = now;
    const H = sheetHeights();
    panel.style.height = Math.round(Math.max(56, Math.min(H.full, drag.h0 - dy))) + 'px';
  };
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    panel.classList.remove('dragging');
    if (!d.moved) {
      if (d.el === grab && e.type === 'pointerup') setSize(SIZES[(SIZES.indexOf(panelSize) + 1) % SIZES.length]);
      return;
    }
    if (e.type === 'pointercancel') { setSize(d.size, { remember: false }); return; }
    const H = sheetHeights();
    const h = panel.getBoundingClientRect().height;
    const i0 = SIZES.indexOf(d.size);
    let to;
    if (d.v > 0.4) to = i0 - 1;                  // flicked down
    else if (d.v < -0.4) to = i0 + 1;            // flicked up
    else to = SIZES.reduce((b, s, i) => (Math.abs(H[s] - h) < Math.abs(H[SIZES[b]] - h) ? i : b), 0);
    if (to < 0 || h < H.peek * 0.6) { closePanel(false); return; }
    setSize(SIZES[Math.min(to, SIZES.length - 1)]);
  };
  for (const el of [grab, head]) {
    el.addEventListener('pointerdown', (e) => startDrag(e, el));
    el.addEventListener('pointermove', moveDrag);
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
  }
  // keyboard: Enter or Space on the grab bar goes to the next height, arrows make it bigger or smaller
  grab.addEventListener('click', (e) => { if (e.detail === 0) setSize(SIZES[(SIZES.indexOf(panelSize) + 1) % SIZES.length]); });
  grab.addEventListener('keydown', (e) => {
    const i = SIZES.indexOf(panelSize);
    if (e.key === 'ArrowUp' && i < SIZES.length - 1) { e.preventDefault(); setSize(SIZES[i + 1]); }
    else if (e.key === 'ArrowDown' && i > 0) { e.preventDefault(); setSize(SIZES[i - 1]); }
  });
  panel.addEventListener('transitionend', dropCover);
  panel.addEventListener('animationend', dropCover);

  // What the panel and bars cover on the drawing canvas, CSS px (for zoomTo and Fit). Kept until the layout changes,
  // so readouts that ask on every frame of a gesture never make the browser lay the page out again.
  // Computers: the panel sits beside the drawing (the drawing is made narrower), so it covers nothing.
  // Phones: the bottom sheet covers the bottom of the drawing; its resting height is used (not a height in between).
  function panelCover() {
    if (coverCache) return coverCache;
    coverCache = measureCover();
    return coverCache;
  }
  function measureCover() {
    const out = { top: 0, right: 0, bottom: 0, left: 0 };
    if (hidden || destroyed) return out;
    const cr = canvas.getBoundingClientRect();
    if (!cr.width || !cr.height) return out;
    const bb = bar.getBoundingClientRect();
    if (ctx.isPhone) out.bottom = Math.max(0, Math.min(cr.height, cr.bottom - bb.top));
    else out.left = Math.max(0, Math.min(cr.width, bb.right - cr.left));
    if (!panel.hidden) {
      if (ctx.isPhone) out.bottom = Math.max(out.bottom, Math.min(cr.height, cr.bottom - (bb.top - sheetHeights()[panelSize])));
      else { const pr = panel.getBoundingClientRect(); out.right = Math.max(0, Math.min(cr.width, cr.right - pr.left)); }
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
    // the bottom sheet's heights follow the stage (full screen, turning the phone)
    heights = null;
    applyHeight();
    if (!panel.hidden && ctx.isPhone) stage.dataset.panelSize = panelSize; else delete stage.dataset.panelSize;
    fitPanelToWindow();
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
      tipSeen();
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
  function focusPanelInput() { requestAnimationFrame(() => whenBuilt(() => { const i = panel.querySelector('input[type="search"], input[type="text"]'); if (i) i.focus(); })); }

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
    onWindowMove(); // the settings row above the drawing can change height with the sheet
    for (const t of [...widgets, ...tools]) if (t.onSheet && (started.has(t) || t.always || widgets.includes(t))) { try { t.onSheet(ctx); } catch (e) { console.error(t.id, e); } }
    requestOverlay();
    if (sheetWait) { const r = sheetWait; sheetWait = null; requestAnimationFrame(() => requestAnimationFrame(r)); }
  }

  function show(on) {
    hidden = !on;
    dropCover();
    stage.classList.toggle('tools-off', hidden);
    if (hidden) { cancelPresses(); presses.clear(); showTip(false); const g = overlay.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, overlay.width, overlay.height); }
    else requestOverlay();
  }
  function destroy() {
    destroyed = true;
    clearTimeout(tipTimer);
    if (active !== VIEW) { try { active.deactivate && active.deactivate(ctx); } catch (e) { /* ignore */ } }
    closePanel(true);
    for (const c of widgetCleanups) { try { c(); } catch (e) { /* ignore */ } }
    for (const t of [...tools, ...widgets]) if (t.dispose) { try { t.dispose(ctx); } catch (e) { /* ignore */ } }
    store.flush && store.flush();
    ro.disconnect();
    window.removeEventListener('scroll', onWindowMove);
    window.removeEventListener('resize', onWindowMove);
    if (winRaf) cancelAnimationFrame(winRaf);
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
    overlay.remove(); bar.remove(); hintEl.remove(); tipEl.remove(); panel.remove(); widgetBox.remove();
    stage.classList.remove('has-tools', 'panel-open', 'tools-compact', 'tools-off', 'tip-on', 'tool-pointer');
    delete stage.dataset.tool; delete stage.dataset.panelSize;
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
  // A tool hands a press it owns back to the sheet (a finger that starts to drag pans the drawing): the sheet
  // takes it from where the finger went down, so the drawing follows the finger. No tap is sent for it.
  function releasePress(id) {
    const p = presses.get(id);
    if (!p || !p.owned) return false;
    p.owned = false; p.moved = true;
    if (viewer.adoptPointer) viewer.adoptPointer(id, p.x0, p.y0, p.type);
    return true;
  }
  const host = { ctx, ready, activate, exportOptions, setSheet, show, destroy, requestOverlay, releasePress, get active() { return active.id; }, closePanel: () => closePanel(false),
    // phones: the bottom sheet's height ('peek' | 'half' | 'full'); panelReady: resolves when the open panel's content is built
    get panelSize() { return panel.hidden ? null : panelSize; }, setPanelSize: (s) => { if (!panel.hidden) setSize(s); },
    get panelReady() { return new Promise((res) => whenBuilt(res)); } };
  ctx.host = host;
  return host;
}
