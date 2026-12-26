/**
 * Cooperative GM-less guard for shared board geometry and board-membership writes.
 *
 * There is no server compare-and-set and no authoritative writer in direct mode. Board create,
 * move, resize, delete and board-geometry history replay publish one short-lived, uniquely keyed
 * geometry reservation under `flags.fvtt-journalinator.<boardGeometryReservations>` on the shared
 * layout page, then read a fresh authoritative snapshot before entering the mutation. Note
 * creation (including creation-request recovery) and restore publish an unkeyed membership
 * reservation in the same namespace. Keyed member reservations name bounded `{kind, id}` identities
 * in the same layout-page flag map. Disjoint keyed member sets coexist, overlapping sets and all
 * geometry claims conflict, and unkeyed create/restore claims remain compatible with membership
 * claims. Legacy records without `kind` are geometry.
 *
 * Only the operation's own key is published or released. On simultaneous conflicting claims the
 * lowest key retains its pending claim briefly and re-reads the fresh snapshot; every other
 * incompatible contender withdraws immediately and retries after a bounded delay with a fresh
 * preflight so it does not add a claim while another incompatible holder is live. Retaining never
 * grants entry: the retainer must still confirm its own live, unexpired claim of its own kind
 * with no incompatible live foreign keys on an updated fresh snapshot before entering. If the
 * incompatible claim is still live, it is respected untouched and the retainer withdraws too.
 * Expired, well-formed foreign keys are removed by exact key path; malformed foreign data is
 * never edited and blocks entry. Bounded retry delays include jitter and leave room for real
 * publish/read/release latency. The guard is a cooperative collision-avoidance mechanism, not a
 * lock server:
 * - a client can stall or crash after its reservation expires; the TTL only bounds obstruction
 *   and cannot stop a stalled writer from still issuing its document update later;
 * - flags are owner-editable world document data, so a malicious or buggy client can ignore the
 *   protocol;
 * - the window between the fresh validation and the document update is not atomic.
 * The guard also never serializes unrelated note edits, drag previews or editor saves.
 */

import { isSafeTargetId } from "../board/keys.mjs";
import { MODULE_ID } from "./core.mjs";
import { readDirectSharedPages, resolveDirectPageFromRead } from "./direct-page-read.mjs";
import { captureLayoutBinding, verifyLayoutBinding } from "../store/desk-binding.mjs";

export const BOARD_GEOMETRY_RESERVATIONS_KEY = "boardGeometryReservations";
export const BOARD_GEOMETRY_TTL_MS = 12000;
export const BOARD_GEOMETRY_MAX_ATTEMPTS = 4;
export const BOARD_GEOMETRY_HOLD_SETTLE_MS = 1200;
export const BOARD_GEOMETRY_RETRY_DELAYS_MS = Object.freeze([1500, 2000, 2500]);
export const BOARD_GEOMETRY_RETRY_JITTER_MS = 120;
export const BOARD_RESERVATION_MAX_MEMBERS = 200;
export const BOARD_RESERVATION_MAX_OPERATION = 100;

// Per-acquisition authoritative reads are scoped to the exact returned lease and never cached
// across operations. `acquiredLeaseReads` is one-shot and deliberately not exposed on objects
// returned to callers or persisted in replies.
const freshSnapshotReads = new WeakMap();
const acquiredLeaseReads = new WeakMap();
const leaseBindingSnapshots = new WeakMap();

const RESERVATIONS_PREFIX = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}`;
const RESERVATION_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVATION_OPERATION_RE = /^[A-Za-z0-9_-]{1,100}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_RESERVATION_ENTRIES = 64;
const MAX_EXPIRED_CLEANUP = 32;
const RESERVATION_KINDS = new Set(["geometry", "membership"]);
const MEMBER_KINDS = new Set(["cards", "pins", "labels"]);
const MEMBER_KEYS = new Set(["kind", "id"]);
export const BOARD_RESERVATION_GEOMETRY = "geometry";
export const BOARD_RESERVATION_MEMBERSHIP = "membership";

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function snapshotSystem(system) {
  const source = typeof system?.toObject === "function" ? system.toObject() : system;
  return cloneJson(source ?? {});
}

/** Deep value comparison for plain board plans and snapshots. */
export function sameGuardValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => sameGuardValue(value, right[index]));
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.hasOwn(right, key)
      && sameGuardValue(left[key], right[key]));
}

/**
 * Foundry server time is shared by all clients; fall back to local time only without it. It is
 * used only for reservation expiry, never to choose a lock winner.
 */
export function boardGeometryNow() {
  const serverTime = globalThis.game?.time?.serverTime;
  return Number.isFinite(serverTime) ? serverTime : Date.now();
}

let keySequence = 0;

function randomToken() {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let token = "";
  for (const byte of bytes) token += byte.toString(36).padStart(2, "0");
  return token;
}

function newReservationKey() {
  keySequence = (keySequence + 1) % 1_679_616;
  let base = randomToken().replace(/[^A-Za-z0-9_-]/g, "");
  if (base.length < 8) {
    const fallback = globalThis.foundry?.utils?.randomID;
    const generated = typeof fallback === "function" ? fallback() : "";
    base += String(generated ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  }
  if (base.length < 8) base += `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const suffix = keySequence.toString(36).slice(-6);
  return `${base.slice(0, 48)}${suffix}`.slice(0, 64);
}

function nonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Bounded retry delay for withdrawn contenders. The schedule leaves a window for a live
 * publisher/fresh read/release to finish before preflight retries are exhausted; jitter is
 * bounded and only spaces retries, never grants entry.
 */
export function boardGeometryRetryDelay(attempt = 0, jitter = 0) {
  const index = Math.min(
    BOARD_GEOMETRY_RETRY_DELAYS_MS.length - 1,
    nonNegativeInt(attempt)
  );
  const noise = Number.isFinite(jitter)
    ? Math.min(BOARD_GEOMETRY_RETRY_JITTER_MS, Math.max(0, jitter))
    : 0;
  return BOARD_GEOMETRY_RETRY_DELAYS_MS[index] + noise;
}

function randomRetryJitter() {
  const bytes = new Uint8Array(2);
  let fraction;
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    fraction = (bytes[0] * 256 + bytes[1]) / 65536;
  } else {
    fraction = Math.random();
  }
  return fraction * BOARD_GEOMETRY_RETRY_JITTER_MS;
}

function waitMs(delay) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, delay)));
}

// Confirmed collision failures carry the incompatible foreign keys that were live on the fresh
// read. This is only a wake hint for the next bounded wait; entry still requires a fresh read.
const conflictForeignKeys = new WeakMap();

function conflictResult(foreignKeys) {
  const result = { ok: false, reason: "conflict", retryable: true };
  const keys = Array.isArray(foreignKeys)
    ? [...new Set(foreignKeys.filter(key =>
      typeof key === "string" && RESERVATION_KEY_RE.test(key) && !FORBIDDEN_KEYS.has(key)))].sort()
    : [];
  if (keys.length) conflictForeignKeys.set(result, keys);
  return result;
}

function layoutDocumentId(value) {
  const id = value?.id ?? value?._id;
  return typeof id === "string" && id ? id : null;
}

function actorUserFor(userId) {
  const users = globalThis.game?.users;
  const byId = typeof users?.get === "function" ? users.get(userId) : null;
  if (byId) return byId;
  const current = globalThis.game?.user;
  return current?.id === userId ? current : null;
}

function pageMatchesSharedParent(page, sharedId) {
  const parent = page?.parent;
  if (!parent) return false;
  if (typeof parent === "string") return parent === sharedId;
  return layoutDocumentId(parent) === sharedId;
}

function claimsClearedOrOwnChanged(flags, foreignKeys, ownClaim, now) {
  const parsed = reservationsFromFlags(flags === undefined ? {} : flags);
  if (!parsed.ok) return false;
  const map = parsed.map;
  let foreignCleared = true;
  for (const foreignKey of foreignKeys) {
    if (!map || !Object.hasOwn(map, foreignKey)) continue;
    const record = readReservationRecord(map[foreignKey]);
    // A malformed or still-live known foreign claim keeps the original timer authoritative.
    if (!record || record.expires > now) {
      foreignCleared = false;
      break;
    }
  }
  if (foreignCleared) return true;
  if (!ownClaim) return false;
  // The retained holder wakes also if its own matching claim disappears or changes, so the
  // mandatory fresh read can reject a lost/stale lease instead of holding until the timer.
  if (!map || !Object.hasOwn(map, ownClaim.key)) return true;
  const own = readReservationRecord(map[ownClaim.key]);
  if (!own || own.kind !== ownClaim.kind || own.expires <= now) return true;
  return own.by !== ownClaim.senderUserId
    || own.at !== ownClaim.record.at
    || own.expires !== ownClaim.record.expires
    || !sameGuardValue(own.members ?? null, ownClaim.record.members ?? null)
    || !sameGuardValue(own.operation ?? null, ownClaim.record.operation ?? null);
}

/**
 * Wait for a bounded settle/backoff window while observing the exact shared layout document.
 * Established only after a confirmed collision, so uncontended operations never subscribe. The
 * event and local flags are only hints: callers still perform their authoritative fresh read.
 * Resolves early once all known incompatible foreign claims have cleared (or a retained own claim
 * changed), adding bounded jitter for withdrawn contenders. Missing/malformed hooks or events
 * leave the original timer untouched; every exit removes the timer and listener.
 */
