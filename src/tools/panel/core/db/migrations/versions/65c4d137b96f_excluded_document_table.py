"""excluded document table

Revision ID: 65c4d137b96f
Revises: 5b7e2d91c4a8
Create Date: 2026-12-04 09:46:19.000000

Adds ``excluded_document``, the documents a user excluded by hand: one row per
path of a service, outside Snapshots (ADR-0162). Starts empty - nothing was
excluded by hand before - and touches no Scan table.

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '65c4d137b96f'
down_revision: Union[str, Sequence[str], None] = '5b7e2d91c4a8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        'excluded_document',
        sa.Column('service_id', sa.Integer(), nullable=False),
        sa.Column('path', sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(
            ['service_id'],
            ['service.id'],
            name=op.f('fk_excluded_document_service_id_service'),
            ondelete='CASCADE',
        ),
        sa.PrimaryKeyConstraint(
            'service_id', 'path', name=op.f('pk_excluded_document')
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_table('excluded_document')
