import { performance } from 'perf_hooks';
import { saveStockCapture } from '../models/stockModel.js';
import { getMarketSession } from '../utils/marketScheduleHelper.js';
import { parseAbbreviatedNumber } from '../utils/formatters.js';
import { applyCookies, ensurePageAuthenticated, isAuthFlowUrl } from './authCookieService.js';
import { decodeStockbitBinaryFrame, mergeBidOfferLevels } from '../utils/stockbitProtoDecoder.js';
import {
  openBrowserSession,
  setupScraperPage,
  closeBrowserSession,
  closePagesCleanly,
  getMaxConcurrentTabs,
  runParallelTabWorkerPool,
  formatParallelBatchLog,
} from './browserService.js';

/**
 * Ekstraksi daftar kode emiten dari tabel Watchlist Stockbit
 * @param {import('puppeteer').Page} page
 * @returns {Promise<Array<string>>}
 */
export async function getWatchlistSymbols(page) {
  const wlStart = performance.now();
  console.log('📋 Mengambil daftar emiten dari https://stockbit.com/watchlist...');

  await page.goto('https://stockbit.com/watchlist', {
    waitUntil: 'domcontentloaded',
    timeout: 30000,
  });

  // Jika dialihkan ke halaman login / OTP (cookies kedaluwarsa)
  if (isAuthFlowUrl(page.url())) {
    await ensurePageAuthenticated(page, 'https://stockbit.com/watchlist');
  }

  try {
    await page.waitForSelector('tbody.ant-table-tbody tr.ant-table-row', { timeout: 25000 });
  } catch {
    if (isAuthFlowUrl(page.url())) {
      await ensurePageAuthenticated(page, 'https://stockbit.com/watchlist');
      await page.waitForSelector('tbody.ant-table-tbody tr.ant-table-row', { timeout: 25000 });
    } else {
      throw new Error('Gagal memuat baris data watchlist Stockbit (timeout 25 detik).');
    }
  }

  await new Promise((r) => setTimeout(r, 800));

  const symbols = await page.evaluate(() => {
    const links = Array.from(document.querySelectorAll('tbody.ant-table-tbody a[href*="/symbol/"]'));
    const stockCodes = links
      .map((a) => {
        const href = a.getAttribute('href') || '';
        const match = href.match(/\/symbol\/([A-Za-z0-9]+)/);
        return match ? match[1].toUpperCase() : null;
      })
      .filter(Boolean);

    if (stockCodes.length > 0) {
      return Array.from(new Set(stockCodes));
    }

    const rows = Array.from(document.querySelectorAll('tbody.ant-table-tbody tr.ant-table-row'));
    const result = [];
    for (const row of rows) {
      if (row.classList.contains('ant-table-measure-row')) continue;
      const firstCell = row.querySelector('td.ant-table-cell-fix-left') || row.children[0];
      if (!firstCell) continue;
      const codeWrapper = firstCell.querySelector('div[class*="sc-c5bdc04d"]') || firstCell;
      const text = (codeWrapper.innerText || codeWrapper.textContent || '').trim();
      if (text) {
        const match = text.match(/^[A-Z0-9]{4,6}/);
        if (match) result.push(match[0]);
      }
    }
    return Array.from(new Set(result));
  });

  const wlSeconds = ((performance.now() - wlStart) / 1000).toFixed(2);
  console.log(`✅ Ditemukan ${symbols.length} emiten pada watchlist dalam ${wlSeconds} detik: ${symbols.join(', ')}`);
  return symbols;
}

/**
 * Ekstraksi baris antrean Orderbook dari DOM halaman aktif (mendukung 10 level)
 * @param {import('puppeteer').Page} page
 * @param {string} symbol
 * @returns {Promise<Object|null>}
 */
