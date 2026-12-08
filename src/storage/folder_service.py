# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""虚拟目录服务（逻辑目录树与物理对象解耦，目录改名/移动为纯 DB O(1) 事务）。"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from src.auth.models import CurrentUser
from src.infrastructure.db.models import FileMetadata, StorageFolder
from src.storage.folder_path import (
    ROOT_NAME,
    resolve_folder_chain,
    sanitize_name_segment,
    validate_display_name,
)
from src.storage.permissions import check_folder_access, check_team_access
from src.storage.schemas import FolderCreateRequest, FolderResponse, FolderTreeNode
from src.storage.tx_hooks import schedule_minio_delete_after_commit

# 向后兼容：其它模块若引用 fs._sanitize_segment
_sanitize_segment = sanitize_name_segment
_VALID_VISIBILITIES = frozenset({"private", "shared"})


def _validate_visibility(visibility: str) -> str:
    if visibility not in _VALID_VISIBILITIES:
        raise HTTPException(status_code=400, detail="visibility 必须为 private 或 shared")
    return visibility


def _folder_to_response(row: StorageFolder) -> FolderResponse:
    return FolderResponse(
        id=row.id,
        name=row.name,
        parent_id=row.parent_id,
        visibility=row.visibility,
        team_id=row.team_id,
        owner_id=row.owner_id,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def ensure_root_folder(
    session: Session,
    *,
    user: CurrentUser,
    visibility: str,
    team_id: str | None = None,
) -> StorageFolder:
    _validate_visibility(visibility)
    q = session.query(StorageFolder).filter(
        StorageFolder.is_deleted.is_(False),
        StorageFolder.parent_id.is_(None),
        StorageFolder.visibility == visibility,
    )
    if visibility == "private":
        q = q.filter(StorageFolder.owner_id == user.user_id)
    else:
        if not team_id:
            raise HTTPException(status_code=400, detail="团队目录需要 team_id")
        check_team_access(session, user, team_id, write=False)
        q = q.filter(StorageFolder.team_id == team_id)

    root = q.with_for_update().first()
    if root:
        return root

    now = datetime.now(timezone.utc)
    root = StorageFolder(
        id=f"fld-{uuid.uuid4().hex[:16]}",
        name=ROOT_NAME,
        parent_id=None,
        owner_id=user.user_id if visibility == "private" else None,
        team_id=team_id if visibility == "shared" else None,
        visibility=visibility,
        path_cache="",
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(root)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        session.expunge(root)
        dup = q.first()
        if dup:
            return dup
        raise HTTPException(status_code=500, detail="创建根目录失败")
    return root


def get_folder_or_404(session: Session, folder_id: str) -> StorageFolder:
    folder = (
        session.query(StorageFolder)
        .filter(StorageFolder.id == folder_id, StorageFolder.is_deleted.is_(False))
        .first()
    )
    if not folder:
        raise HTTPException(status_code=404, detail="目录不存在")
    return folder


def create_folder(session: Session, user: CurrentUser, req: FolderCreateRequest) -> FolderResponse:
    _validate_visibility(req.visibility)
    safe_name = validate_display_name(req.name, field="文件夹名称", max_length=255)

    if not req.parent_id:
        parent = ensure_root_folder(
            session,
            user=user,
            visibility=req.visibility,
            team_id=req.team_id,
        )
        parent_ns = check_folder_access(session, user, parent, write=True)
    else:
        parent = get_folder_or_404(session, req.parent_id)
        parent_ns = check_folder_access(session, user, parent, write=True)
        if parent_ns.visibility != req.visibility:
            raise HTTPException(status_code=400, detail="子目录可见性需与父目录一致")
        if req.visibility == "shared" and req.team_id and req.team_id != parent_ns.team_id:
            raise HTTPException(status_code=400, detail="team_id 与父目录不一致")

    dup = (
        session.query(StorageFolder)
        .filter(
            StorageFolder.parent_id == parent.id,
            StorageFolder.name == safe_name,
            StorageFolder.is_deleted.is_(False),
        )
        .first()
    )
    if dup:
        raise HTTPException(status_code=409, detail="同级目录下已存在同名文件夹")

    now = datetime.now(timezone.utc)
    folder = StorageFolder(
        id=f"fld-{uuid.uuid4().hex[:16]}",
        name=safe_name,
        parent_id=parent.id,
        owner_id=parent_ns.owner_id if parent_ns.visibility == "private" else None,
        team_id=parent_ns.team_id if parent_ns.visibility == "shared" else None,
        visibility=parent_ns.visibility,
        path_cache="",
        created_by=user.user_id,
        created_at=now,
        updated_at=now,
        is_deleted=False,
    )
    session.add(folder)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="同级目录下已存在同名文件夹")
    return _folder_to_response(folder)


def _collect_subtree_folder_ids(session: Session, root_id: str) -> list[str]:
    ids = [root_id]
    queue = [root_id]
    visited = {root_id}
    while queue:
        parent_id = queue.pop(0)
        children = (
            session.query(StorageFolder.id)
            .filter(StorageFolder.parent_id == parent_id, StorageFolder.is_deleted.is_(False))
            .all()
        )
        for (child_id,) in children:
            if child_id in visited:
                continue
            visited.add(child_id)
            ids.append(child_id)
            queue.append(child_id)
    return ids


def _is_descendant(session: Session, ancestor_id: str, candidate_id: str) -> bool:
    current = get_folder_or_404(session, candidate_id)
    visited: set[str] = set()
    while current.parent_id and current.id not in visited:
        visited.add(current.id)
        if current.parent_id == ancestor_id:
            return True
        current = get_folder_or_404(session, current.parent_id)
    return False


def delete_folder(session: Session, user: CurrentUser, folder_id: str) -> None:
    folder = get_folder_or_404(session, folder_id)
    if folder.parent_id is None:
        raise HTTPException(status_code=400, detail="不能删除根目录")
    check_folder_access(session, user, folder, write=True)

    folder_ids = _collect_subtree_folder_ids(session, folder_id)
    files = (
        session.query(FileMetadata)
        .filter(
            FileMetadata.folder_id.in_(folder_ids),
            FileMetadata.is_deleted.is_(False),
        )
        .all()
    )
    now = datetime.now(timezone.utc)
    keys_to_delete: list[str] = []
    for row in files:
        if row.object_key:
            keys_to_delete.append(row.object_key)
        row.is_deleted = True
        row.updated_at = now

    folders = session.query(StorageFolder).filter(StorageFolder.id.in_(folder_ids)).all()
    for fld in folders:
        fld.is_deleted = True
        fld.updated_at = now

    session.flush()
    # 先确保 DB 事务提交成功后再删除 MinIO 物理对象，避免 DB 回滚但对象已丢
    schedule_minio_delete_after_commit(session, keys_to_delete)


def rename_folder(session: Session, user: CurrentUser, folder_id: str, new_name: str) -> FolderResponse:
    """逻辑目录重命名：纯 DB 原子操作，不搬迁 MinIO 物理对象。"""
    folder = get_folder_or_404(session, folder_id)
    if folder.parent_id is None:
        raise HTTPException(status_code=400, detail="不能重命名根目录")
    check_folder_access(session, user, folder, write=True)

    name = validate_display_name(new_name, field="文件夹名称", max_length=255)
    if folder.name == name:
        return _folder_to_response(folder)

    dup = (
        session.query(StorageFolder)
        .filter(
            StorageFolder.parent_id == folder.parent_id,
            StorageFolder.name == name,
            StorageFolder.is_deleted.is_(False),
            StorageFolder.id != folder.id,
        )
        .first()
    )
    if dup:
        raise HTTPException(status_code=409, detail="同级目录下已存在同名文件夹")

    folder.name = name
    folder.updated_at = datetime.now(timezone.utc)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="同级目录下已存在同名文件夹")
    return _folder_to_response(folder)


