"""Tool-Use Rule Authoring Agent with SSE streaming and deterministic sandbox tools."""

from __future__ import annotations

import json
import logging
import re
import uuid
from collections.abc import Iterator
from datetime import datetime, timezone
from typing import Any

import httpx

from src.apps.rule_governance.backend.check_items.catalog import CheckItemDefinition
from src.apps.rule_governance.backend.parser.repository import output_signature
from src.apps.rule_governance.backend.studio.sandbox import (
    _unwrap_template_text,
    load_studio_context,
    search_existing_templates,
    simulate_patrol,
    test_textfsm,
)
from src.common.config import get_settings
from src.infrastructure.db.models import ParserControlSetting, RuleAssetCommandUnitRecord
from src.infrastructure.db.postgres import get_db_session
from src.platform.http_tls import client_tls_context

logger = logging.getLogger(__name__)

STUDIO_KEY_PREFIX = "rule-studio:"
MAX_AGENT_ROUNDS = 10

STUDIO_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "read_sample_lines",
            "description": "读取指定脱敏 CLI 样本的完整或局部行内容（行号从 1 开始）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "sample_index": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "样本索引（从 0 开始）",
                    },
                    "start_line": {"type": "integer", "minimum": 1, "default": 1},
                    "end_line": {"type": "integer", "minimum": 1, "default": 120},
                },
                "required": ["sample_index"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_similar_templates",
            "description": "在当前平台已发布的活跃 TextFSM 模板库中检索相似命令，参考同厂商正则写法。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "命令关键词，如 interface / cpu / bgp"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "test_textfsm",
            "description": (
                "使用真实 textfsm 引擎编译模板并在全部正/负样本上执行解析，返回提取结果表、"
                "未匹配非空行（含行号）以及负样本误命中检测。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "template_text": {
                        "type": "string",
                        "description": "完整 TextFSM 模板文本（不要包含 Markdown 代码块围栏）",
                    },
                },
                "required": ["template_text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "simulate_patrol",
            "description": (
                "在真实第四代巡检流水线（TextFSM -> command-adapter/v2 -> 标准化观测 -> 当前态规则评估）"
                "上全量试跑并刷新界面三栏预览。若 TextFSM Value 名称已与检查项字段/维度一致，"
                "adapter_spec 可省略（系统自动构造 V2 映射）。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "template_text": {
                        "type": "string",
                        "description": "完整 TextFSM 模板文本",
                    },
                    "adapter_spec": {
                        "type": "object",
                        "description": "可选：显式 command-adapter/v2 对象（需要单位换算/状态归一化/自定义字段映射时提供）",
                    },
                    "rules_override": {
                        "type": "array",
                        "items": {"type": "object"},
                        "description": "可选：用户明确要求临时覆写/试跑的异常规则列表",
                    },
                },
                "required": ["template_text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bind_check_item",
            "description": "为当前命令选择或切换关联的检查项 ID（须来自可选检查项目录）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "check_item_id": {"type": "string", "description": "目标检查项稳定 ID"},
                },
                "required": ["check_item_id"],
            },
        },
    },
]


def _setting_key(job_id: str, unit_id: str) -> str:
    return f"{STUDIO_KEY_PREFIX}{job_id}:{unit_id}"


def load_studio_session(job_id: str, unit_id: str) -> dict[str, Any]:
    key = _setting_key(job_id, unit_id)
    with get_db_session() as db:
        row = db.get(ParserControlSetting, key)
        if row and isinstance(row.value_json, dict):
            return dict(row.value_json)
    return {
        "check_item_id": None,
        "template_text": "",
        "adapter_spec": None,
        "rules_override": None,
        "simulation": None,
        "messages": [],
        "llm_messages": [],
        "updated_at": None,
    }


def save_studio_session(job_id: str, unit_id: str, state: dict[str, Any]) -> dict[str, Any]:
    key = _setting_key(job_id, unit_id)
    now = datetime.now(timezone.utc)
    payload = {
        **state,
        "messages": list(state.get("messages") or [])[-40:],
        "llm_messages": list(state.get("llm_messages") or [])[-24:],
        "updated_at": now.isoformat(),
    }
    with get_db_session() as db:
        row = db.get(ParserControlSetting, key)
        if row is None:
            db.add(ParserControlSetting(key=key, value_json=payload, updated_at=now))
        else:
            row.value_json = payload
            row.updated_at = now
        db.flush()
    return payload