export async function extractOrderbookFromPage(page, symbol) {
  try {
    return await page.evaluate(() => {
      const main = document.querySelector('main#main-container') || document.body;
      let lastPriceRaw = '0';
      let priceChangePctRaw = '0';
      const rawRows = [];

      // 1. Ekstrak Header Harga
      const priceRegex = /([0-9.,]+)\s+([+-]?[0-9.,]+)\s+\(([+-]?[0-9.,]+%)\)/;
      const match = (main.innerText || '').match(priceRegex);
      if (match) {
        lastPriceRaw = match[1];
        priceChangePctRaw = match[3];
      }

      // 2. Cari kontainer Orderbook
      const allDivs = Array.from(main.querySelectorAll('div, section, table'));
      const obContainer = allDivs.find((el) => {
        const text = el.innerText || '';
        return (
          text.includes('Freq') &&
          text.includes('Lot') &&
          text.includes('Bid') &&
          text.includes('Offer') &&
          text.length < 5000
        );
      });

      if (obContainer) {
        let parentCard = obContainer;
        for (let i = 0; i < 4 && parentCard.parentElement; i++) {
          parentCard = parentCard.parentElement;
        }

        // Cari semua baris yang memuat 6 kolom antrean (Freq, Lot, Bid, Offer, Lot, Freq)
        const candidates = Array.from(parentCard.querySelectorAll('tr, div'));
        for (const d of candidates) {
          if (d.children.length === 6) {
            const cells = Array.from(d.children);
            const texts = cells.map((c) => (c.innerText || '').trim());
            const rowText = texts.join(' ').toLowerCase();

            // Abaikan header dan baris total
            if (rowText.includes('freq') || rowText.includes('total') || rowText.includes('lot') || rowText.includes('bid')) {
              continue;
            }

            // Cek apakah kolom 2 (bid price) atau kolom 3 (offer price) berupa angka harga valid
            const bidPriceVal = texts[2].replace(/[^0-9]/g, '');
            const offerPriceVal = texts[3].replace(/[^0-9]/g, '');
            const isPriceRow = (bidPriceVal.length > 0 && Number(bidPriceVal) > 0) || (offerPriceVal.length > 0 && Number(offerPriceVal) > 0);

            // Cek class atau data attribute
            const attrString = cells.map((c) => (c.getAttribute('data-cy') || '') + ' ' + (c.className || '')).join(' ').toLowerCase();
            const hasCyOrBidOffer = attrString.includes('bid') || attrString.includes('offer') || isPriceRow;

            if (isPriceRow && hasCyOrBidOffer) {
              rawRows.push({
                bidFreq: texts[0] || '0',
                bidLot: texts[1] || '0',
                bidPrice: texts[2] || '0',
                offerPrice: texts[3] || '0',
                offerLot: texts[4] || '0',
                offerFreq: texts[5] || '0',
              });
            }
          }
        }

        // Alternatif jika ada data-cy spesifik Stockbit
        if (rawRows.length === 0) {
          const bidButtons = Array.from(parentCard.querySelectorAll('[data-cy*="bid"], [data-cy*="Bid"]'));
          for (const btn of bidButtons) {
            let row = btn.parentElement;
            while (row && row.children.length !== 6 && row !== parentCard) {
              row = row.parentElement;
            }
            if (row && row.children.length === 6) {
              const texts = Array.from(row.children).map((c) => (c.innerText || '').trim());
              const rowText = texts.join(' ').toLowerCase();
              if (!rowText.includes('freq') && !rowText.includes('total')) {
                const isDuplicate = rawRows.some((r) => r.bidPrice === texts[2] && r.offerPrice === texts[3]);
                if (!isDuplicate) {
                  rawRows.push({
                    bidFreq: texts[0] || '0',
                    bidLot: texts[1] || '0',
                    bidPrice: texts[2] || '0',
                    offerPrice: texts[3] || '0',
                    offerLot: texts[4] || '0',
                    offerFreq: texts[5] || '0',
                  });
                }
              }
            }
          }
        }
      }

      return {
        lastPriceRaw,
        priceChangePctRaw,
        rawRows,
      };
    });
  } catch (err) {
    return null;
  }
}

function toNumericValue(raw) {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[,\s]/g, '');
    return cleaned === '' ? NaN : Number(cleaned);
  }
  return Number(raw);
}

/**
 * Mem-parsing payload JSON response API Orderbook Stockbit (misal company-price-feed/v2/orderbook)
 * @param {any} payload
 * @returns {{ lastPrice: number|null, priceChangePct: number|null, orderbookList: Array<Object> } | null}
 */
