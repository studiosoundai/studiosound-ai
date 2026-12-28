// Parse application JS and inline scripts without running providers or changing files.
import { readdir, readFile } from 'node:fs/promises';
import { minify } from 'terser';
let checked = 0;
async function parse(source, module, file) {
  try { await minify(source, { module, compress: false, mangle: false }); checked++; }
  catch (e) { throw new Error(`${file}: ${e.message}`); }
}
for (const file of await readdir('api')) {
  if (/\.(m?js)$/.test(file)) await parse(await readFile('api/' + file, 'utf8'), true, 'api/' + file);
}
for (const file of await readdir('.')) {
  if (file.endsWith('.mjs')) await parse(await readFile(file, 'utf8'), true, file);
  if (!file.endsWith('.html')) continue;
  const source = await readFile(file, 'utf8');
  for (const m of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const type = (m[1].match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
    if (/\bsrc\s*=/.test(m[1]) || !m[2].trim() || /^(application\/(ld\+)?json|importmap|text\/(template|plain|x-template))$/i.test(type)) continue;
    await parse(m[2], /module/i.test(type), file);
  }
}
console.log(`Parsed ${checked} application scripts; no files changed.`);
