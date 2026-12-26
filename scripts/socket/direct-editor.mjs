/**
 * Direct-mode Markdown editor transport.
 *
 * Direct mode coordinates an ephemeral, per-note editor session over verified module sockets.
 * Revision checks and recovery claims remain the backstop for delayed or lost packets.
 *
 * 1. The ordinary revision check rejects a save whose base revision is already stale.
 * 2. The body and a bounded `saveClaims` record are written in the same page update. A routine
 *    successful autosave keeps one replaceable claim per editor session, so repeated autosaves
 *    cannot fill the page with full-body copies. A stale/rejected attempt instead gets a unique
 *    claim marked `unresolved: true`; a later save from the same session never overwrites it.
 *    Foundry merges different claim keys even though the body field itself is last-write-wins.
 * 3. The body is written before optional card geometry, with narrow retries and an explicit
 *    partial outcome instead of any snapshot rollback. A failed write never restores another
 *    writer's later change.
 * 4. A short post-write settle re-reads the replicated body. If another writer replaced it, the
 *    save is reported as a conflict and the editor keeps its local draft.
 * 5. Ordinary saves use the local replicated page without a database read. Foundry has no
 *    conditional update; uncertain handoffs require explicit recovery before another save.
 *
 * The existing NoteEditorSession still owns drafts, heartbeat timing and the conflict UI. This
 * module only implements its transport interface against Foundry documents.
 */

