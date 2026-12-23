import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ExternalLink, Loader2, RotateCcw } from "lucide-react";
import type { GenOperationKind } from "../data/types";
import { methodCls } from "../../scan/styles";
import type { ManualKind } from "../../../shared/api/types";
import { useI18n, type MessageKey } from "../../../shared/i18n";

const KIND_CLS: Record<GenOperationKind, string> = {
  base: "border-blue-200 bg-blue-50 text-blue-700",
  custom: "border-purple-200 bg-purple-50 text-purple-700",
};

/** What a row needs to edit its operation; the page holds the edits and sends them. */
export interface OperationEditing {
  /** The resource, before the method name in the SDK call. */
  resource: string;
  /** The name in the field: the one typed, else the operation's; empty for none. */
  name: string;
  /** The name is on its way to the server, or back to the default: the field takes no typing. */
  locked: boolean;
  /** The kind takes no choice now. */
  kindOff: boolean;
  /** The kind or the name is set by hand, so there is something to reset. */
  edited: boolean;
  /** No reset can be made now. */
  resetOff: boolean;
  onKind: (kind: ManualKind) => void;
  onReset: () => void;
  onType: (name: string) => void;
  onEnter: () => void;
  onLeave: () => void;
  onEscape: () => void;
}

const KINDS: readonly ManualKind[] = ["base", "custom"];

/**
 * The kind as a switch. A choice that cannot be made now is `aria-disabled`,
 * not `disabled`, which would take the focus off the button just pressed.
 */
function KindSwitch({ title, kind, editing }: { title: string; kind: GenOperationKind; editing: OperationEditing }) {
  const { t } = useI18n();
  return (
    <div
      role="group"
      aria-label={t("gen.spec.edit.kind", { operation: title })}
      className={`inline-flex gap-0.5 rounded-full border border-gray-200 bg-gray-50 p-px ${editing.kindOff ? "opacity-50" : ""}`}
    >
      {KINDS.map((k) => (
        <button
          key={k}
          type="button"
          aria-pressed={k === kind}
          aria-disabled={editing.kindOff}
          onClick={() => {
            if (!editing.kindOff && k !== kind) editing.onKind(k);
          }}
          className={`rounded-full border px-2 py-px text-[10px] font-semibold uppercase tracking-wide transition ${
            k === kind ? KIND_CLS[k] : "border-transparent text-gray-400 hover:text-gray-700"
          }`}
        >
          {t(`gen.spec.kind.${k}`)}
        </button>
      ))}
    </div>
  );
}

/**
 * Returns the operation to its default kind and name. A press leaves the focus
 * where it is: were it to leave the name field, that would save the name typed
 * there, which the reset is to drop. Off, it is `aria-disabled` for the reason
 * the kind switch is.
 */
function ResetButton({ title, off, onReset }: { title: string; off: boolean; onReset: () => void }) {
  const { t } = useI18n();
  const hint = t("gen.spec.edit.resetHint", { operation: title });
  return (
    <button
      type="button"
      aria-label={hint}
      title={hint}
      aria-disabled={off}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        if (!off) onReset();
      }}
      className={`flex shrink-0 items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5 text-[11px] text-gray-500 transition ${
        off ? "opacity-50" : "hover:border-gray-400 hover:text-gray-800"
      }`}
    >
      <RotateCcw size={11} /> {t("gen.spec.edit.reset")}
    </button>
  );
}

/**
 * The SDK call with its method name as a field, and under it why the operation
 * has no name yet. The line stays, empty, once there is one: the click that
 * leaves the field is what saves the name, and were the rows to move up between
 * its press and its release, that click would be lost.
 */
function NameField({
  title,
  missing,
  editing,
  inputRef,
}: {
  title: string;
  missing?: string;
  editing: OperationEditing;
  inputRef: Ref<HTMLInputElement>;
}) {
  const { t } = useI18n();
  const [noted, setNoted] = useState(false);
  if (missing && !noted) setNoted(true);
  return (
    <span className="flex min-w-0 flex-auto flex-col gap-0.5">
      <span className="flex min-w-0 items-center font-mono text-[11px] text-gray-800">
        <span className="max-w-[45%] truncate" title={editing.resource}>
          {editing.resource}
        </span>
        .
        <input
          ref={inputRef}
          aria-label={t("gen.spec.edit.name", { operation: title })}
          value={editing.name}
          title={editing.name}
          readOnly={editing.locked}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => editing.onType(e.target.value)}
          onBlur={editing.onLeave}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              /* The key must not go on to press a button the focus moves to. */
              e.preventDefault();
              editing.onEnter();
            }
            if (e.key === "Escape") editing.onEscape();
          }}
          className="w-0 min-w-0 flex-auto rounded border border-gray-300 bg-white px-1.5 py-0.5 text-gray-800 outline-none focus:border-gray-500 read-only:bg-gray-50"
        />
        ()
        {editing.locked && (
          <Loader2 size={12} role="img" aria-label={t("gen.spec.edit.saving")} className="ml-1 shrink-0 animate-spin text-gray-400" />
        )}
      </span>
      {noted && (
        <span className="truncate text-[11px] text-gray-400" title={missing}>
          {missing ? `— ${missing}` : "\u00a0"}
        </span>
      )}
    </span>
  );
}

