// PDF implementation of the 2D drawing device (see src/CONTRACT.md) on top of pdf-lib.
// Content is written as raw PDF operators (mm user space via CTM) and flate compressed.
import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { encodePNG } from '../util/png.js';

const MM = 72 / 25.4;
const CAPS = { butt: 0, round: 1, square: 2 };
const JOINS = { miter: 0, round: 1, bevel: 2 };

function n(v) {
  // compact number formatting (4 decimals), no exponent
  if (!isFinite(v)) return '0';
  const r = Math.round(v * 10000) / 10000;
  if (r === 0) return '0';
  let s = r.toFixed(4);
  if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}
const c255 = (v) => n(Math.max(0, Math.min(255, v)) / 255);

export class PdfDevice {
  constructor(pdfDoc, fontSet) {
    this.doc = pdfDoc;
    this.fonts = fontSet;
    this.doc.registerFontkit(fontkit);
    this.embedded = new Map(); // fontKey -> Promise<PDFFont> | PDFFont
    this.gsCache = new Map(); // alpha key -> ref
    this.page = null;
    this.buf = [];
    this.pending = []; // async work (font embedding) per page
    this.fontNames = null; // per page: fontKey -> PDFName
    this.gsNames = null;
    this.imgCount = 0;
    this.state = null;
    this.stack = [];
  }

  // Fonts must be embedded before text is written (encodeText needs the PDFFont). Call prepareFonts(keys) up front,
  // or rely on text() which embeds synchronously from the cached promise result (see ensureFont).
  async prepareFonts(keys) {
    for (const k of keys) await this._font(k);
  }
  async _font(key) {
    let f = this.embedded.get(key);
    if (f) return f;
    const meta = this.fonts.fonts[key] || this.fonts.fonts.sans;
    const p = this.doc.embedFont(meta.bytes, { subset: true }).then((font) => {
      // pdf-lib's built-in TrueType subsetter drops glyphs for some fonts; use our own glyph-preserving subsetter
      const emb = font.embedder;
      if (emb && emb.glyphIdMap && isTrueType(meta.bytes)) {
        emb.serializeFont = async () => {
          const order = [0];
          for (const [orig, sid] of emb.glyphIdMap) order[sid] = orig;
          for (let i = 0; i < order.length; i++) if (order[i] === undefined) order[i] = 0;
          try { return subsetTTF(meta.bytes, order); } catch (e) { return meta.bytes; }
        };
      }
      return font;
    });
    this.embedded.set(key, p);
    f = await p;
    this.embedded.set(key, f);
    return f;
  }

  begin(widthMM, heightMM) {
    this.page = this.doc.addPage([widthMM * MM, heightMM * MM]);
    this.buf = [];
    this.fontNames = new Map();
    this.gsNames = new Map();
    this.state = { stroke: null, fill: null, lw: null, dash: null, cap: null, join: null, alpha: 1 };
    this.stack = [];
    this.buf.push(`${n(MM)} 0 0 ${n(MM)} 0 0 cm 1 j 1 J`);
    this.state.join = 1; this.state.cap = 1;
  }

  save() { this.buf.push('q'); this.stack.push({ ...this.state }); }
  restore() { this.buf.push('Q'); this.state = this.stack.pop() || { stroke: null, fill: null, lw: null, dash: null, cap: null, join: null, alpha: 1 }; }

  _ops(ops) {
    const b = [];
    let i = 0;
    const L = ops.length;
    while (i < L) {
      const op = ops[i];
      if (op === 0) { b.push(n(ops[i + 1]) + ' ' + n(ops[i + 2]) + ' m'); i += 3; }
      else if (op === 1) { b.push(n(ops[i + 1]) + ' ' + n(ops[i + 2]) + ' l'); i += 3; }
      else if (op === 2) { b.push(n(ops[i + 1]) + ' ' + n(ops[i + 2]) + ' ' + n(ops[i + 3]) + ' ' + n(ops[i + 4]) + ' ' + n(ops[i + 5]) + ' ' + n(ops[i + 6]) + ' c'); i += 7; }
      else if (op === 3) { b.push('h'); i += 1; }
      else break;
    }
    return b.join('\n');
  }

  clip(ops, evenodd) {
    if (!ops || !ops.length) return;
    this.buf.push(this._ops(ops) + (evenodd ? ' W* n' : ' W n'));
  }

