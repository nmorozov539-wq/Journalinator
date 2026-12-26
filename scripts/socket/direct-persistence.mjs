/**
 * Narrow persistence for direct-mode shared writes.
 *
 * Direct-mode clients have no GM lock, so a failed write must never restore an older snapshot:
 * another player may have changed the same or an unrelated document between our read and our
 * failure. This module applies only the fields the caller names and reports exactly what landed.
 *
 * Ordering is part of the contract for note saves: every requested page write is attempted first.
 * A failure then leaves the layout untouched (the body is not durable, so geometry would only
 * describe a save that never happened). Only after all page writes land is the optional layout
 * patch attempted, with a bounded retry, because a lost card position is cheaper to repair from
 * current data than a whole-document rollback.
 *
 * There is deliberately no snapshot, no restore and no "undo" here. Callers that need a
 * multi-document transaction belong on the relay path, where one GM serializes the write.
 */

/**
 * Distinct failure reasons, so callers can report permission loss differently from a missing
 * document or an unexpected rejection. Foundry surfaces authorization failures as plain Errors,
 * so the message is all we have to classify them without changing shared document handling.
 */
export function directFailureReason(error) {
  if (!error) return "rejected";
  const message = String(error.message ?? error).toLowerCase();
  if (/not authorized|permission|forbidden|access denied|lacks permission/.test(message)) {
    return "forbidden";
  }
  if (/does not exist|not found|missing/.test(message)) return "missing";
  return "rejected";
}

/**
 * Apply one narrow direct write.
 *
 * @param {Object} options
 * @param {Array<[Object, Object]>} [options.pages] Page/changes tuples, in write order.
 * @param {Object|null} [options.layout] Layout document for an optional geometry patch.
 * @param {Object|null} [options.layoutChanges] Dotted-path layout changes.
 * @param {number} [options.layoutAttempts] Attempts for the layout patch (default 1).
 * @returns {Promise<{ok: boolean, applied: {pages: string[], layout: boolean},
 *   partial: boolean, failed: {target: "page"|"layout", reason: string}|null}>}
 */
export async function commitDirectWrite({
  pages = [], layout = null, layoutChanges = null, layoutAttempts = 1
} = {}) {
  const applied = { pages: [], layout: false };

  for (const [page, changes] of pages) {
    if (!page || !changes || !Object.keys(changes).length) continue;
    let result;
    try {
      result = await page.update(changes);
    } catch (error) {
      return failedWrite(applied, "page", directFailureReason(error));
    }
    // A resolved update without its document is an uncertain outcome, not a success. Callers
    // must keep the editor draft and retry rather than acknowledge text that may not be stored.
    if (result === null || result === false) {
      return failedWrite(applied, "page", "uncertain");
    }
    applied.pages.push(page.id ?? null);
  }

  if (!layout || !layoutChanges || !Object.keys(layoutChanges).length) {
    return { ok: true, applied, partial: false, failed: null };
  }

  const attempts = Number.isInteger(layoutAttempts) && layoutAttempts > 0 ? layoutAttempts : 1;
  let reason = "rejected";
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const result = await layout.update(layoutChanges);
      if (result === null || result === false) {
        reason = "uncertain";
        continue;
      }
      applied.layout = true;
      return { ok: true, applied, partial: false, failed: null };
    } catch (error) {
      reason = directFailureReason(error);
    }
  }
  return failedWrite(applied, "layout", reason);
}

function failedWrite(applied, target, reason) {
  return {
    ok: false,
    applied,
    // Partial means the caller must treat the write as half-durable and repair the rest from
    // current data. Nothing is ever reverted to make the failure look atomic.
    partial: applied.pages.length > 0 || applied.layout,
    failed: { target, reason }
  };
}
