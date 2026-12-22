"""A service's layout: which of its endpoints form which resource.

Stored resources are matched to the active Snapshot's endpoint documents by
path; a path that Snapshot lacks is left out, and so is a path the user
excluded by hand (ADR-0154, ADR-0156) - every read here goes through one query
for both. The "unassigned" and "no version" lists are derived here, never
stored, so they follow the active Snapshot and the exclusions.

A layout is created by the preliminary grouping (:func:`start_layout`) and
changes by editing it, or all at once when the user runs the grouping again
(:func:`reset_layout`, ADR-0136): that replaces every resource. A confirmation
can also be dropped when the active Snapshot moves and changes the endpoints it
covered or leaves one of them not ``ok`` (:func:`switch_active_snapshot`,
ADR-0067, ADR-0068), or when the user excludes one of its endpoints. An
exclusion also takes the endpoint out of its resource for good
(:func:`unbind_endpoint`, ADR-0158).

What the user set by hand for an operation belongs to its endpoint in its
resource (ADR-0126), so everything here that ends that, or changes what the
operation is by default, deletes it: :func:`delete_operation_edits`.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from dataclasses import dataclass

from sqlalchemy import ColumnElement, Select, delete, func, select
from sqlalchemy.orm import Session, selectinload, undefer

from tools.panel.core.analytics import OverallStatus, document_from_payload
from tools.panel.core.db.base import can_be_text
from tools.panel.core.db.models import (
    DocumentRecord,
    Layout,
    OperationEdit,
    Resource,
    ResourceEndpoint,
    Service,
)
from tools.panel.core.document_exclusion import excluded_path_query
from tools.panel.core.grouping import group_endpoints, has_api_version
from tools.panel.core.operations import OperationKind, propose_operations
from tools.shared.ir import ENDPOINT_KIND, Endpoint, HttpMethod

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PlacedResource:
    """A resource with the endpoints of the active Snapshot it holds."""

    resource: Resource
    endpoints: list[DocumentRecord]


@dataclass(frozen=True)
class LayoutVersion:
    """One API version of the layout: its resources and its unassigned endpoints."""

    api_version: str
    resources: list[PlacedResource]
    unassigned: list[DocumentRecord]


@dataclass(frozen=True)
class ServiceLayout:
    """The layout of one service as the active Snapshot sees it.

    A service has a layout once its ``Layout`` row exists, with or without a
    resource; without one, the versions and lists are empty.
    """

    has_layout: bool
    versions: list[LayoutVersion]
    no_version: list[DocumentRecord]


@dataclass(frozen=True)
class ReplacedLayout:
    """The resources :func:`reset_layout` replaced, and how many were confirmed."""

    resources: int
    confirmed: int


def service_layout(db: Session, service: Service) -> ServiceLayout:
    """Read the layout of ``service`` against its active Snapshot."""
    if db.get(Layout, service.id) is None:
        return ServiceLayout(has_layout=False, versions=[], no_version=[])

    resources = db.scalars(
        select(Resource)
        .where(Resource.service_id == service.id)
        .options(selectinload(Resource.endpoints))
        .order_by(Resource.api_version, Resource.name)
    ).all()

    documents = db.scalars(
        _active_endpoints(service).options(undefer(DocumentRecord.payload))
    ).all()
    by_path = {document.path: document for document in documents}
    placed_paths = {link.path for resource in resources for link in resource.endpoints}

    resources_by_version: dict[str, list[PlacedResource]] = {}
    for resource in resources:
        endpoints = [
            by_path[link.path] for link in resource.endpoints if link.path in by_path
        ]
        resources_by_version.setdefault(resource.api_version, []).append(
            PlacedResource(resource=resource, endpoints=_ordered(endpoints))
        )

    unassigned_by_version: dict[str, list[DocumentRecord]] = {}
    no_version: list[DocumentRecord] = []
    for document in documents:
        if document.path in placed_paths:
            continue
        if not has_api_version(document.api_version):
            no_version.append(document)
        else:
            unassigned_by_version.setdefault(document.api_version, []).append(document)

    versions = [
        LayoutVersion(
            api_version=api_version,
            resources=resources_by_version.get(api_version, []),
            unassigned=_ordered(unassigned_by_version.get(api_version, [])),
        )
        for api_version in sorted(
            resources_by_version.keys() | unassigned_by_version.keys()
        )
    ]
    return ServiceLayout(
        has_layout=True, versions=versions, no_version=_ordered(no_version)
    )


def start_layout(db: Session, service: Service, *, created_by: str) -> None:
    """Store the preliminary grouping of ``service``'s active Snapshot as its layout.

    Every endpoint of that Snapshot is grouped, whatever its status, except
    those the user excluded (ADR-0156, ADR-0148).

    The ``Layout`` row is flushed before anything is grouped. Its primary key is
    the service, so a second start - or one racing this one - fails right there
    with an ``IntegrityError``, and an existing layout stays as it is. Only the
    resources are stored; "unassigned" and "no version" are derived on read.

    Nothing is committed: the caller commits once, so a failure leaves no part
    of a layout behind and the start can be retried (ADR-0061).
    """
    db.add(Layout(service_id=service.id, created_by=created_by))
    db.flush()

    grouping = group_endpoints(db.scalars(_active_endpoints(service)).all())
    for version in grouping.versions:
        for grouped in version.resources:
            resource = Resource(
                service_id=service.id,
                api_version=version.api_version,
                name=grouped.name,
            )
            resource.endpoints = [
                ResourceEndpoint(service_id=service.id, path=path)
                for path in grouped.endpoints
            ]
            db.add(resource)
    db.flush()


def reset_layout(db: Session, service: Service, *, created_by: str) -> ReplacedLayout:
    """Replace ``service``'s layout by a new preliminary grouping (ADR-0136).

    The ``Layout`` row is deleted, and the database's cascade takes every
    resource and every binding of the service with it - those a rescan keeps
    hidden too (ADR-0145) - so nothing of the old layout outlives it: the new
    resources have new ids and no confirmation (ADR-0073). Then
    :func:`start_layout` stores a new layout, created by ``created_by``, from the
    active Snapshot by the current rule. Other services' layouts are not touched.

    The caller holds the Service lock and commits once, so a failure leaves the
    old layout as it was. Edits of operations and selected types are not carried
    over yet (TODO(ISS-0153)).
    """
    replaced, confirmed = db.execute(
        select(func.count(), func.count(Resource.confirmed_by)).where(
            Resource.service_id == service.id
        )
    ).one()
    delete_operation_edits(db, service, reason="layout grouped again")
    db.delete(db.get_one(Layout, service.id))
    db.flush()
    # the cascade ran in the database: forget what the session held of the old rows
    db.expire_all()
    start_layout(db, service, created_by=created_by)
    return ReplacedLayout(resources=replaced, confirmed=confirmed)


def listed_versions(db: Session, service: Service) -> set[str]:
    """The API versions :func:`service_layout` lists, read from columns alone.

    The versions of the service's resources, and of the active Snapshot's
    endpoints that are in no resource and have a version - the "unassigned"
    ones. The same rule as the read, without loading a single payload, for an
    edit that needs only the names; which versions count is decided by
    :func:`has_api_version` in Python, as the read decides it, not restated in
    SQL.
    """
    resource_versions = set(
        db.scalars(
            select(Resource.api_version).where(Resource.service_id == service.id)
        )
    )
    placed = select(ResourceEndpoint.path).where(
        ResourceEndpoint.service_id == service.id
    )
    endpoint_versions = db.scalars(
        _active_endpoints(service)
        .with_only_columns(DocumentRecord.api_version)
        .distinct()
        .where(DocumentRecord.path.not_in(placed))
    )
    return resource_versions | {
        version for version in endpoint_versions if has_api_version(version)
    }


def active_endpoint(db: Session, service: Service, path: str) -> DocumentRecord | None:
    """The endpoint document at ``path`` in the service's active Snapshot, if
    there is one and the user has not excluded it (ADR-0156).

    What a layout edit may move: the same documents :func:`service_layout`
    shows, so an endpoint the read does not list cannot be placed either.
    """
    if not can_be_text(path):
        return None
    return db.scalar(_active_endpoints(service).where(DocumentRecord.path == path))


def is_excluded_endpoint(db: Session, service: Service, path: str) -> bool:
    """Whether ``path`` is an endpoint of the active Snapshot the user excluded.

    What tells an endpoint :func:`active_endpoint` leaves out for its exclusion
    from one the active Snapshot lacks: an excluded path a rescan removed is
    gone, not excluded from what is there.
    """
    return can_be_text(path) and _any(
        db, _excluded_endpoints(service).where(DocumentRecord.path == path)
    )


def unconfirm(resource: Resource) -> None:
    """Drop a resource's confirmation (ADR-0068); both columns go together."""
    resource.confirmed_by = None
    resource.confirmed_at = None


