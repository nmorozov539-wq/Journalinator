import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import showdown from 'showdown';

const dom=new JSDOM('<!doctype html><body></body>',{pretendToBeVisual:true,url:'http://localhost/'});
for(const key of ['document','window','Node','HTMLElement','Event','KeyboardEvent','MouseEvent',
  'InputEvent','Range','NodeFilter','getSelection']) if(dom.window[key]) globalThis[key]=dom.window[key];
globalThis.addEventListener=dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener=dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage=dom.window.sessionStorage;
globalThis.showdown=showdown;
const {installFoundry,makeContainers,makeUser,JournalEntryPage}=await import('./fake-foundry.mjs');
const {reconcileDirectPermissions}=await import('../scripts/store/direct-permissions.mjs');
const {MODULE_ID,WRITE_MODE_SETTING,WRITE_MODE_DIRECT}=await import('../scripts/store/write-mode.mjs');
const {BOARD_GEOMETRY_RESERVATIONS_KEY,BOARD_GEOMETRY_TTL_MS,BOARD_RESERVATION_MEMBERSHIP}=await import('../scripts/socket/direct-board-guard.mjs');
const gm=makeUser('MotionGestureGM01',{isGM:true});
const player=makeUser('MotionGestureP001');
const env=installFoundry({user:gm,users:[gm,player]});
foundry.applications={api:{ApplicationV2:class{constructor(){this.element=null;}render(){return this;}
  close(){return this;}},DialogV2:{confirm:async()=>true,prompt:async()=>null,wait:async()=>null}}};
foundry.utils.cleanHTML=html=>html;
const containers=await makeContainers(env);
await game.settings.set(MODULE_ID,WRITE_MODE_SETTING,WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok,true);
game.user=player;gm.active=false;
const {registerSocket}=await import('../scripts/socket.mjs');
const {notesStore}=await import('../scripts/store/notes-store.mjs');
const {default:JournalApp}=await import('../scripts/app/journal-app.mjs');
registerSocket();
const page=containers.shared.pages.get(containers.ids.layoutPage);
const note=await JournalEntryPage.create({name:'Moved',type:'fvtt-journalinator.note',
  system:{body:'# Moved',authorId:player.id,links:[]}}, {parent:containers.shared});
const board=(x,name)=>({x,y:0,width:1200,height:900,name,createdBy:gm.id});
await page.update({'system.subBoards':{a:board(0,'A'),b:board(1200,'B')},
  'system.cards':{[note.id]:{x:850,y:200,boardId:'a',rotation:0,
    sizing:{mode:'manual',width:200,minHeight:120},autoSizeOrigin:{x:950,y:200},
    anchors:{main:{kind:'main',x:.5,y:0,createdBy:player.id}}}},
  'system.pins':{free:{x:1000,y:400,noteId:'',boardId:'a',isDefault:false}},
  'system.pinLinks':{keep:{source:`n:${note.id}:main`,target:'p:free',pins:[]}}});
const event=(target,type,x,y,options={})=>target.dispatchEvent(new MouseEvent(type,
  {bubbles:true,cancelable:true,button:0,clientX:x,clientY:y,...options}));
const tick=()=>new Promise(resolve=>setTimeout(resolve,30));
const waitFor=async check=>{for(let i=0;i<30;i++){if(check())return true;await tick();}return check();};
const reset=async()=>page.update({['system.cards.'+note.id+'.x']:850,
  ['system.cards.'+note.id+'.y']:200,
  ['system.cards.'+note.id+'.boardId']:'a',
  ['system.cards.'+note.id+'.autoSizeOrigin']:{x:950,y:200},
  'system.pins.free.x':1000,'system.pins.free.y':400,'system.pins.free.boardId':'a'});
