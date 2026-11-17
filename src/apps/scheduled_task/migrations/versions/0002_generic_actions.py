"""通用动作化：launch_payload → params + action_id；batch_id → origin_ref。

调度器不再绑定巡检：任务引用注册表动作（<app>.<action>），参数为属主动作
模型校验后的不透明载荷；执行引用由属主动作的 status_query 回填。

存量数据说明：上线时库内仅一条已删除的烟测任务与其完成投影，新列以
server_default 兜底（动作=巡检派发、参数为空）；launch_payload 原值随列
移除，对已删除任务无业务影响。batch_alter_table 保证 SQLite（迁移单测）
与 PostgreSQL（生产）都能执行。
"""

import sqlalchemy as sa
from alembic import op

revision = "scheduled_task_0002"
down_revision = "scheduled_task_0001"


def upgrade():
    with op.batch_alter_table("app_scheduled_task_tasks") as batch:
        batch.add_column(
            sa.Column(
                "action_id",
                sa.String(length=96),
                nullable=False,
                server_default="inspection.launch_production",
            )
        )
        batch.add_column(
            sa.Column("params", sa.JSON(), nullable=False, server_default="{}")
        )
        batch.drop_column("launch_payload")
    op.create_index(
        op.f("ix_app_scheduled_task_tasks_action_id"),
        "app_scheduled_task_tasks",
        ["action_id"],
        unique=False,
    )

    with op.batch_alter_table("app_scheduled_task_runs") as batch:
        batch.add_column(
            sa.Column("action_id", sa.String(length=96), nullable=False, server_default="")
        )
        batch.alter_column("batch_id", new_column_name="origin_ref")


def downgrade():
    raise RuntimeError("Restore a verified backup instead of deleting business data")
