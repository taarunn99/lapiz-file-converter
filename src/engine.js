// Engine facade used by the UI (browser) and by node tests.
import { LibreDwg } from '@mlightcad/libredwg-web';
import { createLibreDwg } from './core/wasmlib.js';
import { FontSet, FONT_FILES } from './core/fonts.js';
import { buildDrawing } from './core/scene.js';
import { parseMText } from './core/text.js';
import { buildSheets } from './core/sheets.js';
import { prepareOleFrames } from './core/ole.js';
import { renderSheet, renderSheetSliced, sheetGeometry, setSolidsModule } from './render/render.js';
import { CanvasDevice, fontFamily } from './render/canvasDevice.js';
import { plotColorFallback } from './render/colorfallback.js';
import { PNGEncoder, pngWithDpi } from './util/png.js';
import { repairConvertedDb } from './convert/repair.js';
import { useLibrary, getLibrary, readDb, unpackDb, MEMORY_MESSAGE } from './core/dwgread.js';
import { countSkipped, skippedNotes, plotStyleNote } from './core/notes.js';
import { LayerView, listLayers as catalogLayers, normalizeOverrides, overridesKey, layerStates } from './core/catalog/layers.js';
import { findText as catalogFind } from './core/catalog/findtext.js';
import { countBlocks as catalogBlocks } from './core/catalog/blocks.js';
import { printGeometry, hasPrintOptions } from './core/catalog/print.js';
import { unitsOf } from './core/query/units.js';
import { sheetViews, sheetInfo, pickView, pointThrough, sheetToView, viewToWorld, worldToSheetV } from './core/query/sheetinfo.js';
import { QueryIndex, measureDistance as measureDistanceQ, measurePolygon as measurePolygonQ } from './core/query/index.js';
import { layerTotalsG, totalsOptions } from './core/catalog/totals.js';
import { blockSchedule as catalogSchedule } from './core/catalog/extract.js';

const isNode = typeof window === 'undefined';
const nodeImport = (m) => import(/* @vite-ignore */ m);
let fonts = null, assetBase = '/', solids = null, ctbMod = null;
export { MEMORY_MESSAGE };
let nodeCanvas = null;

async function loadAsset(rel) {
  if (isNode) {
    const fs = await nodeImport('fs');
    const path = await nodeImport('path');
    const url = await nodeImport('url');
    const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../public');
    return new Uint8Array(fs.readFileSync(path.join(root, rel)));
  }
  // fonts carry a version from the build (vite.config.js), so a changed font never comes from an old cache
  const ver = typeof __LAPIZ_FONT_VERSIONS__ !== 'undefined' && /^fonts\//.test(rel) ? __LAPIZ_FONT_VERSIONS__[rel.slice(6)] : null;
  const r = await fetch(assetBase + rel + (ver ? '?v=' + ver : ''));
  if (!r.ok) throw new Error('Could not load ' + rel);
  return new Uint8Array(await r.arrayBuffer());
}

export async function initEngine(opts = {}) {
  if (opts.assetBase) assetBase = opts.assetBase;
  // The browser reads files in a worker (readers below): LibreDWG starts there, not on the page. The page makes its
  // own LibreDWG only when no worker can run (old browsers), and node only for direct reads.
  if (!getLibrary() && !(await spareWorker())) await mainThreadLibrary();
  if (!fonts) {
    fonts = new FontSet((file) => loadAsset('fonts/' + file));
    await fonts.init(); // only the main font: bold, serif and mono load when a drawing uses them
    if (!isNode) await registerBrowserFonts();
    else await registerNodeFonts();
  }
  try { solids = await import('./render/solids.js'); setSolidsModule(solids); } catch (e) { solids = null; }
  try { ctbMod = await import('./render/ctb.js'); } catch (e) { ctbMod = null; }
  return true;
}

const registered = new Set();
async function registerBrowserFonts() {
  for (const [key, f] of Object.entries(fonts.fonts)) {
    if (registered.has(key)) continue;
    try { const ff = new FontFace(fontFamily(key), f.bytes); await ff.load(); document.fonts.add(ff); registered.add(key); } catch (e) { /* ignore */ }
  }
}
async function registerNodeFonts() {
  if (!nodeCanvas) nodeCanvas = await nodeImport('@napi-rs/canvas');
  for (const [key, f] of Object.entries(fonts.fonts)) {
    if (registered.has(key)) continue;
    nodeCanvas.GlobalFonts.register(Buffer.from(f.bytes), fontFamily(key)); registered.add(key);
  }
}

// ---------- reading files: in a worker (browser), directly (node) ----------
// The LibreDWG read and everything done with the raw file (src/core/dwgread.js readDb) runs in a module Web Worker
// (src/core/readWorker.js), so the page keeps answering clicks and can show progress. Each opened file (with its
// sibling xref files) gets a fresh worker, which is closed afterwards: that gives its WebAssembly memory back (phones).
// A spare worker is started ahead so the next file does not wait for LibreDWG to start. Node reads directly, or in a
// worker_threads worker with LAPIZ_READ_WORKER=1 (tests of the worker path).
const nodeEnv = (k) => (isNode && typeof process !== 'undefined' && process.env ? process.env[k] : undefined);
let spare = null; // Promise<reader | null>
let workerBroken = false; // no worker could start here: read on this thread
let readSeq = 0;
async function wasmDirNode() {
  const path = await nodeImport('path'); const url = await nodeImport('url');
  return path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../node_modules/@mlightcad/libredwg-web/wasm/') + '/';
}
async function mainThreadLibrary() {
  if (!getLibrary()) useLibrary(isNode ? await LibreDwg.create(await wasmDirNode()) : await createLibreDwg(assetBase));
  return getLibrary();
}
function wantWorker() { return !workerBroken && (isNode ? nodeEnv('LAPIZ_READ_WORKER') === '1' : typeof Worker !== 'undefined'); }
// A started worker with LibreDWG ready, or null.
async function startWorker() {
  if (!wantWorker()) return null;
  let w, node = false, where;
  try {
    if (isNode) {
      const { Worker: NW } = await nodeImport('worker_threads');
      w = new NW(new URL('./core/' + 'readWorker.js', import.meta.url)); node = true;
      where = { wasmDir: await wasmDirNode() };
    } else {
      w = new Worker(new URL('./core/readWorker.js', import.meta.url), { type: 'module' });
      where = { assetBase: new URL(assetBase, globalThis.location && globalThis.location.href).href };
    }
  } catch (e) { workerBroken = true; return null; }
  const r = { w, node, where, jobs: new Map(), dead: false };
  const fail = (msg) => {
    if (r.dead) return;
    r.dead = true;
    for (const j of r.jobs.values()) j.fail(msg);
    r.jobs.clear();
    if (r.onReady) r.onReady(false);
  };
  const onMsg = (m) => {
    if (!m) return;
    if (m.type === 'ready' || m.type === 'initError') { if (r.onReady) r.onReady(m.type === 'ready'); return; }
    const j = r.jobs.get(m.id);
    if (j) j.on(m);
  };
  if (node) { w.on('message', onMsg); w.on('error', (e) => fail(String((e && e.message) || e))); w.on('exit', () => fail('worker stopped')); }
  else {
    w.onmessage = (ev) => onMsg(ev.data);
    w.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); fail((ev && ev.message) || 'worker failed'); };
    w.onmessageerror = () => fail('message could not be read');
  }
  const ok = await new Promise((resolve) => { r.onReady = resolve; w.postMessage({ type: 'init', ...where }); });
  r.onReady = null;
  if (!ok) { try { w.terminate(); } catch (e) { /* ignore */ } r.dead = true; workerBroken = true; return null; }
  return r;
}
function spareWorker() { if (!spare) spare = startWorker().catch(() => null); return spare; }
function closeWorker(r) {
  if (!r || r.dead) return;
  r.dead = true;
  for (const j of r.jobs.values()) j.fail('worker closed');
  r.jobs.clear();
  try { r.w.terminate(); } catch (e) { /* ignore */ }
}
// One read in the worker. onStep(step): 'decode', 'objects', 'send' (see readWorker.js).
function workerRead(r, bytes, fileName, onStep) {
  return new Promise((resolve, reject) => {
    const id = ++readSeq;
    const ents = [];
    const job = {
      on: (m) => {
        if (m.type === 'step') { if (onStep) onStep(m.step); }
        else if (m.type === 'part') { for (const e of m.ents) { if (e && e.__olePre !== undefined) restoreOle(e); ents.push(e); } }
        else if (m.type === 'done') { r.jobs.delete(id); try { resolve({ db: unpackDb(m.packed, ents), extra: m.extra, isDxf: m.isDxf, counts: m.counts, code: m.code, owned: m.owned, ole: m.ole }); } catch (e) { reject(e); } }
        else if (m.type === 'error') {
          r.jobs.delete(id);
          if (m.noLib || m.transfer) { reject(Object.assign(new Error(m.message), { noWorker: true })); return; }
          const err = m.kind === 'memory' ? Object.assign(new Error(MEMORY_MESSAGE), { kind: 'memory' }) : new Error(m.message);
          reject(err);
        }
      },
      // the worker itself stopped: out of memory is the usual cause during a read
      fail: (msg) => reject(/memory|allocation|OOM/i.test(String(msg)) ? Object.assign(new Error(MEMORY_MESSAGE), { kind: 'memory' }) : Object.assign(new Error(String(msg)), { noWorker: true })),
    };
    r.jobs.set(id, job);
    const copy = Uint8Array.prototype.slice.call(bytes); // a real copy (a node Buffer's slice() is a view), sent to the worker
    try { r.w.postMessage({ type: 'read', id, bytes: copy.buffer, fileName, ...r.where }, [copy.buffer]); } catch (e) { r.jobs.delete(id); reject(Object.assign(e, { noWorker: true })); }
  });
}
function restoreOle(e) {
  try { Object.defineProperty(e, '__ole', { value: e.__olePre, enumerable: false, configurable: true }); } catch (er) { /* decoded again on demand */ }
  delete e.__olePre;
}
// Reader for one opened file and its siblings: read(bytes, name, onStep) -> readDb result; close() when done.
async function openReader() {
  let r = null;
  if (wantWorker()) { const p = spareWorker(); spare = null; r = await p; } // this open's own worker (two opens never share one)
  return {
    async read(bytes, fileName, onStep) {
      if (r && !r.dead) {
        try { return await workerRead(r, bytes, fileName, onStep); } catch (e) {
          if (!e.noWorker) throw e;
          console.warn('Reading on the page instead of the worker:', e.message);
          closeWorker(r); r = null;
        }
      }
      await mainThreadLibrary();
      if (onStep) onStep('decode');
      return readDb(bytes, fileName);
    },
    close() {
      closeWorker(r); r = null;
      if (!isNode && wantWorker()) setTimeout(spareWorker, 300); // ready for the next file
    },
  };
}

