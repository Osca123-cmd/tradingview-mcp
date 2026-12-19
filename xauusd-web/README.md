# XAUUSD Analyzer

## AI Analyst (halaman utama)
Klik **ENTRY LIMIT** atau **ENTRY STOP**: web otomatis mengambil screenshot **H1** dan **M1** — dari chart TradingView Desktop kamu kalau web jalan di laptop dan Desktop terhubung (timeframe chart dikembalikan setelahnya), selain itu web menggambar chart H1/M1 sendiri dari data harga (feed TradingView di laptop, XAUT Gate.io yang disinkron di GitHub Pages). Kedua screenshot ditampilkan bersama kesimpulan setup. Pilihan "Upload manual" tetap ada. Tombolnya:
- **ENTRY LIMIT** — prompt "AI Market Analyst Pro" versi Limit Order (Buy Limit / Sell Limit saja)
- **ENTRY STOP** — prompt versi Stop Order (Buy Stop / Sell Stop saja)

Analisa dibuat oleh **Claude Opus 5.5** (`lib/vision.js`, prompt di `lib/prompts.js`), streaming ke halaman, dengan fallback model otomatis kalau ditolak classifier. Butuh **API key Anthropic**: isi di ⚙ Pengaturan (disimpan di browser), atau set `ANTHROPIC_API_KEY` sebelum `node xauusd-web/server.js`. Di GitHub Pages browser memanggil API langsung dengan key dari Pengaturan. Halaman analisa kuantitatif lama ada di `market.html`.


Web lokal untuk analisa XAUUSD sekali klik — tombol **ANALISA MARKET**.

```
node xauusd-web/server.js      # lalu buka http://127.0.0.1:8790
```

Tidak butuh `npm install` (Node 22+). Tidak butuh login/API key.

### Versi GitHub Pages (tanpa server)
`node xauusd-web/build-pages.mjs` membuat `xauusd-web/dist/` (halaman + `lib/`), yang dipublikasikan di branch `gh-pages`. Tanpa server, semua analisa dan backtest berjalan di browser. Feed chart TradingView menolak koneksi dari `github.io`, jadi candle diambil dari **Gate.io XAUT/USDT** (token emas). Harganya bisa selisih beberapa dolar dari XAUUSD broker, tetap bergerak di akhir pekan, dan history-nya ±3 bulan. Backtest di data ini (30 Nov 2026) **negatif** (104 trade, −0.23R/trade), berbeda dengan feed TradingView. Untuk keputusan trading, pakai versi laptop.

### Versi online
Dengan `XAU_PUBLIC=1` (otomatis aktif di Replit), server listen di `0.0.0.0:$PORT`, fitur TradingView Desktop dimatikan, hanya feed di dropdown yang diterima, dan hasil analisa per feed di-cache 20 detik. Folder `xauusd-web/` cukup dijalankan sendiri dengan `npm start`.

## AI Trading Agents — XAUUSD + BTCUSD (MetaTrader 5 + Telegram)
Halaman **`/bot.html`** menjalankan 4 agent untuk **XAUUSD** dan **BTCUSD** (tab per market), mengirim sinyal ke **browser** dan **Telegram**, dan memasang setup langsung di akun **MT5** kamu lewat EA penghubung `mt5/XAU_AI_Bridge.mq5`.

```
node xauusd-web/server.js      # dashboard http://127.0.0.1:8790/bot.html, bridge EA di http://127.0.0.1/api/bridge/sync
```

