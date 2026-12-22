"""merge snapshot exclusion reasons and unbind excluded documents

Revision ID: 0d53149aaf05
Revises: d316cbfb65e2, de12735b710c
Create Date: 2026-12-17 14:01:20.995010

Joins ``d316cbfb65e2`` (the snapshot exclusion reasons, merged with the
``excluded_document`` table) and ``de12735b710c``, which deletes the
``resource_endpoint`` rows of excluded paths. Both follow ``65c4d137b96f`` and
touch different tables, so nothing runs here. A new merge rather than a
re-pointed ``d316cbfb65e2``: a database already at that revision would
otherwise count ``de12735b710c`` as applied and never run its cleanup.

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '0d53149aaf05'
down_revision: Union[str, Sequence[str], None] = ('d316cbfb65e2', 'de12735b710c')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
