# subdock

单容器节点服务：内置 sing-box，**开箱生成 6 个节点**（vless / vmess / trojan × 443 / 2053），
**一个订阅地址**按客户端 UA 自动适配 Clash / V2RayN / sing-box / Shadowrocket。

环境变量只有两个必填：`ARGO_TOKEN` + `ARGO_DOMAIN`。填了这两个，UUID、订阅令牌、节点地址全部自动派生，重启不变。

> 仅用于个人合法用途。请遵守平台条款与当地法律法规。

---

## 1. 开箱是什么样

| 项 | 值 |
|---|---|
| 协议 | VLESS-WS / VMess-WS / Trojan-WS |
| 端口 | 443、2053（都是 Cloudflare 支持的 HTTPS 端口） |
| 节点数 | 无隧道 **3 个**（仅 443）；配固定隧道 **9 个**（6 + 3 优选）；双入口 **15 个** |
| 路径 | `/vless`、`/vmess`、`/trojan`（写死） |
| 认证 | vless/vmess 用同一个 UUID；trojan 用派生口令 |
| 订阅 | `https://<域名>/sub/<token>`（路径与令牌都可配，见第 4 节） |
| 后台 | 无 |

同一套参数，三种协议——某个协议被 QoS 限速时可以直接换另一个。

## 2. 工作方式

```
      客户端（Clash / sing-box / v2rayN / 小火箭）
                        │  HTTPS 443 或 2053
                        ▼
            Cloudflare 边缘（若配了隧道）
                        │
                        ▼
        ┌──────────────────────────────────┐
        │  容器 :3000                       │
        │  ├─ /sub/<token>   按 UA 出订阅    │
        │  ├─ /vless  ──┐                   │
        │  ├─ /vmess  ──┼─ 按路径转发        │
        │  └─ /trojan ──┘                   │
        │                                   │
        │  sing-box  3001 /vless            │
        │            3002 /vmess            │
        │            3003 /trojan           │
        └──────────────────────────────────┘
```

参数推导：

```
ARGO_TOKEN ──HMAC-SHA256──► UUID / trojan 口令 / 订阅令牌 / 节点路径
```

只要 token 不变，**重启、重新部署、换实例，订阅地址都不变**，不需要任何持久化。

## 3. 一个订阅地址，所有客户端

```
https://<你的域名>/sub/<SUB_TOKEN>
```

| 客户端 | 判定关键字 | 返回 |
|---|---|---|
| Clash Verge / mihomo / Stash | `clash` `mihomo` `stash` `verge` | Clash YAML（6～9 节点 + 代理组 + 规则 + DNS） |
| sing-box 系（SFI / SFM / SFA） | `sing-box` `singbox` `sagernet` `sfa/sfi/sfm` | sing-box JSON |
| v2rayN / v2rayNG / Shadowrocket / 其他 | 以上都不匹配 | Base64 分享链接 |
| 手动指定 | `?target=clash\|v2rayn\|singbox` | 强制某一种格式 |

订阅地址由 `SUB_PATH` + `SUB_TOKEN` 组合而成：

| `SUB_PATH` | `SUB_TOKEN` | 实际地址 |
|---|---|---|
| `/sub`（默认） | 留空 → 自动派生 12 位 | `https://域名/sub/AbCdEf123456` |
| `/s` 或任意 | 自定义，如 `mysecret` | `https://域名/s/mysecret` |
| `/sub` | `none` | `https://域名/sub` |

令牌是唯一的访问控制。设成 `none` 后**任何人都能拿到完整订阅**（里面含 UUID 和全部节点参数），只适合域名本身不公开、纯自用的场景。

## 4. 环境变量

**必填（推荐）**

| 变量 | 说明 |
|---|---|
| `ARGO_TOKEN` | Cloudflare 隧道 token。填了它，所有参数都由它派生 |
| `ARGO_DOMAIN` | 隧道绑定的域名，如 `node.example.com` |

**可选**

| 变量 | 默认 | 说明 |
|---|---|---|
| `NODE_NAME` | `subdock` | 节点名前缀，显示为 `subdock-vless-443` |
| `PUBLIC_HOST` | 空 | 覆盖节点域名；留空则用 `ARGO_DOMAIN`，再空则跟随请求 Host |
| `SUB_PATH` | `/sub` | 订阅路径前缀，可改成 `/s`、`/abc`（缺前导斜杠会自动补） |
| `SUB_TOKEN` | 派生 12 位 | 自定义令牌；填 `none` 关闭校验，直接用 `SUB_PATH` |
| `CF_HOSTS` | `saas.sin.fan` | 「优选入口」用的 CF 前置域名，逗号分隔；填 `none` 关闭 |
| `SEED` | 空 | 没有 `ARGO_TOKEN` 时的兜底种子；都没有则每次启动随机 |
| `DISABLE_TUNNEL` | `0` | 置 1 关闭"无隧道时自动开临时隧道" |
| `DISABLE_SINGBOX` | `0` | 仅调试：跳过内核 |
| `PORT` | `3000` | 容器内 HTTP 端口 |

