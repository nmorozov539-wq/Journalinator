import {
  MAIN_ANCHOR_ID, anchorSide, canonicalizeMainAnchors, collectAnchorRefs, mergeNearbyMinorAnchors,
  minorOnEdge, promoteLegacyLinkAnchors, pruneAnchorRegistry,
  validAnchorId
} from "../../anchors.mjs";
import { boardPinRef, normalizePinLink, pinRef, resolvePin, validPinPosition } from "../../board-pins.mjs";
import {
  applyEndpointFallback, cardAnchor, endpointWorld, freshAnchorId as allocateAnchorId
} from "../../board/link-endpoints.mjs";
import { MAX_CARD_ANCHORS, resolveAttachment } from "../../presentation.mjs";
import { endpointPinRef, planPinMerge, readBoardPin, removePinWaypoints, retargetLinkPin, routePinRef } from "../../board/pin-merge.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import {
  isTombstoned, linkResolveTombstoneChanges, readLinks
} from "../../board/link-store.mjs";
import { planAddLink, planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import { linkProjections } from "../../board/link-anchors.mjs";
import { assertUnlocked } from "../../edit-session.mjs";
import {
  DOCUMENT_ID_RE, MODULE_ID, addMainAnchor, allSharedNoteList,
  cardBox, deepClone,
  fireThreadCreated, isLiveSharedNotePage, layoutPage, pinRefNoteIds,
  pinsEnabled, reportGraphFailure,
  unlockedOrReject
} from "../core.mjs";
import { acknowledgeWriteApplied, notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";
import { placeNewMember, resolvePlacement } from "../../visual-boards.mjs";
import { allocatePathIds, planPinPath } from "../../board/pin-path.mjs";

/**
 * In-memory, per-active-GM undo register for pin merges.
 *
 * Phase 5 limitation: undo is active-GM state only, in-memory, capped at PIN_UNDO_LIMIT and lost
 * on failover/reload. Each entry stores post-operation fingerprints; an undo whose affected
 * links/attachments/anchors changed afterwards is refused (JN.Pin.UndoStale) instead of
 * clobbering newer edits.
 */
const PIN_UNDO_LIMIT = 20;

/**
 * Note links are stored one document per note. Every pin-driven link change is written with the
 * keyed plans in `link-write.mjs`; the first write on a legacy page migrates it in the same
 * update (all legacy ids copied, version set last). The legacy `system.links` array is never
 * rewritten by this module, even for a version-0 page.
 */
const pinUndoEntries = new Map();

function freshAnchorId(anchors) {
  return allocateAnchorId(anchors, () => foundry.utils.randomID());
}

/** A path-safe, unused random id for a pin or pin link. */
function freshRandomId(map) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = foundry.utils.randomID();
    if (validAnchorId(id) && !Object.hasOwn(map ?? {}, id)) return id;
  }
  return null;
}

/** Reads one dotted `system.*` path without mutating the document. */
function documentPathState(system, path) {
  const parts = String(path).split(".");
  if (parts[0] !== "system") return { present: false };
  parts.shift();
  const last = parts.pop();
  let node = system;
  for (const part of parts) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) {
      return { present: false };
    }
    node = node[part];
  }
  if (!node || typeof node !== "object") return { present: false };
  const deleteMarker = last.startsWith("-=");
  const key = deleteMarker ? last.slice(2) : last;
  return {
    deleteMarker,
    key,
    present: Object.hasOwn(node, key),
    value: node[key]
  };
}

/**
 * Per-key inverse of a change object. The caller passes the document state *before* its write.
 * This replaces broad graph snapshots: only paths this transaction actually named are restored.
 */
function invertChanges(document, changes) {
  const system = document?.system ?? {};
  const inverse = {};
  for (const path of Object.keys(changes ?? {})) {
    const state = documentPathState(system, path);
    const parts = path.split(".");
    const last = parts[parts.length - 1];
    const prefix = parts.slice(0, -1).join(".");
    const key = last.startsWith("-=") ? last.slice(2) : last;
    if (!prefix) continue;
    if (last.startsWith("-=")) {
      if (state.present) inverse[`${prefix}.${key}`] = deepClone(state.value);
    } else if (state.present) {
      inverse[path] = deepClone(state.value);
    } else {
      inverse[`${prefix}.-=${key}`] = null;
    }
  }
  return inverse;
}

/**
 * Dotted changes that turn one card anchor registry into another. Every changed/added anchor is a
 * single `system.cards.<noteId>.anchors.<anchorId>` key; removed anchors use the deletion marker.
 * The whole registry is never assigned.
 */
function registryChanges(noteId, before, after) {
  const current = before && typeof before === "object" ? before : {};
  const next = after && typeof after === "object" ? after : {};
  const changes = {};
  for (const id of Object.keys(current)) {
    if (!validAnchorId(id) || Object.hasOwn(next, id)) continue;
    changes[`system.cards.${noteId}.anchors.-=${id}`] = null;
  }
  for (const [id, anchor] of Object.entries(next)) {
    if (!validAnchorId(id)) continue;
    if (!Object.hasOwn(current, id)
        || JSON.stringify(current[id]) !== JSON.stringify(anchor)) {
      changes[`system.cards.${noteId}.anchors.${id}`] = deepClone(anchor);
    }
  }
  return changes;
}

/** Changed/removed fields of one object, suitable for dotted per-field writes. */
function fieldChanges(before, after) {
  const previous = before && typeof before === "object" ? before : {};
  const next = after && typeof after === "object" ? after : {};
  const fields = {};
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (!Object.hasOwn(next, key)) {
      if (Object.hasOwn(previous, key)) fields[key] = undefined;
      continue;
    }
    if (!Object.hasOwn(previous, key)
        || JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
      fields[key] = next[key];
    }
  }
  return fields;
}

