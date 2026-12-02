import { performance } from 'perf_hooks';
import { EventEmitter } from 'events';
import { saveOrderbookToStaging, finalizeOrderbookStaging } from '../models/stockModel.js';
import { getMarketSession } from '../utils/marketScheduleHelper.js';
import { parseAbbreviatedNumber } from '../utils/formatters.js';
import {
  findChromeExecutable,
  openBrowserSession,
  setupScraperPage,
  closeBrowserSession,
  closePagesCleanly,
  getMaxStreamSymbols,
  buildStaggeredDelays,
  isSessionAuthError,
} from './browserService.js';
import { applyCookies, ensurePageAuthenticated, isAuthFlowUrl } from './authCookieService.js';
import { getWatchlistSymbols, extractOrderbookFromPage } from './orderbookScraperService.js';
import { decodeStockbitBinaryFrame, mergeBidOfferLevels } from '../utils/stockbitProtoDecoder.js';

/**
 * EventEmitter real-time untuk mendorong pembaruan Orderbook dan flush ke SSE klien
 */
export const orderbookEvents = new EventEmitter();
orderbookEvents.setMaxListeners(50);

const DEFAULT_LIVE_EMIT_THROTTLE_MS = 250;
const DEFAULT_LIVE_DOM_POLL_MS = 750;
const emitThrottleMap = new Map(); // symbol -> { lastEmittedAt, timer, pendingPayload }
const wsLogCountMap = new Map(); // symbol -> { total, unknownJson }
const domWarnStateMap = new Map(); // symbol -> string (last warning key)

function resolveLiveEmitThrottleMs(overrideThrottleMs) {
  if (overrideThrottleMs !== undefined && overrideThrottleMs !== null) {
    return Math.max(0, Number(overrideThrottleMs) || 0);
  }
  const envVal = process.env.LIVE_EMIT_THROTTLE_MS;
  if (envVal !== undefined && envVal !== '') {
    const parsed = Number(envVal);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_LIVE_EMIT_THROTTLE_MS;
}

function resolveLiveDomPollMs(overridePollMs) {
  if (overridePollMs !== undefined && overridePollMs !== null) {
    const num = Number(overridePollMs);
    if (num === 0) return 0;
    if (!Number.isNaN(num) && num > 0) return Math.max(250, num);
  }
  const envVal = process.env.LIVE_DOM_POLL_MS;
  if (envVal !== undefined && envVal !== '') {
    const parsed = Number(envVal);
    if (parsed === 0) return 0;
    if (!Number.isNaN(parsed) && parsed > 0) {
      return Math.max(250, parsed);
    }
  }
  return DEFAULT_LIVE_DOM_POLL_MS;
}

export function createInitialDiagnostics() {
  return {
    wsFramesTotal: 0,
    wsBinaryFrames: 0,
    wsJsonFrames: 0,
    wsParsedUpdates: 0,
    domSyncTicks: 0,
    domUpdatesEmitted: 0,
    domEmptyCount: 0,
    domErrorCount: 0,
    lastDomWarning: null,
    lastWsSample: null,
  };
}

export function resetStreamDiagnostics() {
  streamingState.diagnostics = createInitialDiagnostics();
  wsLogCountMap.clear();
  domWarnStateMap.clear();
}

/**
 * Membangun fingerprint deterministik untuk mendeteksi perubahan Orderbook level 1-10
 */
export function buildOrderbookFingerprint(lastPrice, priceChangePct, orderbookList = []) {
  const rowsStr = (Array.isArray(orderbookList) ? orderbookList.slice(0, 10) : [])
    .map(
      (r) =>
        `${r.bidFreq ?? 0}:${r.bidLot ?? 0}:${r.bidPrice ?? 0}|${r.offerPrice ?? 0}:${r.offerLot ?? 0}:${r.offerFreq ?? 0}`
    )
    .join(';');
  return `${lastPrice ?? ''}|${priceChangePct ?? ''}|${rowsStr}`;
}

/**
 * Membangun payload standar untuk event `orderbook_update`
 * @param {string} symbol
 * @param {Object} state
 * @param {Object} [options={}]
 */
export function buildOrderbookUpdatePayload(symbol, state, { marketSessionFn = getMarketSession } = {}) {
  return {
    symbol,
    lastPrice: state?.lastPrice ?? null,
    priceChangePct: state?.priceChangePct ?? null,
    marketSession: marketSessionFn(),
    orderbook: Array.isArray(state?.orderbookList) ? state.orderbookList.slice(0, 10) : [],
    capturedAt: state?.lastUpdated || new Date().toISOString(),
    source: state?.lastSource || null,
  };
}

/**
 * Memancarkan event `orderbook_update` dengan micro-throttle (leading + trailing) per emiten
 * agar UI tetap instan namun tidak kewalahan saat burst frame WebSocket masuk.
 */
export function emitOrderbookUpdate(
  symbol,
  state,
  { throttleMs, immediate = false, marketSessionFn = getMarketSession } = {}
) {
  const payload = buildOrderbookUpdatePayload(symbol, state, { marketSessionFn });
  const effectiveThrottleMs = resolveLiveEmitThrottleMs(throttleMs);
  const now = Date.now();

  let entry = emitThrottleMap.get(symbol);
  if (!entry) {
    entry = { lastEmittedAt: 0, timer: null, pendingPayload: null };
    emitThrottleMap.set(symbol, entry);
  }

  const elapsed = now - entry.lastEmittedAt;
  if (immediate || effectiveThrottleMs <= 0 || elapsed >= effectiveThrottleMs) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.lastEmittedAt = now;
    entry.pendingPayload = null;
    orderbookEvents.emit('orderbook_update', payload);
    return payload;
  }

  entry.pendingPayload = payload;
  if (!entry.timer) {
    const waitMs = Math.max(1, effectiveThrottleMs - elapsed);
    entry.timer = setTimeout(() => {
      const latest = entry.pendingPayload;
      entry.timer = null;
      entry.pendingPayload = null;
      if (latest) {
        entry.lastEmittedAt = Date.now();
        orderbookEvents.emit('orderbook_update', latest);
      }
    }, waitMs);
    if (typeof entry.timer.unref === 'function') {
      entry.timer.unref();
    }
  }

  return payload;
}

