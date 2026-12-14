import { Router } from 'express';
import {
  handleGetTradeAccountStatus,
  handleSwitchTradeAccount,
  handleGetPortfolio,
  handleGetOrders,
  handleBuyStock,
  handleSellStock,
  handleGetTradeHistory,
} from '../controllers/tradeController.js';

const router = Router();

// Status akun trading (VIRTUAL / REAL) & pindah akun eksplisit
router.get('/trade/account', handleGetTradeAccountStatus);
router.post('/trade/account/switch', handleSwitchTradeAccount);

// Portofolio kepemilikan & daftar order di Stockbit
router.get('/trade/portfolio', handleGetPortfolio);
router.get('/trade/orders', handleGetOrders);

// Eksekusi transaksi Beli (/symbol/:code) & Jual (/trade/portfolio -> tombol x)
router.post('/trade/buy', handleBuyStock);
router.post('/trade/sell', handleSellStock);

// Riwayat log transaksi lokal (MySQL trade_orders)
router.get('/trade/history', handleGetTradeHistory);

export default router;
