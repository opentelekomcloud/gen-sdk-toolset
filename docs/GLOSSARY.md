# Glossary

The canonical list of domain names and where each one is defined. This file has
a job beyond documentation: it is the reference list used when checking whether
new code invented a second name for an existing fact.

**Rules.** One definition per concept. Import it, never retype it as a literal.
Adding a name to the code means adding it here in the same change. If a name you
need is missing, add it here first and then implement it.

## Entities — the intermediate representation

Defined in `src/tools/shared/ir/`. Serialized shape is versioned by
`DOCUMENT_SCHEMA_VERSION`.

| Name | Where | Meaning |
|---|---|---|
| `Repository` | `ir/repository.py` | A GitHub repository, identified by `repo` (`owner/name`). The base case: a repository we looked at but which has no API reference. |
| `Service` | `ir/service.py` | A `Repository` that is eligible — it has an `api-ref/source` directory. Carries `documents`. |
| `Document` | `ir/document.py` | One file we processed, identified by `path`. Carries a `DocumentScanResult`. A plain `Document` without a failure is a successfully scanned non-endpoint page. |
| `Endpoint` | `ir/endpoint.py` | A `Document` recognized as describing one API operation: `method`, `uri`, `api_version`, and exactly one `Section` per `SectionName`. |
| `Section` | `ir/section.py` | One extracted part of an endpoint document. Carries `parameters`, `examples` and a `SectionScanResult`. |
| `Parameter` | `ir/parameter.py` | One field from a parameter table. Nests through `children`. |
| `Example` | `ir/example.py` | One request or response example. `raw` always; `parsed` only when it is valid JSON. |
| `StatusCode` | `ir/status_code.py` | One row of a status-code table: `code` and `description`. Deliberately **not** a `Parameter` - a status code has no type, cannot be mandatory and holds no children, and `code` stays a string because the documentation writes `2xx` as readily as `200`. |
| `kind` | all of the above | The polymorphic discriminator: `repository`, `service`, `document`, `endpoint`. It is how subclasses survive a round trip through JSON. |
| `ENDPOINT_KIND` | `ir/endpoint.py` | `"endpoint"`, read from `Endpoint`'s `kind` default rather than re-declared. Compare a payload's or a `DocumentRecord`'s `kind` with it, not with the literal. |

`SectionName` (`ir/section.py`) — the eight sections every `Endpoint` must have:
`path_params`, `query_params`, `headers`, `body`, `response`, `example_request`,
`example_response`, `status_codes`. A section that was not present in the
document is still recorded, with status `missing`.

`status_codes` carries its rows in `Section.status_codes`, beside `parameters`
and `examples` rather than inside either. It contributes no field metrics:
`fields_total` stays 0, because a status code is not a parameter-table field and
counting it would move the quality numbers the panel is built to report. A page
whose status-code heading only cross-references a shared error page keeps
`missing` - the page really does document no codes of its own, and `failed`
would blame the scanner for what the document does not contain.

`HttpMethod`, `ParameterType` (`ir/enums.py`) — HTTP verbs, and the **type
kinds** found in OTC parameter tables, plus the `Unknown` fallback. A kind only:
what an array holds is `Parameter.element_type`, not a member here.
Documentation writes several names for the same type - `int64` and `Long`,
`dict` and `Dictionary` - and `field_type.py::_ALIASES` maps each spelling onto
one of these values, matched whole and case-insensitively. That table holds
**conventions, never corrections**: `Interger` stays `Unknown` and raises
`UNKNOWN_TYPE_FORMAT`, because absorbing a typo would turn a defect the panel
counts into a field that looks read.

**An array and its elements are two facts.** `param_type` is `Array` and
`element_type` says what it holds, or is `None` when the page never said:

| Written | `param_type` | `element_type` | `type_name` |
|---|---|---|---|
| `Array` | `Array` | — | — |
| `Array of strings` | `Array` | `String` | — |
| `Array of booleans` | `Array` | `Boolean` | — |
| `Array of Node objects` | `Array` | `Object` | `Node` |
| `Node structure array` | `Array` | `Object` | `Node` |
| `Schedule data structure` | `Object` | — | `Schedule` |

This replaces the composite `ARRAY_OF_STRINGS` / `ARRAY_OF_INTEGERS` /
`ARRAY_OF_OBJECTS` members, which could name three element types and no others:
`Array of booleans` had to be filed under `Array of objects`, and the leftover
word "booleans" then landed in `type_name` as though a structure by that name
existed. **`type_name` is reserved for a documented structure** - an array of
primitives leaves it `None`.

The pairing is an **invariant, enforced on `Parameter`**, not a convention:
`element_type` is set only when `param_type` is `ARRAY`, and only to a member of
`ELEMENT_TYPES` (`ir/enums.py`) - every kind except `ARRAY`, because the IR does
not nest arrays, and except `UNKNOWN`, because the absence of an answer is
spelled `None`. `Array of arrays` therefore reads as an array whose element is
unspecified: what the page said that the IR can hold, and nothing invented for
the part it cannot.

**Whether a parameter can hold a nested table is `Parameter.supports_children`,
not a property of the type.** `ARRAY` alone no longer answers it: an array of
strings holds no structure, an array of objects does, and an array whose
element type was never stated might - so the unknown case is included, because
a nested table naming that parameter is the evidence that settles it.

`field_type.py::parse_field_type` reads one Type cell into all three fields at
once. One function, because deriving them apart is how they come to disagree.
It also reads the named legacy syntax - `List<Node>`, `Map<String, Node>`,
`Schedule data structure`, `Node structure array`. `List` and `Map` are **not**
IR types and must not become any; a `Map`'s key and value types do not survive
at all, because there is nowhere in the IR to put them.

A **structure name** is one identifier that is not already a type
(`field_type.py::_names_a_structure`, which asks `classify_type` rather than
listing the type words a second time). Both halves are load-bearing:
`Specifies the schedule data structure` is prose, and `List data structure`
names an array, so neither is read as a structure.

**Generic syntax is read strictly or not at all.** One identifier per type
argument, so `List<>`, `List<   >`, `Map<Node>`, `List<Node>>` and any nested
generic stay `Unknown` and are counted. Angle brackets that do not parse never
fall through to prose matching, which would find `String` inside
`List<Map<String, Node>>` and call the row a string.

## Scan results — what one scanner session produced

Defined in `src/tools/shared/scan/`. These are contracts: the panel and the
frontend read them.

| Name | Where | Meaning |
|---|---|---|
| `RepositoryScanResult` | `scan/repository.py` | The snapshot of one repository scan: the `repository` (or `Service`), `branch`, `commit_hash`, `scanner_version`, `excluded_documents`, plus failure fields. |
| `DocumentScanResult` | `scan/document.py` | Per-document diagnostics. Currently one field: `failure_reason`, an `Issue` that gated the document. |
| `SectionScanResult` | `scan/section.py` | Per-section diagnostics: `status`, `issues`, `unmatched_tables`, and the four field counters. |
| `Issue` / `IssueCode` | `scan/issue.py` | One structured problem: a machine-readable `code`, an optional `location` and `details`, and an optional `line` - the RST line of the problem where the parser knows it. |
| `SectionStatus` | `scan/section.py` | `ok`, `partial`, `failed`, `missing`. |
| `RepositoryInterruption` / `RepositoryInterruptionKind` | `scan/repository.py` | An operational reason the scan stopped: `rate_limit`, `authentication`, `permission_denied`, `repository_failure`. |

Two fields describe two different kinds of "not clean", and they are not
interchangeable:

