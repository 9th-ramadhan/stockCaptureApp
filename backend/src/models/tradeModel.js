import pool from '../config/db.js';
import { getMarketSession, getWitaDateTimeString } from '../utils/marketScheduleHelper.js';

const VALID_ACCOUNT_TYPES = ['VIRTUAL', 'REAL', 'UNKNOWN'];
const VALID_SIDES = ['BUY', 'SELL'];
const VALID_MARKET_SESSIONS = ['SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS'];

/**
 * Menyimpan catatan transaksi order beli/jual saham ke tabel `trade_orders`.
 *
 * @param {Object} orderData
 * @param {'VIRTUAL'|'REAL'|'UNKNOWN'} [orderData.accountType='UNKNOWN']
 * @param {'BUY'|'SELL'} orderData.side
 * @param {string} orderData.stockCode
 * @param {number} orderData.price
 * @param {number} orderData.lot
 * @param {number|null} [orderData.estimatedAmount=null]
 * @param {string} [orderData.status='SUBMITTED']
 * @param {string|null} [orderData.stockbitOrderId=null]
 * @param {string|null} [orderData.brokerMessage=null]
 * @param {'SESSION_1'|'SESSION_2'|'POST_CLOSING'|'AFTER_HOURS'|null} [orderData.marketSession=null]
 * @param {any} [orderData.rawResponse=null]
 * @param {Date|string|null} [orderData.executedAt=null]
 * @param {Object} [options={}]
 * @param {import('mysql2/promise').Pool} [options.dbPool=pool]
 * @returns {Promise<Object>}
 */
