/**
 * Reason-specific canvas move notices. Shared by note, label and pin drags so a refused write
 * explains whether the object was dropped off the cork, changed while dragging, or is locked,
 * instead of only saying that nothing moved.
 */
import { t } from "../../i18n.mjs";

const MOTION_REJECTION_KEYS = Object.freeze({
  cards: Object.freeze({
    offBoard: "JN.Note.MoveOffBoard",
    stale: "JN.Note.MoveStale",
    locked: "JN.Note.MoveLocked",
    fallback: "JN.Note.MoveRejected"
  }),
  labels: Object.freeze({
    offBoard: "JN.Label.MoveOffBoard",
    stale: "JN.Label.MoveStale",
    locked: "JN.Label.MoveLocked",
    fallback: "JN.Label.MoveRejected"
  }),
  pins: Object.freeze({
    offBoard: "JN.Pin.MoveOffBoard",
    stale: "JN.Pin.MoveStale",
    locked: "JN.Pin.MoveLocked",
    fallback: "JN.Pin.MoveRejected"
  })
});

/** Pick the notice family for a drag; mixed selections use the note wording. */
export function motionKindFor(motions) {
  const list = Array.isArray(motions) ? motions : [];
  if (list.some(motion => motion?.kind === "cards")) return "cards";
  if (list.some(motion => motion?.kind === "labels")) return "labels";
  return "pins";
}

export function motionRejectionNoticeKey(kind, reason) {
  const keys = MOTION_REJECTION_KEYS[kind] ?? MOTION_REJECTION_KEYS.cards;
  return keys[reason] ?? keys.fallback;
}

/** Show one localized refusal notice and return its key. */
export function notifyMotionRejection(motions, reason, kind = motionKindFor(motions)) {
  const key = motionRejectionNoticeKey(kind, reason);
  ui.notifications?.warn(t(key));
  return key;
}
