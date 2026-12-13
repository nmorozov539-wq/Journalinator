/**
 * Interactive recovery for shared direct-mode save claims.
 *
 * The direct editor keeps a losing author's Markdown in `system.saveClaims`. This module
 * presents those versions next to the current saved text and lets the author copy, save one
 * as a separate note, or deliberately restore one after re-reading the current version.
 *
 * Safety rules:
 * - A restore is never applied by this module. It returns the chosen body to the caller,
 *   which only opens/updates the editor after the author asked for it.
 * - Before returning a restore, authoritative state is re-read. If another edit arrived
 *   while the dialog was open, both sides are shown again and the author must choose again.
 * - Without verifiable state the restore control is disabled; copy/save-as-note remain.
 * - Private/hidden pages are not in `notesStore`, so they never expose claims here.
 */

import { normalizeSaveClaims } from "../../editor/save-claims.mjs";
import {
  copyToClipboard, draftTimestamp, openClaimsRecoveryDialog
} from "../../editor/recovery.mjs";
import { readStateEntry } from "../../editor/socket-transport.mjs";
import { notesStore } from "../../store/notes-store.mjs";

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractClaims(reply, noteId) {
  if (!isObject(reply)) return null;
  if (reply.saveClaims !== undefined) return reply.saveClaims;
  const entry = readStateEntry(reply, noteId);
  if (isObject(entry) && entry.saveClaims !== undefined) return entry.saveClaims;
  if (isObject(reply.note) && reply.note.saveClaims !== undefined) return reply.note.saveClaims;
  if (isObject(reply.noteState) && reply.noteState.saveClaims !== undefined) {
    return reply.noteState.saveClaims;
  }
  return null;
}