/**
 * Plan a change from the page's current links to `afterLinks`.
 *
 * Every affected link id becomes one add/patch/delete plan; a version-0 page is migrated to keyed
 * storage in the same change object. Restoring an id that is tombstoned clears the tombstone in
 * the same change object so an undo is not permanently blocked by a delete-wins tombstone.
 */
export function planLinkArrayChanges(page, afterLinks, options = {}) {
  if (!page) return { ok: false, reason: "missing-page" };
  const before = Array.isArray(options.before) ? options.before : readLinks(page);
  const afterById = new Map();
  for (const link of afterLinks) {
    if (!link || typeof link !== "object" || !Object.hasOwn(link, "id")) {
      return { ok: false, reason: "invalid-link" };
    }
    afterById.set(link.id, link);
  }
  const beforeById = new Map(before.map(link => [link.id, link]));
  const changes = {};
  for (const id of beforeById.keys()) {
    if (afterById.has(id)) continue;
    const plan = planDeleteLink(page, id, {
      at: options.at ?? Date.now(),
      by: options.by ?? "",
      reason: options.reason ?? "pin-operation"
    }, {
      at: options.at ?? Date.now(),
      by: options.by ?? ""
    });
    if (!plan.ok) return { ok: false, reason: plan.reason };
    Object.assign(changes, plan.changes);
  }
  for (const [id, link] of afterById) {
    const previous = beforeById.get(id);
    if (!previous) {
      let projection = page;
      const clear = {};
      if (isTombstoned(page, id)) {
        Object.assign(clear, linkResolveTombstoneChanges(id) ?? {});
        const tombstones = { ...(page.system?.linkTombstones ?? {}) };
        delete tombstones[id];
        projection = { ...page, system: { ...page.system, linkTombstones: tombstones } };
      }
      const plan = planAddLink(projection, link, {
        at: options.at ?? Date.now(),
        by: options.by ?? ""
      });
      if (!plan.ok) return { ok: false, reason: plan.reason };
      Object.assign(changes, clear, plan.changes);
      continue;
    }
    const fields = fieldChanges(previous, link);
    if (!Object.keys(fields).length) continue;
    const plan = planPatchLink(page, id, fields, {
      at: options.at ?? Date.now(),
      by: options.by ?? ""
    });
    if (!plan.ok) return { ok: false, reason: plan.reason };
    Object.assign(changes, plan.changes);
  }
  return { ok: true, keyed: true, changes, before, after: afterLinks };
}

/** One page change entry per document, merged in insertion order. */
function addPageChanges(entries, page, changes) {
  if (!page || !changes || !Object.keys(changes).length) return;
  entries.set(page.id ?? page._id, [page, { ...(entries.get(page.id ?? page._id)?.[1] ?? {}), ...changes }]);
}

/**
 * Apply page changes first, then one keyed layout update. This mirrors the relay write order the
 * pin handlers relied on and keeps a failed layout write from leaving a partial pin merge
 * graph. On failure only the paths this transaction named are restored; no graph snapshot is
 * captured or replayed.
 */
async function commitPinWrites({ label, layout = null, layoutChanges = null, entries = [] }) {
  const pageEntries = [...entries.values()].filter(([, changes]) => Object.keys(changes).length);
  const layoutPaths = layout && layoutChanges ? Object.keys(layoutChanges) : [];
  if (!pageEntries.length && !layoutPaths.length) return { ok: true };
  const applied = [];
  const ctor = globalThis.JournalEntryPage;
  if (pageEntries.length > 1 && ctor && typeof ctor.updateDocuments === "function") {
    try {
      await ctor.updateDocuments(pageEntries.map(([page, changes]) => ({
        _id: page.id,
        ...changes
      })), { parent: pageEntries[0][0]?.parent });
    } catch (err) {
      console.error(`Journalinator: ${label} failed`, err);
      return { ok: false, rolledBack: false };
    }
  } else {
    for (const [page, changes] of pageEntries) {
      const inverse = invertChanges(page, changes);
      try {
        await page.update(changes);
      } catch (err) {
        let rolledBack = true;
        for (const entry of [...applied].reverse()) {
          try {
            await entry.page.update(entry.inverse);
          } catch {
            rolledBack = false;
          }
        }
        console.error(`Journalinator: ${label} failed`, err);
        return { ok: false, rolledBack };
      }
      applied.push({ page, changes, inverse });
    }
  }
  if (!layoutPaths.length) return { ok: true };
  const inverseLayout = invertChanges(layout, layoutChanges);
  try {
    await layout.update(layoutChanges);
  } catch (err) {
    let rolledBack = true;
    for (const entry of [...applied].reverse()) {
      try {
        await entry.page.update(entry.inverse);
      } catch {
        rolledBack = false;
      }
    }
    if (Object.keys(inverseLayout).length) {
      try {
        await layout.update(inverseLayout);
      } catch {
        rolledBack = false;
      }
    }
    console.error(`Journalinator: ${label} failed`, err);
    return { ok: false, rolledBack };
  }
  return { ok: true };
}

function rememberPinUndo(undoId, entry) {
  pinUndoEntries.delete(undoId);
  pinUndoEntries.set(undoId, entry);
  while (pinUndoEntries.size > PIN_UNDO_LIMIT) {
    pinUndoEntries.delete(pinUndoEntries.keys().next().value);
  }
}

