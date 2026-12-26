/**
 * Canvas selection controller.
 *
 * Owns every note/label/pin/link selection state transition, box selection, label/stamp highlight
 * sync, the right-edge selection bar sync, link inspector close/delete helpers, pin click/key
 * selection transitions and stale-selection pruning. It reads the host's public canvas state
 * (`selectedNoteId`, `selectedNoteIds`, `selectedLabelIds`, `selectedLinkId`, `selectedLinkIds`,
 * `selectedPinRef`, `selectedPinRefs`, `selectionBox`, `selectionBar`, `root`, `cardEls`,
 * `labelEls`, `linksById`, `layout`, `notesById`, `cardSizes`, `pinLayer`, `pinTool`, `pinPopover`,
 * `editingNoteId`, `readOnly`, `callbacks`, `viewport`, `pins`) and calls documented host seams:
 *
 *   host._syncFloatingToolbar()          refresh the inspector toolbar (inspector-owned)
 *   host.isNoteLocked(noteId)            lease lookup for box selection and card presses
 *   host.getSelectedNoteIds()            current measured note selection
 *   host.pins.point/ref helpers          pin selection validity and current refs
 */
const DRAG_THRESHOLD = 5;

export function createSelectionController(host) {
  /**
   * Deselects the link (and with it the right-panel inspector). `restoreFocus` is for Escape:
   * focus goes back to the link's source card or the canvas.
   */
  function closeLinkToolbar({ restoreFocus = false } = {}) {
    const link = host.selectedLinkId ? host.linksById.get(host.selectedLinkId) : null;
    clearLinkSelection();
    if (!restoreFocus) return;
    const card = link?.sourceId ? host.cardEls.get(link.sourceId) : null;
    const target = card?.querySelector("[data-card-text]:not([hidden])") ?? host.root;
    target.focus?.({ preventScroll: true });
  }

  function requestDeleteLink(link) {
    if (link.boardPinLink) host.callbacks.onBoardPinAction?.({ type: "deleteLink", linkId: link.id });
    else host.callbacks.onDeleteLink?.(link.sourceId, link.id);
  }

  /** Selection is a class toggle, so clicking a thread never forces a full SVG rebuild. */
  function syncLinkSelection({ syncToolbar = true } = {}) {
    for (const group of host.root.querySelectorAll(".jn-links g[data-id], .jn-pin-links g[data-pin-link]")) {
      const id = group.dataset.id ?? group.dataset.pinLink;
      group.classList.toggle("jn-link-selected", id === host.selectedLinkId || host.selectedLinkIds.has(id));
    }
    if (syncToolbar) host._syncFloatingToolbar();
  }

  /** Clears the link selection without touching notes, labels or pins. */
  function clearLinkSelection() {
    host.selectedLinkId = null;
    host.selectedLinkIds.clear();
    syncLinkSelection();
  }

  /**
   * The read-mode note toolbar is a screen-space overlay independent of canvas zoom. It is
   * hidden while a link is selected or the in-place editor owns the card.
   */
  function syncSelectionBar() {
    updateNoteSelection();
    host.rightInspector?.update();
  }

  function updateNoteSelection() {
    host.root.dataset.singleNoteSelected = "false";
    if (!host.selectionBar) return;
    // R4/R7: the note-control column and the pin/pen style column share the right edge.
    // While the pin tool is armed the pen column owns that space; the note column returns
    // as soon as the pin tool is deactivated.
    if (host.pinTool || host.selectedLinkId || host.selectedLinkIds.size) {
      host.selectionBar.hide();
      return;
    }
    const ids = host.editingNoteId ? [host.editingNoteId] : host.getSelectedNoteIds();
    if (!ids.length) {
      host.selectionBar.hide();
      return;
    }
    const notes = ids.map(id => host.notesById.get(id)).filter(Boolean);
    if (!notes.length) {
      host.selectionBar.hide();
      return;
    }
    const lockedIds = ids.filter(id => host.isNoteLocked(id));
    host.root.dataset.singleNoteSelected = ids.length === 1 && !host.readOnly
      && lockedIds.length === 0 ? "true" : "false";
    host.selectionBar.update({
      notes,
      lockedIds,
      readOnly: host.readOnly,
      editingNoteId: host.editingNoteId,
      cards: host.layout.cards ?? {}
    });
    host.selectionBar.position(host.cardEls.get(ids[ids.length - 1]), host.root);
  }

  /** Only the old and new note selections can change their card class. */
  function syncCardSelection(previousNoteIds) {
    for (const id of new Set([...previousNoteIds, ...host.selectedNoteIds])) {
      const selected = host.selectedNoteIds.has(id);
      if (previousNoteIds.has(id) !== selected)
        host.cardEls.get(id)?.classList.toggle("selected", selected);
    }
  }

  function highlightLabels(ids) {
    host.selectedLabelIds = new Set(ids);
    for (const label of host.root.querySelectorAll(".jn-label, .jn-card-stamps .jn-stamp")) {
      label.classList.toggle("jn-label-selected", host.selectedLabelIds.has(label.dataset.stampLabelId ?? label.dataset.id));
    }
  }

  /**
   * Single state-transition primitive shared by every object-selection replacement. Pin primary
   * is only supplied by pin-selection paths; ordinary note/label/link transitions clear it.
   */
  function applySelection({ ids = [], primary = null, labelIds = [], pinRefs = [], linkIds = [], pinPrimary = null }) {
    highlightLabels(labelIds);
    const previousNoteIds = host.selectedNoteIds;
    host.selectedNoteIds = new Set(ids);
    host.selectedNoteId = primary;
    host.selectedPinRef = pinPrimary && pinRefs.includes(pinPrimary) ? pinPrimary : null;
    host.selectedPinRefs = new Set(pinRefs);
    host.selectedLinkId = null;
    host.selectedLinkIds = new Set(linkIds);
    if (host.selectedLinkIds.size === 1 && !ids.length && !pinRefs.length) {
      host.selectedLinkId = [...host.selectedLinkIds][0];
    }
    host.pins.syncSelection();
    // The single toolbar sync below folds the link and card class changes into one final state.
    syncLinkSelection({ syncToolbar: false });
    syncCardSelection(previousNoteIds);
  }

  function setSelection(ids, primary = null, labelIds = [], pinRefs = [], linkIds = []) {
    applySelection({ ids, primary, labelIds, pinRefs, linkIds });
    host._syncFloatingToolbar();
    host.callbacks.onSelectNote(primary);
  }

  /** Pin-only selection replacement: refs are validated against the live pin points. */
  function setPinSelection(refs, primary = null) {
    const valid = [...new Set(refs ?? [])].filter(ref => host.pins.point(ref));
    host.selectedPinRefs = new Set(valid);
    host.selectedPinRef = primary && host.selectedPinRefs.has(primary) ? primary : null;
    host.pins.syncSelection();
  }

  /** Legacy single selected-pin transition (All mode and outside-click dismissal). */
  function setSelectedPin(ref) {
    const next = ref ?? null;
    host.selectedPinRef = next;
    if (next) host.selectedPinRefs.clear();
    if (host.pinPopover?.mode === "pin" && next && host.pinPopover.ref !== next) {
      host.pinPopoverController.close();
    }
    host.pins.syncSelection();
  }

  function clearPinSelection() {
    host.selectedPinRef = null;
    host.selectedPinRefs.clear();
    host.pins.syncSelection();
  }

  /** Pins-only click: replace the selection, or add/remove one ref with Ctrl/Cmd. */
  function applyPinClick(ref, additive) {
    if (!ref || !host.pins.point(ref)) return;
    // Excluded mains are not selectable through either click or box selection.
    if (host.selectionMode === "pins" && host.excludeMainPins && host.pins.isMainRef(ref)) return;
    let list;
    let primary;
    if (additive) {
      const refs = new Set(host.pins.selectionRefs());
      if (refs.has(ref)) refs.delete(ref); else refs.add(ref);
      list = [...refs];
      primary = refs.has(ref) ? ref : (list[0] ?? null);
    } else {
      list = [ref];
      primary = ref;
    }
    applySelection({ ids: [], primary: null, labelIds: [], pinRefs: list, linkIds: [], pinPrimary: primary });
    host._syncFloatingToolbar();
    host.callbacks.onSelectNote(null);
  }

  /** Drops deleted pin refs from the selection after a successful write. */
  function forgetPins(refs) {
    const list = new Set(refs ?? []);
    if (!list.size) return;
    for (const ref of list) host.selectedPinRefs.delete(ref);
    if (host.selectedPinRef && list.has(host.selectedPinRef)) host.selectedPinRef = null;
  }

  /** Drops one deleted pin ref; legacy single-pin deletes also clear the primary. */
  function forgetPin(ref, { clearPrimary = false } = {}) {
    if (!ref) return;
    host.selectedPinRefs.delete(ref);
    if (clearPrimary || host.selectedPinRef === ref) host.selectedPinRef = null;
  }

  /** Removes pin refs that no longer have a rendered pin element. */
  function retainPinRefs(validRefs) {
    const valid = validRefs instanceof Set ? validRefs : new Set(validRefs ?? []);
    if (host.selectedPinRef && !valid.has(host.selectedPinRef)) host.selectedPinRef = null;
    for (const ref of host.selectedPinRefs) {
      if (!valid.has(ref)) host.selectedPinRefs.delete(ref);
    }
  }

  /** Prunes note and label selections removed by an authoritative canvas update. */
  function pruneDeleted() {
    for (const id of host.selectedLabelIds) {
      if (!host.layout.labels?.[id]) host.selectedLabelIds.delete(id);
    }
    for (const id of [...host.selectedNoteIds]) {
      if (!host.notesById.has(id)) host.selectedNoteIds.delete(id);
    }
    if (host.selectedNoteId && !host.notesById.has(host.selectedNoteId)) host.selectedNoteId = null;
  }

  /** Prunes selected link ids no longer present in the live note/pin graph. */
  function retainLinks(liveIds) {
    const live = liveIds instanceof Set ? liveIds : new Set(liveIds ?? []);
    for (const id of [...host.selectedLinkIds]) {
      if (!live.has(id)) host.selectedLinkIds.delete(id);
    }
    if (host.selectedLinkId && !live.has(host.selectedLinkId)) host.selectedLinkId = null;
  }

  /**
   * Restores the app/private canvas primary note across shell renders without changing a
   * multi-note selection or triggering layout work. The next update prunes stale ids.
   */
  function setPrimaryNote(noteId) {
    host.selectedNoteId = noteId ?? null;
  }

  function selectLabel(id, additive = false) {
    if (additive) {
      const labels = new Set(host.selectedLabelIds);
      if (labels.has(id)) labels.delete(id);
      else labels.add(id);
      const notes = host.getSelectedNoteIds();
      setSelection(notes, notes.length === 1 && !labels.size ? notes[0] : null, labels);
      return;
    }
    setSelection([], null, [id]);
  }

  /** Link hit click: additive keeps compatible note/pin selection; plain replaces it. */
  function selectLink(id, { additive = false } = {}) {
    const links = new Set(additive ? host.selectedLinkIds : []);
    if (additive && links.has(id)) links.delete(id);
    else links.add(id);
    setSelection(
      additive ? [...host.selectedNoteIds] : [],
      null,
      [],
      additive ? [...host.selectedPinRefs] : [],
      [...links]
    );
  }

  /**
   * Card press transition. Clears incompatible link/label selections before the lock guard
   * (matching the historical press), promotes an unselected card immediately so a drag moves it,
   * and returns the pre-press snapshots needed to resolve click/toggle/cancel semantics.
   */
  function beginCardPress(id) {
    const initialLabelIds = [...host.selectedLabelIds];
    const initialIds = [...host.selectedNoteIds];
    const promoted = !host.selectedNoteIds.has(id);
    const selectedIds = promoted ? [id] : [...host.selectedNoteIds];
    clearLinkSelection();
    highlightLabels([]);
    if (selectedIds.some(noteId => host.isNoteLocked(noteId))) {
      return { initialIds, initialLabelIds, selectedIds, locked: true };
    }
    if (promoted) {
      const previousNoteIds = host.selectedNoteIds;
      host.selectedNoteIds = new Set([id]);
      host.selectedNoteId = id;
      host.selectedPinRef = null;
      host.selectedPinRefs.clear();
      host.pins.syncSelection();
      syncCardSelection(previousNoteIds);
      syncSelectionBar();
      host.callbacks.onSelectNote?.(id);
    }
    return { initialIds, initialLabelIds, selectedIds, locked: false };
  }

  function showSelectionBox(sx, sy, x, y) {
    const rect = host.root.getBoundingClientRect();
    const left = Math.min(sx, x) - rect.left;
    const top = Math.min(sy, y) - rect.top;
    host.selectionBox.style.left = `${left}px`;
    host.selectionBox.style.top = `${top}px`;
    host.selectionBox.style.width = `${Math.abs(x - sx)}px`;
    host.selectionBox.style.height = `${Math.abs(y - sy)}px`;
    host.selectionBox.style.display = "block";
  }

  function finishSelection(drag, clientX, clientY) {
    host.selectionBox.style.display = "none";
    if (host.selectBoardsOnly) {
      setSelection([], null, [], [], []);
      return;
    }
    if (drag.moved <= DRAG_THRESHOLD) {
      setSelection([], null, [], [], []);
      return;
    }
    const left = Math.min(drag.sx, clientX);
    const right = Math.max(drag.sx, clientX);
    const top = Math.min(drag.sy, clientY);
    const bottom = Math.max(drag.sy, clientY);
    const intersects = el => {
      const box = el.getBoundingClientRect();
      return box.right >= left && box.left <= right && box.bottom >= top && box.top <= bottom;
    };
    const topLeft = host.viewport.toWorld(left, top);
    const bottomRight = host.viewport.toWorld(right, bottom);
    const x0 = Math.min(topLeft.x, bottomRight.x), x1 = Math.max(topLeft.x, bottomRight.x);
    const y0 = Math.min(topLeft.y, bottomRight.y), y1 = Math.max(topLeft.y, bottomRight.y);
    if (host.selectionMode === "pins") {
      // Pins only: attached pins stay stable refs; owners/labels/links are never added.
      const refs = new Set(drag.additive ? drag.initialPinRefs ?? [] : []);
      for (const pin of host.pinLayer.querySelectorAll("[data-pin-ref]")) {
        const ref = pin.dataset.pinRef;
        if (host.excludeMainPins && host.pins.isMainRef(ref)) continue;
        const point = host.pins.point(ref);
        if (!point || point.x < x0 || point.x > x1 || point.y < y0 || point.y > y1) continue;
        refs.add(ref);
      }
      setSelection([], null, [], [...refs], []);
      return;
    }
    const notes = new Set(drag.additive && ["all", "notes"].includes(host.selectionMode)
      ? drag.initialIds : []);
    if (host.selectionMode === "all" || host.selectionMode === "notes") {
      for (const [id, el] of host.cardEls) {
        if (intersects(el) && !host.isNoteLocked(id)) notes.add(id);
      }
    }
    // Pins use world positions because their DOM boxes are tiny and may be zero-sized in
    // embedded/nonvisual environments. An attached pin selects its owning note; only free board
    // pins join the selection as independent objects.
    const pins = new Set(drag.additive && host.selectionMode === "all"
      ? drag.initialPinRefs ?? [] : []);
    if (host.selectionMode === "all") for (const pin of host.pinLayer.querySelectorAll("[data-pin-ref]")) {
      const ref = pin.dataset.pinRef;
      const point = host.pins.point(ref);
      if (!point || point.x < x0 || point.x > x1 || point.y < y0 || point.y > y1) continue;
      if (ref.startsWith("p:")) {
        const data = host.layout.pins?.[ref.slice(2)];
        if (data?.noteId && host.cardEls.has(data.noteId) && !host.isNoteLocked(data.noteId)) notes.add(data.noteId);
        else if (data && !data.noteId) pins.add(ref);
      } else if (ref.startsWith("n:") && pin.dataset.noteId && !host.isNoteLocked(pin.dataset.noteId)) {
        notes.add(pin.dataset.noteId);
      }
    }
    const links = new Set(drag.additive && ["all", "links"].includes(host.selectionMode)
      ? drag.initialLinkIds : []);
    if (host.selectionMode === "all" || host.selectionMode === "links") {
      for (const hit of host.root.querySelectorAll(".jn-link-hit, .jn-pin-link-hit")) {
        const id = hit.dataset.id ?? hit.dataset.pinLink;
        if (!id || !intersects(hit) || host.links.linkLocked(host.linksById.get(id))) continue;
        links.add(id);
      }
    }
    const ids = [...notes];
    setSelection(ids, ids.length === 1 && !pins.size && !links.size ? ids[0] : null,
      [], [...pins], [...links]);
  }

  return {
    setSelection,
    setPinSelection,
    setSelectedPin,
    clearPinSelection,
    applyPinClick,
    forgetPins,
    forgetPin,
    retainPinRefs,
    pruneDeleted,
    retainLinks,
    setPrimaryNote,
    highlightLabels,
    selectLabel,
    selectLink,
    beginCardPress,
    clearLinkSelection,
    showSelectionBox,
    finishSelection,
    syncSelectionBar,
    syncLinkSelection,
    closeLinkToolbar,
    requestDeleteLink
  };
}