/**
 * Membersihkan seluruh timer pending micro-throttle
 */
export function clearEmitThrottleTimers() {
  for (const entry of emitThrottleMap.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
  }
  emitThrottleMap.clear();
}

/**
 * Mengambil snapshot kondisi terkini seluruh emiten di `latestOrderbookMap` untuk SSE initial event
 */
export function getLiveOrderbookSnapshot({ marketSessionFn = getMarketSession } = {}) {
  return {
    status: getRealtimeOrderbookStatus(),
    items: Array.from(streamingState.latestOrderbookMap.values()).map((state) => ({
      symbol: state.symbol,
      lastPrice: state.lastPrice ?? null,
      priceChangePct: state.priceChangePct ?? null,
      marketSession: marketSessionFn(),
      orderbook: Array.isArray(state.orderbookList) ? state.orderbookList.slice(0, 10) : [],
      capturedAt: state.lastUpdated || null,
      source: state.lastSource || null,
    })),
    sentAt: new Date().toISOString(),
  };
}

/**
 * State global in-memory untuk streaming real-time Orderbook
 */
export const streamingState = {
  isRunning: false,
  isFlushing: false,
  isSyncingDom: false,
  flushCount: 0,
  browser: null,
  isConnectedBrowser: false,
  pages: new Map(), // symbol -> page
  cdpClients: new Map(), // symbol -> client
  latestOrderbookMap: new Map(), // symbol -> { symbol, lastPrice, priceChangePct, orderbookList, isDirty, lastUpdated, lastFingerprint, lastSource }
  intervalTimer: null,
  domSyncTimer: null,
  marketCheckTimer: null,
  monitoredSymbols: [],
  intervalMs: 30000,
  domPollMs: DEFAULT_LIVE_DOM_POLL_MS,
  maxConcurrentTabs: getMaxStreamSymbols(),
  startTime: null,
  lastFlushTime: null,
  startupDurationMs: null,
  startupDurationSeconds: null,
  lastFlushDurationMs: null,
  lastFlushDurationSeconds: null,
  totalSessionsSaved: 0,
  diagnostics: createInitialDiagnostics(),
};

/**
 * Parsing adaptif & diagnostik frame WebSocket yang diterima dari Stockbit
 * @param {string} symbol
 * @param {string} payloadData
 * @param {Object} [meta={}]
 */