// ---------- progress and time slices ----------
// onProgress({ phase, fraction, message }): phase 'start', 'read', 'convert', 'build', 'compile', 'draw', 'done'
// (exports: 'export', 'done'); fraction 0..1 of the whole job, never going back; message: short plain English.
// String(p) is the message.
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
function progressOf(cb) {
  let last = 0, phase = 'start', message = '', timer = null, lastAt = 0;
  const emit = (ph, f, msg) => {
    if (ph) phase = ph;
    if (msg) message = msg;
    if (f > last) last = Math.min(1, f);
    lastAt = now();
    if (!cb) return;
    const p = { phase, fraction: last, message, toString() { return this.message; } };
    try { cb(p); } catch (e) { /* the page's handler failed: keep going */ }
  };
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  return {
    emit,
    get fraction() { return last; },
    // while the page waits (worker, conversion): move from `from` towards `to` (never reaching it), ms = expected time
    creep(ph, from, to, ms, msg) {
      stop();
      const t0 = now();
      emit(ph, from, msg);
      if (!cb) return;
      timer = setInterval(() => emit(ph, from + (to - from) * (1 - Math.exp(-(now() - t0) / Math.max(200, ms))), null), 250);
    },
    stop,
    // during time slices: report at least every 250 ms
    tick(ph, f, msg) { if (now() - lastAt >= 250) emit(ph, f, msg); },
  };
}
// Give the thread back to the page (input, animation frames, painting), then continue.
const nextTask = (() => {
  if (isNode) return () => new Promise((r) => setImmediate(r));
  if (typeof scheduler !== 'undefined' && scheduler && typeof scheduler.yield === 'function') return () => scheduler.yield();
  if (typeof MessageChannel === 'undefined') return () => new Promise((r) => setTimeout(r, 0));
  const ch = new MessageChannel(), q = [];
  ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); };
  return () => new Promise((r) => { q.push(r); ch.port2.postMessage(0); });
})();
const SLICE_MS = 10;
// slice.due(): time to give the thread back. Long loops yield then; pause() gives it back and starts a new slice.
function slicer(onPause, ms = SLICE_MS) {
  let t = now();
  const s = {
    cancelled: false,
    due: () => now() - t >= ms,
    async pause(frac) { if (onPause) onPause(frac); await nextTask(); t = now(); },
  };
  return s;
}
// Runs a generator (scene.js / render.js sliced steps) to the end, pausing where it yields; its return value.
async function runSliced(gen, s, isCancelled) {
  let r;
  while (!(r = gen.next()).done) {
    await s.pause(r.value);
    if (isCancelled && isCancelled()) { try { gen.return(); } catch (e) { /* ignore */ } return { cancelled: true }; }
  }
  return { value: r.value };
}
// True when sliced drawing is used: browsers, or node tests with o.async / LAPIZ_ASYNC=1.
function sliced(o) { return o && o.async != null ? !!o.async : (!isNode || nodeEnv('LAPIZ_ASYNC') === '1'); }


// ---------- fallback for DWG files LibreDWG cannot read (some AutoCAD 2007 files read as 0 objects) ----------
// Rule: a DWG file (never DXF) whose header is a version acad-ts reads (AC1009 to AC1032) is converted with acad-ts
// only when the direct LibreDWG read failed: it threw, it returned 0 objects, or it found no drawable entity at all
// (only BLOCK / ENDBLK / SEQEND markers, i.e. model space, every layout and every block definition empty).
// A drawing with even one line, text or block reference anywhere is never converted, so every file LibreDWG reads
// keeps the direct path. The converted read is used only if it has more drawable entities than the direct read.
const DWG_VERSION_NAMES = {
  AC1009: 'AutoCAD R12', AC1012: 'AutoCAD R13', AC1014: 'AutoCAD R14', AC1015: 'AutoCAD 2000', AC1018: 'AutoCAD 2004',
  AC1021: 'AutoCAD 2007', AC1024: 'AutoCAD 2010', AC1027: 'AutoCAD 2013', AC1032: 'AutoCAD 2018',
};
function dwgVersion(bytes) {
  if (!bytes || bytes.length < 6) return null;
  const v = String.fromCharCode(...bytes.subarray(0, 6));
  return DWG_VERSION_NAMES[v] ? v : null;
}
// A drawing that opens but is likely incomplete: LibreDWG error codes of 128 and above (classes, sections or pages not
// found, internal error, invalid file, read error), or fewer than 90% of the entities its blocks list could be read
// (only measurable for AutoCAD 2004 and later; found 0 means the walk does not work for this file).
function looksDamaged(read) {
  if (!read) return false;
  if ((read.code | 0) >= 128) return true;
  const o = read.owned;
  return !!o && o.listed > 0 && o.found > 0 && o.found < o.listed * 0.9;
}
function needsConversion(direct, version) {
  if (!version) return false;
  if (!direct) return true; // direct read threw
  if (direct.isDxf || !direct.counts) return false;
  return direct.counts.objects === 0 || direct.counts.drawable === 0;
}

// Runs acad-ts: in a module Web Worker in the browser (the page stays responsive), directly in node.
// The file's ArrayBuffer is transferred to the worker, not copied; the converted file is transferred back.
async function runAcadTs(bytes) {
  const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  let buffer = whole ? bytes.buffer : bytes.slice().buffer;
  if (!isNode && typeof Worker !== 'undefined') {
    let worker = null;
    try { worker = new Worker(new URL('./convert/acadts.worker.js', import.meta.url), { type: 'module' }); } catch (e) { worker = null; }
    if (worker) {
      const res = await new Promise((resolve) => {
        let started = false;
        worker.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); resolve(started ? { type: 'error', message: (ev && ev.message) || 'conversion failed', buffer: null } : { type: 'noworker' }); };
        worker.onmessage = (ev) => {
          const m = ev.data || {};
          if (m.type === 'ready') { started = true; worker.postMessage({ buffer }, [buffer]); }
          else resolve(m);
        };
      });
      worker.terminate();
      if (res.type === 'done') return res;
      if (res.type === 'error') throw new Error(res.message);
      // the worker could not start (old browser): convert on this thread below
    }
  }
  const m = await import('./convert/acadts.js');
  return m.convertDwg(buffer);
}

// reader: openReader(); prog: progressOf (fractions 0.02 to 0.76 of the open are reading).
async function readWithFallback(bytes, fileName, opts, reader, prog) {
  const mb = bytes.length / 1048576;
  const steps = (lo) => (step) => {
    if (step === 'decode') prog.creep('read', lo, lo + (0.62 - lo) * 0.97, 600 + mb * 2500, 'Reading the drawing file');
    else if (step === 'objects') prog.creep('read', Math.max(prog.fraction, 0.62), 0.72, 300 + mb * 400, 'Reading the drawing objects');
    else if (step === 'send') prog.creep('read', Math.max(prog.fraction, 0.72), 0.76, 200 + mb * 150, 'Reading the drawing objects');
  };
  let direct = null, directError = null;
  try { direct = await reader.read(bytes, fileName, steps(0.02)); } catch (e) { directError = e; }
  prog.stop();
  if (directError && directError.kind === 'memory') throw directError; // converting would need even more memory
  const version = direct && direct.isDxf ? null : dwgVersion(bytes);
  // opts.forceConversion (tests only): convert even a file LibreDWG reads, to measure what the round trip loses
  const force = !!opts.forceConversion && !!version;
  if (!force && !needsConversion(direct, version)) {
    if (direct) return direct;
    throw directError;
  }
  const label = DWG_VERSION_NAMES[version];
  const f0 = prog.fraction;
  prog.creep('convert', f0, f0 + (0.62 - f0) * 0.8, 1500 + mb * 3000, `Converting an ${label} file`);
  const t0 = Date.now();
  let res = null, convError = null;
  try { res = await runAcadTs(bytes); } catch (e) { convError = e; }
  prog.stop();
  let conv = null;
  if (res && res.bytes) {
    try {
      conv = await reader.read(res.bytes, 'converted.dwg', (step) => {
        if (step === 'decode') prog.creep('read', prog.fraction, 0.66, 600 + mb * 1500, 'Opening the converted drawing');
        else steps(prog.fraction)(step);
      });
    } catch (e) { convError = e; }
    prog.stop();
  }
  const before = direct && direct.counts && !force ? direct.counts.drawable : 0;
  if (!conv || !conv.counts || conv.counts.drawable <= before) {
    if (convError) console.warn('Conversion fallback failed:', convError);
    if (direct) return direct;
    throw directError;
  }
  const fixed = repairConvertedDb(conv.db, res.repair);
  conv.converted = {
    from: version, to: res.version, ms: Date.now() - t0, readMs: Math.round(res.readMs), writeMs: Math.round(res.writeMs),
    directObjects: direct && direct.counts ? direct.counts.objects : -1, objects: conv.counts.objects, drawable: conv.counts.drawable, fixed,
  };
  conv.convertedLabel = label;
  return conv;
}

