// Compiles a libredwg-web DwgDatabase into display primitives (3D, WCS or paper space units).
import { ACI, rgbInt } from './colors.js';
import {
  IDENT, mmul, apply, applyP, applyDir, translate, scale, rotZ, ocsMatrix, meanScale, Path3, arcToPath, bulgeTo, det3,
  vlen, vnorm, vcross,
} from './math3.js';
import { decodeTextCodes, parseMText, bidiRuns } from './text.js';
import { evalSpline, interpolateFitSpline } from './spline.js';
import { buildHatch, hatchGradient } from './hatch.js';
import { olePrimitive, decodeOle } from './ole.js';

export const LW_TABLE = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
const LW_BYLAYER = 29, LW_BYBLOCK = 30, LW_DEFAULT = 31;

export function buildDrawing(db, fonts, extra = {}) {
  const T = db.tables;
  const H = db.header || {};
  const layers = new Map();
  const layersByHandle = new Map();
  for (const l of T.LAYER.entries) { layers.set(l.name, l); layersByHandle.set(String(l.handle).toUpperCase(), l); }
  const ltypes = new Map();
  for (const lt of T.LTYPE.entries) ltypes.set(lt.name.toLowerCase(), lt);
  const blocks = new Map(), blocksByHandle = new Map();
  for (const b of T.BLOCK_RECORD.entries) { blocks.set(b.name, b); blocksByHandle.set(String(b.handle).toUpperCase(), b); }
  // Some files only list top level entities in db.entities: attach them to their owner block
  {
    const seen = new Map();
    for (const b of T.BLOCK_RECORD.entries) { const s = new Set(); for (const e of b.entities || []) s.add(e.handle); seen.set(b, s); }
    for (const e of db.entities || []) {
      const b = blocksByHandle.get(String(e.ownerBlockRecordSoftId || '').toUpperCase());
      if (!b) continue;
      const s = seen.get(b);
      if (s.has(e.handle)) continue;
      if (!b.entities) b.entities = [];
      b.entities.push(e); s.add(e.handle);
    }
  }
  const styles = new Map();
  for (const s of T.STYLE.entries) styles.set(s.name.toLowerCase(), s);
  const dimstyles = new Map();
  for (const d of T.DIMSTYLE.entries) dimstyles.set(d.name.toLowerCase(), d);

  // ---------- draw order (SORTENTSTABLE) ----------
  // AutoCAD draws the entities of a block or space in ascending order of their sort handle; an entity that is
  // not in the table sorts by its own handle. Blocks without a table keep their stored order.
  const sortTables = extra.sortents instanceof Map && extra.sortents.size ? extra.sortents : null;
  const orderCache = new WeakMap();
  function drawOrder(ents, ownerHandle) {
    if (!ents) return [];
    if (!sortTables || ents.length < 2) return ents;
    let res = orderCache.get(ents);
    if (res) return res;
    res = ents;
    const owner = ownerHandle != null ? ownerHandle : ents[0].ownerBlockRecordSoftId;
    const table = sortTables.get(String(owner || '').toUpperCase());
    if (table) {
      try {
        const keyed = ents.map((e, i) => { const h = String(e.handle || '').toUpperCase(); return { e, i, k: BigInt('0x' + (table.get(h) || h)) }; });
        keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.i - b.i));
        res = keyed.map(x => x.e);
      } catch (err) { res = ents; }
    }
    orderCache.set(ents, res);
    return res;
  }

  // ---------- block clipping (XCLIP) ----------
  // SPATIAL_FILTER reached through the insert's extension dictionary: ACAD_FILTER -> SPATIAL.
  // Boundary vertices are in the clip coordinate system; block coordinates = inverse block transform (at clip time)
  // x inverse(clip transform) x vertex. Inverted clips keep their hole in the ACAD_XREC_ROUNDTRIP xrecord.
  const spatialFilters = new Map(((db.objects && db.objects.SPATIAL_FILTER) || []).map(f => [String(f.handle).toUpperCase(), f]));
  let dictIndex = null;
  function dictsOf() {
    if (dictIndex) return dictIndex;
    dictIndex = { byHandle: new Map(), byOwner: new Map(), xrec: new Map() };
    for (const d of (db.objects && db.objects.DICTIONARY) || []) {
      dictIndex.byHandle.set(String(d.handle).toUpperCase(), d);
      const o = String(d.ownerHandle || '').toUpperCase();
      if (spatialFilters.has(o)) dictIndex.byOwner.set(o, d);
    }
    for (const x of (db.objects && db.objects.XRECORD) || []) dictIndex.xrec.set(String(x.handle).toUpperCase(), x);
    return dictIndex;
  }
  const m12 = (a) => (Array.isArray(a) && a.length >= 12 && a.slice(0, 12).every(v => typeof v === 'number' && isFinite(v)))
    ? [a[0], a[4], a[8], a[1], a[5], a[9], a[2], a[6], a[10], a[3], a[7], a[11]] : null;
  function inv12(M) {
    const d = det3(M);
    if (!(Math.abs(d) > 1e-300)) return null;
    const [a, b, c, dd, e, f, g, h, i] = M;
    const R = [(e * i - f * h) / d, (c * h - b * i) / d, (b * f - c * e) / d, (f * g - dd * i) / d, (a * i - c * g) / d, (c * dd - a * f) / d, (dd * h - e * g) / d, (b * g - a * h) / d, (a * e - b * dd) / d, 0, 0, 0];
    const t = applyDir(R, M[9], M[10], M[11]);
    R[9] = -t[0]; R[10] = -t[1]; R[11] = -t[2];
    return R;
  }
  const rectOf = (q) => { const xs = q.map(v => v[0]), ys = q.map(v => v[1]); const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys); return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; };
  const boxArea = (q) => { if (!q.length) return Infinity; const r = rectOf(q); return (r[1][0] - r[0][0]) * (r[2][1] - r[0][1]); };
  function blockClip(e) {
    if (!spatialFilters.size || !e.ownerDictionaryHardId) return null;
    if (e.__clip !== undefined) return e.__clip;
    e.__clip = null;
    const D = dictsOf();
    const xd = D.byHandle.get(String(e.ownerDictionaryHardId).toUpperCase());
    if (xd && xd.ownerHandle && xd.ownerHandle !== '0' && String(xd.ownerHandle).toUpperCase() !== String(e.handle).toUpperCase()) return null; // not this insert's (bound xref copies)
    const fd = xd && xd.entries && xd.entries.ACAD_FILTER && D.byHandle.get(String(xd.entries.ACAD_FILTER).toUpperCase());
    const sf = fd && fd.entries && fd.entries.SPATIAL && spatialFilters.get(String(fd.entries.SPATIAL).toUpperCase());
    if (!sf || sf.clipBoundaryVisible === false) return null; // group 71: clipping on (XCLIP ON/OFF)
    const T = m12(sf.matrix), IB = m12(sf.invertBlockMatrix);
    const C2W = T ? inv12(T) : IDENT;
    if (!C2W) return null;
    const K = mmul(IB || IDENT, C2W); // clip coordinates -> block coordinates
    const v2 = (arr) => (arr || []).filter(p => p && isFinite(p.x) && isFinite(p.y)).map(p => [p.x, p.y]);
    let verts = v2(sf.vertices);
    if (verts.length === 2) verts = rectOf(verts);
    if (verts.length < 3) return null;
    let outer = verts, inner = null;
    // inverted clip (AutoCAD 2015+): hole = the smaller of the boundary and ACAD_INVERTEDCLIP_ROUNDTRIP, outer = extents of the
    // ACAD_INVERTEDCLIP_ROUNDTRIP_COMPARE polygon
    const sx = D.byOwner.get(String(sf.handle).toUpperCase());
    const xr = sx && sx.entries && sx.entries.ACAD_XREC_ROUNDTRIP && D.xrec.get(String(sx.entries.ACAD_XREC_ROUNDTRIP).toUpperCase());
    if (xr && Array.isArray(xr.data)) {
      const sec = {}; let cur = null;
      for (const t of xr.data) {
        if (t.code === 102) { cur = String(t.value); sec[cur] = []; } else if (cur && t.code === 10 && t.value) sec[cur].push(t.value);
      }
      if (sec.ACAD_INVERTEDCLIP_ROUNDTRIP) {
        let hole = v2(sec.ACAD_INVERTEDCLIP_ROUNDTRIP);
        if (hole.length === 2) hole = rectOf(hole);
        if (boxArea(verts) < boxArea(hole)) hole = verts;
        const cmp = v2(sec.ACAD_INVERTEDCLIP_ROUNDTRIP_COMPARE);
        if (hole.length >= 3) { inner = hole; outer = rectOf(cmp.length >= 3 ? cmp : verts.concat(hole)); }
      }
    }
    const toBlock = (q) => q.map(v => apply(K, v[0], v[1], 0));
    const zc = (sf.frontClippingPlaneFlag || sf.backClippingPlaneFlag) ? {
      front: sf.frontClippingPlaneFlag ? sf.frontClippingPlaneDistance : null, back: sf.backClippingPlaneFlag ? sf.backClippingPlaneDistance : null, W2C: inv12(K),
    } : null;
    e.__clip = { outer: toBlock(outer), inner: inner ? toBlock(inner) : null, n: applyDir(K, 0, 0, 1), zc };
    return e.__clip;
  }
  // clip region in world coordinates for one placement M of the block (block coordinates -> world)
  function worldClip(c, M, parent) {
    const p = new Path3();
    for (const poly of c.inner ? [c.outer, c.inner] : [c.outer]) { poly.forEach((q, i) => { const w = apply(M, q[0], q[1], q[2]); if (i) p.lineTo(w); else p.moveTo(w); }); p.close(); }
    return { d: p.d, evenodd: true, n: vnorm(applyDir(M, c.n[0], c.n[1], c.n[2])), parent: parent || null };
  }
  // front / back clipping planes: drop the primitives that lie entirely in front of or behind them
  function depthClip(out, from, c, M) {
    const zc = c.zc, Mi = inv12(M);
    if (!zc || !zc.W2C || !Mi) return;
    const W2C = mmul(zc.W2C, Mi);
    // front plane at +front along the clip normal; the back distance is read as lying behind the boundary plane
    // whatever its stored sign (no sample file has either plane, so this errs on keeping geometry)
    const lo = zc.back != null ? -Math.abs(zc.back) : -Infinity;
    const hi = zc.front != null ? zc.front : Infinity;
    let k = from;
    for (let i = from; i < out.length; i++) {
      const p = out[i];
      let zmin = Infinity, zmax = -Infinity;
      const z = (x, y, w) => { const q = W2C[2] * x + W2C[5] * y + W2C[8] * w + W2C[11]; if (q < zmin) zmin = q; if (q > zmax) zmax = q; };
      if (p.d) for (let j = 0; j < p.d.length;) { const op = p.d[j]; const nn = op === 0 || op === 1 ? 1 : op === 2 ? 3 : 0; for (let s = 0; s < nn; s++) z(p.d[j + 1 + 3 * s], p.d[j + 2 + 3 * s], p.d[j + 3 + 3 * s]); j += 1 + 3 * nn; }
      else if (p.org) z(...p.org); else if (p.at) z(...p.at); else if (p.pts) for (const q of p.pts) z(...q);
      if (zmax < lo - 1e-9 || zmin > hi + 1e-9) continue;
      out[k++] = p;
    }
    out.length = k;
  }

  const LTSCALE = H.LTSCALE > 0 ? H.LTSCALE : 1;
  const lwDefault = (extra.LWDEFAULT > 0 ? extra.LWDEFAULT : 25) / 100;
  const PDMODE = extra.PDMODE ?? H.PDMODE ?? 0, PDSIZE = extra.PDSIZE ?? H.PDSIZE ?? 0;
  const FILLMODE = extra.FILLMODE ?? 1;
  const textStrings = [];

  // ---------- property resolution ----------
  // DXF input and old DWGs carry no reliable plot flag: only honour it when some layer has it set
  const plotFlagReliable = T.LAYER.entries.some(l => l.plotFlag);
  const noPlot = (L) => (plotFlagReliable && L.plotFlag === 0) || /^defpoints$/i.test(L.name || '');
  // Layer view (src/core/catalog/layers.js): extra.tagLayers compiles every object whatever the layer states and tags
  // each prim with the layers that would hide it, p.vis = { f: hidden when frozen, o: hidden when off, frozen or not
  // plotted }, so turning layers on and off only filters prims. The normal compile is unchanged.
  const tagLayers = !!extra.tagLayers;
  const visTags = new Map();
  const visAdd = (list, name) => (name == null ? list : list ? list.concat(name) : [name]);
  function visOf(ctx, props) {
    const own = props.visO;
    const key = (ctx.visF || []).join('\u0001') + '\u0002' + (ctx.visO || []).join('\u0001') + '\u0002' + (own == null ? '' : own);
    let v = visTags.get(key);
    if (!v) { v = { f: ctx.visF || [], o: visAdd(ctx.visO, own) || [] }; visTags.set(key, v); }
    return v;
  }
  const layerOf = (name) => layers.get(name) || layers.get('0') || { name: '0', colorIndex: 7, lineType: 'Continuous', lineweight: LW_DEFAULT, plotFlag: 1 };

  function layerColor(L) {
    if (L.colorIndex === 256 || L.colorIndex == null) return { rgb: rgbInt(L.color ?? 0xffffff), aci: null };
    const ci = Math.abs(L.colorIndex) || 7;
    return { rgb: ACI[ci] || ACI[7], aci: ci };
  }

  function resolve(e, ctx) {
    // effective layer for ByLayer
    const eLayerName = (e.layer === '0' && ctx.inheritLayer) ? ctx.inheritLayer : (e.layer || '0');
    const L = layerOf(eLayerName);
    let color;
    if (e.color != null && e.color !== undefined && typeof e.color === 'number' && (e.colorIndex == null || e.colorIndex === 256 || e.colorIndex === 257 || e.colorIndex < 0 || e.colorIndex > 0)) {
      // true color set on entity
      color = e.colorIndex === 0 ? ctx.byBlock.color : { rgb: rgbInt(e.color), aci: (e.colorIndex > 0 && e.colorIndex < 256) ? e.colorIndex : null, tc: true };
    } else if (e.colorIndex === 0) color = ctx.byBlock.color;
    else if (e.colorIndex == null || e.colorIndex === 256 || e.colorIndex === 257) color = layerColor(L);
    else color = { rgb: ACI[e.colorIndex] || ACI[7], aci: e.colorIndex };
    // linetype
    let lt = e.lineType || 'ByLayer';
    const ltl = lt.toLowerCase();
    let ltName;
    if (ltl === 'bylayer') ltName = L.lineType || 'Continuous';
    else if (ltl === 'byblock') ltName = ctx.byBlock.ltype || 'Continuous';
    else ltName = lt;
    // lineweight
    let lwi = e.lineweight;
    let lw;
    if (lwi == null || lwi === LW_BYLAYER) lw = lwFromIndex(L.lineweight);
    else if (lwi === LW_BYBLOCK) lw = ctx.byBlock.lw;
    else lw = lwFromIndex(lwi);
    return { color, ltName, lw, ltScale: (e.lineTypeScale > 0 ? e.lineTypeScale : 1), layer: eLayerName };
  }
  function lwFromIndex(i) {
    if (i == null || i === LW_DEFAULT || i === LW_BYLAYER || i === LW_BYBLOCK) return null; // default
    if (i >= 0 && i < LW_TABLE.length) return LW_TABLE[i] / 100;
    if (i > 31) return i / 100;
    return null;
  }
  function dashFor(ltName, ltScale, ctx) {
    if (!ltName) return null;
    const lt = ltypes.get(String(ltName).toLowerCase());
    if (!lt || !lt.pattern || !lt.pattern.length || !(lt.totalPatternLength > 0)) return null;
    const f = ltScale * ctx.ltMul;
    const pat = lt.pattern.map(p => p.elementLength * f);
    if (!pat.some(v => v < 0)) return null; // all dashes: continuous
    return pat;
  }
  function visible(e, ctx, props) {
    if (e.isVisible === false) return false;
    if (tagLayers) { props.visO = props.layer; return true; }
    const L = layerOf(e.layer || '0');
    if (e.layer === '0' && ctx.inheritLayer) {
      // floats with the insert: hidden only if the insert's layer is off/frozen
      const IL = layerOf(ctx.inheritLayer);
      if (IL.off || IL.frozen || noPlot(IL)) return false;
      return true;
    }
    if (L.off || L.frozen) return false;
    if (noPlot(L)) return false;
    return true;
  }

  // ---------- emit ----------
  let order = 0;
  function mkBase(ctx, props, e) {
    const b = {
      color: props.color, lw: props.lw, layers: ctx.layerChain.concat(props.layer),
      handle: e && e.handle, o: order++, tr: e && e.transparency ? transparencyOf(e.transparency) : 0,
    };
    if (ctx.clip) b.clip = ctx.clip;
    if (tagLayers) b.vis = visOf(ctx, props);
    // source entity and its placement, for exact measuring and snapping (src/core/query); not used for drawing
    b.src = e; b.cx = ctx;
    return b;
  }
  function transparencyOf(t) {
    // DWG transparency: 0x020000TT -> alpha byte TT (0=transparent,255 opaque)
    if (typeof t !== 'number' || t === 0) return 0;
    const type = (t >>> 24) & 0xff;
    if (type === 0x02) { const a = t & 0xff; return 1 - a / 255; }
    return 0;
  }
  function emitPath(out, ctx, props, e, path, { fill = false, stroke = true, width = 0, evenodd = true, nodash = false } = {}) {
    if (path.empty) return;
    const p = mkBase(ctx, props, e);
    p.t = 'path'; p.d = path.d; p.fill = fill; p.stroke = stroke; p.evenodd = evenodd;
    if (stroke && !nodash) p.dash = dashFor(props.ltName, props.ltScale, ctx);
    if (width) p.widthW = width;
    out.push(p);
  }

  // ---------- text ----------
  function styleOf(name) { return styles.get(String(name || 'standard').toLowerCase()) || styles.get('standard') || { widthFactor: 1, obliqueAngle: 0, font: 'txt' }; }

  // Emit a single line of text. origin (WCS 3D), xdir/ydir unit vectors in WCS (text plane), height (cap height), wf width factor,
  // oblique (rad). str may contain special codes already decoded.
  let stackPart = 0; // 1 / 2: upper / lower part of an MTEXT stacked fraction (p.stk, read by find text)
  function emitTextRun(out, ctx, props, e, str, fontKey, origin, xd, yd, h, wf, oblique, deco) {
    if (!str) return 0;
    textStrings.push(str);
    // fontKey: a face from fonts.face() (real font metrics + substitute key) or a plain substitute key
    const face = typeof fontKey === 'string' ? fonts.faceForKey(fontKey) : fontKey;
    const fm = fonts.metrics(face.key);
    const ey = h / fm.cap; // vertical em: capitals of the substitute are exactly h tall, as in AutoCAD
    let x = 0;
    // right-to-left text (Arabic, Hebrew): level runs in visual order; each run is shaped and reversed by the font engine
    const bidi = bidiRuns(str);
    const fruns = bidi ? bidi.flatMap(b => { const r = fonts.runs(b.s, face.key).map(x => ({ ...x, rtl: b.rtl })); return b.rtl ? r.reverse() : r; }) : fonts.runs(str, face.key);
    for (const run of fruns) {
      // horizontal size follows the real font's widths so the length matches AutoCAD
      const w = fonts.runWidth(run.s, run.key, face) * h * wf;
      const sw = fonts.width(run.s, run.key);
      let ex = sw > 1e-12 ? w / sw : ey * wf, dx = 0;
      if (face.shx && run.key === face.key) {
        // SHX: put the substitute's ink exactly where the SHX glyphs' ink is (their side bearings differ)
        const a = fonts.shxInk(run.s, face), b = a && fonts.inkSpan(run.s, run.key);
        if (a && b) { ex = (a[1] - a[0]) * h * wf / (b[1] - b[0]); dx = a[0] * h * wf - b[0] * ex; }
      }
      const eyR = run.key === face.key ? ey : h * (face.em || 1 / fm.cap);
      const o = [origin[0] + xd[0] * (x + dx), origin[1] + xd[1] * (x + dx), origin[2] + xd[2] * (x + dx)];
      const tanO = Math.tan(oblique || 0);
      const ax = [xd[0] * ex, xd[1] * ex, xd[2] * ex];
      const ay = [(yd[0] + xd[0] * tanO) * eyR, (yd[1] + xd[1] * tanO) * eyR, (yd[2] + xd[2] * tanO) * eyR];
      const p = mkBase(ctx, props, e);
      p.t = 'text'; p.s = run.s; p.font = run.key; p.org = o; p.ax = ax; p.ay = ay;
      // PDF text layer: the characters in glyph (visual) order, like a correct ToUnicode map would give; text extractors
      // turn right-to-left runs back into reading order (the shaped Arabic glyphs alone cannot be mapped back)
      if (bidi) p.actual = run.rtl ? Array.from(run.s).reverse().join('') : run.s;
      if (stackPart) p.stk = stackPart;
      out.push(p);
      x += w;
    }
    const total = x;
    if (deco && (deco.underline || deco.overline || deco.strike)) {
      const mk = (yy) => { const pth = new Path3(); const a = [origin[0] + yd[0] * yy, origin[1] + yd[1] * yy, origin[2] + yd[2] * yy]; pth.moveTo(a); pth.lineTo([a[0] + xd[0] * total, a[1] + xd[1] * total, a[2] + xd[2] * total]); emitPath(out, ctx, props, e, pth, { nodash: true }); };
      if (deco.underline) mk(-h * 0.2);
      if (deco.overline) mk(h * 1.2);
      if (deco.strike) mk(h * 0.5);
    }
    return total;
  }
  function textWidth(str, fontKey, h, wf) {
    const face = typeof fontKey === 'string' ? fonts.faceForKey(fontKey) : fontKey;
    let w = 0; for (const r of fonts.runs(str, face.key)) w += fonts.runWidth(r.s, r.key, face);
    return w * h * wf;
  }

  // TEXT / ATTRIB / ATTDEF
  function drawText(out, ctx, e, tb, overrideStr) {
    const props = resolve(e, ctx);
    if (!visible(e, ctx, props)) return;
    const st = styleOf(tb.styleName);
    let h = tb.textHeight > 0 ? tb.textHeight : (st.fixedTextHeight > 0 ? st.fixedTextHeight : 2.5);
    let wf = tb.xScale > 0 ? tb.xScale : (st.widthFactor > 0 ? st.widthFactor : 1);
    const oblique = tb.obliqueAngle || 0;
    const fontKey = fonts.face(st.font || st.extendedFont, false);
    const runs = decodeTextCodes(overrideStr != null ? overrideStr : tb.text);
    const full = runs.map(r => r.text).join('');
    if (!full.trim()) return;
    const N = tb.extrusionDirection;
    const Mo = mmul(ctx.M, ocsMatrix(N));
    const z = tb.elevation || 0;
    const halign = tb.halign | 0, valign = tb.valign | 0;
    const p1 = [tb.startPoint.x, tb.startPoint.y], p2 = tb.endPoint ? [tb.endPoint.x, tb.endPoint.y] : p1;
    let rot = tb.rotation || 0;
    let width = textWidth(full, fontKey, h, wf);
    let anchor = p1;
    const fm = fonts.metrics(fontKey.key);
    if (halign === 3 || halign === 5) { // aligned / fit
      const dx = p2[0] - p1[0], dy = p2[1] - p1[1], L = Math.hypot(dx, dy);
      if (L > 1e-9 && width > 1e-12) {
        rot = Math.atan2(dy, dx);
        const f = L / width;
        if (halign === 3) { h *= f; wf *= 1; } else wf *= f;
        width = L;
      }
      // backward text is mirrored about its start, so it runs from p2 back to p1 (keeps it between the two points)
      anchor = (tb.generationFlag & 2) && L > 1e-9 ? p2 : p1;
    } else if (halign !== 0 || valign !== 0) anchor = p2;
    // local offsets
    let ox = 0, oy = 0;
    if (halign === 1 || halign === 4) ox = -width / 2; else if (halign === 2) ox = -width;
    if (halign === 4 && valign === 0) oy = -h / 2; // MIDDLE: vertical middle of cap height
    else if (valign === 1) oy = (fontKey.shx ? fontKey.shx.desc / fontKey.shx.cap : fm.desc / fm.cap) * h; // bottom
    else if (valign === 2) oy = -h / 2;
    else if (valign === 3) oy = -h;
    if (halign === 3 || halign === 5) ox = 0;
    // mirror flags
    const gf = tb.generationFlag | 0;
    let sx = (gf & 2) ? -1 : 1, sy = (gf & 4) ? -1 : 1;
    const c = Math.cos(rot), s = Math.sin(rot);
    // local text frame in OCS
    const ox2 = ox * sx, oy2 = oy * sy;
    const orgO = [anchor[0] + c * ox2 - s * oy2, anchor[1] + s * ox2 + c * oy2];
    const org = apply(Mo, orgO[0], orgO[1], z);
    let xd = applyDir(Mo, c * sx, s * sx, 0), yd = applyDir(Mo, -s * sy, c * sy, 0);
    // keep the length scale of the block transform
    let x = 0;
    for (const r of runs) {
      const o = [org[0] + xd[0] * x, org[1] + xd[1] * x, org[2] + xd[2] * x];
      x += emitTextRun(out, ctx, props, e, r.text, fontKey, o, xd, yd, h, wf, oblique * sx * sy, r);
    }
  }

  // MTEXT
  function drawMText(out, ctx, e, opts = {}) {
    const props = opts.props || resolve(e, ctx);
    if (!opts.props && !visible(e, ctx, props)) return;
    const st = styleOf(e.styleName);
    const baseH = e.textHeight > 0 ? e.textHeight : (st.fixedTextHeight > 0 ? st.fixedTextHeight : 2.5);
    const baseWf = st.widthFactor > 0 ? st.widthFactor : 1;
    const baseFont = fonts.face(st.font || st.extendedFont, false);
    const paras = parseMText(e.text);
    const boxW = e.rectWidth > 0 ? e.rectWidth : 0;
    const spacingF = (e.lineSpacing > 0 ? e.lineSpacing : 1);
    // layout lines: each line = { items:[{kind, str, font, h, wf, color, x, deco, stack}], width, h }
    const lines = [];
    for (const para of paras) {
      // paragraph indents (MTEXT \p codes): first line starts at l + i, the next lines at l; r narrows the wrap width
      const pin = para.ind || {}, indL = pin.l || 0, indF = indL + (pin.i || 0), indR = pin.r || 0;
      const lim = boxW ? boxW - indR : 0;
      let line = { items: [], width: indF, x0: indF, rind: indR, h: baseH, align: para.align };
      const pushLine = () => { lines.push(line); line = { items: [], width: indL, x0: indL, rind: indR, h: baseH, align: para.align }; };
      for (const it of para.items) {
        const h = (it.h || baseH) * (it.hRel || 1);
        const wf = it.wf || baseWf;
        const font = it.font ? fonts.face(it.font, it.bold) : baseFont;
        if (it.tab) {
          const stop = (pin.tabs || []).find(t => t.x > line.width + 1e-9);
          const tabW = baseH * 4;
          line.width = stop ? stop.x : Math.ceil((line.width + 1e-9) / tabW) * tabW;
          continue;
        }
        if (it.stack) {
          const sh = h * 0.7;
          const wa = textWidth(it.stack.a, font, sh, wf), wb = textWidth(it.stack.b, font, sh, wf);
          const w = it.stack.type === '#' ? wa + wb + h * 0.4 : Math.max(wa, wb) + h * 0.2;
          if (boxW && line.width + w > lim + 1e-9 && line.items.length) pushLine();
          line.items.push({ stack: it.stack, font, h, wf, color: it.color, x: line.width, w, wa, wb });
          line.width += w; line.h = Math.max(line.h, h);
          continue;
        }
        const text = it.text || '';
        if (!boxW) {
          const w = textWidth(text, font, h, wf);
          line.items.push({ str: text, font, h, wf, color: it.color, x: line.width, w, deco: it, oblique: it.oblique });
          line.width += w; line.h = Math.max(line.h, h);
          continue;
        }
        // word wrap
        const words = text.split(/(\s+)/);
        let cur = '';
        let curX = line.width;
        for (const wd of words) {
          if (!wd) continue;
          const cand = cur + wd;
          const wc = textWidth(cand, font, h, wf);
          // AutoCAD wraps on the ink of the line: the blank side bearings at the line ends do not count
          // (R07 title: "DOORS & WINDOWS  SETTING OUT" stays on one line in a 108.2 mm box)
          const sb = fonts.sideBearings(cand.trim(), font);
          const inkEnd = curX + wc - (sb[1] + (curX <= line.x0 + 1e-9 && !line.items.length ? sb[0] : 0)) * h * wf;
          if (inkEnd > lim + 1e-6 && (cur.trim() || line.items.length) && !/^\s+$/.test(wd)) {
            if (cur) { const w = textWidth(cur.replace(/\s+$/, ''), font, h, wf); line.items.push({ str: cur.replace(/\s+$/, ''), font, h, wf, color: it.color, x: curX, w, deco: it, oblique: it.oblique }); line.width = curX + w; line.h = Math.max(line.h, h); }
            pushLine();
            cur = wd; curX = line.width;
          } else cur = cand;
        }
        if (cur) { const w = textWidth(cur, font, h, wf); line.items.push({ str: cur, font, h, wf, color: it.color, x: curX, w, deco: it, oblique: it.oblique }); line.width = curX + w; line.h = Math.max(line.h, h); }
      }
      lines.push(line);
    }
    // strip trailing empty lines
    while (lines.length > 1 && !lines[lines.length - 1].items.length) lines.pop();
    for (const ln of lines) for (const it of ln.items) if (it.str) textStrings.push(it.str);
    if (!lines.some(l => l.items.some(it => (it.str && it.str.trim()) || it.stack))) return;
    const fm = fonts.metrics(baseFont.key);
    const capF = 1;
    // baselines: 5/3 of the text height for SHX fonts; 1.7018 for TrueType (AutoCAD extents of 33 two and three line
    // Arial / Arial Narrow MTEXT in R02 to R14; romans.shx gives exactly 5/3)
    const lsK = baseFont.shx ? 5 / 3 : 1.7018;
    const lineGap = baseH * lsK * spacingF;
    const ys = []; let y = 0;
    lines.forEach((ln, i) => { if (i === 0) y = -ln.h * capF; else y -= Math.max(lineGap, ln.h * lsK * spacingF); ys.push(y); });
    // AutoCAD lines up an MTEXT line by its visible characters: spaces at the end of a line stay in the text but do not
    // count for centre and right alignment (Autodesk forum "Space at end of line in MTEXT"; R08 door schedule
    // "90 Min." + 14 spaces stays centred in its Fire rating column)
    const visW = (ln) => {
      let w = ln.width;
      for (let k = ln.items.length - 1; k >= 0; k--) {
        const it = ln.items[k];
        if (it.stack || !it.str || !/\s$/.test(it.str)) break;
        const t = it.str.replace(/\s+$/, '');
        w = it.x + (t ? textWidth(t, it.font, it.h, it.wf) : 0);
        if (t) break;
      }
      return w;
    };
    const maxW = Math.max(...lines.map(l => visW(l)), 0);
    const ap = e.attachmentPoint || 1;
    const col = (ap - 1) % 3, row = Math.floor((ap - 1) / 3);
    const refW = boxW || maxW;
    let ay = 0;
    const lastY = ys[ys.length - 1];
    if (row === 0) ay = 0;
    else if (row === 1) ay = (0 + lastY) / 2 - 0;
    else ay = lastY - baseH * (fm.desc / fm.cap) * 0.0; // bottom aligns to last baseline (AutoCAD uses extents)
    if (row === 1) ay = lastY / 2;
    if (row === 2) ay = lastY;
    const ax = col === 0 ? 0 : col === 1 ? refW / 2 : refW;
    // orientation
    const N = e.extrusionDirection || { x: 0, y: 0, z: 1 };
    let xdir;
    const dirv = e.direction;
    if (dirv && vlen([dirv.x, dirv.y, dirv.z || 0]) > 1e-9) xdir = vnorm([dirv.x, dirv.y, dirv.z || 0]);
    else {
      const Mo = ocsMatrix(N); const r = e.rotation || 0;
      xdir = vnorm(applyDir(Mo, Math.cos(r), Math.sin(r), 0));
    }
    const nrm = vnorm([N.x ?? 0, N.y ?? 0, N.z ?? 1]);
    const ydir = vnorm(vcross(nrm, xdir));
    const ins = e.insertionPoint;
    // world frame through ctx.M
    const W = (lx, ly) => apply(ctx.M, ins.x + xdir[0] * lx + ydir[0] * ly, ins.y + xdir[1] * lx + ydir[1] * ly, (ins.z || 0) + xdir[2] * lx + ydir[2] * ly);
    const XD = applyDir(ctx.M, xdir[0], xdir[1], xdir[2]), YD = applyDir(ctx.M, ydir[0], ydir[1], ydir[2]);
    // background fill
    if (e.backgroundFill && (e.backgroundFill & 1) && opts.allowBg !== false) {
      const sc = e.fillBoxScale > 0 ? e.fillBoxScale : 1.5;
      const m = baseH * (sc - 1);
      const x0 = -ax - m, x1 = -ax + refW + m, y0 = lastY - ay - baseH * 0.3 - m, y1 = -ay + m;
      const pth = new Path3(); pth.moveTo(W(x0, y0)); pth.lineTo(W(x1, y0)); pth.lineTo(W(x1, y1)); pth.lineTo(W(x0, y1)); pth.close();
      const bgc = (e.backgroundFill & 2) ? { rgb: [255, 255, 255], aci: null, bg: true } : (e.backgroundFillColor != null ? { rgb: rgbInt(e.backgroundFillColor), aci: null } : { rgb: [255, 255, 255], bg: true });
      emitPath(out, ctx, { ...props, color: bgc }, e, pth, { fill: true, stroke: false });
    }
    lines.forEach((ln, i) => {
      let lx = 0;
      const al = ln.align || (col === 0 ? 'l' : col === 1 ? 'c' : 'r');
      // centre / right within the paragraph's indents (x0 = start of this line, rind = right indent)
      const x0 = ln.x0 || 0, cw = visW(ln) - x0, rlim = refW - (ln.rind || 0);
      if (al === 'c') lx = (rlim - x0 - cw) / 2; else if (al === 'r') lx = rlim - x0 - cw;
      for (const it of ln.items) {
        const c = it.color ? (it.color.aci != null ? (it.color.aci === 0 ? ctx.byBlock.color : it.color.aci === 256 ? props.color : { rgb: ACI[it.color.aci] || ACI[7], aci: it.color.aci }) : { rgb: rgbInt(it.color.rgb), aci: null }) : props.color;
        const pr = { ...props, color: c };
        const bx = lx + it.x - ax, by = ys[i] - ay;
        if (it.stack) {
          const sh = it.h * 0.7;
          if (it.stack.type === '#') {
            // diagonal fraction: numerator up left, slash, denominator down right
            stackPart = 1; emitTextRun(out, ctx, pr, e, it.stack.a, it.font, W(bx, by + it.h * 0.45), XD, YD, sh, it.wf, 0);
            stackPart = 2; emitTextRun(out, ctx, pr, e, it.stack.b, it.font, W(bx + it.wa + it.h * 0.4, by - it.h * 0.15), XD, YD, sh, it.wf, 0);
            stackPart = 0;
            const pth = new Path3(); pth.moveTo(W(bx + it.wa + it.h * 0.05, by - it.h * 0.15)); pth.lineTo(W(bx + it.wa + it.h * 0.35, by + it.h * 1.15));
            emitPath(out, ctx, pr, e, pth, { nodash: true });
          } else if (it.stack.type === '^') {
            // superscript/subscript tolerance style
            stackPart = 1; emitTextRun(out, ctx, pr, e, it.stack.a, it.font, W(bx, by + it.h * 0.45), XD, YD, sh, it.wf, 0);
            stackPart = 2; emitTextRun(out, ctx, pr, e, it.stack.b, it.font, W(bx, by - it.h * 0.25), XD, YD, sh, it.wf, 0);
            stackPart = 0;
          } else {
            stackPart = 1; emitTextRun(out, ctx, pr, e, it.stack.a, it.font, W(bx + (it.w - it.wa) / 2, by + it.h * 0.55), XD, YD, sh, it.wf, 0);
            stackPart = 2; emitTextRun(out, ctx, pr, e, it.stack.b, it.font, W(bx + (it.w - it.wb) / 2, by - it.h * 0.35), XD, YD, sh, it.wf, 0);
            stackPart = 0;
            const pth = new Path3(); pth.moveTo(W(bx, by + it.h * 0.4)); pth.lineTo(W(bx + it.w, by + it.h * 0.4));
            emitPath(out, ctx, pr, e, pth, { nodash: true });
          }
          continue;
        }
        emitTextRun(out, ctx, pr, e, it.str, it.font, W(bx, by), XD, YD, it.h, it.wf, (it.oblique || 0) * Math.PI / 180, it.deco);
      }
    });
  }

  // ---------- geometry entities ----------
  function drawEntity(out, ctx, e) {
    try {
      switch (e.type) {
        case 'LINE': return line(out, ctx, e);
        case 'CIRCLE': return circle(out, ctx, e);
        case 'ARC': return arc(out, ctx, e);
        case 'ELLIPSE': return ellipse(out, ctx, e);
        case 'LWPOLYLINE': return lwpoly(out, ctx, e);
        case 'POLYLINE2D': return poly2d(out, ctx, e);
        case 'POLYLINE3D': return poly3d(out, ctx, e);
        case 'SPLINE': return spline(out, ctx, e);
        case 'TEXT': return drawText(out, ctx, e, e);
        case 'MTEXT': return drawMText(out, ctx, e);
        case 'ATTDEF': return ctx.depth === 0 ? drawText(out, ctx, e, e.text, e.tag) : undefined;
        case 'ATTRIB': return attrib(out, ctx, e);
        case 'INSERT': return insert(out, ctx, e);
        case 'DIMENSION': return dimension(out, ctx, e);
        case 'ACAD_TABLE': case 'TABLE': return table(out, ctx, e);
        case 'HATCH': return hatch(out, ctx, e);
        case 'SOLID': case 'TRACE': return solid(out, ctx, e);
        case '3DFACE': return face3d(out, ctx, e);
        case 'POINT': return point(out, ctx, e);
        case 'LEADER': return leader(out, ctx, e);
        case 'MULTILEADER': return mleader(out, ctx, e);
        case 'WIPEOUT': return wipeout(out, ctx, e);
        case 'IMAGE': return image(out, ctx, e);
        case 'OLE2FRAME': return ole2frame(out, ctx, e);
        case 'XLINE': case 'RAY': return xline(out, ctx, e);
        case 'MLINE': return mline(out, ctx, e);
        case 'TOLERANCE': return tolerance(out, ctx, e);
        case '3DSOLID': case 'REGION': case 'BODY': case 'SURFACE': case 'EXTRUDEDSURFACE': case 'LOFTEDSURFACE': case 'REVOLVEDSURFACE': case 'SWEPTSURFACE': case 'PLANESURFACE': case 'NURBSURFACE':
          return acis(out, ctx, e);
        case 'MESH': return mesh(out, ctx, e);
        case 'VIEWPORT': return; // handled by sheets
        default: return;
      }
    } catch (err) {
      if (extra.onWarn) extra.onWarn(e.type + ' ' + e.handle + ': ' + err.message);
    }
  }

  function line(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const p = new Path3(); p.moveTo(applyP(ctx.M, e.startPoint)); p.lineTo(applyP(ctx.M, e.endPoint));
    emitPath(out, ctx, props, e, p);
  }
  function circle(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const M = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
    const c = apply(M, e.center.x, e.center.y, e.center.z || 0);
    const r = e.radius; const u = applyDir(M, r, 0, 0), v = applyDir(M, 0, r, 0);
    const p = new Path3(); arcToPath(p, c, u, v, 0, Math.PI * 2, true); p.close();
    emitPath(out, ctx, props, e, p);
  }
  function arc(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const M = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
    const c = apply(M, e.center.x, e.center.y, e.center.z || 0);
    const r = e.radius; const u = applyDir(M, r, 0, 0), v = applyDir(M, 0, r, 0);
    let a0 = e.startAngle, a1 = e.endAngle;
    if (!(Math.abs(a0) <= 1e3 && Math.abs(a1) <= 1e3)) { a0 %= Math.PI * 2; a1 %= Math.PI * 2; if (!(isFinite(a0) && isFinite(a1))) return; } // damaged angle: adding 2 pi to 1e17 never ends
    while (a1 <= a0) a1 += Math.PI * 2;
    const p = new Path3(); arcToPath(p, c, u, v, a0, a1, true);
    emitPath(out, ctx, props, e, p);
  }
  function ellipse(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const c = [e.center.x, e.center.y, e.center.z || 0];
    const M = [e.majorAxisEndPoint.x, e.majorAxisEndPoint.y, e.majorAxisEndPoint.z || 0];
    const N = e.extrusionDirection ? vnorm([e.extrusionDirection.x, e.extrusionDirection.y, e.extrusionDirection.z]) : [0, 0, 1];
    const m = vcross(N, M).map(x => x * e.axisRatio);
    const cw = apply(ctx.M, ...c), uw = applyDir(ctx.M, ...M), vw = applyDir(ctx.M, ...m);
    let a0 = e.startAngle || 0, a1 = e.endAngle; if (a1 == null) a1 = Math.PI * 2;
    if (!(Math.abs(a0) <= 1e3 && Math.abs(a1) <= 1e3)) { a0 %= Math.PI * 2; a1 %= Math.PI * 2; if (!(isFinite(a0) && isFinite(a1))) return; } // damaged angle
    while (a1 <= a0 + 1e-12) a1 += Math.PI * 2;
    const full = Math.abs(a1 - a0 - Math.PI * 2) < 1e-9;
    const p = new Path3(); arcToPath(p, cw, uw, vw, a0, a1, true); if (full) p.close();
    emitPath(out, ctx, props, e, p);
  }
  function polyWithBulges(out, ctx, e, props, verts, closed, M, z, constW, hasVarWidth) {
    if (!verts.length) return;
    const p = new Path3();
    const pts = verts.map(v => [v.x, v.y]);
    p.moveTo(apply(M, pts[0][0], pts[0][1], z));
    const n = verts.length;
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const a = verts[i], b = verts[(i + 1) % n];
      bulgeTo(p, M, a.x, a.y, b.x, b.y, a.bulge || 0, z);
    }
    if (closed) p.close();
    if (n === 1) { const q = new Path3(); q.moveTo(apply(M, pts[0][0], pts[0][1], z)); q.lineTo(apply(M, pts[0][0], pts[0][1], z)); emitPath(out, ctx, props, e, q); return; }
    if (hasVarWidth) {
      // variable width: emit per segment filled polygons
      for (let i = 0; i < segs; i++) {
        const a = verts[i], b = verts[(i + 1) % n];
        const w0 = a.startWidth || 0, w1 = a.endWidth || 0;
        widthSegment(out, ctx, props, e, M, z, a, b, w0, w1);
      }
      return;
    }
    const s = meanScale(M);
    emitPath(out, ctx, props, e, p, constW > 0 ? { width: constW * s } : {});
  }
  function widthSegment(out, ctx, props, e, M, z, a, b, w0, w1) {
    const bulge = a.bulge || 0;
    const pts = [];
    const N = bulge ? 16 : 1;
    let cx = 0, cy = 0, r = 0, a0 = 0, th = 0;
    if (bulge) {
      th = 4 * Math.atan(bulge);
      const dx = b.x - a.x, dy = b.y - a.y, ch = Math.hypot(dx, dy);
      r = ch / (2 * Math.sin(th / 2));
      const h = r * Math.cos(th / 2);
      cx = (a.x + b.x) / 2 - dy / ch * h; cy = (a.y + b.y) / 2 + dx / ch * h;
      a0 = Math.atan2(a.y - cy, a.x - cx);
    }
    const left = [], right = [];
    for (let i = 0; i <= N; i++) {
      const t = i / N, w = (w0 + (w1 - w0) * t) / 2;
      let px, py, tx, ty;
      if (bulge) { const ang = a0 + th * t; const R = Math.abs(r); px = cx + R * Math.cos(ang); py = cy + R * Math.sin(ang); tx = -Math.sin(ang) * Math.sign(th); ty = Math.cos(ang) * Math.sign(th); }
      else { px = a.x + (b.x - a.x) * t; py = a.y + (b.y - a.y) * t; const L = Math.hypot(b.x - a.x, b.y - a.y) || 1; tx = (b.x - a.x) / L; ty = (b.y - a.y) / L; }
      left.push([px - ty * w, py + tx * w]); right.push([px + ty * w, py - tx * w]);
    }
    const p = new Path3();
    const all = left.concat(right.reverse());
    all.forEach((q, i) => { const w = apply(M, q[0], q[1], z); if (i === 0) p.moveTo(w); else p.lineTo(w); });
    p.close();
    if (w0 === 0 && w1 === 0) { const q = new Path3(); q.moveTo(apply(M, a.x, a.y, z)); bulgeTo(q, M, a.x, a.y, b.x, b.y, bulge, z); emitPath(out, ctx, props, e, q); return; }
    emitPath(out, ctx, props, e, p, { fill: true, stroke: false });
  }
  function lwpoly(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const M = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
    // bit 512 is closed; bit 1 only says an extrusion is stored (LibreDWG gives DXF files the same bits)
    const closed = !!(e.flag & 0x200);
    const verts = e.vertices || [];
    const varW = verts.some(v => (v.startWidth || 0) !== (v.endWidth || 0) || ((v.startWidth || 0) !== (verts[0].startWidth || 0)));
    const constW = e.constantWidth > 0 ? e.constantWidth : (verts.length && verts[0].startWidth > 0 && !varW ? verts[0].startWidth : 0);
    polyWithBulges(out, ctx, e, props, verts, closed, M, e.elevation || 0, constW, varW && !(e.constantWidth > 0));
  }
  function poly2d(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const flag = e.flag || 0;
    if (flag & 64) return polyface(out, ctx, e, props);
    if (flag & 16) return polymesh(out, ctx, e, props);
    const M = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
    let verts = (e.vertices || []);
    if (flag & 4) verts = verts.filter(v => !(v.flag & 16)); // spline fit: drop frame control points
    const closed = !!(flag & 1);
    const varW = verts.some(v => (v.startWidth || 0) !== (v.endWidth || 0) || (v.startWidth || 0) !== (verts[0].startWidth || 0));
    const constW = !varW && verts.length && verts[0].startWidth > 0 ? verts[0].startWidth : (!varW && e.startWidth > 0 && e.startWidth === e.endWidth ? e.startWidth : 0);
    polyWithBulges(out, ctx, e, props, verts, closed, M, e.elevation || (verts[0] && verts[0].z) || 0, constW, varW);
  }
  function poly3d(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const flag = e.flag || 0;
    let verts = e.vertices || [];
    if (flag & 4) verts = verts.filter(v => !(v.flag & 16));
    if (!verts.length) return;
    const p = new Path3();
    verts.forEach((v, i) => { const q = apply(ctx.M, v.x, v.y, v.z || 0); if (i === 0) p.moveTo(q); else p.lineTo(q); });
    if (flag & 1) p.close();
    emitPath(out, ctx, props, e, p);
  }
  function polyface(out, ctx, e, props) {
    const verts = e.vertices || [];
    const pos = verts.filter(v => (v.flag & 64) && (v.flag & 128));
    const faces = verts.filter(v => (v.flag & 128) && !(v.flag & 64));
    const p = new Path3();
    if (faces.length) {
      for (const f of faces) {
        const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter(i => i);
        for (let k = 0; k < idx.length; k++) {
          const a = idx[k], b = idx[(k + 1) % idx.length];
          if (a < 0) continue; // invisible edge
          const A = pos[Math.abs(a) - 1], B = pos[Math.abs(b) - 1];
          if (!A || !B) continue;
          p.moveTo(apply(ctx.M, A.x, A.y, A.z || 0)); p.lineTo(apply(ctx.M, B.x, B.y, B.z || 0));
        }
      }
    }
    emitPath(out, ctx, props, e, p);
    // the faces too (same prim as 3DFACE), for the 3D outputs
    for (const f of faces) {
      const q = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter(i => i).map(i => pos[Math.abs(i) - 1]);
      if (q.length >= 3 && q.every(Boolean)) emitFace(out, ctx, props, e, q.map(v => apply(ctx.M, v.x, v.y, v.z || 0)));
    }
  }
  // 3D face prim, same shape as 3DFACE: 4 WCS corners (a triangle repeats its last corner). meshFace: one of the many
  // faces of a mesh entity whose edges are already drawn (left out of the zoom extents so it does not outweigh other entities)
  function emitFace(out, ctx, props, e, pts) {
    if (pts.length === 3) pts = [pts[0], pts[1], pts[2], pts[2]];
    out.push({ t: 'face', pts, meshFace: true, ...mkBase(ctx, props, e) });
  }
  function polymesh(out, ctx, e, props) {
    const m = e.meshMVertexCount || 0, n = e.meshNVertexCount || 0;
    const v = e.vertices || [];
    if (!m || !n || v.length < m * n) return;
    const P = (i, j) => { const q = v[i * n + j]; return apply(ctx.M, q.x, q.y, q.z || 0); };
    const p = new Path3();
    const cm = !!(e.flag & 1), cn = !!(e.flag & 32);
    for (let i = 0; i < m; i++) { p.moveTo(P(i, 0)); for (let j = 1; j < n; j++) p.lineTo(P(i, j)); if (cn) p.lineTo(P(i, 0)); }
    for (let j = 0; j < n; j++) { p.moveTo(P(0, j)); for (let i = 1; i < m; i++) p.lineTo(P(i, j)); if (cm) p.lineTo(P(0, j)); }
    emitPath(out, ctx, props, e, p);
    for (let i = 0; i < (cm ? m : m - 1); i++) for (let j = 0; j < (cn ? n : n - 1); j++) {
      const i1 = (i + 1) % m, j1 = (j + 1) % n;
      emitFace(out, ctx, props, e, [P(i, j), P(i, j1), P(i1, j1), P(i1, j)]);
    }
  }
  function spline(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    let pts;
    if (e.controlPoints && e.controlPoints.length >= 2 && e.knots && e.knots.length) pts = evalSpline(e);
    else if (e.fitPoints && e.fitPoints.length >= 2) pts = interpolateFitSpline(e);
    else return;
    if (!pts || pts.length < 2) return;
    const p = new Path3();
    pts.forEach((q, i) => { const w = apply(ctx.M, q[0], q[1], q[2] || 0); if (i === 0) p.moveTo(w); else p.lineTo(w); });
    // e.flag is LibreDWG's splineflags (1 = made from fit points, 4 = closed); DXF input gives 0 here
    if (e.flag & 4) p.close();
    emitPath(out, ctx, props, e, p);
  }
  function point(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const mode = PDMODE | 0;
    if ((mode & 7) === 1 && !(mode & 96)) return;
    const c = applyP(ctx.M, e.position);
    let size = PDSIZE > 0 ? PDSIZE : (extra.pointSizeAbs || 0);
    const pt = { t: 'point', at: c, mode, size, rel: PDSIZE, ...mkBase(ctx, props, e) };
    out.push(pt);
  }
  function solid(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const M = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
    const c = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3];
    const p = new Path3();
    c.forEach((q, i) => { const w = apply(M, q.x, q.y, q.z || 0); if (i === 0) p.moveTo(w); else p.lineTo(w); });
    p.close();
    emitPath(out, ctx, props, e, p, FILLMODE ? { fill: true, stroke: true, nodash: true, evenodd: false } : {});
  }
  function face3d(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const c = [e.corner1, e.corner2, e.corner3, e.corner4 || e.corner3];
    const f = e.flag || 0;
    const p = new Path3();
    for (let i = 0; i < 4; i++) {
      if (f & (1 << i)) continue;
      const a = c[i], b = c[(i + 1) % 4];
      p.moveTo(apply(ctx.M, a.x, a.y, a.z || 0)); p.lineTo(apply(ctx.M, b.x, b.y, b.z || 0));
    }
    emitPath(out, ctx, props, e, p);
    // keep the face for shaded views
    out.push({ t: 'face', pts: c.map(q => apply(ctx.M, q.x, q.y, q.z || 0)), ...mkBase(ctx, props, e) });
  }
  function xline(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const p0 = applyP(ctx.M, e.firstPoint);
    const d = applyDir(ctx.M, e.unitDirection.x, e.unitDirection.y, e.unitDirection.z || 0);
    out.push({ t: 'xline', p: p0, dir: d, ray: e.type === 'RAY', dash: dashFor(props.ltName, props.ltScale, ctx), ...mkBase(ctx, props, e) });
  }
  function wipeout(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const u = [e.uPixel.x, e.uPixel.y, e.uPixel.z || 0], v = [e.vPixel.x, e.vPixel.y, e.vPixel.z || 0];
    const ins = [e.position.x, e.position.y, e.position.z || 0];
    const hgt = (e.imageSize && e.imageSize.y) || 1;
    let pts = e.clippingBoundaryPath || [];
    if (e.clippingBoundaryType === 1 && pts.length === 2) { const [a, b] = pts; pts = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }]; }
    if (pts.length < 3) return;
    const p = new Path3();
    pts.forEach((q, i) => {
      const x = q.x + 0.5, y = hgt - q.y - 0.5;
      const w = apply(ctx.M, ins[0] + u[0] * x + v[0] * y, ins[1] + u[1] * x + v[1] * y, ins[2] + u[2] * x + v[2] * y);
      if (i === 0) p.moveTo(w); else p.lineTo(w);
    });
    p.close();
    emitPath(out, ctx, { ...props, color: { rgb: [255, 255, 255], aci: null, bg: true } }, e, p, { fill: true, stroke: false });
  }
  function image(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    if (!e.uPixel || !e.position) return;
    const u = [e.uPixel.x, e.uPixel.y, e.uPixel.z || 0], v = [e.vPixel.x, e.vPixel.y, e.vPixel.z || 0];
    const W = (e.imageSize && e.imageSize.x) || 1, Hh = (e.imageSize && e.imageSize.y) || 1;
    const o = [e.position.x, e.position.y, e.position.z || 0];
    const c = [[0, 0], [W, 0], [W, Hh], [0, Hh]].map(([x, y]) => apply(ctx.M, o[0] + u[0] * x + v[0] * y, o[1] + u[1] * x + v[1] * y, o[2] + u[2] * x + v[2] * y));
    const p = new Path3(); c.forEach((q, i) => i ? p.lineTo(q) : p.moveTo(q)); p.close();
    emitPath(out, ctx, props, e, p, { nodash: true });
    if (extra.onMissingImage) extra.onMissingImage(e);
  }
  // embedded OLE object (Excel table, picture): its presentation picture, mapped into the frame
  function ole2frame(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const prim = olePrimitive(e, fonts, (x, y, z) => apply(ctx.M, x, y, z));
    if (prim) { for (const s of prim.strings) textStrings.push(s); delete prim.strings; out.push({ ...mkBase(ctx, props, e), ...prim }); return; }
    // no readable picture: mark its place with the frame (the engine adds a warning)
    const a = e.leftUpPoint, b = e.rightDownPoint;
    if (!a || !b) return;
    const p = new Path3();
    [[a.x, a.y], [b.x, a.y], [b.x, b.y], [a.x, b.y]].forEach(([x, y], i) => { const w = apply(ctx.M, x, y, a.z || 0); if (i) p.lineTo(w); else p.moveTo(w); });
    p.close();
    emitPath(out, ctx, props, e, p, { nodash: true });
  }
  function mline(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const vs = e.vertices || [];
    if (vs.length < 2) return;
    const nl = e.numberOfLines || (vs[0].lines ? vs[0].lines.length : 0);
    const closed = !!(e.flags & 2) && false;
    for (let k = 0; k < nl; k++) {
      const p = new Path3();
      vs.forEach((v, i) => {
        const ln = v.lines && v.lines[k];
        const off = ln && ln.segmentParams && ln.segmentParams.length ? ln.segmentParams[0] : 0;
        const q = [v.vertex.x + v.miterDirection.x * off, v.vertex.y + v.miterDirection.y * off, (v.vertex.z || 0) + (v.miterDirection.z || 0) * off];
        const w = apply(ctx.M, ...q);
        if (i === 0) p.moveTo(w); else p.lineTo(w);
      });
      if (e.flags & 2) p.close();
      emitPath(out, ctx, props, e, p);
    }
    // end caps
    void closed;
  }
  // TOLERANCE (feature control frame), laid out like AutoCAD: the insertion point is the middle of the left edge of
  // the first row, each row is 2 x text height tall, every non-empty field (separated by %%v) gets its own compartment
  // (text width + one text height), empty fields get none; rows are separated by ^J. GD&T symbols ({\Fgdt;x}) are
  // drawn as vector shapes like gdt.shx (no bundled font has all of them).
  function tolerance(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const ds = dimstyles.get(String(e.styleName || '').toLowerCase()) || {};
    const h = (ds.DIMTXT > 0 ? ds.DIMTXT : (H.DIMTXT > 0 ? H.DIMTXT : 2.5)) * ((ds.DIMSCALE > 0 ? ds.DIMSCALE : 1));
    // DXF leaves out group 11 when the direction is the default (1,0,0); LibreDWG then gives (0,0,0)
    const xa = e.xAxisDirection || {};
    const x = vlen([xa.x || 0, xa.y || 0, xa.z || 0]) > 1e-12 ? vnorm([xa.x, xa.y, xa.z || 0]) : [1, 0, 0];
    const N = e.extrusionDirection ? vnorm([e.extrusionDirection.x, e.extrusionDirection.y, e.extrusionDirection.z]) : [0, 0, 1];
    const y = vnorm(vcross(N, x));
    const ins = e.insertionPoint;
    const P = (lx, ly) => apply(ctx.M, ins.x + x[0] * lx + y[0] * ly, ins.y + x[1] * lx + y[1] * ly, (ins.z || 0) + x[2] * lx + y[2] * ly);
    const XD = applyDir(ctx.M, ...x), YD = applyDir(ctx.M, ...y);
    const face = fonts.face(styleOf('standard').font || styleOf('standard').extendedFont, false);
    const seg = (pts) => { const p = new Path3(); pts.forEach((q, i) => (i ? p.lineTo(P(q[0], q[1])) : p.moveTo(P(q[0], q[1])))); emitPath(out, ctx, props, e, p, { nodash: true }); };
    // split a field into GD&T symbols and plain text
    const parts = (f) => {
      const res = []; let m; const re = /\{\\Fgdt;([^}]*)\}|\\Fgdt;(\w)/gi; let last = 0;
      while ((m = re.exec(f))) {
        if (m.index > last) res.push({ t: decodeTextCodes(f.slice(last, m.index)).map(r => r.text).join('') });
        for (const c of (m[1] != null ? m[1] : m[2])) res.push({ sym: c.toLowerCase() });
        last = re.lastIndex;
      }
      if (last < f.length) res.push({ t: decodeTextCodes(f.slice(last)).map(r => r.text).join('') });
      return res.filter(r => r.sym || r.t);
    };
    const partW = (r) => (r.sym ? (GDT_SHAPES[r.sym] ? h * 1.1 : textWidth(r.sym.toUpperCase(), face, h, 1)) : textWidth(r.t, face, h, 1));
    const drawField = (ps, x0, yc) => {
      let cx = x0;
      for (const r of ps) {
        const w = partW(r);
        if (r.sym && GDT_SHAPES[r.sym]) gdtSymbol(r.sym, cx + h * 0.05, yc - h / 2, h);
        else emitTextRun(out, ctx, props, e, r.sym ? r.sym.toUpperCase() : r.t, face, P(cx, yc - h / 2), XD, YD, h, 1, 0);
        cx += w;
      }
    };
    const gdtSymbol = (c, x0, b, s) => {
      const U = (u, v) => [x0 + u * s, b + v * s];
      const circ = (cu, cv, r) => { const p = new Path3(); const c0 = P(x0 + cu * s, b + cv * s); arcToPath(p, c0, [XD[0] * r * s, XD[1] * r * s, XD[2] * r * s], [YD[0] * r * s, YD[1] * r * s, YD[2] * r * s], 0, Math.PI * 2); p.close(); emitPath(out, ctx, props, e, p, { nodash: true }); };
      const half = (cu, cv, r, closed) => { const p = new Path3(); const c0 = P(x0 + cu * s, b + cv * s); arcToPath(p, c0, [XD[0] * r * s, XD[1] * r * s, XD[2] * r * s], [YD[0] * r * s, YD[1] * r * s, YD[2] * r * s], 0, Math.PI); if (closed) p.close(); emitPath(out, ctx, props, e, p, { nodash: true }); };
      const L = (...uv) => seg(uv.map(q => U(q[0], q[1])));
      const arrow = (u0, v0, u1, v1) => { L([u0, v0], [u1, v1]); const a = Math.atan2(v1 - v0, u1 - u0); for (const da of [2.7, -2.7]) L([u1, v1], [u1 + 0.3 * Math.cos(a + da), v1 + 0.3 * Math.sin(a + da)]); };
      switch (c) {
        case 'a': L([1, 0], [0, 0], [0.87, 0.5]); break; // angularity
        case 'b': L([0, 0], [1, 0]); L([0.5, 0], [0.5, 1]); break; // perpendicularity
        case 'c': L([0, 0.15], [0.7, 0.15], [1, 0.85], [0.3, 0.85], [0, 0.15]); break; // flatness
        case 'd': half(0.5, 0.15, 0.5, true); break; // profile of a surface
        case 'e': circ(0.5, 0.5, 0.5); break; // circularity
        case 'f': L([0.1, 0], [0.5, 1]); L([0.5, 0], [0.9, 1]); break; // parallelism
        case 'g': circ(0.5, 0.5, 0.33); L([0, 0], [0.4, 1]); L([0.6, 0], [1, 1]); break; // cylindricity
        case 'h': arrow(0.1, 0, 0.9, 0.9); break; // circular runout
        case 'i': L([0, 0.5], [1, 0.5]); L([0.2, 0.15], [0.8, 0.15]); L([0.2, 0.85], [0.8, 0.85]); break; // symmetry
        case 'j': circ(0.5, 0.5, 0.33); L([0, 0.5], [1, 0.5]); L([0.5, 0], [0.5, 1]); break; // position
        case 'k': half(0.5, 0.15, 0.5, false); break; // profile of a line
        case 'n': circ(0.5, 0.5, 0.4); L([0.05, 0], [0.95, 1]); break; // diameter
        case 'r': circ(0.5, 0.5, 0.5); circ(0.5, 0.5, 0.25); break; // concentricity
        case 't': arrow(0, 0, 0.45, 0.9); arrow(0.45, 0, 0.9, 0.9); L([0, 0], [0.45, 0]); break; // total runout
        case 'u': L([0, 0.5], [1, 0.5]); break; // straightness
        case 'l': case 'm': case 'p': case 's': { // LMC, MMC, projected zone, RFS: letter in a circle
          circ(0.5, 0.5, 0.5);
          const lw = textWidth(c.toUpperCase(), face, s * 0.6, 1);
          emitTextRun(out, ctx, props, e, c.toUpperCase(), face, P(x0 + 0.5 * s - lw / 2, b + 0.2 * s), XD, YD, s * 0.6, 1, 0);
          break;
        }
        default: break;
      }
    };
    const rows = String(e.text || '').split(/\^J|\r?\n/).map(r => r.split(/%%v/i));
    const firstOf = (r) => (r && r[0] ? r[0].replace(/\\F[gG][dD][tT];/g, '\\Fgdt;') : '');
    const join = rows.length > 1 && firstOf(rows[0]) !== '' && firstOf(rows[0]) === firstOf(rows[1]);
    let rowY = 0;
    rows.forEach((fields, k) => {
      let cx = h / 2; const divs = [0];
      fields.forEach((f, i) => {
        if (!f) return;
        const ps = parts(f);
        const w = ps.reduce((a, r) => a + partW(r), 0);
        if (!(join && k === 1 && i === 0)) drawField(ps, cx, rowY - (join && k === 0 && i === 0 ? h : 0));
        cx += w + h;
        divs.push(cx - h / 2);
      });
      if (divs.length < 2) return; // empty row: no frame
      for (const d of divs) seg([[d, rowY - h], [d, rowY + h]]);
      seg([[join && k === 1 ? divs[1] : divs[0], rowY + h], [divs[divs.length - 1], rowY + h]]);
      seg([[join && k === 0 ? divs[1] : divs[0], rowY - h], [divs[divs.length - 1], rowY - h]]);
      rowY -= 2 * h;
    });
  }
  function attrib(out, ctx, e) {
    if (e.flags & 1) return; // invisible
    if (e.mtextFlag && e.mtext && e.mtext.text) {
      const m = { ...e, ...e.mtext, type: 'MTEXT', layer: e.layer, colorIndex: e.colorIndex, color: e.color };
      return drawMText(out, ctx, m);
    }
    return drawText(out, ctx, e, e.text);
  }

  // ---------- blocks ----------
  function childCtx(ctx, e, props, M, blockName) {
    return {
      M, depth: ctx.depth + 1, stack: blockName != null ? (ctx.stack ? ctx.stack.concat(blockName) : [blockName]) : ctx.stack,
      inheritLayer: props.layer,
      byBlock: { color: props.color, ltype: props.ltName, lw: props.lw },
      ltMul: ctx.ltMul * meanScale(M) / meanScale(ctx.M),
      layerChain: ctx.layerChain.concat(props.layer),
      space: ctx.space,
      clip: ctx.clip || null,
      ...(tagLayers ? { visF: visAdd(ctx.visF, props.visF), visO: visAdd(ctx.visO, props.visD) } : null),
      ins: e, parent: ctx, // the block reference (or dimension, table, leader) and its own place (src/core/query)
    };
  }
  function insertVisible(e, ctx, props) {
    if (e.isVisible === false) return false;
    if (tagLayers) { props.visF = props.layer; return true; }
    const L = layerOf(props.layer);
    if (L.frozen) return false;
    return true;
  }
  function drawBlock(out, ctx, block) {
    for (const ent of drawOrder(block.entities, block.handle)) drawEntity(out, ctx, ent);
  }
  let expansions = 0;
  // Nesting deeper than this is dropped with a note. Block cycles are stopped separately (ctx.stack), so this only
  // limits real chains of different blocks; 100 levels is far beyond real drawings and safe for the call stack.
  const MAX_DEPTH = 100;
  let deepWarned = false, arrayWarned = false;
  function insert(out, ctx, e) {
    if (ctx.depth > MAX_DEPTH) {
      if (!deepWarned && extra.onWarn) { deepWarned = true; extra.onWarn(`Some blocks are nested more than ${MAX_DEPTH} levels deep; the deeper levels are not shown.`); }
      return;
    }
    if (!e.name || (ctx.stack && ctx.stack.includes(e.name))) return; // unnamed or self referencing block
    if (++expansions > 400000 || out.length > 4000000) { if (expansions === 400001 && extra.onWarn) extra.onWarn('Drawing is extremely large; some nested blocks were skipped.'); return; }
    const block = blocks.get(e.name);
    const props = resolve(e, ctx);
    if (!insertVisible(e, ctx, props)) return;
    const xclip = blockClip(e);
    let attClip = null;
    if (block && !block.name.startsWith('*') || block) {
      const bp = block ? (block.basePoint || { x: 0, y: 0, z: 0 }) : { x: 0, y: 0, z: 0 };
      const Mo = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
      const rows = Math.max(1, e.rowCount || 1), cols = Math.max(1, e.columnCount || 1);
      // every copy of a block array (MINSERT) counts against the expansion budget
      let copies = rows * cols;
      const arrayCut = (shown) => { if (!arrayWarned && extra.onWarn) { arrayWarned = true; extra.onWarn(`A block array (MINSERT ${e.name}) has ${rows} x ${cols} copies; only the first ${shown} are shown.`); } };
      if (copies > 1) {
        const room = Math.max(1, 400000 - expansions);
        if (copies > room) { arrayCut(room); copies = room; }
        expansions += copies - 1;
      }
      for (let r = 0, k = 0; r < rows && k < copies; r++) for (let c = 0; c < cols && k < copies; c++, k++) {
        if (k && out.length > 4000000) { arrayCut(k); k = copies; break; }
        let M = mmul(Mo, translate(e.insertionPoint.x, e.insertionPoint.y, e.insertionPoint.z || 0));
        M = mmul(M, rotZ(e.rotation || 0));
        if (rows > 1 || cols > 1) M = mmul(M, translate(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0), 0));
        M = mmul(M, scale(e.xScale || 1, e.yScale || 1, e.zScale || 1));
        M = mmul(M, translate(-bp.x, -bp.y, -(bp.z || 0)));
        if (!block) continue;
        const cctx = childCtx(ctx, e, props, M, e.name);
        if (xclip) { cctx.clip = worldClip(xclip, M, ctx.clip); if (!attClip) attClip = cctx.clip; }
        const from = out.length;
        drawBlock(out, cctx, block);
        if (xclip && xclip.zc) depthClip(out, from, xclip, M);
        // clip frame: plotted only when XCLIPFRAME = 1
        if (xclip && H.XCLIPFRAME === 1 && visible(e, ctx, props)) emitPath(out, ctx, props, e, { d: cctx.clip.d, empty: false }, { nodash: true });
      }
    }
    if (e.attribs) {
      const cctx = { ...ctx, byBlock: { color: props.color, ltype: props.ltName, lw: props.lw }, attOf: e };
      if (tagLayers) cctx.visF = visAdd(ctx.visF, props.visF);
      if (attClip) cctx.clip = attClip;
      for (const a of e.attribs) drawEntity(out, cctx, a);
    }
  }
  function dimension(out, ctx, e) {
    const props = resolve(e, ctx);
    if (!insertVisible(e, ctx, props) || e.isVisible === false) return;
    if (tagLayers) props.visD = props.layer;
    else { const L = layerOf(props.layer); if (L.off || noPlot(L)) return; }
    const block = blocks.get(e.name);
    if (!block) return;
    // dimension blocks are in WCS (inserted at origin)
    let M = ctx.M;
    if (e.insertionPoint && (e.insertionPoint.x || e.insertionPoint.y) && false) M = mmul(M, translate(e.insertionPoint.x, e.insertionPoint.y, 0));
    drawBlock(out, childCtx(ctx, e, props, M), block);
  }
  function table(out, ctx, e) {
    const props = resolve(e, ctx);
    if (!insertVisible(e, ctx, props)) return;
    const block = blocksByHandle.get(String(e.blockRecordHandle || '').toUpperCase()) || blocks.get(e.name);
    if (!block) return;
    // table blocks contain geometry in WCS relative to origin like dimensions? Detect by testing extents.
    let M = ctx.M;
    if (block.__relative === undefined) {
      block.__relative = isRelativeBlock(block, e.startPoint);
    }
    if (block.__relative) {
      const d = e.directionVector || { x: 1, y: 0 };
      const ang = (Math.abs(d.x) + Math.abs(d.y)) > 1e-9 ? Math.atan2(d.y, d.x) : 0;
      M = mmul(mmul(ctx.M, translate(e.startPoint.x, e.startPoint.y, e.startPoint.z || 0)), rotZ(ang));
    }
    drawBlock(out, childCtx(ctx, e, props, M), block);
  }
  function isRelativeBlock(block, ins) {
    // if the block's geometry is near the origin but the insertion point is far, it is relative
    let n = 0, sx = 0, sy = 0;
    for (const en of block.entities) {
      const p = en.startPoint || en.insertionPoint || en.center;
      if (p && isFinite(p.x)) { sx += p.x; sy += p.y; n++; }
      if (n > 20) break;
    }
    if (!n || !ins) return false;
    const cx = sx / n, cy = sy / n;
    const dOrigin = Math.hypot(cx, cy), dIns = Math.hypot(cx - ins.x, cy - ins.y);
    return dIns > dOrigin;
  }

  // ---------- leaders ----------
  function arrowHead(out, ctx, props, e, tip, from, size) {
    const d = [from[0] - tip[0], from[1] - tip[1], from[2] - tip[2]];
    const L = vlen(d); if (L < 1e-12 || size <= 0) return;
    const u = d.map(x => x / L);
    // perpendicular in the plane containing the arrow and view: use world Z cross
    let n = vcross([0, 0, 1], u); if (vlen(n) < 1e-9) n = vcross([0, 1, 0], u); n = vnorm(n);
    const base = [tip[0] + u[0] * size, tip[1] + u[1] * size, tip[2] + u[2] * size];
    const w = size / 6;
    const p = new Path3();
    p.moveTo(tip); p.lineTo([base[0] + n[0] * w, base[1] + n[1] * w, base[2] + n[2] * w]); p.lineTo([base[0] - n[0] * w, base[1] - n[1] * w, base[2] - n[2] * w]); p.close();
    emitPath(out, ctx, props, e, p, { fill: true, stroke: true, nodash: true, evenodd: false });
  }
  function leader(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const vs = (e.vertices || []).map(v => applyP(ctx.M, v));
    if (vs.length < 2) return;
    const ds = dimstyles.get(String(e.styleName || '').toLowerCase()) || dimstyles.get('standard') || {};
    const dimscale = ds.DIMSCALE > 0 ? ds.DIMSCALE : 1;
    // a DXF dimension style leaves out values that are at their default: use the drawing's current value then
    const asz = (ds.DIMASZ > 0 ? ds.DIMASZ : (H.DIMASZ > 0 ? H.DIMASZ : 2.5)) * dimscale * meanScale(ctx.M);
    const p = new Path3();
    vs.forEach((q, i) => i ? p.lineTo(q) : p.moveTo(q));
    emitPath(out, ctx, props, e, p);
    if (e.isArrowheadEnabled !== false) arrowHead(out, ctx, props, e, vs[0], vs[1], asz);
  }
  function rawColor(c, props, ctx) {
    if (c == null) return props.color;
    const method = (c >>> 24) & 0xff;
    if (method === 0xc0) return props.color;
    if (method === 0xc1) return ctx.byBlock.color;
    if (method === 0xc2) return { rgb: rgbInt(c & 0xffffff), aci: null };
    if (method === 0xc3) { const a = c & 0xff; return { rgb: ACI[a] || ACI[7], aci: a }; }
    return props.color;
  }
  function mleader(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const lc = { ...props, color: rawColor(e.leaderLineColor, props, ctx) };
    const asz = (e.arrowheadSize > 0 ? e.arrowheadSize : 4) * (e.contentScale > 0 ? 1 : 1) * meanScale(ctx.M);
    for (const sec of e.leaderSections || []) {
      const last = sec.lastLeaderLinePoint ? applyP(ctx.M, sec.lastLeaderLinePoint) : null;
      for (const ll of sec.leaderLines || []) {
        const pts = (ll.vertices || []).map(v => applyP(ctx.M, v));
        if (last) pts.push(last);
        if (pts.length < 2) continue;
        const p = new Path3(); pts.forEach((q, i) => i ? p.lineTo(q) : p.moveTo(q));
        emitPath(out, ctx, lc, e, p);
        arrowHead(out, ctx, lc, e, pts[0], pts[1], asz);
      }
      if (last && sec.doglegVector && e.doglegEnabled !== false && sec.doglegLength > 0) {
        const d = applyDir(ctx.M, sec.doglegVector.x, sec.doglegVector.y, sec.doglegVector.z || 0);
        const L = sec.doglegLength;
        const p = new Path3(); p.moveTo(last); p.lineTo([last[0] + d[0] * L, last[1] + d[1] * L, last[2] + d[2] * L]);
        emitPath(out, ctx, lc, e, p);
      }
    }
    if (e.hasMText !== false && e.textContent && e.textAnchor) {
      const dir = e.textDirection || { x: 1, y: 0, z: 0 };
      const ap = e.textAttachmentPoint || 1;
      const m = {
        type: 'MTEXT', text: e.textContent, insertionPoint: e.textAnchor, textHeight: e.textHeight || 2.5,
        rectWidth: e.textWidth && e.textColumnWidth ? e.textColumnWidth : 0, attachmentPoint: ap, direction: dir,
        extrusionDirection: e.normal, lineSpacing: e.textLineSpacingFactor || 1, styleName: 'Standard',
        layer: e.layer, colorIndex: e.colorIndex, color: e.color, handle: e.handle,
      };
      drawMText(out, ctx, m, { props: { ...props, color: rawColor(e.textColor, props, ctx) } });
    }
    if (e.hasBlock && e.blockContent && e.blockContentId) {
      const block = blocksByHandle.get(String(e.blockContentId).toUpperCase());
      const tm = e.blockContent.transformationMatrix;
      if (block && tm && tm.length >= 12) {
        const M = mmul(ctx.M, [tm[0], tm[4], tm[8], tm[1], tm[5], tm[9], tm[2], tm[6], tm[10], tm[3], tm[7], tm[11]]);
        if (tagLayers) props.visD = props.visO;
        drawBlock(out, childCtx(ctx, e, props, M), block);
      }
    }
  }

  // ---------- hatch ----------
  function hatch(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const M = mmul(ctx.M, ocsMatrix(e.extrusionDirection));
    const h = buildHatch(e, M, (e.elevation || 0));
    if (!h) return;
    const base = mkBase(ctx, props, e);
    if (e.solidFill === 1 || h.solid) {
      let color = props.color;
      if (e.gradientFlag === 1 && e.gradientColors && e.gradientColors.length) {
        const gradient = hatchGradient(e, h.loops2d, M, (e.elevation || 0), props.color);
        if (gradient) { out.push({ ...base, t: 'path', d: h.boundary, holes: h.holes, fill: true, stroke: false, evenodd: true, gradient }); return; }
      }
      out.push({ ...base, t: 'path', d: h.boundary, holes: h.holes, fill: true, stroke: false, evenodd: true, color });
      return;
    }
    out.push({ ...base, t: 'hatch', d: h.boundary, holes: h.holes, lines: h.lines });
  }

  // ---------- ACIS ----------
  function acis(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    const data = e.sabBytes || e.data;
    if (!data) return;
    out.push({ ...mkBase(ctx, props, e), t: 'acis', data, M: ctx.M, kind: e.type });
  }
  function mesh(out, ctx, e) {
    const props = resolve(e, ctx); if (!visible(e, ctx, props)) return;
    // libredwg-web gives a flat vertex list [x, y, z, x, y, z ...] and a flat face list [count, i0, i1 ..., count, ...]
    const Vr = e.vertices || e.vertexes || [];
    let V = Vr;
    if (Vr.length && typeof Vr[0] === 'number') { V = []; for (let i = 0; i + 2 < Vr.length; i += 3) V.push({ x: Vr[i], y: Vr[i + 1], z: Vr[i + 2] }); }
    const Fr = e.faces || [];
    let F = Fr;
    if (Fr.length && typeof Fr[0] === 'number') {
      F = [];
      for (let i = 0; i < Fr.length;) { const c = Fr[i] | 0; if (c < 1 || i + c > Fr.length - 1) break; F.push(Array.from(Fr.slice(i + 1, i + 1 + c))); i += c + 1; }
    }
    if (!V.length) return;
    // smoothness level above 0: AutoCAD shows the subdivided (smoothed) mesh
    if (e.subdivisionLevel > 0 && F.length) { const sd = subdivideMesh(V, F, e.subdivisionLevel); V = sd.V; F = sd.F; }
    const p = new Path3();
    const pt = (i) => { const v = V[i]; return v ? apply(ctx.M, v.x, v.y, v.z || 0) : null; };
    if (e.edges && e.edges.length && !(e.subdivisionLevel > 0)) for (const ed of e.edges) { const a = pt(ed[0] ?? ed.from), b = pt(ed[1] ?? ed.to); if (a && b) { p.moveTo(a); p.lineTo(b); } }
    else {
      const seen = new Set(); // an edge shared by two faces is drawn once
      for (const f of F) {
        const idx = Array.isArray(f) ? f : f.indices || [];
        for (let k = 0; k < idx.length; k++) {
          const i0 = idx[k], i1 = idx[(k + 1) % idx.length], key = i0 < i1 ? i0 + ',' + i1 : i1 + ',' + i0;
          if (seen.has(key)) continue; seen.add(key);
          const a = pt(i0), b = pt(i1); if (a && b) { p.moveTo(a); p.lineTo(b); }
        }
      }
    }
    emitPath(out, ctx, props, e, p);
    for (const f of F) {
      const q = (Array.isArray(f) ? f : f.indices || []).map(pt);
      if (q.length < 3 || !q.every(Boolean)) continue;
      if (q.length <= 4) emitFace(out, ctx, props, e, q);
      else for (let k = 1; k + 1 < q.length; k++) emitFace(out, ctx, props, e, [q[0], q[k], q[k + 1]]);
    }
  }

  // ---------- compile spaces ----------
  const rootCtx = (space) => ({
    M: IDENT, depth: 0, inheritLayer: null, byBlock: { color: { rgb: ACI[7], aci: 7 }, ltype: 'Continuous', lw: null }, ltMul: 1, layerChain: [], space,
  });
  function compileBlockRecord(br, space) {
    const out = [];
    const ctx = rootCtx(space);
    for (const e of drawOrder(br.entities || [], br.handle)) drawEntity(out, ctx, e);
    return out;
  }
  // Same as compileBlockRecord, in time slices: yields the share done (0..1) whenever slice.due() says the page
  // needs the thread back; returns the same primitives.
  function* compileBlockRecordG(br, space, slice) {
    const out = [];
    const ctx = rootCtx(space);
    const ents = drawOrder(br.entities || [], br.handle);
    for (let i = 0; i < ents.length; i++) {
      drawEntity(out, ctx, ents[i]);
      if (slice && slice.due()) yield (i + 1) / ents.length;
    }
    return out;
  }

  return {
    db, layers, layersByHandle, ltypes, blocks, blocksByHandle, styles, LTSCALE, lwDefault, noPlot,
    compileBlockRecord, compileBlockRecordG, textStrings,
    // OLE2FRAME objects with a readable picture are drawn (see ole2frame); notes.js counts only the others
    canDrawOle: (e) => e.type === 'OLE2FRAME' && !decodeOle(e).error,
    header: H, extra,
  };
}

