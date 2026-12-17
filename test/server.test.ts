import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server.ts';

interface Running {
  base: string;
  close: () => Promise<void>;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 test';

async function start(overrides: Record<string, string> = {}): Promise<Running> {
  const config = loadConfig({ PORT: '0', HOST: '127.0.0.1', LOG_LEVEL: 'error', ...overrides });
  const server = createApp(config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    base: 'http://127.0.0.1:' + port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function withOrigin(app: Running, path: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return app.base + path + sep + 'origin=test';
}

async function api(app: Running, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = { 'user-agent': UA, ...((init.headers as Record<string, string> | undefined) ?? {}) };
  return fetch(withOrigin(app, path), { ...init, headers });
}

test('status returns envelope without cors headers', async () => {
  const app = await start();
  try {
    const res = await api(app, '/v1/status');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('access-control-allow-headers'), null);
    const body: any = await res.json();
    assert.equal(body.code, 0);
    assert.equal(body.message, 'ok');
    assert.equal(typeof body.data.version, 'string');
    assert.ok(body.data.notice.length > 0);
  } finally {
    await app.close();
  }
});

test('jsonp mode returns script with 200 and no cors', async () => {
  const app = await start();
  try {
    const res = await api(app, '/v1/status?callback=cb');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('content-type'), 'application/javascript; charset=utf-8');
    const text = await res.text();
    assert.ok(text.startsWith("/**/typeof cb === 'function' && cb("));
  } finally {
    await app.close();
  }
});

test('plural path is 404 and post is 405', async () => {
  const app = await start();
  try {
    const notFound = await api(app, '/v1/songs');
    assert.equal(notFound.status, 404);
    assert.equal((await notFound.json() as any).code, 3001);
    const method = await api(app, '/v1/status', { method: 'POST' });
    assert.equal(method.status, 405);
    assert.equal((await method.json() as any).code, 1004);
  } finally {
    await app.close();
  }
});

test('trailing slash is normalized and cache hit costs zero', async () => {
  const app = await start();
  try {
    const first = await api(app, '/v1/status/');
    assert.equal(first.status, 200);
    const second = await api(app, '/v1/status');
    const body: any = await second.json();
    assert.equal(body.cost, 0);
  } finally {
    await app.close();
  }
});

test('home page and openapi are served raw without cors', async () => {
  const app = await start();
  try {
    const home = await fetch(app.base + '/');
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('access-control-allow-origin'), null);
    assert.ok((home.headers.get('content-type') ?? '').startsWith('text/html'));
    const html = await home.text();
    assert.ok(html.includes('music-api'));
    assert.ok(html.includes('/v1/playlist'));

    const spec = await fetch(app.base + '/openapi.json');
    assert.equal(spec.status, 200);
    assert.ok((spec.headers.get('content-type') ?? '').startsWith('application/json'));
    const doc: any = await spec.json();
    assert.equal(doc.openapi, '3.0.3');
    assert.ok(doc.paths['/v1/playlist'] !== undefined);
    assert.ok(doc.components.schemas.PlaylistDetail !== undefined);
  } finally {
    await app.close();
  }
});

test('api responses carry cache headers and x-cache states', async () => {
  const app = await start();
  try {
    const first = await api(app, '/v1/status');
    assert.equal(first.headers.get('x-cache'), 'MISS');
    assert.match(first.headers.get('cache-control') ?? '', /public, max-age=\d+/);

    const second = await api(app, '/v1/status');
    assert.equal(second.headers.get('x-cache'), 'HIT');
    const body: any = await second.json();
    assert.equal(body.cost, 0);

    const err = await api(app, '/v1/status?x=1', { method: 'POST' });
    assert.equal(err.status, 405);
    assert.equal(err.headers.get('cache-control'), 'no-store');
  } finally {
    await app.close();
  }
});

