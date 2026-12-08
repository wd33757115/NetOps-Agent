# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""文件上传/下载/分享与团队管理服务（不可变对象键 + 两阶段一致性 + 权威配额校验）。"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from src.auth.models import CurrentUser
from src.common.config import get_settings
from src.infrastructure.db.models import FileMetadata, StorageFolder, Team, TeamMember
from src.infrastructure.storage.minio_client import get_minio_storage
from src.storage import folder_service as fs
from src.storage.folder_path import (
    FolderNamespace,
    build_immutable_object_key,
    validate_display_name,
)
from src.storage.object_resolver import resolve_object_key
from src.storage.permissions import (
    TEAM_ALL_ROLES,
    can_write_storage,
    check_file_access,
    check_folder_access,
    check_team_access,
    require_team_member_manager,
)
from src.storage.schemas import (
    CopyFileRequest,
    DownloadResponse,
    FileResponse,
    FolderResponse,
    MoveRequest,
    QuotaResponse,
    RenameRequest,
    ShareFileRequest,
    ShareFolderRequest,
    TeamCreateRequest,
    TeamMemberAddRequest,
    TeamMemberResponse,
    TeamResponse,
    UploadCompleteRequest,
    UploadInitRequest,
    UploadInitResponse,
)
from src.storage.tx_hooks import (
    schedule_minio_delete_after_commit,
    schedule_minio_delete_after_rollback,
)

logger = logging.getLogger(__name__)

UPLOAD_EXPIRES = 3600
DOWNLOAD_EXPIRES = 300  # 5 分钟短时效预签名直连下载（Google Cloud Storage 最佳实践）
STALE_PENDING_SECONDS = 3600 * 24
# Browsers upload/download through the workbench's own address: the frontend server forwards
# /object-storage/... to MinIO unchanged, so transfers work from any machine that can open
# the workbench, while MinIO itself stays on an internal address (127.0.0.1, minio:9000).
UPLOAD_PROXY_PREFIX = "/object-storage"

settings = get_settings()


def browser_upload_url(presigned_url: str) -> str:
    """将 MinIO 预签名 URL 转为同源 /object-storage/... 路径，签名仍绑定 MinIO Host。"""
    parts = urlsplit(presigned_url)
    return f"{UPLOAD_PROXY_PREFIX}{parts.path}?{parts.query}"


def _file_to_response(row: FileMetadata) -> FileResponse:
    return FileResponse(
        id=row.id,
        name=row.name,
        folder_id=row.folder_id,
        visibility=row.visibility,
        team_id=row.team_id,
        owner_id=row.owner_id,
        content_type=row.content_type,
        size_bytes=int(row.size_bytes or 0),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def list_files_in_folder(
    session: Session,
    folder_id: str,
    *,
    q: str | None = None,
    sort_by: str = "name",
    sort_order: str = "asc",
    namespace: FolderNamespace | None = None,
    scope: str = "folder",
) -> list[FileMetadata]:
    keyword = (q or "").strip()
    query = session.query(FileMetadata).filter(
        FileMetadata.is_deleted.is_(False),
        FileMetadata.status == "active",
    )
    if keyword and scope == "all" and namespace is not None:
        if namespace.visibility == "private":
            query = query.filter(
                FileMetadata.visibility == "private",
                FileMetadata.owner_id == namespace.owner_id,
            )
        else:
            query = query.filter(
                FileMetadata.visibility == "shared",
                FileMetadata.team_id == namespace.team_id,
            )
    else:
        query = query.filter(FileMetadata.folder_id == folder_id)

    if keyword:
        query = query.filter(FileMetadata.name.ilike(f"%{keyword}%"))

    if sort_by == "updated_at":
        order_col = FileMetadata.updated_at
    elif sort_by == "size_bytes":
        order_col = FileMetadata.size_bytes
    else:
        order_col = FileMetadata.name
    query = query.order_by(order_col.desc() if sort_order == "desc" else order_col.asc())
    return query.all()


def get_user_quota(session: Session, owner_id: str) -> QuotaResponse:
    used = (
        session.query(func.coalesce(func.sum(FileMetadata.size_bytes), 0))
        .filter(
            FileMetadata.owner_id == owner_id,
            FileMetadata.visibility == "private",
            FileMetadata.is_deleted.is_(False),
            FileMetadata.status == "active",
        )
        .scalar()
    )
    return QuotaResponse(
        used_bytes=int(used or 0),
        limit_bytes=int(settings.STORAGE_MAX_USER_BYTES),
        max_file_bytes=int(settings.STORAGE_MAX_FILE_BYTES),
    )


def _check_user_quota(
    session: Session,
    owner_id: str,
    additional_bytes: int,
    *,
    exclude_file_id: str | None = None,
    include_recent_pending: bool = False,
) -> None:
    if additional_bytes <= 0:
        return
    q = session.query(func.coalesce(func.sum(FileMetadata.size_bytes), 0)).filter(
        FileMetadata.owner_id == owner_id,
        FileMetadata.visibility == "private",
        FileMetadata.is_deleted.is_(False),
    )
    if exclude_file_id:
        q = q.filter(FileMetadata.id != exclude_file_id)
    if include_recent_pending:
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=UPLOAD_EXPIRES)
        q = q.filter(
            (FileMetadata.status == "active")
            | ((FileMetadata.status == "pending") & (FileMetadata.created_at >= cutoff))
        )
    else:
        q = q.filter(FileMetadata.status == "active")
    used = int(q.scalar() or 0)
    if used + additional_bytes > settings.STORAGE_MAX_USER_BYTES:
        raise HTTPException(status_code=413, detail="个人存储空间已达上限")


