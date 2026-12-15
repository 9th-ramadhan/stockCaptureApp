import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUY_FEE_RATE,
  DEFAULT_SELL_FEE_RATE,
  normalizeStockSymbol,
  normalizeOrderId,
  normalizePriceMode,
  getIdxTickSize,
  snapPriceToIdxTick,
  calculateBreakEvenSellPrice,
  validateSellAntiLoss,
  validateOrderParams,
  validateAmendOrderParams,
  findManageableOrder,
  resolveHakaHakiPrice,
  validateAraArbBounds,
  validateBuyBalanceSufficiency,
  normalizeAccountTypeInput,
  detectTradingAccountStatusFromSignals,
  checkAccountTypeGuard,
  parsePortfolioApiPayload,
  parseOrdersApiPayload,
  validateSellEligibility,
  getTradingSymbolQuote,
  executeBuyOrder,
  executeSellOrder,
  executeAmendOrder,
  executeCancelOrder,
} from '../../src/services/stockbitTradeService.js';

function createMockTradePage({
  url = 'https://stockbit.com/symbol/BBCA',
  localStorageData = { tradingAccountType: 'virtual', tradingBroker: 'virtual' },
  virtualBtnText = 'Virtual Area',
  portfolioPayload = null,
  ordersPayload = null,
  orderbookPayload = null,
  hasBuyButton = true,
  domQuote = null,
  modalSide = 'BUY',
  availableLot = 5,
  placeOrderDisabled = false,
  postOrderResponse = null,
  cancelNeedsConfirm = false,
  marketContext = {},
} = {}) {
  let currentUrl = url;
  const listeners = new Map();
  let modalOpen = false;
  let cancelConfirmOpen = false;
  const clicks = [];
  const inputValues = modalSide === 'BUY' ? ['5,800', '0'] : [String(availableLot), '152'];
  let activeInputIndex = 0;

  const makeHandle = (idx) => ({
    evaluate: async (fn, ...args) => {
      const fnStr = fn.toString();
      if (fnStr.includes('scrollIntoView')) return undefined;
      if (fnStr.includes('nativeInputValueSetter')) {
        inputValues[idx] = String(args[0]);
        return undefined;
      }
      return inputValues[idx];
    },
    click: async () => {
      activeInputIndex = idx;
    },
  });

  const modalHandle = {
    evaluate: async () => {
      if (modalSide === 'BUY') {
        return [
          { idx: 0, labelText: 'Price', step: 25, ariaValueMax: null, value: inputValues[0] },
          { idx: 1, labelText: 'Buy Order Lot', step: 1, ariaValueMax: null, value: inputValues[1] },
        ];
      }
      return [
        { idx: 0, labelText: 'Sell Order Lot', step: 1, ariaValueMax: String(availableLot), value: inputValues[0] },
        { idx: 1, labelText: 'Price', step: 1, ariaValueMax: null, value: inputValues[1] },
      ];
    },
    $$: async () => [makeHandle(0), makeHandle(1)],
  };

  const emitResponse = async (resObj) => {
    const handlers = listeners.get('response') || [];
    for (const h of handlers) {
      await h(resObj);
    }
  };

  const page = {
    url: () => currentUrl,
    on: (evt, fn) => {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    off: (evt, fn) => {
      const arr = listeners.get(evt) || [];
      listeners.set(evt, arr.filter((x) => x !== fn));
    },
    goto: async (target) => {
      currentUrl = target;
      if (portfolioPayload && target.includes('/trade/portfolio')) {
        await emitResponse({
          url: () => 'https://exodus.api.stockbit.com/virtualtrading/portfolio',
          request: () => ({ method: () => 'GET' }),
          status: () => 200,
          headers: () => ({ 'content-type': 'application/json' }),
          json: async () => portfolioPayload,
        });
      }
      if (ordersPayload && target.includes('/trade/order')) {
        await emitResponse({
          url: () => 'https://exodus.api.stockbit.com/virtualtrading/order',
          request: () => ({ method: () => 'GET' }),
          status: () => 200,
          headers: () => ({ 'content-type': 'application/json' }),
          json: async () => ordersPayload,
        });
      }
      if (orderbookPayload && target.includes('/symbol/')) {
        const symMatch = target.match(/\/symbol\/([A-Za-z0-9]+)/);
        const sym = symMatch ? symMatch[1].toUpperCase() : 'BBCA';
        await emitResponse({
          url: () => `https://exodus.api.stockbit.com/company-price-feed/v2/orderbook/companies/${sym}`,
          request: () => ({ method: () => 'GET' }),
          status: () => 200,
          headers: () => ({ 'content-type': 'application/json' }),
          json: async () => orderbookPayload,
        });
      }
    },
    waitForSelector: async () => true,
    $: async (sel) => {
      if (sel === '[data-cy="company-buy-button"]') {
        if (!hasBuyButton) return null;
        return {
          click: async () => {
            clicks.push('company-buy-button');
            modalOpen = true;
          },
        };
      }
      if (sel === '.ant-modal-content') {
        return modalOpen ? modalHandle : null;
      }
      return null;
    },
    keyboard: {
      down: async () => {},
      up: async () => {},
      press: async (key) => {
        if (key === 'Backspace') {
          inputValues[activeInputIndex] = '';
        } else if (key === 'Escape') {
          modalOpen = false;
        }
      },
      type: async (text) => {
        inputValues[activeInputIndex] = String(text);
      },
    },
    evaluate: async (fn, ...args) => {
      const src = fn.toString();
      if (src.includes('lastPriceText')) {
        return (
          domQuote || {
            companyName: hasBuyButton ? 'Bank Central Asia Tbk.' : null,
            lastPriceText: hasBuyButton ? '5,825' : null,
            priceChangePctText: hasBuyButton ? '-1.27%' : null,
            notFound: !hasBuyButton,
          }
        );
      }
      if (src.includes('badgeBestBidText')) {
        return {
          araText: marketContext.araText ?? (modalSide === 'BUY' ? '7,075' : '204'),
          arbText: marketContext.arbText ?? (modalSide === 'BUY' ? '5,500' : '142'),
          prevText: marketContext.prevText ?? (modalSide === 'BUY' ? '5,900' : '155'),
          tradingBalanceText: marketContext.tradingBalanceText ?? '99,985,070',
          badgeBestBidText: marketContext.badgeBestBidText ?? (modalSide === 'BUY' ? '5,800' : '151'),
          badgeBestOfferText: marketContext.badgeBestOfferText ?? (modalSide === 'BUY' ? '5,825' : '152'),
          orderbookBids: marketContext.orderbookBids ?? (modalSide === 'BUY' ? ['5,800', '5,775'] : ['151', '150']),
          orderbookOffers: marketContext.orderbookOffers ?? (modalSide === 'BUY' ? ['5,825', '5,850'] : ['152', '153']),
          virtualFormula: marketContext.virtualFormula ?? null,
        };
      }
      if (src.includes('localStorage.getItem')) {
        return {
          lsAccountType: localStorageData.tradingAccountType || '',
          lsBroker: localStorageData.tradingBroker || '',
          virtualBtnText,
          headerText: virtualBtnText ? 'Virtual Balance Virtual Equity' : '',
          modalSwitchFound: modalOpen ? 'Switch to Real Account' : '',
        };
      }
      if (src.includes('porto-list-button-close')) {
        clicks.push(`porto-close:${args[0]}`);
        modalOpen = true;
        return { foundRow: true, clicked: true };
      }
      if (src.includes('placeOrderEnabled')) {
        const priceVal = Number(String(modalSide === 'BUY' ? inputValues[0] : inputValues[1]).replace(/,/g, '')) || 0;
        const lotVal = Number(String(modalSide === 'BUY' ? inputValues[1] : inputValues[0]).replace(/,/g, '')) || 0;
        return {
          placeOrderEnabled: !placeOrderDisabled,
          placeOrderText: 'Place Order',
          amountText: String(priceVal * lotVal * 100),
          tradingBalanceText: '99,985,070',
          availableLotText: String(availableLot),
          profitLossText: '+248 (+1.66%)',
          rawTextPreview: `${modalSide} preview`,
        };
      }
      if (src.includes('ant-modal-close')) {
        modalOpen = false;
        return undefined;
      }
      if (src.includes('placeBtn.click()')) {
        if (placeOrderDisabled) return false;
        clicks.push('place-order');
        if (postOrderResponse) {
          await emitResponse({
            url: () => 'https://exodus.api.stockbit.com/virtualtrading/order',
            request: () => ({ method: () => 'POST' }),
            status: () => postOrderResponse.status ?? 200,
            headers: () => ({ 'content-type': 'application/json' }),
            json: async () => postOrderResponse.body,
          });
        }
        modalOpen = false;
        return true;
      }
      if (src.includes('rowStillCancelable')) {
        return {
          toasts: !cancelConfirmOpen && postOrderResponse ? ['Order cancelled'] : [],
          popupCount: cancelConfirmOpen ? 1 : 0,
          hasPinInput: false,
          confirmBtnText: cancelConfirmOpen ? 'Yes' : null,
          rowStillCancelable: cancelConfirmOpen,
        };
      }
      if (src.includes('ant-message-notice-content')) {
        return {
          toasts: postOrderResponse ? ['Order placed'] : [],
          openModalCount: modalOpen ? 1 : 0,
          hasPinInput: false,
          confirmBtnText: null,
          inlineErrors: [],
        };
      }
      if (src.includes('targetRegex')) {
        clicks.push(`switch-attempt:${args[0]}`);
        return null;
      }
      if (src.includes('foundButton')) {
        const isCancel = String(args[0]?.labelSource || '').includes('cancel');
        return {
          foundRow: true,
          foundButton: true,
          enabled: true,
          buttonText: isCancel ? 'Cancel' : 'Amend',
        };
      }
      if (src.includes('btn.scrollIntoView')) {
        const isCancel = String(args[0]?.labelSource || '').includes('cancel');
        if (isCancel) {
          clicks.push(`row-cancel:${args[0].id}`);
          if (cancelNeedsConfirm) {
            cancelConfirmOpen = true;
          } else if (postOrderResponse) {
            await emitResponse({
              url: () => 'https://exodus.api.stockbit.com/virtualtrading/order/cancel',
              request: () => ({ method: () => 'POST' }),
              status: () => postOrderResponse.status ?? 200,
              headers: () => ({ 'content-type': 'application/json' }),
              json: async () => postOrderResponse.body,
            });
          }
        } else {
          clicks.push(`row-amend:${args[0].id}`);
          modalOpen = true;
        }
        return { clicked: true };
      }
      if (src.includes('topPopup.querySelectorAll')) {
        clicks.push(`confirm-cancel:${args[0]}`);
        cancelConfirmOpen = false;
        if (postOrderResponse) {
          await emitResponse({
            url: () => 'https://exodus.api.stockbit.com/virtualtrading/order/cancel',
            request: () => ({ method: () => 'POST' }),
            status: () => postOrderResponse.status ?? 200,
            headers: () => ({ 'content-type': 'application/json' }),
            json: async () => postOrderResponse.body,
          });
        }
        return undefined;
      }
      return null;
    },
  };

  return { page, clicks, getInputs: () => [...inputValues] };
}

describe('StockbitTradeServiceTest (Unit)', () => {
  describe('normalizeStockSymbol() & getIdxTickSize()', () => {
    it('harus menormalisasi simbol saham valid dan menolak simbol tidak valid dengan HTTP 400', () => {
      assert.strictEqual(normalizeStockSymbol('  bbca '), 'BBCA');
      assert.strictEqual(normalizeStockSymbol('axio'), 'AXIO');
      assert.throws(() => normalizeStockSymbol(''), (err) => err.statusCode === 400);
      assert.throws(() => normalizeStockSymbol('BB'), (err) => err.statusCode === 400);
      assert.throws(() => normalizeStockSymbol('BBCA!'), (err) => err.statusCode === 400);
    });

    it('harus menghitung fraksi harga BEI sesuai semua rentang harga', () => {
      assert.strictEqual(getIdxTickSize(152), 1);
      assert.strictEqual(getIdxTickSize(199), 1);
      assert.strictEqual(getIdxTickSize(200), 2);
      assert.strictEqual(getIdxTickSize(498), 2);
      assert.strictEqual(getIdxTickSize(500), 5);
      assert.strictEqual(getIdxTickSize(1995), 5);
      assert.strictEqual(getIdxTickSize(2000), 10);
      assert.strictEqual(getIdxTickSize(4990), 10);
      assert.strictEqual(getIdxTickSize(5000), 25);
      assert.strictEqual(getIdxTickSize(5800), 25);
    });
  });

  describe('validateOrderParams()', () => {
    it('harus menerima order valid dan menghitung estimatedGrossAmount', () => {
      const res = validateOrderParams({ symbol: 'bbca', price: 5800, lot: 2, side: 'buy' });
      assert.deepStrictEqual(res, {
        symbol: 'BBCA',
        side: 'BUY',
        priceMode: 'LIMIT',
        price: 5800,
        lot: 2,
        tickSize: 25,
        estimatedGrossAmount: 1160000,
      });
    });

    it('harus menolak harga di luar fraksi BEI kecuali allowNonStandardTick=true', () => {
      assert.throws(
        () => validateOrderParams({ symbol: 'BBCA', price: 5810, lot: 1, side: 'BUY' }),
        (err) => err.statusCode === 400 && err.code === 'INVALID_TICK_SIZE'
      );

      const override = validateOrderParams({
        symbol: 'BBCA',
        price: 5810,
        lot: 1,
        side: 'BUY',
        allowNonStandardTick: true,
      });
      assert.strictEqual(override.price, 5810);
    });

    it('harus menolak lot <= 0 atau pecahan', () => {
      assert.throws(() => validateOrderParams({ symbol: 'AXIO', price: 152, lot: 0, side: 'BUY' }), /lot/i);
      assert.throws(() => validateOrderParams({ symbol: 'AXIO', price: 152, lot: 1.5, side: 'BUY' }), /lot/i);
    });
  });

  describe('normalizeAccountTypeInput(), detectTradingAccountStatusFromSignals(), checkAccountTypeGuard()', () => {
    it('harus mengembalikan null jika input jenis akun kosong sehingga tidak mengubah akun secara implisit', () => {
      assert.strictEqual(normalizeAccountTypeInput(undefined), null);
      assert.strictEqual(normalizeAccountTypeInput(null), null);
      assert.strictEqual(normalizeAccountTypeInput('   '), null);
      assert.strictEqual(normalizeAccountTypeInput('virtual'), 'VIRTUAL');
      assert.strictEqual(normalizeAccountTypeInput('REAL'), 'REAL');
      assert.throws(
        () => normalizeAccountTypeInput('DEMO'),
        (err) => err.statusCode === 400 && err.code === 'INVALID_ACCOUNT_TYPE'
      );
    });

    it('harus mendeteksi akun VIRTUAL, REAL, dan UNKNOWN secara akurat', () => {
      const virtualStatus = detectTradingAccountStatusFromSignals({
        localStorageAccountType: 'virtual',
        localStorageBroker: 'virtual',
        virtualBtnText: 'Virtual Area',
        registrationCheck: { data: { account: { status_kyc: -1 } } },
      });
      assert.strictEqual(virtualStatus.accountType, 'VIRTUAL');
      assert.strictEqual(virtualStatus.isVirtual, true);
      assert.strictEqual(virtualStatus.isReal, false);
      assert.strictEqual(virtualStatus.realAccountRegistered, false);

      const realStatus = detectTradingAccountStatusFromSignals({
        localStorageAccountType: 'real',
        localStorageBroker: 'XL',
        registrationCheck: { data: { account: { status_kyc: 1 } } },
      });
      assert.strictEqual(realStatus.accountType, 'REAL');
      assert.strictEqual(realStatus.isReal, true);
      assert.strictEqual(realStatus.realAccountRegistered, true);

      const unknownStatus = detectTradingAccountStatusFromSignals({});
      assert.strictEqual(unknownStatus.accountType, 'UNKNOWN');
    });

    it('checkAccountTypeGuard harus melempar 409 jika akun aktif berbeda dari expectedAccountType', () => {
      assert.doesNotThrow(() => checkAccountTypeGuard({ currentAccountType: 'VIRTUAL', expectedAccountType: null }));
      assert.doesNotThrow(() => checkAccountTypeGuard({ currentAccountType: 'VIRTUAL', expectedAccountType: 'VIRTUAL' }));
      assert.throws(
        () => checkAccountTypeGuard({ currentAccountType: 'VIRTUAL', expectedAccountType: 'REAL' }),
        (err) => err.statusCode === 409 && err.code === 'ACCOUNT_TYPE_MISMATCH'
      );
    });
  });

  describe('parsePortfolioApiPayload(), parseOrdersApiPayload(), & validateSellEligibility()', () => {
    const samplePortfolioApi = {
      message: 'Portfolio retrieved',
      data: {
        trading_balance: 99985070,
        amount: { invested: 14900, allocated: 0, credit_limit: 99985070 },
        result: [
          {
            symbol: 'AXIO',
            name: 'Tera Data Indonusa Tbk.',
            available_lot: 1,
            balance_lot: 1,
            sell_open: { total: 0, today: 0 },
            total: 14929.8,
            price: { order: 149, average: 149.298, market: 152 },
            unrealized: { market_value: 15200, profit_loss: 270.2, gain: 0.018098 },
          },
        ],
        profit_loss: { unrealized: 270, realized: 0, total: 270 },
        equity: 100000240,
        gain: 0.00027,
      },
    };

    it('harus mem-parsing portofolio dan daftar order Stockbit dengan benar', () => {
      const parsed = parsePortfolioApiPayload(samplePortfolioApi);
      assert.strictEqual(parsed.tradingBalance, 99985070);
      assert.strictEqual(parsed.equity, 100000240);
      assert.strictEqual(parsed.holdings.length, 1);
      assert.strictEqual(parsed.holdings[0].symbol, 'AXIO');
      assert.strictEqual(parsed.holdings[0].availableLot, 1);

      const orders = parseOrdersApiPayload({
        data: [
          {
            id: '17924579',
            market_order_id: '17924579',
            action: 'BUY',
            symbol: 'AXIO',
            status: 'MATCH',
            price: 149,
            price_average: 149.298,
            total: 1,
            done: 1,
            open: 0,
            amount: { invested: 14929.8, matched: 14929.8, fee: 29.8 },
          },
        ],
      });
      assert.strictEqual(orders.length, 1);
      assert.strictEqual(orders[0].action, 'BUY');
      assert.strictEqual(orders[0].status, 'MATCH');
    });

    it('validateSellEligibility harus menolak saham yang belum dimiliki, availableLot=0, atau lot berlebih', () => {
      const parsed = parsePortfolioApiPayload(samplePortfolioApi);
      assert.throws(
        () => validateSellEligibility({ symbol: 'BBCA', lot: 1, holdings: parsed.holdings }),
        (err) => err.statusCode === 422 && err.code === 'STOCK_NOT_OWNED'
      );

      assert.throws(
        () => validateSellEligibility({ symbol: 'AXIO', lot: 2, holdings: parsed.holdings }),
        (err) => err.statusCode === 422 && err.code === 'INSUFFICIENT_LOT'
      );

      assert.throws(
        () => validateSellEligibility({ symbol: 'AXIO', lot: 1, holdings: [{ symbol: 'AXIO', availableLot: 0, balanceLot: 1 }] }),
        (err) => err.statusCode === 422 && err.code === 'NO_AVAILABLE_LOT'
      );

      const ok = validateSellEligibility({ symbol: 'AXIO', lot: 1, holdings: parsed.holdings });
      assert.strictEqual(ok.symbol, 'AXIO');
    });
  });

  describe('executeBuyOrder() & executeSellOrder() (Mocked Browser)', () => {
    it('executeBuyOrder dryRun harus mengatur harga & lot di /symbol/BBCA tanpa mengubah akun atau klik Place Order', async () => {
      const mock = createMockTradePage({ modalSide: 'BUY' });
      let dbCalled = false;

      const result = await executeBuyOrder({
        symbol: 'BBCA',
        price: 5825,
        lot: 3,
        dryRun: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
          saveTradeOrderFn: async () => {
            dbCalled = true;
          },
        },
      });

      assert.strictEqual(result.dryRun, true);
      assert.strictEqual(result.switchedAccount, false);
      assert.strictEqual(result.accountStatus.accountType, 'VIRTUAL');
      assert.strictEqual(result.appliedForm.price, 5825);
      assert.strictEqual(result.appliedForm.lot, 3);
      assert.strictEqual(dbCalled, false);
      assert.ok(!mock.clicks.includes('place-order'));
      assert.ok(!mock.clicks.some((c) => c.startsWith('switch-attempt')));
    });

    it('executeBuyOrder live mock harus submit order dan menyimpan catatan ke trade_orders', async () => {
      const mock = createMockTradePage({
        modalSide: 'BUY',
        postOrderResponse: {
          status: 200,
          body: { message: 'Order placed', data: { id: '998877', status: 'OPEN' } },
        },
      });
      let savedPayload = null;

      const result = await executeBuyOrder({
        symbol: 'BBCA',
        price: 5800,
        lot: 1,
        dryRun: false,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
          saveTradeOrderFn: async (payload) => {
            savedPayload = payload;
            return { id: 101, ...payload };
          },
        },
      });

      assert.strictEqual(result.dryRun, false);
      assert.ok(mock.clicks.includes('place-order'));
      assert.strictEqual(result.order.stockbitOrderId, '998877');
      assert.strictEqual(result.order.status, 'OPEN');
      assert.strictEqual(savedPayload.side, 'BUY');
      assert.strictEqual(savedPayload.stockCode, 'BBCA');
      assert.strictEqual(savedPayload.accountType, 'VIRTUAL');
    });

    it('executeSellOrder live mock harus menangkap order_ids array dari response Sell Stockbit', async () => {
      const mock = createMockTradePage({
        modalSide: 'SELL',
        availableLot: 1,
        portfolioPayload: {
          data: {
            trading_balance: 99985070,
            result: [{ symbol: 'AXIO', available_lot: 1, balance_lot: 1, price: { market: 152, average: 149 } }],
          },
        },
        postOrderResponse: {
          status: 200,
          body: { message: 'Sell order is now placed', data: { order_ids: ['17925012'] } },
        },
      });
      let savedPayload = null;

      const result = await executeSellOrder({
        symbol: 'AXIO',
        price: 155,
        lot: 1,
        dryRun: false,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
          saveTradeOrderFn: async (payload) => {
            savedPayload = payload;
            return { id: 102, ...payload };
          },
        },
      });

      assert.strictEqual(result.dryRun, false);
      assert.ok(mock.clicks.includes('porto-close:AXIO'));
      assert.ok(mock.clicks.includes('place-order'));
      assert.strictEqual(result.order.stockbitOrderId, '17925012');
      assert.strictEqual(savedPayload.side, 'SELL');
      assert.strictEqual(savedPayload.stockbitOrderId, '17925012');
    });

    it('executeSellOrder dryRun harus validasi kepemilikan, klik x di /trade/portfolio, dan atur lot & price', async () => {
      const mock = createMockTradePage({
        modalSide: 'SELL',
        availableLot: 2,
        portfolioPayload: {
          data: {
            trading_balance: 99985070,
            result: [{ symbol: 'AXIO', available_lot: 2, balance_lot: 2, price: { market: 152, average: 149 } }],
          },
        },
      });
      let dbCalled = false;

      const result = await executeSellOrder({
        symbol: 'AXIO',
        price: 155,
        lot: 1,
        dryRun: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
          saveTradeOrderFn: async () => {
            dbCalled = true;
          },
        },
      });

      assert.strictEqual(result.dryRun, true);
      assert.strictEqual(result.switchedAccount, false);
      assert.ok(mock.clicks.includes('porto-close:AXIO'));
      assert.strictEqual(result.appliedForm.lot, 1);
      assert.strictEqual(result.appliedForm.price, 155);
      assert.strictEqual(dbCalled, false);
      assert.ok(!mock.clicks.includes('place-order'));
    });

    it('executeSellOrder harus menolak penjualan jika saham tidak ada di portofolio tanpa klik tombol x', async () => {
      const mock = createMockTradePage({
        modalSide: 'SELL',
        portfolioPayload: {
          data: {
            trading_balance: 99985070,
            result: [{ symbol: 'AXIO', available_lot: 1, balance_lot: 1, price: { market: 152, average: 149 } }],
          },
        },
      });

      await assert.rejects(
        () =>
          executeSellOrder({
            symbol: 'BBCA',
            price: 5800,
            lot: 1,
            _deps: {
              openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
              setupScraperPageFn: async () => mock.page,
              closeBrowserSessionFn: async () => {},
            },
          }),
        (err) => err.statusCode === 422 && err.code === 'STOCK_NOT_OWNED'
      );

      assert.ok(!mock.clicks.some((c) => c.startsWith('porto-close:')));
    });
  });

  describe('normalizeOrderId(), validateAmendOrderParams(), & findManageableOrder()', () => {
    it('harus memvalidasi orderId dan parameter amend (price/lot/tick)', () => {
      assert.strictEqual(normalizeOrderId(' 17925009 '), '17925009');
      assert.throws(() => normalizeOrderId(''), (err) => err.statusCode === 400 && err.code === 'INVALID_ORDER_ID');

      assert.throws(
        () => validateAmendOrderParams({ orderId: '17925009' }),
        (err) => err.statusCode === 400 && err.code === 'AMEND_FIELDS_REQUIRED'
      );

      assert.throws(
        () => validateAmendOrderParams({ orderId: '17925009', price: 5810 }),
        (err) => err.statusCode === 400 && err.code === 'INVALID_TICK_SIZE'
      );

      const priceOnly = validateAmendOrderParams({ orderId: '17925009', price: 150 });
      assert.deepStrictEqual(priceOnly, { orderId: '17925009', price: 150, lot: null, priceMode: 'LIMIT' });

      const lotOnly = validateAmendOrderParams({ orderId: '17925009', lot: 3 });
      assert.deepStrictEqual(lotOnly, { orderId: '17925009', price: null, lot: 3, priceMode: 'LIMIT' });
    });

    it('findManageableOrder harus menerima order OPEN/PARTIAL dan menolak MATCH atau tidak ditemukan', () => {
      const orders = [
        { id: '17925009', marketOrderId: '17925009', action: 'BUY', symbol: 'AXIO', status: 'OPEN', price: 152, lotOrdered: 1 },
        { id: '17924579', marketOrderId: '17924579', action: 'BUY', symbol: 'AXIO', status: 'MATCH', price: 149, lotOrdered: 1 },
      ];

      const open = findManageableOrder({ orderId: '17925009', orders, actionType: 'AMEND' });
      assert.strictEqual(open.symbol, 'AXIO');

      assert.throws(
        () => findManageableOrder({ orderId: '17924579', orders, actionType: 'AMEND' }),
        (err) => err.statusCode === 422 && err.code === 'ORDER_NOT_AMENDABLE'
      );

      assert.throws(
        () => findManageableOrder({ orderId: '17924579', orders, actionType: 'CANCEL' }),
        (err) => err.statusCode === 422 && err.code === 'ORDER_NOT_CANCELLABLE'
      );

      assert.throws(
        () => findManageableOrder({ orderId: '99999999', orders, actionType: 'CANCEL' }),
        (err) => err.statusCode === 404 && err.code === 'ORDER_NOT_FOUND'
      );
    });
  });

  describe('executeAmendOrder() & executeCancelOrder() (Mocked Browser)', () => {
    const sampleOrdersPayload = {
      data: [
        {
          id: '17925009',
          market_order_id: '17925009',
          action: 'BUY',
          symbol: 'AXIO',
          status: 'OPEN',
          price: 152,
          total: 1,
          done: 0,
          open: 1,
        },
        {
          id: '17924579',
          market_order_id: '17924579',
          action: 'BUY',
          symbol: 'AXIO',
          status: 'MATCH',
          price: 149,
          total: 1,
          done: 1,
          open: 0,
        },
      ],
    };

    it('executeAmendOrder dryRun harus membuka modal Amend dan mengisi price/lot tanpa submit', async () => {
      const mock = createMockTradePage({
        modalSide: 'BUY',
        ordersPayload: sampleOrdersPayload,
        marketContext: { araText: '204', arbText: '142' },
      });
      let dbCalled = false;

      const res = await executeAmendOrder({
        orderId: '17925009',
        price: 150,
        lot: 2,
        dryRun: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
          updateTradeOrderByStockbitIdFn: async () => {
            dbCalled = true;
          },
        },
      });

      assert.strictEqual(res.dryRun, true);
      assert.strictEqual(res.switchedAccount, false);
      assert.ok(mock.clicks.includes('row-amend:17925009'));
      assert.strictEqual(res.appliedForm.price, 150);
      assert.strictEqual(res.appliedForm.lot, 2);
      assert.strictEqual(dbCalled, false);
      assert.ok(!mock.clicks.includes('place-order'));
    });

    it('executeAmendOrder live mock harus submit perubahan dan memperbarui database lokal', async () => {
      const mock = createMockTradePage({
        modalSide: 'BUY',
        ordersPayload: sampleOrdersPayload,
        marketContext: { araText: '204', arbText: '142' },
        postOrderResponse: {
          status: 200,
          body: { message: 'Order amended', data: { order_id: '17925099', status: 'OPEN' } },
        },
      });
      let updatedArgs = null;

      const res = await executeAmendOrder({
        orderId: '17925009',
        price: 150,
        dryRun: false,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
          updateTradeOrderByStockbitIdFn: async (args) => {
            updatedArgs = args;
            return { updated: true, affectedRows: 1, stockbitOrderId: args.newStockbitOrderId || args.stockbitOrderId };
          },
        },
      });

      assert.strictEqual(res.dryRun, false);
      assert.ok(mock.clicks.includes('row-amend:17925009'));
      assert.ok(mock.clicks.includes('place-order'));
      assert.strictEqual(res.newOrderId, '17925099');
      assert.strictEqual(updatedArgs.stockbitOrderId, '17925009');
      assert.strictEqual(updatedArgs.newStockbitOrderId, '17925099');
      assert.strictEqual(updatedArgs.price, 150);
      assert.strictEqual(updatedArgs.lot, 1);
    });

    it('executeCancelOrder dryRun dan live mock (dengan konfirmasi dialog) harus berjalan sesuai aturan', async () => {
      const dryMock = createMockTradePage({ ordersPayload: sampleOrdersPayload });
      const dryRes = await executeCancelOrder({
        orderId: '17925009',
        dryRun: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => dryMock.page,
          closeBrowserSessionFn: async () => {},
        },
      });
      assert.strictEqual(dryRes.dryRun, true);
      assert.strictEqual(dryRes.cancelButtonAvailable, true);
      assert.ok(!dryMock.clicks.includes('row-cancel:17925009'));

      const liveMock = createMockTradePage({
        ordersPayload: sampleOrdersPayload,
        cancelNeedsConfirm: true,
        postOrderResponse: {
          status: 200,
          body: { message: 'Order withdrawn', data: { status: 'WITHDRAWN' } },
        },
      });
      let cancelDbArgs = null;

      const liveRes = await executeCancelOrder({
        orderId: '17925009',
        dryRun: false,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => liveMock.page,
          closeBrowserSessionFn: async () => {},
          updateTradeOrderByStockbitIdFn: async (args) => {
            cancelDbArgs = args;
            return { updated: true, affectedRows: 1, stockbitOrderId: args.stockbitOrderId };
          },
        },
      });

      assert.strictEqual(liveRes.dryRun, false);
      assert.ok(liveMock.clicks.includes('row-cancel:17925009'));
      assert.ok(liveMock.clicks.includes('confirm-cancel:Yes'));
      assert.strictEqual(liveRes.cancelResult.status, 'WITHDRAWN');
      assert.strictEqual(cancelDbArgs.status, 'WITHDRAWN');
    });

    it('executeCancelOrder harus menolak order berstatus MATCH tanpa mengklik Cancel', async () => {
      const mock = createMockTradePage({ ordersPayload: sampleOrdersPayload });
      await assert.rejects(
        () =>
          executeCancelOrder({
            orderId: '17924579',
            _deps: {
              openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
              setupScraperPageFn: async () => mock.page,
              closeBrowserSessionFn: async () => {},
            },
          }),
        (err) => err.statusCode === 422 && err.code === 'ORDER_NOT_CANCELLABLE'
      );
      assert.ok(!mock.clicks.some((c) => c.startsWith('row-cancel:')));
    });
  });

  describe('normalizePriceMode(), resolveHakaHakiPrice(), validateAraArbBounds(), & validateBuyBalanceSufficiency()', () => {
    it('normalizePriceMode harus mendukung LIMIT (default), HAKA, HAKI dan menolak nilai invalid (400)', () => {
      assert.strictEqual(normalizePriceMode(undefined), 'LIMIT');
      assert.strictEqual(normalizePriceMode(''), 'LIMIT');
      assert.strictEqual(normalizePriceMode('haka'), 'HAKA');
      assert.strictEqual(normalizePriceMode('HAKI'), 'HAKI');
      assert.throws(
        () => normalizePriceMode('MARKET'),
        (err) => err.statusCode === 400 && err.code === 'INVALID_PRICE_MODE'
      );
    });

    it('resolveHakaHakiPrice harus mengambil Best Offer untuk HAKA dan Best Bid untuk HAKI', () => {
      const ctx = {
        badgeBestBid: 5800,
        badgeBestOffer: 5825,
        orderbookBids: [5800, 5775],
        orderbookOffers: [5825, 5850],
      };

      const haka = resolveHakaHakiPrice({ priceMode: 'HAKA', marketContext: ctx, side: 'BUY', symbol: 'BBCA' });
      assert.strictEqual(haka.resolvedPrice, 5825);
      assert.strictEqual(haka.source, 'MODAL_BADGE_OFFER');

      const haki = resolveHakaHakiPrice({ priceMode: 'HAKI', marketContext: ctx, side: 'SELL', symbol: 'BBCA' });
      assert.strictEqual(haki.resolvedPrice, 5800);
      assert.strictEqual(haki.source, 'MODAL_BADGE_BID');

      assert.throws(
        () => resolveHakaHakiPrice({ priceMode: 'HAKA', marketContext: { orderbookBids: [5800] }, symbol: 'BBCA' }),
        (err) => err.statusCode === 422 && err.code === 'HAKA_PRICE_UNAVAILABLE'
      );

      assert.throws(
        () => resolveHakaHakiPrice({ priceMode: 'HAKI', marketContext: { orderbookOffers: [5825] }, symbol: 'BBCA' }),
        (err) => err.statusCode === 422 && err.code === 'HAKI_PRICE_UNAVAILABLE'
      );
    });

    it('validateAraArbBounds harus menolak harga di atas ARA atau di bawah ARB kecuali skipAraArbCheck=true', () => {
      assert.throws(
        () => validateAraArbBounds({ price: 7100, ara: 7075, arb: 5500, symbol: 'BBCA' }),
        (err) => err.statusCode === 422 && err.code === 'PRICE_ABOVE_ARA'
      );

      assert.throws(
        () => validateAraArbBounds({ price: 5475, ara: 7075, arb: 5500, symbol: 'BBCA' }),
        (err) => err.statusCode === 422 && err.code === 'PRICE_BELOW_ARB'
      );

      const valid = validateAraArbBounds({ price: 5800, ara: 7075, arb: 5500, symbol: 'BBCA' });
      assert.strictEqual(valid.checked, true);
      assert.strictEqual(valid.valid, true);

      const skipped = validateAraArbBounds({ price: 9000, ara: 7075, arb: 5500, skipAraArbCheck: true });
      assert.strictEqual(skipped.checked, false);
    });

    it('validateBuyBalanceSufficiency harus menolak jika saldo kurang beserta shortfall & maxAffordableLot', () => {
      assert.throws(
        () =>
          validateBuyBalanceSufficiency({
            price: 5800,
            lot: 10,
            tradingBalance: 5000000,
            buyFeeRate: DEFAULT_BUY_FEE_RATE,
            symbol: 'BBCA',
          }),
        (err) =>
          err.statusCode === 422 &&
          err.code === 'INSUFFICIENT_BALANCE' &&
          err.details.maxAffordableLot === 8 &&
          err.details.shortfall > 0
      );

      const ok = validateBuyBalanceSufficiency({
        price: 5800,
        lot: 5,
        tradingBalance: 5000000,
        buyFeeRate: DEFAULT_BUY_FEE_RATE,
        symbol: 'BBCA',
      });
      assert.strictEqual(ok.checked, true);
      assert.strictEqual(ok.sufficient, true);
      assert.strictEqual(ok.maxAffordableLot, 8);
    });

    it('executeBuyOrder dengan priceMode HAKA harus mengambil Best Offer tanpa input price manual', async () => {
      const mock = createMockTradePage({
        modalSide: 'BUY',
        marketContext: {
          araText: '7,075',
          arbText: '5,500',
          tradingBalanceText: '99,985,070',
          badgeBestBidText: '5,800',
          badgeBestOfferText: '5,825',
        },
      });

      const res = await executeBuyOrder({
        symbol: 'BBCA',
        lot: 2,
        priceMode: 'HAKA',
        dryRun: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
        },
      });

      assert.strictEqual(res.priceResolution.priceMode, 'HAKA');
      assert.strictEqual(res.priceResolution.resolvedPrice, 5825);
      assert.strictEqual(res.appliedForm.price, 5825);
      assert.strictEqual(res.marketBounds.ara, 7075);
      assert.strictEqual(res.marketBounds.arb, 5500);
      assert.strictEqual(res.balanceCheck.sufficient, true);
    });

    it('executeSellOrder dengan priceMode HAKI harus mengambil Best Bid tanpa input price manual', async () => {
      const mock = createMockTradePage({
        modalSide: 'SELL',
        availableLot: 3,
        portfolioPayload: {
          data: {
            trading_balance: 99985070,
            result: [{ symbol: 'AXIO', available_lot: 3, balance_lot: 3, price: { market: 152, average: 149 } }],
          },
        },
        marketContext: {
          araText: '204',
          arbText: '142',
          badgeBestBidText: '151',
          badgeBestOfferText: '152',
        },
      });

      const res = await executeSellOrder({
        symbol: 'AXIO',
        lot: 1,
        priceMode: 'HAKI',
        dryRun: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
        },
      });

      assert.strictEqual(res.priceResolution.priceMode, 'HAKI');
      assert.strictEqual(res.priceResolution.resolvedPrice, 151);
      assert.strictEqual(res.appliedForm.price, 151);
      assert.strictEqual(res.marketBounds.ara, 204);
      assert.strictEqual(res.marketBounds.arb, 142);
    });

    it('executeBuyOrder harus menolak harga di atas ARA dan saldo tidak cukup sebelum klik Place Order', async () => {
      const araMock = createMockTradePage({
        modalSide: 'BUY',
        marketContext: { araText: '7,075', arbText: '5,500', tradingBalanceText: '99,985,070' },
      });

      await assert.rejects(
        () =>
          executeBuyOrder({
            symbol: 'BBCA',
            price: 7200,
            lot: 1,
            _deps: {
              openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
              setupScraperPageFn: async () => araMock.page,
              closeBrowserSessionFn: async () => {},
            },
          }),
        (err) => err.statusCode === 422 && err.code === 'PRICE_ABOVE_ARA'
      );
      assert.ok(!araMock.clicks.includes('place-order'));

      const balanceMock = createMockTradePage({
        modalSide: 'BUY',
        marketContext: { araText: '7,075', arbText: '5,500', tradingBalanceText: '500,000' },
      });

      await assert.rejects(
        () =>
          executeBuyOrder({
            symbol: 'BBCA',
            price: 5800,
            lot: 5,
            _deps: {
              openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
              setupScraperPageFn: async () => balanceMock.page,
              closeBrowserSessionFn: async () => {},
            },
          }),
        (err) => err.statusCode === 422 && err.code === 'INSUFFICIENT_BALANCE'
      );
      assert.ok(!balanceMock.clicks.includes('place-order'));
    });

    it('snapPriceToIdxTick, calculateBreakEvenSellPrice, dan validateSellAntiLoss bekerja akurat sesuai fraksi BEI', () => {
      assert.strictEqual(snapPriceToIdxTick(149.3, 'ceil'), 150);
      assert.strictEqual(snapPriceToIdxTick(5812, 'nearest'), 5800);
      assert.strictEqual(snapPriceToIdxTick(5812, 'ceil'), 5825);

      const bep = calculateBreakEvenSellPrice({ averagePrice: 149.3, sellFeeRate: DEFAULT_SELL_FEE_RATE });
      assert.strictEqual(bep.minNonLossPrice, 150);
      assert.ok(bep.rawBreakEvenPrice > 149.3);

      const pass = validateSellAntiLoss({
        price: 150,
        averagePrice: 149.3,
        sellFeeRate: DEFAULT_SELL_FEE_RATE,
        symbol: 'AXIO',
        preventLoss: true,
      });
      assert.strictEqual(pass.checked, true);
      assert.strictEqual(pass.passed, true);

      assert.throws(
        () =>
          validateSellAntiLoss({
            price: 149,
            averagePrice: 149.3,
            sellFeeRate: DEFAULT_SELL_FEE_RATE,
            symbol: 'AXIO',
            preventLoss: true,
          }),
        (err) => err.statusCode === 422 && err.code === 'SELL_BELOW_BREAKEVEN'
      );
    });

    it('executeSellOrder dengan preventLoss=true menolak harga jual di bawah BEP+fee dan meloloskan harga >= BEP', async () => {
      const mock = createMockTradePage({
        modalSide: 'SELL',
        availableLot: 2,
        portfolioPayload: {
          data: {
            trading_balance: 99985070,
            result: [{ symbol: 'AXIO', available_lot: 2, balance_lot: 2, price: { market: 148, average: 149.3 } }],
          },
        },
        marketContext: {
          araText: '204',
          arbText: '140',
          badgeBestBidText: '148',
          badgeBestOfferText: '149',
        },
      });

      await assert.rejects(
        () =>
          executeSellOrder({
            symbol: 'AXIO',
            price: 149,
            lot: 1,
            dryRun: true,
            preventLoss: true,
            _deps: {
              openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
              setupScraperPageFn: async () => mock.page,
              closeBrowserSessionFn: async () => {},
            },
          }),
        (err) => err.statusCode === 422 && err.code === 'SELL_BELOW_BREAKEVEN'
      );

      const okRes = await executeSellOrder({
        symbol: 'AXIO',
        price: 150,
        lot: 1,
        dryRun: true,
        preventLoss: true,
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
        },
      });
      assert.strictEqual(okRes.antiLossCheck.checked, true);
      assert.strictEqual(okRes.antiLossCheck.minNonLossPrice, 150);
    });

    it('getTradingSymbolQuote mengembalikan quote pasar lengkap (suggestedBuyPrice, ARA/ARB, bid/offer) tanpa mengubah akun', async () => {
      const mock = createMockTradePage({
        url: 'https://stockbit.com/symbol/AXIO',
        orderbookPayload: {
          data: {
            lastprice: 152,
            previous: 155,
            percentage: -1.94,
            bid: [{ price: 151, lot: 200, que_num: 12 }],
            offer: [{ price: 152, lot: 150, que_num: 8 }],
          },
        },
        domQuote: {
          companyName: 'Tera Data Indonusa Tbk.',
          lastPriceText: '152',
          priceChangePctText: '-1.94%',
          notFound: false,
        },
        marketContext: {
          araText: '208',
          arbText: '132',
          prevText: '155',
          badgeBestBidText: '151',
          badgeBestOfferText: '152',
          tradingBalanceText: '99,985,070',
        },
      });

      const quoteRes = await getTradingSymbolQuote({
        symbol: 'axio',
        _deps: {
          openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
          setupScraperPageFn: async () => mock.page,
          closeBrowserSessionFn: async () => {},
        },
      });

      assert.strictEqual(quoteRes.symbol, 'AXIO');
      assert.strictEqual(quoteRes.accountStatus.accountType, 'VIRTUAL');
      assert.strictEqual(quoteRes.quote.lastPrice, 152);
      assert.strictEqual(quoteRes.quote.bestBid, 151);
      assert.strictEqual(quoteRes.quote.bestOffer, 152);
      assert.strictEqual(quoteRes.quote.ara, 208);
      assert.strictEqual(quoteRes.quote.arb, 132);
      assert.strictEqual(quoteRes.quote.suggestedBuyPrice, 152);
      assert.strictEqual(quoteRes.quote.suggestedSellMarketPrice, 151);
      assert.ok(!mock.clicks.some((c) => c.startsWith('switch-attempt')));

      const notFoundMock = createMockTradePage({
        url: 'https://stockbit.com/symbol/ZZZZ',
        hasBuyButton: false,
        domQuote: { companyName: null, lastPriceText: null, priceChangePctText: null, notFound: true },
      });

      await assert.rejects(
        () =>
          getTradingSymbolQuote({
            symbol: 'ZZZZ',
            _deps: {
              openBrowserSessionFn: async () => ({ browser: {}, isConnected: true }),
              setupScraperPageFn: async () => notFoundMock.page,
              closeBrowserSessionFn: async () => {},
            },
          }),
        (err) => err.statusCode === 404 && err.code === 'SYMBOL_NOT_FOUND'
      );
    });
  });
});
