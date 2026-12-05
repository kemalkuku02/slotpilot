"""Persist busy time from the connected Google Calendar."""

import sqlalchemy as sa
from alembic import op

revision = "0004_google_busy_blocks"
down_revision = "0003_calendar_outbox_retries"
branch_labels = None
depends_on = None


def upgrade():
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if "google_busy_blocks" not in tables:
        op.create_table(
            "google_busy_blocks",
            sa.Column("calendar_key", sa.String(64), primary_key=True),
            sa.Column("event_id", sa.String(1024), primary_key=True),
            sa.Column("title", sa.String(200), nullable=False),
            sa.Column("specialist_id", sa.String(80), nullable=True),
            sa.Column("start_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("end_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index("ix_google_busy_range", "google_busy_blocks", ["calendar_key", "start_at", "end_at"])
    if "google_sync_state" not in tables:
        op.create_table(
            "google_sync_state",
            sa.Column("calendar_key", sa.String(64), primary_key=True),
            sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
        )


def downgrade():
    op.drop_table("google_sync_state")
    op.drop_table("google_busy_blocks")
