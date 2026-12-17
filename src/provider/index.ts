import { Code, fail, isAppError } from '../core/error.ts';
import type { Source } from '../core/model.ts';
import { SOURCES } from '../core/model.ts';
import { budget } from '../http/budget.ts';
import { Semaphore } from '../http/limit.ts';
import baidu from './baidu.ts';
import kugou from './kugou.ts';
import netease from './netease.ts';
import tencent from './tencent.ts';
import type { Capability, Provider } from './types.ts';

const PROVIDERS: Record<Source, Provider> = { netease, tencent, kugou, baidu };

export function createProviderRegistry(
  disabled: readonly string[],
  providers: Record<Source, Provider> = PROVIDERS,
  concurrency = 4,
  queueMax = 24,
  observe?: (fields: { source: Source; operation: string; code: number; ms: number }) => void,
) {
  const disabledSet = new Set(disabled);
  const wrapped = new Map<Source, Provider>();
  for (const source of SOURCES) {
    if (disabledSet.has(source)) continue;
    const provider = providers[source];
    const gate = new Semaphore(concurrency, queueMax);
    wrapped.set(source, new Proxy(provider, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          const started = observe ? performance.now() : 0;
          let release: (() => void) | undefined;
          let code: number = Code.ok;
          try {
            release = await gate.acquire(1000, budget()?.signal);
            return await Reflect.apply(value, target, args);
          } catch (error) {
            if (release === undefined) {
              code = budget()?.signal.aborted ? Code.upstreamTimeout : Code.upstream;
              fail(code, code === Code.upstreamTimeout ? 'upstream timeout' : 'upstream busy: ' + source);
            }
            code = isAppError(error) ? error.code : Code.internal;
            throw error;
          } finally {
            release?.();
            observe?.({ source, operation: String(key), code, ms: Math.round(performance.now() - started) });
          }
        };
      },
    }));
  }
  return {
    get(source: Source): Provider {
      const provider = wrapped.get(source);
      if (!provider) fail(Code.capability, 'source disabled: ' + source);
      return provider;
    },
    list(): Provider[] {
      return [...wrapped.values()];
    },
    capabilityMatrix(): Record<string, Record<Capability, boolean>> {
      return Object.fromEntries(SOURCES.map(source => [source, { ...providers[source].capability }]));
    },
  };
}

// 仅供显式执行的 CLI 探针；HTTP 路由统一使用 registry。
export function listProviders(): Provider[] {
  return SOURCES.map(source => PROVIDERS[source]);
}

export type ProviderRegistry = ReturnType<typeof createProviderRegistry>;
export type { Capability, Provider };
