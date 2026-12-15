const intFormatter = new Intl.NumberFormat('id-ID', {
  maximumFractionDigits: 0,
});

/**
 * Format angka bulat dengan pemisah ribuan id-ID
 */
export function formatInt(val) {
  if (val === null || val === undefined || val === '') return '-';
  const num = Number(val);
  if (Number.isNaN(num)) return '-';
  return intFormatter.format(Math.round(num));
}

/**
 * Format angka desimal id-ID
 */
export function formatDecimal(val, digits = 2) {
  if (val === null || val === undefined || val === '') return '-';
  const num = Number(val);
  if (Number.isNaN(num)) return '-';
  return new Intl.NumberFormat('id-ID', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(num);
}

/**
 * Format nilai transaksi Rupiah ringkas (T, B, M, K) dengan tetap menjaga keterbacaan tabel
 */
export function formatCompactValue(val) {
  if (val === null || val === undefined || val === '') return '-';
  const num = Number(val);
  if (Number.isNaN(num)) return '-';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e12) return `${sign}${formatDecimal(abs / 1e12, 2)} T`;
  if (abs >= 1e9) return `${sign}${formatDecimal(abs / 1e9, 2)} B`;
  if (abs >= 1e6) return `${sign}${formatDecimal(abs / 1e6, 2)} M`;
  if (abs >= 1e3) return `${sign}${formatDecimal(abs / 1e3, 1)} K`;
  return intFormatter.format(Math.round(num));
}

/**
 * Format persentase perubahan harga (+1,25% / -0,50%)
 */
export function formatPercent(val) {
  if (val === null || val === undefined || val === '') return '-';
  const num = Number(val);
  if (Number.isNaN(num)) return '-';
  const prefix = num > 0 ? '+' : '';
  return `${prefix}${formatDecimal(num, 2)}%`;
}

/**
 * Format timestamp lokal presisi milidetik (HH:mm:ss.SSS) untuk live tick
 */
export function formatTimeMs(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * Format waktu jam:menit:detik (HH:mm:ss)
 */
export function formatTimeSec(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Format tanggal dan jam lengkap (DD/MM/YYYY HH:mm:ss)
 */
export function formatDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const dd = String(d.getDate()).padStart(2, '0');
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mo}/${yyyy} ${formatTimeSec(iso)}`;
}

/**
 * Format tanggal YYYY-MM-DD secara aman tanpa pergeseran timezone untuk string YYYY-MM-DD
 */
export function formatDateOnly(val) {
  if (!val) return '-';
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) return str;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Parse daftar kode emiten yang dipisahkan koma atau spasi menjadi array unik huruf besar
 */
export function parseSymbolsInput(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return Array.from(
    new Set(
      raw
        .split(/[\s,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    )
  );
}

/**
 * Menormalkan error Axios/Fetch menjadi objek error terstruktur termasuk deteksi 401 sesi Chrome belum login
 */
export function extractApiError(err) {
  const status = err?.response?.status ?? null;
  const data = err?.response?.data ?? null;
  const backendMsg = data?.error || data?.message || err?.message || 'Terjadi kesalahan jaringan atau server.';
  const isAuthError = status === 401 || Boolean(data?.requiresLogin);

  return {
    status,
    isAuthError,
    message: isAuthError
      ? `Sesi Stockbit di Google Chrome interaktif kedaluwarsa atau belum login (HTTP 401). Jalankan 'npm run login' di backend atau login ulang di jendela Chrome Stockbit (atau panggil POST /api/auth/login). Detail: ${backendMsg}`
      : data?.message && data?.error && data.message !== data.error
        ? `${data.message}: ${data.error}`
        : backendMsg,
  };
}
