import { validAnchorId } from "../anchors.mjs";
import { pinRef } from "../board-pins.mjs";
import { resolveAttachment } from "../presentation.mjs";
import { isSafeObjectKey, own } from "./keys.mjs";

export function pinAddress(ref) {
  if (typeof ref !== "string" || ref.length > 200) return null;
  const [kind, id, anchor, extra] = ref.split(":");
  if (kind === "p" && anchor === undefined && validAnchorId(id)) return { pinId: id };
  if (kind === "n" && extra === undefined && isSafeObjectKey(id) && validAnchorId(anchor)) {
    return { noteId: id, anchorId: anchor };
  }
  return null;
}

export function readBoardPin(ref, layout, live) {
  const address = pinAddress(ref);
  if (!address) return null;
  if (address.pinId) {
    const pin = own(layout.pins, address.pinId);
    if (!pin || (pin.noteId && !live.has(pin.noteId))) return null;
    return { ...address, noteId: pin.noteId || "", value: pin };
  }
  const note = live.get(address.noteId);
  const anchor = own(own(layout.cards, address.noteId)?.anchors, address.anchorId);
  if (!note || !anchor || (anchor.kind !== "main" && anchor.kind !== "minor")) return null;
  if (anchor.kind === "main" && !resolveAttachment(note).mainPinEnabled) return null;
  return { ...address, main: anchor.kind === "main", value: anchor };
}

export function endpointPinRef(link, noteId, prefix) {
  return link[`${prefix}PinRef`] || (link[`${prefix}AnchorId`]
    ? pinRef(noteId, link[`${prefix}AnchorId`]) : "");
}

export function routePinRef(entry) {
  return entry?.pinRef || (entry?.noteId && entry.anchorId ? pinRef(entry.noteId, entry.anchorId) : "");
}

export function removePinWaypoints(link, removed) {
  if (!link.routeAnchors?.some(entry => removed.has(routePinRef(entry)))) return link;
  return { ...link, routeAnchors: link.routeAnchors.filter(entry => !removed.has(routePinRef(entry))) };
}

export function retargetLinkPin(link, ownerId, source, target) {
  const changes = {};
  if (endpointPinRef(link, ownerId, "source") === source) {
    changes.sourcePinRef = target;
    changes.sourceAnchorId = "";
  }
  if (endpointPinRef(link, link.targetId, "target") === source) {
    changes.targetPinRef = target;
    changes.targetAnchorId = "";
  }
  if (link.routeAnchors?.some(entry => routePinRef(entry) === source)) {
    changes.routeAnchors = link.routeAnchors.map(entry =>
      routePinRef(entry) === source ? { ...entry, pinRef: target } : entry);
  }
  return Object.keys(changes).length ? { ...link, ...changes } : link;
}

/** Build only the graph changes owned by this merge. Callers validate and persist them together. */
export function planPinMerge({ layout, live, notes, source, target }) {
  if (source === target) return null;
  const from = readBoardPin(source, layout, live);
  const to = readBoardPin(target, layout, live);
  if (!from || !to || from.main || (from.pinId && from.value.isDefault)) return null;

  const owners = new Set([from.noteId, to.noteId].filter(Boolean));
  const links = new Map();
  const pinLinks = new Map();
  for (const [id, link] of Object.entries(layout.pinLinks ?? {})) {
    if (!validAnchorId(id) || (link.source !== source && link.target !== source)) continue;
    const start = link.source === source ? target : link.source;
    const end = link.target === source ? target : link.target;
    for (const ref of [start, end]) {
      const owner = readBoardPin(ref, layout, live)?.noteId;
      if (owner) owners.add(owner);
    }
    pinLinks.set(id, { before: link, after: start === end ? null : { ...link, source: start, target: end } });
  }
  const afterByOwner = new Map([...notes.keys()].map(id => [id, []]));
  const usedIds = new Map([...notes].map(([id,list]) => [id,new Set(list.map(link=>link.id))]));
  for (const [id, original] of notes) for (const link of original) {
    const sourceMoves = endpointPinRef(link,id,'source') === source;
    const targetMoves = endpointPinRef(link,link.targetId,'target') === source;
    let next = retargetLinkPin(link,id,source,target);
    const owner = sourceMoves && to.noteId && live.has(id) ? to.noteId : id;
    if (targetMoves && to.noteId) next = { ...next,targetId:to.noteId };
    if (!afterByOwner.has(owner)) return null;
    if (owner !== id) {
      // Link ids are scoped to a note. Keep both links if the destination already uses this id.
      const ids = usedIds.get(owner);
      if (ids.has(next.id)) {
        const base = validAnchorId(next.id) ? next.id.slice(0,70) : 'link';
        let index = 1, fresh;
        do { fresh = `${base}_merge${index++}`; } while (ids.has(fresh));
        next = { ...next,id:fresh };
      }
      ids.add(next.id);
    }
    if (next !== link || owner !== id) {
      owners.add(id); owners.add(owner);
      if (link.targetId) owners.add(link.targetId);
      if (next.targetId) owners.add(next.targetId);
    }
    if (next !== link && isCollapsedPinThread(next,owner)) continue;
    afterByOwner.get(owner).push(next);
  }
  for (const [id,after] of afterByOwner) {
    const before = notes.get(id);
    if (after.length !== before.length || after.some((link,index)=>link!==before[index])) {
      links.set(id,{before,after}); owners.add(id);
    }
  }

  return { from, to, owners: [...owners].filter(Boolean), links, pinLinks };
}

export function isCollapsedPinThread(link, sourceId) {
  const source = endpointPinRef(link, sourceId, "source");
  return !!source && source === endpointPinRef(link, link.targetId, "target")
    && !link.pins?.length
    && !(link.routeAnchors ?? []).some(entry => routePinRef(entry) !== source);
}
