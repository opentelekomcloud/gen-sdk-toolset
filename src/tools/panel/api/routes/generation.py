"""Generation panel endpoints that change data.

The start of a service's preliminary grouping, its repeated start, the edits of
the layout it stores - add, rename, move and delete (ADR-0142) - and the edit of
one operation's kind or SDK method name (ADR-0124). The reads stay in
``generation_read.py``, as the Scan reads stay apart from ``scans.py``.

Each layout edit changes only the layout tables - ``resource`` and
``resource_endpoint``, and the operation edits that go with a binding - and
answers with the whole layout as the read serves it, so the editor shows the
saved state rather than its own guess of it. The set is closed: no endpoint
goes back to "unassigned" or "no version". A resource whose endpoints all moved
out stays until the user deletes it; nothing deletes one on its own. Only
excluding a document takes its endpoint out of its resource
(``unbind_endpoint``, ADR-0158), and only the repeated start replaces the
resources, all of them at once (``reset_layout``, ADR-0136).

Only an empty resource is deleted: one with no endpoint the layout read shows
in it (ADR-0145). Its stored links to paths outside the active Snapshot are
hidden, so they go with it, and an endpoint that comes back with a later
Snapshot lands in "unassigned" or "no version", never in a resource that is
gone. The check and the delete happen under the Service lock, so no move,
ingest or activation can put an endpoint into it in between.

A name must be a package name (ADR-0065): the request body checks it against
``RESOURCE_NAME_PATTERN``, so a malformed one is a ``422`` before anything is
read. Whether it is free in its version only the ``resource`` table can say
without a race, so a taken name is the unique violation, answered ``409``.

Every answer - the start's, the repeated start's and each edit's - is read
while the Service row is still locked and returned only once the change has
committed: built after the commit, its several queries could each see a
different edit of another worker, and the reply would show a layout that never
existed.

Editing a confirmed resource removes its confirmation, and a move removes it
from both resources it touches (ADR-0068); every other resource keeps its own.

A resource is confirmed on its own (ADR-0066), and only while every endpoint
the layout read shows in it - at least one - has ``overall_status`` ``ok``
(ADR-0067); one the user excluded is not shown, so it is not checked
(ADR-0156). The confirmation takes the same lock as the edits, so no edit,
repeated start, document exclusion or its undo, ingest or activation can slip
between the check of those endpoints and the confirmation written for them. A
later ingest or activation that changes those endpoints drops it again
(``switch_active_snapshot``), and so does excluding one of them
(``unbind_endpoint``).

An operation edit takes the same lock and answers with the whole specification,
as the spec read serves it. It changes neither the resource's name nor its
endpoints, so the confirmation stays (ADR-0131). It belongs to the endpoint in
its resource: a move to another resource deletes it (ADR-0127).
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from tools.panel.api.auth import Identity, require_worker
from tools.panel.api.deps import get_db
from tools.panel.api.routes.generation_read import locked_generation_service
from tools.panel.api.schemas import (
    AddResourceRequest,
    EditOperationRequest,
    LayoutResponse,
    MoveEndpointRequest,
    RenameResourceRequest,
    ResetOperationRequest,
    ResourceSpecResponse,
    SpecOperationItem,
)
from tools.panel.core.analytics import OverallStatus
from tools.panel.core.db.base import can_be_id, violated_constraint
from tools.panel.core.db.models import (
    RESOURCE_NAME_UNIQUE_IN_VERSION,
    Layout,
    ManualKind,
    OperationEdit,
    Resource,
    ResourceEndpoint,
    Service,
)
from tools.panel.core.grouping import has_api_version
from tools.panel.core.layout import (
    active_endpoint,
    delete_operation_edits,
    endpoint_statuses,
    holds_excluded_endpoint,
    is_excluded_endpoint,
    listed_versions,
    placed_paths,
    reset_layout,
    service_layout,
    start_layout,
    unconfirm,
)
from tools.panel.core.operations import base_kind
from tools.panel.core.spec import find_resource, resource_spec

logger = logging.getLogger(__name__)

#: How many blocking endpoints a refused confirmation names; the rest it counts.
NAMED_BLOCKERS = 5

router = APIRouter()


@router.post(
    "/generation/services/{repo:path}/layout",
    status_code=201,
    response_model=LayoutResponse,
)
def start_service_layout(
    repo: str,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Run the preliminary grouping of a service and answer with its layout.

    Runs within the request: the rule reads stored columns only and calls
    nothing outside the database, so there is no Job to poll. The answer is
    what the layout read serves afterwards.

    A repository off the Generation list is a ``404``, as for the read. A
    service that already has a layout - even one without a resource - is a
    ``409``: this route only creates one, and replacing it is the separate
    repeated start (:func:`reset_service_layout`), so a start that loses a race
    to another user's cannot wipe the layout that user just got. That refusal
    comes from the ``layout`` primary key, not from a check before the insert,
    so two concurrent starts cannot both store one. A failure commits nothing:
    the service stays without a layout and the start can be retried (ADR-0061).
    """
    # Held until the commit, as snapshot activation and ingest hold it: the
    # active snapshot grouped below cannot change before the layout is stored.
    service = locked_generation_service(db, repo)
    service_id = service.id
    try:
        start_layout(db, service, created_by=identity.name)
    except IntegrityError as exc:
        db.rollback()
        if db.get(Layout, service_id) is None:
            raise
        raise HTTPException(
            status_code=409,
            detail=f"Service {repo} already has a layout",
        ) from exc
    response = _layout(db, service)
    db.commit()
    return response


