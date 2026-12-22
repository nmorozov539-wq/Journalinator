import { handleVisualBoard, handleLayoutMotion } from "./handlers/visual-boards.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { t } from "../i18n.mjs";
import {
  EDIT_COMMAND_TYPES, PRIVATE_WORKSPACE_TYPES, requestIdOf, sharedWorldWritable
} from "./core.mjs";
import { handleDirectResolveClaim } from "./direct-editor.mjs";
import { notifyUser } from "./transport.mjs";
import {
  handlePrivateTransferMessage, handlePublishPrivateMessage, handleSharedTransferMessage
} from "./handlers/transfers.mjs";
import {
  handleBeginNoteEdit, handleCreateNote, handleEditState, handleEndNoteEdit,
  handleForceUnlock, handleNoteHeartbeat, handlePreview, performBodySave
} from "./handlers/edit-session.mjs";
import { handleAppearanceSave, handleApplyAppearance } from "./handlers/appearance.mjs";
import {
  handleDeleteNote, handleDeleteNotes, handleEmptyTrash, handlePasteNote,
  handleRestoreNote, handleSetNoteAttachment
} from "./handlers/notes.mjs";
import { handleAddLabel, handleRemoveLabel, handleUpdateLabel } from "./handlers/labels.mjs";
import {
  handleMoveCard, handleMoveCards, handleResizeCard, handleSetCardPorts, handleSetCardSizing, handleSetCardLayers
} from "./handlers/cards.mjs";
import {
  handleAddCardAnchor, handleBoardPinAction, handleDeletePins, handleMoveCardAnchor,
  handleNormalizePins, handleRemoveCardAnchor, handleUndoPinChange
} from "./handlers/pins.mjs";
import {
  handleClearThreadPins, handleDetachRouteNote, handleRouteNoteOnLink, handleUndoRouteSplit
} from "./handlers/routes.mjs";
import { handleCreateLink, handleDeleteLink, handleUpdateLink } from "./handlers/links.mjs";
import {
  handlePrivateAccept, handlePrivateCreate, handlePrivateDecline, handlePrivateSave
} from "./handlers/private.mjs";
import {
  handleClipboardMoveShared, handleClipboardPasteShared, handleClipboardRemoveShared,
  handleClipboardStatus, handleClipboardValidateSource
} from "./handlers/clipboard.mjs";

/**
 * The single serialized GM-side dispatcher. Transport owns the promise queue and calls this
 * function for every accepted write; domain handlers receive the shared journal, the raw
 * message and the verified socket sender rather than their own transport or authority copy.
 */
