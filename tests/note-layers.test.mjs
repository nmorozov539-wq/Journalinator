import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import showdown from 'showdown';
import {cardLayer,validLayerEntries} from '../scripts/card-layers.mjs';
const dom=new JSDOM('<body></body>',{pretendToBeVisual:true,url:'http://localhost/'});
for(const name of ['document','window','Node','HTMLElement','Event','MouseEvent','KeyboardEvent','InputEvent','Range','NodeFilter'])globalThis[name]=dom.window[name];
globalThis.addEventListener=window.addEventListener.bind(window);globalThis.removeEventListener=window.removeEventListener.bind(window);
globalThis.sessionStorage=window.sessionStorage;globalThis.showdown=showdown;
const {installFoundry,makeContainers,makeUser}=await import('./fake-foundry.mjs');
const user=makeUser('LayersGM00000001',{isGM:true});const env=installFoundry({user,users:[user]});
const containers=await makeContainers(env);
await game.settings.set("fvtt-journalinator","allowPlayersEditMainDesk",true);
foundry.applications={api:{DialogV2:{confirm:async()=>true,wait:async()=>null,prompt:async()=>null}}};
foundry.utils.cleanHTML=html=>html;
const {requestWrite,requestEditReply,registerSocket}=await import('../scripts/socket.mjs');registerSocket();
const {notesStore}=await import('../scripts/store/notes-store.mjs');
const {default:JournalCanvas}=await import('../scripts/app/canvas.mjs');
const {privateStore}=await import('../scripts/store/private-store.mjs');
const {default:PrivateWorkspace}=await import('../scripts/app/private-workspace.mjs');
const {setCardLayers}=await import('../scripts/app/private-workspace/layout.mjs');
const {buildPrivateTransfer,importPrivateTransfer}=await import('../scripts/private-transfer.mjs');
const tick=()=>new Promise(r=>setTimeout(r,25));
async function note(body='# Layer') {const result=await requestEditReply({type:'createNote',body,layout:'plain',skin:{paper:'amber',font:'default',torn:false,backgroundImage:null,tiltSeed:0},x:10,y:20,requestEdit:false});assert.equal(result.type,'noteCreated',JSON.stringify(result));return result.noteId;}
function canvas(callbacks={}){
 const host=new JournalCanvas({onSelectNote(){},measure:({kind,text})=>kind==='text'?String(text??'').length*8:80,...callbacks});
 document.body.append(host.root);host.update(notesStore.getAllNotes(),notesStore.getLayout());return host;
}
function wheel(target,options={}) {target.dispatchEvent(new window.WheelEvent('wheel',{bubbles:true,cancelable:true,clientX:40,clientY:40,deltaY:-100,...options}));}
const dispose=host=>{host.disconnectGeometry();host.root.remove();};

test('layer writes validate atomically, persist and participate in shared Undo/Redo', async () => {
  const { directHistoryState, replayDirectHistory } = await import('../scripts/direct-history.mjs');
  const shared = containers.shared;
  const history = direction => replayDirectHistory(direction, {
    userId: user.id, shared, notify: () => {}
  });
  const a=await note(),b=await note();
 assert.equal(cardLayer(notesStore.getLayout().cards[a]),0);
 for(const layer of [-6,6,0.5,'1',NaN]){
  const result=await requestEditReply({type:'setCardLayers',entries:[{noteId:a,layer:2},{noteId:b,layer}]});
  assert.equal(result.type,'cardLayersRejected');assert.equal(cardLayer(notesStore.getLayout().cards[a]),0);
 }
 assert.equal(validLayerEntries([{noteId:a,layer:1},{noteId:a,layer:2}]),false);
 assert.equal((await requestEditReply({type:'setCardLayers',entries:[{noteId:a,layer:-5},{noteId:b,layer:5}]})).type,'cardLayersApplied');
 assert.equal(notesStore.getLayout().cards[a].layer,-5);assert.equal(notesStore.getLayout().cards[b].layer,5);
 assert.equal(await history('undo'),true);assert.equal(cardLayer(notesStore.getLayout().cards[a]),0);
 assert.equal(await history('redo'),true);assert.equal(notesStore.getLayout().cards[a].layer,-5);
 assert.equal(directHistoryState({ userId: user.id, shared }).canUndo, true);
});

