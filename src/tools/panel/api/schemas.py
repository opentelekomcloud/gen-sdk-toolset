"""Pydantic request/response models for the panel API.

The read models are projections of what ingest already persisted: a Service
plus its active Snapshot and that snapshot's documents. Nothing here
recomputes a scan number - if a value is not in the database, it is derived by
:mod:`tools.panel.core.service_state`, never guessed. A Snapshot's numbers come
as :class:`SnapshotFigures`, which leave out the documents the user excluded.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from urllib.parse import quote

from pydantic import BaseModel, Field, field_validator, model_validator

from tools.panel.core.analytics import document_from_payload, issues_by_code
from tools.panel.core.db.models import (
    DocumentRecord,
    JobKind,
    JobStatus,
    ManualKind,
    RepositoryScanJob,
    Service,
)
from tools.panel.core.grouping import RESOURCE_NAME_PATTERN
from tools.panel.core.layout import LayoutVersion, PlacedResource, ServiceLayout
from tools.panel.core.operations import (
    METHOD_NAME_MAX_LENGTH,
    MissingName,
    OperationKind,
    SpecOperation,
    is_method_name,
)
from tools.panel.core.service_state import (
    RescanReason,
    ScanStatus,
    ServiceState,
    SnapshotFigures,
    clean_endpoint_share,
    failed_job,
    read_in_full_share,
    status_documents,
)
from tools.panel.core.spec import ResourceSpec
from tools.shared.ir import Endpoint, HttpMethod, SectionName

#: Every section name the UI renders, so a service scanned before a section
#: existed still gets the full strip instead of a ragged one.
_SECTION_NAMES = [name.value for name in SectionName]
_TOP_ISSUES_SHOWN = 10
#: Where a persisted document can be read in the original repository. Pinned to
#: the scanned commit, not to a branch: the page must show what was parsed, not
#: what the documentation looks like now.
_SOURCE_URL = "https://github.com/{repo}/blob/{commit}/{path}"


def source_url(*, repo: str, commit_hash: str, path: str) -> str:
    """Return the upstream URL of one scanned document.

    The path is percent-encoded segment by segment: a ``#``, ``?``, ``%`` or
    space in a file name would otherwise end the path or be read as an escape,
    and the link would open another file or none.
    """
    return _SOURCE_URL.format(repo=repo, commit=commit_hash, path=quote(path, safe="/"))


class ScanRequest(BaseModel):
    """Body for launching a scan.

    ``initiated_by`` is still accepted, and still ignored: the Job records the
    authenticated caller instead, because a self-reported name is not an
    attribution. The field stays required so a client written against the older
    contract keeps working - dropping it would be the breaking change.
    """

    initiated_by: str = Field(min_length=1)


class ExcludeRequest(BaseModel):
    """Body for excluding a service: why.

    The reason is the entire audit record. Restoring a service deletes its
    exclusion row rather than archiving it, so this text is the only thing
    that ever explains why the service was hidden - a blank one is refused
    rather than stored as whitespace that reads as filled in.

    Who decided is no longer read from here: ``excluded_by`` is the
    authenticated caller. The field is kept for contract compatibility, as on
    ``ScanRequest``.
    """

    reason: str = Field(min_length=1)
    initiated_by: str = Field(min_length=1)

    @field_validator("reason", "initiated_by")
    @classmethod
    def _reject_blank(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("must not be blank")
        return stripped


class DocumentExclusionRequest(BaseModel):
    """Body for excluding a document of a service, or cancelling that.

    The document is named by its ``path`` in the service repository, as the
    exclusion is stored: a document id changes with every scan, the path does
    not (ADR-0150). There is no reason to give (ADR-0153). The path is matched
    as sent, so it is not trimmed; a blank one is refused, and so is one with
    a NUL character, which no repository path holds and PostgreSQL cannot
    store or compare as text - a ``422`` here, not a ``500`` there.
    """

    path: str = Field(min_length=1)

    @field_validator("path")
    @classmethod
    def _reject_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("must not be blank")
        if "\x00" in value:
            raise ValueError("must not contain a NUL character")
        return value


class ActivateSnapshotRequest(BaseModel):
    """Body for activating a stored Snapshot.

    Its own model rather than a reuse of ``ScanRequest``, because the two are
    persisted differently: a scan's initiator lands on the Job, while an
    activation is only logged - there is no activation audit table. Either way
    the name comes from the token now, not from here.
    """

    initiated_by: str = Field(min_length=1)


class StartScanResponse(BaseModel):
    """Returned immediately when a scan Job is queued."""

    job_id: int


class JobResponse(BaseModel):
    """Job view for frontend polling (GET /api/jobs/{id})."""

    id: int
    service_id: int
    repository: str
    kind: JobKind
    status: JobStatus
    scanner_version: str | None
    commit_hash: str | None
    error: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None

    @classmethod
    def from_job(cls, job: RepositoryScanJob) -> JobResponse:
        """Build the response from a Job.

        ``scanner_version`` and ``commit_hash`` come from the Job's *result*
        Snapshot, or None when the Job produced no result. That is the reused
        Snapshot when the scan found nothing changed, so a poll after an
        unchanged re-scan still reports the commit that was read rather than
        blanking out because this Job created no Snapshot of its own.
        """
        snapshot = job.result_snapshot
        return cls(
            id=job.id,
            service_id=job.service_id,
            repository=job.service.repo,
            kind=job.kind,
            status=job.status,
            scanner_version=snapshot.scanner_version if snapshot else None,
            commit_hash=snapshot.commit_hash if snapshot else None,
            error=job.error,
            created_at=job.created_at,
            started_at=job.started_at,
            finished_at=job.finished_at,
        )


class IssueCount(BaseModel):
    """One issue code and how often it occurred."""

    code: str
    count: int


class SnapshotResponse(BaseModel):
    """One persisted scan snapshot (the `snapshot` row).

    Its counts and shares leave out the documents the user excluded
    (ADR-0148, ADR-0154): the row itself keeps what the scan found.
    """

    id: int
    source_job_id: int
    branch: str
    commit_hash: str
    scanner_version: str
    document_schema_version: str
    documents_total: int
    endpoints_total: int
    non_endpoint_documents: int
    issues_total: int
    ok_count: int
    partial_count: int
    failed_count: int
    unsupported_count: int
    #: Documents with a scan status the user excluded from this Snapshot - left
    #: out of every count here, so ``0`` documents can be told from "all
    #: excluded" (``SnapshotFigures.manually_excluded``).
    manually_excluded: int
    #: Documentation quality: percent of documents with no diagnostic at all.
    docs_ok: int | None
    #: Processing quality: percent of documents the scanner read end to end.
    #: Kept next to the first number so neither can be mistaken for the other.
    parser_ok: int | None
    #: The row-level detail behind parser_ok: the share of documented parameter
    #: rows that were recognized. Blind to content that was never read at all.
    completeness: float | None
    #: When this result first appeared.
    created_at: datetime
    #: When a successful scan last reproduced this result. Equal to
    #: `created_at` until a rescan finds nothing changed, which stores no new
    #: snapshot and moves this instead - so it is what the UI shows as the date
    #: of a snapshot, or an unchanged rescan would look like nothing happened.
    last_scanned_at: datetime

    @classmethod
    def from_snapshot(cls, figures: SnapshotFigures) -> SnapshotResponse:
        snapshot = figures.snapshot
        return cls(
            id=snapshot.id,
            source_job_id=snapshot.source_job_id,
            branch=snapshot.branch,
            commit_hash=snapshot.commit_hash,
            scanner_version=snapshot.scanner_version,
            document_schema_version=snapshot.document_schema_version,
            documents_total=figures.documents_total,
            endpoints_total=figures.endpoints_total,
            non_endpoint_documents=figures.non_endpoint_documents,
            issues_total=figures.issues_total,
            ok_count=figures.ok_count,
            partial_count=figures.partial_count,
            failed_count=figures.failed_count,
            unsupported_count=figures.unsupported_count,
            manually_excluded=figures.manually_excluded,
            docs_ok=_docs_ok(figures),
            parser_ok=_parser_ok(figures),
            completeness=figures.completeness,
            created_at=snapshot.created_at,
            last_scanned_at=snapshot.last_scanned_at,
        )


class SnapshotsResponse(BaseModel):
    """A service's snapshot history, newest first."""

    items: list[SnapshotResponse]
    active_id: int | None
    latest_id: int | None


