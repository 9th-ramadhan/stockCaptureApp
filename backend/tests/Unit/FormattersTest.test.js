import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAbbreviatedNumber, parseTradeDate, isValidSqlDate, randomDelay } from '../../src/utils/formatters.js';

describe('FormattersTest (Unit)', () => {
  describe('parseAbbreviatedNumber()', () => {
    it('harus mem-parsing notasi B (Miliar)', () => {
      assert.strictEqual(parseAbbreviatedNumber('12.5B'), 12500000000);
      assert.strictEqual(parseAbbreviatedNumber('1B'), 1000000000);
    });

    it('harus mem-parsing notasi M (Juta)', () => {
      assert.strictEqual(parseAbbreviatedNumber('350M'), 350000000);
      assert.strictEqual(parseAbbreviatedNumber('2.5M'), 2500000);
    });

    it('harus mem-parsing notasi K (Ribu)', () => {
      assert.strictEqual(parseAbbreviatedNumber('45.2K'), 45200);
      assert.strictEqual(parseAbbreviatedNumber('100K'), 100000);
    });

    it('harus menangani angka reguler dengan pemisah ribuan', () => {
      assert.strictEqual(parseAbbreviatedNumber('1,450'), 1450);
      assert.strictEqual(parseAbbreviatedNumber('12,500'), 12500);
    });

    it('harus mengembalikan 0 jika nilai kosong atau strip (-)', () => {
      assert.strictEqual(parseAbbreviatedNumber('-'), 0);
      assert.strictEqual(parseAbbreviatedNumber(''), 0);
      assert.strictEqual(parseAbbreviatedNumber(null), 0);
      assert.strictEqual(parseAbbreviatedNumber(undefined), 0);
      assert.strictEqual(parseAbbreviatedNumber('N/A'), 0);
    });

    it('harus menangani angka negatif', () => {
      assert.strictEqual(parseAbbreviatedNumber('-50M'), -50000000);
      assert.strictEqual(parseAbbreviatedNumber('(10B)'), -10000000000);
    });
  });

  describe('parseTradeDate()', () => {
    it('harus mengonversi format teks Stockbit (misal: "16 Nov 26") ke YYYY-MM-DD', () => {
      assert.strictEqual(parseTradeDate('16 Nov 26'), '2026-11-16');
      assert.strictEqual(parseTradeDate('1 Jan 26'), '2026-01-01');
    });

    it('harus menangani format teks dengan tahun 4 digit (misal: "24 Mei 2026")', () => {
      assert.strictEqual(parseTradeDate('24 Mei 2026'), '2026-05-24');
    });

    it('harus membiarkan tanggal yang sudah berformat ISO YYYY-MM-DD', () => {
      assert.strictEqual(parseTradeDate('2026-11-24'), '2026-11-24');
    });

    it('harus menangani format slash DD/MM/YYYY', () => {
      assert.strictEqual(parseTradeDate('15/08/2026'), '2026-08-15');
    });

    it('harus menangani nama bulan penuh Indonesia dan Inggris', () => {
      assert.strictEqual(parseTradeDate('1 Des 2026'), '2026-12-01');
      assert.strictEqual(parseTradeDate('24 Agustus 2026'), '2026-08-24');
      assert.strictEqual(parseTradeDate('24 September 2026'), '2026-09-24');
    });

    it('harus menolak teks angka bukan tanggal seperti "53 Lot 153" dan tanggal kalender tidak valid', () => {
      const todayIso = new Date().toISOString().slice(0, 10);
      assert.strictEqual(parseTradeDate('53 Lot 153'), todayIso);
      assert.strictEqual(parseTradeDate('99 Foo 123'), todayIso);
      assert.strictEqual(parseTradeDate('31 Feb 2026'), todayIso);
      assert.strictEqual(parseTradeDate('2026-02-31'), todayIso);
      assert.strictEqual(parseTradeDate('153-01-53'), todayIso);
    });
  });

  describe('isValidSqlDate()', () => {
    it('harus memvalidasi format YYYY-MM-DD dan keabsahan kalender', () => {
      assert.strictEqual(isValidSqlDate('2026-12-01'), true);
      assert.strictEqual(isValidSqlDate('2024-02-29'), true);
      assert.strictEqual(isValidSqlDate('2026-02-29'), false);
      assert.strictEqual(isValidSqlDate('153-01-53'), false);
      assert.strictEqual(isValidSqlDate('invalid'), false);
      assert.strictEqual(isValidSqlDate(null), false);
    });
  });

  describe('randomDelay()', () => {
    it('harus menghasilkan jeda Promise dalam batas waktu yang ditentukan', async () => {
      const start = Date.now();
      await randomDelay(10, 30);
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 9, `Elapsed time ${elapsed}ms harus >= 9ms`);
    });
  });
});