def _duplicate_file_name(
    session: Session,
    folder_id: str,
    name: str,
    exclude_id: str | None = None,
) -> bool:
    q = session.query(FileMetadata).filter(
        FileMetadata.folder_id == folder_id,
        FileMetadata.name == name,
        FileMetadata.is_deleted.is_(False),
        FileMetadata.status == "active",
    )
    if exclude_id:
        q = q.filter(FileMetadata.id != exclude_id)
    return q.first() is not None


def _suggest_unique_name(session: Session, folder_id: str, desired_name: str) -> str:
    """自动避让同名文件：追加 (2), (3)... 后缀。"""
    if not _duplicate_file_name(session, folder_id, desired_name):
        return desired_name
    base, dot, ext = desired_name.rpartition(".")
    if not dot or not base:
        base, ext = desired_name, ""
    ext_part = f".{ext}" if ext else ""
    n = 2
    while True:
        candidate = f"{base} ({n}){ext_part}"
        if not _duplicate_file_name(session, folder_id, candidate):
            return candidate
        n += 1


def init_upload(session: Session, user: CurrentUser, req: UploadInitRequest) -> UploadInitResponse:
    if not can_write_storage(user):
        raise HTTPException(status_code=403, detail="只读用户无法上传")

    if req.size_bytes > settings.STORAGE_MAX_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"单文件大小不能超过 {settings.STORAGE_MAX_FILE_BYTES // (1024 * 1024)}MB",
        )

    display_name = validate_display_name(req.filename, field="文件名", max_length=512)

    if req.folder_id:
        folder = fs.get_folder_or_404(session, req.folder_id)
    else:
        folder = fs.ensure_root_folder(
            session,
            user=user,
            visibility=req.visibility,
            team_id=req.team_id,
        )

    ns = check_folder_access(session, user, folder, write=True)
    if req.visibility != ns.visibility:
        raise HTTPException(status_code=400, detail="visibility 与目标目录不一致")
    if ns.visibility == "shared":
        if req.team_id and req.team_id != ns.team_id:
            raise HTTPException(status_code=400, detail="team_id 与目标目录不一致")
        check_team_access(session, user, ns.team_id or "", write=True)
    elif ns.owner_id:
        _check_user_quota(session, ns.owner_id, req.size_bytes, include_recent_pending=True)

    if _duplicate_file_name(session, folder.id, display_name):
        if req.conflict_policy == "rename":
            display_name = _suggest_unique_name(session, folder.id, display_name)
        else:
            raise HTTPException(status_code=409, detail=f"同级目录下已存在同名文件：{display_name}")

    storage = get_minio_storage()
    if not storage.is_ready():
        raise HTTPException(status_code=503, detail="MinIO 未就绪")

    file_id = f"file-{uuid.uuid4().hex[:16]}"
    object_key = build_immutable_object_key(ns, file_id)
    upload_url = storage.presigned_put_url(object_key, expires=UPLOAD_EXPIRES)
    if not upload_url:
        raise HTTPException(status_code=500, detail="无法生成上传地址")

    now = datetime.now(timezone.utc)
    row = FileMetadata(
        id=file_id,
        name=display_name,
        folder_id=folder.id,
        object_key=object_key,
        owner_id=ns.owner_id if ns.visibility == "private" else None,
        team_id=ns.team_id if ns.visibility == "shared" else None,
        visibility=ns.visibility,
        content_type=req.content_type or "application/octet-stream",
        size_bytes=req.size_bytes,
        status="pending",
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(row)
    session.flush()

    return UploadInitResponse(
        file_id=file_id,
        name=display_name,
        object_key=object_key,
        upload_url=browser_upload_url(upload_url),
        expires_in=UPLOAD_EXPIRES,
    )


def complete_upload(session: Session, user: CurrentUser, req: UploadCompleteRequest) -> FileResponse:
    row = session.query(FileMetadata).filter(FileMetadata.id == req.file_id).first()
    if not row or row.is_deleted:
        raise HTTPException(status_code=404, detail="文件记录不存在")
    check_file_access(session, user, row, write=True)

    # 幂等：已完成激活直接返回
    if row.status == "active":
        return _file_to_response(row)

    storage = get_minio_storage()
    if not storage.is_ready():
        raise HTTPException(status_code=503, detail="MinIO 未就绪")

    # 严格验证本次上传的精确 object_key，绝不扫桶误绑其它文件
    stat = storage.stat_object(row.object_key)
    if not stat:
        raise HTTPException(status_code=400, detail="对象尚未上传至 MinIO，请先完成 PUT 上传")

    # 以 MinIO 实际对象大小为唯一权威值，严禁信任客户端传入的 size_bytes
    actual_size = int(stat.get("size") or 0)
    if actual_size > settings.STORAGE_MAX_FILE_BYTES:
        row.is_deleted = True
        row.updated_at = datetime.now(timezone.utc)
        storage.delete_object(row.object_key)
        session.flush()
        raise HTTPException(
            status_code=413,
            detail=f"实际上传文件大小超过上限 {settings.STORAGE_MAX_FILE_BYTES // (1024 * 1024)}MB",
        )

    if row.visibility == "private" and row.owner_id:
        try:
            _check_user_quota(session, row.owner_id, actual_size, exclude_file_id=row.id)
        except HTTPException:
            row.is_deleted = True
            row.updated_at = datetime.now(timezone.utc)
            storage.delete_object(row.object_key)
            session.flush()
            raise

    if row.folder_id and _duplicate_file_name(session, row.folder_id, row.name, exclude_id=row.id):
        storage.delete_object(row.object_key)
        row.is_deleted = True
        row.updated_at = datetime.now(timezone.utc)
        session.flush()
        raise HTTPException(status_code=409, detail=f"同级目录下已存在同名文件：{row.name}")

    row.status = "active"
    row.size_bytes = actual_size
    row.etag = stat.get("etag")
    row.content_type = row.content_type or stat.get("content_type") or "application/octet-stream"
    row.updated_at = datetime.now(timezone.utc)

    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        storage.delete_object(row.object_key)
        raise HTTPException(status_code=409, detail=f"同级目录下已存在同名文件：{row.name}")

    return _file_to_response(row)


def get_download_url(session: Session, user: CurrentUser, file_id: str) -> DownloadResponse:
    """签发短时效（5 分钟）同源 `/object-storage/...` 预签名下载链接（零后端内存缓冲）。"""
    row = session.query(FileMetadata).filter(FileMetadata.id == file_id, FileMetadata.is_deleted.is_(False)).first()
    if not row or row.status != "active":
        raise HTTPException(status_code=404, detail="文件不存在")
    check_file_access(session, user, row, write=False)

    object_key = resolve_object_key(session, row, repair=True)
    storage = get_minio_storage()
    presigned = storage.presigned_download_url(
        object_key,
        expires=DOWNLOAD_EXPIRES,
        filename=row.name,
        disposition="attachment",
    )
    if not presigned:
        raise HTTPException(status_code=500, detail="无法生成下载地址")
    return DownloadResponse(
        file_id=row.id,
        filename=row.name,
        download_url=browser_upload_url(presigned),
        expires_in=DOWNLOAD_EXPIRES,
    )


def open_file_stream(
    session: Session,
    user: CurrentUser,
    file_id: str,
) -> tuple[str, str, int, object]:
    """鉴权并打开 MinIO 对象流，返回 (filename, content_type, size_bytes, minio_response)。"""
    row = session.query(FileMetadata).filter(FileMetadata.id == file_id, FileMetadata.is_deleted.is_(False)).first()
    if not row or row.status != "active":
        raise HTTPException(status_code=404, detail="文件不存在")
    check_file_access(session, user, row, write=False)

    object_key = resolve_object_key(session, row, repair=True)
    storage = get_minio_storage()
    if not storage.is_ready():
        raise HTTPException(status_code=503, detail="MinIO 未就绪")

    stream = storage.open_object_stream(object_key)
    if stream is None:
        raise HTTPException(status_code=404, detail="文件对象在 MinIO 中不存在，请重新上传")

    content_type = row.content_type or "application/octet-stream"
    return row.name, content_type, int(row.size_bytes or 0), stream


def read_file_content(
    session: Session,
    user: CurrentUser,
    file_id: str,
) -> tuple[str, str, bytes]:
    """返回 (filename, content_type, data)，供平台内部中小文件读取（如问答附件、工作流）。"""
    filename, content_type, _, stream = open_file_stream(session, user, file_id)
    try:
        data = stream.read()
    finally:
        stream.close()
        stream.release_conn()
    return filename, content_type, data


def delete_file(session: Session, user: CurrentUser, file_id: str) -> None:
    """软删 DB 记录并在事务提交成功后清理 MinIO 对象（允许删除对象已丢失的损坏记录）。"""
    row = session.query(FileMetadata).filter(FileMetadata.id == file_id, FileMetadata.is_deleted.is_(False)).first()
    if not row:
        raise HTTPException(status_code=404, detail="文件不存在")
    check_file_access(session, user, row, write=True)

    object_key = row.object_key
    row.is_deleted = True
    row.updated_at = datetime.now(timezone.utc)
    session.flush()
    if object_key:
        schedule_minio_delete_after_commit(session, [object_key])


def rename_file(session: Session, user: CurrentUser, file_id: str, req: RenameRequest) -> FileResponse:
    """逻辑重命名：纯 DB O(1) 原子操作，不触碰 MinIO 物理对象。"""
    row = session.query(FileMetadata).filter(FileMetadata.id == file_id, FileMetadata.is_deleted.is_(False)).first()
    if not row or row.status != "active":
        raise HTTPException(status_code=404, detail="文件不存在")
    check_file_access(session, user, row, write=True)

    name = validate_display_name(req.name, field="文件名", max_length=512)
    if row.name == name:
        return _file_to_response(row)

    if row.folder_id and _duplicate_file_name(session, row.folder_id, name, exclude_id=row.id):
        raise HTTPException(status_code=409, detail="同级目录下已存在同名文件")

    row.name = name
    row.updated_at = datetime.now(timezone.utc)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="同级目录下已存在同名文件")
    return _file_to_response(row)


