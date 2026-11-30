import puppeteer from 'puppeteer';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { findChromeExecutable, buildBrowserArgs } from './browserService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Lokasi default file cookies.json
export const DEFAULT_COOKIES_PATHS = [
  process.env.COOKIES_PATH,
  path.resolve(__dirname, '../../cookies.json'), // backend/cookies.json
  path.resolve(process.cwd(), 'cookies.json'), // root/cookies.json
  path.resolve(process.cwd(), 'backend/cookies.json'),
].filter(Boolean);

/**
 * Normalisasi berbagai format cookies menjadi format array Puppeteer
 * @param {any} data
 * @returns {Array<Object>}
 */
export function normalizeCookies(data) {
  if (!data) return [];

  if (Array.isArray(data)) {
    return data
      .filter((c) => c && c.name && c.value !== undefined)
      .map((c) => ({
        name: String(c.name).trim(),
        value: String(c.value),
        domain: c.domain || '.stockbit.com',
        path: c.path || '/',
        httpOnly: !!c.httpOnly,
        secure: !!c.secure,
      }));
  }

  if (typeof data === 'object' && data !== null) {
    return Object.entries(data).map(([name, value]) => ({
      name: String(name).trim(),
      value: typeof value === 'string' ? value : JSON.stringify(value),
      domain: '.stockbit.com',
      path: '/',
    }));
  }

  if (typeof data === 'string') {
    return data
      .split(';')
      .map((pair) => {
        const idx = pair.indexOf('=');
        if (idx === -1) return null;
        return {
          name: pair.slice(0, idx).trim(),
          value: pair.slice(idx + 1).trim(),
          domain: '.stockbit.com',
          path: '/',
        };
      })
      .filter(Boolean);
  }

  return [];
}

/**
 * Membaca session cookies dari file JSON atau teks
 * @returns {Promise<Array<Object>|null>}
 */
export async function loadCookies() {
  for (const cookiePath of DEFAULT_COOKIES_PATHS) {
    try {
      const content = (await fs.readFile(cookiePath, 'utf-8')).trim();
      if (!content) continue;

      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        parsed = content;
      }

      const normalized = normalizeCookies(parsed);
      if (normalized.length > 0) {
        return normalized;
      }
    } catch {
      // Lanjut
    }
  }

  if (process.env.STOCKBIT_COOKIES) {
    try {
      const envRaw = process.env.STOCKBIT_COOKIES.trim();
      let parsed;
      try {
        parsed = JSON.parse(envRaw);
      } catch {
        parsed = envRaw;
      }
      const normalized = normalizeCookies(parsed);
      if (normalized.length > 0) {
        return normalized;
      }
    } catch {
      // Abaikan
    }
  }

  return null;
}

/**
 * Menerapkan cookies sesi login ke Puppeteer page
 * @param {import('puppeteer').Page} page
 * @returns {Promise<boolean>}
 */
export async function applyCookies(page) {
  const cookies = await loadCookies();
  if (cookies && cookies.length > 0) {
    await page.setCookie(...cookies);
    return true;
  } else {
    console.warn('⚠️ Tidak ada cookies.json yang ditemukan. Puppeteer akan berjalan tanpa login.');
    return false;
  }
}

// Mutex pencegah pembukaan jendela login ganda
let loginInProgressPromise = null;

const AUTH_FLOW_PATH_REGEX =
  /(?:^|\/)(?:login|register|signup|signin|sign-in|sign-up|auth|oauth|sso|otp|verify|verification|2fa|two-factor|mfa|challenge|forgot-password|reset-password|callback)(?:\/|-|$)/i;

/**
 * Memeriksa apakah URL berada pada domain Stockbit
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
 * Memeriksa apakah URL masih berada dalam alur autentikasi (login, register, OTP, 2FA, OAuth)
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
 * Parsing timestamp expired_at (ISO string atau epoch detik/milidetik) ke epoch ms
 * @param {unknown} rawExpiredAt
 * @returns {number|null}
 */
function parseExpiredAtMs(rawExpiredAt) {
  if (typeof rawExpiredAt === 'number' && Number.isFinite(rawExpiredAt)) {
    return rawExpiredAt < 1e12 ? rawExpiredAt * 1000 : rawExpiredAt;
  }
  if (typeof rawExpiredAt === 'string' && rawExpiredAt.trim()) {
    const asNumber = Number(rawExpiredAt);
    if (Number.isFinite(asNumber)) {
      return asNumber < 1e12 ? asNumber * 1000 : asNumber;
    }
    const parsedMs = Date.parse(rawExpiredAt);
    return Number.isFinite(parsedMs) ? parsedMs : null;
  }
  return null;
}