| Agent | Tugas | File |
|---|---|---|
| **1. Analis market** | Tiap menit membaca kondisi market dari H4 + M30: **UPTREND / DOWNTREND / SIDEWAYS** (plus trend kuat / range / breakout / choppy), lalu mencari setup yang valid dengan filter yang sama dengan backtest (rencana utama, grade A/B, zona ≤ 1.5 ATR H4, choppy = tidak trade, range = tunggu sweep + konfirmasi, tiap zona sekali). | `lib/agents/analyst.js`, `lib/engine.js` |
| **2. Pemantau setup** | **TP1 kena → SL+** (SL dipindah sedikit di atas entry untuk buy / di bawah untuk sell, default entry ± 0.1× risiko), layer yang belum terisi dibatalkan. **TP2 kena → SL dinaikkan ke TP1.** **TP3 kena → WIN** (TP broker semua layer = TP3). Kalau harga lari ke TP1 sebelum entry terisi, setup dibatalkan. | `lib/autotrader.js` (`manageSetup`, `trackVirtual`) |
| **3. Jurnal** | Mencatat tiap setup: market, arah, kondisi, entry/SL/TP1-3, **alasan setup diambil** (kondisi market, zona + konfluens, checklist yang lolos, grade, sumber TP), timeline (terisi, TP1, TP2, TP3/SL) dan hasil: WIN (TP3) · Profit TP1 · BE+ · LOSS · Batal, dengan P/L (dari deal MT5) dan R. Download CSV dari dashboard. | `lib/agents/journal.js` |
| **4. Pemantau berita** | Kalender Forex Factory minggu ini (refresh 30 menit). News **high impact USD** (berlaku untuk emas dan Bitcoin): trading **wajib berhenti mulai 15 menit sebelum** rilis (bisa diperpanjang, tidak bisa dikurangi) sampai 15 menit sesudahnya — tidak ada setup/sinyal baru, order pending dibatalkan, opsional posisi yang belum TP1 ditutup. Kalau kalender gagal dimuat, trading ditahan (bisa dimatikan). | `lib/agents/news.js` |

**Sinyal.** Tiap setup baru dan tiap kejadian (entry terisi, TP1 → SL+, TP2 → SL ke TP1, WIN/LOSS, peringatan news) masuk ke feed "Sinyal terbaru", muncul sebagai **notifikasi browser** + bunyi (klik 🔔 di header sekali untuk mengizinkan), dan dikirim ke **Telegram**:
1. Di Telegram buka **@BotFather** → `/newbot` → salin token. Kirim pesan apa saja ke bot baru kamu.
2. Ambil chat ID dari **@userinfobot**.
3. Dashboard → *News & Telegram* → isi token + chat ID, centang *Kirim sinyal ke Telegram*, **Simpan**, lalu **Tes Telegram**. (Di Render bisa juga lewat env `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`.)

**Mode per market.** *Auto trade* (default) = setup dipasang otomatis di MT5 kalau EA market itu terhubung. Kalau auto trade dimatikan atau EA belum terpasang, agent tetap jalan dalam **mode sinyal saja**: sinyal dikirim dan dipantau di feed harga (TP1/TP2/TP3/SL dicek dari candle M5), tapi tidak ada order.

**Eksekusi MT5**
- Engine analyzer dijalankan pada feed TradingView market itu (XAUUSD: OANDA dll., BTCUSD: Bitstamp/Coinbase/Binance…), lalu semua level digeser ke harga broker kamu.
- **Layer:** maks 5 order × 0.02 lot disebar di dalam zona (scale-in), SL sama, TP broker di TP3. TP1/TP2 tersimpan di komentar order supaya setup tetap dikelola setelah server restart. Layer dengan RR ke TP1 < 1 tidak dipasang.
- Pending kedaluwarsa 12 jam, posisi ditutup setelah 48 jam. Satu setup aktif per market. Posisi manual (magic lain) tidak disentuh.
- BTCUSD boleh buka di akhir pekan; XAUUSD tidak. Konstanta harga engine (lebar zona, buffer SL, round number) diskalakan untuk BTC (`lib/markets.js`).

**Pengaman**
- **Kunci demo** di dua tempat: server menolak akun non-demo kecuali dijalankan dengan `BOT_ALLOW_REAL=1` *dan* centang "Izinkan akun REAL"; EA juga menolak kecuali input `AllowRealAccount=true`.
- EA sendiri menolak lot > 0.02, layer ke-6, dan akun netting (layer butuh akun hedging).
- Risiko total kalau semua layer kena SL dibatasi (default 5% saldo) — layer paling dangkal dibuang dulu, lot tidak pernah dinaikkan.
- Stop harian (default rugi 5%), batas spread (XAU 0.6, BTC 60), filter news, tidak buka setup tanpa tick baru / analisa basi.
- Tombol **Tutup semua posisi bot** per market mematikan agent market itu dan menutup/membatalkan semua milik bot.
- Agent mulai dalam keadaan **OFF**.