async function mergePins(shared, layout, boxes, live, action, senderUserId) {
  const { source, target, undoId } = action;
  if (!validAnchorId(undoId) || pinUndoEntries.has(undoId)
      || !resolvePin(source, layout.system, boxes) || !resolvePin(target, layout.system, boxes)) return;
  const notes = new Map(allSharedNoteList(shared).map(page => [page.id, readLinks(page)]));
  const plan = planPinMerge({ layout: layout.system, live, notes, source, target });
  if (!plan || !unlockedOrReject(plan.owners, senderUserId)) return;
  const { from, links, pinLinks } = plan;
  const layoutChanges = {};
  const pageEntries = new Map();
  const before = {
    source: deepClone(from.value),
    links: new Map([...links].map(([id, state]) => [id, deepClone(state.before)])),
    pinLinks: new Map([...pinLinks].map(([id, state]) => [id, deepClone(state.before)]))
  };
  if (from.pinId) layoutChanges[`system.pins.-=${from.pinId}`] = null;
  else layoutChanges[`system.cards.${from.noteId}.anchors.-=${from.anchorId}`] = null;
  for (const [id, state] of links) {
    const page = shared.pages.get(id);
    const planned = planLinkArrayChanges(page, state.after, {
      before: state.before,
      reason: "pin-merge",
      by: senderUserId
    });
    if (!planned.ok) return;
    addPageChanges(pageEntries, page, planned.changes);
  }
  for (const [id, state] of pinLinks) {
    if (!state.after) {
      layoutChanges[`system.pinLinks.-=${id}`] = null;
      continue;
    }
    for (const [field, value] of Object.entries(fieldChanges(state.before, state.after))) {
      if (value === undefined) layoutChanges[`system.pinLinks.${id}.-=${field}`] = null;
      else layoutChanges[`system.pinLinks.${id}.${field}`] = deepClone(value);
    }
  }
  const applied = await commitPinWrites({
    label: "pin merge", layout, layoutChanges, entries: pageEntries
  });
  if (!applied.ok) return reportGraphFailure(senderUserId, applied);
  rememberPinUndo(undoId, {
    kind: "merge", requesterId: senderUserId, from, owners: plan.owners, before,
    after: {
      links: new Map([...links].map(([id]) => [id, deepClone(readLinks(shared.pages.get(id)))])),
      pinLinks: new Map([...pinLinks].map(([id]) => [id, deepClone(layout.system.pinLinks?.[id] ?? null)]))
    }
  });
  acknowledgeWriteApplied(senderUserId, { kind: "pin", undoId });
}

async function undoPinMerge(shared, layout, entry, undoId, senderUserId) {
  if (!unlockedOrReject(entry.owners, senderUserId)) return;
  const { from, before, after } = entry;
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const stale = () => notifyUser(senderUserId, t("JN.Pin.UndoStale"));
  const sourceCard = from.pinId ? null : layout.system.cards?.[from.noteId];
  if ((from.noteId && !isLiveSharedNotePage(shared.pages.get(from.noteId)))
      || (from.pinId && layout.system.pins?.[from.pinId])
      || (!from.pinId && !sourceCard)
      || (!from.pinId && sourceCard?.anchors?.[from.anchorId])) return stale();
  for (const [id, links] of after.links) {
    if (!same(readLinks(shared.pages.get(id)), links)) return stale();
  }
  for (const [id, link] of after.pinLinks) {
    if (!same(layout.system.pinLinks?.[id] ?? null, link)) return stale();
  }
  const layoutChanges = {};
  const pageEntries = new Map();
  if (from.pinId) layoutChanges[`system.pins.${from.pinId}`] = deepClone(before.source);
  else layoutChanges[`system.cards.${from.noteId}.anchors.${from.anchorId}`] = deepClone(before.source);
  for (const [id, links] of before.links) {
    const page = shared.pages.get(id);
    const planned = planLinkArrayChanges(page, links, { reason: "pin-merge-undo", by: senderUserId });
    if (!planned.ok) return stale();
    addPageChanges(pageEntries, page, planned.changes);
  }
  for (const [id, link] of before.pinLinks) {
    layoutChanges[`system.pinLinks.${id}`] = deepClone(link);
  }
  const applied = await commitPinWrites({
    label: "pin merge undo", layout, layoutChanges, entries: pageEntries
  });
  if (applied.ok) pinUndoEntries.delete(undoId);
  else reportGraphFailure(senderUserId, applied);
}

