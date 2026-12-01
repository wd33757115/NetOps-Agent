"""定时任务业务逻辑：任务 CRUD、调度计划 CRUD、到期派发、执行投影结算、日程聚合。

调度器只懂三件事：时间（cron，按计划时区解释）、动作（kernel 注册表里的
scheduled_actions）、通用终态（success/failed/stopped）。任何业务语义
——参数结构、范围摘要、批次状态映射——全部归属动作属主应用。

0004 起「调度计划」是独立实体（job_schedules，与作业 1:N，v1 每作业恰
好一条主计划）：任务定义（作业）持有动作/参数/归属/并发策略，计划持有
时间参数/misfire 策略/计划级启停/触发投影。

可靠性契约：
- 派发扫描扫 job_schedules（计划 enabled + 作业 enabled + 未删除 + 到期），
  资格状态机（逐计划，顺序严格执行）：动作存在 → 版本匹配 → owner 准入
  （authorize_worker，401/403 暂停、503/网络异常跳过本轮）→ 并发策略
  （作业级 forbid：该作业最新 run 仍 dispatched 则本次记 skipped）→
  misfire 策略（计划级：skip / fire_once / catch_up 上限 10 / latest_only）
  → 乐观占位计划的 next_fire_at → send_task 即发即忘（禁止同步等待）。
- 资格失败（动作下线/版本失配/owner 失效）暂停的是「作业」：enabled=False/
  paused_reason/paused_at 写 tasks 表；misfire/并发跳过不影响作业。
- 结算三态：status_query 返回 None=批次存在仍在运行（等待）；
  {"found": False}=批次缺失（超过 10 分钟判 failed）；终态 dict=结算。
  结算 failed 累计 consecutive_failures、success 归零（仅计数，不做
  业务失败自动暂停）。
- 部署窗口纪律：dispatch/sync/lifecycle 全部显式列查询（代码新、库旧也稳定）。
"""

import socket
import uuid
from datetime import datetime, timedelta, timezone
from multiprocessing import current_process
from zoneinfo import ZoneInfo

import httpx
from fastapi import HTTPException
from sqlalchemy import func, select, update

from src.core.logging import get_logger
from src.platform.authorization.client import authorize_worker
from src.platform.clock import BEIJING
from src.platform.kernel.registry import load_symbol, scheduled_actions

from .cronutil import (
    OCCURRENCE_GUARD,
    CronError,
    build_cron,
    describe,
    last_before,
    next_after,
    occurrences_between,
    validate_time_of_day,
)
from .models import JobAuditLog, JobSchedule, Run, SchedulerHealth, Task, now
from .repository import latest_run, latest_runs, owned_task, sessions

APP_ID = "scheduled-task"
RUN_STATUSES = ("dispatched", "success", "failed", "stopped")
MISFIRE_POLICIES = ("skip", "fire_once", "catch_up", "latest_only")
CONCURRENCY_POLICIES = ("forbid", "allow")
GRACE = timedelta(minutes=2)  # 宽限期内的错过槽位照常执行
CATCH_UP_LIMIT = 10  # catch_up 单轮最多补发的错过槽位数
MISSING_BATCH_TIMEOUT = timedelta(minutes=10)  # 批次缺失超时判 failed
HEARTBEAT_ID = "heartbeat"
MAIN_SCHEDULE_NAME = "主计划"  # 每作业恰好一条主计划（结构支持 1:N）

log = get_logger(__name__)


# ---------- 时间与时区工具 ----------


def _aware(moment: datetime) -> datetime:
    """存储约定为 UTC；SQLite 读回 naive 时按 UTC 解释（Postgres timestamptz 无此问题）。"""
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _aware_value(value: datetime | None) -> datetime | None:
    return _aware(value) if value is not None else None


def _task_zone(name) -> ZoneInfo:
    """计划时区；库里出现非法值时回退北京（平台约定），不让派发停摆。"""
    try:
        return ZoneInfo(str(name)) if name else BEIJING
    except Exception:
        return BEIJING


def _zone_naive(moment_utc: datetime, tz) -> datetime:
    """UTC 时刻 → 该时区墙上时间（naive），供 cron 展开。"""
    return _aware(moment_utc).astimezone(tz).replace(tzinfo=None)


def _from_zone(naive_wall: datetime, tz) -> datetime:
    """该时区墙上时间（naive）→ UTC 时刻。"""
    return naive_wall.replace(tzinfo=tz).astimezone(timezone.utc)


def _next_fire_tz(cron_effective: str, after_utc: datetime | None = None, tz=None) -> datetime:
    return _from_zone(
        next_after(cron_effective, _zone_naive(after_utc or now(), tz or BEIJING), tz or BEIJING),
        tz or BEIJING,
    )


# ---------- 注册表 ----------


def _registry() -> dict[str, dict]:
    return {action["full_id"]: action for action in scheduled_actions()}


def _action(action_id: str) -> dict:
    action = _registry().get(str(action_id or ""))
    if action is None:
        raise HTTPException(400, f"未知的定时动作：{action_id}（动作由各应用在 manifest 中注册）")
    return action


def _action_version(action: dict) -> str:
    return str(action.get("version") or "1")


# ---------- 字段校验（作业字段 / 计划字段） ----------


def _validate_frequency(data: dict) -> dict:
    kind = str(data.get("schedule_kind") or "").strip()
    if kind not in {"daily", "weekly", "monthly", "cron"}:
        raise HTTPException(400, "不支持的执行频率类型")
    try:
        # 自定义 cron 不需要 HH:MM；缺省补 "00:00" 以满足存储约定
        time_of_day = validate_time_of_day(str(data.get("time_of_day") or "00:00"))
        cron_effective = build_cron(
            kind,
            time_of_day=time_of_day,
            weekday=data.get("weekday"),
            month_day=data.get("month_day"),
            cron_expr=data.get("cron_expr"),
        )
    except CronError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {
        "schedule_kind": kind,
        "time_of_day": time_of_day,
        "weekday": data.get("weekday"),
        "month_day": data.get("month_day"),
        "cron_expr": data.get("cron_expr"),
        "cron_effective": cron_effective,
        "frequency_label": describe(
            kind,
            time_of_day=time_of_day,
            weekday=data.get("weekday"),
            month_day=data.get("month_day"),
            cron_expr=data.get("cron_expr"),
        ),
    }


def _validate_params(action: dict, params) -> dict:
    """参数校验委托属主动作的 params_model；摘要委托 describe。

    调度器不解释参数内容——参数是否合法、范围是否存在，由属主应用裁决。
    """
    if not isinstance(params, dict):
        raise HTTPException(400, "动作参数应为 JSON 对象")
    try:
        model = load_symbol(action["params_model"])
        validated = model.model_validate(params)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, f"动作参数非法：{exc}") from exc
    normalized = validated.model_dump(exclude={"request_id"})
    try:
        describe = load_symbol(action["describe"])
        scope_summary = str(describe(normalized))[:256]
    except Exception as exc:
        raise HTTPException(400, f"动作范围校验未通过：{exc}") from exc
    return normalized, scope_summary


def _job_fields(user, data: dict, *, include_owner: bool = True) -> dict:
    """作业（任务定义）字段：动作、参数、归属与作业级并发策略。"""
    name = str(data.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "请填写任务名称")
    if len(name) > 128:
        raise HTTPException(400, "任务名称过长")
    action = _action(data.get("action_id"))
    params, scope_summary = _validate_params(action, data.get("params"))
    concurrency = str(data.get("concurrency_policy") or "forbid").strip()
    if concurrency not in CONCURRENCY_POLICIES:
        raise HTTPException(400, "concurrency_policy 仅支持 forbid / allow")
    description_text = str(data.get("description") or "").strip()
    fields = {
        "name": name,
        "description": description_text[:256] or None,
        "action_id": action["full_id"],
        "action_version": _action_version(action),
        "params": params,
        "scope_summary": scope_summary,
        "concurrency_policy": concurrency,
    }
    if include_owner:
        fields["owner_id"] = str(user.user_id)
        fields["owner_name"] = str(user.username or "")
    return fields


