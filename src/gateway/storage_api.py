# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""MinIO 网盘 REST API（流式传输、严格安全响应头、分页与配额支持）。"""

from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse

from src.auth.dependencies import get_current_user, require_role
from src.auth.models import CurrentUser
from src.gateway.audit_service import write_audit_log
from src.infrastructure.db.postgres import get_db_session
from src.infrastructure.storage.minio_client import get_minio_storage
from src.storage import file_service, folder_service
from src.storage.folder_path import resolve_folder_chain
from src.storage.schemas import (
    CopyFileRequest,
    FileResponse,
    FolderCreateRequest,
    FolderResponse,
    FolderTreeNode,
    MoveRequest,
    QuotaResponse,
    RenameRequest,
    SearchScope,
    ShareFileRequest,
    ShareFolderRequest,
    SortBy,
    SortOrder,
    StorageListResponse,
    TeamCreateRequest,
    TeamMemberAddRequest,
    TeamMemberResponse,
    TeamMemberUpdateRequest,
    TeamResponse,
    UploadCompleteRequest,
    UploadInitRequest,
    Visibility,
)

router = APIRouter(prefix="/api/v1/storage", tags=["Storage"])

_STREAM_CHUNK_SIZE = 64 * 1024

# Google GCS / Drive 最佳实践：仅允许安全非可执行 MIME 以 inline 展示
_SAFE_INLINE_EXACT = frozenset(
    {
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/gif",
        "image/webp",
        "image/bmp",
        "image/x-icon",
        "application/pdf",
        "video/mp4",
        "video/webm",
        "audio/mpeg",
        "audio/mp3",
        "audio/wav",
        "audio/ogg",
    }
)
_SAFE_TEXT_EXTS = frozenset(
    {"txt", "log", "json", "md", "markdown", "yaml", "yml", "ini", "cfg", "conf", "csv", "xml", "cli"}
)
_DANGEROUS_MEDIA_TYPES = frozenset(
    {
        "text/html",
        "application/xhtml+xml",
        "image/svg+xml",
        "application/javascript",
        "text/javascript",
        "application/ecmascript",
    }
)
_DANGEROUS_EXTS = frozenset({"html", "htm", "xhtml", "svg", "svgz", "js", "mjs"})


def _safe_content_response_meta(
    filename: str,
    raw_content_type: str | None,
    requested_disposition: str,
) -> tuple[str, str]:
    """决定响应的 (disposition, media_type)，彻底消除同源 Stored XSS。"""
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    base_ct = (raw_content_type or "application/octet-stream").split(";", 1)[0].strip().lower()

    if requested_disposition == "attachment":
        return "attachment", "application/octet-stream"

    # 可执行脚本/HTML/SVG 绝不允许同源 inline 渲染
    if base_ct in _DANGEROUS_MEDIA_TYPES or ext in _DANGEROUS_EXTS:
        return "attachment", "application/octet-stream"

    if base_ct in _SAFE_INLINE_EXACT:
        return "inline", base_ct

    if base_ct == "text/plain" or ext in _SAFE_TEXT_EXTS or (
        base_ct.startswith("text/") and base_ct not in _DANGEROUS_MEDIA_TYPES
    ):
        # 所有文本类预览一律强制为 text/plain，避免浏览器嗅探执行
        return "inline", "text/plain; charset=utf-8"

    # 其余未知/办公/压缩格式一律走 attachment
    return "attachment", "application/octet-stream"


def _audit(
    request: Request,
    user: CurrentUser,
    action: str,
    resource_type: str,
    resource_id: str,
    detail: dict | None = None,
):
    write_audit_log(
        action=action,
        user_id=user.user_id,
        username=user.username,
        resource_type=resource_type,
        resource_id=resource_id,
        detail=detail,
        ip_address=request.client.host if request.client else None,
    )


@router.get("/health")
async def storage_health():
    storage = get_minio_storage()
    return {"minio_ready": storage.is_ready(), "bucket": storage.bucket_name}


@router.get("/quota", response_model=QuotaResponse)
async def storage_quota(user: CurrentUser = Depends(get_current_user)):
    with get_db_session() as session:
        return file_service.get_user_quota(session, user.user_id)


@router.post("/maintenance/cleanup-pending")
async def cleanup_pending_uploads(
    request: Request,
    max_age_seconds: int = Query(3600 * 24, ge=60, le=3600 * 24 * 30),
    user: CurrentUser = Depends(require_role(["admin"])),
):
    with get_db_session() as session:
        cleaned = file_service.cleanup_stale_pending_uploads(
            session, max_age_seconds=max_age_seconds
        )
        _audit(
            request,
            user,
            "storage_cleanup_pending",
            "storage",
            "pending",
            {"cleaned": cleaned, "max_age_seconds": max_age_seconds},
        )
        return {"cleaned": cleaned}


