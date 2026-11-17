"""可靠性核心：失配/并发策略、任务时区、动作版本锁定、心跳与审计。

- tasks：misfire_policy / concurrency_policy / timezone / action_version /
  consecutive_failures / paused_reason（错失补发策略、并发策略、每任务
  时区、创建时的动作契约版本、连续失败计数与系统暂停原因）。
- runs：trigger_type（schedule / manual）；status 枚举增加 skipped 由
  服务层约束（varchar 无需 DDL）。
- scheduler_health：调度器心跳单行表（id 固定 'heartbeat'），存活可观测。
- job_audit_logs：任务变更与系统暂停的审计行。

batch_alter_table 保证 SQLite（迁移单测）与 PostgreSQL（生产）都能执行。
"""

import sqlalchemy as sa
from alembic import op

revision = "scheduled_task_0003"
down_revision = "scheduled_task_0002"


def upgrade():
    with op.batch_alter_table("app_scheduled_task_tasks") as batch:
        batch.add_column(
            sa.Column(
                "misfire_policy",
                sa.String(length=16),
                nullable=False,
                server_default="fire_once",
            )
        )
        batch.add_column(
            sa.Column(
                "concurrency_policy",
                sa.String(length=16),
                nullable=False,
                server_default="forbid",
            )
        )
        batch.add_column(
            sa.Column(
                "timezone",
                sa.String(length=64),
                nullable=False,
                server_default="Asia/Shanghai",
            )
        )
        batch.add_column(
            sa.Column(
                "action_version",
                sa.String(length=32),
                nullable=False,
                server_default="1",
            )
        )
        batch.add_column(
            sa.Column(
                "consecutive_failures",
                sa.Integer(),
                nullable=False,
                server_default="0",
            )
        )
        batch.add_column(sa.Column("paused_reason", sa.String(length=256), nullable=True))

    with op.batch_alter_table("app_scheduled_task_runs") as batch:
        batch.add_column(
            sa.Column(
                "trigger_type",
                sa.String(length=12),
                nullable=False,
                server_default="schedule",
            )
        )

    op.create_table(
        "app_scheduled_task_scheduler_health",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("instance", sa.String(length=128), nullable=False),
        sa.Column("last_dispatch_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_sync_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("dispatch_errors", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("sync_errors", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )

    op.create_table(
        "app_scheduled_task_job_audit_logs",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("actor_id", sa.String(length=64), nullable=False),
        sa.Column("actor_name", sa.String(length=128), nullable=False),
        sa.Column("action", sa.String(length=32), nullable=False),
        sa.Column("task_id", sa.String(length=32), nullable=True),
        sa.Column("detail", sa.JSON(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_app_scheduled_task_job_audit_logs_actor_id"),
        "app_scheduled_task_job_audit_logs",
        ["actor_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_app_scheduled_task_job_audit_logs_task_id"),
        "app_scheduled_task_job_audit_logs",
        ["task_id"],
        unique=False,
    )


def downgrade():
    raise RuntimeError("Restore a verified backup instead of deleting business data")
