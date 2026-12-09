// PDF implementation of the 2D drawing device (see src/CONTRACT.md) on top of pdf-lib.
// Content is written as raw PDF operators (mm user space via CTM) and flate compressed.
//
// Size and speed measures (none of them changes what is drawn):
// - coordinates are written with 0.001 mm precision without trailing zeros (dash arrays, line widths, text and
//   image matrices keep 0.0001 mm);
// - graphics state operators are only written when the value changes;
// - subpaths and text that lie completely outside the current clip region (viewport rectangle or clip polygon,
//   hatch boundary, sheet) are not written; degenerate subpaths are dropped when the line cap would not paint them;
// - dashed hatch pattern lines whose dashes all fall outside the clip region are dropped, the others are shortened
//   by whole dash periods;
// - hatch pattern lines (style.hatch, drawn inside the hatch boundary clip) are written per line family in a
//   rotated frame where each line is horizontal; solid pattern lines then run between whole millimetres and dashed
//   lines end on a whole millimetre (the extra length lies outside the boundary, so the clip removes it);
// - fonts are subset (named TAG+Name) and the content stream is compressed with the native CompressionStream
//   when available (pako otherwise).
import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { encodePNG } from '../util/png.js';

const MM = 72 / 25.4;
const CAPS = { butt: 0, round: 1, square: 2 };
const JOINS = { miter: 0, round: 1, bevel: 2 };

const P10 = [1, 10, 100, 1000, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9];
const ZEROS = ['', '0', '00', '000', '0000', '00000', '000000', '0000000', '00000000', '000000000'];
// Plain decimal with at most d decimals, no exponent, no trailing zeros.
export function fmt(v, d) {
  if (!isFinite(v)) return '0';
  if (v >= 1e12 || v <= -1e12) return (v < 0 ? '-' : '') + Math.min(Math.round(Math.abs(v)), 1e20).toFixed(0);
  const p = P10[d];
  let r = Math.round(v * p);
  if (r === 0) return '0';
  let s = '';
  if (r < 0) { s = '-'; r = -r; }
  const ip = Math.floor(r / p);
  let fp = r - ip * p;
  s += ip;
  if (fp === 0) return s;
  let dd = d;
  while (fp % 10 === 0) { fp /= 10; dd--; }
  const fs = '' + fp;
  return s + '.' + ZEROS[dd - fs.length] + fs;
}
const n = (v) => fmt(v, 4); // dash arrays, line widths, colours, text and image matrices
const c3 = (v) => fmt(v, 3); // path coordinates in mm (0.001 mm)
const c255 = (v) => n(Math.max(0, Math.min(255, v)) / 255);

const FRAME_MIN_LINES = 4; // hatch line families with fewer lines are written in page coordinates

