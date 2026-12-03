import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BOARD_TEXTURE_DATA as TEXTURES} from '../scripts/board-texture-data.mjs';
import {BoardResourceCache,composeBoard,boardDrawPlan,boardFrameScale,boardBeamScale,boardRasterSize,removeWhiteCornerMatte,seamlessBackingPixels} from '../scripts/board-raster.mjs';

test('high-resolution rails match the reference thickness without length distortion',()=>{
  for(const [w,h] of [[480,480],[1000,700],[8192,1200],[1200,8192],[8192,8192]]) {
    const scale=boardBeamScale(w,h),corner=boardFrameScale(w,h);
    assert.ok(scale>=.08 && scale<=1.5,'original high-resolution art has only modest scale changes');
    assert.ok(Math.abs((108*scale)/Math.min(w,h)-.019775390625)<1e-12,'wooden frame is about 2 percent of the short side');
    assert.equal(corner*108,scale*108,'visible faces share the same width');
    for(const op of boardDrawPlan(w,h).filter(p=>p.file===TEXTURES.beam.file)) {
      const [a,b,c,d]=op.transform;
      assert.equal(Math.hypot(a,b),scale);
      assert.equal(Math.hypot(c,d),scale,'longitudinal scale equals thickness scale');
      assert.equal(Math.abs(a*c+b*d),0);
      assert.ok(op.source[1]>=8 && op.source[1]+op.source[3]<=8004+1e-9);
      assert.ok(op.source[3]>0 && op.source[3]<=7996+1e-9);
    }
  }
});

