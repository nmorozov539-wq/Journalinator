import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BOARD_TEXTURE_DATA as TEXTURES} from '../scripts/board-texture-data.mjs';
import {BoardResourceCache,composeBoard,boardDrawPlan,boardFrameScale,boardBeamScale,boardRasterSize,removeWhiteCornerMatte} from '../scripts/board-raster.mjs';

test('quarter-resolution rail and original corner share the canonical 8192px scale',()=>{
  assert.equal(TEXTURES.size,8192);
  assert.equal(TEXTURES.beam.width,102);
  assert.equal(TEXTURES.beam.height,2048);
  for(const [w,h] of [[480,480],[1000,700],[8192,1200]]) {
    assert.equal(boardFrameScale(w,h),1.5*Math.min(w,h)/8192);
    assert.equal(boardBeamScale(w,h)*102,boardFrameScale(w,h)*408);
    assert.equal(boardBeamScale(w,h)*27,boardFrameScale(w,h)*108,'opaque rail face matches the original corner arm');
    const rail=boardDrawPlan(w,h).find(p=>p.file===TEXTURES.beam.file);
    assert.equal(Math.abs(rail.transform[0]),boardBeamScale(w,h));
    assert.equal(rail.transform[3]*2048,h);
  }
});

test('border-connected white matte disappears, neutral cast shadows retain darkness and bronze stays intact',()=>{
  const pixels=new Uint8ClampedArray([255,255,255,255,200,200,200,255,140,90,35,255]);
  removeWhiteCornerMatte(pixels,3,1);
  assert.deepEqual([...pixels],[0,0,0,0,0,0,0,55,140,90,35,255]);
});

test('white highlights enclosed in bronze are not removed as background',()=>{
  const pixels=new Uint8ClampedArray(5*5*4);
  for(let y=0;y<5;y++)for(let x=0;x<5;x++)pixels.set(
    x===0||y===0||x===4||y===4||x===2&&y===2?[255,255,255,255]:[140,90,35,255],(y*5+x)*4);
  removeWhiteCornerMatte(pixels,5,5);
  assert.equal(pixels[3],0);
  assert.deepEqual([...pixels.slice(48,52)],[255,255,255,255]);
});

test('overview raster uses screen resolution, stable zoom buckets and restores full detail nearby',()=>{
  const overview=boardRasterSize(8192,8192,.087,1);
  assert.deepEqual(overview,{rasterWidth:1024,rasterHeight:1024});
  assert.equal(overview.rasterWidth*overview.rasterHeight*4,4*1024*1024);
  assert.deepEqual(boardRasterSize(8192,8192,.09,1),overview,'small wheel steps reuse one cached size');
  assert.deepEqual(boardRasterSize(8192,8192,.087,2),{rasterWidth:2048,rasterHeight:2048});
  assert.deepEqual(boardRasterSize(8192,8192,1,1),{rasterWidth:8192,rasterHeight:8192});
});

test('proportional frames keep thin rails, square corners and covered joins on wide/tall boards',()=>{
  for (const [width,height] of [[480,480],[1000,700],[8192,1200],[1200,8192],[8192,8192]]) {
    const scale=boardFrameScale(width,height), plan=boardDrawPlan(width,height);
    assert.equal(scale,1.5*Math.min(width,height)/TEXTURES.size);
    const corners=plan.filter(p=>p.file===TEXTURES.corner.file);
    assert.equal(corners.length,4);
    for (const op of corners) {
      assert.equal(Math.abs(op.transform[0]),scale);
      assert.equal(Math.abs(op.transform[3]),scale);
    }
    const point=(matrix,x,y)=>({x:matrix[0]*x+matrix[2]*y+matrix[4],y:matrix[1]*x+matrix[3]*y+matrix[5]});
    const beams=plan.filter(p=>p.file===TEXTURES.beam.file);
    assert.equal(beams.length,4,'one compact rail is reused for every edge');
    const left=beams[0].transform,top=beams[2].transform;
    assert.ok(Math.abs(point(left,0,TEXTURES.beam.height).y-height)<1e-8);
    assert.ok(Math.abs(point(top,0,TEXTURES.beam.height).x-width)<1e-8);
    assert.ok(TEXTURES.beam.hitWidth*scale<Math.min(width,height)*.025);
    const backgrounds=plan.filter(p=>p.file===TEXTURES.background.file);
    assert.ok(backgrounds.every(p=>Math.abs(p.transform[0])===1 && Math.abs(p.transform[3])===1),'backing remains unscaled');
    // Clip rectangles cover the entire inner board, including extreme aspect ratios.
    const clips=[...new Map(backgrounds.map(p=>[p.clip.join(','),p.clip])).values()];
    assert.ok(Math.abs(clips.reduce((area,c)=>area+c[2]*c[3],0)-(width-2*TEXTURES.backingInset*scale)*(height-2*TEXTURES.backingInset*scale))<1e-6);
  }
});

test('same-sized subBoards share pending artwork and pinned resources survive eviction pressure',async()=>{
  let loads=0,disposed=0;
  const cache=new BoardResourceCache({limit:0,load:async()=>{
    loads++; return {value:'image',cost:10,dispose:()=>disposed++};
  }});
  const a=cache.acquire('1000:700'),b=cache.acquire('1000:700');
  assert.equal(a.promise,b.promise);assert.equal(await a.promise,'image');assert.equal(loads,1);
  a.release();a.release();assert.equal(disposed,0,'a duplicate release cannot drop another viewer');
  b.release();assert.equal(disposed,1);assert.equal(cache.bytes,0);
});

