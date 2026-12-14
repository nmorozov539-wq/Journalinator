/**
 * Narrow direct-mode pins and anchors.
 *
 * This module owns only the keyed layout writes for pins/anchors. It never replaces a whole
 * `anchors`, `pins` or `pinLinks` map and never snapshots/rolls back shared state: two clients
 * changing different anchors or different pins merge because they name different keys, and a
 * same-key write is last-write-wins (Foundry has no compare-and-set).
 *
 * Referenced main-pin redistribution, anchor-to-board conversion and cross-document merges
 * remain gated. Ordinary direct pin/anchor writes are reversible through direct canvas history.
 *
 * Every handler returns an explicit outcome:
 *   { type: "pinWrite", ok, status: "applied"|"partial"|"rejected", applied, failed, reason }
 * `applied`/`failed` are dotted layout paths. A normal keyed update is one Foundry document
 * update, so the ordinary outcomes are `applied` and `rejected`; `partial` is reported only when
 * a failed update can be observed to have landed some of its requested keys, never by writing a
 * rollback.
 */

import { collectAnchorRefs, validAnchorId } from "../anchors.mjs";
import { normalizePinLink, resolvePin, validPinPosition } from "../board-pins.mjs";
import { cardAnchor, freshAnchorId } from "../board/link-endpoints.mjs";
import { readLinks } from "../board/link-store.mjs";
import { linkProjections } from "../board/link-anchors.mjs";
import {
  endpointPinRef, pinAddress, readBoardPin, routePinRef
} from "../board/pin-merge.mjs";
import { validatedCreationAppearance } from "../appearance/creation-defaults.mjs";
import { MAX_CARD_ANCHORS } from "../presentation.mjs";
import {
  addMainAnchor, allSharedNoteList, cardBox, isLiveSharedNotePage, layoutPage, pinsEnabled,
  sharedWorldWritable, unlockedOrReject
} from "./core.mjs";
import { directFailureReason } from "./direct-persistence.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";

const MAX_PINS = 2000;
const MAX_PIN_LINKS = 4000;
const PIN_LINK_UPDATE_FIELDS = new Set([
  "color", "secondaryColor", "material", "thickness", "slack", "pattern", "ends"
]);
const ANCHORS_SUFFIX = "anchors";

/**
 * Referenced main pins still need a recoverable multi-note redistribution transaction.
 */
export const DIRECT_MAIN_PIN_UNSUPPORTED = "mainPinRedistributionRequiresTransaction";

function appliedOutcome(applied, extra = {}) {
  return {
    type: "pinWrite", ok: true, status: "applied",
    applied: [...applied], failed: [], reason: null, ...extra
  };
}

function rejectedOutcome(reason, { applied = [], failed = [], ...extra } = {}) {
  return {
    type: "pinWrite", ok: false, status: "rejected",
    applied: [...applied], failed: [...failed], reason, ...extra
  };
}

function partialOutcome(reason, applied, failed, extra = {}) {
  return {
    type: "pinWrite", ok: false, status: "partial",
    applied: [...applied], failed: [...failed], reason, ...extra
  };
}

/**
 * Reads a dotted path that ends in either a normal key or a Foundry `-=key` deletion marker.
 * Returns whether the parent exists and whether the named key is still present.
 */
function pathState(root, path) {
  const parts = path.split(".");
  const last = parts.pop();
  let node = root;
  for (const part of parts) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) {
      return { parent: null, key: null, present: false, value: undefined };
    }
    node = node[part];
  }
  if (!node || typeof node !== "object") {
    return { parent: null, key: null, present: false, value: undefined };
  }
  const key = last.startsWith("-=") ? last.slice(2) : last;
  return { parent: node, key, present: Object.hasOwn(node, key), value: node[key] };
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Paths whose requested final state is not observable on the document. */
function unmetChanges(layout, changes) {
  const unmet = [];
  for (const [path, value] of Object.entries(changes)) {
    const state = pathState(layout ?? {}, path);
    if (path.split(".").at(-1).startsWith("-=")) {
      if (state.present) unmet.push(path);
      continue;
    }
    if (!state.present || !sameValue(state.value, value)) unmet.push(path);
  }
  return unmet;
}

