"""定时任务业务逻辑：任务 CRUD、到期派发、执行投影结算、日程聚合。

调度器只懂三件事：时间（cron）、动作（kernel 注册表里的
scheduled_actions）、通用终态（success/failed/stopped）。任何业务语义
——参数结构、范围摘要、批次状态映射——全部归属动作属主应用。
"""

import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import func, select, update

from src.platform.clock import BEIJING
from src.platform.kernel.registry import load_symbol, scheduled_actions

from .cronutil import (
    CronError,
    build_cron,
    describe,
    next_after,
    occurrences_between,
    validate_time_of_day,
)
from .models import Run, Task, now
from .repository import active_tasks, latest_run, owned_task, sessions

RUN_STATUSES = ("dispatched", "success", "failed", "stopped")


def _aware(moment: datetime) -> datetime:
    """存储约定为 UTC；SQLite 读回 naive 时按 UTC 解释（Postgres timestamptz 无此问题）。"""
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _beijing_naive(moment_utc: datetime) -> datetime:
    return _aware(moment_utc).astimezone(BEIJING).replace(tzinfo=None)


def _to_utc(naive_beijing: datetime) -> datetime:
    return naive_beijing.replace(tzinfo=BEIJING).astimezone(timezone.utc)


def _next_fire(cron_effective: str, after_utc: datetime | None = None) -> datetime:
    return _to_utc(next_after(cron_effective, _beijing_naive(after_utc or now())))


def _registry() -> dict[str, dict]:
    return {action["full_id"]: action for action in scheduled_actions()}


def _action(action_id: str) -> dict:
    action = _registry().get(str(action_id or ""))
    if action is None:
        raise HTTPException(400, f"未知的定时动作：{action_id}（动作由各应用在 manifest 中注册）")
    return action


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


def _task_fields(user, data: dict) -> dict:
    name = str(data.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "请填写任务名称")
    if len(name) > 128:
        raise HTTPException(400, "任务名称过长")
    frequency = _validate_frequency(data)
    action = _action(data.get("action_id"))
    params, scope_summary = _validate_params(action, data.get("params"))
    description_text = str(data.get("description") or "").strip()
    return {
        "name": name,
        "description": description_text[:256] or None,
        "owner_id": str(user.user_id),
        "owner_name": str(user.username or ""),
        "action_id": action["full_id"],
        "params": params,
        "scope_summary": scope_summary,
        **frequency,
    }


def create_task(user, data: dict) -> dict:
    fields = _task_fields(user, data)
    with sessions() as session:
        task = Task(
            id=uuid.uuid4().hex,
            enabled=True,
            next_fire_at=_next_fire(fields["cron_effective"]),
            created_at=now(),
            updated_at=now(),
            **fields,
        )
        session.add(task)
        session.flush()
        snapshot = _task_snapshot(task)
    return _serialize_task_snapshot(snapshot)


def update_task(user, task_id: str, data: dict) -> dict:
    fields = _task_fields(user, data)
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id)
        for key, value in fields.items():
            setattr(task, key, value)
        task.updated_at = now()
        task.next_fire_at = (
            _next_fire(fields["cron_effective"]) if task.enabled else None
        )
        session.flush()
        snapshot = _task_snapshot(task)
    return _serialize_task_snapshot(snapshot)


def delete_task(user, task_id: str) -> None:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id)
        task.deleted_at = now()
        task.enabled = False
        task.next_fire_at = None
        task.updated_at = now()


def pause_task(user, task_id: str) -> dict:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id)
        if not task.enabled:
            raise HTTPException(409, "任务已处于暂停状态")
        task.enabled = False
        task.paused_at = now()
        task.next_fire_at = None
        task.updated_at = now()
        snapshot = _task_snapshot(task)
    return _serialize_task_snapshot(snapshot)


def resume_task(user, task_id: str) -> dict:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id)
        if task.enabled:
            raise HTTPException(409, "任务已在启用状态")
        task.enabled = True
        task.paused_at = None
        task.next_fire_at = _next_fire(task.cron_effective)
        task.updated_at = now()
        snapshot = _task_snapshot(task)
    return _serialize_task_snapshot(snapshot)


def _task_snapshot(task: Task) -> dict:
    return {
        "id": task.id,
        "owner_id": task.owner_id,
        "owner_name": task.owner_name,
        "name": task.name,
        "description": task.description,
        "schedule_kind": task.schedule_kind,
        "time_of_day": task.time_of_day,
        "weekday": task.weekday,
        "month_day": task.month_day,
        "cron_expr": task.cron_expr,
        "cron_effective": task.cron_effective,
        "frequency_label": task.frequency_label,
        "action_id": task.action_id,
        "params": dict(task.params or {}),
        "scope_summary": task.scope_summary,
        "enabled": bool(task.enabled),
        "paused_at": task.paused_at,
        "last_fired_at": task.last_fired_at,
        "next_fire_at": task.next_fire_at,
        "created_at": task.created_at,
        "updated_at": task.updated_at,
    }


