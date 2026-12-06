# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""Workflow 输入表达式解析：${context.x}、${run.id}、${steps.name.result.y}。"""

from __future__ import annotations

import ast
import logging
import operator
import re
from typing import Any

logger = logging.getLogger(__name__)

_EXPR_FULL = re.compile(r"^\$\{([^}]+)\}$")
_EXPR_PARTIAL = re.compile(r"\$\{([^}]+)\}")
_QUOTED_EXPR = re.compile(r"""(['"])\$\{([^}]+)\}\1""")
# 兼容 WORKFLOW 通知模板中误写为 {context.x} 的形式
_EXPR_BRACE = re.compile(r"\{([a-zA-Z_][\w.]*)\}")
_WHEN_BRACE = re.compile(r"\{((?:context|run|steps)\.[a-zA-Z0-9_.]+)\}")
_QUOTED_WHEN_BRACE = re.compile(r"""(['"])\{((?:context|run|steps)\.[a-zA-Z0-9_.]+)\}\1""")


def _lookup(path: str, env: dict[str, Any]) -> Any:
    parts = path.strip().split(".")
    if not parts:
        return None
    cur: Any = env
    for part in parts:
        if cur is None:
            return None
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (TypeError, ValueError, IndexError):
                return None
        else:
            return None
    return cur


def resolve_value(expr: Any, env: dict[str, Any]) -> Any:
    if not isinstance(expr, str):
        return expr
    text = expr.strip()
    full = _EXPR_FULL.match(text)
    if full:
        return _lookup(full.group(1), env)

    def repl(match: re.Match) -> str:
        val = _lookup(match.group(1), env)
        return "" if val is None else str(val)

    if "${" in text:
        text = _EXPR_PARTIAL.sub(repl, text)
    if _EXPR_BRACE.search(text):
        text = _EXPR_BRACE.sub(repl, text)
    return text


def resolve_inputs(mapping: dict[str, Any], env: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, expr in (mapping or {}).items():
        val = resolve_value(expr, env)
        if val is not None:
            out[key] = val
    return out


def build_step_env(
    *,
    context: dict[str, Any],
    run_id: str,
    ticket_id: str | None,
    step_records: list[Any],
    current_step_index: int,
) -> dict[str, Any]:
    steps_env: dict[str, Any] = {}
    for rec in step_records[:current_step_index]:
        steps_env[rec.step_name] = {
            "result": rec.result or {},
            "artifacts": rec.output_artifacts or {},
        }
    return {
        "context": context or {},
        "run": {"id": run_id, "ticket_id": ticket_id},
        "steps": steps_env,
    }


_WHEN_COMPARISON = re.compile(
    r"(==|!=|>=|<=|\bin\b|\bnot\s+in\b|\bis\s+not\b|\bis\b|>|<|\band\b|\bor\b|\bnot\b)",
    re.IGNORECASE,
)

_COMPARE_OPS: dict[type[ast.cmpop], Any] = {
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
    ast.In: lambda left, right: left in right,
    ast.NotIn: lambda left, right: left not in right,
    ast.Is: operator.is_,
    ast.IsNot: operator.is_not,
}


def _bind_when_variables(expr: str, env: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """Replace template variables with safe AST identifiers backed by real typed values."""
    variables: dict[str, Any] = {}
    counter = 0

    def _alloc(val: Any) -> str:
        nonlocal counter
        name = f"__when_var_{counter}"
        counter += 1
        variables[name] = val
        return name

    def _repl_quoted(match: re.Match) -> str:
        val = _lookup(match.group(2), env)
        return _alloc("" if val is None else str(val))

    def _repl_bare(match: re.Match) -> str:
        return _alloc(_lookup(match.group(1), env))

    bound = _QUOTED_EXPR.sub(_repl_quoted, expr)
    bound = _EXPR_PARTIAL.sub(_repl_bare, bound)
    bound = _QUOTED_WHEN_BRACE.sub(_repl_quoted, bound)
    bound = _WHEN_BRACE.sub(_repl_bare, bound)
    return bound, variables


def _eval_when_node(node: ast.AST, variables: dict[str, Any]) -> Any:
    if isinstance(node, ast.Expression):
        return _eval_when_node(node.body, variables)
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.Name):
        if node.id in variables:
            return variables[node.id]
        raise ValueError(f"when 表达式不支持未绑定标识符: {node.id}")
    if isinstance(node, ast.List):
        return [_eval_when_node(elt, variables) for elt in node.elts]
    if isinstance(node, ast.Tuple):
        return tuple(_eval_when_node(elt, variables) for elt in node.elts)
    if isinstance(node, ast.Set):
        return {_eval_when_node(elt, variables) for elt in node.elts}
    if isinstance(node, ast.UnaryOp):
        operand = _eval_when_node(node.operand, variables)
        if isinstance(node.op, ast.Not):
            return not operand
        if isinstance(node.op, ast.UAdd):
            return +operand
        if isinstance(node.op, ast.USub):
            return -operand
        raise ValueError(f"when 表达式不支持一元运算符: {type(node.op).__name__}")
    if isinstance(node, ast.BoolOp):
        if isinstance(node.op, ast.And):
            result: Any = True
            for val_node in node.values:
                result = _eval_when_node(val_node, variables)
                if not result:
                    return False
            return bool(result)
        if isinstance(node.op, ast.Or):
            for val_node in node.values:
                result = _eval_when_node(val_node, variables)
                if result:
                    return True
            return False
        raise ValueError(f"when 表达式不支持布尔运算符: {type(node.op).__name__}")
    if isinstance(node, ast.Compare):
        left = _eval_when_node(node.left, variables)
        for op, comparator in zip(node.ops, node.comparators):
            fn = _COMPARE_OPS.get(type(op))
            if fn is None:
                raise ValueError(f"when 表达式不支持比较运算符: {type(op).__name__}")
            right = _eval_when_node(comparator, variables)
            if not fn(left, right):
                return False
            left = right
        return True
    raise ValueError(f"when 表达式不支持: {type(node).__name__}")


def _eval_when_string(text: str, variables: dict[str, Any] | None = None) -> bool:
    """安全求值简单比较/布尔表达式（不调用 eval）。"""
    tree = ast.parse(text.strip(), mode="eval")
    return bool(_eval_when_node(tree, variables or {}))


def _coerce_truthy(val: Any) -> bool:
    if isinstance(val, str):
        stripped = val.strip()
        if not stripped:
            return False
        if stripped.lower() in ("false", "0", "no", "none", "null"):
            return False
        return True
    return bool(val)


def step_is_enabled(step_when: str | None, env: dict[str, Any]) -> bool:
    """步骤 when 表达式为真时启用；未配置 when 则始终启用。"""
    if not step_when:
        return True
    text = step_when.strip() if isinstance(step_when, str) else step_when
    if not isinstance(text, str):
        return bool(text)
    if not text:
        return True

    full = _EXPR_FULL.match(text)
    if full:
        return _coerce_truthy(_lookup(full.group(1), env))

    if _WHEN_COMPARISON.search(text):
        try:
            bound, variables = _bind_when_variables(text, env)
            return _eval_when_string(bound, variables)
        except Exception as exc:
            logger.warning("workflow_when_eval_failed expr=%r error=%s", step_when, exc)
            return False

    resolved = resolve_value(text, env)
    return _coerce_truthy(resolved)
