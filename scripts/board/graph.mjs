/**
 * Pure note-graph dependency rules shared by the shared socket and the private workspace.
 *
 * A note owns its card, attached labels/stamps, attached board pins and the pin-links that
 * reference those pins or card anchors. Surviving notes also carry links and route waypoints
 * that can point at a deleted note. These helpers only compute ids/updates; persistence stays
 * with each board's adapter.
 */
import { isSafeObjectKey } from "./keys.mjs";
import { removeRouteWaypointsFor } from "../route-notes.mjs";

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function copyRouteAnchors(value) {
  return Array.isArray(value) ? value.map(entry => (isObject(entry) ? { ...entry } : entry)) : value;
}

function refNoteId(ref) {
  if (typeof ref !== "string" || !ref.startsWith("n:")) return null;
  const split = ref.indexOf(":", 2);
  return split > 0 ? ref.slice(2, split) : null;
}

function refPinId(ref) {
  if (typeof ref !== "string" || !ref.startsWith("p:")) return null;
  return ref.slice(2) || null;
}

/**
 * Layout ids that belong to the deleted notes.
 *
 * @param {Object} layout stored layout system (`cards`, `labels`, `pins`, `pinLinks`)
 * @param {Iterable<string>} noteIds notes being deleted (soft or permanent)
 * @returns {{labels:string[], pins:string[], pinLinks:string[]}}
 */
export function layoutDependencies(layout, noteIds) {
  const deleted = new Set(noteIds ?? []);
  const labels = [];
  const pins = [];
  for (const [id, label] of Object.entries(layout?.labels ?? {})) {
    if (deleted.has(label?.noteId)) labels.push(id);
  }
  for (const [id, pin] of Object.entries(layout?.pins ?? {})) {
    if (deleted.has(pin?.noteId)) pins.push(id);
  }
  const pinSet = new Set(pins);
  const pinLinks = [];
  for (const [id, link] of Object.entries(layout?.pinLinks ?? {})) {
    if (!isObject(link)) continue;
    const refs = [link.source, link.target];
    const touches = refs.some(ref => {
      const pinId = refPinId(ref);
      if (pinId && pinSet.has(pinId)) return true;
      const noteId = refNoteId(ref);
      return !!noteId && deleted.has(noteId);
    });
    if (touches) pinLinks.push(id);
  }
  return { labels, pins, pinLinks };
}

/** A surviving note's links with references to deleted notes, waypoints or pins removed. */
export function pruneNoteLinks(note, noteIds, removedPinIds = null) {
  const links = Array.isArray(note?.links) ? note.links : [];
  const deleted = new Set(noteIds ?? []);
  const removedPins = removedPinIds instanceof Set ? removedPinIds : new Set(removedPinIds ?? []);
  const kept = [];
  let changed = false;
  for (const link of links) {
    if (!isObject(link)) { changed = true; continue; }
    if (deleted.has(link.targetId) || deleted.has(link.sourceId)
        || removedPins.has(link.sourcePinRef) || removedPins.has(link.targetPinRef)) {
      changed = true;
      continue;
    }
    const routeAnchors = Array.isArray(link.routeAnchors)
      ? link.routeAnchors.filter(anchor => !deleted.has(anchor?.noteId))
      : link.routeAnchors;
    if (Array.isArray(link.routeAnchors) && routeAnchors.length !== link.routeAnchors.length) {
      kept.push({ ...link, routeAnchors });
      changed = true;
    } else {
      kept.push(link);
    }
  }
  return { links: kept, changed };
}

/**
 * Projected-link route cleanup for one note.
 *
 * The caller passes `note.links` as a `readLinks()` projection. The result keeps the pure array
 * shape for compatibility and additionally splits the change into per-link patches so a keyed
 * page can be written field-by-field instead of replacing `system.links`.
 *
 * @returns {{links:Object[], patches:Array<{id:string, fields:Object,
 *   previous:Object}>, changed:boolean}}
 */
