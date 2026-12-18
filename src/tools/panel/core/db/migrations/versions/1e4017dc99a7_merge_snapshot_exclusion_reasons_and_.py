"""merge snapshot exclusion reasons and unconfirm excluded endpoints

Revision ID: 1e4017dc99a7
Revises: 0d53149aaf05, c3ec83a9a0f5
Create Date: 2026-12-18 16:54:45.791546

Joins ``0d53149aaf05`` (the snapshot exclusion reasons, merged with the
manual-exclusion revisions) and ``c3ec83a9a0f5``, which drops the stale
confirmations of resources whose endpoints were excluded. Both follow
``de12735b710c`` and touch different tables, so nothing runs here. A new
merge rather than a re-pointed ``0d53149aaf05``: a database already at that
revision would otherwise count ``c3ec83a9a0f5`` as applied and keep the stale
confirmations.

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '1e4017dc99a7'
down_revision: Union[str, Sequence[str], None] = ('0d53149aaf05', 'c3ec83a9a0f5')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
