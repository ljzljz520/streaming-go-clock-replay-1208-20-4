import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 4173);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  let target = path.join(root, 'web', rel);
  // Serve the shared engine modules straight from src/ so the browser runs
  // exactly the code the tests exercise.
  if (rel.startsWith('/src/')) target = path.join(root, rel);
  if (rel === '/score-data.js') target = path.join(root, 'web', 'score-data.js');

  const resolved = path.resolve(target);
  const allowedSrc = resolved.startsWith(path.join(root, 'web')) || resolved.startsWith(path.join(root, 'src'));
  if (!allowedSrc) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    const type = TYPES[path.extname(resolved)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(data);
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`serving http://127.0.0.1:${port}/`);
});
