// OLE2FRAME entities (embedded Excel tables, Word text, pictures): read the OLE object stored in the drawing,
// find its presentation picture (EMF / WMF / bitmap) and turn it into one 'ole' display primitive.
import { readCfb, findCfb } from './cfb.js';
import { readPicture, readOlePresentation, sniffPicture, faceMetrics } from './metafile.js';

function hexToBytes(h) {
  const n = h.length >> 1, out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const a = h.charCodeAt(2 * i), b = h.charCodeAt(2 * i + 1);
    out[i] = ((a > 64 ? (a & 7) + 9 : a - 48) << 4) | (b > 64 ? (b & 7) + 9 : b - 48);
  }
  return out;
}
function oleBytes(e) {
  if (e.oleData instanceof Uint8Array) return e.oleData;
  if (typeof e.binaryData === 'string' && e.binaryData.length > 16) return hexToBytes(e.binaryData);
  if (e.binaryData instanceof Uint8Array) return e.binaryData;
  return null;
}

// The data starts with a small header (frame corners, then the size of the OLE object), then the compound file.
function frameCorners(bytes) {
  if (!bytes || bytes.length < 98) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pt = (o) => [dv.getFloat64(o, true), dv.getFloat64(o + 8, true), dv.getFloat64(o + 16, true)];
  const c = [pt(2), pt(26), pt(50), pt(74)]; // upper left, upper right, lower right, lower left
  if (!c.every(p => p.every(v => Number.isFinite(v) && Math.abs(v) < 1e12))) return null;
  return c;
}

// pick the best picture from the compound file
function pictureFromCfb(cfb) {
  const streams = cfb.entries.filter(x => x.type === 'stream');
  const pres = streams.filter(x => /^\u0002OlePres\d{3}$/.test(x.name)).map(x => readOlePresentation(cfb.stream(x))).filter(Boolean);
  const rank = (p) => (p.aspect === 1 ? 0 : 10) + ({ 14: 0, 3: 1, 8: 2, 2: 3 }[p.format] ?? 5);
  pres.sort((a, b) => rank(a) - rank(b));
  for (const p of pres) {
    if (!p.data || !p.data.length) continue;
    const pic = readPicture(p.data, { cx: p.width, cy: p.height });
    if (pic && pic.items.length) return pic;
  }
  // native data of packaged pictures (Paintbrush: size + BMP file), CONTENTS streams, any stream that is a picture
  for (const x of streams) {
    let d = cfb.stream(x);
    if (!d || d.length < 16) continue;
    if (/^\u0001Ole10Native$/.test(x.name)) d = d.subarray(4);
    if (!sniffPicture(d)) continue;
    const pic = readPicture(d, {});
    if (pic && pic.items.length) return pic;
  }
  return null;
}

// Parse once per entity. Returns { pic, corners } or { error }.
export function decodeOle(e) {
  if (e.__ole) return e.__ole;
  let res;
  try {
    const bytes = oleBytes(e);
    if (!bytes || !bytes.length) res = { error: 'no data' };
    else {
      const at = findCfb(bytes, 0, 4096);
      let pic = null;
      if (at >= 0) pic = pictureFromCfb(readCfb(bytes.subarray(at)));
      else if (sniffPicture(bytes)) pic = readPicture(bytes, {});
      res = pic ? { pic, corners: frameCorners(bytes) } : { error: 'no picture' };
    }
  } catch (err) { res = { error: err.message || 'unreadable' }; }
  try { Object.defineProperty(e, '__ole', { value: res, enumerable: false, configurable: true }); } catch (er) { /* frozen object */ }
  return res;
}

// Parse every OLE2FRAME in the database (top level and block definitions).
// Returns { total, failed, strings } so the caller can load fonts and warn about objects it cannot show.
export function prepareOleFrames(db) {
  const out = { total: 0, failed: 0, strings: [] };
  const seen = new Set();
  const visit = (e) => {
    if (!e || (e.type !== 'OLE2FRAME' && e.type !== 'OLEFRAME') || seen.has(e)) return;
    seen.add(e); out.total++;
    if (e.type === 'OLEFRAME') { out.failed++; return; }
    const r = decodeOle(e);
    if (r.error) out.failed++; else out.strings.push(...r.pic.strings);
  };
  for (const e of db.entities || []) visit(e);
  for (const b of (db.tables && db.tables.BLOCK_RECORD && db.tables.BLOCK_RECORD.entries) || []) for (const e of b.entities || []) visit(e);
  return out;
}

