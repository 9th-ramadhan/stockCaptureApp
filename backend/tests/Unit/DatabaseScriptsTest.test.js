import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBackupFileName,
  buildMysqldumpArgs,
} from '../../database/backup.js';
import { runDatabaseFresh } from '../../database/fresh.js';

describe('DatabaseScriptsTest (Unit)', () => {
  it('buildBackupFileName harus menghasilkan nama file .sql ber-timestamp WITA', () => {
    // 2026-12-02 07:26:05 UTC = 2026-12-02 15:26:05 WITA
    const date = new Date('2026-12-02T07:26:05Z');
    assert.strictEqual(buildBackupFileName('stock_capture_db', date), 'stock_capture_db_20261202_152605.sql');
  });

  it('buildMysqldumpArgs harus menyertakan flag dump yang aman dan tidak meletakkan password di argv', () => {
    const args = buildMysqldumpArgs({
      host: '127.0.0.1',
      port: 3307,
      user: 'demo_user',
      dbName: 'stock_capture_db',
    });

    assert.deepStrictEqual(args, [
      '-h',
      '127.0.0.1',
      '-P',
      '3307',
      '-u',
      'demo_user',
      '--single-transaction',
      '--routines',
      '--triggers',
      '--add-drop-table',
      '--default-character-set=utf8mb4',
      'stock_capture_db',
    ]);
  });

  it('runDatabaseFresh harus menjalankan backup SQL lebih dulu sebelum migrateFn({ fresh: true })', async () => {
    const order = [];
    const res = await runDatabaseFresh({
      env: { DB_NAME: 'stock_capture_db' },
      _deps: {
        backupFn: async () => {
          order.push('backup');
          return { skipped: false, filePath: 'database/backups/demo.sql', sizeBytes: 1024 };
        },
        migrateFn: async (opts) => {
          order.push(`migrate:${opts.fresh}`);
          return { fresh: opts.fresh };
        },
      },
    });

    assert.deepStrictEqual(order, ['backup', 'migrate:true']);
    assert.strictEqual(res.migrated, true);
    assert.strictEqual(res.backup.filePath, 'database/backups/demo.sql');
  });

  it('runDatabaseFresh harus membatalkan migrasi fresh jika backup gagal agar data tidak hilang', async () => {
    let migrateCalled = false;
    await assert.rejects(
      () =>
        runDatabaseFresh({
          _deps: {
            backupFn: async () => {
              throw new Error('mysqldump gagal');
            },
            migrateFn: async () => {
              migrateCalled = true;
            },
          },
        }),
      /mysqldump gagal/
    );

    assert.strictEqual(migrateCalled, false);
  });

  it('runDatabaseFresh dengan skipBackup: true harus melewati backup dan langsung migrate fresh', async () => {
    let backupCalled = false;
    let migrateOpts = null;

    const res = await runDatabaseFresh({
      skipBackup: true,
      _deps: {
        backupFn: async () => {
          backupCalled = true;
        },
        migrateFn: async (opts) => {
          migrateOpts = opts;
        },
      },
    });

    assert.strictEqual(backupCalled, false);
    assert.strictEqual(migrateOpts.fresh, true);
    assert.strictEqual(res.backup, null);
    assert.strictEqual(res.migrated, true);
  });
});
