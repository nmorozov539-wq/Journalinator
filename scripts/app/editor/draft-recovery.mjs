/**
 * Interactive draft-recovery flow for the shared note editor.
 *
 * Recovery is resolved before a lease is acquired. This module owns the comparison loop:
 * show the recovery dialog, re-read authoritative state after the author chooses, and keep
 * the local draft when another client changed the note underneath the comparison.
 *
 * Shared direct-mode save claims are handled in the same flow. After local draft text is
 * resolved (or when the caller explicitly asks for claims with no draft) the current saved
 * text and every recoverable claim are shown with author/time. Restoring one is an explicit
 * choice; a competing edit refreshes the comparison instead of overwriting unseen text.
 * It is headless except for the dialog factories; the editor supplies host, clock and errors.
 */

import { classifyDraft, draftTimestamp, openRecoveryDialog } from "../../editor/recovery.mjs";
import { readRecoverySnapshot, recoverSaveClaims } from "./claim-recovery.mjs";

function resultWith({ proceed = true, note = null, exists = true, body = null, reason, ...rest }) {
  return {
    proceed,
    ...(note ? { note } : {}),
    ...(exists !== undefined ? { exists } : {}),
    ...(typeof body === "string" ? { body } : {}),
    ...(reason ? { reason } : {}),
    ...rest
  };
}

/**
 * @param {Object} options
 * @param {Object|null} options.draft DraftStore record (may include bounded `history`).
 * @param {Object} options.note Normalized note.
 * @param {boolean} options.exists False when the stored note is deleted/missing.
 * @param {Object} options.drafts DraftStore.
 * @param {string} options.sessionId Per-tab draft id.
 * @param {string} options.noteId
 * @param {Object} options.transport NoteEditTransport.
 * @param {Function} options.t
 * @param {() => number} options.now
 * @param {HTMLElement} options.host Dialog host.
 * @param {(dialog: Object|null) => void} [options.onDialog] Tracks the live dialog handle.
 * @param {Array|Object} [options.claims] Claims from a begin reply/caller (optional).
 * @param {Function} [options.createNote] Creates a separate note from claim text.
 * @param {Function} [options.requestEditReply] Socket seam for save-as-new-note.
 * @param {Function} [options.resolveAuthor] Maps `authorId` to a display name.
 * @param {Set<string>} [options.dismissedClaims] Claim ids ignored for this open.
 * @param {Object} [options.resolutions] ClaimResolutionStore for durable resolved/dismissed state.
 * @param {boolean} [options.includeClaims] Set false to ignore shared claims.
 * @returns {Promise<{proceed: boolean, note?: Object, exists?: boolean, body?: string, reason?: string}>}
 */
