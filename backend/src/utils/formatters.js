/**
 * Utilitas pemformatan data angka, tanggal, dan timer helper
 */

/**
 * Jeda acak (jitter) dalam milidetik untuk mencegah rate-limit
 * @param {number} min - Batas bawah milidetik (default: 1500ms)
 * @param {number} max - Batas atas milidetik (default: 3000ms)
 */
export function randomDelay(min = 1500, max = 3000) {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalisasi angka singkatan Stockbit (B = Miliar, M = Juta, K = Ribu, '-' = 0)
 * Contoh:
 *   '12.5B'  -> 12500000000
 *   '350M'   -> 350000000
 *   '45.2K'  -> 45200
 *   '-'      -> 0
 *   '1,450'  -> 1450
 *
 * @param {string|number} rawValue
 * @returns {number}
 */
export function parseAbbreviatedNumber(rawValue) {
  if (rawValue === null || rawValue === undefined) return 0;
  if (typeof rawValue === 'number') return isNaN(rawValue) ? 0 : rawValue;

  const str = String(rawValue).trim();
  if (!str || str === '-' || str.toLowerCase() === 'n/a') return 0;

  const isNegative = str.startsWith('-') || (str.startsWith('(') && str.endsWith(')'));
  let cleaned = str.replace(/[()\-+]/g, '').trim();

  let multiplier = 1;
  const upper = cleaned.toUpperCase();

  if (upper.endsWith('B')) {
    multiplier = 1_000_000_000;
    cleaned = cleaned.slice(0, -1).trim();
  } else if (upper.endsWith('M')) {
    multiplier = 1_000_000;
    cleaned = cleaned.slice(0, -1).trim();
  } else if (upper.endsWith('K')) {
    multiplier = 1_000;
    cleaned = cleaned.slice(0, -1).trim();
  }

  if (multiplier !== 1) {
    // Angka singkatan (misal: "12,5B" atau "12.5B") -> desimal titik
    cleaned = cleaned.replace(',', '.');
  } else {
    // Format angka biasa: tangani pemisah ribuan titik/koma
    if (cleaned.includes('.') && cleaned.includes(',')) {
      if (cleaned.lastIndexOf('.') < cleaned.lastIndexOf(',')) {
        // Format Indonesia/Eropa: 1.250,50
        cleaned = cleaned.replace(/\./g, '').replace(',', '.');
      } else {
        // Format US: 1,250.50
        cleaned = cleaned.replace(/,/g, '');
      }
    } else if (cleaned.includes('.')) {
      const parts = cleaned.split('.');
      if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
        cleaned = cleaned.replace(/\./g, '');
      }
    } else if (cleaned.includes(',')) {
      const parts = cleaned.split(',');
      if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
        cleaned = cleaned.replace(/,/g, '');
      } else {
        cleaned = cleaned.replace(',', '.');
      }
    }
  }

  cleaned = cleaned.replace(/[^0-9.]/g, '');
  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) return 0;

  const result = parsed * multiplier;
  return isNegative ? -result : result;
}

const TRADE_DATE_MONTH_MAP = {
  jan: '01',
  januari: '01',
  january: '01',
  feb: '02',
  februari: '02',
  february: '02',
  mar: '03',
  maret: '03',
  march: '03',
  apr: '04',
  april: '04',
  mei: '05',
  may: '05',
  jun: '06',
  juni: '06',
  june: '06',
  jul: '07',
  juli: '07',
  july: '07',
  agu: '08',
  ags: '08',
  agustus: '08',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  okt: '10',
  oktober: '10',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  des: '12',
  desember: '12',
  dec: '12',
  december: '12',
};

/**
 * Memvalidasi dan memformat komponen tanggal kalender menjadi YYYY-MM-DD.
 * Mengembalikan null jika komponen tanggal tidak valid (mis. 153-01-53 atau 2026-02-31).
 *
 * @param {number} yearNum
 * @param {number} monthNum
 * @param {number} dayNum
 * @returns {string|null}
 */
function formatValidatedSqlDate(yearNum, monthNum, dayNum) {
  if (
    !Number.isInteger(yearNum) ||
    !Number.isInteger(monthNum) ||
    !Number.isInteger(dayNum) ||
    yearNum < 1900 ||
    yearNum > 2100 ||
    monthNum < 1 ||
    monthNum > 12 ||
    dayNum < 1 ||
    dayNum > 31
  ) {
    return null;
  }

  const d = new Date(Date.UTC(yearNum, monthNum - 1, dayNum));
  if (d.getUTCFullYear() !== yearNum || d.getUTCMonth() !== monthNum - 1 || d.getUTCDate() !== dayNum) {
    return null;
  }

  return `${String(yearNum).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
}

/**
 * Memeriksa apakah string merupakan tanggal SQL YYYY-MM-DD yang valid secara kalender.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSqlDate(value) {
  if (typeof value !== 'string') return false;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  return formatValidatedSqlDate(Number(match[1]), Number(match[2]), Number(match[3])) !== null;
}

/**
 * Mengonversi tanggal teks Broker Summary Stockbit (misal: "16 Nov 26" atau "16 Nov 2026")
 * ke format SQL YYYY-MM-DD yang tervalidasi.
 *
 * @param {string} rawDateStr
 * @returns {string} Tanggal format YYYY-MM-DD
 */
export function parseTradeDate(rawDateStr) {
  const fallbackDate = () => new Date().toISOString().slice(0, 10);

  if (!rawDateStr || typeof rawDateStr !== 'string') {
    return fallbackDate();
  }

  const str = rawDateStr.trim();
  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const validIso = formatValidatedSqlDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    return validIso || fallbackDate();
  }

  const textDateRegex = /\b(0?[1-9]|[12]\d|3[01])\s+([A-Za-z]{3,9})\s+((?:19|20)\d{2}|\d{2})\b/g;
  for (const match of str.matchAll(textDateRegex)) {
    const monthKey = match[2].toLowerCase();
    const monthStr = TRADE_DATE_MONTH_MAP[monthKey];
    if (!monthStr) continue;

    const yearNum = match[3].length === 2 ? Number(`20${match[3]}`) : Number(match[3]);
    const valid = formatValidatedSqlDate(yearNum, Number(monthStr), Number(match[1]));
    if (valid) return valid;
  }

  const slashMatch = str.match(/\b(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])\/((?:19|20)\d{2}|\d{2})\b/);
  if (slashMatch) {
    const yearNum = slashMatch[3].length === 2 ? Number(`20${slashMatch[3]}`) : Number(slashMatch[3]);
    const valid = formatValidatedSqlDate(yearNum, Number(slashMatch[2]), Number(slashMatch[1]));
    if (valid) return valid;
  }

  return fallbackDate();
}