export function parseOrderbookApiResponse(payload) {
  if (!payload || typeof payload !== 'object') return null;

  const root = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const book = root.orderbook && typeof root.orderbook === 'object' ? root.orderbook : root;
  const rawBids = Array.isArray(book.bid) ? book.bid : Array.isArray(book.bids) ? book.bids : [];
  const rawOffers = Array.isArray(book.offer) ? book.offer : Array.isArray(book.offers) ? book.offers : [];

  const mapSide = (items) =>
    items
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const price = toNumericValue(item.price ?? 0);
        if (!Number.isFinite(price) || price <= 0) return null;
        const freq = toNumericValue(item.que_num ?? item.freq ?? item.frequency ?? 0);
        let lot = 0;
        if (item.lot !== undefined && item.lot !== null) {
          lot = Math.round(toNumericValue(item.lot) || 0);
        } else if (item.volume !== undefined && item.volume !== null) {
          lot = Math.round((toNumericValue(item.volume) || 0) / 100);
        }
        return {
          price: Math.round(price),
          freq: Number.isFinite(freq) && freq >= 0 ? Math.round(freq) : 0,
          lot: Number.isFinite(lot) && lot >= 0 ? lot : 0,
        };
      })
      .filter(Boolean)
      .slice(0, 10);

  const bids = mapSide(rawBids);
  const offers = mapSide(rawOffers);
  const orderbookList = mergeBidOfferLevels(bids, offers, 10);

  const rawLastPrice = toNumericValue(root.lastprice ?? root.last_price ?? root.close ?? root.last ?? book.lastprice ?? 0);
  const lastPrice = Number.isFinite(rawLastPrice) && rawLastPrice > 0 ? Math.round(rawLastPrice) : null;

  const rawPct = root.percentage ?? root.change_pct ?? root.price_change_pct ?? book.percentage;
  const parsedPct = rawPct !== undefined && rawPct !== null && rawPct !== '' ? toNumericValue(rawPct) : NaN;
  const priceChangePct = Number.isFinite(parsedPct) ? Number(parsedPct.toFixed(2)) : null;

  if (orderbookList.length === 0 && lastPrice === null) {
    return null;
  }

  return {
    lastPrice,
    priceChangePct,
    orderbookList,
  };
}

