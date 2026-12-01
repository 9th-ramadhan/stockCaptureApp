# 📈 Stockbit Data Capture Backend

Backend service berbasis **Node.js**, **Express.js (ES Modules)**, **Puppeteer**, **Chrome DevTools Protocol (CDP)**, dan **MySQL (`mysql2/promise`)** yang dirancang untuk:
1. **Streaming Real-Time Orderbook (Mode 2):** Menangkap antrean Bid/Offer (level 1–10) secara real-time via WebSocket CDP dengan sampling interval & throttling 30 detik selama jam bursa BEI (`09:55–17:16 WITA`).
   - **Mekanisme Fallback Otomatis:** Apabila runner `stream:orderbook` dipaksa dijalankan di luar jam operasional (misal malam hari atau akhir pekan), sistem otomatis mendeteksi status `isPastClosingTime()` dan beralih menjalankan **capture snapshot Orderbook terakhir** (melewati streaming berkelanjutan) lalu menyimpannya ke database dengan status sesi `AFTER_HOURS`.
2. **Capture Broker Summary Harian (Mode 1):** Ekstraksi batch rekapitulasi data broker transaksi harian (Buyer & Seller) setelah bursa tutup (`17:25 WITA`) dan deduplikasi otomatis per tanggal transaksi.

---

## 📑 Daftar Isi

