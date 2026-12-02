"""The preliminary grouping of endpoints into resources (ISS-0031).

Pure tests: no database - the input is hand-built IR, the way the active
snapshot's endpoint documents deserialize, or an unsaved document row.
"""

import re

import pytest
from pydantic import ValidationError

from tools.panel.core.analytics import analyze_document
from tools.panel.core.analytics.snapshot import OverallStatus
from tools.panel.core.db.models import DocumentRecord
from tools.panel.core.grouping import (
    RESOURCE_NAME_PATTERN,
    EndpointGrouping,
    GroupedResource,
    NotAnEndpointError,
    VersionGroup,
    group_endpoints,
    has_api_version,
)
from tools.shared.ir import (
    ENDPOINT_KIND,
    Document,
    Endpoint,
    HttpMethod,
    Section,
    SectionName,
)
from tools.shared.scan import (
    DocumentScanResult,
    Issue,
    IssueCode,
    SectionScanResult,
    SectionStatus,
)

# ---------------------------------------------------------------------------
# Builders
# ---------------------------------------------------------------------------


def _endpoint(
    path: str,
    uri: str,
    api_version: str | None = "v1",
    *,
    body: SectionScanResult | None = None,
) -> Endpoint:
    return Endpoint(
        path=f"api-ref/source/{path}.rst",
        method=HttpMethod.GET,
        uri=uri,
        api_version=api_version,
        sections=[
            Section(
                name=name,
                scan_result=(
                    body
                    if body is not None and name is SectionName.BODY
                    else SectionScanResult(status=SectionStatus.MISSING)
                ),
            )
            for name in SectionName
        ],
        scan_result=DocumentScanResult(),
    )


def _row(
    path: str, uri: str | None, api_version: str | None, *, kind: str = ENDPOINT_KIND
) -> DocumentRecord:
    """An unsaved document row: its projected columns set, no payload."""
    return DocumentRecord(kind=kind, path=_path(path), uri=uri, api_version=api_version)


def _path(name: str) -> str:
    return f"api-ref/source/{name}.rst"


def _resources(grouping: EndpointGrouping, version: str) -> dict[str, list[str]]:
    """The resources of one version, by name."""
    [group] = [g for g in grouping.versions if g.api_version == version]
    return {resource.name: resource.endpoints for resource in group.resources}


def _unassigned(grouping: EndpointGrouping, version: str) -> list[str]:
    [group] = [g for g in grouping.versions if g.api_version == version]
    return group.unassigned


def _name_of(uri: str, api_version: str = "v1") -> str:
    """The single resource name the rule gives one endpoint."""
    grouping = group_endpoints([_endpoint("one", uri, api_version)])
    [name] = _resources(grouping, api_version)
    return name


# ---------------------------------------------------------------------------
# The first constant segment after the version
# ---------------------------------------------------------------------------


def test_endpoints_with_the_same_first_segment_share_a_resource() -> None:
    grouping = group_endpoints(
        [
            _endpoint("list", "/v1/{project_id}/servers"),
            _endpoint("show", "/v1/{project_id}/servers/{server_id}"),
        ]
    )

    assert _resources(grouping, "v1") == {"servers": [_path("list"), _path("show")]}
    assert _unassigned(grouping, "v1") == []
    assert grouping.no_version == []


