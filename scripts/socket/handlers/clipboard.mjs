/** Confirmed shared-canvas clipboard paste, same-canvas move and cut-source cleanup. */
import {
  MAX_TRANSFER_NOTES, MAX_TRANSFER_TEXT, importPrivateTransfer
} from "../../private-transfer.mjs";
import { directEditBlocked } from "../direct-editor.mjs";
import {
  sharedSourceExpectation, sameExpectation, stableHash
} from "../../clipboard-model.mjs";
import { endpointPinRef, routePinRef } from "../../board/pin-merge.mjs";
import { applyFoundryChanges, LINK_STORAGE_FIELDS, LINK_STORAGE_VERSION, readLinks }
  from "../../board/link-store.mjs";
import { planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import { validAnchorId } from "../../anchors.mjs";
import { validPinPosition } from "../../board-pins.mjs";
import {
  DOCUMENT_ID_RE, MODULE_ID, allSharedNoteList, cleanIncomingAppearance, commitSharedGraph,
  deepClone, fireThreadCreated, isLiveSharedNotePage, isObject, layoutPage, notePageName,
  pinRefNoteIds, reportGraphFailure, sharedWorldWritable, unlockedOrReject
} from "../core.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";
import { placeNewMember, planLayoutMotion } from "../../visual-boards.mjs";
import { isDirectWriteMode, sharedPageOwnership } from "../../store/write-mode.mjs";
import { handleDirectDeleteNote } from "../direct-notes.mjs";
import { privateStore } from "../../store/private-store.mjs";

const MAX_RECEIPTS = 200;
const receipts = new Map();
const DURABLE_RECEIPTS = "clipboardReceipts";

function durableKey(userId, operationId) {
  return /^[A-Za-z0-9_-]{1,100}$/.test(userId) && safeOperationId(operationId)
    ? `${userId}_${operationId}` : null;
}

function durableReceipts(layout) {
  return layout?.flags?.[MODULE_ID]?.[DURABLE_RECEIPTS] ?? {};
}

function durableReceipt(shared, userId, operationId) {
  const key = durableKey(userId, operationId);
  return key ? durableReceipts(layoutPage(shared))?.[key] ?? null : null;
}

function partialDestination(shared, userId, operationId) {
  return allSharedNoteList(shared).some(page => {
    const marker = page.flags?.[MODULE_ID]?.clipboardOperation;
    return marker?.userId === userId && marker?.operationId === operationId;
  });
}

function completePasteDestination(shared, receipt) {
  if (receipt?.type !== "clipboardPasteApplied" || !receipt.result) return false;
  const layout = layoutPage(shared)?.system;
  if (!layout) return false;
  return receipt.result.noteIds?.every(id => {
    const card = layout.cards?.[id];
    const page = shared.pages.get(id);
    return isLiveSharedNotePage(page) && !!card?.boardId
      && (!receipt.hashes || (receipt.hashes.pages?.[id] === stableHash(pastePageValue(page.system))
        && receipt.hashes.cards?.[id] === stableHash(card)))
      && placeNewMember(layout.subBoards, card, "cards", card.boardId) === card.boardId;
  }) && receipt.result.freePinIds?.every(id => {
    const pin = layout.pins?.[id];
    return !!pin?.boardId && (!receipt.hashes || receipt.hashes.pins?.[id] === stableHash(pin))
      && placeNewMember(layout.subBoards, pin, "pins", pin.boardId) === pin.boardId;
  }) && (!receipt.hashes || ["labels", "pins", "pinLinks"].every(kind =>
    Object.entries(receipt.hashes[kind] ?? {}).every(([id, hash]) =>
      stableHash(layout[kind]?.[id]) === hash)));
}

async function confirmPasteReceipt(shared, userId, operationId) {
  const receipt = durableReceipt(shared, userId, operationId);
  if (!completePasteDestination(shared, receipt)) return false;
  if (receipt.verified === true) return true;
  const layout = layoutPage(shared);
  await writeDurableReceipt(layout, userId, operationId, { ...receipt, verified: true });
  const after = durableReceipt(shared, userId, operationId);
  return after?.verified === true && completePasteDestination(shared, after);
}

function pastePageValue(system) {
  return {
    body: system?.body, layout: system?.layout, skin: system?.skin,
    template: system?.template, creationTypeId: system?.creationTypeId ?? "",
    attachment: system?.attachment, links: system?.links,
    appearance: system?.appearance ?? null, authorId: system?.authorId,
    revision: system?.revision, deleted: system?.deleted ?? null
  };
}

function pastePlanHashes(imported, base) {
  const hashes = { pages: {}, cards: {}, labels: {}, pins: {}, pinLinks: {} };
  for (const id of imported.imported) hashes.pages[id] = stableHash(pastePageValue(imported.workspace.notes[id]));
  for (const id of imported.imported) hashes.cards[id] = stableHash(imported.workspace.layout.cards[id]);
  for (const kind of ["labels", "pins", "pinLinks"]) {
    for (const [id, value] of Object.entries(imported.workspace.layout[kind])) {
      if (!Object.hasOwn(base[kind], id)) hashes[kind][id] = stableHash(value);
    }
  }
  return hashes;
}

function plannedIdAllocator(seed) {
  let sequence = 0;
  return taken => {
    const value = `${seed}:${sequence++}`;
    const id = `${stableHash(`a:${value}`)}${stableHash(`b:${value}`)}`;
    if (taken.has(id)) throw new Error("clipboard destination id conflict");
    taken.add(id);
    return id;
  };
}

async function writeDurableReceipt(layout, userId, operationId, record) {
  const key = durableKey(userId, operationId);
  if (!key || !layout) return false;
  const changes = { [`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`]: record };
  const current = durableReceipts(layout);
  const older = Object.entries(current).filter(([id]) => id !== key)
    .filter(([, value]) => value?.type !== "clipboardSourcePending"
      && value?.type !== "clipboardPastePending")
    .sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0));
  for (const [id] of older.slice(0, Math.max(0, older.length - MAX_RECEIPTS + 1))) {
    changes[`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.-=${id}`] = null;
  }
  try {
    const result = await layout.update(changes);
    return result !== null && result !== false;
  } catch (error) {
    console.error("Journalinator: clipboard receipt write failed", error);
    return false;
  }
}

