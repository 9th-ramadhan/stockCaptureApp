import { performance } from 'perf_hooks';
import pool from '../config/db.js';
import { getMarketSession, getWitaDateString } from '../utils/marketScheduleHelper.js';
import { isValidSqlDate } from '../utils/formatters.js';

// Re-export untuk menjaga kompatibilitas penuh ke belakang (Zero Breaking Change)
export { getMarketSession };

/**
 * Menyimpan data snapshot capture emiten (Orderbook dan/atau Broker Summary)
 * secara transaksional ke MySQL menggunakan bulk insert.
 *
 * Mendukung pemisahan capture_type:
 * - 'ORDERBOOK': Hanya menyisipkan record ke capture_sessions dan orderbook_entries.
 * - 'BROKSUM': Menghapus data broksum lama pada (stock_code, trade_date) lalu insert ke broker_summaries.
 * - 'BOTH': Menyimpan kedua entitas sekaligus.
 *
 * @param {Object} captureData
 * @param {string} captureData.stockCode - Kode saham (misal: 'BBCA')
 * @param {number|null} [captureData.lastPrice] - Harga terakhir
 * @param {number|null} [captureData.priceChangePct] - Persentase perubahan harga
 * @param {string} [captureData.tradeDate] - Tanggal transaksi (YYYY-MM-DD)
 * @param {Date|string} [captureData.capturedAt] - Timestamp pengambilan data
 * @param {'ORDERBOOK'|'BROKSUM'|'BOTH'} [captureData.captureType] - Jenis snapshot
 * @param {'SESSION_1'|'SESSION_2'|'POST_CLOSING'|'AFTER_HOURS'} [captureData.marketSession] - Sesi bursa
 * @param {Array<Object>} [captureData.orderbookList] - Array baris antrean orderbook
 * @param {Array<Object>} [captureData.broksumList] - Array baris data broker summary
 * @param {number|boolean} [captureData.isDailyFinal=1] - Flag 1 jika data broksum harian final
 * @returns {Promise<Object>} Informasi hasil penyimpanan transaksi
 */