/**
 * Applies one keyed layout update and reports exactly what is observable.
 *
 * On success the document update is the acknowledgement. On failure we inspect the requested
 * paths only: no snapshot is restored and no unrelated key is written. This is how a caller can
 * tell `rejected` (nothing landed) from `partial` (some keys landed) without this module ever
 * owning a broad rollback.
 */
async function writeLayout(layout, changes) {
  const paths = Object.keys(changes);
  if (!paths.length) return appliedOutcome([]);
  let result;
  try {
    result = await layout.update(changes);
  } catch (error) {
    const unmet = unmetChanges(layout, changes);
    const landed = paths.filter(path => !unmet.includes(path));
    const reason = directFailureReason(error);
    if (!unmet.length) return appliedOutcome(paths, { recovered: true });
    if (!landed.length) return rejectedOutcome(reason, { failed: paths });
    return partialOutcome(reason, landed, unmet);
  }
  // A resolved update without its document is uncertain, not proof of a write.
  if (result === null || result === false) return rejectedOutcome("uncertain", { failed: paths });
  return appliedOutcome(paths);
}

function anchorRef(noteId, anchorId) {
  return `n:${noteId}:${anchorId}`;
}

function safePinMap(layout) {
  return layout?.system?.pins && typeof layout.system.pins === "object"
    ? layout.system.pins : {};
}

function safePinLinkMap(layout) {
  return layout?.system?.pinLinks && typeof layout.system.pinLinks === "object"
    ? layout.system.pinLinks : {};
}

function freshPinId(pins) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = foundry.utils.randomID();
    if (validAnchorId(id) && !Object.hasOwn(pins, id)) return id;
  }
  return null;
}

function freshPinLinkId(pinLinks) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = foundry.utils.randomID();
    if (validAnchorId(id) && !Object.hasOwn(pinLinks, id)) return id;
  }
  return null;
}

/** A note-link reference means the relay path (which rewrites links) must do the removal. */
function anchorReferencedByNoteLink(shared, noteId, anchorId) {
  return !!collectAnchorRefs(linkProjections(allSharedNoteList(shared))).get(noteId)?.has(anchorId);
}

function pinReferencedByNoteLink(shared, ref) {
  for (const page of allSharedNoteList(shared)) {
    for (const link of readLinks(page)) {
      if (endpointPinRef(link, page.id, "source") === ref
          || endpointPinRef(link, link.targetId, "target") === ref
          || (link.routeAnchors ?? []).some(entry => routePinRef(entry) === ref)) {
        return true;
      }
    }
  }
  return false;
}

/** Pin links whose source/target names this ref. Their ids are path-safe or the op rejects. */
function pinLinkIdsFor(layout, ref) {
  const ids = [];
  for (const [id, link] of Object.entries(safePinLinkMap(layout))) {
    if (link?.source !== ref && link?.target !== ref) continue;
    if (!validAnchorId(id)) return null;
    ids.push(id);
  }
  return ids;
}

function layoutContext(shared) {
  const layout = layoutPage(shared);
  if (!layout) return null;
  const live = new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage)
    .map(page => [page.id, page]));
  const cards = layout.system.cards ?? {};
  const boxes = new Map([...live].filter(([id]) => cards[id])
    .map(([id, page]) => [id, cardBox(page, cards[id])]));
  return { layout, live, boxes };
}

function pinEndpoints(layout, boxes, live, source, target) {
  if (typeof source !== "string" || typeof target !== "string" || source === target) return false;
  return !!readBoardPin(source, layout.system, live)
    && !!readBoardPin(target, layout.system, live)
    && !!resolvePin(source, layout.system, boxes)
    && !!resolvePin(target, layout.system, boxes);
}

/**
 * Add, move or remove one minor card anchor. Only `system.cards.<noteId>.anchors.<anchorId>...`
 * is written. The note-link point/side fallback is not refreshed here (link storage is a separate
 * ticket); anchor ids remain stable, so references stay valid.
 */