def _serialize_task_snapshot(snapshot: dict) -> dict:
    return {
        "id": snapshot["id"],
        "name": snapshot["name"],
        "description": snapshot["description"],
        "owner_id": snapshot["owner_id"],
        "owner_name": snapshot["owner_name"],
        "schedule": {
            "kind": snapshot["schedule_kind"],
            "time_of_day": snapshot["time_of_day"],
            "weekday": snapshot["weekday"],
            "month_day": snapshot["month_day"],
            "cron_expr": snapshot["cron_expr"],
            "cron_effective": snapshot["cron_effective"],
            "label": snapshot["frequency_label"],
        },
        "action_id": snapshot["action_id"],
        "params": snapshot["params"],
        "scope_summary": snapshot["scope_summary"],
        "enabled": snapshot["enabled"],
        "paused_at": _iso(snapshot["paused_at"]),
        "last_fired_at": _iso(snapshot["last_fired_at"]),
        "next_fire_at": _iso(snapshot["next_fire_at"]),
        "created_at": _iso(snapshot["created_at"]),
        "updated_at": _iso(snapshot["updated_at"]),
        "last_run": None,
    }


def _iso(moment: datetime | None) -> str | None:
    from src.platform.clock import beijing

    return beijing(moment) if moment else None


def get_task(user, task_id: str) -> dict:
    with sessions() as session:
        task = owned_task(session, task_id, user.user_id)
        snapshot = _task_snapshot(task)
        run = latest_run(session, task_id)
        run_snapshot = _run_snapshot(run) if run else None
    serialized = _serialize_task_snapshot(snapshot)
    serialized["last_run"] = run_snapshot
    return serialized


def list_tasks(user) -> list[dict]:
    with sessions() as session:
        tasks = [
            t
            for t in active_tasks(session)
            if t.owner_id == str(user.user_id)
        ]
        snapshots = [_task_snapshot(t) for t in tasks]
        # 每个任务只取最新一条执行投影；任务历史在此接口不整表加载。
        last_runs = {
            run.task_id: _run_snapshot(run)
            for run in (latest_run(session, task.id) for task in tasks)
            if run is not None
        }
    serialized = []
    for snapshot in snapshots:
        item = _serialize_task_snapshot(snapshot)
        item["last_run"] = last_runs.get(snapshot["id"])
        serialized.append(item)
    return serialized


def task_runs(user, task_id: str, limit: int = 50) -> list[dict]:
    with sessions() as session:
        owned_task(session, task_id, user.user_id)
        rows = session.scalars(
            select(Run)
            .where(Run.task_id == task_id)
            .order_by(Run.planned_at.desc())
            .limit(max(1, min(int(limit), 200)))
        ).all()
        snapshots = [_run_snapshot(run) for run in rows]
    return snapshots


def list_runs(user, limit: int = 50) -> list[dict]:
    """我的全部执行投影（执行历史页）。"""
    with sessions() as session:
        rows = session.scalars(
            select(Run)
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
        }
        for action in scheduled_actions()
    ]


def _run_snapshot(run: Run) -> dict:
    return {
        "id": run.id,
        "task_id": run.task_id,
        "task_name": run.task_name,
        "owner_id": run.owner_id,
        "owner_name": run.owner_name,
        "action_id": run.action_id,
        "planned_at": _iso(run.planned_at),
        "status": run.status,
        "origin_ref": run.origin_ref,
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "duration_ms": run.duration_ms,
        "summary": run.summary,
        "error": run.error,
    }


# ---------- 到期派发 ----------


