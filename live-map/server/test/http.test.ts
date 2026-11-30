// CachedBody: one serialisation, one compression per encoding, 304 when the browser already has it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { CachedBody, sendJson } from '../src/http.ts';

const payload = { routes: Array.from({ length: 400 }, (_, i) => ({ key: `amtrak:${i}`, polyline: 'abc'.repeat(40) })) };

async function withServer(handler: http.RequestListener, run: (get: (headers?: Record<string, string>) => Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>) => Promise<void>) {
  const server = http.createServer(handler);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address() as AddressInfo;
  const get = (headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((res, rej) => {
    http.get({ host: '127.0.0.1', port, path: '/', headers }, (r) => { const chunks: Buffer[] = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => res({ status: r.statusCode!, headers: r.headers, body: Buffer.concat(chunks) })); }).on('error', rej);
  });
  try { await run(get); } finally { server.close(); }
}

test('CachedBody negotiates brotli, gzip and identity, and revalidates by ETag', async () => {
  const body = new CachedBody(payload);
  await withServer((_req, res) => body.send(res, 'public, max-age=3600'), async (get) => {
    const br = await get({ 'accept-encoding': 'gzip, deflate, br' });
    assert.equal(br.headers['content-encoding'], 'br');
    assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(br.body).toString()), payload);
    const gz = await get({ 'accept-encoding': 'gzip' });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(gz.body).toString()), payload);
    const plain = await get();
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(plain.body.toString()), payload);
    assert.ok(br.body.length < gz.body.length && gz.body.length < plain.body.length / 5);
    assert.equal(br.headers.etag, plain.headers.etag);
    assert.equal(br.headers['cache-control'], 'public, max-age=3600');
    const again = await get({ 'accept-encoding': 'br', 'if-none-match': String(br.headers.etag) });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    const stale = await get({ 'if-none-match': '"something-else"' });
    assert.equal(stale.status, 200);
  });
});

test('CachedBody with brotli off answers a brotli-capable browser with gzip', async () => {
  const body = new CachedBody(payload, { brQuality: 0 });
  await withServer((_req, res) => body.send(res, 'no-store'), async (get) => {
    assert.equal((await get({ 'accept-encoding': 'gzip, br' })).headers['content-encoding'], 'gzip');
  });
});

test('sendJson compresses large bodies off the event loop and passes ready-made JSON text through', async () => {
  const text = JSON.stringify(payload);
  await withServer((_req, res) => sendJson(res, 200, text, 60), async (get) => {
    const r = await get({ 'accept-encoding': 'gzip' });
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(r.body).toString(), text);
  });
});
