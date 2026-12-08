"""Admin-only AI session log listing, deep trace inspection, and redacted export."""

from __future__ import annotations

import difflib
import json
import re
from datetime import datetime, time as dt_time, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select, text

from src.infrastructure.db.models import Conversation, Message, UserSession
from src.platform.agent_runtime import timeline
from src.platform.clock import BEIJING, beijing

from . import progress
from .models import Turn
from .repository import sessions

MAX_LIST_SCAN = 2000
MAX_REQUEST_CONTENT_CHARS = 4000
VALID_STATUSES = frozenset({"running", "cancel_requested", "completed", "failed", "cancelled", "interrupted"})

_CREDENTIAL_PATTERNS = (
    (re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._\-]{12,}"), r"\1[redacted]"),
    (re.compile(r"(?i)((?:password|passwd|secret|token|authorization|api[_-]?key)\s*[:=]\s*)[^\s,;\"']+"), r"\1[redacted]"),
    (
        re.compile(
            r"(?i)((?:password|secret|community|pre-shared-key|key-string)\s+"
            r"(?:cipher|simple|md5|sha\d*|irreversible-cipher|7|5|0)\s+)\S+"
        ),
        r"\1[redacted]",
    ),
)


def scrub_text(value: Any) -> str:
    """Redact credential-like tokens before exposing raw model logs to the UI or export."""
    out = str(value or "")
    for pattern, replacement in _CREDENTIAL_PATTERNS:
        out = pattern.sub(replacement, out)
    return out


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _iso_beijing(value: datetime | None) -> str | None:
    dt = _as_utc(value)
    return beijing(dt) if dt is not None else None


def _parse_date_bounds(
    date_from: str | None, date_to: str | None
) -> tuple[datetime | None, datetime | None]:
    """Convert inclusive YYYY-MM-DD Beijing calendar dates to UTC query bounds."""
    start_utc = None
    end_utc = None
    if date_from:
        try:
            d = datetime.strptime(date_from.strip(), "%Y-%m-%d").date()
        except ValueError as exc:
            raise HTTPException(422, "开始日期格式应为 YYYY-MM-DD") from exc
        start_utc = datetime.combine(d, dt_time.min, tzinfo=BEIJING).astimezone(timezone.utc)
    if date_to:
        try:
            d = datetime.strptime(date_to.strip(), "%Y-%m-%d").date()
        except ValueError as exc:
            raise HTTPException(422, "结束日期格式应为 YYYY-MM-DD") from exc
        end_utc = (
            datetime.combine(d + timedelta(days=1), dt_time.min, tzinfo=BEIJING)
            .astimezone(timezone.utc)
        )
    if start_utc and end_utc and start_utc >= end_utc:
        raise HTTPException(422, "开始日期不能晚于结束日期")
    return start_utc, end_utc


def _resolve_usernames(session, owner_ids: set[str]) -> dict[str, str]:
    """Best-effort mapping from owner_id to username using SAVEPOINT-isolated lookups.

    PostgreSQL aborts the whole transaction on any failed statement unless wrapped in a
    SAVEPOINT (``session.begin_nested()``); never let an optional lookup poison outer SQL.
    """
    if not owner_ids:
        return {}
    mapping: dict[str, str] = {}

    # 1. Primary source: netops_user_sessions (always in the same NetOps PostgreSQL database).
    try:
        with session.begin_nested():
            sess_rows = session.execute(
                select(UserSession.user_id, UserSession.username)
                .where(UserSession.user_id.in_(owner_ids))
                .distinct()
            ).all()
            for uid, uname in sess_rows:
                if uid and uname:
                    mapping[str(uid)] = str(uname)
    except Exception:
        pass

    # 2. Fallback: Django auth_user when sharing the same database/schema (SAVEPOINT-isolated).
    missing = owner_ids - set(mapping)
    int_ids = [int(uid) for uid in missing if uid.isdigit()]
    if int_ids:
        placeholders = ", ".join(f":id_{i}" for i in range(len(int_ids)))
        params = {f"id_{i}": val for i, val in enumerate(int_ids)}
        try:
            with session.begin_nested():
                rows = session.execute(
                    text(f"SELECT id, username FROM auth_user WHERE id IN ({placeholders})"),
                    params,
                ).all()
                for uid, uname in rows:
                    if uname:
                        mapping[str(uid)] = str(uname)
        except Exception:
            pass
    return mapping


