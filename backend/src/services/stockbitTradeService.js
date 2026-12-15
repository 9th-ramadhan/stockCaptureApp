import {
  saveTradeOrder,
  updateTradeOrderByStockbitId,
  reconcileOrdersWithDatabase,
} from '../models/tradeModel.js';
import { getMarketSession } from '../utils/marketScheduleHelper.js';
import {
  openBrowserSession,
  setupScraperPage,
  closeBrowserSession,
} from './browserService.js';
import { applyCookies, ensurePageAuthenticated, isAuthFlowUrl } from './authCookieService.js';
import { parseOrderbookApiResponse } from './orderbookScraperService.js';

const PORTFOLIO_URL = 'https://stockbit.com/trade/portfolio';
const ORDERS_URL = 'https://stockbit.com/trade/order';

let tradeQueueTail = Promise.resolve();

/**
 * Menjalankan operasi trading secara berurutan (single-flight lock) agar tab/modal
 * tidak saling bertabrakan ketika beberapa request masuk bersamaan.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withTradeLock(fn) {
  const run = tradeQueueTail.then(fn, fn);
  tradeQueueTail = run.catch(() => {});
  return run;
}

function createHttpError(message, statusCode = 400, code = null, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  if (details !== null) err.details = details;
  return err;
}

function parseLocaleNumber(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const str = String(raw).trim();
  if (!str || str === '-' || str.toLowerCase() === 'n/a') return null;

  const isNegative = str.startsWith('-') || (str.startsWith('(') && str.endsWith(')'));
  let cleaned = str.replace(/[()%+\sRpIDR]/gi, '');
  if (!cleaned) return null;

  if (cleaned.includes('.') && cleaned.includes(',')) {
    if (cleaned.lastIndexOf('.') < cleaned.lastIndexOf(',')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (cleaned.includes(',')) {
    const parts = cleaned.split(',');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
      cleaned = cleaned.replace(/,/g, '');
    } else {
      cleaned = cleaned.replace(',', '.');
    }
  } else if (cleaned.includes('.')) {
    const parts = cleaned.split('.');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
      cleaned = cleaned.replace(/\./g, '');
    }
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return isNegative ? -num : num;
}

/**
 * Menormalisasi dan memvalidasi kode emiten BEI (4-6 karakter alfanumerik).
 *
 * @param {unknown} symbol
 * @returns {string}
 */
export function normalizeStockSymbol(symbol) {
  const cleaned = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{4,6}$/.test(cleaned)) {
    throw createHttpError(
      'Kode emiten saham wajib berupa 4-6 karakter huruf/angka yang valid (contoh: BBCA, AXIO).',
      400,
      'INVALID_SYMBOL'
    );
  }
  return cleaned;
}

/**
 * Mengembalikan fraksi harga (tick size) resmi BEI berdasarkan rentang harga saham.
 *
 * @param {number} price
 * @returns {number}
 */
export function getIdxTickSize(price) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return 1;
  if (p < 200) return 1;
  if (p < 500) return 2;
  if (p < 2000) return 5;
  if (p < 5000) return 10;
  return 25;
}

export const DEFAULT_BUY_FEE_RATE = 0.0015;
export const DEFAULT_SELL_FEE_RATE = 0.0025;

/**
 * Membulatkan harga ke fraksi (tick size) resmi BEI terdekat sesuai arah (`nearest`, `ceil`, `floor`).
 *
 * @param {number} price
 * @param {'nearest'|'ceil'|'floor'} [direction='nearest']
 * @returns {number|null}
 */
export function snapPriceToIdxTick(price, direction = 'nearest') {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0) return null;

  const dir = String(direction || 'nearest').trim().toLowerCase();
  const tick = getIdxTickSize(num);
  let snapped;
  if (dir === 'ceil') {
    snapped = Math.ceil(num / tick) * tick;
  } else if (dir === 'floor') {
    snapped = Math.floor(num / tick) * tick;
  } else {
    snapped = Math.round(num / tick) * tick;
  }

  return Math.max(1, Math.round(snapped));
}

/**
 * Menghitung harga impas jual minimum (BEP + estimasi biaya transaksi jual) yang sesuai tick BEI.
 *
 * @param {Object} params
 * @param {number} params.averagePrice
 * @param {number} [params.sellFeeRate=DEFAULT_SELL_FEE_RATE]
 * @returns {{ averagePrice: number, sellFeeRate: number, rawBreakEvenPrice: number, minNonLossPrice: number }|null}
 */
export function calculateBreakEvenSellPrice({
  averagePrice,
  sellFeeRate = DEFAULT_SELL_FEE_RATE,
} = {}) {
  const avg = Number(averagePrice);
  if (!Number.isFinite(avg) || avg <= 0) return null;

  const rate =
    Number.isFinite(Number(sellFeeRate)) && Number(sellFeeRate) >= 0 && Number(sellFeeRate) < 0.2
      ? Number(sellFeeRate)
      : DEFAULT_SELL_FEE_RATE;
  const rawBreakEvenPrice = Number((avg / (1 - rate)).toFixed(4));
  const minNonLossPrice = snapPriceToIdxTick(rawBreakEvenPrice, 'ceil');

  return {
    averagePrice: avg,
    sellFeeRate: rate,
    rawBreakEvenPrice,
    minNonLossPrice,
  };
}

/**
 * Memvalidasi agar harga jual tidak berada di bawah titik impas (BEP + fee jual) ketika `preventLoss` aktif.
 *
 * @param {Object} params
 * @param {number} params.price
 * @param {number|null} [params.averagePrice=null]
 * @param {number} [params.sellFeeRate=DEFAULT_SELL_FEE_RATE]
 * @param {string} [params.symbol='']
 * @param {boolean} [params.preventLoss=false]
 * @returns {Object}
 */
export function validateSellAntiLoss({
  price,
  averagePrice = null,
  sellFeeRate = DEFAULT_SELL_FEE_RATE,
  symbol = '',
  preventLoss = false,
} = {}) {
  const breakEven = calculateBreakEvenSellPrice({ averagePrice, sellFeeRate });
  const numPrice = Math.round(Number(price) || 0);

  if (!preventLoss || !breakEven) {
    return {
      checked: false,
      passed: true,
      price: numPrice,
      averagePrice: breakEven?.averagePrice ?? (averagePrice ?? null),
      sellFeeRate: breakEven?.sellFeeRate ?? sellFeeRate,
      rawBreakEvenPrice: breakEven?.rawBreakEvenPrice ?? null,
      minNonLossPrice: breakEven?.minNonLossPrice ?? null,
    };
  }

  if (numPrice < breakEven.minNonLossPrice) {
    throw createHttpError(
      `Harga jual ${numPrice} untuk ${symbol || 'saham'} berada di bawah batas impas BEP + fee jual (${breakEven.minNonLossPrice}, rata-rata beli: ${breakEven.averagePrice}). Naikkan harga minimal ke ${breakEven.minNonLossPrice} atau nonaktifkan proteksi anti-rugi.`,
      422,
      'SELL_BELOW_BREAKEVEN',
      {
        symbol,
        price: numPrice,
        ...breakEven,
      }
    );
  }

  return {
    checked: true,
    passed: true,
    price: numPrice,
    ...breakEven,
  };
}

/**
 * Menormalisasi mode harga order:
 * - 'LIMIT' (default): harga ditentukan manual via `price`.
 * - 'HAKA' (Hajar Kanan): otomatis menggunakan Best Offer (antrean jual terendah).
 * - 'HAKI' (Hajar Kiri): otomatis menggunakan Best Bid (antrean beli tertinggi).
 *
 * @param {unknown} value
 * @returns {'LIMIT'|'HAKA'|'HAKI'}
 */
export function normalizePriceMode(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return 'LIMIT';
  }
  const normalized = String(value).trim().toUpperCase();
  if (normalized === 'LIMIT' || normalized === 'HAKA' || normalized === 'HAKI') {
    return normalized;
  }
  throw createHttpError(
    `Mode harga (priceMode) tidak valid: "${value}". Gunakan LIMIT, HAKA, atau HAKI.`,
    400,
    'INVALID_PRICE_MODE'
  );
}

/**
 * Memvalidasi parameter order jual/beli (symbol, side, priceMode, price, lot, dan fraksi harga BEI).
 * Jika priceMode adalah HAKA atau HAKI, parameter `price` bersifat opsional karena akan diambil dari Best Offer/Bid.
 *
 * @param {Object} params
 * @param {string} params.symbol
 * @param {number|string|null} [params.price=null]
 * @param {number|string} params.lot
 * @param {'BUY'|'SELL'} params.side
 * @param {'LIMIT'|'HAKA'|'HAKI'|null} [params.priceMode='LIMIT']
 * @param {boolean} [params.allowNonStandardTick=false]
 * @param {number|null} [params.stepSize=null]
 * @returns {{ symbol: string, side: 'BUY'|'SELL', priceMode: 'LIMIT'|'HAKA'|'HAKI', price: number|null, lot: number, tickSize: number|null, estimatedGrossAmount: number|null }}
 */
export function validateOrderParams({
  symbol,
  price = null,
  lot,
  side,
  priceMode = 'LIMIT',
  allowNonStandardTick = false,
  stepSize = null,
}) {
  const normalizedSymbol = normalizeStockSymbol(symbol);
  const normalizedSide = typeof side === 'string' ? side.trim().toUpperCase() : '';
  if (normalizedSide !== 'BUY' && normalizedSide !== 'SELL') {
    throw createHttpError('Tipe transaksi (side) harus BUY atau SELL.', 400, 'INVALID_SIDE');
  }

  const normalizedPriceMode = normalizePriceMode(priceMode);

  const parsedLot = Number(lot);
  if (!Number.isInteger(parsedLot) || parsedLot < 1) {
    throw createHttpError('Jumlah lot harus berupa bilangan bulat positif >= 1.', 400, 'INVALID_LOT');
  }

  const hasExplicitPrice = price !== null && price !== undefined && String(price).trim() !== '';
  if (normalizedPriceMode !== 'LIMIT' && !hasExplicitPrice) {
    return {
      symbol: normalizedSymbol,
      side: normalizedSide,
      priceMode: normalizedPriceMode,
      price: null,
      lot: parsedLot,
      tickSize: null,
      estimatedGrossAmount: null,
    };
  }

  const parsedPrice = Number(price);
  if (!Number.isInteger(parsedPrice) || parsedPrice < 1) {
    throw createHttpError('Harga saham (price) harus berupa bilangan bulat positif >= 1.', 400, 'INVALID_PRICE');
  }

  const resolvedTick =
    stepSize !== null && stepSize !== undefined && Number.isInteger(Number(stepSize)) && Number(stepSize) > 0
      ? Number(stepSize)
      : getIdxTickSize(parsedPrice);

  if (!allowNonStandardTick && parsedPrice % resolvedTick !== 0) {
    const lowerTick = Math.max(resolvedTick, Math.floor(parsedPrice / resolvedTick) * resolvedTick);
    const upperTick = lowerTick + resolvedTick;
    throw createHttpError(
      `Harga ${parsedPrice} tidak sesuai fraksi harga BEI (kelipatan ${resolvedTick} untuk rentang harga ini). Gunakan ${lowerTick} atau ${upperTick}.`,
      400,
      'INVALID_TICK_SIZE',
      { price: parsedPrice, tickSize: resolvedTick, nearestLower: lowerTick, nearestUpper: upperTick }
    );
  }

  return {
    symbol: normalizedSymbol,
    side: normalizedSide,
    priceMode: normalizedPriceMode,
    price: parsedPrice,
    lot: parsedLot,
    tickSize: resolvedTick,
    estimatedGrossAmount: parsedPrice * parsedLot * 100,
  };
}

/**
 * Menyelesaikan harga eksekusi berdasarkan mode harga (`LIMIT`, `HAKA`, atau `HAKI`).
 *
 * @param {Object} params
 * @param {'LIMIT'|'HAKA'|'HAKI'} [params.priceMode='LIMIT']
 * @param {number|null} [params.explicitPrice=null]
 * @param {Object} [params.marketContext={}]
 * @param {'BUY'|'SELL'} [params.side='BUY']
 * @param {string} [params.symbol='']
 * @returns {{ priceMode: 'LIMIT'|'HAKA'|'HAKI', resolvedPrice: number, bestBid: number|null, bestOffer: number|null, source: string }}
 */
export function resolveHakaHakiPrice({
  priceMode = 'LIMIT',
  explicitPrice = null,
  marketContext = {},
  side = 'BUY',
  symbol = '',
} = {}) {
  const mode = normalizePriceMode(priceMode);
  const bids = Array.isArray(marketContext?.orderbookBids)
    ? marketContext.orderbookBids.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  const offers = Array.isArray(marketContext?.orderbookOffers)
    ? marketContext.orderbookOffers.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : [];

  const badgeBid = Number(marketContext?.badgeBestBid);
  const badgeOffer = Number(marketContext?.badgeBestOffer);
  const bestBid =
    Number.isFinite(badgeBid) && badgeBid > 0 ? Math.round(badgeBid) : bids.length > 0 ? Math.round(Math.max(...bids)) : null;
  const bestOffer =
    Number.isFinite(badgeOffer) && badgeOffer > 0
      ? Math.round(badgeOffer)
      : offers.length > 0
        ? Math.round(Math.min(...offers))
        : null;

  if (mode === 'LIMIT') {
    return {
      priceMode: 'LIMIT',
      resolvedPrice: explicitPrice,
      bestBid,
      bestOffer,
      source: 'EXPLICIT',
    };
  }

  if (mode === 'HAKA') {
    if (!bestOffer || bestOffer <= 0) {
      throw createHttpError(
        `Harga Best Offer untuk mode HAKA pada ${symbol || 'emiten'} tidak tersedia di orderbook saat ini (antrean Offer kosong).`,
        422,
        'HAKA_PRICE_UNAVAILABLE',
        { symbol, side, bestBid, bestOffer }
      );
    }
    return {
      priceMode: 'HAKA',
      resolvedPrice: bestOffer,
      bestBid,
      bestOffer,
      source: Number.isFinite(badgeOffer) && badgeOffer > 0 ? 'MODAL_BADGE_OFFER' : 'ORDERBOOK_BEST_OFFER',
    };
  }

  if (!bestBid || bestBid <= 0) {
    throw createHttpError(
      `Harga Best Bid untuk mode HAKI pada ${symbol || 'emiten'} tidak tersedia di orderbook saat ini (antrean Bid kosong).`,
      422,
      'HAKI_PRICE_UNAVAILABLE',
      { symbol, side, bestBid, bestOffer }
    );
  }

  return {
    priceMode: 'HAKI',
    resolvedPrice: bestBid,
    bestBid,
    bestOffer,
    source: Number.isFinite(badgeBid) && badgeBid > 0 ? 'MODAL_BADGE_BID' : 'ORDERBOOK_BEST_BID',
  };
}

