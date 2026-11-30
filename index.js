'use strict';

/**
 * subdock —— 单容器节点服务
 *
 * 一份参数（由 SEED 确定性推导）→ 跑 sing-box（VLESS-WS）→ 同一个订阅地址按客户端自动输出
 * Clash / V2RayN / sing-box 三种格式。无后台、无数据库、重启后参数不变。
 */

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const VERSION = require('./package.json').version;

// ---------------------------------------------------------------- 运行参数

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const SINGBOX_PORT = Number(process.env.SINGBOX_PORT || 3001);
const SINGBOX_BIN = process.env.SINGBOX_BIN || '/usr/local/bin/sing-box';
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || '/usr/local/bin/cloudflared';
const DISABLE_SINGBOX = /^(1|true|yes)$/i.test(String(process.env.DISABLE_SINGBOX || ''));
const RUN_DIR = process.env.RUN_DIR || '/tmp';

const SEED_INPUT = String(process.env.SEED || '').trim();
const NODE_NAME = String(process.env.NODE_NAME || 'subdock').trim().slice(0, 32) || 'subdock';
const PUBLIC_HOST = String(process.env.PUBLIC_HOST || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 443);
const WS_PATH = String(process.env.WS_PATH || '/ws').trim() || '/ws';
const SUB_PATH = String(process.env.SUB_PATH || '/sub').trim() || '/sub';
const FORCE_TLS = !/^(0|false|no)$/i.test(String(process.env.FORCE_TLS || 'true'));

const ARGO_TOKEN = String(process.env.ARGO_TOKEN || '').trim();
const ARGO_DOMAIN = String(process.env.ARGO_DOMAIN || '').trim();
const ARGO_QUICK = /^(1|true|yes)$/i.test(String(process.env.ARGO_QUICK || ''));

const nowIso = () => new Date().toISOString();
const log = (...a) => console.log(nowIso(), ...a);
const warn = (...a) => console.error(nowIso(), ...a);

// ---------------------------------------------------------------- 参数推导

const generatedSeed = SEED_INPUT ? null : crypto.randomBytes(18).toString('base64url');
const SEED = SEED_INPUT || generatedSeed;

function hmac(label) {
  return crypto.createHmac('sha256', SEED).update(label).digest();
}

function deriveToken(label, length) {
  return hmac(label).toString('base64url').slice(0, length);
}