def _suggest_copy_name(session: Session, folder_id: str, source_name: str, source_folder_id: str | None) -> str:
    """生成复制文件名：同目录或重名时追加「副本」后缀。"""
    if folder_id != source_folder_id and not _duplicate_file_name(session, folder_id, source_name):
        return source_name

    base, dot, ext = source_name.rpartition(".")
    if not dot or not base:
        base, ext = source_name, ""
    ext_part = f".{ext}" if ext else ""
    candidate = f"{base} - 副本{ext_part}"
    n = 2
    while _duplicate_file_name(session, folder_id, candidate):
        candidate = f"{base} - 副本 ({n}){ext_part}"
        n += 1
    return candidate


def copy_file(session: Session, user: CurrentUser, file_id: str, req: CopyFileRequest) -> FileResponse:
    source = session.query(FileMetadata).filter(FileMetadata.id == file_id, FileMetadata.is_deleted.is_(False)).first()
    if not source or source.status != "active":
        raise HTTPException(status_code=404, detail="源文件不存在")
    check_file_access(session, user, source, write=False)

    target = fs.get_folder_or_404(session, req.target_folder_id)
    target_ns = check_folder_access(session, user, target, write=True)
    if source.visibility != target_ns.visibility:
        raise HTTPException(status_code=400, detail="只能在相同空间内复制")
    if source.visibility == "shared" and source.team_id != target_ns.team_id:
        raise HTTPException(status_code=400, detail="团队目录不一致")
    if target_ns.visibility == "private" and target_ns.owner_id:
        _check_user_quota(session, target_ns.owner_id, int(source.size_bytes or 0))

    raw_name = (req.name or "").strip()
    if raw_name:
        name = validate_display_name(raw_name, field="文件名", max_length=512)
    else:
        name = _suggest_copy_name(session, target.id, source.name, source.folder_id)

    if _duplicate_file_name(session, target.id, name):
        raise HTTPException(status_code=409, detail="目标目录下已存在同名文件")

    new_file_id = f"file-{uuid.uuid4().hex[:16]}"
    dest_key = build_immutable_object_key(target_ns, new_file_id)
    storage = get_minio_storage()
    source_key = resolve_object_key(session, source, repair=True)
    if not storage.copy_object(source_key, dest_key):
        raise HTTPException(status_code=500, detail="复制文件失败")
    schedule_minio_delete_after_rollback(session, [dest_key])

    now = datetime.now(timezone.utc)
    new_row = FileMetadata(
        id=new_file_id,
        name=name,
        folder_id=target.id,
        object_key=dest_key,
        owner_id=target_ns.owner_id if target_ns.visibility == "private" else None,
        team_id=target_ns.team_id if target_ns.visibility == "shared" else None,
        visibility=target_ns.visibility,
        content_type=source.content_type,
        size_bytes=source.size_bytes,
        etag=source.etag,
        status="active",
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(new_row)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="目标目录下已存在同名文件")
    return _file_to_response(new_row)


