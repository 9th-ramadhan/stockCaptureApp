import {
  getTradingSymbolQuote,
  getTradingAccountStatus,
  switchTradingAccount,
  getTradingPortfolio,
  getTradingOrders,
  syncTradingOrders,
  executeBuyOrder,
  executeSellOrder,
  executeAmendOrder,
  executeCancelOrder,
  validateOrderParams,
  validateAmendOrderParams,
  normalizeOrderId,
  normalizeAccountTypeInput,
  normalizeStockSymbol,
} from '../services/puppeteerService.js';
import { getTradeOrderHistory } from '../models/tradeModel.js';

/**
 * Mencari dan mengambil quote harga pasar live (last, bid, offer, ARA/ARB, tickSize, saran harga) untuk 1 emiten.
 * GET /api/trade/quote/:symbol
 */
export async function handleGetSymbolQuote(req, res, next) {
  try {
    const symbol = normalizeStockSymbol(req.params?.symbol);
    const headless = req.query?.headless !== 'false';
    const result = await getTradingSymbolQuote({ symbol, headless });
    return res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal mengambil quote harga pasar saham Stockbit';
    next(error);
  }
}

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
 * Mendukung query `?sync=true` untuk langsung menyinkronkan ke tabel lokal `trade_orders`.
 * GET /api/trade/orders
 */
