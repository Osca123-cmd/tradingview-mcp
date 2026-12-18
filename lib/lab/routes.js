/**
 * HTTP API of the Strategy Lab (/api/lab/*). Same access rule as the auto-trading dashboard:
 * locally (127.0.0.1) only our own host name; reachable from outside → the X-Lab-Token header must match
 * LAB_TOKEN (or BOT_TOKEN). The event stream is newline-delimited JSON over a normal fetch, so the token
 * travels in a header, never in a URL.
 */
import { timingSafeEqual } from 'node:crypto';
import { dispatchLab } from './dispatch.js';

export function createLabRoutes({ lab, token, local }) {
  const tokenOk = (req) => {
    if (!token) return false;
    const got = Buffer.from(String(req.headers['x-lab-token'] || '')), want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  return async function handleLab(req, res, url, { send, readJson }) {
    const p = url.pathname;
    if (!p.startsWith('/api/lab/')) return false;
    if (!lab) { send(res, 503, { error: 'Strategy Lab mati di versi online — set LAB_TOKEN (atau BOT_TOKEN) di server' }); return true; }
    if (p === '/api/lab/ping') { send(res, 200, { ok: true }); return true; } // existence only, no data
    if (local) {
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(req.headers.host))) { send(res, 403, { error: 'forbidden' }); return true; }
    } else if (!tokenOk(req)) { send(res, 401, { error: 'Token lab salah / belum diisi' }); return true; }

    const post = req.method === 'POST';
    const body = post ? await readJson(req) : {};
    const fail = (e, code = 400) => send(res, code, { error: e.message || String(e) });
    try {
      if (p === '/api/lab/stream') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' });
        const write = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch { /* closed */ } };
        write({ type: 'snapshot', state: lab.snapshot() });
        const off = lab.subscribe(write);
        const ping = setInterval(() => write({ type: 'ping', ts: Date.now() }), 15000);
        res.on('close', () => { off(); clearInterval(ping); });
        return true;
      }
      const r = await dispatchLab(lab, p, { method: req.method, body, query: url.searchParams });
      send(res, r.status, r.data);
    } catch (e) { fail(e); }
    return true;
  };
}
