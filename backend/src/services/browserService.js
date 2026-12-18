import fsSync from 'fs';
import os from 'os';
import path from 'path';
import { performance } from 'perf_hooks';
import puppeteer from 'puppeteer';
import { randomDelay } from '../utils/formatters.js';
import {
  captureConfig,
  HARD_MAX_CONCURRENT_TABS,
  DEFAULT_MAX_CONCURRENT_TABS,
} from '../config/captureConfig.js';

export const DEFAULT_SCRAPER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export { HARD_MAX_CONCURRENT_TABS, DEFAULT_MAX_CONCURRENT_TABS };
export const BLOCKED_RESOURCE_TYPES = captureConfig.capture.blockedResourceTypes;

/**
 * Mengklam nilai batas konkurensi agar selalu berada di rentang [min, max].
 *
 * @param {unknown} rawValue
 * @param {Object} [options={}]
 * @param {number} [options.defaultLimit=DEFAULT_MAX_CONCURRENT_TABS]
 * @param {number} [options.min=1]
 * @param {number} [options.max=HARD_MAX_CONCURRENT_TABS]
 * @returns {number}
 */
export function resolveConcurrencyLimit(
  rawValue,
  { defaultLimit = DEFAULT_MAX_CONCURRENT_TABS, min = 1, max = HARD_MAX_CONCURRENT_TABS } = {}
) {
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') {
    return defaultLimit;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed)) {
    return defaultLimit;
  }
  const floored = Math.floor(parsed);
  return Math.min(max, Math.max(min, floored));
}

/**
 * Membaca batas maksimal tab paralel capture statis dari `captureConfig` secara dinamis (diklamp 1..4).
 *
 * @param {Object} [config=captureConfig]
 * @param {number|null} [override=null]
 * @returns {number}
 */
export function getMaxConcurrentTabs(config = captureConfig, override = null) {
  const raw = override ?? config?.capture?.maxConcurrentTabs ?? config?.maxConcurrentTabs;
  return resolveConcurrencyLimit(raw, {
    defaultLimit: DEFAULT_MAX_CONCURRENT_TABS,
    min: 1,
    max: HARD_MAX_CONCURRENT_TABS,
  });
}

/**
 * Membaca batas maksimal emiten Orderbook stream dari `captureConfig` secara dinamis (diklamp 1..4).
 * Bersifat independen terhadap `capture.maxConcurrentTabs` agar batas tab snapshot statis tidak membatasi stream.
 *
 * @param {Object} [config=captureConfig]
 * @param {number|null} [override=null]
 * @returns {number}
 */
export function getMaxStreamSymbols(config = captureConfig, override = null) {
  const raw = override ?? config?.stream?.maxStreamSymbols ?? config?.maxStreamSymbols;
  return resolveConcurrencyLimit(raw, {
    defaultLimit: DEFAULT_MAX_CONCURRENT_TABS,
    min: 1,
    max: HARD_MAX_CONCURRENT_TABS,
  });
}

/**
 * Mengaktifkan pemblokiran resource berat (image, font, media) pada tab Puppeteer.
 *
 * @param {import('puppeteer').Page} page
 * @returns {Promise<void>}
 */
export async function enableHeavyResourceBlocking(page) {
  if (!page || typeof page.setRequestInterception !== 'function') return;
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (typeof req.isInterceptResolutionHandled === 'function' && req.isInterceptResolutionHandled()) {
      return;
    }
    const resourceType = typeof req.resourceType === 'function' ? req.resourceType() : '';
    if (BLOCKED_RESOURCE_TYPES.includes(resourceType)) {
      Promise.resolve(req.abort()).catch(() => {});
    } else {
      Promise.resolve(req.continue()).catch(() => {});
    }
  });
}

/**
 * Memeriksa apakah error menandakan sesi login kedaluwarsa / tidak valid (HTTP 401).
 *
 * @param {any} err
 * @returns {boolean}
 */
