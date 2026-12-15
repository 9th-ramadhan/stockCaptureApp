/**
 * ============================================================================
 * PUPPETEER SERVICE FACADE
 * ============================================================================
 * Berkas ini bertindak sebagai Facade arsitektural (mirip Facade pada Laravel)
 * yang mengagregasikan dan me-re-export seluruh sub-service Puppeteer & Scraper.
 *
 * Pemisahan Tanggung Jawab (Separation of Concerns):
 * 1. browserService.js            -> Deteksi binary Chromium & environment browser
 * 2. authCookieService.js         -> Manajemen cookies.json, auto-login modal, dan autentikasi
 * 3. brokerSummaryScraperService.js -> Scraper khusus Broker Summary (Mode 1 Batch Harian)
 * 4. orderbookScraperService.js   -> Scraper khusus antrean Orderbook (Snapshot/Fallback) & Watchlist
 * 5. orderbookStreamService.js    -> WebSocket CDP listener, State Machine, & Throttling (Mode 2)
 * 6. formatters.js & helper       -> Utilitas angka, regex tanggal, dan jam bursa
 *
 * Dengan pola ini, seluruh pemanggil eksternal (controller, script runner, cron)
 * tetap memiliki backward compatibility 100% tanpa risiko breaking changes.
 */

// 1. Re-export Utilitas Format & Jadwal Bursa
export {
  randomDelay,
  parseAbbreviatedNumber,
  parseTradeDate,
} from '../utils/formatters.js';

export {
  getMarketSession,
  getWitaDateString,
  getWitaDateTimeString,
  generateTradingDates,
  validateAndResolveDateRange,
} from '../utils/marketScheduleHelper.js';

export {
  decodeStockbitBinaryFrame,
  parseOrderbookPipeString,
  mergeBidOfferLevels,
} from '../utils/stockbitProtoDecoder.js';

// 2. Re-export Browser & Autentikasi / Cookies
export {
  DEFAULT_SCRAPER_USER_AGENT,
  HARD_MAX_CONCURRENT_TABS,
  DEFAULT_MAX_CONCURRENT_TABS,
  BLOCKED_RESOURCE_TYPES,
  resolveConcurrencyLimit,
  getMaxConcurrentTabs,
  getMaxStreamSymbols,
  enableHeavyResourceBlocking,
  isSessionAuthError,
  buildStaggeredDelays,
  findChromeExecutable,
  buildBrowserArgs,
  getBrowserConnectUrl,
  openBrowserSession,
  setupScraperPage,
  closePagesCleanly,
  closeBrowserSession,
  formatParallelBatchLog,
  runParallelTabWorkerPool,
} from './browserService.js';

export {
  DEFAULT_COOKIES_PATHS,
  normalizeCookies,
  loadCookies,
  applyCookies,
  isStockbitUrl,
  isAuthFlowUrl,
  hasValidAuthenticatedCookies,
  hasVisibleLoginOrOtpPrompt,
  inspectPageSessionState,
  isPageSessionReady,
  waitForLoginCompletion,
  promptManualLoginAndRefreshCookies,
  ensurePageAuthenticated,
  saveLoginSession,
} from './authCookieService.js';

// 3. Re-export Scraper Orderbook & Watchlist
export {
  getWatchlistSymbols,
  parseOrderbookApiResponse,
  extractOrderbookFromPage,
  extractOrderbookOnly,
  captureOrderbookSnapshotOnly,
} from './orderbookScraperService.js';

// 4. Re-export Scraper Broker Summary
export {
  parseBroksumApiResponse,
  openSymbolPageForBroksum,
  extractBrokerSummaryForDate,
  extractBrokerSummaryOnly,
  captureBrokerSummaryOnly,
} from './brokerSummaryScraperService.js';

// 5. Re-export Streaming Real-Time Orderbook (Mode 2)
export {
  streamingState,
  orderbookEvents,
  buildOrderbookFingerprint,
  buildOrderbookUpdatePayload,
  emitOrderbookUpdate,
  clearEmitThrottleTimers,
  resetStreamDiagnostics,
  getLiveOrderbookSnapshot,
  syncLiveOrderbooksFromDom,
  handleWebSocketFrame,
  flushDirtyOrderbooksToDb,
  checkMarketClosingTime,
  startRealtimeOrderbookStream,
  stopRealtimeOrderbookStream,
  getRealtimeOrderbookStatus,
  getStreamStatus,
} from './orderbookStreamService.js';

// 6. Re-export Trading Saham Stockbit (Buy/Sell, Amend/Cancel, Status Akun, Portfolio, Orders)
export {
  DEFAULT_BUY_FEE_RATE,
  DEFAULT_SELL_FEE_RATE,
  withTradeLock,
  normalizeStockSymbol,
  normalizeOrderId,
  normalizePriceMode,
  getIdxTickSize,
  snapPriceToIdxTick,
  calculateBreakEvenSellPrice,
  validateSellAntiLoss,
  validateOrderParams,
  validateAmendOrderParams,
  findManageableOrder,
  resolveHakaHakiPrice,
  validateAraArbBounds,
  validateBuyBalanceSufficiency,
  normalizeAccountTypeInput,
  detectTradingAccountStatusFromSignals,
  checkAccountTypeGuard,
  parsePortfolioApiPayload,
  parsePortfolioDomSnapshot,
  parseOrdersApiPayload,
  validateSellEligibility,
  getTradingSymbolQuote,
  getTradingAccountStatus,
  switchTradingAccount,
  getTradingPortfolio,
  getTradingOrders,
  syncTradingOrders,
  executeBuyOrder,
  executeSellOrder,
  executeAmendOrder,
  executeCancelOrder,
} from './stockbitTradeService.js';