// File name of an xref path or of a dropped file, without folder and .dwg/.dxf, lower case.
function xrefFileKey(p) { return String(p || '').split(/[\\/]/).pop().replace(/\.(dwg|dxf)$/i, '').trim().toLowerCase(); }
// Bind external references (xrefs) from sibling files dropped together, like AutoCAD does when the files are present.
// read(bytes, name) -> { db } reads a sibling file (the open's reader).
async function bindXrefs(db, siblings, read, depth = 0) {
  const bound = [];
  if (!siblings || !siblings.length || depth > 3) return bound;
  const byName = new Map(siblings.map(f => [xrefFileKey(f.name), f]));
  const xrefBlocks = db.tables.BLOCK_RECORD.entries.filter(b => (b.flags & 4) || (b.flags & 8));
  for (const xb of xrefBlocks) {
    // AutoCAD finds the file by the xref path's file name (any folder), then by the xref name
    const f = (xb.xrefPath && byName.get(xrefFileKey(xb.xrefPath))) || byName.get(String(xb.name).toLowerCase());
    if (!f) continue;
    let sub;
    try { sub = (await read(new Uint8Array(f.bytes), f.name)).db; } catch (e) { continue; }
    await bindXrefs(sub, siblings.filter(x => x !== f), read, depth + 1);
    const pre = xb.name + '|';
    const rn = (n) => n && !/^\*model_space$|^\*paper_space/i.test(n) ? pre + n : n;
    const layerMap = new Map();
    for (const l of sub.tables.LAYER.entries) {
      const nn = l.name === '0' ? '0' : pre + l.name;
      layerMap.set(l.name, nn);
      if (l.name !== '0' && !db.tables.LAYER.entries.some(x => x.name === nn)) db.tables.LAYER.entries.push({ ...l, name: nn, handle: 'X' + depth + '_' + l.handle });
    }
    for (const t of ['LTYPE', 'STYLE', 'DIMSTYLE']) {
      for (const e of (sub.tables[t] && sub.tables[t].entries) || []) if (!db.tables[t].entries.some(x => String(x.name).toLowerCase() === String(e.name).toLowerCase())) db.tables[t].entries.push(e);
    }
    const fix = (e) => {
      const c = { ...e, layer: layerMap.get(e.layer) || e.layer };
      if (c.type === 'INSERT' || c.type === 'DIMENSION') c.name = rn(c.name);
      if (c.attribs) c.attribs = c.attribs.map(fix);
      return c;
    };
    const subBlocks = sub.tables.BLOCK_RECORD.entries;
    const ms = subBlocks.find(b => /^\*model_space$/i.test(b.name));
    const own = new Map();
    for (const e of sub.entities) { const k = String(e.ownerBlockRecordSoftId).toUpperCase(); if (!own.has(k)) own.set(k, []); own.get(k).push(e); }
    const entsOf = (b) => { const set = new Set((b.entities || []).map(e => e.handle)); return (b.entities || []).concat((own.get(String(b.handle).toUpperCase()) || []).filter(e => !set.has(e.handle))); };
    for (const b of subBlocks) {
      if (b === ms || /^\*paper_space/i.test(b.name)) continue;
      const nn = rn(b.name);
      if (db.tables.BLOCK_RECORD.entries.some(x => x.name === nn)) continue;
      db.tables.BLOCK_RECORD.entries.push({ ...b, name: nn, handle: 'X' + depth + '_' + xb.name + '_' + b.handle, entities: entsOf(b).map(fix) });
    }
    xb.entities = ms ? entsOf(ms).map(fix) : [];
    xb.flags &= ~12;
    if (!bound.includes(f.name)) bound.push(f.name);
  }
  return bound;
}

// opts.onProgress(p): progress for the page, p = { phase, fraction, message } (see progressOf); String(p) = message.
// In the browser the file is read in a worker and the work on the page runs in time slices of about 10 ms.
// Note: when a file has to be converted, its ArrayBuffer is transferred to a worker, so pass a copy if you need
// the bytes afterwards.
export async function openDrawing(buffer, fileName = 'drawing.dwg', opts = {}) {
  const prog = progressOf(opts.onProgress);
  prog.emit('start', 0, 'Starting');
  if (!fonts) await initEngine();
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const reader = await openReader();
  let read, boundXrefs = [];
  try {
    read = await readWithFallback(bytes, fileName, opts, reader, prog);
    if (opts.siblings && opts.siblings.length) {
      try {
        boundXrefs = await bindXrefs(read.db, opts.siblings, (b, n) => { prog.emit('read', prog.fraction, 'Reading the linked file ' + n); return reader.read(b, n); });
      } catch (e) { /* ignore */ }
    }
  } finally { prog.stop(); reader.close(); }
  const { db, extra } = read;
  // the page's share of the work, in time slices (browser); progress at least every 250 ms
  let phase = 'build', msg = '', lo = 0.78, hi = 0.82;
  const s = slicer((f) => prog.tick(phase, lo + (hi - lo) * (typeof f === 'number' ? f : 0), msg), sliced(opts) ? SLICE_MS : Infinity);
  const step = async () => { if (s.due()) await s.pause(); };
  msg = `Building ${countEntities(db).toLocaleString('en-US')} objects`;
  prog.emit(phase, lo, msg);
  await step();
  const warnings = [];
  extra.onWarn = (w) => { if (warnings.length < 200) warnings.push(w); };
  let missingImages = 0;
  extra.onMissingImage = () => { missingImages++; };
  // fonts for every string in the drawing
  const strings = [];
  collectStrings(db, strings);
  await step();
  try { strings.push(...prepareOleFrames(db).strings); } catch (e) { /* not drawn, counted in the notes */ }
  await step();
  await fonts.ensureFor(strings);
  await fonts.ensureKeys(baseFontKeys(db, strings));
  if (!isNode) await registerBrowserFonts(); else await registerNodeFonts();
  await step();
  const drawing = buildDrawing(db, fonts, extra);
  await step();
  const vsName = (h) => extra.visualStyles.get(String(h).toUpperCase()) || null;
  const sheets = buildSheets(drawing, { visualStyleName: vsName });
  // compile the model (every sheet needs it), in slices
  phase = 'compile'; msg = 'Preparing the drawing'; lo = 0.82; hi = 0.94;
  prog.emit(phase, lo, msg);
  const model = sheets.find(x => x.kind === 'model');
  if (model && model.getPrimsG) await runSliced(model.getPrimsG(s), s);
  await step();
  const has3D = hasSolids(db, sheets);
  const doc = {
    name: fileName.replace(/\.(dwg|dxf)$/i, ''), fileName, drawing, sheetsRaw: sheets,
    sheets: sheets.map((s, i) => ({ index: i, name: s.name, kind: s.kind })),
    has3D, warnings, geomCache: new Map(),
    get missingImages() { return missingImages; },
  };
  // The sheet AutoCAD shows when the file is opened: the current layout tab (TILEMODE 0, the layout on *Paper_Space)
  // or the Model tab (TILEMODE 1).
  try {
    const H = drawing.header || {}, BR = drawing.blocksByHandle;
    let act = sheets.findIndex(s => s.kind === 'model');
    if (H.TILEMODE === 0) {
      const k = sheets.findIndex(s => s.kind === 'layout' && s.layout && BR && /^\*paper_space$/i.test((BR.get(String(s.layout.paperSpaceTableId).toUpperCase()) || {}).name || ''));
      if (k >= 0) act = k;
    }
    doc.activeSheet = act >= 0 ? act : 0;
  } catch (e) { doc.activeSheet = 0; }
  phase = 'draw'; msg = 'Drawing the sheet'; lo = 0.95; hi = 0.99;
  prog.emit(phase, lo, msg);
  await step();
  // sizes
  for (const s of doc.sheets) {
    const g = geometry(doc, s.index, 'auto');
    s.widthMM = g.widthMM; s.heightMM = g.heightMM;
    await step();
  }
  const xrefBlocks = db.tables.BLOCK_RECORD.entries.filter(b => (b.flags & 4) || (b.flags & 8));
  const xrefs = xrefBlocks.map(b => b.name);
  // name the files to look for (the xref path's file name with its extension), not the xref names
  const xrefFiles = [...new Set(xrefBlocks.map(b => { const n = (b.xrefPath && String(b.xrefPath).split(/[\\/]/).pop().trim()) || String(b.name); return /\.(dwg|dxf)$/i.test(n) ? n : n + '.dwg'; }))];
  if (boundXrefs.length) warnings.unshift(`Added ${boundXrefs.length} linked ${boundXrefs.length === 1 ? 'file' : 'files'} that you opened together with this drawing: ${boundXrefs.join(', ')}.`);
  if (xrefs.length) {
    const k = xrefFiles.length, one = k === 1;
    const list = xrefFiles.slice(0, 8).join(', ') + (k > 8 ? ` and ${k - 8} more` : '');
    warnings.unshift(`Part of this drawing is stored in ${k} other ${one ? 'file that was' : 'files that were'} not included: ${list}. Walls and other parts drawn in ${one ? 'that file are' : 'those files are'} missing. Ask the sender for ${one ? 'this file, then drop it' : 'these files, then drop them'} here together with this drawing.`);
  }
  doc.xrefs = xrefs;
  doc.units = unitsOf(drawing.header); // INSUNITS: { code, name, toMeters, label }
  doc.missingXrefFiles = xrefFiles; // file names the UI can match against files dropped later
  // content that cannot be shown, one line per kind; then the print colour table note
  let skipped = null;
  try { skipped = countSkipped(drawing, sheets, extra.raw); } catch (e) { skipped = null; }
  if (skipped) { skipped.image = Math.max(skipped.image, missingImages); warnings.push(...skippedNotes(skipped)); }
  else if (missingImages) warnings.unshift(`${missingImages} attached image(s) are stored outside the DWG file and are shown as frames.`);
  try { const n = plotStyleNote(sheets, !!doc.customCtb, (nm) => !!(ctbMod && ctbMod.standardCtb && ctbMod.standardCtb(nm))); if (n) warnings.push(n); } catch (e) { /* ignore */ }
  doc.plotStyleOf = namedStyleResolver(extra.raw);
  if (read.converted) {
    doc.converted = read.converted;
    warnings.unshift(`This ${read.convertedLabel} file was converted inside your browser so it could be shown. Nothing was uploaded.`);
  } else if (looksDamaged(read) && (db.entities.length || db.tables.BLOCK_RECORD.entries.some(b => (b.entities || []).length))) {
    // (a file with nothing readable at all gets the page's "Nothing could be read" note instead)
    doc.damaged = true;
    warnings.unshift('This file looks damaged, part of the drawing may be missing.');
  }
  prog.emit('done', 1, 'Done');
  return doc;
}

