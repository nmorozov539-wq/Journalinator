/**
 * Private board pin actions, pin refs and the main-pin policy.
 *
 * Uses the local coordinator for lock checks (never GM socket authority) and the one
 * `save` CAS seam for every batch. Pin conversion/deletion keeps link and pin-link
 * references in the same transaction.
 */
import { endpointPinRef, planPinMerge, readBoardPin, removePinWaypoints, retargetLinkPin, routePinRef } from "../../board/pin-merge.mjs";
import { validAnchorId } from "../../anchors.mjs";
import { boardPinRef, normalizePinLink, resolvePin, validPinPosition } from "../../board-pins.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import { t } from "../../i18n.mjs";
import { placeNewMember, resolvePlacement } from "../../visual-boards.mjs";
import { pageOf, pinsEnabled, save } from "./persistence.mjs";
import { allocatePathIds, planPinPath } from "../../board/pin-path.mjs";
import { noteLockedByOther } from "./persistence.mjs";
import { box } from "./layout.mjs";

export { noteLockedByOther } from "./persistence.mjs";

/** Note id named by a private pin ref (`p:pinId` or `n:noteId:anchorId`). */
function pinRefNoteId(ws, ref, data = ws.workspace) {
  if (typeof ref !== "string") return "";
  if (ref.startsWith("p:")) {
    return data?.layout?.pins?.[ref.slice(2)]?.noteId ?? "";
  }
  if (ref.startsWith("n:")) {
    const split = ref.indexOf(":", 2);
    return split > 0 ? ref.slice(2, split) : "";
  }
  return "";
}

/**
 * True when any private link (including a trashed note's link, which returns on restore)
 * references this note's canonical main anchor as an endpoint or route waypoint.
 */
/**
 * One all-or-nothing private pin batch delete. Every ref is validated (existence, owner,
 * minor-only anchor, live note) before the single workspace save mutates anything.
 */
export async function deletePins(ws, refs) {
  if (!pinsEnabled()) return false;
  if (!ws.workspace || !Array.isArray(refs) || !refs.length || refs.length > 2000) return false;
  const layout = ws.workspace.layout ?? {};
  const pins = layout.pins ?? {};
  const seen = new Set();
  const removals = [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref || seen.has(ref)) return false;
    seen.add(ref);
    if (ref.startsWith("p:")) {
      const id = ref.slice(2);
      const pin = pins[id];
      if (!validAnchorId(id) || !pin || pin.isDefault) return false;
      if (pin.noteId && !ws.workspace.notes?.[pin.noteId]) return false;
      removals.push({ ref, kind: "p", id, ownerId: pin.noteId ?? "" });
    } else if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      if (split < 0) return false;
      const ownerId = ref.slice(2, split), anchorId = ref.slice(split + 1);
      const anchor = layout.cards?.[ownerId]?.anchors?.[anchorId];
      if (!ws.workspace.notes?.[ownerId] || !validAnchorId(anchorId)
          || anchor?.kind !== "minor") return false;
      removals.push({ ref, kind: "n", ownerId, anchorId });
    } else return false;
  }
  const owners = new Set(removals.map(rem => rem.ownerId).filter(Boolean));
  // Any note whose links/pin-links change is part of the lock set, mirroring the shared path.
  for (const note of pinMergeNotes(ws.workspace).values()) {
    if ((note.links ?? []).some(link =>
      seen.has(endpointPinRef(link, note.id, "source"))
      || seen.has(endpointPinRef(link, link.targetId, "target"))
      || link.routeAnchors?.some(entry => seen.has(routePinRef(entry))))) owners.add(note.id);
  }
  for (const link of Object.values(ws.workspace.layout?.pinLinks ?? {})) {
    if (!seen.has(link.source) && !seen.has(link.target)) continue;
    for (const ref of [link.source, link.target]) {
      const noteId = pinRefNoteId(ws, ref);
      if (noteId && ws.workspace.notes?.[noteId]) owners.add(noteId);
    }
  }
  if ([...owners].some(id => noteLockedByOther(ws, id))) return false;
  return save(ws, data => {
    // Re-validate against the cloned workspace before the first mutation.
    for (const rem of removals) {
      if (rem.kind === "p") {
        if (!data.layout.pins?.[rem.id] || data.layout.pins[rem.id].isDefault) return false;
      } else if (data.layout.cards?.[rem.ownerId]?.anchors?.[rem.anchorId]?.kind !== "minor") return false;
    }
    for (const rem of removals) {
      if (rem.kind === "p") {
        delete data.layout.pins[rem.id];
        continue;
      }
      delete data.layout.cards[rem.ownerId].anchors[rem.anchorId];
    }
    for (const [id, link] of Object.entries(data.layout.pinLinks ?? {})) {
      if (seen.has(link.source) || seen.has(link.target)) delete data.layout.pinLinks[id];
    }
    for (const note of pinMergeNotes(data).values()) {
      note.links = (note.links ?? []).filter(link =>
        !seen.has(endpointPinRef(link, note.id, "source"))
        && !seen.has(endpointPinRef(link, link.targetId, "target"))
      ).map(link => removePinWaypoints(link, seen));
    }
  });
}

