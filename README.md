# subdock

一个容器 = 一个 VLESS-WS 节点 + 一个订阅地址。

| 项 | 值 |
|---|---|
| 协议 | VLESS + WebSocket + TLS |
| 订阅 | `https://<域名>/sub`，Clash / v2rayN / sing-box / 小火箭通用 |
| 端口 | `3000` 订阅服务，`3001` 数据面（内部） |
| 环境变量 | **不需要**，配置全在 `index.js` 顶部 |

下面按「Fork 之后」的顺序写，照着做即可。

---

## 一、Fork 并构建镜像

### 1.1 Fork 仓库

页面右上角 **Fork** → 选中你的账号。

> 建议 Fork 后把仓库设为 **Private**（Settings → 最下方 Change visibility → Make private）。
> 原因：`index.js` 里会写隧道 token，公开仓库等于公开密钥。

### 1.2 开启 Actions 写权限

**Settings → Actions → General** → 拉到底部 **Workflow permissions** → 选 **Read and write permissions** → **Save**

> 不设这一步，推送镜像会报 `denied: permission_denied`。
> 只需做一次，永久有效。

### 1.3 手动触发构建

**Actions** → 左侧选 `docker` → 右侧 **Run workflow**：

| 输入 | 填什么 |
|---|---|
| Use workflow from | `main` |
| tag | `v1.0.0`（**不能填 latest**，见下方说明） |
| latest | 勾选 |

点绿色 **Run workflow**，等 2～4 分钟。

### 1.4 确认构建成功

工作流里有两个 job，都要变绿：

| Job | 作用 |
|---|---|
| `build` | 构建 amd64 + arm64 镜像并推送 |
| `smoke` | 真实启动容器，校验 `/healthz` 与订阅输出 |

产物地址：

```
ghcr.io/<你的用户名>/<仓库名>:v1.0.0
```

> **为什么 tag 不能填 `latest`**：Northflank 导入镜像时不允许目标标签为 `latest`，也不允许覆盖同名标签。所以每发一版用一个新版本号。

---

## 二、部署到 Northflank

### 2.1 创建服务

**Workloads → Services → + New → Service**

| 字段 | 填什么 |
|---|---|
| Name | `xiaohe`（任意） |
| Deployment source | **Northflank**（用镜像库里的） |
| Image | `<你的镜像名>` |
| Group | `No group` |
| Image tag | `v1.0.0` |

> 若镜像库里还没有，先到 **Config & data → Images** 导入 `ghcr.io/<用户名>/<仓库名>:v1.0.0`。
> 也可以直接选 **External image**，填完整地址 `ghcr.io/<用户名>/<仓库名>:latest`，不用导入。

### 2.2 网络

**+ Add port**：

| 字段 | 值 |
|---|---|
| Port | `3000` |
| Protocol | `HTTP` |
| Accessibility | `Public` |

> 只需要这一个端口。`3001` 是容器内部的，不要暴露。

### 2.3 环境变量

**留空。**

全部配置写在 `index.js` 顶部的 `CONFIG` 里，部署时不需要填任何变量。

### 2.4 资源与健康检查

| 项 | 值 |
|---|---|
| 计算计划 | `nf-compute-10`（0.1 vCPU / 256 MB） |
| 实例数 | `1` |
| 健康检查 | `GET /healthz`，端口 `3000` |
| 卷 | 不需要 |

点 **Create service**，等状态变 **Running**。

### 2.5 验证

浏览器打开：

```
https://<你的域名>/healthz
```

正常返回：

```json
{"status":"ok"}
```

- 只返回状态码和状态字段，不带任何服务特征（节点数、隧道域名等只看启动日志）
- 若内核挂掉，返回 **HTTP 503** + `{"status":"error"}`，平台会据此重启容器

---

## 三、配置固定隧道（可选，推荐）

不配置也能用，但隧道域名是临时的，**重启后会变**，客户端要重新拉订阅。

隧道只会启动一种：**填了 `ARGO_TOKEN` 就走固定隧道，没填就走临时隧道**，不会同时开两个。

### 3.1 创建隧道

Cloudflare → **Zero Trust → Networks → Tunnels → Create a tunnel** → 选 **Cloudflared** → 起名 → 复制 **token**（`eyJ...` 开头）。

### 3.2 添加 Public Hostname

在该隧道里 **+ Add a public hostname**：

| 字段 | 值 |
|---|---|
| Subdomain | `node` |
| Domain | 你的域名 |
| Service Type | `HTTP` |
| URL | **`127.0.0.1:3001`** |

> ⚠️ 必须填 `3001`，不能填 `3000`。
> `3000` 只提供订阅，不转发流量，填错会连不上。
> 用 `127.0.0.1` 而不是 `localhost`：Alpine 里 `localhost` 可能先解析到 `::1`，而内核只监听 IPv4。

### 3.3 填进 CONFIG

编辑 `index.js` 第 26 行附近：

```js
const CONFIG = {
  ARGO_TOKEN: 'eyJhIjoi...',        // 3.1 复制的 token
  ARGO_DOMAIN: 'node.example.com',  // 3.2 填的域名
  ...
};
```