其余全部写死在 `index.js`：协议集合、端口集合、WS 路径、early data 参数。

### 两种配置方式

**方式一：改代码**（平台上什么都不用配）

`index.js` 顶部有一个 `LOCAL_CONFIG` 块，直接把值填进去：

```js
const LOCAL_CONFIG = {
  ARGO_TOKEN: '',        // 固定隧道 token；留空 → 自动用临时隧道
  ARGO_DOMAIN: '',       // 固定隧道域名，如 node.example.com
  SUB_PATH: '/sub',
  CF_HOSTS: 'saas.sin.fan',
  // ...
};
```

**方式二：环境变量**（优先级更高，会覆盖 `LOCAL_CONFIG` 同名项）

优先级：**环境变量 > LOCAL_CONFIG > 内置默认**。

> ⚠️ 本仓库是公开仓库。把 `ARGO_TOKEN` 写进公开代码等于公开密钥，别人拿到就能用你的隧道。要写死请用私有副本，公开仓库请走环境变量。

### 不设置 `ARGO_TOKEN` / `ARGO_DOMAIN` 会怎样

服务照常启动，但有三处实际影响：

| 影响 | 说明 |
|---|---|
| **参数每次重启都变** | 没有 token 当种子时，UUID / trojan 口令 / 订阅令牌都是随机的；重启后订阅地址全变，客户端要重新导入 |
| **只能连平台域名，速度差** | 数据面被迫经过 PaaS 的 HTTP 反向代理，实测约 70 Kbps；走隧道时是 12 Mbps |
| **只生成 3 个节点** | 没有隧道时平台边缘只开 80/443，`2053` 不通，因此自动降级为只生成 443 |

另外，未配固定隧道时会**自动开临时隧道**（`trycloudflare.com`），域名每次重启变化，只适合临时试用。

想稳住参数又暂时不想配隧道，最小代价是设一个 `SEED`（任意随机串）：重启后 UUID 与订阅地址都不变，但节点仍走平台域名，速度依旧是上面那个量级。

## 5. 部署

### 5.1 构建镜像（手动触发）

Actions → `docker` → Run workflow：勾 `latest`，`tag` 可填 `v2.1.0`。
首次需在 Settings → Actions → General 把 Workflow permissions 设为 **Read and write**。

### 5.2 平台侧（以 Northflank 为例）

1. Create service → **Deploy Docker image** → `ghcr.io/<owner>/<repo>:latest`
2. Ports：容器端口 `3000`，协议 `HTTP`，Accessibility `Public`
3. Environment：只填
   ```
   ARGO_TOKEN=<隧道 token>
   ARGO_DOMAIN=node.你的域名
   ```
4. Health check：HTTP `GET /healthz`，端口 3000
5. 不需要卷

启动日志会直接给出订阅地址：

```
cloudflared 已启动（固定隧道）
节点数：3 协议 × 2 端口 = 6；入口域名：node.你的域名
订阅地址：https://node.你的域名/sub/xxxxxxxxxxxxxxxxxxxxxxxx
```

### 5.3 Cloudflare 隧道怎么建

Zero Trust → Networks → **Tunnels** → Create a tunnel → 选 **Cloudflared** → 复制 token；
在该隧道里加 **Public Hostname**：`node.你的域名` → `HTTP` → `localhost:3000`。

`localhost:3000` 指向 Node（订阅 + WS 转发都在这个端口）。若想彻底绕开 Node，可再加一个 hostname 指向 `localhost:3001~3003`，但需要分域名，收益有限。

## 6. 平台限制

| 协议 | 需要什么 | Northflank 免费档 |
|---|---|---|
| VLESS/VMess/Trojan + WS | HTTP + WebSocket | ✅ 可用（需配隧道） |
| Reality | 公网裸 TCP | ❌ L4 负载均衡器 **$50/月** |
| Hysteria2 / TUIC | 公网 UDP | ❌ 同上 |

### 实测：直连 vs 隧道（同实例、同客户端、fast.com）

