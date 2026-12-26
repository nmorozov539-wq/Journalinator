import {cardLayer,layerLabel,validLayerEntries,MIN_CARD_LAYER,MAX_CARD_LAYER} from '../../card-layers.mjs';
import {t} from '../../i18n.mjs';

/**
 * One shared card-layer model for the selected-note column.
 *
 * The panel is rendered by the selection-bar shell (one popover at a time); this controller
 * owns per-note pending previews, acknowledged writes, clamping and rejection recovery. It
 * never invents a second store: values still live on `layout.cards[noteId].layer` and writes
 * still go through `host.callbacks.onSetCardLayers`.
 */
export function createLayerController(host) {
  const doc = host.root.ownerDocument;
  const tr = (key, fallback) => {
    try { const value = t(key); return value && value !== key ? value : fallback; }
    catch { return fallback; }
  };
  const pending=new Map();
  let sequence=0;

  const current=id=>pending.get(id)?.layer??cardLayer(host.layout.cards?.[id]);
  const selectedIds=()=>host.editingNoteId?[host.editingNoteId]:host.getSelectedNoteIds();

  const button=doc.createElement('button');
  button.type='button';
  button.className='jn-note-control jn-note-layer-control';
  button.dataset.action='layer';
  button.dataset.label=tr('JN.NoteControls.Layer','Layer');
  button.setAttribute('aria-haspopup','dialog');
  button.setAttribute('aria-expanded','false');
  const label=doc.createElement('span');
  label.className='jn-note-control-label';
  label.setAttribute('aria-hidden','true');
  label.textContent=tr('JN.NoteControls.Layer','Layer');
  const icon=doc.createElement('i');
  icon.className='fa-regular fa-layer-group';
  icon.setAttribute('aria-hidden','true');
  button.append(label,icon);

  const popover=doc.createElement('div');
  popover.className='jn-note-popover jn-note-layer-panel';
  popover.setAttribute('role','dialog');
  popover.setAttribute('aria-label',tr('JN.NoteControls.Layer','Layer'));
  popover.hidden=true;

  const header=doc.createElement('div');
  header.className='jn-note-popover-header';
  const title=doc.createElement('span');
  title.className='jn-note-popover-title';
  title.textContent=tr('JN.NoteControls.Layer','Layer');
  const mixedTag=doc.createElement('span');
  mixedTag.className='jn-note-popover-mixed';
  mixedTag.textContent=tr('JN.NoteAppearance.Mixed','Mixed');
  header.append(title,mixedTag);

  const stepper=doc.createElement('div');
  stepper.className='jn-layer-stepper';
  const back=doc.createElement('button');
  back.type='button';
  back.className='jn-layer-step';
  back.dataset.layerStep='-1';
  back.setAttribute('aria-label',tr('JN.NoteControls.LayerBack','One layer back'));
  back.title=tr('JN.NoteControls.LayerBack','One layer back');
  const backIcon=doc.createElement('i');
  backIcon.className='fa-solid fa-minus';
  backIcon.setAttribute('aria-hidden','true');
  back.append(backIcon);
  const value=doc.createElement('output');
  value.className='jn-layer-value';
  value.textContent=layerLabel(0);
  const forward=doc.createElement('button');
  forward.type='button';
  forward.className='jn-layer-step';
  forward.dataset.layerStep='1';
  forward.setAttribute('aria-label',tr('JN.NoteControls.LayerForward','One layer forward'));
  forward.title=tr('JN.NoteControls.LayerForward','One layer forward');
  const forwardIcon=doc.createElement('i');
  forwardIcon.className='fa-solid fa-plus';
  forwardIcon.setAttribute('aria-hidden','true');
  forward.append(forwardIcon);
  stepper.append(back,value,forward);

  const sliderRow=doc.createElement('label');
  sliderRow.className='jn-layer-slider-row';
  const sliderLabel=doc.createElement('span');
  sliderLabel.className='jn-layer-slider-label';
  sliderLabel.textContent=tr('JN.NoteControls.Layer','Layer');
  const slider=doc.createElement('input');
  slider.type='range';
  slider.className='jn-layer-slider';
  slider.min=String(MIN_CARD_LAYER);
  slider.max=String(MAX_CARD_LAYER);
  slider.step='1';
  slider.value='0';
  slider.setAttribute('aria-label',tr('JN.NoteControls.Layer','Layer'));
  sliderRow.append(sliderLabel,slider);

  const ends=doc.createElement('div');
  ends.className='jn-layer-ends';
  const backEnd=doc.createElement('span');
  backEnd.textContent=tr('JN.NoteControls.LayerBackLimit','Back −5');
  const frontEnd=doc.createElement('span');
  frontEnd.textContent=tr('JN.NoteControls.LayerFrontLimit','Front +5');
  ends.append(backEnd,frontEnd);

  const quick=doc.createElement('div');
  quick.className='jn-layer-quick';
  const sendBack=doc.createElement('button');
  sendBack.type='button';
  sendBack.className='jn-layer-quick-action';
  sendBack.dataset.layerTarget=String(MIN_CARD_LAYER);
  sendBack.textContent=tr('JN.NoteControls.SendToBack','Send to back');
  const bringFront=doc.createElement('button');
  bringFront.type='button';
  bringFront.className='jn-layer-quick-action';
  bringFront.dataset.layerTarget=String(MAX_CARD_LAYER);
  bringFront.textContent=tr('JN.NoteControls.BringToFront','Bring to front');
  quick.append(sendBack,bringFront);

  const hint=doc.createElement('div');
  hint.className='jn-layer-hint';
  hint.textContent=tr('JN.NoteControls.LayerHint','Higher layers draw on top of lower ones.');

  popover.append(header,stepper,sliderRow,ends,quick,hint);

  function writeDisabledReason(selected) {
    if (!selected.length) return tr('JN.NoteControls.LayerNoSelection','Select a note.');
    if (host.readOnly) return tr('JN.Selection.ReadOnly','Read-only: controls are disabled.');
    if (selected.some(id=>host.isNoteLocked(id))) return tr('JN.Selection.LockedGroup','A note in this selection is being edited.');
    if (typeof host.callbacks.onSetCardLayers!=='function') {
      return tr('JN.NoteControls.LayerUnavailable','Layers are unavailable in this view.');
    }
    if (selected.length>50) return tr('JN.NoteControls.LayerTooMany','Select at most 50 notes to change layers.');
    if (selected.some(id=>!host.layout.cards?.[id])) return tr('JN.NoteControls.LayerUnavailable','Layers are unavailable in this view.');
    return '';
  }

  function state() {
    const selected=selectedIds();
    const values=selected.map(current);
    const unique=[...new Set(values)];
    return {selected,values,mixed:unique.length>1,value:unique[0]??0};
  }

  function updateControl() {
    const selected=selectedIds();
    const values=selected.map(current);
    const unique=[...new Set(values)];
    const mixed=unique.length>1;
    const valueNumber=unique[0]??0;
    const disabled=!selected.length||!!host.selectedLinkId||selected.length>50
      ||host.readOnly||selected.some(id=>host.isNoteLocked(id))
      ||typeof host.callbacks.onSetCardLayers!=='function'
      ||selected.some(id=>!host.layout.cards?.[id]);
    const reason=writeDisabledReason(selected);
    const text=mixed?tr('JN.NoteAppearance.Mixed','Mixed'):layerLabel(valueNumber);
    button.disabled=disabled;
    button.setAttribute('aria-disabled',String(disabled));
    button.classList.toggle('is-mixed',mixed);
    button.dataset.mixed=mixed?'true':'false';
    const accessible=disabled&&reason
      ?`${tr('JN.NoteControls.Layer','Layer')} — ${reason}`
      :`${tr('JN.NoteControls.Layer','Layer')}: ${text}`;
    button.setAttribute('aria-label',accessible);
    button.title=accessible;
    mixedTag.hidden=!mixed;
    value.textContent=text;
    value.classList.toggle('is-mixed',mixed);
    value.dataset.mixed=mixed?'true':'false';
    slider.disabled=disabled;
    slider.value=mixed?'0':String(valueNumber);
    slider.setAttribute('aria-valuetext',text);
    const atBack=selected.length>0&&values.every(value=>value<=MIN_CARD_LAYER);
    const atFront=selected.length>0&&values.every(value=>value>=MAX_CARD_LAYER);
    back.disabled=disabled||atBack;
    forward.disabled=disabled||atFront;
    sendBack.disabled=disabled||atBack;
    bringFront.disabled=disabled||atFront;
  }

  function sync() {
    for(const [id,entry]of pending)if(!host.notesById.has(id)||cardLayer(host.layout.cards?.[id])===entry.layer)pending.delete(id);
    // Equal-layer order uses creation time, never selection or a later body edit.
    const notes=[...host.notes].sort((a,b)=>(a.system?.createdAt??0)-(b.system?.createdAt??0));
    const elements=notes.map(note=>host.cardEls.get(note._id)).filter(Boolean);
    const existing=[...host.world.querySelectorAll(':scope > .jn-card')];
    let orderChanged = false;
    if (existing.some((el, index) => el !== elements[index])) {
      let next = null;
      for (const el of elements.slice().reverse()) {
        if (next && !(el.compareDocumentPosition(next) & 4)) host.world.insertBefore(el, next);
        next = el;
      }
      orderChanged = true;
    }
    let zChanged = false;
    for (const el of elements) {
      const layer = current(el.dataset.id);
      if (el.dataset.layer === String(layer)) continue;
      el.dataset.layer = String(layer);
      el.style.zIndex = String(15 + layer);
      zChanged = true;
    }
    if (orderChanged || zChanged) host.pins?.invalidatePositionOrder?.();
    updateControl();
  }

  async function set(entries) {
    const list=Array.isArray(entries)?entries.filter(entry=>entry&&host.layout.cards?.[entry.noteId]):[];
    if(host.readOnly||!list.length||!validLayerEntries(list)||typeof host.callbacks.onSetCardLayers!=='function'
        ||list.some(entry=>host.isNoteLocked(entry.noteId)))return false;
    const changed=list.filter(entry=>{
      const actual=cardLayer(host.layout.cards?.[entry.noteId]);
      if(entry.layer===actual)return false;
      const pendingEntry=pending.get(entry.noteId);
      if(pendingEntry&&!pendingEntry.preview&&pendingEntry.layer===entry.layer)return false;
      return true;
    });
    if(!changed.length)return true;
    const token=++sequence;
    for(const entry of changed)pending.set(entry.noteId,{layer:entry.layer,token});
    sync();host.pins.syncPositions();
    let accepted=false;
    try {accepted=await host.callbacks.onSetCardLayers(changed)!==false;return accepted;}
    catch(error){console.error('Journalinator: changing note layers failed',error);return false;}
    finally {
      // Keep accepted previews until the document update arrives. A newer wheel tick owns
      // its own preview and cannot be rolled back by an earlier rejection.
      if(!accepted)for(const entry of changed)if(pending.get(entry.noteId)?.token===token)pending.delete(entry.noteId);
      sync();host.pins.syncPositions();
    }
  }

  /** Slider input: local preview only, no network/history record until change/end. */
  function preview(entries) {
    const list=(Array.isArray(entries)?entries:[]).filter(entry=>entry&&host.layout.cards?.[entry.noteId]);
    if(!list.length||host.readOnly||typeof host.callbacks.onSetCardLayers!=='function'
        ||list.some(entry=>host.isNoteLocked(entry.noteId)))return null;
    const token=++sequence;
    for(const entry of list)pending.set(entry.noteId,{layer:entry.layer,token,preview:true});
    sync();host.pins.syncPositions();
    return token;
  }

  /** Discard an uncommitted slider preview without touching acknowledged values. */
  function cancelPreview(token=null) {
    let changed=false;
    for(const [id,entry]of pending) {
      if(!entry.preview)continue;
      if(token!==null&&entry.token!==token)continue;
      pending.delete(id);changed=true;
    }
    if(changed){sync();host.pins.syncPositions();}
  }

  function adjust(targetIds,steps) {
    const entries=targetIds.map(noteId=>({noteId,layer:Math.max(MIN_CARD_LAYER,Math.min(MAX_CARD_LAYER,current(noteId)+steps))}));
    if(entries.some(entry=>entry.layer!==current(entry.noteId)))void set(entries);
    return entries;
  }

  back.addEventListener('click',event=>{
    event.preventDefault();event.stopPropagation();
    const {selected}=state();
    if(selected.length)void adjust(selected,-1);
  });
  forward.addEventListener('click',event=>{
    event.preventDefault();event.stopPropagation();
    const {selected}=state();
    if(selected.length)void adjust(selected,1);
  });
  let previewEntries=[];
  slider.addEventListener('input',event=>{
    event.stopPropagation();
    const {selected}=state();
    if(!selected.length)return;
    const layer=Math.max(MIN_CARD_LAYER,Math.min(MAX_CARD_LAYER,Number(slider.value)));
    previewEntries=selected.map(noteId=>({noteId,layer}));
    preview(previewEntries);
    value.textContent=layerLabel(layer);
    value.classList.remove('is-mixed');
    slider.setAttribute('aria-valuetext',layerLabel(layer));
  });
  slider.addEventListener('change',event=>{
    event.stopPropagation();
    const entries=previewEntries.length?previewEntries:null;
    previewEntries=[];
    if(entries)void set(entries);
  });
  for(const action of [sendBack,bringFront]) {
    action.addEventListener('click',event=>{
      event.preventDefault();event.stopPropagation();
      const {selected}=state();
      if(!selected.length)return;
      const layer=Number(action.dataset.layerTarget);
      void set(selected.map(noteId=>({noteId,layer})));
    });
  }

  return {
    element:popover,
    button,
    popover,
    slider,
    current,
    updateControl,
    sync,
    set,
    adjust,
    preview,
    cancelPreview,
    close() {
      cancelPreview();
    }
  };
}
