import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ManualKind, ResourceSpec, SpecOperation } from "../../../shared/api/types";
import { ApiError } from "../../scan/api/client";
import { useEditOperation, type OperationChange } from "./mutations";

/**
 * A method name typed and not saved yet. It is an unsaved edit, so the page
 * keeps what it is about as it was when the typing began (ADR-0158): the
 * operation, `base`, and the `spec` around it, for when the operation is gone.
 */
interface Draft {
  value: string;
  base: SpecOperation;
  spec: ResourceSpec;
  /** On its way to the server. */
  saving: boolean;
  /** What was last sent, when that failed: the server may have saved it all the same. */
  sent?: string;
}

/** What a row shows of its operation, and what stands in the way of the name typed there. */
export interface EditedOperation {
  operation: SpecOperation;
  name: string;
  /** A name is typed and not saved. */
  unsaved: boolean;
  savingName: boolean;
  savingKind: boolean;
  /** The kind and the name are on their way back to the default values. */
  resetting: boolean;
  /** Someone else changed the operation under the unsaved name, or it is gone. */
  conflict: "changed" | "gone" | null;
}

/* The answers by which the server refused an edit; after any other failure it
   may not even have seen it, or have saved it. */
const REFUSALS: readonly number[] = [403, 404, 409, 422];
const refused = (error: unknown) => error instanceof ApiError && REFUSALS.includes(error.status);

/** Whether an operation is another one than the user saw: its document's title and link do not count. */
const differs = (a: SpecOperation, b: SpecOperation) =>
  a.kind !== b.kind || a.name !== b.name || a.missing_name !== b.missing_name || a.method !== b.method || a.uri !== b.uri;

const operationOf = (spec: ResourceSpec | undefined, path: string) =>
  (spec?.confirmed && spec.operations?.find((o) => o.path === path)) || undefined;

function without<T>(record: Readonly<Record<string, T>>, path: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== path));
}

/**
 * The edits of a resource's operations: the names being typed, and what is on
 * its way to the server. `live` is the spec as last read, undefined once the
 * server no longer has it.
 *
 * Each operation is apart from the others, by its document `path` (ADR-0126):
 * a change of one is no "Data changed" for a name typed in another. A name that
 * is the operation's own is no unsaved edit once the field is left, and neither
 * is one read back from a save whose answer was lost. While the user types, the
 * two may be equal only in passing, and the draft stays: another one, begun with
 * the next letter, would not know that someone else changed the operation.
 */