/**
 * Memvalidasi apakah harga order berada di dalam batas Auto Rejection Atas (ARA) dan Bawah (ARB).
 *
 * @param {Object} params
 * @param {number} params.price
 * @param {number|null} [params.ara=null]
 * @param {number|null} [params.arb=null]
 * @param {string} [params.symbol='']
 * @param {boolean} [params.skipAraArbCheck=false]
 * @returns {{ checked: boolean, valid: boolean, ara: number|null, arb: number|null }}
 */
export function validateAraArbBounds({
  price,
  ara = null,
  arb = null,
  symbol = '',
  skipAraArbCheck = false,
} = {}) {
  const numAra = ara !== null && ara !== undefined && Number.isFinite(Number(ara)) && Number(ara) > 0 ? Math.round(Number(ara)) : null;
  const numArb = arb !== null && arb !== undefined && Number.isFinite(Number(arb)) && Number(arb) > 0 ? Math.round(Number(arb)) : null;

  if (skipAraArbCheck || (numAra === null && numArb === null)) {
    return { checked: false, valid: true, ara: numAra, arb: numArb };
  }

  const numPrice = Math.round(Number(price));
  if (numAra !== null && numPrice > numAra) {
    throw createHttpError(
      `Harga ${numPrice} untuk ${symbol || 'emiten'} melebihi batas atas ARA (${numAra}). Rentang harga valid hari ini: ${numArb ?? '-'} s/d ${numAra}.`,
      422,
      'PRICE_ABOVE_ARA',
      { symbol, price: numPrice, ara: numAra, arb: numArb }
    );
  }

  if (numArb !== null && numPrice < numArb) {
    throw createHttpError(
      `Harga ${numPrice} untuk ${symbol || 'emiten'} berada di bawah batas bawah ARB (${numArb}). Rentang harga valid hari ini: ${numArb} s/d ${numAra ?? '-'}.`,
      422,
      'PRICE_BELOW_ARB',
      { symbol, price: numPrice, ara: numAra, arb: numArb }
    );
  }

  return { checked: true, valid: true, ara: numAra, arb: numArb };
}

/**
 * Memvalidasi kecukupan saldo beli (`Trading Balance`) terhadap nilai pembelian + biaya transaksi.
 *
 * @param {Object} params
 * @param {number} params.price
 * @param {number} params.lot
 * @param {number|null} [params.tradingBalance=null]
 * @param {number|null} [params.estimatedAmount=null]
 * @param {number} [params.buyFeeRate=DEFAULT_BUY_FEE_RATE]
 * @param {string} [params.symbol='']
 * @param {boolean} [params.skipBalanceCheck=false]
 * @returns {Object}
 */
export function validateBuyBalanceSufficiency({
  price,
  lot,
  tradingBalance = null,
  estimatedAmount = null,
  buyFeeRate = DEFAULT_BUY_FEE_RATE,
  symbol = '',
  skipBalanceCheck = false,
} = {}) {
  const numPrice = Math.round(Number(price));
  const numLot = Math.round(Number(lot));
  const rate = Number.isFinite(Number(buyFeeRate)) && Number(buyFeeRate) >= 0 ? Number(buyFeeRate) : DEFAULT_BUY_FEE_RATE;
  const grossAmount = numPrice * numLot * 100;
  const requiredAmount =
    estimatedAmount !== null && estimatedAmount !== undefined && Number.isFinite(Number(estimatedAmount)) && Number(estimatedAmount) > 0
      ? Math.ceil(Number(estimatedAmount))
      : Math.ceil(grossAmount * (1 + rate));

  if (skipBalanceCheck || tradingBalance === null || tradingBalance === undefined || !Number.isFinite(Number(tradingBalance))) {
    return {
      checked: false,
      sufficient: true,
      grossAmount,
      requiredAmount,
      tradingBalance: null,
      remainingBalance: null,
      maxAffordableLot: null,
      buyFeeRate: rate,
    };
  }

  const availableBalance = Number(tradingBalance);
  const perLotWithFee = numPrice * 100 * (1 + rate);
  const maxAffordableLot = availableBalance > 0 && perLotWithFee > 0 ? Math.floor(availableBalance / perLotWithFee) : 0;

  if (requiredAmount > availableBalance) {
    const shortfall = Math.ceil(requiredAmount - availableBalance);
    throw createHttpError(
      `Saldo Trading Balance (${availableBalance.toLocaleString('en-US')}) tidak mencukupi untuk membeli ${numLot} lot ${symbol || 'saham'} @ ${numPrice} (estimasi total: ${requiredAmount.toLocaleString('en-US')}, kurang: ${shortfall.toLocaleString('en-US')}, maks. terjangkau: ${maxAffordableLot} lot).`,
      422,
      'INSUFFICIENT_BALANCE',
      {
        symbol,
        price: numPrice,
        lot: numLot,
        grossAmount,
        requiredAmount,
        tradingBalance: availableBalance,
        shortfall,
        maxAffordableLot,
        buyFeeRate: rate,
      }
    );
  }

  return {
    checked: true,
    sufficient: true,
    grossAmount,
    requiredAmount,
    tradingBalance: availableBalance,
    remainingBalance: Number((availableBalance - requiredAmount).toFixed(2)),
    maxAffordableLot,
    buyFeeRate: rate,
  };
}

/**
 * Menormalisasi input jenis akun opsional.
 * Mengembalikan `null` jika tidak ada input (artinya JANGAN ubah status akun).
 *
 * @param {unknown} value
 * @returns {'VIRTUAL'|'REAL'|null}
 */
export function normalizeAccountTypeInput(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim().toUpperCase();
  if (!str) return null;
  if (str === 'VIRTUAL' || str === 'REAL') return str;
  throw createHttpError(
    `Jenis akun trading tidak valid: "${value}". Nilai yang didukung hanya VIRTUAL atau REAL.`,
    400,
    'INVALID_ACCOUNT_TYPE'
  );
}

/**
 * Mendeteksi status akun trading Stockbit (VIRTUAL / REAL / UNKNOWN) dari sinyal
 * localStorage, elemen DOM, URL API yang dipanggil halaman, dan status KYC.
 *
 * @param {Object} [signals={}]
 * @returns {Object}
 */
export function detectTradingAccountStatusFromSignals({
  localStorageAccountType = '',
  localStorageBroker = '',
  virtualBtnText = '',
  headerText = '',
  apiUrls = [],
  modalSwitchText = '',
  registrationCheck = null,
} = {}) {
  const lsType = String(localStorageAccountType || '').trim().toLowerCase();
  const lsBroker = String(localStorageBroker || '').trim().toLowerCase();
  const vBtn = String(virtualBtnText || '').trim();
  const header = String(headerText || '').trim();
  const switchTxt = String(modalSwitchText || '').trim();
  const urlsLower = (Array.isArray(apiUrls) ? apiUrls : []).map((u) => String(u || '').toLowerCase());

  let accountType = 'UNKNOWN';
  let detectionSource = 'none';

  if (lsType === 'virtual' || lsBroker === 'virtual') {
    accountType = 'VIRTUAL';
    detectionSource = 'localStorage';
  } else if (lsType === 'real' || (lsBroker && lsBroker !== 'virtual' && lsBroker !== 'null' && lsBroker !== 'undefined')) {
    accountType = 'REAL';
    detectionSource = 'localStorage';
  } else if (/virtual\s*area/i.test(vBtn) || /virtual\s*(balance|equity)/i.test(header)) {
    accountType = 'VIRTUAL';
    detectionSource = 'dom_virtual_badge';
  } else if (/switch\s+to\s+real\s+account/i.test(switchTxt)) {
    accountType = 'VIRTUAL';
    detectionSource = 'modal_switch_label';
  } else if (/switch\s+to\s+virtual\s+account/i.test(switchTxt)) {
    accountType = 'REAL';
    detectionSource = 'modal_switch_label';
  } else if (urlsLower.some((u) => u.includes('/virtualtrading/'))) {
    accountType = 'VIRTUAL';
    detectionSource = 'api_url';
  } else if (
    urlsLower.some((u) => u.includes('api-sekuritas') || u.includes('/securities/') || u.includes('/trading/portfolio'))
  ) {
    accountType = 'REAL';
    detectionSource = 'api_url';
  }

  let realAccountRegistered = null;
  if (registrationCheck && typeof registrationCheck === 'object') {
    const regData = registrationCheck.data && typeof registrationCheck.data === 'object'
      ? registrationCheck.data
      : registrationCheck;
    const statusKyc = regData?.account?.status_kyc;
    const regStatus = regData?.status;
    if (statusKyc !== undefined && statusKyc !== null) {
      realAccountRegistered = Number(statusKyc) > 0;
    } else if (regStatus !== undefined && regStatus !== null) {
      realAccountRegistered = Number(regStatus) >= 3;
    }
  }

  const label =
    accountType === 'VIRTUAL'
      ? 'Virtual Account (Virtual Area)'
      : accountType === 'REAL'
        ? 'Real Account'
        : 'Unknown Account';

  return {
    accountType,
    isVirtual: accountType === 'VIRTUAL',
    isReal: accountType === 'REAL',
    label,
    rawAccountType: localStorageAccountType || null,
    rawBroker: localStorageBroker || null,
    virtualAreaBadge: vBtn || null,
    realAccountRegistered,
    detectionSource,
  };
}

/**
 * Memastikan akun trading aktif sesuai dengan `expectedAccountType` apabila diisi.
 *
 * @param {{ currentAccountType: string, expectedAccountType: 'VIRTUAL'|'REAL'|null }} params
 */
export function checkAccountTypeGuard({ currentAccountType, expectedAccountType }) {
  if (!expectedAccountType) return;
  if (currentAccountType !== expectedAccountType) {
    throw createHttpError(
      `Status akun aktif saat ini adalah ${currentAccountType}, tidak sesuai dengan expectedAccountType=${expectedAccountType}. Tidak dilakukan perubahan akun otomatis.`,
      409,
      'ACCOUNT_TYPE_MISMATCH',
      { currentAccountType, expectedAccountType }
    );
  }
}

/**
 * Mem-parsing payload JSON API `/virtualtrading/portfolio` atau API portfolio real Stockbit.
 *
 * @param {any} payload
 * @returns {Object|null}
 */
export function parsePortfolioApiPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  if (!Array.isArray(data.result) && data.trading_balance === undefined && data.equity === undefined) {
    return null;
  }

  const rawList = Array.isArray(data.result) ? data.result : [];
  const holdings = rawList
    .filter((item) => item && item.symbol)
    .map((item) => {
      const symbol = String(item.symbol).toUpperCase().trim();
      const balanceLot = Number(item.balance_lot ?? item.balanceLot ?? 0) || 0;
      const availableLot = Number(item.available_lot ?? item.availableLot ?? balanceLot) || 0;
      const sellOpenLot = Number(item.sell_open?.total ?? item.sell_open?.today ?? 0) || 0;
      const averagePrice = Number(item.price?.average ?? item.average_price ?? 0) || 0;
      const currentPrice = Number(item.price?.market ?? item.current_price ?? 0) || 0;
      const invested = Number(item.total ?? item.invested ?? 0) || 0;
      const marketValue = Number(item.unrealized?.market_value ?? item.market_value ?? currentPrice * balanceLot * 100) || 0;
      const profitLoss = Number(item.unrealized?.profit_loss ?? item.profit_loss ?? 0) || 0;
      const rawGain = item.unrealized?.gain ?? item.gain_pct ?? 0;
      const profitLossPct = Number.isFinite(Number(rawGain)) ? Number((Number(rawGain) * 100).toFixed(2)) : 0;

      return {
        symbol,
        name: item.name ? String(item.name).trim() : null,
        balanceLot,
        availableLot,
        sellOpenLot,
        averagePrice: Number(averagePrice.toFixed(2)),
        currentPrice,
        invested: Number(invested.toFixed(2)),
        marketValue: Number(marketValue.toFixed(2)),
        profitLoss: Number(profitLoss.toFixed(2)),
        profitLossPct,
      };
    });

  const tradingBalance = Number(data.trading_balance ?? data.cash_balance ?? 0) || 0;
  const invested = Number(data.amount?.invested ?? 0) || 0;
  const openAmount = Number(data.amount?.allocated ?? 0) || 0;
  const creditLimit = Number(data.amount?.credit_limit ?? tradingBalance) || 0;
  const equity = Number(data.equity ?? tradingBalance + invested) || 0;
  const unrealizedProfitLoss = Number(data.profit_loss?.unrealized ?? 0) || 0;
  const realizedProfitLoss = Number(data.profit_loss?.realized ?? 0) || 0;
  const totalProfitLoss = Number(data.profit_loss?.total ?? unrealizedProfitLoss + realizedProfitLoss) || 0;
  const gainPct = Number.isFinite(Number(data.gain)) ? Number((Number(data.gain) * 100).toFixed(2)) : 0;

  return {
    source: 'API',
    tradingBalance,
    invested,
    openAmount,
    creditLimit,
    equity,
    unrealizedProfitLoss,
    realizedProfitLoss,
    totalProfitLoss,
    gainPct,
    holdings,
  };
}

/**
 * Mem-parsing snapshot DOM halaman `/trade/portfolio` sebagai fallback jika API intercept kosong.
 *
 * @param {Object} domSnapshot
 * @returns {Object}
 */
export function parsePortfolioDomSnapshot(domSnapshot = {}) {
  const headers = domSnapshot.headers || {};
  const rawRows = Array.isArray(domSnapshot.rows) ? domSnapshot.rows : [];

  const holdings = rawRows
    .map((r) => {
      const symbol = String(r.symbol || '').toUpperCase().trim().replace(/[^A-Z0-9]/g, '');
      if (!symbol) return null;
      const balanceLot = Math.round(parseLocaleNumber(r.balanceLot) ?? 0);
      const availableLot = Math.round(parseLocaleNumber(r.availableLot) ?? balanceLot);
      const averagePrice = parseLocaleNumber(r.averagePrice) ?? 0;
      const currentPrice = Math.round(parseLocaleNumber(r.currentPrice) ?? 0);
      const invested = parseLocaleNumber(r.invested) ?? 0;
      const marketValue = parseLocaleNumber(r.marketValue) ?? 0;
      const profitLoss = parseLocaleNumber(r.profitLoss) ?? 0;
      const profitLossPct = parseLocaleNumber(r.profitLossPct) ?? 0;

      return {
        symbol,
        name: null,
        balanceLot,
        availableLot,
        sellOpenLot: Math.max(0, balanceLot - availableLot),
        averagePrice,
        currentPrice,
        invested,
        marketValue,
        profitLoss,
        profitLossPct,
      };
    })
    .filter(Boolean);

  return {
    source: 'DOM',
    tradingBalance: parseLocaleNumber(headers.tradingBalance) ?? 0,
    invested: parseLocaleNumber(headers.invested) ?? 0,
    openAmount: parseLocaleNumber(headers.openAmount) ?? 0,
    creditLimit: parseLocaleNumber(headers.tradingBalance) ?? 0,
    equity: parseLocaleNumber(headers.equity) ?? 0,
    unrealizedProfitLoss: parseLocaleNumber(headers.netProfitLoss) ?? 0,
    realizedProfitLoss: 0,
    totalProfitLoss: parseLocaleNumber(headers.netProfitLoss) ?? 0,
    gainPct: 0,
    holdings,
  };
}

