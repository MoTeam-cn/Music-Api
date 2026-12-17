import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { setImmediate as yieldTurns } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { loadConfig } from '../src/config.ts';
import { AppError, Code } from '../src/core/error.ts';
import { SOURCES } from '../src/core/model.ts';
import type { Source } from '../src/core/model.ts';
import { requestText } from '../src/http/upstream.ts';
import type { Provider } from '../src/provider/index.ts';
import { createApp } from '../src/server.ts';

type Search = Provider['search'];
const emptyResult = { page: 1, size: 20, list: [], total: 0, failed: [] };
const unsupported = async (): Promise<never> => { throw new Error('unexpected provider operation'); };

function fixtures(searches: Partial<Record<Source, Search>> = {}, url = unsupported as Provider['url']): Record<Source, Provider> {
  return Object.fromEntries(SOURCES.map(source => [source, {
    source,
    capability: { search: true, song: true, url: true, lyric: true, artist: false, album: false, playlist: false, rank: false },
    search: searches[source] ?? (async () => emptyResult),
    song: unsupported,
    url,
    lyric: unsupported,
  }])) as unknown as Record<Source, Provider>;
}

async function app(t: TestContext, providers: Record<Source, Provider>, overrides: Record<string, string> = {}, time?: () => number, timeoutMs?: number) {
  const cfg = loadConfig({ LOG_LEVEL: 'error', RATE_LIMIT: '10000', ...overrides });
  if (timeoutMs !== undefined) cfg.timeoutMs = timeoutMs;
  const server = createApp(cfg, { providers, now: time });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return (path: string, init: RequestInit = {}) => {
    const join = path.includes('?') ? '&' : '?';
    return fetch(base + path + join + 'origin=test', init);
  };
}

function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('one stale refresh; transient failure keeps old value without an immediate repeat', async t => {
  let clock = 100;
  let calls = 0;
  const refresh = held<typeof emptyResult>();
  const get = await app(t, fixtures({
    netease: async () => {
      calls++;
      if (calls === 2) return refresh.promise;
      return { ...emptyResult, total: calls };
    },
  }), {}, () => clock);
  const path = '/v1/search?source=netease&q=track';
  assert.equal((await get(path)).headers.get('x-cache'), 'MISS');
  clock += 60_001;
  const stale = await Promise.all(Array.from({ length: 6 }, () => get(path)));
  for (const result of stale) {
    assert.equal(result.headers.get('x-cache'), 'STALE');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal((await result.json() as { data: { total: number } }).data.total, 1);
  }
  assert.equal(calls, 2);
  refresh.reject(new AppError(Code.upstream, 'synthetic upstream failure'));
  await yieldTurns();
  clock += 1000;
  assert.equal((await get(path)).headers.get('x-cache'), 'STALE');
  assert.equal(calls, 2);
  clock += 1500;
  assert.equal((await get(path)).headers.get('x-cache'), 'STALE');
  await yieldTurns();
  const fresh = await get(path);
  assert.equal(fresh.headers.get('x-cache'), 'HIT');
  assert.equal((await fresh.json() as { data: { total: number } }).data.total, 3);
});

test('default and normalized params share a key; forced requests refresh it without CDN cache', async t => {
  let calls = 0;
  const get = await app(t, fixtures({
    netease: async () => ({ ...emptyResult, total: ++calls }),
  }));
  const path = '/v1/search?source=netease&q=track';
  assert.equal((await get(path)).headers.get('x-cache'), 'MISS');
  assert.equal((await get(path + '%20&page=1&size=20&type=song&tag=ignored')).headers.get('x-cache'), 'HIT');
  assert.equal(calls, 1);
  assert.equal((await get(path + '&_=101')).headers.get('cache-control'), 'no-store');
  const res = await get(path);
  assert.equal(res.headers.get('x-cache'), 'HIT');
  assert.equal((await res.json() as { data: { total: number } }).data.total, 2);
});

test('disabled sources are excluded from aggregation and unavailable on specific routes', async t => {
  let disabledCalls = 0;
  const get = await app(t, fixtures({ tencent: async () => { disabledCalls++; return emptyResult; } }), {
    SOURCE_DISABLE: 'Tencent,baidu,kugou',
  });
  const direct = await get('/v1/search?source=tencent&q=track');
  assert.equal(direct.status, 400);
  assert.equal((await direct.json() as { code: number }).code, Code.capability);
  assert.equal((await get('/v1/lyric?source=tencent&id=track')).status, 400);
  const aggregate = await get('/v1/search?q=track');
  assert.equal(aggregate.status, 200);
  assert.deepEqual((await aggregate.json() as { data: { failed: string[] } }).data.failed, []);
  assert.equal(disabledCalls, 0);
});

