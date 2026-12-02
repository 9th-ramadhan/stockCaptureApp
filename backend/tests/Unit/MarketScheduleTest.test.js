import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getMarketSession,
  getWitaDateString,
  getWitaDateTimeString,
  generateTradingDates,
  validateAndResolveDateRange,
} from '../../src/utils/marketScheduleHelper.js';

describe('MarketScheduleTest (Unit)', () => {
  it('harus mengembalikan AFTER_HOURS pada akhir pekan (Sabtu & Minggu)', () => {
    // 2026-11-28 adalah hari Sabtu
    const saturday = new Date('2026-11-28T04:00:00Z'); // 12:00 WITA
    assert.strictEqual(getMarketSession(saturday), 'AFTER_HOURS');

    // 2026-11-29 adalah hari Minggu
    const sunday = new Date('2026-11-29T04:00:00Z');
    assert.strictEqual(getMarketSession(sunday), 'AFTER_HOURS');
  });

  it('harus mendeteksi SESSION_1 pada Senin - Kamis pukul 10:00 - 13:00 WITA', () => {
    // 2026-11-25 adalah hari Rabu. 10:30 WITA = 02:30 UTC
    const wednesdayS1 = new Date('2026-11-25T02:30:00Z');
    assert.strictEqual(getMarketSession(wednesdayS1), 'SESSION_1');
  });

  it('harus mendeteksi SESSION_2 pada Senin - Kamis pukul 14:30 - 17:00 WITA', () => {
    // 2026-11-25 adalah hari Rabu. 15:00 WITA = 07:00 UTC
    const wednesdayS2 = new Date('2026-11-25T07:00:00Z');
    assert.strictEqual(getMarketSession(wednesdayS2), 'SESSION_2');
  });

  it('harus mendeteksi POST_CLOSING pada hari kerja pukul 17:00 - 17:15 WITA', () => {
    // 17:05 WITA = 09:05 UTC
    const postClosing = new Date('2026-11-25T09:05:00Z');
    assert.strictEqual(getMarketSession(postClosing), 'POST_CLOSING');
  });

  it('harus mendeteksi AFTER_HOURS di luar jam bursa pada hari kerja (misal malam hari)', () => {
    // 21:00 WITA = 13:00 UTC
    const nightTime = new Date('2026-11-25T13:00:00Z');
    assert.strictEqual(getMarketSession(nightTime), 'AFTER_HOURS');
  });

  it('harus mengakomodasi jadwal khusus hari Jumat (Sesi 1: 10:00-12:30, Sesi 2: 15:00-17:00 WITA)', () => {
    // 2026-11-27 adalah hari Jumat
    // 11:00 WITA = 03:00 UTC -> SESSION_1
    const fridayS1 = new Date('2026-11-27T03:00:00Z');
    assert.strictEqual(getMarketSession(fridayS1), 'SESSION_1');

    // 13:00 WITA = 05:00 UTC -> AFTER_HOURS (Jeda sholat Jumat)
    const fridayBreak = new Date('2026-11-27T05:00:00Z');
    assert.strictEqual(getMarketSession(fridayBreak), 'AFTER_HOURS');

    // 15:30 WITA = 07:30 UTC -> SESSION_2
    const fridayS2 = new Date('2026-11-27T07:30:00Z');
    assert.strictEqual(getMarketSession(fridayS2), 'SESSION_2');
  });

  describe('getWitaDateString(), generateTradingDates(), & validateAndResolveDateRange()', () => {
    it('getWitaDateString harus mengembalikan tanggal lokal WITA format YYYY-MM-DD', () => {
      // 2026-11-30 18:30 UTC = 2026-12-01 02:30 WITA
      const utcNight = new Date('2026-11-30T18:30:00Z');
      assert.strictEqual(getWitaDateString(utcNight), '2026-12-01');
    });

    it('getWitaDateTimeString harus mengembalikan timestamp WITA YYYY-MM-DD HH:mm:ss termasuk tengah malam 00:xx', () => {
      // 2026-12-02 06:37:43 UTC = 2026-12-02 14:37:43 WITA
      assert.strictEqual(getWitaDateTimeString(new Date('2026-12-02T06:37:43Z')), '2026-12-02 14:37:43');
      // 2026-12-01 16:00:05 UTC = 2026-12-02 00:00:05 WITA (bukan 24:00:05)
      assert.strictEqual(getWitaDateTimeString(new Date('2026-12-01T16:00:05Z')), '2026-12-02 00:00:05');
    });

    it('generateTradingDates harus melewati hari Sabtu dan Minggu', () => {
      // 2026-11-26 (Kam), 27 (Jum), 28 (Sab), 29 (Min), 30 (Sen)
      const dates = generateTradingDates('2026-11-26', '2026-11-30');
      assert.deepStrictEqual(dates, ['2026-11-26', '2026-11-27', '2026-11-30']);

      // Akhir pekan saja -> kosong
      assert.deepStrictEqual(generateTradingDates('2026-11-28', '2026-11-29'), []);
    });

    it('validateAndResolveDateRange harus menangani default kosong, single-date, dan menolak input invalid/masa depan (400)', () => {
      const emptyRes = validateAndResolveDateRange({ today: '2026-12-02' });
      assert.strictEqual(emptyRes.isHistorical, false);
      assert.deepStrictEqual(emptyRes.tradingDates, []);

      const singleRes = validateAndResolveDateRange({ startDate: '2026-11-27', today: '2026-12-02' });
      assert.strictEqual(singleRes.isHistorical, true);
      assert.strictEqual(singleRes.startDate, '2026-11-27');
      assert.strictEqual(singleRes.endDate, '2026-11-27');
      assert.deepStrictEqual(singleRes.tradingDates, ['2026-11-27']);

      // endDate tanpa startDate -> 400
      assert.throws(
        () => validateAndResolveDateRange({ endDate: '2026-11-27', today: '2026-12-02' }),
        (err) => err.statusCode === 400
      );

      // startDate > endDate -> 400
      assert.throws(
        () => validateAndResolveDateRange({ startDate: '2026-11-30', endDate: '2026-11-25', today: '2026-12-02' }),
        (err) => err.statusCode === 400
      );

      // tanggal masa depan -> 400
      assert.throws(
        () => validateAndResolveDateRange({ startDate: '2026-12-03', today: '2026-12-02' }),
        (err) => err.statusCode === 400
      );

      // format invalid -> 400
      assert.throws(
        () => validateAndResolveDateRange({ startDate: '2026-02-31', today: '2026-12-02' }),
        (err) => err.statusCode === 400
      );
    });
  });
});
