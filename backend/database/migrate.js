import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

// Muat konfigurasi dari backend/.env
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

/**
 * Menjalankan migrasi skema dasar (schema.sql) dan migrasi incremental (*.sql).
 * Jika `fresh: true`, database akan di-DROP terlebih dahulu agar bersih total seperti `migrate:fresh`.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.fresh=false]
 * @param {Record<string, string|undefined>} [options.env=process.env]
 * @returns {Promise<{ fresh: boolean, dbName: string, executedFiles: Array<string> }>}
 */
export async function runMigration({ fresh = false, env = process.env } = {}) {
  const dbName = String(env.DB_NAME || 'stock_capture_db').trim();
  if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
    throw new Error(`Nama database tidak valid: ${dbName}`);
  }

  let connection;
  const executedFiles = [];
  try {
    // 1. Buat koneksi tanpa menentukan database terlebih dahulu
    connection = await mysql.createConnection({
      host: env.DB_HOST || 'localhost',
      port: Number(env.DB_PORT) || 3306,
      user: env.DB_USER || 'root',
      password: env.DB_PASSWORD || '',
      multipleStatements: true, // Wajib aktif agar bisa mengeksekusi banyak query sekaligus
    });

    if (fresh) {
      console.log(`🧹 Menghapus database lama: DROP DATABASE IF EXISTS \`${dbName}\`...`);
      await connection.query(`DROP DATABASE IF EXISTS \`${dbName}\`;`);
    }

    console.log('🔄 Memulai proses migrasi database...');

    // 2. Eksekusi file schema.sql (Tabel Dasar)
    const schemaPath = path.join(__dirname, 'schema.sql');
    const sqlSchema = await fs.readFile(schemaPath, 'utf-8');
    console.log('⏳ Menjalankan database/schema.sql...');
    await connection.query(sqlSchema);
    executedFiles.push('schema.sql');
    console.log('✅ schema.sql berhasil dieksekusi.');

    // 3. Cari dan eksekusi file migrasi alter bertahap (misal: 02_alter_realtime_support.sql)
    const files = await fs.readdir(__dirname);
    const alterFiles = files.filter((f) => f.endsWith('.sql') && f !== 'schema.sql').sort();

    for (const file of alterFiles) {
      const filePath = path.join(__dirname, file);
      console.log(`⏳ Menjalankan migrasi incremental: ${file}...`);
      const sqlAlter = await fs.readFile(filePath, 'utf-8');
      await connection.query(sqlAlter);
      executedFiles.push(file);
      console.log(`✅ ${file} berhasil dieksekusi.`);
    }

    console.log('🎉 Seluruh migrasi database selesai dan siap digunakan!');
    return { fresh, dbName, executedFiles };
  } finally {
    if (connection) {
      await connection.end();
    }
  }
}

const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isMainModule) {
  const fresh = process.argv.includes('--fresh');
  runMigration({ fresh }).catch((error) => {
    console.error('❌ Gagal menjalankan migrasi:', error.message);
    process.exit(1);
  });
}