test('partial search is short-lived, and all-source failure is never cached as success', async t => {
  const unavailable: Search = async () => { throw new AppError(Code.upstream, 'synthetic gateway failure'); };
  let clock = 100;
  let callCount = 0;
  const get = await app(t, fixtures({ netease: async q => {
    callCount++;
    return q === 'missing' ? unavailable(q, 1, 20) : emptyResult;
  }, tencent: unavailable }), { SOURCE_DISABLE: 'baidu,kugou' }, () => clock);
  const first = await get('/v1/search?q=track');
  assert.match(first.headers.get('cache-control') ?? '', /max-age=3/);
  assert.deepEqual((await first.json() as { data: { failed: string[] } }).data.failed, ['tencent']);
  clock += 3001;
  assert.equal((await get('/v1/search?q=track')).headers.get('x-cache'), 'MISS');
  const failure = await get('/v1/search?q=missing');
  assert.equal(failure.status, 502);
  assert.equal(failure.headers.get('cache-control'), 'no-store');
  const jsonp = await get('/v1/search?q=missing&callback=testResult');
  assert.equal(jsonp.status, 200);
  assert.match(await jsonp.text(), /"code":2002/);
  assert.equal(callCount, 4);
});

test('scheduled upstream budget yields a timely partial response for a hanging source', async t => {
  const stuck = held<typeof emptyResult>();
  t.after(() => stuck.resolve(emptyResult));
  const get = await app(t, fixtures({ tencent: () => stuck.promise }), { SOURCE_DISABLE: 'baidu,kugou' }, undefined, 250);
  const result = await get('/v1/search?q=track');
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json() as { data: { failed: string[] } }).data.failed, ['tencent']);
});

test('per-source concurrency and queue reject overload while allowing other sources', async t => {
  const gate = held<typeof emptyResult>();
  const signalStarted = held<void>();
  const get = await app(t, fixtures({ netease: () => { signalStarted.resolve(); return gate.promise; } }), {
    UPSTREAM_CONCURRENCY: '1', UPSTREAM_QUEUE_MAX: '0',
  });
  const pending = get('/v1/search?source=netease&q=first');
  await signalStarted.promise;
  try {
    const full = await get('/v1/search?source=netease&q=other');
    assert.equal(full.status, 502);
    assert.equal((await get('/v1/search?source=tencent&q=other')).status, 200);
  } finally {
    gate.resolve(emptyResult);
    assert.equal((await pending).status, 200);
  }
});

test('direct playback and health endpoints never enter the HTTP cache', async t => {
  let urls = 0;
  const get = await app(t, fixtures({}, async (id, quality) => ({
    id, quality, source: 'netease', url: 'https://example.invalid/fixture/' + (++urls), bitrate: 192,
  })), { RATE_LIMIT: '2', RATE_BURST: '0' });
  assert.equal((await get('/healthz')).status, 200);
  const ping = await get('/healthz', { method: 'HEAD', headers: { 'user-agent': 'okhttp' } });
  assert.equal(ping.status, 200);
  assert.equal(await ping.text(), '');
  assert.equal((await get('/healthz', { method: 'POST' })).status, 405);
  for (let i = 0; i < 2; i++) {
    const direct = await get('/v1/song/url?id=track');
    assert.equal(direct.headers.get('cache-control'), 'no-store');
    assert.equal(direct.headers.get('x-cache'), 'BYPASS');
  }
  assert.equal(urls, 2);
});

test('upstream transport obeys total deadline and does not retry outside Retry-After budget', async () => {
  let aborted = false;
  const delay = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(requestText('https://music.163.com/fixture', { timeoutMs: 20 }, async (_target, _opts, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        aborted = true;
        reject(signal.reason);
      }, { once: true }))), { code: Code.upstreamTimeout });
    assert.equal(aborted, true);
  } finally {
    clearTimeout(delay);
  }
  let retryCalls = 0;
  await assert.rejects(requestText('https://music.163.com/fixture', { timeoutMs: 60 }, async () => {
    retryCalls++;
    return { status: 429, body: Buffer.alloc(0), retryAfter: '30' };
  }), { code: Code.upstream });
  assert.equal(retryCalls, 1);
});

test('upstream transport rejects oversized wire and decompressed fixtures', async () => {
  const target = 'https://music.163.com/fixture';
  await assert.rejects(requestText(target, { timeoutMs: 2000 }, async () =>
    ({ status: 200, body: Buffer.alloc(4 * 1024 * 1024 + 1) })), { code: Code.upstream });
  const gz = gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(requestText(target, { timeoutMs: 2000 }, async () =>
    ({ status: 200, body: gz, encoding: 'gzip' })), { code: Code.upstreamParse });
  const small = gzipSync('{"ok":true}');
  assert.equal(await requestText(target, { timeoutMs: 1000 }, async () =>
    ({ status: 200, body: small, encoding: 'gzip' })), '{"ok":true}');
});

test('fixed SDK assets do not consume the business request quota', async t => {
  const get = await app(t, fixtures(), { RATE_LIMIT: '1', RATE_BURST: '0' });
  assert.equal((await get('/sdk.js')).status, 200);
  assert.equal((await get('/v1/status')).status, 200);
  assert.equal((await get('/v1/status')).status, 429);
});