export function handleWebSocketFrame(symbol, payloadData, meta = {}) {
  if (!payloadData || typeof payloadData !== 'string') return;

  const isDebug = process.env.DEBUG_WS === 'true';
  const opcode = meta?.opcode ?? null;

  let frameType = 'TEXT_OTHER';
  if (opcode === 2) {
    frameType = 'BINARY_BASE64';
    streamingState.diagnostics.wsBinaryFrames += 1;
  } else if (payloadData.startsWith('42[')) {
    frameType = 'SOCKET_IO';
    streamingState.diagnostics.wsJsonFrames += 1;
  } else if (payloadData.startsWith('{') || payloadData.startsWith('[')) {
    frameType = 'JSON';
    streamingState.diagnostics.wsJsonFrames += 1;
  }

  streamingState.diagnostics.wsFramesTotal += 1;
  streamingState.diagnostics.lastWsSample = {
    symbol,
    frameType,
    opcode,
    length: payloadData.length,
    preview: payloadData.slice(0, 80),
    at: new Date().toISOString(),
  };

  let logCounter = wsLogCountMap.get(symbol);
  if (!logCounter) {
    logCounter = { total: 0, unknownJson: 0 };
    wsLogCountMap.set(symbol, logCounter);
  }
  logCounter.total += 1;

  if (isDebug && (logCounter.total <= 10 || logCounter.total % 50 === 0)) {
    const preview = payloadData.length > 150 ? payloadData.slice(0, 150) + '...' : payloadData;
    console.log(
      `📡 [CDP WS ${symbol}] [${frameType} opcode=${opcode ?? '?'} len=${payloadData.length}] ${preview}`
    );
  }

  let targetSymbol = symbol;
  let existing = streamingState.latestOrderbookMap.get(symbol);
  let hasUpdate = false;

  const shouldTryBinary =
    frameType === 'BINARY_BASE64' ||
    (opcode === null && frameType === 'TEXT_OTHER' && /^[A-Za-z0-9+/=]{12,}$/.test(payloadData));

  if (shouldTryBinary) {
    const decoded = decodeStockbitBinaryFrame(payloadData);
    if (!decoded) return;

    if (decoded.symbol && decoded.symbol !== symbol) {
      if (streamingState.latestOrderbookMap.has(decoded.symbol)) {
        targetSymbol = decoded.symbol;
        existing = streamingState.latestOrderbookMap.get(targetSymbol);
      } else {
        return;
      }
    }
    if (!existing) return;

    if (decoded.type === 'ORDERBOOK') {
      if (decoded.side === 'BID') {
        existing.latestBids = decoded.levels;
      } else if (decoded.side === 'OFFER') {
        existing.latestOffers = decoded.levels;
      }
      const merged = mergeBidOfferLevels(existing.latestBids, existing.latestOffers, 10);
      if (merged.length > 0) {
        existing.orderbookList = merged;
        hasUpdate = true;
      }
    } else if (decoded.type === 'PRICE_TICK') {
      if (decoded.lastPrice > 0) {
        existing.lastPrice = Math.round(decoded.lastPrice);
        hasUpdate = true;
      }
      if (decoded.priceChangePct !== null && decoded.priceChangePct !== undefined && !Number.isNaN(decoded.priceChangePct)) {
        existing.priceChangePct = decoded.priceChangePct;
        hasUpdate = true;
      }
    }
  } else {
    // Stockbit juga dapat menggunakan JSON string atau Socket.io packet (misal: '42["orderbook", {...}]')
    let parsedPayload = null;
    try {
      if (frameType === 'SOCKET_IO') {
        const jsonStr = payloadData.slice(2);
        const arr = JSON.parse(jsonStr);
        if (Array.isArray(arr) && arr.length >= 2) {
          parsedPayload = arr[1];
        }
      } else if (frameType === 'JSON') {
        parsedPayload = JSON.parse(payloadData);
      }
    } catch {
      // Format frame non-JSON diabaikan secara elegan (DOM observer aktif)
      return;
    }

    if (!parsedPayload) return;

    // Analisis apakah payload memuat data Orderbook / Price Tick
    const obData = parsedPayload.data || parsedPayload.orderbook || parsedPayload;
    if (!existing) return;

    if (obData.last_price || obData.last || obData.close) {
      const p = Number(obData.last_price || obData.last || obData.close);
      if (!isNaN(p) && p > 0) {
        existing.lastPrice = Math.round(p);
        hasUpdate = true;
      }
    }

    if (obData.change_pct || obData.price_change_pct) {
      const pct = parseFloat(obData.change_pct || obData.price_change_pct);
      if (!isNaN(pct)) {
        existing.priceChangePct = pct;
        hasUpdate = true;
      }
    }

    // Jika payload menyediakan array bid/offer langsung
    if (Array.isArray(obData.bids) || Array.isArray(obData.offers)) {
      const bids = obData.bids || [];
      const offers = obData.offers || [];
      const maxLen = Math.max(bids.length, offers.length);
      const updatedList = [];

      for (let i = 0; i < maxLen; i++) {
        const b = bids[i] || {};
        const o = offers[i] || {};
        updatedList.push({
          level_order: i + 1,
          bidFreq: Number(b.freq || b.frequency || 0),
          bidLot: Number(b.lot || b.volume || 0),
          bidPrice: Number(b.price || 0) || null,
          offerPrice: Number(o.price || 0) || null,
          offerLot: Number(o.lot || o.volume || 0),
          offerFreq: Number(o.freq || o.frequency || 0),
        });
      }

      if (updatedList.length > 0) {
        existing.orderbookList = updatedList;
        hasUpdate = true;
      }
    }

    if (!hasUpdate && isDebug && obData && typeof obData === 'object' && logCounter.unknownJson < 5) {
      logCounter.unknownJson += 1;
      console.log(
        `🔍 [CDP WS ${symbol}] JSON tidak dikenali (#${logCounter.unknownJson}) keys=[${Object.keys(obData).slice(0, 10).join(', ')}]`
      );
    }
  }

  if (hasUpdate && existing) {
    existing.lastFingerprint = buildOrderbookFingerprint(
      existing.lastPrice,
      existing.priceChangePct,
      existing.orderbookList
    );
    existing.lastSource = 'WS';
    existing.wsLastUpdatedAt = Date.now();
    existing.isDirty = true;
    existing.lastUpdated = new Date().toISOString();
    domWarnStateMap.delete(targetSymbol);
    streamingState.diagnostics.wsParsedUpdates += 1;
    emitOrderbookUpdate(targetSymbol, existing);
  }
}

function formatDomOrderbookRows(rawRows) {
  return rawRows.map((r, idx) => ({
    level_order: idx + 1,
    bidFreq: Math.round(parseAbbreviatedNumber(r.bidFreq)),
    bidLot: Math.round(parseAbbreviatedNumber(r.bidLot)),
    bidPrice: Math.round(parseAbbreviatedNumber(r.bidPrice)),
    offerPrice: Math.round(parseAbbreviatedNumber(r.offerPrice)),
    offerLot: Math.round(parseAbbreviatedNumber(r.offerLot)),
    offerFreq: Math.round(parseAbbreviatedNumber(r.offerFreq)),
  }));
}

function recordDomWarning(symbol, warnKey, message) {
  streamingState.diagnostics.lastDomWarning = message;
  const prevWarn = domWarnStateMap.get(symbol);
  if (prevWarn !== warnKey) {
    domWarnStateMap.set(symbol, warnKey);
    console.warn(`⚠️ [DOM Sync] ${message}`);
  }
}

function isWsStreamFresh(state, maxAgeMs = 30000) {
  return (
    state?.lastSource === 'WS' &&
    Array.isArray(state?.orderbookList) &&
    state.orderbookList.length > 0 &&
    Date.now() - (state.wsLastUpdatedAt || 0) < maxAgeMs
  );
}

