import { Code, fail, isAppError } from '../core/error.ts';
import type { SearchPage, Song, Source } from '../core/model.ts';
import { withDeadline } from '../http/budget.ts';
import { intParam, optionalString, requiredString, sourceParam } from '../http/request.ts';
import type { RouteContext, RouteResult } from '../router.ts';

export async function searchRoute(ctx: RouteContext): Promise<RouteResult> {
  const q = requiredString(ctx.query, 'q', 80);
  const page = intParam(ctx.query, 'page', 1, 1, 50);
  const size = intParam(ctx.query, 'size', 20, 1, 50);
  const type = optionalString(ctx.query, 'type') ?? 'song';
  if (type !== 'song') fail(Code.capability, 'search type not implemented: ' + type);

  const source = sourceParam(ctx.query, true);
  if (source !== 'all') {
    const provider = ctx.providers.get(source);
    if (!provider.capability.search) fail(Code.capability, source + ' does not support search');
    return { data: await provider.search(q, page, size), source };
  }

  const targets = ctx.providers.list().filter(provider => provider.capability.search);
  if (targets.length === 0) fail(Code.capability, 'no search source enabled');
  // 留出汇总与发送响应的时间，超时的来源不阻塞其它有效结果。
  const providerBudget = Math.floor(ctx.config.timeoutMs * 0.8);
  const settled = await Promise.allSettled(targets.map(provider =>
    withDeadline(providerBudget, () => provider.search(q, page, size)),
  ));
  const list: Song[] = [];
  const failed: Source[] = [];
  let total = 0;
  for (const [index, result] of settled.entries()) {
    if (result.status === 'fulfilled') {
      list.push(...result.value.list);
      total += result.value.total;
    } else {
      failed.push(targets[index].source);
    }
  }
  if (failed.length === targets.length) {
    const timedOut = settled.every(result => result.status === 'rejected'
      && isAppError(result.reason) && result.reason.code === Code.upstreamTimeout);
    fail(timedOut ? Code.upstreamTimeout : Code.upstream, 'all search sources failed');
  }
  const data: SearchPage = { page, size, total, failed, list };
  return failed.length ? { data, ttlMs: 3000, staleMs: 0, partial: true } : { data };
}
