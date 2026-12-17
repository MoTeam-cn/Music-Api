import { readFileSync } from 'node:fs';
import { VERSION } from '../config.ts';
import type { RawResponse } from '../http/respond.ts';
import { digest, staticResponse } from '../http/static.ts';

const entryUrl = new URL('./music-sdk.js', import.meta.url);
const typesUrl = new URL('./music-sdk.d.ts', import.meta.url);
const js = 'text/javascript; charset=utf-8';
const immutable = 'public, max-age=31536000, immutable';
const validate = 'public, no-cache, must-revalidate';
const versioned = (code: string) => code.replaceAll('__VERSION__', VERSION);
const chunks = ['transport', 'search', 'catalog', 'playback'].map((name) => {
  const url = new URL('./client/' + name + '.js', import.meta.url);
  return { name, url, code: versioned(readFileSync(url, 'utf8')) };
});
const build = digest(JSON.stringify(chunks.map(({ name, code }) => [name, code])));
const entry = versioned(readFileSync(entryUrl, 'utf8')).replaceAll('__SDK_BUILD__', build);

function revalidate(raw: RawResponse): RawResponse {
  // 固定路径只用内容 ETag 验证，避免构建时间相同却误回 304。
  return { ...raw, cacheControl: validate, lastModified: undefined };
}

export const sdkEntry = revalidate(staticResponse(entry, js, validate, [entryUrl]));
export const sdkTypes = revalidate(staticResponse(
  versioned(readFileSync(typesUrl, 'utf8')), 'text/plain; charset=utf-8', validate, [typesUrl],
));
export const sdkModules = chunks.flatMap(({ name, url, code }) => {
  const raw = staticResponse(code, js, immutable, [url]);
  return [
    { path: '/sdk/' + build + '/' + name + '.js', raw },
    { path: '/sdk/' + name + '.js', raw: revalidate(raw) },
  ];
});
