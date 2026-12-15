import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import app from '../../src/server.js';
import pool from '../../src/config/db.js';

describe('TradeApiTest (Feature)', () => {
  let server;
  let baseUrl;

  before((t, done) => {
    server = app.listen(0, () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      done();
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pool.end().catch(() => {});
  });

  it('POST /api/trade/buy harus menolak simbol invalid, harga/lot invalid, fraksi harga salah, atau switchAccountTo invalid dengan HTTP 400', async () => {
    const badSymbol = await fetch(`${baseUrl}/api/trade/buy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AB', price: 5800, lot: 1 }),
    });
    assert.strictEqual(badSymbol.status, 400);
    const badSymbolJson = await badSymbol.json();
    assert.strictEqual(badSymbolJson.requiresLogin, false);

    const badTick = await fetch(`${baseUrl}/api/trade/buy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BBCA', price: 5810, lot: 1 }),
    });
    assert.strictEqual(badTick.status, 400);

    const badLot = await fetch(`${baseUrl}/api/trade/buy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BBCA', price: 5800, lot: 0 }),
    });
    assert.strictEqual(badLot.status, 400);

    const badAccount = await fetch(`${baseUrl}/api/trade/buy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BBCA', price: 5800, lot: 1, switchAccountTo: 'INVALID' }),
    });
    assert.strictEqual(badAccount.status, 400);
  });

  it('POST /api/trade/sell harus menolak input invalid dengan HTTP 400', async () => {
    const res = await fetch(`${baseUrl}/api/trade/sell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AXIO', price: -10, lot: 1 }),
    });
    assert.strictEqual(res.status, 400);
    const json = await res.json();
    assert.strictEqual(json.status, 'error');
    assert.strictEqual(json.requiresLogin, false);
  });

  it('POST /api/trade/account/switch harus menolak jika accountType kosong atau invalid dengan HTTP 400', async () => {
    const emptyRes = await fetch(`${baseUrl}/api/trade/account/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(emptyRes.status, 400);

    const badRes = await fetch(`${baseUrl}/api/trade/account/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountType: 'OTHER' }),
    });
    assert.strictEqual(badRes.status, 400);
  });

  it('GET /api/trade/history harus mengembalikan 200 dengan array data dan menolak filter side invalid dengan 400', async () => {
    const badRes = await fetch(`${baseUrl}/api/trade/history?side=HOLD`);
    assert.strictEqual(badRes.status, 400);

    const okRes = await fetch(`${baseUrl}/api/trade/history?limit=10`);
    assert.strictEqual(okRes.status, 200);
    const okJson = await okRes.json();
    assert.strictEqual(okJson.status, 'success');
    assert.ok(Array.isArray(okJson.data));
    assert.strictEqual(typeof okJson.count, 'number');
  });

  it('PATCH /api/trade/orders/:orderId dan POST /api/trade/orders/:orderId/amend harus menolak input invalid dengan HTTP 400', async () => {
    const emptyAmend = await fetch(`${baseUrl}/api/trade/orders/17925009`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(emptyAmend.status, 400);

    const badTickAmend = await fetch(`${baseUrl}/api/trade/orders/17925009/amend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ price: 5810 }),
    });
    assert.strictEqual(badTickAmend.status, 400);
  });

  it('DELETE /api/trade/orders/:orderId dan POST /api/trade/orders/:orderId/cancel harus menolak expectedAccountType invalid dengan HTTP 400', async () => {
    const badCancel = await fetch(`${baseUrl}/api/trade/orders/17925009`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedAccountType: 'INVALID' }),
    });
    assert.strictEqual(badCancel.status, 400);

    const badCancelPost = await fetch(`${baseUrl}/api/trade/orders/17925009/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ switchAccountTo: 'OTHER' }),
    });
    assert.strictEqual(badCancelPost.status, 400);
  });

  it('POST /api/trade/orders/sync harus menolak expectedAccountType invalid dengan HTTP 400', async () => {
    const res = await fetch(`${baseUrl}/api/trade/orders/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedAccountType: 'DEMO' }),
    });
    assert.strictEqual(res.status, 400);
    const json = await res.json();
    assert.strictEqual(json.status, 'error');
    assert.strictEqual(json.requiresLogin, false);
  });

  it('GET /api/trade/history?status=SUBMITTED harus mengembalikan 200 dengan kolom hasil sinkronisasi', async () => {
    const res = await fetch(`${baseUrl}/api/trade/history?status=SUBMITTED&limit=5`);
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.status, 'success');
    assert.ok(Array.isArray(json.data));
    if (json.data.length > 0) {
      assert.ok('lot_done' in json.data[0]);
      assert.ok('price_average' in json.data[0]);
      assert.ok('fee' in json.data[0]);
      assert.ok('synced_at' in json.data[0]);
    }
  });

  it('POST /api/trade/buy dan PATCH /api/trade/orders/:orderId harus menolak priceMode invalid dengan HTTP 400', async () => {
    const badBuyMode = await fetch(`${baseUrl}/api/trade/buy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BBCA', lot: 1, priceMode: 'MARKET' }),
    });
    assert.strictEqual(badBuyMode.status, 400);

    const badAmendMode = await fetch(`${baseUrl}/api/trade/orders/17925009`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priceMode: 'AUTO' }),
    });
    assert.strictEqual(badAmendMode.status, 400);
  });

  it('GET /api/trade/quote/:symbol menolak simbol tidak valid dengan HTTP 400 & POST /api/trade/sell menerima flag preventLoss', async () => {
    const badQuote = await fetch(`${baseUrl}/api/trade/quote/X`);
    assert.strictEqual(badQuote.status, 400);
    const badQuoteJson = await badQuote.json();
    assert.strictEqual(badQuoteJson.status, 'error');
    assert.strictEqual(badQuoteJson.requiresLogin, false);

    const badSellWithPreventLoss = await fetch(`${baseUrl}/api/trade/sell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AXIO', price: 0, lot: 1, preventLoss: true }),
    });
    assert.strictEqual(badSellWithPreventLoss.status, 400);
  });
});
