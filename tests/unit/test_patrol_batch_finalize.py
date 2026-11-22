"""巡检批次派发收敛（finalize_dispatch）回归。

回归背景：设备级取消把未派发设备标 dispatch_status=cancelled（不改
selection_status、无 celery_task_id），finalize_dispatch 的 pending 统计
不过滤 cancelled 时批次永远回到 "pending"，每 15 秒空转重派且永不收敛。
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from src.infrastructure.db.models import (
    PatrolBatchDeviceRecord,
    PatrolBatchRecord,
)


@pytest.fixture()
def batch_db(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'patrol.db'}")
    from src.infrastructure.db.models import Base

    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    from src.infrastructure.db import postgres

    monkeypatch.setattr(postgres, "get_db_session", lambda: _Ctx(factory))
    monkeypatch.setattr("src.core.patrol.batch_manifest.get_db_session", lambda: _Ctx(factory))
    return factory


class _Ctx:
    """模拟 get_db_session 的 contextmanager 形状。"""

    def __init__(self, factory):
        self._factory = factory

    def __enter__(self):
        self._session = self._factory()
        return self._session

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self._session.commit()
        else:
            self._session.rollback()
        self._session.close()
        return False


def _seed_batch(factory, *, batch_id, devices):
    """devices: list[(device_name, selection_status, dispatch_status, celery_task_id)]"""
    now = datetime.now(timezone.utc)
    with factory() as session:
        session.add(
            PatrolBatchRecord(
                patrol_batch_id=batch_id,
                workflow_name="patrol-change-event",
                launch_mode="direct",
                patrol_mode="production",
                target_type="devices",
                target_label="定时任务",
                selector_json={"device_ids": [f"dev-{i + 1}" for i in range(len(devices))]},
                target_count=len(devices),
                launched_count=len(devices),
                skipped_count=0,
                dispatch_status="pending",
                created_at=now,
                updated_at=now,
            )
        )
        for index, (name, selection, dispatch, task_id) in enumerate(devices):
            session.add(
                PatrolBatchDeviceRecord(
                    id=f"{batch_id}-dev-{index + 1}",
                    patrol_batch_id=batch_id,
                    device_id=f"dev-{index + 1}",
                    device_name=name,
                    selection_status=selection,
                    preflight_status="ready",
                    dispatch_status=dispatch,
                    celery_task_id=task_id,
                    dispatch_attempts=0,
                    created_at=now,
                    updated_at=now,
                )
            )
        session.commit()


def test_finalize_completes_when_cancelled_devices_are_left(batch_db):
    """已派发完成 + 一台派发前被取消 → 批次收敛 completed（修复前卡 pending）。"""
    from src.core.patrol.batch_manifest import PatrolBatchManifestRepository

    _seed_batch(
        batch_db,
        batch_id="patrol-batch-cancelled-one",
        devices=[
            ("HW-AR1", "selected", "dispatched", "celery-1"),
            ("HW-FW1", "selected", "cancelled", None),
        ],
    )
    repo = PatrolBatchManifestRepository()
    status = repo.finalize_dispatch("patrol-batch-cancelled-one")
    assert status == "completed"
    with batch_db() as session:
        batch = session.get(PatrolBatchRecord, "patrol-batch-cancelled-one")
        assert batch.dispatch_status == "completed"
        assert batch.dispatch_completed_at is not None


def test_finalize_still_pending_with_real_pending_device(batch_db):
    """还有一台真正待派发的设备 → 保持 pending（不因修复放松语义）。"""
    from src.core.patrol.batch_manifest import PatrolBatchManifestRepository

    _seed_batch(
        batch_db,
        batch_id="patrol-batch-real-pending",
        devices=[
            ("HW-AR1", "selected", "dispatched", "celery-1"),
            ("HW-FW1", "selected", "cancelled", None),
            ("HW-SW1", "selected", "pending", None),
        ],
    )
    repo = PatrolBatchManifestRepository()
    status = repo.finalize_dispatch("patrol-batch-real-pending")
    assert status == "pending"
    with batch_db() as session:
        batch = session.get(PatrolBatchRecord, "patrol-batch-real-pending")
        assert batch.dispatch_status == "pending"
        assert batch.dispatch_completed_at is None


def test_finalize_partial_when_cancelled_and_exhausted(batch_db):
    """重试耗尽的设备（attempts>=max）在取消设备剔除后收敛 partial。"""
    from src.core.patrol.batch_manifest import PatrolBatchManifestRepository

    batch_id = "patrol-batch-exhausted"
    _seed_batch(
        batch_db,
        batch_id=batch_id,
        devices=[
            ("HW-FW1", "selected", "cancelled", None),
            ("HW-SW1", "selected", "pending", None),
        ],
    )
    with batch_db() as session:
        row = (
            session.query(PatrolBatchDeviceRecord)
            .filter(
                PatrolBatchDeviceRecord.patrol_batch_id == batch_id,
                PatrolBatchDeviceRecord.device_name == "HW-SW1",
            )
            .one()
        )
        row.dispatch_attempts = 3  # max_attempts 默认 3：重试耗尽
        session.commit()
    repo = PatrolBatchManifestRepository()
    status = repo.finalize_dispatch(batch_id)
    assert status == "partial"
