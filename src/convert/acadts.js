// Converts a DWG file that LibreDWG cannot read (some AutoCAD 2007 files read as 0 objects) into a DWG version
// that LibreDWG reads, using acad-ts (@node-projects/acad-ts, MIT, a TypeScript port of ACadSharp).
// This module is heavy (about 1.2 MB), so it is only ever loaded with a dynamic import: inside a Web Worker in
// the browser (see acadts.worker.js) and directly in node.
import {
  DwgReader, DwgWriter, DwgObjectWriter, ACadVersion, BlockTypeFlags, DwgReferenceType, CadObject, CadDictionary,
  Viewport, TableEntity, CadVPortTemplate, VisualStyle, DwgStreamReaderAC12,
} from '@node-projects/acad-ts';

// Output version AC1024 (AutoCAD 2010). Measured on R05 (an AutoCAD 2007 file LibreDWG reads directly) against
// AC1015, AC1018, AC1027 and AC1032, it keeps the most: AC1015 drops true colours, transparency, gradient hatches
// and MTEXT background fill; AC1018 garbles xdata application names and drops table record flags, block units,
// attribute lock flags and viewport lighting; AC1027 and AC1032 change SPLINE flags, and AC1032 also marks every
// attribute as multi-line.
export const DEFAULT_OUTPUT_VERSION = 'AC1024';

