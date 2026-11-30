'use strict';

/**
 * subdock - 极简自托管订阅服务
 * 同一份节点配置 -> Clash / V2RayN / sing-box 三种订阅输出。
 * 仅管理用户自己拥有或获授权使用的服务器配置，不抓取、不扫描任何第三方节点。
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

// ---------------------------------------------------------------- 基础常量

const VERSION = require('./package.json').version;
const STARTED_AT = Date.now();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const TRUST_PROXY = /^(1|true|yes|on)$/i.test(String(process.env.TRUST_PROXY || ''));
const SESSION_TTL_MS = Math.max(1, Number(process.env.SESSION_TTL_HOURS || 12)) * 3600 * 1000;
const LOG_MAX = Math.max(20, Number(process.env.LOG_MAX || 300));
const SINGBOX_TARGET = String(process.env.SINGBOX_TARGET || '1.12').trim();
const DEFAULT_TARGET = String(process.env.DEFAULT_TARGET || 'clash').trim().toLowerCase();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '');
const ADMIN_API_TOKEN = String(process.env.ADMIN_API_TOKEN || '');

// 示例值一旦被照抄到生产环境，等于把口令公开；识别到占位符时直接忽略并另行生成
const PLACEHOLDER_PASSWORDS = new Set([
  'change-me', 'change-me-please', 'change-me-please-8chars-min',
  'changeme', 'password', 'admin', '123456', '12345678',
  'your-password', 'example', 'test',
]);
const usingPlaceholderPassword = ADMIN_PASSWORD !== '' && PLACEHOLDER_PASSWORDS.has(ADMIN_PASSWORD.toLowerCase());
const effectivePassword = usingPlaceholderPassword ? '' : ADMIN_PASSWORD;

const NODE_TYPES = ['vmess', 'vless', 'trojan', 'ss', 'hysteria2', 'tuic', 'socks5', 'http'];
const SS_METHODS = ['aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305', '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305'];
const NETWORKS = ['tcp', 'ws', 'grpc', 'h2'];
const RESERVED_TAGS = ['proxy', 'auto', 'direct', 'block', 'dns-out'];
const TARGETS = ['clash', 'v2rayn', 'singbox'];

const nowIso = () => new Date().toISOString();
const log = (...a) => console.log(nowIso(), ...a);
const warn = (...a) => console.error(nowIso(), ...a);

// ---------------------------------------------------------------- 存储层

class FileStore {
  constructor(dir) {
    this.kind = 'file';
    this.file = path.join(dir, 'state.json');
  }
  async init() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }
  async load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error(`读取 ${this.file} 失败：${e.message}`);
    }
  }
  async save(doc) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  async close() {}
  describe() {
    return this.file;
  }
}

class SqliteStore {
  constructor(dir) {
    this.kind = 'sqlite';
    this.file = path.join(dir, 'app.db');
    this.db = null;
  }
  async init() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL, updated_at TEXT NOT NULL)');
  }
  async load() {
    const row = this.db.prepare('SELECT doc FROM app_state WHERE id = 1').get();
    return row ? JSON.parse(row.doc) : null;
  }
  async save(doc) {
    this.db.prepare('INSERT INTO app_state (id, doc, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at')
      .run(JSON.stringify(doc), nowIso());
  }
  async close() {
    try { if (this.db) this.db.close(); } catch (_) { /* ignore */ }
  }
  describe() {
    return this.file;
  }
}

class PgStore {
  constructor(url) {
    this.kind = 'postgres';
    this.url = url;
    this.client = null;
  }
  async init() {
    const { Client } = require('pg');
    const sslMode = String(process.env.PGSSL || '').toLowerCase();
    let ssl;
    if (sslMode === 'require') ssl = { rejectUnauthorized: false };
    else if (sslMode === 'verify') ssl = { rejectUnauthorized: true };
    this.client = new Client({ connectionString: this.url, ssl });
    await this.client.connect();
    await this.client.query('CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY, doc JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  }
  async load() {
    const r = await this.client.query('SELECT doc FROM app_state WHERE id = 1');
    return r.rows.length ? r.rows[0].doc : null;
  }
  async save(doc) {
    await this.client.query(
      'INSERT INTO app_state (id, doc, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()',
      [doc],
    );
  }
  async close() {
    try { if (this.client) await this.client.end(); } catch (_) { /* ignore */ }
  }
  describe() {
    return 'postgres';
  }
}

function createStore() {
  const backend = String(process.env.STORAGE || 'auto').trim().toLowerCase();
  const dbUrl = String(process.env.DATABASE_URL || '').trim();
  if (backend === 'postgres' || backend === 'pg') {
    if (!dbUrl) throw new Error('STORAGE=postgres 但未提供 DATABASE_URL');
    return new PgStore(dbUrl);
  }
  if (backend === 'auto' && dbUrl) return new PgStore(dbUrl);
  if (backend === 'file') return new FileStore(DATA_DIR);
  return new SqliteStore(DATA_DIR);
}

let store;
try {
  store = createStore();
} catch (e) {
  warn(`存储配置错误：${e.message}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 状态管理

let state = null;
let saveChain = Promise.resolve();

function emptyState() {
  return {
    version: 1,
    createdAt: nowIso(),
    settings: { secret: crypto.randomBytes(32).toString('hex') },
    nodes: [],
    tokens: [],
    logs: [],
  };
}

function queueSave() {
  const snapshot = JSON.parse(JSON.stringify(state));
  const p = saveChain.then(() => store.save(snapshot));
  saveChain = p.catch(() => {});
  return p;
}

function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const out = emptyState();
  out.createdAt = typeof s.createdAt === 'string' ? s.createdAt : out.createdAt;
  const secret = s.settings && s.settings.secret;
  if (typeof secret === 'string' && secret.length >= 32) out.settings.secret = secret;
  if (Array.isArray(s.nodes)) {
    out.nodes = s.nodes.map((n) => normalizeNode(n, n)).filter((n) => n && n.server);
  }
  if (Array.isArray(s.tokens)) {
    out.tokens = s.tokens
      .filter((t) => t && typeof t.token === 'string' && t.token)
      .map((t) => ({
        id: t.id || crypto.randomUUID(),
        name: String(t.name || '订阅').slice(0, 64),
        token: String(t.token),
        createdAt: t.createdAt || nowIso(),
        expiresAt: t.expiresAt || null,
        revokedAt: t.revokedAt || null,
        lastUsedAt: t.lastUsedAt || null,
        hits: Number(t.hits || 0),
      }));
  }
  if (Array.isArray(s.logs)) out.logs = s.logs.slice(0, LOG_MAX);
  return out;
}

// ---------------------------------------------------------------- 节点模型

function str(v, d = '') {
  if (v === undefined || v === null) return d;
  return String(v).trim();
}

function normalizeNode(input, base) {
  if (!input || typeof input !== 'object') return null;
  const src = Object.assign({}, base && base.id ? base : {}, input);
  const flag = (k, d) => (src[k] === undefined ? d : /^(1|true|yes|on)$/i.test(String(src[k])));
  const num = (k, d) => {
    const n = Number(src[k]);
    return Number.isFinite(n) ? n : d;
  };
  const type = str(src.type, 'vless').toLowerCase();
  const node = {
    id: base && base.id ? base.id : crypto.randomUUID(),
    name: str(src.name).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 48),
    type,
    server: str(src.server),
    port: num('port', 0),
    uuid: str(src.uuid),
    password: str(src.password),
    method: str(src.method, 'aes-256-gcm'),
    username: str(src.username),
    network: str(src.network, 'tcp').toLowerCase(),
    path: str(src.path),
    host: str(src.host),
    serviceName: str(src.serviceName),
    tls: flag('tls', false),
    sni: str(src.sni),
    alpn: Array.isArray(src.alpn)
      ? src.alpn.map((x) => str(x)).filter(Boolean)
      : str(src.alpn).split(',').map((x) => x.trim()).filter(Boolean),
    fingerprint: str(src.fingerprint),
    allowInsecure: flag('allowInsecure', false),
    flow: str(src.flow),
    realityPublicKey: str(src.realityPublicKey),
    realityShortId: str(src.realityShortId),
    alterId: num('alterId', 0),
    obfs: str(src.obfs),
    obfsPassword: str(src.obfsPassword),
    upMbps: num('upMbps', 0),
    downMbps: num('downMbps', 0),
    congestion: str(src.congestion, 'bbr'),
    udpRelayMode: str(src.udpRelayMode, 'native'),
    enabled: src.enabled === undefined ? true : flag('enabled', true),
    createdAt: base && base.createdAt ? base.createdAt : nowIso(),
    updatedAt: nowIso(),
  };
  if (node.realityPublicKey) node.tls = true;
  if (['trojan', 'hysteria2', 'tuic'].includes(node.type)) node.tls = true;
  if (['ss', 'hysteria2', 'tuic'].includes(node.type)) node.network = 'tcp';
  if (!node.name) node.name = `${node.type}-${node.server}:${node.port}`;
  return node;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HOST_RE = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9]([A-Za-z0-9._-]{0,251}[A-Za-z0-9])?)$/;

function validateNode(n) {
  const errors = [];
  const warnings = [];
  if (!NODE_TYPES.includes(n.type)) errors.push(`不支持的协议类型：${n.type || '(空)'}`);
  if (!n.server) errors.push('缺少服务器地址');
  else if (!HOST_RE.test(n.server)) errors.push('服务器地址格式不合法');
  if (!Number.isInteger(n.port) || n.port < 1 || n.port > 65535) errors.push('端口需为 1-65535 的整数');
  if (!NETWORKS.includes(n.network)) errors.push(`不支持的传输方式：${n.network}`);

  if (['vmess', 'vless', 'tuic'].includes(n.type)) {
    if (!n.uuid) errors.push('缺少 UUID');
    else if (!UUID_RE.test(n.uuid)) warnings.push('UUID 不是标准格式，部分客户端可能拒绝');
  }
  if (['trojan', 'hysteria2', 'ss'].includes(n.type) && !n.password) errors.push('缺少密码');
  if (n.type === 'tuic' && !n.password) errors.push('TUIC 需要密码');
  if (n.type === 'ss' && !SS_METHODS.includes(n.method)) errors.push(`Shadowsocks 加密方式不受支持：${n.method}`);
  if (['socks5', 'http'].includes(n.type) && n.password && !n.username) warnings.push('只填密码不填用户名通常无效');
  if (n.network === 'ws' && !n.path) warnings.push('WebSocket 未填路径，将使用默认值 /');
  if (n.network === 'grpc' && !n.serviceName) warnings.push('gRPC 未填 serviceName');
  if (n.network === 'h2' && !['vmess', 'vless', 'trojan'].includes(n.type)) errors.push('当前协议不支持 h2 传输');
  if (n.realityPublicKey && n.type !== 'vless') errors.push('Reality 仅支持 VLESS');
  if (n.realityPublicKey && !n.sni) warnings.push('Reality 建议填写 SNI');
  if (n.flow && n.type !== 'vless') errors.push('flow 仅支持 VLESS');
  if (n.flow && !['tcp'].includes(n.network)) warnings.push('xtls-rprx-vision 通常配合 tcp 使用');
  return { ok: errors.length === 0, errors, warnings };
}

function uniqueNames(nodes) {
  const used = new Set();
  return nodes.map((n) => {
    const base = n.name || `${n.type}-${n.server}`;
    let name = base;
    let i = 2;
    while (used.has(name)) { name = `${base} #${i}`; i += 1; }
    used.add(name);
    return Object.assign({}, n, { name });
  });
}

// ---------------------------------------------------------------- 渲染工具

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

function qs(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
}

// ---------------------------------------------------------------- Clash 渲染

function clashProxy(n) {
  const p = { name: n.name, type: n.type, server: n.server, port: n.port };
  const wsOpts = { path: n.path || '/', headers: n.host ? { Host: n.host } : undefined };
  const applyTransport = () => {
    if (n.network === 'ws') p['ws-opts'] = wsOpts;
    else if (n.network === 'grpc') p['grpc-opts'] = { 'grpc-service-name': n.serviceName || '' };
    else if (n.network === 'h2') p['h2-opts'] = { host: n.host ? [n.host] : undefined, path: n.path || '/' };
  };
  const applyTls = (key) => {
    if (!n.tls) return;
    if (n.sni) p[key] = n.sni;
    p['skip-cert-verify'] = !!n.allowInsecure;
    if (n.fingerprint) p['client-fingerprint'] = n.fingerprint;
    if (n.alpn.length) p.alpn = n.alpn.slice();
  };

  if (n.type === 'vmess') {
    Object.assign(p, { uuid: n.uuid, alterId: n.alterId || 0, cipher: 'auto', udp: true, tls: !!n.tls, network: n.network });
    applyTls('servername');
    applyTransport();
  } else if (n.type === 'vless') {
    Object.assign(p, { uuid: n.uuid, udp: true, tls: !!n.tls, network: n.network, flow: n.flow || undefined });
    applyTls('servername');
    if (n.realityPublicKey) {
      p['reality-opts'] = { 'public-key': n.realityPublicKey, 'short-id': n.realityShortId || '' };
      p['client-fingerprint'] = n.fingerprint || 'chrome';
    }
    applyTransport();
  } else if (n.type === 'trojan') {
    Object.assign(p, { password: n.password, udp: true, network: n.network });
    p.sni = n.sni || n.server;
    p['skip-cert-verify'] = !!n.allowInsecure;
    if (n.alpn.length) p.alpn = n.alpn.slice();
    if (n.fingerprint) p['client-fingerprint'] = n.fingerprint;
    applyTransport();
  } else if (n.type === 'ss') {
    Object.assign(p, { cipher: n.method, password: n.password, udp: true });
  } else if (n.type === 'hysteria2') {
    Object.assign(p, { password: n.password, sni: n.sni || n.server, 'skip-cert-verify': !!n.allowInsecure });
    if (n.alpn.length) p.alpn = n.alpn.slice();
    if (n.obfs) { p.obfs = n.obfs; p['obfs-password'] = n.obfsPassword || undefined; }
    if (n.upMbps) p.up = `${n.upMbps} Mbps`;
    if (n.downMbps) p.down = `${n.downMbps} Mbps`;
  } else if (n.type === 'tuic') {
    Object.assign(p, {
      uuid: n.uuid,
      password: n.password,
      sni: n.sni || n.server,
      'skip-cert-verify': !!n.allowInsecure,
      'congestion-controller': n.congestion || 'bbr',
      'udp-relay-mode': n.udpRelayMode || 'native',
      alpn: n.alpn.length ? n.alpn.slice() : ['h3'],
    });
  } else if (n.type === 'socks5' || n.type === 'http') {
    Object.assign(p, {
      username: n.username || undefined,
      password: n.password || undefined,
      tls: !!n.tls,
      'skip-cert-verify': n.tls ? !!n.allowInsecure : undefined,
    });
  }
  return prune(p);
}

function buildClashConfig(nodes) {
  const proxies = nodes.map(clashProxy);
  const names = proxies.map((p) => p.name);
  const groups = [
    { name: '🚀 节点选择', type: 'select', proxies: ['♻️ 自动选择'].concat(names, ['DIRECT']) },
    { name: '♻️ 自动选择', type: 'url-test', url: 'http://www.gstatic.com/generate_204', interval: 300, tolerance: 50, proxies: names },
  ];
  const config = {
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
      fallback: ['https://1.1.1.1/dns-query', 'https://dns.google/dns-query'],
    },
    proxies,
    'proxy-groups': groups,
    rules: [
      'DOMAIN-SUFFIX,local,DIRECT',
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
      'IP-CIDR6,::1/128,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT',
      'MATCH,🚀 节点选择',
    ],
  };
  return yaml.dump(prune(config), { lineWidth: -1, noRefs: true });
}