function operationKey(userId, operationId) {
  return `${userId}\u0000${operationId}`;
}

function safeOperationId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(value) ? value : "";
}

function remember(userId, operationId, payload) {
  if (!operationId) return payload;
  const key = operationKey(userId, operationId);
  receipts.delete(key);
  receipts.set(key, deepClone(payload));
  while (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.keys().next().value);
  return payload;
}

function replay(userId, operationId) {
  if (!operationId) return null;
  const value = receipts.get(operationKey(userId, operationId));
  return value ? deepClone(value) : null;
}

function reply(message, type, fields = {}) {
  return { type, requestId: message.requestId, ...fields };
}

function normalizedIds(value, limit) {
  if (!Array.isArray(value) || value.length > limit) return null;
  const ids = [];
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== "string" || !DOCUMENT_ID_RE.test(id) || seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function normalizedPinIds(value) {
  if (!Array.isArray(value) || value.length > 2000) return null;
  const ids = [];
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || seen.has(id)) return null;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function sourceStillValid(shared, expectation, noteIds, freePinIds) {
  const layout = layoutPage(shared)?.system ?? {};
  const current = sharedSourceExpectation(shared.pages, layout, noteIds, freePinIds);
  return sameExpectation(current, expectation);
}

function expectationFields(expectation) {
  if (!isObject(expectation) || !Array.isArray(expectation.notes) || !Array.isArray(expectation.freePins)) {
    return null;
  }
  const notes = [];
  const freePins = [];
  for (const note of expectation.notes) {
    if (!isObject(note) || typeof note.id !== "string" || !DOCUMENT_ID_RE.test(note.id)
        || !Number.isInteger(note.revision)
        || typeof note.bodyHash !== "string" || typeof note.linksHash !== "string"
        || typeof note.cardHash !== "string" || typeof note.pinsHash !== "string") return null;
    notes.push({
      id: note.id, revision: note.revision, bodyHash: note.bodyHash,
      linksHash: note.linksHash,
      appearanceHash: typeof note.appearanceHash === "string" ? note.appearanceHash : "",
      attachmentHash: typeof note.attachmentHash === "string" ? note.attachmentHash : "",
      cardHash: note.cardHash, pinsHash: note.pinsHash,
      pinLinksHash: typeof note.pinLinksHash === "string" ? note.pinLinksHash : "",
      labelsHash: typeof note.labelsHash === "string" ? note.labelsHash : ""
    });
  }
  for (const pin of expectation.freePins) {
    if (!isObject(pin) || typeof pin.id !== "string" || typeof pin.hash !== "string") return null;
    freePins.push({
      id: pin.id, hash: pin.hash,
      pinLinksHash: typeof pin.pinLinksHash === "string" ? pin.pinLinksHash : ""
    });
  }
  return { notes, freePins };
}

function receiptResult(userId, operationId, type, fields = {}) {
  const payload = { type, operationId, forUserId: userId, ...fields };
  return remember(userId, operationId, payload);
}

function isKeyedPage(page) {
  const version = page?.system?.[LINK_STORAGE_FIELDS.version];
  return Number(version) >= LINK_STORAGE_VERSION.KEYED;
}

function endpointRemoved(link, ownerId, removedRefs) {
  return removedRefs.size > 0
    && (removedRefs.has(endpointPinRef(link, ownerId, "source"))
      || removedRefs.has(endpointPinRef(link, link.targetId, "target")));
}

/**
 * Plan the link cleanup for a Cut.
 *
 * A link whose endpoint is one of the removed free pins is deleted. A surviving link only loses
 * the route waypoints that belong to the removed pins or the cut notes.
 *
 * Version-1 pages go through `link-write.mjs`: one tombstone/field path per affected link, so an
 * unrelated link or another player's edit is never overwritten and no whole `system.links` array
 * is written. Legacy (version 0) pages keep the existing array path for rollout compatibility:
 * the array is still authoritative there, and rewriting it with a keyed plan would leave the
 * legacy projection stale (and would silently migrate the page during a Cut, breaking the
 * array-based Undo snapshot). New paste/publish pages start at version 0 and migrate on their
 * first *link* write; a Cut only patches waypoints, so it is not that migration point.
 */
function planCutLinkCleanup(shared, { removedRefs, deletedIds, at, by }) {
  const pageWrites = [];
  const owners = new Set();
  for (const owner of allSharedNoteList(shared)) {
    const links = readLinks(owner);
    if (!links.length) continue;

    if (!isKeyedPage(owner)) {
      let changed = false;
      const kept = [];
      for (const link of links) {
        if (endpointRemoved(link, owner.id, removedRefs)) {
          changed = true;
          continue;
        }
        let next = link;
        if (removedRefs.size && Array.isArray(link.routeAnchors)
            && link.routeAnchors.some(entry => removedRefs.has(routePinRef(entry)))) {
          next = { ...next, routeAnchors: next.routeAnchors.filter(
            entry => !removedRefs.has(routePinRef(entry))
          ) };
        }
        if (deletedIds.size && Array.isArray(next.routeAnchors)
            && next.routeAnchors.some(entry => deletedIds.has(entry?.noteId))) {
          next = { ...next, routeAnchors: next.routeAnchors.filter(
            entry => !deletedIds.has(entry?.noteId)
          ) };
        }
        if (next !== link) changed = true;
        kept.push(next);
      }
      if (!changed) continue;
      pageWrites.push([owner, { "system.links": kept }]);
      owners.add(owner.id);
      continue;
    }

    const actions = [];
    for (const link of links) {
      if (endpointRemoved(link, owner.id, removedRefs)) {
        actions.push({ kind: "delete", link });
        continue;
      }
      const routes = Array.isArray(link.routeAnchors) ? link.routeAnchors : null;
      if (!routes || !routes.length) continue;
      const kept = routes.filter(entry => {
        if (removedRefs.size && removedRefs.has(routePinRef(entry))) return false;
        return !(deletedIds.size && typeof entry?.noteId === "string"
          && deletedIds.has(entry.noteId));
      });
      if (kept.length !== routes.length) {
        actions.push({ kind: "patch", link, routeAnchors: kept });
      }
    }
    if (!actions.length) continue;

    const changes = {};
    // `projected` advances after each plan so a delete's tombstone blocks a later patch and a
    // migration's new keys are visible to the next plan. Changes are merged into one update.
    let projected = owner;
    let failed = null;
    for (const action of actions) {
      const plan = action.kind === "delete"
        ? planDeleteLink(projected, action.link.id, { at, by, reason: "cut" }, { at, by })
        : planPatchLink(projected, action.link.id, { routeAnchors: action.routeAnchors },
          { at, by });
      if (!plan.ok) {
        failed = plan.reason;
        break;
      }
      Object.assign(changes, plan.changes);
      projected = { system: applyFoundryChanges(projected.system, plan.changes) };
    }
    if (failed) return { ok: false, reason: failed };
    pageWrites.push([owner, changes]);
    owners.add(owner.id);
  }
  return { ok: true, pageWrites, owners };
}

/** Validate a Cut's captured source before touching the destination. */
export function handleClipboardValidateSource(shared, message, senderUserId) {
  const expectation = expectationFields(message.expectation);
  const noteIds = normalizedIds(message.noteIds, MAX_TRANSFER_NOTES);
  const freePinIds = normalizedPinIds(message.freePinIds);
  if (!expectation || !noteIds || !freePinIds) {
    return reply(message, "clipboardSourceValid", { valid: false, reason: "invalid" });
  }
  const valid = sourceStillValid(shared, expectation, noteIds, freePinIds);
  return reply(message, "clipboardSourceValid", {
    valid, reason: valid ? "" : "stale", noteIds, freePinIds
  });
}

/** Paste one clipboard graph onto the shared canvas. The whole bundle is one history step. */
export async function handleClipboardPasteShared(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const prior = durableReceipt(shared, senderUserId, operationId);
  const sourceIdsHash = message.publication === true
    ? stableHash(message.publicationSourceIds ?? []) : "";
  const incomingIntentHash = stableHash({ transfer: message.transfer,
    placement: message.publication === true ? null : message.placement,
    publication: message.publication === true,
    offset: Number.isFinite(message.offset?.x) && Number.isFinite(message.offset?.y)
      ? { x: message.offset.x, y: message.offset.y } : { x: 0, y: 0 },
    sourceExpectation: message.sourceExpectation ?? null });
  if (!durableKey(senderUserId, operationId)) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid-operation" });
  }
  if (prior && prior.sourceIdsHash !== sourceIdsHash) {
      return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
  }
  if (prior && prior.intentHash !== incomingIntentHash) {
      return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
  }
  if (prior?.verified === true && !completePasteDestination(shared, prior)) {
    return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
  }
  if (completePasteDestination(shared, prior)) {
    if (!await confirmPasteReceipt(shared, senderUserId, operationId)) {
      return reply(message, "clipboardRejected", { operationId, reason: "receipt-write-failed" });
    }
    return { ...prior.result, requestId: message.requestId, replayed: true };
  }
  if (prior && prior.type !== "clipboardPastePending"
        && prior.type !== "clipboardPasteApplied") {
      return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
  }
  if (!prior && partialDestination(shared, senderUserId, operationId)) {
      return reply(message, "clipboardRejected", { operationId, reason: "partial-destination" });
  }
  const existing = replay(senderUserId, operationId);
  if (existing && !prior) return { ...existing, requestId: message.requestId, replayed: true };

  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return reply(message, "clipboardRejected", { operationId, reason: "incompatible" });
  }
  const transfer = message.transfer;
  const freePins = isObject(transfer?.freePins) ? transfer.freePins : {};
  const freePinEntries = Object.entries(freePins);
  const pinLinks = isObject(transfer?.pinLinks) ? transfer.pinLinks : {};
  if (!isObject(transfer) || transfer.clipboardVersion !== 1
      || !Array.isArray(transfer.notes) || transfer.notes.length > MAX_TRANSFER_NOTES
      || (!transfer.notes.length && !freePinEntries.length)
      || freePinEntries.length > 2000 || Object.keys(pinLinks).length > 2000) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  }
  for (const [pinId, pin] of freePinEntries) {
    if (!validAnchorId(pinId) || !isObject(pin) || pin.noteId
        || !validPinPosition("", pin.x, pin.y)) {
      return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
    }
  }
  for (const [linkId, link] of Object.entries(pinLinks)) {
    if (!validAnchorId(linkId) || !isObject(link)
        || typeof link.source !== "string" || typeof link.target !== "string") {
      return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
    }
  }
  const placement = Number.isFinite(message.placement?.x) && Number.isFinite(message.placement?.y)
    ? { x: message.placement.x, y: message.placement.y } : null;
  const offset = Number.isFinite(message.offset?.x) && Number.isFinite(message.offset?.y)
    ? { x: message.offset.x, y: message.offset.y } : { x: 0, y: 0 };
  if (!placement && message.publication !== true) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  }
  const intentHash = stableHash({ transfer, placement, offset,
    sourceExpectation: message.sourceExpectation ?? null,
    publication: message.publication === true });
  if (prior && (prior.intentHash !== intentHash || prior.userId !== senderUserId)) {
    return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
  }

  // A Cut validates its source before any destination write.
  if (message.sourceExpectation) {
    const expectation = expectationFields(message.sourceExpectation);
    const sourceNoteIds = normalizedIds(message.sourceNoteIds, MAX_TRANSFER_NOTES);
    const sourcePinIds = normalizedPinIds(message.sourceFreePinIds);
    if (!expectation || !sourceNoteIds || !sourcePinIds
        || !sourceStillValid(shared, expectation, sourceNoteIds, sourcePinIds)) {
      return reply(message, "clipboardRejected", {
        operationId, reason: "stale-source"
      });
    }
    if (!unlockedOrReject(sourceNoteIds, senderUserId)) {
      return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
    }
  }

  const layout = layoutPage(shared);
  if (!layout) return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  const layoutSystem = layout.system ?? {};
  const baseCards = isObject(layoutSystem.cards) ? layoutSystem.cards : {};
  const baseLabels = isObject(layoutSystem.labels) ? layoutSystem.labels : {};
  const basePins = isObject(layoutSystem.pins) ? layoutSystem.pins : {};
  const basePinLinks = isObject(layoutSystem.pinLinks) ? layoutSystem.pinLinks : {};
  const previousIds = prior?.hashes ?? { pages: {}, cards: {}, labels: {}, pins: {}, pinLinks: {} };
  const withoutPlanned = (kind, values) => Object.fromEntries(Object.entries(values)
    .filter(([id]) => !Object.hasOwn(previousIds[kind] ?? {}, id)));
  const sharedNotes = {};
  for (const page of allSharedNoteList(shared)) {
    if (!Object.hasOwn(previousIds.pages ?? {}, page.id)) sharedNotes[page.id] = page.system;
  }

  let imported;
  try {
    imported = importPrivateTransfer({
      notes: sharedNotes,
      layout: {
        cards: deepClone(withoutPlanned("cards", baseCards)),
        labels: deepClone(withoutPlanned("labels", baseLabels)),
        pins: deepClone(withoutPlanned("pins", basePins)),
        pinLinks: deepClone(withoutPlanned("pinLinks", basePinLinks)),
        subBoards: deepClone(layoutSystem.subBoards ?? {}), viewport: null
      },
      trash: [], history: {}
    }, transfer, senderUserId, { placement, offset,
      preserveRelative: message.publication === true ? false : true,
      allocateId: plannedIdAllocator(`${senderUserId}:${operationId}`),
      importedAt: prior?.at ?? Date.now() });
  } catch (error) {
    notifyUser(senderUserId, error.message);
    return reply(message, "clipboardRejected", { operationId, reason: "invalid-transfer" });
  }

  let totalText = 0;
  for (const noteId of imported.imported) {
    totalText += String(imported.workspace.notes[noteId]?.body ?? "").length;
  }
  if (totalText > MAX_TRANSFER_TEXT) {
    return reply(message, "clipboardRejected", { operationId, reason: "too-large" });
  }

  const hashes = pastePlanHashes(imported, {
    labels: withoutPlanned("labels", baseLabels),
    pins: withoutPlanned("pins", basePins),
    pinLinks: withoutPlanned("pinLinks", basePinLinks)
  });
  if (prior && stableHash(hashes) !== stableHash(prior.hashes)) {
    return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
  }
  if (prior) {
    for (const id of imported.imported) {
      const page = shared.pages.get(id);
      if (page && (page.flags?.[MODULE_ID]?.clipboardOperation?.userId !== senderUserId
          || page.flags?.[MODULE_ID]?.clipboardOperation?.operationId !== operationId
          || stableHash(pastePageValue(page.system)) !== hashes.pages[id])) {
        return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
      }
    }
    for (const kind of ["cards", "labels", "pins", "pinLinks"]) {
      for (const [id, hash] of Object.entries(hashes[kind])) {
        const value = layout.system[kind]?.[id];
        if (value !== undefined && stableHash(value) !== hash) {
          return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
        }
      }
    }
  } else {
    const marked = await writeDurableReceipt(layout, senderUserId, operationId, {
      type: "clipboardPastePending", userId: senderUserId, intentHash,
      sourceIdsHash,
      sourceHash: message.sourceExpectation ? stableHash(message.sourceExpectation) : "",
      hashes, at: Date.now()
    });
    if (!marked && durableReceipt(shared, senderUserId, operationId)?.intentHash !== intentHash) {
      return reply(message, "clipboardRejected", {
        operationId, reason: "receipt-write-failed"
      });
    }
  }

  const cutNoteIds = message.sourceExpectation
    ? normalizedIds(message.sourceNoteIds, MAX_TRANSFER_NOTES) : [];
  const cutPinIds = message.sourceExpectation
    ? normalizedPinIds(message.sourceFreePinIds) : [];
  const sourceReady = () => !message.sourceExpectation || (
    sourceStillValid(shared, message.sourceExpectation, cutNoteIds, cutPinIds)
    && unlockedOrReject(cutNoteIds, senderUserId)
    && (!isDirectWriteMode() || !directEditBlocked(cutNoteIds))
  );
  const destinationReady = () => !imported.imported.some(id => {
    const card = imported.workspace.layout.cards[id];
    return placeNewMember(layout.system.subBoards, card, "cards", card?.boardId) !== card?.boardId;
  }) && !imported.importedFreePins.some(id => {
    const pin = imported.workspace.layout.pins[id];
    return placeNewMember(layout.system.subBoards, pin, "pins", pin?.boardId) !== pin?.boardId;
  });
  const entriesReady = () => imported.imported.every(id => {
    const page = shared.pages.get(id);
    return !page || (page.flags?.[MODULE_ID]?.clipboardOperation?.userId === senderUserId
      && page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId
      && stableHash(pastePageValue(page.system)) === hashes.pages[id]);
  }) && ["cards", "labels", "pins", "pinLinks"].every(kind =>
    Object.entries(hashes[kind]).every(([id, hash]) => {
      const current = layout.system[kind]?.[id];
      return current === undefined || stableHash(current) === hash;
    }));

  const now = prior?.at ?? Date.now();
  const createdPages = [];
  const layoutChanges = {};
  try {
    for (const noteId of imported.imported) {
      if (!sourceReady() || !destinationReady() || !entriesReady()) {
        throw new Error("clipboard source or destination changed");
      }
      if (!DOCUMENT_ID_RE.test(noteId)) continue;
      const existingPage = shared.pages.get(noteId);
      if (existingPage) continue;
      const note = imported.workspace.notes[noteId];
      const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
      const created = await JournalEntryPage.create({
        _id: noteId,
        name: notePageName(noteId),
        type: `${MODULE_ID}.note`,
        // Direct paste runs without a GM and creates a page for the player; inherit the same
        // explicit shared ownership direct note creation uses. Relay paste keeps its prior shape.
        ...(isDirectWriteMode() ? { ownership: sharedPageOwnership() } : {}),
        flags: { [MODULE_ID]: {
          clipboardOperation: { userId: senderUserId, operationId }
        } },
        system: {
          schemaVersion: 2,
          body: note.body,
          revision: 0,
          layout: note.layout,
          skin: note.skin,
          template: normalizeTemplateMeta(note.template),
          ...(creationTypeId ? { creationTypeId } : {}),
          attachment: note.attachment,
          // Paste creates a legacy (version 0) destination from the transfer array. The shared
          // adapter migrates the page on its first link write; never seed a partial keyed map.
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
    for (const noteId of imported.imported) {
      if (layout.system.cards?.[noteId] === undefined) {
        layoutChanges[`system.cards.${noteId}`] = imported.workspace.layout.cards[noteId];
      }
    }
    for (const [labelId, label] of Object.entries(imported.workspace.layout.labels)) {
      if (Object.hasOwn(hashes.labels, labelId) && !Object.hasOwn(baseLabels, labelId)) layoutChanges[`system.labels.${labelId}`] = label;
    }
    for (const [pinId, pin] of Object.entries(imported.workspace.layout.pins)) {
      if (Object.hasOwn(hashes.pins, pinId) && !Object.hasOwn(basePins, pinId)) layoutChanges[`system.pins.${pinId}`] = pin;
    }
    for (const [linkId, link] of Object.entries(imported.workspace.layout.pinLinks)) {
      if (Object.hasOwn(hashes.pinLinks, linkId) && !Object.hasOwn(basePinLinks, linkId)) layoutChanges[`system.pinLinks.${linkId}`] = link;
    }
    // Page creation can yield to another board write. Validate the planned destination again
    // against the layout document immediately before its one keyed insertion.
    if (!sourceReady() || !destinationReady() || !entriesReady()) {
      throw new Error("clipboard source or destination changed");
    }
    const key = durableKey(senderUserId, operationId);
    layoutChanges[`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`] = {
        type: "clipboardPasteApplied", userId: senderUserId, intentHash, sourceIdsHash, hashes,
        sourceHash: message.sourceExpectation ? stableHash(message.sourceExpectation) : "",
        at: now,
        result: {
          type: "clipboardPasteApplied", operationId, forUserId: senderUserId,
          noteIds: imported.imported.slice(),
          freePinIds: imported.importedFreePins.slice(),
          freePinRefs: imported.importedFreePins.map(id => `p:${id}`),
          count: imported.imported.length,
          freePinCount: imported.importedFreePins.length
        }
    };
    if (Object.keys(layoutChanges).length) {
      const written = await layout.update(layoutChanges);
      if (written === null || written === false) throw new Error("clipboard layout write uncertain");
    }
    if (!await confirmPasteReceipt(shared, senderUserId, operationId)) {
      throw new Error("clipboard destination incomplete");
    }
  } catch (error) {
    console.error("Journalinator: clipboard paste failed", error);
    const durable = durableReceipt(shared, senderUserId, operationId);
      if (await confirmPasteReceipt(shared, senderUserId, operationId)) {
        return { ...durable.result, requestId: message.requestId, recovered: true };
      }
      // The pending receipt and page markers retain the exact plan for the next retry.
      return reply(message, "clipboardRejected", { operationId, reason: "partial-destination" });
  }

  const freePinIds = imported.importedFreePins.slice();
  const noteIds = imported.imported.slice();
  const newPins = imported.workspace.layout.pins;
  for (const created of createdPages) {
    const note = imported.workspace.notes[created.id];
    const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
    Hooks.callAll("journalinatorNoteCreated", {
      noteId: created.id, authorId: senderUserId, body: note.body, previousBody: "",
      layout: note.layout, skin: note.skin,
      ...(creationTypeId ? { creationTypeId } : {}),
      revision: 0, source: "paste", createdAt: now
    });
    for (const link of readLinks(created)) {
      fireThreadCreated({
        noteId: created.id, linkId: link.id, targetId: link.targetId,
        authorId: senderUserId, kind: "note-link", board: false
      });
    }
  }
  for (const [linkId, link] of Object.entries(imported.workspace.layout.pinLinks)) {
    if (Object.hasOwn(basePinLinks, linkId)) continue;
    const sourceNotes = pinRefNoteIds(link.source, newPins);
    const targetNotes = pinRefNoteIds(link.target, newPins);
    fireThreadCreated({
      noteId: sourceNotes[0] ?? "", linkId, targetId: targetNotes[0] ?? "",
      authorId: senderUserId, kind: "pin-link", board: true
    });
  }

  return receiptResult(senderUserId, operationId, "clipboardPasteApplied", {
    requestId: message.requestId,
    noteIds,
    freePinIds,
    freePinRefs: freePinIds.map(id => `p:${id}`),
    count: noteIds.length,
    freePinCount: freePinIds.length
  });
}

/** Same-canvas Cut/move keeps stable ids and external edges; one shared history step. */
export async function handleClipboardMoveShared(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const intentHash = stableHash({ noteIds: message.noteIds, freePinIds: message.freePinIds,
    expectation: message.expectation, dx: message.dx, dy: message.dy });
  if (!durableKey(senderUserId, operationId)) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid-operation" });
  }
  const priorMove = durableReceipt(shared, senderUserId, operationId);
  if (priorMove?.type === "clipboardMoveApplied") {
    if (priorMove.intentHash !== intentHash) return reply(message, "clipboardRejected", {
      operationId, reason: "operation-conflict"
    });
    return { ...priorMove.result, requestId: message.requestId, replayed: true };
  }
  const existing = replay(senderUserId, operationId);
  if (existing && !priorMove) {
    return { ...existing, requestId: message.requestId, replayed: true };
  }
  const noteIds = normalizedIds(message.noteIds, MAX_TRANSFER_NOTES);
  const freePinIds = normalizedPinIds(message.freePinIds);
  const expectation = expectationFields(message.expectation);
  const dx = message.dx, dy = message.dy;
  if (!noteIds || !freePinIds || !expectation
      || !Number.isFinite(dx) || !Number.isFinite(dy)) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  }
  const layout = layoutPage(shared);
  if (!layout) return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  if (!sourceStillValid(shared, expectation, noteIds, freePinIds)) {
    return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
  }
  if (!unlockedOrReject(noteIds, senderUserId)) {
    return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
  }
  const motions = [];
  for (const id of noteIds) {
    const card = layout.system.cards?.[id];
    if (!card || !Number.isFinite(card.x) || !Number.isFinite(card.y)) {
      return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
    }
    motions.push({ kind: "cards", id, x: card.x + dx, y: card.y + dy,
      expected: { x: card.x, y: card.y, boardId: card.boardId ?? null,
        origin: card.autoSizeOrigin ?? null } });
  }
  for (const id of freePinIds) {
    const pin = layout.system.pins?.[id];
    if (!pin || pin.noteId) {
      return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
    }
    motions.push({ kind: "pins", id, x: pin.x + dx, y: pin.y + dy,
      expected: { x: pin.x, y: pin.y, boardId: pin.boardId ?? null } });
  }
  const plan = planLayoutMotion(layout.system, motions);
  if (!plan) return reply(message, "clipboardRejected", { operationId, reason: "invalid-destination" });
  const changes = Object.fromEntries(Object.entries(plan.patch).map(([path, value]) =>
    [`system.${path}`, value]));
  const key = durableKey(senderUserId, operationId);
  changes[`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`] = {
      type: "clipboardMoveApplied", userId: senderUserId, intentHash, at: Date.now(),
      result: {
        type: "clipboardMoveApplied", operationId, forUserId: senderUserId,
        noteIds, freePinIds, freePinRefs: freePinIds.map(id => `p:${id}`)
      }
  };
  try {
    if (Object.keys(changes).length) {
      const written = await layout.update(changes);
      if (written === null || written === false) throw new Error("clipboard move uncertain");
    }
  } catch (error) {
    console.error("Journalinator: clipboard move failed", error);
    const durable = durableReceipt(shared, senderUserId, operationId);
    if (durable?.type === "clipboardMoveApplied") {
      return { ...durable.result, requestId: message.requestId, recovered: true };
    }
    return reply(message, "clipboardRejected", { operationId, reason: "uncertain-move" });
  }
  return receiptResult(senderUserId, operationId, "clipboardMoveApplied", {
    requestId: message.requestId,
    noteIds, freePinIds, freePinRefs: freePinIds.map(id => `p:${id}`)
  });
}

/** Cross-canvas Cut cleanup: soft-trash notes, remove selected free pins, keep their graph. */
export async function handleClipboardRemoveShared(shared, message, senderUserId) {
  if (isDirectWriteMode()) return handleDirectClipboardRemoveShared(shared, message, senderUserId);
  const operationId = safeOperationId(message.operationId);
  const existing = replay(senderUserId, operationId);
  if (existing) return { ...existing, requestId: message.requestId, replayed: true };
  const noteIds = normalizedIds(message.noteIds, MAX_TRANSFER_NOTES);
  const freePinIds = normalizedPinIds(message.freePinIds);
  const expectation = expectationFields(message.expectation);
  if (!noteIds || !freePinIds || !expectation
      || !sourceStillValid(shared, expectation, noteIds, freePinIds)) {
    return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
  }
  const pages = noteIds.map(id => shared.pages.get(id)).filter(isLiveSharedNotePage);
  if (pages.length !== noteIds.length) {
    return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
  }
  const layout = layoutPage(shared);
  if (!layout) return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  const pins = layout.system.pins ?? {};
  for (const id of freePinIds) {
    const pin = pins[id];
    if (!pin || pin.noteId) {
      return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
    }
  }

  const removedRefs = new Set(freePinIds.map(id => `p:${id}`));
  const deletedIds = new Set(noteIds);
  const now = Date.now();
  const cleanup = planCutLinkCleanup(shared, {
    removedRefs, deletedIds, at: now, by: senderUserId
  });
  if (!cleanup.ok) {
    console.error("Journalinator: clipboard cut link plan failed", cleanup.reason);
    return reply(message, "clipboardRejected", { operationId, reason: "write-failed" });
  }
  const pageWrites = cleanup.pageWrites;
  const owners = new Set([...noteIds, ...cleanup.owners]);
  if (!unlockedOrReject([...owners], senderUserId)) {
    return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
  }

  const deletedAt = now;
  const undoId = foundry.utils.randomID();
  const lastCards = new Map(pages.map(page => [page.id, deepClone(layout.system.cards?.[page.id] ?? null)]));
  for (const page of pages) {
    pageWrites.push([page, {
      "system.deleted": { at: deletedAt, by: senderUserId, lastCard: lastCards.get(page.id), undoId }
    }]);
  }
  const layoutChanges = {};
  for (const id of noteIds) layoutChanges[`system.cards.-=${id}`] = null;
  for (const id of freePinIds) layoutChanges[`system.pins.-=${id}`] = null;
  for (const [id, link] of Object.entries(layout.system.pinLinks ?? {})) {
    if (removedRefs.has(link?.source) || removedRefs.has(link?.target)) {
      layoutChanges[`system.pinLinks.-=${id}`] = null;
    }
  }
  const applied = await commitSharedGraph({
    label: "clipboard cut cleanup", layout, layoutChanges, pageWrites,
    pages: pageWrites.map(([page]) => page)
  });
  if (!applied.ok) {
    reportGraphFailure(senderUserId, applied);
    return reply(message, "clipboardRejected", { operationId, reason: "write-failed" });
  }
  return receiptResult(senderUserId, operationId, "clipboardSourceRemoved", {
    requestId: message.requestId,
    noteIds, freePinIds, count: noteIds.length + freePinIds.length,
    sourceHash: stableHash({ noteIds, freePinIds })
  });
}

/** Snapshot only the graph entries a Cut must change. The receipt is the retry plan. */
function directCutPlan(shared, noteIds, freePinIds) {
  const removedRefs = new Set(freePinIds.map(id => `p:${id}`));
  const deletedIds = new Set(noteIds);
  const layout = layoutPage(shared);
  const pins = [];
  const pinLinks = [];
  for (const id of freePinIds) {
    const pin = layout?.system?.pins?.[id];
    if (!pin || pin.noteId) return null;
    pins.push({ id, before: deepClone(pin) });
  }
  for (const [id, link] of Object.entries(layout?.system?.pinLinks ?? {})) {
    if (removedRefs.has(link?.source) || removedRefs.has(link?.target)) {
      if (!validAnchorId(id)) return null;
      pinLinks.push({ id, before: deepClone(link) });
    }
  }
  const links = [];
  for (const owner of allSharedNoteList(shared)) {
    for (const link of readLinks(owner)) {
      let after = link;
      if (endpointRemoved(link, owner.id, removedRefs)) after = null;
      else {
        const routes = link.routeAnchors;
        if (Array.isArray(routes)) {
          const kept = routes.filter(entry => !removedRefs.has(routePinRef(entry))
            && !deletedIds.has(entry?.noteId));
          if (kept.length !== routes.length) after = { ...link, routeAnchors: kept };
        }
      }
      if (after !== link) links.push({ ownerId: owner.id, id: link.id,
        before: deepClone(link), after: after ? deepClone(after) : null });
    }
  }
  return { pins, pinLinks, links };
}

const sameCutValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Apply one planned graph edit at a time; retries accept only this operation's own result. */
async function applyDirectCutPlan(shared, plan, senderUserId, operationId) {
  const layout = layoutPage(shared);
  for (const action of plan.links) {
    const owner = shared.pages.get(action.ownerId);
    if (!owner || !unlockedOrReject(action.ownerId, senderUserId)) return "locked-source";
    const current = readLinks(owner).find(link => link.id === action.id) ?? null;
    if (action.after === null && current === null) {
      const tombstone = owner.system.linkTombstones?.[action.id];
      if (tombstone?.reason !== "cut" || tombstone?.by !== senderUserId) {
        return "source-conflict";
      }
      continue;
    }
    if (action.after && sameCutValue(current, action.after)) continue;
    if (!sameCutValue(current, action.before)) return "source-conflict";
    const at = Date.now();
    const planned = action.after === null
      ? planDeleteLink(owner, action.id,
        { at, by: senderUserId, reason: "cut" }, { at, by: senderUserId })
      : planPatchLink(owner, action.id,
        { routeAnchors: action.after.routeAnchors }, { at, by: senderUserId });
    if (!planned.ok) return planned.reason;
    try {
      const result = await owner.update(planned.changes);
      if (result === null || result === false) return "partial-source";
    } catch { return "partial-source"; }
  }
  const changes = {};
  const refs = new Set(plan.pins.map(pin => `p:${pin.id}`));
  const plannedLinkIds = new Set(plan.pinLinks.map(link => link.id));
  for (const [id, link] of Object.entries(layout.system.pinLinks ?? {})) {
    if ((refs.has(link?.source) || refs.has(link?.target)) && !plannedLinkIds.has(id)) {
      return "source-conflict";
    }
  }
  for (const action of plan.pinLinks) {
    const current = layout.system.pinLinks?.[action.id];
    if (current === undefined) continue;
    if (!sameCutValue(current, action.before)) return "source-conflict";
    changes[`system.pinLinks.-=${action.id}`] = null;
  }
  for (const action of plan.pins) {
    const current = layout.system.pins?.[action.id];
    if (current === undefined) continue;
    if (!sameCutValue(current, action.before)) return "source-conflict";
    // A new note link could have appeared after the plan was recorded.
    for (const owner of allSharedNoteList(shared)) for (const link of readLinks(owner)) {
      if (endpointRemoved(link, owner.id, new Set([`p:${action.id}`]))
          || link.routeAnchors?.some(entry => routePinRef(entry) === `p:${action.id}`)) {
        return "source-conflict";
      }
    }
    changes[`system.pins.-=${action.id}`] = null;
  }
  if (Object.keys(changes).length) {
    try {
      const result = await layout.update(changes);
      if (result === null || result === false) return "partial-source";
    } catch { return "partial-source"; }
  }
  return null;
}

/** Direct Cut cleanup requires a confirmed destination and durable, narrow retry plan. */
async function handleDirectClipboardRemoveShared(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const destinationOperationId = safeOperationId(message.destinationOperationId);
  const noteIds = normalizedIds(message.noteIds, MAX_TRANSFER_NOTES);
  const freePinIds = normalizedPinIds(message.freePinIds);
  const expectation = expectationFields(message.expectation);
  if (!durableKey(senderUserId, operationId) || operationId.length < 16 || !destinationOperationId
      || !noteIds || !freePinIds || !noteIds.length && !freePinIds.length || !expectation) {
    return reply(message, "clipboardRejected", { operationId, reason: "unsupportedDirect" });
  }
  if (directEditBlocked(noteIds)) {
    return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
  }
  const layout = layoutPage(shared);
  let destinationConfirmed = false;
  if (message.destinationPrivatePageId) {
    const privatePage = privateStore.findById(message.destinationPrivatePageId);
    if (privatePage && privateStore.ownerId(privatePage) === senderUserId) {
      const marker = privatePage.flags?.[MODULE_ID]?.clipboardReceipts?.[destinationOperationId];
      const inspected = privateStore.inspectWorkspace(privatePage);
      const workspaceReceipt = inspected?.workspace?.clipboardReceipts?.[destinationOperationId];
      const proof = workspaceReceipt ?? marker;
      destinationConfirmed = proof?.userId === senderUserId
        && (workspaceReceipt ? workspaceReceipt.kind === "import"
          && workspaceReceipt.sourceHash === stableHash(expectation)
          : marker?.sourceHash === stableHash(expectation))
        && inspected?.ok === true
        && Array.isArray(proof.noteIds)
        && proof.noteIds.every(id => {
          const card = inspected.workspace.layout?.cards?.[id];
          return !!inspected.workspace.notes?.[id] && !!card?.boardId
            && placeNewMember(inspected.workspace.layout.subBoards, card, "cards", card.boardId) === card.boardId;
        })
        && Array.isArray(workspaceReceipt?.freePinIds ?? marker?.freePinRefs)
        && (workspaceReceipt?.freePinIds ?? marker?.freePinRefs.map(ref => ref.slice(2))).every(id => {
          const pin = inspected.workspace.layout?.pins?.[id];
          return !!pin?.boardId
            && placeNewMember(inspected.workspace.layout.subBoards, pin, "pins", pin.boardId) === pin.boardId;
        }) && (!workspaceReceipt?.hashes || ["notes", "cards", "labels", "pins", "pinLinks"]
          .every(kind => Object.entries(workspaceReceipt.hashes[kind] ?? {})
            .every(([id, hash]) => stableHash(kind === "notes"
              ? inspected.workspace.notes?.[id] : inspected.workspace.layout?.[kind]?.[id]) === hash)));
    }
  } else {
    const destination = durableReceipt(shared, senderUserId, destinationOperationId);
    destinationConfirmed = destination?.verified === true
      && completePasteDestination(shared, destination)
      && destination.sourceHash === stableHash(expectation);
  }
  if (!destinationConfirmed) {
    return reply(message, "clipboardRejected", { operationId, reason: "destination-unconfirmed" });
  }
  const pending = durableReceipt(shared, senderUserId, operationId);
  if (pending?.type === "clipboardSourceRemoved") {
    return { ...pending.result, requestId: message.requestId, replayed: true };
  }
  if (pending && (pending.type !== "clipboardSourcePending"
      || pending.destinationOperationId !== destinationOperationId
      || pending.sourceHash !== stableHash(expectation))) {
    return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
  }
  if (!pending) {
    if (!sourceStillValid(shared, expectation, noteIds, freePinIds)) {
      return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
    }
    const plan = directCutPlan(shared, noteIds, freePinIds);
    if (!plan) return reply(message, "clipboardRejected", { operationId, reason: "invalid-graph" });
    const owners = [...new Set([...noteIds, ...plan.links.map(link => link.ownerId)])];
    if (!unlockedOrReject(owners, senderUserId)) {
      return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
    }
    const marked = await writeDurableReceipt(layout, senderUserId, operationId, {
      type: "clipboardSourcePending", userId: senderUserId,
      destinationOperationId, sourceHash: stableHash(expectation),
      noteIds, freePinIds, plan, at: Date.now()
    });
    if (!marked) return reply(message, "clipboardRejected", {
      operationId, reason: "receipt-write-failed"
    });
  }
  const receipt = pending ?? durableReceipt(shared, senderUserId, operationId);
  if (!sameCutValue(receipt?.noteIds, noteIds)
      || !sameCutValue(receipt?.freePinIds, freePinIds) || !receipt?.plan) {
    return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
  }
  const graphFailure = await applyDirectCutPlan(shared, receipt.plan, senderUserId, operationId);
  if (graphFailure) return reply(message, "clipboardRejected", {
    operationId, reason: graphFailure
  });
  const undoId = operationId.slice(0, 16);
  for (const noteId of noteIds) {
    const page = shared.pages.get(noteId);
    if (!page) return reply(message, "clipboardRejected", { operationId, reason: "missing-source" });
    if (page.system.deleted && (page.system.deleted.by !== senderUserId
        || page.system.deleted.undoId !== undoId)) {
      return reply(message, "clipboardRejected", { operationId, reason: "source-conflict" });
    }
    if (!page.system.deleted) {
      const current = sharedSourceExpectation(shared.pages, layout.system, [noteId], [])?.notes?.[0];
      const captured = expectation.notes.find(note => note.id === noteId);
      // The Cut itself may already have pruned this note's links and pin edges. Compare the
      // fields it does not own here; affected graph entries were checked against the receipt.
      const stableFields = ["id", "revision", "bodyHash", "cardHash", "appearanceHash",
        "attachmentHash", "labelsHash"];
      if (!current || !captured || stableFields.some(key => current[key] !== captured[key])) {
        return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
      }
    }
    const removed = await handleDirectDeleteNote(shared, { noteId, undoId }, senderUserId);
    if (!removed.ok) return reply(message, "clipboardRejected", {
      operationId, reason: "partial-source", detail: removed
    });
  }
  const result = {
    type: "clipboardSourceRemoved", operationId, forUserId: senderUserId,
    noteIds, freePinIds, count: noteIds.length + freePinIds.length,
    sourceHash: stableHash({ noteIds, freePinIds })
  };
  const recorded = await writeDurableReceipt(layout, senderUserId, operationId, {
    type: "clipboardSourceRemoved", userId: senderUserId,
    destinationOperationId, sourceHash: stableHash(expectation), at: Date.now(), result
  });
  if (!recorded) return reply(message, "clipboardRejected", {
    operationId, reason: "receipt-write-failed"
  });
  return { ...result, requestId: message.requestId };
}

/** Reconcile an uncertain mutation without re-running it. */
export function handleClipboardStatus(_shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const durable = durableReceipt(_shared, senderUserId, operationId);
  if (durable?.result && (durable.type !== "clipboardPasteApplied"
        || durable.verified === true && completePasteDestination(_shared, durable))) return reply(message, "clipboardStatusResult", {
      operationId, found: true, status: "applied", result: deepClone(durable.result)
    });
  if (partialDestination(_shared, senderUserId, operationId)
        || durable?.type === "clipboardPasteApplied" || durable?.type === "clipboardPastePending") {
      return reply(message, "clipboardStatusResult", {
        operationId, found: false, status: "partial-destination", result: null
      });
  }
  const value = replay(senderUserId, operationId);
  return reply(message, "clipboardStatusResult", {
    operationId,
    found: !!value,
    status: value ? "applied" : "unknown",
    result: value ?? null
  });
}

export const CLIPBOARD_REPLY_TYPES = new Set([
  "clipboardPasteApplied", "clipboardMoveApplied", "clipboardSourceRemoved",
  "clipboardSourceValid", "clipboardStatusResult", "clipboardRejected"
]);