/**
 * Mem-parsing payload JSON API `/virtualtrading/order` atau daftar order Stockbit.
 *
 * @param {any} payload
 * @returns {Array<Object>|null}
 */
export function parseOrdersApiPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : null;
  if (!list) return null;

  return list.map((item) => ({
    id: item.id !== undefined && item.id !== null ? String(item.id) : null,
    marketOrderId: item.market_order_id !== undefined && item.market_order_id !== null ? String(item.market_order_id) : null,
    action: String(item.action || item.side || '').toUpperCase().trim() || null,
    symbol: String(item.symbol || '').toUpperCase().trim() || null,
    status: String(item.status || '').toUpperCase().trim() || null,
    price: Number(item.price ?? 0) || 0,
    priceAverage: Number(item.price_average ?? item.price ?? 0) || 0,
    lotOrdered: Number(item.total ?? item.lot ?? 0) || 0,
    lotDone: Number(item.done ?? 0) || 0,
    lotOpen: Number(item.open ?? 0) || 0,
    amountInvested: Number(item.amount?.invested ?? 0) || 0,
    amountMatched: Number(item.amount?.matched ?? 0) || 0,
    fee: Number(item.amount?.fee ?? 0) || 0,
    message: item.message ? String(item.message).trim() : '',
    time: item.time || null,
  }));
}

/**
 * Memvalidasi aturan akun reguler Stockbit untuk aksi jual:
 * saham wajib sudah dimiliki di portofolio dan jumlah lot tidak boleh melebihi `availableLot`.
 *
 * @param {{ symbol: string, lot: number, holdings: Array<Object> }} params
 * @returns {Object} Holding milik pengguna untuk simbol tersebut
 */
export function validateSellEligibility({ symbol, lot, holdings }) {
  const targetSymbol = normalizeStockSymbol(symbol);
  const requestedLot = Number(lot);
  const list = Array.isArray(holdings) ? holdings : [];

  const owned = list.find((h) => String(h?.symbol || '').toUpperCase().trim() === targetSymbol);
  if (!owned) {
    throw createHttpError(
      `Saham ${targetSymbol} tidak ditemukan pada portofolio akun aktif. Akun reguler hanya dapat menjual saham yang sudah dimiliki.`,
      422,
      'STOCK_NOT_OWNED',
      { symbol: targetSymbol, ownedSymbols: list.map((h) => h.symbol) }
    );
  }

  const availableLot = Number(owned.availableLot ?? owned.available_lot ?? 0);
  const balanceLot = Number(owned.balanceLot ?? owned.balance_lot ?? availableLot);

  if (availableLot <= 0) {
    throw createHttpError(
      `Saham ${targetSymbol} memiliki 0 lot tersedia (Balance Lot: ${balanceLot}, Available Lot: ${availableLot}). Kemungkinan seluruh lot sedang berada dalam antrean order jual terbuka.`,
      422,
      'NO_AVAILABLE_LOT',
      { symbol: targetSymbol, balanceLot, availableLot }
    );
  }

  if (requestedLot > availableLot) {
    throw createHttpError(
      `Jumlah jual (${requestedLot} lot) melebihi Available Lot yang dimiliki untuk ${targetSymbol} (${availableLot} lot).`,
      422,
      'INSUFFICIENT_LOT',
      { symbol: targetSymbol, requestedLot, availableLot, balanceLot }
    );
  }

  return owned;
}

const MANAGEABLE_ORDER_STATUSES = ['OPEN', 'PARTIAL', 'PARTIAL_MATCH', 'PARTIALLY_MATCHED', 'PENDING'];

/**
 * Menormalisasi dan memvalidasi ID order Stockbit.
 *
 * @param {unknown} orderId
 * @returns {string}
 */
export function normalizeOrderId(orderId) {
  const cleaned = orderId !== null && orderId !== undefined ? String(orderId).trim() : '';
  if (!cleaned || !/^[A-Za-z0-9_-]{1,64}$/.test(cleaned)) {
    throw createHttpError(
      'Parameter orderId tidak valid.',
      400,
      'INVALID_ORDER_ID'
    );
  }
  return cleaned;
}

/**
 * Memvalidasi parameter perubahan order (Amend): wajib mengisi minimal `price` atau `lot`.
 *
 * @param {Object} params
 * @param {string|number} params.orderId
 * @param {number|string|null} [params.price=null]
 * @param {number|string|null} [params.lot=null]
 * @param {boolean} [params.allowNonStandardTick=false]
 * @returns {{ orderId: string, price: number|null, lot: number|null }}
 */
export function validateAmendOrderParams({
  orderId,
  price = null,
  lot = null,
  priceMode = 'LIMIT',
  allowNonStandardTick = false,
} = {}) {
  const normalizedId = normalizeOrderId(orderId);
  const normalizedPriceMode = normalizePriceMode(priceMode);
  const hasPrice = price !== null && price !== undefined && String(price).trim() !== '';
  const hasLot = lot !== null && lot !== undefined && String(lot).trim() !== '';

  if (normalizedPriceMode === 'LIMIT' && !hasPrice && !hasLot) {
    throw createHttpError(
      'Minimal salah satu parameter price, lot, atau priceMode (HAKA/HAKI) wajib diisi untuk Amend order.',
      400,
      'AMEND_FIELDS_REQUIRED'
    );
  }

  let parsedPrice = null;
  if (normalizedPriceMode === 'LIMIT' && hasPrice) {
    parsedPrice = Number(price);
    if (!Number.isInteger(parsedPrice) || parsedPrice < 1) {
      throw createHttpError('Harga saham (price) harus berupa bilangan bulat positif >= 1.', 400, 'INVALID_PRICE');
    }
    const tick = getIdxTickSize(parsedPrice);
    if (!allowNonStandardTick && parsedPrice % tick !== 0) {
      const lowerTick = Math.max(tick, Math.floor(parsedPrice / tick) * tick);
      const upperTick = lowerTick + tick;
      throw createHttpError(
        `Harga ${parsedPrice} tidak sesuai fraksi harga BEI (kelipatan ${tick} untuk rentang harga ini). Gunakan ${lowerTick} atau ${upperTick}.`,
        400,
        'INVALID_TICK_SIZE',
        { price: parsedPrice, tickSize: tick, nearestLower: lowerTick, nearestUpper: upperTick }
      );
    }
  }

  let parsedLot = null;
  if (hasLot) {
    parsedLot = Number(lot);
    if (!Number.isInteger(parsedLot) || parsedLot < 1) {
      throw createHttpError('Jumlah lot harus berupa bilangan bulat positif >= 1.', 400, 'INVALID_LOT');
    }
  }

  return {
    orderId: normalizedId,
    price: parsedPrice,
    lot: parsedLot,
    priceMode: normalizedPriceMode,
  };
}

/**
 * Mencari order di daftar order Stockbit dan memvalidasi apakah statusnya masih bisa di-Amend atau di-Cancel.
 *
 * @param {{ orderId: string, orders: Array<Object>, actionType: 'AMEND'|'CANCEL' }} params
 * @returns {Object}
 */
export function findManageableOrder({ orderId, orders, actionType = 'AMEND' }) {
  const targetId = normalizeOrderId(orderId);
  const list = Array.isArray(orders) ? orders : [];

  const matched = list.find(
    (o) => String(o?.id || '') === targetId || String(o?.marketOrderId || '') === targetId
  );

  if (!matched) {
    throw createHttpError(
      `Order dengan ID ${targetId} tidak ditemukan pada daftar order Stockbit hari ini.`,
      404,
      'ORDER_NOT_FOUND',
      { orderId: targetId }
    );
  }

  const statusUpper = String(matched.status || '').toUpperCase().trim();
  if (!MANAGEABLE_ORDER_STATUSES.includes(statusUpper)) {
    const isAmend = String(actionType).toUpperCase() === 'AMEND';
    throw createHttpError(
      `Order ${targetId} (${matched.action || ''} ${matched.symbol || ''}) berstatus ${statusUpper || 'UNKNOWN'} sehingga tidak dapat di-${isAmend ? 'Amend' : 'Cancel'}.`,
      422,
      isAmend ? 'ORDER_NOT_AMENDABLE' : 'ORDER_NOT_CANCELLABLE',
      { orderId: targetId, status: statusUpper }
    );
  }

  return matched;
}

async function gotoAndEnsureAuthenticated(page, url, waitUntil = 'domcontentloaded') {
  await page.goto(url, { waitUntil, timeout: 30000 });
  if (isAuthFlowUrl(page.url())) {
    await ensurePageAuthenticated(page, url);
  }
}

function attachTradeApiCollector(page) {
  const apiUrls = [];
  const mutationResponses = [];
  let portfolioPayload = null;
  let ordersPayload = null;
  let registrationPayload = null;
  let authError = null;

  const onResponse = async (res) => {
    try {
      const url = typeof res.url === 'function' ? res.url() : '';
      const method = (typeof res.request === 'function' ? res.request().method() : 'GET').toUpperCase();
      const status = typeof res.status === 'function' ? res.status() : 200;

      if (url.includes('stockbit.com')) {
        apiUrls.push(url);
      }

      if ((status === 401 || status === 403) && url.includes('stockbit.com') && !url.includes('flipt')) {
        const err = new Error(`Sesi Stockbit kedaluwarsa (HTTP ${status}) saat mengakses ${url}`);
        err.isAuthError = true;
        err.statusCode = 401;
        authError = err;
        return;
      }

      const headers = typeof res.headers === 'function' ? res.headers() : {};
      const ct = String(headers['content-type'] || '');
      if (!ct.includes('json') || typeof res.json !== 'function') return;

      let json = null;
      try {
        json = await res.json();
      } catch {
        return;
      }

      if (url.includes('/virtualtrading/portfolio') || (url.includes('/portfolio') && url.includes('api.stockbit.com'))) {
        if (json && (json.data?.result || json.data?.trading_balance !== undefined)) {
          portfolioPayload = json;
        }
      }

      if (url.includes('/virtualtrading/order') || (url.includes('/order') && method === 'GET' && url.includes('api.stockbit.com'))) {
        if (method === 'GET' && Array.isArray(json?.data)) {
          ordersPayload = json;
        }
      }

      if (url.includes('/registration/check')) {
        registrationPayload = json;
      }

      if (
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
        url.includes('stockbit.com') &&
        !url.includes('flipt.stockbit.com') &&
        !url.includes('clevertap') &&
        (url.includes('order') ||
          url.includes('trade') ||
          url.includes('buy') ||
          url.includes('sell') ||
          url.includes('amend') ||
          url.includes('cancel') ||
          url.includes('withdraw') ||
          url.includes('virtualtrading'))
      ) {
        mutationResponses.push({
          url,
          method,
          status,
          body: json,
          receivedAt: new Date().toISOString(),
        });
      }
    } catch {
      // Abaikan error sekunder saat membaca response jaringan
    }
  };

  if (typeof page.on === 'function') {
    page.on('response', onResponse);
  }

  return {
    getApiUrls: () => apiUrls,
    getMutationResponses: () => mutationResponses,
    getPostResponses: () => mutationResponses,
    getPortfolioPayload: () => portfolioPayload,
    getOrdersPayload: () => ordersPayload,
    getRegistrationPayload: () => registrationPayload,
    getAuthError: () => authError,
    detach: () => {
      if (typeof page.off === 'function') {
        page.off('response', onResponse);
      } else if (typeof page.removeListener === 'function') {
        page.removeListener('response', onResponse);
      }
    },
  };
}

async function inspectAccountStatusOnPage(page, collector, { modalSwitchText = '' } = {}) {
  const domSignals = await page.evaluate(() => {
    const lsAccountType = localStorage.getItem('tradingAccountType') || '';
    const lsBroker = localStorage.getItem('tradingBroker') || '';
    const vBtn = document.querySelector('[data-cy="virtual-trading-btn"]');
    const virtualBtnText = vBtn ? (vBtn.innerText || '').trim() : '';

    const balanceEl = document.querySelector('[data-cy="porto-header-trading-balance-container"]');
    const equityEl = document.querySelector('[data-cy="porto-header-total-equity-container"]');
    const headerText = [balanceEl?.innerText || '', equityEl?.innerText || ''].join(' ').trim();

    let modalSwitchFound = '';
    const modal = document.querySelector('.ant-modal-content');
    if (modal) {
      const mTxt = modal.innerText || '';
      const match = mTxt.match(/Switch\s+to\s+(?:Real|Virtual)\s+Account/i);
      if (match) modalSwitchFound = match[0];
    }

    return {
      lsAccountType,
      lsBroker,
      virtualBtnText,
      headerText,
      modalSwitchFound,
    };
  });

  return detectTradingAccountStatusFromSignals({
    localStorageAccountType: domSignals.lsAccountType,
    localStorageBroker: domSignals.lsBroker,
    virtualBtnText: domSignals.virtualBtnText,
    headerText: domSignals.headerText,
    apiUrls: collector ? collector.getApiUrls() : [],
    modalSwitchText: modalSwitchText || domSignals.modalSwitchFound,
    registrationCheck: collector ? collector.getRegistrationPayload() : null,
  });
}

async function readPortfolioFromDom(page) {
  const domSnapshot = await page.evaluate(() => {
    const firstNumberText = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const lines = (el.innerText || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      return lines[0] || null;
    };

    const headers = {
      tradingBalance: firstNumberText('[data-cy="porto-header-trading-balance-container"]'),
      invested: firstNumberText('[data-cy="porto-header-invested-container"]'),
      openAmount: firstNumberText('[data-cy="porto-header-open-container"]'),
      netProfitLoss: firstNumberText('[data-cy="porto-header-net-profit-loss-container"]'),
      equity: firstNumberText('[data-cy="porto-header-total-equity-container"]'),
    };

    const rows = Array.from(document.querySelectorAll('tr[data-cy="porto-list-row-table"]')).map((tr) => {
      const cells = Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || '').trim());
      return {
        symbol: cells[0] || '',
        balanceLot: cells[1] || '0',
        availableLot: cells[2] || '0',
        averagePrice: cells[3] || '0',
        currentPrice: cells[4] || '0',
        invested: cells[5] || '0',
        marketValue: cells[6] || '0',
        profitLoss: cells[7] || '0',
        profitLossPct: cells[8] || '0',
      };
    });

    return { headers, rows };
  });

  return parsePortfolioDomSnapshot(domSnapshot);
}

