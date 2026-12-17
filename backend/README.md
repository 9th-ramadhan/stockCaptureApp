# 📈 Stockbit Data Capture Backend

Backend service berbasis **Node.js**, **Express.js (ES Modules)**, **Puppeteer**, **Chrome DevTools Protocol (CDP)**, **Server-Sent Events (SSE)**, dan **MySQL (`mysql2/promise`)** yang dirancang untuk:
1. **Streaming Real-Time Orderbook (Mode 2):** Menangkap antrean Bid/Offer (level 1–10) secara real-time via WebSocket CDP selama jam bursa BEI (`09:55–17:16 WITA`):
   - **Push Instan via SSE (`GET /api/stream/orderbook/live`):** Setiap pembaruan `latestOrderbookMap` dipancarkan melalui `EventEmitter` (`orderbookEvents`) dengan *micro-throttle* `250 ms` per emiten (`stream.liveEmitThrottleMs` di `src/config/captureConfig.js`) agar tampilan frontend tampil seketika tanpa menunggu siklus simpan database.
   - **Staging Flush & ETL Ringkasan Sesi:** Menyimpan sampling per `30 detik` ke tabel staging `stg_orderbook_entries`, lalu diagregasi ke `orderbook_session_summaries` + `TRUNCATE` staging secara aman melalui finalisasi ETL.
   - **Mekanisme Fallback Otomatis:** Apabila runner `stream:orderbook` dijalankan di luar jam operasional (malam hari atau akhir pekan), sistem otomatis mendeteksi status `isPastClosingTime()` dan beralih menjalankan **capture snapshot Orderbook terakhir** lalu menyimpannya ke database dengan status sesi `AFTER_HOURS`.
2. **Capture Broker Summary Harian & Historis (Mode 1):** Ekstraksi batch rekapitulasi data broker transaksi harian maupun rentang tanggal (`startDate` & `endDate`, otomatis melewati akhir pekan/libur bursa) dengan deduplikasi otomatis per tanggal transaksi.
3. **Trading Saham Stockbit (`Virtual` / `Real` Account):** Pengecekan status akun & switch eksplisit, pengambilan live quote (`/symbol/:symbol`), pembacaan portofolio & daftar order, eksekusi order **Buy / Sell** (`LIMIT`, `HAKA`, `HAKI`) dengan validasi ARA/ARB, saldo, & proteksi anti-rugi (**BEP + fee**), serta **Amend / Cancel** order dan sinkronisasi ke tabel MySQL `trade_orders`.

---

## 📑 Daftar Isi

