import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { performance } from 'perf_hooks';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

/**
 * Membuat logger khusus task runner dengan format waktu WITA (Asia/Makassar)
 * @param {string} logFileName - Nama file log (misal: 'daily_broksum.log')
 * @returns {{ writeLog: (message: string) => void, logFilePath: string }}
 */
export function createTaskLogger(logFileName) {
  const logDir = path.resolve(__dirname, '../../logs');
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  const logFilePath = path.join(logDir, logFileName);

  function writeLog(message) {
    const line = `[${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })} WITA] ${message}`;
    console.log(line);
    try {
      fs.appendFileSync(logFilePath, line + '\n', 'utf-8');
    } catch {
      // Abaikan jika stream di-lock oleh redirect shell (cmd.exe >>)
    }
  }

  return { writeLog, logFilePath };
}

/**
 * Memeriksa apakah server backend Express sedang berjalan
 * @param {number|string} [port]
 * @returns {Promise<boolean>}
 */
export async function checkServerRunning(port = process.env.PORT || 5000) {
  const healthUrl = `http://localhost:${port}/api/health`;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Pengecekan apakah saat ini di luar jam operasional bursa BEI (< 09:55 atau >= 17:16 WITA, atau akhir pekan)
 * @param {Date} [date=new Date()]
 * @returns {boolean}
 */
export function isPastClosingTime(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Makassar',
    hour12: false,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
  });
  const parts = formatter.formatToParts(date);
  const getPart = (type) => parts.find((p) => p.type === type)?.value;

  const weekday = getPart('weekday');
  const hour = parseInt(getPart('hour') || '0', 10);
  const minute = parseInt(getPart('minute') || '0', 10);
  const timeInMinutes = hour * 60 + minute;

  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const isOutsideTradingHours = timeInMinutes < 9 * 60 + 55 || timeInMinutes >= 17 * 60 + 16;

  return isWeekend || isOutsideTradingHours;
}

/**
 * Mem-parsing argumen CLI untuk runner Broker Summary historis.
 * Mendukung: --start=YYYY-MM-DD, --startDate=YYYY-MM-DD, --end=YYYY-MM-DD, --endDate=YYYY-MM-DD,
 * --symbols=BBCA,BBRI, --limit=10
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @returns {{ startDate: string|null, endDate: string|null, symbols: Array<string>, limit: number|null }}
 */
export function parseBroksumCliArgs(argv = process.argv.slice(2)) {
  let startDate = null;
  let endDate = null;
  let symbols = [];
  let limit = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '').trim();
    if (!arg) continue;

    let key = '';
    let val = '';
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      key = arg.slice(0, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else if (arg.startsWith('--') && i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
      key = arg;
      val = String(argv[++i]);
    } else {
      continue;
    }

    const normalizedKey = key.replace(/^--/, '').toLowerCase();
    const cleanedVal = val.trim();
    if (!cleanedVal) continue;

    if (normalizedKey === 'start' || normalizedKey === 'startdate') {
      startDate = cleanedVal;
    } else if (normalizedKey === 'end' || normalizedKey === 'enddate') {
      endDate = cleanedVal;
    } else if (normalizedKey === 'symbols' || normalizedKey === 'symbol') {
      symbols = cleanedVal
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    } else if (normalizedKey === 'limit') {
      const parsed = Number(cleanedVal);
      if (Number.isFinite(parsed) && parsed > 0) {
        limit = Math.floor(parsed);
      }
    }
  }

  return { startDate, endDate, symbols, limit };
}

/**
 * Memformat ringkasan hasil eksekusi batch menggunakan waktu wall-clock end-to-end
 * (awal operasi hingga seluruh operasi selesai, bukan penjumlahan waktu tiap worker).
 *
 * @param {Object|null|undefined} result
 * @param {Object} [options={}]
 * @param {number|null} [options.wallClockSeconds=null]
 * @returns {string}
 */
