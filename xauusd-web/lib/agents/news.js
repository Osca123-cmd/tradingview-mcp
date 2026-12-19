/**
 * Agent 4 — News watcher. Loads this week's economic calendar (Forex Factory's public JSON feed) and stops
 * trading around high-impact news of the market's currencies (USD for both gold and Bitcoin):
 *   from `minutesBefore` (at least 15) before the release until `minutesAfter` after it
 *   - no new setups / signals, unfilled pending layers are cancelled
 *   - optionally running positions that have not reached TP1 yet are closed (closePositions)
 * The feed is refreshed every 30 minutes. When it can't be loaded, `required` (default on) keeps the agents
 * from opening anything: trading blind into a news release is exactly what this agent is there to prevent.
 */
export const NEWS_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const REFRESH_MS = 30 * 60e3;
const RETRY_MS = 5 * 60e3;
const STALE_MS = 12 * 3600e3;

export const NEWS_DEFAULTS = { enabled: true, minutesBefore: 15, minutesAfter: 15, includeMedium: false, closePositions: false, required: true };

export function sanitizeNews(input = {}) {
  const s = { ...NEWS_DEFAULTS, ...input };
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
  return {
    enabled: s.enabled !== false,
    minutesBefore: num(s.minutesBefore, 15, 120, 15), // the rule: at least 15 minutes before
    minutesAfter: num(s.minutesAfter, 0, 120, 15),
    includeMedium: !!s.includeMedium,
    closePositions: !!s.closePositions,
    required: s.required !== false,
  };
}

/** Forex Factory rows → { title, currency, impact, time (ms) }. Rows without a real time (All Day / Tentative) are skipped. */
export function parseCalendar(rows) {
  if (!Array.isArray(rows)) throw new Error('Format kalender tidak dikenal');
  return rows.map(r => ({ title: String(r.title || '').slice(0, 120), currency: String(r.country || r.currency || '').toUpperCase(), impact: String(r.impact || ''), time: Date.parse(r.date), forecast: r.forecast || '', previous: r.previous || '' }))
    .filter(e => Number.isFinite(e.time) && e.currency)
    .sort((a, b) => a.time - b.time);
}

export function createNewsAgent({ fetchFn = globalThis.fetch, now = () => Date.now(), log = () => {} } = {}) {
  const st = { events: [], loadedAt: 0, triedAt: 0, error: null, loading: null };

  async function refresh(force = false) {
    if (st.loading) return st.loading;
    const t = now();
    if (!force && (st.loadedAt && t - st.loadedAt < REFRESH_MS || t - st.triedAt < RETRY_MS)) return null;
    st.triedAt = t;
    st.loading = (async () => {
      try {
        const res = await fetchFn(NEWS_URL, { headers: { 'User-Agent': 'Mozilla/5.0 (trading-agents)', Accept: 'application/json' }, signal: globalThis.AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        st.events = parseCalendar(await res.json());
        st.loadedAt = now();
        st.error = null;
        log(`Kalender berita dimuat: ${st.events.filter(e => e.impact === 'High').length} news high impact minggu ini`);
      } catch (e) {
        st.error = e.message || String(e);
        log(`Kalender berita gagal dimuat: ${st.error}`, 'warn');
      } finally { st.loading = null; }
    })();
    return st.loading;
  }

  const relevant = (cfg, currencies) => (e) => currencies.includes(e.currency) && (e.impact === 'High' || (cfg.includeMedium && e.impact === 'Medium'));

  return {
    refresh,
    /** Manual entries for tests / when the feed is down. */
    setEvents(events) { st.events = parseCalendar(events); st.loadedAt = now(); st.error = null; },

    /**
     * Is trading stopped for this market now?
     * @returns {{ active: boolean, why?: string, event?: object, until?: number, closePositions?: boolean }}
     */
    blackout(cfg, currencies, t = now()) {
      if (!cfg.enabled) return { active: false };
      if (!st.loadedAt || t - st.loadedAt > STALE_MS) {
        return cfg.required ? { active: true, why: `Kalender berita belum bisa dimuat${st.error ? ` (${st.error})` : ''} — trading ditahan`, unknown: true } : { active: false };
      }
      const hit = st.events.filter(relevant(cfg, currencies))
        .find(e => t >= e.time - cfg.minutesBefore * 60e3 && t <= e.time + cfg.minutesAfter * 60e3);
      if (!hit) return { active: false };
      const mins = Math.round((hit.time - t) / 60e3);
      return {
        active: true, event: hit, until: hit.time + cfg.minutesAfter * 60e3, closePositions: cfg.closePositions,
        why: `News ${hit.impact.toUpperCase()} ${hit.currency} "${hit.title}" ${mins > 0 ? `${mins} menit lagi` : mins === 0 ? 'sekarang' : `${-mins} menit lalu`} — trading dihentikan`,
      };
    },

    upcoming(cfg, currencies, t = now(), limit = 8) {
      return st.events.filter(relevant(cfg, currencies)).filter(e => e.time + cfg.minutesAfter * 60e3 >= t).slice(0, limit);
    },

    status() { return { loadedAt: st.loadedAt || null, error: st.error, count: st.events.length }; },
  };
}
