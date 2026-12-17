import { getContainerIds } from "../../store/containers.mjs";
import { MAX_TRANSFER_STORAGE, privateStore } from "../../store/private-store.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import {
  MAX_TRANSFER_NOTES, MAX_TRANSFER_TEXT, buildPrivateTransfer, buildSharedTransfer,
  importPrivateTransfer
} from "../../private-transfer.mjs";
import { isSafeLabelId, isSafeTargetId } from "../../board/keys.mjs";
import { readLinks } from "../../board/link-store.mjs";
import {
  MODULE_ID, cleanIncomingAppearance, deepClone, fireThreadCreated, isObject, layoutPage,
  liveSharedNoteList, notePageName, pinRefNoteIds, sharedWorldWritable, unlockedOrReject
} from "../core.mjs";
import { acknowledgeWriteApplied, notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";
import { placeNewMember } from "../../visual-boards.mjs";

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

    const transferId = freshTransferId();
    try {
      await privateStore.addTransfer({ id: transferId, ...transfer });
    } catch (err) {
      notifyUser(senderUserId, err.message);
      return;
    }
    acknowledgeWriteApplied(senderUserId, {
      kind: "privateTransfer",
      action: "sent",
      transferId,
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
      await privateStore.save(page, result.workspace, privateStore.flags(page).rev ?? 0, {
        local: true, senderUserId
      });
      acknowledgeWriteApplied(senderUserId, { ...payload, action: "imported", count: result.imported.length });
    } catch (err) {
      notifyUser(senderUserId, err.message);
    }
    return;
  }

  const transferId = freshTransferId();
  try {
    await privateStore.addTransfer({ id: transferId, ...transfer });
  } catch (err) {
    notifyUser(senderUserId, err.message);
    return;
  }
  acknowledgeWriteApplied(senderUserId, { ...payload, action: "sent", transferId });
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
  if (!ids) return;
  const shared = game.journal.get(ids.shared);
  if (!shared) return;
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return;
  }
  if (!game.users.get(senderUserId)) return;

  const noteIds = Array.isArray(message.noteIds)
    ? message.noteIds
    : (typeof message.noteId === "string" ? [message.noteId] : []);
  if (!noteIds.length) {
    notifyUser(senderUserId, t("JN.Transfer.None"));
    return;
  }
  if (noteIds.length > MAX_TRANSFER_NOTES) {
    notifyUser(senderUserId, t("JN.Transfer.TooMany", { max: MAX_TRANSFER_NOTES }));
    return;
  }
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

  let transfer;
  try {
    transfer = buildPrivateTransfer(privateStore.read(page), noteIds, {
      fromUserId: senderUserId,
      toUserId: senderUserId,
      allowSelf: true
    });
  } catch (err) {
    notifyUser(senderUserId, err.message);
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

  const layout = layoutPage(shared);
  if (!layout) {
    notifyUser(senderUserId, t("JN.Notices.InvalidNotePayload"));
    return;
  }
  const layoutSystem = layout.system ?? {};
  const baseCards = isObject(layoutSystem.cards) ? layoutSystem.cards : {};
  const baseLabels = isObject(layoutSystem.labels) ? layoutSystem.labels : {};
  const basePins = isObject(layoutSystem.pins) ? layoutSystem.pins : {};
  const basePinLinks = isObject(layoutSystem.pinLinks) ? layoutSystem.pinLinks : {};
  const sharedNotes = {};
  for (const sharedPage of liveSharedNoteList(shared)) {
    sharedNotes[sharedPage.id] = sharedPage.system;
  }

  let imported;
  try {
    imported = importPrivateTransfer({
      notes: sharedNotes,
      layout: {
        cards: deepClone(baseCards),
        labels: deepClone(baseLabels),
        pins: deepClone(basePins),
        pinLinks: deepClone(basePinLinks),
        subBoards: deepClone(layoutSystem.subBoards ?? {}),
        viewport: null
      },
      trash: [],
      history: {}
    }, transfer, senderUserId);
  } catch (err) {
    notifyUser(senderUserId, err.message);
    return;
  }

  const now = Date.now();
  const createdPages = [];
  const layoutChanges = {};
  let layoutAttempted = false;
  try {
    for (const noteId of imported.imported) {
      if (!isSafeTargetId(noteId)) continue;
      const note = imported.workspace.notes[noteId];
      const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
      const created = await JournalEntryPage.create({
        _id: noteId,
        name: notePageName(noteId),
        type: `${MODULE_ID}.note`,
        system: {
          schemaVersion: 2,
          body: note.body,
          revision: 0,
          layout: note.layout,
          skin: note.skin,
          template: normalizeTemplateMeta(note.template),
          ...(creationTypeId ? { creationTypeId } : {}),
          attachment: note.attachment,
          // Publish deliberately creates a legacy (version 0) page from the private array. The
          // keyed adapter migrates it on the first shared link write; writing a half-built
          // linkMap here would race that migration and split the representation.
          links: note.links,
          linkStorageVersion: 0,
          ...(cleanIncomingAppearance(note.appearance) ? { appearance: cleanIncomingAppearance(note.appearance) } : {}),
          authorId: senderUserId,
          createdAt: now,
          updatedAt: now,
          deleted: null,
          lastSave: null
        }
      }, { parent: shared, keepId: true });
      createdPages.push(created);
      layoutChanges[`system.cards.${noteId}`] = imported.workspace.layout.cards[noteId];
    }
    for (const [labelId, label] of Object.entries(imported.workspace.layout.labels)) {
      if (isSafeLabelId(labelId) && !Object.hasOwn(baseLabels, labelId)) {
        layoutChanges[`system.labels.${labelId}`] = label;
      }
    }
    for (const [pinId, pin] of Object.entries(imported.workspace.layout.pins)) {
      if (isSafeTargetId(pinId) && !Object.hasOwn(basePins, pinId)) {
        layoutChanges[`system.pins.${pinId}`] = pin;
      }
    }
    for (const [linkId, link] of Object.entries(imported.workspace.layout.pinLinks)) {
      if (isSafeTargetId(linkId) && !Object.hasOwn(basePinLinks, linkId)) {
        layoutChanges[`system.pinLinks.${linkId}`] = link;
      }
    }
    if (imported.imported.some(id => {
      const card = imported.workspace.layout.cards[id];
      return placeNewMember(layout.system.subBoards, card, "cards", card?.boardId) !== card?.boardId;
    }) || imported.importedFreePins.some(id => {
      const pin = imported.workspace.layout.pins[id];
      return placeNewMember(layout.system.subBoards, pin, "pins", pin?.boardId) !== pin?.boardId;
    })) throw new Error("publication destination changed");
    // One layout write keeps cards and their attached labels/pins visible in the same pass.
    if (Object.keys(layoutChanges).length) {
      layoutAttempted = true;
      await layout.update(layoutChanges);
    }
  } catch (err) {
    console.error("Journalinator: private publish failed", err);
    if (!layoutAttempted) for (const created of createdPages) await created.delete().catch(() => {});
    notifyUser(senderUserId, t("JN.Notices.InvalidNotePayload"));
    return;
  }

  const newPins = imported.workspace.layout.pins;
  for (const created of createdPages) {
    const note = imported.workspace.notes[created.id];
    const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
    Hooks.callAll("journalinatorNoteCreated", {
      noteId: created.id,
      authorId: senderUserId,
      body: note.body,
      previousBody: "",
      layout: note.layout,
      skin: note.skin,
      ...(creationTypeId ? { creationTypeId } : {}),
      revision: 0,
      source: "paste",
      createdAt: now
    });
    for (const link of readLinks(created)) {
      fireThreadCreated({
        noteId: created.id,
        linkId: link.id,
        targetId: link.targetId,
        authorId: senderUserId,
        kind: "note-link",
        board: false
      });
    }
  }
  for (const [linkId, link] of Object.entries(imported.workspace.layout.pinLinks)) {
    if (Object.hasOwn(basePinLinks, linkId)) continue;
    const sourceNotes = pinRefNoteIds(link.source, newPins);
    const targetNotes = pinRefNoteIds(link.target, newPins);
    fireThreadCreated({
      noteId: sourceNotes[0] ?? "",
      linkId,
      targetId: targetNotes[0] ?? "",
      authorId: senderUserId,
      kind: "pin-link",
      board: true
    });
  }

  acknowledgeWriteApplied(senderUserId, {
    kind: "publish",
    action: "published",
    count: createdPages.length,
    noteIds: createdPages.map(created => created.id)
  });
}
