/**
 * Shared pure link-endpoint planning for the shared socket board and the private workspace.
 *
 * This module owns endpoint validation, minor-anchor reuse, anchor-id allocation, cap rules and
 * normalized point/side/world projections. It deliberately contains no socket, Foundry-document,
 * lock/lease or workspace-CAS logic: the shared board still performs its GM authority round-trip
 * and the private board still writes inside its owner-scoped workspace save.
 *
 * Intentional board differences, kept as options rather than merged policy:
 * - Minor specs: the shared socket requires a strict normalized edge point
 *   (`cleanMinorAnchorSpec` default). The private canvas historically accepts any finite point and
 *   clamps it with `minorOnEdge`, so it calls `planMinorAnchor({ requireEdge: false })`.
 * - Anchor ids: the shared board uses raw Foundry ids; the private board prefixes
 *   `minor-`. `idPrefix` preserves both shapes without changing stored data.
 * - Authority: only the shared path may reuse a hidden/disabled main anchor as a *new* endpoint;
 *   `planAnchorEndpoint` applies that rule, while the private path calls it only after its own
 *   `#pinsEnabled`/lock checks.
 */
import {
  ANCHOR_MERGE_TOLERANCE, MAIN_ANCHOR_ID, MAX_ANCHOR_ID_LENGTH, anchorSide, anchorWorld,
  nearestMinorAnchor, validAnchorId
} from "../anchors.mjs";
import { validLinkPoint } from "../card-ports.mjs";
import { MAX_CARD_ANCHORS, resolveAttachment } from "../presentation.mjs";
import { cardBox } from "./geometry.mjs";

/** Socket-compatible card box (the layout fallback, not a measured DOM box). */
function boxFor(note, card) {
  return cardBox(card, { width: 220, height: 120 });
}

/** True when `id` names an own, truthy anchor on the given card registry (main included). */
export function cardHasAnchor(card, id) {
  return validAnchorId(id) && !!card?.anchors && Object.hasOwn(card.anchors, id)
    && !!card.anchors[id];
}

/** Own, validated anchor lookup. Never follows `constructor`/`__proto__` or dotted paths. */
export function cardAnchor(card, id) {
  return cardHasAnchor(card, id) ? card.anchors[id] : null;
}

/**
 * Allocates an unused anchor id. `randomId` is injected so this module stays free of Foundry.
 * Returns `null` when no generator is supplied.
 */
export function freshAnchorId(anchors, randomId, prefix = "") {
  if (typeof randomId !== "function") return null;
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = `${prefix}${randomId()}`;
    if (id !== MAIN_ANCHOR_ID && !Object.hasOwn(anchors ?? {}, id)) return id;
  }
  let id = `${prefix}${randomId()}`;
  while (Object.hasOwn(anchors ?? {}, id)) id += "x";
  return id.slice(0, MAX_ANCHOR_ID_LENGTH);
}

/**
 * A new minor pin request must be a strict normalized point. With `requireEdge: false` (private)
 * only the shape and finiteness are enforced; the caller clamps with `minorOnEdge`.
 */
export function cleanMinorAnchorSpec(spec, { requireEdge = true } = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  if (spec.kind !== undefined && spec.kind !== "minor") return null;
  if (!Number.isFinite(spec.x) || !Number.isFinite(spec.y)) return null;
  if (requireEdge) {
    if (spec.x < 0 || spec.x > 1 || spec.y < 0 || spec.y > 1) return null;
    if (spec.x !== 0 && spec.x !== 1 && spec.y !== 0 && spec.y !== 1) return null;
  }
  return { kind: "minor", x: spec.x, y: spec.y };
}

/**
 * Plans a new/reused minor anchor without mutating the card registry.
 * Returns `{ anchorId, anchor, created }` or `null` when the spec is invalid or the cap is hit.
 */
