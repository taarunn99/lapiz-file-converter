// Font management: metrics for layout (fontkit), coverage based fallback, raw bytes for PDF embedding.
import fontkit from '@pdf-lib/fontkit';

// keys -> files
export const FONT_FILES = {
  sans: 'Arimo-Regular.ttf',
  sansBold: 'Arimo-Bold.ttf',
  serif: 'Tinos-Regular.ttf',
  mono: 'Cousine-Regular.ttf',
  noto: 'NotoSans-Regular.ttf',
  arabic: 'NotoSansArabic-Regular.ttf',
  cjk: 'NotoSansSC-Regular.ttf',
};
const FALLBACK_ORDER = ['noto', 'arabic', 'cjk'];
const NO_KERN = { kern: false };
const NEUTRAL = /^[\s.,:;!?'"()\[\]\-\u060C\u061B\u061F\u066B\u066C]$/;

// ---- Real font metrics, so text keeps AutoCAD's size and length when drawn with a substitute face ----
// AutoCAD sizes TrueType text so that the font's cap height equals the text height (em = h / capHeight), and
// SHX text so that the font's "above" value (capital height) equals the text height. Checked against AutoCAD's own
// numbers stored in the sample DWGs: MTEXT extents (ink width) of 341 Arial and 374 Arial Narrow texts, and romans.shx
// extents (equal to the Hershey simplex glyph widths, 0 error). Substitutes are drawn with their capitals exactly h tall
// and stretched horizontally to the real font's widths.
// TrueType entries: [pattern on the lower case font name, substitute key, average width of the real font relative
// to the substitute, real cap height / em]. Width ratios and cap heights come from the fonts' own tables (OS/2
// sCapHeight, letter-frequency average width) or, where marked, from AutoCAD numbers in sample drawings.
// Arial cap height / em measured from AutoCAD's stored MTEXT extents in R02 to R14 (715 single line Arial and Arial
// Narrow texts, median 0.7150; the font's OS/2 value is 1467/2048 = 0.7163)
const ARIAL_CAP = 0.715;
const TTF_FACES = [
  [/ariblk|arial ?black/, 'sansBold', 1.15, 1466 / 2048], // estimate from text_fonts.dxf alignment points
  [/arialnb|arial ?narrow.*(bold|\bb1\b)/, 'sansBold', 0.82, ARIAL_CAP],
  [/arialn|arial ?narrow/, 'sans', 0.82, ARIAL_CAP], // Arial Narrow = 0.82 x Arial (AutoCAD extents: 0.819)
  [/arialbd|arialbi|arial ?bold/, 'sansBold', 1, 1466 / 2048],
  [/swis[s7].*(c|cn|cond)/, 'sans', 0.82, 1469 / 2048], // Swiss 721 Condensed (Helvetica Condensed class)
  [/swiss(e|el|eb)|swis721.*ex/, 'sans', 1.2, 1469 / 2048], // Swiss 721 Extended
  [/swiss(b|k|bo)\b|swiss(b|k)\./, 'sansBold', 1, 1469 / 2048],
  [/swis|helv/, 'sans', 1, 1469 / 2048], // Swiss 721 = Helvetica metrics, same widths as Arial
  [/calibrib|calibri.*bold/, 'sansBold', 0.895, 0.635],
  [/calibri/, 'sans', 0.895, 0.635], // cap and width from AutoCAD extents in gh44-error.dwg (571 texts)
  [/tahomabd|tahoma.*bold/, 'sansBold', 917 / 913, 1489 / 2048],
  [/tahoma/, 'sans', 917 / 913, 1489 / 2048],
  [/verdanab|verdana.*bold/, 'sansBold', 1049 / 913, 1489 / 2048],
  [/verdana/, 'sans', 1049 / 913, 1489 / 2048],
  [/segoe/, 'sans', 908 / 913, 1434 / 2048],
  [/gothicb|century ?gothic.*bold/, 'sansBold', 0.965, 1466 / 2048],
  [/gothic/, 'sans', 0.965, 1466 / 2048], // from AutoCAD extents of Century Gothic dimension text (R02, R05)
  [/trebuc/, 'sans', 934 / 913, 1465 / 2048],
  [/opensans.*cond|open sans cond/, 'sans', 0.703, 1462 / 2048], // from AutoCAD extents in dim_*_tutorial.dwg
  [/opensans|open sans/, 'sans', 960 / 913, 1462 / 2048],
  [/angsana/, 'sans', 1.074, 1467 / 2048], // from AutoCAD extents ("AS BUILT" in R02 to R14)
  [/timesbd|times.*bold/, 'serif', 1, 1356 / 2048],
  [/times|tinos|liberation ?serif/, 'serif', 1, 1356 / 2048],
  [/cour|cousine|liberation ?mono/, 'mono', 1, 1170 / 2048],
  [/sasb|sansserif ?bold/, 'sansBold', 1, 0.729], // SansSerif Bold (Type 1): Arial Bold widths / 1.0195 (R02 to R14 TEXT)
  [/arial|arimo|liberation ?sans/, 'sans', 1, ARIAL_CAP],
];
// SHX fonts: advance widths in font units for ASCII 32..126 and the font's capital height in the same units.
// simplex/romans: Hershey Roman Simplex (AutoCAD's simplex.shx and romans.shx use its widths; checked exactly
// against AutoCAD extents of romans.shx text in R03 and R04). Also used for other Hershey based SHX fonts.
const SIMPLEX_ADV = [16, 10, 16, 21, 20, 24, 26, 10, 14, 14, 16, 26, 10, 26, 10, 22, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 10, 10, 24, 26, 24, 18, 27,
  18, 21, 21, 21, 19, 18, 21, 22, 8, 16, 21, 17, 24, 22, 22, 21, 22, 21, 20, 16, 22, 18, 24, 20, 18, 20, 14, 14, 14, 16, 16, 10,
  19, 19, 18, 19, 18, 12, 19, 19, 8, 10, 17, 8, 30, 19, 19, 19, 19, 13, 17, 12, 19, 16, 22, 17, 16, 17, 14, 8, 14, 24];
// left and right ink edge of each simplex glyph (font units from the glyph origin; -1 = no ink). '1' starts at 7
// (Hershey 6) and the diameter sign (%%c) advances 19, ink 3 to 16: both measured from AutoCAD extents in R06.
const SIMPLEX_L = [-1, 4, 4, 3, 3, 3, 3, 4, 4, 3, 3, 4, 4, 4, 4, 2, 3, 7, 3, 3, 3, 3, 4, 3, 3, 3, 4, 4, 4, 4, 4, 3, 3, 1, 4, 3, 4, 4, 4, 3, 4, 4, 2, 4, 4, 4, 4,
  3, 4, 3, 4, 3, 1, 4, 1, 2, 3, 1, 3, 4, 0, 3, 3, 0, 4, 3, 4, 3, 3, 3, 2, 3, 4, 3, 1, 4, 4, 4, 4, 3, 4, 3, 4, 3, 2, 4, 2, 3, 3, 1, 3, 4, 4, 5, 3];
const SIMPLEX_R = [-1, 6, 12, 18, 17, 21, 23, 6, 11, 10, 13, 22, 6, 22, 6, 20, 17, 11, 17, 17, 18, 17, 17, 17, 17, 16, 6, 6, 20, 22, 20, 15, 24, 17, 18, 18, 18,
  17, 17, 18, 18, 4, 12, 18, 16, 20, 18, 19, 18, 19, 18, 17, 15, 18, 17, 22, 17, 17, 17, 11, 14, 10, 13, 16, 6, 15, 16, 15, 15, 15, 10, 15, 15, 5, 7, 15,
  4, 26, 15, 16, 16, 15, 12, 14, 10, 15, 14, 19, 14, 14, 14, 9, 4, 10, 21];
const SHX_FACES = {
  simplex: {
    cap: 21, desc: 7,
    adv: (c) => (c >= 32 && c < 127 ? SIMPLEX_ADV[c - 32] : c === 0xb0 ? 14 : c === 0xb1 ? 26 : c === 0xd8 || c === 0xf8 || c === 0x2205 || c === 0x2300 ? 19 : 0),
    ink: (c) => (c > 32 && c < 127 ? [SIMPLEX_L[c - 32], SIMPLEX_R[c - 32]] : c === 0xb0 ? [3, 11] : c === 0xb1 ? [4, 22] : c === 0xd8 || c === 0xf8 || c === 0x2205 || c === 0x2300 ? [3, 16] : null),
  },
  // txt.shx: 6 unit grid (capital height 6), most characters advance 6 units. Narrow ones measured from AutoCAD
  // extents in example_2000.dwg and track layout.dwg ('1' 4, '0' 5, ',' 3, degree 4); '.', ':', ';', '!', '|',
  // quote, 'i', 'l' assumed like ',' and 'I' like '1'.
  txt: { cap: 6, desc: 2, adv: (c) => (c === 0x31 || c === 0x49 || c === 0xb0 ? 4 : c === 0x30 ? 5 : ',.:;!|\'il'.includes(String.fromCharCode(c)) ? 3 : c >= 32 && c < 0x2e80 ? 6 : 0) },
  monotxt: { cap: 6, desc: 2, adv: (c) => (c >= 32 && c < 0x2e80 ? 6 : 0) },
};
// txt and monotxt: ink starts at the glyph origin and ends 2 units before the next glyph (AutoCAD extents: advance - 2)
SHX_FACES.txt.ink = SHX_FACES.monotxt.ink = function (c) { const a = this.adv(c); return c > 32 && a > 2 ? [0, a - 2] : null; };
const SHX_NAMES = /^(txt|monotxt|simplex|romans|romanc|romand|romant|complex|italic\w*|script\w|greek\w|gothic[egi]|cyril\w*|iso\w*|gdt|amgdt|ltypeshp|hz\w+|gb\w+|tssd\w+|chineset|bigfont|syastro|symap|symath|symeteo|symusic)$/;

export class FontSet {
  constructor(loadBytes) {
    this.loadBytes = loadBytes; // async (fileName) => Uint8Array
    this.fonts = {}; // key -> { bytes, fk, upm, cap, xh, asc, desc }
    this.widthCache = new Map();
    this.failed = new Set();  // keys whose file could not be loaded (offline): text falls back to sans
    this.missing = new Set(); // keys asked for while not loaded (see ensureKeys)
  }
  async load(key) {
    if (this.fonts[key]) return this.fonts[key];
    const bytes = await this.loadBytes(FONT_FILES[key]);
    const fk = fontkit.create(bytes);
    const upm = fk.unitsPerEm;
    const capRaw = fk.capHeight || (fk['OS/2'] && fk['OS/2'].capHeight) || upm * 0.716;
    const f = {
      key, bytes, fk, upm,
      cap: capRaw / upm,
      xh: (fk.xHeight || upm * 0.52) / upm,
      asc: fk.ascent / upm,
      desc: Math.abs(fk.descent) / upm,
    };
    this.fonts[key] = f;
    return f;
  }
  // Only the main font is loaded up front; bold, serif and mono are loaded by ensureKeys when a drawing uses them.
  async init() { await this.load('sans'); }
  // Load base fonts a drawing needs (keys from pick), plus any key asked for earlier while not loaded.
  async ensureKeys(keys) {
    let added = false;
    for (const k of new Set([...keys, ...this.missing])) {
      if (this.fonts[k] || this.failed.has(k) || !FONT_FILES[k]) continue;
      try { await this.load(k); added = true; } catch (e) { this.failed.add(k); }
    }
    this.missing.clear();
    if (added) this.widthCache.clear();
    return added;
  }
  // load fallbacks needed for the given strings
  async ensureFor(strings) {
    const need = new Set();
    for (const s of strings) {
      for (const ch of s) {
        const cp = ch.codePointAt(0);
        if (cp < 0x250 || (cp >= 0x2000 && cp < 0x2400)) continue;
        if (this.fonts.sans.fk.hasGlyphForCodePoint(cp)) continue;
        if (cp >= 0x0600 && cp <= 0x06ff || cp >= 0x0750 && cp <= 0x077f || cp >= 0xfb50 && cp <= 0xfeff) need.add('arabic');
        else if (cp >= 0x2e80 && cp <= 0x9fff || cp >= 0xac00 && cp <= 0xd7af || cp >= 0xff00 && cp <= 0xffef || cp >= 0x3000 && cp <= 0x30ff) need.add('cjk');
        else need.add('noto');
      }
    }
    for (const k of need) { try { await this.load(k); } catch (e) { /* offline: keep going */ } }
  }
  // choose base font key from a text style font file name
  pick(fontName, bold) {
    const f = String(fontName || '').toLowerCase();
    if (/times|tinos|romant|romanc|romand|serif|georgia|garamond|cambria|book/.test(f)) return 'serif';
    if (/cour|cousine|mono|consol|monotxt/.test(f)) return 'mono';
    if (bold && !this.failed.has('sansBold')) return 'sansBold';
    return 'sans';
  }
  // Face for a text style font (file name like "arialn.ttf", "romans.shx", "txt", or an MTEXT \F family name):
  // { key: substitute font key, kx: horizontal size per unit text height in substitute em units (TrueType),
  //   em: real font em per unit text height (TrueType), shx: SHX metrics or null }.
  face(fontName, bold) {
    const raw = String(fontName || '').toLowerCase().trim();
    const cacheKey = raw + (bold ? '\u0001' : '');
    this.faceCache = this.faceCache || new Map();
    let f = this.faceCache.get(cacheKey);
    if (f) return f;
    const base = raw.replace(/^.*[\\/]/, '');
    const name = base.replace(/\.(shx|ttf|ttc|otf|pfb|pfa)$/, '');
    const isShx = /\.shx$/.test(base) || (!/\.(ttf|ttc|otf|pfb|pfa)$/.test(base) && SHX_NAMES.test(name));
    if (isShx) {
      const shx = name === 'txt' ? SHX_FACES.txt : name === 'monotxt' ? SHX_FACES.monotxt : SHX_FACES.simplex;
      f = { key: this.pick(fontName, bold), kx: 0, em: 0, shx, id: name };
    } else {
      const row = TTF_FACES.find(r => r[0].test(name));
      let key = row ? row[1] : this.pick(fontName, bold);
      if (key === 'sansBold' && !this.fonts.sansBold) key = 'sans';
      if (bold && key === 'sans' && this.fonts.sansBold) key = 'sansBold';
      const w = row ? row[2] : 1, cap = row ? row[3] : ARIAL_CAP; // unknown TrueType: Arial metrics
      f = { key, kx: w / cap, em: 1 / cap, shx: null, id: name };
    }
    this.faceCache.set(cacheKey, f);
    return f;
  }
  // default face of a substitute key (Arial, Times New Roman or Courier New metrics)
  faceForKey(key) {
    return this.face(key === 'serif' ? 'times.ttf' : key === 'mono' ? 'cour.ttf' : 'arial.ttf', key === 'sansBold');
  }
  // advance width of one run (from runs()) per unit text height, following the real font of the face
  runWidth(s, runKey, face) {
    const sub = this.metrics(face.key);
    if (runKey !== face.key) return this.width(s, runKey) * (face.em || 1 / sub.cap); // fallback font (Arabic, CJK...)
    if (!face.shx) return this.width(s, runKey) * face.kx;
    const t = face.shx; let u = 0, other = '';
    for (const ch of s) { const a = t.adv(ch.codePointAt(0)); if (a > 0) u += a; else other += ch; }
    return u / t.cap + (other ? this.width(other, runKey) / ARIAL_CAP : 0); // characters the SHX table lacks: Arial size
  }
  // SHX run: left and right ink edges per unit text height, or null when a character has no SHX metrics
  shxInk(s, face) {
    const t = face.shx; if (!t || !t.ink) return null;
    let x = 0, mn = Infinity, mx = -Infinity;
    for (const ch of s) {
      const c = ch.codePointAt(0), a = t.adv(c);
      if (!(a > 0)) return null;
      const k = t.ink(c);
      if (k && k[0] >= 0) { mn = Math.min(mn, x + k[0]); mx = Math.max(mx, x + k[1]); }
      x += a;
    }
    return mx > mn ? [mn / t.cap, mx / t.cap] : null;
  }
  // blank space before the first and after the last glyph's ink, per unit text height (real font proportions)
  sideBearings(s, face) {
    if (face.shx) {
      const a = this.shxInk(s, face); if (!a) return [0, 0];
      return [a[0], this.runWidth(s, face.key, face) - a[1]];
    }
    const b = this.inkSpan(s, face.key); if (!b) return [0, 0];
    return [b[0] * face.kx, (this.width(s, face.key) - b[1]) * face.kx];
  }
  // ink edges of a string in em units of a substitute font (no kerning), or null
  inkSpan(s, key) {
    const ck = key + '\u0001' + s;
    let r = this.widthCache.get(ck);
    if (r !== undefined) return r;
    r = null;
    const f = this.fonts[key];
    if (f) {
      try {
        const lay = f.fk.layout(s, NO_KERN); let x = 0, mn = Infinity, mx = -Infinity;
        lay.glyphs.forEach((g, i) => { const b = g.bbox; if (isFinite(b.minX) && b.maxX > b.minX) { mn = Math.min(mn, x + b.minX); mx = Math.max(mx, x + b.maxX); } x += lay.positions[i].xAdvance; });
        if (mx > mn) r = [mn / f.upm, mx / f.upm];
      } catch (e) { r = null; }
    }
    this.widthCache.set(ck, r);
    return r;
  }
  has(key, cp) { const f = this.fonts[key]; return !!f && f.fk.hasGlyphForCodePoint(cp); }
  // split a string into runs by font coverage
  runs(str, key) {
    const out = [];
    let cur = '', ck = null;
    for (let ch of str) {
      const cp = ch.codePointAt(0);
      let k = key;
      if (cp > 32 && !this.has(key, cp)) {
        k = FALLBACK_ORDER.find(x => this.has(x, cp)) || null;
        // diameter signs that no bundled font has (U+2205 from MTEXT %%c, U+2300): draw the same looking O with stroke
        if (!k && (cp === 0x2205 || cp === 0x2300) && this.has(key, 0xd8)) { ch = '\u00D8'; k = key; }
        if (!k) k = key;
      }
      // spaces and punctuation stay in the current fallback run (keeps Arabic words of one phrase in one shaped run)
      if (ck === 'arabic' && k === key && this.has(ck, cp) && NEUTRAL.test(ch)) k = ck;
      if (ck !== null && k !== ck) { out.push({ s: cur, key: ck }); cur = ''; }
      cur += ch; ck = k;
    }
    if (cur) out.push({ s: cur, key: ck });
    return out;
  }
  // width in em units (font size 1)
  width(str, key) {
    const ck = key + '\u0000' + str;
    let w = this.widthCache.get(ck);
    if (w !== undefined) return w;
    const f = this.fonts[key] || this.fonts.sans;
    // no kerning: AutoCAD does not kern TEXT/MTEXT and the PDF/canvas output draws plain glyph advances
    try { w = f.fk.layout(str, NO_KERN).advanceWidth / f.upm; } catch (e) { w = str.length * 0.55; }
    if (this.widthCache.size > 200000) this.widthCache.clear();
    this.widthCache.set(ck, w);
    return w;
  }
  metrics(key) {
    if (!this.fonts[key] && FONT_FILES[key] && !this.failed.has(key)) this.missing.add(key);
    return this.fonts[key] || this.fonts.sans;
  }
}
