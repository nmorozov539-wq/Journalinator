/**
 * Direct-mode reversible trash and restore.
 *
 * Direct clients have no GM write queue, so a delete cannot be a multi-document transaction and
 * must never fall back to `commitSharedGraph`'s whole-document snapshot rollback. This module uses
 * only narrow writes published by `direct-persistence.mjs`:
 *
 *   delete  → write `system.deleted` on the page first, then remove only `system.cards.<noteId>`.
 *   restore → copy the stored card back first, then clear `system.deleted` on the page.
 *
 * Ordering makes every failure explainable:
 * - page write fails during delete: nothing changed, the card is untouched;
 * - card removal fails after the page write: the note is trashed and the card is still visible
 *   layout data. It is reported as a partial outcome and left trashed (never silently untrashed);
 *   a later delete retry only retries the pending card removal.
 * - card restore fails: the note stays trashed and its metadata (including `lastCard`) is intact;
 * - clearing `system.deleted` fails after the card is back: the note still reads as trashed, the
 *   card exists, and a retry clears the marker without moving the already-restored card.
 *
 * Deliberate limitations, so the rest of the board keeps its current data contract:
 *
 * - Route waypoint cleanup is NOT performed. The relay handler rewrites whole `system.links`
 *   arrays for every route owner; that broad write is exactly what direct mode must avoid. Links
 *   and waypoints that point at a trashed note therefore remain stored and become visible again
 *   when the note is restored. Read-side projection already filters trashed targets, so no reader
 *   corrupts or resurrects anything.
 * - Layout-keyed labels and stamps that name the note are left in place (as are attached board
 *   pins). They are layout data of their own and must not be deleted by a reversible soft delete.
 *   Permanent deletion, which would need to clean them up, stays GM-only (`emptyTrash`).
 * - The stored `lastCard` is copied back under the same card id, including anchors, sizing,
 *   rotation and ports. If the saved position is occupied, a free spot is found with the same
 *   conservative spiral the relay handler uses.
 */

import { cardBox } from "../board/geometry.mjs";
import { cardPorts } from "../card-ports.mjs";
import { resolveAttachment, sanitizeCardAnchors } from "../presentation.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MODULE_ID, addMainAnchor, deepClone, layoutPage,
  sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";
import { directEditBlocked } from "./direct-editor.mjs";

/** Commands this module owns once the controller wires the direct dispatcher. */
export const DIRECT_TRASH_TYPES = Object.freeze(["deleteNote", "deleteNotes", "restoreNote"]);

/** Permanent deletion stays administrative and GM-only; direct mode must keep refusing it. */
export const DIRECT_TRASH_UNSUPPORTED = Object.freeze(["emptyTrash"]);

function noteIdOf(value) {
  return typeof value === "string" && DOCUMENT_ID_RE.test(value) ? value : null;
}

function undoIdOf(value) {
  return typeof value === "string" && DOCUMENT_ID_RE.test(value) ? value : null;
}

function notePage(shared, noteId) {
  const page = shared?.pages?.get?.(noteId) ?? null;
  return page?.type === `${MODULE_ID}.note` ? page : null;
}

/**
 * Reply/outcome shape shared by the dispatcher and the focused tests.
 *
 * `requestWriteApplied` treats a result as successful only when it is exactly `true` or its `type`
 * ends with `Applied`. The `*Applied`/`*Partial`/`*Rejected` suffix therefore makes every outcome
 * boolean-compatible for the transport while keeping the applied/failed details available to the
 * caller. Nothing in this object implies a rollback: partial outcomes describe what is durable.
 */
function makeResult(kind, ok, fields = {}) {
  const partial = fields.partial === true;
  return {
    type: ok ? `${kind}Applied` : partial ? `${kind}Partial` : `${kind}Rejected`,
    ok,
    partial,
    ...fields
  };
}

function rejected(kind, fields = {}) {
  return makeResult(kind, false, { partial: false, ...fields });
}

function cardSize(card) {
  const box = cardBox(card, { width: 220, height: 120 });
  return { w: box.w, h: box.h };
}

/** Conservative spiral copied from the relay handler: no new placement policy is invented. */
function findFreeSpot(cards, w, h, nearX, nearY) {
  for (let r = 0; r < 40; r++) {
    for (let k = 0; k < 8; k++) {
      const x = nearX + Math.cos(k * 0.785) * r * 45;
      const y = nearY + Math.sin(k * 0.785) * r * 45;
      const overlaps = Object.values(cards ?? {}).some(c => {
        const { w: cw, h: ch } = cardSize(c);
        const cx = Number.isFinite(c?.x) ? c.x : 0;
        const cy = Number.isFinite(c?.y) ? c.y : 0;
        return !(x + w + 16 < cx || x > cx + cw + 16 || y + h + 16 < cy || y > cy + ch + 16);
      });
      if (!overlaps) return { x, y };
    }
  }
  return { x: nearX, y: nearY };
}