- **`error`** — the repository-level scan failed (for example, listing files
  failed, a truncated file listing, or a transport failure while fetching
  document content). Mutually exclusive with `interruption`.
- **`interruption`** — the scan stopped for an operational reason outside the
  documents themselves.

`incomplete_reason` (a soft "finished, but on a truncated input" marker) was
removed from `RepositoryScanResult`, the `Snapshot` DB column, and the
frontend snapshot badge: every scenario that used to set it (a truncated
file listing) now fails the whole scan via `error` instead, so the field had
no remaining producer anywhere in the scanner.

The field counters on `SectionScanResult` must reconcile:
`fields_recognized + fields_unknown_type + fields_failed == fields_total`.

**`missing` is a fact about the document; `failed` is a fact about us.** A
section is `missing` only when the document does not contain it. A section whose
content we saw and could not read is `failed`, carrying the diagnostic that says
what was left unread (`UNMAPPED_TABLE` for a table, `UNMAPPED_BLOCK` for a code
block). Without that distinction "we never looked here" is indistinguishable
from "there is nothing here", which is the one confusion this project cannot
afford: it turns a silent loss into a clean number.

## Derived analytics

Defined in `src/tools/panel/core/analytics/`. Nothing here is stored in the scan
snapshot - it is computed from it, in one place, by the panel. The scanner emits
data only.

| Name | Where | Meaning |
|---|---|---|
| `OverallStatus` | `analytics/quality.py` | Document-level roll-up: `ok`, `partial`, `failed`, `unsupported`. `unsupported` specifically means the document style was not recognized. |
| `UNVERSIONED_KEY` (`"unversioned"`) | `analytics/quality.py` | The `by_version` bucket for an endpoint whose `api_version` could not be read from its URI or path. A real bucket, not an error. |
| `document_sections`, `doc_all_issues` | `analytics/quality.py` | The two per-document primitives the roll-ups are built from: the sections that were actually scanned, and every diagnostic on a document flattened with a section-prefixed location. |
| `assemble_nesting_from_examples`, `example_documentation_issues` | `analytics/assemble.py`, `analytics/validate.py` | On-demand example-driven views: rebuild the nesting an example proves, and flag where documentation and example disagree. |

The roll-ups themselves live in `analytics/snapshot.py` (`document_status`,
`analyze_document`, `analyze_snapshot`, `SnapshotAnalytics`) — see the panel
section below. One number has one definition: there is no second set of
roll-ups anywhere else.

Organization-level reporting is **not** part of the scanner. The panel owns
organization orchestration, because that is where the job state making it
resumable across rate limits lives.

### What ingest computes (panel-owned)

Defined in `src/tools/panel/core/analytics/snapshot.py`. Pure functions over
the IR — they own no state and no persistence; `ingest_service_result` writes
what they return into the existing `snapshot` and `document` rows. The
document-level primitives above (`document_sections`, `doc_all_issues`,
`OverallStatus`, `UNVERSIONED_KEY`) come from the sibling `quality.py`.

| Name | Meaning |
|---|---|
| `completeness` | The recognized share of the documented parameter rows: `fields_recognized / fields_total`, a `0..1` float. Per document it covers that document's sections; per `Snapshot` it is **field-weighted** over all documents, not a mean of per-document means. |
| `DocumentAnalytics` | What one `DocumentRecord` stores beyond its payload: `overall_status`, `completeness`, `issues_count`. |
| `SnapshotAnalytics` | The `Snapshot` roll-up: the counters that have columns, plus `unknown_count`, `fields_total`, `fields_recognized`, `by_section_status`, `issues_by_code` and `by_version`. Serialized whole into the `analytics` JSONB. |
| `SCANNER_GAP_CODES` | The diagnostics that describe **our** shortfall rather than the documentation's: `UNMAPPED_BLOCK`, `PARSER_ERROR`, `UNSUPPORTED_DOC_STYLE`, `FETCH_FAILED`. They make the scan `partial` and are excluded from `docs_ok` - the pages may be perfectly fine. |
| `unread_documents` | Documents carrying at least one scanner-gap diagnostic. This is what makes a service `partially scanned`. |
| `documentation_clean` | Documents with no diagnostic about the documentation itself (scanner gaps do not count). The numerator of `docs_ok`. |
| `unknown_count` | Documents with no derivable `OverallStatus` (a successfully scanned non-endpoint page). It exists so that `ok + partial + failed + unsupported + unknown == documents_total` — without it the difference would be unexplained. |
| `subtract_analytics` | Stored `analytics` less the `SnapshotAnalytics` of some of its documents: every number is a sum over documents, so the result equals the roll-up of the rest; `completeness` is worked out again from the remaining field counts, a breakdown entry that reaches zero leaves its breakdown, and a key the stored value lacks stays missing (unknown is not zero). What the panel serves a Snapshot with excluded documents from (`SnapshotFigures`). |
| `AnalyticsMismatch` | The stored numbers of a Snapshot were rolled up by other rules than today's, so a difference of the two would be wrong yet plausible. Raised by `subtract_analytics` when a count would go below zero or a breakdown lacks an entry the documents taken out count, and by `snapshot_figures` when today's `analyze_document` measures an excluded document otherwise than its row records (`overall_status`, `completeness`, `issues_count`). That Snapshot is then rolled up again from its documents. A change in how the roll-up alone weighs documents measured the same (the weight of a partial one in `usable_documents`) leaves no trace on a row and is not caught. |

**Unmeasurable is `None`, never `0`.** A document whose structure could not be
measured — a plain page, or one gated before any table was read — has
`completeness = NULL`, and so does a `Snapshot` with no measurable fields.
Reporting `0.0` would claim we measured it and found nothing, which is a
different fact. Both columns are nullable for exactly this reason.

`issues_by_code` counts **every** code, not a top-N slice: a truncated map
stored as the whole truth is a silent loss. Callers that want the top five take
them at read time.

## Panel — the persisted model

Defined in `src/tools/panel/core/db/models.py`. Note the name collision and mind
it: `Service` here is a database row, not the IR entity above.

**Snapshot, and the word that is no longer available.** A `Snapshot` is the
persisted result of one repository scan at one commit — the thing the panel
lists, activates and rolls back. It was called `Generation` until the rename;
nothing about its behaviour changed, only its name.

The word **generation** is now reserved for **SDK code generation** — the Phase 3
generator that emits Python files. Three things legitimately still carry it, and
none of them is a scan result: `JobKind.generate` (the future code-generation
job, alongside `scan` and `maintain`), the frontend's `tab.generation` panel, and
prose about what a generator can build from a document. If you are naming
something that holds or describes a scan result, it is a snapshot; if it emits or
describes emitted code, it is a generation.