def _schedule_fields(data: dict) -> dict:
    """调度计划字段：频率、失补策略与计划时区（0004 起归属 job_schedules）。"""
    misfire = str(data.get("misfire_policy") or "fire_once").strip()
    if misfire not in MISFIRE_POLICIES:
        raise HTTPException(400, "misfire_policy 仅支持 skip / fire_once / catch_up / latest_only")
    zone_name = str(data.get("timezone") or "Asia/Shanghai").strip()
    try:
        ZoneInfo(zone_name)
    except Exception as exc:
        raise HTTPException(400, f"时区非法：{zone_name}") from exc
    return {**_validate_frequency(data), "misfire_policy": misfire, "timezone": zone_name}


# ---------- 审计 ----------


def _audit(
    session, *, actor, action: str, task_id: str | None = None, detail: dict | None = None
) -> None:
    """一次任务/计划写操作一行审计；actor 为发起用户（系统暂停为任务属主）。"""
    session.add(
        JobAuditLog(
            id=uuid.uuid4().hex,
            actor_id=str(getattr(actor, "user_id", "") or ""),
            actor_name=str(getattr(actor, "username", "") or ""),
            action=str(action),
            task_id=task_id,
            detail=detail,
            created_at=now(),
        )
    )


def _system_pause(
    session,
    *,
    schedule_id: str,
    job_id: str,
    owner_id: str,
    owner_name: str,
    planned: datetime,
    reason: str,
) -> bool:
    """系统自动暂停（作业级）：job enabled=False + paused_reason；审计。

    双重乐观守卫：计划槽位未被并发 tick 认领（next_fire_at == 计划槽位）
    且作业尚未被暂停（enabled==True）时才落账，避免重复暂停与重复审计行。
    计划的 next_fire_at 保留不动——扫描被作业级 enabled 门控。
    """
    slot_claimed = bool(
        session.execute(
            update(JobSchedule)
            .where(JobSchedule.id == schedule_id, JobSchedule.next_fire_at == planned)
            .values(updated_at=now())
        ).rowcount
    )
    job_claimed = bool(
        session.execute(
            update(Task)
            .where(Task.id == job_id, Task.enabled.is_(True))
            .values(
                enabled=False,
                paused_reason=str(reason)[:256],
                paused_at=now(),
                updated_at=now(),
            )
        ).rowcount
    )
    if slot_claimed and job_claimed:
        session.add(
            JobAuditLog(
                id=uuid.uuid4().hex,
                actor_id=str(owner_id),
                actor_name=str(owner_name or ""),
                action="system_pause",
                task_id=job_id,
                detail={"reason": str(reason)[:256]},
                created_at=now(),
            )
        )
    return slot_claimed and job_claimed


# ---------- 任务（作业）CRUD ----------


def create_task(user, data: dict) -> dict:
    """创建作业并内联一条主计划（v1 不开放多计划创建）。"""
    job_fields = _job_fields(user, data)
    schedule_fields = _schedule_fields(data)
    with sessions() as session:
        task = Task(
            id=uuid.uuid4().hex,
            enabled=True,
            created_at=now(),
            updated_at=now(),
            **job_fields,
        )
        session.add(task)
        session.flush()
        schedule = JobSchedule(
            id=uuid.uuid4().hex,
            job_id=task.id,
            name=MAIN_SCHEDULE_NAME,
            enabled=True,
            next_fire_at=_next_fire_tz(
                schedule_fields["cron_effective"], None, _task_zone(schedule_fields["timezone"])
            ),
            created_at=now(),
            updated_at=now(),
            **schedule_fields,
        )
        session.add(schedule)
        session.flush()
        _audit(
            session,
            actor=user,
            action="create",
            task_id=task.id,
            detail={
                "name": task.name,
                "action_id": task.action_id,
                "cron_effective": schedule.cron_effective,
                "timezone": schedule.timezone,
            },
        )
        snapshot = _job_snapshot(task)
        schedules = [
            _schedule_snapshot(
                schedule,
                job_name=task.name,
                owner_id=task.owner_id,
                owner_name=task.owner_name,
            )
        ]
    return {**_serialize_job(snapshot), "schedules": [_serialize_schedule(s) for s in schedules]}


def update_task(user, task_id: str, data: dict) -> dict:
    """编辑作业定义与主计划；重新保存即视为重新确认任务定义：清除系统
    暂停原因，系统自动暂停（版本失配/动作下线/身份失效）的任务恢复调度。"""
    job_fields = _job_fields(user, data, include_owner=False)
    schedule_fields = _schedule_fields(data)
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        system_paused = task.paused_reason is not None
        for key, value in job_fields.items():
            setattr(task, key, value)
        task.paused_reason = None
        if system_paused:
            task.enabled = True
            task.paused_at = None
        schedule = _main_schedule(session, task.id)
        for key, value in schedule_fields.items():
            setattr(schedule, key, value)
        schedule.next_fire_at = (
            _next_fire_tz(schedule.cron_effective, None, _task_zone(schedule.timezone))
            if task.enabled and schedule.enabled
            else None
        )
        schedule.updated_at = now()
        task.updated_at = now()
        _audit(
            session,
            actor=user,
            action="update",
            task_id=task.id,
            detail={
                "name": task.name,
                "action_id": task.action_id,
                "action_version": task.action_version,
            },
        )
        session.flush()
        snapshot = _job_snapshot(task)
        schedules = [
            _schedule_snapshot(
                schedule,
                job_name=task.name,
                owner_id=task.owner_id,
                owner_name=task.owner_name,
            )
        ]
    return {**_serialize_job(snapshot), "schedules": [_serialize_schedule(s) for s in schedules]}


def delete_task(user, task_id: str) -> None:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        task.deleted_at = now()
        task.enabled = False
        schedule = _main_schedule(session, task.id)
        schedule.next_fire_at = None
        schedule.updated_at = now()
        task.updated_at = now()
        _audit(session, actor=user, action="delete", task_id=task.id, detail={"name": task.name})


def pause_task(user, task_id: str) -> dict:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        if not task.enabled:
            raise HTTPException(409, "任务已处于暂停状态")
        task.enabled = False
        task.paused_at = now()
        task.paused_reason = None  # 手动暂停：非系统原因
        schedule = _main_schedule(session, task.id)
        schedule.next_fire_at = None
        schedule.updated_at = now()
        task.updated_at = now()
        _audit(session, actor=user, action="pause", task_id=task.id, detail={"name": task.name})
        snapshot = _job_snapshot(task)
        schedules = [
            _schedule_snapshot(
                schedule,
                job_name=task.name,
                owner_id=task.owner_id,
                owner_name=task.owner_name,
            )
        ]
    return {**_serialize_job(snapshot), "schedules": [_serialize_schedule(s) for s in schedules]}


def resume_task(user, task_id: str) -> dict:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        if task.enabled:
            raise HTTPException(409, "任务已在启用状态")
        task.enabled = True
        task.paused_at = None
        task.paused_reason = None
        schedule = _main_schedule(session, task.id)
        schedule.next_fire_at = (
            _next_fire_tz(schedule.cron_effective, None, _task_zone(schedule.timezone))
            if schedule.enabled
            else None
        )
        schedule.updated_at = now()
        task.updated_at = now()
        _audit(session, actor=user, action="resume", task_id=task.id, detail={"name": task.name})
        snapshot = _job_snapshot(task)
        schedules = [
            _schedule_snapshot(
                schedule,
                job_name=task.name,
                owner_id=task.owner_id,
                owner_name=task.owner_name,
            )
        ]
    return {**_serialize_job(snapshot), "schedules": [_serialize_schedule(s) for s in schedules]}