class ServiceListItem(BaseModel):
    """One row of the registry, served from the service's active Snapshot.

    ``documents`` counts the documents that have a scan status, so it always
    equals the sum of ``overall_breakdown``. Pages that are not API documents
    are counted separately (see ``ServiceDetailResponse.non_endpoint_documents``)
    rather than folded into a status they do not have.

    Every count and share leaves out the documents the user excluded
    (ADR-0148, ADR-0154), and so does ``scan_status``: an excluded document
    takes no part in the scan.
    """

    #: The identifier every route and link uses: Service.repo, always unique.
    name: str
    #: What the UI prints: Service.name, short enough to read in a table.
    label: str
    scan_status: ScanStatus
    documents: int | None
    #: Documents with a scan status the user excluded from the active
    #: Snapshot - the rows the Scan documents list marks (ADR-0152), left out
    #: of every other number here. ``None`` without an active Snapshot, as
    #: ``documents``. Tells a service whose documents are all excluded from
    #: one where the scan found none.
    manually_excluded: int | None
    #: Of those documents, the ones read end to end. The rest had content we
    #: could not read, so nothing about them is claimed with certainty.
    read_in_full: int | None
    #: Whole percent of documents scanned without a single diagnostic - the
    #: panel's measure of the documentation, not of the parser. The parser's
    #: own coverage lives on the snapshot as `completeness`.
    docs_ok: int | None
    scanner_version: str | None
    #: When the repository was last scanned successfully - every success, not
    #: only the ones that changed something. Read from the latest snapshot's
    #: `last_scanned_at`, so it is distinct from that snapshot's `created_at`,
    #: which is when the result last moved.
    scanned_at: datetime | None
    docs_changed: bool
    rescan_reason: RescanReason | None
    overall_breakdown: dict[str, int]
    #: The part of each status bucket that was not read in full. The bar shows
    #: it grey, taken out of the colour rather than added on top of it.
    unread_breakdown: dict[str, int]
    #: Documents where something stayed unread. While this is above zero,
    #: `docs_ok` is an upper bound: defects can hide in what we did not read.
    unread_documents: int
    #: Documents read end to end whose parameter rows we could not all
    #: recognize. read_in_full + rows_unrecognized + unread_documents equals
    #: `documents`, so nothing is left unaccounted for.
    rows_unrecognized: int
    section_rollup: dict[str, dict[str, int]]
    error: str | None
    error_at: datetime | None
    job_id: int | None = None
    initiated_by: str | None = None
    started_at: datetime | None = None

    @classmethod
    def from_service(cls, service: Service, state: ServiceState) -> ServiceListItem:
        snapshot = state.active_figures
        failed = _failed_job(state)
        active_job = state.active_job
        return cls(
            name=service.repo,
            label=service.name,
            scan_status=state.scan_status,
            documents=_status_documents(snapshot),
            manually_excluded=snapshot.manually_excluded if snapshot else None,
            read_in_full=(
                _analytics(snapshot).get("read_in_full") if snapshot else None
            ),
            docs_ok=_docs_ok(snapshot),
            scanner_version=(
                state.active_snapshot.scanner_version if state.active_snapshot else None
            ),
            # From the *latest* Snapshot, not the active one: an unchanged
            # rescan bumps its last_scanned_at instead of storing a new row, so
            # this is the last successful scan whichever snapshot is on screen.
            scanned_at=(
                state.latest_snapshot.last_scanned_at if state.latest_snapshot else None
            ),
            docs_changed=state.docs_changed,
            rescan_reason=state.rescan_reason,
            overall_breakdown=_overall_breakdown(snapshot),
            unread_breakdown=_analytics(snapshot).get("unread_by_status", {}),
            unread_documents=_analytics(snapshot).get("unread_documents", 0),
            rows_unrecognized=_analytics(snapshot).get("rows_unrecognized", 0),
            section_rollup=_section_rollup(snapshot),
            error=failed.error if failed else None,
            error_at=failed.finished_at if failed else None,
            job_id=active_job.id if active_job else None,
            initiated_by=active_job.initiated_by if active_job else None,
            started_at=active_job.started_at if active_job else None,
        )


