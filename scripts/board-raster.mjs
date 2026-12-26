import { BOARD_TEXTURE_DATA as TEXTURES } from './board-texture-data.mjs';

export const BOARD_BACKING_INSET = TEXTURES.backingInset;
export const SOURCE_CACHE_BYTES = 32 * 1024 * 1024;
export const ARTWORK_CACHE_BYTES = 128 * 1024 * 1024;

/** Discrete display resolutions keep zoomed-out boards out of 8192px GPU textures. */
export function boardRasterSize(width,height,zoom=1,pixelRatio=1) {
  const wanted=Math.max(1/16,Math.min(1,Math.max(.01,zoom)*Math.max(1,pixelRatio)*1.25));
  const scale=Math.min(1,2**Math.ceil(Math.log2(wanted)));
  return {rasterWidth:Math.max(1,Math.ceil(width*scale)),rasterHeight:Math.max(1,Math.ceil(height*scale))};
}

/** Match the supplied size reference; the original high-resolution rail needs at most 1.5x. */
export const boardBeamScale = (width, height) => Math.max(TEXTURES.frame.minScale,
  Math.min(TEXTURES.frame.maxScale,1.5*Math.min(width,height)/TEXTURES.frame.referenceSize));
/** Match the visible corner arm to the wooden face, excluding transparent shadows. */
export const boardFrameScale = (width, height) => boardBeamScale(width,height)
  * TEXTURES.beam.hitWidth / TEXTURES.corner.armWidth;

/** Remove only the border-connected neutral matte while retaining its cast shadow.
 * The supplied RGB source file remains unchanged on disk.
 */
export function removeWhiteCornerMatte(data,width,height) {
  const visited=new Uint8Array(width*height),queue=new Int32Array(width*height);
  let head=0,tail=0;
  const visit=(x,y)=>{
    if(x<0 || y<0 || x>=width || y>=height) return;
    const index=y*width+x;
    if(visited[index]) return;
    visited[index]=1;
    const i=index*4;
    if(Math.max(data[i],data[i+1],data[i+2])-Math.min(data[i],data[i+1],data[i+2])<=24) queue[tail++]=index;
  };
  for(let x=0;x<width;x++){visit(x,0);visit(x,height-1);}
  for(let y=0;y<height;y++){visit(0,y);visit(width-1,y);}
  while(head<tail) {
    const index=queue[head++],i=index*4;
    const gray=Math.round((data[i]+data[i+1]+data[i+2])/3);
    data[i+3]=Math.round(data[i+3]*(255-gray)/255);
    data[i]=data[i+1]=data[i+2]=0;
    const x=index%width,y=Math.floor(index/width);
    visit(x-1,y);visit(x+1,y);visit(x,y-1);visit(x,y+1);
  }
  return data;
}

const createBoardCanvas=(w,h)=>typeof OffscreenCanvas==='function' ? new OffscreenCanvas(w,h)
  : Object.assign(document.createElement('canvas'),{width:w,height:h});

export function boardCornerCanvas(image,{createCanvas=createBoardCanvas}={}) {
  const canvas=createCanvas(image.width,image.height),ctx=canvas.getContext('2d');
  if(!ctx) throw new Error('Board corner canvas unavailable');
  ctx.drawImage(image,0,0);
  const pixels=ctx.getImageData(0,0,image.width,image.height);
  removeWhiteCornerMatte(pixels.data,image.width,image.height);
  ctx.putImageData(pixels,0,0);
  return canvas;
}