import {
  CHANNEL, MAX_NOTE_BODY_LENGTH, MODULE_ID, bindDirectPeerLockProbe, cleanGeometry, cleanNoteSkin,
  deepClone, geometryPatchChanges, layoutPage, notePageIn, senderIsGM, sessionIdOf,
  sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";
import { readDirectSharedPages, resolveDirectPageFromRead } from "./direct-page-read.mjs";
import { noteSchemaProblem } from "../store/schema-guard.mjs";
import { isLayout } from "../layouts/registry.mjs";
import { applyLeaseChanged, assertUnlocked, noteBodyHash } from "../edit-session.mjs";
import {
  SAVE_CLAIM_BYTE_BUDGET, SAVE_CLAIM_LIMIT, SAVE_CLAIM_TTL_MS, SAFE_CLAIM_ID,
  claimByteSize, isSaveClaimAlias, normalizeClaimResolution, normalizeSaveClaimStore,
  planSaveClaimRetention, saveClaimBudgetStatus
} from "../editor/save-claims.mjs";
import { templateMetaForBody } from "../editor/session.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";
import { planDirectHistory } from "../direct-note-history.mjs";

const LEASE_MS = 15_000;
const ACQUIRE_MS = 500;
const MAX_EVENT_IDS = 32;

// Retention budgets are module state so focused tests can make them tiny without touching the
// real page. The byte budget is the default guard against full-body claim growth.
const DEFAULT_CLAIM_LIMITS = Object.freeze({
  maxClaims: SAVE_CLAIM_LIMIT,
  ttlMs: SAVE_CLAIM_TTL_MS,
  byteBudget: SAVE_CLAIM_BYTE_BUDGET
});
let claimLimits = { ...DEFAULT_CLAIM_LIMITS };

let epoch = `direct-${randomToken()}`;
let settleMs = 600;
let connectionLost = false;
let reconnectEpoch = 0;
const checkedInEpoch = new Map();
const leases = new Map();
// One peer-visible owner per note. No heartbeat or intent is written to a Foundry document.
const peers = new Map();
const closedTokens = new Set();
const peerTimers = new Map();
const uncertainNotes = new Set();

function schedulePeerExpiry(noteId) {
  clearTimeout(peerTimers.get(noteId));
  const timer = setTimeout(() => {
    peerTimers.delete(noteId);
    const owner = peers.get(noteId);
    if (!owner) return;
    if (Date.now() - owner.seen >= LEASE_MS) {
      peers.delete(noteId);
      mirrorPeer(noteId, null);
    } else schedulePeerExpiry(noteId);
  }, LEASE_MS + 5);
  timer.unref?.();
  peerTimers.set(noteId, timer);
}

function peerKey(entry) { return `${entry.userId}\u0000${entry.session}\u0000${entry.token}`; }
function livePeer(noteId, now = Date.now()) {
  const entry = peers.get(noteId);
  if (!entry) return null;
  if (now - entry.seen <= LEASE_MS) return entry;
  peers.delete(noteId);
  mirrorPeer(noteId, null);
  return null;
}
function mirrorPeer(noteId, entry) {
  applyLeaseChanged({ noteId, lease: entry?.phase === "active" ? {
    noteId, userId: entry.userId, clientSessionId: entry.session,
    leaseToken: entry.token, userName: globalThis.game?.users?.get?.(entry.userId)?.name ?? ""
  } : null, preview: null });
}
function publishPeer(entry, action) {
  globalThis.game?.socket?.emit?.(CHANNEL, {
    type: "directEditSession", action, noteId: entry.noteId,
    userId: entry.userId, clientSessionId: entry.session, token: entry.token
  });
}
function releasePeer(entry) {
  const current = peers.get(entry.noteId);
  if (current && peerKey(current) === peerKey(entry)) {
    peers.delete(entry.noteId);
    clearTimeout(peerTimers.get(entry.noteId));
    peerTimers.delete(entry.noteId);
    mirrorPeer(entry.noteId, null);
  }
  closedTokens.add(entry.token);
  if (closedTokens.size > 200) closedTokens.delete(closedTokens.values().next().value);
  publishPeer(entry, "release");
}
/** Sender identity comes from Foundry's socket callback, never from the packet alone. */
export function receiveDirectEditSession(message, senderUserId) {
  if (connectionLost) return;
  if (message?.userId !== senderUserId || !globalThis.game?.users?.get?.(senderUserId)) return;
  if (typeof message.noteId !== "string" || !message.noteId
      || typeof message.clientSessionId !== "string" || !message.clientSessionId
      || typeof message.token !== "string" || !/^[a-f0-9]{32}$/.test(message.token)) return;
  const { noteId } = message;
  const incoming = { noteId, userId: senderUserId, session: message.clientSessionId,
    token: message.token, phase: message.action === "intent" ? "pending" : "active", seen: Date.now() };
  const current = livePeer(noteId);
  if (message.action === "query") {
    if (current?.userId === globalThis.game?.user?.id) publishPeer(current, current.phase === "active" ? "active" : "intent");
    return;
  }
  if (message.action === "release") {
    closedTokens.add(incoming.token);
    if (current && peerKey(current) === peerKey(incoming)) {
      peers.delete(noteId); mirrorPeer(noteId, null);
      clearTimeout(peerTimers.get(noteId)); peerTimers.delete(noteId);
    }
    return;
  }
  if (closedTokens.has(incoming.token) || !["intent", "active", "heartbeat"].includes(message.action)) return;
  if (current && peerKey(current) === peerKey(incoming)) {
    current.seen = Date.now();
    schedulePeerExpiry(noteId);
    if (message.action !== "intent") current.phase = "active";
    mirrorPeer(noteId, current);
    return;
  }
  if (current?.phase === "active") {
    if (incoming.phase === "active" && current.userId === globalThis.game?.user?.id) {
      // Two established owners means the handoff is uncertain. Stop local writes without
      // answering with another active announcement (which would form an echo loop).
      leases.delete(leaseKey(noteId, current.session));
      uncertainNotes.add(noteId);
      peers.set(noteId, incoming);
      schedulePeerExpiry(noteId);
      mirrorPeer(noteId, incoming);
      return;
    }
    if (current.userId === globalThis.game?.user?.id && incoming.phase === "pending") {
      publishPeer(current, "active");
    }
    return; // An established editor is never preempted by a late intent.
  }
  if (!current || incoming.phase === "active" || peerKey(incoming) < peerKey(current)) {
    peers.set(noteId, incoming);
    schedulePeerExpiry(noteId);
    mirrorPeer(noteId, incoming);
  }
}
/** A disconnected socket cannot support a peer-visible direct lease. Keep drafts in the UI. */
export function invalidateDirectEditSessions() {
  if (!connectionLost) {
    reconnectEpoch += 1;
    checkedInEpoch.clear();
  }
  connectionLost = true;
  leases.clear();
  for (const [noteId, peer] of peers) {
    if (peer.userId === globalThis.game?.user?.id) uncertainNotes.add(noteId);
    mirrorPeer(noteId, null);
  }
  peers.clear();
  for (const timer of peerTimers.values()) clearTimeout(timer);
  peerTimers.clear();
}
export function restoreDirectEditConnection() { connectionLost = false; }
export function directEditOwner(noteId) {
  const entry = livePeer(noteId);
  return entry?.phase === "active" ? { ...entry } : null;
}
export function directEditBlocked(noteIds) {
  const list = (Array.isArray(noteIds) ? noteIds : [noteIds])
    .filter(id => typeof id === "string" && id);
  if (!list.length) return false;
  if (!assertUnlocked(list).ok) return true;
  return list.some(id => !!livePeer(id));
}
bindDirectPeerLockProbe(directEditBlocked);

/**
 * Authoritative probe for a direct shared-note lease without exposing peer state.
 * `"active"` is a currently peer-visible active lease; `"inactive"` is a lease this
 * client issued/closed that is no longer valid; `"unknown"` is a lease shape this
 * module never issued (for example a synthetic/test or relay-style lease).
 */
export function directLeaseState(lease, noteId, senderUserId) {
  if (!lease || typeof lease !== "object" || typeof lease.clientSessionId !== "string") {
    return "unknown";
  }
  if (currentLease({ lease }, noteId, senderUserId)) return "active";
  const session = sessionIdOf(lease.clientSessionId);
  if (session && leases.has(leaseKey(noteId, session))) return "inactive";
  if (typeof lease.leaseToken === "string" && closedTokens.has(lease.leaseToken)) {
    return "inactive";
  }
  return "unknown";
}

function randomToken() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return Array.from({ length: 4 }, () => Math.floor(Math.random() * 0x100000000)
    .toString(16).padStart(8, "0")).join("");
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

/**
 * Single reply shape for `resolveSaveClaim`: success and explicit rejection both use
 * `noteSaveClaimResolved` with a boolean `resolved` and, on failure, a bounded `reason`.
 */
function claimResolveReply(requestId, senderUserId, noteId, {
  claimId = null, resolved, resolvedAt = null, reason = null, extra = {}
} = {}) {
  return {
    type: "noteSaveClaimResolved",
    ...reply(requestId, senderUserId),
    noteId,
    claimId,
    resolved: resolved === true,
    ...(Number.isFinite(resolvedAt) ? { resolvedAt } : {}),
    ...(reason ? { reason } : {}),
    ...extra
  };
}

function claimResolveRejected(requestId, senderUserId, noteId, claimId, reason) {
  return claimResolveReply(requestId, senderUserId, noteId, {
    claimId, resolved: false, reason
  });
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
    setTimeout(resolve, Math.max(0, ms));
  });
}