def move_file(session: Session, user: CurrentUser, file_id: str, req: MoveRequest) -> FileResponse:
    """逻辑移动文件：纯 DB O(1) 原子操作，不触碰 MinIO 物理对象。"""
    row = session.query(FileMetadata).filter(FileMetadata.id == file_id, FileMetadata.is_deleted.is_(False)).first()
    if not row or row.status != "active":
        raise HTTPException(status_code=404, detail="文件不存在")
    check_file_access(session, user, row, write=True)

    target = fs.get_folder_or_404(session, req.target_folder_id)
    target_ns = check_folder_access(session, user, target, write=True)
    if row.visibility != target_ns.visibility:
        raise HTTPException(status_code=400, detail="只能在相同空间内移动")
    if row.visibility == "shared" and row.team_id != target_ns.team_id:
        raise HTTPException(status_code=400, detail="团队目录不一致")
    if row.visibility == "private" and row.owner_id and row.owner_id != target_ns.owner_id:
        raise HTTPException(status_code=400, detail="个人空间归属不一致")

    if row.folder_id == target.id:
        return _file_to_response(row)

    if _duplicate_file_name(session, target.id, row.name, exclude_id=row.id):
        raise HTTPException(status_code=409, detail="目标目录下已存在同名文件")

    row.folder_id = target.id
    row.team_id = target_ns.team_id if target_ns.visibility == "shared" else None
    row.updated_at = datetime.now(timezone.utc)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="目标目录下已存在同名文件")
    return _file_to_response(row)


