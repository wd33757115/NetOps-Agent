"""调度计划实体化：把「调度计划」从任务中拆为独立实体 job_schedules。

- 新表 app_scheduled_task_job_schedules：每作业至少一条主计划（name='主计划'），
  持有频率参数（schedule_kind/time_of_day/weekday/month_day/cron_expr）、
  cron_effective/frequency_label、misfire_policy、timezone、计划级 enabled、
  next_fire_at/last_fired_at。结构支持 1:N，v1 语义仍是每作业一条主计划。
- tasks：调度参数与策略列移除，保留任务定义（name/description/owner/
  action_id/params/scope_summary/enabled/concurrency_policy/action_version/
  consecutive_failures/paused_reason/paused_at/deleted_at/created_at/updated_at）。
- runs：新增 schedule_id（schedule 触发指向产生它的计划，manual 为 NULL）。
- 数据回填：每个存量任务按 md5(job_id) 确定性生成主计划 id，调度参数原值平移。

回填用显式列 SQL（部署窗口「代码新库旧 / 库新代码旧」双窗口稳定）；
batch_alter_table 保证 SQLite（迁移单测）与 PostgreSQL（生产）都能执行。
"""

import hashlib

import sqlalchemy as sa
from alembic import op

revision = "scheduled_task_0004"
down_revision = "scheduled_task_0003"

# 从 tasks 平移到 job_schedules 的列（显式列出；与回填 SELECT 保持一致）
_MIGRATED_COLUMNS = (
    "schedule_kind",
    "time_of_day",
    "weekday",
    "month_day",
    "cron_expr",
    "cron_effective",
    "frequency_label",
    "misfire_policy",
    "next_fire_at",
    "last_fired_at",
    "timezone",
)

_BACKFILL_SELECT = (
    "SELECT id, enabled, schedule_kind, time_of_day, weekday, month_day, cron_expr, "
    "cron_effective, frequency_label, misfire_policy, timezone, next_fire_at, "
    "last_fired_at, created_at, updated_at FROM app_scheduled_task_tasks"
)

_BACKFILL_INSERT = (
    "INSERT INTO app_scheduled_task_job_schedules "
    "(id, job_id, name, schedule_kind, time_of_day, weekday, month_day, cron_expr, "
    "cron_effective, frequency_label, misfire_policy, timezone, enabled, "
    "next_fire_at, last_fired_at, created_at, updated_at) VALUES "
    "(:id, :job_id, :name, :schedule_kind, :time_of_day, :weekday, :month_day, "
    ":cron_expr, :cron_effective, :frequency_label, :misfire_policy, :timezone, "
    ":enabled, :next_fire_at, :last_fired_at, :created_at, :updated_at)"
)


def upgrade():
    op.create_table(
        "app_scheduled_task_job_schedules",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("job_id", sa.String(length=32), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False, server_default="主计划"),
        sa.Column("schedule_kind", sa.String(length=16), nullable=False),
        sa.Column("time_of_day", sa.String(length=5), nullable=False),
        sa.Column("weekday", sa.Integer(), nullable=True),
        sa.Column("month_day", sa.Integer(), nullable=True),
        sa.Column("cron_expr", sa.String(length=64), nullable=True),
        sa.Column("cron_effective", sa.String(length=64), nullable=False),
        sa.Column("frequency_label", sa.String(length=64), nullable=False, server_default=""),
        sa.Column(
            "misfire_policy", sa.String(length=16), nullable=False, server_default="fire_once"
        ),
        sa.Column(
            "timezone", sa.String(length=64), nullable=False, server_default="Asia/Shanghai"
        ),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("next_fire_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_fired_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["job_id"], ["app_scheduled_task_tasks.id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_app_scheduled_task_job_schedules_job_id"),
        "app_scheduled_task_job_schedules",
        ["job_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_app_scheduled_task_job_schedules_next_fire_at"),
        "app_scheduled_task_job_schedules",
        ["next_fire_at"],
        unique=False,
    )

    # 数据回填：每个存量任务插一条主计划，调度参数原值平移（id=md5(job_id)）
    bind = op.get_bind()
    for row in bind.execute(sa.text(_BACKFILL_SELECT)).mappings().all():
        bind.execute(
            sa.text(_BACKFILL_INSERT),
            {
                "id": hashlib.md5(str(row["id"]).encode("utf-8")).hexdigest(),
                "job_id": row["id"],
                "name": "主计划",
                "schedule_kind": row["schedule_kind"],
                "time_of_day": row["time_of_day"],
                "weekday": row["weekday"],
                "month_day": row["month_day"],
                "cron_expr": row["cron_expr"],
                "cron_effective": row["cron_effective"],
                "frequency_label": row["frequency_label"] or "",
                "misfire_policy": row["misfire_policy"] or "fire_once",
                "timezone": row["timezone"] or "Asia/Shanghai",
                "enabled": bool(row["enabled"]),
                "next_fire_at": row["next_fire_at"],
                "last_fired_at": row["last_fired_at"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
            },
        )

    with op.batch_alter_table("app_scheduled_task_runs") as batch:
        batch.add_column(sa.Column("schedule_id", sa.String(length=32), nullable=True))
        batch.create_foreign_key(
            "fk_schd_runs_schedule_id",
            "app_scheduled_task_job_schedules",
            ["schedule_id"],
            ["id"],
        )
    op.create_index(
        op.f("ix_app_scheduled_task_runs_schedule_id"),
        "app_scheduled_task_runs",
        ["schedule_id"],
        unique=False,
    )

    # tasks：调度职责移入 job_schedules。next_fire_at 索引先删——SQLite batch
    # 重建表时会按反射索引把被删列补回新表。
    op.drop_index(
        "ix_app_scheduled_task_tasks_next_fire_at", table_name="app_scheduled_task_tasks"
    )
    with op.batch_alter_table("app_scheduled_task_tasks") as batch:
        for column in _MIGRATED_COLUMNS:
            batch.drop_column(column)


def downgrade():
    raise RuntimeError("Restore a verified backup instead of deleting business data")
