import { useState } from "react";
import type { DocFilter, DocStatus, RepositoryInterruption } from "../types";
import { AlertTriangle, Ban, CheckCircle2, Download, FolderOpen, Loader2 } from "lucide-react";
import { useNavigate, useParams } from "react-router";
import { isNotFound } from "../api/client";
import {
  useActivateSnapshot,
  useExclude,
  useExcludeDocument,
  useIncludeDocument,
  useRescan,
} from "../api/mutations";
import { blockOf, useService, useSummary } from "../api/queries";
import { SnapshotBanner } from "../components/SnapshotBanner";
import { SnapshotSelector } from "../components/SnapshotSelector";
import { RescanButton } from "../components/RescanButton";
import { SectionCard } from "../components/SectionCard";
import { RefusalBanner, ServiceBackLink, ServiceLoadFailed, ServiceLoading } from "../components/ServicePageStates";
import { StatusPill } from "../components/StatusPill";
import { OverallBar } from "../components/OverallBar";
import { SECTIONS } from "../constants";
import { DocumentsBlock } from "../documents/DocumentsBlock";
import { ExcludeModal } from "../excluded/ExcludeModal";
import { useSession } from "../../../shared/auth/useSession";
import { activationErrorKey, mutationErrorKey } from "../lib/errors";
import { fmtSnapshotAt } from "../lib/snapshot";
import { DOC_STATUS_CLS, structOkCls } from "../styles";
import { useI18n, type MessageKey } from "../../../shared/i18n";

const OVERALL_ORDER: DocStatus[] = ["ok", "partial", "failed", "unsupported"];

interface Refusable {
  isError: boolean;
  error: Error | null;
  submittedAt: number;
}

/** A refused request: what to say, and when it was asked, so the newest one wins. */
interface Refusal {
  key: MessageKey;
  error: Error;
  at: number;
}

/** What to say about a mutation that was refused, or nothing if it was not. */
function refusalOf(mutation: Refusable, key: (error: unknown) => MessageKey): Refusal | null {
  if (!mutation.isError || !mutation.error) return null;
  return { key: key(mutation.error), error: mutation.error, at: mutation.submittedAt };
}