export async function saveStockCapture({
  stockCode,
  lastPrice = null,
  priceChangePct = null,
  tradeDate = null,
  capturedAt = null,
  captureType = null,
  marketSession = null,
  orderbookList = [],
  broksumList = [],
  isDailyFinal = 1,
}) {
  const code = stockCode.toUpperCase().trim();
  const connection = await pool.getConnection();

  // Tentukan format waktu capture MySQL (YYYY-MM-DD HH:mm:ss)
  const now = capturedAt ? new Date(capturedAt) : new Date();
  const formattedCapturedAt = now.toISOString().slice(0, 19).replace('T', ' ');

  // Tentukan trade date default jika tidak ada atau tidak valid (YYYY-MM-DD)
  const fallbackTradeDate = formattedCapturedAt.slice(0, 10);
  const effectiveTradeDate = isValidSqlDate(tradeDate) ? tradeDate.trim() : fallbackTradeDate;

  // Tentukan capture_type jika tidak dispesifikasikan secara eksplisit
  const hasOb = Array.isArray(orderbookList) && orderbookList.length > 0;
  const hasBs = Array.isArray(broksumList) && broksumList.length > 0;

  let effectiveCaptureType = captureType;
  if (!effectiveCaptureType) {
    if (hasOb && !hasBs) {
      effectiveCaptureType = 'ORDERBOOK';
    } else if (!hasOb && hasBs) {
      effectiveCaptureType = 'BROKSUM';
    } else {
      effectiveCaptureType = 'BOTH';
    }
  }

  // Tentukan market_session
  const validMarketSessions = ['SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS'];
  const effectiveMarketSession = validMarketSessions.includes(marketSession)
    ? marketSession
    : getMarketSession(now);

  try {
    // Mulai transaksi database
    await connection.beginTransaction();

    // 1. Simpan ke tabel induk: capture_sessions
    const insertSessionSql = `
      INSERT INTO capture_sessions (
        stock_code,
        capture_type,
        market_session,
        last_price,
        price_change_pct,
        captured_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `;

    const [sessionResult] = await connection.query(insertSessionSql, [
      code,
      effectiveCaptureType,
      effectiveMarketSession,
      lastPrice !== null && !isNaN(lastPrice) ? Math.round(Number(lastPrice)) : null,
      priceChangePct !== null && !isNaN(priceChangePct) ? Number(priceChangePct) : null,
      formattedCapturedAt,
    ]);

    const sessionId = sessionResult.insertId;

    // 2. Bulk insert ke tabel orderbook_entries jika capture_type mendukung dan data ada
    let insertedOrderbookCount = 0;
    if (effectiveCaptureType !== 'BROKSUM' && hasOb) {
      const obSql = `
        INSERT INTO orderbook_entries (
          session_id,
          stock_code,
          level_order,
          bid_freq,
          bid_lot,
          bid_price,
          offer_price,
          offer_lot,
          offer_freq,
          captured_at
        ) VALUES ?
      `;

      const obValues = orderbookList.map((entry, index) => [
        sessionId,
        code,
        entry.level_order || index + 1,
        Number(entry.bidFreq ?? entry.bid_freq ?? 0) || 0,
        Number(entry.bidLot ?? entry.bid_lot ?? 0) || 0,
        entry.bidPrice !== null && entry.bidPrice !== undefined && !isNaN(entry.bidPrice) && Number(entry.bidPrice) > 0
          ? Math.round(Number(entry.bidPrice))
          : null,
        entry.offerPrice !== null && entry.offerPrice !== undefined && !isNaN(entry.offerPrice) && Number(entry.offerPrice) > 0
          ? Math.round(Number(entry.offerPrice))
          : null,
        Number(entry.offerLot ?? entry.offer_lot ?? 0) || 0,
        Number(entry.offerFreq ?? entry.offer_freq ?? 0) || 0,
        formattedCapturedAt,
      ]);

      await connection.query(obSql, [obValues]);
      insertedOrderbookCount = obValues.length;
    }

    // 3. Bulk insert ke tabel broker_summaries jika capture_type mendukung dan data ada
    let insertedBroksumCount = 0;
    if (effectiveCaptureType !== 'ORDERBOOK' && hasBs) {
      // Hapus data broksum lama pada stock_code dan trade_date yang sama agar data harian tidak duplikat
      await connection.query(
        'DELETE FROM broker_summaries WHERE stock_code = ? AND trade_date = ?',
        [code, effectiveTradeDate]
      );

      const bsSql = `
        INSERT INTO broker_summaries (
          session_id,
          stock_code,
          trade_date,
          broker_code,
          broker_category,
          buy_lot,
          buy_value,
          avg_buy_price,
          sell_lot,
          sell_value,
          avg_sell_price,
          is_daily_final,
          captured_at
        ) VALUES ?
      `;

      const validCategories = ['LOCAL', 'FOREIGN', 'GOVERNMENT', 'UNKNOWN'];

      const bsValues = broksumList.map((item) => {
        const rawCategory = (item.brokerCategory || item.category || 'UNKNOWN').toUpperCase();
        const category = validCategories.includes(rawCategory) ? rawCategory : 'UNKNOWN';
        const rawItemDate = item.tradeDate || item.trade_date;
        const itemTradeDate = isValidSqlDate(rawItemDate) ? rawItemDate.trim() : effectiveTradeDate;

        return [
          sessionId,
          code,
          itemTradeDate,
          (item.brokerCode || item.broker_code || '??').substring(0, 5).toUpperCase(),
          category,
          Math.max(0, Math.round(Number(item.buyLot ?? item.buy_lot ?? 0) || 0)),
          Number(item.buyValue ?? item.buy_value ?? 0) || 0,
          Number(item.avgBuyPrice ?? item.avg_buy_price ?? 0) || 0,
          Math.max(0, Math.round(Number(item.sellLot ?? item.sell_lot ?? 0) || 0)),
          Number(item.sellValue ?? item.sell_value ?? 0) || 0,
          Number(item.avgSellPrice ?? item.avg_sell_price ?? 0) || 0,
          isDailyFinal ? 1 : 0,
          formattedCapturedAt,
        ];
      });

      await connection.query(bsSql, [bsValues]);
      insertedBroksumCount = bsValues.length;
    }

    // Commit seluruh transaksi jika tidak ada error
    await connection.commit();

    return {
      success: true,
      sessionId,
      stockCode: code,
      captureType: effectiveCaptureType,
      marketSession: effectiveMarketSession,
      lastPrice,
      priceChangePct,
      tradeDate: effectiveTradeDate,
      capturedAt: formattedCapturedAt,
      orderbookCount: insertedOrderbookCount,
      broksumCount: insertedBroksumCount,
    };
  } catch (error) {
    // Batalkan seluruh perubahan jika terjadi error
    await connection.rollback();
    console.error(`❌ Gagal menyimpan transaksi capture untuk ${code}:`, error.message);
    throw error;
  } finally {
    // Selalu lepaskan koneksi kembali ke pool
    connection.release();
  }
}