/**
 * Memvalidasi apakah kumpulan cookies browser sudah merepresentasikan sesi login Stockbit yang utuh
 * (bukan cookie pra-OTP seperti sb_is_social_logged_in atau credentialStorage kosong/kedaluwarsa).
 *
 * @param {Array<Object>} cookies
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean}
 */
export function hasValidAuthenticatedCookies(cookies, nowMs = Date.now()) {
  if (!Array.isArray(cookies) || cookies.length === 0) return false;

  const credentialCookie = cookies.find((c) => c && c.name === 'credentialStorage');
  if (credentialCookie) {
    const rawValue = typeof credentialCookie.value === 'string' ? credentialCookie.value.trim() : '';
    if (!rawValue) return false;

    let parsed;
    try {
      parsed = JSON.parse(decodeURIComponent(rawValue));
    } catch {
      try {
        parsed = JSON.parse(rawValue);
      } catch {
        return false;
      }
    }

    const state = parsed?.state ?? parsed;
    const accessToken = state?.access?.token;
    const user = state?.user;

    if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
      return false;
    }

    if (user !== undefined && user !== null && typeof user === 'object') {
      const hasIdentity = Boolean(user.id || user.user_id || user.username || user.email);
      if (!hasIdentity && Object.keys(user).length === 0) {
        return false;
      }
    }

    const expiredAtMs = parseExpiredAtMs(state?.access?.expired_at);
    if (expiredAtMs !== null && expiredAtMs <= nowMs) {
      return false;
    }

    return true;
  }

  // Fallback jika credentialStorage tidak digunakan: wajib ada cookie token non-kosong (bukan sb_is_social_logged_in saja)
  const tokenCookie = cookies.find((c) => c && (c.name === 'token' || c.name === 'access_token'));
  if (!tokenCookie || typeof tokenCookie.value !== 'string') return false;

  const tokenVal = tokenCookie.value.trim().toLowerCase();
  return tokenVal.length > 0 && tokenVal !== 'null' && tokenVal !== 'undefined' && tokenVal !== 'false' && tokenVal !== '0';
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
        // Jika container adalah dialog/form, pastikan container memang memuat input (bukan banner/feed biasa)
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
 * Mendiagnosis kesiapan sesi login pada sebuah page secara terperinci.
 *
 * @param {import('puppeteer').Page} page
 * @returns {Promise<{ready: boolean, reason: string, url: string}>}
 */
export async function inspectPageSessionState(page) {
  const currentUrl = page.url();
  if (isAuthFlowUrl(currentUrl)) {
    return { ready: false, reason: `url_auth_flow (${currentUrl})`, url: currentUrl };
  }

  const currentCookies = await page.cookies();
  if (!hasValidAuthenticatedCookies(currentCookies)) {
    const cookieNames = currentCookies.map((c) => c.name).join(', ') || 'kosong';
    return { ready: false, reason: `cookies_belum_valid (${cookieNames})`, url: currentUrl };
  }

  const hasPrompt = await hasVisibleLoginOrOtpPrompt(page);
  if (hasPrompt) {
    return { ready: false, reason: 'prompt_login_atau_otp_terlihat', url: currentUrl };
  }

  return { ready: true, reason: 'ready', url: currentUrl };
}

/**
 * Mengevaluasi apakah halaman login sudah benar-benar selesai login (URL di luar alur auth/OTP,
 * cookie autentikasi valid, dan tidak ada prompt login/OTP yang tampil di DOM).
 *
 * @param {import('puppeteer').Page} page
 * @returns {Promise<boolean>}
 */
export async function isPageSessionReady(page) {
  const state = await inspectPageSessionState(page);
  return state.ready;
}

/**
 * Mencari page yang siap dari page utama atau tab lain yang dibuka di browser yang sama.
 *
 * @param {import('puppeteer').Page} primaryPage
 * @param {import('puppeteer').Browser|null} browser
 * @returns {Promise<{ready: boolean, page: import('puppeteer').Page, reason: string}>}
 */
