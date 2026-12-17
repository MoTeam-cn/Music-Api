(function (script) {
  'use strict';
  var install = script && script.__musicApiInstall_v1__;
  if (typeof install !== 'function') return;
  install('transport', function (sdk) {
    var root = sdk.root;
    var ttlByRoute = { '/v1/search': 60000, '/v1/lyric': 3600000, '/v1/status': 5000, '/v1/source': 5000 };
    var salt = Math.random().toString(36).slice(2) || Date.now().toString(36);
    var sequence = 0;

    function callbackName() {
      var name;
      do { name = '__music_api_cb_' + (++sequence) + '_' + salt; } while (root[name] !== undefined);
      return name;
    }

    function endpoint(base, path) {
      if (typeof path !== 'string' || !/^\/(?![\/\\])[^?#\\\x00-\x20]*$/.test(path)) {
        throw sdk.error(sdk.code.param, 'expected an API path beginning with /', { path: path, param: 'path' });
      }
      var target = sdk.normalizeBase(base) + path;
      var location = root.location;
      var anchor = (root.document && root.document.baseURI) || (location && (location.href || location.origin));
      try {
        if (typeof root.URL === 'function' && anchor && anchor !== 'null') {
          var url = new root.URL(target, anchor);
          if (!/^https?:$/.test(url.protocol) || url.search || url.hash) throw new Error('invalid URL');
          return url.href;
        }
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^https?:\/\//i.test(target)) throw new Error('invalid URL');
        return target;
      } catch (_) {
        throw sdk.error(sdk.code.param, 'invalid API base URL', { path: path, param: 'baseUrl' });
      }
    }

    function encoded(query) {
      var pairs = [];
      Object.keys(query).sort().forEach(function (key) {
        var value = query[key];
        if (value == null || (typeof value === 'string' && !value.trim())) return;
        if (typeof value === 'boolean') value = value ? '1' : '0';
        pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
      });
      return pairs.join('&');
    }

    function ttlFor(path, opts) {
      var ttl = opts.cacheTtl;
      if (ttl && typeof ttl === 'object') ttl = ttl[path];
      if (ttl === undefined) ttl = ttlByRoute[path] === undefined ? 300000 : ttlByRoute[path];
      ttl = Number(ttl);
      return isFinite(ttl) && ttl > 0 ? ttl : 0;
    }

    function recall(cache, key, ttl) {
      var item = cache.get(key);
      if (!item) return undefined;
      var now = Date.now();
      if (item.expiresAt <= now) cache.delete(key);
      else if (item.storedAt + ttl > now) {
        cache.delete(key);
        cache.set(key, item);
        return item.value;
      }
    }

    function remember(cache, key, value, ttl, limit, order) {
      var previous = cache.get(key);
      if (previous && previous.order > order) return;
      cache.delete(key);
      var storedAt = Date.now();
      cache.set(key, { value: value, storedAt: storedAt, expiresAt: storedAt + ttl, order: order });
      var max = Number(limit);
      max = max > 0 && isFinite(max) ? Math.max(1, Math.floor(max)) : 200;
      while (cache.size > max) cache.delete(cache.keys().next().value);
    }

    function jsonp(url, name, path, timeout, job) {
      return new Promise(function (resolve, reject) {
        var parent = sdk.scriptParent();
        if (!parent) { reject(sdk.error(sdk.code.env, 'document is not available', { path: path })); return; }
        var script = sdk.newScript();
        var done = false;
        var timer;
        function finish(err, envelope) {
          if (done) return;
          done = true;
          job.interrupt = null;
          clearTimeout(timer);
          try { delete root[name]; } catch (_) { /* 页面可能已改写全局回调。 */ }
          sdk.removeScript(script);
          if (err) reject(err);
          else resolve(envelope);
        }
        job.interrupt = function () { finish(sdk.aborted(path)); };
        root[name] = function (envelope) { finish(null, envelope); };
        script.src = url;
        script.onerror = function () { finish(sdk.error(sdk.code.network, 'jsonp script load failed', { path: path })); };
        script.onload = function () { finish(sdk.error(sdk.code.network, 'empty jsonp response', { path: path })); };
        if (timeout > 0) {
          timer = setTimeout(function () {
            finish(sdk.error(sdk.code.timeout, 'request timeout after ' + timeout + 'ms', { path: path }));
          }, timeout);
        }
        try { parent.appendChild(script); } catch (_) {
          finish(sdk.error(sdk.code.network, 'append script failed', { path: path }));
        }
      });
    }

    function backoff(job, path, ms) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { job.interrupt = null; resolve(); }, ms);
        job.interrupt = function () {
          job.interrupt = null;
          clearTimeout(timer);
          reject(sdk.aborted(path));
        };
      });
    }

    function makeJob(state, poolKey, target, qs, path, timeout, retries) {
      var job = { done: false, clients: 0, stopped: false, interrupt: null, revision: state.cacheRevision };
      var first = callbackName();
      job.order = sequence;
      function href(name) { return target + '?' + (qs ? qs + '&' : '') + 'callback=' + name; }
      job.url = href(first);

      function remove() {
        if (poolKey !== null && state.pending.get(poolKey) === job) state.pending.delete(poolKey);
      }
      job.stop = function () {
        if (job.done || job.stopped) return;
        job.stopped = true;
        remove();
        if (job.interrupt) job.interrupt();
      };

      function attempt(round) {
        if (job.stopped) return Promise.reject(sdk.aborted(path));
        // 重试必须换回调，避免上一轮迟到的响应结束新一轮。
        var name = round === 0 ? first : callbackName();
        return jsonp(href(name), name, path, timeout, job).then(function (response) {
          if (!response || typeof response !== 'object' || typeof response.code !== 'number') {
            throw sdk.error(sdk.code.network, 'invalid envelope', { path: path });
          }
          return response;
        }).catch(function (err) {
          var retryable = sdk.isError(err) && (err.code === sdk.code.timeout || err.code === sdk.code.network);
          if (job.stopped || !retryable || round >= retries) throw err;
          return backoff(job, path, 250 * (round + 1)).then(function () { return attempt(round + 1); });
        });
      }

      function finish() { job.done = true; remove(); }
      job.promise = Promise.resolve().then(function () { return attempt(0); }).then(function (value) {
        finish();
        return value;
      }, function (err) {
        finish();
        throw err;
      });
      if (poolKey !== null) state.pending.set(poolKey, job);
      return job;
    }

    function join(job, signal, path) {
      job.clients += 1;
      function leave() {
        job.clients -= 1;
        if (!job.clients && !job.done) job.stop();
      }
      return sdk.waitFor(job.promise, signal, path).then(function (value) {
        leave();
        return value;
      }, function (err) {
        leave();
        throw err;
      });
    }

    function request(state, path, params, opts) {
      sdk.checkSignal(opts.signal, path);
      var target = endpoint(opts.baseUrl, path);
      var query = sdk.merge({}, params);
      delete query.callback;
      if (opts.origin) query.origin = opts.origin;
      if (opts.noCache) query._ = Date.now();
      var fresh = !!opts.noCache || (query._ != null && String(query._).trim() !== '');
      var qs = encoded(query);
      // 用真正发出的 URL 和参数做键，防止不同服务、origin 或转义字符串缓存。
      var key = target + '?' + qs;
      var ttl = !fresh && opts.cache !== false && !/\/v1\/song\/url\/?$/.test(target) ? ttlFor(path, opts) : 0;
      var hit = ttl > 0 ? recall(state.cache, key, ttl) : undefined;
      function respond(envelope, cached) {
        sdk.notify(opts.onResponse, envelope, { path: path, params: sdk.merge({}, params), cached: cached });
        return envelope;
      }
      if (hit !== undefined) return Promise.resolve(respond(hit, true));

      var timeout = Number(opts.timeout);
      if (!isFinite(timeout) || timeout < 0) timeout = 15000;
      var retries = Number(opts.retries);
      retries = isFinite(retries) ? Math.max(0, Math.floor(retries)) : 0;
      var poolKey = fresh ? null : JSON.stringify([key, timeout, retries]);
      var job = poolKey === null ? null : state.pending.get(poolKey);
      if (!job) job = makeJob(state, poolKey, target, qs, path, timeout, retries);
      // 共用的是线上响应，不是某一个调用的取消信号、抛错策略或回调。
      var subscriber = join(job, opts.signal, path);
      sdk.notify(opts.onRequest, { path: path, params: sdk.merge({}, params), url: job.url });
      return subscriber.then(function (envelope) {
        if (envelope.code !== 0 && opts.throwOnError !== false) {
          throw sdk.error(envelope.code, envelope.message || 'request failed', {
            path: path, params: sdk.merge({}, params), source: envelope.source, envelope: envelope
          });
        }
        var partial = /\/v1\/search\/?$/.test(target) && envelope.data &&
          Array.isArray(envelope.data.failed) && envelope.data.failed.length > 0;
        if (envelope.code === 0 && !partial && ttl > 0 && job.revision === state.cacheRevision) {
          remember(state.cache, key, envelope, ttl, opts.cacheSize, job.order);
        }
        return respond(envelope, false);
      });
    }

    return {
      createClient: function () {
        var state = { cache: new Map(), pending: new Map(), cacheRevision: 0 };
        return {
          request: function (path, params, options) { return request(state, path, params, options); },
          clearCache: function () { state.cache.clear(); state.cacheRevision += 1; }
        };
      }
    };
  });
})(typeof document !== 'undefined' ? document.currentScript : null);
