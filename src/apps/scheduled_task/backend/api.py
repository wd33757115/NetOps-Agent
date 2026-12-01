"""定时任务应用 API：任务定义 + 个人任务/调度计划管理 + 平台日程聚合 + 调度可观测。"""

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
    # 可靠性策略（可选）：取值校验在服务层（非法 400，含时区 zoneinfo 校验）
    misfire_policy: str | None = Field(default=None, max_length=16)
    concurrency_policy: str | None = Field(default=None, max_length=16)
    timezone: str | None = Field(default=None, max_length=64)


class SchedulePatch(BaseModel):
    """调度计划修改：v1 仅开放计划级启停与失补策略。"""

    enabled: bool | None = None
    misfire_policy: str | None = Field(default=None, max_length=16)


@router.get("/definitions")
def list_definitions(user: CurrentUser = Depends(app_user)):
    """任务定义：注册表动作 + 存量任务引用计数与版本失配状态。"""
    from .service import list_definitions as definitions

    return {"items": definitions()}


@router.get("/schedules")
def list_schedules(
    scope: str = Query(default="mine", pattern="^(mine|all)$"),
    user: CurrentUser = Depends(app_user),
):
    """调度计划视图（next_fire_at 升序）；scope=all 仅管理员。"""
    from .service import list_schedules as schedules

    return {"items": schedules(user, scope)}


@router.patch("/schedules/{schedule_id}")
def update_schedule(schedule_id: str, data: SchedulePatch, user: CurrentUser = Depends(app_user)):
    """计划级修改（enabled 切换 / misfire_policy，改后重算 next_fire_at）。"""
    from .service import update_schedule as patch

    return patch(user, schedule_id, data.model_dump(exclude_none=True))


@router.post("/schedules/{schedule_id}/pause")
def pause_schedule(schedule_id: str, user: CurrentUser = Depends(app_user)):
    """计划级停用：禁用的计划不参与派发，作业状态不变。"""
    from .service import pause_schedule as pause

    return pause(user, schedule_id)


@router.post("/schedules/{schedule_id}/resume")
def resume_schedule(schedule_id: str, user: CurrentUser = Depends(app_user)):
    """计划级恢复：重新计算未来槽位。"""
    from .service import resume_schedule as resume

    return resume(user, schedule_id)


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


@router.get("/health")
def scheduler_health(user: CurrentUser = Depends(app_user)):
    """调度器心跳单行（无行返回空对象；stale 由前端按 updated_at 计算）。"""
    from .service import scheduler_health as health

    return health()


@router.get("/tasks")
def list_my_tasks(
    scope: str = Query(default="mine", pattern="^(mine|all)$"),
    user: CurrentUser = Depends(app_user),
):
    from .service import list_tasks

    return {"items": list_tasks(user, scope)}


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


@router.post("/tasks/{task_id}/trigger")
def trigger_task(task_id: str, user: CurrentUser = Depends(app_user)):
    """手动触发一次执行（绕开分钟级幂等，每次都真实执行）。"""
    from .service import trigger_task

    return trigger_task(user, task_id)


@router.get("/tasks/{task_id}/audit")
def task_audit(task_id: str, user: CurrentUser = Depends(app_user)):
    """任务操作审计（最近 50 条，倒序）。"""
    from .service import task_audit as audit

    return {"items": audit(user, task_id)}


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
    owner_id: str | None = Query(default=None),
    user: CurrentUser = Depends(app_user),
):
    """平台日程：窗口内所有用户的计划执行与历史执行；owner_id 可选，按属主过滤。"""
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
    return calendar_events(start_at, end_at, owner_id=owner_id)