test('note layers control stacking independently of selection; latest note wins ties',async()=>{
 const a=await note('# Older'),b=await note('# Newer');
 const host=canvas({onSetCardLayers:async entries=>{
  const result=await requestEditReply({type:'setCardLayers',entries});
  host.update(notesStore.getAllNotes(),notesStore.getLayout());return result.type==='cardLayersApplied';
 }});
 try{
  const aa=host.cardEls.get(a),bb=host.cardEls.get(b);
  assert.equal(aa.style.zIndex,bb.style.zIndex);
  assert.ok([...host.world.children].indexOf(aa)<[...host.world.children].indexOf(bb));
  host._setSelection([a]);assert.equal(aa.style.zIndex,bb.style.zIndex,'selection never raises a note');
  wheel(aa,{ctrlKey:true});await tick();
  assert.equal(notesStore.getLayout().cards[a].layer,1);assert.ok(+aa.style.zIndex>+bb.style.zIndex);
  assert.match(host.wheelHint.textContent,/\+1/);assert.equal(host.view.k,1,'layer shortcut never zooms');
  const panel=host.layers.element;
  assert.equal(panel.querySelectorAll('.jn-layer-step').length,2);
  panel.querySelector('[data-layer-target="-5"]').click();await tick();
  assert.equal(notesStore.getLayout().cards[a].layer,-5);assert.ok(+aa.style.zIndex<+bb.style.zIndex);
  for(let i=0;i<8;i++)wheel(aa,{ctrlKey:true,deltaY:100});await tick();
  assert.equal(notesStore.getLayout().cards[a].layer,-5,'lower boundary clamps');
  host.update(notesStore.getAllNotes(),notesStore.getLayout());assert.equal(aa.dataset.layer,'-5','layer survives a fresh layout');
 }finally{dispose(host);}
});

test('a rejected layer request restores the preview and cannot roll back a newer accepted value',async()=>{
 const id=await note();let reject;
 const host=canvas({onSetCardLayers:()=>new Promise(r=>{reject=r;})});
 try{
  const pending=host.layers.set([{noteId:id,layer:3}]);assert.equal(host.cardEls.get(id).dataset.layer,'3');
  reject(false);assert.equal(await pending,false);assert.equal(host.cardEls.get(id).dataset.layer,'0');
  const replies=[];host.callbacks.onSetCardLayers=()=>new Promise(resolve=>replies.push(resolve));
  const earlier=host.layers.set([{noteId:id,layer:2}]);
  const later=host.layers.set([{noteId:id,layer:3}]);
  replies[0](false);await earlier;assert.equal(host.cardEls.get(id).dataset.layer,'3','older rejection preserves the newer preview');
  replies[1](true);await later;
  assert.equal(host.cardEls.get(id).dataset.layer,'3','accepted preview remains until the document update');
  const layout=structuredClone(host.layout);layout.cards[id].layer=3;host.update(host.notes,layout);
  assert.equal(host.cardEls.get(id).dataset.layer,'3');
  host.readOnly=true;assert.equal(await host.layers.set([{noteId:id,layer:2}]),false);
 }finally{dispose(host);}
});

test('selected thread wheel modifiers work over empty canvas and notes; ordinary wheel zooms',async()=>{
 const id=await note();const writes=[];
 const host=canvas({onBoardPinAction:action=>writes.push(action)});
 try{
  const link={id:'thread',boardPinLink:true,thickness:7,slack:0.2};host.linksById.set(link.id,link);host.selectedLinkId=link.id;
  wheel(host.root,{ctrlKey:true});
  assert.equal(writes.at(-1)?.fields.thickness,7.2);
  wheel(host.cardEls.get(id),{altKey:true});await new Promise(r=>setTimeout(r,140));
  assert.ok(writes.at(-1)?.fields.slack>0.2);assert.equal(host.view.k,1);
  assert.equal(cardLayer(host.layout.cards[id]),0,'selected thread takes priority over note layers');
  wheel(host.root,{deltaY:100});assert.ok(host.view.k<1,'ordinary wheel still zooms');
  host.readOnly=true;const count=writes.length;wheel(host.root,{ctrlKey:true});assert.equal(writes.length,count);
 }finally{dispose(host);}
});

