import { executeHybridTask, parseBroksumCliArgs } from './runnerHelper.js';
import { captureBrokerSummaryOnly, validateAndResolveDateRange } from '../services/puppeteerService.js';

const { startDate, endDate, symbols, limit } = parseBroksumCliArgs(process.argv.slice(2));

try {
  validateAndResolveDateRange({ startDate, endDate });
} catch (err) {
  console.error(`❌ Parameter tanggal CLI tidak valid: ${err.message}`);
  process.exit(1);
}

const requestBody = {
  headless: true,
  ...(symbols.length > 0 ? { symbols } : {}),
  ...(limit ? { limit } : {}),
  ...(startDate ? { startDate } : {}),
  ...(endDate ? { endDate } : {}),
};

const taskTitle = startDate
  ? `📊 Memulai Capture Broker Summary Historis (${startDate} s.d. ${endDate || startDate})`
  : '📊 Memulai Jadwal Harian: Capture Broker Summary (Final)';

executeHybridTask({
  taskTitle,
  logFileName: 'daily_broksum.log',
  apiEndpoint: '/api/capture/broksum',
  requestBody,
  inProcessFn: async () => {
    return await captureBrokerSummaryOnly(symbols, {
      headless: true,
      limit,
      startDate,
      endDate,
    });
  },
});
