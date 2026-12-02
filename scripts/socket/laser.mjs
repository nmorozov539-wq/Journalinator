import { CHANNEL } from "./core.mjs";
import { getContainerIds } from "../store/containers.mjs";

const MAX_COORDINATE = 1_000_000;
const MAX_TARGET_KEY = 512;

function sharedBoard() {
  const id = getContainerIds()?.shared;
  return id ? game.journal.get(id) : null;
}

function canPoint(board, user) {
  return !!user?.active && board.testUserPermission(user, "OBSERVER");
}

function laserTarget(message) {
  if (message.target === null) return null;
  const target = message.target;
  if (target?.kind === "control" && typeof target.key === "string"
    && target.key.length > 0 && target.key.length <= MAX_TARGET_KEY) {
    return { kind: "control", key: target.key };
  }
  if (target?.kind === "board" && [target.x, target.y].every(value =>
    Number.isFinite(value) && Math.abs(value) <= MAX_COORDINATE)
    && (target.noteId === null || /^[a-zA-Z0-9]{1,64}$/.test(
      typeof target.noteId === "string" ? target.noteId : ""))) {
    return { kind: "board", x: target.x, y: target.y, noteId: target.noteId };
  }
  return undefined;
}

export function sendLaser(target) {
  const board = sharedBoard();
  if (!board || !canPoint(board, game.user)) return;
  const recipients = [...game.users].filter(user => user.id !== game.user.id && canPoint(board, user));
  if (!recipients.length) return;
  game.socket?.emit(CHANNEL, { type: "laserPointer", boardId: board.id, target }, {
    recipients: recipients.map(user => user.id)
  });
}

export function receiveLaser(message, senderUserId) {
  if (!senderUserId || senderUserId === game.user.id) return;
  const board = sharedBoard();
  if (!board || message.boardId !== board.id || !canPoint(board, game.user)) return;
  const sender = game.users.get(senderUserId);
  if (!canPoint(board, sender)) return;
  const target = laserTarget(message);
  if (target !== undefined) Hooks.callAll("journalinatorLaserPointer", sender, target);
}
