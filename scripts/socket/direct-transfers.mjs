/**
 * GM-less direct transfer dispatch.
 *
 * Each request derives the actor from the authenticated current user, rebuilds copies from the
 * live source, writes only narrowly keyed versioned offers on the sender's own trusted outbox,
 * and returns payload-free request/reply results. Recipient-only decisions validate the trusted
 * sender binding and displayed offer fingerprint before touching imports or acknowledgements.
 */

import { t } from "../i18n.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { privateStore } from "../store/private-store.mjs";
import {
  MAX_TRANSFER_BODY, MAX_TRANSFER_LABELS, MAX_TRANSFER_NOTES, MAX_TRANSFER_TEXT,
  buildPrivateTransfer, buildSharedTransfer
} from "../private-transfer.mjs";
import {
  DIRECT_TRANSFER_VERSION, sameDirectOfferBinding, sortTransferSourceIds,
  summarizeDirectTransfer, validDirectTransferId
} from "../store/private-store/direct-transfers.mjs";
import { layoutPage, sharedWorldWritable } from "./core.mjs";
import { assertUnlocked } from "../edit-session.mjs";
import { directEditBlocked } from "./direct-editor.mjs";
import {
  PrivateEditCoordinator, findPrivateCoordinator
} from "../private/private-session/coordinator.mjs";

function randomOperationId() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const foundryRandom = globalThis.foundry?.utils?.randomID;
    if (typeof foundryRandom === "function") {
      const id = String(foundryRandom()).slice(0, 64);
      if (validDirectTransferId(id)) return id;
    }
    const bytes = globalThis.crypto?.getRandomValues?.(new Uint8Array(16));
    let id = "";
    if (bytes) {
      for (const byte of bytes) {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        id += alphabet[byte % alphabet.length];
      }
    } else {
      id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    }
    if (validDirectTransferId(id)) return id;
  }
  return `op${Date.now().toString(36)}`;
}

function replyBase(requestId, senderUserId) {
  return { requestId, forUserId: senderUserId };
}

function rejected(requestId, senderUserId, action, reason, message, extra = {}) {
  return {
    type: "privateTransferRejected",
    ...replyBase(requestId, senderUserId),
    action,
    reason,
    message,
    ...extra
  };
}

function applied(requestId, senderUserId, payload) {
  return {
    type: "privateTransferApplied",
    ...replyBase(requestId, senderUserId),
    kind: "privateTransfer",
    ...payload
  };
}

function actorProblem(message, senderUserId, { allowSenderId = false } = {}) {
  if (!senderUserId || globalThis.game?.user?.id !== senderUserId) return true;
  const fields = ["fromUserId", "actorId", "userId", "ownerUserId"];
  if (!allowSenderId) fields.push("senderId");
  return fields.some(field => message[field] !== undefined && message[field] !== senderUserId);
}

function operationIdFor(message) {
  if (message.operationId === undefined || message.operationId === null) {
    return randomOperationId();
  }
  return validDirectTransferId(message.operationId) ? message.operationId : null;
}

function selectionProblem(message) {
  const noteIds = message.noteIds;
  if (!Array.isArray(noteIds) || !noteIds.length) {
    return { reason: "none", message: t("JN.Transfer.None") };
  }
  if (noteIds.length > MAX_TRANSFER_NOTES) {
    return {
      reason: "tooMany",
      message: t("JN.Transfer.TooMany", { max: MAX_TRANSFER_NOTES })
    };
  }
  const seen = new Set();
  for (const id of noteIds) {
    if (!validDirectTransferId(id) || seen.has(id)) {
      return { reason: "stale", message: t("JN.Transfer.Stale") };
    }
    seen.add(id);
  }
  return null;
}

function recipientProblem(message, senderUserId) {
  const toUserId = message.toUserId;
  if (typeof toUserId !== "string" || !toUserId) {
    return { reason: "userMissing", message: t("JN.Transfer.UserMissing") };
  }
  if (toUserId === senderUserId) {
    return { reason: "self", message: t("JN.Transfer.Self") };
  }
  if (!globalThis.game?.users?.get?.(toUserId)) {
    return { reason: "userMissing", message: t("JN.Transfer.UserMissing") };
  }
  let eligible = [];
  try { eligible = privateStore.eligibleOutboxRecipients(); } catch { eligible = []; }
  if (!eligible.some(peer => peer.userId === toUserId)) {
    return { reason: "noDestination", message: t("JN.Transfer.NoRecipients") };
  }
  return null;
}

