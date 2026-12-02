import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  streamingState,
  orderbookEvents,
  emitOrderbookUpdate,
  clearEmitThrottleTimers,
  resetStreamDiagnostics,
  getLiveOrderbookSnapshot,
  syncLiveOrderbooksFromDom,
  handleWebSocketFrame,
  flushDirtyOrderbooksToDb,
} from '../../src/services/orderbookStreamService.js';
import * as puppeteerFacade from '../../src/services/puppeteerService.js';

describe('OrderbookLiveEventsTest (Unit)', () => {
  afterEach(() => {
    clearEmitThrottleTimers();
    resetStreamDiagnostics();
    streamingState.latestOrderbookMap.clear();
    streamingState.pages.clear();
    streamingState.isRunning = false;
    streamingState.isFlushing = false;
    streamingState.isSyncingDom = false;
    if (streamingState.domSyncTimer) {
      clearInterval(streamingState.domSyncTimer);
      streamingState.domSyncTimer = null;
    }
    orderbookEvents.removeAllListeners();
  });

  it('puppeteerService facade harus me-re-export orderbookEvents dan getLiveOrderbookSnapshot', () => {
    assert.strictEqual(puppeteerFacade.orderbookEvents, orderbookEvents);
    assert.strictEqual(puppeteerFacade.getLiveOrderbookSnapshot, getLiveOrderbookSnapshot);
  });

  it('handleWebSocketFrame harus memancarkan event orderbook_update secara langsung beserta payload orderbook level 1-10', () => {
    streamingState.latestOrderbookMap.set('BBCA', {
      symbol: 'BBCA',
      lastPrice: 9500,
      priceChangePct: 0.5,
      orderbookList: [],
      isDirty: false,
      lastUpdated: null,
    });

    const received = [];
    orderbookEvents.on('orderbook_update', (payload) => received.push(payload));

    const bids = Array.from({ length: 12 }, (_, idx) => ({
      freq: idx + 1,
      lot: (idx + 1) * 100,
      price: 9500 - idx * 25,
    }));
    const offers = Array.from({ length: 12 }, (_, idx) => ({
      freq: idx + 2,
      lot: (idx + 1) * 50,
      price: 9525 + idx * 25,
    }));

    handleWebSocketFrame(
      'BBCA',
      JSON.stringify({
        last_price: 9525,
        change_pct: 1.25,
        bids,
        offers,
      })
    );

    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].symbol, 'BBCA');
    assert.strictEqual(received[0].lastPrice, 9525);
    assert.strictEqual(received[0].priceChangePct, 1.25);
    assert.ok(typeof received[0].marketSession === 'string');
    assert.ok(typeof received[0].capturedAt === 'string');
    assert.strictEqual(received[0].orderbook.length, 10);
    assert.strictEqual(received[0].orderbook[0].bidPrice, 9500);
    assert.strictEqual(received[0].orderbook[0].offerPrice, 9525);
  });

  it('emitOrderbookUpdate harus menerapkan micro-throttle dan mengirim update terakhir setelah jendela berakhir', async () => {
    const received = [];
    orderbookEvents.on('orderbook_update', (payload) => received.push(payload));

    emitOrderbookUpdate(
      'BBRI',
      { lastPrice: 4500, priceChangePct: 0.2, orderbookList: [], lastUpdated: '2026-12-02T01:00:00.000Z' },
      { throttleMs: 80, marketSessionFn: () => 'SESSION_1' }
    );
    emitOrderbookUpdate(
      'BBRI',
      { lastPrice: 4510, priceChangePct: 0.4, orderbookList: [], lastUpdated: '2026-12-02T01:00:00.010Z' },
      { throttleMs: 80, marketSessionFn: () => 'SESSION_1' }
    );
    emitOrderbookUpdate(
      'BBRI',
      { lastPrice: 4520, priceChangePct: 0.6, orderbookList: [], lastUpdated: '2026-12-02T01:00:00.020Z' },
      { throttleMs: 80, marketSessionFn: () => 'SESSION_1' }
    );

    // Leading emit langsung terkirim
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].lastPrice, 4500);

    // Tunggu trailing timer selesai
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.strictEqual(received.length, 2);
    assert.strictEqual(received[1].lastPrice, 4520);
    assert.strictEqual(received[1].marketSession, 'SESSION_1');
  });

  it('flushDirtyOrderbooksToDb harus memancarkan orderbook_update (DOM fallback) dan flush_complete setelah menyimpan ke DB', async () => {
    streamingState.isRunning = true;
    streamingState.flushCount = 0;
    streamingState.totalSessionsSaved = 0;
    streamingState.latestOrderbookMap.set('TLKM', {
      symbol: 'TLKM',
      lastPrice: null,
      priceChangePct: null,
      orderbookList: [],
      isDirty: false,
      lastUpdated: null,
    });
    streamingState.pages.set('TLKM', { isClosed: () => false });

    const updates = [];
    const flushes = [];
    orderbookEvents.on('orderbook_update', (p) => updates.push(p));
    orderbookEvents.on('flush_complete', (p) => flushes.push(p));

    const res = await flushDirtyOrderbooksToDb({
      _deps: {
        extractOrderbookFromPageFn: async () => ({
          lastPriceRaw: '2950',
          priceChangePctRaw: '-0.67%',
          rawRows: [
            {
              bidFreq: '12',
              bidLot: '400',
              bidPrice: '2940',
              offerPrice: '2950',
              offerLot: '250',
              offerFreq: '7',
            },
          ],
        }),
        saveOrderbookToStagingFn: async () => ({ insertedRows: 1 }),
        getMarketSessionFn: () => 'SESSION_2',
      },
    });

    assert.strictEqual(res.savedCount, 1);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].symbol, 'TLKM');
    assert.strictEqual(updates[0].lastPrice, 2950);
    assert.strictEqual(updates[0].marketSession, 'SESSION_2');

    assert.strictEqual(flushes.length, 1);
    assert.strictEqual(flushes[0].savedCount, 1);
    assert.deepStrictEqual(flushes[0].savedSymbols, ['TLKM']);
    assert.strictEqual(typeof flushes[0].flushDurationMs, 'number');
    assert.ok(typeof flushes[0].lastFlushTime === 'string');
  });

  it('syncLiveOrderbooksFromDom harus memancarkan orderbook_update saat DOM berubah dan melewati emit duplikat jika fingerprint sama', async () => {
    streamingState.isRunning = true;
    streamingState.latestOrderbookMap.set('BMRI', {
      symbol: 'BMRI',
      lastPrice: null,
      priceChangePct: null,
      orderbookList: [],
      isDirty: false,
      lastUpdated: null,
      lastFingerprint: null,
      lastSource: null,
    });
    streamingState.pages.set('BMRI', { isClosed: () => false });

    const updates = [];
    orderbookEvents.on('orderbook_update', (p) => updates.push(p));

    let currentPrice = '6100';
    const extractFn = async () => ({
      lastPriceRaw: currentPrice,
      priceChangePctRaw: '+0.82%',
      rawRows: [
        {
          bidFreq: '15',
          bidLot: '900',
          bidPrice: '6075',
          offerPrice: '6100',
          offerLot: '650',
          offerFreq: '11',
        },
      ],
    });

    // Tick 1: perubahan awal harus emit
    const res1 = await syncLiveOrderbooksFromDom({
      _deps: { extractOrderbookFromPageFn: extractFn, getMarketSessionFn: () => 'SESSION_1' },
    });
    assert.deepStrictEqual(res1.changedSymbols, ['BMRI']);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].lastPrice, 6100);
    assert.strictEqual(updates[0].source, 'DOM');
    assert.strictEqual(streamingState.diagnostics.domUpdatesEmitted, 1);

    // Tick 2: data identik tidak boleh emit ulang (fingerprint sama)
    const res2 = await syncLiveOrderbooksFromDom({
      _deps: { extractOrderbookFromPageFn: extractFn, getMarketSessionFn: () => 'SESSION_1' },
    });
    assert.deepStrictEqual(res2.changedSymbols, []);
    assert.strictEqual(updates.length, 1);

    // Tick 3: harga berubah setelah throttle window -> emit ulang
    await new Promise((resolve) => setTimeout(resolve, 270));
    currentPrice = '6125';
    const res3 = await syncLiveOrderbooksFromDom({
      _deps: { extractOrderbookFromPageFn: extractFn, getMarketSessionFn: () => 'SESSION_1' },
    });
    assert.deepStrictEqual(res3.changedSymbols, ['BMRI']);
    assert.strictEqual(updates.length, 2);
    assert.strictEqual(updates[1].lastPrice, 6125);
    assert.strictEqual(streamingState.diagnostics.domUpdatesEmitted, 2);
  });

  it('syncLiveOrderbooksFromDom harus mencatat diagnostik domEmptyCount dan domErrorCount tanpa melempar error', async () => {
    streamingState.isRunning = true;
    streamingState.latestOrderbookMap.set('EMPTY1', {
      symbol: 'EMPTY1',
      lastPrice: null,
      priceChangePct: null,
      orderbookList: [],
      isDirty: false,
      lastUpdated: null,
      lastFingerprint: null,
      lastSource: null,
    });
    streamingState.latestOrderbookMap.set('ERR1', {
      symbol: 'ERR1',
      lastPrice: null,
      priceChangePct: null,
      orderbookList: [],
      isDirty: false,
      lastUpdated: null,
      lastFingerprint: null,
      lastSource: null,
    });
    streamingState.pages.set('EMPTY1', { isClosed: () => false });
    streamingState.pages.set('ERR1', { isClosed: () => false });

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const res = await syncLiveOrderbooksFromDom({
        _deps: {
          extractOrderbookFromPageFn: async (_page, sym) => {
            if (sym === 'ERR1') throw new Error('DOM detached');
            return { lastPriceRaw: '0', priceChangePctRaw: '0%', rawRows: [] };
          },
        },
      });

      assert.deepStrictEqual(res.emptySymbols, ['EMPTY1']);
      assert.deepStrictEqual(res.errorSymbols, ['ERR1']);
      assert.strictEqual(streamingState.diagnostics.domEmptyCount, 1);
      assert.strictEqual(streamingState.diagnostics.domErrorCount, 1);
      assert.ok(typeof streamingState.diagnostics.lastDomWarning === 'string');
    } finally {
      console.warn = origWarn;
    }
  });

  it('handleWebSocketFrame harus mengklasifikasikan frame binary opcode=2 dan mencetak log diagnostik saat DEBUG_WS=true', () => {
    const prevDebug = process.env.DEBUG_WS;
    const origLog = console.log;
    const logs = [];
    process.env.DEBUG_WS = 'true';
    console.log = (...args) => logs.push(args.join(' '));

    try {
      handleWebSocketFrame('BBCA', 'CgQIARAA', { opcode: 2 });
      assert.strictEqual(streamingState.diagnostics.wsFramesTotal, 1);
      assert.strictEqual(streamingState.diagnostics.wsBinaryFrames, 1);
      assert.strictEqual(streamingState.diagnostics.lastWsSample.frameType, 'BINARY_BASE64');
      assert.strictEqual(streamingState.diagnostics.lastWsSample.opcode, 2);
      assert.ok(logs.some((l) => l.includes('[CDP WS BBCA]') && l.includes('BINARY_BASE64')));
    } finally {
      console.log = origLog;
      if (prevDebug === undefined) delete process.env.DEBUG_WS;
      else process.env.DEBUG_WS = prevDebug;
    }
  });
});
