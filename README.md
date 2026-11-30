# subdock

极简自托管订阅服务：维护一份节点清单，对外同时输出 **Clash / V2RayN / sing-box** 三种订阅格式。

- 单进程 Node.js 服务，无反向代理也可运行，镜像内非 root 启动
- 管理后台（节点增删改、令牌生命周期、访问日志、格式预览与校验）
- 订阅令牌支持有效期、撤销、恢复、轮换，撤销/轮换后旧地址立即失效
- 数据持久化支持 SQLite（默认）、PostgreSQL（可选）、JSON 文件（兜底）
- GitHub Actions 多架构构建（amd64 + arm64）并推送到 GHCR，附冒烟测试

> 本项目只管理**你自己拥有或获得授权使用**的服务器配置：不抓取节点、不扫描网段、不接入任何第三方订阅源。

---

## 1. 与参考项目的关系

参考项目 `yonggekkk/argosbx` 是一个"一键部署代理内核"的脚本集合，我查看其公开文件后确认了以下事实，并据此划定了本项目的边界：

| 维度 | 参考项目实际情况 | 本项目做法 |
| --- | --- | --- |
| Dockerfile | 仓库内**没有** Dockerfile（`container/nodejs` 下只有 `index.js`、`package.json`、`start.sh`）；镜像 `ygkkk/argosbx` 是预构建产物 | 自带 Alpine 多阶段无关的简洁 Dockerfile，可从零构建 |
| 容器启动 | `index.js` 通过 `exec('bash start.sh')` 拉内核，再用 `nohup` 起 xray / sing-box / cloudflared；HTTP 只提供 `/` 与 `/{uuid}` 的纯文本分享链接 | 单进程前台服务，`exec node index.js` 保持 PID 1，SIGTERM 优雅退出 |
| 订阅输出 | `jh.txt` 里一行一个分享链接，`/uuid` 原样返回，没有 Clash YAML、没有 sing-box JSON、没有 Base64 打包 | 同一份节点模型分别渲染三种完整配置，并做结构校验 |
| 令牌与鉴权 | 用 UUID 兼作订阅路径，无独立令牌、无有效期、无撤销 | 独立令牌 + 有效期 + 撤销/恢复/轮换 + 访问日志 |
| 数据持久化 | 配置散落在 `$HOME/agsbx/*.txt`，无数据库、无迁移概念 | SQLite/PostgreSQL 单文档事务写入 + 卷挂载说明 |
| GitHub Actions | 两个工作流都是 SAP Cloud Foundry 部署/保活脚本，**不构建镜像** | `docker.yml` 专门做 buildx 多架构构建、GHCR 推送与容器冒烟测试 |

因此本项目不是复刻，而是补上参考项目缺失的"订阅管理层"。

---

## 2. 文件结构

```
.
├── Dockerfile                     # Alpine 3.22 + nodejs/npm，非 root 运行，内置健康检查
├── package.json                   # 依赖清单（js-yaml、pg，直接依赖版本精确锁定）
├── package-lock.json              # 完整依赖树（含传递依赖），供 npm ci 精确还原
├── .dockerignore                  # 构建上下文排除 .git / node_modules / data / .env
├── index.js                       # 全部服务逻辑 + 管理界面（无前端构建步骤）
├── argosbx.sh                     # 容器入口：存储后端探测、目录校验、exec 前台启动
├── .env.example                   # 全部环境变量及默认值
├── .github/workflows/docker.yml   # 多架构构建 + GHCR 推送 + 冒烟测试
└── README.md
```

运行时不需要任何额外文件，管理界面由 `index.js` 直接返回。
`package-lock.json` 是构建产物而非代码，删掉它会导致 `npm ci` 直接失败（这是有意的：宁可构建报错，也不要悄悄装出另一套依赖）。

---

## 3. 快速开始

### 3.1 直接构建镜像