class ServicesResponse(BaseModel):
    """The registry: matching rows plus the count behind every filter chip."""

    items: list[ServiceListItem]
    counts: dict[str, int]


class ServiceDetailResponse(ServiceListItem):
    """The service page: the registry row plus what only the detail view shows."""

    active_snapshot: SnapshotResponse | None
    latest_snapshot: SnapshotResponse | None
    head_commit: str | None
    interruption: dict[str, Any] | None
    top_issues: list[IssueCount]
    non_endpoint_documents: int

    @classmethod
    def from_service(
        cls, service: Service, state: ServiceState
    ) -> ServiceDetailResponse:
        row = ServiceListItem.from_service(service, state)
        snapshot = state.active_figures
        failed = _failed_job(state)
        return cls(
            **row.model_dump(),
            active_snapshot=(
                SnapshotResponse.from_snapshot(snapshot) if snapshot else None
            ),
            latest_snapshot=(
                SnapshotResponse.from_snapshot(state.latest_figures)
                if state.latest_figures
                else None
            ),
            head_commit=service.head_commit,
            interruption=failed.interruption if failed else None,
            top_issues=_top_issues(snapshot),
            non_endpoint_documents=_analytics(snapshot).get("unknown_count", 0),
        )


class DocumentListItem(BaseModel):
    """One row of the documents block."""

    id: int
    method: str | None
    uri: str | None
    title: str | None
    path: str
    overall_status: str
    issues: list[IssueCount]

    @classmethod
    def from_record(cls, record: DocumentRecord) -> DocumentListItem:
        return cls(
            id=record.id,
            method=record.method,
            uri=record.uri,
            title=record.title,
            path=record.path,
            overall_status=record.overall_status,
            issues=[
                IssueCount(code=code, count=count)
                for code, count in issues_by_code(
                    document_from_payload(record.payload)
                ).items()
            ],
        )


