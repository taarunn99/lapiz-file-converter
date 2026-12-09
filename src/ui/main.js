import { loadEngine } from './engine-loader.js';
import { SheetViewer } from './viewer.js';
import { saveFile, listFiles, getFile, removeFile, clearFiles } from './history.js';

const $ = (s, r = document) => r.querySelector(s);
const drop = $('#drop'), fileInput = $('#file');
const docsEl = $('#docs'), docTabs = $('#docTabs'), docPanel = $('#docPanel');
const recentList = $('#recentList');

let engine = null, engineReady = null, isStub = false;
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
})();
engineReady.catch(e => toast('Could not start the converter: ' + e.message, true));

// ---------- helpers ----------
function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (err ? ' err' : '');
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), err ? 6000 : 3000);
}
const fmtSize = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const fmtDate = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function safeName(s) {
  return String(s).replace(/\.(dwg|dxf)$/i, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'drawing';
}
function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
const isCad = (name) => /\.(dwg|dxf)$/i.test(name);

// ---------- drop zone ----------
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', () => { handleFiles([...fileInput.files]); fileInput.value = ''; });
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => handleFiles([...(e.dataTransfer?.files || [])]));
// allow dropping anywhere on the page
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); if (e.target.closest && !e.target.closest('#drop')) handleFiles([...(e.dataTransfer?.files || [])]); });

async function handleFiles(files) {
  const ok = files.filter(f => isCad(f.name));
  const bad = files.filter(f => !isCad(f.name));
  if (bad.length) toast('Skipped ' + bad.map(f => f.name).join(', ') + ': only .dwg and .dxf files are supported.', true);
  for (const f of ok) {
    const bytes = await f.arrayBuffer();
    openDoc(f.name, bytes, true);
  }
}

// ---------- documents ----------
function openDoc(name, bytes, save) {
  const id = 'd' + Math.random().toString(36).slice(2, 9);
  const rec = { id, name, bytes, doc: null, viewer: null, sheetIdx: 0, colorMode: 'auto', modelPaper: 'auto', v3d: null, show3d: false };
  rec.el = $('#tplPanel').content.firstElementChild.cloneNode(true);
  docs.push(rec);
  addTab(rec);
  docsEl.classList.remove('hidden');
  drop.classList.add('compact');
  activate(rec);
  if (save) saveFile(name, bytes.slice(0)).then(renderRecent).catch(() => {});
  load(rec);
}

function addTab(rec) {
  const b = document.createElement('div');
  b.className = 'doc-tab'; b.setAttribute('role', 'tab'); b.tabIndex = 0;
  b.innerHTML = `<span class="nm"></span><button class="x" type="button" title="Close">&times;</button>`;
  $('.nm', b).textContent = rec.name;
  b.addEventListener('click', (e) => { if (!e.target.classList.contains('x')) activate(rec); });
  $('.x', b).addEventListener('click', () => closeDoc(rec));
  rec.tab = b;
  docTabs.appendChild(b);
}

function activate(rec) {
  active = rec;
  for (const d of docs) d.tab.classList.toggle('active', d === rec);
  docPanel.innerHTML = '';
  docPanel.appendChild(rec.el);
  if (rec.viewer) requestAnimationFrame(() => rec.viewer.resize());
}

function closeDoc(rec) {
  const i = docs.indexOf(rec);
  if (i < 0) return;
  if (rec.viewer) rec.viewer.destroy();
  if (rec.v3d) rec.v3d.dispose();
  rec.tab.remove();
  docs.splice(i, 1);
  if (active === rec) {
    if (docs.length) activate(docs[Math.min(i, docs.length - 1)]);
    else { docPanel.innerHTML = ''; docsEl.classList.add('hidden'); drop.classList.remove('compact'); active = null; }
  }
}

