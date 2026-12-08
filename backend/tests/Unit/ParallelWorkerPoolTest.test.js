import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runParallelTabWorkerPool, setupScraperPage } from '../../src/services/browserService.js';
import { captureBrokerSummaryOnly } from '../../src/services/brokerSummaryScraperService.js';
import { captureOrderbookSnapshotOnly } from '../../src/services/orderbookScraperService.js';

function createMockBrowser({ isConnected = false } = {}) {
  const createdPages = [];
  let browserClosed = false;
  let browserDisconnected = false;

  const browser = {
    newPage: async () => {
      let closed = false;
      let interceptionEnabled = false;
      const listeners = {};
      const page = {
        id: createdPages.length + 1,
        isClosed: () => closed,
        close: async () => {
          closed = true;
        },
        setViewport: async () => {},
        setUserAgent: async () => {},
        setRequestInterception: async (val) => {
          interceptionEnabled = val;
        },
        on: (event, handler) => {
          listeners[event] = handler;
        },
        _getInterceptionEnabled: () => interceptionEnabled,
        _getListeners: () => listeners,
      };
      createdPages.push(page);
      return page;
    },
    close: async () => {
      browserClosed = true;
    },
    disconnect: () => {
      browserDisconnected = true;
    },
  };

  return {
    browser,
    isConnected,
    createdPages,
    wasBrowserClosed: () => browserClosed,
    wasBrowserDisconnected: () => browserDisconnected,
  };
}