def _copy_file_to_team_folder(
    session: Session,
    user: CurrentUser,
    source: FileMetadata,
    target_folder: StorageFolder,
    target_ns: FolderNamespace,
    team_id: str,
) -> FileResponse:
    if _duplicate_file_name(session, target_folder.id, source.name):
        raise HTTPException(status_code=409, detail=f"目标目录已存在文件：{source.name}")

    new_file_id = f"file-{uuid.uuid4().hex[:16]}"
    dest_key = build_immutable_object_key(target_ns, new_file_id)
    storage = get_minio_storage()
    source_key = resolve_object_key(session, source, repair=True)
    if not storage.copy_object(source_key, dest_key):
        raise HTTPException(status_code=500, detail=f"复制文件 {source.name} 失败")
    schedule_minio_delete_after_rollback(session, [dest_key])

    now = datetime.now(timezone.utc)
    new_row = FileMetadata(
        id=new_file_id,
        name=source.name,
        folder_id=target_folder.id,
        object_key=dest_key,
        owner_id=None,
        team_id=team_id,
        visibility="shared",
        content_type=source.content_type,
        size_bytes=source.size_bytes,
        etag=source.etag,
        status="active",
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(new_row)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail=f"目标目录已存在文件：{source.name}")
    return _file_to_response(new_row)


