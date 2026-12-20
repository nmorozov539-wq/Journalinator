import {BOARD_TEXTURE_DATA as TEXTURES} from '../scripts/board-texture-data.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {VisualBoardLayerDummy} from './visual-board-ui-fixture.mjs';
import VisualBoardLayer from '../scripts/app/visual-board-layer.mjs';
import {boardDrawPlan,boardImageMarkup,boardFrameScale,boardBeamScale} from '../scripts/board-raster.mjs';

test('cropped artwork keeps native pixel size while every frame edge follows its viewport',()=>{
  const image=new JSDOM(boardImageMarkup(1000,700)).window.document.querySelector('img');
  assert.equal(image.getAttribute('width'),'1000');
  assert.equal(image.getAttribute('height'),'700');
  assert.equal(image.style.width,'1000px');
  const plan=boardDrawPlan(1000,700);
  const tiles=plan.filter(p=>p.file===TEXTURES.background.file);
  assert.equal(tiles.length,1,'one seamless backing pattern is painted');
  const scale=boardFrameScale(1000,700);
  const inset=TEXTURES.backingInset*boardBeamScale(1000,700);
  assert.deepEqual(tiles[0].clip,[inset,inset,1000-2*inset,700-2*inset]);
  const beam=plan.find(p=>p.file===TEXTURES.beam.file);
  assert.deepEqual(beam.clip,[0,0,1000,700]);
  assert.equal(beam.file,TEXTURES.beam.file);
  const smallCorners=boardDrawPlan(480,480).filter(p=>p.file===TEXTURES.corner.file);
  assert.equal(smallCorners.length,4);
  assert.ok(smallCorners.every(p=>p.clip[2]===240 && p.clip[3]===240));
  const corners=plan.filter(p=>p.file===TEXTURES.corner.file);
  assert.ok(corners.every(p=>Math.abs(p.transform[0])===scale && Math.abs(p.transform[3])===scale));
  assert.equal(tiles[0].transform[0],1,'backing pixels are translated, never scaled');
  assert.equal(tiles[0].transform[3],1);
});
test('Delete and Backspace both delete the selected board, with no cross button or note deletion',()=>{
  const {canvas,actions,event}=VisualBoardLayerDummy();
  canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,createdBy:'u'}};
  canvas.layout.cards={note:{x:300,y:300}};
  const layer=new VisualBoardLayer(canvas);layer.update();
  assert.equal(layer.elements.get('a').querySelector('button'),null);
  const frame=layer.elements.get('a').querySelector('[data-board-move]');
  event(frame,'pointerdown',110,90);event(canvas.root,'pointerup',110,90);
  canvas.root.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}));
  assert.deepEqual(actions.at(-1),{action:'delete',id:'a'});
  canvas.root.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
  assert.deepEqual(actions.at(-1),{action:'delete',id:'a'});
  assert.deepEqual(canvas.layout.cards,{note:{x:300,y:300}},'a board frame deletion never deletes its contents');
  const count=actions.length;
  event(canvas.root,'pointerdown',1000,800);
  canvas.root.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
  assert.equal(actions.length,count,'clicking outside releases board selection');
});
test('creation under zoom, resize, cancel and move use isolated pointer gestures',async()=>{
  const {canvas,actions,event}=VisualBoardLayerDummy();
  const layer=new VisualBoardLayer(canvas);layer.update();
  layer.toggle();
  event(canvas.root,'pointerdown',100,80);event(canvas.root,'pointermove',600,430);event(canvas.root,'pointerup',600,430);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(actions[0].board,{x:0,y:0,width:1000,height:700,name:'Board 1'});
  canvas.layout.subBoards={a:{...actions[0].board,createdBy:'u'}};layer.update();
  const frame=layer.elements.get('a').querySelector('[data-board-move]');
  event(frame,'pointerdown',110,90);event(canvas.root,'pointermove',160,140);event(canvas.root,'pointerup',160,140);
  assert.deepEqual({ ...actions[1], expected:undefined },
    {action:'move',id:'a',dx:100,dy:100,expected:undefined});
  assert.deepEqual(actions[1].expected.members,{cards:[],pins:[],labels:[]});
  Object.assign(canvas.layout.subBoards.a,{x:100,y:100});layer.update();layer.paintMoves();
  const resize=layer.elements.get('a').querySelector('[data-board-resize]');
  event(resize,'pointerdown',600,430);event(canvas.root,'pointermove',650,480);event(canvas.root,'pointercancel',650,480);
  assert.equal(actions.length,2);
  assert.equal(layer.elements.get('a').style.width,'1000px');
  layer.toggle();
  canvas.root.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  assert.equal(layer.armed,false);
  canvas.readOnly=true;layer.update();assert.equal(layer.armed,false);
  assert.equal(canvas.root.querySelector('.jn-board-create'),null);
});

