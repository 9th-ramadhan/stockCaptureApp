import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SCRAPER_USER_AGENT,
  DEFAULT_CHROME_BROWSER_URL,
  resolveConcurrencyLimit,
  getMaxConcurrentTabs,
  getMaxStreamSymbols,
  enableHeavyResourceBlocking,
  buildStaggeredDelays,
  getBrowserConnectUrl,
  isLoopbackHost,
  resolveRemoteBrowserWSEndpoint,
  openBrowserSession,
  setupScraperPage,
  closeBrowserSession,
} from '../../src/services/browserService.js';

describe('BrowserServiceTest (Unit)', () => {
  describe('getBrowserConnectUrl()', () => {
    it('harus mengembalikan DEFAULT_CHROME_BROWSER_URL jika CHROME_BROWSER_URL tidak diset atau kosong', () => {
      assert.strictEqual(getBrowserConnectUrl({}), DEFAULT_CHROME_BROWSER_URL);
      assert.strictEqual(getBrowserConnectUrl({ CHROME_BROWSER_URL: '   ' }), DEFAULT_CHROME_BROWSER_URL);
    });

    it('harus men-trim nilai CHROME_BROWSER_URL', () => {
      assert.strictEqual(
        getBrowserConnectUrl({ CHROME_BROWSER_URL: '  http://127.0.0.1:9222  ' }),
        'http://127.0.0.1:9222'
      );
    });
  });

  describe('openBrowserSession()', () => {
    it('harus memanggil puppeteer.connect dengan browserURL untuk endpoint HTTP', async () => {
      let connectArgs = null;
      let launchCalled = false;
      const fakeBrowser = { disconnect() {} };

      const result = await openBrowserSession({
        browserURL: 'http://127.0.0.1:9222',
        puppeteerClient: {
          connect: async (opts) => {
            connectArgs = opts;
            return fakeBrowser;
          },
          launch: async () => {
            launchCalled = true;
            return {};
          },
        },
      });

      assert.strictEqual(launchCalled, false);
      assert.deepStrictEqual(connectArgs, {
        browserURL: 'http://127.0.0.1:9222',
        defaultViewport: null,
      });
      assert.strictEqual(result.browser, fakeBrowser);
      assert.strictEqual(result.isConnected, true);
    });

    it('harus memanggil puppeteer.connect dengan browserWSEndpoint untuk URL WebSocket', async () => {
      let connectArgs = null;
      const fakeBrowser = { disconnect() {} };

      const result = await openBrowserSession({
        browserURL: 'ws://127.0.0.1:9222/devtools/browser/abc',
        puppeteerClient: {
          connect: async (opts) => {
            connectArgs = opts;
            return fakeBrowser;
          },
          launch: async () => ({}),
        },
      });

      assert.deepStrictEqual(connectArgs, {
        browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc',
        defaultViewport: null,
      });
      assert.strictEqual(result.isConnected, true);
    });

    it('harus melempar error informatif jika koneksi remote debugging gagal', async () => {
      await assert.rejects(
        () =>
          openBrowserSession({
            browserURL: 'http://127.0.0.1:9222',
            puppeteerClient: {
              connect: async () => {
                throw new Error('ECONNREFUSED');
              },
              launch: async () => ({}),
            },
          }),
        (err) => {
          assert.match(err.message, /remote debugging/i);
          assert.match(err.message, /--remote-debugging-port=9222/);
          assert.match(err.message, /npm run login/i);
          assert.match(err.message, /ECONNREFUSED/);
          return true;
        }
      );
    });

    it('harus tetap terhubung ke DEFAULT_CHROME_BROWSER_URL via puppeteer.connect saat browserURL kosong', async () => {
      let connectArgs = null;
      const fakeBrowser = { disconnect() {} };

      const result = await openBrowserSession({
        browserURL: '',
        puppeteerClient: {
          connect: async (opts) => {
            connectArgs = opts;
            return fakeBrowser;
          },
          launch: async () => {
            throw new Error('launch tidak boleh dipanggil pada mode Chrome interaktif');
          },
        },
      });

      assert.deepStrictEqual(connectArgs, {
        browserURL: DEFAULT_CHROME_BROWSER_URL,
        defaultViewport: null,
      });
      assert.strictEqual(result.browser, fakeBrowser);
      assert.strictEqual(result.isConnected, true);
    });

    it('harus me-rewrite webSocketDebuggerUrl untuk endpoint remote container non-loopback', async () => {
      let connectArgs = null;
      const fakeBrowser = { disconnect() {} };

      assert.strictEqual(isLoopbackHost('localhost'), true);
      assert.strictEqual(isLoopbackHost('127.0.0.1'), true);
      assert.strictEqual(isLoopbackHost('::1'), true);
      assert.strictEqual(isLoopbackHost('browser'), false);
      assert.strictEqual(isLoopbackHost('10.0.0.5'), false);

      assert.strictEqual(await resolveRemoteBrowserWSEndpoint('http://127.0.0.1:9222'), null);
      assert.strictEqual(
        await resolveRemoteBrowserWSEndpoint('ws://browser:9222/devtools/browser/xyz'),
        'ws://browser:9222/devtools/browser/xyz'
      );

      const rewritten = await resolveRemoteBrowserWSEndpoint('http://browser:9222', async (url) => {
        assert.strictEqual(url, 'http://browser:9222/json/version');
        return {
          ok: true,
          json: async () => ({
            webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/abc-123',
          }),
        };
      });
      assert.strictEqual(rewritten, 'ws://browser:9222/devtools/browser/abc-123');

      const result = await openBrowserSession({
        browserURL: 'http://browser:9222',
        fetchFn: async () => ({
          ok: true,
          json: async () => ({
            webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/abc-123',
          }),
        }),
        puppeteerClient: {
          connect: async (opts) => {
            connectArgs = opts;
            return fakeBrowser;
          },
          launch: async () => ({}),
        },
      });

      assert.deepStrictEqual(connectArgs, {
        browserWSEndpoint: 'ws://browser:9222/devtools/browser/abc-123',
        defaultViewport: null,
      });
      assert.strictEqual(result.browser, fakeBrowser);
      assert.strictEqual(result.isConnected, true);
    });
  });

  describe('setupScraperPage()', () => {
    it('tidak boleh menimpa viewport dan User-Agent saat isConnected=true', async () => {
      let viewportCalled = false;
      let uaCalled = false;
      const mockPage = {
        setViewport: async () => {
          viewportCalled = true;
        },
        setUserAgent: async () => {
          uaCalled = true;
        },
      };

      const page = await setupScraperPage({ newPage: async () => mockPage }, { isConnected: true });
      assert.strictEqual(page, mockPage);
      assert.strictEqual(viewportCalled, false);
      assert.strictEqual(uaCalled, false);
    });

    it('harus mengatur viewport dan User-Agent default saat isConnected=false', async () => {
      let capturedViewport = null;
      let capturedUa = null;
      const mockPage = {
        setViewport: async (vp) => {
          capturedViewport = vp;
        },
        setUserAgent: async (ua) => {
          capturedUa = ua;
        },
      };

      await setupScraperPage(
        { newPage: async () => mockPage },
        { isConnected: false, viewport: { width: 1440, height: 900 } }
      );
      assert.deepStrictEqual(capturedViewport, { width: 1440, height: 900 });
      assert.strictEqual(capturedUa, DEFAULT_SCRAPER_USER_AGENT);
    });
  });

  describe('closeBrowserSession()', () => {
    it('harus menutup tab sementara dan memanggil disconnect (bukan close) pada mode connect', async () => {
      let pageClosed = false;
      let disconnected = false;
      let closed = false;

      await closeBrowserSession(
        {
          disconnect: () => {
            disconnected = true;
          },
          close: async () => {
            closed = true;
          },
        },
        true,
        [
          {
            isClosed: () => false,
            close: async () => {
              pageClosed = true;
            },
          },
        ]
      );

      assert.strictEqual(pageClosed, true);
      assert.strictEqual(disconnected, true);
      assert.strictEqual(closed, false);
    });

    it('harus memanggil browser.close pada mode launch biasa', async () => {
      let disconnected = false;
      let closed = false;

      await closeBrowserSession(
        {
          disconnect: () => {
            disconnected = true;
          },
          close: async () => {
            closed = true;
          },
        },
        false
      );

      assert.strictEqual(disconnected, false);
      assert.strictEqual(closed, true);
    });

    it('harus menutup seluruh tab pekerja secara paralel meski salah satu gagal', async () => {
      let closedCount = 0;
      await closeBrowserSession(
        { close: async () => {} },
        false,
        [
          { isClosed: () => false, close: async () => { closedCount++; } },
          { isClosed: () => false, close: async () => { throw new Error('Tab sudah tertutup'); } },
          { isClosed: () => false, close: async () => { closedCount++; } },
        ]
      );
      assert.strictEqual(closedCount, 2);
    });
  });

  describe('Concurrency Helpers & Resource Blocking', () => {
    it('resolveConcurrencyLimit harus mengklam nilai antara 1 dan 4 dengan default 4', () => {
      assert.strictEqual(resolveConcurrencyLimit(undefined), 4);
      assert.strictEqual(resolveConcurrencyLimit(''), 4);
      assert.strictEqual(resolveConcurrencyLimit('abc'), 4);
      assert.strictEqual(resolveConcurrencyLimit(0), 1);
      assert.strictEqual(resolveConcurrencyLimit(-5), 1);
      assert.strictEqual(resolveConcurrencyLimit(2), 2);
      assert.strictEqual(resolveConcurrencyLimit(10), 4);
    });

    it('getMaxConcurrentTabs dan getMaxStreamSymbols harus membaca config secara dinamis, diklamp 1..4, dan independen satu sama lain', () => {
      assert.strictEqual(getMaxConcurrentTabs({}), 4);
      assert.strictEqual(getMaxConcurrentTabs({ capture: { maxConcurrentTabs: 3 } }), 3);
      assert.strictEqual(getMaxConcurrentTabs({ capture: { maxConcurrentTabs: 9 } }), 4);
      assert.strictEqual(getMaxStreamSymbols({ stream: { maxStreamSymbols: 6 } }), 4);
      assert.strictEqual(
        getMaxStreamSymbols({ capture: { maxConcurrentTabs: 2 }, stream: { maxStreamSymbols: 4 } }),
        4
      );
      assert.strictEqual(
        getMaxStreamSymbols({ capture: { maxConcurrentTabs: 4 }, stream: { maxStreamSymbols: 2 } }),
        2
      );
    });

    it('enableHeavyResourceBlocking harus memblokir image, font, media dan meneruskan document/script', async () => {
      let requestHandler = null;
      let interceptionEnabled = false;
      const aborted = [];
      const continued = [];

      const mockPage = {
        setRequestInterception: async (flag) => {
          interceptionEnabled = flag;
        },
        on: (event, fn) => {
          if (event === 'request') requestHandler = fn;
        },
      };

      await enableHeavyResourceBlocking(mockPage);
      assert.strictEqual(interceptionEnabled, true);
      assert.strictEqual(typeof requestHandler, 'function');

      for (const type of ['image', 'font', 'media', 'document', 'xhr']) {
        requestHandler({
          resourceType: () => type,
          isInterceptResolutionHandled: () => false,
          abort: async () => aborted.push(type),
          continue: async () => continued.push(type),
        });
      }

      assert.deepStrictEqual(aborted, ['image', 'font', 'media']);
      assert.deepStrictEqual(continued, ['document', 'xhr']);
    });

    it('buildStaggeredDelays harus menghasilkan delay kumulatif dengan tab pertama 0 ms', () => {
      const delays = buildStaggeredDelays(4, [500, 1000]);
      assert.strictEqual(delays.length, 4);
      assert.strictEqual(delays[0], 0);
      for (let i = 1; i < delays.length; i++) {
        const diff = delays[i] - delays[i - 1];
        assert.ok(diff >= 500 && diff <= 1000, `Selisih stagger ${diff}ms harus antara 500-1000ms`);
      }
    });
  });
});
