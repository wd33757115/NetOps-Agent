"""Manual non-collectable network nodes (WAF, load balancers, web-only appliances)."""

import sqlalchemy as sa
from alembic import op

revision = "topology_0006"
down_revision = "topology_0005"


def upgrade():
    op.create_table(
        "app_topology_manual_nodes",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column(
            "network_id",
            sa.String(32),
            sa.ForeignKey("app_topology_networks.id"),
            nullable=False,
            index=True,
        ),
        sa.Column("owner_id", sa.String(64), nullable=False, index=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("role", sa.String(32), nullable=False, server_default="waf"),
        sa.Column("vendor", sa.String(64)),
        sa.Column("model", sa.String(64)),
        sa.Column("access_mode", sa.String(32), nullable=False, server_default="web_only"),
        sa.Column("deploy_mode", sa.String(32), nullable=False, server_default="attached"),
        sa.Column("management_ip", sa.String(64)),
        sa.Column("mgmt_url", sa.String(256)),
        sa.Column("addresses", sa.JSON(), nullable=False),
        sa.Column("vips", sa.JSON(), nullable=False),
        sa.Column("connections", sa.JSON(), nullable=False),
        sa.Column("notes", sa.Text()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    raise RuntimeError("Restore a verified backup instead of deleting manual topology nodes")
