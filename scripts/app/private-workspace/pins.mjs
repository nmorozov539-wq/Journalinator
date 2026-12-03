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
import { PrivateEditCoordinator, findPrivateCoordinator } from "../../private/private-session.mjs";
import { pageOf, pinsEnabled, save } from "./persistence.mjs";
import { box } from "./layout.mjs";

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

/** Another tab (or stale local lock) owns this private note's editor lock. */
export function noteLockedByOther(ws, noteId) {
  const page = pageOf(ws);
  if (!page || !noteId) return false;
  const existing = findPrivateCoordinator(page.id, noteId);
  const coordinator = existing ?? new PrivateEditCoordinator({
    worldId: game.world?.id ?? "",
    userId: game.user?.id ?? "",
    workspacePageId: page.id,
    noteId
  });
  let state;
  try {
    state = coordinator.state();
  } finally {
    if (!existing) {
      try { coordinator.dispose(); } catch { /* listener cleanup is best effort */ }
    }
  }
  return !!state?.held && !state?.byUs;
}

/**
 * True when any private link (including a trashed note's link, which returns on restore)
 * references this note's canonical main anchor as an endpoint or route waypoint.
 */
function mainPinReferenced(noteId, data) {
  if (!data || !noteId) return false;
  const owners = [
    ...Object.values(data.notes ?? {}),
    ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
  ];
  for (const note of owners) {
    for (const link of note.links ?? []) {
      const ref = `n:${noteId}:main`;
      if (endpointPinRef(link, note.id, "source") === ref
          || endpointPinRef(link, link.targetId, "target") === ref
          || link.routeAnchors?.some(entry => routePinRef(entry) === ref)) return true;
    }
  }
  const mainRef = `n:${noteId}:main`;
  for (const link of Object.values(data.layout?.pinLinks ?? {})) {
    if (link.source === mainRef || link.target === mainRef) return true;
  }
  return false;
}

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
  let undo;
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
    const attachment = from.main ? structuredClone(live.get(from.noteId).attachment) : undefined;
    if (from.pinId) delete layout.pins[from.pinId];
    else if (!from.main) delete layout.cards[from.noteId].anchors[from.anchorId];
    else live.get(from.noteId).attachment = { ...attachment, mainPinEnabled: false };
    for (const [id, { after }] of links) owners.get(id).links = after;
    for (const [id, { after }] of pinLinks) {
      if (after) layout.pinLinks[id] = after;
      else delete layout.pinLinks[id];
    }
    undo = {
      kind: "pinMerge", from: structuredClone(from), owners: plan.owners,
      attachment, links: structuredClone(links), pinLinks: structuredClone(pinLinks)
    };
    ws.history.push(undo);
  });
  if (!ok) {
    if (undo) ws.history = ws.history.filter(entry => entry !== undo);
    return false;
  }
  while (ws.history.length > 20) ws.history.shift();
  return true;
}

export async function undoPinMerge(ws, entry) {
  const { from, attachment, links, pinLinks } = entry;
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  let stale = false;
  const ok = await save(ws, data => {
    if (entry.owners.some(id => noteLockedByOther(ws, id))) return false;
    const { layout } = data;
    const owners = pinMergeNotes(data);
    const sourceCard = from.pinId ? null : layout.cards?.[from.noteId];
    const sourceNote = from.main ? data.notes[from.noteId] : null;
    if ((from.pinId && (layout.pins?.[from.pinId] || (from.noteId && !data.notes[from.noteId])))
        || (!from.pinId && !sourceCard)
        || (!from.main && sourceCard?.anchors?.[from.anchorId])
        || (from.main && (!sourceNote || !same(sourceCard.anchors?.[from.anchorId], from.value)
          || !same(sourceNote.attachment, { ...attachment, mainPinEnabled: false })))
        || [...links].some(([id, state]) => !same(owners.get(id)?.links, state.after))
        || [...pinLinks].some(([id, state]) => !same(layout.pinLinks?.[id] ?? null, state.after))) {
      stale = true;
      return false;
    }
    if (from.pinId) layout.pins[from.pinId] = from.value;
    else if (!from.main) sourceCard.anchors[from.anchorId] = from.value;
    else if (attachment === undefined) delete sourceNote.attachment;
    else sourceNote.attachment = attachment;
    for (const [id, { before }] of links) owners.get(id).links = before;
    for (const [id, { before }] of pinLinks) layout.pinLinks[id] = before;
  });
  if (ok && ws.history.at(-1) === entry) ws.history.pop();
  if (stale) ui.notifications?.warn(t("JN.Pin.UndoStale"));
  return ok;
}

export async function boardPinAction(ws, action) {
  if (!pinsEnabled() || !ws.workspace) return false;
  if (action?.type === "merge") return mergePins(ws, action);
  if (!["add", "move", "connect", "delete", "updateLink", "deleteLink"].includes(action?.type)) return false;
  let appearance = null;
  if (action.type === "add" || action.type === "connect") {
    const category = action.type === "add" ? "pin" : "link";
    try {
      appearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.(category),
        { allowedCategories: [category] });
    } catch { return false; }
  }
  return save(ws, data => {
    const layout = data.layout;
    layout.pins ??= {};
    layout.pinLinks ??= {};
    const boxes = new Map(Object.entries(layout.cards).map(([id, card]) => [
      id, box(ws, card, data.notes[id])
    ]));
    if (action.type === "add") {
      if (action.noteId && !layout.cards[action.noteId]) return false;
      if (action.noteId && noteLockedByOther(ws, action.noteId)) return false;
      if (!validPinPosition(action.noteId, action.x, action.y)) return false;
      if (Object.keys(layout.pins).length >= 2000) return false;
      const id = foundry.utils.randomID();
      layout.pins[id] = { noteId: action.noteId ?? "", x: action.x, y: action.y,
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
        ...normalizePinLink({ source: action.source, target: action.target }, action.style),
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
      isDefault: false,
      ...(convertedCreator ? { createdBy: convertedCreator } : {}),
      ...(layout.pins[id]?.appearance ? {} : (convertedAppearance ? { appearance: convertedAppearance } : {}))
    };
  });
}

export async function setMainPinEnabled(ws, noteId, enabled) {
  if (typeof enabled !== "boolean" || !ws.workspace?.notes?.[noteId]) return false;
  if (!pinsEnabled() || noteLockedByOther(ws, noteId)) return false;
  // Private workspaces have no link-redistribution engine. Disabling while links still point
  // at `main` would leave them dangling forever, so this remains a shared-canvas-only action;
  // the editor qualifies the toggle instead of pretending it works here.
  if (!enabled && mainPinReferenced(noteId, ws.workspace)) {
    ui.notifications?.warn(t("JN.Pin.PrivateSharedOnly"));
    return false;
  }
  return ws.updateNote(noteId, { attachment: { mainPinEnabled: enabled } });
}