class ScanDocumentItem(DocumentListItem):
    """One row of the Scan documents list: a document, and whether the user
    excluded it (ADR-0152).

    Only this list carries the mark: it is where a document is excluded and
    the exclusion cancelled. An excluded document leaves the layout instead
    (ADR-0156), so the layout rows are :class:`LayoutEndpointItem`, without it.
    """

    excluded: bool

    @classmethod
    def from_listed(cls, record: DocumentRecord, *, excluded: bool) -> ScanDocumentItem:
        return cls(
            **DocumentListItem.from_record(record).model_dump(), excluded=excluded
        )


class DocumentsResponse(BaseModel):
    """One page of a snapshot's documents, with the counts behind the chips."""

    items: list[ScanDocumentItem]
    total: int
    page: int
    page_size: int
    doc_counts: dict[str, int]
    #: Matching documents per API version, `unversioned` for those that name
    #: none - the same key the snapshot analytics uses.
    version_counts: dict[str, int]


class ParameterResponse(BaseModel):
    """One parameter row, nested exactly as the scan recorded it.

    `param_type` is the kind and `element_type` what an array holds; the UI
    joins them back into `Array<String>`. Sending only the kind would show
    every array as `Array` and lose what the documentation actually said.
    """

    name: str
    param_type: str
    element_type: str | None = None
    #: The documented structure an object or object array refers to. Sent so the
    #: table can say `Array<Node>` rather than `Array<Object>` - the name is
    #: what a reader can go and look up.
    type_name: str | None = None
    mandatory: bool
    description: str
    children: list[ParameterResponse] | None = None


class StatusCodeResponse(BaseModel):
    """One status-code row, as the scan recorded it.

    Separate from `ParameterResponse` because a status code is not a field: it
    has no type and no mandatory flag, and inventing them for the wire would
    ask the UI to render columns that mean nothing.
    """

    code: str
    description: str


class ExampleResponse(BaseModel):
    """One request or response example, as written in the documentation.

    ``raw`` is the source text, shown verbatim: the point of an example is to
    compare it against what the parser made of it. Whether it was valid JSON is
    deliberately absent - not every example is JSON (a request line is a
    legitimate example), and the scanner already reports the real defect as an
    ``example_invalid_json`` issue on the section.
    """

    label: str | None
    language: str | None
    raw: str


class SectionDetail(BaseModel):
    """One endpoint section as the drill-down renders it."""

    name: str
    status: str
    fields_total: int
    fields_recognized: int
    fields_unknown_type: int
    parameters: list[ParameterResponse] | None
    issues: list[dict[str, str | None]]
    examples: list[ExampleResponse]
    status_codes: list[StatusCodeResponse]


