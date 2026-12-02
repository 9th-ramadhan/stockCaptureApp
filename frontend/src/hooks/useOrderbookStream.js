import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL, getStreamStatus } from '../services/api.js';

const INITIAL_STREAM_STATUS = {
  isRunning: false,
  marketSession: 'AFTER_HOURS',
  activeTabs: 0,
  maxConcurrentTabs: 4,
  monitoredSymbols: [],
  lastFlushTime: null,
  lastFlushDurationMs: null,
  flushCount: 0,
  intervalSeconds: 30,
  domPollMs: 750,
  totalSessionsSaved: 0,
  diagnostics: null,
};

/**
 * Custom hook untuk koneksi Server-Sent Events (SSE) ke GET /api/stream/orderbook/live
 * dengan auto-reconnect bawaan EventSource dan indikator flash ringan per tick.
 */
export function useOrderbookStream() {
  const [connectionState, setConnectionState] = useState('connecting');
  const [orderbooks, setOrderbooks] = useState({});
  const [streamStatus, setStreamStatus] = useState(INITIAL_STREAM_STATUS);
  const [lastTickAt, setLastTickAt] = useState(null);
  const [flashMap, setFlashMap] = useState({});

  const lastPriceRef = useRef({});
  const flashTimersRef = useRef({});
  const flashCounterRef = useRef(0);

  const triggerFlash = useCallback((symbol, nextPrice) => {
    const prevPrice = lastPriceRef.current[symbol];
    let dir = 'tick';
    if (prevPrice !== undefined && prevPrice !== null && nextPrice !== null && nextPrice !== undefined) {
      if (nextPrice > prevPrice) dir = 'up';
      else if (nextPrice < prevPrice) dir = 'down';
    }
    lastPriceRef.current[symbol] = nextPrice;
    flashCounterRef.current += 1;
    const key = flashCounterRef.current;

    setFlashMap((prev) => ({
      ...prev,
      [symbol]: { dir, key },
    }));

    if (flashTimersRef.current[symbol]) {
      clearTimeout(flashTimersRef.current[symbol]);
    }
    flashTimersRef.current[symbol] = setTimeout(() => {
      setFlashMap((prev) => {
        if (!prev[symbol] || prev[symbol].key !== key) return prev;
        const copy = { ...prev };
        delete copy[symbol];
        return copy;
      });
      delete flashTimersRef.current[symbol];
    }, 360);
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const status = await getStreamStatus();
      if (status) {
        setStreamStatus((prev) => ({ ...prev, ...status }));
      }
      return status;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    const es = new EventSource(`${API_BASE_URL}/stream/orderbook/live`);

    es.onopen = () => {
      setConnectionState('connected');
    };

    es.onerror = () => {
      setConnectionState((prev) => (prev === 'connected' ? 'reconnecting' : 'connecting'));
    };

    es.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse(event.data);
        setConnectionState('connected');
        if (data?.status) {
          setStreamStatus((prev) => ({ ...prev, ...data.status }));
        }
        if (Array.isArray(data?.items)) {
          const nextMap = {};
          let latestCaptured = null;
          for (const item of data.items) {
            if (!item?.symbol) continue;
            nextMap[item.symbol] = item;
            lastPriceRef.current[item.symbol] = item.lastPrice;
            if (item.capturedAt && (!latestCaptured || item.capturedAt > latestCaptured)) {
              latestCaptured = item.capturedAt;
            }
          }
          setOrderbooks(nextMap);
          if (latestCaptured) {
            setLastTickAt(latestCaptured);
          }
        }
      } catch {
        // Abaikan error parsing snapshot
      }
    });

    es.addEventListener('orderbook_update', (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (!payload?.symbol) return;

        setOrderbooks((prev) => ({
          ...prev,
          [payload.symbol]: payload,
        }));

        if (payload.marketSession || payload.source === 'DOM' || payload.source === 'WS') {
          setStreamStatus((prev) => {
            const prevDiag = prev.diagnostics || {
              wsFramesTotal: 0,
              wsBinaryFrames: 0,
              wsJsonFrames: 0,
              wsParsedUpdates: 0,
              domSyncTicks: 0,
              domUpdatesEmitted: 0,
              domEmptyCount: 0,
              domErrorCount: 0,
              lastDomWarning: null,
            };
            const nextDiag =
              payload.source === 'DOM'
                ? { ...prevDiag, domUpdatesEmitted: (prevDiag.domUpdatesEmitted || 0) + 1, lastDomWarning: null }
                : payload.source === 'WS'
                  ? { ...prevDiag, wsParsedUpdates: (prevDiag.wsParsedUpdates || 0) + 1 }
                  : prevDiag;

            return {
              ...prev,
              marketSession: payload.marketSession ?? prev.marketSession,
              diagnostics: nextDiag,
            };
          });
        }

        if (payload.capturedAt) {
          setLastTickAt(payload.capturedAt);
        }

        triggerFlash(payload.symbol, payload.lastPrice);
      } catch {
        // Abaikan error parsing orderbook_update
      }
    });

    es.addEventListener('flush_complete', (event) => {
      try {
        const payload = JSON.parse(event.data);
        setStreamStatus((prev) => ({
          ...prev,
          flushCount: payload.flushCount ?? prev.flushCount,
          lastFlushTime: payload.lastFlushTime ?? prev.lastFlushTime,
          lastFlushDurationMs: payload.flushDurationMs ?? prev.lastFlushDurationMs,
          totalSessionsSaved: payload.totalSessionsSaved ?? prev.totalSessionsSaved,
          marketSession: payload.marketSession ?? prev.marketSession,
          diagnostics: payload.diagnostics ?? prev.diagnostics,
        }));
      } catch {
        // Abaikan error parsing flush_complete
      }
    });

    es.addEventListener('stream_status', (event) => {
      try {
        const status = JSON.parse(event.data);
        setStreamStatus((prev) => ({ ...prev, ...status }));
      } catch {
        // Abaikan error parsing stream_status
      }
    });

    const timersMap = flashTimersRef.current;
    return () => {
      es.close();
      for (const timerId of Object.values(timersMap)) {
        clearTimeout(timerId);
      }
    };
  }, [triggerFlash]);

  return {
    connectionState,
    orderbooks,
    streamStatus,
    lastTickAt,
    flashMap,
    refreshStatus,
  };
}
