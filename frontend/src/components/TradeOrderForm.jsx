import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import { executeBuyOrder, executeSellOrder, getTradeSymbolQuote } from '../services/api.js';
import {
  extractApiError,
  formatDateTime,
  formatInt,
  formatPercent,
} from '../utils/formatters.js';
import {
  calculateSellBreakEven,
  computeRecommendedOrderPrice,
  DEFAULT_BUY_FEE_RATE,
  DEFAULT_SELL_FEE_RATE,
  getIdxTickSize,
  snapPriceToIdxTick,
  stepPriceByIdxTick,
} from '../utils/tradePriceHelpers.js';
import ErrorBanner from './ErrorBanner.jsx';

const PRICE_MODES = [
  { id: 'LIMIT', label: 'LIMIT', hint: 'Harga manual (fraksi BEI)' },
  { id: 'HAKA', label: 'HAKA', hint: 'Best Offer' },
  { id: 'HAKI', label: 'HAKI', hint: 'Best Bid' },
];

export default function TradeOrderForm({
  accountStatus,
  portfolio,
  expectedAccountType = null,
  initialPreset = null,
  onOrderExecuted,
  onQuoteLoaded,
}) {
  const holdings = useMemo(() => portfolio?.holdings ?? [], [portfolio]);
  const sellableHoldings = useMemo(
    () => holdings.filter((h) => Number(h.availableLot) > 0),
    [holdings],
  );

  const [side, setSide] = useState(initialPreset?.side || 'BUY');
  const [searchInput, setSearchInput] = useState(
    initialPreset?.symbol ? String(initialPreset.symbol).trim().toUpperCase() : '',
  );
  const [searching, setSearching] = useState(
    Boolean(initialPreset?.autoSearch && initialPreset?.symbol),
  );
  const [quoteData, setQuoteData] = useState(null);

  const [priceMode, setPriceMode] = useState(initialPreset?.priceMode || 'LIMIT');
  const [price, setPrice] = useState('');
  const [priceNote, setPriceNote] = useState('');
  const [priceWarning, setPriceWarning] = useState('');
  const [lot, setLot] = useState(
    initialPreset?.lot != null && Number(initialPreset.lot) > 0 ? String(initialPreset.lot) : '1',
  );

  const [allowNonStandardTick, setAllowNonStandardTick] = useState(false);
  const [skipAraArbCheck, setSkipAraArbCheck] = useState(false);
  const [skipBalanceCheck, setSkipBalanceCheck] = useState(false);
  const [allowLossSell, setAllowLossSell] = useState(false);

  const [confirmLive, setConfirmLive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitKind, setSubmitKind] = useState(null);
  const [localError, setLocalError] = useState(null);
  const [lastResult, setLastResult] = useState(null);

  useEffect(() => {
    if (!initialPreset?.autoSearch || !initialPreset?.symbol) return undefined;
    let active = true;
    const presetSym = String(initialPreset.symbol).trim().toUpperCase();
    const presetSide = initialPreset.side || 'BUY';
    const presetHolding = initialPreset.holding || null;

    getTradeSymbolQuote(presetSym)
      .then((res) => {
        if (!active) return;
        setQuoteData(res);
        setSearchInput(res.symbol || presetSym);
        const rec = computeRecommendedOrderPrice({
          side: presetSide,
          quote: res.quote,
          holding: presetSide === 'SELL' ? presetHolding : null,
        });
        setPrice(rec.price != null ? String(rec.price) : '');
        setPriceNote(rec.reason || '');
        setPriceWarning(rec.warning || '');
        setAllowLossSell(false);
        if (onQuoteLoaded) onQuoteLoaded(res);
      })
      .catch((err) => {
        if (active) setLocalError(extractApiError(err));
      })
      .finally(() => {
        if (active) setSearching(false);
      });

    return () => {
      active = false;
    };
    // Initial preset mount-only trigger (re-keyed via formResetKey in TradingTab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const normalizedInput = searchInput.trim().toUpperCase();
  const filteredSellableHoldings = useMemo(() => {
    if (!normalizedInput) return sellableHoldings;
    return sellableHoldings.filter((h) => h.symbol.includes(normalizedInput));
  }, [sellableHoldings, normalizedInput]);

  const activeHolding = useMemo(() => {
    const targetSym = quoteData?.symbol || normalizedInput;
    if (!targetSym) return null;
    return sellableHoldings.find((h) => h.symbol === targetSym) || null;
  }, [sellableHoldings, quoteData, normalizedInput]);

  const isQuoteReady = Boolean(
    quoteData &&
      quoteData.symbol === normalizedInput &&
      !searching &&
      (side === 'BUY' || (activeHolding && Number(activeHolding.availableLot) > 0)),
  );

  const quote = quoteData?.quote || null;
  const numericLot = Number(lot);
  const numericPrice = Number(price);

  const targetEffectivePrice = useMemo(() => {
    if (!quote) return Number.isFinite(numericPrice) && numericPrice > 0 ? numericPrice : null;
    if (priceMode === 'HAKA') return quote.bestOffer || numericPrice || null;
    if (priceMode === 'HAKI') return quote.bestBid || numericPrice || null;
    return Number.isFinite(numericPrice) && numericPrice > 0 ? numericPrice : null;
  }, [quote, priceMode, numericPrice]);

  const activeTickSize = useMemo(() => {
    const ref = targetEffectivePrice || quote?.lastPrice || 100;
    return getIdxTickSize(ref);
  }, [targetEffectivePrice, quote]);

  const isTickValid = useMemo(() => {
    if (priceMode !== 'LIMIT' || allowNonStandardTick) return true;
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) return false;
    const tick = getIdxTickSize(numericPrice);
    return numericPrice % tick === 0;
  }, [priceMode, allowNonStandardTick, numericPrice]);

  const araArbViolation = useMemo(() => {
    if (!quote || skipAraArbCheck || !targetEffectivePrice) return null;
    if (quote.ara && targetEffectivePrice > quote.ara) {
      return `Harga Rp ${formatInt(targetEffectivePrice)} melebihi batas ARA (Rp ${formatInt(quote.ara)}).`;
    }
    if (quote.arb && targetEffectivePrice < quote.arb) {
      return `Harga Rp ${formatInt(targetEffectivePrice)} berada di bawah batas ARB (Rp ${formatInt(quote.arb)}).`;
    }
    return null;
  }, [quote, skipAraArbCheck, targetEffectivePrice]);

  const buyFeeRate = Number(quote?.buyFeeRate ?? DEFAULT_BUY_FEE_RATE);
  const sellFeeRate = Number(quote?.sellFeeRate ?? DEFAULT_SELL_FEE_RATE);
  const tradingBalance = Number(
    quote?.tradingBalance ?? portfolio?.tradingBalance ?? accountStatus?.tradingBalance ?? 0,
  );

  const buyProjection = useMemo(() => {
    if (side !== 'BUY' || !targetEffectivePrice) return null;
    const perLotWithFee = targetEffectivePrice * 100 * (1 + buyFeeRate);
    const maxAffordableLot =
      tradingBalance > 0 && perLotWithFee > 0 ? Math.floor(tradingBalance / perLotWithFee) : 0;
    const gross =
      Number.isInteger(numericLot) && numericLot > 0 ? targetEffectivePrice * numericLot * 100 : null;
    const estimatedTotal = gross != null ? Math.ceil(gross * (1 + buyFeeRate)) : null;
    return {
      gross,
      estimatedTotal,
      maxAffordableLot,
      insufficient:
        !skipBalanceCheck &&
        estimatedTotal != null &&
        tradingBalance > 0 &&
        estimatedTotal > tradingBalance,
    };
  }, [side, targetEffectivePrice, buyFeeRate, tradingBalance, numericLot, skipBalanceCheck]);

  const sellBreakEven = useMemo(() => {
    if (side !== 'SELL' || !activeHolding?.averagePrice) return null;
    return calculateSellBreakEven(activeHolding.averagePrice, sellFeeRate);
  }, [side, activeHolding, sellFeeRate]);

  const sellProjection = useMemo(() => {
    if (side !== 'SELL' || !targetEffectivePrice) return null;
    const gross =
      Number.isInteger(numericLot) && numericLot > 0 ? targetEffectivePrice * numericLot * 100 : null;
    const netProceeds = gross != null ? Math.round(gross * (1 - sellFeeRate)) : null;
    const costBasis =
      activeHolding?.averagePrice > 0 && Number.isInteger(numericLot) && numericLot > 0
        ? Math.round(Number(activeHolding.averagePrice) * numericLot * 100)
        : null;
    const netProfit = netProceeds != null && costBasis != null ? netProceeds - costBasis : null;
    const netPct = costBasis > 0 && netProfit != null ? (netProfit / costBasis) * 100 : null;
    const belowBreakEven = Boolean(
      sellBreakEven && targetEffectivePrice < sellBreakEven.minNonLossPrice,
    );
    return {
      gross,
      netProceeds,
      costBasis,
      netProfit,
      netPct,
      belowBreakEven,
      antiLossBlocked: belowBreakEven && !allowLossSell,
    };
  }, [side, targetEffectivePrice, numericLot, sellFeeRate, activeHolding, sellBreakEven, allowLossSell]);

  const performSymbolSearch = async (rawSymbol, overrideSide = side) => {
    const cleaned = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,6}$/.test(cleaned)) {
      setLocalError('Kode emiten wajib 4-6 karakter huruf/angka yang valid (contoh: BBCA, AXIO).');
      return;
    }

    const holdingForSell =
      overrideSide === 'SELL' ? sellableHoldings.find((h) => h.symbol === cleaned) || null : null;

    if (overrideSide === 'SELL' && !holdingForSell) {
      setLocalError(
        `Saham ${cleaned} tidak tersedia di portofolio Anda. Akun reguler hanya bisa menjual saham yang sudah dimiliki.`,
      );
      return;
    }

    setLocalError(null);
    setConfirmLive(false);
    setSearching(true);
    setSearchInput(cleaned);

    try {
      const res = await getTradeSymbolQuote(cleaned);
      setQuoteData(res);
      const rec = computeRecommendedOrderPrice({
        side: overrideSide,
        quote: res.quote,
        holding: holdingForSell,
      });
      setPrice(rec.price != null ? String(rec.price) : '');
      setPriceNote(rec.reason || '');
      setPriceWarning(rec.warning || '');
      setPriceMode('LIMIT');
      setAllowLossSell(false);
      if (overrideSide === 'SELL' && holdingForSell) {
        const clampedLot = Math.min(
          Math.max(1, Number(lot) || 1),
          Number(holdingForSell.availableLot),
        );
        setLot(String(clampedLot));
      }
      if (onQuoteLoaded) {
        await onQuoteLoaded(res);
      }
    } catch (err) {
      setLocalError(extractApiError(err));
    } finally {
      setSearching(false);
    }
  };

  const handleSideChange = (nextSide) => {
    if (nextSide === side) return;
    setSide(nextSide);
    setConfirmLive(false);
    setLocalError(null);
    setAllowLossSell(false);

    if (nextSide === 'SELL') {
      const matched = quoteData?.symbol
        ? sellableHoldings.find((h) => h.symbol === quoteData.symbol)
        : null;
      if (quoteData && matched) {
        const rec = computeRecommendedOrderPrice({
          side: 'SELL',
          quote: quoteData.quote,
          holding: matched,
        });
        setPrice(rec.price != null ? String(rec.price) : '');
        setPriceNote(rec.reason || '');
        setPriceWarning(rec.warning || '');
        setLot(String(Math.min(Math.max(1, Number(lot) || 1), Number(matched.availableLot))));
      } else {
        setQuoteData(null);
        setPrice('');
        setPriceNote('');
        setPriceWarning('');
        if (sellableHoldings.length === 1) {
          setSearchInput(sellableHoldings[0].symbol);
        }
      }
    } else if (quoteData) {
      const rec = computeRecommendedOrderPrice({ side: 'BUY', quote: quoteData.quote });
      setPrice(rec.price != null ? String(rec.price) : '');
      setPriceNote(rec.reason || '');
      setPriceWarning(rec.warning || '');
    }
  };

  const applyQuickPrice = (val, note) => {
    if (!Number.isFinite(Number(val)) || Number(val) <= 0) return;
    setPriceMode('LIMIT');
    setPrice(String(Math.round(Number(val))));
    if (note) setPriceNote(note);
    setPriceWarning('');
    setConfirmLive(false);
  };

  const handleStepPrice = (deltaTicks) => {
    const base =
      (Number.isFinite(numericPrice) && numericPrice > 0 ? numericPrice : null) ||
      quote?.lastPrice ||
      quote?.bestOffer ||
      quote?.bestBid;
    if (!base) return;
    const stepped = stepPriceByIdxTick(base, deltaTicks);
    if (!stepped) return;
    setPriceMode('LIMIT');
    setPrice(String(stepped));
    setPriceNote(`Harga diubah ${deltaTicks > 0 ? '+' : ''}${deltaTicks} tick BEI.`);
    setConfirmLive(false);
  };

  const applySellLotPercent = (ratio) => {
    if (!activeHolding) return;
    const avail = Number(activeHolding.availableLot) || 0;
    const computed = Math.max(1, Math.floor(avail * ratio));
    setLot(String(Math.min(avail, computed)));
    setConfirmLive(false);
  };

  const validateBeforeSubmit = () => {
    if (!isQuoteReady || !quoteData) {
      return 'Cari kode emiten terlebih dahulu untuk mengambil dan menyinkronkan harga pasar terbaru.';
    }
    if (!Number.isInteger(numericLot) || numericLot <= 0) {
      return 'Jumlah lot harus berupa bilangan bulat minimal 1.';
    }
    if (side === 'SELL' && activeHolding && numericLot > Number(activeHolding.availableLot)) {
      return `Lot jual (${numericLot}) melebihi lot tersedia ${activeHolding.symbol} (${activeHolding.availableLot} lot).`;
    }
    if (priceMode === 'LIMIT' && (!Number.isFinite(numericPrice) || numericPrice <= 0)) {
      return 'Harga LIMIT wajib diisi lebih dari 0.';
    }
    if (!isTickValid) {
      return `Harga Rp ${formatInt(numericPrice)} belum sesuai fraksi BEI (tick ${getIdxTickSize(numericPrice)}). Gunakan tombol Sesuaikan Tick.`;
    }
    if (araArbViolation) {
      return araArbViolation;
    }
    if (side === 'BUY' && buyProjection?.insufficient) {
      return `Saldo Trading Balance (Rp ${formatInt(tradingBalance)}) tidak mencukupi. Maksimal terjangkau: ${formatInt(buyProjection.maxAffordableLot)} lot.`;
    }
    if (side === 'SELL' && sellProjection?.antiLossBlocked && sellBreakEven) {
      return `Harga jual berada di bawah titik impas BEP + fee (Rp ${formatInt(sellBreakEven.minNonLossPrice)}). Naikkan ke BEP atau centang "Izinkan jual rugi (Cut Loss)".`;
    }
    return null;
  };

  const buildPayload = (dryRun) => {
    const payload = {
      symbol: quoteData.symbol,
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
    } else {
      payload.preventLoss = !allowLossSell;
    }
    if (expectedAccountType) {
      payload.expectedAccountType = expectedAccountType;
    }
    return payload;
  };

  const runOrder = async (dryRun) => {
    const validationMsg = validateBeforeSubmit();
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
    const validationMsg = validateBeforeSubmit();
    if (validationMsg) {
      setLocalError(validationMsg);
      return;
    }
    setLocalError(null);
    setConfirmLive(true);
  };

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Form Order Saham ({side === 'BUY' ? 'Beli' : 'Jual'})</h2>
          <p className="panel-subtitle">
            1) Cari kode emiten → 2) Harga otomatis disinkronkan ke pasar{' '}
            {side === 'SELL' ? '& BEP anti-rugi' : 'valid BEI'}
          </p>
        </div>

        <div className="segmented-control" role="group" aria-label="Arah order">
          <button
            type="button"
            className={`seg-btn ${side === 'BUY' ? 'active seg-buy' : ''}`}
            onClick={() => handleSideChange('BUY')}
            disabled={submitting || searching}
          >
            BELI (BUY)
          </button>
          <button
            type="button"
            className={`seg-btn ${side === 'SELL' ? 'active seg-sell' : ''}`}
            onClick={() => handleSideChange('SELL')}
            disabled={submitting || searching}
          >
            JUAL (SELL)
          </button>
        </div>
      </div>

      <ErrorBanner error={localError} onDismiss={() => setLocalError(null)} />

      {/* Tahap 1: Cari Kode Emiten */}
      <form
        className="trade-search-box"
        onSubmit={(e) => {
          e.preventDefault();
          performSymbolSearch(searchInput, side);
        }}
      >
        <div className="trade-search-row">
          <label className="form-field trade-search-field">
            <span>
              {side === 'BUY' ? 'Cari Kode Emiten untuk Dibeli' : 'Cari Emiten Dimiliki untuk Dijual'}
            </span>
            <input
              type="text"
              className="text-input mono uppercase-input"
              placeholder={side === 'BUY' ? 'Ketik kode saham (misal: BBCA, AXIO)' : 'Pilih atau ketik emiten portofolio'}
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value.toUpperCase());
                setConfirmLive(false);
              }}
              maxLength={6}
              disabled={searching || submitting}
            />
          </label>

          <button
            type="submit"
            className="btn btn-primary"
            disabled={searching || submitting || !normalizedInput}
          >
            {searching ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
            <span>{searching ? 'Mengambil Harga...' : 'Cari Harga Pasar'}</span>
          </button>
        </div>

        {side === 'SELL' && (
          <div className="trade-holding-chips">
            <span className="muted" style={{ fontSize: 11 }}>
              Saham dimiliki:
            </span>
            {sellableHoldings.length === 0 ? (
              <span className="muted" style={{ fontSize: 11 }}>
                Tidak ada saham tersedia untuk dijual di portofolio.
              </span>
            ) : filteredSellableHoldings.length === 0 ? (
              <span className="text-down" style={{ fontSize: 11 }}>
                &ldquo;{normalizedInput}&rdquo; tidak ditemukan di portofolio dimiliki.
              </span>
            ) : (
              filteredSellableHoldings.map((h) => (
                <button
                  key={h.symbol}
                  type="button"
                  className={`trade-chip ${quoteData?.symbol === h.symbol ? 'active' : ''}`}
                  onClick={() => performSymbolSearch(h.symbol, 'SELL')}
                  disabled={searching || submitting}
                >
                  <span className="mono strong">{h.symbol}</span>
                  <span className="muted">({formatInt(h.availableLot)} lot)</span>
                </button>
              ))
            )}
          </div>
        )}
      </form>

      {/* Tahap 2: Quote Pasar + Form Eksekusi */}
      {!isQuoteReady ? (
        <div className="empty-state" style={{ marginTop: 12 }}>
          <div className="empty-title">
            {searching
              ? `Mengambil harga pasar live untuk ${normalizedInput}...`
              : quoteData && quoteData.symbol !== normalizedInput
                ? `Kode emiten berubah ke "${normalizedInput || '-'}"`
                : 'Belum ada emiten yang dipilih'}
          </div>
          <div className="empty-desc">
            {searching
              ? 'Membaca harga terakhir, Best Bid/Offer, batas ARA/ARB, dan saldo dari Stockbit.'
              : 'Masukkan kode emiten lalu klik "Cari Harga Pasar" agar harga otomatis disinkronkan sebelum order.'}
          </div>
        </div>
      ) : (
        <form onSubmit={handleRequestLiveConfirm} className="trade-form-stack" style={{ marginTop: 12 }}>
          {/* Kartu Ringkasan Quote Live */}
          <div className="trade-quote-card">
            <div className="trade-quote-header">
              <div>
                <span className="strong mono" style={{ fontSize: 15 }}>
                  {quoteData.symbol}
                </span>
                {quoteData.companyName && (
                  <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
                    {quoteData.companyName}
                  </span>
                )}
                <div className="muted" style={{ fontSize: 11 }}>
                  Sesi: {quoteData.marketSession || '-'} | Update:{' '}
                  {formatDateTime(quoteData.fetchedAt)}
                </div>
              </div>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => performSymbolSearch(quoteData.symbol, side)}
                disabled={searching || submitting}
                title="Ambil ulang harga pasar live"
              >
                <RefreshCw size={13} className={searching ? 'spin' : ''} />
                <span>Refresh Harga</span>
              </button>
            </div>

            <div className="trade-quote-metrics mono">
              <div>
                <span className="muted">Last: </span>
                <strong>Rp {formatInt(quote.lastPrice)}</strong>
                {quote.priceChangePct != null && (
                  <span
                    className={
                      quote.priceChangePct > 0
                        ? 'text-up'
                        : quote.priceChangePct < 0
                          ? 'text-down'
                          : 'muted'
                    }
                    style={{ marginLeft: 4 }}
                  >
                    ({formatPercent(quote.priceChangePct)})
                  </span>
                )}
              </div>
              <div>
                <span className="muted">Prev: </span>
                <span>Rp {formatInt(quote.previousPrice)}</span>
              </div>
              <div>
                <span className="muted">Best Bid: </span>
                <span className="text-up strong">Rp {formatInt(quote.bestBid)}</span>
              </div>
              <div>
                <span className="muted">Best Offer: </span>
                <span className="text-down strong">Rp {formatInt(quote.bestOffer)}</span>
              </div>
              <div>
                <span className="muted">ARB – ARA: </span>
                <span>
                  {formatInt(quote.arb)} – {formatInt(quote.ara)}
                </span>
              </div>
              <div>
                <span className="muted">Tick: </span>
                <span>Rp {formatInt(activeTickSize)}</span>
              </div>
            </div>

            <div className="trade-quick-prices">
              <span className="muted" style={{ fontSize: 11 }}>
                Isi Cepat:
              </span>
              {quote.bestBid > 0 && (
                <button
                  type="button"
                  className="trade-chip"
                  onClick={() =>
                    applyQuickPrice(
                      snapPriceToIdxTick(quote.bestBid, 'nearest'),
                      'Diisi dari Best Bid pasar.',
                    )
                  }
                  disabled={submitting}
                >
                  Bid Rp {formatInt(quote.bestBid)}
                </button>
              )}
              {quote.lastPrice > 0 && (
                <button
                  type="button"
                  className="trade-chip"
                  onClick={() =>
                    applyQuickPrice(
                      snapPriceToIdxTick(quote.lastPrice, 'nearest'),
                      'Diisi dari harga Last pasar.',
                    )
                  }
                  disabled={submitting}
                >
                  Last Rp {formatInt(quote.lastPrice)}
                </button>
              )}
              {quote.bestOffer > 0 && (
                <button
                  type="button"
                  className="trade-chip"
                  onClick={() =>
                    applyQuickPrice(
                      snapPriceToIdxTick(quote.bestOffer, 'nearest'),
                      'Diisi dari Best Offer pasar.',
                    )
                  }
                  disabled={submitting}
                >
                  Offer Rp {formatInt(quote.bestOffer)}
                </button>
              )}
              {side === 'SELL' && sellBreakEven && (
                <button
                  type="button"
                  className="trade-chip trade-chip-bep"
                  onClick={() =>
                    applyQuickPrice(
                      sellBreakEven.minNonLossPrice,
                      `Diisi ke harga minimum impas BEP + fee jual (Rp ${formatInt(sellBreakEven.minNonLossPrice)}).`,
                    )
                  }
                  disabled={submitting}
                >
                  BEP Min Rp {formatInt(sellBreakEven.minNonLossPrice)}
                </button>
              )}
            </div>
          </div>

          {side === 'SELL' && activeHolding && (
            <div className="trade-bep-summary">
              <div>
                <span className="muted">Avg Beli: </span>
                <strong className="mono">Rp {formatInt(activeHolding.averagePrice)}</strong>
              </div>
              <div>
                <span className="muted">BEP Min (+Fee {(sellFeeRate * 100).toFixed(2)}%): </span>
                <strong className="mono text-up">
                  Rp {formatInt(sellBreakEven?.minNonLossPrice)}
                </strong>
              </div>
              {sellProjection?.netProfit != null && (
                <div>
                  <span className="muted">Proyeksi P/L Bersih: </span>
                  <strong
                    className={`mono ${
                      sellProjection.netProfit > 0
                        ? 'text-up'
                        : sellProjection.netProfit < 0
                          ? 'text-down'
                          : ''
                    }`}
                  >
                    {sellProjection.netProfit > 0 ? '+' : ''}Rp{' '}
                    {formatInt(sellProjection.netProfit)} ({formatPercent(sellProjection.netPct)})
                  </strong>
                </div>
              )}
            </div>
          )}

          {priceNote && (
            <div className="trade-auto-note">
              <TrendingUp size={14} />
              <span>{priceNote}</span>
            </div>
          )}

          {priceWarning && (
            <div className="trade-warn-box">
              <AlertTriangle size={15} />
              <span>{priceWarning}</span>
            </div>
          )}

          <div className="trade-form-grid">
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

            <div className="form-field">
              <span>
                Harga Order (Rp){' '}
                {priceMode !== 'LIMIT' && (
                  <span className="muted">
                    ({priceMode === 'HAKA' ? `Offer ${formatInt(quote.bestOffer)}` : `Bid ${formatInt(quote.bestBid)}`})
                  </span>
                )}
              </span>
              <div className="trade-price-stepper">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleStepPrice(-1)}
                  disabled={submitting || priceMode !== 'LIMIT'}
                  title="Turunkan 1 tick BEI"
                >
                  <Minus size={13} />
                </button>
                <input
                  type="number"
                  min="1"
                  step={activeTickSize}
                  className="text-input mono"
                  placeholder={priceMode === 'LIMIT' ? 'Harga order' : `Auto ${priceMode}`}
                  value={price}
                  onChange={(e) => {
                    setPrice(e.target.value);
                    setPriceNote('');
                    setConfirmLive(false);
                  }}
                  disabled={submitting || priceMode !== 'LIMIT'}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleStepPrice(1)}
                  disabled={submitting || priceMode !== 'LIMIT'}
                  title="Naikkan 1 tick BEI"
                >
                  <Plus size={13} />
                </button>
              </div>
            </div>

            <label className="form-field">
              <span>
                Jumlah Lot
                {side === 'SELL' && activeHolding ? (
                  <span className="muted"> (Maks: {formatInt(activeHolding.availableLot)})</span>
                ) : side === 'BUY' && buyProjection?.maxAffordableLot > 0 ? (
                  <span className="muted">
                    {' '}
                    (Maks saldo: {formatInt(buyProjection.maxAffordableLot)})
                  </span>
                ) : null}
              </span>
              <input
                type="number"
                min="1"
                max={side === 'SELL' && activeHolding ? activeHolding.availableLot : undefined}
                step="1"
                className="text-input mono"
                value={lot}
                onChange={(e) => {
                  setLot(e.target.value);
                  setConfirmLive(false);
                }}
                disabled={submitting}
              />
            </label>

            <div className="form-field">
              <span>Ringkasan Nilai</span>
              <div className="trade-estimate-strip" style={{ marginTop: 0 }}>
                <div>
                  <span className="muted">{side === 'BUY' ? 'Est. Total (+Fee): ' : 'Est. Bersih: '}</span>
                  <strong className="mono">
                    {side === 'BUY'
                      ? buyProjection?.estimatedTotal != null
                        ? `Rp ${formatInt(buyProjection.estimatedTotal)}`
                        : '-'
                      : sellProjection?.netProceeds != null
                        ? `Rp ${formatInt(sellProjection.netProceeds)}`
                        : '-'}
                  </strong>
                </div>
                <div>
                  <span className="muted">Saldo: </span>
                  <strong className="mono">Rp {formatInt(tradingBalance)}</strong>
                </div>
              </div>
            </div>
          </div>

          {side === 'SELL' && activeHolding && (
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
                100% ({formatInt(activeHolding.availableLot)} lot)
              </button>
            </div>
          )}

          {!isTickValid && (
            <div className="trade-warn-box">
              <AlertTriangle size={15} />
              <span>
                Harga Rp {formatInt(numericPrice)} belum sesuai fraksi BEI (tick Rp{' '}
                {formatInt(getIdxTickSize(numericPrice))}).
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  applyQuickPrice(
                    snapPriceToIdxTick(numericPrice, side === 'SELL' ? 'ceil' : 'nearest'),
                    'Harga disesuaikan otomatis ke fraksi tick BEI.',
                  )
                }
              >
                Sesuaikan Tick (Rp{' '}
                {formatInt(snapPriceToIdxTick(numericPrice, side === 'SELL' ? 'ceil' : 'nearest'))})
              </button>
            </div>
          )}

          {araArbViolation && (
            <div className="trade-warn-box">
              <AlertTriangle size={15} />
              <span>{araArbViolation}</span>
            </div>
          )}

          {side === 'BUY' && buyProjection?.insufficient && (
            <div className="trade-warn-box">
              <AlertTriangle size={15} />
              <span>
                Estimasi total beli termasuk fee (Rp {formatInt(buyProjection.estimatedTotal)})
                melebihi Buying Power (Rp {formatInt(tradingBalance)}). Maksimal terjangkau:{' '}
                {formatInt(buyProjection.maxAffordableLot)} lot.
              </span>
            </div>
          )}

          {side === 'SELL' && sellProjection?.belowBreakEven && sellBreakEven && (
            <div className="trade-warn-box">
              <AlertTriangle size={15} />
              <div style={{ flex: 1 }}>
                <div>
                  Harga jual target (Rp {formatInt(targetEffectivePrice)}) berada di bawah titik
                  impas BEP + fee (<strong>Rp {formatInt(sellBreakEven.minNonLossPrice)}</strong>).
                  {sellProjection.netProfit != null
                    ? ` Estimasi rugi bersih: Rp ${formatInt(sellProjection.netProfit)}.`
                    : ''}
                </div>
                <div className="control-row" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      applyQuickPrice(
                        sellBreakEven.minNonLossPrice,
                        `Harga dinaikkan ke BEP minimum Rp ${formatInt(sellBreakEven.minNonLossPrice)} agar tidak merugi.`,
                      )
                    }
                    disabled={submitting}
                  >
                    Naikkan ke BEP (Rp {formatInt(sellBreakEven.minNonLossPrice)})
                  </button>
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={allowLossSell}
                      onChange={(e) => setAllowLossSell(e.target.checked)}
                      disabled={submitting}
                    />
                    <span>Izinkan jual rugi (Cut Loss)</span>
                  </label>
                </div>
              </div>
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
              disabled={submitting || (side === 'SELL' && sellProjection?.antiLossBlocked)}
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
              disabled={submitting || (side === 'SELL' && sellProjection?.antiLossBlocked)}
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
                  Konfirmasi kirim order LIVE ke Stockbit (
                  {accountStatus?.label || accountStatus?.accountType || 'Akun aktif'}):{' '}
                  <strong>
                    {side} {quoteData.symbol} {formatInt(numericLot)} lot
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
      )}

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
                  {formatInt(lastResult.marketBounds.arb)} (Prev{' '}
                  {formatInt(lastResult.marketBounds.prev)})
                </span>
              </div>
            )}

            {lastResult.antiLossCheck?.minNonLossPrice && (
              <div>
                <span className="muted">Proteksi Anti-Rugi Jual: </span>
                <span className="mono">
                  {lastResult.antiLossCheck.checked ? 'Aktif (Lolos)' : 'Nonaktif'} | BEP Min Rp{' '}
                  {formatInt(lastResult.antiLossCheck.minNonLossPrice)} (Avg Rp{' '}
                  {formatInt(lastResult.antiLossCheck.averagePrice)})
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
                  ID {lastResult.order.stockbitOrderId || '-'} | Status{' '}
                  {lastResult.order.status || '-'}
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
