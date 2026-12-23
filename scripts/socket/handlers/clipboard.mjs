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
import { deleteCutSourceNotes } from "../direct-notes.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { assertUnlocked } from "../../edit-session.mjs";
import {
  boardGeometryNow, boardPatchPersisted, hasBoardReservation, sameGuardValue,
  verifyBoardReservationSnapshot
} from "../direct-board-guard.mjs";
import { captureMembershipBase, sameMembershipBase } from "../direct-membership.mjs";
import { deskBindingDeclared } from "../../store/desk-binding.mjs";
import {
  rawNoteLinksClearlyEmpty, readFreshClipboardSnapshot, runGuardedClipboardWrite
} from "../direct-clipboard-guard.mjs";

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

function completePasteDestination(shared, receipt,
  layoutSystem = layoutPage(shared)?.system, pages = shared.pages) {
  if (receipt?.type !== "clipboardPasteApplied" || !receipt.result) return false;
  const layout = layoutSystem;
  if (!layout) return false;
  return receipt.result.noteIds?.every(id => {
    const card = layout.cards?.[id];
    const page = pages?.get?.(id) ?? null;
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
  if (deskBindingDeclared()) {
    return (async () => {
      const layout = layoutPage(shared);
      if (!layout) {
        return reply(message, "clipboardSourceValid", {
          valid: false, reason: "stale", noteIds, freePinIds
        });
      }
      const snapshot = await readFreshClipboardSnapshot(shared, layout);
      if (!snapshot.ok) {
        return reply(message, "clipboardSourceValid", {
          valid: false, reason: "stale", noteIds, freePinIds
        });
      }
      const ids = new Set([
        ...noteIds,
        ...((expectation.notes ?? []).map(note => note?.id)
          .filter(id => typeof id === "string" && id))
      ]);
      const mapped = await snapshot.mapFor([...ids]);
      if (!mapped.ok) {
        return reply(message, "clipboardSourceValid", {
          valid: false, reason: "stale", noteIds, freePinIds
        });
      }
      const current = sharedSourceExpectation(
        mapped.pages, snapshot.system ?? {}, noteIds, freePinIds
      );
      const valid = sameExpectation(current, expectation);
      return reply(message, "clipboardSourceValid", {
        valid, reason: valid ? "" : "stale", noteIds, freePinIds
      });
    })();
  }
  const valid = sourceStillValid(shared, expectation, noteIds, freePinIds);
  return reply(message, "clipboardSourceValid", {
    valid, reason: valid ? "" : "stale", noteIds, freePinIds
  });
}

function receiptFromFlags(flags, key) {
  const map = flags?.[MODULE_ID]?.[DURABLE_RECEIPTS];
  if (!isObject(map) || typeof key !== "string" || !Object.hasOwn(map, key)) return null;
  const value = map[key];
  return isObject(value) ? deepClone(value) : null;
}

function directReceiptChanges(flags, userId, operationId, record) {
  const key = durableKey(userId, operationId);
  if (!key) return null;
  const current = isObject(flags?.[MODULE_ID]?.[DURABLE_RECEIPTS])
    ? flags[MODULE_ID][DURABLE_RECEIPTS] : {};
  const changes = { [`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`]: record };
  const older = Object.entries(current).filter(([id]) => id !== key)
    .filter(([, value]) => value?.type !== "clipboardSourcePending"
      && value?.type !== "clipboardPastePending")
    .sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0));
  for (const [id] of older.slice(0, Math.max(0, older.length - MAX_RECEIPTS + 1))) {
    changes[`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.-=${id}`] = null;
  }
  return changes;
}

async function writeClipboardReceipt(layout, changes) {
  if (!changes) return false;
  try {
    const result = await layout.update(changes);
    return result !== null && result !== false;
  } catch (error) {
    console.error("Journalinator: clipboard receipt write failed", error);
    return false;
  }
}

async function completeFreshPasteDestination(shared, receipt, freshSystem, snapshot) {
  if (receipt?.type !== "clipboardPasteApplied" || !receipt.result) {
    return { ok: true, complete: false };
  }
  const noteIds = Array.isArray(receipt.result.noteIds) ? receipt.result.noteIds : null;
  if (!noteIds) return { ok: true, complete: false };
  if (!snapshot || typeof snapshot.mapFor !== "function") {
    return { ok: false, complete: false, reason: "readFailed" };
  }
  const freshPages = await snapshot.mapFor(noteIds);
  if (!freshPages.ok) return { ok: false, complete: false, reason: freshPages.reason };
  return {
    ok: true,
    complete: completePasteDestination(shared, receipt, freshSystem, freshPages.pages),
    pages: freshPages.pages
  };
}

function cutScanNoteIds(noteIds, plan) {
  const ids = new Set(Array.isArray(noteIds) ? noteIds : []);
  for (const action of Array.isArray(plan?.links) ? plan.links : []) {
    if (typeof action?.ownerId === "string" && action.ownerId) ids.add(action.ownerId);
  }
  return [...ids];
}

async function freshNotePages(shared, snapshot, requiredNoteIds = []) {
  if (!snapshot || typeof snapshot.mapFor !== "function") {
    return { ok: false, reason: "readFailed", pages: new Map() };
  }
  const ids = new Set([
    ...allSharedNoteList(shared).map(page => page.id),
    ...(Array.isArray(snapshot.pageIds) ? snapshot.pageIds : [])
  ]);
  const required = new Set(Array.isArray(requiredNoteIds) ? requiredNoteIds : []);
  const rawPages = snapshot.rawPages instanceof Map ? snapshot.rawPages : null;
  const requestIds = [...ids].filter(id =>
    required.has(id) || !rawPages?.has(id) || !rawNoteLinksClearlyEmpty(rawPages.get(id)));
  const mapped = await snapshot.mapFor(requestIds);
  if (!mapped.ok) return { ok: false, reason: mapped.reason ?? "readFailed", pages: new Map() };
  const pages = new Map();
  for (const [id, page] of mapped.pages) {
    if (page?.type === `${MODULE_ID}.note`) pages.set(id, page);
  }
  return { ok: true, pages };
}

async function freshSharedCutDestination(shared, senderUserId, destinationOperationId, expectation, snapshot) {
  if (!snapshot) return { ok: false, confirmed: false, reason: "readFailed" };
  const key = durableKey(senderUserId, destinationOperationId);
  const destination = receiptFromFlags(snapshot.flags ?? {}, key);
  if (!isObject(destination) || destination.userId !== senderUserId
      || destination.type !== "clipboardPasteApplied" || destination.verified !== true
      || destination.sourceHash !== stableHash(expectation)) {
    return { ok: true, confirmed: false };
  }
  const result = destination.result;
  const noteIds = Array.isArray(result?.noteIds) ? result.noteIds : null;
  const freePinIds = Array.isArray(result?.freePinIds) ? result.freePinIds : null;
  if (!noteIds || !freePinIds
      || noteIds.some(id => typeof id !== "string" || !id)
      || freePinIds.some(id => typeof id !== "string" || !id)
      || new Set(noteIds).size !== noteIds.length
      || new Set(freePinIds).size !== freePinIds.length
      || noteIds.length !== (expectation.notes?.length ?? 0)
      || freePinIds.length !== (expectation.freePins?.length ?? 0)) {
    return { ok: true, confirmed: false };
  }
  const complete = await completeFreshPasteDestination(
    shared, destination, snapshot.system ?? {}, snapshot
  );
  if (!complete.ok) return { ok: false, confirmed: false, reason: complete.reason };
  if (!complete.complete) return { ok: true, confirmed: false };
  return { ok: true, confirmed: true, destination, noteIds, freePinIds };
}

async function readFreshPrivatePage(privatePageId) {
  if (typeof privatePageId !== "string" || !privatePageId) {
    return { ok: false, reason: "missing" };
  }
  const live = privateStore.findById(privatePageId);
  const container = live?.parent ?? privateStore.container();
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  if (typeof database?.get === "function" && container) {
    try {
      const result = await database.get(DocumentClass, {
        parent: container, query: { _id: privatePageId }
      }, globalThis.game?.user);
      const pages = Array.from(result ?? []);
      const fresh = pages.find(candidate =>
        (candidate?.id ?? candidate?._id) === privatePageId) ?? null;
      if (!fresh) return { ok: false, reason: "missing" };
      return { ok: true, page: fresh };
    } catch {
      return { ok: false, reason: "readFailed" };
    }
  }
  if (!live) return { ok: false, reason: "missing" };
  return { ok: true, page: live };
}

async function freshPrivateCutDestination(senderUserId, privatePageId, destinationOperationId, expectation) {
  const loaded = await readFreshPrivatePage(privatePageId);
  if (!loaded.ok) return { ok: loaded.reason === "readFailed", confirmed: false, reason: loaded.reason };
  const privatePage = loaded.page;
  if (!privatePage || privateStore.ownerId(privatePage) !== senderUserId) {
    return { ok: true, confirmed: false };
  }
  let problem = null;
  try {
    problem = privateStore.assignmentProblem(privatePage, senderUserId);
  } catch {
    problem = "permission";
  }
  if (problem) return { ok: true, confirmed: false };
  const inspected = privateStore.inspectWorkspace(privatePage);
  if (!inspected?.ok) return { ok: true, confirmed: false };
  const marker = privatePage.flags?.[MODULE_ID]?.clipboardReceipts?.[destinationOperationId];
  const workspaceReceipt = inspected.workspace?.clipboardReceipts?.[destinationOperationId];
  const proof = workspaceReceipt ?? marker;
  if (!isObject(proof)) return { ok: true, confirmed: false };
  if (workspaceReceipt && workspaceReceipt.kind !== undefined
      && workspaceReceipt.kind !== "import") {
    return { ok: true, confirmed: false };
  }
  if (proof.userId !== senderUserId || proof.sourceHash !== stableHash(expectation)) {
    return { ok: true, confirmed: false };
  }
  const noteIds = Array.isArray(proof.noteIds) ? proof.noteIds : null;
  const rawFree = workspaceReceipt ? workspaceReceipt.freePinIds : marker?.freePinRefs;
  const freePinIds = Array.isArray(rawFree)
    ? (workspaceReceipt
      ? rawFree
      : rawFree.map(ref => typeof ref === "string" && ref.startsWith("p:") ? ref.slice(2) : null))
    : null;
  if (!noteIds || !freePinIds
      || noteIds.some(id => typeof id !== "string" || !id)
      || freePinIds.some(id => typeof id !== "string" || !id)
      || new Set(noteIds).size !== noteIds.length
      || new Set(freePinIds).size !== freePinIds.length
      || noteIds.length !== (expectation.notes?.length ?? 0)
      || freePinIds.length !== (expectation.freePins?.length ?? 0)) {
    return { ok: true, confirmed: false };
  }
  const workspace = inspected.workspace;
  const layout = isObject(workspace.layout) ? workspace.layout : {};
  const expectedBodies = (expectation.notes ?? []).map(note => note.bodyHash).sort();
  const destinationBodies = noteIds.map(id => stableHash(
    typeof workspace.notes?.[id]?.body === "string" ? workspace.notes[id].body : ""
  )).sort();
  if (!sameCutValue(destinationBodies, expectedBodies)) {
    return { ok: true, confirmed: false };
  }
  if (!noteIds.every(id => {
    const card = layout.cards?.[id];
    return !!workspace.notes?.[id] && !!card?.boardId
      && placeNewMember(layout.subBoards, card, "cards", card.boardId) === card.boardId;
  })) {
    return { ok: true, confirmed: false };
  }
  if (!freePinIds.every(id => {
    const pin = layout.pins?.[id];
    return !!pin?.boardId
      && placeNewMember(layout.subBoards, pin, "pins", pin.boardId) === pin.boardId;
  })) {
    return { ok: true, confirmed: false };
  }
  if (workspaceReceipt) {
    const hashes = workspaceReceipt.hashes;
    if (!isObject(hashes)
        || !["notes", "cards", "labels", "pins", "pinLinks"]
          .every(kind => isObject(hashes[kind]))
        || Object.keys(hashes.notes).length !== noteIds.length
        || Object.keys(hashes.cards).length !== noteIds.length
        || !["notes", "cards", "labels", "pins", "pinLinks"].every(kind =>
          Object.entries(hashes[kind] ?? {}).every(([id, hash]) =>
            stableHash(kind === "notes"
              ? workspace.notes?.[id] : layout?.[kind]?.[id]) === hash))) {
      return { ok: true, confirmed: false };
    }
  }
  return { ok: true, confirmed: true };
}

async function freshSharedExpectationValid(
  shared, expectation, noteIds, freePinIds, freshSystem, snapshot
) {
  if (!snapshot || typeof snapshot.mapFor !== "function") {
    return { ok: false, valid: false, reason: "readFailed" };
  }
  const ids = new Set([...(noteIds ?? []), ...((expectation?.notes ?? [])
    .map(note => note?.id).filter(id => typeof id === "string" && id))]);
  const freshPages = await snapshot.mapFor([...ids]);
  if (!freshPages.ok) return { ok: false, valid: false, reason: freshPages.reason };
  const current = sharedSourceExpectation(freshPages.pages, freshSystem ?? {}, noteIds, freePinIds);
  return { ok: true, valid: sameExpectation(current, expectation) };
}

