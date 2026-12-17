"""What a Service looks like right now, derived from its Jobs and Snapshots.

The panel's read endpoints all answer the same underlying question - is this
service scanned, scanning, stale or broken - so the rules live here once, in
domain terms, instead of being re-derived per endpoint in the HTTP layer.

Nothing here queries the database: it reads the ORM relationships the caller
already loaded, and the :class:`SnapshotFigures` the caller read for them
(:func:`tools.panel.core.document_exclusion.snapshot_figures`), and it never
writes.
"""

from __future__ import annotations

import enum
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from tools.panel.core.analytics import SnapshotAnalytics, subtract_analytics
from tools.panel.core.db.models import (
    JobKind,
    JobStatus,
    RepositoryScanJob,
    Service,
    Snapshot,
)

_ACTIVE_STATUSES = (JobStatus.queued, JobStatus.running)


class ScanStatus(enum.StrEnum):
    """How completely the panel managed to read a service.

    This is a statement about the scan, not about the documentation. A document
    full of malformed tables that we nevertheless read end to end leaves the
    service ``scanned``; its quality is reported separately as the clean-document
    share. ``partial`` means something stayed unread: a document we could not
    interpret at all, or parameter rows we could not recognize.
    """

    scanned = "scanned"
    partial = "partial"
    failed = "failed"
    not_scanned = "not_scanned"
    scanning = "scanning"


class RescanReason(enum.StrEnum):
    """Why the panel suggests rescanning, in priority order.

    Documents that came out partial are deliberately not a reason: the same
    commit scanned by the same scanner produces the same result, so offering a
    rescan would promise a change that cannot happen. Partial documents are a
    documentation problem, and the panel reports them as one.
    """

    retry = "retry"
    version = "version"
    drift = "drift"


@dataclass(frozen=True)
class SnapshotFigures:
    """A Snapshot's numbers as the panel counts them: without the documents the
    user excluded by hand (ADR-0148, ADR-0154).

    The Snapshot row keeps the numbers ingest stored, whatever is excluded
    later - a Snapshot is not rewritten. These are what every read serves
    instead: the stored ones for a Snapshot with nothing excluded, otherwise
    the stored ones less what the excluded documents count, so an exclusion and
    its undo show at once, with no scan. Same names as the ``Snapshot`` columns
    and ``analytics`` they stand in for.
    """

    snapshot: Snapshot
    documents_total: int
    endpoints_total: int
    non_endpoint_documents: int
    issues_total: int
    ok_count: int
    partial_count: int
    failed_count: int
    unsupported_count: int
    completeness: float | None
    analytics: dict[str, Any]
    #: How many of its documents that carry a scan status the user excluded:
    #: the rows the Scan documents list marks (ADR-0152). Tells "nothing
    #: counted because everything is excluded" from "nothing found".
    manually_excluded: int = 0

    @classmethod
    def stored(cls, snapshot: Snapshot) -> SnapshotFigures:
        """The figures of a Snapshot with no document excluded: its own."""
        return cls(
            snapshot=snapshot,
            documents_total=snapshot.documents_total,
            endpoints_total=snapshot.endpoints_total,
            non_endpoint_documents=snapshot.non_endpoint_documents,
            issues_total=snapshot.issues_total,
            ok_count=snapshot.ok_count,
            partial_count=snapshot.partial_count,
            failed_count=snapshot.failed_count,
            unsupported_count=snapshot.unsupported_count,
            completeness=snapshot.completeness,
            analytics=snapshot.analytics,
        )

    @classmethod
    def without(cls, snapshot: Snapshot, removed: SnapshotAnalytics) -> SnapshotFigures:
        """The figures of ``snapshot`` less the documents ``removed`` counts.

        :param snapshot: The Snapshot, with its stored numbers.
        :param removed: The analytics of its excluded documents.
        :raises tools.panel.core.analytics.AnalyticsMismatch: When the stored
            numbers do not hold what ``removed`` counts (see
            :func:`subtract_analytics`).
        """
        analytics = subtract_analytics(snapshot.analytics, removed)
        columns = subtract_analytics(
            {
                "documents_total": snapshot.documents_total,
                "endpoints_total": snapshot.endpoints_total,
                "non_endpoint_documents": snapshot.non_endpoint_documents,
                "issues_total": snapshot.issues_total,
                "ok_count": snapshot.ok_count,
                "partial_count": snapshot.partial_count,
                "failed_count": snapshot.failed_count,
                "unsupported_count": snapshot.unsupported_count,
            },
            removed,
        )
        return cls(
            snapshot=snapshot,
            **columns,
            # ingest stores the column and the analytics value alike
            completeness=analytics["completeness"],
            analytics=analytics,
        )

    @classmethod
    def counted(cls, snapshot: Snapshot, kept: SnapshotAnalytics) -> SnapshotFigures:
        """The figures of ``snapshot`` rolled up again from the documents it keeps.

        :param snapshot: The Snapshot.
        :param kept: The analytics of its documents that are not excluded.
        """
        return cls(
            snapshot=snapshot,
            documents_total=kept.documents_total,
            endpoints_total=kept.endpoints_total,
            non_endpoint_documents=kept.non_endpoint_documents,
            issues_total=kept.issues_total,
            ok_count=kept.ok_count,
            partial_count=kept.partial_count,
            failed_count=kept.failed_count,
            unsupported_count=kept.unsupported_count,
            completeness=kept.completeness,
            analytics=kept.model_dump(mode="json"),
        )


