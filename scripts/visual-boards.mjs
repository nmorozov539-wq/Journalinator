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
export function planBoardAction(layout,action,actorId) {
  if(!action || !boardIdValid(action.id)) return null;
  const boards=layout?.subBoards ?? {}, old=Object.hasOwn(boards,action.id)?boards[action.id]:null;
  if(action.action==='create') {
    const b=action.board;
    if(old || Object.keys(boards).length>=MAX_VISUAL_BOARDS || !validBoard(b)
      || (b.name !== undefined && !validBoardName(b.name)) || collidesWithBoards(boards,b)) return null;
    return {noteIds:[],patch:{
      [`subBoards.${action.id}.x`]:b.x,[`subBoards.${action.id}.y`]:b.y,
      [`subBoards.${action.id}.width`]:b.width,[`subBoards.${action.id}.height`]:b.height,
      [`subBoards.${action.id}.name`]:b.name?.trim() || 'Board',[`subBoards.${action.id}.createdBy`]:actorId
    }};
  }
  if(!old || !validBoard(old)) return null;
  const members=membersOf(layout,action.id), noteIds=members.cards.map(([id])=>id);
  if(action.action==='rename') return validBoardName(action.name)
    ? {noteIds:[],patch:{[`subBoards.${action.id}.name`]:action.name.trim()}} : null;
  if(action.action==='delete') return Object.values(members).some(list=>list.length) ? null
    : {noteIds:[],patch:{[`subBoards.-=${action.id}`]:null}};
  let board;
  if(action.action==='resize') board={...old,width:action.width,height:action.height,
    x:action.x===undefined?old.x:action.x,y:action.y===undefined?old.y:action.y};
  else if(action.action==='move' && Number.isFinite(action.dx) && Number.isFinite(action.dy))
    board={...old,x:old.x+action.dx,y:old.y+action.dy};
  else return null;
  if(!validBoard(board) || collidesWithBoards(boards,board,action.id)) return null;
  const patch={},dx=board.x-old.x,dy=board.y-old.y;
  if(action.action==='resize') {
    for(const kind of Object.keys(members)) for(const [id,item] of members[kind]) {
      const point=kind==='cards'?cardBoardPoint(item):item;
      if(!isSafeTargetId(id) || !containsCorkPoint(board,point)) return null;
    }
    for(const key of ['x','y','width','height']) patch[`subBoards.${action.id}.${key}`]=board[key];
  } else {
    patch[`subBoards.${action.id}.x`]=board.x;patch[`subBoards.${action.id}.y`]=board.y;
    for(const kind of Object.keys(members)) for(const [id,item] of members[kind]) {
      const point=kind==='cards'?cardBoardPoint(item):item;
      const next={x:point?.x+dx,y:point?.y+dy};
      if(!isSafeTargetId(id) || !supportedPoint(next) || !containsCorkPoint(board,next)
        || !supportedPoint({x:item.x+dx,y:item.y+dy})) return null;
      patch[`${kind}.${id}.x`]=item.x+dx;patch[`${kind}.${id}.y`]=item.y+dy;
      if(kind==='cards' && item.autoSizeOrigin && supportedPoint(item.autoSizeOrigin))
        patch[`cards.${id}.autoSizeOrigin`]={x:item.autoSizeOrigin.x+dx,y:item.autoSizeOrigin.y+dy};
    }
  }
  return {noteIds,patch};
}
