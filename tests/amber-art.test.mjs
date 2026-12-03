import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {builtinDefinitions} from '../scripts/appearance/builtins.mjs';
import {resolveStamp} from '../scripts/appearance/resolve/stamp.mjs';
import {renderStamp} from '../scripts/appearance/render/stamp.mjs';
import {renderLink} from '../scripts/appearance/render/link.mjs';
import {updateAmberThreads} from '../scripts/appearance/render/amber-art.mjs';
import {validateDefinition} from '../scripts/appearance/schema.mjs';

const document=new JSDOM('<!doctype html><body></body>').window.document;
const definitions=builtinDefinitions();
const registry={get:(kind,id)=>definitions.find(d=>d.kind===kind&&d.id===id)??null};

test('four Amber seals register, resolve and paint full artwork with preserved size and corner',()=>{
  for(const name of ['fleur','griffin','laurel','star']) {
    const definitionId=`journalinator:stamp-amber-${name}`;
    assert.equal(validateDefinition(registry.get('stamp',definitionId)).ok,true);
    const values={enabled:true,definitionId,size:160,ink:{type:'literal',value:'#b85347'}};
    const {value}=resolveStamp(values,{registry});
    assert.ok(value);
    const {fragment,box}=renderStamp({appearance:value,slot:{width:300,height:180},document});
    const image=fragment.querySelector('.jn-ap-stamp-wax');
    assert.ok(image);
    assert.match(image.querySelector('image').getAttribute('href'),new RegExp(`seal-${name}\\.png$`));
    assert.ok(image.getAttribute('viewBox'),'transparent padding is cropped from the displayed art');
    assert.equal(image.getAttribute('preserveAspectRatio'),'xMaxYMax meet');
    assert.equal(image.getAttribute('width'),'160');
    assert.equal(image.style.filter,'','original red wax retains its original pixels');
    assert.equal(fragment.querySelector('.jn-ap-stamp-ink'),null,'wax is not flattened into an ink mask');
    assert.deepEqual(box,{x:150,y:36,width:160,height:160,corner:'bottom-right'});
    const tinted=renderStamp({appearance:{...value,ink:'#5a83ad'},slot:{width:300,height:180},document});
    assert.match(tinted.fragment.querySelector('.jn-ap-stamp-wax').style.filter,/hue-rotate/);
    assert.deepEqual(tinted.box,box);
  }
});

test('Amber ropes use all three repeat textures, preserve paths and update in place without stretching repeats',()=>{
  const d='M10 20 Q180 240 400 20';
  for(const [color,variant] of [['#b85347','red'],['#c79848','gold'],['#333333','black']]) {
    const result=renderLink({appearance:{materialId:'journalinator:link-linen',thickness:3,color,
      secondaryColor:'#c79848',pattern:'continuous'},path:d,document});
    const root=result.fragment.firstChild,rope=root.querySelector('.jn-amber-rope');
    assert.ok(rope);
    assert.equal(result.geometry.d,d);
    assert.match(root.querySelector('pattern image').getAttribute('href'),new RegExp(`${variant}-repeat\\.png$`));
    const period=root.querySelector('pattern').getAttribute('width');
    assert.ok(rope.children.length>0&&rope.children.length<=180);
    const node=rope.firstChild;
    updateAmberThreads(root,d);
    assert.equal(rope.firstChild,node);
    updateAmberThreads(root,'M10 20 Q180 70 400 20');
    assert.equal(rope.firstChild,node,'geometry moves existing paint nodes');
    assert.equal(root.querySelector('pattern').getAttribute('width'),period);
    assert.equal(rope.dataset.path,'M10 20 Q180 70 400 20');
    assert.ok([...root.querySelectorAll('.jn-ap-link-layer')].every(path=>path.getAttribute('d')===d),
      'paint helper never mutates authoritative paths');
    updateAmberThreads(root,'M10 20 Q4000 3000 8000 20');
    assert.ok(rope.children.length<=181,'long ropes have bounded decorative nodes');
    assert.equal(root.querySelector('pattern').getAttribute('width'),period,'texture repeats retain their scale');
    updateAmberThreads(root,'M10 20 C10 20 30 40 50 60');
    assert.equal(rope.style.display,'none','unsupported provider geometry keeps its vector fallback');
  }
});

test('routed Amber spans stay separate; other materials and patterns retain their recipes',()=>{
  const appearance={materialId:'journalinator:link-linen',thickness:2.6,color:'#b85347',pattern:'continuous'};
  const result=renderLink({appearance,path:'M10 20 Q50 80 100 20 M300 20 Q350 80 400 20',document});
  const pieces=[...result.fragment.querySelectorAll('.jn-amber-rope rect')];
  assert.ok(pieces.length);
  assert.ok(pieces.every(node=>{
    const x=Number(node.getAttribute('transform').match(/translate\(([^ ]+)/)[1]);
    return x<101||x>=300;
  }),'there is no bridge across disconnected spans');
  for(const override of [{pattern:'interrupted'},{pattern:'alternating'},{materialId:'journalinator:link-double'},{materialId:'ext:linen'}]) {
    const result=renderLink({appearance:{...appearance,...override},path:'M0 0 Q10 10 20 0',document});
    assert.equal(result.fragment.querySelector('.jn-amber-rope'),null);
  }
});

test('overview skips texture-piece updates and detailed paint catches up on zoom-in',()=>{
  const host=document.createElement('div');host.className='jn-compact-zoom';
  const initial='M0 0 Q100 50 200 0',next='M0 0 Q100 80 300 0';
  const result=renderLink({appearance:{materialId:'journalinator:link-linen',thickness:2.6,
    color:'#6e0d02',pattern:'continuous'},path:initial,document});
  host.append(result.fragment);const rope=host.querySelector('.jn-amber-rope');
  updateAmberThreads(host,next);assert.equal(rope.dataset.path,initial);
  host.classList.remove('jn-compact-zoom');updateAmberThreads(host,next);
  assert.equal(rope.dataset.path,next);
});
