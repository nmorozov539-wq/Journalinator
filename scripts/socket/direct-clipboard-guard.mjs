/**
 * Shared guard helpers for direct shared clipboard writes.
 *
 * Paste/publication can touch several pages before one keyed layout update; move is a single
 * layout update that still must not race a board geometry writer or another member gesture.
 * Both acquire one short-lived reservation on the live layout page, validate the intended write
 * against one detached fresh authoritative snapshot per validation phase, then release only their
 * own claim in `finally` unless the final layout write already removed it atomically.
 *
 * Reservation records may carry a bounded logical operation identity (data, never a flag path)
 * so same-sender paste/move operations conflict even when their member kinds are disjoint.
 * Member claims remain bounded; an exceptionally large legitimate member list falls back to one
 * conservative exclusive geometry reservation instead of rejecting a supported batch.
 *
 * Fresh page reads reuse the layout query's returned source set when the backend ignores the
 * embedded-parent id filter (real Foundry returns every shared page for any query). Raw indexed
 * sources are hydrated lazily only for requested ids; missing ids use bounded one-off fallbacks
 * only when the backend returns just the requested page. Snapshots are scoped to one validation
 * phase and never cached across operations or phases.
 */

import { LINK_STORAGE_FIELDS, LINK_STORAGE_VERSION } from "../board/link-store.mjs";
import { MODULE_ID, isObject } from "./core.mjs";
import {
  BOARD_RESERVATION_GEOMETRY, BOARD_RESERVATION_MEMBERSHIP, BOARD_RESERVATION_MAX_MEMBERS,
  acquireBoardReservationWithRetry, boardGeometryNow, consumeAcquiredLayoutRead,
  normalizeReservationMembers, normalizeReservationOperation, releaseBoardReservation
} from "./direct-board-guard.mjs";
import { readDirectSharedPages, resolveDirectPageFromRead } from "./direct-page-read.mjs";
import {
  LAYOUT_TYPE, canWriteLayoutPage, captureLayoutBinding, deskBindingDeclared,
  verifyLayoutBinding
} from "../store/desk-binding.mjs";
import { getContainerIds } from "../store/containers.mjs";

const MAX_GUARD_MEMBERS = 4096;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const NOTE_TYPE = `${MODULE_ID}.note`;
const INVENTORY_PROBE_BASE = "0000000000000000";

function documentParent(document) {
  const ids = [];
  let present = false;
  for (const parent of [document?.parent, document?.entry]) {
    if (parent === undefined || parent === null) continue;
    present = true;
    let id = null;
    if (typeof parent === "string") id = parent || null;
    else if (typeof parent === "object") {
      const idValue = typeof parent.id === "string" && parent.id ? parent.id : null;
      const raw = typeof parent._id === "string" && parent._id ? parent._id : null;
      if (idValue && raw && idValue !== raw) return { present: true, id: null, valid: false };
      id = idValue ?? raw;
    }
    if (!id) return { present: true, id: null, valid: false };
    ids.push(id);
  }
  if (!present) return { present: false, id: null, valid: true };
  if (!ids.length || !ids.every(id => id === ids[0])) {
    return { present: true, id: null, valid: false };
  }
  return { present: true, id: ids[0], valid: true };
}

function parentMatches(document, expectedParentId) {
  const parent = documentParent(document);
  return parent.valid && (!parent.present || parent.id === expectedParentId);
}

function validOwnershipGrant(document) {
  const ownership = document?.ownership;
  if (ownership === undefined || ownership === null) return true;
  if (!isObject(ownership)) return false;
  const proto = Object.getPrototypeOf(ownership);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(ownership).every(value =>
    typeof value === "number" && Number.isInteger(value)
    && value >= -1 && value <= 3);
}

