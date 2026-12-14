import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  planOrderSyncOperations,
  reconcileOrdersWithDatabase,
} from '../../src/models/tradeModel.js';
import { syncTradingOrders } from '../../src/services/stockbitTradeService.js';

describe('TradeOrderSyncTest (Unit)', () => {
  describe('planOrderSyncOperations()', () => {
    it('harus mencocokkan exact stockbit_order_id, backfill dari raw_response.data.order_ids, dan fuzzy match dalam 5 menit', () => {
      const localRows = [
        {
          id: 1,
          account_type: 'VIRTUAL',
          side: 'BUY',
          stock_code: 'AXIO',
          price: 152,
          price_average: null,
          lot: 1,
          lot_done: 0,
          lot_open: 0,
          estimated_amount: 15223,
          amount_matched: 0,
          fee: 0,
          status: 'SUBMITTED',
          stockbit_order_id: '17925009',
          broker_message: 'Buy order is now placed',
          raw_response: { data: { order_id: '17925009' } },
          executed_at: '2026-12-14 17:15:27',
        },
        {
          id: 2,
          account_type: 'VIRTUAL',
          side: 'SELL',
          stock_code: 'AXIO',
          price: 155,
          price_average: null,
          lot: 1,
          lot_done: 0,
          lot_open: 0,
          estimated_amount: 15461,
          amount_matched: 0,
          fee: 0,
          status: 'SUBMITTED',
          stockbit_order_id: null,
          broker_message: 'Sell order is now placed',
          raw_response: JSON.stringify({ data: { order_ids: ['17925012'] } }),
          executed_at: '2026-12-14 17:16:11',
        },
        {
          id: 3,
          account_type: 'VIRTUAL',
          side: 'BUY',
          stock_code: 'BBCA',
          price: 5800,
          price_average: null,
          lot: 2,
          lot_done: 0,
          lot_open: 0,
          estimated_amount: 1160000,
          amount_matched: 0,
          fee: 0,
          status: 'SUBMITTED',
          stockbit_order_id: null,
          broker_message: 'Order placed',
          raw_response: null,
          executed_at: '2026-12-14 10:00:00',
        },
        {
          id: 4,
          account_type: 'VIRTUAL',
          side: 'BUY',
          stock_code: 'TLKM',
          price: 2800,
          lot: 1,
          status: 'SUBMITTED',
          stockbit_order_id: null,
          broker_message: 'Trading tidak diperolehkan diluar jam pasar',
          executed_at: '2026-12-14 17:37:41',
        },
      ];

      const stockbitOrders = [
        {
          id: '17925009',
          marketOrderId: '17925009',
          action: 'BUY',
          symbol: 'AXIO',
          status: 'REJECTED',
          price: 152,
          priceAverage: 152,
          lotOrdered: 1,
          lotDone: 0,
          lotOpen: 0,
          amountInvested: 15230,
          amountMatched: 0,
          fee: 0,
          message: 'Virtual trading is not active',
          time: { created: '2026-12-14T09:15:29Z' },
        },
        {
          id: '17925012',
          marketOrderId: '17925012',
          action: 'SELL',
          symbol: 'AXIO',
          status: 'REJECTED',
          price: 155,
          priceAverage: 155,
          lotOrdered: 1,
          lotDone: 0,
          lotOpen: 0,
          amountInvested: 15453.5,
          amountMatched: 0,
          fee: 0,
          message: 'Virtual trading is not active',
          time: { created: '2026-12-14T09:16:12Z' },
        },
        {
          id: '17920001',
          marketOrderId: '17920001',
          action: 'BUY',
          symbol: 'BBCA',
          status: 'MATCH',
          price: 5800,
          priceAverage: 5808.7,
          lotOrdered: 2,
          lotDone: 2,
          lotOpen: 0,
          amountInvested: 1161740,
          amountMatched: 1161740,
          fee: 1740,
          message: '',
          time: { created: '2026-12-14T02:02:00Z' }, // 10:02 WITA (dalam 5 menit)
        },
        {
          id: '17924579',
          marketOrderId: '17924579',
          action: 'BUY',
          symbol: 'AXIO',
          status: 'MATCH',
          price: 149,
          priceAverage: 149.298,
          lotOrdered: 1,
          lotDone: 1,
          lotOpen: 0,
          amountInvested: 14929.8,
          amountMatched: 14929.8,
          fee: 29.8,
          message: '',
          time: { created: '2026-12-14T08:43:31Z' },
        },
      ];

      const plan = planOrderSyncOperations({
        localRows,
        stockbitOrders,
        accountType: 'VIRTUAL',
        importUnmatched: true,
      });

      assert.strictEqual(plan.updates.length, 3);
      assert.strictEqual(plan.unchanged.length, 0);
      assert.strictEqual(plan.inserts.length, 1);
      assert.strictEqual(plan.staleLocalOrders.length, 1);

      const u1 = plan.updates.find((u) => u.localId === 1);
      assert.strictEqual(u1.matchStrategy, 'EXACT_ORDER_ID');
      assert.strictEqual(u1.status, 'REJECTED');
      assert.strictEqual(u1.brokerMessage, 'Virtual trading is not active');

      const u2 = plan.updates.find((u) => u.localId === 2);
      assert.strictEqual(u2.matchStrategy, 'RAW_RESPONSE_ORDER_ID');
      assert.strictEqual(u2.stockbitOrderId, '17925012');
      assert.strictEqual(u2.status, 'REJECTED');

      const u3 = plan.updates.find((u) => u.localId === 3);
      assert.strictEqual(u3.matchStrategy, 'FUZZY_ATTRIBUTES');
      assert.strictEqual(u3.status, 'MATCH');
      assert.strictEqual(u3.lotDone, 2);
      assert.strictEqual(u3.fee, 1740);
      assert.strictEqual(u3.brokerMessage, 'Order placed'); // Mempertahankan broker_message lokal saat remote kosong

      assert.strictEqual(plan.inserts[0].stockbitOrderId, '17924579');
      assert.strictEqual(plan.inserts[0].status, 'MATCH');
      assert.strictEqual(plan.inserts[0].fee, 29.8);
      assert.strictEqual(plan.staleLocalOrders[0].id, 4);
    });

    it('harus menghormati importUnmatched=false dan menghasilkan 0 update saat sync ulang (idempoten)', () => {
      const localRows = [
        {
          id: 10,
          account_type: 'VIRTUAL',
          side: 'BUY',
          stock_code: 'AXIO',
          price: 149,
          price_average: 149.298,
          lot: 1,
          lot_done: 1,
          lot_open: 0,
          estimated_amount: 14929.8,
          amount_matched: 14929.8,
          fee: 29.8,
          status: 'MATCH',
          stockbit_order_id: '17924579',
          broker_message: null,
          executed_at: '2026-12-14 16:43:31',
        },
      ];

      const stockbitOrders = [
        {
          id: '17924579',
          marketOrderId: '17924579',
          action: 'BUY',
          symbol: 'AXIO',
          status: 'MATCH',
          price: 149,
          priceAverage: 149.298,
          lotOrdered: 1,
          lotDone: 1,
          lotOpen: 0,
          amountInvested: 14929.8,
          amountMatched: 14929.8,
          fee: 29.8,
          message: '',
        },
        {
          id: '17999999',
          marketOrderId: '17999999',
          action: 'SELL',
          symbol: 'BBRI',
          status: 'OPEN',
          price: 4200,
          priceAverage: 4200,
          lotOrdered: 3,
          lotDone: 0,
          lotOpen: 3,
          amountInvested: 1260000,
          amountMatched: 0,
          fee: 0,
          message: '',
        },
      ];

      const plan = planOrderSyncOperations({
        localRows,
        stockbitOrders,
        accountType: 'VIRTUAL',
        importUnmatched: false,
      });

      assert.strictEqual(plan.updates.length, 0);
      assert.strictEqual(plan.unchanged.length, 1);
      assert.strictEqual(plan.inserts.length, 0);
      assert.strictEqual(plan.unmatchedStockbitOrders.length, 1);
      assert.strictEqual(plan.unmatchedStockbitOrders[0].id, '17999999');
    });
  });

  describe('reconcileOrdersWithDatabase() (Transaction & Rollback)', () => {
    it('harus menjalankan UPDATE + INSERT di dalam transaksi dan commit', async () => {
      const queries = [];
      let committed = false;
      let released = false;

      const fakeConn = {
        beginTransaction: async () => queries.push('BEGIN'),
        query: async (sql, params) => {
          queries.push({ sql: sql.trim().split('\n')[0], params });
          if (sql.includes('SELECT id, account_type')) {
            return [
              [
                {
                  id: 1,
                  account_type: 'VIRTUAL',
                  side: 'BUY',
                  stock_code: 'AXIO',
                  price: 152,
                  price_average: null,
                  lot: 1,
                  lot_done: 0,
                  lot_open: 0,
                  estimated_amount: 15223,
                  amount_matched: 0,
                  fee: 0,
                  status: 'SUBMITTED',
                  stockbit_order_id: '17925009',
                  broker_message: 'Buy order is now placed',
                  raw_response: null,
                  executed_at: '2026-12-14 17:15:27',
                },
              ],
            ];
          }
          if (sql.startsWith('INSERT INTO trade_orders')) {
            return [{ insertId: 99 }];
          }
          return [{ affectedRows: 1 }];
        },
        commit: async () => {
          committed = true;
        },
        rollback: async () => {},
        release: () => {
          released = true;
        },
      };

      const res = await reconcileOrdersWithDatabase(
        {
          accountType: 'VIRTUAL',
          importUnmatched: true,
          stockbitOrders: [
            {
              id: '17925009',
              action: 'BUY',
              symbol: 'AXIO',
              status: 'MATCH',
              price: 152,
              priceAverage: 152.23,
              lotOrdered: 1,
              lotDone: 1,
              lotOpen: 0,
              amountInvested: 15223,
              amountMatched: 15223,
              fee: 23,
              message: '',
            },
            {
              id: '17924579',
              action: 'BUY',
              symbol: 'AXIO',
              status: 'MATCH',
              price: 149,
              priceAverage: 149.298,
              lotOrdered: 1,
              lotDone: 1,
              lotOpen: 0,
              amountInvested: 14929.8,
              amountMatched: 14929.8,
              fee: 29.8,
              message: '',
            },
          ],
        },
        { dbPool: { getConnection: async () => fakeConn } }
      );

      assert.strictEqual(committed, true);
      assert.strictEqual(released, true);
      assert.strictEqual(res.updatedCount, 1);
      assert.strictEqual(res.importedCount, 1);
      assert.strictEqual(res.importedOrders[0].id, 99);
    });

    it('harus rollback dan release koneksi jika query gagal', async () => {
      let rolledBack = false;
      let released = false;

      const fakeConn = {
        beginTransaction: async () => {},
        query: async () => {
          throw new Error('SQL deadlock');
        },
        commit: async () => {},
        rollback: async () => {
          rolledBack = true;
        },
        release: () => {
          released = true;
        },
      };

      await assert.rejects(
        () =>
          reconcileOrdersWithDatabase(
            { accountType: 'VIRTUAL', stockbitOrders: [] },
            { dbPool: { getConnection: async () => fakeConn } }
          ),
        /SQL deadlock/
      );

      assert.strictEqual(rolledBack, true);
      assert.strictEqual(released, true);
    });
  });

  describe('syncTradingOrders()', () => {
    it('harus memanggil getTradingOrders dan reconcileOrdersWithDatabase serta menghormati guard expectedAccountType', async () => {
      const ok = await syncTradingOrders({
        expectedAccountType: 'VIRTUAL',
        importUnmatched: true,
        _deps: {
          getTradingOrdersFn: async () => ({
            accountStatus: { accountType: 'VIRTUAL', isVirtual: true },
            orders: [{ id: '1', action: 'BUY', symbol: 'AXIO', status: 'MATCH', price: 149, lotOrdered: 1 }],
          }),
          reconcileOrdersWithDatabaseFn: async ({ accountType, stockbitOrders }) => ({
            accountType,
            totalStockbitOrders: stockbitOrders.length,
            updatedCount: 1,
            importedCount: 0,
          }),
        },
      });

      assert.strictEqual(ok.success, true);
      assert.strictEqual(ok.syncSummary.updatedCount, 1);

      await assert.rejects(
        () =>
          syncTradingOrders({
            expectedAccountType: 'REAL',
            _deps: {
              getTradingOrdersFn: async () => ({
                accountStatus: { accountType: 'VIRTUAL', isVirtual: true },
                orders: [],
              }),
              reconcileOrdersWithDatabaseFn: async () => ({}),
            },
          }),
        (err) => err.statusCode === 409 && err.code === 'ACCOUNT_TYPE_MISMATCH'
      );
    });
  });
});
