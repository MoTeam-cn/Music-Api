import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Config } from './config.ts';
import { Code, isAppError } from './core/error.ts';
import type { Source } from './core/model.ts';
import { withDeadline } from './http/budget.ts';
import { TtlCache } from './http/cache.ts';
import { TokenBucket } from './http/limit.ts';
import { createLogger, hashIp } from './http/log.ts';
import type { Logger } from './http/log.ts';
import { isCallbackName, send, sendRaw } from './http/respond.ts';
import type { SendOptions } from './http/respond.ts';
import { createProviderRegistry } from './provider/index.ts';
import type { Provider } from './provider/index.ts';
import { createRouter } from './router.ts';
import type { RouteContext, RouteDef, RouteResult } from './router.ts';
import { albumRoute } from './route/album.ts';
import { homeRoute, openapiRoute } from './route/doc.ts';
import { artistRoute } from './route/artist.ts';
import { lyricRoute } from './route/lyric.ts';
import { playlistRoute } from './route/playlist.ts';
import { rankRoute } from './route/rank.ts';
import { sdkModuleRoutes, sdkRoute, sdkTypesRoute } from './route/sdk.ts';
import { searchRoute } from './route/search.ts';
import { songRoute, songUrlRoute } from './route/song.ts';
import { sourceRoute } from './route/source.ts';
import { statusRoute } from './route/status.ts';

const ORIGIN_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const DEFAULT_STALE = 30_000;
const REFRESH_BACKOFF = 2_000;

interface Policy {
  ttl: number;
  stale: number;
  keys: Readonly<Record<string, string>>;
}
interface Cached { data: unknown; source?: Source; freshUntil: number }
interface AppOptions {
  providers?: Record<Source, Provider>;
  now?: () => number;
  logger?: Logger;
}

const songKeys = { source: 'netease', id: '' };
const policies: Record<string, Policy> = {
  '/v1/search': { ttl: 60_000, stale: DEFAULT_STALE, keys: { source: 'all', q: '', page: '1', size: '20', type: 'song' } },
  '/v1/song': { ttl: 300_000, stale: DEFAULT_STALE, keys: songKeys },
  '/v1/song/url': { ttl: 0, stale: 0, keys: { ...songKeys, quality: 'standard' } },
  '/v1/lyric': { ttl: 3_600_000, stale: DEFAULT_STALE, keys: songKeys },
  '/v1/album': { ttl: 300_000, stale: DEFAULT_STALE, keys: songKeys },
  '/v1/artist': { ttl: 300_000, stale: DEFAULT_STALE, keys: songKeys },
  '/v1/playlist': { ttl: 300_000, stale: DEFAULT_STALE, keys: { ...songKeys, page: '1', size: '50' } },
  '/v1/rank': { ttl: 300_000, stale: DEFAULT_STALE, keys: songKeys },
  '/v1/source': { ttl: 5_000, stale: 0, keys: {} },
  '/v1/status': { ttl: 5_000, stale: 0, keys: {} },
};

function routes(): RouteDef[] {
  return [
    { path: '/', handler: homeRoute, raw: true },
    { path: '/openapi.json', handler: openapiRoute, raw: true },
    { path: '/sdk.js', handler: sdkRoute, raw: true },
    { path: '/sdk.d.ts', handler: sdkTypesRoute, raw: true },
    ...sdkModuleRoutes(),
    { path: '/v1/search', handler: searchRoute },
    { path: '/v1/song', handler: songRoute },
    { path: '/v1/song/url', handler: songUrlRoute },
    { path: '/v1/lyric', handler: lyricRoute },
    { path: '/v1/album', handler: albumRoute },
    { path: '/v1/artist', handler: artistRoute },
    { path: '/v1/playlist', handler: playlistRoute },
    { path: '/v1/rank', handler: rankRoute },
    { path: '/v1/source', handler: sourceRoute },
    { path: '/v1/status', handler: statusRoute },
  ];
}

function cacheControlFor(ttlMs: number): string {
  const sec = Math.floor(ttlMs / 1000);
  return sec > 0 ? 'public, max-age=' + sec + ', s-maxage=' + sec : 'no-store';
}

function cleanAddress(address: string): string {
  const value = address.trim().toLowerCase();
  return value.startsWith('::ffff:') && isIP(value.slice(7)) === 4 ? value.slice(7) : value;
}