def _main_schedule(session, job_id: str) -> JobSchedule:
    """作业的主计划（最早创建的一条）；每作业至少一条，缺失即数据异常。"""
    row = session.scalars(
        select(JobSchedule)
        .where(JobSchedule.job_id == job_id)
        .order_by(JobSchedule.created_at.asc(), JobSchedule.id.asc())
        .limit(1)
    ).first()
    if row is None:
        raise HTTPException(404, "调度计划不存在")
    return row


def _job_schedules(session, job_id: str) -> list[JobSchedule]:
    return list(
        session.scalars(
            select(JobSchedule)
            .where(JobSchedule.job_id == job_id)
            .order_by(JobSchedule.created_at.asc(), JobSchedule.id.asc())
        ).all()
    )


def _job_payload(session, task) -> dict:
    """作业 + 全部调度计划快照（v1 恰好一条主计划）。"""
    schedules = [
        _schedule_snapshot(
            schedule,
            job_name=task.name,
            owner_id=task.owner_id,
            owner_name=task.owner_name,
        )
        for schedule in _job_schedules(session, task.id)
    ]
    return {
        **_serialize_job(_job_snapshot(task)),
        "schedules": [_serialize_schedule(s) for s in schedules],
    }


# ---------- 序列化 ----------


def _job_snapshot(row) -> dict:
    return {
        "id": row.id,
        "owner_id": row.owner_id,
        "owner_name": row.owner_name,
        "name": row.name,
        "description": row.description,
        "action_id": row.action_id,
        "action_version": row.action_version,
        "params": dict(row.params or {}),
        "scope_summary": row.scope_summary,
        "concurrency_policy": row.concurrency_policy,
        "enabled": bool(row.enabled),
        "paused_at": row.paused_at,
        "paused_reason": row.paused_reason,
        "consecutive_failures": int(row.consecutive_failures or 0),
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }


def _serialize_job(snapshot: dict) -> dict:
    """作业序列化：不再含调度字段（0004 拆分，调度见 schedules 列表）。"""
    return {
        "id": snapshot["id"],
        "name": snapshot["name"],
        "description": snapshot["description"],
        "owner_id": snapshot["owner_id"],
        "owner_name": snapshot["owner_name"],
        "action_id": snapshot["action_id"],
        "action_version": snapshot["action_version"],
        "params": snapshot["params"],
        "scope_summary": snapshot["scope_summary"],
        "concurrency_policy": snapshot["concurrency_policy"],
        "enabled": snapshot["enabled"],
        "paused_at": _iso(snapshot["paused_at"]),
        "paused_reason": snapshot["paused_reason"],
        "consecutive_failures": snapshot["consecutive_failures"],
        "created_at": _iso(snapshot["created_at"]),
        "updated_at": _iso(snapshot["updated_at"]),
        "last_run": None,
    }


def _schedule_snapshot(
    row,
    job_name: str | None = None,
    owner_id: str | None = None,
    owner_name: str | None = None,
    concurrency_policy: str | None = None,
    consecutive_failures: int = 0,
) -> dict:
    return {
        "id": row.id,
        "job_id": row.job_id,
        "name": row.name,
        "schedule_kind": row.schedule_kind,
        "time_of_day": row.time_of_day,
        "weekday": row.weekday,
        "month_day": row.month_day,
        "cron_expr": row.cron_expr,
        "cron_effective": row.cron_effective,
        "frequency_label": row.frequency_label,
        "misfire_policy": row.misfire_policy,
        "timezone": row.timezone,
        "enabled": bool(row.enabled),
        "next_fire_at": row.next_fire_at,
        "last_fired_at": row.last_fired_at,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "job_name": job_name,
        "owner_id": owner_id,
        "owner_name": owner_name,
        "concurrency_policy": concurrency_policy,
        "consecutive_failures": int(consecutive_failures or 0),
    }


def _serialize_schedule(snapshot: dict) -> dict:
    return {
        "id": snapshot["id"],
        "job_id": snapshot["job_id"],
        "job_name": snapshot.get("job_name"),
        "name": snapshot["name"],
        "schedule_kind": snapshot["schedule_kind"],
        "time_of_day": snapshot["time_of_day"],
        "weekday": snapshot["weekday"],
        "month_day": snapshot["month_day"],
        "cron_expr": snapshot["cron_expr"],
        "cron_effective": snapshot["cron_effective"],
        "frequency_label": snapshot["frequency_label"],
        "misfire_policy": snapshot["misfire_policy"],
        "timezone": snapshot["timezone"],
        "enabled": snapshot["enabled"],
        "next_fire_at": _iso(snapshot["next_fire_at"]),
        "last_fired_at": _iso(snapshot["last_fired_at"]),
        "created_at": _iso(snapshot["created_at"]),
        "updated_at": _iso(snapshot["updated_at"]),
        "owner_id": snapshot.get("owner_id"),
        "owner_name": snapshot.get("owner_name"),
        "concurrency_policy": snapshot.get("concurrency_policy"),
        "consecutive_failures": int(snapshot.get("consecutive_failures") or 0),
    }


def _iso(moment: datetime | None) -> str | None:
    from src.platform.clock import beijing

    return beijing(moment) if moment else None


def _is_admin(user) -> bool:
    return str(getattr(user, "role", "") or "").lower() == "admin"


def get_task(user, task_id: str) -> dict:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        run = latest_run(session, task_id)
        run_snapshot = _run_snapshot(run) if run else None
        payload = _job_payload(session, task)
    payload["last_run"] = run_snapshot
    return payload


_TASK_LIST_COLUMNS = (
    Task.id,
    Task.owner_id,
    Task.owner_name,
    Task.name,
    Task.description,
    Task.action_id,
    Task.action_version,
    Task.params,
    Task.scope_summary,
    Task.concurrency_policy,
    Task.enabled,
    Task.paused_at,
    Task.paused_reason,
    Task.consecutive_failures,
    Task.created_at,
    Task.updated_at,
)

_SCHEDULE_COLUMNS = (
    JobSchedule.id,
    JobSchedule.job_id,
    JobSchedule.name,
    JobSchedule.schedule_kind,
    JobSchedule.time_of_day,
    JobSchedule.weekday,
    JobSchedule.month_day,
    JobSchedule.cron_expr,
    JobSchedule.cron_effective,
    JobSchedule.frequency_label,
    JobSchedule.misfire_policy,
    JobSchedule.timezone,
    JobSchedule.enabled,
    JobSchedule.next_fire_at,
    JobSchedule.last_fired_at,
    JobSchedule.created_at,
    JobSchedule.updated_at,
)

_RUN_COLUMNS = (
    Run.id,
    Run.task_id,
    Run.schedule_id,
    Run.owner_id,
    Run.owner_name,
    Run.task_name,
    Run.action_id,
    Run.planned_at,
    Run.status,
    Run.trigger_type,
    Run.origin_ref,
    Run.started_at,
    Run.finished_at,
    Run.duration_ms,
    Run.summary,
    Run.error,
)


def list_tasks(user, scope: str = "mine") -> list[dict]:
    """任务列表（含各自主计划快照）；scope=all 仅管理员可用。"""
    if scope == "all" and not _is_admin(user):
        raise HTTPException(403, "仅管理员可查看全部任务")
    with sessions() as session:
        rows = session.execute(
            select(*_TASK_LIST_COLUMNS)
            .where(Task.deleted_at.is_(None))
            .order_by(Task.created_at.desc())
        ).all()
        tasks = [row for row in rows if scope == "all" or row.owner_id == str(user.user_id)]
        job_ids = [task.id for task in tasks]
        schedules: dict[str, list] = {}
        for row in session.execute(
            select(*_SCHEDULE_COLUMNS)
            .where(JobSchedule.job_id.in_(job_ids or [""]))
            .order_by(JobSchedule.created_at.asc(), JobSchedule.id.asc())
        ).all():
            schedules.setdefault(row.job_id, []).append(row)
        # 每个任务只取最新一条执行投影；一次窗口查询取回，任务历史不在此整表加载。
        last_runs = {
            task_id: _run_snapshot(run)
            for task_id, run in latest_runs(session, [task.id for task in tasks]).items()
        }
    serialized = []
    for row in tasks:
        item = _serialize_job(_job_snapshot(row))
        item["schedules"] = [
            _serialize_schedule(
                _schedule_snapshot(
                    schedule,
                    job_name=row.name,
                    owner_id=row.owner_id,
                    owner_name=row.owner_name,
                )
            )
            for schedule in schedules.get(row.id, [])
        ]
        item["last_run"] = last_runs.get(row.id)
        serialized.append(item)
    return serialized


