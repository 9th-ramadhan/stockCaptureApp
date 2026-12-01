import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SCRAPER_USER_AGENT,
  getBrowserConnectUrl,
  openBrowserSession,
  setupScraperPage,
  closeBrowserSession,
} from '../../src/services/browserService.js';

describe('BrowserServiceTest (Unit)', () => {
  describe('getBrowserConnectUrl()', () => {
    it('harus mengembalikan string kosong jika CHROME_BROWSER_URL tidak diset', () => {
      assert.strictEqual(getBrowserConnectUrl({}), '');
      assert.strictEqual(getBrowserConnectUrl({ CHROME_BROWSER_URL: '   ' }), '');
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
          assert.match(err.message, /ECONNREFUSED/);
          return true;
        }
      );
    });

    it('harus memanggil puppeteer.launch saat browserURL kosong', async () => {
      let launchArgs = null;
      const fakeBrowser = { close: async () => {} };

      const result = await openBrowserSession({
        headless: true,
        extraArgs: ['--window-size=1920,1080'],
        browserURL: '',
        puppeteerClient: {
          connect: async () => {
            throw new Error('connect tidak boleh dipanggil');
          },
          launch: async (opts) => {
            launchArgs = opts;
            return fakeBrowser;
          },
        },
      });

      assert.strictEqual(launchArgs.headless, 'new');
      assert.ok(launchArgs.args.includes('--window-size=1920,1080'));
      assert.strictEqual(result.browser, fakeBrowser);
      assert.strictEqual(result.isConnected, false);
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
  });
});
