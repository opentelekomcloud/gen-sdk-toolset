import { useEffect, useState } from "react";
import { useMutationState } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, FileText, Search, X } from "lucide-react";
import { blockOf, keys, useDocuments } from "../api/queries";
import { BlockFailed, BlockLoading } from "../components/ServicePageStates";
import type { DocFilter, DocStatus } from "../types";
import type { DocumentsResponse } from "../../../shared/api/types";
import { sectionLabelKey, UNVERSIONED } from "../constants";
import { chipCls } from "../styles";
import { DocRow } from "./DocRow";
import { useI18n, type MessageKey } from "../../../shared/i18n";

const CHIP_ORDER: (DocStatus | "all")[] = ["all", "failed", "unsupported", "partial", "ok"];

/** Documents block on the service page (PS12): server-side filter/search/pagination. */
interface Props {
  serviceName: string;
  /** Set by clicking a section count or a top-issue chip. */
  filter?: DocFilter | null;
  onClearFilter?: () => void;
  /** Exclude a document (true) or undo its exclusion (false); the page owns
   *  the request, so a refusal lands in its one banner. */
  onExclusion: (path: string, excluding: boolean) => void;
}

export function DocumentsBlock({ serviceName, filter, onClearFilter, onExclusion }: Props) {
  const [status, setStatus] = useState<DocStatus | "all">("all");
  const [version, setVersion] = useState<string | null>(null);
  const [excluded, setExcluded] = useState(false);
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [page, setPage] = useState(1);
  const { t } = useI18n();

  /* Debounce keystrokes so each letter doesn't fire an API request. */
  useEffect(() => {
    const timer = setTimeout(() => setQDebounced(q), 300);
    return () => clearTimeout(timer);
  }, [q]);

  const documents = useDocuments(serviceName, {
    status,
    q: qDebounced,
    page,
    section: filter?.kind === "section" ? filter.section : undefined,
    section_status: filter?.kind === "section" ? filter.status : undefined,
    issue: filter?.kind === "issue" ? filter.code : undefined,
    api_version: version ?? undefined,
    /* Left out unless on, so the unfiltered list keeps the key it always had. */
    excluded: excluded || undefined,
  });
  /* Every exclusion or undo on its way for this service, each row by its own
     path - a second action does not hide the first. */
  const busyPaths = useMutationState({
    filters: { mutationKey: keys.documentExclusion(serviceName), status: "pending" },
    select: (mutation) => mutation.state.variables as string,
  });
  /* The block keeps its place while it has no rows to show: the title, the
     filters in force and the search stay, and the rows give way to the
     failure and a Retry (ADR-0081) or to the panel's spinner while an answer
     is on its way (ADR-0060). So the search field is never taken away while
     someone types in it, and a filter whose request fails can still be taken
     off. The counts and the rows come only from an answer. */
  const { data, failed } = blockOf(documents);

  /* The list can shrink under the page in view - an undo takes the only
     document on the last page out of the excluded list - and the server then
     answers that page empty. The block moves to the last page that is left,
     rather than showing "page 2 / 1" with rows still on page 1. Set while
     rendering, as React advises for state that follows other state: the
     next render asks for that page, and stops here once it is in range. */
  const lastPage = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : page;
  if (page > lastPage) setPage(lastPage);

  /* A chip in force stays, even when the other filters leave it nothing to
     count: it is the only way to take it off. */
  const chips = data
    ? CHIP_ORDER.filter((k) => k === "all" || k === status || data.doc_counts[k])
    : CHIP_ORDER.filter((k) => k === "all" || k === status);
  /* Versions come from the same response as the rows, so the chips can never
     claim a version the current filter has no documents for. Numbered versions
     first, "no version" last: it is a leftover bucket, not a version anyone
     released. */
  const counted: Record<string, number> = data ? { ...data.version_counts } : {};
  if (data && version != null) counted[version] ??= 0;
  const versions: [string, number | null][] = data
    ? Object.keys(counted).length > 1 || version != null
      ? Object.entries(counted).sort(([a], [b]) =>
          a === UNVERSIONED ? 1 : b === UNVERSIONED ? -1 : a.localeCompare(b),
        )
      : []
    : version != null
      ? [[version, null]]
      : [];
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <FileText size={15} className="text-gray-400" />
        <span className="text-sm font-semibold text-gray-700">{t("docs.title")}</span>
        {chips.map((k) => (
          <button type="button"
            key={k}
            onClick={() => {
              setStatus(k);
              setPage(1);
            }}
            className={chipCls(status === k)}
          >
            {t(`docstatus.${k}` as MessageKey)}{" "}
            {data && <span className="font-mono tabular-nums opacity-70">{data.doc_counts[k] ?? 0}</span>}
          </button>
        ))}
        {versions.map(([name, count]) => (
          <button type="button"
            key={name}
            onClick={() => {
              setVersion(version === name ? null : name);
              setPage(1);
            }}
            className={chipCls(version === name)}
          >
            {name === UNVERSIONED ? t("docs.noVersion") : name}{" "}
            {count != null && <span className="font-mono tabular-nums opacity-70">{count}</span>}
          </button>
        ))}
        <button
          type="button"
          /* Next to the other filters, and like them it narrows the counts
             (ADR-0152). The response carries no count of its own for it. */
          aria-pressed={excluded}
          onClick={() => {
            setExcluded(!excluded);
            setPage(1);
          }}
          className={chipCls(excluded)}
        >
          {t("docs.excludedFilter")}
        </button>
        {filter && (
          <button
            type="button"
            onClick={onClearFilter}
            className="flex items-center gap-1 rounded-full bg-gray-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-gray-700"
          >
            {filter.kind === "section"
              ? `${t(sectionLabelKey(filter.section))} · ${filter.status}`
              : filter.code}
            <X size={11} />
          </button>
        )}
        <div className="relative ml-auto">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
            placeholder={t("docs.filter")}
            className="w-48 rounded-md border border-gray-300 bg-white py-1 pl-7 pr-2 text-xs outline-none transition focus:border-gray-500"
          />
        </div>
      </div>

      {data ? (
        <DocumentsTable
          serviceName={serviceName}
          data={data}
          setPage={setPage}
          busyPaths={busyPaths}
          onExclusion={onExclusion}
        />
      ) : failed ? (
        <BlockFailed query={documents} label={t("docs.loadFailed")} loadingLabel={t("docs.loading")} />
      ) : (
        <BlockLoading label={t("docs.loading")} />
      )}
    </>
  );
}

