import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import app from '../../src/server.js';
import pool from '../../src/config/db.js';

describe('StagingAndBroksumApiTest (Feature)', () => {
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

  it('POST /api/capture/broksum harus menolak tanggal masa depan atau startDate > endDate dengan HTTP 400', async () => {
    const futureRes = await fetch(`${baseUrl}/api/capture/broksum`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbols: ['BBCA'],
        startDate: '2099-01-01',
        endDate: '2099-01-05',
      }),
    });
    assert.strictEqual(futureRes.status, 400);
    const futureJson = await futureRes.json();
    assert.strictEqual(futureJson.status, 'error');

    const invertedRes = await fetch(`${baseUrl}/api/capture/broksum`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbols: ['BBCA'],
        startDate: '2026-11-28',
        endDate: '2026-11-24',
      }),
    });
    assert.strictEqual(invertedRes.status, 400);
  });

  it('GET /api/orderbook/summaries harus mengembalikan 200 dengan array data dan menolak query tanggal invalid dengan 400', async () => {
    const badRes = await fetch(`${baseUrl}/api/orderbook/summaries?startDate=not-a-date`);
    assert.strictEqual(badRes.status, 400);

    const okRes = await fetch(`${baseUrl}/api/orderbook/summaries?stockCode=BBCA&limit=10`);
    assert.strictEqual(okRes.status, 200);
    const okJson = await okRes.json();
    assert.strictEqual(okJson.status, 'success');
    assert.ok(Array.isArray(okJson.data));
    assert.strictEqual(typeof okJson.count, 'number');
  });

  it('POST /api/orderbook/staging/finalize harus mengembalikan 200 dengan struktur hasil finalisasi ETL', async () => {
    const res = await fetch(`${baseUrl}/api/orderbook/staging/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ truncateAfterCommit: false }),
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.status, 'success');
    assert.strictEqual(typeof json.data.stagingRowsProcessed, 'number');
    assert.strictEqual(typeof json.data.summaryGroupsUpserted, 'number');
    assert.strictEqual(typeof json.data.isTruncated, 'boolean');
    assert.strictEqual(typeof json.data.durationMs, 'number');
  });
});