```bash
docker build -t subdock:1.0.0 .

docker run -d --name subdock \
  -p 3000:3000 \
  -e ADMIN_PASSWORD='换成你自己的强密码' \
  -e PUBLIC_BASE_URL='https://sub.example.com' \
  -v subdock-data:/data \
  --restart unless-stopped \
  subdock:1.0.0
```

启动后：

- 管理后台：`https://sub.example.com/`
- 健康检查：`https://sub.example.com/healthz`

> 若前面还有你自己的反向代理，再加 `-e TRUST_PROXY=1`；否则不要开，避免 Host 头被伪造。

### 3.2 docker compose

```yaml
services:
  subdock:
    image: ghcr.io/OWNER/REPO:latest
    container_name: subdock
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      ADMIN_PASSWORD: "换成你自己的强密码"
      PUBLIC_BASE_URL: "https://sub.example.com"
      STORAGE: "sqlite"
      TZ: "Asia/Shanghai"
    volumes:
      - ./data:/data
```

### 3.3 本地运行（调试用）

```bash
npm ci                            # 严格按 package-lock.json 安装，可用 npm install 替代
ADMIN_PASSWORD=dev-password-1234 \
DATA_DIR=./data STORAGE=file PORT=3000 node index.js
```

升级依赖时用 `npm install <包名>@<版本>`，并提交更新后的 `package.json` + `package-lock.json`，两者必须同步。

需要 Node.js ≥ 22.5（`node:sqlite` 支持）。

---

## 4. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 空 | 管理后台密码。留空时随机生成并打印到容器日志（每次重启都会变）；若填了 `change-me`、`password`、`admin`、`123456` 等示例占位符，会按"未设置"处理并打印告警 |
| `ADMIN_API_TOKEN` | 空 | 设置后可用 `Authorization: Bearer <token>` 直接调用管理 API |
| `PORT` | `3000` | 监听端口，容器平台通常会自动注入 |
| `HOST` | `0.0.0.0` | 监听地址，容器内保持默认 |
| `DATA_DIR` | `/data` | 数据目录，SQLite/JSON 文件都落在这里 |
| `STORAGE` | `auto` | `auto` / `sqlite` / `postgres` / `file` |
| `DATABASE_URL` | 空 | PostgreSQL 连接串；`STORAGE=auto` 时存在即优先使用 |
| `PGSSL` | 空 | `require`（加密不校验证书）/ `verify`（加密并校验证书） |
| `PUBLIC_BASE_URL` | 空 | 固定公网地址，优先级最高，设置后订阅链接永远使用它 |
| `ALLOWED_HOSTS` | 空 | 允许用于拼接链接的 Host 白名单，逗号分隔；留空表示接受任何格式合法的 Host |
| `TRUST_PROXY` | `0` | 是否信任 `X-Forwarded-Proto/Host/For`，仅在你自己的反代之后设为 `1` |
| `DEFAULT_TARGET` | `clash` | 订阅请求不带 `target` 时使用的格式 |
| `SINGBOX_TARGET` | `1.12` | sing-box 目标版本；`<1.11` 自动切换为旧版 `sniff` 语法 |
| `SESSION_TTL_HOURS` | `12` | 管理会话有效期（小时） |
| `LOG_MAX` | `300` | 访问日志最多保留条数 |
| `TZ` | `Asia/Shanghai` | 容器时区 |

完整示例见 `.env.example`。

**存储后端选择建议**

| 场景 | 建议 |
| --- | --- |
| 有自己的 VPS / 支持挂载卷的平台 | `STORAGE=sqlite` + 卷挂载 `/data` |
| 平台不提供持久盘（多数免费容器） | 配置 `DATABASE_URL` 指向外部 PostgreSQL |
| 临时验证 | `STORAGE=file`（状态存 `state.json`，同样需要持久盘） |

启动时若数据目录不可写，入口脚本会明确告警而不是静默丢数据；`STORAGE=postgres` 但连接失败会直接退出，不会偷偷回退到本地存储。

---

## 5. 订阅地址

三个地址共用同一份节点清单，只是输出格式不同：