def dispatch_due() -> dict:
    """扫描到期任务：乐观占用 next_fire_at 后，把动作投递到属主应用队列。

    错过超过宽限期的槽位不补偿执行（避免长期停用后补发风暴），直接推进
    到未来最近的槽位；宽限期内的错过槽位照常执行一次。
    """
    grace = timedelta(minutes=2)
    fired: list[dict] = []
    registry = _registry()
    with sessions() as session:
        # 显式列：dispatch_due 运行在部署窗口（代码新、库旧）也必须稳定
        due = session.execute(
            select(
                Task.id,
                Task.cron_effective,
                Task.params,
                Task.action_id,
                Task.owner_id,
                Task.owner_name,
                Task.name,
                Task.next_fire_at,
            ).where(
                Task.enabled.is_(True),
                Task.deleted_at.is_(None),
                Task.next_fire_at.is_not(None),
                Task.next_fire_at <= now(),
            )
        ).all()
        for row in due:
            task = row  # Row 属性访问：.id/.cron_effective/.params/…
            action = registry.get(task.action_id)
            if action is None:
                # 动作被属主应用下线：任务不再可执行，保持启用但推进时钟，避免卡死
                planned = _aware(task.next_fire_at)
                session.execute(
                    update(Task)
                    .where(Task.id == task.id, Task.next_fire_at == planned)
                    .values(next_fire_at=_next_fire(task.cron_effective), updated_at=now())
                )
                continue
            planned = _aware(task.next_fire_at)
            overdue = now() - planned
            if overdue > grace:
                # 补发风暴防护：只推进，不执行
                session.execute(
                    update(Task)
                    .where(Task.id == task.id, Task.next_fire_at == planned)
                    .values(next_fire_at=_next_fire(task.cron_effective), updated_at=now())
                )
                _log_skip(task.id, planned)
                continue
            next_utc = _next_fire(task.cron_effective, planned)
            claimed = session.execute(
                update(Task)
                .where(Task.id == task.id, Task.next_fire_at == planned)
                .values(last_fired_at=now(), next_fire_at=next_utc, updated_at=now())
            ).rowcount
            if claimed:
                fired.append(
                    {
                        "task_id": task.id,
                        "owner_id": task.owner_id,
                        "owner_name": task.owner_name,
                        "task_name": task.name,
                        "action": action,
                        "planned_at": planned,
                        "params": dict(task.params or {}),
                    }
                )
    for item in fired:
        _fire(item)
    return {"fired": len(fired)}


def _planned_stamp(planned_utc: datetime) -> str:
    return _beijing_naive(planned_utc).strftime("%Y%m%d%H%M")


def _origin(task_id: str, planned_utc: datetime) -> dict:
    return {
        "scheduled_task_id": task_id,
        "planned_stamp": _planned_stamp(planned_utc),
    }


def _fire(item: dict) -> None:
    """投递动作到属主应用队列，并落一条 dispatched 执行投影。"""
    from src.core.celery_tasks.celery_app import celery

    planned_utc: datetime = item["planned_at"]
    run_id = uuid.uuid4().hex
    origin = _origin(item["task_id"], planned_utc)
    with sessions() as session:
        recent = session.scalars(
            select(Run).where(
                Run.task_id == item["task_id"],
                Run.planned_at >= planned_utc - timedelta(minutes=5),
                Run.planned_at <= planned_utc + timedelta(minutes=5),
            )
        ).all()
        for row in recent:
            if abs((_aware(row.planned_at) - planned_utc).total_seconds()) < 61:
                return  # 同一分钟已派发过，幂等跳过
        session.add(
            Run(
                id=run_id,
                task_id=item["task_id"],
                owner_id=item["owner_id"],
                owner_name=item["owner_name"],
                task_name=item["task_name"],
                action_id=item["action"]["full_id"],
                planned_at=planned_utc,
                status="dispatched",
                created_at=now(),
                updated_at=now(),
            )
        )
    try:
        result = celery.send_task(
            item["action"]["task"],
            args=[item["owner_id"], item["params"], origin],
            queue=item["action"]["queue"],
        )
        # 动作同步返回（如校验拒绝）时把终态立刻写回；异步动作由 sync 结算。
        outcome = result.get(timeout=90) if result else None
        if isinstance(outcome, dict) and outcome.get("status") in {"failed", "stopped"}:
            with sessions() as session:
                run = session.get(Run, run_id)
                if run is not None and run.status == "dispatched":
                    run.status = outcome["status"]
                    run.error = str(outcome.get("error") or "")[:900]
                    run.finished_at = now()
                    run.updated_at = now()
        elif isinstance(outcome, dict) and outcome.get("batch_id") or (
            isinstance(outcome, dict) and outcome.get("origin_ref")
        ):
            with sessions() as session:
                run = session.get(Run, run_id)
                if run is not None and run.status == "dispatched":
                    run.origin_ref = str(outcome.get("batch_id") or outcome.get("origin_ref") or "")[:64]
                    run.updated_at = now()
    except Exception as exc:
        # 投递/等待异常：投影保留 dispatched，由属主 status_query 在 sync 里裁决；
        # 明确的提交拒绝（校验类）则以失败终态落账。
        message = _exc_message(exc)
        if _is_validation_reject(exc, message):
            with sessions() as session:
                run = session.get(Run, run_id)
                if run is not None and run.status == "dispatched":
                    run.status = "failed"
                    run.error = message
                    run.finished_at = now()
                    run.updated_at = now()
        else:
            from src.core.logging import get_logger

            get_logger(__name__).warning(
                "scheduled action dispatch pending settle task=%s origin=%s: %s",
                item["task_id"],
                origin,
                message,
            )


def _is_validation_reject(exc: Exception, message: str) -> bool:
    """send_task 超时等待不是业务失败；属主动作同步返回的拒绝才是。"""
    from celery.exceptions import TimeoutError as CeleryTimeoutError

    return not isinstance(exc, CeleryTimeoutError)


