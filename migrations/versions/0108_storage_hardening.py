"""Storage hardening: BigInteger file size and partial unique/query indexes."""

import sqlalchemy as sa
from alembic import op

revision = "0108_storage_hardening"
down_revision = "0107_ssh_governance"
branch_labels = depends_on = None


def upgrade():
    op.alter_column(
        "netops_file_metadata",
        "size_bytes",
        existing_type=sa.Integer(),
        type_=sa.BigInteger(),
        existing_nullable=True,
    )

    # Deduplicate any historical active rows before adding partial unique indexes
    # so existing installations migrate cleanly.
    op.execute(
        sa.text(
            """
            WITH ranked AS (
                SELECT id,
                       ROW_NUMBER() OVER (
                           PARTITION BY team_id, user_id
                           ORDER BY created_at DESC NULLS LAST, id DESC
                       ) AS rn
                FROM netops_team_members
                WHERE is_deleted = false
            )
            UPDATE netops_team_members
            SET is_deleted = true
            WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
            """
        )
    )
    op.execute(
        sa.text(
            """
            WITH ranked AS (
                SELECT id,
                       ROW_NUMBER() OVER (
                           PARTITION BY parent_id, name
                           ORDER BY updated_at DESC NULLS LAST, id DESC
                       ) AS rn
                FROM netops_storage_folders
                WHERE parent_id IS NOT NULL AND is_deleted = false
            )
            UPDATE netops_storage_folders AS f
            SET name = LEFT(f.name, 220) || ' (' || r.rn || ')'
            FROM ranked AS r
            WHERE f.id = r.id AND r.rn > 1
            """
        )
    )
    op.execute(
        sa.text(
            """
            WITH ranked AS (
                SELECT id,
                       ROW_NUMBER() OVER (
                           PARTITION BY folder_id, name
                           ORDER BY updated_at DESC NULLS LAST, id DESC
                       ) AS rn
                FROM netops_file_metadata
                WHERE folder_id IS NOT NULL AND is_deleted = false AND status = 'active'
            )
            UPDATE netops_file_metadata AS m
            SET name = LEFT(m.name, 480) || ' (' || r.rn || ')'
            FROM ranked AS r
            WHERE m.id = r.id AND r.rn > 1
            """
        )
    )

    op.create_index(
        "uq_team_member_active",
        "netops_team_members",
        ["team_id", "user_id"],
        unique=True,
        postgresql_where=sa.text("is_deleted = false"),
    )
    op.create_index(
        "uq_storage_folder_parent_name_active",
        "netops_storage_folders",
        ["parent_id", "name"],
        unique=True,
        postgresql_where=sa.text("parent_id IS NOT NULL AND is_deleted = false"),
    )
    op.create_index(
        "uq_file_metadata_folder_name_active",
        "netops_file_metadata",
        ["folder_id", "name"],
        unique=True,
        postgresql_where=sa.text(
            "folder_id IS NOT NULL AND is_deleted = false AND status = 'active'"
        ),
    )
    op.create_index(
        "ix_file_metadata_status_updated",
        "netops_file_metadata",
        ["status", "updated_at"],
        unique=False,
    )
    op.create_index(
        "ix_file_metadata_owner_vis_active",
        "netops_file_metadata",
        ["owner_id", "visibility"],
        unique=False,
        postgresql_where=sa.text("is_deleted = false AND status = 'active'"),
    )


def downgrade():
    op.drop_index("ix_file_metadata_owner_vis_active", table_name="netops_file_metadata")
    op.drop_index("ix_file_metadata_status_updated", table_name="netops_file_metadata")
    op.drop_index("uq_file_metadata_folder_name_active", table_name="netops_file_metadata")
    op.drop_index("uq_storage_folder_parent_name_active", table_name="netops_storage_folders")
    op.drop_index("uq_team_member_active", table_name="netops_team_members")
    op.alter_column(
        "netops_file_metadata",
        "size_bytes",
        existing_type=sa.BigInteger(),
        type_=sa.Integer(),
        existing_nullable=True,
    )