function clientIp(req: IncomingMessage, trusted: ReadonlySet<string>): string {
  const peer = cleanAddress(req.socket.remoteAddress ?? 'unknown');
  if (!trusted.has(peer)) return peer;
  const header = req.headers['x-forwarded-for'];
  if (typeof header !== 'string' || header.length > 2048) return peer;
  const chain = header.split(',').map(cleanAddress);
  if (chain.some(address => isIP(address) === 0)) return peer;
  // 从最靠近的代理向外检查，不信任链左端任意声明的 IP。
  return chain.findLast(address => !trusted.has(address)) ?? peer;
}

function cacheKeyOf(path: string, params: URLSearchParams, policy: Policy): string {
  // 与路由统一取首个值和去首尾空格；忽略不影响结果的参数。
  return JSON.stringify([path, ...Object.entries(policy.keys).map(([key, fallback]) => params.get(key)?.trim() || fallback)]);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
}

function uaBlocked(ua: string, block: string[]): boolean {
  const raw = ua.trim().toLowerCase();
  return raw === '' || block.some(token => raw.includes(token));
}

export function createApp(config: Config, options: AppOptions = {}): Server {
  const logger = options.logger ?? createLogger(config.logLevel);
  const now = options.now ?? Date.now;
  const limiter = new TokenBucket(config.rateLimit + config.rateBurst, config.rateLimit);
  const cache = new TtlCache<Cached>(config.cacheMax);
  const inflight = new Map<string, Promise<RouteResult>>();
  const providers = createProviderRegistry(
    config.sourceDisable, options.providers, config.upstreamConcurrency, config.upstreamQueueMax,
    config.logLevel === 'debug' ? fields => logger.debug('upstream', fields) : undefined,
  );
  const router = createRouter(routes());
  const startedAt = Date.now();
  const trusted = new Set(config.trustProxy ? config.trustProxyIps.map(cleanAddress).filter(address => isIP(address) !== 0) : []);

  function startFetch(key: string, route: RouteDef, ctx: RouteContext, policy: Policy, old?: Cached): Promise<RouteResult> {
    const pending = withDeadline(config.timeoutMs, () => route.handler(ctx));
    inflight.set(key, pending);
    void pending.then(result => {
      const ttl = result.ttlMs ?? policy.ttl;
      if (result.raw !== undefined || ttl <= 0) return;
      if (old && result.partial) {
        cache.deferRefresh(key, old, now(), REFRESH_BACKOFF);
        return;
      }
      const savedAt = now();
      cache.set(key, { data: result.data, source: result.source, freshUntil: savedAt + ttl }, ttl, result.staleMs ?? policy.stale, savedAt);
    }, error => {
      if (old) {
        cache.deferRefresh(key, old, now(), REFRESH_BACKOFF);
        logger.warn('cache refresh failed', { route: route.path, code: isAppError(error) ? error.code : Code.internal });
      }
    }).finally(() => {
      if (inflight.get(key) === pending) inflight.delete(key);
    }).catch(() => {});
    return pending;
  }

  return createServer((req, res) => {
    const requestStarted = performance.now();
    let url: URL;
    try {
      const target = req.url ?? '/';
      if (!target.startsWith('/') || target.startsWith('//')) throw new Error('invalid target');
      url = new URL(target, 'http://127.0.0.1');
    } catch {
      send(res, { code: Code.param, message: 'invalid request target', data: null, cost: 0 }, undefined, { head: req.method === 'HEAD' });
      return;
    }

    const pathname = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    if (pathname === '/healthz') {
      const allowed = req.method === 'GET' || req.method === 'HEAD';
      const body = allowed ? 'ok\n' : '';
      res.writeHead(allowed ? 200 : 405, {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        ...(!allowed ? { Allow: 'GET, HEAD' } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    const callback = url.searchParams.get('callback') ?? url.searchParams.get('cb') ?? undefined;
    const ip = clientIp(req, trusted);
    const ipKey = hashIp(ip);
    const head = req.method === 'HEAD';
    const method = head ? 'GET' : (req.method ?? 'GET');
    const acceptEncoding = headerValue(req, 'accept-encoding');
    const ua = headerValue(req, 'user-agent') ?? '';
    const origin = (url.searchParams.get('origin') ?? '').trim();
    const safeOrigin = ORIGIN_RE.test(origin) ? origin : undefined;
    const match = router.resolve(method, pathname);
    const logRoute = match.kind === 'ok' ? pathname : 'unmatched';

    function done(code: number, message: string, data: unknown, source: Source | undefined, cost: number, opts: SendOptions = {}): void {
      res.once('finish', () => logger.info('request', {
        route: logRoute, code, ms: Math.round(performance.now() - requestStarted),
        ip: ipKey, origin: safeOrigin, source, cache: opts.cacheState,
      }));
      send(res, { code, message, data, source, cost }, callback, { head, acceptEncoding, ...opts });
    }
    function fail(code: number, message: string): void {
      done(code, message, null, undefined, 0, { cacheControl: 'no-store' });
    }

    if (config.uaFilter && uaBlocked(ua, config.uaBlock)) {
      fail(Code.blocked, 'client blocked');
      return;
    }
    if (!(match.kind === 'ok' && match.route.raw === true) && !limiter.take(ip)) {
      fail(Code.rate, 'rate limited');
      return;
    }
    if (match.kind === 'notFound') {
      fail(Code.notFound, 'not found');
      return;
    }
    if (match.kind === 'methodNotAllowed') {
      fail(Code.method, 'method not allowed');
      return;
    }
    const ctx: RouteContext = { query: url.searchParams, config, cache, startedAt, providers };
    if (match.route.raw === true) {
      void match.route.handler(ctx).then(result => {
        if (result.raw === undefined) return fail(Code.internal, 'invalid raw response');
        res.once('finish', () => logger.info('request', {
          route: pathname, code: 0, ms: Math.round(performance.now() - requestStarted), ip: ipKey, cache: 'STATIC',
        }));
        sendRaw(res, result.raw, {
          head, acceptEncoding, ifNoneMatch: headerValue(req, 'if-none-match'),
          ifModifiedSince: headerValue(req, 'if-modified-since'),
        });
      }).catch(() => {
        logger.error('raw failed', { route: pathname });
        if (!res.headersSent) fail(Code.internal, 'internal error');
      });
      return;
    }
    if (config.requireOrigin && safeOrigin === undefined) {
      fail(Code.param, 'missing or invalid param: origin');
      return;
    }
    if (callback !== undefined && !isCallbackName(callback)) {
      fail(Code.param, 'invalid callback');
      return;
    }

    const policy = policies[pathname];
    if (!policy) {
      fail(Code.internal, 'missing cache policy');
      return;
    }
    const force = url.searchParams.has('_');
    const key = cacheKeyOf(pathname, url.searchParams, policy);
    const time = now();
    const entry = !force && policy.ttl > 0 ? cache.getWithMeta(key, time) : undefined;
    if (entry !== undefined) {
      const cached = entry.value;
      if (entry.stale && !inflight.has(key) && cache.canRefresh(key, time)) {
        startFetch(key, match.route, ctx, policy, cached);
      }
      done(0, 'ok', cached.data, cached.source, 0, {
        cacheControl: entry.stale ? 'no-store' : cacheControlFor(cached.freshUntil - time),
        cacheState: entry.stale ? 'STALE' : 'HIT',
      });
      return;
    }

    const fetchStarted = performance.now();
    const existing = inflight.get(key);
    const pending = existing ?? startFetch(key, match.route, ctx, policy);
    void pending.then(result => {
      if (result.raw !== undefined) return fail(Code.internal, 'invalid response');
      done(0, 'ok', result.data, result.source, existing ? 0 : Math.round(performance.now() - fetchStarted), {
        cacheControl: force ? 'no-store' : cacheControlFor(result.ttlMs ?? policy.ttl),
        cacheState: policy.ttl === 0 ? 'BYPASS' : existing ? 'SHARED' : 'MISS',
      });
    }).catch((error: unknown) => {
      if (res.headersSent) return;
      if (isAppError(error)) {
        done(error.code, error.message, null, undefined, Math.round(performance.now() - fetchStarted), { cacheControl: 'no-store' });
        return;
      }
      logger.error('unhandled', { route: pathname });
      fail(Code.internal, 'internal error');
    });
  });
}
