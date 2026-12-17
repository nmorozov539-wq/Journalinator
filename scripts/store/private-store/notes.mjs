/**
 * Private note projection, placement and creation.
 *
 * The canvas reads v2 notes through `noteViewFor` (the name is derived from the
 * body on read and never stored) and creates them through `makePrivateNote`,
 * which seeds deterministic skin tilt and a free card position. `deriveNoteName`
 * is also the title source for pending-transfer summaries. No page or workspace
 * is written here; persistence stays in `../private-store.mjs`.
 */

import { DEFAULT_CARD_PORTS } from "../../card-ports.mjs";
import { parseDocument, deriveTitle } from "../../document/index.mjs";
import { t } from "../../i18n.mjs";
import { getLayout, isLayout } from "../../layouts/registry.mjs";
import { resolveAttachment } from "../../presentation.mjs";
import { resolveSkin, seededSkin, tiltForSkin } from "../../skins/registry.mjs";
import { originFromBox } from "../../sizing/geometry.mjs";
import { placeNewMember } from "../../visual-boards.mjs";
import { freeSpotCandidates } from "../../board/free-spot.mjs";
import { normalizeTemplateMeta, templateSkin } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import {
  NOTE_SCHEMA_VERSION, cardPlacementSize, clone, copyOptionalAppearance, finite, randomID,
  validatedCreationAppearance
} from "./workspace.mjs";

const CARD_PADDING = 16;

export function deriveNoteName(note) {
  let parsed = null;
  try {
    parsed = parseDocument(note?.body ?? "", {
      selectedLayout: note?.layout,
      template: note?.template
    });
  } catch {
    parsed = null;
  }
  return deriveTitle(parsed, {
    emptyLabel: t("JN.Search.EmptyNote"),
    imageLabel: t("JN.Search.ImageNote")
  });
}

function positive(value) {
  return finite(value) && value > 0 ? value : null;
}

function rotatedCardBounds(card, note) {
  const { width, height } = cardPlacementSize(card, note);
  const rotation = finite(card?.rotation) ? card.rotation : 0;
  const radians = rotation * Math.PI / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  const rotatedWidth = width * cos + height * sin;
  const rotatedHeight = width * sin + height * cos;
  const centerX = (finite(card?.x) ? card.x : 0) + width / 2;
  const centerY = (finite(card?.y) ? card.y : 0) + height / 2;
  return {
    left: centerX - rotatedWidth / 2,
    top: centerY - rotatedHeight / 2,
    right: centerX + rotatedWidth / 2,
    bottom: centerY + rotatedHeight / 2
  };
}

function boundsOverlap(a, b, padding = CARD_PADDING) {
  return !(a.right + padding < b.left || a.left > b.right + padding
    || a.bottom + padding < b.top || a.top > b.bottom + padding);
}

/**
 * Placement helper for the private canvas. Uses v2 `sizing` for existing cards and
 * rotated world-space bounds for every box, matching the board placement rule.
 */
export function findFreeSpot(cards, w, h, nearX, nearY, rotation = 0, notes = null, accept = () => true) {
  const width = positive(w) ?? getLayout("plain").widths[0];
  const height = positive(h) ?? getLayout("plain").minHeight;
  const originX = finite(nearX) ? nearX : 0;
  const originY = finite(nearY) ? nearY : 0;
  const existing = Object.entries(cards ?? {})
    .filter(([, card]) => card && finite(card.x) && finite(card.y))
    .map(([id, card]) => rotatedCardBounds(card, notes?.[id]));
  for (const { x, y } of freeSpotCandidates(originX, originY)) {
    const candidate = rotatedCardBounds({ x, y, sizing: {
      mode: "manual", width, minHeight: height
    } });
    if (accept({ x, y }) && !existing.some(bounds => boundsOverlap(candidate, bounds))) return { x, y };
  }
  return accept({ x: originX, y: originY }) ? { x: originX, y: originY } : null;
}

/**
 * Builds a fresh v2 private note and card. Body is the only content authority: title,
 * layout presentation and portrait are derived on read. Skins seed deterministic tilt.
 */
