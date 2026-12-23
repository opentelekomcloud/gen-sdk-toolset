import { useIsMutating, useMutation, useMutationState, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiFetch, isConflict, isNotFound } from "../../scan/api/client";
import { invalidateGenJobs, invalidateGenLayout, keys, showGenLayout, showGenSpec } from "../../scan/api/queries";
import type {
  AddResourceRequest,
  EditOperationRequest,
  ResetOperationRequest,
  Layout,
  MoveEndpointRequest,
  RenameResourceRequest,
  ResourceSpec,
  SpecOperation,
} from "../../../shared/api/types";
import { useSession } from "../../../shared/auth/useSession";
import { chooseType, liveCall, refreshPullRequest, saveOtcSettings, startGeneration, testOtcSettings } from "./mock";
import type { OtcSettingsForm } from "./types";

/**
 * Start the preliminary grouping of a service (ADR-0056). The server runs it
 * within the request and answers with the stored layout, which the page shows
 * as it is: the grouping is never computed here (ADR-0073).
 *
 * Two refusals are answers, not failures. A `409` says the service has a
 * layout already - someone else started the grouping, and replacing theirs is
 * the repeated start's to do (`useResetLayout`) - so the layout is read again.
 * A `404` says it has left the /generation list, so the list is read again
 * too. The page shows what they say. Anything else is a
 * failure that stored nothing, so the start can simply be repeated (ADR-0061).
 *
 * The repo goes in with `mutate(repo)` and comes back with the answer: a page
 * reused for another service while the start is under way hands this mutation
 * its new options, so a name taken from them could file one service's layout
 * under another's.
 */
export function useStartLayout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (repo: string): Promise<Layout | "taken" | "gone"> => {
      try {
        return await apiFetch<Layout>(`/generation/services/${encodeURIComponent(repo)}/layout`, { method: "POST" });
      } catch (error) {
        if (isConflict(error)) return "taken";
        if (isNotFound(error)) return "gone";
        throw error;
      }
    },
    /* The start stays under way until the page has what to show, so the
       button does not come back in between to be clicked again. */
    onSuccess: async (stored, repo) => {
      if (typeof stored === "object") {
        await showGenLayout(qc, repo, stored);
        return;
      }
      if (stored === "taken") {
        await invalidateGenLayout(qc, repo);
        return;
      }
      await Promise.all([invalidateGenLayout(qc, repo), qc.invalidateQueries({ queryKey: keys.genList() })]);
    },
  });
}

/**
 * Start the preliminary grouping again for a service that has a layout
 * (ADR-0136): the server replaces every resource with a new grouping, none of
 * them confirmed, and answers with the stored layout, shown as it is. The page
 * asks the user before it calls this; nothing here asks again.
 *
 * A `404` says the service has left the /generation list, so the layout and the
 * list are read again and the page shows what they say. Any other failure says
 * nothing of what the server did: it may have committed the reset before the
 * answer was lost. So the layout is read again before the reset counts as
 * over - the button stays off until then - and a retry is offered only over
 * the layout as it is now. The repo travels with `mutate(repo)`, as for
 * `useStartLayout`.
 *
 * It counts as an edit of `name`'s layout (`useLayoutEditing`,
 * `useLayoutEdited`): an editor opened while it runs sends nothing until its
 * answer is in, so that answer cannot land over a later edit's.
 */
export function useResetLayout(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.genLayoutEdit(name),
    gcTime: Infinity,
    mutationFn: async (repo: string): Promise<Layout | "gone"> => {
      try {
        return await apiFetch<Layout>(`/generation/services/${encodeURIComponent(repo)}/layout/reset`, {
          method: "POST",
        });
      } catch (error) {
        if (isNotFound(error)) return "gone";
        throw error;
      }
    },
    onSuccess: async (stored, repo) => {
      if (typeof stored === "object") {
        await showGenLayout(qc, repo, stored);
        return;
      }
      await Promise.all([invalidateGenLayout(qc, repo), qc.invalidateQueries({ queryKey: keys.genList() })]);
    },
    onError: async (_error, repo) => {
      await invalidateGenLayout(qc, repo);
    },
  });
}

