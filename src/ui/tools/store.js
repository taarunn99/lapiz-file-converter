// Per file settings for the drawing tools (hidden layers, markups, last search), kept in this browser only
// (IndexedDB database 'lapiz-tools', separate from Recent files). A file is known by a fingerprint of its bytes,
// so the same drawing opened again (from Recent files or from disk) finds its settings.
// get(key) answers at once from memory (everything for the file is read when the drawing opens);
// set(key, value) updates memory at once and writes to the browser shortly after.
const DB = 'lapiz-tools', VERSION = 1, STORE = 'files', MAX_FILES = 200;
let dbp = null;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB not available'));
    const r = indexedDB.open(DB, VERSION);
    r.onupgradeneeded = () => { const db = r.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('date', 'date'); };
    r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); dbp = null; }; resolve(db); };
    r.onerror = () => { dbp = null; reject(r.error); };
  });
  return dbp;
}
function req(mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction([STORE], mode);
    let out; const q = fn(t.objectStore(STORE)); if (q) q.onsuccess = () => { out = q.result; };
    t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
  }));
}

// Fingerprint of the drawing's bytes (SHA-1 and length); name and length when hashing is not available.
export async function fileFingerprint(name, bytes) {
  const n = bytes ? bytes.byteLength : 0;
  try {
    const h = await crypto.subtle.digest('SHA-1', bytes);
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('') + ':' + n;
  } catch (e) { return 'name:' + String(name || '').toLowerCase() + ':' + n; }
}

// Settings of one file. Works (in memory only) when the browser does not allow storage, e.g. a private window.
export async function openFileStore(id) {
  let data = {};
  let ok = true;
  try { const rec = await req('readonly', s => s.get(id)); if (rec && rec.data) data = rec.data; }
  catch (e) { ok = false; }
  let timer = 0;
  const flush = async () => {
    timer = 0;
    if (!ok) return;
    try {
      await req('readwrite', s => s.put({ id, date: Date.now(), data }));
      trim();
    } catch (e) { console.warn('tool settings not saved', e); }
  };
  return {
    id,
    persistent: ok,
    get(key) { return data[key]; },
    set(key, val) {
      if (val === undefined) delete data[key]; else data[key] = val;
      clearTimeout(timer); timer = setTimeout(flush, 250);
    },
    flush() { if (timer) { clearTimeout(timer); return flush(); } return Promise.resolve(); },
  };
}

let trimmed = false;
async function trim() {
  if (trimmed) return;
  trimmed = true;
  try {
    const all = await req('readonly', s => s.index('date').getAllKeys());
    // keys in date order, oldest first
    if (all && all.length > MAX_FILES) await req('readwrite', s => { for (const k of all.slice(0, all.length - MAX_FILES)) s.delete(k); });
  } catch (e) { /* ignore */ }
}