def move_folder(session: Session, user: CurrentUser, folder_id: str, target_folder_id: str) -> FolderResponse:
    """逻辑目录移动：纯 DB 原子操作，不搬迁 MinIO 物理对象。"""
    folder = get_folder_or_404(session, folder_id)
    if folder.parent_id is None:
        raise HTTPException(status_code=400, detail="不能移动根目录")
    target = get_folder_or_404(session, target_folder_id)
    if folder.id == target.id:
        raise HTTPException(status_code=400, detail="不能移动到自身")
    if _is_descendant(session, folder.id, target.id):
        raise HTTPException(status_code=400, detail="不能移动到子目录")

    folder_ns = check_folder_access(session, user, folder, write=True)
    target_ns = check_folder_access(session, user, target, write=True)
    if folder_ns.visibility != target_ns.visibility:
        raise HTTPException(status_code=400, detail="只能在相同空间内移动")
    if folder_ns.visibility == "shared" and folder_ns.team_id != target_ns.team_id:
        raise HTTPException(status_code=400, detail="团队目录不一致")
    if folder_ns.visibility == "private" and folder_ns.owner_id != target_ns.owner_id:
        raise HTTPException(status_code=400, detail="个人空间归属不一致")

    if folder.parent_id == target.id:
        return _folder_to_response(folder)

    dup = (
        session.query(StorageFolder)
        .filter(
            StorageFolder.parent_id == target.id,
            StorageFolder.name == folder.name,
            StorageFolder.is_deleted.is_(False),
            StorageFolder.id != folder.id,
        )
        .first()
    )
    if dup:
        raise HTTPException(status_code=409, detail="目标目录下已存在同名文件夹")

    folder.parent_id = target.id
    folder.updated_at = datetime.now(timezone.utc)
    try:
        with session.begin_nested():
            session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="目标目录下已存在同名文件夹")
    return _folder_to_response(folder)