def reset_studio_session(job_id: str, unit_id: str) -> dict[str, Any]:
    empty = {
        "check_item_id": None,
        "template_text": "",
        "adapter_spec": None,
        "rules_override": None,
        "simulation": None,
        "messages": [],
        "llm_messages": [],
    }
    return save_studio_session(job_id, unit_id, empty)


def bind_unit_check_item(job_id: str, unit_id: str, check_item_id: str, *, actor: str) -> dict[str, Any]:
    ctx = load_studio_context(job_id=job_id, unit_id=unit_id, check_item_id_override=check_item_id)
    if ctx["check_item"] is None:
        raise ValueError(f"检查项不存在：{check_item_id}")
    now = datetime.now(timezone.utc)
    with get_db_session() as db:
        row = db.get(RuleAssetCommandUnitRecord, unit_id)
        if row is not None:
            row.check_item_id = ctx["check_item"].id
            row.updated_at = now
            db.flush()
    state = load_studio_session(job_id, unit_id)
    state["check_item_id"] = ctx["check_item"].id
    state["adapter_spec"] = None
    if state.get("template_text"):
        state["simulation"] = simulate_patrol(
            template_text=state["template_text"],
            samples=ctx["samples"],
            check_item=ctx["check_item"],
            vendor=ctx["unit"]["vendor"],
            model=ctx["unit"]["model"],
            command=ctx["unit"]["canonical_command"],
            adapter_spec=None,
            rules_override=state.get("rules_override"),
        )
    save_studio_session(job_id, unit_id, state)
    return get_studio_state(job_id, unit_id)


def get_studio_state(job_id: str, unit_id: str) -> dict[str, Any]:
    session = load_studio_session(job_id, unit_id)
    ctx = load_studio_context(
        job_id=job_id,
        unit_id=unit_id,
        check_item_id_override=session.get("check_item_id"),
    )
    template_text = _unwrap_template_text(
        str(session.get("template_text") or ctx.get("existing_template_text") or "")
    )
    adapter_spec = session.get("adapter_spec") or ctx.get("existing_adapter_spec")
    simulation = session.get("simulation")
    if simulation is None and template_text and ctx["samples"]:
        simulation = simulate_patrol(
            template_text=template_text,
            samples=ctx["samples"],
            check_item=ctx["check_item"],
            vendor=ctx["unit"]["vendor"],
            model=ctx["unit"]["model"],
            command=ctx["unit"]["canonical_command"],
            adapter_spec=adapter_spec,
            rules_override=session.get("rules_override"),
        )
    return {
        "unit": ctx["unit"],
        "samples": ctx["samples"],
        "check_item": ctx["check_item_view"],
        "available_check_items": ctx["available_check_items"],
        "draft": {
            "template_text": template_text,
            "adapter_spec": (simulation or {}).get("adapter_spec") or adapter_spec,
            "rules_override": session.get("rules_override"),
        },
        "simulation": simulation,
        "messages": session.get("messages") or [],
        "updated_at": session.get("updated_at"),
    }


def _strip_code_fence(text: str) -> str:
    raw = str(text or "").strip()
    match = re.search(r"```(?:textfsm|text|)?\s*([\s\S]*?)```", raw, re.IGNORECASE)
    return (match.group(1).strip() if match else raw) + ("\n" if raw else "")


def _create_openai_client():
    from openai import OpenAI

    settings = get_settings()
    provider_name = str(settings.LLM_PROVIDER or "deepseek").strip().casefold()
    if provider_name == "deepseek":
        api_key = str(settings.DEEPSEEK_API_KEY or "").strip()
        base_url = str(settings.DEEPSEEK_BASE_URL or "").strip()
    elif provider_name == "openai":
        api_key = str(settings.OPENAI_API_KEY or "").strip()
        base_url = str(settings.OPENAI_BASE_URL or "").strip()
    else:
        api_key = str(settings.LLM_API_KEY or "").strip()
        base_url = str(settings.LLM_BASE_URL or "").strip()
    if not api_key:
        raise RuntimeError(f"未配置 {provider_name} 的 LLM API Key，无法启动 AI 规则工程师")
    http_client = httpx.Client(
        timeout=settings.LLM_REQUEST_TIMEOUT_SECONDS,
        trust_env=False,
        verify=client_tls_context(),
    )
    client = OpenAI(
        api_key=api_key,
        base_url=base_url or None,
        timeout=settings.LLM_REQUEST_TIMEOUT_SECONDS,
        max_retries=1,
        http_client=http_client,
    )
    return client, http_client, str(settings.LLM_MODEL or "deepseek-chat"), provider_name


