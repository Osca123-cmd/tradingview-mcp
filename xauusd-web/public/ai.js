/* global document, window, localStorage, navigator, requestAnimationFrame, createImageBitmap, File, IntersectionObserver */
/* XAUUSD AI Analyst — screenshot (H1 + M1) → Claude, Entry Limit or Entry Stop prompt. */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('xauai.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('xauai.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem('xauai.' + k); } catch { /* ignore */ } },
};

// Static hosting (GitHub Pages) has no server: the browser calls the API directly with the SDK from a CDN.
const SDK_URL = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.16.0/+esm';
const TFS = ['H1', 'M1'];
const MAX_EDGE = 2000;   // px; keeps price-axis text readable without huge uploads
const MAX_B64 = 6e6;     // stay under the API's ~5 MB per image
const TV_SYMBOLS = ['OANDA:XAUUSD', 'TVC:GOLD', 'PEPPERSTONE:XAUUSD', 'ICMARKETS:XAUUSD', 'FOREXCOM:XAUUSD', 'FX:XAUUSD', 'VANTAGE:XAUUSD', 'EIGHTCAP:XAUUSD', 'TICKMILL:XAUUSD'];

const state = { images: { H1: null, M1: null }, server: null, busy: false, abort: null, text: '', mode: null, desktop: null, widgets: false };
const source = () => document.querySelector('input[name=src]:checked')?.value || 'auto';
const symbol = () => $('symbol').value;

/* ---------------- boot ---------------- */
async function boot() {
  try {
    const r = await fetch('api/ai/config');
    if (r.ok && (r.headers.get('content-type') || '').includes('json')) state.server = await r.json();
  } catch { /* static mode */ }

  document.querySelectorAll('.slot').forEach(setupSlot);
  document.addEventListener('paste', onPaste);
  document.querySelectorAll('.mode-btn').forEach(b => b.addEventListener('click', () => run(b.dataset.mode)));
  $('stopBtn').addEventListener('click', () => state.abort?.abort());
  $('copyBtn').addEventListener('click', copyResult);
  setupSettings();
  renderHistory();
  setupSymbol();
  setupTradingView();
  document.querySelectorAll('input[name=src]').forEach(r => r.addEventListener('change', () => { store.set('source', source()); updateSourceHint(); }));
  const saved = store.get('source', 'auto') === 'manual' ? 'manual' : 'auto';
  document.querySelector(`input[name=src][value="${saved}"]`).checked = true;
  updateSourceHint();

  if (state.server?.desktop) {
    pollDesktop();
    setInterval(pollDesktop, 15000);
  }
}

function setupSymbol() {
  const sel = $('symbol');
  sel.innerHTML = TV_SYMBOLS.map(s => `<option>${esc(s)}</option>`).join('');
  sel.value = store.get('tvSymbol', 'OANDA:XAUUSD');
  if (!sel.value) sel.value = 'OANDA:XAUUSD';
  sel.addEventListener('change', () => { store.set('tvSymbol', sel.value); updateSourceHint(); loadWidgets(); });
}

function updateSourceHint() {
  const auto = source() === 'auto';
  document.querySelector('.slots').classList.toggle('auto', auto);
  let t;
  if (!auto) t = 'Klik kotak untuk pilih gambar, seret gambar ke sini, atau tempel (Ctrl+V). Minimal 1 gambar.';
  else if (state.desktop?.connected) t = `Klik ENTRY LIMIT / ENTRY STOP: web memotret chart TradingView Desktop kamu (${state.desktop.symbol}) di H1 lalu M1, mengembalikan timeframe-nya, lalu menganalisa.`;
  else t = `Klik ENTRY LIMIT / ENTRY STOP: web menggambar chart H1 dan M1 ${symbol()} dari data ${state.server ? 'feed TradingView' : 'XAUT Gate.io yang disinkron ke harga broker'} lalu menganalisanya. Buka TradingView Desktop + web ini di laptop untuk memotret chart TradingView kamu sendiri.`;
  $('srcHint').textContent = t;
}