export async function handleBoardPinAction(shared, message, senderUserId) {
      const action = message.action;
      if (!["add", "move", "connect", "delete", "updateLink", "deleteLink", "merge", "path"].includes(action?.type) || !pinsEnabled()) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      const cards = layout.system.cards ?? {};
      const pins = layout.system.pins ?? {};
      const pinLinks = layout.system.pinLinks ?? {};
      const live = new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage)
        .map(page => [page.id, page]));
      const boxes = new Map([...live].filter(([id]) => cards[id])
        .map(([id, page]) => [id, cardBox(page, cards[id])]));
      const current = { cards, pins, pinLinks };
      if (action.type === "merge") return mergePins(shared, layout, boxes, live, action, senderUserId);
      if (action.type === "path") {
        let appearance, pinAppearance;
        try {
          appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["link"] });
          pinAppearance = validatedCreationAppearance(action.pinAppearance, { allowedCategories: ["pin"] });
        } catch { return; }
        const specs = Array.isArray(action.pins) ? action.pins : [];
        const sourceRef = typeof action.sourceRef === "string" ? action.sourceRef : "";
        const targetRef = typeof action.targetRef === "string" ? action.targetRef : "";
        const linkCount = Math.max(0, (sourceRef ? 1 : 0) + specs.length + (targetRef ? 1 : 0) - 1);
        const ids = allocatePathIds(layout.system ?? {}, { pins: specs.length, links: linkCount });
        if (!ids) return;
        const plan = planPinPath({
          system: layout.system ?? {}, live, boxes, action,
          pinIds: ids.pinIds, linkIds: ids.linkIds,
          appearance, pinAppearance, authorId: senderUserId
        });
        if (!plan.ok) return;
        if (plan.lockNotes.length && !unlockedOrReject(plan.lockNotes, senderUserId)) return;
        const changes = {};
        for (const [id, pin] of Object.entries(plan.pins)) changes[`system.pins.${id}`] = deepClone(pin);
        for (const [id, link] of Object.entries(plan.pinLinks)) changes[`system.pinLinks.${id}`] = deepClone(link);
        if (!Object.keys(changes).length) return;
        await layout.update(changes);
        const allPins = { ...pins, ...plan.pins };
        for (const [id, link] of Object.entries(plan.pinLinks)) {
          const owner = ref => ref?.startsWith("n:") ? ref.slice(2).split(":")[0]
            : ref?.startsWith("p:") ? allPins[ref.slice(2)]?.noteId ?? "" : "";
          fireThreadCreated({
            noteId: owner(link.source), linkId: id, targetId: owner(link.target),
            authorId: senderUserId, kind: "pin-link", board: true
          });
        }
        return;
      }
      if (action.type === "add") {
        let appearance;
        try {
          appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["pin"] });
        } catch { return; }
        const noteId = action.noteId || "";
        if (noteId && !live.has(noteId)) return;
        if (!validPinPosition(noteId, action.x, action.y)
            || Object.keys(pins).length >= 2000) return;
        const boardId = noteId ? null
          : placeNewMember(layout.system.subBoards, action, "pins", action.boardId);
        if (!noteId && !boardId) return;
        if (noteId && !unlockedOrReject(noteId, senderUserId)) return;
        const pinId = freshRandomId(pins);
        if (!pinId) return;
        await layout.update({
          [`system.pins.${pinId}`]: { noteId, x: action.x, y: action.y,
            ...(boardId ? { boardId } : {}),
            isDefault: false, createdBy: senderUserId, ...(appearance ? { appearance } : {}) }
        });
        return;
      }
      if (action.type === "connect") {
        let appearance;
        try {
          appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["link"] });
        } catch { return; }
        if (typeof action.source !== "string" || typeof action.target !== "string"
            || action.source === action.target || Object.keys(pinLinks).length >= 4000
            || !readBoardPin(action.source, current, live) || !readBoardPin(action.target, current, live)
            || !resolvePin(action.source, current, boxes)
            || !resolvePin(action.target, current, boxes)) return;
        if (Object.values(pinLinks).some(link => link.source === action.source
            && link.target === action.target || link.source === action.target
            && link.target === action.source)) return;
        const sourceNotes = pinRefNoteIds(action.source, pins);
        const targetNotes = pinRefNoteIds(action.target, pins);
        if (!unlockedOrReject([...sourceNotes, ...targetNotes], senderUserId)) return;
        const linkId = freshRandomId(pinLinks);
        if (!linkId) return;
        // The sender's pen style is untrusted input like everything else: normalizePinLink keeps
        // only the whitelisted cosmetic fields and re-validates every value.
        await layout.update({
          [`system.pinLinks.${linkId}`]: {
            ...normalizePinLink({ source: action.source, target: action.target,
              createdBy: senderUserId }, action.style),
            ...(appearance ? { appearance } : {})
          }
        });
        fireThreadCreated({
          noteId: sourceNotes[0] ?? "",
          linkId,
          targetId: targetNotes[0] ?? "",
          authorId: senderUserId,
          kind: "pin-link",
          board: true
        });
        return;
      }
      if (action.type === "updateLink" || action.type === "deleteLink") {
        if (typeof action.linkId !== "string" || !validAnchorId(action.linkId)
            || !pinLinks[action.linkId]) return;
        const pinLink = pinLinks[action.linkId];
        if (!unlockedOrReject([
          ...pinRefNoteIds(pinLink.source, pins), ...pinRefNoteIds(pinLink.target, pins)
        ], senderUserId)) return;
        if (action.type === "deleteLink") {
          // Foundry merges object updates; leaving the key out of a new pinLinks object would
          // keep the old entry. Delete it explicitly, with the id validated for a dotted path.
          await layout.update({ [`system.pinLinks.-=${action.linkId}`]: null });
          return;
        }
        const next = normalizePinLink(pinLinks[action.linkId], action.fields);
        const fields = fieldChanges(pinLinks[action.linkId], next);
        if (!Object.keys(fields).length) return;
        const changes = {};
        for (const [field, value] of Object.entries(fields)) {
          if (value === undefined) changes[`system.pinLinks.${action.linkId}.-=${field}`] = null;
          else changes[`system.pinLinks.${action.linkId}.${field}`] = deepClone(value);
        }
        await layout.update(changes);
        return;
      }
      if (action.type === "delete") {
        const ref = action.ref;
        if (typeof ref !== "string" || ref.length > 200) return;
        const refNotes = pinRefNoteIds(ref, pins);
        let deletedPinId = "";
        let anchorDelete = null;
        if (ref.startsWith("p:")) {
          const id = ref.slice(2);
          if (!validAnchorId(id) || !pins[id] || pins[id].isDefault) return;
          deletedPinId = id;
        } else if (ref.startsWith("n:")) {
          const split = ref.indexOf(":", 2);
          if (split < 0) return;
          const ownerId = ref.slice(2, split), anchorId = ref.slice(split + 1);
          const card = cards[ownerId];
          if (!DOCUMENT_ID_RE.test(ownerId) || !live.has(ownerId)
              || !validAnchorId(anchorId) || card?.anchors?.[anchorId]?.kind !== "minor") return;
          anchorDelete = { ownerId, anchorId };
        } else return;
        const removedLinkIds = [];
        for (const [id, link] of Object.entries(pinLinks)) {
          if (link.source === ref || link.target === ref) {
            if (validAnchorId(id)) removedLinkIds.push(id);
          }
        }
        const pageEntries = new Map();
        const removed = new Set([ref]);
        for (const owner of allSharedNoteList(shared)) {
          const original = readLinks(owner);
          const links = original.filter(link =>
            endpointPinRef(link, owner.id, "source") !== ref
            && endpointPinRef(link, link.targetId, "target") !== ref
          ).map(link => removePinWaypoints(link, removed));
          if (links.length !== original.length || links.some((link, index) => link !== original[index])) {
            const planned = planLinkArrayChanges(owner, links, {
              before: original, reason: "pin-delete", by: senderUserId
            });
            if (!planned.ok) return;
            addPageChanges(pageEntries, owner, planned.changes);
          }
        }
        const affected = [...new Set([
          ...refNotes, ...[...pageEntries.values()].map(([owner]) => owner.id)
        ])];
        if (!unlockedOrReject(affected, senderUserId)) return;
        const updates = {};
        if (deletedPinId) updates[`system.pins.-=${deletedPinId}`] = null;
        for (const id of removedLinkIds) updates[`system.pinLinks.-=${id}`] = null;
        if (anchorDelete) {
          updates[`system.cards.${anchorDelete.ownerId}.anchors.-=${anchorDelete.anchorId}`] = null;
        }
        const applied = await commitPinWrites({
          label: "pin deletion", layout, layoutChanges: updates, entries: pageEntries
        });
        if (!applied.ok) reportGraphFailure(senderUserId, applied);
        return;
      }
      const noteId = action.noteId || "";
      if (noteId && !live.has(noteId)) return;
      if (!validPinPosition(noteId, action.x, action.y)) return;
      const ref = action.ref;
      if (typeof ref !== "string" || ref.length > 200) return;
      const refNotes = pinRefNoteIds(ref, pins);
      let id = ref.startsWith("p:") ? ref.slice(2) : "";
      if (!id && ref.startsWith("n:")) {
        const split = ref.indexOf(":", 2);
        if (split < 0) return;
        const oldNoteId = ref.slice(2, split), anchorId = ref.slice(split + 1);
        if (!DOCUMENT_ID_RE.test(oldNoteId) || !live.has(oldNoteId)
            || !validAnchorId(anchorId)) return;
        const card = cards[oldNoteId], anchor = card?.anchors?.[anchorId];
        if (!anchor || anchor.kind !== "minor") return;
        const convertedAppearance = anchor.appearance && typeof anchor.appearance === "object"
          ? deepClone(anchor.appearance) : null;
        id = freshRandomId(pins);
        if (!id) return;
        const newRef = boardPinRef(id);
        const boardId = noteId ? null
          : placeNewMember(layout.system.subBoards, action, "pins", action.boardId);
        if (!noteId && !boardId) return;
        const pageEntries = new Map();
        for (const owner of allSharedNoteList(shared)) {
          const original = readLinks(owner);
          let touched = false;
          const links = original.map(link => {
            const next = retargetLinkPin(link, owner.id, ref, newRef);
            if (next !== link) touched = true;
            return next;
          });
          if (!touched) continue;
          const planned = planLinkArrayChanges(owner, links, {
            before: original, reason: "pin-conversion", by: senderUserId
          });
          if (!planned.ok) return;
          addPageChanges(pageEntries, owner, planned.changes);
        }
        if (!unlockedOrReject([
          ...new Set([...refNotes, noteId, ...[...pageEntries.values()].map(([owner]) => owner.id)])
        ].filter(Boolean), senderUserId)) return;
        const layoutChanges = {
          [`system.cards.${oldNoteId}.anchors.-=${anchorId}`]: null,
          [`system.pins.${id}`]: {
            noteId, x: action.x, y: action.y, isDefault: false,
            ...(boardId ? { boardId } : {}),
            createdBy: anchor.createdBy || live.get(oldNoteId)?.system?.authorId || senderUserId,
            ...(convertedAppearance ? { appearance: convertedAppearance } : {})
          }
        };
        for (const [linkId, link] of Object.entries(pinLinks)) {
          if (!validAnchorId(linkId)) continue;
          if (link.source === ref) layoutChanges[`system.pinLinks.${linkId}.source`] = newRef;
          if (link.target === ref) layoutChanges[`system.pinLinks.${linkId}.target`] = newRef;
        }
        const applied = await commitPinWrites({
          label: "pin conversion", layout, layoutChanges, entries: pageEntries
        });
        if (!applied.ok) reportGraphFailure(senderUserId, applied);
        return;
      }
      if (!validAnchorId(id) || !pins[id] || pins[id].isDefault) return;
      const boardId = noteId ? null
        : resolvePlacement(layout.system.subBoards, action, pins[id].boardId, action.boardId);
      if (!noteId && !boardId) return;
      if (!unlockedOrReject([...new Set([...refNotes, noteId])].filter(Boolean), senderUserId)) return;
      const nextPin = {
        ...pins[id], noteId, x: action.x, y: action.y, isDefault: false,
        ...(boardId ? { boardId } : {})
      };
      if (noteId) delete nextPin.boardId;
      const changes = {};
      for (const [field, value] of Object.entries(fieldChanges(pins[id], nextPin))) {
        if (value === undefined) changes[`system.pins.${id}.-=${field}`] = null;
        else changes[`system.pins.${id}.${field}`] = deepClone(value);
      }
      if (Object.keys(changes).length) await layout.update(changes);
      return;
}