_TEXTFSM_EXAMPLES = """示例 1（多行表格型，块头用 Filldown，数据行用 -> Record）：
```textfsm
Value Filldown slot (\\d+)
Value power_id (\\d+)
Value power_supply_status (\\S+)
Value mode (\\S+)
Value output_watts (\\d+(?:\\.\\d+)?)

Start
  ^Slot\\s+${slot}:
  ^\\s*${power_id}\\s+${power_supply_status}\\s+${mode}\\s+\\S+\\s+\\S+\\s+${output_watts}\\s*$$ -> Record
```

示例 2（单对象块型，逐行提取字段，结尾利用空 EOF 状态自动输出 1 条记录）：
```textfsm
Value os_version (\\S+.*)
Value model (\\S+)
Value uptime (.+)

Start
  ^.*Software,\\s+Version\\s+${os_version}\\s*$$
  ^BOARD\\s+TYPE:\\s+${model}\\s*$$
  ^.*uptime\\s+is\\s+${uptime}\\s*$$

EOF
```"""


def _format_check_item_values(check_item_view: dict[str, Any]) -> str:
    """Format CheckItem Value semantics as a concise, high-signal specification."""
    lines: list[str] = [
        f"检查项：{check_item_view.get('name')} (`{check_item_view.get('id')}`)",
    ]
    desc = str(check_item_view.get("description") or "").strip()
    if desc:
        lines.append(f"检查目标：{desc}")
    if check_item_view.get("value_contract") == "same-name/v1":
        lines.append("命名契约：`same-name/v1`（TextFSM 的 Value 名必须与下表完全同名直出，禁止改名或转换）")

    pk_rules = dict(check_item_view.get("identity_dimension_rules") or {})
    primary_keys = list(check_item_view.get("primary_keys") or [])
    if primary_keys:
        lines.append("\n主键 Value（实体标识，每条记录必填）：")
        for pk in primary_keys:
            rule = pk_rules.get(pk) if isinstance(pk_rules.get(pk), dict) else {}
            extras: list[str] = []
            if rule.get("allowed_values"):
                extras.append("合法值=" + "/".join(str(v) for v in rule["allowed_values"]))
            if rule.get("description"):
                extras.append(str(rule["description"]))
            suffix = f"（{'；'.join(extras)}）" if extras else ""
            lines.append(f"- `{pk}`{suffix}")

    fields = list(check_item_view.get("fields") or [])
    if fields:
        lines.append("\n观测 Value（名称 | 必填规则 | 类型与单位 | 语义与合法值）：")
        for f in fields:
            name = str(f.get("canonical_field") or f.get("field") or "")
            req_when = f.get("required_when")
            if isinstance(req_when, dict) and req_when.get("field"):
                req_str = f"条件必填(当 {req_when['field']}=={req_when.get('equals')})"
            elif f.get("required", True):
                req_str = "必填"
            else:
                req_str = "可选"
            vtype = str(f.get("value_type") or "string")
            unit = str(f.get("unit") or "").strip()
            type_str = f"{vtype}({unit}，只抓纯数值不带单位)" if unit and vtype in {"number", "integer"} else (f"{vtype}({unit})" if unit else vtype)

            notes: list[str] = []
            dims = list(f.get("dimensions") or [])
            if dims:
                notes.append("维度=" + ",".join(f"`{d}`" for d in dims))
            allowed = list(f.get("allowed_values") or [])
            if allowed:
                notes.append("合法值=" + "/".join(str(v) for v in allowed[:12]))
            sg = dict(f.get("state_groups") or {})
            if sg:
                sg_parts = [f"{k}:{'/'.join(str(x) for x in v)}" for k, v in sg.items() if v]
                if sg_parts:
                    notes.append("状态分组(" + "; ".join(sg_parts) + ")")
            unavail = list(f.get("unavailable_values") or [])
            if unavail:
                notes.append("空/不可用标记=" + "/".join(str(v) for v in unavail))
            if f.get("description"):
                notes.append(str(f["description"]))
            if f.get("mapping_guidance"):
                notes.append("注意：" + str(f["mapping_guidance"]))
            note_str = "；".join(notes) if notes else "-"
            lines.append(f"- `{name}` | {req_str} | {type_str} | {note_str}")

    return "\n".join(lines)


