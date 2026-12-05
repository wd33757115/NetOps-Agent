"""巡检应用向「定时任务」注册的调度动作。

范围语义完全归属巡检：参数即在线巡检的原始发起载荷
（DevicePatrolLaunchRequest 同构），到期由本模块按巡检原始流程
launch_patrol 提交批次；执行结果由巡检自行映射为调度器认可的通用终态
（success / failed / stopped）。调度器不解析、不解释这些参数。

动作契约版本（ACTION_VERSION，须与 app.yaml scheduled_actions 条目的
version 声明一致）：字符串主版本计数（^\\d+$）。维护者契约——仅当参数
发生破坏性变更（旧声明无法被新执行者解释）时才 bump；纯增量扩展不 bump。

query_status 三态契约（调度器结算依据）：
- 批次记录不存在 → 返回 {"found": False}；调度器按「缺失超时」策略处理
  （超过 10 分钟仍缺失判 failed）；
- 批次存在但未到终态（batch_status_projection 返回 None）→ 返回 None，
  调度器继续等待；
- 批次到达终态 → 返回 {"found": True, "status": 终态,
  "origin_ref": batch_id, "summary": ..., "started_at": ...,
  "finished_at": ..., "error": ..., "reason_code": ...}；reason_code 为
  尽力提取的失败归因分类（authorization / device_failure / cancelled），
  提取不到则省略该键。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from pydantic import model_validator
from sqlalchemy import func

from src.core.celery_tasks.celery_app import celery
from src.core.logging import get_logger
from src.gateway.devices_api import DevicePatrolLaunchRequest

log = get_logger(__name__)

ACTION_ID = "launch_production"
ACTION_NAME = "发起在线巡检"
ACTION_DESCRIPTION = "按巡检应用原始发起流程，定时提交一次生产巡检批次"
# 动作契约版本：与 app.yaml scheduled_actions[].version 保持一致；
# 仅破坏性参数变更才 bump（维护者契约，见模块 docstring）。
ACTION_VERSION = "1"

TASK = "netops.scheduled.patrol_launch"
PARAMS_MODEL = "src.apps.inspection.backend.scheduled_actions:PatrolLaunchParams"
DESCRIBE = "src.apps.inspection.backend.scheduled_actions:describe_params"
STATUS_QUERY = "src.apps.inspection.backend.scheduled_actions:query_status"


class PatrolLaunchParams(DevicePatrolLaunchRequest):
    """调度动作参数 = 巡检原始发起载荷（同构），未来扩展在此叠加。

    巡检原始表单的三种范围（指定设备 / 动态分组 / 设备分组筛选）互斥；
    底层 bulk 解析是并集语义，这里在参数模型上强制约束，避免 API 直建
    任务时三类范围并存（实际按并集巡检）或三类全空（每次执行 400）。
    """

    @model_validator(mode="after")
    def _exactly_one_scope(self) -> "PatrolLaunchParams":
        has_devices = bool(self.device_ids)
        has_dynamic_group = bool((self.dynamic_group_id or "").strip())
        has_filters = False
        if self.filters is not None:
            has_filters = any(
                value is not None and str(value).strip() != ""
                for value in self.filters.model_dump().values()
            )
        chosen = [has_devices, has_dynamic_group, has_filters]
        if sum(chosen) == 0:
            raise ValueError(
                "巡检范围不能为空：请指定设备、动态分组或设备分组之一"
            )
        if sum(chosen) > 1:
            raise ValueError(
                "三种巡检范围互斥：指定设备 / 动态分组 / 设备分组只能选择一种"
            )
        return self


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

    若仍有设备处于未终态（pending/dispatching/queued/running）且批次本身
    未整批取消或派发失败，继续等待而不提前结算；全部设备收敛后：
    有设备被手动停止 → 已停止；有设备失败或批次/报告失败 → 失败；
    批次报告已产出且无失败 → 成功。语义归巡检所有。
    """
    if dispatch_status in {"cancelled", "revoked"}:
        return "stopped"
    if dispatch_status == "failed":
        return "failed"
    active_count = sum(
        int(counts.get(key) or 0)
        for key in ("pending", "dispatching", "queued", "running", "in_progress")
    )
    if active_count > 0:
        return None
    if counts.get("cancelled"):
        return "stopped"
    if counts.get("failed") or report_status == "failed":
        return "failed"
    if report_status == "completed" and dispatch_status == "completed":
        return "success"
    return None


# acks_late + reject_on_worker_lost：worker 崩溃时消息重投；
# request_id 由 (scheduled_task_id, planned_stamp) 确定性推导，重投幂等，
# 不会重复建批次。
@celery.task(name=TASK, acks_late=True, reject_on_worker_lost=True)
def patrol_launch_task(owner_id: str, params: dict, origin: dict) -> dict:
    """到期动作：按巡检原始流程提交一次生产巡检批次。"""
    from fastapi import HTTPException

    from src.apps.inspection.backend.access import (
        authorize,
        execution_lock as app_execution_lock,
        require_running,
    )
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
        with app_execution_lock():
            require_running()
            authorize(owner_id)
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
    except ValueError as exc:
        log.warning("scheduled patrol launch blocked: %s", exc)
        return {"status": "failed", "error": str(exc)[:900], "batch_id": None}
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


