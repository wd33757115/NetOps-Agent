# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""Workflow 与 Skill 间的通用追踪上下文传递与内部键清洗。"""

from __future__ import annotations

from typing import Any

# 仅内部追踪用，不应写入 Skill CLI params.json（保留旧键名以兼容历史 run.context 清洗）
INTERNAL_OBSERVABILITY_KEYS = frozenset(
    {"trace_id", "parent_trace_id", "langfuse_trace_id", "langfuse_workflow_root_span_id"}
)


def extract_observability_context(params: dict[str, Any] | None) -> dict[str, str | None]:
    """从 Skill/Celery 参数字典提取 trace_id / run_id。"""
    data = params or {}
    trace_id = data.get("trace_id") or data.get("parent_trace_id")
    run_id = data.get("workflow_run_id") or data.get("run_id")
    return {
        "trace_id": str(trace_id) if trace_id else None,
        "run_id": str(run_id) if run_id else None,
    }


def strip_observability_keys(params: dict[str, Any]) -> dict[str, Any]:
    """移除内部观测字段，避免污染 Skill 脚本入参。"""
    return {k: v for k, v in params.items() if k not in INTERNAL_OBSERVABILITY_KEYS}
