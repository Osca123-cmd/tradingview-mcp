/**
 * Browser stand-in for node:fs, used only by the GitHub Pages build (mapped with an import map).
 * Files live in memory and are mirrored to localStorage, so lab state and the audit log survive a reload.
 */
const PREFIX = 'strategylab:';
const mem = new Map();
const ls = (() => { try { return globalThis.localStorage || null; } catch { return null; } })();

function load(p) {
  if (mem.has(p)) return mem.get(p);
  const v = ls?.getItem(PREFIX + p);
  if (v != null) mem.set(p, v);
  return v ?? null;
}
function save(p, v) {
  mem.set(p, v);
  try { ls?.setItem(PREFIX + p, v); } catch { /* storage full: keep it in memory for this visit */ }
}
const enoent = (p) => Object.assign(new Error(`ENOENT: no such file '${p}'`), { code: 'ENOENT' });

export function existsSync(p) { return load(p) != null; }
export function readFileSync(p) { const v = load(p); if (v == null) throw enoent(p); return v; }
export function writeFileSync(p, data) { save(p, String(data)); }
export function appendFileSync(p, data) { save(p, (load(p) ?? '') + String(data)); }
export function renameSync(from, to) {
  const v = load(from);
  if (v == null) throw enoent(from);
  save(to, v);
  mem.delete(from);
  try { ls?.removeItem(PREFIX + from); } catch { /* ignore */ }
}
export function mkdirSync() {}
export function chmodSync() {}
/** Wipe every lab file (the dashboard's "reset" button). */
export function wipeAll() {
  mem.clear();
  if (!ls) return;
  for (const k of Object.keys(ls)) if (k.startsWith(PREFIX)) ls.removeItem(k);
}
export default { existsSync, readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync, chmodSync };