- [Fitur Utama](#-fitur-utama)
- [Arsitektur Sistem Terpisah (Dual Engine)](#-arsitektur-sistem-terpisah-dual-engine)
- [Struktur Folder](#-struktur-folder)
- [Prasyarat Sistem](#-prasyarat-sistem)
- [Instalasi & Migrasi Database](#-instalasi--migrasi-database)
- [Konfigurasi Environment (.env)](#-konfigurasi-environment-env)
- [Skema Database & Relasi](#-skema-database--relasi)
- [Manajemen Sesi & Autentikasi Stockbit](#-manajemen-sesi--autentikasi-stockbit)
- [Dokumentasi REST API](#-dokumentasi-rest-api)
- [Jadwal Otomasi & Windows Task Scheduler](#-jadwal-otomasi--windows-task-scheduler)
- [Strategi CDP WebSocket & Throttling 30 Detik](#-strategi-cdp-websocket--throttling-30-detik)
- [Troubleshooting & Solusi Error](#-troubleshooting--solusi-error)

---

## 🌟 Fitur Utama

1. **Streaming Real-Time Orderbook via Chrome DevTools Protocol (CDP):**
   - Mendengarkan event jaringan `Network.webSocketFrameReceived` langsung dari aliran WebSocket Stockbit.
   - Dilengkapi **parser adaptif** (JSON/Socket.io text frames) serta **DOM reader fallback aktif** agar seluruh level antrean (1–10) selalu tersinkronisasi presisi di memori (*In-Memory State Map*).
   - **Throttling 30 Detik:** Timer otomatis melakukan flushing bulk insert ke MySQL hanya ketika terjadi perubahan data (`isDirty = true`), menjaga stabilitas I/O disk database.
2. **Batch Capture Broker Summary (Broksum) Harian:**
   - Melewati parsing DOM Orderbook untuk kecepatan ekstraksi maksimal.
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
     - Jika Express offline: menjalankan Puppeteer Chromium & database pool secara mandiri.
5. **Manajemen Jam Bursa & Graceful Shutdown:**
   - Runner streaming otomatis berhenti saat jam bursa berakhir (`> 17:15 WITA`).
   - Menerima sinyal `SIGINT`/`SIGTERM` untuk menutup browser dan menyimpan sisa buffer secara bersih.

---

## 🏗 Arsitektur Sistem Terpisah (Dual Engine)

```
                              ┌─────────────────────────────────────────────────────────┐
                              │                 Windows Task Scheduler                  │
                              └────────────┬───────────────────────────────┬─────────────┘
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
                       └───────────────┬───────────────┘                 │
                                       │ (Interval 30s)                  │
                                       ▼                                 ▼
                       ┌───────────────────────────────┐ ┌───────────────────────────────┐
                       │ saveStockCapture (ORDERBOOK)  │ │ saveStockCapture (BROKSUM)    │
                       └───────────────┬───────────────┘ └───────────────┬───────────────┘
                                       │                                 │
                                       └────────────────┬────────────────┘
                                                        ▼
                                       ┌─────────────────────────────────┐
                                       │       MySQL Database            │
                                       │       (stock_capture_db)        │
                                       └─────────────────────────────────┘
```

---

## 📁 Struktur Folder

```
backend/
├── database/
│   ├── 02_alter_realtime_support.sql  # Migrasi incremental (market_session & index)
│   ├── 03_staging_and_summary.sql     # Migrasi tabel staging Orderbook & ringkasan sesi
│   ├── migrate.js                     # Runner migrasi otomatis
│   └── schema.sql                     # Skema dasar DDL lengkap
├── logs/
│   ├── orderbook_stream.log           # Log aktivitas streaming real-time
│   ├── daily_broksum.log              # Log aktivitas capture broker summary
│   └── task_scheduler.log             # Log umum Windows Task Scheduler
├── src/
│   ├── config/
│   │   └── db.js                      # MySQL connection pool
│   ├── controllers/
│   │   └── stockController.js         # Handler request API Orderbook stream & Broksum
│   ├── models/
│   │   └── stockModel.js              # Bulk insert transaksional & helper sesi bursa
│   ├── routes/
│   │   └── stockRoutes.js             # Definisi rute Express
│   ├── scripts/
│   │   ├── runOrderbookStream.js      # Runner penjadwalan Orderbook stream (09:55 WITA)
│   │   ├── runDailyBroksum.js         # Runner penjadwalan Broker Summary (17:25 WITA)
│   │   └── saveLoginSession.js        # Helper login interaktif simpan cookies
│   ├── services/
│   │   └── puppeteerService.js        # CDP WebSocket engine, throttling & parser
│   └── server.js                      # HTTP server Express
├── .env.example                       # Template konfigurasi environment
├── cookies.json                       # Sesi Stockbit aktif (JANGAN DI-COMMIT)
├── package.json                       # Dependensi dan npm scripts
├── run_orderbook_stream.bat           # Wrapper batch Orderbook Task Scheduler
└── run_broksum_task.bat               # Wrapper batch Broker Summary Task Scheduler
```

---

## 💻 Prasyarat Sistem

- **Node.js**: Versi `18.x`, `20.x`, atau `22.x+`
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

# 5. Jalankan server pengembangan
npm run dev
```

---

## ⚙️ Konfigurasi Environment (.env)

| Variabel | Tipe | Default | Keterangan |
|---|---|---|---|
| `PORT` | Number | `5000` | Port listen server Express |
| `DB_HOST` | String | `localhost` | Host MySQL |
| `DB_PORT` | Number | `3306` | Port MySQL |
| `DB_USER` | String | `root` | Username MySQL |
| `DB_PASSWORD` | String | `""` | Password database |
| `DB_NAME` | String | `stock_capture_db` | Nama database |
| `COOKIES_PATH`| String | `./cookies.json` | Path file cookies Stockbit (jika tidak memakai `CHROME_BROWSER_URL`) |
| `CHROME_BROWSER_URL` | String | `""` | URL Chrome Remote Debugging (mis. `http://127.0.0.1:9222`) untuk memakai sesi Chrome asli tanpa `cookies.json` |
| `MAX_CONCURRENT_TABS` | Number | `4` | Batas maksimal tab worker paralel (diklamp `1–4`) untuk capture statis (`BROKSUM` & `ORDERBOOK`) |
| `STREAM_INTERVAL_MS` | Number | `30000` | Interval sampling Orderbook (30 detik) |
| `MAX_STREAM_SYMBOLS` | Number | `4` | Batas maksimal emiten stream simultan (selaras batas 4 tab paralel) |
| `DEBUG_WS` | Boolean | `false` | Cetak sampel frame mentah WebSocket ke konsol |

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

---

## 🍪 Manajemen Sesi & Autentikasi Stockbit

Stockbit mewajibkan sesi login aktif untuk mengakses data Watchlist, Orderbook real-time, dan Broker Summary.

> [!NOTE]
> **Fallback auto-relogin saat scraping dinonaktifkan:** Jika sesi kedaluwarsa atau belum login, sistem tidak lagi memunculkan jendela login otomatis di tengah proses scraping dan langsung mengembalikan error autentikasi (`401`).

### 1. Metode Direkomendasikan: Connect ke Chrome Asli (`CHROME_BROWSER_URL`)
Metode ini **tidak membutuhkan `cookies.json`** dan **tidak bergantung pada `npm run login`**, karena backend terhubung langsung ke jendela Google Chrome asli yang sudah Anda login-kan secara manual:

1. Jalankan Google Chrome dengan flag `--remote-debugging-port=9222` dan folder profil khusus (`--user-data-dir`):
   ```powershell
   & "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\ChromeStockbitProfile"
   ```
   *(Anda juga bisa membuat shortcut Chrome di Desktop dengan target argumen di atas.)*
2. Di jendela Chrome yang terbuka, login ke [https://stockbit.com](https://stockbit.com) secara manual **satu kali saja**. Seluruh cookie `HttpOnly`, subdomain (`api.stockbit.com`, `wss-*.stockbit.com`), dan sesi login tersimpan permanen di folder `C:\ChromeStockbitProfile`.
3. Aktifkan konfigurasi berikut di file `backend/.env`:
   ```env
   CHROME_BROWSER_URL=http://127.0.0.1:9222
   ```
4. Biarkan jendela Chrome tersebut tetap terbuka. Saat runner (`npm run stream:orderbook`, `npm run capture:broksum`, `npm run capture:orderbook`) atau endpoint API dijalankan, backend akan membuka tab sementara di Chrome tersebut, mengambil data, menutup tab sementara, lalu memutus koneksi (`disconnect`) tanpa menutup browser Anda.

### 2. Metode Alternatif: Export `cookies.json` (Mode Headless Terpisah)
Jika `CHROME_BROWSER_URL` dikosongkan, Puppeteer berjalan menggunakan instance Chromium terpisah dan membaca `backend/cookies.json`:

- **Penting:** Jangan gunakan `document.cookie` di DevTools Console karena Stockbit menyimpan token autentikasi pada cookie `HttpOnly` dan subdomain `api.stockbit.com` (seperti `sb_social_access_token` dan `sb_social_refresh_token`) yang tidak terbaca oleh `document.cookie`.
- Gunakan ekstensi browser yang mengekspor **JSON Array polos tanpa enkripsi** (misalnya **Cookie-Editor** oleh *Moustachauve* -> **Export -> JSON**, bukan format terenkripsi `version: 2`).
- Pastikan seluruh domain Stockbit berikut ikut terekspor ke dalam satu array `[ ... ]` di `backend/cookies.json`:
  - `stockbit.com` (termasuk `credentialStorage`, `gen-websocket`)
  - `api.stockbit.com` (`sb_social_access_token`, `sb_social_refresh_token`)
  - `terminal.stockbit.com`, `wss-jkt.trading.stockbit.com`, `wssocial.stockbit.com`

---

## 📡 Dokumentasi REST API

Base URL: `http://localhost:5000/api`

### 1. Streaming Real-Time Orderbook (Mode 2)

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

- **Penggunaan CLI Historis (`runDailyBroksum.js`):**
  ```powershell
  node src/scripts/runDailyBroksum.js --start=2026-11-24 --end=2026-11-28 --symbols=BBCA,BBRI
  ```

#### `POST /capture/orderbook` (Snapshot / Fallback)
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

---

### 3. Riwayat Sesi Database

#### `GET /sessions`
Daftar riwayat sesi.
- **Query Params:** `?limit=20&offset=0&stockCode=BBCA`

#### `GET /sessions/:id`
Detail snapshot Orderbook dan Broker Summary lengkap suatu sesi.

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

## 🛡 Strategi CDP WebSocket, Worker Pool Paralel & Throttling 30 Detik

1. **Eksekusi Paralel Maksimal 4 Tab & Staggered Start:**
   - Capture statis (`BROKSUM` dan fallback `ORDERBOOK`) memakai pola *Reusable Tab Worker Pool* hingga maksimal 4 tab paralel (`MAX_CONCURRENT_TABS=4`) yang menggunakan ulang tab worker untuk seluruh antrean emiten.
   - Mode streaming (`stream:orderbook`) membuka maksimal 4 tab paralel (`MAX_STREAM_SYMBOLS=4`) dengan *staggered start* (`500–1000 ms`) untuk menghindari rate-limit/WAF Stockbit.
2. **Efisiensi Memori & Bandwidth:**
   Saat membuka tab emiten untuk snapshot maupun streaming, resource berat seperti gambar (`image`), font (`font`), dan media otomatis diblokir via `setRequestInterception(true)`.
3. **Kombinasi CDP Frame + DOM Observer:**
   Stockbit memancarkan data harga dan tick transaksi via WebSocket. Parser mendengarkan event frame dan memperbarui state di memori. Jika terjadi perubahan tick atau perbedaan DOM pada antrean level 1–10, flag `isDirty` diaktifkan.
4. **Penyimpanan Berkala (Throttling 30 Detik) & Pencatatan Durasi:**
   Alih-alih melakukan penulisan database pada setiap tick milidetik yang menyebabkan lonjakan CPU/Disk, sistem melakukan *sampling snapshot* setiap 30 detik melalui satu timer throttling global, dan mencatat akurasi durasi eksekusi hingga transaksi MySQL selesai.

---

## 🔧 Troubleshooting & Solusi Error

- **Status `AFTER_HOURS` di luar jam bursa:**
  Perilaku normal jika pengujian dilakukan di luar jam 10:00–17:15 WITA atau pada hari Sabtu/Minggu.
- **Sesi Kedaluwarsa / Redirect ke `/login`:**
  - Jika memakai mode `CHROME_BROWSER_URL`, pastikan Chrome masih berjalan dengan `--remote-debugging-port=9222` dan akun Stockbit dalam keadaan login di jendela tersebut.
  - Jika memakai mode `cookies.json`, perbarui file dengan export JSON array polos (termasuk cookie `HttpOnly` dan subdomain `api.stockbit.com`), bukan `document.cookie` atau export terenkripsi.
- **Port Conflict (EADDRINUSE: 5000):**
  Ubah `PORT=5001` di file `.env` jika port 5000 sedang digunakan oleh aplikasi lain.