def _extract_turn_metrics(row: Turn) -> dict[str, Any]:
    prog = row.progress_json if isinstance(row.progress_json, dict) else {}
    metrics = prog.get("metrics") if isinstance(prog.get("metrics"), dict) else {}
    usage = metrics.get("usage") if isinstance(metrics.get("usage"), dict) else {}
    steps = prog.get("steps") if isinstance(prog.get("steps"), list) else []
    prompt_tokens = int(usage.get("prompt_tokens") or 0)
    completion_tokens = int(usage.get("completion_tokens") or 0)
    total_tokens = int(usage.get("total_tokens") or (prompt_tokens + completion_tokens))
    elapsed_ms = metrics.get("elapsed_ms")
    if elapsed_ms is None and prog.get("started_at") and prog.get("ended_at"):
        try:
            s_dt = datetime.fromisoformat(str(prog["started_at"]))
            e_dt = datetime.fromisoformat(str(prog["ended_at"]))
            elapsed_ms = max(0, int((e_dt - s_dt).total_seconds() * 1000))
        except ValueError:
            elapsed_ms = None
    return {
        "model": metrics.get("model") or None,
        "reasoning_effort": metrics.get("reasoning_effort") or None,
        "model_rounds": int(metrics.get("model_rounds") or 0),
        "tool_calls": int(metrics.get("tool_calls") or len(steps)),
        "elapsed_ms": int(elapsed_ms) if elapsed_ms is not None else None,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
        "step_count": len(steps),
        "ended_at": prog.get("ended_at"),
        "message": prog.get("message") or progress.ERRORS.get(row.error_code or "", ""),
        "timings_ms": metrics.get("timings_ms") if isinstance(metrics.get("timings_ms"), dict) else {},
        "authorization_checks": int(metrics.get("authorization_checks") or 0),
        "model_finish_reason": metrics.get("model_finish_reason"),
        "sdk_finish_reason": metrics.get("sdk_finish_reason"),
    }


def _trace_flags(owner_id: str, conversation_id: str, run_id: str, *, root: Path | None = None) -> tuple[Path | None, bool]:
    path = timeline.trace_for(owner_id, conversation_id, run_id, root=root)
    if path is None:
        return None, False
    req_path = timeline.requests_path(path)
    return path, req_path.is_file()


def _question_for_turn(session, row: Turn) -> str | None:
    """Locate the user prompt that triggered this turn from netops_messages."""
    created = _as_utc(row.created_at)
    # Message.created_at may be naive UTC in legacy SQLite/PG rows; compare cleanly.
    msgs = session.scalars(
        select(Message)
        .where(
            Message.conversation_id == row.conversation_id,
            Message.role == "user",
            Message.is_deleted.is_(False),
        )
        .order_by(Message.created_at.desc(), Message.id.desc())
        .limit(30)
    ).all()
    if not msgs:
        return None
    if created is None:
        return msgs[0].content
    # Pick the latest user message created at or shortly after turn creation (begin() inserts user msg inside same tx).
    cutoff = created + timedelta(seconds=5)
    for msg in msgs:
        m_dt = _as_utc(msg.created_at)
        if m_dt is not None and m_dt <= cutoff:
            return msg.content
    return msgs[-1].content


