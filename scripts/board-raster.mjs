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

/** Corners and rail thickness follow the shorter board dimension, preserving proportions. */
export const boardFrameScale = (width, height) => 1.5 * Math.min(width, height) / TEXTURES.size;
/** Restore each rail to the original 8192px coordinate space before board scaling. */
export const boardBeamScale = (width, height) => boardFrameScale(width,height) * TEXTURES.size / TEXTURES.beam.height;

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

/** Repeat the native backing; scale decorative rails/corners as before. */
export function boardDrawPlan(width, height) {
  const scale = boardFrameScale(width,height);
  const inset = BOARD_BACKING_INSET * scale;
  const backing = [inset,inset,Math.max(0,width-2*inset),Math.max(0,height-2*inset)];
  const plan = [];
  const bg = TEXTURES.background;
  // Mirrored continuation preserves the native pixel density for large boards.
  for (let row=0; row*bg.height<backing[3]; row++) {
    for (let col=0; col*bg.width<backing[2]; col++) {
      const x=backing[0]+col*bg.width, y=backing[1]+row*bg.height;
      const w=Math.min(bg.width,backing[2]-col*bg.width);
      const h=Math.min(bg.height,backing[3]-row*bg.height);
      const flipX=col%2===1, flipY=row%2===1;
      plan.push({file:bg.file,x:0,y:0,clip:[x,y,w,h],
        transform:[flipX?-1:1,0,0,flipY?-1:1,
          x+(flipX?w:0),y+(flipY?h:0)]});
    }
  }
  const beam=TEXTURES.beam;
  const beamScale=boardBeamScale(width,height);
  const vertical=height/beam.height, horizontal=width/beam.height;
  const transforms=[[beamScale,0,0,vertical,0,0],[-beamScale,0,0,vertical,width,0],
    [0,beamScale,horizontal,0,0,0],[0,-beamScale,horizontal,0,0,height]];
  for(const transform of transforms) plan.push({file:beam.file,x:0,y:0,
    clip:[0,0,width,height],transform});
  const corners=[[scale,0,0,scale,0,0],[-scale,0,0,scale,width,0],
    [scale,0,0,-scale,0,height],[-scale,0,0,-scale,width,height]];
  for(let i=0;i<4;i++) plan.push({...TEXTURES.corner,transform:corners[i],
    clip:[i%2*width/2,Math.floor(i/2)*height/2,width/2,height/2]});
  return plan;
}

export function boardImageMarkup(width, height) {
  const w=Math.ceil(width), h=Math.ceil(height);
  return `<img class="jn-board-art" width="${w}" height="${h}" alt="" aria-hidden="true" draggable="false" decoding="async" style="width:${w}px;height:${h}px;max-width:none;max-height:none">`;
}

const cancelled = () => Object.assign(new Error('Board render superseded'), { name:'AbortError' });
export const boardRasterSupported = () => typeof globalThis.createImageBitmap === 'function'
  && (typeof globalThis.OffscreenCanvas === 'function' || typeof globalThis.document !== 'undefined');

const sources = new BoardResourceCache({ limit:SOURCE_CACHE_BYTES, load:async (file) => {
  const response = await fetch(TEXTURES.base + file + '?v=' + TEXTURES.revision);
  if (!response.ok) throw new Error(`Board texture: ${response.status} (${file})`);
  let image = await createImageBitmap(await response.blob());
  if(file===TEXTURES.corner.file && TEXTURES.corner.whiteMatte) {
    let canvas;
    try { canvas=boardCornerCanvas(image); const prepared=await createImageBitmap(canvas); image.close(); image=prepared; }
    catch(error) { image.close();throw error; }
    finally { if(canvas) { canvas.width=0;canvas.height=0; } }
  }
  return { value:image, cost:image.width*image.height*4, dispose:()=>image.close() };
} });

let renderQueue = Promise.resolve();
export async function composeBoard(width, height, { acquireSource, createCanvas, wanted=()=>true,
  rasterWidth=Math.ceil(width),rasterHeight=Math.ceil(height) } = {}) {
  acquireSource ??= file => sources.acquire(file);
  createCanvas ??= (w,h) => typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w,h)
    : Object.assign(document.createElement('canvas'), { width:w, height:h });
  if (!wanted()) throw cancelled();
  const canvas = createCanvas(rasterWidth,rasterHeight);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Board canvas unavailable');
    if (rasterWidth!==width || rasterHeight!==height) ctx.transform(rasterWidth/width,0,0,rasterHeight/height,0,0);
    for (const operation of boardDrawPlan(width,height)) {
      if (!wanted()) throw cancelled();
      const source = acquireSource(operation.file);
      try {
        const image = await source.promise;
        if (!wanted()) throw cancelled();
        ctx.save();
        try {
          ctx.beginPath(); ctx.rect(...operation.clip); ctx.clip();
          if (operation.transform) ctx.transform(...operation.transform);
          // Backing tiles stay at native scale; only decorative rail/corner transforms scale.
          ctx.drawImage(image,operation.x,operation.y);
          // Downsampling separate tiles samples transparent pixels beyond their edges.
          // Extend only their border texels by one output pixel to prevent dark grid seams.
          if(operation.file === TEXTURES.background.file && (rasterWidth<width || rasterHeight<height)) {
            const w=image.width,h=image.height,px=width/rasterWidth,py=height/rasterHeight;
            ctx.drawImage(image,w-1,0,1,h,operation.x+w-1,operation.y,1+px,h);
            ctx.drawImage(image,0,h-1,w,1,operation.x,operation.y+h-1,w,1+py);
            ctx.drawImage(image,w-1,h-1,1,1,operation.x+w-1,operation.y+h-1,1+px,1+py);
          }
        } finally { ctx.restore(); }
      } finally { source.release(); }
    }
    if (!wanted()) throw cancelled();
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
        const blob=await composeBoard(width,height,{wanted,rasterWidth,rasterHeight});
        if (!wanted()) throw cancelled();
        const url=URL.createObjectURL(blob);
        return { value:url, cost:rasterWidth*rasterHeight*4,
          dispose:()=>URL.revokeObjectURL(url) };
      } finally { sources.clearUnused(); }
    };
    // At most one temporary board-sized canvas is allocated across both workspaces.
    const result=renderQueue.then(work,work);
    renderQueue=result.catch(()=>{});
    return result;
  }
});

export function releaseBoardSourceCache() { sources.clearUnused(); }