async function findReadySessionPage(primaryPage, browser = null) {
  const candidates = [primaryPage];
  if (browser && typeof browser.pages === 'function') {
    try {
      const allPages = await browser.pages();
      for (const p of allPages) {
        if (p && p !== primaryPage && (typeof p.isClosed !== 'function' || !p.isClosed())) {
          candidates.push(p);
        }
      }
    } catch {
      // Abaikan jika gagal membaca daftar tab
    }
  }

  let primaryReason = 'belum_siap';
  for (const candidate of candidates) {
    if (!candidate || (typeof candidate.isClosed === 'function' && candidate.isClosed())) continue;
    const status = await inspectPageSessionState(candidate);
    if (status.ready) {
      return { ready: true, page: candidate, reason: status.reason };
    }
    if (candidate === primaryPage) {
      primaryReason = status.reason;
    }
  }

  return { ready: false, page: primaryPage, reason: primaryReason };
}

/**
 * Menunggu hingga proses login manual (termasuk input OTP/2FA jika diminta) benar-benar selesai
 * dan stabil sebelum cookies disalin dan browser ditutup.
 *
 * @param {import('puppeteer').Page} page
 * @param {Object} [options]
 * @param {import('puppeteer').Browser} [options.browser]
 * @param {number} [options.timeoutMs=300000]
 * @param {number} [options.pollIntervalMs=1500]
 * @param {number} [options.settleDelayMs=1500]
 * @returns {Promise<boolean|import('puppeteer').Page>} mengembalikan page siap (truthy) saat login selesai, atau false jika timeout
 */