/**
 * `notice` as it was when the mouse button went down, until the click is over.
 * That click leaves the name field, which can take the notice away or bring one:
 * were the rows below to move before the release, the click would be lost.
 *
 * A press may have no release: the browser's own menu, opened to paste a name,
 * takes it, and so does another window. Neither may hold a notice back for good.
 */
function useStillWhilePressed(notice: ReactNode): ReactNode {
  const [pressed, setPressed] = useState(false);
  const [kept, setKept] = useState(notice);
  if (!pressed && kept !== notice) setKept(notice);
  useEffect(() => {
    let released: ReturnType<typeof setTimeout> | undefined;
    const press = (e: PointerEvent) => {
      /* Only this makes a click; with Ctrl it opens the menu on a Mac. */
      if (e.button !== 0 || e.ctrlKey) return;
      clearTimeout(released);
      setPressed(true);
    };
    /* The click comes right after the release, in the same task. */
    const release = () => {
      clearTimeout(released);
      released = setTimeout(() => setPressed(false));
    };
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("contextmenu", release, true);
    /* Not captured, or the focus leaving the name field would count as well. */
    window.addEventListener("blur", release);
    return () => {
      clearTimeout(released);
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("contextmenu", release, true);
      window.removeEventListener("blur", release);
    };
  }, []);
  return pressed ? kept : notice;
}

/**
 * One operation of a resource: its kind, its source endpoint, and its SDK call,
 * or why it has none. With `editing` the kind and the method name are controls;
 * `notice` is what the page has to say about an unsaved name, next to it.
 */
export function OperationRow({
  title,
  kind,
  method,
  uri,
  call,
  missing,
  href,
  editing,
  notice,
}: {
  title: string;
  kind: GenOperationKind;
  method: string;
  uri: string;
  call: string | null;
  missing?: string;
  href: string;
  editing?: OperationEditing;
  notice?: ReactNode;
}) {
  const { t } = useI18n();
  const still = useStillWhilePressed(notice);
  const nameField = useRef<HTMLInputElement>(null);
  return (
    <div
      role="group"
      aria-label={title}
      className="grid grid-cols-12 items-center gap-3 border-b border-gray-100 px-4 py-2 last:border-0"
    >
      <div className="col-span-3 flex min-w-0 items-center justify-between gap-2">
        <span className="truncate text-xs text-gray-600" title={title}>
          {title}
        </span>
        {editing?.edited && (
          <ResetButton
            title={title}
            off={editing.resetOff}
            onReset={() => {
              editing.onReset();
              /* The button goes away with the edit, and would take the focus along. */
              nameField.current?.focus();
            }}
          />
        )}
      </div>
      <div className="col-span-2">
        {editing ? (
          <KindSwitch title={title} kind={kind} editing={editing} />
        ) : (
          <span
            className={`rounded-full border px-2 py-px text-[10px] font-semibold uppercase tracking-wide ${KIND_CLS[kind]}`}
          >
            {t(`gen.spec.kind.${kind}` as MessageKey)}
          </span>
        )}
      </div>
      <div className="col-span-4 flex min-w-0 items-center gap-2">
        <span
          className={`inline-block w-14 shrink-0 rounded px-1.5 py-0.5 text-center font-mono text-[11px] font-semibold ${methodCls(method)}`}
        >
          {method}
        </span>
        <span className="truncate font-mono text-[11px] text-gray-500" title={uri}>
          {uri}
        </span>
      </div>
      <div className="col-span-3 flex min-w-0 items-center gap-2">
        {editing ? (
          <NameField title={title} missing={missing} editing={editing} inputRef={nameField} />
        ) : call ? (
          <span className="truncate font-mono text-[11px] text-gray-800">{call}</span>
        ) : (
          <span className="truncate text-[11px] text-gray-400" title={missing}>
            — {missing}
          </span>
        )}
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          title={t("doc.openSourceHint")}
          className="ml-auto flex items-center text-gray-400 transition hover:text-gray-700"
        >
          <ExternalLink size={13} />
        </a>
      </div>
      {still && <div className="col-span-12 *:mb-1">{still}</div>}
    </div>
  );
}