async function load(rec) {
  const el = rec.el;
  const status = $('.status', el), err = $('.error', el);
  status.classList.remove('hidden');
  $('.status-text', status).textContent = 'Reading ' + rec.name;
  try {
    await engineReady;
    const t0 = performance.now();
    const siblings = docs.filter(d => d !== rec && d.bytes).map(d => ({ name: d.name, bytes: d.bytes }));
    rec.doc = await engine.openDrawing(rec.bytes.slice(0), rec.name, { siblings });
    console.info('opened', rec.name, Math.round(performance.now() - t0) + ' ms');
  } catch (e) {
    console.error(e);
    status.classList.add('hidden');
    err.textContent = 'This file could not be opened. ' + (e && e.message ? e.message : '') + ' Check that it is an AutoCAD DWG or DXF file.';
    err.classList.remove('hidden');
    return;
  }
  status.classList.add('hidden');
  setupViewer(rec);
}

function setupViewer(rec) {
  const el = rec.el, doc = rec.doc;
  $('.viewer-wrap', el).classList.remove('hidden');
  const tabs = $('.sheet-tabs', el);
  tabs.innerHTML = '';
  (doc.sheets || []).forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sheet-tab'; b.textContent = s.name || ('Sheet ' + (i + 1));
    b.addEventListener('click', () => selectSheet(rec, i));
    tabs.appendChild(b);
  });
  if (doc.has3D) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sheet-tab t3d'; b.textContent = '3D viewer';
    b.addEventListener('click', () => show3D(rec));
    tabs.appendChild(b);
    $('.dl3d', el).classList.remove('hidden');
  }
  // warnings
  const w = doc.warnings || [];
  if (w.length) {
    const box = $('.warnings', el);
    box.classList.remove('hidden');
    $('.wcount', box).textContent = String(w.length);
    const ul = $('.wlist', box); ul.innerHTML = '';
    for (const m of w.slice(0, 200)) { const li = document.createElement('li'); li.textContent = m; ul.appendChild(li); }
  }
  // viewer
  const canvas = $('.view2d', el);
  rec.viewer = new SheetViewer(canvas, {
    getSheetSize: () => { const s = currentSheet(rec); return { w: s ? s.widthMM : 420, h: s ? s.heightMM : 297 }; },
    render: (cv, v) => engine.renderSheetToCanvas(rec.doc, rec.sheetIdx, cv, { ...v, colorMode: rec.colorMode, modelPaper: rec.modelPaper }),
    onZoom: (p) => { $('.zoom', el).textContent = p + '%'; },
  });
  $('.fit', el).onclick = () => rec.show3d ? rec.v3d && rec.v3d.fit() : rec.viewer.fit();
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
  selectSheet(rec, 0);
}

function currentSheet(rec) { return rec.doc && rec.doc.sheets ? rec.doc.sheets[rec.sheetIdx] : null; }

function selectSheet(rec, i) {
  const el = rec.el;
  rec.sheetIdx = i; rec.show3d = false;
  [...$('.sheet-tabs', el).children].forEach((b, k) => b.classList.toggle('active', k === i));
  $('.view2d', el).classList.remove('hidden');
  $('.view3d', el).classList.add('hidden');
  const s = currentSheet(rec);
  $('.paperLbl', el).classList.toggle('hidden', !s || s.kind !== 'model');
  $('.dl2d', el).classList.remove('hidden');
  for (const k of ['.zin', '.zout', '.zoom']) $(k, el).classList.remove('hidden');
  requestAnimationFrame(() => { rec.viewer.resize(); rec.viewer.fit(); });
}

async function show3D(rec) {
  const el = rec.el;
  rec.show3d = true;
  const tabs = [...$('.sheet-tabs', el).children];
  tabs.forEach(b => b.classList.toggle('active', b.classList.contains('t3d')));
  $('.view2d', el).classList.add('hidden');
  const box = $('.view3d', el);
  box.classList.remove('hidden');
  for (const k of ['.zin', '.zout', '.zoom', '.paperLbl']) $(k, el).classList.add('hidden');
  if (rec.v3d) { rec.v3d.fit(); return; }
  busy(rec, 'Building 3D model');
  try {
    const meshes = await engine.get3DMeshes(rec.doc);
    const { create3DViewer } = await import('./viewer3d.js');
    rec.v3d = await create3DViewer(box, meshes);
    if (rec.v3d.empty) toast('No 3D objects were found in this drawing.');
  } catch (e) {
    console.error(e); toast('The 3D view could not be built: ' + e.message, true);
  } finally { busy(rec, null); }
}