function applyDomResultToState(symbol, state, domResult, { forceDirty = false, marketSessionFn = getMarketSession } = {}) {
  const wsFresh = isWsStreamFresh(state, 30000);

  if (!domResult || !Array.isArray(domResult.rawRows) || domResult.rawRows.length === 0) {
    if (wsFresh) {
      return { updated: false, changed: false, empty: false };
    }
    streamingState.diagnostics.domEmptyCount += 1;
    recordDomWarning(symbol, 'EMPTY', `[${symbol}] Ekstraksi DOM Orderbook kosong (0 baris)`);
    return { updated: false, changed: false, empty: true };
  }

  const formattedList = formatDomOrderbookRows(domResult.rawRows);
  const domPrice = Math.round(parseAbbreviatedNumber(domResult.lastPriceRaw));
  const nextLastPrice = domPrice > 0 ? domPrice : state.lastPrice;

  let nextPct = state.priceChangePct;
  if (domResult.priceChangePctRaw) {
    const pct = parseFloat(domResult.priceChangePctRaw.replace(/[^0-9.-]/g, ''));
    if (!isNaN(pct)) {
      nextPct = pct;
    }
  }

  // Jangan timpa orderbook WebSocket yang lebih lengkap dengan hasil DOM parsial (mis. 1 baris)
  if (wsFresh && formattedList.length < state.orderbookList.length) {
    if ((state.lastPrice === null || state.lastPrice <= 0) && nextLastPrice > 0) {
      state.lastPrice = nextLastPrice;
    }
    if ((state.priceChangePct === null || state.priceChangePct === undefined) && nextPct !== null && nextPct !== undefined) {
      state.priceChangePct = nextPct;
    }
    if (forceDirty) {
      state.isDirty = true;
    }
    return { updated: false, changed: false, empty: false };
  }

  const nextFingerprint = buildOrderbookFingerprint(nextLastPrice, nextPct, formattedList);
  const changed = state.lastUpdated === null || state.lastFingerprint !== nextFingerprint;
  domWarnStateMap.delete(symbol);

  if (changed || forceDirty) {
    state.lastPrice = nextLastPrice;
    state.priceChangePct = nextPct;
    state.orderbookList = formattedList;
    state.lastFingerprint = nextFingerprint;
    state.isDirty = true;
    state.lastSource = 'DOM';
  }

  if (changed) {
    state.lastUpdated = new Date().toISOString();
    streamingState.diagnostics.domUpdatesEmitted += 1;
    emitOrderbookUpdate(symbol, state, { marketSessionFn });

    if (process.env.DEBUG_WS === 'true') {
      console.log(`🔄 [DOM Sync ${symbol}] Update live: price=${state.lastPrice} rows=${formattedList.length}`);
    }
  }

  return { updated: true, changed, empty: false };
}

/**
 * Pembacaan DOM cepat (Live DOM Observer) untuk mendorong perubahan Orderbook ke SSE
 * secara real-time tanpa menunggu siklus flush MySQL 30 detik.
 * @param {Object} [options={}]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object|null>}
 */
export async function syncLiveOrderbooksFromDom({ _deps = {} } = {}) {
  if (!streamingState.isRunning || streamingState.isSyncingDom || streamingState.isFlushing) {
    return null;
  }

  const {
    extractOrderbookFromPageFn = extractOrderbookFromPage,
    getMarketSessionFn = getMarketSession,
  } = _deps;

  streamingState.isSyncingDom = true;
  streamingState.diagnostics.domSyncTicks += 1;

  const changedSymbols = [];
  const emptySymbols = [];
  const errorSymbols = [];
  let checkedCount = 0;

  try {
    const mapEntries = Array.from(streamingState.latestOrderbookMap.entries());
    await Promise.allSettled(
      mapEntries.map(async ([symbol, state]) => {
        const page = streamingState.pages.get(symbol);
        if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
          return;
        }
        // Jika WebSocket binary aktif dan segar (<15 detik), lewati polling DOM untuk efisiensi CPU
        if (isWsStreamFresh(state, 15000)) {
          return;
        }
        checkedCount += 1;
        try {
          const domResult = await extractOrderbookFromPageFn(page, symbol);
          const applied = applyDomResultToState(symbol, state, domResult, {
            forceDirty: false,
            marketSessionFn: getMarketSessionFn,
          });
          if (applied.empty) emptySymbols.push(symbol);
          else if (applied.changed) changedSymbols.push(symbol);
        } catch (err) {
          errorSymbols.push(symbol);
          streamingState.diagnostics.domErrorCount += 1;
          recordDomWarning(symbol, 'ERROR', `[${symbol}] Error evaluasi DOM: ${err?.message || err}`);
        }
      })
    );

    return {
      checkedCount,
      changedSymbols,
      emptySymbols,
      errorSymbols,
    };
  } finally {
    streamingState.isSyncingDom = false;
  }
}

/**
 * Sinkronisasi dan flushing in-memory orderbook ke database MySQL setiap interval throttling.
 * @param {Object} [options={}]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object|null>}
 */
