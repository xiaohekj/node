# syntax=docker/dockerfile:1
FROM alpine:3.22

LABEL org.opencontainers.image.title="subdock" \
      org.opencontainers.image.description="Minimal self-hosted subscription service: one node set -> Clash / V2RayN / sing-box" \
      org.opencontainers.image.licenses="MIT"

# Node.js + npm 来自 Alpine 官方仓库（3.22 提供 Node 22.x，内置 node:sqlite）
RUN apk add --no-cache \
      bash \
      ca-certificates \
      curl \
      nodejs \
      npm \
      openssl \
      tzdata \
      wget \
 && addgroup -S -g 10001 app \
 && adduser -S -u 10001 -G app -h /app app

WORKDIR /app

# 先装依赖，利用构建缓存：只有 package.json / package-lock.json 变化时才重新安装
# 用 npm ci 严格按 lockfile 还原完整依赖树（含传递依赖），避免构建结果漂移
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/*

COPY index.js argosbx.sh ./
RUN chmod 0755 /app/argosbx.sh \
 && mkdir -p /data \
 && chown -R app:app /app /data

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    STORAGE=auto \
    TZ=Asia/Shanghai

# 非 root 运行
USER app

EXPOSE 3000
VOLUME ["/data"]

# 使用 busybox wget 做健康检查，避免额外安装 curl 之外的工具
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

ENTRYPOINT ["/app/argosbx.sh"]
