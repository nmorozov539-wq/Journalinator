import {cardLayer,layerLabel,validLayerEntries,MIN_CARD_LAYER,MAX_CARD_LAYER} from '../../card-layers.mjs';
import {t} from '../../i18n.mjs';

/** Local previews only; shared writes use GM acknowledgement, private writes use CAS. */
export function createLayerController(host) {
  const pending=new Map();
  let sequence=0;
  const current=id=>pending.get(id)?.layer??cardLayer(host.layout.cards?.[id]);
  const control=host.root.ownerDocument.createElement('details');
  control.className='jn-note-layer-control';
  const summary=host.root.ownerDocument.createElement('summary');summary.title=t('JN.Note.Layer');
  const popover=host.root.ownerDocument.createElement('label');popover.className='jn-note-layer-panel';
  const title=host.root.ownerDocument.createElement('span');title.textContent=t('JN.Note.Layer');
  const select=host.root.ownerDocument.createElement('select');select.setAttribute('aria-label',title.textContent);
  for(let layer=MIN_CARD_LAYER;layer<=MAX_CARD_LAYER;layer++) {
    const option=host.root.ownerDocument.createElement('option');option.value=String(layer);option.textContent=layerLabel(layer);select.append(option);
  }
  popover.append(title,select);control.append(summary,popover);
  const ids=()=>host.editingNoteId?[host.editingNoteId]:host.getSelectedNoteIds();
  function updateControl() {
    const selected=ids();control.hidden=!selected.length||!!host.selectedLinkId;
    select.disabled=host.readOnly||selected.some(id=>host.isNoteLocked(id))||!host.callbacks.onSetCardLayers;
    const values=new Set(selected.map(current));
    const mixed=values.size>1;
    let placeholder=select.querySelector('[data-mixed]');
    if(mixed&&!placeholder){placeholder=host.root.ownerDocument.createElement('option');placeholder.value='';placeholder.dataset.mixed='';placeholder.textContent='—';placeholder.disabled=true;select.prepend(placeholder);}
    if(!mixed)placeholder?.remove();
    select.value=mixed?'':String(values.values().next().value??0);
    summary.textContent=mixed?'—':layerLabel(values.values().next().value??0);
    summary.setAttribute('aria-label',`${t('JN.Note.Layer')}: ${summary.textContent}`);
  }
  function sync() {
    for(const [id,entry]of pending)if(!host.notesById.has(id)||cardLayer(host.layout.cards?.[id])===entry.layer)pending.delete(id);
    // Equal-layer order uses creation time, never selection or a later body edit.
    const notes=[...host.notes].sort((a,b)=>(a.system?.createdAt??0)-(b.system?.createdAt??0));
    const elements=notes.map(note=>host.cardEls.get(note._id)).filter(Boolean);
    const existing=[...host.world.querySelectorAll(':scope > .jn-card')];
    if(existing.some((el,index)=>el!==elements[index]))for(const el of elements)host.world.append(el);
    for(const el of elements){const layer=current(el.dataset.id);el.dataset.layer=String(layer);el.style.zIndex=String(15+layer);}
    updateControl();
  }
  async function set(entries) {
    if(host.readOnly||!validLayerEntries(entries)||!host.callbacks.onSetCardLayers
        ||entries.some(e=>!host.layout.cards?.[e.noteId]||host.isNoteLocked(e.noteId)))return false;
    const token=++sequence;
    for(const entry of entries)pending.set(entry.noteId,{layer:entry.layer,token});
    sync();host.pins.syncPositions();
    let accepted=false;
    try {accepted=await host.callbacks.onSetCardLayers(entries)!==false;return accepted;}
    catch(error){console.error('Journalinator: changing note layers failed',error);return false;}
    finally {
      // Keep accepted previews until the document update arrives. A newer wheel tick owns
      // its own preview and cannot be rolled back by an earlier rejection.
      if(!accepted)for(const entry of entries)if(pending.get(entry.noteId)?.token===token)pending.delete(entry.noteId);
      sync();host.pins.syncPositions();
    }
  }
  select.addEventListener('change',()=>{if(select.value!==''){void set(ids().map(noteId=>({noteId,layer:Number(select.value)})));control.open=false;}});
  function adjust(targetIds,steps) {
    const entries=targetIds.map(noteId=>({noteId,layer:Math.max(MIN_CARD_LAYER,Math.min(MAX_CARD_LAYER,current(noteId)+steps))}));
    if(entries.some(entry=>entry.layer!==current(entry.noteId)))void set(entries);
    return entries;
  }
  return {element:control,current,updateControl,sync,set,adjust};
}