function currentLease(message, noteId, senderUserId) {
  if (connectionLost) return null;
  const lease = message?.lease;
  if (!lease || typeof lease !== "object") return null;
  if (lease.noteId !== noteId || lease.userId !== senderUserId) return null;
  const session = sessionIdOf(lease.clientSessionId);
  if (!session) return null;
  const entry = leases.get(leaseKey(noteId, session));
  if (!entry || entry.token !== lease.leaseToken) return null;
  const owner = livePeer(noteId);
  if (!owner || owner.phase !== "active" || owner.token !== entry.token
      || owner.userId !== senderUserId || Date.now() - entry.at > LEASE_MS) return null;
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
 * A routine successful save keeps one claim per editor session. Its safe object key is the
 * session id itself when possible; an unusual session id is hashed into the same stable namespace.
 * The latest successful body replaces this record, so repeated autosaves cannot accumulate.
 */
function routineClaimKey(session) {
  if (SAFE_CLAIM_ID.test(session)) return session;
  return `r-${noteBodyHash(session)}`;
}

/**
 * A stale/rejected save is unique per attempt: a later save from the same session must never
 * overwrite the losing body. The request id identifies the attempt; the sequence disambiguates a
 * reused request id, while the result stays a safe object key.
 */
function staleClaimKey(session, requestId, sequence) {
  const raw = `${session}--${requestId}`;
  if (SAFE_CLAIM_ID.test(raw)) return raw;
  return `c-${noteBodyHash(`${raw}#${sequence}`)}`;
}

/**
 * One narrow page update: this attempt's claim plus bounded retention. It never writes a body,
 * revision or any other document, so it cannot disturb a competing save that already landed.
 * Returns the changes plus the budget status so callers can report an unresolved overflow rather
 * than silently deleting the only copy.
 */
function claimChanges(page, claim, now) {
  const current = page.system?.saveClaims && typeof page.system.saveClaims === "object"
    && !Array.isArray(page.system.saveClaims) ? page.system.saveClaims : {};
  const plan = planSaveClaimRetention(current, {
    newKey: claim.id,
    newClaim: claim,
    now,
    maxClaims: claimLimits.maxClaims,
    ttlMs: claimLimits.ttlMs,
    byteBudget: claimLimits.byteBudget
  });
  const changes = { [`system.saveClaims.${claim.id}`]: claim };
  for (const id of plan.remove) {
    if (id === claim.id) continue;
    changes[`system.saveClaims.-=${id}`] = null;
  }
  return { changes, status: plan.status, overflow: plan.overflow };
}

/** Per-page claim budget status, including explicit unresolved overflow reporting. */
export function saveClaimStatus(page, options = {}) {
  return saveClaimBudgetStatus(page?.system?.saveClaims, {
    maxClaims: claimLimits.maxClaims,
    ttlMs: claimLimits.ttlMs,
    byteBudget: claimLimits.byteBudget,
    ...options
  });
}

/**
 * Normalized, caller-safe claim list for `begin`/`state` replies. Every record includes its id,
 * exact body, time, author, outcome, unresolved/resolved state and whether it is routine. Aliases
 * and malformed entries are filtered out and duplicate records collapse to their canonical id.
 */
export function normalizedSaveClaims(page) {
  return normalizeSaveClaimStore(page?.system?.saveClaims).map(record => deepClone(record));
}

/** Finds the stored object key for a normalized claim id, preferring a canonical entry. */
function storedClaimKey(store, claimId) {
  if (!store || typeof store !== "object" || Array.isArray(store)) return null;
  if (Object.prototype.hasOwnProperty.call(store, claimId)
      && store[claimId] && typeof store[claimId] === "object"
      && !Array.isArray(store[claimId])
      && !isSaveClaimAlias(claimId, store[claimId], store)) {
    return claimId;
  }
  let aliasKey = null;
  for (const [key, value] of Object.entries(store)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (value.id !== claimId && key !== claimId) continue;
    if (!isSaveClaimAlias(key, value, store)) return key;
    aliasKey ??= key;
  }
  return aliasKey;
}

export async function handleDirectBegin(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  if (connectionLost) return denied(requestId, senderUserId, noteId, "offline");
  if (!sharedWorldWritable(shared)) return denied(requestId, senderUserId, noteId, "incompatible");
  const admissionEpoch = reconnectEpoch;
  let { page, problem } = livePage(shared, noteId);
  if (problem) return denied(requestId, senderUserId, noteId, problem);
  const session = sessionIdOf(message.clientSessionId) ?? requestId;
  const key = leaseKey(noteId, session);
  let entry = leases.get(key);
  let owner = livePeer(noteId);
  if (owner?.phase === "active" && !(owner.userId === senderUserId && owner.session === session
      && entry?.token === owner.token)) {
    return denied(requestId, senderUserId, noteId, "locked", {
      editorName: globalThis.game?.users?.get?.(owner.userId)?.name ?? ""
    });
  }
  if (!entry || !owner || owner.token !== entry.token) {
    entry = { token: randomToken(), at: Date.now() };
    const candidate = { noteId, userId: senderUserId, session, token: entry.token,
      phase: "pending", seen: Date.now() };
    publishPeer(candidate, "query");
    if (!owner || owner.phase !== "pending" || peerKey(candidate) < peerKey(owner)) {
      peers.set(noteId, candidate);
      schedulePeerExpiry(noteId);
    }
    publishPeer(candidate, "intent");
    await timerDelay(ACQUIRE_MS);
    if (connectionLost) return denied(requestId, senderUserId, noteId, "offline");
    owner = livePeer(noteId);
    if (!owner || peerKey(owner) !== peerKey(candidate) || owner.phase === "active") {
      releasePeer(candidate);
      return denied(requestId, senderUserId, noteId, "locked", {
        editorName: globalThis.game?.users?.get?.(owner?.userId)?.name ?? ""
      });
    }
    const updated = livePage(shared, noteId);
    if (updated.problem) {
      releasePeer(candidate);
      return denied(requestId, senderUserId, noteId, updated.problem);
    }
    if (uncertainNotes.has(noteId)
        || (admissionEpoch > 0 && checkedInEpoch.get(noteId) !== admissionEpoch)) {
      const read = await readDirectSharedPages(shared, noteId);
      const fresh = read.ok && read.database
        ? resolveDirectPageFromRead(read, noteId, { expectedType: `${MODULE_ID}.note` })
        : null;
      if (connectionLost || reconnectEpoch !== admissionEpoch
          || !fresh?.ok || noteSchemaProblem(fresh.page)
          || fresh.page.system?.deleted
          || fresh.page.system?.revision !== updated.page.system?.revision
          || fresh.page.system?.body !== updated.page.system?.body) {
        releasePeer(candidate);
        return denied(requestId, senderUserId, noteId, "uncertain");
      }
    }
    const latest = livePage(shared, noteId);
    if (latest.problem || latest.page?.system?.revision !== updated.page.system?.revision
        || latest.page?.system?.body !== updated.page.system?.body) {
      releasePeer(candidate);
      return denied(requestId, senderUserId, noteId, "uncertain");
    }
    owner = livePeer(noteId);
    if (connectionLost || !owner || peerKey(owner) !== peerKey(candidate)
        || owner.phase === "active") {
      releasePeer(candidate);
      return denied(requestId, senderUserId, noteId, "locked");
    }
    page = latest.page;
    uncertainNotes.delete(noteId);
    if (admissionEpoch > 0) checkedInEpoch.set(noteId, admissionEpoch);
    entry.at = Date.now();
    leases.set(key, entry);
    owner.phase = "active";
    owner.seen = entry.at;
    schedulePeerExpiry(noteId);
    mirrorPeer(noteId, owner);
    publishPeer(owner, "active");
  } else {
    entry.at = Date.now(); owner.seen = entry.at; schedulePeerExpiry(noteId);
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
    claimBudget: saveClaimStatus(page),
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
    const owner = livePeer(noteId);
    if (owner?.token === active.entry.token) releasePeer(owner);
    return {
      type: "noteEditHeartbeatRejected",
      ...reply(requestId, senderUserId), noteId,
      leaseToken: message.lease.leaseToken,
      reason: problem === "missing" || problem === "trashed" ? "ended" : problem,
      revision: page?.system?.revision ?? 0
    };
  }
  active.entry.at = Date.now();
  const owner = livePeer(noteId);
  if (owner) { owner.seen = active.entry.at; schedulePeerExpiry(noteId); publishPeer(owner, "heartbeat"); }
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
  const { page: cachedPage, problem } = livePage(shared, noteId);
  if (problem) return rejected(requestId, senderUserId, noteId, problem, cachedPage?.system?.revision ?? 0);
  if (!sharedWorldWritable(shared)) {
    return rejected(requestId, senderUserId, noteId, "incompatible", cachedPage.system.revision ?? 0);
  }
  const sequence = message.sequence;
  const baseRevision = message.baseRevision;
  const body = message.body;
  if (!Number.isInteger(sequence) || sequence < 0
      || !Number.isInteger(baseRevision) || baseRevision < 0
      || typeof body !== "string") {
    return rejected(requestId, senderUserId, noteId, "invalid", cachedPage.system.revision ?? 0);
  }
  if (body.length > MAX_NOTE_BODY_LENGTH) {
    return rejected(requestId, senderUserId, noteId, "tooLarge", cachedPage.system.revision ?? 0);
  }
  const eventIds = cleanEventIds(message.eventIds);
  if (eventIds === null) {
    return rejected(requestId, senderUserId, noteId, "invalid", cachedPage.system.revision ?? 0);
  }
  const geometry = cleanGeometry(message.geometry);
  if (geometry === null) {
    return rejected(requestId, senderUserId, noteId, "invalid", cachedPage.system.revision ?? 0);
  }
  const layout = geometry ? layoutPage(shared) : null;
  if (geometry && (!layout || !layout.system.cards?.[noteId])) {
    return rejected(requestId, senderUserId, noteId, "invalid", cachedPage.system.revision ?? 0);
  }
  const page = cachedPage;
  const writePage = cachedPage;

  const currentRevision = Number.isInteger(page.system?.revision) ? page.system.revision : 0;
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
  if (baseRevision !== currentRevision || (typeof message.baseBody === "string"
      && message.baseBody !== previousBody)) {
    // Preserve the losing author's exact text even though this save cannot become the visible
    // body. The claim is a narrow path update, so it does not disturb the newer body/revision.
    const at = Date.now();
    const staleClaim = {
      id: staleClaimKey(active.session, attemptId, sequence),
      requestId: attemptId,
      clientSessionId: active.session,
      sequence,
      baseRevision,
      revision: currentRevision,
      bodyHash,
      body,
      bodyBytes: claimByteSize(body),
      authorId: senderUserId,
      at,
      outcome: "stale",
      routine: false,
      unresolved: true
    };
    const claimPlan = claimChanges(page, staleClaim, at);
    const claimOutcome = await commitDirectWrite({
      pages: [[writePage, claimPlan.changes]]
    });
    if (!claimOutcome.ok) {
      console.error("Journalinator: stale body claim failed", claimOutcome.failed);
    }
    return rejected(requestId, senderUserId, noteId, "staleRevision", currentRevision,
      {
        ...(last ? { receipt: deepClone(last) } : {}),
        ...(claimOutcome.ok ? {} : { claimSaved: false }),
        ...(claimOutcome.ok && claimPlan.overflow
          ? { claimOverflow: true, claimBudget: claimPlan.status }
          : {})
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
    authorId: senderUserId,
    at: acceptedAt,
    eventIds
  };
  const claim = {
    // One replaceable routine claim per editor session: the latest successful body.
    id: routineClaimKey(active.session),
    requestId: attemptId,
    clientSessionId: active.session,
    sequence,
    baseRevision,
    revision,
    bodyHash,
    body,
    bodyBytes: claimByteSize(body),
    authorId: senderUserId,
    at: acceptedAt,
    outcome: "saved",
    routine: true,
    unresolved: false
  };
  const claimPlan = claimChanges(page, claim, acceptedAt);
  const historyPlan = planDirectHistory(page, {
    body: previousBody, revision: currentRevision,
    authorId: last?.authorId ?? page.system.authorId ?? "",
    at: acceptedAt
  });
  const pageChanges = {
    "system.body": body,
    "system.revision": revision,
    "system.updatedAt": acceptedAt,
    "system.template": nextTemplate,
    "system.lastSave": saveIdentity,
    ...claimPlan.changes,
    ...(historyPlan ?? {})
  };
  // Page write first, then optional geometry. A failed body write must not touch the layout, and
  // a failed geometry write must not roll the (already durable) body back. One narrow retry
  // repairs the geometry from current data; if it still fails the caller gets an explicit
  // partial acknowledgement so the pending card position can be repaired later.
  const writeOutcome = await commitDirectWrite({
    pages: [[writePage, pageChanges]],
    layout: geometry ? layout : null,
    layoutChanges: geometry ? geometryPatchChanges(noteId, geometry) : null,
    layoutAttempts: 2
  });
  if (!writeOutcome.applied.pages.includes(writePage.id)) {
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
    page: writePage,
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
    ...(claimPlan.overflow ? { claimOverflow: true, claimBudget: claimPlan.status } : {}),
    ...(geometryPending
      ? { partial: true, geometryPending: true, failed: deepClone(writeOutcome.failed) }
      : {})
  };
}

export async function handleDirectAppearance(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  if (!sharedWorldWritable(shared)) {
    return { type: "noteAppearanceRejected", ...reply(requestId, senderUserId), noteId, reason: "incompatible" };
  }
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

/**
 * Marks one stored save claim resolved via a narrow `system.saveClaims.<id>` update. The exact
 * body is never touched. `resolution` is one of "restored", "dismissed" or "savedAsNote"; the
 * durable `resolvedAt`/`resolvedBy` fields keep it out of later recovery lists after reload.
 */
export async function handleDirectResolveClaim(shared, message, requestId, senderUserId) {
  const noteId = message.noteId;
  const claimId = typeof message.claimId === "string" && message.claimId.length > 0
    && message.claimId.length <= 100 ? message.claimId : null;
  if (!claimId) {
    return claimResolveRejected(requestId, senderUserId, noteId, null, "invalid");
  }
  const { page, problem } = livePage(shared, noteId);
  if (problem) {
    return claimResolveRejected(requestId, senderUserId, noteId, claimId, problem);
  }
  if (!sharedWorldWritable(shared)) {
    return claimResolveRejected(requestId, senderUserId, noteId, claimId, "incompatible");
  }
  const store = page.system?.saveClaims && typeof page.system.saveClaims === "object"
    && !Array.isArray(page.system.saveClaims) ? page.system.saveClaims : {};
  const key = storedClaimKey(store, claimId);
  if (!key) {
    return claimResolveRejected(requestId, senderUserId, noteId, claimId, "missingClaim");
  }
  const resolution = normalizeClaimResolution(message.resolution);
  if (!resolution) {
    return claimResolveRejected(requestId, senderUserId, noteId, claimId, "invalidResolution");
  }
  const target = store[key];
  const authorId = typeof target?.authorId === "string" ? target.authorId : "";
  const isAuthor = typeof senderUserId === "string" && senderUserId.length > 0
    && senderUserId === authorId;
  // Only the claim's author or a GM may dispose of someone else's recovery copy.
  if (!isAuthor && !senderIsGM(senderUserId)) {
    return claimResolveRejected(requestId, senderUserId, noteId, claimId, "notOwner");
  }
  const resolvedAt = Date.now();
  const outcome = await commitDirectWrite({
    pages: [[page, {
      [`system.saveClaims.${key}.resolvedAt`]: resolvedAt,
      [`system.saveClaims.${key}.resolvedBy`]: senderUserId,
      [`system.saveClaims.${key}.resolution`]: resolution,
      [`system.saveClaims.${key}.unresolved`]: false
    }]]
  });
  if (!outcome.ok) {
    const reason = outcome.failed?.reason;
    return claimResolveRejected(requestId, senderUserId, noteId, claimId,
      reason === "forbidden" || reason === "missing" || reason === "uncertain"
        ? reason : "invalid");
  }
  const after = notePageIn(shared, noteId) ?? page;
  return claimResolveReply(requestId, senderUserId, noteId, {
    claimId: typeof target?.id === "string" && target.id ? target.id : claimId,
    resolved: true,
    resolvedAt,
    extra: {
      resolvedBy: senderUserId,
      resolution,
      revision: after.system?.revision ?? page.system.revision ?? 0,
      saveClaims: normalizedSaveClaims(after),
      claimBudget: saveClaimStatus(after)
    }
  });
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
      const owner = livePeer(noteId);
      if (owner?.token === active.entry.token) releasePeer(owner);
      return { ...result, released: true };
    }
    saved = true;
    revision = result.revision;
    partial = result.partial === true && result.geometryPending === true;
  }
  leases.delete(leaseKey(noteId, active.session));
  const owner = livePeer(noteId);
  if (owner?.token === active.entry.token) releasePeer(owner);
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
      claimBudget: saveClaimStatus(page),
      lease: null,
      preview: null
    }] : []
  };
}

