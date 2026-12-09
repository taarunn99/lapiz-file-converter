// Temporary stand-in for src/engine.js (same API). Draws a sample sheet.
export async function initEngine() { await new Promise(r => setTimeout(r, 50)); }
export async function openDrawing(buf, fileName) {
  await new Promise(r => setTimeout(r, 300));
  return {
    name: fileName,
    sheets: [
      { index: 0, name: 'Model', kind: 'model', widthMM: 420, heightMM: 297 },
      { index: 1, name: 'Layout1', kind: 'layout', widthMM: 297, heightMM: 210 },
    ],
    has3D: true,
    warnings: ['Preview build: the drawing engine is still being installed, this is sample output.'],
    _bytes: buf.byteLength,
  };
}
export function renderSheetToCanvas(doc, idx, canvas, { pxPerMM = 2, offsetX = 0, offsetY = 0 } = {}) {
  const s = doc.sheets[idx]; const ctx = canvas.getContext('2d');
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#fff'; ctx.fillRect(offsetX, offsetY, s.widthMM * pxPerMM, s.heightMM * pxPerMM);
  ctx.translate(offsetX, offsetY); ctx.scale(pxPerMM, pxPerMM);
  ctx.strokeStyle = '#000'; ctx.lineWidth = 0.35;
  ctx.strokeRect(10, 10, s.widthMM - 20, s.heightMM - 20);
  ctx.beginPath(); for (let x = 30; x < s.widthMM - 20; x += 20) { ctx.moveTo(x, 40); ctx.lineTo(x, s.heightMM - 40); } ctx.stroke();
  ctx.fillStyle = '#000'; ctx.font = '8px Arial'; ctx.fillText(doc.name + ' / ' + s.name + ' (sample)', 16, 24);
  ctx.restore();
}
const dummyPdf = () => new TextEncoder().encode('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
export async function exportPDF() { return dummyPdf(); }
export async function export3DPDF() { return dummyPdf(); }
export async function exportPNG(doc, idx, { dpi = 150 } = {}) {
  const s = doc.sheets[idx]; const pxPerMM = dpi / 25.4;
  const c = document.createElement('canvas'); c.width = Math.round(s.widthMM * pxPerMM); c.height = Math.round(s.heightMM * pxPerMM);
  renderSheetToCanvas(doc, idx, c, { pxPerMM });
  return new Promise(r => c.toBlob(r, 'image/png'));
}
export function get3DMeshes() {
  const P = [0,0,0, 100,0,0, 100,60,0, 0,60,0, 0,0,40, 100,0,40, 100,60,40, 0,60,40];
  const F = [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 1,2,6, 1,6,5, 2,3,7, 2,7,6, 3,0,4, 3,4,7];
  const pos = [], idx = []; F.forEach((v, i) => { pos.push(P[v*3], P[v*3+1], P[v*3+2]); idx.push(i); });
  const nrm = new Float32Array(pos.length);
  for (let i = 0; i < pos.length; i += 9) { const ax = pos[i+3]-pos[i], ay = pos[i+4]-pos[i+1], az = pos[i+5]-pos[i+2], bx = pos[i+6]-pos[i], by = pos[i+7]-pos[i+1], bz = pos[i+8]-pos[i+2]; let nx = ay*bz-az*by, ny = az*bx-ax*bz, nz = ax*by-ay*bx; const l = Math.hypot(nx,ny,nz)||1; for (let k = 0; k < 3; k++) { nrm[i+k*3] = nx/l; nrm[i+k*3+1] = ny/l; nrm[i+k*3+2] = nz/l; } }
  const E = [0,1,1,2,2,3,3,0,4,5,5,6,6,7,7,4,0,4,1,5,2,6,3,7].flatMap(v => [P[v*3], P[v*3+1], P[v*3+2]]);
  return [{ positions: new Float32Array(pos), normals: nrm, indices: new Uint32Array(idx), color: [150, 180, 230], edges: new Float32Array(E) }];
}
export async function exportGLB() { return new Uint8Array([0x67, 0x6c, 0x54, 0x46]); }