function savedPlacement(lastCard, cards, { preferred = null, ignoreId = null } = {}) {
  if (preferred && Number.isFinite(preferred.x) && Number.isFinite(preferred.y)) {
    // A late move that landed after the card removal intentionally has a newer position than
    // lastCard. Keep it rather than resurrecting the older snapped position.
    return { x: preferred.x, y: preferred.y };
  }
  if (!lastCard || typeof lastCard !== "object" || Array.isArray(lastCard)) {
    return findFreeSpot(cards, 220, 120, 0, 0);
  }
  const x = Number.isFinite(lastCard.x) ? lastCard.x : 0;
  const y = Number.isFinite(lastCard.y) ? lastCard.y : 0;
  const { w, h } = cardSize(lastCard);
  const occupied = Object.entries(cards ?? {}).some(([id, c]) => {
    if (ignoreId && id === ignoreId) return false;
    const { w: cw, h: ch } = cardSize(c);
    const cx = Number.isFinite(c?.x) ? c.x : 0;
    const cy = Number.isFinite(c?.y) ? c.y : 0;
    return !(x + w + 16 < cx || x > cx + cw + 16 || y + h + 16 < cy || y > cy + ch + 16);
  });
  return occupied ? findFreeSpot(cards, w, h, x, y) : { x, y };
}

/** A late `moveCard` can recreate only `{x,y}` after the card key was removed. */
function isPartialCard(card, stored) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return false;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  return !card.sizing || !card.anchors || !card.ports;
}

/**
 * Rebuild the card from the stored copy. Geometry, sizing, rotation, ports and every anchor id
 * survive; only x/y can move when the saved spot is occupied. The main pin is resolved from the
 * note's current attachment settings exactly like the relay restore path, so a deliberately
 * disabled main pin is not invented again and a disabled-then-deleted note stays consistent.
 */
function buildRestoredCard(page, lastCard, cards, options = {}) {
  const stored = lastCard && typeof lastCard === "object" && !Array.isArray(lastCard)
    ? lastCard : null;
  const spot = savedPlacement(stored, cards, options);
  const card = stored
    ? { ...deepClone(stored), x: spot.x, y: spot.y, ports: cardPorts(stored) }
    : {
      x: spot.x, y: spot.y,
      sizing: { mode: "auto", width: null, minHeight: null },
      autoSizeOrigin: { x: spot.x + 110, y: spot.y },
      rotation: 0, ports: cardPorts(null)
    };
  const anchors = sanitizeCardAnchors(card.anchors);
  card.anchors = resolveAttachment(page).mainPinEnabled
    ? addMainAnchor(anchors, page.system?.authorId ?? "")
    : anchors;
  return card;
}

/**
 * Delete one live shared note.
 *
 * Duplicate calls are idempotent. If the page is already trashed but its card is still present
 * (the partial outcome of an earlier card-removal failure), the retry removes only that card and
 * leaves the stored trash metadata untouched. A retry never recreates or restores a card.
 */
async function deleteOne(shared, noteId, senderUserId, undoId) {
  if (directEditBlocked(noteId)) return rejected("noteDelete", {
    noteId, failed: { target: "page", reason: "locked" }
  });
  if (!sharedWorldWritable(shared)) {
    return rejected("noteDelete", {
      noteId, failed: { target: "page", reason: "incompatible" }
    });
  }
  const page = notePage(shared, noteId);
  if (!page) {
    return rejected("noteDelete", { noteId, failed: { target: "page", reason: "missing" } });
  }
  const layout = layoutPage(shared);
  const existing = page.system?.deleted;
  if (existing) {
    const cardPresent = !!layout?.system?.cards?.[noteId];
    if (!cardPresent) {
      return makeResult("noteDelete", true, {
        noteId,
        noop: true,
        reason: "alreadyTrashed",
        applied: { page: true, card: true }
      });
    }
    // Repair only the pending card removal. The trash metadata (at/by/lastCard/undoId) is never
    // rewritten, so a retry cannot extend the trash or drop the saved card copy.
    const removal = await commitDirectWrite({
      layout,
      layoutChanges: { [`system.cards.-=${noteId}`]: null }
    });
    if (!removal.ok) {
      return makeResult("noteDelete", false, {
        noteId,
        partial: true,
        reason: "alreadyTrashed",
        applied: { page: true, card: false },
        failed: removal.failed ?? { target: "layout", reason: "rejected" }
      });
    }
    return makeResult("noteDelete", true, {
      noteId,
      repaired: true,
      reason: "alreadyTrashed",
      applied: { page: true, card: true }
    });
  }

  const lastCard = layout?.system?.cards?.[noteId];
  const storedCard = lastCard && typeof lastCard === "object" && !Array.isArray(lastCard)
    ? deepClone(lastCard) : null;
  const deletedAt = Date.now();
  const metadata = {
    at: deletedAt,
    by: senderUserId,
    lastCard: storedCard,
    ...(undoId ? { undoId } : {})
  };
  const outcome = await commitDirectWrite({
    pages: [[page, { "system.deleted": metadata }]],
    layout: layout ?? null,
    layoutChanges: layout ? { [`system.cards.-=${noteId}`]: null } : null
  });

  if (!outcome.ok) {
    if (outcome.failed?.target === "page") {
      // The page write is the first write. When it fails the layout was never touched, so this is
      // a clean rejection rather than a partial trash.
      return makeResult("noteDelete", false, {
        noteId,
        partial: false,
        applied: { page: false, card: false },
        failed: outcome.failed
      });
    }
    // The page is trashed but the layout card could not be removed. Leave it trashed; the visible
    // card is the explicit repair target and a later delete retry removes it without untrashing.
    return makeResult("noteDelete", false, {
      noteId,
      partial: true,
      applied: { page: true, card: false },
      failed: outcome.failed,
      deletedAt,
      lastCard: storedCard
    });
  }

  return makeResult("noteDelete", true, {
    noteId,
    applied: { page: true, card: true },
    deletedAt,
    lastCard: storedCard
  });
}

