/**
 * HTTP API of the Strategy Lab (/api/lab/*). Same access rule as the auto-trading dashboard:
 * locally (127.0.0.1) only our own host name; reachable from outside → the X-Lab-Token header must match
 * LAB_TOKEN (or BOT_TOKEN). The event stream is newline-delimited JSON over a normal fetch, so the token
 * travels in a header, never in a URL.
 */
import { timingSafeEqual } from 'node:crypto';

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
    const ok = (o) => send(res, 200, o);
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
      if (p === '/api/lab/state') return ok(lab.snapshot()), true;
      if (p === '/api/lab/research') return ok(lab.research()), true;
      if (p === '/api/lab/audit') return ok(lab.audit({ limit: Math.min(500, Number(url.searchParams.get('limit')) || 200) })), true;
      if (!post) return send(res, 404, { error: 'not found' }), true;

      const id = String(body.id || '');
      switch (p) {
        case '/api/lab/run': ok(await lab.runLab({})); break;
        case '/api/lab/mode': ok(lab.setMode(String(body.mode), { confirm: String(body.confirm || '') })); break;
        case '/api/lab/approve': ok({ strategy: lab.approve(id) }); break;
        case '/api/lab/reject': ok({ strategy: lab.reject(id) }); break;
        case '/api/lab/deploy': { const d = lab.deploy(id, String(body.mode), { confirm: String(body.confirm || '') }); ok({ id: d.id }); break; }
        case '/api/lab/stop': await lab.stopDeployment(id); ok({ ok: true }); break;
        case '/api/lab/resume': lab.resumeDeployment(id, 'user', String(body.confirm || '')); ok({ ok: true }); break;
        case '/api/lab/kill': ok(await lab.engageKill('user', String(body.reason || 'tombol pemutus di dashboard').slice(0, 200))); break;
        case '/api/lab/kill/reset': ok(lab.resetKill()); break;
        case '/api/lab/risk': ok(lab.setRisk(body)); break;
        case '/api/lab/keys': ok({ keys: lab.setKeys(String(body.slot), body.values || {}) }); break;
        case '/api/lab/keys/remove': ok({ keys: lab.removeKeys(String(body.slot)) }); break;
        case '/api/lab/keys/test': ok(await lab.testKeys(String(body.slot))); break;
        case '/api/lab/papers': ok(lab.addPaper(body)); break;
        default: send(res, 404, { error: 'not found' });
      }
    } catch (e) { fail(e); }
    return true;
  };
}
