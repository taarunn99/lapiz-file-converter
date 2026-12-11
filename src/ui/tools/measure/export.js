// Takeoff list export: Excel (.xlsx, written by hand and zipped with fflate), CSV and tab separated text for
// the clipboard. Numbers are written with full precision; the Excel number formats only change how they show.
import { zipSync, strToU8 } from 'fflate';
import { totals, withWaste } from './calc.js';

export const COLUMNS = ['No.', 'Name', 'Category', 'Quantity', 'Unit', 'Height, m', 'Waste %', 'Quantity with waste',
  'Sheet', 'Viewport scale', 'Accuracy', 'Measured in drawing units', 'Drawing units', 'Notes'];

// Height of an upstand, skirting or wall row in metres ('' for other rows). Rows saved before the Height column
// carry it only in their note ("height 150 mm").
export function heightOf(r) {
  if (Number.isFinite(r.heightM) && r.heightM > 0) return r.heightM;
  if (r.kind === 'upstand' || r.kind === 'upstand-area' || r.kind === 'wall') {
    const m = /height ([\d,]*\.?\d+) mm/i.exec(r.note || '');
    if (m) { const v = parseFloat(m[1].replace(/,/g, '')); if (v > 0) return v / 1000; }
  }
  return '';
}
function rowValues(r, i) {
  return [i + 1, r.name || '', r.category || '', r.qty, r.unit, heightOf(r), Number(r.wastePct) || 0, withWaste(r.qty, r.wastePct),
    r.sheetName || '', r.scaleText || '', r.exact ? 'Exact' : 'Approximate',
    Number.isFinite(r.value) ? r.value : '', r.valueUnits || '', r.note || ''];
}

// ---------- CSV and clipboard ----------
const num = (v) => (typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : v);
function csvCell(v) {
  const s = num(v) == null ? '' : String(num(v));
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function toCSV(rows) {
  const lines = [COLUMNS.map(csvCell).join(',')];
  rows.forEach((r, i) => lines.push(rowValues(r, i).map(csvCell).join(',')));
  return '﻿' + lines.join('\r\n') + '\r\n'; // BOM: Excel then reads m² and Arabic names correctly
}
export function toTSV(rows, categories) {
  const clean = (v) => String(num(v) ?? '').replace(/[\t\r\n]+/g, ' ');
  const lines = [COLUMNS.join('\t')];
  rows.forEach((r, i) => lines.push(rowValues(r, i).map(clean).join('\t')));
  const t = totals(rows, categories);
  if (t.length) {
    lines.push('');
    lines.push(['Category', 'Unit', 'Total', 'Total with waste'].join('\t'));
    for (const x of t) lines.push([x.category, x.unit, x.qty, x.withWaste].map(clean).join('\t'));
  }
  return lines.join('\n') + '\n';
}

// ---------- Excel ----------
const esc = (s) => String(s)
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i) => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = (i - m - 1) / 26; } return s; };
const ref = (c, r) => colName(c) + r;

// style ids (cellXfs order below)
const S = { text: 0, head: 1, q2: 2, q0: 3, pct: 4, gen: 5, q2b: 6, textb: 7, title: 8, date: 9, q3: 10 };
// Takeoff sheet columns used by formulas (0 based): quantity, unit, waste %, with waste, accuracy
const COL = { qty: 3, unit: 4, height: 5, waste: 6, ww: 7, acc: 10, last: COLUMNS.length - 1 };
const L = (c) => colName(c);
const FMT = { q2: 164, q0: 165, pct: 166, q3: 167 };

