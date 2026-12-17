# 📊 StockCapture Frontend Monitor

Antarmuka web **sederhana, ringan, padat informasi, dan minim latensi** berbasis **React 19 + Vite 8** untuk memantau Orderbook real-time, memicu & meninjau Broker Summary, melihat ringkasan sesi serta riwayat snapshot Orderbook, dan mengeksekusi trading saham Stockbit dari backend `stockCaptureApp`.

---

## 🎯 Prinsip Desain & Arsitektur

- **Latensi Minimal via SSE (`EventSource`):** Tab **Live Orderbook** terhubung langsung ke endpoint Server-Sent Events `GET /api/stream/orderbook/live` menggunakan custom hook [`useOrderbookStream.js`](file:///d:/UserData/user/Code/stockCaptureApp/frontend/src/hooks/useOrderbookStream.js). Data tampil di layar segera setelah frame WebSocket/DOM ditangkap backend (dengan *micro-throttle* `250 ms`), tanpa *polling* berat dan tanpa menunggu siklus flush MySQL 30 detik.
- **Koneksi Persisten Antar-Tab:** Hook `useOrderbookStream()` dipasang pada komponen root [`App.jsx`](file:///d:/UserData/user/Code/stockCaptureApp/frontend/src/App.jsx) sehingga stream SSE tetap terhubung dan langsung ter-update saat pengguna berpindah tab.
- **Ringan & Padat Informasi:** Menggunakan tabel HTML rapi dengan CSS kustom minimalis (`index.css` & `App.css`), pemisah ribuan lokal Indonesia (`id-ID`), dan font `monospace` dengan `tabular-nums` agar kolom angka tidak bergeser saat tick bergerak cepat. Tidak memakai library grafik berat.

---

## 🛠 Stack Teknologi

- **React** (`^19.3.1`) & **React DOM**
- **Vite** (`^8.3.6`) + `@vitejs/plugin-react`
- **Axios** (`^1.21.1`) untuk komunikasi REST API
- **Lucide React** (`^1.74.0`) untuk ikon UI ringan

---

## 📁 Struktur Folder

```
frontend/
├── .dockerignore                 # Pengecualian build context Docker frontend
├── .env                          # Konfigurasi environment lokal (VITE_API_BASE_URL)
├── .env.example                  # Template konfigurasi environment
├── Dockerfile                    # Multi-stage build Vite -> Nginx Alpine
├── eslint.config.js              # Konfigurasi ESLint (React Hooks & React Refresh)
├── index.html                    # Entry HTML aplikasi
├── nginx.conf                    # Konfigurasi SPA & reverse proxy /api/ + SSE
├── package.json                  # Dependensi dan npm scripts
├── vite.config.js                # Konfigurasi Vite
└── src/
    ├── components/
    │   ├── BrokerSummaryTab.jsx    # Tab 2: Trigger & detail Broker Summary
    │   ├── ErrorBanner.jsx         # Banner error terpusat + deteksi HTTP 401 sesi Chrome interaktif
    │   ├── LiveOrderbookTab.jsx    # Tab 1: Kontrol stream, status bar & grid 10-level
    │   ├── OrderbookCard.jsx       # Kartu Orderbook 10 level (React.memo + flash singkat)
    │   ├── OrderbookHistoryTab.jsx # Tab 3: Ringkasan ETL sesi & riwayat snapshot
    │   ├── TradeOrderForm.jsx      # Form Buy/Sell (quote live, fraksi BEI, HAKA/HAKI, BEP, Dry Run)
    │   ├── TradeOrdersPanel.jsx    # Daftar order aktif Stockbit, Sync ke DB, Amend & Cancel
    │   └── TradingTab.jsx          # Tab 4: Status akun, portofolio, order, & riwayat lokal DB
    ├── hooks/
    │   └── useOrderbookStream.js   # Custom hook EventSource SSE + auto-reconnect + flash state
    ├── services/
    │   └── api.js                  # Klien Axios terpusat untuk seluruh endpoint backend
    ├── utils/
    │   ├── formatters.js           # Formatter id-ID, HH:mm:ss.SSS, YYYY-MM-DD & parser error
    │   └── tradePriceHelpers.js    # Kalkulator fraksi tick BEI, step harga & estimasi BEP jual
    ├── App.css                     # Styling layout, tabel padat, badge status & responsivitas
    ├── App.jsx                     # Navigasi 4 tab utama & state SSE global
    ├── index.css                 # Reset dasar, variabel warna & tipografi tabular-nums
    └── main.jsx                  # Entry point React
```

---

## ⚙️ Prasyarat & Instalasi

1. Pastikan server backend berjalan (default di `http://localhost:5000`).
2. Pasang dependensi dan salin konfigurasi environment:

```powershell
cd frontend
npm install
cp .env.example .env
```

3. Isi `frontend/.env`:

```env
VITE_API_BASE_URL=http://localhost:5000/api
```

> [!NOTE]
> Jika frontend dijalankan pada host/port selain `http://localhost:5173` atau `http://127.0.0.1:5173`, tambahkan origin tersebut ke variabel `CORS_ORIGINS` di `backend/.env`.

---

## 🖥️ Fitur 4 Tab Utama

### 1. Tab "Live Orderbook" (Real-Time)
- **Panel Kontrol:**
  - Input daftar emiten dipisahkan koma (maks. 4 emiten sesuai batas tab paralel Puppeteer, misal `BBCA, BBRI, TLKM, BMRI`; kosongkan untuk membaca watchlist).
  - Tombol **Start Stream** (`POST /api/stream/orderbook/start`) dan **Stop Stream** (`POST /api/stream/orderbook/stop`) beserta checkbox opsional **Finalize & Truncate Staging**.
- **Status Bar Ringkas:**
  - Menampilkan status stream (`LIVE` / `STOPPED`), status koneksi SSE (`SSE Terhubung` / `Reconnecting`), `marketSession`, jumlah tab aktif (`activeTabs / maxConcurrentTabs`), waktu tick live terakhir (`HH:mm:ss.SSS`), dan waktu serta durasi flush database terakhir (`lastFlushTime` + `lastFlushDurationMs`).
- **Grid Kartu Orderbook (2 kolom desktop, 1 kolom mobile):**
  - Menampilkan **Kode Saham**, **Last Price**, **% Change** (hijau positif / merah negatif), timestamp update terakhir dengan *flash* warna singkat saat harga berubah, dan tabel klasik **10 Level** (`Bid Freq | Bid Lot | Bid Price | Offer Price | Offer Lot | Offer Freq`) beserta total lot 10 level.

### 2. Tab "Broker Summary" (Harian & Historis)
- **Form Trigger Capture (`POST /api/capture/broksum`):**
  - Input `symbols` (opsional, kosong = watchlist), `startDate`, dan `endDate`.
  - Menampilkan indikator loading serta ringkasan hasil eksekusi (jumlah sukses, tanggal yang dilewati/libur beserta alasannya, gagal, dan `durationSeconds`).
- **Daftar Sesi & Detail Tersimpan:**
  - Mengambil riwayat sesi `BROKSUM` (`GET /api/sessions?captureType=BROKSUM`) dengan filter kode emiten.
  - Klik sesi untuk memuat detail (`GET /api/sessions/:id`) dengan pilihan tampilan **Top Buyers | Sellers** berdampingan atau **Tabel Lengkap** (`Broker`, `Category`, `Buy Lot`, `Buy Val`, `Avg Buy`, `Sell Lot`, `Sell Val`, `Avg Sell`, `Net Lot`, `Net Val`).

### 3. Tab "Riwayat & Ringkasan Orderbook"
- **Ringkasan Sesi Staging / ETL (`GET /api/orderbook/summaries`):**
  - Filter berdasarkan `stockCode`, `startDate`, dan `endDate`.
  - Menampilkan kolom: `Tanggal`, `Emiten`, `Sesi`, `Open`, `High`, `Low`, `Close`, `Avg Spread`, `Avg Bid Lot`, `Avg Offer Lot`, `Bid/Offer Ratio`, dan `Snapshots`.
  - Tersedia tombol **Finalize Staging Sekarang** (`POST /api/orderbook/staging/finalize`) untuk memicu agregasi manual dan `TRUNCATE` staging.
- **Riwayat Snapshot On-Demand:**
  - Tombol cepat **Capture Snapshot** (`POST /api/capture/orderbook`) untuk pengujian di luar jam bursa, serta daftar sesi `ORDERBOOK` (`GET /api/sessions?captureType=ORDERBOOK`) yang dapat diklik untuk melihat tabel Orderbook 10 level.

### 4. Tab "Trading Stockbit"
- **Status Akun Trading & Guard:**
  - Menampilkan jenis akun aktif (`VIRTUAL` / `REAL`), saldo trading, nilai investasi, dan ekuitas (`GET /api/trade/portfolio?includeOrders=true`), serta tombol switch akun eksplisit (`POST /api/trade/account/switch`) dengan guard `expectedAccountType` agar order tidak salah akun.
- **Portofolio Kepemilikan Saham:**
  - Menampilkan daftar saham yang dimiliki (`balanceLot`, `availableLot`, avg price, P/L) beserta tombol aksi cepat untuk mengisi form **Beli** atau **Jual** secara otomatis.
- **Form Order Beli / Jual ([`TradeOrderForm.jsx`](file:///d:/UserData/user/Code/stockCaptureApp/frontend/src/components/TradeOrderForm.jsx)):**
  - Pencarian emiten & live quote (`GET /api/trade/quote/:symbol`: harga terakhir, Best Bid/Offer, `ARA`/`ARB`, tick size, saldo trading) sebelum mengirim order.
  - Kalkulator fraksi harga BEI (`getIdxTickSize`, `snapPriceToIdxTick`, `stepPriceByIdxTick`) dan estimasi Break-Even Point jual (`calculateSellBreakEven`) di [`tradePriceHelpers.js`](file:///d:/UserData/user/Code/stockCaptureApp/frontend/src/utils/tradePriceHelpers.js).
  - Mendukung mode harga **`LIMIT`**, **`HAKA`** (Best Offer), dan **`HAKI`** (Best Bid), validasi batas `ARA`/`ARB`, kecukupan saldo, proteksi anti-rugi jual (`preventLoss`), serta pilihan simulasi **Dry Run** maupun eksekusi **Live** (dengan konfirmasi eksplisit).
- **Panel Daftar Order, Sync, Amend & Cancel ([`TradeOrdersPanel.jsx`](file:///d:/UserData/user/Code/stockCaptureApp/frontend/src/components/TradeOrdersPanel.jsx)):**
  - Menampilkan daftar order dari Stockbit, tombol **Sync ke DB** (`POST /api/trade/orders/sync`), modal **Amend** harga/lot (`PATCH /api/trade/orders/:orderId`), dan **Cancel** (`POST /api/trade/orders/:orderId/cancel`) yang juga mendukung mode **Dry Run**.
- **Riwayat Order Lokal (MySQL):**
  - Tabel log transaksi dari `GET /api/trade/history` lengkap dengan filter emiten, arah (`BUY`/`SELL`), dan status order.

---

## 🔐 Penanganan Error & Sesi Kedaluwarsa (`401`)

Komponen [`ErrorBanner.jsx`](file:///d:/UserData/user/Code/stockCaptureApp/frontend/src/components/ErrorBanner.jsx) dan helper `extractApiError` otomatis mendeteksi HTTP `401` (`requiresLogin: true`) dari backend dan menampilkan instruksi untuk membuka atau login ulang di Google Chrome interaktif Stockbit (`npm run login` atau `POST /api/auth/login`).

---

## 📜 Perintah NPM

```powershell
# Jalankan dev server Vite (http://localhost:5173)
npm run dev

# Cek kualitas kode & aturan React Hooks (ESLint)
npm run lint

# Build bundle produksi ke dist/
npm run build

# Preview hasil build produksi
npm run preview
```
