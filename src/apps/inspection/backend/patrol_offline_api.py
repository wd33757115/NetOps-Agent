"""Offline inspection routes."""

from __future__ import annotations

from urllib.parse import quote

from fastapi import Depends, HTTPException, Response

from src.auth.models import CurrentUser
from src.gateway.offline_job_api import _detail_or_http, build_workspace_router

from .access import app_user

router = build_workspace_router(
    "offline_patrol",
    read_user=app_user,
    write_user=app_user,
    admission=app_user,
)


@router.get("/{job_id}/artifacts/saved-report")
def saved_report(job_id: str, user: CurrentUser = Depends(app_user)):
    from src.infrastructure.storage.minio_client import get_minio_storage

    detail = _detail_or_http(job_id, user)
    artifact = (detail.get("artifacts") or {}).get("report") or {}
    key = str(artifact.get("object_key") or "")
    if not key.startswith(f"inspection/offline/{job_id}/"):
        raise HTTPException(404, "报告尚未生成")
    content = get_minio_storage().download_file(key)
    if content is None:
        raise HTTPException(404, "报告文件不存在")

    name = quote(str(artifact.get("filename") or "patrol-report.md"))
    return Response(
        content,
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{name}"},
    )


# The specific saved artifact route must precede the generic kind route.
router.routes.insert(0, router.routes.pop())
