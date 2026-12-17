"""Which documents of a service the user excluded by hand (ADR-0162), and
what the Snapshots count without them (ADR-0148, ADR-0154).

A document is excluded by its path in the service repository, whichever
Snapshot is active (ADR-0149, ADR-0150). This is not the scanner's exclusion
by ``excluded_segments``, which ``Snapshot.excluded_documents`` records
(ADR-0154).
"""

from __future__ import annotations

import dataclasses
import logging
import threading
from collections import defaultdict
from collections.abc import Iterable, Sequence
from datetime import datetime
from typing import Any

from sqlalchemy import ColumnElement, Select, and_, select
from sqlalchemy.orm import Session, undefer

from tools.panel.core.analytics import (
    AnalyticsMismatch,
    DocumentAnalytics,
    analyze_document,
    analyze_snapshot,
    document_from_payload,
)
from tools.panel.core.db.models import (
    DocumentRecord,
    ExcludedDocument,
    Service,
    Snapshot,
)
from tools.panel.core.service_state import SnapshotFigures
from tools.shared.ir import Document

logger = logging.getLogger(__name__)

#: A Snapshot, by id and creation time.
type _Key = tuple[int, datetime]

#: Figures already worked out, so a read that comes back - every few seconds,
#: under ADR-0076 - loads no payload: per Snapshot, the excluded paths they
#: were worked out for and the numbers. A Snapshot's result never changes
#: (only ``last_scanned_at`` moves, and no figure reads it), so an entry is
#: true while its paths are the ones excluded now, under the rules that made
#: it, which live in this process; other paths replace it. ``created_at``
#: keeps a recreated database, whose ids start again, from reusing another
#: Snapshot's entry.
#:
#: One entry per Snapshot read while it had an excluded document - kept once
#: its exclusions are all cancelled, for when they come back - and no other
#: bound: Snapshots are never deleted, and a cap below that number would make
#: a read of more of them than it holds - a service's history, read in the
#: same order every time - lose each entry before its next read, and miss on
#: all.
_cache: dict[_Key, tuple[frozenset[str], dict[str, Any]]] = {}
_cache_lock = threading.Lock()


def excluded_path_query(service: Service) -> Select[tuple[str]]:
    """The paths of the documents of ``service`` the user excluded by hand, as a
    query to filter by (``DocumentRecord.path.in_(...)``).

    Read from the exclusion rows alone: a path is listed whether or not the
    active Snapshot holds a document at it, so the exclusion is there for any
    Snapshot that becomes active.
    """
    return select(ExcludedDocument.path).where(
        ExcludedDocument.service_id == service.id
    )


def snapshot_figures(
    db: Session, snapshots: Iterable[Snapshot | None]
) -> dict[int, SnapshotFigures]:
    """The figures of each of ``snapshots``, by id, without the documents the
    user excluded (:class:`SnapshotFigures`).

    One statement reads which documents of them are excluded - their paths,
    no payload. A Snapshot with nothing excluded is served its stored numbers.
    One with exclusions is served its stored numbers less what the excluded
    documents count; those documents' payloads are loaded the first time a
    Snapshot is read with its current exclusions, and the result is kept
    (``_cache``, one entry per Snapshot), so a read that comes back costs that
    one statement only until the exclusions change.

    When the stored numbers do not fit what the excluded documents count now
    (:func:`_check_rules`), the Snapshot was rolled up by older rules, and that
    Snapshot is rolled up again from every document it keeps, with today's
    rules, rather than served a difference of two rule sets. That too happens
    once per Snapshot until its exclusions change.

    Every stored payload must load, as for every other read of one (the
    documents list, export, activation): the registry, summary and attention
    read the figures of every service at once, so a payload that no longer
    loads fails them all. What keeps an older payload loadable is the IR's own
    compatibility (``DOCUMENT_SCHEMA_VERSION`` in the glossary).

    :param snapshots: The Snapshots to read; ``None`` entries are skipped, so a
        service's pointers can be passed as they are.
    """
    by_id = {snapshot.id: snapshot for snapshot in snapshots if snapshot is not None}
    if not by_id:
        return {}
    excluded: dict[int, dict[str, int]] = defaultdict(dict)
    listed: dict[int, int] = defaultdict(int)
    for snapshot_id, path, document_id, is_listed in db.execute(
        _excluded_documents(by_id)
    ):
        excluded[snapshot_id][path] = document_id
        listed[snapshot_id] += is_listed
    return {
        snapshot_id: (
            dataclasses.replace(
                _without(db, snapshot, excluded[snapshot_id]),
                manually_excluded=listed[snapshot_id],
            )
            if excluded[snapshot_id]
            else SnapshotFigures.stored(snapshot)
        )
        for snapshot_id, snapshot in by_id.items()
    }