  _gsName(a, page = this.page, gsNames = this.gsNames) {
    const key = Math.round(Math.max(0, Math.min(1, a)) * 1000) / 1000;
    let ref = this.gsCache.get(key);
    if (!ref) {
      const dict = this.doc.context.obj({ Type: 'ExtGState', CA: key, ca: key });
      ref = this.doc.context.register(dict);
      this.gsCache.set(key, ref);
    }
    let name = gsNames.get(key);
    if (!name) { name = page.node.newExtGState('GS', ref); gsNames.set(key, name); }
    return name;
  }
  _alpha(a) {
    a = Math.max(0, Math.min(1, a == null ? 1 : a));
    if (a === this.state.alpha) return;
    this.buf.push(this._gsName(a).toString() + ' gs');
    this.state.alpha = a;
  }

  _strokeColor(c) {
    const k = c.join(',');
    if (this.state.stroke === k) return;
    this.buf.push(`${c255(c[0])} ${c255(c[1])} ${c255(c[2])} RG`);
    this.state.stroke = k;
  }
  _fillColor(c) {
    const k = c.join(',');
    if (this.state.fill === k) return;
    this.buf.push(`${c255(c[0])} ${c255(c[1])} ${c255(c[2])} rg`);
    this.state.fill = k;
  }

  path(ops, style = {}) {
    if (!ops || !ops.length) return;
    const stroke = style.stroke, fill = style.fill;
    if (!stroke && !fill) return;
    this._alpha(style.alpha == null ? 1 : style.alpha);
    if (stroke) {
      this._strokeColor(stroke);
      const lw = Math.max(0.05, style.lw || 0);
      if (this.state.lw !== lw) { this.buf.push(n(lw) + ' w'); this.state.lw = lw; }
      const cap = CAPS[style.cap || 'round'] ?? 1, join = JOINS[style.join || 'round'] ?? 1;
      if (this.state.cap !== cap) { this.buf.push(cap + ' J'); this.state.cap = cap; }
      if (this.state.join !== join) { this.buf.push(join + ' j'); this.state.join = join; }
      let dk = 'none';
      let dash = null;
      if (style.dash && style.dash.length) {
        dash = style.dash.map(v => Math.max(0, v));
        if (dash.every(v => v === 0)) dash = null;
      }
      if (dash) dk = dash.map(n).join(' ') + '|' + n(style.phase || 0);
      if (this.state.dash !== dk) {
        this.buf.push(dash ? `[${dash.map(n).join(' ')}] ${n(style.phase || 0)} d` : '[] 0 d');
        this.state.dash = dk;
      }
    }
    if (fill) this._fillColor(fill);
    const p = this._ops(ops);
    let op;
    if (fill && stroke) op = style.evenodd ? 'B*' : 'B';
    else if (fill) op = style.evenodd ? 'f*' : 'f';
    else op = 'S';
    this.buf.push(p + ' ' + op);
  }

  text(str, fontKey, m, rgb, alpha) {
    if (!str) return;
    let f = this.embedded.get(fontKey);
    if (!f || typeof f.then === 'function') {
      // not yet embedded: queue an async write slot
      const slot = this.buf.length;
      this.buf.push('');
      const page = this.page, fontNames = this.fontNames, gsNames = this.gsNames;
      const st = { ...this.state };
      const gs = this._gsName(alpha == null ? 1 : alpha, page, gsNames);
      this.pending.push(this._font(fontKey).then((font) => {
        this.buf[slot] = this._textOps(font, fontKey, str, m, rgb, alpha, page, fontNames, st, true, gs);
      }));
      return;
    }
    this.buf.push(this._textOps(f, fontKey, str, m, rgb, alpha, this.page, this.fontNames, this.state, false));
  }

  _textOps(font, fontKey, str, m, rgb, alpha, page, fontNames, st, isolated, gs) {
    let name = fontNames.get(fontKey);
    if (!name) { name = page.node.newFontDictionary('F', font.ref); fontNames.set(fontKey, name); }
    let hex;
    try { hex = font.encodeText(str).toString(); } catch (e) { return ''; }
    const parts = [];
    if (isolated) { parts.push('q'); if (gs) parts.push(gs.toString() + ' gs'); }
    const a = alpha == null ? 1 : alpha;
    if (!isolated) this._alpha(a);
    if (!isolated) this._fillColor(rgb);
    else parts.push(`${c255(rgb[0])} ${c255(rgb[1])} ${c255(rgb[2])} rg`);
    parts.push(`BT ${name.toString()} 1 Tf ${n(m[0])} ${n(m[1])} ${n(m[2])} ${n(m[3])} ${n(m[4])} ${n(m[5])} Tm ${hex} Tj ET`);
    if (isolated) parts.push('Q');
    void st;
    return parts.join(' ');
  }

