import { cardPointAnchor } from "../../card-ports.mjs";
import {
  MAIN_ANCHOR_ID, anchorSide, collectAnchorRefs, minorOnEdge, projectToEdge,
  redistributionAnchor, validAnchorId
} from "../../anchors.mjs";
import { boardPinRef, normalizePinLink, pinRef, resolvePin, validPinPosition } from "../../board-pins.mjs";
import {
  applyEndpointFallback, cardAnchor, endpointWorld, freshAnchorId as allocateAnchorId
} from "../../board/link-endpoints.mjs";
import { MAX_CARD_ANCHORS, resolveAttachment } from "../../presentation.mjs";
import { endpointPinRef, planPinMerge, readBoardPin, removePinWaypoints, retargetLinkPin, routePinRef } from "../../board/pin-merge.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import {
  DOCUMENT_ID_RE, MAX_ANCHOR_ID_LENGTH, MODULE_ID, addMainAnchor, allSharedNoteList,
  anchorRestoreChanges, attachmentRestoreChanges, cardBox, commitSharedGraph, deepClone,
  fireThreadCreated, isLiveSharedNotePage, layoutPage, objectRestoreChanges, pinRefNoteIds,
  pinsEnabled, pruneSharedAnchors, rawAttachmentState, reportGraphFailure, sanitizeProjectionBox,
  unlockedOrReject
} from "../core.mjs";
import { acknowledgeWriteApplied, notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";

/**
 * In-memory, per-active-GM undo register for pin merges and main-pin redistribution.
 *
 * Phase 5 limitation: undo is active-GM state only, in-memory, capped at PIN_UNDO_LIMIT and lost
 * on failover/reload. Each entry stores post-operation fingerprints; an undo whose affected
 * links/attachments/anchors changed afterwards is refused (JN.Pin.UndoStale) instead of
 * clobbering newer edits.
 */
const PIN_UNDO_LIMIT = 20;
const PIN_REDISTRIBUTION_SNAP = 12;

const pinUndoEntries = new Map();

function freshAnchorId(anchors) {
  return allocateAnchorId(anchors, () => foundry.utils.randomID());
}

/**
 * Reuses a nearby minor pin at the boundary point facing `toward`, else creates a new minor pin
 * there. The working card's registry is updated in memory so later affected links can reuse it.
 */
function chooseRedistributionAnchor(card, box, toward, note, senderUserId) {
  const edge = projectToEdge(box, toward);
  if (!edge) return null;
  const snap = Math.max(PIN_REDISTRIBUTION_SNAP, resolveAttachment(note).minorSnapRadius ?? 0);
  const boundary = cardPointAnchor(box, edge.point);
  const pick = redistributionAnchor(box, card.anchors ?? {}, boundary, { zoom: 1, snap });
  if (!pick) return null;
  if (pick.anchorId) return { anchorId: pick.anchorId, anchor: pick.anchor };
  // A full registry must never grow past MAX_CARD_ANCHORS. The link still keeps its projected
  // point/side fallback, so redistribution loses no link and creates no over-cap anchor.
  if (Object.keys(card.anchors ?? {}).length >= MAX_CARD_ANCHORS) {
    return {
      anchorId: "",
      anchor: { kind: "minor", x: pick.anchor.x, y: pick.anchor.y, createdBy: senderUserId }
    };
  }
  const anchorId = freshAnchorId(card.anchors);
  const anchor = { kind: "minor", x: pick.anchor.x, y: pick.anchor.y, createdBy: senderUserId };
  card.anchors = { ...(card.anchors ?? {}), [anchorId]: anchor };
  return { anchorId, anchor };
}

/** Folds legacy/dotted main entries into the single canonical `main` anchor. */
function ensureCanonicalMainAnchor(anchors, authorId) {
  return addMainAnchor(anchors, authorId);
}

function rememberPinUndo(undoId, entry) {
  pinUndoEntries.delete(undoId);
  pinUndoEntries.set(undoId, entry);
  while (pinUndoEntries.size > PIN_UNDO_LIMIT) {
    pinUndoEntries.delete(pinUndoEntries.keys().next().value);
  }
}

/**
 * Every shared link (including trashed owners, whose links return on restore) that references
 * `noteId`'s main anchor as an endpoint or waypoint.
 */
function mainPinAffectedLinks(shared, noteId) {
  const affected = [];
  for (const sourcePage of allSharedNoteList(shared)) {
    for (const link of sourcePage.system.links ?? []) {
      const ref = pinRef(noteId);
      const sourceOnThis = endpointPinRef(link, sourcePage.id, "source") === ref;
      const targetOnThis = endpointPinRef(link, link.targetId, "target") === ref;
      const routeOnThis = (link.routeAnchors ?? []).some(entry => routePinRef(entry) === ref);
      if (sourceOnThis || targetOnThis || routeOnThis) {
        affected.push({ sourcePage, link, sourceOnThis, targetOnThis, routeOnThis });
      }
    }
  }
  return affected;
}

async function mergePins(shared, layout, boxes, live, action, senderUserId) {
  const { source, target, undoId } = action;
  if (!validAnchorId(undoId) || pinUndoEntries.has(undoId)
      || !resolvePin(source, layout.system, boxes) || !resolvePin(target, layout.system, boxes)) return;
  const notes = new Map(allSharedNoteList(shared).map(page => [page.id, page.system.links ?? []]));
  const plan = planPinMerge({ layout: layout.system, live, notes, source, target });
  if (!plan || !unlockedOrReject(plan.owners, senderUserId)) return;
  const { from, links, pinLinks } = plan;
  const layoutChanges = {};
  const pageChanges = new Map();
  const attachment = from.main ? rawAttachmentState(live.get(from.noteId)) : null;
  const before = {
    source: deepClone(from.value),
    attachment,
    links: new Map([...links].map(([id, state]) => [id, deepClone(state.before)])),
    pinLinks: new Map([...pinLinks].map(([id, state]) => [id, deepClone(state.before)]))
  };
  if (from.pinId) layoutChanges[`system.pins.-=${from.pinId}`] = null;
  else if (!from.main) {
    layoutChanges[`system.cards.${from.noteId}.anchors.-=${from.anchorId}`] = null;
  } else {
    pageChanges.set(from.noteId, { "system.attachment.mainPinEnabled": false });
  }
  for (const [id, state] of links) {
    pageChanges.set(id, { ...pageChanges.get(id), "system.links": state.after });
  }
  for (const [id, { after }] of pinLinks) {
    if (after) layoutChanges[`system.pinLinks.${id}`] = after;
    else layoutChanges[`system.pinLinks.-=${id}`] = null;
  }
  const pageWrites = [...pageChanges].map(([id, changes]) => [shared.pages.get(id), changes]);
  const applied = await commitSharedGraph({
    label: "pin merge", layout, layoutChanges, pageWrites, pages: pageWrites.map(([page]) => page)
  });
  if (!applied.ok) return reportGraphFailure(senderUserId, applied);
  rememberPinUndo(undoId, {
    kind: "merge", requesterId: senderUserId, from, owners: plan.owners, before,
    after: {
      attachment: attachment ? rawAttachmentState(live.get(from.noteId)) : null,
      links: new Map([...links].map(([id]) => [id, deepClone(shared.pages.get(id).system.links)])),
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
  const sourcePage = from.main ? shared.pages.get(from.noteId) : null;
  if ((from.noteId && !isLiveSharedNotePage(shared.pages.get(from.noteId)))
      || (from.pinId && layout.system.pins?.[from.pinId])
      || (!from.pinId && !sourceCard)
      || (!from.main && sourceCard?.anchors?.[from.anchorId])
      || (from.main && (!isLiveSharedNotePage(sourcePage)
        || !same(sourceCard.anchors?.[from.anchorId], before.source)
        || !same(rawAttachmentState(sourcePage), after.attachment)))) return stale();
  for (const [id, links] of after.links) {
    if (!same(shared.pages.get(id)?.system?.links, links)) return stale();
  }
  for (const [id, link] of after.pinLinks) {
    if (!same(layout.system.pinLinks?.[id] ?? null, link)) return stale();
  }
  const layoutChanges = {};
  const pageChanges = new Map();
  if (from.pinId) layoutChanges[`system.pins.${from.pinId}`] = before.source;
  else if (!from.main) layoutChanges[`system.cards.${from.noteId}.anchors.${from.anchorId}`] = before.source;
  else pageChanges.set(from.noteId, attachmentRestoreChanges(before.attachment, sourcePage.system.attachment));
  for (const [id, links] of before.links) {
    pageChanges.set(id, { ...pageChanges.get(id), "system.links": links });
  }
  for (const [id, link] of before.pinLinks) layoutChanges[`system.pinLinks.${id}`] = link;
  const pageWrites = [...pageChanges].map(([id, changes]) => [shared.pages.get(id), changes]);
  const applied = await commitSharedGraph({
    label: "pin merge undo", layout, layoutChanges, pageWrites, pages: pageWrites.map(([page]) => page)
  });
  if (applied.ok) pinUndoEntries.delete(undoId);
  else reportGraphFailure(senderUserId, applied);
}

export async function handleBoardPinAction(shared, message, senderUserId) {
      const action = message.action;
      if (!["add", "move", "connect", "delete", "updateLink", "deleteLink", "merge"].includes(action?.type) || !pinsEnabled()) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      const cards = layout.system.cards ?? {};
      const pins = { ...(layout.system.pins ?? {}) };
      const pinLinks = deepClone(layout.system.pinLinks ?? {});
      const live = new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage)
        .map(page => [page.id, page]));
      const boxes = new Map([...live].filter(([id]) => cards[id])
        .map(([id, page]) => [id, cardBox(page, cards[id])]));
      const current = { cards, pins, pinLinks };
      if (action.type === "merge") return mergePins(shared, layout, boxes, live, action, senderUserId);
      if (action.type === "add") {
        let appearance;
        try {
          appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["pin"] });
        } catch { return; }
        const noteId = action.noteId || "";
        if (noteId && !live.has(noteId)) return;
        if (!validPinPosition(noteId, action.x, action.y)
            || Object.keys(pins).length >= 2000) return;
        if (noteId && !unlockedOrReject(noteId, senderUserId)) return;
        pins[foundry.utils.randomID()] = { noteId, x: action.x, y: action.y,
          isDefault: false, createdBy: senderUserId, ...(appearance ? { appearance } : {}) };
        await layout.update({ "system.pins": pins });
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
        const linkId = foundry.utils.randomID();
        // The sender's pen style is untrusted input like everything else: normalizePinLink keeps
        // only the whitelisted cosmetic fields and re-validates every value.
        pinLinks[linkId] = {
          ...normalizePinLink({ source: action.source, target: action.target }, action.style),
          ...(appearance ? { appearance } : {})
        };
        await layout.update({ "system.pinLinks": pinLinks });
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
        pinLinks[action.linkId] = normalizePinLink(pinLinks[action.linkId], action.fields);
        await layout.update({ "system.pinLinks": pinLinks });
        return;
      }
      if (action.type === "delete") {
        const ref = action.ref;
        if (typeof ref !== "string" || ref.length > 200) return;
        const refNotes = pinRefNoteIds(ref, pins);
        let cardUpdate = null;
        let deletedPinId = "";
        if (ref.startsWith("p:")) {
          const id = ref.slice(2);
          if (!validAnchorId(id) || !pins[id] || pins[id].isDefault) return;
          deletedPinId = id;
          delete pins[id];
        } else if (ref.startsWith("n:")) {
          const split = ref.indexOf(":", 2);
          if (split < 0) return;
          const ownerId = ref.slice(2, split), anchorId = ref.slice(split + 1);
          const card = cards[ownerId];
          if (!DOCUMENT_ID_RE.test(ownerId) || !live.has(ownerId)
              || !validAnchorId(anchorId) || card?.anchors?.[anchorId]?.kind !== "minor") return;
          const anchors = { ...card.anchors };
          delete anchors[anchorId];
          cardUpdate = { ownerId, anchorId, anchors };
        } else return;
        const removedLinkIds = [];
        for (const [id, link] of Object.entries(pinLinks)) {
          if (link.source === ref || link.target === ref) {
            if (validAnchorId(id)) removedLinkIds.push(id);
            delete pinLinks[id];
          }
        }
        const pageUpdates = [];
        const removed = new Set([ref]);
        for (const owner of allSharedNoteList(shared)) {
          const original = owner.system.links ?? [];
          const links = original.filter(link =>
            endpointPinRef(link, owner.id, "source") !== ref
            && endpointPinRef(link, link.targetId, "target") !== ref
          ).map(link => removePinWaypoints(link, removed));
          if (links.length !== original.length || links.some((link, index) => link !== original[index])) {
            pageUpdates.push([owner, links]);
          }
        }
        const affected = [...new Set([
          ...refNotes, ...pageUpdates.map(([owner]) => owner.id)
        ])];
        if (!unlockedOrReject(affected, senderUserId)) return;
        const updates = {};
        if (deletedPinId) updates[`system.pins.-=${deletedPinId}`] = null;
        for (const id of removedLinkIds) updates[`system.pinLinks.-=${id}`] = null;
        if (cardUpdate) {
          updates[`system.cards.${cardUpdate.ownerId}.anchors`] = cardUpdate.anchors;
          updates[`system.cards.${cardUpdate.ownerId}.anchors.-=${cardUpdate.anchorId}`] = null;
        }
        const pageWrites = pageUpdates.map(([owner, links]) => [owner, { "system.links": links }]);
        const applied = await commitSharedGraph({
          label: "pin deletion",
          layout,
          layoutChanges: updates,
          pageWrites,
          pages: pageUpdates.map(([owner]) => owner)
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
      const pageUpdates = new Map();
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
        id = foundry.utils.randomID();
        const anchors = { ...card.anchors };
        delete anchors[anchorId];
        const newRef = boardPinRef(id);
        for (const owner of allSharedNoteList(shared)) {
          let touched = false;
          const links = (owner.system.links ?? []).map(link => {
            const next = retargetLinkPin(link, owner.id, ref, newRef);
            if (next !== link) touched = true;
            return next;
          });
          if (touched) pageUpdates.set(owner.id, links);
        }
        if (!unlockedOrReject([
          ...new Set([...refNotes, noteId, ...pageUpdates.keys()])
        ].filter(Boolean), senderUserId)) return;
        for (const link of Object.values(pinLinks)) {
          if (link.source === ref) link.source = newRef;
          if (link.target === ref) link.target = newRef;
        }
        pins[id] = {
          noteId, x: action.x, y: action.y, isDefault: false,
          createdBy: anchor.createdBy || live.get(oldNoteId)?.system?.authorId || senderUserId,
          ...(convertedAppearance ? { appearance: convertedAppearance } : {})
        };
        const pageWrites = [...pageUpdates].map(([ownerId, links]) => [
          shared.pages.get(ownerId), { "system.links": links }
        ]).filter(([owner]) => !!owner);
        const applied = await commitSharedGraph({
          label: "pin conversion",
          layout,
          layoutChanges: {
            [`system.cards.${oldNoteId}.anchors`]: anchors,
            [`system.cards.${oldNoteId}.anchors.-=${anchorId}`]: null,
            "system.pins": pins, "system.pinLinks": pinLinks
          },
          pageWrites,
          pages: pageWrites.map(([owner]) => owner)
        });
        if (!applied.ok) reportGraphFailure(senderUserId, applied);
        return;
      }
      if (!validAnchorId(id) || !pins[id] || pins[id].isDefault) return;
      if (!unlockedOrReject([...new Set([...refNotes, noteId])].filter(Boolean), senderUserId)) return;
      pins[id] = {
        ...pins[id], noteId, x: action.x, y: action.y, isDefault: false
      };
      await layout.update({ "system.pins": pins });
      return;
}

export async function handleDeletePins(shared, message, senderUserId) {
      // Pins-only selection deletion is one transaction: validate every ref, ownership and lock
      // before the first write so an invalid/main/missing/locked ref rejects the whole batch.
      if (!pinsEnabled()) return;
      const refs = message.refs;
      if (!Array.isArray(refs) || !refs.length || refs.length > 2000) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      const cards = layout.system.cards ?? {};
      const pins = layout.system.pins ?? {};
      const pinLinks = layout.system.pinLinks ?? {};
      const live = new Set(allSharedNoteList(shared).filter(isLiveSharedNotePage).map(page => page.id));
      const seen = new Set();
      const removals = [];
      for (const ref of refs) {
        if (typeof ref !== "string" || !ref || ref.length > 200 || seen.has(ref)) return;
        seen.add(ref);
        if (ref.startsWith("p:")) {
          const id = ref.slice(2);
          const pin = pins[id];
          if (!validAnchorId(id) || !pin || pin.isDefault) return;
          if (pin.noteId && !live.has(pin.noteId)) return;
          removals.push({ ref, kind: "p", id, ownerId: pin.noteId ?? "" });
        } else if (ref.startsWith("n:")) {
          const split = ref.indexOf(":", 2);
          if (split < 0) return;
          const ownerId = ref.slice(2, split), anchorId = ref.slice(split + 1);
          if (!DOCUMENT_ID_RE.test(ownerId) || !live.has(ownerId) || !validAnchorId(anchorId)) return;
          const anchor = cards[ownerId]?.anchors?.[anchorId];
          // Main anchors are permanent: a batch naming one is invalid rather than a disable.
          if (!anchor || anchor.kind !== "minor") return;
          removals.push({ ref, kind: "n", ownerId, anchorId });
        } else return;
      }
      const owners = [...new Set(removals.map(rem => rem.ownerId).filter(Boolean))];
      const updates = {};
      for (const rem of removals) {
        if (rem.kind === "p") updates[`system.pins.-=${rem.id}`] = null;
        else updates[`system.cards.${rem.ownerId}.anchors.-=${rem.anchorId}`] = null;
      }
      for (const [id, link] of Object.entries(pinLinks)) {
        if (validAnchorId(id) && (seen.has(link.source) || seen.has(link.target))) {
          updates[`system.pinLinks.-=${id}`] = null;
        }
      }
      const pageUpdates = [];
      for (const owner of allSharedNoteList(shared)) {
        const original = owner.system.links ?? [];
        const links = original.filter(link =>
          !seen.has(endpointPinRef(link, owner.id, "source"))
          && !seen.has(endpointPinRef(link, link.targetId, "target"))
        ).map(link => removePinWaypoints(link, seen));
        if (links.length !== original.length || links.some((link, index) => link !== original[index])) {
          pageUpdates.push([owner, links]);
          owners.push(owner.id);
        }
      }
      // Every affected owner (pin owners and page owners whose links change) is checked before
      // the first write, so a locked endpoint rejects the whole transaction.
      if (!unlockedOrReject([...new Set(owners)], senderUserId)) return;
      const pageWrites = pageUpdates.map(([owner, links]) => [owner, { "system.links": links }]);
      const applied = await commitSharedGraph({
        label: "pin deletion",
        layout,
        layoutChanges: updates,
        pageWrites,
        pages: pageUpdates.map(([owner]) => owner)
      });
      if (!applied.ok) reportGraphFailure(senderUserId, applied);
      return;
}

export async function handleNormalizePins(shared, message, senderUserId) {
      // One-shot cleanup request from an opened canvas: folds duplicate/legacy anchors, promotes
      // old point-only link endpoints, and prunes anything no longer referenced. Idempotent; a
      // no-op when the board is already clean.
      if (!pinsEnabled()) return;
      const layout = layoutPage(shared);
      if (!layout) return;
      // pruneSharedAnchors skips individually locked notes, so one open editor must not block
      // normalization for everyone else.
      await pruneSharedAnchors(shared, layout);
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
      const anchors = { ...(card.anchors ?? {}) };
      if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return;
      const anchorId = freshAnchorId(anchors);
      const point = minorOnEdge({ kind: "minor", x: message.x, y: message.y }, cardBox(page, card));
      anchors[anchorId] = { ...point, createdBy: senderUserId,
        ...(appearance ? { appearance } : {}) };
      await layout.update({ [`system.cards.${page.id}.anchors`]: anchors });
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
      // Clone the registry and rewrite it whole. A client id never becomes a dotted update path
      // (which could otherwise reach `__proto__`/`constructor` or unrelated keys).
      const moved = minorOnEdge({ ...anchor, x: message.x, y: message.y }, cardBox(page, card));
      const anchors = { ...(card.anchors ?? {}), [message.anchorId]: moved };
      const box = cardBox(page, card);
      const side = anchorSide(moved, box);
      // Links keep a normalized point/side fallback for hidden/legacy rendering. Refresh every
      // shared reference (trashed owners included) in this same serialized write so a later
      // hide/reveal still draws the thread at its new position.
      const pageUpdates = new Map();
      for (const notePage of allSharedNoteList(shared)) {
        let touched = false;
        const links = (notePage.system.links ?? []).map(link => {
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
        if (touched) pageUpdates.set(notePage.id, links);
      }
      if (!unlockedOrReject([
        page.id, ...pageUpdates.keys()
      ], senderUserId)) return;
      const pageWrites = [...pageUpdates].map(([noteId, links]) => [
        shared.pages.get(noteId), { "system.links": links }
      ]).filter(([page]) => !!page);
      const applied = await commitSharedGraph({
        label: "anchor move",
        layout,
        layoutChanges: { [`system.cards.${page.id}.anchors`]: anchors },
        pageWrites,
        pages: [page, ...pageWrites.map(([target]) => target)]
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
      const refs = collectAnchorRefs(allSharedNoteList(shared));
      if (refs.get(page.id)?.has(message.anchorId)) return;
      await layout.update({ [`system.cards.${page.id}.anchors.-=${message.anchorId}`]: null });
      return;
}

export async function handleSetMainPinEnabled(shared, message, senderUserId) {
      if (!pinsEnabled()) return;
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page)) return;
      if (typeof message.enabled !== "boolean") return;
      const layout = layoutPage(shared);
      const originalCard = layout?.system.cards?.[page.id];
      if (!layout || !originalCard) return;
      const storedAttachment = page.system.attachment && typeof page.system.attachment === "object"
        ? deepClone(page.system.attachment) : {};
      const currentlyEnabled = resolveAttachment(page).mainPinEnabled !== false;
      const undoId = typeof message.undoId === "string" && message.undoId
        && message.undoId.length <= MAX_ANCHOR_ID_LENGTH
        ? message.undoId : foundry.utils.randomID();

      if (message.enabled) {
        const hasMain = originalCard.anchors?.main?.kind === "main";
        if (currentlyEnabled && hasMain) return; // already in the requested state
        if (!unlockedOrReject(page.id, senderUserId)) return;
        const anchors = ensureCanonicalMainAnchor(originalCard.anchors, page.system.authorId ?? senderUserId);
        const nextAttachment = { ...storedAttachment, mainPinEnabled: true };
        try {
          if (JSON.stringify(anchors) !== JSON.stringify(originalCard.anchors ?? {})) {
            await layout.update(anchorRestoreChanges(
              page.id, layout.system.cards?.[page.id]?.anchors, anchors));
          }
          if (!currentlyEnabled || page.system.attachment?.mainPinEnabled !== true) {
            await page.update({ "system.attachment": nextAttachment });
          }
        } catch (err) {
          await layout.update(anchorRestoreChanges(
            page.id, layout.system.cards?.[page.id]?.anchors, originalCard.anchors ?? {})).catch(() => {});
          await page.update(objectRestoreChanges(
            "system.attachment", page.system.attachment, storedAttachment)).catch(() => {});
          console.error("Journalinator: enabling the main pin failed", err);
        }
        return;
      }

      // Disabling is destructive for endpoint references: redistribute them atomically.
      const affected = mainPinAffectedLinks(shared, page.id);
      if (!currentlyEnabled && affected.length === 0) return; // already in the requested state
      const originalCards = layout.system.cards ?? {};
      // Validate every affected page/card before generating or writing anything. A trashed source
      // has no live layout card (delete stores it under `system.deleted.lastCard`); its links must
      // still be redistributed so restoring the note cannot reattach them to a disabled main.
      for (const item of affected) {
        if (!item.sourcePage.system.deleted && !originalCards[item.sourcePage.id]) return;
        if (item.sourceOnThis) {
          const targetPage = shared.pages.get(item.link.targetId);
          if (!isLiveSharedNotePage(targetPage) || !originalCards[targetPage.id]) return;
        }
      }
      const affectedIds = new Set([page.id]);
      for (const item of affected) {
        affectedIds.add(item.sourcePage.id);
        if (item.sourceOnThis) affectedIds.add(item.link.targetId);
        for (const entry of item.link.routeAnchors ?? []) {
          if (typeof entry?.noteId === "string" && entry.noteId) affectedIds.add(entry.noteId);
        }
      }
      if (!unlockedOrReject([...affectedIds], senderUserId)) return;

      const workingCards = deepClone(originalCards);
      const hubCard = workingCards[page.id];
      const hubBox = cardBox(page, hubCard);
      // The requesting canvas may know the real measured card size better than the stored card
      // (auto-sized compact/extended cards often have no width/height). Trust only w/h, clamp
      // them, and keep x/y/rotation server-authoritative.
      const clientBox = sanitizeProjectionBox(message.box);
      if (clientBox) {
        hubBox.w = clientBox.w;
        hubBox.h = clientBox.h;
      }
      const pageUpdates = new Map();
      for (const item of affected) {
        const current = pageUpdates.get(item.sourcePage.id) ?? [...(item.sourcePage.system.links ?? [])];
        const index = current.findIndex(link => link.id === item.link.id);
        if (index === -1) return;
        const next = { ...current[index] };
        if (item.routeOnThis) {
          // Route A pin-off policy: keep the original link, drop only the waypoint.
          next.routeAnchors = (next.routeAnchors ?? []).filter(entry =>
            routePinRef(entry) !== pinRef(page.id));
        }
        if (item.sourceOnThis) {
          const targetPage = shared.pages.get(next.targetId);
          const targetCard = workingCards[targetPage.id];
          const toward = endpointWorld(targetPage, targetCard, next, "target");
          const replacement = chooseRedistributionAnchor(hubCard, hubBox, toward, page, senderUserId);
          if (!replacement) return;
          if (item.sourcePage.id !== page.id && replacement.anchorId) {
            next.sourcePinRef = pinRef(page.id, replacement.anchorId);
          } else {
            if (next.sourcePinRef) next.sourcePinRef = "";
            next.sourceAnchorId = item.sourcePage.id === page.id ? replacement.anchorId : "";
          }
          if (item.sourcePage.id === page.id) next.sourcePoint = { x: replacement.anchor.x, y: replacement.anchor.y };
          if (item.sourcePage.id === page.id) next.sourceSide = anchorSide(replacement.anchor, hubBox);
          applyEndpointFallback(next, "target", targetPage, targetCard);
        }
        if (item.targetOnThis) {
          const sourceCard = workingCards[item.sourcePage.id]
            ?? item.sourcePage.system?.deleted?.lastCard ?? null;
          const toward = endpointWorld(item.sourcePage, sourceCard, next, "source");
          const replacement = chooseRedistributionAnchor(hubCard, hubBox, toward, page, senderUserId);
          if (!replacement) return;
          if (next.targetId !== page.id && replacement.anchorId) {
            next.targetPinRef = pinRef(page.id, replacement.anchorId);
          } else {
            if (next.targetPinRef) next.targetPinRef = "";
            next.targetAnchorId = next.targetId === page.id ? replacement.anchorId : "";
          }
          if (next.targetId === page.id) next.targetPoint = { x: replacement.anchor.x, y: replacement.anchor.y };
          if (next.targetId === page.id) next.targetSide = anchorSide(replacement.anchor, hubBox);
          applyEndpointFallback(next, "source", item.sourcePage, sourceCard);
        }
        current[index] = next;
        pageUpdates.set(item.sourcePage.id, current);
      }

      const anchorsChanged =
        JSON.stringify(hubCard.anchors ?? {}) !== JSON.stringify(originalCard.anchors ?? {});
      const stateNoteIds = new Set([page.id, ...pageUpdates.keys()]);
      // Re-check every note this transaction will rewrite. The earlier probe covers known link
      // endpoints; this closes the loop on the exact set of link/attachment documents written
      // below, so a lease on any affected source rejects the whole disable before any write.
      if (!unlockedOrReject([...stateNoteIds], senderUserId)) return;
      // Capture the raw stored attachment, not resolved defaults: a partial/legacy attachment
      // block must round-trip exactly on undo, including fields this phase does not understand.
      const beforeNotes = [...stateNoteIds].map(noteId => {
        const notePage = shared.pages.get(noteId);
        return {
          noteId,
          links: deepClone(notePage.system.links ?? []),
          ...rawAttachmentState(notePage)
        };
      });
      const beforeAnchors = deepClone(originalCard.anchors ?? {});
      const beforeCard = deepClone(originalCard);
      const nextAttachment = { ...storedAttachment, mainPinEnabled: false };

      try {
        for (const [noteId, nextLinks] of pageUpdates) {
          const notePage = shared.pages.get(noteId);
          const changes = { "system.links": nextLinks };
          if (noteId === page.id) changes["system.attachment"] = nextAttachment;
          await notePage.update(changes);
        }
        if (!pageUpdates.has(page.id)) {
          await page.update({ "system.attachment": nextAttachment });
        }
        if (anchorsChanged) {
          await layout.update(anchorRestoreChanges(
            page.id, layout.system.cards?.[page.id]?.anchors, hubCard.anchors));
        }
      } catch (err) {
        // Restore the exact captured shared state; no link may be lost or half-redistributed.
        for (const state of beforeNotes) {
          const notePage = shared.pages.get(state.noteId);
          await notePage?.update({
            "system.links": deepClone(state.links),
            ...attachmentRestoreChanges(state, notePage.system.attachment)
          }).catch(() => {});
        }
        await layout.update({
          [`system.cards.${page.id}`]: deepClone(beforeCard),
          ...anchorRestoreChanges(
            page.id, layout.system.cards?.[page.id]?.anchors, beforeCard.anchors ?? {})
        }).catch(() => {});
        console.error("Journalinator: disabling the main pin failed", err);
        return;
      }

      // Fingerprints of exactly what this transaction writes. Undo is allowed only while the
      // live links/attachment/anchors still match, so a later edit or re-enable cannot be
      // silently clobbered by a stale Ctrl+Z.
      const afterNotes = [...stateNoteIds].map(noteId => {
        const notePage = shared.pages.get(noteId);
        return {
          noteId,
          links: deepClone(notePage.system.links ?? []),
          ...rawAttachmentState(notePage)
        };
      });
      const afterAnchors = deepClone(layout.system.cards?.[page.id]?.anchors ?? {});
      rememberPinUndo(undoId, {
        requesterId: senderUserId,
        noteId: page.id,
        notes: beforeNotes,
        layout: [{ noteId: page.id, anchors: beforeAnchors }],
        after: { notes: afterNotes, anchors: afterAnchors }
      });
      // Acknowledge only after every write landed. The requester pushes its Ctrl+Z entry on this
      // message, so a failed/rolled-back operation never consumes an undo step.
      acknowledgeWriteApplied(senderUserId, { kind: "pin", undoId });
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
      if (entry.kind === "merge") return undoPinMerge(shared, layout, entry, message.undoId, senderUserId);
      if (!unlockedOrReject(entry.notes.map(state => state.noteId), senderUserId)) return;
      for (const state of entry.notes) {
        const notePage = shared.pages.get(state.noteId);
        // A trashed owner is still restorable state; its links were part of the transaction.
        if (!notePage || notePage.type !== `${MODULE_ID}.note`) return;
      }

      // Refuse a stale undo: if any link array, raw attachment or the hub anchor registry has
      // changed since the disable operation, restoring would erase a newer edit or reattach a
      // main pin the user explicitly re-enabled.
      const afterNotes = new Map((entry.after?.notes ?? []).map(state => [state.noteId, state]));
      for (const state of entry.notes) {
        const notePage = shared.pages.get(state.noteId);
        const after = afterNotes.get(state.noteId);
        const currentLinks = notePage.system.links ?? [];
        const currentAttachment = rawAttachmentState(notePage);
        if (!after
            || JSON.stringify(currentLinks) !== JSON.stringify(after.links)
            || currentAttachment.attachmentPresent !== after.attachmentPresent
            || JSON.stringify(currentAttachment.attachment) !== JSON.stringify(after.attachment)) {
          notifyUser(senderUserId, t("JN.Pin.UndoStale"));
          return;
        }
      }
      const card = layout.system.cards?.[entry.noteId];
      if (!card || JSON.stringify(card.anchors ?? {}) !== JSON.stringify(entry.after?.anchors ?? {})) {
        notifyUser(senderUserId, t("JN.Pin.UndoStale"));
        return;
      }

      const layoutChanges = {};
      for (const state of entry.layout) {
        Object.assign(layoutChanges, anchorRestoreChanges(
          state.noteId, layout.system.cards?.[state.noteId]?.anchors, state.anchors ?? {}));
      }
      const pageWrites = entry.notes.map(state => {
        const notePage = shared.pages.get(state.noteId);
        return [notePage, {
          "system.links": deepClone(state.links),
          ...attachmentRestoreChanges(state, notePage.system.attachment)
        }];
      });
      const applied = await commitSharedGraph({
        label: "pin undo",
        layout,
        layoutChanges,
        pageWrites,
        pages: entry.notes.map(state => shared.pages.get(state.noteId))
      });
      if (applied.ok) pinUndoEntries.delete(message.undoId);
      else notifyUser(senderUserId, applied.rolledBack
        ? t("JN.Pin.UndoStale")
        : t("JN.Notices.RollbackFailed"));
      return;
}
