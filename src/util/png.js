// Minimal PNG encoder (RGBA or RGB, 8 bit) using fflate zlib.
import { zlibSync } from 'fflate';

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