# 失败归因关键词（尽力提取，大小写不敏感，命中即归类；供通知分类）。
_REASON_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "authorization",
        (
            "authoriz",
            "qualific",
            "permission",
            "forbidden",
            "denied",
            "credential",
            "授权",
            "权限",
            "凭据",
            "资质",
        ),
    ),
    ("cancelled", ("cancel", "revok", "停止", "取消")),
)


def _classify_reason(text: str) -> str | None:
    lowered = text.lower()
    for category, keywords in _REASON_KEYWORDS:
        if any(keyword in lowered for keyword in keywords):
            return category
    return None


def _failure_reason_code(
    dispatch_error: str | None, failure_codes: list[str], status: str
) -> str | None:
    """尽力把终态归因到通知分类；提取不到返回 None（调用方省略 reason_code）。

    stopped → cancelled；failed 依次看批次 dispatch_error 与设备 failure_code：
    dispatch_error 仅在命中关键词时归类（无法分类不强行归类），设备
    failure_code 的存在本身即设备失败证据，未命中关键词归 device_failure。
    """
    if status == "stopped":
        return "cancelled"
    if status != "failed":
        return None
    if dispatch_error and dispatch_error.strip():
        category = _classify_reason(dispatch_error)
        if category:
            return category
    for code in failure_codes:
        category = _classify_reason(code)
        if category:
            return category
    return "device_failure" if failure_codes else None


def query_status(params: dict, owner_id: str, origin: dict) -> dict | None:
    """批次结算三态契约；batch_id 由 (owner_id, request_id) 确定性推导。

    - 批次记录不存在 → {"found": False}（调度器按缺失超时策略：>10 分钟判 failed）
    - 仍在运行（batch_status_projection 返回 None）→ None（调度器继续等待）
    - 到达终态 → {"found": True, "status": ..., "origin_ref": batch_id,
      "summary": ..., "started_at": ..., "finished_at": ..., "error": ...,
      "reason_code": ...（尽力提取，提取不到省略）}
    """
    from src.apps.inspection.backend.online_reads import states_for_targets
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
            return {"found": False}
        targets = (
            db.query(PatrolBatchDeviceRecord)
            .filter(PatrolBatchDeviceRecord.patrol_batch_id == batch_id)
            .all()
        )
        run_states = states_for_targets(db, targets) if batch.launch_mode == "direct" else {}
        counts: dict[str, int] = {}
        failure_codes: list[str] = []
        completed_times: list[datetime] = []
        for target in targets:
            if target.selection_status == "skipped":
                counts["skipped"] = counts.get("skipped", 0) + 1
                continue
            state = run_states.get(target.id)
            if state:
                effective_status = str(state.get("status") or "queued")
                if state.get("completed_at") is not None:
                    completed_times.append(state["completed_at"])
                if effective_status == "failed" and state.get("error"):
                    failure_codes.append(str(state["error"]))
            else:
                effective_status = str(target.dispatch_status or "pending")
            counts[effective_status] = counts.get(effective_status, 0) + 1
            if target.failure_code:
                failure_codes.append(str(target.failure_code))
        status = batch_status_projection(
            str(batch.dispatch_status or "pending"),
            counts,
            str(batch.report_status or "") if batch.report_status else None,
        )
        if status is None:
            return None
        if batch.report_completed_at is not None:
            completed_times.append(batch.report_completed_at)
        normalized_times = [
            dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
            for dt in completed_times
        ]
        finished_at = (
            max(normalized_times)
            if normalized_times
            else (batch.dispatch_completed_at or batch.updated_at)
        )
        result = {
            "found": True,
            "status": status,
            "origin_ref": batch_id,
            "summary": {
                "dispatch_status": str(batch.dispatch_status or "pending"),
                "report_status": str(batch.report_status or "") if batch.report_status else None,
                "target_count": int(batch.target_count or 0),
                "launched_count": int(batch.launched_count or 0),
                "skipped_count": int(batch.skipped_count or 0),
                "device_counts": counts,
            },
            "started_at": batch.created_at,
            "finished_at": finished_at,
            "error": None
            if status == "success"
            else f"失败 · {counts.get('failed', 0)} 台设备未通过"
            if counts.get("failed")
            else f"已停止 · {counts.get('cancelled', 0)} 台设备被手动停止"
            if counts.get("cancelled")
            else "巡检批次报告生成失败（设备采集全部成功）"
            if batch.report_status == "failed"
            else f"批次终态 {batch.dispatch_status}",
        }
        reason_code = _failure_reason_code(
            str(batch.dispatch_error) if batch.dispatch_error else None,
            failure_codes,
            status,
        )
        if (
            reason_code is None
            and status == "failed"
            and str(batch.report_status or "") == "failed"
            and not counts.get("failed")
        ):
            # 设备全成功但报告物化失败：无设备归因可提取，单列报告失败类目
            reason_code = "report_failure"
        if reason_code:
            result["reason_code"] = reason_code
        return result