async function readOrdersFromDom(page) {
  return await page.evaluate(() => {
    const container = document.querySelector('[data-cy="securities-order-table"]');
    if (!container) return [];
    const rows = Array.from(container.querySelectorAll('tbody tr'));
    return rows
      .filter((tr) => !tr.classList.contains('ant-table-measure-row'))
      .map((tr) => {
        const cells = Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || '').trim());
        const itemText = (cells[0] || '').trim();
        const parts = itemText.split(/\s+/);
        const action = parts[0] ? parts[0].toUpperCase() : null;
        const symbol = parts[1] ? parts[1].toUpperCase() : null;
        const rowKey = tr.getAttribute('data-row-key') || null;
        return {
          id: rowKey,
          marketOrderId: rowKey,
          action,
          symbol,
          status: (cells[1] || '').toUpperCase() || null,
          price: Number(String(cells[2] || '').replace(/[^0-9]/g, '')) || 0,
          priceAverage: Number(String(cells[2] || '').replace(/[^0-9]/g, '')) || 0,
          lotOrdered: Number(String(cells[3] || '').replace(/[^0-9]/g, '')) || 0,
          lotDone: Number(String(cells[4] || '').replace(/[^0-9]/g, '')) || 0,
          lotOpen: 0,
          amountInvested: Number(String(cells[5] || '').replace(/[^0-9]/g, '')) || 0,
          amountMatched: Number(String(cells[6] || '').replace(/[^0-9]/g, '')) || 0,
          fee: 0,
          message: '',
          time: null,
        };
      })
      .filter((r) => r.symbol);
  });
}

/**
 * Mengubah status akun trading (VIRTUAL <-> REAL) HANYA jika diminta secara eksplisit.
 */
async function switchTradingAccountOnPage(page, collector, targetAccountType) {
  const requested = normalizeAccountTypeInput(targetAccountType);
  if (!requested) {
    const current = await inspectAccountStatusOnPage(page, collector);
    return { switched: false, accountStatus: current };
  }

  const before = await inspectAccountStatusOnPage(page, collector);
  if (before.accountType === requested) {
    return { switched: false, reason: 'ALREADY_ON_TARGET_ACCOUNT', accountStatus: before };
  }

  // Jika user meminta pindah ke REAL namun KYC belum terdaftar, hentikan dengan pesan jelas
  if (requested === 'REAL' && before.realAccountRegistered === false) {
    throw createHttpError(
      'Tidak dapat berpindah ke Real Account karena akun Stockbit Sekuritas (RDN/KYC) belum aktif atau belum terdaftar.',
      422,
      'REAL_ACCOUNT_NOT_REGISTERED',
      { accountStatus: before }
    );
  }

  // Coba temukan tombol switch di dalam modal aktif terlebih dahulu, atau di header [data-cy="virtual-trading-btn"]
  const clicked = await page.evaluate((target) => {
    const targetRegex =
      target === 'REAL' ? /switch\s+to\s+real\s+account/i : /switch\s+to\s+virtual\s+account/i;

    const modal = document.querySelector('.ant-modal-content');
    if (modal) {
      const candidates = Array.from(modal.querySelectorAll('div, p, button, a, span'));
      const switchEl = candidates.find((el) => targetRegex.test((el.innerText || '').trim()) && (el.innerText || '').trim().length < 40);
      if (switchEl) {
        switchEl.click();
        return 'modal_switch';
      }
    }

    const virtualBtn = document.querySelector('[data-cy="virtual-trading-btn"]');
    if (virtualBtn) {
      virtualBtn.click();
      return 'virtual_btn';
    }
    return null;
  }, requested);

  if (!clicked) {
    throw createHttpError(
      `Kontrol UI untuk berpindah ke akun ${requested} tidak ditemukan pada halaman Stockbit saat ini.`,
      422,
      'ACCOUNT_SWITCH_CONTROL_NOT_FOUND',
      { accountStatus: before }
    );
  }

  await new Promise((r) => setTimeout(r, 1200));

  // Jika klik [data-cy="virtual-trading-btn"] membuka popover/menu pilihan akun, klik opsi yang sesuai
  if (clicked === 'virtual_btn') {
    await page.evaluate((target) => {
      const pattern = target === 'REAL' ? /real\s*(account|area|trading)?/i : /virtual\s*(account|area)?/i;
      const popups = Array.from(document.querySelectorAll('.ant-popover, .ant-dropdown, .ant-modal-content, [role="menu"]'));
      for (const pop of popups) {
        const items = Array.from(pop.querySelectorAll('div, li, button, a, span'));
        const match = items.find((el) => {
          const txt = (el.innerText || '').trim();
          return txt.length > 0 && txt.length < 40 && pattern.test(txt);
        });
        if (match) {
          match.click();
          return true;
        }
      }
      return false;
    }, requested);
    await new Promise((r) => setTimeout(r, 1500));
  }

  const after = await inspectAccountStatusOnPage(page, collector);
  if (after.accountType !== requested) {
    throw createHttpError(
      `Permintaan pindah ke akun ${requested} tidak berhasil diterapkan (status tetap ${after.accountType}). Pastikan akun ${requested} sudah aktif/terverifikasi di Stockbit.`,
      422,
      'ACCOUNT_SWITCH_FAILED',
      { before, after }
    );
  }

  return { switched: true, before, accountStatus: after };
}

async function setAntInputNumberValue(page, inputHandle, targetValue) {
  await inputHandle.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await inputHandle.click({ clickCount: 3 });
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(String(targetValue), { delay: 20 });
  await page.keyboard.press('Tab');
  await new Promise((r) => setTimeout(r, 250));

  const actualRaw = await inputHandle.evaluate((el) => el.value);
  const actualNum = parseLocaleNumber(actualRaw);
  if (actualNum !== Number(targetValue)) {
    // Coba fallback input setter React native value setter jika keyboard masih menyisakan nilai lama
    await inputHandle.evaluate((el, val) => {
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeInputValueSetter) {
        nativeInputValueSetter.call(el, String(val));
      } else {
        el.value = String(val);
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    }, targetValue);
    await new Promise((r) => setTimeout(r, 250));
  }

  const finalRaw = await inputHandle.evaluate((el) => el.value);
  return {
    rawValue: finalRaw,
    numericValue: parseLocaleNumber(finalRaw),
  };
}

async function locateTransactionModalInputs(page, side) {
  const modal = await page.$('.ant-modal-content');
  if (!modal) {
    throw createHttpError('Modal transaksi Stockbit (.ant-modal-content) tidak terbuka.', 500, 'MODAL_NOT_OPEN');
  }

  const inputInfos = await modal.evaluate((root) => {
    const inputs = Array.from(root.querySelectorAll('input.ant-input-number-input, input[role="spinbutton"]'));
    return inputs.map((inp, idx) => {
      let row = inp.parentElement;
      let labelText = '';
      for (let i = 0; i < 5 && row && row !== root; i++) {
        const txt = (row.innerText || '').trim().replace(/\s+/g, ' ');
        if (txt.length > 0 && txt.length < 120) {
          labelText = txt;
          if (/price|lot|order/i.test(txt)) break;
        }
        row = row.parentElement;
      }
      return {
        idx,
        labelText,
        step: Number(inp.getAttribute('step') || 1) || 1,
        ariaValueMax: inp.getAttribute('aria-valuemax') || null,
        value: inp.value,
      };
    });
  });

  const handles = await modal.$$('input.ant-input-number-input, input[role="spinbutton"]');
  if (handles.length < 2) {
    throw createHttpError(
      `Komponen input harga/lot pada modal ${side} tidak lengkap (ditemukan ${handles.length} input).`,
      500,
      'TRANSACTION_INPUTS_MISSING'
    );
  }

  let priceIdx = inputInfos.findIndex((i) => /\bprice\b|harga/i.test(i.labelText) && !/lot/i.test(i.labelText));
  let lotIdx = inputInfos.findIndex((i) => /\blot\b|order\s*lot/i.test(i.labelText) && !/\bprice\b/i.test(i.labelText));

  // Di modal Sell, lot input biasanya berada di urutan pertama dan sering membawa aria-valuemax = availableLot
  if (side === 'SELL' && lotIdx === -1) {
    lotIdx = inputInfos.findIndex((i) => i.ariaValueMax !== null);
  }

  if (priceIdx === -1 && lotIdx === -1) {
    if (side === 'BUY') {
      priceIdx = 0;
      lotIdx = 1;
    } else {
      lotIdx = 0;
      priceIdx = 1;
    }
  } else if (priceIdx === -1) {
    priceIdx = lotIdx === 0 ? 1 : 0;
  } else if (lotIdx === -1) {
    lotIdx = priceIdx === 0 ? 1 : 0;
  }

  return {
    modal,
    priceHandle: handles[priceIdx],
    lotHandle: handles[lotIdx],
    priceMeta: inputInfos[priceIdx],
    lotMeta: inputInfos[lotIdx],
  };
}

async function readModalMarketContext(page) {
  const raw = await page.evaluate(() => {
    const modal = document.querySelector('.ant-modal-content');
    if (!modal) return null;
    const text = (modal.innerText || '').trim();
    const araMatch = text.match(/\bARA\s*\n+\s*([0-9.,]+)/i);
    const arbMatch = text.match(/\bARB\s*\n+\s*([0-9.,]+)/i);
    const prevMatch = text.match(/\bPrev\s*\n+\s*([0-9.,]+)/i);
    const balanceMatch = text.match(/Trading\s*Balance\s*\n+\s*([0-9.,]+)/i);

    let badgeBestBidText = null;
    let badgeBestOfferText = null;
    for (const el of Array.from(modal.querySelectorAll('div'))) {
      const compact = (el.innerText || '').trim().replace(/\s+/g, ' ');
      if (!badgeBestBidText && /^B\s+[0-9.,]+$/i.test(compact)) {
        badgeBestBidText = compact.replace(/^B\s+/i, '');
      }
      if (!badgeBestOfferText && /^O\s+[0-9.,]+$/i.test(compact)) {
        badgeBestOfferText = compact.replace(/^O\s+/i, '');
      }
      if (badgeBestBidText && badgeBestOfferText) break;
    }

    const orderbookBids = Array.from(modal.querySelectorAll('[data-cy="bid-button-in-transaction-modal"]'))
      .map((el) => (el.innerText || '').trim())
      .filter((t) => /^[0-9.,]+$/.test(t));
    const orderbookOffers = Array.from(modal.querySelectorAll('[data-cy="offer-button-in-transaction-modal"]'))
      .map((el) => (el.innerText || '').trim())
      .filter((t) => /^[0-9.,]+$/.test(t));

    let virtualFormula = null;
    try {
      virtualFormula = localStorage.getItem('virtualFormula');
    } catch {
      virtualFormula = null;
    }

    return {
      araText: araMatch ? araMatch[1] : null,
      arbText: arbMatch ? arbMatch[1] : null,
      prevText: prevMatch ? prevMatch[1] : null,
      tradingBalanceText: balanceMatch ? balanceMatch[1] : null,
      badgeBestBidText,
      badgeBestOfferText,
      orderbookBids,
      orderbookOffers,
      virtualFormula,
    };
  });

  if (!raw) {
    return {
      ara: null,
      arb: null,
      prev: null,
      tradingBalance: null,
      badgeBestBid: null,
      badgeBestOffer: null,
      orderbookBids: [],
      orderbookOffers: [],
      buyFeeRate: DEFAULT_BUY_FEE_RATE,
      sellFeeRate: DEFAULT_SELL_FEE_RATE,
    };
  }

  let buyFeeRate = DEFAULT_BUY_FEE_RATE;
  let sellFeeRate = DEFAULT_SELL_FEE_RATE;
  if (raw.virtualFormula) {
    try {
      const parsedFormula = JSON.parse(raw.virtualFormula);
      const buyFormula = String(parsedFormula?.state?.formula?.buy?.fee || parsedFormula?.state?.formula?.buy?.lot || '');
      const feeMatch = buyFormula.match(/\*\s*(0\.[0-9]+)/);
      if (feeMatch) {
        const parsedRate = Number(feeMatch[1]);
        if (Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate < 0.1) {
          buyFeeRate = parsedRate;
        }
      }
      const sellFormula = String(parsedFormula?.state?.formula?.sell?.fee || parsedFormula?.state?.formula?.sell?.lot || '');
      const sellMatch = sellFormula.match(/\*\s*(0\.[0-9]+)/);
      if (sellMatch) {
        const parsedSellRate = Number(sellMatch[1]);
        if (Number.isFinite(parsedSellRate) && parsedSellRate >= 0 && parsedSellRate < 0.1) {
          sellFeeRate = parsedSellRate;
        }
      }
    } catch {
      // Gunakan default fee
    }
  }

  return {
    ara: parseLocaleNumber(raw.araText),
    arb: parseLocaleNumber(raw.arbText),
    prev: parseLocaleNumber(raw.prevText),
    tradingBalance: parseLocaleNumber(raw.tradingBalanceText),
    badgeBestBid: parseLocaleNumber(raw.badgeBestBidText),
    badgeBestOffer: parseLocaleNumber(raw.badgeBestOfferText),
    orderbookBids: (Array.isArray(raw.orderbookBids) ? raw.orderbookBids : [])
      .map(parseLocaleNumber)
      .filter((n) => Number.isFinite(n) && n > 0),
    orderbookOffers: (Array.isArray(raw.orderbookOffers) ? raw.orderbookOffers : [])
      .map(parseLocaleNumber)
      .filter((n) => Number.isFinite(n) && n > 0),
    buyFeeRate,
    sellFeeRate,
  };
}

async function readModalSummary(page) {
  return await page.evaluate(() => {
    const modal = document.querySelector('.ant-modal-content');
    if (!modal) return null;
    const text = (modal.innerText || '').trim();
    const placeBtn = Array.from(modal.querySelectorAll('button')).find((b) =>
      /place\s*order/i.test((b.innerText || '').trim())
    );
    const amountMatch = text.match(/(?:Proceed\s*Amount|Amount)\s*\n+\s*([0-9.,]+)/i);
    const balanceMatch = text.match(/Trading\s*Balance\s*\n+\s*([0-9.,]+)/i);
    const availableLotMatch = text.match(/Available\s*Lot\s*\n+\s*([0-9.,]+)/i);
    const pnlMatch = text.match(/Profit\/Loss\s*\n+\s*([^\n]+)/i);

    return {
      placeOrderEnabled: placeBtn ? !placeBtn.disabled : false,
      placeOrderText: placeBtn ? (placeBtn.innerText || '').trim() : null,
      amountText: amountMatch ? amountMatch[1] : null,
      tradingBalanceText: balanceMatch ? balanceMatch[1] : null,
      availableLotText: availableLotMatch ? availableLotMatch[1] : null,
      profitLossText: pnlMatch ? pnlMatch[1].trim() : null,
      rawTextPreview: text.slice(0, 600),
    };
  });
}

async function closeActiveModalIfAny(page) {
  await page.evaluate(() => {
    const closeBtn = document.querySelector('.ant-modal-close, .ant-modal-content button[aria-label="Close"]');
    if (closeBtn) closeBtn.click();
  });
  await page.keyboard.press('Escape').catch(() => {});
  await new Promise((r) => setTimeout(r, 250));
}

