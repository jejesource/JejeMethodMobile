// Bundles the browser app with esbuild.
//
//   src/app.js  ->  www/app.js  (IIFE, minified, Safari/iOS 14+)
//
// Also verifies that every static file the PWA / iOS wrapper needs is present
// so a broken www/ folder fails the build instead of shipping.

import { build } from 'esbuild';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const www = path.join(root, 'www');
const outfile = path.join(www, 'app.js');

await mkdir(www, { recursive: true });

const started = Date.now();
await build({
  entryPoints: [path.join(root, 'src', 'app.js')],
  outfile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022', 'safari16', 'ios16'],
  minify: true,
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const required = [
  'index.html',
  'styles.css',
  'app.js',
  'manifest.webmanifest',
  'sw.js',
  'logo.png',
  'auth/callback.html',
  'icons/favicon-64.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

const missing = [];
for (const rel of required) {
  try {
    const info = await stat(path.join(www, rel));
    if (!info.isFile() || info.size === 0) missing.push(rel);
  } catch (_) {
    missing.push(rel);
  }
}

if (missing.length) {
  console.error('Build failed — missing static files in www/:', missing.join(', '));
  process.exit(1);
}

// Keep the deployed service worker's precache list honest: every asset it
// lists must exist in www/ (the core files are covered by `required` above).
const swSource = await readFile(path.join(www, 'sw.js'), 'utf8');
const precacheBlock = swSource.match(/const PRECACHE = \[([\s\S]*?)\];/);
if (!precacheBlock) {
  console.error('Build failed — could not find PRECACHE list in www/sw.js');
  process.exit(1);
}
const precached = [...precacheBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const missingPrecache = [];
for (const url of precached) {
  const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
  try {
    const info = await stat(path.join(www, rel));
    if (!info.isFile()) missingPrecache.push(url);
  } catch (_) {
    missingPrecache.push(url);
  }
}
if (missingPrecache.length) {
  console.error('Build failed — sw.js precaches files that do not exist:', missingPrecache.join(', '));
  process.exit(1);
}

// The static /auth/callback page exchanges the Discord code through
// mobile-auth, so it carries its own copy of the public Supabase config.
// Fail the build if it drifts from src/config.js or loses the hand-off URLs.
const callbackHtml = await readFile(path.join(www, 'auth', 'callback.html'), 'utf8');
function callbackLiteral(name) {
  const match = callbackHtml.match(new RegExp(`var\\s+${name}\\s*=\\s*'([^']+)'`));
  return match ? match[1] : '';
}
const callbackProblems = [];
if (callbackLiteral('SUPABASE_URL') !== SUPABASE_URL) {
  callbackProblems.push('SUPABASE_URL does not match src/config.js');
}
if (callbackLiteral('SUPABASE_ANON_KEY') !== SUPABASE_ANON_KEY) {
  callbackProblems.push('SUPABASE_ANON_KEY does not match src/config.js');
}
for (const marker of ['/#auth=', '/#auth_error=', 'jejemethod://auth/callback', "'exchange'"]) {
  if (!callbackHtml.includes(marker)) callbackProblems.push(`missing "${marker}" hand-off`);
}
if (callbackProblems.length) {
  console.error('Build failed — www/auth/callback.html is out of sync:');
  for (const problem of callbackProblems) console.error('  • ' + problem);
  process.exit(1);
}

const { size } = await stat(outfile);
const kb = (size / 1024).toFixed(1);
console.log(`Built www/app.js (${kb} kB) in ${Date.now() - started} ms`);
console.log(`Static files verified: ${required.length} · service worker precache: ${precached.length} entries`);
console.log('OAuth callback page verified against src/config.js');
