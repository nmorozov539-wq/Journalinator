/**
 * Direct-mode Markdown editor transport.
 *
 * There is no shared lease authority in direct mode, so two clients may edit the same note at
 * once. Data integrity comes from three layers instead of a GM lock:
 *
 * 1. The ordinary revision check rejects a save whose base revision is already stale.
 * 2. The body and a per-session `saveClaims` record are written in the same page update. Claims
 *    use unique client-session keys, so Foundry merges both competing saves even though the body
 *    field itself is last-write-wins. The losing author's exact text remains on the page for
 *    recovery instead of disappearing.
 * 3. A short post-write settle re-reads the replicated body. If another writer replaced it, the
 *    save is reported as a conflict and the editor keeps its local draft.
 *
 * The existing NoteEditorSession still owns drafts, heartbeat timing and the conflict UI. This
 * module only implements its transport interface against Foundry documents.
 */

import {
  CHANNEL, MAX_NOTE_BODY_LENGTH, cleanGeometry, cleanNoteSkin, commitSharedGraph, deepClone,
  geometryPatchChanges, layoutPage, notePageIn, sessionIdOf, sharedWorldWritable
} from "./core.mjs";
import { noteSchemaProblem } from "../store/schema-guard.mjs";
import { isLayout } from "../layouts/registry.mjs";
import { noteBodyHash } from "../edit-session.mjs";
import { templateMetaForBody } from "../editor/session.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";

const LEASE_MS = 30_000;
const CLAIM_MAX = 20;
const CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EVENT_IDS = 32;
const SAFE_CLAIM_KEY = /^[A-Za-z0-9_-]{1,100}$/;

let epoch = `direct-${randomToken()}`;
let settleMs = 600;
const leases = new Map();

function randomToken() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function leaseKey(noteId, clientSessionId) {
  return `${noteId}\u0000${clientSessionId}`;
}

function reply(requestId, senderUserId) {
  return {
    requestId,
    forUserId: senderUserId
  };
}

function denied(requestId, senderUserId, noteId, reason, extra = {}) {
  return { type: "noteEditDenied", ...reply(requestId, senderUserId), noteId, reason, ...extra };
}

function rejected(requestId, senderUserId, noteId, reason, revision = 0, extra = {}) {
  return {
    type: "noteSaveRejected", ...reply(requestId, senderUserId), noteId, reason,
    revision: Number.isInteger(revision) ? revision : 0, ...extra
  };
}

function cleanEventIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_EVENT_IDS) return null;
  const ids = [];
  for (const id of value) {
    if (typeof id !== "string" || !id || id.length > 100) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function timerDelay(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
}

function currentLease(message, noteId, senderUserId) {
  const lease = message?.lease;
  if (!lease || typeof lease !== "object") return null;
  if (lease.noteId !== noteId || lease.userId !== senderUserId) return null;
  const session = sessionIdOf(lease.clientSessionId);
  if (!session) return null;
  const entry = leases.get(leaseKey(noteId, session));
  if (!entry || entry.token !== lease.leaseToken) return null;
  return { entry, session, lease };
}

function livePage(shared, noteId) {
  const page = notePageIn(shared, noteId);
  if (!page) return { page: null, problem: "missing" };
  if (noteSchemaProblem(page)) return { page, problem: "incompatible" };
  if (page.system.deleted) return { page, problem: "trashed" };
  return { page, problem: null };
}

function safeClaimKey(session) {
  if (SAFE_CLAIM_KEY.test(session)) return session;
  return `s-${noteBodyHash(session)}`;
}

function claimChanges(page, session, claim, now) {
  const current = page.system?.saveClaims && typeof page.system.saveClaims === "object"
    && !Array.isArray(page.system.saveClaims) ? page.system.saveClaims : {};
  const key = safeClaimKey(session);
  const changes = { [`system.saveClaims.${key}`]: claim };
  const entries = Object.entries(current)
    .filter(([id, value]) => SAFE_CLAIM_KEY.test(id) && value && typeof value === "object")
    .sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0));
  const keep = new Set([key]);
  for (const [id, value] of entries) {
    if (keep.size >= CLAIM_MAX) break;
    if (now - (Number(value.at) || 0) > CLAIM_TTL_MS) continue;
    keep.add(id);
  }
  for (const id of Object.keys(current)) {
    if (!SAFE_CLAIM_KEY.test(id) || keep.has(id)) continue;
    changes[`system.saveClaims.-=${id}`] = null;
  }
  return changes;
}

