/**
 * One table of Strategy Lab requests, shared by the HTTP routes (server) and the in-browser runtime
 * (GitHub Pages), so both expose exactly the same API.
 * @returns {Promise<{status:number, data:object}>}
 */
export async function dispatchLab(lab, path, { method = 'GET', body = {}, query = new URLSearchParams() } = {}) {
  const ok = (data) => ({ status: 200, data });
  if (path === '/api/lab/state') return ok(lab.snapshot());
  if (path === '/api/lab/research') return ok(lab.research());
  if (path === '/api/lab/audit') return ok(lab.audit({ limit: Math.min(500, Number(query.get('limit')) || 200) }));
  if (method !== 'POST') return { status: 404, data: { error: 'not found' } };
  const id = String(body.id || '');
  try {
    switch (path) {
      case '/api/lab/run': return ok(await lab.runLab({}));
      case '/api/lab/mode': return ok(lab.setMode(String(body.mode), { confirm: String(body.confirm || '') }));
      case '/api/lab/approve': return ok({ strategy: lab.approve(id) });
      case '/api/lab/reject': return ok({ strategy: lab.reject(id) });
      case '/api/lab/deploy': { const d = lab.deploy(id, String(body.mode), { confirm: String(body.confirm || '') }); return ok({ id: d.id }); }
      case '/api/lab/stop': await lab.stopDeployment(id); return ok({ ok: true });
      case '/api/lab/resume': lab.resumeDeployment(id, 'user', String(body.confirm || '')); return ok({ ok: true });
      case '/api/lab/kill': return ok(await lab.engageKill('user', String(body.reason || 'tombol pemutus di dashboard').slice(0, 200)));
      case '/api/lab/kill/reset': return ok(lab.resetKill());
      case '/api/lab/risk': return ok(lab.setRisk(body));
      case '/api/lab/keys': return ok({ keys: lab.setKeys(String(body.slot), body.values || {}) });
      case '/api/lab/keys/remove': return ok({ keys: lab.removeKeys(String(body.slot)) });
      case '/api/lab/keys/test': return ok(await lab.testKeys(String(body.slot)));
      case '/api/lab/papers': return ok(lab.addPaper(body));
      default: return { status: 404, data: { error: 'not found' } };
    }
  } catch (e) { return { status: 400, data: { error: e.message || String(e) } }; }
}
