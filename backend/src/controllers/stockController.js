import {
  captureWatchlistWorkflow,
  captureSingleStock,
  openInteractiveLoginSession,
  captureBrokerSummaryOnly,
  captureOrderbookSnapshotOnly,
  startRealtimeOrderbookStream,
  stopRealtimeOrderbookStream,
  getRealtimeOrderbookStatus,
  orderbookEvents,
  getLiveOrderbookSnapshot,
  validateAndResolveDateRange,
} from '../services/puppeteerService.js';
import {
  saveStockCapture,
  getSessions,
  getSessionDetail,
  finalizeOrderbookStaging,
  getOrderbookSummaries,
} from '../models/stockModel.js';
import { isValidSqlDate } from '../utils/formatters.js';
import { captureConfig } from '../config/captureConfig.js';

/**
 * Controller: Menjalankan capture snapshot Orderbook terakhir (Fallback di luar jam bursa / On-Demand)
 * POST /api/capture/orderbook
 */
export async function handleCaptureOrderbook(req, res, next) {
  try {
    const { symbols, limit, headless = true } = req.body || {};
    console.log('📥 Menerima permintaan POST /api/capture/orderbook (Snapshot)...');

    const result = await captureOrderbookSnapshotOnly(
      Array.isArray(symbols) && symbols.length > 0 ? symbols : [],
      {
        limit: limit ? Number(limit) : null,
        headless: headless !== false,
      }
    );

    return res.status(200).json({
      status: 'success',
      message: 'Proses capture snapshot Orderbook selesai',
      data: result,
    });
  } catch (error) {
    error.customMessage = 'Gagal menjalankan capture snapshot Orderbook';
    next(error);
  }
}

/**
 * Controller: Menjalankan capture khusus Broker Summary (Mode 1 Batch Harian & Historis)
 * POST /api/capture/broksum
 */
