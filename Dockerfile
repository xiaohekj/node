# syntax=docker/dockerfile:1
FROM alpine:3.22

ARG TARGETARCH
ARG SINGBOX_VERSION=1.14.6
ARG WITH_CLOUDFLARED=1

LABEL org.opencontainers.image.title="subdock" \
      org.opencontainers.image.description="Self-hosted node service: sing-box + one subscription URL for Clash / V2RayN / sing-box" \
      org.opencontainers.image.licenses="MIT"

# 显式设置 PATH，避免 /usr/local/bin 不在搜索路径里
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN apk add --no-cache \
      bash \
      ca-certificates \
      curl \
      gcompat \
      nodejs \
      npm \
      tzdata \
      wget \
 && addgroup -S -g 10001 app \
 && adduser -S -u 10001 -G app -h /app app

# sing-box 内核：Alpine 用 musl 变体（默认包是 glibc 动态链接，在 musl 上会 "not found"）
ARG SINGBOX_FLAVOR=-musl
RUN set -eux; \
    case "${TARGETARCH}" in amd64|arm64) ;; *) echo "unsupported arch: ${TARGETARCH}"; exit 1 ;; esac; \
    mkdir -p /tmp/sb; got=""; \
    for flavor in "${SINGBOX_FLAVOR}" ""; do \
      url="https://github.com/SagerNet/sing-box/releases/download/v${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}${flavor}.tar.gz"; \
      if curl -fsSL -o /tmp/sb.tgz "$url"; then got="$url"; break; fi; \
      echo "download failed: $url"; \
    done; \
    test -n "$got" || { echo "no usable sing-box archive"; exit 1; }; \
    echo "downloaded: $got"; \
    tar -xzf /tmp/sb.tgz -C /tmp/sb; \
    install -m 0755 "$(find /tmp/sb -type f -name sing-box | head -n 1)" /usr/local/bin/sing-box; \
    rm -rf /tmp/sb /tmp/sb.tgz; \
    ls -l /usr/local/bin/sing-box; \
    /usr/local/bin/sing-box version

# cloudflared：可选，用于 Cloudflare 固定/临时隧道
RUN set -eux; \
    if [ "${WITH_CLOUDFLARED}" = "1" ]; then \
      curl -fsSL -o /usr/local/bin/cloudflared \
        "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${TARGETARCH}"; \
      chmod 0755 /usr/local/bin/cloudflared; \
      /usr/local/bin/cloudflared --version; \
    fi

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/*

COPY index.js argosbx.sh ./
RUN chmod 0755 /app/argosbx.sh \
 && chown -R app:app /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    SINGBOX_PORT=3001 \
    RUN_DIR=/tmp \
    TZ=Asia/Shanghai

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

ENTRYPOINT ["/app/argosbx.sh"]