```
{PUBLIC_BASE_URL}/sub/{token}?target=clash
{PUBLIC_BASE_URL}/sub/{token}?target=v2rayn
{PUBLIC_BASE_URL}/sub/{token}?target=singbox
```

管理后台"订阅令牌"页的每个令牌都有对应的复制按钮，可直接得到完整地址。

| 客户端 | 用哪个地址 |
| --- | --- |
| Clash Verge / mihomo / Clash Meta 系 | `target=clash`（完整配置：代理组 + 规则 + DNS） |
| v2rayN / v2rayNG / Throne | `target=v2rayn`（Base64 打包的分享链接） |
| sing-box | `target=singbox`（完整 JSON，通常作为配置文件使用） |

### 5.1 真实输出示例

Clash（节选，由实际接口返回）：

```yaml
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
dns:
  enable: true
  nameserver:
    - https://doh.pub/dns-query
    - https://dns.alidns.com/dns-query
proxies:
  - name: 香港-01
    type: vless
    server: hk.example.com
    port: 443
    uuid: 11111111-2222-3333-4444-555555555555
    udp: true
    tls: true
    network: ws
    servername: hk.example.com
    client-fingerprint: chrome
    ws-opts:
      path: /ws
      headers:
        Host: hk.example.com
proxy-groups:
  - name: 🚀 节点选择
    type: select
    proxies: [♻️ 自动选择, 香港-01, 日本-02, 新加坡-03, DIRECT]
  - name: ♻️ 自动选择
    type: url-test
    url: http://www.gstatic.com/generate_204
    interval: 300
    tolerance: 50
rules:
  - DOMAIN-SUFFIX,local,DIRECT
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - GEOIP,CN,DIRECT
  - MATCH,🚀 节点选择
```

V2RayN（Base64 解码后的三行，真实抓取）：

```
vless://11111111-2222-3333-4444-555555555555@hk.example.com:443?encryption=none&security=tls&sni=hk.example.com&fp=chrome&type=ws&host=hk.example.com&path=%2Fws#%E9%A6%99%E6%B8%AF-01
vmess://eyJ2IjoiMiIsInBzIjoi5pel5pysLTAyIiwiYWRkIjoianAuZXhhbXBsZS5jb20iLCJwb3J0IjoiODQ0MyIsImlkIjoiYWFhYWFhYWEtYmJiYi1jY2NjLWRkZGQtZWVlZWVlZWVlZWVlIiwiYWlkIjoiMCIsInNjeSI6ImF1dG8iLCJuZXQiOiJ3cyIsInR5cGUiOiJub25lIiwiaG9zdCI6ImpwLmV4YW1wbGUuY29tIiwicGF0aCI6Ii92bSIsInRscyI6InRscyIsInNuaSI6ImpwLmV4YW1wbGUuY29tIiwiYWxwbiI6IiIsImZwIjoiIn0=
hysteria2://example-password@sg.example.com:443/?sni=sg.example.com#%E6%96%B0%E5%8A%A0%E5%9D%A1-03
```

sing-box（节选）：

```json
{
  "outbounds": [
    {
      "type": "vless",
      "tag": "香港-01",
      "server": "hk.example.com",
      "server_port": 443,
      "uuid": "11111111-2222-3333-4444-555555555555",
      "tls": { "enabled": true, "server_name": "hk.example.com", "utls": { "enabled": true, "fingerprint": "chrome" } },
      "transport": { "type": "ws", "path": "/ws", "headers": { "Host": "hk.example.com" } }
    },
    { "type": "selector", "tag": "proxy", "outbounds": ["auto", "香港-01", "日本-02", "新加坡-03"], "default": "auto" },
    { "type": "urltest", "tag": "auto", "outbounds": ["香港-01", "日本-02", "新加坡-03"], "url": "https://www.gstatic.com/generate_204", "interval": "5m" },
    { "type": "direct", "tag": "direct" }
  ],
  "route": { "rules": [{ "action": "sniff" }], "final": "proxy", "auto_detect_interface": true }
}
```