/**
 * Plan a pins-only batch deletion from one layout snapshot. Returns explicit rejection when any
 * ref is invalid/main/missing or a dependent note-link plan fails; owners include pin owners and
 * pages whose stored note links change, so the caller can recheck locks. Pure planning only:
 * `pageEntries` holds live pages and keyed changes, and no document is written here.
 */
export function planPinDeletionBatch(shared, layout, refs, senderUserId, options = {}) {
  if (!Array.isArray(refs) || !refs.length || refs.length > 2000) {
    return { ok: false, reason: "invalidRefs" };
  }
  if (!layout?.system) return { ok: false, reason: "missingLayout" };
  const at = Number.isFinite(options?.at) ? options.at : Date.now();
  const cards = layout.system.cards ?? {};
  const pins = layout.system.pins ?? {};
  const pinLinks = layout.system.pinLinks ?? {};
  const live = new Set(allSharedNoteList(shared).filter(isLiveSharedNotePage).map(page => page.id));
  const seen = new Set();
  const removals = [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref || ref.length > 200 || seen.has(ref)) {
      return { ok: false, reason: "invalidRefs" };
    }
    seen.add(ref);
    if (ref.startsWith("p:")) {
      const id = ref.slice(2);
      const pin = pins[id];
      if (!validAnchorId(id) || !pin || pin.isDefault) {
        return { ok: false, reason: "invalidRefs" };
      }
      if (pin.noteId && !live.has(pin.noteId)) return { ok: false, reason: "invalidRefs" };
      removals.push({ ref, kind: "p", id, ownerId: pin.noteId ?? "" });
    } else if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      if (split < 0) return { ok: false, reason: "invalidRefs" };
      const ownerId = ref.slice(2, split), anchorId = ref.slice(split + 1);
      if (!DOCUMENT_ID_RE.test(ownerId) || !live.has(ownerId) || !validAnchorId(anchorId)) {
        return { ok: false, reason: "invalidRefs" };
      }
      const anchor = cards[ownerId]?.anchors?.[anchorId];
      // Main anchors are permanent: a batch naming one is invalid rather than a disable.
      if (!anchor || anchor.kind !== "minor") return { ok: false, reason: "invalidRefs" };
      removals.push({ ref, kind: "n", ownerId, anchorId });
    } else return { ok: false, reason: "invalidRefs" };
  }
  const owners = [...new Set(removals.map(rem => rem.ownerId).filter(Boolean))];
  const layoutChanges = {};
  for (const rem of removals) {
    if (rem.kind === "p") layoutChanges[`system.pins.-=${rem.id}`] = null;
    else layoutChanges[`system.cards.${rem.ownerId}.anchors.-=${rem.anchorId}`] = null;
  }
  for (const [id, link] of Object.entries(pinLinks)) {
    if (validAnchorId(id) && (seen.has(link.source) || seen.has(link.target))) {
      layoutChanges[`system.pinLinks.-=${id}`] = null;
    }
  }
  const pageEntries = new Map();
  for (const owner of allSharedNoteList(shared)) {
    const original = readLinks(owner);
    const links = original.filter(link =>
      !seen.has(endpointPinRef(link, owner.id, "source"))
      && !seen.has(endpointPinRef(link, link.targetId, "target"))
    ).map(link => removePinWaypoints(link, seen));
    if (links.length !== original.length || links.some((link, index) => link !== original[index])) {
      const planned = planLinkArrayChanges(owner, links, {
        before: original, reason: "pin-delete", by: senderUserId, at
      });
      if (!planned.ok) return { ok: false, reason: planned.reason };
      addPageChanges(pageEntries, owner, planned.changes);
      owners.push(owner.id);
    }
  }
  return {
    ok: true,
    removals,
    owners: [...new Set(owners)],
    layoutChanges,
    pageEntries
  };
}

