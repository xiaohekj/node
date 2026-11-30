#!/bin/bash
# 容器入口：环境自检 + 前台启动（保持 PID 1，能收到 SIGTERM 并优雅关闭内核）
set -euo pipefail

APP_DIR="${APP_DIR:-/app}"
PORT="${PORT:-3000}"
RUN_DIR="${RUN_DIR:-/tmp}"
SINGBOX_BIN="${SINGBOX_BIN:-/usr/local/bin/sing-box}"

log() { printf '%s [entrypoint] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# 允许 `docker run <image> bash` 之类覆盖启动命令，方便排障
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

cd "$APP_DIR" || { log "错误：工作目录 $APP_DIR 不存在"; exit 1; }

mkdir -p "$RUN_DIR" 2>/dev/null || true
if [ ! -w "$RUN_DIR" ]; then
  log "错误：运行目录 $RUN_DIR 不可写"
  exit 1
fi

if [ ! -x "$SINGBOX_BIN" ]; then
  log "错误：找不到 sing-box（$SINGBOX_BIN）"
  exit 1
fi

if [ -z "${SEED:-}" ]; then
  log "警告：未设置 SEED，本次启动会生成临时种子，重启后节点参数与订阅地址都会变化"
fi

if [ -z "${PUBLIC_HOST:-}" ]; then
  log "提示：未设置 PUBLIC_HOST，节点地址将从请求的 Host 头推导（适用于 PaaS 动态域名）"
fi

log "启动 subdock | node=$(node -v) sing-box=$("$SINGBOX_BIN" version 2>/dev/null | head -n 1 || echo unknown) port=${PORT}"
exec node index.js
