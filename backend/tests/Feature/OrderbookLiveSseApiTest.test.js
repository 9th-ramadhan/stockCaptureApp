import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import app from '../../src/server.js';
import {
  streamingState,
  orderbookEvents,
  clearEmitThrottleTimers,
} from '../../src/services/orderbookStreamService.js';

describe('OrderbookLiveSseApiTest (Feature)', () => {
  let server;
  let baseUrl;

  before((t, done) => {
    server = app.listen(0, () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      done();
    });
  });

  afterEach(() => {
    clearEmitThrottleTimers();
    streamingState.latestOrderbookMap.clear();
  });

  after((t, done) => {
    if (server) {
      server.close(done);
    } else {
      done();
    }
  });

  it('GET /api/stream/orderbook/live harus mengirim snapshot awal, meneruskan event live, mengizinkan CORS frontend, dan melepas listener saat disconnect', async () => {
    streamingState.latestOrderbookMap.set('BBCA', {
      symbol: 'BBCA',
      lastPrice: 9700,
      priceChangePct: 1.04,
      orderbookList: [
        {
          level_order: 1,
          bidFreq: 5,
          bidLot: 200,
          bidPrice: 9675,
          offerPrice: 9700,
          offerLot: 150,
          offerFreq: 4,
        },
      ],
      isDirty: false,
      lastUpdated: '2026-12-02T01:30:00.000Z',
    });

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/stream/orderbook/live`, {
      headers: { Origin: 'http://localhost:5173' },
      signal: controller.signal,
    });

    assert.strictEqual(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    assert.ok((res.headers.get('cache-control') || '').includes('no-cache'));
    assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readUntil = async (predicate, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        if (Date.now() > deadline) {
          throw new Error(`Timeout menunggu data SSE. Buffer:\n${buffer}`);
        }
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    };

    // 1. Verifikasi snapshot awal langsung terkirim
    await readUntil((txt) => txt.includes('event: snapshot') && txt.includes('"BBCA"'));

    // 2. Pastikan listener terpasang lalu pancarkan event orderbook_update & flush_complete
    assert.strictEqual(orderbookEvents.listenerCount('orderbook_update'), 1);
    assert.strictEqual(orderbookEvents.listenerCount('flush_complete'), 1);

    orderbookEvents.emit('orderbook_update', {
      symbol: 'BBCA',
      lastPrice: 9725,
      priceChangePct: 1.3,
      marketSession: 'SESSION_1',
      orderbook: [],
      capturedAt: '2026-12-02T01:30:01.000Z',
    });

    orderbookEvents.emit('flush_complete', {
      flushCount: 1,
      savedCount: 1,
      savedSymbols: ['BBCA'],
      flushDurationMs: 42,
      flushDurationSeconds: 0.04,
      lastFlushTime: '2026-12-02T01:30:30.000Z',
      totalSessionsSaved: 1,
      marketSession: 'SESSION_1',
    });

    await readUntil(
      (txt) =>
        txt.includes('event: orderbook_update') &&
        txt.includes('9725') &&
        txt.includes('event: flush_complete') &&
        txt.includes('"flushDurationMs":42')
    );

    // 3. Putus koneksi klien dan pastikan listener dilepas otomatis
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // Abaikan error abort
    }

    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.strictEqual(orderbookEvents.listenerCount('orderbook_update'), 0);
    assert.strictEqual(orderbookEvents.listenerCount('flush_complete'), 0);
    assert.strictEqual(orderbookEvents.listenerCount('stream_status'), 0);
  });
});
