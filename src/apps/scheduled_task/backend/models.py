"""定时任务应用的私有表：任务定义（个人资产）、调度计划（1:N，v1 每作业
一条主计划）与执行投影（日程历史）。

0004 起「调度计划」从任务中拆出：任务（job）持有动作与归属，计划持有
时间参数与启停策略；派发扫描扫计划的 next_fire_at，资格失败暂停的是作业。
"""

from datetime import datetime, timezone

from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import declarative_base

Base = declarative_base()


def now():
    return datetime.now(timezone.utc)


class Task(Base):
    """一个用户的定时任务（作业）。动作语义归属各应用（见 kernel
    scheduled_actions 注册表），调度器只负责时间触发、参数校验转发与终态投影。
    时间参数与失配策略见 JobSchedule（0004 拆分）。"""

    __tablename__ = "app_scheduled_task_tasks"

    id = Column(String(32), primary_key=True)
    owner_id = Column(String(64), nullable=False, index=True)
    owner_name = Column(String(128), nullable=False, default="")
    name = Column(String(128), nullable=False)
    description = Column(String(256))
    action_id = Column(String(96), nullable=False, index=True)  # 全局动作 id：<app>.<action>
    # 创建/编辑时记录的动作契约版本（派发时校验，失配自动暂停待迁移）
    action_version = Column(String(32), nullable=False, default="1", server_default=text("'1'"))
    params = Column(JSON, nullable=False)  # 动作参数（属主动作模型校验，调度器不解释）
    scope_summary = Column(String(256), nullable=False, default="")
    # 上次未完成时的并发策略（作业级）：forbid（跳过本次）/ allow（并行执行）
    concurrency_policy = Column(
        String(16), nullable=False, default="forbid", server_default=text("'forbid'")
    )
    enabled = Column(Boolean, nullable=False, server_default=text("true"))
    paused_at = Column(DateTime(timezone=True))
    paused_reason = Column(String(256))  # 系统自动暂停原因（版本失配/身份失效/动作下线）
    consecutive_failures = Column(Integer, nullable=False, default=0, server_default=text("0"))
    created_at = Column(DateTime(timezone=True), nullable=False, default=now)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=now, onupdate=now)
    deleted_at = Column(DateTime(timezone=True))


class JobSchedule(Base):
    """作业的调度计划（0004 起独立实体）：时间参数、失配策略、计划级启停
    与触发投影。每作业至少一条主计划（name='主计划'），结构支持 1:N。"""

    __tablename__ = "app_scheduled_task_job_schedules"

    id = Column(String(32), primary_key=True)
    job_id = Column(
        String(32),
        ForeignKey("app_scheduled_task_tasks.id"),
        nullable=False,
        index=True,
    )
    name = Column(String(128), nullable=False, default="主计划", server_default=text("'主计划'"))
    schedule_kind = Column(String(16), nullable=False)  # daily / weekly / monthly / cron
    time_of_day = Column(String(5), nullable=False)  # HH:MM（计划时区墙上时间）
    weekday = Column(Integer)  # 0=周一..6=周日（weekly 专用）
    month_day = Column(Integer)  # 1..31（monthly 专用）
    cron_expr = Column(String(64))  # 用户自定义表达式（cron 专用）
    cron_effective = Column(String(64), nullable=False)  # 编译后的标准 cron
    frequency_label = Column(String(64), nullable=False, default="")
    # 错过执行策略（计划级）：skip / fire_once / catch_up / latest_only
    misfire_policy = Column(
        String(16), nullable=False, default="fire_once", server_default=text("'fire_once'")
    )
    # 每计划时区（cron 按计划时区解释；平台默认北京）
    timezone = Column(
        String(64), nullable=False, default="Asia/Shanghai", server_default=text("'Asia/Shanghai'")
    )
    enabled = Column(Boolean, nullable=False, server_default=text("true"))  # 计划级启停
    next_fire_at = Column(DateTime(timezone=True), index=True)
    last_fired_at = Column(DateTime(timezone=True))
    created_at = Column(DateTime(timezone=True), nullable=False, default=now)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=now, onupdate=now)


class Run(Base):
    """一次实际执行（含手动停止）。日历的历史执行来自这张表。"""

    __tablename__ = "app_scheduled_task_runs"

    id = Column(String(32), primary_key=True)
    task_id = Column(
        String(32),
        ForeignKey("app_scheduled_task_tasks.id"),
        nullable=False,
        index=True,
    )
    # schedule 触发时指向产生它的计划；manual 触发为 NULL
    schedule_id = Column(
        String(32),
        ForeignKey("app_scheduled_task_job_schedules.id"),
        nullable=True,
        index=True,
    )
    owner_id = Column(String(64), nullable=False, index=True)
    owner_name = Column(String(128), nullable=False, default="")
    task_name = Column(String(128), nullable=False, default="")
    action_id = Column(String(96), nullable=False, default="")
    planned_at = Column(DateTime(timezone=True), nullable=False)
    # dispatched / success / failed / stopped / skipped（并发拦截或 misfire 跳过）
    status = Column(String(16), nullable=False, default="dispatched")
    # 触发来源：schedule（到期派发）/ manual（手动触发）
    trigger_type = Column(
        String(12), nullable=False, default="schedule", server_default=text("'schedule'")
    )
    origin_ref = Column(String(64), index=True)  # 属主动作的回查引用（如巡检批次号）
    started_at = Column(DateTime(timezone=True))
    finished_at = Column(DateTime(timezone=True))
    duration_ms = Column(Integer)
    summary = Column(JSON)
    error = Column(Text)
    created_at = Column(DateTime(timezone=True), nullable=False, default=now)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=now, onupdate=now)

    __table_args__ = (
        UniqueConstraint("task_id", "planned_at", name="uq_schd_run_task_planned"),
        Index("ix_schd_runs_status", "status"),
    )


class SchedulerHealth(Base):
    """调度器心跳（固定单行，id='heartbeat'）：存活可观测与错误计数。"""

    __tablename__ = "app_scheduled_task_scheduler_health"

    id = Column(String(32), primary_key=True)
    instance = Column(String(128), nullable=False)  # 主机名:进程名
    last_dispatch_at = Column(DateTime(timezone=True))
    last_sync_at = Column(DateTime(timezone=True))
    dispatch_errors = Column(Integer, nullable=False, default=0, server_default=text("0"))
    sync_errors = Column(Integer, nullable=False, default=0, server_default=text("0"))
    updated_at = Column(DateTime(timezone=True), nullable=False, default=now, onupdate=now)


class JobAuditLog(Base):
    """任务与调度计划操作审计：创建/修改/暂停/恢复/删除/手动触发与系统自动暂停。"""

    __tablename__ = "app_scheduled_task_job_audit_logs"

    id = Column(String(32), primary_key=True)
    actor_id = Column(String(64), nullable=False, index=True)
    actor_name = Column(String(128), nullable=False, default="")
    # create/update/pause/resume/delete/trigger/admin_pause/admin_trigger/
    # system_pause/schedule_pause/schedule_resume/schedule_update
    action = Column(String(32), nullable=False)
    task_id = Column(String(32), index=True)
    detail = Column(JSON)
    created_at = Column(DateTime(timezone=True), nullable=False, default=now)