class DocumentDetailResponse(BaseModel):
    """The document drill-down: sections, parameters and diagnostics."""

    id: int
    method: str | None
    uri: str | None
    title: str | None
    api_version: str | None
    overall_status: str | None
    failure_reason: str | None
    #: The document in the repository, at the commit it was scanned from.
    source_url: str
    sections: list[SectionDetail]

    @classmethod
    def from_record(
        cls, record: DocumentRecord, *, repo: str, commit_hash: str
    ) -> DocumentDetailResponse:
        document = document_from_payload(record.payload)
        failure = document.scan_result.failure_reason if document.scan_result else None
        return cls(
            id=record.id,
            method=record.method,
            uri=record.uri,
            title=record.title,
            api_version=record.api_version,
            overall_status=record.overall_status,
            source_url=source_url(repo=repo, commit_hash=commit_hash, path=record.path),
            failure_reason=(
                f"{failure.code.value}: {failure.details}"
                if failure and failure.details
                else failure.code.value
                if failure
                else None
            ),
            sections=(
                [_section_detail(section) for section in document.sections]
                if isinstance(document, Endpoint)
                else []
            ),
        )


class SummaryResponse(BaseModel):
    """The header strip: one number per thing the panel is currently doing."""

    scanner_version: str
    services_total: int
    failed_services: int
    documents_total: int
    scans_running: int


class AttentionRule(BaseModel):
    """One reason the panel is asking for attention, with how many services hit it."""

    code: str
    panel: str
    label: str
    count: int


class ExcludedServiceResponse(BaseModel):
    """One deliberately excluded service."""

    name: str
    reason: str
    excluded_by: str
    excluded_at: datetime


class IneligibleRepositoryResponse(BaseModel):
    """One repository discovery checked and found to have no API reference.

    Distinct from an excluded service: nobody decided this, a lookup did, and
    it reverses itself the moment the repository gains the path. ``checked_at``
    is what makes the row readable - without the date, "ineligible" carries no
    hint of how stale the finding is.
    """

    repo: str
    name: str
    branch: str
    checked_at: datetime | None


class GenerationServiceItem(BaseModel):
    """One row of the Generation list: a service selected by its Scan data.

    Only what names the service: ``name`` is Service.repo, the identifier links
    use as in Scan, and ``label`` is Service.name, what the UI prints.
    Generation, resource layout and pull requests do not exist for these
    services yet, so nothing about them is served.
    """

    name: str
    label: str

    @classmethod
    def from_service(cls, service: Service) -> GenerationServiceItem:
        return cls(name=service.repo, label=service.name)


class LayoutEndpointItem(DocumentListItem):
    """One endpoint of the layout: a document row, and where its file is.

    ``source_url`` is built by :func:`source_url`, the function behind the
    specification's link to an operation's document (ADR-0091), at the commit
    of the active Snapshot (ADR-0146) - so the layout and the specification
    lead to the same file at the same commit. A ready link lets the editor open
    the document without a second request, in a new tab (ADR-0144).
    """

    source_url: str

    @classmethod
    def from_endpoint(
        cls, record: DocumentRecord, *, repo: str, commit_hash: str
    ) -> LayoutEndpointItem:
        return cls(
            **DocumentListItem.from_record(record).model_dump(),
            source_url=source_url(repo=repo, commit_hash=commit_hash, path=record.path),
        )


class LayoutResourceItem(BaseModel):
    """One resource of the layout, with its confirmation and its endpoints."""

    id: int
    name: str
    confirmed_by: str | None
    confirmed_at: datetime | None
    endpoints: list[LayoutEndpointItem]

    @classmethod
    def from_placed(
        cls, placed: PlacedResource, *, repo: str, commit_hash: str
    ) -> LayoutResourceItem:
        resource = placed.resource
        return cls(
            id=resource.id,
            name=resource.name,
            confirmed_by=resource.confirmed_by,
            confirmed_at=resource.confirmed_at,
            endpoints=[
                LayoutEndpointItem.from_endpoint(
                    row, repo=repo, commit_hash=commit_hash
                )
                for row in placed.endpoints
            ],
        )


class LayoutVersionItem(BaseModel):
    """One API version of the layout: its resources and its unassigned endpoints."""

    api_version: str
    resources: list[LayoutResourceItem]
    unassigned: list[LayoutEndpointItem]

    @classmethod
    def from_version(
        cls, version: LayoutVersion, *, repo: str, commit_hash: str
    ) -> LayoutVersionItem:
        return cls(
            api_version=version.api_version,
            resources=[
                LayoutResourceItem.from_placed(row, repo=repo, commit_hash=commit_hash)
                for row in version.resources
            ],
            unassigned=[
                LayoutEndpointItem.from_endpoint(
                    row, repo=repo, commit_hash=commit_hash
                )
                for row in version.unassigned
            ],
        )