// Base fonts (bold, serif, mono) the drawing's text uses, chosen exactly as scene.js does (fonts.pick for every text
// style and every MTEXT inline font change), so only fonts a drawing needs are downloaded.
function baseFontKeys(db, strings) {
  const keys = new Set(['sans', fonts.pick('txt', false)]);
  for (const st of (db.tables.STYLE && db.tables.STYLE.entries) || []) keys.add(fonts.pick(st.font || st.extendedFont, false));
  for (const s of strings) {
    if (typeof s !== 'string' || !/\\[fF]/.test(s)) continue;
    try { for (const para of parseMText(s)) for (const it of para.items) if (it.font) keys.add(fonts.pick(it.font, it.bold)); } catch (e) { /* ignore */ }
  }
  return [...keys];
}
// Entities in the drawing (model space, layouts and block definitions), each counted once.
function countEntities(db) {
  const seen = new Set(db.entities);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) seen.add(e);
  return seen.size;
}
function collectStrings(db, out) {
  const visit = (e) => {
    if (typeof e.text === 'string') out.push(e.text);
    else if (e.text && typeof e.text.text === 'string') out.push(e.text.text);
    if (e.textContent) out.push(e.textContent);
    if (e.mtext && e.mtext.text) out.push(e.mtext.text);
    if (e.attribs) e.attribs.forEach(visit);
    if (e.tag) out.push(e.tag);
  };
  for (const e of db.entities) visit(e);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) visit(e);
}
function hasSolids(db, sheets) {
  const is3d = (e) => e.sabBytes || e.data && typeof e.data === 'string' && (e.type === '3DSOLID' || e.type === 'BODY' || /SURFACE/.test(e.type));
  if (db.entities.some(is3d)) return true;
  for (const b of db.tables.BLOCK_RECORD.entries) if ((b.entities || []).some(is3d)) return true;
  // models made of faces (3DFACE, POLYFACE, polygon mesh, MESH) in model space
  const ms = sheets && sheets.find(s => s.kind === 'model');
  return ms ? faceModelStats(ms.getPrims(), ms.view && ms.view.dir).is3D : false;
}

// Is the set of face prims a real 3D model? 2D plans also contain faces: single face polyfaces and 3DFACEs
// used as fills, all lying flat (parallel to the XY plane), and some carry 3D blocks (trees made of faces)
// among thousands of 2D entities. A model needs faces that stand out of the XY plane (normal more than
// 1 degree from the Z axis) covering at least 1% of the face area, a height (Z extent of the faces) of at
// least 1% of their plan size, and either a saved 3D view (not looking straight down) or faces making at
// least 3% of everything drawn in model space.
export function faceModelStats(prims, viewDir) {
  let faces = 0, tilted = 0, area = 0, tiltedArea = 0, facePrims = 0, drawn = 0;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const cosTilt = Math.cos(Math.PI / 180);
  for (const p of prims) {
    if (p.t !== 'xline') drawn++;
    if (p.t !== 'face') continue;
    facePrims++;
    for (const poly of p.faces || [p.pts]) {
      if (!poly || poly.length < 3) continue;
      const n = [0, 0, 0];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        n[0] += (a[1] - b[1]) * ((a[2] || 0) + (b[2] || 0)); n[1] += ((a[2] || 0) - (b[2] || 0)) * (a[0] + b[0]); n[2] += (a[0] - b[0]) * (a[1] + b[1]);
      }
      const A = Math.hypot(n[0], n[1], n[2]) / 2;
      if (!(A > 0) || !isFinite(A)) continue;
      faces++; area += A;
      for (const q of poly) for (let k = 0; k < 3; k++) { const v = q[k] || 0; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
      if (Math.abs(n[2]) < cosTilt * 2 * A) { tilted++; tiltedArea += A; }
    }
  }
  const size = faces ? Math.hypot(mx[0] - mn[0], mx[1] - mn[1]) : 0, height = faces ? mx[2] - mn[2] : 0;
  const d = viewDir || [0, 0, 1];
  const view3D = Math.hypot(d[0], d[1]) > 1e-6 * Math.abs(d[2]) || d[2] < 0;
  const share = drawn ? facePrims / drawn : 0;
  const is3D = tilted > 0 && tiltedArea >= 0.01 * area && height > 0 && height >= 0.01 * size && (view3D || share >= 0.03);
  return { faces, tilted, area, tiltedArea, height, size, share, view3D, is3D };
}

// Page setup of a sheet: "Plot with plot styles" (flag 32) and "Plot object lineweights" (flag 128; always on with
// plot styles). Files without plot settings plot with both, as new AutoCAD layouts do.
function plotFlags(sheet) {
  const ps = sheet.layout && sheet.layout.plotSettings;
  const f = ps && typeof ps.layoutFlag === 'number' ? ps.layoutFlag : null;
  return { styles: f == null || !!(f & 32), lineweights: f == null || !!(f & 160) };
}
// Plot style table of a sheet ("As set for printing"), also used for its lineweights in the other colour modes.
function ctbFor(doc, sheet, colorMode) {
  if (!ctbMod || !plotFlags(sheet).styles) return null;
  const name = String(sheet.ctb || '').toLowerCase();
  if (doc.customCtb) return doc.customCtb;
  try { return ctbMod.standardCtb ? ctbMod.standardCtb(name, doc.plotStyleOf) : null; } catch (e) { return null; }
}
// Named plot styles (.stb): style of a primitive from the layer it is drawn on, or the object's own setting.
// ByBlock takes the style of the block reference's layer.
function namedStyleResolver(raw) {
  if (!raw || !raw.layerStyles) return null;
  const L = raw.layerStyles, E = raw.entityStyles || {};
  return (p) => {
    const ls = p.layers || [];
    const own = p.handle != null ? E[String(p.handle).toUpperCase()] : null;
    if (own === '*byblock') return (ls.length > 1 && L[ls[ls.length - 2]]) || 'normal';
    if (own) return own;
    return L[ls.length ? ls[ls.length - 1] : '0'] || 'normal';
  };
}
function plotColorFn() { return ctbMod && ctbMod.plotColor ? ctbMod.plotColor : plotColorFallback; }

function geometry(doc, idx, modelPaper) {
  const key = idx + '|' + modelPaper;
  let g = doc.geomCache.get(key);
  if (!g) { g = sheetGeometry(doc.drawing, doc.sheetsRaw[idx], { modelPaper }); doc.geomCache.set(key, g); }
  return g;
}

function renderOpts(doc, idx, o = {}) {
  const sheet = doc.sheetsRaw[idx];
  const colorMode = o.colorMode || 'auto';
  const ctb = ctbFor(doc, sheet, colorMode);
  return {
    colorMode: colorMode === 'auto' && !ctb ? 'color' : colorMode,
    ctb,
    plotColor: plotColorFn(),
    plotLineweight: ctbMod && ctbMod.plotLineweight ? ctbMod.plotLineweight : null,
    plotLineweights: plotFlags(sheet).lineweights,
    plotFillStyle: ctbMod && ctbMod.plotFillStyle ? ctbMod.plotFillStyle : null,
    geometry: geometry(doc, idx, o.modelPaper || doc.modelPaper || 'auto'),
    warn: (w) => doc.warnings.length < 200 && doc.warnings.push(w),
    screenLw: screenLwOf(doc, idx, o),
  };
}
// On-screen viewer only (o.screenLw = { fitPxPerMM } from src/ui/viewer.js; exports never pass it): on the Model sheet
// lineweights show as AutoCAD's Model tab shows them, not as plotted, so zooming in never turns lines into bars.
// LWDISPLAY 0: every line 1 device pixel. LWDISPLAY 1: a line keeps the pixel width it has at the fit zoom (narrower
// when zoomed out), at least 1 device pixel. Layout sheets keep the paper widths (as AutoCAD shows them).
function screenLwOf(doc, idx, o) {
  const s = o && o.screenLw;
  if (!s || !(s.fitPxPerMM > 0) || !(o.pxPerMM > 0) || doc.sheetsRaw[idx].kind !== 'model') return null;
  const H = doc.drawing.header || {};
  return { pxPerMM: o.pxPerMM, fitPxPerMM: s.fitPxPerMM, display: H.LWDISPLAY === 1 || H.LWDISPLAY === true };
}

export function sheetSize(doc, idx, modelPaper = 'auto') { const g = geometry(doc, idx, modelPaper); return [g.widthMM, g.heightMM]; }

export function setModelPaper(doc, paper) {
  doc.modelPaper = paper || 'auto';
  for (const s of doc.sheets) { const g = geometry(doc, s.index, doc.modelPaper); s.widthMM = g.widthMM; s.heightMM = g.heightMM; }
}

// UI contract: pxPerMM, offsetX/offsetY = device pixel position of the sheet's top-left corner (y down).
// The canvas is not cleared (the viewer paints the paper).
// In the browser (and with o.async in node) this returns a Promise and draws in time slices of about 10 ms, so the page
// keeps answering; the drawing is exactly the same as drawn in one go. o.onProgress({ phase: 'draw', fraction,
// message }) is optional. A new render on the same canvas stops an unfinished one; reset the canvas (set its width)
// before each render, as the viewer does.
export function renderSheetToCanvas(doc, idx, canvas, o = {}) {
  if (sliced(o)) return renderSheetToCanvasSliced(doc, idx, canvas, o);
  const ctx = canvas.getContext('2d');
  ctx.save();
  const dev = canvasDevice(ctx, o);
  try { const t = drawTarget(doc, idx, { modelPaper: doc.modelPaper, ...o }); renderSheet(t.drawing, t.sheet, dev, t.opts); }
  finally { ctx.restore(); }
}
function canvasDevice(ctx, o) {
  const dev = new CanvasDevice(ctx, { pxPerMM: o.pxPerMM || 2, topLeftPx: [o.offsetX || 0, o.offsetY || 0], background: null });
  dev.makeCanvas = (w, h) => {
    if (isNode) return nodeCanvas.createCanvas(w, h);
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  };
  return dev;
}
const canvasJobs = new WeakMap(); // canvas -> unfinished sliced render { cancelled, finished, depth }
async function renderSheetToCanvasSliced(doc, idx, canvas, o) {
  const ctx = canvas.getContext('2d');
  const prev = canvasJobs.get(canvas);
  if (prev && !prev.finished) {
    // stop it and drop what it left on the canvas's state stack (nothing to drop when the canvas was reset)
    prev.cancelled = true;
    for (let i = 0; i <= prev.depth; i++) ctx.restore();
  }
  const job = { cancelled: false, finished: false, depth: 0 };
  canvasJobs.set(canvas, job);
  const prog = o.onProgress ? progressOf(o.onProgress) : null;
  if (prog) prog.emit('draw', 0, 'Drawing the sheet');
  // layers switched on or off: the whole drawing is compiled once more (tagged), in slices
  const view = viewFor(doc, o);
  if (view && doc.sheetsRaw[idx].kind === 'model') {
    const s0 = slicer(null);
    const r0 = await runSliced(view.modelPrimsG(s0), s0, () => job.cancelled || canvas.width === 0);
    if (r0.cancelled || job.cancelled) return false;
  }
  ctx.save();
  const dev = canvasDevice(ctx, o);
  const save = dev.save, restore = dev.restore;
  dev.save = function () { job.depth++; return save.call(this); };
  dev.restore = function () { job.depth--; return restore.call(this); };
  const s = slicer(prog ? (f) => prog.tick('draw', typeof f === 'number' ? f * 0.99 : prog.fraction, null) : null);
  const t = drawTarget(doc, idx, { modelPaper: doc.modelPaper, ...o });
  const gen = renderSheetSliced(t.drawing, t.sheet, dev, t.opts, s);
  let r;
  try { r = await runSliced(gen, s, () => job.cancelled || canvas.width === 0); }
  catch (e) { if (!job.cancelled) { job.finished = true; ctx.restore(); } throw e; }
  if (r.cancelled || job.cancelled) return false;
  job.finished = true;
  ctx.restore();
  if (prog) prog.emit('done', 1, 'Done');
  return true;
}

