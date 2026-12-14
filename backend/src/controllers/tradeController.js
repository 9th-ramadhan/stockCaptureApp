import {
  getTradingAccountStatus,
  switchTradingAccount,
  getTradingPortfolio,
  getTradingOrders,
  executeBuyOrder,
  executeSellOrder,
  validateOrderParams,
  normalizeAccountTypeInput,
} from '../services/puppeteerService.js';
import { getTradeOrderHistory } from '../models/tradeModel.js';

/**
 * Mengambil status akun trading saat ini (VIRTUAL / REAL) tanpa mengubah jenis akun.
 * GET /api/trade/account
 */
export async function handleGetTradeAccountStatus(req, res, next) {
  try {
    const headless = req.query?.headless !== 'false';
    const result = await getTradingAccountStatus({ headless });
    return res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal membaca status akun trading Stockbit';
    next(error);
  }
}

/**
 * Mengubah jenis akun trading secara eksplisit (HANYA jika parameter accountType diisi).
 * POST /api/trade/account/switch
 */
export async function handleSwitchTradeAccount(req, res, next) {
  try {
    const { accountType, headless = true } = req.body || {};
    const normalized = normalizeAccountTypeInput(accountType);
    if (!normalized) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter accountType wajib diisi (VIRTUAL atau REAL).',
      });
    }

    const result = await switchTradingAccount({
      accountType: normalized,
      headless: headless !== false,
    });
    return res.status(200).json({
      status: 'success',
      message: result.switched
        ? `Akun trading berhasil diubah ke ${result.accountStatus?.accountType}`
        : `Akun trading sudah berada pada mode ${result.accountStatus?.accountType}`,
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal mengubah jenis akun trading Stockbit';
    next(error);
  }
}

/**
 * Mengambil portofolio saham milik akun aktif saat ini.
 * GET /api/trade/portfolio
 */
export async function handleGetPortfolio(req, res, next) {
  try {
    const headless = req.query?.headless !== 'false';
    const includeOrders = req.query?.includeOrders === 'true';
    const result = await getTradingPortfolio({ headless, includeOrders });
    return res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal mengambil data portofolio Stockbit';
    next(error);
  }
}

/**
 * Mengambil daftar order aktif/riwayat hari ini dari Stockbit.
 * GET /api/trade/orders
 */
export async function handleGetOrders(req, res, next) {
  try {
    const headless = req.query?.headless !== 'false';
    const result = await getTradingOrders({ headless });
    return res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal mengambil daftar order Stockbit';
    next(error);
  }
}

/**
 * Mengeksekusi pembelian saham melalui https://stockbit.com/symbol/{symbol}.
 * POST /api/trade/buy
 */
export async function handleBuyStock(req, res, next) {
  try {
    const {
      symbol,
      price,
      lot,
      dryRun = false,
      switchAccountTo = null,
      expectedAccountType = null,
      allowNonStandardTick = false,
      headless = true,
    } = req.body || {};

    // Validasi input sebelum membuka browser
    validateOrderParams({
      symbol,
      price,
      lot,
      side: 'BUY',
      allowNonStandardTick: Boolean(allowNonStandardTick),
    });
    const normalizedSwitch = normalizeAccountTypeInput(switchAccountTo);
    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);

    const result = await executeBuyOrder({
      symbol,
      price,
      lot,
      dryRun: Boolean(dryRun),
      switchAccountTo: normalizedSwitch,
      expectedAccountType: normalizedExpected,
      allowNonStandardTick: Boolean(allowNonStandardTick),
      headless: headless !== false,
    });

    return res.status(200).json({
      status: 'success',
      message: result.dryRun
        ? `Simulasi (dry-run) order BUY ${result.symbol} berhasil divalidasi`
        : `Order BUY ${result.symbol} berhasil diproses (${result.order?.status || 'SUBMITTED'})`,
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal memproses order beli saham Stockbit';
    next(error);
  }
}

/**
 * Mengeksekusi penjualan saham yang sudah dimiliki melalui https://stockbit.com/trade/portfolio.
 * POST /api/trade/sell
 */
export async function handleSellStock(req, res, next) {
  try {
    const {
      symbol,
      price,
      lot,
      dryRun = false,
      switchAccountTo = null,
      expectedAccountType = null,
      allowNonStandardTick = false,
      headless = true,
    } = req.body || {};

    // Validasi input sebelum membuka browser
    validateOrderParams({
      symbol,
      price,
      lot,
      side: 'SELL',
      allowNonStandardTick: Boolean(allowNonStandardTick),
    });
    const normalizedSwitch = normalizeAccountTypeInput(switchAccountTo);
    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);

    const result = await executeSellOrder({
      symbol,
      price,
      lot,
      dryRun: Boolean(dryRun),
      switchAccountTo: normalizedSwitch,
      expectedAccountType: normalizedExpected,
      allowNonStandardTick: Boolean(allowNonStandardTick),
      headless: headless !== false,
    });

    return res.status(200).json({
      status: 'success',
      message: result.dryRun
        ? `Simulasi (dry-run) order SELL ${result.symbol} berhasil divalidasi`
        : `Order SELL ${result.symbol} berhasil diproses (${result.order?.status || 'SUBMITTED'})`,
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal memproses order jual saham Stockbit';
    next(error);
  }
}

/**
 * Mengambil riwayat order jual/beli yang tersimpan di database lokal (`trade_orders`).
 * GET /api/trade/history
 */
export async function handleGetTradeHistory(req, res, next) {
  try {
    const { stockCode = null, side = null, accountType = null, limit = 50, offset = 0 } = req.query || {};

    if (side && !['BUY', 'SELL'].includes(String(side).trim().toUpperCase())) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter query side harus BUY atau SELL.',
      });
    }

    if (accountType && !['VIRTUAL', 'REAL', 'UNKNOWN'].includes(String(accountType).trim().toUpperCase())) {
      return res.status(400).json({
        status: 'error',
        message: 'Parameter query accountType harus VIRTUAL, REAL, atau UNKNOWN.',
      });
    }

    const rows = await getTradeOrderHistory({
      stockCode: stockCode ? String(stockCode).trim().toUpperCase() : null,
      side: side ? String(side).trim().toUpperCase() : null,
      accountType: accountType ? String(accountType).trim().toUpperCase() : null,
      limit: Number(limit) || 50,
      offset: Number(offset) || 0,
    });

    return res.status(200).json({
      status: 'success',
      data: rows,
      count: rows.length,
    });
  } catch (error) {
    error.customMessage = 'Gagal mengambil riwayat order trading lokal';
    next(error);
  }
}
