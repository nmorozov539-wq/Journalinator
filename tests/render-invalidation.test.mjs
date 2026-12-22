import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createSizingController } from '../scripts/app/canvas/sizing.mjs';
import { composeBoard } from '../scripts/board-raster.mjs';
import { BOARD_TEXTURE_DATA as TEXTURES } from '../scripts/board-texture-data.mjs';

test('decorative image loads leave card sizing clean; card media invalidates only its owner', () => {
  const dom = new JSDOM('<div id="root"><img class="jn-board-art"><div class="jn-card" data-id="a"><img id="card-media"></div></div>');
  const root = dom.window.document.querySelector('#root');
  const scheduled = [];
  const invalidated = [];
  const host = { root, cardEls: new Map([['a', root.querySelector('.jn-card')], ['b', {}]]),
    cardSizes: new Map([['a', {}], ['b', {}]]), autoSizes: new Map([['a', {}], ['b', {}]]),
    sizingDirty: new Set(), fontVersion: 0, imageVersion: 0,
    measure: { invalidateOwner: id => invalidated.push(id) }, scheduleGeometry: () => scheduled.push(true) };
  const sizing = createSizingController(host);
  sizing.bind();
  root.querySelector('.jn-board-art').dispatchEvent(new dom.window.Event('load'));
  assert.deepEqual([...host.sizingDirty], []);
  assert.equal(scheduled.length, 0);
  assert.equal(host.imageVersion, 0);
  root.querySelector('#card-media').dispatchEvent(new dom.window.Event('load'));
  assert.deepEqual([...host.sizingDirty], ['a']);
  assert.deepEqual(invalidated, ['a']);
  assert.equal(host.cardSizes.has('b'), true);
  sizing.dispose();
  dom.window.close();
});

test('bitmap composition returns painted pixels without invoking PNG export', async () => {
  let encoded = 0, closed = 0, bitmapCalls = 0;
  const old = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async canvas => { bitmapCalls++; assert.equal(canvas.width, 1000); return {width:1000,height:700,close(){closed++;}}; };
  const ctx = { save(){},restore(){},beginPath(){},rect(){},clip(){},transform(){},drawImage(){},
    createPattern(){return {};},fillRect(){} };
  const canvas = { width:1000,height:700,getContext:()=>ctx,convertToBlob(){encoded++;return Promise.resolve(new Blob());} };
  try {
    const bitmap = await composeBoard(1000,700,{output:'bitmap',createCanvas:()=>canvas,
      acquireSource:file=>({promise:Promise.resolve({file,width:file===TEXTURES.background.file?TEXTURES.background.width:512,height:512}),release(){}})});
    assert.equal(bitmapCalls,1); assert.equal(encoded,0); assert.equal(canvas.width,0);
    bitmap.close();assert.equal(closed,1);
  } finally { if (old) globalThis.createImageBitmap=old; else delete globalThis.createImageBitmap; }
});

test('selection updates only changed cards and syncs toolbar once with final state', async () => {
  const { createSelectionController } = await import('../scripts/app/canvas/selection.mjs');
  const dom = new JSDOM('<div id="root"><svg class="jn-links"><g data-id="old"></g><g data-id="new"></g></svg></div>');
  const root = dom.window.document.querySelector('#root');
  const cardEls = new Map(['a','b','c'].map(id => [id, dom.window.document.createElement('div')]));
  const toggles = new Map();
  for (const [id, el] of cardEls) {
    const toggle = el.classList.toggle.bind(el.classList);
    el.classList.toggle = (...args) => { toggles.set(id, (toggles.get(id) ?? 0) + 1); return toggle(...args); };
  }
  let toolbar = 0;
  let pinSyncs = 0;
  const selected = [];
  const host = { root, cardEls, linksById:new Map(),
    selectedNoteIds:new Set(['a']), selectedLabelIds:new Set(),
    selectedLinkId:'old', selectedLinkIds:new Set(['old']), selectedPinRefs:new Set(),
    pins:{syncSelection(){ pinSyncs += 1; }},
    _syncFloatingToolbar(){toolbar++;},callbacks:{onSelectNote(id){selected.push(id);} } };
  const selection=createSelectionController(host);
  const oldLink = root.querySelector('[data-id="old"]');
  const newLink = root.querySelector('[data-id="new"]');
  selection.syncLinkSelection();
  assert.equal(toolbar, 1, 'direct link sync owns one toolbar sync');
  toolbar = 0;
  selection.setSelection(['b'],'b');
  assert.deepEqual([...toggles], [['a',1],['b',1]]);
  assert.equal(toolbar,1,'card selection and cleared link selection share one toolbar sync');
  assert.equal(pinSyncs,1,'pin selection still syncs once');
  assert.equal(host.selectedNoteId,'b');
  assert.deepEqual([...host.selectedNoteIds],['b']);
  assert.equal(host.selectedLinkId,null);
  assert.equal(oldLink.classList.contains('jn-link-selected'),false);
  assert.equal(newLink.classList.contains('jn-link-selected'),false);
  assert.deepEqual(selected,['b']);
  toggles.clear();
  toolbar = 0;
  selection.setSelection(['b'],'b');
  assert.deepEqual([...toggles], [], 'reselecting the same card does no card DOM work');
  assert.equal(toolbar,1,'a repeated selection still performs exactly one toolbar sync');
  assert.equal(selected.length,2);
  toolbar = 0;
  selection.setSelection([],null,[],[],['new']);
  assert.equal(host.selectedLinkId,'new');
  assert.equal(oldLink.classList.contains('jn-link-selected'),false);
  assert.equal(newLink.classList.contains('jn-link-selected'),true);
  assert.equal(toolbar,1,'link selection alone still syncs the toolbar once');
  toolbar = 0;
  selection.closeLinkToolbar();
  assert.equal(host.selectedLinkId,null);
  assert.equal(newLink.classList.contains('jn-link-selected'),false);
  assert.equal(toolbar,1,'closing the link toolbar syncs it once');
  dom.window.close();
});

test('bitmap snapshot failure falls back to the existing encoded artwork path', async () => {
  const old=globalThis.createImageBitmap;
  globalThis.createImageBitmap=async()=>{throw Error('snapshot unavailable');};
  let encoded=0;
  const ctx={save(){},restore(){},beginPath(){},rect(){},clip(){},transform(){},drawImage(){},
    createPattern(){return {};},fillRect(){}};
  const canvas={width:400,height:300,getContext:()=>ctx,convertToBlob(){encoded++;return Promise.resolve(new Blob(['png']));}};
  try {
    const result=await composeBoard(400,300,{output:'bitmap',createCanvas:()=>canvas,
      acquireSource:file=>({promise:Promise.resolve({file,width:512,height:512}),release(){}})});
    assert.equal(result instanceof Blob,true);
    assert.equal(encoded,1);
    assert.equal(canvas.width,0);
  } finally {if(old)globalThis.createImageBitmap=old;else delete globalThis.createImageBitmap;}
});