export function makePrivateNote({
  body = "", layout = "plain", skin = null, template = null, creationTypeId = null,
  appearance = null, noteId, x = 0, y = 0, cards = {}, notes = null, subBoards = {},
  strictPlacement = false, requestedBoardId = null
} = {}) {
  const id = typeof noteId === "string" && noteId ? noteId : randomID();
  const resolvedLayout = isLayout(layout) ? layout : "plain";
  const bodyText = typeof body === "string" ? body : "";
  // No explicit skin: use the creation-template defaults (Blank -> Amber, Document ->
  // Cream, Profile -> Parchment), seeded from the note id for stable tilt.
  const templateId = resolvedLayout === "profile"
    ? "profile"
    : (/^ {0,3}#[ \t]/.test(bodyText) ? "document" : "blank");
  const resolvedSkin = skin
    ? seededSkin(resolveSkin(skin), id)
    : templateSkin(templateId, { noteId: id });
  const size = getLayout(resolvedLayout);
  const width = size.widths[0];
  const height = size.minHeight;
  const rotation = tiltForSkin(resolvedSkin);
  const accepts = candidate => !!placeNewMember(subBoards, {
      ...candidate,
      autoSizeOrigin: originFromBox({ x: candidate.x, y: candidate.y, w: width, h: height }, rotation)
    }, "cards", requestedBoardId);
  const spot = strictPlacement ? (accepts({ x, y }) ? { x, y } : null)
    : findFreeSpot(cards, width, height, x, y, rotation, notes, accepts);
  if (!spot) throw new Error(t("JN.Board.ChooseDestination"));
  const origin = originFromBox({ x: spot.x, y: spot.y, w: width, h: height }, rotation);
  const boardId = placeNewMember(subBoards, { ...spot, autoSizeOrigin: origin }, "cards", requestedBoardId);
  const ownerId = game.user?.id ?? "";
  const now = Date.now();
  const cleanCreationTypeId = normalizeCreationTypeId(creationTypeId);
  const note = {
    id,
    body: bodyText,
    revision: 0,
    layout: resolvedLayout,
    skin: resolvedSkin,
    template: normalizeTemplateMeta(template),
    ...(cleanCreationTypeId ? { creationTypeId: cleanCreationTypeId } : {}),
    attachment: resolveAttachment({}),
    links: [],
    authorId: ownerId,
    createdAt: now,
    updatedAt: now,
    schemaVersion: NOTE_SCHEMA_VERSION,
    deleted: null,
    lastSave: null
  };
  const cleanAppearance = validatedCreationAppearance(appearance);
  if (cleanAppearance !== undefined) note.appearance = cleanAppearance;
  return {
    note,
    card: {
      x: spot.x,
      y: spot.y,
      boardId,
      sizing: { mode: "auto", width: null, minHeight: null },
      // Initial main-pin (rotated top-center) world point, matching shared creation and
      // T10 geometry, so the first automatic render cannot shift a tilted private card.
      autoSizeOrigin: origin,
      rotation,
      ports: [...DEFAULT_CARD_PORTS],
      anchors: {
        main: { kind: "main", x: 0.5, y: 0, createdBy: ownerId }
      }
    }
  };
}

/**
 * v2 note view for the canvas. `name` is derived from the body on read and never stored.
 * Legacy secrecy/type/hint fields are absent by construction.
 */
export function noteViewFor(note, pageOwnerId) {
  const id = note.id;
  const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
  const system = {
    schemaVersion: NOTE_SCHEMA_VERSION,
    body: note.body,
    revision: note.revision,
    layout: note.layout,
    skin: resolveSkin(note.skin),
    template: note.template ? clone(note.template) : null,
    ...(creationTypeId ? { creationTypeId } : {}),
    attachment: resolveAttachment({ attachment: note.attachment }),
    links: (note.links ?? []).map(link => clone(link)),
    authorId: typeof note.authorId === "string" ? note.authorId : (pageOwnerId || ""),
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    deleted: note.deleted ?? null,
    lastSave: note.lastSave ? clone(note.lastSave) : null
  };
  return {
    _id: id,
    id,
    name: deriveNoteName(note),
    system: copyOptionalAppearance(note, system)
  };
}
