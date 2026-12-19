/**
 * Socket adapter for the headless {@link NoteEditorSession}.
 *
 * The T4a socket module exposes two seams: `requestEditReply()` for commands with a
 * targeted reply and `requestWrite()` for fire-and-forget traffic. This module is the
 * only place that knows the wire command names, so the editor session and UI stay
 * transport-agnostic and tests can inject a fake transport directly.
 *
 * State replies for one requested note carry that note's body and revision together, so
 * reconciliation never mixes a newer socket revision with an older replicated body. Bulk
 * lease broadcasts remain body-free. An uncertain/malformed state reply resolves as a timeout.
 * No Foundry globals are read here; `notesStore` and both request functions are injected.
 */

import { normalizeClaimResolution as canonicalClaimResolution } from "./save-claims.mjs";
import { isDirectWriteMode } from "../store/write-mode.mjs";

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const CLAIM_RESOLUTION_TYPES = new Set([
  "noteSaveClaimResolved", "saveClaimResolved", "claimResolved"
]);
const CLAIM_RESOLUTION_ALIASES = new Map([
  ["restored", "restored"],
  ["restore", "restored"],
  ["dismissed", "dismissed"],
  ["discard", "dismissed"],
  ["savedAsNote", "savedAsNote"],
  ["saveAsNote", "savedAsNote"]
]);

/**
 * Canonical durable-resolution values accepted for a save claim. Legacy/UI aliases are mapped
 * to R's page schema (`restored` | `dismissed` | `savedAsNote`); unknown values fall back to
 * `dismissed` so an older caller can never make a claim look restored.
 */
export function normalizeClaimResolution(value) {
  const canonical = CLAIM_RESOLUTION_ALIASES.get(value) ?? value;
  return canonicalClaimResolution(canonical) || "dismissed";
}

/**
 * Normalizes the reply to a `resolveSaveClaim` request. The direct/relay handler is owned by
 * the recovery worker; until it exists an unsupported/timeout reply is a soft failure, never a
 * thrown error and never evidence that the claim is resolved.
 *
 * @param {*} reply
 * @param {string} claimId
 * @returns {{ok: boolean, type: string, reason?: string, soft: boolean, claimId?: string,
 *   resolvedAt?: number, reply?: *}}
 */
export function readClaimResolution(reply, claimId) {
  if (!isObject(reply)) {
    return { ok: false, type: "timeout", reason: "timeout", soft: true };
  }
  if (CLAIM_RESOLUTION_TYPES.has(reply.type)) {
    const matches = reply.claimId === undefined || reply.claimId === claimId;
    return {
      ok: matches && reply.resolved === false ? false : matches,
      type: reply.type,
      claimId: typeof reply.claimId === "string" ? reply.claimId : claimId,
      ...(Number.isFinite(reply.resolvedAt) ? { resolvedAt: reply.resolvedAt } : {}),
      ...(matches && reply.resolved === false ? { reason: reply.reason ?? "rejected" } : {}),
      soft: false,
      reply
    };
  }
  if (reply.type === "timeout") {
    return { ok: false, type: "timeout", reason: "timeout", soft: true };
  }
  // A handler may answer with a refreshed state that carries the resolved claim record.
  if (reply.claimId === claimId && Number.isFinite(reply.resolvedAt)) {
    return {
      ok: true, type: reply.type ?? "claimResolved", claimId,
      resolvedAt: reply.resolvedAt, soft: false, reply
    };
  }
  return {
    ok: false,
    type: typeof reply.type === "string" ? reply.type : "unsupported",
    reason: reply.reason ?? reply.messageType ?? "unsupported",
    soft: true,
    reply
  };
}

/**
 * Extracts one note's state entry from any accepted `noteEditState` shape.
 * Returns `null` for a timeout or a reply without this note.
 *
 * @param {Object} reply
 * @param {string} noteId
 */
export function readStateEntry(reply, noteId) {
  if (!isObject(reply) || reply.type === "timeout") return null;
  if (Array.isArray(reply.notes)) {
    return reply.notes.find(entry => entry?.noteId === noteId) ?? null;
  }
  if (isObject(reply.note)) return reply.note;
  if (isObject(reply.noteState)) return reply.noteState;
  if (reply.noteId === noteId
      || typeof reply.body === "string"
      || Number.isInteger(reply.revision)) {
    return reply;
  }
  return null;
}

/**
 * @param {Object} options
 * @param {{getNote: (noteId: string) => Object|null}} options.notesStore
 * @param {string} options.clientSessionId Per-tab draft/lease identity.
 * @param {(message: Object, options?: Object) => Promise<Object>} options.requestEditReply
 * @param {(message: Object) => *} options.requestWrite
 * @param {() => number} [options.now]
 * @returns {Object} NoteEditTransport
 */
