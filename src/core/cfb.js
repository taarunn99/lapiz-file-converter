// Minimal reader for Microsoft Compound File Binary (CFB, "OLE2 structured storage") files.
// Used to open the OLE object stored in an OLE2FRAME entity (embedded Excel/Word objects).
// readCfb(bytes) -> { entries: [{ name, path, type, size, start }], stream(pathOrEntry) -> Uint8Array|null }

const FREESECT = 0xFFFFFFFF, ENDOFCHAIN = 0xFFFFFFFE;
export const CFB_SIGNATURE = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];

export function findCfb(bytes, from = 0, maxScan = 4096) {
  const end = Math.min(bytes.length - 8, from + maxScan);
  outer: for (let i = from; i <= end; i++) {
    for (let k = 0; k < 8; k++) if (bytes[i + k] !== CFB_SIGNATURE[k]) continue outer;
    return i;
  }
  return -1;
}

export function readCfb(bytes) {
  if (!bytes || bytes.length < 512 || findCfb(bytes, 0, 0) !== 0) throw new Error('not a compound file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o) => dv.getUint16(o, true), u32 = (o) => dv.getUint32(o, true);
  const sectorShift = u16(30), miniShift = u16(32);
  if (sectorShift !== 9 && sectorShift !== 12) throw new Error('bad sector size');
  const SS = 1 << sectorShift, MSS = 1 << (miniShift || 6);
  const numFat = u32(44), firstDir = u32(48), cutoff = u32(56) || 4096;
  const firstMiniFat = u32(60), numMiniFat = u32(64), firstDifat = u32(68), numDifat = u32(72);
  const nSectors = Math.floor((bytes.length - SS) / SS) + 1;
  const secOff = (s) => (s + 1) * SS;
  // FAT sector list from the header DIFAT and the DIFAT chain
  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < numFat; i++) { const s = u32(76 + 4 * i); if (s !== FREESECT) fatSecs.push(s); }
  let d = firstDifat, guard = 0;
  while (d !== ENDOFCHAIN && d !== FREESECT && fatSecs.length < numFat && guard++ < numDifat + 2 && secOff(d) + SS <= bytes.length) {
    const per = SS / 4 - 1;
    for (let i = 0; i < per && fatSecs.length < numFat; i++) { const s = u32(secOff(d) + 4 * i); if (s !== FREESECT) fatSecs.push(s); }
    d = u32(secOff(d) + 4 * per);
  }
  const perSec = SS / 4;
  const fat = new Uint32Array(fatSecs.length * perSec);
  fatSecs.forEach((s, k) => { const o = secOff(s); if (o + SS > bytes.length) return; for (let i = 0; i < perSec; i++) fat[k * perSec + i] = u32(o + 4 * i); });
  const chain = (start, table, limit) => {
    const out = []; let s = start; const seen = new Set();
    while (s !== ENDOFCHAIN && s !== FREESECT && s < table.length && !seen.has(s) && out.length < limit) { seen.add(s); out.push(s); s = table[s]; }
    return out;
  };
  const readChain = (start, size) => {
    const secs = chain(start, fat, nSectors + 1);
    const out = new Uint8Array(size != null ? size : secs.length * SS);
    let pos = 0;
    for (const s of secs) {
      const o = secOff(s); const n = Math.min(SS, out.length - pos, bytes.length - o);
      if (n <= 0) break;
      out.set(bytes.subarray(o, o + n), pos); pos += n;
      if (pos >= out.length) break;
    }
    return pos < out.length ? out.subarray(0, pos) : out;
  };
  // directory
  const dirBytes = readChain(firstDir, null);
  const ents = [];
  for (let o = 0; o + 128 <= dirBytes.length; o += 128) {
    const e = new DataView(dirBytes.buffer, dirBytes.byteOffset + o, 128);
    const nl = e.getUint16(64, true);
    let name = '';
    for (let i = 0; i + 1 < Math.min(nl, 64) - 1; i += 2) name += String.fromCharCode(e.getUint16(i, true));
    const lo = e.getUint32(120, true), hi = e.getUint32(124, true);
    ents.push({
      name, type: e.getUint8(66), left: e.getUint32(68, true), right: e.getUint32(72, true), child: e.getUint32(76, true),
      start: e.getUint32(116, true), size: sectorShift === 9 ? lo : lo + hi * 4294967296,
    });
  }
  const root = ents[0];
  if (!root || root.type !== 5) throw new Error('no root entry');
  // mini stream + mini FAT
  const miniStream = root.size > 0 ? readChain(root.start, root.size) : new Uint8Array(0);
  const mfBytes = numMiniFat ? readChain(firstMiniFat, null) : new Uint8Array(0);
  const miniFat = new Uint32Array(mfBytes.length >> 2);
  for (let i = 0; i < miniFat.length; i++) miniFat[i] = mfBytes[4 * i] | (mfBytes[4 * i + 1] << 8) | (mfBytes[4 * i + 2] << 16) | (mfBytes[4 * i + 3] << 24) >>> 0;
  for (let i = 0; i < miniFat.length; i++) miniFat[i] = miniFat[i] >>> 0;
  const readMini = (start, size) => {
    const secs = chain(start, miniFat, (miniStream.length / MSS) + 1);
    const out = new Uint8Array(size); let pos = 0;
    for (const s of secs) {
      const o = s * MSS; const n = Math.min(MSS, size - pos, miniStream.length - o);
      if (n <= 0) break;
      out.set(miniStream.subarray(o, o + n), pos); pos += n;
      if (pos >= size) break;
    }
    return pos < size ? out.subarray(0, pos) : out;
  };
  // tree walk -> paths
  const entries = [];
  const walk = (idx, prefix, depth) => {
    const stack = [idx]; const seen = new Set();
    while (stack.length) {
      const i = stack.pop();
      if (i === FREESECT || i >= ents.length || seen.has(i)) continue;
      seen.add(i);
      const e = ents[i];
      stack.push(e.left, e.right);
      const path = prefix + e.name;
      entries.push({ name: e.name, path, type: e.type === 1 ? 'storage' : e.type === 2 ? 'stream' : 'other', size: e.size, start: e.start, _i: i });
      if (e.type === 1 && depth < 16) walk(e.child, path + '/', depth + 1);
    }
  };
  walk(root.child, '', 0);
  const stream = (p) => {
    const ent = typeof p === 'string' ? entries.find(x => x.path === p || x.name === p) : p;
    if (!ent || ent.type !== 'stream') return null;
    if (ent.size < cutoff) return readMini(ent.start, ent.size);
    return readChain(ent.start, ent.size);
  };
  return { entries, stream };
}