class AddResourceRequest(BaseModel):
    """Body for adding a resource to one version of a service's layout.

    ``name`` must be a package name (ADR-0065), the pattern the grouping's
    names follow, so a malformed one is a ``422``. Whether it is free in its
    version is the ``resource`` table's to say - a taken one is a ``409``.
    """

    api_version: str
    name: str = Field(pattern=RESOURCE_NAME_PATTERN)


class RenameResourceRequest(BaseModel):
    """Body for renaming a resource; the name is checked as on adding one."""

    name: str = Field(pattern=RESOURCE_NAME_PATTERN)


class MoveEndpointRequest(BaseModel):
    """Body for moving one endpoint into a resource of the layout.

    The endpoint is named by its document ``path``, as the layout stores it: a
    document id changes with every scan, the path does not.
    """

    path: str
    resource_id: int


class EditOperationRequest(BaseModel):
    """Body for setting the kind or the SDK method name of one operation by hand.

    The operation is named by its document ``path`` (ADR-0126). One request
    sets one of the two (ADR-0124), so exactly one of ``kind`` and ``name`` is
    sent; a null is no way to undo an edit. A name that cannot be a method's
    (ADR-0121) is a ``422``.
    """

    path: str
    kind: ManualKind | None = None
    name: str | None = Field(
        default=None, pattern=RESOURCE_NAME_PATTERN, max_length=METHOD_NAME_MAX_LENGTH
    )

    @field_validator("name")
    @classmethod
    def _method_name(cls, value: str | None) -> str | None:
        if value is not None and not is_method_name(value):
            raise ValueError("must not be a Python keyword or a module of the package")
        return value

    @model_validator(mode="after")
    def _one_value(self) -> EditOperationRequest:
        sent = self.model_fields_set & {"kind", "name"}
        if len(sent) != 1 or getattr(self, *sent) is None:
            raise ValueError("send exactly one of kind and name")
        return self


class ResetOperationRequest(BaseModel):
    """Body for undoing the manual edit of one operation, named by its document
    ``path`` (ADR-0126): the kind and the name go together (ADR-0125)."""

    path: str


class LayoutResponse(BaseModel):
    """The layout of one service from the Generation list.

    ``has_layout`` is false until the service's preliminary grouping has run;
    the versions and the "no version" list are empty then.
    """

    has_layout: bool
    versions: list[LayoutVersionItem]
    no_version: list[LayoutEndpointItem]

    @classmethod
    def from_layout(
        cls, layout: ServiceLayout, *, repo: str, commit_hash: str
    ) -> LayoutResponse:
        """``commit_hash`` is the active Snapshot's, read under the same lock
        as ``layout``, so every link points at the commit its rows came from."""
        return cls(
            has_layout=layout.has_layout,
            versions=[
                LayoutVersionItem.from_version(row, repo=repo, commit_hash=commit_hash)
                for row in layout.versions
            ],
            no_version=[
                LayoutEndpointItem.from_endpoint(
                    row, repo=repo, commit_hash=commit_hash
                )
                for row in layout.no_version
            ],
        )


class SpecOperationItem(BaseModel):
    """One operation: its kind, its name and its document (ADR-0091).

    The kind and the name are the user's where they were set by hand, else the
    defaults (ADR-0119, ADR-0139). ``edited`` is true while at least one of them
    is set by hand, so there is something to reset (ADR-0125).
    """

    path: str
    kind: OperationKind
    name: str | None
    missing_name: MissingName | None
    edited: bool
    method: HttpMethod
    uri: str
    title: str | None
    source_url: str

    @classmethod
    def from_operation(
        cls, operation: SpecOperation, *, repo: str, commit_hash: str
    ) -> SpecOperationItem:
        return cls(
            path=operation.path,
            kind=operation.kind,
            name=operation.name,
            missing_name=operation.missing_name,
            edited=operation.edited,
            method=operation.endpoint.method,
            uri=operation.endpoint.uri,
            title=operation.endpoint.title,
            source_url=source_url(
                repo=repo, commit_hash=commit_hash, path=operation.path
            ),
        )


class SpecClassItem(BaseModel):
    """One class of the resource. TODO(ISS-0092): its fields, names and types."""


