/**
 * Localized notice keys for refused visual-board actions, shared by the board layer and the
 * Delete/undo selection handler so both report the same reason (occupied, overlap, stale, …).
 */
import { boardActionRejectionReason } from "../visual-boards.mjs";

export const BOARD_REJECTION_KEYS = Object.freeze({
  memberContainment: "JN.Board.MemberContainment",
  overlap: "JN.Board.Overlap",
  stale: "JN.Board.Stale",
  occupied: "JN.Board.Occupied",
  invalid: "JN.Board.Invalid"
});

export function boardRejectionNoticeKey(layout, action, actorId) {
  const reason = action ? boardActionRejectionReason(layout, action, actorId) : null;
  return BOARD_REJECTION_KEYS[reason] ?? "JN.Board.Rejected";
}
