import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { once } from 'node:events';
import test from 'node:test';
import { send, sendRaw } from '../src/http/respond.ts';
import { staticResponse } from '../src/http/static.ts';

test('static variants and dynamic gzip preserve HEAD and conditional request semantics', async () => {
  const body = 'music-api '.repeat(600);
  const asset = staticResponse(body, 'text/plain', 'public, max-age=60', [new URL(import.meta.url)]);
  const server = createServer((req, res) => {
    const head = req.method === 'HEAD';
    const acceptEncoding = req.headers['accept-encoding'];
    if (req.url === '/static') {
      sendRaw(res, asset, {
        head, acceptEncoding, ifNoneMatch: req.headers['if-none-match'],
        ifModifiedSince: req.headers['if-modified-since'],
      });
    } else {
      send(res, { code: 0, message: 'ok', cost: 0, data: body }, undefined, { head, acceptEncoding });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const port = address.port;
  function get(path: string, headers: Record<string, string>, method = 'GET') {
    return new Promise<{ status?: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        const buffers: Buffer[] = [];
        res.on('data', (chunk: Buffer) => buffers.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(buffers) }));
      });
      req.on('error', reject);
      req.end();
    });
  }
  try {
    const plain = await get('/static', { 'accept-encoding': 'gzip;q=0, *;q=1' });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), body);
    const compressed = await get('/static', { 'accept-encoding': 'gzip' });
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.notEqual(compressed.headers.etag, plain.headers.etag);
    assert.equal(gunzipSync(compressed.body).toString(), body);
    const head = await get('/static', { 'accept-encoding': 'gzip' }, 'HEAD');
    assert.equal(head.headers['content-length'], compressed.headers['content-length']);
    assert.equal(head.body.length, 0);
    const conditional = await get('/static', {
      'accept-encoding': 'gzip', 'if-none-match': '"other", W/' + compressed.headers.etag,
    });
    assert.equal(conditional.status, 304);
    const tagWins = await get('/static', {
      'if-none-match': '"other"', 'if-modified-since': 'Wed, 01 Jan 2042 00:00:00 GMT',
    });
    assert.equal(tagWins.status, 200);
    const envelope = await get('/dynamic', { 'accept-encoding': 'gzip' });
    assert.equal(envelope.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(gunzipSync(envelope.body).toString()).data, body);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});
