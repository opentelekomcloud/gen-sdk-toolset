import { useCallback } from "react";
import { AlertTriangle, ChevronRight } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router";
import { useRescan } from "../api/mutations";
import { blockOf, useServices, useSummary, type ServicesParams } from "../api/queries";
import type { ServiceListItem } from "../../../shared/api/types";
import type { AttentionRuleCode, ServiceFilter, ServiceSort } from "../types";
import { RescanButton } from "../components/RescanButton";
import { BlockFailed } from "../components/ServicePageStates";
import { useSession } from "../../../shared/auth/useSession";
import { SectionStrip } from "../components/SectionStrip";
import { StatusPill } from "../components/StatusPill";
import { OverallBar } from "../components/OverallBar";
import { ExcludedSection } from "../excluded/ExcludedSection";
import { IneligibleSection } from "../ineligible/IneligibleSection";
import { shortError } from "../lib/errors";
import { chipCls, structOkCls } from "../styles";
import { useI18n, type MessageKey } from "../../../shared/i18n";
import { SearchInput } from "../../../shared/search/SearchInput";
import { useUrlSearch } from "../../../shared/search/useUrlSearch";

const CHIPS: [ServiceFilter, MessageKey][] = [
  ["all", "filter.all"],
  ["scanned", "filter.scanned"],
  ["partial", "filter.partial"],
  ["failed", "filter.failed"],
  ["not_scanned", "filter.not_scanned"],
  ["scanning", "filter.scanning"],
  ["needs_rescan", "filter.needs_rescan"],
];

function ServiceRow({ item, scannerVersion }: { item: ServiceListItem; scannerVersion: string | undefined }) {
  const { canWrite } = useSession();
  const navigate = useNavigate();
  const rescan = useRescan(item.name);
  const { t } = useI18n();
  /* Only against a scanner version the summary gave: without one - loading or
     failed - every scanned row would read as outdated. */
  const outdated = scannerVersion !== undefined && item.scanner_version != null && item.scanner_version !== scannerVersion;
  const scanning = item.scan_status === "scanning";

  return (
    <div
      className={`grid cursor-pointer grid-cols-12 items-center gap-3 border-b border-gray-100 px-4 py-2.5 transition last:border-0 hover:bg-gray-50 ${
        scanning ? "bg-blue-50/40" : ""
      }`}
      onClick={() => navigate(`/scan/services/${encodeURIComponent(item.name)}`)}
    >
      <div className="col-span-3 flex items-center gap-1.5 overflow-hidden">
        <ChevronRight size={14} className="shrink-0 text-gray-400" />
        <span className="truncate font-mono text-sm text-gray-800">{item.label}</span>
      </div>
      <div className="col-span-2">
        <StatusPill kind={item.scan_status} />
      </div>
      <div className="col-span-3 min-w-0">
        {item.documents ? (
          <div className="space-y-1">
            <div className="font-mono text-xs tabular-nums text-gray-600">
              {item.read_in_full != null && item.read_in_full !== item.documents
                ? t("registry.docsOf", { n: item.read_in_full, total: item.documents })
                : t("registry.docs", { n: item.documents })} · <span className={structOkCls(item.docs_ok)} title={item.unread_documents ? t("registry.docsOkBound", { n: item.unread_documents }) : undefined}>
                {item.unread_documents ? "≤" : ""}{item.docs_ok}%
              </span>
              {outdated && <span className="text-gray-400"> · v{item.scanner_version}</span>}
            </div>
            <OverallBar overall={item.overall_breakdown} docs={item.documents} unread={item.unread_breakdown} />
          </div>
        ) : item.scan_status === "failed" ? (
          /* Full text stays reachable on hover and on the service page. */
          <span className="block truncate text-xs text-red-600" title={item.error ?? undefined}>
            {item.error ? shortError(item.error) : ""}
          </span>
        ) : item.scan_status === "scanning" ? (
          <span className="text-xs text-blue-600">{t("registry.scanning")}</span>
        ) : (
          /* Nothing counted: every document excluded by the user, or none found. */
          <span className="text-xs text-gray-400">
            {item.documents !== 0
              ? "—"
              : item.manually_excluded
                ? t("registry.allExcluded", { n: item.manually_excluded })
                : t("registry.noEndpointDocs")}
          </span>
        )}
      </div>
      <div className="col-span-2">
        <SectionStrip sections={item.documents ? item.section_rollup : null} />
      </div>
      <div className="col-span-2 text-right" onClick={(e) => e.stopPropagation()}>
        <RescanButton
          /* A viewer gets no reason, so no button - but the scanning indicator
             below still renders: who is scanning is information, not an action. */
          reason={canWrite ? item.rescan_reason : null}
          scanning={scanning ? { jobId: item.job_id, startedBy: item.initiated_by ?? undefined } : undefined}
          scannerVersion={scannerVersion}
          /* guard double-fire: the optimistic flip lives in the detail cache,
             so the row keeps rendering the button until the list refetches */
          onClick={() => {
            if (!rescan.isPending) rescan.mutate();
          }}
        />
      </div>
    </div>
  );
}