function pagePlanSignature(pageEntries) {
  return [...pageEntries.entries()].map(([id, [, changes]]) => [id, changes])
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}

export async function handleDeletePins(shared, message, senderUserId) {
      // Pins-only selection deletion is one transaction: validate every ref, ownership and lock
      // before the first write so an invalid/main/missing/locked ref rejects the whole batch.
      if (!pinsEnabled()) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      const plan = planPinDeletionBatch(shared, layout, message.refs, senderUserId);
      if (!plan.ok) return;
      // Every affected owner (pin owners and page owners whose links change) is checked before
      // the first write, so a locked endpoint rejects the whole transaction.
      if (!unlockedOrReject(plan.owners, senderUserId)) return;
      const applied = await commitPinWrites({
        label: "pin deletion", layout, layoutChanges: plan.layoutChanges,
        entries: plan.pageEntries
      });
      if (!applied.ok) reportGraphFailure(senderUserId, applied);
      return;
}

function pinAnchorParts(ref) {
  if (typeof ref !== "string" || !ref.startsWith("n:")) return null;
  const split = ref.indexOf(":", 2);
  if (split < 0) return null;
  return { noteId: ref.slice(2, split), anchorId: ref.slice(split + 1) };
}

/**
 * True when a rewritten link would reference an anchor that only exists in the in-memory
 * projection of a leased card. Writing the link would then leave a dangling endpoint, so the
 * whole owner page is deferred until that card is unlocked (matching the per-note lock deferral).
 */
function referencesLockedAddedAnchor(link, lockedAdded) {
  if (!lockedAdded.size) return false;
  const hit = (noteId, anchorId) =>
    typeof noteId === "string" && typeof anchorId === "string"
    && !!lockedAdded.get(noteId)?.has(anchorId);
  if (hit(link.targetId, link.targetAnchorId)) return true;
  for (const entry of link.routeAnchors ?? []) {
    if (hit(entry?.noteId, entry?.anchorId)) return true;
    const parts = pinAnchorParts(entry?.pinRef);
    if (parts && hit(parts.noteId, parts.anchorId)) return true;
  }
  for (const ref of [link.sourcePinRef, link.targetPinRef]) {
    const parts = pinAnchorParts(ref);
    if (parts && hit(parts.noteId, parts.anchorId)) return true;
  }
  return false;
}

