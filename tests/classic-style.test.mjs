import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import {visualStylePicker,bindVisualStylePicker,readVisualStyle} from '../scripts/app/visual-style.mjs';
import {mountOwnedPopup,removeOwnedPopup} from '../scripts/app/owned-popup.mjs';
test('owned popups use the browser top layer when available and remove it on close',()=>{
  const dom=new JSDOM('<body></body>'), element=dom.window.document.createElement('div');
  let visible=false;element.showPopover=()=>{visible=true;};element.hidePopover=()=>{visible=false;};
  mountOwnedPopup(element,dom.window.document.body);
  assert.equal(visible,true);assert.equal(element.getAttribute('popover'),'manual');
  assert.equal(element.style.zIndex,'2147483000');
  removeOwnedPopup(element);assert.equal(visible,false);assert.equal(element.isConnected,false);
  dom.window.close();
});
test('style button saves a per-client choice and restores it on the next root',async()=>{
  const dom=new JSDOM('<body></body>');let selected;
  globalThis.game={settings:{get:()=>selected,set:async(_id,key,value)=>{assert.equal(key,'visualStyle');selected=value;}}};
  const root=dom.window.document.createElement('main');root.className='journalinator-root';
  root.innerHTML=visualStylePicker({t:key=>key,escape:s=>s,tooltipAttrs:s=>`aria-label="${s}"`});
  dom.window.document.body.append(root);bindVisualStylePicker(root);
  assert.equal(root.dataset.jnVisualStyle,'fantasy');
  root.querySelector('[data-jn-visual-style-choice="fantasy"]').click();
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(selected,'fantasy');assert.equal(root.dataset.jnVisualStyle,'fantasy');
  const fresh=root.cloneNode(true);bindVisualStylePicker(fresh);assert.equal(fresh.dataset.jnVisualStyle,'fantasy');
  assert.equal(fresh.querySelector('[data-jn-visual-style-choice="fantasy"]').getAttribute('aria-pressed'),'true');
  selected='unsafe-style';assert.equal(readVisualStyle(),'fantasy');
  dom.window.close();
});
test('classic style restores the v0.2.0 palette without changing card geometry',()=>{
  const css=readFileSync(new URL('../styles/visual-style-backgrounds.css',import.meta.url),'utf8');
  assert.match(css,/#1b1b1d/);assert.match(css,/#a393f2/);assert.match(css,/#2b2b31/);
  assert.doesNotMatch(css,/font-size:/,'readable text scale is preserved');
  assert.doesNotMatch(css,/\.jn-card\s*\{[^}]*\bwidth:/s,'style does not change note sizing');
});