def switch_active_snapshot(db: Session, service: Service, snapshot_id: int) -> None:
    """Make ``snapshot_id`` the Snapshot ``service`` is served from.

    The one way to move ``active_snapshot_id``: a scan's ingest and an
    activation both go through here, so neither can move it and leave a
    confirmation behind that no longer covers its endpoints, or a manual edit
    of an operation that is another one now.

    The Service row is locked first - the lock the layout edits and the
    confirmation take - so no confirmation can be written between the check
    below and the move; a caller already holding it just keeps it.
    """
    db.execute(select(Service.id).where(Service.id == service.id).with_for_update())
    _drop_outdated_confirmations(db, service, snapshot_id)
    _delete_outdated_edits(db, service, snapshot_id)
    service.active_snapshot_id = snapshot_id


def unbind_endpoint(db: Session, service: Service, path: str) -> None:
    """Take the endpoint at ``path`` out of the resource that holds it, for the
    exclusion of its document (ADR-0158).

    The binding is deleted whether or not the layout read shows the endpoint:
    one a rescan took out of the active Snapshot is kept by rescans
    (ADR-0145), but not past an exclusion. So cancelling the exclusion brings
    the endpoint back into "unassigned" of its version or into "no version",
    never into its former resource; the user places it with the move edit. The
    kind and name set by hand for its operation go with the binding, so it has
    the defaults then (ADR-0159).

    The resource loses its confirmation only if the read showed the endpoint
    in it, since only then does the set the user checked change (ADR-0068).
    Called before the exclusion is stored, while the read still shows it.
    """
    link = db.get(ResourceEndpoint, (service.id, path))
    if link is None:
        return
    resource = link.resource
    if (
        resource.confirmed_by is not None
        and active_endpoint(db, service, path) is not None
    ):
        unconfirm(resource)
        logger.info(
            "service %s: confirmation of resource %s dropped, endpoint %s excluded",
            service.repo,
            resource.id,
            path,
        )
    delete_operation_edits(
        db, service, OperationEdit.path == path, reason="document excluded"
    )
    db.delete(link)
    logger.info(
        "service %s: endpoint %s taken out of resource %s, excluded",
        service.repo,
        path,
        resource.id,
    )


