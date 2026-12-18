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
3. **Trading Saham Stockbit (`Virtual` / `Real` Account):**
   - Pengecekan status akun aktif & switch eksplisit, pengambilan live quote (`ARA`/`ARB`, tick BEI, Best Bid/Offer), portofolio kepemilikan, eksekusi order **Buy / Sell** (`LIMIT`, `HAKA`, `HAKI`) dengan validasi batas ARA/ARB, kecukupan saldo, serta proteksi anti-rugi (**BEP + fee**), fitur **Amend / Cancel** order aktif, dan sinkronisasi status order ke tabel MySQL `trade_orders` (mendukung mode **Dry Run** & **Live**).
4. **Frontend Monitor 4-Tab (React + Vite):**
   - Antarmuka web ringan dengan tabel angka `tabular-nums`, kontrol stream Orderbook live via `EventSource`, trigger & inspeksi Broker Summary, riwayat ringkasan sesi & snapshot Orderbook, serta panel Trading Stockbit.

```
Stockbit (WebSocket, Web App & Trade)
   │
   ▼ Puppeteer / Chrome Interaktif CDP (maks. 4 tab paralel)
Backend (Node.js + Express)
   ├──► EventEmitter (250 ms micro-throttle) ──► SSE (/api/stream/orderbook/live) ──► Frontend (React + Vite)
   └──► MySQL Pool (30s Staging Flush / Batch Broksum / Trade Orders) ──────────────► stock_capture_db
```

---

## 📂 Struktur Repositori

- **[`backend/`](./backend/README.md):**
  Layanan API, engine Puppeteer CDP, EventEmitter/SSE, MySQL connection pool, migrasi database, Windows Task Scheduler scripts, dan test suite (`node --test`).
- **[`frontend/`](./frontend/README.md):**
  Aplikasi web React 19 + Vite 8 dengan 4 tab utama (**Live Orderbook**, **Broker Summary**, **Riwayat & Ringkasan Orderbook**, **Trading Stockbit**) menggunakan Axios dan `EventSource` SSE.
- **`browser/`:**
  Image container Chromium interaktif + Xvfb + noVNC (`127.0.0.1:6080`) + Nginx CDP proxy (`:9222`) dengan profil persisten (`chrome_profile`).
- **`docker/`, [`docker-compose.yml`](./docker-compose.yml), & [`docker-compose.dev.yml`](./docker-compose.dev.yml):**
  Orkestrasi 4 service (`db`, `browser`, `backend`, `frontend`), skrip inisialisasi hak akses MySQL (`docker/mysql/99-grants.sh`), dan override mode hot-reload backend.

---

## ⚡ Quick Start (Full-Stack)

### 1. Menjalankan Backend
```powershell
cd backend
npm install
cp .env.example .env
npm run db:migrate

# 5. Buka Chrome interaktif & login ke Stockbit (biarkan Chrome tetap terbuka)
npm run login

# 6. Jalankan server pengembangan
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

---

## 🐳 Menjalankan via Docker Compose (Server Linux / VirtualBox VM / WSL2)

Stack Docker bersifat *self-contained* berbasis Linux (`db`, `browser`, `backend`, `frontend`) sehingga berjalan identik di **Server Native Linux**, **VM Oracle VirtualBox**, maupun **WSL2**.

### 1. Jalankan Seluruh Layanan
```bash
cp .env.example .env
# Edit .env untuk mengisi MYSQL_ROOT_PASSWORD dan DB_PASSWORD
docker compose up -d --build
```
- **Frontend Monitor:** `http://127.0.0.1:3000` *(default bind loopback `127.0.0.1`; pasang di belakang reverse proxy HTTPS + Auth pada VPS publik, atau ubah `FRONTEND_BIND_HOST=0.0.0.0` untuk akses LAN/VirtualBox)*
- **Backend API & SSE:** `http://127.0.0.1:5000/api` *(default bind loopback `127.0.0.1`)*
- **MySQL Host Port:** `127.0.0.1:3307` (dipetakan ke `3306` di container agar tidak bentrok dengan MySQL/Laragon lokal)
- **Browser Interaktif (noVNC):** `http://127.0.0.1:6080`
  - *VPS Linux publik:* biarkan `NOVNC_BIND_HOST=127.0.0.1` lalu buka melalui SSH tunnel `ssh -L 6080:127.0.0.1:6080 user@server`.
  - *VirtualBox VM (akses dari host):* gunakan port forwarding VirtualBox ke `6080` atau set `NOVNC_BIND_HOST=0.0.0.0` (disarankan mengisi `VNC_PASSWORD`).

### 2. Login Stockbit di Container Browser
1. Buka `http://localhost:6080` di browser Anda untuk melihat jendela Chromium container (otomatis membuka `https://stockbit.com`), atau jalankan:
   ```bash
   docker compose exec backend npm run login
   ```
2. Login ke akun Stockbit Anda (termasuk OTP/2FA jika diminta). Profil Chromium disimpan permanen di volume `chrome_profile`.

### 3. Menjalankan Script Backend & Mode Hot-Reload
```bash
# Jalankan unit & feature test di dalam container
docker compose exec backend npm test

# Backup, migrasi, & reset database
docker compose exec backend npm run db:backup
docker compose exec backend npm run db:migrate
docker compose exec backend npm run db:fresh

# Jalankan runner capture & streaming
docker compose exec backend npm run stream:orderbook
docker compose exec backend npm run capture:orderbook
docker compose exec backend npm run capture:broksum

# Mode development hot-reload backend (watch src/)
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d
```

---

## 🧪 Verifikasi & Pengujian
```powershell
# Unit & Feature test backend (152 test / 45 suite; pastikan MySQL aktif untuk test integrasi DB)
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
| Reset Bersih DB | `npm run db:fresh` | Backup SQL otomatis lalu `DROP` & migrasi ulang database (tambahkan `-- --no-backup` untuk lewati backup) |
| Streaming & Snapshot | `npm run stream:orderbook` / `npm run capture:orderbook` | Streaming Orderbook CDP WebSocket atau snapshot *on-demand* |
| Broker Summary | `npm run capture:broksum` | Capture Broker Summary harian/historis (opsi: `-- --start=YYYY-MM-DD --end=YYYY-MM-DD --symbols=BBCA,BBRI`) |
| Pengujian | `npm test` | Menjalankan seluruh 152 unit & feature test (45 suite) backend |

### Frontend (`cd frontend`)

| Script | Perintah | Fungsi |
|---|---|---|
| Server Dev / Preview | `npm run dev` / `npm run preview` | Menjalankan Vite dev server (`localhost:5173`) atau preview hasil build |
| Lint & Build | `npm run lint` / `npm run build` | Pemeriksaan ESLint dan kompilasi bundle produksi |

---

## 📖 Dokumentasi Lengkap

- 👉 **[Dokumentasi Backend (`backend/README.md`)](./backend/README.md)** — Daftar script siap pakai, konfigurasi `.env` & dinamis (`src/config/captureConfig.js`), skema database, autentikasi Chrome web interaktif, spesifikasi REST API & SSE, Windows Task Scheduler, dan pengujian.
- 👉 **[Dokumentasi Frontend (`frontend/README.md`)](./frontend/README.md)** — Konfigurasi `VITE_API_BASE_URL`, arsitektur SSE `EventSource`, dan panduan 4 tab monitoring & trading.
