# subdock

单容器节点服务。**零环境变量**，配置全写在 `index.js` 顶部的 `CONFIG` 里。
数据面不经过 Node 中转，直接由 cloudflared 打给 sing-box——这是速度的关键。

> 仅用于个人合法用途。请遵守平台条款与当地法律法规。

---

## 1. 架构

```
客户端 ──TLS──▶ Cloudflare 边缘 ──隧道──▶ cloudflared ──▶ sing-box :3001   （数据面）
                                                          ▲
平台域名 ──HTTPS──▶ Node :3000 ──▶ /sub 订阅                     （控制面，流量极小）
```

| 端口 | 进程 | 职责 |
|---|---|---|
| 3001 | sing-box | VLESS-WS，**所有流量走这里** |
| 3000 | Node | 只输出订阅，不碰数据 |

关键点：**cloudflared 指向 3001，不是 3000**。Node 一旦插进数据面，0.1 vCPU 上会把速度压到个位数 Mbps（实测 8.9 Mbps vs 直连 59 Mbps）。

## 2. 零配置

改配置只需要编辑 `index.js` 第 22 行开始的那一块：

```js
const CONFIG = {
  UUID: '9122a0ff-74f4-476c-a3ae-7b8ec77b12a3',  // 节点 UUID，可自己换
  ARGO_TOKEN: '',      // 固定隧道 token，留空 → 自动用临时隧道
  ARGO_DOMAIN: '',     // 固定隧道域名
  SUB_PATH: '/sub',    // 订阅路径
  SUB_TOKEN: '',       // 留空 = 谁都能订阅；填一串 = 需带令牌
  NODE_NAME: 'subdock',
  PUBLIC_PORTS: '443,2053',
};
```

**平台上一个环境变量都不用配。** 环境变量只是调试时的临时覆盖（`UUID` / `ARGO_TOKEN` 等同名变量），生产不需要。

## 3. 订阅地址

```
https://<平台域名>/sub
```

一个地址，按客户端 UA 自动分流：

| 客户端 | 返回 |
|---|---|
| Clash Verge / mihomo / Stash | Clash YAML |
| sing-box 系 | sing-box JSON |
| v2rayN / 小火箭 / 其他 | Base64 链接 |

手动指定：`?target=clash` / `?target=v2rayn` / `?target=singbox`。

节点数量 = `PUBLIC_PORTS` 的个数（默认 443 + 2053 两个节点，指向同一个内核）。

## 4. 部署

### 4.1 构建（手动触发）

Actions → `docker` → Run workflow，`tag` 填版本号（如 `v3.0.0`）。
首次需在 Settings → Actions → General 把 Workflow permissions 设为 **Read and write**。

### 4.2 平台侧

1. Create service → **Deploy Docker image** → `ghcr.io/<owner>/<repo>:<tag>`
2. Ports：容器端口 `3000`，HTTP，Public（**只给订阅用**）
3. **环境变量：一个都不用填**
4. Health check：`GET /healthz`，端口 3000
5. 不需要卷

### 4.3 隧道

**临时隧道**（不填 `ARGO_TOKEN`）：启动时自动开，日志里会打印

```
临时隧道域名：xxx-yyyy.trycloudflare.com（重启会变）
```

域名重启就变，但订阅地址不变，客户端刷新订阅即可。

**固定隧道**（填 `ARGO_TOKEN` + `ARGO_DOMAIN`）：

⚠️ **CF 后台的 Public Hostname 必须指向 `http://localhost:3001`**，不是 3000。
指向 3000 会让数据绕经 Node，速度掉回个位数 Mbps。

## 5. 速度

同一平台、同一区域、同一隧道的对比：

| 部署方式 | 速度 |
|---|---|
| 直连平台域名（无隧道） | 0.07 Mbps |
| **Node 中转 + 隧道**（旧架构） | **8.9 Mbps** |
| 内核直连 + 隧道（本架构，参考同类项目） | **59 Mbps** |

结论：**Node 不能出现在数据面**。它能处理订阅这种几 KB 的请求，但转发视频流量时，用户态拷贝在 0.1 vCPU 上就是硬瓶颈。

仍会受跨境链路影响（RTT 200ms 左右），如果速度仍不满意，只能换更近的区域或改用 VPS + Hysteria2。

## 6. 测试记录

本地实跑（Windows 11 + Node v22.23.5）：

| 项目 | 结果 |
|---|---|
| `node --check index.js` | 通过 |
| `node index.js --print-config` | 单入站 `vless@3001 /vless`，出站 `direct` |
| 功能测试（12 项断言） | **12 通过 / 0 失败** |
| Clash YAML 能被 js-yaml 正常解析 | 通过（自写序列化器，无第三方依赖） |

覆盖：healthz 字段、节点数（443+2053）、隧道域名识别、无令牌模式、`/sub` 三种格式、UUID 与地址正确、错误路径 404。

**未验证**

| 项 | 原因 |
|---|---|
| 镜像内真实运行 | 本机无 Docker，需以 CI 构建结果为准 |
| 59 Mbps 是否复现 | 需部署后实测 |
| 客户端真实导入 | 环境内无客户端 |

## 7. 已知限制

- **只有 VLESS-WS 一种协议**。多协议要求多个入口端口，而一个隧道 hostname 只能指向一个端口，硬塞回去就得让 Node 中转，速度会崩。取舍选了速度。
- 只能走 HTTP/WebSocket（平台限制）。Reality / Hysteria2 需要公网 TCP/UDP，PaaS 免费档不提供（L4 负载均衡器 $50/月）。
- 无管理后台、无二维码。
- `CONFIG.UUID` 是公开的，知道域名的人就能用你的节点；要保护就给 `SUB_TOKEN` 填一串。

## 8. 文件清单

| 文件 | 作用 |
|---|---|
| `index.js` | 全部逻辑：CONFIG 配置区、sing-box 编排、订阅三种格式 |
| `Dockerfile` | Alpine + node + sing-box + cloudflared |
| `.github/workflows/docker.yml` | 手动触发的多架构构建与冒烟测试 |
| `.gitattributes` | 强制 LF，防止 Dockerfile 被 CRLF 破坏 |
| `README.md` | 本文档 |

**没有 npm 依赖**，构建时不需要 `npm install`，也没有 `node_modules`。Clash 的 YAML 由 `index.js` 内部一个 40 行的序列化器生成。

## 9. 许可证

MIT