/**
 * Pure pins normalization planning: folds duplicate/legacy anchors, promotes old point-only link
 * endpoints, canonicalizes the main pin and drops invalid registry entries, while leaving locked
 * notes untouched. Returns a clean no-op plan when the board is already normalized.
 */
export function planPinNormalization(
  shared, layout, senderUserId, { canonicalAnchors = false, at = null } = {}
) {
      if (!layout?.system) return { ok: false, reason: "missingLayout" };
      const changeAt = Number.isFinite(at) ? at : Date.now();
      const notes = allSharedNoteList(shared);
      const locked = new Set(notes.filter(note => !assertUnlocked([note.id]).ok).map(note => note.id));
      const originalCards = layout.system.cards ?? {};
      // Note projections are the only input to the pure anchor helpers. They always carry the
      // adapter-resolved links, so a mixed v0/keyed world is normalized identically and no helper
      // ever sees (or rewrites) the dormant legacy array.
      const arrays = new Map(notes.map(note => [note.id, readLinks(note)]));
      const projections = () => notes.map(note => ({
        _id: note.id,
        // Only the resolved array is exposed. Keeping linkMap/version here would make the pure
        // helpers re-read stored keyed maps instead of this pipeline's working arrays.
        system: { links: arrays.get(note.id) ?? [] }
      }));
      const stagedAnchors = new Map();
      const takeLinks = entries => {
        for (const entry of entries ?? []) arrays.set(entry.noteId, entry.links);
      };
      const takeAnchors = entries => {
        for (const entry of entries ?? []) stagedAnchors.set(entry.noteId, entry.anchors);
      };

      let cards = originalCards;
      const promoted = promoteLegacyLinkAnchors(cards, projections());
      cards = promoted.cards;
      takeLinks(promoted.links);
      takeAnchors(promoted.changed);
      const merged = mergeNearbyMinorAnchors(cards, projections(), {
        pinLinks: layout.system.pinLinks ?? {}
      });
      cards = merged.cards;
      takeLinks(merged.links);
      takeAnchors(merged.changed);
      const canonical = canonicalizeMainAnchors(cards, projections());
      cards = canonical.cards;
      takeLinks(canonical.links);
      takeAnchors(canonical.changed);
      // Normalization keeps manually placed minors (as the legacy normalize did) while folding
      // invalid/non-canonical main entries. Every resulting registry change is squashed to
      // per-anchor dotted writes below.
      takeAnchors(pruneAnchorRegistry(cards, projections()));

      const lockedAdded = new Map();
      for (const noteId of locked) {
        const before = new Set(Object.keys(originalCards[noteId]?.anchors ?? {}));
        const added = new Set(
          Object.keys(stagedAnchors.get(noteId) ?? {}).filter(id => !before.has(id))
        );
        if (added.size) lockedAdded.set(noteId, added);
      }
      const referencesLockedAnchor = ref => {
        const parts = pinAnchorParts(ref);
        return !!parts && !!lockedAdded.get(parts.noteId)?.has(parts.anchorId);
      };

      const layoutChanges = {};
      const touchedNotes = new Set();
      for (const [noteId, anchors] of stagedAnchors) {
        if (locked.has(noteId)) continue;
        const changes = registryChanges(
          noteId, originalCards[noteId]?.anchors ?? {}, anchors);
        if (Object.keys(changes).length) touchedNotes.add(noteId);
        Object.assign(layoutChanges, changes);
      }
      for (const { id, source, target } of merged.pinLinks ?? []) {
        if (!validAnchorId(id)) continue;
        if (referencesLockedAnchor(source) || referencesLockedAnchor(target)) continue;
        const current = layout.system.pinLinks?.[id];
        if (source !== current?.source) layoutChanges[`system.pinLinks.${id}.source`] = source;
        if (target !== current?.target) layoutChanges[`system.pinLinks.${id}.target`] = target;
      }

      const pageEntries = new Map();
      for (const note of notes) {
        if (locked.has(note.id)) continue;
        const before = readLinks(note);
        const after = arrays.get(note.id) ?? before;
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        if (after.some(link => referencesLockedAddedAnchor(link, lockedAdded))) continue;
        const planned = planLinkArrayChanges(note, after, {
          before, reason: "anchor-normalize", by: senderUserId, at: changeAt
        });
        if (!planned.ok) return { ok: false, reason: planned.reason ?? "invalid" };
        addPageChanges(pageEntries, note, planned.changes);
        touchedNotes.add(note.id);
      }
      if (canonicalAnchors) {
        for (const [path, value] of Object.entries(layoutChanges)) {
          const parts = path.split(".");
          if (parts.length !== 5 || parts[0] !== "system" || parts[1] !== "cards"
              || parts[3] !== "anchors" || parts[4].startsWith("-=")) continue;
          if (!value || typeof value !== "object" || Array.isArray(value)) continue;
          layoutChanges[path] = {
            kind: value.kind === "main" ? "main" : "minor",
            x: value.x,
            y: value.y,
            createdBy: typeof value.createdBy === "string" ? value.createdBy : "",
            appearance: Object.hasOwn(value, "appearance") ? deepClone(value.appearance) : null
          };
        }
      }
      return {
        ok: true,
        clean: Object.keys(layoutChanges).length === 0 && pageEntries.size === 0,
        layoutChanges,
        pageEntries,
        owners: [...new Set([...touchedNotes, ...pageEntries.keys()])]
      };
}

