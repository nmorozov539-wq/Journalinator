/**
 * Direct-mode Markdown editor transport.
 *
 * There is no shared lease authority in direct mode, so two clients may edit the same note at
 * once. Data integrity comes from three layers instead of a GM lock:
 *
 * 1. The ordinary revision check rejects a save whose base revision is already stale.
 * 2. The body and a per-attempt `saveClaims` record are written in the same page update. Claim
 *    keys include the request id, so Foundry merges competing saves even though the body field
 *    itself is last-write-wins and a later save from the same tab cannot replace an earlier
 *    recovery copy. The losing author's exact text remains on the page for recovery.
 * 3. The body is written before optional card geometry, with narrow retries and an explicit
 *    partial outcome instead of any snapshot rollback. A failed write never restores another
 *    writer's later change.
 * 4. A short post-write settle re-reads the replicated body. If another writer replaced it, the
 *    save is reported as a conflict and the editor keeps its local draft.
 *
 * The existing NoteEditorSession still owns drafts, heartbeat timing and the conflict UI. This
 * module only implements its transport interface against Foundry documents.
 */

import {
  CHANNEL, MAX_NOTE_BODY_LENGTH, cleanGeometry, cleanNoteSkin, deepClone,
  geometryPatchChanges, layoutPage, notePageIn, sessionIdOf, sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";
import { noteSchemaProblem } from "../store/schema-guard.mjs";
import { isLayout } from "../layouts/registry.mjs";
import { noteBodyHash } from "../edit-session.mjs";
import { templateMetaForBody } from "../editor/session.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";

const LEASE_MS = 30_000;
const CLAIM_MAX = 32;
const CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000;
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

/**
 * Claim identities are unique per save attempt, not per editor session. A session that saves
 * twice must keep the first losing body: a single session slot would be overwritten by the next
 * autosave and only the newest text would be recoverable. The request id identifies the attempt
 * and the sequence disambiguates a reused request id, while the result stays a safe object key.
 */
function claimKeyFor(session, requestId, sequence) {
  const raw = `${session}--${requestId}`;
  if (SAFE_CLAIM_KEY.test(raw)) return raw;
  return `c-${noteBodyHash(`${raw}#${sequence}`)}`;
}

function claimIdOf(key, value) {
  if (typeof value?.id === "string" && SAFE_CLAIM_KEY.test(value.id)) return value.id;
  return key;
}

/**
 * A session-keyed slot written for older readers is only a pointer, not an independent copy.
 * Its `id` names the canonical claim it duplicates. The fallback also recognizes the pointer by
 * its session-shaped key and its twin attempt, because claims written by an older build have no
 * `id`; a genuine pre-contract claim has no twin and is never deleted this way.
 */
function isClaimAlias(key, value, current) {
  if (claimIdOf(key, value) !== key) return true;
  if (value?.clientSessionId !== key) return false;
  return Object.entries(current).some(([otherKey, other]) => otherKey !== key
    && other && typeof other === "object" && !Array.isArray(other)
    && other.requestId === value.requestId
    && other.clientSessionId === value.clientSessionId
    && Number(other.at) === Number(value.at));
}

/**
 * One narrow page update: this attempt's claim plus bounds maintenance. It never writes a body,
 * revision or any other document, so it cannot disturb a competing save that already landed.
 */
function claimChanges(page, session, claim, now) {
  const current = page.system?.saveClaims && typeof page.system.saveClaims === "object"
    && !Array.isArray(page.system.saveClaims) ? page.system.saveClaims : {};
  const key = claim.id;
  const changes = { [`system.saveClaims.${key}`]: claim };
  // Legacy session slot: fill it only while it is empty. Once any claim exists there it is left
  // alone, so this compatibility pointer can never replace an earlier unique recovery copy.
  if (SAFE_CLAIM_KEY.test(session) && session !== key) {
    const existing = current[session];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      changes[`system.saveClaims.${session}`] = claim;
    }
  }
  const entries = [];
  for (const [id, value] of Object.entries(current)) {
    if (!SAFE_CLAIM_KEY.test(id) || !value || typeof value !== "object" || Array.isArray(value)) {
      changes[`system.saveClaims.-=${id}`] = null;
      continue;
    }
    if (isClaimAlias(id, value, current)) {
      // Duplicated pointer: the canonical claim under `value.id` is authoritative, so dropping
      // the alias on the next save keeps stored bodies bounded without losing recovery text.
      changes[`system.saveClaims.-=${id}`] = null;
      continue;
    }
    entries.push([id, value]);
  }
  entries.sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0));
  const keep = new Set([key]);
  for (const [id, value] of entries) {
    // An unresolved conflict is protected from both the age TTL and the count cap until the
    // recovery UI marks it resolved. Everything else is newest-first and bounded.
    if (value.unresolved === true) {
      keep.add(id);
      continue;
    }
    if (keep.size >= CLAIM_MAX) continue;
    if (now - (Number(value.at) || 0) > CLAIM_TTL_MS) continue;
    keep.add(id);
  }
  for (const [id] of entries) {
    if (!keep.has(id)) changes[`system.saveClaims.-=${id}`] = null;
  }
  return changes;
}

/**
 * Normalized, caller-safe claim list for `begin`/`state` replies. The recovery UI only reads
 * this shape; aliases and malformed entries are filtered out and duplicate records collapse to
 * their canonical id.
 */