// ---------- PNG ----------
// One canvas can only be so big: iPhone and iPad Safari allow 4096 x 4096 pixels (16.7 million, WebKit bug 234321,
// raised only in 2024), desktop browsers more. A picture that does not fit is drawn in strips and tiles and written
// row by row with the project's own PNG encoder (src/util/png.js), so the whole picture is never in memory at once.
// out: largest picture made (bigger sheets are made at a lower DPI); canvas: largest single canvas;
// strip: bytes of one strip assembled from several tiles.
const IOS = !isNode && typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const PNG_LIMITS = isNode ? { outSide: 32000, outArea: 300e6, side: 16384, area: 140e6, strip: 256e6 }
  : IOS ? { outSide: 32000, outArea: 120e6, side: 4096, area: 4096 * 4096, strip: 48e6 }
    : { outSide: 32000, outArea: 300e6, side: 16384, area: 100e6, strip: 128e6 };
export const PNG_MEMORY_MESSAGE = 'There is not enough memory in this browser to make a picture this large. Choose a lower sharpness (DPI) and try again.';

function newCanvas(w, h) {
  if (isNode) return nodeCanvas.createCanvas(w, h);
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas'); c.width = w; c.height = h; return c;
}
function freeCanvas(c) { try { c.width = 0; c.height = 0; } catch (e) { /* ignore */ } }
function context2d(c) {
  const ctx = c && c.getContext('2d');
  if (!ctx) throw Object.assign(new Error(PNG_MEMORY_MESSAGE), { kind: 'memory' });
  return ctx;
}

// o.dpi (default 300). Returns the real DPI used (lower than asked when the sheet is too big for that DPI):
// node { bytes, dpi, width, height }; browser a Blob with .dpi, .width, .height. The file has a pHYs chunk.
// o.onProgress({ phase: 'export' | 'done', fraction, message }) is optional; in the browser the picture is drawn in
// time slices.
export async function exportPNG(doc, idx, o = {}) {
  const prog = progressOf(o.onProgress);
  // exports show the drawing as saved unless o.layerOverrides is given (the viewer's overrides are not used)
  o = { ...o, onProgress: null, prog, layerOverrides: o.layerOverrides || null, screenLw: null };
  prog.emit('export', 0, 'Making the picture');
  o.overlay = await overlayFor(doc, idx, o); // markups drawn on top (null: none, the picture is as before)
  const dpi = o.dpi || 300;
  const [w, h] = hasPrintOptions(o) ? exportSize(doc, idx, o) : sheetSize(doc, idx, o.modelPaper || doc.modelPaper || 'auto');
  const L = { ...PNG_LIMITS, ...(o.limits || {}) }; // o.limits: tests only
  let k = dpi / 25.4;
  if (w * k > L.outSide) k = L.outSide / w; if (h * k > L.outSide) k = L.outSide / h;
  if (w * h * k * k > L.outArea) k = Math.sqrt(L.outArea / (w * h));
  const W = Math.max(1, Math.round(w * k)), Hh = Math.max(1, Math.round(h * k));
  const realDpi = Math.round(k * 25.4);
  let bytes = null, parts = null;
  if (W <= L.side && Hh <= L.side && W * Hh <= L.area) {
    try { bytes = await pngOneCanvas(doc, idx, o, k, W, Hh); } catch (e) {
      // the browser refused one canvas this big: draw it in small tiles instead
      if (isNode) throw e;
      console.warn('PNG: one canvas failed, drawing in tiles', e);
      L.side = Math.min(L.side, 4096); L.area = Math.min(L.area, 4096 * 4096); L.strip = Math.min(L.strip, 48e6);
    }
  }
  if (!bytes) parts = await pngTiles(doc, idx, o, k, W, Hh, L);
  prog.emit('done', 1, 'Done');
  if (isNode) return { bytes: bytes || concatBytes(parts), dpi: realDpi, width: W, height: Hh };
  const blob = new Blob(parts || [bytes], { type: 'image/png' });
  try { blob.dpi = realDpi; blob.width = W; blob.height = Hh; } catch (e) { /* ignore */ }
  return blob;
}
async function pngOneCanvas(doc, idx, o, k, W, H) {
  const canvas = newCanvas(W, H);
  try {
    const c2 = context2d(canvas); c2.fillStyle = '#fff'; c2.fillRect(0, 0, W, H);
    const pr = o.prog ? (p) => o.prog.tick('export', p.fraction * 0.85, 'Making the picture') : null;
    await renderSheetToCanvas(doc, idx, canvas, { ...o, pxPerMM: k, offsetX: 0, offsetY: 0, onProgress: pr });
    if (o.overlay) drawOverlayCanvas(canvas, o.overlay, k, 0, 0);
    if (o.prog) o.prog.emit('export', 0.9, 'Saving the picture');
    let png;
    if (isNode) png = canvas.toBuffer('image/png');
    else {
      const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/png' }) : await new Promise(r => canvas.toBlob(r, 'image/png'));
      if (!blob || !blob.size) throw new Error('canvas gave no picture');
      png = await blob.arrayBuffer();
    }
    return pngWithDpi(new Uint8Array(png), k * 25.4);
  } finally { if (!isNode) freeCanvas(canvas); }
}
async function pngTiles(doc, idx, o, k, W, H, L) {
  for (let attempt = 0; ; attempt++) {
    try { return await pngTilesOnce(doc, idx, o, k, W, H, L); } catch (e) {
      const mem = e && (e.kind === 'memory' || e instanceof RangeError);
      if (!mem) throw e;
      if (attempt >= 2) throw Object.assign(new Error(PNG_MEMORY_MESSAGE), { kind: 'memory', cause: e });
      // smaller pieces use less memory at once
      L = { ...L, side: Math.max(1024, L.side >> 1), area: Math.max(1 << 20, L.area / 4), strip: Math.max(8e6, L.strip / 4) };
    }
  }
}
async function pngTilesOnce(doc, idx, o, k, W, H, L) {
  const cols = Math.ceil(W / L.side), tw = Math.ceil(W / cols);
  let sh = Math.min(H, L.side, Math.floor(L.area / tw));
  if (cols > 1) sh = Math.min(sh, Math.floor(L.strip / (W * 4)));
  sh = Math.max(1, sh);
  const enc = new PNGEncoder(W, H, { alpha: false, dpi: k * 25.4 });
  const tile = newCanvas(tw, sh);
  try {
    const ctx = context2d(tile);
    const strip = cols > 1 ? new Uint8Array(W * sh * 4) : null;
    for (let y0 = 0; y0 < H; y0 += sh) {
      const hh = Math.min(sh, H - y0);
      for (let c = 0; c < cols; c++) {
        const x0 = c * tw, ww = Math.min(tw, W - x0);
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, tw, sh);
        const done = (y0 / sh * cols + c) / (Math.ceil(H / sh) * cols);
        const pr = o.prog ? (p) => o.prog.tick('export', 0.95 * (done + p.fraction / (Math.ceil(H / sh) * cols)), 'Making the picture') : null;
        await renderSheetToCanvas(doc, idx, tile, { ...o, pxPerMM: k, offsetX: -x0, offsetY: -y0, onProgress: pr });
        if (o.overlay) drawOverlayCanvas(tile, o.overlay, k, -x0, -y0);
        const px = ctx.getImageData(0, 0, ww, hh).data;
        if (!strip) enc.addRows(px, hh, ww * 4);
        else for (let r = 0; r < hh; r++) strip.set(px.subarray(r * ww * 4, (r + 1) * ww * 4), (r * W + x0) * 4);
      }
      if (strip) enc.addRows(strip, hh, W * 4);
      await new Promise(r => setTimeout(r, 0)); // let the page update between strips
    }
    return enc.finish();
  } finally { freeCanvas(tile); }
}
function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let p = 0; for (const a of parts) { out.set(a, p); p += a.length; }
  return out;
}