test('private layers survive CAS save, reload, transfer packing and importing',async()=>{
 const page=await privateStore.createFor(user),data=privateStore.read(page);
 const {note:created,card}=makeNoteOnTestBoard(privateStore, {body:'# Private layer',layout:'plain',x:10,y:20,cards:data.layout.cards,notes:data.notes});
 data.notes[created.id]=created;data.layout.cards[created.id]=card;await privateStore.save(page,data);
 const ws=new PrivateWorkspace();document.body.append(ws.canvas.root);ws.setPage(page);ws.refreshCanvas();
 try{
  assert.equal(await setCardLayers(ws,[{noteId:created.id,layer:-4}]),true);
  assert.equal(privateStore.read(page).layout.cards[created.id].layer,-4);
  ws.reloadWorkspace();assert.equal(ws.canvas.cardEls.get(created.id).dataset.layer,'-4');
  const transfer=buildPrivateTransfer(ws.workspace,[created.id],{fromUserId:user.id,toUserId:'Recipient0000001'});
  assert.equal(transfer.notes[0].card.layer,-4);
  const imported=importPrivateTransfer(privateStore.read(page),transfer,'Recipient0000001');
  assert.ok(JSON.stringify(imported).includes('"layer":-4'));
 }finally{await ws.destroy();}
});

test('the Layer panel previews locally, commits one batch on change, cancels and skips no-op writes',async()=>{
 const a=await note(),b=await note();
 const writes=[];
 let host;
 host=canvas({onSetCardLayers:async entries=>{
   writes.push(entries.map(entry=>({...entry})));
   const result=await requestEditReply({type:'setCardLayers',entries});
   host.update(notesStore.getAllNotes(),notesStore.getLayout());
   return result.type==='cardLayersApplied';
 }});
 try{
  host._setSelection([a]);
  host.layers.updateControl();
  const panel=host.layers.element;
  const slider=host.layers.slider;
  assert.equal(panel.querySelector('.jn-layer-value').textContent,'0');
  slider.value='3';
  slider.dispatchEvent(new Event('input',{bubbles:true}));
  assert.equal(writes.length,0,'slider input previews without a write or history record');
  assert.equal(host.cardEls.get(a).dataset.layer,'3');
  slider.dispatchEvent(new Event('change',{bubbles:true}));
  await tick();
  assert.equal(writes.length,1,'one change commits one batch');
  assert.deepEqual(writes[0],[{noteId:a,layer:3}]);
  assert.equal(notesStore.getLayout().cards[a].layer,3);

  const before=writes.length;
  assert.equal(await host.layers.set([{noteId:a,layer:3}]),true);
  assert.equal(writes.length,before,'a no-op clamped layer creates no write');

  slider.value='4';
  slider.dispatchEvent(new Event('input',{bubbles:true}));
  assert.equal(host.cardEls.get(a).dataset.layer,'4');
  host.layers.cancelPreview();
  assert.equal(host.cardEls.get(a).dataset.layer,'3','cancelling the preview restores the acknowledged value');
  assert.equal(writes.length,before);

  host._setSelection([a,b]);
  host.layers.updateControl();
  assert.equal(panel.querySelector('.jn-layer-value').textContent,'Mixed');
  assert.equal(panel.querySelector('.jn-layer-value').dataset.mixed,'true');
  assert.equal(slider.getAttribute('aria-valuetext'),'Mixed');
  assert.equal(slider.value,'0','a mixed slider does not assert a numeric value');
  assert.equal(writes.length,before,'opening or rendering a mixed selection writes nothing');
 }finally{dispose(host);}
});
