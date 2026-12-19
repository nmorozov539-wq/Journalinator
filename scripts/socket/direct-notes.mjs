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
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MODULE_ID, addMainAnchor, deepClone, layoutPage,
  sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite, directFailureReason } from "./direct-persistence.mjs";
import { directEditBlocked } from "./direct-editor.mjs";
import {
  acquireBoardReservationWithRetry, boardGeometryNow, hasBoardReservation,
  releaseBoardReservation, sameGuardValue, verifyBoardReservation,
  verifyBoardReservationSnapshot, BOARD_RESERVATION_MEMBERSHIP
} from "./direct-board-guard.mjs";
import { readFreshClipboardSnapshot } from "./direct-clipboard-guard.mjs";
import { readDirectSharedPages, resolveDirectPageFromRead } from "./direct-page-read.mjs";
import { deskBindingDeclared } from "../store/desk-binding.mjs";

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
  const read = await readDirectSharedPages(shared, id);
  if (!read.ok) {
    throw read.error ?? new Error("fresh page read failed");
  }
  if (!read.database) return live;
  const target = resolveDirectPageFromRead(read, id, { expectedType: `${MODULE_ID}.note` });
  if (!target.ok) {
    if (target.reason === "readFailed") {
      throw target.error ?? new Error("fresh page read failed");
    }
    return null;
  }
  return target.page;
}

function storedCardOf(card) {
  return card && typeof card === "object" && !Array.isArray(card) ? deepClone(card) : null;
}

function trashMetadata(senderUserId, lastCard, undoId, at = Date.now()) {
  return {
    at,
    by: senderUserId,
    undoId: undoId ?? null,
    lastCard
  };
}

/**
 * Foundry's nullable `deleted.undoId` field normalizes a missing value to canonical `null`.
 * Compare markers with that one canonical equivalence while preserving every other field.
 */
function canonicalTrashMarker(marker) {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return marker;
  if (Object.hasOwn(marker, "undoId") && marker.undoId !== undefined) return marker;
  return { ...marker, undoId: null };
}

function sameTrashMarker(left, right) {
  return sameGuardValue(canonicalTrashMarker(left), canonicalTrashMarker(right));
}

/**
 * Read one detached fresh layout+page snapshot under an existing claim and confirm that the
 * claim is still live after any fallback page reads. Writes always target the live embedded
 * documents, never this snapshot.
 */
async function readVerifiedFreshPhase(shared, layout, lease, noteIds) {
  const snapshot = await readFreshClipboardSnapshot(shared, layout);
  if (!snapshot.ok) {
    return {
      ok: false, reason: snapshot.reason ?? "readFailed",
      missing: snapshot.missing === true
    };
  }
  let verified = verifyBoardReservationSnapshot(lease, snapshot);
  if (!verified.ok) return { ok: false, reason: verified.reason, lease: true };
  const mapped = await snapshot.mapFor(noteIds);
  if (!mapped.ok) return { ok: false, reason: mapped.reason ?? "readFailed" };
  verified = verifyBoardReservationSnapshot(lease, snapshot);
  if (!verified.ok) return { ok: false, reason: verified.reason, lease: true };
  return {
    ok: true,
    snapshot,
    system: snapshot.system ?? {},
    flags: snapshot.flags ?? {},
    pages: mapped.pages
  };
}

/** Fresh detached read for post-commit verification after a claim release was included. */
async function readFreshUnleasedPhase(shared, layout, noteIds) {
  const snapshot = await readFreshClipboardSnapshot(shared, layout);
  if (!snapshot.ok) return { ok: false, reason: snapshot.reason ?? "readFailed" };
  const mapped = await snapshot.mapFor(noteIds);
  if (!mapped.ok) return { ok: false, reason: mapped.reason ?? "readFailed" };
  return {
    ok: true,
    snapshot,
    system: snapshot.system ?? {},
    flags: snapshot.flags ?? {},
    pages: mapped.pages
  };
}

