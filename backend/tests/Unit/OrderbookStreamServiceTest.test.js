import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  streamingState,
  startRealtimeOrderbookStream,
  stopRealtimeOrderbookStream,
  flushDirtyOrderbooksToDb,
  getRealtimeOrderbookStatus,
} from '../../src/services/orderbookStreamService.js';

function createStreamMockBrowser() {
  const createdPages = [];
  const createdCdpClients = [];
  let closed = false;
  let disconnected = false;

  const browser = {
    newPage: async () => {
      let pageClosed = false;
      let interceptionEnabled = false;
      const wsHandlers = [];
      let currentUrl = 'about:blank';

      const cdpClient = {
        detached: false,
        networkEnabled: false,
        send: async (method) => {
          if (method === 'Network.enable') {
            cdpClient.networkEnabled = true;
          }
        },
        on: (event, handler) => {
          if (event === 'Network.webSocketFrameReceived') {
            wsHandlers.push(handler);
          }
        },
        detach: async () => {
          cdpClient.detached = true;
        },
        emitWsFrame: (payloadData) => {
          for (const h of wsHandlers) {
            h({ response: { payloadData } });
          }
        },
      };
      createdCdpClients.push(cdpClient);

      const page = {
        isClosed: () => pageClosed,
        close: async () => {
          pageClosed = true;
        },
        url: () => currentUrl,
        goto: async (url) => {
          currentUrl = url;
        },
        waitForSelector: async () => {},
        setViewport: async () => {},
        setUserAgent: async () => {},
        setRequestInterception: async (val) => {
          interceptionEnabled = val;
        },
        on: () => {},
        createCDPSession: async () => cdpClient,
        _getInterceptionEnabled: () => interceptionEnabled,
        _cdpClient: cdpClient,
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
    createdCdpClients,
    wasClosed: () => closed,
    wasDisconnected: () => disconnected,
  };
}

describe('OrderbookStreamServiceTest (Unit)', () => {
  afterEach(async () => {
    if (streamingState.isRunning) {
      await stopRealtimeOrderbookStream('TEST_CLEANUP');
    }
  });

  it('harus membatasi maksimal 4 tab paralel, mencatat emiten yang dilewati, membuat CDPSession independen, dan mengukur waktu startup serta flush DB', async () => {
    const mock = createStreamMockBrowser();
    const savedRecords = [];
    const warnings = [];
    const origWarn = console.warn;
    const prevMaxTabs = process.env.MAX_CONCURRENT_TABS;
    delete process.env.MAX_CONCURRENT_TABS;
    console.warn = (...args) => warnings.push(args.join(' '));

    try {
      const startRes = await startRealtimeOrderbookStream(
        ['BBCA', 'BBRI', 'TLKM', 'BMRI', 'ASII', 'UNVR'],
        {
          intervalMs: 60000,
          maxSymbols: 4,
          _deps: {
            findChromeExecutableFn: () => undefined,
            openBrowserSessionFn: async () => ({ browser: mock.browser, isConnected: true }),
            extractOrderbookFromPageFn: async (_page, symbol) => ({
              lastPriceRaw: '9500',
              priceChangePctRaw: '+1.25%',
              rawRows: [
                {
                  bidFreq: '10',
                  bidLot: '500',
                  bidPrice: '9475',
                  offerPrice: '9500',
                  offerLot: '300',
                  offerFreq: '8',
                },
              ],
              symbol,
            }),
            saveStockCaptureFn: async (payload) => {
              savedRecords.push(payload);
              return { sessionId: savedRecords.length };
            },
            staggerRangeMs: [0, 0],
            settleDelayMs: 0,
          },
        }
      );

      assert.strictEqual(startRes.status, 'started');
      assert.deepStrictEqual(startRes.monitoredSymbols, ['BBCA', 'BBRI', 'TLKM', 'BMRI']);
      assert.deepStrictEqual(startRes.skippedSymbols, ['ASII', 'UNVR']);
      assert.strictEqual(startRes.maxConcurrentTabs, 4);
      assert.strictEqual(typeof startRes.startupDurationSeconds, 'number');
      assert.strictEqual(typeof startRes.lastFlushDurationMs, 'number');
      assert.strictEqual(mock.createdPages.length, 4);
      assert.strictEqual(mock.createdCdpClients.length, 4);
      assert.strictEqual(savedRecords.length, 4);

      assert.ok(
        warnings.some((w) => w.includes('ASII') && w.includes('UNVR')),
        'Harus menampilkan log peringatan untuk emiten yang melebihi batas 4 tab'
      );

      for (const p of mock.createdPages) {
        assert.strictEqual(p._getInterceptionEnabled(), true);
        assert.strictEqual(p._cdpClient.networkEnabled, true);
      }

      // Simulasikan frame WebSocket masuk pada tab BBCA -> isDirty = true lalu flush manual
      mock.createdCdpClients[0].emitWsFrame(JSON.stringify({ last_price: 9600 }));
      assert.strictEqual(streamingState.latestOrderbookMap.get('BBCA').lastPrice, 9600);
      assert.strictEqual(streamingState.latestOrderbookMap.get('BBCA').isDirty, true);

      const flushRes = await flushDirtyOrderbooksToDb({
        _deps: {
          extractOrderbookFromPageFn: async () => null, // Uji state dari WebSocket saja tanpa overwrite DOM
          saveStockCaptureFn: async (payload) => {
            savedRecords.push(payload);
            return { sessionId: savedRecords.length };
          },
          getMarketSessionFn: () => 'SESSION_1',
        },
      });

      assert.strictEqual(flushRes.savedCount, 1);
      assert.deepStrictEqual(flushRes.savedSymbols, ['BBCA']);
      assert.strictEqual(streamingState.latestOrderbookMap.get('BBCA').isDirty, false);
      assert.strictEqual(streamingState.flushCount, 2);

      const status = getRealtimeOrderbookStatus();
      assert.strictEqual(status.isRunning, true);
      assert.strictEqual(status.maxConcurrentTabs, 4);
      assert.strictEqual(typeof status.startupDurationSeconds, 'number');
      assert.strictEqual(typeof status.lastFlushDurationMs, 'number');

      const stopRes = await stopRealtimeOrderbookStream('TEST_DONE');
      assert.strictEqual(stopRes.status, 'stopped');
      assert.strictEqual(mock.wasDisconnected(), true);
      assert.strictEqual(mock.wasClosed(), false);

      for (const client of mock.createdCdpClients) {
        assert.strictEqual(client.detached, true);
      }
      for (const p of mock.createdPages) {
        assert.strictEqual(p.isClosed(), true);
      }
    } finally {
      console.warn = origWarn;
      if (prevMaxTabs === undefined) delete process.env.MAX_CONCURRENT_TABS;
      else process.env.MAX_CONCURRENT_TABS = prevMaxTabs;
    }
  });

  it('stopRealtimeOrderbookStream dengan finalizeStaging: true harus memanggil finalizeOrderbookStagingFn', async () => {
    const mock = createStreamMockBrowser();
    let finalizeArgs = null;

    await startRealtimeOrderbookStream(['BBCA'], {
      intervalMs: 60000,
      _deps: {
        findChromeExecutableFn: () => undefined,
        openBrowserSessionFn: async () => ({ browser: mock.browser, isConnected: true }),
        extractOrderbookFromPageFn: async () => null,
        saveOrderbookToStagingFn: async () => ({ insertedRows: 0 }),
        staggerRangeMs: [0, 0],
        settleDelayMs: 0,
      },
    });

    const stopRes = await stopRealtimeOrderbookStream('MARKET_CLOSED', {
      finalizeStaging: true,
      truncateAfterCommit: true,
      _deps: {
        extractOrderbookFromPageFn: async () => null,
        finalizeOrderbookStagingFn: async (opts) => {
          finalizeArgs = opts;
          return {
            success: true,
            stagingRowsProcessed: 20,
            summaryGroupsUpserted: 1,
            isTruncated: true,
            durationMs: 12,
            durationSeconds: 0.01,
          };
        },
      },
    });

    assert.strictEqual(stopRes.status, 'stopped');
    assert.deepStrictEqual(finalizeArgs, { truncateAfterCommit: true });
    assert.strictEqual(stopRes.stagingFinalization.isTruncated, true);
    assert.strictEqual(stopRes.stagingFinalization.summaryGroupsUpserted, 1);
  });
});
