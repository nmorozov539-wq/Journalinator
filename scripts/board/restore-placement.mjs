/**
 * Pure shared placement planner for restoring trashed cards.
 *
 * Restore never guesses a new board for an assigned card: the saved board must still exist and
 * be valid, or an explicit destination must name the board and a cork point. An unassigned saved
 * card may attach only where its saved main pin is already on an existing board's cork. Search
 * for a free position is bounded and always stays on the chosen board. Existing cards are never
 * moved; the restored card keeps its sizing, rotation, ports, anchors and translated main-pin
 * origin. Group restores preserve relative layout by translating members together where possible.
 */

import { cardBox } from "./geometry.mjs";
import { freeSpotCandidates } from "./free-spot.mjs";
import { cardPinOrigin } from "../sizing/geometry.mjs";
import {
  boardForPoint, boardIdValid, containsCorkPoint, corkInset, validBoard
} from "../visual-boards.mjs";

const MAX_POINT = 100000;
const CARD_PADDING = 16;
const FALLBACK_WIDTH = 220;
const FALLBACK_HEIGHT = 120;

export const RESTORE_PLACEMENT_FAILURES = Object.freeze([
  "invalidCard", "invalidDestination", "missingBoard", "offBoard", "noSpace", "conflict"
]);
const PLACEMENT_FAILURE_SET = new Set(RESTORE_PLACEMENT_FAILURES);

export function isRestorePlacementFailure(reason) {
  return typeof reason === "string" && PLACEMENT_FAILURE_SET.has(reason);
}

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  const deepClone = globalThis.foundry?.utils?.deepClone;
  if (typeof deepClone === "function") return deepClone(value);
  return structuredClone(value);
}

function supportedPoint(point) {
  return isRecord(point) && Number.isFinite(point.x) && Number.isFinite(point.y)
    && Math.abs(point.x) <= MAX_POINT && Math.abs(point.y) <= MAX_POINT;
}

function cardProblem(card) {
  if (!isRecord(card)) return "invalidCard";
  if (!supportedPoint({ x: card.x, y: card.y })) return "invalidCard";
  if (card.rotation !== undefined && !Number.isFinite(card.rotation)) return "invalidCard";
  if (card.autoSizeOrigin !== undefined && card.autoSizeOrigin !== null
      && !supportedPoint(card.autoSizeOrigin)) return "invalidCard";
  if (!supportedPoint(cardPinOrigin(card))) return "invalidCard";
  return null;
}

function boardExists(subBoards, boardId) {
  return boardIdValid(boardId) && isRecord(subBoards)
    && Object.hasOwn(subBoards, boardId) && validBoard(subBoards[boardId]);
}

function translateCard(card, dx, dy) {
  const next = clone(card);
  next.x = card.x + dx;
  next.y = card.y + dy;
  if (isRecord(card.autoSizeOrigin)) {
    next.autoSizeOrigin = {
      ...card.autoSizeOrigin,
      x: card.autoSizeOrigin.x + dx,
      y: card.autoSizeOrigin.y + dy
    };
  }
  return next;
}

function assignBoard(card, boardId) {
  if (card.boardId !== boardId) card.boardId = boardId;
  return card;
}

function positionChanged(original, placed) {
  return original.x !== placed.x || original.y !== placed.y
    || JSON.stringify(original.autoSizeOrigin ?? null)
      !== JSON.stringify(placed.autoSizeOrigin ?? null);
}

function cardBounds(card) {
  const box = cardBox(card, { width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT });
  const rotation = Number.isFinite(box.rotation) ? box.rotation : 0;
  const radians = rotation * Math.PI / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  const rotatedWidth = box.w * cos + box.h * sin;
  const rotatedHeight = box.w * sin + box.h * cos;
  const centerX = box.x + box.w / 2;
  const centerY = box.y + box.h / 2;
  return {
    left: centerX - rotatedWidth / 2,
    top: centerY - rotatedHeight / 2,
    right: centerX + rotatedWidth / 2,
    bottom: centerY + rotatedHeight / 2
  };
}

function boundsOverlap(a, b) {
  return !(a.right + CARD_PADDING < b.left || a.left > b.right + CARD_PADDING
    || a.bottom + CARD_PADDING < b.top || a.top > b.bottom + CARD_PADDING);
}

function cardCollides(card, occupiedBounds) {
  const bounds = cardBounds(card);
  return occupiedBounds.some(other => boundsOverlap(bounds, other));
}

