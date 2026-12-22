import { getLayout, isLayout } from "../../layouts/registry.mjs";
import { cardPorts } from "../../card-ports.mjs";
import { seededSkin, tiltForSkin } from "../../skins/registry.mjs";
import { originFromBox } from "../../sizing/geometry.mjs";
import { MAIN_PIN, resolveAttachment, sanitizeCardAnchors } from "../../presentation.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { templateMetaForBody } from "../../editor/session.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import { layoutDependencies, layoutRemovalUpdates, planNoteLinkPrune, planRouteWaypointPrune } from "../../board/graph.mjs";
import { readLinks } from "../../board/link-store.mjs";
import { planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import { planAnchorPrune } from "../../board/link-anchors.mjs";
import { assertUnlocked } from "../../edit-session.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MAX_NOTE_BODY_LENGTH, MODULE_ID, addMainAnchor,
  allSharedNoteList, clampCoordinate, cleanIncomingAppearance, cleanNoteSkin,
  commitSharedGraph, deepClone, isObject, layoutPage, liveSharedNotePages,
  notePageName, reportGraphFailure, requestIdOf, sanitizeAttachmentFields, sharedWorldWritable,
  unlockedOrReject, updateOrThrow
} from "../core.mjs";
import { acknowledgeWriteApplied, notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";
import { placeNewMember } from "../../visual-boards.mjs";
import { freeSpotCandidates } from "../../board/free-spot.mjs";
import {
  acquireBoardReservationWithRetry, boardGeometryNow, readFreshLayoutSnapshot,
  releaseBoardReservation, sameGuardValue, verifyBoardReservation,
  BOARD_RESERVATION_MEMBERSHIP
} from "../direct-board-guard.mjs";

/** Initial card geometry shared by fresh creation and the creation-retry recovery path. */
function buildInitialCard(fields, seeded, senderUserId) {
  const definition = getLayout(fields.layout);
  const initialWidth = definition.widths[0];
  const initialHeight = definition.minHeight ?? 120;
  const x = clampCoordinate(fields.x);
  const y = clampCoordinate(fields.y);
  const rotation = tiltForSkin(seeded);
  return {
    x,
    y,
    sizing: { mode: "auto", width: null, minHeight: null },
    // Initial main-pin (rotated top-center) world point. Seeded from the same center-rotation
    // geometry T10 uses, so the first automatic render cannot shift a tilted card.
    autoSizeOrigin: originFromBox({ x, y, w: initialWidth, h: initialHeight }, rotation),
    rotation,
    ports: ["right"],
    anchors: {
      main: { kind: "main", x: MAIN_PIN.x, y: MAIN_PIN.y, createdBy: senderUserId }
    }
  };
}

function isKeyedPage(page) {
  const version = page?.system?.linkStorageVersion;
  return Number.isInteger(version) && version >= 1;
}

/**
 * Turn a pure projected-link plan into one page update.
 *
 * Version-0 pages keep the legacy `system.links` array for rollout compatibility (the documented
 * Phase 2 rule); a keyed page never writes that array. It gets one dotted field change per link
 * via `planPatchLink`, and removals become tombstone-first `planDeleteLink` plans. Links that a
 * concurrent writer already tombstoned are simply absent from the projection and are skipped
 * instead of being resurrected.
 */
function linkPlanForPage(page, plan, { at, by, reason }) {
  if (!plan.changed) return { ok: true, changes: null };
  if (!isKeyedPage(page)) {
    const before = readLinks(page);
    return {
      ok: true,
      changes: { "system.links": deepClone(plan.links) },
      inverse: () => ({ "system.links": deepClone(before) })
    };
  }

  const changes = {};
  const inverseSpecs = [];
  for (const patch of plan.patches ?? []) {
    const planned = planPatchLink(page, patch.id, patch.fields);
    if (!planned.ok) {
      if (planned.reason === "tombstoned" || planned.reason === "missing-link") continue;
      return { ok: false, reason: planned.reason };
    }
    Object.assign(changes, planned.changes);
    inverseSpecs.push({ id: patch.id, fields: patch.previous });
  }
  for (const deletion of plan.deletes ?? []) {
    const planned = planDeleteLink(page, deletion.id, { at, by, reason });
    if (!planned.ok) {
      if (planned.reason === "tombstoned" || planned.reason === "missing-link") continue;
      return { ok: false, reason: planned.reason };
    }
    Object.assign(changes, planned.changes);
  }
  if (!Object.keys(changes).length) return { ok: true, changes: null };
  return {
    ok: true,
    changes,
    inverse: () => {
      const inverse = {};
      for (const spec of inverseSpecs) {
        const planned = planPatchLink(page, spec.id, spec.fields);
        if (planned.ok) Object.assign(inverse, planned.changes);
      }
      return inverse;
    }
  };
}

/**
 * Build per-page narrow updates for route-waypoint cleanup or survivor pruning. Every note is
 * read through `readLinks`, so a migrated page is never mistaken for an empty legacy one.
 */
function linkCleanupEntries(shared, noteIds, {
  skipIds = null, removedPins = null, prune = false, at = Date.now(), by = "", reason = "cleanup"
} = {}) {
  const ids = noteIds instanceof Set ? noteIds : new Set(noteIds ?? []);
  const skip = skipIds instanceof Set ? skipIds : new Set(skipIds ?? []);
  const entries = [];
  for (const page of allSharedNoteList(shared)) {
    if (skip.has(page.id)) continue;
    const projected = { id: page.id, links: readLinks(page) };
    const plan = prune
      ? planNoteLinkPrune(projected, ids, removedPins)
      : planRouteWaypointPrune(projected, ids);
    if (!plan.changed) continue;
    const built = linkPlanForPage(page, plan, { at, by, reason });
    if (!built.ok) return { ok: false, reason: built.reason };
    if (!built.changes) continue;
    entries.push({ page, changes: built.changes, inverse: built.inverse });
  }
  return { ok: true, entries };
}

/**
 * Apply narrow graph writes without a whole-document snapshot. A failure reverses only the
 * per-link keys/layout keys this operation wrote; it never rewrites an unrelated link map or a
 * whole `cards`/`labels`/`pins`/`pinLinks` map.
 */
async function applyNarrowGraphWrites({ label, layout, layoutChanges, layoutRollback, entries }) {
  if (layout && layoutChanges && Object.keys(layoutChanges).length) {
    try {
      await updateOrThrow(layout, layoutChanges, label);
    } catch (err) {
      console.error(`Journalinator: ${label} failed`, err);
      return { ok: false, rolledBack: true };
    }
  }
  const applied = [];
  for (const entry of entries) {
    try {
      await updateOrThrow(entry.page, entry.changes, label);
      applied.push(entry);
    } catch (err) {
      console.error(`Journalinator: ${label} failed`, err);
      let rolledBack = true;
      for (const done of [entry, ...applied.reverse()]) {
        let inverse = null;
        try {
          inverse = done.inverse?.() ?? null;
        } catch {
          inverse = null;
        }
        if (!inverse || !Object.keys(inverse).length) continue;
        try {
          await done.page.update(inverse);
        } catch {
          rolledBack = false;
        }
      }
      if (layout && layoutRollback && Object.keys(layoutRollback).length) {
        try {
          await layout.update(layoutRollback);
        } catch {
          rolledBack = false;
        }
      }
      return { ok: false, rolledBack };
    }
  }
  return { ok: true };
}

function guardCreateError(reason) {
  return ["malformedFlags", "missingLayout", "missingActor", "invalidKind",
    "reservationRejected"].includes(reason) ? "invalid" : "destination";
}

function boardsMatch(localBoards, freshBoards, boardId) {
  return sameGuardValue(localBoards?.[boardId] ?? null, freshBoards?.[boardId] ?? null);
}

/**
 * Creates a fresh v2 note and its layout card. Body/layout/skin/coordinate validation
 * happens before any document write. If the card cannot be created, the just-created
 * page is deleted again so no orphan note survives. Direct mode additionally holds a
 * membership reservation against board geometry mutations and validates the fresh
 * authoritative destination before creating a page or writing a card.
 */
export async function createV2NotePage(shared, fields, senderUserId, {
  noteId, source = "create", requestId = null, ownership = null, directGuard = false
} = {}) {
  const id = typeof noteId === "string" && DOCUMENT_ID_RE.test(noteId)
    ? noteId : foundry.utils.randomID();
  const body = typeof fields?.body === "string" ? fields.body : null;
  if (body === null || body.length > MAX_NOTE_BODY_LENGTH) return { error: "invalid" };
  const creationTypeId = normalizeCreationTypeId(fields?.creationTypeId);
  if (!isLayout(fields?.layout)) return { error: "invalid" };
  const skin = cleanNoteSkin(fields?.skin);
  if (!skin) return { error: "invalid" };
  if (!Number.isFinite(fields?.x) || !Number.isFinite(fields?.y)) return { error: "invalid" };

  const template = templateMetaForBody(body, normalizeTemplateMeta(fields?.template), {
    selectedLayout: fields.layout === "profile" ? "profile" : "plain"
  });
  const hasAppearance = fields?.appearance !== undefined && fields?.appearance !== null;
  let appearance = null;
  if (hasAppearance && source === "create") {
    // Fresh creation accepts only a complete current write envelope. Unknown
    // versions remain opaque exclusively on copy/paste/transfer paths.
    try {
      appearance = validatedCreationAppearance(fields.appearance);
    } catch {
      return { error: "invalid" };
    }
  } else if (hasAppearance) {
    appearance = cleanIncomingAppearance(fields.appearance);
  }

  const layout = layoutPage(shared);
  if (!layout) return { error: "invalid" };
  const requestedBoardId = fields.boardId ?? null;

  const deleteFailedPage = async page => {
    if (page && !requestId) await page.delete().catch(() => {});
  };

  // The page and layout card together mark a completed request. A new GM tab can
  // acknowledge a retry after the first GM committed it without its in-memory cache.
  if (requestId) {
    const previous = allSharedNoteList(shared).find(page => {
      const receipt = page.flags?.[MODULE_ID]?.creationRequest;
      return receipt?.id === requestId && receipt.source === source && receipt.userId === senderUserId;
    });
    if (previous) {
      let card = layout.system.cards?.[previous.id] ?? null;
      // A previous attempt can have created the page and failed before the layout card landed.
      // Retrying the same request must repair that page instead of rejecting it or allocating a
      // duplicate note. The card construction is repeated only on this recovery path.
      const needsRepair = !card && !previous.system.deleted;
      if (needsRepair) {
        card = buildInitialCard(fields, previous.system.skin, senderUserId);
        const boardId = placeNewMember(layout.system.subBoards, card, "cards", requestedBoardId);
        if (!boardId) return { error: "destination" };
        card.boardId = boardId;
      }
      if (!card?.boardId || !placeNewMember(layout.system.subBoards, card, "cards", card.boardId)) {
        return { error: "destination" };
      }
      if (!needsRepair || !directGuard) {
        if (needsRepair) {
          try {
            await layout.update({ [`system.cards.${previous.id}`]: card });
          } catch (err) {
            console.error("Journalinator: note card recovery failed", err);
            return { error: "invalid" };
          }
          if (!placeNewMember(layout.system.subBoards, card, "cards", card.boardId)) {
            return { error: "destination" };
          }
        } else if (directGuard) {
          // Validate a completed replay against the fresh destination as well, without
          // publishing a reservation because no page or card is being written.
          const fresh = await readFreshLayoutSnapshot(shared, layout);
          if (!fresh.ok) return { error: "destination" };
          const freshSubBoards = isObject(fresh.system?.subBoards)
            ? fresh.system.subBoards : {};
          const freshCard = fresh.system?.cards?.[previous.id] ?? null;
          if (!sameGuardValue(card, freshCard)
              || !boardsMatch(layout.system?.subBoards, freshSubBoards, card.boardId)
              || placeNewMember(freshSubBoards, card, "cards", card.boardId) !== card.boardId) {
            return { error: "destination" };
          }
        }
        return {
          page: previous, card, skin: previous.system.skin, replayed: true,
          creationTypeId: normalizeCreationTypeId(previous.system.creationTypeId)
        };
      }
      const lease = await acquireBoardReservationWithRetry(shared, layout, senderUserId, {
        kind: BOARD_RESERVATION_MEMBERSHIP
      });
      if (!lease.ok) return { error: guardCreateError(lease.reason) };
      try {
        const freshSubBoards = isObject(lease.fresh.system?.subBoards)
          ? lease.fresh.system.subBoards : {};
        const localCurrent = layout.system?.cards?.[previous.id] ?? null;
        const freshCurrent = lease.fresh.system?.cards?.[previous.id] ?? null;
        const freshBoardId = placeNewMember(freshSubBoards, card, "cards", requestedBoardId);
        if (!sameGuardValue(localCurrent, freshCurrent) || !freshBoardId
            || freshBoardId !== card.boardId
            || !boardsMatch(layout.system?.subBoards, freshSubBoards, card.boardId)) {
          return { error: "destination" };
        }
        if (boardGeometryNow() >= lease.expires) return { error: "destination" };
        card.boardId = freshBoardId;
        let updated;
        try {
          updated = await layout.update({ [`system.cards.${previous.id}`]: card });
        } catch (err) {
          console.error("Journalinator: note card recovery failed", err);
          return { error: "invalid" };
        }
        if (updated === null || updated === false) return { error: "invalid" };
        if (!placeNewMember(freshSubBoards, card, "cards", card.boardId)) {
          return { error: "destination" };
        }
        return {
          page: previous, card, skin: previous.system.skin, replayed: true,
          creationTypeId: normalizeCreationTypeId(previous.system.creationTypeId)
        };
      } finally {
        await releaseBoardReservation(layout, lease.key);
      }
    }
  }

  const seeded = seededSkin(skin, id);
  const card = buildInitialCard(fields, seeded, senderUserId);
  const localBoardId = placeNewMember(layout.system.subBoards, card, "cards", requestedBoardId);
  // The initial point is not on any board's cork (or not on the explicitly requested board).
  // Report that distinctly from a later destination/race failure so the UI can explain it.
  if (!localBoardId) return { error: "offBoard" };
  card.boardId = localBoardId;

  let createdAt = 0;
  const createPage = async () => {
    createdAt = Date.now();
    try {
      return await JournalEntryPage.create({
        _id: id,
        name: notePageName(id),
        type: `${MODULE_ID}.note`,
        ...(ownership && typeof ownership === "object" && !Array.isArray(ownership)
          ? { ownership: deepClone(ownership) } : {}),
        ...(requestId ? { flags: {
          [MODULE_ID]: { creationRequest: { id: requestId, source, userId: senderUserId } }
        } } : {}),
        system: {
          schemaVersion: 2,
          body,
          revision: 0,
          layout: fields.layout,
          skin: seeded,
          template,
          ...(creationTypeId ? { creationTypeId } : {}),
          attachment: {
            mainPinEnabled: true,
            mainSnapRadius: 24,
            minorSnapRadius: 6,
            pinStyle: "default"
          },
          links: [],
          ...(appearance ? { appearance } : {}),
          authorId: senderUserId,
          createdAt,
          updatedAt: createdAt,
          deleted: null,
          lastSave: null
        }
      }, { parent: shared, keepId: true });
    } catch (err) {
      console.error("Journalinator: note creation failed", err);
      return null;
    }
  };

  if (!directGuard) {
    const page = await createPage();
    if (!page) return { error: "invalid" };
    const freshBoardId = placeNewMember(layout.system.subBoards, card, "cards", requestedBoardId);
    if (!freshBoardId) return { error: "destination" };
    card.boardId = freshBoardId;
    try {
      await layout.update({ [`system.cards.${page.id}`]: card });
    } catch (err) {
      console.error("Journalinator: note card creation failed", err);
      // Keep the receipt-bearing page for a retry of the same request ID.
      if (!requestId) await page.delete().catch(() => {});
      return { error: "invalid" };
    }
    Hooks.callAll("journalinatorNoteCreated", {
      noteId: page.id,
      authorId: senderUserId,
      body,
      previousBody: "",
      layout: fields.layout,
      skin: seeded,
      template,
      ...(creationTypeId ? { creationTypeId } : {}),
      revision: 0,
      source: source === "paste" ? "paste" : "create",
      createdAt
    });
    return { page, card, skin: seeded, template, creationTypeId };
  }

  const lease = await acquireBoardReservationWithRetry(shared, layout, senderUserId, {
    kind: BOARD_RESERVATION_MEMBERSHIP
  });
  if (!lease.ok) return { error: guardCreateError(lease.reason) };
  let page = null;
  try {
    const freshSubBoards = isObject(lease.fresh.system?.subBoards)
      ? lease.fresh.system.subBoards : {};
    const freshBoardId = placeNewMember(freshSubBoards, card, "cards", requestedBoardId);
    if (!freshBoardId || freshBoardId !== localBoardId
        || !boardsMatch(layout.system?.subBoards, freshSubBoards, localBoardId)) {
      return { error: "destination" };
    }
    page = await createPage();
    if (!page) return { error: "invalid" };

    // Page creation is asynchronous: confirm the fresh destination and our live membership
    // claim again before writing the layout card.
    const verified = await verifyBoardReservation(shared, layout, lease);
    if (!verified.ok) {
      await deleteFailedPage(page);
      return { error: guardCreateError(verified.reason) };
    }
    const verifiedSubBoards = isObject(verified.fresh.system?.subBoards)
      ? verified.fresh.system.subBoards : {};
    const verifiedBoardId = placeNewMember(verifiedSubBoards, card, "cards", requestedBoardId);
    if (!verifiedBoardId || verifiedBoardId !== localBoardId
        || !boardsMatch(layout.system?.subBoards, verifiedSubBoards, localBoardId)) {
      await deleteFailedPage(page);
      return { error: "destination" };
    }
    card.boardId = verifiedBoardId;
    let updated;
    try {
      updated = await layout.update({ [`system.cards.${page.id}`]: card });
    } catch (err) {
      console.error("Journalinator: note card creation failed", err);
      await deleteFailedPage(page);
      return { error: "invalid" };
    }
    if (updated === null || updated === false) {
      await deleteFailedPage(page);
      return { error: "invalid" };
    }

    // Fired only after both the page and its card exist, so activity can count a real creation.
    Hooks.callAll("journalinatorNoteCreated", {
      noteId: page.id,
      authorId: senderUserId,
      body,
      previousBody: "",
      layout: fields.layout,
      skin: seeded,
      template,
      ...(creationTypeId ? { creationTypeId } : {}),
      revision: 0,
      source: source === "paste" ? "paste" : "create",
      createdAt
    });
    return { page, card, skin: seeded, template, creationTypeId };
  } finally {
    await releaseBoardReservation(layout, lease.key);
  }
}

/** Card size for free-spot placement, reading v2 sizing before legacy width/height. */
function placementSize(card) {
  const manualWidth = card?.sizing?.mode === "manual" ? card.sizing.width : null;
  const manualHeight = card?.sizing?.mode === "manual" ? card.sizing.minHeight : null;
  return {
    w: Number.isFinite(manualWidth) && manualWidth > 0 ? manualWidth
      : Number.isFinite(card?.width) && card.width > 0 ? card.width : 220,
    h: Number.isFinite(manualHeight) && manualHeight > 0 ? manualHeight
      : Number.isFinite(card?.height) && card.height > 0 ? card.height : 120
  };
}

/** Spiral search for a free spot near `(x,y)` that doesn't overlap any existing card (prototype's `free()`). */
function findFreeSpot(cards, w, h, nearX, nearY) {
  for (const { x, y } of freeSpotCandidates(nearX, nearY)) {
      const overlaps = Object.values(cards).some(c => {
        const { w: cw, h: ch } = placementSize(c);
        return !(x + w + 16 < c.x || x > c.x + cw + 16 || y + h + 16 < c.y || y > c.y + ch + 16);
      });
      if (!overlaps) return { x, y };
  }
  return { x: nearX, y: nearY };
}

export async function handlePasteNote(shared, message, senderUserId) {
      // Clipboard/publish carries the current v2 payload only. Fresh page, fresh card,
      // revision 0; no legacy block arrays and no source identity are accepted.
      if (!sharedWorldWritable(shared)) {
        notifyUser(senderUserId, t("JN.Notices.IncompatibleData"));
        return false;
      }
      const created = await createV2NotePage(shared, {
        body: message.body, layout: message.layout, skin: message.skin,
        template: message.template,
        creationTypeId: normalizeCreationTypeId(message.creationTypeId),
        appearance: isObject(message.appearance) ? message.appearance : null,
        x: message.x, y: message.y, boardId: message.boardId
      }, senderUserId, { source: "paste", requestId: requestIdOf(message.requestId) });
      if (created.error) {
        notifyUser(senderUserId, t("JN.Notices.InvalidNotePayload"));
        return false;
      }
      if (!created.replayed) {
        acknowledgeWriteApplied(senderUserId, { kind: "paste", noteId: created.page.id });
      }
      return true;
}

export async function handleSetNoteAttachment(shared, message, senderUserId) {
      const pages = liveSharedNotePages(shared, message.noteIds);
      const fields = sanitizeAttachmentFields(message.fields);
      if (!pages || !fields) return;
      if (!unlockedOrReject(pages.map(page => page.id), senderUserId)) return;
      const pageWrites = pages.map(page => {
        const existing = page.system.attachment && typeof page.system.attachment === "object"
          ? page.system.attachment : {};
        return [page, { "system.attachment": { ...existing, ...fields } }];
      });
      const applied = await commitSharedGraph({
        label: "attachment update", pageWrites, pages
      });
      if (!applied.ok) reportGraphFailure(senderUserId, applied);
      return;
}

export async function handleDeleteNote(shared, message, senderUserId) {
      const page = shared.pages.get(message.noteId);
      if (!page || page.type !== `${MODULE_ID}.note` || page.system.deleted) return false;
      const layout = layoutPage(shared);
      const lastCard = layout?.system.cards[message.noteId] ?? null;
      const undoId = typeof message.undoId === "string" && DOCUMENT_ID_RE.test(message.undoId)
        ? message.undoId : null;
      // Route A deletion policy: remove only this note's waypoints from every shared link (trashed
      // owners included, so a later restore cannot reattach them). Links and their ids survive.
      const cleanup = linkCleanupEntries(shared, [page.id], {
        at: Date.now(), by: senderUserId, reason: "route-cleanup"
      });
      if (!cleanup.ok) {
        console.error(`Journalinator: note deletion cleanup rejected (${cleanup.reason})`);
        return false;
      }
      if (!unlockedOrReject([
        page.id, ...cleanup.entries.map(entry => entry.page.id)
      ], senderUserId)) return false;
      // Route-owner changes and the note's deleted metadata are written as narrow per-key updates.
      // A failure reverses only the keys this delete wrote; it never restores whole link arrays or
      // the card map. The ack lands only after every write succeeded.
      const priorDeleted = deepClone(page.system.deleted ?? null);
      const entries = [...cleanup.entries, {
        page,
        changes: { "system.deleted": { at: Date.now(), by: senderUserId, lastCard, undoId } },
        // Capture the prior value now: a lazy `page.system.deleted` read would see the marker this
        // operation just wrote and "restore" the failed deletion instead of removing it.
        inverse: () => ({ "system.deleted": deepClone(priorDeleted) })
      }];
      const applied = await applyNarrowGraphWrites({
        label: "note deletion",
        layout,
        layoutChanges: layout ? { [`system.cards.-=${message.noteId}`]: null } : null,
        layoutRollback: layout && lastCard ? { [`system.cards.${message.noteId}`]: lastCard } : null,
        entries
      });
      if (!applied.ok) {
        reportGraphFailure(senderUserId, applied);
        return false;
      }
      // Confirm only after the note, its card and every route owner both landed. The requester
      // shows the recovery notice from this ack, so a failed delete never claims success.
      acknowledgeWriteApplied(senderUserId, { kind: "delete", undoId });
      return true;
}

export async function handleDeleteNotes(shared, message, senderUserId) {
      if (!Array.isArray(message.noteIds) || !message.noteIds.length
          || message.noteIds.length > MAX_NOTE_BATCH) return false;
      if (new Set(message.noteIds).size !== message.noteIds.length) return false;
      const pages = liveSharedNotePages(shared, message.noteIds);
      if (!pages) return false;
      const layout = layoutPage(shared);
      const undoId = typeof message.undoId === "string" && DOCUMENT_ID_RE.test(message.undoId)
        ? message.undoId : null;
      const deletedIds = new Set(message.noteIds);
      // Remove every deleted note's route waypoints in one pass. Links and their ids survive;
      // keyed pages get one routeAnchors field change per touched link.
      const cleanup = linkCleanupEntries(shared, deletedIds, {
        at: Date.now(), by: senderUserId, reason: "route-cleanup"
      });
      if (!cleanup.ok) {
        console.error(`Journalinator: note group deletion cleanup rejected (${cleanup.reason})`);
        return false;
      }
      // The whole selection plus every route owner it touches must be unlocked before any write.
      if (!unlockedOrReject([
        ...message.noteIds, ...cleanup.entries.map(entry => entry.page.id)
      ], senderUserId)) return false;

      const lastCards = new Map(pages.map(page => [page.id, layout?.system.cards?.[page.id] ?? null]));
      const deletedAt = Date.now();
      const entries = [...cleanup.entries];
      for (const page of pages) {
        const priorDeleted = deepClone(page.system.deleted ?? null);
        entries.push({
          page,
          changes: {
            "system.deleted": {
              at: deletedAt, by: senderUserId, lastCard: lastCards.get(page.id), undoId
            }
          },
          inverse: () => ({ "system.deleted": deepClone(priorDeleted) })
        });
      }
      const layoutChanges = layout
        ? Object.fromEntries(message.noteIds.map(noteId => [`system.cards.-=${noteId}`, null]))
        : null;
      const layoutRollback = layout
        ? Object.fromEntries(message.noteIds
          .filter(noteId => lastCards.get(noteId))
          .map(noteId => [`system.cards.${noteId}`, lastCards.get(noteId)]))
        : null;
      const applied = await applyNarrowGraphWrites({
        label: "note group deletion",
        layout,
        layoutChanges,
        layoutRollback,
        entries
      });
      if (!applied.ok) {
        reportGraphFailure(senderUserId, applied);
        return false;
      }
      acknowledgeWriteApplied(senderUserId, {
        kind: "delete", undoId, noteIds: [...message.noteIds]
      });
      return true;
}

export async function handleRestoreNote(shared, message, senderUserId) {
      const page = shared.pages.get(message.noteId);
      if (!page || page.type !== `${MODULE_ID}.note` || !page.system.deleted) return false;
      if (message.undoId !== undefined
          && (typeof message.undoId !== "string" || !DOCUMENT_ID_RE.test(message.undoId)
            || page.system.deleted.undoId !== message.undoId || page.system.deleted.by !== senderUserId)) return false;
      if (!unlockedOrReject(message.noteId, senderUserId)) return false;
      const layout = layoutPage(shared);
      const lastCard = page.system.deleted.lastCard;
      const cardSize = card => {
        const width = card?.sizing?.mode === "manual" ? card.sizing.width : card?.width;
        const height = card?.sizing?.mode === "manual" ? card.sizing.minHeight : card?.height;
        return {
          w: Number.isFinite(width) && width > 0 ? width : 220,
          h: Number.isFinite(height) && height > 0 ? height : 120
        };
      };
      let spot;
      if (layout && lastCard) {
        const cards = layout.system.cards ?? {};
        const { w, h } = cardSize(lastCard);
        const occupied = Object.values(cards).some(c => {
          const size = cardSize(c);
          return !(lastCard.x + w + 16 < c.x || lastCard.x > c.x + size.w + 16
            || lastCard.y + h + 16 < c.y || lastCard.y > c.y + size.h + 16);
        });
        spot = occupied ? findFreeSpot(cards, w, h, lastCard.x, lastCard.y) : { x: lastCard.x, y: lastCard.y };
      } else {
        spot = findFreeSpot(layout?.system.cards ?? {}, 220, 120, 0, 0);
      }

      // Copy the whole stored card back instead of hand-picking geometry, so anchor registries
      // (and any future card fields) survive a trash/restore roundtrip.
      let restoredCard = null;
      if (layout) {
        restoredCard = lastCard
          ? { ...foundry.utils.deepClone(lastCard), x: spot.x, y: spot.y, ports: cardPorts(lastCard) }
          : {
            x: spot.x, y: spot.y,
            sizing: { mode: "auto", width: null, minHeight: null },
            autoSizeOrigin: { x: spot.x + 110, y: spot.y },
            rotation: 0, ports: cardPorts(lastCard)
          };
        // Restoring an old main pin must not reattach a main the note had deliberately disabled.
        // Stored anchors (including a retained main) are copied; only a missing main is invented
        // when the attachment still wants one.
        const restoredAnchors = sanitizeCardAnchors(restoredCard.anchors);
        restoredCard.anchors = resolveAttachment(page).mainPinEnabled
          ? addMainAnchor(restoredAnchors, page.system.authorId ?? "")
          : restoredAnchors;
      }
      // The Foundry page name is a permanent `jn-note-<id>` value; restore never renames it.
      // The card is written first and the deleted marker last: a failed card write leaves the note
      // in the trash (no cardless live note), and a failed marker clear leaves a trashed note whose
      // card already exists, which a retry can clear without moving it. Links are never written, so
      // keyed links and tombstones survive a trash/restore roundtrip untouched.
      if (restoredCard) {
        try {
          await layout.update({ [`system.cards.${message.noteId}`]: restoredCard });
        } catch (err) {
          console.error("Journalinator: note restore card write failed", err);
          return false;
        }
      }
      try {
        await page.update({ "system.deleted": null });
      } catch (err) {
        console.error("Journalinator: note restore marker clear failed", err);
        return false;
      }
      acknowledgeWriteApplied(senderUserId, { kind: "restore", noteId: message.noteId });
      return true;
}

export async function handleEmptyTrash(shared, message, senderUserId) {
      if (!game.users.get(senderUserId)?.isGM) return false; // only the GM may permanently empty the trash (spec §10/§11)
      const trashed = shared.pages.filter(p => p.type === `${MODULE_ID}.note` && p.system.deleted);
      const trashedIds = new Set(trashed.map(p => p.id));
      if (!trashedIds.size) return false;
      const layout = layoutPage(shared);
      const dependencies = layout
        ? layoutDependencies(layout.system, trashedIds)
        : { labels: [], pins: [], pinLinks: [] };
      const removedPins = new Set(dependencies.pins.map(id => `p:${id}`));
      const deletedAt = Date.now();
      // Compute survivor link changes before the irreversible delete. Keyed pages get a per-link
      // field patch or tombstone; version-0 pages keep the legacy array for rollout compatibility.
      const survivors = linkCleanupEntries(shared, trashedIds, {
        skipIds: trashedIds,
        removedPins,
        prune: true,
        at: deletedAt,
        by: senderUserId,
        reason: "trash"
      });
      if (!survivors.ok) {
        console.error(`Journalinator: permanent trash link cleanup rejected (${survivors.reason})`);
        return false;
      }
      if (!unlockedOrReject([
        ...trashedIds, ...survivors.entries.map(entry => entry.page.id)
      ], senderUserId)) return false;

      // Independent keyed writes with explicit partial outcomes: no snapshot and no whole-map
      // rollback. A failure leaves the trash entry in place so a GM retry can finish the cleanup.
      let appliedSurvivors = 0;
      let failedSurvivors = 0;
      for (const entry of survivors.entries) {
        try {
          await updateOrThrow(entry.page, entry.changes, "permanent trash cleanup");
          appliedSurvivors += 1;
        } catch (err) {
          failedSurvivors += 1;
          console.error("Journalinator: permanent trash survivor cleanup failed", err);
        }
      }
      if (failedSurvivors) {
        notifyUser(senderUserId, t("JN.Notices.RollbackFailed"));
        return false;
      }
      if (layout) {
        const updates = layoutRemovalUpdates(dependencies, trashedIds);
        if (Object.keys(updates).length) {
          try {
            await updateOrThrow(layout, updates, "permanent trash layout cleanup");
          } catch (err) {
            console.error("Journalinator: permanent trash layout cleanup failed", err);
            if (appliedSurvivors) notifyUser(senderUserId, t("JN.Notices.RollbackFailed"));
            return false;
          }
        }
      }
      try {
        await JournalEntryPage.deleteDocuments([...trashedIds], { parent: shared });
      } catch (err) {
        console.error("Journalinator: permanent trash deletion failed", err);
        if (appliedSurvivors) notifyUser(senderUserId, t("JN.Notices.RollbackFailed"));
        return false;
      }
      // Permanent deletion can leave a live shared link pointing at a card that no longer exists;
      // prune any minor anchors that lost their last reference. Only unreferenced minor keys are
      // deleted; no card registry, link array or link map is replaced. Soft delete keeps its card.
      if (layout) {
        const skipNoteIds = new Set(allSharedNoteList(shared)
          .map(page => page.id)
          .filter(noteId => !assertUnlocked(noteId).ok));
        const anchorChanges = planAnchorPrune(allSharedNoteList(shared), layout, { skipNoteIds });
        if (Object.keys(anchorChanges).length) {
          try {
            await layout.update(anchorChanges);
          } catch (err) {
            console.error("Journalinator: anchor cleanup after permanent delete failed", err);
          }
        }
      }
      // T5 owns history deletion. Fire the activity hook once after pages/cards/anchors are gone.
      Hooks.callAll("journalinatorNotesPermanentlyDeleted", {
        noteIds: [...trashedIds],
        byUserId: senderUserId
      });
      acknowledgeWriteApplied(senderUserId, { kind: "trash", noteIds: [...trashedIds] });
      return true;
}