test('moving and resizing do not recreate artwork; hidden and removed subBoards release their leases',async()=>{
  const {canvas,event}=VisualBoardLayerDummy();
  document.body.append(canvas.root);
  Object.defineProperties(canvas.root,{clientWidth:{value:600},clientHeight:{value:500}});
  const loads=[],releases=[];
  canvas.callbacks.boardArtworkCache={acquire(key){loads.push(key);return {promise:Promise.resolve('blob:'+key),release:()=>releases.push(key)};}};
  canvas.layout.subBoards={a:{x:0,y:0,width:1000,height:700,createdBy:'u'}};
  const layer=new VisualBoardLayer(canvas);layer.update();await new Promise(resolve=>setTimeout(resolve,0));
  const image=layer.elements.get('a').querySelector('img');
  assert.equal(image.getAttribute('src'),'blob:1000:700');
  canvas.layout.subBoards.a.x=100;layer.update();
  assert.equal(loads.length,1,'model position updates retain the cached image');
  const resize=layer.elements.get('a').querySelector('[data-board-resize]');
  event(resize,'pointerdown',600,430);
  for(let i=0;i<100;i++)event(canvas.root,'pointermove',650+i,480+i);
  assert.equal(loads.length,1,'100 resize events do not request new artwork');
  assert.equal(layer.elements.get('a').querySelector('img'),image);
  event(canvas.root,'pointercancel',750,580);
  assert.equal(loads.length,1,'cancel also retains the image');
  canvas.layout.subBoards.a.width=1200;layer.update();await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(loads,['1000:700','1200:700']);
  assert.equal(releases.length,1);
  canvas.layout.subBoards.a.x=4000;layer.update();
  assert.equal(releases.length,2,'offscreen images release the cache lease');
  assert.equal(layer.elements.get('a').querySelector('img').hasAttribute('src'),false);
  canvas.layout.subBoards.a.x=0;layer.update();await new Promise(resolve=>setTimeout(resolve,0));
  layer.disconnect();assert.equal(releases.length,3,'closing releases visible images too');
});

test('zoom detail swaps keep the existing image visible and discard a superseded request',async()=>{
  const {canvas}=VisualBoardLayerDummy();document.body.append(canvas.root);
  const requests=[],released=[];
  canvas.callbacks.boardArtworkCache={acquire(key,input){let resolve;const promise=new Promise(r=>resolve=r);
    requests.push({key,input,resolve});return {promise,release:()=>released.push(key)};}};
  canvas.layout.subBoards={a:{x:0,y:0,width:8192,height:8192,createdBy:'u'}};
  canvas.view.k=.087;
  const layer=new VisualBoardLayer(canvas);layer.update();requests[0].resolve('blob:overview');await new Promise(resolve=>setTimeout(resolve,0));
  const image=layer.elements.get('a').querySelector('img');
  assert.equal(requests[0].input.rasterWidth,1024);
  canvas.view.k=.3;layer.refreshVisibility();
  assert.equal(image.getAttribute('src'),'blob:overview','no blank flash while detailed art loads');
  canvas.view.k=.087;layer.refreshVisibility();
  assert.equal(requests.length,2,'returning to the already displayed size needs no new work');
  requests[1].resolve('blob:stale-detail');await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(image.getAttribute('src'),'blob:overview');
  layer.disconnect();assert.equal(released.length,2);
});

