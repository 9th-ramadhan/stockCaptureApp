import { useState } from 'react';
import { Play, Square, Radio, Database } from 'lucide-react';
import { startOrderbookStream, stopOrderbookStream } from '../services/api.js';
import {
  extractApiError,
  formatTimeMs,
  formatTimeSec,
  parseSymbolsInput,
} from '../utils/formatters.js';
import ErrorBanner from './ErrorBanner.jsx';
import OrderbookCard from './OrderbookCard.jsx';

export default function LiveOrderbookTab({
  connectionState,
  orderbooks,
  streamStatus,
  lastTickAt,
  flashMap,
  refreshStatus,
}) {
  const [symbolsInput, setSymbolsInput] = useState('BBCA, BBRI, TLKM, BMRI');
  const [finalizeOnStop, setFinalizeOnStop] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [actionInfo, setActionInfo] = useState(null);

  const parsedSymbols = parseSymbolsInput(symbolsInput);
  const overLimit = parsedSymbols.length > 4;

  const handleStart = async (e) => {
    e.preventDefault();
    setError(null);
    setActionInfo(null);
    setIsSubmitting(true);
    try {
      const res = await startOrderbookStream({
        symbols: parsedSymbols.slice(0, 4),
      });
      await refreshStatus();
      if (res?.skippedSymbols?.length > 0) {
        setActionInfo(
          `Stream dimulai untuk ${res.monitoredSymbols?.join(', ')}. Dilewati (maks 4 tab): ${res.skippedSymbols.join(', ')}.`
        );
      } else if (res?.status === 'already_running') {
        setActionInfo(`Stream sudah berjalan untuk: ${(res.monitoredSymbols || []).join(', ')}.`);
      } else {
        setActionInfo(`Stream dimulai untuk ${(res?.monitoredSymbols || []).join(', ') || 'watchlist'}.`);
      }
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleStop = async () => {
    setError(null);
    setActionInfo(null);
    setIsSubmitting(true);
    try {
      const res = await stopOrderbookStream({
        finalizeStaging: finalizeOnStop,
        truncateAfterCommit: finalizeOnStop,
      });
      await refreshStatus();
      if (res?.stagingFinalization) {
        const fin = res.stagingFinalization;
        setActionInfo(
          `Stream dihentikan. Finalisasi ETL: ${fin.stagingRowsProcessed} baris staging -> ${fin.summaryGroupsUpserted} ringkasan (${fin.durationSeconds}s).`
        );
      } else {
        setActionInfo(res?.message || 'Streaming dihentikan.');
      }
    } catch (err) {
      setError(extractApiError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const orderedSymbols =
    streamStatus.monitoredSymbols && streamStatus.monitoredSymbols.length > 0
      ? Array.from(new Set([...streamStatus.monitoredSymbols, ...Object.keys(orderbooks)]))
      : Object.keys(orderbooks);

  const sseLabel =
    connectionState === 'connected'
      ? 'SSE Terhubung'
      : connectionState === 'reconnecting'
        ? 'SSE Reconnecting...'
        : 'SSE Menghubungkan...';

  return (
    <div className="tab-content">
      <section className="panel">
        <form className="control-row" onSubmit={handleStart}>
          <div className="control-input-group">
            <label htmlFor="live-symbols-input" className="field-label">
              Emiten (maks. 4, pisahkan dengan koma; kosong = watchlist)
            </label>
            <input
              id="live-symbols-input"
              type="text"
              className="text-input mono"
              placeholder="BBCA, BBRI, TLKM, BMRI"
              value={symbolsInput}
              onChange={(e) => setSymbolsInput(e.target.value)}
              disabled={isSubmitting}
            />
            {overLimit && (
              <span className="field-hint warn">
                Terdeteksi {parsedSymbols.length} emiten — hanya 4 pertama ({parsedSymbols.slice(0, 4).join(', ')}) yang akan dipantau.
              </span>
            )}
          </div>

          <div className="control-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSubmitting || streamStatus.isRunning}
            >
              <Play size={14} />
              {isSubmitting && !streamStatus.isRunning ? 'Memulai...' : 'Start Stream'}
            </button>

            <button
              type="button"
              className="btn btn-danger"
              onClick={handleStop}
              disabled={isSubmitting || (!streamStatus.isRunning && !finalizeOnStop)}
            >
              <Square size={14} />
              {isSubmitting && streamStatus.isRunning ? 'Menghentikan...' : 'Stop Stream'}
            </button>

            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={finalizeOnStop}
                onChange={(e) => setFinalizeOnStop(e.target.checked)}
                disabled={isSubmitting}
              />
              <span>Finalize &amp; Truncate Staging</span>
            </label>
          </div>
        </form>

        <div className="status-bar">
          <div className="status-item">
            <span className={`status-pill ${streamStatus.isRunning ? 'pill-live' : 'pill-stopped'}`}>
              <Radio size={12} />
              {streamStatus.isRunning ? 'LIVE' : 'STOPPED'}
            </span>
          </div>

          <div className="status-item">
            <span className="status-key">SSE:</span>
            <span className={`status-val ${connectionState === 'connected' ? 'text-up' : 'text-warn'}`}>
              {sseLabel}
            </span>
          </div>

          <div className="status-item">
            <span className="status-key">Sesi Bursa:</span>
            <span className="status-val mono">{streamStatus.marketSession || '-'}</span>
          </div>

          <div className="status-item">
            <span className="status-key">Tab Aktif:</span>
            <span className="status-val mono">
              {streamStatus.activeTabs ?? 0} / {streamStatus.maxConcurrentTabs ?? 4}
            </span>
          </div>

          <div className="status-item">
            <span className="status-key">Tick Terakhir:</span>
            <span className="status-val mono">{formatTimeMs(lastTickAt)}</span>
          </div>

          <div className="status-item">
            <Database size={13} className="muted" />
            <span className="status-key">Flush DB:</span>
            <span className="status-val mono">
              {streamStatus.lastFlushTime
                ? `${formatTimeSec(streamStatus.lastFlushTime)} (${streamStatus.lastFlushDurationMs ?? 0} ms)`
                : 'Belum ada'}
            </span>
          </div>

          {(streamStatus.isRunning || streamStatus.diagnostics) && (
            <div
              className="status-item"
              title={`WS Total: ${streamStatus.diagnostics?.wsFramesTotal ?? 0} | Binary: ${streamStatus.diagnostics?.wsBinaryFrames ?? 0} | DOM Empty: ${streamStatus.diagnostics?.domEmptyCount ?? 0} | DOM Err: ${streamStatus.diagnostics?.domErrorCount ?? 0}`}
            >
              <span className="status-key">Update:</span>
              <span className="status-val mono">
                DOM {streamStatus.diagnostics?.domUpdatesEmitted ?? 0} · WS{' '}
                {streamStatus.diagnostics?.wsParsedUpdates ?? 0}
              </span>
            </div>
          )}
        </div>

        {streamStatus.isRunning &&
          streamStatus.diagnostics?.lastDomWarning &&
          (streamStatus.diagnostics?.domUpdatesEmitted || 0) === 0 &&
          (streamStatus.diagnostics?.wsParsedUpdates || 0) === 0 && (
            <div className="field-hint warn" style={{ marginTop: '8px' }}>
              Diagnostik: {streamStatus.diagnostics.lastDomWarning}
            </div>
          )}
      </section>

      <ErrorBanner error={error} onDismiss={() => setError(null)} />

      {actionInfo && (
        <div className="info-banner">
          <span>{actionInfo}</span>
        </div>
      )}

      {orderedSymbols.length === 0 ? (
        <div className="empty-state">
          <p className="empty-title">Belum ada data Orderbook real-time.</p>
          <p className="empty-desc">
            Masukkan hingga 4 kode emiten lalu tekan <strong>Start Stream</strong> untuk menerima tick live dari Stockbit via CDP WebSocket &amp; SSE.
          </p>
        </div>
      ) : (
        <div className="orderbook-grid">
          {orderedSymbols.map((sym) => (
            <OrderbookCard
              key={sym}
              data={orderbooks[sym] || { symbol: sym, orderbook: [] }}
              flash={flashMap[sym]}
            />
          ))}
        </div>
      )}
    </div>
  );
}
