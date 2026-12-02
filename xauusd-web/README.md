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
- `server.js` — server HTTP + API (`/api/analyze`, `/api/desktop/*`), bind ke 127.0.0.1.
- `lib/tvfeed.js` — klien websocket feed TradingView.
- `lib/scanner.js` — rating teknikal TradingView.
- `lib/indicators.js`, `lib/smc.js`, `lib/engine.js` — indikator, primitive SMC, mesin analisa.
- `lib/regime.js` — deteksi kondisi market + playbook per kondisi.
- `lib/backtest.js`, `backtest.js` — backtest walk-forward (modul + CLI), juga dipakai `/api/backtest`.
- `lib/desktop.js` — jembatan ke TradingView Desktop (CDP).
- `public/` — UI (lightweight-charts + widget TradingView).
