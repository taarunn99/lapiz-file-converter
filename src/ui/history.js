// Recent files kept in IndexedDB (this browser only). Hand written, no dependencies.
const DB = 'lapiz-file-converter', STORE = 'files', MAX = 40;
let dbp = null;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) return reject(new Error('IndexedDB not available'));
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { const db = r.result; if (!db.objectStoreNames.contains(STORE)) { const s = db.createObjectStore(STORE, { keyPath: 'id' }); s.createIndex('date', 'date'); } };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
function tx(mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode); const s = t.objectStore(STORE);
    let out; const req = fn(s); if (req) req.onsuccess = () => { out = req.result; };
    t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
  }));
}
async function sha1(buf) {
  try { const h = await crypto.subtle.digest('SHA-1', buf); return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join(''); }
  catch { return String(buf.byteLength) + ':' + Date.now(); }
}
export async function saveFile(name, bytes) {
  const id = name + ':' + await sha1(bytes);
  const rec = { id, name, size: bytes.byteLength, date: Date.now(), bytes };
  await tx('readwrite', s => s.put(rec));
  // trim old entries
  const all = await listFiles();
  for (const r of all.slice(MAX)) await removeFile(r.id);
  return id;
}
export async function listFiles() {
  const all = await tx('readonly', s => s.getAll());
  return (all || []).map(({ bytes, ...m }) => m).sort((a, b) => b.date - a.date);
}
export async function getFile(id) { return tx('readonly', s => s.get(id)); }
export async function removeFile(id) { return tx('readwrite', s => s.delete(id)); }
export async function clearFiles() { return tx('readwrite', s => s.clear()); }
