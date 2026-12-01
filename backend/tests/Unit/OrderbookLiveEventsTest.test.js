import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  streamingState,
  orderbookEvents,
  emitOrderbookUpdate,
  clearEmitThrottleTimers,
  getLiveOrderbookSnapshot,
  handleWebSocketFrame,
  flushDirtyOrderbooksToDb,
} from '../../src/services/orderbookStreamService.js';
import * as puppeteerFacade from '../../src/services/puppeteerService.js';

describe('OrderbookLiveEventsTest (Unit)', () => {
  afterEach(() => {
    clearEmitThrottleTimers();
    streamingState.latestOrderbookMap.clear();
    streamingState.pages.clear();
    streamingState.isRunning = false;
    streamingState.isFlushing = false;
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
});
