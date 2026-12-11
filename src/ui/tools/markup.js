// Markup tool: review marks on the sheet for people who have never used AutoCAD. Revision clouds, arrows, callouts,
// notes, boxes, circles, highlighter, pen, lines and rubber stamps (Approved, Revise and resubmit, ...), each with
// the reviewer's name and the date. Marks are kept per sheet in sheet millimetres (they stay on the drawing at any
// zoom), saved for this file in this browser (ctx.store), listed with tap to zoom, and go into downloads (drawn on
// top of the unchanged drawing, optionally also as PDF comments). Drawing code: src/render/markupDraw.js.
import { CanvasDevice } from '../../render/canvasDevice.js';
import { buildMarkup, drawParts, measurer, unitOf, mapItems, stampLayout, STAMPS, fmtDate, hasMarkups, stampTitle, COMPANY } from '../../render/markupDraw.js';
import {
  COLORS, WIDTHS, HIGHLIGHT_RGB, makeItem, widthFor, finishStroke, hitTest, handlesOf, dragHandle, moveItem, History,
  readStore, validItem, STORE_KEY, listTitle, clone, nextTag,
} from './markup/model.js';
import { ensureMarkupIcons, ico } from './markup/icons.js';
import './markup/markup.css';

const AUTHOR_KEY = 'lapiz-markup-author';
const TOOLS = [
  { id: 'select', label: 'Select', icon: 'mk-select', hint: { mouse: 'Click a markup to change it. Drag it to move, drag a dot to resize.', touch: 'Tap a markup to change it. Drag it to move, drag a dot to resize.' } },
  { id: 'cloud', label: 'Cloud', icon: 'mk-cloud', hint: { mouse: 'Drag a box around the area. Or click points around it, then click the first point.', touch: 'Drag a box around the area. Or tap points around it, then tap the first point.' } },
  { id: 'arrow', label: 'Arrow', icon: 'mk-arrow', hint: 'Drag from the start to the point the arrow shows.' },
  { id: 'text', label: 'Note', icon: 'mk-text', hint: { mouse: 'Click where the note goes, then type.', touch: 'Tap where the note goes, then type.' } },
  { id: 'callout', label: 'Callout', icon: 'mk-callout', hint: 'Drag from the spot to where the note goes, then type.' },
  { id: 'highlight', label: 'Highlight', icon: 'mk-highlight', hint: 'Drag over what you want to highlight.' },
  { id: 'rect', label: 'Box', icon: 'mk-rect', hint: 'Drag to draw a box.' },
  { id: 'ellipse', label: 'Circle', icon: 'mk-ellipse', hint: 'Drag to draw a circle or an oval.' },
  { id: 'pen', label: 'Pen', icon: 'mk-pen', hint: { mouse: 'Draw freely with the mouse.', touch: 'Draw with one finger. Two fingers move the drawing.' } },
  { id: 'line', label: 'Line', icon: 'mk-line', hint: 'Drag to draw a straight line.' },
  { id: 'polyline', label: 'Lines', icon: 'mk-polyline', hint: { mouse: 'Click each corner. Click the last point again, or press Finish.', touch: 'Tap each corner. Tap the last point again, or press Finish.' } },
  { id: 'stamp', label: 'Stamp', icon: 'mk-stamp', hint: { mouse: 'Choose a stamp, then click where it goes.', touch: 'Choose a stamp, then tap where it goes.' } },
];
const STAMP_ORDER = ['approved', 'asNoted', 'revise', 'rejected', 'info', 'checked', 'custom'];
const COMPANY_KEY = 'lapiz-markup-company', COMPANY_ON_KEY = 'lapiz-markup-company-on', CUSTOM_KEY = 'lapiz-markup-custom';
const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private window */ } };
const companyName = () => lsGet(COMPANY_KEY) || COMPANY;
const companyOn = () => lsGet(COMPANY_ON_KEY) === '1';
// own wording of the Custom stamp: { code, label }
function customWording() { try { const v = JSON.parse(lsGet(CUSTOM_KEY) || 'null'); if (v && v.label) return v; } catch (e) { /* default */ } return { code: '', label: STAMPS.custom.label }; }
const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = (rgb) => `rgb(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0})`;
const sameRgb = (a, b) => a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

// ---------- state per open drawing ----------
const states = new WeakMap();
function S(ctx) {
  let s = states.get(ctx);
  if (!s) {
    s = {
      data: { v: 1, sheets: {} }, tool: 'select', color: COLORS[0].rgb, widthId: 'medium', stamp: 'approved',
      sel: null, hidden: false, comments: false, hist: new Map(), drag: null, pts: null, hover: null,
      preview: null, fontsVer: 0, cache: new WeakMap(), panel: null, lastUp: null, ready: false, exporting: false,
    };
    states.set(ctx, s);
  }
  return s;
}
function author() { try { return localStorage.getItem(AUTHOR_KEY) || ''; } catch (e) { return ''; } }
function setAuthor(name) { try { localStorage.setItem(AUTHOR_KEY, name); } catch (e) { /* private window: this visit only */ } memAuthor = name; }
let memAuthor = '';
const authorName = () => author() || memAuthor;

// Sheet size and model scale the marks of this sheet are drawn in (the Model sheet changes with its paper size).
function frameOf(ctx, idx = ctx.sheetIdx) {
  const e = ctx.engine, doc = ctx.doc;
  if (doc && typeof e.markupFrame === 'function') { try { return e.markupFrame(doc, idx, ctx.rec && ctx.rec.modelPaper); } catch (er) { /* below */ } }
  const sh = doc && doc.sheets ? doc.sheets[idx] : null;
  return { w: sh ? sh.widthMM : 420, h: sh ? sh.heightMM : 297, s: 1 };
}
// The sheet's markup record, its marks moved into the sheet as drawn now.
function sheetRec(ctx, idx = ctx.sheetIdx, create = false) {
  const s = S(ctx);
  let r = s.data.sheets[idx];
  const f = frameOf(ctx, idx);
  if (!r) {
    if (!create) return null;
    const sh = ctx.doc && ctx.doc.sheets ? ctx.doc.sheets[idx] : null;
    r = s.data.sheets[idx] = { name: sh ? sh.name : '', frame: f, items: [] };
  } else if (!r.frame || r.frame.w !== f.w || r.frame.h !== f.h || r.frame.s !== f.s) {
    if (r.frame && r.items.length) r.items = mapItems(r.items, r.frame, f);
    r.frame = f;
  }
  return r;
}
const items = (ctx) => { const r = sheetRec(ctx); return r ? r.items : []; };
function hist(ctx) { const s = S(ctx); let h = s.hist.get(ctx.sheetIdx); if (!h) { h = new History(); s.hist.set(ctx.sheetIdx, h); } return h; }
function save(ctx) {
  const s = S(ctx);
  const out = { v: 1, sheets: {} };
  for (const [k, r] of Object.entries(s.data.sheets)) if (r.items.length) out.sheets[k] = r;
  try { ctx.store.set(STORE_KEY, Object.keys(out.sheets).length ? out : undefined); } catch (e) { console.warn(e); }
}
// Change the marks of this sheet (one undo step).
function commit(ctx, next, { record = true } = {}) {
  const r = sheetRec(ctx, ctx.sheetIdx, true);
  if (record) hist(ctx).record(r.items);
  r.items = next;
  save(ctx);
  changed(ctx);
}
function changed(ctx) { ctx.viewer.requestOverlay(); refreshPanel(ctx); }