const REJECTION_TOAST_REGEX =
  /(tidak\s*diperolehkan|tidak\s*diizinkan|ditolak|gagal|rejected|insufficient|tidak\s*cukup|not\s*active|diluar\s*jam\s*pasar|outside\s*market|market\s*is\s*closed|error|invalid|melebihi|exceeds)/i;

function isRejectionToastMessage(toastMessages = []) {
  return Array.isArray(toastMessages) && toastMessages.some((msg) => REJECTION_TOAST_REGEX.test(String(msg || '')));
}

async function submitOrderAndCaptureResult(page, { side, symbol, collector, timeoutMs = 10000 }) {
  const getMutations =
    typeof collector.getMutationResponses === 'function'
      ? () => collector.getMutationResponses()
      : () => collector.getPostResponses();
  const postCountBefore = getMutations().length;

  const clickedPlaceOrder = await page.evaluate(() => {
    const modal = document.querySelector('.ant-modal-content');
    if (!modal) return false;
    const placeBtn = Array.from(modal.querySelectorAll('button')).find((b) =>
      /place\s*order/i.test((b.innerText || '').trim())
    );
    if (!placeBtn || placeBtn.disabled) return false;
    placeBtn.click();
    return true;
  });

  if (!clickedPlaceOrder) {
    throw createHttpError(
      `Tombol Place Order untuk ${side} ${symbol} tidak aktif atau tidak dapat diklik.`,
      422,
      'PLACE_ORDER_DISABLED'
    );
  }

  let confirmedSecondaryDialog = false;
  const start = Date.now();
  const toastSet = new Set();
  let capturedPost = null;

  while (Date.now() - start < timeoutMs) {
    const authErr = collector.getAuthError();
    if (authErr) throw authErr;

    const posts = getMutations();
    if (posts.length > postCountBefore) {
      capturedPost = posts[posts.length - 1];
      // Tunggu sebentar untuk menangkap pesan toast/status setelah response API
      await new Promise((r) => setTimeout(r, 500));
    }

    const uiState = await page.evaluate(() => {
      const toasts = Array.from(
        document.querySelectorAll('.ant-message-notice-content, .ant-notification-notice-message, .ant-notification-notice-description')
      )
        .map((el) => (el.innerText || '').trim())
        .filter(Boolean);

      const modals = Array.from(document.querySelectorAll('.ant-modal-content')).filter((m) => {
        const s = getComputedStyle(m);
        return s.display !== 'none' && s.visibility !== 'hidden';
      });

      const hasPinInput = modals.some((m) =>
        Boolean(m.querySelector('input[type="password"], input[placeholder*="pin" i], input[name*="pin" i]')) ||
        /masukkan\s*pin|enter\s*pin|trading\s*pin/i.test(m.innerText || '')
      );

      let confirmBtnText = null;
      if (modals.length > 0) {
        const topModal = modals[modals.length - 1];
        const btns = Array.from(topModal.querySelectorAll('button')).filter((b) => !b.disabled);
        const confirmCandidate = btns.find((b) => {
          const t = (b.innerText || '').trim();
          return /^(confirm|confirm\s*order|konfirmasi|yes|ya|ok|submit|buy|sell|beli|jual)$/i.test(t);
        });
        if (confirmCandidate) {
          confirmBtnText = (confirmCandidate.innerText || '').trim();
        }
      }

      const inlineErrors = modals
        .flatMap((m) => Array.from(m.querySelectorAll('.ant-form-item-explain-error, [role="alert"]')))
        .map((el) => (el.innerText || '').trim())
        .filter(Boolean);

      return {
        toasts,
        openModalCount: modals.length,
        hasPinInput,
        confirmBtnText,
        inlineErrors,
      };
    });

    for (const t of uiState.toasts) {
      toastSet.add(t);
    }

    if (uiState.hasPinInput) {
      await closeActiveModalIfAny(page);
      throw createHttpError(
        `Akun Real memerlukan input Trading PIN Stockbit untuk menyelesaikan order ${side} ${symbol}.`,
        422,
        'REQUIRES_TRADING_PIN'
      );
    }

    if (uiState.confirmBtnText && !confirmedSecondaryDialog && !capturedPost) {
      confirmedSecondaryDialog = true;
      await page.evaluate((btnText) => {
        const modals = Array.from(document.querySelectorAll('.ant-modal-content')).filter((m) => {
          const s = getComputedStyle(m);
          return s.display !== 'none' && s.visibility !== 'hidden';
        });
        const topModal = modals[modals.length - 1];
        if (!topModal) return;
        const btn = Array.from(topModal.querySelectorAll('button')).find(
          (b) => !b.disabled && (b.innerText || '').trim() === btnText
        );
        if (btn) btn.click();
      }, uiState.confirmBtnText);
      await new Promise((r) => setTimeout(r, 350));
      continue;
    }

    if (uiState.inlineErrors.length > 0 && !capturedPost) {
      throw createHttpError(
        `Order ${side} ${symbol} ditolak oleh form Stockbit: ${uiState.inlineErrors.join('; ')}`,
        422,
        'ORDER_FORM_ERROR',
        { inlineErrors: uiState.inlineErrors }
      );
    }

    if (capturedPost && (uiState.openModalCount === 0 || uiState.toasts.length > 0 || Date.now() - start > 2500)) {
      break;
    }

    if (uiState.openModalCount === 0 && toastSet.size > 0) {
      break;
    }

    await new Promise((r) => setTimeout(r, 250));
  }

  const toastMessages = Array.from(toastSet);
  const apiBody = capturedPost?.body || null;
  const apiStatus = capturedPost?.status || null;
  const apiData = apiBody?.data && typeof apiBody.data === 'object' ? apiBody.data : apiBody;

  if ((apiStatus && apiStatus >= 400) || (!apiStatus && isRejectionToastMessage(toastMessages))) {
    const errMsg = apiBody?.message || apiBody?.error || toastMessages.join('; ') || `HTTP ${apiStatus}`;
    throw createHttpError(
      `Order ${side} ${symbol} ditolak oleh Stockbit: ${errMsg}`,
      422,
      'STOCKBIT_ORDER_REJECTED',
      { httpStatus: apiStatus, stockbitResponse: apiBody, toastMessages }
    );
  }

  const stockbitOrderId =
    apiData?.id ??
    apiData?.order_id ??
    apiData?.market_order_id ??
    (Array.isArray(apiData?.order_ids) && apiData.order_ids.length > 0 ? apiData.order_ids[0] : null);
  const orderStatus =
    (apiData?.status ? String(apiData.status).toUpperCase().trim() : null) ||
    (capturedPost ? 'SUBMITTED' : toastMessages.length > 0 ? 'SUBMITTED' : 'UNKNOWN');
  const brokerMessage =
    apiBody?.message || toastMessages.join('; ') || (capturedPost ? 'Order berhasil dikirim ke Stockbit' : 'Order diproses melalui UI Stockbit');

  return {
    submitted: Boolean(capturedPost || toastMessages.length > 0),
    confirmedSecondaryDialog,
    httpStatus: apiStatus,
    stockbitOrderId: stockbitOrderId !== null ? String(stockbitOrderId) : null,
    orderStatus,
    brokerMessage,
    toastMessages,
    stockbitResponse: apiBody,
  };
}

/**
 * Mencari dan mengambil quote harga pasar live (lastPrice, bestBid, bestOffer, ARA/ARB, tickSize,
 * Trading Balance, serta saran harga beli/jual valid) untuk satu kode emiten dari `/symbol/{SYMBOL}`.
 * Tidak pernah mengubah tipe akun trading.
 *
 * @param {Object} params
 * @param {string} params.symbol
 * @param {boolean} [params.headless=true]
 * @param {Object} [params._deps={}]
 * @returns {Promise<Object>}
 */
export async function getTradingSymbolQuote({ symbol, headless = true, _deps = {} } = {}) {
  const normalizedSymbol = normalizeStockSymbol(symbol);
  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;
    let orderbookListener = null;
    const symbolUrl = `https://stockbit.com/symbol/${normalizedSymbol}`;

    let orderbookParsed = null;
    let orderbookPrevPrice = null;
    let orderbookCompanyName = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      orderbookListener = async (res) => {
        try {
          const url = typeof res.url === 'function' ? res.url() : '';
          if (!url.toLowerCase().includes('orderbook') || !url.toUpperCase().includes(normalizedSymbol)) {
            return;
          }
          const status = typeof res.status === 'function' ? res.status() : 200;
          if (status !== 200 || typeof res.json !== 'function') return;
          const json = await res.json();
          const parsed = parseOrderbookApiResponse(json);
          if (parsed && (parsed.orderbookList.length > 0 || parsed.lastPrice !== null)) {
            orderbookParsed = parsed;
          }
          const root = json?.data && typeof json.data === 'object' ? json.data : json;
          const rawPrev = parseLocaleNumber(
            root?.previous ?? root?.prev ?? root?.previous_price ?? root?.close_prev ?? root?.open_prev
          );
          if (Number.isFinite(rawPrev) && rawPrev > 0) {
            orderbookPrevPrice = Math.round(rawPrev);
          }
          if (typeof root?.name === 'string' && root.name.trim()) {
            orderbookCompanyName = root.name.trim();
          } else if (typeof root?.company_name === 'string' && root.company_name.trim()) {
            orderbookCompanyName = root.company_name.trim();
          }
        } catch {
          // Abaikan error sekunder saat parsing orderbook API
        }
      };

      if (typeof page.on === 'function') {
        page.on('response', orderbookListener);
      }

      await gotoAndEnsureAuthenticated(page, symbolUrl);
      await page
        .waitForSelector('[data-cy="company-buy-button"], main#main-container', { timeout: 18000 })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      let accountStatus = await inspectAccountStatusOnPage(page, collector);

      const buyBtn = await page.$('[data-cy="company-buy-button"]');
      const domQuote = await page
        .evaluate(() => {
          const main = document.querySelector('main#main-container') || document.body;
          if (!main) return null;
          const text = main.innerText || '';
          const heading = main.querySelector('h1, h2');
          const companyName = heading ? (heading.innerText || '').trim().split('\n')[0] : null;
          const priceMatch = text.match(/([0-9.,]+)\s+([+-]?[0-9.,]+)\s+\(([+-]?[0-9.,]+%)\)/);
          const notFound = /halaman\s+tidak\s+ditemukan|page\s+not\s+found|symbol\s+not\s+found/i.test(text);
          return {
            companyName,
            lastPriceText: priceMatch ? priceMatch[1] : null,
            priceChangePctText: priceMatch ? priceMatch[3] : null,
            notFound,
          };
        })
        .catch(() => null);

      const domLastPrice = parseLocaleNumber(domQuote?.lastPriceText);
      const domChangePct = parseLocaleNumber(domQuote?.priceChangePctText);

      if (!buyBtn && !orderbookParsed && (!Number.isFinite(domLastPrice) || domLastPrice <= 0)) {
        throw createHttpError(
          `Emiten "${normalizedSymbol}" tidak ditemukan atau komponen harga tidak tersedia di ${symbolUrl}.`,
          404,
          'SYMBOL_NOT_FOUND',
          { symbol: normalizedSymbol, symbolUrl }
        );
      }

      let marketContext = {
        ara: null,
        arb: null,
        prev: null,
        tradingBalance: null,
        badgeBestBid: null,
        badgeBestOffer: null,
        orderbookBids: [],
        orderbookOffers: [],
        buyFeeRate: DEFAULT_BUY_FEE_RATE,
        sellFeeRate: DEFAULT_SELL_FEE_RATE,
      };
      let priceMeta = null;

      if (buyBtn) {
        await buyBtn.click();
        await page.waitForSelector('.ant-modal-content', { timeout: 10000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 600));
        accountStatus = await inspectAccountStatusOnPage(page, collector);
        const located = await locateTransactionModalInputs(page, 'BUY').catch(() => null);
        priceMeta = located?.priceMeta || null;
        marketContext = await readModalMarketContext(page);
        await closeActiveModalIfAny(page);
      }

      const apiBids = (orderbookParsed?.orderbookList || [])
        .filter((row) => row.bidPrice > 0)
        .map((row) => ({ price: row.bidPrice, lot: row.bidLot ?? 0, freq: row.bidFreq ?? 0 }));
      const apiOffers = (orderbookParsed?.orderbookList || [])
        .filter((row) => row.offerPrice > 0)
        .map((row) => ({ price: row.offerPrice, lot: row.offerLot ?? 0, freq: row.offerFreq ?? 0 }));

      const bids =
        apiBids.length > 0
          ? apiBids
          : marketContext.orderbookBids.map((p) => ({ price: p, lot: null, freq: null }));
      const offers =
        apiOffers.length > 0
          ? apiOffers
          : marketContext.orderbookOffers.map((p) => ({ price: p, lot: null, freq: null }));

      const bestBid =
        (Number.isFinite(marketContext.badgeBestBid) && marketContext.badgeBestBid > 0
          ? Math.round(marketContext.badgeBestBid)
          : null) ??
        (bids.length > 0 ? bids[0].price : null);
      const bestOffer =
        (Number.isFinite(marketContext.badgeBestOffer) && marketContext.badgeBestOffer > 0
          ? Math.round(marketContext.badgeBestOffer)
          : null) ??
        (offers.length > 0 ? offers[0].price : null);

      const lastPrice =
        orderbookParsed?.lastPrice ??
        (Number.isFinite(domLastPrice) && domLastPrice > 0 ? Math.round(domLastPrice) : null) ??
        bestOffer ??
        bestBid ??
        marketContext.prev ??
        orderbookPrevPrice ??
        null;
      const previousPrice = marketContext.prev ?? orderbookPrevPrice ?? null;
      const priceChangePct =
        orderbookParsed?.priceChangePct ??
        (Number.isFinite(domChangePct) ? domChangePct : null);

      const normalizeSuggestedPrice = (raw) => {
        if (!Number.isFinite(raw) || raw <= 0) return null;
        let p = snapPriceToIdxTick(raw, 'nearest');
        if (marketContext.ara && p > marketContext.ara) p = marketContext.ara;
        if (marketContext.arb && p < marketContext.arb) p = marketContext.arb;
        return p;
      };

      const suggestedBuyPrice = normalizeSuggestedPrice(
        bestOffer ?? lastPrice ?? bestBid ?? previousPrice
      );
      const suggestedSellMarketPrice = normalizeSuggestedPrice(
        bestBid ?? lastPrice ?? bestOffer ?? previousPrice
      );
      const refPrice = suggestedBuyPrice || lastPrice || bestOffer || bestBid || previousPrice || 100;
      const tickSize = priceMeta?.step > 1 ? priceMeta.step : getIdxTickSize(refPrice);

      return {
        symbol: normalizedSymbol,
        companyName: orderbookCompanyName || domQuote?.companyName || null,
        accountStatus,
        marketSession: getMarketSession(),
        quote: {
          lastPrice,
          previousPrice,
          priceChangePct,
          bestBid,
          bestOffer,
          ara: marketContext.ara,
          arb: marketContext.arb,
          tickSize,
          suggestedBuyPrice,
          suggestedSellMarketPrice,
          tradingBalance: marketContext.tradingBalance,
          buyFeeRate: marketContext.buyFeeRate,
          sellFeeRate: marketContext.sellFeeRate,
          bids,
          offers,
        },
        fetchedAt: new Date().toISOString(),
      };
    } finally {
      if (orderbookListener) {
        if (typeof page?.off === 'function') {
          page.off('response', orderbookListener);
        } else if (typeof page?.removeListener === 'function') {
          page.removeListener('response', orderbookListener);
        }
      }
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}

