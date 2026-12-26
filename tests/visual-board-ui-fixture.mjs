import {JSDOM} from 'jsdom';
export function VisualBoardLayerDummy({dialog='Board 1'}={}){
  const dom=new JSDOM('<div class="jn-canvas"><div class="jn-world"></div></div>');
  globalThis.document=dom.window.document;globalThis.window=dom.window;
  globalThis.game={user:{id:'u',isGM:false}};
  delete globalThis.prompt;
  const warnings=[];
  const dialogApi={calls:[],next:dialog,error:null};
  const escapeHTML=value=>String(value??'').replace(/[&<>"']/g,char=>({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[char]);
  globalThis.foundry={
    utils:{randomID:()=> 'testBoard',escapeHTML},
    applications:{api:{DialogV2:{prompt:async options=>{
      dialogApi.calls.push(options);
      if(dialogApi.error) throw dialogApi.error;
      let response=typeof dialogApi.next==='function'?dialogApi.next(options):dialogApi.next;
      response=await response;
      if(response===undefined||response===null||response===false) return null;
      const value=String(response);
      const callback=options?.ok?.callback;
      return typeof callback==='function'
        ?callback({}, {form:{elements:{value:{value}}}})
        :value;
    }}}}
  };
  globalThis.ui={notifications:{warn:(...args)=>warnings.push(args)}};
  const actions=[];
  const root=document.querySelector('.jn-canvas');
  const canvas={root,world:root.firstChild,view:{x:100,y:80,k:.5},layout:{subBoards:{},cards:{}},cardEls:new Map(),
    callbacks:{onVisualBoard:a=>actions.push(a)},scheduleGeometry(){},deactivatePinTool(){},cancelLinkTool(){},isNoteLocked(){return false;}};
  return {canvas,actions,dialog:dialogApi,warnings,event:(target,type,x,y)=>target.dispatchEvent(new window.MouseEvent(type,{bubbles:true,cancelable:true,button:0,clientX:x,clientY:y}))};
}
