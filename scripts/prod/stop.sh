#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0
# 生产环境 - 停止服务（Linux）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_BASE="$PROJECT_ROOT/deployment/docker-compose.yml"
COMPOSE_AI="$PROJECT_ROOT/deployment/docker-compose.ai.yml"
COMPOSE_PROD="$PROJECT_ROOT/deployment/docker-compose.prod.yml"
ENV_FILE="${ENV_FILE:-$PROJECT_ROOT/.env}"

KEEP_MIDDLEWARE=0
REMOVE_VOLUMES=0
AUTO_YES=0

for arg in "$@"; do
    case "$arg" in
        --keep-middleware) KEEP_MIDDLEWARE=1 ;;
        --volumes) REMOVE_VOLUMES=1 ;;
        -y|--yes) AUTO_YES=1 ;;
        -h|--help)
            cat <<'EOF'
用法: ./scripts/prod/stop.sh [选项]
  --keep-middleware   仅停止应用层容器（react/django/fastapi/celery-*），保留 PG/Redis/RabbitMQ/MinIO
  --volumes           删除所有数据卷（危险操作：会清空数据库与 MinIO，需确认或加 --yes）
  -y, --yes           跳过 --volumes 交互确认
EOF
            exit 0
            ;;
        *) echo "[ERROR] 未知参数: $arg" >&2; exit 1 ;;
    esac
done

echo "============================================================"
echo "  NetOps 生产环境 - 关闭 (Linux)"
echo "============================================================"

cd "$PROJECT_ROOT"

COMPOSE_ARGS=()
if [[ -f "$ENV_FILE" ]]; then
    COMPOSE_ARGS+=(--env-file "$ENV_FILE")
fi
COMPOSE_ARGS+=(-f "$COMPOSE_BASE" -f "$COMPOSE_AI")
if [[ -f "$COMPOSE_PROD" ]]; then
    COMPOSE_ARGS+=(-f "$COMPOSE_PROD")
fi
COMPOSE_ARGS+=(--profile core --profile ai)

if [[ "$KEEP_MIDDLEWARE" == "1" ]]; then
    docker compose "${COMPOSE_ARGS[@]}" stop react drawio django fastapi celery-patrol celery-control celery-beat celery-ai
    echo "[完成] 应用容器已停止（PostgreSQL / Redis / RabbitMQ / MinIO 保持运行）"
    exit 0
fi

if [[ "$REMOVE_VOLUMES" == "1" ]]; then
    if [[ "$AUTO_YES" != "1" ]]; then
        read -r -p "确认删除全部业务数据卷（PostgreSQL / MinIO / RabbitMQ / 会话）？输入 YES 继续: " confirm
        if [[ "$confirm" != "YES" ]]; then
            echo "已取消。"
            exit 1
        fi
    fi
    docker compose "${COMPOSE_ARGS[@]}" down -v
    echo "[完成] 生产环境及所有数据卷已清理"
else
    docker compose "${COMPOSE_ARGS[@]}" down
    echo "[完成] 生产环境已关闭（数据卷已保留）"
fi
