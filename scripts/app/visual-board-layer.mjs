import { BOARD_TEXTURE_DATA as TEXTURES } from '../board-texture-data.mjs';
import { boardRect, boardMembers, membersOf, resizeBoardEdge, normalizeBoards, validBoard, validBoardName, planBoardAction, boardActionRejectionReason, boardForPoint } from '../visual-boards.mjs';
import { t } from '../i18n.mjs';
import { boardArtworkCache, boardImageMarkup, boardRasterSupported, boardFrameScale, boardBeamScale, boardRasterSize } from '../board-raster.mjs';
const sameRect=(a,b)=>a && b && ['x','y','width','height'].every(key=>Math.abs(a[key]-b[key])<1e-6);
const BOARD_REJECTION_KEYS={
  memberContainment:'JN.Board.MemberContainment',
  overlap:'JN.Board.Overlap',
  stale:'JN.Board.Stale',
  occupied:'JN.Board.Occupied',
  invalid:'JN.Board.Invalid'
};
const BOARD_NAME_MAX=100;
const rawBoardName=board=>typeof board?.name==='string'?board.name:'';
const escapeName=value=>{
  const escape=globalThis.foundry?.utils?.escapeHTML;
  if(typeof escape==='function') return escape(String(value??''));
  return String(value??'').replace(/[&<>"']/g,char=>({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[char]);
};
async function promptBoardName(title,initial){
  const DialogV2=globalThis.foundry?.applications?.api?.DialogV2;
  if(typeof DialogV2?.prompt!=='function') return null;
  try {
    const value=await DialogV2.prompt({
      window:{title},
      content:`<input type="text" name="value" autofocus value="${escapeName(initial)}" maxlength="${BOARD_NAME_MAX}">`,
      ok:{label:t('JN.Common.Save'),
        callback:(event,button)=>button?.form?.elements?.value?.value?.trim()??''},
      rejectClose:false
    });
    return typeof value==='string'?value.trim():'';
  } catch {
    return null;
  }
}

export default class VisualBoardLayer {
  constructor(canvas) {
    this.canvas = canvas;
    this.armed = false;
    this.gesture = null;
    this.naming = null;
    this.editing = null;
    this.namingToken = 0;
    this.pendingMoves = new Map();
    this.elements = new Map();
    this.nameEls = new Map();
    this.artStates = new Map();
    this.viewportSize = null;
    this.artCache = canvas.callbacks.boardArtworkCache ?? boardArtworkCache;
    this.canRaster = !!canvas.callbacks.boardArtworkCache || boardRasterSupported();
    this.layer = document.createElement('div');
    this.layer.className = 'jn-visual-boards';
    canvas.world.prepend(this.layer);
    this.nameLayer = document.createElement('div');
    this.nameLayer.className = 'jn-board-names';
    canvas.world.append(this.nameLayer);
    this.hint = document.createElement('div');
    this.hint.className = 'jn-board-hint';
    this.hint.textContent = t('JN.Board.Hint');
    this.hint.hidden = true;
    canvas.root.append(this.hint);
    this.preview = document.createElement('div');
    this.preview.className = 'jn-board-preview';
    this.preview.hidden = true;
    this.layer.append(this.preview);
    canvas.root.addEventListener('pointerdown', e => this.down(e), true);
    canvas.root.addEventListener('pointermove', e => this.move(e), true);
    canvas.root.addEventListener('pointerup', e => this.up(e), true);
    canvas.root.addEventListener('pointercancel', e => {
      if (this.gesture && e.pointerId === this.gesture.pointerId) this.cancel(e);
    }, true);
    canvas.root.addEventListener('lostpointercapture', e => { if (this.gesture) this.cancel(e); }, true);
    canvas.root.addEventListener('keydown', e => {
      if (e.target?.closest?.('.jn-board-name')) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedId
          && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
          && !e.target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])')
          && this.deleteSelectedForShortcut({repeat:e.repeat})) {
        this.stop(e);
        return;
      }
      if (e.key === 'Escape' && (this.armed || this.gesture)) { this.cancel(e); this.armed = false; this.syncTool(); }
    }, true);
    const beginRenameFromEvent = e => {
      if (e.target?.closest?.('input, .jn-board-name-input')) return;
      const id=e.target?.closest?.('[data-board-id]')?.dataset.boardId
        ?? e.target?.closest?.('.jn-board-name')?.dataset.boardId;
      const board=id && this.canvas.layout.subBoards?.[id];
      if (!board || !this.permitted(board)) return;
      this.stop(e);
      if (this.gesture) this.cancel();
      if (this.editing) {
        if (this.editing.id === id) return;
        void this.finishRename(this.editing, true);
      }
      this.beginRename(id);
    };
    this.layer.addEventListener('dblclick', beginRenameFromEvent);
    this.nameLayer.addEventListener('dblclick', beginRenameFromEvent);
    canvas.root.addEventListener('contextmenu', e => {
      // Right-click disarm is decided on pointer release by the canvas input controller so a
      // right-drag pans the camera and leaves the board tool armed.
      if (this.gesture) { this.cancel(e); this.armed = false; this.syncTool(); }
    }, true);
  }
  syncTool() {
    this.canvas.root.classList.toggle('jn-creating-board', this.armed);
    this.hint.hidden = !this.armed;
    this.canvas.callbacks.onBoardToolChange?.(this.armed);
  }
  get isInteracting() { return !!this.gesture || !!this.editing || this.pendingMoves.size>0; }
  deleteSelectedForShortcut({repeat=false}={}) {
    const id=this.selectedId;
    const board=this.canvas.layout.subBoards?.[id];
    if (!board || !this.permitted(board) || Object.values(membersOf(this.canvas.layout,id)).some(list=>list.length)) return false;
    if (!repeat) {
      this.cancel();
      void this.commit({action:'delete',id});
    }
    return true;
  }
  cancelNaming() {
    if (this.naming) {
      this.naming = null;
      this.namingToken += 1;
    }
    if (this.editing) {
      const state=this.editing;
      this.namingToken += 1;
      void this.finishRename(state, false);
    }
  }
  refreshNameText(id) {
    const label=this.nameEls.get(id);
    if (!label || label.querySelector('.jn-board-name-input')) return;
    const boards=normalizeBoards(this.canvas.layout.subBoards);
    const board=boards[id];
    if (!board) return;
    const counts=new Map();
    for (const item of Object.values(boards)) counts.set(item.name,(counts.get(item.name)??0)+1);
    label.textContent=(board.name || t('JN.Board.DefaultName'))
      + ((counts.get(board.name)??0)>1 ? ` · ${id.slice(0,6)}` : '');
    label.title=t('JN.Board.Rename');
  }
  beginRename(id) {
    if (this.naming || this.editing || this.canvas.readOnly) return false;
    const board=this.canvas.layout.subBoards?.[id];
    if (!board || !this.permitted(board)) return false;
    const label=this.nameEls.get(id);
    if (!label || label.classList.contains('jn-board-name-editing')) return false;
    if (this.gesture) this.cancel();
    const token=++this.namingToken;
    const input=document.createElement('input');
    input.type='text';
    input.className='jn-board-name-input';
    input.value=rawBoardName(board);
    input.maxLength=BOARD_NAME_MAX;
    input.spellcheck=false;
    input.setAttribute('aria-label',t('JN.Board.Rename'));
    const state={ token, id, input, label,
      startConnected:!!this.canvas.root.isConnected, done:false, composing:false };
    this.editing=state;
    label.textContent='';
    label.classList.add('jn-board-name-editing');
    label.append(input);
    const finish=commit=>this.finishRename(state,commit);
    input.addEventListener('compositionstart',()=>{ state.composing=true; });
    input.addEventListener('compositionend',()=>{ state.composing=false; });
    input.addEventListener('keydown',event=>{
      event.stopPropagation();
      if (state.composing || event.isComposing || event.keyCode===229) return;
      if (event.key==='Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        void finish(true);
      } else if (event.key==='Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        void finish(false);
      }
    });
    input.addEventListener('keyup',event=>event.stopPropagation());
    input.addEventListener('blur',()=>{ if (!state.done) void finish(true); });
    input.addEventListener('pointerdown',event=>event.stopPropagation());
    input.addEventListener('dblclick',event=>event.stopPropagation());
    try { input.focus({preventScroll:true}); input.select?.(); } catch { /* synthetic host */ }
    return true;
  }
  async finishRename(state, commit) {
    if (!state || state.done) return null;
    state.done=true;
    const { id, input, label, token }=state;
    const value=input.value;
    if (this.editing===state) this.editing=null;
    label.classList.remove('jn-board-name-editing');
    input.remove();
    if (this.nameEls.get(id)===label) this.refreshNameText(id);
    if (!commit) return null;
    const name=String(value ?? '').trim();
    if (!validBoardName(name)) return null;
    if (this.canvas.readOnly || this.namingToken!==token) return null;
    if (state.startConnected && !this.canvas.root.isConnected) return null;
    const board=this.canvas.layout.subBoards?.[id];
    if (!board || !this.permitted(board)) return null;
    const action={ action:'rename', id, name };
    if (!planBoardAction(this.canvas.layout,action,game.user?.id,{ isGM:game.user?.isGM })) {
      this.warnRejected(action);
      return null;
    }
    const result=await this.commit(action);
    if (result === false) ui.notifications?.warn(t('JN.Board.Rejected'));
    return action;
  }
  positionName(id, board) {
    const label=this.nameEls.get(id);
    if (!label || !board) return;
    const inset=TEXTURES.beam.hitWidth*boardBeamScale(board.width,board.height);
    label.style.left=`${board.x+board.width/2}px`;
    label.style.top=`${board.y+inset}px`;
    label.style.maxWidth=`${Math.max(0,board.width*0.8)}px`;
  }
  toggle() {
    if (this.canvas.readOnly) return;
    const active = !this.armed;
    this.cancelNaming();
    this.cancel();
    this.canvas.cancelNotePlacement?.();
    this.canvas.input?.leavePinsSelectionMode?.();
    this.canvas.deactivatePinTool(); this.canvas.cancelLinkTool();
    this.armed = active;
    this.syncTool();
    if (active) this.canvas.root.focus({ preventScroll: true });
  }
  deactivate() {
    this.cancelNaming();
    if (!this.armed && !this.gesture) return;
    this.cancel(); this.armed = false; this.syncTool();
  }
  point(event) {
    const r = this.canvas.viewport?.measure?.() ?? this.canvas.root.getBoundingClientRect();
    const v = this.canvas.view;
    return {
      x: ((event.clientX - r.left) / (r.scaleX || 1) - v.x) / v.k,
      y: ((event.clientY - r.top) / (r.scaleY || 1) - v.y) / v.k
    };
  }
  permitted(board) { return validBoard(board) && !this.canvas.readOnly; }
  update() {
    // Restore only within this synchronous render pass. Unrelated note updates
    // must not cancel a board drag or paint it back at its saved start position.
    for (const state of this.pendingMoves.values()) this.restoreMove(state);
    if (this.gesture?.kind === 'move') this.restoreMove(this.gesture);
    this.refreshBases = true;
    const boards = normalizeBoards(this.canvas.layout.subBoards);
    const nameCounts = new Map();
    for (const board of Object.values(boards)) nameCounts.set(board.name,(nameCounts.get(board.name) ?? 0)+1);
    if (this.gesture?.id && (!sameRect(boards[this.gesture.id],this.gesture.board)
        || !this.permitted(boards[this.gesture.id]))) this.cancel();
    for (const [id,state] of this.pendingMoves) {
      const current=boards[id];
      if (!current || sameRect(current,state.target) || !sameRect(current,state.board)) this.clearPending(id,false);
    }
    if (this.canvas.readOnly) { this.cancelNaming(); this.armed = false; this.syncTool(); }
    if (this.editing && (!boards[this.editing.id] || !this.permitted(boards[this.editing.id]))) {
      this.cancelNaming();
    }
    if (this.selectedId && !boards[this.selectedId]) this.selectedId = null;
    for (const [id, el] of this.elements) if (!boards[id]) {
      this.releaseArt(id); el.remove(); this.elements.delete(id);
      this.nameEls.get(id)?.remove(); this.nameEls.delete(id);
    }
    for (const [id, board] of Object.entries(boards)) {
      let el = this.elements.get(id);
      if (!el) {
        el = document.createElement('div'); el.className = 'jn-visual-board'; el.dataset.boardId = id;
        this.elements.set(id, el); this.layer.append(el);
      }
      let label=this.nameEls.get(id);
      if (!label) {
        label=document.createElement('div'); label.className='jn-board-name'; label.dataset.boardId=id;
        this.nameEls.set(id,label); this.nameLayer.append(label);
      }
      const signature = `${board.width}:${board.height}:${this.permitted(board)}`;
      if (el.dataset.art !== signature) {
        el.dataset.art = signature;
        this.releaseArt(id);
        el.innerHTML = boardImageMarkup(board.width, board.height) + (this.permitted(board) ? `
          <div class="jn-board-frame jn-board-frame-top" data-board-move title="${t('JN.Board.Move')}"></div>
          <div class="jn-board-frame jn-board-frame-right" data-board-move title="${t('JN.Board.Move')}"></div>
          <div class="jn-board-frame jn-board-frame-bottom" data-board-move title="${t('JN.Board.Move')}"></div>
          <div class="jn-board-frame jn-board-frame-left" data-board-move title="${t('JN.Board.Move')}"></div>
          ${['top-left','top-right','bottom-left','bottom-right'].map(edge=>`<div class="jn-board-resize jn-board-resize-${edge}" data-board-resize="${edge}" title="${t('JN.Board.Resize')}"></div>`).join('')}` : '');
      }
      this.position(el, board);
      const editingThis=this.editing?.id===id && this.editing.label===label
        && label.contains(this.editing.input);
      if (!editingThis) {
        label.classList.remove('jn-board-name-editing');
        label.textContent=(board.name || t('JN.Board.DefaultName'))
          + ((nameCounts.get(board.name) ?? 0)>1 ? ` · ${id.slice(0,6)}` : '');
      }
      label.title=t('JN.Board.Rename');
      el.classList.toggle('jn-board-selected', id === this.selectedId);
    }
    this.refreshVisibility();
  }
  restoreMove(state) {
    for (const p of state.preview ?? []) {
      const el=(p.kind==='labels' ? this.canvas.labelEls.get(p.id) : this.canvas.cardEls.get(p.id)) ?? p.el;
      if (el) { el.style.left=p.left; el.style.top=p.top; }
    }
    this.restorePins(state);
  }
  restorePins(state) {
    for (const pin of state.pins ?? []) {
      if (pin.previous === undefined) this.canvas.groupPinOverrides?.delete(pin.ref);
      else this.canvas.groupPinOverrides?.set(pin.ref,pin.previous);
    }
  }
  paintMoves() {
    const states=[...this.pendingMoves.values(), ...(this.gesture?.kind==='move' ? [this.gesture] : [])];
    for (const state of states) {
      const {dx=0,dy=0}=state.action ?? {};
      const el=this.elements.get(state.id);
      if (el) this.position(el,state.target ?? {...state.board,x:state.board.x+dx,y:state.board.y+dy});
      for (const p of state.preview ?? []) {
        const note=(p.kind==='labels' ? this.canvas.labelEls.get(p.id) : this.canvas.cardEls.get(p.id)) ?? p.el;
        if (!note) continue;
        if (this.refreshBases) { p.left=note.style.left; p.top=note.style.top; }
        note.style.left=`${parseFloat(p.left)+dx}px`; note.style.top=`${parseFloat(p.top)+dy}px`;
      }
      for (const pin of state.pins ?? []) {
        this.canvas.groupPinOverrides?.set(pin.ref,{x:pin.x+dx,y:pin.y+dy});
      }
    }
    // Both the pins and their thread endpoints consume the same live geometry next frame.
    this.canvas.boxMapCache=null;
    this.refreshBases=false;
  }
  clearPending(id,restore=true) {
    const state=this.pendingMoves.get(id);
    if (!state) return;
    this.pendingMoves.delete(id); globalThis.clearTimeout(state.timer);
    this.elements.get(id)?.classList.remove('jn-board-invalid');
    this.restorePins(state);
    if (restore) {
      const board=this.canvas.layout.subBoards?.[id];
      if (!sameRect(board,state.target)) this.restoreMove(state);
      if (board && this.elements.has(id)) this.position(this.elements.get(id),board);
      this.canvas.scheduleGeometry();
    }
  }
  releaseArt(id) {
    const state=this.artStates.get(id);
    if (!state) return;
    this.artStates.delete(id);
    state.lease.release();
    state.fallback?.lease.release();
    state.image.removeAttribute('src');
    const bitmap=state.image.nextElementSibling;
    if (bitmap?.classList.contains('jn-board-bitmap')) {
      bitmap.removeAttribute('data-ready'); bitmap.width=0; bitmap.height=0;
    }
  }
  setViewportSize(rect) {
    const width=rect?.width,height=rect?.height;
    if (!(width>0 && height>0)) return;
    if (this.viewportSize?.width===width && this.viewportSize?.height===height) return;
    this.viewportSize={width,height};
    this.refreshVisibility();
  }
  refreshVisibility() {
    if (!this.canRaster) return;
    const {x,y,k}=this.canvas.view;
    const viewport=this.canvas.root;
    // A shell render briefly detaches the canvas while updating it. Keeping the active
    // artwork lease avoids releasing/rebuilding the same bitmap on every remount; a real
    // teardown releases through disconnect(), and the connected geometry pass rechecks
    // visibility/zoom detail once the canvas is mounted again.
    if (!viewport.isConnected) return;
    const width=this.viewportSize?.width ?? viewport.clientWidth;
    const height=this.viewportSize?.height ?? viewport.clientHeight;
    for (const [id,el] of this.elements) {
      const board=this.canvas.layout.subBoards?.[id];
      if (!board) continue;
      const margin=256;
      const visible=this.pendingMoves.has(id) || this.gesture?.id===id || !width || !height
        || (board.x*k+x+board.width*k >= -margin && board.y*k+y+board.height*k >= -margin
          && board.x*k+x <= width+margin && board.y*k+y <= height+margin);
      if (!visible) { this.releaseArt(id); continue; }
      const raster=boardRasterSize(board.width,board.height,k,viewport.ownerDocument.defaultView?.devicePixelRatio??1);
      const native=raster.rasterWidth===Math.ceil(board.width)&&raster.rasterHeight===Math.ceil(board.height);
      const key=`${board.width}:${board.height}`+(native?'':`@${raster.rasterWidth}:${raster.rasterHeight}`);
      if (this.artStates.get(id)?.key === key) continue;
      const image=el.querySelector('.jn-board-art');
      const previous=this.artStates.get(id);
      const fallback=previous?.ready?previous:previous?.fallback;
      if(previous&&!previous.ready) previous.lease.release();
      if(fallback?.key===key) { this.artStates.set(id,fallback);continue; }
      const lease=this.artCache.acquire(key,{width:board.width,height:board.height,...raster});
      const state={ key, image, lease, fallback,ready:false };
      this.artStates.set(id,state);
      lease.promise.then(async artwork=>{
        if (typeof artwork !== 'string') return artwork;
        // Legacy injected caches can still provide URLs; decode before swapping them.
        const ImageClass=viewport.ownerDocument.defaultView?.Image;
        if(ImageClass && typeof ImageClass.prototype.decode==='function') {
          const decoded=new ImageClass();decoded.src=artwork;await decoded.decode();
        }
        return artwork;
      }).then(artwork=>{
        if (this.artStates.get(id) !== state) return;
        const bitmap=image.nextElementSibling;
        if (typeof artwork === 'string') {
          image.src=artwork;
          bitmap?.removeAttribute('data-ready');
        } else {
          if (!bitmap?.classList.contains('jn-board-bitmap')) throw Error('Board bitmap surface unavailable');
          bitmap.width=artwork.width;bitmap.height=artwork.height;
          const context=bitmap.getContext('2d');
          if (!context) throw Error('Board bitmap context unavailable');
          context.drawImage(artwork,0,0);
          bitmap.setAttribute('data-ready','');
          image.removeAttribute('src');
        }
        state.ready=true;state.fallback?.lease.release();state.fallback=null;
      }).catch(error=>{
        if (this.artStates.get(id) !== state) return;
        state.lease.release();
        if(state.fallback) this.artStates.set(id,state.fallback);
        else { this.artStates.delete(id);image.removeAttribute('src'); }
        if (error?.name !== 'AbortError') console.warn('Journalinator board artwork:',error);
      });
    }
  }
  disconnect() {
    this.cancelNaming();
    this.cancel();
    for (const id of [...this.pendingMoves.keys()]) this.clearPending(id);
    for (const id of [...this.artStates.keys()]) this.releaseArt(id);
  }
  position(el, board) {
    Object.assign(el.style, { left: `${board.x}px`, top: `${board.y}px`, width: `${board.width}px`, height: `${board.height}px` });
    const scale=boardFrameScale(board.width,board.height);
    el.style.setProperty('--jn-board-shadow',`0 ${18*scale}px ${24*scale}px ${-8*scale}px #0009, ${12*scale}px ${44*scale}px ${72*scale}px ${-12*scale}px #0007`);
    el.style.setProperty('--jn-frame-inset',`${TEXTURES.woodInset*scale}px`);
    el.style.setProperty('--jn-frame-hit',`${TEXTURES.beam.hitWidth*boardBeamScale(board.width,board.height)}px`);
    el.style.setProperty('--jn-corner-inset',`${TEXTURES.corner.x*scale}px`);
    el.style.setProperty('--jn-corner-hit',`${TEXTURES.corner.width*scale}px`);
    if (el.dataset?.boardId) this.positionName(el.dataset.boardId, board);
  }
  stop(event) { event?.preventDefault(); event?.stopImmediatePropagation(); }
  clearSelection() {
    this.selectedId = null;
    for (const el of this.elements.values()) el.classList.remove('jn-board-selected');
  }
  down(event) {
    if (event.target.closest('.jn-right-inspector')) return;
    if (this.editing) {
      if (event.target.closest('.jn-board-name')) return;
      this.stop(event);
      if (event.type === 'pointerdown') void this.finishRename(this.editing, true);
      return;
    }
    if (event.target.closest('.jn-board-name')) return;
    if (event.button !== 0 || this.canvas.readOnly || this.gesture) return;
    const target = event.target.closest('[data-board-move], [data-board-resize]');
    if (!this.armed && !target && this.canvas.selectBoardsOnly
        && !this.canvas.notePlacement && !this.canvas.linkPlacement && !this.canvas.pinTool) {
      if (event.target.closest('.jn-right-inspector, .jn-floating-toolbar, .jn-floating-popover, .jn-note-editor, .jn-note-controls, .jn-note-popover, .jn-pin-popover, .jn-selection-bar, .jn-context-menu, .jn-board-map, .jn-history-overlay, .jn-route-chooser, .jn-board-name, input, textarea, select, [contenteditable]')) return;
      const boardId = boardForPoint(this.canvas.layout.subBoards, this.point(event));
      this.selectedId = boardId ?? null;
      this.canvas.clearSelection?.();
      for (const [id, el] of this.elements) el.classList.toggle('jn-board-selected', id === this.selectedId);
      this.canvas.root.focus?.({ preventScroll: true });
      this.stop(event);
      return;
    }
    if (!this.armed && !target) {
      this.selectedId = null;
      for (const el of this.elements.values()) el.classList.remove('jn-board-selected');
      return;
    }
    if (this.armed && event.target.closest('button,input,textarea,.jn-floating-toolbar,.jn-context-menu')) return;
    const id = target?.closest('[data-board-id]')?.dataset.boardId;
    const board = id ? this.canvas.layout.subBoards?.[id] : null;
    if (this.pendingMoves.has(id)) { this.stop(event); return; }
    if (board && !this.permitted(board)) return;
    const kind = this.armed ? 'create' : target.hasAttribute('data-board-resize') ? 'resize' : 'move';
    if (kind === 'move' && boardMembers(this.canvas.layout, id).some(n => this.canvas.isNoteLocked(n))) {
      this.stop(event); ui.notifications?.warn(t('JN.Selection.LockedGroup')); return;
    }
    this.stop(event);
    this.selectedId = id ?? null;
    this.canvas.clearSelection?.();
    for (const [boardId, el] of this.elements) el.classList.toggle('jn-board-selected', boardId === this.selectedId);
    this.canvas.root.focus({ preventScroll: true });
    this.gesture = { kind, id, board: board ? { ...board } : null, start: this.point(event),
      edge:target?.dataset.boardResize ?? 'bottom-right',
      pointerId: event.pointerId, preview: [], action: null };
    if (board) {
      const members = membersOf(this.canvas.layout, id);
      this.gesture.expected = { board: { ...board }, members: Object.fromEntries(
        Object.entries(members).map(([kind, list]) => [kind, list.map(([memberId]) => memberId)]) ),
        positions: Object.fromEntries(Object.entries(members).map(([kind, list]) => [kind,
          Object.fromEntries(list.map(([memberId,item]) => [memberId, {x:item.x,y:item.y,
            boardId:item.boardId,origin:item.autoSizeOrigin ? {...item.autoSizeOrigin} : null}]))])) };
    }
    if (kind === 'move') {
      this.gesture.preview=boardMembers(this.canvas.layout,id).map(noteId=>{
        const el=this.canvas.cardEls.get(noteId);
        return el ? {id:noteId,el,left:el.style.left,top:el.style.top} : null;
      }).filter(Boolean);
      this.gesture.preview.push(...membersOf(this.canvas.layout,id).labels.map(([labelId])=>{
        const el=this.canvas.labelEls.get(labelId);
        return el ? {kind:'labels',id:labelId,el,left:el.style.left,top:el.style.top} : null;
      }).filter(Boolean));
      this.gesture.pins=Object.entries(this.canvas.layout.pins ?? {})
        .filter(([,pin])=>!pin.noteId && pin.boardId===id)
        .map(([pinId,pin])=>({ref:`p:${pinId}`,x:pin.x,y:pin.y,
          previous:this.canvas.groupPinOverrides?.get(`p:${pinId}`)}));
    }
    try { this.canvas.root.setPointerCapture?.(event.pointerId); } catch { /* synthetic/expired pointer */ }
  }
  move(event) {
    const g = this.gesture;
    if (!g || event.pointerId !== g.pointerId) return;
    this.stop(event);
    const point = this.point(event), dx = point.x - g.start.x, dy = point.y - g.start.y;
    if (!g.action && g.kind !== 'create' && Math.hypot(dx,dy)*this.canvas.view.k<3) return;
    if (g.kind === 'create') {
      g.rect = boardRect(g.start, point);
      this.position(this.preview, g.rect); this.preview.hidden = false;
      this.preview.classList.toggle('jn-board-invalid', !planBoardAction(this.canvas.layout,{action:'create',id:'preview',board:{...g.rect,name:'Board'}},game.user.id));
    } else if (g.kind === 'resize') {
      const rect=resizeBoardEdge(g.board,g.edge,dx,dy);
      g.action = { action: 'resize', id: g.id, x:rect.x, y:rect.y, width:rect.width, height:rect.height,
        expected:g.expected };
      // Only a lightweight outline follows the pointer. The native artwork is
      // composed once when the final size is saved, never on a pointermove.
      this.position(this.preview,rect); this.preview.hidden=false;
      this.positionName(g.id,rect);
      this.preview.classList.toggle('jn-board-invalid', !planBoardAction(this.canvas.layout,g.action,game.user.id,{isGM:game.user.isGM}));
    } else {
      g.action = { action: 'move', id: g.id, dx, dy, expected:g.expected };
      this.elements.get(g.id)?.classList.toggle('jn-board-invalid', !planBoardAction(this.canvas.layout,g.action,game.user.id,{isGM:game.user.isGM}));
      this.paintMoves();
      this.canvas.scheduleGeometry();
    }
  }
  restorePreview() {
    if (this.gesture) this.restoreMove(this.gesture);
    if (this.gesture) this.gesture.preview = [];
  }
  up(event) {
    const g = this.gesture;
    if (!g || event.pointerId !== g.pointerId) return;
    this.stop(event);
    if (g.kind === 'create') {
      // Release pointer capture and end the gesture before any asynchronous dialog.
      const rect = g.rect ? { ...g.rect } : null;
      this.cancel();
      this.armed = false;
      this.syncTool();
      if (rect) void this.promptAndCommit('create', { rect });
      return;
    }
    const action = g.action;
    if (action && !planBoardAction(this.canvas.layout,action,game.user.id,{isGM:game.user.isGM})) {
      this.cancel(); this.armed=false; this.syncTool();
      this.warnRejected(action); return;
    }
    if (g.kind==='move' && action && (action.dx || action.dy)) {
      // Keep the drop where the user placed it until the authoritative layout
      // confirms it. cancel() here used to cause a backward/forward snap.
      this.gesture=null;
      if (this.canvas.root.hasPointerCapture?.(g.pointerId)) this.canvas.root.releasePointerCapture(g.pointerId);
      g.target={...g.board,x:g.board.x+action.dx,y:g.board.y+action.dy};
      g.timer=globalThis.setTimeout(()=>{if(this.pendingMoves.get(g.id)===g)this.clearPending(g.id);},5000); g.timer?.unref?.();
      this.pendingMoves.set(g.id,g);
      this.armed=false;this.syncTool();this.paintMoves();
      void this.commit(action).then(result=>{if(result===false && this.pendingMoves.get(g.id)===g)this.clearPending(g.id);});
      return;
    }
    this.cancel(); this.armed = false; this.syncTool();
    if (action) void this.commit(action);
  }
  warnRejected(action) {
    const reason=action
      ? boardActionRejectionReason(this.canvas.layout,action,game.user?.id) : null;
    ui.notifications?.warn(t(BOARD_REJECTION_KEYS[reason] ?? 'JN.Board.Rejected'));
  }
  async promptAndCommit(kind, data) {
    if (this.naming || this.editing) return null;
    const token = ++this.namingToken;
    const startConnected = !!this.canvas.root.isConnected;
    this.naming = { token, kind, id: data?.id ?? null };
    try {
      const title = kind === 'create' ? t('JN.Board.NamePrompt') : t('JN.Board.Rename');
      const initial = kind === 'create'
        ? t('JN.Board.DefaultName')
        : (this.canvas.layout.subBoards?.[data?.id]?.name || t('JN.Board.DefaultName'));
      const name = await promptBoardName(title, initial);
      if (this.naming?.token !== token) return null;
      if (!name || this.canvas.readOnly) return null;
      if (startConnected && !this.canvas.root.isConnected) return null;
      let action;
      if (kind === 'create') {
        if (!validBoard(data?.rect)) return null;
        const id = foundry.utils.randomID();
        action = { action: 'create', id, board: { ...data.rect, name } };
      } else {
        const board = this.canvas.layout.subBoards?.[data?.id];
        if (!board || !this.permitted(board)) return null;
        action = { action: 'rename', id: data.id, name };
      }
      if (!planBoardAction(this.canvas.layout, action, game.user.id, { isGM: game.user.isGM })) {
        this.warnRejected(action);
        return null;
      }
      await this.commit(action);
      return action;
    } finally {
      if (this.naming?.token === token) this.naming = null;
    }
  }
  cancel(event) {
    if (event) this.stop(event);
    this.restorePreview();
    const g = this.gesture;
    this.gesture = null;
    if (g && this.canvas.root.hasPointerCapture?.(g.pointerId)) this.canvas.root.releasePointerCapture(g.pointerId);
    this.preview.hidden = true;
    if (g?.id) this.elements.get(g.id)?.classList.remove('jn-board-invalid');
    if (g?.board && this.elements.has(g.id)) {
      const el = this.elements.get(g.id); this.position(el, g.board);
    }
    if (g) this.canvas.scheduleGeometry();
  }
  async commit(action) {
    try { return await this.canvas.callbacks.onVisualBoard?.(action); }
    catch (error) { ui.notifications?.warn(error.message || t('JN.Board.Rejected')); return false; }
  }
}