// Alias untuk kompatibilitas nama
export const saveCaptureData = saveStockCapture;

/**
 * Mengambil daftar riwayat capture sessions terbaru
 * @param {Object} options
 * @param {number} [options.limit=20] - Jumlah baris maksimal
 * @param {number} [options.offset=0] - Offset pagination
 * @param {string} [options.stockCode] - Filter kode emiten tertentu
 * @param {string} [options.captureType] - Filter tipe capture ('ORDERBOOK' | 'BROKSUM' | 'BOTH')
 */
export async function getSessions({ limit = 20, offset = 0, stockCode = null, captureType = null } = {}) {
  const params = [];
  const conditions = [];

  if (stockCode) {
    conditions.push('s.stock_code = ?');
    params.push(stockCode.toUpperCase().trim());
  }

  const validCaptureTypes = ['ORDERBOOK', 'BROKSUM', 'BOTH'];
  if (captureType && validCaptureTypes.includes(String(captureType).toUpperCase().trim())) {
    conditions.push('s.capture_type = ?');
    params.push(String(captureType).toUpperCase().trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  params.push(Number(limit), Number(offset));

  const sql = `
    SELECT 
      s.id,
      s.stock_code,
      s.capture_type,
      s.market_session,
      s.last_price,
      s.price_change_pct,
      s.captured_at,
      (SELECT COUNT(*) FROM orderbook_entries ob WHERE ob.session_id = s.id) AS orderbook_count,
      (SELECT COUNT(*) FROM broker_summaries bs WHERE bs.session_id = s.id) AS broksum_count
    FROM capture_sessions s
    ${whereClause}
    ORDER BY s.captured_at DESC
    LIMIT ? OFFSET ?
  `;

  const [rows] = await pool.query(sql, params);
  return rows;
}

/**
 * Mengambil detail lengkap suatu session (termasuk orderbook dan broker summary)
 * @param {number|string} sessionId
 */
export async function getSessionDetail(sessionId) {
  const parsedId = Number(sessionId);

  // Ambil record session induk
  const [sessions] = await pool.query('SELECT * FROM capture_sessions WHERE id = ?', [parsedId]);
  if (!sessions || sessions.length === 0) {
    return null;
  }

  const session = sessions[0];

  // Ambil orderbook entries terurut level_order ASC
  const [orderbookEntries] = await pool.query(
    'SELECT * FROM orderbook_entries WHERE session_id = ? ORDER BY level_order ASC',
    [parsedId]
  );

  // Ambil broker summaries terurut net_value DESC (akumulasi terbesar ke distribusi)
  const [brokerSummaries] = await pool.query(
    'SELECT * FROM broker_summaries WHERE session_id = ? ORDER BY net_value DESC, buy_value DESC',
    [parsedId]
  );

  return {
    session,
    orderbookEntries,
    brokerSummaries,
  };
}

/**
 * Menyimpan snapshot orderbook streaming real-time langsung ke tabel staging
 * `stg_orderbook_entries` (tanpa membuat baris pada `capture_sessions`).
 * trade_date diisi tanggal lokal WITA (Asia/Makassar).
 *
 * @param {Object} payload
 * @param {string} payload.stockCode
 * @param {number|null} [payload.lastPrice]
 * @param {number|null} [payload.priceChangePct]
 * @param {string|null} [payload.tradeDate]
 * @param {Date|string|null} [payload.capturedAt]
 * @param {'SESSION_1'|'SESSION_2'|'POST_CLOSING'|'AFTER_HOURS'|null} [payload.marketSession]
 * @param {Array<Object>} [payload.orderbookList]
 * @param {Object} [options={}]
 * @param {import('mysql2/promise').Pool} [options.dbPool=pool]
 * @returns {Promise<Object>}
 */
export async function saveOrderbookToStaging(
  {
    stockCode,
    lastPrice = null,
    priceChangePct = null,
    tradeDate = null,
    capturedAt = null,
    marketSession = null,
    orderbookList = [],
  },
  { dbPool = pool } = {}
) {
  const code = String(stockCode || '').toUpperCase().trim();
  const now = capturedAt ? new Date(capturedAt) : new Date();
  const formattedCapturedAt = now.toISOString().slice(0, 19).replace('T', ' ');
  const effectiveTradeDate = isValidSqlDate(tradeDate) ? tradeDate.trim() : getWitaDateString(now);

  const validMarketSessions = ['SESSION_1', 'SESSION_2', 'POST_CLOSING', 'AFTER_HOURS'];
  const effectiveMarketSession = validMarketSessions.includes(marketSession)
    ? marketSession
    : getMarketSession(now);

  const normalizedLastPrice =
    lastPrice !== null && lastPrice !== undefined && !isNaN(lastPrice) ? Math.round(Number(lastPrice)) : null;
  const normalizedPriceChangePct =
    priceChangePct !== null && priceChangePct !== undefined && !isNaN(priceChangePct)
      ? Number(priceChangePct)
      : null;

  const hasOb = Array.isArray(orderbookList) && orderbookList.length > 0;
  if (!hasOb) {
    return {
      success: true,
      stockCode: code,
      tradeDate: effectiveTradeDate,
      marketSession: effectiveMarketSession,
      lastPrice: normalizedLastPrice,
      priceChangePct: normalizedPriceChangePct,
      insertedRows: 0,
      capturedAt: formattedCapturedAt,
    };
  }

  const sql = `
    INSERT INTO stg_orderbook_entries (
      stock_code,
      trade_date,
      market_session,
      last_price,
      price_change_pct,
      level_order,
      bid_freq,
      bid_lot,
      bid_price,
      offer_price,
      offer_lot,
      offer_freq,
      captured_at
    ) VALUES ?
  `;

  const values = orderbookList.map((entry, index) => [
    code,
    effectiveTradeDate,
    effectiveMarketSession,
    normalizedLastPrice,
    normalizedPriceChangePct,
    entry.level_order || index + 1,
    Number(entry.bidFreq ?? entry.bid_freq ?? 0) || 0,
    Number(entry.bidLot ?? entry.bid_lot ?? 0) || 0,
    entry.bidPrice !== null && entry.bidPrice !== undefined && !isNaN(entry.bidPrice) && Number(entry.bidPrice) > 0
      ? Math.round(Number(entry.bidPrice))
      : null,
    entry.offerPrice !== null && entry.offerPrice !== undefined && !isNaN(entry.offerPrice) && Number(entry.offerPrice) > 0
      ? Math.round(Number(entry.offerPrice))
      : null,
    Number(entry.offerLot ?? entry.offer_lot ?? 0) || 0,
    Number(entry.offerFreq ?? entry.offer_freq ?? 0) || 0,
    formattedCapturedAt,
  ]);

  await dbPool.query(sql, [values]);

  return {
    success: true,
    stockCode: code,
    tradeDate: effectiveTradeDate,
    marketSession: effectiveMarketSession,
    lastPrice: normalizedLastPrice,
    priceChangePct: normalizedPriceChangePct,
    insertedRows: values.length,
    capturedAt: formattedCapturedAt,
  };
}

/**
 * Mengagregasi data staging `stg_orderbook_entries` ke tabel permanen `orderbook_session_summaries`
 * secara transaksional (idempotent upsert), lalu menjalankan `TRUNCATE TABLE stg_orderbook_entries`
 * DI LUAR transaksi setelah COMMIT berhasil agar tidak memicu implicit commit.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.truncateAfterCommit=true]
 * @param {import('mysql2/promise').Pool} [options.dbPool=pool]
 * @returns {Promise<Object>}
 */
export async function finalizeOrderbookStaging({ truncateAfterCommit = true, dbPool = pool } = {}) {
  const startTime = performance.now();
  const connection = await dbPool.getConnection();
  let totalRows = 0;
  let groupCount = 0;
  let isTruncated = false;

  try {
    try {
      // Langkah 1: Jalankan agregasi & upsert di dalam transaksi
      await connection.beginTransaction();

      const [countRows] = await connection.query(
        'SELECT COUNT(*) AS totalRows, COUNT(DISTINCT stock_code, trade_date, market_session) AS groupCount FROM stg_orderbook_entries'
      );
      totalRows = Number(countRows?.[0]?.totalRows || 0);
      groupCount = Number(countRows?.[0]?.groupCount || 0);

      if (totalRows > 0) {
        const aggregateUpsertSql = `
          INSERT INTO orderbook_session_summaries (
            stock_code,
            trade_date,
            market_session,
            open_price,
            high_price,
            low_price,
            close_price,
            avg_spread,
            avg_total_bid_lot,
            avg_total_offer_lot,
            bid_offer_ratio,
            snapshot_count
          )
          SELECT
            stock_code,
            trade_date,
            market_session,
            MAX(CASE WHEN rn_asc = 1 THEN snap_last_price END) AS open_price,
            MAX(snap_last_price) AS high_price,
            MIN(snap_last_price) AS low_price,
            MAX(CASE WHEN rn_desc = 1 THEN snap_last_price END) AS close_price,
            COALESCE(ROUND(AVG(snap_spread), 2), 0.00) AS avg_spread,
            COALESCE(ROUND(AVG(snap_total_bid_lot), 2), 0.00) AS avg_total_bid_lot,
            COALESCE(ROUND(AVG(snap_total_offer_lot), 2), 0.00) AS avg_total_offer_lot,
            COALESCE(
              ROUND(
                LEAST(9999.9999, SUM(snap_total_bid_lot) / NULLIF(SUM(snap_total_offer_lot), 0)),
                4
              ),
              0.0000
            ) AS bid_offer_ratio,
            COUNT(*) AS snapshot_count
          FROM (
            SELECT
              stock_code,
              trade_date,
              market_session,
              captured_at,
              MAX(last_price) AS snap_last_price,
              AVG(
                CASE
                  WHEN level_order = 1 AND bid_price IS NOT NULL AND offer_price IS NOT NULL
                  THEN (CAST(offer_price AS SIGNED) - CAST(bid_price AS SIGNED))
                END
              ) AS snap_spread,
              SUM(bid_lot) AS snap_total_bid_lot,
              SUM(offer_lot) AS snap_total_offer_lot,
              ROW_NUMBER() OVER (
                PARTITION BY stock_code, trade_date, market_session
                ORDER BY captured_at ASC
              ) AS rn_asc,
              ROW_NUMBER() OVER (
                PARTITION BY stock_code, trade_date, market_session
                ORDER BY captured_at DESC
              ) AS rn_desc
            FROM stg_orderbook_entries
            GROUP BY stock_code, trade_date, market_session, captured_at
          ) AS per_snapshot
          GROUP BY stock_code, trade_date, market_session
          ON DUPLICATE KEY UPDATE
            open_price = VALUES(open_price),
            high_price = VALUES(high_price),
            low_price = VALUES(low_price),
            close_price = VALUES(close_price),
            avg_spread = VALUES(avg_spread),
            avg_total_bid_lot = VALUES(avg_total_bid_lot),
            avg_total_offer_lot = VALUES(avg_total_offer_lot),
            bid_offer_ratio = VALUES(bid_offer_ratio),
            snapshot_count = VALUES(snapshot_count)
        `;

        await connection.query(aggregateUpsertSql);
      }

      // Langkah 2: Commit transaksi sebelum melakukan TRUNCATE DDL
      await connection.commit();
    } catch (error) {
      try {
        await connection.rollback();
      } catch {
        // Abaikan error rollback sekunder
      }
      console.error('❌ Gagal melakukan finalisasi ETL staging Orderbook:', error.message);
      throw error;
    }

    // Langkah 3 (DI LUAR Transaksi): Jalankan TRUNCATE hanya jika commit berhasil dan diminta
    if (totalRows > 0 && truncateAfterCommit === true) {
      await connection.query('TRUNCATE TABLE stg_orderbook_entries');
      isTruncated = true;
    }
  } finally {
    connection.release();
  }

  const elapsedMs = performance.now() - startTime;
  const durationMs = Math.round(elapsedMs);
  const durationSeconds = Number((elapsedMs / 1000).toFixed(2));

  return {
    success: true,
    stagingRowsProcessed: totalRows,
    summaryGroupsUpserted: groupCount,
    isTruncated,
    durationMs,
    durationSeconds,
  };
}

/**
 * Mengambil data ringkasan sesi Orderbook dari tabel permanen `orderbook_session_summaries`.
 *
 * @param {Object} [options={}]
 * @param {string|null} [options.stockCode=null]
 * @param {string|null} [options.startDate=null]
 * @param {string|null} [options.endDate=null]
 * @param {number} [options.limit=50]
 * @param {number} [options.offset=0]
 * @param {Object} [deps={}]
 * @param {import('mysql2/promise').Pool} [deps.dbPool=pool]
 * @returns {Promise<Array<Object>>}
 */
export async function getOrderbookSummaries(
  { stockCode = null, startDate = null, endDate = null, limit = 50, offset = 0 } = {},
  { dbPool = pool } = {}
) {
  const conditions = [];
  const params = [];

  if (stockCode) {
    conditions.push('stock_code = ?');
    params.push(String(stockCode).trim().toUpperCase());
  }

  if (startDate && isValidSqlDate(startDate)) {
    conditions.push('trade_date >= ?');
    params.push(startDate.trim());
  }

  if (endDate && isValidSqlDate(endDate)) {
    conditions.push('trade_date <= ?');
    params.push(endDate.trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);
  params.push(safeLimit, safeOffset);

  const sql = `
    SELECT
      id,
      stock_code,
      trade_date,
      market_session,
      open_price,
      high_price,
      low_price,
      close_price,
      avg_spread,
      avg_total_bid_lot,
      avg_total_offer_lot,
      bid_offer_ratio,
      snapshot_count,
      created_at,
      updated_at
    FROM orderbook_session_summaries
    ${whereClause}
    ORDER BY
      trade_date DESC,
      stock_code ASC,
      FIELD(market_session, 'AFTER_HOURS', 'POST_CLOSING', 'SESSION_2', 'SESSION_1') ASC
    LIMIT ? OFFSET ?
  `;

  const [rows] = await dbPool.query(sql, params);
  return rows;
}