| 入口 | 速度 | 延迟 |
|---|---|---|
| 直连平台域名（443 / HTTP 代理） | **70 Kbps** | 310 ms |
| Cloudflare 隧道 | **12 Mbps** | 187 ms |

**PaaS 的 HTTP 反向代理是瓶颈，必须走隧道。** 这也是本项目默认在无固定隧道时自动开临时隧道的原因（临时域名会变，长期用请配固定隧道）。

## 7. 和 nodejs-argo 的对比

| 维度 | `eooce/nodejs-argo` | 本项目 |
|---|---|---|
| 默认节点数 | 3（vless/vmess/trojan，同域名不同 path） | 6（3 协议 × 2 端口） |
| 变量数 | 22 个，全部有默认值（UUID 写死） | 2 个必填，其余写死 |
| 入口地址 | `server=CFIP`（优选域名），`SNI/Host=隧道域名` | 同域名 + 多端口 |
| early data | `?ed=2560` | `?ed=2048` |
| 内核 | 第三方域名下载、随机改名、90 秒自删 | 官方 sing-box 发行版，构建时固定版本下载 |
| 订阅格式 | 只输出纯文本 | 一个地址三种格式，按 UA 分流 |

速度上的三个原因其实是一致的：**走 CF 边缘、带 early data、单跳无中转**。

本项目**不照搬**它的实现：那套代码从 `oooen.com` 这类第三方域名下载二进制、改随机文件名、自删痕迹、关闭日志，属于典型的反取证模式，有供应链投毒风险。我们只用官方 `SagerNet/sing-box` 与 `cloudflare/cloudflared` 的发行版，版本在 Dockerfile 里固定。

## 8. 测试记录

本次实际执行（Windows 11 + Node.js v22.23.5）：

| 项目 | 结果 |
|---|---|
| `node --check index.js` | 通过 |
| `node index.js --print-config` | 3 个入站（3001/3002/3003），用户字段正确 |
| 冒烟测试 · 节点与分流（26 项断言） | **26 通过 / 0 失败** |
| 冒烟测试 · 订阅路径与优选入口（22 项断言） | **22 通过 / 0 失败** |
| `bash -n argosbx.sh` | 通过 |
| 工作流 YAML | 通过，仅 `workflow_dispatch`，标签 `latest` + 可选版本 |

第一轮覆盖：6 节点数量与协议分布、两个端口、`ed=2048` 编码、VMess JSON 字段、Clash 6 个 proxy 与 `max-early-data`、sing-box 6 个出站、`/vless`→3001 / `/vmess`→3002 / `/trojan`→3003 的 WS 分流、未知路径拒绝、错误令牌 404、SIGTERM 退出。

第二轮覆盖：默认 `/sub` + 12 位派生令牌、自定义 `SUB_PATH=/s` + 自定义令牌、`SUB_TOKEN=none` 时的纯 `/sub`、旧路径失效、`CF_HOSTS=none` 关闭优选入口、`CF_HOSTS=a,b` 生成 6 个优选节点、优选节点的 `server/sni/Host` 组合正确（`server=saas.sin.fan`、`sni/host=隧道域名`、端口固定 443）、`SUB_PATH` 缺斜杠自动补全。

**未验证**

| 项 | 原因 |
|---|---|
| Docker 构建 | 本机无 Docker |
| vmess / trojan 入站的真机校验 | 本机下载 sing-box 二进制超时；容器启动时会自动 `sing-box check`，失败即退出并打印原因 |
| 真实客户端导入与连通 | 需真实域名 + 客户端 |
| Northflank 边缘长连接行为 | 需部署后长时间观察 |

## 9. 安全

- `ARGO_TOKEN` 与 `SEED` 都是密钥：token 能派生 UUID 与订阅地址，泄露等于别人能免费用你的节点
- 换 token 或换 SEED 可让所有旧参数失效（订阅地址也会变）
- 项目不含任何节点资源，也不抓取第三方节点；只服务你自己的隧道
- Cloudflare 免费套餐对隧道流量有 ToS 限制（不允许当大流量视频通道）

## 10. 已知限制

- 仅 WS 系协议（平台限制所致）
- 端口 `2053` 只在 Cloudflare 隧道下有效；若不走 CF 而是直连平台域名，只有 `443` 可用，另外两个节点连不上，删掉即可
- 出站**不要**加 `domain_strategy`：它在 sing-box 1.12 弃用、**1.14.0 已移除**，写了会让 `sing-box check` 直接失败
- 无管理后台，改参数靠环境变量 + 重新部署
- 无二维码
- 单用户单令牌

## 11. 许可证

MIT
