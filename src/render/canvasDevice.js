// Canvas 2D implementation of the drawing device (browser canvas or @napi-rs/canvas).
export const fontFamily = (key) => 'lapiz-' + key;

export class CanvasDevice {
  // view: { pxPerMM, offsetX (mm), offsetY (mm), background:[r,g,b]|null }
  constructor(ctx, view) { this.ctx = ctx; this.v = view; this.stack = 0; }
  begin(w, h) {
    const { ctx, v } = this;
    const cw = ctx.canvas.width, ch = ctx.canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (v.background !== null) { ctx.fillStyle = v.background ? `rgb(${v.background.join(',')})` : '#fff'; ctx.fillRect(0, 0, cw, ch); }
    const k = v.pxPerMM;
    this.k = k;
    if (v.topLeftPx) this.base = [k, 0, 0, -k, v.topLeftPx[0], v.topLeftPx[1] + h * k];
    else this.base = [k, 0, 0, -k, -(v.offsetX || 0) * k, ch + (v.offsetY || 0) * k];
    ctx.setTransform(...this.base);
    ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
    this.w = w; this.h = h;
  }
  save() { this.ctx.save(); }
  restore() { this.ctx.restore(); }
  _path(ops) {
    const ctx = this.ctx;
    ctx.beginPath();
    let i = 0;
    while (i < ops.length) {
      const o = ops[i];
      if (o === 0) { ctx.moveTo(ops[i + 1], ops[i + 2]); i += 3; }
      else if (o === 1) { ctx.lineTo(ops[i + 1], ops[i + 2]); i += 3; }
      else if (o === 2) { ctx.bezierCurveTo(ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4], ops[i + 5], ops[i + 6]); i += 7; }
      else { ctx.closePath(); i += 1; }
    }
  }
  clip(ops, evenodd) { this._path(ops); this.ctx.clip(evenodd ? 'evenodd' : 'nonzero'); }
  path(ops, s) {
    const ctx = this.ctx;
    this._path(ops);
    if (s.alpha != null && s.alpha < 1) ctx.globalAlpha = s.alpha;
    if (s.fill) { ctx.fillStyle = `rgb(${s.fill[0] | 0},${s.fill[1] | 0},${s.fill[2] | 0})`; ctx.fill(s.evenodd ? 'evenodd' : 'nonzero'); }
    if (s.stroke) {
      const minW = 1 / this.k; // one device pixel
      ctx.lineWidth = Math.max(s.lw || 0, minW * 0.8);
      ctx.strokeStyle = `rgb(${s.stroke[0] | 0},${s.stroke[1] | 0},${s.stroke[2] | 0})`;
      ctx.lineCap = s.cap || 'butt'; ctx.lineJoin = s.join || 'round';
      if (s.dash && s.dash.length) { ctx.setLineDash(s.dash.map(v => Math.max(v, 0))); ctx.lineDashOffset = s.phase || 0; } else ctx.setLineDash([]);
      ctx.stroke();
    }
    if (s.alpha != null && s.alpha < 1) ctx.globalAlpha = 1;
  }
  text(str, key, m, rgb, alpha) {
    const ctx = this.ctx;
    ctx.save();
    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.scale(0.01, -0.01);
    ctx.font = `100px "${fontFamily(key)}"`;
    ctx.fillStyle = `rgb(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0})`;
    if (alpha != null && alpha < 1) ctx.globalAlpha = alpha;
    ctx.textBaseline = 'alphabetic';
    if ('fontKerning' in ctx) ctx.fontKerning = 'none'; // same advances as the layout and the PDF (no kerning, like AutoCAD)
    ctx.fillText(str, 0, 0);
    ctx.restore();
  }
  image(img, m) {
    const ctx = this.ctx;
    const c = this.makeCanvas ? this.makeCanvas(img.w, img.h) : null;
    if (!c) return;
    const cx = c.getContext('2d');
    const id = cx.createImageData(img.w, img.h); id.data.set(img.rgba); cx.putImageData(id, 0, 0);
    ctx.save();
    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.scale(1 / img.w, -1 / img.h);
    ctx.drawImage(c, 0, -img.h);
    ctx.restore();
  }
  // Gradient fill of a path (hatch gradients). g (see render/gradient.js): m = [a,b,c,d,e,f] maps the gradient's local
  // frame to paper mm; type 'axial' (coords x0,y0,x1,y1) or 'radial' (x0,y0,r0,x1,y1,r1) in local units; stops =
  // [[offset 0..1, [r,g,b]], ...]; ext = local rectangle [x0,y0,x1,y1] covering the path. Colours extend past the ends.
  gradientFill(ops, evenodd, g, alpha) {
    const ctx = this.ctx;
    ctx.save();
    this._path(ops);
    ctx.clip(evenodd ? 'evenodd' : 'nonzero');
    ctx.transform(g.m[0], g.m[1], g.m[2], g.m[3], g.m[4], g.m[5]);
    const c = g.coords;
    const gr = g.type === 'radial' ? ctx.createRadialGradient(c[0], c[1], c[2], c[3], c[4], c[5]) : ctx.createLinearGradient(c[0], c[1], c[2], c[3]);
    for (const [o, rgb] of g.stops) gr.addColorStop(Math.max(0, Math.min(1, o)), `rgb(${Math.round(rgb[0])},${Math.round(rgb[1])},${Math.round(rgb[2])})`);
    ctx.fillStyle = gr;
    if (alpha != null && alpha < 1) ctx.globalAlpha = alpha;
    const e = g.ext;
    ctx.fillRect(e[0], e[1], e[2] - e[0], e[3] - e[1]);
    ctx.restore();
  }
  end() { this.ctx.setTransform(1, 0, 0, 1, 0, 0); }
}