export async function handleDirectAddCardAnchor(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const noteId = message?.noteId;
  const page = shared.pages.get(noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(noteId) ? "noteNotLive" : "missingNote");
  }
  const targetId = page.id;
  if (message?.kind !== "minor") return rejectedOutcome("invalidAnchorKind");
  const { x, y } = message;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    return rejectedOutcome("invalidCoordinates");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout } = context;
  const card = layout.system.cards?.[targetId];
  if (!card) return rejectedOutcome("missingCard");
  const anchors = card.anchors ?? {};
  if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return rejectedOutcome("anchorLimit");
  let appearance;
  try {
    appearance = validatedCreationAppearance(message.appearance, { allowedCategories: ["pin"] });
  } catch {
    return rejectedOutcome("invalidAppearance");
  }
  const anchorId = freshAnchorId(anchors, () => foundry.utils.randomID());
  if (!validAnchorId(anchorId) || anchorId === "main") return rejectedOutcome("anchorIdUnavailable");
  const changes = {
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${anchorId}`]: {
      kind: "minor", x, y, createdBy: senderUserId,
      ...(appearance ? { appearance } : {})
    }
  };
  const write = await writeLayout(layout, changes);
  return write.ok
    ? { ...write, noteId: targetId, anchorId }
    : { ...write, noteId: targetId };
}

export async function handleDirectMoveCardAnchor(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const noteId = message?.noteId;
  const page = shared.pages.get(noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(noteId) ? "noteNotLive" : "missingNote");
  }
  const targetId = page.id;
  if (!validAnchorId(message?.anchorId)) return rejectedOutcome("invalidAnchorId");
  const { x, y } = message;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    return rejectedOutcome("invalidCoordinates");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout } = context;
  const card = layout.system.cards?.[targetId];
  if (!card) return rejectedOutcome("missingCard");
  const anchor = cardAnchor(card, message.anchorId);
  // The main pin is the note handle; moving it is card movement, not an anchor write.
  if (!anchor || anchor.kind !== "minor") return rejectedOutcome("notMinorAnchor");
  const changes = {
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${message.anchorId}.x`]: x,
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${message.anchorId}.y`]: y
  };
  const write = await writeLayout(layout, changes);
  return { ...write, noteId: targetId, anchorId: message.anchorId };
}

export async function handleDirectRemoveCardAnchor(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const noteId = message?.noteId;
  const page = shared.pages.get(noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(noteId) ? "noteNotLive" : "missingNote");
  }
  const targetId = page.id;
  if (!validAnchorId(message?.anchorId)) return rejectedOutcome("invalidAnchorId");
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout } = context;
  const card = layout.system.cards?.[targetId];
  if (!card) return rejectedOutcome("missingCard");
  const anchor = cardAnchor(card, message.anchorId);
  if (!anchor || anchor.kind !== "minor") return rejectedOutcome("notMinorAnchor");
  const ref = anchorRef(targetId, message.anchorId);
  // Note links are a separate ticket: removing an anchor they still name would leave a dangling
  // endpoint, so the relay owner of link storage must do that removal instead.
  if (anchorReferencedByNoteLink(shared, targetId, message.anchorId)) {
    return rejectedOutcome("anchorReferencedByNoteLink");
  }
  const linkIds = pinLinkIdsFor(layout, ref);
  if (linkIds === null) return rejectedOutcome("unsafePinLinkId");
  const changes = {
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.-=${message.anchorId}`]: null,
    ...Object.fromEntries(linkIds.map(id => [`system.pinLinks.-=${id}`, null]))
  };
  const write = await writeLayout(layout, changes);
  return { ...write, noteId: targetId, anchorId: message.anchorId, removedPinLinkIds: linkIds };
}

/**
 * Add/move/delete a loose board pin and connect/update/delete a pin link.
 *
 * Entries are always one key: `system.pins.<id>` / `system.pinLinks.<id>`. Deletion of a pin also
 * deletes the keyed pin links that reference it in the same document update; it never rewrites a
 * note link array. A pin or anchor that a note link still references is refused so the relay link
 * path remains the single owner of that cleanup.
 */
