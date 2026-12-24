/** Pure world-space board geometry and keyed action plans. */
import { isSafeTargetId } from './board/keys.mjs';
import { cardPinOrigin as cardBoardPoint } from './sizing/geometry.mjs';
import { boardBeamScale } from './board-raster.mjs';
import { BOARD_TEXTURE_DATA } from './board-texture-data.mjs';
export const BOARD_TEXTURE_SIZE = 8192;
export const BOARD_MIN_SIZE = 480;
export const MAX_VISUAL_BOARDS = 100;
export const DEFAULT_BOARD_ID = 'default';
export const DEFAULT_BOARD_SIZE = Object.freeze({ width: 1200, height: 900 });
export const boardIdValid = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
  && !['__proto__', 'prototype', 'constructor'].includes(id);
export const validBoardName = name => typeof name === 'string' && !!name.trim() && name.trim().length <= 100;
export function validBoard(board) {
  return !!board && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(board[k]))
    && Math.abs(board.x) <= 100000 && Math.abs(board.y) <= 100000
    && board.width >= BOARD_MIN_SIZE && board.height >= BOARD_MIN_SIZE
    && board.width <= BOARD_TEXTURE_SIZE && board.height <= BOARD_TEXTURE_SIZE;
}
export function normalizeBoards(subBoards) {
  return Object.fromEntries(Object.entries(subBoards ?? {}).filter(([id,b]) => boardIdValid(id) && validBoard(b))
    .slice(0,MAX_VISUAL_BOARDS).map(([id,b]) => [id, {
      x:b.x,y:b.y,width:b.width,height:b.height,
      name:validBoardName(b.name) ? b.name.trim() : 'Board',
      createdBy:typeof b.createdBy === 'string' ? b.createdBy : ''
    }]));
}
export function boardRect(start,end) {
  const width=Math.min(BOARD_TEXTURE_SIZE,Math.max(BOARD_MIN_SIZE,Math.abs(end.x-start.x)));
  const height=Math.min(BOARD_TEXTURE_SIZE,Math.max(BOARD_MIN_SIZE,Math.abs(end.y-start.y)));
  return {x:end.x<start.x?start.x-width:start.x,y:end.y<start.y?start.y-height:start.y,width,height};
}
export function containsPoint(board,point) {
  return !!board && !!point && Number.isFinite(point.x) && Number.isFinite(point.y)
    && point.x>=board.x && point.x<=board.x+board.width
    && point.y>=board.y && point.y<=board.y+board.height;
}
export function corkInset(board) { return BOARD_TEXTURE_DATA.beam.hitWidth * boardBeamScale(board.width,board.height); }
export function containsCorkPoint(board,point) {
  if (!validBoard(board)) return false;
  const inset=corkInset(board);
  return containsPoint({x:board.x+inset,y:board.y+inset,
    width:board.width-2*inset,height:board.height-2*inset},point);
}
/** Edge contact is valid; shared outer-frame area is not. */
export function boardsOverlap(a,b) {
  return validBoard(a) && validBoard(b) && a.x < b.x+b.width && b.x < a.x+a.width
    && a.y < b.y+b.height && b.y < a.y+a.height;
}
export function collidesWithBoards(subBoards,board,exceptId=null) {
  return Object.entries(subBoards ?? {}).some(([id,other]) => id!==exceptId && boardsOverlap(board,other));
}
export function resizeBoardEdge(board,edge,dx,dy) {
  const result={...board}, clamp=v=>Math.min(BOARD_TEXTURE_SIZE,Math.max(BOARD_MIN_SIZE,v));
  if(edge.includes('left')) {result.width=clamp(board.width-dx);result.x=board.x+board.width-result.width;}
  if(edge.includes('right')) result.width=clamp(board.width+dx);
  if(edge.includes('top')) {result.height=clamp(board.height-dy);result.y=board.y+board.height-result.height;}
  if(edge.includes('bottom')) result.height=clamp(board.height+dy);
  return result;
}
export {cardBoardPoint};
/** Spatial lookup is for a new placement, never for inferring an existing owner's ID. */
export function boardForPoint(subBoards,point) {
  return Object.entries(subBoards ?? {}).filter(([,b])=>containsCorkPoint(b,point))
    .sort(([ai,a],[bi,b])=>a.width*a.height-b.width*b.height || (ai<bi?-1:ai>bi?1:0))[0]?.[0] ?? null;
}
export function resolvePlacement(subBoards,point,currentId=null,requestedId=null) {
  if(requestedId!==null && requestedId!==undefined) {
    return boardIdValid(requestedId) && Object.hasOwn(subBoards ?? {},requestedId)
      && containsCorkPoint(subBoards[requestedId],point) ? requestedId : null;
  }
  if(boardIdValid(currentId) && Object.hasOwn(subBoards ?? {},currentId)
      && containsCorkPoint(subBoards[currentId],point)) return currentId;
  return boardForPoint(subBoards,point);
}
/** A new record never inherits a source workspace's board ID. */
export function placeNewMember(subBoards, item, kind = 'cards', requestedId = null) {
  const point = kind === 'cards' ? cardBoardPoint(item) : item;
  return resolvePlacement(subBoards, point, null, requestedId);
}
/** Invalid and out-of-frame records still count as members until explicitly repaired. */
export function membersOf(layout,boardId) {
  const members={cards:[],pins:[],labels:[]};
  for(const kind of Object.keys(members)) for(const [id,item] of Object.entries(layout?.[kind] ?? {})) {
    if(kind!=='cards' && item?.noteId) continue;
    if(item?.boardId===boardId) members[kind].push([id,item]);
  }
  return members;
}
export function boardMembers(layout,boardId) { return membersOf(layout,boardId).cards.map(([id])=>id); }
const supportedPoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y)
  && Math.abs(p.x)<=100000 && Math.abs(p.y)<=100000;