export async function exportPDF(doc, o = {}) {
  const pdfLib = await import('pdf-lib');
  const { PDFDocument } = pdfLib;
  const fontkit = (await import('@pdf-lib/fontkit')).default;
  const { PdfDevice } = await import('./render/pdfDevice.js');
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(doc.name); pdf.setCreator('Lapiz File Converter'); pdf.setProducer('Lapiz File Converter');
  const dev = new PdfDevice(pdf, fonts);
  // default: every layout sheet, or the Model sheet when the drawing has no layouts (like AutoCAD "all layouts")
  let list = o.sheets && o.sheets.length ? o.sheets : doc.sheets.filter(s => s.kind === 'layout').map(s => s.index);
  if (!list.length) list = doc.sheets.map(s => s.index);
  // o.onProgress({ phase: 'export' | 'done', fraction, message }); in the browser the sheets are drawn in time slices
  const prog = progressOf(o.onProgress);
  o = { ...o, layerOverrides: o.layerOverrides || null };
  const view = viewFor(doc, o);
  const n = list.length;
  let at = 0;
  const s = slicer((f) => prog.tick('export', 0.05 + 0.85 * (at + (typeof f === 'number' ? f : 0)) / n, null), sliced(o) ? SLICE_MS : Infinity);
  prog.emit('export', 0, n > 1 ? `Making the PDF (${n} sheets)` : 'Making the PDF');
  // paper space of the exported sheets, compiled in slices (usedFontKeys needs it)
  for (const idx of list) {
    const sh = doc.sheetsRaw[idx];
    if (sh && sh.kind === 'layout' && !sh._paper && sh.getPaperPrimsG && sliced(o)) { const r = await runSliced(sh.getPaperPrimsG(s), s); if (!sh._paper) sh._paper = r.value; }
  }
  // markups drawn on top of sheets (o.overlays), and their fonts
  const overlays = new Map();
  for (const idx of list) { const ov = await overlayFor(doc, idx, o); if (ov) overlays.set(idx, ov); }
  // embed only the fonts the exported sheets use
  const fontKeys = view ? viewFontKeys(doc, view, list) : usedFontKeys(doc, list);
  if (dev.prepareFonts) await dev.prepareFonts(overlays.size ? [...new Set([...fontKeys, ...OVERLAY_FONTS])] : fontKeys);
  for (const idx of list) {
    if (overlays.has(idx)) overlayPdfPage(dev, overlays.get(idx), o, pdfLib);
    const t = drawTarget(doc, idx, o);
    if (sliced(o)) {
      prog.emit('export', 0.05 + 0.85 * at / n, n > 1 ? `Drawing sheet ${at + 1} of ${n}` : 'Drawing the sheet');
      const r = await runSliced(renderSheetSliced(t.drawing, t.sheet, dev, t.opts, s), s);
      await r.value;
      await s.pause();
    } else await renderSheet(t.drawing, t.sheet, dev, t.opts);
    at++;
  }
  prog.emit('export', 0.9, 'Saving the PDF');
  if (dev.finalize) await dev.finalize();
  const out = await pdf.save({ useObjectStreams: true });
  prog.emit('done', 1, 'Done');
  return out;
}
// ---------- markups over exported sheets ----------
// o.overlays = { [sheetIdx]: markupDoc } (src/render/markupDraw.js). A sheet without markups is drawn exactly as
// before. o.markupComments: also write the markups as PDF comments (annotations).
// With print options (o.scale, o.paper, o.window ...) the markups are printed where their part of the sheet is
// printed, at the same size relative to the drawing (ov.print: printInfo of the page).
const OVERLAY_FONTS = ['sans', 'sansBold'];
async function overlayFor(doc, idx, o) {
  const mk = o.overlays && o.overlays[idx];
  if (!mk) return null;
  const md = await import('./render/markupDraw.js');
  if (!md.hasMarkups(mk)) return null;
  await prepareMarkupFonts(mk.items.map(it => [it.text, it.author, it.label]).flat().filter(Boolean));
  return { md, mk, frame: markupFrame(doc, idx, o.modelPaper || doc.modelPaper || 'auto'), print: hasPrintOptions(o) ? printInfo(doc, idx, o) : null };
}
// A device for drawing sheet mm content on a printed page (page mm = k * sheet mm + offset): paths, line widths and
// text are moved and scaled before they reach the real device (so its clipping and culling stay right).
function printedDevice(dev, pr) {
  if (!pr) return dev;
  const k = pr.k, ox = pr.offset[0], oy = pr.offset[1];
  const map = (ops) => {
    const o = ops.slice();
    for (let i = 0; i < o.length;) {
      const n = o[i] === 0 || o[i] === 1 ? 1 : o[i] === 2 ? 3 : 0;
      for (let j = 0; j < n; j++) { o[i + 1 + 2 * j] = k * o[i + 1 + 2 * j] + ox; o[i + 2 + 2 * j] = k * o[i + 2 + 2 * j] + oy; }
      i += 1 + 2 * n;
    }
    return o;
  };
  return {
    save: () => dev.save && dev.save(),
    restore: () => dev.restore && dev.restore(),
    path: (ops, st) => dev.path(map(ops), st && st.lw != null ? { ...st, lw: st.lw * k } : st),
    text: (str, key, m, rgb, alpha) => dev.text(str, key, [k * m[0], k * m[1], k * m[2], k * m[3], k * m[4] + ox, k * m[5] + oy], rgb, alpha),
  };
}
// The markup document placed on the printed page (for PDF comments): items moved and scaled like the drawing.
function printedMarkupDoc(ov) {
  const pr = ov.print, k = pr.k, ox = pr.offset[0], oy = pr.offset[1], f = ov.frame;
  const items = ov.md.docItems(ov.mk, f).map(it => ov.md.scaleItem(it, (p) => [k * p[0] + ox, k * p[1] + oy], k));
  const frame = { w: f.w * k, h: f.h * k, s: f.s * k };
  return { mk: { ...ov.mk, frame, items }, frame };
}
// Sheet size (mm) and model scale (paper mm per drawing unit; 1 on layouts) the markups of a sheet are placed in.
export function markupFrame(doc, idx, modelPaper) {
  const g = geometry(doc, idx, modelPaper || doc.modelPaper || 'auto');
  const it = doc.sheetsRaw[idx] && doc.sheetsRaw[idx].kind === 'model' && g.items[0];
  return { w: g.widthMM, h: g.heightMM, s: it && it.vt && it.vt.scale > 0 ? it.vt.scale : 1 };
}
// Fonts markups are written with (bold for stamps, fallbacks for other scripts), ready for canvas and PDF.
export async function prepareMarkupFonts(strings = []) {
  if (!fonts) return;
  await fonts.ensureKeys(OVERLAY_FONTS);
  if (strings.length) await fonts.ensureFor(strings);
  if (!isNode) await registerBrowserFonts(); else await registerNodeFonts();
}
function drawOverlayCanvas(canvas, ov, k, ox, oy) {
  const ctx = canvas.getContext('2d');
  ctx.save();
  try {
    const dev = canvasDevice(ctx, { pxPerMM: k, offsetX: ox, offsetY: oy });
    if (ov.print) dev.begin(ov.print.paper[0], ov.print.paper[1]); else dev.begin(ov.frame.w, ov.frame.h);
    ov.md.drawMarkupDoc(printedDevice(dev, ov.print), ov.mk, { fonts, frame: ov.frame });
    dev.end();
  } finally { ctx.restore(); }
}
// The markups go at the end of the page's content (the drawing's own content is unchanged), just before the device
// closes the page; with o.markupComments they are also added as PDF comments.
function overlayPdfPage(dev, ov, o, pdfLib) {
  const had = Object.prototype.hasOwnProperty.call(dev, 'end'), prev = dev.end;
  dev.end = function () {
    if (had) dev.end = prev; else delete dev.end;
    try {
      ov.md.drawMarkupDoc(printedDevice(dev, ov.print), ov.mk, { fonts, frame: ov.frame });
      if (o.markupComments) {
        const pm = ov.print ? printedMarkupDoc(ov) : ov;
        ov.md.addPdfAnnotations(dev.page, pm.mk, { fonts, frame: pm.frame }, pdfLib);
      }
    } catch (e) { console.warn('Markups could not be added to the PDF', e); }
    return dev.end();
  };
}
function usedFontKeys(doc, list) {
  const keys = new Set();
  const scan = (prims) => { for (const p of prims || []) if (p.t === 'text' && p.s) keys.add(p.font); };
  for (const idx of list) {
    const s = doc.sheetsRaw[idx];
    if (!s) continue;
    if (s.kind === 'model') scan(s.getPrims());
    else { scan(s.viewports && s.viewports.length ? s.getModelPrims() : null); scan(s._paper || (s._paper = s.getPaperPrims())); }
  }
  return [...keys];
}

// Meshes of the model's 3D objects (solids and face models), computed once per drawing. Positions are
// relative to meshes.origin; meshes.viewDir is the direction to look from and meshes.viewTwist its twist
// (the drawing's saved 3D view, otherwise a standard south east isometric view with no twist);
// meshes.unitScale is metres per drawing unit.
export async function get3DMeshes(doc) {
  if (!solids) return [];
  const m = await import('./export/mesh3d.js');
  return meshes3D(doc, m);
}
function meshes3D(doc, m) {
  if (!doc.meshes3D) {
    const meshes = m.collectMeshes(all3DPrims(doc));
    meshes.viewDir = viewDir3D(doc);
    const ms = doc.sheetsRaw.find(s => s.kind === 'model');
    meshes.viewTwist = meshes.viewDir.saved && ms && ms.view ? ms.view.twist || 0 : 0;
    const H = doc.drawing.header || {};
    meshes.unitScale = m.metresPerUnit(H.INSUNITS, H.MEASUREMENT);
    doc.meshes3D = meshes;
  }
  return doc.meshes3D;
}
function viewDir3D(doc) {
  const ms = doc.sheetsRaw.find(s => s.kind === 'model');
  const d = ms && ms.view && ms.view.dir;
  if (d && Math.hypot(d[0], d[1], d[2]) > 0 && (Math.hypot(d[0], d[1]) > 1e-6 * Math.abs(d[2]) || d[2] < 0)) { const v = d.slice(0, 3); v.saved = true; return v; }
  return [1, -1, 1];
}
function all3DPrims(doc) {
  const ms = doc.sheetsRaw.find(s => s.kind === 'model');
  const prims = ms ? ms.getPrims() : [];
  // face entities bring their visible edges (path prims with the same handle)
  const faceHandles = new Set();
  for (const p of prims) if (p.t === 'face' && p.handle != null) faceHandles.add(p.handle);
  return prims.filter(p => p.t === 'acis' || p.t === 'face' || (p.t === 'path' && p.handle != null && faceHandles.has(p.handle)));
}
// o.onProgress({ phase: 'export' | 'done', fraction, message }) is optional (both 3D exports).
export async function exportGLB(doc, o = {}) {
  const prog = progressOf(o.onProgress);
  prog.emit('export', 0, 'Making the 3D model');
  const m = await import('./export/mesh3d.js');
  await nextTask();
  const meshes = meshes3D(doc, m);
  if (!meshes.length) throw new Error('This drawing has no 3D objects to export.');
  prog.emit('export', 0.8, 'Saving the 3D model');
  await nextTask();
  const out = m.buildGLB(meshes, { unitScale: meshes.unitScale, name: doc.name });
  prog.emit('done', 1, 'Done');
  return out;
}
export async function export3DPDF(doc, o = {}) {
  const prog = progressOf(o.onProgress);
  prog.emit('export', 0, 'Making the 3D PDF');
  const m = await import('./export/mesh3d.js');
  const p = await import('./export/pdf3d.js');
  await nextTask();
  const meshes = meshes3D(doc, m);
  if (!meshes.some(x => x.indices.length)) throw new Error('This drawing has no 3D objects to export.');
  prog.emit('export', 0.5, 'Making the 3D PDF cover picture');
  await nextTask();
  const poster = await renderPoster(meshes, 1800, 1100, meshes.viewDir, meshes.viewTwist);
  prog.emit('export', 0.75, 'Saving the 3D PDF');
  await nextTask();
  const out = await p.build3DPdf(meshes, { title: doc.name, posterRGBA: poster.rgba, posterW: poster.w, posterH: poster.h, viewDir: meshes.viewDir, viewTwist: meshes.viewTwist });
  prog.emit('done', 1, 'Done');
  return out;
}