async function mountApp(){
  const app=new JournalApp(),host=document.createElement('div');document.body.append(host);
  app.element=host;app._onFirstRender();
  app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);app._onRender();
  const canvas=app._sharedCanvas();canvas.setView({x:0,y:0,k:1});
  return {app,host,canvas};
}
const claimPrefix=`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
const claimKeyRe=new RegExp(`^flags\\.${MODULE_ID}\\.${BOARD_GEOMETRY_RESERVATIONS_KEY}\\.(?:-=)?[A-Za-z0-9_-]{1,64}$`);
function assertGestureWrites(updates,{systemPattern,members}){
  const systemUpdates=updates.filter(changes=>Object.keys(changes).some(key=>key.startsWith('system.')));
  assert.equal(systemUpdates.length,1,'exactly one system mutation on release');
  const mutation=systemUpdates[0];
  const mutationSystemKeys=Object.keys(mutation).filter(key=>key.startsWith('system.'));
  assert.ok(mutationSystemKeys.length>0);
  assert.ok(mutationSystemKeys.every(key=>systemPattern.test(key)),
    `unexpected member path: ${mutationSystemKeys.join(', ')}`);
  const published=new Map();
  const released=new Set();
  const releaseKeysInMutation=[];
  for(const changes of updates){
    const keys=Object.keys(changes);
    for(const key of keys){
      if(key.startsWith('system.')) continue;
      assert.match(key,claimKeyRe,`only scoped claim metadata: ${key}`);
      const tail=key.slice(claimPrefix.length);
      if(tail.startsWith('-=')){
        const claimKey=tail.slice(2);
        assert.equal(changes[key],null);
        assert.ok(published.has(claimKey),'release follows its own publish');
        assert.equal(released.has(claimKey),false,'own claim released exactly once');
        released.add(claimKey);
        if(changes===mutation) releaseKeysInMutation.push(claimKey);
      }else{
        assert.equal(published.has(tail),false,'one publish per claim key');
        assert.deepEqual(keys,[key],'claim publish touches only its own metadata path');
        const record=changes[key];
        assert.deepEqual(Object.keys(record).sort(),['at','by','expires','kind','members'].sort());
        assert.equal(record.kind,BOARD_RESERVATION_MEMBERSHIP);
        assert.equal(record.by,player.id);
        assert.ok(Number.isFinite(record.at)&&Number.isFinite(record.expires));
        assert.ok(record.expires>record.at);
        assert.ok(record.expires-record.at<=BOARD_GEOMETRY_TTL_MS);
        assert.deepEqual(record.members,members);
        published.set(tail,record);
      }
    }
  }
  assert.equal(published.size,1,'one bounded member claim for the gesture');
  assert.deepEqual([...released],[...published.keys()],'the own claim is released');
  assert.deepEqual(releaseKeysInMutation,[...published.keys()],
    'the member mutation and own claim release share one narrow layout update');
  assert.deepEqual(Object.keys(page.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY]??{}),[],
    'no reservation metadata remains after release');
  const mutationKeys=Object.keys(mutation);
  assert.deepEqual(mutationKeys.filter(key=>!key.startsWith('system.')),
    [...releaseKeysInMutation].map(key=>`${claimPrefix}-=${key}`),
    'the release update adds no other keys');
}

test('JournalApp gesture uses confirmed direct layoutMotion for a GM-offline mixed cross-board drop',async()=>{
  const app=new JournalApp(),host=document.createElement('div');document.body.append(host);
  app.element=host;app._onFirstRender();
  app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);app._onRender();
  const canvas=app._sharedCanvas();canvas.setView({x:0,y:0,k:1});
  const card=canvas.cardEls.get(note.id);
  assert.ok(card);
  canvas.selection.setSelection([note.id],note.id,[],['p:free']);
  const updates=[],original=page.update;
  page.update=async function(changes){updates.push(changes);return original.call(this,changes);};
  try {
    event(card,'pointerdown',900,250);
    event(canvas.root,'pointermove',1000,250);
    assert.equal(updates.length,0,'drag preview writes nothing');
    event(canvas.root,'pointerup',1250,250);
    assert.equal(await waitFor(()=>page.system.cards[note.id].boardId==='b'),true);
    assertGestureWrites(updates,{
      systemPattern:/^system\.(cards|pins)\./,
      members:[{kind:'cards',id:note.id},{kind:'pins',id:'free'}]
    });
    assert.deepEqual([page.system.cards[note.id].x,page.system.pins.free.x],[1200,1350]);
    assert.deepEqual(page.system.cards[note.id].autoSizeOrigin,{x:1300,y:200});
    assert.equal(page.system.pins.free.boardId,'b');
    assert.equal(page.system.pinLinks.keep.target,'p:free');
    canvas.update(notesStore.getAllNotes(),notesStore.getLayout());
    assert.equal(Number.parseFloat(canvas.cardEls.get(note.id).style.left),1200);
    assert.equal(Number.parseFloat(canvas.pinLayer.querySelector('[data-pin-ref="p:free"]').style.left),1350);
  } finally {page.update=original;canvas.disconnectGeometry();host.remove();}
});
test('JournalApp card-led mixed drop uses one final world delta after zoom',async()=>{
  await reset();const {host,canvas}=await mountApp();canvas.setView({x:0,y:0,k:.5});
  const updates=[],original=page.update;
  page.update=async function(changes){updates.push(changes);return original.call(this,changes);};
  try {
    canvas.selection.setSelection([note.id],note.id,[],['p:free']);
    const card=canvas.cardEls.get(note.id);
    event(card,'pointerdown',450,125);
    event(canvas.root,'pointermove',500,125);
    assert.equal(updates.length,0,'zoom preview writes nothing');
    event(canvas.root,'pointerup',625,125);
    assert.equal(await waitFor(()=>page.system.cards[note.id].boardId==='b'),true);
    assertGestureWrites(updates,{
      systemPattern:/^system\.(cards|pins)\./,
      members:[{kind:'cards',id:note.id},{kind:'pins',id:'free'}]
    });
    assert.deepEqual([page.system.cards[note.id].x,page.system.pins.free.x],[1200,1350]);
  } finally {page.update=original;canvas.disconnectGeometry();host.remove();}
});
test('JournalApp pin-led group uses the final release delta, and a bad drop writes nothing',async()=>{
  await reset();const {host,canvas}=await mountApp();
  const updates=[],original=page.update;
  page.update=async function(changes){updates.push(changes);return original.call(this,changes);};
  try {
    canvas.setSelectionMode({mode:'pins',excludeMainPins:false});
    const main=canvas.pinLayer.querySelector(`[data-pin-ref="n:${note.id}:main"]`);
    const free=canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    assert.ok(main&&free);
    event(main,'pointerdown',950,200);event(main,'pointerup',950,200);
    event(free,'pointerdown',1000,400,{ctrlKey:true});event(free,'pointerup',1000,400,{ctrlKey:true});
    assert.equal(canvas.getSelectedPinRefs().length,2);
    event(main,'pointerdown',950,200);
    event(canvas.root,'pointermove',1050,200);
    assert.equal(updates.length,0,'pin-led preview writes nothing');
    event(canvas.root,'pointerup',1300,200);
    assert.equal(await waitFor(()=>page.system.cards[note.id].boardId==='b'),true);
    assertGestureWrites(updates,{
      systemPattern:/^system\.(cards|pins)\./,
      members:[{kind:'cards',id:note.id},{kind:'pins',id:'free'}]
    });
    assert.deepEqual([page.system.cards[note.id].x,page.system.pins.free.x],[1200,1350]);
    assert.equal(page.system.pinLinks.keep.target,'p:free');
    canvas.update(notesStore.getAllNotes(),notesStore.getLayout());
    updates.length=0;
    const currentMain=canvas.pinLayer.querySelector(`[data-pin-ref="n:${note.id}:main"]`);
    event(currentMain,'pointerdown',1300,200);
    event(canvas.root,'pointermove',1350,200);
    event(canvas.root,'pointerup',2600,200);
    await tick();
    assert.equal(updates.length,0);
    assert.equal(page.system.cards[note.id].x,1200);
    assert.equal(page.system.pins.free.x,1350);
  } finally {page.update=original;canvas.disconnectGeometry();host.remove();}
});
test('JournalApp standalone loose pin drop uses layoutMotion, preserving its link',async()=>{
  await reset();const {host,canvas}=await mountApp();
  const updates=[],original=page.update;
  page.update=async function(changes){updates.push(changes);return original.call(this,changes);};
  try {
    const free=canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    assert.ok(free);
    event(free,'pointerdown',1000,400);event(free,'pointerup',1000,400);
    event(free,'pointerdown',1000,400);
    event(canvas.root,'pointermove',1100,400);
    assert.equal(updates.length,0,'loose pin preview writes nothing');
    event(canvas.root,'pointerup',1350,400);
    assert.equal(await waitFor(()=>page.system.pins.free.boardId==='b'),true);
    assert.equal(page.system.pins.free.x,1350);
    assertGestureWrites(updates,{
      systemPattern:/^system\.pins\.free\./,
      members:[{kind:'pins',id:'free'}]
    });
    assert.equal(page.system.pinLinks.keep.target,'p:free');
    canvas.update(notesStore.getAllNotes(),notesStore.getLayout());
    assert.equal(Number.parseFloat(canvas.pinLayer.querySelector('[data-pin-ref="p:free"]').style.left),1350);
  } finally {page.update=original;canvas.disconnectGeometry();host.remove();}
});
test('JournalApp standalone loose pin refuses a frame drop with zero writes',async()=>{
  await reset();const {host,canvas}=await mountApp();
  const updates=[],original=page.update;
  page.update=async function(changes){updates.push(changes);return original.call(this,changes);};
  try {
    const free=canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    event(free,'pointerdown',1000,400);event(free,'pointerup',1000,400);
    event(free,'pointerdown',1000,400);
    event(canvas.root,'pointermove',1100,400);
    event(canvas.root,'pointerup',1210,400);
    await tick();
    assert.equal(updates.length,0);
    assert.equal(page.system.pins.free.x,1000);
    assert.equal(page.system.pins.free.boardId,'a');
    assert.equal(page.system.pinLinks.keep.target,'p:free');
  } finally {page.update=original;canvas.disconnectGeometry();host.remove();}
});
test('JournalApp layoutMotion refreshes once across reservation publish and committed layout',async()=>{
  await reset();
  const {app,host,canvas}=await mountApp();
  app.rendered=true;
  const originalRaf=window.requestAnimationFrame;
  const originalCancel=window.cancelAnimationFrame;
  const pending=new Map();let nextFrame=1;
  window.requestAnimationFrame=callback=>{const id=nextFrame++;pending.set(id,callback);return id;};
  window.cancelAnimationFrame=id=>{pending.delete(id);};
  const flush=()=>{
    const callbacks=[...pending.values()];pending.clear();
    for(const callback of callbacks) callback();
  };
  const originalCanvasUpdate=canvas.update;
  let refreshes=0;
  canvas.update=function(...args){refreshes+=1;return originalCanvasUpdate.apply(this,args);};
  const originalPageUpdate=page.update;
  const metadataUpdates=[];
  page.update=async function(changes){
    const hasSystem=Object.keys(changes).some(key=>key.startsWith('system.'));
    const result=await originalPageUpdate.call(this,changes);
    if(!hasSystem){metadataUpdates.push(changes);flush();}
    return result;
  };
  try {
    assert.ok(canvas.cardEls.get(note.id));
    const card=canvas.cardEls.get(note.id);
    event(card,'pointerdown',900,250);
    event(canvas.root,'pointermove',1000,250);
    event(canvas.root,'pointerup',1250,250);
    assert.equal(await waitFor(()=>page.system.cards[note.id].boardId==='b'),true);
    flush();
    assert.ok(metadataUpdates.length>=1,'reservation metadata is written before the commit');
    assert.equal(refreshes,1,
      'the reservation publish adds no refresh; the committed layout update refreshes once');
    assert.equal(canvas.cardEls.get(note.id)?.isConnected,true);
  } finally {
    page.update=originalPageUpdate;
    canvas.update=originalCanvasUpdate;
    canvas.disconnectGeometry();host.remove();
    window.requestAnimationFrame=originalRaf;
    window.cancelAnimationFrame=originalCancel;
  }
});