// ---------------------------------------------------------------- V2RayN 渲染

function toV2rayUri(n) {
  const name = encodeURIComponent(n.name);
  const hostPart = n.server.includes(':') && !n.server.startsWith('[') ? `[${n.server}]` : n.server;
  if (n.type === 'vmess') {
    const v = {
      v: '2',
      ps: n.name,
      add: n.server,
      port: String(n.port),
      id: n.uuid,
      aid: String(n.alterId || 0),
      scy: 'auto',
      net: n.network,
      type: 'none',
      host: n.host || (n.tls ? n.sni || '' : ''),
      path: n.network === 'grpc' ? n.serviceName || '' : n.path || '',
      tls: n.tls ? 'tls' : '',
      sni: n.sni || '',
      alpn: n.alpn.join(',') || '',
      fp: n.fingerprint || '',
    };
    return `vmess://${Buffer.from(JSON.stringify(v), 'utf8').toString('base64')}`;
  }
  if (n.type === 'vless') {
    const q = {
      encryption: 'none',
      security: n.tls ? (n.realityPublicKey ? 'reality' : 'tls') : 'none',
      sni: n.sni || undefined,
      fp: n.fingerprint || (n.realityPublicKey ? 'chrome' : undefined),
      pbk: n.realityPublicKey || undefined,
      sid: n.realityShortId || undefined,
      flow: n.flow || undefined,
      type: n.network,
      host: n.host || undefined,
      path: n.network === 'grpc' ? undefined : n.path || undefined,
      serviceName: n.network === 'grpc' ? n.serviceName || '' : undefined,
      alpn: n.alpn.join(',') || undefined,
      allowInsecure: n.allowInsecure ? 1 : undefined,
    };
    return `vless://${n.uuid}@${hostPart}:${n.port}?${qs(q)}#${name}`;
  }
  if (n.type === 'trojan') {
    const q = {
      security: 'tls',
      sni: n.sni || n.server,
      type: n.network,
      path: n.network === 'grpc' ? undefined : n.path || undefined,
      serviceName: n.network === 'grpc' ? n.serviceName || '' : undefined,
      host: n.host || undefined,
      alpn: n.alpn.join(',') || undefined,
      allowInsecure: n.allowInsecure ? 1 : undefined,
    };
    return `trojan://${encodeURIComponent(n.password)}@${hostPart}:${n.port}?${qs(q)}#${name}`;
  }
  if (n.type === 'ss') {
    const userinfo = Buffer.from(`${n.method}:${n.password}`, 'utf8').toString('base64url');
    return `ss://${userinfo}@${hostPart}:${n.port}#${name}`;
  }
  if (n.type === 'hysteria2') {
    const q = {
      sni: n.sni || n.server,
      insecure: n.allowInsecure ? 1 : undefined,
      obfs: n.obfs || undefined,
      'obfs-password': n.obfs ? n.obfsPassword || undefined : undefined,
      alpn: n.alpn.join(',') || undefined,
    };
    return `hysteria2://${encodeURIComponent(n.password)}@${hostPart}:${n.port}/?${qs(q)}#${name}`;
  }
  if (n.type === 'tuic') {
    const q = {
      sni: n.sni || n.server,
      alpn: n.alpn.length ? n.alpn.join(',') : 'h3',
      congestion_control: n.congestion || 'bbr',
      udp_relay_mode: n.udpRelayMode || 'native',
      allow_insecure: n.allowInsecure ? 1 : undefined,
    };
    return `tuic://${n.uuid}:${encodeURIComponent(n.password)}@${hostPart}:${n.port}/?${qs(q)}#${name}`;
  }
  const scheme = n.type === 'http' ? 'http' : 'socks5';
  const auth = n.username ? `${encodeURIComponent(n.username)}${n.password ? `:${encodeURIComponent(n.password)}` : ''}@` : '';
  return `${scheme}://${auth}${hostPart}:${n.port}#${name}`;
}

function buildV2rayText(nodes) {
  return nodes.map(toV2rayUri).join('\n') + '\n';
}

// ---------------------------------------------------------------- sing-box 渲染

function singboxVersionTuple(target) {
  const m = /^(\d+)(?:\.(\d+))?/.exec(String(target));
  if (!m) return [1, 12];
  return [Number(m[1]), Number(m[2] || 0)];
}

