// Reads DWG and DXF files with LibreDWG (WebAssembly) off the page's main thread: a module Web Worker in the browser,
// a worker_threads worker in node tests (engine.js, LAPIZ_READ_WORKER=1). The page closes the worker after each file
// (and its sibling xref files), which gives the WebAssembly memory back.
// In:  { type: 'init', assetBase | wasmDir }
//      { type: 'read', id, bytes (ArrayBuffer), fileName, assetBase | wasmDir }
// Out: { type: 'ready' } | { type: 'initError', message }
//      { id, type: 'step', step }          'decode' (LibreDWG reads the file), 'objects' (converting its objects), 'send'
//      { id, type: 'part', ents: [...] }   the entities, in parts (short tasks on the page)
//      { id, type: 'done', packed, extra, isDxf, counts, code, owned, ole }   the rest (see dwgread.js packDb)
//      { id, type: 'error', message, kind, runtime, noLib }
import { LibreDwg } from '@mlightcad/libredwg-web';
import { createLibreDwg } from './wasmlib.js';
import { useLibrary, getLibrary, readDb, packDb, pruneDb, isRuntimeError } from './dwgread.js';
import { prepareOleFrames } from './ole.js';

const PART = 1000; // entities per message

let post = null;
let pending = null; // LibreDWG instance being made
function init(m) {
  if (getLibrary()) return Promise.resolve();
  if (!pending) {
    pending = (m.wasmDir ? LibreDwg.create(m.wasmDir) : createLibreDwg(m.assetBase || '/'))
      .then((l) => { useLibrary(l); pending = null; }, (e) => { pending = null; throw e; });
  }
  return pending;
}

async function handle(m) {
  if (!m) return;
  if (m.type === 'init') {
    try { await init(m); post({ type: 'ready' }); } catch (e) { post({ type: 'initError', message: String((e && e.message) || e) }); }
    return;
  }
  if (m.type !== 'read') return;
  const id = m.id;
  try { await init(m); } catch (e) {
    post({ id, type: 'error', noLib: true, message: String((e && e.message) || e) });
    return;
  }
  let res;
  try {
    res = readDb(new Uint8Array(m.bytes), m.fileName, (step) => post({ id, type: 'step', step }));
  } catch (e) {
    post({ id, type: 'error', message: String((e && e.message) || e), kind: (e && e.kind) || null, runtime: isRuntimeError(e) });
    return;
  }
  post({ id, type: 'step', step: 'send' });
  const db = res.db;
  // embedded Excel tables and pictures (OLE2FRAME): decoded here, the page gets the result with each entity
  let ole = null;
  try { const o = prepareOleFrames(db); ole = { total: o.total, failed: o.failed, strings: o.strings }; } catch (e) { ole = null; }
  pruneDb(db);
  const { packed, all } = packDb(db);
  try {
    for (let i = 0; i < all.length; i += PART) {
      const ents = all.slice(i, i + PART);
      for (const e of ents) if (e && e.__ole !== undefined) e.__olePre = e.__ole;
      try { post({ id, type: 'part', ents }); } catch (err) {
        // a decoded picture that cannot be copied: send the part without pictures (the page decodes them itself)
        for (const e of ents) if (e && '__olePre' in e) delete e.__olePre;
        post({ id, type: 'part', ents });
      }
    }
    post({ id, type: 'done', packed, extra: res.extra, isDxf: res.isDxf, counts: res.counts, code: res.code, owned: res.owned, ole });
  } catch (e) {
    post({ id, type: 'error', message: 'The drawing could not be passed to the page: ' + String((e && e.message) || e), kind: null, transfer: true });
  }
}

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined') {
  post = (msg) => self.postMessage(msg);
  self.onmessage = (ev) => { handle(ev.data); };
} else {
  // node worker_threads (tests)
  import(/* @vite-ignore */ 'node:' + 'worker_threads').then(({ parentPort }) => {
    post = (msg) => parentPort.postMessage(msg);
    parentPort.on('message', (msg) => { handle(msg); });
  });
}