export function isSessionAuthError(err) {
  if (!err) return false;
  if (err.isAuthError === true || err.statusCode === 401 || err.status === 401) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  return (
    msg.includes('/login') ||
    msg.includes('kedaluwarsa') ||
    msg.includes('belum terautentikasi')
  );
}

/**
 * Menghasilkan daftar delay kumulatif (ms) untuk staggered start tab paralel.
 * Tab pertama dimulai langsung (0 ms), tab berikutnya bertahap +500..1000 ms.
 *
 * @param {number} count
 * @param {[number, number]} [rangeMs=[500, 1000]]
 * @returns {Array<number>}
 */
export function buildStaggeredDelays(count, [minMs = 500, maxMs = 1000] = [500, 1000]) {
  if (!Number.isFinite(count) || count <= 0) return [];
  const low = Math.max(0, Math.floor(minMs));
  const high = Math.max(low, Math.floor(maxMs));
  const delays = [0];
  for (let i = 1; i < count; i++) {
    const step = low === high ? low : Math.floor(Math.random() * (high - low + 1)) + low;
    delays.push(delays[i - 1] + step);
  }
  return delays;
}

/**
 * Menghasilkan argumen launch Chromium/Chrome yang sesuai sistem operasi.
 * Flag sandbox Linux (--no-sandbox, --disable-setuid-sandbox) hanya dipasang di Linux
 * agar Chrome di Windows tidak memunculkan banner peringatan unsupported command-line flag.
 *
 * @param {Array<string>} [extraArgs=[]]
 * @returns {Array<string>}
 */
export function buildBrowserArgs(extraArgs = []) {
  const platformArgs =
    process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : [];
  return [...platformArgs, ...extraArgs];
}

export const DEFAULT_CHROME_BROWSER_URL = 'http://127.0.0.1:9222';
export const DEFAULT_CHROME_USER_DATA_DIR =
  process.platform === 'win32'
    ? 'C:\\ChromeStockbitProfile'
    : path.join(os.homedir(), '.chrome-stockbit-profile');

/**
 * Membaca direktori profil user Chrome interaktif dari environment.
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @returns {string}
 */
export function getChromeUserDataDir(env = process.env) {
  const raw = env?.CHROME_USER_DATA_DIR;
  return (typeof raw === 'string' ? raw.trim() : '') || DEFAULT_CHROME_USER_DATA_DIR;
}

/**
 * Mengurai nomor port remote debugging dari URL Chrome (default 9222).
 *
 * @param {string} [browserUrl=DEFAULT_CHROME_BROWSER_URL]
 * @returns {number}
 */
export function parseDebugPortFromUrl(browserUrl = DEFAULT_CHROME_BROWSER_URL) {
  try {
    const parsed = new URL(String(browserUrl || DEFAULT_CHROME_BROWSER_URL).trim());
    const portNum = Number(parsed.port);
    if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
      return portNum;
    }
  } catch {
    // Abaikan jika format URL tidak valid
  }
  return 9222;
}

/**
 * Membaca URL remote debugging Chrome dari environment (default: http://127.0.0.1:9222).
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @returns {string}
 */
export function getBrowserConnectUrl(env = process.env) {
  const raw = env?.CHROME_BROWSER_URL;
  return (typeof raw === 'string' ? raw.trim() : '') || DEFAULT_CHROME_BROWSER_URL;
}

/**
 * Memeriksa apakah hostname menunjuk ke loopback lokal (localhost / 127.0.0.1 / ::1).
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  const normalized = String(hostname || '').trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

/**
 * Menyelesaikan endpoint WebSocket CDP untuk browser remote (non-loopback) seperti container `browser`.
 * Chrome remote debugging selalu mengembalikan `webSocketDebuggerUrl` berhost `127.0.0.1`, sehingga
 * perlu di-rewrite agar host & port-nya sesuai dengan `browserURL` tujuan.
 * Mengembalikan `null` untuk endpoint HTTP loopback agar perilaku connect native tetap identik.
 *
 * @param {string} browserURL
 * @param {typeof fetch} [fetchFn=fetch]
 * @returns {Promise<string|null>}
 */
