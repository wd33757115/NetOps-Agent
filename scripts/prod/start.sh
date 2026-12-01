#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0
# 生产环境 - 一键启动与平滑应用包升级（Linux）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_BASE="$PROJECT_ROOT/deployment/docker-compose.yml"
COMPOSE_AI="$PROJECT_ROOT/deployment/docker-compose.ai.yml"
COMPOSE_PROD="$PROJECT_ROOT/deployment/docker-compose.prod.yml"
ENV_FILE="${ENV_FILE:-$PROJECT_ROOT/.env}"

DEV="${DEV:-0}"
SKIP_PREFLIGHT="${SKIP_PREFLIGHT:-0}"
SKIP_SMOKE="${SKIP_SMOKE:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"
WITH_AI="${WITH_AI:-1}"
ENABLE_APPS="${ENABLE_APPS:-}"
UPGRADE_APPS="${UPGRADE_APPS:-}"
DRAIN_GRACE_SECONDS="${DRAIN_GRACE_SECONDS:-60}"
WAIT_SECONDS="${WAIT_SECONDS:-180}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dev) DEV="1"; shift ;;
        --with-ai) WITH_AI="1"; shift ;;
        --no-ai) WITH_AI="0"; shift ;;
        --skip-build) SKIP_BUILD="1"; shift ;;
        --skip-smoke) SKIP_SMOKE="1"; shift ;;
        --skip-preflight) SKIP_PREFLIGHT="1"; shift ;;
        --enable-apps) ENABLE_APPS="${2:?--enable-apps 需要逗号分隔的应用 ID}"; shift 2 ;;
        --upgrade-apps) UPGRADE_APPS="${2:?--upgrade-apps 需要逗号分隔的应用 ID}"; shift 2 ;;
        -h|--help)
            cat <<'EOF'
用法: ./scripts/prod/start.sh [选项]
  --dev                     不叠加 docker-compose.prod.yml（监听 0.0.0.0）
  --with-ai / --no-ai       是否启用 AI 网关与 celery-ai（默认启用）
  --skip-build              跳过镜像构建，直接启动
  --skip-preflight          跳过 .env 预检
  --skip-smoke              跳过启动后冒烟测试
  --enable-apps a,b         首次启用应用包（依赖在前）
  --upgrade-apps a,b        平滑升级已改代码的应用包（自动反向停用排空 → 重建迁移 → 正向启用）

等价环境变量：DEV / WITH_AI / SKIP_BUILD / SKIP_PREFLIGHT / SKIP_SMOKE / ENABLE_APPS / UPGRADE_APPS / WAIT_SECONDS
EOF
            exit 0
            ;;
        *) echo "[ERROR] 未知参数: $1" >&2; exit 1 ;;
    esac
done

echo "============================================================"
echo "  NetOps 生产环境 - 启动 (Linux)"
echo "============================================================"

cd "$PROJECT_ROOT"

if [[ ! -f "$ENV_FILE" ]]; then
    echo "  [FAIL] $ENV_FILE 不存在，请先运行 ./scripts/prod/install.sh" >&2
    exit 1
fi

COMPOSE_ARGS=(--env-file "$ENV_FILE" -f "$COMPOSE_BASE")
PROFILE_ARGS=(--profile core)
if [[ "$WITH_AI" == "1" ]]; then
    COMPOSE_ARGS+=(-f "$COMPOSE_AI")
    PROFILE_ARGS+=(--profile ai)
    echo "  AI Stack: enabled (fastapi AI + celery-ai)"
else
    echo "  AI Stack: disabled (core only)"
fi
if [[ "$DEV" != "1" && -f "$COMPOSE_PROD" ]]; then
    COMPOSE_ARGS+=(-f "$COMPOSE_PROD")
    echo "  Mode:     production (127.0.0.1 bind)"
else
    echo "  Mode:     dev (all interfaces)"
fi

if [[ "$SKIP_PREFLIGHT" != "1" ]]; then
    echo ""
    echo "==> Environment preflight"
    ENV_FILE="$ENV_FILE" bash "$SCRIPT_DIR/check_env.sh"
fi

