// Runs on Vercel at deploy time (vercel.json "buildCommand"), never on the repo copy.
// Makes the code the browser downloads hard to read and copy:
//   - every inline <script> in the root .html pages and the root .mjs modules is minified and its
//     local names mangled (top-level names stay, because onclick="..." handlers call them by name),
//   - code comments and HTML comments are stripped,
//   - this script deletes itself so it isn't served.
// A script that fails to minify is left as it was, so a deploy never breaks because of this step.
// The readable source stays in the (private) GitHub repo.
import { readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { minify } from 'terser';

const ROOT = new URL('..', import.meta.url).pathname;
const SKIP_TYPES = /^(application\/(ld\+)?json|importmap|text\/(template|plain|x-template))$/i;
const OPTS = (module) => ({
  module, ecma: 2022, compress: { passes: 2, drop_debugger: true }, mangle: { toplevel: false },
  format: { comments: false, ascii_only: false }, toplevel: false,
});

let ok = 0, kept = 0, saved = 0;
async function squeeze(code, module) {
  try {
    const r = await minify(code, OPTS(module));
    if (!r.code || r.code.length < 10 && code.trim().length > 50) throw new Error('empty output');
    ok++; saved += code.length - r.code.length;
    return r.code;
  } catch (e) { kept++; console.warn('  kept as is:', String(e.message || e).slice(0, 120)); return code; }
}

async function html(file) {
  const src = await readFile(file, 'utf8');
  const parts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let last = 0, m;
  while ((m = re.exec(src))) {
    parts.push(src.slice(last, m.index));
    const attrs = m[1], body = m[2];
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '';
    if (/\bsrc\s*=/.test(attrs) || !body.trim() || SKIP_TYPES.test(type)) parts.push(m[0]);
    else parts.push(`<script${attrs}>${await squeeze(body, /module/i.test(type))}</script>`);
    last = re.lastIndex;
  }
  parts.push(src.slice(last));
  // drop HTML comments outside scripts/styles/textareas (they explain how things work)
  let out = parts.join('');
  out = out.replace(/(<(script|style|textarea|pre)\b[\s\S]*?<\/\2>)|<!--(?!\[if)[\s\S]*?-->/gi, (all, keep) => keep || '');
  if (out !== src) await writeFile(file, out);
}

const files = (await readdir(ROOT)).filter(f => /\.(html|mjs)$/.test(f));
for (const f of files) {
  console.log('protect', f);
  if (f.endsWith('.mjs')) {
    const src = await readFile(ROOT + f, 'utf8');
    const out = await squeeze(src, true);
    if (out !== src) await writeFile(ROOT + f, out);
  } else await html(ROOT + f);
}
console.log(`protect-build: ${ok} scripts minified, ${kept} kept as is, ${Math.round(saved / 1024)} KB smaller`);
await rm(new URL(import.meta.url).pathname, { force: true });