function buildSingboxConfig(nodes, target = SINGBOX_TARGET) {
  const [maj, min] = singboxVersionTuple(target);
  const legacy = maj < 1 || (maj === 1 && min < 11);

  // tag 需要全局唯一，且不能与内置出站标签冲突
  const usedTags = new Set(RESERVED_TAGS);
  const nodeTags = nodes.map((n) => {
    const base = n.name;
    let tag = base;
    let i = 2;
    while (usedTags.has(tag)) { tag = `${base} #${i}`; i += 1; }
    usedTags.add(tag);
    return tag;
  });

  const outbounds = [];
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const n = nodes[idx];
    const tag = nodeTags[idx];
    const o = {
      type: n.type === 'ss' ? 'shadowsocks' : n.type === 'socks5' ? 'socks' : n.type,
      tag,
      server: n.server,
      server_port: n.port,
    };
    const tls = n.tls
      ? (() => {
        const t = { enabled: true, server_name: n.sni || n.server };
        if (n.allowInsecure) t.insecure = true;
        if (n.alpn.length) t.alpn = n.alpn.slice();
        if (n.fingerprint) t.utls = { enabled: true, fingerprint: n.fingerprint };
        if (n.realityPublicKey) {
          t.reality = { enabled: true, public_key: n.realityPublicKey, short_id: n.realityShortId || '' };
          t.utls = { enabled: true, fingerprint: n.fingerprint || 'chrome' };
        }
        return t;
      })()
      : undefined;
    const transport = (() => {
      if (n.network === 'ws') {
        const t = { type: 'ws', path: n.path || '/' };
        if (n.host) t.headers = { Host: n.host };
        return t;
      }
      if (n.network === 'grpc') return { type: 'grpc', service_name: n.serviceName || '' };
      if (n.network === 'h2') return { type: 'http', host: n.host ? [n.host] : undefined, path: n.path || '/' };
      return undefined;
    })();

    if (n.type === 'vmess') {
      Object.assign(o, { uuid: n.uuid, security: 'auto', alter_id: n.alterId || 0, tls, transport });
    } else if (n.type === 'vless') {
      Object.assign(o, { uuid: n.uuid, tls, transport });
      if (n.flow) o.flow = n.flow;
    } else if (n.type === 'trojan') {
      Object.assign(o, { password: n.password, tls, transport });
    } else if (n.type === 'ss') {
      Object.assign(o, { method: n.method, password: n.password });
    } else if (n.type === 'hysteria2') {
      Object.assign(o, { password: n.password, tls: tls || { enabled: true, server_name: n.sni || n.server } });
      if (n.obfs) o.obfs = { type: 'salamander', password: n.obfsPassword || '' };
      if (n.upMbps) o.up_mbps = n.upMbps;
      if (n.downMbps) o.down_mbps = n.downMbps;
    } else if (n.type === 'tuic') {
      Object.assign(o, {
        uuid: n.uuid,
        password: n.password,
        congestion_control: n.congestion || 'bbr',
        udp_relay_mode: n.udpRelayMode || 'native',
        tls: tls || { enabled: true, server_name: n.sni || n.server, alpn: ['h3'] },
      });
    } else if (n.type === 'socks5' || n.type === 'http') {
      Object.assign(o, { version: n.type === 'socks5' ? '5' : undefined, username: n.username || undefined, password: n.password || undefined });
      if (n.type === 'http' && tls) o.tls = tls;
    }
    outbounds.push(prune(o));
  }

  const outTags = outbounds.map((o) => o.tag);
  outbounds.push({ type: 'selector', tag: 'proxy', outbounds: ['auto'].concat(outTags), default: 'auto', interrupt_exist_connections: true });
  outbounds.push({ type: 'urltest', tag: 'auto', outbounds: outTags, url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 });
  outbounds.push({ type: 'direct', tag: 'direct' });
  if (legacy) outbounds.push({ type: 'dns', tag: 'dns-out' });

  const dns = legacy
    ? { servers: ['https://1.1.1.1/dns-query', '223.5.5.5'] }
    : {
      servers: [
        { tag: 'dns-remote', address: 'https://1.1.1.1/dns-query', detour: 'proxy' },
        { tag: 'dns-local', address: 'local', detour: 'direct' },
      ],
      rules: [{ outbound: 'any', server: 'dns-local' }],
      final: 'dns-remote',
    };

  const inbound = legacy
    ? { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080, sniff: true }
    : { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 };

  const routeRules = legacy
    ? [{ protocol: 'dns', outbound: 'dns-out' }, { ip_is_private: true, outbound: 'direct' }]
    : [{ action: 'sniff' }, { protocol: 'dns', action: 'hijack-dns' }, { ip_is_private: true, outbound: 'direct' }];

  return prune({
    log: { level: 'info', timestamp: true },
    dns,
    inbounds: [inbound],
    outbounds,
    route: { rules: routeRules, final: 'proxy', auto_detect_interface: true },
    experimental: { cache_file: { enabled: true } },
  });
}

// ---------------------------------------------------------------- 格式校验

function validateClashText(text) {
  const errors = [];
  const warnings = [];
  let doc;
  try {
    doc = yaml.load(text);
  } catch (e) {
    return { ok: false, errors: [`YAML 解析失败：${e.message}`], warnings };
  }
  if (!doc || typeof doc !== 'object') return { ok: false, errors: ['YAML 根节点不是对象'], warnings };
  if (!Array.isArray(doc.proxies) || !doc.proxies.length) errors.push('proxies 为空');
  if (!Array.isArray(doc['proxy-groups']) || !doc['proxy-groups'].length) errors.push('proxy-groups 为空');
  const names = new Set((doc.proxies || []).map((p) => p && p.name));
  for (const g of doc['proxy-groups'] || []) {
    for (const ref of g.proxies || []) {
      if (ref !== 'DIRECT' && ref !== 'REJECT' && !names.has(ref) && !(doc['proxy-groups'] || []).some((x) => x.name === ref)) {
        errors.push(`代理组 ${g.name} 引用了不存在的节点：${ref}`);
      }
    }
  }
  const lastRule = (doc.rules || [])[doc.rules ? doc.rules.length - 1 : 0];
  if (!lastRule || !String(lastRule).startsWith('MATCH')) warnings.push('最后一条规则不是 MATCH，兜底策略可能缺失');
  return { ok: errors.length === 0, errors, warnings };
}

function validateV2rayText(plain) {
  const errors = [];
  const warnings = [];
  const lines = String(plain).split('\n').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) errors.push('订阅内容为空');
  for (const line of lines) {
    if (!/^(vmess|vless|trojan|ss|hysteria2|tuic|socks5|socks|http):\/\//i.test(line)) {
      errors.push(`无法识别的分享链接：${line.slice(0, 32)}…`);
      continue;
    }
    if (line.startsWith('vmess://')) {
      try {
        const obj = JSON.parse(Buffer.from(line.slice(8), 'base64').toString('utf8'));
        if (!obj.add || !obj.port || !obj.id) errors.push('VMess 链接缺少 add/port/id 字段');
      } catch (_) {
        errors.push('VMess base64 解码失败');
      }
    }
  }
  if (lines.length && lines.length !== lines.filter((l) => l.includes('#')).length) warnings.push('部分节点缺少备注名');
  return { ok: errors.length === 0, errors, warnings };
}

function validateSingboxConfig(cfg) {
  const errors = [];
  const warnings = [];
  if (!cfg || typeof cfg !== 'object') return { ok: false, errors: ['配置为空'], warnings };
  const obs = Array.isArray(cfg.outbounds) ? cfg.outbounds : [];
  if (!obs.length) errors.push('outbounds 为空');
  const tags = new Set();
  for (const o of obs) {
    if (!o || typeof o !== 'object') { errors.push('存在非法 outbound'); continue; }
    if (!o.tag) errors.push('存在缺少 tag 的 outbound');
    else if (tags.has(o.tag)) errors.push(`outbound tag 重复：${o.tag}`);
    else tags.add(o.tag);
    if (!o.type) errors.push(`outbound ${o.tag || '?'} 缺少 type`);
  }
  for (const o of obs) {
    if (o.type === 'selector' || o.type === 'urltest') {
      if (!Array.isArray(o.outbounds) || !o.outbounds.length) errors.push(`${o.tag} 缺少 outbounds 列表`);
      else for (const t of o.outbounds) if (!tags.has(t)) errors.push(`${o.tag} 引用了不存在的 tag：${t}`);
    }
    if (['vmess', 'vless', 'trojan', 'shadowsocks', 'hysteria2', 'tuic', 'socks', 'http'].includes(o.type)) {
      if (!o.server) errors.push(`${o.tag} 缺少 server`);
      if (!Number.isInteger(o.server_port)) errors.push(`${o.tag} 的 server_port 不是整数`);
      if (o.tls && typeof o.tls !== 'object') errors.push(`${o.tag} 的 tls 结构不合法`);
      if (o.transport && !['ws', 'grpc', 'http', 'quic', 'httpupgrade'].includes(o.transport.type)) {
        errors.push(`${o.tag} 的 transport.type 不受支持：${o.transport.type}`);
      }
      if (o.type === 'vless' && !o.uuid) errors.push(`${o.tag} 缺少 uuid`);
      if (o.type === 'vmess' && !o.uuid) errors.push(`${o.tag} 缺少 uuid`);
      if (o.type === 'shadowsocks' && (!o.method || !o.password)) errors.push(`${o.tag} 缺少 method/password`);
      if (o.type === 'trojan' && !o.password) errors.push(`${o.tag} 缺少 password`);
      if ((o.type === 'hysteria2' || o.type === 'tuic') && !o.password) errors.push(`${o.tag} 缺少 password`);
    }
  }
  if (!cfg.route || typeof cfg.route !== 'object') errors.push('缺少 route 配置');
  else {
    if (!cfg.route.final) errors.push('route.final 缺失');
    else if (!tags.has(cfg.route.final)) errors.push(`route.final 指向不存在的 outbound：${cfg.route.final}`);
    for (const r of cfg.route.rules || []) {
      if (r.outbound && r.outbound !== 'any' && !tags.has(r.outbound)) errors.push(`路由规则引用了不存在的 outbound：${r.outbound}`);
    }
  }
  if (!Array.isArray(cfg.inbounds) || !cfg.inbounds.length) errors.push('缺少 inbounds');
  return { ok: errors.length === 0, errors, warnings };
}

// ---------------------------------------------------------------- 订阅渲染入口

function normalizeTarget(raw, req) {
  if (!raw) {
    const accept = String((req && req.headers['accept']) || '').toLowerCase();
    if (!DEFAULT_TARGET && accept.includes('clash')) return 'clash';
    return TARGETS.includes(DEFAULT_TARGET) ? DEFAULT_TARGET : 'clash';
  }
  const t = String(raw).trim().toLowerCase();
  if (['clash', 'clash-meta', 'mihomo', 'meta'].includes(t)) return 'clash';
  if (['v2rayn', 'v2ray', 'v2rayng', 'base64'].includes(t)) return 'v2rayn';
  if (['singbox', 'sing-box', 'sb'].includes(t)) return 'singbox';
  return null;
}

function renderSubscription(target, nodes) {
  const list = uniqueNames(nodes);
  if (target === 'clash') {
    const text = buildClashConfig(list);
    return { contentType: 'text/yaml; charset=utf-8', filename: 'clash.yaml', body: text, validation: validateClashText(text) };
  }
  if (target === 'v2rayn') {
    const plain = buildV2rayText(list);
    const body = Buffer.from(plain, 'utf8').toString('base64');
    return { contentType: 'text/plain; charset=utf-8', filename: 'v2rayn.txt', body, plain, validation: validateV2rayText(plain) };
  }
  const cfg = buildSingboxConfig(list);
  return {
    contentType: 'application/json; charset=utf-8',
    filename: 'singbox.json',
    body: JSON.stringify(cfg, null, 2),
    validation: validateSingboxConfig(cfg),
  };
}

// ---------------------------------------------------------------- 导入导出

function fromClashProxy(p) {
  if (!p || typeof p !== 'object') return null;
  const type = String(p.type || '').toLowerCase();
  const normalizedType = type === 'socks' ? 'socks5' : type;
  if (!NODE_TYPES.includes(normalizedType)) return { _unsupported: type };
  const wsOpts = p['ws-opts'] || {};
  const grpcOpts = p['grpc-opts'] || {};
  const h2Opts = p['h2-opts'] || {};
  const reality = p['reality-opts'] || {};
  return {
    name: p.name,
    type: normalizedType,
    server: p.server,
    port: p.port,
    uuid: p.uuid,
    password: p.password,
    username: p.username,
    method: p.cipher,
    network: p.network || 'tcp',
    path: wsOpts.path || h2Opts.path || '',
    host: (wsOpts.headers && wsOpts.headers.Host) || (Array.isArray(h2Opts.host) && h2Opts.host[0]) || p.host || '',
    serviceName: grpcOpts['grpc-service-name'] || '',
    tls: !!(p.tls || reality['public-key']),
    sni: p.servername || p.sni || '',
    alpn: p.alpn || [],
    fingerprint: p['client-fingerprint'] || '',
    allowInsecure: !!p['skip-cert-verify'],
    flow: p.flow || '',
    realityPublicKey: reality['public-key'] || '',
    realityShortId: reality['short-id'] || '',
    alterId: p.alterId || 0,
    obfs: p.obfs || '',
    obfsPassword: p['obfs-password'] || '',
    congestion: p['congestion-controller'] || 'bbr',
    udpRelayMode: p['udp-relay-mode'] || 'native',
    upMbps: parseInt(p.up, 10) || 0,
    downMbps: parseInt(p.down, 10) || 0,
    enabled: true,
  };
}