**Pasang EA (sekali untuk tiap market)**
1. Salin `xauusd-web/mt5/XAU_AI_Bridge.mq5` ke `MQL5/Experts` (File → Open Data Folder), compile di MetaEditor (F7).
2. Tools → Options → Expert Advisors: centang *Allow algorithmic trading* dan *Allow WebRequest for listed URL*, tambahkan `http://127.0.0.1` (atau alamat Render kamu).
3. Seret EA ke chart **XAUUSD** (XAUUSDm / GOLD juga bisa) dengan `MagicNumber=240777`, dan ke chart **BTCUSD** (BTCUSDm dll.) dengan `MagicNumber=240778`. Isi `BotToken` dari dashboard. Kalau nama simbol broker tidak mengandung XAU/GOLD/BTC, isi input `Market` (`XAUUSD` / `BTCUSD`). Tombol Algo Trading harus hijau.

Jalankan web di **PC/VPS Windows yang sama dengan MT5** dan biarkan menyala. WebRequest MT5 hanya bisa ke port 80/443, jadi server membuka port **80** khusus untuk EA (`BRIDGE_PORT` untuk mengganti, `0` untuk mematikan). Kalau port 80 dipakai program lain (IIS/Skype), log server memberi tahu.

**Online di Render (kode tetap di GitHub, auto-deploy tiap push ke `main`)** — GitHub Pages tidak bisa dipakai untuk bot karena Pages hanya file statis, sedangkan agent butuh server yang menyala terus.
1. Buka https://render.com/deploy?repo=https://github.com/Osca123-cmd/tradingview-mcp, login pakai GitHub, klik **Apply**. `render.yaml` membuat service `xauusd-analyzer` (gratis) dan `BOT_TOKEN` acak.
2. Ambil token di Render → service → **Environment** → `BOT_TOKEN`. (Opsional: tambahkan `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` di sana.)
3. Dashboard: `https://<nama-service>.onrender.com/bot.html`, masukkan token. Bisa dibuka dari HP.
4. MT5: izinkan WebRequest ke `https://<nama-service>.onrender.com`, lalu di kedua EA isi `ServerURL=https://<nama-service>.onrender.com/api/bridge/sync` dan `BotToken` = token tadi.
5. MT5 tetap harus menyala 24 jam (PC/VPS) — EA yang mengirim order ke broker. Selama EA polling, service gratis Render tidak tidur.

Catatan Render gratis: disk tidak permanen. Setelah deploy/restart, pengaturan, jurnal dan pengaturan Telegram dari dashboard kembali kosong dan agent **OFF** (pakai env `TELEGRAM_*` supaya Telegram tidak hilang); posisi bot yang masih terbuka otomatis diambil alih lagi dari magic number + komentar order. Di PC/VPS sendiri state dan jurnal disimpan di `xauusd-web/.bot/` (`BOT_DIR` untuk mengganti).

Tes: `cd xauusd-web && npm test` (logika agent + simulasi EA, Telegram dan kalender palsu). File: `lib/autotrader.js` (keputusan + Agent 2, tanpa I/O), `lib/agents/*` (Agent 1, 3, 4, notifikasi), `lib/bot.js` (orkestrator + protokol EA), `lib/markets.js` (XAUUSD/BTCUSD), `public/bot.*` (dashboard), `mt5/XAU_AI_Bridge.mq5` (EA).

> Strategi ini belum terbukti menguntungkan: backtest XAUUSD di bawah tipis dan beda per feed, dan untuk BTCUSD **belum ada backtest sama sekali**. Jalankan di akun demo beberapa minggu dulu.

## Sumber data
- **Candle D1 / H4 / M30 / M5** — langsung dari feed chart TradingView (`data.tradingview.com`), simbol default `OANDA:XAUUSD` (bisa ganti feed broker di dropdown).
- **Rating teknikal** M5 / M30 / H4 / D1 — TradingView scanner.
- **TradingView Desktop (opsional)** — kalau Desktop jalan dengan `--remote-debugging-port=9222`, web bisa membaca simbol chart kamu dan **menggambar peta analisa** (zona, entry, SL, TP, BOS/CHoCH, FVG, PDH/PDL) langsung di chart lewat core MCP repo ini. "Hapus gambar" hanya menghapus objek buatan analyzer.