export function normalizedSaveClaims(page) {
  const current = page?.system?.saveClaims;
  if (!current || typeof current !== "object" || Array.isArray(current)) return [];
  const byId = new Map();
  for (const [key, value] of Object.entries(current)) {
    if (!SAFE_CLAIM_KEY.test(key) || !value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    if (isClaimAlias(key, value, current)) continue;
    const id = claimIdOf(key, value);
    const record = {
      id,
      requestId: typeof value.requestId === "string" ? value.requestId : "",
      clientSessionId: typeof value.clientSessionId === "string" ? value.clientSessionId : "",
      sequence: Number.isInteger(value.sequence) && value.sequence >= 0 ? value.sequence : 0,
      baseRevision: Number.isInteger(value.baseRevision) && value.baseRevision >= 0
        ? value.baseRevision : 0,
      revision: Number.isInteger(value.revision) && value.revision >= 0 ? value.revision : 0,
      bodyHash: typeof value.bodyHash === "string" ? value.bodyHash : "",
      body: typeof value.body === "string" ? value.body : "",
      authorId: typeof value.authorId === "string" ? value.authorId : "",
      at: Number.isFinite(value.at) ? value.at : 0,
      outcome: value.outcome === "stale" ? "stale" : "saved"
    };
    if (Number.isFinite(value.recoveredAt)) record.recoveredAt = value.recoveredAt;
    if (value.unresolved === true) record.unresolved = true;
    // The canonical entry is stored under its own id; a legacy alias never replaces it, even if
    // it happens to enumerate first.
    if (!byId.has(id) || key === id) byId.set(id, record);
  }
  return [...byId.values()]
    .sort((a, b) => b.at - a.at)
    .map(record => deepClone(record));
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
    saveClaims: normalizedSaveClaims(page),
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
  const attemptId = typeof requestId === "string" && requestId ? requestId : randomToken();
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
    const at = Date.now();
    const staleClaim = {
      id: claimKeyFor(active.session, attemptId, sequence),
      requestId: attemptId,
      clientSessionId: active.session,
      sequence,
      baseRevision,
      revision: currentRevision,
      bodyHash,
      body,
      authorId: senderUserId,
      at,
      outcome: "stale"
    };
    const claimOutcome = await commitDirectWrite({
      pages: [[page, claimChanges(page, active.session, staleClaim, at)]]
    });
    if (!claimOutcome.ok) {
      console.error("Journalinator: stale body claim failed", claimOutcome.failed);
    }
    return rejected(requestId, senderUserId, noteId, "staleRevision", currentRevision,
      {
        ...(last ? { receipt: deepClone(last) } : {}),
        ...(claimOutcome.ok ? {} : { claimSaved: false })
      });
  }

  const nextTemplate = templateMetaForBody(body, normalizeTemplateMeta(page.system.template), {
    selectedLayout: page.system.layout === "profile" ? "profile" : "plain"
  });
  const revision = currentRevision + 1;
  const acceptedAt = Date.now();
  const saveIdentity = {
    requestId: attemptId,
    clientSessionId: active.session,
    sequence,
    revision,
    bodyHash,
    at: acceptedAt,
    eventIds
  };
  const claim = {
    id: claimKeyFor(active.session, attemptId, sequence),
    requestId: attemptId,
    clientSessionId: active.session,
    sequence,
    baseRevision,
    revision,
    bodyHash,
    body,
    authorId: senderUserId,
    at: acceptedAt,
    outcome: "saved"
  };
  const pageChanges = {
    "system.body": body,
    "system.revision": revision,
    "system.updatedAt": acceptedAt,
    "system.template": nextTemplate,
    "system.lastSave": saveIdentity,
    ...claimChanges(page, active.session, claim, acceptedAt)
  };
  // Page write first, then optional geometry. A failed body write must not touch the layout, and
  // a failed geometry write must not roll the (already durable) body back. One narrow retry
  // repairs the geometry from current data; if it still fails the caller gets an explicit
  // partial acknowledgement so the pending card position can be repaired later.
  const writeOutcome = await commitDirectWrite({
    pages: [[page, pageChanges]],
    layout: geometry ? layout : null,
    layoutChanges: geometry ? geometryPatchChanges(noteId, geometry) : null,
    layoutAttempts: 2
  });
  if (!writeOutcome.applied.pages.includes(page.id)) {
    const reason = writeOutcome.failed?.reason;
    return rejected(requestId, senderUserId, noteId,
      reason === "forbidden" || reason === "missing" || reason === "uncertain"
        ? reason : "invalid",
      page.system.revision ?? currentRevision);
  }
  const geometryPending = !writeOutcome.ok && writeOutcome.failed?.target === "layout";
  if (geometryPending) {
    console.error(
      `Journalinator: direct note geometry is pending for ${noteId}`, writeOutcome.failed
    );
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
    receipt: saveIdentity,
    ...(geometryPending
      ? { partial: true, geometryPending: true, failed: deepClone(writeOutcome.failed) }
      : {})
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
  let partial = false;
  if (message.body !== undefined) {
    const result = await handleDirectSave(shared, message, requestId, senderUserId);
    if (result.type !== "noteSaveAck") {
      leases.delete(leaseKey(noteId, active.session));
      return { ...result, released: true };
    }
    saved = true;
    revision = result.revision;
    partial = result.partial === true && result.geometryPending === true;
  }
  leases.delete(leaseKey(noteId, active.session));
  return {
    type: "noteEditEnded", ...reply(requestId, senderUserId), noteId,
    revision, saved, released: true,
    ...(partial ? { partial: true, geometryPending: true } : {})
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
      saveClaims: normalizedSaveClaims(page),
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