function envOf(ctx) {
  const s = S(ctx);
  const f = frameOf(ctx);
  const fonts = typeof ctx.engine.getFonts === 'function' ? ctx.engine.getFonts() : null;
  if (!s.env || s.env.f !== f || s.env.ver !== s.fontsVer) s.env = { f, ver: s.fontsVer, fonts, measure: measurer(fonts), u: unitOf(f.w, f.h) };
  return s.env;
}
function built(ctx, it) {
  const s = S(ctx), env = envOf(ctx);
  let c = s.cache.get(it);
  if (!c || c.env !== env) { c = { env, b: buildMarkup(it, env) }; s.cache.set(it, c); }
  return c.b;
}
const tolMM = (ctx, ev) => (ev && ev.pointerType === 'mouse' ? 7 : 16) / Math.max(1e-6, ctx.viewer.pxPerMM());
const findItem = (ctx, id) => items(ctx).find(it => it.id === id) || null;

// ---------- drawing on the overlay ----------
function drawOverlay(g, ctx) {
  const s = S(ctx);
  const active = ctx.activeTool === 'markup';
  const list = s.hidden ? [] : items(ctx);
  const V = ctx.viewer;
  const d = V.dpr || 1, k = V.pxPerMM(), o = V.sheetToScreen(0, 0);
  if (list.length || s.preview) {
    g.save();
    const dev = new CanvasDevice(g, { pxPerMM: k * d, background: null });
    dev.k = k * d;
    g.setTransform(k * d, 0, 0, -k * d, o.x * d, o.y * d);
    g.lineCap = 'butt'; g.lineJoin = 'round';
    for (const it of list) {
      if (s.drag && s.drag.id === it.id && s.preview) continue; // drawn below as it moves
      drawParts(dev, built(ctx, it).parts);
    }
    if (s.preview) drawParts(dev, buildMarkup(s.preview, envOf(ctx)).parts);
    g.restore();
  }
  if (!active) return;
  // selection: dashed frame and round handles
  const sel = s.sel && !s.hidden ? (s.preview && s.drag && s.drag.id === s.sel ? s.preview : findItem(ctx, s.sel)) : null;
  if (sel && s.tool === 'select') {
    const b = buildMarkup(sel, envOf(ctx)).box;
    if (b) {
      const p0 = V.sheetToScreen(b[0], b[3]), p1 = V.sheetToScreen(b[2], b[1]);
      g.save();
      g.setLineDash([5, 4]); g.lineWidth = 1.25; g.strokeStyle = 'rgba(19, 67, 192, .9)';
      g.strokeRect(p0.x - 5, p0.y - 5, p1.x - p0.x + 10, p1.y - p0.y + 10);
      g.setLineDash([]);
      for (const h of handlesOf(sel, envOf(ctx))) {
        const q = V.sheetToScreen(h.p[0], h.p[1]);
        g.beginPath(); g.arc(q.x, q.y, coarse() ? 9 : 6.5, 0, Math.PI * 2);
        g.fillStyle = '#fff'; g.fill(); g.lineWidth = 2; g.strokeStyle = '#1343c0'; g.stroke();
      }
      g.restore();
    }
  }
  // a cloud being made point by point
  if (s.pts && s.pts.length) {
    const pts = s.pts.map(p => V.sheetToScreen(p[0], p[1]));
    g.save();
    g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y));
    if (s.hover) { const h = V.sheetToScreen(s.hover[0], s.hover[1]); g.lineTo(h.x, h.y); }
    g.setLineDash([6, 5]); g.lineWidth = 2; g.strokeStyle = css(s.color); g.stroke(); g.setLineDash([]);
    const big = s.tool === 'cloud' ? 0 : pts.length - 1; // the point that finishes it when tapped again
    pts.forEach((p, i) => { g.beginPath(); g.arc(p.x, p.y, i !== big ? 4 : (coarse() ? 11 : 8), 0, Math.PI * 2); g.fillStyle = i !== big ? css(s.color) : 'rgba(255,255,255,.9)'; g.fill(); g.lineWidth = 2; g.strokeStyle = css(s.color); g.stroke(); });
    g.restore();
  }
}