function pinMergeNotes(data) {
  return new Map([
    ...(data.trash ?? []).filter(entry => entry?.note?.id).map(entry => [entry.note.id, entry.note]),
    ...Object.entries(data.notes)
  ]);
}

async function mergePins(ws, action) {
  const ok = await save(ws, data => {
    const { layout } = data;
    const owners = pinMergeNotes(data);
    const live = new Map(Object.entries(data.notes));
    const boxes = new Map(Object.entries(layout.cards).map(([id, card]) => [id, box(ws, card, live.get(id))]));
    const { source, target } = action;
    if (!resolvePin(source, layout, boxes) || !resolvePin(target, layout, boxes)) return false;
    const plan = planPinMerge({
      layout, live, source, target, notes: new Map([...owners].map(([id, note]) => [id, note.links ?? []]))
    });
    if (!plan || plan.owners.some(id => noteLockedByOther(ws, id))) return false;
    const { from, links, pinLinks } = plan;
    if (from.pinId) delete layout.pins[from.pinId];
    else delete layout.cards[from.noteId].anchors[from.anchorId];
    for (const [id, { after }] of links) owners.get(id).links = after;
    for (const [id, { after }] of pinLinks) {
      if (after) layout.pinLinks[id] = after;
      else delete layout.pinLinks[id];
    }
  });
  if (!ok) {
    return false;
  }
  return true;
}