function existingBounds(cards, ignoreIds) {
  const bounds = [];
  if (!isRecord(cards)) return bounds;
  for (const [id, card] of Object.entries(cards)) {
    if (ignoreIds.has(id) || !isRecord(card)) continue;
    bounds.push(cardBounds(card));
  }
  return bounds;
}

function corkClampPoint(board, point) {
  const inset = corkInset(board);
  const minX = board.x + inset;
  const maxX = board.x + board.width - inset;
  const minY = board.y + inset;
  const maxY = board.y + board.height - inset;
  return {
    x: Math.min(maxX, Math.max(minX, point.x)),
    y: Math.min(maxY, Math.max(minY, point.y))
  };
}

function parseDestinationSource(source) {
  if (!isRecord(source)) return { ok: false, reason: "invalidDestination", destination: null };
  const hasBoard = Object.hasOwn(source, "boardId") || Object.hasOwn(source, "destinationBoardId");
  const hasPoint = Object.hasOwn(source, "point")
    || source.x !== undefined || source.y !== undefined;
  if (!hasBoard && !hasPoint) return { ok: true, reason: null, destination: null };
  const boardId = Object.hasOwn(source, "boardId")
    ? source.boardId : source.destinationBoardId;
  const point = Object.hasOwn(source, "point")
    ? source.point : { x: source.x, y: source.y };
  if (!hasBoard || !hasPoint || !boardIdValid(boardId) || !supportedPoint(point)) {
    return { ok: false, reason: "invalidDestination", destination: null };
  }
  return {
    ok: true,
    reason: null,
    destination: { boardId, point: { x: point.x, y: point.y } }
  };
}

/**
 * Normalize an optional explicit restore destination. Accepts either `{ destination: ... }`,
 * `{ placement: ... }`, or top-level `{ boardId, point }` / `{ boardId, x, y }`. A destination
 * must name both a local board id and a point; partial destinations are rejected rather than
 * guessed. `null`/`undefined` means no explicit destination.
 */
export function normalizeRestoreDestination(raw) {
  if (raw === undefined || raw === null) return { ok: true, reason: null, destination: null };
  if (!isRecord(raw)) return { ok: false, reason: "invalidDestination", destination: null };
  for (const key of ["destination", "placement"]) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
    if (raw[key] === null) return { ok: true, reason: null, destination: null };
    return parseDestinationSource(raw[key]);
  }
  return parseDestinationSource(raw);
}

/** Validate an explicit destination against the current local boards. */
export function validateRestoreDestination(destination, subBoards) {
  const parsed = normalizeRestoreDestination(destination);
  if (!parsed.ok) return parsed;
  if (!parsed.destination) return { ok: true, reason: null, destination: null };
  if (!boardExists(subBoards, parsed.destination.boardId)) {
    return { ok: false, reason: "missingBoard", destination: null };
  }
  if (!containsCorkPoint(subBoards[parsed.destination.boardId], parsed.destination.point)) {
    return { ok: false, reason: "invalidDestination", destination: null };
  }
  return parsed;
}

/**
 * Validate one already-placed card without moving it. Used by retry recovery to keep a newer
 * valid card exactly where it is.
 */
export function validateRestoredCardPlacement(card, subBoards) {
  const problem = cardProblem(card);
  if (problem) return { ok: false, reason: problem, boardId: null, pin: null };
  if (!boardExists(subBoards, card.boardId)) {
    return { ok: false, reason: "missingBoard", boardId: null, pin: null };
  }
  const pin = cardPinOrigin(card);
  if (!containsCorkPoint(subBoards[card.boardId], pin)) {
    return { ok: false, reason: "offBoard", boardId: card.boardId, pin };
  }
  return { ok: true, reason: null, boardId: card.boardId, pin };
}

function placementFailure(reason) {
  return { ok: false, reason, boardId: null, pin: null, card: null, moved: false };
}