function newState() { return { stroke: null, fill: null, lw: null, dash: null, cap: null, join: null, alpha: 1 }; }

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
    this.clipBox = null; // [x0, y0, x1, y1] bounding box of the current clip region (page mm)
    this.hatchClip = false; // a hatch boundary clip is active at this save level
    this.clipPoly = null; // vertices of a non rectangular viewport clip polygon (straight edges), for culling
  }

  // Fonts must be embedded before text is written (encodeText needs the PDFFont). Call prepareFonts(keys) up front,
  // or rely on text() which embeds asynchronously (see text()).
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
        // subset fonts are named TAG+Name (PDF 9.6.4); the tag differs per font of the document
        if (emb.fontName && !emb.customName) emb.customName = subsetTag(this.tagCount = (this.tagCount || 0) + 1) + '+' + String(emb.fontName).replace(/[^\x21-\x7e]|[()<>[\]{}/%#]/g, '');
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
    this.state = newState();
    this.stack = [];
    this.clipBox = [0, 0, widthMM, heightMM];
    this.hatchClip = false;
    this.clipPoly = null;
    this.buf.push(`${n(MM)} 0 0 ${n(MM)} 0 0 cm 1 j 1 J`);
    this.state.join = 1; this.state.cap = 1;
  }

  save() {
    this.buf.push('q');
    this.stack.push({ state: { ...this.state }, clipBox: this.clipBox, hatchClip: this.hatchClip, clipPoly: this.clipPoly });
  }
  restore() {
    this.buf.push('Q');
    const s = this.stack.pop();
    if (s) { this.state = s.state; this.clipBox = s.clipBox; this.hatchClip = s.hatchClip; this.clipPoly = s.clipPoly; }
    else { this.state = newState(); this.clipBox = this.page ? [0, 0, this.page.getWidth() / MM, this.page.getHeight() / MM] : null; this.hatchClip = false; this.clipPoly = null; }
  }

  _ops(ops, from = 0, to = ops.length) {
    let s = '';
    let i = from;
    const L = to;
    while (i < L) {
      const op = ops[i];
      if (op === 0) { s += (s ? '\n' : '') + c3(ops[i + 1]) + ' ' + c3(ops[i + 2]) + ' m'; i += 3; }
      else if (op === 1) { s += (s ? '\n' : '') + c3(ops[i + 1]) + ' ' + c3(ops[i + 2]) + ' l'; i += 3; }
      else if (op === 2) { s += (s ? '\n' : '') + c3(ops[i + 1]) + ' ' + c3(ops[i + 2]) + ' ' + c3(ops[i + 3]) + ' ' + c3(ops[i + 4]) + ' ' + c3(ops[i + 5]) + ' ' + c3(ops[i + 6]) + ' c'; i += 7; }
      else if (op === 3) { s += (s ? '\n' : '') + 'h'; i += 1; }
      else break;
    }
    return s;
  }

  // true when the bounding box of ops lies completely outside the current clip region (nothing of it can show)
  isOutside(ops, margin = 0) {
    const b = opsBox(ops, 0, ops.length);
    if (!b) return true;
    return this._boxOutside(b[0] - margin, b[1] - margin, b[2] + margin, b[3] + margin);
  }
  // nothing can show: the clip region is empty
  isClipEmpty() { const c = this.clipBox; return !c || !(c[0] <= c[2] && c[1] <= c[3]); }
  // true when the box [x0, y0, x1, y1] lies completely outside the current clip region
  _boxOutside(x0, y0, x1, y1) {
    const c = this.clipBox;
    if (!c || x1 < c[0] || x0 > c[2] || y1 < c[1] || y0 > c[3] || !(c[0] <= c[2] && c[1] <= c[3])) return true;
    return this.clipPoly ? boxOutsidePolygon(x0, y0, x1, y1, this.clipPoly) : false;
  }

  clip(ops, evenodd) {
    if (!ops || !ops.length) return;
    this.buf.push(this._ops(ops) + (evenodd ? ' W* n' : ' W n'));
    const b = opsBox(ops, 0, ops.length), c = this.clipBox;
    if (b && c) this.clipBox = [Math.max(c[0], b[0]), Math.max(c[1], b[1]), Math.min(c[2], b[2]), Math.min(c[3], b[3])];
    if (evenodd) this.hatchClip = true;
    else if (!this.clipPoly) this.clipPoly = clipPolygon(ops);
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
  _alpha(a, out) {
    a = Math.max(0, Math.min(1, a == null ? 1 : a));
    if (a === this.state.alpha) return;
    out.push(this._gsName(a).toString() + ' gs');
    this.state.alpha = a;
  }
  _strokeColor(c, out) {
    const k = c[0] + ',' + c[1] + ',' + c[2];
    if (this.state.stroke === k) return;
    out.push(`${c255(c[0])} ${c255(c[1])} ${c255(c[2])} RG`);
    this.state.stroke = k;
  }
  _fillColor(c, out) {
    const k = c[0] + ',' + c[1] + ',' + c[2];
    if (this.state.fill === k) return;
    out.push(`${c255(c[0])} ${c255(c[1])} ${c255(c[2])} rg`);
    this.state.fill = k;
  }

  path(ops, style = {}) {
    if (!ops || !ops.length) return;
    const stroke = style.stroke, fill = style.fill;
    if (!stroke && !fill) return;
    const lw = stroke ? Math.max(0.05, style.lw || 0) : 0;
    const cap = stroke ? (CAPS[style.cap || 'round'] ?? 1) : 1, join = stroke ? (JOINS[style.join || 'round'] ?? 1) : 1;
    let dash = null;
    if (stroke && style.dash && style.dash.length) {
      dash = style.dash.map(v => Math.max(0, v));
      if (dash.every(v => v === 0)) dash = null;
    }
    const phase = dash ? style.phase || 0 : 0;
    // subpaths to keep: inside the clip region, and not degenerate unless a round cap paints a dot
    const margin = stroke ? lw * (join === 0 ? 5 : 1) + 0.01 : 0.01;
    const c = this.clipBox;
    const cx0 = c[0] - margin, cy0 = c[1] - margin, cx1 = c[2] + margin, cy1 = c[3] + margin;
    const dropDegenerate = !fill && cap !== 1;
    const empty = this.isClipEmpty(), poly = this.clipPoly;
    let keep = [];
    const L = ops.length;
    let i = 0;
    while (i < L) {
      const s = i;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      while (i < L) {
        const op = ops[i];
        if (op === 0 && i > s) break;
        if (op === 0 || op === 1) {
          const x = ops[i + 1], y = ops[i + 2];
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          i += 3;
        } else if (op === 2) {
          for (let k = 1; k < 7; k += 2) {
            const x = ops[i + k], y = ops[i + k + 1];
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          }
          i += 7;
        } else if (op === 3) i += 1;
        else { i = L; break; }
      }
      if (!(x0 <= x1)) continue;
      if (x1 < cx0 || x0 > cx1 || y1 < cy0 || y0 > cy1 || empty) continue;
      if (poly && boxOutsidePolygon(x0 - margin, y0 - margin, x1 + margin, y1 + margin, poly)) continue;
      if (dropDegenerate && x1 - x0 < 0.0005 && y1 - y0 < 0.0005) continue;
      keep.push(s, i);
    }
    if (!keep.length) return;
    // dashed hatch pattern lines: drop lines whose dashes all fall outside the clip region, shorten the others
    if (style.hatch && dash && !phase && this.hatchClip) {
      const r = this._trimDashed(ops, keep, dash, lw);
      ops = r.ops; keep = r.keep;
      if (!keep.length) return;
    }
    const alpha = style.alpha == null ? 1 : Math.max(0, Math.min(1, style.alpha));
    // graphics state changes
    const st = [];
    this._alpha(alpha, st);
    if (stroke) {
      this._strokeColor(stroke, st);
      if (this.state.lw !== lw) { st.push(n(lw) + ' w'); this.state.lw = lw; }
      if (this.state.cap !== cap) { st.push(cap + ' J'); this.state.cap = cap; }
      if (this.state.join !== join) { st.push(join + ' j'); this.state.join = join; }
      const dk = dash ? dash.map(n).join(' ') + '|' + n(phase) : 'none';
      if (this.state.dash !== dk) {
        st.push(dash ? `[${dash.map(n).join(' ')}] ${n(phase)} d` : '[] 0 d');
        this.state.dash = dk;
      }
    }
    if (fill) this._fillColor(fill, st);
    const opaqueStroke = stroke && !fill && alpha === 1;
    if (st.length) this.buf.push(st.join('\n'));
    // hatch pattern lines: rotated frames per line family
    let rest = keep;
    if (style.hatch && opaqueStroke && this.hatchClip && !phase) {
      rest = this._hatchFrames(ops, keep, dash);
      if (!rest.length) return;
    }
    let body = '';
    for (let k = 0; k < rest.length; k += 2) body += (body ? '\n' : '') + this._ops(ops, rest[k], rest[k + 1]);
    if (!body) return;
    let op;
    if (fill && stroke) op = style.evenodd ? 'B*' : 'B';
    else if (fill) op = style.evenodd ? 'f*' : 'f';
    else op = 'S';
    this.buf.push(body + ' ' + op);
  }

  // Dashed 2-point lines inside a hatch boundary clip: a line none of whose dashes reaches the clip region paints
  // nothing and is dropped; the others start whole dash periods later (same dash positions) and end at the region.
  _trimDashed(ops, keep, dash, lw) {
    const D = dash.map(v => +n(v)); // the dash array as written, so the positions match what viewers compute
    let per = 0;
    for (const v of D) per += v;
    if (!(per > 0)) return { ops, keep };
    const c = this.clipBox, m = lw + 0.01;
    const bx0 = c[0] - m, by0 = c[1] - m, bx1 = c[2] + m, by1 = c[3] + m;
    const out = [], k2 = [];
    for (let k = 0; k < keep.length; k += 2) {
      const s = keep[k], e = keep[k + 1];
      const x0 = ops[s + 1], y0 = ops[s + 2], x1 = ops[s + 4], y1 = ops[s + 5];
      const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
      if (e - s !== 6 || ops[s] !== 0 || ops[s + 3] !== 1 || !(len > 0)) {
        const o = out.length;
        for (let q = s; q < e; q++) out.push(ops[q]);
        k2.push(o, out.length);
        continue;
      }
      // part of the line inside the (widened) clip box: t in [t0, t1]
      let t0 = 0, t1 = 1, ok = true;
      const edge = (p, q) => {
        if (p === 0) { if (q < 0) ok = false; return; }
        const r = q / p;
        if (p < 0) { if (r > t1) ok = false; else if (r > t0) t0 = r; } else { if (r < t0) ok = false; else if (r < t1) t1 = r; }
      };
      edge(-dx, x0 - bx0); edge(dx, bx1 - x0); edge(-dy, y0 - by0); edge(dy, by1 - y0);
      if (!ok) continue;
      const lo = Math.max(0, t0 * len - m), hi = Math.min(len, t1 * len + m);
      if (hi - lo < per) {
        let vis = false;
        for (let p = Math.floor(lo / per) * per; p <= hi && !vis; p += per) {
          let off = p;
          for (let q = 0; q < D.length; q += 2) {
            if (off + D[q] >= lo && off <= hi) { vis = true; break; }
            off += D[q] + (D[q + 1] || 0);
          }
        }
        if (!vis) continue;
      }
      const sh = Math.floor(lo / per) * per;
      const ux = dx / len, uy = dy / len;
      const o = out.length;
      out.push(0, x0 + ux * sh, y0 + uy * sh, 1, hi >= len ? x1 : x0 + ux * hi, hi >= len ? y1 : y0 + uy * hi);
      k2.push(o, out.length);
    }
    return { ops: out, keep: k2 };
  }

  // Writes the 2-point subpaths of a hatch path in rotated frames (one per line direction) and returns the
  // [start, end] index pairs of the subpaths left for the caller. Runs inside the hatch boundary clip only:
  // pattern lines were trimmed to the boundary, so lengthening them outside it changes nothing that is visible.
  _hatchFrames(ops, keep, dash) {
    const period = dash ? dash.reduce((s, v) => s + v, 0) : 0;
    const fams = new Map();
    const rest = [];
    for (let k = 0; k < keep.length; k += 2) {
      const s = keep[k], e = keep[k + 1];
      if (e - s !== 6 || ops[s] !== 0 || ops[s + 3] !== 1) { rest.push(s, e); continue; }
      const dx = ops[s + 4] - ops[s + 1], dy = ops[s + 5] - ops[s + 2];
      const len = Math.hypot(dx, dy);
      if (!(len > 0.001)) { rest.push(s, e); continue; }
      const key = Math.round(Math.atan2(dy, dx) * 1e5);
      let f = fams.get(key);
      if (!f) { f = []; fams.set(key, f); }
      f.push(s);
    }
    const out = [];
    for (const f of fams.values()) {
      if (f.length < FRAME_MIN_LINES) { for (const s of f) rest.push(s, s + 6); continue; }
      const s0 = f[0];
      const ang = Math.atan2(ops[s0 + 5] - ops[s0 + 2], ops[s0 + 4] - ops[s0 + 1]);
      const ca = Math.round(Math.cos(ang) * 1e8) / 1e8, sa = Math.round(Math.sin(ang) * 1e8) / 1e8;
      const ox = Math.round(ops[s0 + 1] * 1000) / 1000, oy = Math.round(ops[s0 + 2] * 1000) / 1000;
      let body = `q ${fmt(ca, 8)} ${fmt(sa, 8)} ${fmt(-sa, 8)} ${fmt(ca, 8)} ${c3(ox)} ${c3(oy)} cm`;
      for (const s of f) {
        const x0 = ops[s + 1] - ox, y0 = ops[s + 2] - oy, x1 = ops[s + 4] - ox, y1 = ops[s + 5] - oy;
        let u0 = x0 * ca + y0 * sa, u1 = x1 * ca + y1 * sa;
        const v0 = -x0 * sa + y0 * ca, v1 = -x1 * sa + y1 * ca;
        if (Math.abs(v1 - v0) > 0.00005 || !(u1 > u0)) {
          // not parallel enough to the frame: keep the exact end points
          body += `\n${c3(u0)} ${c3(v0)} m\n${c3(u1)} ${c3(v1)} l`;
          continue;
        }
        const v = c3((v0 + v1) / 2);
        // the dash pattern starts at u0, so a dashed line keeps its start; a solid line may start earlier
        if (!period) u0 = Math.floor(u0 + 1e-9);
        u1 = Math.ceil(u1 - 1e-9);
        body += `\n${c3(u0)} ${v} m\n${c3(u1)} ${v} l`;
      }
      out.push(body + '\nS Q');
    }
    if (out.length) this.buf.push(out.join('\n'));
    return rest;
  }

  text(str, fontKey, m, rgb, alpha, actual) {
    if (!str) return;
    if (this._textOutside(str, fontKey, m)) return; // fully outside the viewport / page: not visible, not written
    // Right-to-left text (f4-text): shaped Arabic glyphs cannot be mapped back to letters by ToUnicode, so give the
    // text layer the characters of this glyph run (ActualText marked content, read by copy/search and pdftotext).
    if (actual != null && !this._inActual) {
      this.buf.push('/Span <</ActualText <FEFF' + utf16Hex(actual) + '>>> BDC');
      this._inActual = true; this.text(str, fontKey, m, rgb, alpha); this._inActual = false;
      this.buf.push('EMC');
      return;
    }
    let f = this.embedded.get(fontKey);
    if (!f || typeof f.then === 'function') {
      // not yet embedded: queue an async write slot
      const slot = this.buf.length;
      this.buf.push('');
      const page = this.page, fontNames = this.fontNames, gsNames = this.gsNames;
      const gs = this._gsName(alpha == null ? 1 : alpha, page, gsNames);
      this.pending.push(this._font(fontKey).then((font) => {
        this.buf[slot] = this._textOps(font, fontKey, str, m, rgb, alpha, page, fontNames, true, gs);
      }));
      return;
    }
    this.buf.push(this._textOps(f, fontKey, str, m, rgb, alpha, this.page, this.fontNames, false));
  }

  // conservative box of the glyphs: advance width plus 0.3 em, from 0.5 em below the baseline to 1.5 em above
  _textOutside(str, fontKey, m) {
    let w;
    try { w = this.fonts && this.fonts.width ? this.fonts.width(str, fontKey) : NaN; } catch (e) { w = NaN; }
    if (!(w >= 0)) w = str.length * 1.2;
    const xs = [-0.3, w + 0.3], ys = [-0.5, 1.5];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const a of xs) for (const b of ys) {
      const x = m[4] + a * m[0] + b * m[2], y = m[5] + a * m[1] + b * m[3];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (!(x0 <= x1 && y0 <= y1)) return false;
    return this._boxOutside(x0, y0, x1, y1);
  }

  _textOps(font, fontKey, str, m, rgb, alpha, page, fontNames, isolated, gs) {
    let name = fontNames.get(fontKey);
    if (!name) { name = page.node.newFontDictionary('F', font.ref); fontNames.set(fontKey, name); }
    let hex;
    try { hex = font.encodeText(str).toString(); } catch (e) { return ''; }
    const parts = [];
    if (isolated) { parts.push('q'); if (gs) parts.push(gs.toString() + ' gs'); }
    const a = alpha == null ? 1 : alpha;
    if (!isolated) this._alpha(a, parts);
    if (!isolated) this._fillColor(rgb, parts);
    else parts.push(`${c255(rgb[0])} ${c255(rgb[1])} ${c255(rgb[2])} rg`);
    parts.push(`BT ${name.toString()} 1 Tf ${n(m[0])} ${n(m[1])} ${n(m[2])} ${n(m[3])} ${n(m[4])} ${n(m[5])} Tm ${hex} Tj ET`);
    if (isolated) parts.push('Q');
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

  // Gradient fill of a path (hatch gradients), same arguments as CanvasDevice.gradientFill: a PDF axial (type 2) or
  // radial (type 3) shading with Extend, or a lattice mesh (type 5) when g.mesh is given, painted with `sh` inside the
  // path clip, in the gradient's local frame (cm g.m).
  // Shadings are shared per document; the page gets a /Shading resource name. The tracked graphics state is not changed.
  gradientFill(ops, evenodd, g, alpha) {
    if (!ops || !ops.length || !g || !g.stops || !g.stops.length) return;
    if (this.isOutside && this.isOutside(ops)) return; // nothing of it can show
    const ctx = this.doc.context;
    const st = g.stops.slice();
    if (st[0][0] > 0) st.unshift([0, st[0][1]]);
    if (st[st.length - 1][0] < 1) st.push([1, st[st.length - 1][1]]);
    if (st.length < 2) st.push([1, st[0][1]]);
    const col = (c) => c.map(v => Math.round(Math.max(0, Math.min(255, v))) / 255);
    const msh = g.mesh;
    const key = msh ? 'mesh|' + msh.pts.map(n).join(' ') + '|' + msh.rgb.map(c => c.map(v => Math.round(v)).join(',')).join(';')
      : g.type + '|' + g.coords.map(n).join(' ') + '|' + st.map(s => n(s[0]) + ':' + col(s[1]).map(n).join(',')).join(';');
    if (!this.shadingCache) this.shadingCache = new Map();
    let ref = this.shadingCache.get(key);
    if (!ref && msh) { // lattice-form Gouraud mesh (type 5): 16-bit coordinates over the lattice box, 8-bit RGB
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < msh.pts.length; i += 2) { x0 = Math.min(x0, msh.pts[i]); x1 = Math.max(x1, msh.pts[i]); y0 = Math.min(y0, msh.pts[i + 1]); y1 = Math.max(y1, msh.pts[i + 1]); }
      const nv = msh.pts.length / 2, data = new Uint8Array(nv * 7);
      const q16 = (v, a, b) => Math.round(Math.max(0, Math.min(1, b > a ? (v - a) / (b - a) : 0)) * 65535);
      for (let i = 0; i < nv; i++) {
        const x = q16(msh.pts[2 * i], x0, x1), y = q16(msh.pts[2 * i + 1], y0, y1), c = msh.rgb[i];
        data.set([x >> 8, x & 255, y >> 8, y & 255, ...c.map(v => Math.round(Math.max(0, Math.min(255, v))))], i * 7);
      }
      ref = ctx.register(ctx.flateStream(data, { ShadingType: 5, ColorSpace: 'DeviceRGB', BitsPerCoordinate: 16, BitsPerComponent: 8, VerticesPerRow: msh.cols, Decode: [x0, x1, y0, y1, 0, 1, 0, 1, 0, 1].map(v => +n(v)) }));
      this.shadingCache.set(key, ref);
    }
    if (!ref) {
      const fns = [];
      for (let i = 0; i + 1 < st.length; i++) fns.push(ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: col(st[i][1]), C1: col(st[i + 1][1]), N: 1 }));
      const fn = fns.length === 1 ? fns[0] : ctx.obj({ FunctionType: 3, Domain: [0, 1], Functions: fns, Bounds: st.slice(1, -1).map(s => +n(s[0])), Encode: fns.flatMap(() => [0, 1]) });
      ref = ctx.register(ctx.obj({ ShadingType: g.type === 'radial' ? 3 : 2, ColorSpace: 'DeviceRGB', Coords: g.coords.map(v => +n(v)), Function: fn, Extend: [true, true] }));
      this.shadingCache.set(key, ref);
    }
    if (this.shPage !== this.page) { this.shPage = this.page; this.shNames = new Map(); }
    let name = this.shNames.get(ref);
    if (!name) {
      const res = this.page.node.normalizedEntries().Resources;
      let shd = res.lookup(PDFName.of('Shading'));
      if (!shd) { shd = ctx.obj({}); res.set(PDFName.of('Shading'), shd); }
      name = shd.uniqueKey('Sh');
      shd.set(name, ref);
      this.shNames.set(ref, name);
    }
    const parts = ['q', this._ops(ops) + (evenodd ? ' W* n' : ' W n')];
    if (alpha != null && alpha < 1) parts.push(this._gsName(alpha).toString() + ' gs');
    parts.push(`${g.m.map(n).join(' ')} cm ${name.toString()} sh Q`);
    this.buf.push(parts.join('\n'));
  }

  async end() {
    if (this.pending.length) { await Promise.all(this.pending); this.pending = []; }
    const content = this.buf.join('\n');
    this.buf = [];
    const bytes = asciiBytes(content);
    const z = await nativeDeflate(bytes);
    const stream = z ? this.doc.context.stream(z, { Filter: 'FlateDecode' }) : this.doc.context.flateStream(bytes);
    const ref = this.doc.context.register(stream);
    this.page.node.addContentStream(ref);
  }
}