export function useOperationEdits(
  resource: { name: string; version: string; id: number },
  live: ResourceSpec | undefined,
  { canWrite }: { canWrite: boolean },
) {
  const { mutateAsync } = useEditOperation(resource.name, resource.version, resource.id);
  const [typed, setTyped] = useState<Readonly<Record<string, Draft>>>({});
  const [kinds, setKinds] = useState<Readonly<Record<string, true>>>({});
  const [resets, setResets] = useState<Readonly<Record<string, true>>>({});

  const settled = Object.keys(typed).find((path) => {
    const { value, saving, sent } = typed[path];
    return !saving && sent !== undefined && value.trim() === sent && operationOf(live, path)?.name === sent;
  });
  if (settled !== undefined) setTyped(without(typed, settled));

  /* A role taken away meanwhile leaves no field to save or drop a name in. */
  const drafts = canWrite ? typed : {};
  const lost = Object.keys(drafts).find((path) => operationOf(live, path) === undefined);
  /* The spec read, or, once that lacks an operation with an unsaved name, the one it was typed on. */
  const shown = lost === undefined ? live : drafts[lost].spec;

  const view = (shown: SpecOperation): EditedOperation => {
    const { path } = shown;
    const draft = drafts[path] as Draft | undefined;
    const now = operationOf(live, path);
    const savingKind = kinds[path] ?? false;
    /* The kind on its way is the user's own change, not someone else's. */
    const base = draft && savingKind && now ? { ...draft.base, kind: now.kind } : draft?.base;
    const other = base !== undefined && (now === undefined || differs(now, base));
    /* A row of the spec held for another operation is still the one last read. */
    const operation = other ? base : (now ?? shown);
    return {
      operation,
      name: draft?.value ?? operation.name ?? "",
      unsaved: draft !== undefined && !draft.saving,
      savingName: draft?.saving ?? false,
      savingKind,
      resetting: resets[path] ?? false,
      conflict: !other || draft?.saving ? null : now === undefined ? "gone" : "changed",
    };
  };

  /* A failure is told by the app, over any page (`FailedOperationEdits`). */
  const send = async (operation: SpecOperation, edit: OperationChange) => {
    try {
      return { saved: await mutateAsync({ service: resource.name, title: operation.title ?? operation.path, edit }) };
    } catch (error) {
      return { error };
    }
  };

  const drop = (path: string) => setTyped((all) => without(all, path));

  /** Save the name typed for an operation, if it is one to save. */
  const saveName = async (path: string) => {
    const draft = drafts[path] as Draft | undefined;
    if (!draft || draft.saving) return;
    const name = draft.value.trim();
    const now = operationOf(live, path);
    if (now && name === (now.name ?? "")) return drop(path);
    setTyped((all) => ({ ...all, [path]: { ...draft, saving: true } }));
    const { error } = await send(draft.base, { path, name });
    /* A refusal leaves the saved name in the field; after another failure the
       typed one stays, to be sent again. */
    if (!error || refused(error)) return drop(path);
    setTyped((all) => (path in all ? { ...all, [path]: { ...all[path], saving: false, sent: name } } : all));
  };

  /**
   * The name field was left, which saves the name (ADR-0124) - but not over
   * someone else's change: whether to do that is asked.
   */
  const leave = (path: string) => {
    const now = operationOf(live, path);
    const same = now !== undefined && drafts[path]?.value.trim() === (now.name ?? "");
    if (same && !drafts[path].saving) drop(path);
    else if (now && view(now).conflict === null) void saveName(path);
  };

  /**
   * Save the kind chosen for an operation. A name typed next to it goes first;
   * leaving the field has sent it already, unless that failed. Whether the name
   * is taken does not matter to the kind (ADR-0122).
   */
  const saveKind = async (operation: SpecOperation, kind: ManualKind) => {
    const { path } = operation;
    void saveName(path);
    setKinds((all) => ({ ...all, [path]: true }));
    const { saved } = await send(operation, { path, kind });
    setKinds((all) => without(all, path));
    /* A name still unsaved is now typed for the operation of this kind - of
       the kind alone: a name the answer brings is someone else's change. */
    if (saved) {
      setTyped((all) =>
        path in all ? { ...all, [path]: { ...all[path], base: { ...all[path].base, kind: saved.kind } } } : all,
      );
    }
  };

  /**
   * Return an operation to its default kind and name (ADR-0125). A name typed
   * next to it goes unsaved, as it would be deleted at once. An edit already on
   * its way is answered first, so the reset undoes it too. The field takes no
   * name until the answer: one begun before it would be asked about as if
   * someone else had changed the operation.
   */
  const reset = async (operation: SpecOperation) => {
    const { path } = operation;
    drop(path);
    setResets((all) => ({ ...all, [path]: true }));
    await send(operation, { path, reset: true });
    setResets((all) => without(all, path));
  };

  const type = (operation: SpecOperation, value: string) => {
    if (!live || !shown) return;
    const { path } = operation;
    /* A row may be on screen only because another name holds the page: `live`
       has no such operation then, and a draft kept with it could not be shown. */
    const spec = operationOf(live, path) ? live : shown;
    setTyped((all) => {
      return { ...all, [path]: path in all ? { ...all[path], value } : { value, base: operation, spec, saving: false } };
    });
  };

  /* A page left with the focus still in the field - by the browser's Back - goes
     away without React telling of the focus loss, so its names are left here. */
  const leaveAll = useRef(() => {});
  useLayoutEffect(() => {
    leaveAll.current = () => Object.keys(drafts).forEach(leave);
  });
  useEffect(() => () => leaveAll.current(), []);

  return {
    /** Some name is unsaved or being saved: nothing may take the page away from it. */
    held: Object.keys(drafts).length > 0,
    /** The spec to show. */
    shown,
    view,
    type,
    drop,
    leave,
    saveName,
    saveKind,
    reset,
  };
}
