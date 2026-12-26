import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installFoundry, makeContainers, makeUser } from './fake-foundry.mjs';
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual:true, url:"http://localhost/" });
for (const key of ['window','document','HTMLElement','Node','Event','MouseEvent','KeyboardEvent']) globalThis[key]=dom.window[key];
globalThis.addEventListener=window.addEventListener.bind(window);
globalThis.removeEventListener=window.removeEventListener.bind(window);
globalThis.sessionStorage=window.sessionStorage;
const gm=makeUser('ChatGM0000000001',{isGM:true});
const env=installFoundry({user:gm,users:[gm]});
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML=html=>html;
foundry.applications={api:{ApplicationV2:class{render(){return this;}},DialogV2:{prompt:async()=>null,confirm:async()=>true,wait:async()=>null}}};
const {registerSocket,requestEditReply}=await import('../scripts/socket.mjs');
registerSocket();
const {notesStore}=await import('../scripts/store/notes-store.mjs');
const {chatNoteLabel,sendNoteToChat,bindChatNoteLinks}=await import('../scripts/chat.mjs');
const {createTransferController}=await import('../scripts/app/journal-app/transfers.mjs');
const {default:JournalApp}=await import('../scripts/app/journal-app.mjs');
const sent=[];
globalThis.CONST={...(globalThis.CONST??{}),CHAT_MESSAGE_STYLES:{OOC:1}};
globalThis.ChatMessage={create:async data=>{sent.push(data);return data;}};
async function create(body){const reply=await requestEditReply({type:'createNote',body,layout:'plain',skin:{paper:'amber',font:'default',torn:false,backgroundImage:null,tiltSeed:0},x:200,y:300,requestEdit:false});assert.equal(reply.type,'noteCreated');return notesStore.getNote(reply.noteId);}
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));

test('chat labels use a heading or eight visible words, without copying Markdown/HTML',()=>{
  const note=body=>({system:{body}});
  assert.equal(chatNoteLabel(note('# **A clue**\n\nHidden body')), 'A clue');
  assert.equal(chatNoteLabel(note('one two three four five six seven eight nine ten')), 'one two three four five six seven eight…');
  assert.equal(chatNoteLabel(note('A [useful link](https://example.test)')), 'A useful link');
  assert.equal(Array.from(chatNoteLabel(note('# '+'🧙'.repeat(110)))).length,100);
});

test('sending uses a public OOC reference and escaped saved label; private/deleted ids cannot send',async()=>{
  const note=await create('# <img src=x onerror=alert(1)> & clue\n\nDo not publish this body');
  const msg=await sendNoteToChat(note._id);
  assert.deepEqual(msg.whisper,[]);assert.equal(msg.blind,false);assert.equal(msg.style,1);assert.equal(msg.author,gm.id);
  assert.equal(msg.flags['fvtt-journalinator'].noteId,note._id);
  assert.doesNotMatch(msg.content,/Do not publish|<img|onerror=/);
  const root=document.createElement('div');root.innerHTML=msg.content;
  assert.equal(root.querySelectorAll('a.jn-chat-note').length,1);
  const count=sent.length;
  await assert.rejects(sendNoteToChat('privateNoteId'));
  note.system.deleted=Date.now();await assert.rejects(sendNoteToChat(note._id));
  assert.equal(sent.length,count);
});

test('rendered chat links open only the flagged live shared note and bind once',async()=>{
  const note=await create('# Observatory');const msg=await sendNoteToChat(note._id);
  const root=document.createElement('div');root.innerHTML=msg.content;
  const opened=[];const open=id=>opened.push(id);
  bindChatNoteLinks(msg,root,open);bindChatNoteLinks(msg,root,open);
  root.querySelector('a').click();await tick();assert.deepEqual(opened,[note._id]);
  note.system.deleted=Date.now();root.querySelector('a').click();await tick();assert.equal(opened.length,1);
  const forged=document.createElement('div');forged.innerHTML=msg.content;
  bindChatNoteLinks({flags:{}},forged,open);forged.querySelector('a').click();await tick();assert.equal(opened.length,1);
});