test('byte budget evicts the least recently used idle resource and clear releases leftovers',async()=>{
  const disposed=[];
  const cache=new BoardResourceCache({limit:20,load:async key=>({value:key,cost:10,dispose:()=>disposed.push(key)})});
  for(const key of ['a','b']){const lease=cache.acquire(key);await lease.promise;lease.release();}
  const recent=cache.acquire('a');await recent.promise;recent.release();
  const third=cache.acquire('c');await third.promise;third.release();
  assert.deepEqual(disposed,['b']);assert.equal(cache.bytes,20);
  cache.clearUnused();assert.equal(cache.bytes,0);assert.equal(cache.entries.size,0);
});

test('failed work can be retried and cancelled pending leases do not leak resources',async()=>{
  let attempts=0,closed=0,wantedAfterRelease;
  let resolve;
  const cache=new BoardResourceCache({limit:0,load:async(_key,_input,wanted)=>{
    if(++attempts===1)throw Error('decode failure');
    await new Promise(r=>resolve=r);wantedAfterRelease=wanted();
    return {value:'late',cost:20,dispose:()=>closed++};
  }});
  const failed=cache.acquire('x');await assert.rejects(failed.promise,/decode failure/);failed.release();
  const late=cache.acquire('x');await Promise.resolve();late.release();resolve();await late.promise;
  assert.equal(wantedAfterRelease,false);assert.equal(closed,1);assert.equal(cache.bytes,0);
});

test('a board returning onscreen does not inherit an already-cancelled pending render',async()=>{
  const pending=[],disposed=[];
  const cache=new BoardResourceCache({limit:20,load:async()=>{
    const index=pending.length;await new Promise(resolve=>pending.push(resolve));
    return {value:index,cost:10,dispose:()=>disposed.push(index)};
  }});
  const stale=cache.acquire('size');await Promise.resolve();stale.release();
  const current=cache.acquire('size');await Promise.resolve();
  assert.notEqual(stale.promise,current.promise);
  pending[0]();await stale.promise;assert.deepEqual(disposed,[0]);
  pending[1]();assert.equal(await current.promise,1);assert.equal(cache.bytes,10);
  current.release();cache.clearUnused();assert.deepEqual(disposed,[0,1]);
});

function renderHarness({wanted=()=>true,fail=false}={}){
  const calls=[],released=[];
  const ctx={save(){},restore(){},beginPath(){},rect(){},clip(){},transform(){},
    drawImage(...args){calls.push(args);if(fail)throw Error('paint failed');}};
  const surface={width:0,height:0,getContext:()=>ctx,convertToBlob:async()=>new Blob(['board'])};
  let allocated;
  const options={wanted,createCanvas:(width,height)=>{allocated={width,height};surface.width=width;surface.height=height;return surface;},
    acquireSource:file=>({promise:Promise.resolve({file,width:512,height:512}),release:()=>released.push(file)})};
  return {calls,released,surface,options,get allocated(){return allocated;}};
}

test('composition allocates only the chosen rectangle and paints source crops without scaling',async()=>{
  const h=renderHarness();await composeBoard(1000,700,h.options);
  assert.deepEqual(h.allocated,{width:1000,height:700});
  assert.equal(h.calls.length,boardDrawPlan(1000,700).length);
  assert.ok(h.calls.every(args=>args.length===3),'drawImage uses native source dimensions');
  assert.equal(new Set(h.calls.filter(c=>c[0].file===TEXTURES.background.file).map(c=>c[0].file)).size,1);
  assert.equal(h.released.length,h.calls.length);
  assert.equal(h.surface.width,0);assert.equal(h.surface.height,0,'temporary RGBA buffer is released');
});

test('composition frees its source lease and temporary surface when painting fails',async()=>{
  const h=renderHarness({fail:true});await assert.rejects(composeBoard(1000,700,h.options),/paint failed/);
  assert.equal(h.released.length,1);assert.equal(h.surface.width,0);assert.equal(h.surface.height,0);
});

test('overview composition retains the same world draw plan while allocating a smaller bitmap',async()=>{
  const h=renderHarness();
  await composeBoard(8192,8192,{...h.options,rasterWidth:1024,rasterHeight:1024});
  assert.deepEqual(h.allocated,{width:1024,height:1024});
  const plan=boardDrawPlan(8192,8192),backing=plan.filter(p=>p.file===TEXTURES.background.file);
  assert.equal(h.calls.length,plan.length+backing.length*3);
  const bleed=h.calls.filter(args=>args.length===9);
  assert.equal(bleed.length,backing.length*3);
  assert.ok(bleed.some(args=>args[7]===9 && args[8]===512),'one raster pixel extends the edge texels');
  assert.ok(h.calls.filter(args=>args.length===3).length===plan.length,'main source draws retain native coordinates');
  assert.equal(h.surface.width,0);
});

test('superseded compositions do not allocate a canvas or decode background tiles',async()=>{
  const h=renderHarness({wanted:()=>false});
  await assert.rejects(composeBoard(8192,8192,h.options),e=>e.name==='AbortError');
  assert.equal(h.allocated,undefined);assert.equal(h.calls.length,0);
});

