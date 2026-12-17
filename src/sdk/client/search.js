(function (script) {
  'use strict';
  var install = script && script.__musicApiInstall_v1__;
  if (typeof install !== 'function') return;
  install('search', function () {
    return {
      search: function (request, params) {
        var query = { q: params.q };
        // 搜索省略音源时由服务端聚合，不继承详情接口的默认音源。
        if (params.source && params.source !== 'all') query.source = String(params.source);
        if (params.type && params.type !== 'song') query.type = String(params.type);
        if (params.page !== undefined) query.page = params.page;
        if (params.size !== undefined) query.size = params.size;
        return request(query);
      }
    };
  });
})(typeof document !== 'undefined' ? document.currentScript : null);
