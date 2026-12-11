// Honest snapping for the measure tool: every snap point within reach of the finger or mouse, not only the
// nearest one, so the tool can say which object and which kind of point it took, and ask when the finger could
// have meant another point close by.
//
// The engine's ix.snap(x, y, tol, opts) returns the single nearest snap point. This file asks the same engine
// for the nearest point of each kind on each object near the tap (ix.snap on a view of the index that sees only
// that object), and reads every end of the object's lines and arcs and the middles of its straight pieces from
// the object's own exact geometry (the same numbers, by the same formulas, the engine snaps to). Nothing here
// changes the index or computes a measured value.
// If the engine has its own list (ix.snapCandidates), that is used instead.

export const POINT_KINDS = ['endpoint', 'intersection', 'midpoint', 'center', 'quadrant', 'node', 'insertion'];
const rankOf = (k) => { const i = POINT_KINDS.indexOf(k); return i < 0 ? 99 : i; };

// The index, seeing only some objects: the engine's own snap code then works on those alone.
function only(ix, ids) {
  const v = Object.create(ix);
  v.candidates = () => ids.slice();
  return v;
}

// Two snap results are the same place when they are in the same view and closer than a micron (or, without
// units, a billionth of the coordinates).
export function samePlace(a, b, unitM) {
  if ((a.space || 'model') !== (b.space || 'model')) return false;
  if ((a.viewportId == null ? null : a.viewportId) !== (b.viewportId == null ? null : b.viewportId)) return false;
  const A = a.world, B = b.world;
  const d = Math.hypot(A.x - B.x, A.y - B.y, (A.z || 0) - (B.z || 0));
  const tol = a.space === 'paper' ? 1e-3 : unitM ? 1e-6 / unitM : 1e-9 * Math.max(1, Math.abs(A.x), Math.abs(A.y));
  return d <= tol;
}

