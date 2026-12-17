// 跑真正的经典脚本；只有 DOM 插入和 JSONP 回包在测试里替身。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/sdk/music-sdk.js', import.meta.url), 'utf8');
export const fixtureBuild = '123456789abcdef0';
const names = ['transport', 'search', 'catalog', 'playback'] as const;
export type ModuleName = typeof names[number];
const modules = new Map(names.map((name) => [name, readFileSync(new URL('../src/sdk/client/' + name + '.js', import.meta.url), 'utf8')]));

export interface FakeScript {
  tagName: string;
  src: string;
  async: boolean;
  nonce?: string;
  referrerPolicy?: string;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  parentNode: FakeParent | null;
}

interface FakeParent {
  appendChild(child: FakeScript): void;
  removeChild(child: FakeScript): void;
}

export interface Env {
  sandbox: Record<string, any>;
  scripts: FakeScript[];
  removed: FakeScript[];
  assets: Array<{ name: ModuleName; script: FakeScript }>;
  api: any;
}

interface EnvOptions {
  src?: string;
  attrs?: Record<string, string>;
  hostname?: string;
  withCurrentScript?: boolean;
  extraScripts?: Array<{ src: string }>;
  legacyBase?: string;
  nonce?: string;
  build?: string;
  moduleFault?: (name: ModuleName, attempt: number, build: string | undefined) => 'error' | 'empty' | 'wrong-name' | 'wrong-abi' | 'bad-shape' | undefined;
}

export function makeEnv(options: EnvOptions = {}): Env {
  const scripts: FakeScript[] = [];
  const removed: FakeScript[] = [];
  const assets: Env['assets'] = [];
  const attrs = options.attrs ?? {};
  const currentScript = {
    src: options.src ?? 'https://api.test/sdk.js',
    getAttribute(name: string): string | null {
      return attrs[name.replace(/^data-/, '')] ?? null;
    },
    nonce: options.nonce,
    dataset: {},
  };

  const sandbox: Record<string, any> = {
    console, setTimeout, clearTimeout, URL,
    __MUSIC_API_BASE__: options.legacyBase,
    location: { hostname: options.hostname ?? 'example.com', origin: 'https://example.com' },
  };
  const parent: FakeParent = {
    appendChild(child): void {
      child.parentNode = parent;
      const url = new URL(child.src, sandbox.location.origin);
      const asset = /\/sdk\/(?:([a-f0-9]{16})\/)?(transport|search|catalog|playback)\.js$/.exec(url.pathname);
      if (!asset) {
        scripts.push(child);
        return;
      }
      const build = asset[1];
      const name = asset[2] as ModuleName;
      assets.push({ name, script: child });
      const attempt = assets.filter((item) => item.name === name).length;
      queueMicrotask(() => {
        const fault = options.moduleFault?.(name, attempt, build);
        if (fault === 'error') { child.onerror?.(); return; }
        if (fault !== 'empty') {
          const previous = sandbox.document.currentScript;
          sandbox.document.currentScript = child;
          const registration = fault === 'wrong-abi' ? '__musicApiInstall_v2__' : '__musicApiInstall_v1__';
          const payload = fault === 'wrong-name' || fault === 'wrong-abi' || fault === 'bad-shape'
            ? 'if (document.currentScript.' + registration + ') document.currentScript.' + registration + '(' +
              JSON.stringify(fault === 'wrong-name' ? 'other' : name) + ', function () { return {}; });'
            : modules.get(name)!;
          try { vm.runInContext(payload, sandbox, { filename: name + '.js' }); }
          finally { sandbox.document.currentScript = previous; }
        }
        child.onload?.();
      });
    },
    removeChild(child): void {
      const at = scripts.indexOf(child);
      if (at >= 0) {
        scripts.splice(at, 1);
        removed.push(child);
      }
      child.parentNode = null;
    },
  };

  sandbox.document = {
    currentScript: options.withCurrentScript === false ? null : currentScript,
    head: parent,
    body: null,
    documentElement: parent,
    getElementsByTagName: () => options.extraScripts ?? (options.withCurrentScript === false ? [] : [currentScript]),
    createElement: (tagName: string): FakeScript => ({ tagName, src: '', async: false, onload: null, onerror: null, parentNode: null }),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  const boot = source.replace('__SDK_BUILD__', options.build ?? fixtureBuild);
  vm.runInContext(boot, sandbox, { filename: 'music-sdk.js' });
  return { sandbox, scripts, removed, assets, api: sandbox.MusicApi };
}

export function parseQuery(src: string): URLSearchParams {
  return new URL(src, 'https://api.test').searchParams;
}

async function drainScripts(env: Env, count: number): Promise<void> {
  for (let i = 0; i < 40 && env.scripts.length < count; i++) await Promise.resolve();
  assert.equal(env.scripts.length, count, 'pending JSONP requests');
}

export async function pending(env: Env): Promise<FakeScript> {
  await drainScripts(env, 1);
  return env.scripts[0];
}

export async function pendingScripts(env: Env, count: number): Promise<FakeScript[]> {
  await drainScripts(env, count);
  return env.scripts.slice();
}

export function respond(env: Env, envelope: unknown, script = env.scripts[env.scripts.length - 1]): string {
  assert.ok(script !== undefined, 'expected a pending JSONP script');
  const name = parseQuery(script.src).get('callback');
  assert.ok(name, 'callback param missing');
  const fn = env.sandbox[name];
  assert.equal(typeof fn, 'function', 'callback should be installed on window');
  fn(envelope);
  script.onload?.();
  return name;
}

export function ok<T>(data: T, source?: string): Record<string, unknown> {
  return source === undefined
    ? { code: 0, message: 'ok', data, cost: 1 }
    : { code: 0, message: 'ok', data, cost: 1, source };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