def delete_operation_edits(
    db: Session, service: Service, *which: ColumnElement[bool], reason: str
) -> None:
    """Delete what the user set by hand for operations of ``service``: those
    matching ``which``, or all.

    Each is named in the log with its values, since nothing else keeps them.
    The database would delete most of them with their binding, but silently -
    and it refuses to move an endpoint whose edit is still there. So this runs
    first, and at once, not left to the flush.
    """
    deleted = db.execute(
        delete(OperationEdit)
        .where(OperationEdit.service_id == service.id, *which)
        .returning(OperationEdit.path, OperationEdit.kind, OperationEdit.name)
    ).all()
    if deleted:
        logger.info(
            "service %s: %d manual operation edit(s) deleted, %s: %s",
            service.repo,
            len(deleted),
            reason,
            ", ".join(
                f"{path} (kind {kind or 'default'}, name {name or 'default'})"
                for path, kind, name in sorted(deleted, key=lambda row: row.path)
            ),
        )


def _delete_outdated_edits(db: Session, service: Service, snapshot_id: int) -> None:
    """Delete each manual edit of an operation whose default kind or name
    ``snapshot_id`` changes (ADR-0159).

    The defaults are worked out for the whole resource in both Snapshots, as
    the specification works them out, so a change of the operation's own method
    or URI counts and so does one that comes from another endpoint of the
    resource. An operation that is not in both of them is not compared: an edit
    of an endpoint ``snapshot_id`` lacks waits with its hidden binding
    (ADR-0145).
    """
    if service.active_snapshot_id in (None, snapshot_id):
        return
    edited: dict[int, set[str]] = {}
    for resource_id, path in db.execute(
        select(OperationEdit.resource_id, OperationEdit.path).where(
            OperationEdit.service_id == service.id
        )
    ):
        edited.setdefault(resource_id, set()).add(path)

    outdated: set[str] = set()
    for resource_id, paths in edited.items():
        resource = db.get_one(Resource, resource_id)
        before = _defaults(db, service, resource, service.active_snapshot_id)
        after = _defaults(db, service, resource, snapshot_id)
        outdated |= {
            path
            for path in paths & before.keys() & after.keys()
            if before[path] != after[path]
        }
    if outdated:
        delete_operation_edits(
            db,
            service,
            OperationEdit.path.in_(outdated),
            reason=f"snapshot {snapshot_id} changes the default kind or name",
        )