// ---------- pointer ----------
function onPointer(ev, ctx) {
  const s = S(ctx);
  const p = [ev.xmm, ev.ymm];
  if (ev.type === 'hover') { if (s.pts) { s.hover = p; ctx.viewer.requestOverlay(); } return false; }
  if (ev.type === 'leave') { if (s.hover) { s.hover = null; ctx.viewer.requestOverlay(); } return false; }
  if (ev.type === 'cancel') { s.drag = null; s.preview = null; ctx.viewer.requestOverlay(); return true; }
  if (s.hidden && ev.type === 'down') { ctx.ui.toast('Markups are hidden. Tap Show markups to see and change them.'); return false; }
  const t = s.tool;
  if (t === 'select') return selectPointer(ev, ctx, p);
  if (ev.type === 'tap') return false;
  if (ev.type === 'down') {
    s.drag = { tool: t, start: p, last: p, sx: ev.sx, sy: ev.sy, moved: false, pts: [p] };
    s.hover = null;
    if (t === 'pen' || t === 'highlight') s.preview = newItem(ctx, t, { pts: [p, p] });
    return true;
  }
  const dr = s.drag;
  if (!dr) return false;
  if (ev.type === 'move') {
    if (Math.hypot(ev.sx - dr.sx, ev.sy - dr.sy) > (ev.pointerType === 'mouse' ? 3 : 8)) dr.moved = true;
    dr.last = p;
    if (t === 'pen' || t === 'highlight') { dr.pts.push(p); s.preview = { ...s.preview, pts: dr.pts.slice() }; }
    else if (dr.moved) s.preview = shapeFor(ctx, t, dr.start, p);
    ctx.viewer.requestOverlay();
    return true;
  }
  if (ev.type === 'up') {
    s.drag = null;
    const prev = s.preview; s.preview = null;
    finishGesture(ctx, t, dr, p, prev, ev);
    ctx.viewer.requestOverlay();
    return true;
  }
  return false;
}
function newItem(ctx, kind, geom) {
  const s = S(ctx), env = envOf(ctx);
  const color = kind === 'highlight' ? (sameRgb(s.color, COLORS[0].rgb) ? HIGHLIGHT_RGB : s.color) : kind === 'stamp' ? (STAMPS[geom.stamp] || STAMPS.approved).color : s.color;
  if (kind === 'stamp') {
    if (geom.stamp === 'custom') { const w = customWording(); geom = { ...geom, code: w.code, label: w.label }; }
    if (companyOn()) geom = { ...geom, company: companyName() };
  }
  return makeItem(kind, geom, { color, lw: widthFor(kind, s.widthId, env.u), author: authorName(), u: env.u });
}
function shapeFor(ctx, t, a, b) {
  if (t === 'rect' || t === 'ellipse') return newItem(ctx, t, { a, b });
  if (t === 'line' || t === 'arrow') return newItem(ctx, t, { a, b });
  if (t === 'cloud') return newItem(ctx, 'cloud', { pts: [a, [b[0], a[1]], b, [a[0], b[1]]] });
  if (t === 'callout') return newItem(ctx, 'callout', { a, b, text: '...' });
  return null;
}
function finishGesture(ctx, t, dr, p, prev, ev) {
  const s = S(ctx), V = ctx.viewer;
  const pxmm = V.pxPerMM();
  const span = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]) * pxmm;
  if (t === 'pen' || t === 'highlight') {
    const pts = finishStroke(dr.pts, 0.6 / pxmm);
    if (span(pts[0], pts[pts.length - 1]) < 3 && pts.length <= 2) return;
    return create(ctx, { ...prev, pts });
  }
  if (t === 'rect' || t === 'ellipse') {
    if (!dr.moved || Math.abs(p[0] - dr.start[0]) * pxmm < 6 || Math.abs(p[1] - dr.start[1]) * pxmm < 6) return hintOnce(ctx, 'Drag to draw it: press, move, then let go.');
    return create(ctx, shapeFor(ctx, t, dr.start, p));
  }
  if (t === 'line' || t === 'arrow') {
    if (!dr.moved || span(dr.start, p) < 8) return hintOnce(ctx, 'Drag to draw it: press, move, then let go.');
    return create(ctx, shapeFor(ctx, t, dr.start, p));
  }
  if (t === 'cloud' && dr.moved && !s.pts && Math.abs(p[0] - dr.start[0]) * pxmm > 10 && Math.abs(p[1] - dr.start[1]) * pxmm > 10) return create(ctx, shapeFor(ctx, 'cloud', dr.start, p));
  if (t === 'cloud' || t === 'polyline') {
    // point by point. Cloud: tap the first point to close. Lines: tap the last point again. Or press Finish.
    const tap = coarse() ? 'Tap' : 'Click';
    if (!s.pts) {
      s.pts = [p]; s.lastUp = { t: performance.now(), p };
      setHint(ctx, t === 'cloud' ? tap + ' the next corner. ' + tap + ' the first point to close the cloud.' : tap + ' the next corner. ' + tap + ' the last point again to finish.');
      refreshPanel(ctx); return;
    }
    const near = ev.pointerType === 'mouse' ? 10 : 22;
    const now = performance.now(), last = s.lastUp, endPt = s.pts[s.pts.length - 1];
    const again = span(endPt, p) < near || (last && now - last.t < 350 && span(last.p, p) < 12);
    if (t === 'cloud' && s.pts.length >= 3 && (span(s.pts[0], p) < near || again)) { finishPoints(ctx); return; }
    if (t === 'polyline' && s.pts.length >= 2 && again) { finishPoints(ctx); return; }
    if (span(endPt, p) >= 4) s.pts.push(p);
    s.lastUp = { t: now, p };
    refreshPanel(ctx);
    return;
  }
  if (t === 'text') {
    const it = newItem(ctx, 'text', { b: p });
    return askText(ctx, { title: 'New note', value: '', placeholder: 'Type the note' }).then(txt => { if (txt) create(ctx, { ...it, text: txt }); });
  }
  if (t === 'callout') {
    const env = envOf(ctx);
    const b = dr.moved && span(dr.start, p) > 20 ? p : [dr.start[0] + 18 * env.u, dr.start[1] + 14 * env.u];
    const it = newItem(ctx, 'callout', { a: dr.start, b });
    return askText(ctx, { title: 'New callout', value: '', placeholder: 'Type what needs doing here' }).then(txt => { if (txt) create(ctx, { ...it, text: txt }); });
  }
  if (t === 'stamp') {
    return needAuthor(ctx, true).then((name) => {
      if (name == null) return;
      const it = newItem(ctx, 'stamp', { c: p, stamp: s.stamp });
      create(ctx, { ...it, author: name });
    });
  }
}
function finishPoints(ctx) {
  const s = S(ctx);
  const pts = s.pts, kind = s.tool === 'polyline' ? 'polyline' : 'cloud';
  s.pts = null; s.lastUp = null; s.hover = null;
  setHint(ctx, hintOf(s.tool));
  if (pts && pts.length >= (kind === 'cloud' ? 3 : 2)) create(ctx, newItem(ctx, kind, { pts }));
  else { ctx.viewer.requestOverlay(); refreshPanel(ctx); }
}
function cancelPoints(ctx) { const s = S(ctx); s.pts = null; s.hover = null; s.lastUp = null; setHint(ctx, hintOf(s.tool)); changed(ctx); }
// Add a new markup; the reviewer's name is asked the first time.
function create(ctx, it) {
  if (!it) return;
  const go = (name) => { commit(ctx, [...items(ctx), { ...it, author: it.author || name || '' }]); announce(ctx, it); };
  if (authorName()) go(authorName()); else needAuthor(ctx, false).then(go);
}
function announce(ctx, it) {
  const el = S(ctx).panel && S(ctx).panel.querySelector('.mk-live');
  if (el) el.textContent = listTitle(it) + ' added.';
}
let hintTimer = 0;
function hintOnce(ctx, text) { setHint(ctx, text); clearTimeout(hintTimer); hintTimer = setTimeout(() => setHint(ctx, hintOf(S(ctx).tool)), 2600); }
function hintOf(id) { const t = TOOLS.find(x => x.id === id); const h = t && t.hint; return !h ? '' : typeof h === 'string' ? h : coarse() ? h.touch : h.mouse; }
function setHint(ctx, text) { if (ctx.ui && ctx.ui.setHint) ctx.ui.setHint(text); }

function selectPointer(ev, ctx, p) {
  const s = S(ctx), env = envOf(ctx);
  const tol = tolMM(ctx, ev);
  if (ev.type === 'tap') { if (s.sel) { s.sel = null; changed(ctx); } return false; }
  if (ev.type === 'down') {
    const sel = s.sel ? findItem(ctx, s.sel) : null;
    if (sel) {
      const hs = handlesOf(sel, env);
      let best = null, bd = Infinity;
      for (const h of hs) { const d = Math.hypot(h.p[0] - p[0], h.p[1] - p[1]); if (d < bd) { bd = d; best = h; } }
      if (best && bd <= tol * 1.3) { s.drag = { mode: 'handle', key: best.key, id: sel.id, start: p, orig: sel, moved: false, sx: ev.sx, sy: ev.sy }; return true; }
    }
    const hit = hitTest(items(ctx), p, tol, env);
    if (!hit) return false; // the press moves the sheet; a tap clears the selection
    const was = s.sel === hit.id;
    s.sel = hit.id;
    s.drag = { mode: 'move', id: hit.id, start: p, orig: hit, moved: false, sx: ev.sx, sy: ev.sy, was };
    changed(ctx);
    return true;
  }
  const dr = s.drag;
  if (!dr) return false;
  if (ev.type === 'move') {
    if (!dr.moved && Math.hypot(ev.sx - dr.sx, ev.sy - dr.sy) < (ev.pointerType === 'mouse' ? 3 : 8)) return true;
    dr.moved = true;
    s.preview = dr.mode === 'move' ? moveItem(dr.orig, p[0] - dr.start[0], p[1] - dr.start[1]) : dragHandle(dr.orig, dr.key, p, env);
    s.preview.id = dr.id;
    ctx.viewer.requestOverlay();
    return true;
  }
  if (ev.type === 'up') {
    const prev = s.preview;
    s.drag = null; s.preview = null;
    if (dr.moved && prev) commit(ctx, items(ctx).map(it => (it.id === dr.id ? prev : it)));
    else if (dr.mode === 'move') {
      // a second tap on a selected note edits its text
      const now = performance.now();
      const it = findItem(ctx, dr.id);
      if (it && dr.was && (it.kind === 'text' || it.kind === 'callout') && s.lastTap && s.lastTap.id === it.id && now - s.lastTap.t < 450) editText(ctx);
      s.lastTap = { id: dr.id, t: now };
      ctx.viewer.requestOverlay();
    }
    return true;
  }
  return false;
}