function privateNoteLockedByOther(workspacePageId, userId, noteId) {
  const existing = findPrivateCoordinator(workspacePageId, noteId);
  const coordinator = existing ?? new PrivateEditCoordinator({
    worldId: globalThis.game?.world?.id ?? "",
    userId,
    workspacePageId,
    noteId
  });
  let state;
  try { state = coordinator.state(); }
  finally {
    if (!existing) {
      try { coordinator.dispose?.(); } catch { /* listener cleanup is best effort */ }
    }
  }
  return !!state?.held && !state?.byUs;
}

function makeOffer({
  senderId, recipientId, operationId, sourceKind, sourcePageId, sourceIds, transfer, now
}) {
  return {
    version: DIRECT_TRANSFER_VERSION,
    id: operationId,
    senderId,
    recipientId,
    sourceKind,
    sourcePageId,
    sourceIds: sortTransferSourceIds(sourceIds),
    createdAt: now,
    transfer: {
      transferVersion: transfer.transferVersion,
      fromUserId: senderId,
      toUserId: recipientId,
      createdAt: now,
      notes: transfer.notes,
      pinLinks: transfer.pinLinks,
      summary: summarizeDirectTransfer(transfer)
    }
  };
}

function bindingFor(offer) {
  return { offer: {
    version: DIRECT_TRANSFER_VERSION,
    id: offer.id,
    senderId: offer.senderId,
    recipientId: offer.recipientId,
    sourceKind: offer.sourceKind,
    sourcePageId: offer.sourcePageId,
    sourceIds: [...offer.sourceIds]
  } };
}

function payloadFromStored(stored, operationId, toUserId) {
  const summary = stored.summary ?? {};
  return {
    action: "sent",
    transferId: operationId,
    operationId,
    count: summary.count ?? 0,
    droppedLinks: summary.droppedLinks ?? 0,
    droppedWaypoints: summary.droppedWaypoints ?? 0,
    toUserId
  };
}

function knownErrorMap() {
  return new Map([
    [t("JN.Transfer.None"), "none"],
    [t("JN.Transfer.TooMany", { max: MAX_TRANSFER_NOTES }), "tooMany"],
    [t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_TEXT }), "tooLarge"],
    [t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_BODY }), "tooLarge"],
    [t("JN.Transfer.TooManyLabels", { max: MAX_TRANSFER_LABELS }), "tooManyLabels"],
    [t("JN.Transfer.Stale"), "stale"],
    [t("JN.Transfer.Locked"), "locked"],
    [t("JN.Board.ChooseDestination"), "noDestination"],
    [t("JN.Private.SaveConflict"), "conflict"],
    [t("JN.Private.NotOwner"), "notYours"],
    [t("JN.Private.NotYours"), "notYours"],
    [t("JN.Transfer.NoPrivateSpace"), "noWorkspace"]
  ]);
}

function rejectionFromError(error, requestId, senderUserId, action, extra = {}) {
  let reason = typeof error?.reason === "string" ? error.reason : null;
  let message = typeof error?.userMessage === "string" ? error.userMessage : null;
  if (!message) {
    if (error?.name === "JN.Private.IncompatibleFormat") {
      reason ??= "incompatible";
      message = t("JN.Private.IncompatibleFormat");
    } else if (error?.message === t("JN.Notices.IncompatibleData")) {
      reason ??= "incompatible";
      message = error.message;
    } else if (error?.message === t("JN.Private.IncompatibleFormat")) {
      reason ??= "incompatible";
      message = error.message;
    } else if (error?.message === t("JN.Private.ContainerMissing")) {
      reason ??= "storage";
      message = t("JN.Private.ContainerMissing");
    } else {
      const mapped = knownErrorMap().get(error?.message);
      if (mapped) {
        reason ??= mapped;
        message = error.message;
      } else {
        reason ??= "storage";
        message = t("JN.Transfer.Stale");
      }
    }
  }
  return rejected(requestId, senderUserId, action, reason, message, extra);
}

async function writeNewOffer({
  message, senderUserId, recipientId, selection, operationId,
  sourceKind, sourcePageId, transfer, requestId
}) {
  const now = Date.now();
  const offer = makeOffer({
    senderId: senderUserId,
    recipientId,
    operationId,
    sourceKind,
    sourcePageId,
    sourceIds: selection.noteIds,
    transfer,
    now
  });
  // Caps and same-operation uniqueness are rechecked at the private store persistence boundary.
  try {
    const stored = await privateStore.addDirectOffer(senderUserId, offer);
    return applied(requestId, senderUserId,
      payloadFromStored(stored, operationId, recipientId));
  } catch (error) {
    return rejectionFromError(error, requestId, senderUserId, "sent",
      { operationId, toUserId: recipientId });
  }
}

