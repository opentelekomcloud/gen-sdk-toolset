"""The preliminary grouping of a service's endpoints into resources.

A starting point the user corrects by hand, not a decision: every endpoint of
the active snapshot is placed, whatever its status (ADR-0058), and one the rule
cannot place gets no invented name - it waits in a list of its own. An endpoint
with no API version goes to "no version" (ADR-0059); one whose URI has no
constant segment after the version goes to its version's "unassigned" list
(ADR-0160). The rest go into resources named after their first constant
segment, unless that group holds more than half of its version's endpoints:
then it is split further along the URI (ADR-0160), so a segment nearly every
endpoint shares - ``apigw`` in api-gateway - does not make one huge resource.

Pure: no I/O and no database. It reads only a document's kind, path, URI and
API version - fields the IR ``Endpoint`` has and ``DocumentRecord`` projects
as columns - so a caller can group rows without deserializing their payloads.
It reads the URI with the scanner's own patterns - its version and placeholder
patterns - so it lives here rather than in :mod:`tools.panel.core.analytics`,
which may not import the scanner. Placeholders are found before the URI is
split, and each segment's percent-encoding is undone only after it is split
off, so ``%7Bid%7D`` is a parameter too and ``%2F`` never splits a segment.
"""

from __future__ import annotations

import re
import string
import urllib.parse
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Protocol, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from tools.scanner.parsers.docutils.patterns import API_VERSION_RE, URI_PLACEHOLDER_RE
from tools.shared.exceptions import GenSdkError
from tools.shared.ir import ENDPOINT_KIND

#: A valid resource name (ADR-0065): a resource becomes the Python package
#: ``services/<service>/<version>/<resource>/``, so the name must be one.
RESOURCE_NAME_PATTERN = r"^[a-z][a-z0-9_]*$"

#: Put in front of a name that does not start with a letter (ADR-0160).
RESOURCE_NAME_PREFIX = "r_"

_INVALID_NAME_CHAR_RE = re.compile(r"[^a-z0-9_]")

#: Stands in for each path parameter while the URI is split into segments, so a
#: parameter whose name holds a ``/`` stays one segment. A URI as written cannot
#: hold it, and it is looked for before a segment is decoded, so ``%00`` cannot
#: pass for it either.
_PARAMETER = "\0"

#: What a decoded segment still holds only if a placeholder in it is broken or
#: encoded - ``{}``, a stray brace, ``%7Bid%7D``: a parameter all the same,
#: never a name.
_BROKEN_PARAMETER = frozenset("{}")

_VERSION_NUMBER_RE = re.compile(r"\d+")


@dataclass(frozen=True)
class _Placeable:
    """An endpoint the rule can name a resource after."""

    path: str
    #: The normalized names of its constant segments after the version, at
    #: least one.
    names: tuple[str, ...]


class NotAnEndpointError(GenSdkError):
    """A document that is not an endpoint was passed to :func:`group_endpoints`.

    A caller error - the rows were not filtered by kind - kept apart from the
    ``ValidationError`` a broken grouping invariant raises.
    """


class GroupableEndpoint(Protocol):
    """What the rule reads of an endpoint document.

    The IR ``Endpoint`` and a ``DocumentRecord`` row both qualify. ``kind``
    is read so that a row of another kind is refused rather than shown as an
    endpoint. A row's URI is nullable; an endpoint without one has no segment
    to name a resource after.
    """

    @property
    def kind(self) -> str: ...

    @property
    def path(self) -> str: ...

    @property
    def uri(self) -> str | None: ...

    @property
    def api_version(self) -> str | None: ...


class GroupedResource(BaseModel):
    """Endpoints of one API version whose URIs give the same name.

    What the rule proposes, not the stored ``Resource`` row of a layout
    (:mod:`tools.panel.core.db.models`) - the two meet when the grouping is
    saved, so they do not share a name.
    """

    model_config = ConfigDict(extra="forbid")

    name: str = Field(pattern=RESOURCE_NAME_PATTERN)
    #: Document paths, the endpoints' identity within a snapshot.
    endpoints: list[str] = Field(min_length=1)


class VersionGroup(BaseModel):
    """What the rule made of the endpoints of one API version."""

    model_config = ConfigDict(extra="forbid")

    api_version: str = Field(min_length=1)
    resources: list[GroupedResource] = Field(default_factory=list)
    #: Endpoints whose URI has no constant segment after the version, or no URI.
    unassigned: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_contents(self) -> Self:
        # the rule makes a group only for a version it saw an endpoint of
        if not self.resources and not self.unassigned:
            raise ValueError(f"version group {self.api_version} holds no endpoint")
        names = [resource.name for resource in self.resources]
        if len(names) != len(set(names)):
            raise ValueError(f"resource names must be unique within {self.api_version}")
        return self


class EndpointGrouping(BaseModel):
    """The preliminary grouping of every endpoint of one snapshot.

    Each endpoint is in exactly one place - a resource, an "unassigned" list or
    "no version" - so the editor shows everything the scanner found, once.
    """

    model_config = ConfigDict(extra="forbid")

    versions: list[VersionGroup] = Field(default_factory=list)
    #: Endpoints the scanner found no API version for, or an empty one.
    no_version: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_placement(self) -> Self:
        versions = [group.api_version for group in self.versions]
        if len(versions) != len(set(versions)):
            raise ValueError("each API version must be grouped once")
        placed = [
            *self.no_version,
            *(
                path
                for group in self.versions
                for path in [
                    *group.unassigned,
                    *(p for r in group.resources for p in r.endpoints),
                ]
            ),
        ]
        if len(placed) != len(set(placed)):
            raise ValueError("an endpoint must be placed exactly once")
        return self


