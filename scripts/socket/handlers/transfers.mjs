import { getContainerIds } from "../../store/containers.mjs";
import { MAX_TRANSFER_STORAGE, privateStore } from "../../store/private-store.mjs";
import {
  MAX_TRANSFER_NOTES, MAX_TRANSFER_TEXT, buildPrivateTransfer, buildSharedTransfer,
  importPrivateTransfer
} from "../../private-transfer.mjs";
import {
  MODULE_ID, layoutPage, sharedWorldWritable, unlockedOrReject
} from "../core.mjs";
import { acknowledgeWriteApplied, notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";
import { stableHash } from "../../clipboard-model.mjs";
import { handleClipboardPasteShared, handleClipboardStatus } from "./clipboard.mjs";

/** A pending-transfer id that is not already stored on the private container. */
function freshTransferId() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = foundry.utils.randomID();
    if (!privateStore.transfer(id)) return id;
  }
  let id = foundry.utils.randomID();
  while (privateStore.transfer(id)) id += "x";
  return id.slice(0, 64);
}

/**
 * Private-to-private copies are GM-mediated like every other write, but never touch the shared
 * journal. The active GM's write queue serializes send/accept/decline; the sender/recipient below
 * come from the verified socket relay, never from the message.
 */
export async function handlePrivateTransferMessage(message, senderUserId) {
  if (!getContainerIds()) return;

  if (message.type === "sendPrivateTransfer") {
    if (typeof message.toUserId !== "string" || !message.toUserId) {
      notifyUser(senderUserId, t("JN.Transfer.UserMissing"));
      return;
    }
    if (message.toUserId === senderUserId) {
      notifyUser(senderUserId, t("JN.Transfer.Self"));
      return;
    }
    if (!game.users.get(message.toUserId)) {
      notifyUser(senderUserId, t("JN.Transfer.UserMissing"));
      return;
    }
    if (!game.users.get(senderUserId)) return;
    let page;
    try {
      page = privateStore.activeFor(senderUserId);
    } catch (err) {
      notifyUser(senderUserId, err.message);
      return;
    }
    if (!page) {
      notifyUser(senderUserId, t("JN.Transfer.NoPrivateSpace"));
      return;
    }
    if (!Array.isArray(message.noteIds) || !message.noteIds.length) {
      notifyUser(senderUserId, t("JN.Transfer.None"));
      return;
    }
    if (message.noteIds.length > MAX_TRANSFER_NOTES) {
      notifyUser(senderUserId, t("JN.Transfer.TooMany", { max: MAX_TRANSFER_NOTES }));
      return;
    }

    const transferId = typeof message.operationId === "string"
      && /^[A-Za-z0-9_-]{8,100}$/.test(message.operationId)
      ? message.operationId : freshTransferId();
    const prior = privateStore.sentTransferReceipt(transferId);
    if (prior) {
      if (prior.fromUserId !== senderUserId || prior.toUserId !== message.toUserId
          || prior.sourceIdsHash !== stableHash(message.noteIds)) return;
      if (!prior.verified) {
        const stored = privateStore.rawTransfers()[transferId];
        if (stored) {
          try { await privateStore.addTransfer(stored); }
          catch (error) { notifyUser(senderUserId, error.message); return; }
        }
      }
      if (privateStore.sentTransferReceipt(transferId)?.verified) {
        acknowledgeWriteApplied(senderUserId, { kind: "privateTransfer", action: "sent",
          transferId, operationId: transferId, count: prior.count,
          droppedLinks: prior.droppedLinks, droppedWaypoints: prior.droppedWaypoints,
          toUserId: message.toUserId });
        return;
      }
    }

    let transfer;
    try {
      transfer = buildPrivateTransfer(privateStore.read(page), message.noteIds, {
        fromUserId: senderUserId,
        toUserId: message.toUserId
      });
    } catch (err) {
      notifyUser(senderUserId, err.message);
      return;
    }

    try {
      await privateStore.addTransfer({ id: transferId, ...transfer });
    } catch (err) {
      const after = privateStore.sentTransferReceipt(transferId);
      if (after?.verified && after.fromUserId === senderUserId && after.toUserId === message.toUserId
          && after.sourceIdsHash === stableHash(message.noteIds)) {
        acknowledgeWriteApplied(senderUserId, { kind: "privateTransfer", action: "sent",
          transferId, operationId: transferId, count: after.count,
          droppedLinks: after.droppedLinks, droppedWaypoints: after.droppedWaypoints,
          toUserId: message.toUserId });
        return;
      }
      notifyUser(senderUserId, err.message);
      return;
    }
    acknowledgeWriteApplied(senderUserId, {
      kind: "privateTransfer",
      action: "sent",
      transferId,
      operationId: transferId,
      count: transfer.summary.count,
      droppedLinks: transfer.summary.droppedLinks ?? 0,
      droppedWaypoints: transfer.summary.droppedWaypoints ?? 0,
      toUserId: message.toUserId
    });
    return;
  }

  if (message.type === "acceptPrivateTransfer" || message.type === "declinePrivateTransfer") {
    const transferId = message.transferId;
    if (typeof transferId !== "string" || !transferId) {
      notifyUser(senderUserId, t("JN.Transfer.Stale"));
      return;
    }
    const record = privateStore.transfer(transferId);
    if (!record) {
      notifyUser(senderUserId, t("JN.Transfer.Stale"));
      return;
    }
    if (record.toUserId !== senderUserId) {
      notifyUser(senderUserId, t("JN.Transfer.NotYours"));
      return;
    }
    try {
      if (message.type === "acceptPrivateTransfer") {
        const result = await privateStore.acceptTransfer(transferId, senderUserId);
        acknowledgeWriteApplied(senderUserId, {
          kind: "privateTransfer",
          action: "accepted",
          count: result.count,
          droppedLinks: result.droppedLinks ?? 0,
          droppedWaypoints: result.droppedWaypoints ?? 0
        });
      } else {
        const result = await privateStore.declineTransfer(transferId, senderUserId);
        acknowledgeWriteApplied(senderUserId, {
          kind: "privateTransfer", action: "declined", count: result.count
        });
      }
    } catch (err) {
      notifyUser(senderUserId, err.message);
    }
  }
}