# 如指定了 UPGRADE_APPS 且 django 容器当前在运行，先逆序 disable + drain（依赖方先停）
IFS=',' read -r -a upgrade_list <<< "$UPGRADE_APPS"
if [[ -n "$UPGRADE_APPS" ]]; then
    django_running="$(docker compose "${COMPOSE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -x django || true)"
    if [[ -n "$django_running" ]]; then
        echo ""
        echo "==> Draining Apps to upgrade (reverse dependency order): $UPGRADE_APPS"
        for (( idx=${#upgrade_list[@]}-1; idx>=0; idx-- )); do
            app_id="${upgrade_list[$idx]// /}"
            [[ -z "$app_id" ]] && continue
            docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages disable "$app_id" || true
            deadline=$(( $(date +%s) + DRAIN_GRACE_SECONDS ))
            while true; do
                state="$(docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages status --compact 2>/dev/null | awk -v a="$app_id" '$1==a {print $3; exit}')"
                [[ "$state" == "disabled" || -z "$state" ]] && break
                if (( $(date +%s) >= deadline )); then
                    echo "  [WARN] $app_id 排空超时（${DRAIN_GRACE_SECONDS}s），强制排空"
                    docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages drain "$app_id" --force || true
                    break
                fi
                docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages drain "$app_id" >/dev/null 2>&1 || true
                sleep 3
            done
            echo "  [OK] $app_id 已停用并排空"
        done
    else
        echo "  [INFO] django 当前未运行，将在启动后直接刷新并启用 UPGRADE_APPS"
    fi
fi

echo ""
echo "==> Docker compose up"
UP_ARGS=(compose "${COMPOSE_ARGS[@]}" "${PROFILE_ARGS[@]}" up -d --remove-orphans)
if [[ "$SKIP_BUILD" != "1" ]]; then
    UP_ARGS+=(--build)
fi
docker "${UP_ARGS[@]}"
echo "  [OK] Containers started"

echo ""
echo "==> Waiting for FastAPI / Django / React readiness (timeout ${WAIT_SECONDS}s)"
deadline=$(( $(date +%s) + WAIT_SECONDS ))
while true; do
    api_ok=0; bff_ok=0; web_ok=0
    docker compose "${COMPOSE_ARGS[@]}" exec -T fastapi curl -fsS --max-time 3 http://127.0.0.1:8000/health >/dev/null 2>&1 && api_ok=1
    docker compose "${COMPOSE_ARGS[@]}" exec -T django curl -fsS --max-time 3 http://127.0.0.1:8001/api/health/ >/dev/null 2>&1 && bff_ok=1
    curl -fsS --max-time 3 http://127.0.0.1:3000/ >/dev/null 2>&1 && web_ok=1
    if [[ "$api_ok" == "1" && "$bff_ok" == "1" && "$web_ok" == "1" ]]; then
        echo "  [OK] FastAPI, Django BFF and React are ready"
        break
    fi
    if (( $(date +%s) >= deadline )); then
        echo "  [FAIL] 服务就绪超时（fastapi=$api_ok django=$bff_ok react=$web_ok），请查看容器日志" >&2
        docker compose "${COMPOSE_ARGS[@]}" "${PROFILE_ARGS[@]}" ps
        exit 1
    fi
    sleep 3
done

echo ""
echo "==> Check locked App dependencies (including DSH SDK/runtime)"
for service in fastapi django; do
    docker compose "${COMPOSE_ARGS[@]}" exec -T -w /app "$service" python -m src.platform.kernel.cli check-dependencies || {
        echo "  [FAIL] App dependencies unavailable in $service; rebuild with --build" >&2
        exit 1
    }
done

echo ""
echo "==> Check platform database readiness"
docker compose "${COMPOSE_ARGS[@]}" run --rm --no-deps migrate python -m src.platform.database.bootstrap check

APP_PROBE_ARGS=(--gateway-url http://fastapi:8000 --frontend-url http://react --wait-seconds 60)
# 若有 UPGRADE_APPS，按正序先 enable，再 enable ENABLE_APPS
combined_apps=()
IFS=',' read -r -a enable_list <<< "$ENABLE_APPS"
for app_id in "${upgrade_list[@]}" "${enable_list[@]}"; do
    app_id="${app_id// /}"
    [[ -z "$app_id" ]] && continue
    seen=0
    for existing in "${combined_apps[@]:-}"; do
        [[ "$existing" == "$app_id" ]] && seen=1 && break
    done
    [[ "$seen" == "0" ]] && combined_apps+=("$app_id")
done

if (( ${#combined_apps[@]} > 0 )); then
    echo ""
    echo "==> Enabling / Upgrading Apps: ${combined_apps[*]}"
    for app_id in "${combined_apps[@]}"; do
        docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages enable "$app_id" "${APP_PROBE_ARGS[@]}"
    done
fi

echo ""
echo "==> Verify enabled App deployments"
docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages verify "${APP_PROBE_ARGS[@]}"
docker compose "${COMPOSE_ARGS[@]}" exec -T django python manage.py app_packages status --compact

echo ""
echo "==> Container status"
docker compose "${COMPOSE_ARGS[@]}" "${PROFILE_ARGS[@]}" ps

if [[ "$SKIP_SMOKE" != "1" ]]; then
    echo ""
    echo "==> Smoke test"
    ENV_FILE="$ENV_FILE" WITH_AI="$WITH_AI" bash "$SCRIPT_DIR/smoke_test.sh" || {
        echo "  [WARN] 冒烟未全部通过，请检查 fastapi / django / celery-* 日志" >&2
        exit 1
    }
fi

echo ""
echo "[完成] React: http://127.0.0.1:3000  Django: http://127.0.0.1:8001"
echo "Assistant: http://127.0.0.1:3000/chat (DSH runs inside Gateway)"
echo "首次启用应用示例: ./scripts/prod/start.sh --skip-build --enable-apps materials,assistant"
echo "应用包升级示例:   ./scripts/prod/start.sh --upgrade-apps device-access,netconf-api,topology,topology-draw,assistant"