def share_file_to_team(session: Session, user: CurrentUser, req: ShareFileRequest) -> FileResponse:
    source = session.query(FileMetadata).filter(FileMetadata.id == req.file_id, FileMetadata.is_deleted.is_(False)).first()
    if not source or source.status != "active":
        raise HTTPException(status_code=404, detail="源文件不存在")
    check_file_access(session, user, source, write=False)
    check_team_access(session, user, req.team_id, write=True)

    if req.target_folder_id:
        target_folder = fs.get_folder_or_404(session, req.target_folder_id)
        target_ns = check_folder_access(session, user, target_folder, write=True)
        if target_ns.visibility != "shared" or target_ns.team_id != req.team_id:
            raise HTTPException(status_code=400, detail="目标目录须为同一团队的共享目录")
    else:
        target_folder = fs.ensure_root_folder(session, user=user, visibility="shared", team_id=req.team_id)
        target_ns = check_folder_access(session, user, target_folder, write=True)

    return _copy_file_to_team_folder(session, user, source, target_folder, target_ns, req.team_id)


def _ensure_shared_subfolder(
    session: Session,
    user: CurrentUser,
    team_id: str,
    parent_id: str,
    name: str,
) -> StorageFolder:
    existing = (
        session.query(StorageFolder)
        .filter(
            StorageFolder.parent_id == parent_id,
            StorageFolder.name == name,
            StorageFolder.is_deleted.is_(False),
        )
        .first()
    )
    if existing:
        return existing

    now = datetime.now(timezone.utc)
    folder = StorageFolder(
        id=f"fld-{uuid.uuid4().hex[:16]}",
        name=name,
        parent_id=parent_id,
        owner_id=None,
        team_id=team_id,
        visibility="shared",
        path_cache="",
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(folder)
    session.flush()
    return folder


def _copy_folder_tree_to_team(
    session: Session,
    user: CurrentUser,
    source_folder_id: str,
    target_parent_id: str,
    target_ns: FolderNamespace,
    team_id: str,
    visited: set[str],
) -> FolderResponse:
    if source_folder_id in visited:
        raise HTTPException(status_code=400, detail="检测到目录循环引用，无法分享")
    visited.add(source_folder_id)

    source = fs.get_folder_or_404(session, source_folder_id)
    dest = _ensure_shared_subfolder(session, user, team_id, target_parent_id, source.name)

    for file_row in list_files_in_folder(session, source.id):
        _copy_file_to_team_folder(session, user, file_row, dest, target_ns, team_id)

    children = (
        session.query(StorageFolder)
        .filter(StorageFolder.parent_id == source.id, StorageFolder.is_deleted.is_(False))
        .order_by(StorageFolder.name.asc())
        .all()
    )
    for child in children:
        _copy_folder_tree_to_team(session, user, child.id, dest.id, target_ns, team_id, visited)

    return fs._folder_to_response(dest)


def share_folder_to_team(session: Session, user: CurrentUser, req: ShareFolderRequest) -> FolderResponse:
    source = fs.get_folder_or_404(session, req.folder_id)
    if source.parent_id is None:
        raise HTTPException(status_code=400, detail="不能分享根目录")
    check_folder_access(session, user, source, write=False)
    check_team_access(session, user, req.team_id, write=True)

    if req.target_folder_id:
        target_folder = fs.get_folder_or_404(session, req.target_folder_id)
        target_ns = check_folder_access(session, user, target_folder, write=True)
        if target_ns.visibility != "shared" or target_ns.team_id != req.team_id:
            raise HTTPException(status_code=400, detail="目标目录须为同一团队的共享目录")
    else:
        target_folder = fs.ensure_root_folder(session, user=user, visibility="shared", team_id=req.team_id)
        target_ns = check_folder_access(session, user, target_folder, write=True)

    if source.id == target_folder.id or fs._is_descendant(session, source.id, target_folder.id):
        raise HTTPException(status_code=400, detail="不能将目录分享到自身或其子目录")

    return _copy_folder_tree_to_team(
        session,
        user,
        source.id,
        target_folder.id,
        target_ns,
        req.team_id,
        visited=set(),
    )


def cleanup_stale_pending_uploads(
    session: Session,
    *,
    max_age_seconds: int = STALE_PENDING_SECONDS,
) -> int:
    """清理超期未确认的 pending 上传记录及对应 MinIO 孤儿对象。"""
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=max_age_seconds)
    stale_rows = (
        session.query(FileMetadata)
        .filter(
            FileMetadata.status == "pending",
            FileMetadata.is_deleted.is_(False),
            FileMetadata.updated_at < cutoff,
        )
        .all()
    )
    if not stale_rows:
        return 0
    now = datetime.now(timezone.utc)
    keys: list[str] = []
    for row in stale_rows:
        row.is_deleted = True
        row.updated_at = now
        if row.object_key:
            keys.append(row.object_key)
    session.flush()
    schedule_minio_delete_after_commit(session, keys)
    return len(stale_rows)


