/**
 * Telegram alerts through the Bot API (sendMessage). Credentials come from the vault.
 * Messages are queued and sent one at a time (Telegram allows ~1 msg/s per chat); failures are reported
 * to the caller's log, never thrown into the trading loop.
 */
export function createTelegram({ getCreds, fetchFn = fetch, onError = () => {} }) {
  const queue = [];
  let busy = false;

  async function send(text) {
    const c = getCreds();
    if (!c) return { ok: false, error: 'Telegram belum dihubungkan' };
    const res = await fetchFn(`https://api.telegram.org/bot${c.botToken}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: c.chatId, text: String(text).slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) return { ok: false, error: j.description || `HTTP ${res.status}` };
    return { ok: true };
  }

  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const text = queue.shift();
      try { const r = await send(text); if (!r.ok) onError(r.error); } catch (e) { onError(e.message); }
      await new Promise(r => setTimeout(r, 1100));
    }
    busy = false;
  }

  return {
    /** Fire-and-forget alert. */
    alert(text) { if (!getCreds()) return; queue.push(text); if (queue.length > 50) queue.shift(); drain(); },
    /** Awaited test message for the settings page. */
    test: () => send('✅ Strategy Lab terhubung. Peringatan trading akan dikirim ke chat ini.'),
  };
}