export async function flushDirtyOrderbooksToDb({ _deps = {} } = {}) {
  if (!streamingState.isRunning || streamingState.isFlushing) return null;

  const {
    extractOrderbookFromPageFn = extractOrderbookFromPage,
    saveOrderbookToStagingFn = null,
    saveStockCaptureFn = null,
    getMarketSessionFn = getMarketSession,
  } = _deps;
  const persistOrderbookFn = saveOrderbookToStagingFn || saveStockCaptureFn || saveOrderbookToStaging;

  streamingState.isFlushing = true;
  const flushStart = performance.now();

  try {
    const mapEntries = Array.from(streamingState.latestOrderbookMap.entries());

    // 1. Sinkronisasi DOM fallback secara paralel dari seluruh tab aktif
    await Promise.allSettled(
      mapEntries.map(async ([symbol, state]) => {
        const page = streamingState.pages.get(symbol);
        if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
          return;
        }
        try {
          const domResult = await extractOrderbookFromPageFn(page, symbol);
          applyDomResultToState(symbol, state, domResult, {
            forceDirty: true,
            marketSessionFn: getMarketSessionFn,
          });
        } catch (err) {
          streamingState.diagnostics.domErrorCount += 1;
          recordDomWarning(symbol, 'ERROR', `[${symbol}] Error evaluasi DOM saat flush: ${err?.message || err}`);
        }
      })
    );

    const entriesToSave = [];
    for (const state of streamingState.latestOrderbookMap.values()) {
      if (state.isDirty && state.orderbookList && state.orderbookList.length > 0) {
        entriesToSave.push(state);
      }
    }

    if (entriesToSave.length === 0) {
      return {
        savedCount: 0,
        savedSymbols: [],
        flushDurationMs: 0,
        flushDurationSeconds: 0,
      };
    }

    // 2. Simpan seluruh emiten dirty ke MySQL secara paralel (connection pool mysql2)
    const savedSymbols = [];
    await Promise.allSettled(
      entriesToSave.map(async (entry) => {
        try {
          const marketSession = getMarketSessionFn();
          await persistOrderbookFn({
            stockCode: entry.symbol,
            lastPrice: entry.lastPrice,
            priceChangePct: entry.priceChangePct,
            captureType: 'ORDERBOOK',
            marketSession,
            orderbookList: entry.orderbookList,
            broksumList: [],
            capturedAt: new Date(),
          });

          entry.isDirty = false;
          streamingState.totalSessionsSaved++;
          savedSymbols.push(entry.symbol);
        } catch (err) {
          console.error(`❌ [Stream Flush Error] Gagal menyimpan Orderbook ${entry.symbol} ke staging:`, err.message);
        }
      })
    );

    if (savedSymbols.length > 0) {
      streamingState.flushCount += 1;
      const elapsedMs = performance.now() - flushStart;
      const flushDurationMs = Math.round(elapsedMs);
      const flushDurationSeconds = Number((elapsedMs / 1000).toFixed(2));

      streamingState.lastFlushDurationMs = flushDurationMs;
      streamingState.lastFlushDurationSeconds = flushDurationSeconds;
      streamingState.lastFlushTime = new Date().toISOString();

      orderbookEvents.emit('flush_complete', {
        flushCount: streamingState.flushCount,
        savedCount: savedSymbols.length,
        savedSymbols,
        flushDurationMs,
        flushDurationSeconds,
        lastFlushTime: streamingState.lastFlushTime,
        totalSessionsSaved: streamingState.totalSessionsSaved,
        marketSession: getMarketSessionFn(),
        diagnostics: { ...streamingState.diagnostics },
      });

      console.log(
        `💾 [Flush #${streamingState.flushCount}] ${savedSymbols.length} emiten (${savedSymbols.join(', ')}) berhasil dicatat ke Staging DB dalam ${flushDurationSeconds.toFixed(2)} detik`
      );

      return {
        savedCount: savedSymbols.length,
        savedSymbols,
        flushDurationMs,
        flushDurationSeconds,
      };
    }

    const elapsedMs = performance.now() - flushStart;
    return {
      savedCount: 0,
      savedSymbols: [],
      flushDurationMs: Math.round(elapsedMs),
      flushDurationSeconds: Number((elapsedMs / 1000).toFixed(2)),
    };
  } finally {
    streamingState.isFlushing = false;
  }
}

/**
 * Pengecekan otomatis jam tutup bursa BEI (WITA)
 */
export function checkMarketClosingTime() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Makassar',
    hour12: false,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
  });
  const parts = formatter.formatToParts(now);
  const getPart = (type) => parts.find((p) => p.type === type)?.value;

  const weekday = getPart('weekday');
  const hour = parseInt(getPart('hour') || '0', 10);
  const minute = parseInt(getPart('minute') || '0', 10);
  const timeInMinutes = hour * 60 + minute;

  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const isOutsideTradingHours = timeInMinutes < 9 * 60 + 55 || timeInMinutes >= 17 * 60 + 16;

  if (isWeekend || isOutsideTradingHours) {
    console.log(
      `⏰ [Stream] Di luar jam perdagangan bursa (${isWeekend ? 'Akhir Pekan' : 'Sebelum 09:55 atau Lewat 17:16 WITA'}). Menghentikan streaming & memfinalisasi staging secara otomatis...`
    );
    stopRealtimeOrderbookStream('MARKET_CLOSED', { finalizeStaging: true, truncateAfterCommit: true }).catch((err) => {
      console.error('❌ Gagal menghentikan/finalisasi stream saat tutup bursa:', err.message);
    });
  }
}