def list_teams(session: Session, user: CurrentUser) -> list[TeamResponse]:
    """使用单次聚合查询统计成员数，消除 N+1。"""
    counts_subq = (
        session.query(
            TeamMember.team_id.label("team_id"),
            func.count(TeamMember.id).label("member_count"),
        )
        .filter(TeamMember.is_deleted.is_(False))
        .group_by(TeamMember.team_id)
        .subquery()
    )

    if user.is_admin():
        rows = (
            session.query(Team, func.coalesce(counts_subq.c.member_count, 0))
            .outerjoin(counts_subq, counts_subq.c.team_id == Team.id)
            .filter(Team.is_deleted.is_(False))
            .order_by(Team.name.asc())
            .all()
        )
        return [
            TeamResponse(
                id=t.id,
                name=t.name,
                description=t.description,
                role="admin",
                member_count=int(cnt or 0),
            )
            for t, cnt in rows
        ]

    rows = (
        session.query(Team, TeamMember.role, func.coalesce(counts_subq.c.member_count, 0))
        .join(TeamMember, TeamMember.team_id == Team.id)
        .outerjoin(counts_subq, counts_subq.c.team_id == Team.id)
        .filter(
            TeamMember.user_id == user.user_id,
            TeamMember.is_deleted.is_(False),
            Team.is_deleted.is_(False),
        )
        .order_by(Team.name.asc())
        .all()
    )
    return [
        TeamResponse(
            id=team.id,
            name=team.name,
            description=team.description,
            role=role,
            member_count=int(cnt or 0),
        )
        for team, role, cnt in rows
    ]


def create_team(session: Session, user: CurrentUser, req: TeamCreateRequest) -> TeamResponse:
    if not user.is_admin():
        raise HTTPException(status_code=403, detail="仅管理员可创建团队")

    team_name = validate_display_name(req.name, field="团队名称", max_length=128)
    dup = (
        session.query(Team)
        .filter(Team.name == team_name, Team.is_deleted.is_(False))
        .first()
    )
    if dup:
        raise HTTPException(status_code=409, detail="已存在同名团队")

    now = datetime.now(timezone.utc)
    team_id = f"team-{uuid.uuid4().hex[:12]}"
    team = Team(
        id=team_id,
        name=team_name,
        description=(req.description or "").strip() or None,
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(team)
    session.add(
        TeamMember(
            id=f"tm-{uuid.uuid4().hex[:12]}",
            team_id=team_id,
            user_id=user.user_id,
            role="owner",
            created_at=now,
            is_deleted=False,
        )
    )
    session.flush()
    fs.ensure_root_folder(session, user=user, visibility="shared", team_id=team_id)
    return TeamResponse(id=team.id, name=team.name, description=team.description, role="owner", member_count=1)


def add_team_member(session: Session, user: CurrentUser, team_id: str, req: TeamMemberAddRequest) -> dict:
    require_team_member_manager(session, user, team_id)

    if req.role not in TEAM_ALL_ROLES:
        raise HTTPException(status_code=400, detail="无效的角色")

    member_user_id = req.user_id.strip()
    if not member_user_id:
        raise HTTPException(status_code=400, detail="user_id 不能为空")

    existing = (
        session.query(TeamMember)
        .filter(
            TeamMember.team_id == team_id,
            TeamMember.user_id == member_user_id,
            TeamMember.is_deleted.is_(False),
        )
        .first()
    )
    if existing:
        raise HTTPException(status_code=409, detail="用户已在团队中")

    session.add(
        TeamMember(
            id=f"tm-{uuid.uuid4().hex[:12]}",
            team_id=team_id,
            user_id=member_user_id,
            role=req.role,
            created_at=datetime.now(timezone.utc),
            is_deleted=False,
        )
    )
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="用户已在团队中")
    return {"success": True, "team_id": team_id, "user_id": member_user_id}


