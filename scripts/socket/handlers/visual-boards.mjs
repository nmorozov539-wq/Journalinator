import { membersOf, planBoardAction, planLayoutMotion, validBoardName } from "../../visual-boards.mjs";
import { layoutPage, unlockedOrReject } from "../core.mjs";
import {
  acquireBoardGeometryReservation, boardGeometryNow, boardPatchPersisted,
  hasBoardGeometryReservation, readFreshLayoutSnapshot, releaseBoardGeometryReservation,
  retryBoardReservationAfterConflict, sameGuardValue, waitBoardGeometryBackoff,
  BOARD_GEOMETRY_MAX_ATTEMPTS
} from "../direct-board-guard.mjs";
import { commitGuardedMembership } from "../direct-membership.mjs";

/**
 * Paths a board plan may write. Every entry targets one keyed member (or one field of it); no
 * entry replaces `system.subBoards`, `system.cards`, `system.pins` or `system.labels` as a map.
 * The board id is limited to the same shape the planner accepts; other ids use the shared safe
 * object-key limit so legacy label/pin ids stay writable.
 */
const KEYED_BOARD_PATH = new RegExp(
  "^(?:"
  + "subBoards\\.(?:-=[A-Za-z0-9_-]{1,64}"
  + "|[A-Za-z0-9_-]{1,64}\\.(?:x|y|width|height|name|createdBy))"
  + "|cards\\.[A-Za-z0-9_-]{1,200}\\.(?:x|y|autoSizeOrigin|boardId)"
  + "|pins\\.[A-Za-z0-9_-]{1,200}\\.(?:x|y|boardId)"
  + "|labels\\.[A-Za-z0-9_-]{1,200}\\.(?:x|y|boardId)"
  + ")$"
);

function finiteNumber(value) {
  return Number.isFinite(value);
}

/**
 * Converts one board plan into dotted `system.*` update paths and refuses any other shape.
 *
 * This is a guard, not a transaction: one document update carries every keyed path, and Foundry
 * merges concurrent writes to different keys. Two clients moving the same card still write the
 * same `x`/`y` keys, so the later document update wins for that card. No snapshot or rollback is
 * performed here.
 */
export function keyedBoardChanges(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const changes = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!KEYED_BOARD_PATH.test(key)) return null;
    if (key.includes(".-=")) {
      // A keyed delete marker (`subBoards.-=<id>`) is the only null value.
      if (value !== null) return null;
    } else if (key.endsWith(".autoSizeOrigin")) {
      if (!value || typeof value !== "object" || Array.isArray(value)
          || !finiteNumber(value.x) || !finiteNumber(value.y)) return null;
    } else if (key.endsWith(".boardId")) {
      if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) return null;
    } else if (key.endsWith(".createdBy") || key.endsWith(".name")) {
      if (typeof value !== "string" || (key.endsWith(".name") && !validBoardName(value))) return null;
    } else if (!finiteNumber(value)) {
      return null;
    }
    changes[`system.${key}`] = value;
  }
  return Object.keys(changes).length ? changes : null;
}

/** One confirmed, keyed write for card, loose pin and loose label movement. */
export async function handleLayoutMotion(shared, message, senderUserId) {
  const layout = layoutPage(shared);
  if (!layout || !game.users.get(senderUserId)) return false;
  const plan = planLayoutMotion(layout.system, message.motions);
  if (!plan || (plan.noteIds.length && !unlockedOrReject(plan.noteIds, senderUserId))) return false;
  for (const id of plan.noteIds) {
    const note = shared.pages.get(id);
    if (!note || note.type !== 'fvtt-journalinator.note' || note.system.deleted) return false;
  }
  const changes = keyedBoardChanges(plan.patch);
  if (!changes) return false;
  await layout.update(changes);
  return true;
}

/**
 * Direct guarded mixed drag/drop: one membership claim covers every card, loose pin and loose
 * label identity in the gesture, conflicts with board geometry and overlapping gestures, and
 * validates the intended placement on a fresh server snapshot before one narrow keyed update that
 * also removes its own claim key. Relay callers keep using `handleLayoutMotion` unchanged.
 */