/** Service page (PS11 + G1): header with snapshot selector, metrics, terminal states, documents, admin zone. */
export function ServicePage() {
  const { name = "" } = useParams();
  const navigate = useNavigate();
  const [showExclude, setShowExclude] = useState(false);
  /* What the documents below are narrowed to: a section count or an issue code. */
  const [filter, setFilter] = useState<DocFilter | null>(null);
  const { canWrite } = useSession();
  const { t } = useI18n();

  const { data: service, isPending, isError, error, refetch } = useService(name);
  /* The summary's failure is the Header's to show; its version is not used
     here from an answer that failed to refresh. */
  const summary = blockOf(useSummary()).data;
  const rescan = useRescan(name);
  const activate = useActivateSnapshot(name);
  const exclude = useExclude(name);
  const excludeDocument = useExcludeDocument(name);
  const includeDocument = useIncludeDocument(name);
  /* A document action's refusal is kept here, not read from its hook: one hook
     serves every row and follows only its latest request, so the refusal of
     an earlier one still on its way would be lost. */
  const [documentRefusal, setDocumentRefusal] = useState<{ error: Error; at: number } | null>(null);

  if (isPending) return <ServiceLoading />;
  if (isError || !service) {
    const notFound = isNotFound(error);
    return <ServiceLoadFailed back="/scan" onRetry={() => void refetch()} notFound={notFound ? name : undefined} />;
  }
  const scanning = service.scan_status === "scanning";
  const switching = activate.isPending;
  const scannerVersion = summary?.scanner_version;
  /* A JSONB column, so the schema promises only an object of unknown values -
     it overlaps nothing, hence the two-step cast. Ingest writes a
     RepositoryInterruption; this is the one place that says so. */
  const interruption = service.interruption as unknown as RepositoryInterruption | null;
  /* One refusal on screen at a time, the newest - an older one never hides
     what was just asked. Activation names its own cases, the others share the
     generic wording. */
  const refusal =
    [
      documentRefusal && { key: mutationErrorKey(documentRefusal.error), ...documentRefusal },
      refusalOf(activate, activationErrorKey),
      refusalOf(rescan, mutationErrorKey),
      refusalOf(exclude, mutationErrorKey),
    ]
      .filter((r): r is Refusal => r != null)
      .sort((a, b) => b.at - a.at)[0] ?? null;
  /* Dismissing the one shown dismisses them all: the older ones were already
     out of date, and showing one next would read as a new failure. Only a
     refused request is reset - one still on its way keeps its controls locked. */
  const dismissRefusals = () => {
    setDocumentRefusal(null);
    for (const mutation of [activate, rescan, exclude]) if (mutation.isError) mutation.reset();
  };
  /* A new document action takes the refusals held so far off the screen, as a
     Dismiss does - none of them is about what is asked now. Each request's
     own promise reports its refusal, however many are on the way. */
  const setDocumentExclusion = (path: string, excluding: boolean) => {
    dismissRefusals();
    const at = Date.now();
    (excluding ? excludeDocument : includeDocument)
      .mutateAsync(path)
      /* Answers can come back out of order: one to an older request never
         replaces the refusal of a newer one. */
      .catch((error: Error) => setDocumentRefusal((held) => (held && held.at > at ? held : { error, at })));
  };
  /* a failed job persists nothing — with an active snapshot the failure is a warning, without one a terminal state */
  const jobFailed = service.error != null || interruption != null;
  /* No document counted is not the same as no document listed: the ones the
     user excluded leave every number (ADR-0148) yet stay in the list, marked,
     where they are included back (ADR-0151, ADR-0152). Only a service with
     neither is empty. */
  const nothingListed = service.documents === 0 && !scanning && !service.manually_excluded;

  return (
    <div className="mx-auto max-w-6xl px-6 py-5">
      <ServiceBackLink to="/scan" />

      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="font-mono text-xl font-semibold text-gray-900">{service.label}</h1>
            <StatusPill kind={service.scan_status} />
          </div>
          {/* G1: replaces the static "scanned with …" line; RollbackButton is gone — the selector covers it */}
          <SnapshotSelector
            /* Readable by everyone, switchable by a worker: the popover still
               opens, so a viewer can see which snapshot is being served. */
            service={service}
            disabled={scanning || switching || !canWrite}
            onActivate={(id) => activate.mutate(id)}
          />
        </div>
        <div className="flex items-center gap-2">
          {!canWrite && !scanning ? null : scanning ? (
            <RescanButton reason={null} scanning={{ jobId: service.job_id, startedBy: service.initiated_by ?? undefined }} scannerVersion={scannerVersion} onClick={() => {}} />
          ) : service.rescan_reason ? (
            <RescanButton
              reason={service.rescan_reason}
              scannerVersion={scannerVersion}
              onClick={() => {
                if (!rescan.isPending) rescan.mutate();
              }}
              size="lg"
            />
          ) : (
            <div className="flex items-center gap-2 text-sm text-gray-400">
              <CheckCircle2 size={15} className="text-emerald-500" /> {t("service.upToDate")}
              <button type="button"
                onClick={() => {
                  if (!rescan.isPending) rescan.mutate();
                }}
                className="text-xs underline decoration-dotted underline-offset-2 transition hover:text-gray-700"
              >
                {t("service.forceRescan")}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* A refused mutation changes nothing on screen, so say why it did not
          take. Each of these has already rolled its optimistic state back and
          refetched, so the page around the banner is in step with the server.
          A 403 lands here when the UI offered something this session may not do
          - hiding the control is the courtesy, this is the answer. */}
      {refusal && (
        <RefusalBanner title={t(refusal.key)} message={refusal.error.message} onDismiss={dismissRefusals} />
      )}

      {scanning && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs text-blue-800">
          <Loader2 size={14} className="animate-spin" />
          {t("service.scanningBanner", {
            job: service.job_id ? `#${service.job_id}` : "",
            by: service.initiated_by ? t("service.scanningBy", { by: service.initiated_by }) : "",
            at: service.started_at ? t("service.scanningAt", { at: service.started_at }) : "",
          })}
        </div>
      )}

      {!scanning && (
        <SnapshotBanner
          canActivate={canWrite}
          service={service}
          onActivateLatest={() => service.latest_snapshot && activate.mutate(service.latest_snapshot.id)}
        />
      )}

      {!scanning && jobFailed && service.active_snapshot != null && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-800">
          <AlertTriangle size={14} className="mt-px shrink-0 text-red-500" />
          <div className="min-w-0">
            <span className="font-semibold">
              {interruption ? t(`interruption.${interruption.kind}` as MessageKey) : t("service.failedBannerTitle")}
            </span>
            {" — "}
            <span className="font-mono">{interruption?.message ?? service.error}</span>
            {service.error_at != null && <span className="font-mono text-red-500"> · {fmtSnapshotAt(service.error_at)}</span>}
            {interruption?.kind === "rate_limit" && interruption.reset_time != null && (
              <span className="font-mono text-red-500">
                {" · "}
                {t("service.rateLimitReset", { time: new Date(interruption.reset_time * 1000).toLocaleTimeString() })}
              </span>
            )}
            <div className="mt-0.5 text-red-600/80">
              {t("service.failedKeptData", { gen: service.active_snapshot.id, at: fmtSnapshotAt(service.active_snapshot.last_scanned_at) })}
            </div>
          </div>
          {canWrite && (
            <button type="button"
              onClick={() => rescan.mutate()}
              className="ml-auto shrink-0 rounded border border-red-300 px-2 py-1 font-medium text-red-700 transition hover:border-red-500 hover:bg-white"
            >
              {t("service.retry")}
            </button>
          )}
        </div>
      )}

      {jobFailed && service.active_snapshot == null ? (
        <div className="rounded-xl border border-red-200 bg-red-50 p-8 text-center">
          <AlertTriangle size={22} className="mx-auto mb-2 text-red-500" />
          <div className="mb-1 text-sm font-semibold text-red-800">
            {interruption ? t(`interruption.${interruption.kind}` as MessageKey) : t("service.failedTitle")}
          </div>
          <div className="font-mono text-xs text-red-600">{interruption?.message ?? service.error}</div>
          {interruption?.kind === "rate_limit" && interruption.reset_time != null && (
            <div className="mt-1 font-mono text-xs text-red-500">
              {t("service.rateLimitReset", { time: new Date(interruption.reset_time * 1000).toLocaleTimeString() })}
            </div>
          )}
          <div className="mt-2 text-xs text-gray-500">{t("service.failedHint")}</div>
        </div>
      ) : nothingListed ? (
        <div className="rounded-xl border border-gray-200 bg-white p-8 text-center">
          <FolderOpen size={22} className="mx-auto mb-2 text-gray-400" />
          <div className="mb-1 text-sm font-semibold text-gray-700">{t("service.noEndpointTitle")}</div>
          <div className="mx-auto max-w-md text-xs text-gray-500">
            {t("service.noEndpointBody", {
              pages: service.non_endpoint_documents
                ? t("service.noEndpointPages", { n: service.non_endpoint_documents })
                : "",
            })}
          </div>
        </div>
      ) : (
        /* G1: while an activation is in flight everything below refetches — shimmer, no interaction */
        <div className={switching ? "pointer-events-none animate-pulse opacity-40" : ""}>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="rounded-lg border border-gray-200 bg-white p-3.5">
              <div className="text-xs text-gray-500">{t("service.metricDocs")}</div>
              <div className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-gray-900">{service.documents}</div>
              <div className="mt-0.5 font-mono text-[11px] tabular-nums text-gray-400">
                {t("service.readSplit", {
                  read: service.read_in_full ?? 0,
                  rows: service.rows_unrecognized,
                  unread: service.unread_documents,
                })}
              </div>
            </div>
            <div className="rounded-lg border border-gray-200 bg-white p-3.5">
              <div className="text-xs text-gray-500">{t("service.metricQuality")}</div>
              <div
                className={`mt-0.5 font-mono text-2xl font-semibold tabular-nums ${structOkCls(service.docs_ok)}`}
                title={service.unread_documents ? t("registry.docsOkBound", { n: service.unread_documents }) : undefined}
              >
                {service.docs_ok == null ? "—" : `${service.unread_documents ? "≤ " : ""}${service.docs_ok}%`}
              </div>
            </div>
            <div className="col-span-2 rounded-lg border border-gray-200 bg-white p-3.5">
              <div className="mb-1.5 text-xs text-gray-500">{t("service.metricStatuses")}</div>
              <OverallBar overall={service.overall_breakdown} docs={service.documents} unread={service.unread_breakdown} />
              <div className="mt-1.5 flex flex-wrap gap-x-3 font-mono text-xs tabular-nums">
                {OVERALL_ORDER.map((k) =>
                  service.overall_breakdown[k] ? (
                    <span key={k} className={DOC_STATUS_CLS[k]}>
                      {k} {service.overall_breakdown[k]}
                    </span>
                  ) : null,
                )}
              </div>
            </div>
          </div>

          <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-3">
            {SECTIONS.map((s) => (
              <SectionCard
                key={s}
                name={s}
                stats={service.section_rollup[s]}
                active={filter?.kind === "section" && filter.section === s ? filter.status : null}
                onPick={(status) =>
                  setFilter((current) =>
                    current?.kind === "section" && current.section === s && current.status === status
                      ? null
                      : { kind: "section", section: s, status },
                  )
                }
              />
            ))}
          </div>

          {service.active_snapshot && (
            <div className="mb-4 text-xs">
              <a
                href={`/api/scan/services/${encodeURIComponent(service.name)}/export`}
                className="inline-flex items-center gap-1.5 rounded border border-gray-300 px-2.5 py-1 font-medium text-gray-600 transition hover:border-gray-500 hover:text-gray-900"
                title={t("service.exportHint")}
              >
                <Download size={12} /> {t("service.export")}
              </a>
            </div>
          )}

          {service.top_issues.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold uppercase tracking-wide text-gray-500">{t("service.topIssues")}</span>
              {service.top_issues.map((i) => (
                <button
                  key={i.code}
                  type="button"
                  title={t("service.issueFilterHint")}
                  onClick={() =>
                    setFilter((current) =>
                      current?.kind === "issue" && current.code === i.code ? null : { kind: "issue", code: i.code },
                    )
                  }
                  className={`rounded px-2 py-1 font-mono tabular-nums ring-1 transition ${
                    filter?.kind === "issue" && filter.code === i.code
                      ? "bg-gray-900 text-white ring-gray-900"
                      : "bg-white text-gray-600 ring-gray-200 hover:ring-gray-400"
                  }`}
                >
                  {i.code} ×{i.count}
                </button>
              ))}
            </div>
          )}

          <DocumentsBlock
            /* A different section filter is a different result set: the key
               remounts the block so paging and search start clean. */
            key={filter ? (filter.kind === "section" ? `${filter.section}-${filter.status}` : filter.code) : "all"}
            serviceName={service.name}
            filter={filter}
            onClearFilter={() => setFilter(null)}
            onExclusion={setDocumentExclusion}
          />
        </div>
      )}

      <div className="mt-10 flex items-center justify-between border-t border-gray-100 pt-3">
        <span className="text-[11px] uppercase tracking-wide text-gray-300">{t("service.admin")}</span>
        {canWrite && <button type="button"
          onClick={() => setShowExclude(true)}
          disabled={scanning}
          title={scanning ? t("service.notWhileScanning") : undefined}
          className={`flex items-center gap-1.5 text-xs transition ${
            scanning ? "cursor-not-allowed text-gray-300" : "text-gray-400 hover:text-red-600"
          }`}
        >
          <Ban size={12} /> {t("service.exclude")}
        </button>}
      </div>
      {showExclude && (
        <ExcludeModal
          service={service}
          onClose={() => setShowExclude(false)}
          onConfirm={(reason) => {
            setShowExclude(false);
            exclude.mutate(reason, { onSuccess: () => navigate("/scan") });
          }}
        />
      )}
    </div>
  );
}