---

## 6. 支持的协议与字段

| 协议 | 关键字段 | Clash | V2RayN | sing-box |
| --- | --- | --- | --- | --- |
| VLESS | `uuid`、`flow`、Reality（`realityPublicKey` / `realityShortId`） | ✅ | ✅ | ✅ |
| VMess | `uuid`、`alterId` | ✅ | ✅ | ✅ |
| Trojan | `password` | ✅ | ✅ | ✅ |
| Shadowsocks | `method`、`password` | ✅ | ✅ | ✅ |
| Hysteria2 | `password`、`obfs` / `obfsPassword`、上下行带宽 | ✅ | ✅ | ✅ |
| TUIC | `uuid` + `password`、拥塞控制、UDP 中继模式 | ✅ | ✅ | ✅ |
| SOCKS5 / HTTP | `username` / `password` | ✅ | ✅ | ✅ |

传输方式：`tcp` / `ws` / `grpc` / `h2`（h2 仅 VMess、VLESS、Trojan）。
TLS：`sni`、`alpn`、`fingerprint`（uTLS）、`allowInsecure`。

保存节点时会做字段校验，错误信息为中文（例如端口越界、UUID 缺失、Reality 用于非 VLESS 等）；仅提示不阻断的情况（例如 WS 未填路径）会作为 `warnings` 返回给界面。

---

## 7. 管理后台

访问 `PUBLIC_BASE_URL/` 或直接 `http://127.0.0.1:3000/`，用 `ADMIN_PASSWORD` 登录。

- **节点**：表格展示、新增/编辑/停用/删除；表单按协议自动显示相关字段
- **订阅令牌**：创建（可设有效期）、复制三种格式地址、轮换、撤销、恢复、删除
- **访问日志**：时间、令牌名、格式、状态码、来源 IP、UA，最多保留 `LOG_MAX` 条，可清空
- **导入导出**：导入本服务 JSON 或 Clash YAML（`proxies` 列表），导出 JSON / YAML / 三种订阅格式
- **格式预览**：按格式渲染并展示校验结果（错误与提示），便于在发给客户端前排错

鉴权与防护要点：

- 会话为 HMAC 签名的 HttpOnly Cookie，`SameSite=Lax`；HTTPS 下自动加 `Secure`
- 所有写接口要求 `Content-Type: application/json`，配合 SameSite 阻断跨站表单提交
- 登录失败按 IP 限流（5 分钟窗口内超过 10 次返回 429），成功登录清零
- 页面带 CSP、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`
- 订阅令牌在日志中脱敏（只保留首尾各 4 位）

---

## 8. 数据持久化

`STORAGE=sqlite`（默认）时数据写入 `$DATA_DIR/app.db`，使用 WAL 模式，单事务覆盖写入：

```sql
CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL, updated_at TEXT NOT NULL);
```

`STORAGE=postgres` 时写入同构的 `app_state (id, doc jsonb, updated_at)` 表，适用于**没有持久盘**的容器平台。

> 状态是"单文档"结构：读全量、改内存、整体落盘。因此**只适合单副本运行**。若要多副本，请自行改造为逐表读写或加分布式锁。

卷挂载注意：

- 容器内以 UID `10001` 运行，宿主机目录需可写（例如 `chown -R 10001:10001 ./data`）
- `/data` 已声明为 `VOLUME`，平台未提供卷时数据随实例销毁，请改用 PostgreSQL

---

## 9. 在容器平台部署

整体流程：

1. Fork / 推送本仓库到 GitHub
2. 等待 `docker` 工作流完成，得到 `ghcr.io/<owner>/<repo>:latest`（首次需要在仓库 Settings → Actions → General 中允许工作流写包，或使用个人访问令牌登录 GHCR）
3. 在平台创建服务，镜像填上面的地址；私有包需要先在平台配置镜像仓库凭据
4. 平台若注入 `PORT`，直接使用；监听地址保持 `0.0.0.0`
5. 健康检查路径填 `/healthz`
6. 持久化：能挂卷就挂 `/data`；不能挂卷就设置 `DATABASE_URL`
7. 环境变量至少设置 `ADMIN_PASSWORD`；有固定域名时设置 `PUBLIC_BASE_URL`

各平台控制台字段名称不同，但需要填的就是上面这六项：镜像、端口、健康检查、卷/数据库、环境变量、区域。

常见坑：

- **只设置 `PORT` 不设置 `PUBLIC_BASE_URL`**：平台域名是动态的，界面会退回显示 `127.0.0.1`。此时要么设 `PUBLIC_BASE_URL`，要么在浏览器里用真实域名访问后台（前端会优先用当前站点地址拼接）
- **平台用不透明端口转发**：部分平台对外端口与容器端口不同，务必核对 `PORT` 与平台声明的端口一致
- **免费实例休眠**：休眠后首次请求会冷启动，客户端订阅更新可能显示超时，重试即可

---

## 10. 反向代理与 HTTPS

Caddy：

```
sub.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Nginx：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

