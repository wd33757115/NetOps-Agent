# NetOps-Agent 定时任务与运维日程中心 · 实施计划

> 版本：v1.0（2026-11-17）
> 状态：待执行
> 范围：在已上线的 scheduled-task v0.1.0（通用动作化架构）基础上，补齐可靠性、可观测性与管理能力。

---

## 一、整体目标

### 1.1 这是什么

NetOps-Agent 的**任务基础设施**：平台级统一调度器 + 运维日程中心。任何应用在 manifest 里注册"可调度动作"后，用户即可创建该动作的定时任务；所有任务的执行时间线进入全员可见的日程中心。

### 1.2 设计原则（已随 v0.1.0 落地）

1. **调度器只懂时间，不懂业务**：动作语义（参数结构、范围摘要、状态映射）完全归属属主应用，经 kernel 注册表（`scheduled_actions`）声明。
2. **数据库是唯一状态源**：`next_fire_at` / 执行投影 / 心跳全部落库，进程重启零恢复成本。
3. **确定性幂等**：`request_id = schd-<task_id>-<槽位戳>` → 巡检批次号 uuid5 确定性派生，重复投递不会产生第二个批次；worker 崩溃后由 `status_query` 从批次反推状态自愈。
4. **部署窗口稳定**：跨 schema 窗口运行的查询（dispatch_due / sync / lifecycle）全部显式列，代码新、库旧也稳定。
5. **边界清晰**：日程全员可观测（`access: all-users`）≠ 参数公开（calendar API 只输出摘要，不输出 payload）；写边界由属主应用自己校验。

### 1.3 非目标（v1 不做）

- 事件触发 / 工作流编排 / 审批流（数据模型预留 `trigger_type`，第一期只实现 schedule / manual）
- 每用户时区展示（Schema 预留 `timezone` 列，平台约定北京时间）
- 复杂控件声明式表单（x-widget）——当前单一动作使用手写表单
- 凭据类参数（设备凭据由 device_access 运行时解析，不进 params）

### 1.4 成功标准

- 迁移、服务、注册表单元测试 ≥ 30 个全绿；前端 `npm run check` 全绿
- 端到端烟测：创建任务 → Beat 派发 → 属主动作执行 → 结算 → 日历历史，全链路成功
- 混沌验证清单全部通过（见 §6.4）
- 调度器心跳在 UI 可见，停摆 90 秒内出现横幅
- 三个失配应用（assistant / device-access / topology）经官方脚本恢复后，聊天主页可正常打开

---

## 二、整体架构

### 2.1 组件与职责

```
┌─ kernel（平台契约，共享）──────────────────────────────────────┐
│ registry.scheduled_actions()  动作注册表（manifest 声明+校验）   │
│ bff app_access.decision()     应用准入（all-users 扩展）        │
└──────────────────────────────────────────────────────────────┘
┌─ scheduled-task 应用（时间 + 投影，不懂业务）───────────────────┐
│ tasks 表：任务定义 + 调度参数 + 策略列                          │
│ runs 表：执行投影（仅派发时生成；终态由属主回填）                │
│ dispatch_due (beat 30s)：资格检查 → 乐观占位 → send_task 投递    │
│ sync_runs (beat 60s)：status_query 结算 + 批次缺失超时          │
│ scheduler_health：心跳（存活可观测）                            │
│ job_audit_logs：操作审计                                       │
└──────────────────────────────────────────────────────────────┘
┌─ 属主应用（语义，当前=inspection）─────────────────────────────┐
│ params_model / describe / status_query / 动作 celery task      │
│ 范围语义、批次生命周期、状态映射归巡检所有                       │
└──────────────────────────────────────────────────────────────┘
┌─ Celery + RabbitMQ ──────────────────────────────────────────┐
│ 动作任务投递到属主应用队列；beat 单实例由平台 readiness 强制      │
└──────────────────────────────────────────────────────────────┘
```

### 2.2 数据模型

**现有（0001/0002 已上线）**

- `app_scheduled_task_tasks`：任务定义 + 调度参数 + `action_id` + `params`(JSON)
- `app_scheduled_task_runs`：执行投影（`planned_at` / `status` / `origin_ref` / `summary` / `error`）

**0003 新增（本计划阶段 1）**

