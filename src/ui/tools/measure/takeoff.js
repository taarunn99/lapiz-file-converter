// The estimator's takeoff list for one drawing: saved measurements, categories and the units answer.
// Kept per file in ctx.store (this browser only) under one key.
import { DEFAULT_CATEGORIES, EXTRA_COLORS, HEIGHT_PRESETS_MM } from './calc.js';

const KEY = 'measure.v1';

export class Takeoff {
  constructor(store) {
    this.store = store || null;
    this.rows = [];
    this.categories = DEFAULT_CATEGORIES.map(c => ({ ...c }));
    this.units = null;          // the user's answer when the drawing does not say: { name, toMeters }
    this.lastCategory = 'Roof membrane';
    this.lastWaste = {};        // category -> waste %
    this.showOnDrawing = true;
    this.heightPresets = HEIGHT_PRESETS_MM.slice(); // mm; heights the user types are added
    this.seq = 1;
    this.listeners = new Set();
  }
  async load() {
    if (!this.store) return this;
    let d = null;
    try { d = await this.store.get(KEY); } catch (e) { d = null; }
    if (d && typeof d === 'object') {
      if (Array.isArray(d.rows)) this.rows = d.rows.filter(r => r && Number.isFinite(r.qty));
      if (Array.isArray(d.categories) && d.categories.length) this.categories = d.categories.filter(c => c && c.name);
      if (d.units && d.units.toMeters) this.units = d.units;
      if (d.lastCategory) this.lastCategory = d.lastCategory;
      if (d.lastWaste) this.lastWaste = d.lastWaste;
      if (d.showOnDrawing === false) this.showOnDrawing = false;
      if (Array.isArray(d.heightPresets) && d.heightPresets.length) this.heightPresets = d.heightPresets.filter(v => Number.isFinite(v) && v > 0);
      this.seq = Math.max(d.seq || 1, ...this.rows.map(r => (r.seqNo || 0) + 1), 1);
    }
    return this;
  }
  save() {
    const d = { rows: this.rows, categories: this.categories, units: this.units, lastCategory: this.lastCategory,
      lastWaste: this.lastWaste, showOnDrawing: this.showOnDrawing, heightPresets: this.heightPresets, seq: this.seq };
    if (this.store) { try { const p = this.store.set(KEY, JSON.parse(JSON.stringify(d))); if (p && p.catch) p.catch(e => console.warn(e)); } catch (e) { console.warn('takeoff not saved', e); } }
    for (const f of this.listeners) { try { f(); } catch (e) { console.error(e); } }
  }
  onChange(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
  setUnits(u) { this.units = u ? { name: u.name, toMeters: u.toMeters } : null; this.save(); }

  addHeightPreset(mm) {
    mm = Math.round(mm * 10) / 10;
    if (!(mm > 0) || this.heightPresets.some(v => Math.abs(v - mm) < 1e-9)) return;
    this.heightPresets = [...this.heightPresets, mm].sort((a, b) => a - b).slice(-8);
    this.save();
  }
  category(name) { return this.categories.find(c => c.name === name) || null; }
  colorOf(name) { const c = this.category(name); return c ? c.color : '#5b5f97'; }
  addCategory(name) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) return null;
    const have = this.category(name);
    if (have) return have;
    const used = new Set(this.categories.map(c => c.color));
    const color = EXTRA_COLORS.find(c => !used.has(c)) || EXTRA_COLORS[this.categories.length % EXTRA_COLORS.length];
    const c = { name, color };
    this.categories.push(c);
    this.save();
    return c;
  }
  // Next default name for a kind of measurement, e.g. "Length 3".
  nextName(word) {
    const re = new RegExp('^' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' (\\d+)$');
    let n = 0;
    for (const r of this.rows) { const m = re.exec(r.name || ''); if (m) n = Math.max(n, +m[1]); }
    return word + ' ' + (n + 1);
  }
  add(row) {
    const r = { id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), seqNo: this.seq++, created: Date.now(), ...row };
    r.color = this.colorOf(r.category);
    this.rows.push(r);
    this.lastCategory = r.category;
    this.lastWaste[r.category] = Number(r.wastePct) || 0;
    this.save();
    return r;
  }
  update(id, patch) {
    const r = this.rows.find(x => x.id === id);
    if (!r) return null;
    Object.assign(r, patch);
    r.color = this.colorOf(r.category);
    this.save();
    return r;
  }
  remove(id) {
    const i = this.rows.findIndex(x => x.id === id);
    if (i < 0) return null;
    const [r] = this.rows.splice(i, 1);
    this.save();
    return { row: r, index: i };
  }
  restore(entry) {
    if (!entry) return;
    this.rows.splice(Math.min(entry.index, this.rows.length), 0, entry.row);
    this.save();
  }
  clearAll() { this.rows = []; this.save(); }
}
