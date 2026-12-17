# HTTP 接口

服务启动后，`/` 有接口说明，`/openapi.json` 可导入 Apifox、Postman 或 Swagger。所有业务接口用 GET，探活另走 `/healthz`。

## 请求

默认要求 `/v1/*` 提供 `origin`，用于区分调用来源，不是鉴权。它最多 64 字符，可用字母、数字、`.`、`_`、`-`、`:` 和 `/`。默认过滤常见 HTTP 库的 UA 和空 UA；浏览器、curl 和 wget 可以使用。需要调整时见[配置](deploy.md#配置)。

```bash
curl -G 'http://127.0.0.1:8802/v1/search' \
  --data-urlencode 'q=晴天' \
  --data-urlencode 'source=netease' \
  --data-urlencode 'origin=web'
```

| 路径 | 参数（除 origin 外） | 用途 |
|---|---|---|
| `/v1/search` | `q`；可选 `source`、`type`、`page`、`size` | 搜歌。默认聚合已启用的来源；暂不支持其他搜索类型 |
| `/v1/song` | `id`、`source` | 单曲详情 |
| `/v1/song/url` | `id`、`source`、可选 `quality` | 公开可播地址，不缓存 |
| `/v1/lyric` | `id`、`source` | 歌词 |
| `/v1/album` | `id`、`source` | 专辑和曲目 |
| `/v1/artist` | `id`、`source` | 歌手和热门曲目 |
| `/v1/playlist` | `id`、`source`、可选 `page`、`size` | 歌单，默认每页 50，最多 100 |
| `/v1/rank` | `source`、可选 `id` | 榜单列表或详情 |
| `/v1/source` | — | 能力和停用来源 |
| `/v1/status` | — | 版本、运行时间和缓存统计 |

`source` 可用 `netease`、`tencent`、`kugou`、`baidu`。除了搜索，省略时用网易云。`quality` 可选 `standard`、`high`、`lossless`（实际可用音质由来源决定）。聚合搜索部分失败时返回已查到的结果和 `data.failed`；全部失败返回错误。

歌单用 `page`、`size`、`total`、`hasMore` 分页。条目 `available: false` 或 `vip: true` 时不要请求播放地址。歌单 ID 从对应平台的详情页取，网易云通常在 `id` 参数，QQ 音乐和酷狗常在路径中。来源能力随上游变化，以 `/v1/source` 和[上游记录](endpoint.md)为准。

## 响应

```json
{ "code": 0, "message": "ok", "data": {}, "source": "netease", "cost": 137 }
```

`cost` 是取数耗时（毫秒），缓存命中为 0；聚合搜索省略 `source`。普通 JSON 响应使用 HTTP 状态码；带合法 `callback` 的 JSONP 响应使用 HTTP 200，调用方需判断业务码。非法回调返回 HTTP 400。服务不发 CORS 头，跨域浏览器优先用 [SDK](sdk.md)。

| 业务码 | 含义 |
|---|---|
| 0 | 成功 |
| 1001–1004 | 参数、来源、能力或请求方法不正确 |
| 2001–2003 | 上游超时、请求失败或数据解析失败 |
| 3001 / 3002 | 找不到资源 / 无公开可播地址或受限内容 |
| 4001 / 4002 | 超出限流 / 客户端被拦截 |
| 5000 | 服务内部错误 |