test('a late image from an old size never replaces the current board image',async()=>{
  const {canvas}=VisualBoardLayerDummy();document.body.append(canvas.root);
  const pending=[];
  canvas.callbacks.boardArtworkCache={acquire(){let resolve;const promise=new Promise(r=>resolve=r);pending.push(resolve);return {promise,release(){}};}};
  canvas.layout.subBoards={a:{x:0,y:0,width:1000,height:700,createdBy:'u'}};
  const layer=new VisualBoardLayer(canvas);layer.update();
  canvas.layout.subBoards.a.width=1200;layer.update();
  pending[0]('blob:stale');await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(layer.elements.get('a').querySelector('img').hasAttribute('src'),false);
  pending[1]('blob:current');await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(layer.elements.get('a').querySelector('img').getAttribute('src'),'blob:current');
  canvas.layout.subBoards={};layer.update();assert.equal(layer.artStates.size,0);
});

test('drop keeps board and notes at the preview position until confirmation, without a backward snap',()=>{
  const {canvas,event}=VisualBoardLayerDummy();
  canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,createdBy:'u'}};
  canvas.layout.cards={n:{x:300,y:300,boardId:'a'}};
  const note=document.createElement('div');note.style.left='300px';note.style.top='300px';canvas.cardEls.set('n',note);
  const layer=new VisualBoardLayer(canvas);layer.update();layer.paintMoves();
  const frame=layer.elements.get('a').querySelector('[data-board-move]');
  event(frame,'pointerdown',110,90);event(canvas.root,'pointermove',160,140);
  assert.equal(layer.elements.get('a').style.left,'100px');assert.equal(note.style.left,'400px');
  // An unrelated document sync must not cancel the active drag.
  layer.update();note.style.left='300px';note.style.top='300px';layer.paintMoves();
  assert.ok(layer.gesture);assert.equal(note.style.left,'400px');
  event(canvas.root,'pointerup',160,140);
  assert.equal(layer.elements.get('a').style.left,'100px');assert.equal(note.style.left,'400px');
  assert.equal(layer.pendingMoves.size,1);
  layer.update();note.style.left='300px';note.style.top='300px';layer.paintMoves();
  assert.equal(note.style.left,'400px');assert.equal(layer.elements.get('a').style.left,'100px');
  Object.assign(canvas.layout.subBoards.a,{x:100,y:100});
  Object.assign(canvas.layout.cards.n,{x:400,y:400});
  layer.update();note.style.left='400px';note.style.top='400px';layer.paintMoves();
  assert.equal(layer.pendingMoves.size,0);assert.equal(note.style.left,'400px');
  assert.equal(layer.elements.get('a').style.left,'100px');layer.disconnect();
});

