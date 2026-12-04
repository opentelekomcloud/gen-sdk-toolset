"""Which documents of a service the user excluded by hand (ADR-0162).

A document is excluded by its path in the service repository, whichever
Snapshot is active (ADR-0149, ADR-0150). This is not the scanner's exclusion
by ``excluded_segments``, which ``Snapshot.excluded_documents`` records
(ADR-0154).
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from tools.panel.core.db.models import ExcludedDocument, Service


def excluded_paths(db: Session, service: Service) -> set[str]:
    """The paths of the documents of ``service`` the user excluded by hand.

    Read from the exclusion rows alone: a path is listed whether or not the
    active Snapshot holds a document at it, so the exclusion is there for any
    Snapshot that becomes active. Nothing calls it yet: reading the active
    Snapshot without these documents is ISS-0140 and ISS-0141.
    """
    return set(
        db.scalars(
            select(ExcludedDocument.path).where(
                ExcludedDocument.service_id == service.id
            )
        )
    )
