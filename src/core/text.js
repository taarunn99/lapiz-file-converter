// Text helpers: AutoCAD special codes, MTEXT inline format parsing and simple layout.

const SPECIAL = { c: '\u00D8', d: '°', p: '±', '%': '%' };

// %%c %%d %%p %%nnn, %%u/%%o toggles. Returns runs [{text, underline, overline}]
export function decodeTextCodes(s) {
  if (s == null) return [{ text: '' }];
  s = String(s);
  const runs = [];
  let cur = '', u = false, o = false, k = false;
  const flush = () => { if (cur) runs.push({ text: cur, underline: u, overline: o, strike: k }); cur = ''; };
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%' && s[i + 1] === '%' && i + 2 < s.length) {
      const c = s[i + 2].toLowerCase();
      if (c in SPECIAL) { cur += SPECIAL[c]; i += 2; continue; }
      if (c === 'u') { flush(); u = !u; i += 2; continue; }
      if (c === 'o') { flush(); o = !o; i += 2; continue; }
      if (c === 'k') { flush(); k = !k; i += 2; continue; }
      const m = /^\d{1,3}/.exec(s.slice(i + 2));
      if (m) { cur += String.fromCharCode(parseInt(m[0], 10)); i += 1 + m[0].length; continue; }
    }
    if (s[i] === '\\' && (s[i + 1] === 'U' || s[i + 1] === 'u') && s[i + 2] === '+') {
      const m = /^[0-9a-fA-F]{4}/.exec(s.slice(i + 3));
      if (m) { cur += String.fromCharCode(parseInt(m[0], 16)); i += 6; continue; }
    }
    cur += s[i];
  }
  flush();
  if (!runs.length) runs.push({ text: '' });
  return runs;
}