/**
 * One of the edits the server takes (ADR-0142), or the confirmation of one
 * resource (ADR-0066): a resource is named by its `id`, which a rename keeps,
 * and an endpoint by its document `path`. Only an empty resource is deleted
 * (ADR-0145) - the server checks that again. Nothing sends an endpoint back to
 * "unassigned" or "no version", and nothing confirms a version or the whole
 * layout.
 */
export type LayoutEdit =
  | { kind: "add"; version: string; name: string }
  | { kind: "rename"; resource: number; name: string }
  | { kind: "move"; path: string; to: number }
  | { kind: "confirm"; resource: number }
  | { kind: "delete"; resource: number };

/**
 * The request of an edit: where it goes, how, and what it sends - a
 * confirmation and a delete send nothing.
 */
function editRequest(repo: string, edit: LayoutEdit): { path: string; method: "POST" | "DELETE"; body?: unknown } {
  const layout = `/generation/services/${encodeURIComponent(repo)}/layout`;
  switch (edit.kind) {
    case "add":
      return {
        path: `${layout}/resources`,
        method: "POST",
        body: { api_version: edit.version, name: edit.name } satisfies AddResourceRequest,
      };
    case "rename":
      return {
        path: `${layout}/resources/${edit.resource}/rename`,
        method: "POST",
        body: { name: edit.name } satisfies RenameResourceRequest,
      };
    case "move":
      return {
        path: `${layout}/endpoints/move`,
        method: "POST",
        body: { path: edit.path, resource_id: edit.to } satisfies MoveEndpointRequest,
      };
    case "confirm":
      return { path: `${layout}/resources/${edit.resource}/confirm`, method: "POST" };
    case "delete":
      return { path: `${layout}/resources/${edit.resource}`, method: "DELETE" };
  }
}

/**
 * Edits of a service's stored layout and confirmations of its resources, each
 * answered with the whole layout - and with it the confirmations the edit
 * dropped (ADR-0068), which the page takes as they are rather than working out.
 * Nothing changes on screen before the server has answered, so there is
 * nothing to roll back. The answer is shown as it is, and what the layout feeds
 * is read again. A refusal leaves the layout unchanged on the server and comes
 * back as the mutation's error; it says the page may be behind - a name taken
 * meanwhile, a resource or an endpoint gone, an endpoint no longer `ok`, a
 * resource no longer empty - so the layout is read again too.
 * The caller sends one edit at a time, while none is under way - by
 * `useLayoutEditing`, not by this mutation's own state: the answers of two at
 * once could arrive out of order, the older shown over the newer.
 *
 * The repo goes in with `mutate`, and the answer is filed under it rather than
 * under the hook's `name`: a page reused for another service while an edit is
 * under way must not file one service's layout under another's. The edits that
 * went through are kept for the session, for `useLayoutEdited`.
 */
export function useEditLayout(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: keys.genLayoutEdit(name),
    gcTime: Infinity,
    /* The answer goes to the layout's cache here, not into the mutation's
       data: an edit is kept for the session, and keeps no copy of a layout. */
    mutationFn: async ({ repo, edit }: { repo: string; edit: LayoutEdit }): Promise<void> => {
      const { path, method, body } = editRequest(repo, edit);
      const init: RequestInit = body === undefined ? { method } : { method, body: JSON.stringify(body) };
      await showGenLayout(qc, repo, await apiFetch<Layout>(path, init));
    },
    /* Not awaited: the refusal is the page's to show now, not once the layout
       has been read again - a slow read would hold it back and keep the edit
       under way. */
    onError: (_error, { repo }) => {
      void invalidateGenLayout(qc, repo);
    },
  });
}

/**
 * Whether an edit of the service's layout - or its repeated start - is under
 * way, whichever page sent it: a page left and opened again has a mutation of its own, which knows
 * nothing of the one still under way, whose late answer would be shown over
 * an edit sent since.
 */
export function useLayoutEditing(name: string) {
  return useIsMutating({ mutationKey: keys.genLayoutEdit(name), exact: true }) > 0;
}

/**
 * Whether an edit of the service's layout, a confirmation of one of its
 * resources or its repeated start went through in this session: the prototype's note that changes
 * were saved on the service, kept per service until the panel reloads, however
 * often the page is left.
 */
