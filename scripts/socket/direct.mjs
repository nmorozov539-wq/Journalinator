/**
 * Direct-mode dispatcher for shared write commands.
 *
 * In `direct` mode the transport calls this module instead of emitting to the active GM. The
 * module reuses the existing validated handlers and the same reply shapes, so the editor, canvas
 * and appearance code stay transport-agnostic.
 *
 * The first direct slice intentionally supports only operations whose writes are narrow enough to
 * merge safely: note creation, card movement, resizing and layer changes. Whole-array graph
 * operations (links, pins, labels, routes), destructive trash/undo/history and clipboard traffic
 * are refused with one clear notice until their storage is redesigned.
 */

import { t } from "../i18n.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { directModeWritable } from "../store/direct-permissions.mjs";
import { isDirectWriteMode, sharedPageOwnership } from "../store/write-mode.mjs";
import { deepClone, requestIdOf, sharedWorldWritable } from "./core.mjs";
import { createV2NotePage } from "./handlers/notes.mjs";
import {
  handleMoveCard, handleMoveCards, handleSetCardLayers, handleSetCardSizing
} from "./handlers/cards.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";
import {
  handleDirectAppearance, handleDirectBegin, handleDirectEnd, handleDirectHeartbeat,
  handleDirectPreview, handleDirectSave, handleDirectState
} from "./direct-editor.mjs";

const DIRECT_SUPPORTED_WRITES = new Set([
  "moveCard", "moveCards", "setCardSizing", "setCardLayers"
]);

let lastUnavailableAt = 0;
let lastUnavailableType = "";

function notifyUnavailable(type = "") {
  const now = Date.now();
  if (now - lastUnavailableAt < 3000 && type === lastUnavailableType) return;
  lastUnavailableAt = now;
  lastUnavailableType = type;
  const message = t("JN.Direct.Unavailable");
  globalThis.ui?.notifications?.warn?.(message);
}

function replyBase(requestId) {
  return {
    requestId,
    forUserId: globalThis.game?.user?.id ?? null
  };
}

function timeoutReply(requestId) {
  return { type: "timeout", requestId };
}

function sharedContext() {
  const ids = getContainerIds();
  if (!ids?.shared) return null;
  const shared = globalThis.game?.journal?.get?.(ids.shared) ?? null;
  return shared ? { ids, shared } : null;
}

function ownershipForNewNote() {
  return sharedPageOwnership();
}

function noteCreatedReply(created, requestId, { editUnavailable = false } = {}) {
  const page = created.page;
  const system = page.system;
  return {
    type: "noteCreated",
    ...replyBase(requestId),
    noteId: page.id,
    revision: system.revision ?? 0,
    body: system.body,
    layout: system.layout,
    skin: created.skin,
    template: normalizeTemplateMeta(system.template),
    ...(created.creationTypeId ? { creationTypeId: created.creationTypeId } : {}),
    ...(system.appearance && typeof system.appearance === "object"
      ? { appearance: deepClone(system.appearance) } : {}),
    card: created.card,
    authorId: system.authorId,
    createdAt: system.createdAt,
    updatedAt: system.updatedAt,
    attachment: deepClone(system.attachment ?? null),
    links: deepClone(system.links ?? []),
    deleted: system.deleted ?? false,
    lastSave: system.lastSave ? deepClone(system.lastSave) : null,
    ...(editUnavailable ? { editUnavailable: true } : {})
  };
}

function unavailable(requestId, { expectReply = false } = {}) {
  notifyUnavailable();
  return expectReply ? timeoutReply(requestId) : false;
}

function deniedEdit(message, requestId, reason = "directModeUnavailable") {
  return {
    type: "noteEditDenied",
    ...replyBase(requestId),
    noteId: typeof message.noteId === "string" ? message.noteId : null,
    reason
  };
}

async function createNoteDirect(shared, message, requestId) {
  if (!sharedWorldWritable(shared)) {
    notifyUnavailable("createNote");
    return {
      type: "noteCreateRejected",
      ...replyBase(requestId),
      noteId: null,
      reason: "incompatible"
    };
  }
  const created = await createV2NotePage(shared, message, globalThis.game.user.id, {
    requestId,
    ownership: ownershipForNewNote()
  });
  if (created.error) {
    notifyUnavailable("createNote");
    return {
      type: "noteCreateRejected",
      ...replyBase(requestId),
      noteId: null,
      reason: created.error
    };
  }
  return noteCreatedReply(created, requestId);
}

/**
 * Execute one message locally. Returns the same reply/boolean shape the relay path would.
 * Callers must only invoke this while `isDirectWriteMode()` is true.
 */
export async function dispatchDirect(message, { expectReply = false } = {}) {
  if (!message || typeof message !== "object" || typeof message.type !== "string") {
    return expectReply ? timeoutReply(null) : false;
  }
  const requestId = requestIdOf(message.requestId) ?? globalThis.foundry?.utils?.randomID?.()
    ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  if (!isDirectWriteMode()) return unavailable(requestId, { expectReply });
  if (!directModeWritable()) {
    globalThis.ui?.notifications?.warn?.(t("JN.Direct.NotConfigured"));
    return expectReply ? timeoutReply(requestId) : false;
  }
  const context = sharedContext();
  if (!context) {
    globalThis.ui?.notifications?.warn?.(t("JN.Direct.NotConfigured"));
    return expectReply ? timeoutReply(requestId) : false;
  }
  const { shared } = context;
  const senderUserId = globalThis.game.user.id;

  switch (message.type) {
    case "createNote":
      return createNoteDirect(shared, message, requestId);

    case "moveCard":
      return handleMoveCard(shared, message, senderUserId);

    case "moveCards":
      return handleMoveCards(shared, message, senderUserId);

    case "setCardSizing":
      return handleSetCardSizing(shared, message, senderUserId);

    case "setCardLayers":
      return handleSetCardLayers(shared, message, senderUserId);

    case "requestNoteEditState":
      return handleDirectState(shared, message, requestId, senderUserId);

    case "beginNoteEdit":
      return handleDirectBegin(shared, message, requestId, senderUserId);

    case "noteEditHeartbeat":
      return handleDirectHeartbeat(shared, message, requestId, senderUserId);

    case "previewNoteBody":
      return handleDirectPreview(shared, message, senderUserId);

    case "saveNoteBody":
      return handleDirectSave(shared, message, requestId, senderUserId);

    case "saveNoteAppearance":
      return handleDirectAppearance(shared, message, requestId, senderUserId);

    case "endNoteEdit":
      return handleDirectEnd(shared, message, requestId, senderUserId);

    case "applyAppearance":
    case "forceUnlockNote":
      notifyUnavailable(message.type);
      return expectReply ? deniedEdit(message, requestId) : null;

    default:
      return unavailable(requestId, { expectReply });
  }
}

/** Exposed for tests/diagnostics: a direct write that is intentionally not implemented yet. */
export function directUnsupportedTypes() {
  return [
    "createLink", "updateLink", "deleteLink", "boardPinAction", "addCardAnchor",
    "moveCardAnchor", "removeCardAnchor", "deletePins", "normalizePins", "addLabel",
    "updateLabel", "removeLabel", "deleteNote", "deleteNotes", "restoreNote", "emptyTrash",
    "clipboardPasteShared", "clipboardMoveShared", "clipboardRemoveShared", "privateSave",
    "canvasHistory", "visualBoard"
  ];
}

/** Diagnostic list used by the implementation report and tests. */
export function directCapabilities() {
  return {
    supported: [...DIRECT_SUPPORTED_WRITES, "createNote", "requestNoteEditState"],
    unsupported: directUnsupportedTypes()
  };
}

