# 定时任务动作接入指南（应用作者）

> 读者：要把自己的应用动作注册进平台定时任务系统的作者（下一个接入者，如防火墙应用）。
> 参考实现：巡检应用（`src/apps/inspection`）；平台契约：`docs/scheduler-implementation-plan.md`。

平台调度器只懂时间与执行投影：动作的参数结构、范围摘要、状态映射完全归属属主应用。你在 `app.yaml` 声明一个"可调度动作"并实现四个符号，用户即可为它创建定时任务，执行时间线进入全员可见的日程中心。注意：日程全员可观测 ≠ 参数公开，日程 API 只输出摘要、不输出参数。

## 一、接入步骤

### 第 1 步：app.yaml 声明

```yaml
backend:
  queue: netops.firewall                        # 属主队列；声明动作后必填（[a-zA-Z0-9_.-]+）
  task_modules:
  - src.apps.firewall.backend.scheduled_actions # worker 必须加载本模块，celery 任务才会注册
  task_names:
  - netops.firewall.batch_backup                # 路由到本应用队列；全局唯一
  scheduled_actions:
  - id: batch_backup                            # 应用内唯一；[a-z][a-z0-9_-]*
    name: 定时配置备份                           # 必填非空；展示在任务类型下拉与日程
    description: 按备份应用原始流程，定时提交一次批量配置备份
    version: '1'                                # 必填；数字字符串（契约见 §二）
    task: netops.firewall.batch_backup          # celery 任务名（不是 python 符号）
    params_model: src.apps.firewall.backend.scheduled_actions:BackupParams
    describe: src.apps.firewall.backend.scheduled_actions:describe_params
    status_query: src.apps.firewall.backend.scheduled_actions:query_status
```

校验规则（`src/platform/kernel/registry.py` 的 `discover()` / `scheduled_actions()`）：

| 字段 | 规则 |
| --- | --- |
| `id` | 正则 `[a-z][a-z0-9_-]*`，应用内唯一 |
| `name` | 必填，非空字符串 |
| `version` | 必填，数字字符串（如 `'1'`） |
| `task` | celery 任务名字符串；必须同时登记进本应用 `task_names`（路由），且所在模块可由 `task_modules` 加载（注册） |
| `params_model` / `describe` / `status_query` | `src.apps.<包名>.` 开头的 `模块路径:符号` 引用，模块文件（`.py` 或包 `__init__.py`）必须存在 |

校验发生在包发现阶段：任何一条不满足，`discover()` 抛 `ValueError`，整个应用清单无法加载——不是只损失这个动作。真实声明见 `src/apps/inspection/app.yaml` 的 `scheduled_actions` 段。

### 第 2 步：实现四个符号

```python
# src/apps/firewall/backend/scheduled_actions.py
from pydantic import BaseModel

from src.core.celery_tasks.celery_app import celery

TASK = "netops.firewall.batch_backup"


class BackupParams(BaseModel):
    """参数模型：调度器在任务创建/编辑时 model_validate，剔除 request_id 后存储。"""
    device_ids: list[str]
    ticket_id: str | None = None
    request_id: str | None = None   # 存储时被剔除；运行时由 origin 确定性派生（§六）


def describe_params(params: dict) -> str:
    """一句话摘要（展示在全员可见的日程上）。幂等、无副作用、不碰网络。"""
    return f"{len(params['device_ids'])} 台设备"


@celery.task(name=TASK, acks_late=True, reject_on_worker_lost=True)
def batch_backup_task(owner_id: str, params: dict, origin: dict) -> dict:
    """到期动作：提交业务后立即返回 dispatched；终态由 query_status 结算。"""
    request_id = f"schd-{origin['scheduled_task_id']}-{origin['planned_stamp']}"
    ...  # 用 request_id 做确定性幂等键，调本应用原始业务流程
    return {"status": "dispatched", "origin_ref": record_id}


def query_status(params: dict, owner_id: str, origin: dict) -> dict | None:
    """只读：按 origin 反查业务记录，三态返回（§五）。"""
```

### 第 3 步：把 celery task 登记进 task_names

`task_names` 决定路由（任务名 → 属主队列）且全局唯一，重复会在装配时直接报 `Duplicate task name`；动作所在模块必须列入 `task_modules`，否则 worker 根本不加载它。参考 `src/apps/inspection/app.yaml`：`netops.scheduled.patrol_launch` + `scheduled_actions` 模块。

### 第 4 步：部署

走官方启动链，不要手工重启单进程（注册表在包发现时校验、celery 路由在装配时生成）：