export async function saveTradeOrder(
  {
    accountType = 'UNKNOWN',
    side,
    stockCode,
    price,
    lot,
    estimatedAmount = null,
    status = 'SUBMITTED',
    stockbitOrderId = null,
    brokerMessage = null,
    marketSession = null,
    rawResponse = null,
    executedAt = null,
  },
  { dbPool = pool } = {}
) {
  const normalizedAccount = VALID_ACCOUNT_TYPES.includes(String(accountType || '').toUpperCase())
    ? String(accountType).toUpperCase()
    : 'UNKNOWN';
  const normalizedSide = String(side || '').toUpperCase().trim();
  if (!VALID_SIDES.includes(normalizedSide)) {
    throw new Error(`Side transaksi tidak valid: ${side}`);
  }

  const normalizedStockCode = String(stockCode || '').toUpperCase().trim();
  const normalizedPrice = Math.round(Number(price));
  const normalizedLot = Math.round(Number(lot));
  const now = executedAt ? new Date(executedAt) : new Date();
  const formattedExecutedAt = getWitaDateTimeString(now);
  const effectiveMarketSession = VALID_MARKET_SESSIONS.includes(marketSession)
    ? marketSession
    : getMarketSession(now);

  const normalizedEstimated =
    estimatedAmount !== null && estimatedAmount !== undefined && Number.isFinite(Number(estimatedAmount))
      ? Number(Number(estimatedAmount).toFixed(2))
      : normalizedPrice * normalizedLot * 100;

  const normalizedStatus = String(status || 'SUBMITTED').trim().slice(0, 32) || 'SUBMITTED';
  const normalizedOrderId =
    stockbitOrderId !== null && stockbitOrderId !== undefined && String(stockbitOrderId).trim() !== ''
      ? String(stockbitOrderId).trim().slice(0, 64)
      : null;
  const normalizedMessage =
    brokerMessage !== null && brokerMessage !== undefined && String(brokerMessage).trim() !== ''
      ? String(brokerMessage).trim().slice(0, 500)
      : null;

  let serializedRaw = null;
  if (rawResponse !== null && rawResponse !== undefined) {
    try {
      serializedRaw = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);
    } catch {
      serializedRaw = null;
    }
  }

  const sql = `
    INSERT INTO trade_orders (
      account_type,
      side,
      stock_code,
      price,
      lot,
      estimated_amount,
      status,
      stockbit_order_id,
      broker_message,
      market_session,
      raw_response,
      executed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  const [result] = await dbPool.query(sql, [
    normalizedAccount,
    normalizedSide,
    normalizedStockCode,
    normalizedPrice,
    normalizedLot,
    normalizedEstimated,
    normalizedStatus,
    normalizedOrderId,
    normalizedMessage,
    effectiveMarketSession,
    serializedRaw,
    formattedExecutedAt,
  ]);

  return {
    id: result.insertId,
    accountType: normalizedAccount,
    side: normalizedSide,
    stockCode: normalizedStockCode,
    price: normalizedPrice,
    lot: normalizedLot,
    estimatedAmount: normalizedEstimated,
    status: normalizedStatus,
    stockbitOrderId: normalizedOrderId,
    brokerMessage: normalizedMessage,
    marketSession: effectiveMarketSession,
    executedAt: formattedExecutedAt,
  };
}

/**
 * Mengambil riwayat order trading yang pernah dijalankan melalui backend.
 *
 * @param {Object} [options={}]
 * @param {string|null} [options.stockCode=null]
 * @param {string|null} [options.side=null]
 * @param {string|null} [options.accountType=null]
 * @param {number} [options.limit=50]
 * @param {number} [options.offset=0]
 * @param {Object} [deps={}]
 * @param {import('mysql2/promise').Pool} [deps.dbPool=pool]
 * @returns {Promise<Array<Object>>}
 */
export async function getTradeOrderHistory(
  { stockCode = null, side = null, accountType = null, status = null, limit = 50, offset = 0 } = {},
  { dbPool = pool } = {}
) {
  const conditions = [];
  const params = [];

  if (stockCode) {
    conditions.push('stock_code = ?');
    params.push(String(stockCode).trim().toUpperCase());
  }

  if (side && VALID_SIDES.includes(String(side).trim().toUpperCase())) {
    conditions.push('side = ?');
    params.push(String(side).trim().toUpperCase());
  }

  if (accountType && VALID_ACCOUNT_TYPES.includes(String(accountType).trim().toUpperCase())) {
    conditions.push('account_type = ?');
    params.push(String(accountType).trim().toUpperCase());
  }

  if (status && String(status).trim() !== '') {
    conditions.push('status = ?');
    params.push(String(status).trim().toUpperCase());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);
  params.push(safeLimit, safeOffset);

  const sql = `
    SELECT
      id,
      account_type,
      side,
      stock_code,
      price,
      price_average,
      lot,
      lot_done,
      lot_open,
      estimated_amount,
      amount_matched,
      fee,
      status,
      stockbit_order_id,
      broker_message,
      market_session,
      raw_response,
      executed_at,
      synced_at
    FROM trade_orders
    ${whereClause}
    ORDER BY executed_at DESC, id DESC
    LIMIT ? OFFSET ?
  `;

  const [rows] = await dbPool.query(sql, params);
  return rows;
}

/**
 * Memperbarui catatan transaksi lokal berdasarkan `stockbit_order_id`
 * setelah proses Amend atau Cancel di Stockbit.
 *
 * @param {Object} params
 * @param {string} params.stockbitOrderId
 * @param {string|null} [params.newStockbitOrderId=null]
 * @param {number|null} [params.price=null]
 * @param {number|null} [params.lot=null]
 * @param {number|null} [params.estimatedAmount=null]
 * @param {string|null} [params.status=null]
 * @param {string|null} [params.brokerMessage=null]
 * @param {any} [params.rawResponse=null]
 * @param {Object} [options={}]
 * @param {import('mysql2/promise').Pool} [options.dbPool=pool]
 * @returns {Promise<{ updated: boolean, affectedRows: number, stockbitOrderId: string }>}
 */
export async function updateTradeOrderByStockbitId(
  {
    stockbitOrderId,
    newStockbitOrderId = null,
    price = null,
    priceAverage = null,
    lot = null,
    lotDone = null,
    lotOpen = null,
    estimatedAmount = null,
    amountMatched = null,
    fee = null,
    status = null,
    brokerMessage = null,
    rawResponse = null,
    syncedAt = null,
  },
  { dbPool = pool } = {}
) {
  const targetId = stockbitOrderId !== null && stockbitOrderId !== undefined ? String(stockbitOrderId).trim() : '';
  if (!targetId) {
    return { updated: false, affectedRows: 0, stockbitOrderId: '' };
  }

  const sets = [];
  const params = [];

  if (newStockbitOrderId !== null && newStockbitOrderId !== undefined && String(newStockbitOrderId).trim() !== '') {
    sets.push('stockbit_order_id = ?');
    params.push(String(newStockbitOrderId).trim().slice(0, 64));
  }
  if (price !== null && price !== undefined && Number.isFinite(Number(price)) && Number(price) > 0) {
    sets.push('price = ?');
    params.push(Math.round(Number(price)));
  }
  if (priceAverage !== null && priceAverage !== undefined && Number.isFinite(Number(priceAverage))) {
    sets.push('price_average = ?');
    params.push(Number(Number(priceAverage).toFixed(3)));
  }
  if (lot !== null && lot !== undefined && Number.isFinite(Number(lot)) && Number(lot) > 0) {
    sets.push('lot = ?');
    params.push(Math.round(Number(lot)));
  }
  if (lotDone !== null && lotDone !== undefined && Number.isFinite(Number(lotDone)) && Number(lotDone) >= 0) {
    sets.push('lot_done = ?');
    params.push(Math.round(Number(lotDone)));
  }
  if (lotOpen !== null && lotOpen !== undefined && Number.isFinite(Number(lotOpen)) && Number(lotOpen) >= 0) {
    sets.push('lot_open = ?');
    params.push(Math.round(Number(lotOpen)));
  }
  if (estimatedAmount !== null && estimatedAmount !== undefined && Number.isFinite(Number(estimatedAmount))) {
    sets.push('estimated_amount = ?');
    params.push(Number(Number(estimatedAmount).toFixed(2)));
  }
  if (amountMatched !== null && amountMatched !== undefined && Number.isFinite(Number(amountMatched))) {
    sets.push('amount_matched = ?');
    params.push(Number(Number(amountMatched).toFixed(2)));
  }
  if (fee !== null && fee !== undefined && Number.isFinite(Number(fee))) {
    sets.push('fee = ?');
    params.push(Number(Number(fee).toFixed(2)));
  }
  if (status !== null && status !== undefined && String(status).trim() !== '') {
    sets.push('status = ?');
    params.push(String(status).trim().slice(0, 32));
  }
  if (brokerMessage !== null && brokerMessage !== undefined && String(brokerMessage).trim() !== '') {
    sets.push('broker_message = ?');
    params.push(String(brokerMessage).trim().slice(0, 500));
  }
  if (syncedAt !== null && syncedAt !== undefined) {
    const dt = syncedAt instanceof Date ? syncedAt : new Date(syncedAt);
    if (!isNaN(dt.getTime())) {
      sets.push('synced_at = ?');
      params.push(getWitaDateTimeString(dt));
    }
  }
  if (rawResponse !== null && rawResponse !== undefined) {
    try {
      const serialized = typeof rawResponse === 'string' ? rawResponse : JSON.stringify(rawResponse);
      sets.push('raw_response = ?');
      params.push(serialized);
    } catch {
      // Abaikan jika gagal serialize
    }
  }

  if (sets.length === 0) {
    return { updated: false, affectedRows: 0, stockbitOrderId: targetId };
  }

  params.push(targetId);
  const sql = `UPDATE trade_orders SET ${sets.join(', ')} WHERE stockbit_order_id = ?`;
  const [result] = await dbPool.query(sql, params);

  const affectedRows = Number(result?.affectedRows || 0);
  const effectiveId =
    newStockbitOrderId !== null && newStockbitOrderId !== undefined && String(newStockbitOrderId).trim() !== ''
      ? String(newStockbitOrderId).trim()
      : targetId;

  return {
    updated: affectedRows > 0,
    affectedRows,
    stockbitOrderId: effectiveId,
  };
}

const STALE_PENDING_STATUSES = ['SUBMITTED', 'OPEN', 'PARTIAL', 'PARTIAL_MATCH', 'PARTIALLY_MATCHED', 'PENDING'];
const FUZZY_MATCH_WINDOW_MS = 5 * 60 * 1000;

function parseRawResponseSafe(rawResponse) {
  if (!rawResponse) return null;
  if (typeof rawResponse === 'object') return rawResponse;
  if (typeof rawResponse === 'string') {
    try {
      return JSON.parse(rawResponse);
    } catch {
      return null;
    }
  }
  return null;
}

function extractOrderIdsFromRawResponse(rawResponse) {
  const parsed = parseRawResponseSafe(rawResponse);
  if (!parsed || typeof parsed !== 'object') return [];
  const root = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  const ids = [];
  for (const candidate of [root.id, root.order_id, root.market_order_id, parsed.id, parsed.order_id]) {
    if (candidate !== null && candidate !== undefined && String(candidate).trim() !== '') {
      ids.push(String(candidate).trim());
    }
  }
  if (Array.isArray(root.order_ids)) {
    for (const item of root.order_ids) {
      if (item !== null && item !== undefined && String(item).trim() !== '') {
        ids.push(String(item).trim());
      }
    }
  }
  return Array.from(new Set(ids));
}

function parseTimestampMs(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw.getTime();
  const str = String(raw).trim();
  if (!str) return null;
  // Format DATETIME MySQL lokal WITA "YYYY-MM-DD HH:mm:ss" -> konversi dengan offset +08:00
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    const ms = Date.parse(`${str.replace(' ', 'T')}+08:00`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : null;
}

function numbersDiffer(a, b, epsilon = 0.005) {
  const na = a === null || a === undefined ? null : Number(a);
  const nb = b === null || b === undefined ? null : Number(b);
  if (na === null && nb === null) return false;
  if (na === null || nb === null) return true;
  if (!Number.isFinite(na) && !Number.isFinite(nb)) return false;
  return Math.abs(na - nb) > epsilon;
}

/**
 * Merencanakan operasi sinkronisasi (update, unchanged, insert, stale) antara baris lokal
 * `trade_orders` dengan daftar order hasil pembacaan `/trade/order` Stockbit.
 *
 * @param {Object} params
 * @param {Array<Object>} [params.localRows=[]]
 * @param {Array<Object>} [params.stockbitOrders=[]]
 * @param {'VIRTUAL'|'REAL'|'UNKNOWN'} [params.accountType='UNKNOWN']
 * @param {boolean} [params.importUnmatched=true]
 * @returns {{ updates: Array<Object>, unchanged: Array<Object>, inserts: Array<Object>, unmatchedStockbitOrders: Array<Object>, staleLocalOrders: Array<Object> }}
 */
export function planOrderSyncOperations({
  localRows = [],
  stockbitOrders = [],
  accountType = 'UNKNOWN',
  importUnmatched = true,
} = {}) {
  const normalizedAccount = VALID_ACCOUNT_TYPES.includes(String(accountType || '').toUpperCase())
    ? String(accountType).toUpperCase()
    : 'UNKNOWN';

  // Deduplikasi daftar order Stockbit berdasarkan id/marketOrderId
  const seenRemoteIds = new Set();
  const uniqueRemoteOrders = [];
  for (const order of Array.isArray(stockbitOrders) ? stockbitOrders : []) {
    if (!order || !order.symbol) continue;
    const remoteId = String(order.id || order.marketOrderId || '').trim();
    if (remoteId) {
      if (seenRemoteIds.has(remoteId)) continue;
      seenRemoteIds.add(remoteId);
    }
    uniqueRemoteOrders.push(order);
  }

  const rows = Array.isArray(localRows) ? localRows : [];
  const claimedLocalRowIds = new Set();
  const updates = [];
  const unchanged = [];
  const inserts = [];
  const unmatchedStockbitOrders = [];

  for (const order of uniqueRemoteOrders) {
    const remoteId = String(order.id || order.marketOrderId || '').trim();
    const remoteMarketId = String(order.marketOrderId || order.id || '').trim();
    const remoteSide = String(order.action || '').toUpperCase().trim() === 'SELL' ? 'SELL' : 'BUY';
    const remoteSymbol = String(order.symbol || '').toUpperCase().trim();
    const remoteStatus = String(order.status || 'UNKNOWN').toUpperCase().trim().slice(0, 32) || 'UNKNOWN';
    const remotePrice = Math.max(0, Math.round(Number(order.price ?? 0) || 0));
    const remotePriceAvg =
      order.priceAverage !== null && order.priceAverage !== undefined && Number.isFinite(Number(order.priceAverage))
        ? Number(Number(order.priceAverage).toFixed(3))
        : null;
    const remoteLotOrdered = Math.max(0, Math.round(Number(order.lotOrdered ?? 0) || 0));
    const remoteLotDone = Math.max(0, Math.round(Number(order.lotDone ?? 0) || 0));
    const remoteLotOpen = Math.max(0, Math.round(Number(order.lotOpen ?? 0) || 0));
    const remoteEstimated =
      order.amountInvested !== null && order.amountInvested !== undefined && Number.isFinite(Number(order.amountInvested)) && Number(order.amountInvested) > 0
        ? Number(Number(order.amountInvested).toFixed(2))
        : remotePrice * remoteLotOrdered * 100;
    const remoteMatched =
      order.amountMatched !== null && order.amountMatched !== undefined && Number.isFinite(Number(order.amountMatched))
        ? Number(Number(order.amountMatched).toFixed(2))
        : 0;
    const remoteFee =
      order.fee !== null && order.fee !== undefined && Number.isFinite(Number(order.fee))
        ? Number(Number(order.fee).toFixed(2))
        : 0;
    const remoteMsg = order.message ? String(order.message).trim().slice(0, 500) : '';
    const remoteCreatedMs = parseTimestampMs(order.time?.created || order.time?.open);

    // 1. Prioritas 1: Pencocokan exact stockbit_order_id
    let matchedRow = null;
    let matchStrategy = null;

    if (remoteId) {
      matchedRow = rows.find(
        (r) =>
          !claimedLocalRowIds.has(r.id) &&
          r.stockbit_order_id &&
          (String(r.stockbit_order_id).trim() === remoteId || String(r.stockbit_order_id).trim() === remoteMarketId)
      );
      if (matchedRow) matchStrategy = 'EXACT_ORDER_ID';
    }

    // 2. Prioritas 2: Baris lokal tanpa stockbit_order_id, tetapi raw_response memuat order_id / order_ids
    if (!matchedRow && remoteId) {
      matchedRow = rows.find((r) => {
        if (claimedLocalRowIds.has(r.id) || r.stockbit_order_id) return false;
        const embeddedIds = extractOrderIdsFromRawResponse(r.raw_response);
        return embeddedIds.includes(remoteId) || (remoteMarketId && embeddedIds.includes(remoteMarketId));
      });
      if (matchedRow) matchStrategy = 'RAW_RESPONSE_ORDER_ID';
    }

    // 3. Prioritas 3: Baris lokal tanpa stockbit_order_id dengan atribut identik dalam jendela 5 menit
    if (!matchedRow) {
      matchedRow = rows.find((r) => {
        if (claimedLocalRowIds.has(r.id) || r.stockbit_order_id) return false;
        if (String(r.side || '').toUpperCase() !== remoteSide) return false;
        if (String(r.stock_code || '').toUpperCase() !== remoteSymbol) return false;
        if (Number(r.price) !== remotePrice || Number(r.lot) !== remoteLotOrdered) return false;
        if (remoteCreatedMs !== null) {
          const localMs = parseTimestampMs(r.executed_at);
          if (localMs !== null && Math.abs(localMs - remoteCreatedMs) > FUZZY_MATCH_WINDOW_MS) {
            return false;
          }
        }
        return true;
      });
      if (matchedRow) matchStrategy = 'FUZZY_ATTRIBUTES';
    }

    if (matchedRow) {
      claimedLocalRowIds.add(matchedRow.id);
      const effectiveOrderId = remoteId || (matchedRow.stockbit_order_id ? String(matchedRow.stockbit_order_id).trim() : null);
      const effectiveMessage = remoteMsg || (matchedRow.broker_message ? String(matchedRow.broker_message).trim() : null);

      const changedFields = [];
      if ((effectiveOrderId || null) !== (matchedRow.stockbit_order_id || null)) changedFields.push('stockbit_order_id');
      if (remoteStatus !== String(matchedRow.status || '').toUpperCase().trim()) changedFields.push('status');
      if (remotePrice > 0 && remotePrice !== Number(matchedRow.price)) changedFields.push('price');
      if (remoteLotOrdered > 0 && remoteLotOrdered !== Number(matchedRow.lot)) changedFields.push('lot');
      if (remoteLotDone !== Number(matchedRow.lot_done ?? 0)) changedFields.push('lot_done');
      if (remoteLotOpen !== Number(matchedRow.lot_open ?? 0)) changedFields.push('lot_open');
      if (numbersDiffer(remotePriceAvg, matchedRow.price_average)) changedFields.push('price_average');
      if (numbersDiffer(remoteMatched, matchedRow.amount_matched ?? 0)) changedFields.push('amount_matched');
      if (numbersDiffer(remoteFee, matchedRow.fee ?? 0)) changedFields.push('fee');
      if ((effectiveMessage || null) !== (matchedRow.broker_message || null)) changedFields.push('broker_message');
      if (
        normalizedAccount !== 'UNKNOWN' &&
        String(matchedRow.account_type || 'UNKNOWN').toUpperCase() === 'UNKNOWN'
      ) {
        changedFields.push('account_type');
      }

      const nextValues = {
        localId: matchedRow.id,
        matchStrategy,
        accountType:
          String(matchedRow.account_type || 'UNKNOWN').toUpperCase() === 'UNKNOWN'
            ? normalizedAccount
            : String(matchedRow.account_type).toUpperCase(),
        stockbitOrderId: effectiveOrderId,
        side: remoteSide,
        stockCode: remoteSymbol,
        previousStatus: matchedRow.status,
        status: remoteStatus,
        price: remotePrice > 0 ? remotePrice : Number(matchedRow.price),
        priceAverage: remotePriceAvg,
        lot: remoteLotOrdered > 0 ? remoteLotOrdered : Number(matchedRow.lot),
        lotDone: remoteLotDone,
        lotOpen: remoteLotOpen,
        estimatedAmount: remoteEstimated,
        amountMatched: remoteMatched,
        fee: remoteFee,
        brokerMessage: effectiveMessage,
        changedFields,
        rawResponse: order,
      };

      if (changedFields.length > 0) {
        updates.push(nextValues);
      } else {
        unchanged.push(nextValues);
      }
      continue;
    }

    if (importUnmatched) {
      const createdDate = remoteCreatedMs !== null ? new Date(remoteCreatedMs) : new Date();
      inserts.push({
        accountType: normalizedAccount,
        side: remoteSide,
        stockCode: remoteSymbol,
        price: remotePrice,
        priceAverage: remotePriceAvg,
        lot: remoteLotOrdered,
        lotDone: remoteLotDone,
        lotOpen: remoteLotOpen,
        estimatedAmount: remoteEstimated,
        amountMatched: remoteMatched,
        fee: remoteFee,
        status: remoteStatus,
        stockbitOrderId: remoteId || null,
        brokerMessage: remoteMsg || null,
        marketSession: getMarketSession(createdDate),
        executedAt: getWitaDateTimeString(createdDate),
        rawResponse: order,
      });
    } else {
      unmatchedStockbitOrders.push(order);
    }
  }

  const staleLocalOrders = rows
    .filter(
      (r) =>
        !claimedLocalRowIds.has(r.id) &&
        STALE_PENDING_STATUSES.includes(String(r.status || '').toUpperCase().trim())
    )
    .map((r) => ({
      id: r.id,
      stockbitOrderId: r.stockbit_order_id || null,
      side: r.side,
      stockCode: r.stock_code,
      price: Number(r.price),
      lot: Number(r.lot),
      status: r.status,
      brokerMessage: r.broker_message || null,
      executedAt: r.executed_at,
    }));

  return {
    updates,
    unchanged,
    inserts,
    unmatchedStockbitOrders,
    staleLocalOrders,
  };
}

/**
 * Menjalankan rekonsiliasi transaksional antara daftar order Stockbit (`/trade/order`)
 * dengan tabel lokal MySQL `trade_orders`.
 *
 * @param {Object} params
 * @param {'VIRTUAL'|'REAL'|'UNKNOWN'} [params.accountType='UNKNOWN']
 * @param {Array<Object>} [params.stockbitOrders=[]]
 * @param {boolean} [params.importUnmatched=true]
 * @param {Date|string|null} [params.syncedAt=null]
 * @param {Object} [options={}]
 * @param {import('mysql2/promise').Pool} [options.dbPool=pool]
 * @returns {Promise<Object>}
 */
export async function reconcileOrdersWithDatabase(
  {
    accountType = 'UNKNOWN',
    stockbitOrders = [],
    importUnmatched = true,
    syncedAt = null,
  } = {},
  { dbPool = pool } = {}
) {
  const normalizedAccount = VALID_ACCOUNT_TYPES.includes(String(accountType || '').toUpperCase())
    ? String(accountType).toUpperCase()
    : 'UNKNOWN';
  const syncDate = syncedAt ? new Date(syncedAt) : new Date();
  const formattedSyncedAt = getWitaDateTimeString(syncDate);

  const connection = await dbPool.getConnection();
  try {
    await connection.beginTransaction();

    const selectSql =
      normalizedAccount === 'UNKNOWN'
        ? `SELECT id, account_type, side, stock_code, price, price_average, lot, lot_done, lot_open, estimated_amount, amount_matched, fee, status, stockbit_order_id, broker_message, raw_response, executed_at, synced_at FROM trade_orders ORDER BY id ASC`
        : `SELECT id, account_type, side, stock_code, price, price_average, lot, lot_done, lot_open, estimated_amount, amount_matched, fee, status, stockbit_order_id, broker_message, raw_response, executed_at, synced_at FROM trade_orders WHERE account_type IN (?, 'UNKNOWN') ORDER BY id ASC`;

    const selectParams = normalizedAccount === 'UNKNOWN' ? [] : [normalizedAccount];
    const [localRows] = await connection.query(selectSql, selectParams);

    const plan = planOrderSyncOperations({
      localRows,
      stockbitOrders,
      accountType: normalizedAccount,
      importUnmatched,
    });

    for (const item of plan.updates) {
      let serializedRaw = null;
      try {
        serializedRaw = JSON.stringify(item.rawResponse);
      } catch {
        serializedRaw = null;
      }

      await connection.query(
        `UPDATE trade_orders
         SET account_type = ?,
             stockbit_order_id = ?,
             status = ?,
             price = ?,
             price_average = ?,
             lot = ?,
             lot_done = ?,
             lot_open = ?,
             estimated_amount = ?,
             amount_matched = ?,
             fee = ?,
             broker_message = ?,
             raw_response = COALESCE(?, raw_response),
             synced_at = ?
         WHERE id = ?`,
        [
          item.accountType,
          item.stockbitOrderId,
          item.status,
          item.price,
          item.priceAverage,
          item.lot,
          item.lotDone,
          item.lotOpen,
          item.estimatedAmount,
          item.amountMatched,
          item.fee,
          item.brokerMessage,
          serializedRaw,
          formattedSyncedAt,
          item.localId,
        ]
      );
    }

    if (plan.unchanged.length > 0) {
      const unchangedIds = plan.unchanged.map((u) => u.localId);
      await connection.query(
        `UPDATE trade_orders SET synced_at = ? WHERE id IN (?)`,
        [formattedSyncedAt, unchangedIds]
      );
    }

    const importedOrders = [];
    for (const ins of plan.inserts) {
      let serializedRaw = null;
      try {
        serializedRaw = JSON.stringify(ins.rawResponse);
      } catch {
        serializedRaw = null;
      }

      const [insertRes] = await connection.query(
        `INSERT INTO trade_orders (
          account_type,
          side,
          stock_code,
          price,
          price_average,
          lot,
          lot_done,
          lot_open,
          estimated_amount,
          amount_matched,
          fee,
          status,
          stockbit_order_id,
          broker_message,
          market_session,
          raw_response,
          executed_at,
          synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ins.accountType,
          ins.side,
          ins.stockCode,
          ins.price,
          ins.priceAverage,
          ins.lot,
          ins.lotDone,
          ins.lotOpen,
          ins.estimatedAmount,
          ins.amountMatched,
          ins.fee,
          ins.status,
          ins.stockbitOrderId,
          ins.brokerMessage,
          ins.marketSession,
          serializedRaw,
          ins.executedAt,
          formattedSyncedAt,
        ]
      );

      importedOrders.push({
        id: insertRes?.insertId ?? null,
        stockbitOrderId: ins.stockbitOrderId,
        side: ins.side,
        stockCode: ins.stockCode,
        price: ins.price,
        lot: ins.lot,
        status: ins.status,
      });
    }

    await connection.commit();

    return {
      accountType: normalizedAccount,
      syncedAt: formattedSyncedAt,
      totalStockbitOrders: Array.isArray(stockbitOrders) ? stockbitOrders.length : 0,
      matchedCount: plan.updates.length + plan.unchanged.length,
      updatedCount: plan.updates.length,
      unchangedCount: plan.unchanged.length,
      importedCount: importedOrders.length,
      unmatchedCount: plan.unmatchedStockbitOrders.length,
      staleLocalCount: plan.staleLocalOrders.length,
      updatedOrders: plan.updates.map((u) => ({
        id: u.localId,
        stockbitOrderId: u.stockbitOrderId,
        side: u.side,
        stockCode: u.stockCode,
        previousStatus: u.previousStatus,
        status: u.status,
        matchStrategy: u.matchStrategy,
        changedFields: u.changedFields,
      })),
      importedOrders,
      unmatchedStockbitOrders: plan.unmatchedStockbitOrders,
      staleLocalOrders: plan.staleLocalOrders,
    };
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // Abaikan error rollback sekunder
    }
    throw error;
  } finally {
    connection.release();
  }
}
