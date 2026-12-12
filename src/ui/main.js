import { loadEngine } from './engine-loader.js';
import { startInlineCss } from './inlinecss.js';
import { SheetViewer } from './viewer.js';
import { saveFile, listFiles, getFile, removeFile, clearFiles } from './history.js';
import { createLoader, estimateOpenMs, learnOpenMs, estimateTaskMs, learnTaskMs } from './loader.js';
import { mountPrint } from './print.js';

const $ = (s, r = document) => r.querySelector(s);
startInlineCss(); // tools' data-css styles under the site's Content Security Policy
const drop = $('#drop'), fileInput = $('#file');
const docsEl = $('#docs'), docTabs = $('#docTabs'), docPanel = $('#docPanel');
const recentList = $('#recentList');

let engine = null, engineReady = null, isStub = false, engineStarted = false;
const docs = []; // {id, name, el, doc, viewer, sheetIdx, colorMode, modelPaper, v3d}
let active = null;

// ---------- engine ----------
engineReady = (async () => {
  const r = await loadEngine();
  engine = r.engine; isStub = r.stub;
  if (isStub) {
    const n = $('#engineNote');
    n.textContent = 'Preview build: the drawing engine is being installed. Files open with sample output for now.';
    n.classList.remove('hidden');
  }
  await engine.initEngine({ assetBase: import.meta.env.BASE_URL || '/' });
  engineStarted = true;
})();
engineReady.catch(e => { console.error(e); toast('The converter could not start. Check the internet connection and reload the page.', true); });

