import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {visualStylePicker,canvasColorPicker,bindVisualStylePicker,readVisualStyle,VISUAL_STYLES} from '../scripts/app/visual-style.mjs';
const manifest=JSON.parse(readFileSync(new URL('../module.json',import.meta.url),'utf8'));
const css=manifest.styles.map(p=>readFileSync(new URL('../'+p,import.meta.url),'utf8')).join('\n');

test('switching fully restores fantasy backgrounds, paper and nested roots after Standard',async()=>{
  let selected='fantasy';globalThis.game={settings:{get:()=>selected,set:async(_id,_key,id)=>{selected=id;}}};
  const dom=new JSDOM('<head><style>'+css+'</style></head><body></body>',{pretendToBeVisual:true});
  const root=dom.window.document.createElement('main');root.id='journalinator-app';
  root.innerHTML=visualStylePicker({t:key=>key,escape:s=>s,tooltipAttrs:s=>`aria-label="${s}"`})+
    '<div class="journalinator-root" data-jn-visual-style="obsidian"><div class="jn-canvas" data-jn-visual-style="obsidian">'+
    '<div class="jn-canvas-viewport"><div class="jn-background" style="background:rgb(90,60,30)"></div><article class="jn-card"><div class="jn-card-paper" style="background-color:#ead9b4;color:#3c2b19"><div class="jn-note-body"><p>Keep this text</p></div></div></article></div></div></div>';
  dom.window.document.body.append(root);bindVisualStylePicker(root);
  const paper=root.querySelector('.jn-card-paper'), background=root.querySelector('.jn-background');
  const original=paper.getAttribute('style');
  const select=async id=>{root.querySelector(`[data-jn-visual-style-choice="${id}"]`).click();await new Promise(r=>setTimeout(r,0));};
  for(let i=0;i<3;i++) {
    await select('standard');
    assert.ok([...root.querySelectorAll('[data-jn-visual-style]')].every(el=>el.dataset.jnVisualStyle==='standard'));
    assert.equal(dom.window.getComputedStyle(background).display,'none');
    assert.match(dom.window.getComputedStyle(paper).backgroundImage,/linear-gradient/);
    await select('fantasy');
    assert.ok([...root.querySelectorAll('[data-jn-visual-style]')].every(el=>el.dataset.jnVisualStyle==='fantasy'));
    assert.equal(dom.window.getComputedStyle(background).display,'none','Fantasy uses the selected legacy material instead of a stale canonical picture');
    assert.equal(dom.window.getComputedStyle(paper).backgroundColor,'rgb(234, 217, 180)');
    assert.equal(paper.getAttribute('style'),original,'switching never overwrites stored appearance');
    assert.equal(root.querySelector('.jn-note-body').textContent,'Keep this text');
  }
  dom.window.close();
});

test('canvas palette offers only colours, persists independently and synchronizes owned roots',async()=>{
  const state={visualStyle:'fantasy',canvasColor:'dark'};
  globalThis.game={settings:{get:(_module,key)=>state[key],set:async(_module,key,id)=>{state[key]=id;}}};
  const dom=new JSDOM('<head><style>'+css+'</style></head><body></body>',{pretendToBeVisual:true});
  const root=dom.window.document.createElement('main');
  const args={t:key=>key,escape:s=>s,tooltipAttrs:s=>`aria-label="${s}"`};
  const palette=canvasColorPicker(args);
  assert.doesNotMatch(palette,/<img|<input|data-theme-id|jn-ap-host|wood|board-bg/);
  root.innerHTML=visualStylePicker(args)+palette+'<div class="journalinator-root"><div class="jn-canvas"><div class="jn-background"></div></div></div>';
  const detached=dom.window.document.createElement('aside');detached.dataset.jnVisualStyle='fantasy';
  dom.window.document.body.append(root,detached);bindVisualStylePicker(root);
  assert.equal(root.querySelectorAll('[data-jn-canvas-color-choice]').length,5);
  const click=async selector=>{root.querySelector(selector).click();await new Promise(r=>setTimeout(r,0));};
  await click('[data-jn-canvas-color-choice="blue"]');
  assert.equal(state.canvasColor,'blue');
  for(const style of ['standard','fantasy','standard']){
    await click(`[data-jn-visual-style-choice="${style}"]`);
    assert.equal(state.canvasColor,'blue');
    for(const owned of [root,detached,...root.querySelectorAll('[data-jn-visual-style]')]){
      assert.equal(owned.dataset.jnCanvasColor,'blue');
      assert.equal(owned.style.getPropertyValue('--jn-canvas-color'),'#151e2f');
    }
    assert.equal(dom.window.getComputedStyle(root.querySelector('.jn-background')).display,'none');
  }
  const reopened=dom.window.document.createElement('main');bindVisualStylePicker(reopened);
  assert.equal(reopened.dataset.jnCanvasColor,'blue');
  dom.window.close();
});

test('both styles retain all paragraphs and images at compact and marker zoom',()=>{
  for(const style of VISUAL_STYLES) for(const zoom of ['','jn-compact-zoom','jn-compact-zoom jn-marker-zoom']){
    const dom=new JSDOM(`<head><style>${css}</style></head><body><main data-jn-visual-style="${style}"><div class="jn-canvas ${zoom}"><article class="jn-card"><div class="jn-card-paper"><div class="jn-note-body"><h1>Title</h1><p>Paragraph</p><img src="test.webp"></div></div></article></div></main></body>`);
    for(const el of dom.window.document.querySelectorAll('.jn-note-body,.jn-note-body > *')){
      assert.notEqual(dom.window.getComputedStyle(el).visibility,'hidden',style+' '+zoom);
      assert.notEqual(dom.window.getComputedStyle(el).display,'none',style+' '+zoom);
    }
    dom.window.close();
  }
});

test('previous saved style names migrate and only two complete styles are offered',()=>{
  assert.deepEqual(VISUAL_STYLES,['fantasy','standard']);
  for(const [old,expected]of [['obsidian','standard'],['amber','fantasy'],[undefined,'fantasy']]){
    globalThis.game={settings:{get:()=>old}};assert.equal(readVisualStyle(),expected);
  }
});
