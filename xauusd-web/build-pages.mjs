/**
 * Build the static (GitHub Pages) copy of the analyzer into xauusd-web/dist:
 * the page from public/ plus lib/ (analysis runs in the browser, see public/static.js).
 *   node xauusd-web/build-pages.mjs
 */
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const dist = root + 'dist';
rmSync(dist, { recursive: true, force: true });
// the auto-trading dashboard needs the server (MT5 bridge), so it stays out of the static site
cpSync(root + 'public', dist, { recursive: true, filter: (src) => !/[\\/]bot\.(html|js|css)$/.test(src) });
// desktop.js needs the local CDP bridge; it is never loaded in the browser
cpSync(root + 'lib', dist + '/lib', { recursive: true, filter: (src) => !src.endsWith('desktop.js') && !src.endsWith('bot.js') && !/[\\/]agents([\\/]|$)/.test(src) });
writeFileSync(dist + '/.nojekyll', '');
console.log('Static site written to', dist);
