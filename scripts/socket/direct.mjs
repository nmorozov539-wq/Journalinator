/**
 * Direct-mode dispatcher for shared write commands.
 *
 * In `direct` mode the transport calls this module instead of emitting to the active GM. The
 * module reuses the existing validated handlers and the same reply shapes, so the editor, canvas
 * and appearance code stay transport-agnostic.
 *
 * Direct writes use narrow keyed fields and explicit outcomes. Multi-document operations that
 * cannot be recovered after a partial write remain gated in their own handlers.
 */

import { t } from "../i18n.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { allowPlayersEditMainDesk, directModeWritable } from "../store/direct-permissions.mjs";
import { sharedPageOwnership } from "../store/write-mode.mjs";
import { deepClone, requestIdOf, sharedWorldWritable } from "./core.mjs";
import { createV2NotePage } from "./handlers/notes.mjs";
import {
  handleDirectMoveCard, handleDirectMoveCards, handleDirectSetCardSizing, handleSetCardLayers
} from "./handlers/cards.mjs";
import {
  handleDirectAddLabel, handleDirectRemoveLabel, handleDirectUpdateLabel
} from "./direct-objects.mjs";

import {
  handleDirectLayoutMotion, handleDirectVisualBoard
} from "./handlers/visual-boards.mjs";
import {
  handleClipboardMoveShared, handleClipboardPasteShared, handleClipboardStatus,
  handleClipboardRemoveShared, handleClipboardValidateSource
} from "./handlers/clipboard.mjs";
import { handlePublishPrivateMessage, handleSharedTransferMessage } from "./handlers/transfers.mjs";
import { beginDirectHistory, finishDirectHistory } from "../direct-history.mjs";
import { handleCreateLink, handleDeleteLink, handleUpdateLink } from "./handlers/links.mjs";
import {
  handleClearThreadPins, handleDetachRouteNote, handleRouteNoteOnLink, handleUndoRouteSplit
} from "./handlers/routes.mjs";
import {
  handleDirectDeleteNote, handleDirectDeleteNotes, handleDirectRestoreNote
} from "./direct-notes.mjs";
import { handleDirectSetNoteAttachment } from "./direct-attachment.mjs";
import {
  handleDirectAddCardAnchor, handleDirectBoardPinAction, handleDirectDeletePins,
  handleDirectMoveCardAnchor, handleDirectNormalizePins, handleDirectRemoveCardAnchor,
  directPinCapabilities
} from "./direct-pins.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";
import {
  handleDirectAppearance, handleDirectBegin, handleDirectEnd, handleDirectHeartbeat,
  handleDirectPreview, handleDirectResolveClaim, handleDirectSave, handleDirectState
} from "./direct-editor.mjs";
import { directEditBlocked } from "./direct-editor.mjs";
import {
  handleDirectAcceptTransfer, handleDirectDeclineTransfer, handleDirectPrivateSend,
  handleDirectSharedSend
} from "./direct-transfers.mjs";

const DIRECT_SUPPORTED_WRITES = new Set([
  "moveCard", "moveCards", "layoutMotion", "setCardSizing", "setCardLayers",
  // Label writes target one keyed `system.labels.<id>` entry at a time, so two clients changing
  // different labels merge instead of replacing a whole array. Pins/routes still rewrite anchors
  // and link arrays and remain unavailable.
  "addLabel", "updateLabel", "removeLabel",
  // Reversible trash uses narrow page/card writes only. Permanent deletion stays GM-only.
  "deleteNote", "deleteNotes", "restoreNote",
  // Keyed layout maps: each board/anchor/pin/link field is its own path. Concurrent different
  // keys merge; same-field remains last-write-wins. No active GM is required.
  "visualBoard", "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "boardPinAction",
  // Batch pin/anchor deletion and normalization use the same keyed layout/link plans.
  "deletePins", "normalizePins",
  // Keyed link storage: different link ids/fields merge; tombstones make delete win over a late
  // update. Same-field writes remain last-write-wins.
  "createLink", "updateLink", "deleteLink",
  // Routes/waypoints/thread pins are per-link field writes; only affected ids are repaired.
  "routeNoteOnLink", "undoRouteSplit", "detachRouteNote", "clearThreadPins",
  // Same-canvas Cut changes only selected card/pin coordinates after source validation.
  "clipboardPasteShared", "clipboardMoveShared", "clipboardRemoveShared",
  "publishPrivateNotes",
  "sendSharedToPrivate",
  "sendPrivateTransfer", "acceptPrivateTransfer", "declinePrivateTransfer",
  "clipboardStatus", "clipboardValidateSource",
  // Attachment fields are individual page keys. Main-pin disable stays refused in the handler.
  "setNoteAttachment",
  // Durable resolution of one shared save claim (author or GM only).
  "resolveSaveClaim"
]);

