// Module Web Worker that runs the acad-ts conversion off the main thread, so the page stays responsive.
// Protocol: the worker posts { type: 'ready' } once acad-ts has loaded. The page then posts
// { buffer: ArrayBuffer, version } (transferred), and gets back { type: 'done', bytes, ... } with the converted
// file transferred, or { type: 'error', message, buffer } with the original bytes transferred back.
import { convertDwg } from './acadts.js';

self.onmessage = (ev) => {
  const { buffer, version } = ev.data || {};
  try {
    const r = convertDwg(buffer, version || undefined);
    const out = r.bytes;
    self.postMessage({ type: 'done', ...r }, out ? [out.buffer] : []);
  } catch (e) {
    // buffer may still be usable here (acad-ts only reads it), give it back to the page
    const transfer = buffer && buffer.byteLength ? [buffer] : [];
    self.postMessage({ type: 'error', message: String((e && e.message) || e), buffer: transfer.length ? buffer : null }, transfer);
  }
};
self.postMessage({ type: 'ready' });
