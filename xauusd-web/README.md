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
`node xauusd-web/build-pages.mjs` membuat `xauusd-web/dist/` (halaman + `lib/`), yang dipublikasikan di branch `gh-pages`. Tanpa server, semua analisa dan backtest berjalan di browser. Feed chart TradingView menolak koneksi dari `github.io`, jadi candle diambil dari **Gate.io XAUT/USDT** (token emas). Harganya bisa selisih beberapa dolar dari XAUUSD broker, tetap bergerak di akhir pekan, dan history-nya ±3 bulan. Backtest di data ini (30 Nov 2026) **negatif** (104 trade, −0.23R/trade), berbeda dengan feed TradingView. Untuk keputusan trading, pakai versi laptop. Strategy Lab juga ikut di versi ini (lihat bagian Strategy Lab).

### Versi online
Dengan `XAU_PUBLIC=1` (otomatis aktif di Replit), server listen di `0.0.0.0:$PORT`, fitur TradingView Desktop dimatikan, hanya feed di dropdown yang diterima, dan hasil analisa per feed di-cache 20 detik. Folder `xauusd-web/` cukup dijalankan sendiri dengan `npm start`.

## Auto Trading (MetaTrader 5)
Halaman **`/bot.html`** menjalankan trading XAUUSD otomatis di akun MT5 kamu lewat EA penghubung `mt5/XAU_AI_Bridge.mq5`.

```
node xauusd-web/server.js      # dashboard http://127.0.0.1:8790/bot.html, bridge EA di http://127.0.0.1/api/bridge/sync
```
Jalankan web di **PC/VPS Windows yang sama dengan MT5** dan biarkan menyala. WebRequest MT5 hanya bisa ke port 80/443, jadi server membuka port **80** khusus untuk EA (`BRIDGE_PORT` untuk mengganti, `0` untuk mematikan). Kalau port 80 dipakai program lain (IIS/Skype), log server memberi tahu.

**Cara kerja**
- Tiap menit engine analyzer (yang sama dengan halaman Analisa kuantitatif) dijalankan pada feed TradingView, lalu semua level digeser ke harga broker kamu (selisih feed vs bid/ask MT5 dihitung otomatis).
- Setup hanya dieksekusi kalau lolos filter yang sama dengan backtest: rencana utama, grade A/B, layak, zona ≤ 1.5 ATR H4, ada TP1. Market choppy = tidak trade. Range = tunggu sweep + konfirmasi. Tiap zona hanya ditradingkan sekali.
- **Layer:** maks 5 order × 0.02 lot disebar di dalam zona (scale-in), SL sama untuk semua. Separuh layer dangkal ke TP1, sisanya ke target lanjutan. **RR diatur AI** dari kondisi market (TP1 min 1:1.5–1:2 sesuai playbook, layer dengan RR < 1 tidak dipasang).
- Setelah TP1 tersentuh: layer yang belum terisi dibatalkan, sisa posisi SL ke break-even. Pending kedaluwarsa 12 jam, posisi ditutup setelah 48 jam.
- Satu setup aktif sekaligus. Posisi manual (magic lain) tidak disentuh.

**Pengaman**
- **Kunci demo** di dua tempat: server menolak akun non-demo kecuali dijalankan dengan `BOT_ALLOW_REAL=1` *dan* centang "Izinkan akun REAL"; EA juga menolak kecuali input `AllowRealAccount=true`.
- EA sendiri menolak lot > 0.02, layer ke-6, dan akun netting (layer butuh akun hedging).
- Risiko total kalau semua layer kena SL dibatasi (default 5% saldo) — layer paling dangkal dibuang dulu, lot tidak pernah dinaikkan.
- Stop harian (default rugi 5%), batas spread (0.6), tidak buka setup baru di akhir pekan / tanpa tick baru / analisa basi.
- Tombol **Tutup semua posisi bot** mematikan bot dan menutup/membatalkan semua milik bot.
- Bot mulai dalam keadaan **OFF**. Tanpa EA terhubung tidak ada trading.