function validateInventoryEntry(id, raw, page, expectedParentId) {
  if (!raw && !page) return { ok: false, reason: "malformedInventory" };
  if (raw) {
    if (raw._id !== id) return { ok: false, reason: "malformedInventory" };
    if (raw.id !== undefined && raw.id !== id) return { ok: false, reason: "malformedInventory" };
  }
  if (page) {
    const idValue = typeof page.id === "string" && page.id ? page.id : null;
    const underscore = typeof page._id === "string" && page._id ? page._id : null;
    if (idValue && underscore && idValue !== underscore) {
      return { ok: false, reason: "malformedInventory" };
    }
    if ((idValue ?? underscore) !== id) return { ok: false, reason: "malformedInventory" };
  }
  const source = raw ?? page;
  const type = source?.type;
  if (typeof type !== "string" || !type) return { ok: false, reason: "malformedInventory" };
  if (!validOwnershipGrant(source)) return { ok: false, reason: "malformedGrant" };
  if (page && page !== source && !validOwnershipGrant(page)) {
    return { ok: false, reason: "malformedGrant" };
  }
  if (!parentMatches(source, expectedParentId)) {
    return { ok: false, reason: "malformedInventory" };
  }
  if (page && page !== source && !parentMatches(page, expectedParentId)) {
    return { ok: false, reason: "malformedInventory" };
  }
  return { ok: true, type };
}

function probeInventoryId(ids, liveIds, returnedIds) {
  const used = new Set([
    ids.shared, ids.history, ids.private, ids.layoutPage, ids.activityPage, ids.historyPage,
    ...liveIds, ...returnedIds
  ]);
  if (!used.has(INVENTORY_PROBE_BASE)) return INVENTORY_PROBE_BASE;
  for (let index = 0; index < 256; index += 1) {
    const candidate = `${INVENTORY_PROBE_BASE.slice(0, 15)}${String.fromCharCode(65 + (index % 26))}`;
    if (!used.has(candidate)) return candidate;
  }
  return `JNProbeMissing${Date.now().toString(36)}`.slice(0, 32);
}

/**
 * True only for a raw note source whose link fields are provably empty defaults. Missing system
 * data, malformed fields, version 1 without a map, any link/map entry, any tombstone or migration
 * are ambiguous and still hydrate.
 */
