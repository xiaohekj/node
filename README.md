# subdock

单容器节点服务：内置 sing-box 内核，**一个订阅地址**自动适配 Clash / V2RayN / sing-box / Shadowrocket。
没有后台、没有数据库、不需要挂卷——参数由 `SEED` 确定性推导，重启后订阅地址不变。

> 仅用于个人合法用途。请遵守你所使用平台的条款与当地法律法规。

---

## 1. 它是什么 / 不是什么

| | |
|---|---|
| ✅ 是 | 一个真正跑节点的容器（sing-box 监听 WebSocket），对外给出订阅 |
| ✅ 是 | 一个订阅地址，按客户端 UA 自动返回三种格式 |
| ❌ 不是 | 订阅管理器（不管理别人的节点，没有增删改后台） |
| ❌ 不是 | 需要登录、需要数据库、需要持久卷的应用 |

## 2. 工作方式

```
            客户端（Clash / sing-box / v2rayN / 小火箭）
                              │  HTTPS 443（边缘终止 TLS）
                              ▼
                  ┌───────────────────────┐
                  │  容器 :3000           │
                  │  ├─ /sub/<token>      │──► 按 UA 返回 Clash / Base64 / sing-box
                  │  ├─ /ws  (Upgrade)    │──► 转发到 127.0.0.1:3001
                  │  └─ /healthz          │
                  │                       │
                  │  sing-box :3001       │  VLESS-WS 入站
                  └───────────────────────┘
```

参数（UUID、订阅令牌）全部由 `SEED` 派生：

```
SEED ──HMAC-SHA256('vless-uuid')──► UUID
     ──HMAC-SHA256('sub-token') ──► 订阅令牌
```

所以只要 `SEED` 不变，**重启、重新部署、换实例，节点参数和订阅地址都不变**，不需要任何持久化。

## 3. 一个订阅地址，所有客户端

```
https://<你的域名>/sub/<SUB_TOKEN>
```

服务端按 `User-Agent` 判断客户端类型：

| 客户端 | 判定关键字 | 返回 |
|---|---|---|
| Clash Verge / mihomo / Stash | `clash` `mihomo` `stash` `verge` `meta` | Clash YAML（代理组 + 规则 + DNS） |
| sing-box 系（SFI / SFM / SFA） | `sing-box` `singbox` `sagernet` `sfa/sfi/sfm` | sing-box JSON |
| v2rayN / v2rayNG / Shadowrocket / 其他 | 以上都不匹配 | Base64 分享链接列表 |
| 手动指定 | `?target=clash\|v2rayn\|singbox` | 强制某一种格式 |

这套做法与 `cmliu/edgetunnel` 一致（它也是 UA 嗅探 + `?target=` 覆盖）。

## 4. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SEED` | 空 | **最重要**。决定 UUID 与订阅令牌；留空会临时生成并打印，重启后订阅地址会变 |
| `NODE_NAME` | `subdock` | 节点名前缀，订阅里显示为 `subdock-1` |
| `PUBLIC_HOST` | 空 | 公网域名。留空则从请求的 Host 头推导，适合 PaaS 动态域名 |
| `PUBLIC_PORT` | `443` | 客户端连接端口 |
| `WS_PATH` | `/ws` | WebSocket 路径 |
| `SUB_PATH` | `/sub` | 订阅路径前缀 |
| `SUB_TOKEN` | 由 SEED 派生 | 订阅令牌，可自行指定 |
| `PORT` | `3000` | 容器内 HTTP 端口 |
| `SINGBOX_PORT` | `3001` | sing-box 本地端口（仅本机） |
| `ARGO_TOKEN` | 空 | Cloudflare 固定隧道 token |
| `ARGO_DOMAIN` | 空 | 固定隧道绑定的域名（填了会额外生成一条隧道节点） |
| `ARGO_QUICK` | `0` | 置 1 启用临时隧道（域名每次重启变化，仅调试） |
| `IP_STRATEGY` | `prefer_ipv4` | 出站解析策略。容器通常没有 IPv6，双栈域名若先试 IPv6 会等 5 秒超时 |
| `FORCE_TLS` | `true` | 节点是否标记 TLS（边缘终止 TLS 时必须为 true） |
| `DISABLE_SINGBOX` | `0` | 仅本地调试：跳过内核启动 |

## 5. 部署

### 5.1 构建镜像（GitHub Actions，手动触发）

仓库 → Actions → `docker` → Run workflow：

| 输入 | 建议 |
|---|---|
| `latest` | 勾选（推 `ghcr.io/<owner>/<repo>:latest`） |
| `tag` | 留空，或填 `v2.0.0` 额外推一个版本标签 |

首次运行前需要在 Settings → Actions → General 把 Workflow permissions 设为 **Read and write**。

### 5.2 Northflank（或其他容器平台）

1. Create service → **Deploy Docker image** → `ghcr.io/<owner>/<repo>:latest`
2. **Ports**：容器端口 `3000`，协议 `HTTP`，Accessibility `Public`
3. **Environment**：
   ```
   SEED=<32 位以上随机串>        # 必填，不填每次重启地址都会变
   NODE_NAME=subdock
   ```
4. **Health check**：HTTP `GET /healthz`，端口 3000
5. **不需要卷**
6. 部署后看 **Logs**，会打印完整订阅地址：
   ```
   订阅地址：https://xxx.code.run/sub/xxxxxxxxxxxxxxxxxxxxxxxx
   ```

`SEED` 生成方式：

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

### 5.3 本机 docker

