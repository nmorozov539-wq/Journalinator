import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from './fake-foundry.mjs';
import { reconcileDirectPermissions } from '../scripts/store/direct-permissions.mjs';
import { handleDirectLayoutMotion, handleDirectVisualBoard, keyedBoardChanges } from '../scripts/socket/handlers/visual-boards.mjs';
import { planBoardAction } from '../scripts/visual-boards.mjs';
const gm=makeUser('BoardGM000000001',{isGM:true});
const alice=makeUser('BoardAlice00001');
const bob=makeUser('BoardBob0000001');
const env=installFoundry({user:gm,users:[gm,alice,bob]});
const containers=await makeContainers(env);
await game.settings.set("fvtt-journalinator", 'allowPlayersEditMainDesk', true);
assert.equal((await reconcileDirectPermissions()).ok,true);
game.user=alice;
const page=containers.shared.pages.get(containers.ids.layoutPage);
const rect={x:0,y:0,width:1200,height:900,name:'Characters'};
const board=(action,user=alice.id)=>handleDirectVisualBoard(containers.shared,{type:'visualBoard',...action},user);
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
  const systemWrites=calls.filter(changes=>Object.keys(changes).some(key=>key.startsWith('system.')));
  assert.equal(systemWrites.length,2);
  for(const changes of calls) for(const key of Object.keys(changes)) {
    assert.ok(/^system\.subBoards\.a\.[^.]+$/.test(key)
      || key.startsWith('flags.fvtt-journalinator.boardGeometryReservations.'),key);
  }
});
test('member move is one keyed write; attached and unrelated records stay put',async()=>{
  await board({action:'create',id:'a',board:rect});
  page.system.cards.n={x:100,y:100,boardId:'a',autoSizeOrigin:{x:200,y:100}};
  page.system.cards.other={x:300,y:300};
  page.system.pins.p={x:400,y:400,noteId:'',boardId:'a'};
  page.system.pins.attached={x:.5,y:.5,noteId:'n'};
  page.system.labels.l={x:500,y:500,boardId:'a'};
  let writes=0,systemWrites=0,original=page.update;
  page.update=async function(changes){
    writes++;
    if(Object.keys(changes).some(key=>key.startsWith('system.'))) systemWrites++;
    return original.call(this,changes);
  };
  try {assert.equal(await board({action:'move',id:'a',dx:20,dy:30}),true);}
  finally {page.update=original;}
  assert.equal(writes,2);
  assert.equal(systemWrites,1);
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
    if(!Object.hasOwn(changes,'system.subBoards.a.x')) return original.call(this,changes);
    writes++;
    await original.call(this,{'system.subBoards.b.name':'Concurrent'});
    const value=changes['system.subBoards.a.x'];
    await original.call(this,{'system.subBoards.a.x':value});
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

test('direct dispatch accepts noncreator board management',async()=>{
  const socket=await import('../scripts/socket.mjs');
  page.system.subBoards.default={...rect,createdBy:gm.id};
  const previous=game.user;game.user=bob;
  try {
    assert.equal(await socket.requestWrite({type:'visualBoard',action:'rename',id:'default',name:'Direct'}),true);
    assert.equal(await socket.requestWrite({type:'visualBoard',action:'move',id:'default',dx:20,dy:0}),true);
    assert.equal(await socket.requestWrite({type:'visualBoard',action:'delete',id:'default'}),true);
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
  try {assert.equal(await handleDirectLayoutMotion(containers.shared,{motions},alice.id),true);}
  finally {gm.active=true;page.update=original;await note.delete();}
  const systemCalls=calls.filter(changes=>Object.keys(changes).some(key=>key.startsWith('system.')));
  assert.equal(systemCalls.length,1);
  for(const changes of calls) for(const key of Object.keys(changes)) {
    assert.ok(key.startsWith('system.cards.')||key.startsWith('system.pins.')
      ||key.startsWith('flags.fvtt-journalinator.boardGeometryReservations.'),key);
  }
  assert.equal(page.system.cards[note.id].boardId,'b');
  assert.equal(page.system.pins.p.boardId,'b');
  assert.deepEqual(page.system.cards[note.id].autoSizeOrigin,{x:1250,y:200});
  const contentKeys=Object.keys(systemCalls[0]).filter(key=>key.startsWith('system.'));
  assert.ok(contentKeys.length>0);
  assert.ok(contentKeys.every(key=>key.startsWith('system.cards.')||key.startsWith('system.pins.')));
  assert.equal(await handleDirectLayoutMotion(containers.shared,{motions},alice.id),false);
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
  try {assert.equal(await handleDirectLayoutMotion(containers.shared,{motions},alice.id),false);}
  finally {edit.releaseLease(held.lease);await note.delete();}
  assert.deepEqual(page.system,before);
});
test('direct dispatch applies a player mixed motion and a failed write preserves an unrelated board',async()=>{
  const socket=await import('../scripts/socket.mjs');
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
  const previous=game.user;game.user=alice;
  try {
    const original=page.update;
    page.update=async function(){
      await original.call(this,{'system.subBoards.unrelated.name':'Peer edit'});
      throw new Error('simulated layout failure');
    };
    try {await assert.rejects(socket.requestEditReply(message),/simulated layout failure/);}
    finally {page.update=original;}
    assert.equal(page.system.subBoards.unrelated.name,'Peer edit');
    assert.equal(page.system.cards[note.id].x,900);
    assert.equal(page.system.pins.p.x,1100);
    const applied=await socket.requestEditReply(message);
    assert.equal(applied.type,'writeApplied');
    assert.equal(page.system.cards[note.id].boardId,'b');
    assert.equal(page.system.pins.p.boardId,'b');
    assert.equal(page.system.subBoards.unrelated.name,'Peer edit');
  } finally {game.user=previous;await note.delete();}
});

const history = await import('../scripts/direct-history.mjs');
const socket = await import('../scripts/socket.mjs');
let historyNotices = [];
const resetBoardHistory = () => {
  history.clearDirectHistory({ userId: alice.id, shared: containers.shared });
  historyNotices = [];
};
const boardState = () => history.directHistoryState({ userId: alice.id, shared: containers.shared });
const undoBoard = () => history.replayDirectHistory('undo', {
  userId: alice.id, shared: containers.shared, notify: message => historyNotices.push(message)
});
const redoBoard = () => history.replayDirectHistory('redo', {
  userId: alice.id, shared: containers.shared, notify: message => historyNotices.push(message)
});
const dispatchBoard = action => socket.requestWrite({ type: 'visualBoard', ...action });

test('direct board actions record and replay one narrow step each through production dispatch', async () => {
  game.user = alice;
  const member = 'BoardMemberCard01';
  for (const [action, setup, changed, undone] of [
    [{ action: 'create', id: 'a', board: rect },
      () => { page.system.subBoards = {}; },
      () => assert.deepEqual(
        [page.system.subBoards.a.name, page.system.subBoards.a.createdBy,
          page.system.subBoards.a.width, page.system.subBoards.a.height],
        ['Characters', alice.id, 1200, 900]),
      () => assert.equal(page.system.subBoards.a, undefined)],
    [{ action: 'rename', id: 'a', name: 'Quests' },
      () => { page.system.subBoards = { a: { ...rect, createdBy: alice.id, custom: 'keep' } }; },
      () => assert.equal(page.system.subBoards.a.name, 'Quests'),
      () => assert.deepEqual(
        [page.system.subBoards.a.name, page.system.subBoards.a.custom],
        ['Characters', 'keep'])],
    [{ action: 'resize', id: 'a', x: 10, y: 20, width: 1000, height: 800 },
      () => { page.system.subBoards = { a: { ...rect, createdBy: alice.id } }; },
      () => assert.deepEqual(
        [page.system.subBoards.a.x, page.system.subBoards.a.width], [10, 1000]),
      () => assert.deepEqual(
        [page.system.subBoards.a.x, page.system.subBoards.a.width], [0, 1200])],
    [{ action: 'move', id: 'a', dx: 20, dy: 30 },
      () => {
        page.system.subBoards = { a: { ...rect, createdBy: alice.id } };
        page.system.cards[member] = { x: 100, y: 100, boardId: 'a',
          autoSizeOrigin: { x: 220, y: 100 }, rotation: 12, layer: 3 };
        page.system.pins.p = { x: 400, y: 400, noteId: '', boardId: 'a' };
        page.system.labels.l = { x: 500, y: 500, noteId: '', boardId: 'a' };
      },
      () => {
        assert.deepEqual([page.system.subBoards.a.x, page.system.subBoards.a.y], [20, 30]);
        assert.deepEqual([page.system.cards[member].x, page.system.cards[member].y], [120, 130]);
        assert.deepEqual(page.system.cards[member].autoSizeOrigin, { x: 240, y: 130 });
        assert.deepEqual([page.system.pins.p.x, page.system.pins.p.y], [420, 430]);
        assert.deepEqual([page.system.labels.l.x, page.system.labels.l.y], [520, 530]);
        assert.equal(page.system.cards[member].rotation, 12, 'unrelated card fields stay out of captures');
      },
      () => {
        assert.deepEqual([page.system.subBoards.a.x, page.system.subBoards.a.y], [0, 0]);
        assert.deepEqual([page.system.cards[member].x, page.system.cards[member].y], [100, 100]);
        assert.deepEqual(page.system.cards[member].autoSizeOrigin, { x: 220, y: 100 });
        assert.deepEqual([page.system.pins.p.x, page.system.pins.p.y], [400, 400]);
        assert.deepEqual([page.system.labels.l.x, page.system.labels.l.y], [500, 500]);
        assert.equal(page.system.cards[member].rotation, 12);
        assert.equal(page.system.cards[member].layer, 3);
      }],
    [{ action: 'delete', id: 'a' },
      () => { page.system.subBoards = { a: { ...rect, createdBy: alice.id } }; },
      () => assert.equal(page.system.subBoards.a, undefined),
      () => assert.deepEqual(page.system.subBoards.a, { ...rect, createdBy: alice.id })]
  ]) {
    page.system.cards = {}; page.system.pins = {}; page.system.labels = {};
    setup(); resetBoardHistory();
    assert.equal(await dispatchBoard(action), true, action.action);
    assert.equal(boardState().canUndo, true, action.action);
    changed();
    assert.equal(await undoBoard(), true, `${action.action} undo`);
    undone();
    assert.equal(boardState().canUndo, false, "one action is one history step");
    assert.equal(boardState().canRedo, true);
    assert.equal(await redoBoard(), true, `${action.action} redo`);
    changed();
    assert.equal(await undoBoard(), true);
    undone();
  }
});

test('board motion translates members once and refuses to strand a new member on undo', async () => {
  game.user = alice;
  page.system.subBoards = { a: { ...rect, createdBy: alice.id } };
  page.system.cards = { n: { x: 0, y: 100, boardId: 'a',
    autoSizeOrigin: { x: 30, y: 100 }, rotation: 7,
    sizing: { mode: 'manual', width: 240, minHeight: 140 } } };
  page.system.pins = { p: { x: 35, y: 120, noteId: '', boardId: 'a' } };
  page.system.labels = { l: { x: 40, y: 130, noteId: '', boardId: 'a' } };
  resetBoardHistory();
  assert.equal(await dispatchBoard({ action: 'move', id: 'a', dx: 1000, dy: 0 }), true);
  assert.deepEqual(
    [page.system.subBoards.a.x, page.system.cards.n.x,
      page.system.cards.n.autoSizeOrigin.x, page.system.pins.p.x, page.system.labels.l.x],
    [1000, 1000, 1030, 1035, 1040]);
  // A peer adds a member on the moved board; undo must not pull it along or strand it.
  page.system.cards.newcomer = { x: 1500, y: 450, boardId: 'a',
    autoSizeOrigin: { x: 1500, y: 450 } };
  historyNotices = [];
  assert.equal(await undoBoard(), false);
  assert.equal(page.system.subBoards.a.x, 1000, 'refused step leaves board untouched');
  assert.equal(page.system.cards.n.x, 1000);
  assert.equal(page.system.cards.newcomer.x, 1500, 'new member is never pulled along');
  assert.equal(boardState().canUndo, true, 'refused step stays available');
  assert.ok(historyNotices.some(message => /Undo\/Redo skipped/.test(message)));
  delete page.system.cards.newcomer;
  assert.equal(await undoBoard(), true);
  assert.deepEqual(
    [page.system.subBoards.a.x, page.system.cards.n.x,
      page.system.cards.n.autoSizeOrigin.x, page.system.pins.p.x, page.system.labels.l.x],
    [0, 0, 30, 35, 40]);
  assert.equal(page.system.cards.n.rotation, 7);
  assert.equal(await redoBoard(), true);
  assert.equal(page.system.cards.n.x, 1000, 'redo translates exactly once');
});

test('failed, canceled, locked, overlapping and occupied board writes create no or no consumed history', async () => {
  game.user = alice;
  page.system.subBoards = {
    a: { ...rect, createdBy: alice.id },
    b: { ...rect, x: 1400, createdBy: alice.id }
  };
  page.system.cards = { n: { x: 100, y: 100, boardId: 'a',
    autoSizeOrigin: { x: 220, y: 100 } } };
  page.system.pins = {}; page.system.labels = {};
  resetBoardHistory();
  assert.equal(await dispatchBoard({ action: 'create', id: 'overlap', board: { ...rect, x: 100 } }), false);
  assert.equal(await dispatchBoard({ action: 'move', id: 'a', dx: 900, dy: 0 }), false);
  assert.equal(await dispatchBoard({ action: 'delete', id: 'a' }), false);
  assert.equal(boardState().canUndo, false, 'rejected board commands record nothing');

  const originalUpdate = page.update;
  page.update = async () => null;
  try {
    assert.equal(await dispatchBoard({ action: 'rename', id: 'a', name: 'Canceled' }), false);
  } finally { page.update = originalUpdate; }
  assert.equal(page.system.subBoards.a.name, 'Characters');
  assert.equal(boardState().canUndo, false, 'a canceled update records nothing');

  const expectedMove = {
    board: { ...page.system.subBoards.a },
    members: { cards: ['n'], pins: [], labels: [] },
    positions: { cards: { n: { x: 100, y: 100, boardId: 'a', origin: { x: 220, y: 100 } } },
      pins: {}, labels: {} }
  };
  assert.equal(await dispatchBoard({
    action: 'move', id: 'a', dx: 20, dy: 30,
    expected: { ...expectedMove, positions: {
      ...expectedMove.positions,
      cards: { n: { x: 100, y: 100, boardId: 'b', origin: { x: 220, y: 100 } } }
    } }
  }), false, 'stale member ownership rejects the board action');
  assert.equal(await dispatchBoard({
    action: 'move', id: 'a', dx: 20, dy: 30,
    expected: { ...expectedMove, board: { ...expectedMove.board, createdBy: bob.id } }
  }), false, 'stale board ownership rejects the board action');
  assert.equal(boardState().canUndo, false);
  assert.equal(page.system.subBoards.a.x, 0);

  assert.equal(await dispatchBoard({ action: 'move', id: 'a', dx: 20, dy: 30 }), true);
  assert.equal(boardState().canUndo, true);
  const edit = await import('../scripts/edit-session.mjs');
  const held = edit.grantLease({ noteId: 'n', userId: bob.id, clientSessionId: 'board-history-lock' });
  assert.ok(held.lease);
  try {
    historyNotices = [];
    assert.equal(await undoBoard(), false, 'a leased member blocks board history replay');
    assert.equal(page.system.subBoards.a.x, 20);
    assert.equal(page.system.cards.n.x, 120);
    assert.equal(boardState().canUndo, true);
    assert.equal(historyNotices.some(message => /editing/i.test(message)), true);
  } finally { edit.releaseLease(held.lease); }
  assert.equal(await undoBoard(), true);
  assert.equal(page.system.subBoards.a.x, 0);
});

test('board history refuses occupied delete, stale geometry and returns to safe undo', async () => {
  game.user = alice;
  page.system.subBoards = {
    a: { ...rect, createdBy: alice.id },
    b: { ...rect, x: 1400, createdBy: alice.id }
  };
  page.system.cards = {}; page.system.pins = {}; page.system.labels = {};
  resetBoardHistory();
  assert.equal(await dispatchBoard({ action: 'create', id: 'c', board: { ...rect, x: 3000 } }), true);
  assert.equal(await dispatchBoard({ action: 'delete', id: 'c' }), true);
  assert.equal(await undoBoard(), true, 'restore the deleted board');
  assert.ok(page.system.subBoards.c);
  page.system.cards.occupant = { x: 3200, y: 100, boardId: 'c',
    autoSizeOrigin: { x: 3200, y: 100 } };
  historyNotices = [];
  assert.equal(await redoBoard(), false, 'redo delete must not delete an occupied board');
  assert.ok(page.system.subBoards.c);
  assert.ok(page.system.cards.occupant);
  assert.equal(boardState().canRedo, true, 'refused redo stays available');
  delete page.system.cards.occupant;
  assert.equal(await redoBoard(), true);
  assert.equal(page.system.subBoards.c, undefined);
  assert.equal(await undoBoard(), true);

  assert.equal(await dispatchBoard({ action: 'resize', id: 'a', x: 0, y: 0, width: 800, height: 800 }), true);
  assert.equal(await undoBoard(), true);
  page.system.cards.n = { x: 800, y: 100, boardId: 'a',
    autoSizeOrigin: { x: 900, y: 100 } };
  historyNotices = [];
  assert.equal(await redoBoard(), false, 'redo shrink must not strand a new member');
  assert.equal(page.system.subBoards.a.width, 1200);
  assert.equal(page.system.cards.n.autoSizeOrigin.x, 900);
  delete page.system.cards.n;
  assert.equal(await redoBoard(), true);
  assert.equal(page.system.subBoards.a.width, 800);

  page.system.subBoards = {
    a: { ...rect, createdBy: alice.id },
    b: { ...rect, x: 3000, createdBy: alice.id }
  };
  page.system.cards = { n: { x: 100, y: 100, boardId: 'a',
    autoSizeOrigin: { x: 220, y: 100 } } };
  page.system.pins = {}; page.system.labels = {};
  resetBoardHistory();
  assert.equal(await dispatchBoard({ action: 'move', id: 'a', dx: 20, dy: 0 }), true);
  page.system.subBoards.b = { ...rect, x: 600, createdBy: alice.id };
  historyNotices = [];
  assert.equal(await undoBoard(), false, 'undo move must not overlap another board');
  assert.equal(page.system.subBoards.a.x, 20);
  assert.equal(boardState().canUndo, true);
  page.system.subBoards.b = { ...rect, x: 3000, createdBy: alice.id };
  assert.equal(await undoBoard(), true);
  assert.equal(page.system.subBoards.a.x, 0);
});

test('small board move undo refuses new members inside overlapping corks and retries after removal', async () => {
  game.user = alice;
  page.system.subBoards = { a: { ...rect, createdBy: alice.id } };
  page.system.cards = { n: { x: 100, y: 100, boardId: 'a',
    autoSizeOrigin: { x: 220, y: 100 }, rotation: 17 } };
  page.system.pins = { p: { x: 400, y: 400, noteId: '', boardId: 'a' } };
  page.system.labels = { l: { x: 500, y: 500, noteId: '', boardId: 'a', text: 'Keep' } };
  resetBoardHistory();
  assert.equal(await dispatchBoard({ action: 'move', id: 'a', dx: 40, dy: 30 }), true);
  for (const [kind, id, item] of [
    ['cards', 'newCard', { x: 300, y: 300, boardId: 'a',
      autoSizeOrigin: { x: 300, y: 300 } }],
    ['pins', 'newPin', { x: 300, y: 300, noteId: '', boardId: 'a' }],
    ['labels', 'newLabel', { x: 300, y: 300, noteId: '', boardId: 'a', text: 'New' }]
  ]) {
    page.system[kind][id] = structuredClone(item);
    historyNotices = [];
    assert.equal(await undoBoard(), false, `${kind} added after the move refuses undo`);
    assert.equal(page.system.subBoards.a.x, 40);
    assert.equal(page.system.subBoards.a.y, 30);
    assert.equal(page.system.cards.n.x, 140);
    assert.equal(page.system.cards.n.rotation, 17);
    assert.equal(page.system.labels.l.text, 'Keep');
    assert.equal(page.system.subBoards.a.name, 'Characters');
    assert.ok(historyNotices.some(message => /Undo\/Redo skipped/.test(message)));
    assert.equal(boardState().canUndo, true);
    delete page.system[kind][id];
  }
  assert.equal(await undoBoard(), true, 'removing the new member again allows safe retry');
  assert.equal(page.system.subBoards.a.x, 0);
  assert.equal(page.system.subBoards.a.y, 0);
  assert.deepEqual([page.system.cards.n.x, page.system.cards.n.y], [100, 100]);
  assert.deepEqual(page.system.cards.n.autoSizeOrigin, { x: 220, y: 100 });
  assert.deepEqual([page.system.pins.p.x, page.system.pins.p.y], [400, 400]);
  assert.deepEqual([page.system.labels.l.x, page.system.labels.l.y], [500, 500]);
  assert.equal(page.system.cards.n.rotation, 17);
  assert.equal(page.system.labels.l.text, 'Keep');
  assert.equal(page.system.subBoards.a.name, 'Characters');
});

test('board move undo refuses a recorded member reassigned to another board', async () => {
  game.user = alice;
  page.system.subBoards = {
    a: { ...rect, createdBy: alice.id },
    b: { ...rect, x: 3000, createdBy: alice.id }
  };
  page.system.cards = { n: { x: 100, y: 100, boardId: 'a',
    autoSizeOrigin: { x: 220, y: 100 } } };
  page.system.pins = {}; page.system.labels = {};
  resetBoardHistory();
  assert.equal(await dispatchBoard({ action: 'move', id: 'a', dx: 40, dy: 30 }), true);
  page.system.cards.n.boardId = 'b';
  historyNotices = [];
  assert.equal(await undoBoard(), false, 'reassigned recorded member blocks board undo');
  assert.equal(page.system.subBoards.a.x, 40);
  assert.equal(page.system.cards.n.x, 140);
  assert.equal(page.system.cards.n.boardId, 'b');
  assert.equal(boardState().canUndo, true);
  page.system.cards.n.boardId = 'a';
  assert.equal(await undoBoard(), true);
  assert.equal(page.system.subBoards.a.x, 0);
  assert.deepEqual([page.system.cards.n.x, page.system.cards.n.y], [100, 100]);
});

test('resize-from-edge history moves the board origin while member positions stay fixed', async () => {
  game.user = alice;
  page.system.subBoards = { a: { ...rect, createdBy: alice.id } };
  page.system.cards = { n: { x: 480, y: 300, boardId: 'a',
    autoSizeOrigin: { x: 600, y: 300 }, rotation: 9 } };
  page.system.pins = { p: { x: 600, y: 400, noteId: '', boardId: 'a' } };
  page.system.labels = {};
  resetBoardHistory();
  assert.equal(await dispatchBoard({
    action: 'resize', id: 'a', x: 200, y: 0, width: 1000, height: 900
  }), true);
  assert.deepEqual(
    [page.system.subBoards.a.x, page.system.subBoards.a.width,
      page.system.cards.n.x, page.system.cards.n.autoSizeOrigin.x, page.system.pins.p.x],
    [200, 1000, 480, 600, 600]);
  assert.equal(await undoBoard(), true);
  assert.deepEqual(
    [page.system.subBoards.a.x, page.system.subBoards.a.width,
      page.system.cards.n.x, page.system.cards.n.autoSizeOrigin.x, page.system.pins.p.x],
    [0, 1200, 480, 600, 600]);
  assert.equal(page.system.cards.n.rotation, 9);
  assert.equal(await redoBoard(), true);
  assert.deepEqual(
    [page.system.subBoards.a.x, page.system.subBoards.a.width,
      page.system.cards.n.x, page.system.cards.n.autoSizeOrigin.x, page.system.pins.p.x],
    [200, 1000, 480, 600, 600]);
  assert.equal(await undoBoard(), true);
});

test('board delete no-op retry verifies fresh state, refuses attached members and avoids duplicate writes', async () => {
  game.user = alice;
  page.system.subBoards = { a: { ...rect, createdBy: alice.id } };
  page.system.cards = {}; page.system.pins = {}; page.system.labels = {};
  resetBoardHistory();
  assert.equal(await dispatchBoard({
    action: 'create', id: 'c', board: { ...rect, x: 3000, name: 'C' }
  }), true);
  assert.equal(await dispatchBoard({ action: 'delete', id: 'c' }), true);
  assert.equal(await undoBoard(), true);
  assert.ok(page.system.subBoards.c);

  const originalDatabase = JournalEntryPage.database;
  const layoutPage = page;
  const snapshot = () => ({
    id: layoutPage.id, _id: layoutPage._id, name: layoutPage.name, type: layoutPage.type,
    parent: layoutPage.parent,
    ownership: structuredClone(layoutPage.ownership), flags: structuredClone(layoutPage.flags),
    system: structuredClone(layoutPage.system),
    async update() { throw new Error('detached snapshot must not be updated'); }
  });
  let reads = 0;
  let failReadAt = 3;
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      reads += 1;
      if (reads === failReadAt) throw new Error('fresh read failed after board delete');
      const live = containers.shared.pages.get(query?._id);
      return live ? [snapshot()] : [];
    }
  };
  const originalLayoutUpdate = page.update;
  const writes = [];
  page.update = async function (changes) {
    writes.push(Object.keys(changes));
    return originalLayoutUpdate.call(this, changes);
  };
  try {
    historyNotices = [];
    assert.equal(await redoBoard(), false, 'fresh verification failure retains the step');
    assert.equal(page.system.subBoards.c, undefined, 'the live board deletion landed');
    assert.equal(boardState().canRedo, true);
    assert.equal(writes.filter(keys => keys.some(key => key.startsWith('system.'))).length, 1,
      'one keyed geometry update; other writes only manage the reservation flag');
    assert.equal(historyNotices.some(message => /Undo\/Redo failed/.test(message)), true);

    // Missing board no-op still fails closed while a record points at the absent board.
    failReadAt = -1;
    await originalLayoutUpdate.call(page, {
      'system.cards.orphan': { x: 3200, y: 300, boardId: 'c',
        autoSizeOrigin: { x: 3200, y: 300 } }
    });
    historyNotices = [];
    assert.equal(await redoBoard(), false);
    assert.equal(boardState().canRedo, true);
    assert.ok(page.system.cards.orphan);
    assert.ok(historyNotices.some(message => /Undo\/Redo skipped/.test(message)));
    await originalLayoutUpdate.call(page, { 'system.cards.-=orphan': null });

    writes.length = 0;
    assert.equal(await redoBoard(), true, 'retry converges on the already-desired missing board');
    assert.equal(writes.length, 0, 'no-op convergence performs no duplicate board write');
    assert.equal(boardState().canRedo, false);
    assert.equal(boardState().canUndo, true);

    assert.equal(await undoBoard(), true, 'restore board before canceled-write check');
    assert.ok(page.system.subBoards.c);
    const originalRestoreUpdate = page.update;
    page.update = async () => null;
    try {
      historyNotices = [];
      assert.equal(await redoBoard(), false, 'a canceled board write consumes no history');
      assert.equal(boardState().canRedo, true);
      assert.ok(page.system.subBoards.c, 'canceled write leaves the board present');
      assert.ok(historyNotices.some(message => /Undo\/Redo failed/.test(message)));
    } finally { page.update = originalRestoreUpdate; }
    assert.equal(await redoBoard(), true);
    assert.equal(page.system.subBoards.c, undefined);
  } finally {
    page.update = originalLayoutUpdate;
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
  }
});