/**
 * Mode 2: Memulai streaming real-time Orderbook via Chrome DevTools Protocol (CDP) WebSocket
 * dengan inisialisasi tab paralel maksimal 4 tab aktif dan staggered start 500-1000 ms.
 *
 * @param {Array<string>} [symbols=[]] - Daftar kode emiten yang akan dipantau
 * @param {Object} [options={}]
 * @param {number} [options.intervalMs=30000] - Interval throttling penyimpanan (default 30 detik)
 * @param {boolean} [options.headless=true]
 * @param {number|null} [options.maxSymbols=null]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function startRealtimeOrderbookStream(
  symbols = [],
  { intervalMs = 30000, domPollMs = null, headless = true, maxSymbols: overrideMaxSymbols = null, _deps = {} } = {}
) {
  if (streamingState.isRunning) {
    return {
      status: 'already_running',
      message: 'Streaming real-time Orderbook sudah berjalan aktif',
      monitoredSymbols: streamingState.monitoredSymbols,
      totalSessionsSaved: streamingState.totalSessionsSaved,
      lastFlushTime: streamingState.lastFlushTime,
      maxConcurrentTabs: streamingState.maxConcurrentTabs,
      startupDurationSeconds: streamingState.startupDurationSeconds,
      lastFlushDurationMs: streamingState.lastFlushDurationMs,
      domPollMs: streamingState.domPollMs,
      diagnostics: { ...streamingState.diagnostics },
    };
  }

  const {
    findChromeExecutableFn = findChromeExecutable,
    openBrowserSessionFn = openBrowserSession,
    closeBrowserSessionFn = closeBrowserSession,
    setupScraperPageFn = setupScraperPage,
    applyCookiesFn = applyCookies,
    getWatchlistSymbolsFn = getWatchlistSymbols,
    ensurePageAuthenticatedFn = ensurePageAuthenticated,
    staggerRangeMs = [500, 1000],
    settleDelayMs = 1200,
  } = _deps;

  const maxConcurrentTabs = getMaxStreamSymbols(process.env, overrideMaxSymbols);
  const configuredIntervalMs = Number(process.env.STREAM_INTERVAL_MS) || intervalMs || 30000;
  const configuredDomPollMs = resolveLiveDomPollMs(domPollMs);
  const startupStart = performance.now();

  console.log(`\n=============================================================`);
  console.log(`🚀 [Mode 2] Memulai Real-Time Orderbook Stream via CDP WebSocket (Paralel)`);
  console.log(
    `   Sampling DB: ${configuredIntervalMs / 1000}s | Live DOM Sync: ${configuredDomPollMs > 0 ? `${configuredDomPollMs}ms` : 'OFF'} | Max Tab: ${maxConcurrentTabs}`
  );
  console.log(`=============================================================`);

  // Luncurkan browser Chromium atau hubungkan ke Chrome aktif (CHROME_BROWSER_URL)
  const realChromePath = findChromeExecutableFn();
  const { browser, isConnected } = await openBrowserSessionFn({
    headless,
    executablePath: realChromePath,
    extraArgs: ['--disable-accelerated-2d-canvas', '--window-size=1600,900'],
  });

  streamingState.browser = browser;
  streamingState.isConnectedBrowser = isConnected;
  streamingState.isRunning = true;
  streamingState.isFlushing = false;
  streamingState.isSyncingDom = false;
  streamingState.flushCount = 0;
  streamingState.intervalMs = configuredIntervalMs;
  streamingState.domPollMs = configuredDomPollMs;
  streamingState.maxConcurrentTabs = maxConcurrentTabs;
  streamingState.startTime = new Date().toISOString();
  streamingState.lastFlushTime = null;
  streamingState.startupDurationMs = null;
  streamingState.startupDurationSeconds = null;
  streamingState.lastFlushDurationMs = null;
  streamingState.lastFlushDurationSeconds = null;
  streamingState.totalSessionsSaved = 0;
  streamingState.monitoredSymbols = [];
  streamingState.pages.clear();
  streamingState.cdpClients.clear();
  streamingState.latestOrderbookMap.clear();
  clearEmitThrottleTimers();
  resetStreamDiagnostics();

  try {
    // 1. Tentukan daftar target emiten
    let targetSymbols = Array.isArray(symbols) && symbols.length > 0 ? symbols : null;
    if (!targetSymbols) {
      const initPage = await setupScraperPageFn(browser, {
        isConnected,
        viewport: null,
        blockHeavyResources: true,
      });
      try {
        const hasCookies = isConnected ? true : await applyCookiesFn(initPage);
        if (!hasCookies) {
          throw new Error('Sesi cookies.json diperlukan untuk membaca watchlist Stockbit.');
        }
        targetSymbols = await getWatchlistSymbolsFn(initPage);
      } finally {
        await closePagesCleanly([initPage]);
      }
    }

    const normalizedSymbols = Array.from(
      new Set(
        (Array.isArray(targetSymbols) ? targetSymbols : [])
          .map((s) => (typeof s === 'string' ? s.toUpperCase().trim() : ''))
          .filter(Boolean)
      )
    );

    let skippedSymbols = [];
    if (normalizedSymbols.length > maxConcurrentTabs) {
      skippedSymbols = normalizedSymbols.slice(maxConcurrentTabs);
      targetSymbols = normalizedSymbols.slice(0, maxConcurrentTabs);
      console.warn(
        `⚠️ [Stream Limit] Diminta ${normalizedSymbols.length} emiten, namun batas maksimal adalah ${maxConcurrentTabs} tab paralel. Emiten tidak diikutsertakan (${skippedSymbols.length}): ${skippedSymbols.join(', ')}`
      );
    } else {
      targetSymbols = normalizedSymbols;
    }

    console.log(`🎯 Emiten yang dipantau real-time (${targetSymbols.length} tab): ${targetSymbols.join(', ')}`);

    // 2. Buka seluruh tab secara paralel dengan staggered start 500-1000 ms dan CDPSession independen
    const staggerDelays = buildStaggeredDelays(targetSymbols.length, staggerRangeMs);
    let authAbortError = null;

    await Promise.allSettled(
      targetSymbols.map(async (symbol, idx) => {
        const delayMs = staggerDelays[idx] || 0;
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (authAbortError) return;

        let page = null;
        let client = null;
        try {
          page = await setupScraperPageFn(browser, {
            isConnected,
            viewport: { width: 1440, height: 900 },
            blockHeavyResources: true,
          });

          if (!isConnected) {
            await applyCookiesFn(page);
          }

          // Aktifkan Chrome DevTools Protocol Session independen per tab
          client = await page.createCDPSession();
          await client.send('Network.enable');

          // Dengarkan streaming WebSocket frames terikat ke symbol ini
          client.on('Network.webSocketFrameReceived', (params) => {
            const payloadData = params?.response?.payloadData;
            handleWebSocketFrame(symbol, payloadData, { opcode: params?.response?.opcode });
          });

          streamingState.pages.set(symbol, page);
          streamingState.cdpClients.set(symbol, client);

          // Inisialisasi state in-memory
          streamingState.latestOrderbookMap.set(symbol, {
            symbol,
            lastPrice: null,
            priceChangePct: null,
            orderbookList: [],
            latestBids: [],
            latestOffers: [],
            wsLastUpdatedAt: 0,
            isDirty: false,
            lastUpdated: null,
            lastFingerprint: null,
            lastSource: null,
          });

          const url = `https://stockbit.com/symbol/${symbol}`;
          console.log(`🌐 [Stream Tab #${idx + 1}] Membuka ${symbol}: ${url}`);
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });

          if (isAuthFlowUrl(page.url())) {
            await ensurePageAuthenticatedFn(page, url);
          }

          if (typeof page.waitForSelector === 'function') {
            try {
              await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
            } catch {
              if (isAuthFlowUrl(page.url())) {
                await ensurePageAuthenticatedFn(page, url);
              }
            }
          }

          if (settleDelayMs > 0) {
            await new Promise((r) => setTimeout(r, settleDelayMs));
          }
        } catch (tabErr) {
          streamingState.pages.delete(symbol);
          streamingState.cdpClients.delete(symbol);
          streamingState.latestOrderbookMap.delete(symbol);

          if (client && typeof client.detach === 'function') {
            try {
              await client.detach();
            } catch {}
          }
          await closePagesCleanly([page]);

          if (isSessionAuthError(tabErr)) {
            tabErr.isAuthError = true;
            tabErr.statusCode = 401;
            if (!authAbortError) {
              authAbortError = tabErr;
            }
            return;
          }

          console.error(`❌ [Stream Tab Error] Gagal menyiapkan tab ${symbol}:`, tabErr.message);
        }
      })
    );

    if (authAbortError) {
      throw authAbortError;
    }

    const activeSymbols = targetSymbols.filter((symbol) => streamingState.pages.has(symbol));
    if (targetSymbols.length > 0 && activeSymbols.length === 0) {
      throw new Error('Tidak ada tab streaming Orderbook yang berhasil diinisialisasi.');
    }

    streamingState.monitoredSymbols = activeSymbols;

    // 3. Lakukan evaluasi & flush snapshot awal agar startupDuration mengukur hingga data awal tersimpan
    await flushDirtyOrderbooksToDb({ _deps });

    const startupElapsedMs = performance.now() - startupStart;
    streamingState.startupDurationMs = Math.round(startupElapsedMs);
    streamingState.startupDurationSeconds = Number((startupElapsedMs / 1000).toFixed(2));

    console.log(
      `✅ [Stream Startup] ${activeSymbols.length} tab paralel siap & snapshot awal diproses dalam ${streamingState.startupDurationSeconds.toFixed(2)} detik`
    );

    // 4. Jalankan satu timer throttling global (default 30 detik) untuk flush DB
    streamingState.intervalTimer = setInterval(() => {
      flushDirtyOrderbooksToDb({ _deps }).catch((e) => console.error('Error saat flush 30s:', e.message));
    }, streamingState.intervalMs);

    // 4b. Jalankan Live DOM Observer cepat (default 750ms) untuk push instan ke SSE
    if (configuredDomPollMs > 0) {
      streamingState.domSyncTimer = setInterval(() => {
        syncLiveOrderbooksFromDom({ _deps }).catch((e) =>
          console.error('Error saat live DOM sync:', e.message)
        );
      }, configuredDomPollMs);
      if (typeof streamingState.domSyncTimer.unref === 'function') {
        streamingState.domSyncTimer.unref();
      }
    }

    // 5. Jalankan timer pengecekan jam tutup bursa setiap 1 menit
    streamingState.marketCheckTimer = setInterval(() => {
      checkMarketClosingTime();
    }, 60000);

    orderbookEvents.emit('stream_status', getRealtimeOrderbookStatus());

    return {
      status: 'started',
      message: 'Streaming real-time Orderbook berhasil dimulai',
      monitoredSymbols: activeSymbols,
      skippedSymbols,
      intervalSeconds: streamingState.intervalMs / 1000,
      domPollMs: streamingState.domPollMs,
      startTime: streamingState.startTime,
      maxConcurrentTabs: streamingState.maxConcurrentTabs,
      startupDurationMs: streamingState.startupDurationMs,
      startupDurationSeconds: streamingState.startupDurationSeconds,
      lastFlushDurationMs: streamingState.lastFlushDurationMs,
      diagnostics: { ...streamingState.diagnostics },
    };
  } catch (err) {
    console.error('❌ Gagal memulai Real-Time Orderbook Stream:', err.message);
    const reason = isSessionAuthError(err) ? 'AUTH_ERROR' : 'START_ERROR';
    await stopRealtimeOrderbookStream(reason, { _deps: { closeBrowserSessionFn } });
    throw err;
  }
}

/**
 * Menghentikan layanan streaming real-time Orderbook secara aman (Graceful Shutdown)
 * @param {string} [reason='MANUAL']
 * @param {Object} [options={}]
 * @param {boolean} [options.finalizeStaging=false]
 * @param {boolean} [options.truncateAfterCommit=true]
 * @param {Object} [options._deps={}]
 */
