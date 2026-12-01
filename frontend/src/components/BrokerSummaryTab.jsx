import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, Play } from 'lucide-react';
import { captureBroksum, getSessionDetail, getSessions } from '../services/api.js';
import {
  extractApiError,
  formatCompactValue,
  formatDateOnly,
  formatDateTime,
  formatInt,
  formatPercent,
  parseSymbolsInput,
} from '../utils/formatters.js';
import ErrorBanner from './ErrorBanner.jsx';

export default function BrokerSummaryTab() {
  const [symbolsInput, setSymbolsInput] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isCapturing, setIsCapturing] = useState(false);
  const [captureResult, setCaptureResult] = useState(null);

  const [filterStock, setFilterStock] = useState('');
  const [sessions, setSessions] = useState([]);
  const [isLoadingSessions, setIsLoadingSessions] = useState(true);

  const [selectedSessionId, setSelectedSessionId] = useState(null);
  const [sessionDetail, setSessionDetail] = useState(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [viewMode, setViewMode] = useState('split'); // 'split' | 'full'

  const [error, setError] = useState(null);

  const loadSessions = useCallback(async (stockFilter = '') => {
    setIsLoadingSessions(true);
    setError(null);
    try {
      const rows = await getSessions({
        limit: 50,
        offset: 0,
        captureType: 'BROKSUM',
        stockCode: stockFilter ? stockFilter.trim().toUpperCase() : null,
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
    getSessions({ limit: 50, offset: 0, captureType: 'BROKSUM' })
      .then((rows) => {
        if (active) {
          setSessions(Array.isArray(rows) ? rows : []);
        }
      })
      .catch((err) => {
        if (active) {
          setError(extractApiError(err));
        }
      })
      .finally(() => {
        if (active) {
          setIsLoadingSessions(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSelectSession = async (sessionId) => {
    setSelectedSessionId(sessionId);
    setIsLoadingDetail(true);
    setError(null);
    try {
      const detail = await getSessionDetail(sessionId);
      setSessionDetail(detail);
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsLoadingDetail(false);
    }
  };

  const handleCaptureSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    setCaptureResult(null);
    setIsCapturing(true);
    try {
      const res = await captureBroksum({
        symbols: parseSymbolsInput(symbolsInput),
        startDate: startDate || null,
        endDate: endDate || null,
      });
      setCaptureResult(res);
      await loadSessions(filterStock);
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsCapturing(false);
    }
  };

  const handleFilterSubmit = (e) => {
    e.preventDefault();
    loadSessions(filterStock);
  };

  const brokers = useMemo(
    () => (Array.isArray(sessionDetail?.brokerSummaries) ? sessionDetail.brokerSummaries : []),
    [sessionDetail]
  );

  const topBuyers = useMemo(
    () =>
      brokers
        .filter((b) => Number(b.net_value) > 0 || (Number(b.buy_value) > 0 && Number(b.net_value) >= 0))
        .slice()
        .sort((a, b) => Number(b.net_value) - Number(a.net_value) || Number(b.buy_value) - Number(a.buy_value)),
    [brokers]
  );

  const topSellers = useMemo(
    () =>
      brokers
        .filter((b) => Number(b.net_value) < 0 || (Number(b.sell_value) > 0 && Number(b.net_value) <= 0))
        .slice()
        .sort((a, b) => Number(a.net_value) - Number(b.net_value) || Number(b.sell_value) - Number(a.sell_value)),
    [brokers]
  );

  return (
    <div className="tab-content">
      <section className="panel">
        <div className="panel-header">
          <h2>Capture Broker Summary (Harian &amp; Historis)</h2>
        </div>

        <form className="broksum-form" onSubmit={handleCaptureSubmit}>
          <div className="form-field">
            <label htmlFor="bs-symbols" className="field-label">
              Emiten (opsional, kosong = watchlist)
            </label>
            <input
              id="bs-symbols"
              type="text"
              className="text-input mono"
              placeholder="BBCA, BBRI"
              value={symbolsInput}
              onChange={(e) => setSymbolsInput(e.target.value)}
              disabled={isCapturing}
            />
          </div>

          <div className="form-field">
            <label htmlFor="bs-start-date" className="field-label">
              Start Date
            </label>
            <input
              id="bs-start-date"
              type="date"
              className="text-input mono"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              disabled={isCapturing}
            />
          </div>

          <div className="form-field">
            <label htmlFor="bs-end-date" className="field-label">
              End Date
            </label>
            <input
              id="bs-end-date"
              type="date"
              className="text-input mono"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              disabled={isCapturing}
            />
          </div>

          <div className="form-action">
            <button type="submit" className="btn btn-primary" disabled={isCapturing}>
              <Play size={14} />
              {isCapturing ? 'Menjalankan Capture...' : 'Capture Broksum'}
            </button>
          </div>
        </form>

        {captureResult && (
          <div className="result-box">
            <div className="result-summary">
              <span>
                Sukses: <strong className="mono text-up">{captureResult.successCount ?? 0}</strong>
              </span>
              <span>
                Dilewati/Libur: <strong className="mono">{captureResult.skippedCount ?? 0}</strong>
              </span>
              <span>
                Gagal: <strong className="mono text-down">{captureResult.failedCount ?? 0}</strong>
              </span>
              <span>
                Durasi: <strong className="mono">{captureResult.durationSeconds ?? 0}s</strong>
              </span>
            </div>
            {Array.isArray(captureResult.skippedList) && captureResult.skippedList.length > 0 && (
              <div className="result-detail muted">
                Tanggal dilewati:{' '}
                {captureResult.skippedList
                  .map((item) => `${item.symbol || ''} ${item.tradeDate || ''} (${item.reason || 'kosong'})`.trim())
                  .join(', ')}
              </div>
            )}
          </div>
        )}
      </section>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      <div className="split-layout">
        <section className="panel sessions-panel">
          <div className="panel-header">
            <h3>Sesi Tersimpan (BROKSUM)</h3>
            <form className="inline-filter" onSubmit={handleFilterSubmit}>
              <input
                type="text"
                className="text-input text-input-sm mono"
                placeholder="Kode..."
                value={filterStock}
                onChange={(e) => setFilterStock(e.target.value)}
              />
              <button type="submit" className="btn btn-secondary btn-sm" title="Cari">
                <Search size={13} />
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => loadSessions(filterStock)}
                disabled={isLoadingSessions}
                title="Muat Ulang"
              >
                <RefreshCw size={13} className={isLoadingSessions ? 'spin' : ''} />
              </button>
            </form>
          </div>

          {isLoadingSessions ? (
            <div className="panel-placeholder">Memuat daftar sesi...</div>
          ) : sessions.length === 0 ? (
            <div className="panel-placeholder">Belum ada sesi BROKSUM tersimpan.</div>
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
                    <span className={`mono ${Number(s.price_change_pct) > 0 ? 'text-up' : Number(s.price_change_pct) < 0 ? 'text-down' : 'muted'}`}>
                      {formatPercent(s.price_change_pct)}
                    </span>
                  </div>
                  <div className="session-item-meta">
                    <span className="mono">{formatDateTime(s.captured_at)}</span>
                    <span className="badge badge-muted mono">{s.broksum_count} broker</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="panel detail-panel">
          <div className="panel-header">
            <div>
              <h3>
                Detail Broker Summary
                {sessionDetail?.session ? ` — ${sessionDetail.session.stock_code}` : ''}
              </h3>
              {sessionDetail?.session && (
                <div className="detail-subtitle mono muted">
                  Session #{sessionDetail.session.id} ·{' '}
                  {brokers[0]?.trade_date ? `Trade Date: ${formatDateOnly(brokers[0].trade_date)} · ` : ''}
                  Captured: {formatDateTime(sessionDetail.session.captured_at)}
                </div>
              )}
            </div>

            {brokers.length > 0 && (
              <div className="segmented-control">
                <button
                  type="button"
                  className={`seg-btn ${viewMode === 'split' ? 'active' : ''}`}
                  onClick={() => setViewMode('split')}
                >
                  Top Buyers | Sellers
                </button>
                <button
                  type="button"
                  className={`seg-btn ${viewMode === 'full' ? 'active' : ''}`}
                  onClick={() => setViewMode('full')}
                >
                  Tabel Lengkap
                </button>
              </div>
            )}
          </div>

          {isLoadingDetail ? (
            <div className="panel-placeholder">Memuat detail broker summary...</div>
          ) : !sessionDetail ? (
            <div className="panel-placeholder">Pilih salah satu sesi di sebelah kiri untuk melihat detail broker summary.</div>
          ) : brokers.length === 0 ? (
            <div className="panel-placeholder">Tidak ada data broker summary pada sesi ini.</div>
          ) : viewMode === 'split' ? (
            <div className="bs-split-grid">
              <div className="table-wrap">
                <div className="subtable-title text-up">Top Buyers (Net Buy)</div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Broker</th>
                      <th>Cat</th>
                      <th className="num">B.Lot</th>
                      <th className="num">B.Val</th>
                      <th className="num">Avg B</th>
                      <th className="num">Net Lot</th>
                      <th className="num">Net Val</th>
                    </tr>
                  </thead>
                  <tbody>
                    {topBuyers.map((b, idx) => (
                      <tr key={`buy-${b.broker_code}-${idx}`}>
                        <td className="mono strong">{b.broker_code}</td>
                        <td>
                          <span className="badge badge-muted">{b.broker_category}</span>
                        </td>
                        <td className="num mono">{formatInt(b.buy_lot)}</td>
                        <td className="num mono" title={formatInt(b.buy_value)}>
                          {formatCompactValue(b.buy_value)}
                        </td>
                        <td className="num mono">{formatInt(b.avg_buy_price)}</td>
                        <td className="num mono text-up">{formatInt(b.net_lot)}</td>
                        <td className="num mono text-up" title={formatInt(b.net_value)}>
                          {formatCompactValue(b.net_value)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="table-wrap">
                <div className="subtable-title text-down">Top Sellers (Net Sell)</div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Broker</th>
                      <th>Cat</th>
                      <th className="num">S.Lot</th>
                      <th className="num">S.Val</th>
                      <th className="num">Avg S</th>
                      <th className="num">Net Lot</th>
                      <th className="num">Net Val</th>
                    </tr>
                  </thead>
                  <tbody>
                    {topSellers.map((b, idx) => (
                      <tr key={`sell-${b.broker_code}-${idx}`}>
                        <td className="mono strong">{b.broker_code}</td>
                        <td>
                          <span className="badge badge-muted">{b.broker_category}</span>
                        </td>
                        <td className="num mono">{formatInt(b.sell_lot)}</td>
                        <td className="num mono" title={formatInt(b.sell_value)}>
                          {formatCompactValue(b.sell_value)}
                        </td>
                        <td className="num mono">{formatInt(b.avg_sell_price)}</td>
                        <td className="num mono text-down">{formatInt(b.net_lot)}</td>
                        <td className="num mono text-down" title={formatInt(b.net_value)}>
                          {formatCompactValue(b.net_value)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Broker</th>
                    <th>Category</th>
                    <th className="num">Buy Lot</th>
                    <th className="num">Buy Val</th>
                    <th className="num">Avg Buy</th>
                    <th className="num">Sell Lot</th>
                    <th className="num">Sell Val</th>
                    <th className="num">Avg Sell</th>
                    <th className="num">Net Lot</th>
                    <th className="num">Net Val</th>
                  </tr>
                </thead>
                <tbody>
                  {brokers.map((b, idx) => {
                    const netVal = Number(b.net_value) || 0;
                    const netClass = netVal > 0 ? 'text-up' : netVal < 0 ? 'text-down' : '';
                    return (
                      <tr key={`full-${b.broker_code}-${idx}`}>
                        <td className="mono strong">{b.broker_code}</td>
                        <td>
                          <span className="badge badge-muted">{b.broker_category}</span>
                        </td>
                        <td className="num mono">{formatInt(b.buy_lot)}</td>
                        <td className="num mono" title={formatInt(b.buy_value)}>
                          {formatCompactValue(b.buy_value)}
                        </td>
                        <td className="num mono">{formatInt(b.avg_buy_price)}</td>
                        <td className="num mono">{formatInt(b.sell_lot)}</td>
                        <td className="num mono" title={formatInt(b.sell_value)}>
                          {formatCompactValue(b.sell_value)}
                        </td>
                        <td className="num mono">{formatInt(b.avg_sell_price)}</td>
                        <td className={`num mono ${netClass}`}>{formatInt(b.net_lot)}</td>
                        <td className={`num mono ${netClass}`} title={formatInt(b.net_value)}>
                          {formatCompactValue(b.net_value)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