// ---- MTEXT ----
// Returns paragraphs: [{ align: 'l'|'c'|'r'|'j', items: [ {text, h (relative height factor), wf, oblique, color, font, underline, overline, strike, stack:{a,b,type}} | {br:true} | {tab:true} ] }]
export function parseMText(src) {
  const s = String(src || '');
  const paragraphs = [];
  let para = { align: null, items: [], ind: null };
  const stack = [];
  let st = { h: null, hRel: 1, wf: null, oblique: null, color: null, font: null, bold: false, italic: false, underline: false, overline: false, strike: false, track: 1 };
  let buf = '';
  const flush = () => { if (buf) { para.items.push({ text: buf, ...st }); buf = ''; } };
  // a new paragraph keeps the alignment, indents and tab stops of the previous one (as in AutoCAD's editor)
  const newPara = () => { flush(); paragraphs.push(para); para = { align: para.align, items: [], ind: para.ind }; };
  let i = 0;
  const readTo = (ch) => { const j = s.indexOf(ch, i); const v = j < 0 ? s.slice(i) : s.slice(i, j); i = j < 0 ? s.length : j + 1; return v; };
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      i += 2;
      switch (n) {
        case 'P': newPara(); break;
        case 'X': newPara(); break;
        case 'N': newPara(); break;
        case '~': buf += ' '; break;
        case '\\': buf += '\\'; break;
        case '{': buf += '{'; break;
        case '}': buf += '}'; break;
        case 'L': flush(); st = { ...st, underline: true }; break;
        case 'l': flush(); st = { ...st, underline: false }; break;
        case 'O': flush(); st = { ...st, overline: true }; break;
        case 'o': flush(); st = { ...st, overline: false }; break;
        case 'K': flush(); st = { ...st, strike: true }; break;
        case 'k': flush(); st = { ...st, strike: false }; break;
        case 'H': {
          flush(); const v = readTo(';');
          const m = /^([-+]?[\d.]+(?:[eE][-+]?\d+)?)(x?)/.exec(v);
          if (m) { const f = parseFloat(m[1]); if (f > 0) { if (m[2]) st = { ...st, hRel: st.hRel * f }; else st = { ...st, h: f, hRel: 1 }; } }
          break;
        }
        case 'W': { flush(); const v = parseFloat(readTo(';')); if (v > 0) st = { ...st, wf: v }; break; }
        case 'Q': { flush(); const v = parseFloat(readTo(';')); if (isFinite(v)) st = { ...st, oblique: v }; break; }
        case 'T': { flush(); const v = parseFloat(readTo(';')); if (v > 0) st = { ...st, track: v }; break; }
        case 'A': { flush(); readTo(';'); break; }
        case 'C': { flush(); const v = parseInt(readTo(';'), 10); if (isFinite(v)) st = { ...st, color: { aci: v } }; break; }
        case 'c': { flush(); const v = parseInt(readTo(';'), 10); if (isFinite(v)) st = { ...st, color: { rgb: v & 0xffffff } }; break; }
        case 'F': case 'f': {
          flush(); const v = readTo(';');
          const parts = v.split('|');
          st = { ...st, font: parts[0], bold: parts.includes('b1'), italic: parts.includes('i1') };
          break;
        }
        case 'S': {
          flush(); const v = readTo(';');
          const m = /^(.*?)([\^/#])(.*)$/s.exec(v);
          if (m) para.items.push({ ...st, stack: { a: unescapeStack(m[1]), b: unescapeStack(m[3]), type: m[2] } });
          else buf += v;
          break;
        }
        case 'p': {
          // paragraph properties e.g. \pxqc; \pi-3,l3,t4; \pxi-6.6,l6.6,r2,qc,t6.6,c20,r30;  ("*" resets a value)
          const v = readTo(';');
          const ind = { ...(para.ind || { i: 0, l: 0, r: 0, tabs: [] }) };
          let inTabs = false;
          for (let tok of v.replace(/^x/, '').split(',')) {
            tok = tok.trim(); if (!tok) continue;
            if (!inTabs) {
              const c = tok[0], rest = tok.slice(1);
              if (c === 'x') { tok = rest; if (!tok) continue; }
            }
            const c = tok[0], rest = tok.slice(1);
            if (inTabs && /^[lcrd]?[-+\d.]/.test(tok)) {
              const t = /^[crd]/.test(tok) ? tok[0] : 'l'; const x = parseFloat(t === 'l' ? tok.replace(/^l/, '') : tok.slice(1));
              if (isFinite(x)) ind.tabs.push({ x, t });
              continue;
            }
            if (c === 't') { inTabs = true; ind.tabs = []; if (rest && rest !== '*') { const x = parseFloat(rest.replace(/^[lcrd]/, '')); if (isFinite(x)) ind.tabs.push({ x, t: /^[crd]/.test(rest) ? rest[0] : 'l' }); } continue; }
            inTabs = false;
            const num = rest === '*' ? 0 : parseFloat(rest);
            if (c === 'i' && isFinite(num)) ind.i = num;
            else if (c === 'l' && isFinite(num)) ind.l = num;
            else if (c === 'r' && isFinite(num)) ind.r = num;
            else if (c === 'q') para.align = rest === '*' ? null : rest[0] === 'd' ? 'l' : /[lcrj]/.test(rest[0]) ? rest[0] : para.align;
          }
          para.ind = ind;
          break;
        }
        case 'U': case 'u': {
          if (s[i] === '+') { const m = /^\+([0-9a-fA-F]{4})/.exec(s.slice(i)); if (m) { buf += String.fromCharCode(parseInt(m[1], 16)); i += 5; break; } }
          buf += '\\' + n; break;
        }
        case 'M': {
          if (s[i] === '+') { const m = /^\+(\d)([0-9a-fA-F]{4})/.exec(s.slice(i)); if (m) { buf += decodeMbcs(m[2]); i += 6; break; } }
          buf += '\\' + n; break;
        }
        default:
          if (n === undefined) break;
          buf += n;
      }
      continue;
    }
    if (c === '{') { flush(); stack.push(st); i++; continue; }
    if (c === '}') { flush(); if (stack.length) st = stack.pop(); i++; continue; }
    if (c === '^' && i + 1 < s.length) {
      const n = s[i + 1];
      if (n === 'J') { newPara(); i += 2; continue; }
      if (n === 'I') { flush(); para.items.push({ tab: true, ...st }); i += 2; continue; }
      if (n === ' ') { buf += '^'; i += 2; continue; }
      if (n === 'M') { i += 2; continue; }
    }
    if (c === '\t') { flush(); para.items.push({ tab: true, ...st }); i++; continue; }
    if (c === '\n') { newPara(); i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '%' && s[i + 1] === '%' && i + 2 < s.length) {
      const k = s[i + 2].toLowerCase();
      if (k in SPECIAL) { buf += SPECIAL[k]; i += 3; continue; }
      const m = /^\d{1,3}/.exec(s.slice(i + 2));
      if (m) { buf += String.fromCharCode(parseInt(m[0], 10)); i += 2 + m[0].length; continue; }
    }
    buf += c; i++;
  }
  flush();
  paragraphs.push(para);
  return paragraphs;
}