def task_runs(user, task_id: str, limit: int = 50) -> list[dict]:
    with sessions() as session:
        owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        rows = session.execute(
            select(*_RUN_COLUMNS)
            .where(Run.task_id == task_id)
            .order_by(Run.planned_at.desc())
            .limit(max(1, min(int(limit), 200)))
        ).all()
        snapshots = [_run_snapshot(run) for run in rows]
    return snapshots


def list_runs(user, limit: int = 50) -> list[dict]:
    """我的全部执行投影（执行历史页）。"""
    with sessions() as session:
        rows = session.execute(
            select(*_RUN_COLUMNS)
            .where(Run.owner_id == str(user.user_id))
            .order_by(Run.planned_at.desc())
            .limit(max(1, min(int(limit), 200)))
        ).all()
        snapshots = [_run_snapshot(run) for run in rows]
    return snapshots


def list_actions() -> list[dict]:
    """注册表中的全部可调度动作（前端「任务类型」下拉的数据源）。"""
    return [
        {
            "full_id": action["full_id"],
            "app_id": action["app_id"],
            "name": action["name"],
            "description": action["description"],
            "version": _action_version(action),
        }
        for action in scheduled_actions()
    ]


def _action_input_schema(action: dict) -> dict | None:
    """params_model 的 JSON Schema（任务定义展开详情展示用）；加载失败不阻塞列表。"""
    params_model = action.get("params_model")
    if not params_model:
        return None
    try:
        return load_symbol(params_model).model_json_schema()
    except Exception:
        return None


def list_definitions() -> list[dict]:
    """任务定义 API：kernel 注册表动作 + 存量任务引用计数与版本失配状态。

    只查注册表与本应用 tasks 表（action_id/action_version 显式列聚合），
    不查 schema 之外的任何业务。
    """
    with sessions() as session:
        counts = session.execute(
            select(Task.action_id, func.count())
            .where(Task.deleted_at.is_(None))
            .group_by(Task.action_id)
        ).all()
        version_rows = session.execute(
            select(Task.action_id, Task.action_version).where(Task.deleted_at.is_(None))
        ).all()
    reference_counts = {action_id: int(total) for action_id, total in counts}
    versions_in_use: dict[str, set[str]] = {}
    for action_id, version in version_rows:
        versions_in_use.setdefault(str(action_id), set()).add(str(version or "1"))
    items = []
    for full_id, action in _registry().items():
        used = sorted(versions_in_use.get(full_id, set()))
        current = _action_version(action)
        items.append(
            {
                "full_id": full_id,
                "app_id": action["app_id"],
                "action_id": action.get("action_id") or full_id.split(".", 1)[-1],
                "name": action["name"],
                "description": action["description"],
                "version": current,
                "task": action["task"],
                "queue": action["queue"],
                "input_schema": _action_input_schema(action),
                "reference_count": reference_counts.get(full_id, 0),
                "versions_in_use": used,
                # 存量任务存在与当前契约版本不一致的 action_version → 需要重新保存迁移
                "version_mismatch": any(v != current for v in used),
            }
        )
    return items


def _run_snapshot(run) -> dict:
    return {
        "id": run.id,
        "task_id": run.task_id,
        "schedule_id": getattr(run, "schedule_id", None),
        "task_name": run.task_name,
        "owner_id": run.owner_id,
        "owner_name": run.owner_name,
        "action_id": run.action_id,
        "planned_at": _iso(run.planned_at),
        "status": run.status,
        "trigger_type": str(run.trigger_type or "schedule"),
        "origin_ref": run.origin_ref,
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "duration_ms": run.duration_ms,
        "summary": run.summary,
        "error": run.error,
    }


# ---------- 调度计划 CRUD ----------


def _owned_schedule(
    session, schedule_id: str, owner_id: str, *, admin: bool = False
) -> tuple[JobSchedule, Task]:
    row = session.execute(
        select(JobSchedule, Task).join(Task, JobSchedule.job_id == Task.id).where(
            JobSchedule.id == str(schedule_id)
        )
    ).first()
    if row is None or row[1].deleted_at is not None or (not admin and row[1].owner_id != str(owner_id)):
        raise HTTPException(404, "调度计划不存在")
    return row[0], row[1]


def list_schedules(user, scope: str = "mine") -> list[dict]:
    """调度计划视图（mine/all-admin）：next_fire_at 升序，无值的排最后。"""
    if scope == "all" and not _is_admin(user):
        raise HTTPException(403, "仅管理员可查看全部调度计划")
    with sessions() as session:
        rows = session.execute(
            select(
                *_SCHEDULE_COLUMNS,
                Task.name.label("job_name"),
                Task.owner_id,
                Task.owner_name,
                Task.concurrency_policy,
                Task.consecutive_failures,
            )
            .join(Task, JobSchedule.job_id == Task.id)
            .where(Task.deleted_at.is_(None))
        ).all()
    if scope != "all":
        rows = [row for row in rows if row.owner_id == str(user.user_id)]
    rows.sort(key=_schedule_sort_key)
    return [
        _serialize_schedule(
            _schedule_snapshot(
                row,
                job_name=row.job_name,
                owner_id=row.owner_id,
                owner_name=row.owner_name,
                concurrency_policy=row.concurrency_policy,
                consecutive_failures=row.consecutive_failures,
            )
        )
        for row in rows
    ]


def _schedule_sort_key(row):
    moment = _aware_value(row.next_fire_at)
    created = _aware_value(row.created_at)
    return (moment is None, moment or created, created)


def update_schedule(user, schedule_id: str, data: dict) -> dict:
    """计划级修改：仅开放 enabled 切换与 misfire_policy 修改，改后重算
    next_fire_at（作业启用且计划启用时才有未来槽位）。"""
    with sessions() as session:
        schedule, job = _owned_schedule(session, schedule_id, user.user_id, admin=_is_admin(user))
        changes: dict = {}
        if data.get("enabled") is not None:
            enabled = bool(data["enabled"])
            if enabled != bool(schedule.enabled):
                schedule.enabled = enabled
                changes["enabled"] = enabled
        policy = data.get("misfire_policy")
        if policy is not None:
            policy = str(policy).strip()
            if policy not in MISFIRE_POLICIES:
                raise HTTPException(
                    400, "misfire_policy 仅支持 skip / fire_once / catch_up / latest_only"
                )
            if policy != schedule.misfire_policy:
                schedule.misfire_policy = policy
                changes["misfire_policy"] = policy
        if changes:
            schedule.next_fire_at = (
                _next_fire_tz(schedule.cron_effective, None, _task_zone(schedule.timezone))
                if schedule.enabled and job.enabled
                else None
            )
            schedule.updated_at = now()
            _audit(
                session,
                actor=user,
                action="schedule_update",
                task_id=job.id,
                detail={
                    "schedule_id": schedule.id,
                    "schedule_name": schedule.name,
                    **changes,
                },
            )
        snapshot = _schedule_snapshot(
            schedule,
            job_name=job.name,
            owner_id=job.owner_id,
            owner_name=job.owner_name,
            concurrency_policy=job.concurrency_policy,
            consecutive_failures=job.consecutive_failures,
        )
    return _serialize_schedule(snapshot)


