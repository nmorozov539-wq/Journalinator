import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resizeBoardEdge,planBoardAction} from '../scripts/visual-boards.mjs';

test('each corner resizes both axes and keeps the opposite corner fixed',()=>{
  const b={x:100,y:200,width:1200,height:900,createdBy:'u'};
  const expected={
    'top-left':{x:200,y:250,width:1100,height:850},'top-right':{x:100,y:250,width:1300,height:850},
    'bottom-left':{x:200,y:200,width:1100,height:950},'bottom-right':{x:100,y:200,width:1300,height:950}
  };
  for(const [edge,rect] of Object.entries(expected)) {
    const result=resizeBoardEdge(b,edge,100,50);
    for(const key of ['x','y','width','height'])assert.equal(result[key],rect[key],`${edge}: ${key}`);
  }
  const min=resizeBoardEdge(b,'left',99999,0);
  assert.equal(min.width,480);assert.equal(min.x+min.width,b.x+b.width);
  const max=resizeBoardEdge(b,'top',0,-99999);
  assert.equal(max.height,8192);assert.equal(max.y+max.height,b.y+b.height);
});

test('left/top resize persists origin and dimensions in one patch, leaving notes fixed',()=>{
  const b={x:100,y:200,width:1200,height:900,createdBy:'u'};
  const layout={subBoards:{a:b},cards:{n:{x:300,y:400}}};
  const action={action:'resize',id:'a',x:50,y:100,width:1250,height:1000};
  const plan=planBoardAction(layout,action,'u');
  assert.deepEqual(plan.noteIds,[]);
  assert.equal(plan.patch['subBoards.a.x'],50);assert.equal(plan.patch['subBoards.a.y'],100);
  assert.equal(Object.keys(plan.patch).some(k=>k.startsWith('cards.')),false);
  assert.equal(planBoardAction(layout,{...action,x:NaN},'u'),null);
});