**Pasang EA**
1. Salin `xauusd-web/mt5/XAU_AI_Bridge.mq5` ke `MQL5/Experts` (File → Open Data Folder), compile di MetaEditor (F7).
2. Tools → Options → Expert Advisors: centang *Allow algorithmic trading* dan *Allow WebRequest for listed URL*, tambahkan `http://127.0.0.1`.
3. Seret EA ke chart XAUUSD (XAUUSDm / GOLD juga bisa), isi `BotToken` dari dashboard. Tombol Algo Trading harus hijau.

**Online di Render (kode tetap di GitHub, auto-deploy tiap push ke `main`)** — GitHub Pages tidak bisa dipakai untuk bot karena Pages hanya file statis, sedangkan bot butuh server yang menyala terus.
1. Buka https://render.com/deploy?repo=https://github.com/Osca123-cmd/tradingview-mcp, login pakai GitHub, klik **Apply**. `render.yaml` membuat service `xauusd-analyzer` (gratis) dan `BOT_TOKEN` acak.
2. Ambil token di Render → service → **Environment** → `BOT_TOKEN`.
3. Dashboard: `https://<nama-service>.onrender.com/bot.html`, masukkan token. Bisa dibuka dari HP.
4. MT5: izinkan WebRequest ke `https://<nama-service>.onrender.com`, lalu di EA isi `ServerURL=https://<nama-service>.onrender.com/api/bridge/sync` dan `BotToken` = token tadi.
5. MT5 tetap harus menyala 24 jam (PC/VPS) — EA yang mengirim order ke broker. Selama EA polling, service gratis Render tidak tidur.

Catatan Render gratis: disk tidak permanen. Setelah deploy/restart, pengaturan kembali default dan bot **OFF** (nyalakan lagi di dashboard); posisi bot yang masih terbuka otomatis diambil alih lagi dari magic number, dan SL/TP-nya tetap tersimpan di broker. Di PC/VPS sendiri state disimpan di `xauusd-web/.bot/state.json` (`BOT_DIR` untuk mengganti).

Tes: `cd xauusd-web && npm test` (logika keputusan + simulasi EA). File: `lib/autotrader.js` (keputusan, tanpa I/O), `lib/bot.js` (runtime + protokol EA), `public/bot.*` (dashboard), `mt5/XAU_AI_Bridge.mq5` (EA).

> Strategi ini belum terbukti menguntungkan (backtest di bawah tipis dan beda per feed). Jalankan di akun demo beberapa minggu dulu.

## Strategy Lab (AI multi-agen, XAUUSD + Bitcoin)
Halaman **`/lab.html`** adalah laboratorium strategi visual: 10 agen menganalisis data pasar, makalah riset, indikator teknikal, sentimen berita dan rezim pasar, lalu membuat, mem-backtest, menguji ketahanan, memberi suara, dan (setelah kamu setujui) menjalankan serta memantau strategi untuk **XAUUSD** dan **BTCUSDT** (timeframe H1).

```
node xauusd-web/server.js      # lalu buka http://127.0.0.1:8790/lab.html
```

**Alur yang ditampilkan langkah demi langkah:** penyerapan data → ekstraksi riset → indikator teknikal → sentimen → deteksi rezim → pembuatan strategi → backtest & ketahanan (out-of-sample 30%, jitter parameter ±20%, Monte Carlo 400×) → pemeriksaan risiko → voting agen → persetujuan kamu → penerapan → pemantauan langsung. Setiap langkah, "pikiran" agen dan suara agen di-stream real-time ke dashboard.

**Tiap strategi menampilkan:** perkiraan return, drawdown maksimum, Sharpe, win rate, profit factor, tingkat risiko (Rendah/Sedang/Tinggi), rezim terbaik/terburuk, skor ketahanan, suara 9 agen + veto agen risiko, dan penjelasan kenapa strategi itu mungkin berhasil (dengan rujukan riset) beserta risikonya. Tab lain: grafik backtest (harga + pita rezim + trade), kurva ekuitas + drawdown, posisi live dengan rantai keputusan per candle (kenapa entry / tunggu / diblokir), peta riset (makalah → temuan → strategi), dan jejak audit.