let lastUnavailableAt = 0;
let lastUnavailableType = "";
/** In-flight create/paste request ids, preventing concurrent duplicate direct document creation. */
const directInflightCreates = new Map();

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
  // Creation ownership never bypasses the GM's explicit Main desk consent.
  return allowPlayersEditMainDesk() ? sharedPageOwnership() : null;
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

/**
 * Explicit refusal for an operation this direct slice does not implement. A known unsupported
 * command must never look like an uncertain timeout: callers would otherwise retry, poll for a
 * status reply, or show an uncertain-success notice. The shape matches each domain's rejection
 * so existing UI handling can show the reason and skip any success/undo bookkeeping.
 */
function unsupportedReply(message, requestId, senderUserId) {
  const base = {
    requestId,
    forUserId: senderUserId,
    reason: "unsupportedDirect",
    messageType: message.type
  };
  if (message.type.startsWith("clipboard")) {
    return {
      type: "clipboardRejected", ...base,
      operationId: typeof message.operationId === "string" ? message.operationId : null
    };
  }
  if (message.type === "applyAppearance") {
    return {
      type: "appearanceRejected", ...base,
      target: message.target ?? null,
      noteId: message.target?.noteId ?? null,
      diagnostics: []
    };
  }
  if (message.type === "canvasHistory") {
    return {
      type: "canvasHistoryRejected", ...base,
      direction: typeof message.direction === "string" ? message.direction : null
    };
  }
  if (message.type === "forceUnlockNote") {
    return { type: "noteEditDenied", ...base, noteId: message.noteId ?? null };
  }
  if (/Link$/.test(message.type)) {
    return {
      type: "linkRejected", ...base,
      noteId: message.noteId ?? message.sourceId ?? null,
      linkId: message.linkId ?? null
    };
  }
  if (/Label$/.test(message.type)) {
    return { type: "labelRejected", ...base, labelId: message.labelId ?? null };
  }
  if (/Pin(s|Action)?$/.test(message.type) || message.type === "undoPinChange") {
    return { type: "pinRejected", ...base };
  }
  return { type: "writeRejected", ...base };
}

/**
 * Pin handlers return `{ok, status, applied, failed, reason}`. Non-reply callers get a falsy
 * result for a refusal so an optimistic UI cannot treat it as success; reply callers get the
 * typed policy reason and per-key details.
 */
function finishPinWrite(result, type, requestId, expectReply) {
  if (result?.ok) return { ...result, ...replyBase(requestId) };
  if (expectReply) {
    return {
      type: "pinRejected",
      ...replyBase(requestId),
      reason: result?.reason ?? "rejected",
      status: result?.status ?? "rejected",
      applied: Array.isArray(result?.applied) ? result.applied : [],
      failed: Array.isArray(result?.failed) ? result.failed : []
    };
  }
  return false;
}

function refuseIncompatible(requestId, expectReply) {
  notifyUnavailable("incompatible");
  const base = { requestId, forUserId: globalThis.game?.user?.id ?? null, reason: "incompatible" };
  return expectReply ? { type: "writeRejected", ...base } : false;
}

