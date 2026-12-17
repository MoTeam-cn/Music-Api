import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureBuild, makeEnv, ok, parseQuery, pending, pendingScripts, respond, sleep } from './sdk-fixture.ts';

test('entry is synchronous and inert before the first valid call; chunks stay beside the exact script', async () => {
  const e = makeEnv({
    src: 'https://assets.test/a/sdk.js?ref=/an/unrelated/path#other',
    attrs: { 'base-url': 'https://data.test/api/' },
    legacyBase: 'https://legacy.test',
    nonce: 'sdk-nonce',
  });
  const api = e.api;
  assert.equal(api.options.baseUrl, 'https://data.test/api');
  const child = api.create({ baseUrl: 'https://override.test/api' });
  assert.equal(api.configure({ timeout: 250 }), api);
  assert.equal(api.clearCache(), api);
  assert.equal(api.noConflict(), api);
  assert.equal(e.sandbox.MusicApi, undefined);
  assert.equal(typeof api.search, 'function');
  await assert.rejects(api.search({ q: '  ' }), (err: any) => err.code === 9004);
  assert.equal(e.assets.length, 0);

  const first = child.status();
  const transport = await pending(e);
  assert.equal(transport.nonce, 'sdk-nonce');
  assert.equal(transport.src.startsWith('https://override.test/api/v1/status?'), true);
  assert.deepEqual(e.assets.map((entry) => entry.name), ['transport']);
  assert.equal(e.assets[0].script.nonce, 'sdk-nonce');
  const chunk = new URL(e.assets[0].script.src);
  assert.equal(chunk.href, 'https://assets.test/a/sdk/' + fixtureBuild + '/transport.js');
  respond(e, ok({ healthy: true }));
  await first;

  const search = api.search('search only');
  await pending(e);
  assert.deepEqual(e.assets.map((entry) => entry.name), ['transport', 'search']);
  respond(e, ok({ list: [] }));
  await search;

  const lyric = api.lyric({ id: 'offline' });
  await pending(e);
  assert.deepEqual(e.assets.map((entry) => entry.name), ['transport', 'search', 'catalog']);
  respond(e, ok({ lyric: 'new noon' }));
  await lyric;
  const url = api.songUrl({ id: 'offline' });
  await pending(e);
  assert.deepEqual(e.assets.map((entry) => entry.name), ['transport', 'search', 'catalog', 'playback']);
  respond(e, ok({ url: 'https://offline.test/track' }));
  await url;
  assert.equal(e.assets.every((entry) => entry.script.parentNode === null), true);
});

test('entry tag fallback works and does not use the configured data API for chunk code', async () => {
  const e = makeEnv({
    withCurrentScript: false,
    extraScripts: [{ src: 'https://assets.test/sdk.js' }, { src: 'https://other.test/other.js' }],
    legacyBase: 'https://legacy-api.test/',
  });
  assert.equal(e.api.options.baseUrl, 'https://legacy-api.test');
  const task = e.api.status();
  assert.match((await pending(e)).src, /^https:\/\/legacy-api\.test\/v1\/status\?/);
  assert.equal(e.assets[0].script.src, 'https://assets.test/sdk/' + fixtureBuild + '/transport.js');
  respond(e, ok({}));
  await task;
});

test('independent created clients share loaded modules, not response caches', async () => {
  const env = makeEnv();
  const a = env.api.create();
  const b = env.api.create();
  const first = a.search('same term');
  const second = b.search('same term');
  const scripts = await pendingScripts(env, 2);
  assert.deepEqual(env.assets.map(({ name }) => name), ['transport', 'search']);
  respond(env, ok({ owner: 'a' }), scripts[0]);
  respond(env, ok({ owner: 'b' }), scripts[1]);
  assert.equal((await first).data.owner, 'a');
  assert.equal((await second).data.owner, 'b');
  assert.equal((await a.search('same term')).data.owner, 'a');
  assert.equal((await b.search('same term')).data.owner, 'b');
  assert.equal(env.scripts.length, 0);
});

