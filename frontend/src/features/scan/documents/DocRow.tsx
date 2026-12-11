import { useState } from "react";
import { Ban, ChevronDown, ChevronRight, ExternalLink, Undo2 } from "lucide-react";
import { blockOf, useDocumentDetail } from "../api/queries";
import type { ScanDocumentItem } from "../../../shared/api/types";
import { useSession } from "../../../shared/auth/useSession";
import { DOC_STATUS_CLS, methodCls } from "../styles";
import { BlockFailed, BlockLoading } from "../components/ServicePageStates";
import { DocSectionRow } from "./DocSectionRow";
import { useI18n } from "../../../shared/i18n";

/**
 * Collapsed row + lazy drill-down (PS12/PS13). Detail is fetched on every
 * expansion (enabled: open) and dropped on collapse; loading/error/retry come
 * from the query. A 404 (snapshot changed underneath) lands in the same error
 * state — retry refetches.
 *
 * A worker excludes the document from the scan here, and undoes that, each
 * after an inline confirmation and with no reason to give (ADR-0147, ADR-0151,
 * ADR-0153). An excluded document stays in its place, marked (ADR-0152); a
 * viewer sees the mark but not the actions.
 */
export function DocRow({
  serviceName,
  doc,
  busy,
  onExclusion,
}: {
  serviceName: string;
  doc: ScanDocumentItem;
  /** An exclusion or its undo is on the way for this document. */
  busy: boolean;
  /** Exclude the document (true) or undo its exclusion (false). */
  onExclusion: (excluding: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  /* The action the strip asks about, fixed when it opens: a re-read that
     flips the row's mark while the strip is open does not turn Exclude into
     Include. Confirming sends what was asked; if someone else did it
     meanwhile, the page's banner says so. */
  const [confirming, setConfirming] = useState<"exclude" | "include" | null>(null);
  const { canWrite } = useSession();
  const query = useDocumentDetail(serviceName, doc.id, open);
  const { data: detail, failed } = blockOf(query);
  const { t } = useI18n();

  return (
    /* Named by its path, the one name a document keeps across scans (ADR-0150). */
    <div role="group" aria-label={doc.path} className="border-b border-gray-100 last:border-0">
      <div
        className="grid cursor-pointer grid-cols-12 items-center gap-3 px-4 py-2 transition hover:bg-gray-50"
        onClick={() => setOpen(!open)}
      >
        <div className="col-span-1 flex items-center gap-1">
          {open ? <ChevronDown size={13} className="shrink-0 text-gray-400" /> : <ChevronRight size={13} className="shrink-0 text-gray-400" />}
          {doc.method ? (
            <span className={`inline-block rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${methodCls(doc.method)}`}>
              {doc.method}
            </span>
          ) : (
            <span className="text-xs text-gray-300">—</span>
          )}
        </div>
        <div className="col-span-4 min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            {doc.excluded && (
              <span className="shrink-0 rounded bg-gray-100 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-gray-500 ring-1 ring-gray-200">
                {t("doc.excludedMark")}
              </span>
            )}
            <span className="truncate text-xs font-medium text-gray-800" title={doc.title ?? undefined}>
              {doc.title || "—"}
            </span>
          </div>
          <div className="truncate font-mono text-[10px] text-gray-400" title={doc.path}>
            {doc.path}
          </div>
        </div>
        <div className="col-span-3 truncate font-mono text-xs text-gray-400" title={doc.uri ?? undefined}>
          {doc.uri || "—"}
        </div>
        <div className="col-span-1">
          <span className={`text-xs font-medium ${DOC_STATUS_CLS[doc.overall_status]}`}>{doc.overall_status}</span>
        </div>
        <div className="col-span-3 flex flex-wrap justify-end gap-1">
          {doc.issues.map((iss) => (
            <span
              key={iss.code}
              className="rounded bg-gray-50 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-gray-500 ring-1 ring-gray-200"
            >
              {iss.code}
              {iss.count > 1 ? ` ×${iss.count}` : ""}
            </span>
          ))}
          {canWrite && (
            <button
              type="button"
              /* The row toggles its detail on a click; this one is not that. */
              onClick={(e) => {
                e.stopPropagation();
                setConfirming(doc.excluded ? "include" : "exclude");
              }}
              disabled={busy || confirming != null}
              className="flex items-center gap-1 whitespace-nowrap rounded border border-gray-300 px-2 py-0.5 text-[11px] font-medium text-gray-600 transition hover:border-gray-500 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {doc.excluded ? <Undo2 size={11} /> : <Ban size={11} />}{" "}
              {t(doc.excluded ? "doc.include" : "doc.exclude")}
            </button>
          )}
        </div>
      </div>

      {/* inline confirmation - the pattern of restoring a service, instead of a dialog */}
      {confirming != null && canWrite && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-100 bg-amber-50 px-4 py-2">
          <span className="whitespace-pre-line text-xs leading-relaxed text-amber-800">
            {t(`doc.${confirming}Confirm`, { path: doc.path })}
          </span>
          <span className="flex shrink-0 gap-2">
            <button
              type="button"
              onClick={() => setConfirming(null)}
              className="rounded border border-amber-300 px-2.5 py-1 text-xs font-medium text-amber-800 transition hover:border-amber-500"
            >
              {t("exclude.cancel")}
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(null);
                onExclusion(confirming === "exclude");
              }}
              className="rounded bg-brand px-2.5 py-1 text-xs font-semibold text-white transition hover:opacity-90"
            >
              {t(`doc.${confirming}`)}
            </button>
          </span>
        </div>
      )}

      {open && (
        <div className="border-t border-gray-100 bg-gray-50 px-10 py-3">
          {failed ? (
            <BlockFailed query={query} label={t("doc.detailFailed")} loadingLabel={t("doc.loadingDetail")} />
          ) : !detail ? (
            <BlockLoading label={t("doc.loadingDetail")} />
          ) : (
            <>
              <div className="mb-2 flex flex-wrap gap-x-5 gap-y-1 font-mono text-xs text-gray-500">
                <span>
                  {detail.method} <span className="text-gray-700">{detail.uri || "—"}</span>
                </span>
                {detail.api_version && (
                  <span>
                    {t("doc.apiVersion")} <span className="text-gray-700">{detail.api_version}</span>
                  </span>
                )}
                {detail.failure_reason && (
                  <span className="text-red-600">{t("doc.gatingFailure", { reason: detail.failure_reason })}</span>
                )}
                <a
                  href={detail.source_url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="ml-auto flex items-center gap-1 text-gray-500 transition hover:text-gray-900"
                  title={t("doc.openSourceHint")}
                >
                  <ExternalLink size={12} /> {t("doc.openSource")}
                </a>
              </div>
              {detail.sections.length > 0 ? (
                <div className="grid grid-cols-1 gap-1.5">
                  {detail.sections.map((sec) => (
                    <DocSectionRow key={sec.name} section={sec} />
                  ))}
                </div>
              ) : (
                <div className="text-xs text-gray-400">
                  {detail.failure_reason ? t("doc.noSectionsGating") : t("doc.noSections")}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