function deleteGuardRejection(noteId, reason) {
  if (reason === "missing" || reason === "missingLayout") {
    return rejected("noteDelete", {
      noteId, failed: { target: "layout", reason: "missing" }
    });
  }
  if (reason === "malformedFlags" || reason === "missingActor"
      || reason === "invalidKind" || reason === "reservationRejected") {
    return rejected("noteDelete", {
      noteId, failed: { target: "layout", reason: "invalid" }
    });
  }
  return rejected("noteDelete", {
    noteId, failed: { target: "page", reason: "conflict" }
  });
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
 * A deliberate restore of a note carrying an interrupted Cut marker records that restored id in
 * the matching pending Cut receipt's existing `markerNoteIds` evidence before clearing the trash
 * marker. Retrying that older Cut then sees a live note whose marker was durably recorded and
 * refuses with a conflict; unrelated Cut operations and never-marked retries are unaffected.
 */
async function recordRestoredCutMarkerEvidence(liveLayout, noteId, deleted) {
  const receipts = liveLayout?.flags?.[MODULE_ID]?.clipboardReceipts;
  if (!isPlainObject(receipts) || !isPlainObject(deleted)) return { ok: true };
  const by = typeof deleted.by === "string" ? deleted.by : "";
  const undoId = typeof deleted.undoId === "string" ? deleted.undoId : "";
  if (!by || !undoId) return { ok: true };
  const changes = {};
  const keys = [];
  for (const [key, receipt] of Object.entries(receipts)) {
    if (!isPlainObject(receipt) || receipt.type !== "clipboardSourcePending") continue;
    if (receipt.userId !== by) continue;
    if (!Array.isArray(receipt.noteIds) || !receipt.noteIds.includes(noteId)) continue;
    if (!key.startsWith(`${by}_`)) continue;
    const operationId = key.slice(by.length + 1);
    if (!operationId || operationId.slice(0, 16) !== undoId) continue;
    const existing = Array.isArray(receipt.markerNoteIds) ? receipt.markerNoteIds : [];
    if (existing.includes(noteId)) {
      keys.push(key);
      continue;
    }
    changes[`flags.${MODULE_ID}.clipboardReceipts.${key}`] = {
      ...receipt,
      markerNoteIds: [...new Set([...existing, noteId])].sort()
    };
    keys.push(key);
  }
  if (!Object.keys(changes).length) return { ok: true };
  let writeError = null;
  try {
    const written = await liveLayout.update(changes);
    if (written === null || written === false) {
      writeError = new Error("restore evidence write uncertain");
    }
  } catch (error) {
    writeError = error;
  }
  const after = liveLayout?.flags?.[MODULE_ID]?.clipboardReceipts;
  const confirmed = keys.every(key => {
    const markerNoteIds = after?.[key]?.markerNoteIds;
    return Array.isArray(markerNoteIds) && markerNoteIds.includes(noteId);
  });
  return confirmed ? { ok: true } : { ok: false, error: writeError };
}

/**
 * Delete one live shared note under one keyed per-card membership claim.
 *
 * Validation reads a detached fresh layout+page snapshot; only live embedded documents are
 * updated. The page marker is written before the card is removed, and the claim is rechecked
 * before each destructive phase. Duplicate calls remain idempotent. If the page is already
 * trashed but its card is still present (the partial outcome of an earlier card-removal
 * failure), the retry removes only that card and leaves the original marker and lastCard
 * untouched. A stale delete retry after a peer restore refuses instead of deleting a live note's
 * card.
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
  const localPage = notePage(shared, noteId);
  if (!localPage) {
    return rejected("noteDelete", { noteId, failed: { target: "page", reason: "missing" } });
  }
  const layout = layoutPage(shared);
  if (!layout || typeof layout.update !== "function") {
    return rejected("noteDelete", { noteId, failed: { target: "layout", reason: "missing" } });
  }
  const livePage = shared?.pages?.get?.(noteId) ?? null;
  if (!livePage || typeof livePage.update !== "function"
      || (localPage.type && livePage.type !== localPage.type)) {
    return rejected("noteDelete", { noteId, failed: { target: "page", reason: "missing" } });
  }
  const localDeleted = localPage.system?.deleted
    ? deepClone(localPage.system.deleted) : null;
  const acquired = await acquireBoardReservationWithRetry(shared, layout, senderUserId, {
    kind: BOARD_RESERVATION_MEMBERSHIP,
    members: [{ kind: "cards", id: noteId }]
  });
  if (!acquired.ok) return deleteGuardRejection(noteId, acquired.reason);
  const lease = acquired;
  let released = false;
  try {
    if (!globalThis.game?.users?.get?.(senderUserId)) {
      return deleteGuardRejection(noteId, "missingActor");
    }
    if (directEditBlocked(noteId)) {
      return rejected("noteDelete", { noteId, failed: { target: "page", reason: "locked" } });
    }
    if (boardGeometryNow() >= lease.expires) {
      return deleteGuardRejection(noteId, "reservationExpired");
    }
    let phase = await readVerifiedFreshPhase(shared, layout, lease, [noteId]);
    if (!phase.ok) return deleteGuardRejection(noteId, phase.reason);
    const freshPage = phase.pages.get(noteId) ?? null;
    if (!freshPage || freshPage.type !== `${MODULE_ID}.note`) {
      return rejected("noteDelete", { noteId, failed: { target: "page", reason: "missing" } });
    }
    const freshDeleted = freshPage.system?.deleted
      ? deepClone(freshPage.system.deleted) : null;
    if (freshDeleted && localDeleted && !sameTrashMarker(freshDeleted, localDeleted)) {
      return rejected("noteDelete", {
        noteId, failed: { target: "page", reason: "conflict" }
      });
    }
    if (!freshDeleted && localDeleted) {
      // A peer restored the note after this client cached its trash marker. Never treat the
      // stale delete retry as a fresh delete or remove the restored note's card.
      return rejected("noteDelete", {
        noteId, failed: { target: "page", reason: "conflict" }
      });
    }
    if (freshDeleted) {
      // Repair only the pending card removal. The trash metadata (at/by/lastCard/undoId) is never
      // rewritten, so a retry cannot extend the trash or drop the saved card copy.
      if (phase.system.cards?.[noteId] === undefined) {
        return makeResult("noteDelete", true, {
          noteId,
          noop: true,
          reason: "alreadyTrashed",
          applied: { page: true, card: true }
        });
      }
      if (directEditBlocked(noteId)) {
        return rejected("noteDelete", { noteId, failed: { target: "page", reason: "locked" } });
      }
      if (boardGeometryNow() >= lease.expires) {
        return deleteGuardRejection(noteId, "reservationExpired");
      }
      let removalError = null;
      let removalResult = null;
      try {
        removalResult = await layout.update({
          [`system.cards.-=${noteId}`]: null,
          [lease.releasePath]: null
        });
      } catch (error) {
        removalError = error;
      }
      const removalAttempted = !removalError && removalResult !== null && removalResult !== false;
      const after = await readFreshUnleasedPhase(shared, layout, [noteId]).catch(() => null);
      const cardGone = after?.ok && after.system.cards?.[noteId] === undefined;
      if (!cardGone) {
        return makeResult("noteDelete", false, {
          noteId,
          partial: true,
          reason: "alreadyTrashed",
          applied: { page: true, card: false },
          failed: removalError
            ? { target: "layout", reason: directFailureReason(removalError) }
            : { target: "layout", reason: removalAttempted ? "rejected" : "uncertain" }
        });
      }
      if (after && !hasBoardReservation(after.flags, lease.key, lease.kind)) released = true;
      return makeResult("noteDelete", true, {
        noteId,
        repaired: true,
        reason: "alreadyTrashed",
        applied: { page: true, card: true },
        ...(!removalAttempted ? { recovered: true } : {})
      });
    }

    const storedCard = storedCardOf(phase.system.cards?.[noteId]);
    const metadata = trashMetadata(senderUserId, storedCard, undoId);
    if (directEditBlocked(noteId)) {
      return rejected("noteDelete", { noteId, failed: { target: "page", reason: "locked" } });
    }
    if (boardGeometryNow() >= lease.expires) {
      return deleteGuardRejection(noteId, "reservationExpired");
    }
    let pageError = null;
    let pageResult = null;
    try {
      pageResult = await livePage.update({ "system.deleted": metadata });
    } catch (error) {
      pageError = error;
    }
    const pageOk = !pageError && pageResult !== null && pageResult !== false;
    if (!pageOk) {
      const recovered = await readVerifiedFreshPhase(shared, layout, lease, [noteId])
        .catch(() => null);
      const recoveredPage = recovered?.ok ? recovered.pages.get(noteId) : null;
      const marker = recoveredPage?.system?.deleted ?? null;
      if (!(recovered?.ok && marker && sameTrashMarker(marker, metadata))) {
        if (!recovered?.ok) {
          const unleased = await readFreshUnleasedPhase(shared, layout, [noteId])
            .catch(() => null);
          const landedMarker = unleased?.ok ? unleased.pages.get(noteId)?.system?.deleted : null;
          if (unleased?.ok && landedMarker && sameTrashMarker(landedMarker, metadata)) {
            return makeResult("noteDelete", false, {
              noteId,
              partial: true,
              applied: { page: true, card: false },
              failed: { target: "layout", reason: "conflict" },
              reason: "conflict",
              deletedAt: metadata.at,
              lastCard: storedCard
            });
          }
        }
        if (pageError) {
          return makeResult("noteDelete", false, {
            noteId,
            partial: false,
            applied: { page: false, card: false },
            failed: { target: "page", reason: directFailureReason(pageError) }
          });
        }
        return makeResult("noteDelete", false, {
          noteId,
          partial: false,
          applied: { page: false, card: false },
          failed: { target: "page", reason: pageResult === null || pageResult === false
            ? "uncertain" : "rejected" }
        });
      }
    }

    // Recheck the claim and the fresh marker/card before removing the visible card. A failed page
    // write leaves the original error path above; a landed-but-unacknowledged marker proceeds
    // after fresh confirmation.
    const phase2 = await readVerifiedFreshPhase(shared, layout, lease, [noteId]);
    if (!phase2.ok) {
      return makeResult("noteDelete", false, {
        noteId,
        partial: true,
        applied: { page: true, card: false },
        failed: { target: "layout", reason: phase2.lease === true ? "conflict" : "missing" },
        reason: phase2.reason
      });
    }
    const page2 = phase2.pages.get(noteId) ?? null;
    const marker2 = page2?.system?.deleted ?? null;
    if (!marker2 || !sameTrashMarker(marker2, metadata)) {
      return makeResult("noteDelete", false, {
        noteId,
        partial: true,
        applied: { page: true, card: false },
        failed: { target: "page", reason: "conflict" },
        reason: "conflict"
      });
    }
    const freshCard2 = phase2.system.cards?.[noteId];
    if (freshCard2 !== undefined) {
      if (!sameGuardValue(freshCard2, storedCard)) {
        return makeResult("noteDelete", false, {
          noteId,
          partial: true,
          applied: { page: true, card: false },
          failed: { target: "layout", reason: "conflict" },
          reason: "conflict"
        });
      }
      if (directEditBlocked(noteId)) {
        return makeResult("noteDelete", false, {
          noteId,
          partial: true,
          applied: { page: true, card: false },
          failed: { target: "page", reason: "locked" },
          reason: "locked"
        });
      }
      if (boardGeometryNow() >= lease.expires) {
        return makeResult("noteDelete", false, {
          noteId,
          partial: true,
          applied: { page: true, card: false },
          failed: { target: "layout", reason: "conflict" },
          reason: "reservationExpired", deletedAt: metadata.at, lastCard: storedCard
        });
      }
      let layoutError = null;
      let layoutResult = null;
      try {
        layoutResult = await layout.update({
          [`system.cards.-=${noteId}`]: null,
          [lease.releasePath]: null
        });
      } catch (error) {
        layoutError = error;
      }
      const layoutAttempted = !layoutError && layoutResult !== null && layoutResult !== false;
      const after = await readFreshUnleasedPhase(shared, layout, [noteId]).catch(() => null);
      const cardGone = after?.ok && after.system.cards?.[noteId] === undefined;
      if (!cardGone) {
        return makeResult("noteDelete", false, {
          noteId,
          partial: true,
          applied: { page: true, card: false },
          failed: layoutError
            ? { target: "layout", reason: directFailureReason(layoutError) }
            : { target: "layout", reason: layoutAttempted ? "rejected" : "uncertain" },
          deletedAt: metadata.at,
          lastCard: storedCard
        });
      }
      if (after && !hasBoardReservation(after.flags, lease.key, lease.kind)) released = true;
    }
    return makeResult("noteDelete", true, {
      noteId,
      applied: { page: true, card: true },
      deletedAt: metadata.at,
      lastCard: storedCard
    });
  } finally {
    if (!released) await releaseBoardReservation(layout, lease.key);
  }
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
 * Restore one trashed note under one keyed per-card membership claim.
 *
 * The card is written first and `system.deleted` is cleared second, so a failed clear can never
 * leave a live (untrashed) note without its card. Validation reads fresh database snapshots;
 * only live embedded pages are updated. The keyed claim serializes restore against same-card
 * delete, restore, drag and history replay, including when a partial restore already wrote the
 * card and only needs to clear the original marker. The fresh lease and card/marker are rechecked
 * before the marker-clearing destructive phase.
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
  // A desk layout lives in the desk parent; never resolve it through shared.pages where a
  // same-id shadow could be mistaken for the configured layout document.
  const liveLayout = deskBindingDeclared()
    ? (layout && typeof layout.update === "function" ? layout : null)
    : liveEmbeddedPage(shared, layout);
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
    const acquired = await acquireBoardReservationWithRetry(shared, layout, senderUserId, {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      members: [{ kind: "cards", id: noteId }]
    });
    if (!acquired.ok) return restoreGuardRejection(noteId, acquired.reason);
    lease = acquired;
    if (!globalThis.game?.users?.get?.(senderUserId)) {
      return restoreGuardRejection(noteId, "missingActor");
    }
    if (boardGeometryNow() >= lease.expires) {
      return placementRejected(noteId, "conflict");
    }
    const checkedPage = await freshPage(shared, noteId);
    if (!checkedPage || checkedPage.type !== `${MODULE_ID}.note`) {
      return rejected("noteRestore", { noteId, failed: { target: "page", reason: "missing" } });
    }
    const checkedDeleted = checkedPage.system?.deleted;
    if (!checkedDeleted) {
      // A concurrent duplicate restore completed while this client waited for the card claim.
      return makeResult("noteRestore", true, {
        noteId,
        noop: true,
        reason: "notTrashed",
        applied: { card: false, page: false }
      });
    }
    if (!sameValue(checkedDeleted, markerBefore)) {
      return rejected("noteRestore", {
        noteId,
        failed: { target: "page", reason: "conflict" },
        reason: "conflict"
      });
    }
    let cardReused = localPlan.cardReused;
    let restoredCard = localPlan.restoredCard;
    let freshSystem;
    if (deskBindingDeclared()) {
      // In a split world the fresh note read above is a separate authoritative parent read.
      // Recheck the exact unexpired layout claim and relevant board/card state after it.
      const claimAfterRead = await verifyBoardReservation(shared, layout, lease);
      if (!claimAfterRead.ok) {
        if (claimAfterRead.missing || claimAfterRead.reason === "missing"
            || claimAfterRead.reason === "missingLayout") {
          return rejected("noteRestore", {
            noteId, failed: { target: "layout", reason: "missing" }
          });
        }
        if (["malformedFlags", "missingLease", "invalidKind", "invalidMembers", "invalidOperation"]
          .includes(claimAfterRead.reason)) {
          return rejected("noteRestore", {
            noteId, failed: { target: "layout", reason: "invalid" }
          });
        }
        return placementRejected(noteId, "conflict");
      }
      if (boardGeometryNow() >= lease.expires) {
        return placementRejected(noteId, "conflict");
      }
      freshSystem = claimAfterRead.fresh?.system ?? {};
    } else {
      freshSystem = lease.fresh.system ?? {};
    }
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
      freshSystem, checkedPage, noteId, checkedDeleted, parsedDestination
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
    const restoreEvidence = await recordRestoredCutMarkerEvidence(
      liveLayout, noteId, markerBefore
    );
    if (!restoreEvidence.ok) {
      return rejected("noteRestore", {
        noteId,
        failed: { target: "layout", reason: "rejected" }
      });
    }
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

    const refusedBeforeClear = (target, reason) => makeResult("noteRestore", false, {
      noteId,
      partial: true,
      applied: { card: true, page: false },
      failed: { target, reason },
      reason,
      cardReused,
      restoredCard
    });

    const verified = await verifyBoardReservation(shared, layout, lease);
    if (!verified.ok) {
      if (verified.missing || verified.reason === "missing"
          || verified.reason === "missingLayout") {
        return refusedBeforeClear("layout", "missing");
      }
      const reason = ["malformedFlags", "missingLease", "invalidKind"]
        .includes(verified.reason) ? "invalid" : "conflict";
      return refusedBeforeClear("layout", reason);
    }
    layoutCheck = verified.fresh;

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
    let livePage = liveEmbeddedPage(shared, pageCheck);
    if (!livePage) return refusedBeforeClear("page", "missing");

    // Recheck the live lease and detached page/card after the asynchronous marker preflight.
    const finalLease = await verifyBoardReservation(shared, layout, lease);
    if (!finalLease.ok) {
      const reason = ["malformedFlags", "missingLease", "invalidKind"].includes(finalLease.reason)
        ? "invalid" : (finalLease.missing || finalLease.reason === "missing"
          || finalLease.reason === "missingLayout" ? "missing" : "conflict");
      return refusedBeforeClear("layout", reason);
    }
    const finalCard = finalLease.fresh?.system?.cards?.[noteId];
    if (!isPlainObject(finalCard)) return refusedBeforeClear("layout", "missing");
    const finalCardCheck = validateRestoredCardPlacement(
      finalCard, finalLease.fresh.system?.subBoards ?? {}
    );
    if (!finalCardCheck.ok) return refusedBeforeClear("layout", finalCardCheck.reason);
    const finalPage = await freshPage(shared, noteId);
    if (!finalPage || finalPage.type !== `${MODULE_ID}.note`) {
      return refusedBeforeClear("page", "missing");
    }
    if (!finalPage.system?.deleted || !sameValue(finalPage.system.deleted, markerBefore)) {
      return refusedBeforeClear("page", "conflict");
    }
    if (deskBindingDeclared()) {
      // The page read is another separate parent read in a split world; recheck the exact
      // unexpired layout claim and restored card placement again after it before clearing marker.
      const finalVerified = await verifyBoardReservation(shared, layout, lease);
      if (!finalVerified.ok) {
        const reason = ["malformedFlags", "missingLease", "invalidKind", "invalidMembers",
          "invalidOperation"].includes(finalVerified.reason)
          ? "invalid" : (finalVerified.missing || finalVerified.reason === "missing"
            || finalVerified.reason === "missingLayout" ? "missing" : "conflict");
        return refusedBeforeClear("layout", reason);
      }
      const lastCard = finalVerified.fresh?.system?.cards?.[noteId];
      if (!isPlainObject(lastCard)) return refusedBeforeClear("layout", "missing");
      const lastCardCheck = validateRestoredCardPlacement(
        lastCard, finalVerified.fresh.system?.subBoards ?? {}
      );
      if (!lastCardCheck.ok) return refusedBeforeClear("layout", lastCardCheck.reason);
    }
    if (!globalThis.game?.users?.get?.(senderUserId)) {
      return refusedBeforeClear("page", "conflict");
    }
    if (directEditBlocked(noteId)) return refusedBeforeClear("page", "locked");
    if (boardGeometryNow() >= lease.expires) return refusedBeforeClear("layout", "conflict");
    livePage = liveEmbeddedPage(shared, finalPage);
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

/**
 * Trusted Cut note-deletion phases under an existing layout lease.
 *
 * The Cut guard passes its own lease only from trusted internal code (never from a message).
 * This helper never acquires a nested claim. It validates one detached fresh layout+page phase
 * before writing markers, persists marker progress for repair/restored-source detection, then
 * revalidates the lease and cards before one narrow card-removal layout update.
 */
export async function deleteCutSourceNotes(shared, {
  layout, lease, noteIds, senderUserId, undoId,
  validatePhase, recordProgress
} = {}) {
  if (!layout || !lease || !Array.isArray(noteIds) || !noteIds.length
      || typeof senderUserId !== "string" || !senderUserId
      || typeof undoId !== "string" || !undoId
      || typeof validatePhase !== "function") {
    return { ok: false, reason: "invalid" };
  }
  const uniqueNoteIds = [...new Set(noteIds)];
  const readPhase = () => readVerifiedFreshPhase(shared, layout, lease, uniqueNoteIds);
  const phaseFailure = phase => {
    if (!phase.ok) {
      if (phase.reason === "missing" || phase.reason === "missingLayout") {
        return { ok: false, reason: "missing-source" };
      }
      return { ok: false, reason: "partial-source" };
    }
    const verified = verifyBoardReservationSnapshot(lease, phase.snapshot);
    if (!verified.ok) return { ok: false, reason: "partial-source" };
    return null;
  };
  const validate = async (phase, kind) => {
    const failure = phaseFailure(phase);
    if (failure) return failure;
    const validation = await validatePhase({
      phase: kind,
      snapshot: phase.snapshot,
      freshSystem: phase.system,
      freshFlags: phase.flags,
      pages: phase.pages,
      pageOf: id => phase.pages.get(id) ?? null
    });
    if (!validation || validation.ok !== true) {
      return { ok: false, reason: validation?.reason ?? "source-conflict" };
    }
    const verified = verifyBoardReservationSnapshot(lease, phase.snapshot);
    if (!verified.ok) return { ok: false, reason: "partial-source" };
    return { ok: true, validation };
  };

  let phase = await readPhase();
  let checked = await validate(phase, "notes");
  if (!checked.ok) return checked;

  const priorMarkerIds = [];
  const liveNoteIds = [];
  for (const noteId of uniqueNoteIds) {
    const page = phase.pages.get(noteId) ?? null;
    if (!page || page.type !== `${MODULE_ID}.note`) {
      return { ok: false, reason: "missing-source" };
    }
    if (page.system?.deleted) priorMarkerIds.push(noteId);
    else liveNoteIds.push(noteId);
  }
  const persistedMarkers = new Map();
  const saveLandedProgress = async () => {
    const ids = [...new Set([...priorMarkerIds, ...persistedMarkers.keys()])];
    if (ids.length && typeof recordProgress === "function") {
      await recordProgress(ids).catch(() => false);
    }
  };

  for (const noteId of liveNoteIds) {
    if (directEditBlocked(noteId)) {
      await saveLandedProgress();
      return { ok: false, reason: "locked-source" };
    }
    if (boardGeometryNow() >= lease.expires) {
      await saveLandedProgress();
      return { ok: false, reason: "partial-source" };
    }
    const live = shared?.pages?.get?.(noteId) ?? null;
    if (!live || typeof live.update !== "function") {
      await saveLandedProgress();
      return { ok: false, reason: "missing-source" };
    }
    const metadata = trashMetadata(
      senderUserId, storedCardOf(phase.system.cards?.[noteId]), undoId
    );
    let error = null;
    let result = null;
    try {
      result = await live.update({ "system.deleted": metadata });
    } catch (writeError) {
      error = writeError;
    }
    const ok = !error && result !== null && result !== false;
    if (!ok) {
      const recovered = await readPhase().catch(() => null);
      const recoveredPage = recovered?.ok ? recovered.pages.get(noteId) : null;
      const marker = recoveredPage?.system?.deleted ?? null;
      if (!(recovered?.ok && marker && sameTrashMarker(marker, metadata))) {
        await saveLandedProgress();
        return { ok: false, reason: "partial-source" };
      }
      phase = recovered;
    }
    persistedMarkers.set(noteId, metadata);
  }

  // Verify every marker actually persisted before recording progress or removing cards.
  const markerPhase = await readPhase();
  if (!markerPhase.ok) {
    await saveLandedProgress();
    return { ok: false, reason: "partial-source" };
  }
  const verifiedMarkers = [];
  let missingMarker = false;
  for (const noteId of uniqueNoteIds) {
    const page = markerPhase.pages.get(noteId) ?? null;
    const marker = page?.system?.deleted ?? null;
    if (priorMarkerIds.includes(noteId)) {
      if (!marker || marker.by !== senderUserId || marker.undoId !== undoId) {
        await saveLandedProgress();
        return { ok: false, reason: "source-conflict" };
      }
      verifiedMarkers.push(noteId);
      continue;
    }
    const written = persistedMarkers.get(noteId);
    if (marker && written && sameTrashMarker(marker, written)) {
      verifiedMarkers.push(noteId);
      continue;
    }
    persistedMarkers.delete(noteId);
    missingMarker = true;
  }
  if (missingMarker) {
    const ids = [...new Set([...verifiedMarkers])];
    if (ids.length && typeof recordProgress === "function") {
      await recordProgress(ids).catch(() => false);
    }
    return { ok: false, reason: "partial-source" };
  }
  const markerIds = [...new Set(verifiedMarkers)];
  if (markerIds.length && typeof recordProgress === "function") {
    const saved = await recordProgress(markerIds);
    if (saved !== true) return { ok: false, reason: "partial-source" };
  }

  phase = await readPhase();
  checked = await validate(phase, "cards");
  if (!checked.ok) return checked;
  const layoutChanges = {};
  for (const noteId of uniqueNoteIds) {
    if (phase.system.cards?.[noteId] === undefined) continue;
    const page = phase.pages.get(noteId) ?? null;
    const marker = page?.system?.deleted;
    if (!marker || marker.by !== senderUserId || marker.undoId !== undoId) {
      return { ok: false, reason: "source-conflict" };
    }
    layoutChanges[`system.cards.-=${noteId}`] = null;
  }
  if (Object.keys(layoutChanges).length) {
    if (boardGeometryNow() >= lease.expires) return { ok: false, reason: "partial-source" };
    let error = null;
    let result = null;
    try {
      result = await layout.update(layoutChanges);
    } catch (writeError) {
      error = writeError;
    }
    const ok = !error && result !== null && result !== false;
    if (!ok) {
      const after = await readPhase().catch(() => null);
      if (!after?.ok
          || uniqueNoteIds.some(noteId => after.system.cards?.[noteId] !== undefined)) {
        return { ok: false, reason: "partial-source" };
      }
    }
  }
  return { ok: true };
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