def _defaults(
    db: Session, service: Service, resource: Resource, snapshot_id: int | None
) -> dict[str, tuple[OperationKind, str | None]]:
    """The default kind and name of each operation of ``resource``, by path, if
    ``snapshot_id`` is the active Snapshot.

    Read from the columns the rule goes by, not from the payloads: this runs in
    the ingest, and a payload of the old Snapshot that today's IR no longer
    loads would fail the very scan that replaces it. So the endpoints here have
    no other field, and go nowhere but into the rule.
    """
    rows = db.execute(
        _endpoints(service, snapshot_id)
        .with_only_columns(
            DocumentRecord.path, DocumentRecord.method, DocumentRecord.uri
        )
        .where(DocumentRecord.path.in_(_placed(service, resource)))
    )
    endpoints = [
        Endpoint.model_construct(path=path, method=HttpMethod(method), uri=uri)
        for path, method, uri in rows
    ]
    return {op.path: (op.kind, op.name) for op in propose_operations(endpoints)}


def _drop_outdated_confirmations(
    db: Session, service: Service, snapshot_id: int
) -> None:
    """Drop each confirmation ``snapshot_id`` would leave covering a different
    set of endpoints (ADR-0068) or an endpoint that is not ``ok`` (ADR-0067).

    A confirmation covers the name and the endpoints the user checked
    (ADR-0068): those of the resource in the active Snapshot, the ones the
    layout read shows. A rescan or an activation that takes one of them away,
    or brings back a stored path the confirmation never saw, leaves the
    resource with another set, so it has to be checked again - just as an edit
    that changes the set drops it.

    A resource is confirmed only while every endpoint it shows is ``ok``
    (ADR-0067), so one whose set stays still loses its confirmation when the
    new Snapshot reads any of them as not ``ok``. A resource whose set stays
    and is ``ok`` throughout keeps it.
    """
    if service.active_snapshot_id in (None, snapshot_id):
        return
    confirmed = db.scalars(
        select(Resource)
        .where(Resource.service_id == service.id, Resource.confirmed_by.is_not(None))
        .options(selectinload(Resource.endpoints))
    ).all()
    stored = {link.path for resource in confirmed for link in resource.endpoints}
    if not stored:
        return

    def shown_in(snapshot: int | None) -> dict[str, str | None]:
        rows = db.execute(
            _endpoints(service, snapshot)
            .with_only_columns(DocumentRecord.path, DocumentRecord.overall_status)
            .where(DocumentRecord.path.in_(stored))
        ).all()
        return {path: status for path, status in rows}

    before, after = shown_in(service.active_snapshot_id), shown_in(snapshot_id)
    for resource in confirmed:
        mine = {link.path for link in resource.endpoints}
        kept = mine & after.keys()
        if kept != mine & before.keys():
            reason = "changes its endpoints"
        elif any(after[path] != OverallStatus.OK for path in kept):
            reason = "leaves an endpoint not ok"
        else:
            continue
        unconfirm(resource)
        logger.info(
            "service %s: confirmation of resource %s dropped, snapshot %s %s",
            service.repo,
            resource.id,
            snapshot_id,
            reason,
        )


