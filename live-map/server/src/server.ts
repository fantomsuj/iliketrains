// Trains live service: HTTP API, WebSocket + SSE push, tiles and the map style.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from './config.ts';
import { CachedBody, cors, originAllowed, safeJoin, sendFile, sendJson } from './http.ts';
import { RouteIndex } from './routes.ts';
import { Engine, type Broadcast } from './live/engine.ts';
import { TileServer } from './tiles.ts';

const routes = RouteIndex.load(config.routesFile);
const engine = new Engine(routes);

const tileServer = new TileServer(config.tilesFile);

/** The map style with URLs filled in (light; `?theme=dark` for the dark one). `?tiles=xyz` swaps the PMTiles source for this server's z/x/y endpoint. */
const styles = new Map<string, CachedBody>();
function styleJson(req: http.IncomingMessage, url: URL): CachedBody {
  const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? `localhost:${config.port}`;
  const proto = (req.headers['x-forwarded-proto'] as string) ?? 'http';
  const dark = url.searchParams.get('theme') === 'dark', xyz = url.searchParams.get('tiles') === 'xyz';
  // the style only depends on these four things, so it is built and compressed once per combination
  const cacheKey = `${dark}|${xyz}|${proto}|${host}`;
  let cached = styles.get(cacheKey);
  if (cached) return cached;
  const tiles = config.tilesUrl || `${proto}://${host}/tiles/trains.pmtiles`;
  const style = JSON.parse(fs.readFileSync(dark ? config.darkStyleFile : config.styleFile, 'utf8').replaceAll('{{TILES_URL}}', tiles).replaceAll('{{GLYPHS_URL}}', config.glyphsUrl));
  if (xyz) {
    const src = style.sources.trains;
    style.sources.trains = { type: 'vector', tiles: [`${proto}://${host}/tiles/{z}/{x}/{y}.mvt`], minzoom: 0, maxzoom: 14, attribution: src.attribution };
  }
  delete style.metadata;
  if (styles.size >= 64) styles.clear(); // Host is client-controlled; never let odd values pile up
  styles.set(cacheKey, cached = new CachedBody(style));
  return cached;
}

// Route lines and stations never change while the server runs (they come from the build and the
// timetables loaded at start): serialise and compress them once instead of on every page load.
let routesBody: CachedBody | undefined, stationsBody: CachedBody | undefined;
const shapeJson = new Map<string, string>(); // one shape's JSON text, reused by the single and the batch endpoint
function shapeText(key: string): string | undefined {
  let t = shapeJson.get(key);
  if (t === undefined) {
    const r = routes.file.shapes[key];
    if (!r) return undefined;
    shapeJson.set(key, t = JSON.stringify({ key, polyline: r.polyline, lengthM: r.lengthM, matchedFraction: r.matchedFraction }));
  }
  return t;
}
const MAX_SHAPES_PER_REQUEST = 200;

// The snapshot is the same for everyone between two feed polls. Under load (a link going round, or
// every open app coming back to the foreground at once) it is serialised and compressed once per poll
// rather than once per request. A copy is reused for at most SNAPSHOT_TTL_MS so the clock in it stays true.
const SNAPSHOT_TTL_MS = 250;
let snapshotBody: { rev: number; at: number; body: CachedBody } | undefined;
function snapshotCached(): CachedBody {
  const now = Date.now();
  if (!snapshotBody || snapshotBody.rev !== engine.revision || now - snapshotBody.at > SNAPSHOT_TTL_MS)
    snapshotBody = { rev: engine.revision, at: now, body: new CachedBody(engine.snapshot(), { brQuality: 0 }) };
  return snapshotBody.body;
}

const sseClients = new Set<http.ServerResponse>();