async function createNoteDirect(shared, message, requestId) {
  if (!sharedWorldWritable(shared)) {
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
 * Execute one message locally. Returns the same reply/boolean shape the direct handlers use.
 */
export async function dispatchDirect(message, { expectReply = false } = {}) {
  const rawRequestId = requestIdOf(message?.requestId);
  const key = (message?.type === "createNote" || message?.type === "pasteNote") && rawRequestId
    ? `${globalThis.game?.user?.id ?? ""}:${message.type}:${rawRequestId}` : null;
  if (key && directInflightCreates.has(key)) return directInflightCreates.get(key);
  const run = dispatchDirectOnce(message, { expectReply });
  if (!key) return run;
  directInflightCreates.set(key, run);
  try {
    return await run;
  } finally {
    if (directInflightCreates.get(key) === run) directInflightCreates.delete(key);
  }
}

async function dispatchDirectOnce(message, { expectReply = false } = {}) {
  if (!message || typeof message !== "object" || typeof message.type !== "string") {
    return expectReply ? timeoutReply(null) : false;
  }
  const requestId = requestIdOf(message.requestId) ?? globalThis.foundry?.utils?.randomID?.()
    ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const senderUserId = globalThis.game?.user?.id;
  // Peer private transfers use only the current user's private workspace/outbox and never touch
  // the shared desk, so they must route before shared consent/context/history gates. Each handler
  // still validates the actual actor, recipient and trusted outbox/workspace binding.
  if (message.type === "sendPrivateTransfer") {
    return handleDirectPrivateSend(message, requestId, senderUserId);
  }
  if (message.type === "acceptPrivateTransfer") {
    return handleDirectAcceptTransfer(message, requestId, senderUserId);
  }
  if (message.type === "declinePrivateTransfer") {
    return handleDirectDeclineTransfer(message, requestId, senderUserId);
  }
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
  // Validate the entire destructive batch before its first page/layout side effect. Even the
  // current editor must finish or cancel before trashing, cutting or restoring the note.
  if (["deleteNote", "deleteNotes", "restoreNote", "clipboardRemoveShared",
    "clipboardMoveShared"].includes(message.type)) {
    const ids = Array.isArray(message.noteIds) ? message.noteIds : [message.noteId];
    if (directEditBlocked(ids)) {
      globalThis.ui?.notifications?.warn?.(t("JN.Lock.LockedAction"));
      const type = message.type === "restoreNote" ? "noteRestoreRejected"
        : message.type.startsWith("clipboard") ? "clipboardRejected" : "noteDeleteRejected";
      return expectReply ? { type, ...replyBase(requestId), reason: "locked" } : false;
    }
  }
  // Relay mode rejects every shared mutation when any note/layout is incompatible. Apply the same
  // read-only gate to the direct layout writes that would otherwise bypass the router.
  if (["moveCard", "moveCards", "layoutMotion", "visualBoard", "setCardSizing", "setCardLayers",
    "createLink", "updateLink", "deleteLink", "routeNoteOnLink", "undoRouteSplit",
    "detachRouteNote", "clearThreadPins", "deletePins", "normalizePins",
    "beginNoteEdit", "saveNoteAppearance"].includes(message.type)
      && !sharedWorldWritable(shared)) {
    return refuseIncompatible(requestId, expectReply);
  }

  const historyToken = beginDirectHistory(message, { shared, userId: senderUserId });
  let result;
  try {
    result = await (async () => {
  switch (message.type) {
    case "createNote":
      return createNoteDirect(shared, message, requestId);

    case "moveCard":
      return handleDirectMoveCard(shared, message, senderUserId);

    case "moveCards":
      return handleDirectMoveCards(shared, message, senderUserId);

    case "layoutMotion":
      return handleDirectLayoutMotion(shared, message, senderUserId);

    case "setCardSizing":
      return handleDirectSetCardSizing(shared, message, senderUserId);

    case "setCardLayers":
      return handleSetCardLayers(shared, message, senderUserId);

    case "visualBoard":
      return handleDirectVisualBoard(shared, message, senderUserId);

    case "createLink":
      return handleCreateLink(shared, message, senderUserId);

    case "updateLink":
      return handleUpdateLink(shared, message, senderUserId);

    case "deleteLink":
      return handleDeleteLink(shared, message, senderUserId);

    case "routeNoteOnLink":
      return handleRouteNoteOnLink(shared, message, senderUserId);

    case "undoRouteSplit":
      return handleUndoRouteSplit(shared, message, senderUserId);

    case "detachRouteNote":
      return handleDetachRouteNote(shared, message, senderUserId);

    case "clearThreadPins":
      return handleClearThreadPins(shared, message, senderUserId);

    case "addCardAnchor":
      return finishPinWrite(
        await handleDirectAddCardAnchor(shared, message, senderUserId),
        message.type, requestId, expectReply);

    case "moveCardAnchor":
      return finishPinWrite(
        await handleDirectMoveCardAnchor(shared, message, senderUserId),
        message.type, requestId, expectReply);

    case "removeCardAnchor":
      return finishPinWrite(
        await handleDirectRemoveCardAnchor(shared, message, senderUserId),
        message.type, requestId, expectReply);

    case "boardPinAction":
      return finishPinWrite(
        await handleDirectBoardPinAction(shared, message, senderUserId),
        message.type, requestId, expectReply);

    case "deletePins":
      return finishPinWrite(
        await handleDirectDeletePins(shared, message, senderUserId),
        message.type, requestId, expectReply);

    case "normalizePins":
      return handleDirectNormalizePins(shared, message, senderUserId);

    case "setNoteAttachment":
      return handleDirectSetNoteAttachment(shared, message, senderUserId);

    case "clipboardStatus":
      return handleClipboardStatus(shared, message, senderUserId);

    case "clipboardValidateSource":
      return handleClipboardValidateSource(shared, message, senderUserId);

    case "clipboardMoveShared":
      return handleClipboardMoveShared(shared, message, senderUserId);

    case "clipboardRemoveShared":
      return handleClipboardRemoveShared(shared, message, senderUserId);

    case "clipboardPasteShared":
      return handleClipboardPasteShared(shared, message, senderUserId);

    case "publishPrivateNotes":
      return handlePublishPrivateMessage(message, senderUserId);

    case "sendSharedToPrivate": {
      // Shared→own keeps the existing local import path. Peer offers use the sender's trusted
      // outbox and never rely on an active GM or a cross-user container write.
      if (["fromUserId", "actorId", "senderId", "userId", "ownerUserId"]
        .some(field => message[field] !== undefined && message[field] !== senderUserId)) {
        const rejection = {
          type: "privateTransferRejected", ...replyBase(requestId), action: "sent",
          reason: "forbidden", message: t("JN.Transfer.NotYours")
        };
        return expectReply ? rejection : false;
      }
      if (message.toUserId !== senderUserId) {
        return handleDirectSharedSend(message, requestId, senderUserId);
      }
      const applied = await handleSharedTransferMessage(message, senderUserId);
      return applied ? { type: "privateTransferApplied", ...replyBase(requestId), ...applied } : false;
    }

    case "addLabel": {
      if (!sharedWorldWritable(shared)) return refuseIncompatible(requestId, expectReply);
      const result = await handleDirectAddLabel(shared, message, senderUserId);
      return result.ok || expectReply ? result : false;
    }

    case "updateLabel": {
      if (!sharedWorldWritable(shared)) return refuseIncompatible(requestId, expectReply);
      const result = await handleDirectUpdateLabel(shared, message, senderUserId);
      return result.ok || expectReply ? result : false;
    }

    case "removeLabel": {
      if (!sharedWorldWritable(shared)) return refuseIncompatible(requestId, expectReply);
      const result = await handleDirectRemoveLabel(shared, message, senderUserId);
      return result.ok || expectReply ? result : false;
    }

    case "deleteNote":
      return handleDirectDeleteNote(shared, message, senderUserId);

    case "deleteNotes":
      return handleDirectDeleteNotes(shared, message, senderUserId);

    case "restoreNote":
      return handleDirectRestoreNote(shared, message, senderUserId);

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

    case "resolveSaveClaim":
      return handleDirectResolveClaim(shared, message, requestId, senderUserId);

    case "saveNoteAppearance":
      return handleDirectAppearance(shared, message, requestId, senderUserId);

    case "endNoteEdit":
      return handleDirectEnd(shared, message, requestId, senderUserId);

    case "applyAppearance":
    case "forceUnlockNote":
      notifyUnavailable(message.type);
      return expectReply ? unsupportedReply(message, requestId, senderUserId) : null;

    default:
      // Every other known command is deliberately unsupported in this direct slice. Return a
      // typed refusal instead of a timeout so no caller mistakes it for an uncertain write.
      notifyUnavailable(message.type);
      return expectReply ? unsupportedReply(message, requestId, senderUserId) : false;
  }
    })();
  } catch (error) {
    finishDirectHistory(historyToken, false, { shared, userId: senderUserId });
    throw error;
  }
  finishDirectHistory(historyToken, result, { shared, userId: senderUserId });
  return result;
}

/** Exposed for tests/diagnostics: a direct write that is intentionally not implemented yet. */
export function directUnsupportedTypes() {
  return [
    "emptyTrash", "privateSave",
    "canvasHistory"
  ];
}

/** Diagnostic list used by the implementation report and tests. */
export function directCapabilities() {
  return {
    supported: [...DIRECT_SUPPORTED_WRITES, "createNote", "requestNoteEditState"],
    refused: directPinCapabilities().refused,
    unsupported: directUnsupportedTypes()
  };
}