反代场景需要同时设置 `TRUST_PROXY=1`，否则服务会用内网地址拼接订阅链接、且拿不到真实客户端 IP。若反过来（无自己反代却开了 `TRUST_PROXY`），任何人都能通过伪造 `X-Forwarded-Host` 影响生成的链接，因此默认关闭。

---

## 11. 配置校验能力边界

- **Clash**：渲染后重新用 YAML 解析，检查 `proxies` 非空、每个代理组引用的节点都存在、最后一条规则为 `MATCH`
- **V2RayN**：解码 Base64 后逐条检查 scheme 白名单，`vmess://` 额外解析 JSON 校验 `add / port / id`
- **sing-box**：按结构校验 outbound tag 唯一、`selector`/`urltest` 引用存在、`route.final` 指向有效出站、代理类型必需字段齐全、`transport.type` 在允许集合内

这三项都是**结构级校验**，不依赖内核二进制。镜像里没有 mihomo / sing-box，所以没有做"内核真机加载"。需要更强保证时：

```bash
sing-box check -c singbox.json      # 在装了 sing-box 的机器上执行
mihomo -t -f clash.yaml             # 在装了 mihomo 的机器上执行
```

---

## 12. 测试记录

以下为本次实际执行的结果（Windows 11 + Node.js v22.23.5），**未做任何推测性填写**。

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 服务语法 | `node --check index.js` | 通过 |
| 入口脚本语法 | `bash -n argosbx.sh`（Git Bash 5.3.15） | 通过 |
| 前端内联脚本 | 提取 `<script>` 后 `node --check` | 通过（394 行） |
| 工作流 YAML | `js-yaml` 解析 `docker.yml` | 通过，`jobs=build,smoke`，触发 `push/workflow_dispatch` |
| 入口脚本实跑 | `./argosbx.sh` + `curl /healthz` | `healthz=200 root=200`，自动建目录、自动选中 sqlite、SIGTERM 正常退出 |
| 依赖还原 | `npm ci --omit=dev` | 通过，按 lockfile 装 16 个包（lockfileVersion 3，17 个条目） |
| 功能验收 | 自建 HTTP 验收脚本，84 项断言 | **84 通过 / 0 失败** |
| 占位密码回归 | 定向回归脚本，15 项断言 | **15 通过 / 0 失败** |

验收覆盖的关键点：

