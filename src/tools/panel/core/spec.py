"""The specification of one resource: what the Python SDK will make of it.

Built on every request from the current layout and the active Snapshot's
documents, never stored, so a rescan, an activation, a layout edit or a CLI
write shows at once (ADR-0115). The generation job builds its model with the
same function (ADR-0114).

Only what the user set by hand is stored: the kind and the method name of single
operations (``OperationEdit``). Each is put into its own operation, after the
defaults of all of them are worked out, so an edit never changes the default of
another operation.
"""

from __future__ import annotations

from dataclasses import dataclass, replace

from sqlalchemy import select
from sqlalchemy.orm import Session

from tools.panel.core.db.base import can_be_id, can_be_text
from tools.panel.core.db.models import ManualKind, OperationEdit, Resource, Service
from tools.panel.core.layout import resource_endpoints
from tools.panel.core.operations import (
    OperationKind,
    SpecOperation,
    base_kind,
    propose_operations,
)


@dataclass(frozen=True)
class SpecClass:
    """One class of the resource. TODO(ISS-0092): its fields, names and types."""


@dataclass(frozen=True)
class ResourceSpec:
    """A resource and the two sections of its specification (ADR-0088).

    An unconfirmed resource has no specification (ADR-0087): both sections are None.
    """

    name: str
    confirmed: bool
    operations: list[SpecOperation] | None
    classes: list[SpecClass] | None


def find_resource(
    db: Session, service: Service, api_version: str, resource_id: int
) -> Resource | None:
    """The resource of ``service``'s layout in ``api_version``, if it has it.

    None too for a version or an id no row can hold; a URL can name either.
    """
    if not can_be_text(api_version) or not can_be_id(resource_id):
        return None
    return db.scalar(
        select(Resource).where(
            Resource.service_id == service.id,
            Resource.api_version == api_version,
            Resource.id == resource_id,
        )
    )


def resource_spec(
    db: Session, service: Service, api_version: str, resource_id: int
) -> ResourceSpec | None:
    """Build the specification of ``service``'s resource ``resource_id``.

    None if the service's layout has no such resource in ``api_version``.
    """
    resource = find_resource(db, service, api_version, resource_id)
    if resource is None:
        return None
    if resource.confirmed_by is None:
        return ResourceSpec(
            name=resource.name, confirmed=False, operations=None, classes=None
        )
    endpoints = resource_endpoints(db, service, resource)
    proposed = {op.path: op for op in propose_operations(endpoints)}
    edits = db.scalars(
        select(OperationEdit).where(OperationEdit.resource_id == resource.id)
    )
    for edit in edits:
        # one of an endpoint the active Snapshot lacks waits with its binding
        if edit.path in proposed:
            proposed[edit.path] = _edited(proposed[edit.path], edit)
    return ResourceSpec(
        name=resource.name,
        confirmed=True,
        operations=[proposed[e.path] for e in endpoints],
        classes=[],
    )


def _edited(operation: SpecOperation, edit: OperationEdit) -> SpecOperation:
    """``operation`` with the values of ``edit`` in place of its defaults.

    The two do not depend on each other (ADR-0122): a kind set alone leaves the
    default name, which was built from the default kind. The operation counts as
    edited even where the values are the defaults: the edit is stored all the
    same, and a reset deletes it.
    """
    operation = replace(operation, edited=True)
    if edit.kind is ManualKind.custom:
        operation = replace(operation, kind=OperationKind.custom)
    elif edit.kind is ManualKind.base and operation.kind is OperationKind.custom:
        # The route takes ``base`` only where there is a base kind. A rescan can
        # change the method to one without and leave the default kind and name,
        # and with them this edit (ADR-0159): then the default stands.
        base = base_kind(operation.endpoint.method, operation.endpoint.uri)
        operation = replace(operation, kind=base or operation.kind)
    if edit.name is not None:
        operation = replace(operation, name=edit.name, missing_name=None)
    return operation
