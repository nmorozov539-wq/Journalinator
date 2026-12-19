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
 * Fresh page reads reuse the layout query's returned page set when the backend ignores the
 * embedded-parent id filter (real Foundry returns every shared page for any query). Missing ids
 * use bounded one-off fallbacks only when the backend returns just the requested page. Snapshots
 * are scoped to one validation phase and never cached across operations or phases.
 */

import {
  BOARD_RESERVATION_GEOMETRY, BOARD_RESERVATION_MEMBERSHIP, BOARD_RESERVATION_MAX_MEMBERS,
  acquireBoardReservationWithRetry, boardGeometryNow, normalizeReservationMembers,
  normalizeReservationOperation, releaseBoardReservation
} from "./direct-board-guard.mjs";

const MAX_GUARD_MEMBERS = 4096;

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
  layoutSnapshot, rawPages, complete, fallback, shared, database, DocumentClass
}) {
  const rawIndex = rawPages instanceof Map ? rawPages : new Map();
  const resolved = new Map();
  let backendComplete = complete === true;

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
      } else if (rawIndex.has(id)) {
        resolved.set(id, snapshotPage(rawIndex.get(id), id));
      } else if (backendComplete) {
        resolved.set(id, null);
      } else {
        missing.push(id);
      }
    }
    for (const id of missing) {
      if (resolved.has(id)) continue;
      if (rawIndex.has(id)) {
        resolved.set(id, snapshotPage(rawIndex.get(id), id));
        continue;
      }
      if (backendComplete) {
        resolved.set(id, null);
        continue;
      }
      let result;
      try {
        result = await database.get(DocumentClass, {
          parent: shared, query: { _id: id }
        }, globalThis.game?.user);
      } catch (error) {
        return { ok: false, reason: "readFailed", error };
      }
      const pages = Array.from(result ?? []);
      const raw = pages.find(candidate => pageIdOf(candidate) === id) ?? null;
      // A filter-honoring backend may still answer broadly on one fallback; index it once.
      if (pages.length > 1 || pages.some(candidate => pageIdOf(candidate) !== id)) {
        for (const candidate of pages) {
          const candidateId = pageIdOf(candidate);
          if (candidateId && !rawIndex.has(candidateId)) rawIndex.set(candidateId, candidate);
        }
        backendComplete = true;
      }
      resolved.set(id, snapshotPage(raw, id));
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

  return {
    layout: layoutSnapshot,
    system: layoutSnapshot.system,
    flags: layoutSnapshot.flags,
    complete: complete === true,
    fallback: fallback === true,
    pageIds: [...rawIndex.keys()],
    ensurePages,
    get,
    mapFor
  };
}

/**
 * Read the fresh layout and the detached page set returned by the same database query.
 *
 * On real Foundry the embedded-parent query returns all shared pages even when filtering by the
 * layout id, so requested note pages are indexed from that one result and absent ids are final.
 * On a filter-honoring backend only the layout page arrives first; `ensurePages` performs at
 * most one bounded individual fallback per missing requested id and reuses it within this phase.
 */
export async function readFreshClipboardSnapshot(shared, layout) {
  const layoutId = layout?.id;
  if (typeof layoutId !== "string" || !layoutId) {
    return { ok: false, reason: "missingLayout", missing: true };
  }
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  if (typeof database?.get !== "function") {
    const live = shared?.pages?.get?.(layoutId) ?? null;
    if (!live || (layout?.type && live.type && layout.type !== live.type)) {
      return { ok: false, reason: "missing", missing: true };
    }
    const snapshot = createClipboardSnapshot({
      layoutSnapshot: snapshotPage(live, layoutId),
      rawPages: null, complete: true, fallback: true, shared, database: null,
      DocumentClass: null
    });
    return { ok: true, ...snapshot, missing: false };
  }
  let candidates;
  try {
    candidates = await database.get(DocumentClass, {
      parent: shared, query: { _id: layoutId }
    }, globalThis.game?.user);
  } catch (error) {
    return { ok: false, reason: "readFailed", error, missing: false };
  }
  const pages = Array.from(candidates ?? []);
  const layoutRaw = pages.find(candidate => pageIdOf(candidate) === layoutId) ?? null;
  if (!layoutRaw) return { ok: false, reason: "missing", missing: true };
  if (layout?.type && layoutRaw.type && layout.type !== layoutRaw.type) {
    return { ok: false, reason: "missing", missing: true };
  }
  const rawPages = new Map();
  for (const page of pages) {
    const id = pageIdOf(page);
    if (id && !rawPages.has(id)) rawPages.set(id, page);
  }
  const broad = pages.length > 1 || pages.some(page => pageIdOf(page) !== layoutId);
  const snapshot = createClipboardSnapshot({
    layoutSnapshot: snapshotPage(layoutRaw, layoutId),
    rawPages, complete: broad, fallback: false, shared, database, DocumentClass
  });
  return { ok: true, ...snapshot, missing: false };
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
      actorId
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