function waitForReservationWake({
  shared, layout, foreignKeys, ownClaim = null, delayMs, jitterMs = 0, layoutParentId = null
}) {
  const layoutId = layoutDocumentId(layout);
  const sharedId = layoutParentId ?? layoutDocumentId(shared);
  const hooks = globalThis.Hooks;
  const hookAvailable = !!hooks && typeof hooks.on === "function"
    && typeof hooks.off === "function";
  return new Promise(resolve => {
    const startedAt = Date.now();
    const deadlineAt = startedAt + Math.max(0, delayMs);
    let settled = false;
    let woke = false;
    let timer = null;
    let hookId = null;
    let hookRegistered = false;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (hookRegistered) {
        hookRegistered = false;
        try { hooks.off("updateJournalEntryPage", hookId); } catch { /* best-effort cleanup */ }
      }
    };
    const finish = early => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ early, startedAt, deadlineAt });
    };
    const schedule = (early, ms) => {
      if (settled) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => finish(early), Math.max(0, ms));
    };
    const triggerWake = () => {
      if (settled || woke) return;
      woke = true;
      if (jitterMs <= 0) {
        schedule(true, 0);
        return;
      }
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0 || remaining <= jitterMs) return; // let the original deadline timer win
      schedule(true, jitterMs);
    };
    schedule(false, Math.max(0, delayMs));
    if (!hookAvailable || !layoutId || !sharedId) return;
    try {
      const id = hooks.on("updateJournalEntryPage", (page, changes, options, userId) => {
        if (settled) return;
        try {
          if (!page || typeof page !== "object") return;
          const pageId = layoutDocumentId(page);
          if (!pageId || pageId !== layoutId) return;
          if (!pageMatchesSharedParent(page, sharedId)) return;
          if (page.flags === undefined || !isPlainObject(page.flags)) return;
          if (claimsClearedOrOwnChanged(page.flags, foreignKeys, ownClaim, boardGeometryNow())) {
            triggerWake();
          }
        } catch {
          // Malformed event payloads never wake early or crash the bounded wait.
        }
      });
      if (id === null || id === undefined) throw new Error("malformed hook registration");
      hookId = id;
      hookRegistered = true;
    } catch {
      if (hookRegistered) {
        hookRegistered = false;
        try { hooks.off("updateJournalEntryPage", hookId); } catch { /* ignore */ }
      }
      hookId = null;
      return; // hook registration unavailable -> original timer remains
    }
    // Cover a release applied locally between the confirmed collision read and this subscription.
    try {
      const localFlags = layout?.flags === undefined ? {} : layout.flags;
      if (claimsClearedOrOwnChanged(localFlags, foreignKeys, ownClaim, boardGeometryNow())) {
        triggerWake();
      }
    } catch {
      // Malformed local flags keep the original timer.
    }
  });
}

function memberKey(member) {
  return `${member.kind}:${member.id}`;
}

/**
 * Validate and canonically sort optional reserved member identities. A null/undefined value
 * means an unkeyed claim (existing create/restore claims). Keyed claims are bounded, require
 * plain `{kind, id}` entries and never become dynamic flag paths.
 */
export function normalizeReservationMembers(value, maxMembers = BOARD_RESERVATION_MAX_MEMBERS) {
  const limit = Number.isInteger(maxMembers) && maxMembers > 0
    ? maxMembers : BOARD_RESERVATION_MAX_MEMBERS;
  if (value === undefined || value === null) return { ok: true, members: null };
  if (!Array.isArray(value) || !value.length || value.length > limit) {
    return { ok: false, reason: "invalidMembers" };
  }
  const seen = new Set();
  const members = [];
  for (const entry of value) {
    if (!isPlainObject(entry) || Object.keys(entry).some(key => !MEMBER_KEYS.has(key))
        || !Object.hasOwn(entry, "kind") || !Object.hasOwn(entry, "id")
        || !MEMBER_KINDS.has(entry.kind) || !isSafeTargetId(entry.id)) {
      return { ok: false, reason: "invalidMembers" };
    }
    const key = memberKey(entry);
    if (seen.has(key)) return { ok: false, reason: "invalidMembers" };
    seen.add(key);
    members.push({ kind: entry.kind, id: entry.id });
  }
  members.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return { ok: true, members };
}

/**
 * Optional bounded logical operation identity carried as record data, never as a flag path.
 * Clipboard paste/move use it to serialize same-operation writers whose member kinds are
 * disjoint; unrelated operations keep their member/geometry compatibility rules.
 */
export function normalizeReservationOperation(value) {
  if (value === undefined || value === null) return { ok: true, operation: null };
  if (typeof value !== "string" || !RESERVATION_OPERATION_RE.test(value)) {
    return { ok: false, reason: "invalidOperation" };
  }
  return { ok: true, operation: value };
}

function membersOverlap(left, right) {
  if (!left || !right) return false;
  const keys = new Set(left.map(memberKey));
  return right.some(member => keys.has(memberKey(member)));
}

function readReservationRecord(value) {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  const hasKind = Object.hasOwn(value, "kind");
  const hasMembers = Object.hasOwn(value, "members");
  const hasOperation = Object.hasOwn(value, "operation");
  if (hasMembers && !hasKind) return null;
  if (keys.length !== 3 + (hasKind ? 1 : 0) + (hasMembers ? 1 : 0)
      + (hasOperation ? 1 : 0)) return null;
  if (!keys.every(key => key === "by" || key === "at" || key === "expires"
      || (hasKind && key === "kind") || (hasMembers && key === "members")
      || (hasOperation && key === "operation"))) return null;
  if (hasKind && (typeof value.kind !== "string" || !RESERVATION_KINDS.has(value.kind))) {
    return null;
  }
  if (typeof value.by !== "string" || !value.by || value.by.length > 200) return null;
  if (!Number.isFinite(value.at) || !Number.isFinite(value.expires)) return null;
  if (value.expires <= value.at) return null;
  if (value.expires - value.at > BOARD_GEOMETRY_TTL_MS) return null;
  const kind = hasKind ? value.kind : BOARD_RESERVATION_GEOMETRY;
  let members = null;
  if (hasMembers) {
    if (kind !== BOARD_RESERVATION_MEMBERSHIP) return null;
    const normalized = normalizeReservationMembers(value.members);
    if (!normalized.ok || !normalized.members) return null;
    members = normalized.members;
  }
  let operation = null;
  if (hasOperation) {
    const normalized = normalizeReservationOperation(value.operation);
    if (!normalized.ok || !normalized.operation) return null;
    operation = normalized.operation;
  }
  // Records written before membership reservations existed carry no `kind` and are geometry.
  return {
    kind,
    by: value.by,
    at: value.at,
    expires: value.expires,
    ...(members ? { members } : {}),
    ...(operation ? { operation } : {})
  };
}