function sourceLockBlocked(noteIds) {
  const list = Array.isArray(noteIds) ? noteIds.filter(id => typeof id === "string" && id) : [];
  if (!list.length) return false;
  if (!assertUnlocked(list).ok) return true;
  return isDirectWriteMode() && directEditBlocked(list);
}

function buildPastePlan({
  shared, layoutSystem, transfer, senderUserId, operationId, placement, offset,
  publication, previousIds, importedAt
}) {
  const layout = isObject(layoutSystem) ? layoutSystem : {};
  const previous = isObject(previousIds) ? previousIds : {};
  const previousOf = kind => isObject(previous[kind]) ? previous[kind] : {};
  const withoutPlanned = (kind, values) => Object.fromEntries(Object.entries(values)
    .filter(([id]) => !Object.hasOwn(previousOf(kind), id)));
  const baseCards = isObject(layout.cards) ? layout.cards : {};
  const baseLabels = isObject(layout.labels) ? layout.labels : {};
  const basePins = isObject(layout.pins) ? layout.pins : {};
  const basePinLinks = isObject(layout.pinLinks) ? layout.pinLinks : {};
  const filtered = {
    cards: withoutPlanned("cards", baseCards),
    labels: withoutPlanned("labels", baseLabels),
    pins: withoutPlanned("pins", basePins),
    pinLinks: withoutPlanned("pinLinks", basePinLinks)
  };
  const sharedNotes = {};
  for (const page of allSharedNoteList(shared)) {
    if (!Object.hasOwn(previousOf("pages"), page.id)) sharedNotes[page.id] = page.system;
  }
  const imported = importPrivateTransfer({
    notes: sharedNotes,
    layout: {
      cards: deepClone(filtered.cards),
      labels: deepClone(filtered.labels),
      pins: deepClone(filtered.pins),
      pinLinks: deepClone(filtered.pinLinks),
      subBoards: deepClone(layout.subBoards ?? {}), viewport: null
    },
    trash: [], history: {}
  }, transfer, senderUserId, {
    placement, offset, preserveRelative: publication === true ? false : true,
    allocateId: plannedIdAllocator(`${senderUserId}:${operationId}`),
    importedAt
  });
  const hashes = pastePlanHashes(imported, {
    labels: filtered.labels, pins: filtered.pins, pinLinks: filtered.pinLinks
  });
  return { imported, hashes, filtered };
}

