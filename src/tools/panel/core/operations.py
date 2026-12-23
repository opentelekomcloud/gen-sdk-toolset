"""Propose the default kind and SDK method name of each operation (ISS-0090)."""

from __future__ import annotations

import keyword
import re
from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from enum import StrEnum

from tools.panel.core.grouping import RESOURCE_NAME_PATTERN, uri_segments
from tools.shared.ir import Endpoint, HttpMethod


class OperationKind(StrEnum):
    get = "get"
    list = "list"
    create = "create"
    update = "update"
    delete = "delete"
    custom = "custom"


_ITEM_KINDS = {
    HttpMethod.GET: OperationKind.get,
    HttpMethod.PUT: OperationKind.update,
    HttpMethod.PATCH: OperationKind.update,
    HttpMethod.DELETE: OperationKind.delete,
}
_COLLECTION_KINDS = {
    HttpMethod.GET: OperationKind.list,
    HttpMethod.POST: OperationKind.create,
}

#: The modules every resource package has beside its methods (ADR-0121).
_PACKAGE_MODULES = frozenset({"common", "__init__"})

#: The longest name a user may give a method: far above any real one, and well
#: below what a file system takes for the module of the same name.
METHOD_NAME_MAX_LENGTH = 100


class MissingName(StrEnum):
    """Why the rule proposes no name for an operation (ADR-0139)."""

    same_call = "same_call"
    name_conflict = "name_conflict"
    no_segment = "no_segment"


@dataclass(frozen=True)
class SpecOperation:
    """One operation per source document, with its kind and name.

    :func:`propose_operations` gives the defaults; the specification puts what
    the user set by hand in their place. ``name`` is None exactly when
    ``missing_name`` says why. ``edited`` is whether the user set either.
    """

    path: str
    kind: OperationKind
    name: str | None
    missing_name: MissingName | None = None
    edited: bool = False
    endpoint: Endpoint = field(compare=False, kw_only=True)


_CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")


def _identifier(parts: tuple[str, ...]) -> str | None:
    words = [
        re.sub("[^a-z0-9]+", "_", _CAMEL_BOUNDARY.sub("_", part).lower()).strip("_")
        for part in parts
    ]
    name = "_".join(filter(None, words))
    if not name:
        return None
    if name[0].isdigit():
        name = "op_" + name
    return name + "_" if keyword.iskeyword(name) else name


# Plurals the suffix rules below get wrong.
_SINGULAR = {"aliases": "alias", "caches": "cache"}


def _singular(word: str) -> str:
    """Singular of the last word of a URI segment, by its suffix."""
    head, tail = re.fullmatch(r"(.*[-_])?(.*)", word).groups(default="")
    lower = tail.lower()
    if lower in _SINGULAR:
        return head + _SINGULAR[lower]
    if lower.endswith("ies"):
        return head + tail[:-3] + "y"
    if lower.endswith(("sses", "xes", "shes", "ches")):
        return head + tail[:-2]
    if lower.endswith("s") and not lower.endswith(("ss", "us", "sis")):
        return head + tail[:-1]
    return word


def _collections(
    all_segments: Sequence[tuple[str | None, ...]],
) -> set[tuple[str | None, ...]]:
    """Prefixes ending in a constant segment that some URI follows with a parameter."""
    return {
        segments[:i]
        for segments in all_segments
        for i in range(1, len(segments))
        if segments[i] is None and segments[i - 1] is not None
    }


def _kind(
    method: HttpMethod,
    segments: tuple[str | None, ...],
    collections: set[tuple[str | None, ...]],
) -> OperationKind:
    if segments[-1:] == (None,):
        if segments[:-1] in collections:
            return _ITEM_KINDS.get(method, OperationKind.custom)
        return OperationKind.custom
    if segments in collections:
        return _COLLECTION_KINDS.get(method, OperationKind.custom)
    return OperationKind.custom