export async function handleCaptureBroksum(req, res, next) {
  try {
    const { symbols, limit, headless = true, startDate = null, endDate = null } = req.body || {};
    console.log('📥 Menerima permintaan POST /api/capture/broksum...');

    // Validasi awal rentang tanggal agar mengembalikan HTTP 400 sebelum membuka browser
    validateAndResolveDateRange({ startDate, endDate });

    const result = await captureBrokerSummaryOnly(
      Array.isArray(symbols) && symbols.length > 0 ? symbols : [],
      {
        limit: limit ? Number(limit) : null,
        headless: headless !== false,
        startDate,
        endDate,
      }
    );

    return res.status(200).json({
      status: 'success',
      message: 'Proses capture Broker Summary selesai',
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode === 400 ? error.message : 'Gagal menjalankan capture Broker Summary';
    next(error);
  }
}

/**
 * Controller: Memulai layanan streaming real-time Orderbook via CDP WebSocket (Mode 2)
 * POST /api/stream/orderbook/start
 */
export async function handleStartOrderbookStream(req, res, next) {
  try {
    const { symbols, intervalSeconds, headless = true } = req.body || {};
    console.log('📥 Menerima permintaan POST /api/stream/orderbook/start...');

    const intervalMs =
      intervalSeconds !== undefined && intervalSeconds !== null && intervalSeconds !== ''
        ? Math.max(5000, Number(intervalSeconds) * 1000)
        : captureConfig.stream.intervalMs;

    const result = await startRealtimeOrderbookStream(
      Array.isArray(symbols) && symbols.length > 0 ? symbols : [],
      {
        intervalMs,
        headless: headless !== false,
      }
    );

    return res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (error) {
    error.customMessage = 'Gagal memulai layanan streaming Orderbook';
    next(error);
  }
}

/**
 * Controller: Menghentikan layanan streaming real-time Orderbook secara aman
 * POST /api/stream/orderbook/stop
 */
export async function handleStopOrderbookStream(req, res, next) {
  try {
    const { finalizeStaging = false, truncateAfterCommit = true } = req.body || {};
    console.log(`📥 Menerima permintaan POST /api/stream/orderbook/stop (finalizeStaging: ${Boolean(finalizeStaging)})...`);
    const result = await stopRealtimeOrderbookStream('API_REQUEST', {
      finalizeStaging: Boolean(finalizeStaging),
      truncateAfterCommit: truncateAfterCommit !== false,
    });

    return res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (error) {
    error.customMessage = 'Gagal menghentikan layanan streaming Orderbook';
    next(error);
  }
}

/**
 * Controller: Memicu agregasi staging Orderbook ke orderbook_session_summaries & truncate aman
 * POST /api/orderbook/staging/finalize
 */
export async function handleFinalizeOrderbookStaging(req, res, next) {
  try {
    const { truncateAfterCommit = true } = req.body || {};
    console.log(`📥 Menerima permintaan POST /api/orderbook/staging/finalize (truncateAfterCommit: ${truncateAfterCommit !== false})...`);
    const result = await finalizeOrderbookStaging({
      truncateAfterCommit: truncateAfterCommit !== false,
    });

    return res.status(200).json({
      status: 'success',
      message: 'Finalisasi staging Orderbook selesai',
      data: result,
    });
  } catch (error) {
    error.customMessage = 'Gagal memfinalisasi staging Orderbook';
    next(error);
  }
}

/**
 * Controller: Mengambil daftar ringkasan sesi Orderbook permanen
 * GET /api/orderbook/summaries
 */
export async function handleGetOrderbookSummaries(req, res, next) {
  try {
    const { stockCode = null, startDate = null, endDate = null, limit = 50, offset = 0 } = req.query || {};

    if (startDate && !isValidSqlDate(String(startDate))) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter query startDate harus berformat YYYY-MM-DD yang valid.',
      });
    }
    if (endDate && !isValidSqlDate(String(endDate))) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter query endDate harus berformat YYYY-MM-DD yang valid.',
      });
    }
    if (startDate && endDate && String(startDate).trim() > String(endDate).trim()) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter startDate tidak boleh lebih besar dari endDate.',
      });
    }

    const summaries = await getOrderbookSummaries({
      stockCode: stockCode ? String(stockCode).trim().toUpperCase() : null,
      startDate: startDate ? String(startDate).trim() : null,
      endDate: endDate ? String(endDate).trim() : null,
      limit: Number(limit) || 50,
      offset: Number(offset) || 0,
    });

    return res.status(200).json({
      status: 'success',
      data: summaries,
      count: summaries.length,
    });
  } catch (error) {
    error.customMessage = 'Gagal mengambil ringkasan sesi Orderbook';
    next(error);
  }
}

/**
 * Controller: Mengambil status aktivitas streaming real-time Orderbook
 * GET /api/stream/orderbook/status
 */
export function handleGetStreamStatus(req, res, next) {
  try {
    const status = getRealtimeOrderbookStatus();
    return res.status(200).json({
      status: 'success',
      data: status,
    });
  } catch (error) {
    error.customMessage = 'Gagal mengambil status streaming';
    next(error);
  }
}

/**
 * Controller: Server-Sent Events (SSE) untuk live streaming Orderbook & status flush DB
 * GET /api/stream/orderbook/live
 */
export function handleStreamOrderbookLive(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const sendEvent = (eventName, payload) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  // Kirim snapshot awal seluruh emiten yang ada di latestOrderbookMap
  sendEvent('snapshot', getLiveOrderbookSnapshot());

  const onOrderbookUpdate = (payload) => sendEvent('orderbook_update', payload);
  const onFlushComplete = (payload) => sendEvent('flush_complete', payload);
  const onStreamStatus = (payload) => sendEvent('stream_status', payload);

  orderbookEvents.on('orderbook_update', onOrderbookUpdate);
  orderbookEvents.on('flush_complete', onFlushComplete);
  orderbookEvents.on('stream_status', onStreamStatus);

  const heartbeatTimer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(': heartbeat\n\n');
    }
  }, captureConfig.stream.sseHeartbeatMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    orderbookEvents.off('orderbook_update', onOrderbookUpdate);
    orderbookEvents.off('flush_complete', onFlushComplete);
    orderbookEvents.off('stream_status', onStreamStatus);
    if (!res.writableEnded) {
      res.end();
    }
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
}

