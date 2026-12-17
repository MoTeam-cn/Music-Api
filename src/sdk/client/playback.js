(function (script) {
  'use strict';
  var install = script && script.__musicApiInstall_v1__;
  if (typeof install !== 'function') return;
  install('playback', function (sdk) {
    function url(request, params, opts) {
      var quality = params.quality === undefined ? opts.quality : params.quality;
      return request({ source: sdk.sourceOf(params, opts), id: params.id, quality: quality });
    }

    function play(request, params, opts) {
      return url(request, params, opts).then(function (envelope) {
        var stream = envelope && envelope.code === 0 && envelope.data && envelope.data.url;
        if (!stream) throw sdk.error(sdk.code.param, 'no playable url', { path: '/v1/song/url' });
        sdk.checkSignal(opts.signal, '/v1/song/url');
        var audio = opts.audio;
        if (!audio) {
          if (typeof sdk.root.Audio !== 'function') throw sdk.error(sdk.code.env, 'Audio is not available');
          audio = new sdk.root.Audio();
        }
        audio.src = stream;
        if (opts.volume !== undefined) audio.volume = opts.volume;
        // 某些浏览器要求用户手势，失败时仍交回元素让页面自行播放。
        if (opts.autoplay !== false) {
          try {
            var started = audio.play();
            if (started && typeof started.catch === 'function') started.catch(function () {});
          } catch (_) { /* 页面可用手势重试。 */ }
        }
        return audio;
      });
    }

    return { url: url, play: play };
  });
})(typeof document !== 'undefined' ? document.currentScript : null);