@dataclass(frozen=True)
class ServiceState:
    """The derived view of one Service, shared by every read endpoint."""

    scan_status: ScanStatus
    rescan_reason: RescanReason | None
    docs_changed: bool
    active_snapshot: Snapshot | None
    latest_snapshot: Snapshot | None
    #: The numbers of ``active_snapshot`` as the panel counts them, without the
    #: excluded documents: what every metric of the service is read from. Its
    #: ``endpoints_total`` is the endpoints of the documents not excluded.
    active_figures: SnapshotFigures | None
    #: The same for ``latest_snapshot``.
    latest_figures: SnapshotFigures | None
    #: The queued or running scan job, when one exists.
    active_job: RepositoryScanJob | None
    #: The most recent job, whatever its state - the source of `error`.
    last_job: RepositoryScanJob | None


def derive_service_state(
    service: Service,
    *,
    scanner_version: str,
    figures: Mapping[int, SnapshotFigures],
) -> ServiceState:
    """Return the current state of ``service``.

    :param service: A Service with its jobs and snapshot pointers loaded.
    :param scanner_version: The scanner version running now, to spot
        snapshots produced by an older one.
    :param figures: The figures of the service's active and latest Snapshots,
        by Snapshot id, as
        :func:`tools.panel.core.document_exclusion.snapshot_figures` reads
        them. Required, so no read can serve the stored numbers by forgetting
        the exclusions.
    """
    last_job = _last_job(service)
    active_job = _active_scan_job(service)
    snapshot = service.active_snapshot
    active_figures = None if snapshot is None else figures[snapshot.id]
    latest = service.latest_snapshot

    docs_changed = _docs_changed(service, snapshot)
    scan_status = _scan_status(active_figures, active_job=active_job, last_job=last_job)

    return ServiceState(
        scan_status=scan_status,
        rescan_reason=_rescan_reason(
            snapshot,
            last_job=last_job,
            scan_status=scan_status,
            docs_changed=docs_changed,
            scanner_version=scanner_version,
        ),
        docs_changed=docs_changed,
        active_snapshot=snapshot,
        latest_snapshot=latest,
        active_figures=active_figures,
        latest_figures=None if latest is None else figures[latest.id],
        active_job=active_job,
        last_job=last_job,
    )


def _docs_changed(service: Service, snapshot: Snapshot | None) -> bool:
    # Only a HEAD read after the latest scan that confirmed the snapshot counts.
    if snapshot is None or service.head_commit is None:
        return False
    head_checked_at = service.head_checked_at
    confirmed_at = max(
        (
            job.started_at
            for job in service.jobs
            if job.result_snapshot_id == snapshot.id and job.started_at is not None
        ),
        default=None,
    )
    if head_checked_at is None or confirmed_at is None:
        return False
    return (
        head_checked_at > confirmed_at and service.head_commit != snapshot.commit_hash
    )


def status_documents(snapshot: SnapshotFigures) -> int:
    """Documents that carry a scan status - the sum of the overall breakdown.

    Deliberately not ``documents_total``: pages that are not API documents have
    no status and are reported on their own, never folded into one they never
    had.

    :param snapshot: The figures of the snapshot to count.
    """
    return (
        snapshot.ok_count
        + snapshot.partial_count
        + snapshot.failed_count
        + snapshot.unsupported_count
    )