function busy(rec, text) {
  const b = $('.busy', rec.el);
  if (!text) { b.classList.add('hidden'); rec.el.querySelectorAll('.downloads .btn').forEach(x => (x.disabled = false)); return; }
  $('.busy-text', b).textContent = text;
  b.classList.remove('hidden');
  rec.el.querySelectorAll('.downloads .btn').forEach(x => (x.disabled = true));
}

async function runExport(rec, kind) {
  const base = safeName(rec.name);
  const s = currentSheet(rec);
  const opts = { colorMode: rec.colorMode, modelPaper: rec.modelPaper };
  const labels = { pdfAll: 'Making PDF', pdfOne: 'Making PDF', png: 'Making PNG', glb: 'Making 3D model', pdf3d: 'Making 3D PDF' };
  busy(rec, labels[kind]);
  await new Promise(r => setTimeout(r, 30));
  try {
    if (kind === 'pdfAll') {
      const data = await engine.exportPDF(rec.doc, { ...opts, sheets: rec.doc.sheets.map((_, i) => i) });
      download(data, base + '.pdf', 'application/pdf');
    } else if (kind === 'pdfOne') {
      const data = await engine.exportPDF(rec.doc, { ...opts, sheets: [rec.sheetIdx] });
      download(data, base + '_' + safeName(s ? s.name : 'sheet') + '.pdf', 'application/pdf');
    } else if (kind === 'png') {
      const dpi = parseInt($('.dpi', rec.el).value, 10) || 300;
      const data = await engine.exportPNG(rec.doc, rec.sheetIdx, { ...opts, dpi });
      download(data, base + '_' + safeName(s ? s.name : 'sheet') + '_' + dpi + 'dpi.png', 'image/png');
    } else if (kind === 'glb') {
      const data = await engine.exportGLB(rec.doc);
      download(data, base + '.glb', 'model/gltf-binary');
    } else if (kind === 'pdf3d') {
      const data = await engine.export3DPDF(rec.doc, opts);
      download(data, base + '_3D.pdf', 'application/pdf');
    }
  } catch (e) {
    console.error(e);
    toast('Sorry, that download failed: ' + (e && e.message ? e.message : 'unknown error'), true);
  } finally { busy(rec, null); }
}

// ---------- recent files ----------
async function renderRecent() {
  let items = [];
  try { items = await listFiles(); } catch (e) { recentList.innerHTML = '<li class="empty">Recent files are not available in this browser.</li>'; return; }
  recentList.innerHTML = '';
  if (!items.length) { recentList.innerHTML = '<li class="empty">No files yet. Files you open will appear here.</li>'; return; }
  for (const it of items) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="meta"><div class="fname"></div><div class="sub"></div></div>
      <button class="btn small open" type="button">Open again</button>
      <button class="btn small ghost del" type="button">Delete</button>`;
    $('.fname', li).textContent = it.name;
    $('.sub', li).textContent = fmtSize(it.size) + ' · ' + fmtDate(it.date);
    $('.open', li).onclick = async () => {
      const r = await getFile(it.id);
      if (!r) { toast('That file is no longer stored.', true); renderRecent(); return; }
      openDoc(r.name, r.bytes, false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };
    $('.del', li).onclick = async () => { await removeFile(it.id); renderRecent(); };
    recentList.appendChild(li);
  }
}
$('#clearAll').onclick = async () => {
  if (!confirm('Remove all recent files from this browser?')) return;
  await clearFiles(); renderRecent();
};
renderRecent();

// expose for debugging
window.__lapiz = { docs, get engine() { return engine; } };
