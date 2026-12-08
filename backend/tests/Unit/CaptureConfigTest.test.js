import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureConfig,
  getCaptureConfig,
  isDebugWsEnabled,
  resolveStreamIntervalMs,
  resolveLiveEmitThrottleMs,
  resolveLiveDomPollMs,
  DEFAULT_STREAM_INTERVAL_MS,
  DEFAULT_LIVE_EMIT_THROTTLE_MS,
  DEFAULT_LIVE_DOM_POLL_MS,
  DEFAULT_SSE_HEARTBEAT_MS,
  DEFAULT_STREAM_SETTLE_DELAY_MS,
} from '../../src/config/captureConfig.js';

describe('CaptureConfigTest (Unit)', () => {
  it('harus menyediakan struktur konfigurasi default yang lengkap untuk capture, stream, dan debug', () => {
    const cfg = getCaptureConfig();
    assert.strictEqual(cfg, captureConfig);
    assert.strictEqual(cfg.capture.maxConcurrentTabs, 2);
    assert.deepStrictEqual(cfg.capture.staggerRangeMs, [500, 1000]);
    assert.deepStrictEqual(cfg.capture.blockedResourceTypes, ['image', 'font', 'media']);

    assert.strictEqual(cfg.stream.maxStreamSymbols, 4);
    assert.strictEqual(cfg.stream.intervalMs, DEFAULT_STREAM_INTERVAL_MS);
    assert.strictEqual(cfg.stream.liveEmitThrottleMs, DEFAULT_LIVE_EMIT_THROTTLE_MS);
    assert.strictEqual(cfg.stream.liveDomPollMs, DEFAULT_LIVE_DOM_POLL_MS);
    assert.strictEqual(cfg.stream.sseHeartbeatMs, DEFAULT_SSE_HEARTBEAT_MS);
    assert.strictEqual(cfg.stream.settleDelayMs, DEFAULT_STREAM_SETTLE_DELAY_MS);

    assert.strictEqual(cfg.debug.ws, false);
  });

  it('isDebugWsEnabled harus membaca flag debug.ws dari config', () => {
    assert.strictEqual(isDebugWsEnabled(), false);
    assert.strictEqual(isDebugWsEnabled({ debug: { ws: true } }), true);
    assert.strictEqual(isDebugWsEnabled({ debug: { ws: false } }), false);
    assert.strictEqual(isDebugWsEnabled({}), false);
  });

  it('resolveStreamIntervalMs harus memprioritaskan override valid, lalu config, lalu default 30000 ms', () => {
    assert.strictEqual(resolveStreamIntervalMs(15000, { stream: { intervalMs: 45000 } }), 15000);
    assert.strictEqual(resolveStreamIntervalMs(null, { stream: { intervalMs: 45000 } }), 45000);
    assert.strictEqual(resolveStreamIntervalMs(undefined, { stream: { intervalMs: -100 } }), DEFAULT_STREAM_INTERVAL_MS);
    assert.strictEqual(resolveStreamIntervalMs('', {}), DEFAULT_STREAM_INTERVAL_MS);
  });

  it('resolveLiveEmitThrottleMs harus mendukung 0 dan angka positif serta fallback aman ke 250 ms', () => {
    assert.strictEqual(resolveLiveEmitThrottleMs(0, { stream: { liveEmitThrottleMs: 500 } }), 0);
    assert.strictEqual(resolveLiveEmitThrottleMs(120, { stream: { liveEmitThrottleMs: 500 } }), 120);
    assert.strictEqual(resolveLiveEmitThrottleMs(null, { stream: { liveEmitThrottleMs: 400 } }), 400);
    assert.strictEqual(resolveLiveEmitThrottleMs(null, { stream: { liveEmitThrottleMs: -5 } }), DEFAULT_LIVE_EMIT_THROTTLE_MS);
    assert.strictEqual(resolveLiveEmitThrottleMs(null, {}), DEFAULT_LIVE_EMIT_THROTTLE_MS);
  });

  it('resolveLiveDomPollMs harus mendukung 0 (nonaktif), mengklam positif minimal 250 ms, dan fallback aman ke 750 ms', () => {
    assert.strictEqual(resolveLiveDomPollMs(0, { stream: { liveDomPollMs: 1000 } }), 0);
    assert.strictEqual(resolveLiveDomPollMs(100), 250);
    assert.strictEqual(resolveLiveDomPollMs(600), 600);
    assert.strictEqual(resolveLiveDomPollMs(null, { stream: { liveDomPollMs: 0 } }), 0);
    assert.strictEqual(resolveLiveDomPollMs(null, { stream: { liveDomPollMs: 120 } }), 250);
    assert.strictEqual(resolveLiveDomPollMs(null, { stream: { liveDomPollMs: 900 } }), 900);
    assert.strictEqual(resolveLiveDomPollMs(null, { stream: { liveDomPollMs: -50 } }), DEFAULT_LIVE_DOM_POLL_MS);
    assert.strictEqual(resolveLiveDomPollMs(null, {}), DEFAULT_LIVE_DOM_POLL_MS);
  });
});