def list_logs(
    *,
    user_id: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    status: str | None = None,
    model: str | None = None,
    search: str | None = None,
    page: int = 1,
    page_size: int = 20,
    sessions_root: Path | None = None,
) -> dict[str, Any]:
    """List AI assistant runs across users with filters and aggregate metrics."""
    if status and status not in VALID_STATUSES:
        raise HTTPException(422, f"不支持的运行状态：{status}")
    start_utc, end_utc = _parse_date_bounds(date_from, date_to)
    needle = (search or "").strip().lower()
    model_filter = (model or "").strip()

    with sessions() as session:
        stmt = select(Turn).order_by(Turn.created_at.desc()).limit(MAX_LIST_SCAN)
        if user_id and user_id.strip():
            stmt = stmt.where(Turn.owner_id == user_id.strip())
        if status:
            stmt = stmt.where(Turn.status == status)
        if start_utc is not None:
            stmt = stmt.where(Turn.created_at >= start_utc)
        if end_utc is not None:
            stmt = stmt.where(Turn.created_at < end_utc)

        turn_rows = list(session.scalars(stmt))
        conv_ids = {t.conversation_id for t in turn_rows}
        owner_ids = {t.owner_id for t in turn_rows}

        conv_titles: dict[str, str] = {}
        if conv_ids:
            for cid, title in session.execute(
                select(Conversation.id, Conversation.title).where(Conversation.id.in_(conv_ids))
            ).all():
                conv_titles[str(cid)] = str(title or "未命名对话")

        usernames = _resolve_usernames(session, owner_ids)

        available_models: set[str] = set()
        available_users: dict[str, str] = {}
        filtered: list[tuple[Turn, dict[str, Any], str, str]] = []

        for row in turn_rows:
            m = _extract_turn_metrics(row)
            uname = usernames.get(row.owner_id, row.owner_id)
            title = conv_titles.get(row.conversation_id, "未命名对话")
            if m["model"]:
                available_models.add(m["model"])
            available_users.setdefault(row.owner_id, uname)
            if model_filter and m["model"] != model_filter:
                continue
            if needle:
                haystack = " ".join(
                    [
                        row.id,
                        row.conversation_id,
                        row.owner_id,
                        uname,
                        title,
                        row.error_code or "",
                        m["model"] or "",
                        m["message"] or "",
                    ]
                ).lower()
                if needle not in haystack:
                    continue
            filtered.append((row, m, uname, title))

        total = len(filtered)
        completed_runs = sum(1 for r, *_ in filtered if r.status == "completed")
        failed_runs = sum(1 for r, *_ in filtered if r.status in {"failed", "interrupted"})
        cancelled_runs = sum(1 for r, *_ in filtered if r.status == "cancelled")
        active_runs = sum(1 for r, *_ in filtered if r.status in {"running", "cancel_requested"})
        total_prompt = sum(m["prompt_tokens"] for _, m, _, _ in filtered)
        total_completion = sum(m["completion_tokens"] for _, m, _, _ in filtered)
        total_tokens = sum(m["total_tokens"] for _, m, _, _ in filtered)
        elapsed_values = [m["elapsed_ms"] for _, m, _, _ in filtered if m["elapsed_ms"] is not None]
        avg_elapsed = round(sum(elapsed_values) / len(elapsed_values)) if elapsed_values else 0
        avg_tools = round(sum(m["tool_calls"] for _, m, _, _ in filtered) / total, 1) if total else 0.0
        finished = completed_runs + failed_runs + cancelled_runs
        success_rate = round(completed_runs * 100.0 / finished, 1) if finished else 0.0

        offset = (page - 1) * page_size
        page_slice = filtered[offset : offset + page_size]

        items = []
        for row, m, uname, title in page_slice:
            trace_path, has_requests = _trace_flags(
                row.owner_id, row.conversation_id, row.id, root=sessions_root
            )
            items.append(
                {
                    "run_id": row.id,
                    "owner_id": row.owner_id,
                    "username": uname,
                    "conversation_id": row.conversation_id,
                    "conversation_title": title,
                    "status": row.status,
                    "error_code": row.error_code,
                    "status_message": m["message"],
                    "created_at": _iso_beijing(row.created_at),
                    "ended_at": m["ended_at"],
                    "elapsed_ms": m["elapsed_ms"],
                    "model": m["model"],
                    "reasoning_effort": m["reasoning_effort"],
                    "model_rounds": m["model_rounds"],
                    "tool_calls": m["tool_calls"],
                    "prompt_tokens": m["prompt_tokens"],
                    "completion_tokens": m["completion_tokens"],
                    "total_tokens": m["total_tokens"],
                    "step_count": m["step_count"],
                    "has_trace": trace_path is not None,
                    "has_requests": has_requests,
                }
            )

    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "summary": {
            "total_runs": total,
            "completed_runs": completed_runs,
            "failed_runs": failed_runs,
            "cancelled_runs": cancelled_runs,
            "active_runs": active_runs,
            "success_rate": success_rate,
            "total_tokens": total_tokens,
            "prompt_tokens": total_prompt,
            "completion_tokens": total_completion,
            "avg_elapsed_ms": avg_elapsed,
            "avg_tool_calls": avg_tools,
            "models": sorted(available_models),
            "users": [
                {"id": uid, "username": uname}
                for uid, uname in sorted(available_users.items(), key=lambda pair: pair[1].lower())
            ],
        },
    }