/**
 * Controller: Menjalankan scraping watchlist dan menyimpan data ke MySQL (Kompatibilitas lama)
 * POST /api/capture/watchlist
 */
export async function handleCaptureWatchlist(req, res, next) {
  try {
    const { symbols, limit, headless = true } = req.body || {};
    console.log('📥 Menerima permintaan POST /api/capture/watchlist...');

    const result = await captureWatchlistWorkflow({
      symbols: Array.isArray(symbols) && symbols.length > 0 ? symbols : null,
      limit: limit ? Number(limit) : null,
      headless: headless !== false,
      onStockCaptured: async (stockData) => {
        return await saveStockCapture(stockData);
      },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Proses capture watchlist selesai',
      data: result,
    });
  } catch (error) {
    error.customMessage = 'Gagal menjalankan capture watchlist';
    next(error);
  }
}

/**
 * Controller: Menjalankan capture untuk 1 emiten spesifik
 * POST /api/capture/symbol/:symbol
 */
export async function handleCaptureSymbol(req, res, next) {
  try {
    const { symbol } = req.params;
    const { headless = true } = req.body || {};

    if (!symbol) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter simbol saham wajib diisi',
      });
    }

    const stockCode = symbol.toUpperCase().trim();
    console.log(`📥 Menerima permintaan capture emiten tunggal: ${stockCode}`);
    const stockData = await captureSingleStock(stockCode, headless !== false);
    const saved = await saveStockCapture(stockData);

    return res.status(200).json({
      status: 'success',
      message: `Berhasil menangkap dan menyimpan data emiten ${stockCode}`,
      data: {
        ...saved,
        orderbook: stockData.orderbookList,
        broksum: stockData.broksumList,
      },
    });
  } catch (error) {
    error.customMessage = `Gagal melakukan capture untuk emiten ${req.params?.symbol || ''}`;
    next(error);
  }
}

/**
 * Controller: Mengambil daftar riwayat capture sessions
 * GET /api/sessions
 */
export async function handleGetSessions(req, res, next) {
  try {
    const { limit = 20, offset = 0, stockCode = null, captureType = null } = req.query;

    const sessions = await getSessions({
      limit: Number(limit) || 20,
      offset: Number(offset) || 0,
      stockCode: stockCode ? String(stockCode).trim().toUpperCase() : null,
      captureType: captureType ? String(captureType).trim().toUpperCase() : null,
    });

    return res.status(200).json({
      status: 'success',
      data: sessions,
      count: sessions.length,
    });
  } catch (error) {
    error.customMessage = 'Gagal mengambil riwayat capture sessions';
    next(error);
  }
}

/**
 * Controller: Mengambil detail snapshot 1 session
 * GET /api/sessions/:id
 */
export async function handleGetSessionDetail(req, res, next) {
  try {
    const { id } = req.params;
    const detail = await getSessionDetail(id);

    if (!detail) {
      return res.status(404).json({
        status: 'error',
        message: `Sesi capture dengan ID ${id} tidak ditemukan`,
      });
    }

    return res.status(200).json({
      status: 'success',
      data: detail,
    });
  } catch (error) {
    error.customMessage = `Gagal mengambil detail sesi capture ID ${req.params?.id || ''}`;
    next(error);
  }
}

/**
 * Controller: Membuka halaman login Stockbit di Google Chrome web interaktif
 * POST /api/auth/login (juga alias /api/auth/open-browser & /api/auth/save-session)
 */
export async function handleOpenInteractiveLogin(req, res, next) {
  try {
    console.log(`📥 Menerima permintaan ${req.method} ${req.originalUrl} (Chrome interaktif)...`);
    const result = await openInteractiveLoginSession();

    return res.status(200).json({
      status: 'success',
      ...result,
    });
  } catch (error) {
    error.customMessage = 'Gagal membuka Chrome web interaktif untuk login Stockbit';
    next(error);
  }
}
