import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardRect, boardMembers, membersOf, planBoardAction, boardsOverlap,
  containsCorkPoint, corkInset, resolvePlacement } from '../scripts/visual-boards.mjs';
import { boardBeamScale } from '../scripts/board-raster.mjs';
import { BOARD_TEXTURE_DATA } from '../scripts/board-texture-data.mjs';
import { installFoundry, makeContainers, makeUser } from './fake-foundry.mjs';

const gm=makeUser('GMuser0000000001',{isGM:true});
const env=installFoundry({user:gm,users:[gm]});
const containers=await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const {registerSocket,requestWrite}=await import('../scripts/socket.mjs');
const {normalizeWorkspace,emptyWorkspace,privateStore}=await import('../scripts/store/private-store.mjs');
registerSocket();
const layoutPage=containers.shared.pages.get(containers.ids.layoutPage);
const rect={x:0,y:0,width:1200,height:900,name:'Characters',createdBy:gm.id};

test('drag dimensions and frame edges',()=>{
  assert.deepEqual(boardRect({x:1000,y:900},{x:0,y:0}),{x:0,y:0,width:1000,height:900});
  assert.equal(boardsOverlap(rect,{...rect,x:1200}),false);
  assert.equal(boardsOverlap(rect,{...rect,x:1199}),true);
  assert.equal(containsCorkPoint(rect,{x:0,y:100}),false);
  assert.equal(containsCorkPoint(rect,{x:600,y:450}),true);
});
test('stored membership survives movement and does not infer a nearby owner',()=>{
  const layout={subBoards:{a:rect,b:{...rect,x:2000}},cards:{
    n:{x:200,y:200,boardId:'a'},damaged:{x:9000,y:9000,boardId:'a'},unassigned:{x:200,y:200}
  },pins:{p:{x:300,y:300,boardId:'a'},attached:{x:.5,y:.5,noteId:'n',boardId:'a'}}};
  assert.deepEqual(boardMembers(layout,'a'),['n','damaged']);
  assert.deepEqual(membersOf(layout,'a').pins.map(([id])=>id),['p']);
  assert.equal(planBoardAction(layout,{action:'delete',id:'a'},gm.id),null);
  assert.equal(planBoardAction(layout,{action:'move',id:'a',dx:10,dy:10},gm.id),null);
  assert.equal(resolvePlacement(layout.subBoards,{x:250,y:250},'b'), 'a');
  assert.equal(resolvePlacement(layout.subBoards,{x:250,y:250},null,'missing'),null);
  assert.equal(resolvePlacement(layout.subBoards,{x:1200,y:200}),null),null;
});
test('moving one board translates only its stored members and preserves links',()=>{
  const layout={subBoards:{a:rect},cards:{n:{x:50,y:60,boardId:'a',autoSizeOrigin:{x:100,y:60}},unrelated:{x:200,y:200}},
    pins:{p:{x:400,y:500,boardId:'a'},attached:{noteId:'n',x:.5,y:.5}},
    labels:{l:{x:300,y:400,boardId:'a'},attached:{noteId:'n',x:.5,y:.5}},pinLinks:{link:{source:'n:main',target:'p:p'}}};
  const plan=planBoardAction(layout,{action:'move',id:'a',dx:20,dy:30},gm.id);
  assert.deepEqual(plan.noteIds,['n']);
  assert.deepEqual(plan.patch['cards.n.autoSizeOrigin'],{x:120,y:90});
  assert.equal(plan.patch['pins.p.x'],420);
  assert.equal(plan.patch['labels.l.y'],430);
  assert.equal(plan.patch['cards.unrelated.x'],undefined);
  assert.equal(plan.patch['pins.attached.x'],undefined);
  assert.equal(plan.patch['pinLinks.link'],undefined);
});
test('collisions, shrink, stale members, delete and rename are checked',()=>{
  const layout={subBoards:{a:rect,b:{...rect,x:2000,name:'Characters'}},cards:{n:{x:200,y:200,boardId:'a'}}};
  assert.equal(planBoardAction(layout,{action:'create',id:'c',board:{...rect,x:1000}},gm.id),null);
  assert.equal(planBoardAction(layout,{action:'move',id:'a',dx:900,dy:0},gm.id),null);
  assert.equal(planBoardAction(layout,{action:'resize',id:'a',x:400,y:0,width:800,height:900},gm.id),null);
  assert.equal(planBoardAction(layout,{action:'delete',id:'a'},gm.id),null);
  const rename=planBoardAction(layout,{action:'rename',id:'a',name:'  Quests  '},gm.id);
  assert.equal(rename.patch['subBoards.a.name'],'Quests');
  assert.equal(planBoardAction(layout,{action:'rename',id:'a',name:' '},gm.id),null);
  assert.ok(planBoardAction(layout,{action:'delete',id:'b'},gm.id));
});
test('private normalization, trash, save and reload retain board IDs and names',async()=>{
  const data=emptyWorkspace();data.layout.subBoards={a:rect};
  data.layout.cards.n={x:100,y:100,boardId:'a'};
  data.layout.pins.p={x:200,y:200,boardId:'a',noteId:''};
  data.layout.labels.l={x:300,y:300,boardId:'a'};
  const made=makeNoteOnTestBoard(privateStore, {body:'# Trashed',x:200,y:200,cards:{}});
  data.trash.push({note:made.note,card:{...made.card,boardId:'a'},deletedAt:Date.now(),undoId:'trash1'});
  const clean=normalizeWorkspace(data);
  assert.equal(clean.layout.subBoards.a.name,'Characters');
  assert.equal(clean.layout.cards.n.boardId,'a');
  assert.equal(clean.layout.pins.p.boardId,'a');
  assert.equal(clean.layout.labels.l.boardId,'a');
  assert.equal(clean.trash[0].card.boardId,'a');
  const backup=JSON.stringify(data);
  assert.equal(normalizeWorkspace(JSON.parse(backup)).trash[0].card.boardId,'a');
  const page=await privateStore.createFor(gm);
  await privateStore.save(page,data,0);
  assert.equal(privateStore.read(page).layout.cards.n.boardId,'a');
  assert.equal(privateStore.read(page).trash[0].card.boardId,'a');
});
test('shared create and rename write keyed paths',async()=>{
  layoutPage.system.subBoards={};
  assert.equal(await requestWrite({type:'visualBoard',action:'create',id:'a',board:rect}),true);
  assert.equal(await requestWrite({type:'visualBoard',action:'rename',id:'a',name:'Quests'}),true);
  assert.equal(layoutPage.system.subBoards.a.name,'Quests');
});

