"""Bounded HTTP chat turns, without a new job executor or automatic retries."""

import asyncio
import contextlib
import json
import logging
from datetime import timedelta
from typing import Annotated
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError

from src.apps.materials.backend.documents import FILTERS, digest
from src.platform.agent_runtime import timeline
from src.platform.agent_runtime.base import AgentEvent, RunContext
from src.platform.authorization.client import authority_session, authorize_worker

from . import attachments, docset_scope, evidence, history, model_settings, progress, tool_outputs
from .diagnostic_workspace import DiagnosticWorkspace
from .models import Turn
from .repository import now, sessions

ACTIVE = ("running", "cancel_requested")


TURN_SECONDS = 300
# Leave headroom for slot queuing (up to 120s) and finalization before DB expiry.
TURN_EXPIRY_HEADROOM_SECONDS = 150
# Periodic background auth re-check interval (Bridge.check still verifies every tool/model step).
MONITOR_AUTH_INTERVAL_SECONDS = 5
# A turn is limited by the tokens it spends alone (owner, 2026-10-05): no count of model
# rounds, tool calls, devices or commands. The per-request context limit and the turn's
# time limit still hold.
TURN_TOKENS = 600_000

class Question(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str = Field(min_length=1, max_length=64)
    text: str = Field(min_length=1, max_length=4000)
    filters: dict[str, str] = Field(default_factory=dict)
    # Netdisk files uploaded with the question (attachments.upload).
    attachments: list[Annotated[str, Field(pattern=r"^file-[0-9a-f]{16}$")]] = Field(
        default_factory=list, max_length=attachments.MAX_PER_MESSAGE
    )
    # Product doc sets the user picked for this question (docset_scope adds more by rule).
    docsets: list[Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]] = Field(
        default_factory=list, max_length=docset_scope.LIMIT
    )


def expire(session):
    session.execute(
        update(Turn)
        .where(Turn.status.in_(ACTIVE), Turn.expires_at < now())
        .values(status="interrupted", active_conversation=None, error_code="runtime_interrupted")
    )


def view(row):
    return {
        "progress": progress.snapshot(row),
        **{
            k: getattr(row, k)
            for k in (
                "id",
                "conversation_id",
                "status",
                "result_message_id",
                "error_code",
                "event_count",
            )
        },
    }


def record_progress(actor_id, run_id, event):
    with sessions() as session:
        row = session.scalar(
            select(Turn).where(Turn.id == run_id, Turn.owner_id == actor_id).with_for_update()
        )
        if row and row.status == "running":
            return progress.advance(row, event)
        return progress.snapshot(row) if row else None


def message_progress(actor_id, conversation_id):
    with sessions() as session:
        history.owned(session, actor_id, conversation_id)
        return {
            row.result_message_id: progress.snapshot(row)
            for row in session.scalars(
                select(Turn).where(
                    Turn.conversation_id == conversation_id,
                    Turn.owner_id == actor_id,
                    Turn.result_message_id.is_not(None),
                )
            )
        }


def begin(actor_id, conversation_id, body):
    if set(body.filters) - FILTERS or any(len(v) > 256 for v in body.filters.values()):
        raise HTTPException(422, "不支持的资料过滤条件")
    signature = digest(
        json.dumps(
            {"conversation": conversation_id, "text": body.text, "filters": body.filters,
             "attachments": body.attachments, "docsets": body.docsets},
            sort_keys=True,
            ensure_ascii=False,
        )
    )
    # Every file must be the asker's to read before the question is accepted.
    files = (
        attachments.resolve(authorize_worker(actor_id, "assistant"), body.attachments)
        if body.attachments else []
    )
    with sessions() as session:
        expire(session)
        conversation = history.owned(session, actor_id, conversation_id)
        existing = session.scalar(
            select(Turn).where(Turn.owner_id == actor_id, Turn.request_id == body.request_id)
        )
        if existing:
            if existing.input_digest != signature:
                raise HTTPException(409, "请求编号已用于不同问题")
            return view(existing), False
        try:
            with session.begin_nested():
                row = Turn(
                    id=uuid4().hex,
                    owner_id=actor_id,
                    conversation_id=conversation_id,
                    request_id=body.request_id,
                    input_digest=signature,
                    status="running",
                    active_conversation=conversation_id,
                    created_at=now(),
                    event_count=0,
                    expires_at=now() + timedelta(seconds=TURN_SECONDS + TURN_EXPIRY_HEADROOM_SECONDS),
                )
                session.add(row)
                session.flush()
        except IntegrityError as exc:
            raise HTTPException(409, "该会话已有正在运行的问题，请刷新后重试") from exc
        history.add(session, conversation_id, "user", body.text, files or None)
        conversation.status = "assistant"
        if conversation.title in {"新问答", "新对话"}:
            conversation.title = body.text[:60]
        conversation.updated_at = now()
        return view(row), True