export async function stopRealtimeOrderbookStream(
  reason = 'MANUAL',
  { finalizeStaging = false, truncateAfterCommit = true, _deps = {} } = {}
) {
  const {
    closeBrowserSessionFn = closeBrowserSession,
    finalizeOrderbookStagingFn = finalizeOrderbookStaging,
  } = _deps;

  if (!streamingState.isRunning) {
    if (finalizeStaging) {
      const stagingFinalization = await finalizeOrderbookStagingFn({ truncateAfterCommit });
      return {
        status: 'not_running',
        message: 'Streaming tidak sedang berjalan',
        stagingFinalization,
      };
    }
    return {
      status: 'not_running',
      message: 'Streaming tidak sedang berjalan',
    };
  }

  console.log(`🛑 Menghentikan Real-Time Orderbook Stream (Alasan: ${reason})...`);

  // Bersihkan interval timer
  if (streamingState.intervalTimer) {
    clearInterval(streamingState.intervalTimer);
    streamingState.intervalTimer = null;
  }
  if (streamingState.domSyncTimer) {
    clearInterval(streamingState.domSyncTimer);
    streamingState.domSyncTimer = null;
  }
  if (streamingState.marketCheckTimer) {
    clearInterval(streamingState.marketCheckTimer);
    streamingState.marketCheckTimer = null;
  }

  // Flush data tersisa ke database staging (lewati jika gagal startup atau sesi 401)
  if (reason !== 'START_ERROR' && reason !== 'AUTH_ERROR') {
    try {
      console.log('💾 Menyimpan sisa buffer terakhir ke Staging DB...');
      await flushDirtyOrderbooksToDb({ _deps });
    } catch (err) {
      console.error('Gagal menyimpan sisa buffer:', err.message);
    }
  }

  // Detach seluruh CDP sessions secara paralel
  const cdpClients = Array.from(streamingState.cdpClients.values());
  await Promise.allSettled(
    cdpClients.map((client) => (client && typeof client.detach === 'function' ? client.detach() : Promise.resolve()))
  );
  streamingState.cdpClients.clear();

  // Tutup seluruh tab streaming secara paralel
  const activePages = Array.from(streamingState.pages.values());
  await closePagesCleanly(activePages);
  streamingState.pages.clear();

  // Tutup browser atau putus koneksi jika mode remote debugging
  if (streamingState.browser) {
    await closeBrowserSessionFn(streamingState.browser, streamingState.isConnectedBrowser, []);
    streamingState.browser = null;
    streamingState.isConnectedBrowser = false;
  }

  streamingState.isRunning = false;
  streamingState.isFlushing = false;
  streamingState.isSyncingDom = false;
  clearEmitThrottleTimers();
  wsLogCountMap.clear();
  domWarnStateMap.clear();
  orderbookEvents.emit('stream_status', getRealtimeOrderbookStatus());
  console.log('✅ Real-Time Orderbook Stream berhasil dihentikan secara bersih.');

  let stagingFinalization = null;
  if (finalizeStaging && reason !== 'START_ERROR' && reason !== 'AUTH_ERROR') {
    stagingFinalization = await finalizeOrderbookStagingFn({ truncateAfterCommit });
    console.log(
      `📦 [ETL Finalize] ${stagingFinalization.stagingRowsProcessed} baris staging -> ${stagingFinalization.summaryGroupsUpserted} ringkasan sesi (Truncated: ${stagingFinalization.isTruncated}) dalam ${stagingFinalization.durationSeconds}s`
    );
  }

  return {
    status: 'stopped',
    message: 'Layanan streaming Orderbook telah dihentikan',
    reason,
    totalSessionsSaved: streamingState.totalSessionsSaved,
    lastFlushTime: streamingState.lastFlushTime,
    lastFlushDurationMs: streamingState.lastFlushDurationMs,
    ...(stagingFinalization ? { stagingFinalization } : {}),
  };
}