/**
 * Mengambil status akun trading saat ini (VIRTUAL / REAL) dan ringkasan saldo tanpa mengubah jenis akun.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.headless=true]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function getTradingAccountStatus({ headless = true, _deps = {} } = {}) {
  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, PORTFOLIO_URL);

      await page
        .waitForSelector('[data-cy="porto-header-trading-balance-container"], [data-cy="virtual-trading-btn"]', {
          timeout: 15000,
        })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      const accountStatus = await inspectAccountStatusOnPage(page, collector);
      const apiPortfolio = parsePortfolioApiPayload(collector.getPortfolioPayload());
      const portfolio = apiPortfolio || (await readPortfolioFromDom(page));

      return {
        ...accountStatus,
        tradingBalance: portfolio.tradingBalance,
        invested: portfolio.invested,
        openAmount: portfolio.openAmount,
        equity: portfolio.equity,
        holdingCount: portfolio.holdings.length,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}





/**
 * Mengubah jenis akun trading secara eksplisit (HANYA jika parameter accountType diisi).
 *
 * @param {Object} params
 * @param {'VIRTUAL'|'REAL'} params.accountType
 * @param {boolean} [params.headless=true]
 * @param {Object} [params._deps={}]
 * @returns {Promise<Object>}
 */
export async function switchTradingAccount({ accountType, headless = true, _deps = {} } = {}) {
  const targetAccountType = normalizeAccountTypeInput(accountType);
  if (!targetAccountType) {
    throw createHttpError('Parameter accountType wajib diisi (VIRTUAL atau REAL).', 400, 'ACCOUNT_TYPE_REQUIRED');
  }

  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, PORTFOLIO_URL);
      await page.waitForSelector('[data-cy="porto-header-trading-balance-container"]', { timeout: 15000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      const switchResult = await switchTradingAccountOnPage(page, collector, targetAccountType);
      return {
        ...switchResult,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}





/**
 * Membaca portofolio saham yang sedang dimiliki beserta status akun trading aktif.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.headless=true]
 * @param {boolean} [options.includeOrders=false]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function getTradingPortfolio({ headless = true, includeOrders = false, _deps = {} } = {}) {
  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, PORTFOLIO_URL);
      await page
        .waitForSelector('[data-cy="porto-header-trading-balance-container"], [data-cy="porto-list-row-table"]', {
          timeout: 15000,
        })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 1800));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      const accountStatus = await inspectAccountStatusOnPage(page, collector);
      const apiPortfolio = parsePortfolioApiPayload(collector.getPortfolioPayload());
      const portfolio = apiPortfolio || (await readPortfolioFromDom(page));

      let orders = undefined;
      if (includeOrders) {
        await gotoAndEnsureAuthenticated(page, ORDERS_URL);
        await page.waitForSelector('[data-cy="securities-order-table"]', { timeout: 15000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 1500));
        orders = parseOrdersApiPayload(collector.getOrdersPayload()) || (await readOrdersFromDom(page));
      }

      return {
        accountStatus,
        portfolio,
        ...(orders !== undefined ? { orders } : {}),
        fetchedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}





/**
 * Mengambil daftar order trading aktif/riwayat hari ini dari `https://stockbit.com/trade/order`.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.headless=true]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function getTradingOrders({ headless = true, _deps = {} } = {}) {
  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, ORDERS_URL);
      await page.waitForSelector('[data-cy="securities-order-table"]', { timeout: 15000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1800));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      const accountStatus = await inspectAccountStatusOnPage(page, collector);
      const orders = parseOrdersApiPayload(collector.getOrdersPayload()) || (await readOrdersFromDom(page));

      return {
        accountStatus,
        orders,
        count: orders.length,
        fetchedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}





/**
 * Menyinkronkan status order terbaru dari `https://stockbit.com/trade/order` ke tabel lokal `trade_orders`
 * tanpa mengubah jenis akun trading aktif.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.importUnmatched=true]
 * @param {'VIRTUAL'|'REAL'|null} [options.expectedAccountType=null]
 * @param {boolean} [options.headless=true]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function syncTradingOrders({
  importUnmatched = true,
  expectedAccountType = null,
  headless = true,
  _deps = {},
} = {}) {
  const expectedType = normalizeAccountTypeInput(expectedAccountType);
  const {
    getTradingOrdersFn = getTradingOrders,
    reconcileOrdersWithDatabaseFn = reconcileOrdersWithDatabase,
  } = _deps;

  const ordersResult = await getTradingOrdersFn({ headless });
  const accountStatus = ordersResult?.accountStatus || { accountType: 'UNKNOWN' };

  checkAccountTypeGuard({
    currentAccountType: accountStatus.accountType,
    expectedAccountType: expectedType,
  });

  const orders = Array.isArray(ordersResult?.orders) ? ordersResult.orders : [];
  const syncSummary = await reconcileOrdersWithDatabaseFn({
    accountType: accountStatus.accountType,
    stockbitOrders: orders,
    importUnmatched: Boolean(importUnmatched),
  });

  return {
    success: true,
    accountStatus,
    syncSummary,
    orders,
    count: orders.length,
    syncedAt: new Date().toISOString(),
  };
}

/**
 * Membeli saham melalui `https://stockbit.com/symbol/{SYMBOL}`.
 * Tidak pernah mengubah status akun secara implisit kecuali `switchAccountTo` diberikan.
 *
 * @param {Object} params
 * @param {string} params.symbol
 * @param {number} params.price
 * @param {number} params.lot
 * @param {boolean} [params.dryRun=false]
 * @param {'VIRTUAL'|'REAL'|null} [params.switchAccountTo=null]
 * @param {'VIRTUAL'|'REAL'|null} [params.expectedAccountType=null]
 * @param {boolean} [params.allowNonStandardTick=false]
 * @param {boolean} [params.headless=true]
 * @param {boolean} [params.persistToDb=true]
 * @param {Object} [params._deps={}]
 * @returns {Promise<Object>}
 */
export async function executeBuyOrder({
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
  persistToDb = true,
  _deps = {},
} = {}) {
  const validated = validateOrderParams({
    symbol,
    price,
    lot,
    side: 'BUY',
    priceMode,
    allowNonStandardTick,
  });
  const requestedSwitch = normalizeAccountTypeInput(switchAccountTo);
  const expectedType = normalizeAccountTypeInput(expectedAccountType);

  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
    saveTradeOrderFn = saveTradeOrder,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;
    const symbolUrl = `https://stockbit.com/symbol/${validated.symbol}`;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, symbolUrl);

      await page
        .waitForSelector('[data-cy="company-buy-button"], main#main-container', { timeout: 20000 })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      let accountStatus = await inspectAccountStatusOnPage(page, collector);
      let switchedAccount = false;

      if (requestedSwitch) {
        const switchRes = await switchTradingAccountOnPage(page, collector, requestedSwitch);
        switchedAccount = switchRes.switched;
        accountStatus = switchRes.accountStatus;
      }

      checkAccountTypeGuard({
        currentAccountType: accountStatus.accountType,
        expectedAccountType: expectedType,
      });

      // Buka komponen beli di /symbol/{SYMBOL} via [data-cy="company-buy-button"]
      const buyBtn = await page.$('[data-cy="company-buy-button"]');
      if (!buyBtn) {
        throw createHttpError(
          `Komponen tombol beli ([data-cy="company-buy-button"]) tidak ditemukan pada ${symbolUrl}.`,
          422,
          'BUY_COMPONENT_NOT_FOUND'
        );
      }

      await buyBtn.click();
      await page.waitForSelector('.ant-modal-content', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 800));

      // Re-inspect status akun dari konteks modal (untuk menangkap teks "Switch to Real/Virtual Account")
      accountStatus = await inspectAccountStatusOnPage(page, collector);

      const { priceHandle, lotHandle, priceMeta } = await locateTransactionModalInputs(page, 'BUY');
      const marketContext = await readModalMarketContext(page);

      let priceResolution;
      let effectivePrice;
      let araArbBounds;
      let balanceCheck;
      try {
        priceResolution = resolveHakaHakiPrice({
          priceMode: validated.priceMode,
          explicitPrice: validated.price,
          marketContext,
          side: 'BUY',
          symbol: validated.symbol,
        });
        effectivePrice = priceResolution.resolvedPrice;

        const tick = priceMeta?.step > 1 ? priceMeta.step : getIdxTickSize(effectivePrice);
        if (!allowNonStandardTick && effectivePrice % tick !== 0) {
          throw createHttpError(
            `Harga ${effectivePrice} tidak sesuai step tick Stockbit (${tick}) untuk ${validated.symbol}.`,
            400,
            'INVALID_TICK_SIZE'
          );
        }

        araArbBounds = validateAraArbBounds({
          price: effectivePrice,
          ara: marketContext.ara,
          arb: marketContext.arb,
          symbol: validated.symbol,
          skipAraArbCheck: Boolean(skipAraArbCheck),
        });

        balanceCheck = validateBuyBalanceSufficiency({
          price: effectivePrice,
          lot: validated.lot,
          tradingBalance: marketContext.tradingBalance,
          buyFeeRate: marketContext.buyFeeRate,
          symbol: validated.symbol,
          skipBalanceCheck: Boolean(skipBalanceCheck),
        });
      } catch (validationErr) {
        await closeActiveModalIfAny(page);
        throw validationErr;
      }

      const appliedPrice = await setAntInputNumberValue(page, priceHandle, effectivePrice);
      const appliedLot = await setAntInputNumberValue(page, lotHandle, validated.lot);
      const modalSummary = await readModalSummary(page);

      const estimatedAmount =
        parseLocaleNumber(modalSummary?.amountText) ?? effectivePrice * validated.lot * 100;

      // Re-validasi kecukupan saldo terhadap Amount aktual yang dihitung Stockbit (sudah termasuk fee)
      try {
        balanceCheck = validateBuyBalanceSufficiency({
          price: effectivePrice,
          lot: validated.lot,
          tradingBalance: marketContext.tradingBalance,
          estimatedAmount,
          buyFeeRate: marketContext.buyFeeRate,
          symbol: validated.symbol,
          skipBalanceCheck: Boolean(skipBalanceCheck),
        });
      } catch (balanceErr) {
        await closeActiveModalIfAny(page);
        throw balanceErr;
      }

      const marketBounds = {
        ara: marketContext.ara,
        arb: marketContext.arb,
        prev: marketContext.prev,
        bestBid: priceResolution.bestBid,
        bestOffer: priceResolution.bestOffer,
        araArbChecked: araArbBounds.checked,
      };

      if (dryRun) {
        await closeActiveModalIfAny(page);
        return {
          success: true,
          dryRun: true,
          side: 'BUY',
          symbol: validated.symbol,
          targetUrl: symbolUrl,
          accountStatus,
          switchedAccount,
          priceResolution,
          marketBounds,
          balanceCheck,
          requestedOrder: {
            priceMode: validated.priceMode,
            price: effectivePrice,
            lot: validated.lot,
          },
          appliedForm: {
            price: appliedPrice.numericValue,
            lot: appliedLot.numericValue,
            amountText: modalSummary?.amountText || null,
            estimatedAmount,
            tradingBalanceText: modalSummary?.tradingBalanceText || null,
            placeOrderEnabled: modalSummary?.placeOrderEnabled ?? false,
          },
          marketSession: getMarketSession(),
          executedAt: new Date().toISOString(),
        };
      }

      if (!modalSummary?.placeOrderEnabled) {
        await closeActiveModalIfAny(page);
        throw createHttpError(
          `Tombol Place Order tidak aktif untuk BUY ${validated.symbol} (${validated.lot} lot @ ${effectivePrice}). Periksa saldo Trading Balance (${modalSummary?.tradingBalanceText ?? '-'}) atau batas ARA/ARB.`,
          422,
          'PLACE_ORDER_DISABLED',
          { modalSummary, marketBounds, balanceCheck }
        );
      }

      const execution = await submitOrderAndCaptureResult(page, {
        side: 'BUY',
        symbol: validated.symbol,
        collector,
      });

      let savedRecord = null;
      if (persistToDb) {
        savedRecord = await saveTradeOrderFn({
          accountType: accountStatus.accountType,
          side: 'BUY',
          stockCode: validated.symbol,
          price: effectivePrice,
          lot: validated.lot,
          estimatedAmount,
          status: execution.orderStatus,
          stockbitOrderId: execution.stockbitOrderId,
          brokerMessage: execution.brokerMessage,
          marketSession: getMarketSession(),
          rawResponse: execution.stockbitResponse || { toastMessages: execution.toastMessages },
        });
      }

      return {
        success: true,
        dryRun: false,
        side: 'BUY',
        symbol: validated.symbol,
        targetUrl: symbolUrl,
        accountStatus,
        switchedAccount,
        priceResolution,
        marketBounds,
        balanceCheck,
        order: {
          priceMode: validated.priceMode,
          price: effectivePrice,
          lot: validated.lot,
          estimatedAmount,
          status: execution.orderStatus,
          stockbitOrderId: execution.stockbitOrderId,
          brokerMessage: execution.brokerMessage,
          confirmedSecondaryDialog: execution.confirmedSecondaryDialog,
          toastMessages: execution.toastMessages,
        },
        dbRecord: savedRecord,
        executedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}





/**
 * Menjual saham yang sudah dimiliki melalui `https://stockbit.com/trade/portfolio`
 * dengan mengklik tombol `x` (`[data-cy="porto-list-button-close"]`) pada baris emiten terkait.
 * Tidak pernah mengubah status akun secara implisit kecuali `switchAccountTo` diberikan.
 *
 * @param {Object} params
 * @param {string} params.symbol
 * @param {number} params.price
 * @param {number} params.lot
 * @param {boolean} [params.dryRun=false]
 * @param {'VIRTUAL'|'REAL'|null} [params.switchAccountTo=null]
 * @param {'VIRTUAL'|'REAL'|null} [params.expectedAccountType=null]
 * @param {boolean} [params.allowNonStandardTick=false]
 * @param {boolean} [params.headless=true]
 * @param {boolean} [params.persistToDb=true]
 * @param {Object} [params._deps={}]
 * @returns {Promise<Object>}
 */
export async function executeSellOrder({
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
  persistToDb = true,
  _deps = {},
} = {}) {
  const validated = validateOrderParams({
    symbol,
    price,
    lot,
    side: 'SELL',
    priceMode,
    allowNonStandardTick,
  });
  const requestedSwitch = normalizeAccountTypeInput(switchAccountTo);
  const expectedType = normalizeAccountTypeInput(expectedAccountType);

  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
    saveTradeOrderFn = saveTradeOrder,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, PORTFOLIO_URL);
      await page
        .waitForSelector('[data-cy="porto-header-trading-balance-container"], [data-cy="porto-list-row-table"]', {
          timeout: 20000,
        })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 1800));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      let accountStatus = await inspectAccountStatusOnPage(page, collector);
      let switchedAccount = false;

      if (requestedSwitch) {
        const switchRes = await switchTradingAccountOnPage(page, collector, requestedSwitch);
        switchedAccount = switchRes.switched;
        accountStatus = switchRes.accountStatus;
      }

      checkAccountTypeGuard({
        currentAccountType: accountStatus.accountType,
        expectedAccountType: expectedType,
      });

      const apiPortfolio = parsePortfolioApiPayload(collector.getPortfolioPayload());
      const portfolio = apiPortfolio || (await readPortfolioFromDom(page));
      const holdingBefore = validateSellEligibility({
        symbol: validated.symbol,
        lot: validated.lot,
        holdings: portfolio.holdings,
      });

      // Cari baris emiten di tabel portofolio lalu klik tombol X (porto-list-button-close)
      const clickedCloseBtn = await page.evaluate((targetSym) => {
        const rows = Array.from(document.querySelectorAll('tr[data-cy="porto-list-row-table"]'));
        for (const row of rows) {
          const firstCell = row.querySelector('td');
          const rowSym = (firstCell?.innerText || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (rowSym === targetSym) {
            const closeBtn = row.querySelector('button[data-cy="porto-list-button-close"]');
            if (closeBtn) {
              closeBtn.scrollIntoView({ block: 'center' });
              closeBtn.click();
              return { foundRow: true, clicked: true };
            }
            return { foundRow: true, clicked: false };
          }
        }
        return { foundRow: false, clicked: false };
      }, validated.symbol);

      if (!clickedCloseBtn.foundRow || !clickedCloseBtn.clicked) {
        throw createHttpError(
          `Tombol aksi jual (x) untuk emiten ${validated.symbol} tidak ditemukan pada tabel portofolio ${PORTFOLIO_URL}.`,
          422,
          'SELL_ROW_BUTTON_NOT_FOUND',
          clickedCloseBtn
        );
      }

      await page.waitForSelector('.ant-modal-content', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 800));

      const { priceHandle, lotHandle, priceMeta } = await locateTransactionModalInputs(page, 'SELL');
      const marketContext = await readModalMarketContext(page);

      let priceResolution;
      let effectivePrice;
      let araArbBounds;
      let antiLossCheck;
      try {
        priceResolution = resolveHakaHakiPrice({
          priceMode: validated.priceMode,
          explicitPrice: validated.price,
          marketContext,
          side: 'SELL',
          symbol: validated.symbol,
        });
        effectivePrice = priceResolution.resolvedPrice;

        const tick = priceMeta?.step > 1 ? priceMeta.step : getIdxTickSize(effectivePrice);
        if (!allowNonStandardTick && effectivePrice % tick !== 0) {
          throw createHttpError(
            `Harga ${effectivePrice} tidak sesuai step tick Stockbit (${tick}) untuk ${validated.symbol}.`,
            400,
            'INVALID_TICK_SIZE'
          );
        }

        araArbBounds = validateAraArbBounds({
          price: effectivePrice,
          ara: marketContext.ara,
          arb: marketContext.arb,
          symbol: validated.symbol,
          skipAraArbCheck: Boolean(skipAraArbCheck),
        });

        antiLossCheck = validateSellAntiLoss({
          price: effectivePrice,
          averagePrice: holdingBefore.averagePrice,
          sellFeeRate: marketContext.sellFeeRate,
          symbol: validated.symbol,
          preventLoss: Boolean(preventLoss),
        });
      } catch (validationErr) {
        await closeActiveModalIfAny(page);
        throw validationErr;
      }

      // Atur jumlah lot jual lalu harga jual
      const appliedLot = await setAntInputNumberValue(page, lotHandle, validated.lot);
      const appliedPrice = await setAntInputNumberValue(page, priceHandle, effectivePrice);
      const modalSummary = await readModalSummary(page);

      const estimatedAmount =
        parseLocaleNumber(modalSummary?.amountText) ?? effectivePrice * validated.lot * 100;

      const marketBounds = {
        ara: marketContext.ara,
        arb: marketContext.arb,
        prev: marketContext.prev,
        bestBid: priceResolution.bestBid,
        bestOffer: priceResolution.bestOffer,
        araArbChecked: araArbBounds.checked,
      };

      if (dryRun) {
        await closeActiveModalIfAny(page);
        return {
          success: true,
          dryRun: true,
          side: 'SELL',
          symbol: validated.symbol,
          targetUrl: PORTFOLIO_URL,
          accountStatus,
          switchedAccount,
          holdingBefore,
          priceResolution,
          marketBounds,
          antiLossCheck,
          requestedOrder: {
            priceMode: validated.priceMode,
            price: effectivePrice,
            lot: validated.lot,
          },
          appliedForm: {
            lot: appliedLot.numericValue,
            price: appliedPrice.numericValue,
            proceedAmountText: modalSummary?.amountText || null,
            estimatedAmount,
            availableLotText: modalSummary?.availableLotText || null,
            profitLossText: modalSummary?.profitLossText || null,
            placeOrderEnabled: modalSummary?.placeOrderEnabled ?? false,
          },
          marketSession: getMarketSession(),
          executedAt: new Date().toISOString(),
        };
      }

      if (!modalSummary?.placeOrderEnabled) {
        await closeActiveModalIfAny(page);
        throw createHttpError(
          `Tombol Place Order tidak aktif untuk SELL ${validated.symbol} (${validated.lot} lot @ ${effectivePrice}).`,
          422,
          'PLACE_ORDER_DISABLED',
          { modalSummary, marketBounds }
        );
      }

      const execution = await submitOrderAndCaptureResult(page, {
        side: 'SELL',
        symbol: validated.symbol,
        collector,
      });

      let savedRecord = null;
      if (persistToDb) {
        savedRecord = await saveTradeOrderFn({
          accountType: accountStatus.accountType,
          side: 'SELL',
          stockCode: validated.symbol,
          price: effectivePrice,
          lot: validated.lot,
          estimatedAmount,
          status: execution.orderStatus,
          stockbitOrderId: execution.stockbitOrderId,
          brokerMessage: execution.brokerMessage,
          marketSession: getMarketSession(),
          rawResponse: execution.stockbitResponse || { toastMessages: execution.toastMessages },
        });
      }

      return {
        success: true,
        dryRun: false,
        side: 'SELL',
        symbol: validated.symbol,
        targetUrl: PORTFOLIO_URL,
        accountStatus,
        switchedAccount,
        holdingBefore,
        priceResolution,
        marketBounds,
        antiLossCheck,
        order: {
          priceMode: validated.priceMode,
          price: effectivePrice,
          lot: validated.lot,
          estimatedAmount,
          status: execution.orderStatus,
          stockbitOrderId: execution.stockbitOrderId,
          brokerMessage: execution.brokerMessage,
          confirmedSecondaryDialog: execution.confirmedSecondaryDialog,
          toastMessages: execution.toastMessages,
        },
        dbRecord: savedRecord,
        executedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}