// Catmull-Clark subdivision (MESH smoothness levels), boundary edges and corners kept crisp. V: [{x,y,z}], F: [[i...]].
function subdivideMesh(V, F, levels) {
  let P = V.map(v => [v.x, v.y, v.z || 0]), FF = F.map(f => Array.from(f));
  for (let lv = 0; lv < Math.min(4, levels | 0) && FF.length * 4 <= 400000; lv++) {
    const nV = P.length, nF = FF.length;
    const fp = FF.map(f => { const c = [0, 0, 0]; for (const i of f) { c[0] += P[i][0]; c[1] += P[i][1]; c[2] += P[i][2]; } return c.map(x => x / f.length); });
    const edges = new Map(), ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
    FF.forEach((f, fi) => f.forEach((a, k) => { const b = f[(k + 1) % f.length], key = ek(a, b); let ed = edges.get(key); if (!ed) { ed = { a, b, faces: [], idx: 0 }; edges.set(key, ed); } ed.faces.push(fi); }));
    const out = P.map(() => null), ep = [];
    let n = nV + nF;
    for (const ed of edges.values()) {
      const A = P[ed.a], B = P[ed.b];
      ed.idx = n++;
      if (ed.faces.length === 2) { const f1 = fp[ed.faces[0]], f2 = fp[ed.faces[1]]; ep.push([0, 1, 2].map(k => (A[k] + B[k] + f1[k] + f2[k]) / 4)); }
      else ep.push([0, 1, 2].map(k => (A[k] + B[k]) / 2));
    }
    const vf = P.map(() => []), ve = P.map(() => []);
    FF.forEach((f, fi) => { for (const i of f) vf[i].push(fi); });
    for (const ed of edges.values()) { ve[ed.a].push(ed); ve[ed.b].push(ed); }
    for (let i = 0; i < nV; i++) {
      const Pi = P[i], es = ve[i], bnd = es.filter(ed => ed.faces.length !== 2);
      if (!es.length) { out[i] = Pi; continue; }
      if (bnd.length === 2) { const o = bnd.map(ed => P[ed.a === i ? ed.b : ed.a]); out[i] = [0, 1, 2].map(k => (6 * Pi[k] + o[0][k] + o[1][k]) / 8); continue; }
      if (bnd.length) { out[i] = Pi; continue; }
      const m = es.length, Fa = [0, 0, 0], R = [0, 0, 0];
      for (const fi of vf[i]) for (let k = 0; k < 3; k++) Fa[k] += fp[fi][k] / vf[i].length;
      for (const ed of es) for (let k = 0; k < 3; k++) R[k] += (P[ed.a][k] + P[ed.b][k]) / 2 / m;
      out[i] = [0, 1, 2].map(k => (Fa[k] + 2 * R[k] + (m - 3) * Pi[k]) / m);
    }
    const NF = [];
    FF.forEach((f, fi) => f.forEach((a, k) => {
      const b = f[(k + 1) % f.length], z = f[(k - 1 + f.length) % f.length];
      NF.push([a, edges.get(ek(a, b)).idx, nV + fi, edges.get(ek(z, a)).idx]);
    }));
    P = out.concat(fp, ep); FF = NF;
  }
  return { V: P.map(q => ({ x: q[0], y: q[1], z: q[2] })), F: FF };
}

// gdt.shx codes drawn as shapes in tolerance(): a angularity, b perpendicularity, c flatness, d surface profile, e circularity,
// f parallelism, g cylindricity, h circular runout, i symmetry, j position, k line profile, l LMC, m MMC, n diameter,
// p projected zone, r concentricity, s RFS, t total runout, u straightness
const GDT_SHAPES = { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1, i: 1, j: 1, k: 1, l: 1, m: 1, n: 1, p: 1, r: 1, s: 1, t: 1, u: 1 };