let patched = false;
// Speed and safety fixes for acad-ts 3.10.0. Each one keeps the exact output of the original code.
function patchAcadTs() {
  if (patched) return;
  patched = true;
  const W = DwgObjectWriter && DwgObjectWriter.prototype;
  // 1. _writeBlockHeader looks up every owned entity with Array.includes / Array.find, which is quadratic in the
  //    number of entities in a block. Model space of a real drawing holds 20,000+ entities, so writing took
  //    25 to 35 seconds. Same logic with Set / Map lookups.
  if (W && typeof W._writeBlockHeader === 'function' && BlockTypeFlags && DwgReferenceType) {
    W._writeBlockHeader = function fastWriteBlockHeader(record) {
      const entities = this._getCompatibleEntities(record.entities);
      const ownedEntityHandles = entities.map((entity) => entity.handle);
      const ownedObjectHandles = record.layout == null && record.ownedObjectHandles.length > 0
        ? [...record.ownedObjectHandles]
        : [...ownedEntityHandles];
      const ownedSet = new Set(ownedObjectHandles);
      for (const handle of ownedEntityHandles) {
        if (!ownedSet.has(handle)) { ownedSet.add(handle); ownedObjectHandles.push(handle); }
      }
      const flags = record.combinedFlags;
      const inserts = this.insertsByBlockName.get(record.name) ?? [];
      const insertHandles = inserts.map((insert) => insert.handle);
      const insertSet = new Set(insertHandles);
      if (record.name.toUpperCase().startsWith('*T')) {
        for (const handle of record.insertHandles) {
          if (!insertSet.has(handle)) { insertSet.add(handle); insertHandles.push(handle); }
        }
      }
      const insertsByHandle = new Map(inserts.map((insert) => [insert.handle, insert]));
      const entityByHandle = new Map();
      for (const e of entities) if (!entityByHandle.has(e.handle)) entityByHandle.set(e.handle, e);
      this._writeCommonNonEntityData(record);
      if ((flags & BlockTypeFlags.Anonymous) !== 0) this._writer.writeVariableText(record.name.substring(0, 2));
      else if (record.layout != null) this._writer.writeVariableText(record.name.replace(/[0-9]/g, ''));
      else this._writer.writeVariableText(record.name);
      this._writeXrefDependantBit({ flags });
      this._writer.writeBit((flags & BlockTypeFlags.Anonymous) !== 0);
      this._writer.writeBit(record.hasAttributes);
      this._writer.writeBit((flags & BlockTypeFlags.XRef) !== 0);
      this._writer.writeBit((flags & BlockTypeFlags.XRefOverlay) !== 0);
      if (this.r2000Plus) this._writer.writeBit(record.isUnloaded);
      if (this.r2004Plus && (flags & BlockTypeFlags.XRef) === 0 && (flags & BlockTypeFlags.XRefOverlay) === 0) {
        this._writer.writeBitLong(ownedObjectHandles.length);
      }
      this._writer.write3BitDouble(record.blockEntity.basePoint);
      this._writer.writeVariableText(record.blockEntity.xRefPath);
      if (this.r2000Plus) {
        for (let i = 0; i < insertHandles.length; i++) this._writer.writeByte(1);
        this._writer.writeByte(0);
        this._writer.writeVariableText(record.blockEntity.comments);
        this._writer.writeBitLong(0);
      }
      if (this.r2007Plus) {
        this._writer.writeBitShort(record.units);
        this._writer.writeBit(record.isExplodable);
        this._writer.writeByte(record.canScale ? 1 : 0);
      }
      this._writer.handleReferenceTyped(DwgReferenceType.HardPointer, 0);
      this._writer.handleReferenceTyped(DwgReferenceType.HardOwnership, record.blockEntity);
      if (this._version >= ACadVersion.AC1012 && this._version <= ACadVersion.AC1015
        && (flags & BlockTypeFlags.XRef) === 0 && (flags & BlockTypeFlags.XRefOverlay) === 0) {
        if (entities.length > 0) {
          this._writer.handleReferenceTyped(DwgReferenceType.SoftPointer, entities[0]);
          this._writer.handleReferenceTyped(DwgReferenceType.SoftPointer, entities[entities.length - 1]);
        } else {
          this._writer.handleReferenceTyped(DwgReferenceType.SoftPointer, 0);
          this._writer.handleReferenceTyped(DwgReferenceType.SoftPointer, 0);
        }
      }
      if (this.r2004Plus) {
        for (const handle of ownedObjectHandles) {
          const entity = entityByHandle.get(handle);
          if (entity) this._writer.handleReferenceTyped(DwgReferenceType.HardOwnership, entity);
          else this._writer.handleReferenceTypedHandle(DwgReferenceType.HardOwnership, handle);
        }
      }
      this._writer.handleReferenceTyped(DwgReferenceType.HardOwnership, record.blockEnd);
      if (this.r2000Plus) {
        for (const handle of insertHandles) {
          const insert = insertsByHandle.get(handle);
          if (insert) this._writer.handleReferenceTyped(DwgReferenceType.SoftPointer, insert);
          else this._writer.handleReferenceTypedHandle(DwgReferenceType.SoftPointer, handle);
        }
        this._writer.handleReferenceTyped(DwgReferenceType.HardPointer, record.layout);
      }
      this._registerObject(record);
    };
  }
  // 2. The VPORT reader finds the visual style of the *Active view (the model view of 3D drawings) but does not keep
  //    it. Keep it on the VPort so repairInfo() can hand it to the engine (the DWG writer does not use it).
  const T = CadVPortTemplate && CadVPortTemplate.prototype;
  if (T && typeof T._build === 'function') {
    const build = T._build;
    T._build = function buildKeepingVisualStyle(builder) {
      build.call(this, builder);
      try {
        const vp = this.cadObject;
        if (vp && !vp.visualStyle && this.styleHandle) {
          const st = builder.tryGetCadObject(this.styleHandle);
          if (st && (!VisualStyle || st instanceof VisualStyle)) vp.visualStyle = st;
        }
      } catch (e) { /* optional */ }
    };
  }
  // 3. readStringEncoded builds a new TextDecoder for every string (hundreds of thousands per drawing). Decoding
  //    without the stream option keeps no state, so one decoder per encoding gives the same text, faster.
  let R = DwgStreamReaderAC12 && DwgStreamReaderAC12.prototype;
  while (R && !Object.prototype.hasOwnProperty.call(R, 'readStringEncoded')) R = Object.getPrototypeOf(R);
  if (R && typeof R.readBytes === 'function' && typeof TextDecoder !== 'undefined') {
    const decoders = new Map();
    R.readStringEncoded = function readStringEncoded(length, encoding) {
      const bytes = this.readBytes(length);
      let d = decoders.get(encoding);
      if (!d) { d = new TextDecoder(encoding); decoders.set(encoding, d); }
      return d.decode(bytes);
    };
  }
  // 4. _writeLayout writes the layout's minimum limits twice, so the maximum limits are lost (the sheet size and
  //    origin of every layout). Write maxLimits in the second place.
  if (W && typeof W._writeLayout === 'function') {
    const writeLayout = W._writeLayout;
    W._writeLayout = function writeLayoutWithMaxLimits(layout) {
      const w = this._writer;
      const own = Object.prototype.hasOwnProperty.call(w, 'write2RawDouble');
      const orig = w.write2RawDouble;
      let minCalls = 0;
      w.write2RawDouble = function (v) {
        if (v === layout.minLimits && ++minCalls === 2) v = layout.maxLimits;
        return orig.call(this, v);
      };
      try { return writeLayout.call(this, layout); } finally { if (own) w.write2RawDouble = orig; else delete w.write2RawDouble; }
    };
  }
  // 5. createExtendedDictionary calls require(), which does not exist in ES modules (browser, worker, node ESM).
  if (CadObject && CadDictionary && CadObject.prototype.createExtendedDictionary) {
    CadObject.prototype.createExtendedDictionary = function createExtendedDictionary() {
      if (this.xDictionary == null) this.xDictionary = new CadDictionary();
      return this.xDictionary;
    };
  }
}

