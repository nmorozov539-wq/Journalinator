/** Native-pixel board geometry. No texture scaling, no second document store. */
import { isSafeTargetId } from './board/keys.mjs';
export const BOARD_TEXTURE_SIZE = 8192;
export const BOARD_MIN_SIZE = 480;
export const MAX_VISUAL_BOARDS = 100;
export const boardIdValid = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
  && !['__proto__', 'prototype', 'constructor'].includes(id);
export function validBoard(board) {
  return !!board && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(board[k]))
    && Math.abs(board.x) <= 100000 && Math.abs(board.y) <= 100000
    && board.width >= BOARD_MIN_SIZE && board.height >= BOARD_MIN_SIZE
    && board.width <= BOARD_TEXTURE_SIZE && board.height <= BOARD_TEXTURE_SIZE;
}
export function normalizeBoards(subBoards) {
  return Object.fromEntries(Object.entries(subBoards ?? {}).filter(([id, b]) => boardIdValid(id) && validBoard(b))
    .slice(0, MAX_VISUAL_BOARDS).map(([id, b]) => [id, {
      x: b.x, y: b.y, width: b.width, height: b.height,
      createdBy: typeof b.createdBy === 'string' ? b.createdBy : ''
    }]));
}
export function boardRect(start, end) {
  const width = Math.min(BOARD_TEXTURE_SIZE, Math.max(BOARD_MIN_SIZE, Math.abs(end.x - start.x)));
  const height = Math.min(BOARD_TEXTURE_SIZE, Math.max(BOARD_MIN_SIZE, Math.abs(end.y - start.y)));
  return { x: end.x < start.x ? start.x - width : start.x,
    y: end.y < start.y ? start.y - height : start.y, width, height };
}
export function containsPoint(board, point) {
  return point.x >= board.x && point.x <= board.x + board.width
    && point.y >= board.y && point.y <= board.y + board.height;
}
/** Resize one edge without moving the opposite edge or any notes. */
export function resizeBoardEdge(board, edge, dx, dy) {
  const result={...board};
  const clamp=value=>Math.min(BOARD_TEXTURE_SIZE,Math.max(BOARD_MIN_SIZE,value));
  if (edge.includes('left')) { result.width=clamp(board.width-dx); result.x=board.x+board.width-result.width; }
  if (edge.includes('right')) result.width=clamp(board.width+dx);
  if (edge.includes('top')) { result.height=clamp(board.height-dy); result.y=board.y+board.height-result.height; }
  if (edge.includes('bottom')) result.height=clamp(board.height+dy);
  return result;
}
/** Use the saved main pin so clients and the GM agree even before fonts/images load. */
export function cardBoardPoint(card) {
  const origin = card?.autoSizeOrigin;
  return Number.isFinite(origin?.x) && Number.isFinite(origin?.y) ? origin : { x: card?.x, y: card?.y };
}
/** One note belongs to one board: the smallest containing board, stable ID tie-break. */
export function boardForPoint(subBoards, point) {
  return Object.entries(subBoards ?? {}).filter(([, b]) => validBoard(b) && containsPoint(b, point))
    .sort(([ai, a], [bi, b]) => a.width * a.height - b.width * b.height || ai.localeCompare(bi))[0]?.[0] ?? null;
}
export function boardMembers(layout, boardId) {
  const subBoards = layout?.subBoards ?? {};
  return Object.entries(layout?.cards ?? {}).filter(([, card]) =>
    boardForPoint(subBoards, cardBoardPoint(card)) === boardId).map(([id]) => id);
}
/**
 * Server-computed keyed patch. Every entry targets one board/member field so Foundry merges
 * concurrent writes to different keys. This is not an atomic multi-card transaction: moving a
 * board and its members is one update for ordering, and same-field writes are last-write-wins.
 * Callers check all note leases before applying any field.
 */
export function planBoardAction(layout, action, actorId, { isGM = false } = {}) {
  if (!action || !boardIdValid(action.id)) return null;
  const subBoards = layout?.subBoards ?? {};
  const old = Object.hasOwn(subBoards, action.id) ? subBoards[action.id] : null;
  if (action.action === 'create') {
    if (old || Object.keys(subBoards).length >= MAX_VISUAL_BOARDS || !validBoard(action.board)) return null;
    return { noteIds: [], patch: {
      [`subBoards.${action.id}.x`]: action.board.x,
      [`subBoards.${action.id}.y`]: action.board.y,
      [`subBoards.${action.id}.width`]: action.board.width,
      [`subBoards.${action.id}.height`]: action.board.height,
      [`subBoards.${action.id}.createdBy`]: actorId
    } };
  }
  if (!old || !validBoard(old) || (!isGM && old.createdBy !== actorId)) return null;
  if (action.action === 'delete') return { noteIds: [], patch: { [`subBoards.-=${action.id}`]: null } };
  if (action.action === 'resize') {
    const board = { ...old, width: action.width, height: action.height,
      x:action.x === undefined ? old.x : action.x, y:action.y === undefined ? old.y : action.y };
    if (!validBoard(board)) return null;
    return { noteIds: [], patch: { [`subBoards.${action.id}.width`]: board.width,
      [`subBoards.${action.id}.height`]: board.height,
      [`subBoards.${action.id}.x`]:board.x, [`subBoards.${action.id}.y`]:board.y } };
  }
  if (action.action !== 'move' || !Number.isFinite(action.dx) || !Number.isFinite(action.dy)) return null;
  const board = { ...old, x: old.x + action.dx, y: old.y + action.dy };
  if (!validBoard(board)) return null;
  const patch = { [`subBoards.${action.id}.x`]: board.x, [`subBoards.${action.id}.y`]: board.y };
  const noteIds = boardMembers(layout, action.id);
  for (const id of noteIds) {
    const card = layout.cards[id];
    if (!isSafeTargetId(id)) return null;
    patch[`cards.${id}.x`] = card.x + action.dx;
    patch[`cards.${id}.y`] = card.y + action.dy;
    if (Number.isFinite(card.autoSizeOrigin?.x) && Number.isFinite(card.autoSizeOrigin?.y)) {
      patch[`cards.${id}.autoSizeOrigin`] = { x: card.autoSizeOrigin.x + action.dx, y: card.autoSizeOrigin.y + action.dy };
    }
  }
  for (const kind of ['pins', 'labels']) {
    for (const [id, item] of Object.entries(layout[kind] ?? {})) {
      if (item.noteId || boardForPoint(subBoards, item) !== action.id) continue;
      if (!isSafeTargetId(id)) return null;
      patch[`${kind}.${id}.x`] = item.x + action.dx;
      patch[`${kind}.${id}.y`] = item.y + action.dy;
    }
  }
  // Reject the whole move if a member would leave the supported coordinate range.
  // This also prevents invalid legacy numbers from reaching a dotted update path.
  for (const value of Object.values(patch)) {
    const numbers = typeof value === 'number' ? [value] : [value.x, value.y];
    if (numbers.some(n => !Number.isFinite(n) || Math.abs(n) > 100000)) return null;
  }
  return { noteIds, patch };
}
