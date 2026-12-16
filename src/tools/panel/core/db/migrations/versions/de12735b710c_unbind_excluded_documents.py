"""unbind excluded documents

Revision ID: de12735b710c
Revises: 65c4d137b96f
Create Date: 2026-12-16 15:35:50.000000

Deletes every ``resource_endpoint`` row whose path the user excluded in the
same service. From this revision on, an exclusion deletes its path's row in the
same commit (ADR-0158). Rows left by exclusions made before it would otherwise
put an endpoint back into its former resource when the exclusion is cancelled,
not into "unassigned" or "no version". Changes no schema and touches no
confirmation. A resource whose endpoint was excluded while the layout read
showed it lost its confirmation then, and a row the read did not show changes
no set the user checked (ADR-0068).

The number of rows deleted is logged, so the deploy log says how many
bindings went; rendered as SQL (``--sql``) there is no database to count in,
and only the statement is written. The downgrade restores nothing: the deleted
rows are not kept anywhere, and the revision before this one reads the same
layout without them.

"""
import logging
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'de12735b710c'
down_revision: Union[str, Sequence[str], None] = '65c4d137b96f'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

logger = logging.getLogger("alembic.runtime.migration")


def upgrade() -> None:
    """Upgrade schema."""
    statement = sa.text(
        "DELETE FROM resource_endpoint re USING excluded_document ed "
        "WHERE ed.service_id = re.service_id AND ed.path = re.path"
    )
    if context.is_offline_mode():
        op.execute(statement)
        return
    deleted = op.get_bind().execute(statement).rowcount
    logger.info("deleted %d resource_endpoint row(s) of excluded documents", deleted)


def downgrade() -> None:
    """Downgrade schema."""