// Reads a DWG with the patched acad-ts (also used by the tests).
export function readAcadTs(buffer, notify = null) {
  patchAcadTs();
  return DwgReader.readFromStream(buffer, notify || (() => {}));
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// Number of entities in model space, paper spaces and block definitions.
function countEntities(doc) {
  let n = 0;
  for (const br of doc.blockRecords) n += br.entities.count;
  return n;
}

function hx(h) {
  if (h == null) return '';
  try { return (typeof h === 'bigint' ? h : BigInt(Math.round(Number(h)))).toString(16).toUpperCase(); } catch (e) { return ''; }
}
const xyz = (p) => (p ? [Number(p.x) || 0, Number(p.y) || 0, Number(p.z) || 0] : null);

// Values that acad-ts reads correctly but does not write (or writes wrongly) in 3.10.0. The engine puts them back
// into what LibreDWG reads from the converted file (handles and names are kept by the conversion).
function repairInfo(doc) {
  const info = { layouts: [], viewportStyles: [], activeVisualStyle: '', tableDirections: [] };
  try {
    for (const l of doc.layouts) {
      info.layouts.push({
        name: l.name, min: [l.minLimits.x, l.minLimits.y], max: [l.maxLimits.x, l.maxLimits.y],
        lastViewport: l.lastActiveViewport && l.lastActiveViewport.handle ? hx(l.lastActiveViewport.handle) : '',
      });
    }
  } catch (e) { /* optional */ }
  try {
    for (const v of doc.vPorts) if (/^\*active$/i.test(v.name) && v.visualStyle) info.activeVisualStyle = hx(v.visualStyle.handle);
  } catch (e) { /* optional */ }
  try {
    for (const br of doc.blockRecords) {
      for (const e of br.entities) {
        if (Viewport && e instanceof Viewport) { if (e.visualStyle) info.viewportStyles.push([hx(e.handle), hx(e.visualStyle.handle)]); }
        else if (TableEntity && e instanceof TableEntity && e.horizontalDirection) info.tableDirections.push([hx(e.handle), xyz(e.horizontalDirection)]);
      }
    }
  } catch (e) { /* optional */ }
  return info;
}

// buffer: ArrayBuffer with the whole DWG file. Returns { bytes: Uint8Array | null, ... }.
// bytes is null when acad-ts finds no entities either (nothing to gain from converting).
export function convertDwg(buffer, version = DEFAULT_OUTPUT_VERSION) {
  patchAcadTs();
  const target = ACadVersion[version];
  if (typeof target !== 'number') throw new Error('Unknown DWG version ' + version);
  const t0 = now();
  let readNotes = 0;
  const doc = DwgReader.readFromStream(buffer, () => { readNotes++; });
  const t1 = now();
  const fromVersion = ACadVersion[doc.header.version] || String(doc.header.version);
  const entities = countEntities(doc);
  if (!entities) return { bytes: null, entities, fromVersion, version, readMs: t1 - t0, writeMs: 0, readNotes, writeNotes: 0 };
  const repair = repairInfo(doc);
  doc.header.version = target;
  let writeNotes = 0;
  const notify = () => { writeNotes++; };
  // DwgWriter.writeToBuffer starts with a 1 MB buffer and redoes the whole write each time it is too small.
  // Start with a buffer that is large enough for compressed output in one pass.
  let cap = Math.max(4 << 20, buffer.byteLength * (target <= ACadVersion.AC1015 ? 6 : 3) + (2 << 20));
  let out = null;
  for (let attempt = 0; attempt < 4 && !out; attempt++) {
    const stream = new Uint8Array(cap);
    try {
      const n = DwgWriter.writeToStream(stream, doc, null, notify);
      out = stream.slice(0, n);
    } catch (e) {
      if (!e || e.name !== 'DwgOutputBufferTooSmallError') throw e;
      cap = Math.max(cap * 2, (e.requiredLength || 0) * 2);
    }
  }
  if (!out) throw new Error('The converted drawing is too large.');
  const t2 = now();
  return { bytes: out, entities, fromVersion, version, readMs: t1 - t0, writeMs: t2 - t1, readNotes, writeNotes, repair };
}