export function formatBatchExecutionSummary(result, { wallClockSeconds = null } = {}) {
  if (!result || typeof result !== 'object') {
    return 'Selesai';
  }
  const total = result.totalProcessed ?? 0;
  const success = result.successCount ?? 0;
  const skipped = result.skippedCount ?? 0;
  const failed = result.failedCount ?? 0;
  const tabs = result.concurrencyUsed ?? 1;
  const effectiveTotalSeconds = typeof wallClockSeconds === 'number' ? wallClockSeconds : result.durationSeconds;
  const durationStr =
    typeof effectiveTotalSeconds === 'number'
      ? `${effectiveTotalSeconds.toFixed(2)}s`
      : `${effectiveTotalSeconds ?? '-'}s`;
  const avgStr =
    typeof result.avgDurationPerSymbolSeconds === 'number'
      ? `${result.avgDurationPerSymbolSeconds.toFixed(2)}s/emiten`
      : null;

  const skippedPart = skipped > 0 ? `, Dilewati: ${skipped}` : '';
  const countPart = `Total: ${total}, Sukses: ${success}${skippedPart}, Gagal: ${failed}`;

  if (typeof result.setupDurationSeconds === 'number' && typeof result.parallelDurationSeconds === 'number') {
    const setupStr = `${result.setupDurationSeconds.toFixed(2)}s`;
    const parallelStr = `${result.parallelDurationSeconds.toFixed(2)}s`;
    const avgPart = avgStr ? `, Efektif: ${avgStr}` : '';
    return `${countPart} | Tab Paralel: ${tabs} | Waktu Total: ${durationStr} (Setup: ${setupStr}, Paralel: ${parallelStr}${avgPart})`;
  }

  const fallbackAvg = avgStr ? `, rata-rata ${avgStr}` : '';
  return `${countPart} | Tab Paralel: ${tabs} | Waktu Total: ${durationStr}${fallbackAvg}`;
}

/**
 * Template eksekutor task runner hybrid:
 * Mencoba memanggil endpoint REST API terlebih dahulu jika Express menyala,
 * atau beralih otomatis ke eksekusi mandiri (in-process) jika Express offline.
 *
 * @param {Object} options
 * @param {string} options.taskTitle - Judul log header
 * @param {string} options.logFileName - Nama file log output
 * @param {string} options.apiEndpoint - URL endpoint (misal: '/api/capture/broksum')
 * @param {Object} [options.requestBody={ headless: true }] - Payload POST
 * @param {Function} options.inProcessFn - Fungsi eksekusi mandiri jika offline
 */
export async function executeHybridTask({
  taskTitle,
  logFileName,
  apiEndpoint,
  requestBody = { headless: true },
  inProcessFn,
}) {
  const { writeLog } = createTaskLogger(logFileName);
  const cliStartTime = performance.now();

  writeLog('====================================================');
  writeLog(taskTitle);
  writeLog('====================================================');

  const PORT = process.env.PORT || 5000;
  const apiUrl = `http://localhost:${PORT}${apiEndpoint}`;
  const isRunning = await checkServerRunning(PORT);

  let executedViaApi = false;
  if (isRunning) {
    writeLog(`🌐 Server Express terdeteksi aktif di port ${PORT}. Memanggil endpoint API: ${apiUrl}...`);
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      const data = await res.json();
      if (res.ok) {
        const wallClockSeconds = Number(((performance.now() - cliStartTime) / 1000).toFixed(2));
        writeLog(`✅ Eksekusi API Berhasil! ${formatBatchExecutionSummary(data.data, { wallClockSeconds })}`);
        executedViaApi = true;
        process.exit(0);
      } else {
        writeLog(
          `⚠️ API mengembalikan respon error (${data.message || JSON.stringify(data)}). Beralih ke eksekusi mandiri...`
        );
      }
    } catch (err) {
      writeLog(`⚠️ Gagal memanggil endpoint API (${err.message}). Beralih ke eksekusi mandiri...`);
    }
  }

  if (!executedViaApi) {
    writeLog(`ℹ️ Menjalankan workflow secara mandiri (in-process)...`);
    try {
      const pool = (await import('../config/db.js')).default;
      const result = await inProcessFn();
      const wallClockSeconds = Number(((performance.now() - cliStartTime) / 1000).toFixed(2));
      if (result) {
        writeLog(`✅ Eksekusi Mandiri Selesai! ${formatBatchExecutionSummary(result, { wallClockSeconds })}`);
      } else {
        writeLog(`✅ Eksekusi Mandiri Selesai! (${wallClockSeconds.toFixed(2)}s)`);
      }
      await pool.end();
      process.exit(0);
    } catch (err) {
      writeLog(`❌ Gagal mengeksekusi secara mandiri: ${err.message}`);
      process.exit(1);
    }
  }
}
