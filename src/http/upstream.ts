// 上游请求层：域名白名单、超时、重试、gzip/br 解压、JSONP 剥壳。

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';
import { budget, timeoutError, withDeadline } from './budget.ts';
import { AppError, Code } from '../core/error.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const HOSTS = new Set<string>([
  'music.163.com',
  'c.y.qq.com',
  'u.y.qq.com',
  'y.qq.com',
  'music.91q.com',
  'api-qianqian.taihe.com',
  'static-qianqian.taihe.com',
  'audio04.dmhmusic.com',
  'img01.dmhmusic.com',
  'songsearch.kugou.com',
  'm.kugou.com',
  'wwwapi.kugou.com',
  'mobilecdn.kugou.com',
  'krcs.kugou.com',
  'lyrics.kugou.com',
  'sharefs.kugou.com',
  'y.gtimg.cn',
]);

export interface RequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  allowHttp?: boolean;
}

interface RawResponse {
  status: number;
  body: Buffer;
  encoding?: string;
  retryAfter?: string;
}

const MAX_WIRE_BYTES = 4 * 1024 * 1024;
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const decompress = {
  br: promisify(brotliDecompress),
  gzip: promisify(gunzip),
  deflate: promisify(inflate),
} as const;

function assertTarget(target: URL, allowHttp: boolean): void {
  const okProtocol = target.protocol === 'https:' || (allowHttp && target.protocol === 'http:');
  if (!okProtocol) throw new AppError(Code.upstream, 'protocol not allowed');
  if (!HOSTS.has(target.hostname) || target.username || target.password || target.port) {
    throw new AppError(Code.upstream, 'host not allowed');
  }
}

function once(target: URL, opts: RequestOptions, signal: AbortSignal): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const headers: Record<string, string> = {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate',
      ...(opts.headers ?? {}),
    };
    if (opts.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(opts.body));
    const req = lib(target, { method: opts.method ?? 'GET', headers, signal }, res => {
      const status = res.statusCode ?? 0;
      res.on('error', reject);
      if (status < 200 || status >= 300) {
        resolve({ status, body: Buffer.alloc(0), retryAfter: res.headers['retry-after'] });
        res.destroy();
        return;
      }
      const overflow = () => {
        reject(new AppError(Code.upstream, 'upstream response too large'));
        res.destroy();
      };
      if (Number(res.headers['content-length']) > MAX_WIRE_BYTES) {
        overflow();
        return;
      }
      const chunks: Buffer[] = [];
      let received = 0;
      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_WIRE_BYTES) overflow();
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status, body: Buffer.concat(chunks, received), encoding: res.headers['content-encoding'] }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

async function decodeBody(raw: RawResponse): Promise<Buffer> {
  const encoding = raw.encoding?.trim().toLowerCase();
  if (!encoding || encoding === 'identity') return raw.body;
  const decode = encoding === 'br' || encoding === 'gzip' || encoding === 'deflate' ? decompress[encoding] : undefined;
  if (decode === undefined) throw new AppError(Code.upstreamParse, 'unsupported upstream encoding');
  try {
    return await decode(raw.body, { maxOutputLength: MAX_DECODED_BYTES });
  } catch {
    throw new AppError(Code.upstreamParse, 'upstream decompression failed');
  }
}

function retryDelay(header: string | undefined, attempt: number): number {
  const regular = 200 * (attempt + 1);
  if (!header) return regular;
  const seconds = Number(header);
  const instructed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(instructed) ? Math.max(regular, instructed) : regular;
}
export function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') throw new AppError(Code.upstreamParse, 'empty upstream body');
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('(');
    const end = trimmed.lastIndexOf(')');
    if (start > 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start + 1, end));
      } catch {
        throw new AppError(Code.upstreamParse, 'upstream jsonp parse failed');
      }
    }
    throw new AppError(Code.upstreamParse, 'upstream json parse failed');
  }
}

export async function requestText(url: string, opts: RequestOptions = {}, send: typeof once = once): Promise<string> {
  const target = new URL(url);
  assertTarget(target, opts.allowHttp === true);
  // POST 默认不重试；确认幂等的调用方可显式指定。
  const retries = Math.min(2, Math.max(0, Math.trunc(opts.retries ?? (opts.method === 'POST' ? 0 : 1))));
  const parent = budget();
  const timeoutMs = opts.timeoutMs ?? (parent ? Math.max(1, parent.deadline - performance.now()) : 6000);
  return withDeadline(timeoutMs, async () => {
    const active = budget()!;
    let lastError = new AppError(Code.upstream, 'upstream failed');
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (active.signal.aborted) throw timeoutError();
      let delay = retryDelay(undefined, attempt);
      let raw: RawResponse | undefined;
      try {
        raw = await send(target, opts, active.signal);
      } catch (error) {
        if (active.signal.aborted) throw timeoutError();
        if (error instanceof AppError) throw error;
        lastError = new AppError(Code.upstream, 'upstream connection failed');
      }
      if (raw) {
        if (raw.status >= 200 && raw.status < 300) {
          if (raw.body.length > MAX_WIRE_BYTES) throw new AppError(Code.upstream, 'upstream response too large');
          return (await decodeBody(raw)).toString('utf8');
        }
        lastError = new AppError(Code.upstream, 'upstream status ' + raw.status);
        if (raw.status !== 429 && raw.status !== 500 && raw.status !== 502 && raw.status !== 503 && raw.status !== 504) {
          throw lastError;
        }
        delay = retryDelay(raw.retryAfter, attempt);
      }
      if (attempt >= retries || delay >= active.deadline - performance.now()) break;
      try {
        await sleep(delay, undefined, { signal: active.signal });
      } catch {
        throw timeoutError();
      }
    }
    throw lastError;
  });
}

export async function requestJson<T = unknown>(url: string, opts: RequestOptions = {}): Promise<T> {
  const text = await requestText(url, opts);
  return parseJsonText(text) as T;
}
