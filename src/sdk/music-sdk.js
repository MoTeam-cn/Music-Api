/* music-api browser SDK v__VERSION__. Load /sdk.js as a classic script. */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') module.exports = api;
  if (root) root.MusicApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  var VERSION = '__VERSION__';
  var BUILD = '__SDK_BUILD__';
  var INSTALL = '__musicApiInstall_v1__';
  var CODE = { ok: 0, timeout: 9001, network: 9002, aborted: 9003, param: 9004, env: 9005 };
  var files = { transport: 'transport.js', search: 'search.js', catalog: 'catalog.js', playback: 'playback.js' };
  var requiredFunctions = { transport: ['createClient'], search: ['search'], catalog: ['detail', 'playlist', 'rank'], playback: ['url', 'play'] };
  var chunks = Object.create(null);
  var doc = root && root.document;
  var entry = findEntry(doc);
  var fallback = root && root.location && root.location.origin;
  var entryBase = entry && entry.src ? directory(entry.src) : (fallback && fallback !== 'null' ? directory(fallback + '/') : '');
  var chunkBase = entryBase + '/sdk/';
  var hashedBase = /^[0-9a-f]{16}$/.test(BUILD) ? chunkBase + BUILD + '/' : chunkBase;

  function findEntry(document) {
    if (!document) return null;
    if (document.currentScript) return document.currentScript;
    var scripts = document.getElementsByTagName ? document.getElementsByTagName('script') : [];
    for (var i = scripts.length - 1; i >= 0; i -= 1) {
      if (/(?:^|\/)(?:music-)?sdk\.js(?:[?#]|$)/.test(scripts[i].src || '')) return scripts[i];
    }
    return null;
  }

  function directory(url) {
    return String(url).split(/[?#]/)[0].replace(/[^/]*$/, '').replace(/\/+$/, '');
  }

  function getAttr(script, name) {
    var value = script && typeof script.getAttribute === 'function' ? script.getAttribute('data-' + name) : null;
    if (value == null && script && script.dataset) {
      value = script.dataset[name.replace(/-([a-z])/g, function (_, ch) { return ch.toUpperCase(); })];
    }
    return value == null ? undefined : String(value).trim() || undefined;
  }

  function initialOptions() {
    var location = root && root.location;
    var hostname = location && location.hostname ? location.hostname.replace(/[^A-Za-z0-9._:/-]/g, '').slice(0, 64) : '';
    var cfg = {
      baseUrl: getAttr(entry, 'base-url') || getAttr(entry, 'base') ||
        (root && typeof root.__MUSIC_API_BASE__ === 'string' && root.__MUSIC_API_BASE__) || entryBase,
      origin: hostname || 'web', source: 'netease', quality: undefined,
      timeout: 15000, retries: 0, cache: true, cacheSize: 200, cacheTtl: undefined,
      throwOnError: true, noCache: false, debug: false, signal: undefined,
      onRequest: undefined, onResponse: undefined, onError: undefined
    };
    ['origin', 'source', 'quality', 'timeout', 'retries', 'cache', 'debug'].forEach(function (key) {
      var value = getAttr(entry, key);
      if (value === undefined) return;
      if (key === 'timeout' || key === 'retries') value = parseInt(value, 10);
      if (key === 'cache' || key === 'debug') value = !/^(0|false|off|no)$/i.test(value);
      cfg[key] = value;
    });
    cfg.baseUrl = normalizeBase(cfg.baseUrl);
    return cfg;
  }

  function normalizeBase(value) {
    return String(value || '').trim().replace(/\/+$/, '');
  }

  function merge(target) {
    for (var i = 1; i < arguments.length; i += 1) {
      var source = arguments[i] || {};
      Object.keys(source).forEach(function (key) {
        if (key !== '__proto__') target[key] = source[key];
      });
    }
    return target;
  }

  function error(code, message, detail) {
    return merge(new Error(message), { name: 'MusicApiError', musicApi: true, code: code }, detail);
  }

  function isError(err) {
    return !!(err && err.musicApi === true && typeof err.code === 'number');
  }

  function notify(hook, value, info) {
    try {
      if (typeof hook === 'function') {
        if (arguments.length > 2) hook(value, info);
        else hook(value);
      }
    } catch (_) { /* 观察回调不改变请求结果。 */ }
  }

  function aborted(path) {
    return error(CODE.aborted, 'request aborted', { path: path });
  }

  function checkSignal(signal, path) {
    if (signal && signal.aborted) throw aborted(path);
  }

  function waitFor(promise, signal, path) {
    if (!signal || typeof signal.addEventListener !== 'function') return promise;
    return new Promise(function (resolve, reject) {
      var done = false;
      function settle(fn, result) {
        if (done) return;
        done = true;
        if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', cancel);
        fn(result);
      }
      function cancel() { settle(reject, aborted(path)); }
      promise.then(function (value) { settle(resolve, value); }, function (err) { settle(reject, err); });
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    });
  }

  var nonce = entry && (entry.nonce || (entry.getAttribute && entry.getAttribute('nonce')));
  function newScript() {
    var script = doc.createElement('script');
    script.async = true;
    if (nonce) script.nonce = nonce;
    if (entry && entry.referrerPolicy) script.referrerPolicy = entry.referrerPolicy;
    return script;
  }

  function scriptParent() {
    return doc && typeof doc.createElement === 'function' && (doc.head || doc.body || doc.documentElement);
  }

  function removeScript(script) {
    script.onload = script.onerror = null;
    if (script.parentNode) {
      try { script.parentNode.removeChild(script); } catch (_) { /* 节点可能已被页面移除。 */ }
    }
  }

  function sourceOf(params, opts) {
    var chosen = params.source == null || params.source === '' ? opts.source : params.source;
    return chosen == null || chosen === '' ? 'netease' : String(chosen);
  }

  var shared = {
    root: root, code: CODE, isError: isError, error: error, aborted: aborted, checkSignal: checkSignal, waitFor: waitFor,
    notify: notify, merge: merge, normalizeBase: normalizeBase, sourceOf: sourceOf,
    newScript: newScript, scriptParent: scriptParent, removeScript: removeScript
  };

  function download(name, url, fallbackUrl) {
    return new Promise(function (resolve, reject) {
      var parent = scriptParent();
      if (!parent) {
        reject(error(CODE.env, 'document is not available', { module: name }));
        return;
      }
      var script = newScript();
      var factory;
      var completed = false;
      script.src = url;
      // 注册名和版本化的挂钩必须对应当前 script。
      script[INSTALL] = function (id, install) {
        if (id === name && !factory && typeof install === 'function') factory = install;
      };
      function clean() {
        if (completed) return false;
        completed = true;
        clearTimeout(timer);
        delete script[INSTALL];
        removeScript(script);
        return true;
      }
      function finish(err, value) {
        if (!clean()) return;
        if (err) reject(err);
        else resolve(value);
      }
      var timer = setTimeout(function () {
        finish(error(CODE.timeout, 'SDK module timed out: ' + name, { module: name }));
      }, 15000);
      script.onload = function () {
        try {
          if (!factory) throw new Error('module not registered');
          var module = factory(shared);
          if (!module || !requiredFunctions[name].every(function (key) { return typeof module[key] === 'function'; })) {
            throw new Error('missing module API');
          }
          finish(null, module);
        } catch (_) {
          finish(error(CODE.network, 'invalid SDK module: ' + name, { module: name }));
        }
      };
      function loadError() {
        return error(CODE.network, 'SDK module load failed: ' + name, { module: name });
      }
      script.onerror = function () {
        // 旧页面的哈希可能已经下线；跨域 script 不会告知具体状态码。
        if (!fallbackUrl) { finish(loadError()); return; }
        if (clean()) resolve(download(name, fallbackUrl));
      };
      try { parent.appendChild(script); } catch (_) { finish(loadError()); }
    });
  }

  function load(name) {
    if (chunks[name]) return chunks[name];
    var compat = hashedBase !== chunkBase ? chunkBase + files[name] : undefined;
    // 只保留加载中及成功的模块；失败后允许下一次调用重新加载。
    var tracked = download(name, hashedBase + files[name], compat).catch(function (err) {
      if (chunks[name] === tracked) delete chunks[name];
      throw err;
    });
    chunks[name] = tracked;
    return tracked;
  }

  function createClient(cfg) {
    var engine;

    function run(path, overrides, action) {
      var opts = merge({}, cfg, overrides);
      var task;
      try {
        checkSignal(opts.signal, path);
        task = action(opts);
      } catch (err) {
        task = Promise.reject(err);
      }
      return Promise.resolve(task).catch(function (err) {
        notify(opts.onError, err);
        throw err;
      });
    }

    function withTransport(transport, path, params, opts) {
      if (!engine) engine = transport.createClient();
      return engine.request(path, params, opts);
    }

    function request(path, params, options) {
      return run(path, options, function (opts) {
        var query = merge({}, params);
        return waitFor(load('transport'), opts.signal, path).then(function (transport) {
          return withTransport(transport, path, query, opts);
        });
      });
    }

    function method(part, name, path, required) {
      return function (input, options) {
        return run(path, options, function (opts) {
          var params = name === 'search' && typeof input === 'string' ? { q: input } : merge({}, input);
          if (required) {
            var value = params[required];
            if (value == null || String(value).trim() === '') {
              throw error(CODE.param, 'missing param: ' + required, { path: path, param: required });
            }
            params[required] = String(value).trim();
          }
          return waitFor(Promise.all([load('transport'), load(part)]), opts.signal, path).then(function (parts) {
            checkSignal(opts.signal, path);
            return parts[1][name](function (query) {
              return withTransport(parts[0], path, query, opts);
            }, params, opts);
          });
        });
      };
    }

    var songUrl = method('playback', 'url', '/v1/song/url', 'id');
    var sources = function (options) { return request('/v1/source', undefined, options); };
    var client = {
      version: VERSION, options: cfg, defaults: cfg, request: request,
      search: method('search', 'search', '/v1/search', 'q'),
      song: method('catalog', 'detail', '/v1/song', 'id'),
      lyric: method('catalog', 'detail', '/v1/lyric', 'id'),
      album: method('catalog', 'detail', '/v1/album', 'id'),
      artist: method('catalog', 'detail', '/v1/artist', 'id'),
      playlist: method('catalog', 'playlist', '/v1/playlist', 'id'),
      rank: method('catalog', 'rank', '/v1/rank'),
      songUrl: songUrl, url: songUrl,
      play: method('playback', 'play', '/v1/song/url', 'id'),
      sources: sources, source: sources,
      status: function (options) { return request('/v1/status', undefined, options); },
      configure: function (patch) {
        merge(cfg, patch);
        if (patch && Object.prototype.hasOwnProperty.call(patch, 'baseUrl')) cfg.baseUrl = normalizeBase(cfg.baseUrl);
        return client;
      },
      clearCache: function () {
        if (engine) engine.clearCache();
        return client;
      }
    };
    return client;
  }

  var MusicApi = createClient(initialOptions());
  MusicApi.create = function (options) { return createClient(merge({}, MusicApi.options, options)); };
  MusicApi.isError = isError;
  MusicApi.CODE = CODE;
  MusicApi.SOURCES = ['netease', 'tencent', 'kugou', 'baidu'];
  MusicApi.QUALITIES = ['standard', 'high', 'lossless'];
  MusicApi.noConflict = function () {
    if (root && root.MusicApi === MusicApi) {
      try { delete root.MusicApi; } catch (_) { root.MusicApi = undefined; }
    }
    return MusicApi;
  };
  return MusicApi;
});
