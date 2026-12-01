#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0
# 生产数据备份：PostgreSQL（含平台、Django 与全部业务应用表）+ MinIO + AI 会话卷

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_BASE="$PROJECT_ROOT/deployment/docker-compose.yml"
COMPOSE_PROD="$PROJECT_ROOT/deployment/docker-compose.prod.yml"
ENV_FILE="${ENV_FILE:-$PROJECT_ROOT/.env}"

OUT_DIR="${1:-}"
SKIP_MINIO="${SKIP_MINIO:-0}"
SKIP_SESSIONS="${SKIP_SESSIONS:-0}"

COMPOSE_ARGS=()
[[ -f "$ENV_FILE" ]] && COMPOSE_ARGS+=(--env-file "$ENV_FILE")
COMPOSE_ARGS+=(-f "$COMPOSE_BASE")
if [[ -f "$COMPOSE_PROD" ]]; then
    COMPOSE_ARGS+=(-f "$COMPOSE_PROD")
fi

TS="$(date +%Y%m%d-%H%M%S)"
if [[ -z "$OUT_DIR" ]]; then
    OUT_DIR="$PROJECT_ROOT/backups/$TS"
fi
mkdir -p "$OUT_DIR"

echo "============================================================"
echo "  NetOps Production - Backup (Linux)"
echo "  Output: $OUT_DIR"
echo "============================================================"

PG_USER="netops"
PG_DB="netops_agent"
MINIO_USER="netops"
MINIO_PASS=""
MINIO_BUCKET="netops-files"
if [[ -f "$ENV_FILE" ]]; then
    while IFS='=' read -r key val; do
        [[ "$key" =~ ^# ]] && continue
        val="${val%$'\r'}"
        val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
        case "$key" in
            POSTGRES_USER) PG_USER="$val" ;;
            POSTGRES_DB) PG_DB="$val" ;;
            MINIO_ACCESS_KEY) MINIO_USER="$val" ;;
            MINIO_SECRET_KEY) MINIO_PASS="$val" ;;
            MINIO_BUCKET_NAME) MINIO_BUCKET="$val" ;;
        esac
    done < <(grep -E '^(POSTGRES_USER|POSTGRES_DB|MINIO_ACCESS_KEY|MINIO_SECRET_KEY|MINIO_BUCKET_NAME)=' "$ENV_FILE" || true)
fi

echo ""
echo "==> PostgreSQL binary dump (${PG_DB})"
PG_FILE="$OUT_DIR/postgres-${PG_DB}.dump"
docker compose "${COMPOSE_ARGS[@]}" exec -T postgres pg_dump -Fc -U "$PG_USER" -d "$PG_DB" > "$PG_FILE"
echo "  [OK] postgres -> $PG_FILE"

MINIO_ENTRY="null"
if [[ "$SKIP_MINIO" != "1" ]]; then
    echo ""
    echo "==> MinIO bucket mirror ($MINIO_BUCKET)"
    MINIO_OUT="$OUT_DIR/minio-$MINIO_BUCKET"
    mkdir -p "$MINIO_OUT"
    NETWORK="$(docker inspect netops-minio --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' 2>/dev/null || true)"
    if [[ -z "$NETWORK" ]]; then
        echo "  [WARN] netops-minio 未运行，跳过 MinIO 备份"
    elif [[ -z "$MINIO_PASS" ]]; then
        echo "  [WARN] .env 未配置 MINIO_SECRET_KEY，跳过 MinIO 备份"
    else
        docker run --rm \
            --network "$NETWORK" \
            -e "MC_HOST_local=http://${MINIO_USER}:${MINIO_PASS}@minio:9000" \
            -v "${MINIO_OUT}:/backup" \
            pgsty/mc@sha256:6ecdaec70bc5e8cf9d0e9a70c190f3beb1c83f11617ff4333f1fcd71ab1daf18 \
            mirror --overwrite "local/${MINIO_BUCKET}" /backup/
        MINIO_ENTRY="\"minio-${MINIO_BUCKET}\""
        echo "  [OK] minio -> $MINIO_OUT"
    fi
fi

SESSIONS_ENTRY="null"
if [[ "$SKIP_SESSIONS" != "1" ]]; then
    echo ""
    echo "==> Assistant sessions volume"
    SESS_VOL="$(docker inspect netops-fastapi --format '{{range .Mounts}}{{if eq .Destination "/app/.runtime/assistant-sessions"}}{{.Name}}{{end}}{{end}}' 2>/dev/null || true)"
    if [[ -n "$SESS_VOL" ]]; then
        docker run --rm --network none \
            --mount "type=volume,source=${SESS_VOL},target=/source,readonly" \
            --mount "type=bind,source=${OUT_DIR},target=/backup" \
            alpine:3.21 tar -czf /backup/assistant-sessions.tar.gz -C /source .
        SESSIONS_ENTRY="\"assistant-sessions.tar.gz\""
        echo "  [OK] sessions -> $OUT_DIR/assistant-sessions.tar.gz"
    else
        echo "  [INFO] 未发现挂载的 assistant-sessions 卷，跳过"
    fi
fi

cat > "$OUT_DIR/manifest.json" <<EOF
{
  "timestamp": "$TS",
  "postgres": "postgres-${PG_DB}.dump",
  "minio": ${MINIO_ENTRY},
  "assistant_sessions": ${SESSIONS_ENTRY},
  "note": "Restore PostgreSQL via pg_restore -Fc and MinIO bucket together."
}
EOF

echo ""
echo "[完成] 备份目录: $OUT_DIR"
