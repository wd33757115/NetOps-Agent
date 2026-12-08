# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""精确解析文件在 MinIO 中的 object_key（兼容历史路径格式，禁止跨目录盲猜绑定）。"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy.orm import Session

from src.infrastructure.db.models import FileMetadata, StorageFolder
from src.infrastructure.storage.minio_client import get_minio_storage
from src.storage.folder_path import build_object_key, is_immutable_object_key


def resolve_object_key(session: Session, row: FileMetadata, *, repair: bool = True) -> str:
    """验证并返回 MinIO 中真实存在的 object_key。

    对于新格式不可变键（`netdisk/...`），严格只验证 `row.object_key` 本身；
    对于历史路径键，仅在当前目录精确路径存在且无冲突时做单点兜底，绝不递归扫描整桶同名文件。
    """
    storage = get_minio_storage()
    if not storage.is_ready():
        raise HTTPException(status_code=503, detail="MinIO 未就绪")

    if row.object_key and storage.stat_object(row.object_key):
        return row.object_key

    # 仅对历史路径格式做当前目录精确路径兜底，防止跨目录张冠李戴
    if not is_immutable_object_key(row.object_key) and row.folder_id:
        folder = (
            session.query(StorageFolder)
            .filter(StorageFolder.id == row.folder_id, StorageFolder.is_deleted.is_(False))
            .first()
        )
        if folder is not None:
            try:
                exact_legacy_key = build_object_key(session, folder, row.name)
            except HTTPException:
                exact_legacy_key = None
            if (
                exact_legacy_key
                and exact_legacy_key != row.object_key
                and storage.stat_object(exact_legacy_key)
            ):
                if repair:
                    conflict = (
                        session.query(FileMetadata)
                        .filter(
                            FileMetadata.object_key == exact_legacy_key,
                            FileMetadata.id != row.id,
                        )
                        .first()
                    )
                    if conflict is None:
                        row.object_key = exact_legacy_key
                        row.updated_at = datetime.now(timezone.utc)
                        session.flush()
                return exact_legacy_key

    raise HTTPException(
        status_code=404,
        detail="文件对象在 MinIO 中不存在，可能上传未完成或已被清理，请重新上传",
    )
