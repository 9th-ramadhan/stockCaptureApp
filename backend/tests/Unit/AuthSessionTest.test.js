import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STOCKBIT_LOGIN_URL,
  isStockbitUrl,
  isAuthFlowUrl,
  ensurePageAuthenticated,
  checkInteractiveChromeAvailable,
  openInteractiveLoginSession,
} from '../../src/services/authSessionService.js';

describe('AuthSessionTest (Unit)', () => {
  describe('isStockbitUrl() & isAuthFlowUrl()', () => {
    it('harus mengenali URL login, OTP, 2FA, OAuth, dan query ?redirect=/watchlist sebagai alur auth', () => {
      assert.strictEqual(isStockbitUrl('https://stockbit.com/watchlist'), true);
      assert.strictEqual(isStockbitUrl('https://app.stockbit.com/symbol/BBCA'), true);
      assert.strictEqual(isStockbitUrl('https://accounts.google.com/signin'), false);

      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/login'), true);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/login?redirect=/watchlist'), true);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/otp'), true);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/verify-otp'), true);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/security/verification'), true);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/2fa'), true);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/auth/callback'), true);
      assert.strictEqual(isAuthFlowUrl('https://accounts.google.com/o/oauth2/v2/auth?next=/watchlist'), true);
      assert.strictEqual(isAuthFlowUrl('about:blank'), true);
    });

    it('harus mengenali URL terautentikasi Stockbit sebagai bukan alur auth', () => {
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/watchlist'), false);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/symbol/BBCA'), false);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/stream'), false);
      assert.strictEqual(isAuthFlowUrl('https://stockbit.com/'), false);
    });
  });

  describe('ensurePageAuthenticated()', () => {
    it('harus mengembalikan true jika page sudah berada di halaman Stockbit terautentikasi', async () => {
      const mockPage = {
        url: () => 'https://stockbit.com/watchlist',
      };
      assert.strictEqual(await ensurePageAuthenticated(mockPage, 'https://stockbit.com/watchlist'), true);
    });

    it('harus melempar auth error 401 mengarahkan ke Chrome interaktif saat dialihkan ke /login', async () => {
      const mockPage = {
        url: () => 'https://stockbit.com/login?redirect=/watchlist',
      };

      await assert.rejects(
        () => ensurePageAuthenticated(mockPage, 'https://stockbit.com/watchlist'),
        (err) => {
          assert.strictEqual(err.isAuthError, true);
          assert.strictEqual(err.statusCode, 401);
          assert.match(err.message, /Chrome interaktif/i);
          assert.match(err.message, /npm run login/i);
          assert.doesNotMatch(err.message, /cookies\.json/i);
          return true;
        }
      );
    });
  });

  describe('checkInteractiveChromeAvailable()', () => {
    it('harus mengembalikan available=true saat /json/version merespons 200 JSON', async () => {
      let requestedUrl = null;
      const res = await checkInteractiveChromeAvailable('http://127.0.0.1:9222/', async (url) => {
        requestedUrl = url;
        return {
          ok: true,
          json: async () => ({ Browser: 'Chrome/131.0.0.0' }),
        };
      });

      assert.strictEqual(requestedUrl, 'http://127.0.0.1:9222/json/version');
      assert.strictEqual(res.available, true);
      assert.strictEqual(res.info.Browser, 'Chrome/131.0.0.0');
    });

    it('harus mengembalikan available=false saat fetch gagal atau status non-OK', async () => {
      const failRes = await checkInteractiveChromeAvailable('http://127.0.0.1:9222', async () => {
        throw new Error('ECONNREFUSED');
      });
      assert.strictEqual(failRes.available, false);

      const badStatusRes = await checkInteractiveChromeAvailable('http://127.0.0.1:9222', async () => ({
        ok: false,
      }));
      assert.strictEqual(badStatusRes.available, false);
    });
  });

  describe('openInteractiveLoginSession()', () => {
    it('harus meluncurkan Chrome dengan --remote-debugging-port=9222 dan --user-data-dir saat belum aktif', async () => {
      let spawnCall = null;
      let unrefCalled = false;
      let fetchCalls = 0;
      const testProfileDir = path.join(os.tmpdir(), `chrome-stockbit-test-${Date.now()}`);

      try {
        const result = await openInteractiveLoginSession({
          browserURL: 'http://127.0.0.1:9222',
          userDataDir: testProfileDir,
          executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          waitTimeoutMs: 1000,
          pollIntervalMs: 5,
          fetchFn: async () => {
            fetchCalls++;
            if (fetchCalls === 1) {
              throw new Error('ECONNREFUSED');
            }
            return { ok: true, json: async () => ({ Browser: 'Chrome/131.0' }) };
          },
          spawnFn: (bin, args, opts) => {
            spawnCall = { bin, args, opts };
            return {
              unref: () => {
                unrefCalled = true;
              },
            };
          },
        });

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.alreadyRunning, false);
        assert.strictEqual(result.loginUrl, DEFAULT_STOCKBIT_LOGIN_URL);
        assert.ok(spawnCall);
        assert.strictEqual(spawnCall.bin, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
        assert.ok(spawnCall.args.includes('--remote-debugging-port=9222'));
        assert.ok(spawnCall.args.includes(`--user-data-dir=${testProfileDir}`));
        assert.ok(spawnCall.args.includes(DEFAULT_STOCKBIT_LOGIN_URL));
        assert.strictEqual(spawnCall.opts.detached, true);
        assert.strictEqual(unrefCalled, true);
      } finally {
        await fs.rm(testProfileDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    it('harus membuka tab login baru dan memanggil disconnect (bukan close) saat Chrome interaktif sudah aktif', async () => {
      let navigatedUrl = null;
      let bringToFrontCalled = false;
      let disconnected = false;
      let closed = false;
      let spawnCalled = false;

      const fakePage = {
        goto: async (url) => {
          navigatedUrl = url;
        },
        bringToFront: async () => {
          bringToFrontCalled = true;
        },
      };

      const fakeBrowser = {
        newPage: async () => fakePage,
        disconnect: () => {
          disconnected = true;
        },
        close: async () => {
          closed = true;
        },
      };

      const result = await openInteractiveLoginSession({
        browserURL: 'http://127.0.0.1:9222',
        userDataDir: 'C:\\ChromeStockbitProfile',
        fetchFn: async () => ({ ok: true, json: async () => ({ Browser: 'Chrome/131.0' }) }),
        spawnFn: () => {
          spawnCalled = true;
          return {};
        },
        puppeteerClient: {
          connect: async () => fakeBrowser,
        },
      });

      assert.strictEqual(spawnCalled, false);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.alreadyRunning, true);
      assert.strictEqual(navigatedUrl, DEFAULT_STOCKBIT_LOGIN_URL);
      assert.strictEqual(bringToFrontCalled, true);
      assert.strictEqual(disconnected, true);
      assert.strictEqual(closed, false);
    });

    it('harus me-rewrite webSocketDebuggerUrl saat terhubung ke browser container remote (http://browser:9222)', async () => {
      let connectArgs = null;
      let navigatedUrl = null;
      let disconnected = false;

      const fakePage = {
        goto: async (url) => {
          navigatedUrl = url;
        },
        bringToFront: async () => {},
      };

      const fakeBrowser = {
        newPage: async () => fakePage,
        disconnect: () => {
          disconnected = true;
        },
      };

      const result = await openInteractiveLoginSession({
        browserURL: 'http://browser:9222',
        fetchFn: async (url) => {
          assert.strictEqual(url, 'http://browser:9222/json/version');
          return {
            ok: true,
            json: async () => ({
              webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/remote-1',
            }),
          };
        },
        puppeteerClient: {
          connect: async (opts) => {
            connectArgs = opts;
            return fakeBrowser;
          },
        },
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.alreadyRunning, true);
      assert.deepStrictEqual(connectArgs, {
        browserWSEndpoint: 'ws://browser:9222/devtools/browser/remote-1',
        defaultViewport: null,
      });
      assert.strictEqual(navigatedUrl, DEFAULT_STOCKBIT_LOGIN_URL);
      assert.strictEqual(disconnected, true);
    });

    it('harus melempar error tanpa memanggil spawn saat target browser remote (http://browser:9222) tidak tersedia', async () => {
      let spawnCalled = false;

      await assert.rejects(
        () =>
          openInteractiveLoginSession({
            browserURL: 'http://browser:9222',
            fetchFn: async () => {
              throw new Error('ECONNREFUSED');
            },
            spawnFn: () => {
              spawnCalled = true;
              return {};
            },
          }),
        (err) => {
          assert.match(err.message, /browser:9222/);
          assert.match(err.message, /noVNC/i);
          return true;
        }
      );

      assert.strictEqual(spawnCalled, false);
    });
  });
});
