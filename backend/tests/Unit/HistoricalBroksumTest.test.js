import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBroksumApiResponse,
  extractBrokerSummaryOnly,
  captureBrokerSummaryOnly,
} from '../../src/services/brokerSummaryScraperService.js';
import { setupScraperPage } from '../../src/services/browserService.js';

function createHistoricalMockBrowser() {
  const createdPages = [];
  let closed = false;
  let disconnected = false;

  const browser = {
    newPage: async () => {
      let pageClosed = false;
      const page = {
        id: createdPages.length + 1,
        isClosed: () => pageClosed,
        close: async () => {
          pageClosed = true;
        },
        setViewport: async () => {},
        setUserAgent: async () => {},
        setRequestInterception: async () => {},
        on: () => {},
      };
      createdPages.push(page);
      return page;
    },
    close: async () => {
      closed = true;
    },
    disconnect: () => {
      disconnected = true;
    },
  };

  return {
    browser,
    createdPages,
    wasClosed: () => closed,
    wasDisconnected: () => disconnected,
  };
}

describe('HistoricalBroksumTest (Unit)', () => {
  it('parseBroksumApiResponse harus menormalisasi broker buyer/seller dan kategori dari payload marketdetectors', () => {
    const parsed = parseBroksumApiResponse({
      data: {
        from: '2026-11-24',
        to: '2026-11-24',
        broker_summary: {
          brokers_buy: [
            { netbs_broker_code: 'YP', blot: '1500', bval: '1.5B', netbs_buy_avg_price: '9500', type: 'Lokal' },
            { netbs_broker_code: 'BK', blot: 800, bval: 760000000, netbs_buy_avg_price: 9500, type: 'Asing' },
          ],
          brokers_sell: [
            { netbs_broker_code: 'YP', slot: '500', sval: '475M', netbs_sell_avg_price: '9500', type: 'Lokal' },
          ],
        },
      },
    });

    assert.strictEqual(parsed.hasExplicitEmptyData, true);
    assert.strictEqual(parsed.broksumList.length, 2);

    const yp = parsed.broksumList.find((b) => b.brokerCode === 'YP');
    assert.strictEqual(yp.category, 'LOCAL');
    assert.strictEqual(yp.buyLot, 1500);
    assert.strictEqual(yp.sellLot, 500);

    const bk = parsed.broksumList.find((b) => b.brokerCode === 'BK');
    assert.strictEqual(bk.category, 'FOREIGN');
    assert.strictEqual(bk.buyLot, 800);
  });

  it('captureBrokerSummaryOnly historis harus membuka tab sekali per emiten, melewati akhir pekan & hari libur, dan menyimpan per tradeDate', async () => {
    const mock = createHistoricalMockBrowser();
    const openedSymbols = [];
    const savedCalls = [];
    let sessionSeq = 100;

    // 2026-11-26 (Kam), 2026-11-27 (Jum, simulasi libur), 2026-11-28 (Sab), 2026-11-29 (Min), 2026-11-30 (Sen)
    const res = await captureBrokerSummaryOnly(['BBCA', 'BBRI'], {
      maxConcurrency: 4,
      startDate: '2026-11-26',
      endDate: '2026-11-30',
      _deps: {
        today: '2026-12-02',
        openBrowserSessionFn: async () => ({ browser: mock.browser, isConnected: true }),
        setupScraperPageFn: setupScraperPage,
        openSymbolPageForBroksumFn: async (page, symbol) => {
          openedSymbols.push({ pageId: page.id, symbol });
          return { capturedApiTemplate: null, headerPrice: { lastPrice: 9500, priceChangePct: 1.0 } };
        },
        extractBrokerSummaryForDateFn: async (_page, symbol, targetDate) => {
          if (targetDate === '2026-11-27') {
            return {
              stockCode: symbol,
              tradeDate: targetDate,
              isHolidayOrNoData: true,
              broksumList: [],
            };
          }
          return {
            stockCode: symbol,
            lastPrice: 9500,
            priceChangePct: 1.0,
            tradeDate: targetDate,
            isHolidayOrNoData: false,
            broksumList: [{ brokerCode: 'YP', buyLot: 100, buyValue: 95000000 }],
          };
        },
        saveStockCaptureFn: async (payload) => {
          savedCalls.push(payload);
          return { sessionId: ++sessionSeq };
        },
        staggerRangeMs: [0, 0],
        betweenTaskDelayRangeMs: [0, 0],
        betweenDateDelayRangeMs: [0, 0],
      },
    });

    assert.strictEqual(mock.createdPages.length, 2, 'Harus membuka maksimal 2 tab untuk 2 emiten');
    assert.strictEqual(openedSymbols.length, 2, 'Setiap emiten hanya dibuka halamannya 1 kali');
    assert.deepStrictEqual(res.dateRange, {
      startDate: '2026-11-26',
      endDate: '2026-11-30',
      totalTradingDays: 3, // Kam, Jum, Sen (Sabtu & Minggu otomatis dilewati)
    });
    assert.strictEqual(res.concurrencyUsed, 2);
    assert.strictEqual(res.totalSymbolsProcessed, 2);
    assert.strictEqual(res.totalProcessed, 6);
    assert.strictEqual(res.successCount, 4);
    assert.strictEqual(res.skippedCount, 2);
    assert.strictEqual(res.failedCount, 0);
    assert.strictEqual(savedCalls.length, 4);

    assert.ok(res.skippedList.every((s) => s.tradeDate === '2026-11-27' && s.reason === 'NO_DATA_OR_HOLIDAY'));
    assert.strictEqual(mock.wasDisconnected(), true);
    assert.strictEqual(mock.wasClosed(), false);
  });

  it('captureBrokerSummaryOnly harus mengembalikan hasil kosong tanpa membuka browser jika rentang hanya akhir pekan', async () => {
    let browserOpened = false;
    const res = await captureBrokerSummaryOnly(['BBCA'], {
      startDate: '2026-11-28',
      endDate: '2026-11-29',
      _deps: {
        today: '2026-12-02',
        openBrowserSessionFn: async () => {
          browserOpened = true;
          return {};
        },
      },
    });

    assert.strictEqual(browserOpened, false);
    assert.strictEqual(res.dateRange.totalTradingDays, 0);
    assert.strictEqual(res.totalProcessed, 0);
    assert.strictEqual(res.concurrencyUsed, 0);
  });

  it('captureBrokerSummaryOnly harus menolak tanggal invalid atau masa depan dengan statusCode 400 sebelum membuka browser', async () => {
    await assert.rejects(
      () =>
        captureBrokerSummaryOnly(['BBCA'], {
          startDate: '2026-12-10',
          endDate: '2026-12-12',
          _deps: { today: '2026-12-02' },
        }),
      (err) => err.statusCode === 400
    );
  });

  it('captureBrokerSummaryOnly mode harian harus melewati penyimpanan DB jika broksumList kosong (0 broker)', async () => {
    const mock = createHistoricalMockBrowser();
    let saveCalled = 0;

    const result = await captureBrokerSummaryOnly(['BBCA', 'BBRI'], {
      maxConcurrency: 2,
      _deps: {
        openBrowserSessionFn: async () => ({ browser: mock.browser, isConnected: true }),
        setupScraperPageFn: setupScraperPage,
        extractBrokerSummaryFn: async (_page, symbol) => ({
          stockCode: symbol,
          lastPrice: 6125,
          priceChangePct: 1.25,
          tradeDate: '2026-12-02',
          isHolidayOrNoData: true,
          broksumList: [],
        }),
        saveStockCaptureFn: async () => {
          saveCalled += 1;
          return { sessionId: saveCalled };
        },
        staggerRangeMs: [0, 0],
        betweenTaskDelayRangeMs: [0, 0],
      },
    });

    assert.strictEqual(saveCalled, 0);
    assert.strictEqual(result.successCount, 0);
    assert.strictEqual(result.skippedCount, 2);
    assert.strictEqual(result.skippedList.length, 2);
    assert.strictEqual(result.skippedList[0].reason, 'NO_DATA_OR_MARKET_OPEN');
  });

  it('extractBrokerSummaryOnly harus menangkap data broker dari response API marketdetectors meskipun DOM masih kosong', async () => {
    const responseListeners = [];
    const mockPage = {
      url: () => 'https://stockbit.com/symbol/BBCA',
      on: (event, fn) => {
        if (event === 'response') responseListeners.push(fn);
      },
      off: (event, fn) => {
        if (event === 'response') {
          const idx = responseListeners.indexOf(fn);
          if (idx >= 0) responseListeners.splice(idx, 1);
        }
      },
      goto: async () => {
        for (const fn of responseListeners) {
          await fn({
            url: () => 'https://exodus.stockbit.com/marketdetectors/BBCA?from=2026-12-01&to=2026-12-01',
            status: () => 200,
            json: async () => ({
              data: {
                from: '2026-12-01',
                to: '2026-12-01',
                broker_summary: {
                  brokers_buy: [
                    { netbs_broker_code: 'YP', type: 'Lokal', blot: 1500, bval: 900000000, netbs_buy_avg_price: 6000 },
                  ],
                  brokers_sell: [],
                },
              },
            }),
          });
        }
      },
      waitForSelector: async () => {},
      evaluate: async () => ({
        lastPriceRaw: '6125',
        priceChangePctRaw: '+1.25%',
        rawTradeDate: '',
        hasNoDataText: false,
        isLoading: false,
        rawBuyerItems: [],
        rawSellerItems: [],
      }),
    };

    const res = await extractBrokerSummaryOnly(mockPage, 'BBCA', {
      settleTimeoutMs: 500,
      pollIntervalMs: 50,
    });

    assert.strictEqual(res.stockCode, 'BBCA');
    assert.strictEqual(res.tradeDate, '2026-12-01');
    assert.strictEqual(res.lastPrice, 6125);
    assert.strictEqual(res.broksumList.length, 1);
    assert.strictEqual(res.broksumList[0].brokerCode, 'YP');
    assert.strictEqual(res.isHolidayOrNoData, false);
    assert.strictEqual(responseListeners.length, 0);
  });
});
