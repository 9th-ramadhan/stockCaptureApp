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
  { stockCode = null, side = null, accountType = null, limit = 50, offset = 0 } = {},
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
      lot,
      estimated_amount,
      status,
      stockbit_order_id,
      broker_message,
      market_session,
      raw_response,
      executed_at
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
    lot = null,
    estimatedAmount = null,
    status = null,
    brokerMessage = null,
    rawResponse = null,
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
  if (lot !== null && lot !== undefined && Number.isFinite(Number(lot)) && Number(lot) > 0) {
    sets.push('lot = ?');
    params.push(Math.round(Number(lot)));
  }
  if (estimatedAmount !== null && estimatedAmount !== undefined && Number.isFinite(Number(estimatedAmount))) {
    sets.push('estimated_amount = ?');
    params.push(Number(Number(estimatedAmount).toFixed(2)));
  }
  if (status !== null && status !== undefined && String(status).trim() !== '') {
    sets.push('status = ?');
    params.push(String(status).trim().slice(0, 32));
  }
  if (brokerMessage !== null && brokerMessage !== undefined && String(brokerMessage).trim() !== '') {
    sets.push('broker_message = ?');
    params.push(String(brokerMessage).trim().slice(0, 500));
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
