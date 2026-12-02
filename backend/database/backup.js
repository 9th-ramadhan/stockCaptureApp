import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { performance } from 'perf_hooks';
import { fileURLToPath } from 'url';
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import { getWitaDateTimeString } from '../src/utils/marketScheduleHelper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

/**
 * Membangun nama file backup SQL dengan timestamp lokal WITA: `<dbName>_YYYYMMDD_HHmmss.sql`
 * @param {string} dbName
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function buildBackupFileName(dbName, date = new Date()) {
  const witaTs = getWitaDateTimeString(date); // YYYY-MM-DD HH:mm:ss
  const stamp = witaTs.replace(/[-:]/g, '').replace(' ', '_');
  return `${dbName}_${stamp}.sql`;
}

/**
 * Membangun argumen CLI `mysqldump` (password tidak diletakkan di argv, melainkan di env `MYSQL_PWD`)
 */
export function buildMysqldumpArgs({ host = 'localhost', port = 3306, user = 'root', dbName }) {
  return [
    '-h',
    String(host),
    '-P',
    String(port),
    '-u',
    String(user),
    '--single-transaction',
    '--routines',
    '--triggers',
    '--add-drop-table',
    '--default-character-set=utf8mb4',
    String(dbName),
  ];
}

/**
 * Menjalankan backup database MySQL ke file `.sql` via `mysqldump`.
 *
 * @param {Object} [options={}]
 * @param {string} [options.outputDir]
 * @param {Record<string, string|undefined>} [options.env=process.env]
 * @param {Object} [options._deps={}]
 * @returns {Promise<Object>}
 */
export async function runDatabaseBackup({
  outputDir = path.resolve(__dirname, 'backups'),
  env = process.env,
  _deps = {},
} = {}) {
  const startTime = performance.now();
  const host = env.DB_HOST || 'localhost';
  const port = Number(env.DB_PORT) || 3306;
  const user = env.DB_USER || 'root';
  const password = env.DB_PASSWORD || '';
  const dbName = String(env.DB_NAME || 'stock_capture_db').trim();

  if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
    throw new Error(`Nama database tidak valid: ${dbName}`);
  }

  const { createConnectionFn = mysql.createConnection, spawnFn = spawn } = _deps;

  // Pastikan database target memang ada sebelum mencoba mysqldump
  let connection;
  try {
    connection = await createConnectionFn({ host, port, user, password });
    const [rows] = await connection.query(
      'SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?',
      [dbName]
    );
    if (!rows || rows.length === 0) {
      console.log(`ℹ️ Database '${dbName}' belum ada. Backup dilewati.`);
      return {
        skipped: true,
        reason: 'DATABASE_NOT_FOUND',
        filePath: null,
        fileName: null,
        sizeBytes: 0,
        durationSeconds: 0,
      };
    }
  } finally {
    if (connection) {
      await connection.end();
    }
  }

  await fs.mkdir(outputDir, { recursive: true });
  const fileName = buildBackupFileName(dbName);
  const filePath = path.join(outputDir, fileName);
  const args = buildMysqldumpArgs({ host, port, user, dbName });

  console.log(`💾 Membuat SQL dump backup untuk '${dbName}' -> ${filePath}...`);

  await new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    if (password) {
      childEnv.MYSQL_PWD = password;
    }

    const dumpProc = spawnFn('mysqldump', args, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outStream = fsSync.createWriteStream(filePath);
    let stderrText = '';
    let settled = false;

    const fail = async (err) => {
      if (settled) return;
      settled = true;
      outStream.destroy();
      await fs.unlink(filePath).catch(() => {});
      reject(err);
    };

    dumpProc.stdout.pipe(outStream);

    dumpProc.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    dumpProc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        fail(
          new Error(
            'Binary `mysqldump` tidak ditemukan di PATH. Pastikan MySQL/Laragon bin folder terdaftar di PATH sistem.'
          )
        );
      } else {
        fail(new Error(`Gagal menjalankan mysqldump: ${err.message}`));
      }
    });

    outStream.on('error', (err) => {
      fail(new Error(`Gagal menulis file backup SQL: ${err.message}`));
    });

    dumpProc.on('close', (code) => {
      outStream.end(() => {
        if (settled) return;
        if (code !== 0) {
          fail(new Error(`mysqldump keluar dengan kode ${code}: ${stderrText.trim() || 'Unknown error'}`));
          return;
        }
        settled = true;
        resolve();
      });
    });
  });

  const stat = await fs.stat(filePath);
  if (!stat || stat.size === 0) {
    await fs.unlink(filePath).catch(() => {});
    throw new Error('File SQL dump backup kosong (0 byte). Proses dibatalkan untuk keamanan data.');
  }

  const durationSeconds = Number(((performance.now() - startTime) / 1000).toFixed(2));
  const sizeKb = (stat.size / 1024).toFixed(1);
  console.log(`✅ Backup SQL berhasil disimpan (${sizeKb} KB) dalam ${durationSeconds.toFixed(2)}s: ${filePath}`);

  return {
    skipped: false,
    filePath,
    fileName,
    sizeBytes: stat.size,
    durationSeconds,
  };
}

const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isMainModule) {
  runDatabaseBackup().catch((error) => {
    console.error('❌ Gagal menjalankan backup database:', error.message);
    process.exit(1);
  });
}
