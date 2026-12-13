import { getLayout, isLayout } from "../../layouts/registry.mjs";
import { cardPorts } from "../../card-ports.mjs";
import { seededSkin, tiltForSkin } from "../../skins/registry.mjs";
import { originFromBox } from "../../sizing/geometry.mjs";
import { MAIN_PIN, resolveAttachment, sanitizeCardAnchors } from "../../presentation.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { templateMetaForBody } from "../../editor/session.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import { layoutDependencies, layoutRemovalUpdates, pruneNoteLinks } from "../../board/graph.mjs";
import { removeRouteWaypointsFor } from "../../route-notes.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MAX_NOTE_BODY_LENGTH, MODULE_ID, addMainAnchor,
  allSharedNoteList, clampCoordinate, cleanIncomingAppearance, cleanNoteSkin,
  commitSharedGraph, deepClone, isObject, layoutPage, liveSharedNotePages,
  notePageName, pruneSharedAnchors, reportGraphFailure, requestIdOf, routeWaypointCleanup,
  sanitizeAttachmentFields, sharedWorldWritable, unlockedOrReject
} from "../core.mjs";
import { acknowledgeWriteApplied, notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";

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

/**
 * Creates a fresh v2 note and its layout card. Body/layout/skin/coordinate validation
 * happens before any document write. If the card cannot be created, the just-created
 * page is deleted again so no orphan note survives.
 */
export async function createV2NotePage(shared, fields, senderUserId, {
  noteId, source = "create", requestId = null, ownership = null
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
      if (!card && !previous.system.deleted) {
        card = buildInitialCard(fields, previous.system.skin, senderUserId);
        try {
          await layout.update({ [`system.cards.${previous.id}`]: card });
        } catch (err) {
          console.error("Journalinator: note card recovery failed", err);
          return { error: "invalid" };
        }
      }
      return {
        page: previous, card, skin: previous.system.skin, replayed: true,
        creationTypeId: normalizeCreationTypeId(previous.system.creationTypeId)
      };
    }
  }

  const seeded = seededSkin(skin, id);
  const now = Date.now();
  let page;
  try {
    page = await JournalEntryPage.create({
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
        createdAt: now,
        updatedAt: now,
        deleted: null,
        lastSave: null
      }
    }, { parent: shared, keepId: true });
  } catch (err) {
    console.error("Journalinator: note creation failed", err);
    return { error: "invalid" };
  }
  if (!page) return { error: "invalid" };

  const card = buildInitialCard(fields, seeded, senderUserId);
  try {
    await layout.update({ [`system.cards.${page.id}`]: card });
  } catch (err) {
    console.error("Journalinator: note card creation failed", err);
    await page.delete().catch(() => {});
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
    createdAt: now
  });
  return { page, card, skin: seeded, template, creationTypeId };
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
  for (let r = 0; r < 40; r++) {
    for (let k = 0; k < 8; k++) {
      const x = nearX + Math.cos(k * 0.785) * r * 45;
      const y = nearY + Math.sin(k * 0.785) * r * 45;
      const overlaps = Object.values(cards).some(c => {
        const { w: cw, h: ch } = placementSize(c);
        return !(x + w + 16 < c.x || x > c.x + cw + 16 || y + h + 16 < c.y || y > c.y + ch + 16);
      });
      if (!overlaps) return { x, y };
    }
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
        x: message.x, y: message.y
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
      // Phase 5 owns destructive main-pin redistribution and its undo. Until then this handler
      // must not be used by bulk UI operations; it only stores the validated attachment fields.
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
      const cleanup = routeWaypointCleanup(shared, page.id);
      if (!unlockedOrReject([page.id, ...cleanup.before.map(state => state.noteId)], senderUserId)) return false;
      // One transaction covers the route-owner rewrites, the note's deleted metadata and the
      // card removal. A failure restores every touched document before the error returns.
      const writes = new Map();
      const addWrite = (target, changes) => {
        if (!target) return;
        writes.set(target, { ...(writes.get(target) ?? {}), ...changes });
      };
      for (const update of cleanup.updates) {
        addWrite(shared.pages.get(update.noteId), { "system.links": update.links });
      }
      addWrite(page, { "system.deleted": { at: Date.now(), by: senderUserId, lastCard, undoId } });
      const applied = await commitSharedGraph({
        label: "note deletion",
        layout,
        layoutChanges: layout ? { [`system.cards.-=${message.noteId}`]: null } : null,
        pageWrites: [...writes],
        pages: [page, ...cleanup.before.map(state => shared.pages.get(state.noteId))]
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
      // Remove every deleted note's route waypoints in one pass. Links and their ids survive.
      const cleanupBefore = [];
      const cleanupUpdates = [];
      for (const owner of allSharedNoteList(shared)) {
        const links = owner.system.links ?? [];
        let touched = false;
        const next = links.map(link => {
          const routes = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
          if (!routes.some(entry => deletedIds.has(entry?.noteId))) return link;
          touched = true;
          let remaining = routes;
          for (const noteId of deletedIds) remaining = removeRouteWaypointsFor(remaining, noteId);
          return { ...link, routeAnchors: remaining };
        });
        if (!touched) continue;
        cleanupBefore.push({ noteId: owner.id, links: deepClone(links) });
        cleanupUpdates.push({ noteId: owner.id, links: next });
      }
      // The whole selection plus every route owner it touches must be unlocked before any write.
      if (!unlockedOrReject([
        ...message.noteIds, ...cleanupBefore.map(state => state.noteId)
      ], senderUserId)) return false;

      const lastCards = new Map(pages.map(page => [page.id, layout?.system.cards?.[page.id] ?? null]));
      const deletedAt = Date.now();
      const writes = new Map();
      const addWrite = (target, changes) => {
        if (!target) return;
        writes.set(target, { ...(writes.get(target) ?? {}), ...changes });
      };
      for (const update of cleanupUpdates) {
        addWrite(shared.pages.get(update.noteId), { "system.links": update.links });
      }
      for (const page of pages) {
        addWrite(page, {
          "system.deleted": {
            at: deletedAt, by: senderUserId, lastCard: lastCards.get(page.id), undoId
          }
        });
      }
      const layoutChanges = layout
        ? Object.fromEntries(message.noteIds.map(noteId => [`system.cards.-=${noteId}`, null]))
        : null;
      const applied = await commitSharedGraph({
        label: "note group deletion",
        layout,
        layoutChanges,
        pageWrites: [...writes],
        pages: [...pages, ...cleanupBefore.map(state => shared.pages.get(state.noteId))]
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
      // Clear the deleted marker and restore the card together so a failed card write cannot
      // leave a visible note with no card (or consume the trash entry).
      const applied = await commitSharedGraph({
        label: "note restore",
        layout: restoredCard ? layout : null,
        layoutChanges: restoredCard ? { [`system.cards.${message.noteId}`]: restoredCard } : null,
        pageWrites: [[page, { "system.deleted": null }]],
        pages: [page]
      });
      if (!applied.ok) {
        reportGraphFailure(senderUserId, applied);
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
      // Compute survivors and their rewritten links before the irreversible delete, and include
      // every rewritten page in the lock check.
      const survivorUpdates = [];
      for (const page of allSharedNoteList(shared)) {
        if (trashedIds.has(page.id)) continue;
        const pruned = pruneNoteLinks(page.system, trashedIds, removedPins);
        if (pruned.changed) survivorUpdates.push({ page, links: pruned.links });
      }
      if (!unlockedOrReject([
        ...trashedIds, ...survivorUpdates.map(update => update.page.id)
      ], senderUserId)) return;

      const layoutBefore = layout ? deepClone(layout.system) : null;
      const survivorBefore = survivorUpdates.map(update => ({
        page: update.page, links: deepClone(update.page.system.links ?? [])
      }));
      try {
        if (layout) {
          const updates = layoutRemovalUpdates(dependencies, trashedIds);
          if (Object.keys(updates).length) await layout.update(updates);
        }
        for (const update of survivorUpdates) {
          await update.page.update({ "system.links": update.links });
        }
        await JournalEntryPage.deleteDocuments([...trashedIds], { parent: shared });
      } catch (err) {
        console.error("Journalinator: permanent trash cleanup failed", err);
        if (layout && layoutBefore) {
          await layout.update({
            "system.cards": deepClone(layoutBefore.cards ?? {}),
            "system.labels": deepClone(layoutBefore.labels ?? {}),
            "system.pins": deepClone(layoutBefore.pins ?? {}),
            "system.pinLinks": deepClone(layoutBefore.pinLinks ?? {})
          }).catch(() => {});
        }
        for (const state of survivorBefore) {
          await state.page.update({ "system.links": state.links }).catch(() => {});
        }
        return;
      }
      // Permanent deletion can leave a live shared link pointing at a card that no longer exists;
      // prune any minor anchors that lost their last reference. Soft delete keeps its stored card.
      if (layout) {
        try {
          await pruneSharedAnchors(shared, layout);
        } catch (err) {
          console.error("Journalinator: anchor cleanup after permanent delete failed", err);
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
