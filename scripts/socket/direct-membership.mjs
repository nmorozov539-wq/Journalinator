/**
 * Reusable cooperative membership guard for direct shared writes.
 *
 * Drag/drop commands (and later clipboard, labels and pins) acquire a short-lived layout
 * membership reservation that names the bounded member identities they intend to touch. The
 * existing reservation protocol keeps these claims compatible with each other when the member
 * sets are disjoint, mutually exclusive when they overlap, and mutually exclusive with every
 * board geometry claim. Unkeyed create/restore claims remain compatible with membership claims.
 *
 * Before a narrow commit, the helper compares the affected original immutable base (member
 * placement fields and the geometry of boards used for placement) with the fresh authoritative
 * snapshot captured under the reservation. It never compares the whole layout and never replays
 * a stale plan: the caller's validator re-plans/validates the intended placement on the fresh
 * snapshot and must produce the same narrow keyed changes. Actor existence and note/direct-editor
 * locks are re-checked before committing. The caller owns no nested reservations; this helper
 * acquires exactly one membership reservation and releases only its own key in `finally`.
 */

import { assertUnlocked } from "../edit-session.mjs";
import { isSafeTargetId } from "../board/keys.mjs";
import { captureLayoutBinding, verifyLayoutBinding } from "../store/desk-binding.mjs";
import { directEditBlocked } from "./direct-editor.mjs";
import {
  BOARD_RESERVATION_GEOMETRY, BOARD_RESERVATION_MAX_MEMBERS, BOARD_RESERVATION_MEMBERSHIP,
  acquireBoardReservationWithRetry, boardGeometryNow, boardPatchPersisted, hasBoardReservation,
  normalizeReservationMembers, readFreshLayoutSnapshot, releaseBoardReservation, sameGuardValue
} from "./direct-board-guard.mjs";

