import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Briefcase,
  History,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import {
  getTradeHistory,
  getTradeOrders,
  getTradePortfolio,
  switchTradeAccount,
} from '../services/api.js';
import {
  extractApiError,
  formatDateTime,
  formatInt,
  formatPercent,
} from '../utils/formatters.js';
import ErrorBanner from './ErrorBanner.jsx';
import TradeOrderForm from './TradeOrderForm.jsx';
import TradeOrdersPanel from './TradeOrdersPanel.jsx';

function getAccountBadgeClass(accountType) {
  if (accountType === 'REAL') return 'badge-up';
  if (accountType === 'VIRTUAL') return 'badge-warn';
  return 'badge-muted';
}

function getHistoryStatusClass(status) {
  const s = String(status || '').trim().toUpperCase();
  if (s === 'MATCH' || s === 'MATCHED' || s === 'DONE' || s === 'ALL MATCHED') return 'badge-up';
  if (s === 'OPEN' || s === 'PENDING' || s.startsWith('PARTIAL') || s === 'SUBMITTED') {
    return 'badge-warn';
  }
  if (s === 'REJECTED' || s === 'CANCELLED' || s === 'CANCELED') return 'badge-down';
  return 'badge-muted';
}

export default function TradingTab() {
  const [accountStatus, setAccountStatus] = useState(null);
  const [portfolio, setPortfolio] = useState(null);
  const [orders, setOrders] = useState([]);
  const [lastFetchedAt, setLastFetchedAt] = useState(null);
  const [loadingLive, setLoadingLive] = useState(true);
  const [liveError, setLiveError] = useState(null);

  const [guardAccountType, setGuardAccountType] = useState(true);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState(null);
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const [orderPreset, setOrderPreset] = useState(null);
  const [formResetKey, setFormResetKey] = useState(0);

  const [historyRows, setHistoryRows] = useState([]);
  const [historyCount, setHistoryCount] = useState(0);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [historyError, setHistoryError] = useState(null);
  const [filterStock, setFilterStock] = useState('');
  const [filterSide, setFilterSide] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  const loadLiveSnapshot = useCallback(async () => {
    setLiveError(null);
    setLoadingLive(true);
    try {
      const data = await getTradePortfolio({ includeOrders: true });
      setAccountStatus(data?.accountStatus || null);
      setPortfolio(data?.portfolio || null);
      setLastFetchedAt(data?.fetchedAt || data?.accountStatus?.checkedAt || null);
      if (Array.isArray(data?.orders)) {
        setOrders(data.orders);
      }
    } catch (err) {
      setLiveError(extractApiError(err));
    } finally {
      setLoadingLive(false);
    }
  }, []);

  const loadLocalHistory = useCallback(
    async ({ stockCode = '', side = '', status = '' } = {}) => {
      setHistoryError(null);
      setLoadingHistory(true);
      try {
        const res = await getTradeHistory({
          stockCode: stockCode.trim().toUpperCase(),
          side,
          status,
          limit: 50,
          offset: 0,
        });
        setHistoryRows(res.rows || []);
        setHistoryCount(res.count || 0);
      } catch (err) {
        setHistoryError(extractApiError(err));
      } finally {
        setLoadingHistory(false);
      }
    },
    [],
  );

  useEffect(() => {
    let active = true;

    getTradePortfolio({ includeOrders: true })
      .then((data) => {
        if (!active) return;
        setAccountStatus(data?.accountStatus || null);
        setPortfolio(data?.portfolio || null);
        setLastFetchedAt(data?.fetchedAt || data?.accountStatus?.checkedAt || null);
        if (Array.isArray(data?.orders)) {
          setOrders(data.orders);
        }
      })
      .catch((err) => {
        if (active) setLiveError(extractApiError(err));
      })
      .finally(() => {
        if (active) setLoadingLive(false);
      });

    getTradeHistory({ limit: 50, offset: 0 })
      .then((res) => {
        if (!active) return;
        setHistoryRows(res.rows || []);
        setHistoryCount(res.count || 0);
      })
      .catch((err) => {
        if (active) setHistoryError(extractApiError(err));
      })
      .finally(() => {
        if (active) setLoadingHistory(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const refreshOrdersOnly = useCallback(async () => {
    setLiveError(null);
    setLoadingLive(true);
    try {
      const data = await getTradeOrders({ sync: false });
      if (data?.accountStatus) setAccountStatus(data.accountStatus);
      if (data?.fetchedAt) setLastFetchedAt(data.fetchedAt);
      setOrders(data?.orders || []);
    } catch (err) {
      setLiveError(extractApiError(err));
    } finally {
      setLoadingLive(false);
    }
  }, []);

  const handleOrderExecuted = useCallback(
    async (result) => {
      await loadLocalHistory({
        stockCode: filterStock,
        side: filterSide,
        status: filterStatus,
      });
      if (!result?.dryRun) {
        await loadLiveSnapshot();
      }
    },
    [filterSide, filterStatus, filterStock, loadLiveSnapshot, loadLocalHistory],
  );

  const handleOrderActionCompleted = useCallback(
    async (result) => {
      if (Array.isArray(result?.orders)) {
        setOrders(result.orders);
      }
      await loadLocalHistory({
        stockCode: filterStock,
        side: filterSide,
        status: filterStatus,
      });
      if (!result?.dryRun && !result?.syncSummary) {
        await loadLiveSnapshot();
      }
    },
    [filterSide, filterStatus, filterStock, loadLiveSnapshot, loadLocalHistory],
  );

  const handleConfirmSwitchAccount = async () => {
    if (!pendingSwitchTarget) return;
    setLiveError(null);
    setSwitchingAccount(true);
    try {
      const res = await switchTradeAccount(pendingSwitchTarget);
      if (res?.accountStatus) {
        setAccountStatus(res.accountStatus);
      }
      setPendingSwitchTarget(null);
      await loadLiveSnapshot();
    } catch (err) {
      setLiveError(extractApiError(err));
    } finally {
      setSwitchingAccount(false);
    }
  };

  const handleSelectSellHolding = (holding) => {
    setOrderPreset({
      side: 'SELL',
      symbol: holding.symbol,
      holding,
      lot: holding.availableLot || 1,
      priceMode: 'LIMIT',
      autoSearch: true,
    });
    setFormResetKey((prev) => prev + 1);
  };

  const handleQuoteLoaded = useCallback((quoteRes) => {
    if (quoteRes?.accountStatus) {
      setAccountStatus(quoteRes.accountStatus);
    }
    if (quoteRes?.fetchedAt) {
      setLastFetchedAt(quoteRes.fetchedAt);
    }
  }, []);

  const handleHistoryFilterSubmit = (e) => {
    e.preventDefault();
    loadLocalHistory({
      stockCode: filterStock,
      side: filterSide,
      status: filterStatus,
    });
  };

  const currentType = accountStatus?.accountType || 'UNKNOWN';
  const expectedAccountTypeParam =
    guardAccountType && (currentType === 'VIRTUAL' || currentType === 'REAL') ? currentType : null;
  const switchTargetType = currentType === 'VIRTUAL' ? 'REAL' : 'VIRTUAL';

  const holdings = portfolio?.holdings || [];
  const unrealizedPl = Number(portfolio?.unrealizedProfitLoss ?? 0);

  return (
    <div className="tab-stack">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h1 className="panel-title">Akun &amp; Saldo Trading Stockbit</h1>
            <p className="panel-subtitle">
              Status akun dibaca apa adanya dari browser aktif tanpa berpindah akun otomatis
            </p>
          </div>

          <div className="control-row">
            <label className="checkbox-label" title="Tolak order jika tipe akun aktif berubah">
              <input
                type="checkbox"
                checked={guardAccountType}
                onChange={(e) => setGuardAccountType(e.target.checked)}
              />
              <ShieldCheck size={14} />
              <span>Kunci Tipe Akun ({currentType})</span>
            </label>

            {currentType !== 'UNKNOWN' && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setPendingSwitchTarget(switchTargetType)}
                disabled={switchingAccount || loadingLive}
              >
                <ArrowLeftRight size={14} />
                <span>Pindah ke {switchTargetType}</span>
              </button>
            )}

            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={loadLiveSnapshot}
              disabled={loadingLive || switchingAccount}
            >
              <RefreshCw size={14} className={loadingLive ? 'spin' : ''} />
              <span>Refresh Portofolio</span>
            </button>
          </div>
        </div>

        <ErrorBanner error={liveError} onDismiss={() => setLiveError(null)} />

        {pendingSwitchTarget && (
          <div className="trade-confirm-box" role="alert">
            <div className="trade-confirm-text">
              <AlertTriangle size={16} />
              <span>
                Konfirmasi eksplisit: pindah status akun Stockbit dari{' '}
                <strong>{currentType}</strong> ke <strong>{pendingSwitchTarget}</strong>?
                {pendingSwitchTarget === 'REAL' &&
                  ' (Memerlukan akun real/RDN aktif pada sesi Stockbit Anda.)'}
              </span>
            </div>
            <div className="control-row">
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleConfirmSwitchAccount}
                disabled={switchingAccount}
              >
                {switchingAccount ? <Loader2 size={14} className="spin" /> : null}
                <span>Ya, Pindah ke {pendingSwitchTarget}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setPendingSwitchTarget(null)}
                disabled={switchingAccount}
              >
                Batal
              </button>
            </div>
          </div>
        )}

        <div className="trade-summary-grid">
          <div className="trade-metric-card">
            <span className="trade-metric-label">Status Akun Aktif</span>
            <div className="trade-metric-value">
              <span className={`badge ${getAccountBadgeClass(currentType)}`}>{currentType}</span>
              <span className="muted" style={{ fontSize: 12 }}>
                {accountStatus?.label || (loadingLive ? 'Memeriksa...' : 'Belum terbaca')}
              </span>
            </div>
            <span className="trade-metric-sub muted">
              {accountStatus?.checkedAt || lastFetchedAt
                ? `Dicek: ${formatDateTime(accountStatus?.checkedAt || lastFetchedAt)}`
                : '-'}
            </span>
          </div>

          <div className="trade-metric-card">
            <span className="trade-metric-label">
              <Wallet size={13} /> Buying Power (Trading Balance)
            </span>
            <div className="trade-metric-value mono">
              Rp {formatInt(portfolio?.tradingBalance ?? accountStatus?.tradingBalance)}
            </div>
            <span className="trade-metric-sub muted mono">
              Open Order: Rp {formatInt(portfolio?.openAmount ?? accountStatus?.openAmount)}
            </span>
          </div>

          <div className="trade-metric-card">
            <span className="trade-metric-label">
              <Briefcase size={13} /> Nilai Investasi &amp; Equity
            </span>
            <div className="trade-metric-value mono">
              Rp {formatInt(portfolio?.equity ?? accountStatus?.equity)}
            </div>
            <span className="trade-metric-sub muted mono">
              Invested: Rp {formatInt(portfolio?.invested ?? accountStatus?.invested)}
            </span>
          </div>

          <div className="trade-metric-card">
            <span className="trade-metric-label">Unrealized P/L</span>
            <div
              className={`trade-metric-value mono ${
                unrealizedPl > 0 ? 'text-up' : unrealizedPl < 0 ? 'text-down' : ''
              }`}
            >
              {unrealizedPl > 0 ? '+' : ''}Rp {formatInt(unrealizedPl)}
            </div>
            <span className="trade-metric-sub muted mono">
              Gain: {formatPercent(portfolio?.gainPct)} | Emiten: {formatInt(holdings.length)}
            </span>
          </div>
        </div>
      </section>

      <div className="trade-workspace-grid">
        <TradeOrderForm
          key={formResetKey}
          accountStatus={accountStatus}
          portfolio={portfolio}
          expectedAccountType={expectedAccountTypeParam}
          initialPreset={orderPreset}
          onOrderExecuted={handleOrderExecuted}
          onQuoteLoaded={handleQuoteLoaded}
        />

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Portofolio Dimiliki (/trade/portfolio)</h2>
              <p className="panel-subtitle">
                Klik &ldquo;Jual&rdquo; pada emiten untuk mengisi form penjualan sesuai lot tersedia
              </p>
            </div>
            <span className="badge badge-muted mono">{holdings.length} Emiten</span>
          </div>

          {holdings.length === 0 ? (
            <div className="empty-state">
              <div className="empty-title">
                {loadingLive ? 'Memuat portofolio Stockbit...' : 'Belum ada kepemilikan saham'}
              </div>
              <div className="empty-desc">
                Akun reguler hanya dapat melakukan order jual untuk saham yang tercatat di daftar ini.
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Emiten</th>
                    <th className="num">Lot (Avail / Bal)</th>
                    <th className="num">Avg Price</th>
                    <th className="num">Last Price</th>
                    <th className="num">Unrealized P/L</th>
                    <th>Aksi</th>
                  </tr>
                </thead>
                <tbody>
                  {holdings.map((h) => {
                    const pl = Number(h.profitLoss ?? 0);
                    return (
                      <tr key={h.symbol}>
                        <td>
                          <div className="strong mono">{h.symbol}</div>
                          {h.name && <div className="muted">{h.name}</div>}
                        </td>
                        <td className="num mono">
                          <div>
                            {formatInt(h.availableLot)} / {formatInt(h.balanceLot)}
                          </div>
                          {Number(h.sellOpenLot) > 0 && (
                            <div className="muted">Open jual: {formatInt(h.sellOpenLot)}</div>
                          )}
                        </td>
                        <td className="num mono">Rp {formatInt(h.averagePrice)}</td>
                        <td className="num mono">Rp {formatInt(h.currentPrice)}</td>
                        <td className={`num mono ${pl > 0 ? 'text-up' : pl < 0 ? 'text-down' : ''}`}>
                          <div>
                            {pl > 0 ? '+' : ''}Rp {formatInt(pl)}
                          </div>
                          <div>{formatPercent(h.profitLossPct)}</div>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => handleSelectSellHolding(h)}
                            disabled={Number(h.availableLot) <= 0}
                            title="Isi form order JUAL untuk saham ini"
                          >
                            Jual
                          </button>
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

      <TradeOrdersPanel
        orders={orders}
        loading={loadingLive}
        expectedAccountType={expectedAccountTypeParam}
        onRefreshOrders={refreshOrdersOnly}
        onActionCompleted={handleOrderActionCompleted}
      />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <History size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
              Riwayat Order Lokal (MySQL trade_orders)
            </h2>
            <p className="panel-subtitle">
              Log order yang dikirim melalui aplikasi dan hasil sinkronisasi ({formatInt(historyCount)} total)
            </p>
          </div>

          <form onSubmit={handleHistoryFilterSubmit} className="control-row">
            <input
              type="text"
              className="text-input mono uppercase-input"
              style={{ width: 110 }}
              placeholder="Emiten"
              value={filterStock}
              onChange={(e) => setFilterStock(e.target.value.toUpperCase())}
              maxLength={10}
            />
            <select
              className="text-input"
              style={{ width: 110 }}
              value={filterSide}
              onChange={(e) => setFilterSide(e.target.value)}
            >
              <option value="">Semua Arah</option>
              <option value="BUY">BUY</option>
              <option value="SELL">SELL</option>
            </select>
            <select
              className="text-input"
              style={{ width: 135 }}
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
            >
              <option value="">Semua Status</option>
              <option value="OPEN">OPEN</option>
              <option value="MATCH">MATCH</option>
              <option value="MATCHED">MATCHED</option>
              <option value="PARTIAL">PARTIAL</option>
              <option value="CANCELLED">CANCELLED</option>
              <option value="REJECTED">REJECTED</option>
              <option value="SUBMITTED">SUBMITTED</option>
            </select>
            <button type="submit" className="btn btn-secondary btn-sm" disabled={loadingHistory}>
              {loadingHistory ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              <span>Muat Riwayat</span>
            </button>
          </form>
        </div>

        <ErrorBanner error={historyError} onDismiss={() => setHistoryError(null)} />

        {historyRows.length === 0 ? (
          <div className="empty-state">
            <div className="empty-title">
              {loadingHistory ? 'Memuat riwayat order lokal...' : 'Belum ada riwayat di trade_orders'}
            </div>
            <div className="empty-desc">
              Kirim order baru atau jalankan &ldquo;Sync ke DB Lokal&rdquo; untuk mencatat order Stockbit.
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Waktu</th>
                  <th>Akun</th>
                  <th>Emiten</th>
                  <th>Arah</th>
                  <th>Status</th>
                  <th className="num">Harga / Avg</th>
                  <th className="num">Lot (Ord / Done / Open)</th>
                  <th className="num">Nilai / Fee</th>
                  <th>Order ID &amp; Pesan</th>
                </tr>
              </thead>
              <tbody>
                {historyRows.map((row) => (
                  <tr key={row.id}>
                    <td className="mono muted">{row.id}</td>
                    <td className="mono">
                      <div>{formatDateTime(row.executed_at)}</div>
                      {row.synced_at && (
                        <div className="muted">Sync: {formatDateTime(row.synced_at)}</div>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${getAccountBadgeClass(row.account_type)}`}>
                        {row.account_type}
                      </span>
                    </td>
                    <td className="strong mono">{row.stock_code}</td>
                    <td>
                      <span
                        className={`badge ${row.side === 'BUY' ? 'badge-up' : 'badge-down'}`}
                      >
                        {row.side}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${getHistoryStatusClass(row.status)}`}>
                        {row.status}
                      </span>
                    </td>
                    <td className="num mono">
                      <div>Rp {formatInt(row.price)}</div>
                      {Number(row.price_average) > 0 && (
                        <div className="muted">Avg {formatInt(row.price_average)}</div>
                      )}
                    </td>
                    <td className="num mono">
                      {formatInt(row.lot)} / {formatInt(row.lot_done ?? 0)} /{' '}
                      {formatInt(row.lot_open ?? 0)}
                    </td>
                    <td className="num mono">
                      <div>
                        Rp{' '}
                        {formatInt(
                          Number(row.amount_matched) > 0
                            ? row.amount_matched
                            : row.estimated_amount,
                        )}
                      </div>
                      {row.fee != null && <div className="muted">Fee {formatInt(row.fee)}</div>}
                    </td>
                    <td>
                      <div className="mono">{row.stockbit_order_id || '-'}</div>
                      {row.broker_message && (
                        <div className="trade-msg-cell">{row.broker_message}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
