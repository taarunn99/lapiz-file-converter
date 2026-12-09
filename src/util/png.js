// Minimal PNG encoder (RGBA or RGB, 8 bit) using fflate zlib.
import { zlibSync, Zlib } from 'fflate';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function encodePNG(rgba, width, height, { alpha = true, dpi = 0 } = {}) {
  const ch = alpha ? 4 : 3;
  const raw = new Uint8Array((width * ch + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0;
    const row = y * width * 4;
    if (alpha) { raw.set(rgba.subarray(row, row + width * 4), o); o += width * 4; }
    else for (let x = 0; x < width; x++) { const i = row + x * 4; raw[o++] = rgba[i]; raw[o++] = rgba[i + 1]; raw[o++] = rgba[i + 2]; }
  }
  const idat = zlibSync(raw, { level: 6 });
  const chunks = [];
  const chunk = (type, data) => {
    const b = new Uint8Array(12 + data.length);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.set(data, 8);
    dv.setUint32(8 + data.length, crc32(b, 4, 8 + data.length));
    chunks.push(b);
  };
  const ihdr = new Uint8Array(13); const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  chunk('IHDR', ihdr);
  if (dpi) { const p = new Uint8Array(9); const d = new DataView(p.buffer); const ppm = Math.round(dpi / 0.0254); d.setUint32(0, ppm); d.setUint32(4, ppm); p[8] = 1; chunk('pHYs', p); }
  chunk('IDAT', idat);
  chunk('IEND', new Uint8Array(0));
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  const total = 8 + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total); out.set(sig, 0);
  let p = 8; for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

// ---- streaming encoder for very large pictures (PNG export in tiles, src/engine.js) ----
const SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
function makeChunk(type, data) {
  const b = new Uint8Array(12 + data.length);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
  b.set(data, 8);
  dv.setUint32(8 + data.length, crc32(b, 4, 8 + data.length));
  return b;
}
// pHYs chunk: pixels per metre from DPI (unit 1 = metre)
function physChunk(dpi) {
  const p = new Uint8Array(9); const d = new DataView(p.buffer); const ppm = Math.round(dpi / 0.0254);
  d.setUint32(0, ppm); d.setUint32(4, ppm); p[8] = 1;
  return makeChunk('pHYs', p);
}

// Rows are added top to bottom from RGBA pixels (written as RGB when alpha is false) and compressed as they come,
// so the whole picture is never held in memory. finish() returns the file as a list of byte arrays.
export class PNGEncoder {
  constructor(width, height, { alpha = true, dpi = 0, level = 6 } = {}) {
    this.width = width; this.height = height; this.ch = alpha ? 4 : 3; this.rows = 0;
    const ihdr = new Uint8Array(13); const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2;
    this.parts = [SIG, makeChunk('IHDR', ihdr)];
    if (dpi) this.parts.push(physChunk(dpi));
    this.rowLen = width * this.ch + 1;
    this.batchRows = Math.max(1, Math.floor((4 << 20) / this.rowLen));
    this.batch = new Uint8Array(this.rowLen * this.batchRows);
    this.n = 0;
    this.z = new Zlib({ level }, (data) => { if (data && data.length) this.parts.push(makeChunk('IDAT', data)); });
  }
  // rgba: pixel rows of this.width pixels, stride bytes apart
  addRows(rgba, rows, stride = this.width * 4) {
    const w = this.width, ch = this.ch, b = this.batch;
    for (let r = 0; r < rows; r++) {
      let o = this.n * this.rowLen;
      b[o++] = 0; // filter: none
      const s = r * stride;
      if (ch === 4) b.set(rgba.subarray(s, s + w * 4), o);
      else for (let i = s, e = s + w * 4; i < e; i += 4) { b[o++] = rgba[i]; b[o++] = rgba[i + 1]; b[o++] = rgba[i + 2]; }
      if (++this.n === this.batchRows) { this.z.push(b.subarray(0, this.n * this.rowLen), false); this.n = 0; }
    }
    this.rows += rows;
  }
  finish() {
    if (this.rows !== this.height) throw new Error('PNG: ' + this.rows + ' of ' + this.height + ' rows written');
    this.z.push(this.batch.subarray(0, this.n * this.rowLen), true);
    this.n = 0; this.batch = null;
    this.parts.push(makeChunk('IEND', new Uint8Array(0)));
    return this.parts;
  }
}

// Adds a pHYs (resolution) chunk after IHDR to an existing PNG file, unless it has one.
export function pngWithDpi(png, dpi) {
  const b = png instanceof Uint8Array ? png : new Uint8Array(png);
  if (!dpi || b.length < 33 || b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return b;
  for (let p = 8; p + 8 <= b.length;) { // look for an existing pHYs before the image data
    const len = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
    const t = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    if (t === 'pHYs') return b;
    if (t === 'IDAT' || t === 'IEND') break;
    p += 12 + len;
  }
  const c = physChunk(dpi);
  const out = new Uint8Array(b.length + c.length);
  out.set(b.subarray(0, 33), 0); out.set(c, 33); out.set(b.subarray(33), 33 + c.length);
  return out;
}