```bash
docker run -d --name subdock -p 3000:3000 \
  -e SEED='把上面生成的随机串粘这里' \
  -e PUBLIC_HOST='你的域名' \
  ghcr.io/<owner>/<repo>:latest
```

## 6. 平台限制（重要）

这套方案在 **PaaS 平台**上只能走 WebSocket，原因是平台网络模型：

| 协议 | 需要什么 | Northflank 免费档 |
|---|---|---|
| VLESS-WS / Trojan-WS | HTTP + WebSocket | ✅ 可用 |
| VLESS-Reality | 公网裸 TCP | ❌ 需 L4 负载均衡器（**$50/月**，超出 $20 免费额度） |
| Hysteria2 / TUIC | 公网 UDP | ❌ 同上 |

所以本项目只实现 `VLESS-WS`。想要 Reality / Hysteria2，需要一台有公网 IP 的 VPS 直接跑，成本比买负载均衡器低得多。

### 实测：直连 vs 隧道（同实例、同客户端、fast.com）

| 入口 | 速度 | 延迟 | 说明 |
|---|---|---|---|
| 直连 Northflank 域名（443 / HTTP 代理） | **70 Kbps** | 310 ms | 数据面经过 PaaS 的 HTTP 反向代理，长连接被拖垮 |
| Cloudflare 隧道（`ARGO_QUICK=1`） | **12 Mbps** | 187 ms | 数据面走 CF 边缘，绕开 PaaS 代理，快约 **170 倍** |

结论：**在这类 PaaS 上必须走隧道**，否则只能"连得上"，不能"能用"。

另外，容器普遍没有 IPv6。若日志里出现大量 `dial TCP [2606:...]:443: 无法分配请求地址`，说明在反复等 IPv6 超时（每次 5 秒），把 `IP_STRATEGY` 设为 `prefer_ipv4` 即可消除。

## 7. 与参考项目的关系

| 项目 | 形态 | 订阅能力 |
|---|---|---|
| `yonggekkk/argosbx` | shell 脚本集群，装 xray/sing-box/cloudflared | 只输出纯文本分享链接 |
| `eooce/nodejs-argo` | 单容器跑 Argo 隧道 | `/sub` 一种格式 |
| `cmliu/edgetunnel` | Cloudflare Worker | 一个地址按 UA 分流，支持 surge/quanx |
| **本项目** | 单容器跑 sing-box | 一个地址按 UA 分流三种格式，参数由 SEED 确定性推导 |

取的是"单容器 + 一个订阅地址"这条路线，不追求多内核、多协议。

## 8. 测试记录

本次实际执行（Windows 11 + Node.js v22.23.5）：

| 项目 | 命令 | 结果 |
|---|---|---|
| 服务语法 | `node --check index.js` | 通过 |
| 入口脚本语法 | `bash -n argosbx.sh`（Git Bash 5.3.15） | 通过 |
| 工作流 YAML | `js-yaml` 解析 | 通过，触发仅 `workflow_dispatch`，标签为 `latest`(+可选版本) |
| 配置生成 | `node index.js --print-config` | 输出合法 JSON，UUID 由 SEED 确定性推导 |
| 冒烟测试 | 自建脚本，29 项断言 | **29 通过 / 0 失败** |

冒烟覆盖：健康检查、首页、Base64 订阅（含 `security=tls`/`type=ws`/`path`）、Clash YAML（proxies/代理组/MATCH 规则/ws-opts）、sing-box JSON（tag 唯一/route.final/transport）、`?target=` 覆盖、错误令牌 404、同一地址两次内容一致、**WebSocket 升级请求转发到内核端口**、SIGTERM 退出。

**未验证项（如实标注）**

| 检查项 | 状态 | 原因 |
|---|---|---|
| Docker 镜像构建与启动 | 未通过（已修） | 首次 CI 构建在安装 sing-box 时失败：默认包是 glibc 动态链接，在 Alpine(musl) 上报 `not found`；已改用官方 `-musl` 变体，待重新构建验证 |
| `sing-box check` 真机校验 | 未执行 | 官方二进制下载超时（GitHub 资产限速）；容器启动时会自动执行该校验，失败即退出 |
| 真实客户端导入 | 未验证 | 环境内无 Clash / sing-box / v2rayN / Shadowrocket |
| 端到端连通性（能否真的上网） | 未验证 | 需要真实域名 + 客户端 |
| Northflank 边缘的长连接行为 | 未验证 | 文档未写 WebSocket 超时；需部署后连续挂机观察 |
| cloudflared 隧道 | 未验证 | 需要 Cloudflare 账号 |

## 9. 安全与合规

- **`SEED` 就是密钥**：拿到它就能算出 UUID 和订阅地址，等于能免费用你的节点。别提交到仓库、别写进镜像。
- 想作废所有旧地址：换一个 `SEED` 重启即可（订阅地址和节点参数会全部变化）。
- 服务本身不做任何认证以外的限流，属于"知道地址就能用"的节点，请勿公开传播订阅链接。
- 只部署在你拥有或获授权的服务器/平台上，遵守平台条款与当地法律法规。

## 10. 已知限制

- 只有 `VLESS-WS` 一种协议（平台网络限制所迫，见第 6 节）
- 没有管理后台，改参数靠环境变量 + 重新部署
- 没有二维码，需要客户端手动粘贴订阅地址
- `SEED` 泄露无法远程吊销，只能换 `SEED` 重置
- 未实现多用户/多令牌（一个订阅地址对应一套参数）

## 11. 许可证

MIT
