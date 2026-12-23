import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {builtinDefinitions} from '../scripts/appearance/builtins.mjs';
import {resolvePin} from '../scripts/appearance/resolve/pin.mjs';
import {renderPin} from '../scripts/appearance/render/pin.mjs';
import {LINK_DEFAULTS} from '../scripts/appearance/defaults.mjs';
import {linkValuesFromPen,ensureLinkPenDefault,clearLinkPenDefaultQueue} from '../scripts/appearance/link-creation.mjs';

const definitions=builtinDefinitions();
const registry={get:(kind,id)=>definitions.find(d=>d.kind===kind&&d.id===id)??null};
const document=new JSDOM('<body></body>').window.document;

test('default/enamel ruby gemstone follows the note author, including a player-color change',()=>{
  const colors={author:'#26bb66',viewer:'#9933cc'};
  const context={registry,noteAuthorId:'author',playerColorFor:id=>colors[id]};
  for(const definitionId of [undefined,'journalinator:pin-default','journalinator:pin-enamel']) {
    const render=()=>{
      const {value}=resolvePin(definitionId?{definitionId}:{},context);
      return renderPin({appearance:value,point:{x:100,y:200},document});
    };
    let result=render(),art=result.fragment.firstChild;
    assert.match(art.querySelector('image').getAttribute('href'),/ruby\.png$/);
    assert.equal(art.querySelector('.jn-amber-pin-gem').dataset.playerColor,colors.author);
    assert.equal(art.querySelector('feFlood').getAttribute('flood-color'),'#000000');
    assert.ok(art.querySelector('feDropShadow'),'pin has a small neutral shadow');
    assert.notEqual(art.querySelector('.jn-amber-pin-gem').dataset.playerColor,colors.viewer);
    const metal=art.querySelector('.jn-ap-pin-art > image');
    assert.ok(metal,'the original full-color metal rim remains painted');
    assert.equal(art.querySelectorAll('feComponentTransfer > *').length,3);
    assert.deepEqual(result.logicalPoint,{x:100,y:200});
    assert.deepEqual(result.hitBox,{x:72,y:172,width:56,height:56});
    colors.author='#1166ff';result=render();art=result.fragment.firstChild;
    assert.equal(art.querySelector('.jn-amber-pin-gem').dataset.playerColor,'#1166ff');
    assert.equal(art.querySelector('feFuncB').getAttribute('tableValues'),'0 1 1');
    colors.author='#26bb66';
  }
});

test('new-link creation defaults carry no colour overrides; the base default stays readable',()=>{
  const palette={link1:'#b85d4d',link2:'#c7a45e',link3:'#3377cc'};
  assert.equal(LINK_DEFAULTS.color.value,'#6e0d02');
  for (const pen of [{current:{}},{current:{color:'link3'}},{current:{color:'link1',secondaryColor:'link2'}}]) {
    const values=linkValuesFromPen(pen,palette);
    assert.equal(Object.hasOwn(values,'color'),false);
    assert.equal(Object.hasOwn(values,'secondaryColor'),false);
    assert.equal(typeof values.materialId,'string');
  }
});

test('an old automatic placement dye updates once and preserves its other settings',async()=>{
  const userId='amber-default-test',palette={link1:'#b85d4d'};
  let revision=0,writes=0,stored={materialId:'journalinator:link-double',thickness:4.7,hang:.18,
    color:{type:'literal',value:palette.link1},secondaryColor:{type:'literal',value:'#ffffff'}};
  const original=structuredClone(stored);
  const appearance={settings:{
    read:()=>({revision,stored:{placement:{link:stored}}}),
    apply:async({expectedRevision,patch})=>{
      assert.equal(expectedRevision,revision);writes++;revision++;
      stored=structuredClone(patch.set.placement.link);return {ok:true};
    }
  }};
  try {
    await ensureLinkPenDefault(appearance,userId,{current:{}},palette);
    assert.equal(writes,1);
    assert.deepEqual(stored,{...original,color:{type:'literal',value:'#6e0d02'}});
    await ensureLinkPenDefault(appearance,userId,{current:{}},palette);
    assert.equal(writes,1);
    stored.color={type:'literal',value:'#123456'};
    await ensureLinkPenDefault(appearance,userId,{current:{}},palette);
    assert.equal(stored.color.value,'#123456');assert.equal(writes,1);
    stored.color={type:'literal',value:palette.link1};
    await ensureLinkPenDefault(appearance,userId,{current:{color:'link1'}},palette);
    assert.equal(writes,1,'an explicit theme-slot selection is not automatic');
  } finally {clearLinkPenDefaultQueue(userId);}
});