| 表 | 新列/新表 | 用途 |
|---|---|---|
| tasks | `misfire_policy` (默认 fire_once) | 错过执行策略：skip / fire_once / catch_up / latest_only |
| tasks | `concurrency_policy` (默认 forbid) | 上次未完成：跳过本次 |
| tasks | `timezone` (默认 Asia/Shanghai) | 每任务时区（cron 按任务时区解释） |
| tasks | `action_version` | 创建/编辑时记录的动作版本 |
| tasks | `consecutive_failures` (int) | 连续失败计数（仅用于通知，不自动暂停业务失败） |
| tasks | `paused_reason` (varchar 256) | 系统自动暂停的原因（版本失配 / 身份失效 / 动作下线） |
| runs | `trigger_type` (schedule / manual) | 触发来源 |
| runs | status 增加 `skipped` | 并发拦截 / misfire 跳过 / 属主未启用 |
| 新表 | `scheduler_health` | 调度心跳：instance、最后 tick 时间、错误计数 |
| 新表 | `job_audit_logs` | 创建/修改/暂停/恢复/删除/触发/管理员代操作 |

### 2.3 关键契约

**动作注册（manifest `backend.scheduled_actions`）**

```yaml
- id: launch_production        # 动作 id（应用内唯一）
  name: 发起在线巡检
  version: '1'                 # 破坏性变更才 bump（维护者契约）
  task: netops.scheduled.patrol_launch          # celery 任务名（属主队列）
  params_model: ...:PatrolLaunchParams          # 参数校验模型
  describe: ...:describe_params                 # params → 可读摘要
  status_query: ...:query_status                # origin → {status, origin_ref, summary, ...}
```

**status_query 返回契约**

```python
{
  "status": "success" | "failed" | "stopped",   # None = 仍在运行
  "origin_ref": "patrol-batch-...",              # 业务结果引用（回填到 runs）
  "summary": {...},                              # 展示用计数
  "started_at": ..., "finished_at": ...,
  "error": "...",                                # 终态时的原因
  "reason_code": "..."                           # 可选：失败分类（通知用）
}
```

**派发资格检查顺序（dispatch_due 内，逐任务）**

```
1. 动作存在于注册表        否 → 任务 paused(reason=动作已下线)     [终态决策]
2. action_version 匹配     否 → 任务 paused(reason=版本升级请重新保存) [终态决策]
3. owner 准入(authorize_worker)  401/403 → paused(reason=创建人身份失效) [终态决策]
                           503/网络异常 → 跳过本轮（暂时性，不暂停）
4. concurrency forbid      上次 run 仍 dispatched → 本次记 skipped + 推进
5. misfire 策略            skip/fire_once/catch_up(上限10)/latest_only
6. 乐观占位 next_fire_at   → send_task(动作.task, args=[owner, params, origin], queue=属主队列)
   即发即忘（不同步等待），origin_ref 由 sync 经 status_query 回填
```

**结算规则（sync_runs 内，逐 dispatched run）**

```
- status_query 返回终态 → 更新投影（origin_ref/summary/duration/error）
- origin_ref 为空 且 planned_at 超过 10 分钟 → failed(批次未创建)
  [批次已存在则永不超时——长批次由 status_query 自然结算]
- status_query 异常 → 计入 health 错误计数，本轮跳过
```

---

## 三、实施步骤

### 阶段 0：基线收敛（运维收尾，非编码）

| # | 事项 | 验收 |
|---|---|---|
| 0.1 | 三个失配应用（assistant / device-access / topology）经 `start.ps1 -UpgradeApps … -EnableApps …`（-Command 数组传参）恢复 enabled | `status --compact` 全 enabled；/chat 主页可打开 |
| 0.2 | 补齐未完成的提交：scheduled-task 应用包（tests 目录被 .gitignore 的 `/tests/unit/*` 规则忽略，需 `git add -f`，与仓库既有 `test_device_access_*.py` 做法一致）、前端 SchedulePage/侧边栏/桌面图标、gitignore 之外的 docs | 分组提交 ≥ 4 个，全部推送到 origin/feat/network-twin |
| 0.3 | 重设计链路端到端烟测（此前被中断）：创建 cron 烟测任务 → 派发 → 批次 → 结算 → 删除 | runs 终态 success 且 origin_ref 为批次号 |

### 阶段 1：可靠性核心（P0，编码主体）

| # | 事项 | 涉及文件 | 验收 |
|---|---|---|---|
| 1.1 | 迁移 0003（上表全部列 + 两张新表，batch_alter_table） | `migrations/versions/0003_*.py`、`app.yaml head` | 迁移测试断言新列与新表 |
| 1.2 | cronutil 时区参数化（默认 Asia/Shanghai） | `cronutil.py` | 既有 6 个 cron 测试不回归 |
| 1.3 | dispatch_due 资格状态机（检查顺序见 §2.3）+ 移除同步等待 | `service.py` | 新增测试：版本失配暂停 / owner 失效暂停 / 503 跳过 / forbid 跳过 / misfire 四策略 |
| 1.4 | 结算超时（仅批次缺失）+ status_query 异常计数 | `service.py` | 新增测试：批次缺失超时判 failed；批次存在 30 分钟不误判 |
| 1.5 | 手动触发端点 + trigger_type + skipped 状态 | `api.py`、`service.py` | 新增测试：手动触发产生 manual run；并发 forbid 下手动触发 409 |
| 1.6 | 审计写入（服务层全部变更操作） | `service.py`、审计表模型 | 新增测试：每次变更产生审计行 |
| 1.7 | 心跳写入（dispatch_due / sync_runs 每 tick upsert） | `tasks.py`、health 模型 | 新增测试：tick 后心跳行更新 |
| 1.8 | inspection 侧：`patrol_launch_task` 加 `acks_late=True`；`query_status` 输出 `reason_code` | inspection `scheduled_actions.py` | 冒烟验证 |