export async function handleNormalizePins(shared, message, senderUserId) {
      // One-shot cleanup request from an opened canvas. Idempotent; a no-op when already clean.
      if (!pinsEnabled()) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      const plan = planPinNormalization(shared, layout, senderUserId);
      if (!plan.ok || plan.clean) return;
      const applied = await commitPinWrites({
        label: "anchor normalization", layout,
        layoutChanges: plan.layoutChanges, entries: plan.pageEntries
      });
      if (!applied.ok) reportGraphFailure(senderUserId, applied);
      return;
}

export async function handleAddCardAnchor(shared, message, senderUserId) {
      let appearance;
      try {
        appearance = validatedCreationAppearance(message.appearance, { allowedCategories: ["pin"] });
      } catch { return; }
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page) || message.kind !== "minor" || !pinsEnabled()) return;
      if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) return;
      if (message.x < 0 || message.x > 1 || message.y < 0 || message.y > 1) return;
      const layout = layoutPage(shared);
      const card = layout?.system.cards?.[page.id];
      if (!card) return;
      if (!unlockedOrReject(page.id, senderUserId)) return;
      const anchors = card.anchors ?? {};
      if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return;
      const anchorId = freshAnchorId(anchors);
      if (!validAnchorId(anchorId) || Object.hasOwn(anchors, anchorId)) return;
      const point = minorOnEdge({ kind: "minor", x: message.x, y: message.y }, cardBox(page, card));
      await layout.update({
        [`system.cards.${page.id}.anchors.${anchorId}`]: {
          ...point, createdBy: senderUserId, ...(appearance ? { appearance } : {})
        }
      });
      return;
}

export async function handleMoveCardAnchor(shared, message, senderUserId) {
      if (!pinsEnabled()) return;
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page) || !validAnchorId(message.anchorId)) return;
      if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) return;
      if (message.x < 0 || message.x > 1 || message.y < 0 || message.y > 1) return;
      const layout = layoutPage(shared);
      const card = layout?.system.cards?.[page.id];
      const anchor = cardAnchor(card, message.anchorId);
      if (!anchor || anchor.kind !== "minor") return; // main pins move the note, not an anchor
      if (!unlockedOrReject(page.id, senderUserId)) return;
      const moved = minorOnEdge({ ...anchor, x: message.x, y: message.y }, cardBox(page, card));
      const anchorChanges = {};
      for (const [field, value] of Object.entries(fieldChanges(anchor, moved))) {
        if (value === undefined) anchorChanges[`system.cards.${page.id}.anchors.${message.anchorId}.-=${field}`] = null;
        else anchorChanges[`system.cards.${page.id}.anchors.${message.anchorId}.${field}`] = deepClone(value);
      }
      const box = cardBox(page, card);
      const side = anchorSide(moved, box);
      // Links keep a normalized point/side fallback for hidden/legacy rendering. Refresh every
      // shared reference (trashed owners included) with per-link field patches only; an unrelated
      // link or field on the same page is never rewritten.
      const pageEntries = new Map();
      for (const notePage of allSharedNoteList(shared)) {
        const original = readLinks(notePage);
        let touched = false;
        const links = original.map(link => {
          let next = link;
          if (notePage.id === page.id && link.sourceAnchorId === message.anchorId) {
            next = { ...next, sourcePoint: { x: moved.x, y: moved.y } };
            if (side) next.sourceSide = side;
          }
          if (link.targetId === page.id && link.targetAnchorId === message.anchorId) {
            next = { ...(next === link ? link : next), targetPoint: { x: moved.x, y: moved.y } };
            if (side) next.targetSide = side;
          }
          if (next !== link) touched = true;
          return next;
        });
        if (!touched) continue;
        const planned = planLinkArrayChanges(notePage, links, {
          before: original, reason: "anchor-move", by: senderUserId
        });
        if (!planned.ok) return;
        addPageChanges(pageEntries, notePage, planned.changes);
      }
      if (!unlockedOrReject([
        page.id, ...[...pageEntries.values()].map(([owner]) => owner.id)
      ], senderUserId)) return;
      const applied = await commitPinWrites({
        label: "anchor move", layout, layoutChanges: anchorChanges, entries: pageEntries
      });
      if (!applied.ok) reportGraphFailure(senderUserId, applied);
      return;
}

export async function handleRemoveCardAnchor(shared, message, senderUserId) {
      if (!pinsEnabled()) return;
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page) || !validAnchorId(message.anchorId)) return;
      const layout = layoutPage(shared);
      const card = layout?.system.cards?.[page.id];
      const anchor = cardAnchor(card, message.anchorId);
      if (!anchor || anchor.kind !== "minor") return;
      if (!unlockedOrReject(page.id, senderUserId)) return;
      // Shared pruning cannot see vault links; hidden links are therefore forced to drop anchor
      // references when stored. Count every shared reference (trashed notes included, since a
      // restore brings their links back) before deleting a shared pin.
      const refs = collectAnchorRefs(linkProjections(allSharedNoteList(shared)));
      if (refs.get(page.id)?.has(message.anchorId)) return;
      await layout.update({ [`system.cards.${page.id}.anchors.-=${message.anchorId}`]: null });
      return;
}

export async function handleUndoPinChange(shared, message, senderUserId) {
      // Only the requester that created the undo entry may spend it.
      if (typeof message.undoId !== "string" || !message.undoId) return;
      const entry = pinUndoEntries.get(message.undoId);
      if (!entry) return;
      if (entry.requesterId !== senderUserId) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      return undoPinMerge(shared, layout, entry, message.undoId, senderUserId);
}