test('failed and invalid module loads can retry without reloading a successful chunk', async () => {
  const env = makeEnv({
    moduleFault(name, attempt) {
      if (name === 'search' && attempt <= 2) return 'error';
      if (name === 'search' && attempt === 3) return 'empty';
    },
  });
  let notified = 0;
  const opts = { onError: (err: any) => { assert.equal(err.module, 'search'); notified++; } };
  await assert.rejects(env.api.search('first', opts), (err: any) => err.code === 9002 && err.module === 'search');
  await assert.rejects(env.api.search('second', opts), (err: any) => err.code === 9002 && err.module === 'search');
  assert.equal(notified, 2);
  assert.equal(env.scripts.length, 0);
  const third = env.api.search('third');
  await pending(env);
  assert.deepEqual(env.assets.map(({ name }) => name), ['transport', 'search', 'search', 'search', 'search']);
  assert.deepEqual(env.assets.filter(({ name }) => name === 'search').map(({ script }) => new URL(script.src).pathname), [
    '/sdk/' + fixtureBuild + '/search.js', '/sdk/search.js', '/sdk/' + fixtureBuild + '/search.js', '/sdk/' + fixtureBuild + '/search.js',
  ]);
  respond(env, ok({ list: [] }));
  await third;
});

test('cancelled calls do not start JSONP after a shared module loads', async () => {
  const env = makeEnv();
  const dead = new AbortController();
  dead.abort();
  await assert.rejects(env.api.search('pre-aborted', { signal: dead.signal }), (err: any) => err.code === 9003);
  assert.equal(env.assets.length, 0);

  const abort = new AbortController();
  const dropped = env.api.search('dropped', { signal: abort.signal });
  const kept = env.api.search('kept');
  abort.abort();
  await assert.rejects(dropped, (err: any) => err.code === 9003 && err.path === '/v1/search');
  assert.equal(parseQuery((await pending(env)).src).get('q'), 'kept');
  assert.deepEqual(env.assets.map(({ name }) => name), ['transport', 'search']);
  respond(env, ok({ list: [] }));
  await kept;
});

test('only the cancelled consumer rejects and the existing shared request is preserved', async () => {
  const env = makeEnv();
  const abort = new AbortController();
  const events: string[] = [];
  const a = env.api.status({
    signal: abort.signal,
    onRequest: () => events.push('a request'),
    onError: (err: any) => events.push('a error ' + err.code),
  });
  const b = env.api.status({ onRequest: () => events.push('b request'), onResponse: () => events.push('b response') });
  const first = await pending(env);
  abort.abort();
  await assert.rejects(a, (err: any) => err.code === 9003);
  assert.equal((await pending(env)), first);
  respond(env, ok({ active: true }));
  assert.equal((await b).data.active, true);
  assert.deepEqual(events.slice(0, 2).sort(), ['a request', 'b request']);
  assert.deepEqual(events.slice(2), ['a error 9003', 'b response']);
});

test('the final subscriber releases the callback and aborts network retry backoff', async () => {
  const env = makeEnv();
  const abort = new AbortController();
  const a = env.api.status({ signal: abort.signal, retries: 1 });
  const b = env.api.status({ signal: abort.signal, retries: 1 });
  const script = await pending(env);
  const callback = parseQuery(script.src).get('callback')!;
  abort.abort();
  await Promise.all([assert.rejects(a, (err: any) => err.code === 9003), assert.rejects(b, (err: any) => err.code === 9003)]);
  assert.equal(env.scripts.length, 0);
  assert.equal(env.sandbox[callback], undefined);

  const again = new AbortController();
  const retry = env.api.status({ signal: again.signal, retries: 2 });
  (await pending(env)).onerror?.();
  await Promise.resolve();
  await Promise.resolve();
  again.abort();
  await assert.rejects(retry, (err: any) => err.code === 9003);
  await sleep(320);
  assert.equal(env.scripts.length, 0, 'do not send a scheduled retry after cancellation');
  assert.equal(env.removed.length, 2);
});