function priorResult(existing, expectedOffer, requestId, senderUserId) {
  if (!sameDirectOfferBinding(existing, bindingFor(expectedOffer))) {
    return rejected(requestId, senderUserId, "sent", "stale", t("JN.Transfer.Stale"),
      { operationId: expectedOffer.id, toUserId: expectedOffer.recipientId });
  }
  return applied(requestId, senderUserId,
    payloadFromStored(existing, expectedOffer.id, expectedOffer.recipientId));
}

/** Direct shared→peer offer. Shared→self stays on the existing local import path. */
export async function handleDirectSharedSend(message, requestId, senderUserId) {
  if (actorProblem(message, senderUserId)) {
    return rejected(requestId, senderUserId, "sent", "forbidden", t("JN.Transfer.NotYours"));
  }
  const target = recipientProblem(message, senderUserId);
  if (target) return rejected(requestId, senderUserId, "sent", target.reason, target.message);
  if (!privateStore.directOutbox(senderUserId)) {
    return rejected(requestId, senderUserId, "sent", "noWorkspace",
      t("JN.Transfer.NoPrivateSpace"));
  }
  const selectionIssue = selectionProblem(message);
  if (selectionIssue) {
    return rejected(requestId, senderUserId, "sent", selectionIssue.reason, selectionIssue.message);
  }
  const operationId = operationIdFor(message);
  if (!operationId) {
    return rejected(requestId, senderUserId, "sent", "stale", t("JN.Transfer.Stale"));
  }
  const ids = getContainerIds();
  const shared = ids?.shared ? globalThis.game?.journal?.get?.(ids.shared) : null;
  if (!shared) {
    return rejected(requestId, senderUserId, "sent", "stale", t("JN.Transfer.Unavailable"));
  }
  if (!sharedWorldWritable(shared)) {
    return rejected(requestId, senderUserId, "sent", "incompatible",
      t("JN.Notices.IncompatibleData"));
  }
  const expected = {
    version: DIRECT_TRANSFER_VERSION,
    id: operationId,
    senderId: senderUserId,
    recipientId: message.toUserId,
    sourceKind: "shared",
    sourcePageId: shared.id,
    sourceIds: sortTransferSourceIds(message.noteIds)
  };
  const existing = await privateStore.directOutboxOffer(senderUserId, operationId);
  if (existing.ok) return priorResult(existing, expected, requestId, senderUserId);
  if (existing.reason && existing.reason !== "missing") {
    return rejected(requestId, senderUserId, "sent", "stale", t("JN.Transfer.Stale"));
  }
  if (!assertUnlocked(message.noteIds).ok || directEditBlocked(message.noteIds)) {
    return rejected(requestId, senderUserId, "sent", "locked", t("JN.Transfer.Locked"));
  }
  let transfer;
  try {
    transfer = buildSharedTransfer(shared.pages, layoutPage(shared)?.system ?? {},
      message.noteIds, { fromUserId: senderUserId, toUserId: message.toUserId });
  } catch (error) {
    return rejectionFromError(error, requestId, senderUserId, "sent",
      { operationId, toUserId: message.toUserId });
  }
  return writeNewOffer({
    message, senderUserId, recipientId: message.toUserId,
    selection: { noteIds: message.noteIds },
    operationId, sourceKind: "shared", sourcePageId: shared.id, transfer, requestId
  });
}