/* ---------------- screenshot slots ---------------- */
function setupSlot(slot) {
  const tf = slot.dataset.tf;
  const input = slot.querySelector('input[type=file]');
  slot.addEventListener('click', (e) => { if (source() === 'manual' && !e.target.closest('.slot-clear')) input.click(); });
  slot.addEventListener('keydown', (e) => { if (source() === 'manual' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { if (input.files[0]) ingest(input.files[0], tf); input.value = ''; });
  slot.querySelector('.slot-clear').addEventListener('click', (e) => { e.stopPropagation(); state.images[tf] = null; renderSlot(tf); });
  slot.addEventListener('dragover', (e) => { e.preventDefault(); slot.classList.add('drag'); });
  slot.addEventListener('dragleave', () => slot.classList.remove('drag'));
  slot.addEventListener('drop', (e) => {
    e.preventDefault(); slot.classList.remove('drag');
    useManual();
    const f = [...(e.dataTransfer?.files || [])].find(x => x.type.startsWith('image/'));
    if (f) ingest(f, tf);
  });
}

function onPaste(e) {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (!item) return;
  e.preventDefault();
  useManual();
  const focused = document.activeElement?.closest?.('.slot')?.dataset.tf;
  const tf = focused || TFS.find(t => !state.images[t]) || 'M1';
  ingest(item.getAsFile(), tf);
}

/** Downscale to MAX_EDGE, keep PNG for crisp chart text, fall back to JPEG if still too big. */
async function ingest(file, tf) {
  msg('');
  if (!file?.type?.startsWith('image/')) return msg('File itu bukan gambar.');
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    let url = c.toDataURL('image/png');
    if (url.length > MAX_B64) url = c.toDataURL('image/jpeg', 0.9);
    if (url.length > MAX_B64) url = c.toDataURL('image/jpeg', 0.75);
    const [head, data] = url.split(',');
    state.images[tf] = { tf, mediaType: head.slice(5, head.indexOf(';')), data, url };
    renderSlot(tf);
  } catch (e) {
    msg('Gambar tidak bisa dibaca: ' + e.message);
  }
}

function renderSlot(tf) {
  const slot = document.querySelector(`.slot[data-tf="${tf}"]`);
  const img = state.images[tf];
  slot.classList.toggle('filled', !!img);
  slot.querySelector('.slot-empty').classList.toggle('hidden', !!img);
  slot.querySelector('.slot-clear').classList.toggle('hidden', !img);
  const el = slot.querySelector('img');
  el.classList.toggle('hidden', !img);
  if (img) el.src = img.url; else el.removeAttribute('src');
}

function msg(text) { $('formMsg').textContent = text; }

/** Dropping or pasting an image means the trader wants their own screenshot. */
function useManual() {
  if (source() === 'manual') return;
  document.querySelector('input[name=src][value="manual"]').checked = true;
  store.set('source', 'manual');
  updateSourceHint();
}

/* ---------------- automatic screenshots ---------------- */
async function pollDesktop() {
  try {
    const st = await fetch('api/desktop/status').then(r => r.json());
    state.desktop = st;
    const pill = $('desktop');
    pill.classList.remove('hidden');
    pill.className = 'pill ' + (st.connected ? 'pill-on' : 'pill-off');
    $('desktopText').textContent = st.connected ? `Desktop: ${st.symbol} · ${st.resolution}` : 'Desktop: tidak terhubung';
    updateSourceHint();
  } catch { /* server restarting */ }
}

const fileFromBase64 = async (img) => new File([await (await fetch(`data:${img.mediaType};base64,${img.data}`)).blob()], `${img.tf}.png`, { type: img.mediaType });

/** H1 + M1 screenshots: TradingView Desktop when it's connected, otherwise charts drawn from feed data. */
async function autoCapture(say) {
  if (state.server?.desktop) await pollDesktop();
  if (state.desktop?.connected) {
    say('Memotret chart TradingView Desktop di H1 dan M1…');
    const r = await fetch('api/desktop/capture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json();
    if (!r.ok) throw new Error('TradingView Desktop: ' + (j.error || 'gagal memotret'));
    for (const img of j.images) await ingest(await fileFromBase64(img), img.tf);
    return `TradingView Desktop · ${j.images[0]?.symbol || ''}`;
  }
  say(`Mengambil data H1 dan M1 ${symbol()} dan menggambar chart…`);
  const { snapshotChart } = await import('./chartshot.js');
  const src = state.server ? 'Data: feed chart TradingView' : 'Data: XAUT/USDT Gate.io, disinkron ke harga ' + symbol();
  for (const [tf, res] of [['H1', '60'], ['M1', '1']]) {
    const bars = await loadBars(res);
    const shot = await snapshotChart({ bars, symbol: symbol(), tf, source: src });
    await ingest(await fileFromBase64({ tf, ...shot }), tf); // same size cap as uploads
  }
  return `chart dibuat dari ${state.server ? 'feed TradingView' : 'data XAUT (Gate.io) disinkron'} · ${symbol()}`;
}

/**
 * Candles for the in-page chart. Server: TradingView feed (+ the MetaTrader offset saved on the
 * quantitative page). Static: Gate XAUT synced to the broker price from the TradingView scanner.
 */
async function loadBars(res) {
  let offset = 0;
  try { offset = Number(JSON.parse(localStorage.getItem('xau.offset.' + symbol()) || '0')) || 0; } catch { /* none */ }
  if (state.server) {
    const r = await fetch(`api/candles?symbol=${encodeURIComponent(symbol())}&tf=${res}&offset=${offset}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'data candle gagal');
    return j.bars;
  }
  const [{ fetchGateCandles }, { getLastPrice }] = await Promise.all([import('./lib/gate.js'), import('./lib/scanner.js')]);
  const [feed, price] = await Promise.all([
    fetchGateCandles('GATE:XAUT_USDT', [{ key: 'c', tf: res, count: res === '1' ? 200 : 160 }]),
    getLastPrice(symbol()).then(p => p ?? getLastPrice('OANDA:XAUUSD')),
  ]);
  const bars = feed.series.c;
  const shift = (price != null ? price - bars.at(-1).close : 0) + offset;
  return bars.map(b => ({ ...b, open: b.open + shift, high: b.high + shift, low: b.low + shift, close: b.close + shift }));
}

function showResultShots(label) {
  const shots = TFS.map(tf => state.images[tf]).filter(Boolean);
  $('resultShots').classList.toggle('hidden', !shots.length);
  $('resultShots').innerHTML = shots.map(s => `<figure><img src="${s.url}" alt="Screenshot ${s.tf}" data-tf="${s.tf}"><figcaption><b>${s.tf}</b> · ${esc(label)}</figcaption></figure>`).join('');
  $('resultShots').querySelectorAll('img').forEach(img => img.addEventListener('click', async () => {
    const blob = await (await fetch(img.src)).blob();
    window.open(URL.createObjectURL(blob), '_blank', 'noopener');
  }));
}

/* ---------------- analysis ---------------- */
async function run(mode) {
  if (state.busy) return;
  const auto = source() === 'auto';
  if (!auto && !TFS.some(tf => state.images[tf])) return msg('Masukkan minimal 1 screenshot (H1 atau M1) dulu, atau pilih "Otomatis dari TradingView".');
  const key = store.get('apiKey', '');
  if (!key && !state.server?.serverKey) { msg('Isi API key Anthropic dulu di Pengaturan.'); return openSettings(); }
  msg('');

  state.busy = true; state.mode = mode; state.text = '';
  state.abort = new AbortController();
  document.querySelectorAll('.mode-btn').forEach(b => { b.disabled = true; b.classList.toggle('active', b.dataset.mode === mode); });
  $('resultCard').classList.remove('hidden');
  $('resultTitle').innerHTML = `3 · Hasil analisa <span class="mode-chip ${mode}">${mode === 'limit' ? 'ENTRY LIMIT' : 'ENTRY STOP'}</span>`;
  $('thinking').classList.remove('hidden');
  $('thinkingText').textContent = 'Claude sedang membaca chart…';
  $('resultShots').classList.add('hidden');
  $('output').innerHTML = '';
  $('resultMeta').textContent = '';
  $('stopBtn').classList.remove('hidden');
  $('copyBtn').classList.add('hidden');
  $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });

  let pending = false;
  const onText = (t) => {
    state.text += t;
    $('thinking').classList.add('hidden');
    if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; renderOutput(true); }); }
  };
  const t0 = Date.now();
  try {
    let label = 'screenshot upload';
    if (auto) label = await autoCapture((t) => { $('thinkingText').textContent = t; });
    showResultShots(label);
    const images = TFS.map(tf => state.images[tf]).filter(Boolean).map(({ tf, mediaType, data }) => ({ tf, mediaType, data }));
    if (!images.length) throw new Error('Tidak ada screenshot untuk dianalisa');
    $('thinkingText').textContent = 'Claude sedang membaca chart…';
    const info = state.server ? await runOnServer(mode, images, key, onText) : await runInBrowser(mode, images, key, onText);
    renderOutput(false);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (info?.refusal) $('resultMeta').textContent = `Claude menolak menganalisa gambar ini (${info.refusal}).`;
    else $('resultMeta').textContent = `${info?.model || 'Claude'} · ${secs} detik${info?.usage?.output ? ` · ${info.usage.input} token masuk / ${info.usage.output} keluar` : ''}`;
    if (state.text.trim()) saveHistory(mode, images.map(i => i.tf), state.text);
    $('resultTitle').insertAdjacentHTML('beforeend', ` <span class="small muted">${images.map(i => i.tf).join(' + ')} · ${esc(label)}</span>`);
  } catch (e) {
    renderOutput(false);
    const aborted = e?.name === 'AbortError' || /abort/i.test(e?.message || '');
    $('resultMeta').innerHTML = aborted ? 'Dibatalkan.' : `<span style="color:#fca5a5">Gagal: ${esc(e.message || e)}</span>`;
  } finally {
    state.busy = false; state.abort = null;
    $('thinking').classList.add('hidden');
    $('stopBtn').classList.add('hidden');
    $('copyBtn').classList.toggle('hidden', !state.text);
    document.querySelectorAll('.mode-btn').forEach(b => { b.disabled = false; });
  }
}

async function runOnServer(mode, images, key, onText) {
  const res = await fetch('api/ai/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { 'x-anthropic-key': key } : {}) },
    body: JSON.stringify({ mode, images }),
    signal: state.abort.signal,
  });
  if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || `HTTP ${res.status}`); }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', info = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.t === 'text') onText(ev.v);
      else if (ev.t === 'done') info = ev;
      else if (ev.t === 'error') throw new Error(ev.v);
    }
  }
  return info;
}

async function runInBrowser(mode, images, key, onText) {
  const [{ default: Anthropic }, vision] = await Promise.all([import(SDK_URL), import('./lib/vision.js')]);
  const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
  try {
    return await vision.streamAnalysis(client, mode, images, onText, { signal: state.abort.signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new Error(vision.describeError(Anthropic, e));
  }
}

/* ---------------- markdown-ish rendering ---------------- */
const SECTION = /^(?:#{1,6}\s*)?\**\s*\d\.\s*(Ringkasan Market|Analisis Teknis|Rencana Trading|Catatan Risiko)[^\n]*$/i;
const SUB = /^(?:#{1,6}\s*)?\**\s*(Setup (BUY|SELL))\b.*$/i;

function inline(s) {
  return s
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\b(BUY (LIMIT|STOP))\b/g, '<span class="buy">$1</span>')
    .replace(/\b(SELL (LIMIT|STOP))\b/g, '<span class="sell">$1</span>')
    .replace(/(&quot;)?(NO VALID (LIMIT|STOP) ORDER SETUP)(&quot;)?/g, '<span class="verdict">$2</span>');
}

function renderMarkdown(text) {
  const lines = esc(text).split('\n');
  let html = '', list = null;
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { close(); continue; }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { close(); continue; }
    const clean = line.replace(/\*\*/g, '').trim();
    if (SECTION.test(line)) { close(); html += `<h3>${inline(clean.replace(/^#+\s*/, ''))}</h3>`; continue; }
    if (SUB.test(line)) { close(); html += `<h4>${inline(clean.replace(/^#+\s*/, ''))}</h4>`; continue; }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) { close(); html += `<h4>${inline(h[1])}</h4>`; continue; }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (list !== tag) { close(); html += `<${tag}>`; list = tag; }
      html += `<li>${inline((ul || ol)[1])}</li>`;
      continue;
    }
    close();
    html += `<p>${inline(line)}</p>`;
  }
  close();
  return html;
}

function renderOutput(streaming) {
  $('output').innerHTML = renderMarkdown(state.text) + (streaming ? '<span class="cursor"></span>' : '');
}

async function copyResult() {
  try { await navigator.clipboard.writeText(state.text); $('copyBtn').textContent = 'Tersalin ✓'; setTimeout(() => { $('copyBtn').textContent = 'Salin'; }, 1500); }
  catch { $('copyBtn').textContent = 'Gagal salin'; }
}

/* ---------------- history ---------------- */
function saveHistory(mode, tfs, text) {
  const list = store.get('history', []);
  list.unshift({ mode, tfs, text, at: Date.now() });
  store.set('history', list.slice(0, 10));
  renderHistory();
}

function renderHistory() {
  const list = store.get('history', []);
  $('historyCard').classList.toggle('hidden', !list.length);
  $('history').innerHTML = list.map((h, i) => {
    const verdict = /NO VALID (LIMIT|STOP) ORDER SETUP/.test(h.text) ? 'tidak ada setup' : (h.text.match(/\b(BUY|SELL) (LIMIT|STOP)\b/g) || []).filter((v, j, a) => a.indexOf(v) === j).join(', ') || 'analisa';
    return `<div class="hist-item" data-i="${i}" role="button" tabindex="0"><span><span class="mode-chip ${h.mode}">${h.mode === 'limit' ? 'LIMIT' : 'STOP'}</span> ${esc(h.tfs.join(' + '))} · ${esc(verdict)}</span><span class="muted">${new Date(h.at).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' })}</span></div>`;
  }).join('');
  $('history').querySelectorAll('.hist-item').forEach(el => el.addEventListener('click', () => {
    const h = store.get('history', [])[+el.dataset.i];
    if (!h || state.busy) return;
    state.text = h.text;
    $('resultCard').classList.remove('hidden');
    $('resultTitle').innerHTML = `Riwayat <span class="mode-chip ${h.mode}">${h.mode === 'limit' ? 'ENTRY LIMIT' : 'ENTRY STOP'}</span> <span class="small muted">${esc(new Date(h.at).toLocaleString('id-ID'))}</span>`;
    renderOutput(false);
    $('resultMeta').textContent = '';
    $('copyBtn').classList.remove('hidden');
    $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

/* ---------------- settings ---------------- */
function setupSettings() {
  $('settingsBtn').addEventListener('click', openSettings);
  $('saveKey').addEventListener('click', () => {
    const v = $('apiKey').value.trim();
    if (v) store.set('apiKey', v); else store.del('apiKey');
  });
  $('clearKey').addEventListener('click', () => { store.del('apiKey'); $('apiKey').value = ''; updateKeyNote(); });
}

function updateKeyNote() {
  const base = 'Key disimpan hanya di browser ini dan dikirim hanya untuk analisa. Buat key di console.anthropic.com → API Keys.';
  $('keyNote').textContent = state.server?.serverKey ? 'Server laptop ini sudah punya API key, jadi kolom ini boleh kosong. ' + base : base;
}

function openSettings() {
  $('apiKey').value = store.get('apiKey', '');
  updateKeyNote();
  $('settings').showModal();
}

/* ---------------- TradingView widgets ---------------- */
function setupTradingView() {
  // load the widgets only when they scroll into view (they are heavy)
  const io = new IntersectionObserver((entries) => { if (entries.some(e => e.isIntersecting)) { io.disconnect(); state.widgets = true; loadWidgets(); } });
  io.observe($('tvH1'));
}

function loadWidgets() {
  if (!state.widgets) return;
  const make = () => {
    for (const [id, interval] of [['tvH1', '60'], ['tvM1', '1']]) {
      $(id).innerHTML = '';
      new window.TradingView.widget({
        container_id: id, autosize: true, symbol: symbol(), interval, timezone: 'Asia/Jakarta',
        theme: 'dark', style: '1', locale: 'id', hide_side_toolbar: true, allow_symbol_change: false, save_image: true,
      });
    }
  };
  if (window.TradingView) return make();
  const s = document.createElement('script');
  s.src = 'https://s3.tradingview.com/tv.js';
  s.onload = make;
  s.onerror = () => { $('tvH1').textContent = 'Widget TradingView gagal dimuat.'; };
  document.head.appendChild(s);
}

boot();