def _select_representative_samples(
    samples: list[dict[str, Any]],
    *,
    limit: int = 3,
) -> list[tuple[int, dict[str, Any]]]:
    """Pick up to `limit` samples prioritizing distinct output structure signatures."""
    selected: list[tuple[int, dict[str, Any]]] = []
    seen_sigs: set[str] = set()
    # First pass: distinct structural variants (preferring positive generation samples first)
    for idx, sample in enumerate(samples):
        sig = output_signature(str(sample.get("sanitized_text") or ""))
        if sig not in seen_sigs:
            seen_sigs.add(sig)
            selected.append((idx, sample))
            if len(selected) >= limit:
                return selected
    # Second pass: fill remaining slots if fewer distinct structures than limit
    chosen_idxs = {idx for idx, _ in selected}
    for idx, sample in enumerate(samples):
        if idx in chosen_idxs:
            continue
        selected.append((idx, sample))
        if len(selected) >= limit:
            break
    return selected


def _build_system_prompt(
    ctx: dict[str, Any],
    draft_template: str,
    latest_simulation: dict[str, Any] | None = None,
) -> str:
    unit = ctx["unit"]
    check_item_view = ctx["check_item_view"]
    samples = ctx["samples"]

    # 1. CheckItem Value Semantics
    if check_item_view:
        value_spec_block = _format_check_item_values(check_item_view)
    else:
        catalog_brief = [
            f"- `{c['id']}`: {c['name']} ({c['category']})"
            for c in ctx["available_check_items"][:60]
        ]
        value_spec_block = (
            "尚未绑定检查项。请根据下方命令与样本，从目录中选择最匹配的检查项并先调用 `bind_check_item`：\n"
            + "\n".join(catalog_brief)
        )

    # 2. Few-shot Examples (+ optional 1 real same-vendor template when no draft yet)
    ref_block = ""
    if not draft_template.strip():
        try:
            similar = search_existing_templates(
                vendor=unit["vendor"],
                query=unit["canonical_command"],
                limit=1,
            )
            if similar and similar[0].get("template_text"):
                ref = similar[0]
                ref_block = (
                    f"\n平台已有同厂商相似模板参考（{ref['vendor']} / {ref['canonical_command']}）：\n"
                    f"```textfsm\n{str(ref['template_text'])[:1800]}\n```"
                )
        except Exception:
            pass

    # 3. Sanitized CLI Samples (distinct structure representatives; full text up to 120 lines)
    sample_previews: list[str] = []
    for orig_idx, s in _select_representative_samples(samples, limit=3):
        lines = str(s.get("sanitized_text") or "").splitlines()
        if len(lines) <= 120:
            body = "\n".join(f"{i+1:3d}| {line}" for i, line in enumerate(lines))
            more = ""
        else:
            body = "\n".join(f"{i+1:3d}| {line}" for i, line in enumerate(lines[:80]))
            more = f"\n... (共 {len(lines)} 行，可用 read_sample_lines(sample_index={orig_idx}) 分页读取其余行)"
        sample_previews.append(
            f"[样本 #{orig_idx} | 设备={s.get('device_name')} | 角色={s.get('sample_role')} | 共 {len(lines)} 行]\n{body}{more}"
        )

    # Current draft & active gate errors (so Turn 1 directly diagnoses existing issues)
    draft_block = ""
    if draft_template.strip():
        draft_block = f"\n当前草稿 TextFSM：\n```textfsm\n{draft_template[:4000]}\n```"
        sim_errors = list((latest_simulation or {}).get("errors") or [])
        if sim_errors:
            draft_block += "\n当前草稿的确定性门禁报错（请优先针对性修复）：\n" + "\n".join(
                f"- {err}" for err in sim_errors[:6]
            )

    return f"""你是 NetOps 平台的「AI 规则制作工程师」，负责根据检查项 Value 语义和脱敏 CLI 样本编写并验证 TextFSM 模板。

### 一、本次目标与检查项 Value 语义
- 设备与命令：{unit['vendor']} / {unit['model'] or unit['family'] or '通用'} · `{unit['canonical_command']}`（共 {len(samples)} 份样本）
{value_spec_block}

### 二、TextFSM 示范
{_TEXTFSM_EXAMPLES}{ref_block}

### 三、脱敏 CLI 样本{draft_block}

{chr(10).join(sample_previews) or '(暂无样本)'}

### 四、工作准则
1. **严格按上方检查项定义的 Value 名编写**：`Value` 名称必须与检查项的 `主键 Value`、`观测 Value` 及维度完全同名；数值类型只抓数字不带单位；不要给可能缺失的字段加 `Required`；不要写 `^. -> Error`；`EOF` 状态必须留空不写规则；过滤表头、分隔线和 Total 汇总行；负样本必须返回 0 行。若设备原文确实不包含某个主键（例如固定盒式交换机输出中没有 `slot`），可在 `simulate_patrol` 的 `adapter_spec` 里仅对该主键使用 `{{"literal": "0"}}`（观测值字段仍必须同名直出）。
2. **工具实测闭环**：编写/修改模板后先调 `test_textfsm` 检查编译、解析记录与 `unmatched_lines`，再调 `simulate_patrol` 验证完整第四代巡检链路；未通过则直接根据报错自修重试。
3. **验证全绿立即收尾**：一旦 `simulate_patrol` 返回 `ready_to_publish=true` 且关键业务实体已提取完整，**立即停止调用工具**，用简洁中文汇报：提取了哪些字段、解析记录数、模拟巡检结果（异常只写“异常”，不编造严重级别），提醒用户核对左侧三栏后点击「批准并发布生效」。

### 五、本地工具
- `read_sample_lines`：超长样本按行号分页读取
- `test_textfsm`：真实 TextFSM 编译与样本试跑
- `simulate_patrol`：第四代全链路模拟验证并刷新左侧预览
- `bind_check_item`：绑定或切换目标检查项
- `search_similar_templates`：按需检索同厂商活跃模板"""