def _format_request_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    formatted = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "?")
        raw_text = timeline._text(msg.get("content"))
        cleaned = scrub_text(raw_text)
        truncated = len(cleaned) > MAX_REQUEST_CONTENT_CHARS
        entry: dict[str, Any] = {
            "role": role,
            "content": cleaned[:MAX_REQUEST_CONTENT_CHARS] if truncated else cleaned,
            "total_chars": len(cleaned),
            "truncated": truncated,
        }
        if msg.get("tool_call_id"):
            entry["tool_call_id"] = str(msg["tool_call_id"])
        if msg.get("reasoning_content"):
            reasoning = scrub_text(msg["reasoning_content"])
            entry["reasoning"] = reasoning[:MAX_REQUEST_CONTENT_CHARS]
            entry["reasoning_chars"] = len(reasoning)
        if msg.get("tool_calls"):
            calls = []
            for call in msg["tool_calls"]:
                fn = (call.get("function") or {}) if isinstance(call, dict) else {}
                calls.append(
                    {
                        "id": call.get("id") if isinstance(call, dict) else None,
                        "name": fn.get("name"),
                        "arguments": scrub_text(fn.get("arguments") or "")[:2000],
                    }
                )
            entry["tool_calls"] = calls
        formatted.append(entry)
    return formatted


