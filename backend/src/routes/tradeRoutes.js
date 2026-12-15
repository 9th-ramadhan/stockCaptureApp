import { Router } from 'express';
import {
  handleGetSymbolQuote,
  handleGetTradeAccountStatus,
  handleSwitchTradeAccount,
  handleGetPortfolio,
  handleGetOrders,
  handleSyncTradeOrders,
  handleBuyStock,
  handleSellStock,
  handleAmendOrder,
  handleCancelOrder,
  handleGetTradeHistory,
} from '../controllers/tradeController.js';

const router = Router();

// Status akun trading (VIRTUAL / REAL) & pindah akun eksplisit
router.get('/trade/account', handleGetTradeAccountStatus);
router.post('/trade/account/switch', handleSwitchTradeAccount);

// Portofolio kepemilikan, quote harga emiten, & daftar order di Stockbit (+ sinkronisasi ke trade_orders)
router.get('/trade/quote/:symbol', handleGetSymbolQuote);
router.get('/trade/portfolio', handleGetPortfolio);
router.get('/trade/orders', handleGetOrders);
router.post('/trade/orders/sync', handleSyncTradeOrders);

// Eksekusi transaksi Beli (/symbol/:code) & Jual (/trade/portfolio -> tombol x)
router.post('/trade/buy', handleBuyStock);
router.post('/trade/sell', handleSellStock);

// Amend & Cancel order aktif (/trade/order)
router.patch('/trade/orders/:orderId', handleAmendOrder);
router.post('/trade/orders/:orderId/amend', handleAmendOrder);
router.delete('/trade/orders/:orderId', handleCancelOrder);
router.post('/trade/orders/:orderId/cancel', handleCancelOrder);

// Riwayat log transaksi lokal (MySQL trade_orders)
router.get('/trade/history', handleGetTradeHistory);

export default router;