/**
 * Ekstraksi HANYA data Orderbook pada halaman emiten (melewati parsing Broker Summary)
 * dengan 3 sumber berlapis: CDP WebSocket Protobuf, HTTP Orderbook API intercept, dan polling DOM.
 * @param {import('puppeteer').Page} page
 * @param {string} symbol - Kode saham (misal: 'BBCA')
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function extractOrderbookOnly(
  page,
  symbol,
  { settleTimeoutMs = 16000, pollIntervalMs = 350 } = {}
) {
  const stockCode = symbol.toUpperCase().trim();
  const url = `https://stockbit.com/symbol/${stockCode}`;
  console.log(`🔍 [Orderbook Mode] Mengunjungi emiten: ${url}`);

  let cdpClient = null;
  let wsBids = [];
  let wsOffers = [];
  let wsBothSidesAt = null;
  let wsLastPrice = null;
  let wsPriceChangePct = null;
  let wsFramesTotal = 0;
  let wsBinaryFrames = 0;
  let apiResult = null;
  let apiHits = 0;
  let authStatusError = null;

  const onResponse = async (res) => {
    try {
      const resUrl = typeof res.url === 'function' ? res.url() : '';
      if (!resUrl.toLowerCase().includes('orderbook') || !resUrl.toUpperCase().includes(stockCode)) {
        return;
      }

      const status = typeof res.status === 'function' ? res.status() : 200;
      if (status === 401 || status === 403) {
        const err = new Error(`Sesi Stockbit kedaluwarsa (HTTP ${status}) saat mengambil Orderbook ${stockCode}`);
        err.isAuthError = true;
        err.statusCode = 401;
        authStatusError = err;
        return;
      }

      if (status === 200 && typeof res.json === 'function') {
        apiHits += 1;
        const json = await res.json();
        const parsed = parseOrderbookApiResponse(json);
        if (parsed && (parsed.orderbookList.length > 0 || !apiResult)) {
          apiResult = parsed;
        }
      }
    } catch {
      // Abaikan error parsing response sekunder
    }
  };

  if (typeof page.on === 'function') {
    page.on('response', onResponse);
  }

  if (typeof page.createCDPSession === 'function') {
    try {
      cdpClient = await page.createCDPSession();
      await cdpClient.send('Network.enable');
      cdpClient.on('Network.webSocketFrameReceived', (params) => {
        wsFramesTotal += 1;
        if (params?.response?.opcode === 2) {
          wsBinaryFrames += 1;
        }
        const payloadData = params?.response?.payloadData;
        const decoded = decodeStockbitBinaryFrame(payloadData);
        if (!decoded) return;
        if (decoded.symbol && decoded.symbol !== stockCode) return;

        if (decoded.type === 'ORDERBOOK') {
          if (decoded.side === 'BID' && decoded.levels.length > 0) {
            wsBids = decoded.levels;
          } else if (decoded.side === 'OFFER' && decoded.levels.length > 0) {
            wsOffers = decoded.levels;
          }
          if (wsBids.length > 0 && wsOffers.length > 0 && wsBothSidesAt === null) {
            wsBothSidesAt = Date.now();
          }
        } else if (decoded.type === 'PRICE_TICK') {
          if (decoded.lastPrice > 0) {
            wsLastPrice = Math.round(decoded.lastPrice);
          }
          if (decoded.priceChangePct !== null && decoded.priceChangePct !== undefined && !Number.isNaN(decoded.priceChangePct)) {
            wsPriceChangePct = decoded.priceChangePct;
          }
        }
      });
    } catch {
      cdpClient = null;
    }
  }

  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    // Jika terdeteksi dialihkan ke form login / OTP (cookies kedaluwarsa)
    if (isAuthFlowUrl(page.url())) {
      await ensurePageAuthenticated(page, url);
    }

    if (typeof page.waitForSelector === 'function') {
      try {
        await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
      } catch {
        const currentUrl = page.url();
        if (isAuthFlowUrl(currentUrl)) {
          await ensurePageAuthenticated(page, url);
          await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
        }
      }
    }

    // Polling gabungan menunggu frame WS / API / DOM terisi lengkap
    const pollStart = Date.now();
    let domResult = null;
    let formattedDomRows = [];
    let domLastPrice = null;
    let domPriceChangePct = null;

    while (Date.now() - pollStart < settleTimeoutMs) {
      if (authStatusError) {
        throw authStatusError;
      }

      const hasPrice =
        wsLastPrice !== null || (apiResult?.lastPrice ?? null) !== null || domLastPrice !== null;
      const wsHasBothSides = wsBids.length > 0 && wsOffers.length > 0;
      const wsGraceElapsed = wsBothSidesAt !== null && Date.now() - wsBothSidesAt >= 1500;
      const wsComplete = wsHasBothSides && (hasPrice || wsGraceElapsed);
      const apiComplete = (apiResult?.orderbookList?.length || 0) > 0 && hasPrice;

      if (wsComplete || apiComplete) {
        // Baca DOM cepat sekali jika harga belum terisi dari WS/API
        if (wsLastPrice === null && (apiResult?.lastPrice ?? null) === null && typeof page.evaluate === 'function') {
          domResult = await extractOrderbookFromPage(page, stockCode);
        }
        break;
      }

      if (typeof page.evaluate === 'function') {
        domResult = await extractOrderbookFromPage(page, stockCode);
        if (domResult) {
          const parsedDomPrice = Math.round(parseAbbreviatedNumber(domResult.lastPriceRaw));
          if (parsedDomPrice > 0) domLastPrice = parsedDomPrice;

          if (domResult.priceChangePctRaw) {
            const cleanedPct = domResult.priceChangePctRaw.replace(/[^0-9.-]/g, '');
            const pct = parseFloat(cleanedPct);
            if (!Number.isNaN(pct)) domPriceChangePct = pct;
          }

          if (Array.isArray(domResult.rawRows) && domResult.rawRows.length > 0) {
            formattedDomRows = domResult.rawRows.map((row, index) => ({
              level_order: index + 1,
              bidFreq: Math.round(parseAbbreviatedNumber(row.bidFreq)),
              bidLot: Math.round(parseAbbreviatedNumber(row.bidLot)),
              bidPrice: Math.round(parseAbbreviatedNumber(row.bidPrice)),
              offerPrice: Math.round(parseAbbreviatedNumber(row.offerPrice)),
              offerLot: Math.round(parseAbbreviatedNumber(row.offerLot)),
              offerFreq: Math.round(parseAbbreviatedNumber(row.offerFreq)),
            }));
          }

          if (formattedDomRows.length >= 3 && domLastPrice !== null) {
            break;
          }
        }
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (authStatusError) {
      throw authStatusError;
    }

    if (domResult && domLastPrice === null) {
      const parsedDomPrice = Math.round(parseAbbreviatedNumber(domResult.lastPriceRaw));
      if (parsedDomPrice > 0) domLastPrice = parsedDomPrice;
      if (domResult.priceChangePctRaw) {
        const cleanedPct = domResult.priceChangePctRaw.replace(/[^0-9.-]/g, '');
        const pct = parseFloat(cleanedPct);
        if (!Number.isNaN(pct)) domPriceChangePct = pct;
      }
    }

    const wsOrderbook = mergeBidOfferLevels(wsBids, wsOffers, 10);
    const apiOrderbook = apiResult?.orderbookList || [];

    let formattedOrderbook = [];
    let dataSource = 'DOM';
    if (wsBids.length > 0 && wsOffers.length > 0) {
      formattedOrderbook = wsOrderbook;
      dataSource = 'WS';
    } else if (apiOrderbook.length > 0) {
      formattedOrderbook = apiOrderbook;
      dataSource = 'API';
    } else if (wsOrderbook.length > 0 && wsOrderbook.length >= formattedDomRows.length) {
      formattedOrderbook = wsOrderbook;
      dataSource = 'WS_PARTIAL';
    } else {
      formattedOrderbook = formattedDomRows;
      dataSource = 'DOM';
    }

    if (formattedOrderbook.length === 0) {
      throw new Error(
        `Gagal mengekstrak data Orderbook (0 baris dari WS, API, maupun DOM) untuk ${stockCode} [WS frames=${wsFramesTotal}, binary=${wsBinaryFrames}, bids=${wsBids.length}, offers=${wsOffers.length}, API hits=${apiHits}, DOM rows=${formattedDomRows.length}]`
      );
    }

    const lastPrice = wsLastPrice ?? apiResult?.lastPrice ?? domLastPrice ?? null;
    const priceChangePct = wsPriceChangePct ?? apiResult?.priceChangePct ?? domPriceChangePct ?? 0;

    console.log(
      `✅ [Orderbook Mode] ${stockCode}: ${formattedOrderbook.length} level (sumber: ${dataSource}, harga: ${lastPrice ?? '-'})`
    );

    return {
      stockCode,
      lastPrice,
      priceChangePct: Number.isNaN(priceChangePct) ? 0 : priceChangePct,
      capturedAt: new Date().toISOString(),
      captureType: 'ORDERBOOK',
      orderbookList: formattedOrderbook,
    };
  } finally {
    if (cdpClient && typeof cdpClient.detach === 'function') {
      try {
        await cdpClient.detach();
      } catch {
        // Abaikan error detach
      }
    }
    if (typeof page.off === 'function') {
      page.off('response', onResponse);
    } else if (typeof page.removeListener === 'function') {
      page.removeListener('response', onResponse);
    }
  }
}

/**
 * Capture Snapshot Orderbook Terakhir (Digunakan saat Fallback di luar jam bursa atau On-Demand)
 * menggunakan Reusable Tab Worker Pool paralel (maksimal 4 tab aktif bersamaan).
 *
 * @param {Array<string>} [symbols=[]] - Daftar kode emiten
 * @param {Object} [options={}]
 * @param {boolean} [options.headless=true]
 * @param {number} [options.limit=null]
 * @param {number} [options.maxConcurrency=null]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function captureOrderbookSnapshotOnly(
  symbols = [],
  { headless = true, limit = null, maxConcurrency = null, _deps = {} } = {}
) {
  const {
    openBrowserSessionFn = openBrowserSession,
    closeBrowserSessionFn = closeBrowserSession,
    setupScraperPageFn = setupScraperPage,
    applyCookiesFn = applyCookies,
    getWatchlistSymbolsFn = getWatchlistSymbols,
    extractOrderbookOnlyFn = extractOrderbookOnly,
    saveStockCaptureFn = saveStockCapture,
    getMarketSessionFn = getMarketSession,
    staggerRangeMs = [500, 1000],
    betweenTaskDelayRangeMs = [300, 700],
  } = _deps;

  let browser;
  let isConnected = false;
  const startedAt = new Date().toISOString();
  const batchStartTime = performance.now();

  try {
    const resolvedConcurrency = getMaxConcurrentTabs(process.env, maxConcurrency);
    console.log(
      `🚀 [Orderbook Fallback Snapshot] Memulai capture Orderbook terakhir secara paralel (headless: ${headless}, maxTabs: ${resolvedConcurrency})...`
    );

    ({ browser, isConnected } = await openBrowserSessionFn({
      headless,
      extraArgs: ['--window-size=1920,1080'],
    }));

    let targetSymbols = Array.isArray(symbols) && symbols.length > 0 ? symbols : null;
    if (!targetSymbols) {
      const initPage = await setupScraperPageFn(browser, {
        isConnected,
        viewport: { width: 1920, height: 1080 },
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

    if (limit && Number(limit) > 0) {
      targetSymbols = targetSymbols.slice(0, Number(limit));
    }

    console.log(`🎯 [Orderbook Snapshot] Total emiten yang akan diproses: ${targetSymbols.length}`);

    const poolResult = await runParallelTabWorkerPool({
      symbols: targetSymbols,
      browser,
      isConnected,
      maxConcurrency: resolvedConcurrency,
      viewport: { width: 1920, height: 1080 },
      blockHeavyResources: true,
      staggerRangeMs,
      betweenTaskDelayRangeMs,
      modeLabel: 'ORDERBOOK',
      batchStartTime,
      startedAt,
      logSummary: false,
      applyCookiesFn,
      setupPageFn: setupScraperPageFn,
      processSymbol: async ({ page, symbol }) => {
        const obData = await extractOrderbookOnlyFn(page, symbol);
        const marketSession = getMarketSessionFn();

        const saveResult = await saveStockCaptureFn({
          stockCode: symbol,
          lastPrice: obData.lastPrice,
          priceChangePct: obData.priceChangePct,
          captureType: 'ORDERBOOK',
          marketSession,
          orderbookList: obData.orderbookList,
          broksumList: [],
          capturedAt: new Date(),
        });

        return {
          symbol,
          lastPrice: obData.lastPrice,
          priceChangePct: obData.priceChangePct,
          marketSession,
          orderbookCount: obData.orderbookList.length,
          sessionId: saveResult.sessionId,
        };
      },
    });

    await closeBrowserSessionFn(browser, isConnected, []);
    console.log(
      isConnected
        ? '🔌 Koneksi Chrome remote debugging [Snapshot] berhasil diputus.'
        : '🔒 Browser instance Chromium [Snapshot] berhasil ditutup.'
    );
    browser = null;

    const totalElapsedMs = Math.max(0, performance.now() - batchStartTime);
    const totalDurationMs = Math.round(totalElapsedMs);
    const durationSeconds = Number((totalElapsedMs / 1000).toFixed(2));
    const avgDurationPerSymbolSeconds =
      poolResult.totalProcessed > 0 ? Number((totalElapsedMs / 1000 / poolResult.totalProcessed).toFixed(2)) : 0;
    const finishedAt = new Date().toISOString();

    console.log(
      formatParallelBatchLog({
        modeLabel: 'ORDERBOOK',
        successCount: poolResult.successCount,
        totalProcessed: poolResult.totalProcessed,
        concurrencyUsed: poolResult.concurrencyUsed,
        durationSeconds,
        setupDurationSeconds: poolResult.setupDurationSeconds,
        parallelDurationSeconds: poolResult.parallelDurationSeconds,
        avgDurationPerSymbolSeconds,
      })
    );

    return {
      success: true,
      captureType: 'ORDERBOOK',
      isFallback: true,
      ...poolResult,
      finishedAt,
      totalDurationMs,
      durationSeconds,
      avgDurationPerSymbolSeconds,
    };
  } finally {
    if (browser) {
      await closeBrowserSessionFn(browser, isConnected, []);
      console.log(
        isConnected
          ? '🔌 Koneksi Chrome remote debugging [Snapshot] berhasil diputus.'
          : '🔒 Browser instance Chromium [Snapshot] berhasil ditutup.'
      );
    }
  }
}
