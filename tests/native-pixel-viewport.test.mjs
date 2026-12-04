import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createViewportController,nativeZoomLimit} from '../scripts/app/canvas/viewport.mjs';
import {boardRasterSize} from '../scripts/board-raster.mjs';

test('maximum zoom maps one source pixel to one physical pixel at browser and OS scaling levels',()=>{
  for(const dpr of [.8,1,1.25,1.5,2,3]) {
    const zoom=nativeZoomLimit(dpr);
    assert.ok(Math.abs(zoom*dpr-1)<1e-12);
    assert.ok(Math.abs((8192*zoom)/(1920/dpr)-8192/1920)<1e-12,'8K remains 4.267 FHD screen widths');
    assert.deepEqual(boardRasterSize(8192,8192,zoom,dpr),{rasterWidth:8192,rasterHeight:8192});
  }
});

function fixture(dpr) {
  const classes=new Set();
  const host={view:{x:0,y:0,k:1},layout:{cards:{a:{x:0,y:0}}},cardEls:new Map(),
    root:{ownerDocument:{defaultView:{devicePixelRatio:dpr}},
      getBoundingClientRect:()=>({left:0,top:0,width:1920/dpr,height:1080/dpr}),
      style:{setProperty(){}},classList:{toggle(name,on){on?classes.add(name):classes.delete(name);}}},world:{style:{}},
    _afterViewTransform(){},_syncFloatingToolbar(){}};
  return {host,classes,controller:createViewportController(host)};
}

test('wheel, restored views, initial camera and fit respect physical native zoom',()=>{
  for(const dpr of [.8,1,1.25,2,3]) {
    const {host,classes,controller:c}=fixture(dpr),cap=nativeZoomLimit(dpr);
    assert.ok(host.view.k<=cap);
    c.setView({x:0,y:0,k:20});assert.equal(host.view.k,cap);
    assert.equal(classes.size,0,'physical native zoom retains full rendering detail');
    c.zoomAt(100,100,20);assert.equal(host.view.k,cap);
    c.fitBounds({x:0,y:0,w:1,h:1},{padding:0,maxZoom:20});assert.equal(host.view.k,cap);
    c.centerOnContent();assert.ok(host.view.k<=cap);
  }
});

test('changing display density clamps an already open camera on its next transform',()=>{
  const {host,controller:c}=fixture(1);c.setView({x:0,y:0,k:1});
  host.root.ownerDocument.defaultView.devicePixelRatio=1.25;c.applyTransform();
  assert.equal(host.view.k,.8);
});

test('transform-only rendering preserves explicitly supplied geometry for pin and appearance adapters',()=>{
  const {host,controller:c}=fixture(1);
  host.view={x:10,y:20,k:2};c.applyTransform();
  assert.deepEqual(host.view,{x:10,y:20,k:2});
  assert.equal(host.world.style.transform,'translate(10px, 20px) scale(2)');
});