- [Fitur Utama](#-fitur-utama)
- [Arsitektur Sistem Terpisah (Dual Engine)](#-arsitektur-sistem-terpisah-dual-engine)
- [Struktur Folder](#-struktur-folder)
- [Prasyarat Sistem](#-prasyarat-sistem)
- [Instalasi & Migrasi Database](#-instalasi--migrasi-database)
- [Script Siap Pakai (package.json)](#-script-siap-pakai-packagejson)
- [Konfigurasi Environment (.env)](#-konfigurasi-environment-env)
- [Konfigurasi Dinamis (src/config/captureConfig.js)](#-konfigurasi-dinamis-srcconfigcaptureconfigjs)
- [Skema Database & Relasi](#-skema-database--relasi)
- [Manajemen Sesi & Autentikasi Stockbit](#-manajemen-sesi--autentikasi-stockbit-chrome-web-interaktif)
- [Dokumentasi REST API & SSE](#-dokumentasi-rest-api--sse)
- [Jadwal Otomasi & Windows Task Scheduler](#-jadwal-otomasi--windows-task-scheduler)
- [Strategi CDP WebSocket, SSE Push, Worker Pool & Throttling 30 Detik](#-strategi-cdp-websocket-sse-push-worker-pool--throttling-30-detik)
- [Pengujian Otomatis (Testing)](#-pengujian-otomatis-testing)
- [Troubleshooting & Solusi Error](#-troubleshooting--solusi-error)

---

## 🌟 Fitur Utama

1. **Streaming Real-Time Orderbook via Chrome DevTools Protocol (CDP) + Live SSE Push:**
   - Mendengarkan event jaringan `Network.webSocketFrameReceived` langsung dari aliran WebSocket Stockbit (maks. 4 tab paralel).
   - Dilengkapi **parser adaptif** (JSON/Socket.io text frames) serta **DOM reader fallback aktif** agar seluruh level antrean (1–10) selalu tersinkronisasi presisi di memori (`latestOrderbookMap`).
   - **Live SSE Push (`orderbookEvents`):** `EventEmitter` dengan *leading + trailing micro-throttle* `250 ms` (`stream.liveEmitThrottleMs`) memancarkan event `snapshot`, `orderbook_update`, `flush_complete`, dan `stream_status` secara langsung ke frontend via `GET /api/stream/orderbook/live`.
   - **Throttling 30 Detik & Staging ETL:** Timer otomatis melakukan flushing bulk insert ke `stg_orderbook_entries` ketika `isDirty = true`, lalu dapat difinalisasi ke `orderbook_session_summaries` (+ `TRUNCATE` staging aman di luar transaksi).
2. **Batch Capture Broker Summary Harian & Historis (Broksum):**
   - Mendukung capture harian maupun rentang tanggal historis (`startDate` & `endDate`) dengan melewati hari libur/akhir pekan secara otomatis.
   - Melewati parsing DOM Orderbook untuk kecepatan ekstraksi maksimal menggunakan *Reusable Tab Worker Pool* paralel (maks. 4 tab).
   - Menghitung akumulasi dan distribusi bersih (`net_lot` dan `net_value`) langsung via MySQL Stored Generated Columns.
   - Deduplikasi otomatis (menghapus data lama pada `stock_code` dan `trade_date` yang sama sebelum insert).
3. **Pencatatan Sesi Bursa Otomatis (`market_session`):**
   - Otomatis mengklasifikasikan waktu pengambilan data ke dalam sesi perdagangan BEI zona waktu WITA (`Asia/Makassar`):
     - `SESSION_1` (Senin–Kamis 10:00–13:00 / Jumat 10:00–12:30 WITA)
     - `SESSION_2` (Senin–Kamis 14:30–17:00 / Jumat 15:00–17:00 WITA)
     - `POST_CLOSING` (17:00–17:15 WITA)
     - `AFTER_HOURS` (Di luar jam bursa & akhir pekan)
4. **Hybrid Execution (Runner Otomatis):**
   - Baik `runOrderbookStream.js` maupun `runDailyBroksum.js` otomatis mendeteksi apakah server Express sedang aktif:
     - Jika Express aktif: memanggil API REST.
     - Jika Express offline: terhubung ke Chrome interaktif & database pool secara mandiri.
5. **Manajemen Jam Bursa & Graceful Shutdown:**
   - Runner streaming otomatis berhenti saat jam bursa berakhir (`> 17:15 WITA`) dan memfinalisasi staging.
   - Menerima sinyal `SIGINT`/`SIGTERM` untuk memutus koneksi browser, melepaskan timer, dan menyimpan sisa buffer secara bersih.
6. **Trading Saham & Sinkronisasi Order (`stockbitTradeService.js`):**
   - Mendukung akun `VIRTUAL` dan `REAL` dengan guard `expectedAccountType`, validasi fraksi harga BEI, batas `ARA`/`ARB`, kecukupan saldo beli (+ fee), proteksi jual anti-rugi (`preventLoss`), mode harga `LIMIT`/`HAKA`/`HAKI`, simulasi `dryRun`, serta sinkronisasi idempoten status order ke `trade_orders`.

---

## 🏗 Arsitektur Sistem Terpisah (Dual Engine)

```
                              ┌─────────────────────────────────────────────────────────┐
                              │                 Windows Task Scheduler                  │
                              └────────────┬───────────────────────────────┬────────────┘
                                           │                               │
                 (Setiap hari kerja 09:55 WITA)           (Setiap hari kerja 17:25 WITA)
                                           ▼                               ▼
                       ┌───────────────────────────────┐ ┌───────────────────────────────┐
                       │  runOrderbookStream.js        │ │  runDailyBroksum.js           │
                       │  (run_orderbook_stream.bat)   │ │  (run_broksum_task.bat)       │
                       └───────────────┬───────────────┘ └───────────────┬───────────────┘
                                       │                                 │
                   ┌───────────────────┴───────────────────┐             │
                   ▼                                       ▼             ▼
       [CDP WebSocket Listener]                [DOM Reader Fallback]     │ [Scrape Broksum Card]
                   │                                       │             │
                   └───────────────────┬───────────────────┘             │
                                       ▼                                 │
                       ┌───────────────────────────────┐                 │
                       │   In-Memory State Map         │                 │
                       │   (latestOrderbookMap)        │                 │
                       └───┬───────────────────────┬───┘                 │
                           │                       │                     │
      (Instan, ~250ms)     │                       │ (Interval 30s)      │
                           ▼                       ▼                     ▼
             ┌──────────────────────────┐ ┌─────────────────────┐ ┌─────────────────────┐
             │ orderbookEvents (SSE)    │ │ saveOrderbookTo     │ │ saveStockCapture    │
             │ GET /stream/orderbook/   │ │ Staging             │ │ (BROKSUM)           │
             │ live                     │ │ (stg_orderbook_     │ └──────────┬──────────┘
             └─────────────┬────────────┘ │ entries)            │            │
                           │              └──────────┬──────────┘            │
                           ▼                         │ (ETL Finalize)        │
             ┌──────────────────────────┐            ▼                       │
             │ Frontend (React + Vite)  │ ┌─────────────────────┐            │
             │ EventSource Live UI      │ │ orderbook_session_  │            │
             └──────────────────────────┘ │ summaries + TRUNCATE│            │
                                          └──────────┬──────────┘            │
                                                     └───────────┬───────────┘
                                                                 ▼
                                                ┌─────────────────────────────────┐
                                                │         MySQL Database          │
                                                │        (stock_capture_db)       │
                                                └─────────────────────────────────┘
```

---

## 📁 Struktur Folder

```
backend/
├── database/
│   ├── 02_alter_realtime_support.sql    # Migrasi incremental (market_session & index)
│   ├── 03_staging_and_summary.sql       # Migrasi tabel staging Orderbook & ringkasan sesi
│   ├── 04_trade_orders.sql              # Migrasi tabel log riwayat order beli/jual saham
│   ├── 05_trade_order_sync.sql          # Migrasi kolom sinkronisasi status order (`lot_done`, `fee`, `synced_at`)
│   ├── backup.js                        # Backup SQL dump via mysqldump (`npm run db:backup`)
│   ├── fresh.js                         # Backup SQL + DROP + migrate ulang (`npm run db:fresh`)
│   ├── migrate.js                       # Runner migrasi otomatis
│   └── schema.sql                       # Skema dasar DDL lengkap
├── logs/
│   ├── orderbook_stream.log             # Log aktivitas streaming real-time
│   ├── daily_broksum.log                # Log aktivitas capture broker summary
│   ├── daily_capture.log                # Log aktivitas capture gabungan
│   └── task_scheduler.log               # Log umum Windows Task Scheduler
├── src/
│   ├── config/
│   │   ├── captureConfig.js             # Konfigurasi dinamis capture, streaming SSE, dan debug
│   │   └── db.js                        # MySQL connection pool
│   ├── controllers/
│   │   ├── healthController.js          # Handler /api/health dan /api/db-check
│   │   ├── stockController.js           # Handler REST API & SSE (/stream/orderbook/live)
│   │   └── tradeController.js           # Handler REST API jual/beli saham & status akun Stockbit
│   ├── middlewares/
│   │   └── errorHandler.js              # Centralized error & 404 handler (auto-detect 401)
│   ├── models/
│   │   ├── stockModel.js                # Bulk insert transaksional, staging ETL & query sesi
│   │   └── tradeModel.js                # Pencatatan & query riwayat transaksi (`trade_orders`)
│   ├── routes/
│   │   ├── healthRoutes.js              # Definisi rute health & db-check
│   │   ├── stockRoutes.js               # Definisi rute streaming, capture, sessions, & auth
│   │   └── tradeRoutes.js               # Definisi rute trading saham & portofolio Stockbit
│   ├── scripts/
│   │   ├── openInteractiveLogin.js      # Helper membuka Chrome interaktif untuk login Stockbit
│   │   ├── runnerHelper.js              # Helper jam trading, argumen CLI & ringkasan batch
│   │   ├── runOrderbookStream.js        # Runner penjadwalan Orderbook stream (09:55 WITA)
│   │   ├── runOrderbookSnapshot.js      # Runner snapshot Orderbook on-demand
│   │   ├── runDailyBroksum.js           # Runner penjadwalan Broker Summary (17:25 WITA)
│   │   └── runDailyCapture.js           # Runner gabungan legacy
│   ├── services/
│   │   ├── puppeteerService.js          # Facade arsitektural (re-export seluruh sub-service)
│   │   ├── browserService.js            # Koneksi Chrome interaktif (CDP) & worker pool paralel
│   │   ├── authSessionService.js        # Peluncuran Chrome interaktif, OTP/auth guard & sesi Stockbit
│   │   ├── orderbookStreamService.js    # CDP WebSocket, orderbookEvents (SSE) & flush 30s
│   │   ├── orderbookScraperService.js   # Scraper snapshot Orderbook & daftar Watchlist
│   │   ├── brokerSummaryScraperService.js # Scraper Broker Summary harian & rentang historis
│   │   └── stockbitTradeService.js      # Service jual/beli saham, status akun & portofolio Stockbit
│   ├── utils/
│   │   ├── formatters.js                # Parser angka singkatan, tanggal & validator SQL date
│   │   ├── marketScheduleHelper.js      # Penentu sesi bursa BEI & kalender hari bursa WITA
│   │   └── stockbitProtoDecoder.js      # Dekoder frame WebSocket biner Protobuf Stockbit
│   └── server.js                        # HTTP server Express + CORS frontend
├── tests/
│   ├── Feature/                         # Feature test API Express, error handler & SSE
│   └── Unit/                            # Unit test parser, schedule, auth, worker pool & events
├── .dockerignore                      # Pengecualian build context Docker backend
├── .env.example                         # Template konfigurasi environment
├── Dockerfile                           # Image produksi Node.js 26.13.1 + mysql/mysqldump client
├── package.json                         # Dependensi dan npm scripts
├── run_orderbook_stream.bat             # Wrapper batch Orderbook Task Scheduler
├── run_broksum_task.bat                 # Wrapper batch Broker Summary Task Scheduler
└── run_capture_task.bat                 # Wrapper batch capture gabungan
```

---

## 💻 Prasyarat Sistem

- **Node.js**: Versi `18.x`, `20.x`, `22.x`, atau `26.x+` *(image Docker backend menggunakan `26.13.1`)*
- **Database**: MySQL Server 8.0+ atau MariaDB 10.4+
- **Browser**: Google Chrome atau browser Chromium asli sistem
- **OS**: Windows 10/11 (mendukung batch Task Scheduler) / Linux / macOS

---

## 🚀 Instalasi & Migrasi Database

```powershell
# 1. Pindah ke direktori backend
cd d:\UserData\user\Code\stockCaptureApp\backend

# 2. Install dependensi
npm install

# 3. Buat file .env dari template
cp .env.example .env

# 4. Jalankan migrasi database
npm run db:migrate

# (Opsional) Backup SQL dump & reset database bersih seperti migrate:fresh (untuk demo)
npm run db:backup        # Simpan SQL dump ke database/backups/
npm run db:fresh         # Otomatis backup SQL dump dulu, lalu DROP & migrate ulang

# 5. Buka Chrome web interaktif & login Stockbit (biarkan Chrome tetap terbuka)
npm run login

# 6. Jalankan server pengembangan
npm run dev
```

> [!TIP]
> File backup SQL disimpan di `backend/database/backups/` (diabaikan oleh Git). Untuk memulihkan hasil backup:
> `mysql -h localhost -u root stock_capture_db < "database/backups/<nama_file>.sql"`

---

## 📦 Script Siap Pakai (`package.json`)

Seluruh perintah operasional di bawah ini dijalankan dari direktori `backend/`:

### Ringkasan Daftar Script

| Script | Perintah | Fungsi Utama |
|---|---|---|
| `start` | `npm start` | Menjalankan server API & SSE Express dalam mode produksi/reguler |
| `dev` | `npm run dev` | Menjalankan server Express dengan `--watch` (auto-reload saat kode diubah) |
| `login` | `npm run login` | Meluncurkan Chrome web interaktif (profil persisten) ke halaman login Stockbit |
| `db:migrate` | `npm run db:migrate` | Membuat database `stock_capture_db` (jika belum ada) dan menjalankan migrasi bertahap |
| `db:backup` | `npm run db:backup` | Mengekspor seluruh isi database ke berkas `.sql` di `database/backups/` via `mysqldump` |
| `db:fresh` | `npm run db:fresh` | Backup SQL otomatis (opsional lewati dengan `--no-backup`), lalu `DROP` & migrasi ulang |
| `stream:orderbook` | `npm run stream:orderbook` | Menjalankan streaming real-time Orderbook (otomatis fallback snapshot jika di luar jam bursa) |
| `capture:orderbook` | `npm run capture:orderbook` | Mengambil snapshot Orderbook terakhir secara paralel (*on-demand*) untuk watchlist |
| `capture:broksum` | `npm run capture:broksum` | Mengambil rekap Broker Summary harian atau rentang tanggal historis secara paralel |
| `test` | `npm test` | Menjalankan seluruh unit test dan feature test (`node --test tests/**/*.test.js`) |

### Contoh Penggunaan Siap Pakai (PowerShell)

```powershell
cd d:\UserData\user\Code\stockCaptureApp\backend

# 1. Server Backend & Pengembangan
npm start                        # Jalankan server HTTP + SSE reguler
npm run dev                      # Jalankan server dengan hot-reload (node --watch)

# 2. Autentikasi & Pemeliharaan Database
npm run login                    # Buka Chrome web interaktif untuk login Stockbit (profil persisten)
npm run db:migrate               # Jalankan migrasi skema & tabel staging/summary
npm run db:backup                # Backup database menjadi file SQL dump
npm run db:fresh                 # Backup otomatis lalu reset bersih database (untuk demo)
npm run db:fresh -- --no-backup  # Reset bersih database tanpa membuat backup baru

# 3. Capture & Streaming Data Stockbit
npm run stream:orderbook         # Mulai real-time streaming Orderbook (Mode 2)
npm run capture:orderbook        # Ambil snapshot Orderbook terakhir secara on-demand
npm run capture:broksum          # Ambil Broker Summary hari ini untuk seluruh watchlist

# Filter tanggal & emiten tertentu pada capture Broker Summary:
npm run capture:broksum -- --start=2026-11-24 --end=2026-11-28 --symbols=BBCA,BBRI

# 4. Pengujian Otomatis
npm test                         # Jalankan seluruh 109 unit & feature test
```

> [!NOTE]
> Runner `stream:orderbook`, `capture:orderbook`, dan `capture:broksum` bekerja secara **hybrid**: jika server Express sedang berjalan (`npm run dev` / `npm start`), skrip otomatis memanggil REST API server; jika server tidak aktif, skrip mengeksekusi Puppeteer dan pool database secara mandiri.

---

## ⚙️ Konfigurasi Environment (`.env`)

File `.env` hanya menyimpan parameter infrastruktur, kredensial database, autentikasi sesi, CORS, dan jalur lokal mesin.

| Variabel | Tipe | Default | Keterangan |
|---|---|---|---|
| `PORT` | Number | `5000` | Port listen server Express |
| `DB_HOST` | String | `localhost` | Host MySQL |
| `DB_PORT` | Number | `3306` | Port MySQL |
| `DB_USER` | String | `root` | Username MySQL |
| `DB_PASSWORD` | String | `""` | Password database |
| `DB_NAME` | String | `stock_capture_db` | Nama database |
| `CHROME_BROWSER_URL` | String | `http://127.0.0.1:9222` | URL Chrome Remote Debugging untuk terhubung ke jendela Chrome web interaktif |
| `CHROME_USER_DATA_DIR` | String | `C:\ChromeStockbitProfile` | Direktori profil persisten Chrome yang menyimpan sesi login Stockbit |
| `CORS_ORIGINS` | String | `http://localhost:5173,http://127.0.0.1:5173` | Daftar origin frontend yang diizinkan oleh middleware CORS (dipisahkan koma) |
| `CHROME_BIN` | String | `""` | Opsional: jalur executable Google Chrome kustom jika tidak terdeteksi otomatis |

---

## 🎛 Konfigurasi Dinamis (`src/config/captureConfig.js`)

Pengaturan operasional *worker pool*, interval *streaming* Orderbook, *throttling* SSE, dan flag diagnostik dikelola terpusat di [captureConfig.js](file:///d:/UserData/user/Code/stockCaptureApp/backend/src/config/captureConfig.js) agar lebih terstruktur dan mudah disesuaikan tanpa mengubah `.env`.

| Key Konfigurasi | Tipe | Default | Keterangan |
|---|---|---|---|
| `capture.maxConcurrentTabs` | Number | `2` | Batas maksimal tab worker paralel (diklamp `1–4`) untuk capture statis (`BROKSUM` & `ORDERBOOK`) |
| `capture.staggerRangeMs` | Array | `[500, 1000]` | Jeda bertahap antar-tab saat startup paralel `[minMs, maxMs]` untuk menghindari lonjakan request |
| `capture.blockedResourceTypes` | Array | `['image', 'font', 'media']` | Tipe resource browser yang diblokir selama scraping demi efisiensi RAM & bandwidth |
| `stream.maxStreamSymbols` | Number | `4` | Batas maksimal emiten yang di-stream bersamaan (diklamp `1–4`, independen dari `capture.maxConcurrentTabs`) |
| `stream.intervalMs` | Number | `30000` | Interval sampling & bulk insert ke tabel staging `stg_orderbook_entries` (30 detik) |
| `stream.liveEmitThrottleMs` | Number | `250` | Micro-throttle push event SSE `orderbook_update` per emiten (ms) |
| `stream.liveDomPollMs` | Number | `750` | Interval pembacaan cepat DOM tab Puppeteer (*Live DOM Observer*) sebagai cadangan (`0` = nonaktif, minimal `250` ms) |
| `stream.sseHeartbeatMs` | Number | `25000` | Interval pengiriman komentar `: heartbeat` pada koneksi SSE `GET /api/stream/orderbook/live` |
| `stream.settleDelayMs` | Number | `1200` | Waktu tunggu awal setelah tab stream dibuka sebelum flush pertama dijalankan (ms) |
| `debug.ws` | Boolean | `false` | Set `true` untuk mencetak sampel frame mentah WebSocket & diagnostik DOM sync ke konsol |

---

## 🗄 Skema Database & Relasi

### 1. `capture_sessions`
```sql
CREATE TABLE capture_sessions (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    stock_code VARCHAR(10) NOT NULL,
    capture_type ENUM('ORDERBOOK', 'BROKSUM', 'BOTH') NOT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL DEFAULT 'AFTER_HOURS',
    last_price INT UNSIGNED DEFAULT NULL,
    price_change_pct DECIMAL(6, 2) DEFAULT NULL,
    captured_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_stock_time (stock_code, captured_at),
    INDEX idx_market_session (market_session, captured_at)
);
```

### 2. `orderbook_entries`
Menyimpan antrean bid & offer per level (1–10).
```sql
CREATE TABLE orderbook_entries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    session_id BIGINT UNSIGNED NOT NULL,
    stock_code VARCHAR(10) NOT NULL,
    level_order TINYINT UNSIGNED NOT NULL COMMENT '1 = Best Bid / Offer',
    bid_freq INT UNSIGNED DEFAULT 0,
    bid_lot BIGINT UNSIGNED DEFAULT 0,
    bid_price INT UNSIGNED DEFAULT NULL,
    offer_price INT UNSIGNED DEFAULT NULL,
    offer_lot BIGINT UNSIGNED DEFAULT 0,
    offer_freq INT UNSIGNED DEFAULT 0,
    captured_at DATETIME NOT NULL,
    FOREIGN KEY (session_id) REFERENCES capture_sessions(id) ON DELETE CASCADE,
    INDEX idx_ob_stock_time (stock_code, captured_at)
);
```

### 3. `broker_summaries`
Menyimpan rekapitulasi data broker transaksi harian dengan kalkulasi net otomatis.
```sql
CREATE TABLE broker_summaries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    session_id BIGINT UNSIGNED NOT NULL,
    stock_code VARCHAR(10) NOT NULL,
    trade_date DATE NOT NULL,
    broker_code VARCHAR(5) NOT NULL,
    broker_category ENUM('LOCAL', 'FOREIGN', 'GOVERNMENT', 'UNKNOWN') DEFAULT 'UNKNOWN',
    buy_lot BIGINT UNSIGNED DEFAULT 0,
    buy_value DECIMAL(18, 2) DEFAULT 0.00,
    avg_buy_price DECIMAL(10, 2) DEFAULT 0.00,
    sell_lot BIGINT UNSIGNED DEFAULT 0,
    sell_value DECIMAL(18, 2) DEFAULT 0.00,
    avg_sell_price DECIMAL(10, 2) DEFAULT 0.00,
    is_daily_final TINYINT(1) NOT NULL DEFAULT 1,
    net_lot BIGINT GENERATED ALWAYS AS (CAST(buy_lot AS SIGNED) - CAST(sell_lot AS SIGNED)) STORED,
    net_value DECIMAL(18, 2) GENERATED ALWAYS AS (buy_value - sell_value) STORED,
    captured_at DATETIME NOT NULL,
    FOREIGN KEY (session_id) REFERENCES capture_sessions(id) ON DELETE CASCADE,
    INDEX idx_bs_stock_date (stock_code, trade_date),
    INDEX idx_bs_broker (broker_code, trade_date),
    INDEX idx_bs_stock_date_broker (stock_code, trade_date, broker_code)
);
```

### 4. `stg_orderbook_entries` (Staging Streaming Real-Time)
Tabel *flat/denormalized* **tanpa Foreign Key** ke `capture_sessions` untuk menampung flush streaming 30 detik agar aman di-`TRUNCATE` setelah ETL finalisasi.
```sql
CREATE TABLE stg_orderbook_entries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    stock_code VARCHAR(10) NOT NULL,
    trade_date DATE NOT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL,
    last_price INT UNSIGNED DEFAULT NULL,
    price_change_pct DECIMAL(6, 2) DEFAULT NULL,
    level_order TINYINT UNSIGNED NOT NULL,
    bid_freq INT UNSIGNED DEFAULT 0,
    bid_lot BIGINT UNSIGNED DEFAULT 0,
    bid_price INT UNSIGNED DEFAULT NULL,
    offer_price INT UNSIGNED DEFAULT NULL,
    offer_lot BIGINT UNSIGNED DEFAULT 0,
    offer_freq INT UNSIGNED DEFAULT 0,
    captured_at DATETIME NOT NULL,
    INDEX idx_stg_agg (stock_code, trade_date, market_session, captured_at)
);
```

### 5. `orderbook_session_summaries` (Tabel Permanen Agregasi Sesi)
Menyimpan ringkasan OHLC, rata-rata spread, rata-rata total lot bid/offer, rasio bid/offer, dan jumlah snapshot per `(stock_code, trade_date, market_session)`.
```sql
CREATE TABLE orderbook_session_summaries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    stock_code VARCHAR(10) NOT NULL,
    trade_date DATE NOT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL,
    open_price INT UNSIGNED DEFAULT NULL,
    high_price INT UNSIGNED DEFAULT NULL,
    low_price INT UNSIGNED DEFAULT NULL,
    close_price INT UNSIGNED DEFAULT NULL,
    avg_spread DECIMAL(10, 2) DEFAULT 0.00,
    avg_total_bid_lot DECIMAL(18, 2) DEFAULT 0.00,
    avg_total_offer_lot DECIMAL(18, 2) DEFAULT 0.00,
    bid_offer_ratio DECIMAL(8, 4) DEFAULT 0.0000,
    snapshot_count INT UNSIGNED DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_ob_summary (stock_code, trade_date, market_session),
    INDEX idx_ob_summary_date (trade_date, stock_code)
);
```

### 6. `trade_orders` (Riwayat & Sinkronisasi Order Trading)
Dibuat oleh `04_trade_orders.sql` dan diperluas oleh `05_trade_order_sync.sql` untuk mencatat setiap order Beli/Jual serta hasil sinkronisasi status dari `https://stockbit.com/trade/order`.
```sql
CREATE TABLE trade_orders (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    account_type ENUM('VIRTUAL', 'REAL', 'UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
    side ENUM('BUY', 'SELL') NOT NULL,
    stock_code VARCHAR(10) NOT NULL,
    price INT UNSIGNED NOT NULL,
    price_average DECIMAL(12, 3) DEFAULT NULL,
    lot INT UNSIGNED NOT NULL,
    lot_done INT UNSIGNED NOT NULL DEFAULT 0,
    lot_open INT UNSIGNED NOT NULL DEFAULT 0,
    estimated_amount DECIMAL(18, 2) DEFAULT NULL,
    amount_matched DECIMAL(18, 2) NOT NULL DEFAULT 0.00,
    fee DECIMAL(18, 2) NOT NULL DEFAULT 0.00,
    status VARCHAR(32) NOT NULL DEFAULT 'SUBMITTED',
    stockbit_order_id VARCHAR(64) DEFAULT NULL,
    broker_message VARCHAR(500) DEFAULT NULL,
    market_session ENUM('SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS') NOT NULL DEFAULT 'AFTER_HOURS',
    raw_response JSON DEFAULT NULL,
    executed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    synced_at DATETIME DEFAULT NULL,
    INDEX idx_trade_stock_time (stock_code, executed_at),
    INDEX idx_trade_account_time (account_type, executed_at),
    INDEX idx_trade_stockbit_order_id (stockbit_order_id)
);
```

---

## 🌐 Manajemen Sesi & Autentikasi Stockbit (Chrome Web Interaktif)

Stockbit mewajibkan sesi login aktif untuk mengakses data Watchlist, Orderbook real-time, Broker Summary, dan Trading. Aplikasi ini menggunakan **Google Chrome asli dengan profil persisten (`CHROME_USER_DATA_DIR`) dan Remote Debugging (`CHROME_BROWSER_URL`)** — tanpa mengekspor/mengelola file cookie manual karena seluruh token `HttpOnly`, subdomain (`api.stockbit.com`, `wss-*.stockbit.com`), dan *refresh token* dikelola langsung oleh Chrome.

> [!NOTE]
> - **Fallback auto-relogin saat scraping dinonaktifkan:** Jika sesi Chrome ter-logout atau kedaluwarsa, proses scraping/trading tidak memunculkan modal login otomatis di tengah job dan langsung mengembalikan error autentikasi (`401`).
> - **Dukungan CDP Remote Container:** Jika `CHROME_BROWSER_URL` menunjuk ke host non-loopback (misalnya `http://browser:9222` pada Docker Compose), backend otomatis membaca `/json/version` dan me-rewrite `webSocketDebuggerUrl` agar Puppeteer terhubung mulus lintas container.

### Cara Menjalankan Login Web Interaktif

1. Pastikan konfigurasi di `backend/.env` aktif:
   ```env
   CHROME_BROWSER_URL=http://127.0.0.1:9222
   CHROME_USER_DATA_DIR=C:\ChromeStockbitProfile
   ```
2. Jalankan perintah siap pakai berikut dari folder `backend/`:
   ```powershell
   npm run login
   ```
   *(Atau panggil endpoint `POST /api/auth/login`.)*
   - Jika Chrome interaktif belum berjalan, script otomatis meluncurkan Google Chrome dengan `--remote-debugging-port=9222 --user-data-dir="C:\ChromeStockbitProfile"` ke halaman `https://stockbit.com/login`.
   - Jika Chrome interaktif sudah berjalan, script membuka tab baru ke `https://stockbit.com/login` pada jendela Chrome tersebut.
3. Login ke Stockbit secara manual (termasuk OTP/2FA bila diminta). Sesi login tersimpan permanen di folder profil `C:\ChromeStockbitProfile`.
4. **Biarkan jendela Chrome tersebut tetap terbuka.** Saat runner (`npm run stream:orderbook`, `npm run capture:broksum`, `npm run capture:orderbook`) atau endpoint API dijalankan, backend akan membuka tab sementara di Chrome tersebut, mengeksekusi tugas, menutup tab sementara, lalu memutus koneksi (`disconnect`) tanpa menutup jendela Chrome Anda.

---

## 📡 Dokumentasi REST API & SSE

Base URL: `http://localhost:5000/api`

### 1. Streaming Real-Time Orderbook (Mode 2)

#### `GET /stream/orderbook/live` (Server-Sent Events / SSE)
Membuka koneksi *push* real-time untuk menerima kondisi Orderbook langsung saat frame WebSocket CDP atau DOM fallback diperbarui, tanpa menunggu interval flush MySQL 30 detik.
- **Response Headers:** `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`
- **Heartbeat:** Server mengirim komentar SSE `: heartbeat\n\n` setiap 25 detik dan otomatis melepas listener `orderbookEvents` saat klien memutus koneksi.
- **Event yang Dipancarkan:**
  1. `snapshot` — Dikirim seketika saat klien terhubung, berisi status stream terkini dan seluruh isi `latestOrderbookMap`:
     ```json
     {
       "status": { "isRunning": true, "monitoredSymbols": ["BBCA"], "marketSession": "SESSION_1" },
       "items": [
         {
           "symbol": "BBCA",
           "lastPrice": 9525,
           "priceChangePct": 1.25,
           "marketSession": "SESSION_1",
           "orderbook": [{ "level_order": 1, "bidFreq": 10, "bidLot": 500, "bidPrice": 9500, "offerPrice": 9525, "offerLot": 300, "offerFreq": 8 }],
           "capturedAt": "2026-12-02T01:30:00.120Z"
         }
       ],
       "sentAt": "2026-12-02T01:30:01.000Z"
     }
     ```
  2. `orderbook_update` — Dipancarkan real-time (dengan *micro-throttle* `250 ms` per emiten) setiap ada perubahan harga/antrean level 1–10:
     ```json
     {
       "symbol": "BBCA",
       "lastPrice": 9550,
       "priceChangePct": 1.52,
       "marketSession": "SESSION_1",
       "orderbook": [],
       "capturedAt": "2026-12-02T01:30:02.410Z"
     }
     ```
  3. `flush_complete` — Dipancarkan setiap timer 30 detik selesai menulis ke `stg_orderbook_entries`:
     ```json
     {
       "flushCount": 4,
       "savedCount": 2,
       "savedSymbols": ["BBCA", "BBRI"],
       "flushDurationMs": 42,
       "flushDurationSeconds": 0.04,
       "lastFlushTime": "2026-12-02T01:30:30.000Z",
       "totalSessionsSaved": 8,
       "marketSession": "SESSION_1"
     }
     ```
  4. `stream_status` — Dipancarkan saat layanan streaming dimulai atau dihentikan (`getRealtimeOrderbookStatus()`).

#### `POST /stream/orderbook/start`
Memulai streaming antrean Orderbook via CDP WebSocket.
- **Request Body (Opsional):**
  ```json
  {
    "symbols": ["BBCA", "BBRI", "TLKM"], // Kosongkan untuk pakai watchlist
    "intervalSeconds": 30,                // Sampling throttling (default: 30)
    "headless": true
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "data": {
      "status": "started",
      "message": "Streaming real-time Orderbook berhasil dimulai",
      "monitoredSymbols": ["BBCA", "BBRI", "TLKM"],
      "skippedSymbols": [],
      "intervalSeconds": 30,
      "startTime": "2026-11-24T02:00:00.000Z",
      "maxConcurrentTabs": 4,
      "startupDurationMs": 2840,
      "startupDurationSeconds": 2.84,
      "lastFlushDurationMs": 145
    }
  }
  ```

#### `POST /stream/orderbook/stop`
Menghentikan layanan streaming Orderbook secara aman. Mendukung opsi `finalizeStaging` untuk langsung mengagregasi `stg_orderbook_entries` ke `orderbook_session_summaries` dan menjalankan `TRUNCATE` staging.
- **Request Body (Opsional):**
  ```json
  {
    "finalizeStaging": true,
    "truncateAfterCommit": true
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "data": {
      "status": "stopped",
      "message": "Layanan streaming Orderbook telah dihentikan",
      "totalSessionsSaved": 48,
      "lastFlushTime": "2026-11-24T09:15:00.000Z",
      "lastFlushDurationMs": 180,
      "stagingFinalization": {
        "success": true,
        "stagingRowsProcessed": 480,
        "summaryGroupsUpserted": 8,
        "isTruncated": true,
        "durationMs": 42,
        "durationSeconds": 0.04
      }
    }
  }
  ```

#### `POST /orderbook/staging/finalize`
Memicu agregasi manual dari `stg_orderbook_entries` ke `orderbook_session_summaries` (`INSERT ... ON DUPLICATE KEY UPDATE` dalam transaksi) diikuti `TRUNCATE TABLE stg_orderbook_entries` di luar transaksi.
- **Request Body (Opsional):**
  ```json
  {
    "truncateAfterCommit": true
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "message": "Finalisasi staging Orderbook selesai",
    "data": {
      "success": true,
      "stagingRowsProcessed": 480,
      "summaryGroupsUpserted": 8,
      "isTruncated": true,
      "durationMs": 38,
      "durationSeconds": 0.04
    }
  }
  ```

#### `GET /orderbook/summaries`
Membaca daftar ringkasan sesi Orderbook permanen dari `orderbook_session_summaries`.
- **Query Params:** `?stockCode=BBCA&startDate=2026-11-01&endDate=2026-11-30&limit=50&offset=0`
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "data": [
      {
        "id": 1,
        "stock_code": "BBCA",
        "trade_date": "2026-11-24",
        "market_session": "SESSION_1",
        "open_price": 9450,
        "high_price": 9550,
        "low_price": 9425,
        "close_price": 9525,
        "avg_spread": "25.00",
        "avg_total_bid_lot": "12450.50",
        "avg_total_offer_lot": "10210.00",
        "bid_offer_ratio": "1.2194",
        "snapshot_count": 42
      }
    ],
    "count": 1
  }
  ```

#### `GET /stream/orderbook/status`
Memeriksa status aktif streaming.
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "data": {
      "isRunning": true,
      "monitoredSymbols": ["BBCA", "BBRI"],
      "intervalSeconds": 30,
      "startTime": "2026-11-24T02:00:00.000Z",
      "lastFlushTime": "2026-11-24T02:05:30.000Z",
      "totalSessionsSaved": 12,
      "activeTabs": 2,
      "maxConcurrentTabs": 4,
      "startupDurationMs": 2840,
      "startupDurationSeconds": 2.84,
      "lastFlushDurationMs": 180,
      "lastFlushDurationSeconds": 0.18,
      "flushCount": 4,
      "marketSession": "SESSION_1"
    }
  }
  ```

---

### 2. Capture Broker Summary (Mode 1)

#### `POST /capture/broksum`
Scraping khusus data Broker Summary harian **atau historis** (`startDate` & `endDate`, otomatis melewati Sabtu/Minggu dan libur bursa) menggunakan *Reusable Tab Worker Pool* paralel (maksimal 4 tab aktif bersamaan).
- **Request Body (Opsional):**
  ```json
  {
    "symbols": ["BBCA", "BBRI"],
    "startDate": "2026-11-24",
    "endDate": "2026-11-28",
    "limit": 10,
    "headless": true
  }
  ```
  *(Jika `startDate` & `endDate` dikosongkan, sistem menangkap data tanggal hari ini. Jika hanya `startDate` diisi, `endDate` otomatis sama dengan `startDate`.)*
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "message": "Proses capture Broker Summary selesai",
    "data": {
      "success": true,
      "captureType": "BROKSUM",
      "dateRange": {
        "startDate": "2026-11-24",
        "endDate": "2026-11-28",
        "totalTradingDays": 5
      },
      "startedAt": "2026-11-24T09:25:00.000Z",
      "finishedAt": "2026-11-24T09:25:18.420Z",
      "concurrencyUsed": 2,
      "setupDurationMs": 4000,
      "setupDurationSeconds": 4.0,
      "parallelDurationMs": 14420,
      "parallelDurationSeconds": 14.42,
      "totalDurationMs": 18420,
      "durationSeconds": 18.42,
      "avgDurationPerSymbolSeconds": 9.21,
      "totalSymbolsProcessed": 2,
      "totalProcessed": 10,
      "successCount": 8,
      "skippedCount": 2,
      "failedCount": 0,
      "successList": [
        {
          "symbol": "BBCA",
          "lastPrice": 5500,
          "tradeDate": "2026-11-24",
          "broksumCount": 48,
          "sessionId": 29,
          "durationMs": 1840,
          "durationSeconds": 1.84
        }
      ],
      "skippedList": [
        {
          "symbol": "BBCA",
          "tradeDate": "2026-11-26",
          "reason": "NO_DATA_OR_HOLIDAY"
        }
      ],
      "failedList": []
    }
  }
  ```

#### `POST /capture/watchlist` & `POST /capture/symbol/:symbol` *(Capture Gabungan Legacy)*
Endpoint kompatibilitas lama yang mengambil **Orderbook + Broker Summary** sekaligus dalam satu alur:
- **`POST /capture/watchlist`:** Menjalankan scraping gabungan untuk seluruh/sebagian emiten watchlist (`{ "symbols": ["BBCA"], "limit": 10, "headless": true }`).
- **`POST /capture/symbol/:symbol`:** Menjalankan scraping gabungan untuk 1 emiten tertentu dan menyimpannya ke MySQL.

- **Penggunaan CLI Historis (`runDailyBroksum.js`):**
  ```powershell
  node src/scripts/runDailyBroksum.js --start=2026-11-24 --end=2026-11-28 --symbols=BBCA,BBRI
  ```

#### `POST /capture/orderbook` *(atau alias `POST /stream/orderbook/snapshot`)* (Snapshot / Fallback)
Scraping snapshot Orderbook terakhir secara paralel (maksimal 4 tab aktif bersamaan) untuk seluruh/sebagian emiten (digunakan saat runner streaming dipaksa berjalan di luar jam bursa atau on-demand).
- **Request Body (Opsional):**
  ```json
  {
    "symbols": ["BBCA", "BBRI"],
    "limit": 10,
    "headless": true
  }
  ```
- **Response (200 OK):**
  ```json
  {
    "status": "success",
    "message": "Proses capture snapshot Orderbook selesai",
    "data": {
      "success": true,
      "captureType": "ORDERBOOK",
      "isFallback": true,
      "startedAt": "2026-11-24T17:16:00.000Z",
      "finishedAt": "2026-11-24T17:16:07.850Z",
      "concurrencyUsed": 2,
      "setupDurationMs": 3900,
      "setupDurationSeconds": 3.9,
      "parallelDurationMs": 3950,
      "parallelDurationSeconds": 3.95,
      "totalDurationMs": 7850,
      "durationSeconds": 7.85,
      "avgDurationPerSymbolSeconds": 3.93,
      "totalProcessed": 2,
      "successCount": 2,
      "failedCount": 0,
      "successList": [
        {
          "symbol": "BBCA",
          "lastPrice": 5500,
          "priceChangePct": 1.25,
          "marketSession": "AFTER_HOURS",
          "orderbookCount": 10,
          "sessionId": 31,
          "durationMs": 3100,
          "durationSeconds": 3.1
        }
      ],
      "failedList": []
    }
  }
  ```

#### `POST /capture/watchlist` & `POST /capture/symbol/:symbol` *(Capture Gabungan Legacy)*
Endpoint kompatibilitas lama yang mengambil **Orderbook + Broker Summary** sekaligus dalam satu alur:
- **`POST /capture/watchlist`:** Menjalankan scraping gabungan untuk seluruh/sebagian emiten watchlist (`{ "symbols": ["BBCA"], "limit": 10, "headless": true }`).
- **`POST /capture/symbol/:symbol`:** Menjalankan scraping gabungan untuk 1 emiten tertentu dan menyimpannya ke MySQL.

---

### 3. Riwayat Sesi Database

#### `GET /sessions`
Daftar riwayat sesi.
- **Query Params:** `?limit=20&offset=0&stockCode=BBCA&captureType=BROKSUM` (`captureType` opsional: `ORDERBOOK`, `BROKSUM`, `BOTH`)

#### `GET /sessions/:id`
Detail snapshot Orderbook dan Broker Summary lengkap suatu sesi.

---

### 4. Health Check & Manajemen Autentikasi

- **`GET /health`:** Mengecek status server Express (`status: "OK"`).
- **`GET /db-check`:** Menguji koneksi pool MySQL (`SELECT NOW(), DATABASE()`).
- **`POST /auth/login` (atau `POST /auth/open-browser`, `POST/GET /auth/save-session`):** Meluncurkan Google Chrome web interaktif (atau membuka tab login baru bila sudah aktif) ke `https://stockbit.com/login`.

---

### 5. Trading Saham Stockbit (`Virtual` / `Real` Account)

Service di [stockbitTradeService.js](file:///d:/UserData/user/Code/stockCaptureApp/backend/src/services/stockbitTradeService.js) mendukung pengecekan status akun aktif tanpa mengubahnya secara implisit, validasi aturan kepemilikan saham akun reguler sebelum penjualan, serta pencatatan ke tabel `trade_orders`.

- **`GET /trade/account`:** Membaca status akun trading aktif saat ini (`VIRTUAL` / `REAL`) beserta saldo, nilai investasi, dan ekuitas tanpa mengubah jenis akun.
- **`POST /trade/account/switch`:** Mengubah jenis akun (`{ "accountType": "VIRTUAL" | "REAL" }`) **hanya** ketika diminta secara eksplisit.
- **`GET /trade/quote/:symbol`:** Mencari dan mengambil quote harga pasar live dari `/symbol/{symbol}` (`lastPrice`, `previousPrice`, `bestBid`, `bestOffer`, `ara`, `arb`, `tickSize`, `suggestedBuyPrice`, `suggestedSellMarketPrice`, `tradingBalance`, `buyFeeRate`, `sellFeeRate`) sebelum pengguna mengirim order.
- **`GET /trade/portfolio`:** Membaca daftar kepemilikan saham (`holdings`, `balanceLot`, `availableLot`, P/L) dan status akun aktif (`?includeOrders=true` opsional untuk ikut mengambil daftar order).
- **`GET /trade/orders`:** Mengambil daftar order aktif/riwayat hari ini dari `https://stockbit.com/trade/order` (tambahkan `?sync=true` untuk langsung menyinkronkan ke `trade_orders`).
- **`POST /trade/orders/sync`:** Menyinkronkan status order terbaru (`OPEN`, `PARTIAL`, `MATCH`, `REJECTED`, `WITHDRAWN`, `lot_done`, `lot_open`, `price_average`, `amount_matched`, `fee`) dari `/trade/order` Stockbit ke tabel lokal `trade_orders` secara transaksional & idempoten (`{ "importUnmatched": true, "expectedAccountType": "VIRTUAL" }`).
- **`PATCH /trade/orders/:orderId`** *(atau `POST /trade/orders/:orderId/amend`)*: Mengubah (`Amend`) harga (`price`) dan/atau jumlah lot (`lot`) pada order yang masih berstatus `OPEN` / `PARTIAL` di `https://stockbit.com/trade/order` (mendukung `"dryRun": true`).
  ```json
  {
    "price": 150,
    "lot": 1,
    "dryRun": true,
    "expectedAccountType": "VIRTUAL"
  }
  ```
- **`DELETE /trade/orders/:orderId`** *(atau `POST /trade/orders/:orderId/cancel`)*: Membatalkan (`Cancel` / `Withdraw`) order yang masih berstatus `OPEN` / `PARTIAL` di `https://stockbit.com/trade/order` (mendukung `"dryRun": true`).
- **`POST /trade/buy`:** Membuka `https://stockbit.com/symbol/{symbol}`, membuka modal pembelian (`[data-cy="company-buy-button"]`), memvalidasi rentang harga **ARA/ARB** dan kecukupan **Trading Balance (+ fee)**, mendukung mode harga **`LIMIT` / `HAKA` (Best Offer) / `HAKI` (Best Bid)** (pada mode `HAKA`/`HAKI`, `price` boleh dikosongkan), lalu mengeksekusi atau simulasi (`"dryRun": true`).
  ```json
  {
    "symbol": "BBCA",
    "priceMode": "HAKA",
    "lot": 1,
    "dryRun": true,
    "expectedAccountType": "VIRTUAL",
    "skipAraArbCheck": false,
    "skipBalanceCheck": false
  }
  ```
- **`POST /trade/sell`:** Membuka `https://stockbit.com/trade/portfolio`, memvalidasi bahwa emiten sudah dimiliki (`lot <= availableLot`), memvalidasi rentang harga **ARA/ARB** serta proteksi opsional anti-rugi (`"preventLoss": true` menolak harga di bawah BEP + fee jual), mengklik tombol `x` (`[data-cy="porto-list-button-close"]`) pada baris emiten tersebut, mendukung `priceMode` (`LIMIT` / `HAKA` / `HAKI`), lalu mengatur `lot` & `price`.
  ```json
  {
    "symbol": "AXIO",
    "priceMode": "HAKI",
    "lot": 1,
    "preventLoss": true,
    "dryRun": true,
    "expectedAccountType": "VIRTUAL"
  }
  ```
- **`GET /trade/history`:** Mengambil riwayat eksekusi order lokal dari tabel MySQL `trade_orders` (`?stockCode=AXIO&side=BUY&accountType=VIRTUAL&status=MATCH&limit=50&offset=0`).

---

## ⏰ Jadwal Otomasi & Windows Task Scheduler

Kedua tugas scraping dipisahkan secara independen ke dalam jadwal Task Scheduler:

| Tugas | Skrip Runner | File Batch | Waktu Eksekusi |
|---|---|---|---|
| **Real-time Orderbook Stream** | `src/scripts/runOrderbookStream.js` | `run_orderbook_stream.bat` | **Setiap hari kerja pukul 09:55 WITA** (berhenti otomatis 17:16 WITA) |
| **Final Broker Summary** | `src/scripts/runDailyBroksum.js` | `run_broksum_task.bat` | **Setiap hari kerja pukul 17:25 WITA** (setelah rekap harian final bursa) |

### Pendaftaran Otomatis via PowerShell (Administrator):

```powershell
# 1. Daftarkan Task Real-Time Orderbook Stream (09:55 WITA)
$actionOb = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '/c "d:\UserData\user\Code\stockCaptureApp\backend\run_orderbook_stream.bat"'
$triggerOb = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At "09:55"
$settingsOb = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName "StockbitRealtimeOrderbookStream" -Action $actionOb -Trigger $triggerOb -Settings $settingsOb -Description "Stream Orderbook via CDP WebSocket jam bursa"

# 2. Daftarkan Task Broker Summary Harian (17:25 WITA)
$actionBs = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '/c "d:\UserData\user\Code\stockCaptureApp\backend\run_broksum_task.bat"'
$triggerBs = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At "17:25"
$settingsBs = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName "StockbitDailyBrokerSummary" -Action $actionBs -Trigger $triggerBs -Settings $settingsBs -Description "Capture Broker Summary harian setelah tutup bursa"
```

---

## 🛡 Strategi CDP WebSocket, SSE Push, Worker Pool & Throttling 30 Detik

1. **Eksekusi Paralel & Staggered Start:**
   - Capture statis (`BROKSUM` dan fallback `ORDERBOOK`) memakai pola *Reusable Tab Worker Pool* (default `capture.maxConcurrentTabs = 2`, maksimal `4` di `src/config/captureConfig.js`) yang menggunakan ulang tab worker untuk seluruh antrean emiten.
   - Mode streaming (`stream:orderbook`) membuka hingga `4` tab paralel (`stream.maxStreamSymbols = 4`) dengan *staggered start* (`capture.staggerRangeMs = [500, 1000]`) untuk menghindari rate-limit/WAF Stockbit.
2. **Efisiensi Memori & Bandwidth:**
   Saat membuka tab emiten untuk snapshot maupun streaming, resource berat seperti `image`, `font`, dan `media` (`capture.blockedResourceTypes`) otomatis diblokir via `setRequestInterception(true)`.
3. **Kombinasi CDP Binary Protobuf Decoder + Live DOM Observer (`750 ms`):**
   Stockbit memancarkan data harga dan antrean Orderbook via WebSocket dalam format **binary Protobuf** (`opcode=2`: payload `#O|<SYMBOL>|<BID/OFFER>|...` untuk level 1–10 serta tick harga/perubahan persen). [stockbitProtoDecoder.js](file:///d:/UserData/user/Code/stockCaptureApp/backend/src/utils/stockbitProtoDecoder.js) mendekode frame biner tersebut secara instan dengan latensi milidetik dan menggabungkan sisi `BID` + `OFFER` ke `latestOrderbookMap`. Jika aliran WebSocket tidak tersedia, **Live DOM Sync** (`stream.liveDomPollMs = 750 ms`) dengan *fingerprint diffing* bertindak sebagai fallback tanpa menimpa data WS yang lebih lengkap. Statistik diagnostik (`wsFramesTotal`, `wsBinaryFrames`, `wsParsedUpdates`, `domUpdatesEmitted`, `domEmptyCount`, `domErrorCount`) tersedia di `GET /api/stream/orderbook/status` serta dapat diinspeksi di konsol via `debug.ws = true`.
4. **Live UI Push via EventEmitter & SSE (`250 ms` Micro-Throttle):**
   Agar tampilan Orderbook di frontend tampil seketika dengan latensi minimal tanpa *polling* berat dan tanpa menunggu flush DB 30 detik, setiap pembaruan `latestOrderbookMap` memicu `orderbookEvents` (*leading + trailing micro-throttle* `stream.liveEmitThrottleMs = 250 ms` per emiten) yang langsung diteruskan ke klien via `GET /api/stream/orderbook/live`.
5. **Penyimpanan Berkala (Throttling 30 Detik) & ETL Staging:**
   Alih-alih melakukan penulisan database pada setiap tick milidetik yang menyebabkan lonjakan CPU/Disk, sistem melakukan *sampling snapshot* setiap `30 detik` (`stream.intervalMs`) ke `stg_orderbook_entries` melalui satu timer throttling global, memancarkan `flush_complete`, dan mendukung finalisasi ETL ke `orderbook_session_summaries` + `TRUNCATE` staging secara aman.

---

## 🧪 Pengujian Otomatis (Testing)

Backend menggunakan test runner bawaan Node.js (`node --test`):

```powershell
cd backend
npm test
```

- Mencakup **152 test** (45 suite di `tests/Unit/` dan `tests/Feature/`), termasuk pengujian konfigurasi dinamis (`CaptureConfigTest.test.js`), parser angka/tanggal, jadwal bursa BEI, auth & Chrome interaktif guard (`AuthSessionTest.test.js`, `BrowserServiceTest.test.js`), worker pool paralel, validasi staging/broksum, trading & sinkronisasi order (`StockbitTradeServiceTest.test.js`, `TradeOrderSyncTest.test.js`, `TradeApiTest.test.js`), `EventEmitter` + micro-throttle (`OrderbookLiveEventsTest.test.js`), serta streaming SSE & cleanup listener (`OrderbookLiveSseApiTest.test.js`).
- Unit test dan sebagian besar feature test berjalan mandiri dengan dependency injection / mock, sedangkan test integrasi MySQL di `StagingAndBroksumApiTest.test.js`, `OrderbookStagingModelTest.test.js`, dan sebagian `TradeApiTest.test.js` (`GET /api/trade/history`) memerlukan layanan MySQL aktif pada host/port yang terkonfigurasi di `.env`.

---

## 🔧 Troubleshooting & Solusi Error

- **Status `AFTER_HOURS` di luar jam bursa:**
  Perilaku normal jika pengujian dilakukan di luar jam 10:00–17:15 WITA atau pada hari Sabtu/Minggu.
- **Sesi Kedaluwarsa / Redirect ke `/login` (HTTP 401) atau Gagal Connect Chrome:**
  - Jalankan `npm run login` di folder `backend/` (atau panggil `POST /api/auth/login`) untuk membuka jendela Google Chrome interaktif ke `https://stockbit.com/login`.
  - Pastikan Anda sudah login Stockbit di jendela Chrome tersebut dan tidak menutup jendela Chrome selama proses capture/stream/trading berjalan.
- **Koneksi Frontend Terblokir CORS:**
  Pastikan origin Vite frontend Anda (default `http://localhost:5173`) terdaftar pada variabel `CORS_ORIGINS` di `backend/.env`.
- **Port Conflict (EADDRINUSE: 5000):**
  Ubah `PORT=5001` di file `.env` jika port 5000 sedang digunakan oleh aplikasi lain.