def _summarize_tool_call(name: str, args: dict[str, Any]) -> str:
    if name == "read_sample_lines":
        return f"读取样本 #{args.get('sample_index', 0)} 第 {args.get('start_line', 1)}–{args.get('end_line', 120)} 行"
    if name == "search_similar_templates":
        return f"检索已有 TextFSM 模板：{args.get('query', '')}"
    if name == "test_textfsm":
        lines = len(str(args.get("template_text") or "").splitlines())
        return f"在真实 TextFSM 引擎编译并试跑模板（{lines} 行）"
    if name == "simulate_patrol":
        return "执行第四代巡检全链路模拟（解析 → V2 适配 → 异常规则评估）"
    if name == "bind_check_item":
        return f"关联目标检查项：{args.get('check_item_id', '')}"
    return f"调用工具 {name}"


def _summarize_tool_result(name: str, result: dict[str, Any]) -> tuple[bool, str]:
    if result.get("error") and not result.get("compiled", True):
        return False, str(result["error"])[:180]
    if name == "read_sample_lines":
        return True, f"已读取 {result.get('returned_lines', 0)} / {result.get('total_lines', 0)} 行"
    if name == "search_similar_templates":
        return True, f"命中 {len(result.get('templates') or [])} 个相似活跃模板"
    if name == "test_textfsm":
        if not result.get("compiled"):
            return False, str(result.get("error") or "编译失败")[:180]
        sample_errs = [
            f"{s.get('device_name') or '样本'}: {s.get('error')}"
            for s in result.get("samples") or []
            if s.get("error")
        ]
        if sample_errs:
            return False, f"运行报错：{sample_errs[0][:180]}"
        unmatched = sum(len(s.get("unmatched_lines") or []) for s in result.get("samples") or [])
        return (
            result.get("negative_violations", 0) == 0 and result.get("total_rows", 0) > 0,
            f"编译通过 · 提取 {result.get('total_rows', 0)} 行 · 负样本误命中 {result.get('negative_violations', 0)} · 未匹配非空行 {unmatched}",
        )
    if name == "simulate_patrol":
        summary = result.get("summary") or {}
        if result.get("ready_to_publish"):
            return (
                True,
                f"验证全绿 · 解析 {summary.get('parsed_row_count', 0)} 行 → 标准观测 {summary.get('observation_count', 0)} 条 · 检出异常 {summary.get('abnormal_count', 0)} 条",
            )
        errs = "；".join((result.get("errors") or [])[:2])
        return False, f"尚未通过：{errs[:180]}"
    if name == "bind_check_item":
        if result.get("error"):
            return False, str(result["error"])
        return True, f"已关联检查项：{result.get('name') or result.get('check_item_id')}"
    return True, "执行完成"


