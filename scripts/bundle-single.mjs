// Packages the built app (dist/) into ONE self-contained file: roader.html.
// Usage: npm run bundle   (runs `vite build` first, then inlines every asset)
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

execSync('npx tsc --noEmit && npx vite build', { stdio: 'inherit' });

const dist = 'dist';
let html = readFileSync(join(dist, 'index.html'), 'utf8');
const read = (ref) => readFileSync(join(dist, ref.replace(/^\.?\//, '')), 'utf8');
const safe = (s, tag) => s.replace(new RegExp(`</${tag}`, 'gi'), `<\/${tag}`);

html = html.replace(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_, href) => `<style>\n${safe(read(href), 'style')}\n</style>`);
html = html.replace(/<link[^>]*rel="modulepreload"[^>]*>\s*/g, '');
// The module script is moved to the end of <body>: inline modules run after parsing there.
let script = '';
html = html.replace(/<script type="module"[^>]*src="([^"]+)"[^>]*><\/script>\s*/g, (_, src) => {
  script = `<script type="module">\n${safe(read(src), 'script')}\n</script>\n`;
  return '';
});
// A function replacement: a string one would expand `$&`, `$'` etc. that occur in the minified code.
html = html.replace('</body>', () => `${script}</body>`);

const left = html.match(/(?:src|href)="(?!#|data:|https?:)[^"]*\.(?:js|css|osm|png|svg)"/g);
if (left) throw new Error(`Unresolved asset references: ${left.join(', ')}`);

const header = `<!--
  Roader — road network editor. Single-file build: everything (code, styles, sample data) is inline.
  Run: open this file in any modern browser (Chrome, Edge, Firefox, Safari). No server, install or network needed.
  Rebuild from source: npm install && npm run bundle   (needs Node 18+).
-->\n`;
const out = html.replace(/^<!doctype html>/i, (m) => `${m}\n${header}`);
if (!script || !out.includes(script)) throw new Error('The inlined app script does not match the built file');
writeFileSync('roader.html', out);
console.log(`roader.html written (${(out.length / 1024).toFixed(0)} kB); dist files: ${readdirSync(dist).join(', ')}`);