def clean_endpoint_share(snapshot: SnapshotFigures) -> float | None:
    """How much of this documentation a generator can use, 0..1.

    Documents are weighted rather than counted: clean 1, degraded 0.5, and 0
    for the ones we could not interpret at all - a document with one awkward
    table is not worth the same as one we cannot read, and neither is worth
    zero. Diagnostics about our own shortfall, and anything found in an example
    section, are excluded: neither says whether the endpoint can be generated.
    ``None`` when the snapshot has no document with a status: unknown, not
    zero.

    :param snapshot: The figures of the snapshot to measure.
    """
    total = status_documents(snapshot)
    if total == 0:
        return None
    usable = snapshot.analytics.get("usable_documents")
    if usable is None:
        # Ingested before documents were weighted; the clean count is the
        # closest honest answer that snapshot can give.
        usable = snapshot.analytics.get("documentation_clean", snapshot.ok_count)
    return usable / total


def read_in_full_share(snapshot: SnapshotFigures) -> float | None:
    """Share of documents the scanner read end to end.

    The honest answer to "how well did we do": ``Snapshot.completeness`` only
    measures parameter rows, so it happily reports 100% for a document whose
    example section was never read. ``None`` when nothing carries a status.

    :param snapshot: The figures of the snapshot to measure.
    """
    total = status_documents(snapshot)
    if total == 0:
        return None
    read = snapshot.analytics.get("read_in_full")
    if read is None:
        return None  # ingested before this was counted: unknown, not 100%
    return read / total


def unread_documents(snapshot: SnapshotFigures) -> int:
    """Documents where something stayed unread - our gap, not the docs'.

    :param snapshot: The figures of the snapshot to inspect.
    """
    return snapshot.analytics.get("unread_documents", 0)


def failed_job(state: ServiceState) -> RepositoryScanJob | None:
    """The last job, but only while it is the failure the UI should surface.

    A failed job is a warning, not a data-loss state: the service keeps serving
    its active snapshot. The next successful scan replaces the last job and
    the warning disappears with it.
    """
    job = state.last_job
    if job is None or job.status is not JobStatus.failed:
        return None
    return job


def in_generation_list(state: ServiceState) -> bool:
    """Whether the service belongs on the Generation list.

    It does when its active snapshot has at least one endpoint of a document
    the user did not exclude: then there is something to generate, since an
    excluded one leaves the layout (ADR-0157, ADR-0156). Read from
    ``active_figures``, so excluding every endpoint document takes the service
    off the list with no scan, and cancelling one of those exclusions checks it
    again. The active snapshot, not the latest one - it is the
    result the panel stands behind, and an operator may have pinned an older
    one. So a running scan never moves a service on or off the list (the active
    snapshot does not change while it runs), and neither does a failed one (it
    stores no snapshot).

    The exclusion of a whole service is not checked here: an excluded service
    is already outside the set every list is built from (``all_services`` in
    the read routes, ADR-0043), whatever its documents.

    :param state: The derived state of one service.
    """
    figures = state.active_figures
    return figures is not None and figures.endpoints_total > 0


def _last_job(service: Service) -> RepositoryScanJob | None:
    if not service.jobs:
        return None
    return max(service.jobs, key=lambda job: (job.created_at, job.id))


def _active_scan_job(service: Service) -> RepositoryScanJob | None:
    active = [
        job
        for job in service.jobs
        if job.kind is JobKind.scan and job.status in _ACTIVE_STATUSES
    ]
    if not active:
        return None
    # uq_active_scan_job_per_service allows at most one; take the newest anyway.
    return max(active, key=lambda job: (job.created_at, job.id))


def _scan_status(
    snapshot: SnapshotFigures | None,
    *,
    active_job: RepositoryScanJob | None,
    last_job: RepositoryScanJob | None,
) -> ScanStatus:
    if active_job is not None:
        return ScanStatus.scanning
    if snapshot is None:
        if last_job is not None and last_job.status is JobStatus.failed:
            return ScanStatus.failed
        return ScanStatus.not_scanned
    if snapshot.failed_count or snapshot.unsupported_count:
        return ScanStatus.partial  # documents we could not interpret at all
    if unread_documents(snapshot):
        return ScanStatus.partial  # content we saw and could not read
    if snapshot.completeness is not None and snapshot.completeness < 1:
        return ScanStatus.partial  # parameter rows we could not recognize
    return ScanStatus.scanned


def _rescan_reason(
    snapshot: Snapshot | None,
    *,
    last_job: RepositoryScanJob | None,
    scan_status: ScanStatus,
    docs_changed: bool,
    scanner_version: str,
) -> RescanReason | None:
    """Priority order: retry, then version, then drift."""
    if scan_status is ScanStatus.scanning:
        return None
    if last_job is not None and last_job.status is JobStatus.failed:
        return RescanReason.retry
    if snapshot is None:
        return None
    if snapshot.scanner_version != scanner_version:
        return RescanReason.version
    if docs_changed:
        return RescanReason.drift
    return None
