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

const MAX_GUARD_MEMBERS = 4096;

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
  layoutSnapshot, sources, complete, fallback, shared, layoutId
}) {
  const rawSources = sources?.raw instanceof Map ? sources.raw : new Map();
  const pageEntries = sources?.pages instanceof Map ? sources.pages : new Map();
  const resolved = new Map();
  if (layoutId && layoutSnapshot) resolved.set(layoutId, layoutSnapshot);
  let backendComplete = complete === true;
  const noteType = `${MODULE_ID}.note`;
  const pageIds = [];
  for (const id of Array.isArray(sources?.ids) ? sources.ids : []) {
    const raw = rawSources.get(id);
    const page = pageEntries.get(id);
    const type = raw?.type ?? page?.type;
    if (type === noteType) pageIds.push(id);
  }

  function resolveKnown(id) {
    const target = resolveDirectPageFromRead(sources, id);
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
export async function readFreshClipboardSnapshot(shared, layout) {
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