test('only four corners resize; frame edges remain move handles and text input keeps Backspace',()=>{
  for(const edge of ['top-left','top-right','bottom-left','bottom-right']) {
    const {canvas,event,actions}=VisualBoardLayerDummy();
    canvas.layout.subBoards={a:{x:100,y:200,width:1200,height:900,createdBy:'u'}};
    const layer=new VisualBoardLayer(canvas);layer.update();layer.paintMoves();
    assert.equal(layer.elements.get('a').querySelectorAll('[data-board-resize]').length,4);
    for(const side of ['left','right','top','bottom']) {
      assert.equal(layer.elements.get('a').querySelector(`[data-board-resize="${side}"]`),null);
      assert.ok(layer.elements.get('a').querySelector(`.jn-board-frame-${side}[data-board-move]`));
    }
    const handle=layer.elements.get('a').querySelector(`[data-board-resize="${edge}"]`);
    assert.ok(handle);event(handle,'pointerdown',300,300);event(canvas.root,'pointermove',350,325);
    assert.equal(actions.length,0);event(canvas.root,'pointerup',350,325);
    const action=actions[0];assert.equal(action.action,'resize');
    if(edge.includes('left')) {assert.equal(action.x,200);assert.equal(action.width,1100);}
    if(edge.includes('right')) {assert.equal(action.x,100);assert.equal(action.width,1300);}
    if(edge.includes('top')) {assert.equal(action.y,250);assert.equal(action.height,850);}
    if(edge.includes('bottom')) {assert.equal(action.y,200);assert.equal(action.height,950);}
    const input=document.createElement('textarea');canvas.root.append(input);
    input.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
    assert.equal(actions.length,1);layer.disconnect();
  }
});

test('a rejected move restores its saved position instead of leaving an optimistic offset',async()=>{
  const {canvas,event}=VisualBoardLayerDummy();
  canvas.callbacks.onVisualBoard=()=>false;
  canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,createdBy:'u'}};
  const layer=new VisualBoardLayer(canvas);layer.update();layer.paintMoves();
  event(layer.elements.get('a').querySelector('[data-board-move]'),'pointerdown',110,90);
  event(canvas.root,'pointermove',160,140);event(canvas.root,'pointerup',160,140);
  await new Promise(resolve=>setTimeout(resolve,0));await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(layer.pendingMoves.size,0);assert.equal(layer.elements.get('a').style.left,'0px');
  layer.disconnect();
});

test('zoom replacement waits for decoding and keeps the previous image lease',async()=>{
  const {canvas}=VisualBoardLayerDummy();document.body.append(canvas.root);
  const window=canvas.root.ownerDocument.defaultView,old=window.Image.prototype.decode;
  const decodes=[],released=[];let serial=0;
  window.Image.prototype.decode=function(){return new Promise(resolve=>decodes.push(resolve));};
  canvas.callbacks.boardArtworkCache={acquire(){const key=++serial;return {promise:Promise.resolve('blob:'+key),release(){released.push(key);}};}};
  canvas.layout.subBoards={a:{x:0,y:0,width:8192,height:8192,createdBy:'u'}};
  canvas.view.k=.087;
  const layer=new VisualBoardLayer(canvas),flush=()=>new Promise(resolve=>setTimeout(resolve,0));
  try {
    layer.update();await flush();decodes.shift()();await flush();
    const image=layer.elements.get('a').querySelector('img');assert.equal(image.getAttribute('src'),'blob:1');
    canvas.view.k=.3;layer.refreshVisibility();await flush();
    assert.equal(image.getAttribute('src'),'blob:1');assert.deepEqual(released,[]);
    decodes.shift()();await flush();assert.equal(image.getAttribute('src'),'blob:2');assert.deepEqual(released,[1]);
  } finally {layer.disconnect();if(old) window.Image.prototype.decode=old;else delete window.Image.prototype.decode;canvas.root.remove();}
});

test('board creation ignores blank space in the new right inspector',()=>{
 const {canvas,actions,event}=VisualBoardLayerDummy();const layer=new VisualBoardLayer(canvas);layer.update();layer.toggle();
 const panel=document.createElement('aside');panel.className='jn-right-inspector';
 const blank=document.createElement('div');panel.append(blank);canvas.root.append(panel);
 event(blank,'pointerdown',100,80);event(canvas.root,'pointerup',600,430);
 assert.equal(layer.gesture,null);assert.equal(actions.length,0);assert.equal(layer.armed,true);
 layer.disconnect();
});


