/**
 * Appearance target descriptors: kind-specific field whitelists, board/workspace
 * ownership rules and the canonical target string used for revision matching.
 *
 * Pure and offline; identifier safety comes from the shared board key helpers.
 */
import { TARGET_KINDS } from "../types.mjs";
import { isSafeAnchorId, isSafeTargetId } from "../../board/keys.mjs";
import { cloneJson, invalid, isPlainObject, ok, stableStringify } from "./values.mjs";

// --- target descriptors ---------------------------------------------------------------------

const TARGET_FIELDS = Object.freeze({
  viewer: ["kind", "userId"],
  "shared-background": ["kind"],
  "shared-interface": ["kind"],
  "private-background": ["kind", "workspaceId"],
  note: ["kind", "board", "noteId", "workspaceId"],
  "note-link": ["kind", "board", "noteId", "linkId", "workspaceId"],
  "pin-link": ["kind", "board", "linkId", "workspaceId"],
  "anchor-pin": ["kind", "board", "noteId", "anchorId", "workspaceId"],
  "board-pin": ["kind", "board", "pinId", "workspaceId"]
});

export function validateTarget(target, { currentUserId = null } = {}) {
  if (!isPlainObject(target)) return invalid("target must be an object");
  if (!TARGET_KINDS.includes(target.kind)) return invalid("target kind is unknown", "target.kind");
  const allowed = TARGET_FIELDS[target.kind];
  for (const key of Object.keys(target)) {
    if (!allowed.includes(key)) return invalid(`target.${key} is not allowed`, `target.${key}`);
  }
  const idOk = value => isSafeTargetId(value);
  if (target.kind === "viewer") {
    if (!idOk(target.userId)) return invalid("target.userId is required", "target.userId");
    if (currentUserId && target.userId !== currentUserId) {
      return invalid("viewer target belongs to another user", "target.userId");
    }
  }
  if (target.kind === "private-background" && !idOk(target.workspaceId)) {
    return invalid("target.workspaceId is required", "target.workspaceId");
  }
  if (["note", "note-link", "pin-link", "anchor-pin", "board-pin"].includes(target.kind)) {
    if (target.board !== "shared" && target.board !== "private") {
      return invalid("target.board must be shared or private", "target.board");
    }
    if (target.board === "private" && !idOk(target.workspaceId)) {
      return invalid("private targets require workspaceId", "target.workspaceId");
    }
    if (target.board === "shared" && target.workspaceId !== undefined) {
      return invalid("shared targets must not carry workspaceId", "target.workspaceId");
    }
  }
  if (["note", "note-link", "anchor-pin"].includes(target.kind) && !idOk(target.noteId)) {
    return invalid("target.noteId is required", "target.noteId");
  }
  if (target.kind === "note-link" && !idOk(target.linkId)) return invalid("target.linkId is required", "target.linkId");
  if (target.kind === "pin-link" && !idOk(target.linkId)) return invalid("target.linkId is required", "target.linkId");
  if (target.kind === "anchor-pin" && !isSafeAnchorId(target.anchorId)) {
    return invalid("target.anchorId is required", "target.anchorId");
  }
  if (target.kind === "board-pin" && !idOk(target.pinId)) return invalid("target.pinId is required", "target.pinId");
  return ok(cloneJson(target));
}

/** Canonical target string used for matching expected revisions and dedupe. */
export function canonicalTarget(target) {
  return stableStringify(validateTarget(target).value ?? target);
}