/** Periodic overlap blend: keep source texel density and remove edge jumps without mirroring. */
export function seamlessBackingPixels(source,width,height,overlap) {
  const w=width-overlap,h=height-overlap;
  if(!(overlap>0&&overlap<=Math.min(width,height)/2)) throw new Error('Invalid board texture overlap');
  const data=new Uint8ClampedArray(w*h*4);
  const weight=p=>{const t=Math.min(1,p/overlap);return t*t*(3-2*t);};
  for(let y=0;y<h;y++) {
    const fy=weight(y),otherY=y<overlap?y+h:y;
    for(let x=0;x<w;x++) {
      const out=(y*w+x)*4,base=(y*width+x)*4;
      if(x>=overlap&&y>=overlap) {
        data[out]=source[base];data[out+1]=source[base+1];data[out+2]=source[base+2];data[out+3]=source[base+3];continue;
      }
      const fx=weight(x),otherX=x<overlap?x+w:x;
      const bx=(y*width+otherX)*4,by=(otherY*width+x)*4,bxy=(otherY*width+otherX)*4;
      for(let c=0;c<4;c++) data[out+c]=source[base+c]*fx*fy+source[bx+c]*(1-fx)*fy
        +source[by+c]*fx*(1-fy)+source[bxy+c]*(1-fx)*(1-fy);
    }
  }
  return {data,width:w,height:h};
}

export function boardBackingCanvas(image,{createCanvas=createBoardCanvas}={}) {
  const source=createCanvas(image.width,image.height),ctx=source.getContext('2d');
  if(!ctx) throw new Error('Board backing canvas unavailable');
  try {
    ctx.drawImage(image,0,0);
    const pixels=ctx.getImageData(0,0,image.width,image.height);
    const tile=seamlessBackingPixels(pixels.data,image.width,image.height,TEXTURES.background.overlap);
    const canvas=createCanvas(tile.width,tile.height),out=canvas.getContext('2d');
    if(!out) throw new Error('Board tile canvas unavailable');
    const result=out.createImageData(tile.width,tile.height);result.data.set(tile.data);out.putImageData(result,0,0);
    return canvas;
  } finally {source.width=0;source.height=0;}
}

/** Ref-counted, byte-bounded LRU. Pending consumers can release before decoding finishes. */
export class BoardResourceCache {
  constructor({ limit, load }) {
    this.limit = limit; this.load = load; this.entries = new Map(); this.bytes = 0; this.clock = 0;
  }
  acquire(key, input) {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { refs: 0, cost: 0, resource: null, time: 0 };
      this.entries.set(key, entry);
      entry.promise = Promise.resolve().then(() => this.load(key, input, () => entry.refs > 0))
        .then(resource => {
          if (entry.retired) { resource.dispose?.(); return resource.value; }
          entry.resource = resource; entry.cost = resource.cost; this.bytes += resource.cost;
          this.trim(); return resource.value;
        }, error => {
          if (this.entries.get(key) === entry) this.entries.delete(key);
          throw error;
        });
    }
    entry.refs++; entry.time = ++this.clock;
    let released = false;
    return { promise: entry.promise, release: () => {
      if (released) return;
      released = true; entry.refs--; entry.time = ++this.clock;
      if (!entry.refs && !entry.resource) {
        entry.retired = true;
        if (this.entries.get(key) === entry) this.entries.delete(key);
      }
      this.trim();
    } };
  }
  trim() {
    for (const [key, entry] of [...this.entries].sort((a,b) => a[1].time - b[1].time)) {
      if (this.bytes <= this.limit) break;
      if (entry.refs || !entry.resource) continue;
      this.entries.delete(key); this.bytes -= entry.cost; entry.resource.dispose?.();
    }
  }
  clearUnused() {
    for (const [key, entry] of this.entries) {
      if (entry.refs || !entry.resource) continue;
      this.entries.delete(key); this.bytes -= entry.cost; entry.resource.dispose?.();
    }
  }
}