  image(img, m) {
    const png = encodePNG(img.rgba, img.w, img.h, { alpha: true });
    const slot = this.buf.length;
    this.buf.push('');
    const page = this.page;
    this.pending.push(this.doc.embedPng(png).then((pimg) => {
      const name = page.node.newXObject('Im', pimg.ref);
      this.buf[slot] = `q ${n(m[0])} ${n(m[1])} ${n(m[2])} ${n(m[3])} ${n(m[4])} ${n(m[5])} cm ${name.toString()} Do Q`;
    }));
  }

  async end() {
    if (this.pending.length) { await Promise.all(this.pending); this.pending = []; }
    const content = this.buf.join('\n');
    const stream = this.doc.context.flateStream(content);
    const ref = this.doc.context.register(stream);
    this.page.node.addContentStream(ref);
    this.buf = [];
  }
}

// helper: build a PDF with drawFn(device) (may call device.begin/end multiple times; must await end())
export async function buildPdf(fontSet, drawFn, { title, producer } = {}) {
  const doc = await PDFDocument.create();
  doc.setProducer(producer || 'Lapiz File Converter');
  doc.setCreator('Lapiz File Converter');
  if (title) doc.setTitle(title);
  const dev = new PdfDevice(doc, fontSet);
  await drawFn(dev);
  return doc.save({ useObjectStreams: true });
}

export { PDFName, PDFNumber };


// ---------------- TrueType subsetter (keeps glyph order given by `order`: newId -> originalId) ----------------
function isTrueType(bytes) {
  const v = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
  if (v !== 0x00010000 && v !== 0x74727565) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const num = dv.getUint16(4);
  for (let i = 0; i < num; i++) {
    const o = 12 + i * 16;
    const tag = String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (tag === 'glyf') return true;
  }
  return false;
}

export function subsetTTF(bytes, order) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = dv.getUint16(4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16;
    const tag = String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    tables[tag] = { off: dv.getUint32(o + 8), len: dv.getUint32(o + 12) };
  }
  const T = (tag) => tables[tag] ? bytes.subarray(tables[tag].off, tables[tag].off + tables[tag].len) : null;
  const head = T('head'), hhea = T('hhea'), maxp = T('maxp'), loca = T('loca'), glyf = T('glyf'), hmtx = T('hmtx');
  if (!head || !hhea || !maxp || !loca || !glyf || !hmtx) throw new Error('missing tables');
  const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const longLoca = hdv.getInt16(50) === 1;
  const numGlyphs = new DataView(maxp.buffer, maxp.byteOffset, maxp.byteLength).getUint16(4);
  const numH = new DataView(hhea.buffer, hhea.byteOffset, hhea.byteLength).getUint16(34);
  const ldv = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
  const locaAt = (g) => longLoca ? ldv.getUint32(g * 4) : ldv.getUint16(g * 2) * 2;
  const glyphData = (g) => {
    if (g < 0 || g >= numGlyphs) return new Uint8Array(0);
    const a = locaAt(g), b = locaAt(g + 1);
    return b > a ? glyf.subarray(a, b) : new Uint8Array(0);
  };
  // closure over composite components
  const list = order.slice();
  const map = new Map();
  list.forEach((g, i) => { if (!map.has(g)) map.set(g, i); });
  for (let i = 0; i < list.length; i++) {
    const d = glyphData(list[i]);
    if (d.length < 10) continue;
    const gdv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (gdv.getInt16(0) >= 0) continue;
    let p = 10;
    for (let guard = 0; guard < 64 && p + 4 <= d.length; guard++) {
      const flags = gdv.getUint16(p), gi = gdv.getUint16(p + 2);
      if (!map.has(gi)) { map.set(gi, list.length); list.push(gi); }
      p += 4 + ((flags & 1) ? 4 : 2) + ((flags & 8) ? 2 : (flags & 0x40) ? 4 : (flags & 0x80) ? 8 : 0);
      if (!(flags & 0x20)) break;
    }
  }
  const n = list.length;
  // glyf + loca
  const parts = []; const offs = [0]; let total = 0;
  for (let i = 0; i < n; i++) {
    const src = glyphData(list[i]);
    let d = src;
    if (src.length >= 10) {
      const gdv = new DataView(src.buffer, src.byteOffset, src.byteLength);
      if (gdv.getInt16(0) < 0) {
        d = new Uint8Array(src); // copy, remap component ids
        const ddv = new DataView(d.buffer);
        let p = 10;
        for (let guard = 0; guard < 64 && p + 4 <= d.length; guard++) {
          const flags = ddv.getUint16(p), gi = ddv.getUint16(p + 2);
          ddv.setUint16(p + 2, map.get(gi) ?? 0);
          p += 4 + ((flags & 1) ? 4 : 2) + ((flags & 8) ? 2 : (flags & 0x40) ? 4 : (flags & 0x80) ? 8 : 0);
          if (!(flags & 0x20)) break;
        }
      }
    }
    const pad = (4 - (d.length % 4)) % 4;
    parts.push(d); if (pad) parts.push(new Uint8Array(pad));
    total += d.length + pad; offs.push(total);
  }
  const newGlyf = concat(parts, total);
  const newLoca = new Uint8Array((n + 1) * 4); const nl = new DataView(newLoca.buffer);
  offs.forEach((v, i) => nl.setUint32(i * 4, v));
  // hmtx
  const mdv = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength);
  const newHmtx = new Uint8Array(n * 4); const nh = new DataView(newHmtx.buffer);
  for (let i = 0; i < n; i++) {
    const g = list[i];
    let aw, lsb;
    if (g < numH) { aw = mdv.getUint16(g * 4); lsb = mdv.getInt16(g * 4 + 2); }
    else { aw = mdv.getUint16((numH - 1) * 4); const o = numH * 4 + (g - numH) * 2; lsb = o + 2 <= hmtx.length ? mdv.getInt16(o) : 0; }
    nh.setUint16(i * 4, aw); nh.setInt16(i * 4 + 2, lsb);
  }
  const newHead = new Uint8Array(head); const nhd = new DataView(newHead.buffer);
  nhd.setUint32(8, 0); nhd.setInt16(50, 1);
  const newHhea = new Uint8Array(hhea); new DataView(newHhea.buffer).setUint16(34, n);
  const newMaxp = new Uint8Array(maxp); new DataView(newMaxp.buffer).setUint16(4, n);
  const post = T('post');
  let newPost = null;
  if (post && post.length >= 32) { newPost = new Uint8Array(post.subarray(0, 32)); new DataView(newPost.buffer).setUint32(0, 0x00030000); }
  // minimal cmap (format 4, only the terminating segment)
  const cmap = new Uint8Array(12 + 24); const cdv = new DataView(cmap.buffer);
  cdv.setUint16(0, 0); cdv.setUint16(2, 1); cdv.setUint16(4, 3); cdv.setUint16(6, 1); cdv.setUint32(8, 12);
  cdv.setUint16(12, 4); cdv.setUint16(14, 24); cdv.setUint16(16, 0); cdv.setUint16(18, 2); cdv.setUint16(20, 2); cdv.setUint16(22, 0); cdv.setUint16(24, 0);
  cdv.setUint16(26, 0xffff); cdv.setUint16(28, 0); cdv.setUint16(30, 0xffff); cdv.setInt16(32, 1); cdv.setUint16(34, 0);
  const out = { head: newHead, hhea: newHhea, maxp: newMaxp, loca: newLoca, glyf: newGlyf, hmtx: newHmtx, cmap };
  if (newPost) out.post = newPost;
  for (const keep of ['OS/2', 'cvt ', 'fpgm', 'prep', 'gasp']) { const t = T(keep); if (t) out[keep] = t; }
  const nm = T('name'); if (nm && nm.length < 65536) out.name = nm;
  return assembleSfnt(out);
}