export function rawNoteLinksClearlyEmpty(raw) {
  if (!isObject(raw) || Array.isArray(raw)) return false;
  if (raw.type !== `${MODULE_ID}.note`) return false;
  const system = raw.system;
  if (!isObject(system) || Array.isArray(system)) return false;
  const proto = Object.getPrototypeOf(system);
  if (proto !== Object.prototype && proto !== null) return false;
  const links = system.links;
  if (links !== undefined && (!Array.isArray(links) || links.length > 0)) return false;
  const version = system[LINK_STORAGE_FIELDS.version];
  if (version !== undefined
      && version !== LINK_STORAGE_VERSION.LEGACY
      && version !== LINK_STORAGE_VERSION.KEYED) return false;
  const map = system[LINK_STORAGE_FIELDS.map];
  if (map !== undefined) {
    if (!isObject(map) || Array.isArray(map) || Object.keys(map).length > 0) return false;
  } else if (version === LINK_STORAGE_VERSION.KEYED) {
    return false;
  }
  const tombstones = system[LINK_STORAGE_FIELDS.tombstones];
  if (tombstones !== undefined) {
    if (!isObject(tombstones) || Array.isArray(tombstones)
        || Object.keys(tombstones).length > 0) return false;
  }
  const migration = system[LINK_STORAGE_FIELDS.migration];
  if (migration !== undefined && migration !== null) return false;
  return true;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function snapshotSystem(page) {
  let system = page?.system;
  if (typeof system?.toObject === "function") system = system.toObject();
  else if (system === undefined && typeof page?.toObject === "function") {
    system = page.toObject()?.system;
  }
  return cloneJson(system ?? {});
}

function snapshotFlags(page) {
  let flags = page?.flags;
  if (typeof flags?.toObject === "function") flags = flags.toObject();
  else if (flags === undefined && typeof page?.toObject === "function") {
    flags = page.toObject()?.flags;
  }
  return cloneJson(flags ?? {});
}

function pageIdOf(page) {
  const id = page?.id ?? page?._id;
  return typeof id === "string" && id ? id : null;
}

/** Detached plain snapshot used only for fresh validation, never for writes. */
function snapshotPage(page, id) {
  if (!page) return null;
  let source = null;
  if (typeof page.toObject === "function") {
    try { source = page.toObject(); } catch { source = null; }
  }
  return {
    id: pageIdOf(page) ?? id,
    type: page.type ?? source?.type ?? null,
    flags: snapshotFlags(page),
    system: snapshotSystem(page)
  };
}

function createClipboardSnapshot({
  layoutSnapshot, sources, complete, fallback, shared, layoutId, split = false
}) {
  const rawSources = sources?.raw instanceof Map ? sources.raw : new Map();
  const pageEntries = sources?.pages instanceof Map ? sources.pages : new Map();
  const resolved = new Map();
  if (layoutId && layoutSnapshot && !split) resolved.set(layoutId, layoutSnapshot);
  let backendComplete = complete === true;
  const noteType = `${MODULE_ID}.note`;
  const pageIds = [];
  for (const id of Array.isArray(sources?.ids) ? sources.ids : []) {
    if (split && id === layoutId) continue;
    const raw = rawSources.get(id);
    const page = pageEntries.get(id);
    const type = raw?.type ?? page?.type;
    if (type === noteType) pageIds.push(id);
  }

  function resolveKnown(id) {
    const target = resolveDirectPageFromRead(sources, id,
      split ? { expectedType: noteType } : {});
    if (!target.ok) {
      if (target.reason === "missing") {
        resolved.set(id, null);
        return { ok: true };
      }
      return {
        ok: false, reason: "readFailed",
        ...(target.error !== undefined ? { error: target.error } : {})
      };
    }
    if (split) {
      if (!parentMatches(target.page, shared?.id) || !validOwnershipGrant(target.page)) {
        return { ok: false, reason: "readFailed" };
      }
    }
    resolved.set(id, snapshotPage(target.page, id));
    return { ok: true };
  }

  async function ensurePages(ids) {
    const list = [];
    const seen = new Set();
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id === "string" && id && !seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    const missing = [];
    for (const id of list) {
      if (split && id === layoutId) {
        resolved.set(id, null);
        continue;
      }
      if (resolved.has(id)) continue;
      if (fallback) {
        resolved.set(id, snapshotPage(shared?.pages?.get?.(id) ?? null, id));
      } else if (rawSources.has(id) || pageEntries.has(id)) {
        const outcome = resolveKnown(id);
        if (!outcome.ok) return outcome;
      } else if (backendComplete) {
        resolved.set(id, null);
      } else {
        missing.push(id);
      }
    }
    for (const id of missing) {
      if (resolved.has(id)) continue;
      if (rawSources.has(id) || pageEntries.has(id)) {
        const outcome = resolveKnown(id);
        if (!outcome.ok) return outcome;
        continue;
      }
      if (backendComplete) {
        resolved.set(id, null);
        continue;
      }
      const batch = await readDirectSharedPages(shared, id);
      if (!batch.ok) {
        return {
          ok: false, reason: "readFailed",
          ...(batch.error !== undefined ? { error: batch.error } : {})
        };
      }
      if (!batch.database) {
        // The layout read had a database reader; a vanished reader must fail closed instead of
        // falling back to stale live embedded pages.
        return { ok: false, reason: "readFailed" };
      }
      for (const [candidateId, source] of batch.raw) {
        if (!rawSources.has(candidateId) && !pageEntries.has(candidateId)) {
          rawSources.set(candidateId, source);
        }
      }
      for (const [candidateId, page] of batch.pages) {
        if (!rawSources.has(candidateId) && !pageEntries.has(candidateId)) {
          pageEntries.set(candidateId, page);
        }
      }
      // A filter-honoring backend may still answer broadly on one fallback; index it once.
      if (batch.count > 1 || batch.ids.some(candidateId => candidateId !== id)) {
        backendComplete = true;
      }
      const outcome = resolveKnown(id);
      if (!outcome.ok) return outcome;
    }
    return { ok: true };
  }

  function get(id) {
    return typeof id === "string" ? resolved.get(id) ?? null : null;
  }

  async function mapFor(ids) {
    const ensured = await ensurePages(ids);
    if (!ensured.ok) return ensured;
    const pages = new Map();
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id !== "string" || !id || pages.has(id)) continue;
      const page = resolved.get(id) ?? null;
      if (page) pages.set(id, page);
    }
    return { ok: true, pages };
  }

  const snapshot = {
    layout: layoutSnapshot,
    system: layoutSnapshot.system,
    flags: layoutSnapshot.flags,
    complete: complete === true,
    fallback: fallback === true,
    pageIds,
    ensurePages,
    get,
    mapFor
  };
  // Per-read raw sources stay available for later targeted clipboard work but are deliberately
  // non-enumerable so they never spread into replies or serialized data.
  Object.defineProperty(snapshot, "rawPages", {
    value: rawSources, enumerable: false, writable: false, configurable: false
  });
  return snapshot;
}

