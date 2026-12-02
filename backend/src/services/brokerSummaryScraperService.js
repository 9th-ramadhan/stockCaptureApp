import { performance } from 'perf_hooks';
import { saveStockCapture } from '../models/stockModel.js';
import { parseAbbreviatedNumber, parseTradeDate, randomDelay, isValidSqlDate } from '../utils/formatters.js';
import { validateAndResolveDateRange, getWitaDateString } from '../utils/marketScheduleHelper.js';
import { applyCookies, ensurePageAuthenticated, isAuthFlowUrl } from './authCookieService.js';
import {
  openBrowserSession,
  setupScraperPage,
  closeBrowserSession,
  closePagesCleanly,
  getMaxConcurrentTabs,
  isSessionAuthError,
  runParallelTabWorkerPool,
  formatParallelBatchLog,
} from './browserService.js';
import { getWatchlistSymbols } from './orderbookScraperService.js';

/**
 * Normalisasi kategori broker dari API maupun DOM Stockbit.
 * @param {string} rawType
 * @returns {'LOCAL'|'FOREIGN'|'GOVERNMENT'|'UNKNOWN'}
 */
function normalizeBrokerCategory(rawType) {
  const val = String(rawType || '').toLowerCase();
  if (val.includes('foreign') || val.includes('asing') || val.includes('red') || val.includes('orange')) {
    return 'FOREIGN';
  }
  if (val.includes('local') || val.includes('lokal') || val.includes('domestic')) {
    return 'LOCAL';
  }
  if (val.includes('gov') || val.includes('pemerintah') || val.includes('bumn')) {
    return 'GOVERNMENT';
  }
  return 'UNKNOWN';
}

/**
 * Menggabungkan item buyer dan seller menjadi array broker terstruktur.
 * @param {Array<Object>} rawBuyerItems
 * @param {Array<Object>} rawSellerItems
 * @returns {Array<Object>}
 */
function mergeBuyerSellerBrokers(rawBuyerItems = [], rawSellerItems = []) {
  const brokerMap = new Map();

  for (const item of rawBuyerItems) {
    const code = item.brokerCode;
    if (!code) continue;
    const existing = brokerMap.get(code) || {
      brokerCode: code,
      category: item.category || 'UNKNOWN',
      buyLot: 0,
      buyValue: 0,
      avgBuyPrice: 0,
      sellLot: 0,
      sellValue: 0,
      avgSellPrice: 0,
    };
    existing.buyLot = Math.round(parseAbbreviatedNumber(item.buyLot));
    existing.buyValue = parseAbbreviatedNumber(item.buyValue);
    existing.avgBuyPrice = parseAbbreviatedNumber(item.avgBuyPrice);
    if (item.category && item.category !== 'UNKNOWN') existing.category = item.category;
    brokerMap.set(code, existing);
  }

  for (const item of rawSellerItems) {
    const code = item.brokerCode;
    if (!code) continue;
    const existing = brokerMap.get(code) || {
      brokerCode: code,
      category: item.category || 'UNKNOWN',
      buyLot: 0,
      buyValue: 0,
      avgBuyPrice: 0,
      sellLot: 0,
      sellValue: 0,
      avgSellPrice: 0,
    };
    existing.sellLot = Math.round(parseAbbreviatedNumber(item.sellLot));
    existing.sellValue = parseAbbreviatedNumber(item.sellValue);
    existing.avgSellPrice = parseAbbreviatedNumber(item.avgSellPrice);
    if (item.category && item.category !== 'UNKNOWN' && existing.category === 'UNKNOWN') {
      existing.category = item.category;
    }
    brokerMap.set(code, existing);
  }

  return Array.from(brokerMap.values());
}

/**
 * Mem-parsing payload JSON response API Broker Summary (marketdetectors) Stockbit secara defensif.
 *
 * @param {any} payload
 * @returns {{ broksumList: Array<Object>, hasExplicitEmptyData: boolean }}
 */
export function parseBroksumApiResponse(payload) {
  if (!payload || typeof payload !== 'object') {
    return { broksumList: [], hasExplicitEmptyData: false };
  }

  const root = payload.data || payload;
  const summary = root.broker_summary || root;
  const rawBuys = Array.isArray(summary?.brokers_buy) ? summary.brokers_buy : [];
  const rawSells = Array.isArray(summary?.brokers_sell) ? summary.brokers_sell : [];

  const hasExplicitEmptyData =
    (summary && (Array.isArray(summary.brokers_buy) || Array.isArray(summary.brokers_sell))) ||
    Boolean(root?.from && root?.to);

  const buyerItems = rawBuys
    .map((b) => {
      const code = String(b.netbs_broker_code || b.broker_code || b.code || '')
        .replace(/[^A-Za-z0-9]/g, '')
        .toUpperCase();
      if (!code || code.length < 2 || code.length > 5) return null;
      return {
        brokerCode: code,
        category: normalizeBrokerCategory(b.type || b.broker_type || b.category),
        buyLot: b.blot ?? b.buy_lot ?? b.lot ?? 0,
        buyValue: b.bval ?? b.buy_value ?? b.val ?? 0,
        avgBuyPrice: b.netbs_buy_avg_price ?? b.avg_buy_price ?? b.avg ?? 0,
      };
    })
    .filter(Boolean);

  const sellerItems = rawSells
    .map((s) => {
      const code = String(s.netbs_broker_code || s.broker_code || s.code || '')
        .replace(/[^A-Za-z0-9]/g, '')
        .toUpperCase();
      if (!code || code.length < 2 || code.length > 5) return null;
      return {
        brokerCode: code,
        category: normalizeBrokerCategory(s.type || s.broker_type || s.category),
        sellLot: s.slot ?? s.sell_lot ?? s.lot ?? 0,
        sellValue: s.sval ?? s.sell_value ?? s.val ?? 0,
        avgSellPrice: s.netbs_sell_avg_price ?? s.avg_sell_price ?? s.avg ?? 0,
      };
    })
    .filter(Boolean);

  return {
    broksumList: mergeBuyerSellerBrokers(buyerItems, sellerItems),
    hasExplicitEmptyData: Boolean(hasExplicitEmptyData),
  };
}

