/**
 * Encrypted credential store for broker / exchange API keys and the Telegram bot token.
 *   - AES-256-GCM, key = SHA-256 of LAB_SECRET (env) or of a random 32-byte file created once with mode 0600
 *   - secrets never leave the server: the page only ever sees "connected" + the last 4 characters
 *   - each record is encrypted on its own with a fresh IV; tampering fails the GCM tag check
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export const SLOTS = {
  binance_testnet: { label: 'Binance Spot Testnet', fields: ['apiKey', 'apiSecret'], mode: 'paper' },
  binance_live: { label: 'Binance Spot (LIVE)', fields: ['apiKey', 'apiSecret'], mode: 'live' },
  oanda_practice: { label: 'OANDA Practice (demo)', fields: ['token', 'accountId'], mode: 'paper' },
  oanda_live: { label: 'OANDA fxTrade (LIVE)', fields: ['token', 'accountId'], mode: 'live' },
  telegram: { label: 'Telegram bot', fields: ['botToken', 'chatId'], mode: 'any' },
};

function masterKey(dir, env) {
  if (env.LAB_SECRET) return createHash('sha256').update(env.LAB_SECRET).digest();
  const f = join(dir, 'master.key');
  if (!existsSync(f)) { writeFileSync(f, randomBytes(32).toString('hex'), { mode: 0o600 }); }
  try { chmodSync(f, 0o600); } catch { /* windows */ }
  return createHash('sha256').update(readFileSync(f, 'utf8').trim()).digest();
}

export function createVault({ dir, env = process.env }) {
  const key = masterKey(dir, env);
  const file = join(dir, 'vault.json');
  let store = {};
  try { store = JSON.parse(readFileSync(file, 'utf8')); } catch { /* empty */ }

  const enc = (obj) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
  };
  const dec = (rec) => {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(rec.iv, 'base64'));
    d.setAuthTag(Buffer.from(rec.tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(rec.data, 'base64')), d.final()]).toString('utf8'));
  };
  const persist = () => { const tmp = file + '.tmp'; writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 }); renameSync(tmp, file); };

  return {
    set(slot, values) {
      const def = SLOTS[slot];
      if (!def) throw new Error('Slot kunci tidak dikenal');
      const clean = {};
      for (const f of def.fields) {
        const v = String(values?.[f] ?? '').trim();
        if (!v || v.length > 512 || /\s/.test(v)) throw new Error(`${def.label}: isi ${f} dengan benar`);
        clean[f] = v;
      }
      store[slot] = { ...enc(clean), at: Date.now(), hint: clean[def.fields[0]].slice(-4) };
      persist();
    },
    get(slot) {
      const rec = store[slot];
      if (!rec) return null;
      try { return dec(rec); } catch { return null; } // wrong LAB_SECRET or tampered → treated as not connected
    },
    remove(slot) { delete store[slot]; persist(); },
    has(slot) { return !!store[slot] && this.get(slot) != null; },
    /** What the page may see. */
    status() {
      return Object.fromEntries(Object.entries(SLOTS).map(([k, d]) => [k, { label: d.label, mode: d.mode, fields: d.fields, connected: this.has(k), hint: store[k] ? `••••${store[k].hint}` : null, at: store[k]?.at || null }]));
    },
  };
}