export async function recoverDraft({
  draft,
  note,
  exists,
  drafts,
  sessionId,
  noteId,
  transport,
  t,
  now,
  host,
  onDialog = null,
  claims: claimsOption = undefined,
  createNote = null,
  requestEditReply = null,
  resolveAuthor = null,
  dismissedClaims = new Set(),
  resolutions = null,
  includeClaims = true
}) {
  let activeDraft = draft && typeof draft.body === "string" ? draft : null;
  let state = classifyDraft({ draft: activeDraft, note, exists });
  let latestNote = note;
  let latestExists = exists;
  let recoveredBody = null;

  if (state.kind === "identical") {
    drafts.remove(noteId, sessionId);
    activeDraft = null;
    state = classifyDraft({ draft: null, note, exists });
  }

  if (state.kind !== "none") {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const dialog = openRecoveryDialog({
        state,
        t,
        host,
        formatTime: at => draftTimestamp(at, { now: now() })
      });
      onDialog?.(dialog);
      const outcome = await dialog.promise;
      onDialog?.(null);

      if (outcome.action === "defer") {
        return resultWith({ proceed: false, reason: "recoveryDeferred" });
      }
      if (outcome.action === "discard") {
        drafts.remove(noteId, sessionId);
        activeDraft = null;
        recoveredBody = null;
        break;
      }
      if (outcome.action !== "recover") continue;

      // A history pane can pick an older local body. It becomes the draft under review;
      // the version we just selected is no longer offered as an "earlier" copy.
      if (typeof outcome.body === "string" && activeDraft && outcome.body !== activeDraft.body) {
        activeDraft = {
          ...activeDraft,
          body: outcome.body,
          history: Array.isArray(activeDraft.history)
            ? activeDraft.history.filter(entry => entry.body !== outcome.body)
            : []
        };
        state = { ...state, draft: activeDraft };
      }

      const latest = await readRecoverySnapshot({
        transport,
        noteId,
        note: latestNote,
        exists: latestExists,
        claims: claimsOption
      });
      if (!latest || latest.verified !== true) {
        // Offline/unverifiable: the author explicitly chose their local draft. The session
        // will keep it dirty and report the actual save state.
        recoveredBody = activeDraft?.body ?? null;
        break;
      }
      latestNote = latest.note;
      latestExists = latest.exists;

      const recheck = classifyDraft({
        draft: activeDraft,
        note: latest.note,
        exists: latest.exists
      });
      if (recheck.kind === "missing") {
        state = recheck;
        activeDraft = activeDraft ? { ...activeDraft } : null;
        continue;
      }
      if (recheck.kind === "identical") {
        drafts.remove(noteId, sessionId);
        activeDraft = null;
        recoveredBody = null;
        break;
      }

      const shownBody = state.note?.body ?? "";
      const shownRevision = state.note?.revision ?? 0;
      const latestBody = recheck.note?.body ?? "";
      const latestRevision = recheck.note?.revision ?? 0;
      if (latestBody !== shownBody
          || (latestRevision !== shownRevision && latestBody !== activeDraft.body)) {
        // Another client changed the note after the comparison was drawn. Refresh rather
        // than silently replacing text the author has not seen.
        state = { ...recheck, draft: activeDraft };
        continue;
      }

      recoveredBody = activeDraft.body;
      break;
    }

    if (state.kind !== "none" && activeDraft && recoveredBody === null) {
      // Six refreshes without a stable comparison, or an unresolved missing-note loop.
      return resultWith({ proceed: false, reason: "recoveryLoop" });
    }
  }

  let shared = null;
  if (includeClaims) {
    shared = await recoverSaveClaims({
      noteId,
      note: latestNote,
      exists: latestExists,
      transport,
      claims: claimsOption,
      t,
      now,
      host,
      onDialog,
      createNote,
      requestEditReply,
      resolveAuthor,
      dismissed: dismissedClaims,
      resolutions
    });
    if (!shared.proceed) {
      return resultWith({ proceed: false, reason: shared.reason ?? "recoveryLoop" });
    }
    if (typeof shared.body === "string") {
      // The author first resolved a local draft and then chose a shared claim. Keep the local
      // body as a retired, unresolved recovery copy instead of letting the next autosave of the
      // claim silently delete it.
      if (activeDraft?.body && activeDraft.body !== shared.body) {
        try {
          drafts.save(noteId, sessionId, {
            body: activeDraft.body,
            baseRevision: activeDraft.baseRevision ?? 0,
            acknowledgedBody: shared.body,
            acknowledgedRevision: Number.isInteger(shared.note?.revision)
              ? shared.note.revision : activeDraft.acknowledgedRevision ?? null,
            at: now(),
            unresolved: true,
            retired: true,
            ...(activeDraft.layout ? { layout: activeDraft.layout } : {})
          });
        } catch {
          // The claim restore still proceeds; the author can copy the claim again later.
        }
      }
      return resultWith({
        proceed: true,
        note: shared.note ?? latestNote,
        exists: true,
        body: shared.body,
        claim: shared.claim
      });
    }
    if (shared.note) latestNote = shared.note;
    if (shared.exists !== undefined) latestExists = shared.exists;
  }

  if (typeof recoveredBody === "string") {
    return resultWith({
      proceed: true,
      note: latestNote,
      exists: latestExists,
      body: recoveredBody
    });
  }
  return resultWith({ proceed: true, note: latestNote, exists: latestExists });
}