/** Test hook: keep unit tests fast without changing the real 600 ms settle window. */
export function setDirectSaveSettleMsForTests(value) {
  settleMs = Number.isFinite(value) && value >= 0 ? value : settleMs;
}

/**
 * Test/config hook for claim retention. Omitted values keep their defaults, and a non-positive
 * byte budget is rejected so a typo cannot silently forbid all recovery storage.
 */
export function setDirectSaveClaimLimitsForTests({
  maxClaims, ttlMs, byteBudget
} = {}) {
  claimLimits = {
    maxClaims: Number.isInteger(maxClaims) && maxClaims > 0 ? maxClaims : claimLimits.maxClaims,
    ttlMs: Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : claimLimits.ttlMs,
    byteBudget: Number.isFinite(byteBudget) && byteBudget > 0
      ? byteBudget : claimLimits.byteBudget
  };
}

/** Test hook: discard local lease bookkeeping and retention overrides between test worlds. */
export function resetDirectEditorForTests() {
  connectionLost = false;
  reconnectEpoch = 0;
  checkedInEpoch.clear();
  leases.clear();
  peers.clear();
  for (const timer of peerTimers.values()) clearTimeout(timer);
  peerTimers.clear();
  closedTokens.clear();
  uncertainNotes.clear();
  epoch = `direct-${randomToken()}`;
  settleMs = 600;
  claimLimits = { ...DEFAULT_CLAIM_LIMITS };
}