function stylesXml(catColors) {
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE4ECFB"/><bgColor indexed="64"/></patternFill></fill>'];
  const catFill = [];
  for (const c of catColors) {
    catFill.push(fills.length);
    fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${tint(c)}"/><bgColor indexed="64"/></patternFill></fill>`);
  }
  const xf = (numFmt, font, fill) => `<xf numFmtId="${numFmt}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0"${numFmt ? ' applyNumberFormat="1"' : ''}${font ? ' applyFont="1"' : ''}${fill ? ' applyFill="1"' : ''}/>`;
  // order must match S above
  const xfs = [
    xf(0, 0, 0),
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf>',
    xf(FMT.q2, 0, 0), xf(FMT.q0, 0, 0), xf(FMT.pct, 0, 0), xf(0, 0, 0),
    xf(FMT.q2, 1, 0), xf(0, 1, 0), xf(0, 2, 0), xf(22, 0, 0), xf(FMT.q3, 0, 0),
  ];
  const catXf = catFill.map(f => { xfs.push(xf(0, 0, f)); return xfs.length - 1; });
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<numFmts count="4"><numFmt numFmtId="${FMT.q2}" formatCode="#,##0.00"/><numFmt numFmtId="${FMT.q0}" formatCode="#,##0"/>` +
    `<numFmt numFmtId="${FMT.pct}" formatCode="0.0"/><numFmt numFmtId="${FMT.q3}" formatCode="#,##0.000"/></numFmts>` +
    '<fonts count="3"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><b/><sz val="14"/><name val="Calibri"/><family val="2"/></font></fonts>' +
    `<fills count="${fills.length}">${fills.join('')}</fills>` +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';
  return { xml, catXf };
}
// A light tint of a category colour for the Category cell, so the sheet matches the drawing.
function tint(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  const v = m ? parseInt(m[1], 16) : 0x888888;
  const ch = (s) => Math.round(((v >> s) & 255) * 0.22 + 255 * 0.78);
  return [ch(16), ch(8), ch(0)].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function cell(c, r, v, s = 0, f = null) {
  const at = `r="${ref(c, r)}"${s ? ` s="${s}"` : ''}`;
  if (f) return `<c ${at}><f>${esc(f)}</f>${typeof v === 'number' && Number.isFinite(v) ? `<v>${v}</v>` : ''}</c>`;
  if (typeof v === 'number') return Number.isFinite(v) ? `<c ${at}><v>${v}</v></c>` : `<c ${at}/>`;
  if (v == null || v === '') return s ? `<c ${at}/>` : '';
  return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
}
function sheetXml(rowsXml, { cols, freeze, filter, lastRow, lastCol }) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<dimension ref="A1:${ref(lastCol, Math.max(1, lastRow))}"/>` +
    '<sheetViews><sheetView workbookViewId="0">' +
    (freeze ? `<pane ySplit="${freeze - 1}" topLeftCell="A${freeze}" activePane="bottomLeft" state="frozen"/>` : '') +
    '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${cols.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    (filter ? `<autoFilter ref="${filter}"/>` : '') +
    '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
    '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    '</worksheet>';
}