// Snap points around (xmm, ymm) on the sheet, within tolMM.
// Returns { pick, cands } where cands are the distinct snap points of point kinds (end, crossing, middle, centre,
// quarter, point, insert point), nearest first, each the engine's snap result plus d (sheet mm from the tap) and
// owners [{ id, kind }] (every object that has a snap point there). pick is the nearest of them, or when there is
// none, what the engine's own snap gives (square to the line, on the line, centre of the circle under the cursor).
// opts: { modes, from, unitM (metres per drawing unit, for "same place"), limit (objects looked at) }
export function snapAround(ix, xmm, ymm, tolMM, opts = {}) {
  const modes = opts.modes || POINT_KINDS.concat(['perpendicular', 'nearest']);
  const want = new Set(modes);
  if (typeof ix.snapCandidates === 'function') {
    const r = ix.snapCandidates(xmm, ymm, tolMM, { modes, from: opts.from || null });
    if (r && Array.isArray(r.cands)) return r;
    if (Array.isArray(r)) return group(r.map(c => ({ ...c, d: Math.hypot(c.xmm - xmm, c.ymm - ymm) })), opts.unitM, null);
  }
  const raw = [];
  const push = (s, extra) => {
    if (!s || !s.world || !POINT_KINDS.includes(s.kind)) return;
    const d = Math.hypot(s.xmm - xmm, s.ymm - ymm);
    if (!(d <= tolMM * (1 + 1e-9))) return;
    raw.push({ ...s, ...extra, d });
  };
  // the engine's own pick (may also be square to, on the line, or a centre)
  let engine = null;
  try { engine = ix.snap(xmm, ymm, tolMM, { modes, from: opts.from || null }); } catch (e) { engine = null; }
  push(engine);
  let hits = [];
  try { hits = (ix.hitTest(xmm, ymm, tolMM, { limit: opts.limit || 16 }) || []); } catch (e) { hits = []; }
  const kinds = POINT_KINDS.filter(k => k !== 'intersection' && want.has(k));
  const canRead = typeof ix.geom === 'function' && typeof ix.visible === 'function';
  for (const h of hits) {
    const one = only(ix, [h.id]);
    let G = null;
    if (canRead) { try { G = ix.geom(h.id); } catch (e) { G = null; } }
    if (G && G.own && G.own.noSnap) continue; // hatches: AutoCAD does not snap to them (OSNAPHATCH 0), nor does the engine
    // every end of its lines and arcs, and the middle of its straight pieces, from the object's own exact
    // coordinates (the engine's snap gives only the nearest one of each kind)
    if (G && G.v && G.v.V && Array.isArray(G.curves)) {
      const v = G.v, Vw = v.V;
      const exactMid = !(G.own && G.own.exact === false);
      for (const cu of G.curves) {
        const c = cu.c3;
        if (!c || cu.noEnds || (c.k !== 'L' && c.k !== 'A')) continue;
        if (c.k === 'A' && Math.abs(Math.abs(c.t1 - c.t0) - 2 * Math.PI) < 1e-12) continue; // a whole circle has no ends
        const at = (t) => [c.c[0] + c.u[0] * Math.cos(t) + c.v[0] * Math.sin(t), c.c[1] + c.u[1] * Math.cos(t) + c.v[1] * Math.sin(t), (c.c[2] || 0) + (c.u[2] || 0) * Math.cos(t) + (c.v[2] || 0) * Math.sin(t)];
        const a = c.k === 'L' ? c.a : at(c.t0), b = c.k === 'L' ? c.b : at(c.t1);
        const pts = [];
        if (want.has('endpoint')) { pts.push(['endpoint', a, true]); if (!cu.noEnd2) pts.push(['endpoint', b, true]); }
        if (want.has('midpoint') && c.k === 'L') pts.push(['midpoint', [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, ((a[2] || 0) + (b[2] || 0)) / 2], exactMid]);
        for (const [k, w, ex] of pts) {
          const q = [Vw.x[0] * w[0] + Vw.x[1] * w[1] + Vw.x[2] * (w[2] || 0), Vw.y[0] * w[0] + Vw.y[1] * w[1] + Vw.y[2] * (w[2] || 0)];
          const X = q[0] * v.s + v.t[0], Y = q[1] * v.s + v.t[1];
          if (Math.hypot(X - xmm, Y - ymm) > tolMM) continue;
          let seen = false; try { seen = ix.visible(G, q); } catch (e) { seen = false; }
          if (!seen) continue;
          push({ xmm: X, ymm: Y, kind: k, world: { x: w[0], y: w[1], z: w[2] || 0 }, space: v.space, viewportId: v.id, id: h.id, exact: ex,
            units: v.unitsName, unitsPerMM: 1 / v.s, paperUnitMM: ix.S && ix.S.paperView ? ix.S.paperView.unitMM : 1, paperUnits: ix.S && ix.S.paperView ? ix.S.paperView.unitsName : 'mm' });
        }
      }
    }
    const straightOnly = G && Array.isArray(G.curves) && G.curves.every(cu => cu.c3 && cu.c3.k === 'L') && !(G.parts && G.parts.length) && !(G.own && G.own.nodes && G.own.nodes.length);
    if (straightOnly) {
      // only lines: the insert point of the symbol it is part of is all the engine can add
      if (want.has('insertion')) { try { push(ix.snap.call(one, xmm, ymm, tolMM, { modes: ['insertion'] })); } catch (e) { /* none */ } }
    } else {
      // arcs, circles, curves, points: the engine's nearest point of each kind on this object
      for (const k of kinds) { try { push(ix.snap.call(one, xmm, ymm, tolMM, { modes: [k] })); } catch (e) { /* none */ } }
    }
  }
  // crossings: the nearest one, and the nearest of each pair of the closest objects
  if (want.has('intersection') && hits.length > 1) {
    const ids = hits.slice(0, 8).map(h => h.id);
    try { push(ix.snap.call(only(ix, ids), xmm, ymm, tolMM, { modes: ['intersection'] })); } catch (e) { /* none */ }
    const m = Math.min(ids.length, 6);
    for (let i = 0; i < m; i++) for (let j = i + 1; j < m; j++) { try { push(ix.snap.call(only(ix, [ids[i], ids[j]]), xmm, ymm, tolMM, { modes: ['intersection'] })); } catch (e) { /* none */ } }
  }
  const hitD = new Map(hits.map(h => [h.id, h.dist]));
  return group(raw, opts.unitM, engine, hitD);
}

// One entry per place: the best kind there (end before crossing before middle ...), every owner listed.
function group(raw, unitM, engine, hitD = new Map()) {
  const hd = (c) => (hitD.has(c.id) ? hitD.get(c.id) : 1e9);
  raw.sort((a, b) => a.d - b.d || rankOf(a.kind) - rankOf(b.kind) || hd(a) - hd(b));
  const groups = [];
  for (const c of raw) {
    const g = groups.find(o => samePlace(o.all[0], c, unitM));
    if (g) g.all.push(c); else groups.push({ all: [c] });
  }
  // the place is named after its best kind (end before crossing before middle ...), its object is the nearest
  // one that has that kind there
  const cands = groups.map(g => {
    const best = g.all.slice().sort((a, b) => rankOf(a.kind) - rankOf(b.kind) || hd(a) - hd(b) || a.d - b.d)[0];
    const owners = [];
    for (const c of g.all) if (!owners.some(w => w.id === c.id && w.kind === c.kind)) owners.push({ id: c.id, kind: c.kind });
    return { ...best, d: Math.min(...g.all.map(c => c.d)), owners };
  });
  cands.sort((a, b) => a.d - b.d || rankOf(a.kind) - rankOf(b.kind) || hd(a) - hd(b));
  const pick = cands[0] || (engine && engine.world ? { ...engine, owners: [{ id: engine.id, kind: engine.kind }] } : null);
  return { pick, cands };
}

