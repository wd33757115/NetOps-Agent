# Linux 部署（Docker Compose）

所有服务均运行在容器中：基础四件套（PostgreSQL、Redis、RabbitMQ、MinIO）、一次性数据库迁移作业（`migrate`）、Django BFF、React 前端（Nginx）、FastAPI 网关（内嵌 DSH AI 运行时，挂载 `assistant-sessions` 持久卷）、巡检 Worker（`celery-patrol`）、控制与设备 Worker（`celery-control`）、AI/应用包 Worker（`celery-ai`）以及定时调度器（`celery-beat`）。

---

## 1. 环境准备

- Linux 主机，已安装 Docker Engine（>= 24）与 Docker Compose v2.24+（生产覆盖文件使用 `!override`）。
- 建议先为脚本赋执行权限（在仓库根目录执行）：

```bash
chmod +x scripts/prod/*.sh
```

## 2. 一键安装与初始化配置

```bash
./scripts/prod/install.sh
```

`install.sh` 会自动完成：
1. 检查 Docker Engine 与 Compose >= 2.24；
2. 若 `.env` 不存在，从 `.env.example` 自动生成 `.env` 并写入强随机密钥（`SECRET_KEY`、`JWT_SECRET_KEY`、`NETOPS_APP_INTERNAL_SECRET`、`ITSM_WEBHOOK_SECRET`、`POSTGRES_PASSWORD`、`RABBITMQ_PASSWORD`、`MINIO_SECRET_KEY`、`DEVICE_ACCESS_CREDENTIAL_KEY`，权限 `600`；绝不覆盖已有 `.env`）；
3. 校验 Compose 配置、拉取中间件镜像并构建全部应用镜像（默认包含 `celery-ai`，可用 `--no-ai` 关闭）。

随后编辑 `.env` 填入两项环境相关配置，并执行预检：

- `DEEPSEEK_API_KEY`：大模型密钥（AI 问答、规则生成与公文需要）
- `DJANGO_ALLOWED_HOSTS`：实际访问的服务器 IP 或域名（逗号分隔，如 `localhost,127.0.0.1,10.0.0.5,netops.example.com`）

```bash
./scripts/prod/check_env.sh
```

## 3. 启动与首次启用应用

```bash
./scripts/prod/start.sh
```

`start.sh` 默认以生产模式启动（所有中间件与内部端口仅绑定 `127.0.0.1`，默认启用 AI 栈与 `celery-ai`），并自动完成：
- 环境预检（`check_env.sh`）
- `docker compose up -d --build`（`migrate` 容器自动执行 `bootstrap apply` 完成平台、Django 及所有应用包迁移）
- 主动轮询等待 FastAPI、Django BFF、React 健康就绪
- 校验锁定依赖（含 DSH SDK/runtime）、数据库状态、应用包状态及冒烟测试

首次启动后，按依赖顺序启用所需业务应用（被依赖包放在前面）：

```bash
./scripts/prod/start.sh --skip-build --enable-apps \
  device-management,inspection,rule-governance,device-access,netconf-api,topology,topology-draw,firewall-policy,resource-ledger,official-documents,scheduled-task,delivery-probe,materials,assistant
```

> 关键依赖链：`netconf-api` 依赖 `device-access`、`rule-governance`；`topology` 依赖 `device-access`、`rule-governance`、`netconf-api`；`topology-draw` 依赖 `topology`；`assistant` 依赖 `materials`。

首次初始化时，若无任何超级管理员，`migrate` 会创建默认管理员 `admin`（密码 `admin123`），登录后请立即在“系统管理 → 用户”中重置密码。

## 4. 升级与停止

### 平滑升级已修改代码的应用包

当更新了 `src/apps/<pkg>/` 下的代码并拉取到服务器后，使用 `--upgrade-apps`（按依赖在前、依赖方在后的顺序列出变更包及其依赖方）：

```bash
./scripts/prod/backup.sh
git pull
./scripts/prod/start.sh --upgrade-apps device-access,netconf-api,topology,topology-draw,assistant
```

脚本会自动先按**逆序**停用并排空目标应用，重建容器并通过 `migrate` 刷新部署指纹，再按**正序**探活重新启用。

### 停止服务

```bash
# 仅停应用层容器，保留 Postgres / Redis / RabbitMQ / MinIO
./scripts/prod/stop.sh --keep-middleware

# 停止全部容器（保留数据卷）
./scripts/prod/stop.sh
```

## 5. 集群部署注意事项

- **严禁多副本运行 `celery-beat`**：多机部署时，仅在一台控制节点运行 `celery-beat`，否则定时巡检与日程任务会重复触发。
- **Celery 严格 ACK**：所有 Worker 已默认开启 `task_acks_late=True`、`task_reject_on_worker_lost=True` 与 `worker_prefetch_multiplier=1`，结合 RabbitMQ 保障 Worker 异常重启不丢任务。
- **HTTPS 反向代理**：浏览器统一访问前端（`3000` 端口或外层 Nginx HTTPS，参考 `deployment/nginx.production.conf.example`），页面、API、SSE、WebSocket 和 `/object-storage/` 文件上传均经由前端容器转发，MinIO 与 RabbitMQ 无需对外暴露。

## 6. 备份

```bash
./scripts/prod/backup.sh
```

导出 PostgreSQL 二进制归档（`pg_dump -Fc`）、MinIO Bucket 镜像与 `assistant-sessions` 会话卷，并生成 `manifest.json`。恢复时请保持数据库与对象存储配套恢复。