### Versi GitHub Pages (tanpa server)
Lab juga ada di GitHub Pages: **https://osca123-cmd.github.io/tradingview-mcp/lab.html** (link "Strategy Lab →" di halaman utama). Di sana seluruh lab berjalan di browser kamu, tanpa server:
- **Demo** sama persis dengan versi server.
- **Paper**: candle nyata 1 jam dari **Gate.io** (emas lewat token XAUT/USDT sebagai proksi XAUUSD, Bitcoin BTC/USDT), eksekusi simulator dengan uang virtual. Pemantauan hanya jalan selama tab terbuka.
- **Live, kunci API broker/bursa, dan Telegram tidak tersedia**: kunci di browser mudah bocor, dan tab yang ditutup tidak bisa menjaga posisi nyata. Untuk itu pakai versi server di laptop.
- Agen sentimen abstain (situs berita menolak dibaca langsung dari browser).
- Strategi, penerapan, dan log audit disimpan di browser (localStorage); tombol "Hapus data lab" ada di tab Risiko & Koneksi.

Build: `node xauusd-web/build-pages.mjs` (menyalin `lib/lab/` dan menambahkan import map yang mengarahkan `node:fs`/`node:path`/`node:crypto` ke pengganti browser di `lib/lab/browser/`).

### Tiga mode
| Mode | Data | Eksekusi |
|---|---|---|
| **Demo** | pasar sintetis (regime-switching) | simulator, uang virtual. Strategi teratas tiap aset langsung dijalankan otomatis supaya alurnya langsung terlihat. |
| **Paper / Testnet** | candle H1 nyata (feed TradingView; BTC cadangan Binance) | **Binance Spot Testnet** dan/atau **OANDA Practice** bila kuncinya terhubung, selain itu simulator internal dengan harga nyata. Strategi harus kamu setujui dulu. |
| **Live** | candle H1 nyata | **Binance Spot** / **OANDA fxTrade**, uang nyata. Terkunci sampai: `LAB_ALLOW_LIVE=1` di server, kunci live terhubung, kill switch mati, dan kamu mengetik `LIVE` saat konfirmasi. |

Strategi hasil data demo tidak bisa diterapkan ke Paper/Live; jalankan lab di mode Paper dulu.

### Kontrol risiko (berlaku di semua mode, juga di backtest)
- **Risiko per trade 2%** dari ekuitas (bisa diturunkan, tidak bisa dinaikkan di atas 2%). Ukuran = ekuitas × risiko ÷ jarak stop (biaya ikut dihitung), dibatasi leverage aset.
- **Stop-loss / take-profit berbasis ATR(14)**, kelipatannya bagian dari strategi yang diuji. Di broker nyata SL/TP dipasang di sisi broker (OCO di Binance, `stopLossOnFill`/`takeProfitOnFill` di OANDA), jadi posisi tidak telanjang saat server restart.
- **Batas rugi harian:** setelah **6 trade rugi** dalam satu hari UTC (bisa diatur 6–20, minimal 6), atau rugi harian ≥ risiko × jumlah itu, tidak ada entry baru sampai besok.
- **Kill switch:** satu tombol menutup semua posisi lab, menghentikan semua penerapan, dan memblokir order baru sampai di-reset manual.
- Satu posisi per strategi, total risiko terbuka maks 3 × risiko per trade. BTC di Spot hanya long (sinyal short diabaikan).
- **Log audit** append-only dengan rantai hash SHA-256 (`.lab/audit.jsonl`); tombol "Verifikasi" mendeteksi baris yang diubah/dihapus.
- **Peringatan Telegram** untuk penerapan, order, SL/TP, batas harian, kill switch, dan error.