export async function handleDirectBoardPinAction(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const action = message?.action;
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    return rejectedOutcome("invalidAction");
  }
  const type = action.type;
  if (!["add", "move", "delete", "connect", "updateLink", "deleteLink"].includes(type)) {
    if (type === "merge") return rejectedOutcome("pinMergeUnsupportedDirect");
    return rejectedOutcome("unsupportedPinAction");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout, live, boxes } = context;

  if (type === "add") {
    // Only loose board pins are direct-safe. A note-attached board pin is the legacy conversion
    // shape and overlaps anchor/card ownership, which this ticket deliberately does not take on.
    if (action.noteId) return rejectedOutcome("attachedPinUnsupported");
    if (!validPinPosition("", action.x, action.y)) return rejectedOutcome("invalidCoordinates");
    const pins = safePinMap(layout);
    if (Object.keys(pins).length >= MAX_PINS) return rejectedOutcome("pinLimit");
    let appearance;
    try {
      appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["pin"] });
    } catch {
      return rejectedOutcome("invalidAppearance");
    }
    const pinId = freshPinId(pins);
    if (!pinId) return rejectedOutcome("pinIdUnavailable");
    const changes = {
      [`system.pins.${pinId}`]: {
        noteId: "", x: action.x, y: action.y, isDefault: false,
        createdBy: senderUserId, ...(appearance ? { appearance } : {})
      }
    };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, pinId } : write;
  }

  if (type === "connect") {
    if (!pinEndpoints(layout, boxes, live, action.source, action.target)) {
      return rejectedOutcome("invalidPinEndpoint");
    }
    const pinLinks = safePinLinkMap(layout);
    if (Object.keys(pinLinks).length >= MAX_PIN_LINKS) return rejectedOutcome("pinLinkLimit");
    const duplicate = Object.values(pinLinks).some(link =>
      (link.source === action.source && link.target === action.target)
      || (link.source === action.target && link.target === action.source));
    if (duplicate) return rejectedOutcome("duplicatePinLink");
    let appearance;
    try {
      appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["link"] });
    } catch {
      return rejectedOutcome("invalidAppearance");
    }
    const linkId = freshPinLinkId(pinLinks);
    if (!linkId) return rejectedOutcome("pinLinkIdUnavailable");
    const changes = {
      [`system.pinLinks.${linkId}`]: {
        ...normalizePinLink({ source: action.source, target: action.target }, action.style),
        ...(appearance ? { appearance } : {})
      }
    };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, linkId } : write;
  }

  if (type === "updateLink") {
    if (!validAnchorId(action.linkId)) return rejectedOutcome("invalidPinLinkId");
    const pinLinks = safePinLinkMap(layout);
    if (!Object.hasOwn(pinLinks, action.linkId)) return rejectedOutcome("missingPinLink");
    const link = pinLinks[action.linkId];
    if (!link || typeof link !== "object") return rejectedOutcome("invalidPinLink");
    // Both endpoints must still exist and be live before a cosmetic edit is accepted.
    if (!readBoardPin(link.source, layout.system, live)
        || !readBoardPin(link.target, layout.system, live)
        || !pinEndpoints(layout, boxes, live, link.source, link.target)) {
      return rejectedOutcome("invalidPinEndpoint");
    }
    const fields = action.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      return rejectedOutcome("invalidPinLinkFields");
    }
    if (Object.keys(fields).some(key => !PIN_LINK_UPDATE_FIELDS.has(key))) {
      return rejectedOutcome("invalidPinLinkFields");
    }
    const next = normalizePinLink(link, fields);
    const changes = {};
    for (const key of PIN_LINK_UPDATE_FIELDS) {
      if (!Object.hasOwn(next, key) || sameValue(next[key], link[key])) continue;
      changes[`system.pinLinks.${action.linkId}.${key}`] = next[key];
    }
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, linkId: action.linkId } : write;
  }

  if (type === "move") {
    const address = pinAddress(action.ref);
    if (!address?.pinId) {
      // Moving an `n:` anchor is handled by moveCardAnchor; converting it to a board pin rewrites
      // note links and is not part of this ticket.
      return rejectedOutcome(action.ref?.startsWith("n:")
        ? "pinConversionUnsupported" : "invalidPinRef");
    }
    if (action.noteId) return rejectedOutcome("attachedPinUnsupported");
    const pins = safePinMap(layout);
    const pin = Object.hasOwn(pins, address.pinId) ? pins[address.pinId] : null;
    if (!pin) return rejectedOutcome("missingPin");
    if (pin.isDefault) return rejectedOutcome("defaultPinNotMovable");
    if (pin.noteId) return rejectedOutcome("attachedPinUnsupported");
    if (!validPinPosition("", action.x, action.y)) return rejectedOutcome("invalidCoordinates");
    const changes = {
      [`system.pins.${address.pinId}.x`]: action.x,
      [`system.pins.${address.pinId}.y`]: action.y
    };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, pinId: address.pinId } : write;
  }

  if (type === "deleteLink") {
    if (!validAnchorId(action.linkId)) return rejectedOutcome("invalidPinLinkId");
    if (!Object.hasOwn(safePinLinkMap(layout), action.linkId)) {
      return rejectedOutcome("missingPinLink");
    }
    // Deleting the key is safe cleanup even if an endpoint was removed earlier; requiring the
    // endpoints to be live would make a dangling link impossible to remove.
    const changes = { [`system.pinLinks.-=${action.linkId}`]: null };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, linkId: action.linkId } : write;
  }

  // type === "delete"
  const ref = action.ref;
  const address = pinAddress(ref);
  if (!address?.pinId) {
    // Removing an anchor is a separate direct handler; conversion `n:` -> `p:` rewrites note
    // links and is not part of this ticket.
    return rejectedOutcome(ref?.startsWith("n:") ? "pinConversionUnsupported" : "invalidPinRef");
  }
  const pins = safePinMap(layout);
  const pin = Object.hasOwn(pins, address.pinId) ? pins[address.pinId] : null;
  if (!pin) return rejectedOutcome("missingPin");
  if (pin.isDefault) return rejectedOutcome("defaultPinUndeletable");
  if (pin.noteId) return rejectedOutcome("attachedPinUnsupported");
  if (pinReferencedByNoteLink(shared, ref)) return rejectedOutcome("pinReferencedByNoteLink");
  const linkIds = pinLinkIdsFor(layout, ref);
  if (linkIds === null) return rejectedOutcome("unsafePinLinkId");
  const changes = {
    [`system.pins.-=${address.pinId}`]: null,
    ...Object.fromEntries(linkIds.map(id => [`system.pinLinks.-=${id}`, null]))
  };
  const write = await writeLayout(layout, changes);
  return { ...write, pinId: address.pinId, removedPinLinkIds: linkIds };
}