/**
 * Mengekstrak state DOM kartu Broker Summary saat ini pada halaman emiten aktif.
 *
 * @param {import('puppeteer').Page} page
 * @returns {Promise<Object>}
 */
async function extractBroksumFromCurrentDom(page) {
  const rawData = await page.evaluate(() => {
    const main = document.querySelector('main#main-container') || document.body;
    let lastPriceRaw = '0';
    let priceChangePctRaw = '0';
    let rawTradeDate = '';
    let hasNoDataText = false;
    let isLoading = false;
    const rawBuyerItems = [];
    const rawSellerItems = [];

    // 1. Ambil Header Harga dan Persentase Perubahan di atas halaman
    const priceRegex = /([0-9.,]+)\s+([+-]?[0-9.,]+)\s+\(([+-]?[0-9.,]+%)\)/;
    const bodyText = main.innerText || '';
    const matchHeader = bodyText.match(priceRegex);
    if (matchHeader) {
      lastPriceRaw = matchHeader[1];
      priceChangePctRaw = matchHeader[3];
    }

    // 2. Temukan container Broker Summary
    const allContainers = Array.from(main.querySelectorAll('div, section, table'));
    const broksumContainer = allContainers.find((el) => {
      const text = el.innerText || '';
      return (
        text.includes('Broker Summary') &&
        ((text.includes('BY') || text.includes('B.val')) && (text.includes('SL') || text.includes('S.val')) ||
          /no\s+data|tidak\s+ada\s+data|empty/i.test(text)) &&
        text.length < 9000
      );
    });

    if (broksumContainer) {
      const bText = broksumContainer.innerText || '';
      hasNoDataText = /\b(no\s+data|tidak\s+ada\s+data|data\s+kosong|no\s+transactions)\b/i.test(bText);
      isLoading = Boolean(
        broksumContainer.querySelector('.ant-spin-spinning, [aria-busy="true"], [class*="skeleton" i]')
      );

      const inputValues = Array.from(broksumContainer.querySelectorAll('input'))
        .map((el) => el.value || '')
        .filter(Boolean)
        .join(' ');
      const dateSourceText = `${bText}\n${inputValues}`;

      const textDateMatch = dateSourceText.match(
        /\b(0?[1-9]|[12]\d|3[01])[ \t]+(Jan(?:uari|uary)?|Feb(?:ruari|ruary)?|Mar(?:et|ch)?|Apr(?:il)?|Mei|May|Jun(?:i|e)?|Jul(?:i|y)?|Agu(?:stus)?|Ags|Aug(?:ust)?|Sep(?:t|tember)?|Okt(?:ober)?|Oct(?:ober)?|Nov(?:ember)?|Des(?:ember)?|Dec(?:ember)?)[ \t]+((?:19|20)\d{2}|\d{2})\b/i
      );
      if (textDateMatch) {
        rawTradeDate = textDateMatch[0];
      } else {
        const numericDateMatch = dateSourceText.match(
          /\b(\d{4}-\d{2}-\d{2}|(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])\/(?:(?:19|20)\d{2}|\d{2}))\b/
        );
        if (numericDateMatch) {
          rawTradeDate = numericDateMatch[1];
        }
      }

      const detectCategory = (el) => {
        if (!el) return 'UNKNOWN';
        const className = (el.className || '').toLowerCase();
        const color = (el.style?.color || '').toLowerCase();
        if (className.includes('foreign') || color.includes('red') || color.includes('orange')) return 'FOREIGN';
        if (className.includes('local') || className.includes('domestic')) return 'LOCAL';
        if (className.includes('gov') || className.includes('bumn')) return 'GOVERNMENT';
        return 'UNKNOWN';
      };

      // Cek baris 8 kolom
      const candidateRows = Array.from(broksumContainer.querySelectorAll('tr, div[class*="row"]'));
      for (const row of candidateRows) {
        const cells = Array.from(row.querySelectorAll('td, div[class*="col"], div'))
          .map((c) => ({ text: (c.innerText || '').trim(), element: c }))
          .filter((c) => c.text.length > 0 && c.text.length < 30);

        const texts = cells.map((c) => c.text);
        if (texts.length >= 8) {
          if (texts[0].toUpperCase() === 'BY' || texts[4]?.toUpperCase() === 'SL') continue;
          if (texts.join(' ').toLowerCase().includes('total')) continue;

          const buyerCode = texts[0].replace(/[^A-Za-z0-9]/g, '').toUpperCase();
          if (buyerCode.length >= 2 && buyerCode.length <= 5) {
            rawBuyerItems.push({
              brokerCode: buyerCode,
              category: detectCategory(cells[0]?.element),
              buyValue: texts[1] || '0',
              buyLot: texts[2] || '0',
              avgBuyPrice: texts[3] || '0',
            });
          }

          const sellerCode = texts[4].replace(/[^A-Za-z0-9]/g, '').toUpperCase();
          if (sellerCode.length >= 2 && sellerCode.length <= 5) {
            rawSellerItems.push({
              brokerCode: sellerCode,
              category: detectCategory(cells[4]?.element),
              sellValue: texts[5] || '0',
              sellLot: texts[6] || '0',
              avgSellPrice: texts[7] || '0',
            });
          }
        }
      }

      // Fallback format 2 sub-panel terpisah
      if (rawBuyerItems.length === 0 && rawSellerItems.length === 0) {
        const buyerSub = Array.from(broksumContainer.querySelectorAll('div, table')).find((el) => {
          const t = el.innerText || '';
          return t.includes('BY') && t.includes('B.val') && !t.includes('SL');
        });
        const sellerSub = Array.from(broksumContainer.querySelectorAll('div, table')).find((el) => {
          const t = el.innerText || '';
          return t.includes('SL') && t.includes('S.val') && !t.includes('BY');
        });

        if (buyerSub) {
          const bRows = Array.from(buyerSub.querySelectorAll('tr, div[class*="row"]'));
          for (const r of bRows) {
            const cols = Array.from(r.querySelectorAll('td, div')).map((c) => (c.innerText || '').trim()).filter(Boolean);
            if (cols.length >= 4 && cols[0].toUpperCase() !== 'BY' && !cols.join(' ').toLowerCase().includes('total')) {
              const code = cols[0].replace(/[^A-Za-z0-9]/g, '').toUpperCase();
              if (code.length >= 2 && code.length <= 5) {
                rawBuyerItems.push({
                  brokerCode: code,
                  category: 'UNKNOWN',
                  buyValue: cols[1] || '0',
                  buyLot: cols[2] || '0',
                  avgBuyPrice: cols[3] || '0',
                });
              }
            }
          }
        }

        if (sellerSub) {
          const sRows = Array.from(sellerSub.querySelectorAll('tr, div[class*="row"]'));
          for (const r of sRows) {
            const cols = Array.from(r.querySelectorAll('td, div')).map((c) => (c.innerText || '').trim()).filter(Boolean);
            if (cols.length >= 4 && cols[0].toUpperCase() !== 'SL' && !cols.join(' ').toLowerCase().includes('total')) {
              const code = cols[0].replace(/[^A-Za-z0-9]/g, '').toUpperCase();
              if (code.length >= 2 && code.length <= 5) {
                rawSellerItems.push({
                  brokerCode: code,
                  category: 'UNKNOWN',
                  sellValue: cols[1] || '0',
                  sellLot: cols[2] || '0',
                  avgSellPrice: cols[3] || '0',
                });
              }
            }
          }
        }
      }
    }

    return {
      lastPriceRaw,
      priceChangePctRaw,
      rawTradeDate,
      hasNoDataText,
      isLoading,
      rawBuyerItems,
      rawSellerItems,
    };
  });

  const formattedBroksum = mergeBuyerSellerBrokers(rawData.rawBuyerItems, rawData.rawSellerItems);
  const lastPrice = Math.round(parseAbbreviatedNumber(rawData.lastPriceRaw));
  let priceChangePct = 0;
  if (rawData.priceChangePctRaw) {
    const cleanedPct = rawData.priceChangePctRaw.replace(/[^0-9.-]/g, '');
    priceChangePct = parseFloat(cleanedPct) || 0;
  }

  const fingerprint = `${rawData.rawTradeDate}|${rawData.hasNoDataText}|${rawData.rawBuyerItems
    .slice(0, 3)
    .map((b) => `${b.brokerCode}:${b.buyValue}`)
    .join(',')}|${rawData.rawSellerItems
    .slice(0, 3)
    .map((s) => `${s.brokerCode}:${s.sellValue}`)
    .join(',')}`;

  return {
    lastPrice: lastPrice > 0 ? lastPrice : null,
    priceChangePct: isNaN(priceChangePct) ? 0 : priceChangePct,
    rawTradeDate: rawData.rawTradeDate,
    hasNoDataText: rawData.hasNoDataText,
    isLoading: rawData.isLoading,
    broksumList: formattedBroksum,
    fingerprint,
  };
}