test('bitmap artwork paints once and releases its lease and surface on disconnect',async()=>{
  const {canvas}=VisualBoardLayerDummy();document.body.append(canvas.root);
  const old=window.HTMLCanvasElement.prototype.getContext;
  const paints=[],released=[];
  window.HTMLCanvasElement.prototype.getContext=function(){return {drawImage:(...args)=>paints.push(args)};};
  canvas.callbacks.boardArtworkCache={acquire(){return {promise:Promise.resolve({width:800,height:600}),release(){released.push(true);}};}};
  canvas.layout.subBoards={a:{x:0,y:0,width:800,height:600,createdBy:'u'}};
  const layer=new VisualBoardLayer(canvas);
  try {
    layer.update();await new Promise(resolve=>setTimeout(resolve,0));
    const surface=layer.elements.get('a').querySelector('.jn-board-bitmap');
    assert.equal(surface.hasAttribute('data-ready'),true);
    assert.equal(surface.width,800);assert.equal(paints.length,1);
    assert.equal(layer.elements.get('a').querySelector('img').hasAttribute('src'),false);
    layer.disconnect();
    assert.equal(surface.width,0);assert.equal(surface.hasAttribute('data-ready'),false);
    assert.deepEqual(released,[true]);
  } finally {window.HTMLCanvasElement.prototype.getContext=old;canvas.root.remove();}
});

test('viewport resize rechecks off-screen artwork without a layout read',async()=>{
  const {canvas}=VisualBoardLayerDummy();document.body.append(canvas.root);
  const loads=[];
  canvas.callbacks.boardArtworkCache={acquire(key){loads.push(key);return {promise:Promise.resolve('blob:'+key),release(){}};}};
  canvas.layout.subBoards={a:{x:3000,y:0,width:800,height:600,createdBy:'u'}};
  const layer=new VisualBoardLayer(canvas);
  try {
    layer.setViewportSize({width:1000,height:800});layer.update();
    assert.deepEqual(loads,[]);
    layer.setViewportSize({width:3000,height:800});
    assert.equal(loads.length,1);
  } finally {layer.disconnect();canvas.root.remove();}
});

test('a noncreator can use frame move, rename and empty delete controls',()=>{
  const {canvas,actions,event}=VisualBoardLayerDummy();
  canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,name:'Shared',createdBy:'anotherPlayer'}};
  const layer=new VisualBoardLayer(canvas);layer.update();
  assert.equal(layer.permitted(canvas.layout.subBoards.a),true);
  const frame=layer.elements.get('a').querySelector('[data-board-move]');
  event(frame,'pointerdown',110,90);event(canvas.root,'pointermove',160,140);event(canvas.root,'pointerup',160,140);
  assert.deepEqual({ ...actions.at(-1), expected:undefined },
    {action:'move',id:'a',dx:100,dy:100,expected:undefined});
  layer.selectedId='a';
  assert.equal(layer.deleteSelectedForShortcut(),true);
  assert.deepEqual(actions.at(-1),{action:'delete',id:'a'});
});

const settleBoardDialog=()=>new Promise(resolve=>setTimeout(resolve,0));

