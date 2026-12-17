import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { GZIP_MIN_BYTES } from './respond.ts';
import type { RawResponse } from './respond.ts';

export function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

export function staticResponse(
  body: string, contentType: string, cacheControl: string, sources: URL[],
): RawResponse {
  const bytes = Buffer.from(body);
  const zipped = bytes.length >= GZIP_MIN_BYTES ? gzipSync(bytes) : undefined;
  const gzipBody = zipped && zipped.length < bytes.length ? zipped : undefined;
  return {
    body,
    bytes,
    gzipBody,
    contentType,
    cacheControl,
    etag: '"' + digest(bytes) + '"',
    gzipEtag: gzipBody && '"' + digest(gzipBody) + '"',
    lastModified: new Date(Math.max(...sources.map((url) => statSync(url).mtimeMs))),
  };
}
