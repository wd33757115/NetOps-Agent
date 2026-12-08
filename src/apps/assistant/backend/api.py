import asyncio
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool

from src.apps.materials.backend import docsets, figure_reading, import_service, library
from src.platform import files
from src.platform.authorization.client import authorize_worker, require_app

from . import attachments, audit_logs, evidence, history, model_settings, tool_outputs, turns

router = APIRouter()
user = require_app("assistant")


@router.get("/documents")
def documents(actor=Depends(user)):
    return library.documents()


@router.get("/docsets")
def available_docsets(actor=Depends(user)):
    """Product doc sets a question can be limited to (picked in the chat input)."""
    return [
        {"id": d["id"], "title": d["title"], "metadata": d["metadata"], "pages": d["pages"]}
        for d in docsets.catalog()
    ]


@router.get("/documents/{document_id}/revisions/{revision}/source")
def original_word(document_id: str, revision: str, actor=Depends(user)):
    filename, data = import_service.original(document_id, revision)
    return Response(data, media_type=import_service.MIME, headers={
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
        "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
    })


@router.get("/documents/{document_id}/sections")
def sections(
    document_id: str,
    revision: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=50),
    actor=Depends(user),
):
    try:
        return library.LibraryReader().list_sections(
            document_id, revision, offset=offset, limit=limit
        )
    except ValueError as exc:
        raise HTTPException(404, "资料修订不存在") from exc


@router.get("/documents/{document_id}/sections/{section_id}")
def section(
    document_id: str,
    section_id: str,
    revision: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(4000, ge=1, le=8000),
    actor=Depends(user),
):
    try:
        return library.LibraryReader().read_section(
            document_id, revision, section_id, offset=offset, limit=limit
        )
    except ValueError as exc:
        raise HTTPException(404, "章节或分页位置不存在") from exc


@router.get("/conversations")
def conversations(actor=Depends(user)):
    return history.listing(actor.user_id)


@router.post("/conversations")
def create_conversation(actor=Depends(user)):
    return history.create(actor.user_id)


@router.get("/conversations/{conversation_id}")
def conversation(conversation_id: str, actor=Depends(user)):
    latest_turn = turns.latest(actor.user_id, conversation_id)
    summaries = turns.message_progress(actor.user_id, conversation_id)
    messages = history.messages(actor.user_id, conversation_id)
    for message in messages:
        tool_outputs.mark_available(summaries.get(message["id"]), message["references"])
        if latest_turn and latest_turn.get("result_message_id") == message["id"]:
            tool_outputs.mark_available(latest_turn["progress"], message["references"])
    return {
        "messages": [
            {
                **message,
                "references": evidence.public_references(message["references"]),
                "progress": summaries.get(message["id"]),
            }
            for message in messages
        ],
        "latest_turn": latest_turn,
    }


@router.get("/model-settings")
def model_options(actor=Depends(user)):
    return model_settings.options()


@router.get("/conversations/{conversation_id}/model-settings")
def conversation_model(conversation_id: str, actor=Depends(user)):
    return model_settings.get(actor.user_id, conversation_id)


@router.put("/conversations/{conversation_id}/model-settings")
def choose_model(conversation_id: str, body: model_settings.Choice, actor=Depends(user)):
    try:
        return model_settings.save(actor.user_id, conversation_id, body)
    except ValueError as exc:
        raise HTTPException(422, "不支持的模型或思考强度") from exc


@router.post("/attachments", status_code=201)
async def attach(request: Request, filename: str = Query(min_length=1, max_length=255),
                 actor=Depends(user)):
    """Store one file for a question in the user's netdisk (问答附件); returns its file id."""
    limit = attachments.max_bytes_for(filename)
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > limit:
            raise HTTPException(413, f"文件不可超过 {limit // (1024 * 1024)} MB")
    return await run_in_threadpool(attachments.upload, actor, filename, bytes(data))


@router.post("/conversations/{conversation_id}/questions")
async def question(conversation_id: str, body: turns.Question, actor=Depends(user)):
    run, created = await asyncio.to_thread(turns.begin, actor.user_id, conversation_id, body)
    if not created:
        return run
    return await turns.execute(actor.user_id, run, body)


