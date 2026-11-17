"""定时任务应用 API：个人任务管理 + 平台日程聚合。"""

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from src.auth.models import CurrentUser
from src.platform.authorization.client import require_app

APP_ID = "scheduled-task"
app_user = require_app(APP_ID)

router = APIRouter(dependencies=[Depends(app_user)])

MAX_WINDOW_DAYS = 62


class TaskUpsert(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=256)
    schedule_kind: str = Field(pattern="^(daily|weekly|monthly|cron)$")
    time_of_day: str = Field(default="02:00", pattern=r"^\d{1,2}:\d{2}$")
    weekday: int | None = Field(default=None, ge=0, le=6)
    month_day: int | None = Field(default=None, ge=1, le=31)
    cron_expr: str | None = Field(default=None, max_length=64)
    action_id: str = Field(min_length=1, max_length=96)
    params: dict


@router.get("/actions")
def list_actions(user: CurrentUser = Depends(app_user)):
    """注册表中的全部可调度动作（前端「任务类型」下拉）。"""
    from .service import list_actions as actions

    return {"items": actions()}


@router.get("/overview")
def overview(user: CurrentUser = Depends(app_user)):
    from .service import calendar_today_count, list_tasks, run_status_counts

    tasks = list_tasks(user)
    counts = run_status_counts()
    last7 = [
        counts.get("success", 0),
        counts.get("failed", 0),
        counts.get("stopped", 0),
    ]
    total = sum(last7)
    return {
        "stats": {
            "enabled_count": sum(1 for t in tasks if t["enabled"]),
            "total_count": len(tasks),
            "today_planned": calendar_today_count(str(user.user_id)),
            "last7_total": total,
            "last7_success": counts.get("success", 0),
            "last7_failed": counts.get("failed", 0),
            "success_rate": round(counts.get("success", 0) / total * 100, 1) if total else None,
        },
        "tasks": tasks,
    }


@router.get("/tasks")
def list_my_tasks(user: CurrentUser = Depends(app_user)):
    return {"items": list_tasks(user)}


@router.post("/tasks")
def create_task(data: TaskUpsert, user: CurrentUser = Depends(app_user)):
    from .service import create_task as create

    return create(user, data.model_dump())


@router.get("/tasks/{task_id}")
def get_task(task_id: str, user: CurrentUser = Depends(app_user)):
    from .service import get_task as get

    return get(user, task_id)


@router.put("/tasks/{task_id}")
def update_task(task_id: str, data: TaskUpsert, user: CurrentUser = Depends(app_user)):
    from .service import update_task as update

    return update(user, task_id, data.model_dump())


@router.delete("/tasks/{task_id}")
def delete_task(task_id: str, user: CurrentUser = Depends(app_user)):
    from .service import delete_task as delete

    delete(user, task_id)
    return {"deleted": task_id}


@router.post("/tasks/{task_id}/pause")
def pause_task(task_id: str, user: CurrentUser = Depends(app_user)):
    from .service import pause_task as pause

    return pause(user, task_id)


@router.post("/tasks/{task_id}/resume")
def resume_task(task_id: str, user: CurrentUser = Depends(app_user)):
    from .service import resume_task as resume

    return resume(user, task_id)


@router.get("/tasks/{task_id}/runs")
def task_runs(
    task_id: str,
    limit: int = Query(default=50, ge=1, le=200),
    user: CurrentUser = Depends(app_user),
):
    from .service import task_runs as runs

    return {"items": runs(user, task_id, limit)}


@router.get("/runs")
def my_runs(
    limit: int = Query(default=50, ge=1, le=200),
    user: CurrentUser = Depends(app_user),
):
    from .service import list_runs

    return {"items": list_runs(user, limit)}


@router.get("/calendar")
def calendar(
    start: str | None = Query(default=None),
    end: str | None = Query(default=None),
    user: CurrentUser = Depends(app_user),
):
    """平台日程：窗口内所有用户的计划执行与历史执行。"""
    from .service import calendar_events

    def _parse(value: str | None, fallback: datetime) -> datetime:
        if not value:
            return fallback
        try:
            moment = datetime.fromisoformat(value)
        except ValueError as exc:
            raise HTTPException(400, "时间格式应为 ISO 8601") from exc
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        return moment.astimezone(timezone.utc)

    end_at = _parse(end, datetime.now(timezone.utc))
    start_at = _parse(start, end_at - timedelta(days=31))
    if start_at >= end_at:
        raise HTTPException(400, "时间窗口起止颠倒")
    if (end_at - start_at) > timedelta(days=MAX_WINDOW_DAYS):
        raise HTTPException(400, f"时间窗口最长 {MAX_WINDOW_DAYS} 天")
    return calendar_events(start_at, end_at)