test('shared layout fields survive a synthetic backup and restore', async()=>{
  layoutPage.system.subBoards={a:rect};
  await layoutPage.update({
    'system.cards.member':{x:100,y:100,boardId:'a'},
    'system.pins.loose':{x:200,y:200,noteId:'',boardId:'a'},
    'system.labels.caption':{x:300,y:300,boardId:'a'}
  });
  const backup=JSON.parse(JSON.stringify(layoutPage.system));
  assert.equal(backup.subBoards.a.name,'Characters');
  assert.equal(backup.cards.member.boardId,'a');
  assert.equal(backup.pins.loose.boardId,'a');
  assert.equal(backup.labels.caption.boardId,'a');
  layoutPage.system.subBoards={};layoutPage.system.cards={};layoutPage.system.pins={};layoutPage.system.labels={};
  await layoutPage.update({system:backup});
  assert.equal(layoutPage.system.cards.member.boardId,'a');
  assert.equal(layoutPage.system.subBoards.a.name,'Characters');
});

test('cork boundary matches visible wooden frame at edges and corners',()=>{
  for(const size of [480,1200,8192]) {
    const board={...rect,width:size,height:size,x:50,y:-40};
    const inset=BOARD_TEXTURE_DATA.beam.hitWidth*boardBeamScale(size,size);
    assert.equal(corkInset(board),inset);
    const centerY=board.y+size/2;
    assert.equal(containsCorkPoint(board,{x:board.x+inset,y:centerY}),true);
    assert.equal(containsCorkPoint(board,{x:board.x+inset-0.01,y:centerY}),false);
    assert.equal(containsCorkPoint(board,{x:board.x+size-inset,y:centerY}),true);
    assert.equal(containsCorkPoint(board,{x:board.x+size-inset+0.01,y:centerY}),false);
    assert.equal(containsCorkPoint(board,{x:board.x+inset,y:board.y+inset}),true);
    assert.equal(containsCorkPoint(board,{x:board.x+inset-0.01,y:board.y+inset}),false);
    assert.equal(containsCorkPoint(board,{x:board.x+88*boardBeamScale(size,size)+1,y:centerY}),false);
  }
});
