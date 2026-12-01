/**
 * Private note links, link endpoints and card-anchor references.
 *
 * Endpoint materialization and anchor reference scans stay owner-local; every batch uses the
 * shared `save` CAS seam and the local coordinator lock check rather than shared authority.
 */
import {
  anchorSide, minorOnEdge, nearestMinorAnchor, pruneAnchorRegistry, validAnchorId
} from "../../anchors.mjs";
import { cardAnchor, planMinorAnchor } from "../../board/link-endpoints.mjs";
import { linkAnchors, moveThreadPin } from "../../card-ports.mjs";
import { isLinkColor, normalizeLinkColor } from "../../link-colors.mjs";
import {
  LINK_ENDS, LINK_MATERIALS, LINK_PATTERNS, LINK_SLACK, LINK_THICKNESS, MAX_CARD_ANCHORS,
  defaultLinkCosmetics, resolveAttachment
} from "../../presentation.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { pinsEnabled, save } from "./persistence.mjs";
import { box } from "./layout.mjs";
import { noteLockedByOther } from "./pins.mjs";

// Kept for parity with the historical private module; no current caller.
export function anchorPoint(value) {
  return Math.min(1, Math.max(0, value));
}

/** A minor anchor is safe to delete only when no private link still names it. */
export function anchorReferenced(noteId, anchorId, data) {
  const owners = [
    ...Object.values(data.notes ?? {}),
    ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
  ];
  for (const note of owners) {
    for (const link of note.links ?? []) {
      if (note.id === noteId && link.sourceAnchorId === anchorId) return true;
      if (link.targetId === noteId && link.targetAnchorId === anchorId) return true;
      if ((link.routeAnchors ?? []).some(entry =>
        entry?.noteId === noteId && entry?.anchorId === anchorId)) return true;
      if (link.sourcePinRef === `n:${noteId}:${anchorId}`
          || link.targetPinRef === `n:${noteId}:${anchorId}`) return true;
    }
  }
  const anchorRef = `n:${noteId}:${anchorId}`;
  for (const link of Object.values(data?.layout?.pinLinks ?? {})) {
    if (link.source === anchorRef || link.target === anchorRef) return true;
  }
  return false;
}

/**
 * Applies one anchor reference/spec pair from a canvas link gesture. Existing ids win; a new
 * minor spec is materialized locally because private workspaces have no GM write authority
 * round-trip. A spec landing on an existing minor reuses that pin instead of stacking another.
 * Returns the anchor id (or "" when neither is usable).
 */
function linkAnchor(ws, data, noteId, anchorId, spec, pinAppearance = null) {
  const card = data.layout.cards[noteId];
  if (!card) return "";
  if (cardAnchor(card, anchorId)) {
    if (anchorId === "main" && resolveAttachment(data.notes[noteId]).mainPinEnabled === false) {
      return "";
    }
    return anchorId;
  }
  // With pins disabled, existing anchors remain usable render data but a link gesture must not
  // silently materialize a new minor. The plain point/side fallback is used instead.
  if (!pinsEnabled()) return "";
  const currentBox = box(ws, card, data.notes[noteId]);
  const owner = ws.page ? privateStore.ownerId(ws.page) || "" : "";
  // Private gestures accept any finite normalized point and clamp with minorOnEdge, unlike the
  // shared socket's strict edge spec. Ids keep the historical `minor-` prefix. The private
  // gesture contract also requires an explicit `kind: "minor"` spec.
  if (spec?.kind !== "minor") return "";
  const plan = planMinorAnchor({
    box: currentBox,
    anchors: card.anchors,
    spec,
    requireEdge: false,
    idPrefix: "minor-",
    createdBy: owner,
    randomId: () => foundry.utils.randomID()
  });
  if (!plan) return "";
  if (plan.created) {
    const point = minorOnEdge(plan.anchor, currentBox);
    card.anchors = {
      ...(card.anchors ?? {}),
      [plan.anchorId]: {
        kind: "minor",
        x: point.x,
        y: point.y,
        createdBy: owner,
        ...(pinAppearance ? { appearance: JSON.parse(JSON.stringify(pinAppearance)) } : {})
      }
    };
  }
  return plan.anchorId;
}