function pastePlanMembers(imported, filtered) {
  const members = [];
  const seen = new Set();
  const add = (kind, id) => {
    if (typeof id !== "string" || !id) return;
    const key = `${kind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    members.push({ kind, id });
  };
  for (const id of imported.imported) add("cards", id);
  // Attached pins/labels follow their new card and are not independent board members. Only
  // free pins and loose labels need their own membership identities; this also keeps valid
  // batches with hundreds of attached labels within the bounded keyed claim.
  for (const [id, pin] of Object.entries(imported.workspace.layout.pins ?? {})) {
    if (!Object.hasOwn(filtered.pins, id) && !pin?.noteId) add("pins", id);
  }
  for (const [id, label] of Object.entries(imported.workspace.layout.labels ?? {})) {
    if (!Object.hasOwn(filtered.labels, id) && !label?.noteId) add("labels", id);
  }
  return members;
}

function pastePlanBoardIds(imported, filtered) {
  const ids = new Set();
  const add = value => {
    if (typeof value === "string" && value) ids.add(value);
  };
  for (const id of imported.imported) add(imported.workspace.layout.cards?.[id]?.boardId);
  for (const [id, pin] of Object.entries(imported.workspace.layout.pins ?? {})) {
    if (!Object.hasOwn(filtered.pins, id)) add(pin?.boardId);
  }
  for (const [id, label] of Object.entries(imported.workspace.layout.labels ?? {})) {
    if (!Object.hasOwn(filtered.labels, id)) add(label?.boardId);
  }
  return [...ids].sort();
}

async function inspectFreshPastePages(shared, imported, hashes, freshPrior,
  operationId, senderUserId, snapshot) {
  const freshPages = await snapshot.mapFor(imported.imported);
  if (!freshPages.ok) return { ok: false, reason: "destination-changed" };
  const existingIds = new Set();
  for (const id of imported.imported) {
    const page = freshPages.pages.get(id) ?? null;
    if (!page) continue;
    if (page.type !== `${MODULE_ID}.note`) return { ok: false, reason: "destination-changed" };
    const marker = page.flags?.[MODULE_ID]?.clipboardOperation;
    const markerMatches = marker?.userId === senderUserId && marker?.operationId === operationId;
    const pageHashMatches = stableHash(pastePageValue(page.system)) === hashes.pages[id];
    if (!freshPrior) {
      if (markerMatches && pageHashMatches) {
        return { ok: false, reason: "partial-destination", partial: true };
      }
      return { ok: false, reason: "destination-changed" };
    }
    if (!markerMatches || !pageHashMatches) return { ok: false, reason: "destination-changed" };
    existingIds.add(id);
  }
  return { ok: true, existingIds };
}

function inspectFreshPasteEntries(freshSystem, imported, hashes, freshPrior) {
  for (const id of imported.imported) {
    const current = freshSystem.cards?.[id];
    if (current === undefined) continue;
    if (!freshPrior || stableHash(current) !== hashes.cards[id]) return false;
  }
  for (const kind of ["labels", "pins", "pinLinks"]) {
    for (const [id, hash] of Object.entries(hashes[kind] ?? {})) {
      const current = freshSystem[kind]?.[id];
      if (current === undefined) continue;
      if (!freshPrior || stableHash(current) !== hash) return false;
    }
  }
  return true;
}

function firePasteHooks({ createdPages, imported, hashes, senderUserId, now }) {
  for (const created of createdPages) {
    const note = imported.workspace.notes[created.id];
    if (!note) continue;
    const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
    Hooks.callAll("journalinatorNoteCreated", {
      noteId: created.id, authorId: note.authorId || senderUserId, body: note.body, previousBody: "",
      layout: note.layout, skin: note.skin,
      ...(creationTypeId ? { creationTypeId } : {}),
      revision: 0, source: "paste", createdAt: now
    });
    for (const link of readLinks(created)) {
      fireThreadCreated({
        noteId: created.id, linkId: link.id, targetId: link.targetId,
        authorId: link.createdBy || senderUserId, kind: "note-link", board: false
      });
    }
  }
  const newPins = imported.workspace.layout.pins ?? {};
  for (const [linkId, link] of Object.entries(imported.workspace.layout.pinLinks ?? {})) {
    if (!Object.hasOwn(hashes.pinLinks ?? {}, linkId)) continue;
    const sourceNotes = pinRefNoteIds(link.source, newPins);
    const targetNotes = pinRefNoteIds(link.target, newPins);
    fireThreadCreated({
      noteId: sourceNotes[0] ?? "", linkId, targetId: targetNotes[0] ?? "",
      authorId: link.createdBy || senderUserId, kind: "pin-link", board: true
    });
  }
}

function pastePageData({ noteId, note, senderUserId, operationId, now }) {
  const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
  return {
    _id: noteId,
    name: notePageName(noteId),
    type: `${MODULE_ID}.note`,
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
      ...(cleanIncomingAppearance(note.appearance)
        ? { appearance: cleanIncomingAppearance(note.appearance) } : {}),
      // Preserve the source note's author through copy/paste; newly authored notes already carry
      // the creating user as authorId, so this keeps the original author for both new and copied
      // notes instead of attributing every pasted copy to the paster.
      authorId: typeof note.authorId === "string" ? note.authorId : senderUserId,
      createdAt: now,
      updatedAt: now,
      deleted: null,
      lastSave: null
    }
  };
}

async function createPastePages({ entries, shared, senderUserId, operationId, now }) {
  if (!entries.length) return { ok: true, createdPages: [] };
  const prepared = entries.map(entry => ({
    noteId: entry.noteId,
    data: pastePageData({
      noteId: entry.noteId, note: entry.note, senderUserId, operationId, now
    })
  }));
  if (prepared.length > 1 && typeof JournalEntryPage.createDocuments === "function") {
    let result;
    try {
      result = await JournalEntryPage.createDocuments(
        prepared.map(entry => entry.data), { parent: shared, keepId: true }
      );
    } catch (error) {
      console.error("Journalinator: clipboard paste failed", error);
      return { ok: false, reason: "partial-destination" };
    }
    const documents = Array.isArray(result)
      ? result
      : result && typeof result[Symbol.iterator] === "function" ? Array.from(result) : null;
    if (!documents || documents.length !== prepared.length) {
      return { ok: false, reason: "partial-destination" };
    }
    const byId = new Map();
    for (const document of documents) {
      const id = document?.id ?? document?._id;
      if (typeof id !== "string" || !id || byId.has(id)) {
        return { ok: false, reason: "partial-destination" };
      }
      byId.set(id, document);
    }
    if (prepared.some(entry => !byId.has(entry.noteId))) {
      return { ok: false, reason: "partial-destination" };
    }
    return {
      ok: true,
      createdPages: prepared.map(entry => byId.get(entry.noteId))
    };
  }
  const createdPages = [];
  for (const entry of prepared) {
    try {
      const created = await JournalEntryPage.create(
        entry.data, { parent: shared, keepId: true }
      );
      if (!created) throw new Error("clipboard page creation failed");
      createdPages.push(created);
    } catch (error) {
      console.error("Journalinator: clipboard paste failed", error);
      return { ok: false, reason: "partial-destination" };
    }
  }
  return { ok: true, createdPages };
}

async function recoverPasteAfterWriteError({
  shared, layout, lease, intentHash, receiptPath, key, expectedResult, expectedHashes
}) {
  const after = await readFreshClipboardSnapshot(shared, layout);
  if (!after.ok) return { ok: false, reason: "partial-destination" };
  const record = receiptFromFlags(after.flags, key);
  if (!record || record.type !== "clipboardPasteApplied" || record.intentHash !== intentHash
      || stableHash(record.hashes) !== stableHash(expectedHashes)) {
    return { ok: false, reason: "partial-destination" };
  }
  const complete = await completeFreshPasteDestination(
    shared, record, after.system ?? {}, after
  );
  if (!complete.ok || !complete.complete) {
    return { ok: false, reason: "partial-destination" };
  }
  if (record.verified !== true) {
    const changes = { [receiptPath]: { ...record, verified: true } };
    if (hasBoardReservation(after.flags, lease.key, lease.kind)) {
      changes[lease.releasePath] = null;
    }
    await writeClipboardReceipt(layout, changes);
  }
  const final = await readFreshClipboardSnapshot(shared, layout);
  if (!final.ok) return { ok: false, reason: "partial-destination" };
  const finalRecord = receiptFromFlags(final.flags, key);
  if (!finalRecord || finalRecord.verified !== true
      || finalRecord.intentHash !== intentHash
      || stableHash(finalRecord.hashes) !== stableHash(expectedHashes)) {
    return { ok: false, reason: "partial-destination" };
  }
  const finalComplete = await completeFreshPasteDestination(
    shared, finalRecord, final.system ?? {}, final
  );
  if (!finalComplete.ok || !finalComplete.complete) {
    return { ok: false, reason: "partial-destination" };
  }
  return {
    ok: true,
    claimReleased: !hasBoardReservation(final.flags, lease.key, lease.kind),
    fireHooks: false,
    result: { ...expectedResult, recovered: true }
  };
}

async function handleDirectClipboardPasteShared(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const key = durableKey(senderUserId, operationId);
  const sourceIdsHash = message.publication === true
    ? stableHash(message.publicationSourceIds ?? []) : "";
  const placement = Number.isFinite(message.placement?.x) && Number.isFinite(message.placement?.y)
    ? { x: message.placement.x, y: message.placement.y } : null;
  const offset = Number.isFinite(message.offset?.x) && Number.isFinite(message.offset?.y)
    ? { x: message.offset.x, y: message.offset.y } : { x: 0, y: 0 };
  const intentHash = stableHash({
    transfer: message.transfer, placement,
    offset, sourceExpectation: message.sourceExpectation ?? null,
    publication: message.publication === true
  });
  if (!key) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid-operation" });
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
  if (!placement && message.publication !== true) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  }
  let sourceContext = null;
  if (message.sourceExpectation) {
    const expectation = expectationFields(message.sourceExpectation);
    const sourceNoteIds = normalizedIds(message.sourceNoteIds, MAX_TRANSFER_NOTES);
    const sourcePinIds = normalizedPinIds(message.sourceFreePinIds);
    if (!expectation || !sourceNoteIds || !sourcePinIds) {
      return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
    }
    sourceContext = { expectation, sourceNoteIds, sourcePinIds };
  }
  const layout = layoutPage(shared);
  if (!layout) return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  const localSystem = deepClone(layout.system ?? {});
  const localPrior = receiptFromFlags(layout.flags ?? {}, key);
  const localImportedAt = localPrior?.at ?? Date.now();

  // Read-only fresh preflight: already-confirmed replay and intent conflicts need no guard write.
  const preflight = await readFreshClipboardSnapshot(shared, layout);
  if (preflight.ok) {
    const preflightPrior = receiptFromFlags(preflight.flags, key);
    if (preflightPrior) {
      if (preflightPrior.userId !== senderUserId
          || preflightPrior.sourceIdsHash !== sourceIdsHash
          || preflightPrior.intentHash !== intentHash) {
        return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
      }
      if (preflightPrior.type !== "clipboardPastePending"
          && preflightPrior.type !== "clipboardPasteApplied") {
        return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
      }
      if (preflightPrior.type === "clipboardPasteApplied") {
        const complete = await completeFreshPasteDestination(
          shared, preflightPrior, preflight.system ?? {}, preflight
        );
        if (!complete.ok) {
          return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
        }
        if (complete.complete && preflightPrior.verified === true) {
          return { ...preflightPrior.result, requestId: message.requestId, replayed: true };
        }
        if (!complete.complete && preflightPrior.verified === true) {
          return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
        }
      }
    }
  }
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return reply(message, "clipboardRejected", { operationId, reason: "incompatible" });
  }
  if (sourceContext) {
    const current = sharedSourceExpectation(shared.pages, localSystem,
      sourceContext.sourceNoteIds, sourceContext.sourcePinIds);
    if (!sameExpectation(current, sourceContext.expectation)) {
      return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
    }
    if (!unlockedOrReject(sourceContext.sourceNoteIds, senderUserId)) {
      return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
    }
    if (isDirectWriteMode() && directEditBlocked(sourceContext.sourceNoteIds)) {
      return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
    }
  }
  let localPlan;
  try {
    localPlan = buildPastePlan({
      shared, layoutSystem: localSystem, transfer, senderUserId, operationId,
      placement, offset, publication: message.publication === true,
      previousIds: localPrior?.hashes ?? null, importedAt: localImportedAt
    });
  } catch (error) {
    notifyUser(senderUserId, error.message);
    return reply(message, "clipboardRejected", { operationId, reason: "invalid-transfer" });
  }
  let totalText = 0;
  for (const noteId of localPlan.imported.imported) {
    totalText += String(localPlan.imported.workspace.notes[noteId]?.body ?? "").length;
  }
  if (totalText > MAX_TRANSFER_TEXT) {
    return reply(message, "clipboardRejected", { operationId, reason: "too-large" });
  }
  const members = pastePlanMembers(localPlan.imported, localPlan.filtered);
  const boardIds = pastePlanBoardIds(localPlan.imported, localPlan.filtered);
  const localBoardBase = captureMembershipBase(localSystem, [], boardIds);
  const localHashes = localPlan.hashes;
  const localImportedIds = localPlan.imported.imported.slice();
  const localFreePinIds = localPlan.imported.importedFreePins.slice();

  const validateFresh = async ({ freshSystem, freshFlags, snapshot }) => {
    const freshPrior = receiptFromFlags(freshFlags, key);
    if (freshPrior) {
      if (freshPrior.userId !== senderUserId
          || freshPrior.sourceIdsHash !== sourceIdsHash
          || freshPrior.intentHash !== intentHash) {
        return { ok: false, reason: "operation-conflict" };
      }
      if (freshPrior.type !== "clipboardPastePending"
          && freshPrior.type !== "clipboardPasteApplied") {
        return { ok: false, reason: "operation-conflict" };
      }
    }
    if (freshPrior?.type === "clipboardPasteApplied") {
      const complete = await completeFreshPasteDestination(
        shared, freshPrior, freshSystem, snapshot
      );
      if (!complete.ok) return { ok: false, reason: "destination-changed" };
      if (complete.complete) {
        if (freshPrior.verified === true) {
          return { ok: true, noOp: true,
            result: { ...freshPrior.result, replayed: true } };
        }
        return { ok: true, plan: { kind: "confirm", freshPrior } };
      }
      if (freshPrior.verified === true) return { ok: false, reason: "destination-changed" };
    }
    if (!sameGuardValue(localBoardBase.boards,
      captureMembershipBase(freshSystem, [], boardIds).boards)) {
      return { ok: false, reason: freshPrior ? "destination-changed" : "invalid-transfer" };
    }
    let cutNoteIds = [];
    let cutPinIds = [];
    if (message.sourceExpectation) {
      const expectation = expectationFields(message.sourceExpectation);
      cutNoteIds = normalizedIds(message.sourceNoteIds, MAX_TRANSFER_NOTES) ?? [];
      cutPinIds = normalizedPinIds(message.sourceFreePinIds) ?? [];
      if (!expectation || !cutNoteIds || !cutPinIds) {
        return { ok: false, reason: "stale-source" };
      }
      const source = await freshSharedExpectationValid(
        shared, expectation, cutNoteIds, cutPinIds, freshSystem, snapshot
      );
      if (!source.ok) return { ok: false, reason: "destination-changed" };
      if (!source.valid) return { ok: false, reason: "stale-source" };
      if (sourceLockBlocked(cutNoteIds)) return { ok: false, reason: "locked-source" };
    }
    let freshPlan;
    try {
      freshPlan = buildPastePlan({
        shared, layoutSystem: freshSystem, transfer, senderUserId, operationId,
        placement, offset, publication: message.publication === true,
        previousIds: freshPrior?.hashes ?? null,
        importedAt: freshPrior?.at ?? localImportedAt
      });
    } catch {
      return { ok: false, reason: freshPrior ? "destination-changed" : "invalid-transfer" };
    }
    if (stableHash(freshPlan.hashes) !== stableHash(localHashes)
        || !sameGuardValue(freshPlan.imported.imported, localImportedIds)
        || !sameGuardValue(freshPlan.imported.importedFreePins, localFreePinIds)) {
      return { ok: false, reason: "destination-changed" };
    }
    const pageCheck = await inspectFreshPastePages(shared, freshPlan.imported,
      freshPlan.hashes, freshPrior, operationId, senderUserId, snapshot);
    if (!pageCheck.ok) {
      return { ok: false, reason: pageCheck.reason, partial: pageCheck.partial === true };
    }
    if (!inspectFreshPasteEntries(freshSystem, freshPlan.imported,
      freshPlan.hashes, freshPrior)) {
      return { ok: false, reason: "destination-changed" };
    }
    return {
      ok: true,
      plan: {
        kind: "paste", freshPrior, imported: freshPlan.imported, hashes: freshPlan.hashes,
        existingPageIds: pageCheck.existingIds, now: freshPrior?.at ?? Date.now(),
        receiptFlags: snapshot?.flags ?? null
      }
    };
  };

  const guarded = await runGuardedClipboardWrite({
    shared, layout, actorId: senderUserId, members, operation: operationId,
    validate: async ({ lease, initialSnapshot }) => {
      const snapshot = initialSnapshot ?? await readFreshClipboardSnapshot(shared, layout);
      if (!snapshot.ok) return { ok: false, reason: "destination-changed" };
      const validation = await validateFresh({
        freshSystem: snapshot.system ?? {}, freshFlags: snapshot.flags ?? {}, snapshot
      });
      if (!validation.ok || validation.noOp === true) return validation;
      const verified = verifyBoardReservationSnapshot(lease, snapshot);
      if (!verified.ok) return { ok: false, reason: "destination-changed" };
      return validation;
    },
    apply: async ({ lease, plan }) => {
      const receiptPath = `flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`;
      if (plan.kind === "confirm") {
        const verified = { ...plan.freshPrior, verified: true };
        await writeClipboardReceipt(layout, {
          [receiptPath]: verified, [lease.releasePath]: null
        });
        const after = await readFreshClipboardSnapshot(shared, layout);
        if (!after.ok) return { ok: false, reason: "receipt-write-failed" };
        const record = receiptFromFlags(after.flags, key);
        if (!record || record.verified !== true || record.intentHash !== intentHash) {
          return { ok: false, reason: "receipt-write-failed" };
        }
        const completeAfter = await completeFreshPasteDestination(
          shared, record, after.system ?? {}, after
        );
        if (!completeAfter.ok || !completeAfter.complete) {
          return { ok: false, reason: "receipt-write-failed" };
        }
        return {
          ok: true,
          claimReleased: !hasBoardReservation(after.flags, lease.key, lease.kind),
          result: { ...record.result, replayed: true }
        };
      }

      const now = plan.freshPrior?.at ?? Date.now();
      if (!plan.freshPrior) {
        const pendingRecord = {
          type: "clipboardPastePending", userId: senderUserId, intentHash,
          sourceIdsHash,
          sourceHash: message.sourceExpectation ? stableHash(message.sourceExpectation) : "",
          hashes: plan.hashes, at: now
        };
        const pendingChanges = directReceiptChanges(
          plan.receiptFlags ?? null, senderUserId, operationId, pendingRecord
        );
        const marked = await writeClipboardReceipt(layout, pendingChanges);
        if (!marked) {
          const freshAfter = await readFreshClipboardSnapshot(shared, layout);
          const record = freshAfter.ok ? receiptFromFlags(freshAfter.flags, key) : null;
          if (!record || record.type !== "clipboardPastePending"
              || record.intentHash !== intentHash) {
            return { ok: false, reason: "receipt-write-failed" };
          }
        }
      }

      const validatePhase = async () => {
        const snapshot = await readFreshClipboardSnapshot(shared, layout);
        if (!snapshot.ok) return { ok: false, reason: "partial-destination" };
        if (!globalThis.game?.users?.get?.(senderUserId)) {
          return { ok: false, reason: "partial-destination" };
        }
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-destination" };
        }
        const fresh = await validateFresh({
          freshSystem: snapshot.system ?? {}, freshFlags: snapshot.flags ?? {}, snapshot
        });
        if (!fresh.ok) return fresh;
        if (fresh.noOp || fresh.plan?.kind !== "paste") {
          return { ok: false, reason: "destination-changed" };
        }
        // Re-confirm lease liveness/expiry after any fallback page reads in this phase.
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-destination" };
        }
        return { ok: true, plan: fresh.plan, snapshot };
      };

      let current = await validatePhase();
      if (!current.ok) {
        return {
          ok: false,
          reason: current.reason === "locked-source" ? "locked-source" : "partial-destination"
        };
      }
      let finalPlan = current.plan;
      let finalSnapshot = current.snapshot;
      const plannedNoteIds = finalPlan.imported.imported
        .filter(noteId => DOCUMENT_ID_RE.test(noteId));
      const missingEntries = plannedNoteIds
        .filter(noteId => !finalPlan.existingPageIds.has(noteId))
        .map(noteId => ({ noteId, note: finalPlan.imported.workspace.notes[noteId] }));
      let createdPages = [];
      if (missingEntries.length) {
        const created = await createPastePages({
          entries: missingEntries, shared, senderUserId, operationId, now
        });
        if (!created.ok) return { ok: false, reason: "partial-destination" };
        createdPages = created.createdPages;
        // Post-create fresh verification is one layout + page snapshot phase.
        current = await validatePhase();
        if (!current.ok) {
          return {
            ok: false,
            reason: current.reason === "locked-source" ? "locked-source" : "partial-destination"
          };
        }
        finalPlan = current.plan;
        finalSnapshot = current.snapshot;
      }
      if (plannedNoteIds.some(noteId => !finalPlan.existingPageIds.has(noteId))) {
        return { ok: false, reason: "partial-destination" };
      }
      if (boardGeometryNow() >= lease.expires
          || !globalThis.game?.users?.get?.(senderUserId)) {
        return { ok: false, reason: "partial-destination" };
      }

      const freshSystemFinal = finalSnapshot.system ?? {};
      const layoutChanges = {};
      for (const noteId of finalPlan.imported.imported) {
        const planned = finalPlan.imported.workspace.layout.cards?.[noteId];
        const currentCard = isObject(freshSystemFinal.cards)
          ? freshSystemFinal.cards[noteId] : undefined;
        if (currentCard === undefined) {
          if (!planned) return { ok: false, reason: "partial-destination" };
          layoutChanges[`system.cards.${noteId}`] = planned;
        } else if (stableHash(currentCard) !== finalPlan.hashes.cards[noteId]) {
          return { ok: false, reason: "partial-destination" };
        }
      }
      for (const kind of ["labels", "pins", "pinLinks"]) {
        const plannedMap = finalPlan.imported.workspace.layout[kind] ?? {};
        const currentMap = isObject(freshSystemFinal[kind]) ? freshSystemFinal[kind] : {};
        for (const [id, hash] of Object.entries(finalPlan.hashes[kind] ?? {})) {
          const plannedValue = plannedMap[id];
          const currentValue = currentMap[id];
          if (currentValue === undefined) {
            if (plannedValue === undefined) return { ok: false, reason: "partial-destination" };
            layoutChanges[`system.${kind}.${id}`] = plannedValue;
          } else if (stableHash(currentValue) !== hash) {
            return { ok: false, reason: "partial-destination" };
          }
        }
      }
      const appliedRecord = {
        type: "clipboardPasteApplied", userId: senderUserId, intentHash, sourceIdsHash,
        hashes: finalPlan.hashes,
        sourceHash: message.sourceExpectation ? stableHash(message.sourceExpectation) : "",
        at: now,
        result: {
          type: "clipboardPasteApplied", operationId, forUserId: senderUserId,
          noteIds: finalPlan.imported.imported.slice(),
          freePinIds: finalPlan.imported.importedFreePins.slice(),
          freePinRefs: finalPlan.imported.importedFreePins.map(id => `p:${id}`),
          count: finalPlan.imported.imported.length,
          freePinCount: finalPlan.imported.importedFreePins.length
        }
      };
      const appliedReceiptChanges = directReceiptChanges(
        finalSnapshot.flags ?? null, senderUserId, operationId, appliedRecord
      ) ?? { [receiptPath]: appliedRecord };
      Object.assign(layoutChanges, appliedReceiptChanges);
      layoutChanges[lease.releasePath] = null;
      let writeError = null;
      try {
        const written = await layout.update(layoutChanges);
        if (written === null || written === false) {
          writeError = new Error("clipboard layout write uncertain");
        }
      } catch (error) {
        writeError = error;
      }
      if (writeError) {
        console.error("Journalinator: clipboard paste failed", writeError);
        return recoverPasteAfterWriteError({
          shared, layout, lease, intentHash, receiptPath, key,
          expectedResult: appliedRecord.result, expectedHashes: appliedRecord.hashes
        });
      }
      const afterWrite = await readFreshClipboardSnapshot(shared, layout);
      if (!afterWrite.ok) return { ok: false, reason: "partial-destination" };
      const recordAfter = receiptFromFlags(afterWrite.flags, key);
      if (!recordAfter || recordAfter.type !== "clipboardPasteApplied"
          || recordAfter.intentHash !== intentHash
          || stableHash(recordAfter.hashes) !== stableHash(finalPlan.hashes)) {
        return { ok: false, reason: "partial-destination" };
      }
      const completeAfterWrite = await completeFreshPasteDestination(
        shared, recordAfter, afterWrite.system ?? {}, afterWrite
      );
      if (!completeAfterWrite.ok || !completeAfterWrite.complete) {
        return { ok: false, reason: "partial-destination" };
      }
      const confirmChanges = { [receiptPath]: { ...recordAfter, verified: true } };
      if (hasBoardReservation(afterWrite.flags, lease.key, lease.kind)) {
        confirmChanges[lease.releasePath] = null;
      }
      await writeClipboardReceipt(layout, confirmChanges);
      const finalCheck = await readFreshClipboardSnapshot(shared, layout);
      if (!finalCheck.ok) return { ok: false, reason: "partial-destination" };
      const finalRecord = receiptFromFlags(finalCheck.flags, key);
      if (!finalRecord || finalRecord.verified !== true
          || finalRecord.intentHash !== intentHash
          || stableHash(finalRecord.hashes) !== stableHash(finalPlan.hashes)) {
        return { ok: false, reason: "partial-destination" };
      }
      const finalComplete = await completeFreshPasteDestination(
        shared, finalRecord, finalCheck.system ?? {}, finalCheck
      );
      if (!finalComplete.ok || !finalComplete.complete) {
        return { ok: false, reason: "partial-destination" };
      }
      firePasteHooks({
        createdPages, imported: finalPlan.imported, hashes: finalPlan.hashes,
        senderUserId, now
      });
      return {
        ok: true,
        claimReleased: !hasBoardReservation(finalCheck.flags, lease.key, lease.kind),
        result: {
          type: "clipboardPasteApplied", operationId, forUserId: senderUserId,
          noteIds: finalPlan.imported.imported.slice(),
          freePinIds: finalPlan.imported.importedFreePins.slice(),
          freePinRefs: finalPlan.imported.importedFreePins.map(id => `p:${id}`),
          count: finalPlan.imported.imported.length,
          freePinCount: finalPlan.imported.importedFreePins.length
        }
      };
    }
  });

  if (!guarded.ok) {
    const reason = ["operation-conflict", "locked-source", "stale-source",
      "invalid-transfer", "partial-destination", "receipt-write-failed", "incompatible"]
      .includes(guarded.reason) ? guarded.reason : "destination-changed";
    return reply(message, "clipboardRejected", { operationId, reason });
  }
  if (guarded.noOp) {
    const result = guarded.result ?? {};
    return { ...result, requestId: message.requestId };
  }
  const result = guarded.result ?? {};
  const payload = {
    type: "clipboardPasteApplied", operationId, forUserId: senderUserId,
    noteIds: result.noteIds ?? [],
    freePinIds: result.freePinIds ?? [],
    freePinRefs: result.freePinRefs ?? (result.freePinIds ?? []).map(id => `p:${id}`),
    count: result.count ?? (result.noteIds?.length ?? 0),
    freePinCount: result.freePinCount ?? (result.freePinIds?.length ?? 0)
  };
  remember(senderUserId, operationId, payload);
  return {
    ...payload, requestId: message.requestId,
    ...(result.recovered === true ? { recovered: true } : {})
  };
}

/**
 * Read-only direct publication replay: only a freshly verified complete destination is allowed
 * to report the original publication after its source changed. The caller rebuilds the transfer
 * from the current private source when this returns null.
 */
export async function replayDirectPublicationReceipt(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const key = durableKey(senderUserId, operationId);
  if (!key) return null;
  const noteIds = Array.isArray(message.noteIds) ? message.noteIds : [];
  const layout = layoutPage(shared);
  if (!layout) return null;
  const fresh = await readFreshClipboardSnapshot(shared, layout);
  if (!fresh.ok) return null;
  const receipt = receiptFromFlags(fresh.flags, key);
  if (receipt?.type !== "clipboardPasteApplied"
      || receipt.userId !== senderUserId
      || receipt.sourceIdsHash !== stableHash(noteIds)
      || receipt.verified !== true) return null;
  const complete = await completeFreshPasteDestination(
    shared, receipt, fresh.system ?? {}, fresh
  );
  if (!complete.ok || !complete.complete) return null;
  return { ...receipt.result, requestId: message.requestId, replayed: true };
}

/** Paste one clipboard graph onto the shared canvas. The whole bundle is one history step. */
export async function handleClipboardPasteShared(shared, message, senderUserId) {
  if (isDirectWriteMode()) {
    return handleDirectClipboardPasteShared(shared, message, senderUserId);
  }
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
          authorId: typeof note.authorId === "string" ? note.authorId : senderUserId,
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
      noteId: created.id, authorId: note.authorId || senderUserId, body: note.body, previousBody: "",
      layout: note.layout, skin: note.skin,
      ...(creationTypeId ? { creationTypeId } : {}),
      revision: 0, source: "paste", createdAt: now
    });
    for (const link of readLinks(created)) {
      fireThreadCreated({
        noteId: created.id, linkId: link.id, targetId: link.targetId,
        authorId: link.createdBy || senderUserId, kind: "note-link", board: false
      });
    }
  }
  for (const [linkId, link] of Object.entries(imported.workspace.layout.pinLinks)) {
    if (Object.hasOwn(basePinLinks, linkId)) continue;
    const sourceNotes = pinRefNoteIds(link.source, newPins);
    const targetNotes = pinRefNoteIds(link.target, newPins);
    fireThreadCreated({
      noteId: sourceNotes[0] ?? "", linkId, targetId: targetNotes[0] ?? "",
      authorId: link.createdBy || senderUserId, kind: "pin-link", board: true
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

function buildMoveMotions(system, noteIds, freePinIds, dx, dy) {
  const motions = [];
  for (const id of noteIds) {
    const card = system?.cards?.[id];
    if (!card || !Number.isFinite(card.x) || !Number.isFinite(card.y)) {
      return { error: "invalid" };
    }
    motions.push({
      kind: "cards", id, x: card.x + dx, y: card.y + dy,
      expected: {
        x: card.x, y: card.y, boardId: card.boardId ?? null,
        origin: card.autoSizeOrigin ?? null
      }
    });
  }
  for (const id of freePinIds) {
    const pin = system?.pins?.[id];
    if (!pin || pin.noteId) return { error: "invalid" };
    motions.push({
      kind: "pins", id, x: pin.x + dx, y: pin.y + dy,
      expected: { x: pin.x, y: pin.y, boardId: pin.boardId ?? null }
    });
  }
  const plan = planLayoutMotion(system, motions);
  if (!plan) return { error: "invalid-destination" };
  return { motions, plan };
}

function movePlanBoardIds(motions, plan) {
  const ids = new Set();
  const add = value => {
    if (typeof value === "string" && value) ids.add(value);
  };
  for (const motion of motions) {
    add(motion.expected?.boardId);
    add(plan.patch[`${motion.kind}.${motion.id}.boardId`]);
  }
  return [...ids].sort();
}

function moveReceiptMatches(receipt, system) {
  if (!isObject(receipt?.hashes) || !isObject(receipt?.result)) return false;
  if (!Array.isArray(receipt.result.noteIds) || !Array.isArray(receipt.result.freePinIds)) {
    return false;
  }
  if (!isObject(receipt.hashes.cards) || !isObject(receipt.hashes.pins)) return false;
  const noteIds = receipt.result.noteIds;
  const freePinIds = receipt.result.freePinIds;
  if (Object.keys(receipt.hashes.cards).length !== noteIds.length
      || Object.keys(receipt.hashes.pins).length !== freePinIds.length) return false;
  for (const id of noteIds) {
    const value = system?.cards?.[id];
    if (!value || typeof receipt.hashes.cards[id] !== "string"
        || receipt.hashes.cards[id] !== stableHash(value)) return false;
  }
  for (const id of freePinIds) {
    const value = system?.pins?.[id];
    if (!value || typeof receipt.hashes.pins[id] !== "string"
        || receipt.hashes.pins[id] !== stableHash(value)) return false;
  }
  return true;
}

async function handleDirectClipboardMoveShared(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const key = durableKey(senderUserId, operationId);
  const intentHash = stableHash({
    noteIds: message.noteIds, freePinIds: message.freePinIds,
    expectation: message.expectation, dx: message.dx, dy: message.dy
  });
  if (!key) {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid-operation" });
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
  const localSystem = deepClone(layout.system ?? {});

  // Already-confirmed replay and intent/conflict refusal need no guard write.
  const preflight = await readFreshClipboardSnapshot(shared, layout);
  if (preflight.ok) {
    const prior = receiptFromFlags(preflight.flags, key);
    if (prior) {
      if (prior.userId !== senderUserId || prior.intentHash !== intentHash
          || prior.type !== "clipboardMoveApplied") {
        return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
      }
      if (!moveReceiptMatches(prior, preflight.system ?? {})) {
        return reply(message, "clipboardRejected", { operationId, reason: "destination-changed" });
      }
      return { ...prior.result, requestId: message.requestId, replayed: true };
    }
  }
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return reply(message, "clipboardRejected", { operationId, reason: "incompatible" });
  }
  const currentSource = sharedSourceExpectation(shared.pages, localSystem,
    noteIds, freePinIds);
  if (!sameExpectation(currentSource, expectation)) {
    return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
  }
  if (!unlockedOrReject(noteIds, senderUserId)) {
    return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
  }
  if (isDirectWriteMode() && directEditBlocked(noteIds)) {
    return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
  }
  const localBuilt = buildMoveMotions(localSystem, noteIds, freePinIds, dx, dy);
  if (localBuilt.error) {
    return reply(message, "clipboardRejected", {
      operationId, reason: localBuilt.error
    });
  }
  const localMotions = localBuilt.motions;
  const localPlan = localBuilt.plan;
  const members = [
    ...noteIds.map(id => ({ kind: "cards", id })),
    ...freePinIds.map(id => ({ kind: "pins", id }))
  ];
  const boardIds = movePlanBoardIds(localMotions, localPlan);
  const localMemberBase = captureMembershipBase(localSystem, members, []);
  const localBoardBase = captureMembershipBase(localSystem, [], boardIds);

  const validateMoveFresh = async ({ freshSystem, freshFlags, snapshot }) => {
    const prior = receiptFromFlags(freshFlags, key);
    if (prior) {
      if (prior.userId !== senderUserId || prior.intentHash !== intentHash
          || prior.type !== "clipboardMoveApplied") {
        return { ok: false, reason: "operation-conflict" };
      }
      if (!moveReceiptMatches(prior, freshSystem)) {
        return { ok: false, reason: "destination-changed" };
      }
      return { ok: true, noOp: true, result: { ...prior.result, replayed: true } };
    }
    if (!sameMembershipBase(localMemberBase, freshSystem)) {
      return { ok: false, reason: "stale-source" };
    }
    if (!sameMembershipBase(localBoardBase, freshSystem)) {
      return { ok: false, reason: "invalid-destination" };
    }
    const source = await freshSharedExpectationValid(
      shared, expectation, noteIds, freePinIds, freshSystem, snapshot
    );
    if (!source.ok || !source.valid) return { ok: false, reason: "stale-source" };
    if (sourceLockBlocked(noteIds)) return { ok: false, reason: "locked-source" };
    const freshPlan = planLayoutMotion(freshSystem, localMotions);
    if (!freshPlan || !sameGuardValue(freshPlan.patch, localPlan.patch)
        || !sameGuardValue(freshPlan.noteIds, localPlan.noteIds)) {
      return { ok: false, reason: "invalid-destination" };
    }
    const changes = Object.fromEntries(Object.entries(freshPlan.patch)
      .map(([path, value]) => [`system.${path}`, value]));
    const projected = applyFoundryChanges(deepClone(freshSystem), changes);
    const hashes = { cards: {}, pins: {} };
    for (const id of noteIds) hashes.cards[id] = stableHash(projected.cards?.[id]);
    for (const id of freePinIds) hashes.pins[id] = stableHash(projected.pins?.[id]);
    const receipt = {
      type: "clipboardMoveApplied", userId: senderUserId, intentHash, at: Date.now(),
      hashes,
      result: {
        type: "clipboardMoveApplied", operationId, forUserId: senderUserId,
        noteIds: noteIds.slice(), freePinIds: freePinIds.slice(),
        freePinRefs: freePinIds.map(id => `p:${id}`)
      }
    };
    return { ok: true, plan: { changes, receipt, hashes } };
  };

  const guarded = await runGuardedClipboardWrite({
    shared, layout, actorId: senderUserId, members, operation: operationId,
    validate: async ({ lease, initialSnapshot }) => {
      const snapshot = initialSnapshot ?? await readFreshClipboardSnapshot(shared, layout);
      if (!snapshot.ok) return { ok: false, reason: "stale-source" };
      const validation = await validateMoveFresh({
        freshSystem: snapshot.system ?? {}, freshFlags: snapshot.flags ?? {}, snapshot
      });
      if (!validation.ok || validation.noOp === true) return validation;
      const verified = verifyBoardReservationSnapshot(lease, snapshot);
      if (!verified.ok) return { ok: false, reason: "stale-source" };
      return validation;
    },
    apply: async ({ lease, plan }) => {
      if (boardGeometryNow() >= lease.expires || sourceLockBlocked(noteIds)) {
        return { ok: false, reason: "stale-source" };
      }
      const receiptPath = `flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`;
      const systemPatch = Object.fromEntries(Object.entries(plan.changes)
        .map(([path, value]) => [path.slice("system.".length), value]));
      const layoutChanges = {
        ...plan.changes, [receiptPath]: plan.receipt, [lease.releasePath]: null
      };
      let writeError = null;
      try {
        const written = await layout.update(layoutChanges);
        if (written === null || written === false) {
          writeError = new Error("clipboard move uncertain");
        }
      } catch (error) {
        writeError = error;
      }
      if (writeError) {
        console.error("Journalinator: clipboard move failed", writeError);
        const after = await readFreshClipboardSnapshot(shared, layout);
        if (after.ok) {
          const record = receiptFromFlags(after.flags, key);
          if (record && record.type === "clipboardMoveApplied"
              && record.intentHash === intentHash
              && moveReceiptMatches(record, after.system ?? {})
              && boardPatchPersisted(after.system ?? {}, systemPatch)) {
            return {
              ok: true,
              claimReleased: !hasBoardReservation(after.flags, lease.key, lease.kind),
              result: { ...record.result, recovered: true }
            };
          }
        }
        return { ok: false, reason: "uncertain-move" };
      }
      const after = await readFreshClipboardSnapshot(shared, layout);
      if (!after.ok) return { ok: false, reason: "uncertain-move" };
      const record = receiptFromFlags(after.flags, key);
      if (!record || record.type !== "clipboardMoveApplied"
          || record.intentHash !== intentHash
          || !moveReceiptMatches(record, after.system ?? {})
          || !boardPatchPersisted(after.system ?? {}, systemPatch)) {
        return { ok: false, reason: "uncertain-move" };
      }
      return {
        ok: true,
        claimReleased: !hasBoardReservation(after.flags, lease.key, lease.kind),
        result: { ...record.result }
      };
    }
  });

  if (!guarded.ok) {
    const reason = ["operation-conflict", "stale-source", "locked-source",
      "invalid-destination", "invalid", "uncertain-move"].includes(guarded.reason)
      ? guarded.reason : "stale-source";
    return reply(message, "clipboardRejected", { operationId, reason });
  }
  if (guarded.noOp) return { ...guarded.result, requestId: message.requestId };
  const result = guarded.result ?? {};
  const payload = {
    type: "clipboardMoveApplied", operationId, forUserId: senderUserId,
    noteIds: result.noteIds ?? noteIds.slice(),
    freePinIds: result.freePinIds ?? freePinIds.slice(),
    freePinRefs: result.freePinRefs ?? freePinIds.map(id => `p:${id}`)
  };
  remember(senderUserId, operationId, payload);
  return {
    ...payload, requestId: message.requestId,
    ...(result.recovered === true ? { recovered: true } : {})
  };
}

/** Same-canvas Cut/move keeps stable ids and external edges; one shared history step. */
export async function handleClipboardMoveShared(shared, message, senderUserId) {
  if (isDirectWriteMode()) {
    return handleDirectClipboardMoveShared(shared, message, senderUserId);
  }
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
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return reply(message, "clipboardRejected", { operationId, reason: "incompatible" });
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
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return reply(message, "clipboardRejected", { operationId, reason: "incompatible" });
  }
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

const sameCutValue = (a, b) => {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
};

function validCutPlan(plan) {
  if (!isObject(plan) || !Array.isArray(plan.pins)
      || !Array.isArray(plan.pinLinks) || !Array.isArray(plan.links)
      || plan.pins.length > 2000 || plan.pinLinks.length > 4096
      || plan.links.length > 4096) return false;
  const pinIds = new Set();
  for (const pin of plan.pins) {
    if (!isObject(pin) || !validAnchorId(pin.id) || !isObject(pin.before)
        || pinIds.has(pin.id)) return false;
    pinIds.add(pin.id);
  }
  const pinLinkIds = new Set();
  for (const action of plan.pinLinks) {
    if (!isObject(action) || !validAnchorId(action.id) || !isObject(action.before)
        || pinLinkIds.has(action.id)) return false;
    pinLinkIds.add(action.id);
  }
  const seenLinks = new Set();
  for (const action of plan.links) {
    if (!isObject(action) || typeof action.ownerId !== "string"
        || !DOCUMENT_ID_RE.test(action.ownerId) || !validAnchorId(action.id)
        || !isObject(action.before)
        || !(action.after === null || isObject(action.after))) return false;
    if (action.after && action.after.id !== action.id) return false;
    const key = `${action.ownerId}:${action.id}`;
    if (seenLinks.has(key)) return false;
    seenLinks.add(key);
  }
  return true;
}

function expectedCutLinkAfter(link, ownerId, removedRefs, deletedIds) {
  if (endpointRemoved(link, ownerId, removedRefs)) return null;
  const routes = link.routeAnchors;
  if (!Array.isArray(routes)) return link;
  const kept = routes.filter(entry => !removedRefs.has(routePinRef(entry))
    && !deletedIds.has(entry?.noteId));
  return kept.length === routes.length ? link : { ...link, routeAnchors: kept };
}

/** Build the Cut graph plan only from one detached fresh shared snapshot. */
function directCutPlanFromFresh(shared, layoutSystem, pagesById, noteIds, freePinIds) {
  const removedRefs = new Set(freePinIds.map(id => `p:${id}`));
  const deletedIds = new Set(noteIds);
  const pins = [];
  const pinLinks = [];
  for (const id of freePinIds) {
    const pin = layoutSystem?.pins?.[id];
    if (!pin || pin.noteId) return null;
    pins.push({ id, before: deepClone(pin) });
  }
  for (const [id, link] of Object.entries(layoutSystem?.pinLinks ?? {})) {
    if (removedRefs.has(link?.source) || removedRefs.has(link?.target)) {
      if (!validAnchorId(id)) return null;
      pinLinks.push({ id, before: deepClone(link) });
    }
  }
  const links = [];
  const ownerIds = [...new Set([...pagesById.keys()])].sort();
  for (const ownerId of ownerIds) {
    const owner = pagesById.get(ownerId);
    if (!owner || owner.type !== `${MODULE_ID}.note`) continue;
    for (const link of readLinks(owner)) {
      const after = expectedCutLinkAfter(link, ownerId, removedRefs, deletedIds);
      if (after === link) continue;
      links.push({
        ownerId, id: link.id,
        before: deepClone(link), after: after ? deepClone(after) : null
      });
    }
  }
  return { pins, pinLinks, links };
}

function pendingCutReceiptMatches(receipt, senderUserId, destinationOperationId,
  sourceHash, noteIds, freePinIds) {
  if (!isObject(receipt) || receipt.type !== "clipboardSourcePending"
      || receipt.userId !== senderUserId
      || receipt.destinationOperationId !== destinationOperationId
      || receipt.sourceHash !== sourceHash
      || !sameCutValue(receipt.noteIds, noteIds)
      || !sameCutValue(receipt.freePinIds, freePinIds)
      || !validCutPlan(receipt.plan)) return false;
  if (receipt.markerNoteIds !== undefined) {
    if (!Array.isArray(receipt.markerNoteIds)
        || receipt.markerNoteIds.some(id => typeof id !== "string" || !noteIds.includes(id))
        || new Set(receipt.markerNoteIds).size !== receipt.markerNoteIds.length) return false;
  }
  return true;
}

function completedCutReceiptMatches(receipt, senderUserId, operationId,
  destinationOperationId, sourceHash, noteIds, freePinIds) {
  if (!isObject(receipt) || receipt.type !== "clipboardSourceRemoved"
      || receipt.userId !== senderUserId
      || receipt.destinationOperationId !== destinationOperationId
      || receipt.sourceHash !== sourceHash
      || !isObject(receipt.result)
      || receipt.result.type !== "clipboardSourceRemoved"
      || receipt.result.operationId !== operationId
      || receipt.result.forUserId !== senderUserId) return false;
  return sameCutValue(receipt.result.noteIds, noteIds)
    && sameCutValue(receipt.result.freePinIds, freePinIds);
}

function trashedNoteExpectation(page, deleted, layoutSystem) {
  const fakeSystem = { ...(page.system ?? {}), deleted: null };
  const fakePage = {
    id: page.id, type: page.type, flags: page.flags, system: fakeSystem
  };
  const tempLayout = {
    ...(layoutSystem ?? {}),
    cards: { ...(layoutSystem?.cards ?? {}), [page.id]: deleted.lastCard ?? null }
  };
  return sharedSourceExpectation(
    new Map([[page.id, fakePage]]), tempLayout, [page.id], []
  )?.notes?.[0] ?? null;
}

function selectedNoteLinksMatchCaptured(page, captured, actions) {
  const links = readLinks(page);
  if (!actions.length) return stableHash(links) === captured.linksHash;
  // Deleted link order cannot be reconstructed from the remaining array; individual plan checks
  // still protect every affected external/selected link.
  if (actions.some(action => action.after === null)) return true;
  const byId = new Map(actions.map(action => [action.id, action]));
  const original = [];
  for (const link of links) {
    const action = byId.get(link.id);
    if (!action) {
      original.push(link);
      continue;
    }
    if (sameCutValue(link, action.after)) {
      original.push(deepClone(action.before));
      continue;
    }
    if (sameCutValue(link, action.before)) {
      original.push(link);
      continue;
    }
    return false;
  }
  for (const action of actions) {
    if (!original.some(link => link.id === action.id)) return false;
  }
  return stableHash(original) === captured.linksHash;
}

function validatePartialCutState({
  pages, layoutSystem, expectation, noteIds, freePinIds, plan, receipt,
  senderUserId, undoId, completed = false
}) {
  const removedRefs = new Set(freePinIds.map(id => `p:${id}`));
  const deletedIds = new Set(noteIds);
  const capturedNotes = new Map((expectation.notes ?? []).map(note => [note.id, note]));
  const capturedPins = new Map((expectation.freePins ?? []).map(pin => [pin.id, pin]));
  if (plan.pins.length !== freePinIds.length) return "source-conflict";
  const planPinById = new Map(plan.pins.map(pin => [pin.id, pin]));
  for (const id of freePinIds) {
    const captured = capturedPins.get(id);
    const planned = planPinById.get(id);
    if (!captured || !planned || stableHash(planned.before) !== captured.hash) {
      return "source-conflict";
    }
    const current = layoutSystem.pins?.[id];
    if (current === undefined) continue;
    if (!sameCutValue(current, planned.before)) return "source-conflict";
    if (completed) return "source-conflict";
  }
  const markerNoteIds = new Set(Array.isArray(receipt.markerNoteIds)
    ? receipt.markerNoteIds : []);
  for (const id of noteIds) {
    const captured = capturedNotes.get(id);
    const page = pages.get(id);
    if (!captured) return "source-conflict";
    if (!page) return "missing-source";
    const deleted = page.system?.deleted;
    if (deleted) {
      if (deleted.by !== senderUserId || deleted.undoId !== undoId) return "source-conflict";
      if (stableHash(deleted.lastCard ?? null) !== captured.cardHash) return "source-conflict";
      const current = trashedNoteExpectation(page, deleted, layoutSystem);
      const fields = ["revision", "bodyHash", "appearanceHash", "attachmentHash",
        "pinsHash", "labelsHash"];
      if (!current || fields.some(key => current[key] !== captured[key])) {
        return "source-conflict";
      }
      if (!selectedNoteLinksMatchCaptured(
        page, captured, plan.links.filter(action => action.ownerId === id)
      )) return "source-conflict";
      if (completed && layoutSystem.cards?.[id] !== undefined) return "source-conflict";
    } else {
      if (completed) return "source-conflict";
      if (markerNoteIds.has(id)) return "source-conflict";
      const current = sharedSourceExpectation(pages, layoutSystem, [id], [])?.notes?.[0];
      const fields = ["id", "revision", "bodyHash", "cardHash", "appearanceHash",
        "attachmentHash", "pinsHash", "labelsHash"];
      if (!current) return "missing-source";
      if (fields.some(key => current[key] !== captured[key])) return "source-conflict";
      if (!selectedNoteLinksMatchCaptured(
        page, captured, plan.links.filter(action => action.ownerId === id)
      )) return "source-conflict";
    }
  }
  const planLinkKeys = new Set(plan.links.map(action => `${action.ownerId}:${action.id}`));
  for (const action of plan.links) {
    const owner = pages.get(action.ownerId);
    if (!owner) return "source-conflict";
    const expectedAfter = expectedCutLinkAfter(
      action.before, action.ownerId, removedRefs, deletedIds
    );
    if (!sameCutValue(expectedAfter, action.after)) return "source-conflict";
    if (expectedAfter === action.before) return "source-conflict";
    const current = readLinks(owner).find(link => link.id === action.id) ?? null;
    if (action.after === null) {
      if (current === null) {
        const tombstone = owner.system?.linkTombstones?.[action.id];
        if (tombstone?.reason !== "cut" || tombstone?.by !== senderUserId) {
          return "source-conflict";
        }
      } else if (!sameCutValue(current, action.before)) {
        return "source-conflict";
      } else if (completed) {
        return "source-conflict";
      }
    } else if (sameCutValue(current, action.after)) {
      // Done.
    } else if (!completed && sameCutValue(current, action.before)) {
      // Pending.
    } else return "source-conflict";
  }
  for (const [ownerId, owner] of pages) {
    for (const link of readLinks(owner)) {
      const affected = endpointRemoved(link, ownerId, removedRefs)
        || (Array.isArray(link.routeAnchors) && link.routeAnchors.some(entry =>
          (removedRefs.size && removedRefs.has(routePinRef(entry)))
          || (deletedIds.size && typeof entry?.noteId === "string"
            && deletedIds.has(entry.noteId))));
      if (!affected) continue;
      if (!planLinkKeys.has(`${ownerId}:${link.id}`)) return "source-conflict";
    }
  }
  const plannedPinLinks = new Set(plan.pinLinks.map(action => action.id));
  for (const [id, link] of Object.entries(layoutSystem.pinLinks ?? {})) {
    if ((removedRefs.has(link?.source) || removedRefs.has(link?.target))
        && !plannedPinLinks.has(id)) return "source-conflict";
  }
  for (const action of plan.pinLinks) {
    if (!(removedRefs.has(action.before?.source)
        || removedRefs.has(action.before?.target))) return "source-conflict";
    const current = layoutSystem.pinLinks?.[action.id];
    if (current === undefined) continue;
    if (!sameCutValue(current, action.before)) return "source-conflict";
    if (completed) return "source-conflict";
  }
  if (completed && (layoutSystem.pinLinks !== undefined
      && Object.entries(layoutSystem.pinLinks).some(([id, link]) => {
        if (!plannedPinLinks.has(id)) return false;
        return removedRefs.has(link?.source) || removedRefs.has(link?.target);
      }))) return "source-conflict";
  for (const action of plan.pins) {
    const current = layoutSystem.pins?.[action.id];
    if (current === undefined) continue;
    if (!sameCutValue(current, action.before)) return "source-conflict";
    if (completed) return "source-conflict";
  }
  return null;
}

function freshCutSourceRemoved(snapshot, pages, senderUserId, operationId, noteIds, freePinIds) {
  const layoutSystem = snapshot?.system ?? {};
  const undoId = operationId.slice(0, 16);
  for (const noteId of noteIds) {
    const page = pages.get(noteId) ?? null;
    if (!page || page.type !== `${MODULE_ID}.note`) return false;
    const marker = page.system?.deleted;
    if (!marker || marker.by !== senderUserId || marker.undoId !== undoId) return false;
    if (layoutSystem.cards?.[noteId] !== undefined) return false;
  }
  for (const id of freePinIds) {
    if (layoutSystem.pins?.[id] !== undefined) return false;
  }
  const removedRefs = new Set(freePinIds.map(id => `p:${id}`));
  const deletedIds = new Set(noteIds);
  for (const [id, link] of Object.entries(layoutSystem.pinLinks ?? {})) {
    if (removedRefs.has(link?.source) || removedRefs.has(link?.target)) return false;
  }
  for (const [ownerId, owner] of pages) {
    for (const link of readLinks(owner)) {
      if (endpointRemoved(link, ownerId, removedRefs)) return false;
      if (Array.isArray(link.routeAnchors) && link.routeAnchors.some(entry =>
        removedRefs.has(routePinRef(entry))
        || (typeof entry?.noteId === "string" && deletedIds.has(entry.noteId)))) {
        return false;
      }
    }
  }
  return true;
}

function planCutLinkChanges(ownerSnapshot, actions, senderUserId, at) {
  let projected = {
    id: ownerSnapshot.id,
    type: ownerSnapshot.type,
    flags: ownerSnapshot.flags,
    system: deepClone(ownerSnapshot.system ?? {})
  };
  const changes = {};
  for (const action of actions) {
    const planned = action.after === null
      ? planDeleteLink(projected, action.id,
        { at, by: senderUserId, reason: "cut" }, { at, by: senderUserId })
      : planPatchLink(projected, action.id,
        { routeAnchors: action.after.routeAnchors }, { at, by: senderUserId });
    if (!planned.ok) return null;
    Object.assign(changes, planned.changes);
    projected = {
      ...projected,
      system: applyFoundryChanges(projected.system, planned.changes)
    };
  }
  return changes;
}

/** Direct Cut cleanup requires fresh destination proof and one guarded, durable retry plan. */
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
  if (!layout || typeof layout.update !== "function") {
    return reply(message, "clipboardRejected", { operationId, reason: "invalid" });
  }
  const key = durableKey(senderUserId, operationId);
  const sourceHash = stableHash(expectation);
  const undoId = operationId.slice(0, 16);
  const privateDestination = !!message.destinationPrivatePageId;

  const confirmDestination = async snapshot => {
    if (privateDestination) {
      const result = await freshPrivateCutDestination(
        senderUserId, message.destinationPrivatePageId, destinationOperationId, expectation
      );
      if (!result.ok || !result.confirmed) {
        return { ok: false, reason: "destination-unconfirmed" };
      }
      return { ok: true, confirmed: true };
    }
    const result = await freshSharedCutDestination(
      shared, senderUserId, destinationOperationId, expectation, snapshot
    );
    if (!result.ok || !result.confirmed) {
      return { ok: false, reason: "destination-unconfirmed" };
    }
    return result;
  };

  // In a split desk world a private destination proof reads a different parent. Re-read the
  // shared layout and confirm this operation's exact unexpired claim after that slow read before
  // using any layout state. The unsplit path keeps its existing pre-2b verification.
  const refreshAfterSlowConfirm = async (snapshot, lease) => {
    if (!deskBindingDeclared() || !privateDestination) return { ok: true, snapshot };
    const fresh = await readFreshClipboardSnapshot(shared, layout);
    if (!fresh.ok) return { ok: false, reason: "partial-source" };
    if (!globalThis.game?.users?.get?.(senderUserId)) {
      return { ok: false, reason: "partial-source" };
    }
    if (!verifyBoardReservationSnapshot(lease, fresh).ok) {
      return { ok: false, reason: "partial-source" };
    }
    return { ok: true, snapshot: fresh };
  };

  const refreshPrivatePreflight = async snapshot => {
    if (!deskBindingDeclared() || !privateDestination) return { ok: true, snapshot };
    const fresh = await readFreshClipboardSnapshot(shared, layout);
    if (!fresh.ok) return { ok: false, reason: "partial-source" };
    return { ok: true, snapshot: fresh };
  };

  let preflightSnapshot = await readFreshClipboardSnapshot(shared, layout);
  if (!preflightSnapshot.ok) {
    return reply(message, "clipboardRejected", { operationId, reason: "partial-source" });
  }
  const preflightReceipt = receiptFromFlags(preflightSnapshot.flags ?? {}, key);
  let preflightPending = null;
  let preflightPlan = null;
  let destination = null;
  if (preflightReceipt) {
    if (preflightReceipt.userId !== senderUserId) {
      return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
    }
    if (preflightReceipt.type === "clipboardSourceRemoved") {
      if (!completedCutReceiptMatches(preflightReceipt, senderUserId, operationId,
        destinationOperationId, sourceHash, noteIds, freePinIds)) {
        return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
      }
      destination = await confirmDestination(preflightSnapshot);
      if (!destination.ok) {
        return reply(message, "clipboardRejected", {
          operationId, reason: "destination-unconfirmed"
        });
      }
      const refreshed = await refreshPrivatePreflight(preflightSnapshot);
      if (!refreshed.ok) {
        return reply(message, "clipboardRejected", {
          operationId, reason: refreshed.reason
        });
      }
      preflightSnapshot = refreshed.snapshot;
      const currentReceipt = receiptFromFlags(preflightSnapshot.flags ?? {}, key);
      if (!currentReceipt || currentReceipt.type !== "clipboardSourceRemoved"
          || !completedCutReceiptMatches(currentReceipt, senderUserId, operationId,
            destinationOperationId, sourceHash, noteIds, freePinIds)) {
        return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
      }
      const removedPages = await freshNotePages(shared, preflightSnapshot, noteIds);
      if (!removedPages.ok || !freshCutSourceRemoved(preflightSnapshot,
        removedPages.pages, senderUserId, operationId, noteIds, freePinIds)) {
        return reply(message, "clipboardRejected", {
          operationId, reason: "source-conflict"
        });
      }
      return { ...currentReceipt.result, requestId: message.requestId, replayed: true };
    }
  }
  if (!sharedWorldWritable(shared)) {
    notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
    return reply(message, "clipboardRejected", { operationId, reason: "incompatible" });
  }
  if (preflightReceipt) {
    if (!pendingCutReceiptMatches(preflightReceipt, senderUserId, destinationOperationId,
      sourceHash, noteIds, freePinIds)) {
      return reply(message, "clipboardRejected", { operationId, reason: "operation-conflict" });
    }
    preflightPending = preflightReceipt;
    preflightPlan = preflightReceipt.plan;
  } else {
    destination = await confirmDestination(preflightSnapshot);
    if (!destination.ok) {
      return reply(message, "clipboardRejected", {
        operationId, reason: "destination-unconfirmed"
      });
    }
    const refreshed = await refreshPrivatePreflight(preflightSnapshot);
    if (!refreshed.ok) {
      return reply(message, "clipboardRejected", { operationId, reason: refreshed.reason });
    }
    preflightSnapshot = refreshed.snapshot;
    const pagesResult = await freshNotePages(shared, preflightSnapshot, noteIds);
    if (!pagesResult.ok) {
      return reply(message, "clipboardRejected", { operationId, reason: "partial-source" });
    }
    const current = sharedSourceExpectation(
      pagesResult.pages, preflightSnapshot.system ?? {}, noteIds, freePinIds
    );
    if (!sameExpectation(current, expectation)) {
      return reply(message, "clipboardRejected", { operationId, reason: "stale-source" });
    }
    const plan = directCutPlanFromFresh(
      shared, preflightSnapshot.system ?? {}, pagesResult.pages, noteIds, freePinIds
    );
    if (!plan || !validCutPlan(plan)) {
      return reply(message, "clipboardRejected", { operationId, reason: "invalid-graph" });
    }
    const owners = [...new Set([...noteIds, ...plan.links.map(action => action.ownerId)])];
    if (sourceLockBlocked(owners)) {
      return reply(message, "clipboardRejected", { operationId, reason: "locked-source" });
    }
    preflightPlan = plan;
  }
  if (preflightPending) {
    destination = await confirmDestination(preflightSnapshot);
    if (!destination.ok) {
      return reply(message, "clipboardRejected", {
        operationId, reason: "destination-unconfirmed"
      });
    }
  }
  destination = destination ?? { ok: true, confirmed: true };

  const memberMap = new Map();
  const addMember = (kind, id) => {
    if (typeof id !== "string" || !id) return;
    const memberKey = `${kind}:${id}`;
    if (!memberMap.has(memberKey)) memberMap.set(memberKey, { kind, id });
  };
  for (const id of noteIds) addMember("cards", id);
  for (const id of freePinIds) addMember("pins", id);
  for (const action of preflightPlan.links) addMember("cards", action.ownerId);
  if (!privateDestination && destination.confirmed) {
    for (const id of destination.noteIds ?? []) addMember("cards", id);
    for (const id of destination.freePinIds ?? []) addMember("pins", id);
  }
  const members = [...memberMap.values()];

  const guarded = await runGuardedClipboardWrite({
    shared, layout, actorId: senderUserId, members, operation: operationId,
    validate: async ({ lease, initialSnapshot }) => {
      if (!globalThis.game?.users?.get?.(senderUserId)) {
        return { ok: false, reason: "partial-source" };
      }
      // A private destination confirmation yields to a private read; do not reuse an earlier
      // shared acquisition snapshot across that read.
      let snapshot = !privateDestination && initialSnapshot
        ? initialSnapshot : await readFreshClipboardSnapshot(shared, layout);
      if (!snapshot.ok) return { ok: false, reason: "partial-source" };
      if (!globalThis.game?.users?.get?.(senderUserId)) {
        return { ok: false, reason: "partial-source" };
      }
      if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
        return { ok: false, reason: "partial-source" };
      }
      const confirmed = await confirmDestination(snapshot);
      if (!confirmed.ok) return { ok: false, reason: confirmed.reason };
      const refreshed = await refreshAfterSlowConfirm(snapshot, lease);
      if (!refreshed.ok) return { ok: false, reason: refreshed.reason };
      snapshot = refreshed.snapshot;
      if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
        return { ok: false, reason: "partial-source" };
      }
      const freshReceipt = receiptFromFlags(snapshot.flags ?? {}, key);
      if (freshReceipt) {
        if (freshReceipt.userId !== senderUserId) {
          return { ok: false, reason: "operation-conflict" };
        }
        if (freshReceipt.type === "clipboardSourceRemoved") {
          if (!completedCutReceiptMatches(freshReceipt, senderUserId, operationId,
            destinationOperationId, sourceHash, noteIds, freePinIds)) {
            return { ok: false, reason: "operation-conflict" };
          }
          const removedPages = await freshNotePages(shared,
            snapshot, cutScanNoteIds(noteIds, preflightPlan));
          if (!removedPages.ok || !freshCutSourceRemoved(snapshot,
            removedPages.pages, senderUserId, operationId, noteIds, freePinIds)) {
            return { ok: false, reason: "source-conflict" };
          }
          return { ok: true, noOp: true,
            result: { ...freshReceipt.result, replayed: true } };
        }
        if (!pendingCutReceiptMatches(freshReceipt, senderUserId, destinationOperationId,
          sourceHash, noteIds, freePinIds)) {
          return { ok: false, reason: "operation-conflict" };
        }
        if (preflightPending && !sameCutValue(freshReceipt.plan, preflightPending.plan)) {
          return { ok: false, reason: "operation-conflict" };
        }
        return {
          ok: true,
          plan: { plan: freshReceipt.plan, existingReceipt: freshReceipt,
            destination: confirmed }
        };
      }
      if (preflightPending) {
        return { ok: false, reason: "operation-conflict" };
      }
      const pagesResult = await freshNotePages(shared,
        snapshot, cutScanNoteIds(noteIds, preflightPlan));
      if (!pagesResult.ok) return { ok: false, reason: "stale-source" };
      const current = sharedSourceExpectation(
        pagesResult.pages, snapshot.system ?? {}, noteIds, freePinIds
      );
      if (!sameExpectation(current, expectation)) {
        return { ok: false, reason: "stale-source" };
      }
      const freshPlan = directCutPlanFromFresh(
        shared, snapshot.system ?? {}, pagesResult.pages, noteIds, freePinIds
      );
      if (!freshPlan || !validCutPlan(freshPlan)) {
        return { ok: false, reason: "invalid-graph" };
      }
      if (!sameCutValue(freshPlan, preflightPlan)) {
        return { ok: false, reason: "source-conflict" };
      }
      const owners = [
        ...new Set([...noteIds, ...freshPlan.links.map(action => action.ownerId)])
      ];
      if (sourceLockBlocked(owners)) return { ok: false, reason: "locked-source" };
      if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
        return { ok: false, reason: "partial-source" };
      }
      return {
        ok: true,
        plan: { plan: freshPlan, existingReceipt: null, destination: confirmed }
      };
    },
    apply: async ({ lease, plan: guardedPlan }) => {
      let activePlan = guardedPlan.plan;
      let pendingReceipt = guardedPlan.existingReceipt;

      const readFreshPhase = async () => {
        if (!globalThis.game?.users?.get?.(senderUserId)) {
          return { ok: false, reason: "partial-source" };
        }
        let snapshot = await readFreshClipboardSnapshot(shared, layout);
        if (!snapshot.ok) return { ok: false, reason: "partial-source" };
        if (!globalThis.game?.users?.get?.(senderUserId)) {
          return { ok: false, reason: "partial-source" };
        }
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        const confirmed = await confirmDestination(snapshot);
        if (!confirmed.ok) return { ok: false, reason: confirmed.reason };
        const refreshed = await refreshAfterSlowConfirm(snapshot, lease);
        if (!refreshed.ok) return { ok: false, reason: refreshed.reason };
        snapshot = refreshed.snapshot;
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        return {
          ok: true, snapshot, system: snapshot.system ?? {}, flags: snapshot.flags ?? {},
          destination: confirmed
        };
      };

      const readValidatedPhase = async ({ completed = false } = {}) => {
        const phase = await readFreshPhase();
        if (!phase.ok) return phase;
        const pagesResult = await freshNotePages(shared,
          phase.snapshot, cutScanNoteIds(noteIds, activePlan));
        if (!pagesResult.ok) {
          return { ok: false, reason: "partial-source" };
        }
        const receiptNow = receiptFromFlags(phase.flags, key);
        if (!receiptNow
            || !pendingCutReceiptMatches(receiptNow, senderUserId, destinationOperationId,
              sourceHash, noteIds, freePinIds)) {
          return { ok: false, reason: "operation-conflict" };
        }
        if (!sameCutValue(receiptNow.plan, activePlan)) {
          return { ok: false, reason: "source-conflict" };
        }
        pendingReceipt = receiptNow;
        const failure = validatePartialCutState({
          pages: pagesResult.pages, layoutSystem: phase.system, expectation,
          noteIds, freePinIds, plan: activePlan, receipt: receiptNow,
          senderUserId, undoId, completed
        });
        if (failure) return { ok: false, reason: failure };
        const owners = [
          ...new Set([...noteIds, ...activePlan.links.map(action => action.ownerId)])
        ];
        if (sourceLockBlocked(owners)) return { ok: false, reason: "locked-source" };
        if (!verifyBoardReservationSnapshot(lease, phase.snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        return { ...phase, pages: pagesResult.pages, receipt: receiptNow };
      };

      // Recheck the initial fresh state before persisting the pending intent receipt.
      let phase = await readFreshPhase();
      if (!phase.ok) return { ok: false, reason: phase.reason };
      const receiptAtStart = receiptFromFlags(phase.flags, key);
      if (receiptAtStart) {
        if (!pendingCutReceiptMatches(receiptAtStart, senderUserId, destinationOperationId,
          sourceHash, noteIds, freePinIds)) {
          return { ok: false, reason: "operation-conflict" };
        }
        if (!sameCutValue(receiptAtStart.plan, activePlan)) {
          return { ok: false, reason: "source-conflict" };
        }
        pendingReceipt = receiptAtStart;
      } else if (pendingReceipt) {
        return { ok: false, reason: "operation-conflict" };
      } else {
        const pagesResult = await freshNotePages(shared,
          phase.snapshot, cutScanNoteIds(noteIds, activePlan));
        if (!pagesResult.ok) return { ok: false, reason: "partial-source" };
        const current = sharedSourceExpectation(
          pagesResult.pages, phase.system, noteIds, freePinIds
        );
        if (!sameExpectation(current, expectation)) {
          return { ok: false, reason: "stale-source" };
        }
        const freshPlan = directCutPlanFromFresh(
          shared, phase.system, pagesResult.pages, noteIds, freePinIds
        );
        if (!freshPlan || !sameCutValue(freshPlan, activePlan)) {
          return { ok: false, reason: "source-conflict" };
        }
        const owners = [
          ...new Set([...noteIds, ...freshPlan.links.map(action => action.ownerId)])
        ];
        if (sourceLockBlocked(owners)) return { ok: false, reason: "locked-source" };
        if (!verifyBoardReservationSnapshot(lease, phase.snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        const pendingRecord = {
          type: "clipboardSourcePending", userId: senderUserId,
          destinationOperationId, sourceHash,
          noteIds: noteIds.slice(), freePinIds: freePinIds.slice(),
          plan: activePlan, at: Date.now()
        };
        const pendingChanges = directReceiptChanges(
          phase.flags, senderUserId, operationId, pendingRecord
        );
        const marked = await writeClipboardReceipt(layout, pendingChanges);
        if (!marked) {
          const after = await readFreshClipboardSnapshot(shared, layout).catch(() => null);
          const landed = after?.ok ? receiptFromFlags(after.flags, key) : null;
          if (!landed || !pendingCutReceiptMatches(landed, senderUserId,
            destinationOperationId, sourceHash, noteIds, freePinIds)
              || !sameCutValue(landed.plan, activePlan)) {
            return { ok: false, reason: "receipt-write-failed" };
          }
        }
        pendingReceipt = pendingRecord;
      }
      if (!pendingReceipt) return { ok: false, reason: "operation-conflict" };

      // Phase 1: narrow link cleanup on affected note pages, then recheck before layout changes.
      if (activePlan.links.length) {
        const linkState = await readValidatedPhase();
        if (!linkState.ok) return { ok: false, reason: linkState.reason };
        const pendingByOwner = new Map();
        for (const action of activePlan.links) {
          const owner = linkState.pages.get(action.ownerId);
          if (!owner) return { ok: false, reason: "source-conflict" };
          const current = readLinks(owner).find(link => link.id === action.id) ?? null;
          let alreadyDone;
          if (action.after === null) alreadyDone = current === null;
          else alreadyDone = sameCutValue(current, action.after);
          if (alreadyDone) continue;
          if (!sameCutValue(current, action.before)) {
            return { ok: false, reason: "source-conflict" };
          }
          const actions = pendingByOwner.get(action.ownerId) ?? [];
          actions.push(action);
          pendingByOwner.set(action.ownerId, actions);
        }
        if (pendingByOwner.size) {
          if (boardGeometryNow() >= lease.expires) {
            return { ok: false, reason: "partial-source" };
          }
          const linkAt = Date.now();
          for (const [ownerId] of pendingByOwner) {
            if (boardGeometryNow() >= lease.expires) {
              return { ok: false, reason: "partial-source" };
            }
            // Earlier owner writes in this loop are await points. Re-read the full guarded
            // state before each owner so a peer link edit between validation and cleanup is
            // refused instead of being overwritten by a stale migration or route patch.
            const currentLinkState = await readValidatedPhase();
            if (!currentLinkState.ok) {
              return { ok: false, reason: currentLinkState.reason };
            }
            const ownerSnapshot = currentLinkState.pages.get(ownerId);
            if (!ownerSnapshot) return { ok: false, reason: "source-conflict" };
            const actions = [];
            for (const action of activePlan.links) {
              if (action.ownerId !== ownerId) continue;
              const current = readLinks(ownerSnapshot).find(link => link.id === action.id) ?? null;
              const alreadyDone = action.after === null
                ? current === null : sameCutValue(current, action.after);
              if (alreadyDone) continue;
              if (!sameCutValue(current, action.before)) {
                return { ok: false, reason: "source-conflict" };
              }
              actions.push(action);
            }
            if (!actions.length) continue;
            if (!unlockedOrReject(ownerId, senderUserId)
                || (isDirectWriteMode() && directEditBlocked(ownerId))) {
              return { ok: false, reason: "locked-source" };
            }
            const changes = planCutLinkChanges(
              ownerSnapshot, actions, senderUserId, linkAt
            );
            if (!changes) return { ok: false, reason: "source-conflict" };
            const liveOwner = shared?.pages?.get?.(ownerId) ?? null;
            if (!liveOwner || typeof liveOwner.update !== "function") {
              return { ok: false, reason: "missing-source" };
            }
            let writeError = null;
            let writeResult = null;
            try {
              writeResult = await liveOwner.update(changes);
            } catch (error) {
              writeError = error;
            }
            if (writeError || writeResult === null || writeResult === false) {
              return { ok: false, reason: "partial-source" };
            }
          }
        }
      }

      // Phase 2: layout pin/pinLink cleanup, with one fresh recheck before note deletion.
      let phaseAfterPins = null;
      if (activePlan.pinLinks.length || activePlan.pins.length) {
        const pinState = await readValidatedPhase();
        if (!pinState.ok) return { ok: false, reason: pinState.reason };
        const changes = {};
        for (const action of activePlan.pinLinks) {
          const current = pinState.system.pinLinks?.[action.id];
          if (current === undefined) continue;
          if (!sameCutValue(current, action.before)) {
            return { ok: false, reason: "source-conflict" };
          }
          changes[`system.pinLinks.-=${action.id}`] = null;
        }
        for (const action of activePlan.pins) {
          const current = pinState.system.pins?.[action.id];
          if (current === undefined) continue;
          if (!sameCutValue(current, action.before)) {
            return { ok: false, reason: "source-conflict" };
          }
          changes[`system.pins.-=${action.id}`] = null;
        }
        if (Object.keys(changes).length) {
          if (boardGeometryNow() >= lease.expires) {
            return { ok: false, reason: "partial-source" };
          }
          let writeError = null;
          let writeResult = null;
          try {
            writeResult = await layout.update(changes);
          } catch (error) {
            writeError = error;
          }
          if (writeError || writeResult === null || writeResult === false) {
            return { ok: false, reason: "partial-source" };
          }
        }
        phaseAfterPins = await readValidatedPhase();
        if (!phaseAfterPins.ok) return { ok: false, reason: phaseAfterPins.reason };
        for (const action of activePlan.pinLinks) {
          if (phaseAfterPins.system.pinLinks?.[action.id] !== undefined) {
            return { ok: false, reason: "partial-source" };
          }
        }
        for (const action of activePlan.pins) {
          if (phaseAfterPins.system.pins?.[action.id] !== undefined) {
            return { ok: false, reason: "partial-source" };
          }
        }
      }

      const validateCutDeletionPhase = async ({
        phase: deletionPhase, snapshot: initialSnapshot, freshSystem, freshFlags
      }) => {
        if (!globalThis.game?.users?.get?.(senderUserId)) {
          return { ok: false, reason: "partial-source" };
        }
        let snapshot = initialSnapshot;
        const confirmed = await confirmDestination(snapshot);
        if (!confirmed.ok) return { ok: false, reason: confirmed.reason };
        if (!globalThis.game?.users?.get?.(senderUserId)) {
          return { ok: false, reason: "partial-source" };
        }
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        const refreshed = await refreshAfterSlowConfirm(snapshot, lease);
        if (!refreshed.ok) return { ok: false, reason: refreshed.reason };
        snapshot = refreshed.snapshot;
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        const pagesResult = await freshNotePages(shared,
          snapshot, cutScanNoteIds(noteIds, activePlan));
        if (!pagesResult.ok) return { ok: false, reason: "partial-source" };
        const receiptNow = receiptFromFlags(snapshot.flags ?? freshFlags, key);
        if (!receiptNow
            || !pendingCutReceiptMatches(receiptNow, senderUserId, destinationOperationId,
              sourceHash, noteIds, freePinIds)) {
          return { ok: false, reason: "operation-conflict" };
        }
        if (!sameCutValue(receiptNow.plan, activePlan)) {
          return { ok: false, reason: "source-conflict" };
        }
        const failure = validatePartialCutState({
          pages: pagesResult.pages, layoutSystem: snapshot.system ?? freshSystem, expectation,
          noteIds, freePinIds, plan: activePlan, receipt: receiptNow,
          senderUserId, undoId, completed: false
        });
        if (failure) return { ok: false, reason: failure };
        const owners = [
          ...new Set([...noteIds, ...activePlan.links.map(action => action.ownerId)])
        ];
        if (sourceLockBlocked(owners)) return { ok: false, reason: "locked-source" };
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) {
          return { ok: false, reason: "partial-source" };
        }
        pendingReceipt = receiptNow;
        if (deletionPhase === "cards") {
          // Every selected note must still carry this Cut's own marker before card removal.
          for (const id of noteIds) {
            const page = pagesResult.pages.get(id);
            const marker = page?.system?.deleted;
            if (!marker || marker.by !== senderUserId || marker.undoId !== undoId) {
              return { ok: false, reason: "source-conflict" };
            }
          }
        }
        return { ok: true };
      };

      const recordProgress = async markerIds => {
        const snapshot = await readFreshClipboardSnapshot(shared, layout);
        if (!snapshot.ok) return false;
        if (!verifyBoardReservationSnapshot(lease, snapshot).ok) return false;
        const current = receiptFromFlags(snapshot.flags ?? {}, key);
        if (!current || !pendingCutReceiptMatches(current, senderUserId,
          destinationOperationId, sourceHash, noteIds, freePinIds)
            || !sameCutValue(current.plan, activePlan)) return false;
        const merged = [...new Set([
          ...(Array.isArray(current.markerNoteIds) ? current.markerNoteIds : []),
          ...(Array.isArray(markerIds) ? markerIds : [])
        ])].sort();
        if (sameCutValue(merged, Array.isArray(current.markerNoteIds)
          ? current.markerNoteIds : [])) {
          pendingReceipt = current;
          return true;
        }
        const next = { ...current, markerNoteIds: merged };
        const changes = directReceiptChanges(
          snapshot.flags ?? {}, senderUserId, operationId, next
        );
        if (!changes) return false;
        let saved = false;
        try {
          const written = await layout.update(changes);
          saved = written !== null && written !== false;
        } catch {
          saved = false;
        }
        if (!saved) {
          const after = await readFreshClipboardSnapshot(shared, layout).catch(() => null);
          const record = after?.ok ? receiptFromFlags(after.flags, key) : null;
          saved = !!record && record.type === "clipboardSourcePending"
            && sameCutValue(record.markerNoteIds ?? [], merged)
            && sameCutValue(record.plan, activePlan);
        }
        if (saved) pendingReceipt = next;
        return saved;
      };

      if (noteIds.length) {
        const deleted = await deleteCutSourceNotes(shared, {
          layout, lease, noteIds, senderUserId, undoId,
          validatePhase: validateCutDeletionPhase,
          recordProgress
        });
        if (!deleted.ok) return { ok: false, reason: deleted.reason };
      }

      // Final phase: fresh complete source/graph proof before recording the completed receipt.
      const finalState = await readValidatedPhase({ completed: true });
      if (!finalState.ok) return { ok: false, reason: finalState.reason };
      if (boardGeometryNow() >= lease.expires) {
        return { ok: false, reason: "partial-source" };
      }
      const result = {
        type: "clipboardSourceRemoved", operationId, forUserId: senderUserId,
        noteIds: noteIds.slice(), freePinIds: freePinIds.slice(),
        count: noteIds.length + freePinIds.length,
        sourceHash: stableHash({ noteIds, freePinIds })
      };
      const finalRecord = {
        type: "clipboardSourceRemoved", userId: senderUserId,
        destinationOperationId, sourceHash, at: Date.now(), result
      };
      const finalChanges = directReceiptChanges(
        finalState.flags, senderUserId, operationId, finalRecord
      ) ?? { [`flags.${MODULE_ID}.${DURABLE_RECEIPTS}.${key}`]: finalRecord };
      finalChanges[lease.releasePath] = null;
      let finalError = null;
      let finalWritten = null;
      try {
        finalWritten = await layout.update(finalChanges);
        if (finalWritten === null || finalWritten === false) {
          finalError = new Error("clipboard cut receipt uncertain");
        }
      } catch (error) {
        finalError = error;
      }
      const afterFinal = await readFreshClipboardSnapshot(shared, layout).catch(() => null);
      const recorded = afterFinal?.ok ? receiptFromFlags(afterFinal.flags, key) : null;
      if (!recorded || !completedCutReceiptMatches(recorded, senderUserId, operationId,
        destinationOperationId, sourceHash, noteIds, freePinIds)
          || !sameCutValue(recorded.result, result)) {
        if (finalError) {
          console.error("Journalinator: clipboard cut receipt failed", finalError);
        }
        return { ok: false, reason: "receipt-write-failed" };
      }
      return {
        ok: true,
        claimReleased: afterFinal.ok
          ? !hasBoardReservation(afterFinal.flags, lease.key, lease.kind) : false,
        result: { ...result, ...(finalError ? { recovered: true } : {}) }
      };
    }
  });

  if (!guarded.ok) {
    const known = [
      "operation-conflict", "locked-source", "stale-source", "invalid-graph",
      "destination-unconfirmed", "source-conflict", "missing-source",
      "partial-source", "receipt-write-failed", "incompatible", "unsupportedDirect"
    ];
    const reason = known.includes(guarded.reason) ? guarded.reason : "partial-source";
    return reply(message, "clipboardRejected", { operationId, reason });
  }
  if (guarded.noOp) {
    const result = guarded.result ?? {};
    return { ...result, requestId: message.requestId };
  }
  const result = guarded.result ?? {};
  const payload = {
    type: "clipboardSourceRemoved", operationId, forUserId: senderUserId,
    noteIds: result.noteIds ?? noteIds.slice(),
    freePinIds: result.freePinIds ?? freePinIds.slice(),
    count: result.count ?? (noteIds.length + freePinIds.length),
    sourceHash: result.sourceHash ?? stableHash({ noteIds, freePinIds })
  };
  return {
    ...payload, requestId: message.requestId,
    ...(result.recovered === true ? { recovered: true } : {})
  };
}

async function directClipboardStatus(shared, message, senderUserId) {
  const operationId = safeOperationId(message.operationId);
  const key = durableKey(senderUserId, operationId);
  const layout = layoutPage(shared);
  if (!key || !layout) {
    return reply(message, "clipboardStatusResult", {
      operationId, found: false, status: "unknown", result: null
    });
  }
  const fresh = await readFreshClipboardSnapshot(shared, layout);
  if (!fresh.ok) {
    return reply(message, "clipboardStatusResult", {
      operationId, found: false, status: "unknown", result: null
    });
  }
  const durable = receiptFromFlags(fresh.flags, key);
  const freshSystem = fresh.system ?? {};
  if (durable?.result && durable.type === "clipboardSourceRemoved") {
    const result = durable.result;
    const noteIds = Array.isArray(result.noteIds) ? result.noteIds : [];
    const freePinIds = Array.isArray(result.freePinIds) ? result.freePinIds : [];
    const pagesResult = await freshNotePages(shared, fresh, noteIds);
    let destinationStillValid = true;
    const destinationReceipt = durable.destinationOperationId
      ? receiptFromFlags(fresh.flags,
        durableKey(senderUserId, durable.destinationOperationId)) : null;
    if (destinationReceipt) {
      if (destinationReceipt.verified !== true) {
        destinationStillValid = false;
      } else {
        const complete = await completeFreshPasteDestination(
          shared, destinationReceipt, freshSystem, fresh
        );
        destinationStillValid = complete.ok && complete.complete;
      }
    }
    if (destinationStillValid && pagesResult.ok && freshCutSourceRemoved(
      fresh, pagesResult.pages, senderUserId, operationId, noteIds, freePinIds
    )) {
      return reply(message, "clipboardStatusResult", {
        operationId, found: true, status: "applied", result: deepClone(result)
      });
    }
    return reply(message, "clipboardStatusResult", {
      operationId, found: false, status: "unknown", result: null
    });
  }
  if (durable?.result && durable.type !== "clipboardPasteApplied"
      && durable.type !== "clipboardMoveApplied") {
    return reply(message, "clipboardStatusResult", {
      operationId, found: true, status: "applied", result: deepClone(durable.result)
    });
  }
  if (durable?.type === "clipboardMoveApplied" && moveReceiptMatches(durable, freshSystem)) {
    return reply(message, "clipboardStatusResult", {
      operationId, found: true, status: "applied", result: deepClone(durable.result)
    });
  }
  if (durable?.type === "clipboardPasteApplied" && durable.verified === true) {
    const complete = await completeFreshPasteDestination(shared, durable, freshSystem, fresh);
    if (complete.ok && complete.complete) {
      return reply(message, "clipboardStatusResult", {
        operationId, found: true, status: "applied", result: deepClone(durable.result)
      });
    }
  }
  if (durable?.type === "clipboardPasteApplied" || durable?.type === "clipboardPastePending"
      || partialDestination(shared, senderUserId, operationId)) {
    return reply(message, "clipboardStatusResult", {
      operationId, found: false, status: "partial-destination", result: null
    });
  }
  // Direct status never trusts an in-memory receipt without a fresh durable record.
  return reply(message, "clipboardStatusResult", {
    operationId, found: false, status: "unknown", result: null
  });
}

/** Reconcile an uncertain mutation without re-running it. */
export function handleClipboardStatus(_shared, message, senderUserId) {
  if (isDirectWriteMode()) return directClipboardStatus(_shared, message, senderUserId);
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
