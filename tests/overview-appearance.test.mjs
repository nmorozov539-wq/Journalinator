import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {styleCss} from './style-files.mjs';
import {builtinDefinitions} from '../scripts/appearance/builtins.mjs';
import {resolvePin} from '../scripts/appearance/resolve/pin.mjs';
import {renderPin} from '../scripts/appearance/render/pin.mjs';
import {renderLink} from '../scripts/appearance/render/link.mjs';
import {LINK_DEFAULTS} from '../scripts/appearance/defaults.mjs';
import {defaultPenStyle} from '../scripts/link-pen.mjs';
test('overview zoom retains the ruby pin artwork instead of replacing it with a plain circle',()=>{
  const dom=new JSDOM('<style>'+styleCss('styles/toolrail.css')+'</style><div class="jn-canvas jn-compact-zoom"><div class="jn-pin jn-pin-appearance"></div></div>');
  const document=dom.window.document,defs=builtinDefinitions();
  const registry={get:(kind,id)=>defs.find(d=>d.kind===kind&&d.id===id)};
  const appearance=resolvePin({}, {registry,noteAuthorId:'author',playerColorFor:()=> '#26bb66'}).value;
  const pin=document.querySelector('.jn-pin'),svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.classList.add('jn-pin-appearance-art');svg.append(renderPin({appearance,point:{x:0,y:0},document}).fragment);pin.append(svg);
  assert.notEqual(dom.window.getComputedStyle(svg).display,'none');
  assert.match(svg.querySelector('image').getAttribute('href'),/ruby.png$/);
  assert.equal(svg.querySelector('.jn-amber-pin-gem').dataset.playerColor,'#26bb66');
  assert.deepEqual(appearance.size,{width:88,height:88});
});
test('the standard pen paints a three-pixel thread without an extra display multiplier',()=>{
  assert.equal(defaultPenStyle().thickness,3);assert.equal(LINK_DEFAULTS.thickness,3);
  const document=new JSDOM('<body></body>').window.document;
  const paint=renderLink({appearance:{...LINK_DEFAULTS,color:'#6e0d02'},path:'M 0 0 L 100 0',document});
  assert.equal(paint.geometry.thickness,3);
  assert.equal(Number(paint.fragment.querySelector('.jn-ap-link-dark').getAttribute('stroke-width')),3);
});