function deriveUuid() {
  const b = Buffer.from(hmac('vless-uuid').subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const UUID = String(process.env.UUID || '').trim() || deriveUuid();
const SUB_TOKEN = String(process.env.SUB_TOKEN || '').trim() || deriveToken('sub-token', 24);
// 容器通常只有 IPv4，双栈域名若先试 IPv6 会等超时（5s+），这里默认优先 IPv4
const IP_STRATEGY = String(process.env.IP_STRATEGY || 'prefer_ipv4').trim();

// 隧道域名：固定隧道用 ARGO_DOMAIN；临时隧道启动后解析
let tunnelDomain = ARGO_DOMAIN;

// ---------------------------------------------------------------- sing-box 配置

function buildSingboxConfig() {
  return {
    log: { level: 'warn', timestamp: true },
    inbounds: [{
      type: 'vless',
      tag: 'vless-ws',
      listen: '127.0.0.1',
      listen_port: SINGBOX_PORT,
      users: [{ uuid: UUID }],
      transport: {
        type: 'ws',
        path: WS_PATH,
        max_early_data: 2048,
        early_data_header_name: 'Sec-WebSocket-Protocol',
      },
    }],
    outbounds: [{ type: 'direct', tag: 'direct', domain_strategy: IP_STRATEGY }],
  };
}

// ---------------------------------------------------------------- 订阅渲染

function stripPort(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : raw;
  }
  const idx = raw.lastIndexOf(':');
  if (idx > 0 && raw.indexOf(':') === idx) return raw.slice(0, idx);
  return raw;
}

function buildNodes(hostHeader) {
  const host = PUBLIC_HOST || stripPort(hostHeader);
  if (!host) return [];
  const nodes = [];
  const push = (suffix, server) => {
    nodes.push({
      name: `${NODE_NAME}-${suffix}`,
      server,
      port: PUBLIC_PORT,
      tls: FORCE_TLS,
      sni: server,
      host: server,
      path: WS_PATH,
      uuid: UUID,
    });
  };
  push('1', host);
  if (tunnelDomain && tunnelDomain !== host) push('2', tunnelDomain);
  return nodes;
}

function clashProxy(n) {
  return prune({
    name: n.name,
    type: 'vless',
    server: n.server,
    port: n.port,
    uuid: n.uuid,
    udp: true,
    tls: n.tls,
    network: 'ws',
    servername: n.sni,
    'skip-cert-verify': false,
    'client-fingerprint': 'chrome',
    'ws-opts': { path: n.path, headers: { Host: n.host } },
  });
}

function buildClash(nodes) {
  const proxies = nodes.map(clashProxy);
  const names = proxies.map((p) => p.name);
  return yaml.dump(prune({
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    ipv6: false,
    'unified-delay': true,
    'tcp-concurrent': true,
    dns: {
      enable: true,
      ipv6: false,
      'default-nameserver': ['223.5.5.5', '1.1.1.1'],
      nameserver: ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query'],
    },
    proxies,
    'proxy-groups': [
      { name: '🚀 节点选择', type: 'select', proxies: ['♻️ 自动选择'].concat(names, ['DIRECT']) },
      { name: '♻️ 自动选择', type: 'url-test', url: 'http://www.gstatic.com/generate_204', interval: 300, tolerance: 50, proxies: names },
    ],
    rules: [
      'DOMAIN-SUFFIX,local,DIRECT',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT',
      'MATCH,🚀 节点选择',
    ],
  }), { lineWidth: -1, noRefs: true });
}

function buildV2ray(nodes) {
  return nodes.map((n) => {
    const q = new URLSearchParams({
      encryption: 'none',
      security: n.tls ? 'tls' : 'none',
      type: 'ws',
      host: n.host,
      path: n.path,
      sni: n.sni,
      fp: 'chrome',
    });
    return `vless://${n.uuid}@${n.server}:${n.port}?${q.toString()}#${encodeURIComponent(n.name)}`;
  }).join('\n') + '\n';
}

function buildSingbox(nodes) {
  const outbounds = nodes.map((n) => ({
    type: 'vless',
    tag: n.name,
    server: n.server,
    server_port: n.port,
    uuid: n.uuid,
    tls: { enabled: n.tls, server_name: n.sni, utls: { enabled: true, fingerprint: 'chrome' } },
    transport: { type: 'ws', path: n.path, headers: { Host: n.host } },
  }));
  const tags = outbounds.map((o) => o.tag);
  outbounds.push({ type: 'selector', tag: 'proxy', outbounds: ['auto'].concat(tags), default: 'auto' });
  outbounds.push({ type: 'urltest', tag: 'auto', outbounds: tags, url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 });
  outbounds.push({ type: 'direct', tag: 'direct' });
  return {
    log: { level: 'info', timestamp: true },
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }],
    outbounds,
    route: { rules: [{ action: 'sniff' }], final: 'proxy', auto_detect_interface: true },
  };
}

function prune(v) {
  if (Array.isArray(v)) {
    const a = v.map(prune).filter((x) => x !== undefined);
    return a.length ? a : undefined;
  }
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      const c = prune(x);
      if (c !== undefined) o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  if (v === null || v === undefined || v === '') return undefined;
  return v;
}

// ---------------------------------------------------------------- 客户端识别