async function locateOrderRowActionButton(page, order, buttonLabelRegex) {
  const targetId = String(order.id || order.marketOrderId || '');
  return await page.evaluate(
    ({ id, action, symbol, price, lotOrdered, labelSource, labelFlags }) => {
      const regex = new RegExp(labelSource, labelFlags);
      const table = document.querySelector('[data-cy="securities-order-table"]');
      if (!table) return { foundRow: false, foundButton: false, enabled: false };

      let row = id ? table.querySelector(`tbody tr[data-row-key="${id}"]`) : null;
      if (!row) {
        const rows = Array.from(table.querySelectorAll('tbody tr')).filter(
          (tr) => !tr.classList.contains('ant-table-measure-row')
        );
        row = rows.find((tr) => {
          const tds = Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || '').trim().replace(/\s+/g, ' '));
          const itemMatches = tds[0]?.toUpperCase().includes(`${action || ''} ${symbol || ''}`.trim());
          const rowPrice = Number(String(tds[2] || '').replace(/[^0-9]/g, '')) || 0;
          const rowLot = Number(String(tds[3] || '').replace(/[^0-9]/g, '')) || 0;
          return itemMatches && rowPrice === Number(price) && rowLot === Number(lotOrdered);
        });
      }

      if (!row) return { foundRow: false, foundButton: false, enabled: false };
      const btn = Array.from(row.querySelectorAll('button')).find((b) => regex.test((b.innerText || '').trim()));
      if (!btn) return { foundRow: true, foundButton: false, enabled: false };

      return {
        foundRow: true,
        foundButton: true,
        enabled: !btn.disabled,
        buttonText: (btn.innerText || '').trim(),
      };
    },
    {
      id: targetId,
      action: order.action,
      symbol: order.symbol,
      price: order.price,
      lotOrdered: order.lotOrdered,
      labelSource: buttonLabelRegex.source,
      labelFlags: buttonLabelRegex.flags,
    }
  );
}

async function clickOrderRowActionButton(page, order, buttonLabelRegex) {
  const targetId = String(order.id || order.marketOrderId || '');
  return await page.evaluate(
    ({ id, action, symbol, price, lotOrdered, labelSource, labelFlags }) => {
      const regex = new RegExp(labelSource, labelFlags);
      const table = document.querySelector('[data-cy="securities-order-table"]');
      if (!table) return { clicked: false };

      let row = id ? table.querySelector(`tbody tr[data-row-key="${id}"]`) : null;
      if (!row) {
        const rows = Array.from(table.querySelectorAll('tbody tr')).filter(
          (tr) => !tr.classList.contains('ant-table-measure-row')
        );
        row = rows.find((tr) => {
          const tds = Array.from(tr.querySelectorAll('td')).map((td) => (td.innerText || '').trim().replace(/\s+/g, ' '));
          const itemMatches = tds[0]?.toUpperCase().includes(`${action || ''} ${symbol || ''}`.trim());
          const rowPrice = Number(String(tds[2] || '').replace(/[^0-9]/g, '')) || 0;
          const rowLot = Number(String(tds[3] || '').replace(/[^0-9]/g, '')) || 0;
          return itemMatches && rowPrice === Number(price) && rowLot === Number(lotOrdered);
        });
      }

      if (!row) return { clicked: false, reason: 'ROW_NOT_FOUND' };
      const btn = Array.from(row.querySelectorAll('button')).find((b) => regex.test((b.innerText || '').trim()));
      if (!btn || btn.disabled) return { clicked: false, reason: 'BUTTON_NOT_FOUND_OR_DISABLED' };

      btn.scrollIntoView({ block: 'center' });
      btn.click();
      return { clicked: true };
    },
    {
      id: targetId,
      action: order.action,
      symbol: order.symbol,
      price: order.price,
      lotOrdered: order.lotOrdered,
      labelSource: buttonLabelRegex.source,
      labelFlags: buttonLabelRegex.flags,
    }
  );
}

/**
 * Mengubah (Amend) harga dan/atau jumlah lot pada order yang masih OPEN/PARTIAL di `https://stockbit.com/trade/order`.
 * Tidak pernah mengubah status akun secara implisit kecuali `switchAccountTo` diberikan.
 *
 * @param {Object} params
 * @param {string|number} params.orderId
 * @param {number|null} [params.price=null]
 * @param {number|null} [params.lot=null]
 * @param {boolean} [params.dryRun=false]
 * @param {'VIRTUAL'|'REAL'|null} [params.switchAccountTo=null]
 * @param {'VIRTUAL'|'REAL'|null} [params.expectedAccountType=null]
 * @param {boolean} [params.allowNonStandardTick=false]
 * @param {boolean} [params.headless=true]
 * @param {boolean} [params.persistToDb=true]
 * @param {Object} [params._deps={}]
 * @returns {Promise<Object>}
 */
