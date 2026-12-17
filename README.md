# Music-Api

把网易云、QQ 音乐、酷狗和百度音乐的公开曲库收成一套只读 API。可查歌曲、歌词、歌单、榜单和公开可播地址。服务用 Node.js 24，无运行时依赖。

## 快速上手

```bash
npm start
curl 'http://127.0.0.1:8802/v1/status?origin=local'
```

在项目目录运行即可。浏览器打开 [本地说明页](http://127.0.0.1:8802/) 查看接口；前端可用 `/sdk.js` 按需加载功能。

## 文档

- [部署与配置](docs/deploy.md)：Docker、镜像升级、反代和缓存。
- [HTTP 接口](docs/api.md)：请求规则、接口列表和错误码。
- [浏览器 SDK](docs/sdk.md)：JSONP、类型声明与示例。
- [开发与测试](docs/development.md)：本地检查、目录和上游记录。

供学习、研究和自建自用。不托管音频，不提供付费或会员内容。代码按 [Apache-2.0](LICENSE) 许可；音乐数据不在代码许可范围内，见 [版权说明](NOTICE.md) 和 [免责声明](DISCLAIMER.md)。
