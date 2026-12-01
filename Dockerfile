# syntax=docker/dockerfile:1
FROM alpine:3.22

ARG TARGETARCH
ARG SINGBOX_VERSION=1.14.6
ARG WITH_CLOUDFLARED=1

LABEL org.opencontainers.image.title="subdock" \
      org.opencontainers.image.description="Zero-config VLESS-WS node with one subscription URL" \
      org.opencontainers.image.licenses="MIT"

ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# 没有 npm 依赖，只装 node 运行时
RUN apk add --no-cache \
      ca-certificates \
      curl \
      gcompat \
      nodejs \
      tzdata \
      wget \
 && addgroup -S -g 10001 app \
 && adduser -S -u 10001 -G app -h /app app

# sing-box：Alpine 用 musl 变体（默认包是 glibc 动态链接，在 musl 上会 not found）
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
    tar -xzf /tmp/sb.tgz -C /tmp/sb; \
    install -m 0755 "$(find /tmp/sb -type f -name sing-box | head -n 1)" /usr/local/bin/sing-box; \
    rm -rf /tmp/sb /tmp/sb.tgz; \
    /usr/local/bin/sing-box version

# cloudflared：隧道用
RUN set -eux; \
    if [ "${WITH_CLOUDFLARED}" = "1" ]; then \
      curl -fsSL -o /usr/local/bin/cloudflared \
        "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${TARGETARCH}"; \
      chmod 0755 /usr/local/bin/cloudflared; \
      /usr/local/bin/cloudflared --version; \
    fi

WORKDIR /app
COPY index.js ./
RUN chown -R app:app /app

ENV NODE_ENV=production TZ=Asia/Shanghai

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:3000/healthz" || exit 1

CMD ["node", "/app/index.js"]