function placeFromStart({ card, targetBoardId, subBoards, startPin, occupiedBounds }) {
  const board = subBoards[targetBoardId];
  const savedPin = cardPinOrigin(card);
  const seen = new Set();
  for (const candidate of freeSpotCandidates(startPin.x, startPin.y)) {
    if (!supportedPoint(candidate)) continue;
    const key = `${candidate.x},${candidate.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!containsCorkPoint(board, candidate)) continue;
    const placed = assignBoard(
      translateCard(card, candidate.x - savedPin.x, candidate.y - savedPin.y), targetBoardId
    );
    if (!supportedPoint({ x: placed.x, y: placed.y })) continue;
    if (isRecord(placed.autoSizeOrigin) && !supportedPoint(placed.autoSizeOrigin)) continue;
    if (!containsCorkPoint(board, cardPinOrigin(placed))) continue;
    if (cardCollides(placed, occupiedBounds)) continue;
    return { card: placed, pin: cardPinOrigin(placed) };
  }
  return null;
}

function resolveTargetBoard(card, subBoards) {
  const hasSavedBoard = card.boardId !== undefined && card.boardId !== null && card.boardId !== "";
  if (hasSavedBoard) {
    if (!boardExists(subBoards, card.boardId)) return { ok: false, reason: "missingBoard" };
    return { ok: true, boardId: card.boardId, startPin: cardPinOrigin(card) };
  }
  const pin = cardPinOrigin(card);
  const boardId = boardForPoint(subBoards, pin);
  if (!boardId) return { ok: false, reason: "offBoard" };
  return { ok: true, boardId, startPin: pin };
}

function planGroupInternal({
  entries, cards, subBoards, destination, ignoreIds = []
}) {
  if (!Array.isArray(entries)) return { ok: false, reason: "invalidCard", placements: [] };
  if (!entries.length) return { ok: true, reason: null, placements: [] };
  const destinationResult = validateRestoreDestination(destination, subBoards);
  if (!destinationResult.ok) return { ok: false, reason: destinationResult.reason, placements: [] };
  const explicit = destinationResult.destination;

  const ignored = new Set(ignoreIds);
  const seenIds = new Set();
  const items = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!isRecord(entry)) return { ok: false, reason: "invalidCard", placements: [] };
    const id = entry.id ?? null;
    if (id !== null && (typeof id !== "string" || !id || seenIds.has(id))) {
      return { ok: false, reason: "conflict", placements: [] };
    }
    if (id !== null) {
      seenIds.add(id);
      if (!ignored.has(id) && isRecord(cards) && Object.hasOwn(cards, id)) {
        return { ok: false, reason: "conflict", placements: [] };
      }
    }
    const card = entry.card;
    const problem = cardProblem(card);
    if (problem) return { ok: false, reason: problem, placements: [] };
    const savedPin = cardPinOrigin(card);
    if (explicit) {
      items.push({ id, index, card, savedPin, targetBoardId: explicit.boardId });
    } else {
      const resolved = resolveTargetBoard(card, subBoards);
      if (!resolved.ok) return { ok: false, reason: resolved.reason, placements: [] };
      items.push({
        id, index, card, savedPin, targetBoardId: resolved.boardId
      });
    }
  }

  const baseBounds = existingBounds(cards, ignored);
  const placements = new Array(items.length);
  const reservedBounds = [];

  const tryGroupTranslation = ({ group, anchorTarget, boardId }) => {
    const board = subBoards[boardId];
    const anchor = group[0];
    const anchorSavedPin = anchor.savedPin;
    const startPin = anchorTarget === undefined
      ? (containsCorkPoint(board, anchorSavedPin)
        ? anchorSavedPin : corkClampPoint(board, anchorSavedPin))
      : anchorTarget;
    const occupied = [...baseBounds, ...reservedBounds];
    const seen = new Set();
    for (const candidate of freeSpotCandidates(startPin.x, startPin.y)) {
      if (!supportedPoint(candidate)) continue;
      const key = `${candidate.x},${candidate.y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!containsCorkPoint(board, candidate)) continue;
      const dx = candidate.x - anchorSavedPin.x;
      const dy = candidate.y - anchorSavedPin.y;
      const proposed = [];
      let valid = true;
      for (const item of group) {
        const placed = assignBoard(translateCard(item.card, dx, dy), boardId);
        if (!supportedPoint({ x: placed.x, y: placed.y })
            || (isRecord(placed.autoSizeOrigin) && !supportedPoint(placed.autoSizeOrigin))
            || !containsCorkPoint(board, cardPinOrigin(placed))
            || cardCollides(placed, occupied)) {
          valid = false;
          break;
        }
        proposed.push({ item, placed, pin: cardPinOrigin(placed) });
      }
      if (!valid) continue;
      // All members preserve their relative offsets; only collision with existing/reserved
      // cards was checked above. Internal overlap is left as saved.
      return proposed;
    }
    return null;
  };

  const acceptPlacements = proposed => {
    for (const { item, placed, pin } of proposed) {
      placements[item.index] = {
        id: item.id,
        card: placed,
        boardId: item.targetBoardId,
        pin,
        moved: positionChanged(item.card, placed)
      };
      reservedBounds.push(cardBounds(placed));
    }
  };

  const planIndividual = (item, startPin) => {
    const occupied = [...baseBounds, ...reservedBounds];
    const placed = placeFromStart({
      card: item.card,
      targetBoardId: item.targetBoardId,
      subBoards,
      startPin,
      occupiedBounds: occupied
    });
    if (!placed) return null;
    return { item, placed: placed.card, pin: placed.pin };
  };

  if (explicit) {
    const group = items.slice();
    const translated = tryGroupTranslation({
      group, anchorTarget: explicit.point, boardId: explicit.boardId
    });
    if (translated) {
      acceptPlacements(translated);
    } else {
      // If the whole relative group cannot fit on the chosen board, place each member there
      // individually; the board never changes implicitly.
      for (const item of group) {
        const placed = planIndividual(item, explicit.point);
        if (!placed) return { ok: false, reason: "noSpace", placements: [] };
        acceptPlacements([placed]);
      }
    }
  } else {
    const groups = new Map();
    for (const item of items) {
      if (!groups.has(item.targetBoardId)) groups.set(item.targetBoardId, []);
      groups.get(item.targetBoardId).push(item);
    }
    for (const [boardId, group] of groups) {
      const board = subBoards[boardId];
      const translated = tryGroupTranslation({ group, boardId });
      if (translated) {
        acceptPlacements(translated);
        continue;
      }
      for (const item of group) {
        const startPin = containsCorkPoint(board, item.savedPin)
          ? item.savedPin : corkClampPoint(board, item.savedPin);
        const placed = planIndividual(item, startPin);
        if (!placed) return { ok: false, reason: "noSpace", placements: [] };
        acceptPlacements([placed]);
      }
    }
  }
  return { ok: true, reason: null, placements };
}

