/**
 * CLI for the walk-forward backtest (see lib/backtest.js for the method).
 *   node xauusd-web/backtest.js [SYMBOL] [--json] [--mode=auto|limit|confirm] [--cfg='{"trendFilter":"none|discount|htf|both","trendMinGrade":"A","chopTrade":true,"rangeEntry":"limit"}']
 */
import { runBacktest, formatReport } from './lib/backtest.js';

const args = process.argv.slice(2);
const symbol = (args.find(a => !a.startsWith('--')) || 'OANDA:XAUUSD').toUpperCase();
const cfg = JSON.parse((args.find(a => a.startsWith('--cfg=')) || '--cfg={}').slice(6));
const mode = (args.find(a => a.startsWith('--mode=')) || '--mode=auto').slice(7);

const report = await runBacktest(symbol, { cfg, mode });
console.log(args.includes('--json') ? JSON.stringify(report) : formatReport(report));
