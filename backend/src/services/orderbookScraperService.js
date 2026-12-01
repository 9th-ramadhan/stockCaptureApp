import { performance } from 'perf_hooks';
import { saveStockCapture } from '../models/stockModel.js';
import { getMarketSession } from '../utils/marketScheduleHelper.js';
import { parseAbbreviatedNumber } from '../utils/formatters.js';
import { applyCookies, ensurePageAuthenticated, isAuthFlowUrl } from './authCookieService.js';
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

/**
 * Ekstraksi HANYA data Orderbook pada halaman emiten (melewati parsing Broker Summary)
 * @param {import('puppeteer').Page} page
 * @param {string} symbol - Kode saham (misal: 'BBCA')
 * @returns {Promise<Object>}
 */
export async function extractOrderbookOnly(page, symbol) {
  const stockCode = symbol.toUpperCase().trim();
  const url = `https://stockbit.com/symbol/${stockCode}`;
  console.log(`🔍 [Orderbook Mode] Mengunjungi emiten: ${url}`);

  await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: 30000,
  });

  // Jika terdeteksi dialihkan ke form login / OTP (cookies kedaluwarsa)
  if (isAuthFlowUrl(page.url())) {
    await ensurePageAuthenticated(page, url);
  }

  try {
    await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
  } catch {
    const currentUrl = page.url();
    if (isAuthFlowUrl(currentUrl)) {
      await ensurePageAuthenticated(page, url);
      await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
    }
  }

  // Beri jeda singkat agar reaktif render selesai
  await new Promise((r) => setTimeout(r, 1200));

  const domResult = await extractOrderbookFromPage(page, stockCode);
  if (!domResult) {
    throw new Error(`Gagal mengekstrak elemen Orderbook untuk ${stockCode}`);
  }

  const lastPrice = Math.round(parseAbbreviatedNumber(domResult.lastPriceRaw));
  let priceChangePct = 0;
  if (domResult.priceChangePctRaw) {
    const cleanedPct = domResult.priceChangePctRaw.replace(/[^0-9.-]/g, '');
    priceChangePct = parseFloat(cleanedPct) || 0;
  }

  const formattedOrderbook = (domResult.rawRows || []).map((row, index) => ({
    level_order: index + 1,
    bidFreq: Math.round(parseAbbreviatedNumber(row.bidFreq)),
    bidLot: Math.round(parseAbbreviatedNumber(row.bidLot)),
    bidPrice: Math.round(parseAbbreviatedNumber(row.bidPrice)),
    offerPrice: Math.round(parseAbbreviatedNumber(row.offerPrice)),
    offerLot: Math.round(parseAbbreviatedNumber(row.offerLot)),
    offerFreq: Math.round(parseAbbreviatedNumber(row.offerFreq)),
  }));

  return {
    stockCode,
    lastPrice: lastPrice > 0 ? lastPrice : null,
    priceChangePct: isNaN(priceChangePct) ? 0 : priceChangePct,
    capturedAt: new Date().toISOString(),
    captureType: 'ORDERBOOK',
    orderbookList: formattedOrderbook,
  };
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