/**
 * Read the fresh layout and the detached page set returned by the same database query.
 *
 * On real Foundry the embedded-parent query returns all shared sources even when filtering by the
 * layout id, so requested note pages are hydrated lazily from that one result and absent ids are
 * final. On a filter-honoring backend only the layout page arrives first; `ensurePages` performs
 * at most one bounded individual fallback per missing requested id and reuses it within this
 * phase.
 */
function deskSnapshotFailure(reason, extra = {}) {
  return { ok: false, reason, missing: false, ...extra };
}

/**
 * Desk worlds keep the layout in the registered desk parent and notes/activity in the notes
 * parent. Read the notes inventory with the real activity page as the sibling-query sentinel,
 * validate that the answer is complete against both the cached live inventory and the returned
 * identities/types, then read the desk layout separately and verify the binding again. A filtered
 * or ambiguous answer fails closed; the desk read is never treated as a note inventory.
 */
async function readFreshDeskClipboardSnapshot(shared, layout) {
  const ids = getContainerIds();
  if (!deskBindingDeclared(ids)) return deskSnapshotFailure("missingDeskBinding");
  const layoutId = layout?.id;
  if (typeof layoutId !== "string" || !layoutId || layoutId !== ids.layoutPage) {
    return deskSnapshotFailure("missingLayout", { missing: true });
  }
  if (typeof ids.shared !== "string" || !ids.shared
      || typeof ids.activityPage !== "string" || !ids.activityPage) {
    return deskSnapshotFailure("invalidContainers");
  }
  if (!shared || typeof shared !== "object" || shared.id !== ids.shared) {
    return deskSnapshotFailure("staleBinding");
  }
  const user = globalThis.game?.user ?? null;
  const binding = captureLayoutBinding(shared, layout, {
    ids, user, requireWrite: true
  });
  if (!binding.ok) {
    return deskSnapshotFailure(binding.reason ?? "invalidLayoutBinding");
  }
  if (binding.mode !== "desk" || binding.layout !== layout) {
    return deskSnapshotFailure("staleBinding");
  }
  const liveActivity = shared.pages?.get?.(ids.activityPage) ?? null;
  if (!liveActivity || typeof liveActivity !== "object") {
    return deskSnapshotFailure("missingActivitySentinel");
  }
  const liveActivityId = liveActivity.id ?? liveActivity._id ?? null;
  if (liveActivityId !== ids.activityPage || liveActivity.type !== ACTIVITY_TYPE
      || !parentMatches(liveActivity, ids.shared) || !validOwnershipGrant(liveActivity)) {
    return deskSnapshotFailure("malformedInventory");
  }

  const livePages = [...(shared.pages?.values?.() ?? [])];
  const liveIds = new Map();
  for (const live of livePages) {
    const id = live?.id ?? live?._id ?? null;
    if (typeof id !== "string" || !id) return deskSnapshotFailure("malformedInventory");
    const idValue = typeof live.id === "string" ? live.id : null;
    const underscore = typeof live._id === "string" ? live._id : null;
    if (idValue && underscore && idValue !== underscore) {
      return deskSnapshotFailure("malformedInventory");
    }
    if (liveIds.has(id)) return deskSnapshotFailure("ambiguousInventory");
    if (typeof live.type !== "string" || !live.type) {
      return deskSnapshotFailure("malformedInventory");
    }
    if (!parentMatches(live, ids.shared)) return deskSnapshotFailure("malformedInventory");
    liveIds.set(id, live);
  }
  const liveIdsList = [...liveIds.keys()];

  let notesRead = await readDirectSharedPages(shared, ids.activityPage);
  if (!notesRead.ok) {
    return deskSnapshotFailure("readFailed",
      notesRead.error !== undefined ? { error: notesRead.error } : {});
  }
  if (!notesRead.database) return deskSnapshotFailure("readFailed");
  if (notesRead.count !== notesRead.ids.length) {
    return deskSnapshotFailure("ambiguousInventory");
  }
  const onlySentinel = notesRead.ids.length === 1
    && notesRead.ids[0] === ids.activityPage;
  if (onlySentinel) {
    // A filter-honoring backend answers an activity-id query with exactly that page, which is
    // indistinguishable from a genuinely empty notes parent without a second probe. A broad
    // backend ignores the id filter, so a known-absent probe returns the same siblings and proves
    // the empty inventory is complete rather than filtered.
    const probeId = probeInventoryId(ids, liveIdsList, notesRead.ids);
    const probeRead = await readDirectSharedPages(shared, probeId);
    if (!probeRead.ok) {
      return deskSnapshotFailure("readFailed",
        probeRead.error !== undefined ? { error: probeRead.error } : {});
    }
    if (!probeRead.database || probeRead.count !== probeRead.ids.length
        || !probeRead.ids.includes(ids.activityPage)) {
      return deskSnapshotFailure("filteredInventory");
    }
    notesRead = probeRead;
  }

  const returned = new Map();
  for (const id of notesRead.ids) {
    if (typeof id !== "string" || !id || returned.has(id)) {
      return deskSnapshotFailure("ambiguousInventory");
    }
    const raw = notesRead.raw.get(id) ?? null;
    const page = notesRead.pages.get(id) ?? null;
    const checked = validateInventoryEntry(id, raw, page, ids.shared);
    if (!checked.ok) return deskSnapshotFailure(checked.reason);
    returned.set(id, checked);
  }
  const sentinel = resolveDirectPageFromRead(notesRead, ids.activityPage, {
    expectedType: ACTIVITY_TYPE
  });
  if (!sentinel.ok) {
    return deskSnapshotFailure(sentinel.reason === "readFailed"
      ? "readFailed" : "malformedInventory",
    sentinel.error !== undefined ? { error: sentinel.error } : {});
  }
  const sentinelEntry = returned.get(ids.activityPage);
  if (!sentinelEntry || sentinelEntry.type !== ACTIVITY_TYPE
      || !parentMatches(sentinel.page, ids.shared)) {
    return deskSnapshotFailure("malformedInventory");
  }
  for (const [id, live] of liveIds) {
    const fresh = returned.get(id);
    if (!fresh) return deskSnapshotFailure("incompleteInventory");
    if (fresh.type !== live.type) return deskSnapshotFailure("ambiguousInventory");
  }
  const shadowEntry = returned.get(layoutId);
  if (shadowEntry && shadowEntry.type !== LAYOUT_TYPE) {
    return deskSnapshotFailure("malformedInventory");
  }

  const deskRead = await readDirectSharedPages(binding.layoutParent, layoutId);
  if (!deskRead.ok) {
    return deskSnapshotFailure("readFailed",
      deskRead.error !== undefined ? { error: deskRead.error } : {});
  }
  if (!deskRead.database) return deskSnapshotFailure("readFailed");
  if (deskRead.count !== deskRead.ids.length) {
    return deskSnapshotFailure("ambiguousInventory");
  }
  const deskTarget = resolveDirectPageFromRead(deskRead, layoutId, {
    expectedType: LAYOUT_TYPE
  });
  if (!deskTarget.ok) {
    if (deskTarget.reason === "readFailed") {
      return deskSnapshotFailure("readFailed",
        deskTarget.error !== undefined ? { error: deskTarget.error } : {});
    }
    return deskSnapshotFailure(deskTarget.reason === "missing" ? "missing" : "malformedLayout",
      { missing: deskTarget.reason === "missing" });
  }
  if (!parentMatches(deskTarget.page, binding.layoutParentId)
      || !validOwnershipGrant(deskTarget.page)) {
    return deskSnapshotFailure("malformedLayout");
  }
  if (!canWriteLayoutPage(deskTarget.page, binding.layoutParent, user)) {
    return deskSnapshotFailure("notAuthorized");
  }
  if (!verifyLayoutBinding(binding, {
    shared, layout, user, requireWrite: true
  }).ok) {
    return deskSnapshotFailure("staleBinding");
  }

  const filteredRead = {
    ...notesRead,
    ids: notesRead.ids.filter(id => id !== layoutId),
    raw: new Map([...notesRead.raw].filter(([id]) => id !== layoutId)),
    pages: new Map([...notesRead.pages].filter(([id]) => id !== layoutId))
  };
  const snapshot = createClipboardSnapshot({
    layoutSnapshot: snapshotPage(deskTarget.page, layoutId),
    sources: filteredRead,
    complete: true,
    fallback: false,
    shared,
    layoutId,
    split: true
  });
  return Object.assign(snapshot, { ok: true, missing: false });
}

