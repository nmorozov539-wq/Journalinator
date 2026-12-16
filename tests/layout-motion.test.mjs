import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planLayoutMotion, planBoardAction } from '../scripts/visual-boards.mjs';
import { keyedBoardChanges } from '../scripts/socket/handlers/visual-boards.mjs';

const board = (x, name) => ({x,y:0,width:1200,height:900,name,createdBy:'gm'});
const fixture = () => ({
  subBoards:{a:board(0,'A'),b:board(1200,'B')},
  cards:{n:{x:900,y:200,boardId:'a',rotation:16,autoSizeOrigin:{x:950,y:200}},
    other:{x:1350,y:300,boardId:'b',autoSizeOrigin:{x:1400,y:300}}},
  pins:{p:{x:1100,y:400,boardId:'a',noteId:''},attached:{x:.5,y:.5,noteId:'n'}},
  labels:{l:{x:1500,y:500,boardId:'b'}}
});
const motion = (kind,id,item,dx,dy) => ({kind,id,x:item.x+dx,y:item.y+dy,
  expected:{x:item.x,y:item.y,boardId:item.boardId,
    ...(kind==='cards'?{origin:item.autoSizeOrigin??null}:{})}});

test('one mixed motion transfers only crossed members and preserves links and attached items',()=>{
  const layout=fixture();
  const motions=[motion('cards','n',layout.cards.n,300,0),
    motion('pins','p',layout.pins.p,300,0),
    motion('labels','l',layout.labels.l,-100,0)];
  const plan=planLayoutMotion(layout,motions);
  assert.ok(plan);
  assert.deepEqual(plan.noteIds,['n']);
  assert.equal(plan.patch['cards.n.boardId'],'b');
  assert.equal(plan.patch['pins.p.boardId'],'b');
  assert.equal(plan.patch['labels.l.boardId'],undefined);
  assert.deepEqual(plan.patch['cards.n.autoSizeOrigin'],{x:1250,y:200});
  assert.equal(Object.keys(plan.patch).some(path=>path.includes('attached')),false);
  assert.equal(Object.keys(keyedBoardChanges(plan.patch)).length,Object.keys(plan.patch).length);
});

test('a gap, frame, stale member or attached pin rejects the whole plan',()=>{
  const layout=fixture();
  const card=motion('cards','n',layout.cards.n,300,0);
  const pin=motion('pins','p',layout.pins.p,300,0);
  assert.equal(planLayoutMotion(layout,[card,{...pin,x:1205}]),null);
  assert.equal(planLayoutMotion(layout,[card,{...pin,x:100001}]),null);
  assert.equal(planLayoutMotion(layout,[card,{...pin,expected:{...pin.expected,x:1099}}]),null);
  assert.equal(planLayoutMotion(layout,[card,motion('pins','attached',layout.pins.attached,1,1)]),null);
  assert.equal(planLayoutMotion(layout,[card,{...card}]),null);
});

test('an unassigned creation-era card remains movable without implicit adoption',()=>{
  const layout=fixture();
  layout.cards.fresh={x:3000,y:3000,boardId:'',autoSizeOrigin:{x:3100,y:3000}};
  const plan=planLayoutMotion(layout,[motion('cards','fresh',layout.cards.fresh,50,20)]);
  assert.ok(plan);
  assert.equal(plan.patch['cards.fresh.boardId'],undefined);
  assert.deepEqual(plan.patch['cards.fresh.autoSizeOrigin'],{x:3150,y:3020});
});

test('known stale board geometry, member set and member position refuse a board move',()=>{
  const layout=fixture();
  const expected={board:{...layout.subBoards.a},members:{cards:['n'],pins:['p'],labels:[]},
    positions:{cards:{n:{x:900,y:200,boardId:'a',origin:{x:950,y:200}}},
      pins:{p:{x:1100,y:400,boardId:'a'}},labels:{}}};
  assert.ok(planBoardAction(layout,{action:'move',id:'a',dx:0,dy:900,expected},'player'));
  layout.cards.n.x++;
  assert.equal(planBoardAction(layout,{action:'move',id:'a',dx:0,dy:900,expected},'player'),null);
  layout.cards.n.x--;
  layout.labels.new={x:400,y:400,boardId:'a'};
  assert.equal(planBoardAction(layout,{action:'delete',id:'a',expected},'player'),null);
});
