import { useCallback, useEffect, useState } from 'react';
import { Camera, Layers, RefreshCw, Search } from 'lucide-react';
import {
  captureOrderbookSnapshot,
  finalizeOrderbookStaging,
  getOrderbookSummaries,
  getSessionDetail,
  getSessions,
} from '../services/api.js';
import {
  extractApiError,
  formatDateOnly,
  formatDateTime,
  formatDecimal,
  formatInt,
  formatPercent,
  parseSymbolsInput,
} from '../utils/formatters.js';
import ErrorBanner from './ErrorBanner.jsx';
import OrderbookCard from './OrderbookCard.jsx';

export default function OrderbookHistoryTab() {
  const [stockFilter, setStockFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [summaries, setSummaries] = useState([]);
  const [isLoadingSummaries, setIsLoadingSummaries] = useState(true);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [finalizeInfo, setFinalizeInfo] = useState(null);

  const [snapshotSymbolsInput, setSnapshotSymbolsInput] = useState('');
  const [isCapturingSnapshot, setIsCapturingSnapshot] = useState(false);
  const [snapshotInfo, setSnapshotInfo] = useState(null);

  const [sessions, setSessions] = useState([]);
  const [isLoadingSessions, setIsLoadingSessions] = useState(true);
  const [selectedSessionId, setSelectedSessionId] = useState(null);
  const [sessionDetail, setSessionDetail] = useState(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);

  const [error, setError] = useState(null);

  const loadSummaries = useCallback(async ({ stockCode = '', start = '', end = '' } = {}) => {
    setIsLoadingSummaries(true);
    setError(null);
    try {
      const rows = await getOrderbookSummaries({
        stockCode: stockCode ? stockCode.trim().toUpperCase() : null,
        startDate: start || null,
        endDate: end || null,
        limit: 100,
      });
      setSummaries(Array.isArray(rows) ? rows : []);
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsLoadingSummaries(false);
    }
  }, []);

  const loadSessions = useCallback(async () => {
    setIsLoadingSessions(true);
    try {
      const rows = await getSessions({
        limit: 30,
        offset: 0,
        captureType: 'ORDERBOOK',
      });
      setSessions(Array.isArray(rows) ? rows : []);
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsLoadingSessions(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      getOrderbookSummaries({ limit: 100 }),
      getSessions({ limit: 30, offset: 0, captureType: 'ORDERBOOK' }),
    ]).then(([sumRes, sesRes]) => {
      if (!active) return;
      if (sumRes.status === 'fulfilled') {
        setSummaries(Array.isArray(sumRes.value) ? sumRes.value : []);
      } else {
        setError(extractApiError(sumRes.reason));
      }
      if (sesRes.status === 'fulfilled') {
        setSessions(Array.isArray(sesRes.value) ? sesRes.value : []);
      } else if (sumRes.status === 'fulfilled') {
        setError(extractApiError(sesRes.reason));
      }
      setIsLoadingSummaries(false);
      setIsLoadingSessions(false);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleFilterSummaries = (e) => {
    e.preventDefault();
    loadSummaries({ stockCode: stockFilter, start: startDate, end: endDate });
  };

  const handleFinalizeStaging = async () => {
    setIsFinalizing(true);
    setError(null);
    setFinalizeInfo(null);
    try {
      const res = await finalizeOrderbookStaging({ truncateAfterCommit: true });
      setFinalizeInfo(
        `Finalisasi selesai: ${res.stagingRowsProcessed ?? 0} baris staging -> ${res.summaryGroupsUpserted ?? 0} ringkasan sesi (Truncated: ${res.isTruncated ? 'Ya' : 'Tidak'}) dalam ${res.durationSeconds ?? 0}s.`
      );
      await loadSummaries({ stockCode: stockFilter, start: startDate, end: endDate });
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsFinalizing(false);
    }
  };

  const handleCaptureSnapshot = async (e) => {
    e.preventDefault();
    setIsCapturingSnapshot(true);
    setError(null);
    setSnapshotInfo(null);
    try {
      const res = await captureOrderbookSnapshot({
        symbols: parseSymbolsInput(snapshotSymbolsInput),
      });
      setSnapshotInfo(
        `Snapshot selesai: ${res.successCount ?? 0}/${res.totalProcessed ?? 0} emiten berhasil disimpan dalam ${res.durationSeconds ?? 0}s.`
      );
      if (res?.failedCount > 0 && Array.isArray(res?.failedList) && res.failedList.length > 0) {
        const details = res.failedList
          .map((f) => `${f.symbol}: ${f.error || 'Gagal'}`)
          .join(' | ');
        setError({
          isAuthError: false,
          message: `Sebagian/seluruh snapshot gagal: ${details}`,
        });
      }
      await loadSessions();
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsCapturingSnapshot(false);
    }
  };

  const handleSelectSession = async (id) => {
    setSelectedSessionId(id);
    setIsLoadingDetail(true);
    setError(null);
    try {
      const detail = await getSessionDetail(id);
      setSessionDetail(detail);
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsLoadingDetail(false);
    }
  };

  return (
    <div className="tab-content">
      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Ringkasan Sesi Orderbook (Hasil Staging / ETL)</h2>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleFinalizeStaging}
            disabled={isFinalizing}
          >
            <Layers size={14} />
            {isFinalizing ? 'Memfinalisasi...' : 'Finalize Staging Sekarang'}
          </button>
        </div>

        <form className="filter-row" onSubmit={handleFilterSummaries}>
          <div className="form-field">
            <label htmlFor="sum-stock" className="field-label">
              Kode Emiten
            </label>
            <input
              id="sum-stock"
              type="text"
              className="text-input mono"
              placeholder="Semua (mis. BBCA)"
              value={stockFilter}
              onChange={(e) => setStockFilter(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label htmlFor="sum-start" className="field-label">
              Start Date
            </label>
            <input
              id="sum-start"
              type="date"
              className="text-input mono"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label htmlFor="sum-end" className="field-label">
              End Date
            </label>
            <input
              id="sum-end"
              type="date"
              className="text-input mono"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          <div className="form-action">
            <button type="submit" className="btn btn-secondary" disabled={isLoadingSummaries}>
              <Search size={14} />
              Filter
            </button>
          </div>
        </form>

        {finalizeInfo && (
          <div className="info-banner">
            <span>{finalizeInfo}</span>
          </div>
        )}

        {isLoadingSummaries ? (
          <div className="panel-placeholder">Memuat ringkasan sesi Orderbook...</div>
        ) : summaries.length === 0 ? (
          <div className="panel-placeholder">Belum ada data ringkasan sesi Orderbook.</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Tanggal</th>
                  <th>Emiten</th>
                  <th>Sesi</th>
                  <th className="num">Open</th>
                  <th className="num">High</th>
                  <th className="num">Low</th>
                  <th className="num">Close</th>
                  <th className="num">Avg Spread</th>
                  <th className="num">Avg Bid Lot</th>
                  <th className="num">Avg Offer Lot</th>
                  <th className="num">Bid/Offer Ratio</th>
                  <th className="num">Snapshots</th>
                </tr>
              </thead>
              <tbody>
                {summaries.map((row) => (
                  <tr key={row.id || `${row.stock_code}-${row.trade_date}-${row.market_session}`}>
                    <td className="mono">{formatDateOnly(row.trade_date)}</td>
                    <td className="mono strong">{row.stock_code}</td>
                    <td>
                      <span className="badge badge-muted">{row.market_session}</span>
                    </td>
                    <td className="num mono">{formatInt(row.open_price)}</td>
                    <td className="num mono">{formatInt(row.high_price)}</td>
                    <td className="num mono">{formatInt(row.low_price)}</td>
                    <td className="num mono strong">{formatInt(row.close_price)}</td>
                    <td className="num mono">{formatDecimal(row.avg_spread, 2)}</td>
                    <td className="num mono">{formatDecimal(row.avg_total_bid_lot, 0)}</td>
                    <td className="num mono">{formatDecimal(row.avg_total_offer_lot, 0)}</td>
                    <td className="num mono">{formatDecimal(row.bid_offer_ratio, 4)}</td>
                    <td className="num mono">{formatInt(row.snapshot_count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Riwayat Snapshot Orderbook (On-Demand)</h2>
          </div>
          <form className="inline-filter" onSubmit={handleCaptureSnapshot}>
            <input
              type="text"
              className="text-input text-input-md mono"
              placeholder="Emiten opsional (mis. BBCA, TLKM)"
              value={snapshotSymbolsInput}
              onChange={(e) => setSnapshotSymbolsInput(e.target.value)}
              disabled={isCapturingSnapshot}
            />
            <button type="submit" className="btn btn-primary" disabled={isCapturingSnapshot}>
              <Camera size={14} />
              {isCapturingSnapshot ? 'Mengambil Snapshot...' : 'Capture Snapshot'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={loadSessions}
              disabled={isLoadingSessions}
              title="Muat Ulang Riwayat"
            >
              <RefreshCw size={14} className={isLoadingSessions ? 'spin' : ''} />
            </button>
          </form>
        </div>

        {snapshotInfo && (
          <div className="info-banner">
            <span>{snapshotInfo}</span>
          </div>
        )}

        <div className="split-layout">
          <div className="sessions-panel">
            {isLoadingSessions ? (
              <div className="panel-placeholder">Memuat riwayat snapshot...</div>
            ) : sessions.length === 0 ? (
              <div className="panel-placeholder">Belum ada sesi ORDERBOOK tersimpan.</div>
            ) : (
              <div className="session-list">
                {sessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`session-item ${selectedSessionId === s.id ? 'active' : ''}`}
                    onClick={() => handleSelectSession(s.id)}
                  >
                    <div className="session-item-top">
                      <span className="session-stock">{s.stock_code}</span>
                      <span className="mono">{formatInt(s.last_price)}</span>
                      <span
                        className={`mono ${
                          Number(s.price_change_pct) > 0
                            ? 'text-up'
                            : Number(s.price_change_pct) < 0
                              ? 'text-down'
                              : 'muted'
                        }`}
                      >
                        {formatPercent(s.price_change_pct)}
                      </span>
                    </div>
                    <div className="session-item-meta">
                      <span className="mono">{formatDateTime(s.captured_at)}</span>
                      <span className="badge badge-muted">{s.market_session}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="detail-panel">
            {isLoadingDetail ? (
              <div className="panel-placeholder">Memuat detail snapshot...</div>
            ) : !sessionDetail?.session ? (
              <div className="panel-placeholder">
                Klik salah satu sesi snapshot di sebelah kiri untuk melihat tabel Orderbook 10 level.
              </div>
            ) : (
              <OrderbookCard
                data={{
                  symbol: sessionDetail.session.stock_code,
                  lastPrice: sessionDetail.session.last_price,
                  priceChangePct: sessionDetail.session.price_change_pct,
                  marketSession: sessionDetail.session.market_session,
                  capturedAt: sessionDetail.session.captured_at,
                  orderbook: sessionDetail.orderbookEntries || [],
                }}
              />
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