// ---------- keys ----------
function onKey(e, ctx) {
  const s = S(ctx);
  if (e.key === 'Escape') {
    if (s.pts) { cancelPoints(ctx); return true; }
    if (s.drag) { s.drag = null; s.preview = null; ctx.viewer.requestOverlay(); return true; }
    if (s.sel) { s.sel = null; changed(ctx); return true; }
    return false;
  }
  if (e.key === 'Enter' && s.pts) { finishPoints(ctx); return true; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && s.sel) { removeSelected(ctx); return true; }
  return false;
}
function onDocKey(e, ctx) {
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(ctx); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(ctx); }
}
function undo(ctx) { const h = hist(ctx); const r = sheetRec(ctx, ctx.sheetIdx, true); const prev = h.undo(r.items); if (!prev) return; r.items = prev; S(ctx).sel = null; save(ctx); changed(ctx); }
function redo(ctx) { const h = hist(ctx); const r = sheetRec(ctx, ctx.sheetIdx, true); const nx = h.redo(r.items); if (!nx) return; r.items = nx; S(ctx).sel = null; save(ctx); changed(ctx); }
function removeSelected(ctx) {
  const s = S(ctx);
  const it = s.sel && findItem(ctx, s.sel);
  if (!it) return;
  s.sel = null;
  commit(ctx, items(ctx).filter(x => x.id !== it.id));
  ctx.ui.toast(listTitle(it) + ' deleted. Undo brings it back.');
}
function updateSelected(ctx, fn) {
  const s = S(ctx);
  const it = s.sel && findItem(ctx, s.sel);
  if (!it) return;
  const nx = fn(clone(it));
  if (nx) commit(ctx, items(ctx).map(x => (x.id === it.id ? nx : x)));
}
function editText(ctx) {
  const s = S(ctx);
  const it = s.sel && findItem(ctx, s.sel);
  if (!it) return;
  const note = it.kind === 'text' || it.kind === 'callout';
  askText(ctx, { title: note ? 'Edit the text' : 'Comment on this ' + listTitle(it).toLowerCase(), value: it.text || '', placeholder: note ? 'Type the note' : 'What should be done here?', allowEmpty: !note })
    .then(txt => { if (txt == null) return; if (note && !txt) return; updateSelected(ctx, x => ({ ...x, text: txt })); });
}

// ---------- small dialogs on the sheet (text, name) ----------
let dialogOpen = null;
// A small card on the sheet with one or more fields. Resolves with the text (one field), the list of texts (several
// fields: o.fields = [{ label, value, placeholder, short, maxLength }]), or null when cancelled.
function dialog(ctx, o) {
  if (dialogOpen) dialogOpen(null);
  const { title, help, multiline, okLabel, allowEmpty } = o;
  const fields = o.fields || [{ value: o.value, placeholder: o.placeholder, autocomplete: o.autocomplete }];
  const stage = ctx.rec && ctx.rec.el ? ctx.rec.el.querySelector('.stage') : document.body;
  return new Promise((resolve) => {
    const back = document.createElement('div'); back.className = 'mk-dlg-back';
    const box = document.createElement('div'); box.className = 'mk-dlg'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    const fid = 'mkf' + Math.random().toString(36).slice(2, 8);
    box.setAttribute('aria-labelledby', fid + 't');
    box.innerHTML = `<p class="mk-dlg-title" id="${fid}t"></p>${help ? '<p class="mk-dlg-help"></p>' : ''}<div class="mk-dlg-fields"></div>
      <div class="mk-dlg-actions"><button type="button" class="btn ghost mk-cancel">Cancel</button><button type="button" class="btn primary mk-ok"></button></div>`;
    box.querySelector('.mk-dlg-title').textContent = title;
    box.querySelector('.mk-ok').textContent = okLabel || 'Done';
    if (help) box.querySelector('.mk-dlg-help').textContent = help;
    const wrap = box.querySelector('.mk-dlg-fields');
    const inputs = fields.map((f, i) => {
      const lab = document.createElement('label'); lab.className = 'mk-dlg-field' + (f.short ? ' short' : '');
      if (f.label) { const sp = document.createElement('span'); sp.textContent = f.label; lab.appendChild(sp); }
      const inp = document.createElement(multiline && fields.length === 1 ? 'textarea' : 'input');
      if (inp.tagName === 'TEXTAREA') inp.rows = 4; else { inp.type = 'text'; inp.enterKeyHint = i === fields.length - 1 ? 'done' : 'next'; inp.autocomplete = f.autocomplete || 'off'; }
      inp.value = f.value || ''; inp.placeholder = f.placeholder || '';
      if (f.maxLength) inp.maxLength = f.maxLength;
      if (!f.label) inp.setAttribute('aria-labelledby', fid + 't');
      lab.appendChild(inp); wrap.appendChild(lab);
      return inp;
    });
    const prev = document.activeElement;
    const close = (v) => {
      dialogOpen = null; back.remove(); box.remove(); resolve(v);
      if (prev && prev.focus && prev.isConnected) prev.focus({ preventScroll: true });
    };
    dialogOpen = close;
    const ok = () => {
      const vals = inputs.map(f => f.value.replace(/\s+$/, '').replace(/^\s+/, ''));
      const main = fields.length === 1 ? 0 : fields.findIndex(f => f.required);
      if (main >= 0 && !vals[main] && !allowEmpty) { inputs[main].focus(); box.classList.add('need'); return; }
      close(fields.length === 1 ? vals[0] : vals);
    };
    box.querySelector('.mk-cancel').onclick = () => close(null);
    box.querySelector('.mk-ok').onclick = ok;
    back.onclick = () => close(null);
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(null); }
      else if (e.key === 'Enter' && (e.target.tagName !== 'TEXTAREA' || e.ctrlKey || e.metaKey)) { e.preventDefault(); ok(); }
      else if (e.key === 'Tab') { // keep focus inside the card
        const fs = [...box.querySelectorAll('textarea, input, button')];
        const i = fs.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); fs[fs.length - 1].focus(); } else if (!e.shiftKey && i === fs.length - 1) { e.preventDefault(); fs[0].focus(); }
      }
    });
    stage.append(back, box);
    const first = inputs[o.focus || 0];
    requestAnimationFrame(() => { first.focus({ preventScroll: true }); if (first.select) first.select(); });
  });
}
// Wording of a stamp: [code letter, words] or null.
function askWording(ctx, code, label, title) {
  return dialog(ctx, {
    title: title || 'Stamp wording', okLabel: 'Use this wording',
    help: 'Use the action code and words of the consultant\'s submittal form, for example B and APPROVED AS NOTED.',
    fields: [{ label: 'Code letter (optional)', value: code || '', placeholder: 'A', short: true, maxLength: 3 },
      { label: 'Words', value: label || '', placeholder: 'APPROVED', required: true, maxLength: 40 }],
    focus: 1,
  }).then(v => (v ? [v[0].toUpperCase(), v[1].toUpperCase()] : null));
}
function askText(ctx, o) { return dialog(ctx, { ...o, multiline: true, help: coarse() ? '' : 'Ctrl+Enter or Done to finish.', okLabel: 'Done', fields: [{ value: o.value, placeholder: o.placeholder }] }); }
// The reviewer's name, asked once and kept in this browser. For stamps it is needed (null: no stamp).
function needAuthor(ctx, required) {
  const n = authorName();
  if (n) return Promise.resolve(n);
  return dialog(ctx, { title: 'Your name', help: 'Shown on your stamps and markups, with the date. You are asked only once on this device.', value: '', placeholder: 'For example Ahmed Khan', okLabel: 'Save name', autocomplete: 'name', allowEmpty: !required })
    .then(v => { if (v) { setAuthor(v); refreshPanel(ctx); return v; } return required ? null : ''; });
}

