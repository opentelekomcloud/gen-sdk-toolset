import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase

NAMING_CONVENTION = {
    "ix": "ix_%(table_name)s_%(column_0_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    metadata = sa.MetaData(naming_convention=NAMING_CONVENTION)


#: The largest id a PostgreSQL ``integer`` column holds.
_MAX_ID = 2**31 - 1


def can_be_id(value: int) -> bool:
    """Whether a row can have this id.

    A request can name any number, and PostgreSQL refuses one above its
    ``integer`` instead of finding nothing: a ``500`` for what is a ``404``.
    """
    return 0 < value <= _MAX_ID


def can_be_text(value: str) -> bool:
    """Whether a text column can hold this: PostgreSQL refuses a NUL character,
    in a comparison too, as :func:`can_be_id` says of a number."""
    return "\x00" not in value


def violated_constraint(error: IntegrityError) -> str | None:
    """The name of the constraint the database reported broken, if it said.

    Read from the PostgreSQL error's diagnostics, which psycopg and psycopg2
    both expose as ``diag.constraint_name``, so a caller compares names rather
    than the error classes of one driver.
    """
    diagnostics = getattr(error.orig, "diag", None)
    return getattr(diagnostics, "constraint_name", None)