/**
 * Plan one trashed card. Returns `{ ok, reason, card, boardId, pin, moved }`.
 */
export function planRestorePlacement(options = {}) {
  const layout = isRecord(options.layout) ? options.layout : null;
  const subBoards = options.subBoards ?? layout?.subBoards ?? layout?.system?.subBoards ?? {};
  const cards = options.cards ?? layout?.cards ?? layout?.system?.cards ?? {};
  const id = typeof options.id === "string" ? options.id : null;
  const ignoreIds = Array.isArray(options.ignoreIds) ? [...options.ignoreIds] : [];
  if (typeof options.ignoreId === "string") ignoreIds.push(options.ignoreId);
  const result = planGroupInternal({
    entries: [{ id, card: options.card }],
    cards,
    subBoards,
    destination: options.destination ?? null,
    ignoreIds
  });
  if (!result.ok) return placementFailure(result.reason);
  const placement = result.placements[0];
  if (!placement) return placementFailure("invalidCard");
  return {
    ok: true,
    reason: null,
    card: placement.card,
    boardId: placement.boardId,
    pin: placement.pin,
    moved: placement.moved
  };
}

/**
 * Plan a grouped trash restore. Every entry has `{ id, card }`. No partial placement is returned:
 * if any entry cannot be placed, the caller must leave every trash entry untouched.
 */
export function planRestoreGroup(options = {}) {
  const layout = isRecord(options.layout) ? options.layout : null;
  const subBoards = options.subBoards ?? layout?.subBoards ?? layout?.system?.subBoards ?? {};
  const cards = options.cards ?? layout?.cards ?? layout?.system?.cards ?? {};
  const result = planGroupInternal({
    entries: options.entries ?? [],
    cards,
    subBoards,
    destination: options.destination ?? null,
    ignoreIds: Array.isArray(options.ignoreIds) ? options.ignoreIds : []
  });
  if (!result.ok) {
    return { ok: false, reason: result.reason, cards: {}, placements: [] };
  }
  const cardMap = {};
  for (const placement of result.placements) {
    if (typeof placement.id === "string") cardMap[placement.id] = placement.card;
  }
  return {
    ok: true,
    reason: null,
    cards: cardMap,
    placements: result.placements
  };
}
