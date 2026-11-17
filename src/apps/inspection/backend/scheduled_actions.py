"""巡检应用向「定时任务」注册的调度动作。

范围语义完全归属巡检：参数即在线巡检的原始发起载荷
（DevicePatrolLaunchRequest 同构），到期由本模块按巡检原始流程
launch_patrol 提交批次；执行结果由巡检自行映射为调度器认可的通用终态
（success / failed / stopped）。调度器不解析、不解释这些参数。
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import func

from src.core.celery_tasks.celery_app import celery
from src.core.logging import get_logger
from src.gateway.devices_api import DevicePatrolLaunchRequest

log = get_logger(__name__)

ACTION_ID = "launch_production"
ACTION_NAME = "发起在线巡检"
ACTION_DESCRIPTION = "按巡检应用原始发起流程，定时提交一次生产巡检批次"

TASK = "netops.scheduled.patrol_launch"
PARAMS_MODEL = "src.apps.inspection.backend.scheduled_actions:PatrolLaunchParams"
DESCRIBE = "src.apps.inspection.backend.scheduled_actions:describe_params"
STATUS_QUERY = "src.apps.inspection.backend.scheduled_actions:query_status"


class PatrolLaunchParams(DevicePatrolLaunchRequest):
    """调度动作参数 = 巡检原始发起载荷（同构），未来扩展在此叠加。"""


def describe_params(params: dict) -> str:
    """把范围参数解析为可读摘要；范围解析复用巡检/设备管理原始实现。"""
    from src.apps.device_management.backend.api import (
        DeviceBulkRequest,
        DeviceBulkUpdate,
        _resolve_bulk_devices,
    )
    from src.platform.inventory.api import DeviceRepository

    bulk = DeviceBulkRequest(
        device_ids=params.get("device_ids"),
        dynamic_group_id=params.get("dynamic_group_id"),
        filters=params.get("filters"),
        update=DeviceBulkUpdate(status="preview"),
    )
    devices = _resolve_bulk_devices(bulk, DeviceRepository(), active_only=True)
    names = [str(d.get("device_name") or d.get("ip") or d.get("device_id") or "") for d in devices]
    preview = "、".join(n for n in names[:3] if n)
    suffix = "…" if len(names) > 3 else ""
    return f"{len(devices)} 台设备 · {preview}{suffix}" if devices else "0 台设备"


def planned_request_id(task_id: str, planned_stamp: str) -> str:
    """确定性 request_id：同一任务同一槽位重复派发不会产生第二个批次。"""
    return f"schd-{task_id}-{planned_stamp}"


def batch_id_for(owner_id: str, request_id: str) -> str:
    """launch_patrol 的确定性批次号（uuid5），供状态查询反查。"""
    return "patrol-batch-" + str(
        uuid.uuid5(uuid.NAMESPACE_URL, f"inspection/{owner_id}/{request_id}")
    )


def batch_status_projection(
    dispatch_status: str, counts: dict[str, int], report_status: str | None
) -> str | None:
    """巡检批次/设备状态 → 调度器通用终态；None = 仍在运行。

    有设备被手动停止 → 已停止；有设备失败或批次失败 → 失败；
    批次报告已产出且无失败 → 成功。语义归巡检所有。
    """
    if dispatch_status in {"cancelled", "revoked"} or counts.get("cancelled"):
        return "stopped"
    if dispatch_status == "failed" or counts.get("failed") or report_status == "failed":
        return "failed"
    if report_status == "completed" and dispatch_status == "completed":
        return "success"
    return None


@celery.task(name=TASK)
def patrol_launch_task(owner_id: str, params: dict, origin: dict) -> dict:
    """到期动作：按巡检原始流程提交一次生产巡检批次。"""
    from fastapi import HTTPException

    from src.apps.inspection.backend.launch import launch_patrol

    payload = PatrolLaunchParams(
        **{
            **(params or {}),
            "request_id": planned_request_id(
                origin.get("scheduled_task_id") or "unknown",
                origin.get("planned_stamp") or "adhoc",
            ),
        }
    )
    started = datetime.now()
    try:
        result = launch_patrol(
            payload,
            actor=owner_id,
            origin={
                "scheduled_task_id": origin.get("scheduled_task_id"),
                "planned_stamp": origin.get("planned_stamp"),
            },
        )
    except HTTPException as exc:
        detail = exc.detail
        message = detail.get("message") if isinstance(detail, dict) else str(detail)
        log.warning("scheduled patrol launch rejected: %s", message)
        return {"status": "failed", "error": str(message or exc)[:900], "batch_id": None}
    batch_id = str(result.get("patrol_batch_id") or "") or None
    log.info(
        "scheduled patrol launched batch=%s target=%s elapsed=%sms",
        batch_id,
        result.get("target_count"),
        int((datetime.now() - started).total_seconds() * 1000),
    )
    return {
        "status": "dispatched",
        "batch_id": batch_id,
        "summary": {
            "target_count": result.get("target_count"),
            "launched_count": result.get("launched_count"),
            "skipped_count": result.get("skipped_count"),
        },
    }


def query_status(params: dict, owner_id: str, origin: dict) -> dict | None:
    """批次终态 → 调度器通用终态；仍在运行返回 None。

    batch_id 由 (owner_id, request_id) 确定性推导，无需额外存储。
    """
    from src.infrastructure.db.models import PatrolBatchDeviceRecord, PatrolBatchRecord
    from src.infrastructure.db.postgres import get_db_session

    request_id = planned_request_id(
        origin.get("scheduled_task_id") or "unknown",
        origin.get("planned_stamp") or "adhoc",
    )
    batch_id = batch_id_for(owner_id, request_id)
    with get_db_session() as db:
        batch = db.get(PatrolBatchRecord, batch_id)
        if batch is None:
            return None
        counts: dict[str, int] = {}
        for status, total in (
            db.query(
                PatrolBatchDeviceRecord.dispatch_status,
                func.count(),
            )
            .filter(PatrolBatchDeviceRecord.patrol_batch_id == batch_id)
            .group_by(PatrolBatchDeviceRecord.dispatch_status)
            .all()
        ):
            counts[str(status or "pending")] = int(total)
        status = batch_status_projection(
            str(batch.dispatch_status or "pending"),
            counts,
            str(batch.report_status or "") if batch.report_status else None,
        )
        if status is None:
            return None
        finished = batch.dispatch_completed_at
        started = batch.created_at
        return {
            "status": status,
            "batch_id": batch_id,
            "summary": {
                "dispatch_status": str(batch.dispatch_status or "pending"),
                "report_status": str(batch.report_status or "") if batch.report_status else None,
                "target_count": int(batch.target_count or 0),
                "launched_count": int(batch.launched_count or 0),
                "skipped_count": int(batch.skipped_count or 0),
                "device_counts": counts,
            },
            "started_at": started,
            "finished_at": finished,
            "error": None
            if status == "success"
            else f"失败 · {counts.get('failed', 0)} 台设备未通过"
            if counts.get("failed")
            else f"已停止 · {counts.get('cancelled', 0)} 台设备被手动停止"
            if counts.get("cancelled")
            else f"批次终态 {batch.dispatch_status}",
        }