/**
 * Toggle an unreferenced main pin. A referenced disable is refused before writing because
 * redistribution spans note-link owners and cannot be rolled back over a peer's later edit.
 */
export async function handleDirectSetMainPinEnabled(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const page = shared.pages.get(message?.noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(message?.noteId) ? "noteNotLive" : "missingNote");
  }
  if (typeof message?.enabled !== "boolean") return rejectedOutcome("invalidEnabled");
  const layout = layoutPage(shared);
  const card = layout?.system?.cards?.[page.id];
  if (!card) return rejectedOutcome("missingCard");
  if (!unlockedOrReject(page.id, senderUserId)) return rejectedOutcome("lockedNote");
  const ref = anchorRef(page.id, "main");
  const boardLinkIds = pinLinkIdsFor(layout, ref);
  if (boardLinkIds === null) return rejectedOutcome("unsafePinLinkId");
  if (!message.enabled && (pinReferencedByNoteLink(shared, ref)
      || boardLinkIds.length > 0)) {
    return rejectedOutcome(DIRECT_MAIN_PIN_UNSUPPORTED);
  }
  const paths = [];
  if (message.enabled && card.anchors?.main?.kind !== "main") {
    const minorCount = Object.values(card.anchors ?? {}).filter(anchor => anchor?.kind === "minor").length;
    if (minorCount >= MAX_CARD_ANCHORS) return rejectedOutcome("anchorCapacity");
    const main = addMainAnchor(card.anchors ?? {}, page.system.authorId ?? senderUserId).main;
    const path = `system.cards.${page.id}.anchors.main`;
    const layoutWrite = await writeLayout(layout, { [path]: main });
    if (!layoutWrite.ok) return layoutWrite;
    paths.push(path);
  }
  if (page.system.attachment?.mainPinEnabled !== message.enabled) {
    const path = "system.attachment.mainPinEnabled";
    const write = await commitDirectWrite({ pages: [[page, { [path]: message.enabled }]] });
    if (!write.ok) {
      return paths.length
        ? partialOutcome(write.failed?.reason ?? "writeFailed", paths, [path])
        : rejectedOutcome(write.failed?.reason ?? "writeFailed", { failed: [path] });
    }
    paths.push(path);
  }
  return appliedOutcome(paths, { noteId: page.id, enabled: message.enabled });
}

/** Documented, testable list of the direct pin surface. */
export function directPinCapabilities() {
  return {
    supported: [
      "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "boardPinAction",
      "setMainPinEnabled"
    ],
    refused: [
      DIRECT_MAIN_PIN_UNSUPPORTED, "pinMergeUnsupportedDirect", "pinConversionUnsupported",
      "attachedPinUnsupported", "undoPinChange"
    ]
  };
}