test('board naming uses localized Foundry DialogV2 for create and rename without native prompt',async()=>{
  const {canvas,actions,dialog,event}=VisualBoardLayerDummy();
  globalThis.prompt=()=>{throw new Error('native prompt must not be used');};
  const order=[];
  canvas.root.setPointerCapture=()=>order.push('capture');
  canvas.root.hasPointerCapture=()=>true;
  canvas.root.releasePointerCapture=()=>order.push('release');
  dialog.next=options=>{
    order.push(`dialog:${options.window.title}`);
    return options.window.title==='JN.Board.NamePrompt'?'Draft <Board>':'Renamed';
  };
  const layer=new VisualBoardLayer(canvas);layer.update();
  layer.toggle();
  event(canvas.root,'pointerdown',100,80);event(canvas.root,'pointermove',600,430);event(canvas.root,'pointerup',600,430);
  assert.deepEqual(order,['capture','release','dialog:JN.Board.NamePrompt'],
    'pointer capture is released before the asynchronous dialog opens');
  await settleBoardDialog();
  assert.equal(actions.length,1);
  assert.equal(actions[0].action,'create');
  assert.equal(actions[0].board.name,'Draft <Board>');
  const prompt=dialog.calls[0];
  assert.equal(prompt.ok.label,'JN.Common.Save');
  assert.match(prompt.content,/name="value"/);
  assert.match(prompt.content,/value="(?:Board 1|JN\.Board\.DefaultName)"/);
  canvas.layout.subBoards={a:{...actions[0].board,createdBy:'u'}};
  layer.update();
  const nameEl=layer.elements.get('a').querySelector('.jn-board-name');
  assert.equal(nameEl.title,'JN.Board.Rename');
  delete globalThis.prompt;
  event(nameEl,'dblclick',120,120);
  await settleBoardDialog();
  assert.equal(actions.length,2);
  assert.deepEqual(actions[1],{action:'rename',id:'a',name:'Renamed'});
  assert.equal(dialog.calls[1].window.title,'JN.Board.Rename');
  assert.match(dialog.calls[1].content,/value="Draft &lt;Board&gt;"/);
  layer.disconnect();
});

test('board naming handles cancel close blank workspace switch and revalidates once',async()=>{
  const {canvas,actions,dialog,warnings,event}=VisualBoardLayerDummy();
  dialog.next=null;
  const layer=new VisualBoardLayer(canvas);layer.update();
  layer.toggle();
  for(const outcome of [null,undefined,'','   ']){
    dialog.next=outcome;
    event(canvas.root,'pointerdown',100,80);event(canvas.root,'pointermove',600,430);event(canvas.root,'pointerup',600,430);
    await settleBoardDialog();
    layer.toggle();
  }
  assert.equal(actions.length,0,'cancel, close and blank names never commit a board');
  assert.equal(dialog.calls.length,4);
  canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,name:'Original',createdBy:'u'}};
  layer.update();
  for(const outcome of [null,'', '   ']){
    dialog.next=outcome;
    event(layer.elements.get('a').querySelector('[data-board-move]'),'dblclick',120,120);
    await settleBoardDialog();
  }
  assert.equal(actions.length,0,'cancel and blank rename never commit');
  let resolveDialog;
  dialog.next=()=>new Promise(resolve=>{resolveDialog=resolve;});
  const callsBefore=dialog.calls.length;
  event(layer.elements.get('a').querySelector('[data-board-move]'),'dblclick',120,120);
  event(layer.elements.get('a').querySelector('[data-board-move]'),'dblclick',120,120);
  assert.equal(dialog.calls.length,callsBefore+1,'a repeated double-click does not open a second dialog');
  layer.deactivate();
  resolveDialog('AfterSwitch');
  await settleBoardDialog();
  assert.equal(actions.length,0,'a rename cannot commit after a workspace switch');
  dialog.next='Applied';
  event(layer.elements.get('a').querySelector('[data-board-move]'),'dblclick',120,120);
  await settleBoardDialog();
  assert.deepEqual(actions,[{action:'rename',id:'a',name:'Applied'}]);
  assert.equal(dialog.calls.length,callsBefore+2);
  layer.disconnect();
});

