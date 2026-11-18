"""merge snapshot exclusion reasons and excluded document table

Revision ID: d316cbfb65e2
Revises: 65c4d137b96f, 07707d4e971f
Create Date: 2026-12-16 17:40:38.178811

Joins two revisions written in parallel from ``5b7e2d91c4a8``:
``65c4d137b96f`` adds the ``excluded_document`` table, ``07707d4e971f``
changes ``snapshot.excluded_documents`` and adds ``review_candidates``. They
touch different tables, so their order does not matter and nothing runs here;
a database at either one upgrades through the other.

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'd316cbfb65e2'
down_revision: Union[str, Sequence[str], None] = ('65c4d137b96f', '07707d4e971f')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
