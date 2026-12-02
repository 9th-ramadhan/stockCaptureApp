import { isValidSqlDate } from './formatters.js';

/**
 * Helper penentuan sesi perdagangan BEI/IDX berdasarkan zona waktu WITA (Asia/Makassar, UTC+8).
 * Jam perdagangan BEI dalam WITA:
 * - Senin - Kamis:
 *     Sesi 1: 10:00 - 13:00 WITA (09:00 - 12:00 WIB)
 *     Sesi 2: 14:30 - 17:00 WITA (13:30 - 16:00 WIB)
 * - Jumat:
 *     Sesi 1: 10:00 - 12:30 WITA (09:00 - 11:30 WIB)
 *     Sesi 2: 15:00 - 17:00 WITA (14:00 - 16:00 WIB)
 * - Pra-penutupan / Pasca-penutupan (Post Closing):
 *     17:00 - 17:15 WITA (16:00 - 16:15 WIB)
 * - Di luar jam tersebut / Akhir Pekan:
 *     AFTER_HOURS
 *
 * @param {Date} [date=new Date()]
 * @returns {'SESSION_1'|'SESSION_2'|'POST_CLOSING'|'AFTER_HOURS'}
 */
export function getMarketSession(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();

  // Konversi ke representasi waktu lokal WITA (Asia/Makassar)
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Makassar',
    hour12: false,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
  });

  const parts = formatter.formatToParts(d);
  const getPart = (type) => parts.find((p) => p.type === type)?.value;

  const weekday = getPart('weekday'); // 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
  const hour = parseInt(getPart('hour') || '0', 10);
  const minute = parseInt(getPart('minute') || '0', 10);
  const timeInMinutes = hour * 60 + minute;

  // Akhir pekan (Sabtu & Minggu)
  if (weekday === 'Sat' || weekday === 'Sun') {
    return 'AFTER_HOURS';
  }

  // Waktu Post-Closing (17:00 - 17:15 WITA) untuk semua hari kerja
  if (timeInMinutes >= 17 * 60 && timeInMinutes <= 17 * 60 + 15) {
    return 'POST_CLOSING';
  }

  if (weekday === 'Fri') {
    // Jumat: Sesi 1 (10:00 - 12:30 WITA)
    if (timeInMinutes >= 10 * 60 && timeInMinutes < 12 * 60 + 30) {
      return 'SESSION_1';
    }
    // Jumat: Sesi 2 (15:00 - 17:00 WITA)
    if (timeInMinutes >= 15 * 60 && timeInMinutes < 17 * 60) {
      return 'SESSION_2';
    }
  } else {
    // Senin - Kamis: Sesi 1 (10:00 - 13:00 WITA)
    if (timeInMinutes >= 10 * 60 && timeInMinutes < 13 * 60) {
      return 'SESSION_1';
    }
    // Senin - Kamis: Sesi 2 (14:30 - 17:00 WITA)
    if (timeInMinutes >= 14 * 60 + 30 && timeInMinutes < 17 * 60) {
      return 'SESSION_2';
    }
  }

  return 'AFTER_HOURS';
}

/**
 * Mengembalikan string tanggal lokal zona waktu WITA (Asia/Makassar) dalam format YYYY-MM-DD.
 *
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function getWitaDateString(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Makassar',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);

  const getPart = (type) => parts.find((p) => p.type === type)?.value || '';
  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');
  return `${year}-${month}-${day}`;
}

/**
 * Mengembalikan string tanggal & waktu lokal zona waktu WITA (Asia/Makassar)
 * dalam format MySQL DATETIME `YYYY-MM-DD HH:mm:ss`.
 *
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function getWitaDateTimeString(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Makassar',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);

  const getPart = (type) => parts.find((p) => p.type === type)?.value || '';
  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');
  const rawHour = getPart('hour');
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = getPart('minute');
  const second = getPart('second');
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

/**
 * Menghasilkan array tanggal hari kerja bursa (Senin-Jumat, format YYYY-MM-DD)
 * dari startDate hingga endDate inklusif, otomatis melewati Sabtu dan Minggu.
 *
 * @param {string} startDate - YYYY-MM-DD
 * @param {string} endDate - YYYY-MM-DD
 * @returns {Array<string>}
 */
