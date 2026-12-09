// AutoCAD gradient hatch fills as device shadings (axial or radial with colour stops, plus an exact lattice for
// CURVED), see device.gradientFill.
//
// The shapes follow AutoCAD's nine predefined gradients, with the measurements of BricsCAD V26 PDF output
// (AutoCAD-compatible) published with OpenCADStudio's hatch model: t = 0 is colour 1, t = 1 is colour 2, in the
// frame (u along the gradient angle, w to its left) of the boundary's extent, half extents A (u) and B (w),
// M = max(A, B), D = half diagonal of the boundary's bounding box, rise(x) = sin(PI/2 * clamp(x, 0, 1)):
//   LINEAR         t = s/4 + (1 - s/4) * (u + A) / 2A
//   CYLINDER       rise up from u = -A to the peak at u = -s*A/2, then down to u = A
//   SPHERICAL      rise(1 - |(u, w) - (-s*M/2, s*M/2)| / M)
//   HEMISPHERICAL  rise(1 - |(u, w) - (-0.745*s*D, -1.034*D + 0.307*s*D)| / 2.018D)
//   CURVED         rise((B(1 + 0.133q) - w') / (B(2 + 0.198q)) - 0.0708 q (u'/A)^2), q = (A/M)^2,
//                  u' = u + 0.631*s*A, w' = w - 0.124*s*B
//   INV...         1 - t of the same shape
// s is the gradient shift (0 centred, 1 shifted: "up and to the left", the light source to the left).
// CURVED has parabolic contours of equal curvature; they are drawn as a radial shading of equal circles moving
// along w, each circle osculating the parabola at its apex (inside the frame the blend value differs by at most
// 0.2 % of the colour range when centred and 1.2 % at the far corner when fully shifted).

const rise = (x) => Math.sin(Math.PI / 2 * Math.max(0, Math.min(1, x)));
const N = 24; // samples per monotonic part of a profile

// g: prim.gradient (see core/hatch.js hatchGradient); P: projector (x,y,z) -> paper mm; colorFn maps an rgb for the
// output colour mode. Returns { m, type, coords, stops, mesh, ext } in local frame units (mesh: optional lattice
// { cols, rows, pts:[u,w,...], rgb:[[r,g,b],...] } row by row), or null (draw a flat fill).
export function gradientShading(g, P, colorFn) {
  if (!g || !g.o || !g.colors || g.colors.length < 2) return null;
  const O = P(g.o[0], g.o[1], g.o[2]);
  const U = P(g.o[0] + g.u[0], g.o[1] + g.u[1], g.o[2] + g.u[2]), W = P(g.o[0] + g.w[0], g.o[1] + g.w[1], g.o[2] + g.w[2]);
  const m = [U[0] - O[0], U[1] - O[1], W[0] - O[0], W[1] - O[1], O[0], O[1]];
  const det = m[0] * m[3] - m[1] * m[2];
  if (!isFinite(det) || Math.abs(det) < 1e-12 * Math.max(1e-30, Math.hypot(m[0], m[1]) * Math.hypot(m[2], m[3]))) return null;
  const A = g.a, B = g.b, D = g.d, M = Math.max(A, B), s = g.shift || 0;
  const name = g.name || 'LINEAR';
  const inv = /^INV/.test(name), kind = name.replace(/^INV/, '');
  const c1 = g.colors[0], c2 = g.colors[1];
  const col = (t) => { if (inv) t = 1 - t; return colorFn([c1[0] + (c2[0] - c1[0]) * t, c1[1] + (c2[1] - c1[1]) * t, c1[2] + (c2[2] - c1[2]) * t]); };
  const stops = [];
  const add = (x, t) => { if (stops.length && x <= stops[stops.length - 1][0] + 1e-9) return; stops.push([x, col(t)]); };
  const profile = (f) => { for (let k = 0; k <= N; k++) add(k / N, f(k / N)); };
  let type = 'axial', coords, mesh = null;
  if (kind === 'CYLINDER') {
    const xp = 0.5 - s / 4; // peak at u = -s*A/2
    coords = [-A, 0, A, 0];
    for (let k = 0; k <= N; k++) add(xp * k / N, rise(k / N));
    for (let k = 1; k <= N; k++) { const x = xp + (1 - xp) * k / N; add(x, rise((1 - x) / (1 - xp))); }
  } else if (kind === 'SPHERICAL') {
    const off = s * M / 2;
    type = 'radial'; coords = [-off, off, 0, -off, off, M];
    profile((x) => rise(1 - x));
  } else if (kind === 'HEMISPHERICAL') {
    const cu = -0.745 * s * D, cw = -1.034 * D + 0.307 * s * D, R = 2.018 * D;
    type = 'radial'; coords = [cu, cw, 0, cu, cw, R];
    profile((x) => rise(1 - x));
  } else if (kind === 'CURVED') {
    const q = (A / M) * (A / M);
    const C0 = B * (1 + 0.133 * q), E = B * (2 + 0.198 * q);
    const du = -0.631 * s * A, dw = 0.124 * s * B;
    const R = (M * M) / (2 * 0.0708 * E); // 1 / (2 g E), g = 0.0708 q / A^2 = 0.0708 / M^2
    if (R > 1000 * M) coords = [du, C0 + dw, du, C0 - E + dw];
    else { type = 'radial'; coords = [du, C0 - R + dw, R, du, C0 - R - E + dw, R]; }
    profile(rise);
    // exact values on a lattice for devices with mesh shadings (PDF): equal-radius radial shadings are not drawn
    // correctly by every PDF viewer (cairo-based ones paint them flat)
    const L = (u, w) => (C0 - (w - dw)) / E - 0.0708 * q * ((u - du) / A) * ((u - du) / A);
    const cols = 13, rows = 25, pad = 0.05 * M, pts = [], rgb = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const u = -A - pad + (2 * A + 2 * pad) * i / (cols - 1), w = -B - pad + (2 * B + 2 * pad) * j / (rows - 1);
      pts.push(u / M, w / M); rgb.push(col(rise(L(u, w))));
    }
    mesh = { cols, rows, pts, rgb };
  } else { // LINEAR and unknown names
    const st = s / 4;
    coords = [-A, 0, A, 0];
    add(0, st); add(1, 1);
  }
  // express the frame in units of M so coordinates stay near 1 whatever the drawing units
  const pad = 0.05 * M, k = 1 / M;
  for (let i = 0; i < 4; i++) m[i] *= M;
  return { m, type, coords: coords.map(v => v * k), stops, mesh, ext: [(-A - pad) * k, (-B - pad) * k, (A + pad) * k, (B + pad) * k] };
}