function unescapeStack(t) { return t.replace(/\\(.)/g, '$1').replace(/%%c/gi, '\u00D8').replace(/%%d/gi, '°').replace(/%%p/gi, '±'); }
function decodeMbcs(hex) {
  try { const b = new Uint8Array([parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2), 16)]); return new TextDecoder('gbk').decode(b); } catch (e) { return '?'; }
}

// Plain text of an MTEXT string (for search / previews)
export function mtextPlain(src) {
  return parseMText(src).map(p => p.items.map(it => it.stack ? it.stack.a + '/' + it.stack.b : it.tab ? '\t' : (it.text || '')).join('')).join('\n');
}

// ---- Bidirectional text (Arabic, Hebrew) ----
// Splits a line into level runs and puts them in visual (left to right) order, following the Unicode
// Bidirectional Algorithm (rules W1 to W7, N1, N2, I1, I2, L2) for one paragraph without explicit embeddings.
// Each returned run keeps its characters in logical order: right-to-left runs are reversed and shaped by the
// font engine (canvas, fontkit) when drawn. Returns null when the string has no right-to-left characters.
const RTL_CHARS = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
function bidiType(cp) {
  if (cp >= 0x30 && cp <= 0x39) return 'EN';
  if (cp >= 0x0660 && cp <= 0x0669 || cp === 0x066B || cp === 0x066C) return 'AN';
  if (cp >= 0x06F0 && cp <= 0x06F9) return 'EN';
  if (cp >= 0x0590 && cp <= 0x05FF || cp >= 0x07C0 && cp <= 0x085F || cp >= 0xFB1D && cp <= 0xFB4F) return 'R';
  if (cp >= 0x0600 && cp <= 0x07BF || cp >= 0x0860 && cp <= 0x08FF || cp >= 0xFB50 && cp <= 0xFDFF || cp >= 0xFE70 && cp <= 0xFEFF) {
    if (cp >= 0x064B && cp <= 0x065F || cp === 0x0670) return 'NSM';
    return 'AL';
  }
  if (cp === 0x2B || cp === 0x2D) return 'ES';
  if (cp === 0x23 || cp === 0x24 || cp === 0x25 || cp === 0xB0 || cp === 0xB1 || cp === 0xA2 || cp === 0xA3 || cp === 0xA5 || cp === 0x20AC) return 'ET';
  if (cp === 0x2C || cp === 0x2E || cp === 0x3A || cp === 0x2F || cp === 0xA0) return 'CS';
  if (cp === 0x20 || cp === 0x09 || cp === 0x3000) return 'WS';
  if (cp < 0x41 || cp >= 0x5B && cp <= 0x60 || cp >= 0x7B && cp <= 0xBF || cp >= 0x2000 && cp <= 0x2BFF) return 'ON';
  return 'L';
}
export function bidiRuns(str) {
  if (!str || !RTL_CHARS.test(str)) return null;
  const chars = Array.from(str);
  const n = chars.length;
  const t = chars.map(c => bidiType(c.codePointAt(0)));
  // paragraph level from the first strong character (P2, P3)
  const first = t.find(x => x === 'L' || x === 'R' || x === 'AL');
  const base = first === 'R' || first === 'AL' ? 1 : 0;
  const sos = base ? 'R' : 'L';
  // W1: non spacing marks take the previous type
  for (let i = 0; i < n; i++) if (t[i] === 'NSM') t[i] = i ? t[i - 1] : sos;
  // W2: EN after AL becomes AN; W3: AL -> R
  let lastStrong = sos;
  for (let i = 0; i < n; i++) {
    if (t[i] === 'L' || t[i] === 'R' || t[i] === 'AL') lastStrong = t[i];
    else if (t[i] === 'EN' && lastStrong === 'AL') t[i] = 'AN';
  }
  for (let i = 0; i < n; i++) if (t[i] === 'AL') t[i] = 'R';
  // W4: single separators between numbers; W5: terminators next to EN; W6: other separators -> ON
  for (let i = 1; i < n - 1; i++) {
    if (t[i] === 'ES' && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN';
    else if (t[i] === 'CS' && t[i - 1] === t[i + 1] && (t[i - 1] === 'EN' || t[i - 1] === 'AN')) t[i] = t[i - 1];
  }
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ET') continue;
    let j = i; while (j < n && t[j] === 'ET') j++;
    if ((i > 0 && t[i - 1] === 'EN') || (j < n && t[j] === 'EN')) for (let k = i; k < j; k++) t[k] = 'EN';
    i = j - 1;
  }
  for (let i = 0; i < n; i++) if (t[i] === 'ES' || t[i] === 'ET' || t[i] === 'CS') t[i] = 'ON';
  // W7: EN after L (or sos L) -> L
  lastStrong = sos;
  for (let i = 0; i < n; i++) {
    if (t[i] === 'L' || t[i] === 'R') lastStrong = t[i];
    else if (t[i] === 'EN' && lastStrong === 'L') t[i] = 'L';
  }
  // N1, N2: neutrals take the direction of the strong types around them (numbers count as R), else the paragraph
  const dir = (x) => (x === 'L' ? 'L' : x === 'R' || x === 'EN' || x === 'AN' ? 'R' : null);
  for (let i = 0; i < n; i++) {
    if (t[i] !== 'ON' && t[i] !== 'WS') continue;
    let j = i; while (j < n && (t[j] === 'ON' || t[j] === 'WS')) j++;
    const a = i > 0 ? dir(t[i - 1]) : sos, b = j < n ? dir(t[j]) : sos;
    const r = a === b ? a : (base ? 'R' : 'L');
    for (let k = i; k < j; k++) t[k] = r;
    i = j - 1;
  }
  // I1, I2: levels
  const lv = t.map(x => base === 0 ? (x === 'R' ? 1 : x === 'AN' || x === 'EN' ? 2 : 0) : (x === 'L' || x === 'EN' || x === 'AN' ? 2 : 1));
  // L1: trailing white space goes to the paragraph level
  for (let i = n - 1; i >= 0 && /\s/.test(chars[i]); i--) lv[i] = base;
  // level runs in logical order
  let runs = [];
  for (let i = 0; i < n; i++) {
    if (runs.length && runs[runs.length - 1].level === lv[i]) runs[runs.length - 1].s += chars[i];
    else runs.push({ s: chars[i], level: lv[i] });
  }
  // L2: from the highest level down to the lowest odd level, reverse each sequence of runs at that level or higher
  const max = Math.max(...lv);
  for (let L = max; L >= 1; L--) {
    const out = []; let seq = [];
    for (const r of runs) {
      if (r.level >= L) seq.push(r);
      else { if (seq.length) out.push(...seq.reverse()); seq = []; out.push(r); }
    }
    if (seq.length) out.push(...seq.reverse());
    runs = out;
  }
  // spaces at the ends of a right-to-left run are drawn as separate pieces on their visual side, so every renderer
  // (canvas, fontkit) shows them in the same place
  const out = [];
  for (const r of runs) {
    if (!(r.level & 1)) { out.push({ s: r.s, rtl: false }); continue; }
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(r.s);
    if (m[3]) out.push({ s: m[3], rtl: false });
    if (m[2]) out.push({ s: m[2], rtl: true });
    if (m[1]) out.push({ s: m[1], rtl: false });
  }
  return out;
}