// The point taken and, when another snap point is less than marginMM farther from the tap than it (a finger cannot
// tell them apart), the points to choose from, the taken one first (at most max). res: snapAround's result.
// more: how many more such points there are beyond max (the user can zoom in to reach them).
export function choicesOf(res, marginMM, max = 6) {
  const pick = res && res.pick;
  if (!pick || !POINT_KINDS.includes(pick.kind)) return { pick, choices: null, more: 0 };
  const near = res.cands.filter(c => c !== pick && c.d - pick.d < marginMM);
  return { pick, choices: near.length ? [pick, ...near].slice(0, max) : null, more: Math.max(0, near.length + 1 - max) };
}

// ---------- names in plain words ----------
const OBJ = {
  LINE: 'a line', LWPOLYLINE: 'an outline', POLYLINE2D: 'an outline', POLYLINE3D: 'an outline', POLYLINE: 'an outline',
  ARC: 'an arc', CIRCLE: 'a circle', ELLIPSE: 'an ellipse', SPLINE: 'a curve', DIMENSION: 'a dimension', INSERT: 'a symbol',
  HATCH: 'a hatch', SOLID: 'a filled shape', TRACE: 'a filled shape', '3DFACE': 'a face', POINT: 'a point', TEXT: 'a text',
  MTEXT: 'a text', ATTRIB: 'a symbol text', LEADER: 'a leader', MULTILEADER: 'a leader', MLINE: 'a wall line', RAY: 'a construction line',
  XLINE: 'a construction line', REGION: 'a region', WIPEOUT: 'a mask', ACAD_TABLE: 'a table', TABLE: 'a table',
};
export function objectWord(type) { return OBJ[type] || 'an object'; }
// A layer name as people read it: bound xref layers are "drawing$0$layer".
export function shortLayer(name) { return String(name == null ? '' : name).split('$0$').pop(); }

// Is the world point w an inner corner of the polyline described by info (not its first or last point)?
function isCorner(info, w) {
  const g = info && info.geom;
  if (!g || !Array.isArray(g.vertices) || g.vertices.length < 3) return false;
  const P = g.vertices.map(v => (Array.isArray(v) ? v : [v.x, v.y, v.z || 0]));
  const n = P.length, tol = 1e-9 * Math.max(1, Math.abs(w.x), Math.abs(w.y));
  for (let i = 0; i < n; i++) {
    if (Math.abs(P[i][0] - w.x) <= tol && Math.abs(P[i][1] - w.y) <= tol) return g.closed || (i > 0 && i < n - 1);
  }
  return false;
}

// { short: 'End', name: 'End of a line', layer: 'A-WALL' } for a snap result (info: ix.info of its object).
export function describe(p, info) {
  const kind = p && p.kind;
  const type = info && info.type;
  const obj = objectWord(type);
  const outline = /^an outline$/.test(obj);
  let short, name;
  switch (kind) {
    case 'endpoint':
      if (outline && isCorner(info, p.world)) { short = 'Corner'; name = 'Corner of ' + obj; }
      else { short = 'End'; name = 'End of ' + (outline ? 'an outline' : obj); }
      break;
    case 'midpoint': short = 'Middle'; name = outline ? 'Middle of a side of an outline' : 'Middle of ' + obj; break;
    case 'center': short = 'Centre'; name = 'Centre of ' + (type === 'ARC' || type === 'CIRCLE' || type === 'ELLIPSE' ? obj : 'a curve'); break;
    case 'quadrant': short = 'Quarter point'; name = 'Quarter point of ' + (type === 'ARC' || type === 'CIRCLE' || type === 'ELLIPSE' ? obj : 'a curve'); break;
    case 'node': short = 'Point'; name = type === 'DIMENSION' ? 'Measuring point of a dimension' : type === 'POINT' ? 'A point object' : 'Point of ' + obj; break;
    case 'insertion': short = 'Insert point'; name = 'Insert point of ' + (type === 'INSERT' || (info && info.insert) ? 'a symbol' : obj); break;
    case 'intersection': short = 'Crossing'; name = 'Where two lines cross'; break;
    case 'perpendicular': short = 'Square to'; name = 'Square to ' + obj; break;
    case 'nearest': short = 'On the line'; name = 'On ' + obj + ', approximate'; break;
    default: short = 'Free point'; name = 'Free point, approximate';
  }
  return { short, name, layer: info ? shortLayer(info.layer) : '', layerFull: info ? info.layer : '', type: type || '' };
}