export async function createLink(ws, sourceId, targetId, ports) {
  if (sourceId === targetId) return;
  if (noteLockedByOther(ws, sourceId) || noteLockedByOther(ws, targetId)) return false;
  let appearance, pinAppearance;
  try {
    appearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.("link"),
      { allowedCategories: ["link"] });
    pinAppearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.("pin"),
      { allowedCategories: ["pin"] });
  } catch { return false; }
  return save(ws, data => {
    const source = data.notes[sourceId];
    if (!source || !data.notes[targetId]) return false;
    const anchors = linkAnchors(ports);
    const sourceAnchorId = linkAnchor(ws, data, sourceId, ports?.sourceAnchorId, ports?.sourceAnchor,
      pinAppearance);
    const targetAnchorId = linkAnchor(ws, data, targetId, ports?.targetAnchorId, ports?.targetAnchor,
      pinAppearance);
    const external = { sourceAnchorId, targetAnchorId };
    const existing = source.links.find(link => link.targetId === targetId);
    if (existing) {
      if (!anchors.sourcePoint || !anchors.targetPoint) return false;
      Object.assign(existing, anchors, external, { origin: "drawn", edited: true });
      return;
    }
    source.links.push({
      id: foundry.utils.randomID(), targetId, ...anchors, ...external,
      ...defaultLinkCosmetics(), routeAnchors: [],
      label: "", direction: "one", color: "", lineStyle: "solid",
      origin: "drawn", edited: false, createdBy: ws.page ? privateStore.ownerId(ws.page) || "" : "",
      ...(appearance ? { appearance } : {})
    });
  });
}

