import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  Loader2,
  Send,
  ShieldAlert,
} from 'lucide-react';
import { executeBuyOrder, executeSellOrder } from '../services/api.js';
import { extractApiError, formatInt } from '../utils/formatters.js';
import ErrorBanner from './ErrorBanner.jsx';

const PRICE_MODES = [
  { id: 'LIMIT', label: 'LIMIT', hint: 'Harga manual' },
  { id: 'HAKA', label: 'HAKA', hint: 'Best Offer' },
  { id: 'HAKI', label: 'HAKI', hint: 'Best Bid' },
];

export default function TradeOrderForm({
  accountStatus,
  portfolio,
  expectedAccountType = null,
  initialPreset = null,
  onOrderExecuted,
}) {
  const holdings = useMemo(() => portfolio?.holdings ?? [], [portfolio]);
  const sellableHoldings = useMemo(
    () => holdings.filter((h) => Number(h.availableLot) > 0),
    [holdings],
  );

  const [side, setSide] = useState(initialPreset?.side || 'BUY');
  const [buySymbol, setBuySymbol] = useState(initialPreset?.side === 'BUY' ? initialPreset.symbol || '' : '');
  const [sellSymbol, setSellSymbol] = useState(
    initialPreset?.side === 'SELL'
      ? initialPreset.symbol || ''
      : sellableHoldings[0]?.symbol || '',
  );
  const [priceMode, setPriceMode] = useState(initialPreset?.priceMode || 'LIMIT');
  const [price, setPrice] = useState(
    initialPreset?.price != null && Number(initialPreset.price) > 0 ? String(initialPreset.price) : '',
  );
  const [lot, setLot] = useState(
    initialPreset?.lot != null && Number(initialPreset.lot) > 0 ? String(initialPreset.lot) : '1',
  );

  const [allowNonStandardTick, setAllowNonStandardTick] = useState(false);
  const [skipAraArbCheck, setSkipAraArbCheck] = useState(false);
  const [skipBalanceCheck, setSkipBalanceCheck] = useState(false);

  const [confirmLive, setConfirmLive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitKind, setSubmitKind] = useState(null);
  const [localError, setLocalError] = useState(null);
  const [lastResult, setLastResult] = useState(null);

  const effectiveSellSymbol = useMemo(() => {
    if (sellSymbol && sellableHoldings.some((h) => h.symbol === sellSymbol)) {
      return sellSymbol;
    }
    return sellableHoldings[0]?.symbol || '';
  }, [sellSymbol, sellableHoldings]);

  const selectedHolding = useMemo(
    () => sellableHoldings.find((h) => h.symbol === effectiveSellSymbol) || null,
    [sellableHoldings, effectiveSellSymbol],
  );

  const activeSymbol = side === 'SELL' ? effectiveSellSymbol : buySymbol.trim().toUpperCase();
  const numericLot = Number(lot);
  const numericPrice = Number(price);
  const tradingBalance = Number(portfolio?.tradingBalance ?? accountStatus?.tradingBalance ?? 0);

  const estimatedGross = useMemo(() => {
    if (!Number.isFinite(numericLot) || numericLot <= 0) return null;
    if (priceMode !== 'LIMIT' || !Number.isFinite(numericPrice) || numericPrice <= 0) return null;
    return numericPrice * numericLot * 100;
  }, [numericLot, numericPrice, priceMode]);

  const validateForm = () => {
    if (!activeSymbol) {
      return side === 'SELL'
        ? 'Tidak ada saham yang tersedia untuk dijual di portofolio.'
        : 'Kode emiten wajib diisi (misal: BBCA, AXIO).';
    }
    if (!Number.isInteger(numericLot) || numericLot <= 0) {
      return 'Jumlah lot harus berupa bilangan bulat minimal 1.';
    }
    if (side === 'SELL' && selectedHolding && numericLot > Number(selectedHolding.availableLot)) {
      return `Lot jual (${numericLot}) melebihi lot tersedia ${selectedHolding.symbol} (${selectedHolding.availableLot} lot).`;
    }
    if (priceMode === 'LIMIT' && (!Number.isFinite(numericPrice) || numericPrice <= 0)) {
      return 'Harga LIMIT wajib diisi lebih dari 0.';
    }
    return null;
  };

  const handleSideChange = (nextSide) => {
    setSide(nextSide);
    setConfirmLive(false);
    setLocalError(null);
    if (nextSide === 'SELL' && selectedHolding) {
      if (!price && selectedHolding.currentPrice) {
        setPrice(String(selectedHolding.currentPrice));
      }
    }
  };

  const handleSellSymbolChange = (nextSym) => {
    setSellSymbol(nextSym);
    setConfirmLive(false);
    setLocalError(null);
    const matched = sellableHoldings.find((h) => h.symbol === nextSym);
    if (matched) {
      if (matched.currentPrice) setPrice(String(matched.currentPrice));
      setLot(String(Math.min(Math.max(1, Number(lot) || 1), Number(matched.availableLot))));
    }
  };

  const applySellLotPercent = (ratio) => {
    if (!selectedHolding) return;
    const avail = Number(selectedHolding.availableLot) || 0;
    const computed = Math.max(1, Math.floor(avail * ratio));
    setLot(String(Math.min(avail, computed)));
    setConfirmLive(false);
  };

  const buildPayload = (dryRun) => {
    const payload = {
      symbol: activeSymbol,
      lot: numericLot,
      priceMode,
      dryRun,
      allowNonStandardTick,
      skipAraArbCheck,
    };
    if (priceMode === 'LIMIT') {
      payload.price = numericPrice;
    } else if (Number.isFinite(numericPrice) && numericPrice > 0) {
      payload.price = numericPrice;
    }
    if (side === 'BUY') {
      payload.skipBalanceCheck = skipBalanceCheck;
    }
    if (expectedAccountType) {
      payload.expectedAccountType = expectedAccountType;
    }
    return payload;
  };

  const runOrder = async (dryRun) => {
    const validationMsg = validateForm();
    if (validationMsg) {
      setLocalError(validationMsg);
      setConfirmLive(false);
      return;
    }

    setLocalError(null);
    setSubmitting(true);
    setSubmitKind(dryRun ? 'DRY_RUN' : 'LIVE');
    setConfirmLive(false);

    try {
      const payload = buildPayload(dryRun);
      const result =
        side === 'BUY' ? await executeBuyOrder(payload) : await executeSellOrder(payload);
      setLastResult(result);
      if (onOrderExecuted) {
        await onOrderExecuted(result, payload);
      }
    } catch (err) {
      setLocalError(extractApiError(err));
    } finally {
      setSubmitting(false);
      setSubmitKind(null);
    }
  };

  const handleRequestLiveConfirm = (e) => {
    e.preventDefault();
    const validationMsg = validateForm();
    if (validationMsg) {
      setLocalError(validationMsg);
      return;
    }
    setLocalError(null);
    setConfirmLive(true);
  };

  const balanceWarning =
    side === 'BUY' &&
    estimatedGross != null &&
    tradingBalance > 0 &&
    estimatedGross > tradingBalance &&
    !skipBalanceCheck;

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Form Order Saham ({side === 'BUY' ? 'Beli' : 'Jual'})</h2>
          <p className="panel-subtitle">
            {side === 'BUY'
              ? 'Eksekusi beli lewat halaman /symbol/{emiten} Stockbit'
              : 'Akun reguler: jual hanya saham dimiliki via /trade/portfolio'}
          </p>
        </div>

        <div className="segmented-control" role="group" aria-label="Arah order">
          <button
            type="button"
            className={`seg-btn ${side === 'BUY' ? 'active seg-buy' : ''}`}
            onClick={() => handleSideChange('BUY')}
            disabled={submitting}
          >
            BELI (BUY)
          </button>
          <button
            type="button"
            className={`seg-btn ${side === 'SELL' ? 'active seg-sell' : ''}`}
            onClick={() => handleSideChange('SELL')}
            disabled={submitting}
          >
            JUAL (SELL)
          </button>
        </div>
      </div>

      <ErrorBanner error={localError} onDismiss={() => setLocalError(null)} />

      <form onSubmit={handleRequestLiveConfirm} className="trade-form-stack">
        <div className="trade-form-grid">
          {side === 'BUY' ? (
            <label className="form-field">
              <span>Kode Emiten</span>
              <input
                type="text"
                className="text-input mono uppercase-input"
                placeholder="Contoh: BBCA"
                value={buySymbol}
                onChange={(e) => {
                  setBuySymbol(e.target.value.toUpperCase());
                  setConfirmLive(false);
                }}
                maxLength={10}
                disabled={submitting}
              />
            </label>
          ) : (
            <label className="form-field">
              <span>Saham Dimiliki (Portofolio)</span>
              <select
                className="text-input"
                value={effectiveSellSymbol}
                onChange={(e) => handleSellSymbolChange(e.target.value)}
                disabled={submitting || sellableHoldings.length === 0}
              >
                {sellableHoldings.length === 0 ? (
                  <option value="">Tidak ada saham tersedia untuk dijual</option>
                ) : (
                  sellableHoldings.map((h) => (
                    <option key={h.symbol} value={h.symbol}>
                      {h.symbol} — {formatInt(h.availableLot)} lot (Avg Rp {formatInt(h.averagePrice)})
                    </option>
                  ))
                )}
              </select>
            </label>
          )}

          <div className="form-field">
            <span>Mode Harga</span>
            <div className="segmented-control" role="group" aria-label="Mode harga">
              {PRICE_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`seg-btn ${priceMode === m.id ? 'active' : ''}`}
                  onClick={() => {
                    setPriceMode(m.id);
                    setConfirmLive(false);
                  }}
                  title={m.hint}
                  disabled={submitting}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <label className="form-field">
            <span>
              Harga (Rp){' '}
              {priceMode !== 'LIMIT' && (
                <span className="muted">({priceMode === 'HAKA' ? 'Auto Best Offer' : 'Auto Best Bid'})</span>
              )}
            </span>
            <input
              type="number"
              min="1"
              step="1"
              className="text-input mono"
              placeholder={priceMode === 'LIMIT' ? 'Masukkan harga' : 'Otomatis saat eksekusi'}
              value={price}
              onChange={(e) => {
                setPrice(e.target.value);
                setConfirmLive(false);
              }}
              disabled={submitting || priceMode !== 'LIMIT'}
            />
          </label>

          <label className="form-field">
            <span>
              Jumlah Lot
              {side === 'SELL' && selectedHolding ? (
                <span className="muted"> (Maks: {formatInt(selectedHolding.availableLot)})</span>
              ) : null}
            </span>
            <input
              type="number"
              min="1"
              max={side === 'SELL' && selectedHolding ? selectedHolding.availableLot : undefined}
              step="1"
              className="text-input mono"
              value={lot}
              onChange={(e) => {
                setLot(e.target.value);
                setConfirmLive(false);
              }}
              disabled={submitting || (side === 'SELL' && sellableHoldings.length === 0)}
            />
          </label>
        </div>

        {side === 'SELL' && selectedHolding && (
          <div className="control-row">
            <span className="muted">Preset Lot Jual:</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => applySellLotPercent(0.25)}
              disabled={submitting}
            >
              25%
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => applySellLotPercent(0.5)}
              disabled={submitting}
            >
              50%
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => applySellLotPercent(1)}
              disabled={submitting}
            >
              100% ({formatInt(selectedHolding.availableLot)} lot)
            </button>
          </div>
        )}

        <div className="trade-estimate-strip">
          <div>
            <span className="muted">Estimasi Nilai Order: </span>
            <strong className="mono">
              {estimatedGross != null
                ? `Rp ${formatInt(estimatedGross)}`
                : priceMode !== 'LIMIT'
                  ? `Mengikuti ${priceMode} saat eksekusi`
                  : '-'}
            </strong>
          </div>
          <div>
            <span className="muted">Buying Power: </span>
            <strong className="mono">Rp {formatInt(tradingBalance)}</strong>
          </div>
        </div>

        {balanceWarning && (
          <div className="trade-warn-box">
            <AlertTriangle size={15} />
            <span>
              Estimasi nilai beli (Rp {formatInt(estimatedGross)}) melebihi Buying Power (Rp{' '}
              {formatInt(tradingBalance)}). Backend juga memvalidasi fee beli &amp; batas lot maksimal.
            </span>
          </div>
        )}

        <div className="trade-options-row">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={allowNonStandardTick}
              onChange={(e) => setAllowNonStandardTick(e.target.checked)}
              disabled={submitting}
            />
            <span>Izinkan harga non-tick BEI</span>
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={skipAraArbCheck}
              onChange={(e) => setSkipAraArbCheck(e.target.checked)}
              disabled={submitting}
            />
            <span>Lewati cek ARA/ARB</span>
          </label>
          {side === 'BUY' && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={skipBalanceCheck}
                onChange={(e) => setSkipBalanceCheck(e.target.checked)}
                disabled={submitting}
              />
              <span>Lewati cek saldo lokal</span>
            </label>
          )}
        </div>

        <div className="control-row">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => runOrder(true)}
            disabled={submitting || (side === 'SELL' && sellableHoldings.length === 0)}
          >
            {submitting && submitKind === 'DRY_RUN' ? (
              <Loader2 size={15} className="spin" />
            ) : (
              <FlaskConical size={15} />
            )}
            <span>Simulasi (Dry Run)</span>
          </button>

          <button
            type="submit"
            className={`btn ${side === 'BUY' ? 'btn-primary' : 'btn-danger'}`}
            disabled={submitting || (side === 'SELL' && sellableHoldings.length === 0)}
          >
            {submitting && submitKind === 'LIVE' ? (
              <Loader2 size={15} className="spin" />
            ) : (
              <Send size={15} />
            )}
            <span>{side === 'BUY' ? 'Kirim Order Beli' : 'Kirim Order Jual'}</span>
          </button>
        </div>

        {confirmLive && (
          <div className="trade-confirm-box" role="alert">
            <div className="trade-confirm-text">
              <ShieldAlert size={16} />
              <span>
                Konfirmasi kirim order LIVE ke Stockbit ({accountStatus?.label || accountStatus?.accountType || 'Akun aktif'}):{' '}
                <strong>
                  {side} {activeSymbol} {formatInt(numericLot)} lot
                </strong>{' '}
                pada mode <strong>{priceMode}</strong>
                {priceMode === 'LIMIT' ? ` @ Rp ${formatInt(numericPrice)}` : ''}?
              </span>
            </div>
            <div className="control-row">
              <button
                type="button"
                className={`btn btn-sm ${side === 'BUY' ? 'btn-primary' : 'btn-danger'}`}
                onClick={() => runOrder(false)}
                disabled={submitting}
              >
                Ya, Eksekusi Live
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setConfirmLive(false)}
                disabled={submitting}
              >
                Batal
              </button>
            </div>
          </div>
        )}
      </form>

      {lastResult && (
        <div className={`result-box ${lastResult.dryRun ? '' : 'trade-result-live'}`}>
          <div className="result-box-header">
            <CheckCircle2 size={16} className={lastResult.dryRun ? 'text-warn' : 'text-up'} />
            <strong>
              {lastResult.dryRun ? 'Hasil Simulasi (Dry Run)' : 'Hasil Eksekusi Live'} —{' '}
              {lastResult.side} {lastResult.symbol}
            </strong>
            <span className={`badge ${lastResult.dryRun ? 'badge-warn' : 'badge-up'}`}>
              {lastResult.dryRun ? 'DRY RUN' : lastResult.order?.status || 'SUBMITTED'}
            </span>
          </div>

          <div className="trade-result-grid">
            {lastResult.priceResolution && (
              <div>
                <span className="muted">Resolusi Harga: </span>
                <span className="mono">
                  {lastResult.priceResolution.priceMode} @ Rp{' '}
                  {formatInt(lastResult.priceResolution.resolvedPrice)}
                </span>
                {(lastResult.priceResolution.bestBid || lastResult.priceResolution.bestOffer) && (
                  <span className="muted">
                    {' '}
                    (Bid: {formatInt(lastResult.priceResolution.bestBid)} / Offer:{' '}
                    {formatInt(lastResult.priceResolution.bestOffer)})
                  </span>
                )}
              </div>
            )}

            {lastResult.marketBounds && (
              <div>
                <span className="muted">Batas ARA / ARB: </span>
                <span className="mono">
                  ARA {formatInt(lastResult.marketBounds.ara)} / ARB{' '}
                  {formatInt(lastResult.marketBounds.arb)} (Prev {formatInt(lastResult.marketBounds.prev)})
                </span>
              </div>
            )}

            {lastResult.balanceCheck && (
              <div>
                <span className="muted">Cek Saldo: </span>
                <span className="mono">
                  Butuh Rp {formatInt(lastResult.balanceCheck.requiredAmount)} | Saldo Rp{' '}
                  {formatInt(lastResult.balanceCheck.tradingBalance)} | Maks{' '}
                  {formatInt(lastResult.balanceCheck.maxAffordableLot)} lot
                </span>
              </div>
            )}

            {lastResult.appliedForm && (
              <div>
                <span className="muted">Form Stockbit: </span>
                <span className="mono">
                  {formatInt(lastResult.appliedForm.lot)} lot @ Rp{' '}
                  {formatInt(lastResult.appliedForm.price)} = Rp{' '}
                  {formatInt(lastResult.appliedForm.estimatedAmount)}
                </span>
              </div>
            )}

            {lastResult.order && (
              <div>
                <span className="muted">Order Stockbit: </span>
                <span className="mono">
                  ID {lastResult.order.stockbitOrderId || '-'} | Status {lastResult.order.status || '-'}
                  {lastResult.order.brokerMessage ? ` — ${lastResult.order.brokerMessage}` : ''}
                </span>
              </div>
            )}

            {lastResult.dbRecord && (
              <div>
                <span className="muted">Database Lokal: </span>
                <span className="mono">Tersimpan trade_orders #{lastResult.dbRecord.id}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