export function generateTradingDates(startDate, endDate) {
  if (!isValidSqlDate(startDate) || !isValidSqlDate(endDate)) {
    const err = new Error('Format tanggal harus YYYY-MM-DD yang valid.');
    err.statusCode = 400;
    throw err;
  }

  const startStr = startDate.trim();
  const endStr = endDate.trim();
  if (startStr > endStr) {
    const err = new Error(`startDate (${startStr}) tidak boleh lebih besar dari endDate (${endStr}).`);
    err.statusCode = 400;
    throw err;
  }

  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  const current = new Date(Date.UTC(sy, sm - 1, sd));
  const endUtc = new Date(Date.UTC(ey, em - 1, ed));

  const tradingDates = [];
  while (current.getTime() <= endUtc.getTime()) {
    const dayOfWeek = current.getUTCDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      const y = String(current.getUTCFullYear()).padStart(4, '0');
      const m = String(current.getUTCMonth() + 1).padStart(2, '0');
      const d = String(current.getUTCDate()).padStart(2, '0');
      tradingDates.push(`${y}-${m}-${d}`);
    }
    current.setUTCDate(current.getUTCDate() + 1);
  }

  return tradingDates;
}

/**
 * Memvalidasi dan menyelesaikan rentang tanggal historis untuk capture Broksum.
 * - Jika startDate & endDate kosong -> { isHistorical: false, startDate: null, endDate: null, tradingDates: [] }
 * - Jika hanya startDate diisi -> endDate = startDate
 * - Menolak format invalid, endDate tanpa startDate, startDate > endDate, atau tanggal > hari ini (HTTP 400).
 *
 * @param {Object} [options={}]
 * @param {string|null} [options.startDate=null]
 * @param {string|null} [options.endDate=null]
 * @param {string} [options.today=getWitaDateString()]
 * @returns {{ isHistorical: boolean, startDate: string|null, endDate: string|null, tradingDates: Array<string> }}
 */
export function validateAndResolveDateRange({
  startDate = null,
  endDate = null,
  today = getWitaDateString(),
} = {}) {
  const rawStart = typeof startDate === 'string' ? startDate.trim() : '';
  const rawEnd = typeof endDate === 'string' ? endDate.trim() : '';

  if (!rawStart && !rawEnd) {
    return {
      isHistorical: false,
      startDate: null,
      endDate: null,
      tradingDates: [],
    };
  }

  if (!rawStart && rawEnd) {
    const err = new Error('Parameter startDate wajib diisi jika endDate disertakan.');
    err.statusCode = 400;
    throw err;
  }

  const effectiveStart = rawStart;
  const effectiveEnd = rawEnd || rawStart;

  if (!isValidSqlDate(effectiveStart) || !isValidSqlDate(effectiveEnd)) {
    const err = new Error('Format tanggal startDate/endDate tidak valid. Gunakan format kalender YYYY-MM-DD.');
    err.statusCode = 400;
    throw err;
  }

  if (effectiveStart > effectiveEnd) {
    const err = new Error(`startDate (${effectiveStart}) tidak boleh lebih besar dari endDate (${effectiveEnd}).`);
    err.statusCode = 400;
    throw err;
  }

  if (effectiveStart > today || effectiveEnd > today) {
    const err = new Error(`Tanggal capture historis tidak boleh melebihi hari ini (${today}).`);
    err.statusCode = 400;
    throw err;
  }

  return {
    isHistorical: true,
    startDate: effectiveStart,
    endDate: effectiveEnd,
    tradingDates: generateTradingDates(effectiveStart, effectiveEnd),
  };
}