export async function executeAmendOrder({
  orderId,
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
  persistToDb = true,
  _deps = {},
} = {}) {
  const validated = validateAmendOrderParams({
    orderId,
    price,
    lot,
    priceMode,
    allowNonStandardTick,
  });
  const requestedSwitch = normalizeAccountTypeInput(switchAccountTo);
  const expectedType = normalizeAccountTypeInput(expectedAccountType);

  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
    updateTradeOrderByStockbitIdFn = updateTradeOrderByStockbitId,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, ORDERS_URL);
      await page.waitForSelector('[data-cy="securities-order-table"]', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1800));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      let accountStatus = await inspectAccountStatusOnPage(page, collector);
      let switchedAccount = false;

      if (requestedSwitch) {
        const switchRes = await switchTradingAccountOnPage(page, collector, requestedSwitch);
        switchedAccount = switchRes.switched;
        accountStatus = switchRes.accountStatus;
      }

      checkAccountTypeGuard({
        currentAccountType: accountStatus.accountType,
        expectedAccountType: expectedType,
      });

      const orders = parseOrdersApiPayload(collector.getOrdersPayload()) || (await readOrdersFromDom(page));
      const orderBefore = findManageableOrder({
        orderId: validated.orderId,
        orders,
        actionType: 'AMEND',
      });

      const targetLot = validated.lot ?? Number(orderBefore.lotOrdered);
      const side = orderBefore.action === 'SELL' ? 'SELL' : 'BUY';

      const clickRes = await clickOrderRowActionButton(page, orderBefore, /^amend$/i);
      if (!clickRes.clicked) {
        throw createHttpError(
          `Tombol Amend untuk order ${validated.orderId} tidak ditemukan atau nonaktif pada ${ORDERS_URL}.`,
          422,
          'AMEND_BUTTON_NOT_FOUND',
          clickRes
        );
      }

      await page.waitForSelector('.ant-modal-content', { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 800));

      const { priceHandle, lotHandle, priceMeta, lotMeta } = await locateTransactionModalInputs(page, side);
      const marketContext = await readModalMarketContext(page);

      let priceResolution;
      let targetPrice;
      let araArbBounds;
      let balanceCheck = null;
      try {
        const explicitOrCurrent = validated.price ?? Number(orderBefore.price);
        priceResolution = resolveHakaHakiPrice({
          priceMode: validated.priceMode,
          explicitPrice: explicitOrCurrent,
          marketContext,
          side,
          symbol: orderBefore.symbol || validated.orderId,
        });
        targetPrice = priceResolution.resolvedPrice;

        const tick = priceMeta?.step > 1 ? priceMeta.step : getIdxTickSize(targetPrice);
        if (!allowNonStandardTick && targetPrice % tick !== 0) {
          throw createHttpError(
            `Harga ${targetPrice} tidak sesuai step tick Stockbit (${tick}) untuk ${orderBefore.symbol}.`,
            400,
            'INVALID_TICK_SIZE'
          );
        }

        if (
          side === 'SELL' &&
          lotMeta?.ariaValueMax !== null &&
          lotMeta?.ariaValueMax !== '' &&
          Number.isFinite(Number(lotMeta.ariaValueMax)) &&
          targetLot > Number(lotMeta.ariaValueMax)
        ) {
          throw createHttpError(
            `Jumlah lot amend (${targetLot} lot) melebihi batas maksimal tersedia (${lotMeta.ariaValueMax} lot) untuk ${orderBefore.symbol}.`,
            422,
            'INSUFFICIENT_LOT'
          );
        }

        araArbBounds = validateAraArbBounds({
          price: targetPrice,
          ara: marketContext.ara,
          arb: marketContext.arb,
          symbol: orderBefore.symbol || validated.orderId,
          skipAraArbCheck: Boolean(skipAraArbCheck),
        });

        if (side === 'BUY' && marketContext.tradingBalance !== null) {
          const previouslyAllocated =
            Number(orderBefore.amountInvested) > 0
              ? Number(orderBefore.amountInvested)
              : Number(orderBefore.price) * Number(orderBefore.lotOrdered) * 100 * (1 + marketContext.buyFeeRate);
          balanceCheck = validateBuyBalanceSufficiency({
            price: targetPrice,
            lot: targetLot,
            tradingBalance: marketContext.tradingBalance + previouslyAllocated,
            buyFeeRate: marketContext.buyFeeRate,
            symbol: orderBefore.symbol || validated.orderId,
            skipBalanceCheck: Boolean(skipBalanceCheck),
          });
        }
      } catch (validationErr) {
        await closeActiveModalIfAny(page);
        throw validationErr;
      }

      const appliedPrice = await setAntInputNumberValue(page, priceHandle, targetPrice);
      const appliedLot = await setAntInputNumberValue(page, lotHandle, targetLot);
      const modalSummary = await readModalSummary(page);
      const estimatedAmount = parseLocaleNumber(modalSummary?.amountText) ?? targetPrice * targetLot * 100;

      const marketBounds = {
        ara: marketContext.ara,
        arb: marketContext.arb,
        prev: marketContext.prev,
        bestBid: priceResolution.bestBid,
        bestOffer: priceResolution.bestOffer,
        araArbChecked: araArbBounds.checked,
      };

      if (dryRun) {
        await closeActiveModalIfAny(page);
        return {
          success: true,
          dryRun: true,
          action: 'AMEND',
          orderId: validated.orderId,
          targetUrl: ORDERS_URL,
          accountStatus,
          switchedAccount,
          orderBefore,
          priceResolution,
          marketBounds,
          ...(balanceCheck ? { balanceCheck } : {}),
          requestedAmend: {
            priceMode: validated.priceMode,
            price: targetPrice,
            lot: targetLot,
          },
          appliedForm: {
            price: appliedPrice.numericValue,
            lot: appliedLot.numericValue,
            amountText: modalSummary?.amountText || null,
            estimatedAmount,
            placeOrderEnabled: modalSummary?.placeOrderEnabled ?? false,
          },
          marketSession: getMarketSession(),
          executedAt: new Date().toISOString(),
        };
      }

      if (!modalSummary?.placeOrderEnabled) {
        await closeActiveModalIfAny(page);
        throw createHttpError(
          `Tombol Place Order tidak aktif untuk Amend order ${validated.orderId} (${targetLot} lot @ ${targetPrice}).`,
          422,
          'PLACE_ORDER_DISABLED',
          { modalSummary, marketBounds }
        );
      }

      const execution = await submitOrderAndCaptureResult(page, {
        side: `AMEND_${side}`,
        symbol: orderBefore.symbol || validated.orderId,
        collector,
      });

      const newOrderId =
        execution.stockbitOrderId && execution.stockbitOrderId !== validated.orderId
          ? execution.stockbitOrderId
          : null;

      let dbUpdate = null;
      if (persistToDb) {
        dbUpdate = await updateTradeOrderByStockbitIdFn({
          stockbitOrderId: validated.orderId,
          newStockbitOrderId: newOrderId,
          price: targetPrice,
          lot: targetLot,
          estimatedAmount,
          status: execution.orderStatus === 'UNKNOWN' ? 'AMENDED' : execution.orderStatus,
          brokerMessage: execution.brokerMessage,
          rawResponse: execution.stockbitResponse || { toastMessages: execution.toastMessages },
        });
      }

      return {
        success: true,
        dryRun: false,
        action: 'AMEND',
        orderId: validated.orderId,
        newOrderId: newOrderId || validated.orderId,
        targetUrl: ORDERS_URL,
        accountStatus,
        switchedAccount,
        orderBefore,
        priceResolution,
        marketBounds,
        ...(balanceCheck ? { balanceCheck } : {}),
        amendedOrder: {
          symbol: orderBefore.symbol,
          side,
          priceMode: validated.priceMode,
          price: targetPrice,
          lot: targetLot,
          estimatedAmount,
          status: execution.orderStatus,
          stockbitOrderId: execution.stockbitOrderId || validated.orderId,
          brokerMessage: execution.brokerMessage,
          confirmedSecondaryDialog: execution.confirmedSecondaryDialog,
          toastMessages: execution.toastMessages,
        },
        dbUpdate,
        executedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}

/**
 * Membatalkan (Cancel / Withdraw) order yang masih OPEN/PARTIAL di `https://stockbit.com/trade/order`.
 * Tidak pernah mengubah status akun secara implisit kecuali `switchAccountTo` diberikan.
 *
 * @param {Object} params
 * @param {string|number} params.orderId
 * @param {boolean} [params.dryRun=false]
 * @param {'VIRTUAL'|'REAL'|null} [params.switchAccountTo=null]
 * @param {'VIRTUAL'|'REAL'|null} [params.expectedAccountType=null]
 * @param {boolean} [params.headless=true]
 * @param {boolean} [params.persistToDb=true]
 * @param {Object} [params._deps={}]
 * @returns {Promise<Object>}
 */
export async function executeCancelOrder({
  orderId,
  dryRun = false,
  switchAccountTo = null,
  expectedAccountType = null,
  headless = true,
  persistToDb = true,
  _deps = {},
} = {}) {
  const normalizedOrderId = normalizeOrderId(orderId);
  const requestedSwitch = normalizeAccountTypeInput(switchAccountTo);
  const expectedType = normalizeAccountTypeInput(expectedAccountType);

  const {
    openBrowserSessionFn = openBrowserSession,
    setupScraperPageFn = setupScraperPage,
    closeBrowserSessionFn = closeBrowserSession,
    applyCookiesFn = applyCookies,
    updateTradeOrderByStockbitIdFn = updateTradeOrderByStockbitId,
  } = _deps;

  return await withTradeLock(async () => {
    let browser;
    let page;
    let isConnected = false;
    let collector = null;

    try {
      ({ browser, isConnected } = await openBrowserSessionFn({ headless }));
      page = await setupScraperPageFn(browser, { isConnected, blockHeavyResources: false });
      if (!isConnected) {
        await applyCookiesFn(page);
      }

      collector = attachTradeApiCollector(page);
      await gotoAndEnsureAuthenticated(page, ORDERS_URL);
      await page.waitForSelector('[data-cy="securities-order-table"]', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1800));

      const authErr = collector.getAuthError();
      if (authErr) throw authErr;

      let accountStatus = await inspectAccountStatusOnPage(page, collector);
      let switchedAccount = false;

      if (requestedSwitch) {
        const switchRes = await switchTradingAccountOnPage(page, collector, requestedSwitch);
        switchedAccount = switchRes.switched;
        accountStatus = switchRes.accountStatus;
      }

      checkAccountTypeGuard({
        currentAccountType: accountStatus.accountType,
        expectedAccountType: expectedType,
      });

      const orders = parseOrdersApiPayload(collector.getOrdersPayload()) || (await readOrdersFromDom(page));
      const orderBefore = findManageableOrder({
        orderId: normalizedOrderId,
        orders,
        actionType: 'CANCEL',
      });

      const cancelBtnCheck = await locateOrderRowActionButton(page, orderBefore, /^cancel$/i);
      if (!cancelBtnCheck.foundRow || !cancelBtnCheck.foundButton || !cancelBtnCheck.enabled) {
        throw createHttpError(
          `Tombol Cancel untuk order ${normalizedOrderId} tidak ditemukan atau nonaktif pada ${ORDERS_URL}.`,
          422,
          'CANCEL_BUTTON_NOT_FOUND',
          cancelBtnCheck
        );
      }

      if (dryRun) {
        return {
          success: true,
          dryRun: true,
          action: 'CANCEL',
          orderId: normalizedOrderId,
          targetUrl: ORDERS_URL,
          accountStatus,
          switchedAccount,
          orderBefore,
          cancelButtonAvailable: true,
          marketSession: getMarketSession(),
          executedAt: new Date().toISOString(),
        };
      }

      const getMutations =
        typeof collector.getMutationResponses === 'function'
          ? () => collector.getMutationResponses()
          : () => collector.getPostResponses();
      const mutationCountBefore = getMutations().length;

      const clickRes = await clickOrderRowActionButton(page, orderBefore, /^cancel$/i);
      if (!clickRes.clicked) {
        throw createHttpError(
          `Gagal mengklik tombol Cancel untuk order ${normalizedOrderId}.`,
          422,
          'CANCEL_CLICK_FAILED',
          clickRes
        );
      }

      let confirmedDialog = false;
      const start = Date.now();
      const toastSet = new Set();
      let capturedMutation = null;

      while (Date.now() - start < 10000) {
        const authErrLoop = collector.getAuthError();
        if (authErrLoop) throw authErrLoop;

        const mutations = getMutations();
        if (mutations.length > mutationCountBefore) {
          capturedMutation = mutations[mutations.length - 1];
          await new Promise((r) => setTimeout(r, 450));
        }

        const uiState = await page.evaluate((targetId) => {
          const toasts = Array.from(
            document.querySelectorAll('.ant-message-notice-content, .ant-notification-notice-message, .ant-notification-notice-description')
          )
            .map((el) => (el.innerText || '').trim())
            .filter(Boolean);

          const popups = Array.from(document.querySelectorAll('.ant-modal-content, .ant-popover-inner, [role="dialog"]')).filter(
            (el) => {
              const s = getComputedStyle(el);
              return s.display !== 'none' && s.visibility !== 'hidden';
            }
          );

          const hasPinInput = popups.some(
            (m) =>
              Boolean(m.querySelector('input[type="password"], input[placeholder*="pin" i], input[name*="pin" i]')) ||
              /masukkan\s*pin|enter\s*pin|trading\s*pin/i.test(m.innerText || '')
          );

          let confirmBtnText = null;
          if (popups.length > 0) {
            const topPopup = popups[popups.length - 1];
            const btns = Array.from(topPopup.querySelectorAll('button')).filter((b) => !b.disabled);
            const confirmCandidate = btns.find((b) => {
              const t = (b.innerText || '').trim();
              if (/^(no|tidak|back|kembali|close|tutup|batal|dismiss)$/i.test(t)) return false;
              return /^(yes|ya|ok|confirm|konfirmasi|cancel\s*order|withdraw|submit|hapus|cancel)$/i.test(t) ||
                b.classList.contains('ant-btn-primary') ||
                b.classList.contains('ant-btn-dangerous');
            });
            if (confirmCandidate) {
              confirmBtnText = (confirmCandidate.innerText || '').trim();
            }
          }

          const row = document.querySelector(`[data-cy="securities-order-table"] tbody tr[data-row-key="${targetId}"]`);
          const rowStillCancelable = row
            ? Array.from(row.querySelectorAll('button')).some((b) => /^cancel$/i.test((b.innerText || '').trim()))
            : false;

          return {
            toasts,
            popupCount: popups.length,
            hasPinInput,
            confirmBtnText,
            rowStillCancelable,
          };
        }, normalizedOrderId);

        for (const t of uiState.toasts) {
          toastSet.add(t);
        }

        if (uiState.hasPinInput) {
          await closeActiveModalIfAny(page);
          throw createHttpError(
            `Akun Real memerlukan input Trading PIN Stockbit untuk membatalkan order ${normalizedOrderId}.`,
            422,
            'REQUIRES_TRADING_PIN'
          );
        }

        if (uiState.confirmBtnText && !confirmedDialog && !capturedMutation) {
          confirmedDialog = true;
          await page.evaluate((btnText) => {
            const popups = Array.from(document.querySelectorAll('.ant-modal-content, .ant-popover-inner, [role="dialog"]')).filter(
              (el) => {
                const s = getComputedStyle(el);
                return s.display !== 'none' && s.visibility !== 'hidden';
              }
            );
            const topPopup = popups[popups.length - 1];
            if (!topPopup) return;
            const btn = Array.from(topPopup.querySelectorAll('button')).find(
              (b) => !b.disabled && (b.innerText || '').trim() === btnText
            );
            if (btn) btn.click();
          }, uiState.confirmBtnText);
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }

        if (capturedMutation && (uiState.popupCount === 0 || uiState.toasts.length > 0 || !uiState.rowStillCancelable)) {
          break;
        }

        if (!uiState.rowStillCancelable && toastSet.size > 0) {
          break;
        }

        await new Promise((r) => setTimeout(r, 250));
      }

      const toastMessages = Array.from(toastSet);
      const apiBody = capturedMutation?.body || null;
      const apiStatus = capturedMutation?.status || null;
      const apiData = apiBody?.data && typeof apiBody.data === 'object' ? apiBody.data : apiBody;

      if ((apiStatus && apiStatus >= 400) || (!apiStatus && isRejectionToastMessage(toastMessages))) {
        const errMsg = apiBody?.message || apiBody?.error || toastMessages.join('; ') || `HTTP ${apiStatus}`;
        throw createHttpError(
          `Pembatalan order ${normalizedOrderId} ditolak oleh Stockbit: ${errMsg}`,
          422,
          'STOCKBIT_CANCEL_REJECTED',
          { httpStatus: apiStatus, stockbitResponse: apiBody, toastMessages }
        );
      }

      const finalStatus =
        (apiData?.status ? String(apiData.status).toUpperCase().trim() : null) || 'CANCELLED';
      const brokerMessage =
        apiBody?.message || toastMessages.join('; ') || 'Order berhasil dibatalkan di Stockbit';

      let dbUpdate = null;
      if (persistToDb) {
        dbUpdate = await updateTradeOrderByStockbitIdFn({
          stockbitOrderId: normalizedOrderId,
          status: finalStatus,
          brokerMessage,
          rawResponse: apiBody || { toastMessages },
        });
      }

      return {
        success: true,
        dryRun: false,
        action: 'CANCEL',
        orderId: normalizedOrderId,
        targetUrl: ORDERS_URL,
        accountStatus,
        switchedAccount,
        orderBefore,
        cancelResult: {
          status: finalStatus,
          httpStatus: apiStatus,
          confirmedDialog,
          brokerMessage,
          toastMessages,
        },
        dbUpdate,
        executedAt: new Date().toISOString(),
      };
    } finally {
      if (collector) collector.detach();
      if (browser) {
        await closeBrowserSessionFn(browser, isConnected, page ? [page] : []);
      }
    }
  });
}
