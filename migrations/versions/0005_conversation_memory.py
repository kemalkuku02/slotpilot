"""Store conversation memory and separate urgency from manual ownership."""

import sqlalchemy as sa
from alembic import op

revision = "0005_conversation_memory"
down_revision = "0004_google_busy_blocks"
branch_labels = None
depends_on = None


def upgrade():
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("conversations")}
    if "urgent" not in columns:
        op.add_column("conversations", sa.Column("urgent", sa.Boolean(), nullable=False, server_default=sa.false()))
        op.execute(sa.text("UPDATE conversations SET urgent = true, status = 'BOT' WHERE status = 'URGENT_HUMAN'"))
    if "memory" not in columns:
        op.add_column("conversations", sa.Column("memory", sa.Text()))
    if "memory_through_id" not in columns:
        op.add_column("conversations", sa.Column("memory_through_id", sa.Integer()))


def downgrade():
    with op.batch_alter_table("conversations") as batch:
        batch.drop_column("memory_through_id")
        batch.drop_column("memory")
        batch.drop_column("urgent")
