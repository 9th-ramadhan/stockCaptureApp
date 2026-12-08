/**
 * Konfigurasi dinamis operasional scraping, streaming Orderbook, dan diagnostik backend.
 * Dipisahkan dari `.env` agar pengaturan tuning runtime lebih terstruktur, terdokumentasi,
 * dan mudah diubah langsung tanpa mengotori variabel environment infrastruktur.
 */

export const HARD_MAX_CONCURRENT_TABS = 4;
export const DEFAULT_MAX_CONCURRENT_TABS = 4;
export const DEFAULT_STREAM_INTERVAL_MS = 30000;
export const DEFAULT_LIVE_EMIT_THROTTLE_MS = 250;
export const DEFAULT_LIVE_DOM_POLL_MS = 750;
export const DEFAULT_SSE_HEARTBEAT_MS = 25000;
export const DEFAULT_STREAM_SETTLE_DELAY_MS = 1200;

export const captureConfig = {
  // Pengaturan Worker Pool untuk capture statis (Broker Summary & Snapshot Orderbook)
  capture: {
    // Batas maksimal tab worker paralel bersamaan (diklamp 1-4; default 2 agar stabil)
    maxConcurrentTabs: 2,
    // Jeda bertahap antar tab worker saat startup paralel dalam milidetik [min, max]
    staggerRangeMs: [500, 1000],
    // Tipe resource browser yang diblokir agar hemat RAM & bandwidth saat scraping
    blockedResourceTypes: ['image', 'font', 'media'],
  },

  // Pengaturan Streaming Real-Time Orderbook (Mode 2 - CDP WebSocket + SSE)
  stream: {
    // Batas maksimal emiten yang di-stream paralel secara bersamaan (diklamp 1-4)
    maxStreamSymbols: 4,
    // Interval sampling & bulk insert ke tabel staging MySQL dalam milidetik (30 detik)
    intervalMs: DEFAULT_STREAM_INTERVAL_MS,
    // Micro-throttle push event SSE `orderbook_update` per emiten dalam milidetik
    liveEmitThrottleMs: DEFAULT_LIVE_EMIT_THROTTLE_MS,
    // Interval pembacaan cepat DOM tab Puppeteer sebagai sinkronisasi cadangan (0 = nonaktif, min > 0: 250 ms)
    liveDomPollMs: DEFAULT_LIVE_DOM_POLL_MS,
    // Interval komentar heartbeat SSE ke klien frontend agar koneksi tetap terjaga
    sseHeartbeatMs: DEFAULT_SSE_HEARTBEAT_MS,
    // Waktu tunggu awal setelah tab stream dibuka sebelum flush pertama kali dijalankan (ms)
    settleDelayMs: DEFAULT_STREAM_SETTLE_DELAY_MS,
  },

  // Pengaturan Diagnostik & Logging
  debug: {
    // Set true untuk mencetak sampel frame mentah WebSocket & diagnostik DOM sync ke konsol
    ws: false,
  },
};

/**
 * Mengembalikan objek konfigurasi capture & streaming aktif.
 *
 * @returns {typeof captureConfig}
 */
export function getCaptureConfig() {
  return captureConfig;
}

/**
 * Memeriksa apakah logging diagnostik WebSocket & DOM sync sedang diaktifkan.
 *
 * @param {Object} [config=captureConfig]
 * @returns {boolean}
 */
export function isDebugWsEnabled(config = captureConfig) {
  return Boolean(config?.debug?.ws);
}

/**
 * Menyelesaikan interval flush database streaming Orderbook (ms).
 *
 * @param {number|null|undefined} [overrideIntervalMs=null]
 * @param {Object} [config=captureConfig]
 * @returns {number}
 */
export function resolveStreamIntervalMs(overrideIntervalMs = null, config = captureConfig) {
  if (overrideIntervalMs !== null && overrideIntervalMs !== undefined && String(overrideIntervalMs).trim() !== '') {
    const parsedOverride = Number(overrideIntervalMs);
    if (Number.isFinite(parsedOverride) && parsedOverride > 0) {
      return parsedOverride;
    }
  }
  const configured = Number(config?.stream?.intervalMs);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_STREAM_INTERVAL_MS;
}

/**
 * Menyelesaikan micro-throttle emit SSE event `orderbook_update` (ms).
 *
 * @param {number|null|undefined} [overrideThrottleMs=null]
 * @param {Object} [config=captureConfig]
 * @returns {number}
 */
export function resolveLiveEmitThrottleMs(overrideThrottleMs = null, config = captureConfig) {
  if (overrideThrottleMs !== null && overrideThrottleMs !== undefined) {
    return Math.max(0, Number(overrideThrottleMs) || 0);
  }
  const raw = config?.stream?.liveEmitThrottleMs;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_LIVE_EMIT_THROTTLE_MS;
}

/**
 * Menyelesaikan interval Live DOM Observer polling dalam milidetik (0 = nonaktif, minimal 250 ms jika aktif).
 *
 * @param {number|null|undefined} [overridePollMs=null]
 * @param {Object} [config=captureConfig]
 * @returns {number}
 */
export function resolveLiveDomPollMs(overridePollMs = null, config = captureConfig) {
  if (overridePollMs !== null && overridePollMs !== undefined) {
    const num = Number(overridePollMs);
    if (num === 0) return 0;
    if (Number.isFinite(num) && num > 0) return Math.max(250, num);
  }
  const raw = config?.stream?.liveDomPollMs;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (parsed === 0) return 0;
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(250, parsed);
    }
  }
  return DEFAULT_LIVE_DOM_POLL_MS;
}

export default captureConfig;