function looksNative(item) {
  if (!item || typeof item !== 'object') return false;
  // 同时出现在两种格式中的字段（name/type/server/port/uuid/password/network/path/host 等）不参与判定
  const clashOnlyKeys = [
    'ws-opts', 'grpc-opts', 'reality-opts', 'h2-opts', 'http-opts',
    'servername', 'cipher', 'skip-cert-verify', 'obfs-password',
    'udp-relay-mode', 'congestion-controller', 'client-fingerprint',
  ];
  return !clashOnlyKeys.some((k) => item[k] !== undefined);
}

function parseImport(input, format) {
  let raw = input;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) throw badRequest(400, 'empty_input', '导入内容为空');
    if (format !== 'yaml') {
      try {
        raw = JSON.parse(text);
      } catch (_) {
        raw = null;
      }
    }
    if (raw === null || format === 'yaml') {
      try {
        raw = yaml.load(text);
      } catch (e) {
        throw badRequest(400, 'invalid_yaml', `YAML 解析失败：${e.message}`);
      }
    }
  }
  let items = [];
  let mode = 'auto';
  if (Array.isArray(raw)) items = raw;
  else if (raw && Array.isArray(raw.proxies)) { items = raw.proxies; mode = 'clash'; }
  else if (raw && Array.isArray(raw.nodes)) { items = raw.nodes; mode = 'native'; }
  else if (raw && (raw.type || raw.server)) items = [raw];
  else throw badRequest(400, 'unsupported_format', '无法识别的导入内容，请提供 nodes 数组、proxies 数组或单个节点对象');

  const accepted = [];
  const skipped = [];
  for (const item of items) {
    const converted = mode === 'clash' ? fromClashProxy(item)
      : mode === 'native' ? item
        : (looksNative(item) ? item : fromClashProxy(item));
    if (converted && converted._unsupported) {
      skipped.push({ reason: `不支持的协议：${converted._unsupported}`, name: item && item.name });
      continue;
    }
    const node = normalizeNode(converted, null);
    if (!node) { skipped.push({ reason: '条目不是对象', name: null }); continue; }
    const v = validateNode(node);
    if (!v.ok) { skipped.push({ reason: v.errors.join('; '), name: node.name }); continue; }
    accepted.push(node);
  }
  return { nodes: accepted, skipped };
}

// ---------------------------------------------------------------- HTTP 工具

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    Server: `subdock/${VERSION}`,
  }, headers));
  res.end(buf);
}

