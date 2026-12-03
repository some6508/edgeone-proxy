# EdgeOne 反向代理（精简版 · 断点续传）

## 路由

三种写法都支持，且**全部支持 Range 断点续传**：

| 写法 | 示例 |
|---|---|
| 路径式 | `https://域名/https://example.com/file.zip` |
| 查询式（兼容原项目） | `https://域名/proxy?url=https%3A%2F%2Fexample.com%2Ffile.zip` |
| 根路径查询式 | `https://域名/?url=https%3A%2F%2Fexample.com%2Ffile.zip` |

`OPTIONS` 预检直接返回 204 + CORS 头，不转发给上游。

## 断点续传实现要点

1. **请求头原样转发**：`Range` / `If-Range` / `If-None-Match` 直接透传给上游。
   **UA 优先用客户端的**：只有客户端没带、或带的是运行时内置标识（`EdgeOne` / `undici` / `node` /
   `cloudflare` / `curl` 等）时才回退到默认浏览器 UA，避免被上游判成爬虫。
2. **响应头全量透传**：`Content-Range`、`Accept-Ranges`、`Content-Length`、`ETag`、`Last-Modified` 保留。
3. **流式返回**：`upstream.body` 直接作为响应体，不 buffer、不重编码，大文件内存恒定。
4. **HEAD 单独处理**：返回头不带 body，下载器可先探测文件大小与是否支持续传。
5. **不伪造 206**：上游返回 200 就如实返回 200，下载器自行降级。
6. **`accept-encoding: identity`**：禁止上游压缩，保证 `Content-Length` 与实体长度一致。
7. **路径式保留目标查询串**：`/https://a.com/x?a=1` 会把 `?a=1` 一并带给上游。

## 已移除的功能

- base64 / unbase64 编解码路由
- 内联 39KB 的 js-yaml 打包代码
- 订阅转换 `SubscriptionConverter`（vmess / vless / trojan / ss / ssr / hysteria2 / tuic / wireguard / anytls）
- `translate.mill.ip-ddns.com` → Google Translate 硬编码域名劫持
- `functions/index.js` 里重复的首页 HTML（首页统一交给 `static/index.html`）
- `functions/aews.js`、`functions/proxy.js`、`cloud-functions/sub.js`
- 遗留注释、调试代码

## 部署

EdgeOne Pages → 关联 Git 仓库 → 构建框架 `其他` → 构建命令留空 → **输出目录 `static`** → 保存并部署。

## 本地测试

```bash
node test-local.mjs
```

覆盖：全量 200、单段 Range 206、尾段 Range、HEAD、Content-Range 正确性、三种路由写法、
目标查询串保留、客户端 UA 透传与运行时 UA 回退、非法协议拦截、OPTIONS 预检。
