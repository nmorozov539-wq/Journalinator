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

import {
  normalizeRestoreDestination, planRestorePlacement, validateRestoredCardPlacement,
  validateRestoreDestination
} from "../board/restore-placement.mjs";
import { cardPorts } from "../card-ports.mjs";
import { resolveAttachment, sanitizeCardAnchors } from "../presentation.mjs";
import { getContainerIds } from "../store/containers.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MODULE_ID, addMainAnchor, deepClone, layoutPage,
  sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";
import { directEditBlocked } from "./direct-editor.mjs";
import {
  acquireBoardReservationWithRetry, boardGeometryNow, releaseBoardReservation,
  sameGuardValue, verifyBoardReservation, BOARD_RESERVATION_MEMBERSHIP
} from "./direct-board-guard.mjs";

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

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left, right) {
  if (left === right) return true;
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

function liveEmbeddedPage(shared, fresh) {
  if (!fresh || typeof fresh.id !== "string") return null;
  const live = shared?.pages?.get?.(fresh.id) ?? null;
  if (!live || typeof live.update !== "function" || live.id !== fresh.id) return null;
  if (fresh.type && live.type !== fresh.type) return null;
  return live;
}

/** Fresh database snapshot used for validation only; Foundry never writes through it. */
async function freshPage(shared, id) {
  const live = shared?.pages?.get?.(id) ?? null;
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  if (typeof database?.get !== "function") return live;
  const pages = await database.get(DocumentClass, {
    parent: shared, query: { _id: id }
  }, globalThis.game?.user);
  return Array.from(pages ?? []).find(candidate => candidate?.id === id) ?? null;
}

async function freshLayoutPage(shared) {
  const id = getContainerIds()?.layoutPage ?? layoutPage(shared)?.id ?? null;
  if (!id) return null;
  const page = await freshPage(shared, id);
  if (!page || (page.type && !String(page.type).endsWith(".layout"))) return null;
  return page;
}

/** A late `moveCard` can recreate only `{x,y}` after the card key was removed. */
function isPartialCard(card, stored) {
  if (!isPlainObject(card)) return false;
  if (!isPlainObject(stored)) return false;
  return !card.sizing || !card.anchors || !card.ports;
}

/**
 * Rebuild the stored card while keeping a newer late-move position if one survived. Damaged
 * trash metadata is never replaced by an invented default card.
 */
function restoreSourceCard(lastCard, current) {
  if (!isPlainObject(lastCard)) return null;
  const stored = deepClone(lastCard);
  if (isPlainObject(current)
      && Number.isFinite(current.x) && Number.isFinite(current.y)) {
    stored.x = current.x;
    stored.y = current.y;
  }
  return stored;
}

/**
 * Resolve ports and the permanent main pin from the note's current attachment settings exactly
 * like the relay restore path, without dropping sizing, rotation, origin or anchor registries.
 */
function decorateRestoredCard(card, page) {
  const restored = deepClone(card);
  restored.ports = cardPorts(restored);
  const anchors = sanitizeCardAnchors(restored.anchors);
  restored.anchors = resolveAttachment(page).mainPinEnabled
    ? addMainAnchor(anchors, page.system?.authorId ?? "")
    : anchors;
  return restored;
}

function placementRejected(noteId, reason) {
  return rejected("noteRestore", {
    noteId,
    reason,
    failed: { target: "layout", reason }
  });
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

function planRestoreAgainstLayout(layoutSystem, page, noteId, deleted, parsedDestination) {
  const subBoards = isPlainObject(layoutSystem?.subBoards) ? layoutSystem.subBoards : {};
  const destination = validateRestoreDestination(parsedDestination.destination, subBoards);
  if (!destination.ok) return { ok: false, reason: destination.reason };
  const cards = isPlainObject(layoutSystem?.cards) ? layoutSystem.cards : {};
  const current = cards[noteId];
  if (current !== undefined && current !== null && !isPlainObject(current)) {
    return { ok: false, reason: "invalidCard" };
  }
  const currentFull = isPlainObject(current) && !isPartialCard(current, deleted.lastCard);
  let cardReused = false;
  let restoredCard = null;
  if (currentFull) {
    // A complete current card means a previous restore wrote it but failed to clear the marker.
    // Keep a newer valid card exactly where it is; repair only an invalid target card.
    const valid = validateRestoredCardPlacement(current, subBoards);
    if (valid.ok) {
      restoredCard = deepClone(current);
      cardReused = true;
    } else {
      const plan = planRestorePlacement({
        id: noteId,
        card: current,
        cards,
        subBoards,
        destination: destination.destination,
        ignoreId: noteId
      });
      if (!plan.ok) return { ok: false, reason: plan.reason };
      restoredCard = decorateRestoredCard(plan.card, page);
    }
  } else {
    const stored = restoreSourceCard(deleted.lastCard, current);
    if (!stored) return { ok: false, reason: "invalidCard" };
    const plan = planRestorePlacement({
      id: noteId,
      card: stored,
      cards,
      subBoards,
      destination: destination.destination,
      ignoreId: noteId
    });
    if (!plan.ok) return { ok: false, reason: plan.reason };
    restoredCard = decorateRestoredCard(plan.card, page);
  }
  return {
    ok: true,
    reason: null,
    restoredCard,
    cardReused,
    targetBoardId: restoredCard?.boardId ?? null
  };
}

function restoreGuardRejection(noteId, reason) {
  if (reason === "missing" || reason === "missingLayout") {
    return rejected("noteRestore", {
      noteId, failed: { target: "layout", reason: "missing" }
    });
  }
  if (reason === "malformedFlags" || reason === "missingActor"
      || reason === "invalidKind" || reason === "reservationRejected") {
    return rejected("noteRestore", {
      noteId, failed: { target: "layout", reason: "invalid" }
    });
  }
  return placementRejected(noteId, "conflict");
}

/**
 * Restore one trashed note. The card is written first and `system.deleted` is cleared second, so
 * a failed clear can never leave a live (untrashed) note without its card. Validation reads
 * fresh database snapshots; only live embedded pages are updated. A card write holds a direct
 * membership reservation against board geometry changes, rechecks the fresh destination against
 * the local cache, rechecks expiry before the card write and verifies the fresh lease after it.
 */
async function restoreOne(shared, noteId, senderUserId, undoId, undoSpecified, destinationInput = null) {
  if (directEditBlocked(noteId)) return rejected("noteRestore", {
    noteId, failed: { target: "page", reason: "locked" }
  });
  if (!sharedWorldWritable(shared)) {
    return rejected("noteRestore", {
      noteId, failed: { target: "page", reason: "incompatible" }
    });
  }
  const parsedDestination = normalizeRestoreDestination(destinationInput);
  if (!parsedDestination.ok) {
    return placementRejected(noteId, parsedDestination.reason);
  }
  const page = await freshPage(shared, noteId);
  if (!page || page.type !== `${MODULE_ID}.note`) {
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
  const markerBefore = deepClone(deleted);
  const layout = layoutPage(shared);
  if (!layout) {
    // A live note without a card is invisible; refuse instead of clearing the marker.
    return rejected("noteRestore", {
      noteId, failed: { target: "layout", reason: "missing" }
    });
  }
  const liveLayout = liveEmbeddedPage(shared, layout);
  if (!liveLayout) {
    return rejected("noteRestore", {
      noteId, failed: { target: "layout", reason: "missing" }
    });
  }
  const localPlan = planRestoreAgainstLayout(
    layout.system, page, noteId, deleted, parsedDestination
  );
  if (!localPlan.ok) return placementRejected(noteId, localPlan.reason);

  if (directEditBlocked(noteId)) {
    return rejected("noteRestore", {
      noteId, failed: { target: "page", reason: "locked" }
    });
  }

  let lease = null;
  let layoutCheck = null;
  try {
    let cardReused = localPlan.cardReused;
    let restoredCard = localPlan.restoredCard;

    if (!cardReused) {
      const acquired = await acquireBoardReservationWithRetry(shared, layout, senderUserId, {
        kind: BOARD_RESERVATION_MEMBERSHIP
      });
      if (!acquired.ok) return restoreGuardRejection(noteId, acquired.reason);
      lease = acquired;
      const freshSystem = lease.fresh.system ?? {};
      const freshBoards = isPlainObject(freshSystem.subBoards) ? freshSystem.subBoards : {};
      const localBoard = layout.system?.subBoards?.[localPlan.targetBoardId] ?? null;
      const freshBoard = freshBoards[localPlan.targetBoardId] ?? null;
      if (!freshBoard) return placementRejected(noteId, "missingBoard");
      if (!sameGuardValue(localBoard, freshBoard)) {
        return placementRejected(noteId, "conflict");
      }
      const localCard = layout.system?.cards?.[noteId] ?? null;
      const freshCardBefore = freshSystem.cards?.[noteId] ?? null;
      if (!sameGuardValue(localCard, freshCardBefore)) {
        return placementRejected(noteId, "conflict");
      }
      const freshPlan = planRestoreAgainstLayout(
        freshSystem, page, noteId, deleted, parsedDestination
      );
      if (!freshPlan.ok) return placementRejected(noteId, freshPlan.reason);
      if (freshPlan.targetBoardId !== localPlan.targetBoardId) {
        return placementRejected(noteId,
          freshBoards[freshPlan.targetBoardId] ? "conflict" : "missingBoard");
      }
      if (freshPlan.cardReused !== localPlan.cardReused) {
        return placementRejected(noteId, "conflict");
      }
      cardReused = freshPlan.cardReused;
      restoredCard = freshPlan.restoredCard;
      if (boardGeometryNow() >= lease.expires) {
        return placementRejected(noteId, "conflict");
      }
      if (!cardReused) {
        if (directEditBlocked(noteId)) {
          return rejected("noteRestore", {
            noteId, failed: { target: "page", reason: "locked" }
          });
        }
        const cardWrite = await commitDirectWrite({
          layout: liveLayout,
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
      const verified = await verifyBoardReservation(shared, layout, lease);
      if (!verified.ok) {
        if (verified.missing || verified.reason === "missing"
            || verified.reason === "missingLayout") {
          layoutCheck = null;
        } else {
          const reason = ["malformedFlags", "missingLease", "invalidKind"]
            .includes(verified.reason) ? "invalid" : "conflict";
          const refused = makeResult("noteRestore", false, {
            noteId,
            partial: true,
            applied: { card: true, page: false },
            failed: { target: "layout", reason },
            reason,
            cardReused,
            restoredCard
          });
          return refused;
        }
      } else {
        layoutCheck = verified.fresh;
      }
    } else {
      layoutCheck = await freshLayoutPage(shared);
      if (!layoutCheck) {
        return rejected("noteRestore", {
          noteId, failed: { target: "layout", reason: "missing" }
        });
      }
      const freshBoards = isPlainObject(layoutCheck.system?.subBoards)
        ? layoutCheck.system.subBoards : {};
      const localBoard = layout.system?.subBoards?.[localPlan.targetBoardId] ?? null;
      const freshBoard = freshBoards[localPlan.targetBoardId] ?? null;
      if (!freshBoard) return placementRejected(noteId, "missingBoard");
      if (!sameGuardValue(localBoard, freshBoard)) {
        return placementRejected(noteId, "conflict");
      }
      const localCard = layout.system?.cards?.[noteId] ?? null;
      const freshCardBefore = layoutCheck.system?.cards?.[noteId] ?? null;
      if (!sameGuardValue(localCard, freshCardBefore)) {
        return placementRejected(noteId, "conflict");
      }
      const freshPlan = planRestoreAgainstLayout(
        layoutCheck.system, page, noteId, deleted, parsedDestination
      );
      if (!freshPlan.ok) return placementRejected(noteId, freshPlan.reason);
      if (!freshPlan.cardReused) {
        return placementRejected(noteId, "conflict");
      }
      if (freshPlan.targetBoardId !== localPlan.targetBoardId) {
        return placementRejected(noteId, "conflict");
      }
      cardReused = true;
      restoredCard = freshPlan.restoredCard;
    }

    const refusedBeforeClear = (target, reason) => makeResult("noteRestore", false, {
      noteId,
      partial: true,
      applied: { card: true, page: false },
      failed: { target, reason },
      reason,
      cardReused,
      restoredCard
    });

    if (!layoutCheck) return refusedBeforeClear("layout", "missing");
    const freshCard = layoutCheck.system?.cards?.[noteId];
    if (!isPlainObject(freshCard)) {
      // An update that resolved without its card is uncertain, not a durable card write.
      return makeResult("noteRestore", false, {
        noteId,
        partial: false,
        applied: { card: false, page: false },
        failed: { target: "layout", reason: "missing" },
        reason: "missing",
        cardReused,
        restoredCard
      });
    }
    const cardCheck = validateRestoredCardPlacement(
      freshCard, layoutCheck.system?.subBoards ?? {}
    );
    if (!cardCheck.ok) return refusedBeforeClear("layout", cardCheck.reason);
    if (directEditBlocked(noteId)) return refusedBeforeClear("page", "locked");
    const pageCheck = await freshPage(shared, noteId);
    if (!pageCheck || pageCheck.type !== `${MODULE_ID}.note`) {
      return refusedBeforeClear("page", "missing");
    }
    if (!pageCheck.system?.deleted || !sameValue(pageCheck.system.deleted, markerBefore)) {
      return refusedBeforeClear("page", "conflict");
    }
    const livePage = liveEmbeddedPage(shared, pageCheck);
    if (!livePage) return refusedBeforeClear("page", "missing");

    const cleared = await commitDirectWrite({
      pages: [[livePage, { "system.deleted": null }]]
    });
    if (!cleared.ok) {
      return makeResult("noteRestore", false, {
        noteId,
        partial: true,
        applied: { card: true, page: false },
        failed: cleared.failed ?? { target: "page", reason: "rejected" },
        reason: cleared.failed?.reason,
        cardReused,
        restoredCard
      });
    }
    const after = await freshPage(shared, noteId);
    if (!after || after.type !== `${MODULE_ID}.note` || after.system?.deleted) {
      const reason = after?.system?.deleted ? "conflict" : "missing";
      return makeResult("noteRestore", false, {
        noteId,
        partial: true,
        applied: { card: true, page: false },
        failed: { target: "page", reason },
        reason,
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
  } finally {
    if (lease) await releaseBoardReservation(layout, lease.key);
  }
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
  return restoreOne(
    shared, noteId, senderUserId, undoIdOf(message?.undoId), undoSpecified, message
  );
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
    results.push(await restoreOne(
      shared, noteId, senderUserId, undoId, undoSpecified, message
    ));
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