| Name | Meaning |
|---|---|
| `Service` (table `service`) | A tracked repository, keyed by the unique `repo`. Holds eligibility, discovery state, and pointers to its active and latest `Snapshot`. |
| `ExcludedService` | A `Service` deliberately excluded, with `reason` and `excluded_by`. |
| `ExcludedDocument` (table `excluded_document`) | A document a user excluded by hand, keyed by `service_id` and its repository `path`: one row per path of a service (ADR-0162). Kept outside Snapshots, so it applies to every Snapshot that becomes active, and a renamed or moved file is no longer excluded (ADR-0149, ADR-0150); the Scan reads count every Snapshot without it - all but the documents list, which keeps it, marked (`SnapshotFigures`, ADR-0148, ADR-0152) - and the Generation layout reads leave its endpoints out (ADR-0156, `panel/core/layout.py`); a service none of whose endpoints is left is off the Generation list (`in_generation_list`, ADR-0157). No reason, author or time is stored (ADR-0153); the rows go with their `Service`. Not the scanner's **Excluded document** (ADR-0154). `excluded_path_query(service)` (`panel/core/document_exclusion.py`) selects the paths of one service. |
| `Snapshot` | One ingested scan: `branch`, `commit_hash`, `scanner_version`, `document_schema_version`, the roll-up counters and `analytics`. |
| `DocumentRecord` (table `document`) | One document inside a `Snapshot`: the full IR `payload` plus the columns denormalized for querying. |
| `RepositoryScanJob` (table `job`) | One scan run: `kind`, `status`, `initiated_by`, timestamps, `error`, `interruption`. |
| `JobKind`, `JobStatus` | `JobStatus` is `queued`, `running`, `done`, `failed`. |
| `TERMINAL_JOB_STATUSES` | `done` and `failed` — the statuses nothing may move a Job out of. Cancellation and the background runner both test against it, so "may I still change this Job?" has one answer. |
| `terminate_job(job_id, reason)` | `panel/core/jobs.py`. Ends a non-terminal Job now: `failed`, `error = reason`, `finished_at = now()`. Returns whether *this* call ended it, so a caller can tell "cancelled" from "was already finished" without re-reading the row. Terminal Jobs are left exactly as they are. |
| **Termination is database-only** | `BackgroundTasks` runs the scan in a worker thread that cannot be cancelled from outside, so a scan in flight runs to completion. What is guaranteed is that the Job is closed and the result never persisted: the runner re-checks the Job before ingesting, and ingest locks the row and refuses a Job that is not `running`. There is deliberately **no** `cancelled` status — a terminated Job is `failed` with the reason in `error`, so every consumer that already handles failure handles this, and no status is added that nothing would ever produce. |
| **Cancel** | `POST /api/jobs/{id}/cancel` → `terminate_job(id, "cancelled by user")`. `404` unknown, `409` when the Job already finished (not a silent no-op), otherwise the terminated Job. |
| **Activate** | `POST /api/scan/services/{repo}/snapshots/{snapshot_id}/activate` (body `initiated_by`) → the same `SnapshotsResponse` the picker lists. Sets `Service.active_snapshot_id` through `switch_active_snapshot`, so every view downstream (detail, documents, summary, attention, export) follows the pointer while `latest_snapshot_id` and the stored Snapshots stay put. `404` for an unknown Service or a Snapshot that is not this Service's; `409` while a scan Job is queued or running, whatever the request would change, because ingest moves the same pointer (`TERMINAL_JOB_STATUSES` never block). Re-activating the active Snapshot is a `200` that changes nothing, and an excluded Service is allowed. `initiated_by` is logged and **not persisted** — there is no activation audit trail. The other writes: a resource confirmation whose endpoints the new Snapshot changes is dropped (ADR-0068), an `OperationEdit` whose operation has other defaults there is deleted (ADR-0159), and re-activating the previous Snapshot does not bring either back; ingest does the same when its new Snapshot becomes active. |
| **Snapshot deduplication** | Ingest stores a new `Snapshot` only when `commit_hash`, `scanner_version` or the serialized `analytics` differs from `Service.latest_snapshot`; otherwise the Job completes `done` against the existing row and no `Snapshot` or `DocumentRecord` is written. So the history counts changes in the result, not rescans. The denormalized counter columns are projections of `analytics` and are not compared separately, and document payloads are never compared — at an identical commit and scanner version they cannot differ. Compared against `latest_snapshot`, never `active_snapshot`: active is a display choice an operator may have pinned to an older entry. |
| `Snapshot.created_at` / `Snapshot.last_scanned_at` | `created_at` is when this result first appeared; `last_scanned_at` is when a successful scan last reproduced it. Equal on a new Snapshot, and moved forward by every unchanged rescan — the only mark such a scan leaves, since it stores no Snapshot of its own. The pair reads as "this result held from `created_at` and was still true at `last_scanned_at`". `ServiceListItem.scanned_at` is `latest_snapshot.last_scanned_at`, which is the last successful scan on both ingest paths: a changed result makes a new latest, an unchanged one bumps the existing latest. |
| `RepositoryScanJob.result_snapshot_id` | The `Snapshot` a Job's result is represented by — the one it created, or the reused latest one. Nullable (a failed or unfinished Job has none) and shared by many Jobs, unlike `Snapshot.source_job_id`, which is unique and names only the Job that first produced the row. `JobResponse.scanner_version` and `commit_hash` are served from here, so an unchanged rescan still reports the commit it read. |
| `Service.has_api_ref` | Tri-state. `NULL` = discovery has never checked this repository (where every hand-registered service starts); `false` = checked, no API-reference path; `true` = eligible. The column is nullable with **no** default, so a row cannot land on `false` without a check having produced it. |
| **Ineligible repository** | A `Service` with `has_api_ref IS FALSE`. Stored rather than skipped, so "looked at, found nothing" is a recorded result instead of a line of CLI output. Filtered out of `_service_query()` — which removes it from the registry, `/scan/summary` and `/scan/attention` — and served by `GET /api/scan/ineligible` (`repo`, `name`, `branch`, `checked_at`, ordered by `repo`). `start_scan` and `exclude` both refuse one with `409`. Every filter and guard tests `IS FALSE`, never falsiness: a `NULL` service stays listed, scannable and excludable. |
| **Demotion guard** | Discovery will not set `has_api_ref = False` on a `Service` that already has a `Snapshot` or an exclusion row; it logs a warning and keeps the current value. One empty lookup is not proof the documentation is gone — a moved default branch or a renamed path reads the same — and demoting would drop the row out of the registry along with a scan history nothing else links to. |
| **Exclude / Include** | `POST /api/scan/services/{repo}/exclude` (body `reason`, `initiated_by`) and `POST .../include`, both `204`. `404` unknown service, `422` blank reason or initiator, `409` already excluded / not excluded — a restore that changes nothing is not a silent success. Exclusion is non-destructive: no Job, Snapshot or document row is touched, so a restored `Service` returns with the history it had. `include` deletes the `ExcludedService` row rather than archiving it, so the reason text lives exactly as long as the exclusion does. |
| **Exclude / include a document** | `POST /api/scan/services/{repo}/exclude-document` and `POST .../include-document`, body `path` (no reason, ADR-0153), both `204`, `worker` only. Not `.../documents/exclude`: a URL ending in `/exclude` or `/include` is the service route, with `{repo:path}` taking `.../documents`. `exclude-document`: `404` unknown service, or a path the documents list does not show (`listed_documents`); `409` already excluded; it also deletes the path's `resource_endpoint` row in the same commit (`unbind_endpoint`, ADR-0158), and with it the operation's `OperationEdit` (ADR-0159). `include-document`: `404` unknown service; `409` not excluded; restores nothing of the layout; it needs only the `ExcludedDocument` row, so a path a rescan removed can still be included. Both `422` for a missing or blank path, both allowed on a `Service` excluded from Scan, and both take effect with no scan and no new Snapshot (ADR-0148). |
| `ScanDocumentItem.excluded` / `excluded=true` | The documents list (`GET .../documents`) keeps an excluded document in its place and marks it `excluded` (ADR-0152). `excluded=true` lists only this service's excluded documents; like the search it combines with every other filter and narrows `doc_counts` and `version_counts` too. Only this list carries the mark: layout rows are `LayoutEndpointItem`, without it, since an excluded document leaves the layout (ADR-0156). |
| **Where exclusion is enforced** | Filtered out in `_counted_service_query()` (`api/routes/scan_read.py`), which `all_services()` and `counted_service()` are built from — the registry, `/scan/summary`, `/scan/attention`, the Generation list and the layout read — one decision, so the table and the header counters cannot disagree. Deliberately **not** in `_service_query()`: the detail endpoints keep answering for an excluded `Service`, or the UI could never load the page that restores it. `start_scan` refuses an excluded `Service` with `409`; it and `exclude` both take a `with_for_update()` lock on the `Service` row, because the two writes touch different tables and no unique index would catch them racing. A Job already queued or running when the exclusion lands is left alone and ingests normally — exclusion applies from the next launch. |
| **Scheduled discovery** | `panel discover` run on a schedule by the deployment (a cron entry or a CronJob on the backend image), never by the API server. One pass upserts the registry, refreshes `eligibility_checked_at` and re-reads each eligible repository's branch HEAD, so drift marks stay current without anyone running the CLI. It creates **no** `RepositoryScanJob`: a scan is an operator's decision, never a schedule's. An interruption keeps what the pass already wrote and exits non-zero — nothing retries inside a run; the next run finishes the work. |
| `PanelRole` | `worker` or `viewer` (`panel/api/auth.py`), the role keys as granted in Zitadel. `worker` may launch and cancel scans, activate a Snapshot and exclude or include a Service; `viewer` may read. `worker` is a superset of `viewer`, so a token needs only the one role. |
| `Identity` | Who made a request: `subject` (the token's `sub`), `name` and the granted roles. `name` is what is written to `job.initiated_by` and `ExcludedService.excluded_by`, and it comes from **userinfo**, not from the token: Zitadel's claims matrix asserts `preferred_username`, `name` and `email` in the ID token and at `{issuer}/oidc/v1/userinfo`, never in an access token, so reading them off the bearer token would record a numeric subject for everybody. Resolved once per subject and cached for 15 minutes; a claim already on the token (which a Zitadel action can add) wins and costs no call; an unreachable userinfo falls back to the subject with a warning rather than failing the request. The request body still carries `initiated_by` and it is still ignored — a self-reported name is not an attribution. |
| **Authentication** | Every route under `/api` requires a valid Zitadel OIDC bearer token; `/health` does not, because the container healthcheck holds none. Applied to the whole prefix so a new route is closed by default; the five mutations additionally depend on `require_worker`. Signature, issuer, audience and expiry are checked against the JWKS at `{issuer}/oauth/v2/keys`, fetched on the first request and refetched once on an unknown `kid`. Missing or invalid token → `401` with a `WWW-Authenticate` challenge; a valid token without `worker` on a mutation → `403`; a valid token carrying neither panel role → `401`, because its holder is not a principal here at all. An unconfigured panel (no `AUTH__ISSUER` / `AUTH__AUDIENCE`) answers `500`: nobody could hold a token that would work, so it is the operator's problem, not the caller's. |
| **Startup cleanup** | The API's lifespan hook calls `terminate_orphaned_jobs()`, ending every Job left `queued` or `running` by a previous process with `"interrupted by panel restart"`. Without it an orphan blocks its service forever through `uq_active_scan_job_per_service`. |
| `HealthResponse.status` | `ok` or `degraded` (`api/routes/health.py`). `degraded` means the panel is serving but knows it is missing a capability — today only that startup cleanup could not reach the database, so some services may refuse a rescan until their Job is cancelled. It still answers `200`: the container healthcheck polls this, and failing it would stop the frontend from starting over a janitorial problem. Only expected operational failures degrade; a defect in the cleanup stops startup instead of no-opping every boot. |
| `IngestRejected` | `panel/core/ingest.py`. The Job or the scan result did not satisfy the successful-ingest contract (not a running scan Job, a failed or commit-less result, a repository that is not a `Service`, or a repository mismatch). The scan runner turns it into a `failed` Job with the message recorded. |

### Derived service state (what the read endpoints serve)

Defined in `src/tools/panel/core/service_state.py`. Computed from a Service's
jobs and snapshots on every read - never stored, so it cannot go stale.

| Name | Meaning |
|---|---|
| `ScanStatus` | How completely **we** read the service, never how good its documentation is: `scanning` (a queued or running scan job), `not_scanned` (no snapshot, no failure), `failed` (no snapshot and the last job failed), `partial` (something stayed unread - a document we could not interpret at all, or parameter rows we could not recognize), `scanned` (everything was read, however messy it turned out to be). |
| `RescanReason` | Why the panel suggests a rescan, in priority order: `retry` (the last job failed), `partial` (documents came out partial or failed), `version` (an older scanner produced the snapshot), `drift` (`head_commit`, read by discovery after the latest scan that confirmed the active snapshot started, differs from the scanned commit). At most one is reported. |
| Attention rules | The same four codes (`failed`, `version`, `drift`, `new`) evaluated **independently** for the app-level band: a service can appear under several, because hiding one behind another would understate the work. `new` means never scanned and never failed. |
| `status_documents` | Documents that carry a status - the sum of the overall breakdown, and what the UI calls `documents`. Pages that are not API documents are reported as `non_endpoint_documents` (the snapshot analytics' `unknown_count`), never folded into a status. |
| `docs_ok` (`clean_endpoint_share`) | **Documentation quality**: how much of the documentation a generator can use, `0..1`. Documents are **weighted**, not counted - clean `1`, degraded `0.5`, uninterpretable `0` - so "half the endpoints are partial" stops reading like "half are unusable". `None` when nothing carries a status: unknown, not zero. |
| `EXAMPLE_SECTIONS` | `example_request`, `example_response`. Diagnostics found there (invalid JSON, an unread example block) stay visible on the document and in the issue filters but move **no** quality number: a generator builds from the parameter tables, so a broken example says nothing about whether the endpoint can be generated. Decided with the team on 2026-07-29. |
| `document_status` | The panel's document roll-up, and the only one: judged on the material sections only, so an example defect never degrades it. |
| `SnapshotFigures` | A Snapshot's numbers as every Scan read serves them - the counter columns, `completeness` and `analytics`, under the same names - without the documents the user excluded (ADR-0148, ADR-0154). A Snapshot with nothing excluded is served its stored numbers; one with exclusions, those less what the excluded documents count (`subtract_analytics`), or, on an `AnalyticsMismatch`, a roll-up of the documents it keeps. The `Snapshot` row is never changed, so cancelling an exclusion counts the document again with no scan. `ServiceState.active_figures` / `latest_figures` carry them, and `scan_status`, `status_documents`, `docs_ok`, `parser_ok`, the breakdowns, `top_issues` and every `SnapshotResponse` - the history included, each entry as activating it would show it (ADR-0149) - are read from them; `active_figures.endpoints_total` is the endpoints of the documents not excluded. The documents list's `doc_counts` and `version_counts` still count an excluded document: it stays listed (ADR-0152). `manually_excluded` counts the excluded documents that carry a scan status - the rows that list marks, by the same condition, `LISTED_DOCUMENT` - and is served as `manually_excluded` on the registry row, the service page and each `SnapshotResponse` (the snapshot picker shows it), so a service whose documents are all excluded reads as that, not as one with no endpoint documents. |
| `snapshot_figures` | `panel/core/document_exclusion.py`: the `SnapshotFigures` of a set of Snapshots, by id. One statement reads which documents of all of them are excluded - path and id, no payload. The figures of a Snapshot with exclusions are worked out once per Snapshot until its excluded paths change - the excluded documents' payloads, or on an `AnalyticsMismatch` all the payloads of the Snapshot - and kept in the process, one entry per Snapshot read while it had an excluded document, which other paths replace and which stays once its exclusions are all cancelled, so the registry, `/scan/summary`, `/scan/attention` and the snapshot history, read again every few seconds (ADR-0076), cost that one statement. No cap evicts entries: Snapshots are never deleted, and a cap below their number would make the history, read in the same order every time, miss on every entry. A Snapshot's result never changes and an entry holds its `created_at` and the excluded paths it was worked out for, so a kept entry cannot go stale. `derive_service_state` requires its result, so no read can forget the exclusions; the attention rules and the Generation reads go through it too: attention reads none of the numbers, and the Generation reads select by `active_figures.endpoints_total` (`in_generation_list`). Every payload it loads must still load: one that does not fails every read that lists services (see `DOCUMENT_SCHEMA_VERSION`). |
| `in_generation_list` | Whether a service belongs on the Generation list: its **active** snapshot has at least one endpoint of a document the user did not exclude - `active_figures.endpoints_total` above zero (ADR-0157). Excluding every endpoint document takes the service off the list, and off every Generation route (`generation_service`), with no scan; cancelling an exclusion checks it again. A running or failed scan never changes the answer, and neither does the Scan status. Applied on top of the Scan registry's set, so excluded and ineligible services are never on it. |

Two numbers answer two different questions and must not be swapped: `docs_ok`
measures the documentation, `Snapshot.completeness` measures our parser (the
share of documented parameter rows it understood). The snapshot selector shows
both side by side for exactly that reason.

Note the two different meanings of "non-endpoint": the `snapshot.non_endpoint_documents`
**column** counts everything that is not a parsed endpoint (including failed and
unsupported documents), while the API's `non_endpoint_documents` **field** counts
only the pages with no scan status at all. The API serves the second one, because
that is the number the UI puts next to "documents".

Two database constraints carry rules that code depends on, so do not weaken them
without reading their consumers first: the `status_timestamps` CHECK constraint
encodes the job lifecycle (`queued` has no `started_at`; `running` has
`started_at` and no `finished_at`), and the partial unique index
`uq_active_scan_job_per_service` allows at most one `queued` or `running` scan
job per service — it is what makes the API's `409` response correct rather than
racy.

### Generation layout

Tables in `src/tools/panel/core/db/models.py`, read and first stored in
`src/tools/panel/core/layout.py`. Kept beside the Scan tables, never in them
(ADR-0074).

| Name | Meaning |
|---|---|
| **Layout** | Which endpoints of a service form which resource. Shared by every generation target. A service **has a layout** once its preliminary grouping has run, whether or not that produced a resource. |
| `Layout` (table `layout`) | One row per service: the layout exists, with `created_by` / `created_at` of the grouping run that created it - the latest one, as the **Layout reset** stores the row anew. Every `Resource` references it, so no resource exists without it. |
| `Resource` (table `resource`) | A named group of a service's endpoints within one API version, under the service's `Layout`; becomes the Python SDK package `services/<service>/<api_version>/<name>`. `id` survives a rename; `name` is unique within the version and matches `^[a-z][a-z0-9_]*$`. `confirmed_by` / `confirmed_at` are set together or not at all. |
| `ResourceEndpoint` (table `resource_endpoint`) | An endpoint placed in a resource, named by its document `path`, not by a `document.id`: document rows are rewritten by every scan, the path is not. The primary key `(service_id, path)` keeps an endpoint in at most one resource. A path the active Snapshot lacks is not shown, and comes back with a Snapshot that has it (ADR-0145). Excluding the path's document deletes the row, shown or not (`unbind_endpoint`, ADR-0158): cancelling the exclusion brings the endpoint back into **Unassigned** or **No version**, not into its former resource. |
| **Unassigned** | Endpoints of the active Snapshot, except excluded ones (ADR-0156), with an API version and no resource, listed under their version. Derived on read, never stored. |
| **No version** | Endpoints of the active Snapshot, except excluded ones (ADR-0156), whose `api_version` the scanner did not find - missing or empty, as `has_api_version` decides - in no resource. Derived on read, never stored. |
| **Layout read** | `GET /api/generation/services/{repo}/layout` → `has_layout`, `versions` (each with its `resources` and `unassigned`) and `no_version`; an endpoint is a `LayoutEndpointItem`: the row the Scan documents list serves (`ScanDocumentItem`, without its `excluded` mark) and its `source_url` (ADR-0146), the document on GitHub at the commit of the active Snapshot, read under the same lock as the rows. `source_url()` (`api/schemas.py`) builds it, as it builds the specification's link to an operation's document, so both lead to the same file at the same commit (ADR-0091); the Scan documents list carries no link. The path is percent-encoded, so a `#`, `?`, `%` or space in a file name still leads to that file. The layout editor opens it from the endpoint's name, or its path where it has no title, in a new tab (ADR-0144), marked as the specification's link is. Activating a Snapshot reads the layout and the specs again in the tab that activated it, so a cached copy there does not keep links to the commit no longer active; other tabs catch up on their next periodic refetch (ADR-0085). Before the grouping has run all three are empty. `404` for a repository off the Generation list. |
| **Layout start** | `POST /api/generation/services/{repo}/layout` (worker): runs `group_endpoints` on the active Snapshot's endpoints, except excluded ones (ADR-0156), within the request and stores the `Layout` row and the resources; answers `201` with what the **Layout read** serves. `409` once the service has a layout, even one without a resource - the `layout` primary key refuses it, so two concurrent starts store one; replacing a layout is the **Layout reset**. The `Service` row is locked first, as activation and ingest lock it, so the snapshot grouped is still the active one when the layout is stored. A failure commits nothing and the start can be retried (ADR-0061). The reply is read while the Service row is still locked and returned only once the layout has committed, as for the **Layout edits**. `404` for a repository off the Generation list. |
| **Layout reset** | `POST /api/generation/services/{repo}/layout/reset` (worker), in `api/routes/generation.py`: the repeated start of the preliminary grouping for a service that has a layout (ADR-0136). `reset_layout` in `core/layout.py` deletes the `Layout` row - the cascade takes every resource and binding of the service, hidden ones too - and stores the grouping of the active Snapshot anew, by the caller, as the **Layout start** does; the new resources have new ids and no confirmation. Answers `200` with what the **Layout read** serves. Under the Service lock the **Layout edits** take and in one commit, so a failure keeps the old layout. `404` and `409` (no layout yet) as for the **Layout edits**. The panel asks for confirmation before it sends it. Operation edits and selected types are not carried over yet (ISS-0153). |
| **Layout edits** | `POST /api/generation/services/{repo}/layout/resources` (add, `201`), `…/layout/resources/{id}/rename`, `…/layout/endpoints/move` (`path`, `resource_id`) and `DELETE …/layout/resources/{id}` (delete), in `api/routes/generation.py`; `require_worker`, each answering with the layout as **Layout read** serves it. Only these four (ADR-0142): nothing sends an endpoint back to **Unassigned** or **No version**; only the **Layout reset** replaces the resources, all at once. Only an **empty resource** is deleted - one holding no endpoint **Layout read** shows, whatever links to paths outside the active Snapshot it keeps (ADR-0145); those links go with it, so an endpoint a later Snapshot brings back lands in **Unassigned** or **No version**. A resource with an endpoint shown is a `409`, an unknown or already deleted one a `404`. Nothing deletes a resource on its own. An endpoint keeps its version - one in a resource moves only within that resource's version, one in **Unassigned** only into its own, one in **No version** into any. A resource is added only to a version the layout read lists. Editing a resource drops its confirmation, a move drops it on both resources it touches (ADR-0068). Every reply is read while the Service row is still locked and returned only once the edit has committed, so it shows one state of the layout. |
| **Resource confirmation** | `POST /api/generation/services/{repo}/layout/resources/{id}/confirm` (worker), in `api/routes/generation.py`; answers with the layout as **Layout read** serves it. Confirms one resource and no other (ADR-0066): `confirmed_by` is the caller, `confirmed_at` the time of the request. Only while the resource holds at least one endpoint of the active Snapshot and every one of them has `overall_status` `ok` (ADR-0067); otherwise `409`, naming the endpoints that block it, and nothing changes. A path the active Snapshot lacks, or one the user excluded, is neither checked nor blocking, as **Layout read** does not show it (ADR-0156). Confirming a confirmed resource changes nothing, so the first confirmation stays. The check and the write run under the same Service-row lock as the **Layout edits**, a document exclusion and its undo, ingest and activation, so no endpoint can change between them. The edits drop it again (ADR-0068), and so does a change of the active Snapshot that changes its endpoints or leaves one of them not `ok` (`switch_active_snapshot`), and so does excluding one of its endpoints (`unbind_endpoint`). A refusal counts the endpoints that block and names the first five. `404` and `409` as for the **Layout edits**. |
| `endpoint_statuses` | `core/layout.py`: the endpoints of one resource in the active Snapshot, path to `overall_status` - what **Resource confirmation** checks. |
| `switch_active_snapshot` | `core/layout.py`: the one way to move `Service.active_snapshot_id`, used by ingest and snapshot activation. Locks the Service row itself - the lock the **Layout edits** and **Resource confirmation** take - then drops the confirmation of each resource whose endpoints in the active Snapshot the new one changes - one taken away, or a hidden stored path brought back - since a confirmation covers the name and the set of endpoints it checked (ADR-0068) - and of each resource the new one leaves with an endpoint that is not `ok`, since only a resource whose endpoints are all `ok` is confirmed (ADR-0067) - then deletes each `OperationEdit` whose operation has another default kind or name in the new Snapshot (ADR-0159) - and only then moves the pointer. A resource whose set stays and is `ok` throughout keeps its confirmation. |
| `unconfirm` | `core/layout.py`: drops a resource's confirmation, both columns together - used by the **Layout edits**, `switch_active_snapshot` and `unbind_endpoint`. |
| `unbind_endpoint` | `core/layout.py`: deletes the `resource_endpoint` row of a path, used by the document exclusion before it stores the row (ADR-0158). The row goes whether or not **Layout read** shows the endpoint, so a row a rescan kept (ADR-0145) goes too, and the undo brings the endpoint back into "unassigned" of its version or into "no version", never into its former resource. The resource loses its confirmation only if **Layout read** showed the endpoint in it (ADR-0068). The `OperationEdit` of the path goes with the row (ADR-0159). The undo restores nothing and drops no confirmation. |
| Layout edit refusals | Each leaves the layout unchanged. `422`: a name that does not match `RESOURCE_NAME_PATTERN` (checked by the request body, before anything is read). `404`: a repository off the Generation list (as **Layout read**), an unknown resource or endpoint, one of another service, an endpoint not in the active Snapshot, and a move of an excluded one (ADR-0156). `409`: no `Layout` row yet (a layout starts only from the preliminary grouping), a move across versions, a version the layout does not list, and a name taken in its version - the unique constraint's violation, caught rather than pre-checked. |
| `active_endpoint` | `core/layout.py`: the endpoint document at a path in a service's active Snapshot, unless it is excluded - the same documents **Layout read** shows, so nothing it hides can be moved. |
| `listed_versions` | `core/layout.py`: the API versions **Layout read** lists - those of the service's resources and of its **Unassigned** endpoints - read from columns alone, without loading payloads; which endpoint versions count is `has_api_version`'s to say. What adding a resource is checked against. |
| `RESOURCE_NAME_UNIQUE_IN_VERSION` | `core/db/models.py`: the `resource` constraint that keeps a name free in its version (ADR-0065), held as an object so a layout edit tells a taken name - its `409` - by the name the table gives it. |
| `violated_constraint` | `core/db/base.py`: the constraint name the database reported for an `IntegrityError` (`diag.constraint_name`), or None; compared against the constraint objects rather than one driver's error classes. |
| **Resource spec** | `GET /api/generation/services/{repo}/spec/{version}/{resource_id}` → `operations` and `classes`, the page's Operations and Entities sections (ADR-0088). Built on every request by `resource_spec()` in `src/tools/panel/core/spec.py`, never stored (ADR-0115), with the `OperationEdit` values in place of the defaults; the generation job builds its model with the same function (ADR-0114). `404` for a repository off the Generation list or a resource its layout lacks. |

### SDK operation proposals

| Name | Meaning |
|---|---|
| `propose_operations` | The server-side rule for the default kind and SDK method name in `src/tools/panel/core/operations.py` (ISS-0090, ADR-0119, ADR-0139). Its input is every endpoint already assigned to one resource in the layout; one document gives one operation. Only the HTTP method and URI affect the result, so a retitled document, a renamed resource or a different input order gives the same proposal. |
| `OperationKind` | One of `get`, `list`, `create`, `update`, `delete` (base) or `custom`. A constant segment is a collection when some URI of the resource follows it with a parameter. GET on a collection gives `list` and POST gives `create`; on the item of a collection GET gives `get`, PUT and PATCH give `update`, DELETE gives `delete`. Every other method and URI shape is `custom`: a word without an item, `/resource/{id}/word`, PUT or DELETE on a whole collection, POST on an item, two parameters in a row. |
| `SpecOperation` | One operation with its source document path, kind and name: the defaults from `propose_operations`, or in the **Resource spec** what the user set by hand (`OperationEdit`). A default base name is the kind plus the constant segments after the first one, with the last segment in the singular for every kind but `list`: `list_tags`, `delete_tag`. The singular is taken by suffix, with a short table of exceptions (`aliases`). When PUT and PATCH on one item would both be `update`, the PATCH one is named `patch`. A custom name is those segments alone, or the first segment when there are no others: `tags_action`. Words become snake_case (`resizeVolume` gives `resize_volume`, digits stay with their word: `l7policy`), a leading digit gets `op_`, and a Python keyword gets a trailing underscore. A custom name that coincides with a name on another HTTP method, or with a base name, gets its own method as a prefix (`put_tags`, `delete_delete`); a base name gives way only to another base name, and a name taken as written from the URI only to a base name or another such name. `name` is None exactly when `missing_name` is set. `edited` is true while a kind or a name is set by hand, also where it equals the default. The spec page lists the operations in the layout's order (ISS-0091). |
| `MissingName` | Why an operation has no default name: `same_call` for documents with the same HTTP method and URI, `name_conflict` for names that still coincide after the prefixes, `no_segment` for a URI with no constant segment to name it by. Only the user's own name ends any of them (ADR-0139). |
| `OperationEdit` (table `operation_edit`) | The kind and SDK method name a user set by hand for one operation, bound to the resource and the document `path` (ADR-0126); a null value is not set by hand. `resource_spec()` puts them into that operation in place of the defaults, which are worked out first and for every operation alike, so no other operation changes and a kind set alone leaves the default name (ADR-0122). Goes with the endpoint's binding: a move to another resource (ADR-0127), an exclusion of the document (ADR-0159), a **Layout reset** and the deletion of the resource delete it, so does an active Snapshot that changes the operation's default kind or name (`switch_active_snapshot`, ADR-0159), and so does an **Operation reset**; `delete_operation_edits` in `core/layout.py` does it and logs the deleted values. An edit of an endpoint the active Snapshot lacks is kept with its binding, and applies again when the endpoint comes back; its defaults are not compared then. `edited_by` and `edited_at` are those of the last edit; no route serves them. |
| `ManualKind` | `base` or `custom`, the kind a user sets by hand. The specification serves `base` as the default kind if that is a base one, else as what `base_kind()` reads from the HTTP method and URI (ADR-0123): GET is `get` on a URI that ends in a parameter and `list` on any other, POST `create`, PUT and PATCH `update`, DELETE `delete`; HEAD and OPTIONS have none. |
| **Operation edit** | `PATCH /api/generation/services/{repo}/spec/{version}/{resource_id}/operations` (worker), in `api/routes/generation.py`: body `path` and exactly one of `kind` (`ManualKind`) and `name`; answers with the whole **Resource spec**. A name must match `^[a-z][a-z0-9_]*$` of at most 100 characters (`METHOD_NAME_MAX_LENGTH`) and be no Python keyword, `common` or `__init__` (`is_method_name`, ADR-0121). `422` for such a name, an unknown kind, or both or neither value; `404` for a repository off the Generation list, a resource its layout lacks in that version, or a path that is not one of its operations; `409` for a resource that is not confirmed, or `base` on HEAD or OPTIONS. Keeps the confirmation (ADR-0131). Runs under the Service lock of the **Layout edits**. |
| **Operation reset** | `POST /api/generation/services/{repo}/spec/{version}/{resource_id}/operations/reset` (worker), in `api/routes/generation.py`: body `path`; deletes the operation's `OperationEdit`, the kind and the name at once (ADR-0125), and answers with the whole **Resource spec**. An operation without an edit is answered the same, `200`, and nothing changes. `404` and `409` as for the **Operation edit** of an unknown or unconfirmed one. Keeps the confirmation (ADR-0131) and runs under the same lock. |

### Preliminary grouping (endpoints into resources)

Defined in `src/tools/panel/core/grouping.py`. Pure: it writes nothing and
serves no route. Outside `core/analytics` because it reads URIs with the
scanner's own `API_VERSION_RE` and `URI_PLACEHOLDER_RE`, and the analytics may
not import the scanner. It proposes the first **Layout** of a service; storing
it in the layout tables above is a separate step.

| Name | Meaning |
|---|---|
| `uri_segments` | The decoded path after the version segment, with one `None` per parameter. Both preliminary grouping and SDK operation naming use it. |
| `group_endpoints` | The rule (ADR-0160, ADR-0161, ADR-0137, ADR-0058, ADR-0059): every endpoint it is given, whatever its status, is placed exactly once - the **Layout start** gives it those of the active snapshot, except excluded ones (ADR-0156) - by its document `path`; a document that is not an endpoint is refused with `NotAnEndpointError`. An endpoint without `api_version` (or with an empty one) goes to `no_version`. Otherwise it is first grouped by the first constant segment of the URI after the version segment (when the URI has one) and after path parameters - a parameter stays one segment even when its name holds a `/`, and a segment with a brace left in it (`{}`) counts as a parameter - with the query string ignored. Placeholders, the query string, the version segment and the `/` between segments are read as written; each segment's percent-encoding is undone only after that, so `%7Bid%7D` is a parameter too, while `%2F` and `%3F` stay inside their segment. With no such segment, or no URI, it goes to its version's `unassigned`. A group of at most half of its version's endpoints (the unassigned ones counted) is one resource named after that segment; a larger one is split at the next constant segment where its endpoints differ, skipping one they all share; an endpoint whose segments run out on the way takes its last one as its name, and a branch still over half is split again. Segments are compared and named after normalization. Endpoints share a resource only if both its name and the constant segments before its name segment match. Resources of one version that come out with one name from different parts of the URI take the previous constant segment into their name with `_`, one at a time, until every name of the version is distinct (`backups`, `instances_backups`): only the names that still clash grow, a resource with no segment left keeps its name, and so does the only one of a clash whose name has not grown yet. A lengthened name is normalized as one name (`x_2fa_backups`), spelled from the resource's URI whose segments sort first, since `1` and `r_1` share a resource: a document's path never changes it. Resources whose names still clash with no segment left to take are not made, and their endpoints go to `unassigned`. Neither is a resource whose final name, after normalization and lengthening, is a Python keyword (`keyword.iskeyword`: `class`, `import`; soft keywords such as `match` or `type` stay names): no `r_class` or `class_` is invented, and its endpoints go to `unassigned`. Versions are sorted by number (`v2` before `v10`), every other list by text, so the result does not depend on read order. |
| `GroupableEndpoint` | What `group_endpoints` reads of an endpoint: `kind`, `path`, `uri`, `api_version`. The IR `Endpoint` and a `DocumentRecord` row both qualify, so rows are grouped from their projected columns without deserializing payloads. |
| `NotAnEndpointError` | Raised by `group_endpoints` for a document whose `kind` is not `ENDPOINT_KIND` (`ir/endpoint.py`): a caller that did not filter its rows. A `GenSdkError`, not a `ValueError`, so it is told apart from the `ValidationError` a broken grouping invariant raises. |
| `EndpointGrouping` | The result: `versions` (one `VersionGroup` per API version) and `no_version`, the shape of a **Layout read**. Its validator refuses an endpoint placed twice and a version grouped twice. |
| `VersionGroup` | One non-empty API version's `resources` and its `unassigned` endpoints, at least one endpoint in all: the rule makes a group only for a version it saw an endpoint of. Resource names are unique within it; the same name in two versions is two resources. |
| `GroupedResource` | `name` and the `endpoints` (document paths, at least one) the rule groups under it. A proposal, not the stored `Resource` row, hence the different name. |
| `unassigned` | The rule's share of **Unassigned**: endpoints of a version whose URI has no constant segment after the version, that have no URI, or whose resource's name could not be told apart from another's (ADR-0161) or is a Python keyword (ADR-0137). They get no invented name; the user places them (ADR-0142). |
| `no_version` | **No version** as the rule fills it: endpoints the scanner found no API version for, or an empty one. Never put into a resource by the rule (ADR-0059). |
| `has_api_version` | Whether an endpoint names an API version: a missing and an empty `api_version` both name none (ADR-0059). The one rule the grouping, **Layout read**, `listed_versions` and a move share, so an endpoint is in "no version" for all of them or for none. |
| `RESOURCE_NAME_PATTERN` | `^[a-z][a-z0-9_]*$` (ADR-0065), the same pattern the `resource` table's `name_is_package_name` CHECK enforces: a resource becomes the Python package `services/<service>/<version>/<resource>/`. A segment becomes a name by lower case, every other character to `_`, and `RESOURCE_NAME_PREFIX` (`r_`) before a name that does not start with a letter - nothing else, so repeated `_` stay. The frontend cannot import it, so it holds a copy, `RESOURCE_NAME` in `frontend/src/features/generation/lib/layout.ts`, to refuse a malformed name before the request goes out; a change here changes it there too. |

## Versions

| Name | Where | Covers |
|---|---|---|
| `__version__` | `src/tools/__init__.py` | The scanner/parser version, read from package metadata and stamped on every result. Lets consumers tell "docs changed" apart from "parser improved". |
| `ELEMENT_TYPES` | `shared/ir/enums.py` | The kinds an array may be documented as holding: every `ParameterType` except `ARRAY` (the IR does not nest arrays) and `UNKNOWN` (spelled `element_type=None`). Enforced by a validator on `Parameter`. |
| `DOCUMENT_SCHEMA_VERSION` | `shared/ir/__init__.py` | The serialized `Document`/`Endpoint` contract. Still `1`: the IR has since split an array from its `element_type` and gained the `status_codes` section, and neither bumped it, so the stamp does not distinguish those shapes. What keeps an older payload readable is not the version but `Parameter.split_schema_v1_composites`, which recognises the one-value spelling (`"Array of strings"`) and puts it back together as the pair it stood for. |

## Scanner vocabulary

| Term | Meaning |
|---|---|
| **Style A / Style B** | Two documentation shapes found upstream. Style A is the Function / URI / Request / Response layout the parser supports. Style classification happens in the scanner *before* the parser runs, so the parser may assume Style A. |
| **Eligible** | A repository that has the configured `api_ref_path` (`api-ref/source`) and therefore becomes a `Service`. |
| **Excluded document** | A path skipped by configuration (`excluded_segments`, e.g. `out-of-date_apis`). Recorded in `excluded_documents` — skipping is a decision, so it is written down. A document a user excludes by hand is an `ExcludedDocument` instead: the scanner still parses it, and only the panel applies the exclusion (ADR-0154). |
| **Truncated listing** | The provider returned a capped file tree. Surfaces as `FileListing.truncated` and fails the repository scan (`error`) — a capped tree means the pinned snapshot was never read in full. |
| **Repository context** | Shared definitions resolved across a repository's documents before parsing individual files, so cross-file references can be followed. |
| **Local scan** | `gen-sdk-scan --path DIR`: a scan of a local git working copy through `LocalDocProvider` (`scanner/local/`), files read as they are on disk and the result labelled with `HEAD`. A folder that cannot be scanned (missing, not a git working copy) is a `LocalSourceError`. |
| **Documentation error** | A diagnostic narrowed to a fault in the page itself, for an author to fix. `DocCheck` names the check, `DocFinding` is one result (`scanner/doc_checks/`). Only the local scan's markdown report shows them; the scan result keeps every raw `Issue`. |

## Parser-internal vocabulary

Defined in `src/tools/scanner/parsers/docutils/types.py`. These never leave the
parser and are not part of any serialized contract - they are listed here
because two of them sit uncomfortably close to contract names.

| Name | Meaning |
|---|---|
| `SectionKind` | The role of a top-level heading inside an RST document: `uri`, `request`, `response`, `example_request`, `example_response`, `example_combined`, `status_codes`, `function`, `other`. |
| `TableTarget` | Where a parsed table is routed when it is not an endpoint section: `nested_struct`, `generic_request`, `unmapped`. A table that matches none of them is reported as `UNMAPPED_TABLE` rather than dropped. |
| `DocStyle` | Layout classification of a document: `style_a`, `s3_compatible`, `not_endpoint`. |
| `ExampleBlock` | An extracted `Example` with the RST line its block starts on (`docutils/example.py`), so an invalid-JSON `Issue` can carry the line of the error. |
| `TableRow.line` | The RST line of a parameter row (`docutils/table.py`), for the issues raised about that parameter. |
| `KNOWN_TYPE_WORDS` | Every word a Type cell may hold on its own and be read as a type (`docutils/field_type.py`). A near-miss against it is reported as a misspelt type. |

**`SectionName` is not `SectionKind`.** `SectionName` is the contract: the eight
sections every `Endpoint` carries. `SectionKind` is the parser's reading of a
heading in the source document, and it deliberately has members that are not
sections at all (`function`, `status_codes`, `other`). Translating one into the
other is the parser's job. Using one where the other belongs is a bug no type
checker will catch, because both are `str` enums and both will compare happily
against a bare string.

**Struct reference lookup order** (`docutils/nesting.py::_lookup_target`) — a
parameter that can hold children finds its structure through the first of these
that names one:

1. the **type** cell's `:ref:` anchor, then the **parameter/name** cell's — both
   kept on `TableRow.ref_anchor` by `docutils/table.py::_struct_anchor`;
2. the legacy **parent-name label**, a nested table titled after the parameter;
3. the **description** cell, kept separately on `TableRow.description_anchors`.

The distinction between 1 and 3 is what the two fields are for. An anchor in the
type or name cell is authored *as* a struct reference — nothing else belongs
there — so it settles the row even when it resolves to nothing, and a broken one
is reported (`NESTED_TABLE_NOT_FOUND`, `NESTED_REF_EXTERNAL`) rather than quietly
replaced by whatever the description happens to link to. A description is prose:
its refs are candidates, and one is used only when the parameter supports
children and exactly one candidate resolves to a struct table. Anything else —
a status-code page, two structures, an unknown anchor — is left alone and
raises nothing, because it was never a claim about this row. A struct table no
parameter claimed is still accounted for: `report_unused_tables` reports it as
`NESTED_PARENT_NOT_FOUND`.

## LLM client vocabulary

Defined in `src/tools/llm/`. A call never raises for an expected failure: it
returns a `Result` whose `failure` names what went wrong, so a caller can record
it instead of losing it in a log line.

| Name | Where | Meaning |
|---|---|---|
| `FAILURES` | `llm/port.py` | Every value `Result.failure` takes; `""` is success. `config` - refused before sending (unknown model, missing or bad schema, no validator for a requested schema). `rate_limit`, `timeout`, `network`, `http` - the transport's outcome. `empty` - the model answered nothing. `truncated` - the answer was cut at `max_tokens` (`finish_reason == "length"`); it is a failure even without a schema, because nothing downstream would notice the missing part. `invalid_json`, `schema_invalid` - the answer did not parse, or parsed but broke its schema. |
| `Result.sent` | `llm/port.py` | `False` only when the request never reached the endpoint (connect or send failed, the limiter refused to wait, a `config` failure). Such a result says nothing about the model. Only these requests are ever repeated: a failure after the send may hide a generation that already ran. |
| Transport statuses | `llm/transport/base.py` | `ok`, `rate_limited`, `timeout`, `network`, `http_error` - the transport's own vocabulary, mapped to `FAILURES` by `providers.public_failure`. Not part of the port. |
| Structured-output modes | `llm/providers.py` | `json_schema`, `json_object`, `none` - how a requested schema is passed to the endpoint. |

## Design notes

Defined in `docs/council/`, one file per note, named by its ID. The notes are
maintained outside the repository and are read-only here; how to read them is
in README.md, "Design decisions". `links` in a note's frontmatter points one
step up the chain: IDEA → OQ → PRO → ADR → OUT.

| Name | Where | Meaning |
|---|---|---|
| `IDEA-` | `council/ideas/` | What should improve or become possible. The root of a chain. |
| `OQ-` | `council/open_questions/` | Open question: one thing that had to be decided for the idea. |
| `PRO-` | `council/proposals/` | Proposal: one candidate answer to a question. Accepted when an ADR links to it; turned down when its question has an ADR that links elsewhere. |
| `ADR-` | `council/adrs/` | The accepted answer and why, as "decision, because rationale". Links to exactly one proposal. |
| `OUT-` | `council/outcomes/` | Outcome: what the system must do once the linked ADRs are implemented, with acceptance criteria. |
| `ISS-` | the task's GitHub issue | A task built from one outcome. It names its outcome and ADRs and quotes the ADR text. Its number goes into the final commit message. **Not** the scanner's `Issue` / `IssueCode` (`scan/issue.py`), which is a diagnostic about a document. |