/**
 * Shared placement rule for one layout motion: destination comes from the stored record's
 * real attachment point (a card's stored main pin) plus the stored-coordinate delta, never
 * from the mouse position or a measured bounding rect. Unassigned legacy records stay
 * unassigned; assigned records must land on a valid cork destination.
 */
export function resolveLayoutMotionPlacement(layout, kind, item, x, y, requestedId = null) {
  if (!['cards','pins','labels'].includes(kind) || !item
      || (kind !== 'cards' && item.noteId) || !supportedPoint(item)
      || !Number.isFinite(x) || !Number.isFinite(y)
      || !supportedPoint({ x, y })) return null;
  const dx = x - item.x, dy = y - item.y;
  const point = kind === 'cards' ? cardBoardPoint(item) : item;
  const nextPoint = { x: point?.x + dx, y: point?.y + dy };
  if (!supportedPoint(nextPoint)) return null;
  const destination = !item.boardId ? null
    : resolvePlacement(layout?.subBoards, nextPoint, item.boardId, requestedId);
  if (item.boardId && !destination) return null;
  return { dx, dy, nextPoint, destination };
}
function evaluateLayoutMotion(layout, motions, buildPatch) {
  if (!Array.isArray(motions) || !motions.length || motions.length > 200) return null;
  const patch = buildPatch ? {} : null, noteIds = buildPatch ? [] : null, seen = new Set();
  for (const motion of motions) {
    const { kind, id } = motion ?? {};
    if (!['cards','pins','labels'].includes(kind) || !isSafeTargetId(id)
        || seen.has(`${kind}:${id}`)) return null;
    seen.add(`${kind}:${id}`);
    const item = layout?.[kind]?.[id];
    if (!item || (kind !== 'cards' && item.noteId)
        || !supportedPoint(item) || !supportedPoint(motion)
        || !supportedPoint(motion.expected)
        || item.x !== motion.expected.x || item.y !== motion.expected.y
        || (item.boardId ?? null) !== (motion.expected.boardId ?? null)) return null;
    if (kind === 'cards' && motion.expected.origin !== undefined) {
      const current = item.autoSizeOrigin ?? null, expected = motion.expected.origin;
      if (JSON.stringify(current) !== JSON.stringify(expected)) return null;
    }
    const placement = resolveLayoutMotionPlacement(layout, kind, item, motion.x, motion.y, motion.boardId);
    if (!placement) return null;
    if (!buildPatch) continue;
    patch[`${kind}.${id}.x`] = motion.x;
    patch[`${kind}.${id}.y`] = motion.y;
    if (placement.destination && placement.destination !== item.boardId) {
      patch[`${kind}.${id}.boardId`] = placement.destination;
    }
    if (kind === 'cards') {
      noteIds.push(id);
      if (item.autoSizeOrigin) {
        const origin = { x: item.autoSizeOrigin.x + placement.dx, y: item.autoSizeOrigin.y + placement.dy };
        if (!supportedPoint(origin)) return null;
        patch[`cards.${id}.autoSizeOrigin`] = origin;
      }
    }
  }
  return buildPatch ? { patch, noteIds } : true;
}
/** Plan a whole drag from stored coordinates. Expected values are supplied by the gesture's
 * starting snapshot, so a queued or delayed drop cannot replay over a known newer move. */