/** Registry (PS10): filter/search/sort/rule round-trip through the URL and the API. */
export function RegistryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { t } = useI18n();
  const { q, input, setInput } = useUrlSearch();
  const params: ServicesParams = {
    status: (searchParams.get("status") as ServiceFilter) ?? "all",
    q,
    sort: (searchParams.get("sort") as ServiceSort) ?? "quality",
    rule: (searchParams.get("rule") as AttentionRuleCode) ?? undefined,
  };
  const setParam = useCallback(
    (key: string, value: string, dropRule = false) =>
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          /* "all" is a sentinel only for the status filter — a search for the
             literal text "all" must not be swallowed */
          const isDefault = key === "status" && value === "all";
          if (value && !isDefault) next.set(key, value);
          else next.delete(key);
          if (dropRule) next.delete("rule");
          return next;
        },
        { replace: true },
      ),
    [setSearchParams],
  );

  const services = useServices(params);
  const list = blockOf(services);
  const data = list.data;
  /* The summary's own failure is shown in the Header; here its numbers are
     left out rather than shown from an answer that failed to refresh. */
  const summary = blockOf(useSummary()).data;
  const scannerVersion = summary?.scanner_version;

  return (
    <>
      {summary && summary.failed_services > 0 && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-6 py-2 text-xs text-amber-800">
          <AlertTriangle size={14} />
          {t("registry.failedBanner", {
            failed: summary.failed_services,
            ok: summary.services_total - summary.failed_services,
          })}
        </div>
      )}
      <div className="mx-auto max-w-6xl px-6 py-5">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          {CHIPS.map(([k, labelKey]) => (
            <button type="button" key={k} onClick={() => setParam("status", k, true)} className={chipCls(params.status === k && !params.rule)}>
              {t(labelKey)}{" "}
              {/* no count until the list answered: a 0 would read as a count */}
              {data && <span className="font-mono tabular-nums opacity-70">{data.counts[k] ?? 0}</span>}
            </button>
          ))}
          <SearchInput value={input} onChange={setInput} />
          <select
            value={params.sort}
            onChange={(e) => setParam("sort", e.target.value)}
            className="rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-600 outline-none"
          >
            <option value="quality">{t("sort.quality")}</option>
            <option value="docs">{t("sort.docs")}</option>
            <option value="name">{t("sort.name")}</option>
          </select>
        </div>

        {/* A list that did not load - first or on a refresh - is not shown as a
            table (ADR-0081): rows kept from before would read as current. */}
        {list.failed ? (
          <BlockFailed query={services} label={t("registry.loadFailed")} loadingLabel={t("registry.loading")} />
        ) : (
          <div className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
            <div className="grid grid-cols-12 gap-3 border-b border-gray-200 bg-gray-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-gray-500">
              <div className="col-span-3">{t("registry.col.service")}</div>
              <div className="col-span-2">{t("registry.col.status")}</div>
              <div className="col-span-3">{t("registry.col.docs")}</div>
              <div className="col-span-2">{t("registry.col.sections")}</div>
              <div className="col-span-2 text-right">{t("registry.col.rescan")}</div>
            </div>
            {data?.items.map((item) => (
              <ServiceRow key={item.name} item={item} scannerVersion={scannerVersion} />
            ))}
            {data && data.items.length === 0 && (
              <div className="px-4 py-10 text-center text-sm text-gray-400">{t("registry.empty")}</div>
            )}
          </div>
        )}

        <div className="mt-3 flex items-center justify-between text-xs text-gray-400">
          <span>
            {scannerVersion !== undefined && t("header.scanner", { v: scannerVersion })}
          </span>
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" /> {t("legend.ok")}</span>
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-amber-400" /> {t("legend.partial")}</span>
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-red-500" /> {t("legend.failed")}</span>
            <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-gray-200" /> {t("legend.noSection")}</span>
          </span>
        </div>

        <ExcludedSection />
        <IneligibleSection />
      </div>
    </>
  );
}
