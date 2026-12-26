import { getLayout, isLayout } from "../../layouts/registry.mjs";
import { seededSkin, tiltForSkin } from "../../skins/registry.mjs";
import { originFromBox } from "../../sizing/geometry.mjs";
import { MAIN_PIN } from "../../presentation.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { allowPlayersEditMainDesk } from "../../store/direct-permissions.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { templateMetaForBody } from "../../editor/session.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BODY_LENGTH, MODULE_ID,
  allSharedNoteList, clampCoordinate, cleanIncomingAppearance, cleanNoteSkin,
  deepClone, isObject, layoutPage, notePageName, sharedWorldWritable
} from "../core.mjs";
import { placeNewMember } from "../../visual-boards.mjs";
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
  noteId, source = "create", requestId = null, ownership = null
} = {}) {
  const id = typeof noteId === "string" && DOCUMENT_ID_RE.test(noteId)
    ? noteId : foundry.utils.randomID();
  const body = typeof fields?.body === "string" ? fields.body : null;
  if (body === null || body.length > MAX_NOTE_BODY_LENGTH) return { error: "invalid" };
  // A creation caller cannot attach shared ownership grants before GM consent is enabled.
  if (ownership && !allowPlayersEditMainDesk()) return { error: "forbidden" };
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
      if (!needsRepair) {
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