// ---------- helpers ----------
// Inline SVG icon from the sprite in index.html.
function icon(name, cls = '') {
  return `<svg class="ico${cls ? ' ' + cls : ''}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;
}
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// toast(msg, err) as before; pass kind 'ok' for a success message.
function toast(msg, err = false, kind = '') {
  const box = $('#toasts') || document.body;
  const t = document.createElement('div');
  const type = err ? 'err' : (kind || 'info');
  t.className = 'toast ' + type;
  if (err) t.setAttribute('role', 'alert');
  t.innerHTML = icon(err ? 'alert' : type === 'ok' ? 'check' : 'info') + '<span></span>';
  t.lastChild.textContent = msg;
  box.appendChild(t);
  setTimeout(() => t.remove(), err ? 8000 : 4000);
}
const fmtSize = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function safeName(s) {
  return String(s).replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'drawing';
}
// A file that this phone or tablet can hand to its share menu (WhatsApp, email, Save to Files), or null where the
// browser cannot share files (most computers, older phones): those download it as before.
function shareableFile(blob, name, type) {
  try {
    if (!matchMedia('(pointer: coarse)').matches || !navigator.canShare || typeof File !== 'function') return null;
    const f = new File([blob], name, { type: type || blob.type || 'application/octet-stream' });
    return navigator.canShare({ files: [f] }) ? f : null;
  } catch (e) { return null; }
}
// Hand a finished file to the user. Phones and tablets that can share files get a choice: share it (WhatsApp,
// email, Save to Files) or download it. A fresh tap is needed for both on iPhone, which is why they are buttons.
// Computers download straight away, as before. The bytes are handed over as they were made, in both cases.
function deliver(data, name, type, note = '') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const file = shareableFile(blob, name, type);
  if (!file) {
    download(blob, name, type);
    toast('Downloaded ' + name + '. Look in your Downloads folder.' + note, false, 'ok');
    return;
  }
  readySheet(file, blob, note);
}
// what the ready sheet calls the file, and its icon
const FILE_KINDS = [[/\.pdf$/i, 'PDF', 'pdf'], [/\.png$/i, 'picture', 'image'], [/\.xlsx$/i, 'Excel file', 'pdf'], [/\.csv$/i, 'CSV file', 'pdf'],
  [/\.glb$/i, '3D file', 'cube'], [/\.json$/i, 'markups file', 'pdf']];
let sheetOpen = null;
function readySheet(file, blob, note) {
  if (sheetOpen) sheetOpen.close();
  const back = document.createElement('div');
  back.className = 'sheet-back';
  const dlg = document.createElement('div');
  dlg.className = 'ready-sheet'; dlg.setAttribute('role', 'dialog'); dlg.setAttribute('aria-modal', 'true'); dlg.setAttribute('aria-labelledby', 'readyTitle');
  const kind = FILE_KINDS.find(k => k[0].test(file.name)) || [null, 'file', 'pdf'];
  const what = kind[1];
  dlg.innerHTML = `<div class="rs-head"><span class="dl-ico">${icon(kind[2])}</span>
    <div class="rs-title"><p id="readyTitle"></p><p class="rs-file"></p></div>
    <button class="btn ghost icon rs-x" type="button" aria-label="Close">${icon('x')}</button></div>
    <p class="rs-help"></p>
    <div class="rs-actions"><button class="btn rs-share" type="button">${icon('share')}<span>Share or save</span></button>
    <button class="btn rs-dl" type="button">${icon('download')}<span>Download</span></button></div>`;
  $('#readyTitle', dlg).textContent = 'Your ' + what + ' is ready';
  $('.rs-file', dlg).textContent = file.name + ', ' + fmtSize(blob.size);
  $('.rs-help', dlg).textContent = 'Share it to WhatsApp or email, or save it to your files.' + note;
  const prev = document.activeElement;
  const close = () => { back.remove(); dlg.remove(); document.removeEventListener('keydown', onKey); sheetOpen = null; if (prev && prev.focus) prev.focus({ preventScroll: true }); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  back.onclick = close;
  $('.rs-x', dlg).onclick = close;
  $('.rs-share', dlg).onclick = async () => {
    try { await navigator.share({ files: [file], title: file.name }); close(); }
    catch (e) {
      if (e && e.name === 'AbortError') return; // closed the share menu: keep the choice open
      download(blob, file.name, file.type); close();
      toast('Downloaded ' + file.name + '. Look in your Downloads folder.', false, 'ok');
    }
  };
  $('.rs-dl', dlg).onclick = () => { download(blob, file.name, file.type); close(); toast('Downloaded ' + file.name + '. Look in your Downloads folder.', false, 'ok'); };
  document.body.append(back, dlg);
  sheetOpen = { close };
  $('.rs-share', dlg).focus({ preventScroll: true });
}
function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.dataset.lfcDirect = '1';
  document.body.appendChild(a); a.click(); a.remove();
  // iPhone and iPad Safari fetch the file only after the user taps Download in its prompt: keep the link for 5 minutes
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}

// Files the tools make themselves (takeoff Excel and CSV, symbol and schedule lists) are saved with a download link.
// On phones and tablets that can share files, that link is caught and the same choice is offered: Share or save,
// or Download. The file is the one the tool made (its Blob, untouched). Computers, and phones that cannot share
// files, download as before. A link clicked from a Share or Download button of such a choice is left alone.
const madeBlobs = new Map(); // object URL -> WeakRef(Blob), until the URL is revoked
if (typeof WeakRef === 'function') {
  const make = URL.createObjectURL, revoke = URL.revokeObjectURL;
  URL.createObjectURL = function (o) {
    const u = make.call(URL, o);
    if (o instanceof Blob) {
      if (madeBlobs.size > 64) for (const [k, r] of madeBlobs) if (!r.deref()) madeBlobs.delete(k);
      madeBlobs.set(u, new WeakRef(o));
    }
    return u;
  };
  URL.revokeObjectURL = function (u) { madeBlobs.delete(u); return revoke.call(URL, u); };
}
let pressed = null; // what the person clicked; a link a tool clicks while handling that click belongs to it
window.addEventListener('click', (e) => {
  const t = e.target;
  const a = t && t.closest ? t.closest('a[download]') : null;
  if (!a) { pressed = t; setTimeout(() => { if (pressed === t) pressed = null; }, 0); return; }
  if (a.dataset.lfcDirect || !/^blob:/.test(a.href)) return;
  if (pressed && pressed.closest && pressed.closest('.mk-ready, .ready-sheet')) return;
  const ref = madeBlobs.get(a.href), blob = ref && ref.deref();
  if (!blob) return;
  const file = shareableFile(blob, a.download || 'file', blob.type);
  if (!file) return;
  e.preventDefault(); e.stopPropagation();
  readySheet(file, blob, '');
}, true);
const isCad = (name) => /\.(dwg|dxf)$/i.test(name);
// A drawing whose name lost its .dwg or .dxf ending (some phone apps do that): recognised by its first bytes.
async function sniffCad(f) {
  try {
    const head = new Uint8Array(await f.slice(0, 64).arrayBuffer());
    const txt = String.fromCharCode(...head);
    if (/^AC(1\.|2\.|10\d\d)/.test(txt)) return 'dwg';
    if (/^\s*0\s*\r?\n\s*SECTION/.test(txt) || txt.startsWith('AutoCAD Binary DXF')) return 'dxf';
  } catch (e) { /* unreadable: not a drawing */ }
  return '';
}
// A part of the app loaded on first use could not be fetched: usually a new version of the site was published
// while this page was open (its old files are gone).
const UPDATED_MESSAGE = 'The site was updated. Please reload the page.';
const isChunkError = (e) => /dynamically imported module|Importing a module script failed|module script|Unable to preload|ChunkLoadError/i.test(String((e && e.message) || e));
// Let the browser paint (spinner, disabled buttons) before heavy work blocks the page.
// Two animation frames, with a timer as a fallback for background tabs.
function paint() {
  return new Promise(res => {
    let done = false;
    const go = () => { if (!done) { done = true; res(); } };
    requestAnimationFrame(() => requestAnimationFrame(go));
    setTimeout(go, 150);
  });
}
const sheetLabel = (s, i) => s.name || ('Sheet ' + (i + 1));

// ---------- drop zone ----------
// File picker: iPhone and iPad grey out .dwg files for an accept list they do not know, so show every file there;
// Android lists drawings under several MIME types. Files that are not drawings get the friendly message below.
const UA = navigator.userAgent || '';
const isIOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
if (isIOS) fileInput.removeAttribute('accept');
else if (/Android/i.test(UA)) fileInput.accept = '.dwg,.dxf,application/acad,application/x-acad,application/autocad_dwg,application/dwg,application/x-dwg,image/vnd.dwg,image/x-dwg,application/dxf,application/x-dxf,image/vnd.dxf,image/x-dxf,application/octet-stream';
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { handleFiles([...fileInput.files]); fileInput.value = ''; });
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => handleFiles([...(e.dataTransfer?.files || [])]));
// allow dropping anywhere on the page
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); if (e.target.closest && !e.target.closest('#drop')) handleFiles([...(e.dataTransfer?.files || [])]); });

// Copy a drawing in File Explorer or Finder, then press Ctrl+V (Cmd+V on a Mac) anywhere on the page to open it.
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || UA);
document.querySelectorAll('.paste-key').forEach((k) => { k.textContent = isMac ? 'Cmd+V' : 'Ctrl+V'; });
document.addEventListener('paste', (e) => {
  const cd = e.clipboardData; if (!cd) return;
  const files = [...(cd.files || [])];
  if (!files.length) for (const it of cd.items || []) if (it.kind === 'file') { const f = it.getAsFile(); if (f) files.push(f); }
  const t = e.target;
  const typing = !!(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '')));
  const named = /\.(dwg|dxf)\b/i.test(cd.getData('text/plain') + ' ' + cd.getData('text/uri-list'));
  const drawings = files.filter(f => isCad(f.name) || !/\.[a-z0-9]{2,4}$/i.test(f.name));
  if (drawings.length) {
    e.preventDefault();
    // a copied file can come with a picture of its icon: open the drawings, report any other real files
    handleFiles(files.filter(f => drawings.includes(f) || !/^image\//.test(f.type)));
    return;
  }
  if (typing) return; // text pasted into a box stays normal
  if (named && files.every(f => /^image\//.test(f.type))) {
    e.preventDefault();
    toast('This browser passed only the name of the copied file, not the file itself. Drag the file onto this page or press Choose files.', true);
    return;
  }
  if (files.length) { e.preventDefault(); handleFiles(files); }
});

async function handleFiles(files) {
  const ok = [], bad = [];
  for (const f of files) {
    if (isCad(f.name)) { ok.push(f); continue; }
    const kind = /\.[a-z0-9]{2,4}$/i.test(f.name) ? '' : await sniffCad(f);
    if (kind) ok.push({ name: f.name + '.' + kind, arrayBuffer: () => f.arrayBuffer() });
    else bad.push(f);
  }
  if (bad.length) {
    const names = bad.map(f => f.name).join(', ');
    toast((bad.length === 1 ? names + ' is not an AutoCAD drawing' : names + ' are not AutoCAD drawings') +
      '. Choose a file that ends in .dwg or .dxf.', true);
  }
  // Read every dropped file first, then open them: a drawing then finds its linked (xref) files among
  // the files dropped with it, whatever order the browser reads them in.
  const read = await Promise.all(ok.map(async f => ({ name: f.name, bytes: await f.arrayBuffer() })));
  for (const f of read) openDoc(f.name, f.bytes, true);
  for (const d of docs) offerReopen(d);
}

// A drawing opened earlier is missing linked files that have now been added: offer to open it again with them.
const fileKey = (n) => String(n).replace(/\.(dwg|dxf)$/i, '').trim().toLowerCase();
function offerReopen(rec) {
  const missing = rec.doc && rec.doc.missingXrefFiles;
  if (!missing || !missing.length || $('.reopen-note', rec.el)) return;
  const used = rec.siblingKeys || new Set();
  const added = missing.filter(m => !used.has(fileKey(m)) && docs.some(d => d !== rec && fileKey(d.name) === fileKey(m)));
  if (!added.length) return;
  const note = document.createElement('div');
  note.className = 'empty-note reopen-note'; note.setAttribute('role', 'status');
  note.innerHTML = icon('info') + '<div><strong></strong><span></span> <button class="btn small" type="button"></button></div>';
  $('strong', note).textContent = added.length === 1 ? 'A linked file for this drawing was added' : 'Linked files for this drawing were added';
  $('span', note).textContent = added.join(', ') + (added.length === 1 ? ' belongs to this drawing.' : ' belong to this drawing.') + ' Open the drawing again to include ' + (added.length === 1 ? 'it.' : 'them.');
  $('button', note).textContent = added.length === 1 ? 'Open again with it' : 'Open again with them';
  $('button', note).onclick = () => { closeDoc(rec); openDoc(rec.name, rec.bytes, false); };
  const w = $('.warnings', rec.el);
  w.parentNode.insertBefore(note, w);
}

// ---------- documents ----------
let toolHostModule = null;
const loadToolHost = () => toolHostModule ? Promise.resolve(toolHostModule) : import('./tools/host.js').then((m) => (toolHostModule = m));
function openDoc(name, bytes, save) {
  loadToolHost().catch(() => {}); // fetched while the drawing is read
  const id = 'd' + Math.random().toString(36).slice(2, 9);
  const rec = { id, name, bytes, doc: null, viewer: null, sheetIdx: 0, colorMode: 'auto', modelPaper: 'auto', v3d: null, show3d: false };
  rec.el = $('#tplPanel').content.firstElementChild.cloneNode(true);
  docs.push(rec);
  addTab(rec);
  docsEl.classList.remove('hidden');
  drop.classList.add('compact');
  activate(rec);
  // short screens (a phone held sideways): bring the opening drawing into view
  if (window.innerHeight < 560) requestAnimationFrame(() => docsEl.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  if (save) saveFile(name, bytes.slice(0)).then(renderRecent).catch((e) => { console.warn(e); renderRecent(); storageToast(e); });
  load(rec);
}

function addTab(rec) {
  const b = document.createElement('div');
  b.className = 'doc-tab'; b.setAttribute('role', 'listitem');
  b.innerHTML = `<button class="doc-tab-btn" type="button">${icon('drawing')}<span class="nm"></span></button><button class="x" type="button">${icon('x')}</button>`;
  $('.nm', b).textContent = rec.name;
  const tb = $('.doc-tab-btn', b);
  tb.title = rec.name;
  $('.x', b).title = 'Close ' + rec.name;
  $('.x', b).setAttribute('aria-label', 'Close ' + rec.name);
  b.addEventListener('click', (e) => { if (!e.target.closest('.x')) activate(rec); });
  tb.addEventListener('keydown', (e) => { if (e.key === 'Delete') { e.preventDefault(); closeDoc(rec); } });
  $('.x', b).addEventListener('click', () => closeDoc(rec));
  rec.tab = b;
  docTabs.appendChild(b);
}

function activate(rec) {
  active = rec;
  for (const d of docs) { d.tab.classList.toggle('active', d === rec); const tb = $('.doc-tab-btn', d.tab); if (d === rec) tb.setAttribute('aria-current', 'true'); else tb.removeAttribute('aria-current'); }
  docPanel.innerHTML = '';
  docPanel.appendChild(rec.el);
  if (rec.viewer) requestAnimationFrame(() => rec.viewer.resize());
  requestAnimationFrame(() => showInStrip(docTabs, rec.tab));
}

// A tab strip that scrolls sideways (open files, sheets): the chosen tab is scrolled into view, and the strip
// shows a soft edge where more tabs are hidden.
function showInStrip(strip, a) {
  if (!strip || !a || !a.isConnected) return;
  if (strip.scrollWidth > strip.clientWidth + 1) {
    const l = a.offsetLeft - strip.offsetLeft, r = l + a.offsetWidth;
    if (l < strip.scrollLeft + 8) strip.scrollTo({ left: Math.max(0, l - 24), behavior: 'smooth' });
    else if (r > strip.scrollLeft + strip.clientWidth - 8) strip.scrollTo({ left: r - strip.clientWidth + 24, behavior: 'smooth' });
  }
  stripEdges(strip);
}
function stripEdges(strip) {
  const over = strip.scrollWidth > strip.clientWidth + 1;
  strip.classList.toggle('more-l', over && strip.scrollLeft > 4);
  strip.classList.toggle('more-r', over && strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 4);
}
docTabs.addEventListener('scroll', () => stripEdges(docTabs), { passive: true });
window.addEventListener('resize', () => { if (active && active.tab) showInStrip(docTabs, active.tab); });

function closeDoc(rec) {
  const i = docs.indexOf(rec);
  if (i < 0) return;
  if (fullRec === rec) exitFull();
  if (rec.loader) { rec.loader.destroy(); rec.loader = null; }
  if (rec.busyLoader) { rec.busyLoader.destroy(); rec.busyLoader = null; }
  rec.closed = true;
  if (rec.tools) { rec.tools.destroy(); rec.tools = null; }
  if (rec.viewer) rec.viewer.destroy();
  if (rec.v3d) rec.v3d.dispose();
  rec.tab.remove();
  docs.splice(i, 1);
  stripEdges(docTabs);
  if (active === rec) {
    if (docs.length) activate(docs[Math.min(i, docs.length - 1)]);
    else { docPanel.innerHTML = ''; docsEl.classList.add('hidden'); drop.classList.remove('compact'); active = null; }
  }
}

// Opening a drawing: the loader (progress bar, plain words, leak game) shows until the first sheet is drawn.
async function load(rec) {
  const el = rec.el;
  const status = $('.status', el), err = $('.error', el);
  $('.status-name', status).textContent = rec.name;
  status.classList.remove('hidden', 'overlay', 'done');
  const size = rec.bytes.byteLength || 0;
  const ld = rec.loader = createLoader(status, { estimate: estimateOpenMs(size) });
  if (!engineStarted) ld.starting('Starting the converter');
  try {
    await engineReady;
  } catch (e) {
    ld.destroy(); status.classList.add('hidden');
    showStartError(err, e);
    return;
  }
  let t0 = 0;
  try {
    ld.begin('Reading the file', estimateOpenMs(size));
    await paint();
    t0 = performance.now();
    const siblings = docs.filter(d => d !== rec && d.bytes).map(d => ({ name: d.name, bytes: d.bytes }));
    rec.siblingKeys = new Set(siblings.map(d => fileKey(d.name)));
    // the engine sends a plain message (string) or { phase, fraction, message }
    const onProgress = (p) => ld.progress(p);
    rec.doc = await engine.openDrawing(rec.bytes.slice(0), rec.name, { siblings, onProgress });
    rec.openMs = performance.now() - t0;
    learnOpenMs(size, rec.openMs);
    console.info('opened', rec.name, Math.round(rec.openMs) + ' ms');
  } catch (e) {
    console.error(e);
    ld.destroy(); status.classList.add('hidden');
    showOpenError(err, rec.name, e);
    return;
  }
  // Lay the viewer out under the loader, draw the first sheet, then lift the loader off it.
  ld.drawing();
  status.classList.add('overlay');
  let firstFrame;
  const ready = new Promise(res => { firstFrame = res; });
  rec.onFirstFrame = firstFrame;
  setupViewer(rec);
  if (rec.el.isConnected) await Promise.race([ready, new Promise(res => setTimeout(res, 20000))]);
  rec.onFirstFrame = null;
  const score = ld.score;
  // phones and tablets: the drawing and its tool bar fill the screen as the loader lifts
  if (rec === active && autoReveal()) revealViewer(rec);
  ld.finish();
  const gone = () => { if (rec.loader === ld) { ld.destroy(); rec.loader = null; } status.classList.add('hidden'); status.classList.remove('overlay', 'done'); };
  if (!rec.el.isConnected || matchMedia('(prefers-reduced-motion: reduce)').matches) setTimeout(gone, rec.el.isConnected ? 160 : 0);
  else setTimeout(gone, 520);
  if (score > 0) toast(score + (score === 1 ? ' leak' : ' leaks') + ' sealed while we opened your drawing.', false, 'ok');
}

function showStartError(box, e) {
  const detail = e && e.message ? e.message : '';
  box.innerHTML = icon('alert') + `<div>
    <p class="error-title">The converter could not start</p>
    <p>Part of this page did not load, so drawings cannot be opened right now. Your file is fine.</p>
    <ul>
      <li>Check the internet connection, then reload the page.</li>
      <li>If it keeps happening, try Google Chrome or Microsoft Edge.</li>
    </ul>
    ${detail ? `<p class="err-detail">Technical detail: ${esc(detail)}</p>` : ''}
  </div>`;
  box.classList.remove('hidden');
}

function showOpenError(box, name, e) {
  const detail = e && e.message ? e.message : '';
  if (e && (e.kind === 'memory' || /needs more memory|out of (wasm )?memory|Aborted\(OOM\)/i.test(detail))) {
    box.innerHTML = icon('alert') + `<div>
    <p class="error-title">${esc(name)} is too big for this browser</p>
    <p>This drawing needs more memory than this browser can give it. Your file is not damaged.</p>
    <ul>
      <li>Close other tabs and apps, then open the file again.</li>
      <li>If it still does not open, open it on a computer in Google Chrome or Microsoft Edge.</li>
    </ul>
    <p>Other drawings can still be opened on this page.</p>
  </div>`;
    box.classList.remove('hidden');
    return;
  }
  box.innerHTML = icon('alert') + `<div>
    <p class="error-title">${esc(name)} could not be opened</p>
    <p>The converter could not read this file. It may be damaged, not a real AutoCAD drawing, or saved in a format this tool cannot read yet.</p>
    <ul>
      <li>Check that the file ends in .dwg or .dxf and opens on the computer it came from.</li>
      <li>If it came by email or WhatsApp, download it again and retry.</li>
      <li>Ask the sender to save it again as a DWG or DXF file and send it once more.</li>
    </ul>
    ${detail ? `<p class="err-detail">Technical detail: ${esc(detail)}</p>` : ''}
  </div>`;
  box.classList.remove('hidden');
}

function setupViewer(rec) {
  const el = rec.el, doc = rec.doc;
  $('.viewer-wrap', el).classList.remove('hidden');
  const tabs = $('.sheet-tabs', el);
  tabs.innerHTML = '';
  (doc.sheets || []).forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sheet-tab'; b.setAttribute('role', 'tab');
    b.innerHTML = icon(s.kind === 'model' ? 'model' : 'layout') + '<span></span>';
    b.lastChild.textContent = sheetLabel(s, i);
    b.title = s.kind === 'model' ? 'Model: the whole drawing' : 'Layout: a page set up for printing';
    b.addEventListener('click', () => selectSheet(rec, i));
    tabs.appendChild(b);
  });
  if (doc.has3D) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sheet-tab t3d'; b.setAttribute('role', 'tab');
    b.innerHTML = icon('cube') + '<span>3D viewer</span>';
    b.title = 'Turn the 3D model around';
    b.addEventListener('click', () => show3D(rec));
    tabs.appendChild(b);
    $('.dl3d', el).classList.remove('hidden');
  }
  // "PDF, all layouts": every layout sheet; the Model only when the drawing has no layouts.
  const layoutIdx = (doc.sheets || []).map((s, i) => (s.kind === 'model' ? -1 : i)).filter(i => i >= 0);
  rec.pdfAllSheets = layoutIdx.length ? layoutIdx : (doc.sheets || []).map((s, i) => i);
  const pa = $('.pdfAll', el);
  if (layoutIdx.length) {
    $('.dl-title', pa).textContent = 'PDF, all layouts';
    $('.dl-help', pa).textContent = (layoutIdx.length === 1 ? 'The layout page' : 'All ' + layoutIdx.length + ' layout pages') +
      ' in one file. Opens in any PDF app, ready to print or email.';
  } else {
    $('.dl-title', pa).textContent = 'PDF, drawing';
    $('.dl-help', pa).textContent = 'The whole drawing in one file. Opens in any PDF app, ready to print or email.';
  }
  rec.empty = looksEmpty(doc);
  if (rec.empty) $('.empty-note', el).classList.remove('hidden');
  setDownloads(rec);
  // warnings
  const w = doc.warnings || [];
  if (w.length) {
    const box = $('.warnings', el);
    box.classList.remove('hidden');
    $('.wcount', box).textContent = String(w.length);
    const ul = $('.wlist', box); ul.innerHTML = '';
    for (const m of w.slice(0, 200)) { const li = document.createElement('li'); li.textContent = m; ul.appendChild(li); }
    if (doc.missingXrefFiles && doc.missingXrefFiles.length) box.open = true; // parts are missing: show the notes
  }
  offerReopen(rec);
  // viewer
  const canvas = $('.view2d', el);
  rec.viewer = new SheetViewer(canvas, {
    getSheetSize: () => { const s = currentSheet(rec); return { w: s ? s.widthMM : 420, h: s ? s.heightMM : 297 }; },
    render: (cv, v) => engine.renderSheetToCanvas(rec.doc, rec.sheetIdx, cv, { ...v, colorMode: rec.colorMode, modelPaper: rec.modelPaper }),
    onZoom: (p) => { $('.zoom', el).textContent = p + '%'; },
    onFrame: () => { if (rec.onFirstFrame) rec.onFirstFrame(); },
  });
  // drawing tools (inspect, measure, markup, layers, find, blocks, scale): loaded while the first drawing is read,
  // so they are usually ready before the sheet is first drawn (the first fit then leaves room for the tool bar)
  const startTools = (m) => {
    if (rec.closed || rec.tools) return null;
    rec.tools = m.createToolHost({ rec, engine, stage: $('.stage', el), canvas, viewer: rec.viewer, toast, deliver, selectSheet: (i) => selectSheet(rec, i) });
    if (rec.show3d) rec.tools.show(false); else rec.tools.setSheet(rec.sheetIdx);
    return rec.tools;
  };
  if (toolHostModule) { try { startTools(toolHostModule); } catch (e) { console.error(e); } }
  else loadToolHost().then((m) => { if (startTools(m) && rec.viewer && rec.viewer.atFit) rec.viewer.fit(); })
    .catch((e) => { console.error(e); if (isChunkError(e)) toast(UPDATED_MESSAGE, true); });
  // the move and zoom hint steps aside once the sheet has been touched
  $('.stage', el).addEventListener('pointerdown', () => $('.stage', el).classList.add('touched'), { once: true });
  // keyboard: arrows move, + and - zoom, F or 0 fits
  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return; // Ctrl+F opens Find (tool host), not Fit
    const step = 60 * (window.devicePixelRatio || 1);
    const k = e.key;
    if (k === 'ArrowLeft') rec.viewer.panBy(step, 0);
    else if (k === 'ArrowRight') rec.viewer.panBy(-step, 0);
    else if (k === 'ArrowUp') rec.viewer.panBy(0, step);
    else if (k === 'ArrowDown') rec.viewer.panBy(0, -step);
    else if (k === '+' || k === '=') rec.viewer.zoomBy(1.25);
    else if (k === '-' || k === '_') rec.viewer.zoomBy(0.8);
    else if (k === 'f' || k === 'F' || k === '0') rec.viewer.fit();
    else return;
    e.preventDefault();
  });
  $('.fit', el).onclick = () => rec.show3d ? rec.v3d && rec.v3d.fit() : rec.viewer.fit();
  $('.fit2', el).onclick = () => $('.fit', el).onclick();
  $('.full', el).onclick = () => toggleFull(rec);
  // phones and tablets: from the drawing to the downloads and back (the downloads are below the drawing there)
  $('.stage-dl', el).onclick = () => goDownloads(rec);
  $('.dl-back', el).onclick = () => revealViewer(rec, true);
  $('.zin', el).onclick = () => rec.viewer.zoomBy(1.25);
  $('.zout', el).onclick = () => rec.viewer.zoomBy(0.8);
  const cm = $('.colorMode', el), mp = $('.modelPaper', el);
  cm.value = rec.colorMode; mp.value = rec.modelPaper;
  cm.onchange = () => { rec.colorMode = cm.value; rec.viewer.schedule(true); };
  mp.onchange = async () => {
    rec.modelPaper = mp.value;
    if (engine.setModelPaper) { try { await engine.setModelPaper(rec.doc, mp.value); } catch (e) { console.warn(e); } }
    rec.viewer.fit();
  };
  $('.pdfAll', el).onclick = () => runExport(rec, 'pdfAll');
  $('.pdfOne', el).onclick = () => runExport(rec, 'pdfOne');
  $('.png', el).onclick = () => runExport(rec, 'png');
  $('.glb', el).onclick = () => runExport(rec, 'glb');
  $('.pdf3d', el).onclick = () => runExport(rec, 'pdf3d');
  // Print to scale: a card under the PNG picture (paper, scale, window); it makes the file through runExport
  try { rec.print = mountPrint(rec, { engine, toast, run: (kind, print) => runExport(rec, kind, print) }); } catch (e) { console.error(e); }
  // Compare revisions (src/ui/compare.js): "Compare with..." for this sheet; the comparison opens in its own tab
  import('./compare.js').then((m) => { if (!rec.closed) rec.compareUi = m.mountCompare(rec, compareApi); }).catch((e) => console.error(e));
  // open on the tab AutoCAD would show for this file (its current layout or the Model)
  selectSheet(rec, (doc && doc.activeSheet) || 0);
}

// What compare.js may use: the open drawings, opening another file, its own tab, downloads, full screen.
const compareApi = {
  docs, toast, deliver, engine: () => engine,
  open: (name, bytes) => { openDoc(name, bytes, true); return docs[docs.length - 1]; },
  addTab: (crec) => { docs.push(crec); addTab(crec); docsEl.classList.remove('hidden'); drop.classList.add('compact'); activate(crec); },
  close: (crec) => closeDoc(crec), toggleFull: (crec) => toggleFull(crec),
};

// True only when the drawing clearly has nothing to show (no model objects, no paper objects).
// Any doubt (unknown engine data) returns false, so no notice is shown.
function looksEmpty(doc) {
  try {
    const raw = doc.sheetsRaw;
    if (!Array.isArray(raw) || !raw.length) return false;
    const model = raw.find(s => s.kind === 'model');
    if (!model || typeof model.getPrims !== 'function') return false;
    const prims = model.getPrims();
    if (!Array.isArray(prims) || prims.length) return false;
    return raw.every(s => s.kind === 'model' || (Array.isArray(s.paperEntities) && !s.paperEntities.length));
  } catch (e) { return false; }
}

// Nothing to download from a drawing with nothing in it (the files would be blank).
function setDownloads(rec) {
  rec.el.querySelectorAll('.downloads button:not(.dl-back), .downloads select').forEach(b => {
    b.disabled = !!rec.empty;
    if (rec.empty) b.title = 'Nothing to download: nothing could be read from this drawing.'; else if (b.title.startsWith('Nothing to download')) b.removeAttribute('title');
  });
}

function currentSheet(rec) { return rec.doc && rec.doc.sheets ? rec.doc.sheets[rec.sheetIdx] : null; }

function selectSheet(rec, i) {
  const el = rec.el;
  rec.sheetIdx = i; rec.show3d = false;
  if (rec.tools) { rec.tools.show(true); rec.tools.setSheet(i); }
  [...$('.sheet-tabs', el).children].forEach((b, k) => { b.classList.toggle('active', k === i); b.setAttribute('aria-selected', String(k === i)); });
  showActiveTab(el);
  $('.view2d', el).classList.remove('hidden');
  $('.view3d', el).classList.add('hidden');
  const s = currentSheet(rec);
  $('.stage-sheet', el).textContent = s ? sheetLabel(s, i) : '';
  $('.paperLbl', el).classList.toggle('hidden', !s || s.kind !== 'model');
  $('.dl2d', el).classList.remove('hidden');
  for (const k of ['.zin', '.zout', '.zoom']) $(k, el).classList.remove('hidden');
  requestAnimationFrame(() => { rec.viewer.resize(); rec.viewer.fit(); });
}

async function show3D(rec) {
  const el = rec.el;
  rec.show3d = true;
  if (rec.tools) rec.tools.show(false);
  const tabs = [...$('.sheet-tabs', el).children];
  tabs.forEach(b => { const on = b.classList.contains('t3d'); b.classList.toggle('active', on); b.setAttribute('aria-selected', String(on)); });
  showActiveTab(el);
  $('.stage-sheet', el).textContent = '3D viewer';
  $('.view2d', el).classList.add('hidden');
  const box = $('.view3d', el);
  box.classList.remove('hidden');
  for (const k of ['.zin', '.zout', '.zoom', '.paperLbl']) $(k, el).classList.add('hidden');
  if (rec.v3d) { rec.v3d.fit(); return; }
  busy(rec, 'Building the 3D view', 'view3d');
  await paint();
  try {
    const t0 = performance.now();
    const meshes = await engine.get3DMeshes(rec.doc);
    const { create3DViewer } = await import('./viewer3d.js');
    rec.v3d = await create3DViewer(box, meshes);
    learnTaskMs('view3d', rec.openMs, performance.now() - t0);
    if (rec.v3d.empty) toast('No 3D objects were found in this drawing.');
  } catch (e) {
    console.error(e); toast(isChunkError(e) ? UPDATED_MESSAGE : 'The 3D view could not be built. ' + (e && e.message ? e.message : ''), true);
  } finally { busy(rec, null); }
}

// Busy overlay on the sheet area (a smaller loader: words, progress bar and the leak game for longer waits).
// Every button and list in the panel is disabled meanwhile, except full screen.
function busy(rec, text, kind = '') {
  const b = $('.busy', rec.el);
  const controls = rec.el.querySelectorAll('.viewer-wrap button:not(.full), .viewer-wrap select');
  clearTimeout(rec.busyT);
  if (!text) {
    controls.forEach(x => (x.disabled = false));
    if (rec.empty) setDownloads(rec);
    rec.el.removeAttribute('aria-busy');
    const ld = rec.busyLoader;
    rec.busyLoader = null;
    if (ld) ld.finish();
    rec.busyT = setTimeout(() => { if (ld) ld.destroy(); b.classList.add('hidden'); b.classList.remove('done'); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 260);
    return;
  }
  if (rec.busyLoader) rec.busyLoader.destroy();
  b.classList.remove('hidden', 'done');
  rec.busyLoader = createLoader(b, { mini: true });
  rec.busyLoader.begin(text, estimateTaskMs(kind, rec.openMs));
  controls.forEach(x => (x.disabled = true));
  rec.el.setAttribute('aria-busy', 'true');
}

// The active sheet tab scrolls into view in the sideways tab strip on phones.
function showActiveTab(el) {
  const a = $('.sheet-tab.active', el), strip = $('.sheet-tabs', el);
  if (!a || !strip || strip.scrollWidth <= strip.clientWidth) return;
  const l = a.offsetLeft - strip.offsetLeft, r = l + a.offsetWidth;
  if (l < strip.scrollLeft + 8) strip.scrollTo({ left: Math.max(0, l - 24), behavior: 'smooth' });
  else if (r > strip.scrollLeft + strip.clientWidth - 8) strip.scrollTo({ left: r - strip.clientWidth + 24, behavior: 'smooth' });
}

// ---------- phones and tablets: the drawing first, the downloads one tap away ----------
// Where the downloads sit below the drawing (narrow screens), a drawing that has just opened is scrolled so that
// its sheet tabs, the drawing and the tool bar fill the screen (the sheet area is sized to the screen in
// styles.css). The Download button on the drawing goes down to the downloads; Back to the drawing comes back.
const autoReveal = () => matchMedia('(max-width: 1100px)').matches;
function revealViewer(rec, smooth = false) {
  if (!rec || !rec.el.isConnected || fullRec) return;
  const tabs = $('.sheet-tabs', rec.el), stage = $('.stage', rec.el);
  // a phone held sideways: the drawing alone fills the screen
  const target = window.innerHeight < 560 || !tabs.offsetHeight ? stage : tabs;
  const top = target.getBoundingClientRect().top + window.scrollY - 8;
  window.scrollTo({ top: Math.max(0, Math.round(top)), behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
}
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function goDownloads(rec) {
  const go = (smooth) => {
    const col = $('.dl-col', rec.el);
    if (!col || !col.isConnected) return;
    col.scrollIntoView({ block: 'start', behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
    const first = col.querySelector('button.dl:not(:disabled)');
    if (first) first.focus({ preventScroll: true });
  };
  if (fullRec !== rec) { go(true); return; }
  exitFull();
  // leaving full screen finishes after the browser's own event (or the history step, which also puts the page back
  // where it was): then straight down to the downloads
  const t0 = performance.now();
  const wait = () => { if (!fullRec || performance.now() - t0 > 1500) setTimeout(() => go(false), 120); else requestAnimationFrame(wait); };
  wait();
}
// Turning a phone or tablet: a drawing that filled the screen fills it again in the new direction.
matchMedia('(orientation: landscape)').addEventListener('change', () => {
  const rec = active;
  if (!rec || !rec.viewer || fullRec || !autoReveal()) return;
  const r = $('.stage', rec.el).getBoundingClientRect(), vh = window.innerHeight;
  const before = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0)) / Math.max(1, Math.min(r.height, vh));
  if (before < 0.5) return; // the person was looking at something else
  setTimeout(() => revealViewer(rec), 250);
});

// ---------- full screen ----------
// The sheet fills the screen. Real full screen where the browser allows it (Android, computers, iPad);
// on iPhone, which only allows it for videos, the sheet covers the page instead and the back swipe closes it.
let fullRec = null;
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
function setFullUI(rec, on) {
  const stage = $('.stage', rec.el), btn = $('.full', rec.el);
  stage.classList.toggle('is-full', on);
  document.documentElement.classList.toggle('lfc-full', on && !fsElement());
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', on ? 'Leave full screen' : 'Full screen');
  btn.title = on ? 'Leave full screen' : 'Full screen';
  $('use', btn).setAttribute('href', on ? '#i-shrink' : '#i-expand');
  fullRec = on ? rec : null;
  requestAnimationFrame(() => { if (rec.viewer) rec.viewer.resize(); });
}
async function toggleFull(rec) {
  const stage = $('.stage', rec.el);
  if (fullRec) { exitFull(); return; }
  const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (req && (document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
    try { await req.call(stage, { navigationUI: 'hide' }); setFullUI(rec, true); return; } catch (e) { /* fall back below */ }
  }
  setFullUI(rec, true);
  history.pushState({ lfcFull: 1 }, '');
}
function exitFull(fromHistory = false) {
  const rec = fullRec;
  if (!rec) return;
  if (fsElement()) { const r = (document.exitFullscreen || document.webkitExitFullscreen).call(document); if (r && r.catch) r.catch(() => {}); }
  else if (!fromHistory && history.state && history.state.lfcFull) { history.back(); return; } // popstate finishes it
  setFullUI(rec, false);
}
for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(ev, () => { if (!fsElement() && fullRec && !document.documentElement.classList.contains('lfc-full')) setFullUI(fullRec, false); });
window.addEventListener('popstate', () => { if (fullRec && !fsElement()) setFullUI(fullRec, false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fullRec && !fsElement()) exitFull(); });

// print (Print to scale, src/ui/print.js): { opts: { area, window, scale, paper, orientation }, tag } for 'pdfOne'
// and 'png'; null for the normal downloads (their files are exactly as before).
async function runExport(rec, kind, print = null) {
  const base = safeName(rec.name);
  const s = currentSheet(rec);
  // view options the person chose with the tools (hidden layers, markups) go into the files too
  const opts = { colorMode: rec.colorMode, modelPaper: rec.modelPaper, ...(rec.tools ? rec.tools.exportOptions() : {}), ...(print ? print.opts : {}) };
  const labels = { pdfAll: 'Making the PDF', pdfOne: print ? 'Making the PDF to scale' : 'Making the PDF', png: print ? 'Making the PNG picture to scale' : 'Making the PNG picture', glb: 'Making the 3D model', pdf3d: 'Making the 3D PDF' };
  const tag = print && print.tag ? '_' + safeName(print.tag) : '';
  const dpi = parseInt($('.dpi', rec.el).value, 10) || 300;
  const taskKind = kind === 'png' ? 'png' + dpi : kind;
  busy(rec, labels[kind], taskKind);
  await paint();
  let fileName = '', note = '', data = null, type = '';
  const t0 = performance.now();
  try {
    if (kind === 'pdfAll') {
      const sheets = rec.pdfAllSheets && rec.pdfAllSheets.length ? rec.pdfAllSheets : rec.doc.sheets.map((_, i) => i);
      data = await engine.exportPDF(rec.doc, { ...opts, sheets });
      fileName = base + '.pdf'; type = 'application/pdf';
    } else if (kind === 'pdfOne') {
      data = await engine.exportPDF(rec.doc, { ...opts, sheets: [rec.sheetIdx] });
      fileName = base + '_' + safeName(s ? s.name : 'sheet') + tag + '.pdf'; type = 'application/pdf';
    } else if (kind === 'png') {
      data = await engine.exportPNG(rec.doc, rec.sheetIdx, { ...opts, dpi });
      const real = data && data.dpi ? data.dpi : dpi; // lower than asked when the sheet is too big for that DPI
      fileName = base + '_' + safeName(s ? s.name : 'sheet') + tag + '_' + real + 'dpi.png'; type = 'image/png';
      if (real < dpi) note = ` It was made at ${real} DPI, the most this browser can make for a sheet this size.`;
    } else if (kind === 'glb') {
      data = await engine.exportGLB(rec.doc);
      fileName = base + '.glb'; type = 'model/gltf-binary';
    } else if (kind === 'pdf3d') {
      data = await engine.export3DPDF(rec.doc, opts);
      fileName = base + '_3D.pdf'; type = 'application/pdf';
    }
    learnTaskMs(taskKind, rec.openMs, performance.now() - t0);
    deliver(data, fileName, type, note);
  } catch (e) {
    console.error(e);
    if (isChunkError(e)) toast(UPDATED_MESSAGE, true);
    else if (e && e.kind === 'memory') toast(e.message, true);
    else toast('The download could not be made. ' + (e && e.message ? e.message : 'Unknown error.') + ' Try another option or reload the page.', true);
  } finally { busy(rec, null); }
}

// ---------- recent files ----------
const clearAllBtn = $('#clearAll');
let storageWarned = false;
// A drawing could not be kept in Recent files (storage full, or the browser does not allow it).
function storageToast(e) {
  if (e && e.kind === 'storage-full') { toast(e.message, true); return; }
  if (storageWarned || (e && /IndexedDB not available/.test(e.message))) return; // the list already says it is not available
  storageWarned = true;
  toast('This file could not be kept in Recent files. The drawing itself is fine.', true);
}
async function renderRecent() {
  let items = [];
  try { items = await listFiles(); } catch (e) {
    recentList.innerHTML = `<li class="empty"><span class="file-tile">${icon('info')}</span><div><strong>Recent files are not available</strong><span>This browser does not allow saving files here, for example in a private window.</span></div></li>`;
    clearAllBtn.disabled = true;
    return;
  }
  recentList.innerHTML = '';
  clearAllBtn.disabled = !items.length;
  if (!items.length) {
    recentList.innerHTML = `<li class="empty"><span class="file-tile">${icon('drawing')}</span><div><strong>No recent files yet</strong><span>Drawings you open are listed here, so you can open them again in one click.</span></div></li>`;
    return;
  }
  for (const it of items) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="file-tile">${icon('drawing')}</span>
      <div class="meta"><div class="fname"></div><div class="sub"><span class="size"></span><span class="date"></span></div></div>
      <div class="actions">
        <button class="btn small open" type="button">${icon('open')}<span>Open again</span></button>
        <button class="btn small ghost del" type="button">${icon('trash')}<span>Delete</span></button>
      </div>`;
    $('.fname', li).textContent = it.name;
    $('.fname', li).title = it.name;
    $('.size', li).textContent = fmtSize(it.size);
    $('.date', li).textContent = 'Opened ' + fmtDate(it.date);
    $('.open', li).setAttribute('aria-label', 'Open ' + it.name + ' again');
    $('.del', li).setAttribute('aria-label', 'Delete ' + it.name + ' from recent files');
    $('.open', li).onclick = async () => {
      let r;
      try { r = await getFile(it.id); } catch (e) { console.warn(e); toast('This file could not be read from Recent files. Open it again from your computer.', true); return; }
      if (!r) { toast('That file is no longer stored in this browser.', true); renderRecent(); return; }
      openDoc(r.name, r.bytes, false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };
    $('.del', li).onclick = async () => {
      try { await removeFile(it.id); } catch (e) { console.warn(e); toast('This file could not be removed from Recent files. Reload the page and try again.', true); return; }
      renderRecent(); toast('Removed ' + it.name + ' from recent files.');
    };
    recentList.appendChild(li);
  }
}
clearAllBtn.onclick = async () => {
  if (!confirm('Remove all recent files from this browser?')) return;
  try { await clearFiles(); } catch (e) { console.warn(e); toast('Recent files could not be cleared. Reload the page and try again.', true); return; }
  renderRecent();
  toast('Recent files cleared.', false, 'ok');
};
renderRecent();

// expose for debugging
window.__lapiz = { docs, get engine() { return engine; }, set engine(e) { engine = e; } };
