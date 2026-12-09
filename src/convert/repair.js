// Repairs what LibreDWG reads from a DWG converted by acad-ts (see convert/acadts.js), using values acad-ts read
// from the original file. Small module without the acad-ts dependency, so it stays in the main bundle.
import { ACI } from '../core/colors.js';

export function nearestAci(c) {
  const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
  let best = 7, bd = Infinity;
  for (let i = 1; i < 256; i++) { const t = ACI[i]; const d = (t[0] - r) ** 2 + (t[1] - g) ** 2 + (t[2] - b) ** 2; if (d < bd) { bd = d; best = i; } }
  return best;
}
// Puts back what the acad-ts round trip loses or LibreDWG reads differently from the converted file.
export function repairConvertedDb(db, repair) {
  const fixed = { trueColorAci: 0, mleaderColors: 0, layoutLimits: 0, viewportStyles: 0, tableDirections: 0 };
  const vpStyle = new Map((repair && repair.viewportStyles) || []);
  const tableDir = new Map((repair && repair.tableDirections) || []);
  const BYBLOCK = 0xc1000000 | 0;
  const seen = new Set();
  const fix = (e) => {
    if (!e || seen.has(e)) return;
    seen.add(e);
    // true colour: AutoCAD stores the nearest ACI next to the RGB value (used by CTB plot styles); acad-ts writes 0,
    // which reads back as ByBlock. Nearest ACI by RGB distance matches AutoCAD's stored value on all 863 true colour
    // entities of the owner's R02, R03, R05 and R09 drawings.
    if (e.colorIndex === 0 && typeof e.color === 'number') { e.colorIndex = nearestAci(e.color); fixed.trueColorAci++; }
    if (e.type === 'MULTILEADER') {
      // ByBlock comes back as "ACI 0" (same meaning in AutoCAD); the renderer expects the ByBlock method
      for (const k of ['leaderLineColor', 'textColor', 'blockContentColor']) {
        const v = e[k];
        if (typeof v === 'number' && ((v >>> 24) & 0xff) === 0xc3 && (v & 0xffff) === 0) { e[k] = BYBLOCK; fixed.mleaderColors++; }
      }
    }
    if (e.type === 'VIEWPORT' && !e.visualStyleId && vpStyle.has(String(e.handle).toUpperCase())) { e.visualStyleId = vpStyle.get(String(e.handle).toUpperCase()); fixed.viewportStyles++; }
    if ((e.type === 'ACAD_TABLE' || e.type === 'TABLE') && tableDir.has(String(e.handle).toUpperCase())) {
      const d = e.directionVector, t = tableDir.get(String(e.handle).toUpperCase());
      if (t && (!d || Math.abs(d.x || 0) + Math.abs(d.y || 0) < 1e-12)) { e.directionVector = { x: t[0], y: t[1], z: t[2] }; fixed.tableDirections++; }
    }
    if (e.attribs) e.attribs.forEach(fix);
  };
  for (const e of db.entities) fix(e);
  for (const b of db.tables.BLOCK_RECORD.entries) for (const e of b.entities || []) fix(e);
  // layout limits: acad-ts 3.10.0 writes the minimum limits twice, so the maximum is lost (sheet size and origin)
  const lays = new Map(((repair && repair.layouts) || []).map(l => [String(l.name).toLowerCase(), l]));
  for (const lay of (db.objects && db.objects.LAYOUT) || []) {
    const r = lays.get(String(lay.layoutName).toLowerCase());
    if (!r) continue;
    lay.minLimit = { x: r.min[0], y: r.min[1] }; lay.maxLimit = { x: r.max[0], y: r.max[1] }; fixed.layoutLimits++;
    if (!lay.viewportId && r.lastViewport) lay.viewportId = r.lastViewport;
  }
  if (repair && repair.activeVisualStyle) {
    const active = (db.tables.VPORT.entries || []).find(v => /^\*active$/i.test(v.name));
    if (active && !active.visualStyleObjectId) active.visualStyleObjectId = repair.activeVisualStyle;
  }
  return fixed;
}
