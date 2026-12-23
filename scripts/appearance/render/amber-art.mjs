/** Amber paint only; existing path, hit targets, settings and motion remain host-owned. */
const NS = 'http://www.w3.org/2000/svg';
const ROOT = 'modules/fvtt-journalinator/assets/amber';
let sequence = 0;
function svg(document, tag, attributes = {}) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}
function hsl(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(hex ?? '');
  const [r,g,b] = match ? [0,2,4].map(at => parseInt(match[1].slice(at,at+2),16)/255) : [0.72,0.33,0.28];
  const max = Math.max(r,g,b), min = Math.min(r,g,b), delta = max-min, l = (max+min)/2;
  const h = delta ? ((max===r ? (g-b)/delta : max===g ? (b-r)/delta+2 : (r-g)/delta+4)*60+360)%360 : 0;
  return {h,s:delta ? delta/(1-Math.abs(2*l-1)) : 0,l};
}
export function amberInkFilter(color, base = '#b85347') {
  if (color?.toLowerCase() === base.toLowerCase()) return '';
  const target = hsl(color), source = hsl(base);
  return `hue-rotate(${target.h-source.h}deg) saturate(${target.s/(source.s||1)}) brightness(${Math.max(0.12,target.l/(source.l||1))})`;
}
export const isAmberStamp = id => /^journalinator:stamp-amber-(fleur|griffin|laurel|star)$/.test(id ?? '');
const SEAL_BOUNDS = Object.freeze({
  fleur:'75 66 234 252',griffin:'67 66 250 251',laurel:'74 66 236 251',star:'77 66 230 251'
});
export function amberStampImage(document, appearance, size) {
  if (!isAmberStamp(appearance.definitionId)) return null;
  const name=appearance.definitionId.split('stamp-amber-')[1];
  const image = svg(document,'svg',{width:size,height:size,viewBox:SEAL_BOUNDS[name],
    preserveAspectRatio:'xMaxYMax meet',class:'jn-ap-stamp-wax'});
  image.append(svg(document,'image',{href:appearance.asset.src,width:384,height:384}));
  const color = typeof appearance.ink === 'string' ? appearance.ink : appearance.ink?.value;
  const filter = amberInkFilter(color);
  if (filter) image.style.filter = filter;
  return image;
}
// Flatten host-generated absolute M/Q/L paths, including routed multi-span links.
// Unknown provider paths retain their existing vector appearance.
function spansForPath(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) ?? [];
  const spans = [];
  let at=0, point;
  const number=()=>Number(tokens[at++]);
  while (at<tokens.length) {
    const command=tokens[at++];
    if(command==='M') { point={x:number(),y:number()}; spans.push([point]); }
    else if(command==='Q' && point) {
      const start=point, control={x:number(),y:number()}, end={x:number(),y:number()};
      for(let i=1;i<=48;i++) {
        const t=i/48,u=1-t;
        spans.at(-1).push({x:u*u*start.x+2*u*t*control.x+t*t*end.x,y:u*u*start.y+2*u*t*control.y+t*t*end.y});
      }
      point=end;
    } else if(command==='L' && point) { point={x:number(),y:number()}; spans.at(-1).push(point); }
    else return null;
  }
  return spans.length && spans.every(span=>span.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))) ? spans : null;
}
function piecesForPath(d,width) {
  const spans=spansForPath(d);
  if(!spans) return null;
  const measured=spans.map(points=>{
    const lengths=[0];
    for(let i=1;i<points.length;i++) lengths.push(lengths.at(-1)+Math.hypot(points[i].x-points[i-1].x,points[i].y-points[i-1].y));
    return {points,lengths,length:lengths.at(-1)};
  });
  const total=measured.reduce((sum,span)=>sum+span.length,0);
  const step=Math.max(9,width*3.5,total/180), pieces=[];
  for(const {points,lengths,length} of measured) {
    if(!length) continue;
    let index=1;
    const sample=distance=>{
      while(index<lengths.length-1 && lengths[index]<distance) index++;
      const a=points[index-1],b=points[index],t=(distance-lengths[index-1])/(lengths[index]-lengths[index-1]||1);
      return {x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};
    };
    for(let distance=0;distance<length;distance+=step) {
      const a=sample(distance),b=sample(Math.min(length,distance+step));
      pieces.push({x:a.x,y:a.y,distance,width:Math.hypot(b.x-a.x,b.y-a.y)+0.25,angle:Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI});
    }
  }
  return pieces;
}
export function updateAmberThreads(root,d) {
  if(!root) return;
  // Compact zoom skips the expensive texture-piece math. Remember only the latest path on
  // this paint host; the next non-compact update or compact-exit flush applies it in place.
  if(root.closest?.('.jn-compact-zoom')) {
    if(root.dataset && root.dataset.amberPending!==d) root.dataset.amberPending=d;
    return;
  }
  if(root.dataset && root.dataset.amberPending!==undefined) delete root.dataset.amberPending;
  for(const group of root.querySelectorAll('.jn-amber-rope')) {
    const hidden = group.style.display === 'none';
    if(group.dataset.path===d && !hidden) continue;
    const width=Number(group.dataset.width),pieces=piecesForPath(d,width);
    group.style.display=pieces ? '' : 'none';
    if(!pieces) continue;
    group.dataset.path=d;
    const nodes=[...group.children];
    for(let i=0;i<pieces.length;i++) {
      const piece=pieces[i],rect=nodes[i] ?? svg(group.ownerDocument,'rect',{
        y:-width*0.65,height:width*1.3,fill:`url(#${group.dataset.pattern})`});
      rect.setAttribute('width',String(piece.width));
      rect.setAttribute('x',String(piece.distance));
      rect.setAttribute('transform',`translate(${piece.x} ${piece.y}) rotate(${piece.angle}) translate(${-piece.distance} 0)`);
      if(!nodes[i]) group.append(rect);
    }
    nodes.slice(pieces.length).forEach(node=>node.remove());
  }
}
/** Apply only deferred Amber paths after leaving compact zoom; geometry elsewhere is untouched. */
export function flushAmberThreads(root) {
  if(!root) return;
  const pending=[];
  if(root.matches?.('[data-amber-pending]')) pending.push(root);
  for(const host of root.querySelectorAll?.('[data-amber-pending]') ?? []) pending.push(host);
  for(const host of pending) {
    const d=host.dataset?.amberPending;
    if(d===undefined) continue;
    delete host.dataset.amberPending;
    updateAmberThreads(host,d);
  }
}
export function appendAmberThread(group,appearance,d,document) {
  // Match Amber Archive: continuous single linen. Double/interrupted recipes remain distinct.
  if(appearance?.materialId!=='journalinator:link-linen' || appearance.pattern!=='continuous') return;
  const width=Number(appearance.thickness)||7;
  if(!spansForPath(d)) return;
  const color=appearance.threadColor ?? appearance.authorColor ?? appearance.color ?? '#b85347',tone=hsl(color);
  const variant=tone.l<0.23 && tone.s<0.2 ? 'black' : tone.h>25 && tone.h<75 ? 'gold' : 'red';
  const base={red:'#b85347',gold:'#c79848',black:'#333333'}[variant],id=`jn-amber-thread-${++sequence}`;
  const defs=svg(document,'defs'),pattern=svg(document,'pattern',{
    id,patternUnits:'userSpaceOnUse',width:width*1.3*8,height:width*1.3,y:-width*0.65,viewBox:'0 0 256 32'});
  pattern.append(svg(document,'image',{href:`${ROOT}/threads/${variant}-repeat.png`,
    width:256,height:32,preserveAspectRatio:'none'}));
  defs.append(pattern);group.append(defs);
  const rope=svg(document,'g',{class:'jn-amber-rope','pointer-events':'none'});
  rope.dataset.width=String(width);rope.dataset.pattern=id;
  const filter=amberInkFilter(color,base);
  if(filter) rope.style.filter=filter;
  group.append(rope);updateAmberThreads(group,d);
}
