import { t, tf, type Locale } from "../i18n";
import type { PlanSafety } from "../engine/pipeline";

/**
 * Body of the guard confirmation dialog. It says what the plugin did
 * NOT see happen: the user is confirming unwitnessed deletions (and
 * content-emptying), not deletions they made here. Continuing runs the
 * WHOLE plan, so every side with deletions is described, not only the
 * side that tripped a threshold; the counts of the unwitnessed lines are
 * the ones the thresholds judged, and the witnessed remote deletions
 * (the user's own, which go ahead too) get a line of their own.
 */
export function massDeletionBody(locale: Locale, safety: PlanSafety): string {
  const parts = [t(locale, "modal.massDeletion.intro")];
  if (safety.deleteLocalCount > 0) {
    parts.push(tf(locale, "modal.massDeletion.local", { count: safety.deleteLocalCount }));
  }
  if (safety.deleteRemoteCount > 0) {
    parts.push(tf(locale, "modal.massDeletion.remote", { count: safety.deleteRemoteCount }));
  }
  if (safety.witnessedDeleteRemoteCount > 0) {
    parts.push(tf(locale, "modal.massDeletion.witnessed", { count: safety.witnessedDeleteRemoteCount }));
  }
  // Each line names the side that was emptied; the other side gets
  // overwritten with that empty content.
  if (safety.emptiedLocalCount > 0) {
    parts.push(tf(locale, "modal.massDeletion.emptiedLocal", { count: safety.emptiedLocalCount }));
  }
  if (safety.emptiedRemoteCount > 0) {
    parts.push(tf(locale, "modal.massDeletion.emptiedRemote", { count: safety.emptiedRemoteCount }));
  }
  parts.push(t(locale, "modal.massDeletion.footer"));
  return parts.join("\n\n");
}