def endpoint_statuses(
    db: Session, service: Service, resource: Resource
) -> dict[str, str | None]:
    """The endpoints of ``resource`` in the active Snapshot, with their status.

    Path to ``overall_status``: the endpoints :func:`service_layout` shows in
    the resource, and only those - a stored path the active Snapshot lacks is
    not shown, so nothing about it can be checked or confirmed.
    """
    rows = db.execute(
        _active_endpoints(service)
        .with_only_columns(DocumentRecord.path, DocumentRecord.overall_status)
        .where(DocumentRecord.path.in_(_placed(service, resource)))
    ).all()
    return {path: status for path, status in rows}


def holds_excluded_endpoint(db: Session, service: Service, resource: Resource) -> bool:
    """Whether ``resource`` holds an endpoint of the active Snapshot the user
    excluded - one that is there, but that :func:`service_layout` leaves out.

    A stored path that is excluded but no longer in the active Snapshot does
    not count: that endpoint is gone, not excluded from what is there.
    """
    return _any(
        db,
        _excluded_endpoints(service).where(
            DocumentRecord.path.in_(_placed(service, resource))
        ),
    )


def placed_paths(db: Session, service: Service, resource: Resource) -> list[str]:
    """Every document path ``resource`` links to, sorted - shown or not: those
    outside the active Snapshot too, which :func:`service_layout` leaves out."""
    return sorted(db.scalars(_placed(service, resource)))


def resource_endpoints(
    db: Session, service: Service, resource: Resource
) -> list[Endpoint]:
    """The endpoints of ``resource`` that :func:`service_layout` shows, in its order."""
    records = db.scalars(
        _active_endpoints(service)
        .options(undefer(DocumentRecord.payload))
        .where(DocumentRecord.path.in_(_placed(service, resource)))
    ).all()
    return [_endpoint(record) for record in _ordered(records)]


def _any(db: Session, documents: Select[tuple[DocumentRecord]]) -> bool:
    return (
        db.scalar(documents.with_only_columns(DocumentRecord.id).limit(1)) is not None
    )


def _placed(service: Service, resource: Resource) -> Select[tuple[str]]:
    return select(ResourceEndpoint.path).where(
        ResourceEndpoint.service_id == service.id,
        ResourceEndpoint.resource_id == resource.id,
    )


def _endpoint(record: DocumentRecord) -> Endpoint:
    document = document_from_payload(record.payload)
    if not isinstance(document, Endpoint):
        raise TypeError(f"{record.path} is stored as an endpoint but is not one")
    return document


def _active_endpoints(service: Service) -> Select[tuple[DocumentRecord]]:
    return _endpoints(service, service.active_snapshot_id)


def _endpoints(
    service: Service, snapshot_id: int | None
) -> Select[tuple[DocumentRecord]]:
    """The endpoint documents of ``snapshot_id`` that Generation sees.

    A document the user excluded is left out whichever Snapshot it is read
    from (ADR-0154): its Snapshot is not changed, only the read (ADR-0148), so
    cancelling the exclusion brings it back with no scan.
    """
    return _snapshot_endpoints(snapshot_id).where(
        DocumentRecord.path.not_in(excluded_path_query(service))
    )


def _excluded_endpoints(service: Service) -> Select[tuple[DocumentRecord]]:
    """The endpoint documents of the active Snapshot the user excluded: there,
    but left out of everything :func:`_endpoints` serves."""
    return _active_snapshot_endpoints(service).where(
        DocumentRecord.path.in_(excluded_path_query(service))
    )


def _active_snapshot_endpoints(service: Service) -> Select[tuple[DocumentRecord]]:
    return _snapshot_endpoints(service.active_snapshot_id)


def _snapshot_endpoints(snapshot_id: int | None) -> Select[tuple[DocumentRecord]]:
    """Every endpoint document of ``snapshot_id``, excluded or not - the one
    definition both the reads above narrow."""
    return select(DocumentRecord).where(
        DocumentRecord.snapshot_id == snapshot_id,
        DocumentRecord.kind == ENDPOINT_KIND,
    )


def _ordered(documents: Iterable[DocumentRecord]) -> list[DocumentRecord]:
    return sorted(
        documents,
        key=lambda document: (document.uri or "", document.method or "", document.path),
    )
