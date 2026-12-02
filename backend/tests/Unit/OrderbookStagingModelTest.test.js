import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../../src/config/db.js';
import {
  saveOrderbookToStaging,
  finalizeOrderbookStaging,
  getOrderbookSummaries,
} from '../../src/models/stockModel.js';

describe('OrderbookStagingModelTest (Unit & MySQL Integration)', () => {
  after(async () => {
    await pool.query("DELETE FROM orderbook_session_summaries WHERE stock_code = 'ZZTEST'").catch(() => {});
    await pool.end().catch(() => {});
  });

  it('saveOrderbookToStaging harus melakukan bulk insert ke stg_orderbook_entries tanpa capture_sessions', async () => {
    const queries = [];
    const fakePool = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return [{ affectedRows: 2 }];
      },
    };

    const res = await saveOrderbookToStaging(
      {
        stockCode: 'bbca',
        lastPrice: 9525,
        priceChangePct: 1.25,
        capturedAt: new Date('2026-11-30T18:30:00Z'), // 2026-12-01 02:30 WITA
        marketSession: 'SESSION_1',
        orderbookList: [
          { level_order: 1, bidFreq: 10, bidLot: 500, bidPrice: 9500, offerPrice: 9525, offerLot: 250, offerFreq: 5 },
          { level_order: 2, bidFreq: 8, bidLot: 300, bidPrice: 9475, offerPrice: 9550, offerLot: 400, offerFreq: 6 },
        ],
      },
      { dbPool: fakePool }
    );

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.stockCode, 'BBCA');
    assert.strictEqual(res.tradeDate, '2026-12-01');
    assert.strictEqual(res.capturedAt, '2026-12-01 02:30:00');
    assert.strictEqual(res.insertedRows, 2);
    assert.strictEqual(queries.length, 1);
    assert.match(queries[0].sql, /INSERT INTO stg_orderbook_entries/i);
    assert.doesNotMatch(queries[0].sql, /capture_sessions/i);
  });

  it('finalizeOrderbookStaging harus menjalankan BEGIN -> INSERT -> COMMIT baru TRUNCATE di luar transaksi', async () => {
    const ops = [];
    let released = false;
    const fakeConn = {
      beginTransaction: async () => ops.push('BEGIN'),
      query: async (sql) => {
        if (sql.includes('INSERT INTO orderbook_session_summaries')) {
          ops.push('INSERT_AGG');
          return [{ affectedRows: 2 }];
        }
        if (sql.includes('COUNT(*)')) {
          ops.push('COUNT');
          return [[{ totalRows: 20, groupCount: 2 }]];
        }
        if (sql.includes('TRUNCATE TABLE stg_orderbook_entries')) {
          ops.push('TRUNCATE');
          return [{}];
        }
        return [[]];
      },
      commit: async () => ops.push('COMMIT'),
      rollback: async () => ops.push('ROLLBACK'),
      release: () => {
        released = true;
      },
    };

    const res = await finalizeOrderbookStaging({
      truncateAfterCommit: true,
      dbPool: { getConnection: async () => fakeConn },
    });

    assert.deepStrictEqual(ops, ['BEGIN', 'COUNT', 'INSERT_AGG', 'COMMIT', 'TRUNCATE']);
    assert.strictEqual(released, true);
    assert.strictEqual(res.stagingRowsProcessed, 20);
    assert.strictEqual(res.summaryGroupsUpserted, 2);
    assert.strictEqual(res.isTruncated, true);
  });

  it('finalizeOrderbookStaging harus ROLLBACK tanpa TRUNCATE saat query agregasi gagal', async () => {
    const ops = [];
    let released = false;
    const fakeConn = {
      beginTransaction: async () => ops.push('BEGIN'),
      query: async (sql) => {
        if (sql.includes('INSERT INTO orderbook_session_summaries')) {
          ops.push('INSERT_ERROR');
          throw new Error('Simulasi deadlock ETL');
        }
        if (sql.includes('COUNT(*)')) {
          ops.push('COUNT');
          return [[{ totalRows: 10, groupCount: 1 }]];
        }
        if (sql.includes('TRUNCATE')) {
          ops.push('TRUNCATE');
        }
        return [[]];
      },
      commit: async () => ops.push('COMMIT'),
      rollback: async () => ops.push('ROLLBACK'),
      release: () => {
        released = true;
      },
    };

    await assert.rejects(
      () =>
        finalizeOrderbookStaging({
          truncateAfterCommit: true,
          dbPool: { getConnection: async () => fakeConn },
        }),
      /Simulasi deadlock ETL/
    );

    assert.deepStrictEqual(ops, ['BEGIN', 'COUNT', 'INSERT_ERROR', 'ROLLBACK']);
    assert.strictEqual(released, true);
  });

  it('Integrasi MySQL 8.0: saveOrderbookToStaging -> finalizeOrderbookStaging -> getOrderbookSummaries berjalan idempoten', async () => {
    const [existingStg] = await pool.query('SELECT COUNT(*) AS cnt FROM stg_orderbook_entries');
    if (Number(existingStg[0].cnt) > 0) {
      // Jangan sentuh jika ada data staging aktif milik pengguna
      return;
    }

    await saveOrderbookToStaging({
      stockCode: 'ZZTEST',
      lastPrice: 1000,
      tradeDate: '2026-11-25',
      marketSession: 'SESSION_1',
      capturedAt: new Date('2026-11-25T02:00:00Z'),
      orderbookList: [
        { level_order: 1, bidFreq: 2, bidLot: 100, bidPrice: 990, offerPrice: 1000, offerLot: 50, offerFreq: 1 },
        { level_order: 2, bidFreq: 1, bidLot: 100, bidPrice: 980, offerPrice: 1010, offerLot: 50, offerFreq: 1 },
      ],
    });

    await saveOrderbookToStaging({
      stockCode: 'ZZTEST',
      lastPrice: 1050,
      tradeDate: '2026-11-25',
      marketSession: 'SESSION_1',
      capturedAt: new Date('2026-11-25T02:01:00Z'),
      orderbookList: [
        { level_order: 1, bidFreq: 3, bidLot: 200, bidPrice: 1040, offerPrice: 1060, offerLot: 100, offerFreq: 2 },
      ],
    });

    const finRes = await finalizeOrderbookStaging({ truncateAfterCommit: true });
    assert.strictEqual(finRes.stagingRowsProcessed, 3);
    assert.strictEqual(finRes.summaryGroupsUpserted, 1);
    assert.strictEqual(finRes.isTruncated, true);

    const [afterStg] = await pool.query('SELECT COUNT(*) AS cnt FROM stg_orderbook_entries');
    assert.strictEqual(Number(afterStg[0].cnt), 0);

    const rows = await getOrderbookSummaries({ stockCode: 'ZZTEST', startDate: '2026-11-25', endDate: '2026-11-25' });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].open_price, 1000);
    assert.strictEqual(rows[0].high_price, 1050);
    assert.strictEqual(rows[0].low_price, 1000);
    assert.strictEqual(rows[0].close_price, 1050);
    assert.strictEqual(Number(rows[0].avg_spread), 15);
    assert.strictEqual(Number(rows[0].avg_total_bid_lot), 200);
    assert.strictEqual(Number(rows[0].avg_total_offer_lot), 100);
    assert.strictEqual(Number(rows[0].bid_offer_ratio), 2);
    assert.strictEqual(rows[0].snapshot_count, 2);

    // Pastikan Foreign Key lama pada orderbook_entries & broker_summaries tetap utuh
    const [fks] = await pool.query(
      "SELECT TABLE_NAME, REFERENCED_TABLE_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL"
    );
    const fkTables = fks.map((r) => `${r.TABLE_NAME}->${r.REFERENCED_TABLE_NAME}`);
    assert.ok(fkTables.includes('orderbook_entries->capture_sessions'));
    assert.ok(fkTables.includes('broker_summaries->capture_sessions'));
    assert.ok(!fkTables.some((s) => s.startsWith('stg_orderbook_entries->')));
  });
});
