import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFoundry, makeContainers, makeUser } from './fake-foundry.mjs';
import { reconcileDirectPermissions } from '../scripts/store/direct-permissions.mjs';
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from '../scripts/store/write-mode.mjs';
import { handleVisualBoard, keyedBoardChanges } from '../scripts/socket/handlers/visual-boards.mjs';
import { planBoardAction } from '../scripts/visual-boards.mjs';
const gm=makeUser('BoardGM000000001',{isGM:true});
const alice=makeUser('BoardAlice00001');
const bob=makeUser('BoardBob0000001');
const env=installFoundry({user:gm,users:[gm,alice,bob]});
const containers=await makeContainers(env);
await game.settings.set(MODULE_ID,WRITE_MODE_SETTING,WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok,true);
game.user=alice;
const page=containers.shared.pages.get(containers.ids.layoutPage);
const rect={x:0,y:0,width:1200,height:900,name:'Characters'};
const board=(action,user=alice.id)=>handleVisualBoard(containers.shared,{type:'visualBoard',...action},user);
beforeEach(()=>{ page.system.subBoards={};page.system.cards={};page.system.pins={};page.system.labels={}; });
test('direct create and rename retain stable identity and keyed writes',async()=>{
  const calls=[],original=page.update;
  page.update=async function(changes){calls.push(changes);return original.call(this,changes);};
  try {
    assert.equal(await board({action:'create',id:'a',board:rect}),true);
    assert.equal(await board({action:'rename',id:'a',name:'Quests'}),true);
  } finally {page.update=original;}
  assert.equal(page.system.subBoards.a.name,'Quests');
  assert.equal(page.system.subBoards.a.createdBy,alice.id);
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>Object.keys(c).every(k=>/^system\.subBoards\.a\.[^.]+$/.test(k))));
});
test('member move is one keyed write; attached and unrelated records stay put',async()=>{
  await board({action:'create',id:'a',board:rect});
  page.system.cards.n={x:100,y:100,boardId:'a',autoSizeOrigin:{x:200,y:100}};
  page.system.cards.other={x:300,y:300};
  page.system.pins.p={x:400,y:400,noteId:'',boardId:'a'};
  page.system.pins.attached={x:.5,y:.5,noteId:'n'};
  page.system.labels.l={x:500,y:500,boardId:'a'};
  let writes=0,original=page.update;
  page.update=async function(changes){writes++;return original.call(this,changes);};
  try {assert.equal(await board({action:'move',id:'a',dx:20,dy:30}),true);}
  finally {page.update=original;}
  assert.equal(writes,1);
  assert.equal(page.system.cards.n.x,120);
  assert.deepEqual(page.system.cards.n.autoSizeOrigin,{x:220,y:130});
  assert.equal(page.system.cards.other.x,300);
  assert.equal(page.system.pins.p.x,420);
  assert.equal(page.system.pins.attached.x,.5);
  assert.equal(page.system.labels.l.y,530);
});
test('collision, cork shrink, occupied deletion and unauthorized rename reject',async()=>{
  await board({action:'create',id:'a',board:rect});
  await board({action:'create',id:'b',board:{...rect,x:2000}});
  page.system.cards.n={x:100,y:100,boardId:'a'};
  assert.equal(await board({action:'move',id:'a',dx:900,dy:0}),false);
  assert.equal(await board({action:'resize',id:'a',x:400,y:0,width:800,height:900}),false);
  assert.equal(await board({action:'delete',id:'a'}),false);
  assert.equal(await board({action:'rename',id:'a',name:'Bob'},bob.id),false);
  assert.equal(await board({action:'delete',id:'b'}),true);
});
test('stale member stays visible and blocks its board gesture',async()=>{
  await board({action:'create',id:'a',board:rect});
  page.system.cards.stale={x:9999,y:9999,boardId:'a'};
  const before=structuredClone(page.system);
  assert.equal(await board({action:'move',id:'a',dx:10,dy:0}),false);
  assert.equal(await board({action:'delete',id:'a'}),false);
  assert.deepEqual(page.system,before);
});
test('disjoint keyed plans merge; the same field remains last writer wins',async()=>{
  await board({action:'create',id:'a',board:rect});
  await board({action:'create',id:'b',board:{...rect,x:2000}});
  page.system.cards.a={x:100,y:100,boardId:'a'};
  page.system.cards.b={x:2100,y:100,boardId:'b'};
  const base=structuredClone(page.system);
  const a=keyedBoardChanges(planBoardAction(base,{action:'move',id:'a',dx:10,dy:0},alice.id).patch);
  const b=keyedBoardChanges(planBoardAction(base,{action:'move',id:'b',dx:0,dy:20},alice.id).patch);
  await page.update(a);await page.update(b);
  assert.equal(page.system.cards.a.x,110);assert.equal(page.system.cards.b.y,120);
  const later=keyedBoardChanges(planBoardAction(page.system,{action:'move',id:'a',dx:30,dy:0},alice.id).patch);
  await page.update(later);await page.update(a);
  assert.equal(page.system.cards.a.x,110);
});
test('invalid keyed paths and values are rejected',()=>{
  for(const patch of [null,{}, {subBoards:{}},{'cards.a.rotation':1},{'pins.a.noteId':'n'},
    {'subBoards.a.name':7},{'cards.a.x':NaN},{'cards.a.autoSizeOrigin':{x:1}}])
    assert.equal(keyedBoardChanges(patch),null);
  assert.deepEqual(keyedBoardChanges({'subBoards.a.name':'A'}),{'system.subBoards.a.name':'A'});
});
test('board actions work without an active GM or relay',async()=>{
  gm.active=false;
  try {
    const before=env.socketLog.length;
    assert.equal(await board({action:'create',id:'a',board:rect}),true);
    page.system.cards.n={x:100,y:100,boardId:'a'};
    assert.equal(await board({action:'move',id:'a',dx:30,dy:40}),true);
    assert.equal(page.system.cards.n.x,130);
    assert.equal(env.socketLog.length,before);
  } finally {gm.active=true;}
});