/**
 * Mengambil status terkini dari streaming real-time Orderbook
 */
export function getRealtimeOrderbookStatus() {
  return {
    isRunning: streamingState.isRunning,
    monitoredSymbols: streamingState.monitoredSymbols,
    intervalSeconds: streamingState.intervalMs / 1000,
    domPollMs: streamingState.domPollMs,
    startTime: streamingState.startTime,
    lastFlushTime: streamingState.lastFlushTime,
    totalSessionsSaved: streamingState.totalSessionsSaved,
    activeTabs: streamingState.pages.size,
    maxConcurrentTabs: streamingState.maxConcurrentTabs || getMaxStreamSymbols(),
    startupDurationMs: streamingState.startupDurationMs,
    startupDurationSeconds: streamingState.startupDurationSeconds,
    lastFlushDurationMs: streamingState.lastFlushDurationMs,
    lastFlushDurationSeconds: streamingState.lastFlushDurationSeconds,
    flushCount: streamingState.flushCount,
    marketSession: getMarketSession(),
    diagnostics: { ...streamingState.diagnostics },
  };
}

// Alias fungsi
export const getStreamStatus = getRealtimeOrderbookStatus;

// Tangani sinyal sistem untuk graceful shutdown jika stream sedang aktif
process.on('SIGINT', async () => {
  if (streamingState.isRunning) {
    console.log('\n🛑 Menerima sinyal SIGINT...');
    await stopRealtimeOrderbookStream('SIGINT');
  }
  process.exit(0);
});

process.on('SIGTERM', async () => {
  if (streamingState.isRunning) {
    console.log('\n🛑 Menerima sinyal SIGTERM...');
    await stopRealtimeOrderbookStream('SIGTERM');
  }
  process.exit(0);
});
