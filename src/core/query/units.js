// Drawing units (INSUNITS) and scale text.
// INSUNITS codes as AutoCAD defines them (DXF reference, header variable $INSUNITS).
const UNITS = [
  ['unitless', null], ['in', 0.0254], ['ft', 0.3048], ['mi', 1609.344], ['mm', 0.001], ['cm', 0.01], ['m', 1], ['km', 1000],
  ['microinch', 0.0254e-6], ['mil', 0.0254e-3], ['yd', 0.9144], ['angstrom', 1e-10], ['nm', 1e-9], ['micron', 1e-6], ['dm', 0.1],
  ['dam', 10], ['hm', 100], ['Gm', 1e9], ['AU', 149597870700], ['ly', 9460730472580800], ['pc', 3.0856775814913673e16],
  ['US survey ft', 1200 / 3937], ['US survey in', 100 / 3937], ['US survey yd', 3600 / 3937], ['US survey mi', 6336000 / 3937],
];
const LONG = { unitless: 'no units set', in: 'inches', ft: 'feet', mi: 'miles', mm: 'millimetres', cm: 'centimetres', m: 'metres', km: 'kilometres', yd: 'yards', dm: 'decimetres' };

// doc.units: { code, name, toMeters, label }
export function unitsOf(header) {
  const H = header || {};
  const code = Number.isInteger(H.INSUNITS) && H.INSUNITS >= 0 && H.INSUNITS < UNITS.length ? H.INSUNITS : 0;
  const [name, toMeters] = UNITS[code];
  return { code, name, toMeters, label: LONG[name] || name, metric: H.MEASUREMENT === 1 };
}

// Scale of a view: unitsPerMM = drawing units per paper mm. Real scale when the units are known: model mm per paper
// mm ('1:100'; enlargements as '2:1'); drawings without units get AutoCAD's own ratio of drawing units to paper units
// with assumed: true.
export function scaleTextOf(unitsPerMM, units, paperUnitMM = 1) {
  if (!(unitsPerMM > 0) || !isFinite(unitsPerMM)) return { text: null, ratio: null, assumed: false };
  let ratio, assumed = false;
  if (units && units.toMeters) ratio = unitsPerMM * units.toMeters * 1000; // model mm per paper mm
  else { ratio = unitsPerMM * paperUnitMM; assumed = true; } // drawing units per paper unit, as AutoCAD shows it
  return { text: ratioText(ratio), ratio, assumed, standard: isStandardRatio(ratio) };
}
// AutoCAD's default scale list (metric and imperial entries as model mm per paper mm), to 1e-6 relative.
const STANDARD = [1, 2, 4, 5, 8, 10, 16, 20, 25, 30, 40, 50, 75, 100, 125, 150, 200, 250, 500, 1000, 1250, 2000, 2500, 5000, 10000,
  1 / 2, 1 / 4, 1 / 5, 1 / 8, 1 / 10, 1 / 100, 12, 24, 48, 64, 96, 128, 192, 240, 480, 600, 960, 1200, 1920, 2400, 4800];
export function isStandardRatio(r) { return r > 0 && STANDARD.some(x => Math.abs(r - x) <= 1e-6 * x); }
export function ratioText(r) {
  if (!(r > 0)) return null;
  const nice = (x) => {
    const k = Math.round(x);
    if (Math.abs(x - k) <= 1e-6 * Math.max(1, x)) return String(k);
    const s = x >= 100 ? x.toFixed(1) : x >= 10 ? x.toFixed(2) : x.toFixed(3);
    return s.replace(/\.?0+$/, '');
  };
  return r >= 1 - 1e-9 ? '1:' + nice(r) : nice(1 / r) + ':1';
}
