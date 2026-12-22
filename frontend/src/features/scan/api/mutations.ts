import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import { invalidateGenLayout, invalidateSnapshot, keys } from "./queries";
import { useSession } from "../../../shared/auth/useSession";
import type {
  ActivateSnapshotRequest,
  DocumentExclusionRequest,
  ExcludeRequest,
  SnapshotsResponse,
  ScanRequest,
  ScanResponse,
  ServiceDetail,
} from "../../../shared/api/types";

/**
 * The rescan mutation as a plain options object.
 *
 * Split out of the hook so the optimistic flip and its rollback can be driven
 * without React: a refusal - `403` for a viewer, `409` for a service already
 * scanning - has to leave the cache exactly as it found it, and that is worth a
 * test that runs the real lifecycle rather than a copy of it.
 */
export function rescanMutation(qc: QueryClient, name: string, initiatedBy: string) {
  return {
    mutationFn: () =>
      apiFetch<ScanResponse>(`/scan/services/${encodeURIComponent(name)}/rescan`, {
        method: "POST",
        body: JSON.stringify({ initiated_by: initiatedBy } satisfies ScanRequest),
      }),
    /* optimistic: the service flips to scanning immediately (PS14) */
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: keys.service(name) });
      const prev = qc.getQueryData<ServiceDetail>(keys.service(name));
      if (prev) {
        qc.setQueryData<ServiceDetail>(keys.service(name), {
          ...prev,
          scan_status: "scanning",
          initiated_by: initiatedBy,
          started_at: new Date().toISOString(),
        });
      }
      return { prev };
    },
    onError: (_err: Error, _vars: void, ctx: { prev?: ServiceDetail } | undefined) => {
      /* incl. 403 not-a-worker and 409 already-scanning: roll the optimistic
         state back, then re-sync in case the refusal was about something the
         cache does not know yet. */
      if (ctx?.prev) qc.setQueryData(keys.service(name), ctx.prev);
      void qc.invalidateQueries({ queryKey: keys.service(name) });
      void qc.invalidateQueries({ queryKey: keys.services() });
    },
    onSuccess: (res) => {
      /* The scan finishing reaches this tab through the periodic refetch, like
         any other change (ADR-0085); here we only record the job_id and refresh
         the views that change the moment a scan starts: the list, the summary,
         and the attention band - a failed service stops counting as failed as
         soon as its new job is the last one. */
      const cur = qc.getQueryData<ServiceDetail>(keys.service(name));
      if (cur?.scan_status === "scanning" && !cur.job_id) {
        qc.setQueryData<ServiceDetail>(keys.service(name), { ...cur, job_id: res.job_id });
      }
      void qc.invalidateQueries({ queryKey: keys.services() });
      void qc.invalidateQueries({ queryKey: keys.summary });
      void qc.invalidateQueries({ queryKey: keys.attention });
    },
  };
}

export function useRescan(name: string) {
  const qc = useQueryClient();
  const { name: initiatedBy } = useSession();
  return useMutation(rescanMutation(qc, name, initiatedBy));
}

/**
 * G1: make another persisted snapshot active (moves Service.active_snapshot_id).
 * Replaces useRollback — rollback is activate(previous). Never triggers a scan;
 * only changes which snapshot every scan-result view is served from.
 * Server answers 409 while a scan job is queued/running for this service.
 * The Generation layout and specs are read again too: their endpoints, and the
 * links to their documents, are the active snapshot's (ADR-0146), so a cached
 * copy would still open the files of the snapshot that is no longer active.
 */
export function useActivateSnapshot(name: string) {
  const qc = useQueryClient();
  const { name: initiatedBy } = useSession();
  return useMutation({
    mutationFn: (snapshotId: number) =>
      apiFetch<SnapshotsResponse>(
        `/scan/services/${encodeURIComponent(name)}/snapshots/${snapshotId}/activate`,
        {
          method: "POST",
          body: JSON.stringify({ initiated_by: initiatedBy } satisfies ActivateSnapshotRequest),
        },
      ),
    onSettled: () => {
      invalidateSnapshot(qc, name);
      void invalidateGenLayout(qc, name);
    },
  });
}

export function useExclude(name: string) {
  const qc = useQueryClient();
  const { name: initiatedBy } = useSession();
  return useMutation({
    mutationFn: (reason: string) =>
      apiFetch<void>(`/scan/services/${encodeURIComponent(name)}/exclude`, {
        method: "POST",
        body: JSON.stringify({ reason, initiated_by: initiatedBy } satisfies ExcludeRequest),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.excluded });
      invalidateSnapshot(qc, name);
    },
  });
}

export function useInclude(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>(`/scan/services/${encodeURIComponent(name)}/include`, { method: "POST" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.excluded });
      invalidateSnapshot(qc, name);
    },
  });
}

/**
 * Exclude one document of a service from the scan, or undo that, by its path
 * (ADR-0147, ADR-0151). The answer is read again whatever it was: a `409` says
 * the page was behind - someone else already excluded the document, or already
 * undid it - and the row should show what is true now. The Generation layout
 * and specs are read again too: they leave an excluded document's endpoint
 * out, and the resource it was in loses its confirmation (ADR-0156, ADR-0068).
 */
function useDocumentExclusion(name: string, action: "exclude-document" | "include-document") {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.documentExclusion(name),
    mutationFn: (path: string) =>
      apiFetch<void>(`/scan/services/${encodeURIComponent(name)}/${action}`, {
        method: "POST",
        body: JSON.stringify({ path } satisfies DocumentExclusionRequest),
      }),
    onSettled: () => {
      invalidateSnapshot(qc, name);
      void invalidateGenLayout(qc, name);
    },
  });
}

export const useExcludeDocument = (name: string) => useDocumentExclusion(name, "exclude-document");

export const useIncludeDocument = (name: string) => useDocumentExclusion(name, "include-document");