@router.post("/turns/{run_id}/cancel")
def cancel(run_id: str, actor=Depends(user)):
    return turns.cancel(actor.user_id, run_id)


@router.post("/turns/{run_id}/interactions/{interaction_id}")
def respond_interaction(
    run_id: str,
    interaction_id: str,
    body: turns.InteractionResponse,
    actor=Depends(user),
):
    return turns.respond_interaction(actor.user_id, run_id, interaction_id, body)


@router.get("/turns/{run_id}/steps/{step_id}/output")
def step_output(run_id: str, step_id: str, actor=Depends(user)):
    return turns.step_output(actor.user_id, run_id, step_id)


@router.get("/turns/{run_id}/thinking")
def thinking(run_id: str, actor=Depends(user)):
    return turns.thinking(actor.user_id, run_id)


def _require_admin(actor):
    if not getattr(actor, "is_admin", lambda: False)():
        raise HTTPException(403, "仅平台管理员可查看 AI 会话日志")
    return actor


@router.get("/admin/logs")
def admin_logs(
    user_id: str | None = Query(default=None, max_length=64),
    date_from: str | None = Query(default=None, max_length=16),
    date_to: str | None = Query(default=None, max_length=16),
    status: str | None = Query(default=None, max_length=32),
    model: str | None = Query(default=None, max_length=64),
    search: str | None = Query(default=None, max_length=120),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    actor=Depends(user),
):
    _require_admin(actor)
    return audit_logs.list_logs(
        user_id=user_id,
        date_from=date_from,
        date_to=date_to,
        status=status,
        model=model,
        search=search,
        page=page,
        page_size=page_size,
    )


@router.get("/admin/logs/{run_id}")
def admin_log_detail(run_id: str, actor=Depends(user)):
    _require_admin(actor)
    return audit_logs.get_log_detail(run_id)


@router.get("/admin/logs/{run_id}/export")
def admin_log_export(run_id: str, actor=Depends(user)):
    import json as _json

    _require_admin(actor)
    payload = audit_logs.get_log_detail(run_id)
    safe_id = "".join(c for c in run_id if c.isalnum() or c in "-_")[:48] or "run"
    data = _json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    return Response(
        data,
        media_type="application/json; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="ai-log-{safe_id}.json"',
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )


def cited(user_id, conversation_id, citation_id):
    """A reference an answer in this conversation carried, or 404."""
    for message in history.messages(user_id, conversation_id):
        for reference in message["references"]:
            if reference.get("id") == citation_id:
                return reference
    raise HTTPException(404, "本会话未引用该片段")


@router.get("/conversations/{conversation_id}/citations/{citation_id}/figure")
def cited_figure(conversation_id: str, citation_id: str, actor=Depends(user)):
    """The figure a figure citation was answered from, shown beside its reading."""
    reference = cited(actor.user_id, conversation_id, citation_id)
    if reference.get("kind") != "docset_figure":
        raise HTTPException(404, "该引用不是插图")
    try:
        data, media_type = figure_reading.image(reference)
    except ValueError as exc:
        raise HTTPException(409, "引用原始修订不可用") from exc
    return Response(data, media_type=media_type, headers={
        "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600",
    })


@router.get("/conversations/{conversation_id}/citations/{citation_id}")
def citation(conversation_id: str, citation_id: str, actor=Depends(user)):
    reference = cited(actor.user_id, conversation_id, citation_id)
    try:
        if reference.get("kind") == "business":
            for app_id in evidence.source_apps(reference):
                authorize_worker(actor.user_id, app_id)
            return evidence.validate(reference)
        if reference.get("kind") == "live_output":
            authorize_worker(actor.user_id, reference.get("app_id") or "device-access")
            return evidence.validate(reference)
        if reference.get("kind") == "docset_page":
            docsets.validate_citation(reference)
            return reference
        if reference.get("kind") == "docset_figure":
            figure_reading.validate_citation(reference)
            return reference
        if reference.get("kind") == "attachment":
            # The excerpt was kept with the answer; the file must still be readable.
            files.describe(actor, reference["file_id"])
            return reference
        library.LibraryReader().validate_citation(reference)
    except ValueError as exc:
        raise HTTPException(409, "引用原始修订不可用") from exc
    return reference
