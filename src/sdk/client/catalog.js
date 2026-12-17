(function (script) {
  'use strict';
  var install = script && script.__musicApiInstall_v1__;
  if (typeof install !== 'function') return;
  install('catalog', function (sdk) {
    function detail(request, params, opts) {
      return request({ source: sdk.sourceOf(params, opts), id: params.id });
    }

    function playlist(request, params, opts) {
      return request({ source: sdk.sourceOf(params, opts), id: params.id, page: params.page, size: params.size });
    }

    function rank(request, params, opts) {
      return request({ source: sdk.sourceOf(params, opts), id: params.id });
    }

    return { detail: detail, playlist: playlist, rank: rank };
  });
})(typeof document !== 'undefined' ? document.currentScript : null);