def base_kind(method: HttpMethod, uri: str) -> OperationKind | None:
    """The base kind of an operation the user marked as base (ADR-0123).

    Told by the HTTP method and the shape of the URI alone, whatever the other
    endpoints of the resource are; None for a method no base kind stands for.
    """
    if method is HttpMethod.POST:
        return OperationKind.create
    if method is HttpMethod.GET and uri_segments(uri)[-1:] != (None,):
        return OperationKind.list
    return _ITEM_KINDS.get(method)


def is_method_name(name: str) -> bool:
    """Whether the user may give an SDK method this name (ADR-0121).

    A method is a function in a module of the same name, so the name has to be
    good for both: the pattern of a resource name, a length a file name can
    have, no Python keyword, and none of the modules the resource package
    already has.
    """
    return (
        len(name) <= METHOD_NAME_MAX_LENGTH
        and re.fullmatch(RESOURCE_NAME_PATTERN, name) is not None
        and not keyword.iskeyword(name)
        and name not in _PACKAGE_MODULES
    )


def _name(kind: OperationKind, segments: tuple[str | None, ...]) -> str | None:
    literals = tuple(s for s in segments if s is not None)
    nested = literals[1:]
    if kind is OperationKind.custom:
        return _identifier(nested or literals)
    if nested and kind is not OperationKind.list:
        nested = (*nested[:-1], _singular(nested[-1]))
    return _identifier((kind.value, *nested))


def propose_operations(endpoints: Sequence[Endpoint]) -> list[SpecOperation]:
    """Propose the kind and name of every endpoint assigned to one layout resource."""
    segments = {e.path: uri_segments(e.uri) for e in endpoints}
    methods = {e.path: e.method for e in endpoints}
    collections = _collections(list(segments.values()))
    kinds = {e.path: _kind(e.method, segments[e.path], collections) for e in endpoints}
    names = {path: _name(kinds[path], segments[path]) for path in segments}
    missing = {path: MissingName.no_segment for path in names if names[path] is None}

    # Documents of one HTTP method and URI: only the user can tell them apart.
    same_call: defaultdict[tuple[HttpMethod, str], list[str]] = defaultdict(list)
    for endpoint in endpoints:
        uri = endpoint.uri.split("?", 1)[0].rstrip("/")
        same_call[endpoint.method, uri].append(endpoint.path)
    for paths in same_call.values():
        if len(paths) > 1:
            for path in paths:
                names[path], missing[path] = None, MissingName.same_call

    # PATCH next to PUT on one item: both would be "update".
    puts = {
        (segments[path], names[path])
        for path in names
        if methods[path] is HttpMethod.PUT and kinds[path] is OperationKind.update
    }
    for path, name in names.items():
        if (
            name
            and methods[path] is HttpMethod.PATCH
            and kinds[path] is OperationKind.update
            and (segments[path], name) in puts
        ):
            names[path] = "patch" + name.removeprefix(OperationKind.update.value)

    prefixed = set()
    for paths in _same_name(names):
        several_methods = len({methods[path] for path in paths}) > 1
        has_base = any(kinds[path] is not OperationKind.custom for path in paths)
        if several_methods or has_base:
            for path in paths:
                if kinds[path] is OperationKind.custom:
                    names[path] = f"{methods[path].value.lower()}_{names[path]}"
                    prefixed.add(path)

    # A base name gives way only to a base name, a name as written in the URI
    # only to a base name or another such name.
    for paths in _same_name(names):
        base = [path for path in paths if kinds[path] is not OperationKind.custom]
        keep = base or [path for path in paths if path not in prefixed]
        for path in paths:
            if path not in keep or len(keep) > 1:
                names[path], missing[path] = None, MissingName.name_conflict

    by_path = {e.path: e for e in endpoints}
    return [
        SpecOperation(
            path, kinds[path], names[path], missing.get(path), endpoint=by_path[path]
        )
        for path in sorted(segments)
    ]


def _same_name(names: dict[str, str | None]) -> list[list[str]]:
    counts = Counter(name for name in names.values() if name)
    groups: defaultdict[str, list[str]] = defaultdict(list)
    for path, name in names.items():
        if name and counts[name] > 1:
            groups[name].append(path)
    return list(groups.values())
