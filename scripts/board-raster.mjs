import { BOARD_TEXTURE_DATA as TEXTURES } from './board-texture-data.mjs';

export const BOARD_BACKING_INSET = 144;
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

/** These source rectangles are actual files, not transparent 8192px SVG image planes. */
export function boardDrawPlan(width, height) {
  const scale = boardFrameScale(width,height);
  const inset = BOARD_BACKING_INSET * scale;
  const backing = [inset,inset,Math.max(0,width-2*inset),Math.max(0,height-2*inset)];
  const woodInset = 56 * scale;
  const wood = [woodInset,woodInset,Math.max(0,width-2*woodInset),Math.max(0,height-2*woodInset)];
  const plan = [];
  const step = TEXTURES.tileSize;
  // The original BG has a transparent outer margin. Crop from its opaque interior,
  // otherwise shrinking only the frame exposes that margin as a gap. A mirrored
  // continuation covers extreme rectangles wider than the usable source interior.
  // Every background pixel remains 1:1; no resize of the backing texture occurs.
  const sourceStart=144, sourceEnd=8000, span=sourceEnd-sourceStart;
  for (let row=0; row*span<backing[3]; row++) {
    for (let col=0; col*span<backing[2]; col++) {
      const x0=backing[0]+col*span, y0=backing[1]+row*span;
      const w=Math.min(span,backing[2]-col*span), h=Math.min(span,backing[3]-row*span);
      const flipX=col%2===1, flipY=row%2===1;
      const sx=flipX ? sourceEnd-w : sourceStart, sy=flipY ? sourceEnd-h : sourceStart;
      const transform=[flipX?-1:1,0,0,flipY?-1:1,
        flipX?x0+sourceEnd:x0-sourceStart, flipY?y0+sourceEnd:y0-sourceStart];
      for (let y=Math.floor(sy/step); y<Math.ceil((sy+h)/step); y++) {
        for (let x=Math.floor(sx/step); x<Math.ceil((sx+w)/step); x++) {
          plan.push({ file:`background-${x}-${y}.webp`,x:x*step,y:y*step,clip:[x0,y0,w,h],transform });
        }
      }
    }
  }
  const beam = TEXTURES.beam;
  // Stretch only along each rail's length. Start/end overhangs scale with the corners,
  // so wide or tall rectangles cannot open a gap at the corner joins.
  const lengthScale = length => (length - (TEXTURES.size-beam.height)*scale) / beam.height;
  const vertical = lengthScale(height), horizontal = lengthScale(width);
  const vy = beam.y * (scale-vertical), hx = beam.y * (scale-horizontal);
  const transforms = [[scale,0,0,vertical,0,vy],[-scale,0,0,vertical,width,vy],
    [0,scale,horizontal,0,hx,0],[0,-scale,horizontal,0,hx,height]];
  for (let side=0;side<transforms.length;side++) {
    const beam=TEXTURES.beam, step=beam.tileSize;
    const end=beam.y+beam.height;
    for (let i=0;beam.y+i*step<end;i++) {
      plan.push({ file:`${beam.prefix}${i}.webp`, x:beam.x, y:beam.y+i*step,
        width:beam.width, height:Math.min(step,beam.height-i*step), clip:wood, transform:transforms[side] });
    }
  }
  const corners = [[scale,0,0,scale,0,0],[-scale,0,0,scale,width,0],
    [scale,0,0,-scale,0,height],[-scale,0,0,-scale,width,height]];
  for (let i=0;i<4;i++) plan.push({ ...TEXTURES.corner, transform:corners[i],
    clip:[i%2*width/2, Math.floor(i/2)*height/2, width/2, height/2] });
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
  const response = await fetch(TEXTURES.base + file);
  if (!response.ok) throw new Error(`Board texture: ${response.status} (${file})`);
  const image = await createImageBitmap(await response.blob());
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
          if(operation.file.startsWith('background-') && (rasterWidth<width || rasterHeight<height)) {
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
