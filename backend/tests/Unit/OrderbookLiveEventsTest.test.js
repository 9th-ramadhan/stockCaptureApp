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
import {
  decodeStockbitBinaryFrame,
  parseOrderbookPipeString,
  mergeBidOfferLevels,
} from '../../src/utils/stockbitProtoDecoder.js';
import {
  parseOrderbookApiResponse,
  extractOrderbookOnly,
} from '../../src/services/orderbookScraperService.js';
import * as puppeteerFacade from '../../src/services/puppeteerService.js';
import { captureConfig } from '../../src/config/captureConfig.js';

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

  it('handleWebSocketFrame harus mengklasifikasikan frame binary opcode=2 dan mencetak log diagnostik saat captureConfig.debug.ws=true', () => {
    const prevDebug = captureConfig.debug.ws;
    const origLog = console.log;
    const logs = [];
    captureConfig.debug.ws = true;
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
      captureConfig.debug.ws = prevDebug;
    }
  });

  it('decodeStockbitBinaryFrame harus mendekode frame asli Protobuf BID, OFFER, PRICE_TICK (Field 9 & Field 12), serta mengabaikan pong', () => {
    const offerFrame =
      'UmwKBEJCQ0ESZCNPfEJCQ0F8T0ZGRVJ8NjE1MDsyMTU7MTMwODMwMHw2MTc1OzQ1NTsyMjUwNDAwfDYyMDA7MTkyNDsxMzY0NjEwMHw2MjI1OzQ1ODs1MjEyNDAwfDYyNTA7NzM4OzU3MTMwMDA=';
    const bidFrame =
      'UmgKBEJCQ0ESYCNPfEJCQ0F8QklEfDYxMjU7MzAzOzE0MjQ4MDB8NjEwMDszMzE7MjYyMDAwMHw2MDc1OzM4NDszODcxMzAwfDYwNTA7NDgzOzQwNTM0MDB8NjAyNTs2MzE7Mzk1MzQwMA==';
    const field12PriceFrame =
      'YmsKBEJCQ0ESGTIwMjYtMTItMDJUMTA6MzA6MDArMDc6MDAZAAAAAADtt0AhAAAAAAAGuEApAAAAAADtt0AxAAAAAAAGuEA5AAAAAICJ6UBCEgkAAAAAAMBSQBG35odFysDzP0kAAAAAAFiAQA==';
    const field9TickFrame =
      'SjkKBEJCUkkRAAAAAABMqEAxAAAAAABgqEBaHzIwMjYtMTItMDJUMTA6MzE6MDkuNDEyMzMrMDc6MDA=';

    const offerDecoded = decodeStockbitBinaryFrame(offerFrame);
    assert.strictEqual(offerDecoded.type, 'ORDERBOOK');
    assert.strictEqual(offerDecoded.symbol, 'BBCA');
    assert.strictEqual(offerDecoded.side, 'OFFER');
    assert.strictEqual(offerDecoded.levels.length, 5);
    assert.deepStrictEqual(offerDecoded.levels[0], { price: 6150, freq: 215, lot: 13083 });
    assert.deepStrictEqual(offerDecoded.levels[1], { price: 6175, freq: 455, lot: 22504 });

    const bidDecoded = decodeStockbitBinaryFrame(bidFrame);
    assert.strictEqual(bidDecoded.type, 'ORDERBOOK');
    assert.strictEqual(bidDecoded.symbol, 'BBCA');
    assert.strictEqual(bidDecoded.side, 'BID');
    assert.strictEqual(bidDecoded.levels.length, 5);
    assert.deepStrictEqual(bidDecoded.levels[0], { price: 6125, freq: 303, lot: 14248 });

    const price12 = decodeStockbitBinaryFrame(field12PriceFrame);
    assert.deepStrictEqual(price12, {
      type: 'PRICE_TICK',
      symbol: 'BBCA',
      lastPrice: 6150,
      priceChangePct: 1.23,
    });

    const tick9 = decodeStockbitBinaryFrame(field9TickFrame);
    assert.deepStrictEqual(tick9, {
      type: 'PRICE_TICK',
      symbol: 'BBRI',
      lastPrice: 3110,
      priceChangePct: -0.32,
    });

    assert.strictEqual(decodeStockbitBinaryFrame('EgYKBHBvbmc='), null);
    assert.strictEqual(parseOrderbookPipeString('invalid'), null);
    assert.strictEqual(mergeBidOfferLevels(bidDecoded.levels, offerDecoded.levels).length, 5);
  });

  it('handleWebSocketFrame harus menggabungkan frame BID + OFFER + PRICE_TICK biner dan melindungi state dari overwrite DOM parsial', async () => {
    streamingState.isRunning = true;
    streamingState.latestOrderbookMap.set('BBCA', {
      symbol: 'BBCA',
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
    streamingState.pages.set('BBCA', { isClosed: () => false });

    const updates = [];
    orderbookEvents.on('orderbook_update', (p) => updates.push(p));

    const bidFrame =
      'UmgKBEJCQ0ESYCNPfEJCQ0F8QklEfDYxMjU7MzAzOzE0MjQ4MDB8NjEwMDszMzE7MjYyMDAwMHw2MDc1OzM4NDszODcxMzAwfDYwNTA7NDgzOzQwNTM0MDB8NjAyNTs2MzE7Mzk1MzQwMA==';
    const offerFrame =
      'UmwKBEJCQ0ESZCNPfEJCQ0F8T0ZGRVJ8NjE1MDsyMTU7MTMwODMwMHw2MTc1OzQ1NTsyMjUwNDAwfDYyMDA7MTkyNDsxMzY0NjEwMHw2MjI1OzQ1ODs1MjEyNDAwfDYyNTA7NzM4OzU3MTMwMDA=';
    const priceFrame =
      'YmsKBEJCQ0ESGTIwMjYtMTItMDJUMTA6MzA6MDArMDc6MDAZAAAAAADtt0AhAAAAAAAGuEApAAAAAADtt0AxAAAAAAAGuEA5AAAAAICJ6UBCEgkAAAAAAMBSQBG35odFysDzP0kAAAAAAFiAQA==';

    // 1. BID masuk
    handleWebSocketFrame('BBCA', bidFrame, { opcode: 2 });
    await new Promise((r) => setTimeout(r, 270));
    // 2. OFFER & PRICE masuk -> harus merge tanpa menghapus BID
    handleWebSocketFrame('BBCA', offerFrame, { opcode: 2 });
    await new Promise((r) => setTimeout(r, 270));
    handleWebSocketFrame('BBCA', priceFrame, { opcode: 2 });

    const state = streamingState.latestOrderbookMap.get('BBCA');
    assert.strictEqual(state.lastSource, 'WS');
    assert.strictEqual(state.lastPrice, 6150);
    assert.strictEqual(state.priceChangePct, 1.23);
    assert.strictEqual(state.orderbookList.length, 5);
    assert.strictEqual(state.orderbookList[0].bidPrice, 6125);
    assert.strictEqual(state.orderbookList[0].bidLot, 14248);
    assert.strictEqual(state.orderbookList[0].offerPrice, 6150);
    assert.strictEqual(state.orderbookList[0].offerLot, 13083);
    assert.strictEqual(streamingState.diagnostics.wsParsedUpdates, 3);
    assert.ok(updates.length >= 2);

    // 3. DOM Sync harus dilewati saat WS segar
    let domCalled = 0;
    await syncLiveOrderbooksFromDom({
      _deps: {
        extractOrderbookFromPageFn: async () => {
          domCalled += 1;
          return { lastPriceRaw: '6125', priceChangePctRaw: '0%', rawRows: [] };
        },
      },
    });
    assert.strictEqual(domCalled, 0);

    // 4. Flush DB dengan DOM parsial (1 baris) atau kosong (0 baris) tidak boleh menurunkan level 5 WS
    let savedPayload = null;
    await flushDirtyOrderbooksToDb({
      _deps: {
        extractOrderbookFromPageFn: async () => ({
          lastPriceRaw: '6125',
          priceChangePctRaw: '+0.5%',
          rawRows: [
            {
              bidFreq: '1',
              bidLot: '10',
              bidPrice: '6125',
              offerPrice: '6150',
              offerLot: '10',
              offerFreq: '1',
            },
          ],
        }),
        saveOrderbookToStagingFn: async (payload) => {
          savedPayload = payload;
          return { insertedRows: payload.orderbookList.length };
        },
        getMarketSessionFn: () => 'SESSION_1',
      },
    });

    assert.strictEqual(savedPayload.orderbookList.length, 5);
    assert.strictEqual(streamingState.diagnostics.domEmptyCount, 0);
  });

  it('parseOrderbookApiResponse harus mem-parsing response JSON Orderbook Stockbit (volume dalam lembar -> lot)', () => {
    const parsed = parseOrderbookApiResponse({
      data: {
        lastprice: 6150,
        percentage: 1.23,
        bid: [
          { price: '6125', que_num: '303', volume: '1424800' },
          { price: '6100', que_num: '331', volume: '2620000' },
        ],
        offer: [
          { price: '6150', que_num: '215', volume: '1308300' },
        ],
      },
    });

    assert.strictEqual(parsed.lastPrice, 6150);
    assert.strictEqual(parsed.priceChangePct, 1.23);
    assert.strictEqual(parsed.orderbookList.length, 2);
    assert.deepStrictEqual(parsed.orderbookList[0], {
      level_order: 1,
      bidFreq: 303,
      bidLot: 14248,
      bidPrice: 6125,
      offerPrice: 6150,
      offerLot: 13083,
      offerFreq: 215,
    });
    const nested = parseOrderbookApiResponse({
      data: {
        lastprice: '6,150',
        orderbook: {
          bid: [{ price: '6,125', que_num: '10', volume: '50000' }],
          offer: [],
        },
      },
    });
    assert.strictEqual(nested.lastPrice, 6150);
    assert.strictEqual(nested.orderbookList[0].bidLot, 500);
    assert.strictEqual(parseOrderbookApiResponse({}), null);
  });

  it('extractOrderbookOnly harus menangkap snapshot 10 level dari CDP WebSocket Protobuf meski DOM kosong dan me-detach CDP', async () => {
    let detached = false;
    const wsHandlers = [];
    const cdpClient = {
      send: async () => {},
      on: (ev, fn) => {
        if (ev === 'Network.webSocketFrameReceived') wsHandlers.push(fn);
      },
      detach: async () => {
        detached = true;
      },
    };

    const bidFrame =
      'UmgKBEJCQ0ESYCNPfEJCQ0F8QklEfDYxMjU7MzAzOzE0MjQ4MDB8NjEwMDszMzE7MjYyMDAwMHw2MDc1OzM4NDszODcxMzAwfDYwNTA7NDgzOzQwNTM0MDB8NjAyNTs2MzE7Mzk1MzQwMA==';
    const offerFrame =
      'UmwKBEJCQ0ESZCNPfEJCQ0F8T0ZGRVJ8NjE1MDsyMTU7MTMwODMwMHw2MTc1OzQ1NTsyMjUwNDAwfDYyMDA7MTkyNDsxMzY0NjEwMHw2MjI1OzQ1ODs1MjEyNDAwfDYyNTA7NzM4OzU3MTMwMDA=';
    const priceFrame =
      'YmsKBEJCQ0ESGTIwMjYtMTItMDJUMTA6MzA6MDArMDc6MDAZAAAAAADtt0AhAAAAAAAGuEApAAAAAADtt0AxAAAAAAAGuEA5AAAAAICJ6UBCEgkAAAAAAMBSQBG35odFysDzP0kAAAAAAFiAQA==';

    const mockPage = {
      url: () => 'https://stockbit.com/symbol/BBCA',
      createCDPSession: async () => cdpClient,
      on: () => {},
      off: () => {},
      goto: async () => {
        for (const fn of wsHandlers) {
          fn({ response: { payloadData: bidFrame, opcode: 2 } });
          fn({ response: { payloadData: offerFrame, opcode: 2 } });
          fn({ response: { payloadData: priceFrame, opcode: 2 } });
        }
      },
      waitForSelector: async () => {},
      evaluate: async () => ({ lastPriceRaw: '0', priceChangePctRaw: '0%', rawRows: [] }),
    };

    const res = await extractOrderbookOnly(mockPage, 'BBCA', { settleTimeoutMs: 500, pollIntervalMs: 50 });
    assert.strictEqual(detached, true);
    assert.strictEqual(res.lastPrice, 6150);
    assert.strictEqual(res.priceChangePct, 1.23);
    assert.strictEqual(res.orderbookList.length, 5);
    assert.strictEqual(res.orderbookList[0].bidPrice, 6125);
    assert.strictEqual(res.orderbookList[0].offerPrice, 6150);
  });

  it('extractOrderbookOnly harus menangkap snapshot dari response HTTP API orderbook saat WS sepi dan melempar error jika semua sumber kosong', async () => {
    const responseHandlers = [];
    const mockApiPage = {
      url: () => 'https://stockbit.com/symbol/BBRI',
      on: (ev, fn) => {
        if (ev === 'response') responseHandlers.push(fn);
      },
      off: (ev, fn) => {
        const idx = responseHandlers.indexOf(fn);
        if (idx >= 0) responseHandlers.splice(idx, 1);
      },
      goto: async () => {
        for (const fn of responseHandlers) {
          await fn({
            url: () => 'https://exodus.stockbit.com/company-price-feed/v2/orderbook/companies/BBRI',
            status: () => 200,
            json: async () => ({
              data: {
                lastprice: 3120,
                percentage: -0.32,
                bid: [{ price: '3110', que_num: '177', volume: '2316000' }],
                offer: [{ price: '3120', que_num: '120', volume: '1204700' }],
              },
            }),
          });
        }
      },
      waitForSelector: async () => {},
      evaluate: async () => ({ lastPriceRaw: '0', priceChangePctRaw: '0%', rawRows: [] }),
    };

    const res = await extractOrderbookOnly(mockApiPage, 'BBRI', { settleTimeoutMs: 500, pollIntervalMs: 50 });
    assert.strictEqual(res.lastPrice, 3120);
    assert.strictEqual(res.priceChangePct, -0.32);
    assert.strictEqual(res.orderbookList.length, 1);
    assert.strictEqual(res.orderbookList[0].bidLot, 23160);
    assert.strictEqual(responseHandlers.length, 0);

    // Uji guard 0 baris
    const emptyPage = {
      url: () => 'https://stockbit.com/symbol/ZERO',
      on: () => {},
      off: () => {},
      goto: async () => {},
      waitForSelector: async () => {},
      evaluate: async () => ({ lastPriceRaw: '0', priceChangePctRaw: '0%', rawRows: [] }),
    };

    await assert.rejects(
      () => extractOrderbookOnly(emptyPage, 'ZERO', { settleTimeoutMs: 80, pollIntervalMs: 30 }),
      /0 baris dari WS, API, maupun DOM/
    );
  });
});