export async function handleDirectLayoutMotion(shared, message, senderUserId) {
  const layout = layoutPage(shared);
  if (!layout || !globalThis.game?.users?.get?.(senderUserId)) return false;
  const motions = message?.motions;
  const plan = planLayoutMotion(layout.system, motions);
  if (!plan || (plan.noteIds.length && !unlockedOrReject(plan.noteIds, senderUserId))) {
    return false;
  }
  for (const id of plan.noteIds) {
    const note = shared.pages.get(id);
    if (!note || note.type !== "fvtt-journalinator.note" || note.system.deleted) return false;
  }
  const changes = keyedBoardChanges(plan.patch);
  if (!changes) return false;
  const members = motions.map(motion => ({ kind: motion.kind, id: motion.id }));
  const boardIds = [];
  for (const motion of motions) {
    const item = layout.system?.[motion.kind]?.[motion.id];
    if (typeof item?.boardId === "string") boardIds.push(item.boardId);
    const destination = plan.patch[`${motion.kind}.${motion.id}.boardId`]
      ?? item?.boardId;
    if (typeof destination === "string") boardIds.push(destination);
  }
  const result = await commitGuardedMembership({
    shared, layout, actorId: senderUserId,
    members, boardIds, lockNoteIds: plan.noteIds,
    validate: async ({ freshSystem }) => {
      const freshPlan = planLayoutMotion(freshSystem, motions);
      if (!freshPlan || !sameGuardValue(freshPlan.patch, plan.patch)
          || !sameGuardValue(freshPlan.noteIds, plan.noteIds)) {
        return { ok: false, reason: "stale" };
      }
      for (const id of freshPlan.noteIds) {
        const note = shared.pages.get(id);
        if (!note || note.type !== "fvtt-journalinator.note" || note.system.deleted) {
          return { ok: false, reason: "stale" };
        }
      }
      const freshChanges = keyedBoardChanges(freshPlan.patch);
      if (!freshChanges || !sameGuardValue(freshChanges, changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshChanges, plan: { changes: freshChanges } };
    }
  });
  return result.ok;
}

/**
 * Applies one keyed board action without cross-client geometry coordination. Relay callers and
 * simple direct handler tests use this path; direct production dispatch routes geometry actions
 * through `handleDirectVisualBoard`, which reserves the layout flag namespace and validates a
 * fresh layout before mutating. A board move and its members remain one keyed update.
 *
 * The lease check is retained where an authority that actually knows about leases can protect the
 * same client (for example its own open editor). It is not a cross-client lock on this path.
 */
export async function handleVisualBoard(shared, message, senderUserId) {
  const actor = game.users.get(senderUserId);
  const layout = layoutPage(shared);
  if (!actor || !layout) return false;
  const plan = planBoardAction(layout.system, message, senderUserId, { isGM: actor.isGM });
  if (!plan || (plan.noteIds.length && !unlockedOrReject(plan.noteIds, senderUserId))) return false;
  const changes = keyedBoardChanges(plan.patch);
  if (!changes) return false;
  const updated = await layout.update(changes);
  // A canceled/ignored Foundry update is not a confirmed board write and must not create history.
  return updated !== null && updated !== false;
}

function plainClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function boardBaseState(layout, boardId) {
  const members = membersOf(layout, boardId);
  const placement = {};
  for (const kind of ["cards", "pins", "labels"]) {
    placement[kind] = members[kind]
      .map(([id, item]) => [id, kind === "cards"
        ? {
          x: item.x, y: item.y, boardId: item.boardId,
          autoSizeOrigin: item.autoSizeOrigin, rotation: item.rotation, sizing: item.sizing
        }
        : { x: item.x, y: item.y, boardId: item.boardId }])
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  }
  return { board: plainClone(layout?.subBoards?.[boardId]), members: placement };
}

function sameBoardBase(localSystem, freshSystem, boardId) {
  return sameGuardValue(
    boardBaseState(localSystem, boardId),
    boardBaseState(freshSystem, boardId)
  );
}

/**
 * Direct-mode board mutation. Geometry actions reserve the shared board-geometry namespace on
 * the layout page flags, validate a fresh authoritative layout while holding the reservation,
 * then combine the keyed geometry update with removal of this operation's own reservation.
 * Relay callers keep using `handleVisualBoard` unchanged.
 */
export async function handleDirectVisualBoard(shared, message, senderUserId) {
  const actor = game.users.get(senderUserId);
  const layout = layoutPage(shared);
  if (!actor || !layout) return false;
  const localSystem = plainClone(layout.system ?? {});
  const plan = planBoardAction(localSystem, message, senderUserId, { isGM: actor.isGM });
  if (!plan || (plan.noteIds.length && !unlockedOrReject(plan.noteIds, senderUserId))) return false;
  const changes = keyedBoardChanges(plan.patch);
  if (!changes) return false;
  const guarded = ["create", "move", "resize", "delete"].includes(message?.action);
  if (!guarded) {
    const updated = await layout.update(changes);
    return updated !== null && updated !== false;
  }
  const evaluateFresh = freshSystem => {
    const freshActor = game.users.get(senderUserId);
    if (!freshActor) return { ok: false, reason: "missingActor" };
    const freshPlan = planBoardAction(
      freshSystem, message, senderUserId, { isGM: freshActor.isGM }
    );
    if (!freshPlan || !sameGuardValue(freshPlan.patch, plan.patch)
        || !sameGuardValue(freshPlan.noteIds, plan.noteIds)
        || !sameBoardBase(localSystem, freshSystem, message.id)) {
      return { ok: false, reason: "stale" };
    }
    const freshChanges = keyedBoardChanges(freshPlan.patch);
    if (!freshChanges) return { ok: false, reason: "invalid" };
    if (freshPlan.noteIds.length && !unlockedOrReject(freshPlan.noteIds, senderUserId)) {
      return { ok: false, reason: "locked" };
    }
    return { ok: true, freshPlan, freshChanges };
  };
  const preflightCheck = ({ freshSystem }) => {
    const evaluated = evaluateFresh(freshSystem);
    return evaluated.ok ? null : { ok: false, reason: evaluated.reason, retryable: false };
  };
  const acquire = options => acquireBoardGeometryReservation(shared, layout, senderUserId, {
    ...options, preflightCheck
  });
  let nextLease = null;
  for (let attempt = 0; attempt < BOARD_GEOMETRY_MAX_ATTEMPTS; attempt += 1) {
    const lease = nextLease ?? await acquire({ preflight: attempt > 0 });
    nextLease = null;
    if (!lease.ok) {
      if (!lease.retryable || attempt + 1 >= BOARD_GEOMETRY_MAX_ATTEMPTS) return false;
      nextLease = await retryBoardReservationAfterConflict({
        attempt, shared, layout, failure: lease, acquire
      });
      continue;
    }
    const release = () => releaseBoardGeometryReservation(layout, lease.key);
    const evaluated = evaluateFresh(lease.fresh.system ?? {});
    if (!evaluated.ok) {
      await release();
      return false;
    }
    if (boardGeometryNow() >= lease.expires) {
      await release();
      if (attempt + 1 >= BOARD_GEOMETRY_MAX_ATTEMPTS) return false;
      await waitBoardGeometryBackoff(attempt);
      nextLease = await acquire({ preflight: true });
      continue;
    }
    const { freshPlan, freshChanges } = evaluated;
    let updated;
    try {
      updated = await layout.update({ ...freshChanges, [lease.releasePath]: null });
    } catch (error) {
      await release();
      throw error;
    }
    if (updated === null || updated === false) {
      await release();
      return false;
    }
    const verified = await readFreshLayoutSnapshot(shared, layout);
    if (!verified.ok || !boardPatchPersisted(verified.system, freshPlan.patch)) {
      await release();
      return false;
    }
    if (hasBoardGeometryReservation(verified.flags, lease.key)) {
      if (!await releaseBoardGeometryReservation(layout, lease.key)) return false;
    }
    return true;
  }
  return false;
}
