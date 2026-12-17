import { readFileSync } from 'node:fs';
import { VERSION } from '../config.ts';
import { digest, staticResponse } from '../http/static.ts';

const entryUrl = new URL('./music-sdk.js', import.meta.url);
const typesUrl = new URL('./music-sdk.d.ts', import.meta.url);
const js = 'text/javascript; charset=utf-8';
const cache = 'public, max-age=300, s-maxage=3600';
const chunks = ['transport', 'search', 'catalog', 'playback'].map((name) => {
  const url = new URL('./client/' + name + '.js', import.meta.url);
  return { name, url, code: readFileSync(url, 'utf8') };
});
const entry = readFileSync(entryUrl, 'utf8');
const build = digest(JSON.stringify([VERSION, entry, ...chunks.map(({ code }) => code)]));
const substitute = (code: string) => code.replaceAll('__VERSION__', VERSION).replaceAll('__SDK_BUILD__', build);

export const sdkEntry = staticResponse(substitute(entry), js, cache, [entryUrl, ...chunks.map(({ url }) => url)]);
export const sdkTypes = staticResponse(substitute(readFileSync(typesUrl, 'utf8')), 'text/plain; charset=utf-8', cache, [typesUrl]);
export const sdkModules = chunks.map(({ name, url, code }) => ({
  path: '/sdk/' + name + '.js',
  raw: staticResponse(substitute(code), js, cache, [url]),
}));