function concat(parts, total) {
  const out = new Uint8Array(total); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function checksum(d) {
  let sum = 0;
  const n = Math.ceil(d.length / 4);
  for (let i = 0; i < n; i++) {
    const v = ((d[i * 4] || 0) << 24 | (d[i * 4 + 1] || 0) << 16 | (d[i * 4 + 2] || 0) << 8 | (d[i * 4 + 3] || 0)) >>> 0;
    sum = (sum + v) >>> 0;
  }
  return sum;
}

function assembleSfnt(tables) {
  const tags = Object.keys(tables).sort();
  const num = tags.length;
  let es = 1, sr = 0; while (es * 2 <= num) { es *= 2; sr++; }
  const headerLen = 12 + num * 16;
  let total = headerLen;
  const offsets = {};
  for (const t of tags) { offsets[t] = total; total += tables[t].length + ((4 - (tables[t].length % 4)) % 4); }
  const out = new Uint8Array(total); const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000); dv.setUint16(4, num); dv.setUint16(6, es * 16); dv.setUint16(8, sr); dv.setUint16(10, num * 16 - es * 16);
  tags.forEach((t, i) => {
    const o = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[o + k] = t.charCodeAt(k);
    dv.setUint32(o + 4, checksum(tables[t]));
    dv.setUint32(o + 8, offsets[t]);
    dv.setUint32(o + 12, tables[t].length);
    out.set(tables[t], offsets[t]);
  });
  // head checkSumAdjustment
  const adj = (0xB1B0AFBA - checksum(out)) >>> 0;
  dv.setUint32(offsets.head + 8, adj);
  return out;
}
