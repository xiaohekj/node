'use strict';

/**
 * subdock —— 单容器节点服务
 *
 * 内置 sing-box，开箱生成 6 个节点（vless / vmess / trojan × 443 / 2053），
 * 同一个订阅地址按客户端 UA 自动输出 Clash / V2RayN / sing-box 三种格式。
 *
 * 设计目标：环境变量尽量少。有 ARGO_TOKEN 时，UUID 与订阅令牌由它派生，
 * 因此只需要 ARGO_TOKEN + ARGO_DOMAIN 两项，其余全部写死在代码里。
 */

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const VERSION = require('./package.json').version;

// ---------------------------------------------------------------- 写死的默认值

// 协议 → 入站内部端口 + WebSocket 路径（客户端链接里的 path）
const PROTOCOLS = [
  { id: 'vless', port: 3001, wsPath: '/vless' },
  { id: 'vmess', port: 3002, wsPath: '/vmess' },
  { id: 'trojan', port: 3003, wsPath: '/trojan' },
];

// 对外端口：443 是标准端口，2053 是 Cloudflare 支持的备用 HTTPS 端口
const PUBLIC_PORTS = [443, 2053];

// early data：减少 WS 握手往返，2048 是客户端与服务端都能接受的值
const EARLY_DATA = 2048;
const EARLY_HEADER = 'Sec-WebSocket-Protocol';

// ---------------------------------------------------------------- 本地配置区

/**
 * 可以直接改这里，不必在平台上加环境变量。
 * 优先级：环境变量 > 这里的值 > 内置默认。
 *
 * 注意：本仓库是公开仓库。把 ARGO_TOKEN 写进公开代码 = 公开密钥，
 * 别人拿到就能用你的隧道。要写死请建私有副本，或改用平台环境变量。
 */
const LOCAL_CONFIG = {
  ARGO_TOKEN: '',        // 固定隧道 token；留空则自动用临时隧道
  ARGO_DOMAIN: '',       // 固定隧道域名，如 node.example.com
  ARGO_QUICK: '',        // '1' 强制走临时隧道；留空 = 没固定隧道时自动开
  DISABLE_TUNNEL: '',    // '1' 完全不用隧道（只连平台域名）
  SEED: '',              // 兜底种子；留空则由 token 派生，都没有则每次随机
  PUBLIC_HOST: '',       // 节点域名；留空用 ARGO_DOMAIN，再空则跟随请求 Host
  NODE_NAME: 'subdock',
  SUB_PATH: '/sub',      // 订阅路径，可改成 /s
  SUB_TOKEN: '',         // 留空 = 派生 12 位；none = 关闭校验
  CF_HOSTS: 'saas.sin.fan',  // 优选入口；none 关闭
  PORT: '3000',
};

/** 取值优先级：环境变量 > LOCAL_CONFIG > 内置默认 */
function cfg(key, fallback = '') {
  const fromEnv = process.env[key];
  if (fromEnv !== undefined && String(fromEnv).trim() !== '') return String(fromEnv).trim();
  const fromCode = LOCAL_CONFIG[key];
  if (fromCode !== undefined && String(fromCode).trim() !== '') return String(fromCode).trim();
  return fallback;
}

const isOn = (v) => /^(1|true|yes|on)$/i.test(String(v || ''));

// ---------------------------------------------------------------- 运行参数

const PORT = Number(cfg('PORT', '3000'));
const HOST = process.env.HOST || '0.0.0.0';
const SINGBOX_BIN = process.env.SINGBOX_BIN || '/usr/local/bin/sing-box';
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || '/usr/local/bin/cloudflared';
const DISABLE_SINGBOX = isOn(process.env.DISABLE_SINGBOX);
const RUN_DIR = process.env.RUN_DIR || '/tmp';

