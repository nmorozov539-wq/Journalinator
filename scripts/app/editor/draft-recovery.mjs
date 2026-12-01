/**
 * Interactive draft-recovery flow for the shared note editor.
 *
 * Recovery is resolved before a lease is acquired. This module owns the comparison loop:
 * show the recovery dialog, re-read authoritative state after the author chooses, and keep
 * the local draft when another client changed the note underneath the comparison. It is
 * headless except for the dialog factory; the editor supplies its host, clock and errors.
 */

import { classifyDraft, draftTimestamp, openRecoveryDialog } from "../../editor/recovery.mjs";
import { readStateEntry } from "../../editor/socket-transport.mjs";

/** Read the authoritative body/revision for one note through the editor transport. */
export async function readLatestNote({ transport, noteId }) {
  const reply = await transport.state({ noteId });
  const entry = readStateEntry(reply, noteId);
  if (!entry) return null;
  if (entry.deleted === true) {
    return {
      exists: false,
      note: {
        noteId,
        revision: Number.isInteger(entry.revision) ? entry.revision : 0,
        body: "",
        deleted: true
      }
    };
  }
  if (typeof entry.body !== "string") return null;
  return {
    exists: true,
    note: {
      noteId,
      revision: Number.isInteger(entry.revision) ? entry.revision : 0,
      body: entry.body,
      layout: entry.layout,
      skin: entry.skin,
      template: entry.template ?? null,
      deleted: false
    }
  };
}

/**
 * @param {Object} options
 * @param {Object} options.draft DraftStore record.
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
  onDialog = null
}) {
  let state = classifyDraft({ draft, note, exists });
  if (state.kind === "none") return { proceed: true, note };
  if (state.kind === "identical") {
    drafts.remove(noteId, sessionId);
    return { proceed: true, note };
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const dialog = openRecoveryDialog({
      state,
      t,
      host,
      formatTime: at => draftTimestamp(at, { now: now() })
    });
    onDialog?.(dialog);
    const { action } = await dialog.promise;
    onDialog?.(null);

    if (action === "defer") {
      return { proceed: false, reason: "recoveryDeferred" };
    }
    if (action === "discard") {
      drafts.remove(noteId, sessionId);
      return { proceed: true, note: state.note ?? note, exists: state.kind !== "missing" };
    }
    if (action !== "recover") continue;

    let latest = null;
    try {
      latest = await readLatestNote({ transport, noteId });
    } catch {
      latest = null;
    }
    if (!latest) {
      // Offline/unverifiable: the author explicitly chose their local draft. The session
      // will keep it dirty and report the actual save state.
      return { proceed: true, body: draft.body, note, exists };
    }

    const recheck = classifyDraft({
      draft,
      note: latest.note,
      exists: latest.exists
    });
    if (recheck.kind === "missing") {
      state = recheck;
      continue;
    }
    if (recheck.kind === "identical") {
      drafts.remove(noteId, sessionId);
      return { proceed: true, note: latest.note, exists: true };
    }

    const shownBody = state.note?.body ?? "";
    const shownRevision = state.note?.revision ?? 0;
    const latestBody = recheck.note?.body ?? "";
    const latestRevision = recheck.note?.revision ?? 0;
    if (latestBody !== shownBody || (latestRevision !== shownRevision && latestBody !== draft.body)) {
      // Another client changed the note after the comparison was drawn. Refresh rather
      // than silently replacing text the author has not seen.
      state = recheck;
      continue;
    }

    return {
      proceed: true,
      body: draft.body,
      note: latest.note ?? note,
      exists: true
    };
  }

  return { proceed: false, reason: "recoveryLoop" };
}