test('soft and strict business errors are independent over one JSONP request', async () => {
  const env = makeEnv();
  const hooks: string[] = [];
  const soft = env.api.song({ id: 'offline' }, { throwOnError: false, onResponse: (v: any) => hooks.push('response ' + v.code) });
  const strict = env.api.song({ id: 'offline' }, { onError: (e: any) => hooks.push('error ' + e.code) });
  await pending(env);
  const denied = { code: 3002, message: 'unavailable', data: null, cost: 3 };
  respond(env, denied);
  assert.equal(await soft, denied);
  await assert.rejects(strict, (err: any) => err.code === 3002 && err.envelope === denied);
  assert.deepEqual(hooks, ['response 3002', 'error 3002']);
});

test('different timeouts or retry policies do not inherit each other', async () => {
  const env = makeEnv();
  const one = env.api.status({ timeout: 500, retries: 0 });
  const two = env.api.status({ timeout: 650, retries: 1 });
  const scripts = await pendingScripts(env, 2);
  respond(env, ok({ id: 1 }), scripts[0]);
  respond(env, ok({ id: 2 }), scripts[1]);
  assert.deepEqual([(await one).data.id, (await two).data.id], [1, 2]);
});

test('baseUrl, origin and escaped query values cannot collide in cache or in-flight requests', async () => {
  const env = makeEnv();
  const a1 = env.api.status({ baseUrl: 'https://first.test/api/', origin: 'a' });
  const a2 = env.api.status({ baseUrl: 'https://second.test/api', origin: 'a' });
  const a3 = env.api.status({ baseUrl: 'https://first.test/api', origin: 'b' });
  const scripts = await pendingScripts(env, 3);
  assert.deepEqual(scripts.map((s) => [new URL(s.src).host, parseQuery(s.src).get('origin')]),
    [['first.test', 'a'], ['second.test', 'a'], ['first.test', 'b']]);
  scripts.forEach((s, k) => respond(env, ok({ k }), s));
  await Promise.all([a1, a2, a3]);
  env.api.configure({ baseUrl: 'https://second.test/api', origin: 'a' });
  assert.equal((await env.api.status()).data.k, 1);
  env.api.configure({ baseUrl: 'https://first.test/api/', origin: 'b' });
  assert.equal((await env.api.status()).data.k, 2);

  const encoded = env.api.request('/v1/status', { a: 'x&b=y' });
  const split = env.api.request('/v1/status', { a: 'x', b: 'y' });
  const different = await pendingScripts(env, 2);
  different.forEach((s, k) => respond(env, ok({ k }), s));
  assert.deepEqual([(await encoded).data.k, (await split).data.k], [0, 1]);
});

test('noCache bypasses hits, writes and concurrent coalescing; an explicit _ also bypasses', async () => {
  const env = makeEnv();
  const warm = env.api.status();
  await pending(env);
  respond(env, ok({ version: 'warm' }));
  await warm;

  const fresh = env.api.status({ noCache: true });
  const other = env.api.status({ noCache: true });
  const raw = env.api.request('/v1/status', { _: '123' });
  const scripts = await pendingScripts(env, 3);
  assert.ok(scripts.every((script) => /^\d+$/.test(parseQuery(script.src).get('_') ?? '')));
  scripts.forEach((script, k) => respond(env, ok({ k }), script));
  await Promise.all([fresh, other, raw]);
  assert.equal((await env.api.status()).data.version, 'warm');

  env.api.clearCache();
  const miss = env.api.status({ noCache: true });
  await pending(env);
  respond(env, ok({ version: 'skip' }));
  await miss;
  const normal = env.api.status();
  await pending(env);
  respond(env, ok({ version: 'normal' }));
  assert.equal((await normal).data.version, 'normal');
});

test('clearCache does not allow a pending old response to refill it', async () => {
  const env = makeEnv();
  const old = env.api.status();
  await pending(env);
  env.api.clearCache();
  respond(env, ok({ v: 'old' }));
  await old;
  const next = env.api.status();
  await pending(env);
  respond(env, ok({ v: 'next' }));
  assert.equal((await next).data.v, 'next');
});

