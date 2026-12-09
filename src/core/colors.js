// AutoCAD Color Index (ACI) palette and color helpers.
function hsvToRgb(h, s, v) {
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0]; else if (h < 120) [r, g, b] = [x, c, 0]; else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c]; else if (h < 300) [r, g, b] = [x, 0, c]; else [r, g, b] = [c, 0, x];
  return [(r + m), (g + m), (b + m)];
}
export const ACI = (() => {
  const t = new Array(256);
  t[0] = [0, 0, 0];
  t[1] = [255, 0, 0]; t[2] = [255, 255, 0]; t[3] = [0, 255, 0]; t[4] = [0, 255, 255];
  t[5] = [0, 0, 255]; t[6] = [255, 0, 255]; t[7] = [255, 255, 255]; t[8] = [128, 128, 128]; t[9] = [192, 192, 192];
  const vals = [255, 204, 153, 127, 76];
  for (let i = 10; i < 250; i++) {
    const g = Math.floor(i / 10) - 1, k = i % 10;
    const hue = g * 15;
    const v = vals[k >> 1] / 255;
    let [r, gg, b] = hsvToRgb(hue, 1, 1);
    if (k & 1) { r = 0.5 + 0.5 * r; gg = 0.5 + 0.5 * gg; b = 0.5 + 0.5 * b; }
    t[i] = [Math.floor(r * v * 255 + 1e-6), Math.floor(gg * v * 255 + 1e-6), Math.floor(b * v * 255 + 1e-6)];
  }
  const grays = [51, 80, 105, 130, 190, 255];
  for (let i = 0; i < 6; i++) t[250 + i] = [grays[i], grays[i], grays[i]];
  return t;
})();

export function rgbInt(c) { return [(c >> 16) & 255, (c >> 8) & 255, c & 255]; }
export function luminance(c) { return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]; }