export async function readFreshClipboardSnapshot(shared, layout) {
  if (deskBindingDeclared()) return readFreshDeskClipboardSnapshot(shared, layout);
  const layoutId = layout?.id;
  if (typeof layoutId !== "string" || !layoutId) {
    return { ok: false, reason: "missingLayout", missing: true };
  }
  const read = await readDirectSharedPages(shared, layoutId);
  if (!read.ok) {
    return {
      ok: false, reason: "readFailed",
      ...(read.error !== undefined ? { error: read.error } : {}),
      missing: false
    };
  }
  if (!read.database) {
    const live = shared?.pages?.get?.(layoutId) ?? null;
    if (!live || (layout?.type && live.type && layout.type !== live.type)) {
      return { ok: false, reason: "missing", missing: true };
    }
    const snapshot = createClipboardSnapshot({
      layoutSnapshot: snapshotPage(live, layoutId),
      sources: null, complete: true, fallback: true, shared, layoutId
    });
    return Object.assign(snapshot, { ok: true, missing: false });
  }
  const layoutTarget = resolveDirectPageFromRead(read, layoutId, {
    expectedType: typeof layout?.type === "string" && layout.type ? layout.type : null
  });
  if (!layoutTarget.ok) {
    if (layoutTarget.reason === "readFailed") {
      return {
        ok: false, reason: "readFailed",
        ...(layoutTarget.error !== undefined ? { error: layoutTarget.error } : {}),
        missing: false
      };
    }
    return { ok: false, reason: "missing", missing: true };
  }
  return clipboardSnapshotForLayoutRead(shared, layoutId, read, layoutTarget.page);
}

