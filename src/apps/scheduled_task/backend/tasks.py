"""Beat 周期任务：到期派发与执行状态同步。"""

from typing import Any

from src.core.celery_tasks.celery_app import celery
from src.core.logging import get_logger

log = get_logger(__name__)


@celery.task(name="app.scheduled_task.dispatch_due")
def dispatch_due_task() -> dict[str, Any]:
    from .service import dispatch_due

    try:
        result = dispatch_due()
    except Exception:
        log.exception("scheduled_task dispatch_due failed")
        return {"success": False, "fired": 0}
    if result.get("fired"):
        log.info("scheduled_task dispatched %s due task(s)", result["fired"])
    if result.get("skipped") or result.get("system_paused") or result.get("dispatch_errors"):
        log.info(
            "scheduled_task dispatch tick skipped=%s system_paused=%s dispatch_errors=%s",
            result.get("skipped"),
            result.get("system_paused"),
            result.get("dispatch_errors"),
        )
    return {"success": True, **result}


@celery.task(name="app.scheduled_task.sync_runs")
def sync_runs_task() -> dict[str, Any]:
    from .service import sync_runs

    try:
        result = sync_runs()
    except Exception:
        log.exception("scheduled_task sync_runs failed")
        return {"success": False, "updated": 0}
    if result.get("sync_errors"):
        log.info("scheduled_task sync tick had %s status_query error(s)", result["sync_errors"])
    return {"success": True, **result}
