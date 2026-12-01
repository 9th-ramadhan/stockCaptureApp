import fsSync from 'fs';
import path from 'path';
import puppeteer from 'puppeteer';

export const DEFAULT_SCRAPER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

/**
 * Membaca URL remote debugging Chrome dari environment (misal: http://127.0.0.1:9222).
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @returns {string}
 */
export function getBrowserConnectUrl(env = process.env) {
  const raw = env?.CHROME_BROWSER_URL;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Membuka sesi browser dengan cara terhubung ke Chrome aktif (jika CHROME_BROWSER_URL diset)
 * atau meluncurkan instance Chromium/Chrome baru.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.headless=true]
 * @param {Array<string>} [options.extraArgs=[]]
 * @param {string} [options.executablePath]
 * @param {string} [options.browserURL]
 * @param {import('puppeteer')} [options.puppeteerClient=puppeteer]
 * @returns {Promise<{browser: import('puppeteer').Browser, isConnected: boolean}>}
 */
export async function openBrowserSession({
  headless = true,
  extraArgs = [],
  executablePath,
  browserURL = getBrowserConnectUrl(),
  puppeteerClient = puppeteer,
} = {}) {
  const targetUrl = typeof browserURL === 'string' ? browserURL.trim() : '';
  if (targetUrl) {
    console.log(`🔗 Menghubungkan ke Chrome aktif via remote debugging: ${targetUrl}`);
    const connectOptions =
      targetUrl.startsWith('ws://') || targetUrl.startsWith('wss://')
        ? { browserWSEndpoint: targetUrl, defaultViewport: null }
        : { browserURL: targetUrl, defaultViewport: null };

    try {
      const browser = await puppeteerClient.connect(connectOptions);
      return { browser, isConnected: true };
    } catch (err) {
      throw new Error(
        `Gagal terhubung ke Chrome remote debugging (${targetUrl}): ${err.message}. Pastikan Chrome dijalankan dengan --remote-debugging-port=9222 dan --user-data-dir.`
      );
    }
  }

  const browser = await puppeteerClient.launch({
    headless: headless ? 'new' : false,
    executablePath: executablePath || undefined,
    args: buildBrowserArgs(extraArgs),
  });
  return { browser, isConnected: false };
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
 * @returns {Promise<import('puppeteer').Page>}
 */
export async function setupScraperPage(
  browser,
  { isConnected = false, viewport = { width: 1920, height: 1080 }, userAgent = DEFAULT_SCRAPER_USER_AGENT } = {}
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
  return page;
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
  for (const page of pagesToClose) {
    if (page && typeof page.isClosed === 'function' && !page.isClosed()) {
      try {
        await page.close();
      } catch {
        // Abaikan error saat menutup tab sementara
      }
    }
  }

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