```powershell
.\scripts\windows\bootstrap.ps1 -Action apply          # 有新迁移时先执行
.\scripts\windows\start.ps1 -UpgradeApps firewall-policy   # disable → drain → 升级 → enable
```

依赖本应用的应用要一并列入 `-UpgradeApps`（禁用会被依赖阻断）。部署完成后在日程页创建一个真实任务做端到端验证：创建 → Beat 派发 → 动作执行 → 终态结算。

## 二、version 契约

- 数字字符串（`'1'`、`'2'`…）。**只有破坏性参数变更才 bump**：删除必填参数、改变参数语义。非破坏性新增（加可选参数、加新动作）不 bump。
- 任务创建时记录动作版本；失配（任务记录的版本 ≠ 注册表当前版本）时调度器自动暂停任务，提示用户重新保存以迁移。
- 所以 bump 前想清楚：每一次破坏性 bump 都会暂停所有存量任务，等每个 owner 手动重新保存。

## 三、params_model 契约

- pydantic BaseModel。调度器在任务**创建与编辑**时执行 `model_validate`（`scheduled_task/backend/service.py` 的 `_validate_params`），校验失败把异常消息展示给用户——重要约束请用 validator 抛中文消息，pydantic 默认消息是英文技术细节。
- 校验通过后 `model_dump(exclude={'request_id'})` 原样存库：不要把只有运行时才有的字段放进参数；`request_id` 会被剔除（调度器在运行时从 origin 派生，见 §六）。
- **不要在参数里放明文凭据**。设备/系统凭据用引用（凭据 ID），由应用在运行时解析。参数明文落库。
- 范围合法性也在这里裁决：范围不存在、设备无权限等业务校验用 validator 抛出，调度器不解释参数内容。

## 四、describe 契约

签名 `(params: dict) -> str`，在任务创建/编辑时同步执行，结果截断到 256 字符存库。

- **幂等纯函数**：同样参数永远返回同样摘要；不得写库、不得发起任务。
- **不得访问网络/设备**：只能查台账、注册表等本地只读数据源。做设备连接预检会让任务创建卡在 SSH 超时上。参考 `inspection/backend/scheduled_actions.py` 的 `describe_params`——只解析台账。
- 返回**一句话摘要**（如 `"5 台设备 · SW1、SW2、SW3…"`）。它展示在**全员可见**的日程上：不要包含 IP 明细、凭据、工单号等敏感信息。
- 参数非法时抛异常，消息会展示给用户（调度器包装为 400「动作范围校验未通过：…」）。

## 五、status_query 契约

签名 `(params: dict, owner_id: str, origin: dict) -> dict | None`，由调度器 sync 周期调用，把业务终态投影回执行记录。**三态返回，语义必须精确**：

| 返回 | 语义 |
| --- | --- |
| `None` | 业务记录存在，仍在运行 |
| `{"found": False}` | 本次发射对应的业务记录不存在（如批次从未创建）——调度器按"批次缺失"结算为 failed |
| 终态 dict | 见下 |

```python
{
    "status": "success" | "failed" | "stopped",  # 终态；其他值视为仍在运行
    "origin_ref": "fw-backup-...",               # 业务结果引用（回填执行记录，≤64 字符；
                                                 # 调度器兼容历史键名 batch_id，inspection 即此用法）
    "summary": {...},                            # 展示用计数
    "started_at": ..., "finished_at": ...,       # datetime，用于时长计算
    "error": "...",                              # 终态原因（≤900 字符）
    "reason_code": "...",                        # 可选：失败分类（通知用）
}
```

- **必须确定性**：同一 `origin`（`scheduled_task_id` + `planned_stamp`）必须得到同一结果。用它派生业务主键反查——参考 `inspection` 的 `planned_request_id` / `batch_id_for`（uuid5 确定性派生批次号，无需存储映射）。
- **必须只读**：查询不得创建/修改任何业务记录。
- **运行时间可能很长**：业务记录存在的 run 永不超时，长批次由你的终态自然结算；业务记录缺失的 run 按缺失规则超时判 failed。区分"还在跑"与"没创建"是你的责任。
- 异常会被调度器捕获并计入健康错误计数，本轮跳过；持续异常意味着永不结算。
- 注：`inspection` 的 `query_status` 目前对缺失批次返回 `None`（v0.1.0 行为）；新动作请直接按三态实现。

## 六、动作 celery task 契约

