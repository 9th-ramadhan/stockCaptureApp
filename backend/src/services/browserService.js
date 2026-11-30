import fsSync from 'fs';
import path from 'path';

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