/** Replicated page claims, used when the transport adapter does not forward them yet. */
export function readClaimsFromStore(noteId) {
  if (typeof noteId !== "string" || !noteId) return null;
  try {
    const page = notesStore.getNote(noteId);
    const claims = page?.system?.saveClaims;
    return claims ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads the newest authoritative note plus its raw claims. Returns null when neither the
 * transport nor the caller supplied a usable snapshot.
 *
 * @param {Object} options
 * @param {Object} [options.transport]
 * @param {string} options.noteId
 * @param {Object|null} [options.note] Fallback note when the transport is uncertain.
 * @param {boolean} [options.exists] Fallback existence.
 * @param {Array|Object|null} [options.claims] Fallback claims.
 * @returns {Promise<{note: Object|null, exists: boolean, claims: *, verified: boolean}|null>}
 */
export async function readRecoverySnapshot({
  transport,
  noteId,
  note = null,
  exists = true,
  claims = undefined
} = {}) {
  if (transport && typeof transport.state === "function") {
    let reply;
    try {
      reply = await transport.state({ noteId });
    } catch {
      reply = null;
    }
    const entry = readStateEntry(reply, noteId);
    if (isObject(entry)
        && (typeof entry.body === "string" || entry.deleted === true)) {
      return {
        note: {
          noteId,
          revision: Number.isInteger(entry.revision) ? entry.revision : 0,
          body: typeof entry.body === "string" ? entry.body : "",
          layout: entry.layout,
          skin: entry.skin,
          template: entry.template ?? null,
          deleted: entry.deleted === true
        },
        exists: entry.deleted !== true,
        claims: extractClaims(reply, noteId) ?? claims ?? readClaimsFromStore(noteId),
        verified: true
      };
    }
  }

  if (isObject(note)) {
    return {
      note: {
        noteId,
        revision: Number.isInteger(note.revision) ? note.revision : 0,
        body: typeof note.body === "string" ? note.body : "",
        layout: note.layout,
        skin: note.skin,
        template: note.template ?? null,
        deleted: note.deleted === true
      },
      exists: exists !== false && note.deleted !== true,
      claims: claims ?? readClaimsFromStore(noteId),
      verified: false
    };
  }
  if (claims !== undefined) {
    return {
      note: null,
      exists: exists !== false,
      claims,
      verified: false
    };
  }
  return null;
}

/**
 * Creates a separate shared note from claim text. The injected callback wins; otherwise the
 * ordinary `createNote` command is used without changing the claim's Markdown.
 */
export async function saveClaimAsNewNote({
  body,
  createNote = null,
  requestEditReply = null,
  clientSessionId = undefined,
  x = 0,
  y = 0
} = {}) {
  const text = typeof body === "string" ? body : "";
  if (!text) return { ok: false, reason: "empty" };
  if (typeof createNote === "function") {
    try {
      const result = await createNote({ body: text });
      return result && typeof result === "object" ? result : { ok: !!result };
    } catch {
      return { ok: false, reason: "createFailed" };
    }
  }

  let send = requestEditReply;
  if (typeof send !== "function") {
    try {
      const socket = await import("../../socket.mjs");
      send = socket.requestEditReply;
    } catch {
      send = null;
    }
  }
  if (typeof send !== "function") return { ok: false, reason: "transport" };

  let seed;
  try {
    const templates = await import("../../templates.mjs");
    seed = templates.createNoteFromTemplate("blank");
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  let reply;
  try {
    reply = await send({
      type: "createNote",
      body: text,
      layout: seed.layout,
      skin: seed.skin,
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      requestEdit: false,
      ...(typeof clientSessionId === "string" && clientSessionId
        ? { clientSessionId }
        : {})
    });
  } catch {
    return { ok: false, reason: "transport" };
  }
  if (!reply || reply.type !== "noteCreated" || typeof reply.noteId !== "string") {
    return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected", reply };
  }
  return { ok: true, noteId: reply.noteId, reply };
}

/**
 * Runs the shared-claim recovery loop.
 *
 * @param {Object} options
 * @param {string} options.noteId
 * @param {Object} [options.note] Fallback note.
 * @param {boolean} [options.exists]
 * @param {Object} [options.transport] NoteEditTransport (must implement `state`).
 * @param {Array|Object} [options.claims] Claims supplied by a caller/begin reply.
 * @param {Object} [options.snapshot] Already-read snapshot.
 * @param {Function} options.t
 * @param {() => number} options.now
 * @param {HTMLElement} [options.host]
 * @param {(dialog: Object|null) => void} [options.onDialog]
 * @param {Function} [options.createNote]
 * @param {Function} [options.requestEditReply]
 * @param {Function} [options.resolveAuthor]
 * @param {string} [options.clientSessionId]
 * @param {Set<string>} [options.dismissed] Claim ids ignored for this open.
 * @param {number} [options.maxAttempts]
 */
export async function recoverSaveClaims({
  noteId,
  note = null,
  exists = true,
  transport = null,
  claims = undefined,
  snapshot = undefined,
  t,
  now = () => Date.now(),
  host,
  onDialog = null,
  createNote = null,
  requestEditReply = null,
  resolveAuthor = null,
  clientSessionId = undefined,
  dismissed = new Set(),
  maxAttempts = 6
} = {}) {
  let current = snapshot !== undefined
    ? snapshot
    : await readRecoverySnapshot({ transport, noteId, note, exists, claims });
  let changed = false;

  const saveAsNote = args => saveClaimAsNewNote({
    ...args,
    createNote,
    requestEditReply,
    clientSessionId
  });

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const currentBody = current?.note && typeof current.note.body === "string"
      ? current.note.body
      : (typeof note?.body === "string" ? note.body : null);
    const visible = normalizeSaveClaims(current?.claims ?? claims, {
      currentBody,
      now: now()
    }).filter(claim => !dismissed.has(claim.id));

    if (!visible.length) {
      return {
        proceed: true,
        note: current?.note ?? note,
        exists: current?.exists ?? exists,
        claims: []
      };
    }

    const canRestore = current?.verified === true && current?.exists !== false;
    const dialog = openClaimsRecoveryDialog({
      state: {
        currentBody: currentBody ?? "",
        note: current?.note ?? note,
        exists: current?.exists ?? exists,
        claims: visible,
        changed,
        canRestore
      },
      t,
      host,
      copy: copyToClipboard,
      formatTime: at => draftTimestamp(at, { now: now() }),
      resolveAuthor,
      saveAsNote
    });
    onDialog?.(dialog);
    const result = await dialog.promise;
    onDialog?.(null);

    if (result.action === "defer") {
      return {
        proceed: true,
        deferred: true,
        note: current?.note ?? note,
        exists: current?.exists ?? exists,
        claims: visible
      };
    }
    if (result.action === "discard") {
      if (typeof result.claimId === "string") dismissed.add(result.claimId);
      continue;
    }
    if (result.action !== "restore") continue;

    const claim = visible.find(entry => entry.id === result.claimId)
      ?? visible.find(entry => entry.body === result.body);
    if (!claim) continue;

    const fresh = await readRecoverySnapshot({ transport, noteId, note, exists, claims });
    if (!fresh || fresh.verified !== true) {
      // Never overwrite text we cannot compare with the current server version.
      return { proceed: false, reason: "offline" };
    }

    const displayedBody = currentBody ?? "";
    if (fresh.note?.deleted === true) {
      current = fresh;
      changed = true;
      continue;
    }
    if (fresh.note?.body !== displayedBody) {
      // Another edit arrived during recovery. Preserve both sides: refresh the comparison
      // and require a second explicit restore instead of replacing unseen text.
      current = fresh;
      changed = true;
      continue;
    }

    // A delayed claim from the same base can arrive after the dialog was drawn. It is not an
    // edit to the visible body, but it is still recoverable: refresh once so the author sees
    // every surviving text before choosing.
    const freshClaims = normalizeSaveClaims(fresh.claims, {
      currentBody: fresh.note?.body ?? null,
      now: now()
    });
    const shownBodies = new Set(normalizeSaveClaims(current?.claims ?? claims, {
      currentBody: currentBody,
      now: now()
    }).filter(entry => !dismissed.has(entry.id)).map(entry => entry.body));
    if (freshClaims.some(entry => !dismissed.has(entry.id) && !shownBodies.has(entry.body))) {
      current = fresh;
      changed = true;
      continue;
    }

    return {
      proceed: true,
      body: claim.body,
      note: fresh.note,
      exists: true,
      claim,
      claims: freshClaims
    };
  }

  return { proceed: false, reason: "recoveryLoop" };
}
