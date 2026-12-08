import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {themeNoteAppearance,applyVisualStyle,setVisualTheme,setCanvasGrid,readVisualStyle,VISUAL_STYLES} from '../scripts/app/visual-style.mjs';
const manifest=JSON.parse(readFileSync(new URL('../module.json',import.meta.url),'utf8'));
const css=manifest.styles.map(p=>readFileSync(new URL('../'+p,import.meta.url),'utf8')).join('\n');

test('switching fully restores fantasy backgrounds, paper and nested roots after Standard',async()=>{
  let selected='fantasy';globalThis.game={settings:{get:()=>selected,set:async(_id,_key,id)=>{selected=id;}}};
  const dom=new JSDOM('<head><style>'+css+'</style></head><body></body>',{pretendToBeVisual:true});
  const root=dom.window.document.createElement('main');root.id='journalinator-app';
  root.innerHTML=
    '<div class="journalinator-root" data-jn-visual-style="obsidian"><div class="jn-canvas" data-jn-visual-style="obsidian">'+
    '<div class="jn-canvas-viewport"><div class="jn-background" style="background:rgb(90,60,30)"></div><article class="jn-card"><div class="jn-card-paper" style="background-color:#ead9b4;color:#3c2b19"><div class="jn-note-body"><p>Keep this text</p></div></div></article></div></div></div>';
  dom.window.document.body.append(root);applyVisualStyle(root);
  const paper=root.querySelector('.jn-card-paper'), background=root.querySelector('.jn-background');
  const original=paper.getAttribute('style');
  const select=id=>setVisualTheme(id,dom.window.document);
  for(let i=0;i<3;i++) {
    await select('standard');
    assert.ok([...root.querySelectorAll('[data-jn-visual-style]')].every(el=>el.dataset.jnVisualStyle==='standard'));
    assert.notEqual(dom.window.getComputedStyle(background).display,'none');
    assert.equal(paper.getAttribute('style'),original,'theme never masks saved materials');
    await select('fantasy');
    assert.ok([...root.querySelectorAll('[data-jn-visual-style]')].every(el=>el.dataset.jnVisualStyle==='fantasy'));
    assert.notEqual(dom.window.getComputedStyle(background).display,'none','canonical canvas controls remain visible');
    assert.equal(dom.window.getComputedStyle(paper).backgroundColor,'rgb(234, 217, 180)');
    assert.equal(paper.getAttribute('style'),original,'switching never overwrites stored appearance');
    assert.equal(root.querySelector('.jn-note-body').textContent,'Keep this text');
  }
  dom.window.close();
});

test('grid preference persists across nested, detached and remounted roots',async()=>{
  const state={visualStyle:'standard',canvasGrid:true};
  globalThis.game={settings:{get:(_module,key)=>state[key],set:async(_module,key,value)=>{state[key]=value;}}};
  const dom=new JSDOM('<body><main data-jn-visual-style="standard"><div class="jn-canvas"></div></main><aside data-jn-visual-style="standard"></aside></body>');
  await setCanvasGrid(false,dom.window.document);
  for(const root of dom.window.document.querySelectorAll('[data-jn-visual-style]')) assert.equal(root.dataset.jnCanvasGrid,'false');
  const fresh=dom.window.document.createElement('main');applyVisualStyle(fresh);assert.equal(fresh.dataset.jnCanvasGrid,'false');
  assert.equal(state.canvasGrid,false);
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

test('Standard themes inherited note colours without changing custom colours or stored settings',async()=>{
  const {projectLegacyNote}=await import('../scripts/appearance/legacy.mjs');
  const original=projectLegacyNote({skin:{paper:'amber',font:'default'}});
  const snapshot=JSON.stringify(original);
  const standard=themeNoteAppearance(original,{skin:{paper:'amber',font:'default'}},'standard');
  assert.equal(standard.material.color,'#2b2d35');
  assert.equal(standard.material.ink,'#dcdce0');
  assert.equal(JSON.stringify(original),snapshot,'render projection never rewrites saved settings');
  const custom={...original,material:{...original.material,color:'#cc3322',ink:'#112233'}};
  const themedCustom=themeNoteAppearance(custom,{},'standard');
  assert.equal(themedCustom.material.color,'#cc3322');assert.equal(themedCustom.material.ink,'#112233');
  const customPaper={...original,material:{...original.material,color:'#ffeecc'}};
  assert.deepEqual(themeNoteAppearance(customPaper,{},'standard').material,customPaper.material,
    'custom light paper keeps its matching dark ink');
  assert.equal(themeNoteAppearance(original,{},'fantasy'),original);
});
