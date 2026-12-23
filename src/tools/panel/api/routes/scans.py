"""Scan launch, job status, snapshot activation and exclusion endpoints."""

from __future__ import annotations

import logging

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from tools.panel.api.auth import Identity, require_worker
from tools.panel.api.deps import get_db
from tools.panel.api.routes.scan_read import listed_documents, snapshot_history
from tools.panel.api.schemas import (
    ActivateSnapshotRequest,
    DocumentExclusionRequest,
    ExcludeRequest,
    JobResponse,
    ScanRequest,
    SnapshotsResponse,
    StartScanResponse,
)
from tools.panel.core.db.base import violated_constraint
from tools.panel.core.db.models import (
    TERMINAL_JOB_STATUSES,
    DocumentRecord,
    ExcludedDocument,
    ExcludedService,
    JobKind,
    JobStatus,
    RepositoryScanJob,
    Service,
    Snapshot,
)
from tools.panel.core.jobs import run_scan_job, terminate_job
from tools.panel.core.layout import switch_active_snapshot, unbind_endpoint

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post(
    "/scan/services/{repo:path}/rescan",
    status_code=202,
    response_model=StartScanResponse,
)
def start_scan(
    repo: str,
    body: ScanRequest,
    background_tasks: BackgroundTasks,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> StartScanResponse:
    """Queue a scan Job for an existing Service and schedule it in the background.

    The Job is created ``queued`` and committed before scheduling; the Job ID is
    returned immediately without waiting for the scan.

    An excluded Service is a ``409``. The Service row is locked for the whole
    check so this cannot interleave with ``exclude_service``: without the lock
    both could read "not excluded yet" and commit, leaving a scan running
    against a service the operator had just hidden.
    """
    service = _locked_service_or_404(db, repo)
    _reject_ineligible(service)
    if _exclusion_of(db, service) is not None:
        raise HTTPException(
            status_code=409,
            detail=f"Service {repo} is excluded from scanning",
        )

    job = RepositoryScanJob(
        service_id=service.id,
        kind=JobKind.scan,
        status=JobStatus.queued,
        initiated_by=identity.name,
    )
    db.add(job)
    try:
        db.commit()
    except IntegrityError as exc:
        # uq_active_scan_job_per_service: one queued/running scan per service.
        db.rollback()
        active = db.scalar(
            select(RepositoryScanJob)
            .where(
                RepositoryScanJob.service_id == service.id,
                RepositoryScanJob.status.in_((JobStatus.queued, JobStatus.running)),
            )
            .order_by(RepositoryScanJob.id.desc())
        )
        detail = (
            f"Scan job #{active.id} is already {active.status.value} for this service"
            if active is not None
            else "A scan is already queued or running for this service"
        )
        raise HTTPException(status_code=409, detail=detail) from exc
    db.refresh(job)

    background_tasks.add_task(run_scan_job, job.id)
    return StartScanResponse(job_id=job.id)


@router.post(
    "/scan/services/{repo:path}/snapshots/{snapshot_id}/activate",
    response_model=SnapshotsResponse,
)
def activate_snapshot(
    repo: str,
    snapshot_id: int,
    body: ActivateSnapshotRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> SnapshotsResponse:
    """Serve this Service's scan-result views from another of its Snapshots.

    Moves ``active_snapshot_id``: ``latest_snapshot_id`` and the stored
    Snapshots stay as they are, and every view downstream already follows this
    pointer. A resource confirmation the new Snapshot no longer covers - its
    endpoints there differ from the ones it checked - is dropped (ADR-0068), and
    activating the previous Snapshot again does not bring it back. The same goes
    for a kind or name set by hand for an operation whose defaults differ there
    (ADR-0159).
    Re-activating the active Snapshot changes nothing and answers 200.
    An excluded Service is allowed; the caller's identity is logged, not stored.

    Refused with ``409`` while a scan Job is queued or running, whatever the
    request would change: ingest moves the same pointer, so one would silently
    overwrite the other. Terminal Jobs never block. The Service row is locked
    for the check-then-write, as in ``start_scan``.
    """
    service = _locked_service_or_404(db, repo)
    snapshot = db.scalar(
        select(Snapshot).where(
            Snapshot.id == snapshot_id,
            Snapshot.service_id == service.id,
        )
    )
    if snapshot is None:
        raise HTTPException(
            status_code=404,
            detail=f"Snapshot {snapshot_id} not found for service {repo}",
        )

    in_flight = _scan_in_flight(db, service)
    if in_flight is not None:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Scan job #{in_flight.id} is {in_flight.status.value} for this "
                "service; the active snapshot cannot be switched until it finishes"
            ),
        )

    switch_active_snapshot(db, service, snapshot.id)
    db.commit()
    logger.info(
        "service %s: snapshot %s activated by %s", repo, snapshot_id, identity.name
    )
    return snapshot_history(db, service)


