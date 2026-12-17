import fs from 'fs/promises';
import { spawn } from 'child_process';
import puppeteer from 'puppeteer';
import {
  findChromeExecutable,
  getBrowserConnectUrl,
  getChromeUserDataDir,
  isLoopbackHost,
  parseDebugPortFromUrl,
  resolveRemoteBrowserWSEndpoint,
} from './browserService.js';

export const DEFAULT_STOCKBIT_LOGIN_URL = 'https://stockbit.com/login';

// Mutex pencegah pembukaan sesi login interaktif ganda secara bersamaan
let loginInProgressPromise = null;

const AUTH_FLOW_PATH_REGEX =
  /(?:^|\/)(?:login|register|signup|signin|sign-in|sign-up|auth|oauth|sso|otp|verify|verification|2fa|two-factor|mfa|challenge|forgot-password|reset-password|callback)(?:\/|-|$)/i;

/**
 * Memeriksa apakah URL berada pada domain Stockbit.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isStockbitUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === 'stockbit.com' || host.endsWith('.stockbit.com');
  } catch {
    return false;
  }
}

/**
 * Memeriksa apakah URL masih berada dalam alur autentikasi (login, register, OTP, 2FA, OAuth).
 * Memeriksa pathname saja agar query parameter seperti ?redirect=/watchlist tidak mengecoh deteksi.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isAuthFlowUrl(url) {
  if (!url || typeof url !== 'string') return true;
  if (url === 'about:blank') return true;

  if (!isStockbitUrl(url)) {
    return true;
  }

  try {
    const parsed = new URL(url);
    return AUTH_FLOW_PATH_REGEX.test(parsed.pathname || '/');
  } catch {
    return true;
  }
}

/**
 * Memeriksa DOM halaman aktif apakah masih menampilkan form login atau input/modal OTP.
 *
 * @param {import('puppeteer').Page} page
 * @returns {Promise<boolean>} true jika masih ada prompt login/OTP atau halaman masih loading
 */
export async function hasVisibleLoginOrOtpPrompt(page) {
  if (!page || typeof page.evaluate !== 'function') return false;

  return await page.evaluate(() => {
    if (!document || !document.body || document.readyState === 'loading') {
      return true;
    }

    const hasVisibleElement = (el) => {
      if (!el) return false;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    };

    const isVisibleAuthInput = (el) => {
      if (!hasVisibleElement(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 16 && rect.height >= 16;
    };

    const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]'));
    if (passwordInputs.some(isVisibleAuthInput)) {
      return true;
    }

    const otpInputs = Array.from(
      document.querySelectorAll(
        'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[placeholder*="otp" i], input[aria-label*="otp" i], input[name*="verification" i], input[id*="verification" i]'
      )
    );
    if (otpInputs.some(isVisibleAuthInput)) {
      return true;
    }

    const singleCharInputs = Array.from(document.querySelectorAll('input[maxlength="1"]')).filter(isVisibleAuthInput);
    if (singleCharInputs.length >= 4) {
      return true;
    }

    const visibleAuthTextInputs = Array.from(
      document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="search"])')
    ).filter(isVisibleAuthInput);

    if (visibleAuthTextInputs.length > 0) {
      const otpTextPattern =
        /(kode\s*otp|masukkan\s*(kode\s*)?otp|verifikasi\s*otp|otp\s*code|enter\s*(the\s*)?otp|one[- ]time\s*password|two[- ]factor|2fa|authenticator\s*code|kode\s*verifikasi|verification\s*code|masukkan\s*kode\s*verifikasi|verifikasi\s*2\s*langkah|2-step\s*verification)/i;
      const promptContainers = Array.from(document.querySelectorAll('[role="dialog"], .ant-modal, form, h1, h2, h3, h4'));
      for (const container of promptContainers) {
        if (!hasVisibleElement(container)) continue;
        if (container.matches('[role="dialog"], .ant-modal, form')) {
          const hasInputInside = Array.from(
            container.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="search"])')
          ).some(isVisibleAuthInput);
          if (!hasInputInside) continue;
        }
        const text = (container.innerText || container.textContent || '').trim();
        if (text && text.length <= 1500 && otpTextPattern.test(text)) {
          return true;
        }
      }
    }

    return false;
  });
}

/**
 * Memastikan halaman di Chrome interaktif dalam status terautentikasi.
 * Jika dialihkan ke halaman login/OTP, langsung melempar auth error HTTP 401.
 *
 * @param {import('puppeteer').Page} page
 * @param {string} targetUrl
 * @returns {Promise<boolean>}
 */
export async function ensurePageAuthenticated(page, targetUrl) {
  const currentUrl = page.url();
  if (!currentUrl || currentUrl === 'about:blank') {
    return true;
  }

  if (!isAuthFlowUrl(currentUrl)) {
    return true;
  }

  console.warn(
    `⚠️ Sesi login Stockbit di Chrome interaktif kedaluwarsa atau belum terautentikasi (dialihkan ke: ${currentUrl}, target: ${targetUrl}).`
  );

  const authError = new Error(
    `Sesi login Stockbit di Chrome interaktif kedaluwarsa atau belum terautentikasi (dialihkan ke: ${currentUrl}). Silakan login kembali di jendela Chrome Stockbit atau jalankan 'npm run login'.`
  );
  authError.isAuthError = true;
  authError.statusCode = 401;
  throw authError;
}