const server = http.createServer((req, res) => {
  cors(res, req.headers.origin, config.allowedOrigins);
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  try {
    if (p === '/health') return sendJson(res, 200, engine.health());
    if (p === '/style.json') return styleJson(req, url).send(res, 'public, max-age=300, stale-while-revalidate=86400');
    if (p === '/tiles/trains.pmtiles') return sendFile(req, res, config.tilesFile, 3600);
    if (p === '/api/snapshot') return snapshotCached().send(res, 'no-store');
    if (p === '/api/events') return sendJson(res, 200, { events: engine.events.recent(100) });
    if (p === '/api/stations') return (stationsBody ??= new CachedBody({ stations: engine.stations.list() })).send(res, 'public, max-age=3600, stale-while-revalidate=86400');
    if (p === '/api/search') return sendJson(res, 200, engine.search(url.searchParams.get('q') ?? ''));
    if (p === '/api/routes') return (routesBody ??= new CachedBody(engine.routeOverview())).send(res, 'public, max-age=3600, stale-while-revalidate=86400');
    // many shapes in one response: the map needs ~100 on first load, and one request beats a hundred
    if (p === '/api/shapes') {
      const keys = [...new Set((url.searchParams.get('keys') ?? '').split(',').filter(Boolean))];
      if (!keys.length || keys.length > MAX_SHAPES_PER_REQUEST) return sendJson(res, 400, { error: `pass 1 to ${MAX_SHAPES_PER_REQUEST} comma-separated shape keys in ?keys=` });
      const found = keys.map(shapeText).filter((t) => t !== undefined);
      return sendJson(res, 200, `{"shapes":[${found.join(',')}]}`, 86400);
    }
    let m;
    if ((m = /^\/tiles\/(\d+)\/(\d+)\/(\d+)\.mvt$/.exec(p))) {
      void tileServer.tile(Number(m[1]), Number(m[2]), Number(m[3])).then((t) => {
        if (!t) { res.writeHead(204).end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/vnd.mapbox-vector-tile', 'Cache-Control': 'public, max-age=86400' }); res.end(t);
      }, (e) => sendJson(res, 500, { error: String(e) }));
      return;
    }
    if ((m = /^\/api\/shapes\/(.+)$/.exec(p))) {
      const t = shapeText(decodeURIComponent(m[1]));
      return t ? sendJson(res, 200, t, 86400) : sendJson(res, 404, { error: 'unknown shape' });
    }
    if ((m = /^\/api\/history\/(amtrak|lirr|mnr|njt)\/([^/]+)\/(\d{4}-\d{2}-\d{2})\/raw$/.exec(p))) {
      const r = engine.history.raw(m[1], decodeURIComponent(m[2]), m[3]);
      return r ? sendJson(res, 200, { ...r, raw: JSON.parse(r.raw) }) : sendJson(res, 404, { error: 'no record' });
    }
    if ((m = /^\/api\/history\/(amtrak|lirr|mnr|njt)\/([^/]+)$/.exec(p))) {
      return sendJson(res, 200, engine.history.summary(m[1], decodeURIComponent(m[2]), engine.clock.now()));
    }
    if ((m = /^\/api\/trains\/(.+)\/equipment\/raw$/.exec(p))) {
      const t = engine.train(decodeURIComponent(m[1]));
      if (!t) return sendJson(res, 404, { error: 'unknown train' });
      return sendJson(res, 200, { source: 'MTA TrainTime (backend-unified.mylirr.org)', record: engine.equipment.raw(t.operator, t.trainNumber, t.serviceDate ?? undefined) });
    }
    if ((m = /^\/api\/trains\/(.+)$/.exec(p))) {
      const t = engine.train(decodeURIComponent(m[1]));
      return t ? sendJson(res, 200, t) : sendJson(res, 404, { error: 'unknown train' });
    }
    if ((m = /^\/api\/stations\/(.+)\/stats$/.exec(p))) {
      const st = engine.stationStats(decodeURIComponent(m[1]));
      return st ? sendJson(res, 200, st) : sendJson(res, 404, { error: 'unknown station' });
    }
    if ((m = /^\/api\/stations\/(.+)\/board$/.exec(p))) {
      const b = engine.board(decodeURIComponent(m[1]));
      return b ? sendJson(res, 200, b) : sendJson(res, 404, { error: 'unknown station' });
    }
    if (p === '/live/sse') {
      if (sseClients.size >= config.maxLiveClients) return sendJson(res, 503, { error: 'too many live clients' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: snapshot\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
      sseClients.add(res); req.on('close', () => sseClients.delete(res));
      return;
    }
    // shared motion model for the web preview, type-stripped from the TypeScript source
    if (p === '/lib/motion.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
      res.end(stripTypeScriptTypes(fs.readFileSync(path.join(config.root, 'src/motion.ts'), 'utf8')));
      return;
    }
    // the web app (web/); in production it is served from Vercel and only the API above is used
    if (p === '/' || p === '/preview') return sendFile(req, res, path.join(config.webDir, 'index.html'), 0);
    if (p.startsWith('/vendor/')) {
      const f = safeJoin(path.join(config.root, 'node_modules'), p.slice('/vendor/'.length));
      return f ? sendFile(req, res, f, 86400) : sendJson(res, 400, { error: 'bad path' });
    }
    const f = safeJoin(config.webDir, p.slice(1));
    if (f && fs.existsSync(f)) return sendFile(req, res, f, 0);
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: String(e) });
  }
});

// Train updates are ~100-250 kB of JSON per feed poll; deflate (fast level) cuts what each open map
// costs in bandwidth by ~8x, which matters for phones on cellular and for the host's egress bill.
const perMessageDeflate = { zlibDeflateOptions: { level: 1 }, threshold: 1024 };
const wss = new WebSocketServer({ server, path: '/live', perMessageDeflate, verifyClient: ({ origin }: { origin?: string }) => originAllowed(origin, config.allowedOrigins) && wss.clients.size < config.maxLiveClients });
// A client that has just fetched /api/snapshot (the web map) opens /live?snapshot=0 and skips the copy
// that would otherwise be serialised, deflated and sent again on every connect and every return to the foreground.
wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  if (new URL(req.url ?? '/', 'http://x').searchParams.get('snapshot') === '0') return;
  ws.send(JSON.stringify({ type: 'snapshot', ...engine.snapshot() }));
});

const broadcast: Broadcast = (msg) => {
  const data = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === c.OPEN) c.send(data);
  for (const r of sseClients) r.write(`event: ${msg.type}\ndata: ${data}\n\n`);
};
engine.onBroadcast(broadcast);
setInterval(() => { for (const r of sseClients) r.write(': keepalive\n\n'); }, 15000).unref();

server.listen(config.port, config.host, () => {
  console.log(`trains server on ${config.host}:${config.port} (${config.demo ? 'demo replay of ' + config.demoDir : 'live feeds'})`);
  engine.start();
});
