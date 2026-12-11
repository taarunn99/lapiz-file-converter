// Dynamic blocks (read from the raw LibreDWG objects, during the read; plain data): a dynamic block reference whose
// grips were used points to an anonymous block (*U...). Its extension dictionary holds AcDbBlockRepresentation ->
// AcDbRepData, an ACDB_BLOCKREPRESENTATION_DATA object whose field "block" (DXF 340) is the dynamic block it came
// from. Returns { [insertHandle]: parentBlockRecordHandle } (upper case hex), or null.
export function readDynParents(lib, dwgPtr, db) {
  const W = lib.wasmInstance;
  const hx = (v) => (typeof v === 'bigint' ? v : BigInt(Math.round(Number(v)))).toString(16).toUpperCase();
  const dicts = new Map(((db.objects && db.objects.DICTIONARY) || []).map(d => [String(d.handle).toUpperCase(), d]));
  const out = {};
  let n = 0;
  const N = W.dwg_get_num_objects(dwgPtr);
  for (let i = 0; i < N; i++) {
    const obj = W.dwg_get_object(dwgPtr, i);
    if (W.dwg_object_get_dxfname(obj) !== 'ACDB_BLOCKREPRESENTATION_DATA') continue;
    try {
      const tio = W.dwg_object_to_object_tio(obj);
      const r = lib.dwg_dynapi_entity_value(tio, 'block');
      if (!r || !r.data) continue;
      const block = hx(lib.dwg_ref_get_absref(r.data));
      const own = W.dwg_object_object_get_ownerhandle_object(W.dwg_object_to_object(obj));
      const d1 = own && dicts.get(hx(own.absolute_ref)); // AcDbBlockRepresentation dictionary
      const d0 = d1 && dicts.get(String(d1.ownerHandle).toUpperCase()); // the insert's extension dictionary
      if (!d0 || !d0.ownerHandle) continue;
      out[String(d0.ownerHandle).toUpperCase()] = block; n++;
    } catch (e) { /* not readable: the reference keeps its *U name */ }
  }
  return n ? out : null;
}