- **任务名全局唯一**，建议 `netops.<app>.<action>`（参考 `netops.scheduled.patrol_launch`）。
- **建议 `acks_late=True, reject_on_worker_lost=True`**：worker 崩溃时消息回队，靠 `status_query` 从业务记录反推状态自愈（inspection 的在线/离线任务已是此配置）。
- **签名 `(owner_id: str, params: dict, origin: dict)`**。`origin` 由调度器构造：`{"scheduled_task_id": ..., "planned_stamp": ...}`（北京时间 `%Y%m%d%H%M`）。`request_id = f"schd-{scheduled_task_id}-{planned_stamp}"`，用它确定性派生幂等键——同一槽位重复投递不会产生第二份业务记录。参考 `patrol_launch_task` → `launch_patrol`。
- **尽快返回，不要在任务里等业务跑完**：`dispatched` 表示"业务已受理"。调度器同步等待结果最多 90 秒，超时后 run 保留 dispatched、交由 `status_query` 结算——所以长流程必须异步化。
- **返回值**：

  ```python
  {"status": "dispatched", "origin_ref": record_id}          # 受理成功
  {"status": "failed", "origin_ref": None, "error": "..."}   # 同步拒绝（校验/权限类）
  ```

  同步返回 `failed`/`stopped` 时调度器立即落终态；返回 `dispatched` + 引用时立即回填 `origin_ref`；其余交 `status_query` 结算。
- **HTTPException 转为 failed**：复用业务 API 校验逻辑时在动作内捕获 `HTTPException`，把 detail 消息转成 `failed` 返回（参考 `patrol_launch_task` 的 try/except）；消息写入执行记录 error（≤900 字符）。

## 七、权限模型

- 动作以 **owner_id**（任务创建人）身份执行。调度器只负责传递 owner_id；**实时授权由属主应用自己做**——owner 的应用权限可能在任务创建后被收回。
- 发射前调度器检查 owner 应用准入：owner 被禁用时任务在其下个到期 tick 自动暂停（原因=创建人身份失效）；503/网络异常视为暂时性，跳过本轮不暂停。
- 应用内实时授权范例（`src/apps/inspection/backend/access.py`）：
  - `authorize` → `authorize_worker(user_id, app_id)`：运行时校验用户仍有应用使用权；
  - `authorize_batch(batch_id)`：从业务记录反查 actor 再授权——每个 worker 任务执行前调用，权限变化即时生效。定时动作应同样在执行路径上以 owner_id 调 `authorize_worker`。

## 八、常见错误清单

| 症状 | 原因与规避 |
| --- | --- |
| discover 失败，应用无法加载 | `version` 忘写（必填数字字符串）；或三个符号不在本应用包内、模块文件不存在 |
| worker 报 `Received unregistered task`，run 卡 dispatched | `task` 写成了 python 符号（应为 celery 任务名）；或动作模块没加进 `task_modules`，worker 未加载 |
| 派发路由错误 / 落到默认队列 | task 没登记进 `task_names`，缺少到属主队列的路由 |
| 任务创建很慢甚至卡死 | `describe` 里做了设备连接预检——它同步跑在创建请求里，只许查台账 |
| run 永远停在 dispatched | `status_query` 返回二态：`None` 既当"在跑"又当"记录不存在"，批次缺失的 run 永不结算；或压根没声明 `status_query` |
| 存量任务全部暂停 | bump 了 `version` 但并非破坏性变更——每次破坏性 bump 都要求所有 owner 重新保存 |
| 重复发射产生重复批次 | `request_id` 未从 origin 确定性派生（随手 uuid4） |

## 九、上线检查清单

- [ ] `app.yaml` 动作字段齐全：id / name / version / task / params_model / describe / status_query
- [ ] `task` 是 celery 任务名（非 python 符号）、全局唯一，已登记 `task_names`；所在模块已在 `task_modules`
- [ ] `params_model`：非法参数抛中文消息；无明文凭据；`request_id` 声明为可选
- [ ] `describe`：幂等纯函数、不碰网络、无敏感信息、毫秒级返回
- [ ] `status_query`：只读、确定性、三态语义正确（缺失记录返回 `{"found": False}`）
- [ ] 动作 task：`acks_late=True` + `reject_on_worker_lost=True`；`request_id` 由 origin 派生；HTTPException 转 failed
- [ ] 执行路径做了实时授权（`authorize_worker` 模式）
- [ ] `bootstrap.ps1 -Action apply`（如有迁移）+ `start.ps1 -UpgradeApps <应用及依赖>` 成功
- [ ] 端到端：创建任务 → 派发 → 业务执行 → run 结算 success → 日程历史可见
- [ ] 故障演练：手工删除业务记录 → 该 run 按缺失规则结算为 failed
