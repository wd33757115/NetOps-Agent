"""Initial schema for the scheduled-task app: task definitions and run projections."""

import sqlalchemy as sa
from alembic import op

revision = "scheduled_task_0001"
down_revision = None


def upgrade():
    op.create_table(
        "app_scheduled_task_tasks",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("owner_id", sa.String(length=64), nullable=False),
        sa.Column("owner_name", sa.String(length=128), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("description", sa.String(length=256), nullable=True),
        sa.Column("schedule_kind", sa.String(length=16), nullable=False),
        sa.Column("time_of_day", sa.String(length=5), nullable=False),
        sa.Column("weekday", sa.Integer(), nullable=True),
        sa.Column("month_day", sa.Integer(), nullable=True),
        sa.Column("cron_expr", sa.String(length=64), nullable=True),
        sa.Column("cron_effective", sa.String(length=64), nullable=False),
        sa.Column("frequency_label", sa.String(length=64), nullable=False),
        sa.Column("launch_payload", sa.JSON(), nullable=False),
        sa.Column("scope_summary", sa.String(length=256), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("paused_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_fired_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("next_fire_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        op.f("ix_app_scheduled_task_tasks_owner_id"),
        "app_scheduled_task_tasks",
        ["owner_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_app_scheduled_task_tasks_next_fire_at"),
        "app_scheduled_task_tasks",
        ["next_fire_at"],
        unique=False,
    )
    op.create_table(
        "app_scheduled_task_runs",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("task_id", sa.String(length=32), nullable=False),
        sa.Column("owner_id", sa.String(length=64), nullable=False),
        sa.Column("owner_name", sa.String(length=128), nullable=False),
        sa.Column("task_name", sa.String(length=128), nullable=False),
        sa.Column("planned_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("batch_id", sa.String(length=64), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("duration_ms", sa.Integer(), nullable=True),
        sa.Column("summary", sa.JSON(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["task_id"], ["app_scheduled_task_tasks.id"]),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("task_id", "planned_at", name="uq_schd_run_task_planned"),
    )
    op.create_index(
        op.f("ix_app_scheduled_task_runs_task_id"),
        "app_scheduled_task_runs",
        ["task_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_app_scheduled_task_runs_owner_id"),
        "app_scheduled_task_runs",
        ["owner_id"],
        unique=False,
    )
    op.create_index(
        op.f("ix_app_scheduled_task_runs_batch_id"),
        "app_scheduled_task_runs",
        ["batch_id"],
        unique=False,
    )
    op.create_index("ix_schd_runs_status", "app_scheduled_task_runs", ["status"], unique=False)


def downgrade():
    raise RuntimeError("Restore a verified backup instead of deleting business data")
