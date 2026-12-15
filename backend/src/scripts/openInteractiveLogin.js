import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { openInteractiveLoginSession } from '../services/puppeteerService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function run() {
  console.log('====================================================');
  console.log('🌐 Script Login Web Interaktif Stockbit (Chrome)');
  console.log('====================================================');

  try {
    const result = await openInteractiveLoginSession();
    console.log('✅', result.message);
    console.log(`   • Remote Debugging URL : ${result.browserURL}`);
    console.log(`   • Profil Chrome        : ${result.userDataDir}`);
    console.log(`   • Halaman Login        : ${result.loginUrl}`);
    console.log('   ℹ️ Selesaikan login di jendela Chrome tersebut dan biarkan Chrome tetap terbuka.');
    process.exit(0);
  } catch (err) {
    console.error('❌ Gagal membuka Chrome interaktif untuk login:', err.message);
    process.exit(1);
  }
}

run();
