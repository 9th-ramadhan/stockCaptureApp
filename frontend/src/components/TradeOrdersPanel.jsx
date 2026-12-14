import { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  Edit3,
  FlaskConical,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { amendTradeOrder, cancelTradeOrder, syncTradeOrders } from '../services/api.js';
import { extractApiError, formatDateTime, formatInt } from '../utils/formatters.js';
import ErrorBanner from './ErrorBanner.jsx';

const ACTIVE_ORDER_STATUSES = new Set(['OPEN', 'PARTIAL', 'PARTIAL_MATCH', 'PARTIAL MATCH', 'PENDING']);

function isOrderAmendable(status) {
  return ACTIVE_ORDER_STATUSES.has(String(status || '').trim().toUpperCase());
}

function getStatusBadgeClass(status) {
  const s = String(status || '').trim().toUpperCase();
  if (s === 'MATCH' || s === 'MATCHED' || s === 'DONE' || s === 'ALL MATCHED') return 'badge-up';
  if (s === 'OPEN' || s === 'PENDING' || s.startsWith('PARTIAL')) return 'badge-warn';
  if (s === 'REJECTED' || s === 'CANCELLED' || s === 'CANCELED') return 'badge-down';
  return 'badge-muted';
}

function formatOrderTime(time) {
  if (!time) return '-';
  if (typeof time === 'string') return formatDateTime(time);
  if (typeof time === 'object') {
    const raw = time.match || time.open || time.created;
    return raw ? formatDateTime(raw) : '-';
  }
  return '-';
}

function formatSafeText(value) {
  if (!value) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export default function TradeOrdersPanel({
  orders = [],
  loading = false,
  expectedAccountType = null,
  onRefreshOrders,
  onActionCompleted,
}) {
  const [importUnmatched, setImportUnmatched] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncSummary, setSyncSummary] = useState(null);
  const [panelError, setPanelError] = useState(null);
  const [lastActionResult, setLastActionResult] = useState(null);

  const [amendTarget, setAmendTarget] = useState(null);
  const [amendPriceMode, setAmendPriceMode] = useState('LIMIT');
  const [amendPrice, setAmendPrice] = useState('');
  const [amendLot, setAmendLot] = useState('');
  const [amendAllowNonTick, setAmendAllowNonTick] = useState(false);
  const [amendSkipAraArb, setAmendSkipAraArb] = useState(false);
  const [amendSkipBalance, setAmendSkipBalance] = useState(false);
  const [confirmAmendLive, setConfirmAmendLive] = useState(false);
  const [amending, setAmending] = useState(false);

  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelling, setCancelling] = useState(false);

  const handleSync = async () => {
    setPanelError(null);
    setSyncing(true);
    try {
      const res = await syncTradeOrders({
        importUnmatched,
        expectedAccountType,
      });
      setSyncSummary(res?.syncSummary || null);
      if (onActionCompleted) {
        await onActionCompleted(res);
      }
    } catch (err) {
      setPanelError(extractApiError(err));
    } finally {
      setSyncing(false);
    }
  };

  const openAmendModal = (order) => {
    setPanelError(null);
    setAmendTarget(order);
    setAmendPriceMode('LIMIT');
    setAmendPrice(order.price != null ? String(order.price) : '');
    setAmendLot(
      order.lotOpen != null && Number(order.lotOpen) > 0
        ? String(order.lotOpen)
        : order.lotOrdered != null
          ? String(order.lotOrdered)
          : '1',
    );
    setAmendAllowNonTick(false);
    setAmendSkipAraArb(false);
    setAmendSkipBalance(false);
    setConfirmAmendLive(false);
  };

  const runAmend = async (dryRun) => {
    if (!amendTarget) return;
    const lotNum = Number(amendLot);
    const priceNum = Number(amendPrice);

    if (!Number.isInteger(lotNum) || lotNum <= 0) {
      setPanelError('Lot amend harus berupa bilangan bulat minimal 1.');
      return;
    }
    if (amendPriceMode === 'LIMIT' && (!Number.isFinite(priceNum) || priceNum <= 0)) {
      setPanelError('Harga LIMIT amend harus lebih dari 0.');
      return;
    }

    setPanelError(null);
    setAmending(true);
    setConfirmAmendLive(false);

    try {
      const payload = {
        priceMode: amendPriceMode,
        lot: lotNum,
        dryRun,
        allowNonStandardTick: amendAllowNonTick,
        skipAraArbCheck: amendSkipAraArb,
      };
      if (amendPriceMode === 'LIMIT') {
        payload.price = priceNum;
      } else if (Number.isFinite(priceNum) && priceNum > 0) {
        payload.price = priceNum;
      }
      if (String(amendTarget.action || '').toUpperCase() === 'BUY') {
        payload.skipBalanceCheck = amendSkipBalance;
      }
      if (expectedAccountType) {
        payload.expectedAccountType = expectedAccountType;
      }

      const res = await amendTradeOrder(amendTarget.id, payload);
      setLastActionResult(res);
      if (!dryRun) {
        setAmendTarget(null);
      }
      if (onActionCompleted) {
        await onActionCompleted(res);
      }
    } catch (err) {
      setPanelError(extractApiError(err));
    } finally {
      setAmending(false);
    }
  };

  const runCancel = async (dryRun) => {
    if (!cancelTarget) return;
    setPanelError(null);
    setCancelling(true);
    try {
      const payload = { dryRun };
      if (expectedAccountType) {
        payload.expectedAccountType = expectedAccountType;
      }
      const res = await cancelTradeOrder(cancelTarget.id, payload);
      setLastActionResult(res);
      if (!dryRun) {
        setCancelTarget(null);
      }
      if (onActionCompleted) {
        await onActionCompleted(res);
      }
    } catch (err) {
      setPanelError(extractApiError(err));
    } finally {
      setCancelling(false);
    }
  };

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Daftar Order Stockbit (/trade/order)</h2>
          <p className="panel-subtitle">
            Kelola order aktif (Amend / Cancel) dan sinkronkan status ke MySQL lokal
          </p>
        </div>

        <div className="control-row">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={importUnmatched}
              onChange={(e) => setImportUnmatched(e.target.checked)}
              disabled={syncing || loading}
            />
            <span>Import order belum tercatat</span>
          </label>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onRefreshOrders}
            disabled={loading || syncing}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>Refresh Order</span>
          </button>

          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleSync}
            disabled={syncing || loading}
          >
            {syncing ? <Loader2 size={14} className="spin" /> : <ArrowUpDown size={14} />}
            <span>Sync ke DB Lokal</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={panelError} onDismiss={() => setPanelError(null)} />

      {syncSummary && (
        <div className="result-box">
          <div className="result-box-header">
            <CheckCircle2 size={15} className="text-up" />
            <strong>Sinkronisasi Selesai ({syncSummary.accountType})</strong>
            <span className="muted mono">{formatDateTime(syncSummary.syncedAt)}</span>
          </div>
          <div className="trade-sync-stats mono">
            <span>Stockbit: {formatInt(syncSummary.totalStockbitOrders)}</span>
            <span>Cocok: {formatInt(syncSummary.matchedCount)}</span>
            <span>Diperbarui: {formatInt(syncSummary.updatedCount)}</span>
            <span>Diimpor: {formatInt(syncSummary.importedCount)}</span>
            <span>Tidak berubah: {formatInt(syncSummary.unchangedCount)}</span>
            <span>Lokal stale: {formatInt(syncSummary.staleLocalCount)}</span>
          </div>
          {syncSummary.staleLocalOrders?.length > 0 && (
            <div className="trade-warn-box" style={{ marginTop: 8 }}>
              <AlertTriangle size={14} />
              <span>
                Order lokal masih OPEN/PENDING tetapi tidak ditemukan di halaman /trade/order:{' '}
                {syncSummary.staleLocalOrders
                  .map((s) => `#${s.id} (${s.stock_code} ${s.status})`)
                  .join(', ')}
              </span>
            </div>
          )}
        </div>
      )}

      {cancelTarget && (
        <div className="trade-confirm-box" role="alert">
          <div className="trade-confirm-text">
            <AlertTriangle size={16} />
            <span>
              Batalkan order <strong>#{cancelTarget.id}</strong> ({cancelTarget.action}{' '}
              {cancelTarget.symbol} {formatInt(cancelTarget.lotOpen ?? cancelTarget.lotOrdered)} lot @
              Rp {formatInt(cancelTarget.price)})?
            </span>
          </div>
          <div className="control-row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => runCancel(true)}
              disabled={cancelling}
            >
              {cancelling ? <Loader2 size={14} className="spin" /> : <FlaskConical size={14} />}
              <span>Simulasi Cancel</span>
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => runCancel(false)}
              disabled={cancelling}
            >
              {cancelling ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
              <span>Ya, Batalkan Order (Live)</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setCancelTarget(null)}
              disabled={cancelling}
            >
              Tutup
            </button>
          </div>
        </div>
      )}

      {orders.length === 0 ? (
        <div className="empty-state">
          <div className="empty-title">Belum ada order terbaca di /trade/order</div>
          <div className="empty-desc">
            Klik &ldquo;Refresh Order&rdquo; atau kirim order baru untuk melihat daftar order dari Stockbit.
          </div>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Order ID</th>
                <th>Emiten</th>
                <th>Arah</th>
                <th>Status</th>
                <th className="num">Harga</th>
                <th className="num">Lot (Ord / Done / Open)</th>
                <th className="num">Nilai / Fee</th>
                <th>Waktu &amp; Pesan</th>
                <th>Aksi</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => {
                const canModify = isOrderAmendable(o.status);
                return (
                  <tr key={o.id}>
                    <td className="mono">
                      <div>{o.id}</div>
                      {o.marketOrderId && <div className="muted">Mkt: {o.marketOrderId}</div>}
                    </td>
                    <td className="strong mono">{o.symbol}</td>
                    <td>
                      <span
                        className={`badge ${
                          String(o.action).toUpperCase() === 'BUY' ? 'badge-up' : 'badge-down'
                        }`}
                      >
                        {o.action}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${getStatusBadgeClass(o.status)}`}>{o.status}</span>
                    </td>
                    <td className="num mono">
                      <div>Rp {formatInt(o.price)}</div>
                      {o.priceAverage > 0 && (
                        <div className="muted">Avg {formatInt(o.priceAverage)}</div>
                      )}
                    </td>
                    <td className="num mono">
                      {formatInt(o.lotOrdered)} / {formatInt(o.lotDone)} / {formatInt(o.lotOpen)}
                    </td>
                    <td className="num mono">
                      <div>
                        Rp{' '}
                        {formatInt(
                          Number(o.amountMatched) > 0 ? o.amountMatched : o.amountInvested,
                        )}
                      </div>
                      {o.fee != null && <div className="muted">Fee {formatInt(o.fee)}</div>}
                    </td>
                    <td>
                      <div className="mono muted">{formatOrderTime(o.time)}</div>
                      {o.message && (
                        <div className="trade-msg-cell">{formatSafeText(o.message)}</div>
                      )}
                    </td>
                    <td>
                      {canModify ? (
                        <div className="control-row">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openAmendModal(o)}
                            disabled={amending || cancelling}
                            title="Amend harga/lot order"
                          >
                            <Edit3 size={13} />
                            <span>Amend</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => {
                              setPanelError(null);
                              setCancelTarget(o);
                            }}
                            disabled={amending || cancelling}
                            title="Batalkan order"
                          >
                            <Trash2 size={13} />
                            <span>Cancel</span>
                          </button>
                        </div>
                      ) : (
                        <span className="muted">-</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {lastActionResult && (
        <div className={`result-box ${lastActionResult.dryRun ? '' : 'trade-result-live'}`}>
          <div className="result-box-header">
            <CheckCircle2 size={15} className={lastActionResult.dryRun ? 'text-warn' : 'text-up'} />
            <strong>
              Hasil {lastActionResult.action || 'Aksi'} ({lastActionResult.dryRun ? 'DRY RUN' : 'LIVE'}) — Order{' '}
              {lastActionResult.orderId}
            </strong>
          </div>
          <div className="trade-result-grid mono">
            {lastActionResult.newOrderId && (
              <div>Order ID Baru: {lastActionResult.newOrderId}</div>
            )}
            {lastActionResult.priceResolution && (
              <div>
                Harga: {lastActionResult.priceResolution.priceMode} @ Rp{' '}
                {formatInt(lastActionResult.priceResolution.resolvedPrice)}
              </div>
            )}
            {lastActionResult.appliedForm && (
              <div>
                Applied Form: {formatInt(lastActionResult.appliedForm.lot)} lot @ Rp{' '}
                {formatInt(lastActionResult.appliedForm.price)}
              </div>
            )}
            {lastActionResult.amendedOrder?.brokerMessage && (
              <div>Broker: {lastActionResult.amendedOrder.brokerMessage}</div>
            )}
            {lastActionResult.cancelResult?.brokerMessage && (
              <div>Broker: {lastActionResult.cancelResult.brokerMessage}</div>
            )}
            {lastActionResult.dbUpdate && (
              <div>
                DB Update: {lastActionResult.dbUpdate.updated ? 'Tersinkron ke trade_orders' : 'Belum cocok lokal'}
              </div>
            )}
          </div>
        </div>
      )}

      {amendTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Amend Order Stockbit">
          <div className="modal-card">
            <div className="modal-header">
              <div>
                <h3 className="panel-title">
                  Amend Order #{amendTarget.id} ({amendTarget.action} {amendTarget.symbol})
                </h3>
                <p className="panel-subtitle">
                  Saat ini: {formatInt(amendTarget.lotOrdered)} lot @ Rp {formatInt(amendTarget.price)}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setAmendTarget(null)}
                disabled={amending}
              >
                <X size={15} />
              </button>
            </div>

            <div className="trade-form-stack">
              <div className="form-field">
                <span>Mode Harga Amend</span>
                <div className="segmented-control">
                  {['LIMIT', 'HAKA', 'HAKI'].map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={`seg-btn ${amendPriceMode === mode ? 'active' : ''}`}
                      onClick={() => {
                        setAmendPriceMode(mode);
                        setConfirmAmendLive(false);
                      }}
                      disabled={amending}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>

              <div className="trade-form-grid">
                <label className="form-field">
                  <span>Harga Baru (Rp)</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    className="text-input mono"
                    value={amendPrice}
                    onChange={(e) => {
                      setAmendPrice(e.target.value);
                      setConfirmAmendLive(false);
                    }}
                    disabled={amending || amendPriceMode !== 'LIMIT'}
                    placeholder={amendPriceMode === 'LIMIT' ? 'Harga baru' : `Auto ${amendPriceMode}`}
                  />
                </label>

                <label className="form-field">
                  <span>Jumlah Lot Baru</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    className="text-input mono"
                    value={amendLot}
                    onChange={(e) => {
                      setAmendLot(e.target.value);
                      setConfirmAmendLive(false);
                    }}
                    disabled={amending}
                  />
                </label>
              </div>

              <div className="trade-options-row">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={amendAllowNonTick}
                    onChange={(e) => setAmendAllowNonTick(e.target.checked)}
                    disabled={amending}
                  />
                  <span>Izinkan non-tick BEI</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={amendSkipAraArb}
                    onChange={(e) => setAmendSkipAraArb(e.target.checked)}
                    disabled={amending}
                  />
                  <span>Lewati cek ARA/ARB</span>
                </label>
                {String(amendTarget.action || '').toUpperCase() === 'BUY' && (
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={amendSkipBalance}
                      onChange={(e) => setAmendSkipBalance(e.target.checked)}
                      disabled={amending}
                    />
                    <span>Lewati cek saldo lokal</span>
                  </label>
                )}
              </div>

              {confirmAmendLive && (
                <div className="trade-confirm-box" role="alert">
                  <div className="trade-confirm-text">
                    <AlertTriangle size={15} />
                    <span>
                      Konfirmasi ubah LIVE order #{amendTarget.id} menjadi{' '}
                      <strong>{amendLot} lot</strong> ({amendPriceMode}
                      {amendPriceMode === 'LIMIT' ? ` @ Rp ${formatInt(amendPrice)}` : ''})?
                    </span>
                  </div>
                  <div className="control-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => runAmend(false)}
                      disabled={amending}
                    >
                      Ya, Kirim Amend Live
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setConfirmAmendLive(false)}
                      disabled={amending}
                    >
                      Batal
                    </button>
                  </div>
                </div>
              )}

              <div className="control-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => runAmend(true)}
                  disabled={amending}
                >
                  {amending ? <Loader2 size={14} className="spin" /> : <FlaskConical size={14} />}
                  <span>Simulasi Amend (Dry Run)</span>
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setConfirmAmendLive(true)}
                  disabled={amending}
                >
                  <Edit3 size={14} />
                  <span>Kirim Amend Live</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