export function useLayoutEdited(name: string) {
  return useMutationState({ filters: { mutationKey: keys.genLayoutEdit(name), exact: true, status: "success" } }).length > 0;
}

/** The last request of each queue of operation edits, by its mutation key. */
const editQueues = new WeakMap<QueryClient, Map<string, Promise<unknown>>>();

/**
 * Runs `request` once every one queued before it under `key` has been answered,
 * whichever way. Not TanStack's `scope`: that holds a waiting mutation back
 * while the tab is hidden, whatever its `networkMode`.
 */
function inOrder<T>(qc: QueryClient, key: string, request: () => Promise<T>): Promise<T> {
  const queues = editQueues.get(qc) ?? new Map<string, Promise<unknown>>();
  editQueues.set(qc, queues);
  const answer = (queues.get(key) ?? Promise.resolve()).then(request);
  const done = answer.then(
    () => {},
    () => {},
  );
  queues.set(key, done);
  void done.then(() => {
    if (queues.get(key) === done) queues.delete(key);
  });
  return answer;
}

/** What is done to an operation by hand: its kind or its name is set, or both are reset. */
export type OperationChange = EditOperationRequest | (ResetOperationRequest & { reset: true });

const changed = (edit: OperationChange) => ("reset" in edit ? "reset" : edit.name != null ? "name" : "kind");

/** An edit of an operation as sent, with what a message about it calls the operation. */
export interface SentOperationEdit {
  service: string;
  title: string;
  edit: OperationChange;
}

/**
 * An edit of one operation of a resource, named by its document `path`: its
 * kind or its SDK method name (ADR-0124), or the reset of both to the default
 * values (ADR-0125). It is answered with the whole spec,
 * which is shown as it is; the caller gets the operation out of it. Nothing
 * changes on screen before that, so there is nothing to roll back; a failure
 * says the page may be behind, so the spec is read again.
 *
 * The edits of a resource go out one after another, in the order they were made
 * (`inOrder`), whichever page sent them: a click on the kind switch saves the
 * name typed next to it first, and the answers - each a whole spec - cannot
 * arrive out of order, the older shown over the newer.
 *
 * `networkMode: "always"`, as a hidden tab counts as offline here
 * (`createQueryClient`): switching tabs takes the focus from the name field,
 * which saves the name, and that save must not wait for the tab to be back.
 *
 * A failed edit is kept until it is dismissed or the same value of the operation
 * is sent again, for `useFailedOperationEdits`. A reset ends every earlier one
 * of its operation, also one that fails while the reset waits for it: what they
 * were to save is no longer wanted.
 */
export function useEditOperation(name: string, version: string, id: number) {
  const qc = useQueryClient();
  const mutationKey = keys.genSpecEdit(name, version, id);
  /** Forget the failed edits that `edit` makes pointless. */
  const forgetFailed = (edit: OperationChange) => {
    const cache = qc.getMutationCache();
    for (const old of cache.findAll({ mutationKey, exact: true, status: "error" })) {
      const { edit: failed } = old.state.variables as SentOperationEdit;
      /* The kind says nothing of a name that was refused, nor the other way
         round: a click on the switch sends the name first, and its refusal
         can be in before the kind goes out. */
      const over = changed(edit) === "reset" || changed(failed) === changed(edit);
      if (failed.path === edit.path && over) cache.remove(old);
    }
  };
  return useMutation({
    mutationKey,
    gcTime: Infinity,
    networkMode: "always",
    onMutate: ({ edit }: SentOperationEdit) => forgetFailed(edit),
    mutationFn: ({ edit }: SentOperationEdit): Promise<SpecOperation | null> =>
      inOrder(qc, JSON.stringify(mutationKey), async () => {
        const operations = `/generation/services/${encodeURIComponent(name)}/spec/${encodeURIComponent(version)}/${id}/operations`;
        const spec = await ("reset" in edit
          ? apiFetch<ResourceSpec>(`${operations}/reset`, { method: "POST", body: JSON.stringify({ path: edit.path }) })
          : apiFetch<ResourceSpec>(operations, { method: "PATCH", body: JSON.stringify(edit) }));
        await showGenSpec(qc, name, version, id, spec);
        return spec.operations?.find((o) => o.path === edit.path) ?? null;
      }),
    onSuccess: (_operation, { edit }) => {
      if ("reset" in edit) forgetFailed(edit);
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.genSpec(name, version, id) });
    },
  });
}