// Build the display primitive. toWorld(x, y, z) maps entity coordinates to world (WCS / paper) coordinates.
// Returns null when the object has no picture we can draw.
export function olePrimitive(e, fonts, toWorld) {
  const r = decodeOle(e);
  if (r.error) return null;
  const { pic } = r;
  let c = r.corners;
  if (!c) {
    const a = e.leftUpPoint, b = e.rightDownPoint;
    if (!a || !b) return null;
    c = [[a.x, a.y, a.z || 0], [b.x, a.y, a.z || 0], [b.x, b.y, b.z || 0], [a.x, b.y, a.z || 0]];
  }
  const corners = [toWorld(...c[0]), toWorld(...c[1]), toWorld(...c[3])]; // upper left, upper right, lower left
  const groups = [];
  let cur = null;
  const strings = [];
  for (const it of pic.items) {
    if (!cur || cur.clipId !== it.clip) { cur = { clipId: it.clip, clip: it.clip >= 0 ? pic.clips[it.clip] : null, items: [] }; groups.push(cur); }
    if (it.k === 'fill') cur.items.push({ k: 'path', d: it.d, fill: it.rgb, stroke: null, evenodd: it.evenodd });
    else if (it.k === 'stroke') cur.items.push({ k: 'path', d: it.d, fill: null, stroke: it.rgb, lw: it.lw, dash: it.dash, cap: it.cap, join: it.join });
    else if (it.k === 'image') cur.items.push(it);
    else if (it.k === 'text') { textItems(cur.items, it, fonts); strings.push(it.s); }
  }
  return { t: 'ole', corners, frame: pic.frame, groups, strings };
}

// One metafile text call -> text runs in our fonts. Characters stay exactly as written; the font is substituted,
// sized to the cap height of the original font and fitted to the advance width the metafile gives.
function textItems(out, it, fonts) {
  const key = fonts.pick(it.face, it.weight >= 600);
  const fm = fonts.metrics(key);
  const orig = faceMetrics(it.face);
  const em = it.em * (orig.cap > 0 && fm.cap > 0 ? orig.cap / fm.cap : 1);
  const runs = fonts.runs(it.s, key);
  let natural = 0;
  for (const rn of runs) natural += fonts.width(rn.s, rn.key) * em;
  let sx = 1;
  if (it.dxW != null && natural > 1e-9) sx = Math.max(0.25, Math.min(4, it.dxW / natural));
  const W = natural * sx;
  const shift = it.halign === 1 ? -W / 2 : it.halign === 2 ? -W : 0;
  const { dir, up } = it;
  const skew = it.italic ? 0.21 : 0;
  let x = shift;
  for (const rn of runs) {
    const w = fonts.width(rn.s, rn.key) * em * sx;
    out.push({
      k: 'text', s: rn.s, font: rn.key, rgb: it.rgb,
      org: [it.x + dir[0] * x, it.y + dir[1] * x],
      ax: [dir[0] * em * sx, dir[1] * em * sx],
      ay: [(up[0] + dir[0] * skew) * em, (up[1] + dir[1] * skew) * em],
    });
    x += w;
  }
  const line = (v) => {
    const a = [it.x + dir[0] * shift + up[0] * v, it.y + dir[1] * shift + up[1] * v];
    out.push({ k: 'path', d: [0, a[0], a[1], 1, a[0] + dir[0] * W, a[1] + dir[1] * W], fill: null, stroke: it.rgb, lw: Math.max(it.em * 0.06, 0.5), cap: 'butt', join: 'miter' });
  };
  if (it.underline) line(-it.em * 0.12);
  if (it.strike) line(it.em * 0.3);
}