function reservationsFromFlags(flags) {
  if (!isPlainObject(flags)) return { ok: false, map: null };
  const moduleFlags = flags[MODULE_ID];
  if (moduleFlags === undefined) return { ok: true, map: null };
  if (!isPlainObject(moduleFlags)) return { ok: false, map: null };
  const map = moduleFlags[BOARD_GEOMETRY_RESERVATIONS_KEY];
  if (map === undefined) return { ok: true, map: null };
  if (!isPlainObject(map)) return { ok: false, map: null };
  return { ok: true, map };
}

function inspectReservations(
  map, ownKey, senderUserId, ownRecord, ownKind, now, ownMembers = null, ownOperation = null
) {
  const result = {
    ownConfirmed: false,
    foreignLive: false,
    foreignMalformed: false,
    expiredKeys: [],
    liveKeys: []
  };
  if (!map) return result;
  const entries = Object.entries(map);
  if (entries.length > MAX_RESERVATION_ENTRIES) {
    result.foreignMalformed = true;
    return result;
  }
  const ownMemberList = ownMembers ?? (ownRecord?.members ?? null);
  const normalizedOperation = normalizeReservationOperation(
    ownOperation ?? ownRecord?.operation ?? null
  );
  const ownLogicalOperation = normalizedOperation.ok ? normalizedOperation.operation : null;
  for (const [id, value] of entries) {
    const safeKey = RESERVATION_KEY_RE.test(id) && !FORBIDDEN_KEYS.has(id);
    const record = safeKey ? readReservationRecord(value) : null;
    if (ownKey !== null && id === ownKey) {
      if (record && record.kind === ownKind && record.expires > now) result.liveKeys.push(id);
      if (record && record.kind === ownKind
          && record.by === senderUserId
          && record.at === ownRecord.at && record.expires === ownRecord.expires
          && sameGuardValue(record.members ?? null, ownRecord.members ?? null)
          && sameGuardValue(record.operation ?? null, ownRecord.operation ?? null)
          && record.expires > now) {
        result.ownConfirmed = true;
      }
      continue;
    }
    if (!safeKey || !record) {
      result.foreignMalformed = true;
      continue;
    }
    if (record.expires <= now) {
      if (result.expiredKeys.length < MAX_EXPIRED_CLEANUP) result.expiredKeys.push(id);
      continue;
    }
    // Geometry conflicts with every live writer. Membership claims coexist when both are
    // unkeyed (existing create/restore claims) or their reserved member sets are disjoint,
    // except that one sender's same logical operation conflicts even across disjoint kinds.
    let incompatible;
    if (ownKind === BOARD_RESERVATION_GEOMETRY
        || record.kind === BOARD_RESERVATION_GEOMETRY) {
      incompatible = true;
    } else {
      const sameLogicalOperation = ownLogicalOperation !== null
        && record.operation === ownLogicalOperation
        && record.by === senderUserId;
      incompatible = sameLogicalOperation
        || membersOverlap(ownMemberList, record.members ?? null);
    }
    if (incompatible) {
      result.foreignLive = true;
      result.liveKeys.push(id);
    }
  }
  return result;
}

/** Read a fresh authoritative layout snapshot; writes still target the live embedded page. */
export async function readFreshLayoutSnapshot(shared, liveLayout, options = {}) {
  let binding = options.binding ?? null;
  let context = null;
  if (binding) {
    const verified = verifyLayoutBinding(binding, {
      ...options, shared, layout: liveLayout, requireWrite: true
    });
    if (!verified.ok) {
      return {
        ok: false,
        reason: verified.reason ?? "staleBinding",
        missing: verified.reason === "missing" || verified.reason === "missingLayout"
      };
    }
    context = verified;
  } else {
    context = captureLayoutBinding(shared, liveLayout, {
      ...options, layout: liveLayout, requireWrite: true
    });
    if (!context.ok) {
      return {
        ok: false,
        reason: context.reason ?? "invalidLayoutBinding",
        missing: context.reason === "missing" || context.reason === "missingLayout"
      };
    }
    binding = context;
  }
  const desk = context.mode === "desk";
  let live;
  let parent;
  if (desk) {
    live = context.layout;
    parent = context.layoutParent;
    if (!live || live !== liveLayout) {
      return { ok: false, reason: "staleBinding", missing: false };
    }
  } else {
    live = shared?.pages?.get?.(liveLayout?.id) ?? null;
    if (!live || (liveLayout?.id && live.id !== liveLayout.id)) {
      return { ok: false, reason: "missing", missing: true };
    }
    parent = shared;
  }
  const read = await readDirectSharedPages(parent, live.id);
  if (!read.ok) {
    return {
      ok: false,
      reason: read.reason ?? "readFailed",
      ...(read.error !== undefined ? { error: read.error } : {})
    };
  }
  if (desk) {
    const still = verifyLayoutBinding(binding, {
      ...options, shared, layout: liveLayout, requireWrite: true
    });
    if (!still.ok) {
      return { ok: false, reason: still.reason ?? "staleBinding", missing: false };
    }
  }
  if (!read.database) {
    return {
      ok: true,
      fallback: true,
      missing: false,
      system: snapshotSystem(live.system),
      flags: live.flags === undefined ? {} : cloneJson(live.flags)
    };
  }
  const target = resolveDirectPageFromRead(read, live.id, {
    expectedType: typeof live.type === "string" && live.type ? live.type : null
  });
  if (!target.ok) {
    if (target.reason === "readFailed") {
      return {
        ok: false,
        reason: "readFailed",
        ...(target.error !== undefined ? { error: target.error } : {})
      };
    }
    return { ok: false, reason: "missing", missing: true };
  }
  if (desk && target.page?.parent !== undefined && target.page?.parent !== null) {
    const parent = target.page.parent;
    const parentId = typeof parent === "string" ? parent : (parent.id ?? parent._id ?? null);
    if (parentId !== context.layoutParentId) {
      return { ok: false, reason: "staleBinding", missing: false };
    }
  }
  const snapshot = {
    ok: true,
    fallback: false,
    missing: false,
    system: snapshotSystem(target.page.system),
    flags: target.page.flags === undefined ? {} : cloneJson(target.page.flags)
  };
  freshSnapshotReads.set(snapshot, { read, page: target.page });
  return snapshot;
}