const ARGO_TOKEN = cfg('ARGO_TOKEN');
const ARGO_DOMAIN = cfg('ARGO_DOMAIN').toLowerCase();
const DISABLE_TUNNEL = isOn(cfg('DISABLE_TUNNEL'));
// 没配固定隧道时默认自动开临时隧道（开箱即用），DISABLE_TUNNEL=1 可关闭
const ARGO_QUICK = !DISABLE_TUNNEL && (isOn(cfg('ARGO_QUICK')) || (!ARGO_TOKEN && !ARGO_DOMAIN));

const NODE_NAME = cfg('NODE_NAME', 'subdock').slice(0, 24) || 'subdock';
const PUBLIC_HOST = (cfg('PUBLIC_HOST') || ARGO_DOMAIN)
  .toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
// 订阅路径前缀：默认 /sub，可改成 /s、/abc
const SUB_PATH = (cfg('SUB_PATH', '/sub').replace(/\/+$/, '') || '/sub').replace(/^(?!\/)/, '/');

// 优选入口：客户端连这些 CF 前置域名，SNI/Host 仍是自己的隧道域名
const DEFAULT_CF_HOSTS = 'saas.sin.fan';
const CF_HOSTS = (() => {
  const text = cfg('CF_HOSTS', DEFAULT_CF_HOSTS).toLowerCase();
  if (!text || ['none', 'off', '0', 'false'].includes(text)) return [];
  return text.split(',').map((s) => s.trim()).filter(Boolean);
})();

