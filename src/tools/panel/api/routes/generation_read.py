"""Read endpoints of the Generation panel.

Generation itself does not exist yet: what this panel can serve today is which
services it would work on, selected from the Scan data without the documents
the user excluded (ADR-0157), the resource
layout of each and the specification of a resource. Like the Scan read routes,
these only read what is persisted - they never rescan and never call GitHub.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from tools.panel.api.deps import get_db
from tools.panel.api.routes.scan_read import (
    all_services,
    counted_service,
    matches_search,
)
from tools.panel.api.schemas import (
    GenerationServiceItem,
    LayoutResponse,
    ResourceSpecResponse,
)
from tools.panel.core.db.base import can_be_text
from tools.panel.core.db.models import Service
from tools.panel.core.layout import service_layout
from tools.panel.core.service_state import in_generation_list
from tools.panel.core.spec import resource_spec

router = APIRouter()


@router.get("/generation/services", response_model=list[GenerationServiceItem])
def list_generation_services(
    db: Session = Depends(get_db),
    q: str = Query(default=""),
) -> list[GenerationServiceItem]:
    """Services with something to generate, in the Scan registry's order.

    Built on the same set as the Scan registry, so an excluded or ineligible
    service never shows up here; the rule that narrows it lives in
    :func:`tools.panel.core.service_state.in_generation_list`.
    """
    return [
        GenerationServiceItem.from_service(service)
        for service, state in all_services(db)
        if in_generation_list(state) and matches_search(service, q)
    ]


@router.get("/generation/services/{repo:path}/layout", response_model=LayoutResponse)
def get_service_layout(repo: str, db: Session = Depends(get_db)) -> LayoutResponse:
    """The resource layout of a service on the Generation list.

    A repository off that list - unknown, excluded, ineligible or without
    endpoints in its active snapshot - answers 404, the same as its pages do.
    """
    # The resources with their confirmations, their links and the endpoints are
    # separate statements, and under READ COMMITTED each sees what was committed
    # when it ran. Shared with the other reads, held off by a layout edit, a
    # document exclusion or its undo, an activation or an ingest until it
    # commits: a confirmation is never served next to endpoints it did not see.
    # The links point at the commit of the active Snapshot (ADR-0146), read
    # under the same lock as the rows, so they lead to the files the rows came
    # from. A service on the Generation list always has an active Snapshot.
    service = locked_generation_service(db, repo, read=True)
    return LayoutResponse.from_layout(
        service_layout(db, service),
        repo=service.repo,
        commit_hash=service.active_snapshot.commit_hash,
    )


def locked_generation_service(db: Session, repo: str, *, read: bool = False) -> Service:
    """:func:`generation_service` with its row locked until the transaction ends:
    for a change, or with ``read`` shared with the other reads.

    The lock comes first, so what decides whether the service is on the list is
    read under it. A name no row can hold is a ``404`` like any unknown one.
    """
    if not can_be_text(repo):
        raise HTTPException(status_code=404, detail="Service not found")
    db.execute(
        select(Service.id).where(Service.repo == repo).with_for_update(read=read)
    )
    return generation_service(db, repo)


def generation_service(db: Session, repo: str) -> Service:
    """A service on the Generation list, or 404 - the same for every route on it."""
    found = counted_service(db, repo)
    if found is None or not in_generation_list(found[1]):
        raise HTTPException(status_code=404, detail="Service not found")
    return found[0]


@router.get(
    "/generation/services/{repo:path}/spec/{version}/{resource_id}",
    response_model=ResourceSpecResponse,
)
def get_resource_spec(
    repo: str,
    version: str,
    resource_id: int,
    db: Session = Depends(get_db),
) -> ResourceSpecResponse:
    """The specification of one resource of a service on the Generation list.

    Built on every request, so it follows the current layout and the active
    Snapshot (ADR-0115). A repository off that list, or a resource its layout
    lacks in ``version``, answers 404 (ADR-0087).
    """
    # Shared with the other reads, held off by a layout edit, a document
    # exclusion or its undo, an activation or an ingest until it commits: the
    # spec is read from one state of the layout.
    service = locked_generation_service(db, repo, read=True)
    spec = resource_spec(db, service, version, resource_id)
    if spec is None:
        raise HTTPException(status_code=404, detail="Resource not found")
    return ResourceSpecResponse.from_spec(
        spec, repo=service.repo, commit_hash=service.active_snapshot.commit_hash
    )