export async function handleGetOrders(req, res, next) {
  try {
    const headless = req.query?.headless !== 'false';
    const shouldSync = req.query?.sync === 'true';

    if (shouldSync) {
      const importUnmatched = req.query?.importUnmatched !== 'false';
      const expectedAccountType = normalizeAccountTypeInput(req.query?.expectedAccountType);
      const result = await syncTradingOrders({
        importUnmatched,
        expectedAccountType,
        headless,
      });
      return res.status(200).json({
        status: 'success',
        message: 'Daftar order berhasil diambil dan disinkronkan ke database lokal',
        data: result,
      });
    }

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
 * Menyinkronkan status order terbaru dari `/trade/order` Stockbit ke database lokal `trade_orders`.
 * POST /api/trade/orders/sync
 */
export async function handleSyncTradeOrders(req, res, next) {
  try {
    const {
      importUnmatched = true,
      expectedAccountType = null,
      headless = true,
    } = req.body || {};

    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);
    const result = await syncTradingOrders({
      importUnmatched: importUnmatched !== false,
      expectedAccountType: normalizedExpected,
      headless: headless !== false,
    });

    return res.status(200).json({
      status: 'success',
      message: `Sinkronisasi order selesai (diperbarui: ${result.syncSummary?.updatedCount ?? 0}, diimpor: ${result.syncSummary?.importedCount ?? 0})`,
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal menyinkronkan status order Stockbit';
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
      price = null,
      lot,
      priceMode = 'LIMIT',
      dryRun = false,
      switchAccountTo = null,
      expectedAccountType = null,
      allowNonStandardTick = false,
      skipAraArbCheck = false,
      skipBalanceCheck = false,
      headless = true,
    } = req.body || {};

    // Validasi input sebelum membuka browser
    validateOrderParams({
      symbol,
      price,
      lot,
      side: 'BUY',
      priceMode,
      allowNonStandardTick: Boolean(allowNonStandardTick),
    });
    const normalizedSwitch = normalizeAccountTypeInput(switchAccountTo);
    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);

    const result = await executeBuyOrder({
      symbol,
      price,
      lot,
      priceMode,
      dryRun: Boolean(dryRun),
      switchAccountTo: normalizedSwitch,
      expectedAccountType: normalizedExpected,
      allowNonStandardTick: Boolean(allowNonStandardTick),
      skipAraArbCheck: Boolean(skipAraArbCheck),
      skipBalanceCheck: Boolean(skipBalanceCheck),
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
      price = null,
      lot,
      priceMode = 'LIMIT',
      dryRun = false,
      switchAccountTo = null,
      expectedAccountType = null,
      allowNonStandardTick = false,
      skipAraArbCheck = false,
      preventLoss = false,
      headless = true,
    } = req.body || {};

    // Validasi input sebelum membuka browser
    validateOrderParams({
      symbol,
      price,
      lot,
      side: 'SELL',
      priceMode,
      allowNonStandardTick: Boolean(allowNonStandardTick),
    });
    const normalizedSwitch = normalizeAccountTypeInput(switchAccountTo);
    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);

    const result = await executeSellOrder({
      symbol,
      price,
      lot,
      priceMode,
      dryRun: Boolean(dryRun),
      switchAccountTo: normalizedSwitch,
      expectedAccountType: normalizedExpected,
      allowNonStandardTick: Boolean(allowNonStandardTick),
      skipAraArbCheck: Boolean(skipAraArbCheck),
      preventLoss: Boolean(preventLoss),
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
    const { stockCode = null, side = null, accountType = null, status = null, limit = 50, offset = 0 } = req.query || {};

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
      status: status ? String(status).trim().toUpperCase() : null,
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

/**
 * Mengubah (Amend) harga dan/atau lot order yang masih OPEN/PARTIAL.
 * PATCH /api/trade/orders/:orderId atau POST /api/trade/orders/:orderId/amend
 */
export async function handleAmendOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const {
      price = null,
      lot = null,
      priceMode = 'LIMIT',
      dryRun = false,
      switchAccountTo = null,
      expectedAccountType = null,
      allowNonStandardTick = false,
      skipAraArbCheck = false,
      skipBalanceCheck = false,
      headless = true,
    } = req.body || {};

    validateAmendOrderParams({
      orderId,
      price,
      lot,
      priceMode,
      allowNonStandardTick: Boolean(allowNonStandardTick),
    });
    const normalizedSwitch = normalizeAccountTypeInput(switchAccountTo);
    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);

    const result = await executeAmendOrder({
      orderId,
      price,
      lot,
      priceMode,
      dryRun: Boolean(dryRun),
      switchAccountTo: normalizedSwitch,
      expectedAccountType: normalizedExpected,
      allowNonStandardTick: Boolean(allowNonStandardTick),
      skipAraArbCheck: Boolean(skipAraArbCheck),
      skipBalanceCheck: Boolean(skipBalanceCheck),
      headless: headless !== false,
    });

    return res.status(200).json({
      status: 'success',
      message: result.dryRun
        ? `Simulasi (dry-run) Amend order ${result.orderId} berhasil divalidasi`
        : `Order ${result.orderId} berhasil di-Amend (${result.amendedOrder?.status || 'SUBMITTED'})`,
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal mengubah (Amend) order saham Stockbit';
    next(error);
  }
}

/**
 * Membatalkan (Cancel / Withdraw) order yang masih OPEN/PARTIAL.
 * DELETE /api/trade/orders/:orderId atau POST /api/trade/orders/:orderId/cancel
 */
export async function handleCancelOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const {
      dryRun = false,
      switchAccountTo = null,
      expectedAccountType = null,
      headless = true,
    } = req.body || {};

    normalizeOrderId(orderId);
    const normalizedSwitch = normalizeAccountTypeInput(switchAccountTo);
    const normalizedExpected = normalizeAccountTypeInput(expectedAccountType);

    const result = await executeCancelOrder({
      orderId,
      dryRun: Boolean(dryRun),
      switchAccountTo: normalizedSwitch,
      expectedAccountType: normalizedExpected,
      headless: headless !== false,
    });

    return res.status(200).json({
      status: 'success',
      message: result.dryRun
        ? `Simulasi (dry-run) Cancel order ${result.orderId} berhasil divalidasi`
        : `Order ${result.orderId} berhasil dibatalkan (${result.cancelResult?.status || 'CANCELLED'})`,
      data: result,
    });
  } catch (error) {
    error.customMessage = error.statusCode ? error.message : 'Gagal membatalkan order saham Stockbit';
    next(error);
  }
}