def _build_structured_requests(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build round-by-round structured LLM request logs with system-prompt diffs and incremental messages."""
    output: list[dict[str, Any]] = []
    previous_system: str | None = None
    previous_names: list[str] | None = None
    previous_history: list[dict[str, Any]] = []

    for row in rows:
        req = row.get("request") if isinstance(row.get("request"), dict) else {}
        messages = req.get("messages") if isinstance(req.get("messages"), list) else []
        system = messages[0] if messages and messages[0].get("role") == "system" else None
        history_msgs = messages[1:] if system else messages
        tools = req.get("tools") if isinstance(req.get("tools"), list) else []
        tool_names = [
            str(((t.get("function") or {}).get("name")) or "")
            for t in tools
            if isinstance(t, dict)
        ]
        settings = {
            k: v for k, v in req.items() if k not in {"messages", "tools"}
        }
        system_text = scrub_text(timeline._text(system.get("content"))) if system else ""

        system_diff: list[str] | None = None
        system_changed = previous_system is None or system_text != previous_system
        if previous_system is not None and system_changed:
            system_diff = [
                line
                for line in difflib.unified_diff(
                    previous_system.splitlines(), system_text.splitlines(), lineterm="", n=0
                )
                if line[:1] in "+-" and not line.startswith(("+++", "---"))
            ]

        if previous_history and history_msgs[: len(previous_history)] == previous_history:
            delta_msgs = history_msgs[len(previous_history) :]
            history_rewritten = False
        else:
            delta_msgs = history_msgs
            history_rewritten = previous_system is not None

        output.append(
            {
                "round": row.get("round"),
                "at": row.get("at"),
                "seconds": row.get("seconds"),
                "finish_reason": row.get("finish_reason"),
                "usage": row.get("usage") or {},
                "error": row.get("error"),
                "settings": settings,
                "tool_count": len(tool_names),
                "tool_names": tool_names,
                "tools_changed": previous_names is None or tool_names != previous_names,
                "system_chars": len(system_text),
                "system_changed": system_changed,
                "system_prompt": system_text if previous_system is None else None,
                "system_diff": system_diff,
                "total_messages": len(history_msgs),
                "history_rewritten": history_rewritten,
                "new_messages": _format_request_messages(delta_msgs),
            }
        )
        previous_system = system_text
        previous_names = tool_names
        previous_history = history_msgs
    return output


def _sanitize_timeline(tl: dict[str, Any]) -> dict[str, Any]:
    steps = []
    for step in tl.get("steps") or []:
        calls = []
        for call in step.get("calls") or []:
            args = call.get("arguments")
            if isinstance(args, (dict, list)):
                safe_args = json.loads(scrub_text(json.dumps(args, ensure_ascii=False)))
            else:
                safe_args = scrub_text(args) if args is not None else None
            calls.append(
                {
                    "id": call.get("id"),
                    "tool": call.get("tool"),
                    "arguments": safe_args,
                    "ok": call.get("ok"),
                    "result": scrub_text(call.get("result") or ""),
                }
            )
        steps.append(
            {
                "step": step.get("step"),
                "at": step.get("at"),
                "said": scrub_text(step.get("said") or ""),
                "reasoning": scrub_text(step.get("reasoning") or ""),
                "calls": calls,
            }
        )
    return {
        "model": tl.get("model"),
        "question": scrub_text(tl.get("question") or "") if tl.get("question") else None,
        "answer": scrub_text(tl.get("answer") or "") if tl.get("answer") else None,
        "end": tl.get("end"),
        "steps": steps,
    }


def get_log_detail(run_id: str, *, sessions_root: Path | None = None) -> dict[str, Any]:
    """Return full redacted inspection payload for one AI assistant run."""
    with sessions() as session:
        row = session.get(Turn, run_id)
        if row is None:
            raise HTTPException(404, "运行记录不存在")
        conv = session.get(Conversation, row.conversation_id)
        conv_title = (conv.title if conv else None) or "未命名对话"
        uname = _resolve_usernames(session, {row.owner_id}).get(row.owner_id, row.owner_id)
        db_question = _question_for_turn(session, row)
        db_answer = None
        if row.result_message_id:
            msg = session.get(Message, row.result_message_id)
            if msg is not None:
                db_answer = msg.content
        metrics = _extract_turn_metrics(row)
        prog_snapshot = progress.snapshot(row, include_outputs=False)
        owner_id = row.owner_id
        conversation_id = row.conversation_id
        created_at_iso = _iso_beijing(row.created_at)
        status = row.status
        error_code = row.error_code

    trace_path, has_requests = _trace_flags(owner_id, conversation_id, run_id, root=sessions_root)
    parsed_timeline = None
    if trace_path is not None:
        try:
            parsed_timeline = _sanitize_timeline(timeline.timeline(trace_path))
        except Exception:
            parsed_timeline = None

    structured_requests: list[dict[str, Any]] = []
    if trace_path is not None and has_requests:
        try:
            raw_reqs = timeline.requests(trace_path)
            structured_requests = _build_structured_requests(raw_reqs)
        except Exception:
            structured_requests = []

    question = (
        (parsed_timeline or {}).get("question")
        or (scrub_text(db_question) if db_question else None)
    )
    answer = (
        (scrub_text(db_answer) if db_answer else None)
        or (parsed_timeline or {}).get("answer")
    )

    return {
        "summary": {
            "run_id": run_id,
            "owner_id": owner_id,
            "username": uname,
            "conversation_id": conversation_id,
            "conversation_title": conv_title,
            "status": status,
            "error_code": error_code,
            "status_message": metrics["message"],
            "created_at": created_at_iso,
            "ended_at": metrics["ended_at"],
            "elapsed_ms": metrics["elapsed_ms"],
            "model": metrics["model"] or (parsed_timeline or {}).get("model"),
            "reasoning_effort": metrics["reasoning_effort"],
            "model_rounds": metrics["model_rounds"],
            "tool_calls": metrics["tool_calls"],
            "prompt_tokens": metrics["prompt_tokens"],
            "completion_tokens": metrics["completion_tokens"],
            "total_tokens": metrics["total_tokens"],
            "authorization_checks": metrics["authorization_checks"],
            "timings_ms": metrics["timings_ms"],
            "model_finish_reason": metrics["model_finish_reason"],
            "sdk_finish_reason": metrics["sdk_finish_reason"],
            "has_trace": trace_path is not None,
            "has_requests": bool(structured_requests),
        },
        "question": question,
        "answer": answer,
        "timeline": parsed_timeline,
        "requests": structured_requests,
        "progress": prog_snapshot,
    }
