// Default plot colour mapping (used when no CTB mapper is supplied).
export function plotColorFallback(c, mode = 'color', ctb) {
  if (!c) return [0, 0, 0];
  if (c.bg) return [255, 255, 255];
  if (ctb && ctb.colorFor) { const r = ctb.colorFor(c); if (r) return r; }
  const rgb = c.rgb || [0, 0, 0];
  if (mode === 'mono') return [0, 0, 0];
  if (mode === 'gray') { if (c.aci === 7) return [0, 0, 0]; const l = Math.round(0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]); return [l, l, l]; }
  if (c.aci === 7) return [0, 0, 0];
  return rgb;
}