/** The rows of one answer and the pager under them. */
function DocumentsTable({
  serviceName,
  data,
  setPage,
  busyPaths,
  onExclusion,
}: {
  serviceName: string;
  data: DocumentsResponse;
  setPage: (update: (page: number) => number) => void;
  /** The paths of the documents an exclusion or its undo is on the way for. */
  busyPaths: string[];
  onExclusion: (path: string, excluding: boolean) => void;
}) {
  const { t } = useI18n();
  const totalPages = Math.max(1, Math.ceil(data.total / data.page_size));
  const from = (data.page - 1) * data.page_size + 1;
  const to = Math.min(data.page * data.page_size, data.total);

  return (
    <>
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
        {data.items.map((doc) => (
          <DocRow
            key={doc.id}
            serviceName={serviceName}
            doc={doc}
            busy={busyPaths.includes(doc.path)}
            onExclusion={(excluding) => onExclusion(doc.path, excluding)}
          />
        ))}
        {data.items.length === 0 && (
          <div className="px-4 py-8 text-center text-sm text-gray-400">{t("docs.empty")}</div>
        )}
      </div>

      {data.total > 0 && (
        <div className="mt-2 flex items-center justify-between text-xs text-gray-400">
          <span>{t("docs.showing", { from, to, total: data.total })}</span>
          <span className="flex items-center gap-1">
            <button type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={data.page <= 1}
              className={`flex items-center gap-0.5 rounded border px-2 py-1 transition ${
                data.page <= 1 ? "cursor-not-allowed border-gray-200 text-gray-300" : "border-gray-300 text-gray-600 hover:border-gray-500"
              }`}
            >
              <ChevronLeft size={12} /> {t("docs.prev")}
            </button>
            <span className="px-2 font-mono tabular-nums">{t("docs.page", { p: data.page, total: totalPages })}</span>
            <button type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={data.page >= totalPages}
              className={`flex items-center gap-0.5 rounded border px-2 py-1 transition ${
                data.page >= totalPages
                  ? "cursor-not-allowed border-gray-200 text-gray-300"
                  : "border-gray-300 text-gray-600 hover:border-gray-500"
              }`}
            >
              {t("docs.next")} <ChevronRight size={12} />
            </button>
          </span>
        </div>
      )}
    </>
  );
}
