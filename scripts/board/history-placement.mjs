/**
 * Pure, shared placement preflight for projected canvas-history deltas.
 *
 * Replay is intentionally narrow: only records whose placement, geometry or membership is
 * touched by the delta, and only boards whose existence or geometry actually changed, are
 * inspected. Unrelated unassigned or damaged records never block an unrelated history step.
 * Unassigned records remain allowed while global placement enforcement is off, and this
 * preflight never assigns a board to them. Assigned records must still name a current valid
 * board and land their real attachment point on its cork. Attached pins and labels follow their
 * note and carry no independent board assignment.
 */

import { cardPinOrigin } from "../sizing/geometry.mjs";
import {
  MAX_VISUAL_BOARDS, boardIdValid, collidesWithBoards, containsCorkPoint, membersOf,
  validBoard, validBoardName
} from "../visual-boards.mjs";

const CARD_PLACEMENT_FIELDS = new Set([
  "x", "y", "autoSizeOrigin", "sizing", "rotation", "width", "height", "boardId"
]);
const ITEM_PLACEMENT_FIELDS = new Set(["x", "y", "boardId", "noteId"]);
const BOARD_GEOMETRY_FIELDS = new Set(["x", "y", "width", "height"]);
const KINDS = ["cards", "pins", "labels"];

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((value, index) => sameValue(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

function placementChanged(kind, before, after) {
  if (before === undefined || after === undefined) return true;
  if (!isRecord(before) || !isRecord(after)) return true;
  const fields = kind === "cards" ? CARD_PLACEMENT_FIELDS : ITEM_PLACEMENT_FIELDS;
  for (const field of fields) {
    if (!sameValue(before[field], after[field])) return true;
  }
  return false;
}

function own(map, key) {
  return isRecord(map) && typeof key === "string" && Object.hasOwn(map, key)
    ? map[key] : undefined;
}

function pathParts(path) {
  let parts;
  if (Array.isArray(path)) parts = path.filter(part => typeof part === "string");
  else if (typeof path === "string") parts = path.split(".");
  else return [];
  if (parts[0] === "layout") parts = parts.slice(1);
  return parts;
}

function failure(reason, details = {}) {
  return { ok: false, reason, ...details };
}

function boardProblem(board) {
  return !isRecord(board) || !validBoard(board);
}

function validateBoardEntry(id, board, subBoards) {
  if (!boardIdValid(id) || boardProblem(board)) return failure("invalidBoard", { boardId: id });
  if (board.name !== undefined && !validBoardName(board.name)) {
    return failure("invalidBoard", { boardId: id });
  }
  if (board.createdBy !== undefined && typeof board.createdBy !== "string") {
    return failure("invalidBoard", { boardId: id });
  }
  if (collidesWithBoards(subBoards, board, id)) {
    return failure("boardOverlap", { boardId: id });
  }
  return { ok: true };
}

function validateAssignedItem(kind, id, item, next) {
  if (!isRecord(item)) return failure("invalidItem", { kind, id });
  if (kind !== "cards" && item.noteId) return { ok: true }; // attached items follow their note
  const boardId = item.boardId;
  if (!boardId) return { ok: true }; // never adopted while global enforcement is off
  const board = own(next.subBoards, boardId);
  if (!boardIdValid(boardId) || !isRecord(board) || !validBoard(board)) {
    return failure("missingBoard", { kind, id, boardId });
  }
  if (kind === "cards") {
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) {
      return failure("invalidItem", { kind, id });
    }
    if (item.autoSizeOrigin !== undefined && item.autoSizeOrigin !== null
        && (!isRecord(item.autoSizeOrigin)
          || !Number.isFinite(item.autoSizeOrigin.x)
          || !Number.isFinite(item.autoSizeOrigin.y))) {
      return failure("invalidItem", { kind, id });
    }
    if (item.rotation !== undefined && !Number.isFinite(item.rotation)) {
      return failure("invalidItem", { kind, id });
    }
    const pin = cardPinOrigin(item);
    if (!pin || !Number.isFinite(pin.x) || !Number.isFinite(pin.y)
        || !containsCorkPoint(board, pin)) {
      return failure("offBoard", { kind, id, boardId });
    }
    return { ok: true };
  }
  if (!Number.isFinite(item.x) || !Number.isFinite(item.y)
      || !containsCorkPoint(board, { x: item.x, y: item.y })) {
    return failure("offBoard", { kind, id, boardId });
  }
  return { ok: true };
}

function validateItemDelta(kind, touchedIds, current, next) {
  const currentMap = isRecord(current[kind]) ? current[kind] : {};
  const nextMap = isRecord(next[kind]) ? next[kind] : {};
  for (const id of touchedIds) {
    if (typeof id !== "string") return failure("invalidItem", { kind, id });
    const nextItem = own(nextMap, id);
    if (nextItem === undefined) continue; // deletion/removal has no target placement
    const currentItem = own(currentMap, id);
    if (nextItem && !nextItem.boardId && currentItem?.boardId) {
      // A recorded assigned record cannot silently lose its board assignment through replay.
      return failure("missingBoard", { kind, id });
    }
    const result = validateAssignedItem(kind, id, nextItem, next);
    if (!result.ok) return result;
  }
  return { ok: true };
}

function validateBoardMembers(id, next) {
  const members = membersOf(next, id);
  for (const kind of KINDS) {
    for (const [memberId, item] of members[kind]) {
      const result = validateAssignedItem(kind, memberId, item, next);
      if (!result.ok) return result;
    }
  }
  return { ok: true };
}

function isBoardMemberRecord(kind, item) {
  return isRecord(item) && (kind === "cards" || !item.noteId);
}

function boardMemberKeys(layout, boardId) {
  const keys = new Set();
  const members = membersOf(layout, boardId);
  for (const kind of KINDS) {
    for (const [id] of members[kind]) keys.add(`${kind}:${id}`);
  }
  return keys;
}

function sameSet(left, right) {
  return left.size === right.size && [...left].every(value => right.has(value));
}

function recordsAssignedToBoard(layout, boardId) {
  for (const kind of KINDS) {
    const map = isRecord(layout[kind]) ? layout[kind] : {};
    for (const item of Object.values(map)) {
      if (isRecord(item) && item.boardId === boardId) return true;
    }
  }
  return false;
}

function boardChangeDisplacement(changes, boardId) {
  let dx = null;
  let dy = null;
  for (const item of changes) {
    const parts = pathParts(item?.path);
    if (parts[0] !== "subBoards" || parts[1] !== boardId || parts.length !== 3) continue;
    if (!Number.isFinite(item.before) || !Number.isFinite(item.after)) continue;
    if (parts[2] === "x") dx = item.after - item.before;
    if (parts[2] === "y") dy = item.after - item.before;
  }
  return { dx: dx ?? 0, dy: dy ?? 0 };
}

function collectMemberChanges(changes) {
  const map = new Map();
  for (const item of changes) {
    const parts = pathParts(item?.path);
    if (!KINDS.includes(parts[0]) || typeof parts[1] !== "string") continue;
    const key = `${parts[0]}:${parts[1]}`;
    let info = map.get(key);
    if (!info) {
      info = { kind: parts[0], id: parts[1], dx: null, dy: null, whole: [] };
      map.set(key, info);
    }
    if (parts.length === 2) {
      info.whole.push({ before: item.before, after: item.after });
    } else if (parts.length === 3 && (parts[2] === "x" || parts[2] === "y")
        && Number.isFinite(item.before) && Number.isFinite(item.after)) {
      if (parts[2] === "x") info.dx = item.after - item.before;
      else info.dy = item.after - item.before;
    }
  }
  return map;
}

function memberChangeDisplacement(info) {
  let dx = info.dx;
  let dy = info.dy;
  for (const whole of info.whole) {
    if (!isRecord(whole.before) || !isRecord(whole.after)) continue;
    if (dx === null && Number.isFinite(whole.before.x) && Number.isFinite(whole.after.x)) {
      dx = whole.after.x - whole.before.x;
    }
    if (dy === null && Number.isFinite(whole.before.y) && Number.isFinite(whole.after.y)) {
      dy = whole.after.y - whole.before.y;
    }
  }
  return { dx: dx ?? 0, dy: dy ?? 0 };
}

const EPSILON = 1e-9;
const closeEnough = (left, right) => Math.abs(left - right) <= EPSILON;

function matchesBoardMove(info, expectedDx, expectedDy) {
  const member = memberChangeDisplacement(info);
  const movedX = !closeEnough(expectedDx, 0);
  const movedY = !closeEnough(expectedDy, 0);
  if (!movedX && !closeEnough(member.dx, 0)) return false;
  if (!movedY && !closeEnough(member.dy, 0)) return false;
  if (movedX && !closeEnough(member.dx, expectedDx)) return false;
  if (movedY && !closeEnough(member.dy, expectedDy)) return false;
  return movedX || movedY;
}

/**
 * A board move must translate every stored member exactly once. Resize-from-edge can change
 * the board origin together with its size, but keeps member positions unchanged and is handled
 * as resize instead. The recorded member set is derived from the delta's translated records:
 * a member added after the move (even if it sits inside both cork rectangles) or a recorded
 * member removed/reassigned before undo no longer matches the recorded member set and refuses
 * the whole replay.
 */
function validateBoardMove(id, currentBoard, nextBoard, current, next, changes, memberChanges) {
  const currentMembers = boardMemberKeys(current, id);
  const nextMembers = boardMemberKeys(next, id);
  if (!sameSet(currentMembers, nextMembers)) {
    return failure("membershipChanged", { boardId: id });
  }
  const expected = boardChangeDisplacement(changes, id);
  const recorded = new Set();
  for (const [key, info] of memberChanges) {
    const currentItem = own(current[info.kind], info.id);
    const nextItem = own(next[info.kind], info.id);
    const currentMember = isBoardMemberRecord(info.kind, currentItem)
      && currentItem.boardId === id;
    const nextMember = isBoardMemberRecord(info.kind, nextItem)
      && nextItem.boardId === id;
    if (currentMember || nextMember
        || matchesBoardMove(info, expected.dx, expected.dy)) {
      recorded.add(key);
    }
  }
  if (!sameSet(recorded, currentMembers)) {
    return failure("membershipChanged", { boardId: id });
  }
  const dx = nextBoard.x - currentBoard.x;
  const dy = nextBoard.y - currentBoard.y;
  for (const key of currentMembers) {
    const [kind, memberId] = key.split(":");
    const currentItem = own(current[kind], memberId);
    const nextItem = own(next[kind], memberId);
    if (!isRecord(currentItem) || !isRecord(nextItem)
        || !Number.isFinite(currentItem.x) || !Number.isFinite(currentItem.y)
        || !Number.isFinite(nextItem.x) || !Number.isFinite(nextItem.y)) {
      return failure("invalidItem", { kind, id: memberId });
    }
    if (!closeEnough(nextItem.x - currentItem.x, dx)
        || !closeEnough(nextItem.y - currentItem.y, dy)) {
      return failure("boardTranslation", { boardId: id, kind, id: memberId });
    }
    if (kind === "cards") {
      const currentOrigin = currentItem.autoSizeOrigin;
      const nextOrigin = nextItem.autoSizeOrigin;
      const hasCurrent = currentOrigin !== undefined && currentOrigin !== null;
      const hasNext = nextOrigin !== undefined && nextOrigin !== null;
      if (hasCurrent || hasNext) {
        if (!isRecord(currentOrigin) || !isRecord(nextOrigin)
            || !Number.isFinite(currentOrigin.x) || !Number.isFinite(currentOrigin.y)
            || !Number.isFinite(nextOrigin.x) || !Number.isFinite(nextOrigin.y)
            || !closeEnough(nextOrigin.x - currentOrigin.x, dx)
            || !closeEnough(nextOrigin.y - currentOrigin.y, dy)) {
          return failure("boardTranslation", { boardId: id, kind, id: memberId });
        }
      }
    }
  }
  return { ok: true };
}

function isBoardExistenceChange(changes, boardId) {
  for (const item of changes) {
    const parts = pathParts(item?.path);
    if (parts[0] === "subBoards" && parts.length === 2 && parts[1] === boardId
        && ((item.before === undefined) !== (item.after === undefined))) {
      return true;
    }
  }
  return false;
}

/**
 * Preflight one projected layout delta.
 *
 * @param {Object} options
 * @param {Object} options.current Current layout system (`cards`, `pins`, `labels`, `subBoards`).
 * @param {Object} options.next Projected layout system after applying the delta.
 * @param {Array<{path: string|string[], before: any, after: any}>} options.changes Layout-relative
 *   drawn changes (a leading `layout` path segment is tolerated and stripped).
 * @returns {{ok: boolean, reason: string|null}}
 */
export function preflightHistoryPlacement({ current, next, changes } = {}) {
  if (!isRecord(current) || !isRecord(next) || !Array.isArray(changes)) {
    return { ok: true, reason: null };
  }
  const touched = { cards: new Set(), pins: new Set(), labels: new Set() };
  const wholeBoards = new Set();
  const geometryBoards = new Set();
  const nameBoards = new Set();
  const markAll = kind => {
    for (const map of [current[kind], next[kind]]) {
      if (!isRecord(map)) continue;
      for (const id of Object.keys(map)) touched[kind].add(id);
    }
  };

  for (const item of changes) {
    if (!item) continue;
    const parts = pathParts(item.path);
    const [root, id, field] = parts;
    if (!root) continue;
    if (KINDS.includes(root)) {
      if (parts.length === 1) { markAll(root); continue; }
      if (typeof id !== "string") continue;
      if (parts.length === 2) {
        const before = own(current[root], id);
        const after = own(next[root], id);
        if (placementChanged(root, before, after)) touched[root].add(id);
      } else if (root === "cards" && CARD_PLACEMENT_FIELDS.has(field)) touched[root].add(id);
      else if (root !== "cards" && ITEM_PLACEMENT_FIELDS.has(field)) touched[root].add(id);
      continue;
    }
    if (root !== "subBoards") continue;
    if (parts.length === 1) {
      const ids = new Set([
        ...(isRecord(current.subBoards) ? Object.keys(current.subBoards) : []),
        ...(isRecord(next.subBoards) ? Object.keys(next.subBoards) : [])
      ]);
      for (const boardId of ids) wholeBoards.add(boardId);
      continue;
    }
    if (typeof id !== "string") continue;
    if (parts.length === 2) wholeBoards.add(id);
    else if (BOARD_GEOMETRY_FIELDS.has(field)) geometryBoards.add(id);
    else if (field === "name") nameBoards.add(id);
  }

  for (const kind of KINDS) {
    const result = validateItemDelta(kind, touched[kind], current, next);
    if (!result.ok) return result;
  }

  const nextBoards = isRecord(next.subBoards) ? next.subBoards : {};
  const currentBoards = isRecord(current.subBoards) ? current.subBoards : {};
  const memberChanges = collectMemberChanges(changes);
  const checkedGeometry = new Set();
  const checkBoardGeometry = (id, collides = true) => {
    if (checkedGeometry.has(id)) return { ok: true };
    checkedGeometry.add(id);
    const board = own(nextBoards, id);
    if (!board) return failure("missingBoard", { boardId: id });
    const validated = validateBoardEntry(id, board, collides ? nextBoards : {});
    if (!validated.ok) return validated;
    const currentBoard = own(currentBoards, id);
    if (isRecord(currentBoard) && isRecord(board)
        && currentBoard.width === board.width && currentBoard.height === board.height
        && (currentBoard.x !== board.x || currentBoard.y !== board.y)) {
      const moved = validateBoardMove(
        id, currentBoard, board, current, next, changes, memberChanges
      );
      if (!moved.ok) return moved;
    }
    return validateBoardMembers(id, next);
  };

  for (const id of wholeBoards) {
    const before = own(currentBoards, id);
    const after = own(nextBoards, id);
    const existed = before !== undefined;
    const exists = after !== undefined;
    if (exists) {
      const validated = validateBoardEntry(id, after, nextBoards);
      if (!validated.ok) return validated;
      if (!existed && Object.keys(nextBoards).length > MAX_VISUAL_BOARDS) {
        return failure("tooManyBoards", { boardId: id });
      }
      const members = validateBoardMembers(id, next);
      if (!members.ok) return members;
    } else if (existed) {
      if (!boardIdValid(id)) return failure("invalidBoard", { boardId: id });
      const members = membersOf(next, id);
      if (KINDS.some(kind => members[kind].length)) {
        return failure("occupiedBoard", { boardId: id });
      }
    } else {
      // No-op convergence for an interrupted board deletion is allowed only for a recorded
      // existence change and only while no record still points at the missing board.
      if (!boardIdValid(id) || !isBoardExistenceChange(changes, id)
          || recordsAssignedToBoard(current, id) || recordsAssignedToBoard(next, id)) {
        return failure("missingBoard", { boardId: id });
      }
    }
  }

  for (const id of geometryBoards) {
    const result = checkBoardGeometry(id);
    if (!result.ok) return result;
  }

  for (const id of nameBoards) {
    const board = own(nextBoards, id);
    if (!board) return failure("missingBoard", { boardId: id });
    if (!boardIdValid(id) || !isRecord(board) || !validBoardName(board.name)) {
      return failure("invalidBoard", { boardId: id });
    }
  }

  return { ok: true, reason: null };
}