def list_children(
    session: Session,
    user: CurrentUser,
    *,
    folder_id: str | None,
    visibility: str,
    team_id: str | None,
    q: str | None = None,
    scope: str = "folder",
    sort_by: str = "name",
    sort_order: str = "asc",
) -> tuple[StorageFolder, list[StorageFolder]]:
    _validate_visibility(visibility)
    if folder_id:
        current = get_folder_or_404(session, folder_id)
        ns = check_folder_access(session, user, current, write=False)
    else:
        current = ensure_root_folder(session, user=user, visibility=visibility, team_id=team_id)
        ns = check_folder_access(session, user, current, write=False)

    keyword = (q or "").strip()
    query = session.query(StorageFolder).filter(StorageFolder.is_deleted.is_(False))
    if keyword and scope == "all":
        query = query.filter(StorageFolder.parent_id.isnot(None))
        if ns.visibility == "private":
            query = query.filter(
                StorageFolder.visibility == "private",
                StorageFolder.owner_id == ns.owner_id,
            )
        else:
            query = query.filter(
                StorageFolder.visibility == "shared",
                StorageFolder.team_id == ns.team_id,
            )
    else:
        query = query.filter(StorageFolder.parent_id == current.id)

    if keyword:
        query = query.filter(StorageFolder.name.ilike(f"%{keyword}%"))

    order_col = StorageFolder.updated_at if sort_by == "updated_at" else StorageFolder.name
    query = query.order_by(order_col.desc() if sort_order == "desc" else order_col.asc())
    return current, query.all()


def build_breadcrumb(session: Session, folder: StorageFolder | None) -> list[FolderResponse]:
    if not folder:
        return []
    chain, _ = resolve_folder_chain(session, folder)
    return [_folder_to_response(f) for f in chain]


def _load_namespace_folders(session: Session, root: StorageFolder) -> list[StorageFolder]:
    _, ns = resolve_folder_chain(session, root)
    q = session.query(StorageFolder).filter(StorageFolder.is_deleted.is_(False))
    if ns.visibility == "private":
        q = q.filter(StorageFolder.visibility == "private", StorageFolder.owner_id == ns.owner_id)
    else:
        q = q.filter(StorageFolder.visibility == "shared", StorageFolder.team_id == ns.team_id)
    return q.order_by(StorageFolder.name.asc()).all()


def build_folder_tree(session: Session, user: CurrentUser, root: StorageFolder) -> FolderTreeNode:
    check_folder_access(session, user, root, write=False)
    rows = _load_namespace_folders(session, root)
    children_map: dict[str | None, list[StorageFolder]] = {}
    for row in rows:
        children_map.setdefault(row.parent_id, []).append(row)

    def _walk(parent_id: str) -> list[FolderTreeNode]:
        return [
            FolderTreeNode(
                id=row.id,
                name=row.name,
                parent_id=row.parent_id,
                children=_walk(row.id),
            )
            for row in children_map.get(parent_id, [])
        ]

    return FolderTreeNode(
        id=root.id,
        name=root.name,
        parent_id=root.parent_id,
        children=_walk(root.id),
    )