/** Crop native backing and rail images; never stretch a strip to fit an edge. */
export function boardDrawPlan(width, height) {
  const scale = boardFrameScale(width,height);
  const inset = BOARD_BACKING_INSET * boardBeamScale(width,height);
  const backing = [inset,inset,Math.max(0,width-2*inset),Math.max(0,height-2*inset)];
  const plan = [];
  const bg = TEXTURES.background;
  const originX=Math.round(backing[0]),originY=Math.round(backing[1]);
  // One wrapping pattern avoids separately filtered tile edges and mirrored-fold artifacts.
  plan.push({file:bg.file,x:0,y:0,pattern:true,
    fill:[backing[0]-originX,backing[1]-originY,backing[2],backing[3]],clip:backing,
    transform:[1,0,0,1,originX,originY]});
  const beam=TEXTURES.beam;
  const beamScale=boardBeamScale(width,height);
  const span=beam.sourceLength*beamScale;
  for(const side of ['left','right','top','bottom']) {
    const vertical=side==='left'||side==='right',length=vertical?height:width;
    for(let i=0;i*span<length;i++) {
      const start=i*span,extent=Math.min(span,length-start),sourceHeight=extent/beamScale;
      const flip=i%2===1,axisScale=flip?-beamScale:beamScale;
      const offset=start+(flip?extent:0);
      const transform=side==='left'?[beamScale,0,0,axisScale,0,offset]
        :side==='right'?[-beamScale,0,0,axisScale,width,offset]
        :side==='top'?[0,beamScale,axisScale,0,offset,0]
        :[0,-beamScale,axisScale,0,offset,height];
      // Source end caps are omitted; mirrored continuation joins identical texels.
      const sourceY=beam.sourceStart+(flip?beam.sourceLength-sourceHeight:0);
      plan.push({file:beam.file,side,x:0,y:0,source:[0,sourceY,beam.width,sourceHeight],
        clip:vertical?[0,start,width,extent]:[start,0,extent,height],transform});
    }
  }
  const corners=[[scale,0,0,scale,0,0],[-scale,0,0,scale,width,0],
    [scale,0,0,-scale,0,height],[-scale,0,0,-scale,width,height]];
  for(let i=0;i<4;i++) plan.push({...TEXTURES.corner,transform:corners[i],
    clip:[i%2*width/2,Math.floor(i/2)*height/2,width/2,height/2]});
  return plan;
}

export function boardImageMarkup(width, height) {
  const w=Math.ceil(width), h=Math.ceil(height);
  return `<img class="jn-board-art" width="${w}" height="${h}" alt="" aria-hidden="true" draggable="false" decoding="async" style="width:${w}px;height:${h}px;max-width:none;max-height:none"><canvas class="jn-board-art jn-board-bitmap" aria-hidden="true" style="width:${w}px;height:${h}px"></canvas>`;
}

const cancelled = () => Object.assign(new Error('Board render superseded'), { name:'AbortError' });
export const boardRasterSupported = () => typeof globalThis.createImageBitmap === 'function'
  && (typeof globalThis.OffscreenCanvas === 'function' || typeof globalThis.document !== 'undefined');

const sources = new BoardResourceCache({ limit:SOURCE_CACHE_BYTES, load:async (file) => {
  const response = await fetch(TEXTURES.base + file + '?v=' + TEXTURES.revision);
  if (!response.ok) throw new Error(`Board texture: ${response.status} (${file})`);
  let image = await createImageBitmap(await response.blob());
  if((file===TEXTURES.corner.file && TEXTURES.corner.whiteMatte) || file===TEXTURES.background.file) {
    let canvas;
    try { canvas=file===TEXTURES.background.file?boardBackingCanvas(image):boardCornerCanvas(image);
      const prepared=await createImageBitmap(canvas); image.close(); image=prepared; }
    catch(error) { image.close();throw error; }
    finally { if(canvas) { canvas.width=0;canvas.height=0; } }
  }
  return { value:image, cost:image.width*image.height*4, dispose:()=>image.close() };
} });

