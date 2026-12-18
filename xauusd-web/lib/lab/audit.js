/**
 * Append-only, hash-chained audit log (.lab/audit.jsonl). Every entry stores the SHA-256 of the previous one,
 * so editing or deleting a line breaks the chain and verify() reports where.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const GENESIS = '0'.repeat(64);
const hashOf = (e) => createHash('sha256').update(JSON.stringify([e.seq, e.ts, e.actor, e.action, e.mode, e.detail, e.prev])).digest('hex');

export function createAudit({ dir, now = () => Date.now(), onEntry = () => {} }) {
  const file = join(dir, 'audit.jsonl');
  let entries = [];
  if (existsSync(file)) {
    entries = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return { broken: l }; } });
  }
  const tail = () => entries.at(-1);

  return {
    /**
     * @param actor 'user' | agent id | 'system'
     * @param action short machine name, e.g. 'strategy.approve'
     * @param detail small JSON-able object (never secrets)
     */
    log(actor, action, detail = {}, mode = null) {
      const e = { seq: (tail()?.seq ?? 0) + 1, ts: now(), actor, action, mode, detail, prev: tail()?.hash ?? GENESIS };
      e.hash = hashOf(e);
      entries.push(e);
      appendFileSync(file, JSON.stringify(e) + '\n');
      onEntry(e);
      return e;
    },
    list({ limit = 200, before = Infinity } = {}) { return entries.filter(e => (e.seq ?? 0) < before).slice(-limit).reverse(); },
    verify() {
      let prev = GENESIS;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (e.broken || e.prev !== prev || hashOf(e) !== e.hash) return { ok: false, at: e.seq ?? i + 1, count: entries.length };
        prev = e.hash;
      }
      return { ok: true, count: entries.length, head: prev.slice(0, 12) };
    },
  };
}