// ---------- panel ----------
function panel(box, ctx) {
  ensureMarkupIcons();
  const s = S(ctx);
  box.classList.add('mk-panel');
  box.innerHTML = `
    <div class="mk-tools" role="radiogroup" aria-label="Markup tools">${TOOLS.map(t => `<button type="button" class="mk-tool" role="radio" data-t="${t.id}" aria-checked="false">${ico(t.icon)}<span>${t.label}</span></button>`).join('')}</div>
    <div class="mk-ctx"></div>
    <div class="mk-row mk-hist">
      <button type="button" class="mk-act mk-undo" title="Undo (Ctrl+Z)">${ico('mk-undo')}<span>Undo</span></button>
      <button type="button" class="mk-act mk-redo" title="Redo (Ctrl+Y)">${ico('mk-redo')}<span>Redo</span></button>
      <button type="button" class="mk-act mk-hide" aria-pressed="false">${ico('eye-off')}<span>Hide markups</span></button>
    </div>
    <p class="mk-live sr-only" role="status" aria-live="polite"></p>
    <section class="mk-sec" aria-label="Markups on this sheet"><h4 class="mk-h"><span>On this sheet</span><span class="tp-pill mk-count">0</span></h4><ul class="mk-list"></ul><p class="mk-others"></p><p class="tp-note">Kept in this browser with this file. Nothing is uploaded.</p></section>
    <section class="mk-sec mk-save" aria-label="Save with markups">
      <h4 class="mk-h"><span>Save with markups</span></h4>
      <div class="mk-save-btns">
        <button type="button" class="mk-dl" data-k="pdfAll">${ico('pdf-all')}<span><b>PDF, all layouts</b><small>Every layout page with its markups</small></span></button>
        <button type="button" class="mk-dl" data-k="pdfOne">${ico('pdf')}<span><b>PDF, this sheet</b><small>Only the sheet you are looking at</small></span></button>
        <button type="button" class="mk-dl" data-k="png">${ico('image')}<span><b>PNG picture</b><small>This sheet as a picture, for WhatsApp</small></span></button>
      </div>
      <label class="mk-check"><input type="checkbox" class="mk-comments" /><span>Also add them as PDF comments, so they show in the comments list of Acrobat and other PDF apps</span></label>
      <p class="mk-ready" hidden></p>
      <p class="tp-note mk-dlnote">The Download buttons beside the drawing also include the markups while they are shown.</p>
    </section>
    <section class="mk-sec" aria-label="Markups file">
      <h4 class="mk-h"><span>Share with a colleague</span></h4>
      <p class="tp-note">A small file with only the markups. They open the same drawing here, then open this file.</p>
      <div class="mk-row"><button type="button" class="btn mk-jsave">${ico('mk-file')}<span>Save markups file</span></button><button type="button" class="btn mk-jopen">${ico('open')}<span>Open markups file</span></button></div>
      <input type="file" class="mk-jfile" accept=".json,application/json" hidden />
    </section>
    <div class="mk-who"></div>`;
  s.panel = box;
  box.querySelector('.mk-tools').addEventListener('click', (e) => { const b = e.target.closest('.mk-tool'); if (b) setTool(ctx, b.dataset.t); });
  box.querySelector('.mk-tools').addEventListener('keydown', (e) => {
    const bs = [...box.querySelectorAll('.mk-tool')]; const i = bs.indexOf(document.activeElement);
    if (i < 0) return;
    const cols = getComputedStyle(box.querySelector('.mk-tools')).gridTemplateColumns.split(' ').length || 4;
    const mv = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
    if (!mv) return;
    e.preventDefault(); e.stopPropagation();
    const j = Math.max(0, Math.min(bs.length - 1, i + mv)); bs[j].focus(); setTool(ctx, bs[j].dataset.t);
  });
  box.querySelector('.mk-undo').onclick = () => undo(ctx);
  box.querySelector('.mk-redo').onclick = () => redo(ctx);
  box.querySelector('.mk-hide').onclick = () => { s.hidden = !s.hidden; ctx.store.set('markupHidden', s.hidden || undefined); if (s.hidden) { s.sel = null; s.pts = null; } changed(ctx); };
  const cb = box.querySelector('.mk-comments');
  cb.checked = !!s.comments;
  cb.onchange = () => { s.comments = cb.checked; ctx.store.set('markupComments', s.comments || undefined); };
  box.querySelectorAll('.mk-dl').forEach(b => { b.onclick = () => exportWith(ctx, b.dataset.k); });
  box.querySelector('.mk-jsave').onclick = () => saveMarkupFile(ctx);
  const jf = box.querySelector('.mk-jfile');
  box.querySelector('.mk-jopen').onclick = () => jf.click();
  jf.onchange = () => { const f = jf.files && jf.files[0]; jf.value = ''; if (f) openMarkupFile(ctx, f); };
  refreshPanel(ctx);
  return () => { if (s.panel === box) s.panel = null; };
}
function setTool(ctx, id) {
  const s = S(ctx);
  if (s.pts && id !== s.tool) { s.pts = null; s.hover = null; }
  s.tool = id;
  if (id !== 'select') s.sel = null;
  setHint(ctx, s.hidden ? 'Markups are hidden. Tap Show markups to see them.' : hintOf(id));
  if (id === 'stamp' && !authorName()) needAuthor(ctx, false);
  changed(ctx);
}
function refreshPanel(ctx) {
  const s = S(ctx), box = s.panel;
  if (!box || !box.isConnected) return;
  for (const b of box.querySelectorAll('.mk-tool')) b.setAttribute('aria-checked', String(b.dataset.t === s.tool));
  const list = items(ctx);
  const h = hist(ctx);
  box.querySelector('.mk-undo').disabled = !h.canUndo();
  box.querySelector('.mk-redo').disabled = !h.canRedo();
  const hide = box.querySelector('.mk-hide');
  hide.setAttribute('aria-pressed', String(s.hidden));
  hide.querySelector('span').textContent = s.hidden ? 'Show markups' : 'Hide markups';
  hide.querySelector('use').setAttribute('href', s.hidden ? '#i-eye' : '#i-eye-off');
  renderContext(ctx, box.querySelector('.mk-ctx'));
  // list of this sheet's markups, newest first
  box.querySelector('.mk-count').textContent = String(list.length);
  const ul = box.querySelector('.mk-list');
  ul.innerHTML = '';
  if (!list.length) ul.innerHTML = '<li class="mk-empty">No markups on this sheet yet. Choose a tool above, then draw on the sheet.</li>';
  for (const it of list.slice().reverse()) {
    const li = document.createElement('li');
    const kindIcon = TOOLS.find(t => t.id === it.kind);
    li.innerHTML = `<button type="button" class="mk-li${it.id === s.sel ? ' on' : ''}" data-id="${esc(it.id)}"><span class="mk-li-ico" data-css="color:${css(it.color || [0, 0, 0])}">${ico(kindIcon ? kindIcon.icon : 'mk-rect')}</span>
      <span class="mk-li-t"><span class="mk-li-title"></span><span class="mk-li-text"></span><span class="mk-li-meta"></span></span></button>`;
    li.querySelector('.mk-li-title').textContent = listTitle(it);
    const txt = it.kind === 'stamp' ? '' : (it.text || '');
    li.querySelector('.mk-li-text').textContent = txt;
    li.querySelector('.mk-li-text').hidden = !txt;
    li.querySelector('.mk-li-meta').textContent = [it.author || 'No name', fmtDate(it.date)].filter(Boolean).join(', ');
    li.firstElementChild.setAttribute('aria-label', listTitle(it) + (txt ? ': ' + txt : '') + ', ' + li.querySelector('.mk-li-meta').textContent + '. Show it on the sheet.');
    li.firstElementChild.onclick = () => focusItem(ctx, it.id);
    ul.appendChild(li);
  }
  // other sheets
  const others = Object.entries(s.data.sheets).filter(([k, r]) => +k !== ctx.sheetIdx && r.items.length);
  const op = box.querySelector('.mk-others');
  op.innerHTML = '';
  if (others.length) {
    op.append('Other sheets: ');
    others.forEach(([k, r], i) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'mk-link';
      const sh = ctx.doc && ctx.doc.sheets[+k];
      b.textContent = (sh ? sh.name : r.name) + ' (' + r.items.length + ')';
      b.onclick = () => ctx.ui.selectSheet(+k);
      if (i) op.append(', ');
      op.append(b);
    });
  }
  const total = Object.values(s.data.sheets).reduce((n, r) => n + r.items.length, 0);
  box.querySelectorAll('.mk-dl').forEach(b => { b.disabled = s.exporting || (b.dataset.k === 'pdfAll' ? !total : !list.length); });
  box.querySelector('.mk-jsave').disabled = !total;
  const who = box.querySelector('.mk-who');
  const name = authorName();
  who.innerHTML = `<span>${name ? 'Your markups are signed <b></b>.' : 'Add your name so your markups and stamps show who made them.'}</span><button type="button" class="mk-link">${name ? 'Change name' : 'Add your name'}</button>`;
  if (name) who.querySelector('b').textContent = name;
  who.querySelector('button').onclick = () => dialog(ctx, { title: 'Your name', help: 'Shown on new stamps and markups. Markups you made before keep the name they have.', value: name, placeholder: 'For example Ahmed Khan', okLabel: 'Save name', autocomplete: 'name' }).then(v => { if (v) { setAuthor(v); refreshPanel(ctx); } });
}
// The middle part of the panel: colours and thickness, the stamp chooser, or what can be done with the selection.
function renderContext(ctx, el) {
  const s = S(ctx);
  el.innerHTML = '';
  if (s.tool === 'stamp') {
    el.innerHTML = `<div class="mk-stamps" role="radiogroup" aria-label="Stamps"></div>
      <label class="mk-check"><input type="checkbox" class="mk-co-on" /><span>Add the company name</span></label>
      <input type="text" class="mk-co-name" aria-label="Company name on stamps" maxlength="60" />`;
    const g = el.firstElementChild;
    const tiles = [];
    for (const key of STAMP_ORDER) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'mk-stamp' + (key === 'custom' ? ' custom' : ''); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(s.stamp === key));
      const w = key === 'custom' ? customWording() : null;
      b.setAttribute('aria-label', (key === 'custom' ? 'Your own wording: ' + stampTitle({ stamp: 'custom', code: w.code, label: w.label }) : stampTitle({ stamp: key })) + ' stamp');
      const c = document.createElement('canvas'); b.appendChild(c);
      if (key === 'custom') { const t = document.createElement('span'); t.className = 'mk-stamp-own'; t.textContent = 'Your own wording'; b.appendChild(t); }
      b.onclick = async () => {
        if (key === 'custom') {
          const w0 = customWording();
          const v = await askWording(ctx, w0.code, w0.label, 'Your own stamp');
          if (!v) return;
          lsSet(CUSTOM_KEY, JSON.stringify({ code: v[0], label: v[1] }));
          b.setAttribute('aria-label', 'Your own wording: ' + stampTitle({ stamp: 'custom', code: v[0], label: v[1] }) + ' stamp');
          paintStampTile(ctx, c, key);
        }
        s.stamp = key; for (const x of g.children) x.setAttribute('aria-checked', String(x === b));
      };
      g.appendChild(b);
      tiles.push([c, key]);
    }
    const repaint = () => tiles.forEach(([c, key]) => paintStampTile(ctx, c, key));
    const on = el.querySelector('.mk-co-on'), nm = el.querySelector('.mk-co-name');
    on.checked = companyOn(); nm.value = companyName(); nm.hidden = !on.checked;
    on.onchange = () => { lsSet(COMPANY_ON_KEY, on.checked ? '1' : null); nm.hidden = !on.checked; repaint(); };
    nm.oninput = () => { lsSet(COMPANY_KEY, nm.value.trim() && nm.value.trim() !== COMPANY ? nm.value.trim() : null); repaint(); };
    requestAnimationFrame(repaint);
    return;
  }
  if (s.pts && (s.tool === 'cloud' || s.tool === 'polyline')) {
    const need = s.tool === 'cloud' ? 3 : 2;
    el.innerHTML = `<p class="tp-note">${s.pts.length} ${s.pts.length === 1 ? 'point' : 'points'} so far.${s.pts.length < need ? ` ${s.tool === 'cloud' ? 'A cloud' : 'Lines'} need at least ${need}.` : ''}</p>
      <div class="mk-row"><button type="button" class="btn primary mk-finish">${ico('mk-done')}<span>Finish</span></button><button type="button" class="btn mk-cancelc">${ico('x')}<span>Cancel</span></button></div>`;
    el.querySelector('.mk-finish').disabled = s.pts.length < need;
    el.querySelector('.mk-finish').onclick = () => finishPoints(ctx);
    el.querySelector('.mk-cancelc').onclick = () => cancelPoints(ctx);
    return;
  }
  const sel = s.tool === 'select' && s.sel ? findItem(ctx, s.sel) : null;
  if (s.tool === 'select' && !sel) { el.innerHTML = `<p class="tp-note mk-tip">${esc(hintOf('select'))}</p>`; return; }
  const curColor = sel ? sel.color : s.color;
  const env = envOf(ctx);
  const curW = sel ? nearestWidth(sel, env) : s.widthId;
  const showWidth = !sel || (sel.kind !== 'stamp');
  el.innerHTML = `${sel ? `<div class="mk-selhead"><span>Selected: <b></b></span></div>` : ''}
    <div class="mk-swatches" role="radiogroup" aria-label="Colour">${COLORS.map(c => `<button type="button" class="mk-sw" role="radio" data-c="${c.id}" aria-checked="${sameRgb(c.rgb, curColor)}" aria-label="${c.name}" title="${c.name}"><span data-css="background:${css(c.rgb)}"></span></button>`).join('')}</div>
    ${showWidth ? `<div class="tp-seg mk-widths" role="radiogroup" aria-label="Line thickness">${WIDTHS.map(w => `<button type="button" role="radio" data-w="${w.id}" aria-pressed="${w.id === curW}" aria-checked="${w.id === curW}"><i data-css="height:${w.k * 2 + 1}px"></i>${w.name}</button>`).join('')}</div>` : ''}
    ${sel ? `<div class="mk-row">${sel.kind === 'stamp' ? `<button type="button" class="btn mk-word">${ico('mk-edit')}<span>Edit wording</span></button>` : ''}${sel.kind === 'cloud' ? `<button type="button" class="btn mk-tag">${ico('mk-tag')}<span>${sel.tag ? 'Change number' : 'Add number'}</span></button>` : ''}<button type="button" class="btn mk-text">${ico(sel.kind === 'text' || sel.kind === 'callout' ? 'mk-edit' : 'mk-comment')}<span>${sel.kind === 'text' || sel.kind === 'callout' ? 'Edit text' : sel.text ? 'Edit comment' : 'Add comment'}</span></button><button type="button" class="btn mk-del">${ico('trash')}<span>Delete</span></button></div>` : ''}`;
  if (sel) el.querySelector('.mk-selhead b').textContent = listTitle(sel);
  el.querySelectorAll('.mk-sw').forEach(b => {
    b.onclick = () => {
      const c = COLORS.find(x => x.id === b.dataset.c).rgb;
      if (sel) updateSelected(ctx, x => ({ ...x, color: c.slice() }));
      else { s.color = c; changed(ctx); }
    };
  });
  el.querySelectorAll('.mk-widths button').forEach(b => {
    b.onclick = () => {
      if (sel) updateSelected(ctx, x => ({ ...x, lw: widthFor(x.kind, b.dataset.w, env.u) }));
      else { s.widthId = b.dataset.w; changed(ctx); }
    };
  });
  if (sel) {
    const w = el.querySelector('.mk-word');
    if (w) w.onclick = () => { const S0 = stampLayout(sel, env.measure); askWording(ctx, S0.code, S0.label).then(v => { if (v) updateSelected(ctx, x => ({ ...x, code: v[0], label: v[1] })); }); };
    const tg = el.querySelector('.mk-tag');
    if (tg) tg.onclick = () => dialog(ctx, { title: 'Cloud number', help: 'Shown in a triangle beside the cloud, like a revision number. Leave it empty to remove it.', allowEmpty: true, fields: [{ value: sel.tag || nextTag(items(ctx)), placeholder: '1', maxLength: 6 }] })
      .then(v => { if (v == null) return; updateSelected(ctx, x => { const o = { ...x, tag: v || undefined }; if (v && !o.tagSize) o.tagSize = 6 * env.u; if (!v) delete o.tag; return o; }); });
    el.querySelector('.mk-text').onclick = () => editText(ctx);
    el.querySelector('.mk-del').onclick = () => removeSelected(ctx);
  }
}
function nearestWidth(it, env) {
  let best = 'medium', bd = Infinity;
  for (const w of WIDTHS) { const d = Math.abs(widthFor(it.kind, w.id, env.u) - it.lw); if (d < bd) { bd = d; best = w.id; } }
  return best;
}
// A stamp drawn by the same code that prints it, on a small canvas.
function paintStampTile(ctx, c, key) {
  if (!c.isConnected) return;
  const r = c.getBoundingClientRect();
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const W = Math.max(40, Math.round(r.width)), H = Math.max(30, Math.round(r.height));
  c.width = W * dpr; c.height = H * dpr;
  const env = envOf(ctx);
  const it = { kind: 'stamp', c: [0, 0], stamp: key, size: 1, rot: 0, color: STAMPS[key].color, author: authorName() || 'Your name', date: new Date().toISOString() };
  if (key === 'custom') Object.assign(it, customWording());
  if (companyOn()) it.company = companyName();
  const L = stampLayout(it, env.measure);
  const k = Math.min((W - 10) / (L.w + 0.3), (H - 8) / (L.h + 0.3));
  const g = c.getContext('2d');
  const dev = new CanvasDevice(g, { pxPerMM: k * dpr, background: null });
  dev.k = k * dpr;
  g.setTransform(k * dpr, 0, 0, -k * dpr, W / 2 * dpr, H / 2 * dpr);
  drawParts(dev, buildMarkup(it, { ...env, u: 1 }).parts);
  g.setTransform(1, 0, 0, 1, 0, 0);
}
function focusItem(ctx, id) {
  const s = S(ctx);
  const it = findItem(ctx, id);
  if (!it) return;
  if (s.hidden) { s.hidden = false; ctx.store.set('markupHidden', undefined); }
  s.tool = 'select'; s.sel = id; s.pts = null;
  setHint(ctx, hintOf('select'));
  const b = buildMarkup(it, envOf(ctx)).box;
  if (b) {
    const pad = Math.max(b[2] - b[0], b[3] - b[1]) * 0.15 + 2 * envOf(ctx).u;
    ctx.viewer.zoomTo({ x0: b[0] - pad, y0: b[1] - pad, x1: b[2] + pad, y1: b[3] + pad }, { maxZoom: 12 });
  }
  changed(ctx);
}

