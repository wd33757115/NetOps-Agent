#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0
# 生产环境 - 安装初始化与镜像构建（Linux）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_BASE="$PROJECT_ROOT/deployment/docker-compose.yml"
COMPOSE_AI="$PROJECT_ROOT/deployment/docker-compose.ai.yml"
COMPOSE_PROD="$PROJECT_ROOT/deployment/docker-compose.prod.yml"

WITH_AI="${WITH_AI:-1}"
DEV="${DEV:-0}"

for arg in "$@"; do
    case "$arg" in
        --no-ai) WITH_AI="0" ;;
        --with-ai) WITH_AI="1" ;;
        --dev) DEV="1" ;;
        -h|--help)
            cat <<'EOF'
用法: ./scripts/prod/install.sh [选项]
  --with-ai   包含 AI 运行时与 celery-ai Worker（默认开启）
  --no-ai     仅安装核心巡检与平台栈，不构建 celery-ai
  --dev       使用开发端口映射（不叠加 docker-compose.prod.yml）
EOF
            exit 0
            ;;
        *) echo "[ERROR] 未知参数: $arg" >&2; exit 1 ;;
    esac
done

echo "============================================================"
echo "  NetOps 生产环境 - 安装部署 (Linux)"
echo "============================================================"

cd "$PROJECT_ROOT"

if ! command -v docker &>/dev/null; then
    echo "[ERROR] 未检测到 Docker Engine，请先安装 Docker（>= 24）与 Compose 插件（>= 2.24）。" >&2
    exit 1
fi
if ! docker compose version &>/dev/null; then
    echo "[ERROR] 未检测到 docker compose v2 插件。" >&2
    exit 1
fi

# 检查 Docker Compose >= 2.24（生产覆盖文件使用 !override）
compose_ver="$(docker compose version --short 2>/dev/null | sed 's/^v//' || true)"
if [[ -n "$compose_ver" ]]; then
    major="${compose_ver%%.*}"
    rest="${compose_ver#*.}"
    minor="${rest%%.*}"
    if [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]]; then
        if (( major < 2 || (major == 2 && minor < 24) )); then
            echo "[ERROR] Docker Compose 版本过低（当前 ${compose_ver}），需要 >= 2.24。" >&2
            exit 1
        fi
    fi
fi

# 初始化 .env（仅在首次安装且 .env 不存在时自动生成强随机密钥；绝不覆盖已有配置）
if [[ ! -f .env ]]; then
    if [[ ! -f .env.example ]]; then
        echo "[ERROR] 缺少 .env.example 模板文件。" >&2
        exit 1
    fi
    if command -v python3 &>/dev/null; then
        python3 - "$PROJECT_ROOT" <<'PY'
import base64, re, secrets, sys
from pathlib import Path

root = Path(sys.argv[1])
text = (root / ".env.example").read_text(encoding="utf-8-sig")
rmq_pass = secrets.token_hex(24)
values = {
    "SECRET_KEY": secrets.token_hex(32),
    "JWT_SECRET_KEY": secrets.token_hex(32),
    "NETOPS_APP_INTERNAL_SECRET": secrets.token_hex(32),
    "ITSM_WEBHOOK_SECRET": secrets.token_hex(32),
    "POSTGRES_PASSWORD": secrets.token_hex(24),
    "RABBITMQ_USER": "netops",
    "RABBITMQ_PASSWORD": rmq_pass,
    "CELERY_BROKER_URL": f"amqp://netops:{rmq_pass}@rabbitmq:5672//",
    "MINIO_ACCESS_KEY": "netops",
    "MINIO_SECRET_KEY": secrets.token_hex(24),
    "DEVICE_ACCESS_CREDENTIAL_KEY": base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
}
for k, v in values.items():
    pat = rf"^{re.escape(k)}=.*$"
    if re.search(pat, text, re.MULTILINE):
        text = re.sub(pat, lambda _, val=v, key=k: f"{key}={val}", text, flags=re.MULTILINE)
    else:
        text += f"\n{k}={v}\n"
dest = root / ".env"
dest.write_text(text, encoding="utf-8", newline="\n")
PY
        chmod 600 .env
        echo "[OK] 已生成 .env 并自动写入强随机密钥（权限 600）。"
        echo "[WARN] 请在 .env 中填写 DEEPSEEK_API_KEY 及实际服务器访问域名/IP（DJANGO_ALLOWED_HOSTS）。"
    else
        cp .env.example .env
        chmod 600 .env
        echo "[WARN] 未检测到 python3，已直接复制 .env.example 为 .env，请手动替换所有 change-me 密钥！"
    fi
else
    echo "[OK] 检测到已有 .env，保持不变。"
fi

COMPOSE_ARGS=(--env-file "$PROJECT_ROOT/.env" -f "$COMPOSE_BASE")
PROFILE_ARGS=(--profile core)
if [[ "$WITH_AI" == "1" ]]; then
    COMPOSE_ARGS+=(-f "$COMPOSE_AI")
    PROFILE_ARGS+=(--profile ai)
fi
if [[ "$DEV" != "1" && -f "$COMPOSE_PROD" ]]; then
    COMPOSE_ARGS+=(-f "$COMPOSE_PROD")
fi

echo ""
echo "==> 校验 Docker Compose 配置"
docker compose "${COMPOSE_ARGS[@]}" "${PROFILE_ARGS[@]}" config --quiet

echo ""
echo "==> 拉取基础中间件镜像（Postgres / Redis / RabbitMQ / MinIO）"
docker compose "${COMPOSE_ARGS[@]}" pull postgres redis rabbitmq minio

echo ""
echo "==> 构建应用镜像（migrate / fastapi / django / react / celery workers）"
docker compose "${COMPOSE_ARGS[@]}" "${PROFILE_ARGS[@]}" build

echo ""
echo "[完成] 镜像已就绪。请确认 .env 中的 DEEPSEEK_API_KEY 与 DJANGO_ALLOWED_HOSTS 后执行："
echo "  ./scripts/prod/start.sh"
