import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from './fake-foundry.mjs';
import { reconcileDirectPermissions } from '../scripts/store/direct-permissions.mjs';
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from '../scripts/store/write-mode.mjs';
import { handleVisualBoard, handleLayoutMotion, keyedBoardChanges } from '../scripts/socket/handlers/visual-boards.mjs';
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
test('collision, cork shrink and occupied deletion reject while peers may rename',async()=>{
  await board({action:'create',id:'a',board:rect});
  await board({action:'create',id:'b',board:{...rect,x:2000}});
  page.system.cards.n={x:100,y:100,boardId:'a'};
  assert.equal(await board({action:'move',id:'a',dx:900,dy:0}),false);
  assert.equal(await board({action:'resize',id:'a',x:400,y:0,width:800,height:900}),false);
  assert.equal(await board({action:'delete',id:'a'}),false);
  assert.equal(await board({action:'rename',id:'a',name:'Bob'},bob.id),true);
  assert.equal(page.system.subBoards.a.name,'Bob');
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

test('noncreator manages a GM-created empty board while GM is offline',async()=>{
  page.system.subBoards.default={...rect,createdBy:gm.id};
  gm.active=false;
  try {
    assert.equal(await board({action:'rename',id:'default',name:'Shared'},bob.id),true);
    assert.equal(await board({action:'move',id:'default',dx:20,dy:30},bob.id),true);
    assert.equal(await board({action:'resize',id:'default',width:1000,height:800},bob.id),true);
    assert.equal(page.system.subBoards.default.createdBy,gm.id);
    assert.equal(await board({action:'delete',id:'default'},bob.id),true);
  } finally {gm.active=true;}
});
test('invalid size, coordinates, IDs and board count preserve state',async()=>{
  page.system.subBoards.a={...rect,createdBy:gm.id};
  const before=structuredClone(page.system);
  const bad=[{action:'create',id:'bad.dot',board:rect},
    {action:'create',id:'b',board:{...rect,x:100001}},
    {action:'create',id:'b',board:{...rect,width:479}},
    {action:'create',id:'b',board:{...rect,height:8193}},
    {action:'move',id:'a',dx:Infinity,dy:0},
    {action:'resize',id:'a',width:NaN,height:900},
    {action:'resize',id:'a',width:1200,height:479}];
  for(const action of bad) assert.equal(await board(action),false,JSON.stringify(action));
  assert.deepEqual(page.system,before);
  page.system.subBoards=Object.fromEntries(Array.from({length:100},(_,i)=>[
    `b${i}`,{...rect,x:(i%20)*1300,y:Math.floor(i/20)*1000,createdBy:gm.id}]));
  const count=Object.keys(page.system.subBoards).length;
  assert.equal(await board({action:'create',id:'overflow',board:{...rect,x:30000}}),false);
  assert.equal(Object.keys(page.system.subBoards).length,count);
});
test('failed board update does not restore unrelated keyed writes',async()=>{
  page.system.subBoards.a={...rect,createdBy:gm.id};
  page.system.subBoards.b={...rect,x:2000,createdBy:gm.id};
  page.system.cards.n={x:100,y:100,boardId:'a'};
  const original=page.update;let writes=0;
  page.update=async function(changes){
    writes++;
    await original.call(this,{'system.subBoards.b.name':'Concurrent'});
    const [key,value]=Object.entries(changes)[0];
    await original.call(this,{[key]:value});
    throw new Error('partial write');
  };
  try {await assert.rejects(board({action:'move',id:'a',dx:10,dy:10}),/partial write/);}
  finally {page.update=original;}
  assert.equal(writes,1);
  assert.equal(page.system.subBoards.b.name,'Concurrent');
  assert.equal(page.system.subBoards.a.x,10);
  assert.equal(page.system.cards.n.x,100);
});
test('a leased member rejects the whole board move',async()=>{
  const edit=await import('../scripts/edit-session.mjs');
  page.system.subBoards.a={...rect,createdBy:gm.id};
  page.system.cards.n={x:100,y:100,boardId:'a'};
  const held=edit.grantLease({noteId:'n',userId:bob.id,clientSessionId:'board-test'});
  assert.ok(held.lease);
  const before=structuredClone(page.system);
  try {assert.equal(await board({action:'move',id:'a',dx:10,dy:10}),false);}
  finally {edit.releaseLease(held.lease);}
  assert.deepEqual(page.system,before);
});
test('actual direct dispatch applies player board writes without GM',async()=>{
  const socket=await import('../scripts/socket.mjs');
  gm.active=false;
  try {
    const before=env.socketLog.length;
    assert.equal(await socket.requestWrite({type:'visualBoard',action:'create',id:'a',board:rect}),true);
    assert.equal(await socket.requestWrite({type:'visualBoard',action:'rename',id:'a',name:'Dispatch'}),true);
    assert.equal(page.system.subBoards.a.name,'Dispatch');
    assert.equal(env.socketLog.length,before);
  } finally {gm.active=true;}
});

test('relay route accepts noncreator board management',async()=>{
  const {handleMessage}=await import('../scripts/socket/router.mjs');
  page.system.subBoards.default={...rect,createdBy:gm.id};
  const previous=game.user;game.user=gm;
  try {
    assert.equal(await handleMessage({type:'visualBoard',action:'rename',id:'default',name:'Relay'},bob.id),true);
    assert.equal(await handleMessage({type:'visualBoard',action:'move',id:'default',dx:20,dy:0},bob.id),true);
    assert.equal(await handleMessage({type:'visualBoard',action:'delete',id:'default'},bob.id),true);
  } finally {game.user=previous;}
});
test('ordinary player commits a mixed cross-board drop in one keyed write without GM',async()=>{
  page.system.subBoards={a:{...rect,createdBy:gm.id},b:{...rect,x:1200,createdBy:gm.id}};
  const note=await JournalEntryPage.create({name:'Motion',type:'fvtt-journalinator.note',
    system:{body:'Keep body',authorId:alice.id}}, {parent:containers.shared});
  page.system.cards[note.id]={x:900,y:200,boardId:'a',autoSizeOrigin:{x:950,y:200}};
  page.system.pins.p={x:1100,y:400,noteId:'',boardId:'a'};
  const motions=[{kind:'cards',id:note.id,x:1200,y:200,
    expected:{x:900,y:200,boardId:'a',origin:{x:950,y:200}}},
    {kind:'pins',id:'p',x:1400,y:400,expected:{x:1100,y:400,boardId:'a'}}];
  const original=page.update,calls=[];
  page.update=async function(changes){calls.push(changes);return original.call(this,changes);};
  gm.active=false;
  try {assert.equal(await handleLayoutMotion(containers.shared,{motions},alice.id),true);}
  finally {gm.active=true;page.update=original;await note.delete();}
  assert.equal(calls.length,1);
  assert.equal(page.system.cards[note.id].boardId,'b');
  assert.equal(page.system.pins.p.boardId,'b');
  assert.deepEqual(page.system.cards[note.id].autoSizeOrigin,{x:1250,y:200});
  assert.ok(Object.keys(calls[0]).every(key=>key.startsWith('system.cards.')||key.startsWith('system.pins.')));
  assert.equal(await handleLayoutMotion(containers.shared,{motions},alice.id),false);
});
test('a locked card refuses an entire mixed motion before the loose pin writes',async()=>{
  const edit=await import('../scripts/edit-session.mjs');
  page.system.subBoards={a:{...rect,createdBy:gm.id}};
  const note=await JournalEntryPage.create({name:'Locked motion',type:'fvtt-journalinator.note',
    system:{body:'Keep body',authorId:alice.id}}, {parent:containers.shared});
  page.system.cards[note.id]={x:100,y:100,boardId:'a',autoSizeOrigin:{x:150,y:100}};
  page.system.pins.p={x:400,y:400,noteId:'',boardId:'a'};
  const motions=[{kind:'cards',id:note.id,x:120,y:100,
    expected:{x:100,y:100,boardId:'a',origin:{x:150,y:100}}},
    {kind:'pins',id:'p',x:420,y:400,expected:{x:400,y:400,boardId:'a'}}];
  const held=edit.grantLease({noteId:note.id,userId:bob.id,clientSessionId:'motion-test'});
  const before=structuredClone(page.system);
  try {assert.equal(await handleLayoutMotion(containers.shared,{motions},alice.id),false);}
  finally {edit.releaseLease(held.lease);await note.delete();}
  assert.deepEqual(page.system,before);
});
test('relay applies a player mixed motion and a failed write preserves an unrelated board',async()=>{
  const {handleMessage}=await import('../scripts/socket/router.mjs');
  page.system.subBoards={a:{...rect,createdBy:gm.id},b:{...rect,x:1200,createdBy:gm.id},
    unrelated:{...rect,x:3000,createdBy:gm.id}};
  const note=await JournalEntryPage.create({name:'Relay motion',type:'fvtt-journalinator.note',
    system:{body:'Keep body',authorId:alice.id}}, {parent:containers.shared});
  page.system.cards[note.id]={x:900,y:200,boardId:'a',autoSizeOrigin:{x:950,y:200}};
  page.system.pins.p={x:1100,y:400,noteId:'',boardId:'a'};
  const message={type:'layoutMotion',motions:[
    {kind:'cards',id:note.id,x:1200,y:200,
      expected:{x:900,y:200,boardId:'a',origin:{x:950,y:200}}},
    {kind:'pins',id:'p',x:1400,y:400,expected:{x:1100,y:400,boardId:'a'}}]};
  const previous=game.user;game.user=gm;
  try {
    const original=page.update;
    page.update=async function(){
      await original.call(this,{'system.subBoards.unrelated.name':'Peer edit'});
      throw new Error('simulated layout failure');
    };
    try {await assert.rejects(handleMessage(message,alice.id),/simulated layout failure/);}
    finally {page.update=original;}
    assert.equal(page.system.subBoards.unrelated.name,'Peer edit');
    assert.equal(page.system.cards[note.id].x,900);
    assert.equal(page.system.pins.p.x,1100);
    assert.equal(await handleMessage(message,alice.id),true);
    assert.equal(page.system.cards[note.id].boardId,'b');
    assert.equal(page.system.pins.p.boardId,'b');
    assert.equal(page.system.subBoards.unrelated.name,'Peer edit');
  } finally {game.user=previous;await note.delete();}
});