test('link requests do not keep URLs even with a configured TTL; playback can reuse audio', async () => {
  const env = makeEnv();
  env.api.configure({ cacheTtl: 120000 });
  const a = env.api.songUrl({ source: 'netease', id: 'fake' });
  await pending(env);
  respond(env, ok({ url: 'https://offline.test/old' }));
  await a;

  const audio = { src: '', volume: 1, play: () => { throw new Error('simulated autoplay refusal'); } };
  const b = env.api.play({ source: 'netease', id: 'fake' }, { audio, volume: .4 });
  await pending(env);
  respond(env, ok({ url: 'https://offline.test/fresh' }));
  assert.equal(await b, audio);
  assert.equal(audio.volume, .4);
  assert.equal(audio.src, 'https://offline.test/fresh');

  const c = env.api.request('/v1/song/url', { source: 'netease', id: 'fake' });
  await pending(env);
  respond(env, ok({ url: 'https://offline.test/new' }));
  assert.equal((await c).data.url, 'https://offline.test/new');
});

test('partial search results never become the complete-response cache', async () => {
  const env = makeEnv();
  const partial = env.api.search('recover');
  await pending(env);
  respond(env, ok({ failed: ['kugou'], list: [{ name: 'one' }] }));
  assert.equal((await partial).data.failed[0], 'kugou');

  const complete = env.api.search('recover');
  await pending(env);
  respond(env, ok({ failed: [], list: [{ name: 'one' }, { name: 'two' }] }));
  assert.equal((await complete).data.list.length, 2);
  assert.equal((await env.api.search('recover')).data.list.length, 2);
  assert.equal(env.scripts.length, 0);
});

test('an expired hash has one same-directory fallback shared by callers', async () => {
  const env = makeEnv({
    src: 'https://cdn.test/embed/sdk.js?old=/other/',
    attrs: { 'base-url': 'https://data.test/v' },
    moduleFault(_, __, build) { return build ? 'error' : undefined; },
  });
  const first = env.api.status();
  const second = env.api.status();
  const script = await pending(env);
  assert.match(script.src, /^https:\/\/data\.test\/v\/v1\/status\?/);
  assert.deepEqual(env.assets.map(({ script: asset }) => asset.src), [
    'https://cdn.test/embed/sdk/' + fixtureBuild + '/transport.js',
    'https://cdn.test/embed/sdk/transport.js',
  ]);
  respond(env, ok({ fine: true }));
  assert.equal((await first).data.fine, true);
  assert.equal((await second).data.fine, true);
  env.api.clearCache();
  const after = env.api.status();
  await pending(env);
  assert.equal(env.assets.length, 2, 'the compatible module is already present');
  respond(env, ok({ fine: true }));
  await after;
});

test('fallback still rejects the wrong module name or ABI and leaves it retryable', async () => {
  for (const wrong of ['wrong-name', 'wrong-abi', 'bad-shape'] as const) {
    const env = makeEnv({
      moduleFault(_name, attempt, build) { return build ? 'error' : attempt === 2 ? wrong : undefined; },
    });
    await assert.rejects(env.api.status(), (err: any) => err.code === 9002 && err.module === 'transport');
    assert.equal(env.assets.length, 2, 'no further compatibility attempts after invalid registration');
    assert.equal(env.scripts.length, 0);
    const next = env.api.status();
    await pending(env);
    respond(env, ok({ recovered: true }));
    assert.equal((await next).data.recovered, true);
    assert.equal(env.assets.length, 4);
  }
});

test('invalid loaded hash is not mistaken for a retired hash; bare SDK uses only the fixed route', async () => {
  const env = makeEnv({ moduleFault: () => 'wrong-abi' });
  await assert.rejects(env.api.status(), (err: any) => err.code === 9002);
  assert.deepEqual(env.assets.map(({ script }) => new URL(script.src).pathname), ['/sdk/' + fixtureBuild + '/transport.js']);

  const bare = makeEnv({ build: '__SDK_BUILD__', moduleFault: () => 'error' });
  await assert.rejects(bare.api.status(), (err: any) => err.code === 9002);
  assert.deepEqual(bare.assets.map(({ script }) => new URL(script.src).pathname), ['/sdk/transport.js']);
});
