#!/bin/bash
# 容器入口脚本：环境准备 + Node 能力探测 + 前台启动（保持 PID 1，可正常接收 SIGTERM）
set -euo pipefail

APP_DIR="${APP_DIR:-/app}"
DATA_DIR="${DATA_DIR:-/data}"
PORT="${PORT:-3000}"
STORAGE="${STORAGE:-auto}"

log() { printf '%s [entrypoint] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# 允许用 `docker run <image> bash` 之类的方式覆盖启动命令，便于排障
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

# 数据目录：不可写时明确告警，而不是静默丢数据
if ! mkdir -p "$DATA_DIR" 2>/dev/null; then
  log "错误：无法创建数据目录 $DATA_DIR"
  exit 1
fi
if [ ! -w "$DATA_DIR" ]; then
  log "警告：$DATA_DIR 不可写，容器重启后配置会丢失（请挂载持久卷或使用外部 PostgreSQL）"
fi

cd "$APP_DIR" || { log "错误：工作目录 $APP_DIR 不存在"; exit 1; }

NODE_ARGS=()
case "$STORAGE" in
  postgres|pg) ;;
  *)
    # node:sqlite 在 Node 22.5~23.3 需要实验标志，之后的版本不需要；两者都试一次
    if ! node -e "require('node:sqlite')" >/dev/null 2>&1; then
      if node --experimental-sqlite -e "require('node:sqlite')" >/dev/null 2>&1; then
        NODE_ARGS=(--experimental-sqlite)
        log "node:sqlite 需要 --experimental-sqlite，已启用"
      else
        export STORAGE=file
        log "当前 Node 不支持 node:sqlite，自动回退到 JSON 文件存储"
      fi
    fi
    ;;
esac

log "启动 subdock | node=$(node -v) storage=${STORAGE} port=${PORT} data=${DATA_DIR}"
exec node ${NODE_ARGS[@]+"${NODE_ARGS[@]}"} index.js
