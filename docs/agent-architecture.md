# NetOps Agent 双层架构与业务接入契约

本文档定义 NetOps 业务应用层与 AI 运行时内核层之间的稳定边界。遵循本契约，新增或迭代任何业务能力（拓扑、巡检、设备访问、防火墙、资料库等）时，**不需要修改 `src/platform/agent_runtime/` 下任何代码**。

---

## 1. 架构总览

```text
┌─────────────────────────────────────────────────────────────────┐
│  NetOps 业务应用层（日常业务迭代的唯一主战场）                      │
│  src/apps/{topology, device_access, inspection, materials, ...} │
│  负责：业务表、业务 API、前端工作台、Celery 任务、设备采集协议       │
│  对外向 AI 暴露且仅暴露两样标准产物：                               │
│    ① 声明式业务 Tool（自动经 MCP 暴露，自带超时/标签/审批元数据）    │
│    ② 领域方法论与操作剧本（SKILL.md）                              │
└──────────────────────────┬──────────────────────────────────────┘
                           │  仅通过标准协议：MCP + SKILL.md
                           ▼
┌─────────────────────────────────────────────────────────────────┐
│  AI 运行时内核层（薄壳、业务无关、稳定后基本冻结）                   │
│  src/platform/agent_runtime/  →  DSH Runtime (Cordis 插件全家桶) │
│  DSH 负责：Agent Loop、上下文压缩、Spill、重试、Subagent、Todo、   │
│            人机反问/审批、/compact、Skill 加载                     │
│  薄壳只负责：零缓存鉴权 + 预算/超时控制 + 证据门 + SSE 进度转发      │
└─────────────────────────────────────────────────────────────────┘
```

### AI 运行时内核模块划分（`src/platform/agent_runtime/`）

| 文件 | 职责 |
|---|---|
| `dsh.py` | 进程与会话生命周期（并发槽位 `_slots`、临时/持久会话目录、`dsh_worker.py` 拉起与回收、兼容重导出） |
| `dsh_bridge.py` | 每轮本地回环 FastMCP + LLM 代理（零缓存鉴权 `Guard`、预算/收口控制、证据门、工具元数据收集） |
| `dsh_plugins.py` | DSH Cordis 插件装配清单（`patch_file()`）与原生工具常量 |
| `dsh_interaction.py` | 轮中人机反问/审批路由、`/compact` 回执格式化、首轮会话短标题异步生成 |
| `dsh_prompts.py` | 系统提示词与子代理角色模板 |
| `dsh_guard.cjs` | DSH 侧工具边界守卫（白名单、工作区路径隔离、数据驱动审批规则执行） |
| `dsh_session.cjs` | 持久会话事件与斜杠命令结果回传 |

> **铁律**：`dsh_bridge.py` 和 `dsh_guard.cjs` 严禁硬编码任何具体业务应用工具名（如 `device_access__run`、`topology__trace_path`、`assistant__start_workflow` 等）。

---

## 2. 新业务能力接入 AI 的两步标准契约

### 第一步：声明业务 `Tool`（自带运行元数据）

在业务应用 `src/apps/<app>/backend/tools.py` 中使用 `src/platform/tools/registry.py` 的 `Tool` 声明工具，并在 `src/apps/<app>/app.yaml` 的 `agent.tools` 指向 `TOOLS` 列表：

```python
from src.platform.tools.registry import Tool

TOOLS = [
    Tool(
        name="run",
        description="工具用途与返回格式说明（面向大模型）",
        input_model=MyInputSchema,
        handler=my_handler,
        mutates=True,              # 只读查询留 False；登录设备/触发变更设 True
        evidence=False,            # 是否可直接作为只读证据工具暴露
        label="执行设备诊断命令",   # 可选：前端执行轨迹步骤的中文标题（默认兜底"查询业务数据"）
        timeout_seconds=75.0,      # 可选：单次调用超时秒数（默认 10.0s；MCP 客户端超时自动适配最大值 + 5s）
        approval={                 # 可选：数据驱动的人工审批规则（由 dsh_guard.cjs 通用解释）
            "mode": "command_pattern",   # "always" 或 "command_pattern"
            "field": "commands",         # command_pattern 模式下要匹配的参数字段名（支持字符串或字符串列表）
            "pattern": r"^\s*(ping|tracert|traceroute)\b",
            "reason": "即将在设备（{host}）执行主动发包探测命令：{matched}，需要你一次性批准。",
        },
    ),
]
```

#### `approval` 规则支持两种标准模式

| `mode` | 说明 | 模板占位符 |
|---|---|---|
| `"always"` | 每次调用该工具前均弹出一次性批准卡片；子代理调用时自动拒绝并提示由主代理向用户确认 | `{任意顶层参数名}`，如 `{workflow}` |
| `"command_pattern"` | 对 `args[field]`（字符串或字符串数组）逐项做正则匹配（忽略大小写），命中任一项时触发审批 | `{matched}`（命中的命令以 `；` 拼接）及 `{任意顶层参数名}` |

### 第二步（可选）：提供领域方法论 `SKILL.md`

当业务排查、配置核对或工作流编排存在多步方法论、状态码判读或注意事项时，编写标准 DSH `SKILL.md`（放在业务应用或平台 `skills/<skill-name>/SKILL.md`），由 DSH 官方 `dsh-skill` 插件按需加载——不要把领域细则塞进系统提示词或 `agent_runtime`。

---

## 3. 安全与发布红线

1. **零缓存鉴权**：每次工具调用与模型请求均经 `Bridge.check()` 实时向 Django BFF 核验账号与当前应用权限。
2. **证据门不降级**：所有面向用户的问答结论必须通过 `mcp__netops__submit_answer` 经服务端原文行号/证据编号校验后发布。
3. **禁止绕过终端沙箱**：DSH 内置的 `persistent-bash/pwsh`、`terminal-bash/pwsh` 永久禁用；文件读写仅限当前轮工作区及授权只读目录。
4. **应用包指纹发布**：修改 `src/apps/<pkg>/` 下任意文件后，须通过 `start.ps1 -UpgradeApps` 按依赖顺序刷新部署指纹，否则 BFF 鉴权会返回 503。