提交后重新触发一次构建（新 tag，如 `v1.0.1`），再在 Northflank 里切换镜像。

### 3.4 重启后确认

日志中应出现：

```
cloudflared 已启动（固定隧道）
Cloudflare 后台的 Public Hostname 必须指向 http://127.0.0.1:3001
```

---

## 四、获取订阅地址

### 4.1 地址格式

```
https://<平台域名>/sub
```

例子：

```
https://p01--xiaohe--wtnxwqw5r7yx.code.run/sub
```

### 4.2 直接粘进客户端

同一个地址，各客户端自动识别格式：

| 客户端 | 返回 |
|---|---|
| Clash Verge / mihomo / Stash | YAML |
| sing-box 系 | JSON |
| v2rayN / 小火箭 / Hiddify | Base64 |

想看具体格式，加参数：

```
?target=clash
?target=v2rayn
?target=singbox
```

### 4.3 加订阅令牌（可选）

默认无令牌，知道地址即可订阅。要加保护，改 CONFIG：

```js
SUB_TOKEN: 'mysecret',
```

地址变成 `https://<域名>/sub/mysecret`。

---

## 五、修改配置

所有配置都在 `index.js` 顶部 `CONFIG`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `UUID` | 固定值 | 节点 UUID，可自己换（格式 8-4-4-4-12） |
| `ARGO_TOKEN` | 空 | 固定隧道 token，留空用临时隧道 |
| `ARGO_DOMAIN` | 空 | 固定隧道域名 |
| `SUB_PATH` | `/sub` | 订阅路径 |
| `SUB_TOKEN` | 空 | 空 = 不校验；填了就要带令牌 |
| `NODE_NAME` | `subdock` | 节点名前缀 |
| `PUBLIC_PORTS` | `443` | 客户端连接端口，逗号分隔。`2053` 实测延迟常超 1000ms，需要备用时再改成 `443,2053` |
| `CF_HOSTS` | `saas.sin.fan` | 优选入口，格式 `域名` / `域名:端口` / `IP:端口#备注`，逗号分隔；填 `none` 关闭 |
| `PUBLIC_HOST` | 空 | 强制节点域名；空 = 自动用隧道域名 |
| `TUNNEL_PROTOCOL` | `http2` | 隧道协议：`http2` / `quic` / `auto`。容器网络对 UDP 限速时保持 http2 |
| `WS_PATH` | `/ws` | WebSocket 路径，改动后客户端要重新拉订阅 |
| `MULTIPLEX` | `1` | 服务端多路复用。开着时客户端开 mux 也能正常协商；设 `0` 关闭 |
| `SINGBOX_MEM` | `96MiB` | 内核对内存软上限（GOMEMLIMIT）。内存 ≥1GB 的平台建议 `512MiB`；`0` = 不限制 |
| `CLOUDFLARED_MEM` | `64MiB` | 隧道进程的内存软上限。内存 ≥1GB 的平台建议 `128MiB`；`0` = 不限制 |
| `TUNNEL_IP_VERSION` | `4` | 连 CF 边缘用 IPv4；容器 IPv6 残缺时不要改成 6 |

优选入口示例：

```js
CF_HOSTS: 'saas.sin.fan,cf.example.com:2053#移动,cf2.example.com:2083#联通',
```

节点名默认是 `subdock-cf1-443`，带备注时直接用备注作节点名。

**每个字段都支持两种改法**：改上面的 `CONFIG`，或加同名环境变量（环境变量优先，改完重启服务即生效，不用重新构建）。

---

## 六、常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 构建报 `permission_denied` | 没开 Actions 写权限 | 回到 1.2 |
| 构建报 `sing-box: not found` | 用了 glibc 包 | 已修复，同步最新代码 |
| 导入镜像提示 tag 已存在 | 同名标签不能覆盖 | 换个新版本号构建 |
| 健康检查一直红 | 端口不是 3000 / 协议不是 HTTP | 检查 2.2 |
| `/healthz` 返回 503 | 内核没起来 | 看日志里 `sing-box` 开头的行 |
| `/sub` 返回 503 | 隧道还没就绪 | 等几秒重试；固定隧道检查 3.2 是否填 3001 |
| 节点能连但打不开网页 | 隧道指向了 3000 | 改成 `127.0.0.1:3001` |
| 重启后订阅地址变了 | 用了临时隧道 | 按第三节配固定隧道 |
| 日志出现「收到发往 3000 的 WebSocket」 | 同「节点能连但打不开网页」 | 改 `127.0.0.1:3001` |
| 客户端提示节点重名 | 旧版本 CF 节点名重复 | 已修复，用新版本 |

---

## 七、文件说明

| 文件 | 作用 |
|---|---|
| `index.js` | 全部逻辑与配置 |
| `Dockerfile` | 镜像定义（含 sing-box 与 cloudflared） |
| `.github/workflows/docker.yml` | 手动触发的构建流程（网页上传不支持文件夹，需手动创建） |

无 npm 依赖，构建时不执行 `npm install`。