def group_endpoints(endpoints: Sequence[GroupableEndpoint]) -> EndpointGrouping:
    """Group a snapshot's endpoints into resources, per API version.

    Every list is sorted - versions by number (``v2`` before ``v10``), resource
    names and paths by text - so the result does not depend on the order the
    endpoints were read in.

    Raises :class:`NotAnEndpointError` for a document that is not an endpoint:
    the caller passed the wrong rows, and placing them would show pages as
    endpoints. Raises pydantic's ``ValidationError`` - a ``ValueError`` - when
    the result breaks an invariant of :class:`EndpointGrouping`, such as two
    endpoints with one path, which one snapshot cannot hold.
    """
    no_version: list[str] = []
    unassigned: defaultdict[str, list[str]] = defaultdict(list)
    placeable: defaultdict[str, list[_Placeable]] = defaultdict(list)
    for endpoint in endpoints:
        if endpoint.kind != ENDPOINT_KIND:
            raise NotAnEndpointError(
                f"{endpoint.path} is a {endpoint.kind!r} document, not an endpoint"
            )
        version = endpoint.api_version
        if not has_api_version(version):
            no_version.append(endpoint.path)
            continue
        names = tuple(
            _resource_name(s) for s in uri_segments(endpoint.uri) if s is not None
        )
        if names:
            placeable[version].append(_Placeable(endpoint.path, names))
        else:
            unassigned[version].append(endpoint.path)

    resources = {
        version: _resources(members, len(members) + len(unassigned.get(version, ())))
        for version, members in placeable.items()
    }

    return EndpointGrouping(
        versions=[
            VersionGroup(
                api_version=version,
                resources=[
                    GroupedResource(name=name, endpoints=sorted(paths))
                    for name, paths in sorted(resources.get(version, {}).items())
                ],
                unassigned=sorted(unassigned[version]),
            )
            for version in sorted(
                resources.keys() | unassigned.keys(), key=_version_order
            )
        ],
        no_version=sorted(no_version),
    )


def _resources(members: list[_Placeable], total: int) -> dict[str, list[str]]:
    """Name the resources of one version's placeable endpoints (ADR-0160).

    ``total`` counts every endpoint of the version, the unassigned ones too: a
    group is split when it holds more than half of them. Resources that come
    out with one name are one resource, wherever along the URI the name was
    found - telling those apart is ADR-0161's rule, not this one.
    """
    resources: defaultdict[str, list[str]] = defaultdict(list)
    for group in _branches(members, 0):
        _split(group, 1, total, resources)
    return resources


def _split(
    group: list[_Placeable],
    depth: int,
    total: int,
    resources: defaultdict[str, list[str]],
) -> None:
    """Place a group whose endpoints share their first ``depth`` names.

    A group of at most half of the version is one resource, named after the
    segment it was split off at. A larger one is split at the next segment
    where the endpoints that still have one differ; a segment they all share is
    skipped. An endpoint whose segments run out on the way is placed under its
    last one: there is nothing left to split it by.
    """
    if 2 * len(group) <= total:
        resources[group[0].names[depth - 1]].extend(e.path for e in group)
        return
    while True:
        going_on = []
        for endpoint in group:
            if len(endpoint.names) == depth:
                resources[endpoint.names[-1]].append(endpoint.path)
            else:
                going_on.append(endpoint)
        branches = _branches(going_on, depth)
        depth += 1
        if len(branches) != 1:
            for branch in branches:
                _split(branch, depth, total, resources)
            return
        [group] = branches


def _branches(members: list[_Placeable], index: int) -> list[list[_Placeable]]:
    """Group endpoints by their name at ``index``; each of them has one."""
    branches: defaultdict[str, list[_Placeable]] = defaultdict(list)
    for endpoint in members:
        branches[endpoint.names[index]].append(endpoint)
    return list(branches.values())


def has_api_version(api_version: str | None) -> bool:
    """Whether an endpoint names an API version at all (ADR-0059).

    An empty version names none, just as a missing one: it would be a version
    group, and a package ``services/<service>//<resource>/``, without a name.
    The grouping, the layout read and the layout edits all ask this, so an
    endpoint is in "no version" for every one of them or for none.
    """
    return bool(api_version)


def _version_order(version: str) -> tuple[list[int], str]:
    numbers = [int(n) for n in _VERSION_NUMBER_RE.findall(version)]
    return numbers, version


def uri_segments(uri: str | None) -> tuple[str | None, ...]:
    """Return decoded path segments after the version, with None for placeholders."""
    if uri is None:
        return ()
    # Read as written: placeholders, the query string, the version segment and
    # the "/" between segments are all found before anything is decoded, so
    # "%3F" and "%2F" stay inside their segment.
    path = URI_PLACEHOLDER_RE.sub(_PARAMETER, uri).split("?", 1)[0]
    version = API_VERSION_RE.search(path)
    after_version = path[version.end(1) :] if version else path
    segments = []
    for raw in after_version.split("/"):
        if not raw:
            continue
        segment = urllib.parse.unquote(raw)
        parameter = _PARAMETER in raw or not _BROKEN_PARAMETER.isdisjoint(segment)
        segments.append(None if parameter else segment)
    return tuple(segments)


def _resource_name(segment: str) -> str:
    name = _INVALID_NAME_CHAR_RE.sub("_", segment.lower())
    if name[0] not in string.ascii_lowercase:
        name = RESOURCE_NAME_PREFIX + name
    return name
