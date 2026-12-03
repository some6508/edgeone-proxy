/**
 * EdgeOne Pages 反向代理（精简版 · 支持断点续传）
 *
 * 路由（三种，全部支持 Range 断点续传）：
 *   1. /<目标完整 URL>            → 路径式直通
 *      例：/https://example.com/a.zip
 *   2. /proxy?url=<目标URL>       → 兼容原项目的查询参数式
 *      例：/proxy?url=https%3A%2F%2Fexample.com%2Fa.zip
 *   3. /?url=<目标URL>            → 根路径查询参数式
 *
 * 断点续传（Range / 206）核心约定：
 *   1. 客户端 Range / If-Range / If-None-Match 原样转发给上游，
 *      不再用固定 UA / Accept 覆盖请求头，避免上游因请求头不一致而拒绝 Range。
 *   2. 上游响应头整体透传（Content-Range / Accept-Ranges / Content-Length /
 *      ETag / Last-Modified 全部保留），不做统一改写。
 *   3. HEAD 请求单独透传，便于下载器探测 Content-Length / Accept-Ranges。
 *   4. 上游返回 200（不支持 Range）时如实回给客户端，下载器自行降级为整包下载，
 *      不做「假装 206」的伪续传。
 *   5. 响应体直接以 stream 返回，不 buffer、不重编码，大文件内存占用恒定。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

// 运行时自带的 UA 特征：这些不是真实客户端，遇到就回退到默认 UA
const RUNTIME_UA_PATTERN = /^(edgeone|cloudflare|undici|node-fetch|node|deno|bun|workerd|go-http-client|python-requests|axios|curl|wget)\b/i;

// 逐跳头：只能由当前这一跳消费，转发会导致协议错误
const HOP_BY_HOP = [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'host',
    'content-length'
];

const CORS_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers':
        'Content-Length,Content-Range,Accept-Ranges,ETag,Last-Modified,Content-Disposition',
    'access-control-allow-methods': 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': '*',
    'access-control-max-age': '86400'
};

/**
 * 从请求里解析目标地址，兼容三种写法
 * 返回 { target } 或 { error }
 */
function resolveTarget(request, url) {
    // 写法 2/3：查询参数
    const fromQuery = url.searchParams.get('url');
    if (fromQuery) {
        const q = fromQuery.trim();
        if (!/^https?:\/\//i.test(q)) {
            return { error: "Query parameter 'url' must start with http(s)." };
        }
        return { target: q };
    }

    // 写法 1：路径式，/https://...
    const fromPath = url.pathname.match(/^\/(https?:\/\/.*)$/);
    if (fromPath) {
        // 目标 URL 自身的查询串要一并还原（pathname 里不含 ?）
        return { target: fromPath[1] + (url.search || '') };
    }

    return { error: 'Path must be /<target-url> or /?url=<target-url>, and target must start with http(s).' };
}

/**
 * 解析要发给上游的 UA：客户端优先，缺失或疑似运行时内置值时才回退。
 * EdgeOne / Cloudflare 运行时会把 User-Agent 注入成自己的标识（如 EdgeOne / undici），
 * 这种值直接透传给上游会被站点判成爬虫，需要识别出来。
 */
function resolveUserAgent(headers) {
    const raw = (headers.get('user-agent') || '').trim();
    if (!raw) return UA;
    if (RUNTIME_UA_PATTERN.test(raw)) return UA;
    return raw;
}

function buildUpstreamHeaders(reqHeaders, method) {
    const headers = new Headers(reqHeaders);
    for (const h of HOP_BY_HOP) headers.delete(h);
    // 让上游返回压缩前的原始字节，否则 Content-Length / Content-Range 与实体长度对不上
    headers.set('accept-encoding', 'identity');
    // 客户端 UA 优先；只在缺失或为运行时内置值时回退到默认 UA
    headers.set('user-agent', resolveUserAgent(headers));
    // 有请求体时由运行时按实际 body 重新计算
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        headers.delete('content-length');
    }
    return headers;
}

function buildDownstreamHeaders(upstreamHeaders) {
    const headers = new Headers(upstreamHeaders);
    // 回源侧由运行时重算，浏览器侧不允许跨域种 cookie
    headers.delete('content-encoding');
    headers.delete('set-cookie');
    headers.delete('set-cookie2');
    headers.delete('connection');
    headers.delete('keep-alive');
    headers.delete('transfer-encoding');
    // 明确告知客户端本代理支持续传
    if (!headers.has('accept-ranges')) {
        headers.set('accept-ranges', 'bytes');
    }
    for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
    return headers;
}

export async function onRequest(context) {
    const { request } = context;
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    // 预检请求直接放行，不转发给上游
    if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: new Headers(CORS_HEADERS) });
    }

    const resolved = resolveTarget(request, url);
    if (resolved.error) {
        return new Response(resolved.error, {
            status: 400,
            headers: { 'content-type': 'text/plain; charset=utf-8' }
        });
    }
    const target = resolved.target;

    try {
        const init = {
            method,
            headers: buildUpstreamHeaders(request.headers, method),
            redirect: 'follow'
        };
        if (method !== 'GET' && method !== 'HEAD' && request.body) {
            init.body = request.body;
            // Cloudflare/EdgeOne 运行时要求的半双工标记
            init.duplex = 'half';
        }

        const upstream = await fetch(target, init);

        // 原样透传：流式返回，保留 206 / Content-Range
        const responseInit = {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: buildDownstreamHeaders(upstream.headers)
        };
        if (method === 'HEAD' || upstream.status === 204 || upstream.status === 304) {
            return new Response(null, responseInit);
        }
        return new Response(upstream.body, responseInit);
    } catch (error) {
        return new Response(`Proxy Error: ${error.message}`, {
            status: 502,
            headers: { 'content-type': 'text/plain; charset=utf-8' }
        });
    }
}
