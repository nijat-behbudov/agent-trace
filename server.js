#!/usr/bin/env node
// Agent Trace: a local viewer for Claude Code and Codex sessions.
// Usage: node server.js [--port 4321]   (binds to 127.0.0.1 only)
const http = require('http');
const fs = require('fs');
const path = require('path');
const store = require('./lib/store');

const argPort = process.argv.indexOf('--port');
const PORT = Number(argPort > -1 ? process.argv[argPort + 1] : process.env.PORT || 4321);
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const provider = url.searchParams.get('provider') === 'codex' ? 'codex' : 'claude';
  try {
    if (url.pathname === '/api/sessions') {
      const t0 = Date.now();
      const list = store.summaries(provider).map(store.listItem);
      return json(res, 200, { provider, sessions: list, ms: Date.now() - t0 });
    }
    if (url.pathname === '/api/session') {
      const s = store.detail(provider, url.searchParams.get('id'));
      return s ? json(res, 200, s) : json(res, 404, { error: 'not found' });
    }
    if (url.pathname === '/api/overview') return json(res, 200, store.overview(provider));

    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Agent Trace running at http://localhost:${PORT}`);
  // warm the caches in the background
  setTimeout(() => { store.summaries('claude'); store.summaries('codex'); console.log('Session index warmed.'); }, 10);
});