/**
 * Memeriksa apakah Chrome interaktif dengan remote debugging sudah aktif dan merespons.
 *
 * @param {string} [browserUrl=getBrowserConnectUrl()]
 * @param {typeof fetch} [fetchFn=fetch]
 * @returns {Promise<{ available: boolean, browserURL: string, info?: Object }>}
 */
export async function checkInteractiveChromeAvailable(
  browserUrl = getBrowserConnectUrl(),
  fetchFn = fetch
) {
  const trimmedUrl = String(browserUrl || '').trim();
  if (!trimmedUrl) {
    return { available: false, browserURL: '' };
  }

  if (trimmedUrl.startsWith('ws://') || trimmedUrl.startsWith('wss://')) {
    return { available: true, browserURL: trimmedUrl };
  }

  const versionEndpoint = `${trimmedUrl.replace(/\/+$/, '')}/json/version`;
  try {
    const res = await fetchFn(versionEndpoint, { signal: AbortSignal.timeout(2000) });
    if (!res || !res.ok) {
      return { available: false, browserURL: trimmedUrl };
    }
    const info = await res.json().catch(() => null);
    return { available: true, browserURL: trimmedUrl, info };
  } catch {
    return { available: false, browserURL: trimmedUrl };
  }
}

/**
 * Meluncurkan Google Chrome interaktif (profil persisten + remote debugging) ke halaman login Stockbit,
 * atau membuka tab login Stockbit baru jika jendela Chrome interaktif tersebut sudah aktif.
 *
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function openInteractiveLoginSession({
  browserURL = getBrowserConnectUrl(),
  userDataDir = getChromeUserDataDir(),
  loginUrl = DEFAULT_STOCKBIT_LOGIN_URL,
  executablePath = null,
  puppeteerClient = puppeteer,
  spawnFn = spawn,
  fetchFn = fetch,
  waitTimeoutMs = 15000,
  pollIntervalMs = 400,
} = {}) {
  if (loginInProgressPromise) {
    console.log('⏳ Pembukaan sesi login Chrome interaktif sedang berlangsung, menunggu...');
    return await loginInProgressPromise;
  }

  loginInProgressPromise = (async () => {
    const status = await checkInteractiveChromeAvailable(browserURL, fetchFn);

    if (status.available) {
      console.log(`🔗 Chrome interaktif sudah aktif di ${browserURL}. Membuka tab login Stockbit...`);
      let connectOptions;
      if (browserURL.startsWith('ws://') || browserURL.startsWith('wss://')) {
        connectOptions = { browserWSEndpoint: browserURL, defaultViewport: null };
      } else {
        const wsEndpoint = await resolveRemoteBrowserWSEndpoint(browserURL, fetchFn);
        connectOptions = wsEndpoint
          ? { browserWSEndpoint: wsEndpoint, defaultViewport: null }
          : { browserURL, defaultViewport: null };
      }

      const browser = await puppeteerClient.connect(connectOptions);
      try {
        const page = await browser.newPage();
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (typeof page.bringToFront === 'function') {
          await page.bringToFront();
        }
      } finally {
        if (typeof browser.disconnect === 'function') {
          browser.disconnect();
        }
      }

      return {
        success: true,
        alreadyRunning: true,
        browserURL,
        userDataDir,
        loginUrl,
        message:
          'Tab login Stockbit berhasil dibuka di jendela Google Chrome interaktif yang sedang aktif. Silakan selesaikan login (termasuk OTP jika diminta) dan biarkan Chrome tetap terbuka.',
      };
    }

    let isRemoteTarget = false;
    try {
      const parsedTarget = new URL(browserURL);
      isRemoteTarget = !isLoopbackHost(parsedTarget.hostname);
    } catch {
      isRemoteTarget = false;
    }

    if (isRemoteTarget) {
      throw new Error(
        `Browser remote interaktif di ${browserURL} belum dapat dijangkau. Pastikan service 'browser' aktif ('docker compose ps') lalu buka antarmuka noVNC di http://localhost:6080 untuk login Stockbit.`
      );
    }

    const chromeBin = executablePath || findChromeExecutable();
    if (!chromeBin) {
      throw new Error(
        'Executable Google Chrome/Chromium tidak ditemukan di sistem. Instal Google Chrome atau atur CHROME_BIN di file backend/.env.'
      );
    }

    await fs.mkdir(userDataDir, { recursive: true });
    const port = parseDebugPortFromUrl(browserURL);

    console.log(`🚀 Meluncurkan Google Chrome interaktif pada port ${port} (profil: ${userDataDir})...`);
    const child = spawnFn(
      chromeBin,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--start-maximized',
        loginUrl,
      ],
      { detached: true, stdio: 'ignore' }
    );
    child?.unref?.();

    const deadline = Date.now() + waitTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const check = await checkInteractiveChromeAvailable(browserURL, fetchFn);
      if (check.available) {
        ready = true;
        break;
      }
    }

    if (!ready) {
      throw new Error(
        `Chrome diluncurkan tetapi remote debugging belum merespons di ${browserURL} dalam ${Math.round(waitTimeoutMs / 1000)} detik. Pastikan tidak ada proses Chrome lain yang mengunci profil ${userDataDir}.`
      );
    }

    return {
      success: true,
      alreadyRunning: false,
      browserURL,
      userDataDir,
      loginUrl,
      message:
        'Google Chrome interaktif berhasil diluncurkan ke halaman login Stockbit. Silakan login (termasuk OTP jika diminta) dan biarkan jendela Chrome tetap terbuka.',
    };
  })();

  try {
    return await loginInProgressPromise;
  } finally {
    loginInProgressPromise = null;
  }
}