#: Whether a document is one the Scan documents list shows: it carries a scan
#: status. Read by that list (``listed_documents``) and by the count of the
#: rows it marks excluded (``SnapshotFigures.manually_excluded``), so the
#: registry's number cannot drift from what the list shows.
LISTED_DOCUMENT: ColumnElement[bool] = DocumentRecord.overall_status.is_not(None)


def _excluded_documents(
    snapshots: dict[int, Snapshot],
) -> Select[tuple[int, str, int, bool]]:
    """``(snapshot_id, path, id, listed)`` of each excluded document of
    ``snapshots``: ``listed`` when the documents list shows it
    (:data:`LISTED_DOCUMENT`)."""
    return (
        select(
            DocumentRecord.snapshot_id,
            DocumentRecord.path,
            DocumentRecord.id,
            LISTED_DOCUMENT,
        )
        .join(Snapshot, Snapshot.id == DocumentRecord.snapshot_id)
        .join(
            ExcludedDocument,
            and_(
                ExcludedDocument.service_id == Snapshot.service_id,
                ExcludedDocument.path == DocumentRecord.path,
            ),
        )
        .where(DocumentRecord.snapshot_id.in_(snapshots))
    )


def _without(
    db: Session, snapshot: Snapshot, excluded: dict[str, int]
) -> SnapshotFigures:
    """The figures of ``snapshot`` without the documents ``excluded`` names,
    path to document id - from ``_cache`` when they were worked out before for
    these paths."""
    key = (snapshot.id, snapshot.created_at)
    paths = frozenset(excluded)
    with _cache_lock:
        kept = _cache.get(key)
    numbers = kept[1] if kept is not None and kept[0] == paths else None
    if numbers is None:
        figures = _work_out(db, snapshot, list(excluded.values()))
        numbers = {
            field.name: getattr(figures, field.name)
            for field in dataclasses.fields(SnapshotFigures)
            if field.name not in ("snapshot", "manually_excluded")
        }
        with _cache_lock:
            _cache[key] = (paths, numbers)
    return SnapshotFigures(snapshot=snapshot, **numbers)


def _work_out(
    db: Session, snapshot: Snapshot, document_ids: list[int]
) -> SnapshotFigures:
    records = db.scalars(
        select(DocumentRecord)
        .options(undefer(DocumentRecord.payload))
        .where(DocumentRecord.id.in_(document_ids))
    ).all()
    documents = [document_from_payload(record.payload) for record in records]
    try:
        _check_rules(records, documents)
        return SnapshotFigures.without(snapshot, analyze_snapshot(documents))
    except AnalyticsMismatch as exc:
        logger.info(
            "snapshot %s: rolled up again without its excluded documents (%s)",
            snapshot.id,
            exc,
        )
    kept = db.scalars(
        select(DocumentRecord)
        .options(undefer(DocumentRecord.payload))
        .where(
            DocumentRecord.snapshot_id == snapshot.id,
            DocumentRecord.id.not_in(document_ids),
        )
    )
    return SnapshotFigures.counted(
        snapshot, analyze_snapshot([document_from_payload(r.payload) for r in kept])
    )


def _check_rules(
    records: Sequence[DocumentRecord], documents: Sequence[Document]
) -> None:
    """Refuse to subtract documents the rules now measure otherwise than ingest
    did.

    Each document row keeps what ingest measured of it - status, completeness,
    issue count (:class:`DocumentAnalytics`). When today's rules measure one
    excluded document differently, the stored roll-up counted it differently
    too, and subtracting today's measure could leave a wrong count that is not
    below zero, so :func:`subtract_analytics` would not notice. What this
    cannot see is a change in how the roll-up alone weighs documents it
    measures the same (the weight of a partial one in ``usable_documents``,
    say): no row records that.

    :raises AnalyticsMismatch: For the first document measured differently.
    """
    for record, document in zip(records, documents, strict=True):
        stored = DocumentAnalytics(
            overall_status=record.overall_status,
            completeness=record.completeness,
            issues_count=record.issues_count,
        )
        now = analyze_document(document)
        if now != stored:
            raise AnalyticsMismatch(
                f"{record.path}: stored {stored.model_dump()}, now {now.model_dump()}"
            )