// Shaded picture of the meshes seen from `dir` with view twist `twist` (radians, as AutoCAD's VIEWTWIST)
// (default: the meshes' view, or isometric). 3D PDF poster.
export async function renderPoster(meshes, W, H, dir, twist) {
  const { Raster, makeView } = await import('./render/raster.js');
  const ss = 2;
  const R = new Raster(W * ss, H * ss, [255, 255, 255, 255]);
  const V = makeView(dir || meshes.viewDir || [1, -1, 1], dir ? twist || 0 : meshes.viewTwist || 0);
  let mn = [Infinity, Infinity], mx = [-Infinity, -Infinity], c3 = [0, 0, 0], n = 0;
  for (const me of meshes) for (let i = 0; i < me.positions.length; i += 3) {
    const x = me.positions[i], y = me.positions[i + 1], z = me.positions[i + 2];
    const u = V.x[0] * x + V.x[1] * y + V.x[2] * z, v = V.y[0] * x + V.y[1] * y + V.y[2] * z;
    if (u < mn[0]) mn[0] = u; if (v < mn[1]) mn[1] = v; if (u > mx[0]) mx[0] = u; if (v > mx[1]) mx[1] = v; n++;
  }
  if (!n) return { rgba: R.rgba, w: W * ss, h: H * ss };
  const sc = Math.min(W * ss * 0.9 / ((mx[0] - mn[0]) || 1), H * ss * 0.9 / ((mx[1] - mn[1]) || 1));
  const cu = (mn[0] + mx[0]) / 2, cv = (mn[1] + mx[1]) / 2;
  const proj = (x, y, z) => [W * ss / 2 + ((V.x[0] * x + V.x[1] * y + V.x[2] * z) - cu) * sc, H * ss / 2 - ((V.y[0] * x + V.y[1] * y + V.y[2] * z) - cv) * sc, (V.z[0] * x + V.z[1] * y + V.z[2] * z) * sc];
  const L = [0.35, 0.45, 0.82];
  for (const me of meshes) {
    const P = [], C = [];
    const col = me.color || [200, 200, 200];
    for (let i = 0; i < me.positions.length; i += 3) {
      P.push(proj(me.positions[i], me.positions[i + 1], me.positions[i + 2]));
      const nx = me.normals[i], ny = me.normals[i + 1], nz = me.normals[i + 2];
      const vx = V.x[0] * nx + V.x[1] * ny + V.x[2] * nz, vy = V.y[0] * nx + V.y[1] * ny + V.y[2] * nz, vz = V.z[0] * nx + V.z[1] * ny + V.z[2] * nz;
      const d = Math.abs(vx * L[0] + vy * L[1] + vz * L[2]);
      const sh = 0.35 + 0.65 * d;
      C.push([col[0] * sh, col[1] * sh, col[2] * sh]);
    }
    const tris = [];
    for (let i = 0; i < me.indices.length; i += 3) tris.push([me.indices[i], me.indices[i + 1], me.indices[i + 2]]);
    R.fillTriangles(P, C, tris);
  }
  for (const me of meshes) {
    const E = me.edges; if (!E) continue;
    for (let i = 0; i + 5 < E.length; i += 6) R.drawLine(proj(E[i], E[i + 1], E[i + 2]), proj(E[i + 3], E[i + 4], E[i + 5]), [40, 40, 40], 1.5, true, 3);
  }
  const d = R.downsample(ss);
  return { rgba: d.rgba, w: d.w, h: d.h };
}
export function getFonts() { return fonts; }

// ---------- catalog: layers, find text, block counts, print to scale (src/core/catalog) ----------
// What to draw for sheet idx with options o: the drawing as saved (the same objects as before, so default output is
// unchanged), with layer overrides (o.layerOverrides if the key is given, else the viewer's doc.layerOverrides), and
// with print options (o.scale, o.paper, o.window).
function drawTarget(doc, idx, o) {
  const view = viewFor(doc, o);
  if (!view && !hasPrintOptions(o)) return { drawing: doc.drawing, sheet: doc.sheetsRaw[idx], opts: renderOpts(doc, idx, o) };
  const opts = renderOpts(doc, idx, o);
  if (view) opts.geometry = view.geometry(opts.geometry, idx);
  const sheet = view ? view.sheet(idx) : doc.sheetsRaw[idx];
  if (hasPrintOptions(o)) opts.geometry = printGeometry(opts.geometry, doc.sheetsRaw[idx], o, paperOf(sheet)).geometry;
  return { drawing: view ? view.drawing : doc.drawing, sheet, opts };
}
const paperOf = (sheet) => () => (sheet.kind === 'model' ? [] : sheet._paper || (sheet._paper = sheet.getPaperPrims()));
// Page size [w, h] mm of an export with print options.
function exportSize(doc, idx, o) { return printInfo(doc, idx, o).paper; }
// The layer view for overrides ov (null = the drawing as saved). Up to 3 views are kept per drawing.
function viewFor(doc, o) {
  const ov = o && Object.prototype.hasOwnProperty.call(o, 'layerOverrides') ? normalizeOverrides(doc.drawing, o.layerOverrides) : doc.layerOverrides || null;
  if (!ov) return null;
  const key = overridesKey(ov);
  if (!doc._layerViews) doc._layerViews = new Map();
  let v = doc._layerViews.get(key);
  if (!v) {
    v = new LayerView(doc, fonts, ov);
    doc._layerViews.set(key, v);
    while (doc._layerViews.size > 3) doc._layerViews.delete(doc._layerViews.keys().next().value);
  }
  return v;
}
function viewFontKeys(doc, view, list) {
  const keys = new Set();
  const scan = (prims) => { for (const p of prims || []) if (p.t === 'text' && p.s) keys.add(p.font); };
  for (const idx of list) {
    const s = view.sheet(idx);
    if (!s) continue;
    if (s.kind === 'model') scan(s.getPrims());
    else { scan(s.viewports && s.viewports.length ? s.getModelPrims() : null); scan(s._paper || (s._paper = s.getPaperPrims())); }
  }
  return [...keys];
}
// The drawing as shown (with the viewer's layer overrides unless o.layerOverrides is given), for find and count.
function sceneOf(doc, o = {}) {
  const view = viewFor(doc, o);
  const mp = doc.modelPaper || 'auto';
  if (view) {
    return {
      view, sheet: (i) => view.sheet(i), geometry: (i) => view.geometry(geometry(doc, i, mp), i),
      modelPrims: () => view.modelPrims(), paperPrims: (i) => view.sheet(i)._paper || (view.sheet(i)._paper = view.sheet(i).getPaperPrims()),
    };
  }
  const ms = doc.sheetsRaw.find(s => s.kind === 'model');
  return {
    view: null, sheet: (i) => doc.sheetsRaw[i], geometry: (i) => geometry(doc, i, mp),
    modelPrims: () => (ms ? ms.getPrims() : doc.sheetsRaw.find(s => s.getModelPrims).getModelPrims()),
    paperPrims: (i) => { const s = doc.sheetsRaw[i]; return s._paper || (s._paper = s.getPaperPrims()); },
  };
}