test('member containment rejection has its own localized explanation while other reasons stay generic',()=>{
  const {canvas,actions,warnings,event}=VisualBoardLayerDummy();
  canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,name:'A',createdBy:'u'}};
  canvas.layout.cards={n:{x:1000,y:300,autoSizeOrigin:{x:1100,y:300},boardId:'a'}};
  const layer=new VisualBoardLayer(canvas);layer.update();
  const resize=layer.elements.get('a').querySelector('[data-board-resize="bottom-right"]');
  event(resize,'pointerdown',300,300);
  event(canvas.root,'pointermove',200,300);
  event(canvas.root,'pointerup',200,300);
  assert.equal(actions.length,0);
  assert.equal(warnings.at(-1)[0],'JN.Board.MemberContainment',
    'shrinking past a member explains the cork containment refusal');
  layer.disconnect();

  const overlap=VisualBoardLayerDummy();
  overlap.canvas.layout.subBoards={
    a:{x:0,y:0,width:1200,height:900,name:'A',createdBy:'u'},
    b:{x:1000,y:0,width:1200,height:900,name:'B',createdBy:'u'}
  };
  const overlapLayer=new VisualBoardLayer(overlap.canvas);overlapLayer.update();overlapLayer.paintMoves();
  const frame=overlapLayer.elements.get('a').querySelector('[data-board-move]');
  overlap.event(frame,'pointerdown',110,90);
  overlap.event(overlap.canvas.root,'pointermove',210,90);
  overlap.event(overlap.canvas.root,'pointerup',210,90);
  assert.equal(overlap.actions.length,0);
  assert.equal(overlap.warnings.at(-1)[0],'JN.Board.Rejected',
    'overlap keeps the existing generic rejection message');
  overlapLayer.disconnect();
});

test('naming revalidates overlap and access after the dialog before committing',async()=>{
  const {canvas,actions,dialog,warnings,event}=VisualBoardLayerDummy();
  let resolveDialog;
  dialog.next=()=>new Promise(resolve=>{resolveDialog=resolve;});
  const layer=new VisualBoardLayer(canvas);layer.update();layer.toggle();
  event(canvas.root,'pointerdown',100,80);event(canvas.root,'pointermove',600,430);event(canvas.root,'pointerup',600,430);
  assert.equal(dialog.calls.length,1);
  canvas.layout.subBoards.other={x:0,y:0,width:1200,height:900,name:'Peer',createdBy:'u'};
  resolveDialog('Overlap');
  await settleBoardDialog();
  assert.equal(actions.length,0,'a newly overlapping board is not created');
  assert.equal(warnings.at(-1)[0],'JN.Board.Rejected');
  layer.disconnect();

  const access=VisualBoardLayerDummy();
  let resolveRename;
  access.dialog.next=()=>new Promise(resolve=>{resolveRename=resolve;});
  access.canvas.layout.subBoards={a:{x:0,y:0,width:1200,height:900,name:'Original',createdBy:'u'}};
  const accessLayer=new VisualBoardLayer(access.canvas);accessLayer.update();
  event(accessLayer.elements.get('a').querySelector('[data-board-move]'),'dblclick',120,120);
  access.canvas.readOnly=true;
  resolveRename('Denied');
  await settleBoardDialog();
  assert.equal(access.actions.length,0,'a read-only/access change blocks the commit');
  accessLayer.disconnect();
});

test('board label stays screen-sized and double-clickable, and resize preview paints above boards',()=>{
  const css=readFileSync(new URL('../styles/visual-boards.css',import.meta.url),'utf8');
  const rule=selector=>{
    const escaped=selector.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const match=new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(match,`${selector} rule exists`);
    return match[1];
  };
  const name=rule('.jn-board-name');
  assert.match(name,/font-size:\s*calc\([^;]*var\(--jn-board-zoom/,
    'label font size compensates the world zoom so it stays readable at fit zoom');
  assert.match(name,/padding:\s*calc\([^;]*var\(--jn-board-zoom/,
    'label padding stays restrained on screen');
  assert.match(name,/pointer-events:\s*auto/,
    'the label can receive the double-click rename target');
  const preview=rule('.jn-board-preview');
  assert.match(preview,/pointer-events:\s*none/,'resize preview stays click-through');
  const zIndex=Number(/z-index:\s*(-?\d+)/.exec(preview)?.[1]??0);
  assert.ok(zIndex>0,'resize preview has a positive stacking z-index above existing boards');
  const boardRule=rule('.jn-visual-board');
  const boardZ=Number(/z-index:\s*(-?\d+)/.exec(boardRule)?.[1]??0);
  assert.ok(zIndex>boardZ,'resize preview paints above the board layer');
});
