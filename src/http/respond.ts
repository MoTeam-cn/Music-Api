// 统一响应：默认 JSON，带 callback 时转 JSONP（恒 200）。不输出任何 CORS 头。
// 支持 gzip、HEAD、静态资源 ETag/Last-Modified 与 304。

import type { ServerResponse } from 'node:http';
import { gzip } from 'node:zlib';
import { Code, httpStatusOf } from '../core/error.ts';

export interface Envelope {
  code: number;
  message: string;
  data: unknown;
  source?: string;
  cost: number;
}

const CALLBACK_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*){0,3}$/;

export function isCallbackName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && CALLBACK_RE.test(name);
}

export interface Rendered {
  status: number;
  contentType: string;
  body: string;
}

export function render(envelope: Envelope, callback?: string): Rendered {
  if (callback !== undefined) {
    if (!isCallbackName(callback)) {
      const fallback: Envelope = { code: Code.param, message: 'invalid callback', data: null, cost: envelope.cost };
      return { status: 400, contentType: 'application/json; charset=utf-8', body: JSON.stringify(fallback) };
    }
    const body = '/**/typeof ' + callback + " === 'function' && " + callback + '(' + JSON.stringify(envelope) + ');';
    return { status: 200, contentType: 'application/javascript; charset=utf-8', body };
  }
  return { status: httpStatusOf(envelope.code), contentType: 'application/json; charset=utf-8', body: JSON.stringify(envelope) };
}

export interface SendOptions {
  cacheControl?: string;
  cacheState?: string;
  head?: boolean;
  acceptEncoding?: string;
}

export interface RawResponse {
  contentType: string;
  body: string;
  bytes?: Buffer;
  gzipBody?: Buffer;
  gzipEtag?: string;
  cacheControl?: string;
  etag?: string;
  lastModified?: Date;
}

export interface RawOptions {
  head?: boolean;
  acceptEncoding?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
}

export const GZIP_MIN_BYTES = 1024;

function wantsGzip(header: string | undefined): boolean {
  let exact: number | undefined;
  let wildcard = 0;
  for (const entry of (header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = entry.trim().split(';');
    const quality = params.map((part) => part.trim()).find((part) => part.startsWith('q='));
    const q = quality === undefined ? 1 : Number(quality.slice(2));
    const weight = Number.isFinite(q) && q >= 0 && q <= 1 ? q : 0;
    if (name.trim() === 'gzip' || name.trim() === 'x-gzip') exact = Math.max(exact ?? 0, weight);
    if (name.trim() === '*') wildcard = Math.max(wildcard, weight);
  }
  return (exact ?? wildcard) > 0;
}

function matchesTag(header: string, etag: string | undefined): boolean {
  if (header.trim() === '*') return true;
  return etag !== undefined && header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

function writeBody(res: ServerResponse, status: number, headers: Record<string, string>, body: Buffer, head?: boolean): void {
  if (res.destroyed || res.writableEnded) return;
  headers['Content-Length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(head ? undefined : body);
}

export function sendRaw(res: ServerResponse, raw: RawResponse, opts: RawOptions = {}): void {
  const compressed = wantsGzip(opts.acceptEncoding) ? raw.gzipBody : undefined;
  const etag = compressed ? raw.gzipEtag : raw.etag;
  const headers: Record<string, string> = {
    'Content-Type': raw.contentType,
    'Cache-Control': raw.cacheControl ?? 'public, max-age=300',
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
  };
  if (etag !== undefined) headers.ETag = etag;
  if (raw.lastModified !== undefined) headers['Last-Modified'] = raw.lastModified.toUTCString();
  const since = opts.ifModifiedSince === undefined ? NaN : Date.parse(opts.ifModifiedSince);
  const notModified = opts.ifNoneMatch !== undefined
    ? matchesTag(opts.ifNoneMatch, etag)
    : raw.lastModified !== undefined && Number.isFinite(since) && raw.lastModified.getTime() <= since + 999;
  if (notModified) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (compressed) headers['Content-Encoding'] = 'gzip';
  writeBody(res, 200, headers, compressed ?? raw.bytes ?? Buffer.from(raw.body), opts.head);
}

export function send(res: ServerResponse, envelope: Envelope, callback?: string, opts: SendOptions = {}): void {
  const out = render(envelope, callback);
  const body = Buffer.from(out.body);
  const headers: Record<string, string> = {
    'Content-Type': out.contentType,
    'Cache-Control': opts.cacheControl ?? 'no-store',
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
  };
  if (opts.cacheState !== undefined) headers['X-Cache'] = opts.cacheState;
  if (body.length < GZIP_MIN_BYTES || !wantsGzip(opts.acceptEncoding)) {
    writeBody(res, out.status, headers, body, opts.head);
    return;
  }
  // 动态响应在 zlib 线程池压缩，不挡住同一进程的其他请求。
  gzip(body, { level: 4 }, (error, result) => {
    const compressed = !error && result.length < body.length ? result : undefined;
    if (compressed) headers['Content-Encoding'] = 'gzip';
    writeBody(res, out.status, headers, compressed ?? body, opts.head);
  });
}