export function planRouteWaypointPrune(note, noteIds) {
  const links = Array.isArray(note?.links) ? note.links : [];
  const deleted = new Set(noteIds ?? []);
  const patches = [];
  const next = [];
  let changed = false;
  for (const link of links) {
    const routeAnchors = Array.isArray(link?.routeAnchors) ? link.routeAnchors : null;
    const touched = !!routeAnchors && routeAnchors.some(entry => deleted.has(entry?.noteId));
    if (!touched) {
      next.push(link);
      continue;
    }
    let remaining = routeAnchors;
    for (const noteId of deleted) remaining = removeRouteWaypointsFor(remaining, noteId);
    const replacement = { ...link, routeAnchors: remaining };
    next.push(replacement);
    changed = true;
    if (isSafeObjectKey(link?.id)) {
      patches.push({
        id: link.id,
        fields: { routeAnchors: copyRouteAnchors(remaining) },
        previous: { routeAnchors: copyRouteAnchors(routeAnchors) }
      });
    }
  }
  return { links: changed ? next : links, patches, changed };
}

/**
 * Projected-link survivor pruning for permanent deletion.
 *
 * `note.links` must be a `readLinks()` projection. Removed links are reported as tombstones for
 * keyed pages; truncated route waypoints are reported as one field patch per link. Malformed
 * legacy entries have no safe keyed identity and are only dropped from the projection.
 *
 * @returns {{links:Object[], patches:Array<{id:string, fields:Object, previous:Object}>,
 *   deletes:Array<{id:string}>, changed:boolean}}
 */
export function planNoteLinkPrune(note, noteIds, removedPinIds = null) {
  const links = Array.isArray(note?.links) ? note.links : [];
  const deleted = new Set(noteIds ?? []);
  const removedPins = removedPinIds instanceof Set ? removedPinIds : new Set(removedPinIds ?? []);
  const patches = [];
  const deletes = [];
  const kept = [];
  for (const link of links) {
    if (!isObject(link)) continue;
    if (deleted.has(link.targetId) || deleted.has(link.sourceId)
        || removedPins.has(link.sourcePinRef) || removedPins.has(link.targetPinRef)) {
      if (isSafeObjectKey(link.id)) deletes.push({ id: link.id });
      continue;
    }
    const routeAnchors = Array.isArray(link.routeAnchors)
      ? link.routeAnchors.filter(anchor => !deleted.has(anchor?.noteId))
      : link.routeAnchors;
    if (Array.isArray(link.routeAnchors) && routeAnchors.length !== link.routeAnchors.length) {
      kept.push({ ...link, routeAnchors });
      if (isSafeObjectKey(link.id)) {
        patches.push({
          id: link.id,
          fields: { routeAnchors: copyRouteAnchors(routeAnchors) },
          previous: { routeAnchors: copyRouteAnchors(link.routeAnchors) }
        });
      }
    } else {
      kept.push(link);
    }
  }
  return {
    links: kept,
    patches,
    deletes,
    changed: kept.length !== links.length || patches.length > 0
  };
}

/** Dotted Foundry updates that remove one layout dependency set. */
export function layoutRemovalUpdates(dependencies, noteIds = []) {
  const updates = {};
  for (const id of dependencies?.labels ?? []) {
    if (isSafeObjectKey(id)) updates[`system.labels.-=${id}`] = null;
  }
  for (const id of dependencies?.pins ?? []) {
    if (isSafeObjectKey(id)) updates[`system.pins.-=${id}`] = null;
  }
  for (const id of dependencies?.pinLinks ?? []) {
    if (isSafeObjectKey(id)) updates[`system.pinLinks.-=${id}`] = null;
  }
  for (const noteId of noteIds ?? []) {
    if (isSafeObjectKey(noteId)) updates[`system.cards.-=${noteId}`] = null;
  }
  return updates;
}