// ---------- downloads ----------
// Every sheet's markups, placed on the sheet as it is drawn now.
function overlaysAll(ctx) {
  const s = S(ctx), out = {};
  for (const k of Object.keys(s.data.sheets)) {
    const r = sheetRec(ctx, +k);
    if (r && r.items.length) out[k] = { v: 1, frame: r.frame, items: r.items };
  }
  return out;
}
function exportOptions(ctx) {
  const s = S(ctx);
  if (s.hidden) return {};
  const ov = overlaysAll(ctx);
  if (!Object.keys(ov).length) return {};
  return { overlays: ov, markupComments: !!s.comments };
}
const safeName = (n) => String(n || 'drawing').replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'drawing';
async function exportWith(ctx, kind) {
  const s = S(ctx), box = s.panel, rec = ctx.rec, doc = ctx.doc, E = ctx.engine;
  if (!doc || s.exporting) return;
  const host = ctx.host;
  const base = { colorMode: rec.colorMode, modelPaper: rec.modelPaper, ...(host && host.exportOptions ? host.exportOptions() : {}) };
  const opts = { ...base, overlays: overlaysAll(ctx), markupComments: !!s.comments };
  const sheetName = doc.sheets[ctx.sheetIdx] ? doc.sheets[ctx.sheetIdx].name : 'sheet';
  const btn = box && box.querySelector(`.mk-dl[data-k="${kind}"]`);
  const ready = box && box.querySelector('.mk-ready');
  s.exporting = true; refreshPanel(ctx);
  if (btn) { btn.classList.add('busy'); btn.querySelector('small').dataset.was = btn.querySelector('small').textContent; }
  const onProgress = (p) => { if (btn && p && p.fraction != null) btn.querySelector('small').textContent = 'Making it, ' + Math.round(p.fraction * 100) + '%'; };
  let data, name, type;
  try {
    if (kind === 'png') {
      const sel = rec.el && rec.el.querySelector('.dpi');
      const dpi = sel ? parseInt(sel.value, 10) || 300 : 300;
      data = await E.exportPNG(doc, ctx.sheetIdx, { ...opts, dpi, onProgress });
      name = safeName(rec.name) + '_' + safeName(sheetName) + '_markups.png'; type = 'image/png';
    } else {
      let sheets = [ctx.sheetIdx];
      if (kind === 'pdfAll') {
        sheets = doc.sheets.filter(x => x.kind === 'layout').map(x => x.index);
        if (!sheets.length) sheets = doc.sheets.map(x => x.index);
      }
      data = await E.exportPDF(doc, { ...opts, sheets, onProgress });
      name = safeName(rec.name) + (kind === 'pdfOne' ? '_' + safeName(sheetName) : '') + '_markups.pdf'; type = 'application/pdf';
    }
    deliver(ctx, data, name, type, ready);
  } catch (e) {
    console.error(e);
    ctx.ui.toast('The file could not be made. ' + (e && e.message ? e.message : '') + ' Try again, or reload the page.', true);
  } finally {
    s.exporting = false;
    if (btn) { btn.classList.remove('busy'); const sm = btn.querySelector('small'); if (sm.dataset.was) sm.textContent = sm.dataset.was; }
    refreshPanel(ctx);
  }
}
// Computers download at once. Phones that can share files get Share and Download buttons (iPhone needs a fresh tap).
function deliver(ctx, data, name, type, ready) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  let file = null;
  try { if (coarse() && navigator.canShare && typeof File === 'function') { const f = new File([blob], name, { type }); if (navigator.canShare({ files: [f] })) file = f; } } catch (e) { file = null; }
  if (!file || !ready) { download(blob, name); ctx.ui.toast('Downloaded ' + name + '. Look in your Downloads folder.', false, 'ok'); return; }
  ready.hidden = false;
  ready.innerHTML = '<span></span><button type="button" class="btn primary mk-share">Share or save</button><button type="button" class="btn mk-down">Download</button>';
  ready.firstChild.textContent = name + ' is ready.';
  const done = () => { ready.hidden = true; ready.innerHTML = ''; };
  ready.querySelector('.mk-share').onclick = async () => { try { await navigator.share({ files: [file], title: name }); done(); } catch (e) { if (e && e.name === 'AbortError') return; download(blob, name); done(); } };
  ready.querySelector('.mk-down').onclick = () => { download(blob, name); done(); ctx.ui.toast('Downloaded ' + name + '.', false, 'ok'); };
}
// ---------- markups file (JSON): the marks of every sheet, without the drawing ----------
function saveMarkupFile(ctx) {
  const s = S(ctx), rec = ctx.rec;
  const sheets = {};
  for (const k of Object.keys(s.data.sheets)) { const r = sheetRec(ctx, +k); if (r && r.items.length) sheets[k] = r; }
  const out = { app: 'Lapiz File Converter', kind: 'markups', v: 1, drawing: rec.name, saved: new Date().toISOString(), sheets };
  const name = safeName(rec.name) + '_markups.json';
  deliver(ctx, new TextEncoder().encode(JSON.stringify(out, null, 1)), name, 'application/json', s.panel && s.panel.querySelector('.mk-ready'));
}
async function openMarkupFile(ctx, file) {
  const s = S(ctx), doc = ctx.doc;
  let raw;
  try { raw = JSON.parse(await file.text()); } catch (e) { ctx.ui.toast(file.name + ' is not a markups file. Choose a file saved with Save markups file.', true); return; }
  if (!raw || raw.kind !== 'markups' || !raw.sheets) { ctx.ui.toast(file.name + ' is not a markups file. Choose a file saved with Save markups file.', true); return; }
  const data = readStore(raw);
  let added = 0, sheetsHit = 0;
  for (const [k, r] of Object.entries(data.sheets)) {
    // the same sheet: by name first, then by position
    let idx = doc.sheets.findIndex(x => x.name === r.name);
    if (idx < 0 && doc.sheets[+k]) idx = +k;
    if (idx < 0) continue;
    const mine = sheetRec(ctx, idx, true);
    const have = new Set(mine.items.map(it => it.id));
    const f = frameOf(ctx, idx);
    const fresh = mapItems(r.items.filter(it => validItem(it) && !have.has(it.id)), r.frame, f);
    if (!fresh.length) continue;
    let h = s.hist.get(idx); if (!h) { h = new History(); s.hist.set(idx, h); }
    h.record(mine.items);
    mine.items = [...mine.items, ...fresh];
    added += fresh.length; sheetsHit++;
  }
  save(ctx); changed(ctx);
  ctx.ui.toast(added ? `Added ${added} ${added === 1 ? 'markup' : 'markups'} on ${sheetsHit} ${sheetsHit === 1 ? 'sheet' : 'sheets'} from ${file.name}.` : 'No new markups in ' + file.name + '. They may be here already.', false, added ? 'ok' : '');
}
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}