/**
 * Membuka halaman emiten SEKALI pada tab worker dan menangkap template API Broksum Stockbit jika ada.
 *
 * @param {import('puppeteer').Page} page
 * @param {string} symbol
 * @returns {Promise<{ capturedApiTemplate: { url: string, headers: Record<string, string> }|null, headerPrice: { lastPrice: number|null, priceChangePct: number } }>}
 */
export async function openSymbolPageForBroksum(page, symbol) {
  const stockCode = symbol.toUpperCase().trim();
  const url = `https://stockbit.com/symbol/${stockCode}`;
  let capturedApiTemplate = null;

  const onRequest = (req) => {
    try {
      const reqUrl = typeof req.url === 'function' ? req.url() : '';
      if (
        !capturedApiTemplate &&
        reqUrl.includes('marketdetectors') &&
        reqUrl.toUpperCase().includes(`/${stockCode}`)
      ) {
        const headers = typeof req.headers === 'function' ? req.headers() : {};
        const forwardHeaders = {};
        if (headers.authorization) forwardHeaders.authorization = headers.authorization;
        if (headers['x-api-key']) forwardHeaders['x-api-key'] = headers['x-api-key'];
        capturedApiTemplate = { url: reqUrl, headers: forwardHeaders };
      }
    } catch {
      // Abaikan error inspeksi request
    }
  };

  if (typeof page.on === 'function') {
    page.on('request', onRequest);
  }

  try {
    console.log(`🔍 [Broksum Historis] Membuka tab emiten ${stockCode} sekali: ${url}`);
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    if (isAuthFlowUrl(page.url())) {
      await ensurePageAuthenticated(page, url);
    }

    try {
      await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
    } catch {
      if (isAuthFlowUrl(page.url())) {
        await ensurePageAuthenticated(page, url);
        await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
      }
    }

    await page.evaluate(() => {
      window.scrollBy(0, 800);
      const mainContainer = document.querySelector('main#main-container');
      if (mainContainer) mainContainer.scrollTop = 800;
    });

    await new Promise((r) => setTimeout(r, 1200));
    const initialSnap = await extractBroksumFromCurrentDom(page);

    return {
      capturedApiTemplate,
      headerPrice: {
        lastPrice: initialSnap.lastPrice,
        priceChangePct: initialSnap.priceChangePct,
      },
    };
  } finally {
    if (typeof page.off === 'function') {
      page.off('request', onRequest);
    } else if (typeof page.removeListener === 'function') {
      page.removeListener('request', onRequest);
    }
  }
}

