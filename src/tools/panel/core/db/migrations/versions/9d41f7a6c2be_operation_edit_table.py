"""operation edit table

Revision ID: 9d41f7a6c2be
Revises: c3ec83a9a0f5
Create Date: 2026-12-22 10:00:00.000000

Adds ``operation_edit``, the kind and SDK method name a user set by hand for one
operation of a resource (ADR-0126). Starts empty: nothing was edited before.
``resource_endpoint`` gets a unique constraint over its key and its resource,
which its primary key already implies, only so the new table can reference all
three; no row can break it. Autogenerate does not see CHECK constraints
reliably, so they are written by hand.

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '9d41f7a6c2be'
down_revision: Union[str, Sequence[str], None] = 'c3ec83a9a0f5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_unique_constraint(
        'uq_resource_endpoint_path_resource',
        'resource_endpoint',
        ['service_id', 'path', 'resource_id'],
    )
    op.create_table(
        'operation_edit',
        sa.Column('service_id', sa.Integer(), nullable=False),
        sa.Column('path', sa.Text(), nullable=False),
        sa.Column('resource_id', sa.Integer(), nullable=False),
        sa.Column(
            'kind',
            sa.Enum('base', 'custom', name='manual_kind', native_enum=False),
            nullable=True,
        ),
        sa.Column('name', sa.Text(), nullable=True),
        sa.Column('edited_by', sa.String(length=255), nullable=False),
        sa.Column('edited_at', sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            "kind IN ('base', 'custom')",
            name=op.f('ck_operation_edit_kind_valid'),
        ),
        sa.CheckConstraint(
            "name ~ '^[a-z][a-z0-9_]*$'",
            name=op.f('ck_operation_edit_name_is_method_name'),
        ),
        sa.CheckConstraint(
            'kind IS NOT NULL OR name IS NOT NULL',
            name=op.f('ck_operation_edit_edits_something'),
        ),
        sa.ForeignKeyConstraint(
            ['service_id', 'path', 'resource_id'],
            [
                'resource_endpoint.service_id',
                'resource_endpoint.path',
                'resource_endpoint.resource_id',
            ],
            name='fk_operation_edit_resource_endpoint',
            ondelete='CASCADE',
        ),
        sa.PrimaryKeyConstraint(
            'service_id', 'path', name=op.f('pk_operation_edit')
        ),
    )
    op.create_index(
        op.f('ix_operation_edit_resource_id'),
        'operation_edit',
        ['resource_id'],
        unique=False,
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index(op.f('ix_operation_edit_resource_id'), table_name='operation_edit')
    op.drop_table('operation_edit')
    op.drop_constraint(
        'uq_resource_endpoint_path_resource', 'resource_endpoint', type_='unique'
    )
