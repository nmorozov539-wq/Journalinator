import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardRect, boardMembers, planBoardAction } from '../scripts/visual-boards.mjs';
import { installFoundry, makeContainers, makeUser } from './fake-foundry.mjs';

const gm = makeUser('GMuser0000000001', { isGM: true });
const player = makeUser('Player0000000001');
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
const { registerSocket, requestWrite, requestEditReply } = await import('../scripts/socket.mjs');
const { normalizeWorkspace, emptyWorkspace, privateStore } = await import('../scripts/store/private-store.mjs');
registerSocket();
const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
const rect = { x: 0, y: 0, width: 1200, height: 900 };

test('selection supports all drag directions and caps native dimensions independently', () => {
  assert.deepEqual(boardRect({x:1000,y:900}, {x:0,y:0}), {x:0,y:0,width:1000,height:900});
  assert.deepEqual(boardRect({x:0,y:0}, {x:20000,y:700}), {x:0,y:0,width:8192,height:700});
});
test('membership updates when notes enter or leave and is unambiguous in overlaps', () => {
  const layout = { subBoards: { big: { ...rect, createdBy:gm.id }, small: { ...rect,width:600,height:600,createdBy:gm.id } },
    cards: { a: { x:100,y:100 }, b:{x:800,y:800}, outside:{x:-111,y:0}, overhang:{x:-1,y:0} } };
  assert.deepEqual(boardMembers(layout,'big'), ['b']);
  assert.deepEqual(boardMembers(layout,'small'), ['a','overhang']);
  layout.cards.a.x = 1300;
  assert.deepEqual(boardMembers(layout,'small'), ['overhang']);
});
test('movement shifts auto origins and free decorations but preserves local attached pins', () => {
  const layout = { subBoards:{ a:{...rect,createdBy:gm.id} }, cards:{ n:{x:50,y:60,autoSizeOrigin:{x:100,y:60}} },
    labels:{l:{x:300,y:400},s:{noteId:'n',x:.5,y:.5}}, pins:{p:{x:400,y:500,noteId:''},a:{noteId:'n',x:.2,y:.8}} };
  const {patch,noteIds} = planBoardAction(layout,{action:'move',id:'a',dx:20,dy:30},gm.id);
  assert.deepEqual(noteIds,['n']);
  assert.deepEqual(patch['cards.n.autoSizeOrigin'],{x:120,y:90});
  assert.equal(patch['pins.p.x'],420); assert.equal(patch['labels.l.y'],430);
  assert.equal(patch['pins.a.x'],undefined); assert.equal(patch['labels.s.y'],undefined);
});
test('invalid actions and unauthorized edits cannot write layout fields', () => {
  const layout = {subBoards:{a:{...rect,createdBy:player.id}}};
  for (const action of [
    {action:'create',id:'__proto__',board:rect},
    {action:'create',id:'b',board:{...rect,width:8193}},
    {action:'resize',id:'a',width:NaN,height:600},
    {action:'move',id:'a',dx:Infinity,dy:0}
  ]) assert.equal(planBoardAction(layout,action,gm.id,{isGM:true}),null);
  assert.equal(planBoardAction(layout,{action:'delete',id:'a'},'someone'),null);
  assert.ok(planBoardAction(layout,{action:'delete',id:'a'},gm.id,{isGM:true}));
});
test('shared board and all notes move in one document update, resize/delete leave notes intact', async () => {
  const note = await requestEditReply({type:'createNote',body:'# Clue',layout:'plain',
    skin:{paper:'cream',font:'default',torn:false,backgroundImage:null,tiltSeed:0},x:200,y:200});
  await requestWrite({type:'visualBoard',action:'create',id:'atomicBoard',board:rect});
  let writes=0; const original=layoutPage.update;
  layoutPage.update=async function(...args){ writes++;return original.apply(this,args); };
  try { await requestWrite({type:'visualBoard',action:'move',id:'atomicBoard',dx:50,dy:75}); }
  finally { layoutPage.update=original; }
  assert.equal(writes,1); assert.equal(layoutPage.system.cards[note.noteId].x,250);
  assert.equal(layoutPage.system.cards[note.noteId].y,275);
  await requestWrite({type:'visualBoard',action:'resize',id:'atomicBoard',width:700,height:700});
  assert.equal(layoutPage.system.cards[note.noteId].x,250);
  await requestWrite({type:'visualBoard',action:'delete',id:'atomicBoard'});
  assert.equal(layoutPage.system.subBoards.atomicBoard,undefined);
  assert.ok(layoutPage.system.cards[note.noteId]);
});
test('a lease rejects the whole board movement before any layout write', async () => {
  await requestWrite({type:'visualBoard',action:'create',id:'lockedBoard',board:rect});
  const noteId=Object.keys(layoutPage.system.cards)[0];
  await requestEditReply({type:'beginNoteEdit',noteId,clientSessionId:'board-test'});
  const before=structuredClone(layoutPage.system);
  await requestWrite({type:'visualBoard',action:'move',id:'lockedBoard',dx:100,dy:50});
  assert.deepEqual(layoutPage.system,before);
  await requestEditReply({type:'endNoteEdit',noteId,clientSessionId:'board-test'});
});
test('private normalization and save/reload retain subBoards without breaking older workspaces', async () => {
  const old=emptyWorkspace(); assert.deepEqual(normalizeWorkspace(old),old);
  const data=emptyWorkspace();data.layout.subBoards={ privateBoard:{...rect,createdBy:gm.id} };
  assert.deepEqual(normalizeWorkspace(data).layout.subBoards,data.layout.subBoards);
  const page=await privateStore.createFor(gm);
  await privateStore.save(page,data,0);
  assert.deepEqual(privateStore.read(page).layout.subBoards,data.layout.subBoards);
});