export function planMinorAnchor({
  box, anchors, spec, requireEdge = true, idPrefix = "", createdBy = "",
  maxAnchors = MAX_CARD_ANCHORS, tolerance = ANCHOR_MERGE_TOLERANCE, randomId
} = {}) {
  const clean = cleanMinorAnchorSpec(spec, { requireEdge });
  if (!clean) return null;
  const registry = anchors ?? {};
  const reuse = nearestMinorAnchor(box, registry, clean, tolerance);
  if (reuse) return { anchorId: reuse.id, anchor: reuse.anchor, created: false };
  if (Object.keys(registry).length >= maxAnchors) return null;
  const anchorId = freshAnchorId(registry, randomId, idPrefix);
  if (!anchorId) return null;
  return { anchorId, anchor: { ...clean, createdBy }, created: true };
}

/**
 * Resolves one shared link endpoint. Returns `undefined` when the message has no endpoint field,
 * `null` when the request is invalid, or `{ anchorId, anchor, created }`.
 */
export function planAnchorEndpoint({
  card, note, anchorId, spec, senderUserId, allowCreate, randomId
}) {
  if (spec !== undefined && spec !== null) {
    if (typeof anchorId === "string" && anchorId !== "") return null;
    if (!allowCreate || !card) return null;
    const plan = planMinorAnchor({
      box: boxFor(note, card),
      anchors: card.anchors,
      spec,
      requireEdge: true,
      createdBy: senderUserId,
      randomId
    });
    if (!plan) return null;
    return { anchorId: plan.anchorId, anchor: plan.anchor, created: plan.created };
  }
  if (anchorId === undefined || anchorId === null) return undefined;
  if (typeof anchorId !== "string") return null;
  if (anchorId === "") return { anchorId: "", anchor: null, created: false };
  if (!cardHasAnchor(card, anchorId)) return null;
  // A hidden/disabled main pin is not an endpoint a client may newly choose. Existing links that
  // already reference it keep rendering through the normal fallback/anchor path.
  if (anchorId === MAIN_ANCHOR_ID && note && resolveAttachment(note).mainPinEnabled === false) {
    return null;
  }
  return { anchorId, anchor: cardAnchor(card, anchorId), created: false };
}

/** Writes the anchor point/side fields for one endpoint plan into a link field object. */
export function applyAnchorEndpoint(fields, prefix, plan, box) {
  if (plan === undefined) return;
  fields[`${prefix}AnchorId`] = plan.anchorId;
  if (!plan.anchor) return;
  fields[`${prefix}Point`] = { x: plan.anchor.x, y: plan.anchor.y };
  const side = anchorSide(plan.anchor, box);
  if (side) fields[`${prefix}Side`] = side;
}

/** Refreshes point/side fallback for an endpoint from its current anchor, when one exists. */
export function applyEndpointFallback(link, prefix, note, card) {
  const anchor = link[`${prefix}AnchorId`] ? cardAnchor(card, link[`${prefix}AnchorId`]) : null;
  if (anchor) {
    link[`${prefix}Point`] = { x: anchor.x, y: anchor.y };
    const side = anchorSide(anchor, boxFor(note, card));
    if (side) link[`${prefix}Side`] = side;
    return;
  }
  const point = link[`${prefix}Point`];
  if (validLinkPoint(point)) link[`${prefix}Point`] = { x: point.x, y: point.y };
}

/** World point of an endpoint: its anchor, then its stored normalized point, then card centre. */
export function endpointWorld(note, card, link, prefix) {
  const box = boxFor(note, card);
  const id = prefix === "source" ? link.sourceAnchorId : link.targetAnchorId;
  const anchor = id ? cardAnchor(card, id) : null;
  if (anchor) {
    const world = anchorWorld(box, anchor);
    if (world) return world;
  }
  const point = prefix === "source" ? link.sourcePoint : link.targetPoint;
  if (validLinkPoint(point)) {
    const world = anchorWorld(box, point);
    if (world) return world;
  }
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}
