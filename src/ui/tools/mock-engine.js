// TEST ONLY. A small stand-in for the phase 2 engine functions (BRIEF2 contract: units, sheet geometry, query index,
// catalog), so the tool panels can be built and checked before the real ones exist. It is never part of the site:
// a test injects this file's text into the page, which defines window.__lapizToolMock(engine) -> object with the
// contract functions; the tool host uses them only for functions the real engine does not have.
// Numbers here are rough (plan views, model space and paper space entities only, no nesting); the real engine
// (e1-query, e2-catalog) is the reference for accuracy. No imports: the file must work as a plain script.
export function createMockEngine(engine) {
  const UNITS = { 0: ['unitless', null], 1: ['in', 0.0254], 2: ['ft', 0.3048], 4: ['mm', 0.001], 5: ['cm', 0.01], 6: ['m', 1], 7: ['km', 1000] };
  const cache = new WeakMap();
  const D = (doc) => { let c = cache.get(doc); if (!c) { c = { overrides: {} }; cache.set(doc, c); } return c; };
  function units(doc) {
    if (!doc.units) {
      const code = (doc.drawing && doc.drawing.header && doc.drawing.header.INSUNITS) | 0;
      const u = UNITS[code] || ['unitless', null];
      doc.units = { code, name: u[0], toMeters: u[1] };
    }
    return doc.units;
  }
  function geom(doc, idx) {
    const m = doc.geomCache;
    if (!m) return null;
    return m.get(idx + '|' + (doc.modelPaper || 'auto')) || [...m.entries()].find(([k]) => k.startsWith(idx + '|'))?.[1] || null;
  }
  const fwd = (vt, x, y, z = 0) => [vt.A[0] * x + vt.A[1] * y + vt.A[2] * z + vt.t[0], vt.A[3] * x + vt.A[4] * y + vt.A[5] * z + vt.t[1]];
  function inv(vt, xm, ym) {
    const a = vt.A[0], b = vt.A[1], c = vt.A[3], d = vt.A[4], det = a * d - b * c || 1e-12;
    const u = xm - vt.t[0], v = ym - vt.t[1];
    return [(d * u - b * v) / det, (-c * u + a * v) / det];
  }
  const inRect = (r, x, y) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3];
  function scaleText(upm, u) {
    if (!(upm > 0) || !u.toMeters) return null;
    const ratio = upm * u.toMeters * 1000; // real mm per paper mm
    const n = ratio >= 1 ? Math.round(ratio * 100) / 100 : ratio;
    return ratio >= 1 ? '1:' + (Number.isInteger(n) ? n : n.toFixed(1)) : Math.round(1 / ratio) + ':1';
  }
  function getSheetInfo(doc, idx) {
    const s = doc.sheets[idx], g = geom(doc, idx), u = units(doc);
    const vps = [];
    if (g) g.items.forEach((it, k) => {
      if (s.kind === 'model' ? it.paper : !it.model) return;
      const r = it.clipRect;
      const upm = 1 / it.vt.scale;
      vps.push({ id: s.kind === 'model' ? 'model' : 'vp' + k, handle: it.vp && it.vp.handle, rect: { x0: r[0], y0: r[1], x1: r[2], y1: r[3] }, clip: null,
        unitsPerMM: upm, scaleText: scaleText(upm, u), twistRad: (it.vp && it.vp.twist) || 0, perspective: false, on: true, _it: it });
    });
    return { kind: s.kind, paper: { w: s.widthMM, h: s.heightMM }, viewports: vps };
  }
  function vpAt(doc, idx, x, y) {
    const info = getSheetInfo(doc, idx);
    if (info.kind === 'model') return info.viewports[0] || null;
    return info.viewports.find(v => inRect([v.rect.x0, v.rect.y0, v.rect.x1, v.rect.y1], x, y)) || null;
  }
  function sheetToWorld(doc, idx, xmm, ymm) {
    const vp = vpAt(doc, idx, xmm, ymm);
    if (vp) { const [x, y] = inv(vp._it.vt, xmm, ymm); return { x, y, z: 0, space: 'model', viewportId: vp.id }; }
    const g = geom(doc, idx), p = g && g.items.find(it => it.paper);
    if (!p) return null;
    const [x, y] = inv(p.vt, xmm, ymm);
    return { x, y, z: 0, space: 'paper', viewportId: null };
  }
  function worldToSheet(doc, idx, x, y, z, viewportId) {
    const info = getSheetInfo(doc, idx);
    const vp = viewportId ? info.viewports.find(v => v.id === viewportId) : (info.kind === 'model' ? info.viewports[0] : null);
    const g = geom(doc, idx);
    const vt = vp ? vp._it.vt : g && g.items.find(it => it.paper)?.vt;
    if (!vt) return null;
    const [xmm, ymm] = fwd(vt, x, y, z || 0);
    return { xmm, ymm };
  }

  // ---------- objects: model space and paper space entities of simple kinds ----------
  function blockOf(doc, re) {
    const B = doc.drawing && doc.drawing.blocks;
    if (!B) return null;
    for (const [n, b] of B) if (re.test(n)) return b;
    return null;
  }
  function objects(doc) {
    const c = D(doc);
    if (c.objs) return c.objs;
    const out = [];
    const take = (b, space) => { for (const e of (b && b.entities) || []) { const o = simple(e, space); if (o) out.push(o); } };
    take(blockOf(doc, /^\*model_space$/i), 'model');
    for (const s of doc.sheetsRaw || []) if (s.kind !== 'model') for (const e of s.paperEntities || []) { const o = simple(e, 'paper:' + s.name); if (o) out.push(o); }
    c.objs = out;
    return out;
  }
  const P = (p) => p ? [p.x || 0, p.y || 0] : null;
  function simple(e, space) {
    const base = { e, space, layer: e.layer || '0', type: e.type, handle: e.handle };
    switch (e.type) {
      case 'LINE': return { ...base, pts: [P(e.startPoint), P(e.endPoint)] };
      case 'LWPOLYLINE': { const v = (e.vertices || []).map(P); const closed = !!(e.flag & 1) || !!(e.flag & 0x200); if (closed && v.length) v.push(v[0]); return v.length ? { ...base, pts: v, closed } : null; }
      case 'CIRCLE': { const c = P(e.center), r = e.radius; const v = []; for (let i = 0; i <= 48; i++) v.push([c[0] + r * Math.cos(i / 48 * 2 * Math.PI), c[1] + r * Math.sin(i / 48 * 2 * Math.PI)]); return { ...base, pts: v, circle: { c, r }, closed: true }; }
      case 'ARC': { const c = P(e.center), r = e.radius, a0 = e.startAngle, a1 = e.endAngle > a0 ? e.endAngle : e.endAngle + 2 * Math.PI; const v = []; for (let i = 0; i <= 24; i++) { const a = a0 + (a1 - a0) * i / 24; v.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); } return { ...base, pts: v, arc: { c, r, a0, a1 } }; }
      case 'TEXT': case 'MTEXT': { const p = P(e.startPoint || e.insertionPoint); if (!p) return null; const h = e.textHeight || 2.5; const t = String(e.text || '').replace(/\\[A-Za-z][^;\\]*;|[{}]|\\P/g, ' ').replace(/\s+/g, ' ').trim(); const w = h * 0.6 * Math.max(1, Math.min(t.length, 60)); return { ...base, text: t, pts: [p, [p[0] + w, p[1]], [p[0] + w, p[1] + h], [p[0], p[1] + h], p], h }; }
      case 'INSERT': { const p = P(e.insertionPoint); if (!p) return null; const s = Math.abs(e.xScale || 1) * 100; return { ...base, name: e.name, pts: [[p[0] - s / 2, p[1] - s / 2], [p[0] + s / 2, p[1] - s / 2], [p[0] + s / 2, p[1] + s / 2], [p[0] - s / 2, p[1] + s / 2], [p[0] - s / 2, p[1] - s / 2]], insert: p, attribs: (e.attribs || []).map(a => ({ tag: a.tag, value: typeof a.text === 'string' ? a.text : String((a.text && (a.text.text || a.text.value)) || '') })) }; }
      default: return null;
    }
  }
  function polyLen(v) { let L = 0; for (let i = 1; i < v.length; i++) L += Math.hypot(v[i][0] - v[i - 1][0], v[i][1] - v[i - 1][1]); return L; }
  function polyArea(v) { let A = 0; for (let i = 1; i < v.length; i++) A += v[i - 1][0] * v[i][1] - v[i][0] * v[i - 1][1]; return Math.abs(A) / 2; }
  function segDist(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); }

  async function getQueryIndex(doc, idx) {
    const info = getSheetInfo(doc, idx);
    const g = geom(doc, idx);
    const paperVt = g && g.items.find(it => it.paper)?.vt;
    const sheetName = doc.sheets[idx].name;
    const ov = D(doc).overrides;
    // each object as seen on this sheet: through every viewport (model) or on the paper (this layout's paper space)
    const seen = [];
    for (const o of objects(doc)) {
      if (ov[o.layer] === false) continue;
      if (o.space === 'model') {
        for (const vp of info.viewports) {
          const r = [vp.rect.x0, vp.rect.y0, vp.rect.x1, vp.rect.y1];
          const sp = o.pts.map(p => fwd(vp._it.vt, p[0], p[1]));
          if (!sp.some(p => inRect(r, p[0], p[1]))) continue;
          seen.push({ o, vp, sp });
        }
      } else if (o.space === 'paper:' + sheetName && paperVt) seen.push({ o, vp: null, sp: o.pts.map(p => fwd(paperVt, p[0], p[1])) });
    }
    const id = (k) => 'm' + k;
    return {
      hitTest(x, y, tol, { limit = 5 } = {}) {
        const hits = [];
        seen.forEach((s, k) => {
          let d = Infinity;
          for (let i = 1; i < s.sp.length; i++) d = Math.min(d, segDist([x, y], s.sp[i - 1], s.sp[i]));
          if (s.sp.length === 1) d = Math.hypot(x - s.sp[0][0], y - s.sp[0][1]);
          if (s.o.text || s.o.closed) { const xs = s.sp.map(p => p[0]), ys = s.sp.map(p => p[1]); if (s.o.text && x >= Math.min(...xs) && x <= Math.max(...xs) && y >= Math.min(...ys) && y <= Math.max(...ys)) d = 0; }
          if (d <= tol) hits.push({ id: id(k), dist: d });
        });
        return hits.sort((a, b) => a.dist - b.dist).slice(0, limit);
      },
      snap() { return null; },
      info(i) {
        const s = seen[+String(i).slice(1)]; if (!s) return null;
        const o = s.o, L = doc.drawing.layers.get(o.layer) || {};
        const geomOut = {};
        if (o.circle) Object.assign(geomOut, { radius: o.circle.r, diameter: o.circle.r * 2, center: { x: o.circle.c[0], y: o.circle.c[1], z: 0 }, length: 2 * Math.PI * o.circle.r, area: Math.PI * o.circle.r ** 2, closed: true });
        else if (o.arc) Object.assign(geomOut, { radius: o.arc.r, center: { x: o.arc.c[0], y: o.arc.c[1], z: 0 }, length: o.arc.r * (o.arc.a1 - o.arc.a0), startAngleDeg: o.arc.a0 * 180 / Math.PI, endAngleDeg: (o.arc.a1 * 180 / Math.PI) % 360, totalAngleDeg: (o.arc.a1 - o.arc.a0) * 180 / Math.PI });
        else if (o.text) Object.assign(geomOut, { text: o.text, insertPoint: { x: o.pts[0][0], y: o.pts[0][1], z: 0 } });
        else if (o.insert) Object.assign(geomOut, { insertPoint: { x: o.insert[0], y: o.insert[1], z: 0 }, scale: { x: o.e.xScale || 1, y: o.e.yScale || 1, z: o.e.zScale || 1 }, rotationDeg: (o.e.rotation || 0) * 180 / Math.PI });
        else { Object.assign(geomOut, { length: polyLen(o.pts), closed: !!o.closed, start: { x: o.pts[0][0], y: o.pts[0][1], z: 0 }, end: { x: o.pts[o.pts.length - 1][0], y: o.pts[o.pts.length - 1][1], z: 0 }, vertices: o.pts.length - (o.closed ? 1 : 0) }); if (o.closed) { geomOut.area = polyArea(o.pts); geomOut.perimeter = geomOut.length; } }
        const aci = o.e.colorIndex;
        return {
          id: i, handle: o.handle, type: o.type, layer: o.layer,
          color: aci === 256 || aci == null ? { aci: L.colorIndex ?? 7, rgb: null, how: 'ByLayer' } : aci === 0 ? { aci: 0, rgb: null, how: 'ByBlock' } : { aci, rgb: null, how: 'explicit' },
          linetype: o.e.lineType || 'ByLayer', lineweightMM: null, space: o.space === 'model' ? 'model' : 'paper', viewportId: s.vp ? s.vp.id : null,
          blockPath: [], insert: o.insert ? { name: o.name, handle: o.handle, attributes: o.attribs } : null,
          geom: geomOut, exact: !o.arc && !o.circle ? true : false, note: o.arc || o.circle ? 'Test engine: curves are approximate.' : null,
        };
      },
      outline(i) { const s = seen[+String(i).slice(1)]; return s ? [s.sp] : []; },
      areaAt(x, y) {
        let best = null;
        seen.forEach((s, k) => {
          if (!s.o.closed) return;
          let inside = false; const v = s.sp;
          for (let a = 0, b = v.length - 1; a < v.length; b = a++) if ((v[a][1] > y) !== (v[b][1] > y) && x < (v[b][0] - v[a][0]) * (y - v[a][1]) / (v[b][1] - v[a][1]) + v[a][0]) inside = !inside;
          if (!inside) return;
          const A = polyArea(s.o.pts);
          if (!best || A < best.area) best = { id: id(k), area: A, perimeter: polyLen(s.o.pts), units: units(doc), exact: !s.o.circle };
        });
        return best;
      },
    };
  }
  function listLayers(doc) {
    const counts = new Map();
    for (const o of objects(doc)) counts.set(o.layer, (counts.get(o.layer) || 0) + 1);
    const out = [];
    for (const [name, L] of doc.drawing.layers) {
      const aci = Math.abs(L.colorIndex == null ? 7 : L.colorIndex);
      const rgb = L.color != null && L.colorIndex === 256 ? [(L.color >> 16) & 255, (L.color >> 8) & 255, L.color & 255] : ACI_SAMPLE[aci % ACI_SAMPLE.length];
      out.push({ name, rgb, on: !(L.off || L.colorIndex < 0), frozen: !!L.frozen, locked: !!L.locked, plot: L.plotFlag !== false, count: counts.get(name) || 0 });
    }
    return out;
  }
  const ACI_SAMPLE = [[0, 0, 0], [255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255], [40, 40, 40], [128, 128, 128], [192, 192, 192]];
  function setLayerOverrides(doc, ov) { D(doc).overrides = { ...(ov || {}) }; }
  function findText(doc, q, { matchCase = false, wholeWord = false } = {}) {
    if (!q) return [];
    const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(wholeWord ? '\\b' + esc + '\\b' : esc, matchCase ? '' : 'i');
    const out = [];
    doc.sheets.forEach((s, idx) => {
      const info = getSheetInfo(doc, idx), g = geom(doc, idx), pvt = g && g.items.find(it => it.paper)?.vt;
      for (const o of objects(doc)) {
        const texts = o.text ? [o.text] : (o.attribs || []).map(a => a.value).filter(Boolean);
        for (const t of texts) {
          if (!re.test(t)) continue;
          if (o.space === 'model') {
            for (const vp of info.viewports) {
              const [x, y] = fwd(vp._it.vt, o.pts[0][0], o.pts[0][1]);
              if (inRect([vp.rect.x0, vp.rect.y0, vp.rect.x1, vp.rect.y1], x, y)) out.push({ text: t, sheetIdx: idx, xmm: x, ymm: y, hMM: (o.h || 2.5) * vp._it.vt.scale, rotDeg: 0, layer: o.layer, handle: o.handle });
            }
          } else if (o.space === 'paper:' + s.name && pvt) { const [x, y] = fwd(pvt, o.pts[0][0], o.pts[0][1]); out.push({ text: t, sheetIdx: idx, xmm: x, ymm: y, hMM: (o.h || 2.5) * pvt.scale, rotDeg: 0, layer: o.layer, handle: o.handle }); }
        }
      }
    });
    return out;
  }
  function countBlocks(doc, { sheetIdx = null } = {}) {
    const by = new Map();
    doc.sheets.forEach((s, idx) => {
      if (sheetIdx != null && idx !== sheetIdx) return;
      const info = getSheetInfo(doc, idx);
      for (const o of objects(doc)) {
        if (!o.insert || /^\*/.test(o.name)) continue;
        let n = 0;
        if (o.space === 'model') { for (const vp of info.viewports) { const [x, y] = fwd(vp._it.vt, o.insert[0], o.insert[1]); if (inRect([vp.rect.x0, vp.rect.y0, vp.rect.x1, vp.rect.y1], x, y)) n++; } }
        else if (o.space === 'paper:' + s.name) n = 1;
        if (!n) continue;
        let b = by.get(o.name);
        if (!b) { b = { name: o.name, displayName: o.name, count: 0, bySheet: {}, layers: [], attributes: {}, _handles: new Set() }; by.set(o.name, b); }
        b.bySheet[idx] = (b.bySheet[idx] || 0) + n;
        if (!b._handles.has(o.handle)) { b._handles.add(o.handle); b.count++; if (!b.layers.includes(o.layer)) b.layers.push(o.layer); for (const a of o.attribs) { const t = (b.attributes[a.tag] = b.attributes[a.tag] || {}); t[a.value] = (t[a.value] || 0) + 1; } }
      }
    });
    return [...by.values()].map(({ _handles, ...b }) => b).sort((a, b) => b.count - a.count);
  }
  function measureDistance(a, b) {
    const dx = (b.world || b).x - (a.world || a).x, dy = (b.world || b).y - (a.world || a).y;
    return { value: Math.hypot(dx, dy), dx, dy, dz: 0, angleDeg: Math.atan2(dy, dx) * 180 / Math.PI, units: null, space: a.space || 'model', exact: !!(a.kind && b.kind), warning: null };
  }
  function measurePolygon(points) {
    const v = points.map(p => [(p.world || p).x, (p.world || p).y]); v.push(v[0]);
    return { area: polyArea(v), perimeter: polyLen(v), units: null, exact: true };
  }
  return { getSheetInfo, sheetToWorld, worldToSheet, getQueryIndex, listLayers, setLayerOverrides, findText, countBlocks, measureDistance, measurePolygon, __mock: true };
}
if (typeof window !== 'undefined') window.__lapizToolMock = createMockEngine;