def _compact_tool_result_for_llm(name: str, result: dict[str, Any]) -> str:
    """Keep tool feedback rich enough for repair while bounded for context window."""
    if name == "test_textfsm":
        compact = {
            "compiled": result.get("compiled"),
            "error": result.get("error"),
            "fields": result.get("fields"),
            "total_rows": result.get("total_rows"),
            "negative_violations": result.get("negative_violations"),
            "samples": [
                {
                    "sample_id": s.get("sample_id"),
                    "device_name": s.get("device_name"),
                    "role": s.get("role"),
                    "error": s.get("error"),
                    "row_count": s.get("row_count"),
                    "rows_preview": (s.get("rows") or [])[:8],
                    "unmatched_lines": (s.get("unmatched_lines") or [])[:15],
                    "negative_violation": s.get("negative_violation"),
                }
                for s in (result.get("samples") or [])[:5]
            ],
        }
        return json.dumps(compact, ensure_ascii=False)
    if name == "simulate_patrol":
        compact = {
            "ready_to_publish": result.get("ready_to_publish"),
            "adapter_valid": result.get("adapter_valid"),
            "adapter_spec": result.get("adapter_spec"),
            "summary": result.get("summary"),
            "errors": result.get("errors"),
            "warnings": result.get("warnings"),
            "observations_preview": (result.get("observations") or [])[:12],
            "findings_preview": (result.get("findings") or [])[:12],
        }
        return json.dumps(compact, ensure_ascii=False)
    return json.dumps(result, ensure_ascii=False)[:8000]


def _sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, default=str)}\n\n"