const MEMBER_KINDS = new Set(["cards", "pins", "labels"]);
const MAX_EXCLUSIVE_SNAPSHOT_MEMBERS = 4096;
const CARD_PLACEMENT_FIELDS = new Set([
  "x", "y", "autoSizeOrigin", "sizing", "rotation", "width", "height", "boardId"
]);
const ITEM_PLACEMENT_FIELDS = new Set(["x", "y", "boardId", "noteId"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clone(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function own(map, key) {
  return isPlainObject(map) && typeof key === "string" && Object.hasOwn(map, key)
    ? map[key] : undefined;
}

function placementFields(kind) {
  return kind === "cards" ? CARD_PLACEMENT_FIELDS : ITEM_PLACEMENT_FIELDS;
}

function placementSlice(kind, item) {
  if (item === undefined || item === null) return null;
  if (!isPlainObject(item)) return { invalidValue: clone(item) };
  const slice = {};
  for (const field of placementFields(kind)) {
    if (Object.hasOwn(item, field) && item[field] !== undefined) {
      slice[field] = clone(item[field]);
    }
  }
  return slice;
}

function boardSlice(board) {
  if (board === undefined || board === null) return null;
  if (!isPlainObject(board)) return { invalidValue: clone(board) };
  const slice = {};
  for (const field of ["x", "y", "width", "height"]) {
    if (Object.hasOwn(board, field) && board[field] !== undefined) {
      slice[field] = clone(board[field]);
    }
  }
  return slice;
}

function placementChanged(kind, before, after) {
  if (before === undefined || after === undefined) return true;
  if (!isPlainObject(before) || !isPlainObject(after)) {
    return !sameGuardValue(before, after);
  }
  for (const field of placementFields(kind)) {
    if (!sameGuardValue(before[field], after[field])) return true;
  }
  return false;
}

function changePathParts(path) {
  let parts;
  if (Array.isArray(path)) parts = path.filter(part => typeof part === "string");
  else if (typeof path === "string") parts = path.split(".");
  else return [];
  if (parts[0] === "layout") parts = parts.slice(1);
  return parts;
}

/**
 * Capture only the affected immutable base: placement fields of the named members plus the
 * geometry/existence of the named boards. Unrelated records and whole layout fields stay out.
 */
export function captureMembershipBase(system, members, boardIds = []) {
  const normalizedMembers = Array.isArray(members) ? members : [];
  const normalizedBoards = Array.isArray(boardIds) ? boardIds : [];
  const base = { members: {}, boards: {} };
  for (const member of normalizedMembers) {
    if (!member || !MEMBER_KINDS.has(member.kind) || typeof member.id !== "string") continue;
    const key = `${member.kind}:${member.id}`;
    const item = own(system?.[member.kind], member.id);
    base.members[key] = placementSlice(member.kind, item);
  }
  const seenBoards = new Set();
  for (const boardId of normalizedBoards) {
    if (typeof boardId !== "string" || !boardId || seenBoards.has(boardId)) continue;
    seenBoards.add(boardId);
    base.boards[boardId] = boardSlice(own(system?.subBoards, boardId));
  }
  return base;
}

/** Compare only the captured affected base against a fresh server system snapshot. */
export function sameMembershipBase(base, system) {
  if (!isPlainObject(base)) return false;
  const memberBase = isPlainObject(base.members) ? base.members : {};
  for (const [key, expected] of Object.entries(memberBase)) {
    const split = key.indexOf(":");
    const kind = key.slice(0, split);
    const id = key.slice(split + 1);
    const current = placementSlice(kind, own(system?.[kind], id));
    if (!sameGuardValue(expected, current)) return false;
  }
  const boardBase = isPlainObject(base.boards) ? base.boards : {};
  for (const [boardId, expected] of Object.entries(boardBase)) {
    if (!sameGuardValue(expected, boardSlice(own(system?.subBoards, boardId)))) return false;
  }
  return true;
}

/**
 * Member identities whose placement or board membership a history delta adds, removes or moves.
 * Whole-object changes compare placement fields so unrelated label text or card layers do not
 * become placement history; field changes only count when the field affects placement.
 */
function pinRefMember(ref) {
  if (typeof ref !== "string") return null;
  if (ref.startsWith("p:")) {
    const id = ref.slice(2);
    return isSafeTargetId(id) ? { kind: "pins", id } : null;
  }
  if (ref.startsWith("n:")) {
    const split = ref.indexOf(":", 2);
    if (split <= 2) return null;
    const id = ref.slice(2, split);
    return isSafeTargetId(id) ? { kind: "cards", id } : null;
  }
  return null;
}

function addPinLinkEndpointMembers(found, value) {
  if (!isPlainObject(value)) return;
  for (const ref of [value.source, value.target]) {
    const member = pinRefMember(ref);
    if (member) found.set(`${member.kind}:${member.id}`, member);
  }
}

export function historyMemberIdentities(changes) {
  if (!Array.isArray(changes)) return [];
  const found = new Map();
  for (const item of changes) {
    if (!item || item.target !== "layout") continue;
    const parts = changePathParts(item.path);
    const kind = parts[0];
    const id = parts[1];
    if (kind === "pinLinks") {
      addPinLinkEndpointMembers(found, item.before);
      addPinLinkEndpointMembers(found, item.after);
      continue;
    }
    if (!MEMBER_KINDS.has(kind) || typeof id !== "string" || !id) continue;
    let touches = false;
    if (kind === "pins" || kind === "labels") {
      // Pins and labels are guarded as whole member identities for any field mutation
      // (text, color, appearance or placement), so overlapping CRUD/undo serialize.
      touches = true;
    } else if (parts.length >= 3 && parts[2] === "anchors") {
      touches = true;
    } else if (parts.length === 2) {
      touches = placementChanged(kind, item.before, item.after);
    } else if (parts.length >= 3) {
      touches = placementFields(kind).has(parts[2]);
    }
    if (!touches) continue;
    found.set(`${kind}:${id}`, { kind, id });
  }
  return [...found.values()].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

/** Board ids relevant to the member placement changes in one history delta. */
export function historyAffectedBoardIds(system, changes) {
  if (!Array.isArray(changes)) return [];
  const ids = new Set();
  const add = value => {
    if (typeof value === "string" && value) ids.add(value);
  };
  for (const item of changes) {
    if (!item || item.target !== "layout") continue;
    const parts = changePathParts(item.path);
    const kind = parts[0];
    const id = parts[1];
    if (!MEMBER_KINDS.has(kind) || typeof id !== "string") continue;
    const current = own(system?.[kind], id);
    if (isPlainObject(current)) add(current.boardId);
    if (parts.length === 2) {
      if (isPlainObject(item.before)) add(item.before.boardId);
      if (isPlainObject(item.after)) add(item.after.boardId);
    } else if (parts.length === 3 && parts[2] === "boardId") {
      add(item.before);
      add(item.after);
    }
  }
  return [...ids].sort();
}

function layoutChangesPersisted(system, changes) {
  const patch = {};
  for (const [key, value] of Object.entries(changes ?? {})) {
    if (!key.startsWith("system.")) return false;
    patch[key.slice("system.".length)] = value;
  }
  return Object.keys(patch).length > 0 && boardPatchPersisted(system, patch);
}

function noteLocked(ids) {
  const list = Array.isArray(ids) ? ids.filter(id => typeof id === "string" && id) : [];
  if (!list.length) return false;
  if (!assertUnlocked(list).ok) return true;
  return directEditBlocked(list);
}

/**
 * Run one membership-guarded narrow direct write.
 *
 * Options:
 * - `shared`, `layout`, `actorId`: shared container, live layout page and verified sender.
 * - `members`: bounded array of `{kind, id}` identities this write owns. Above the keyed
 *   membership limit (200), a bounded exclusive geometry claim is used for the same snapshot.
 * - `boardIds`: boards whose geometry participates in the intended placement.
 * - `base`: immutable base from `captureMembershipBase`; captured from the live layout at call
 *   entry when omitted (before the first await).
 * - `lockNoteIds`: live note ids whose edit/direct-editor locks must be clear before commit.
 * - `validate({freshSystem, freshFlags, lease, shared})`: async/sync validator. It must check the
 *   intended placement against the fresh snapshot and return `{ok:true, changes, plan}` or
 *   `{ok:true, noOp:true}` or `{ok:false, reason}`. `changes` are narrow dotted `system.*`
 *   layout keys committed together with removal of this lease's own reservation flag.
 * - `apply`, `verify`: optional custom commit/verification callbacks (history replay reuses them
 *   so note/document ordering and verification stay in one guarded lease). A custom `apply` must
 *   include `lease.releasePath` in its layout write and return true on confirmed success.
 * - `onLocked`: optional callback invoked when a lock refuses entry.
 */
export async function commitGuardedMembership({
  shared, layout, actorId, members, boardIds = [], base = null, lockNoteIds = [],
  operation = null, validate, apply = null, verify = null, onLocked = null,
  binding: providedBinding = null
} = {}) {
  if (!layout || typeof layout.update !== "function") {
    return { ok: false, reason: "missingLayout" };
  }
  if (typeof actorId !== "string" || !actorId) {
    return { ok: false, reason: "missingActor" };
  }
  const requestedMembers = Array.isArray(members) ? members : null;
  if (requestedMembers && requestedMembers.length > MAX_EXCLUSIVE_SNAPSHOT_MEMBERS) {
    return { ok: false, reason: "invalidMembers" };
  }
  const exclusive = requestedMembers !== null
    && requestedMembers.length > BOARD_RESERVATION_MAX_MEMBERS;
  const normalized = normalizeReservationMembers(
    members, exclusive ? requestedMembers.length : BOARD_RESERVATION_MAX_MEMBERS
  );
  if (!normalized.ok || !normalized.members) {
    return { ok: false, reason: normalized.ok ? "invalidMembers" : normalized.reason };
  }
  if (typeof validate !== "function") return { ok: false, reason: "invalidValidator" };
  if (!globalThis.game?.users?.get?.(actorId)) {
    return { ok: false, reason: "missingActor" };
  }
  if (noteLocked(lockNoteIds)) {
    onLocked?.();
    return { ok: false, reason: "locked" };
  }
  const actorUser = globalThis.game?.users?.get?.(actorId)
    ?? (globalThis.game?.user?.id === actorId ? globalThis.game.user : null);
  const bindingState = providedBinding
    ?? captureLayoutBinding(shared, layout, { user: actorUser, requireWrite: true });
  if (!bindingState.ok) {
    return {
      ok: false,
      reason: bindingState.reason === "staleBinding" ? "stale" : (bindingState.reason ?? "invalidLayoutBinding")
    };
  }
  if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
    return { ok: false, reason: "stale" };
  }
  // Capture an immutable base before any await. Callers may pass a detached base captured
  // from an earlier fresh read (history replay); otherwise the live layout is the gesture base.
  const frozenBase = clone(base ?? captureMembershipBase(
    layout.system ?? {}, normalized.members, boardIds
  ));
  const acquired = await acquireBoardReservationWithRetry(shared, layout, actorId, {
    kind: exclusive ? BOARD_RESERVATION_GEOMETRY : BOARD_RESERVATION_MEMBERSHIP,
    members: exclusive ? null : normalized.members,
    operation,
    binding: bindingState,
    // A fresh retry preflight that already sees the immutable base changed refuses without
    // publishing and releasing another reservation claim just to discover the same staleness.
    preflightCheck: ({ freshSystem }) => sameMembershipBase(frozenBase, freshSystem)
      ? null : { ok: false, reason: "stale", retryable: false }
  });
  if (!acquired.ok) return { ok: false, reason: acquired.reason };
  const lease = acquired;
  let released = false;
  try {
    if (!globalThis.game?.users?.get?.(actorId)) {
      return { ok: false, reason: "missingActor" };
    }
    if (!sameMembershipBase(frozenBase, lease.fresh.system ?? {})) {
      return { ok: false, reason: "stale" };
    }
    if (noteLocked(lockNoteIds)) {
      onLocked?.();
      return { ok: false, reason: "locked" };
    }
    if (boardGeometryNow() >= lease.expires) {
      return { ok: false, reason: "expired" };
    }
    const validation = await validate({
      freshSystem: lease.fresh.system ?? {},
      freshFlags: lease.fresh.flags ?? {},
      lease,
      shared,
      base: frozenBase
    });
    if (!validation || validation.ok !== true) {
      return { ok: false, reason: validation?.reason ?? "rejected" };
    }
    if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
      return { ok: false, reason: "stale" };
    }
    if (!globalThis.game?.users?.get?.(actorId)) {
      return { ok: false, reason: "missingActor" };
    }
    if (noteLocked(lockNoteIds)) {
      onLocked?.();
      return { ok: false, reason: "locked" };
    }
    if (boardGeometryNow() >= lease.expires) {
      return { ok: false, reason: "expired" };
    }
    if (validation.noOp === true) {
      return { ok: true, changed: false, plan: validation.plan ?? null };
    }
    if (apply) {
      const applied = await apply({
        lease, plan: validation.plan ?? null, validation,
        freshSystem: lease.fresh.system ?? {}, shared
      });
      if (applied && typeof applied === "object" && applied.ok === false) {
        return {
          ok: false,
          reason: applied.reason ?? "rejected",
          result: applied.result ?? null,
          details: applied.details ?? null
        };
      }
      if (applied !== true && !(applied && typeof applied === "object" && applied.ok === true)) {
        return { ok: false, reason: "rejected" };
      }
      const custom = applied && typeof applied === "object" ? applied : null;
      // A boolean custom apply includes lease.releasePath in its own layout write; an object
      // result reports claimReleased explicitly so multi-write operations can let finally release.
      if (!custom || custom.claimReleased === true) released = true;
      if (verify) {
        if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
          return { ok: false, reason: "stale" };
        }
        const verified = await verify({
          lease, plan: validation.plan ?? null, validation,
          freshSystem: lease.fresh.system ?? {}, shared
        });
        if (verified !== true) return { ok: false, reason: "unverified" };
      }
      return {
        ok: true,
        changed: custom ? custom.changed !== false : true,
        plan: validation.plan ?? null,
        result: custom?.result ?? null
      };
    }
    const changes = validation.changes;
    if (!isPlainObject(changes) || !Object.keys(changes).length) {
      return { ok: false, reason: "invalidChanges" };
    }
    const updated = await layout.update({ ...changes, [lease.releasePath]: null });
    if (updated === null || updated === false) {
      return { ok: false, reason: "rejected" };
    }
    // The narrow member commit carries removal of this operation's own claim key.
    released = true;
    if (verify) {
      if (!verifyLayoutBinding(bindingState, { shared, layout, requireWrite: true }).ok) {
        return { ok: false, reason: "stale" };
      }
      const verified = await verify({
        lease, plan: validation.plan ?? null, validation,
        freshSystem: lease.fresh.system ?? {}, shared
      });
      if (verified !== true) return { ok: false, reason: "unverified" };
      return { ok: true, changed: true, plan: validation.plan ?? null };
    }
    const fresh = await readFreshLayoutSnapshot(shared, layout, { binding: bindingState });
    if (!fresh.ok || !layoutChangesPersisted(fresh.system, changes)) {
      released = false;
      return { ok: false, reason: "unverified" };
    }
    if (hasBoardReservation(fresh.flags, lease.key, lease.kind)) {
      const ok = await releaseBoardReservation(layout, lease.key);
      if (!ok) {
        released = false;
        return { ok: false, reason: "releaseFailed" };
      }
    }
    return { ok: true, changed: true, plan: validation.plan ?? null };
  } finally {
    if (!released) await releaseBoardReservation(layout, lease.key);
  }
}
