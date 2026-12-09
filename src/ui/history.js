// Recent files kept in IndexedDB (this browser only). Hand written, no dependencies.
// Two stores: 'meta' (name, size, date: small, read to show the list) and 'bytes' (the drawing itself, read only
// when a file is opened again). Version 1 kept both in one store 'files', so listing read every drawing.
const DB = 'lapiz-file-converter', VERSION = 2, META = 'meta', BYTES = 'bytes', OLD = 'files';
const MAX = 40;                     // files kept
const MAX_BYTES = 500 * 1048576;    // total size kept; the oldest files are removed first
export const STORAGE_FULL_MESSAGE = 'This file could not be kept in Recent files because the browser storage is full. The drawing itself is fine.';
let dbp = null;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) return reject(new Error('IndexedDB not available'));
    const r = indexedDB.open(DB, VERSION);
    r.onupgradeneeded = (ev) => {
      const db = r.result, t = r.transaction;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' }).createIndex('date', 'date');
      if (!db.objectStoreNames.contains(BYTES)) db.createObjectStore(BYTES, { keyPath: 'id' });
      // move version 1 records (one at a time) into the two new stores, then drop the old store
      if (ev.oldVersion >= 1 && db.objectStoreNames.contains(OLD)) {
        const meta = t.objectStore(META), bytes = t.objectStore(BYTES);
        const cur = t.objectStore(OLD).openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) { db.deleteObjectStore(OLD); return; }
          const { bytes: b, ...m } = c.value;
          if (m.id != null && b) { meta.put(m); bytes.put({ id: m.id, bytes: b }); }
          c.continue();
        };
      }
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => { db.close(); dbp = null; }; // let a newer version of the page upgrade
      resolve(db);
    };
    r.onerror = () => { dbp = null; reject(r.error); };
  });
  return dbp;
}
function tx(stores, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out; const req = fn(t); if (req) req.onsuccess = () => { out = req.result; };
    t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
  }));
}
async function sha1(buf) {
  try { const h = await crypto.subtle.digest('SHA-1', buf); return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join(''); }
  catch { return String(buf.byteLength) + ':' + Date.now(); }
}
const isQuota = (e) => !!e && (e.name === 'QuotaExceededError' || e.code === 22 || /quota|storage.*full|disk/i.test(String(e.message || e.name)));
const storageFull = (e) => Object.assign(new Error(STORAGE_FULL_MESSAGE), { kind: 'storage-full', cause: e });

// Keep at most MAX files and MAX_BYTES in total, newest first. keepRoom: bytes to leave free for a new file.
async function trim(keepRoom = 0) {
  const all = await listFiles();
  let total = keepRoom;
  const drop = [];
  all.forEach((m, i) => { total += m.size || 0; if (i >= MAX || total > MAX_BYTES) drop.push(m.id); });
  for (const id of drop) await removeFile(id);
  return drop.length;
}

export async function saveFile(name, bytes) {
  if (bytes.byteLength > MAX_BYTES) throw storageFull(null);
  const id = name + ':' + await sha1(bytes);
  const m = { id, name, size: bytes.byteLength, date: Date.now() };
  const put = () => tx([META, BYTES], 'readwrite', t => { t.objectStore(BYTES).put({ id, bytes }); return t.objectStore(META).put(m); });
  await trim(m.size);
  try { await put(); } catch (e) {
    if (!isQuota(e)) throw e;
    // storage full: remove the oldest files one by one until this one fits
    const older = (await listFiles()).filter(o => o.id !== id).reverse();
    for (;;) {
      const o = older.shift();
      if (!o) throw storageFull(e);
      await removeFile(o.id);
      try { await put(); break; } catch (e2) { if (!isQuota(e2)) throw e2; }
    }
  }
  await trim();
  return id;
}
// Names, sizes and dates only (no drawing bytes are read), newest first.
export async function listFiles() {
  const all = await tx([META], 'readonly', t => t.objectStore(META).getAll());
  return (all || []).sort((a, b) => b.date - a.date);
}
// The stored drawing { id, name, size, date, bytes }, or null.
export async function getFile(id) {
  let m = null, b = null;
  await tx([META, BYTES], 'readonly', t => {
    const a = t.objectStore(META).get(id); a.onsuccess = () => { m = a.result; };
    const c = t.objectStore(BYTES).get(id); c.onsuccess = () => { b = c.result; };
  });
  return m && b && b.bytes ? { ...m, bytes: b.bytes } : null;
}
export async function removeFile(id) { return tx([META, BYTES], 'readwrite', t => { t.objectStore(BYTES).delete(id); return t.objectStore(META).delete(id); }); }
export async function clearFiles() { return tx([META, BYTES], 'readwrite', t => { t.objectStore(BYTES).clear(); return t.objectStore(META).clear(); }); }
