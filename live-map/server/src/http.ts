// Small HTTP helpers: JSON responses, cached pre-compressed bodies, static files with Range support (PMTiles needs it).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.pmtiles': 'application/octet-stream', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.map': 'application/json', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

/** True when a browser on `origin` may use the API. No list configured, or no Origin header (curl, the iOS app): yes. */
export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  return !origin || allowed.length === 0 || allowed.includes(origin);
}

export function cors(res: ServerResponse, origin?: string, allowed: string[] = []) {
  if (allowed.length === 0) res.setHeader('Access-Control-Allow-Origin', '*');
  else { res.setHeader('Vary', 'Origin'); if (origin && allowed.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin); }
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, ETag');
}

const accepts = (res: ServerResponse, enc: string) => new RegExp(`\\b${enc}\\b`).test(String(res.req?.headers['accept-encoding'] ?? ''));
/** Bodies past this size are compressed off the event loop, so one large response never stalls the live feed. */
const ASYNC_GZIP_BYTES = 32 * 1024;

export function sendJson(res: ServerResponse, status: number, body: unknown, maxAge = 0) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store', Vary: 'Accept-Encoding' };
  // the snapshot and route geometry are a few hundred kB of JSON and shrink ~8x; phones on cellular notice
  if (data.length > 1024 && accepts(res, 'gzip')) {
    const done = (gz: Buffer) => { res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip' }); res.end(gz); };
    if (data.length < ASYNC_GZIP_BYTES) done(zlib.gzipSync(data, { level: 6 }));
    else zlib.gzip(data, { level: 6 }, (err, gz) => { if (err) { res.writeHead(500).end(); return; } done(gz); });
    return;
  }
  res.writeHead(status, headers);
  res.end(data);
}

/**
 * A response that is the same for every visitor until the data behind it changes (route lines, stations,
 * the map style, the snapshot between two feed polls). Serialised once, compressed once per encoding
 * (brotli where the browser takes it), and answered with 304 when the browser already has this version.
 */
export class CachedBody {
  private readonly raw: Buffer; readonly etag: string; private readonly type: string;
  private gz?: Buffer; private br?: Buffer; private readonly brQuality: number;
  /** `brQuality` 0 turns brotli off (bodies that live for seconds, where gzip is the cheaper trade). */
  constructor(body: unknown, opts: { type?: string; brQuality?: number } = {}) {
    this.raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    this.type = opts.type ?? 'application/json'; this.brQuality = opts.brQuality ?? 9;
    this.etag = `"${crypto.createHash('sha1').update(this.raw).digest('base64url').slice(0, 20)}"`;
  }
  get size() { return this.raw.length; }
  send(res: ServerResponse, cacheControl: string) {
    const headers: Record<string, string | number> = { 'Content-Type': this.type, 'Cache-Control': cacheControl, ETag: this.etag, Vary: 'Accept-Encoding' };
    if (res.req?.headers['if-none-match'] === this.etag) { res.writeHead(304, headers).end(); return; }
    let body = this.raw;
    if (this.raw.length > 1024) {
      if (this.brQuality && accepts(res, 'br')) {
        body = this.br ??= zlib.brotliCompressSync(this.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: this.brQuality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: this.raw.length } });
        headers['Content-Encoding'] = 'br';
      } else if (accepts(res, 'gzip')) { body = this.gz ??= zlib.gzipSync(this.raw, { level: 6 }); headers['Content-Encoding'] = 'gzip'; }
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(res.req?.method === 'HEAD' ? undefined : body);
  }
}

export function sendFile(req: IncomingMessage, res: ServerResponse, file: string, maxAge = 300): void {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { res.writeHead(404).end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404).end('not found'); return; }
  const type = TYPES[path.extname(file)] ?? 'application/octet-stream';
  const etag = `"${st.size.toString(16)}-${st.mtimeMs.toString(16)}"`;
  const headers: Record<string, string | number> = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': `public, max-age=${maxAge}` };
  const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if (range) {
    const start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end(); return; }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(file).pipe(res);
}

/** Resolve `rel` under `root`, refusing paths that escape it. */
export function safeJoin(root: string, rel: string): string | null {
  const p = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  return p.startsWith(path.resolve(root) + path.sep) || p === path.resolve(root) ? p : null;
}