def _exc_message(exc: Exception) -> str:
    detail = getattr(exc, "detail", None) or str(exc)
    if isinstance(detail, dict):
        detail = detail.get("message") or str(detail)
    text = str(detail)
    return text[:900] if text else "动作执行失败"


def _log_skip(task_id: str, planned_at: datetime) -> None:
    from src.core.logging import get_logger

    get_logger(__name__).info(
        "scheduled_task skipped overdue slot (beyond grace) task=%s planned=%s",
        task_id,
        planned_at.isoformat(),
    )


# ---------- 执行投影结算 ----------


def sync_runs() -> dict:
    """调用属主动作的 status_query 把终态投影回执行记录。

    显式列查询：sync 与 dispatch_due 一样运行在部署窗口（代码新、库旧），
    必须跨 schema 版本稳定。
    """
    updated = 0
    registry = _registry()
    with sessions() as session:
        pending = session.execute(
            select(
                Run.id,
                Run.action_id,
                Run.task_id,
                Run.owner_id,
                Run.planned_at,
            ).where(Run.status == "dispatched")
        ).all()
        task_ids = list({row.task_id for row in pending})
        task_params = dict(
            session.execute(
                select(Task.id, Task.params).where(Task.id.in_(task_ids or [""]))
            ).all()
        )
        targets = [
            {
                "run_id": row.id,
                "action_id": row.action_id,
                "params": dict(task_params[row.task_id]) if row.task_id in task_params else {},
                "owner_id": row.owner_id,
                "origin": _origin(row.task_id, _aware(row.planned_at)),
            }
            for row in pending
        ]
    for target in targets:
        action = registry.get(target["action_id"])
        if action is None or not action.get("status_query"):
            continue
        try:
            query = load_symbol(action["status_query"])
            outcome = query(target["params"], target["owner_id"], target["origin"])
        except Exception as exc:
            from src.core.logging import get_logger

            get_logger(__name__).warning(
                "scheduled status_query failed action=%s run=%s: %s",
                target["action_id"],
                target["run_id"],
                exc,
            )
            continue
        if not outcome or not outcome.get("status"):
            continue  # 属主仍在运行
        status = outcome["status"]
        if status not in RUN_STATUSES or status == "dispatched":
            continue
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
        with sessions() as session:
            result = session.execute(
                update(Run)
                .where(Run.id == target["run_id"], Run.status == "dispatched")
                .values(**values)
            )
            updated += result.rowcount
    return {"updated": updated}


# ---------- 日程聚合（平台共享，全员可观测） ----------


def calendar_events(start_utc: datetime, end_utc: datetime) -> dict:
    """窗口内的计划执行（所有启用任务展开）与历史执行（runs）。"""
    start_bj = _beijing_naive(start_utc)
    end_bj = _beijing_naive(end_utc)
    events: list[dict] = []
    with sessions() as session:
        tasks = session.scalars(
            select(Task).where(Task.enabled.is_(True), Task.deleted_at.is_(None))
        ).all()
        planned_sources = [
            {
                "task_id": task.id,
                "task_name": task.name,
                "owner_id": task.owner_id,
                "owner_name": task.owner_name,
                "frequency_label": task.frequency_label,
                "scope_summary": task.scope_summary,
                "cron_effective": task.cron_effective,
            }
            for task in tasks
        ]
        runs = session.scalars(
            select(Run)
            .where(Run.planned_at >= start_utc, Run.planned_at <= end_utc)
            .order_by(Run.planned_at.asc())
        ).all()
        run_snapshots = [_run_snapshot(run) for run in runs]

    for source in planned_sources:
        for moment in occurrences_between(source["cron_effective"], start_bj, end_bj):
            events.append(
                {
                    "type": "planned",
                    "planned_at": _iso(_to_utc(moment)),
                    "task_id": source["task_id"],
                    "task_name": source["task_name"],
                    "owner_id": source["owner_id"],
                    "owner_name": source["owner_name"],
                    "frequency_label": source["frequency_label"],
                    "scope_summary": source["scope_summary"],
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
    """当前用户启用任务在今天（北京时间）剩余将执行的次数。"""
    from datetime import datetime

    now_bj = datetime.now(BEIJING)
    today_start = now_bj.replace(hour=0, minute=0, second=0, microsecond=0)
    today_end = today_start + timedelta(days=1) - timedelta(minutes=1)
    start = max(today_start, now_bj.replace(second=0, microsecond=0))
    if start > today_end:
        return 0
    with sessions() as session:
        crons = session.scalars(
            select(Task.cron_effective).where(
                Task.owner_id == str(owner_id),
                Task.enabled.is_(True),
                Task.deleted_at.is_(None),
            )
        ).all()
    return sum(len(occurrences_between(cron, start, today_end)) for cron in crons)