export function createSocketTransport({
  notesStore,
  clientSessionId,
  requestEditReply,
  requestWrite,
  now = () => Date.now()
} = {}) {
  if (!notesStore || typeof notesStore.getNote !== "function") {
    throw new TypeError("createSocketTransport requires notesStore");
  }
  if (typeof requestEditReply !== "function") {
    throw new TypeError("createSocketTransport requires requestEditReply");
  }
  if (typeof requestWrite !== "function") {
    throw new TypeError("createSocketTransport requires requestWrite");
  }

  const sessionId = String(clientSessionId ?? "default");

  const state = async ({ noteId } = {}) => {
    let reply;
    try {
      reply = await requestEditReply({
        type: "requestNoteEditState",
        noteId
      });
    } catch {
      return { type: "timeout", noteId };
    }
    if (!isObject(reply) || reply.type === "timeout") return { type: "timeout", noteId };
    const entry = readStateEntry(reply, noteId);
    if (!isObject(entry)) return { type: "timeout", noteId };
    if (entry.noteId !== undefined && entry.noteId !== noteId) return { type: "timeout", noteId };
    const revision = Number.isInteger(entry.revision) ? entry.revision : null;
    if (revision === null) return { type: "timeout", noteId };

    // A single-note authoritative response carries body and revision from the same
    // snapshot. Only a legacy/bulk response without a body may use notesStore, and only
    // when the replicated page revision proves it is that exact snapshot; otherwise the
    // result stays uncertain instead of mixing a new revision with stale cached text.
    let body;
    if (Object.hasOwn(entry, "body")) {
      body = typeof entry.body === "string" ? entry.body : null;
    } else {
      let page = null;
      try {
        page = notesStore.getNote(noteId);
      } catch {
        page = null;
      }
      const system = page?.system ?? page ?? null;
      const pageRevision = Number.isInteger(system?.revision) ? system.revision : null;
      if (pageRevision !== revision) return { type: "timeout", noteId };
      body = typeof system?.body === "string" ? system.body : null;
    }
    return {
      type: "noteEditState",
      note: {
        noteId,
        revision,
        body,
        deleted: entry.deleted === true
      }
    };
  };

  return {
    begin({ noteId }) {
      return requestEditReply({
        type: "beginNoteEdit",
        noteId,
        clientSessionId: sessionId
      });
    },

    heartbeat({ noteId, lease }) {
      return requestEditReply({
        type: "noteEditHeartbeat",
        noteId,
        lease
      });
    },

    preview({ noteId, lease, sequence, body }) {
      // Ephemeral and intentionally not awaited. A failed preview must never break typing;
      // the lease heartbeat remains the authority for liveness.
      try {
        Promise.resolve(requestWrite({
          type: "previewNoteBody",
          noteId,
          lease,
          sequence,
          body
        })).catch(() => {});
      } catch {
        // The session treats an unavailable preview as uncertainty on the next save.
      }
    },

    save({ noteId, lease, sequence, baseRevision, baseBody, body, geometry, eventIds, template }) {
      return requestEditReply({
        type: "saveNoteBody",
        noteId,
        lease,
        sequence,
        baseRevision,
        ...(isDirectWriteMode() && typeof baseBody === "string" ? { baseBody } : {}),
        body,
        geometry,
        eventIds,
        template
      });
    },

    appearance({ noteId, lease, layout, skin }) {
      return requestEditReply({
        type: "saveNoteAppearance",
        noteId,
        lease,
        layout,
        skin
      });
    },

    end({ noteId, lease, sequence, body, baseRevision, baseBody, geometry, eventIds, template }) {
      const message = {
        type: "endNoteEdit",
        noteId,
        lease,
        sequence,
        baseRevision,
        geometry,
        eventIds,
        template
      };
      // `body: undefined` means "release without a new write"; JSON socket payloads
      // drop the key, matching the GM handler's `message.body !== undefined` check.
      if (body !== undefined) message.body = body;
      if (body !== undefined && isDirectWriteMode() && typeof baseBody === "string") {
        message.baseBody = baseBody;
      }
      return requestEditReply(message);
    },

    state,

    /**
     * Marks one shared save claim resolved (dismissed/restored/saved-as-note) so it is not
     * offered again after reload. A missing or unsupported handler is a soft failure: the
     * caller keeps the local claim visible rather than pretending the page changed.
     */
    resolveClaim({ noteId, claimId, resolution } = {}) {
      if (typeof noteId !== "string" || !noteId
          || typeof claimId !== "string" || !claimId) {
        return Promise.resolve({
          ok: false, type: "invalid", reason: "invalid", soft: true
        });
      }
      let reply;
      try {
        reply = requestEditReply({
          type: "resolveSaveClaim",
          noteId,
          claimId,
          resolution: normalizeClaimResolution(resolution)
        });
      } catch {
        return Promise.resolve({ ok: false, type: "timeout", reason: "timeout", soft: true });
      }
      return Promise.resolve(reply).then(
        value => readClaimResolution(value, claimId),
        () => ({ ok: false, type: "timeout", reason: "timeout", soft: true })
      );
    },

    now: () => now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: id => globalThis.clearTimeout(id)
  };
}