def stream_studio_chat(
    *,
    job_id: str,
    unit_id: str,
    user_message: str,
    actor: str,
) -> Iterator[str]:
    """Run one multi-turn tool-use agent exchange and yield SSE frames."""
    session = load_studio_session(job_id, unit_id)
    ctx = load_studio_context(
        job_id=job_id,
        unit_id=unit_id,
        check_item_id_override=session.get("check_item_id"),
    )
    if not ctx["samples"]:
        yield _sse("error", {"message": "当前命令单元尚无脱敏样本，请先在样本导入中完成解析预处理"})
        return

    draft_template = str(session.get("template_text") or ctx.get("existing_template_text") or "")
    draft_adapter = session.get("adapter_spec") or ctx.get("existing_adapter_spec")
    draft_rules_override = session.get("rules_override")
    latest_simulation = session.get("simulation")
    current_check_item: CheckItemDefinition | None = ctx["check_item"]

    ui_messages: list[dict[str, Any]] = list(session.get("messages") or [])
    ui_messages.append(
        {
            "id": uuid.uuid4().hex[:10],
            "role": "user",
            "content": user_message,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
    )

    try:
        client, http_client, model_name, provider_name = _create_openai_client()
    except Exception as exc:
        yield _sse("error", {"message": str(exc)})
        return

    if latest_simulation is None and draft_template and ctx["samples"]:
        latest_simulation = simulate_patrol(
            template_text=draft_template,
            samples=ctx["samples"],
            check_item=current_check_item,
            vendor=ctx["unit"]["vendor"],
            model=ctx["unit"]["model"],
            command=ctx["unit"]["canonical_command"],
            adapter_spec=draft_adapter,
            rules_override=draft_rules_override,
        )

    system_prompt = _build_system_prompt(ctx, draft_template, latest_simulation)
    llm_history: list[dict[str, Any]] = list(session.get("llm_messages") or [])
    # Rebuild clean conversation prefix: system + recent user/assistant text turns + current user turn
    messages_for_llm: list[dict[str, Any]] = [
        {"role": "system", "content": system_prompt},
        *[m for m in llm_history[-12:] if m.get("role") in {"user", "assistant"} and m.get("content")],
        {"role": "user", "content": user_message},
    ]

    tool_events: list[dict[str, Any]] = []
    assistant_reply = ""
    yield _sse("status", {"text": "AI 规则工程师正在分析样本与检查项契约..."})

    draft_adapter_valid = bool((latest_simulation or {}).get("adapter_valid", True))
    last_simulated_template = draft_template

    create_kwargs: dict[str, Any] = {}
    if provider_name == "deepseek":
        # Structured tool calls require non-thinking mode on DeepSeek v4.
        create_kwargs["extra_body"] = {"thinking": {"type": "disabled"}}

    try:
      for round_idx in range(MAX_AGENT_ROUNDS):
        try:
            response = client.chat.completions.create(
                model=model_name,
                messages=messages_for_llm,
                tools=STUDIO_TOOLS,
                tool_choice="auto",
                temperature=0.1,
                **create_kwargs,
            )
        except Exception as exc:
            logger.exception("Rule Authoring Studio LLM call failed")
            cause = getattr(exc, "__cause__", None)
            detail = f"{exc} ({type(cause).__name__}: {cause})" if cause else str(exc)
            yield _sse("error", {"message": f"模型调用失败：{detail}"})
            return

        choice = response.choices[0]
        msg = choice.message
        content_text = str(msg.content or "").strip()
        tool_calls = list(getattr(msg, "tool_calls", None) or [])

        assistant_turn: dict[str, Any] = {"role": "assistant", "content": content_text}
        if tool_calls:
            assistant_turn["tool_calls"] = [
                {
                    "id": str(tc.id),
                    "type": "function",
                    "function": {
                        "name": str(tc.function.name),
                        "arguments": str(tc.function.arguments or "{}"),
                    },
                }
                for tc in tool_calls
            ]
        messages_for_llm.append(assistant_turn)

        if not tool_calls:
            assistant_reply = content_text or "已完成验证，请在左侧三栏预览中核对解析结果与巡检结论。"
            break

        for tc in tool_calls:
            call_id = str(tc.id or uuid.uuid4().hex[:8])
            tool_name = str(tc.function.name or "")
            try:
                args = json.loads(tc.function.arguments or "{}")
                if not isinstance(args, dict):
                    args = {}
            except json.JSONDecodeError as exc:
                args = {}
                result = {"error": f"工具参数 JSON 解析失败：{exc}"}
            else:
                call_summary = _summarize_tool_call(tool_name, args)
                yield _sse("tool_call", {"id": call_id, "name": tool_name, "summary": call_summary})

                if tool_name == "read_sample_lines":
                    s_idx = int(args.get("sample_index", 0))
                    if 0 <= s_idx < len(ctx["samples"]):
                        all_lines = str(ctx["samples"][s_idx].get("sanitized_text") or "").splitlines()
                        start = max(1, int(args.get("start_line", 1)))
                        end = min(len(all_lines), max(start, int(args.get("end_line", start + 119))))
                        numbered = [f"{i}| {all_lines[i - 1]}" for i in range(start, end + 1)]
                        result = {
                            "sample_index": s_idx,
                            "total_lines": len(all_lines),
                            "returned_lines": len(numbered),
                            "content": "\n".join(numbered),
                        }
                    else:
                        result = {"error": f"样本索引 {s_idx} 越界（共 {len(ctx['samples'])} 份样本）"}

                elif tool_name == "search_similar_templates":
                    found = search_existing_templates(
                        vendor=ctx["unit"]["vendor"],
                        query=str(args.get("query") or ctx["unit"]["canonical_command"]),
                        limit=3,
                    )
                    result = {"templates": found}

                elif tool_name == "test_textfsm":
                    cleaned = _strip_code_fence(str(args.get("template_text") or ""))
                    draft_template = cleaned
                    result = test_textfsm(cleaned, ctx["samples"])

                elif tool_name == "simulate_patrol":
                    cleaned = _strip_code_fence(str(args.get("template_text") or draft_template))
                    draft_template = cleaned
                    if "adapter_spec" in args:
                        draft_adapter = args.get("adapter_spec") or None
                    elif not draft_adapter_valid:
                        # Clear previously invalid adapter so auto_build_v2_adapter rebuilds cleanly
                        draft_adapter = None
                    if "rules_override" in args:
                        draft_rules_override = args.get("rules_override")
                    result = simulate_patrol(
                        template_text=draft_template,
                        samples=ctx["samples"],
                        check_item=current_check_item,
                        vendor=ctx["unit"]["vendor"],
                        model=ctx["unit"]["model"],
                        command=ctx["unit"]["canonical_command"],
                        adapter_spec=draft_adapter,
                        rules_override=draft_rules_override,
                    )
                    latest_simulation = result
                    last_simulated_template = draft_template
                    draft_adapter_valid = bool(result.get("adapter_valid"))
                    if draft_adapter_valid and result.get("adapter_spec"):
                        draft_adapter = result["adapter_spec"]
                    elif not draft_adapter_valid and "adapter_spec" not in args:
                        draft_adapter = None
                    yield _sse(
                        "draft",
                        {
                            "template_text": draft_template,
                            "adapter_spec": result.get("adapter_spec") or draft_adapter,
                            "rules_override": draft_rules_override,
                            "check_item": ctx["check_item_view"],
                            "simulation": latest_simulation,
                        },
                    )

                elif tool_name == "bind_check_item":
                    target_id = str(args.get("check_item_id") or "").strip()
                    try:
                        updated_state = bind_unit_check_item(job_id, unit_id, target_id, actor=actor)
                        ctx = load_studio_context(
                            job_id=job_id, unit_id=unit_id, check_item_id_override=target_id
                        )
                        current_check_item = ctx["check_item"]
                        draft_adapter = None
                        result = {
                            "check_item_id": target_id,
                            "name": (ctx["check_item_view"] or {}).get("name"),
                            "fields": (ctx["check_item_view"] or {}).get("fields"),
                            "dimensions": (ctx["check_item_view"] or {}).get("dimensions"),
                        }
                        yield _sse(
                            "draft",
                            {
                                "template_text": draft_template,
                                "adapter_spec": draft_adapter,
                                "rules_override": draft_rules_override,
                                "check_item": updated_state["check_item"],
                                "simulation": latest_simulation,
                            },
                        )
                    except Exception as exc:
                        result = {"error": str(exc)}
                else:
                    result = {"error": f"未知工具：{tool_name}"}

            ok, res_summary = _summarize_tool_result(tool_name, result)
            tool_events.append(
                {
                    "id": call_id,
                    "name": tool_name,
                    "call_summary": _summarize_tool_call(tool_name, args),
                    "ok": ok,
                    "result_summary": res_summary,
                }
            )
            yield _sse(
                "tool_result",
                {"id": call_id, "name": tool_name, "ok": ok, "summary": res_summary},
            )
            messages_for_llm.append(
                {
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": _compact_tool_result_for_llm(tool_name, result),
                }
            )

        if round_idx == MAX_AGENT_ROUNDS - 1:
            assistant_reply = (
                "已达到单轮工具迭代上限。请查看左侧当前验证结果，如有细节需要调整可直接告诉我。"
            )
    finally:
        http_client.close()

    # If the agent modified the template in its last test_textfsm turn without running simulate_patrol,
    # run one deterministic simulation so the left preview & persisted draft always stay in sync.
    if draft_template.strip() and draft_template != last_simulated_template and ctx["samples"]:
        latest_simulation = simulate_patrol(
            template_text=draft_template,
            samples=ctx["samples"],
            check_item=current_check_item,
            vendor=ctx["unit"]["vendor"],
            model=ctx["unit"]["model"],
            command=ctx["unit"]["canonical_command"],
            adapter_spec=draft_adapter if draft_adapter_valid else None,
            rules_override=draft_rules_override,
        )
        if latest_simulation.get("adapter_valid") and latest_simulation.get("adapter_spec"):
            draft_adapter = latest_simulation["adapter_spec"]
        yield _sse(
            "draft",
            {
                "template_text": draft_template,
                "adapter_spec": latest_simulation.get("adapter_spec") or draft_adapter,
                "rules_override": draft_rules_override,
                "check_item": ctx["check_item_view"],
                "simulation": latest_simulation,
            },
        )

    # Persist updated session & conversation
    ui_messages.append(
        {
            "id": uuid.uuid4().hex[:10],
            "role": "assistant",
            "content": assistant_reply,
            "tool_events": tool_events,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
    )
    llm_history.append({"role": "user", "content": user_message})
    llm_history.append({"role": "assistant", "content": assistant_reply})

    save_studio_session(
        job_id,
        unit_id,
        {
            "check_item_id": current_check_item.id if current_check_item else session.get("check_item_id"),
            "template_text": draft_template,
            "adapter_spec": draft_adapter,
            "rules_override": draft_rules_override,
            "simulation": latest_simulation,
            "messages": ui_messages,
            "llm_messages": llm_history,
        },
    )

    yield _sse("message", {"content": assistant_reply, "tool_events": tool_events})
    yield _sse(
        "done",
        {
            "ready_to_publish": bool((latest_simulation or {}).get("ready_to_publish")),
        },
    )
