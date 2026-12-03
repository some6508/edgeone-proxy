// 本地模拟 EdgeOne Pages 运行时，验证 Range / 206 / HEAD 行为
// 用法：node test-local.mjs
import http from 'node:http';
import { onRequest } from './functions/[[default]].js';

const BODY = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz'.repeat(1000)); // 36KB

// ---- 模拟上游源站 ----
const origin = http.createServer((req, res) => {
    const range = req.headers.range;
    const base = {
        'content-type': 'application/octet-stream',
        'accept-ranges': 'bytes',
        'etag': '"abc123"',
        'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT'
    };
    if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        const suffix = !m[1] && m[2];              // bytes=-50 尾段
        const start = suffix ? BODY.length - parseInt(m[2]) : (m[1] ? parseInt(m[1]) : 0);
        const end = suffix ? BODY.length - 1 : (m[2] ? parseInt(m[2]) : BODY.length - 1);
        const chunk = BODY.subarray(start, end + 1);
        res.writeHead(206, {
            ...base,
            'content-range': `bytes ${start}-${end}/${BODY.length}`,
            'content-length': chunk.length
        });
        return res.end(req.method === 'HEAD' ? undefined : chunk);
    }
    if (req.url.startsWith('/echo')) {
        const payload = JSON.stringify({ url: req.url, ua: req.headers['user-agent'] || '' });
        res.writeHead(200, { ...base, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
        return res.end(req.method === 'HEAD' ? undefined : payload);
    }
    res.writeHead(200, { ...base, 'content-length': BODY.length });
    res.end(req.method === 'HEAD' ? undefined : BODY);
});

// ---- 模拟代理网关 ----
const proxy = http.createServer(async (req, res) => {
    const target = 'http://127.0.0.1:' + origin.address().port + '/file.bin';
    const resp = await onRequest({
        request: new Request(`http://proxy.test${req.url}`, {
            method: req.method,
            headers: req.headers
        })
    }).catch(e => new Response('ERR ' + e.message, { status: 500 }));
    const h = {};
    resp.headers.forEach((v, k) => { h[k] = v; });
    res.writeHead(resp.status, h);
    if (resp.body) {
        const reader = resp.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
    }
    res.end();
});

await new Promise(r => origin.listen(0, '127.0.0.1', r));
await new Promise(r => proxy.listen(0, '127.0.0.1', r));
const P = proxy.address().port;

async function req(path, opts = {}) {
    const r = await fetch(`http://127.0.0.1:${P}${path}`, opts);
    return { status: r.status, headers: r.headers, body: await r.arrayBuffer() };
}

const target = `http://127.0.0.1:${origin.address().port}/file.bin`;
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
    console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
    cond ? pass++ : fail++;
};

// 1 全量
let r = await req('/' + target);
check('全量 200 + 完整长度', r.status === 200 && r.body.byteLength === BODY.length, `${r.status}/${r.body.byteLength}`);
check('Accept-Ranges 透传', r.headers.get('accept-ranges') === 'bytes');
check('ETag 透传', r.headers.get('etag') === '"abc123"');

// 2 单段 Range
r = await req('/' + target, { headers: { range: 'bytes=100-199' } });
check('Range 100-199 → 206', r.status === 206, `status=${r.status}`);
check('Content-Range 正确', r.headers.get('content-range') === `bytes 100-199/${BODY.length}`, r.headers.get('content-range'));
check('分片长度 100', r.body.byteLength === 100, String(r.body.byteLength));

// 3 尾段 Range
r = await req('/' + target, { headers: { range: 'bytes=-50' } });
check('尾段 Range → 206', r.status === 206 && r.body.byteLength === 50 && r.headers.get('content-range') === `bytes ${BODY.length-50}-${BODY.length-1}/${BODY.length}`, `${r.status}/${r.body.byteLength}/${r.headers.get('content-range')}`);

// 4 HEAD
r = await req('/' + target, { method: 'HEAD' });
check('HEAD 200 + Content-Length', r.status === 200 && r.headers.get('content-length') === String(BODY.length), r.headers.get('content-length'));

// 5 查询参数式 /proxy?url=
r = await req('/proxy?url=' + encodeURIComponent(target), { headers: { range: 'bytes=0-99' } });
check('/proxy?url= → 206 续传', r.status === 206 && r.body.byteLength === 100, `${r.status}/${r.body.byteLength}`);
check('/proxy?url= Content-Range 正确', r.headers.get('content-range') === `bytes 0-99/${BODY.length}`, r.headers.get('content-range'));

// 6 根路径查询参数式 /?url=
r = await req('/?url=' + encodeURIComponent(target));
check('/?url= → 200 全量', r.status === 200 && r.body.byteLength === BODY.length, `${r.status}/${r.body.byteLength}`);

// 7 路径式目标自带查询串
r = await req('/' + `http://127.0.0.1:${origin.address().port}/echo?a=1&b=2`);
check('路径式保留目标查询串', r.status === 200 && JSON.parse(Buffer.from(r.body).toString()).url === '/echo?a=1&b=2',
      Buffer.from(r.body).toString());

// 7b UA 优先透传客户端
const CLIENT_UA = 'MyDownloader/2.0 (Android)';
r = await req('/' + `http://127.0.0.1:${origin.address().port}/echo`, { headers: { 'user-agent': CLIENT_UA } });
check('客户端 UA 透传', JSON.parse(Buffer.from(r.body).toString()).ua === CLIENT_UA,
      JSON.parse(Buffer.from(r.body).toString()).ua);

// 7c 运行时内置 UA 回退
for (const bad of ['EdgeOne', 'undici', 'node']) {
    r = await req('/' + `http://127.0.0.1:${origin.address().port}/echo`, { headers: { 'user-agent': bad } });
    const got = JSON.parse(Buffer.from(r.body).toString()).ua;
    check(`运行时 UA "${bad}" 回退为浏览器 UA`, got.startsWith('Mozilla/5.0'), got.slice(0, 40));
}

// 7d 浏览器 UA 原样保留
const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36';
r = await req('/' + `http://127.0.0.1:${origin.address().port}/echo`, { headers: { 'user-agent': BROWSER_UA } });
check('浏览器 UA 原样透传', JSON.parse(Buffer.from(r.body).toString()).ua === BROWSER_UA);

// 8 非法目标 400
r = await req('/proxy?url=' + encodeURIComponent('ftp://x/y'));
check('非 http(s) → 400', r.status === 400, String(r.status));

// 9 OPTIONS 预检
r = await req('/' + target, { method: 'OPTIONS' });
check('OPTIONS → 204 + CORS', r.status === 204 && r.headers.get('access-control-allow-origin') === '*', String(r.status));

console.log(`\n通过 ${pass} / ${pass + fail}`);
proxy.close(); origin.close();
process.exit(fail ? 1 : 0);