function clipboardSnapshotForLayoutRead(shared, layoutId, read, page) {
  const broad = read.count > 1 || read.ids.some(id => id !== layoutId);
  const snapshot = createClipboardSnapshot({
    layoutSnapshot: snapshotPage(page, layoutId),
    sources: read, complete: broad, fallback: false, shared, layoutId
  });
  return Object.assign(snapshot, { ok: true, missing: false });
}

/**
 * Build the immediate first validation snapshot from the exact lease's acquisition read.
 * Returns null when that read is absent, already consumed, from a fallback, or followed by
 * cleanup; callers must then perform a fresh authoritative read as usual.
 */
export function clipboardSnapshotFromLease(shared, layout, lease) {
  // A desk lease's acquisition read targets the layout parent only. Never reuse it as if it were
  // a combined note/layout snapshot; callers fall back to separate authoritative parent reads.
  if (deskBindingDeclared()) return null;
  const layoutId = layout?.id;
  if (typeof layoutId !== "string" || !layoutId) return null;
  const acquired = consumeAcquiredLayoutRead(lease);
  if (!acquired) return null;
  const { read, page } = acquired;
  if (!read || !page || pageIdOf(page) !== layoutId) return null;
  if (layout?.type && page.type && layout.type !== page.type) return null;
  return clipboardSnapshotForLayoutRead(shared, layoutId, read, page);
}

