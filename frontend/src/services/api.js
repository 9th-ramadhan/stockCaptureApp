import axios from 'axios';

export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api').replace(/\/+$/, '');

const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 0,
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * Mengambil status streaming real-time Orderbook
 */
export async function getStreamStatus() {
  const { data } = await apiClient.get('/stream/orderbook/status');
  return data?.data ?? data;
}

/**
 * Memulai layanan streaming real-time Orderbook (maks. 4 emiten)
 */
export async function startOrderbookStream({ symbols = [], intervalSeconds = 30, headless = true } = {}) {
  const payload = {
    intervalSeconds,
    headless,
  };
  if (Array.isArray(symbols) && symbols.length > 0) {
    payload.symbols = symbols;
  }
  const { data } = await apiClient.post('/stream/orderbook/start', payload);
  return data?.data ?? data;
}

/**
 * Menghentikan layanan streaming real-time Orderbook
 */
export async function stopOrderbookStream({ finalizeStaging = false, truncateAfterCommit = true } = {}) {
  const { data } = await apiClient.post('/stream/orderbook/stop', {
    finalizeStaging,
    truncateAfterCommit,
  });
  return data?.data ?? data;
}

/**
 * Menjalankan capture Broker Summary harian / rentang tanggal historis
 */
export async function captureBroksum({ symbols = [], startDate = null, endDate = null, headless = true } = {}) {
  const payload = {
    headless,
  };
  if (Array.isArray(symbols) && symbols.length > 0) {
    payload.symbols = symbols;
  }
  if (startDate) {
    payload.startDate = startDate;
  }
  if (endDate) {
    payload.endDate = endDate;
  }
  const { data } = await apiClient.post('/capture/broksum', payload);
  return data?.data ?? data;
}

/**
 * Menjalankan capture snapshot Orderbook on-demand
 */
export async function captureOrderbookSnapshot({ symbols = [], headless = true } = {}) {
  const payload = {
    headless,
  };
  if (Array.isArray(symbols) && symbols.length > 0) {
    payload.symbols = symbols;
  }
  const { data } = await apiClient.post('/capture/orderbook', payload);
  return data?.data ?? data;
}

/**
 * Mengambil daftar riwayat capture sessions dengan filter opsional
 */
export async function getSessions({ limit = 30, offset = 0, stockCode = null, captureType = null } = {}) {
  const params = { limit, offset };
  if (stockCode) params.stockCode = stockCode;
  if (captureType) params.captureType = captureType;
  const { data } = await apiClient.get('/sessions', { params });
  return data?.data ?? [];
}

/**
 * Mengambil detail lengkap 1 capture session
 */
export async function getSessionDetail(id) {
  const { data } = await apiClient.get(`/sessions/${id}`);
  return data?.data ?? null;
}

/**
 * Mengambil ringkasan sesi Orderbook permanen dari orderbook_session_summaries
 */
export async function getOrderbookSummaries({ stockCode = null, startDate = null, endDate = null, limit = 50, offset = 0 } = {}) {
  const params = { limit, offset };
  if (stockCode) params.stockCode = stockCode;
  if (startDate) params.startDate = startDate;
  if (endDate) params.endDate = endDate;
  const { data } = await apiClient.get('/orderbook/summaries', { params });
  return data?.data ?? [];
}

/**
 * Memicu finalisasi ETL staging Orderbook ke orderbook_session_summaries
 */
export async function finalizeOrderbookStaging({ truncateAfterCommit = true } = {}) {
  const { data } = await apiClient.post('/orderbook/staging/finalize', {
    truncateAfterCommit,
  });
  return data?.data ?? data;
}

/**
 * Mengambil status akun trading Stockbit saat ini (VIRTUAL / REAL / UNKNOWN)
 */
export async function getTradeAccountStatus() {
  const { data } = await apiClient.get('/trade/account');
  return data?.data ?? data;
}

/**
 * Mengubah tipe akun trading Stockbit secara eksplisit (hanya atas perintah user)
 */
export async function switchTradeAccount(accountType) {
  const { data } = await apiClient.post('/trade/account/switch', { accountType });
  return data?.data ?? data;
}

/**
 * Mengambil saldo trading dan daftar portofolio saham (+ opsional daftar order aktif)
 */
export async function getTradePortfolio({ includeOrders = false } = {}) {
  const { data } = await apiClient.get('/trade/portfolio', {
    params: { includeOrders: includeOrders ? 'true' : 'false' },
  });
  return data?.data ?? data;
}

/**
 * Mengambil daftar order aktif/tercatat dari Stockbit (/trade/order)
 */
export async function getTradeOrders({ sync = false, importUnmatched = true, expectedAccountType = null } = {}) {
  const params = {
    sync: sync ? 'true' : 'false',
    importUnmatched: importUnmatched ? 'true' : 'false',
  };
  if (expectedAccountType) params.expectedAccountType = expectedAccountType;
  const { data } = await apiClient.get('/trade/orders', { params });
  return data?.data ?? data;
}

/**
 * Sinkronisasi status order Stockbit (/trade/order) ke tabel MySQL trade_orders
 */
export async function syncTradeOrders({ importUnmatched = true, expectedAccountType = null } = {}) {
  const payload = { importUnmatched };
  if (expectedAccountType) payload.expectedAccountType = expectedAccountType;
  const { data } = await apiClient.post('/trade/orders/sync', payload);
  return data?.data ?? data;
}

/**
 * Mengirim atau mensimulasikan order BELI saham ke Stockbit
 */
export async function executeBuyOrder(payload) {
  const { data } = await apiClient.post('/trade/buy', payload);
  return data?.data ?? data;
}

/**
 * Mengirim atau mensimulasikan order JUAL saham yang dimiliki di portofolio
 */
export async function executeSellOrder(payload) {
  const { data } = await apiClient.post('/trade/sell', payload);
  return data?.data ?? data;
}

/**
 * Mengubah harga/lot (AMEND) order aktif di Stockbit
 */
export async function amendTradeOrder(orderId, payload) {
  const { data } = await apiClient.patch(`/trade/orders/${encodeURIComponent(orderId)}`, payload);
  return data?.data ?? data;
}

/**
 * Membatalkan (CANCEL) order aktif di Stockbit
 */
export async function cancelTradeOrder(orderId, payload = {}) {
  const { data } = await apiClient.post(`/trade/orders/${encodeURIComponent(orderId)}/cancel`, payload);
  return data?.data ?? data;
}

/**
 * Mengambil riwayat order lokal dari MySQL trade_orders
 */
export async function getTradeHistory({ stockCode = '', side = '', accountType = '', status = '', limit = 50, offset = 0 } = {}) {
  const params = { limit, offset };
  if (stockCode) params.stockCode = stockCode;
  if (side) params.side = side;
  if (accountType) params.accountType = accountType;
  if (status) params.status = status;
  const { data } = await apiClient.get('/trade/history', { params });
  return {
    rows: data?.data ?? [],
    count: data?.count ?? 0,
  };
}

/**
 * Mengambil quote harga pasar live (lastPrice, bid/offer, ARA/ARB, tickSize, saran harga) untuk 1 emiten
 */
export async function getTradeSymbolQuote(symbol) {
  const cleaned = String(symbol || '').trim().toUpperCase();
  const { data } = await apiClient.get(`/trade/quote/${encodeURIComponent(cleaned)}`);
  return data?.data ?? data;
}
