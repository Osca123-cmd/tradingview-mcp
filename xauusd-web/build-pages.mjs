/**
 * Build the static (GitHub Pages) copy of the analyzer into xauusd-web/dist:
 * the page from public/ plus lib/ (analysis runs in the browser, see public/static.js).
 *   node xauusd-web/build-pages.mjs
 */
import { cpSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const dist = root + 'dist';
rmSync(dist, { recursive: true, force: true });
// the auto-trading dashboard needs the server (MT5 bridge), so it stays out of the static site
cpSync(root + 'public', dist, { recursive: true, filter: (src) => !/[\\/]bot\.(html|js|css)$/.test(src) });
// desktop.js needs the local CDP bridge; it is never loaded in the browser
cpSync(root + 'lib', dist + '/lib', { recursive: true, filter: (src) => !src.endsWith('desktop.js') && !src.endsWith('bot.js') });
writeFileSync(dist + '/.nojekyll', '');

// Strategy Lab: runs in the browser on GitHub Pages (lib/lab/browser/local.js). The import map points the
// node:* modules the lab imports at small browser stand-ins.
const edit = (file, fn) => writeFileSync(dist + file, fn(readFileSync(dist + file, 'utf8')));
const swap = (text, from, to) => { if (!text.includes(from)) throw new Error(`build-pages: '${from}' not found`); return text.replace(from, to); };
const importMap = JSON.stringify({ imports: {
  'node:fs': './lib/lab/browser/fs.js', 'node:path': './lib/lab/browser/path.js', 'node:crypto': './lib/lab/browser/crypto.js',
} });
edit('/lab.html', (h) => swap(swap(h,
  '<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta name="lab-static" content="1">\n  <script type="importmap">${importMap}</script>`),
  '<a class="nav-link" href="bot.html">Auto Trading MT5</a>', ''));
edit('/index.html', (h) => swap(swap(h, 'id="labLink" class="nav-link hidden"', 'id="labLink" class="nav-link"'),
  "\nfetch('/api/lab/ping').then(r => { if (r.status !== 404 && r.status !== 503) document.getElementById('labLink').classList.remove('hidden'); }).catch(() => {});", ''));
console.log('Static site written to', dist);