export function handleDirectBegin(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  const { page, problem } = livePage(shared, noteId);
  if (problem) return denied(requestId, senderUserId, noteId, problem);
  const session = sessionIdOf(message.clientSessionId) ?? requestId;
  const key = leaseKey(noteId, session);
  let entry = leases.get(key);
  if (!entry) {
    entry = { token: randomToken(), at: Date.now() };
    leases.set(key, entry);
  } else {
    entry.at = Date.now();
  }
  const lastSave = page.system.lastSave ? deepClone(page.system.lastSave) : null;
  return {
    type: "noteEditGranted",
    ...reply(requestId, senderUserId),
    noteId,
    lease: {
      canvasId: "shared",
      noteId,
      userId: senderUserId,
      clientSessionId: session,
      leaseToken: entry.token,
      gmEpoch: epoch
    },
    revision: page.system.revision ?? 0,
    body: page.system.body,
    layout: page.system.layout,
    skin: page.system.skin,
    template: normalizeTemplateMeta(page.system.template),
    deleted: false,
    lastSave,
    lastSequence: Number.isInteger(lastSave?.sequence) ? lastSave.sequence : 0,
    expiresAt: entry.at + LEASE_MS
  };
}

export function handleDirectHeartbeat(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  const active = currentLease(message, noteId, senderUserId);
  if (!active) {
    return {
      type: "noteEditHeartbeatRejected",
      ...reply(requestId, senderUserId), noteId,
      leaseToken: typeof message.lease?.leaseToken === "string" ? message.lease.leaseToken : null,
      reason: "leaseLost", revision: 0
    };
  }
  const { page, problem } = livePage(shared, noteId);
  if (problem) {
    leases.delete(leaseKey(noteId, active.session));
    return {
      type: "noteEditHeartbeatRejected",
      ...reply(requestId, senderUserId), noteId,
      leaseToken: message.lease.leaseToken,
      reason: problem === "missing" || problem === "trashed" ? "ended" : problem,
      revision: page?.system?.revision ?? 0
    };
  }
  active.entry.at = Date.now();
  return {
    type: "noteEditHeartbeatAck",
    ...reply(requestId, senderUserId), noteId,
    leaseToken: message.lease.leaseToken,
    gmEpoch: epoch,
    revision: page.system.revision ?? 0,
    expiresAt: active.entry.at + LEASE_MS
  };
}

export function handleDirectPreview(shared, message, senderUserId) {
  const noteId = message.noteId;
  const active = currentLease(message, noteId, senderUserId);
  if (!active) return null;
  if (!Number.isInteger(message.sequence) || message.sequence < 0) return null;
  if (typeof message.body !== "string" || message.body.length > MAX_NOTE_BODY_LENGTH) return null;
  const { problem } = livePage(shared, noteId);
  if (problem) return null;
  const user = globalThis.game?.users?.get?.(senderUserId);
  const recipients = [...(globalThis.game?.users ?? [])]
    .filter(candidate => candidate?.id && candidate.id !== senderUserId)
    .map(candidate => candidate.id);
  if (recipients.length) {
    globalThis.game?.socket?.emit?.(CHANNEL, {
      type: "directNotePreview",
      noteId,
      leaseToken: message.lease.leaseToken,
      gmEpoch: epoch,
      userId: senderUserId,
      clientSessionId: active.session,
      userName: user?.name ?? "",
      userColor: user?.color ?? "",
      sequence: message.sequence,
      body: message.body,
      at: Date.now()
    }, { recipients });
  }
  return null;
}