/**
 * Copies shared v2 notes into a private workspace. The active GM reads only the shared journal,
 * so the transfer carries the current body/layout/skin/attachment/links payload and nothing from
 * the private side. Another user's copy goes through the pending-offer inbox; a self-copy imports
 * directly into the sender's active private page.
 */
export async function handleSharedTransferMessage(message, senderUserId) {
  const ids = getContainerIds();
  if (!ids) return;
  const shared = game.journal.get(ids.shared);
  if (!shared) return;
  // Copying legacy/incompatible shared data into a private workspace would smuggle it past the
  // read-only shared-world gate. Private workspace transfer commands are handled elsewhere.
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return;
  }

  const toUserId = message.toUserId;
  if (typeof toUserId !== "string" || !toUserId) {
    notifyUser(senderUserId, t("JN.Transfer.UserMissing"));
    return;
  }
  if (!game.users.get(senderUserId)) return;
  if (!game.users.get(toUserId)) {
    notifyUser(senderUserId, t("JN.Transfer.UserMissing"));
    return;
  }
  if (!Array.isArray(message.noteIds) || !message.noteIds.length) {
    notifyUser(senderUserId, t("JN.Transfer.None"));
    return;
  }
  if (message.noteIds.length > MAX_TRANSFER_NOTES) {
    notifyUser(senderUserId, t("JN.Transfer.TooMany", { max: MAX_TRANSFER_NOTES }));
    return;
  }
  const transferId = typeof message.operationId === "string"
    && /^[A-Za-z0-9_-]{8,100}$/.test(message.operationId)
    ? message.operationId : freshTransferId();
  const selfSourceHash = stableHash({ kind: "shared-self", noteIds: message.noteIds,
    userId: senderUserId });
  if (toUserId === senderUserId && message.operationId) {
    let selfPage;
    try { selfPage = privateStore.activeFor(senderUserId); }
    catch { selfPage = null; }
    const inspected = selfPage && privateStore.inspectWorkspace(selfPage);
    const receipt = inspected?.workspace?.clipboardReceipts?.[transferId];
    if (receipt) {
      if (receipt.userId !== senderUserId || receipt.sourceHash !== selfSourceHash
          || !receipt.noteIds.every(id => inspected.workspace.notes?.[id]
            && inspected.workspace.layout.cards?.[id])) return;
      acknowledgeWriteApplied(senderUserId, { kind: "privateTransfer", action: "imported",
        operationId: transferId, count: receipt.noteIds.length, toUserId });
      return;
    }
  }
  if (toUserId !== senderUserId) {
    const prior = privateStore.sentTransferReceipt(transferId);
    if (prior) {
      if (prior.fromUserId !== senderUserId || prior.toUserId !== toUserId
          || prior.sourceIdsHash !== stableHash(message.noteIds)) return;
      if (!prior.verified) {
        const stored = privateStore.rawTransfers()[transferId];
        if (stored) {
          try { await privateStore.addTransfer(stored); }
          catch (error) { notifyUser(senderUserId, error.message); return; }
        }
      }
      if (privateStore.sentTransferReceipt(transferId)?.verified) {
        acknowledgeWriteApplied(senderUserId, { kind: "privateTransfer", action: "sent",
          transferId, operationId: transferId, count: prior.count,
          droppedLinks: prior.droppedLinks, droppedWaypoints: prior.droppedWaypoints,
          toUserId });
        return;
      }
    }
  }
  // A note being edited has uncommitted text; never copy a half-state to a private workspace.
  if (!unlockedOrReject(message.noteIds, senderUserId)) return;

  const layout = layoutPage(shared)?.system ?? {};
  let transfer;
  try {
    transfer = buildSharedTransfer(shared.pages, layout, message.noteIds, {
      fromUserId: senderUserId,
      toUserId
    });
  } catch (err) {
    notifyUser(senderUserId, err.message);
    return;
  }

  const payload = {
    kind: "privateTransfer",
    count: transfer.summary.count,
    droppedLinks: transfer.summary.droppedLinks ?? 0,
    droppedWaypoints: transfer.summary.droppedWaypoints ?? 0,
    toUserId
  };

  if (toUserId === senderUserId) {
    let page;
    try {
      page = privateStore.activeFor(senderUserId);
    } catch (err) {
      notifyUser(senderUserId, err.message);
      return;
    }
    if (!page) {
      notifyUser(senderUserId, t("JN.Transfer.NoPrivateSpace"));
      return;
    }
    let serialized;
    try {
      serialized = JSON.stringify(transfer);
    } catch {
      notifyUser(senderUserId, t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_TEXT }));
      return;
    }
    if (serialized.length > MAX_TRANSFER_STORAGE) {
      notifyUser(senderUserId, t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_TEXT }));
      return;
    }
    try {
      const result = importPrivateTransfer(privateStore.read(page), transfer, senderUserId);
      if (message.operationId) {
        result.workspace.clipboardReceipts ??= {};
        result.workspace.clipboardReceipts[transferId] = { kind: "import",
          intentHash: stableHash(transfer), sourceHash: selfSourceHash,
          userId: senderUserId, noteIds: result.imported.slice(),
          freePinIds: result.importedFreePins.slice(), at: Date.now() };
      }
      await privateStore.save(page, result.workspace, privateStore.flags(page).rev ?? 0, {
        local: true, senderUserId
      });
      acknowledgeWriteApplied(senderUserId, { ...payload, action: "imported",
        operationId: transferId, count: result.imported.length });
    } catch (err) {
      const after = privateStore.inspectWorkspace(page);
      const receipt = after?.workspace?.clipboardReceipts?.[transferId];
      if (receipt?.userId === senderUserId && receipt.sourceHash === selfSourceHash) {
        acknowledgeWriteApplied(senderUserId, { ...payload, action: "imported",
          operationId: transferId, count: receipt.noteIds.length });
        return;
      }
      notifyUser(senderUserId, err.message);
    }
    return;
  }

  try {
    await privateStore.addTransfer({ id: transferId, ...transfer });
  } catch (err) {
    const after = privateStore.sentTransferReceipt(transferId);
    if (after?.verified && after.fromUserId === senderUserId && after.toUserId === toUserId
        && after.sourceIdsHash === stableHash(message.noteIds)) {
      acknowledgeWriteApplied(senderUserId, { ...payload, action: "sent",
        transferId, operationId: transferId });
      return;
    }
    notifyUser(senderUserId, err.message);
    return;
  }
  acknowledgeWriteApplied(senderUserId, { ...payload, action: "sent",
    transferId, operationId: transferId });
}

