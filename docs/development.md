# 开发与测试

```bash
npm ci
npm run dev
npm run check
npm test
```

Node.js 24 直接运行 `src/` 的 TypeScript。生产启动无需安装开发依赖；类型检查需要 `npm ci`。测试用本机 HTTP 和模拟来源，不访问真实音乐平台。`npm run probe` 是单独的在线探针，只有需要排查上游时才运行。

- `src/route/`：接口参数和响应。
- `src/http/`：缓存、并发、上游请求和响应。
- `src/provider/`：各来源适配；新增来源从这里实现和注册。
- `src/sdk/music-sdk.js`：浏览器入口；`src/sdk/client/`：按功能加载的模块。
- `test/`：服务端与 SDK 回归；`src/docs/openapi.json`：API 规范。

参见[上游接口记录](endpoint.md)、[历史设计稿](design.md)和[部署指南](deploy.md)。