test('lengthening an edge crops more of the strip at the same decoration scale',()=>{
  function sourcePoint(w,h,side,x,y) {
    const op=boardDrawPlan(w,h).find(p=>p.side===side && x>=p.clip[0] && y>=p.clip[1]
      && x<p.clip[0]+p.clip[2] && y<p.clip[1]+p.clip[3]);
    const [a,b,c,d,tx,ty]=op.transform,det=a*d-b*c;
    return [op.source[0]+(d*(x-tx)-c*(y-ty))/det,
      op.source[1]+(-b*(x-tx)+a*(y-ty))/det];
  }
  for(const [side,x,y] of [['top',350,10],['left',10,350]]) {
    const scale=boardBeamScale(2000,1500);
    const expected=[10/scale,8+350/scale];
    assert.deepEqual(sourcePoint(2000,1500,side,x,y),expected);
    assert.deepEqual(sourcePoint(8192,1500,side,x,y),expected);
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

test('cropped strips cover every edge and four corners keep matching proportions',()=>{
  for(const [width,height] of [[480,480],[1000,700],[8192,1200],[1200,8192],[8192,8192]]) {
    const scale=boardFrameScale(width,height),railScale=boardBeamScale(width,height);
    const plan=boardDrawPlan(width,height);
    const corners=plan.filter(p=>p.file===TEXTURES.corner.file);
    assert.equal(corners.length,4);
    for(const op of corners) {
      assert.equal(Math.abs(op.transform[0]),scale);
      assert.equal(Math.abs(op.transform[3]),scale);
    }
    for(const side of ['left','right','top','bottom']) {
      const vertical=side==='left'||side==='right',axis=vertical?1:0;
      const strips=plan.filter(p=>p.side===side);
      let end=0;
      for(const op of strips) {
        assert.ok(Math.abs(op.clip[axis]-end)<1e-8);
        const extent=op.clip[axis+2];
        assert.ok(Math.abs(op.source[3]*railScale-extent)<1e-8);
        end+=extent;
      }
      assert.ok(Math.abs(end-(vertical?height:width))<1e-8);
    }
    const backgrounds=plan.filter(p=>p.file===TEXTURES.background.file);
    assert.ok(backgrounds.every(p=>Math.abs(p.transform[0])===1 && Math.abs(p.transform[3])===1));
    const inset=TEXTURES.backingInset*railScale;
    assert.ok(Math.abs(backgrounds.reduce((sum,p)=>sum+p.clip[2]*p.clip[3],0)
      -(width-2*inset)*(height-2*inset))<1e-6);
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
  const calls=[],released=[],transforms=[];
  const ctx={save(){},restore(){},beginPath(){},rect(){},clip(){},transform(...matrix){transforms.push(matrix);},
    drawImage(...args){calls.push(args);if(fail)throw Error('paint failed');},
    createPattern(image,repeat){assert.equal(repeat,'repeat');return {image};},
    fillRect(...args){calls.push([this.fillStyle.image,...args]);if(fail)throw Error('paint failed');}};
  const surface={width:0,height:0,getContext:()=>ctx,convertToBlob:async()=>new Blob(['board'])};
  let allocated;
  const options={wanted,createCanvas:(width,height)=>{allocated={width,height};surface.width=width;surface.height=height;return surface;},
    acquireSource:file=>({promise:Promise.resolve({file,
      width:file===TEXTURES.background.file?TEXTURES.background.width:512,
      height:file===TEXTURES.background.file?TEXTURES.background.height:512}),release:()=>released.push(file)})};
  return {calls,released,transforms,surface,options,get allocated(){return allocated;}};
}

test('composition allocates only the chosen rectangle and paints source crops without scaling',async()=>{
  const h=renderHarness();await composeBoard(1000,700,h.options);
  assert.deepEqual(h.allocated,{width:1000,height:700});
  assert.equal(h.calls.length,boardDrawPlan(1000,700).length);
  assert.ok(h.calls.filter(args=>args[0].file===TEXTURES.beam.file).every(args=>args.length===9 && args[3]===args[7] && args[4]===args[8]),'source crops retain native dimensions');
  assert.equal(new Set(h.calls.filter(c=>c[0].file===TEXTURES.background.file).map(c=>c[0].file)).size,1);
  assert.equal(h.released.length,boardDrawPlan(1000,700).length);
  assert.equal(h.surface.width,0);assert.equal(h.surface.height,0,'temporary RGBA buffer is released');
});

test('composition frees its source lease and temporary surface when painting fails',async()=>{
  const h=renderHarness({fail:true});await assert.rejects(composeBoard(1000,700,h.options),/paint failed/);
  assert.equal(h.released.length,1);assert.equal(h.surface.width,0);assert.equal(h.surface.height,0);
});

test('fractional board bounds allocate whole pixels without stretching native artwork to fill them',async()=>{
  const h=renderHarness();await composeBoard(1000.25,700.5,h.options);
  const plan=boardDrawPlan(1000.25,700.5);
  assert.deepEqual(h.allocated,{width:1001,height:701});
  assert.equal(h.transforms.length,plan.length,'native paint has no extra fractional stretch transform');
  assert.deepEqual(h.transforms[0],plan[0].transform);
});

test('overview composition retains the same world draw plan while allocating a smaller bitmap',async()=>{
  const h=renderHarness();
  await composeBoard(8192,8192,{...h.options,rasterWidth:1024,rasterHeight:1024});
  assert.deepEqual(h.allocated,{width:1024,height:1024});
  const plan=boardDrawPlan(8192,8192);
  assert.equal(h.calls.length,plan.length,'one continuous pattern replaces separate backing tiles');
  assert.equal(h.calls.filter(args=>args[0].file===TEXTURES.background.file).length,1);
  assert.equal(h.calls.filter(args=>args[0].file===TEXTURES.background.file)[0].length,5);
  assert.equal(h.calls.filter(args=>args.length===3).length,4,'corner art retains its native coordinates');
  assert.equal(h.surface.width,0);
});

test('superseded compositions do not allocate a canvas or decode background tiles',async()=>{
  const h=renderHarness({wanted:()=>false});
  await assert.rejects(composeBoard(8192,8192,h.options),e=>e.name==='AbortError');
  assert.equal(h.allocated,undefined);assert.equal(h.calls.length,0);
});


test('periodic overlap blending joins adjacent source texels without mirrored folds',()=>{
  const source=new Uint8ClampedArray(8*8*4);
  for(let y=0;y<8;y++)for(let x=0;x<8;x++)source.set([x*5+y*11,x*5+y*11,x*5+y*11,255],(y*8+x)*4);
  const original=source.slice(),tile=seamlessBackingPixels(source,8,8,2);
  assert.equal(tile.width,6);assert.equal(tile.height,6);
  const value=(x,y)=>tile.data[(y*6+x)*4];
  assert.equal(value(0,3)-value(5,3),5,'horizontal wrap continues the next source texel');
  assert.equal(value(3,0)-value(3,5),11,'vertical wrap continues the next source texel');
  assert.equal(value(3,3),source[(3*8+3)*4],'interior texels remain exact');
  assert.deepEqual(source,original,'source image stays unchanged');
});

test('backing uses one unscaled repeat pattern with no mirror transforms',()=>{
  const backing=boardDrawPlan(8192,8192).filter(op=>op.file===TEXTURES.background.file);
  assert.equal(backing.length,1);assert.equal(backing[0].pattern,true);
  assert.deepEqual(backing[0].transform.slice(0,4),[1,0,0,1]);
});