/**
 * Mengambil Broker Summary untuk 1 tanggal spesifik (From = targetDate, To = targetDate)
 * pada tab emiten yang SUDAH terbuka tanpa me-reload halaman dari awal.
 *
 * @param {import('puppeteer').Page} page
 * @param {string} symbol
 * @param {string} targetDate - Format YYYY-MM-DD
 * @param {Object} [context={}]
 * @param {{ url: string, headers: Record<string, string> }|null} [context.capturedApiTemplate=null]
 * @param {{ lastPrice: number|null, priceChangePct: number }|null} [context.headerPrice=null]
 * @returns {Promise<Object>}
 */
export async function extractBrokerSummaryForDate(
  page,
  symbol,
  targetDate,
  { capturedApiTemplate = null, headerPrice = null } = {}
) {
  const stockCode = symbol.toUpperCase().trim();
  const prevSnapshot = await extractBroksumFromCurrentDom(page);

  let interceptedApiData = null;
  let authStatusError = null;

  const onResponse = async (res) => {
    try {
      const resUrl = typeof res.url === 'function' ? res.url() : '';
      if (!resUrl.includes('marketdetectors') || !resUrl.toUpperCase().includes(`/${stockCode}`)) {
        return;
      }
      const matchesDate = resUrl.includes(`from=${targetDate}`) && resUrl.includes(`to=${targetDate}`);
      if (!matchesDate) return;

      const status = typeof res.status === 'function' ? res.status() : 200;
      if (status === 401 || status === 403) {
        const err = new Error(`Sesi Stockbit kedaluwarsa (HTTP ${status}) saat mengambil Broksum ${stockCode} ${targetDate}`);
        err.isAuthError = true;
        err.statusCode = 401;
        authStatusError = err;
        return;
      }
      if (status === 200 && typeof res.json === 'function') {
        const json = await res.json();
        interceptedApiData = parseBroksumApiResponse(json);
      }
    } catch {
      // Abaikan error parsing response sekunder
    }
  };

  if (typeof page.on === 'function') {
    page.on('response', onResponse);
  }

  try {
    // 1. Ubah input tanggal From & To pada card Broker Summary ke targetDate
    const dateUpdateInfo = await page.evaluate((dateVal) => {
      const main = document.querySelector('main#main-container') || document.body;
      const allContainers = Array.from(main.querySelectorAll('div, section, table'));
      const broksumContainer = allContainers.find((el) => {
        const text = el.innerText || '';
        return text.includes('Broker Summary') && text.length < 9000;
      });
      if (!broksumContainer) return { updatedInputs: 0 };

      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      const dateInputs = Array.from(broksumContainer.querySelectorAll('input')).filter((inp) => {
        const type = (inp.getAttribute('type') || 'text').toLowerCase();
        const placeholder = (inp.getAttribute('placeholder') || '').toLowerCase();
        const val = inp.value || '';
        return (
          type === 'date' ||
          placeholder.includes('date') ||
          placeholder.includes('tanggal') ||
          placeholder.includes('from') ||
          placeholder.includes('to') ||
          /\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4}|\d{1,2}\s+[A-Za-z]{3}/.test(val)
        );
      });

      const targetInputs = dateInputs.slice(0, 2);
      for (const inp of targetInputs) {
        inp.focus();
        if (nativeSetter) {
          nativeSetter.call(inp, dateVal);
        } else {
          inp.value = dateVal;
        }
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
        inp.blur();
      }

      const applyBtn = Array.from(broksumContainer.querySelectorAll('button')).find((btn) =>
        /apply|terapkan|ok|cari|filter/i.test((btn.innerText || '').trim())
      );
      if (applyBtn) {
        applyBtn.click();
      }

      return { updatedInputs: targetInputs.length };
    }, targetDate);

    // 2. Tunggu response API atau pembaruan DOM agar tidak membaca data tanggal sebelumnya
    const waitStart = performance.now();
    let latestDomSnap = prevSnapshot;

    while (performance.now() - waitStart < 7500) {
      if (authStatusError) {
        throw authStatusError;
      }
      if (isAuthFlowUrl(page.url())) {
        await ensurePageAuthenticated(page, page.url());
      }
      if (interceptedApiData) {
        break;
      }

      latestDomSnap = await extractBroksumFromCurrentDom(page);
      const parsedDomDate = latestDomSnap.rawTradeDate ? parseTradeDate(latestDomSnap.rawTradeDate) : null;
      const domChanged = latestDomSnap.fingerprint !== prevSnapshot.fingerprint;

      if (!latestDomSnap.isLoading && (parsedDomDate === targetDate || domChanged)) {
        if (parsedDomDate === targetDate || latestDomSnap.hasNoDataText || domChanged) {
          break;
        }
      }

      await new Promise((r) => setTimeout(r, 300));
    }

    if (authStatusError) {
      throw authStatusError;
    }

    // 3. Fallback: Jika kontrol DOM tidak memicu API/update tanggal, fetch langsung API marketdetectors in-page
    if (!interceptedApiData && capturedApiTemplate?.url) {
      const parsedDomDate = latestDomSnap.rawTradeDate ? parseTradeDate(latestDomSnap.rawTradeDate) : null;
      if (parsedDomDate !== targetDate || dateUpdateInfo.updatedInputs === 0) {
        const apiUrlObj = new URL(capturedApiTemplate.url);
        if (apiUrlObj.searchParams.has('from') || apiUrlObj.searchParams.has('to')) {
          apiUrlObj.searchParams.set('from', targetDate);
          apiUrlObj.searchParams.set('to', targetDate);
        } else {
          apiUrlObj.searchParams.set('start_date', targetDate);
          apiUrlObj.searchParams.set('end_date', targetDate);
        }

        const fetchRes = await page.evaluate(
          async (targetApiUrl, reqHeaders) => {
            const resp = await fetch(targetApiUrl, {
              method: 'GET',
              headers: reqHeaders || {},
              credentials: 'include',
            });
            let json = null;
            try {
              json = await resp.json();
            } catch {}
            return { status: resp.status, json };
          },
          apiUrlObj.toString(),
          capturedApiTemplate.headers || {}
        );

        if (fetchRes.status === 401 || fetchRes.status === 403) {
          const err = new Error(
            `Sesi Stockbit kedaluwarsa (HTTP ${fetchRes.status}) saat mengambil Broksum historis ${stockCode} ${targetDate}`
          );
          err.isAuthError = true;
          err.statusCode = 401;
          throw err;
        }
        if (fetchRes.status === 200 && fetchRes.json) {
          interceptedApiData = parseBroksumApiResponse(fetchRes.json);
        }
      }
    }

    const effectiveLastPrice = latestDomSnap.lastPrice ?? headerPrice?.lastPrice ?? null;
    const effectiveChangePct = latestDomSnap.priceChangePct ?? headerPrice?.priceChangePct ?? 0;

    let finalBroksumList = [];
    if (interceptedApiData) {
      finalBroksumList = interceptedApiData.broksumList;
    } else {
      const finalDomSnap = await extractBroksumFromCurrentDom(page);
      const parsedFinalDate = finalDomSnap.rawTradeDate ? parseTradeDate(finalDomSnap.rawTradeDate) : null;
      if (!finalDomSnap.hasNoDataText && (parsedFinalDate === targetDate || finalDomSnap.fingerprint !== prevSnapshot.fingerprint)) {
        finalBroksumList = finalDomSnap.broksumList;
      }
    }

    const isHolidayOrNoData = finalBroksumList.length === 0;

    return {
      stockCode,
      lastPrice: effectiveLastPrice,
      priceChangePct: effectiveChangePct,
      tradeDate: targetDate,
      isHolidayOrNoData,
      capturedAt: new Date().toISOString(),
      captureType: 'BROKSUM',
      orderbookList: [],
      broksumList: finalBroksumList,
    };
  } finally {
    if (typeof page.off === 'function') {
      page.off('response', onResponse);
    } else if (typeof page.removeListener === 'function') {
      page.removeListener('response', onResponse);
    }
  }
}