/** Direct private→peer offer rebuilt from the sender's live active workspace. */
export async function handleDirectPrivateSend(message, requestId, senderUserId) {
  if (actorProblem(message, senderUserId)) {
    return rejected(requestId, senderUserId, "sent", "forbidden", t("JN.Transfer.NotYours"));
  }
  const target = recipientProblem(message, senderUserId);
  if (target) return rejected(requestId, senderUserId, "sent", target.reason, target.message);
  const senderOutbox = privateStore.directOutbox(senderUserId);
  if (!senderOutbox) {
    return rejected(requestId, senderUserId, "sent", "noWorkspace",
      t("JN.Transfer.NoPrivateSpace"));
  }
  let workspacePage = null;
  try { workspacePage = privateStore.activeFor(senderUserId); } catch { workspacePage = null; }
  if (!workspacePage || workspacePage.id !== senderOutbox.workspacePageId) {
    return rejected(requestId, senderUserId, "sent", "noWorkspace",
      t("JN.Transfer.NoPrivateSpace"));
  }
  const selectionIssue = selectionProblem(message);
  if (selectionIssue) {
    return rejected(requestId, senderUserId, "sent", selectionIssue.reason, selectionIssue.message);
  }
  const operationId = operationIdFor(message);
  if (!operationId) {
    return rejected(requestId, senderUserId, "sent", "stale", t("JN.Transfer.Stale"));
  }
  const expected = {
    version: DIRECT_TRANSFER_VERSION,
    id: operationId,
    senderId: senderUserId,
    recipientId: message.toUserId,
    sourceKind: "private",
    sourcePageId: workspacePage.id,
    sourceIds: sortTransferSourceIds(message.noteIds)
  };
  const existing = await privateStore.directOutboxOffer(senderUserId, operationId);
  if (existing.ok) return priorResult(existing, expected, requestId, senderUserId);
  if (existing.reason && existing.reason !== "missing") {
    return rejected(requestId, senderUserId, "sent", "stale", t("JN.Transfer.Stale"));
  }
  if (message.noteIds.some(id =>
    privateNoteLockedByOther(workspacePage.id, senderUserId, id))
      || directEditBlocked(message.noteIds)) {
    return rejected(requestId, senderUserId, "sent", "locked", t("JN.Transfer.Locked"));
  }
  let workspace;
  try { workspace = privateStore.read(workspacePage); }
  catch (error) {
    return rejectionFromError(error, requestId, senderUserId, "sent",
      { operationId, toUserId: message.toUserId });
  }
  let transfer;
  try {
    transfer = buildPrivateTransfer(workspace, message.noteIds, {
      fromUserId: senderUserId, toUserId: message.toUserId
    });
  } catch (error) {
    return rejectionFromError(error, requestId, senderUserId, "sent",
      { operationId, toUserId: message.toUserId });
  }
  return writeNewOffer({
    message, senderUserId, recipientId: message.toUserId,
    selection: { noteIds: message.noteIds },
    operationId, sourceKind: "private", sourcePageId: workspacePage.id, transfer, requestId
  });
}

function decisionInput(message, senderUserId, action) {
  if (actorProblem(message, senderUserId, { allowSenderId: true })) {
    return {
      error: rejected(requestIdFor(message), senderUserId, action, "forbidden",
        t("JN.Transfer.NotYours"))
    };
  }
  if (message.toUserId !== undefined && message.toUserId !== senderUserId) {
    return {
      error: rejected(requestIdFor(message), senderUserId, action, "notYours",
        t("JN.Transfer.NotYours"))
    };
  }
  if (typeof message.transferId !== "string" || !message.transferId
      || message.transferId.length > 200) {
    return {
      error: rejected(requestIdFor(message), senderUserId, action, "stale",
        t("JN.Transfer.Stale"))
    };
  }
  const fingerprint = message.fingerprint ?? message.expectedFingerprint;
  if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    return {
      error: rejected(requestIdFor(message), senderUserId, action, "stale",
        t("JN.Transfer.Stale"))
    };
  }
  return { transferId: message.transferId, fingerprint };
}

function requestIdFor(message) {
  return message.requestId ?? null;
}

export async function handleDirectAcceptTransfer(message, requestId, senderUserId) {
  const input = decisionInput(message, senderUserId, "accepted");
  if (input.error) return { ...input.error, requestId };
  try {
    const result = await privateStore.acceptDirectTransfer(
      input.transferId, input.fingerprint, senderUserId);
    return applied(requestId, senderUserId, {
      action: "accepted",
      transferId: result.offer.id,
      operationId: result.offer.id,
      fromUserId: result.senderId,
      toUserId: senderUserId,
      count: result.count,
      droppedLinks: result.droppedLinks ?? 0,
      droppedWaypoints: result.droppedWaypoints ?? 0,
      ...(result.alreadyAccepted ? { alreadyAccepted: true } : {})
    });
  } catch (error) {
    return rejectionFromError(error, requestId, senderUserId, "accepted");
  }
}

export async function handleDirectDeclineTransfer(message, requestId, senderUserId) {
  const input = decisionInput(message, senderUserId, "declined");
  if (input.error) return { ...input.error, requestId };
  try {
    const result = await privateStore.declineDirectTransfer(
      input.transferId, input.fingerprint, senderUserId);
    return applied(requestId, senderUserId, {
      action: "declined",
      transferId: result.offer.id,
      operationId: result.offer.id,
      fromUserId: result.senderId,
      toUserId: senderUserId,
      count: result.count,
      droppedLinks: result.droppedLinks ?? 0,
      droppedWaypoints: result.droppedWaypoints ?? 0,
      ...(result.alreadyDeclined ? { alreadyDeclined: true } : {})
    });
  } catch (error) {
    return rejectionFromError(error, requestId, senderUserId, "declined");
  }
}
