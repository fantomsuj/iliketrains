// Serves web/dist the way Vercel will (static files, index.html at /, compressed, with the cache
// headers from vercel.json), for checking a build locally:
//   TRAINS_API_URL=http://localhost:8787 npm run preview   ->  http://localhost:4173
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.join(import.meta.dirname, 'dist'), PORT = Number(process.env.PORT ?? 4173);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain' };
const rules = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../vercel.json'), 'utf8')).headers
  .map((r) => ({ re: new RegExp('^' + r.source + '$'), headers: r.headers }));
const compressed = new Map(); // path -> gzip body, like the CDN's compression
http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  let f = path.join(ROOT, path.posix.normalize(p));
  if (!f.startsWith(ROOT)) { res.writeHead(400).end(); return; }
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!fs.existsSync(f)) { res.writeHead(404).end('not found'); return; }
  const headers = { 'Content-Type': TYPES[path.extname(f)] ?? 'application/octet-stream', 'Cache-Control': 'public, max-age=0, must-revalidate' };
  for (const r of rules) if (r.re.test(p)) for (const h of r.headers) headers[h.key] = h.value;
  if (/\.(html|m?js|css|json|svg|webmanifest|txt)$/.test(f) && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    const key = f + '|' + fs.statSync(f).mtimeMs; // a rebuild replaces the files under a running preview
    let body = compressed.get(key);
    if (!body) compressed.set(key, body = zlib.gzipSync(fs.readFileSync(f)));
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': body.length, Vary: 'Accept-Encoding' }).end(body);
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(f).pipe(res);
}).listen(PORT, () => console.log(`web/dist on http://localhost:${PORT}`));