/**
 * Take the one-shot per-read page source from an immediately acquired lease.
 * Only the exact lease confirmed from that authoritative read can consume it; expired-key
 * cleanup writes, fallback reads, retries and later validations never register one.
 */
export function consumeAcquiredLayoutRead(lease) {
  if (!lease || typeof lease !== "object") return null;
  const context = acquiredLeaseReads.get(lease);
  if (!context) return null;
  acquiredLeaseReads.delete(lease);
  if (context.lease !== lease || context.snapshot !== lease.fresh) return null;
  return { read: context.read, page: context.page };
}

/** Delete only this operation's exact reservation key. */
export async function releaseBoardReservation(layout, key) {
  if (!layout || typeof layout.update !== "function"
      || typeof key !== "string" || !RESERVATION_KEY_RE.test(key)
      || FORBIDDEN_KEYS.has(key)) return false;
  try {
    const result = await layout.update({ [`${RESERVATIONS_PREFIX}.-=${key}`]: null });
    return result !== null && result !== false;
  } catch {
    return false;
  }
}

/** Geometry-named alias retained for existing board and history callers. */
export const releaseBoardGeometryReservation = releaseBoardReservation;

async function cleanupExpiredReservations(layout, keys) {
  const changes = {};
  for (const key of keys) {
    if (typeof key !== "string" || !RESERVATION_KEY_RE.test(key) || FORBIDDEN_KEYS.has(key)) continue;
    changes[`${RESERVATIONS_PREFIX}.-=${key}`] = null;
  }
  if (!Object.keys(changes).length) return;
  try { await layout.update(changes); } catch { /* best-effort bounded cleanup */ }
}

/**
 * Publish this operation's own flag only, then confirm it and absence of incompatible live claims
 * on a fresh authoritative snapshot. Retry attempts first read a fresh preflight snapshot and skip
 * publishing while an incompatible holder is live, so they do not interrupt that holder. On
 * refusal the own key is released; expired foreign keys are cleaned by exact key path only after
 * this operation's own live claim is confirmed. Membership writers coexist with each other but
 * conflict with geometry; legacy records without `kind` are geometry.
 */