// Internal imports untuk alur kerja legacy
import { parseAbbreviatedNumber, randomDelay } from '../utils/formatters.js';
import { applyCookies } from './authCookieService.js';
import { openBrowserSession, setupScraperPage, closeBrowserSession } from './browserService.js';
import { getWatchlistSymbols, extractOrderbookFromPage } from './orderbookScraperService.js';
import { extractBrokerSummaryOnly } from './brokerSummaryScraperService.js';

/* ============================================================================
 * BAGIAN: WORKFLOW LAMA (BACKWARD COMPATIBILITY)
 * ============================================================================ */

/**
 * Ekstraksi Orderbook dan Broker Summary lengkap (Workflow sebelumnya)
 * @param {import('puppeteer').Page} page
 * @param {string} symbol
 */
export async function scrapeStockDetail(page, symbol) {
  const broksumData = await extractBrokerSummaryOnly(page, symbol);
  const orderbookData = await extractOrderbookFromPage(page, symbol);

  let formattedOrderbook = [];
  if (orderbookData && orderbookData.rawRows) {
    formattedOrderbook = orderbookData.rawRows.map((row, index) => ({
      level_order: index + 1,
      bidFreq: Math.round(parseAbbreviatedNumber(row.bidFreq)),
      bidLot: Math.round(parseAbbreviatedNumber(row.bidLot)),
      bidPrice: Math.round(parseAbbreviatedNumber(row.bidPrice)),
      offerPrice: Math.round(parseAbbreviatedNumber(row.offerPrice)),
      offerLot: Math.round(parseAbbreviatedNumber(row.offerLot)),
      offerFreq: Math.round(parseAbbreviatedNumber(row.offerFreq)),
    }));
  }

  return {
    stockCode: symbol.toUpperCase().trim(),
    lastPrice: broksumData.lastPrice,
    priceChangePct: broksumData.priceChangePct,
    tradeDate: broksumData.tradeDate,
    capturedAt: new Date().toISOString(),
    orderbookList: formattedOrderbook,
    broksumList: broksumData.broksumList,
  };
}

/**
 * Workflow gabungan lama untuk scraping watchlist
 */
export async function captureWatchlistWorkflow({
  symbols = null,
  limit = null,
  headless = true,
  onStockCaptured = null,
} = {}) {
  let browser;
  let page;
  let isConnected = false;
  const startTime = Date.now();
  const successList = [];
  const failedList = [];

  try {
    ({ browser, isConnected } = await openBrowserSession({
      headless,
      extraArgs: ['--window-size=1920,1080'],
    }));

    page = await setupScraperPage(browser, {
      isConnected,
      viewport: { width: 1920, height: 1080 },
    });

    const hasCookies = isConnected ? true : await applyCookies(page);
    let targetSymbols = symbols;
    if (!targetSymbols || targetSymbols.length === 0) {
      if (!hasCookies) {
        throw new Error('File cookies.json diperlukan untuk membaca watchlist.');
      }
      targetSymbols = await getWatchlistSymbols(page);
    }

    if (limit && Number(limit) > 0) {
      targetSymbols = targetSymbols.slice(0, Number(limit));
    }

    for (let i = 0; i < targetSymbols.length; i++) {
      const symbol = targetSymbols[i].toUpperCase().trim();
      try {
        const stockData = await scrapeStockDetail(page, symbol);
        let saveResult = null;
        if (typeof onStockCaptured === 'function') {
          saveResult = await onStockCaptured(stockData);
        }
        successList.push({
          symbol,
          lastPrice: stockData.lastPrice,
          priceChangePct: stockData.priceChangePct,
          tradeDate: stockData.tradeDate,
          orderbookCount: stockData.orderbookList.length,
          broksumCount: stockData.broksumList.length,
          sessionId: saveResult?.sessionId || null,
        });
      } catch (err) {
        failedList.push({ symbol, error: err.message });
      }

      if (i < targetSymbols.length - 1) {
        await randomDelay(1500, 3000);
      }
    }

    const durationSeconds = ((Date.now() - startTime) / 1000).toFixed(2);
    return {
      success: true,
      durationSeconds: Number(durationSeconds),
      totalProcessed: targetSymbols.length,
      successCount: successList.length,
      failedCount: failedList.length,
      successList,
      failedList,
    };
  } finally {
    if (browser) {
      await closeBrowserSession(browser, isConnected, isConnected && page ? [page] : []);
    }
  }
}

/**
 * Capture 1 emiten tunggal (kompatibilitas lama)
 */
export async function captureSingleStock(stockCode, headless = true) {
  let browser;
  let page;
  let isConnected = false;
  try {
    ({ browser, isConnected } = await openBrowserSession({
      headless,
      extraArgs: ['--window-size=1920,1080'],
    }));
    page = await setupScraperPage(browser, {
      isConnected,
      viewport: { width: 1920, height: 1080 },
    });
    if (!isConnected) {
      await applyCookies(page);
    }
    return await scrapeStockDetail(page, stockCode);
  } finally {
    if (browser) {
      await closeBrowserSession(browser, isConnected, isConnected && page ? [page] : []);
    }
  }
}
