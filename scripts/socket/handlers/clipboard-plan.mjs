/**
 * Pure graph-clipboard planning and validation helpers.
 *
 * Owns paste hashing/id allocation, expectation/field validation, move motion and
 * receipt checks, and Cut graph plan/state validation. These functions never write
 * documents, lock, allocate durable receipts or change transaction ordering; the
 * clipboard handlers keep all reads, guards and writes.
 */
import { endpointPinRef, routePinRef } from "../../board/pin-merge.mjs";
import { applyFoundryChanges, readLinks } from "../../board/link-store.mjs";
import { planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import { validAnchorId } from "../../anchors.mjs";
import { sharedSourceExpectation, stableHash } from "../../clipboard-model.mjs";
import { DOCUMENT_ID_RE, MODULE_ID, deepClone, isObject } from "../core.mjs";
import { planLayoutMotion } from "../../visual-boards.mjs";

export function pastePageValue(system) {
  return {
    body: system?.body, layout: system?.layout, skin: system?.skin,
    template: system?.template, creationTypeId: system?.creationTypeId ?? "",
    attachment: system?.attachment, links: system?.links,
    appearance: system?.appearance ?? null, authorId: system?.authorId,
    revision: system?.revision, deleted: system?.deleted ?? null
  };
}

export function pastePlanHashes(imported, base) {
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

export function plannedIdAllocator(seed) {
  let sequence = 0;
  return taken => {
    const value = `${seed}:${sequence++}`;
    const id = `${stableHash(`a:${value}`)}${stableHash(`b:${value}`)}`;
    if (taken.has(id)) throw new Error("clipboard destination id conflict");
    taken.add(id);
    return id;
  };
}

export function normalizedIds(value, limit) {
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

export function normalizedPinIds(value) {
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

export function expectationFields(expectation) {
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

export function endpointRemoved(link, ownerId, removedRefs) {
  return removedRefs.size > 0
    && (removedRefs.has(endpointPinRef(link, ownerId, "source"))
      || removedRefs.has(endpointPinRef(link, link.targetId, "target")));
}

export function cutScanNoteIds(noteIds, plan) {
  const ids = new Set(Array.isArray(noteIds) ? noteIds : []);
  for (const action of Array.isArray(plan?.links) ? plan.links : []) {
    if (typeof action?.ownerId === "string" && action.ownerId) ids.add(action.ownerId);
  }
  return [...ids];
}

export function buildMoveMotions(system, noteIds, freePinIds, dx, dy) {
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

export function movePlanBoardIds(motions, plan) {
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

export function moveReceiptMatches(receipt, system) {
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

export const sameCutValue = (a, b) => {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
};

export function validCutPlan(plan) {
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

export function expectedCutLinkAfter(link, ownerId, removedRefs, deletedIds) {
  if (endpointRemoved(link, ownerId, removedRefs)) return null;
  const routes = link.routeAnchors;
  if (!Array.isArray(routes)) return link;
  const kept = routes.filter(entry => !removedRefs.has(routePinRef(entry))
    && !deletedIds.has(entry?.noteId));
  return kept.length === routes.length ? link : { ...link, routeAnchors: kept };
}

/** Build the Cut graph plan only from one detached fresh shared snapshot. */
export function directCutPlanFromFresh(shared, layoutSystem, pagesById, noteIds, freePinIds) {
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

export function pendingCutReceiptMatches(receipt, senderUserId, destinationOperationId,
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

export function completedCutReceiptMatches(receipt, senderUserId, operationId,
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

export function trashedNoteExpectation(page, deleted, layoutSystem) {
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

export function selectedNoteLinksMatchCaptured(page, captured, actions) {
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

export function validatePartialCutState({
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

export function freshCutSourceRemoved(snapshot, pages, senderUserId, operationId, noteIds, freePinIds) {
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

export function planCutLinkChanges(ownerSnapshot, actions, senderUserId, at) {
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