// ---------- tool module ----------
const docKeys = new WeakMap();
export default {
  id: 'markup', label: 'Markup', icon: 'tool-markup', key: 'p', kind: 'pointer', always: true,
  hint: { mouse: 'Mark up the sheet: clouds, arrows, notes and stamps', touch: 'Mark up the sheet: clouds, arrows, notes and stamps' },
  panelHint: 'Choose a tool, then draw on the sheet.',
  async init(ctx) {
    const s = S(ctx);
    s.data = readStore(ctx.store.get(STORE_KEY));
    s.hidden = !!ctx.store.get('markupHidden');
    s.comments = !!ctx.store.get('markupComments');
    s.ready = true;
    // bold letters for stamps, and letters of other scripts in saved notes (Arabic names)
    const texts = [];
    for (const r of Object.values(s.data.sheets)) for (const it of r.items) texts.push(it.text, it.author);
    if (typeof ctx.engine.prepareMarkupFonts === 'function') {
      ctx.engine.prepareMarkupFonts(texts.filter(Boolean)).then(() => { s.fontsVer++; changed(ctx); if (s.panel) refreshPanel(ctx); }).catch(() => {});
    }
    ctx.viewer.requestOverlay();
  },
  panel,
  activate(ctx) {
    ensureMarkupIcons();
    const s = S(ctx);
    const on = (e) => onDocKey(e, ctx);
    docKeys.set(ctx, on);
    document.addEventListener('keydown', on);
    setHint(ctx, s.hidden ? 'Markups are hidden. Tap Show markups to see them.' : hintOf(s.tool));
  },
  deactivate(ctx) {
    const s = S(ctx);
    const on = docKeys.get(ctx);
    if (on) document.removeEventListener('keydown', on);
    s.drag = null; s.preview = null; s.pts = null; s.hover = null; s.sel = null;
    if (dialogOpen) dialogOpen(null);
    ctx.viewer.requestOverlay();
  },
  onPointer,
  onKey,
  drawOverlay,
  onSheet(ctx) {
    const s = S(ctx);
    s.sel = null; s.drag = null; s.preview = null; s.pts = null;
    refreshPanel(ctx);
  },
  exportOptions,
  dispose(ctx) { const on = docKeys.get(ctx); if (on) document.removeEventListener('keydown', on); states.delete(ctx); },
};
// for tests
export const __markup = { S, items, sheetRec, overlaysAll, hasMarkups };