export async function resolveRemoteBrowserWSEndpoint(browserURL, fetchFn = fetch) {
  const trimmed = String(browserURL || '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return trimmed;
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(trimmed);
  } catch {
    return null;
  }

  if (isLoopbackHost(parsedTarget.hostname)) {
    return null;
  }

  const versionEndpoint = `${trimmed.replace(/\/+$/, '')}/json/version`;
  let res;
  try {
    res = await fetchFn(versionEndpoint, { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw new Error(`Gagal membaca ${versionEndpoint}: ${err.message}`);
  }

  if (!res || !res.ok) {
    throw new Error(`Endpoint ${versionEndpoint} merespons HTTP ${res?.status ?? 'error'}`);
  }

  const info = await res.json().catch(() => null);
  const rawWsUrl = info?.webSocketDebuggerUrl;
  if (!rawWsUrl || typeof rawWsUrl !== 'string') {
    throw new Error(`Endpoint ${versionEndpoint} tidak mengembalikan webSocketDebuggerUrl`);
  }

  const rewritten = new URL(rawWsUrl);
  rewritten.protocol = parsedTarget.protocol === 'https:' ? 'wss:' : 'ws:';
  rewritten.hostname = parsedTarget.hostname;
  rewritten.port = parsedTarget.port;
  return rewritten.toString();
}

/**
 * Membuka sesi browser dengan terhubung ke Chrome interaktif aktif via remote debugging.
 *
 * @param {Object} [options={}]
 * @param {string} [options.browserURL]
 * @param {import('puppeteer')} [options.puppeteerClient=puppeteer]
 * @param {typeof fetch} [options.fetchFn=fetch]
 * @returns {Promise<{browser: import('puppeteer').Browser, isConnected: boolean}>}
 */
export async function openBrowserSession({
  browserURL = getBrowserConnectUrl(),
  puppeteerClient = puppeteer,
  fetchFn = fetch,
} = {}) {
  const targetUrl =
    (typeof browserURL === 'string' && browserURL.trim()) ? browserURL.trim() : DEFAULT_CHROME_BROWSER_URL;

  console.log(`🔗 Menghubungkan ke Chrome interaktif via remote debugging: ${targetUrl}`);

  try {
    let connectOptions;
    if (targetUrl.startsWith('ws://') || targetUrl.startsWith('wss://')) {
      connectOptions = { browserWSEndpoint: targetUrl, defaultViewport: null };
    } else {
      const wsEndpoint = await resolveRemoteBrowserWSEndpoint(targetUrl, fetchFn);
      connectOptions = wsEndpoint
        ? { browserWSEndpoint: wsEndpoint, defaultViewport: null }
        : { browserURL: targetUrl, defaultViewport: null };
    }

    const browser = await puppeteerClient.connect(connectOptions);
    return { browser, isConnected: true };
  } catch (err) {
    throw new Error(
      `Gagal terhubung ke Chrome remote debugging (${targetUrl}): ${err.message}. Jalankan 'npm run login' di backend (atau buka Chrome dengan --remote-debugging-port=9222 --user-data-dir="${getChromeUserDataDir()}") lalu login ke Stockbit.`
    );
  }
}

/**
 * Menyiapkan tab baru untuk scraper; viewport dan User-Agent hanya diatur saat launch mandiri
 * agar sesi Chrome asli (mode connect) tetap mempertahankan profil alaminya.
 *
 * @param {import('puppeteer').Browser} browser
 * @param {Object} [options={}]
 * @param {boolean} [options.isConnected=false]
 * @param {{width: number, height: number}|null} [options.viewport]
 * @param {string} [options.userAgent=DEFAULT_SCRAPER_USER_AGENT]
 * @param {boolean} [options.blockHeavyResources=false]
 * @returns {Promise<import('puppeteer').Page>}
 */
export async function setupScraperPage(
  browser,
  {
    isConnected = false,
    viewport = { width: 1920, height: 1080 },
    userAgent = DEFAULT_SCRAPER_USER_AGENT,
    blockHeavyResources = false,
  } = {}
) {
  const page = await browser.newPage();
  if (!isConnected) {
    if (viewport) {
      await page.setViewport(viewport);
    }
    if (userAgent) {
      await page.setUserAgent(userAgent);
    }
  }
  if (blockHeavyResources) {
    await enableHeavyResourceBlocking(page);
  }
  return page;
}

/**
 * Menutup kumpulan tab Puppeteer secara paralel dengan Promise.allSettled.
 *
 * @param {Array<import('puppeteer').Page>} [pages=[]]
 * @returns {Promise<void>}
 */
export async function closePagesCleanly(pages = []) {
  if (!Array.isArray(pages) || pages.length === 0) return;
  const validPages = pages.filter(
    (page) => page && typeof page.close === 'function' && (typeof page.isClosed !== 'function' || !page.isClosed())
  );
  if (validPages.length === 0) return;
  await Promise.allSettled(validPages.map((page) => page.close()));
}

/**
 * Menutup tab sementara lalu memutus koneksi (mode connect) atau menutup browser (mode launch).
 *
 * @param {import('puppeteer').Browser|null} browser
 * @param {boolean} [isConnected=false]
 * @param {Array<import('puppeteer').Page>} [pagesToClose=[]]
 * @returns {Promise<void>}
 */
export async function closeBrowserSession(browser, isConnected = false, pagesToClose = []) {
  await closePagesCleanly(pagesToClose);

  if (!browser) return;

  try {
    if (isConnected) {
      if (typeof browser.disconnect === 'function') {
        browser.disconnect();
      }
    } else if (typeof browser.close === 'function') {
      await browser.close();
    }
  } catch {
    // Abaikan error saat menutup atau memutus koneksi browser
  }
}

/**
 * Memformat baris log ringkasan eksekusi paralel berdasarkan waktu wall-clock end-to-end.
 *
 * @param {Object} stats
 * @returns {string}
 */
export function formatParallelBatchLog({
  modeLabel = 'CAPTURE',
  successCount = 0,
  totalProcessed = 0,
  concurrencyUsed = 0,
  durationSeconds = 0,
  setupDurationSeconds = 0,
  parallelDurationSeconds = 0,
  avgDurationPerSymbolSeconds = 0,
}) {
  const totalStr = Number(durationSeconds || 0).toFixed(2);
  const setupStr = Number(setupDurationSeconds || 0).toFixed(2);
  const parallelStr = Number(parallelDurationSeconds || 0).toFixed(2);
  const avgStr = Number(avgDurationPerSymbolSeconds || 0).toFixed(2);

  if (Number(setupDurationSeconds) > 0) {
    return `\n🏁 [${modeLabel}] Selesai ${successCount}/${totalProcessed} emiten (${concurrencyUsed} tab paralel) | Waktu Total Operasi: ${totalStr} detik (Setup/Watchlist: ${setupStr}s, Eksekusi Paralel: ${parallelStr}s, Efektif: ${avgStr} detik/emiten)`;
  }
  return `\n🏁 [${modeLabel}] Selesai ${successCount}/${totalProcessed} emiten (${concurrencyUsed} tab paralel) | Waktu Total Operasi: ${totalStr} detik (Efektif: ${avgStr} detik/emiten)`;
}

/**
 * Menjalankan pool worker tab paralel yang dapat digunakan ulang (Reusable Tab Worker Pool).
 * Setiap worker membuka tepat 1 tab (dengan staggered start 500-1000 ms), mengonsumsi antrean
 * emiten secara bersama, mengisolasi error per emiten, membatalkan seluruh worker bila sesi 401,
 * dan menutup seluruh tab pekerja di blok try...finally.
 *
 * @param {Object} options
 * @param {Array<string>} options.symbols
 * @param {import('puppeteer').Browser} options.browser
 * @param {boolean} [options.isConnected=false]
 * @param {number} [options.maxConcurrency]
 * @param {{width: number, height: number}|null} [options.viewport]
 * @param {boolean} [options.blockHeavyResources=true]
 * @param {[number, number]} [options.staggerRangeMs=[500, 1000]]
 * @param {[number, number]} [options.betweenTaskDelayRangeMs=[300, 700]]
 * @param {string} [options.modeLabel='CAPTURE']
 * @param {number} [options.batchStartTime]
 * @param {string|null} [options.startedAt]
 * @param {boolean} [options.logSummary=true]
 * @param {boolean} [options.suppressPerSymbolLog=false]
 * @param {Function} [options.setupPageFn=setupScraperPage]
 * @param {(ctx: {page: import('puppeteer').Page, symbol: string, workerId: number, index: number, total: number}) => Promise<any>} options.processSymbol
 * @returns {Promise<Object>}
 */
export async function runParallelTabWorkerPool({
  symbols = [],
  browser,
  isConnected = false,
  maxConcurrency = getMaxConcurrentTabs(),
  viewport = { width: 1920, height: 1080 },
  blockHeavyResources = true,
  staggerRangeMs = captureConfig.capture.staggerRangeMs,
  betweenTaskDelayRangeMs = [300, 700],
  modeLabel = 'CAPTURE',
  batchStartTime = null,
  startedAt = null,
  logSummary = true,
  suppressPerSymbolLog = false,
  setupPageFn = setupScraperPage,
  processSymbol,
}) {
  if (typeof processSymbol !== 'function') {
    throw new Error('processSymbol callback wajib disediakan untuk runParallelTabWorkerPool');
  }

  const effectiveBatchStart = typeof batchStartTime === 'number' ? batchStartTime : performance.now();
  const effectiveStartedAt = startedAt || new Date().toISOString();
  const uniqueSymbols = Array.from(
    new Set(
      (Array.isArray(symbols) ? symbols : [])
        .map((s) => (typeof s === 'string' ? s.toUpperCase().trim() : ''))
        .filter(Boolean)
    )
  );

  const clampedMax = resolveConcurrencyLimit(maxConcurrency, {
    defaultLimit: getMaxConcurrentTabs(),
    min: 1,
    max: HARD_MAX_CONCURRENT_TABS,
  });
  const workerCount = uniqueSymbols.length === 0 ? 0 : Math.min(clampedMax, uniqueSymbols.length);

  const workerPages = [];
  const successList = [];
  const failedList = [];
  let queueIndex = 0;
  let abortedAuthError = null;

  const staggerDelays = buildStaggeredDelays(workerCount, staggerRangeMs);

  const runWorker = async (workerId, staggerDelayMs) => {
    if (staggerDelayMs > 0) {
      await new Promise((r) => setTimeout(r, staggerDelayMs));
    }
    if (abortedAuthError) return;

    let page;
    try {
      page = await setupPageFn(browser, {
        isConnected,
        viewport,
        blockHeavyResources,
      });
      workerPages.push(page);
    } catch (initErr) {
      if (isSessionAuthError(initErr)) {
        initErr.isAuthError = true;
        initErr.statusCode = 401;
        if (!abortedAuthError) {
          abortedAuthError = initErr;
          await closePagesCleanly(workerPages);
        }
        return;
      }
      console.error(`❌ [Worker #${workerId}] Gagal inisialisasi tab pekerja:`, initErr.message);
      return;
    }

    while (!abortedAuthError) {
      const currentIndex = queueIndex;
      if (currentIndex >= uniqueSymbols.length) {
        break;
      }
      queueIndex++;

      const symbol = uniqueSymbols[currentIndex];
      const symbolStart = performance.now();
      console.log(`🔎 [Worker #${workerId}] [${currentIndex + 1}/${uniqueSymbols.length}] Memproses ${symbol}...`);

      try {
        const result = await processSymbol({
          page,
          symbol,
          workerId,
          index: currentIndex,
          total: uniqueSymbols.length,
        });

        const elapsedMs = performance.now() - symbolStart;
        const durationMs = Math.round(elapsedMs);
        const durationSeconds = Number((elapsedMs / 1000).toFixed(2));

        successList.push({
          ...result,
          symbol,
          durationMs,
          durationSeconds,
        });

        if (!suppressPerSymbolLog) {
          console.log(
            `✅ [Worker #${workerId}] ${symbol} berhasil dicatat ke DB (sessionId: ${result?.sessionId ?? '-'}) dalam ${durationSeconds.toFixed(2)} detik`
          );
        }
      } catch (err) {
        const elapsedMs = performance.now() - symbolStart;
        const durationMs = Math.round(elapsedMs);
        const durationSeconds = Number((elapsedMs / 1000).toFixed(2));

        if (isSessionAuthError(err)) {
          err.isAuthError = true;
          err.statusCode = 401;
          if (!abortedAuthError) {
            abortedAuthError = err;
            console.warn(
              `⚠️ [Worker #${workerId}] Sesi Stockbit kedaluwarsa (401) saat memproses ${symbol}. Membatalkan seluruh worker...`
            );
            await closePagesCleanly(workerPages);
          }
          break;
        }

        if (abortedAuthError) {
          break;
        }

        console.error(`❌ [Worker #${workerId}] [${modeLabel} Gagal] ${symbol}: ${err.message}`);
        failedList.push({
          symbol,
          error: err.message,
          durationMs,
          durationSeconds,
        });
      }

      if (!abortedAuthError && queueIndex < uniqueSymbols.length && betweenTaskDelayRangeMs?.[1] > 0) {
        await randomDelay(betweenTaskDelayRangeMs[0], betweenTaskDelayRangeMs[1]);
      }
    }
  };

  const poolStartTime = performance.now();
  const setupElapsedMs = Math.max(0, poolStartTime - effectiveBatchStart);

  try {
    if (workerCount > 0) {
      await Promise.allSettled(
        Array.from({ length: workerCount }, (_, idx) => runWorker(idx + 1, staggerDelays[idx] || 0))
      );
    }
  } finally {
    await closePagesCleanly(workerPages);
  }

  if (abortedAuthError) {
    throw abortedAuthError;
  }

  const poolEndTime = performance.now();
  const finishedAt = new Date().toISOString();
  const parallelElapsedMs = Math.max(0, poolEndTime - poolStartTime);
  const totalElapsedMs = Math.max(0, poolEndTime - effectiveBatchStart);

  const setupDurationMs = Math.round(setupElapsedMs);
  const setupDurationSeconds = Number((setupElapsedMs / 1000).toFixed(2));
  const parallelDurationMs = Math.round(parallelElapsedMs);
  const parallelDurationSeconds = Number((parallelElapsedMs / 1000).toFixed(2));
  const totalDurationMs = Math.round(totalElapsedMs);
  const durationSeconds = Number((totalElapsedMs / 1000).toFixed(2));
  const avgDurationPerSymbolSeconds =
    uniqueSymbols.length > 0 ? Number((totalElapsedMs / 1000 / uniqueSymbols.length).toFixed(2)) : 0;

  if (logSummary) {
    console.log(
      formatParallelBatchLog({
        modeLabel,
        successCount: successList.length,
        totalProcessed: uniqueSymbols.length,
        concurrencyUsed: workerCount,
        durationSeconds,
        setupDurationSeconds,
        parallelDurationSeconds,
        avgDurationPerSymbolSeconds,
      })
    );
  }

  return {
    startedAt: effectiveStartedAt,
    finishedAt,
    concurrencyUsed: workerCount,
    setupDurationMs,
    setupDurationSeconds,
    parallelDurationMs,
    parallelDurationSeconds,
    totalDurationMs,
    durationSeconds,
    avgDurationPerSymbolSeconds,
    totalProcessed: uniqueSymbols.length,
    successCount: successList.length,
    failedCount: failedList.length,
    successList,
    failedList,
  };
}

/**
 * Deteksi path Google Chrome reguler di sistem pengguna (Windows/Linux/Mac)
 * Menggunakan Chrome asli sistem untuk kestabilan dan bypass proteksi automasi
 * @returns {string|undefined}
 */
export function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : null,
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fsSync.existsSync(p)) return p;
    } catch {
      // Abaikan jika tidak ada akses
    }
  }
  return undefined;
}
