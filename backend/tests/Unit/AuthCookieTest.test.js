import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCookies,
  isStockbitUrl,
  isAuthFlowUrl,
  hasValidAuthenticatedCookies,
  isPageSessionReady,
  waitForLoginCompletion,
  ensurePageAuthenticated,
} from '../../src/services/authCookieService.js';

describe('AuthCookieTest (Unit)', () => {
  it('harus menormalisasi format array cookies Puppeteer standar', () => {
    const raw = [
      { name: 'token', value: 'xyz123', domain: '.stockbit.com' },
      { name: 'session_id', value: 'sess456' },
    ];
    const normalized = normalizeCookies(raw);

    assert.strictEqual(normalized.length, 2);
    assert.strictEqual(normalized[0].name, 'token');
    assert.strictEqual(normalized[0].value, 'xyz123');
    assert.strictEqual(normalized[0].domain, '.stockbit.com');
  });

  it('harus menormalisasi format objek key-value sederhana', () => {
    const raw = {
      token: 'abc789',
      userId: 1001,
    };
    const normalized = normalizeCookies(raw);

    assert.strictEqual(normalized.length, 2);
    assert.strictEqual(normalized[0].name, 'token');
    assert.strictEqual(normalized[0].value, 'abc789');
    assert.strictEqual(normalized[1].name, 'userId');
    assert.strictEqual(normalized[1].value, '1001');
  });

  it('harus menormalisasi format teks header cookies (name=value; other=123)', () => {
    const raw = 'sb_token=secret123; device=chrome; tracking=on';
    const normalized = normalizeCookies(raw);

    assert.strictEqual(normalized.length, 3);
    assert.strictEqual(normalized[0].name, 'sb_token');
    assert.strictEqual(normalized[0].value, 'secret123');
    assert.strictEqual(normalized[1].name, 'device');
    assert.strictEqual(normalized[1].value, 'chrome');
  });

  it('harus mengembalikan array kosong jika input null atau undefined', () => {
    assert.deepStrictEqual(normalizeCookies(null), []);
    assert.deepStrictEqual(normalizeCookies(undefined), []);
  });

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

  describe('hasValidAuthenticatedCookies()', () => {
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString();

    it('tidak boleh menganggap sb_is_social_logged_in atau credentialStorage kosong sebagai sesi login valid', () => {
      assert.strictEqual(hasValidAuthenticatedCookies([{ name: 'sb_is_social_logged_in', value: '1' }]), false);

      const emptyCredentialStorage = encodeURIComponent(
        JSON.stringify({
          state: { access: null, refresh: null, user: null },
          version: 0,
        })
      );
      assert.strictEqual(
        hasValidAuthenticatedCookies([
          { name: 'sb_is_social_logged_in', value: '1' },
          { name: 'credentialStorage', value: emptyCredentialStorage },
        ]),
        false
      );
    });

    it('harus menolak credentialStorage dengan access token kosong atau sudah expired', () => {
      const noToken = encodeURIComponent(
        JSON.stringify({
          state: { access: { token: '', expired_at: futureIso }, user: { id: 123, username: 'tester' } },
        })
      );
      assert.strictEqual(hasValidAuthenticatedCookies([{ name: 'credentialStorage', value: noToken }]), false);

      const expiredToken = encodeURIComponent(
        JSON.stringify({
          state: { access: { token: 'jwt.abc.def', expired_at: pastIso }, user: { id: 123, username: 'tester' } },
        })
      );
      assert.strictEqual(hasValidAuthenticatedCookies([{ name: 'credentialStorage', value: expiredToken }]), false);
    });

    it('harus menerima credentialStorage dengan access.token valid, belum expired, dan data user lengkap', () => {
      const validCredentialStorage = encodeURIComponent(
        JSON.stringify({
          state: {
            access: { token: 'jwt.valid.token', expired_at: futureIso },
            refresh: { token: 'refresh.valid', expired_at: futureIso },
            user: { id: 99, username: 'investor' },
          },
          version: 0,
        })
      );
      assert.strictEqual(
        hasValidAuthenticatedCookies([{ name: 'credentialStorage', value: validCredentialStorage }]),
        true
      );
    });
  });

  describe('isPageSessionReady() & waitForLoginCompletion() (OTP Guard)', () => {
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    const validCookieValue = encodeURIComponent(
      JSON.stringify({
        state: {
          access: { token: 'jwt.valid.token', expired_at: futureIso },
          user: { id: 42, username: 'trader' },
        },
      })
    );

    it('harus mengembalikan false jika page masih di URL OTP atau menampilkan prompt OTP di DOM', async () => {
      const otpUrlPage = {
        url: () => 'https://stockbit.com/otp',
        cookies: async () => [{ name: 'credentialStorage', value: validCookieValue }],
        evaluate: async () => false,
      };
      assert.strictEqual(await isPageSessionReady(otpUrlPage), false);

      const otpModalPage = {
        url: () => 'https://stockbit.com/watchlist',
        cookies: async () => [{ name: 'credentialStorage', value: validCookieValue }],
        evaluate: async () => true, // prompt OTP masih tampil di DOM
      };
      assert.strictEqual(await isPageSessionReady(otpModalPage), false);
    });

    it('tidak boleh menutup browser prematur saat OTP masih berlangsung lalu sukses setelah OTP selesai', async () => {
      // Simulasi transisi step:
      // 1: /login (belum ada cookie)
      // 2: /otp + cookie pra-OTP (sb_is_social_logged_in)
      // 3: / (modal OTP masih tampil meski cookie sementara ada)
      // 4: /watchlist + cookie valid & tanpa modal OTP (pertama terdeteksi)
      // 5: /watchlist + cookie valid & tanpa modal OTP (verifikasi stabilitas kedua)
      const states = [
        { url: 'https://stockbit.com/login', cookies: [], hasPrompt: true },
        {
          url: 'https://stockbit.com/otp',
          cookies: [{ name: 'sb_is_social_logged_in', value: '1' }],
          hasPrompt: true,
        },
        {
          url: 'https://stockbit.com/',
          cookies: [{ name: 'credentialStorage', value: validCookieValue }],
          hasPrompt: true,
        },
        {
          url: 'https://stockbit.com/watchlist',
          cookies: [{ name: 'credentialStorage', value: validCookieValue }],
          hasPrompt: false,
        },
        {
          url: 'https://stockbit.com/watchlist',
          cookies: [{ name: 'credentialStorage', value: validCookieValue }],
          hasPrompt: false,
        },
      ];

      let step = 0;
      let activeState = states[0];
      const mockPage = {
        isClosed: () => false,
        url: () => {
          activeState = states[Math.min(step, states.length - 1)];
          step++;
          return activeState.url;
        },
        cookies: async () => activeState.cookies,
        evaluate: async () => activeState.hasPrompt,
      };

      const completed = await waitForLoginCompletion(mockPage, {
        browser: { connected: true },
        timeoutMs: 2000,
        pollIntervalMs: 5,
        settleDelayMs: 5,
      });

      assert.ok(completed, 'waitForLoginCompletion harus mengembalikan page (truthy) saat login selesai');
      assert.strictEqual(step, 5);
    });

    it('harus tetap menunggu jika sesi terlihat siap sesaat lalu dialihkan kembali ke OTP saat settle delay', async () => {
      const states = [
        // Cek 1: terlihat siap di /
        {
          url: 'https://stockbit.com/',
          cookies: [{ name: 'credentialStorage', value: validCookieValue }],
          hasPrompt: false,
        },
        // Cek 2 (settle verification): ternyata redirect ke /otp!
        {
          url: 'https://stockbit.com/otp',
          cookies: [{ name: 'sb_is_social_logged_in', value: '1' }],
          hasPrompt: true,
        },
        // Cek 3: masih di /otp
        {
          url: 'https://stockbit.com/otp',
          cookies: [{ name: 'sb_is_social_logged_in', value: '1' }],
          hasPrompt: true,
        },
        // Cek 4: user selesai input OTP -> /watchlist
        {
          url: 'https://stockbit.com/watchlist',
          cookies: [{ name: 'credentialStorage', value: validCookieValue }],
          hasPrompt: false,
        },
        // Cek 5: settle verification lolos
        {
          url: 'https://stockbit.com/watchlist',
          cookies: [{ name: 'credentialStorage', value: validCookieValue }],
          hasPrompt: false,
        },
      ];

      let idx = 0;
      let activeState = states[0];
      const mockPage = {
        isClosed: () => false,
        url: () => {
          activeState = states[Math.min(idx, states.length - 1)];
          idx++;
          return activeState.url;
        },
        cookies: async () => activeState.cookies,
        evaluate: async () => activeState.hasPrompt,
      };

      const completed = await waitForLoginCompletion(mockPage, {
        browser: { connected: true },
        timeoutMs: 2000,
        pollIntervalMs: 5,
        settleDelayMs: 5,
      });

      assert.ok(completed, 'waitForLoginCompletion harus mengembalikan page (truthy) saat login selesai');
      assert.strictEqual(idx, 5);
    });
  });

  describe('ensurePageAuthenticated() (Fallback Dinonaktifkan)', () => {
    it('harus mengembalikan true jika page sudah berada di halaman Stockbit terautentikasi', async () => {
      const mockPage = {
        url: () => 'https://stockbit.com/watchlist',
      };
      assert.strictEqual(await ensurePageAuthenticated(mockPage, 'https://stockbit.com/watchlist'), true);
    });

    it('harus langsung melempar auth error tanpa menjalankan fallback browser saat dialihkan ke /login', async () => {
      const mockPage = {
        url: () => 'https://stockbit.com/login?redirect=/watchlist',
      };

      await assert.rejects(
        () => ensurePageAuthenticated(mockPage, 'https://stockbit.com/watchlist'),
        (err) => {
          assert.strictEqual(err.isAuthError, true);
          assert.match(err.message, /dinonaktifkan/i);
          assert.match(err.message, /cookies\.json/);
          return true;
        }
      );
    });
  });
});