// meta: { fileName, drawingUnits (text), exportedAt (Date) }
export function toXLSX(rows, categories, meta = {}) {
  const cats = [...(categories || [])];
  for (const r of rows) if (!cats.some(c => c.name === r.category)) cats.push({ name: r.category, color: r.color || '#888888' });
  const { xml: styles, catXf } = stylesXml(cats.map(c => c.color));
  const catStyle = (name) => { const i = cats.findIndex(c => c.name === name); return i >= 0 ? catXf[i] : 0; };
  const qStyle = (unit) => (unit === 'nos' ? S.q0 : S.q2);

  // Takeoff sheet: one row per measurement
  const T = [];
  T.push(`<row r="1" ht="30" customHeight="1">${COLUMNS.map((h, c) => cell(c, 1, h, S.head)).join('')}</row>`);
  rows.forEach((r, i) => {
    const n = i + 2, v = rowValues(r, i), qs = qStyle(r.unit);
    const cs = [
      cell(0, n, v[0], S.q0), cell(1, n, v[1]), cell(2, n, v[2], catStyle(r.category)), cell(3, n, v[3], qs), cell(4, n, v[4]),
      cell(5, n, v[5], S.q3), cell(6, n, v[6], S.pct), cell(7, n, v[7], qs, `${L(COL.qty)}${n}*(1+${L(COL.waste)}${n}/100)`),
      cell(8, n, v[8]), cell(9, n, v[9]), cell(10, n, v[10]), cell(11, n, v[11], S.gen), cell(12, n, v[12]), cell(13, n, v[13]),
    ];
    T.push(`<row r="${n}">${cs.join('')}</row>`);
  });
  const lastT = rows.length + 1;
  const takeoff = sheetXml(T, { cols: [6, 30, 18, 13, 7, 10, 9, 14, 22, 12, 13, 16, 12, 40], freeze: 2,
    filter: `A1:${L(COL.last)}${lastT}`, lastRow: lastT, lastCol: COL.last });

  // Summary sheet: totals per category and unit, as formulas over the Takeoff sheet (values cached)
  const t = totals(rows, cats);
  const U = [];
  let n = 1;
  U.push(`<row r="${n}" ht="20" customHeight="1">${cell(0, n, 'Quantity takeoff', S.title)}</row>`); n++;
  U.push(`<row r="${n}">${cell(0, n, 'Drawing')}${cell(1, n, meta.fileName || '')}</row>`); n++;
  U.push(`<row r="${n}">${cell(0, n, 'Drawing units')}${cell(1, n, meta.drawingUnits || '')}</row>`); n++;
  const when = meta.exportedAt instanceof Date ? meta.exportedAt : new Date();
  U.push(`<row r="${n}">${cell(0, n, 'Exported')}${cell(1, n, excelDate(when), S.date)}</row>`); n++;
  U.push(`<row r="${n}">${cell(0, n, 'Note')}${cell(1, n, 'Totals add up the Takeoff sheet. Change a waste % there and these update.')}</row>`); n++;
  n++;
  const head = n;
  U.push(`<row r="${n}" ht="30" customHeight="1">${['Category', 'Unit', 'Total', 'Total with waste', 'Items', 'Approximate items'].map((h, c) => cell(c, n, h, S.head)).join('')}</row>`); n++;
  for (const x of t) {
    const R = (c) => `Takeoff!$${L(c)}$2:$${L(c)}$${Math.max(2, lastT)}`;
    const crit = `${R(2)},A${n},${R(COL.unit)},B${n}`;
    const qs = qStyle(x.unit);
    U.push(`<row r="${n}">${cell(0, n, x.category, catStyle(x.category))}${cell(1, n, x.unit)}` +
      cell(2, n, x.qty, qs, `SUMIFS(${R(COL.qty)},${crit})`) +
      cell(3, n, x.withWaste, qs, `SUMIFS(${R(COL.ww)},${crit})`) +
      cell(4, n, x.rows, S.q0, `COUNTIFS(${crit})`) +
      cell(5, n, x.approx, S.q0, `COUNTIFS(${crit},${R(COL.acc)},"Approximate")`) + '</row>');
    n++;
  }
  const summary = sheetXml(U, { cols: [22, 34, 14, 17, 8, 12], freeze: 0, filter: null, lastRow: n - 1, lastCol: 5 });

  const files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>',
    'docProps/core.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      `<dc:title>${esc('Quantity takeoff ' + (meta.fileName || ''))}</dc:title><dc:creator>Lapiz File Converter</dc:creator>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${when.toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:created></cp:coreProperties>`,
    'docProps/app.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Lapiz File Converter</Application></Properties>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<bookViews><workbookView activeTab="0"/></bookViews><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Takeoff" sheetId="2" r:id="rId2"/></sheets>' +
      `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="1" hidden="1">Takeoff!$A$1:$${L(COL.last)}$${lastT}</definedName></definedNames>` +
      '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    'xl/styles.xml': styles,
    'xl/worksheets/sheet1.xml': summary,
    'xl/worksheets/sheet2.xml': takeoff,
  };
  const zipIn = {};
  for (const [k, v] of Object.entries(files)) zipIn[k] = strToU8(v);
  return zipSync(zipIn, { level: 6, mtime: when });
}
// Excel serial date (days since 1899-12-30), local time.
function excelDate(d) {
  const local = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
  return local / 86400000 + 25569;
}