export async function acquireBoardReservation(
  shared, layout, senderUserId,
  {
    preflight = false, kind = BOARD_RESERVATION_GEOMETRY, members = null, operation = null,
    preflightCheck = null, binding: providedBinding = null
  } = {}
) {
  if (kind !== BOARD_RESERVATION_GEOMETRY && kind !== BOARD_RESERVATION_MEMBERSHIP) {
    return { ok: false, reason: "invalidKind", retryable: false };
  }
  if (!layout || typeof layout.update !== "function") {
    return { ok: false, reason: "missingLayout", retryable: false };
  }
  if (typeof senderUserId !== "string" || !senderUserId) {
    return { ok: false, reason: "missingActor", retryable: false };
  }
  const normalizedMembers = normalizeReservationMembers(members);
  if (!normalizedMembers.ok) {
    return { ok: false, reason: "invalidMembers", retryable: false };
  }
  if (kind !== BOARD_RESERVATION_MEMBERSHIP && normalizedMembers.members) {
    return { ok: false, reason: "invalidMembers", retryable: false };
  }
  const normalizedOperation = normalizeReservationOperation(operation);
  if (!normalizedOperation.ok) {
    return { ok: false, reason: "invalidOperation", retryable: false };
  }
  const ownMembers = normalizedMembers.members;
  const ownOperation = normalizedOperation.operation;
  const actorUser = actorUserFor(senderUserId);
  const bindingState = providedBinding
    ?? captureLayoutBinding(shared, layout, { user: actorUser, requireWrite: true });
  if (!bindingState.ok) {
    return {
      ok: false,
      reason: bindingState.reason === "staleBinding" ? "stale" : (bindingState.reason ?? "invalidLayoutBinding"),
      retryable: false
    };
  }
  if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
    return { ok: false, reason: "stale", retryable: false };
  }
  const localContainer = reservationsFromFlags(
    layout.flags === undefined ? {} : layout.flags
  );
  if (!localContainer.ok) {
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  const key = newReservationKey();
  if (preflight) {
    const preflightFresh = await readFreshLayoutSnapshot(shared, layout, { binding: bindingState });
    if (!preflightFresh.ok) {
      return { ok: false, reason: preflightFresh.reason ?? "freshReadFailed", retryable: false };
    }
    const preflightParsed = reservationsFromFlags(
      preflightFresh.flags === undefined ? {} : preflightFresh.flags
    );
    if (!preflightParsed.ok) {
      return { ok: false, reason: "malformedFlags", retryable: false };
    }
    const preflightInspection = inspectReservations(
      preflightParsed.map, null, senderUserId, null, kind, boardGeometryNow(), ownMembers,
      ownOperation
    );
    if (preflightInspection.foreignMalformed) {
      return { ok: false, reason: "malformedFlags", retryable: false };
    }
    if (preflightInspection.foreignLive) {
      return conflictResult(preflightInspection.liveKeys);
    }
    if (typeof preflightCheck === "function") {
      const blocked = await preflightCheck({
        fresh: preflightFresh,
        freshSystem: preflightFresh.system ?? {},
        freshFlags: preflightFresh.flags ?? {}
      });
      if (blocked) return blocked;
    }
  }
  const now = boardGeometryNow();
  const record = {
    kind, by: senderUserId, at: now, expires: now + BOARD_GEOMETRY_TTL_MS,
    ...(ownMembers ? { members: ownMembers } : {}),
    ...(ownOperation ? { operation: ownOperation } : {})
  };
  const release = () => releaseBoardGeometryReservation(layout, key);
  const completeLease = async (snapshot, inspection) => {
    if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
      await release();
      return { ok: false, reason: "stale", retryable: false };
    }
    let cleanupWrite = false;
    if (inspection.expiredKeys.length) {
      await cleanupExpiredReservations(layout, inspection.expiredKeys);
      cleanupWrite = true;
    }
    if (boardGeometryNow() >= record.expires) {
      await release();
      return { ok: false, reason: "reservationExpired", retryable: true };
    }
    const lease = {
      ok: true,
      kind,
      key,
      releasePath: `${RESERVATIONS_PREFIX}.-=${key}`,
      record,
      fresh: snapshot,
      expires: record.expires
    };
    const freshRead = freshSnapshotReads.get(snapshot);
    leaseBindingSnapshots.set(lease, bindingState);
    if (!cleanupWrite && freshRead && freshRead.read && freshRead.page) {
      acquiredLeaseReads.set(lease, {
        lease, snapshot, read: freshRead.read, page: freshRead.page
      });
    }
    return lease;
  };
  if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
    return { ok: false, reason: "stale", retryable: false };
  }
  let published;
  try {
    published = await layout.update({ [`${RESERVATIONS_PREFIX}.${key}`]: record });
  } catch (error) {
    await release();
    throw error;
  }
  if (published === null || published === false) {
    await release();
    return { ok: false, reason: "reservationRejected", retryable: false };
  }
  const fresh = await readFreshLayoutSnapshot(shared, layout, { binding: bindingState });
  if (!fresh.ok) {
    await release();
    return { ok: false, reason: fresh.reason ?? "freshReadFailed", retryable: false };
  }
  const parsed = reservationsFromFlags(fresh.flags === undefined ? {} : fresh.flags);
  if (!parsed.ok) {
    // A malformed container cannot contain a confirmed own key; preserve foreign data untouched.
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  const inspected = inspectReservations(
    parsed.map, key, senderUserId, record, kind, boardGeometryNow(), ownMembers, ownOperation
  );
  if (inspected.foreignMalformed) {
    await release();
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  if (!inspected.ownConfirmed) {
    await release();
    return { ok: false, reason: "reservationNotConfirmed", retryable: true };
  }
  if (inspected.foreignLive) {
    const lowestKey = [...inspected.liveKeys].sort()[0];
    if (lowestKey !== key) {
      await release();
      return conflictResult(inspected.liveKeys.filter(id => id !== key));
    }
    // Keep the pending claim briefly without extending its TTL, then re-read for sole
    // confirmed ownership after other contenders have had a chance to withdraw. The settle
    // timer wakes early only when the known incompatible foreign claims clear or this matching
    // own claim changes; the renewed fresh read still decides ownership.
    const foreignKeys = inspected.liveKeys.filter(id => id !== key);
    const hold = await waitForReservationWake({
      shared, layout, foreignKeys,
      ownClaim: { key, senderUserId, record, kind },
      delayMs: BOARD_GEOMETRY_HOLD_SETTLE_MS, jitterMs: 0,
      layoutParentId: bindingState.mode === "desk"
        ? bindingState.layoutParentId : layoutDocumentId(shared)
    });
    const inspectRenewed = async () => {
      const renewed = await readFreshLayoutSnapshot(shared, layout, { binding: bindingState });
      if (!renewed.ok) {
        await release();
        return {
          done: { ok: false, reason: renewed.reason ?? "freshReadFailed", retryable: false }
        };
      }
      const renewedParsed = reservationsFromFlags(
        renewed.flags === undefined ? {} : renewed.flags
      );
      if (!renewedParsed.ok) {
        return { done: { ok: false, reason: "malformedFlags", retryable: false } };
      }
      const reinspected = inspectReservations(
        renewedParsed.map, key, senderUserId, record, kind, boardGeometryNow(), ownMembers,
        ownOperation
      );
      if (reinspected.foreignMalformed) {
        await release();
        return { done: { ok: false, reason: "malformedFlags", retryable: false } };
      }
      if (!reinspected.ownConfirmed) {
        await release();
        return { done: { ok: false, reason: "reservationNotConfirmed", retryable: true } };
      }
      return { renewed, reinspected };
    };
    let outcome = await inspectRenewed();
    if (outcome.done) return outcome.done;
    if (outcome.reinspected.foreignLive) {
      if (hold.early) {
        // A stale early wake still saw conflict. Do not issue further event-driven reads; wait
        // out the original hold deadline, then perform the one normal fresh recheck.
        const remaining = Math.max(0, hold.deadlineAt - Date.now());
        if (remaining > 0) await waitMs(remaining);
        outcome = await inspectRenewed();
        if (outcome.done) return outcome.done;
      }
      if (outcome.reinspected.foreignLive) {
        await release();
        return conflictResult(outcome.reinspected.liveKeys.filter(id => id !== key));
      }
    }
    return completeLease(outcome.renewed, outcome.reinspected);
  }
  return completeLease(fresh, inspected);
}

/** Geometry reservation wrapper kept for board and history callers. */
export function acquireBoardGeometryReservation(shared, layout, senderUserId, options = {}) {
  return acquireBoardReservation(shared, layout, senderUserId, {
    ...options, kind: BOARD_RESERVATION_GEOMETRY
  });
}

/** Membership reservation used by direct note creation and restore. */
export function acquireBoardMembershipReservation(shared, layout, senderUserId, options = {}) {
  return acquireBoardReservation(shared, layout, senderUserId, {
    ...options, kind: BOARD_RESERVATION_MEMBERSHIP
  });
}

/**
 * Bounded common retry loop for both reservation kinds. Withdrawn attempts preflight before
 * publishing again so an active incompatible holder is never interrupted.
 */
export async function acquireBoardReservationWithRetry(
  shared, layout, senderUserId,
  {
    kind = BOARD_RESERVATION_GEOMETRY, maxAttempts, members = null, operation = null,
    preflightCheck = null, binding = null
  } = {}
) {
  const limit = Number.isInteger(maxAttempts) && maxAttempts > 0
    ? Math.min(maxAttempts, BOARD_GEOMETRY_MAX_ATTEMPTS) : BOARD_GEOMETRY_MAX_ATTEMPTS;
  const acquire = options => acquireBoardReservation(shared, layout, senderUserId, {
    ...options, kind, members, operation, preflightCheck, binding
  });
  let lease = await acquire({ preflight: false });
  let attempt = 0;
  while (true) {
    if (lease.ok) return lease;
    if (!lease.retryable || attempt + 1 >= limit) return lease;
    lease = await retryBoardReservationAfterConflict({
      attempt, shared, layout, failure: lease, acquire
    });
    attempt += 1;
  }
}

/**
 * Bounded contention backoff; jitter only spaces retries before a fresh preflight.
 * Kept for the expiry path and callers without a confirmed collision context.
 */
export async function waitBoardGeometryBackoff(attempt) {
  const delay = boardGeometryRetryDelay(attempt, randomRetryJitter());
  await waitMs(delay);
}

/**
 * Wait one bounded backoff before the next preflighted attempt. Only a confirmed collision
 * failure carries known incompatible foreign claims; those wait on the exact layout hook and
 * wake early once every known claim clears, after the same bounded random jitter. A stale early
 * wake probes once; if that fresh preflight still reports conflict, it falls back to the original
 * wait deadline and then performs the normal preflighted retry without spending an extra retry.
 */
export async function retryBoardReservationAfterConflict({
  attempt = 0, shared, layout, failure = null, acquire
} = {}) {
  const jitter = randomRetryJitter();
  const delay = boardGeometryRetryDelay(attempt, jitter);
  const deadlineAt = Date.now() + delay;
  const foreignKeys = failure && typeof failure === "object"
    ? conflictForeignKeys.get(failure) ?? null : null;
  let early = false;
  if (foreignKeys?.length) {
    let layoutParentId = null;
    try {
      const context = captureLayoutBinding(shared, layout, { user: globalThis.game?.user });
      if (context.ok) {
        layoutParentId = context.mode === "desk" ? context.layoutParentId : layoutDocumentId(shared);
      }
    } catch {
      layoutParentId = null;
    }
    const wake = await waitForReservationWake({
      shared, layout, foreignKeys, ownClaim: null, delayMs: delay, jitterMs: jitter,
      layoutParentId
    });
    early = wake.early;
  } else {
    await waitMs(delay);
  }
  if (typeof acquire !== "function") {
    return { ok: false, reason: "missingAcquire", retryable: false };
  }
  if (early) {
    const probe = await acquire({ preflight: true });
    if (probe?.ok === true || probe?.retryable !== true || probe?.reason !== "conflict") {
      return probe;
    }
    // Stale event/local cache: wait out the original deadline with no further early reads, then
    // let the normal preflighted retry below consume this attempt exactly once.
    const remaining = Math.max(0, deadlineAt - Date.now());
    if (remaining > 0) await waitMs(remaining);
  }
  return acquire({ preflight: true });
}

/** True when the fresh flags still carry this operation's exact key of the requested kind. */
export function hasBoardReservation(flags, key, kind = null) {
  if (typeof key !== "string" || !RESERVATION_KEY_RE.test(key) || FORBIDDEN_KEYS.has(key)) {
    return false;
  }
  const parsed = reservationsFromFlags(flags === undefined ? {} : flags);
  if (!parsed.ok || !parsed.map || !Object.hasOwn(parsed.map, key)) return false;
  if (kind === null) return true;
  const record = readReservationRecord(parsed.map[key]);
  return !!record && record.kind === kind;
}

/** Geometry-named alias retained for existing board and history callers. */
export function hasBoardGeometryReservation(flags, key) {
  return hasBoardReservation(flags, key, BOARD_RESERVATION_GEOMETRY);
}

/** Membership-named alias. */
export function hasBoardMembershipReservation(flags, key) {
  return hasBoardReservation(flags, key, BOARD_RESERVATION_MEMBERSHIP);
}

/**
 * Re-read a fresh snapshot and confirm this lease is still live and of the right kind before a
 * later write. Expired or removed claims refuse. Late contenders that publish afterwards cannot
 * enter while this key remains live, so the caller rechecks the authoritative destination/card.
 */
function validateLeaseRecord(lease) {
  if (!lease || !isPlainObject(lease.record)
      || typeof lease.key !== "string" || !RESERVATION_KEY_RE.test(lease.key)
      || FORBIDDEN_KEYS.has(lease.key)) {
    return { ok: false, reason: "missingLease", retryable: false };
  }
  const kind = lease.kind ?? lease.record.kind ?? BOARD_RESERVATION_GEOMETRY;
  if (kind !== BOARD_RESERVATION_GEOMETRY && kind !== BOARD_RESERVATION_MEMBERSHIP) {
    return { ok: false, reason: "invalidKind", retryable: false };
  }
  if (kind !== BOARD_RESERVATION_MEMBERSHIP && lease.record.members !== undefined) {
    return { ok: false, reason: "invalidMembers", retryable: false };
  }
  if (kind === BOARD_RESERVATION_MEMBERSHIP && lease.record.members !== undefined) {
    const normalized = normalizeReservationMembers(lease.record.members);
    if (!normalized.ok || !normalized.members) {
      return { ok: false, reason: "invalidMembers", retryable: false };
    }
  }
  const operation = normalizeReservationOperation(lease.record.operation ?? null);
  if (!operation.ok) {
    return { ok: false, reason: "invalidOperation", retryable: false };
  }
  if (boardGeometryNow() >= lease.expires) {
    return { ok: false, reason: "reservationExpired", retryable: true };
  }
  return { ok: true, kind };
}

/**
 * Verify this lease against an already-fresh detached layout snapshot. This reuses one
 * authoritative read per validation phase instead of issuing another full layout read.
 */
export function verifyBoardReservationSnapshot(lease, fresh) {
  const validated = validateLeaseRecord(lease);
  if (!validated.ok) return validated;
  const kind = validated.kind;
  const parsed = reservationsFromFlags(fresh?.flags === undefined ? {} : fresh.flags);
  if (!parsed.ok) return { ok: false, reason: "malformedFlags", retryable: false };
  const inspected = inspectReservations(
    parsed.map, lease.key, lease.record.by, lease.record, kind, boardGeometryNow()
  );
  if (inspected.foreignMalformed) {
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  if (!inspected.ownConfirmed) {
    return { ok: false, reason: "reservationNotConfirmed", retryable: true };
  }
  // A contender that publishes after this lease was confirmed cannot enter while our own key
  // remains live; it withdraws (or waits out our claim). The holder keeps its confirmed lease
  // and still rechecks the authoritative destination/card in the caller before writing.
  if (boardGeometryNow() >= lease.expires) {
    return { ok: false, reason: "reservationExpired", retryable: true };
  }
  return { ok: true, reason: null, fresh };
}

export async function verifyBoardReservation(shared, layout, lease) {
  const validated = validateLeaseRecord(lease);
  if (!validated.ok) return validated;
  const binding = leaseBindingSnapshots.get(lease) ?? null;
  const fresh = await readFreshLayoutSnapshot(shared, layout, binding ? { binding } : {});
  if (!fresh.ok) {
    return {
      ok: false,
      reason: fresh.reason ?? "freshReadFailed",
      retryable: false,
      missing: fresh.missing === true
    };
  }
  return verifyBoardReservationSnapshot(lease, fresh);
}

/** True when every keyed board-patch path has its planned value in the fresh system. */
export function boardPatchPersisted(system, patch) {
  if (!isPlainObject(system) || !isPlainObject(patch)) return false;
  for (const [path, desired] of Object.entries(patch)) {
    const parts = path.split(".");
    const last = parts.at(-1) ?? "";
    if (last.startsWith("-=")) {
      const id = last.slice(2);
      let map = system;
      for (const part of parts.slice(0, -1)) {
        map = isPlainObject(map) && Object.hasOwn(map, part) ? map[part] : undefined;
      }
      if (!isPlainObject(map) || Object.hasOwn(map, id)) return false;
      continue;
    }
    let node = system;
    for (const part of parts) {
      if (!isPlainObject(node) || !Object.hasOwn(node, part)) {
        node = undefined;
        break;
      }
      node = node[part];
    }
    if (!sameGuardValue(node, desired)) return false;
  }
  return true;
}

/** Board geometry history replay covers board creation/deletion and x/y/width/height changes. */
export function historyTouchesBoardGeometry(changes) {
  if (!Array.isArray(changes)) return false;
  const geometryFields = new Set(["x", "y", "width", "height"]);
  for (const item of changes) {
    if (!item || item.target !== "layout" || typeof item.path !== "string") continue;
    let path = item.path;
    if (path.startsWith("layout.")) path = path.slice("layout.".length);
    const parts = path.split(".");
    if (parts[0] !== "subBoards") continue;
    if (parts.length <= 2) return true;
    if (parts.length === 3 && geometryFields.has(parts[2])) return true;
  }
  return false;
}