def read(actor_id, run_id):
    with sessions() as session:
        expire(session)
        row = session.get(Turn, run_id)
        if not row or row.owner_id != actor_id:
            raise HTTPException(404, "运行不存在")
        return view(row)


def latest(actor_id, conversation_id):
    with sessions() as session:
        history.owned(session, actor_id, conversation_id)
        expire(session)
        row = session.scalar(
            select(Turn)
            .where(Turn.conversation_id == conversation_id)
            .order_by(Turn.created_at.desc())
            .limit(1)
        )
        return view(row) if row else None


def step_output(actor_id, run_id, step_id):
    with sessions() as session:
        row = session.get(Turn, run_id)
        if not row or row.owner_id != actor_id:
            raise HTTPException(404, "运行不存在")
        data = progress.snapshot(row, include_outputs=True)
        step = next((step for step in data["steps"] if step["id"] == step_id), None)
        if step is None:
            raise HTTPException(404, "执行步骤不存在")
        conversation_id, message_id = row.conversation_id, row.result_message_id
    references = []
    for message in history.messages(actor_id, conversation_id):
        if message["id"] == message_id:
            references = message["references"]
            break
    reference = tool_outputs.reference_for(step, data, references)
    if reference is None:
        if step.get("output"):
            return step["output"]
        raise HTTPException(404, "这条历史步骤未留存可核对的执行结果")
    for app_id in evidence.source_apps(reference):
        authorize_worker(actor_id, app_id)
    try:
        return tool_outputs.preview(reference)
    except (ValueError, KeyError) as exc:
        raise HTTPException(409, "执行结果原始快照不可用") from exc


def thinking(actor_id, run_id):
    """What the model said (and reasoned, in thinking mode) before each round of calls."""
    with sessions() as session:
        row = session.get(Turn, run_id)
        if not row or row.owner_id != actor_id:
            raise HTTPException(404, "运行不存在")
        conversation_id = row.conversation_id
    path = timeline.trace_for(actor_id, conversation_id, run_id)
    return {"steps": timeline.thoughts(path) if path else []}


def cancel(actor_id, run_id):
    with sessions() as session:
        row = session.get(Turn, run_id)
        if not row or row.owner_id != actor_id:
            raise HTTPException(404, "运行不存在")
        session.execute(
            update(Turn)
            .where(Turn.id == run_id, Turn.status == "running")
            .values(status="cancel_requested")
        )
    from src.platform.agent_runtime.dsh import cancel_run_interactions

    cancel_run_interactions(actor_id, run_id)
    return read(actor_id, run_id)


class QuestionAnswerItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=64)
    selected: list[Annotated[str, Field(max_length=160)]] = Field(default_factory=list, max_length=16)
    custom: str | None = Field(default=None, max_length=600)


class InteractionResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str = Field(pattern="^(question|approval)$")
    cancelled: bool = False
    answers: list[QuestionAnswerItem] = Field(default_factory=list, max_length=10)
    outcome: str | None = Field(default=None, pattern="^(allowed-once|rejected|cancelled)$")


def respond_interaction(actor_id, run_id, interaction_id, body: InteractionResponse):
    with sessions() as session:
        row = session.get(Turn, run_id)
        if not row or row.owner_id != actor_id:
            raise HTTPException(404, "运行不存在")
        if row.status != "running":
            raise HTTPException(409, "当前问答已结束，无法提交确认")
    if body.kind == "question":
        if body.cancelled:
            payload = {"cancelled": True}
        else:
            payload = {
                "cancelled": False,
                "answers": [
                    {
                        "id": a.id,
                        "selected": a.selected,
                        **({"custom": a.custom} if a.custom is not None and a.custom.strip() else {}),
                    }
                    for a in body.answers
                ],
            }
    else:
        outcome = "cancelled" if body.cancelled else (body.outcome or "rejected")
        payload = {"outcome": outcome}
    from src.platform.agent_runtime.dsh import resolve_interaction

    if not resolve_interaction(actor_id, run_id, interaction_id, payload):
        raise HTTPException(409, "该确认请求已过期或已处理")
    return {"ok": True, "interaction_id": interaction_id}


def earlier_evidence(rows):
    """Business & live-output evidence earlier answers in this conversation showed, by ID.

    A follow-up may cite it without re-running SSH; source Apps are still rechecked.
    """
    return {
        reference["id"]: reference
        for row in rows
        if row["role"] == "assistant"
        for reference in row["references"]
        if reference.get("kind") in {"business", "live_output"} and reference.get("excerpt")
    }