@router.get("/teams", response_model=list[TeamResponse])
async def list_teams(user: CurrentUser = Depends(get_current_user)):
    with get_db_session() as session:
        return file_service.list_teams(session, user)


@router.post("/teams", response_model=TeamResponse)
async def create_team(
    request: Request,
    body: TeamCreateRequest,
    user: CurrentUser = Depends(require_role(["admin"])),
):
    with get_db_session() as session:
        team = file_service.create_team(session, user, body)
        _audit(request, user, "storage_team_create", "team", team.id, {"name": team.name})
        return team


@router.post("/teams/{team_id}/members")
async def add_team_member(
    request: Request,
    team_id: str,
    body: TeamMemberAddRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        result = file_service.add_team_member(session, user, team_id, body)
        _audit(request, user, "storage_team_add_member", "team", team_id, body.model_dump())
        return result


@router.get("/teams/{team_id}/members", response_model=list[TeamMemberResponse])
async def list_team_members(team_id: str, user: CurrentUser = Depends(get_current_user)):
    with get_db_session() as session:
        return file_service.list_team_members(session, user, team_id)


@router.patch("/teams/{team_id}/members/{member_user_id}")
async def update_team_member(
    request: Request,
    team_id: str,
    member_user_id: str,
    body: TeamMemberUpdateRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        result = file_service.update_team_member_role(session, user, team_id, member_user_id, body.role)
        _audit(
            request,
            user,
            "storage_team_update_member",
            "team",
            team_id,
            {"user_id": member_user_id, "role": body.role},
        )
        return result


@router.delete("/teams/{team_id}/members/{member_user_id}")
async def remove_team_member(
    request: Request,
    team_id: str,
    member_user_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        result = file_service.remove_team_member(session, user, team_id, member_user_id)
        _audit(request, user, "storage_team_remove_member", "team", team_id, {"user_id": member_user_id})
        return result


@router.delete("/teams/{team_id}")
async def delete_team(
    request: Request,
    team_id: str,
    user: CurrentUser = Depends(require_role(["admin"])),
):
    with get_db_session() as session:
        result = file_service.delete_team(session, user, team_id)
        _audit(request, user, "storage_team_delete", "team", team_id)
        return result


@router.post("/folders", response_model=FolderResponse)
async def create_folder(
    request: Request,
    body: FolderCreateRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        folder = folder_service.create_folder(session, user, body)
        _audit(request, user, "storage_folder_create", "folder", folder.id, body.model_dump())
        return folder


@router.delete("/folders/{folder_id}")
async def delete_folder(
    request: Request,
    folder_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        folder_service.delete_folder(session, user, folder_id)
        _audit(request, user, "storage_folder_delete", "folder", folder_id)
        return {"success": True}


@router.patch("/folders/{folder_id}", response_model=FolderResponse)
async def rename_folder(
    request: Request,
    folder_id: str,
    body: RenameRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        folder = folder_service.rename_folder(session, user, folder_id, body.name)
        _audit(request, user, "storage_folder_rename", "folder", folder_id, {"name": body.name})
        return folder


@router.post("/folders/{folder_id}/move", response_model=FolderResponse)
async def move_folder(
    request: Request,
    folder_id: str,
    body: MoveRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        folder = folder_service.move_folder(session, user, folder_id, body.target_folder_id)
        _audit(request, user, "storage_folder_move", "folder", folder_id, body.model_dump())
        return folder


@router.get("/folders/tree", response_model=FolderTreeNode)
async def folder_tree(
    visibility: Visibility = Query("private"),
    team_id: str | None = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        root = folder_service.ensure_root_folder(session, user=user, visibility=visibility, team_id=team_id)
        return folder_service.build_folder_tree(session, user, root)


@router.get("/list", response_model=StorageListResponse)
async def list_storage(
    folder_id: str | None = Query(None),
    visibility: Visibility = Query("private"),
    team_id: str | None = Query(None),
    q: str | None = Query(None, max_length=256),
    scope: SearchScope = Query("folder"),
    sort_by: SortBy = Query("name"),
    sort_order: SortOrder = Query("asc"),
    page: int = Query(1, ge=1),
    page_size: int | None = Query(None, ge=1, le=500),
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        current, child_folders = folder_service.list_children(
            session,
            user,
            folder_id=folder_id,
            visibility=visibility,
            team_id=team_id,
            q=q,
            scope=scope,
            sort_by=sort_by,
            sort_order=sort_order,
        )
        _, ns = resolve_folder_chain(session, current)
        files = file_service.list_files_in_folder(
            session,
            current.id,
            q=q,
            sort_by=sort_by,
            sort_order=sort_order,
            namespace=ns,
            scope=scope,
        )
        total_folders = len(child_folders)
        total_files = len(files)

        if page_size is not None:
            start = (page - 1) * page_size
            end = start + page_size
            # 文件夹优先排在前面，分页切片跨文件夹+文件统一计算
            folder_slice = child_folders[start:end]
            file_start = max(0, start - total_folders)
            file_end = max(0, end - total_folders)
            file_slice = files[file_start:file_end]
        else:
            folder_slice = child_folders
            file_slice = files

        quota = (
            file_service.get_user_quota(session, ns.owner_id)
            if ns.visibility == "private" and ns.owner_id
            else None
        )

        return StorageListResponse(
            folder=folder_service._folder_to_response(current),
            folders=[folder_service._folder_to_response(f) for f in folder_slice],
            files=[file_service._file_to_response(f) for f in file_slice],
            breadcrumb=folder_service.build_breadcrumb(session, current),
            total_folders=total_folders,
            total_files=total_files,
            page=page,
            page_size=page_size,
            quota=quota,
        )


@router.post("/upload/init")
async def upload_init(
    request: Request,
    body: UploadInitRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        result = file_service.init_upload(session, user, body)
        _audit(request, user, "storage_upload_init", "file", result.file_id, {"name": result.name})
        return result


@router.post("/upload/complete")
async def upload_complete(
    request: Request,
    body: UploadCompleteRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        file_row = file_service.complete_upload(session, user, body)
        _audit(request, user, "storage_upload_complete", "file", file_row.id)
        return file_row


@router.get("/files/{file_id}/download")
async def download_file(
    request: Request,
    file_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        result = file_service.get_download_url(session, user, file_id)
        _audit(request, user, "storage_download", "file", file_id)
        return result


@router.get("/files/{file_id}/content")
async def file_content(
    request: Request,
    file_id: str,
    disposition: str = Query("inline", description="inline 或 attachment"),
    user: CurrentUser = Depends(get_current_user),
):
    requested_disp = "attachment" if disposition == "attachment" else "inline"
    with get_db_session() as session:
        filename, raw_ct, size_bytes, stream = file_service.open_file_stream(session, user, file_id)
        _audit(request, user, "storage_file_content", "file", file_id, {"disposition": requested_disp})

    safe_disp, safe_media_type = _safe_content_response_meta(filename, raw_ct, requested_disp)
    encoded_name = quote(filename)

    def _iter_chunks():
        try:
            while True:
                chunk = stream.read(_STREAM_CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk
        finally:
            stream.close()
            stream.release_conn()

    headers = {
        "Content-Disposition": f"{safe_disp}; filename*=UTF-8''{encoded_name}",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
    }
    if size_bytes > 0:
        headers["Content-Length"] = str(size_bytes)

    return StreamingResponse(
        _iter_chunks(),
        media_type=safe_media_type,
        headers=headers,
    )


@router.delete("/files/{file_id}")
async def delete_file(
    request: Request,
    file_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        file_service.delete_file(session, user, file_id)
        _audit(request, user, "storage_file_delete", "file", file_id)
        return {"success": True}


@router.patch("/files/{file_id}")
async def rename_file(
    request: Request,
    file_id: str,
    body: RenameRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        file_row = file_service.rename_file(session, user, file_id, body)
        _audit(request, user, "storage_file_rename", "file", file_id, {"name": body.name})
        return file_row


@router.post("/files/{file_id}/move")
async def move_file(
    request: Request,
    file_id: str,
    body: MoveRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        file_row = file_service.move_file(session, user, file_id, body)
        _audit(request, user, "storage_file_move", "file", file_id, body.model_dump())
        return file_row


@router.post("/files/{file_id}/copy", response_model=FileResponse)
async def copy_file(
    request: Request,
    file_id: str,
    body: CopyFileRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        file_row = file_service.copy_file(session, user, file_id, body)
        _audit(request, user, "storage_file_copy", "file", file_id, body.model_dump())
        return file_row


@router.post("/share")
async def share_file(
    request: Request,
    body: ShareFileRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        file_row = file_service.share_file_to_team(session, user, body)
        _audit(request, user, "storage_share", "file", body.file_id, {"team_id": body.team_id})
        return file_row


@router.post("/share/folder", response_model=FolderResponse)
async def share_folder(
    request: Request,
    body: ShareFolderRequest,
    user: CurrentUser = Depends(get_current_user),
):
    with get_db_session() as session:
        folder = file_service.share_folder_to_team(session, user, body)
        _audit(request, user, "storage_share_folder", "folder", body.folder_id, {"team_id": body.team_id})
        return folder