export async function waitForLoginCompletion(
  page,
  { browser = null, timeoutMs = 300000, pollIntervalMs = 1500, settleDelayMs = 1500 } = {}
) {
  const startTime = Date.now();
  let lastLoggedReason = null;

  while (Date.now() - startTime < timeoutMs) {
    if ((browser && browser.connected === false) || (typeof page.isClosed === 'function' && page.isClosed())) {
      throw new Error('Jendela browser login ditutup sebelum proses login selesai.');
    }

    try {
      const check = await findReadySessionPage(page, browser);
      if (check.ready) {
        console.log('🎯 Indikasi login selesai terdeteksi! Memverifikasi stabilitas sesi & memastikan tidak ada prompt OTP...');
        await new Promise((r) => setTimeout(r, settleDelayMs));

        if ((browser && browser.connected === false) || (typeof check.page.isClosed === 'function' && check.page.isClosed())) {
          throw new Error('Jendela browser login ditutup sebelum proses login selesai.');
        }

        const recheck = await inspectPageSessionState(check.page);
        if (recheck.ready) {
          return check.page;
        }
        lastLoggedReason = recheck.reason;
        console.log(`⏳ Sesi belum stabil (${recheck.reason}), terus menunggu...`);
      } else if (check.reason !== lastLoggedReason) {
        lastLoggedReason = check.reason;
        console.log(`⏳ Menunggu penyelesaian login (${check.reason})...`);
      }
    } catch (err) {
      const msg = err?.message || '';
      if (
        msg.includes('ditutup sebelum proses login selesai') ||
        msg.includes('Target closed') ||
        msg.includes('Session closed') ||
        msg.includes('Page closed')
      ) {
        throw new Error('Jendela browser login ditutup sebelum proses login selesai.');
      }
      // Abaikan error transien saat halaman sedang navigasi / redirect (mis. Execution context was destroyed)
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  return false;
}

/**
 * Memicu sesi login manual di Chromium (headless: false) dengan mutex pencegah tab ganda.
 * Menyalin dan memperbarui cookies.json secara otomatis saat pengguna menyelesaikan login.
 *
 * @param {string} [targetPath=null]
 * @param {number} [timeoutMs=300000]
 * @returns {Promise<Object>}
 */
export async function promptManualLoginAndRefreshCookies(targetPath = null, timeoutMs = 300000) {
  if (loginInProgressPromise) {
    console.log('⏳ Sesi login manual sedang berlangsung di jendela lain, menunggu...');
    return await loginInProgressPromise;
  }

  loginInProgressPromise = (async () => {
    try {
      return await saveLoginSession(targetPath, timeoutMs);
    } finally {
      loginInProgressPromise = null;
    }
  })();

  return await loginInProgressPromise;
}

/**
 * Memastikan halaman dalam status terautentikasi.
 * Jika terdeteksi redirect ke halaman login/OTP (karena cookies kedaluwarsa atau belum ada),
 * fungsi ini otomatis membuka tab Chromium (headless: false) agar pengguna login manual,
 * langsung menyalin cookies baru ke cookies.json, memasangnya ke page aktif, dan memuat ulang URL target.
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

  console.warn(`\n⚠️ ============================================================`);
  console.warn(`⚠️ Sesi login Stockbit KEDALUWARSA / BELUM LOGIN (Redirect ke: ${currentUrl})`);
  console.warn(`🌐 MEMBUKA TAB CHROMIUM UNTUK LOGIN MANUAL PENGGUNA...`);
  console.warn(`   Silakan lakukan login (termasuk input OTP bila diminta) di jendela browser yang muncul.`);
  console.warn(`   Sistem otomatis mendeteksi login selesai, menyalin cookies, dan memperbarui cookies.json.`);
  console.warn(`============================================================\n`);

  const refreshResult = await promptManualLoginAndRefreshCookies();

  if (refreshResult && refreshResult.cookies && refreshResult.cookies.length > 0) {
    console.log(`✅ Memasang ${refreshResult.cookies.length} cookies baru ke halaman aktif...`);
    await page.setCookie(...refreshResult.cookies);

    console.log(`🔄 Mengulang navigasi ke: ${targetUrl}`);
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });

    const newUrl = page.url();
    if (isAuthFlowUrl(newUrl)) {
      throw new Error(`Gagal autentikasi: Halaman masih dialihkan ke ${newUrl} setelah proses login manual.`);
    }

    console.log(`🎉 Halaman berhasil dimuat dalam status terautentikasi!`);
    return true;
  } else {
    throw new Error('Gagal memperbarui cookies sesi login.');
  }
}

/**
 * Fungsi untuk menyimpan sesi login Stockbit (mode headless: false)
 * Membuka browser Chromium, mendeteksi token auth valid setelah login & OTP selesai,
 * menyalin dan memperbarui file cookies.json secara instan.
 *
 * @param {string} [outputPath] - Jalur file output penyimpanan cookies
 * @param {number} [timeoutMs=300000] - Batas waktu menunggu login (default 5 menit)
 * @returns {Promise<Object>}
 */
export async function saveLoginSession(outputPath = null, timeoutMs = 300000) {
  const targetPath = outputPath || path.resolve(__dirname, '../../cookies.json');
  console.log(`🚀 Meluncurkan browser Chromium untuk login manual ke Stockbit...`);

  const realChromePath = findChromeExecutable();
  if (realChromePath) {
    console.log(`🌐 Menggunakan binary Chrome asli sistem: ${realChromePath}`);
  }

  const browser = await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    executablePath: realChromePath || undefined,
    ignoreDefaultArgs: ['--enable-automation'],
    args: buildBrowserArgs([
      '--start-maximized',
      '--disable-blink-features=AutomationControlled',
    ]),
  });

  try {
    const pages = await browser.pages();
    const page = pages.length > 0 ? pages[0] : await browser.newPage();

    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    console.log(`🔗 Membuka halaman login: https://stockbit.com/login`);
    await page.goto('https://stockbit.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 });

    console.log('⏳ Menunggu login manual di jendela browser yang terbuka (termasuk verifikasi OTP jika diminta)...');
    console.log('   Sistem hanya akan menutup browser setelah sesi token auth valid dan tidak ada prompt OTP.');

    const readyPage = await waitForLoginCompletion(page, { browser, timeoutMs });

    if (!readyPage) {
      throw new Error('Waktu tunggu login habis atau pengguna belum menyelesaikan login.');
    }

    console.log('🎉 Login berhasil terdeteksi! Mengambil dan menyalin seluruh cookies sesi...');
    const targetCookiePage = typeof readyPage === 'object' && typeof readyPage.cookies === 'function' ? readyPage : page;
    const cookies = await targetCookiePage.cookies();

    // 1. Simpan ke targetPath (backend/cookies.json)
    await fs.writeFile(targetPath, JSON.stringify(cookies, null, 2), 'utf-8');
    console.log(`💾 ${cookies.length} cookie berhasil disimpan ke: ${targetPath}`);

    // 2. Sinkronkan juga ke lokasi cookies lainnya jika ada
    const rootCookiesPath = path.resolve(__dirname, '../../../cookies.json');
    try {
      if (fsSync.existsSync(path.dirname(rootCookiesPath))) {
        await fs.writeFile(rootCookiesPath, JSON.stringify(cookies, null, 2), 'utf-8');
      }
    } catch {}

    return {
      success: true,
      message: 'Sesi login berhasil disimpan dan diperbarui ke cookies.json',
      cookiesCount: cookies.length,
      savedPath: targetPath,
      cookies,
    };
  } finally {
    await browser.close();
    console.log('🔒 Browser login manual Chromium berhasil ditutup.');
  }
}
