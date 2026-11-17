"""定时任务应用的私有表：任务定义（个人资产）与执行投影（日程历史）。"""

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
    """一个用户的定时任务。动作语义归属各应用（见 kernel scheduled_actions 注册表），
    调度器只负责时间触发、参数校验转发与终态投影。"""

    __tablename__ = "app_scheduled_task_tasks"

    id = Column(String(32), primary_key=True)
    owner_id = Column(String(64), nullable=False, index=True)
    owner_name = Column(String(128), nullable=False, default="")
    name = Column(String(128), nullable=False)
    description = Column(String(256))
    schedule_kind = Column(String(16), nullable=False)  # daily / weekly / monthly / cron
    time_of_day = Column(String(5), nullable=False)  # HH:MM 北京时间
    weekday = Column(Integer)  # 0=周一..6=周日（weekly 专用）
    month_day = Column(Integer)  # 1..31（monthly 专用）
    cron_expr = Column(String(64))  # 用户自定义表达式（cron 专用）
    cron_effective = Column(String(64), nullable=False)  # 编译后的标准 cron
    frequency_label = Column(String(64), nullable=False, default="")
    action_id = Column(String(96), nullable=False, index=True)  # 全局动作 id：<app>.<action>
    params = Column(JSON, nullable=False)  # 动作参数（属主动作模型校验，调度器不解释）
    scope_summary = Column(String(256), nullable=False, default="")
    enabled = Column(Boolean, nullable=False, server_default=text("true"))
    paused_at = Column(DateTime(timezone=True))
    last_fired_at = Column(DateTime(timezone=True))
    next_fire_at = Column(DateTime(timezone=True), index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=now)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=now, onupdate=now)
    deleted_at = Column(DateTime(timezone=True))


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
    owner_id = Column(String(64), nullable=False, index=True)
    owner_name = Column(String(128), nullable=False, default="")
    task_name = Column(String(128), nullable=False, default="")
    action_id = Column(String(96), nullable=False, default="")
    planned_at = Column(DateTime(timezone=True), nullable=False)
    status = Column(String(16), nullable=False, default="dispatched")  # dispatched/success/failed/stopped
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
