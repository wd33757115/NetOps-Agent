"""Close queued inspection work after all executing workers have released the App lock."""

from datetime import datetime, timezone

from sqlalchemy import or_

from src.infrastructure.db.models import (
    OfflinePatrolJobRecord,
    PatrolBatchDeviceRecord,
    PatrolBatchRecord,
    PatrolReportMaterializationRequestRecord,
    PatrolRun,
    WorkflowRun,
    WorkflowStepRecord,
)
from src.infrastructure.db.postgres import get_db_session

from .access import execution_lock
from .online_execution import EXECUTION_KEY, TERMINAL, execution_state

RETIRED = (
    "patrol-change-event",
    "patrol-attested-offline-current",
    "patrol-offline-current",
    "patrol-history-change-event",
)
ACTIVE = ("queued", "running", "previewing")
ACTIVE_BATCH_DISPATCH = ("pending", "dispatching", "awaiting_current_plan")
ACTIVE_TARGET_DISPATCH = ("pending", "dispatching", "dispatched", "awaiting_current_plan")
ACTIVE_REPORT_STATUSES = ("queued", "generating")


def _active_batch_query(db):
    active_target_exists = (
        db.query(PatrolBatchDeviceRecord.id)
        .filter(
            PatrolBatchDeviceRecord.patrol_batch_id == PatrolBatchRecord.patrol_batch_id,
            PatrolBatchDeviceRecord.dispatch_status.in_(ACTIVE_TARGET_DISPATCH),
        )
        .exists()
    )
    return db.query(PatrolBatchRecord).filter(
        or_(
            PatrolBatchRecord.dispatch_status.in_(ACTIVE_BATCH_DISPATCH),
            PatrolBatchRecord.report_status.in_(ACTIVE_REPORT_STATUSES),
            active_target_exists,
        )
    )


def drain():
    with execution_lock(exclusive=True):
        with get_db_session() as db:
            now = datetime.now(timezone.utc)
            for job in (
                db.query(OfflinePatrolJobRecord)
                .filter(
                    OfflinePatrolJobRecord.purpose == "offline_patrol",
                    OfflinePatrolJobRecord.status.in_(ACTIVE),
                )
                .with_for_update()
                .all()
            ):
                job.status, job.error_message = (
                    "failed",
                    "巡检应用已停用，已保留证据，请检查后重新提交",
                )
                job.updated_at = job.completed_at = now
            for batch in _active_batch_query(db).with_for_update().all():
                if (batch.selector_json or {}).get("rollout_stage_execution_id"):
                    continue
                targets = (
                    db.query(PatrolBatchDeviceRecord)
                    .filter(
                        PatrolBatchDeviceRecord.patrol_batch_id == batch.patrol_batch_id,
                        PatrolBatchDeviceRecord.dispatch_status.in_(ACTIVE_TARGET_DISPATCH),
                    )
                    .with_for_update()
                    .all()
                )
                unfinished = batch.dispatch_status in ACTIVE_BATCH_DISPATCH
                for target in targets:
                    run = (
                        db.get(PatrolRun, "patrol-" + target.celery_task_id)
                        if target.celery_task_id
                        else None
                    )
                    state = execution_state(run)
                    active = (state and state.get("status") not in TERMINAL) or (
                        not state
                        and not target.workflow_run_id
                        and target.dispatch_status in ACTIVE_TARGET_DISPATCH
                    )
                    if active:
                        unfinished = True
                        target.dispatch_status, target.error_message = "cancelled", "巡检应用已停用"
                        if run and state:
                            run.metadata_json = {
                                **run.metadata_json,
                                EXECUTION_KEY: {
                                    **state,
                                    "status": "cancelled",
                                    "error": "巡检应用已停用",
                                    "completed_at": now.isoformat(),
                                },
                            }
                            run.owner_token = None
                if unfinished:
                    batch.dispatch_status = "cancelled"
                if batch.report_status in ACTIVE_REPORT_STATUSES:
                    batch.report_status = "failed"
                    db.query(PatrolReportMaterializationRequestRecord).filter(
                        PatrolReportMaterializationRequestRecord.patrol_batch_id
                        == batch.patrol_batch_id,
                        PatrolReportMaterializationRequestRecord.status.in_(ACTIVE_REPORT_STATUSES),
                    ).update(
                        {
                            "status": "failed",
                            "error": "巡检应用已停用",
                            "completed_at": now,
                        },
                        synchronize_session=False,
                    )
            for run in (
                db.query(WorkflowRun)
                .filter(WorkflowRun.template_name.in_(RETIRED), WorkflowRun.status.notin_(TERMINAL))
                .with_for_update()
                .all()
            ):
                run.status, run.error_message = "cancelled", "巡检已迁移到固定任务"
                db.query(WorkflowStepRecord).filter(
                    WorkflowStepRecord.run_id == run.id, WorkflowStepRecord.status.notin_(TERMINAL)
                ).update({"status": "cancelled"})


def pending():
    with get_db_session() as db:
        count = (
            db.query(OfflinePatrolJobRecord)
            .filter(
                OfflinePatrolJobRecord.purpose == "offline_patrol",
                OfflinePatrolJobRecord.status.in_(ACTIVE),
            )
            .count()
        )
        count += (
            db.query(WorkflowRun)
            .filter(WorkflowRun.template_name.in_(RETIRED), WorkflowRun.status.notin_(TERMINAL))
            .count()
        )
        count += (
            db.query(PatrolReportMaterializationRequestRecord)
            .filter(PatrolReportMaterializationRequestRecord.status.in_(ACTIVE_REPORT_STATUSES))
            .count()
        )
        for batch in _active_batch_query(db).all():
            if (batch.selector_json or {}).get("rollout_stage_execution_id"):
                continue
            if batch.dispatch_status in ACTIVE_BATCH_DISPATCH or (
                batch.report_status in ACTIVE_REPORT_STATUSES
            ):
                count += 1
            for target in (
                db.query(PatrolBatchDeviceRecord)
                .filter(
                    PatrolBatchDeviceRecord.patrol_batch_id == batch.patrol_batch_id,
                    PatrolBatchDeviceRecord.dispatch_status.in_(ACTIVE_TARGET_DISPATCH),
                )
                .all()
            ):
                run = (
                    db.get(PatrolRun, "patrol-" + target.celery_task_id)
                    if target.celery_task_id
                    else None
                )
                state = execution_state(run)
                if (state and state.get("status") not in TERMINAL) or (
                    not state
                    and not target.workflow_run_id
                    and target.dispatch_status in ACTIVE_TARGET_DISPATCH
                ):
                    count += 1
        return count
