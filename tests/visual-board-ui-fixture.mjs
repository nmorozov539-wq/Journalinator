import {JSDOM} from 'jsdom';
export function VisualBoardLayerDummy(){
  const dom=new JSDOM('<div class="jn-canvas"><div class="jn-world"></div></div>');
  globalThis.document=dom.window.document;globalThis.window=dom.window;
  globalThis.game={user:{id:'u',isGM:false}};
  globalThis.foundry={utils:{randomID:()=> 'testBoard'}};globalThis.prompt=()=> 'Board 1';
  const actions=[];
  const root=document.querySelector('.jn-canvas');
  const canvas={root,world:root.firstChild,view:{x:100,y:80,k:.5},layout:{subBoards:{},cards:{}},cardEls:new Map(),
    callbacks:{onVisualBoard:a=>actions.push(a)},scheduleGeometry(){},deactivatePinTool(){},cancelLinkTool(){},isNoteLocked(){return false;}};
  return {canvas,actions,event:(target,type,x,y)=>target.dispatchEvent(new window.MouseEvent(type,{bubbles:true,cancelable:true,button:0,clientX:x,clientY:y}))};
}