describe('ParallelWorkerPoolTest (Unit)', () => {
  it('harus membuka maksimal Math.min(capture.maxConcurrentTabs, symbols.length) tab, menggunakan ulang tab, dan memblokir resource berat', async () => {
    const mock = createMockBrowser();
    const visitedByPage = new Map();

    const result = await runParallelTabWorkerPool({
      symbols: ['BBCA', 'BBRI', 'TLKM', 'BMRI', 'ASII', 'UNVR'],
      browser: mock.browser,
      isConnected: false,
      maxConcurrency: 4,
      staggerRangeMs: [0, 0],
      betweenTaskDelayRangeMs: [0, 0],
      modeLabel: 'BROKSUM',
      processSymbol: async ({ page, symbol }) => {
        if (!visitedByPage.has(page.id)) visitedByPage.set(page.id, []);
        visitedByPage.get(page.id).push(symbol);
        await new Promise((r) => setTimeout(r, 15));
        return { sessionId: page.id * 100 };
      },
    });

    assert.strictEqual(mock.createdPages.length, 4);
    assert.strictEqual(result.concurrencyUsed, 4);
    assert.strictEqual(result.totalProcessed, 6);
    assert.strictEqual(result.successCount, 6);
    assert.strictEqual(result.failedCount, 0);
    assert.ok(result.totalDurationMs >= 0);
    assert.ok(typeof result.durationSeconds === 'number');
    assert.ok(typeof result.avgDurationPerSymbolSeconds === 'number');

    for (const p of mock.createdPages) {
      assert.strictEqual(p.isClosed(), true, 'Seluruh tab worker harus ditutup bersih di finally');
      assert.strictEqual(p._getInterceptionEnabled(), true, 'Request interception harus aktif di setiap tab worker');
    }

    for (const item of result.successList) {
      assert.ok(typeof item.durationMs === 'number');
      assert.ok(typeof item.durationSeconds === 'number');
    }

    // Uji jika jumlah emiten lebih sedikit dari batas maksimal (2 emiten -> 2 tab)
    const mockSmall = createMockBrowser();
    const smallResult = await runParallelTabWorkerPool({
      symbols: ['BBCA', 'BBRI'],
      browser: mockSmall.browser,
      maxConcurrency: 4,
      staggerRangeMs: [0, 0],
      betweenTaskDelayRangeMs: [0, 0],
      processSymbol: async ({ symbol }) => ({ sessionId: symbol === 'BBCA' ? 1 : 2 }),
    });
    assert.strictEqual(mockSmall.createdPages.length, 2);
    assert.strictEqual(smallResult.concurrencyUsed, 2);
  });

  it('harus mengisolasi error per emiten agar worker tetap melanjutkan antrean berikutnya', async () => {
    const mock = createMockBrowser();

    const result = await runParallelTabWorkerPool({
      symbols: ['BBCA', 'FAIL1', 'TLKM', 'BMRI'],
      browser: mock.browser,
      maxConcurrency: 2,
      staggerRangeMs: [0, 0],
      betweenTaskDelayRangeMs: [0, 0],
      modeLabel: 'ORDERBOOK',
      processSymbol: async ({ symbol }) => {
        if (symbol === 'FAIL1') {
          throw new Error('Timeout menunggu elemen orderbook');
        }
        return { sessionId: 77 };
      },
    });

    assert.strictEqual(result.successCount, 3);
    assert.strictEqual(result.failedCount, 1);
    assert.strictEqual(result.failedList[0].symbol, 'FAIL1');
    assert.match(result.failedList[0].error, /Timeout/);
  });

  it('harus membatalkan seluruh worker dan melempar error 401 saat sesi kedaluwarsa tanpa auto-relogin', async () => {
    const mock = createMockBrowser();
    const processed = [];

    await assert.rejects(
      () =>
        runParallelTabWorkerPool({
          symbols: ['BBCA', 'BBRI', 'TLKM', 'BMRI', 'ASII', 'UNVR'],
          browser: mock.browser,
          maxConcurrency: 2,
          staggerRangeMs: [0, 0],
          betweenTaskDelayRangeMs: [0, 0],
          processSymbol: async ({ symbol }) => {
            processed.push(symbol);
            if (symbol === 'BBCA' || symbol === 'BBRI') {
              const authErr = new Error('Sesi login Stockbit kedaluwarsa (dialihkan ke /login)');
              authErr.isAuthError = true;
              authErr.statusCode = 401;
              throw authErr;
            }
            return { sessionId: 1 };
          },
        }),
      (err) => {
        assert.strictEqual(err.statusCode, 401);
        assert.strictEqual(err.isAuthError, true);
        return true;
      }
    );

    assert.ok(processed.length < 6, 'Sisa antrean harus dihentikan setelah auth error 401');
    for (const p of mock.createdPages) {
      assert.strictEqual(p.isClosed(), true, 'Seluruh tab pekerja harus langsung ditutup saat abort 401');
    }
  });

  it('captureBrokerSummaryOnly dan captureOrderbookSnapshotOnly pada mode CHROME_BROWSER_URL hanya disconnect dan tidak menutup Chrome', async () => {
    const mockBroksum = createMockBrowser({ isConnected: true });
    let nextSessionId = 10;

    const broksumRes = await captureBrokerSummaryOnly(['BBCA', 'BBRI', 'TLKM'], {
      maxConcurrency: 2,
      _deps: {
        openBrowserSessionFn: async () => ({ browser: mockBroksum.browser, isConnected: true }),
        setupScraperPageFn: setupScraperPage,
        extractBrokerSummaryFn: async (_page, symbol) => ({
          stockCode: symbol,
          lastPrice: 9500,
          priceChangePct: 1.5,
          tradeDate: '2026-12-01',
          broksumList: [{ brokerCode: 'YP' }],
        }),
        saveStockCaptureFn: async ({ stockCode }) => ({ sessionId: ++nextSessionId, stockCode }),
        staggerRangeMs: [0, 0],
        betweenTaskDelayRangeMs: [0, 0],
      },
    });

    assert.strictEqual(broksumRes.captureType, 'BROKSUM');
    assert.strictEqual(broksumRes.concurrencyUsed, 2);
    assert.strictEqual(broksumRes.successCount, 3);
    assert.ok(typeof broksumRes.startedAt === 'string');
    assert.ok(typeof broksumRes.finishedAt === 'string');
    assert.ok(typeof broksumRes.setupDurationMs === 'number');
    assert.ok(typeof broksumRes.setupDurationSeconds === 'number');
    assert.ok(typeof broksumRes.parallelDurationMs === 'number');
    assert.ok(typeof broksumRes.parallelDurationSeconds === 'number');
    assert.ok(broksumRes.totalDurationMs >= broksumRes.parallelDurationMs);
    assert.strictEqual(mockBroksum.wasBrowserDisconnected(), true);
    assert.strictEqual(mockBroksum.wasBrowserClosed(), false);
    for (const p of mockBroksum.createdPages) {
      assert.strictEqual(p.isClosed(), true);
    }

    const mockOb = createMockBrowser({ isConnected: true });
    const obRes = await captureOrderbookSnapshotOnly(['BBCA', 'BBRI'], {
      maxConcurrency: 4,
      _deps: {
        openBrowserSessionFn: async () => ({ browser: mockOb.browser, isConnected: true }),
        setupScraperPageFn: setupScraperPage,
        extractOrderbookOnlyFn: async (_page, symbol) => ({
          stockCode: symbol,
          lastPrice: 9500,
          priceChangePct: 0.5,
          orderbookList: [{ level_order: 1, bidPrice: 9450, offerPrice: 9500 }],
        }),
        saveStockCaptureFn: async ({ stockCode }) => ({ sessionId: ++nextSessionId, stockCode }),
        getMarketSessionFn: () => 'AFTER_HOURS',
        staggerRangeMs: [0, 0],
        betweenTaskDelayRangeMs: [0, 0],
      },
    });

    assert.strictEqual(obRes.captureType, 'ORDERBOOK');
    assert.strictEqual(obRes.isFallback, true);
    assert.strictEqual(obRes.concurrencyUsed, 2);
    assert.strictEqual(obRes.successCount, 2);
    assert.ok(typeof obRes.startedAt === 'string');
    assert.ok(typeof obRes.finishedAt === 'string');
    assert.ok(typeof obRes.setupDurationMs === 'number');
    assert.ok(typeof obRes.parallelDurationMs === 'number');
    assert.ok(obRes.totalDurationMs >= obRes.parallelDurationMs);
    assert.strictEqual(mockOb.wasBrowserDisconnected(), true);
    assert.strictEqual(mockOb.wasBrowserClosed(), false);
  });

  it('totalDurationMs dan parallelDurationMs harus mengukur waktu wall-clock paralel, bukan penjumlahan waktu tiap worker', async () => {
    const mock = createMockBrowser();
    const result = await runParallelTabWorkerPool({
      symbols: ['BBCA', 'BBRI', 'TLKM', 'BMRI'],
      browser: mock.browser,
      maxConcurrency: 4,
      staggerRangeMs: [0, 0],
      betweenTaskDelayRangeMs: [0, 0],
      modeLabel: 'BROKSUM',
      processSymbol: async ({ page }) => {
        await new Promise((r) => setTimeout(r, 80));
        return { sessionId: page.id };
      },
    });

    const sumWorkerMs = result.successList.reduce((acc, item) => acc + item.durationMs, 0);
    assert.ok(sumWorkerMs >= 280, `Jumlah durasi per worker (${sumWorkerMs}ms) harus >= 280ms`);
    assert.ok(
      result.totalDurationMs < sumWorkerMs,
      `Waktu total wall-clock (${result.totalDurationMs}ms) harus lebih kecil dari sum worker (${sumWorkerMs}ms)`
    );
    assert.ok(
      result.parallelDurationMs < sumWorkerMs,
      `Waktu paralel wall-clock (${result.parallelDurationMs}ms) harus lebih kecil dari sum worker (${sumWorkerMs}ms)`
    );
  });
});
