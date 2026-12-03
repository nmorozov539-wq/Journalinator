import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyDefaultWood,WOOD_DEFAULT_SETTING} from '../scripts/appearance/default-background.mjs';
import {getTheme} from '../scripts/styles/themes.mjs';
import {builtinDefinitions} from '../scripts/appearance/builtins.mjs';

test('Absolute BG uses its native 4K size in both theme and canonical texture',()=>{
  assert.equal(getTheme('dark-wood').materials.board.size,4096);
  const tile=builtinDefinitions().find(d=>d.id==='journalinator:texture-board-dark-wood');
  assert.deepEqual(tile.defaults.tileSize,{width:4096,height:4096});
  assert.ok(tile.defaults.asset.src.endsWith('/absolute-bg-4k.webp'));
});
test('main wood default applies once through the revision-checked background writer',async()=>{
  const state=new Map([['boardTheme','stylized']]),writes=[];
  const settings={get:(_module,key)=>state.get(key),set:async(_module,key,value)=>state.set(key,value)};
  const appearance={definitions:{get:()=>({id:'journalinator:background-dark-wood',defaults:{texture:{enabled:true,
    definitionId:'journalinator:texture-board-dark-wood',scale:1,strength:1}}})},settings:{
    read:()=>({revision:7}),apply:async write=>{writes.push(write);return {ok:true};}}};
  const user={id:'gm',isGM:true};
  assert.equal(await applyDefaultWood({settings,user,activeGM:user,appearance}),true);
  assert.equal(state.get('boardTheme'),'dark-wood');assert.equal(state.get(WOOD_DEFAULT_SETTING),true);
  assert.equal(writes.length,1);assert.equal(writes[0].expectedRevision,7);
  assert.equal(writes[0].patch.set.background.definitionId,'journalinator:background-dark-wood');
  state.set('boardTheme','cork-photo');
  assert.equal(await applyDefaultWood({settings,user,activeGM:user,appearance}),false);
  assert.equal(state.get('boardTheme'),'cork-photo','later chosen backgrounds persist');assert.equal(writes.length,1);
});