@router.post(
    "/generation/services/{repo:path}/layout/reset",
    response_model=LayoutResponse,
)
def reset_service_layout(
    repo: str,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Run the preliminary grouping of a service again and answer with its layout.

    For a service that already has a layout (ADR-0136): the layout is grouped
    again from the active Snapshot by the current rule, and every resource of
    the old one and every binding go, confirmed or not; the new resources are
    not confirmed and have new ids (``reset_layout``). The panel asks the user
    first; this route does not ask again. The ``Layout`` row is stored anew, by
    the caller.

    Under the Service lock the edits take and in one commit, like the start:
    an edit, exclusion, ingest or activation waits for it, and a failure leaves
    the old layout as it was. Other services' layouts do not change.

    ``404`` off the Generation list, ``409`` for a service without a layout yet,
    as for the edits: its first layout comes from the start.
    """
    service = _editable_service(db, repo)
    replaced = reset_layout(db, service, created_by=identity.name)
    response = _layout(db, service)
    db.commit()
    logger.info(
        "service %s: layout grouped again by %s, %d resource(s) replaced, "
        "%d of them confirmed",
        repo,
        identity.name,
        replaced.resources,
        replaced.confirmed,
    )
    return response


@router.post(
    "/generation/services/{repo:path}/layout/resources",
    status_code=201,
    response_model=LayoutResponse,
)
def add_resource(
    repo: str,
    body: AddResourceRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Add an empty resource to a version the layout already lists.

    Only such a version - the versions of its resources and of its
    "unassigned" endpoints: adding a version is not among the edits.
    """
    service = _editable_service(db, repo)
    if body.api_version not in listed_versions(db, service):
        raise HTTPException(
            status_code=409,
            detail=f"The layout of {repo} has no version {body.api_version}",
        )

    db.add(
        Resource(service_id=service.id, api_version=body.api_version, name=body.name)
    )
    response = _save(db, service, name=body.name, api_version=body.api_version)
    logger.info(
        "service %s: resource %s added to %s by %s",
        repo,
        body.name,
        body.api_version,
        identity.name,
    )
    return response


@router.post(
    "/generation/services/{repo:path}/layout/resources/{resource_id}/rename",
    response_model=LayoutResponse,
)
def rename_resource(
    repo: str,
    resource_id: int,
    body: RenameResourceRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Give a resource a new name; its ``id`` stays, so links to it do too.

    Renaming to the name it already has changes nothing, so its confirmation
    stays as well.
    """
    service = _editable_service(db, repo)
    resource = _resource_or_404(db, service, resource_id)
    if resource.name == body.name:
        return _unchanged(db, service)

    resource.name = body.name
    unconfirm(resource)
    response = _save(db, service, name=body.name, api_version=resource.api_version)
    logger.info(
        "service %s: resource %s renamed to %s by %s",
        repo,
        resource_id,
        body.name,
        identity.name,
    )
    return response


@router.post(
    "/generation/services/{repo:path}/layout/endpoints/move",
    response_model=LayoutResponse,
)
def move_endpoint(
    repo: str,
    body: MoveEndpointRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Put one endpoint of the active Snapshot into a resource of the layout.

    The endpoint never leaves its version (ADR-0142): one in a resource moves
    only within that resource's version, one in "unassigned" only into its own
    version, and one in "no version" into any version - the user sets the
    version the scanner did not find. An empty version is no version, as in
    the grouping and the read. Moving it into the resource it is in changes
    nothing.

    The kind and name set by hand for its operation are deleted with the move
    (ADR-0127): the operation has the defaults in the new resource, and moving
    the endpoint back does not bring them back.

    An endpoint whose document the user excluded is not in the layout
    (ADR-0156), so it cannot be moved: a ``404`` that says it is excluded.
    """
    service = _editable_service(db, repo)
    target = _resource_or_404(db, service, body.resource_id)
    endpoint = active_endpoint(db, service, body.path)
    if endpoint is None and is_excluded_endpoint(db, service, body.path):
        # left out of the layout (ADR-0156), so as unknown to a move - but
        # named as what it is, not as missing from a Snapshot that holds it
        raise HTTPException(
            status_code=404,
            detail=f"Endpoint {body.path} of {repo} is excluded",
        )
    if endpoint is None:
        raise HTTPException(
            status_code=404,
            detail=f"Endpoint {body.path} not found in the active snapshot of {repo}",
        )

    link = db.get(ResourceEndpoint, (service.id, body.path))
    source = link.resource if link is not None else None
    if source is not None and source.id == target.id:
        return _unchanged(db, service)

    version = source.api_version if source is not None else endpoint.api_version
    if has_api_version(version) and version != target.api_version:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Endpoint {body.path} is in {version}; it cannot move to "
                f"resource {target.name} in {target.api_version}"
            ),
        )

    if link is None:
        db.add(
            ResourceEndpoint(
                service_id=service.id, path=body.path, resource_id=target.id
            )
        )
    else:
        # first: the edit refers to the endpoint in the resource it leaves
        delete_operation_edits(
            db, service, OperationEdit.path == body.path, reason="endpoint moved"
        )
        link.resource = target
        unconfirm(source)
    unconfirm(target)
    response = _save(db, service)
    logger.info(
        "service %s: endpoint %s moved to resource %s by %s",
        repo,
        body.path,
        target.id,
        identity.name,
    )
    return response