def earlier_docsets(rows):
    """Doc sets earlier answers in this conversation cited, most recent first."""
    return list(dict.fromkeys(
        reference["document_id"]
        for row in reversed(rows)
        if row["role"] == "assistant"
        for reference in row["references"]
        if reference.get("kind") == "docset_page"
    ))


def filter_completed_messages(rows, failed_assistant_ids):
    """Drop prior failed/cancelled/interrupted turns; keep only completed Q&A pairs and current prompt."""
    if not rows:
        return []
    has_current = rows[-1]["role"] == "user"
    prior = rows[:-1] if has_current else rows
    kept = []
    pending_user = None
    for row in prior:
        role = row["role"]
        if role == "user":
            # A prior user prompt without a completed assistant reply was abandoned/interrupted.
            pending_user = row
        elif role == "assistant":
            if row.get("id") in failed_assistant_ids:
                pending_user = None
                continue
            if pending_user is not None:
                kept.append(pending_user)
                pending_user = None
            kept.append(row)
        else:
            kept.append(row)
    if has_current:
        kept.append(rows[-1])
    return kept


def conversation_turn_state(actor_id, conversation_id, current_run_id):
    """Return failed assistant message IDs and whether native session logs are clean to resume."""
    with sessions() as session:
        prior_turns = list(
            session.execute(
                select(Turn.status, Turn.result_message_id)
                .where(
                    Turn.owner_id == actor_id,
                    Turn.conversation_id == conversation_id,
                    Turn.id != current_run_id,
                )
                .order_by(Turn.created_at.asc(), Turn.id.asc())
            ).all()
        )
    failed_ids = {
        result_message_id
        for status, result_message_id in prior_turns
        if status != "completed" and result_message_id
    }
    # Native DSH JSONL session logs also persist failed/cancelled/interrupted turns; if the
    # most recent prior turn did not complete cleanly, rebuild from filtered completed history.
    resume_session = not prior_turns or prior_turns[-1][0] == "completed"
    return failed_ids, resume_session


def finish(actor_id, run_id, status, text, references, count, code=None):
    with sessions() as session:
        row = session.scalar(
            select(Turn).where(Turn.id == run_id, Turn.owner_id == actor_id).with_for_update()
        )
        if row is None or row.status not in ACTIVE:
            return
        if row.status == "cancel_requested":
            status, code = "cancelled", "cancelled"
        if status != "completed":
            text, references = (
                progress.ERRORS.get(code, progress.STATUS.get(status, "本次问答未完成")) + "。",
                [],
            )
        # Claim the terminal transition atomically against cancellation/drain.
        changed = session.execute(
            update(Turn)
            .where(Turn.id == run_id, Turn.status == row.status)
            .values(status=status, active_conversation=None, error_code=code, event_count=count)
        )
        if changed.rowcount != 1:
            return
        message_id = history.add(session, row.conversation_id, "assistant", text, references)
        row.status = status
        data = progress.snapshot(row, include_outputs=True)
        data["ended_at"] = progress.stamp()
        session.execute(
            update(Turn)
            .where(Turn.id == run_id)
            .values(result_message_id=message_id, progress_json=data)
        )
        logging.getLogger(__name__).info(
            "assistant.turn.finished",
            extra={
                "run_id": run_id,
                "status": status,
                "error_code": code,
                "metrics": data.get("metrics", {}),
            },
        )


def runtime():
    from src.platform.agent_runtime.dsh import DshRuntime

    return DshRuntime()


async def execute(actor_id, run, body, *, agent_runtime=None, on_event=None):
    async with authority_session():
        return await _execute(actor_id, run, body, agent_runtime=agent_runtime, on_event=on_event)


