/** Small shared helpers for the Strategy Lab (no I/O). */

/** Seeded PRNG (mulberry32) — demo data and robustness tests are reproducible. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal from a uniform source (Box–Muller). */
export function gauss(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
export function std(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}
export function quantile(a, q) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const shortId = (rand = Math.random) => Math.floor(rand() * 0xffffffff).toString(16).padStart(8, '0');

/** Round a quantity down to an exchange step (never rounds risk up). */
export function floorStep(v, step) {
  if (!step) return v;
  const d = Math.max(0, (String(step).split('.')[1] || '').replace(/0+$/, '').length);
  return Number((Math.floor(v / step + 1e-9) * step).toFixed(d));
}
export function roundStep(v, step) {
  if (!step) return v;
  const d = Math.max(0, (String(step).split('.')[1] || '').replace(/0+$/, '').length);
  return Number((Math.round(v / step) * step).toFixed(d));
}
