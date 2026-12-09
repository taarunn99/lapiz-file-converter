// Creates a LibreDWG (WebAssembly) instance in the browser, page or worker.
// The build serves a copy of libredwg-web.wasm under a content-hashed name, with a 64 MiB initial memory
// instead of 1 GiB (see vite.config.js). Loading that exact name means a browser can never pair a cached
// old binary with new JavaScript glue.
import { LibreDwg, createModule } from '@mlightcad/libredwg-web';

/* global __LIBREDWG_WASM__ */
export const WASM_FILE = typeof __LIBREDWG_WASM__ !== 'undefined' ? __LIBREDWG_WASM__ : 'wasm/libredwg-web.wasm';

// base: the site root ('/' or a full URL). Every call returns a NEW instance with its own memory.
export async function createLibreDwg(base = '/') {
  const here = (globalThis.location && globalThis.location.href) || undefined;
  const root = here ? new URL(base, here).href : base;
  const wasmUrl = here ? new URL(WASM_FILE, root).href : root + WASM_FILE;
  const mod = await createModule({ locateFile: (f) => (/\.wasm$/.test(f) ? wasmUrl : root + f) });
  return LibreDwg.createByWasmInstance(mod);
}
