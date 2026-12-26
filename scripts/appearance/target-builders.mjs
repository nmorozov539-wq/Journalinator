/**
 * Appearance target descriptor constructors shared by the pure API/runtime helpers and
 * the app customization engine.
 *
 * These only shape the documented target objects. Identifier safety, ownership,
 * board/workspace rules, planning and writes stay with `validateTarget`, the adapters
 * and the direct writers.
 */

function boardFields(board, workspaceId) {
  return board === "private"
    ? { board: "private", workspaceId }
    : { board: "shared" };
}

export function viewerTarget(userId) {
  return { kind: "viewer", userId };
}

export function sharedBackgroundTarget() {
  return { kind: "shared-background" };
}

export function privateBackgroundTarget(workspaceId) {
  return { kind: "private-background", workspaceId };
}

export function noteTarget(noteId, { board = "shared", workspaceId } = {}) {
  return { kind: "note", ...boardFields(board, workspaceId), noteId };
}

export function noteLinkTarget({ noteId = null, linkId, board = "shared", workspaceId } = {}) {
  return { kind: "note-link", ...boardFields(board, workspaceId), noteId, linkId };
}

export function pinLinkTarget({ linkId, board = "shared", workspaceId } = {}) {
  return { kind: "pin-link", ...boardFields(board, workspaceId), linkId };
}

export function anchorPinTarget({ noteId, anchorId, board = "shared", workspaceId } = {}) {
  return { kind: "anchor-pin", ...boardFields(board, workspaceId), noteId, anchorId };
}

export function boardPinTarget({ pinId, board = "shared", workspaceId } = {}) {
  return { kind: "board-pin", ...boardFields(board, workspaceId), pinId };
}