def pause_schedule(user, schedule_id: str) -> dict:
    """计划级停用：禁用的计划不参与派发扫描；作业状态不变。"""
    with sessions() as session:
        schedule, job = _owned_schedule(session, schedule_id, user.user_id, admin=_is_admin(user))
        if not schedule.enabled:
            raise HTTPException(409, "调度计划已处于停用状态")
        schedule.enabled = False
        schedule.next_fire_at = None
        schedule.updated_at = now()
        _audit(
            session,
            actor=user,
            action="schedule_pause",
            task_id=job.id,
            detail={"schedule_id": schedule.id, "schedule_name": schedule.name},
        )
        snapshot = _schedule_snapshot(
            schedule,
            job_name=job.name,
            owner_id=job.owner_id,
            owner_name=job.owner_name,
            concurrency_policy=job.concurrency_policy,
            consecutive_failures=job.consecutive_failures,
        )
    return _serialize_schedule(snapshot)


def resume_schedule(user, schedule_id: str) -> dict:
    """计划级恢复：重新计算未来槽位（作业暂停时槽位留空，作业恢复再算）。"""
    with sessions() as session:
        schedule, job = _owned_schedule(session, schedule_id, user.user_id, admin=_is_admin(user))
        if schedule.enabled:
            raise HTTPException(409, "调度计划已在启用状态")
        schedule.enabled = True
        schedule.next_fire_at = (
            _next_fire_tz(schedule.cron_effective, None, _task_zone(schedule.timezone))
            if job.enabled
            else None
        )
        schedule.updated_at = now()
        _audit(
            session,
            actor=user,
            action="schedule_resume",
            task_id=job.id,
            detail={"schedule_id": schedule.id, "schedule_name": schedule.name},
        )
        snapshot = _schedule_snapshot(
            schedule,
            job_name=job.name,
            owner_id=job.owner_id,
            owner_name=job.owner_name,
            concurrency_policy=job.concurrency_policy,
            consecutive_failures=job.consecutive_failures,
        )
    return _serialize_schedule(snapshot)


# ---------- 手动触发 ----------


def trigger_task(user, task_id: str) -> dict:
    """手动触发一次执行：每次都是真实执行（随机 m-stamp 绕开分钟级幂等）。

    并发 forbid 时若上次执行尚未完成则 409；投影与审计同事务落账。
    """
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        if str(task.concurrency_policy or "forbid") == "forbid":
            # 存在性查询而非"最新一条 run 的状态"：skipped 投影（含并发跳过
            # 本身）会排在仍在执行的老 run 前面，按最新状态判断会放行真并发。
            unfinished = session.execute(
                select(Run.id)
                .where(Run.task_id == task_id, Run.status == "dispatched")
                .limit(1)
            ).first()
            if unfinished is not None:
                raise HTTPException(409, "上次执行尚未完成")
        action = _action(task.action_id)
        owner_id = str(task.owner_id)
        params = dict(task.params or {})
        run_id = uuid.uuid4().hex
        # 手动 stamp 用运行 id 派生（m + 随机 hex），sync 可从 run 行还原 origin
        stamp = f"m{run_id[:12]}"
        origin = {"scheduled_task_id": task.id, "planned_stamp": stamp}
        run = Run(
            id=run_id,
            task_id=task.id,
            schedule_id=None,  # manual 触发不属于任何计划
            owner_id=task.owner_id,
            owner_name=task.owner_name,
            task_name=task.name,
            action_id=task.action_id,
            planned_at=now(),
            status="dispatched",
            trigger_type="manual",
            created_at=now(),
            updated_at=now(),
        )
        session.add(run)
        session.flush()
        snapshot = _run_snapshot(run)
        _audit(
            session,
            actor=user,
            action="trigger",
            task_id=task.id,
            detail={"name": task.name, "planned_stamp": stamp},
        )
    _send(action, owner_id, params, origin)
    return snapshot


# ---------- 到期派发 ----------


def _origin(task_id: str, planned_utc: datetime, tz=None) -> dict:
    return {
        "scheduled_task_id": task_id,
        "planned_stamp": _zone_naive(planned_utc, tz or BEIJING).strftime("%Y%m%d%H%M"),
    }


def _same_slot(left: datetime, right: datetime) -> bool:
    """同一分钟槽位判定（槽位分钟对齐；相邻槽位不误判为重复）。"""
    return _aware(left).replace(second=0, microsecond=0) == _aware(right).replace(
        second=0, microsecond=0
    )


def _send(action: dict, owner_id: str, params: dict, origin: dict) -> None:
    """即发即忘投递：不同步等待结果。

    终态由 sync_runs 经属主 status_query 结算；投递异常仅告警——投影
    保留 dispatched，由「批次缺失超时」兜底（>10 分钟判 failed）。
    """
    from src.core.celery_tasks.celery_app import celery

    try:
        celery.send_task(
            action["task"],
            args=[owner_id, params, origin],
            queue=action["queue"],
        )
    except Exception as exc:
        log.warning(
            "scheduled action dispatch pending settle task=%s origin=%s: %s",
            origin.get("scheduled_task_id"),
            origin.get("planned_stamp"),
            _exc_message(exc),
        )


def _fire(item: dict) -> None:
    """投递动作到属主应用队列，并落一条 dispatched 执行投影（记 schedule_id）。"""
    planned_utc: datetime = item["planned_at"]
    origin = item["origin"]
    trigger_type = str(item.get("trigger_type") or "schedule")
    with sessions() as session:
        if trigger_type == "schedule":
            # 手动触发绕开分钟级幂等（每次都应真实执行）；schedule 按槽位去重。
            # 幂等只看 schedule 投影：manual run（任意时刻）不参与去重，
            # 否则用户手动触发会吞掉同分钟的定时槽位且 fired 计数虚报。
            recent = session.execute(
                select(Run.id, Run.planned_at).where(
                    Run.task_id == item["task_id"],
                    Run.trigger_type == "schedule",
                    Run.planned_at >= planned_utc - timedelta(minutes=5),
                    Run.planned_at <= planned_utc + timedelta(minutes=5),
                )
            ).all()
            for _run_id, row_planned in recent:
                if _same_slot(row_planned, planned_utc):
                    return  # 同一槽位已派发过，幂等跳过
        session.add(
            Run(
                id=uuid.uuid4().hex,
                task_id=item["task_id"],
                schedule_id=item.get("schedule_id"),
                owner_id=item["owner_id"],
                owner_name=item["owner_name"],
                task_name=item["task_name"],
                action_id=item["action"]["full_id"],
                planned_at=planned_utc,
                status="dispatched",
                trigger_type=trigger_type,
                created_at=now(),
                updated_at=now(),
            )
        )
    _send(item["action"], item["owner_id"], item["params"], origin)


def _record_skipped_run(session, row, planned: datetime) -> None:
    """并发 forbid 拦截（作业级）：本次槽位记 skipped 执行投影。"""
    session.add(
        Run(
            id=uuid.uuid4().hex,
            task_id=row.job_id,
            schedule_id=row.id,
            owner_id=row.owner_id,
            owner_name=row.owner_name,
            task_name=row.name,
            action_id=row.action_id,
            planned_at=planned,
            status="skipped",
            trigger_type="schedule",
            error="并发策略 forbid：上次执行未完成，本次跳过",
            created_at=now(),
            updated_at=now(),
        )
    )


def _advance(
    session, schedule_id: str, planned: datetime, next_utc: datetime, *, fired: bool
) -> bool:
    """乐观占位推进计划的 next_fire_at；fired 时同时记 last_fired_at。"""
    values = {"next_fire_at": next_utc, "updated_at": now()}
    if fired:
        values["last_fired_at"] = now()
    return bool(
        session.execute(
            update(JobSchedule)
            .where(JobSchedule.id == schedule_id, JobSchedule.next_fire_at == planned)
            .values(**values)
        ).rowcount
    )