## Isi analisa
- Trend H4/M30 di awal (NAIK / TURUN / SIDEWAYS), D1 sebagai konteks.
- Struktur: swing HH/HL/LH/LL, BOS & CHoCH (dari candle close), premium/discount range H4.
- Zona supply/demand (order block dari break struktur + displacement), validitas & jumlah sentuhan.
- FVG belum terisi, liquidity (PDH/PDL, PWH/PWL, Asia high/low, EQH/EQL, round number) dan sweep.
- Rencana BUY & SELL (yang searah trend = utama): entry 60–75% ke dalam zona lebar, scale-in, SL dengan buffer lebih lebar untuk zona sempit, TP bertahap (TP1 ≥ 1:1.5 di level struktur nyata, TP2/TP3 extended), zona backup, checklist + grade A/B/C, konfirmasi price action M5.
- Kalkulator lot (1 lot = 100 oz; 0.01 lot = $1 per $1 gerak).

Struktur dibaca hanya dari candle yang sudah close. Ini analisa otomatis berbasis aturan, bukan saran investasi.

## Strategi per kondisi market
Analyzer mendeteksi kondisi market dari H4 + M30 (ADX, efisiensi gerak, kemiringan EMA50, kotak range, breakout) lalu memilih strategi, SL dan target RR yang sesuai:

| Kondisi | Strategi | Target |
|---|---|---|
| Trend kuat | Hanya searah trend, entry di pullback ke zona yang dangkal | TP1 ≥ 1:2, runner ke proyeksi leg H4 (AB=CD) |
| Trend biasa | Searah trend, hanya zona H4/konfluens dengan grade A | TP1 ≥ 1:1.5; counter-trend hanya scalp ke TP1 |
| Range jelas | Beli batas bawah / jual batas atas setelah sweep + close kembali | TP1 tengah range (EQ), TP2 batas seberang |
| Breakout | Tunggu retest level yang ditembus | TP1 ≥ 1:1.5, TP2 measured move (tinggi range) |
| Choppy | Tidak trade (stand aside) | — |

Volatilitas tinggi (ATR > 1.4× normal) memperlebar SL dan memberi peringatan untuk mengecilkan lot.

## Backtest
```
node xauusd-web/backtest.js TVC:GOLD           # laporan per kondisi + in-sample / out-of-sample
node xauusd-web/backtest.js OANDA:XAUUSD --json
```
Walk-forward di ±5 bulan data TradingView (M30 5000 bar): engine dijalankan ulang tiap 2 jam hanya dengan candle yang sudah close, order disimulasikan di M30 (SL+TP di candle yang sama = rugi, spread 0.3, 50% ditutup di TP1 lalu SL ke BE). Web menampilkan hasil ini untuk kondisi yang sedang berjalan.

Hasil saat dibuat (30 Nov 2026), setting default:

| Feed | Trade | Win | Rata-rata | Total | PF |
|---|---|---|---|---|---|
| TVC:GOLD | 93 | 34% | +0.22R | +20.2R | 1.32 |
| OANDA:XAUUSD | 93 | 28% | +0.07R | +6.1R | 1.09 |

Yang konsisten di dua feed dan di in-sample maupun out-of-sample: trend kuat positif, choppy rugi (karena itu tidak di-trade). Trend biasa mendekati impas, range dan breakout sampelnya masih kecil. Hasil masa lalu bukan jaminan.

## File
- `server.js` — server HTTP + API (`/api/analyze`, `/api/desktop/*`, `/api/bot/*` termasuk `/api/bot/journal(.csv)` dan `/api/bot/telegram-test`, `/api/bridge/sync`), bind ke 127.0.0.1.
- `lib/tvfeed.js` — klien websocket feed TradingView.
- `lib/scanner.js` — rating teknikal TradingView.
- `lib/indicators.js`, `lib/smc.js`, `lib/engine.js` — indikator, primitive SMC, mesin analisa.
- `lib/regime.js` — deteksi kondisi market + playbook per kondisi.
- `lib/backtest.js`, `backtest.js` — backtest walk-forward (modul + CLI), juga dipakai `/api/backtest`.
- `lib/desktop.js` — jembatan ke TradingView Desktop (CDP).
- `public/` — UI (lightweight-charts + widget TradingView).