function json(res, code, obj, headers = {}) {
  send(res, code, JSON.stringify(obj, null, 2), Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
}

function badRequest(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(badRequest(413, 'body_too_large', '请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const ct = String(req.headers['content-type'] || '');
  if (!/^application\/json/i.test(ct)) throw badRequest(415, 'unsupported_media_type', '请求必须是 application/json');
  const raw = (await readBody(req)).trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    throw badRequest(400, 'invalid_json', 'JSON 解析失败');
  }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  if (A.length !== B.length) return false;
  return crypto.timingSafeEqual(A, B);
}

// ---------------------------------------------------------------- 鉴权

const generatedPassword = effectivePassword ? null : crypto.randomBytes(9).toString('base64url');
const passwordDigest = crypto.createHash('sha256').update(effectivePassword || generatedPassword).digest();

const loginHits = new Map();

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

/** 只统计失败次数：成功登录会清零，避免正常用户被自己锁住 */
function loginBlocked(ip) {
  const rec = loginHits.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.at > LOGIN_WINDOW_MS) {
    loginHits.delete(ip);
    return false;
  }
  return rec.n >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(ip) {
  if (loginHits.size > 5000) loginHits.clear();
  const now = Date.now();
  const rec = loginHits.get(ip);
  if (!rec || now - rec.at > LOGIN_WINDOW_MS) loginHits.set(ip, { at: now, n: 1 });
  else rec.n += 1;
}

function signSession(exp) {
  const payload = Buffer.from(JSON.stringify({ e: exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', state.settings.secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(value) {
  if (!value || typeof value !== 'string') return false;
  const i = value.lastIndexOf('.');
  if (i <= 0) return false;
  const payload = value.slice(0, i);
  const sig = value.slice(i + 1);
  const expect = crypto.createHmac('sha256', state.settings.secret).update(payload).digest('base64url');
  if (!safeEqual(sig, expect)) return false;
  try {
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number(obj.e) > Date.now();
  } catch (_) {
    return false;
  }
}

function authed(req) {
  if (ADMIN_API_TOKEN) {
    const h = String(req.headers.authorization || '');
    if (h.startsWith('Bearer ') && safeEqual(h.slice(7).trim(), ADMIN_API_TOKEN)) return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  return verifySession(cookies.sd_session);
}

function setSessionCookie(req, res, exp) {
  const cookie = [
    `sd_session=${signSession(exp)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor((exp - Date.now()) / 1000)}`,
  ];
  if (publicBase(req).startsWith('https://')) cookie.push('Secure');
  res.setHeader('Set-Cookie', cookie.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'sd_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (x) return x.slice(0, 64);
  }
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 64);
}

function requestHost(req) {
  let host = '';
  if (TRUST_PROXY) host = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  if (!host) host = String(req.headers.host || '').trim();
  if (!/^[A-Za-z0-9.\-:[\]]{1,253}$/.test(host)) return '';
  return host;
}

function requestProto(req) {
  if (TRUST_PROXY) {
    const p = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (p === 'https' || p === 'http') return p;
  }
  return req.socket.encrypted ? 'https' : 'http';
}

function publicBase(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const host = requestHost(req);
  if (!host) return `http://127.0.0.1:${PORT}`;
  const bare = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0].toLowerCase();
  if (ALLOWED_HOSTS.length && !ALLOWED_HOSTS.includes(bare)) return `http://127.0.0.1:${PORT}`;
  return `${requestProto(req)}://${host}`;
}

// ---------------------------------------------------------------- 访问日志

function addLog(token, providedToken, target, status, req) {
  const entry = {
    at: nowIso(),
    tokenId: token ? token.id : null,
    tokenName: token ? token.name : null,
    tokenHint: maskToken(token ? token.token : providedToken),
    target,
    status,
    ip: clientIp(req),
    ua: String(req.headers['user-agent'] || '').slice(0, 120),
  };
  state.logs.unshift(entry);
  if (state.logs.length > LOG_MAX) state.logs.length = LOG_MAX;
  if (token) {
    token.lastUsedAt = entry.at;
    token.hits = Number(token.hits || 0) + 1;
  }
  return entry;
}

function maskToken(token) {
  const t = String(token || '');
  if (t.length <= 8) return t ? '****' : '';
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}

// ---------------------------------------------------------------- 订阅入口

async function handleSubscription(req, res, url) {
  const m = /^\/sub\/([A-Za-z0-9_-]{8,128})$/.exec(url.pathname);
  if (!m) return json(res, 404, { error: 'not_found', message: '订阅地址无效' });
  const provided = m[1];
  const targetRaw = url.searchParams.get('target');
  const target = normalizeTarget(targetRaw, req);
  if (!target) {
    return json(res, 400, { error: 'unsupported_target', message: `不支持的 target，可选：${TARGETS.join(' / ')}` });
  }
  const token = state.tokens.find((t) => t.token && safeEqual(t.token, provided));
  if (!token) {
    addLog(null, provided, target, 404, req);
    await queueSave().catch(() => {});
    return json(res, 404, { error: 'invalid_token', message: '订阅令牌不存在' });
  }
  if (token.revokedAt) {
    addLog(token, provided, target, 403, req);
    await queueSave().catch(() => {});
    return json(res, 403, { error: 'token_revoked', message: '订阅令牌已撤销' });
  }
  if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) {
    addLog(token, provided, target, 403, req);
    await queueSave().catch(() => {});
    return json(res, 403, { error: 'token_expired', message: '订阅令牌已过期' });
  }

  const nodes = state.nodes.filter((n) => n.enabled !== false);
  if (!nodes.length) {
    addLog(token, provided, target, 503, req);
    await queueSave().catch(() => {});
    return json(res, 503, { error: 'no_nodes', message: '没有可用的节点，请先在管理后台添加并启用节点' });
  }

  const rendered = renderSubscription(target, nodes);
  addLog(token, provided, target, 200, req);
  await queueSave().catch(() => {});

  // HTTP 头必须是 ASCII：中文名走 RFC 5987 的 filename*，另给 ASCII 兜底名
  const ext = rendered.filename.split('.').pop();
  const display = String(token.name || 'sub').slice(0, 32);
  const asciiName = display.replace(/[^\x20-\x7e]/g, '').replace(/["\\;]/g, '').trim() || 'sub';
  const encodedName = encodeURIComponent(`${display}.${ext}`).replace(/'/g, '%27');
  send(res, 200, rendered.body, {
    'Content-Type': rendered.contentType,
    'Content-Disposition': `inline; filename="${asciiName}.${ext}"; filename*=UTF-8''${encodedName}`,
    'Profile-Update-Interval': '12',
  });
}

// ---------------------------------------------------------------- 管理 API

async function handleApi(req, res, url) {
  const method = req.method.toUpperCase();
  const p = url.pathname.replace(/\/+$/, '') || '/api';

  if (p === '/api/login' && method === 'POST') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return json(res, 429, { error: 'too_many_attempts', message: '尝试次数过多，请 5 分钟后再试' });
    const body = await readJson(req);
    const digest = crypto.createHash('sha256').update(String(body.password || '')).digest();
    if (!crypto.timingSafeEqual(digest, passwordDigest)) {
      recordLoginFailure(ip);
      addLog(null, null, 'login', 401, req);
      warn(`登录失败 ip=${ip}`);
      return json(res, 401, { error: 'invalid_password', message: '密码错误' });
    }
    loginHits.delete(ip);
    const exp = Date.now() + SESSION_TTL_MS;
    setSessionCookie(req, res, exp);
    log(`登录成功 ip=${ip}`);
    return json(res, 200, { ok: true, expiresAt: new Date(exp).toISOString() });
  }

  if (p === '/api/logout' && method === 'POST') {
    clearSessionCookie(res);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/session' && method === 'GET') {
    if (!authed(req)) return json(res, 200, { authed: false, version: VERSION });
    return json(res, 200, {
      authed: true,
      version: VERSION,
      storage: store.kind,
      dataPath: store.describe(),
      baseUrl: publicBase(req),
      baseUrlFixed: !!PUBLIC_BASE_URL,
      trustProxy: TRUST_PROXY,
      singboxTarget: SINGBOX_TARGET,
      defaultTarget: DEFAULT_TARGET,
      uptime: Math.round((Date.now() - STARTED_AT) / 1000),
      counts: {
        nodes: state.nodes.length,
        enabledNodes: state.nodes.filter((n) => n.enabled !== false).length,
        tokens: state.tokens.length,
        activeTokens: state.tokens.filter((t) => !t.revokedAt && (!t.expiresAt || Date.parse(t.expiresAt) > Date.now())).length,
        logs: state.logs.length,
      },
      generatedPassword: generatedPassword ? '(已打印到容器日志)' : null,
    });
  }

  if (!authed(req)) return json(res, 401, { error: 'unauthorized', message: '请先登录' });

  if (p === '/api/state' && method === 'GET') {
    return json(res, 200, { nodes: state.nodes, tokens: state.tokens.map(publicToken) });
  }

  if (p === '/api/nodes' && method === 'GET') return json(res, 200, { nodes: state.nodes });

  if (p === '/api/nodes' && method === 'POST') {
    const body = await readJson(req);
    const node = normalizeNode(body.node || body, null);
    const v = validateNode(node);
    if (!v.ok) return json(res, 400, { error: 'invalid_node', message: v.errors.join('；'), details: v });
    state.nodes.push(node);
    await queueSave();
    log(`新增节点 ${node.name} (${node.type})`);
    return json(res, 201, { node, warnings: v.warnings });
  }

  const nodeMatch = /^\/api\/nodes\/([^/]+)$/.exec(p);
  if (nodeMatch) {
    const idx = state.nodes.findIndex((n) => n.id === nodeMatch[1]);
    if (idx < 0) return json(res, 404, { error: 'node_not_found', message: '节点不存在' });
    if (method === 'GET') return json(res, 200, { node: state.nodes[idx] });
    if (method === 'PUT' || method === 'PATCH') {
      const body = await readJson(req);
      const merged = normalizeNode(body.node || body, state.nodes[idx]);
      const v = validateNode(merged);
      if (!v.ok) return json(res, 400, { error: 'invalid_node', message: v.errors.join('；'), details: v });
      state.nodes[idx] = merged;
      await queueSave();
      log(`更新节点 ${merged.name} (${merged.type})`);
      return json(res, 200, { node: merged, warnings: v.warnings });
    }
    if (method === 'DELETE') {
      const [removed] = state.nodes.splice(idx, 1);
      await queueSave();
      log(`删除节点 ${removed.name}`);
      return json(res, 200, { ok: true });
    }
    return json(res, 405, { error: 'method_not_allowed' });
  }

  if (p === '/api/import' && method === 'POST') {
    const body = await readJson(req);
    const source = body.data !== undefined ? body.data : body;
    const { nodes, skipped } = parseImport(source, String(body.format || 'auto').toLowerCase());
    if (!nodes.length) {
      return json(res, 400, { error: 'nothing_imported', message: '没有可导入的节点', skipped });
    }
    state.nodes.push(...nodes);
    await queueSave();
    log(`导入节点 ${nodes.length} 个，跳过 ${skipped.length} 个`);
    return json(res, 200, { imported: nodes.length, skipped, nodes });
  }

  if (p === '/api/export' && method === 'GET') {
    const format = String(url.searchParams.get('format') || 'json').toLowerCase();
    const enabled = state.nodes.filter((n) => n.enabled !== false);
    if (format === 'json') {
      const doc = { format: 'subdock/nodes', version: 1, exportedAt: nowIso(), nodes: state.nodes };
      return send(res, 200, JSON.stringify(doc, null, 2), {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="nodes.json"',
      });
    }
    if (format === 'yaml') {
      const text = yaml.dump(prune({ proxies: state.nodes.map(clashProxy) }), { lineWidth: -1, noRefs: true });
      return send(res, 200, text, {
        'Content-Type': 'text/yaml; charset=utf-8',
        'Content-Disposition': 'attachment; filename="nodes.yaml"',
      });
    }
    const target = normalizeTarget(format, req);
    if (!target) return json(res, 400, { error: 'unsupported_target', message: `不支持的导出格式：${format}` });
    const rendered = renderSubscription(target, enabled);
    return send(res, 200, rendered.body, {
      'Content-Type': rendered.contentType,
      'Content-Disposition': `attachment; filename="${rendered.filename}"`,
    });
  }

  if (p === '/api/preview' && method === 'GET') {
    const target = normalizeTarget(url.searchParams.get('target'), req);
    if (!target) return json(res, 400, { error: 'unsupported_target', message: `不支持的 target，可选：${TARGETS.join(' / ')}` });
    const enabled = state.nodes.filter((n) => n.enabled !== false);
    if (!enabled.length) return json(res, 200, { target, count: 0, validation: { ok: false, errors: ['没有启用的节点'], warnings: [] }, content: '' });
    const rendered = renderSubscription(target, enabled);
    return json(res, 200, {
      target,
      count: enabled.length,
      validation: rendered.validation,
      content: rendered.body,
      plain: rendered.plain || undefined,
    });
  }

  if (p === '/api/tokens' && method === 'GET') {
    return json(res, 200, { tokens: state.tokens.map(publicToken) });
  }

  if (p === '/api/tokens' && method === 'POST') {
    const body = await readJson(req);
    const token = {
      id: crypto.randomUUID(),
      name: String(body.name || '').trim().slice(0, 64) || `订阅-${state.tokens.length + 1}`,
      token: newTokenString(),
      createdAt: nowIso(),
      expiresAt: resolveExpiry(body),
      revokedAt: null,
      lastUsedAt: null,
      hits: 0,
    };
    state.tokens.push(token);
    await queueSave();
    log(`创建订阅令牌 ${token.name}`);
    return json(res, 201, { token });
  }

  const tokenMatch = /^\/api\/tokens\/([^/]+)(?:\/(rotate|revoke|restore))?$/.exec(p);
  if (tokenMatch) {
    const idx = state.tokens.findIndex((t) => t.id === tokenMatch[1]);
    if (idx < 0) return json(res, 404, { error: 'token_not_found', message: '令牌不存在' });
    const token = state.tokens[idx];
    const action = tokenMatch[2];

    if (method === 'PATCH' && !action) {
      const body = await readJson(req);
      if (body.name !== undefined) token.name = String(body.name).trim().slice(0, 64) || token.name;
      if (body.expireDays !== undefined || body.expiresAt !== undefined) token.expiresAt = resolveExpiry(body);
      await queueSave();
      return json(res, 200, { token });
    }
    if (method === 'DELETE' && !action) {
      state.tokens.splice(idx, 1);
      await queueSave();
      log(`删除订阅令牌 ${token.name}`);
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'rotate') {
      token.token = newTokenString();
      token.revokedAt = null;
      token.lastUsedAt = null;
      token.hits = 0;
      await queueSave();
      log(`轮换订阅令牌 ${token.name}`);
      return json(res, 200, { token });
    }
    if (method === 'POST' && action === 'revoke') {
      token.revokedAt = nowIso();
      await queueSave();
      log(`撤销订阅令牌 ${token.name}`);
      return json(res, 200, { token });
    }
    if (method === 'POST' && action === 'restore') {
      token.revokedAt = null;
      await queueSave();
      return json(res, 200, { token });
    }
    return json(res, 405, { error: 'method_not_allowed' });
  }

  if (p === '/api/logs' && method === 'GET') return json(res, 200, { logs: state.logs });
  if (p === '/api/logs' && method === 'DELETE') {
    state.logs = [];
    await queueSave();
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'not_found', message: '接口不存在' });
}

function newTokenString() {
  return crypto.randomBytes(24).toString('base64url');
}

function resolveExpiry(body) {
  if (body.expiresAt === null || body.expiresAt === '' || body.expireDays === 0) return null;
  if (body.expireDays !== undefined && body.expireDays !== null && body.expireDays !== '') {
    const days = Number(body.expireDays);
    if (!Number.isFinite(days) || days < 0) throw badRequest(400, 'invalid_expiry', '有效期天数不合法');
    if (days === 0) return null;
    return new Date(Date.now() + days * 86400000).toISOString();
  }
  if (body.expiresAt === undefined) return null;
  const ts = Date.parse(String(body.expiresAt));
  if (Number.isNaN(ts)) throw badRequest(400, 'invalid_expiry', '有效期格式不正确');
  return new Date(ts).toISOString();
}

function publicToken(t) {
  const active = !t.revokedAt && (!t.expiresAt || Date.parse(t.expiresAt) > Date.now());
  return Object.assign({}, t, { active });
}

// ---------------------------------------------------------------- 健康检查

function handleHealth(res) {
  json(res, 200, {
    status: 'ok',
    version: VERSION,
    uptime: Math.round((Date.now() - STARTED_AT) / 1000),
    storage: store.kind,
    nodes: state.nodes.length,
    tokens: state.tokens.filter((t) => !t.revokedAt).length,
    time: nowIso(),
  });
}

// ---------------------------------------------------------------- 路由分发

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    return json(res, 400, { error: 'bad_request' });
  }
  try {
    if (url.pathname === '/healthz' || url.pathname === '/health') return handleHealth(res);
    if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, UI_HTML, HTML_HEADERS);
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (url.pathname.startsWith('/sub/')) return await handleSubscription(req, res, url);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return json(res, 404, { error: 'not_found', message: '页面不存在' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) warn(`请求处理失败 ${req.method} ${url.pathname}:`, e.stack || e.message);
    if (!res.headersSent) json(res, status, { error: e.code || 'internal_error', message: status >= 500 ? '服务器内部错误' : e.message });
    else res.end();
    return undefined;
  }
});

const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

// ---------------------------------------------------------------- 管理界面

const UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Subdock · 订阅管理</title>
<style>
  :root{
    --bg:#0a0f1c; --panel:#111a2e; --panel2:#16223a; --line:#25344f;
    --text:#e8eefb; --muted:#8fa3c4; --brand:#5b8cff; --ok:#2dd4a7;
    --warn:#f0b429; --bad:#ff6b6b; --radius:12px;
  }
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;color:var(--text);
    font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    background:radial-gradient(1200px 600px at 8% -12%,#1a2b4f 0%,#0a0f1c 58%) fixed;}
  h1,h2,h3{margin:0;font-weight:650;letter-spacing:.2px}
  a{color:var(--brand)}
  .muted{color:var(--muted)}
  .small{font-size:12px}
  .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .spacer{flex:1}
  .card{background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--line);border-radius:var(--radius);padding:18px}
  button{font:inherit;cursor:pointer;border-radius:9px;border:1px solid var(--line);background:#1b2740;color:var(--text);padding:8px 13px;transition:.15s}
  button:hover{border-color:#37507a;background:#22304d}
  button.primary{background:linear-gradient(180deg,#5b8cff,#3f6fe0);border-color:#4a7bf0;color:#fff;font-weight:600}
  button.primary:hover{filter:brightness(1.07)}
  button.danger{color:#ffb9b9;border-color:#5a2b2b;background:#2a1618}
  button.ghost{background:transparent}
  button.sm{padding:4px 9px;font-size:12px;border-radius:7px}
  input,select,textarea{font:inherit;width:100%;padding:9px 11px;border-radius:9px;border:1px solid var(--line);
    background:#0d1626;color:var(--text);outline:none}
  input:focus,select:focus,textarea:focus{border-color:var(--brand);box-shadow:0 0 0 3px rgba(91,140,255,.14)}
  label{display:block;font-size:12px;color:var(--muted);margin-bottom:14px}
  label>span{display:block;margin-bottom:5px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:0 14px}
  .login{min-height:100vh;display:grid;place-items:center;padding:24px}
  .login .card{width:min(400px,100%);padding:26px}
  .login h1{font-size:22px;margin-bottom:4px}
  .badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 9px;border-radius:999px;
    border:1px solid var(--line);background:#0e1728;color:var(--muted)}
  .dot{width:7px;height:7px;border-radius:50%;background:var(--ok)}
  header.top{display:flex;align-items:center;gap:14px;padding:16px 22px;border-bottom:1px solid var(--line);
    background:rgba(10,15,28,.72);backdrop-filter:blur(8px);position:sticky;top:0;z-index:20}
  header.top h1{font-size:17px}
  nav.tabs{display:flex;gap:4px;padding:10px 22px 0;flex-wrap:wrap}
  nav.tabs button{background:transparent;border:1px solid transparent;color:var(--muted);padding:8px 14px}
  nav.tabs button.on{color:var(--text);background:#16223a;border-color:var(--line)}
  main{padding:18px 22px 60px;max-width:1180px;margin:0 auto}
  section[hidden]{display:none}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:middle}
  th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.4px}
  tr:hover td{background:rgba(255,255,255,.02)}
  .tag{font-size:11px;padding:2px 7px;border-radius:6px;background:#1b2740;border:1px solid var(--line);color:var(--muted)}
  .tag.ok{color:#0b1a14;background:var(--ok);border-color:var(--ok);font-weight:700}
  .tag.off{color:#5c6b85}
  .tag.bad{color:#2a0d0d;background:var(--bad);border-color:var(--bad);font-weight:700}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
  .url{max-width:520px;overflow-wrap:anywhere}
  .modal{position:fixed;inset:0;background:rgba(4,8,16,.72);display:grid;place-items:start center;
    overflow:auto;padding:40px 16px;z-index:50}
  .modal[hidden]{display:none}
  .modal .card{width:min(760px,100%);border-color:#31456a}
  .modal h2{font-size:16px;margin-bottom:16px}
  .sw{display:flex;align-items:center;gap:8px;margin-bottom:14px}
  .sw input{width:auto}
  pre{background:#0b1424;border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto;
    max-height:460px;font-size:12px;line-height:1.5;margin:12px 0 0}
  .toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);background:#16223a;border:1px solid var(--line);
    padding:10px 18px;border-radius:10px;z-index:99;box-shadow:0 12px 30px rgba(0,0,0,.45)}
  .toast[hidden]{display:none}
  .hint{padding:10px 14px;border-radius:10px;border:1px solid #4a3a12;background:#241c08;color:#f2d99b;margin-bottom:16px;font-size:13px}
  .err{color:#ffb3b3}
  .warnbox{color:#f2d99b}
  .empty{padding:28px;text-align:center;color:var(--muted)}
  code{background:#0d1626;border:1px solid var(--line);border-radius:5px;padding:1px 5px;font-size:12px}
</style>
</head>
<body>

<div id="login" class="login" hidden>
  <form class="card" id="login-form">
    <h1>Subdock</h1>
    <p class="muted small">Clash / V2RayN / sing-box 统一订阅服务</p>
    <div style="height:18px"></div>
    <label><span>管理密码</span><input id="login-pw" type="password" autocomplete="current-password" required></label>
    <button class="primary" type="submit" style="width:100%">登录</button>
    <p class="small err" id="login-msg" style="min-height:18px;margin:10px 0 0"></p>
  </form>
</div>

<div id="app" hidden>
  <header class="top">
    <h1>Subdock</h1>
    <span class="badge"><span class="dot"></span><span id="h-storage">-</span></span>
    <span class="badge mono" id="h-base">-</span>
    <span class="spacer"></span>
    <span class="muted small" id="h-counts"></span>
    <button class="ghost sm" id="btn-logout">退出</button>
  </header>
  <nav class="tabs">
    <button data-tab="nodes" class="on">节点</button>
    <button data-tab="tokens">订阅令牌</button>
    <button data-tab="logs">访问日志</button>
    <button data-tab="io">导入导出</button>
    <button data-tab="preview">格式预览</button>
  </nav>
  <main>
    <section id="tab-nodes">
      <div class="row" style="margin-bottom:14px">
        <h2>节点管理</h2>
        <span class="muted small">仅添加你有权使用的服务器配置</span>
        <span class="spacer"></span>
        <button class="primary" id="btn-add-node">+ 新增节点</button>
      </div>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead><tr><th>名称</th><th>协议</th><th>地址</th><th>传输 / TLS</th><th>状态</th><th style="width:170px">操作</th></tr></thead>
          <tbody id="nodes-body"></tbody>
        </table>
        <div id="nodes-empty" class="empty" hidden>还没有节点，点击右上角"新增节点"或用"导入导出"批量导入。</div>
      </div>
    </section>

    <section id="tab-tokens" hidden>
      <div class="row" style="margin-bottom:14px">
        <h2>订阅令牌</h2>
        <span class="muted small">撤销后立即失效；轮换会立即作废旧地址</span>
      </div>
      <form class="card" id="token-form" style="margin-bottom:16px">
        <div class="grid">
          <label><span>备注名称</span><input id="t-name" placeholder="例如 手机 / 办公室"></label>
          <label><span>有效期（天，0 = 永久）</span><input id="t-days" type="number" min="0" max="3650" value="0"></label>
          <label><span>&nbsp;</span><button class="primary" type="submit" style="width:100%">创建令牌</button></label>
        </div>
      </form>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead><tr><th>名称</th><th>令牌</th><th>状态</th><th>到期</th><th>最近访问</th><th style="width:300px">操作</th></tr></thead>
          <tbody id="tokens-body"></tbody>
        </table>
        <div id="tokens-empty" class="empty" hidden>还没有令牌，创建一个即可拿到订阅地址。</div>
      </div>
    </section>

    <section id="tab-logs" hidden>
      <div class="row" style="margin-bottom:14px">
        <h2>访问日志</h2>
        <span class="muted small">最多保留 <span id="log-max">-</span> 条</span>
        <span class="spacer"></span>
        <button class="danger sm" id="btn-clear-logs">清空</button>
      </div>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead><tr><th>时间</th><th>令牌</th><th>格式</th><th>状态</th><th>来源 IP</th><th>UA</th></tr></thead>
          <tbody id="logs-body"></tbody>
        </table>
        <div id="logs-empty" class="empty" hidden>暂无访问记录。</div>
      </div>
    </section>

    <section id="tab-io" hidden>
      <h2 style="margin-bottom:14px">导入导出</h2>
      <div class="card" style="margin-bottom:16px">
        <label><span>导入内容（支持本服务 JSON、Clash YAML 的 proxies 列表）</span>
          <textarea id="io-text" rows="9" placeholder='{"nodes":[...]}  或  proxies:\n  - name: hk-01\n    type: vless\n    server: 1.2.3.4'></textarea>
        </label>
        <div class="row">
          <button class="primary" id="btn-import">导入</button>
          <span class="muted small" id="io-msg"></span>
        </div>
      </div>
      <div class="card">
        <h3 style="font-size:14px;margin-bottom:10px">导出</h3>
        <div class="row">
          <a href="/api/export?format=json"><button class="ghost sm">节点 JSON</button></a>
          <a href="/api/export?format=yaml"><button class="ghost sm">节点 YAML</button></a>
          <a href="/api/export?format=clash"><button class="ghost sm">Clash 配置</button></a>
          <a href="/api/export?format=v2rayn"><button class="ghost sm">V2RayN Base64</button></a>
          <a href="/api/export?format=singbox"><button class="ghost sm">sing-box JSON</button></a>
        </div>
        <p class="muted small" style="margin:12px 0 0">导出按钮走浏览器同源请求，已登录状态下可直接下载。</p>
      </div>
    </section>

    <section id="tab-preview" hidden>
      <div class="row" style="margin-bottom:14px">
        <h2>格式预览与校验</h2>
        <span class="spacer"></span>
        <select id="pv-target" style="width:auto">
          <option value="clash">Clash</option>
          <option value="v2rayn">V2RayN</option>
          <option value="singbox">sing-box</option>
        </select>
        <button class="primary" id="btn-preview">刷新</button>
      </div>
      <div class="card">
        <div id="pv-status" class="muted small">选择格式后点击刷新。</div>
        <pre id="pv-body" hidden></pre>
      </div>
    </section>
  </main>
</div>

<div id="modal" class="modal" hidden>
  <form class="card" id="node-form">
    <h2 id="modal-title">新增节点</h2>
    <div class="grid">
      <label><span>名称</span><input id="f-name" placeholder="例如 香港-01"></label>
      <label><span>协议</span><select id="f-type">
        <option value="vless">VLESS</option><option value="vmess">VMess</option>
        <option value="trojan">Trojan</option><option value="ss">Shadowsocks</option>
        <option value="hysteria2">Hysteria2</option><option value="tuic">TUIC</option>
        <option value="socks5">SOCKS5</option><option value="http">HTTP</option>
      </select></label>
      <label><span>服务器地址</span><input id="f-server" placeholder="1.2.3.4 或 sub.example.com"></label>
      <label><span>端口</span><input id="f-port" type="number" min="1" max="65535" value="443"></label>
    </div>

    <div class="grid">
      <label class="grp" data-g="uuid"><span>UUID</span><input id="f-uuid" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"></label>
      <label class="grp" data-g="user"><span>用户名</span><input id="f-username"></label>
      <label class="grp" data-g="pass"><span>密码</span><input id="f-password" type="password" autocomplete="new-password"></label>
      <label class="grp" data-g="ss"><span>加密方式</span><input id="f-method" value="aes-256-gcm"></label>
    </div>

    <div class="grid grp" data-g="net">
      <label><span>传输方式</span><select id="f-network">
        <option value="tcp">tcp</option><option value="ws">ws</option>
        <option value="grpc">grpc</option><option value="h2">h2</option>
      </select></label>
      <label><span>路径 path</span><input id="f-path" placeholder="/ws"></label>
      <label><span>Host / 伪装域名</span><input id="f-host" placeholder="example.com"></label>
      <label><span>gRPC serviceName</span><input id="f-service"></label>
    </div>

    <div class="grid grp" data-g="tls">
      <label><span>SNI</span><input id="f-sni" placeholder="example.com"></label>
      <label><span>ALPN（逗号分隔）</span><input id="f-alpn" placeholder="h2,http/1.1"></label>
      <label><span>uTLS 指纹</span><input id="f-fingerprint" placeholder="chrome"></label>
      <label class="sw" style="margin-top:22px"><input id="f-tls" type="checkbox"> <span style="margin:0">启用 TLS（trojan/hy2/tuic 默认开启）</span></label>
      <label class="sw" style="margin-top:22px"><input id="f-insecure" type="checkbox"> <span style="margin:0">跳过证书校验</span></label>
    </div>

    <div class="grid grp" data-g="reality">
      <label><span>Reality 公钥 pbk</span><input id="f-pbk"></label>
      <label><span>Reality shortId</span><input id="f-sid"></label>
      <label><span>flow</span><input id="f-flow" placeholder="xtls-rprx-vision"></label>
    </div>

    <div class="grid">
      <label class="grp" data-g="vmess"><span>alterId</span><input id="f-alterid" type="number" min="0" value="0"></label>
      <label class="grp" data-g="hy2"><span>obfs</span><input id="f-obfs" placeholder="salamander"></label>
      <label class="grp" data-g="hy2"><span>obfs 密码</span><input id="f-obfspw"></label>
      <label class="grp" data-g="hy2"><span>上行 Mbps</span><input id="f-up" type="number" min="0" value="0"></label>
      <label class="grp" data-g="hy2"><span>下行 Mbps</span><input id="f-down" type="number" min="0" value="0"></label>
      <label class="grp" data-g="tuic"><span>拥塞控制</span><input id="f-congestion" value="bbr"></label>
      <label class="grp" data-g="tuic"><span>UDP 中继模式</span><input id="f-udp" value="native"></label>
    </div>

    <label class="sw"><input id="f-enabled" type="checkbox" checked> <span style="margin:0">启用该节点</span></label>
    <div class="row">
      <span class="err small" id="form-msg"></span>
      <span class="spacer"></span>
      <button type="button" class="ghost" id="btn-cancel">取消</button>
      <button type="submit" class="primary">保存</button>
    </div>
  </form>
</div>

<div id="toast" class="toast" hidden></div>

<script>
(function(){
  var S = { nodes: [], tokens: [], logs: [], baseUrl: '', baseUrlFixed: false, editing: null, tab: 'nodes' };
  function $(id){ return document.getElementById(id); }
  function esc(v){
    return String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, function(c){
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
    });
  }
  function toast(msg){
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(t._h);
    t._h = setTimeout(function(){ t.hidden = true; }, 2400);
  }
  function errText(e){ return e && e.message ? e.message : String(e); }
  function api(path, opts){
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (opts.body !== undefined){ init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
    return fetch(path, init).then(function(r){
      return r.text().then(function(text){
        var data = text;
        try { data = JSON.parse(text); } catch(_e){}
        if (!r.ok){
          var msg = (data && (data.message || data.error)) || ('HTTP ' + r.status);
          throw new Error(msg);
        }
        return data;
      });
    });
  }
  function fmtTime(iso){
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    function p(n){ return n < 10 ? '0' + n : String(n); }
    return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function copyText(text){
    if (navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){ toast('已复制'); }).catch(function(){ fallbackCopy(text); });
      return;
    }
    fallbackCopy(text);
  }
  function fallbackCopy(text){
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('已复制'); } catch(_e){ toast('复制失败，请手动选择'); }
    document.body.removeChild(ta);
  }
  function baseUrl(){ return (S.baseUrlFixed ? S.baseUrl : (location.origin || S.baseUrl)); }
  function subUrl(token, target){ return baseUrl() + '/sub/' + token + '?target=' + target; }

  // ---------- 登录
  function showLogin(){
    $('login').hidden = false;
    $('app').hidden = true;
    $('login-pw').focus();
  }
  function showApp(){
    $('login').hidden = true;
    $('app').hidden = false;
  }
  $('login-form').addEventListener('submit', function(ev){
    ev.preventDefault();
    $('login-msg').textContent = '';
    api('/api/login', { method: 'POST', body: { password: $('login-pw').value } })
      .then(function(){ $('login-pw').value = ''; boot(); })
      .catch(function(e){ $('login-msg').textContent = errText(e); });
  });
  $('btn-logout').addEventListener('click', function(){
    api('/api/logout', { method: 'POST' }).then(function(){ showLogin(); });
  });

  // ---------- 节点
  function renderNodes(){
    var body = $('nodes-body');
    var rows = S.nodes.map(function(n){
      var tls = n.tls ? 'TLS' : '无 TLS';
      if (n.realityPublicKey) tls = 'REALITY';
      var state = n.enabled === false ? '<span class="tag off">已停用</span>' : '<span class="tag ok">启用</span>';
      return '<tr>' +
        '<td><strong>' + esc(n.name) + '</strong></td>' +
        '<td><span class="tag">' + esc(n.type.toUpperCase()) + '</span></td>' +
        '<td class="mono">' + esc(n.server) + ':' + esc(n.port) + '</td>' +
        '<td class="small muted">' + esc(n.network) + ' / ' + tls + '</td>' +
        '<td>' + state + '</td>' +
        '<td><button class="sm" data-act="edit" data-id="' + esc(n.id) + '">编辑</button> ' +
            '<button class="sm" data-act="toggle" data-id="' + esc(n.id) + '">' + (n.enabled === false ? '启用' : '停用') + '</button> ' +
            '<button class="sm danger" data-act="del" data-id="' + esc(n.id) + '">删除</button></td>' +
      '</tr>';
    });
    body.innerHTML = rows.join('');
    $('nodes-empty').hidden = S.nodes.length > 0;
  }
  $('nodes-body').addEventListener('click', function(ev){
    var btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    var id = btn.getAttribute('data-id');
    var node = S.nodes.filter(function(n){ return n.id === id; })[0];
    if (!node) return;
    var act = btn.getAttribute('data-act');
    if (act === 'edit') openForm(node);
    if (act === 'toggle'){
      api('/api/nodes/' + id, { method: 'PATCH', body: { enabled: node.enabled === false } })
        .then(function(){ toast('已更新'); return loadNodes(); })
        .catch(function(e){ toast(errText(e)); });
    }
    if (act === 'del'){
      if (!window.confirm('确认删除节点 ' + node.name + ' ？')) return;
      api('/api/nodes/' + id, { method: 'DELETE' })
        .then(function(){ toast('已删除'); return loadNodes(); })
        .catch(function(e){ toast(errText(e)); });
    }
  });

  var GROUPS = {
    vmess: ['uuid', 'net', 'tls', 'vmess'],
    vless: ['uuid', 'net', 'tls', 'reality'],
    trojan: ['pass', 'net', 'tls'],
    ss: ['pass', 'ss'],
    hysteria2: ['pass', 'hy2'],
    tuic: ['uuid', 'pass', 'tuic'],
    socks5: ['user', 'pass', 'tls'],
    http: ['user', 'pass', 'tls']
  };
  function applyType(){
    var type = $('f-type').value;
    var need = GROUPS[type] || [];
    var groups = document.querySelectorAll('#node-form .grp');
    for (var i = 0; i < groups.length; i++){
      var g = groups[i].getAttribute('data-g');
      groups[i].style.display = need.indexOf(g) >= 0 ? '' : 'none';
    }
  }
  $('f-type').addEventListener('change', applyType);

  function openForm(node){
    S.editing = node || null;
    $('modal-title').textContent = node ? '编辑节点' : '新增节点';
    $('form-msg').textContent = '';
    var v = node || { type: 'vless', port: 443, network: 'tcp', enabled: true, tls: true, alterId: 0, method: 'aes-256-gcm', congestion: 'bbr', udpRelayMode: 'native' };
    $('f-name').value = v.name || '';
    $('f-type').value = v.type || 'vless';
    $('f-server').value = v.server || '';
    $('f-port').value = v.port || 443;
    $('f-uuid').value = v.uuid || '';
    $('f-username').value = v.username || '';
    $('f-password').value = v.password || '';
    $('f-method').value = v.method || 'aes-256-gcm';
    $('f-network').value = v.network || 'tcp';
    $('f-path').value = v.path || '';
    $('f-host').value = v.host || '';
    $('f-service').value = v.serviceName || '';
    $('f-sni').value = v.sni || '';
    $('f-alpn').value = (v.alpn && v.alpn.join) ? v.alpn.join(',') : (v.alpn || '');
    $('f-fingerprint').value = v.fingerprint || '';
    $('f-pbk').value = v.realityPublicKey || '';
    $('f-sid').value = v.realityShortId || '';
    $('f-flow').value = v.flow || '';
    $('f-alterid').value = v.alterId || 0;
    $('f-obfs').value = v.obfs || '';
    $('f-obfspw').value = v.obfsPassword || '';
    $('f-up').value = v.upMbps || 0;
    $('f-down').value = v.downMbps || 0;
    $('f-congestion').value = v.congestion || 'bbr';
    $('f-udp').value = v.udpRelayMode || 'native';
    $('f-tls').checked = v.tls !== false;
    $('f-insecure').checked = !!v.allowInsecure;
    $('f-enabled').checked = v.enabled !== false;
    applyType();
    $('modal').hidden = false;
  }
  function closeForm(){ $('modal').hidden = true; S.editing = null; }
  $('btn-add-node').addEventListener('click', function(){ openForm(null); });
  $('btn-cancel').addEventListener('click', closeForm);
  $('modal').addEventListener('click', function(ev){ if (ev.target === $('modal')) closeForm(); });

  $('node-form').addEventListener('submit', function(ev){
    ev.preventDefault();
    var payload = {
      name: $('f-name').value.trim(),
      type: $('f-type').value,
      server: $('f-server').value.trim(),
      port: Number($('f-port').value),
      uuid: $('f-uuid').value.trim(),
      username: $('f-username').value.trim(),
      password: $('f-password').value,
      method: $('f-method').value.trim(),
      network: $('f-network').value,
      path: $('f-path').value.trim(),
      host: $('f-host').value.trim(),
      serviceName: $('f-service').value.trim(),
      sni: $('f-sni').value.trim(),
      alpn: $('f-alpn').value.split(',').map(function(x){ return x.trim(); }).filter(Boolean),
      fingerprint: $('f-fingerprint').value.trim(),
      tls: $('f-tls').checked,
      allowInsecure: $('f-insecure').checked,
      flow: $('f-flow').value.trim(),
      realityPublicKey: $('f-pbk').value.trim(),
      realityShortId: $('f-sid').value.trim(),
      alterId: Number($('f-alterid').value) || 0,
      obfs: $('f-obfs').value.trim(),
      obfsPassword: $('f-obfspw').value,
      upMbps: Number($('f-up').value) || 0,
      downMbps: Number($('f-down').value) || 0,
      congestion: $('f-congestion').value.trim() || 'bbr',
      udpRelayMode: $('f-udp').value.trim() || 'native',
      enabled: $('f-enabled').checked
    };
    var req = S.editing
      ? api('/api/nodes/' + S.editing.id, { method: 'PUT', body: payload })
      : api('/api/nodes', { method: 'POST', body: payload });
    req.then(function(res){
      var w = res && res.warnings;
      closeForm();
      toast(w && w.length ? ('已保存，注意：' + w.join('；')) : '已保存');
      return loadNodes();
    }).catch(function(e){ $('form-msg').textContent = errText(e); });
  });

  // ---------- 令牌
  function renderTokens(){
    var body = $('tokens-body');
    body.innerHTML = S.tokens.map(function(t){
      var stateTag = t.revokedAt ? '<span class="tag bad">已撤销</span>'
        : (t.expiresAt && Date.parse(t.expiresAt) <= Date.now()) ? '<span class="tag off">已过期</span>'
        : '<span class="tag ok">有效</span>';
      return '<tr>' +
        '<td><strong>' + esc(t.name) + '</strong><div class="small muted">' + esc(fmtTime(t.createdAt)) + ' 创建</div></td>' +
        '<td class="mono">' + esc(t.token.slice(0, 10)) + '…' + '</td>' +
        '<td>' + stateTag + '</td>' +
        '<td class="small muted">' + (t.expiresAt ? esc(fmtTime(t.expiresAt)) : '永久') + '</td>' +
        '<td class="small muted">' + esc(fmtTime(t.lastUsedAt)) + ' · ' + esc(t.hits || 0) + ' 次</td>' +
        '<td>' +
          '<button class="sm" data-t="clash" data-id="' + esc(t.id) + '">复制 Clash</button> ' +
          '<button class="sm" data-t="v2rayn" data-id="' + esc(t.id) + '">V2RayN</button> ' +
          '<button class="sm" data-t="singbox" data-id="' + esc(t.id) + '">sing-box</button><br>' +
          '<button class="sm" data-a="rotate" data-id="' + esc(t.id) + '">轮换</button> ' +
          (t.revokedAt ? '<button class="sm" data-a="restore" data-id="' + esc(t.id) + '">恢复</button>'
                       : '<button class="sm" data-a="revoke" data-id="' + esc(t.id) + '">撤销</button>') + ' ' +
          '<button class="sm" data-a="del" data-id="' + esc(t.id) + '">删除</button>' +
        '</td>' +
      '</tr>';
    }).join('');
    $('tokens-empty').hidden = S.tokens.length > 0;
  }
  $('tokens-body').addEventListener('click', function(ev){
    var btn = ev.target.closest('button');
    if (!btn) return;
    var id = btn.getAttribute('data-id');
    var t = S.tokens.filter(function(x){ return x.id === id; })[0];
    if (!t) return;
    if (btn.getAttribute('data-t')){
      copyText(subUrl(t.token, btn.getAttribute('data-t')));
      return;
    }
    var a = btn.getAttribute('data-a');
    if (a === 'del'){
      if (!window.confirm('确认删除令牌 ' + t.name + ' ？')) return;
      api('/api/tokens/' + id, { method: 'DELETE' }).then(loadTokens).then(function(){ toast('已删除'); });
      return;
    }
    if (a === 'rotate'){
      if (!window.confirm('轮换后旧订阅地址立即失效，继续？')) return;
      api('/api/tokens/' + id + '/rotate', { method: 'POST' }).then(function(res){
        copyText(subUrl(res.token.token, 'clash'));
        toast('已轮换并复制新的 Clash 地址');
        return loadTokens();
      });
      return;
    }
    if (a === 'revoke' || a === 'restore'){
      api('/api/tokens/' + id + '/' + a, { method: 'POST' }).then(function(){ return loadTokens(); }).then(function(){
        toast(a === 'revoke' ? '已撤销' : '已恢复');
      });
    }
  });
  $('token-form').addEventListener('submit', function(ev){
    ev.preventDefault();
    api('/api/tokens', { method: 'POST', body: { name: $('t-name').value.trim(), expireDays: Number($('t-days').value) || 0 } })
      .then(function(res){
        $('t-name').value = '';
        copyText(subUrl(res.token.token, 'clash'));
        toast('已创建，Clash 订阅地址已复制');
        return loadTokens();
      })
      .catch(function(e){ toast(errText(e)); });
  });

  // ---------- 日志
  function renderLogs(){
    $('logs-body').innerHTML = S.logs.map(function(l){
      var cls = l.status === 200 ? 'ok' : (l.status === 404 ? 'off' : 'bad');
      return '<tr>' +
        '<td class="small muted">' + esc(fmtTime(l.at)) + '</td>' +
        '<td class="small">' + esc(l.tokenName || l.tokenHint || '-') + '</td>' +
        '<td class="small">' + esc(l.target) + '</td>' +
        '<td><span class="tag ' + cls + '">' + esc(l.status) + '</span></td>' +
        '<td class="mono small">' + esc(l.ip) + '</td>' +
        '<td class="small muted">' + esc((l.ua || '').slice(0, 46)) + '</td>' +
      '</tr>';
    }).join('');
    $('logs-empty').hidden = S.logs.length > 0;
  }
  $('btn-clear-logs').addEventListener('click', function(){
    if (!window.confirm('确认清空访问日志？')) return;
    api('/api/logs', { method: 'DELETE' }).then(function(){ return loadLogs(); }).then(function(){ toast('已清空'); });
  });

  // ---------- 导入导出
  $('btn-import').addEventListener('click', function(){
    var text = $('io-text').value;
    if (!text.trim()) { $('io-msg').textContent = '请先粘贴内容'; return; }
    $('io-msg').textContent = '导入中…';
    api('/api/import', { method: 'POST', body: { data: text } })
      .then(function(res){
        var msg = '导入成功 ' + res.imported + ' 个';
        if (res.skipped && res.skipped.length) msg += '，跳过 ' + res.skipped.length + ' 个（' + res.skipped[0].reason + '）';
        $('io-msg').textContent = msg;
        $('io-text').value = '';
        return loadNodes();
      })
      .catch(function(e){ $('io-msg').textContent = '导入失败：' + errText(e); });
  });

  // ---------- 预览
  $('btn-preview').addEventListener('click', function(){
    var target = $('pv-target').value;
    $('pv-status').textContent = '生成中…';
    api('/api/preview?target=' + encodeURIComponent(target))
      .then(function(res){
        var v = res.validation || { ok: false, errors: [], warnings: [] };
        var parts = [];
        parts.push('节点数：' + res.count);
        parts.push(v.ok ? '校验通过' : '校验失败');
        if (v.errors.length) parts.push('错误：' + v.errors.join('；'));
        if (v.warnings.length) parts.push('提示：' + v.warnings.join('；'));
        $('pv-status').textContent = parts.join(' · ');
        $('pv-body').textContent = res.plain || res.content || '';
        $('pv-body').hidden = false;
      })
      .catch(function(e){ $('pv-status').textContent = '失败：' + errText(e); });
  });

  // ---------- 标签页
  function switchTab(name){
    S.tab = name;
    var btns = document.querySelectorAll('nav.tabs button');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('on', btns[i].getAttribute('data-tab') === name);
    var ids = ['nodes', 'tokens', 'logs', 'io', 'preview'];
    for (var j = 0; j < ids.length; j++) $('tab-' + ids[j]).hidden = ids[j] !== name;
  }
  document.querySelector('nav.tabs').addEventListener('click', function(ev){
    var btn = ev.target.closest('button[data-tab]');
    if (btn) switchTab(btn.getAttribute('data-tab'));
  });

  // ---------- 数据加载
  function loadNodes(){
    return api('/api/nodes').then(function(res){ S.nodes = res.nodes || []; renderNodes(); });
  }
  function loadTokens(){
    return api('/api/tokens').then(function(res){ S.tokens = res.tokens || []; renderTokens(); });
  }
  function loadLogs(){
    return api('/api/logs').then(function(res){ S.logs = res.logs || []; renderLogs(); });
  }
  function boot(){
    api('/api/session').then(function(s){
      if (!s.authed){ showLogin(); return; }
      showApp();
      S.baseUrl = s.baseUrl;
      S.baseUrlFixed = !!s.baseUrlFixed;
      $('h-storage').textContent = s.storage + ' · ' + (s.dataPath || '');
      $('h-base').textContent = (S.baseUrlFixed ? s.baseUrl : baseUrl());
      var c = s.counts || {};
      $('h-counts').textContent = '节点 ' + (c.enabledNodes || 0) + '/' + (c.nodes || 0) + ' · 令牌 ' + (c.activeTokens || 0) + ' · v' + s.version;
      if (!S.baseUrlFixed && (!location.origin || location.origin.indexOf('http') !== 0)){
        toast('提示：请通过 HTTP(S) 访问，或设置 PUBLIC_BASE_URL');
      }
      return Promise.all([loadNodes(), loadTokens(), loadLogs()]);
    }).catch(function(e){ $('login-msg').textContent = errText(e); showLogin(); });
  }
  boot();
})();
</script>
</body>
</html>`;

// ---------------------------------------------------------------- 启动

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭服务…`);
  setTimeout(() => process.exit(0), 8000).unref();
  server.close();
  try { await saveChain; } catch (_) { /* ignore */ }
  try { await store.close(); } catch (_) { /* ignore */ }
  log('已停止');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function main() {
  try {
    await store.init();
  } catch (e) {
    warn(`存储初始化失败（${store.kind}）：${e.message}`);
    process.exit(1);
  }
  const raw = await store.load();
  state = normalizeState(raw);
  if (!raw) {
    await queueSave();
    log('初始化新的状态文件');
  }

  log(`storage=${store.kind} path=${store.describe()} port=${PORT} trustProxy=${TRUST_PROXY}`);

  if (generatedPassword) {
    warn('====================================================');
    warn(usingPlaceholderPassword
      ? ' ADMIN_PASSWORD 仍是示例占位符，已忽略并生成临时管理密码：'
      : ' 未设置 ADMIN_PASSWORD，已生成临时管理密码：');
    warn(`   ${generatedPassword}`);
    warn(' 该密码仅在本次进程有效，请设置 ADMIN_PASSWORD 环境变量。');
    warn('====================================================');
  } else if (effectivePassword.length < 8) {
    warn('ADMIN_PASSWORD 少于 8 位，建议更换为更强的密码');
  }

  server.listen(PORT, HOST, () => {
    log(`subdock ${VERSION} 已启动：http://${HOST}:${PORT}`);
    log(`管理后台：http://127.0.0.1:${PORT}/`);
  });
}

server.on('error', (e) => {
  warn(`HTTP 服务启动失败：${e.message}`);
  process.exit(1);
});

process.on('unhandledRejection', (e) => warn('未处理的 Promise 拒绝：', e));
process.on('uncaughtException', (e) => {
  warn('未捕获异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});

main().catch((e) => {
  warn('启动失败：', e && e.stack ? e.stack : e);
  process.exit(1);
});