def _misfire_slots(row, planned: datetime, tz) -> tuple[list[datetime], datetime]:
    """misfire 策略（计划级）→ (本轮应执行槽位, 推进基准时刻)。

    宽限期（<=2 分钟）内正常执行该槽位；skip 只推进；fire_once /
    latest_only 补发最近一个错过槽位；catch_up 按槽位序补发最多
    CATCH_UP_LIMIT 个最旧错过槽位（其余丢弃，推进到未来）。
    """
    overdue = now() - planned
    if overdue <= GRACE:
        return [planned], planned
    policy = str(row.misfire_policy or "fire_once")
    if policy == "skip":
        return [], now()
    try:
        missed_wall = occurrences_between(
            row.cron_effective, _zone_naive(planned, tz), _zone_naive(now(), tz), tz=tz
        )
    except CronError:
        missed_wall = []  # 计算异常按 skip 兜底
    if policy == "catch_up" and missed_wall:
        slots = [_from_zone(wall, tz) for wall in missed_wall[:CATCH_UP_LIMIT]]
        return slots, now()  # 超过上限的剩余槽位丢弃，推进到未来最近槽位
    if missed_wall:  # fire_once / latest_only：补发最近一个错过的槽位
        if len(missed_wall) >= OCCURRENCE_GUARD:
            # 防线截断（高频 cron 长停摆）：正向展开的末位是第 1500 个陈旧
            # 槽位而非最近一个——改从 now 反向找最近槽位；回看窗口内没有
            # （低频 cron 停摆超过 25 小时）则放弃补发、推进到未来。
            try:
                recent_wall = last_before(
                    row.cron_effective, _zone_naive(now(), tz), tz=tz
                )
            except CronError:
                recent_wall = None
            if recent_wall is None:
                return [], now()
            return [_from_zone(recent_wall, tz)], _from_zone(recent_wall, tz)
        slot = _from_zone(missed_wall[-1], tz)
        return [slot], slot
    return [], now()


def _check_owners_auth(due, registry: dict[str, dict]) -> dict[str, str]:
    """事务外批量校验到期计划的创建人准入（按 owner_id 去重，避免长事务占用连接）。

    只对已通过「动作存在 + 版本匹配」的计划调用 authorize_worker；返回每 owner 的结果：
    'ok' | 'forbidden'（401/403 终态）| 'error'（503/网络异常暂时性）。
    """
    owner_ids: list[str] = []
    seen: set[str] = set()
    for row in due:
        action = registry.get(row.action_id)
        if action is None or _action_version(action) != str(row.action_version or "1"):
            continue
        owner_id = str(row.owner_id)
        if owner_id not in seen:
            seen.add(owner_id)
            owner_ids.append(owner_id)

    outcomes: dict[str, str] = {}
    for owner_id in owner_ids:
        try:
            authorize_worker(owner_id, APP_ID)
            outcomes[owner_id] = "ok"
        except HTTPException as exc:
            outcomes[owner_id] = "forbidden" if exc.status_code in (401, 403) else "error"
        except httpx.HTTPError:
            outcomes[owner_id] = "error"
    return outcomes


def dispatch_due() -> dict:
    """扫描到期调度计划：两阶段（纯 DB 扫描 → 事务外鉴权 → 事务内乐观占位）→ 异步投递。

    扫描对象是 job_schedules（计划 enabled + 作业 enabled + 未删除 + 到期）。
    资格顺序（逐计划）：动作存在 → 版本匹配 → owner 准入 → 作业级并发策略 →
    计划级 misfire 策略 → 乐观占位计划槽位 → 即发即忘投递。
    资格失败暂停的是作业（tasks.enabled/paused_reason）；tick 末更新调度心跳。
    """
    fired: list[dict] = []
    skipped = 0
    system_paused = 0
    dispatch_errors = 0
    registry = _registry()

    # 阶段 1：短事务纯 DB 扫描到期计划，立即释放数据库连接
    with sessions() as session:
        # 显式列：dispatch_due 运行在部署窗口（代码新、库旧）也必须稳定
        due = session.execute(
            select(
                JobSchedule.id,
                JobSchedule.job_id,
                JobSchedule.cron_effective,
                JobSchedule.timezone,
                JobSchedule.misfire_policy,
                JobSchedule.next_fire_at,
                Task.enabled,
                Task.concurrency_policy,
                Task.owner_id,
                Task.owner_name,
                Task.name,
                Task.action_id,
                Task.params,
                Task.action_version,
            )
            .join(Task, JobSchedule.job_id == Task.id)
            .where(
                JobSchedule.enabled.is_(True),
                Task.enabled.is_(True),
                Task.deleted_at.is_(None),
                JobSchedule.next_fire_at.is_not(None),
                JobSchedule.next_fire_at <= now(),
            )
        ).all()

    if due:
        # 阶段 2：事务外批量做 owner 准入校验（HTTP IO 不持 DB 事务）
        auth_outcomes = _check_owners_auth(due, registry)

        # 阶段 3：短事务内基于乐观守卫落库（暂停/跳过/推进槽位）
        with sessions() as session:
            for row in due:
                planned = _aware(row.next_fire_at)
                try:
                    # 1. 动作必须存在于注册表（失败 → 暂停作业）
                    action = registry.get(row.action_id)
                    if action is None:
                        if _system_pause(
                            session,
                            schedule_id=row.id,
                            job_id=row.job_id,
                            owner_id=row.owner_id,
                            owner_name=row.owner_name,
                            planned=planned,
                            reason="动作已下线，请联系管理员",
                        ):
                            system_paused += 1
                        continue
                    # 2. 动作契约版本必须匹配（破坏性变更需重新保存迁移）
                    version = _action_version(action)
                    if version != str(row.action_version or "1"):
                        reason = (
                            f"动作版本已升级（{row.action_version} → {version}），"
                            "请编辑任务重新保存以迁移"
                        )
                        if _system_pause(
                            session,
                            schedule_id=row.id,
                            job_id=row.job_id,
                            owner_id=row.owner_id,
                            owner_name=row.owner_name,
                            planned=planned,
                            reason=reason,
                        ):
                            system_paused += 1
                        continue
                    # 3. owner 准入（结果来自阶段 2 事务外 HTTP 校验）
                    auth_state = auth_outcomes.get(str(row.owner_id), "error")
                    if auth_state == "forbidden":
                        if _system_pause(
                            session,
                            schedule_id=row.id,
                            job_id=row.job_id,
                            owner_id=row.owner_id,
                            owner_name=row.owner_name,
                            planned=planned,
                            reason="创建人身份失效或失去访问权限",
                        ):
                            system_paused += 1
                        continue
                    if auth_state != "ok":
                        dispatch_errors += 1
                        continue
                    # 4. 并发策略 forbid（作业级）：该作业仍有未完成 run（任意计划）→
                    #    本次记 skipped 并推进计划槽位。用存在性查询：skipped 投影
                    #    （planned_at=当前槽位）按"最新一条"判断会掩盖仍在执行的老 run。
                    tz = _task_zone(row.timezone)
                    if str(row.concurrency_policy or "forbid") == "forbid":
                        unfinished = session.execute(
                            select(Run.id)
                            .where(Run.task_id == row.job_id, Run.status == "dispatched")
                            .limit(1)
                        ).first()
                        if unfinished is not None:
                            if _advance(
                                session,
                                row.id,
                                planned,
                                _next_fire_tz(row.cron_effective, now(), tz),
                                fired=False,
                            ):
                                _record_skipped_run(session, row, planned)
                                skipped += 1
                            continue
                    # 5. misfire 策略（计划级）→ 本轮槽位集合与推进基准
                    slots, advance_after = _misfire_slots(row, planned, tz)
                    # 6. 乐观占位（推进到槽位之后的未来最近槽位）
                    next_utc = _next_fire_tz(row.cron_effective, advance_after, tz)
                    if _advance(session, row.id, planned, next_utc, fired=bool(slots)):
                        for slot in slots:
                            fired.append(
                                {
                                    "task_id": row.job_id,
                                    "schedule_id": row.id,
                                    "owner_id": row.owner_id,
                                    "owner_name": row.owner_name,
                                    "task_name": row.name,
                                    "action": action,
                                    "planned_at": slot,
                                    "params": dict(row.params or {}),
                                    "origin": _origin(row.job_id, slot, tz),
                                    "trigger_type": "schedule",
                                }
                            )
                        if not slots:
                            skipped += 1  # misfire 跳过：不 fire 不留 run
                except CronError as exc:
                    dispatch_errors += 1
                    log.warning(
                        "scheduled dispatch slot calc failed job=%s schedule=%s: %s",
                        row.job_id,
                        row.id,
                        exc,
                    )
                    continue
    for item in fired:
        try:
            _fire(item)
        except Exception as exc:
            # 单个投递失败不影响其他任务；投影缺失由批次缺失超时兜底
            log.warning(
                "scheduled fire failed task=%s planned=%s: %s",
                item.get("task_id"),
                item.get("planned_at"),
                _exc_message(exc),
            )
    _heartbeat(dispatch=True, dispatch_errors=dispatch_errors)
    return {
        "fired": len(fired),
        "skipped": skipped,
        "system_paused": system_paused,
        "dispatch_errors": dispatch_errors,
    }