const nowIso = () => new Date().toISOString();
// 同步写 fd：console.log 写管道是异步的，process.exit() 会丢掉未刷出的内容，
// 容器崩溃时就会「一行日志都没有」，排障时非常致命
const log = (...a) => { try { fs.writeSync(1, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };
const warn = (...a) => { try { fs.writeSync(2, `${nowIso()} ${a.join(' ')}\n`); } catch (_) { /* ignore */ } };

// ---------------------------------------------------------------- 参数推导

// 优先级：显式 SEED > 由隧道 token 派生 > 临时随机
// 用 token 派生时，同一个隧道永远得到同一套参数，且各部署互不相同
const explicitSeed = cfg('SEED');
const derivedFromToken = !explicitSeed && !!ARGO_TOKEN;
const generatedSeed = (!explicitSeed && !ARGO_TOKEN) ? crypto.randomBytes(18).toString('base64url') : null;
const SEED = explicitSeed || (derivedFromToken ? `argo:${ARGO_TOKEN}` : generatedSeed);

function hmac(label) {
  return crypto.createHmac('sha256', SEED).update(label).digest();
}

function deriveToken(label, length) {
  return hmac(label).toString('base64url').slice(0, length);
}

function deriveUuid(label) {
  const b = Buffer.from(hmac(label).subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const UUID = String(process.env.UUID || '').trim() || deriveUuid('vless-uuid');
const TROJAN_PASSWORD = deriveToken('trojan-password', 24);
// 订阅令牌：默认派生（24 位）。设 SUB_TOKEN=none 可关闭，变成纯 /sub
const RAW_SUB_TOKEN = cfg('SUB_TOKEN');
const subTokenDisabled = ['none', 'off', '0', 'false', '-'].includes(RAW_SUB_TOKEN.toLowerCase());
const SUB_TOKEN = subTokenDisabled ? '' : (RAW_SUB_TOKEN || deriveToken('sub-token', 12));

/** 订阅地址的路径部分：有令牌时 /sub/xxx，关闭令牌时就是 /sub */
function subscriptionPath() {
  return SUB_TOKEN ? `${SUB_PATH}/${SUB_TOKEN}` : SUB_PATH;
}

// 隧道域名：固定隧道用 ARGO_DOMAIN；临时隧道启动后解析
let tunnelDomain = ARGO_DOMAIN;

// ---------------------------------------------------------------- sing-box 配置

function buildInbound(proto) {
  const common = {
    type: proto.id,
    tag: `${proto.id}-ws`,
    listen: '127.0.0.1',
    listen_port: proto.port,
    transport: {
      type: 'ws',
      path: proto.wsPath,
      max_early_data: EARLY_DATA,
      early_data_header_name: EARLY_HEADER,
    },
  };
  if (proto.id === 'vless') common.users = [{ uuid: UUID }];
  if (proto.id === 'vmess') common.users = [{ name: 'subdock', uuid: UUID, alterId: 0 }];
  if (proto.id === 'trojan') common.users = [{ name: 'subdock', password: TROJAN_PASSWORD }];
  return common;
}

function buildSingboxConfig(protos = activeProtocols) {
  return {
    log: { level: 'warn', timestamp: true },
    inbounds: protos.map(buildInbound),
    // 注意：不要加 domain_strategy —— 它在 1.12 弃用、1.14.0 已移除，写了会导致 check 失败
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
}

/** 实际启用的协议；某个协议的入站校验不过时会自动降级 */
let activeProtocols = PROTOCOLS;

// ---------------------------------------------------------------- 节点生成

function stripPort(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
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
  const requestHost = stripPort(hostHeader);
  const hosts = [];
  const primary = PUBLIC_HOST || requestHost;
  if (primary) hosts.push(primary);
  // 固定隧道域名、以及临时隧道解析出来的域名，都各给一组节点
  for (const extra of [ARGO_DOMAIN, tunnelDomain]) {
    if (extra && !hosts.includes(extra)) hosts.push(extra);
  }

  const nodes = [];
  for (const host of hosts) {
    // 平台域名只有 80/443；2053 是 Cloudflare 专属的备用 HTTPS 端口，只对隧道域名有效
    const isTunnelHost = (host === ARGO_DOMAIN && !!ARGO_DOMAIN) || (host === tunnelDomain && !!tunnelDomain);
    const ports = isTunnelHost ? PUBLIC_PORTS : [443];
    for (const port of ports) {
      for (const proto of activeProtocols) {
        nodes.push({
          proto: proto.id,
          name: `${NODE_NAME}-${proto.id}-${port}`,
          server: host,
          port,
          sni: host,
          hostHeader: host,
          wsPath: proto.wsPath,
          uuid: UUID,
          password: TROJAN_PASSWORD,
        });
      }
    }
  }

  // 优选入口：只在有隧道域名时生成（否则 CF 前置域名无法回源到你的服务）
  if (CF_HOSTS.length && ARGO_DOMAIN) {
    CF_HOSTS.forEach((cfHost, idx) => {
      const tag = idx === 0 ? 'cf' : `cf${idx + 1}`;
      for (const proto of activeProtocols) {
        nodes.push({
          proto: proto.id,
          name: `${NODE_NAME}-${tag}-${proto.id}`,
          server: cfHost,          // 连这个域名（走 CF 边缘）
          port: 443,
          sni: ARGO_DOMAIN,        // 但 TLS 的 SNI 必须是自己的隧道域名
          hostHeader: ARGO_DOMAIN,
          wsPath: proto.wsPath,
          uuid: UUID,
          password: TROJAN_PASSWORD,
        });
      }
    });
  }
  return nodes;
}

// ---------------------------------------------------------------- 订阅渲染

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

function clashProxy(n) {
  const base = {
    name: n.name,
    type: n.proto,
    server: n.server,
    port: n.port,
    udp: true,
    tls: true,
    network: 'ws',
    servername: n.sni,
    'skip-cert-verify': false,
    'client-fingerprint': 'chrome',
    'ws-opts': {
      path: `${n.wsPath}?ed=${EARLY_DATA}`,
      headers: { Host: n.hostHeader },
      'max-early-data': EARLY_DATA,
      'early-data-header-name': EARLY_HEADER,
    },
  };
  if (n.proto === 'vless') base.uuid = n.uuid;
  if (n.proto === 'vmess') Object.assign(base, { uuid: n.uuid, alterId: 0, cipher: 'auto' });
  if (n.proto === 'trojan') base.password = n.password;
  return prune(base);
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
    const fullPath = `${n.wsPath}?ed=${EARLY_DATA}`;
    const name = encodeURIComponent(n.name);
    if (n.proto === 'vmess') {
      const payload = {
        v: '2',
        ps: n.name,
        add: n.server,
        port: String(n.port),
        id: n.uuid,
        aid: '0',
        scy: 'auto',
        net: 'ws',
        type: 'none',
        host: n.hostHeader,
        path: fullPath,
        tls: 'tls',
        sni: n.sni,
        alpn: '',
        fp: 'chrome',
      };
      return `vmess://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
    }
    const q = new URLSearchParams({
      encryption: 'none',
      security: 'tls',
      sni: n.sni,
      fp: 'chrome',
      type: 'ws',
      host: n.hostHeader,
      path: fullPath,
    });
    if (n.proto === 'vless') return `vless://${n.uuid}@${n.server}:${n.port}?${q.toString()}#${name}`;
    return `trojan://${encodeURIComponent(n.password)}@${n.server}:${n.port}?${q.toString()}#${name}`;
  }).join('\n') + '\n';
}

function buildSingbox(nodes) {
  const outbounds = nodes.map((n) => {
    const o = {
      type: n.proto,
      tag: n.name,
      server: n.server,
      server_port: n.port,
      tls: { enabled: true, server_name: n.sni, utls: { enabled: true, fingerprint: 'chrome' } },
      transport: {
        type: 'ws',
        path: n.wsPath,
        headers: { Host: n.hostHeader },
        max_early_data: EARLY_DATA,
        early_data_header_name: EARLY_HEADER,
      },
    };
    if (n.proto === 'vless') o.uuid = n.uuid;
    if (n.proto === 'vmess') Object.assign(o, { uuid: n.uuid, security: 'auto', alter_id: 0 });
    if (n.proto === 'trojan') o.password = n.password;
    return o;
  });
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

// ---------------------------------------------------------------- 客户端识别

function detectTarget(req, url) {
  const forced = String(url.searchParams.get('target') || '').trim().toLowerCase();
  if (forced === 'clash' || forced === 'clash-meta' || forced === 'mihomo') return 'clash';
  if (forced === 'singbox' || forced === 'sing-box' || forced === 'sb') return 'singbox';
  if (forced === 'v2rayn' || forced === 'v2ray' || forced === 'base64') return 'v2rayn';

  const ua = String(req.headers['user-agent'] || '').toLowerCase();
  if (/clash|mihomo|stash|verge/.test(ua)) return 'clash';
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
  const checkConfig = (protos) => {
    const p = path.join(RUN_DIR, 'sing-box.json');
    const cfg = buildSingboxConfig(protos);
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
    const r = spawnSync(SINGBOX_BIN, ['check', '-c', p], { encoding: 'utf8', timeout: 15000 });
    return {
      ok: !r.error && r.status === 0,
      path: p,
      cfg,
      out: String((r.stderr || '') + (r.stdout || '')).trim(),
      err: r.error,
    };
  };

  let res = checkConfig(activeProtocols);
  if (!res.ok) {
    warn(`sing-box 配置校验失败（协议：${activeProtocols.map((p) => p.id).join(',')}）`);
    if (res.err) warn(`  执行错误：${res.err.message}`);
    if (res.out) warn(res.out);
    // 多协议里某个入站不被当前内核接受时，降级为仅 VLESS，避免整容器起不来
    const fallback = PROTOCOLS.filter((p) => p.id === 'vless');
    if (activeProtocols.length > 1 && fallback.length) {
      warn('回退为仅 VLESS 继续启动（vmess / trojan 暂时不可用，订阅里也不会出现）');
      activeProtocols = fallback;
      res = checkConfig(activeProtocols);
    }
    if (!res.ok) {
      warn('降级后仍校验失败，进程退出');
      if (res.out) warn(res.out);
      warn(`配置位于 ${res.path}，前 800 字符：`);
      warn(JSON.stringify(res.cfg).slice(0, 800));
      process.exit(1);
    }
  }
  const cfgPath = res.path;
  log(`sing-box 配置校验通过（${activeProtocols.map((p) => p.id).join(' / ')}）`);

  singboxProc = spawn(SINGBOX_BIN, ['run', '-c', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  singboxProc.stdout.on('data', (d) => process.stdout.write(`[sing-box] ${d}`));
  singboxProc.stderr.on('data', (d) => process.stderr.write(`[sing-box] ${d}`));
  singboxProc.on('error', (e) => warn(`无法启动 sing-box：${e.message}`));
  singboxProc.on('exit', (code, signal) => {
    singboxProc = null;
    if (shuttingDown) return;
    warn(`sing-box 退出（code=${code} signal=${signal}），3 秒后重启`);
    restartTimer = setTimeout(startSingbox, 3000);
  });
  log(`sing-box 已启动：${activeProtocols.map((p) => `${p.wsPath}→127.0.0.1:${p.port}`).join(' ')}`);
}

function startCloudflared() {
  if (!(ARGO_TOKEN || ARGO_QUICK)) return;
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
  cloudflaredProc.on('error', (e) => warn(`无法启动 cloudflared：${e.message}`));
  cloudflaredProc.on('exit', (code, signal) => {
    cloudflaredProc = null;
    if (shuttingDown) return;
    warn(`cloudflared 退出（code=${code} signal=${signal}）`);
  });
  if (ARGO_TOKEN) {
    log('cloudflared 已启动（固定隧道）');
    log(`Cloudflare 后台的 Public Hostname 必须指向 http://localhost:${PORT}（与 PORT 一致）`);
  } else {
    log('cloudflared 已启动（临时隧道）');
  }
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
  return { status: 200, body: Buffer.from(buildV2ray(nodes), 'utf8').toString('base64'), type: 'text/plain; charset=utf-8', ext: 'txt' };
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
        nodes: buildNodes(req.headers.host).length,
        uptime: Math.round(process.uptime()),
      });
    }
    if (p === '/') {
      return send(res, 200, [
        'subdock is running',
        '',
        `subscription path: ${SUB_TOKEN ? `${SUB_PATH}/<token>` : SUB_PATH}`,
        'one URL for Clash / sing-box / v2rayN / Shadowrocket',
      ].join('\n'), { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (p === subscriptionPath()) {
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

// WebSocket 升级：按 path 转发到对应协议的 sing-box 入站
function inboundPortFor(url) {
  const clean = String(url || '').split('?')[0];
  const hit = activeProtocols.find((p) => clean.startsWith(p.wsPath));
  return hit ? hit.port : null;
}

server.on('upgrade', (req, socket, head) => {
  const port = inboundPortFor(req.url);
  if (!port) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(port, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const destroy = () => {
    try { upstream.destroy(); } catch (_) { /* ignore */ }
    try { socket.destroy(); } catch (_) { /* ignore */ }
  };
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
    warn(' 未设置 ARGO_TOKEN 也没有 SEED，已生成临时种子：');
    warn(`   ${generatedSeed}`);
    warn(' 重启后节点参数和订阅地址都会变化，长期使用请配固定隧道。');
    warn('====================================================');
  }

  log(`节点参数：uuid=${UUID.slice(0, 8)}… pass=${TROJAN_PASSWORD.slice(0, 6)}… sub=${SUB_TOKEN ? `${SUB_PATH}/${SUB_TOKEN.slice(0, 4)}…` : `${SUB_PATH}（无令牌）`}`);
  log(`入口域名：${PUBLIC_HOST || ARGO_DOMAIN || '跟随请求 Host'}；优选入口：${CF_HOSTS.length ? CF_HOSTS.join(',') : '关闭'}`);
  if (CF_HOSTS.length && !ARGO_DOMAIN) log('未设置 ARGO_DOMAIN，已跳过优选入口节点（CF 前置域名无法回源）');

  startSingbox();
  startCloudflared();

  server.listen(PORT, HOST, () => {
    log(`subdock ${VERSION} 已启动：http://${HOST}:${PORT}`);
    log(`订阅地址：https://${PUBLIC_HOST || ARGO_DOMAIN || '<your-domain>'}${subscriptionPath()}`);
  });
}

main();
