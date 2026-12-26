/**
 * Pure pin/anchor planning helpers shared with the direct pin writers.
 *
 * Shared writes are independent: the GM-side pin handlers were removed in Round 39b. The live
 * planners below still plan narrow keyed writes for batch pin deletion and normalization so both
 * paths can re-plan against a fresh snapshot and retain explicit lock/ownership checks.
 */
import {
  MAIN_ANCHOR_ID, canonicalizeMainAnchors, mergeNearbyMinorAnchors,
  promoteLegacyLinkAnchors, pruneAnchorRegistry, validAnchorId
} from "../../anchors.mjs";
import { endpointPinRef, removePinWaypoints } from "../../board/pin-merge.mjs";
import {
  isTombstoned, linkResolveTombstoneChanges, readLinks
} from "../../board/link-store.mjs";
import { planAddLink, planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import {
  DOCUMENT_ID_RE, allSharedNoteList, deepClone, editLocked, isLiveSharedNotePage
} from "../core.mjs";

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
      const locked = new Set(notes.filter(note => editLocked([note.id])).map(note => note.id));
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
      // Deterministic candidate ids keep the guarded fresh re-plan byte-comparable; random ids
      // would make every promotion look stale between validation passes.
      const promoted = promoteLegacyLinkAnchors(cards, projections(), {
        makeAnchorId: ({ state }) => {
          let index = 0;
          let candidate = `promoted${index.toString(36)}`;
          while (candidate === MAIN_ANCHOR_ID || Object.hasOwn(state.anchors, candidate)) {
            index += 1;
            candidate = `promoted${index.toString(36)}`;
          }
          return candidate;
        }
      });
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
