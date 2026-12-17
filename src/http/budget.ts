import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { AppError, Code } from '../core/error.ts';

interface Budget { signal: AbortSignal; deadline: number }
const scope = new AsyncLocalStorage<Budget>();

export function budget(): Budget | undefined {
  return scope.getStore();
}

export function timeoutError(): AppError {
  return new AppError(Code.upstreamTimeout, 'upstream timeout');
}

export function withDeadline<T>(timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  const parent = budget();
  if (parent?.signal.aborted) return Promise.reject(timeoutError());
  const deadline = Math.min(performance.now() + timeoutMs, parent?.deadline ?? Infinity);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError()), Math.max(0, Math.ceil(deadline - performance.now())));
  timer.unref();
  const timeout = controller.signal;
  const signal = parent ? AbortSignal.any([parent.signal, timeout]) : timeout;

  return scope.run({ signal, deadline }, () => new Promise<T>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(timeoutError()); };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw timeoutError();
      return operation();
    }).then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    });
  }));
}
