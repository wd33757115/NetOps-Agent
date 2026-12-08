# SPDX-FileCopyrightText: 2026 wangdong <wangdong5919@163.com>
# SPDX-License-Identifier: Apache-2.0

"""DB 事务与 MinIO 对象清理的联动钩子（Google Cloud Storage 两阶段一致性实践）。

- 删除场景（after_commit）：仅在 PostgreSQL 成功提交软删后，才清理 MinIO 物理对象，
  避免 DB 回滚而对象已被误删导致数据永久丢失。
- 写入场景（after_rollback）：复制/分享/上传激活失败并回滚 DB 时，自动回收本次事务
  新产生的 MinIO 孤儿对象。
"""

from __future__ import annotations

import logging
from typing import Iterable

from sqlalchemy import event
from sqlalchemy.orm import Session

from src.infrastructure.storage.minio_client import get_minio_storage

logger = logging.getLogger(__name__)

_COMMIT_DELETE_KEY = "_storage_minio_delete_on_commit"
_ROLLBACK_DELETE_KEY = "_storage_minio_delete_on_rollback"
_HOOKS_ATTACHED_KEY = "_storage_minio_tx_hooks_attached"


def _delete_keys_best_effort(keys: list[str], *, reason: str) -> None:
    if not keys:
        return
    storage = get_minio_storage()
    if not storage.is_ready():
        logger.warning("MinIO 未就绪，跳过 %s 清理 (%d 个对象)", reason, len(keys))
        return
    seen: set[str] = set()
    for key in keys:
        if not key or key in seen:
            continue
        seen.add(key)
        try:
            storage.delete_object(key)
        except Exception as exc:
            logger.warning("MinIO %s 清理失败 (%s): %s", reason, key, exc)


def _ensure_hooks(session: Session) -> None:
    if session.info.get(_HOOKS_ATTACHED_KEY):
        return
    session.info[_HOOKS_ATTACHED_KEY] = True

    @event.listens_for(session, "after_commit")
    def _on_after_commit(sess: Session) -> None:
        # 仅在最外层事务提交完成后执行，忽略 begin_nested() SAVEPOINT 提交
        if sess.in_nested_transaction():
            return
        to_delete = list(sess.info.pop(_COMMIT_DELETE_KEY, []))
        sess.info.pop(_ROLLBACK_DELETE_KEY, None)
        _delete_keys_best_effort(to_delete, reason="after_commit")

    @event.listens_for(session, "after_soft_rollback")
    def _on_after_soft_rollback(sess: Session, previous_transaction) -> None:
        # 仅在最外层事务回滚时回收孤儿对象
        if getattr(previous_transaction, "nested", False):
            return
        to_delete = list(sess.info.pop(_ROLLBACK_DELETE_KEY, []))
        sess.info.pop(_COMMIT_DELETE_KEY, None)
        _delete_keys_best_effort(to_delete, reason="after_rollback")


def schedule_minio_delete_after_commit(session: Session, keys: Iterable[str]) -> None:
    """登记在当前 DB 事务提交成功后需删除的 MinIO 对象键。"""
    key_list = [k for k in keys if k]
    if not key_list:
        return
    _ensure_hooks(session)
    bucket: list[str] = session.info.setdefault(_COMMIT_DELETE_KEY, [])
    bucket.extend(key_list)


def schedule_minio_delete_after_rollback(session: Session, keys: Iterable[str]) -> None:
    """登记在当前 DB 事务回滚时需回收的 MinIO 新建孤儿对象键。"""
    key_list = [k for k in keys if k]
    if not key_list:
        return
    _ensure_hooks(session)
    bucket: list[str] = session.info.setdefault(_ROLLBACK_DELETE_KEY, [])
    bucket.extend(key_list)
