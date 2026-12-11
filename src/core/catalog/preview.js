// A small picture of a symbol (block), for the Symbols list: the block's own objects compiled by the drawing's
// compiler (scene.js) and drawn by the normal renderer (render.js renderSheet) on a tiny page that fits the symbol.
// Nothing is drawn by hand here. Black lines on white (colour mode "mono"), thinnest lines, as a symbol legend.
import { renderSheet, viewExtents } from '../../render/render.js';
import { viewTransform } from '../sheets.js';
import { CanvasDevice } from '../../render/canvasDevice.js';

const primsCache = new WeakMap(); // block record -> prims (block coordinates)

// The symbol's objects in its own coordinates (attribute definitions left out: a placed symbol shows its values,
// not the definition's tags).
export function blockPrims(drawing, name) {
  const b = drawing.blocks.get(name);
  if (!b) return null;
  let p = primsCache.get(b);
  if (!p) {
    p = drawing.compileBlockRecord({ handle: b.handle, name: b.name, entities: (b.entities || []).filter(e => e.type !== 'ATTDEF') }, 'model');
    primsCache.set(b, p);
  }
  return p;
}

// Draws the symbol into canvas (its whole area, centred, with a margin). Returns true when something was drawn,
// false for a symbol with nothing to draw (the canvas is left blank). o: { background: [r,g,b] | null, margin (0..0.4) }
export function drawBlockPreview(doc, name, canvas, o = {}) {
  const drawing = doc.drawing;
  const prims = blockPrims(drawing, name);
  const g = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  g.save(); g.setTransform(1, 0, 0, 1, 0, 0);
  if (o.background !== null) { g.fillStyle = `rgb(${(o.background || [255, 255, 255]).join(',')})`; g.fillRect(0, 0, W, H); } else g.clearRect(0, 0, W, H);
  g.restore();
  if (!prims || !prims.length) return false;
  const probe = viewTransform([0, 0, 1], 0, [0, 0, 0], 1, [0, 0], [0, 0]);
  const ext = viewExtents(prims, probe.V, (p) => p.t !== 'xline' && !p.meshFace);
  if (!ext) return false;
  const b = ext.box;
  // the page: 100 mm on its longer side, the canvas's shape
  const pw = 100, ph = 100 * H / W;
  const m = Math.max(0, Math.min(0.4, o.margin != null ? o.margin : 0.1));
  const w = Math.max(b[2] - b[0], 1e-9), h = Math.max(b[3] - b[1], 1e-9);
  const sc = Math.min(pw * (1 - 2 * m) / w, ph * (1 - 2 * m) / h);
  if (!(sc > 0) || !isFinite(sc)) return false;
  const vt = viewTransform([0, 0, 1], 0, [0, 0, 0], sc, [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], [pw / 2, ph / 2]);
  const geometry = { widthMM: pw, heightMM: ph, items: [{ prims, vt, clipRect: [0, 0, pw, ph], dashScale: sc, visualStyle: null, frozen: null }] };
  const dev = new CanvasDevice(g, { pxPerMM: W / pw, topLeftPx: [0, 0], background: null });
  dev.makeCanvas = o.makeCanvas || ((cw, ch) => {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(cw, ch);
    const c = document.createElement('canvas'); c.width = cw; c.height = ch; return c;
  });
  g.save();
  try { renderSheet(drawing, { kind: 'model' }, dev, { geometry, colorMode: 'mono', plotLineweights: false }); }
  finally { g.restore(); }
  return true;
}
