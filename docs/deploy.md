# 部署与配置

镜像发布在 `ghcr.io/moteam-cn/music-api`，支持 `linux/amd64` 和 `linux/arm64`。节点更新时建议使用构建对应的 `sha-<短哈希>`，避免拉到后来移动的 `latest`。

## 更新已有节点

保留现有 Compose 的端口、网络和环境变量，替换 `image` 后执行（默认服务名是 `music-api`）：

```bash
docker compose pull music-api
docker compose up -d --no-build music-api
curl -fsS http://127.0.0.1:21983/healthz
```

健康检查返回 `ok`，不访问上游。自定义宿主机端口时替换命令里的 `21983`。如需回滚，把镜像改回原来的固定标签再启动。

- 仓库的 Compose 默认只绑定 `127.0.0.1:21983`，容器内监听 `8802`。验证本地修改用 `docker compose up -d --build`。
- Compose 默认引用南京大学镜像。急用新版本时优先用官方 GHCR，镜像站可能尚未同步。
- 仅供自建自用。用内网或有访问控制的反代，不直接开放源站端口；`origin` 和 UA 过滤不能代替鉴权。
- 反代需放行 `/sdk.js` 和完整的 `/sdk/*`（含 hash 路径），使用类型声明时也转发 `/sdk.d.ts`。只给带 hash 的分片长缓存，固定入口须重新验证，见 [SDK 部署说明](sdk.md#9-部署与版本)。由可信反代覆盖客户端 IP 头，再配置 `TRUST_PROXY_IPS`；否则保持代理信任关闭。
- 保留默认限流。需要临时停用某个平台，可改 `SOURCE_DISABLE` 后重启；版权投诉与下架流程见[免责声明](../DISCLAIMER.md)。

## 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `8802` | Node 默认监听；容器内设置 `0.0.0.0` |
| `LOG_LEVEL` | `info` | 可用 `debug`、`info`、`warn`、`error` |
| `TIMEOUT_MS` | `6000` | 上游总预算，包含排队与重试 |
| `UPSTREAM_CONCURRENCY` / `UPSTREAM_QUEUE_MAX` | `4` / `24` | 单源并发与队列；排队最多 1 秒，队列设 0 即不排队 |
| `RATE_LIMIT` / `RATE_BURST` | `60` / `10` | 每 IP 每分钟配额和突发额度 |
| `CACHE_MAX` | `500` | 单进程缓存条数 |
| `SOURCE_DISABLE` | 空 | 用逗号分隔停用的来源，如 `baidu` |
| `TRUST_PROXY` / `TRUST_PROXY_IPS` | `0` / 回环地址 | 仅信任明确配置的反代；多个 IP 用逗号分隔 |
| `ORIGIN_REQUIRED` | `1` | 校验 `origin` |
| `UA_FILTER` / `UA_BLOCK` | `1` / 内置名单 | 启用 UA 过滤；自定义名单用逗号分隔 |

## 缓存与日志

搜索结果通常缓存 60 秒；部分失败的搜索缓存 3 秒。歌词缓存 1 小时，普通详情 5 分钟，状态和来源列表 5 秒。普通数据过期时允许短暂复用旧结果，同时只启动一次刷新。播放地址、错误和回退的旧响应不允许 HTTP 缓存。反代应遵守响应的 `Cache-Control`，不要给所有 `/v1/*` 强设 TTL。

`X-Cache` 可区分命中、未命中、旧值、请求合并和跳过缓存。日志记录实际请求耗时和匿名 IP 标记；需要定位来源超时可临时用 `LOG_LEVEL=debug`。

## 构建触发

- 推 `main`：运行 CI，并发布 `main`、`latest` 和 `sha-<短哈希>`。
- 推 `v1.2.3` 这类正式版本 tag：发布 `1.2.3`、`1.2` 和提交标签。
- PR：只构建，不推镜像。也可在 GitHub Actions 手动触发镜像工作流。