### Menghubungkan kunci API (tab "Risiko & Koneksi")
Kunci disimpan terenkripsi AES-256-GCM di server (`.lab/vault.json`); browser hanya melihat status "terhubung" + 4 karakter terakhir. Tombol **Tes** memeriksa koneksi dan saldo.
- **Binance Spot Testnet**: buat API key di testnet.binance.vision. **Binance Live**: API key dengan izin *Spot Trading* saja, **tanpa izin withdraw**, idealnya dibatasi IP server.
- **OANDA Practice / fxTrade**: personal access token + account ID (format `101-001-…`).
- **Telegram**: token bot dari @BotFather + chat ID kamu.

### Environment
| Variabel | Fungsi |
|---|---|
| `LAB_TOKEN` (atau `BOT_TOKEN`) | wajib kalau server bisa diakses dari luar (versi online); halaman meminta token ini. Tanpa token, lab mati di versi online. Lokal (127.0.0.1) tidak perlu. |
| `LAB_ALLOW_LIVE=1` | mengizinkan mode Live. Tanpa ini Live selalu terkunci. |
| `LAB_SECRET` | kunci enkripsi vault. Tanpa ini dibuat file `.lab/master.key` (mode 0600). |
| `LAB_DIR` | folder data lab (default `xauusd-web/.lab/`, tidak ikut git). |

### Batasan yang perlu kamu tahu
- Agen-agen di lab ini **berbasis aturan dan statistik** (bukan LLM): keputusannya deterministik dan bisa dijelaskan satu per satu. Pustaka riset berisi 15 makalah/buku klasik (momentum, trend following, mean reversion, rezim, sentimen, overfitting); kamu bisa menambah ringkasan makalah sendiri dan agen riset mengekstrak temuannya dengan kata kunci.
- Data mode Demo **sintetis**, hasil backtest-nya bukan bukti apa pun tentang pasar nyata. Sentimen demo memakai headline contoh; mode Paper/Live membaca RSS Google News (+ CoinDesk untuk BTC).
- Backtest memakai hingga 3000 candle H1 terakhir (±4 bulan BTC, ±6 bulan XAUUSD), dengan biaya spread/slippage/fee, fill di open candle berikutnya, dan stop menang bila SL & TP tersentuh di candle yang sama. Tetap saja hasil masa lalu bukan jaminan; mulai dari Paper/Testnet.
- Di hosting dengan disk sementara (mis. Render free), isi `.lab/` (vault, audit, penerapan) hilang saat restart: isi ulang kunci setelah restart. Penerapan Live yang dipulihkan setelah restart selalu dalam status *dijeda* sampai kamu lanjutkan.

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
- `server.js` — server HTTP + API (`/api/analyze`, `/api/desktop/*`, `/api/bot/*`, `/api/bridge/sync`), bind ke 127.0.0.1.
- `lib/tvfeed.js` — klien websocket feed TradingView.
- `lib/scanner.js` — rating teknikal TradingView.
- `lib/indicators.js`, `lib/smc.js`, `lib/engine.js` — indikator, primitive SMC, mesin analisa.
- `lib/regime.js` — deteksi kondisi market + playbook per kondisi.
- `lib/backtest.js`, `backtest.js` — backtest walk-forward (modul + CLI), juga dipakai `/api/backtest`.
- `lib/desktop.js` — jembatan ke TradingView Desktop (CDP).
- `lib/lab/` — Strategy Lab: `pipeline.js` (alur agen), `agents.js` (voting), `strategies.js`, `backtest.js`, `regime.js`, `research.js`, `sentiment.js`, `risk.js`, `brokers.js` (simulator, Binance, OANDA), `vault.js`, `audit.js`, `telegram.js`, `lab.js` (runtime + mode), `routes.js` (`/api/lab/*`).
- `public/` — UI (lightweight-charts + widget TradingView); `lab.html/js/css` untuk Strategy Lab.
