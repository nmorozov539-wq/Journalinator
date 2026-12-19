import { planBoardAction, planLayoutMotion, validBoardName } from "../../visual-boards.mjs";
import { layoutPage, unlockedOrReject } from "../core.mjs";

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
 * Applies one keyed board action. In direct mode every client runs this locally; no active GM is
 * required. Cross-client safety comes from keyed, merge-safe writes, not from a shared lock. A
 * move of a board and its members is one update for local ordering only; it is not an atomic
 * multi-card transaction and a concurrent same-card move is explicitly last-write-wins.
 *
 * The lease check is retained where an authority that actually knows about leases can protect the
 * same client (for example its own open editor). It is not a cross-client lock in direct mode.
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