/**
 * Restore one trashed note. The card is written first and `system.deleted` is cleared second, so
 * a failed clear can never leave a live (untrashed) note without its card.
 */
async function restoreOne(shared, noteId, senderUserId, undoId, undoSpecified) {
  if (directEditBlocked(noteId)) return rejected("noteRestore", {
    noteId, failed: { target: "page", reason: "locked" }
  });
  if (!sharedWorldWritable(shared)) {
    return rejected("noteRestore", {
      noteId, failed: { target: "page", reason: "incompatible" }
    });
  }
  const page = notePage(shared, noteId);
  if (!page) {
    return rejected("noteRestore", { noteId, failed: { target: "page", reason: "missing" } });
  }
  const deleted = page.system?.deleted;
  if (!deleted) {
    // A never-trashed note and a duplicate restore both converge here and write nothing.
    return makeResult("noteRestore", true, {
      noteId,
      noop: true,
      reason: "notTrashed",
      applied: { card: false, page: false }
    });
  }
  if (undoSpecified
      && (!undoId || deleted.undoId !== undoId || deleted.by !== senderUserId)) {
    return rejected("noteRestore", {
      noteId,
      reason: "undoMismatch",
      failed: { target: "page", reason: "undoMismatch" }
    });
  }
  const layout = layoutPage(shared);
  if (!layout) {
    // A live note without a card is invisible; refuse instead of clearing the marker.
    return rejected("noteRestore", {
      noteId, failed: { target: "layout", reason: "missing" }
    });
  }

  const cards = layout.system?.cards ?? {};
  const current = cards[noteId];
  const cardReused = !!current && typeof current === "object" && !Array.isArray(current);
  // A full current card means a previous restore wrote it but failed to clear the marker; keep
  // it (another writer may have moved it). A partial `{x,y}` card means a late move recreated
  // only geometry after the delete; rebuild the saved card but preserve that newer position.
  const partialReused = cardReused && isPartialCard(current, deleted.lastCard);
  let restoredCard = null;
  if (cardReused && !partialReused) {
    restoredCard = deepClone(current);
  } else {
    const preferred = partialReused && Number.isFinite(current.x) && Number.isFinite(current.y)
      ? { x: current.x, y: current.y } : null;
    const stored = partialReused
      ? { ...deepClone(deleted.lastCard), ...(preferred ?? {}) }
      : deleted.lastCard;
    restoredCard = buildRestoredCard(page, stored, cards, {
      preferred,
      ignoreId: partialReused ? noteId : null
    });
    const cardWrite = await commitDirectWrite({
      layout,
      layoutChanges: { [`system.cards.${noteId}`]: restoredCard }
    });
    if (!cardWrite.ok) {
      return makeResult("noteRestore", false, {
        noteId,
        partial: false,
        applied: { card: false, page: false },
        failed: cardWrite.failed ?? { target: "layout", reason: "rejected" }
      });
    }
  }

  const cleared = await commitDirectWrite({
    pages: [[page, { "system.deleted": null }]]
  });
  if (!cleared.ok) {
    return makeResult("noteRestore", false, {
      noteId,
      partial: true,
      applied: { card: true, page: false },
      failed: cleared.failed ?? { target: "page", reason: "rejected" },
      cardReused,
      restoredCard
    });
  }
  return makeResult("noteRestore", true, {
    noteId,
    applied: { card: true, page: true },
    cardReused,
    restoredCard
  });
}