export function planLayoutMotion(layout, motions) {
  return evaluateLayoutMotion(layout, motions, true);
}
/** Lightweight placement preflight for live drag previews; shares the exact drop rule. */
export function layoutMotionPlacementValid(layout, motions) {
  return evaluateLayoutMotion(layout, motions, false) === true;
}

/**
 * Explains why a layout motion plan would be refused. Returns null when the motion is valid,
 * `stale` when the stored base changed since the gesture captured it, `offBoard` when an
 * assigned item's new placement leaves every board cork, and `invalid` for malformed input.
 */
export function layoutMotionRejectionReason(layout, motions) {
  if (!Array.isArray(motions) || !motions.length || motions.length > 200) return "invalid";
  const seen = new Set();
  for (const motion of motions) {
    const { kind, id } = motion ?? {};
    if (!['cards', 'pins', 'labels'].includes(kind) || !isSafeTargetId(id)
        || seen.has(`${kind}:${id}`)) return "invalid";
    seen.add(`${kind}:${id}`);
    const item = layout?.[kind]?.[id];
    if (!item || (kind !== 'cards' && item.noteId) || !supportedPoint(item)
        || !supportedPoint(motion) || !supportedPoint(motion.expected)) return "invalid";
    if (item.x !== motion.expected.x || item.y !== motion.expected.y
        || (item.boardId ?? null) !== (motion.expected.boardId ?? null)) return "stale";
    if (kind === 'cards' && motion.expected.origin !== undefined) {
      const current = item.autoSizeOrigin ?? null;
      if (JSON.stringify(current) !== JSON.stringify(motion.expected.origin)) return "stale";
    }
    const placement = resolveLayoutMotionPlacement(layout, kind, item, motion.x, motion.y, motion.boardId);
    if (!placement) return item.boardId ? "offBoard" : "invalid";
    if (kind === 'cards' && item.autoSizeOrigin) {
      const origin = {
        x: item.autoSizeOrigin.x + placement.dx,
        y: item.autoSizeOrigin.y + placement.dy
      };
      if (!supportedPoint(origin)) return "invalid";
    }
  }
  return null;
}
function evaluateBoardAction(layout,action,actorId) {
  const reject=reason=>({reason,plan:null});
  if(!action || !boardIdValid(action.id)) return reject('invalid');
  const boards=layout?.subBoards ?? {}, old=Object.hasOwn(boards,action.id)?boards[action.id]:null;
  if (action.expected) {
    if (!old || ['x','y','width','height','name','createdBy'].some(k =>
      old[k] !== action.expected.board?.[k])) return reject('stale');
    const now = membersOf(layout, action.id);
    for (const kind of Object.keys(now)) {
      const expected = action.expected.members?.[kind];
      if (!Array.isArray(expected) || expected.length !== now[kind].length
          || expected.some(id => !now[kind].some(([current]) => current === id))) return reject('stale');
      for (const [memberId, item] of now[kind]) {
        const start = action.expected.positions?.[kind]?.[memberId];
        if (start && (item.x !== start.x || item.y !== start.y
            || item.boardId !== start.boardId
            || (kind === 'cards' && JSON.stringify(item.autoSizeOrigin ?? null)
              !== JSON.stringify(start.origin ?? null)))) return reject('stale');
      }
    }
  }
  if(action.action==='create') {
    const b=action.board;
    if(old || Object.keys(boards).length>=MAX_VISUAL_BOARDS || !validBoard(b)
      || (b.name !== undefined && !validBoardName(b.name))) return reject('invalid');
    if(collidesWithBoards(boards,b)) return reject('overlap');
    return {reason:null,plan:{noteIds:[],patch:{
      [`subBoards.${action.id}.x`]:b.x,[`subBoards.${action.id}.y`]:b.y,
      [`subBoards.${action.id}.width`]:b.width,[`subBoards.${action.id}.height`]:b.height,
      [`subBoards.${action.id}.name`]:b.name?.trim() || 'Board',[`subBoards.${action.id}.createdBy`]:actorId
    }}};
  }
  if(!old || !validBoard(old)) return reject('invalid');
  const members=membersOf(layout,action.id), noteIds=members.cards.map(([id])=>id);
  if(action.action==='rename') return validBoardName(action.name)
    ? {reason:null,plan:{noteIds:[],patch:{[`subBoards.${action.id}.name`]:action.name.trim()}}}
    : reject('invalid');
  if(action.action==='delete') return Object.values(members).some(list=>list.length)
    ? reject('occupied')
    : {reason:null,plan:{noteIds:[],patch:{[`subBoards.-=${action.id}`]:null}}};
  let board;
  if(action.action==='resize') board={...old,width:action.width,height:action.height,
    x:action.x===undefined?old.x:action.x,y:action.y===undefined?old.y:action.y};
  else if(action.action==='move' && Number.isFinite(action.dx) && Number.isFinite(action.dy))
    board={...old,x:old.x+action.dx,y:old.y+action.dy};
  else return reject('invalid');
  if(!validBoard(board)) return reject('invalid');
  if(collidesWithBoards(boards,board,action.id)) return reject('overlap');
  const patch={},dx=board.x-old.x,dy=board.y-old.y;
  if(action.action==='resize') {
    for(const kind of Object.keys(members)) for(const [id,item] of members[kind]) {
      const point=kind==='cards'?cardBoardPoint(item):item;
      if(!isSafeTargetId(id) || !containsCorkPoint(board,point)) return reject('memberContainment');
    }
    for(const key of ['x','y','width','height']) patch[`subBoards.${action.id}.${key}`]=board[key];
  } else {
    patch[`subBoards.${action.id}.x`]=board.x;patch[`subBoards.${action.id}.y`]=board.y;
    for(const kind of Object.keys(members)) for(const [id,item] of members[kind]) {
      const point=kind==='cards'?cardBoardPoint(item):item;
      const next={x:point?.x+dx,y:point?.y+dy};
      if(!isSafeTargetId(id) || !supportedPoint(next) || !containsCorkPoint(board,next)
        || !supportedPoint({x:item.x+dx,y:item.y+dy})) return reject('memberContainment');
      patch[`${kind}.${id}.x`]=item.x+dx;patch[`${kind}.${id}.y`]=item.y+dy;
      if(kind==='cards' && item.autoSizeOrigin && supportedPoint(item.autoSizeOrigin))
        patch[`cards.${id}.autoSizeOrigin`]={x:item.autoSizeOrigin.x+dx,y:item.autoSizeOrigin.y+dy};
    }
  }
  return {reason:null,plan:{noteIds,patch}};
}
export function planBoardAction(layout,action,actorId) {
  return evaluateBoardAction(layout,action,actorId).plan;
}
export function boardActionRejectionReason(layout,action,actorId) {
  return evaluateBoardAction(layout,action,actorId).reason;
}