function detectTarget(req, url) {
  const forced = String(url.searchParams.get('target') || '').trim().toLowerCase();
  if (forced === 'clash' || forced === 'clash-meta' || forced === 'mihomo') return 'clash';
  if (forced === 'singbox' || forced === 'sing-box' || forced === 'sb') return 'singbox';
  if (forced === 'v2rayn' || forced === 'v2ray' || forced === 'base64') return 'v2rayn';

  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/clash|mihomo|stash|verge|meta/.test(ua)) return 'clash';
  if (/sing-?box|sagernet|sfa|sfi|sfm|sft/.test(ua)) return 'singbox';
  return 'v2rayn';
}

// ---------------------------------------------------------------- 子进程管理

let shuttingDown = false;
let singboxProc = null;
let cloudflaredProc = null;
let restartTimer = null;

function startSingbox() {
  if (DISABLE_SINGBOX) {
    log('DISABLE_SINGBOX=1，跳过 sing-box 启动');
    return;
  }
  const cfg = buildSingboxConfig();
  const cfgPath = path.join(RUN_DIR, 'sing-box.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const check = spawnSync(SINGBOX_BIN, ['check', '-c', cfgPath], { encoding: 'utf8' });
  if (check.error) {
    warn(`无法执行 sing-box check：${check.error.message}`);
  } else if (check.status !== 0) {
    warn('sing-box 配置校验失败，进程退出：');
    warn(check.stderr || check.stdout || '(无输出)');
    process.exit(1);
  } else {
    log('sing-box 配置校验通过');
  }

  singboxProc = spawn(SINGBOX_BIN, ['run', '-c', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  singboxProc.stdout.on('data', (d) => process.stdout.write(`[sing-box] ${d}`));
  singboxProc.stderr.on('data', (d) => process.stderr.write(`[sing-box] ${d}`));
  singboxProc.on('exit', (code, signal) => {
    singboxProc = null;
    if (shuttingDown) return;
    warn(`sing-box 退出（code=${code} signal=${signal}），3 秒后重启`);
    restartTimer = setTimeout(startSingbox, 3000);
  });
  log(`sing-box 已启动，监听 127.0.0.1:${SINGBOX_PORT}${WS_PATH}`);
}

function startCloudflared() {
  if (!ARGO_TOKEN && !ARGO_QUICK) return;

  const args = ARGO_TOKEN
    ? ['tunnel', '--no-autoupdate', 'run', '--token', ARGO_TOKEN]
    : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`];

  cloudflaredProc = spawn(CLOUDFLARED_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  cloudflaredProc.stdout.on('data', (d) => process.stdout.write(`[cloudflared] ${d}`));
  cloudflaredProc.stderr.on('data', (d) => {
    const text = String(d);
    process.stderr.write(`[cloudflared] ${text}`);
    if (!ARGO_TOKEN && !tunnelDomain) {
      const m = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i.exec(text);
      if (m) {
        tunnelDomain = m[1];
        log(`临时隧道域名：${tunnelDomain}（重启后会变化）`);
      }
    }
  });
  cloudflaredProc.on('exit', (code, signal) => {
    cloudflaredProc = null;
    if (shuttingDown) return;
    warn(`cloudflared 退出（code=${code} signal=${signal}）`);
  });
  log(ARGO_TOKEN ? 'cloudflared 已启动（固定隧道）' : 'cloudflared 已启动（临时隧道）');
}

// ---------------------------------------------------------------- HTTP

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Server: `subdock/${VERSION}`,
  }, headers));
  res.end(buf);
}

function json(res, code, obj) {
  send(res, code, JSON.stringify(obj, null, 2), { 'Content-Type': 'application/json; charset=utf-8' });
}

function renderSubscription(req, url) {
  const nodes = buildNodes(req.headers.host);
  if (!nodes.length) return { status: 500, error: 'missing_host' };
  const target = detectTarget(req, url);
  if (target === 'clash') {
    return { status: 200, body: buildClash(nodes), type: 'text/yaml; charset=utf-8', ext: 'yaml' };
  }
  if (target === 'singbox') {
    return { status: 200, body: JSON.stringify(buildSingbox(nodes), null, 2), type: 'application/json; charset=utf-8', ext: 'json' };
  }
  const plain = buildV2ray(nodes);
  return { status: 200, body: Buffer.from(plain, 'utf8').toString('base64'), type: 'text/plain; charset=utf-8', ext: 'txt' };
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    return json(res, 400, { error: 'bad_request' });
  }
  const p = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (p === '/healthz') {
      return json(res, 200, {
        status: 'ok',
        version: VERSION,
        singbox: singboxProc ? 'running' : (DISABLE_SINGBOX ? 'disabled' : 'stopped'),
        tunnel: tunnelDomain || null,
        uptime: Math.round(process.uptime()),
      });
    }
    if (p === '/') {
      // 不在这里输出真实令牌，避免任何访问者拿到订阅地址
      return send(res, 200, [
        'subdock is running',
        '',
        `subscription path: ${SUB_PATH}/<token>`,
        'one URL for Clash / sing-box / v2rayN / Shadowrocket',
      ].join('\n'), { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (p === `${SUB_PATH}/${SUB_TOKEN}`) {
      const r = renderSubscription(req, url);
      if (r.status !== 200) return json(res, r.status, { error: r.error });
      return send(res, 200, r.body, {
        'Content-Type': r.type,
        'Content-Disposition': `inline; filename="subdock.${r.ext}"`,
        'Profile-Update-Interval': '12',
      });
    }
    return json(res, 404, { error: 'not_found' });
  } catch (e) {
    warn('请求处理失败：', e && e.stack ? e.stack : e);
    if (!res.headersSent) json(res, 500, { error: 'internal_error' });
    else res.end();
    return undefined;
  }
});

// WebSocket 升级：全部转发给 sing-box（它按 path 校验）
server.on('upgrade', (req, socket, head) => {
  const upstream = net.connect(SINGBOX_PORT, '127.0.0.1', () => {
    const headerLines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(headerLines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const destroy = () => { try { upstream.destroy(); } catch (_) { /* ignore */ } try { socket.destroy(); } catch (_) { /* ignore */ } };
  upstream.on('error', destroy);
  socket.on('error', destroy);
  socket.on('close', destroy);
});

// ---------------------------------------------------------------- 启动 / 关闭

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭`);
  if (restartTimer) clearTimeout(restartTimer);
  for (const child of [singboxProc, cloudflaredProc]) {
    if (child) { try { child.kill('SIGTERM'); } catch (_) { /* ignore */ } }
  }
  server.close(() => {
    log('已停止');
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => {
  warn('未捕获异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});

function main() {
  if (process.argv.includes('--print-config')) {
    process.stdout.write(JSON.stringify(buildSingboxConfig(), null, 2));
    return;
  }

  if (generatedSeed) {
    warn('====================================================');
    warn(' 未设置 SEED，已生成临时种子：');
    warn(`   ${generatedSeed}`);
    warn(' 该种子只在本次进程有效，重启后节点参数和订阅地址都会变。');
    warn(' 生产环境请把 SEED 固定到环境变量里。');
    warn('====================================================');
  }

  log(`参数摘要：uuid=${UUID.slice(0, 8)}… sub=${SUB_PATH}/${SUB_TOKEN.slice(0, 6)}… ws=${WS_PATH}`);
  if (!PUBLIC_HOST) log('未设置 PUBLIC_HOST，节点地址将使用请求的 Host 头');

  startSingbox();
  startCloudflared();

  server.listen(PORT, HOST, () => {
    log(`subdock ${VERSION} 已启动：http://${HOST}:${PORT}`);
    log(`订阅地址：https://${PUBLIC_HOST || '<your-domain>'}${SUB_PATH}/${SUB_TOKEN}`);
  });
}

main();
