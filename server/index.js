// Kaleido — local server for the suite. Static files + JSON API + SSE. The only dependency is the Anthropic SDK,
// loaded on demand by the Saber Cut assistant; everything else is Node's standard library.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, ROOT } from './config.js';
import { json, MEDIA_MIME } from './http.js';
import { routes as airlock } from './airlock/routes.js';
import { routes as library } from './library.js';
import { routes as saber } from './saber/routes.js';

const WEB = path.join(ROOT, 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.md': 'text/markdown; charset=utf-8',
  ...MEDIA_MIME,
};

const routes = [
  ['GET', /^\/api\/suite$/, async (req, res) => {
    const cfg = loadConfig();
    json(res, 200, { name: cfg.suiteName, version: '0.2.0', host: os.hostname(), platform: process.platform, node: process.version });
  }],
  ...airlock,
  ...library,
  ...saber,
];

const DOCS = path.join(ROOT, 'docs');
function serveStatic(req, res, urlPath) {
  const clean = decodeURIComponent(urlPath);
  let file = clean.startsWith('/docs/') ? path.normalize(path.join(DOCS, clean.slice(6))) : path.normalize(path.join(WEB, clean));
  if (!file.startsWith(WEB) && !file.startsWith(DOCS)) { res.writeHead(403); res.end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB, 'index.html');  // SPA fallback
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,PUT,POST,DELETE,HEAD', 'Access-Control-Allow-Headers': '*' });
    res.end(); return;
  }
  for (const [method, pattern, handler] of routes) {
    if (req.method !== method) continue;
    const m = url.pathname.match(pattern);
    if (!m) continue;
    try { await handler(req, res, m.slice(1), url); }
    catch (e) { console.error(`[${req.method} ${url.pathname}]`, e); if (!res.headersSent) json(res, 500, { error: e.message }); else res.end(); }
    return;
  }
  if (url.pathname.startsWith('/api/')) { json(res, 404, { error: 'not found' }); return; }
  serveStatic(req, res, url.pathname === '/' ? '/index.html' : url.pathname);
});

const cfg = { ...loadConfig() };
if (Number(process.env.PORT) > 0) cfg.port = Number(process.env.PORT);   // a second copy (e.g. a preview) can run beside the usual one
server.listen(cfg.port, '0.0.0.0', () => {
  const lan = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
  console.log(`\n  ${cfg.suiteName} is up`);
  console.log(`  this PC   → http://localhost:${cfg.port}`);
  for (const ip of lan) console.log(`  from Mac  → http://${ip}:${cfg.port}   (pair code ${cfg.pairCode})`);
  console.log(`  inbox     → ${cfg.airlock.inbox}\n  projects  → ${cfg.airlock.dest}`);
  console.log(`  library   → ${cfg.library.folders.join(', ') || '(no folders yet)'}`);
  console.log(`  effectcraft → ${cfg.saber.effectcraft || 'not found'}\n`);
});
