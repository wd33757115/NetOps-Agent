"""Persist digital-twin standard NETCONF mappings with draft/version lifecycle."""

import sqlalchemy as sa
from alembic import op

revision = "netconf_api_0003"
down_revision = "netconf_api_0002"


def upgrade():
    op.create_table(
        "app_netconf_standard_mappings",
        sa.Column("id", sa.String(120), primary_key=True),
        sa.Column("draft", sa.JSON(), nullable=True),
        sa.Column("draft_by", sa.String(64), nullable=True),
        sa.Column("draft_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("published_version", sa.Integer(), nullable=True),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
    )
    op.create_table(
        "app_netconf_standard_mapping_versions",
        sa.Column("mapping_id", sa.String(120), primary_key=True),
        sa.Column("version", sa.Integer(), primary_key=True),
        sa.Column("body", sa.JSON(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("vendor", sa.String(80), nullable=False),
        sa.Column("platforms", sa.JSON(), nullable=False),
        sa.Column("table_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("published_by", sa.String(64), nullable=False),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("note", sa.String(500), nullable=True),
    )


def downgrade():
    raise RuntimeError("Restore a verified backup instead of deleting history")