/**
 * Publishing a private v2 selection to the shared canvas.
 *
 * The private source is never touched. The same pure importer used by inbox acceptance allocates
 * fresh note/link/label/pin/pinLink ids and remaps internal relationships; the active GM then
 * writes one new shared page per note. Existing shared notes are seeded into the placement
 * workspace only so fresh ids cannot collide and cards avoid the real board footprint.
 *
 * Only shared activity is recorded: one `journalinatorNoteCreated` per new page (with imported
 * body insertion counters, source `paste`) and one `journalinatorThreadCreated` per committed new
 * note link/pin link. Private transfers and private history never reach these hooks.
 */
export async function handlePublishPrivateMessage(message, senderUserId) {
  const ids = getContainerIds();
  const shared = ids && game.journal.get(ids.shared);
  if (!shared || !sharedWorldWritable(shared) || !game.users.get(senderUserId)) return;
  const operationId = typeof message.operationId === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(message.operationId)
    ? message.operationId : null;
  if (!operationId) return;
  const noteIds = Array.isArray(message.noteIds) ? message.noteIds :
    (typeof message.noteId === "string" ? [message.noteId] : []);
  if (!noteIds.length || noteIds.length > MAX_TRANSFER_NOTES) return;
  const receipt = layoutPage(shared)?.flags?.[MODULE_ID]?.clipboardReceipts
    ?.[`${senderUserId}_${operationId}`];
  if (receipt?.type === "clipboardPasteApplied"
      && receipt.userId === senderUserId
      && receipt.sourceIdsHash === stableHash(noteIds)) {
    const status = handleClipboardStatus(shared, { operationId, requestId: message.requestId },
      senderUserId);
    if (status?.found && status.result?.type === "clipboardPasteApplied") {
      acknowledgeWriteApplied(senderUserId, { kind: "publish", action: "published",
        operationId, count: status.result.noteIds.length, noteIds: status.result.noteIds });
      return { type: "publishApplied", requestId: message.requestId, operationId,
        count: status.result.noteIds.length, noteIds: status.result.noteIds, replayed: true };
    }
  }
  let page;
  try { page = privateStore.activeFor(senderUserId); }
  catch (error) { notifyUser(senderUserId, error.message); return; }
  if (!page) return;
  let transfer;
  try {
    transfer = buildPrivateTransfer(privateStore.read(page), noteIds, {
      fromUserId: senderUserId, toUserId: senderUserId, allowSelf: true
    });
    // The builder's envelope clock is not part of the source intent. The persisted note,
    // graph and layout values still bind this operation on each retry.
    transfer.createdAt = 0;
    if (JSON.stringify(transfer).length > MAX_TRANSFER_STORAGE) return;
  } catch (error) { notifyUser(senderUserId, error.message); return; }
  const result = await handleClipboardPasteShared(shared, {
    type: "clipboardPasteShared", requestId: message.requestId, operationId,
    transfer: { ...transfer, clipboardVersion: 1 }, publication: true,
    publicationSourceIds: noteIds,
    placement: null, offset: { x: 0, y: 0 }
  }, senderUserId);
  if (result?.type !== "clipboardPasteApplied") return;
  acknowledgeWriteApplied(senderUserId, {
    kind: "publish", action: "published", operationId,
    count: result.noteIds.length, noteIds: result.noteIds
  });
  return { type: "publishApplied", requestId: message.requestId, operationId,
    noteIds: result.noteIds, count: result.noteIds.length, replayed: !!result.replayed };
}