/**
 * Acquire one reservation and run one prevalidated multi-step clipboard write.
 *
 * `operation` is an optional bounded logical identity serializing same-sender operations across
 * disjoint member kinds. `validate({ lease, freshSystem, freshFlags, shared, actorId })` returns
 * `{ok:true, plan}`, `{ok:true, noOp:true, result}` or `{ok:false, reason}`.
 * `apply({ lease, plan, validation, ... })` writes against live documents and returns
 * `{ok:true, claimReleased?, result?, fireHooks?}` or `{ok:false, reason}`. If its final layout
 * write included `lease.releasePath` and confirmed removal it reports `claimReleased:true`;
 * otherwise this helper releases only the own key in `finally`. Exposed for the next Cut guard.
 */
export async function runGuardedClipboardWrite({
  shared, layout, actorId, members, operation = null, validate, apply
} = {}) {
  if (!layout || typeof layout.update !== "function") {
    return { ok: false, reason: "missingLayout" };
  }
  if (typeof actorId !== "string" || !actorId) {
    return { ok: false, reason: "missingActor" };
  }
  if (!globalThis.game?.users?.get?.(actorId)) {
    return { ok: false, reason: "missingActor" };
  }
  const normalizedOperation = normalizeReservationOperation(operation);
  if (!normalizedOperation.ok) {
    return { ok: false, reason: normalizedOperation.reason };
  }
  if (!Array.isArray(members)) return { ok: false, reason: "invalidMembers" };
  const memberLimit = Math.min(MAX_GUARD_MEMBERS,
    Math.max(BOARD_RESERVATION_MAX_MEMBERS, members.length));
  const normalized = normalizeReservationMembers(members, memberLimit);
  if (!normalized.ok || !normalized.members) {
    return { ok: false, reason: normalized.ok ? "invalidMembers" : normalized.reason };
  }
  const exclusive = normalized.members.length > BOARD_RESERVATION_MAX_MEMBERS;
  const leaseKind = exclusive ? BOARD_RESERVATION_GEOMETRY : BOARD_RESERVATION_MEMBERSHIP;
  const acquired = await acquireBoardReservationWithRetry(shared, layout, actorId, {
    kind: leaseKind,
    members: exclusive ? null : normalized.members,
    operation: normalizedOperation.operation
  });
  if (!acquired.ok) return { ok: false, reason: acquired.reason };
  const lease = acquired;
  let released = false;
  try {
    if (!globalThis.game?.users?.get?.(actorId)) {
      return { ok: false, reason: "missingActor" };
    }
    if (boardGeometryNow() >= lease.expires) {
      return { ok: false, reason: "expired" };
    }
    const validation = await validate({
      lease,
      fresh: lease.fresh,
      freshSystem: lease.fresh.system ?? {},
      freshFlags: lease.fresh.flags ?? {},
      shared,
      actorId,
      initialSnapshot: clipboardSnapshotFromLease(shared, layout, lease)
    });
    if (!validation || validation.ok !== true) {
      return { ok: false, reason: validation?.reason ?? "rejected", validation };
    }
    if (!globalThis.game?.users?.get?.(actorId)) {
      return { ok: false, reason: "missingActor" };
    }
    if (boardGeometryNow() >= lease.expires) {
      return { ok: false, reason: "expired" };
    }
    if (validation.noOp === true) {
      return {
        ok: true, noOp: true, plan: validation.plan ?? null,
        result: validation.result ?? null
      };
    }
    if (typeof apply !== "function") return { ok: false, reason: "invalidApply" };
    const applied = await apply({
      lease,
      plan: validation.plan ?? null,
      validation,
      fresh: lease.fresh,
      freshSystem: lease.fresh.system ?? {},
      freshFlags: lease.fresh.flags ?? {},
      shared,
      actorId
    });
    if (!applied || applied.ok !== true) {
      return {
        ok: false, reason: applied?.reason ?? "rejected",
        result: applied?.result ?? null
      };
    }
    if (applied.claimReleased === true) released = true;
    return {
      ok: true, changed: true, plan: validation.plan ?? null,
      result: applied.result ?? null,
      fireHooks: applied.fireHooks === true
    };
  } finally {
    if (!released) await releaseBoardReservation(layout, lease.key);
  }
}