export async function boardPinAction(ws, action) {
  if (!pinsEnabled() || !ws.workspace) return false;
  if (action?.type === "merge") return mergePins(ws, action);
  if (!["add", "move", "connect", "delete", "updateLink", "deleteLink", "path"].includes(action?.type)) return false;
  let appearance = null;
  let pinAppearance = null;
  if (action.type === "add") {
    try {
      appearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.("pin"),
        { allowedCategories: ["pin"] });
    } catch { return false; }
  } else if (action.type === "connect" || action.type === "path") {
    try {
      appearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.("link"),
        { allowedCategories: ["link"] });
      if (action.type === "path") {
        pinAppearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.("pin"),
          { allowedCategories: ["pin"] });
      }
    } catch { return false; }
  }
  return save(ws, data => {
    const layout = data.layout;
    layout.pins ??= {};
    layout.pinLinks ??= {};
    const boxes = new Map(Object.entries(layout.cards).map(([id, card]) => [
      id, box(ws, card, data.notes[id])
    ]));
    if (action.type === "path") {
      const specs = Array.isArray(action.pins) ? action.pins : [];
      const sourceRef = typeof action.sourceRef === "string" ? action.sourceRef : "";
      const targetRef = typeof action.targetRef === "string" ? action.targetRef : "";
      const linkCount = Math.max(0, (sourceRef ? 1 : 0) + specs.length + (targetRef ? 1 : 0) - 1);
      const ids = allocatePathIds(layout, { pins: specs.length, links: linkCount });
      if (!ids) return false;
      const plan = planPinPath({
        system: layout, live: new Map(Object.entries(data.notes)), boxes, action,
        pinIds: ids.pinIds, linkIds: ids.linkIds,
        appearance, pinAppearance, authorId: game.user.id
      });
      if (!plan.ok) return false;
      if (plan.lockNotes.some(id => noteLockedByOther(ws, id))) return false;
      Object.assign(layout.pins, plan.pins);
      Object.assign(layout.pinLinks, plan.pinLinks);
      return;
    }
    if (action.type === "add") {
      if (action.noteId && !layout.cards[action.noteId]) return false;
      if (action.noteId && noteLockedByOther(ws, action.noteId)) return false;
      if (!validPinPosition(action.noteId, action.x, action.y)) return false;
      const boardId = action.noteId ? null
        : placeNewMember(layout.subBoards, action, "pins", action.boardId);
      if (!action.noteId && !boardId) throw new Error(t("JN.Board.ChooseDestination"));
      if (Object.keys(layout.pins).length >= 2000) return false;
      const id = foundry.utils.randomID();
      layout.pins[id] = { noteId: action.noteId ?? "", x: action.x, y: action.y,
        ...(boardId ? { boardId } : {}),
        isDefault: false, createdBy: game.user.id, ...(appearance ? { appearance } : {}) };
      return;
    }
    if (action.type === "connect") {
      const live = new Map(Object.entries(data.notes));
      if (action.source === action.target
          || !readBoardPin(action.source, layout, live) || !readBoardPin(action.target, layout, live)
          || !resolvePin(action.source, layout, boxes)
          || !resolvePin(action.target, layout, boxes)) return false;
      const connectOwners = [
        pinRefNoteId(ws, action.source, data), pinRefNoteId(ws, action.target, data)
      ].filter(Boolean);
      if ([...new Set(connectOwners)].some(id => noteLockedByOther(ws, id))) return false;
      if (Object.values(layout.pinLinks).some(link => link.source === action.source
          && link.target === action.target || link.source === action.target
          && link.target === action.source)) return false;
      if (Object.keys(layout.pinLinks).length >= 4000) return false;
      layout.pinLinks[foundry.utils.randomID()] = {
        ...normalizePinLink({ source: action.source, target: action.target,
          createdBy: game.user.id }, action.style),
        ...(appearance ? { appearance } : {})
      };
      return;
    }
    if (action.type === "updateLink" || action.type === "deleteLink") {
      if (!validAnchorId(action.linkId) || !Object.hasOwn(layout.pinLinks, action.linkId)) return false;
      const link = layout.pinLinks[action.linkId];
      for (const ref of [link.source, link.target]) {
        const owner = pinRefNoteId(ws, ref);
        if (owner && noteLockedByOther(ws, owner)) return false;
      }
      if (action.type === "deleteLink") delete layout.pinLinks[action.linkId];
      else layout.pinLinks[action.linkId] = normalizePinLink(layout.pinLinks[action.linkId], action.fields);
      return;
    }
    if (action.type === "delete") {
      const ref = action.ref;
      if (typeof ref !== "string" || ref.length > 200) return false;
      let oldNoteId = "", anchorId = "";
      if (ref.startsWith("p:")) {
        const id = ref.slice(2);
        if (!validAnchorId(id) || !Object.hasOwn(layout.pins, id)
            || layout.pins[id].isDefault) return false;
        if (layout.pins[id].noteId && noteLockedByOther(ws, layout.pins[id].noteId)) return false;
        delete layout.pins[id];
      } else if (ref.startsWith("n:")) {
        const split = ref.indexOf(":", 2);
        if (split < 0) return false;
        oldNoteId = ref.slice(2, split);
        anchorId = ref.slice(split + 1);
        if (!ws.workspace.notes?.[oldNoteId] || !validAnchorId(anchorId)
            || noteLockedByOther(ws, oldNoteId)) return false;
        const anchors = layout.cards[oldNoteId]?.anchors;
        if (anchors?.[anchorId]?.kind !== "minor") return false;
        delete anchors[anchorId];
      } else return false;
      const cleanupOwners = pinMergeNotes(data);
      const affected = new Set(oldNoteId ? [oldNoteId] : []);
      const removed = new Set([ref]);
      for (const note of cleanupOwners.values()) {
        const links = note.links ?? [];
        const changed = links.filter(link => endpointPinRef(link, note.id, "source") !== ref
          && endpointPinRef(link, link.targetId, "target") !== ref
        ).map(link => removePinWaypoints(link, removed));
        if (changed.length !== links.length || changed.some((link, index) => link !== links[index])) {
          affected.add(note.id);
          note.links = changed;
        }
      }
      for (const link of Object.values(layout.pinLinks)) {
        if (link.source !== ref && link.target !== ref) continue;
        for (const endpoint of [link.source, link.target]) {
          const owner = pinRefNoteId(ws, endpoint, data);
          if (owner) affected.add(owner);
        }
      }
      if ([...affected].some(id => noteLockedByOther(ws, id))) return false;
      for (const [id, link] of Object.entries(layout.pinLinks)) {
        if (link.source === ref || link.target === ref) delete layout.pinLinks[id];
      }
      return;
    }
    if (action.noteId && !layout.cards[action.noteId]) return false;
    if (action.noteId && noteLockedByOther(ws, action.noteId)) return false;
    if (!validPinPosition(action.noteId, action.x, action.y)) return false;
    const boardId = action.noteId ? null
      : resolvePlacement(layout.subBoards, action,
        action.ref?.startsWith("p:") ? layout.pins?.[action.ref.slice(2)]?.boardId : null,
        action.boardId);
    if (!action.noteId && !boardId) throw new Error(t("JN.Board.ChooseDestination"));
    const ref = action.ref;
    const previousOwner = pinRefNoteId(ws, ref, data);
    if (previousOwner && noteLockedByOther(ws, previousOwner)) return false;
    let id = ref?.startsWith("p:") ? ref.slice(2) : "";
    let convertedAppearance = null;
    let convertedCreator = null;
    if (!id && ref?.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      if (split < 0) return false;
      const oldNoteId = ref.slice(2, split), anchorId = ref.slice(split + 1);
      if (!data.notes?.[oldNoteId] || !validAnchorId(anchorId)
          || noteLockedByOther(ws, oldNoteId)) return false;
      const card = layout.cards[oldNoteId], anchor = card?.anchors?.[anchorId];
      if (!anchor || anchor.kind !== "minor") return false;
      convertedCreator = anchor.createdBy || data.notes[oldNoteId]?.authorId || game.user.id;
      convertedAppearance = anchor.appearance && typeof anchor.appearance === "object"
        ? JSON.parse(JSON.stringify(anchor.appearance)) : null;
      if (Object.keys(layout.pins).length >= 2000) return false;
      id = foundry.utils.randomID();
      delete card.anchors[anchorId];
      const newRef = boardPinRef(id);
      const affected = new Set([oldNoteId]);
      for (const note of pinMergeNotes(data).values()) {
        const links = note.links ?? [];
        const changed = links.map(link => retargetLinkPin(link, note.id, ref, newRef));
        if (changed.some((link, index) => link !== links[index])) {
          affected.add(note.id);
          note.links = changed;
        }
      }
      for (const link of Object.values(layout.pinLinks)) {
        if (link.source !== ref && link.target !== ref) continue;
        for (const endpoint of [link.source, link.target]) {
          const owner = pinRefNoteId(ws, endpoint, data);
          if (owner) affected.add(owner);
        }
      }
      if ([...affected].some(owner => noteLockedByOther(ws, owner))) return false;
      for (const link of Object.values(layout.pinLinks)) {
        if (link.source === ref) link.source = newRef;
        if (link.target === ref) link.target = newRef;
      }
    } else if (!validAnchorId(id) || !Object.hasOwn(layout.pins, id)) return false;
    layout.pins[id] = {
      ...(layout.pins[id] ?? {}), noteId: action.noteId ?? "", x: action.x, y: action.y,
      ...(boardId ? { boardId } : {}),
      isDefault: false,
      ...(convertedCreator ? { createdBy: convertedCreator } : {}),
      ...(layout.pins[id]?.appearance ? {} : (convertedAppearance ? { appearance: convertedAppearance } : {}))
    };
    if (action.noteId) delete layout.pins[id].boardId;
  });
}
