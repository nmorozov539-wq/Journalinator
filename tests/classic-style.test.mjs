import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import {applyVisualStyle,setVisualTheme,readVisualStyle} from '../scripts/app/visual-style.mjs';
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
test('theme selection saves a per-client choice and restores it on the next root',async()=>{
  const dom=new JSDOM('<body></body>');let selected;
  globalThis.game={settings:{get:()=>selected,set:async(_id,key,value)=>{assert.equal(key,'visualStyle');selected=value;}}};
  const root=dom.window.document.createElement('main');root.className='journalinator-root';
  dom.window.document.body.append(root);applyVisualStyle(root);
  assert.equal(root.dataset.jnVisualStyle,'fantasy');
  await setVisualTheme('fantasy',dom.window.document);
  assert.equal(selected,'fantasy');assert.equal(root.dataset.jnVisualStyle,'fantasy');
  const fresh=root.cloneNode(true);applyVisualStyle(fresh);assert.equal(fresh.dataset.jnVisualStyle,'fantasy');
  selected='unsafe-style';assert.equal(readVisualStyle(),'fantasy');
  dom.window.close();
});
test('theme CSS never overrides saved appearance',()=>{
  const css=readFileSync(new URL('../styles/visual-style-backgrounds.css',import.meta.url),'utf8');
  assert.doesNotMatch(css,/--jn-ap-|jn-card-paper|jn-pin-appearance-art|jn-background/);
});