function aggregateResults(kind, noteIds, results, extra = {}) {
  const applied = results.filter(result => result.ok).map(result => result.noteId);
  const failed = results
    .filter(result => !result.ok && result.partial !== true)
    .map(result => ({ noteId: result.noteId, ...(result.failed ?? {}) }));
  const partialNotes = results
    .filter(result => result.partial === true)
    .map(result => ({
      noteId: result.noteId, ...(result.failed ?? {}), applied: result.applied
    }));
  const allOk = results.length === noteIds.length && results.every(result => result.ok);
  // A batch is partial whenever at least one note progressed and at least one did not. There is
  // no rollback of the notes that succeeded and no rollback of unrelated layout data.
  const progressed = results.some(result => result.ok || result.partial === true);
  const partial = !allOk && progressed;
  return makeResult(kind, allOk, {
    noteIds,
    applied,
    failed,
    partialNotes,
    results,
    partial,
    ...extra
  });
}

/** Delete one live shared note with narrow writes only. */
export async function handleDirectDeleteNote(shared, message, senderUserId) {
  const noteId = noteIdOf(message?.noteId);
  if (!noteId) {
    return rejected("noteDelete", {
      noteId: null, failed: { target: "page", reason: "invalid" }
    });
  }
  return deleteOne(shared, noteId, senderUserId, undoIdOf(message?.undoId));
}

/**
 * Delete a batch sequentially. Each note succeeds or fails on its own; a failure never reverts a
 * note that was already trashed and never touches notes outside `message.noteIds`.
 */
export async function handleDirectDeleteNotes(shared, message, senderUserId) {
  const requested = message?.noteIds;
  if (!Array.isArray(requested) || !requested.length || requested.length > MAX_NOTE_BATCH) {
    return rejected("noteDelete", {
      noteIds: [],
      failed: [{ target: "batch", reason: "invalid" }]
    });
  }
  const noteIds = [];
  for (const value of requested) {
    const noteId = noteIdOf(value);
    if (!noteId) {
      return rejected("noteDelete", {
        noteIds: requested,
        failed: [{ target: "batch", reason: "invalid" }]
      });
    }
    if (!noteIds.includes(noteId)) noteIds.push(noteId);
  }
  if (directEditBlocked(noteIds)) return rejected("noteDelete", {
    noteIds, failed: [{ target: "batch", reason: "locked" }]
  });
  const undoId = undoIdOf(message?.undoId);
  const results = [];
  for (const noteId of noteIds) results.push(await deleteOne(shared, noteId, senderUserId, undoId));
  return aggregateResults("noteDelete", noteIds, results, { undoId });
}

/** Restore one trashed note (idempotent for duplicates and non-trashed notes). */
export async function handleDirectRestoreNote(shared, message, senderUserId) {
  const noteId = noteIdOf(message?.noteId);
  if (!noteId) {
    return rejected("noteRestore", {
      noteId: null, failed: { target: "page", reason: "invalid" }
    });
  }
  const undoSpecified = !!message && message.undoId !== undefined;
  return restoreOne(shared, noteId, senderUserId, undoIdOf(message?.undoId), undoSpecified);
}

/** Restore a batch sequentially with the same explicit applied/failed reporting as delete. */
export async function handleDirectRestoreNotes(shared, message, senderUserId) {
  const requested = message?.noteIds;
  if (!Array.isArray(requested) || !requested.length || requested.length > MAX_NOTE_BATCH) {
    return rejected("noteRestore", {
      noteIds: [],
      failed: [{ target: "batch", reason: "invalid" }]
    });
  }
  const noteIds = [];
  for (const value of requested) {
    const noteId = noteIdOf(value);
    if (!noteId) {
      return rejected("noteRestore", {
        noteIds: requested,
        failed: [{ target: "batch", reason: "invalid" }]
      });
    }
    if (!noteIds.includes(noteId)) noteIds.push(noteId);
  }
  if (directEditBlocked(noteIds)) return rejected("noteRestore", {
    noteIds, failed: [{ target: "batch", reason: "locked" }]
  });
  const undoSpecified = !!message && message.undoId !== undefined;
  const undoId = undoIdOf(message?.undoId);
  const results = [];
  for (const noteId of noteIds) {
    results.push(await restoreOne(shared, noteId, senderUserId, undoId, undoSpecified));
  }
  return aggregateResults("noteRestore", noteIds, results, { undoId });
}

/** Diagnostic summary for the direct capability list. */
export function directTrashCapabilities() {
  return {
    supported: [...DIRECT_TRASH_TYPES],
    unsupported: [...DIRECT_TRASH_UNSUPPORTED]
  };
}
