// 3D PDF: one page with a U3D 3D annotation (rotatable in Adobe Acrobat / Reader).
// Viewers without 3D support show the poster image stored as the annotation appearance.
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { buildU3D } from './u3d.js';
import { meshBounds } from './mesh3d.js';
import { encodePNG } from '../util/png.js';

const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// camera looking from `dir` (from target towards the eye) at the bbox centre
export function cameraFor(meshes, dir = [1, -1, 1]) {
  const { min, max } = meshBounds(meshes);
  const c = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const r = Math.max(1e-6, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  const fwd = norm([-dir[0], -dir[1], -dir[2]]);
  let up = [0, 0, 1];
  if (Math.abs(fwd[2]) > 0.999) up = [0, 1, 0];
  const right = norm(cross(fwd, up));
  const up2 = norm(cross(right, fwd));
  const fov = 30;
  const dist = r / Math.sin((fov / 2) * Math.PI / 180) * 1.05;
  const pos = [c[0] - fwd[0] * dist, c[1] - fwd[1] * dist, c[2] - fwd[2] * dist];
  return { c2w: [...right, ...up2, ...fwd, ...pos], dist, fov, center: c, radius: r };
}

export async function build3DPdf(meshes, { posterRGBA = null, posterW = 0, posterH = 0, title = '3D model', pageW = 842, pageH = 595 } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setProducer('Lapiz File Converter');
  const page = doc.addPage([pageW, pageH]);
  const ctx = doc.context;
  const margin = 24;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(title.slice(0, 120), { x: margin, y: pageH - margin - 4, size: 11, font, color: rgb(0.1, 0.1, 0.1) });
  page.drawText('Open in Adobe Acrobat or Reader and click the model to rotate it.', { x: margin, y: margin - 12 + 4, size: 8, font, color: rgb(0.4, 0.4, 0.4) });
  const rect = [margin, margin, pageW - margin, pageH - margin - 16];
  const rw = rect[2] - rect[0], rh = rect[3] - rect[1];

  const u3d = buildU3D(meshes.map((m, i) => ({ ...m, name: 'm' + i })));
  const cam = cameraFor(meshes);
  const bg = ctx.obj({ Type: '3DBG', Subtype: 'SC', C: [1, 1, 1] });
  const view = ctx.obj({
    Type: '3DView', XN: PDFString.of('Default'), IN: PDFString.of('Default'), MS: 'M',
    C2W: cam.c2w, CO: cam.dist,
    P: ctx.obj({ Subtype: 'P', FOV: cam.fov, PS: 'Min' }),
    BG: bg,
    LS: ctx.obj({ Type: '3DLightingScheme', Subtype: 'CAD' }),
    RM: ctx.obj({ Type: '3DRenderMode', Subtype: 'SolidOutline' }),
  });
  const viewRef = ctx.register(view);
  const stream = ctx.flateStream(u3d, { Type: '3D', Subtype: 'U3D', VA: [viewRef], DV: 0 });
  const streamRef = ctx.register(stream);

  // poster appearance
  let apRef = null;
  if (posterRGBA && posterW && posterH) {
    const png = encodePNG(posterRGBA, posterW, posterH, { alpha: false });
    const img = await doc.embedPng(png);
    // fit poster into the rect keeping aspect
    const s = Math.min(rw / posterW, rh / posterH);
    const iw = posterW * s, ih = posterH * s, ix = (rw - iw) / 2, iy = (rh - ih) / 2;
    const content = `q 1 1 1 rg 0 0 ${rw} ${rh} re f Q q ${iw.toFixed(3)} 0 0 ${ih.toFixed(3)} ${ix.toFixed(3)} ${iy.toFixed(3)} cm /Im0 Do Q`;
    const ap = ctx.flateStream(new TextEncoder().encode(content), {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, rw, rh],
      Resources: ctx.obj({ XObject: ctx.obj({ Im0: img.ref }) }),
    });
    apRef = ctx.register(ap);
  }
  const annotDict = {
    Type: 'Annot', Subtype: '3D', Rect: rect, F: 4,
    Contents: PDFString.of(title + ' (3D model)'),
    '3DD': streamRef, '3DV': viewRef,
    '3DA': ctx.obj({ A: 'PO', D: 'PC', DIS: 'U' }),
    '3DI': true,
    P: page.ref,
  };
  if (apRef) annotDict.AP = ctx.obj({ N: apRef });
  const annotRef = ctx.register(ctx.obj(annotDict));
  page.node.set(PDFName.of('Annots'), ctx.obj([annotRef]));
  // 3D requires PDF 1.6+
  return await doc.save({ useObjectStreams: false });
}