let renderQueue = Promise.resolve();
export async function composeBoard(width, height, { acquireSource, createCanvas, wanted=()=>true,
  rasterWidth=Math.ceil(width),rasterHeight=Math.ceil(height), output="blob" } = {}) {
  acquireSource ??= file => sources.acquire(file);
  createCanvas ??= (w,h) => typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w,h)
    : Object.assign(document.createElement('canvas'), { width:w, height:h });
  if (!wanted()) throw cancelled();
  const canvas = createCanvas(rasterWidth,rasterHeight);
  const sx=rasterWidth/Math.ceil(width),sy=rasterHeight/Math.ceil(height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Board canvas unavailable');
    ctx.imageSmoothingQuality='high';
    if (sx!==1 || sy!==1) ctx.transform(sx,0,0,sy,0,0);
    for (const operation of boardDrawPlan(width,height)) {
      if (!wanted()) throw cancelled();
      const source = acquireSource(operation.file);
      try {
        const image = await source.promise;
        if (!wanted()) throw cancelled();
        ctx.save();
        try {
          const matrix=operation.transform??[1,0,0,1,0,0];
          const native=Math.abs(Math.hypot(matrix[0]*sx,matrix[1]*sy)-1)<1e-9
            && Math.abs(Math.hypot(matrix[2]*sx,matrix[3]*sy)-1)<1e-9;
          // Even a high-quality filter can soften a 1:1 crop. Keep native texels exact.
          ctx.imageSmoothingEnabled=!native;
          ctx.imageSmoothingQuality=native?'low':'high';
          ctx.beginPath(); ctx.rect(...operation.clip); ctx.clip();
          if (operation.transform) ctx.transform(...operation.transform);
          // Crop a source rectangle without stretching it along the rail.
          if(operation.pattern) {
            if(native) {
              const [x,y,w,h]=operation.fill;
              // Exact copies share one backing clip; there are no per-tile alpha edges.
              for(let ty=Math.floor(y/image.height)*image.height;ty<y+h;ty+=image.height)
                for(let tx=Math.floor(x/image.width)*image.width;tx<x+w;tx+=image.width)
                  ctx.drawImage(image,tx,ty);
            } else {
              const pattern=ctx.createPattern(image,'repeat');
              if(!pattern) throw new Error('Board texture pattern unavailable');
              ctx.fillStyle=pattern;ctx.fillRect(...operation.fill);
            }
          } else if(operation.source) ctx.drawImage(image,...operation.source,
            operation.x,operation.y,operation.source[2],operation.source[3]);
          else ctx.drawImage(image,operation.x,operation.y);
        } finally { ctx.restore(); }
      } finally { source.release(); }
    }
    if (!wanted()) throw cancelled();
    if (output === "bitmap") {
      try { return await createImageBitmap(canvas); }
      catch (error) {
        if (!wanted()) throw cancelled();
        // Some renderers cannot snapshot an OffscreenCanvas. Use the existing PNG path.
      }
    }
    return canvas.convertToBlob ? await canvas.convertToBlob({type:'image/png'})
      : await new Promise((resolve,reject) => canvas.toBlob(blob => blob ? resolve(blob)
        : reject(new Error('Board image encoding failed')), 'image/png'));
  } finally {
    // Drop the temporary RGBA backing store, including on failure or cancellation.
    canvas.width=0; canvas.height=0;
  }
}

export const boardArtworkCache = new BoardResourceCache({ limit:ARTWORK_CACHE_BYTES,
  load:(_key,{width,height,rasterWidth=Math.ceil(width),rasterHeight=Math.ceil(height)},wanted) => {
    const work=async()=>{
      try {
        // Keep composed pixels in a bitmap. PNG encoding and image decoding add
        // seconds to first display on software-rendered clients.
        const artwork=await composeBoard(width,height,{wanted,rasterWidth,rasterHeight,output:"bitmap"});
        if (!wanted()) { artwork.close?.(); throw cancelled(); }
        if (artwork instanceof Blob) {
          const url=URL.createObjectURL(artwork);
          return { value:url, cost:rasterWidth*rasterHeight*4,
            dispose:()=>URL.revokeObjectURL(url) };
        }
        return { value:artwork, cost:rasterWidth*rasterHeight*4,
          dispose:()=>artwork.close() };
      } finally { sources.clearUnused(); }
    };
    // At most one temporary board-sized canvas is allocated across both workspaces.
    const result=renderQueue.then(work,work);
    renderQueue=result.catch(()=>{});
    return result;
  }
});

export function releaseBoardSourceCache() { sources.clearUnused(); }