// Layers of the drawing: [{ name, rgb, aci, on, frozen, locked, plot, count, ownCount, shown, xref, visible, override }]
// on / frozen / locked / plot: as saved in the drawing; shown: drawn in the drawing as saved (on, thawed and printed:
// Defpoints and layers set not to print are never printed); count: objects drawn on the layer (block contents once per
// block reference, layer 0 inside a block counted on the reference's layer); ownCount: objects stored on the layer;
// visible: shown in the viewer now (with the layer overrides); override: true / false / undefined.
export function listLayers(doc) {
  if (!doc._layerRows) doc._layerRows = catalogLayers(doc.drawing);
  const ov = doc.layerOverrides || null;
  const st = layerStates(doc.drawing, ov);
  return doc._layerRows.map(r => {
    const s = st.get(r.name);
    const o = ov ? (Object.prototype.hasOwnProperty.call(ov, r.name) ? ov[r.name] : ov['*']) : undefined;
    return { ...r, rgb: r.rgb.slice(), visible: s ? !s.hide : r.shown, override: o };
  });
}
// View only: { [layerName]: true (show) | false (hide) }, '*' = every layer not named (isolate: { '*': false, A: true }).
// null or {} = the drawing as saved. Takes effect in renderSheetToCanvas (next render), findText and countBlocks;
// exports use only opts.layerOverrides. Returns the overrides kept (names as in the drawing) or null.
export function setLayerOverrides(doc, overrides) {
  doc.layerOverrides = normalizeOverrides(doc.drawing, overrides);
  return doc.layerOverrides ? { ...doc.layerOverrides } : null;
}
// Isolate: show only these layers (AutoCAD LAYISO with "Off"). Same as setLayerOverrides(doc, { '*': false, ... }).
export function isolateLayers(doc, names) {
  const ov = { '*': false };
  for (const n of [].concat(names || [])) ov[n] = true;
  return setLayerOverrides(doc, ov);
}
// Text search: [{ text, match: [i0, i1], sheetIdx, xmm, ymm, hMM, rotDeg, layer, handle, kind, box, viewportId,
// space }], xmm/ymm: centre of the found characters, sheet mm from the lower left corner, y up (the frame of
// render.js and of the PDF); box: the 4 corners of the found characters; one entry per place each match is visible.
// o: { matchCase, wholeWord, sheets: [idx...] (default all), layerOverrides }.
// More options (AutoCAD FIND): wildcards (* any characters, ? one character), includeText (TEXT, MTEXT),
// includeAttributes, includeDimensions, includeTables, includeLeaders, includeOle (pasted schedules), includeBlocks
// (text inside block references), includeXrefs (all default true), ignoreHidden (default true; false also finds text
// on layers that are off, frozen or not printed: those results have hidden: true and the position they would have).
export function findText(doc, query, o = {}) {
  const res = catalogFind(doc, sceneOf(doc, o), fonts, query, o);
  if (o.ignoreHidden === false) {
    const all = catalogFind(doc, sceneOf(doc, { layerOverrides: { '*': true } }), fonts, query, o);
    const key = (r) => [r.sheetIdx, r.handle, r.viewportId, r.match[0], r.text, r.xmm.toFixed(3), r.ymm.toFixed(3)].join('|');
    const seen = new Set(res.map(key));
    for (const r of all) if (!seen.has(key(r))) res.push({ ...r, hidden: true });
  }
  return res;
}
// Block counts: [{ name, displayName, count, top, nested, hidden, paperSpace, all, overlapping, bySheet: { [idx]: n },
// layers, attributes: { [tag]: { [value]: n } }, variants (*U names grouped here), anonymous, dynamic }].
// count = AutoCAD COUNT: visible references in model space, nested included (MINSERT rows x columns), xrefs left out.
// o: { sheetIdx (count = what that sheet shows), allSpaces (count model and paper space), includeHidden,
// keepEmpty, includeXrefs, layerOverrides }. See src/core/catalog/blocks.js.
export function countBlocks(doc, o = {}) {
  const sc = sceneOf(doc, o);
  const ov = sc.view ? sc.view.ov : null;
  return catalogBlocks(doc, sc, layerStates(doc.drawing, ov), o);
}
// Print geometry facts for an export with print options: { paper: [w, h], k (printed mm per sheet mm), offset,
// window, unitsPerMM, scaleExact }.
export function printInfo(doc, idx, o = {}) {
  const view = viewFor(doc, { ...o, layerOverrides: o.layerOverrides || null });
  let g = geometry(doc, idx, o.modelPaper || doc.modelPaper || 'auto');
  if (view) g = view.geometry(g, idx);
  const r = printGeometry(g, doc.sheetsRaw[idx], o, paperOf(view ? view.sheet(idx) : doc.sheetsRaw[idx]));
  return { paper: r.paper, k: r.k, offset: r.offset, window: r.window, unitsPerMM: r.unitsPerMM, scaleExact: r.scaleExact, area: r.area, centered: r.centered };
}
// ---------- units, scale, sheet geometry and the query index (measuring, snapping, object info) ----------
// Sheet mm: origin at the sheet's lower-left corner, x to the right, y up (the PDF page frame). See src/core/query.
// The sheet as shown in the viewer: with the viewer's layer overrides (doc.layerOverrides) when there are any.
function querySheet(doc, idx) {
  const view = viewFor(doc, {});
  return { view, sheet: view ? view.sheet(idx) : doc.sheetsRaw[idx] };
}
function queryViews(doc, idx) {
  if (!doc.units) doc.units = unitsOf(doc.drawing.header);
  const mp = doc.modelPaper || 'auto';
  if (!doc.queryViews) doc.queryViews = new Map();
  const { view, sheet } = querySheet(doc, idx);
  const key = idx + '|' + mp + '|' + (view ? view.key : '');
  let S = doc.queryViews.get(key);
  if (!S) {
    S = sheetViews(doc, idx, view ? view.geometry(geometry(doc, idx, mp), idx) : geometry(doc, idx, mp), sheet);
    doc.queryViews.set(key, S);
    while (doc.queryViews.size > 8) doc.queryViews.delete(doc.queryViews.keys().next().value);
  }
  return S;
}
// { kind, paper:{ w, h } mm, units, viewports:[{ id, handle, rect, clip, unitsPerMM, scaleText, twistRad, perspective, on }] }
export function getSheetInfo(doc, idx) { return sheetInfo(doc, queryViews(doc, idx)); }
// Drawing coordinates under a sheet point: model space through the viewport there, else paper space.
// viewportId (optional): read the point through that viewport of the sheet (null = paper space).
export function sheetToWorld(doc, idx, xmm, ymm, viewportId) {
  if (!isFinite(xmm) || !isFinite(ymm)) return null;
  const S = queryViews(doc, idx);
  const v = viewportId === undefined || S.kind === 'model' ? pickView(S, xmm, ymm)
    : viewportId === null ? S.paperView : S.views.find(w => w.id === viewportId);
  if (!v) return null;
  return pointThrough(doc, S, v, xmm, ymm);
}
// Sheet position of drawing coordinates: viewportId = a viewport of the sheet (model space), null = paper space on a
// layout, or the Model sheet itself.
export function worldToSheet(doc, idx, x, y, z = 0, viewportId = null) {
  const S = queryViews(doc, idx);
  const v = S.kind === 'model' ? S.views[0] : viewportId == null ? S.paperView : S.views.find(w => w.id === viewportId);
  if (!v) return null;
  const q = worldToSheetV(v, [x, y, z || 0]);
  return { xmm: q[0], ymm: q[1] };
}
// Query index of a sheet (built once per sheet, in time slices; opts.onProgress({ phase:'index', fraction, message })).
export async function getQueryIndex(doc, idx, opts = {}) {
  // paper space first, in slices (the sheet's clipped viewports need it)
  const sh = querySheet(doc, idx).sheet;
  if (sh && sh.kind === 'layout' && !sh._paper && sh.getPaperPrimsG) { const s = slicer(null); const r = await runSliced(sh.getPaperPrimsG(s), s); if (!sh._paper) sh._paper = r.value; }
  const S = queryViews(doc, idx);
  if (!doc.queryIndexes) doc.queryIndexes = new WeakMap(); // dropped with their sheet views
  let p = doc.queryIndexes.get(S);
  if (!p) {
    p = (async () => {
      // compile what the sheet shows first (sliced, like drawing it)
      const s = slicer(null);
      const sh = S.sheet;
      if (sh.kind === 'model' && sh.getPrimsG) await runSliced(sh.getPrimsG(s), s);
      else if (sh.getModelPrimsG && S.views.length) await runSliced(sh.getModelPrimsG(s), s);
      return new QueryIndex(doc, S, { fonts }).build(opts.onProgress);
    })();
    doc.queryIndexes.set(S, p);
    p.catch(() => doc.queryIndexes.delete(S));
  }
  return p;
}
// Distance between two snap results or free points (sheetToWorld results): { value, dx, dy, dz, angleDeg, units,
// space, exact, warning }.
export function measureDistance(a, b) { return measureDistanceQ(a, b); }
// Area and perimeter of the polygon through the points: { area, perimeter, units, exact }.
export function measurePolygon(points) { return measurePolygonQ(points); }

// ---------- totals by layer and kind, tables of block values (src/core/catalog/totals.js, extract.js) ----------
// Totals of every layer: objects, lengths and areas by kind, measured from the exact geometry with symbols taken
// apart, hidden layers left out (unless includeHidden). o: { scope: 'sheet' (default; sheetIdx) | 'model' | 'all',
// sheetIdx, includeHidden, layerOverrides (default: the viewer's), onProgress, async }. Kept per drawing and options.
// -> { scope, sheetIdx, units, paperUnits, layers: { [name]: { model, paper } }, objects, approx }; add up a set of
// layers with sumTotals (totals.js).
export function layerTotals(doc, o = {}) {
  if (!doc.units) doc.units = unitsOf(doc.drawing.header);
  const { key } = totalsOptions(doc, o);
  if (!doc._totals) doc._totals = new Map();
  let p = doc._totals.get(key);
  if (!p) {
    const gen = layerTotalsG(doc, o, { views: (i) => queryViews(doc, i) });
    if (sliced(o)) {
      const s = slicer(null, 12);
      p = (async () => { let r; while (!(r = gen.next()).done) { if (s.due()) { if (o.onProgress) try { o.onProgress({ phase: 'totals' }); } catch (e) { /* ignore */ } await s.pause(); } } return r.value; })();
    } else { let r; while (!(r = gen.next()).done); p = Promise.resolve(r.value); }
    doc._totals.set(key, p);
    p.catch(() => doc._totals.delete(key));
    while (doc._totals.size > 8) doc._totals.delete(doc._totals.keys().next().value);
  }
  return p;
}
// Pure helpers for the panels (kept in the engine so the page's first download stays small): sumTotals adds up the
// layer totals of a set of layers; scheduleTables makes the Excel / CSV tables of block values; idPoint reads the
// drawing coordinates of a sheet point from a query index (AutoCAD ID).
export { sumTotals, KINDS as TOTAL_KINDS } from './core/catalog/totals.js';
export { scheduleTables, idPoint } from './core/catalog/extract.js';
// Tables of block values (DATAEXTRACTION of block attributes): one row per block reference, one column per value
// name, grouped with a count per distinct combination. o: as countBlocks ({ sheetIdx, allSpaces, includeHidden,
// layerOverrides }). See src/core/catalog/extract.js.
export function blockSchedule(doc, o = {}) {
  const sc = sceneOf(doc, o);
  return catalogSchedule(doc, sc, layerStates(doc.drawing, sc.view ? sc.view.ov : null), o);
}

// ---------- compare revisions (src/core/compare) ----------
// Compare sheet ia of drawing a (the older revision) with sheet ib of drawing b (the newer): what is only in a (green),
// only in b (red) and the same (grey), grouped into change areas. Both drawings as the viewer shows them, without the
// layers hidden in either. o: { onProgress, isCancelled }. Nothing in the drawings or their normal exports changes.
export async function compareSheets(a, ia, b, ib, o = {}) {
  const m = await import('./core/compare/index.js');
  return m.compareSheets(compareSource(a), ia, compareSource(b), ib, { ...o, modelPaper: b.modelPaper || 'auto' });
}
function compareSource(doc) {
  return {
    doc, name: doc.name, drawing: doc.drawing, overrides: doc.layerOverrides || null,
    view(ov) {
      const v = viewFor(doc, { layerOverrides: ov }), mp = doc.modelPaper || 'auto';
      return { drawing: v ? v.drawing : doc.drawing, sheet: (i) => (v ? v.sheet(i) : doc.sheetsRaw[i]), geometry: (i) => (v ? v.geometry(geometry(doc, i, mp), i) : geometry(doc, i, mp)) };
    },
  };
}
// Draw a comparison in the viewer (same contract as renderSheetToCanvas, plus o.current: the area to show strongest).
export async function renderCompareToCanvas(cmp, canvas, o = {}) {
  const d = await import('./core/compare/draw.js');
  return d.renderCompareToCanvas(cmp, canvas, { ...o, fonts });
}
// The comparison as a PDF (the sheet with the colours and clouds and a legend, then the list of changes).
export async function exportComparePDF(cmp, o = {}) {
  const d = await import('./core/compare/draw.js');
  if (!isNode) await registerBrowserFonts();
  return d.exportComparePDF(cmp, fonts, o);
}
