import { ApiError, isNotFound } from "../../scan/api/client";
import { NoticeBanner, RefusalBanner } from "../../scan/components/ServicePageStates";
import { mutationErrorKey } from "../../scan/lib/errors";
import { useI18n } from "../../../shared/i18n";
import { useFailedOperationEdits, type FailedOperationEdit } from "../data/mutations";

/** Why an edit of an operation did not go through; `mutationErrorKey` knows neither a refused name nor what is gone. */
function FailedEditBanner({ failed, onDismiss }: { failed: FailedOperationEdit; onDismiss: () => void }) {
  const { t } = useI18n();
  const { service, title, edit, error } = failed;
  const operation = `${service} · ${title}`;
  /* The server's own message for a name it refuses does not say what a name has to be (ADR-0121). */
  if (!("reset" in edit) && edit.name != null && error instanceof ApiError && error.status === 422) {
    return (
      <NoticeBanner title={t("gen.spec.edit.nameRejected")} action={t("snap.dismiss")} onAction={onDismiss}>
        {t("gen.spec.edit.nameRule", { name: edit.name, operation })}
      </NoticeBanner>
    );
  }
  const what = "reset" in edit ? t("gen.spec.edit.reset") : (edit.name ?? edit.kind);
  return (
    <RefusalBanner
      title={t(isNotFound(error) ? "gen.layout.editGone" : mutationErrorKey(error))}
      message={`${operation} (${what}): ${error.message}`}
      onDismiss={onDismiss}
    />
  );
}

/**
 * The edits of operations that did not go through, over whatever page is open.
 * Not on the specification page itself: leaving the name field by a link sends
 * the name and closes that page before the answer is in, and a refusal can come
 * with the resource gone or not confirmed, which replaces the page.
 *
 * They lie over the page and do not move it, and take no clicks but on their
 * buttons: the click that leaves the name field is what sends the name, and a
 * quick refusal comes in between its press and its release. Were the page to
 * move then, or something to lie in the way, that click would be lost.
 */
export function FailedOperationEdits() {
  const { failed, dismiss } = useFailedOperationEdits();
  if (failed.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-50 mx-auto max-w-6xl px-6 *:shadow-lg [&_button]:pointer-events-auto">
      {failed.map((f) => (
        <FailedEditBanner key={f.id} failed={f} onDismiss={() => dismiss(f.id)} />
      ))}
    </div>
  );
}