test('static docs support etag, 304 and head', async () => {
  const app = await start();
  try {
    const spec = await fetch(app.base + '/openapi.json');
    assert.equal(spec.status, 200);
    const etag = spec.headers.get('etag');
    assert.ok(etag !== null);
    assert.match(spec.headers.get('cache-control') ?? '', /s-maxage=86400/);
    assert.ok(spec.headers.get('last-modified') !== null);
    assert.equal(spec.headers.get('vary'), 'Accept-Encoding');

    const cached = await fetch(app.base + '/openapi.json', { headers: { 'if-none-match': etag ?? '' } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');

    const head = await fetch(app.base + '/', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get('content-length')) > 0);
    assert.equal(await head.text(), '');
  } finally {
    await app.close();
  }
});

test('json and static bodies are gzipped when accepted', async () => {
  const app = await start();
  try {
    const spec = await fetch(app.base + '/openapi.json', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(spec.headers.get('content-encoding'), 'gzip');
    const doc: any = await spec.json();
    assert.equal(doc.openapi, '3.0.3');

    const sdk = await fetch(app.base + '/sdk.js', { headers: { 'accept-encoding': 'gzip', 'user-agent': UA } });
    assert.equal(sdk.headers.get('content-encoding'), 'gzip');
    assert.ok((await sdk.text()).includes('MusicApi'));

    const apiRes = await api(app, '/v1/status', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(apiRes.headers.get('vary'), 'Accept-Encoding');
    assert.equal((await apiRes.json() as any).code, 0);
  } finally {
    await app.close();
  }
});

test('SDK uses revalidated entry and immutable content-keyed chunks without CORS', async () => {
  const app = await start();
  try {
    const sdk = await fetch(app.base + '/sdk.js', { headers: { 'user-agent': UA } });
    assert.equal(sdk.status, 200);
    assert.ok((sdk.headers.get('content-type') ?? '').startsWith('text/javascript'));
    assert.equal(sdk.headers.get('access-control-allow-origin'), null);
    assert.equal(sdk.headers.get('cache-control'), 'public, no-cache, must-revalidate');
    assert.equal(sdk.headers.get('last-modified'), null);
    assert.equal(sdk.headers.get('vary'), 'Accept-Encoding');
    const body = await sdk.text();
    assert.ok(body.includes('root.MusicApi = api'));
    assert.ok(!body.includes('__music_api_cb_'));
    assert.ok(!body.includes('__SDK_BUILD__'));
    const hash = body.match(/var BUILD = '([a-f0-9]{16})'/)?.[1];
    assert.ok(hash);
    assert.ok(body.includes("var VERSION = '0.2.0'"));
    assert.ok(!body.includes('__VERSION__'));

    const etag = sdk.headers.get('etag');
    assert.ok(etag !== null);
    const cached = await fetch(app.base + '/sdk.js', { headers: { 'user-agent': UA, 'if-none-match': etag ?? '' } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');

    const byDate = await fetch(app.base + '/sdk.js', {
      headers: { 'user-agent': UA, 'if-modified-since': 'Wed, 01 Jan 2042 00:00:00 GMT' },
    });
    assert.equal(byDate.status, 200);
    await byDate.text();

    for (const name of ['transport', 'search', 'catalog', 'playback']) {
      const url = app.base + '/sdk/' + hash + '/' + name + '.js';
      const module = await fetch(url, { headers: { 'user-agent': UA } });
      assert.equal(module.status, 200);
      assert.match(module.headers.get('content-type') ?? '', /^text\/javascript/);
      assert.equal(module.headers.get('access-control-allow-origin'), null);
      assert.equal(module.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      const code = await module.text();
      assert.ok(code.includes("install('" + name + "'"));
      if (name === 'transport') assert.ok(code.includes('__music_api_cb_'));
      const tag = module.headers.get('etag');
      assert.ok(tag);
      const legacy = await fetch(app.base + '/sdk/' + name + '.js?v=older', { headers: { 'user-agent': UA } });
      assert.equal(legacy.status, 200);
      assert.equal(legacy.headers.get('cache-control'), 'public, no-cache, must-revalidate');
      assert.equal(legacy.headers.get('last-modified'), null);
      assert.equal(legacy.headers.get('etag'), tag);
      assert.equal(await legacy.text(), code);
      const hit = await fetch(url, { headers: { 'user-agent': UA, 'if-none-match': tag } });
      assert.equal(hit.status, 304);
      assert.equal(await hit.text(), '');
    }
    const oldHash = hash === 'a'.repeat(16) ? 'b'.repeat(16) : 'a'.repeat(16);
    const unknown = await fetch(app.base + '/sdk/' + oldHash + '/transport.js', { headers: { 'user-agent': UA } });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get('cache-control'), 'no-store');

    const types = await fetch(app.base + '/sdk.d.ts', { headers: { 'user-agent': UA } });
    assert.equal(types.status, 200);
    assert.ok((types.headers.get('content-type') ?? '').startsWith('text/plain'));
    const typesBody = await types.text();
    assert.ok(typesBody.includes('interface MusicApiClient'));
    assert.ok(typesBody.includes('interface ClientOptions'));
    assert.ok(!typesBody.includes('__VERSION__'));

    const home = await fetch(app.base + '/');
    assert.ok((await home.text()).includes('/sdk.js'));
  } finally {
    await app.close();
  }
});

test('playlist validates paging params and rejects unsupported source', async () => {
  const app = await start();
  try {
    const badPage = await api(app, '/v1/playlist?source=netease&id=1&page=0');
    assert.equal(badPage.status, 400);
    assert.equal((await badPage.json() as any).code, 1001);

    const badSize = await api(app, '/v1/playlist?source=netease&id=1&size=101');
    assert.equal(badSize.status, 400);
    assert.equal((await badSize.json() as any).code, 1001);

    const unsupported = await api(app, '/v1/playlist?source=baidu&id=1');
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json() as any).code, 1003);
  } finally {
    await app.close();
  }
});

test('missing origin is rejected for api routes', async () => {
  const app = await start();
  try {
    const res = await fetch(app.base + '/v1/status', { headers: { 'user-agent': UA } });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as any).code, 1001);

    const bad = await fetch(app.base + '/v1/status?origin=' + encodeURIComponent('a b'), { headers: { 'user-agent': UA } });
    assert.equal(bad.status, 400);

    // 静态文档不要求 origin
    const home = await fetch(app.base + '/');
    assert.equal(home.status, 200);
  } finally {
    await app.close();
  }
});

test('library default user agents are blocked', async () => {
  const app = await start();
  try {
    const okhttp = await fetch(withOrigin(app, '/v1/status'), { headers: { 'user-agent': 'okhttp/4.12.0' } });
    assert.equal(okhttp.status, 403);
    assert.equal((await okhttp.json() as any).code, 4002);

    const empty = await fetch(withOrigin(app, '/v1/status'), { headers: { 'user-agent': '' } });
    assert.equal(empty.status, 403);

    const curl = await fetch(withOrigin(app, '/v1/status'), { headers: { 'user-agent': 'curl/8.5.0' } });
    assert.equal(curl.status, 200);
  } finally {
    await app.close();
  }
});

test('rate limit returns 429 with code 4001', async () => {
  const app = await start({ RATE_LIMIT: '1', RATE_BURST: '0' });
  try {
    const first = await api(app, '/v1/status');
    assert.equal(first.status, 200);
    const second = await api(app, '/v1/status');
    assert.equal(second.status, 429);
    assert.equal((await second.json() as any).code, 4001);
  } finally {
    await app.close();
  }
});