@router.delete(
    "/generation/services/{repo:path}/layout/resources/{resource_id}",
    response_model=LayoutResponse,
)
def delete_resource(
    repo: str,
    resource_id: int,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Delete an empty resource of the layout (ADR-0142) and answer with the rest.

    Empty is what the editor shows (ADR-0145): no endpoint of the active
    Snapshot in it, whatever paths outside that Snapshot it still links to.
    Those links are deleted with it - ``resource_endpoint`` cascades - so the
    endpoints, if a later Snapshot brings them back, are unplaced again. A
    resource with an endpoint shown is a ``409`` that counts them, and nothing
    changes. One that is unknown, or already deleted, is a ``404``.
    """
    service = _editable_service(db, repo)
    resource = _resource_or_404(db, service, resource_id)
    shown = endpoint_statuses(db, service, resource)
    if shown:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Resource {resource.name} has {len(shown)} endpoint(s) in the "
                "active snapshot; only an empty resource can be deleted"
            ),
        )

    # nothing of it is shown, so every link it keeps is one the user cannot
    # see: named in the log, as they go with it
    hidden = placed_paths(db, service, resource)
    name = resource.name
    delete_operation_edits(
        db,
        service,
        OperationEdit.resource_id == resource.id,
        reason=f"resource {name} deleted",
    )
    db.delete(resource)
    response = _save(db, service)
    logger.info(
        "service %s: empty resource %s (%s) deleted by %s, with %d hidden "
        "endpoint link(s): %s",
        repo,
        resource_id,
        name,
        identity.name,
        len(hidden),
        ", ".join(hidden) or "none",
    )
    return response


@router.post(
    "/generation/services/{repo:path}/layout/resources/{resource_id}/confirm",
    response_model=LayoutResponse,
)
def confirm_resource(
    repo: str,
    resource_id: int,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> LayoutResponse:
    """Confirm one resource, leaving every other resource as it is (ADR-0066).

    Only a resource with at least one endpoint in the active Snapshot, all of
    them ``ok`` (ADR-0067); otherwise a ``409`` that names what blocks it, and
    nothing changes - other resources stay confirmable. Confirming a confirmed
    resource changes nothing either: ``confirmed_by`` and ``confirmed_at`` keep
    the first confirmation, the one that checked these endpoints.

    ``confirmed_at`` is when the request came, not when the lock was granted.
    """
    requested_at = datetime.now(tz=UTC)
    service = _editable_service(db, repo)
    resource = _resource_or_404(db, service, resource_id)
    if resource.confirmed_by is not None:
        return _unchanged(db, service)

    statuses = endpoint_statuses(db, service, resource)
    if not statuses:
        # its endpoints may all be there, but excluded (ADR-0156): say so, or
        # the refusal reads as if the snapshot had lost them
        excluded = holds_excluded_endpoint(db, service, resource)
        raise HTTPException(
            status_code=409,
            detail=f"Resource {resource.name} has no endpoint in the active snapshot"
            + (" that is not excluded" if excluded else ""),
        )
    not_ok = sorted(
        path for path, status in statuses.items() if status != OverallStatus.OK
    )
    if not_ok:
        # how many block it, and the first few by path: enough to act on
        named = ", ".join(not_ok[:NAMED_BLOCKERS])
        more = len(not_ok) - NAMED_BLOCKERS
        raise HTTPException(
            status_code=409,
            detail=(
                f"Resource {resource.name} has {len(not_ok)} endpoint(s) that are "
                f"not ok: {named}" + (f" and {more} more" if more > 0 else "")
            ),
        )

    resource.confirmed_by = identity.name
    resource.confirmed_at = requested_at
    response = _save(db, service)
    logger.info(
        "service %s: resource %s confirmed by %s", repo, resource_id, identity.name
    )
    return response


@router.patch(
    "/generation/services/{repo:path}/spec/{version}/{resource_id}/operations",
    response_model=ResourceSpecResponse,
)
def edit_operation(
    repo: str,
    version: str,
    resource_id: int,
    body: EditOperationRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> ResourceSpecResponse:
    """Set the kind or the SDK method name of one operation by hand (ADR-0124).

    The other of the two stays as it is, set by hand or not (ADR-0122), and so
    does every other operation of the resource and its confirmation (ADR-0131).
    A name another operation has is not refused here (TODO(ISS-0146)). Setting
    the value it was already given by hand changes nothing, so who edited it
    last stays too.

    ``404`` off the Generation list, for a resource the layout lacks in
    ``version`` and for a path that is not one of the resource's operations.
    ``409`` for a resource that is not confirmed - it has no operations
    (ADR-0087) - and for ``base`` on a method no base kind stands for.
    """
    requested_at = datetime.now(tz=UTC)
    service, current, operation = _editable_operation(
        db, repo, version, resource_id, body.path
    )
    if (
        body.kind is ManualKind.base
        and base_kind(operation.method, operation.uri) is None
    ):
        raise HTTPException(
            status_code=409,
            detail=f"No base kind stands for {operation.method} {operation.uri}",
        )

    field, value = ("kind", body.kind) if body.kind is not None else ("name", body.name)
    edit = db.get(OperationEdit, (service.id, body.path))
    if edit is not None and getattr(edit, field) == value:
        db.rollback()
        return current
    if edit is None:
        edit = OperationEdit(
            service_id=service.id, path=body.path, resource_id=resource_id
        )
        db.add(edit)
    setattr(edit, field, value)
    edit.edited_by = identity.name
    edit.edited_at = requested_at
    db.flush()
    # read back under the lock, returned only once the edit has committed
    response = _spec(db, service, version, resource_id)
    db.commit()
    logger.info(
        "service %s: %s of the operation from %s in resource %s set to %s by %s",
        repo,
        field,
        body.path,
        resource_id,
        value,
        identity.name,
    )
    return response


@router.post(
    "/generation/services/{repo:path}/spec/{version}/{resource_id}/operations/reset",
    response_model=ResourceSpecResponse,
)
def reset_operation(
    repo: str,
    version: str,
    resource_id: int,
    body: ResetOperationRequest,
    identity: Identity = Depends(require_worker),
    db: Session = Depends(get_db),
) -> ResourceSpecResponse:
    """Delete the kind and the SDK method name set by hand for one operation,
    both at once and whichever was set (ADR-0125).

    The operation has its default values again and follows the rules from then
    on. Every other operation stays as it is, and so does the confirmation of
    the resource (ADR-0131). An operation with nothing set by hand already is as
    asked, so that is answered like a reset, and changes nothing.

    ``404`` off the Generation list, for a resource the layout lacks in
    ``version`` and for a path that is not one of the resource's operations.
    ``409`` for a resource that is not confirmed: it has no operations
    (ADR-0087).
    """
    service, current, operation = _editable_operation(
        db, repo, version, resource_id, body.path
    )
    if not operation.edited:
        db.rollback()
        return current
    delete_operation_edits(
        db,
        service,
        OperationEdit.path == body.path,
        reason=f"reset by {identity.name}",
    )
    # read back under the lock, returned only once the reset has committed
    response = _spec(db, service, version, resource_id)
    db.commit()
    return response


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _editable_service(db: Session, repo: str) -> Service:
    """The Service whose layout an edit may change, locked until it commits.

    Off the Generation list is a ``404``, as for the layout read. On it but
    without a ``layout`` row is a ``409``: the layout starts only from the
    preliminary grouping, never from an edit.

    The lock is the one the layout start, activation and exclusion take, and it
    holds off a scan's ingest as well: replacing the active Snapshot writes
    this row, which waits until the edit commits. So the Snapshot an edit
    checks the endpoint against is still the active one when it commits.
    """
    service = locked_generation_service(db, repo)
    if db.get(Layout, service.id) is None:
        raise HTTPException(
            status_code=409,
            detail=f"Service {repo} has no layout yet; its grouping has not run",
        )
    return service


def _editable_operation(
    db: Session, repo: str, version: str, resource_id: int, path: str
) -> tuple[Service, ResourceSpecResponse, SpecOperationItem]:
    """The operation of ``path`` a manual edit is about, with its Service, locked
    until the edit commits, and the specification it is in.

    ``404`` off the Generation list, for a resource the layout lacks in
    ``version`` and for a path that is not one of its operations; ``409`` for a
    resource that is not confirmed, which has none (ADR-0087).
    """
    service = locked_generation_service(db, repo)
    resource = find_resource(db, service, version, resource_id)
    if resource is None:
        raise HTTPException(status_code=404, detail="Resource not found")
    if resource.confirmed_by is None:
        raise HTTPException(
            status_code=409,
            detail=f"Resource {resource.name} is not confirmed; it has no operations",
        )
    spec = _spec(db, service, version, resource_id)
    operation = next((op for op in spec.operations if op.path == path), None)
    if operation is None:
        raise HTTPException(
            status_code=404,
            detail=f"Resource {resource.name} has no operation from {path}",
        )
    return service, spec, operation


def _resource_or_404(db: Session, service: Service, resource_id: int) -> Resource:
    """A resource of this service's layout; one of another service is unknown here."""
    resource = None
    if can_be_id(resource_id):
        resource = db.scalar(
            select(Resource).where(
                Resource.id == resource_id,
                Resource.service_id == service.id,
            )
        )
    if resource is None:
        raise HTTPException(
            status_code=404,
            detail=f"Resource {resource_id} not found for service {service.repo}",
        )
    return resource


def _save(
    db: Session,
    service: Service,
    *,
    name: str | None = None,
    api_version: str | None = None,
) -> LayoutResponse:
    """Write the edit, read the layout back under the lock, then commit.

    The write is flushed and the session expired first, so the read sees this
    transaction's rows rather than objects the session loaded before the edit.
    The answer exists only if the commit succeeds: a commit that fails leaves
    the caller nothing claiming the edit was saved.

    A taken name - the unique violation, told apart by the name the database
    reports - is a ``409``. Any other violation is no fault of the request, so
    it is raised as is and answers ``500`` rather than a refusal blaming it.
    """
    try:
        db.flush()
        db.expire_all()
        response = _layout(db, service)
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        if name is not None and (
            violated_constraint(exc) == RESOURCE_NAME_UNIQUE_IN_VERSION.name
        ):
            raise HTTPException(
                status_code=409,
                detail=f"A resource named {name!r} already exists in {api_version}",
            ) from exc
        raise
    return response


def _layout(db: Session, service: Service) -> LayoutResponse:
    """The layout as the read serves it, with its links at the commit of the
    active Snapshot (ADR-0146) - read under the edit's lock, like the rows."""
    return LayoutResponse.from_layout(
        service_layout(db, service),
        repo=service.repo,
        commit_hash=service.active_snapshot.commit_hash,
    )


def _spec(
    db: Session, service: Service, api_version: str, resource_id: int
) -> ResourceSpecResponse:
    """The specification of a resource the layout has, as the read serves it."""
    return ResourceSpecResponse.from_spec(
        resource_spec(db, service, api_version, resource_id),
        repo=service.repo,
        commit_hash=service.active_snapshot.commit_hash,
    )


def _unchanged(db: Session, service: Service) -> LayoutResponse:
    """The layout after an edit that writes nothing, read while still locked.

    Read before the transaction ends, like the answer to an edit that writes;
    the lock is released once it is built.
    """
    response = _layout(db, service)
    db.rollback()
    return response
