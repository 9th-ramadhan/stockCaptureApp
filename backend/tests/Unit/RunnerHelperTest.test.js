import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPastClosingTime,
  formatBatchExecutionSummary,
  parseBroksumCliArgs,
} from '../../src/scripts/runnerHelper.js';

describe('RunnerHelperTest (Unit)', () => {
  it('harus mendeteksi di luar jam trading pada akhir pekan (Sabtu & Minggu)', () => {
    const saturday = new Date('2026-11-28T03:00:00Z'); // Sabtu 11:00 WITA
    assert.strictEqual(isPastClosingTime(saturday), true);

    const sunday = new Date('2026-11-29T03:00:00Z'); // Minggu 11:00 WITA
    assert.strictEqual(isPastClosingTime(sunday), true);
  });

  it('harus mendeteksi dalam jam trading pada hari kerja bursa aktif (misal Rabu 11:00 WITA)', () => {
    const tradingTime = new Date('2026-11-25T03:00:00Z'); // 11:00 WITA
    assert.strictEqual(isPastClosingTime(tradingTime), false);
  });

  it('harus mendeteksi di luar jam trading setelah penutupan bursa (misal Rabu 17:30 WITA)', () => {
    const afterClosing = new Date('2026-11-25T09:30:00Z'); // 17:30 WITA
    assert.strictEqual(isPastClosingTime(afterClosing), true);
  });

  it('harus mendeteksi di luar jam trading sebelum pembukaan bursa (misal Rabu 08:00 WITA)', () => {
    const beforeOpen = new Date('2026-11-25T00:00:00Z'); // 08:00 WITA
    assert.strictEqual(isPastClosingTime(beforeOpen), true);
  });

  it('formatBatchExecutionSummary harus menampilkan ringkasan tab paralel, waktu total, dan rata-rata per emiten', () => {
    const summary = formatBatchExecutionSummary({
      totalProcessed: 10,
      successCount: 9,
      failedCount: 1,
      concurrencyUsed: 4,
      durationSeconds: 12.85,
      avgDurationPerSymbolSeconds: 1.29,
    });
    assert.match(summary, /Total: 10/);
    assert.match(summary, /Sukses: 9/);
    assert.match(summary, /Gagal: 1/);
    assert.match(summary, /Tab Paralel: 4/);
    assert.match(summary, /Waktu Total: 12\.85s/);
    assert.match(summary, /1\.29s\/emiten/);
  });

  it('formatBatchExecutionSummary harus menampilkan breakdown Setup vs Paralel dan mendukung override wallClockSeconds', () => {
    const summary = formatBatchExecutionSummary(
      {
        totalProcessed: 4,
        successCount: 4,
        failedCount: 0,
        concurrencyUsed: 4,
        setupDurationSeconds: 6.2,
        parallelDurationSeconds: 5.4,
        durationSeconds: 11.6,
        avgDurationPerSymbolSeconds: 2.9,
      },
      { wallClockSeconds: 11.95 }
    );
    assert.match(summary, /Waktu Total: 11\.95s/);
    assert.match(summary, /Setup: 6\.20s/);
    assert.match(summary, /Paralel: 5\.40s/);
    assert.match(summary, /Efektif: 2\.90s\/emiten/);
  });

  it('parseBroksumCliArgs harus mem-parsing argumen --start, --end, --symbols, dan --limit', () => {
    const parsed = parseBroksumCliArgs([
      '--start=2026-11-24',
      '--end=2026-11-28',
      '--symbols=bbca, bbri ,tlkm',
      '--limit=5',
    ]);
    assert.deepStrictEqual(parsed, {
      startDate: '2026-11-24',
      endDate: '2026-11-28',
      symbols: ['BBCA', 'BBRI', 'TLKM'],
      limit: 5,
    });
  });
});