export async function handleMessage(message, senderUserId) {
  // Private workspace saves are owner-scoped and serialized on this GM queue. They do not read
  // or write the shared journal, so they are routed before the shared container/read-only gates.
  if (message.type === "privateSave") return handlePrivateSave(message, senderUserId);
  if (message.type === "sendPrivateTransfer"
      || message.type === "acceptPrivateTransfer"
      || message.type === "declinePrivateTransfer") {
    await handlePrivateTransferMessage(message, senderUserId);
    return;
  }
  if (message.type === "sendSharedToPrivate") {
    await handleSharedTransferMessage(message, senderUserId);
    return;
  }

  const ids = getContainerIds();
  if (!ids) return false;
  const shared = game.journal.get(ids.shared);
  if (!shared) return false;

  if (message.type === "publishPrivateNote" || message.type === "publishPrivateNotes") {
    await handlePublishPrivateMessage(message, senderUserId);
    return;
  }

  if (message.type === "clipboardStatus") return handleClipboardStatus(shared, message, senderUserId);
  if (message.type === "clipboardValidateSource") {
    return handleClipboardValidateSource(shared, message, senderUserId);
  }
  // Clipboard mutations own their writable check inside the handler after safe receipt replay,
  // so an incompatible shared journal can still report an already-applied operation.
  if (message.type === "clipboardPasteShared") {
    return handleClipboardPasteShared(shared, message, senderUserId);
  }
  if (message.type === "clipboardMoveShared") {
    return handleClipboardMoveShared(shared, message, senderUserId);
  }
  if (message.type === "clipboardRemoveShared") {
    return handleClipboardRemoveShared(shared, message, senderUserId);
  }

  if (EDIT_COMMAND_TYPES.has(message.type)) {
    return handleEditCommand(shared, message, senderUserId);
  }

  // A single incompatible note/layout page makes the whole shared journal read-only. Private
  // workspace commands remain available; lease lifecycle edits are handled above and may still
  // close an existing session.
  if (!PRIVATE_WORKSPACE_TYPES.has(message.type) && !sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    if(message.type==='setCardLayers')return {type:'cardLayersRejected',requestId:message.requestId,forUserId:senderUserId};
    return false;
  }

  switch (message.type) {
    case "privateCreate": return handlePrivateCreate(shared, message, senderUserId);
    case "privateAccept": return handlePrivateAccept(shared, message, senderUserId);
    case "privateDecline": return handlePrivateDecline(shared, message, senderUserId);

    case "pasteNote": return handlePasteNote(shared, message, senderUserId);
    case "setNoteAttachment": return handleSetNoteAttachment(shared, message, senderUserId);

    case "visualBoard": return handleVisualBoard(shared, message, senderUserId);
    case "layoutMotion": return handleLayoutMotion(shared, message, senderUserId);
    case "moveCard": return handleMoveCard(shared, message, senderUserId);
    case "setCardLayers": return handleSetCardLayers(shared, message, senderUserId);
    case "moveCards": return handleMoveCards(shared, message, senderUserId);
    case "setCardPorts": return handleSetCardPorts(shared, message, senderUserId);
    case "setCardSizing": return handleSetCardSizing(shared, message, senderUserId);
    case "resizeCard": return handleResizeCard(shared, message, senderUserId);

    case "addLabel": return handleAddLabel(shared, message, senderUserId);
    case "updateLabel": return handleUpdateLabel(shared, message, senderUserId);
    case "removeLabel": return handleRemoveLabel(shared, message, senderUserId);

    case "boardPinAction": return handleBoardPinAction(shared, message, senderUserId);
    case "deletePins": return handleDeletePins(shared, message, senderUserId);
    case "normalizePins": return handleNormalizePins(shared, message, senderUserId);
    case "addCardAnchor": return handleAddCardAnchor(shared, message, senderUserId);
    case "moveCardAnchor": return handleMoveCardAnchor(shared, message, senderUserId);
    case "removeCardAnchor": return handleRemoveCardAnchor(shared, message, senderUserId);
    case "undoPinChange": return handleUndoPinChange(shared, message, senderUserId);

    case "routeNoteOnLink": return handleRouteNoteOnLink(shared, message, senderUserId);
    case "undoRouteSplit": return handleUndoRouteSplit(shared, message, senderUserId);
    case "detachRouteNote": return handleDetachRouteNote(shared, message, senderUserId);
    case "clearThreadPins": return handleClearThreadPins(shared, message, senderUserId);

    case "createLink": return handleCreateLink(shared, message, senderUserId);
    case "updateLink": return handleUpdateLink(shared, message, senderUserId);
    case "deleteLink": return handleDeleteLink(shared, message, senderUserId);

    case "deleteNote": return handleDeleteNote(shared, message, senderUserId);
    case "deleteNotes": return handleDeleteNotes(shared, message, senderUserId);
    case "restoreNote": return handleRestoreNote(shared, message, senderUserId);
    case "emptyTrash": return handleEmptyTrash(shared, message, senderUserId);
    default: return false;
  }
}

/** Whole-note edit protocol routing; the handlers themselves live in the edit/appearance domains. */
async function handleEditCommand(shared, message, senderUserId) {
  switch (message.type) {
    case "createNote": return handleCreateNote(shared, message, senderUserId);
    case "beginNoteEdit": return handleBeginNoteEdit(shared, message, senderUserId);
    case "noteEditHeartbeat": return handleNoteHeartbeat(shared, message, senderUserId);
    case "previewNoteBody": return handlePreview(shared, message, senderUserId);
    case "saveNoteBody": return performBodySave(shared, message, senderUserId);
    case "saveNoteAppearance": return handleAppearanceSave(shared, message, senderUserId);
    case "applyAppearance": return handleApplyAppearance(shared, message, senderUserId);
    case "endNoteEdit": return handleEndNoteEdit(shared, message, senderUserId);
    case "forceUnlockNote": return handleForceUnlock(shared, message, senderUserId);
    case "requestNoteEditState": return handleEditState(shared, message, senderUserId);
    case "resolveSaveClaim":
      return handleDirectResolveClaim(shared, message,
        requestIdOf(message.requestId) ?? foundry.utils.randomID(), senderUserId);
    default: return null;
  }
}