test('Send offers To chat for one shared note, even without any copy recipients; stale selections cannot post',async()=>{
  const note=await create('# One shared note');let ids=[note._id];let view='shared';
  const root=document.createElement('div');root.innerHTML='<div class="jn-transfer-popover journalinator-transfer-send" hidden></div>';
  document.body.append(root);
  const canvas={getSelectedNoteIds:()=>ids,isNoteLocked:()=>false};
  const host={element:root,_currentView:()=>view,_sharedCanvas:()=>canvas,_noteLocked:()=>false,_privateWorkspace:()=>({getSelectedNoteIds:()=>[]})};
  const controller=createTransferController(host);
  try{
    controller.openSendPanel(root,null,note._id,'shared');
    const panel=root.firstElementChild;
    assert.equal(panel.hidden,false);assert.ok(panel.querySelector('.jn-transfer-chat'));
    assert.equal(panel.querySelector('.jn-transfer-confirm').disabled,true);
    const before=sent.length;panel.querySelector('.jn-transfer-chat').click();await tick();
    assert.equal(sent.length,before+1);assert.equal(panel.hidden,true);
    controller.openSendPanel(root,null,note._id,'shared');ids=[note._id,'anotherNote'];
    panel.querySelector('.jn-transfer-chat').click();await tick();assert.equal(sent.length,before+1);
    ids=[note._id];controller.openSendPanel(root,null,note._id,'shared');view='private';
    panel.querySelector('.jn-transfer-chat').click();await tick();assert.equal(sent.length,before+1);
  }finally{controller.closePanels(root);root.remove();}
});

test('opening a chat reference switches to shared, clears filters, selects and fits only that note',async()=>{
  const note=await create('# Fit me');const app=new JournalApp();const canvas=app._sharedCanvas();
  app._setView('private');app._query='hide everything';app._filterAuthors.add('not-this-author');app._layoutFilter='profile';
  const root=document.createElement('div');document.body.append(root);
  const rect={left:0,top:0,right:900,bottom:600,width:900,height:600};
  canvas.root.getBoundingClientRect=()=>rect;canvas.canvasViewport.getBoundingClientRect=()=>rect;
  app.render=async()=>{root.append(canvas.root);canvas.update(notesStore.getAllNotes(),notesStore.getLayout());return app;};
  const before=structuredClone(notesStore.getLayout());
  try{
    assert.equal(await app.revealSharedNote(note._id),true);
    assert.equal(app._currentView(),'shared');assert.equal(app._query,'');assert.equal(app._filterAuthors.size,0);
    assert.equal(app._layoutFilter,null);assert.deepEqual(canvas.getSelectedNoteIds(),[note._id]);
    assert.ok(canvas.view.k>0 && canvas.view.k<=1);assert.deepEqual(notesStore.getLayout(),before);
    assert.equal(await app.revealSharedNote('missing'),false);
  }finally{canvas.disconnectGeometry();app._privateWorkspace().destroy();root.remove();}
});

test('To chat is absent for multiple shared notes and every private selection',async()=>{
  const one=await create('# First');const two=await create('# Second');let view='shared';
  const original=game.users;const player=makeUser('ChatRecipient001');
  game.users={get:id=>original.get(id)??(id===player.id?player:null),activeGM:gm,[Symbol.iterator]:()=>[gm,player].values()};
  const root=document.createElement('div');root.innerHTML='<div class="jn-transfer-popover journalinator-transfer-send" hidden></div>';document.body.append(root);
  const host={element:root,_currentView:()=>view,_sharedCanvas:()=>({getSelectedNoteIds:()=>[one._id,two._id],isNoteLocked:()=>false}),
    _privateWorkspace:()=>({page:{},getSelectedNoteIds:()=>['private'],workspace:{notes:{private:{id:'private',body:'private',links:[]}},layout:{cards:{},pins:{},pinLinks:{},labels:{}}}})};
  const controller=createTransferController(host);
  try{
    controller.openSendPanel(root,null,null,'shared');assert.equal(root.firstChild.hidden,false);assert.equal(root.querySelector('.jn-transfer-chat'),null);
    controller.closePanels(root);view='private';controller.openSendPanel(root,null,null,'private');
    assert.equal(root.firstChild.hidden,false);assert.equal(root.querySelector('.jn-transfer-chat'),null);
  }finally{controller.closePanels(root);root.remove();game.users=original;}
});