- 三种格式同一份源配置一致性（节点名、Reality 公钥、flow、WS path/Host、Hysteria2 obfs 与带宽）
- V2RayN Base64 可解码、VMess JSON 字段正确
- sing-box tag 唯一、`selector` 引用完整、`route.final` 有效、1.12 使用 `action=sniff`
- 令牌撤销/恢复/轮换/过期，旧地址轮换后立即 404
- 未知令牌 404、未知 target 400、非法路径 404
- 未登录 401、非 JSON 写请求 415、连续失败登录 429
- 中文令牌名下 `Content-Disposition` 使用 RFC 5987（此前的 ASCII 头问题已修复并回归）
- Clash YAML 导入、JSON 往返导入（Reality 公钥与密码不丢失）
- SQLite 重启后节点/令牌/订阅链接全部保持；`STORAGE=file` 后端可用
- 占位密码 `change-me-please-8chars-min` 被忽略、日志打印 12 位临时密码、临时密码可登录、原占位符返回 401；正常密码不受影响

**未验证清单（如实标注，不当作已通过）**

| 检查项 | 状态 | 未验证原因 | 怎么补验 |
| --- | --- | --- | --- |
| Docker 镜像构建与容器启动 | 未执行 | 本机无 Docker / Podman / nerdctl，也无 WSL | 下方命令 1 |
| GHCR 多架构推送、工作流实跑 | 未执行 | 无远端仓库与 Actions 凭据 | 下方命令 2 |
| Clash / V2RayN / sing-box 客户端真实导入 | 未执行 | 环境内没有这三个客户端与内核 | 三种格式分别导入，确认节点真的能连通 |
| PostgreSQL 连接与持久化 | 未执行 | 本机没有 PostgreSQL 实例 | 设 `DATABASE_URL` 启动，重启后确认数据仍在 |
| arm64 运行 | 未执行 | 无 arm64 设备 | 在 arm 设备上 `docker run` 后访问 `/healthz` |

```bash
# 1) 镜像构建与启动（请在有 Docker 的机器上执行）
docker build -t subdock:1.0.0 .
docker run -d --name subdock -p 3000:3000 \
  -e ADMIN_PASSWORD=test-password-1234 \
  -e PUBLIC_BASE_URL=http://127.0.0.1:3000 \
  -v subdock-data:/data subdock:1.0.0
curl -i http://127.0.0.1:3000/healthz        # 期望 200 + {"status":"ok",...}
curl -o /dev/null -s -w '%{http_code}\n' 'http://127.0.0.1:3000/sub/invalidtoken?target=clash'   # 期望 404

# 2) GitHub Actions（需要推送到 GitHub 仓库）
# 触发方式：push 到 main / 打 v1.0.0 tag / Actions 页面手动 Run workflow
gh workflow run docker.yml
gh run watch
```

Dockerfile 与工作流只经过语法解析和参数人工核对，**构建结果请以你实际运行的第一条命令为准**。
另外，三种输出目前只做到结构级校验（见第 11 节），结构合法不等于客户端一定能用，真实导入验证请按上表补做。

---

## 13. 已知限制

- 状态是单文档结构，**不支持多副本并发写**；横向扩展需要改造存储层
- 订阅令牌为方便后台展示而明文存储，请保护 `/data` 目录或数据库访问权限
- 服务本身不终止 TLS，HTTPS 由平台或反向代理提供
- 导入仅支持本服务 JSON 与 Clash YAML（`proxies` 列表），不支持直接粘贴 V2Ray 分享链接批量导入
- 节点无延迟/可用性探测，代理组里的 `url-test` 由客户端自行测速
- `node:sqlite` 在部分 Node 版本仍是实验特性，启动日志会出现一行 ExperimentalWarning，不影响使用；入口脚本会自动探测是否需要 `--experimental-sqlite`
- 管理界面仅中文，无 i18n

---

## 14. 安全与合规

- 本项目是订阅**管理**工具，不内置任何节点、不提供任何服务器资源
- 请只添加你拥有或获得明确授权使用的服务器配置；不要用它分发来源不明的节点
- 生产环境务必设置强 `ADMIN_PASSWORD`，并通过平台密钥管理注入，不要写进镜像或提交到 Git
- 建议自行添加 `.gitignore`，忽略 `.env`、`node_modules/`、`data/` 等本地文件
- 使用第三方云平台时，请遵守其服务条款与所在地法律法规

## 15. 许可证

MIT
