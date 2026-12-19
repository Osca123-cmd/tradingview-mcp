/**
 * Signal delivery: every signal / trade event goes to
 *   - the browser: a numbered feed the dashboard polls; new items pop up as desktop notifications + sound
 *   - Telegram: sendMessage through the user's own bot (token from @BotFather, chat id from @userinfobot)
 * Telegram failures are logged and never block trading.
 */
const TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{30,50}$/;
const CHAT_RE = /^(-?\d{3,20}|@[A-Za-z0-9_]{4,40})$/;

export const validTelegram = (token, chatId) => TOKEN_RE.test(String(token || '')) && CHAT_RE.test(String(chatId || ''));

export function sanitizeTelegram(input = {}, prev = {}) {
  const token = input.token === undefined || input.token === '' && prev.token ? prev.token : String(input.token || '').trim();
  const chatId = input.chatId === undefined ? prev.chatId : String(input.chatId || '').trim();
  return {
    enabled: input.enabled === undefined ? !!prev.enabled : !!input.enabled,
    token: TOKEN_RE.test(token || '') ? token : '',
    chatId: CHAT_RE.test(chatId || '') ? chatId : '',
  };
}

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export function createNotifier({ getTelegram, fetchFn = globalThis.fetch, now = () => Date.now(), log = () => {}, keep = 100, initial = [] }) {
  const feed = [...initial].slice(-keep);
  let seq = feed.reduce((a, x) => Math.max(a, x.n || 0), 0);

  async function telegram(text, cfg = getTelegram()) {
    if (!cfg?.token || !cfg?.chatId) throw new Error('Token / chat id Telegram belum diisi');
    const res = await fetchFn(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: globalThis.AbortSignal.timeout(10000),
      body: JSON.stringify({ chat_id: cfg.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) throw new Error(body.description || `HTTP ${res.status}`);
    return true;
  }

  return {
    /**
     * @param kind signal | filled | tp1 | tp2 | win | loss | done | news | info
     * @param title short line (bold in Telegram); @param lines detail lines
     */
    notify(kind, market, title, lines = []) {
      const item = { n: ++seq, t: now(), kind, market, title, lines };
      feed.push(item);
      if (feed.length > keep) feed.splice(0, feed.length - keep);
      const cfg = getTelegram();
      if (cfg?.enabled && cfg.token && cfg.chatId) {
        const text = [`<b>${esc(market ? `[${market}] ` : '')}${esc(title)}</b>`, ...lines.map(esc)].join('\n');
        telegram(text, cfg).catch(e => log(`Telegram gagal: ${e.message}`, 'warn'));
      }
      return item;
    },
    test() { return telegram('✅ Tes dari AI Trading Agents — notifikasi Telegram aktif.'); },
    since(n = 0) { return feed.filter(x => x.n > n); },
    all() { return [...feed]; },
  };
}
