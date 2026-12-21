// Tiny zero-dependency static server for local development of the PWA.
//
//   npm run build && npm run dev   ->  http://localhost:4173
//
// Emulates Vercel's cleanUrls behaviour used in production:
//   /                 -> www/index.html
//   /auth/callback    -> www/auth/callback.html
//   /app.js           -> www/app.js
//
// Note: Discord OAuth redirects must also be registered for local testing
// (see README) and the mobile-auth function's DISCORD_REDIRECT_URI must point
// at http://localhost:4173/auth/callback while testing locally.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'www');
const port = Number(process.env.PORT) || 4173;
const host = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function resolveInsideRoot(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch (_) {
    return null;
  }
  const posix = decoded.replace(/\\/g, '/');
  const normalized = path.posix.normalize('/' + posix);
  if (normalized.includes('\0')) return null;
  const full = path.join(root, normalized);
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

async function statFile(file) {
  if (!file) return null;
  try {
    const info = await stat(file);
    return info.isFile() ? info : null;
  } catch (_) {
    return null;
  }
}

async function findFile(urlPath) {
  const clean = urlPath.replace(/\/+$/, '') || '/';

  // 1) Exact file.
  let file = resolveInsideRoot(clean);
  if (await statFile(file)) return file;

  // 2) Clean URL -> .html file.
  if (clean !== '/') {
    file = resolveInsideRoot(clean + '.html');
    if (await statFile(file)) return file;
  }

  // 3) Directory -> index.html.
  file = resolveInsideRoot((clean === '/' ? '' : clean) + '/index.html');
  if (await statFile(file)) return file;

  return null;
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method not allowed');
      return;
    }

    const rawUrl = req.url || '/';
    let pathname;
    try {
      pathname = new URL(rawUrl, 'http://localhost').pathname;
    } catch (_) {
      pathname = '/';
    }

    const file = await findFile(pathname);
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not found');
      return;
    }

    const body = await readFile(file);
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal server error');
    console.error('[serve]', e);
  }
});

server.listen(port, host, () => {
  console.log(`JejeMethod dev server: http://localhost:${port}`);
  console.log(`Serving: ${root}`);
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Try: $env:PORT=4174; npm run dev`);
  } else {
    console.error('[serve] failed to start:', e);
  }
  process.exit(1);
});