export async function addCardAnchor(ws, noteId, anchor = {}) {
  if (!pinsEnabled() || noteLockedByOther(ws, noteId)) return null;
  const card = ws.workspace?.layout?.cards?.[noteId];
  if (!card) return null;
  if (anchor.kind !== "minor" || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return null;
  if (Object.keys(card.anchors ?? {}).length >= MAX_CARD_ANCHORS) return null;
  const currentBox = box(ws, card, ws.workspace.notes[noteId]);
  const reuse = nearestMinorAnchor(currentBox,
    card.anchors ?? {}, minorOnEdge(anchor, currentBox));
  if (reuse) return reuse.id;
  let appearance;
  try {
    appearance = validatedCreationAppearance(await ws.resolveCreationAppearance?.("pin"),
      { allowedCategories: ["pin"] });
  } catch { return null; }
  const id = `minor-${foundry.utils.randomID()}`;
  const ok = await save(ws, data => {
    const target = data.layout.cards[noteId];
    if (!target) return false;
    const anchors = { ...(target.anchors ?? {}) };
    if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return false;
    const point = minorOnEdge(anchor, box(ws, target, data.notes[noteId]));
    anchors[id] = {
      kind: "minor",
      x: point.x,
      y: point.y,
      createdBy: ws.page ? privateStore.ownerId(ws.page) || "" : "",
      ...(appearance ? { appearance } : {})
    };
    target.anchors = anchors;
  });
  return ok ? id : null;
}

export async function moveCardAnchor(ws, noteId, anchorId, x, y) {
  if (!pinsEnabled() || noteLockedByOther(ws, noteId)) return false;
  if (!validAnchorId(anchorId) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  return save(ws, data => {
    const card = data.layout.cards[noteId];
    const anchor = cardAnchor(card, anchorId);
    if (!anchor || anchor.kind === "main") return false;
    const currentBox = box(ws, card, data.notes[noteId]);
    const moved = minorOnEdge({ ...anchor, x, y }, currentBox);
    const anchors = { ...(card.anchors ?? {}) };
    anchors[anchorId] = moved;
    card.anchors = anchors;
    const side = anchorSide(moved, currentBox);
    // Keep every private link (including a trashed owner's, which returns on restore) pointing
    // at the moved anchor through its normalized point/side fallback.
    const owners = [
      ...Object.values(data.notes ?? {}),
      ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
    ];
    for (const owner of owners) {
      for (const link of owner.links ?? []) {
        if (owner.id === noteId && link.sourceAnchorId === anchorId) {
          link.sourcePoint = { x: moved.x, y: moved.y };
          if (side) link.sourceSide = side;
        }
        if (link.targetId === noteId && link.targetAnchorId === anchorId) {
          link.targetPoint = { x: moved.x, y: moved.y };
          if (side) link.targetSide = side;
        }
      }
    }
  });
}

export async function removeCardAnchor(ws, noteId, anchorId) {
  if (!pinsEnabled() || noteLockedByOther(ws, noteId)) return false;
  if (!validAnchorId(anchorId) || !ws.workspace?.layout?.cards?.[noteId]) return false;
  if (anchorReferenced(noteId, anchorId, ws.workspace)) return false;
  return save(ws, data => {
    const card = data.layout.cards[noteId];
    const anchor = cardAnchor(card, anchorId);
    if (!card || !anchor || anchor.kind === "main") return false;
    if (anchorReferenced(noteId, anchorId, data)) return false;
    const anchors = { ...(card.anchors ?? {}) };
    delete anchors[anchorId];
    card.anchors = anchors;
  });
}

export async function updateLink(ws, noteId, linkId, fields = {}) {
  const current = ws.workspace?.notes?.[noteId]?.links.find(item => item.id === linkId);
  if (!current) return false;
  const affected = [noteId, current.targetId,
    ...(current.routeAnchors ?? []).map(entry => entry?.noteId).filter(Boolean)];
  if ([...new Set(affected)].some(id => noteLockedByOther(ws, id))) return false;
  return save(ws, data => {
    const link = data.notes[noteId]?.links.find(item => item.id === linkId);
    if (!link) return false;
    const sourceCard = data.layout.cards[noteId];
    const targetCard = data.layout.cards[link.targetId];
    const sourceAnchorChange = typeof fields.sourceAnchorId === "string";
    const targetAnchorChange = typeof fields.targetAnchorId === "string";
    // Reject a dotted/prototype/malformed id before any cosmetic field is applied. A valid id
    // that simply has no local pin yet is kept as legacy data (its fallback point/side stays).
    if (sourceAnchorChange && fields.sourceAnchorId !== ""
        && !validAnchorId(fields.sourceAnchorId)) return false;
    if (targetAnchorChange && fields.targetAnchorId !== ""
        && !validAnchorId(fields.targetAnchorId)) return false;
    if (sourceAnchorChange && fields.sourceAnchorId === "main"
        && resolveAttachment(data.notes[noteId]).mainPinEnabled === false) return false;
    if (targetAnchorChange && fields.targetAnchorId === "main"
        && resolveAttachment(data.notes[link.targetId]).mainPinEnabled === false) return false;
    if (typeof fields.label === "string") link.label = fields.label.slice(0, 200);
    if (["none", "one", "two"].includes(fields.direction)) link.direction = fields.direction;
    if (isLinkColor(fields.color)) link.color = normalizeLinkColor(fields.color);
    if (fields.lineStyle === "solid" || fields.lineStyle === "dashed") link.lineStyle = fields.lineStyle;
    if (LINK_MATERIALS.includes(fields.material)) link.material = fields.material;
    if (Number.isFinite(fields.thickness)) {
      link.thickness = Math.min(LINK_THICKNESS.max, Math.max(LINK_THICKNESS.min, fields.thickness));
    }
    if (Number.isFinite(fields.slack)) {
      link.slack = Math.min(LINK_SLACK.max, Math.max(LINK_SLACK.min, fields.slack));
    }
    if (LINK_PATTERNS.includes(fields.pattern)) {
      link.pattern = fields.pattern;
      if (fields.lineStyle === undefined) {
        link.lineStyle = fields.pattern === "interrupted" ? "dashed" : "solid";
      }
    }
    if (LINK_ENDS.includes(fields.ends)) link.ends = fields.ends;
    if (typeof fields.secondaryColor === "string") {
      link.secondaryColor = isLinkColor(fields.secondaryColor)
        ? normalizeLinkColor(fields.secondaryColor) : "";
    }
    // Anchor ids are cosmetic attachment points; link identity and target are never editable
    // here. A changed anchor also refreshes its point/side fallback for hidden/later exports.
    if (sourceAnchorChange) {
      link.sourceAnchorId = fields.sourceAnchorId;
      const anchor = cardAnchor(sourceCard, fields.sourceAnchorId);
      if (anchor) {
        link.sourcePoint = { x: anchor.x, y: anchor.y };
        link.sourceSide = anchorSide(anchor, box(ws, sourceCard, data.notes[noteId]));
      }
    }
    if (targetAnchorChange) {
      link.targetAnchorId = fields.targetAnchorId;
      const anchor = cardAnchor(targetCard, fields.targetAnchorId);
      if (anchor) {
        link.targetPoint = { x: anchor.x, y: anchor.y };
        link.targetSide = anchorSide(anchor, box(ws, targetCard, data.notes[link.targetId]));
      }
    }
    const pins = moveThreadPin(link.pins, fields.pinMove);
    if (pins) link.pins = pins;
    link.edited = true;
  });
}

export async function deleteLink(ws, noteId, linkId) {
  const current = ws.workspace?.notes?.[noteId]?.links.find(item => item.id === linkId);
  if (!current) return false;
  const affected = [noteId, current.targetId,
    ...(current.routeAnchors ?? []).map(entry => entry?.noteId).filter(Boolean)];
  if ([...new Set(affected)].some(id => noteLockedByOther(ws, id))) return false;
  return save(ws, data => {
    const note = data.notes[noteId];
    if (!note) return false;
    note.links = note.links.filter(link => link.id !== linkId);
    const owners = [...Object.values(data.notes ?? {}),
      ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)];
    for (const { noteId: id, anchors } of pruneAnchorRegistry(data.layout.cards, owners)) {
      data.layout.cards[id].anchors = anchors;
    }
  });
}