class ResourceSpecResponse(BaseModel):
    """The specification of one resource: its Operations and Entities sections.

    Built on every request (ADR-0115); there is no separate list of problem
    fields - they are shown at the fields of ``classes`` (ADR-0088). Both
    sections are null while the resource is not confirmed (ADR-0087).
    """

    name: str
    confirmed: bool
    operations: list[SpecOperationItem] | None
    classes: list[SpecClassItem] | None

    @classmethod
    def from_spec(
        cls, spec: ResourceSpec, *, repo: str, commit_hash: str
    ) -> ResourceSpecResponse:
        return cls(
            name=spec.name,
            confirmed=spec.confirmed,
            operations=None
            if spec.operations is None
            else [
                SpecOperationItem.from_operation(
                    operation, repo=repo, commit_hash=commit_hash
                )
                for operation in spec.operations
            ],
            classes=None
            if spec.classes is None
            else [SpecClassItem() for _ in spec.classes],
        )


# ---------------------------------------------------------------------------
# Projections shared by the read models
# ---------------------------------------------------------------------------


def _failed_job(state: ServiceState) -> RepositoryScanJob | None:
    return failed_job(state)


def _analytics(snapshot: SnapshotFigures | None) -> dict[str, Any]:
    return snapshot.analytics if snapshot is not None else {}


def _status_documents(snapshot: SnapshotFigures | None) -> int | None:
    """Documents that carry a status - the denominator of the overall bar."""
    if snapshot is None:
        return None
    return status_documents(snapshot)


def _docs_ok(snapshot: SnapshotFigures | None) -> int | None:
    """Clean-document share as whole percent; None stays None.

    Rounded **down**: 100% has to mean every document, not 99.6% of them. A
    percent that rounds up hides exactly the documents someone would go and
    look for.
    """
    if snapshot is None:
        return None
    share = clean_endpoint_share(snapshot)
    return None if share is None else int(share * 100)


def _parser_ok(snapshot: SnapshotFigures | None) -> int | None:
    """Read-in-full share as whole percent, rounded down. None stays None."""
    if snapshot is None:
        return None
    share = read_in_full_share(snapshot)
    return None if share is None else int(share * 100)


def _overall_breakdown(snapshot: SnapshotFigures | None) -> dict[str, int]:
    if snapshot is None:
        return {}
    return {
        "ok": snapshot.ok_count,
        "partial": snapshot.partial_count,
        "failed": snapshot.failed_count,
        "unsupported": snapshot.unsupported_count,
    }


def _section_rollup(snapshot: SnapshotFigures | None) -> dict[str, dict[str, int]]:
    stored = _analytics(snapshot).get("by_section_status", {})
    return {name: stored.get(name, {}) for name in _SECTION_NAMES}


def _top_issues(snapshot: SnapshotFigures | None) -> list[IssueCount]:
    """The loudest issue codes. The full map stays in the snapshot's analytics."""
    counts = _analytics(snapshot).get("issues_by_code", {})
    ordered = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
    return [
        IssueCount(code=code, count=count)
        for code, count in ordered[:_TOP_ISSUES_SHOWN]
    ]


def _section_detail(section: Any) -> SectionDetail:
    result = section.scan_result
    return SectionDetail(
        name=section.name.value,
        status=result.status.value if result else "missing",
        fields_total=result.fields_total if result else 0,
        fields_recognized=result.fields_recognized if result else 0,
        fields_unknown_type=result.fields_unknown_type if result else 0,
        parameters=(
            [_parameter(parameter) for parameter in section.parameters]
            if section.parameters
            else None
        ),
        issues=[
            {
                "code": issue.code.value,
                "location": issue.location,
                "details": issue.details,
            }
            for issue in (result.issues if result else [])
        ],
        examples=[
            ExampleResponse(
                label=example.label,
                language=example.language,
                raw=example.raw,
            )
            for example in section.examples
        ],
        status_codes=[
            StatusCodeResponse(code=code.code, description=code.description)
            for code in section.status_codes
        ],
    )


def _parameter(parameter: Any) -> ParameterResponse:
    return ParameterResponse(
        name=parameter.name,
        param_type=parameter.param_type.value,
        element_type=(parameter.element_type.value if parameter.element_type else None),
        type_name=parameter.type_name,
        mandatory=parameter.mandatory,
        description=parameter.description,
        children=(
            [_parameter(child) for child in parameter.children]
            if parameter.children
            else None
        ),
    )