// end index of the subpath starting at ops[i] (a subpath starts with a move)
function subpathEnd(ops, i) {
  const L = ops.length;
  let j = i;
  while (j < L) {
    const op = ops[j];
    if (op === 0 && j > i) break;
    if (op === 0 || op === 1) j += 3;
    else if (op === 2) j += 7;
    else if (op === 3) j += 1;
    else return L;
  }
  return j;
}
// bounding box of the points (and bezier control points) of ops[s..e)
function opsBox(ops, s, e) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let i = s;
  while (i < e) {
    const op = ops[i];
    const k = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0;
    for (let j = 0; j < k; j++) {
      const x = ops[i + 1 + 2 * j], y = ops[i + 2 + 2 * j];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (op > 3 || op < 0) break;
    i += 1 + 2 * k;
  }
  return x0 <= x1 ? [x0, y0, x1, y1] : null;
}

// vertices of a clip path that is one closed polygon with straight edges (null otherwise, then only its box is used)
function clipPolygon(ops) {
  const pts = [];
  for (let i = 0; i < ops.length;) {
    const op = ops[i];
    if (op === 0) { if (pts.length) return null; pts.push([ops[i + 1], ops[i + 2]]); i += 3; }
    else if (op === 1) { pts.push([ops[i + 1], ops[i + 2]]); i += 3; }
    else if (op === 3) i += 1;
    else return null;
  }
  if (pts.length < 3) return null;
  // an axis aligned rectangle is fully described by the clip box
  if (pts.length <= 5) {
    let rect = true;
    for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; if (a[0] !== b[0] && a[1] !== b[1]) rect = false; }
    if (rect) return null;
  }
  return pts;
}
// true only when the box certainly lies outside the polygon: no polygon vertex inside the box, no polygon edge
// crossing the box, and the box centre outside the polygon (even-odd)
function boxOutsidePolygon(x0, y0, x1, y1, pts) {
  const n = pts.length;
  for (let i = 0; i < n; i++) { const p = pts[i]; if (p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1) return false; }
  for (let i = 0, j = n - 1; i < n; j = i++) if (segHitsBox(pts[j][0], pts[j][1], pts[i][0], pts[i][1], x0, y0, x1, y1)) return false;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a[1] > cy) !== (b[1] > cy) && cx < (b[0] - a[0]) * (cy - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return !inside;
}
function segHitsBox(ax, ay, bx, by, x0, y0, x1, y1) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  const P = [-dx, dx, -dy, dy], Q = [ax - x0, x1 - ax, ay - y0, y1 - ay];
  for (let k = 0; k < 4; k++) {
    if (P[k] === 0) { if (Q[k] < 0) return false; continue; }
    const r = Q[k] / P[k];
    if (P[k] < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t0 <= t1;
}
function subsetTag(i) {
  let t = '';
  for (let k = 0, v = i + 7 * 26 * 26; k < 6; k++, v = Math.floor(v / 26)) t = String.fromCharCode(65 + (v % 26)) + t;
  return t;
}

function asciiBytes(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str); // content is plain ASCII
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out;
}

// zlib (FlateDecode) compression with the platform's native CompressionStream; null when not available
async function nativeDeflate(bytes) {
  if (typeof CompressionStream !== 'function' || typeof Response !== 'function' || typeof Blob !== 'function') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (e) { return null; }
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

// UTF-16BE hex of a string (for ActualText)
function utf16Hex(s) {
  let h = '';
  for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return h;
}