/**
 * Ekstraksi HANYA data Broker Summary pada halaman emiten (melewati parsing Orderbook)
 * dengan intercept response API `marketdetectors` dan polling DOM hingga React selesai render.
 * @param {import('puppeteer').Page} page
 * @param {string} symbol - Kode saham (misal: 'BBCA')
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function extractBrokerSummaryOnly(
  page,
  symbol,
  { settleTimeoutMs = 5000, pollIntervalMs = 400 } = {}
) {
  const stockCode = symbol.toUpperCase().trim();
  const url = `https://stockbit.com/symbol/${stockCode}`;
  console.log(`🔍 [Broksum Mode] Mengunjungi emiten: ${url}`);

  let interceptedApiData = null;
  let apiTradeDate = null;
  let authStatusError = null;

  const onResponse = async (res) => {
    try {
      const resUrl = typeof res.url === 'function' ? res.url() : '';
      if (!resUrl.includes('marketdetectors') || !resUrl.toUpperCase().includes(`/${stockCode}`)) {
        return;
      }

      const status = typeof res.status === 'function' ? res.status() : 200;
      if (status === 401 || status === 403) {
        const err = new Error(`Sesi Stockbit kedaluwarsa (HTTP ${status}) saat mengambil Broksum ${stockCode}`);
        err.isAuthError = true;
        err.statusCode = 401;
        authStatusError = err;
        return;
      }

      if (status === 200 && typeof res.json === 'function') {
        const json = await res.json();
        const parsed = parseBroksumApiResponse(json);
        if (parsed.broksumList.length > 0 || !interceptedApiData) {
          interceptedApiData = parsed;
        }
        const root = json?.data || json;
        const candidateDate = root?.from || root?.to;
        if (typeof candidateDate === 'string' && isValidSqlDate(candidateDate.slice(0, 10))) {
          apiTradeDate = candidateDate.slice(0, 10);
        }
      }
    } catch {
      // Abaikan error parsing response sekunder
    }
  };

  if (typeof page.on === 'function') {
    page.on('response', onResponse);
  }

  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    // Jika terdeteksi dialihkan ke form login / OTP (cookies kedaluwarsa)
    if (isAuthFlowUrl(page.url())) {
      await ensurePageAuthenticated(page, url);
    }

    // Tunggu container utama
    if (typeof page.waitForSelector === 'function') {
      try {
        await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
      } catch {
        const currentUrl = page.url();
        if (isAuthFlowUrl(currentUrl)) {
          await ensurePageAuthenticated(page, url);
          await page.waitForSelector('main#main-container, [id="main-container"]', { timeout: 15000 });
        }
      }
    }

    // Scroll secukupnya ke bawah untuk memicu lazy-render kartu Broker Summary
    if (typeof page.evaluate === 'function') {
      await page.evaluate(() => {
        window.scrollBy(0, 800);
        const mainContainer = document.querySelector('main#main-container');
        if (mainContainer) mainContainer.scrollTop = 800;
      });
    }

    // Polling ringan menunggu API marketdetectors atau DOM React selesai render
    const pollStart = Date.now();
    let domData = {
      lastPrice: null,
      priceChangePct: 0,
      rawTradeDate: '',
      hasNoDataText: false,
      isLoading: false,
      broksumList: [],
    };

    while (Date.now() - pollStart < settleTimeoutMs) {
      if (authStatusError) {
        throw authStatusError;
      }

      if (typeof page.evaluate === 'function') {
        domData = await extractBroksumFromCurrentDom(page);
      }

      const elapsed = Date.now() - pollStart;
      if (interceptedApiData && (domData.lastPrice !== null || elapsed >= 2000)) {
        break;
      }
      if (domData.broksumList.length > 0 && domData.lastPrice !== null) {
        break;
      }
      if (domData.hasNoDataText && !domData.isLoading && domData.lastPrice !== null) {
        break;
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (authStatusError) {
      throw authStatusError;
    }

    let finalBroksumList = [];
    if (interceptedApiData && interceptedApiData.broksumList.length > 0) {
      finalBroksumList = interceptedApiData.broksumList;
    } else if (domData.broksumList.length > 0) {
      finalBroksumList = domData.broksumList;
    }

    const effectiveTradeDate =
      apiTradeDate ||
      (domData.rawTradeDate ? parseTradeDate(domData.rawTradeDate) : getWitaDateString());

    return {
      stockCode,
      lastPrice: domData.lastPrice,
      priceChangePct: domData.priceChangePct,
      tradeDate: effectiveTradeDate,
      isHolidayOrNoData: finalBroksumList.length === 0,
      capturedAt: new Date().toISOString(),
      captureType: 'BROKSUM',
      orderbookList: [], // Melewati Orderbook sesuai spesifikasi Mode 1
      broksumList: finalBroksumList,
    };
  } finally {
    if (typeof page.off === 'function') {
      page.off('response', onResponse);
    } else if (typeof page.removeListener === 'function') {
      page.removeListener('response', onResponse);
    }
  }
}

/**
 * Mode 1: Menjalankan capture Broker Summary (harian default atau historis startDate..endDate)
 * menggunakan Reusable Tab Worker Pool paralel (maksimal 4 tab aktif bersamaan).
 *
 * @param {Array<string>} [symbols=[]] - Daftar kode emiten
 * @param {Object} [options={}]
 * @param {boolean} [options.headless=true]
 * @param {number} [options.limit=null]
 * @param {number} [options.maxConcurrency=null]
 * @param {string|null} [options.startDate=null]
 * @param {string|null} [options.endDate=null]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function captureBrokerSummaryOnly(
  symbols = [],
  { headless = true, limit = null, maxConcurrency = null, startDate = null, endDate = null, _deps = {} } = {}
) {
  const {
    openBrowserSessionFn = openBrowserSession,
    closeBrowserSessionFn = closeBrowserSession,
    setupScraperPageFn = setupScraperPage,
    applyCookiesFn = applyCookies,
    getWatchlistSymbolsFn = getWatchlistSymbols,
    extractBrokerSummaryFn = extractBrokerSummaryOnly,
    openSymbolPageForBroksumFn = openSymbolPageForBroksum,
    extractBrokerSummaryForDateFn = extractBrokerSummaryForDate,
    saveStockCaptureFn = saveStockCapture,
    staggerRangeMs = [500, 1000],
    betweenTaskDelayRangeMs = [300, 700],
    betweenDateDelayRangeMs = [300, 600],
    today = null,
  } = _deps;

  const dateInfo = validateAndResolveDateRange({
    startDate,
    endDate,
    ...(today ? { today } : {}),
  });

  if (dateInfo.isHistorical && dateInfo.tradingDates.length === 0) {
    const nowIso = new Date().toISOString();
    return {
      success: true,
      captureType: 'BROKSUM',
      dateRange: {
        startDate: dateInfo.startDate,
        endDate: dateInfo.endDate,
        totalTradingDays: 0,
      },
      startedAt: nowIso,
      finishedAt: nowIso,
      concurrencyUsed: 0,
      setupDurationMs: 0,
      setupDurationSeconds: 0,
      parallelDurationMs: 0,
      parallelDurationSeconds: 0,
      totalDurationMs: 0,
      durationSeconds: 0,
      avgDurationPerSymbolSeconds: 0,
      totalSymbolsProcessed: 0,
      totalProcessed: 0,
      successCount: 0,
      skippedCount: 0,
      failedCount: 0,
      successList: [],
      skippedList: [],
      failedList: [],
    };
  }

  let browser;
  let isConnected = false;
  const startedAt = new Date().toISOString();
  const batchStartTime = performance.now();

  try {
    const resolvedConcurrency = getMaxConcurrentTabs(process.env, maxConcurrency);
    const modeTitle = dateInfo.isHistorical
      ? `Broker Summary historis (${dateInfo.startDate} s.d. ${dateInfo.endDate}, ${dateInfo.tradingDates.length} hari bursa)`
      : 'Broker Summary harian';
    console.log(
      `🚀 [Mode 1] Memulai capture ${modeTitle} secara paralel (headless: ${headless}, maxTabs: ${resolvedConcurrency})...`
    );

    ({ browser, isConnected } = await openBrowserSessionFn({
      headless,
      extraArgs: ['--window-size=1920,1080'],
    }));

    let targetSymbols = Array.isArray(symbols) && symbols.length > 0 ? symbols : null;
    if (!targetSymbols) {
      const initPage = await setupScraperPageFn(browser, {
        isConnected,
        viewport: { width: 1920, height: 1080 },
        blockHeavyResources: true,
      });
      try {
        const hasCookies = isConnected ? true : await applyCookiesFn(initPage);
        if (!hasCookies) {
          throw new Error('Sesi cookies.json diperlukan untuk membaca watchlist Stockbit.');
        }
        targetSymbols = await getWatchlistSymbolsFn(initPage);
      } finally {
        await closePagesCleanly([initPage]);
      }
    }

    if (limit && Number(limit) > 0) {
      targetSymbols = targetSymbols.slice(0, Number(limit));
    }

    console.log(`🎯 [Mode 1] Total emiten yang akan diproses: ${targetSymbols.length}`);

    if (!dateInfo.isHistorical) {
      const dailySkippedList = [];
      const poolResult = await runParallelTabWorkerPool({
        symbols: targetSymbols,
        browser,
        isConnected,
        maxConcurrency: resolvedConcurrency,
        viewport: { width: 1920, height: 1080 },
        blockHeavyResources: true,
        staggerRangeMs,
        betweenTaskDelayRangeMs,
        modeLabel: 'BROKSUM',
        batchStartTime,
        startedAt,
        logSummary: false,
        applyCookiesFn,
        setupPageFn: setupScraperPageFn,
        processSymbol: async ({ page, symbol }) => {
          const broksumData = await extractBrokerSummaryFn(page, symbol);
          const broksumList = Array.isArray(broksumData?.broksumList) ? broksumData.broksumList : [];

          if (broksumList.length === 0) {
            const tradeDate = broksumData?.tradeDate || getWitaDateString();
            console.log(
              `⏭️ [Broksum Harian] ${symbol} (${tradeDate}): 0 broker (belum tersedia / bursa masih berlangsung) — dilewati tanpa menyimpan sesi kosong.`
            );
            dailySkippedList.push({
              symbol,
              tradeDate,
              reason: 'NO_DATA_OR_MARKET_OPEN',
            });
            return {
              symbol,
              skipped: true,
              tradeDate,
              broksumCount: 0,
            };
          }

          // Simpan ke database dengan capture_type = 'BROKSUM'
          const saveResult = await saveStockCaptureFn({
            stockCode: symbol,
            lastPrice: broksumData.lastPrice,
            priceChangePct: broksumData.priceChangePct,
            tradeDate: broksumData.tradeDate,
            captureType: 'BROKSUM',
            orderbookList: [],
            broksumList,
            isDailyFinal: 1,
          });

          return {
            symbol,
            lastPrice: broksumData.lastPrice,
            tradeDate: broksumData.tradeDate,
            broksumCount: broksumList.length,
            sessionId: saveResult.sessionId,
          };
        },
      });

      await closeBrowserSessionFn(browser, isConnected, []);
      console.log(
        isConnected
          ? '🔌 Koneksi Chrome remote debugging [Mode 1] berhasil diputus.'
          : '🔒 Browser instance Chromium [Mode 1] berhasil ditutup.'
      );
      browser = null;

      const dailySuccessList = (poolResult.successList || []).filter((item) => !item.skipped);
      const totalElapsedMs = Math.max(0, performance.now() - batchStartTime);
      const totalDurationMs = Math.round(totalElapsedMs);
      const durationSeconds = Number((totalElapsedMs / 1000).toFixed(2));
      const avgDurationPerSymbolSeconds =
        poolResult.totalProcessed > 0 ? Number((totalElapsedMs / 1000 / poolResult.totalProcessed).toFixed(2)) : 0;
      const finishedAt = new Date().toISOString();

      console.log(
        formatParallelBatchLog({
          modeLabel: 'BROKSUM',
          successCount: dailySuccessList.length,
          totalProcessed: poolResult.totalProcessed,
          concurrencyUsed: poolResult.concurrencyUsed,
          durationSeconds,
          setupDurationSeconds: poolResult.setupDurationSeconds,
          parallelDurationSeconds: poolResult.parallelDurationSeconds,
          avgDurationPerSymbolSeconds,
        })
      );

      return {
        success: true,
        captureType: 'BROKSUM',
        dateRange: null,
        ...poolResult,
        successCount: dailySuccessList.length,
        successList: dailySuccessList,
        skippedCount: dailySkippedList.length,
        skippedList: dailySkippedList,
        finishedAt,
        totalDurationMs,
        durationSeconds,
        avgDurationPerSymbolSeconds,
      };
    }

    // Mode Historis (startDate .. endDate) menggunakan ulang 1 tab per emiten untuk seluruh tanggal bursa
    const historicalSuccessList = [];
    const skippedList = [];
    const historicalFailedList = [];

    const poolResult = await runParallelTabWorkerPool({
      symbols: targetSymbols,
      browser,
      isConnected,
      maxConcurrency: resolvedConcurrency,
      viewport: { width: 1920, height: 1080 },
      blockHeavyResources: true,
      staggerRangeMs,
      betweenTaskDelayRangeMs,
      modeLabel: 'BROKSUM-HISTORICAL',
      batchStartTime,
      startedAt,
      logSummary: false,
      suppressPerSymbolLog: true,
      applyCookiesFn,
      setupPageFn: setupScraperPageFn,
      processSymbol: async ({ page, symbol, workerId }) => {
        const pageCtx = await openSymbolPageForBroksumFn(page, symbol);

        for (let dIdx = 0; dIdx < dateInfo.tradingDates.length; dIdx++) {
          const dateStr = dateInfo.tradingDates[dIdx];
          const dateStart = performance.now();

          try {
            const broksumData = await extractBrokerSummaryForDateFn(page, symbol, dateStr, pageCtx);
            const elapsedMs = performance.now() - dateStart;
            const durationMs = Math.round(elapsedMs);
            const durationSeconds = Number((elapsedMs / 1000).toFixed(2));

            if (broksumData?.isHolidayOrNoData || !broksumData?.broksumList?.length) {
              skippedList.push({
                symbol,
                tradeDate: dateStr,
                reason: 'NO_DATA_OR_HOLIDAY',
                durationMs,
                durationSeconds,
              });
              console.log(`⏭️ [Worker #${workerId}] ${symbol} | ${dateStr} | Dilewati (tidak ada data / libur bursa)`);
            } else {
              const saveResult = await saveStockCaptureFn({
                stockCode: symbol,
                lastPrice: broksumData.lastPrice,
                priceChangePct: broksumData.priceChangePct,
                tradeDate: dateStr,
                captureType: 'BROKSUM',
                orderbookList: [],
                broksumList: broksumData.broksumList,
                isDailyFinal: 1,
              });

              const finalElapsedMs = performance.now() - dateStart;
              const finalDurationMs = Math.round(finalElapsedMs);
              const finalDurationSeconds = Number((finalElapsedMs / 1000).toFixed(2));

              historicalSuccessList.push({
                symbol,
                lastPrice: broksumData.lastPrice,
                tradeDate: dateStr,
                broksumCount: broksumData.broksumList.length,
                sessionId: saveResult.sessionId,
                durationMs: finalDurationMs,
                durationSeconds: finalDurationSeconds,
              });

              console.log(
                `✅ [Worker #${workerId}] ${symbol} | ${dateStr} | ${broksumData.broksumList.length} broker dicatat ke DB (sessionId: ${saveResult.sessionId}) dalam ${finalDurationSeconds.toFixed(2)} detik`
              );
            }
          } catch (dateErr) {
            if (isSessionAuthError(dateErr)) {
              throw dateErr;
            }
            const elapsedMs = performance.now() - dateStart;
            historicalFailedList.push({
              symbol,
              tradeDate: dateStr,
              error: dateErr.message,
              durationMs: Math.round(elapsedMs),
              durationSeconds: Number((elapsedMs / 1000).toFixed(2)),
            });
            console.error(`❌ [Worker #${workerId}] ${symbol} | ${dateStr} | Gagal: ${dateErr.message}`);
          }

          if (dIdx < dateInfo.tradingDates.length - 1 && betweenDateDelayRangeMs?.[1] > 0) {
            await randomDelay(betweenDateDelayRangeMs[0], betweenDateDelayRangeMs[1]);
          }
        }

        return { symbol };
      },
    });

    await closeBrowserSessionFn(browser, isConnected, []);
    console.log(
      isConnected
        ? '🔌 Koneksi Chrome remote debugging [Mode 1 Historis] berhasil diputus.'
        : '🔒 Browser instance Chromium [Mode 1 Historis] berhasil ditutup.'
    );
    browser = null;

    const totalElapsedMs = Math.max(0, performance.now() - batchStartTime);
    const totalDurationMs = Math.round(totalElapsedMs);
    const durationSeconds = Number((totalElapsedMs / 1000).toFixed(2));
    const totalDateTasks = poolResult.totalProcessed * dateInfo.tradingDates.length;
    const avgDurationPerSymbolSeconds =
      poolResult.totalProcessed > 0 ? Number((totalElapsedMs / 1000 / poolResult.totalProcessed).toFixed(2)) : 0;
    const finishedAt = new Date().toISOString();

    console.log(
      `\n🏁 [BROKSUM-HISTORICAL] Selesai ${historicalSuccessList.length}/${totalDateTasks} pasangan emiten-tanggal (Dilewati: ${skippedList.length}, Gagal: ${historicalFailedList.length}) dengan ${poolResult.concurrencyUsed} tab paralel | Waktu Total Operasi: ${durationSeconds.toFixed(2)} detik (Setup/Watchlist: ${poolResult.setupDurationSeconds.toFixed(2)}s, Eksekusi Paralel: ${poolResult.parallelDurationSeconds.toFixed(2)}s)`
    );

    return {
      success: true,
      captureType: 'BROKSUM',
      dateRange: {
        startDate: dateInfo.startDate,
        endDate: dateInfo.endDate,
        totalTradingDays: dateInfo.tradingDates.length,
      },
      startedAt,
      finishedAt,
      concurrencyUsed: poolResult.concurrencyUsed,
      setupDurationMs: poolResult.setupDurationMs,
      setupDurationSeconds: poolResult.setupDurationSeconds,
      parallelDurationMs: poolResult.parallelDurationMs,
      parallelDurationSeconds: poolResult.parallelDurationSeconds,
      totalDurationMs,
      durationSeconds,
      avgDurationPerSymbolSeconds,
      totalSymbolsProcessed: poolResult.totalProcessed,
      totalProcessed: totalDateTasks,
      successCount: historicalSuccessList.length,
      skippedCount: skippedList.length,
      failedCount: historicalFailedList.length + poolResult.failedCount,
      successList: historicalSuccessList,
      skippedList,
      failedList: [...historicalFailedList, ...poolResult.failedList],
    };
  } finally {
    if (browser) {
      await closeBrowserSessionFn(browser, isConnected, []);
      console.log(
        isConnected
          ? '🔌 Koneksi Chrome remote debugging [Mode 1] berhasil diputus.'
          : '🔒 Browser instance Chromium [Mode 1] berhasil ditutup.'
      );
    }
  }
}