def _exc_message(exc: Exception) -> str:
    detail = getattr(exc, "detail", None) or str(exc)
    if isinstance(detail, dict):
        detail = detail.get("message") or str(detail)
    text = str(detail)
    return text[:900] if text else "动作执行失败"


# ---------- 调度心跳 ----------


def _instance_name() -> str:
    return f"{socket.gethostname()}:{current_process().name}"


def _heartbeat(
    *, dispatch: bool = False, sync: bool = False, dispatch_errors: int = 0, sync_errors: int = 0
) -> None:
    """tick 末 upsert 心跳单行（id='heartbeat'）；错误计数 SQL 累加。"""
    moment = now()
    with sessions() as session:
        exists = session.execute(
            select(SchedulerHealth.id).where(SchedulerHealth.id == HEARTBEAT_ID)
        ).first()
        if exists is None:
            session.add(
                SchedulerHealth(
                    id=HEARTBEAT_ID,
                    instance=_instance_name(),
                    last_dispatch_at=moment if dispatch else None,
                    last_sync_at=moment if sync else None,
                    dispatch_errors=dispatch_errors,
                    sync_errors=sync_errors,
                    updated_at=moment,
                )
            )
            return
        values: dict = {"instance": _instance_name(), "updated_at": moment}
        if dispatch:
            values["last_dispatch_at"] = moment
        if sync:
            values["last_sync_at"] = moment
        if dispatch_errors:
            values["dispatch_errors"] = SchedulerHealth.dispatch_errors + dispatch_errors
        if sync_errors:
            values["sync_errors"] = SchedulerHealth.sync_errors + sync_errors
        session.execute(
            update(SchedulerHealth).where(SchedulerHealth.id == HEARTBEAT_ID).values(**values)
        )


def scheduler_health() -> dict:
    """心跳单行快照（无行返回空对象，前端据 updated_at 计算 stale）。"""
    with sessions() as session:
        row = session.execute(
            select(
                SchedulerHealth.instance,
                SchedulerHealth.last_dispatch_at,
                SchedulerHealth.last_sync_at,
                SchedulerHealth.dispatch_errors,
                SchedulerHealth.sync_errors,
                SchedulerHealth.updated_at,
            ).where(SchedulerHealth.id == HEARTBEAT_ID)
        ).first()
    if row is None:
        return {}
    return {
        "instance": row.instance,
        "last_dispatch_at": _iso(row.last_dispatch_at),
        "last_sync_at": _iso(row.last_sync_at),
        "dispatch_errors": int(row.dispatch_errors or 0),
        "sync_errors": int(row.sync_errors or 0),
        "updated_at": _iso(row.updated_at),
    }


# ---------- 执行投影结算 ----------


def _settlement(target: dict, outcome) -> tuple[dict | None, str | None]:
    """status_query 三态结果 → 结算 update 值；(None, None)=本轮不结算。"""
    if outcome is None:
        return None, None  # 批次存在仍在运行：继续等待
    if not isinstance(outcome, dict):
        return None, None
    if outcome.get("found") is False:
        # 批次不存在（投递丢失或执行前失败）：超过缺失超时判 failed。
        # 宽限从派发（run 行创建）时刻起算，而不是计划槽位：补发 run 的
        # planned_at 天然在窗口外，按槽位起算会在队列正常积压下误判。
        planned = _aware(target["planned_at"])
        fired_at = target.get("dispatched_at") or planned
        if fired_at >= now() - MISSING_BATCH_TIMEOUT:
            return None, None  # 刚投递，继续等待
        finished = now()
        return (
            {
                "status": "failed",
                "error": "批次未创建（投递丢失或执行前失败）",
                "finished_at": finished,
                "duration_ms": max(0, int((finished - fired_at).total_seconds() * 1000)),
                "updated_at": now(),
            },
            "failed",
        )
    status = outcome.get("status")
    if not status or status not in RUN_STATUSES or status == "dispatched":
        return None, None  # 未知形状或非终态：保守等待
    started = outcome.get("started_at") or now()
    finished = outcome.get("finished_at") or now()
    values: dict = {
        "status": status,
        "started_at": _aware(started),
        "finished_at": _aware(finished),
        "summary": outcome.get("summary"),
        "error": (str(outcome.get("error") or "")[:900]) or None,
        "updated_at": now(),
    }
    if finished and started:
        values["duration_ms"] = max(
            0, int((_aware(finished) - _aware(started)).total_seconds() * 1000)
        )
    if outcome.get("batch_id") or outcome.get("origin_ref"):
        values["origin_ref"] = str(outcome.get("batch_id") or outcome.get("origin_ref"))[:64]
    return values, status