### 阶段 2：可观测性 + 管理能力（P1 前半）

| # | 事项 | 涉及文件 | 验收 |
|---|---|---|---|
| 2.1 | 心跳 API（GET /health）+ 前端存活横幅（>90s 黄色警告） | `api.py`、ScheduledTaskApp | 截图验收 |
| 2.2 | 管理员视图：admin 可查看全部任务并暂停/触发（审计必写）；普通用户不变 | `api.py`、`service.py`、ScheduledTaskApp | admin 列表含他人任务；审计行 actor=管理员 |
| 2.3 | 前端：`paused_reason` 展示 + 版本失配"重新保存以迁移"引导；skipped 徽标；时区显示统一北京并标注 | ScheduledTaskApp、SchedulePage | 截图验收 |
| 2.4 | runs 保留清理（beat 周任务，默认 180 天，可被环境变量覆盖） | `tasks.py`、`app.yaml schedules` | 迁移测试 + 单测 |

### 阶段 3：通知（P1 后半）

| # | 事项 | 验收 |
|---|---|---|
| 3.1 | 失败/连续失败/自动暂停事件接入站内通知（复用现有通知通道）；成功不推送 | 触发失败后通知中心出现条目 |

### 阶段 4：文档 + 混沌验证 + 发布

| # | 事项 | 验收 |
|---|---|---|
| 4.1 | `docs/scheduler-actions.md` 动作作者指南（注册方式、version 契约、params_model 要求、describe 幂等、status_query 契约） | 文档评审 |
| 4.2 | 混沌验证：kill ai worker（批次缺失超时生效）/ 重启 RabbitMQ（消息存活）/ 手工删批次行（结算超时）/ 停 beat 10 分钟（心跳横幅）/ 禁用 admin 外的 owner（自动暂停） | 清单逐项通过并记录 |
| 4.3 | 部署收敛：stop → start → 两应用 disable/drain/upgrade → bootstrap apply → enable → 端到端烟测 | 探针全过 + 烟测成功 |
| 4.4 | 提交 + 推送 + 总结 | origin/feat/network-twin |

### 后续（P2，仅记录）

- 事件触发（trigger_type=event）
- 资源互斥锁（device 粒度，属主应用 claim 路径实现）
- 队列公平性（定时派发独立队列或优先级，人工巡检不排队）
- x-widget 声明式表单、审批协作

---

## 四、整体验收清单

1. `pytest tests/unit/test_scheduled_task_app.py` ≥ 30 个全绿；`npm run check` 全绿
2. 日程月视图计划/历史/跳过三类事件正确；时区显示统一北京
3. 混沌清单（§阶段 4.2）5 项全过
4. 心跳横幅在停 beat 90 秒后出现，恢复后消失
5. 版本失配任务自动暂停且 `paused_reason` 可见，重新保存后恢复
6. owner 禁用后任务在其下个到期 tick 自动暂停（原因=创建人身份失效）
7. 审计表对每次写操作有一行记录（含管理员代操作）

## 五、风险与回滚

| 风险 | 缓解/回滚 |
|---|---|
| 0003 迁移在 SQLite 单测（batch 重建）与 PG 行为差异 | 迁移测试双跑；生产先 `bootstrap check` 再 apply |
| 部署窗口（代码新/库旧）后台任务崩溃 | dispatch_due/sync/lifecycle 全显式列（v0.1.0 已验证） |
| beat digest 门控静默停摆 | 心跳横幅可见（阶段 2.1）；发布流程固定为 stop → start → 官方 upgrade 链 |
| 并发会话同时改仓库 | 只提交本计划范围内文件；assistant/device_access/topology 的升级走 start.ps1 官方链 |
| fire_once 默认改变停机恢复行为 | 策略可配置，按任务回退 skip |

## 六、工作量估算

| 阶段 | 估算 |
|---|---|
| 阶段 0 基线收敛 | 0.5 天（多为等待探针/烟测） |
| 阶段 1 可靠性核心 | 1 天（迁移 + 状态机 + 测试主体） |
| 阶段 2 可观测/管理 | 1 天 |
| 阶段 3 通知 | 0.5 天 |
| 阶段 4 文档/混沌/发布 | 0.5 天 |