async def _execute(actor_id, run, body, *, agent_runtime=None, on_event=None):
    try:
        executor = agent_runtime if agent_runtime is not None else runtime()
    except Exception:
        await asyncio.to_thread(
            finish, actor_id, run["id"], "failed", "", [], 0, "model_configuration_unavailable"
        )
        return await asyncio.to_thread(read, actor_id, run["id"])
    # A diagnosis logs into devices on the path, so turns use the platform's run ceiling.
    # The conversation's own choice, read now: a question never carries its own.
    model, effort = await asyncio.to_thread(
        model_settings.for_run, actor_id, run["conversation_id"]
    )
    failed_ids, resume_session = await asyncio.to_thread(
        conversation_turn_state, actor_id, run["conversation_id"], run["id"]
    )
    context = RunContext(
        run["id"],
        actor_id,
        run["conversation_id"],
        timeout_seconds=TURN_SECONDS,
        max_tool_calls=None,
        max_model_rounds=None,
        max_total_tokens=TURN_TOKENS,
        model=model,
        reasoning_effort=effort,
        resume_session=resume_session,
    )

    def check():
        authorize_worker(actor_id, "assistant")
        if read(actor_id, run["id"])["status"] != "running":
            raise PermissionError("Turn no longer active")

    tools = DiagnosticWorkspace(
        actor_id, filters=body.filters, check=check, run_id=run["id"],
        docsets=body.docsets, question=body.text,
    )
    terminal, text, references, count, code = "failed", [], [], 0, "runtime_failed"

    async def monitor():
        tick = 0
        while True:
            await asyncio.sleep(1)
            tick += 1
            try:
                # Re-check DB status every second for instant cancel; Bridge.check already
                # authorizes every tool/model step, so background auth polls every 5s.
                if tick % MONITOR_AUTH_INTERVAL_SECONDS == 0:
                    await asyncio.to_thread(authorize_worker, actor_id, "assistant")
                active = (await asyncio.to_thread(read, actor_id, run["id"]))["status"] == "running"
            except Exception:
                active = False
            if not active:
                if await executor.cancel(context.run_id, actor_id=actor_id):
                    return

    task = asyncio.create_task(monitor())
    try:
        raw_rows = await asyncio.to_thread(history.messages, actor_id, run["conversation_id"])
        rows = filter_completed_messages(raw_rows, failed_ids)
        tools.earlier_evidence = earlier_evidence(rows)
        tools.earlier_docsets = earlier_docsets(rows)
        messages = []
        remaining = 32000
        for row in reversed(rows[-14:]):
            if len(row["content"]) > remaining:
                break
            remaining -= len(row["content"])
            messages.insert(0, {"role": row["role"], "content": row["content"]})
        files = attachments.in_conversation(rows)
        if files:
            # Read again as the asker: a file deleted or unshared since is reported, not used.
            asker = await asyncio.to_thread(authorize_worker, actor_id, "assistant")
            vision = (model or model_settings._default_model()) in attachments.VISION_MODELS
            tools.attachments = await asyncio.to_thread(attachments.load, asker, files, vision=vision)
            if messages and messages[-1]["role"] == "user":
                messages[-1]["content"] += attachments.note(
                    tools.attachments, tools.attachment_paths(), vision=vision
                )
        await asyncio.to_thread(authorize_worker, actor_id, "assistant")
        if (await asyncio.to_thread(read, actor_id, run["id"]))["status"] != "running":
            raise PermissionError("Turn no longer active")
        async for event in executor.start(context, messages, tools):
            count += 1
            if event.kind in {
                "run_started", "status", "tool_started", "tool_finished",
                "todos", "hypotheses", "interaction", "metrics",
            }:
                data = await asyncio.to_thread(record_progress, actor_id, run["id"], event)
                if on_event is not None and data:
                    on_event(AgentEvent(run["id"], "progress", data))
            if event.kind == "title":
                new_title = event.data.get("title")
                if isinstance(new_title, str) and new_title.strip():
                    await asyncio.to_thread(
                        history.update_title, actor_id, run["conversation_id"], new_title
                    )
            elif event.kind == "citation":
                references.append(event.data)
            elif event.kind == "text_delta":
                text.append(event.data["text"])
            elif event.kind in {"completed", "failed", "cancelled"}:
                terminal, code = event.kind, event.data.get("code")
        # Revoke access even if it changed between the last tool and final answer.
        await asyncio.to_thread(authorize_worker, actor_id, "assistant")
    except asyncio.CancelledError:
        terminal, code = "cancelled", "request_disconnected"
    except Exception:
        terminal, code = "failed", "runtime_or_authorization_unavailable"
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        await asyncio.to_thread(
            finish, actor_id, run["id"], terminal, "".join(text), references, count, code
        )
    return await asyncio.to_thread(read, actor_id, run["id"])


def recover_orphaned_turns():
    """Release active_conversation locks left behind by a previous gateway process crash/restart."""
    with sessions() as session:
        result = session.execute(
            update(Turn)
            .where(Turn.status.in_(ACTIVE))
            .values(status="interrupted", active_conversation=None, error_code="runtime_interrupted")
        )
        return result.rowcount or 0


def drain():
    with sessions() as session:
        expire(session)
        session.execute(
            update(Turn).where(Turn.status == "running").values(status="cancel_requested")
        )


def pending():
    with sessions() as session:
        expire(session)
        return session.scalar(select(func.count()).select_from(Turn).where(Turn.status.in_(ACTIVE)))