/** An edit of an operation that did not go through. */
export interface FailedOperationEdit extends SentOperationEdit {
  id: number;
  error: Error;
}

/**
 * The edits of operations that failed, of any resource and whichever page sent
 * them: the answer can come after that page was left, and must still reach the
 * user. `dismiss` forgets one.
 */
export function useFailedOperationEdits() {
  const qc = useQueryClient();
  const failed = useMutationState({
    filters: { mutationKey: keys.genSpecEdits, status: "error" },
    select: (mutation): FailedOperationEdit => ({
      ...(mutation.state.variables as SentOperationEdit),
      id: mutation.mutationId,
      error: mutation.state.error as Error,
    }),
  });
  const dismiss = (id: number) => {
    const cache = qc.getMutationCache();
    const mutation = cache.getAll().find((m) => m.mutationId === id);
    if (mutation) cache.remove(mutation);
  };
  return { failed, dismiss };
}

/** A field of a resource's class, and the type chosen for its problem; null takes the choice back. */
export interface TypeChoice {
  cls: string;
  field: string;
  type: string | null;
}

/**
 * The type for a field whose type the docs leave open. The choice records the
 * signed-in user, and the mock records when. As with the layout, nothing
 * changes on screen before the mock has answered, and the spec is fetched
 * again either way.
 */
export function useChooseType(name: string, resource: string) {
  const qc = useQueryClient();
  const { name: by } = useSession();
  return useMutation({
    mutationFn: async ({ cls, field, type }: TypeChoice) => chooseType(name, resource, cls, field, type, by),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.genMockSpec(name, resource) }),
  });
}

/**
 * A generation of the resource on a target, by target id. The job records the
 * signed-in user as who started it, and the mock records when. A refusal comes
 * back as the mutation's error.
 */
export function useStartGeneration(name: string, resource: string) {
  const qc = useQueryClient();
  const { name: by } = useSession();
  return useMutation({
    mutationFn: async (target: string) => startGeneration(name, resource, target, by),
    onSettled: () => invalidateGenJobs(qc, name),
  });
}

/**
 * The state of the pull request of the resource's job on a target, by target
 * id, asked of GitHub now rather than at its next scheduled poll (owner
 * decision). Nothing changes on screen before the mock has answered; the jobs
 * are fetched again either way, and a refusal comes back as the mutation's error.
 */
export function useRefreshPullRequest(name: string, resource: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (target: string) => refreshPullRequest(name, resource, target),
    onSettled: () => invalidateGenJobs(qc, name),
  });
}

/** One live call: the target whose generated SDK makes it, the endpoint, and the path and query values. */
export interface LiveCall {
  target: string;
  endpoint: string;
  path: Record<string, string>;
  query: Record<string, string>;
}

/**
 * A live call of a GET operation of the resource against the OTC tenant. It
 * changes nothing, in the panel or in the tenant, so nothing is fetched again:
 * the answer is the mutation's data, and a refusal its error.
 */
export function useLiveCall(name: string, resource: string) {
  return useMutation({
    mutationFn: async ({ target, endpoint, path, query }: LiveCall) =>
      liveCall(name, resource, target, endpoint, { path, query }),
  });
}

/**
 * The OTC tenant settings, as the form has them; the keys are written, never
 * read back. Nothing changes on screen before the mock has answered, so there
 * is nothing to roll back: a refusal comes back as the mutation's error, and the
 * settings are fetched again either way - before the mutation settles, so the
 * form can drop what was typed without showing the old values in between.
 */
export function useSaveOtcSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (form: OtcSettingsForm) => saveOtcSettings(form),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.otcSettings }),
  });
}

/**
 * A test of the OTC tenant as the form has it. It saves nothing, so nothing is
 * fetched again: how it went is the mutation's data, and a refusal its error.
 */
export function useTestOtcSettings() {
  return useMutation({ mutationFn: async (form: OtcSettingsForm) => testOtcSettings(form) });
}
