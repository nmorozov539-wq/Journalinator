/**
 * Keyed anchor cleanup after link changes.
 *
 * The legacy `pruneSharedAnchors` rewrites whole link arrays and anchor maps. Once links are keyed,
 * anchor pruning only needs to delete unreferenced minor anchor keys; it must never replace a
 * card's anchor registry or a note's link storage. Pure planning keeps the persistence in the
 * calling handler.
 */

import { collectAnchorRefs, validAnchorId } from "../anchors.mjs";
import { readLinks } from "./link-store.mjs";

function noteIdOf(note) {
  return note?.id ?? note?._id ?? "";
}

/** Notes shaped for the pure anchor helpers without mutating the stored documents. */
export function linkProjections(notes) {
  return (Array.isArray(notes) ? notes : [...(notes ?? [])]).map(note => ({
    _id: noteIdOf(note),
    system: { ...(note?.system ?? {}), links: readLinks(note) }
  }));
}

/**
 * Dotted `system.cards.<noteId>.anchors.-=<anchorId>` deletions for every valid minor anchor that
 * no note link references. Main anchors are never pruned. Unknown/malformed ids are left alone.
 */
export function planAnchorPrune(notes, layout, { skipNoteIds = null } = {}) {
  const skip = skipNoteIds instanceof Set ? skipNoteIds : new Set(skipNoteIds ?? []);
  const refs = collectAnchorRefs(linkProjections(notes));
  const changes = {};
  for (const [noteId, card] of Object.entries(layout?.system?.cards ?? {})) {
    if (!validAnchorId(noteId) || skip.has(noteId)) continue;
    for (const [anchorId, anchor] of Object.entries(card?.anchors ?? {})) {
      if (!validAnchorId(anchorId) || anchorId === "main") continue;
      if (!anchor || anchor.kind === "main") continue;
      if (refs.get(noteId)?.has(anchorId)) continue;
      changes[`system.cards.${noteId}.anchors.-=${anchorId}`] = null;
    }
  }
  return changes;
}
