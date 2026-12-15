# 📊 Stock Capture App

Monorepo full-stack untuk otomatisasi pengambilan data (*scraping*), streaming real-time, penyimpanan MySQL, dan pemantauan pasar modal Indonesia (BEI) dari **Stockbit**.

---

## ✨ Ringkasan Arsitektur

1. **Streaming Real-Time Orderbook (Mode 2 — CDP WebSocket + SSE):**
   - Menangkap antrean Bid/Offer 10 level via **Chrome DevTools Protocol (CDP) WebSocket** (`Network.webSocketFrameReceived`) dengan dukungan DOM reader fallback (maks. 4 tab paralel selama jam bursa `09:55–17:16 WITA`).
   - **Push Latensi Minimal (SSE):** Pembaruan `latestOrderbookMap` dipancarkan instan via `EventEmitter` dengan *micro-throttle* `250 ms` ke endpoint `GET /api/stream/orderbook/live` sehingga frontend langsung menampilkan tick tanpa menunggu siklus simpan database.
   - **Staging & ETL Ringkasan Sesi:** Buffer snapshot di-flush setiap `30 detik` ke `stg_orderbook_entries`, lalu diagregasi ke `orderbook_session_summaries` + `TRUNCATE` staging saat finalisasi.
2. **Capture Broker Summary Harian & Historis (Mode 1):**
   - Ekstraksi batch rekapitulasi broker (Buyer, Seller, & Net) untuk tanggal harian maupun rentang tanggal historis (`startDate`–`endDate`, otomatis melewati akhir pekan/hari libur) secara paralel ke MySQL.
3. **Frontend Monitor 3-Tab (React + Vite):**
   - Antarmuka web ringan dengan tabel angka `tabular-nums`, kontrol stream Orderbook live via `EventSource`, trigger & inspeksi Broker Summary, serta riwayat ringkasan sesi & snapshot Orderbook.

```
Stockbit (WebSocket & API)
   │
   ▼ Puppeteer / CDP (maks. 4 tab paralel)
Backend (Node.js + Express)
   ├──► EventEmitter (250 ms micro-throttle) ──► SSE (/api/stream/orderbook/live) ──► Frontend (React + Vite)
   └──► MySQL Pool (30s Staging Flush / Batch Broksum) ──► stock_capture_db
```

---

## 📂 Struktur Repositori

- **[`backend/`](./backend/README.md):**
  Layanan API, engine Puppeteer CDP, EventEmitter/SSE, MySQL connection pool, migrasi database, Windows Task Scheduler scripts, dan test suite (`node --test`).
- **[`frontend/`](./frontend/README.md):**
  Aplikasi web React 19 + Vite 8 dengan 3 tab utama (**Live Orderbook**, **Broker Summary**, **Riwayat & Ringkasan Orderbook**) menggunakan Axios dan `EventSource` SSE.

---

## ⚡ Quick Start (Full-Stack)

### 1. Menjalankan Backend
```powershell
cd backend
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```
Server API & SSE berjalan di `http://localhost:5000`.

### 2. Menjalankan Frontend
```powershell
cd frontend
npm install
cp .env.example .env
npm run dev
```
Dashboard monitoring berjalan di `http://localhost:5173`.

### 3. Verifikasi & Pengujian
```powershell
# Unit & Feature test backend (109 tests; pastikan MySQL aktif untuk 3 test integrasi DB)
cd backend
npm test

# Lint & Production Build frontend
cd ../frontend
npm run lint
npm run build
```

---

## 📦 Daftar Script Siap Pakai (`package.json`)

### Backend (`cd backend`)

| Script | Perintah | Fungsi |
|---|---|---|
| Server Produksi / Dev | `npm start` / `npm run dev` | Menjalankan server REST API & SSE Express (`--watch` pada `dev`) |
| Autentikasi | `npm run login` | Membuka Google Chrome web interaktif (profil persisten) ke halaman login Stockbit |
| Migrasi & Backup DB | `npm run db:migrate` / `npm run db:backup` | Membuat/memigrasi skema tabel atau ekspor SQL dump ke `database/backups/` |
| Reset Bersih DB | `npm run db:fresh` | Backup SQL otomatis lalu `DROP` & migrasi ulang database (tambahkan `-- --skip-backup` untuk lewati backup) |
| Streaming & Snapshot | `npm run stream:orderbook` / `npm run capture:orderbook` | Streaming Orderbook CDP WebSocket atau snapshot *on-demand* |
| Broker Summary | `npm run capture:broksum` | Capture Broker Summary harian/historis (opsi: `-- --start=YYYY-MM-DD --end=YYYY-MM-DD --symbols=BBCA,BBRI`) |
| Pengujian | `npm test` | Menjalankan seluruh 109 unit & feature test backend |

### Frontend (`cd frontend`)

| Script | Perintah | Fungsi |
|---|---|---|
| Server Dev / Preview | `npm run dev` / `npm run preview` | Menjalankan Vite dev server (`localhost:5173`) atau preview hasil build |
| Lint & Build | `npm run lint` / `npm run build` | Pemeriksaan ESLint dan kompilasi bundle produksi |

---

## 📖 Dokumentasi Lengkap

- 👉 **[Dokumentasi Backend (`backend/README.md`)](./backend/README.md)** — Daftar script siap pakai, konfigurasi `.env` & dinamis (`src/config/captureConfig.js`), skema database, autentikasi Chrome web interaktif, spesifikasi REST API & SSE, Windows Task Scheduler, dan pengujian.
- 👉 **[Dokumentasi Frontend (`frontend/README.md`)](./frontend/README.md)** — Konfigurasi `VITE_API_BASE_URL`, arsitektur SSE `EventSource`, dan panduan 3 tab monitoring.
