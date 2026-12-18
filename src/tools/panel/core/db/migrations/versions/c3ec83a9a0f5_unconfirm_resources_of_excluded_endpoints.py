"""unconfirm resources of excluded endpoints

Revision ID: c3ec83a9a0f5
Revises: de12735b710c
Create Date: 2026-12-17 17:57:08.699287

Drops the confirmation of every confirmed resource of a service that has an
excluded document which is an endpoint of the service's active Snapshot.

Exclusions stored before ISS-0140 kept the confirmation of the resource that
showed the endpoint, and de12735b710c then deleted the endpoint's binding
without dropping it. Such a resource stays confirmed for a set of endpoints
that is no longer there (ADR-0068). With the binding gone, nothing stored says
which resource of the service held the endpoint: ``excluded_document`` keeps no
time and no resource. So every confirmed resource of such a service loses its
confirmation - those that never held the endpoint, and those confirmed again
since with the endpoint already hidden, too. Confirming again is one click; a
confirmation of a set that is no longer there is a wrong number. A path only
an older Snapshot holds was not shown, so it drops nothing, nor does a service
without an active Snapshot. From ISS-0143 on, an exclusion drops the
confirmation itself (``unbind_endpoint``), so this runs once and changes no
schema.

The number of confirmations dropped is logged, so the deploy log says what
went; rendered as SQL (``--sql``) there is no database to count in, and only
the statement is written. The downgrade restores nothing: the confirmations
are not kept anywhere, and an unconfirmed resource is a state the revision
before this one reads as well.

"""
import logging
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'c3ec83a9a0f5'
down_revision: Union[str, Sequence[str], None] = 'de12735b710c'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

logger = logging.getLogger("alembic.runtime.migration")


def upgrade() -> None:
    """Upgrade schema."""
    statement = sa.text(
        "UPDATE resource r SET confirmed_by = NULL, confirmed_at = NULL "
        "WHERE r.confirmed_by IS NOT NULL AND EXISTS ("
        "SELECT 1 FROM excluded_document ed "
        "JOIN service s ON s.id = ed.service_id "
        "JOIN document d ON d.snapshot_id = s.active_snapshot_id "
        "AND d.path = ed.path AND d.kind = 'endpoint' "
        "WHERE ed.service_id = r.service_id)"
    )
    if context.is_offline_mode():
        op.execute(statement)
        return
    unconfirmed = op.get_bind().execute(statement).rowcount
    logger.info(
        "dropped the confirmation of %d resource(s) in services with an "
        "excluded endpoint",
        unconfirmed,
    )


def downgrade() -> None:
    """Downgrade schema."""
