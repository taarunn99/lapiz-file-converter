// Short plain-language notes for the user about content that cannot be shown and about print colours.
// No technical terms, no em or en dashes.
const plural = (n, one, many) => (n === 1 ? one : many);

// Counts drawn content of the kinds this tool cannot show, on the sheets the user sees (Model and layouts,
// blocks inserted there, at any depth), on layers that are on, thawed and plotted.
// raw: result of readRawInfo (underlays and add-on objects that never reach the converted data).
// Pasted (OLE) objects are counted only when drawing.canDrawOle is missing or says no for them, so the OLE
// renderer can set drawing.canDrawOle = (entity) => true to remove the note for the ones it shows.
// The same holds for drawing.canDrawProxy and proxy objects.
export function countSkipped(drawing, sheetsRaw, raw) {
  const { blocks, blocksByHandle, layers } = drawing;
  const noPlot = drawing.noPlot || (() => false);
  const hidden = (layerName) => { const L = layers.get(layerName); return !!(L && (L.off || L.frozen || noPlot(L))); };
  const roots = [];
  const ms = blocks.get('*Model_Space') || [...blocks.values()].find(b => /^\*model_space$/i.test(b.name));
  if (ms) roots.push(ms);
  for (const s of sheetsRaw) {
    if (s.kind !== 'layout' || !s.layout) continue;
    const b = blocksByHandle.get(String(s.layout.paperSpaceTableId).toUpperCase());
    if (b) roots.push(b);
  }
  const seen = new Set(), stack = roots.slice();
  const counts = { ole: 0, pdf: 0, dwf: 0, dgn: 0, image: 0, shape: 0, proxy: 0, addon: 0 };
  const canOle = typeof drawing.canDrawOle === 'function' ? drawing.canDrawOle : null;
  const canProxy = typeof drawing.canDrawProxy === 'function' ? drawing.canDrawProxy : null;
  while (stack.length) {
    const b = stack.pop();
    if (!b || seen.has(b)) continue;
    seen.add(b);
    for (const e of b.entities || []) {
      if (e.isVisible === false) continue;
      if (e.layer && e.layer !== '0' && hidden(e.layer)) continue;
      switch (e.type) {
        case 'INSERT': { const c = blocks.get(e.name); if (c && !seen.has(c)) stack.push(c); break; }
        case 'OLE2FRAME': case 'OLEFRAME': if (!(canOle && canOle(e))) counts.ole++; break;
        case 'IMAGE': counts.image++; break;
        case 'SHAPE': counts.shape++; break;
        case 'ACAD_PROXY_ENTITY': if (!(canProxy && canProxy(e))) counts.proxy++; break;
        default: break;
      }
    }
  }
  const shownHandles = new Set([...seen].map(b => String(b.handle).toUpperCase()));
  for (const r of (raw && raw.skipped) || []) {
    if (!shownHandles.has(String(r.owner).toUpperCase())) continue;
    if (r.layer && r.layer !== '0' && hidden(r.layer)) continue;
    if (counts[r.kind] != null) counts[r.kind] += r.count;
  }
  return counts;
}

export function skippedNotes(c) {
  const out = [];
  if (c.ole) out.push(`${c.ole} pasted ${plural(c.ole, 'object', 'objects')} (for example a table copied from Excel) cannot be shown, so ${plural(c.ole, 'it is', 'they are')} left blank.`);
  const und = c.pdf + c.dwf + c.dgn;
  if (und) {
    const what = c.dwf || c.dgn ? 'PDF, DWF or DGN' : 'PDF';
    out.push(`${und} attached ${what} ${plural(und, 'file is', 'files are')} not inside this drawing, so ${plural(und, 'it is', 'they are')} left out.`);
  }
  if (c.image) out.push(`${c.image} attached ${plural(c.image, 'picture is', 'pictures are')} not inside this drawing, so only ${plural(c.image, 'its outline is', 'their outlines are')} shown.`);
  if (c.shape) out.push(`${c.shape} ${plural(c.shape, 'symbol', 'symbols')} from a separate symbol file cannot be shown.`);
  const prox = c.proxy + c.addon;
  if (prox) out.push(`${prox} ${plural(prox, 'object was', 'objects were')} made with an add-on program and cannot be drawn, so ${plural(prox, 'it is', 'they are')} left out.`);
  return out;
}

// Print colour tables the drawing asks for that are not inside the file (custom .ctb / .stb files).
// AutoCAD on a computer without the file prints colours as drawn, and so does this tool.
// isKnown(name): true for the tables AutoCAD ships (their content is known without the file).
export function plotStyleNote(sheetsRaw, hasCustom, isKnown) {
  if (hasCustom) return null;
  const names = [];
  for (const s of sheetsRaw) {
    const name = String(s.ctb || '').trim();
    if (!name || /^none$/i.test(name)) continue;
    const ps = s.layout && s.layout.plotSettings;
    if (ps && typeof ps.layoutFlag === 'number' && !(ps.layoutFlag & 32)) continue; // "Plot with plot styles" is off
    if (isKnown && isKnown(name)) continue;
    if (!names.some(x => x.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  if (!names.length) return null;
  const list = names.length === 1 ? names[0] : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  return `This drawing was set up to print with ${names.length === 1 ? 'a colour table called' : 'colour tables called'} ${list} that ${names.length === 1 ? 'is' : 'are'} not inside the file, so colours are shown as drawn. If the printed sheets should be black, choose Black and white under Colours.`;
}
