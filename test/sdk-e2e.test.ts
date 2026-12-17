// 真正的 /sdk.js、分片和 JSONP 都经本地 HTTP；测试不访问音乐上游。
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { loadConfig, VERSION } from '../src/config.ts';
import { createApp } from '../src/server.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 sdk-e2e';

interface Running {
  base: string;
  close: () => Promise<void>;
}

async function startServer(): Promise<Running> {
  const config = loadConfig({ PORT: '0', HOST: '127.0.0.1', LOG_LEVEL: 'error' });
  const server = createApp(config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    base: 'http://127.0.0.1:' + address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Browser {
  api: any;
  requests: URL[];
}

async function browser(baseUrl: string): Promise<Browser> {
  const entry = new URL('/sdk.js', baseUrl);
  const headers = { 'user-agent': UA, 'sec-fetch-mode': 'no-cors' };
  const initial = await fetch(entry, { headers });
  assert.equal(initial.status, 200);
  assert.match(initial.headers.get('content-type') ?? '', /javascript/);
  assert.equal(initial.headers.get('access-control-allow-origin'), null);
  const requests: URL[] = [];
  const sandbox: Record<string, any> = {
    console, setTimeout, clearTimeout, URL,
    location: { hostname: 'embed.example', origin: 'https://embed.example' },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;

  const parent = {
    appendChild(child: any): void {
      const url = new URL(child.src, entry);
      assert.equal(url.origin, entry.origin, 'entire suite uses only the local fixture server');
      assert.equal(child.crossOrigin, undefined, 'classic cross-origin scripts must not opt into CORS');
      requests.push(url);
      child.parentNode = parent;
      setTimeout(() => {
        fetch(url, { headers })
          .then(async (res) => {
            if (!res.ok && !url.searchParams.has('callback')) throw new Error('chunk request failed: ' + res.status);
            assert.equal(res.headers.get('access-control-allow-origin'), null);
            const body = await res.text();
            const old = sandbox.document.currentScript;
            try {
              sandbox.document.currentScript = child;
              vm.runInContext(body, sandbox, { filename: url.pathname });
            } finally {
              sandbox.document.currentScript = old;
            }
            child.onload?.();
          })
          .catch(() => child.onerror?.());
      }, 0);
    },
    removeChild(child: any): void {
      child.parentNode = null;
    },
  };

  sandbox.document = {
    currentScript: { src: entry.href, getAttribute: () => null, dataset: {} },
    head: parent,
    body: null,
    documentElement: parent,
    getElementsByTagName: () => [],
    createElement: () => ({ src: '', async: false, onload: null, onerror: null, parentNode: null }),
  };

  vm.createContext(sandbox);
  vm.runInContext(await initial.text(), sandbox, { filename: entry.pathname });
  return { api: sandbox.MusicApi, requests };
}

test('served SDK bootstraps without another request; status loads transport only', async () => {
  const app = await startServer();
  try {
    const { api, requests } = await browser(app.base);
    assert.equal(api.options.baseUrl, app.base);
    assert.equal(api.options.origin, 'embed.example');
    assert.equal(api.version, VERSION);
    assert.equal(requests.length, 0);

    const res = await api.status();
    assert.equal(res.code, 0);
    assert.equal(res.data.version, VERSION);
    assert.equal(res.data.notice.length > 0, true);
    assert.deepEqual(requests.map((u) => u.pathname), ['/sdk/transport.js', '/v1/status']);
    assert.match(requests[0].searchParams.get('v') ?? '', /^[a-f0-9]{8,}$/);
    assert.ok(requests[1].searchParams.has('callback'));
    assert.equal(requests[1].searchParams.get('origin'), 'embed.example');

    const cached = await api.status();
    assert.equal(cached.code, 0);
    assert.equal(requests.length, 2);

    await assert.rejects(api.song({ source: 'bad', id: '1' }), (err: any) => err.code === 1002 && err.source === undefined);
    const soft = await api.song({ source: 'bad', id: '1' }, { throwOnError: false });
    assert.equal(soft.code, 1002);
    assert.deepEqual(requests.slice(2).map((u) => u.pathname), ['/sdk/catalog.js', '/v1/song', '/v1/song']);
    assert.equal(requests[2].search, requests[0].search);
  } finally {
    await app.close();
  }
});

test('search and playback independently load their files via JSONP, without hitting a provider', async () => {
  const app = await startServer();
  try {
    const { api, requests } = await browser(app.base);
    const invalid = { throwOnError: false };
    const search = await api.search({ q: 'offline', source: 'bad' }, invalid);
    assert.equal(search.code, 1002);
    const url = await api.songUrl({ source: 'bad', id: '1' }, invalid);
    assert.equal(url.code, 1002);
    assert.equal(requests.some(({ pathname }) => pathname === '/sdk/catalog.js'), false);
    assert.deepEqual(requests.map((u) => u.pathname).sort(), [
      '/sdk/playback.js', '/sdk/search.js', '/sdk/transport.js', '/v1/search', '/v1/song/url',
    ]);
    const versions = requests.filter(({ pathname }) => pathname.startsWith('/sdk/')).map((u) => u.search);
    assert.equal(new Set(versions).size, 1);
    assert.ok(versions[0].length > 3);
  } finally {
    await app.close();
  }
});

test('the raw entry still surfaces server-side param errors without network upstream', async () => {
  const app = await startServer();
  try {
    const { api, requests } = await browser(app.base);
    await assert.rejects(api.request('/v1/playlist', { source: 'netease', id: '1', page: 0 }), (err: any) => err.code === 1001);
    assert.deepEqual(requests.map((u) => u.pathname), ['/sdk/transport.js', '/v1/playlist']);
  } finally {
    await app.close();
  }
});