@router.post("/scan/services/{repo:path}/exclude", status_code=204)
def exclude_service(
    repo: str,
    body: ExcludeRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> None:
    """Hide a Service from the registry without deleting anything it owns.

    Exclusion is non-destructive: no Job, Snapshot or document row is touched,
    so restoring the Service brings back the same history it had. Only the
    listing endpoints filter it out - the detail endpoints keep answering, so
    the UI can still read an excluded Service in order to restore it.

    A Job already queued or running when this lands is deliberately left alone
    and will ingest its result normally. Killing it would mean either
    discarding a scan that already cost its rate-limit budget, or writing a
    half-ingested Snapshot; the exclusion takes effect from the next launch
    instead, which ``start_scan`` refuses.

    The Service row is locked for the whole check-then-insert, which is what
    makes that refusal reliable - see ``start_scan``.
    """
    service = _locked_service_or_404(db, repo)
    _reject_ineligible(service)
    if _exclusion_of(db, service) is not None:
        raise HTTPException(
            status_code=409,
            detail=f"Service {repo} is already excluded",
        )

    db.add(
        ExcludedService(
            service_id=service.id,
            reason=body.reason,
            excluded_by=identity.name,
        )
    )
    db.commit()


@router.post(
    "/scan/services/{repo:path}/include",
    status_code=204,
    dependencies=[Depends(require_worker)],
)
def include_service(repo: str, db: Session = Depends(get_db)) -> None:
    """Restore an excluded Service to the registry.

    The exclusion row is deleted rather than archived, so no audit trail
    survives a restore - the reason text lives only while the exclusion does.
    Restoring a Service that is not excluded is a ``409`` rather than a silent
    no-op: it tells the caller their request changed nothing.
    """
    service = _locked_service_or_404(db, repo)
    exclusion = _exclusion_of(db, service)
    if exclusion is None:
        raise HTTPException(
            status_code=409,
            detail=f"Service {repo} is not excluded",
        )

    db.delete(exclusion)
    db.commit()


# The suffixes are not ``/documents/exclude`` and ``/documents/include``: a URL
# ending in ``/exclude`` or ``/include`` is also the service route above, with
# ``.../documents`` read as part of ``{repo:path}``.


@router.post("/scan/services/{repo:path}/exclude-document", status_code=204)
def exclude_document(
    repo: str,
    body: DocumentExclusionRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> None:
    """Exclude one document of a Service, by its path (ADR-0147, ADR-0162).

    Takes effect from this response on, with no scan and no new Snapshot
    (ADR-0148): the exclusion is a row outside Snapshots. The Scan documents
    list marks the document from then on, the service's numbers no longer
    count it, and the Generation layout leaves its endpoint out (ADR-0156);
    the resource that showed it loses its confirmation (ADR-0068). Its binding
    to a resource is deleted in the same commit, shown or not (ADR-0158), and
    with it the kind and name set by hand for its operation (ADR-0159). A
    service left with no endpoint leaves the Generation list (ADR-0157).

    Only a document the Scan documents list shows can be excluded - anything
    else is a ``404``, so a mistyped path is never kept as an exclusion nobody
    can see. Excluding it again is a ``409``. A Service excluded from Scan as a
    whole is no exception: its page still answers.
    """
    service = _locked_service_or_404(db, repo)
    listed = db.scalar(
        listed_documents(service)
        .with_only_columns(DocumentRecord.id)
        .where(DocumentRecord.path == body.path)
    )
    if listed is None:
        raise HTTPException(
            status_code=404,
            detail=f"Document {body.path} not found in the active snapshot of {repo}",
        )

    unbind_endpoint(db, service, body.path)
    db.add(ExcludedDocument(service_id=service.id, path=body.path))
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        if violated_constraint(exc) != ExcludedDocument.__table__.primary_key.name:
            raise
        raise HTTPException(
            status_code=409,
            detail=f"Document {body.path} of {repo} is already excluded",
        ) from exc
    logger.info(
        "service %s: document %s excluded by %s", repo, body.path, identity.name
    )


@router.post("/scan/services/{repo:path}/include-document", status_code=204)
def include_document(
    repo: str,
    body: DocumentExclusionRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> None:
    """Cancel the exclusion of one document of a Service (ADR-0151).

    From this response on the Scan documents list no longer marks the document
    at that path, the service's numbers count it again and the Generation
    layout shows its endpoint again, with no scan. Nothing of the layout is
    restored: the exclusion deleted its binding (ADR-0158), so it comes back
    into "unassigned" of its version or into "no version", and every
    confirmation stays. The service is checked against the Generation list
    again (ADR-0157).

    Only the exclusion is needed, not the document: one a rescan removed or
    renamed can still be cancelled. A path that is not excluded is a ``409`` -
    the request changed nothing.
    """
    service = _locked_service_or_404(db, repo)
    cancelled = db.execute(
        delete(ExcludedDocument).where(
            ExcludedDocument.service_id == service.id,
            ExcludedDocument.path == body.path,
        )
    ).rowcount
    if not cancelled:
        raise HTTPException(
            status_code=409,
            detail=f"Document {body.path} of {repo} is not excluded",
        )
    db.commit()
    logger.info(
        "service %s: exclusion of document %s cancelled by %s",
        repo,
        body.path,
        identity.name,
    )


@router.get("/jobs/{job_id}", response_model=JobResponse)
def get_job(job_id: int, db: Session = Depends(get_db)) -> JobResponse:
    """Return one Job's state for frontend polling."""
    job = db.get(RepositoryScanJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return JobResponse.from_job(job)


@router.post(
    "/jobs/{job_id}/cancel",
    response_model=JobResponse,
    dependencies=[Depends(require_worker)],
)
def cancel_job(job_id: int, db: Session = Depends(get_db)) -> JobResponse:
    """Cancel a queued or running Job, returning its terminal state.

    Cancellation is a database-only operation: ``BackgroundTasks`` runs the scan
    in a worker thread that cannot be terminated from outside, so a scan already
    in flight keeps running to completion. What this guarantees is that the Job
    is closed and its result never persisted - the runner re-checks the Job
    before ingesting, and ingest refuses a Job that is no longer running.

    There is no ``cancelled`` status: a cancelled Job is ``failed`` with the
    reason in ``error``, so every consumer that already handles failure handles
    this too, and no persisted status is added that nothing would ever produce.
    Cancelling a Job that already finished is a ``409`` rather than a silent
    no-op - it tells the caller their cancellation changed nothing.
    """
    job = db.get(RepositoryScanJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")

    # terminate_job answers "did I end it?" from the UPDATE itself; re-reading
    # the row to decide would be a race against the runner finishing normally.
    if not terminate_job(job_id, "cancelled by user"):
        # Re-read before reporting: the Job may have reached its terminal state
        # between the load above and the attempt, and naming the stale status
        # would tell the caller something that was never true.
        db.refresh(job)
        raise HTTPException(
            status_code=409,
            detail=f"Job #{job_id} is already {job.status.value}",
        )

    db.refresh(job)  # terminate_job committed in its own session
    return JobResponse.from_job(job)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _locked_service_or_404(db: Session, repo: str) -> Service:
    """Load one Service and hold a row lock on it until the request commits.

    Exclusion state has no unique index to lean on the way active Jobs do -
    ``ExcludedService`` is keyed by ``service_id``, which stops a double insert
    but says nothing about a scan launching at the same moment. Serializing
    every writer on the Service row is what closes that gap, so the check each
    of them makes is still true when it commits.
    """
    service = db.scalar(select(Service).where(Service.repo == repo).with_for_update())
    if service is None:
        raise HTTPException(status_code=404, detail="Service not found")
    return service


def _reject_ineligible(service: Service) -> None:
    """Refuse a Service discovery checked and found to have no API reference.

    ``is False`` and not a falsy test: NULL means discovery has never looked at
    this repository, and those stay scannable and excludable. Collapsing the two
    would lock every hand-registered service out of the panel.
    """
    if service.has_api_ref is False:
        raise HTTPException(
            status_code=409,
            detail=f"Service {service.repo} has no API reference to scan",
        )


def _scan_in_flight(db: Session, service: Service) -> RepositoryScanJob | None:
    """The Service's scan Job that has not reached a terminal state, if any.

    Asked as "not terminal" rather than "queued or running", so a status added
    later is covered until something declares it terminal.
    """
    return db.scalar(
        select(RepositoryScanJob)
        .where(
            RepositoryScanJob.service_id == service.id,
            RepositoryScanJob.kind == JobKind.scan,
            RepositoryScanJob.status.not_in(TERMINAL_JOB_STATUSES),
        )
        .order_by(RepositoryScanJob.id.desc())
    )


def _exclusion_of(db: Session, service: Service) -> ExcludedService | None:
    """Read the Service's exclusion row, if any.

    Queried directly rather than through ``service.exclusion`` so the read is
    a fresh statement under the lock taken above, rather than whatever the
    identity map happens to be holding.
    """
    return db.scalar(
        select(ExcludedService).where(ExcludedService.service_id == service.id)
    )