def sync_runs() -> dict:
    """调用属主动作的 status_query 把终态投影回执行记录。

    显式列查询：sync 与 dispatch_due 一样运行在部署窗口（代码新、库旧），
    必须跨 schema 版本稳定。origin 还原约定：schedule 用计划时区的槽位戳
    （run.schedule_id → 计划时区，主计划兜底），manual 用 run id 派生的
    m-stamp（触发时即由该规则生成）。
    """
    updated = 0
    sync_errors = 0
    registry = _registry()
    with sessions() as session:
        pending = session.execute(
            select(
                Run.id,
                Run.action_id,
                Run.task_id,
                Run.schedule_id,
                Run.owner_id,
                Run.planned_at,
                Run.trigger_type,
                Run.created_at,
            ).where(Run.status == "dispatched")
        ).all()
        task_ids = list({row.task_id for row in pending})
        task_info = {
            row.id: row.params
            for row in session.execute(
                select(Task.id, Task.params).where(Task.id.in_(task_ids or [""]))
            ).all()
        }
        # 计划时区（0004 起从 tasks 移入 job_schedules）：run 的计划优先，主计划兜底
        zone_by_schedule: dict[str, str] = {}
        main_zone_by_job: dict[str, str] = {}
        for row in session.execute(
            select(
                JobSchedule.id,
                JobSchedule.job_id,
                JobSchedule.timezone,
                JobSchedule.created_at,
            )
            .where(JobSchedule.job_id.in_(task_ids or [""]))
            .order_by(JobSchedule.created_at.asc(), JobSchedule.id.asc())
        ).all():
            zone_by_schedule.setdefault(row.id, row.timezone)
            main_zone_by_job.setdefault(row.job_id, row.timezone)
        targets = []
        for row in pending:
            zone_name = zone_by_schedule.get(row.schedule_id) or main_zone_by_job.get(row.task_id)
            zone = _task_zone(zone_name)
            planned = _aware(row.planned_at)
            if str(row.trigger_type or "schedule") == "manual":
                stamp = f"m{str(row.id)[:12]}"
            else:
                stamp = _zone_naive(planned, zone).strftime("%Y%m%d%H%M")
            targets.append(
                {
                    "run_id": row.id,
                    "action_id": row.action_id,
                    "task_id": row.task_id,
                    "params": dict(task_info.get(row.task_id) or {}),
                    "owner_id": row.owner_id,
                    "planned_at": planned,
                    # 缺失宽限从实际派发时刻起算：misfire 补发 run 的 planned_at
                    # 天然在超时窗口之外，按计划槽位起算会把还没入队的执行误判 failed。
                    "dispatched_at": _aware(row.created_at),
                    "origin": {"scheduled_task_id": row.task_id, "planned_stamp": stamp},
                }
            )
    for target in targets:
        action = registry.get(target["action_id"])
        if action is None or not action.get("status_query"):
            # 动作下线/版本失配卸载：dispatched run 没有任何结算方，按缺失
            # 超时兜底判 failed，否则该 run 永远 dispatched（forbid 作业被
            # 它永久卡死）。部署窗口的短暂失配（created_at 新鲜）仍等待。
            fired_at = target.get("dispatched_at")
            if fired_at is not None and fired_at < now() - MISSING_BATCH_TIMEOUT:
                with sessions() as session:
                    session.execute(
                        update(Run)
                        .where(Run.id == target["run_id"], Run.status == "dispatched")
                        .values(
                            status="failed",
                            error="动作已下线或无状态查询能力，执行投影超时兜底结算",
                            finished_at=now(),
                            updated_at=now(),
                        )
                    )
                updated += 1
            continue
        try:
            query = load_symbol(action["status_query"])
            outcome = query(target["params"], target["owner_id"], target["origin"])
        except Exception as exc:
            sync_errors += 1
            log.warning(
                "scheduled status_query failed action=%s run=%s: %s",
                target["action_id"],
                target["run_id"],
                exc,
            )
            continue
        try:
            values, status = _settlement(target, outcome)
        except Exception as exc:
            # 畸形结算结构（如属主返回字符串时间戳）只作废本轮这一条，
            # 不能毒化整个 sync tick 使后续 run 永不结算。
            sync_errors += 1
            log.warning(
                "scheduled settlement failed action=%s run=%s: %s",
                target["action_id"],
                target["run_id"],
                exc,
            )
            continue
        if values is None:
            continue
        with sessions() as session:
            result = session.execute(
                update(Run)
                .where(Run.id == target["run_id"], Run.status == "dispatched")
                .values(**values)
            )
            claimed = result.rowcount
            if claimed and status == "failed":
                session.execute(
                    update(Task)
                    .where(Task.id == target["task_id"])
                    .values(
                        consecutive_failures=Task.consecutive_failures + 1,
                        updated_at=now(),
                    )
                )
            elif claimed and status == "success":
                session.execute(
                    update(Task)
                    .where(Task.id == target["task_id"])
                    .values(consecutive_failures=0, updated_at=now())
                )
        if claimed:
            updated += 1
    _heartbeat(sync=True, sync_errors=sync_errors)
    return {"updated": updated, "sync_errors": sync_errors}


# ---------- 审计查询 ----------


def task_audit(user, task_id: str) -> list[dict]:
    """最近 50 条任务审计（倒序，含调度计划级操作）；仅任务属主可查。"""
    with sessions() as session:
        owned_task(session, task_id, user.user_id, admin=_is_admin(user))
        rows = session.execute(
            select(
                JobAuditLog.id,
                JobAuditLog.actor_id,
                JobAuditLog.actor_name,
                JobAuditLog.action,
                JobAuditLog.task_id,
                JobAuditLog.detail,
                JobAuditLog.created_at,
            )
            .where(JobAuditLog.task_id == task_id)
            .order_by(JobAuditLog.created_at.desc())
            .limit(50)
        ).all()
    return [
        {
            "id": row.id,
            "actor_id": row.actor_id,
            "actor_name": row.actor_name,
            "action": row.action,
            "task_id": row.task_id,
            "detail": row.detail,
            "created_at": _iso(row.created_at),
        }
        for row in rows
    ]


# ---------- 日程聚合（平台共享，全员可观测） ----------


def calendar_events(start_utc: datetime, end_utc: datetime, owner_id: str | None = None) -> dict:
    """窗口内的计划执行（所有启用的调度计划按各自时区展开）与历史执行（runs）。

    日程是平台公示层：owner_id 为空时全员可见；传入时只展开该用户的计划，
    避免高频 cron 在高基数下的全量展开开销。
    """
    events: list[dict] = []
    planned_filter = [
        JobSchedule.enabled.is_(True),
        Task.enabled.is_(True),
        Task.deleted_at.is_(None),
    ]
    run_filter = [Run.planned_at >= start_utc, Run.planned_at <= end_utc]
    if owner_id:
        planned_filter.append(Task.owner_id == str(owner_id))
        run_filter.append(Run.owner_id == str(owner_id))
    with sessions() as session:
        planned_sources = session.execute(
            select(
                JobSchedule.id,
                JobSchedule.job_id,
                JobSchedule.name,
                JobSchedule.frequency_label,
                JobSchedule.cron_effective,
                JobSchedule.timezone,
                Task.name.label("job_name"),
                Task.owner_id,
                Task.owner_name,
                Task.scope_summary,
            )
            .join(Task, JobSchedule.job_id == Task.id)
            .where(*planned_filter)
        ).all()
        runs = session.execute(
            select(*_RUN_COLUMNS)
            .where(*run_filter)
            .order_by(Run.planned_at.asc())
        ).all()
        run_snapshots = [_run_snapshot(run) for run in runs]

    for source in planned_sources:
        zone = _task_zone(source.timezone)
        for moment in occurrences_between(
            source.cron_effective,
            _zone_naive(start_utc, zone),
            _zone_naive(end_utc, zone),
            tz=zone,
        ):
            events.append(
                {
                    "type": "planned",
                    "planned_at": _iso(_from_zone(moment, zone)),
                    "task_id": source.job_id,
                    "task_name": source.job_name,
                    "owner_id": source.owner_id,
                    "owner_name": source.owner_name,
                    "frequency_label": source.frequency_label,
                    "scope_summary": source.scope_summary,
                    "schedule_id": source.id,
                    "schedule_name": source.name,
                }
            )
    for snapshot in run_snapshots:
        events.append({"type": "run", **snapshot})
    events.sort(key=lambda e: e["planned_at"] or "")
    return {
        "window": {"start": _iso(start_utc), "end": _iso(end_utc)},
        "events": events[:2000],
        "truncated": len(events) > 2000,
    }


def run_status_counts() -> dict:
    since = now() - timedelta(days=7)
    with sessions() as session:
        rows = session.execute(
            select(Run.status, func.count())
            .where(Run.planned_at >= since)
            .group_by(Run.status)
        ).all()
    return {str(status): int(total) for status, total in rows}


def calendar_today_count(owner_id: str) -> int:
    """当前用户启用作业的启用计划在今天（各计划时区）剩余将执行的次数。"""
    total = 0
    with sessions() as session:
        rows = session.execute(
            select(JobSchedule.cron_effective, JobSchedule.timezone)
            .join(Task, JobSchedule.job_id == Task.id)
            .where(
                Task.owner_id == str(owner_id),
                JobSchedule.enabled.is_(True),
                Task.enabled.is_(True),
                Task.deleted_at.is_(None),
            )
        ).all()
    for cron_effective, zone_name in rows:
        zone = _task_zone(zone_name)
        now_local = datetime.now(zone)
        today_start = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
        today_end = today_start + timedelta(days=1) - timedelta(minutes=1)
        start = max(today_start, now_local.replace(second=0, microsecond=0))
        if start > today_end:
            continue
        total += len(occurrences_between(cron_effective, start, today_end, tz=zone))
    return total