export async function handleDirectSave(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  const active = currentLease(message, noteId, senderUserId);
  if (!active) return rejected(requestId, senderUserId, noteId, "leaseLost");
  const { page, problem } = livePage(shared, noteId);
  if (problem) return rejected(requestId, senderUserId, noteId, problem, page?.system?.revision ?? 0);
  if (!sharedWorldWritable(shared)) {
    return rejected(requestId, senderUserId, noteId, "incompatible", page.system.revision ?? 0);
  }
  const sequence = message.sequence;
  const baseRevision = message.baseRevision;
  const body = message.body;
  if (!Number.isInteger(sequence) || sequence < 0
      || !Number.isInteger(baseRevision) || baseRevision < 0
      || typeof body !== "string") {
    return rejected(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  if (body.length > MAX_NOTE_BODY_LENGTH) {
    return rejected(requestId, senderUserId, noteId, "tooLarge", page.system.revision ?? 0);
  }
  const eventIds = cleanEventIds(message.eventIds);
  if (eventIds === null) {
    return rejected(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  const geometry = cleanGeometry(message.geometry);
  if (geometry === null) {
    return rejected(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  const layout = geometry ? layoutPage(shared) : null;
  if (geometry && (!layout || !layout.system.cards?.[noteId])) {
    return rejected(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }

  const currentRevision = page.system.revision ?? 0;
  const previousBody = page.system.body ?? "";
  const bodyHash = noteBodyHash(body);
  const last = page.system.lastSave ?? null;
  if (body === previousBody) {
    return {
      type: "noteSaveAck", ...reply(requestId, senderUserId), noteId,
      leaseToken: message.lease.leaseToken, gmEpoch: epoch,
      revision: currentRevision, sequence, bodyHash, acceptedAt: Date.now(),
      ...(last ? { receipt: deepClone(last) } : {})
    };
  }
  if (baseRevision !== currentRevision) {
    // Preserve the losing author's exact text even though this save cannot become the visible
    // body. The claim is a narrow path update, so it does not disturb the newer body/revision.
    const staleClaim = {
      requestId,
      clientSessionId: active.session,
      baseRevision,
      revision: currentRevision,
      bodyHash,
      body,
      authorId: senderUserId,
      at: Date.now()
    };
    await page.update(claimChanges(page, active.session, staleClaim, staleClaim.at))
      .catch(error => console.error("Journalinator: stale body claim failed", error));
    return rejected(requestId, senderUserId, noteId, "staleRevision", currentRevision,
      last ? { receipt: deepClone(last) } : {});
  }

  const nextTemplate = templateMetaForBody(body, normalizeTemplateMeta(page.system.template), {
    selectedLayout: page.system.layout === "profile" ? "profile" : "plain"
  });
  const revision = currentRevision + 1;
  const acceptedAt = Date.now();
  const saveIdentity = {
    requestId,
    clientSessionId: active.session,
    sequence,
    revision,
    bodyHash,
    at: acceptedAt,
    eventIds
  };
  const claim = {
    requestId,
    clientSessionId: active.session,
    baseRevision,
    revision,
    bodyHash,
    body,
    authorId: senderUserId,
    at: acceptedAt
  };
  const pageChanges = {
    "system.body": body,
    "system.revision": revision,
    "system.updatedAt": acceptedAt,
    "system.template": nextTemplate,
    "system.lastSave": saveIdentity,
    ...claimChanges(page, active.session, claim, acceptedAt)
  };
  const applied = await commitSharedGraph({
    label: "direct note body save",
    layout: geometry ? layout : null,
    layoutChanges: geometry ? geometryPatchChanges(noteId, geometry) : null,
    pageWrites: [[page, pageChanges]],
    pages: [page]
  });
  if (!applied.ok) {
    return rejected(requestId, senderUserId, noteId, "invalid", page.system.revision ?? currentRevision);
  }

  globalThis.Hooks?.callAll?.("journalinatorNoteSaved", {
    noteId,
    page,
    previousBody,
    body,
    previousRevision: currentRevision,
    revision,
    authorId: senderUserId,
    saveIdentity
  });

  // Let the server's broadcast and any competing write arrive. A different body means another
  // author won the last-write-wins race; the local draft still has this author's text and the
  // claim above keeps it on the shared page for recovery.
  if (settleMs > 0) await timerDelay(settleMs);
  const after = notePageIn(shared, noteId);
  if (!after) return rejected(requestId, senderUserId, noteId, "missing", revision);
  if (after.system.deleted) return rejected(requestId, senderUserId, noteId, "trashed",
    after.system.revision ?? revision);
  if (after.system.body !== body && (after.system.revision ?? 0) >= revision) {
    return rejected(requestId, senderUserId, noteId, "staleRevision",
      after.system.revision ?? revision);
  }

  return {
    type: "noteSaveAck", ...reply(requestId, senderUserId), noteId,
    leaseToken: message.lease.leaseToken, gmEpoch: epoch,
    revision, sequence, bodyHash, acceptedAt,
    receipt: saveIdentity
  };
}

export async function handleDirectAppearance(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  const active = currentLease(message, noteId, senderUserId);
  if (!active) {
    return { type: "noteAppearanceRejected", ...reply(requestId, senderUserId), noteId, reason: "leaseLost" };
  }
  const { page, problem } = livePage(shared, noteId);
  if (problem) {
    return { type: "noteAppearanceRejected", ...reply(requestId, senderUserId), noteId, reason: problem };
  }
  if (!isLayout(message.layout) || !message.skin || typeof message.skin !== "object") {
    return { type: "noteAppearanceRejected", ...reply(requestId, senderUserId), noteId, reason: "invalid" };
  }
  const skin = cleanNoteSkin(message.skin);
  if (!skin) {
    return { type: "noteAppearanceRejected", ...reply(requestId, senderUserId), noteId, reason: "invalid" };
  }
  const updatedAt = Date.now();
  try {
    await page.update({
      "system.layout": message.layout,
      "system.skin": skin,
      "system.updatedAt": updatedAt
    });
  } catch (error) {
    console.error("Journalinator: direct note appearance save failed", error);
    return { type: "noteAppearanceRejected", ...reply(requestId, senderUserId), noteId, reason: "invalid" };
  }
  return {
    type: "noteAppearanceAck", ...reply(requestId, senderUserId), noteId,
    layout: message.layout, skin, updatedAt
  };
}

export async function handleDirectEnd(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  const active = currentLease(message, noteId, senderUserId);
  if (!active) {
    const page = notePageIn(shared, noteId);
    return {
      type: "noteEditEnded", ...reply(requestId, senderUserId), noteId,
      revision: page?.system?.revision ?? 0, saved: false, released: false
    };
  }
  let saved = false;
  let revision = notePageIn(shared, noteId)?.system?.revision ?? 0;
  if (message.body !== undefined) {
    const result = await handleDirectSave(shared, message, requestId, senderUserId);
    if (result.type !== "noteSaveAck") {
      leases.delete(leaseKey(noteId, active.session));
      return { ...result, released: true };
    }
    saved = true;
    revision = result.revision;
  }
  leases.delete(leaseKey(noteId, active.session));
  return {
    type: "noteEditEnded", ...reply(requestId, senderUserId), noteId,
    revision, saved, released: true
  };
}

export function handleDirectState(shared, message, requestId, senderUserId) {
  const page = notePageIn(shared, message.noteId);
  return {
    type: "noteEditState",
    ...reply(requestId, senderUserId),
    gmEpoch: epoch,
    at: Date.now(),
    partial: true,
    notes: page ? [{
      noteId: page.id,
      revision: Number.isInteger(page.system.revision) ? page.system.revision : 0,
      deleted: page.system.deleted === true || !!page.system.deleted,
      body: typeof page.system.body === "string" ? page.system.body : "",
      layout: page.system.layout === "profile" ? "profile" : "plain",
      skin: page.system.skin ?? null,
      template: normalizeTemplateMeta(page.system.template),
      lease: null,
      preview: null
    }] : []
  };
}

/** Test hook: keep unit tests fast without changing the real 600 ms settle window. */
export function setDirectSaveSettleMsForTests(value) {
  settleMs = Number.isFinite(value) && value >= 0 ? value : settleMs;
}

/** Test hook: discard local lease bookkeeping between test worlds. */
export function resetDirectEditorForTests() {
  leases.clear();
  epoch = `direct-${randomToken()}`;
  settleMs = 600;
}