def test_later_constant_segments_do_not_split_a_group_of_at_most_half() -> None:
    """A group of at most half of its version keeps the first-segment rule.

    `servers` is two of four endpoints, so its differing later segments do not
    split it; a threshold of "half or more" would.
    """
    grouping = group_endpoints(
        [
            _endpoint("list", "/v1/{project_id}/servers"),
            _endpoint("action", "/v1/{project_id}/servers/{server_id}/action"),
            _endpoint("flavors", "/v1/{project_id}/flavors"),
            _endpoint("flavor", "/v1/{project_id}/flavors/{id}/extra_specs"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "flavors": [_path("flavor"), _path("flavors")],
        "servers": [_path("action"), _path("list")],
    }


def test_path_parameters_before_the_segment_are_skipped() -> None:
    assert _name_of("/v2/{project_id}/{domain_id}/zones") == "zones"


def test_segments_before_the_version_segment_are_not_the_resource() -> None:
    assert _name_of("/autoscaling-api/v1/{project_id}/scaling_group") == (
        "scaling_group"
    )


def test_a_version_segment_after_a_parameter_is_still_skipped() -> None:
    assert _name_of("/{project_id}/v1/servers") == "servers"


def test_the_version_segment_is_found_whatever_its_case_and_minor_number() -> None:
    assert _name_of("/V3.1/{project_id}/tags", "v3.1") == "tags"


def test_without_a_version_segment_the_first_constant_segment_is_used() -> None:
    """The scanner took the version from the file path, not from the URI.

    Nothing is skipped as if it were a version: dropping the first segment
    anyway would leave only `{id}` here, and the endpoint would land in
    `unassigned` instead of `servers`.
    """
    assert _name_of("/servers/{id}", "v2") == "servers"
    assert _name_of("/{project_id}/servers/{id}", "v2") == "servers"


def test_a_segment_the_version_pattern_does_not_match_is_a_constant_segment() -> None:
    """Only the scanner's own version pattern says what a version segment is.

    `v1beta` is not one, so it is the only constant segment of this URI.
    """
    assert _name_of("/v1beta/{cluster_id}", "v2") == "v1beta"


def test_the_query_string_is_not_part_of_the_path() -> None:
    assert _name_of("/v2.1/{project_id}/servers?limit={limit}", "v2.1") == "servers"
    assert _name_of("/v2/servers?marker=abc", "v2") == "servers"


def test_a_parameter_whose_name_holds_a_slash_is_one_segment() -> None:
    """A slash inside a placeholder does not split it into a fake constant part.

    `{object/key}` is one parameter: neither `{object` nor `key}` becomes a
    name such as `r__object`.
    """
    assert _name_of("/v1/{bucket}/{object/key}/acl") == "acl"

    grouping = group_endpoints([_endpoint("object", "/v1/{bucket}/{object/key}")])

    assert _resources(grouping, "v1") == {}
    assert _unassigned(grouping, "v1") == [_path("object")]


def test_a_question_mark_inside_a_placeholder_does_not_start_the_query() -> None:
    """Placeholders are found before the query string is cut off.

    The scanner's URI pattern allows a `?` inside a placeholder. Cut at it, this
    URI would keep only `/v1/{filter` and the endpoint would wait in
    `unassigned` instead of joining `servers`.
    """
    assert _name_of("/v1/{filter?x}/servers") == "servers"


@pytest.mark.parametrize(
    "uri",
    [
        "/v1/{}/servers",
        "/v1/project_id}/servers",
    ],
)
def test_a_broken_placeholder_is_skipped_like_a_parameter(uri: str) -> None:
    """A brace never makes a name: `{}` would otherwise become `r___`.

    The scanner reads `{}` as a placeholder; the placeholder pattern does not.
    """
    assert _name_of(uri) == "servers"


def test_percent_encoding_is_undone_segment_by_segment() -> None:
    """An encoded placeholder is a parameter, not the name `r__7bproject_id_7d`."""
    assert _name_of("/v1/%7Bproject_id%7D/servers") == "servers"
    assert _name_of("/v1/%7bproject_id%7d/%7Bid%7D/servers") == "servers"
    assert _name_of("/v1/caf%C3%A9") == "caf_"


def test_an_encoded_question_mark_does_not_end_the_path() -> None:
    assert _name_of("/v1/a%3Fb/{id}") == "a_b"


def test_an_encoded_slash_does_not_split_a_segment() -> None:
    """`os%2Fkeypairs` is one segment as written, not a resource `os`."""
    assert _name_of("/v1/{project_id}/os%2Fkeypairs") == "os_keypairs"


def test_an_encoded_null_is_a_character_not_a_parameter() -> None:
    """`%00` decodes to the stand-in for parameters, but is no parameter.

    The stand-in is looked for before a segment is decoded, so `a%00b` still
    names the resource.
    """
    assert _name_of("/v1/a%00b/{id}") == "a_b"


def test_a_version_segment_at_the_end_of_the_uri_leaves_no_segment() -> None:
    """The scanner read `v1` from this URI's last segment, so nothing follows it.

    The constant segment before the version is not the resource (ADR-0160); the
    endpoint waits in `unassigned` for the user to place it.
    """
    grouping = group_endpoints([_endpoint("versioned", "/servers/v1")])

    assert _resources(grouping, "v1") == {}
    assert _unassigned(grouping, "v1") == [_path("versioned")]


def test_a_query_string_right_after_the_version_leaves_no_segment() -> None:
    grouping = group_endpoints([_endpoint("versions", "/v1?details=true")])

    assert _resources(grouping, "v1") == {}
    assert _unassigned(grouping, "v1") == [_path("versions")]


# ---------------------------------------------------------------------------
# Splitting a group of more than half of the version (ADR-0160)
# ---------------------------------------------------------------------------


def test_a_group_of_more_than_half_is_split_where_its_endpoints_differ() -> None:
    """The api-gateway case: shared segments are skipped until endpoints differ.

    `apigw` and `instances` are shared, so both are skipped and the endpoints
    are split at `apis` / `api-groups`. `instances`, which runs out at a skipped
    segment, is named after its last one; `apigw` alone after its only one.
    Without the split, all five would be one `apigw` resource.
    """
    grouping = group_endpoints(
        [
            _endpoint("root", "/v2/{project_id}/apigw", api_version="v2"),
            _endpoint(
                "instances", "/v2/{project_id}/apigw/instances", api_version="v2"
            ),
            _endpoint(
                "apis", "/v2/{project_id}/apigw/instances/{id}/apis", api_version="v2"
            ),
            _endpoint(
                "api",
                "/v2/{project_id}/apigw/instances/{id}/apis/{api_id}",
                api_version="v2",
            ),
            _endpoint(
                "groups",
                "/v2/{project_id}/apigw/instances/{id}/api-groups",
                api_version="v2",
            ),
            _endpoint("quotas", "/v2/{project_id}/quotas", api_version="v2"),
        ],
    )

    assert _resources(grouping, "v2") == {
        "apigw": [_path("root")],
        "api_groups": [_path("groups")],
        "apis": [_path("api"), _path("apis")],
        "instances": [_path("instances")],
        "quotas": [_path("quotas")],
    }


def test_exactly_half_of_the_version_is_not_split() -> None:
    grouping = group_endpoints(
        [
            _endpoint("apis", "/v1/apigw/apis"),
            _endpoint("groups", "/v1/apigw/groups"),
            _endpoint("quotas", "/v1/quotas"),
            _endpoint("tags", "/v1/tags"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "apigw": [_path("apis"), _path("groups")],
        "quotas": [_path("quotas")],
        "tags": [_path("tags")],
    }


def test_the_threshold_counts_the_unassigned_endpoints_of_the_version() -> None:
    """The unassigned endpoints count among "the version's endpoints".

    `apigw` is two of three endpoints and split, but two of four and whole;
    counting only placeable endpoints would split it both times.
    """
    apigw = [
        _endpoint("apis", "/v1/apigw/apis"),
        _endpoint("groups", "/v1/apigw/groups"),
    ]

    split = group_endpoints([*apigw, _endpoint("root", "/v1/{project_id}")])
    whole = group_endpoints(
        [
            *apigw,
            _endpoint("root", "/v1/{project_id}"),
            _endpoint("other", "/v1/{project_id}/{id}"),
        ]
    )

    assert _resources(split, "v1") == {
        "apis": [_path("apis")],
        "groups": [_path("groups")],
    }
    assert _resources(whole, "v1") == {"apigw": [_path("apis"), _path("groups")]}
    assert _unassigned(whole, "v1") == [_path("other"), _path("root")]


def test_the_threshold_is_counted_per_version() -> None:
    """Each version is weighed against its own endpoints, not the snapshot's.

    `servers` is all of v1 but only two of v2's four endpoints; a threshold
    over the whole snapshot would leave v1's `servers` whole.
    """
    grouping = group_endpoints(
        [
            _endpoint("v1-list", "/v1/servers/list"),
            _endpoint("v1-show", "/v1/servers/show"),
            _endpoint("v2-list", "/v2/servers/list", api_version="v2"),
            _endpoint("v2-show", "/v2/servers/show", api_version="v2"),
            _endpoint("v2-flavors", "/v2/flavors", api_version="v2"),
            _endpoint("v2-tags", "/v2/tags", api_version="v2"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "list": [_path("v1-list")],
        "show": [_path("v1-show")],
    }
    assert _resources(grouping, "v2") == {
        "flavors": [_path("v2-flavors")],
        "servers": [_path("v2-list"), _path("v2-show")],
        "tags": [_path("v2-tags")],
    }


def test_a_branch_still_over_half_is_split_again() -> None:
    grouping = group_endpoints(
        [
            _endpoint("apis", "/v1/apigw/instances/apis"),
            _endpoint("groups", "/v1/apigw/instances/groups"),
            _endpoint("envs", "/v1/apigw/instances/envs"),
            _endpoint("certs", "/v1/apigw/certificates"),
            _endpoint("quotas", "/v1/quotas"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "apis": [_path("apis")],
        "certificates": [_path("certs")],
        "envs": [_path("envs")],
        "groups": [_path("groups")],
        "quotas": [_path("quotas")],
    }


def test_a_branch_of_at_most_half_is_named_where_it_was_split_off() -> None:
    """A branch of at most half is named after the segment it was split off at.

    `apis` is two of four after the split, so its own later segments do not
    split it again into `apis` and `debug`.
    """
    grouping = group_endpoints(
        [
            _endpoint("apis", "/v1/apigw/apis"),
            _endpoint("debug", "/v1/apigw/apis/{id}/debug"),
            _endpoint("groups", "/v1/apigw/groups"),
            _endpoint("quotas", "/v1/quotas"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "apis": [_path("apis"), _path("debug")],
        "groups": [_path("groups")],
        "quotas": [_path("quotas")],
    }


def test_a_large_group_with_nothing_to_split_by_takes_its_last_segment() -> None:
    """With nothing to split by, an endpoint takes its last constant segment.

    Every shared segment is skipped (ADR-0160), so a large group whose
    endpoints never differ is not kept under its first segment.
    """
    assert _name_of("/v1/{project_id}/servers/{id}/action") == "action"

    grouping = group_endpoints(
        [
            _endpoint("list", "/v1/servers"),
            _endpoint("show", "/v1/servers/{id}"),
            _endpoint("action", "/v1/servers/{id}/action"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "action": [_path("action")],
        "servers": [_path("list"), _path("show")],
    }


def test_parameters_between_segments_do_not_stop_a_split() -> None:
    """Only constant segments are compared when a group is split.

    `{id}` and `{instance_id}` at one place are no difference: comparing
    parameter names would split at them and name nothing.
    """
    grouping = group_endpoints(
        [
            _endpoint("apis", "/v1/apigw/instances/{id}/apis"),
            _endpoint("groups", "/v1/apigw/instances/{instance_id}/groups"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "apis": [_path("apis")],
        "groups": [_path("groups")],
    }


# ---------------------------------------------------------------------------
# One name from different parts of the URI (ADR-0161)
# ---------------------------------------------------------------------------


def test_one_name_from_two_parts_of_the_uri_is_two_resources() -> None:
    """The name from deeper in the URI takes its previous segment.

    `backups` at the top has no segment before it and keeps its name. Merged,
    the two would be one `backups` resource from different parts of the API.
    """
    grouping = group_endpoints(
        [
            _endpoint("backups", "/v1/{project_id}/backups"),
            _endpoint("instance-backups", "/v1/instances/{id}/backups"),
            _endpoint("instance-backup", "/v1/instances/backups/{backup_id}"),
            _endpoint("flavors", "/v1/instances/{id}/flavors"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "backups": [_path("backups")],
        "flavors": [_path("flavors")],
        "instances_backups": [_path("instance-backup"), _path("instance-backups")],
    }
    assert _unassigned(grouping, "v1") == []


def test_only_the_names_that_still_clash_take_another_segment() -> None:
    """Three `backups` become `x_backups`, `q_backups`, `x_backups`.

    Only the two that still clash grow again; `q_backups` is distinct and
    stops, so it does not become `x_q_backups`.
    """
    endpoints = [
        _endpoint("a", "/v1/p/x/backups"),
        _endpoint("c", "/v1/p/x/q/backups"),
        _endpoint("b", "/v1/p/x/q/x/backups"),
        _endpoint("z1", "/v1/p/x/q/x/z1"),
        _endpoint("z2", "/v1/p/x/q/x/z2"),
    ]

    grouping = group_endpoints(endpoints)

    assert grouping == group_endpoints(endpoints[::-1])
    assert _resources(grouping, "v1") == {
        "p_x_backups": [_path("a")],
        "q_backups": [_path("c")],
        "q_x_backups": [_path("b")],
        "z1": [_path("z1")],
        "z2": [_path("z2")],
    }


def test_a_lengthened_name_differs_from_every_name_of_the_version() -> None:
    """`instances_backups` is taken, so the lengthened `backups` grows again.

    The resource whose own segment gave `instances_backups` keeps the name:
    only the lengthened one gives way.
    """
    grouping = group_endpoints(
        [
            _endpoint("backups", "/v1/backups"),
            _endpoint("taken", "/v1/instances-backups"),
            _endpoint("deep", "/v1/a/instances/backups"),
            _endpoint("flavors", "/v1/a/instances/flavors"),
            _endpoint("tags", "/v1/a/instances/tags"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "a_instances_backups": [_path("deep")],
        "backups": [_path("backups")],
        "flavors": [_path("flavors")],
        "instances_backups": [_path("taken")],
        "tags": [_path("tags")],
    }


def test_a_name_that_cannot_be_told_apart_leaves_its_endpoints_unassigned() -> None:
    """With no segment left to take, the lengthened resource is not made.

    `instances_backups` is taken and `instances` is the first segment, so the
    endpoints wait in "unassigned" rather than share a name or get one invented.
    """
    grouping = group_endpoints(
        [
            _endpoint("backups", "/v1/backups"),
            _endpoint("taken", "/v1/instances-backups"),
            _endpoint("instance-backups", "/v1/instances/{id}/backups"),
            _endpoint("instance-backup", "/v1/instances/backups/{backup_id}"),
            _endpoint("flavors", "/v1/instances/{id}/flavors"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "backups": [_path("backups")],
        "flavors": [_path("flavors")],
        "instances_backups": [_path("taken")],
    }
    assert _unassigned(grouping, "v1") == [
        _path("instance-backup"),
        _path("instance-backups"),
    ]


def test_a_lengthened_name_is_normalized_as_one_name() -> None:
    """`x` + `2FA` + `backups` is `x_2fa_backups`, not `x_r_2fa_backups`.

    The `r_` prefix belongs in front of a whole name that starts with no
    letter, not in front of each segment joined into it.
    """
    grouping = group_endpoints(
        [
            _endpoint("backups", "/v1/backups"),
            _endpoint("taken", "/v1/2fa-backups"),
            _endpoint("deep", "/v1/x/2FA/backups"),
            _endpoint("devices", "/v1/x/2FA/devices"),
            _endpoint("keys", "/v1/x/2FA/keys"),
        ]
    )

    names = _resources(grouping, "v1")
    assert names == {
        "backups": [_path("backups")],
        "devices": [_path("devices")],
        "keys": [_path("keys")],
        "r_2fa_backups": [_path("taken")],
        "x_2fa_backups": [_path("deep")],
    }
    assert all(re.fullmatch(RESOURCE_NAME_PATTERN, name) for name in names)


def test_a_lengthened_name_does_not_depend_on_document_paths() -> None:
    """`/a/1/x` and `/a/r_1/y` share the resource `(a, r_1)` but not its spelling.

    Lengthened, it would be `a_1` or `a_r_1`. Taken from the endpoint with the
    first path, renaming a documentation file would rename the resource - and
    as `a_r_1`, which `/a_r_1` already has, it would have no segment left to
    take and its endpoints would go to "unassigned".
    """
    uris = {
        "one": "/v1/a/1/x",
        "r-one": "/v1/a/r_1/y",
        "flavors": "/v1/a/flavors",
        "tags": "/v1/a/tags",
        "top": "/v1/1",
        "taken": "/v1/a_r_1",
    }

    def placed(rename: dict[str, str]) -> tuple[dict[str, list[str]], list[str]]:
        grouping = group_endpoints(
            [_endpoint(rename.get(name, name), uri) for name, uri in uris.items()]
        )
        uri_of = {_path(rename.get(name, name)): uri for name, uri in uris.items()}
        return {
            name: sorted(uri_of[path] for path in paths)
            for name, paths in _resources(grouping, "v1").items()
        }, sorted(uri_of[path] for path in _unassigned(grouping, "v1"))

    as_named = placed({})

    assert as_named == placed({"one": "z-one", "r-one": "a-r-one"})
    assert as_named == (
        {
            "a_1": ["/v1/a/1/x", "/v1/a/r_1/y"],
            "a_r_1": ["/v1/a_r_1"],
            "flavors": ["/v1/a/flavors"],
            "r_1": ["/v1/1"],
            "tags": ["/v1/a/tags"],
        },
        [],
    )


# ---------------------------------------------------------------------------
# A name that is a Python keyword (ADR-0137)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("segment", ["class", "import", "from", "lambda", "Class"])
def test_a_keyword_name_makes_no_resource_and_its_endpoints_unassigned(
    segment: str,
) -> None:
    """A package named `class` cannot be imported, so no resource is made.

    No name is invented for it either - neither `r_class` nor `class_`: the
    endpoints wait in "unassigned" for the user to place them. `Class` is
    checked after normalization, as the name it would become.
    """
    grouping = group_endpoints(
        [
            _endpoint("list", f"/v1/{{project_id}}/{segment}"),
            _endpoint("show", f"/v1/{{project_id}}/{segment}/{{id}}"),
            _endpoint("servers", "/v1/{project_id}/servers"),
            _endpoint("flavors", "/v1/{project_id}/flavors"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "flavors": [_path("flavors")],
        "servers": [_path("servers")],
    }
    assert _unassigned(grouping, "v1") == [_path("list"), _path("show")]


@pytest.mark.parametrize(
    ("segment", "name"),
    [("match", "match"), ("case", "case"), ("type", "type"), ("None", "none")],
)
def test_a_soft_keyword_or_a_lowered_keyword_is_still_a_name(
    segment: str, name: str
) -> None:
    """`match` or `type` packages import fine, so they stay resource names.

    `None` normalizes to `none`, which is no keyword: refusing it would send
    endpoints to "unassigned" for a name that works.
    """
    assert _name_of(f"/v1/{{project_id}}/{segment}") == name


def test_a_keyword_is_checked_on_the_final_name_after_lengthening() -> None:
    """`class` at the top still clashes with `class` under `instances`.

    The deeper one lengthens into the valid `instances_class` and is made; the
    top one, with no segment before it, keeps `class` and is not made.
    """
    grouping = group_endpoints(
        [
            _endpoint("top", "/v1/class/{id}"),
            _endpoint("deep", "/v1/instances/class"),
            _endpoint("flavors", "/v1/instances/flavors"),
            _endpoint("tags", "/v1/instances/tags"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "flavors": [_path("flavors")],
        "instances_class": [_path("deep")],
        "tags": [_path("tags")],
    }
    assert _unassigned(grouping, "v1") == [_path("top")]


def test_a_keyword_with_segments_before_it_is_not_lengthened() -> None:
    """A keyword clashes with no other name here, so nothing lengthens it.

    `instances_class` would be a valid name, but the rule would have made it up
    for the keyword alone (ADR-0137): the endpoint waits in "unassigned".
    """
    grouping = group_endpoints(
        [
            _endpoint("class", "/v1/instances/class"),
            _endpoint("flavors", "/v1/instances/flavors"),
            _endpoint("tags", "/v1/instances/tags"),
        ]
    )

    assert _resources(grouping, "v1") == {
        "flavors": [_path("flavors")],
        "tags": [_path("tags")],
    }
    assert _unassigned(grouping, "v1") == [_path("class")]


# ---------------------------------------------------------------------------
# What the rule cannot place
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "uri",
    [
        "/v1/{project_id}",
        "/v1/{project_id}/{server_id}",
        "/v1/",
        "/v1",
        "/v1/{project_id}/{name}.json",
    ],
)
def test_no_constant_segment_after_the_version_is_unassigned(uri: str) -> None:
    grouping = group_endpoints([_endpoint("root", uri)])

    assert _resources(grouping, "v1") == {}
    assert _unassigned(grouping, "v1") == [_path("root")]


def test_an_endpoint_without_a_version_is_in_no_version_even_with_a_segment() -> None:
    grouping = group_endpoints(
        [
            _endpoint("list", "/servers", api_version=None),
            _endpoint("show", "/v1/servers/{id}", api_version=None),
        ]
    )

    assert grouping.no_version == [_path("list"), _path("show")]
    assert grouping.versions == []


def test_an_empty_version_is_no_version_rather_than_a_nameless_group() -> None:
    grouping = group_endpoints([_endpoint("blank", "/v1/servers", api_version="")])

    assert grouping.no_version == [_path("blank")]
    assert grouping.versions == []


def test_endpoints_are_grouped_whatever_their_status() -> None:
    """ADR-0058: a broken endpoint is in the editor too, for the user to place."""
    broken = SectionScanResult(
        status=SectionStatus.FAILED,
        issues=[Issue(code=IssueCode.MALFORMED_GRID_TABLE)],
    )
    endpoint = _endpoint("broken", "/v1/servers/{id}", body=broken)
    assert analyze_document(endpoint).overall_status is not OverallStatus.OK

    grouping = group_endpoints([_endpoint("ok", "/v1/servers"), endpoint])

    assert _resources(grouping, "v1") == {"servers": [_path("broken"), _path("ok")]}


# ---------------------------------------------------------------------------
# Resource names
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("segment", "name"),
    [
        ("Servers", "servers"),
        ("os-keypairs", "os_keypairs"),
        ("servers.json", "servers_json"),
        ("a--b", "a__b"),
        ("snake_case_2", "snake_case_2"),
        ("café", "caf_"),
        ("2fa", "r_2fa"),
        ("_private", "r__private"),
        ("-x", "r__x"),
    ],
)
def test_a_segment_is_normalized_into_a_valid_name(segment: str, name: str) -> None:
    """Lower case, invalid characters to `_`, `r_` before a non-letter - no more."""
    assert _name_of(f"/v1/{{project_id}}/{segment}") == name
    assert re.fullmatch(RESOURCE_NAME_PATTERN, name)


def test_segments_that_normalize_to_one_name_share_a_resource() -> None:
    grouping = group_endpoints(
        [
            _endpoint("dash", "/v2/os-keypairs", api_version="v2"),
            _endpoint("underscore", "/v2/os_keypairs/{name}", api_version="v2"),
            _endpoint("upper", "/v2/OS-Keypairs/{name}/detail", api_version="v2"),
            # three of six, so `os_keypairs` is not split by its later segments
            *(
                _endpoint(f"servers-{n}", "/v2/servers", api_version="v2")
                for n in "abc"
            ),
        ],
    )

    assert _resources(grouping, "v2") == {
        "os_keypairs": [_path("dash"), _path("underscore"), _path("upper")],
        "servers": [_path("servers-a"), _path("servers-b"), _path("servers-c")],
    }


def test_segments_that_normalize_to_one_name_are_one_branch_of_a_split() -> None:
    """Normalized names, not raw segments, are compared when a group is split.

    `OS-Keypairs` and `os_keypairs` under `nova` are one branch of three of four
    endpoints, so it is split again. Compared raw, they would be branches of one
    and two, neither over half, and `a`, `b` and `c` would not be split off.
    """
    grouping = group_endpoints(
        [
            _endpoint("upper", "/v2/nova/OS-Keypairs/a", api_version="v2"),
            _endpoint("lower-b", "/v2/nova/os_keypairs/b", api_version="v2"),
            _endpoint("lower-c", "/v2/nova/os_keypairs/c", api_version="v2"),
            _endpoint("flavors", "/v2/nova/flavors", api_version="v2"),
        ],
    )

    assert _resources(grouping, "v2") == {
        "a": [_path("upper")],
        "b": [_path("lower-b")],
        "c": [_path("lower-c")],
        "flavors": [_path("flavors")],
    }


def test_the_same_name_in_two_versions_is_two_resources() -> None:
    grouping = group_endpoints(
        [
            _endpoint("v1-list", "/v1/{project_id}/servers"),
            _endpoint("v2-list", "/v2/{project_id}/servers", api_version="v2"),
        ]
    )

    assert _resources(grouping, "v1") == {"servers": [_path("v1-list")]}
    assert _resources(grouping, "v2") == {"servers": [_path("v2-list")]}


# ---------------------------------------------------------------------------
# The whole result
# ---------------------------------------------------------------------------


def test_every_endpoint_is_placed_exactly_once() -> None:
    endpoints = [
        _endpoint("servers", "/v1/{project_id}/servers"),
        _endpoint("server", "/v1/{project_id}/servers/{id}"),
        _endpoint("flavors", "/v1/{project_id}/flavors"),
        _endpoint("root", "/v1/{project_id}"),
        _endpoint("v2", "/v2/{project_id}/servers", api_version="v2"),
        _endpoint("bare", "/servers", api_version=None),
    ]

    grouping = group_endpoints(endpoints)

    placed = [
        *grouping.no_version,
        *(
            path
            for group in grouping.versions
            for path in [
                *group.unassigned,
                *(p for r in group.resources for p in r.endpoints),
            ]
        ),
    ]
    assert sorted(placed) == sorted(e.path for e in endpoints)
    assert [g.api_version for g in grouping.versions] == ["v1", "v2"]
    assert _resources(grouping, "v1") == {
        "flavors": [_path("flavors")],
        "servers": [_path("server"), _path("servers")],
    }
    assert _unassigned(grouping, "v1") == [_path("root")]
    assert grouping.no_version == [_path("bare")]


def test_versions_are_ordered_by_number_not_by_text() -> None:
    grouping = group_endpoints(
        [
            _endpoint(version, f"/{version}/servers", api_version=version)
            for version in ["v10", "v2.1", "v1", "v2", "v2.10"]
        ]
    )

    assert [g.api_version for g in grouping.versions] == [
        "v1",
        "v2",
        "v2.1",
        "v2.10",
        "v10",
    ]


def test_the_result_does_not_depend_on_the_order_the_endpoints_came_in() -> None:
    endpoints = [
        _endpoint("g", "/v10/{project_id}/zones", api_version="v10"),
        _endpoint("b", "/v2/{project_id}/zones", api_version="v2"),
        _endpoint("a", "/v1/{project_id}/servers"),
        _endpoint("c", "/v1/{project_id}"),
        _endpoint("d", "/v1/{project_id}/flavors"),
        _endpoint("e", "/zones", api_version=None),
        _endpoint("f", "/v1/{project_id}/servers/{id}"),
        _endpoint("h", "/v1/{project_id}/{id}"),
        _endpoint("i", "/flavors", api_version=None),
    ]

    grouping = group_endpoints(endpoints)

    assert grouping == group_endpoints(endpoints[::-1])
    # two items in every list, so each list's order is actually tested; a dict
    # compares without order, hence the names as a list
    [v1] = [group for group in grouping.versions if group.api_version == "v1"]
    assert [resource.name for resource in v1.resources] == ["flavors", "servers"]
    assert _resources(grouping, "v1")["servers"] == [_path("a"), _path("f")]
    assert _unassigned(grouping, "v1") == [_path("c"), _path("h")]
    assert grouping.no_version == [_path("e"), _path("i")]


def test_document_rows_are_grouped_from_their_projected_columns() -> None:
    """The caller need not deserialize payloads: the projected columns suffice.

    The rows carry no payload at all. A row's URI is nullable; without one there
    is no segment, so the endpoint is unassigned rather than dropped.
    """
    rows = [
        _row("list", "/v1/{project_id}/servers", "v1"),
        _row("no-uri", None, "v1"),
        _row("bare", "/servers", None),
    ]

    grouping = group_endpoints(rows)

    assert _resources(grouping, "v1") == {"servers": [_path("list")]}
    assert _unassigned(grouping, "v1") == [_path("no-uri")]
    assert grouping.no_version == [_path("bare")]


def test_a_document_that_is_not_an_endpoint_is_refused() -> None:
    """A caller that forgot to filter by kind fails instead of filling the lists.

    A page has no version and no URI, so it would land in "no version" and be
    shown there as an endpoint.
    """
    page = _row("overview", None, None, kind=Document.model_fields["kind"].default)

    with pytest.raises(NotAnEndpointError, match="not an endpoint") as refused:
        group_endpoints([_row("list", "/v1/servers", "v1"), page])

    # a caller error: `except ValueError` around the call - which catches the
    # ValidationError of a broken grouping invariant - does not swallow it
    assert not isinstance(refused.value, ValueError)


def test_no_endpoints_give_an_empty_grouping() -> None:
    assert group_endpoints([]) == EndpointGrouping()


def test_one_path_given_twice_is_refused_rather_than_placed_twice() -> None:
    with pytest.raises(ValidationError, match="exactly once"):
        group_endpoints(
            [
                _endpoint("same", "/v1/servers"),
                _endpoint("same", "/v1/{project_id}"),
            ]
        )


# ---------------------------------------------------------------------------
# The models refuse what the rule may not produce
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["Servers", "os-keypairs", "2fa", "_x", ""])
def test_a_resource_name_outside_the_pattern_is_refused(name: str) -> None:
    with pytest.raises(ValidationError):
        GroupedResource(name=name, endpoints=[_path("one")])


def test_a_resource_without_endpoints_is_refused() -> None:
    with pytest.raises(ValidationError):
        GroupedResource(name="servers", endpoints=[])


def test_two_resources_of_one_name_in_one_version_are_refused() -> None:
    with pytest.raises(ValidationError, match="unique"):
        VersionGroup(
            api_version="v1",
            resources=[
                GroupedResource(name="servers", endpoints=[_path("a")]),
                GroupedResource(name="servers", endpoints=[_path("b")]),
            ],
        )


def test_a_version_group_without_a_version_is_refused() -> None:
    with pytest.raises(ValidationError):
        VersionGroup(api_version="", unassigned=[_path("a")])


def test_a_version_group_without_endpoints_is_refused() -> None:
    with pytest.raises(ValidationError, match="holds no endpoint"):
        VersionGroup(api_version="v1")


def test_one_version_grouped_twice_is_refused() -> None:
    with pytest.raises(ValidationError, match="grouped once"):
        EndpointGrouping(
            versions=[
                VersionGroup(api_version="v1", unassigned=[_path("a")]),
                VersionGroup(api_version="v1", unassigned=[_path("b")]),
            ]
        )


def test_an_endpoint_in_a_resource_and_in_unassigned_is_refused() -> None:
    with pytest.raises(ValidationError, match="exactly once"):
        EndpointGrouping(
            versions=[
                VersionGroup(
                    api_version="v1",
                    resources=[GroupedResource(name="servers", endpoints=[_path("a")])],
                    unassigned=[_path("a")],
                )
            ]
        )


def test_an_endpoint_in_two_versions_is_refused() -> None:
    with pytest.raises(ValidationError, match="exactly once"):
        EndpointGrouping(
            versions=[
                VersionGroup(api_version="v1", unassigned=[_path("a")]),
                VersionGroup(api_version="v2", unassigned=[_path("a")]),
            ],
            no_version=[],
        )


def test_an_endpoint_in_no_version_and_in_a_version_is_refused() -> None:
    with pytest.raises(ValidationError, match="exactly once"):
        EndpointGrouping(
            versions=[VersionGroup(api_version="v1", unassigned=[_path("a")])],
            no_version=[_path("a")],
        )


@pytest.mark.parametrize(
    ("api_version", "named"), [(None, False), ("", False), ("v1", True)]
)
def test_an_empty_version_names_no_version_just_as_a_missing_one(
    api_version: str | None, named: bool
) -> None:
    """The one rule the grouping, the layout read and the layout edits share."""
    assert has_api_version(api_version) is named
