// Локальний перегляд сайту з GPS без деплою, ключів та підключення до сховища Worker.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { transport } from '../worker/src/transport.js';

const port = Number(process.argv[2] || 8040);
const origin = 'http://127.0.0.1:' + port;
const root = new URL('../docs/', import.meta.url);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.ics': 'text/calendar',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json',
};

createServer(async (req, res) => {
  if (req.headers.host !== new URL(origin).host || req.method !== 'GET') return res.writeHead(403).end();
  try {
    const { pathname } = new URL(req.url, origin);
    if (pathname === '/transport' || pathname === '/transport/stops') {
      const data = await transport(new Request(origin + pathname));
      res.writeHead(data.status, Object.fromEntries(data.headers));
      return res.end(await data.text());
    }
    const path = pathname === '/' ? 'index.html' : pathname.slice(1);
    const mime = types[extname(path)];
    if (!mime || !/^[\w./-]+$/.test(path) || path.split('/').some((s) => s.startsWith('.'))) {
      return res.writeHead(404).end();
    }
    let body = await readFile(new URL(path, root));
    if (path === 'index.html') {
      body = body.toString('utf8').replace('<head>', '<head><meta name="transport-api" content="">');
    }
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(port, '127.0.0.1', () => console.log(origin + '/#transport'));