def list_team_members(session: Session, user: CurrentUser, team_id: str) -> list[TeamMemberResponse]:
    check_team_access(session, user, team_id, write=False)

    rows = (
        session.query(TeamMember)
        .filter(TeamMember.team_id == team_id, TeamMember.is_deleted.is_(False))
        .order_by(TeamMember.created_at.asc())
        .all()
    )
    return [
        TeamMemberResponse(id=row.id, user_id=row.user_id, role=row.role, created_at=row.created_at)
        for row in rows
    ]


def _owner_count(session: Session, team_id: str) -> int:
    return (
        session.query(TeamMember)
        .filter(
            TeamMember.team_id == team_id,
            TeamMember.role == "owner",
            TeamMember.is_deleted.is_(False),
        )
        .count()
    )


def remove_team_member(session: Session, user: CurrentUser, team_id: str, member_user_id: str) -> dict:
    require_team_member_manager(session, user, team_id)

    member = (
        session.query(TeamMember)
        .filter(
            TeamMember.team_id == team_id,
            TeamMember.user_id == member_user_id,
            TeamMember.is_deleted.is_(False),
        )
        .first()
    )
    if not member:
        raise HTTPException(status_code=404, detail="成员不在团队中")

    if member.role == "owner" and not user.is_admin() and _owner_count(session, team_id) <= 1:
        raise HTTPException(status_code=400, detail="团队至少需要保留一名所有者")

    member.is_deleted = True
    session.flush()
    return {"success": True, "team_id": team_id, "user_id": member_user_id}


def update_team_member_role(
    session: Session, user: CurrentUser, team_id: str, member_user_id: str, role: str
) -> dict:
    require_team_member_manager(session, user, team_id)

    if role not in TEAM_ALL_ROLES:
        raise HTTPException(status_code=400, detail="无效的角色")

    member = (
        session.query(TeamMember)
        .filter(
            TeamMember.team_id == team_id,
            TeamMember.user_id == member_user_id,
            TeamMember.is_deleted.is_(False),
        )
        .first()
    )
    if not member:
        raise HTTPException(status_code=404, detail="成员不在团队中")

    if (
        member.role == "owner"
        and role != "owner"
        and not user.is_admin()
        and _owner_count(session, team_id) <= 1
    ):
        raise HTTPException(status_code=400, detail="团队至少需要保留一名所有者")

    member.role = role
    session.flush()
    return {"success": True, "team_id": team_id, "user_id": member_user_id, "role": role}


def delete_team(session: Session, user: CurrentUser, team_id: str) -> dict:
    if not user.is_admin():
        raise HTTPException(status_code=403, detail="仅管理员可删除团队")

    team = session.query(Team).filter(Team.id == team_id, Team.is_deleted.is_(False)).first()
    if not team:
        raise HTTPException(status_code=404, detail="团队不存在")

    now = datetime.now(timezone.utc)
    team.is_deleted = True
    team.updated_at = now
    members = (
        session.query(TeamMember)
        .filter(TeamMember.team_id == team_id, TeamMember.is_deleted.is_(False))
        .all()
    )
    for member in members:
        member.is_deleted = True
    session.flush()

    return {"success": True, "team_id": team_id}
