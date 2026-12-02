import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { runDatabaseBackup } from './backup.js';
import { runMigration } from './migrate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

/**
 * Menjalankan backup SQL dump terlebih dahulu, lalu me-reset database (DROP + re-migrate)
 * seperti `php artisan migrate:fresh` pada Laravel.
 * Jika backup gagal, migrasi fresh dibatalkan otomatis demi keamanan data.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.skipBackup=false]
 * @param {Record<string, string|undefined>} [options.env=process.env]
 * @param {Object} [options._deps={}]
 * @returns {Promise<{ backup: Object|null, migrated: boolean }>}
 */
export async function runDatabaseFresh({ skipBackup = false, env = process.env, _deps = {} } = {}) {
  const { backupFn = runDatabaseBackup, migrateFn = runMigration } = _deps;

  let backupResult = null;
  if (!skipBackup) {
    backupResult = await backupFn({ env });
  } else {
    console.log('⚠️ Flag --no-backup aktif: melewati tahap backup SQL dump.');
  }

  await migrateFn({ fresh: true, env });

  return {
    backup: backupResult,
    migrated: true,
  };
}

const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isMainModule) {
  const skipBackup = process.argv.includes('--no-backup');
  runDatabaseFresh({ skipBackup })
    .then((res) => {
      if (res.backup && !res.backup.skipped && res.backup.filePath) {
        const dbName = process.env.DB_NAME || 'stock_capture_db';
        const user = process.env.DB_USER || 'root';
        const host = process.env.DB_HOST || 'localhost';
        console.log(`\n📦 Backup tersedia di: ${res.backup.filePath}`);
        console.log(`💡 Untuk memulihkan backup: mysql -h ${host} -u ${user} ${dbName} < "${res.backup.filePath}"`);
      }
    })
    .catch((error) => {
      console.error('❌ Gagal menjalankan db:fresh:', error.message);
      process.exit(1);
    });
}
