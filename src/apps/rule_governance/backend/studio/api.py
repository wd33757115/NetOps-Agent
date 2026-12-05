"""REST + SSE API for Rule Authoring Studio."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from src.apps.rule_governance.backend.access import app_user
from src.apps.rule_governance.backend.studio.agent import (
    bind_unit_check_item,
    get_studio_state,
    load_studio_session,
    reset_studio_session,
    save_studio_session,
    stream_studio_chat,
)
from src.apps.rule_governance.backend.studio.publisher import publish_studio_draft
from src.apps.rule_governance.backend.studio.sandbox import (
    load_studio_context,
    simulate_patrol,
)
from src.auth.models import CurrentUser

router = APIRouter(prefix="/studio", tags=["Rule Authoring Studio"])


def _actor(user: CurrentUser, request: Request) -> str:
    return str(
        getattr(user, "username", None)
        or getattr(user, "user_id", None)
        or request.headers.get("X-User-Id")
        or "admin"
    )


class StudioChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=4000)


class StudioSimulateRequest(BaseModel):
    template_text: str = Field(default="")
    adapter_spec: dict[str, Any] | None = None
    rules_override: list[dict[str, Any]] | None = None
    check_item_id: str | None = None


class StudioPublishRequest(BaseModel):
    check_item_id: str = Field(..., min_length=1)
    template_text: str = Field(default="")
    adapter_spec: dict[str, Any] | None = None
    rules_override: list[dict[str, Any]] | None = None
    reason: str = Field(default="", max_length=500)


class StudioBindCheckItemRequest(BaseModel):
    check_item_id: str = Field(..., min_length=1)


@router.get("/units/{job_id}/{unit_id}")
def get_unit_studio(
    job_id: str,
    unit_id: str,
    _user: CurrentUser = Depends(app_user),
):
    try:
        return get_studio_state(job_id, unit_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/units/{job_id}/{unit_id}/check-item")
def bind_unit_studio_check_item(
    job_id: str,
    unit_id: str,
    payload: StudioBindCheckItemRequest,
    request: Request,
    user: CurrentUser = Depends(app_user),
):
    try:
        return bind_unit_check_item(
            job_id, unit_id, payload.check_item_id, actor=_actor(user, request)
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/units/{job_id}/{unit_id}/simulate")
def simulate_unit_studio(
    job_id: str,
    unit_id: str,
    payload: StudioSimulateRequest,
    _user: CurrentUser = Depends(app_user),
):
    try:
        session = load_studio_session(job_id, unit_id)
        target_ci = payload.check_item_id or session.get("check_item_id")
        ctx = load_studio_context(
            job_id=job_id, unit_id=unit_id, check_item_id_override=target_ci
        )
        sim = simulate_patrol(
            template_text=payload.template_text,
            samples=ctx["samples"],
            check_item=ctx["check_item"],
            vendor=ctx["unit"]["vendor"],
            model=ctx["unit"]["model"],
            command=ctx["unit"]["canonical_command"],
            adapter_spec=payload.adapter_spec,
            rules_override=payload.rules_override,
        )
        session["check_item_id"] = ctx["check_item"].id if ctx["check_item"] else target_ci
        session["template_text"] = payload.template_text
        session["adapter_spec"] = sim.get("adapter_spec") or payload.adapter_spec
        session["rules_override"] = payload.rules_override
        session["simulation"] = sim
        save_studio_session(job_id, unit_id, session)
        return {
            "draft": {
                "template_text": payload.template_text,
                "adapter_spec": session["adapter_spec"],
                "rules_override": payload.rules_override,
            },
            "simulation": sim,
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/units/{job_id}/{unit_id}/chat")
def chat_unit_studio(
    job_id: str,
    unit_id: str,
    payload: StudioChatRequest,
    request: Request,
    user: CurrentUser = Depends(app_user),
):
    actor = _actor(user, request)
    return StreamingResponse(
        stream_studio_chat(
            job_id=job_id,
            unit_id=unit_id,
            user_message=payload.message.strip(),
            actor=actor,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/units/{job_id}/{unit_id}/publish")
def publish_unit_studio(
    job_id: str,
    unit_id: str,
    payload: StudioPublishRequest,
    request: Request,
    user: CurrentUser = Depends(app_user),
):
    try:
        result = publish_studio_draft(
            job_id=job_id,
            unit_id=unit_id,
            check_item_id=payload.check_item_id,
            template_text=payload.template_text,
            adapter_spec=payload.adapter_spec,
            rules_override=payload.rules_override,
            actor=_actor(user, request),
            reason=payload.reason,
        )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/units/{job_id}/{unit_id}/reset")
def reset_unit_studio(
    job_id: str,
    unit_id: str,
    _user: CurrentUser = Depends(app_user),
):
    reset_studio_session(job_id, unit_id)
    return get_studio_state(job_id, unit_id)
