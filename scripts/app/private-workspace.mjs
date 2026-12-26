import { privateCanvasHistory, replayPrivateCanvas } from "../store/private-store/canvas-history.mjs";
import { visualBoardAction } from "./private-workspace/visual-boards.mjs";
import JournalCanvas from "./canvas.mjs";
import { nativeZoomLimit } from "./canvas/viewport.mjs";
import PrivateNoteEditor from "./private-editor.mjs";
import { privateStore } from "../store/private-store.mjs";
import { noteSearchLabel } from "./note-search.mjs";
import { getLinkPen, setLinkPen } from "../pen-store.mjs";
import {
  creationPlacementForEntry, openCreationMenu, openCreationPicker, resolveCreationSelection
} from "./creation-menu.mjs";
import { t } from "../i18n.mjs";
import { boardForPoint } from "../visual-boards.mjs";
import * as persistence from "./private-workspace/persistence.mjs";
import {
  adoptWorkspaceSnapshot, clearWorkspaceSnapshot, readWorkspaceSnapshot
} from "./private-workspace/snapshot.mjs";
import * as notesActions from "./private-workspace/notes.mjs";
import * as layoutActions from "./private-workspace/layout.mjs";
import * as linkActions from "./private-workspace/links.mjs";
import * as pinActions from "./private-workspace/pins.mjs";
import * as appearanceActions from "./private-workspace/appearance.mjs";
import * as historyActions from "./private-workspace/history.mjs";

/**
 * Private tab façade.
 *
 * Owns page/workspace lifecycle, selection, canvas and editor mounting, and composition.
 * Persistence/CAS lives in `private-workspace/persistence.mjs`; note, layout, link, pin,
 * appearance/lease and history work live in their cohesive modules. Public methods,
 * fields (`page`, `workspace`, `canvas`, `editor`) and callbacks remain unchanged for JournalApp
 * and tests.
 */
export default class PrivateWorkspace {
  constructor({
    onChange, onSelectionChange, onSend, onStamp, onPinToolChange, onLinkToolChange, onBoardToolChange,
    onStampAppearance, resolveNoteAppearance, resolveNoteCreationAppearance,
    resolveCreationAppearance, onUpdateNoteAppearance, onSelectionModeChange, onDeletePins,
    onPlaceNoteAt, onNotePlacementChange, onPanEnd, pickTokenArt
  } = {}) {
    this.onChange = onChange ?? (() => {});
    this.onSelectionChange = onSelectionChange ?? (() => {});
    this.onSend = onSend ?? (() => {});
    this.onStamp = onStamp ?? (() => {});
    this.onPinToolChange = onPinToolChange ?? (() => {});
    this.onLinkToolChange = onLinkToolChange ?? (() => {});
    this.onSelectionModeChange = onSelectionModeChange ?? (() => {});
    this.onDeletePins = onDeletePins ?? (() => {});
    this.onPlaceNoteAt = typeof onPlaceNoteAt === "function" ? onPlaceNoteAt : null;
    this.onNotePlacementChange = typeof onNotePlacementChange === "function"
      ? onNotePlacementChange : (() => {});
    this.onPanEnd = typeof onPanEnd === "function" ? onPanEnd : (() => {});
    this.onStampAppearance = typeof onStampAppearance === "function" ? onStampAppearance : null;
    this.onNoteAppearance = typeof onUpdateNoteAppearance === "function" ? onUpdateNoteAppearance : null;
    this.resolveNoteCreationAppearance = typeof resolveNoteCreationAppearance === "function"
      ? resolveNoteCreationAppearance : null;
    this.resolveCreationAppearance = typeof resolveCreationAppearance === "function"
      ? resolveCreationAppearance : null;
    this.pickTokenArt = typeof pickTokenArt === "function" ? pickTokenArt : null;
    this.page = null;
    this.workspace = null;
    this.historyDialog = null;
    this.creationPicker = null;
    this.selectedNoteId = null;
    this.writeTail = Promise.resolve();
    this.cameraMemory = null;
    this.deleteConfirmPending = false;
    this.dimMatch = () => true;
    this.creationContext = null;

    this.canvas = new JournalCanvas({
      onSelectNote: id => {
        this.selectedNoteId = id;
        this.onSelectionChange(this.getSelectedNoteIds());
      },
      onEditNote: (id, point, options) => this.beginEditing(id, point, null, null, options?.slot ?? null),
      onCreateNoteAt: (x, y) => this.openCreationMenuAt({ x, y }),
      onPlaceNoteAt: (x, y) => this.onPlaceNoteAt?.(x, y),
      onNotePlacementChange: active => this.onNotePlacementChange(active),
      onVisualBoard: action => visualBoardAction(this, action),
      onBoardToolChange: active => onBoardToolChange?.(active),
      onPinToolChange: active => this.onPinToolChange(active),
      onLinkToolChange: () => this.onLinkToolChange(),
      onSelectionModeChange: mode => this.onSelectionModeChange(mode),
      onDeletePins: plan => this.onDeletePins(plan),
      onDeletePinsBatch: refs => this.deletePins(refs),
      onPanEnd,
      loadCamera: () => persistence.loadCamera(this),
      onViewChange: view => persistence.queueViewport(this, view),
      onMoveCard: (id, x, y) => this.moveCard(id, x, y),
      onSetCardLayers: entries => layoutActions.setCardLayers(this,entries),
      onMoveCards: moves => this.moveCards(moves),
      onLayoutMotion: motions => layoutActions.layoutMotion(this, motions),
      onResizeCard: (id, width, height) => this.resizeCard(id, width, height),
      onToggleTask: (id, index) => this.toggleTask(id, index),
      onDeleteNote: id => this.deleteNotes([id]),
      onAddLabelAt: (x, y) => this.addLabel({ x, y }),
      onRemoveLabel: id => this.removeLabel(id),
      onMoveLabel: (id, x, y) => this.updateLabel(id, { x, y }),
      onEditLabel: id => this.editLabel(id),
      onAttachStamp: (noteId, stamp, color, corner) => this.attachStamp(noteId, stamp, color, corner),
      onStampCorner: (id, corner) => this.updateLabel(id, { corner }),
      onStampColor: (id, color) => this.updateLabel(id, { color }),
      onCreateLink: (sourceId, targetId, ports) => this.createLink(sourceId, targetId, ports),
      onUpdateLink: (noteId, linkId, fields) => this.updateLink(noteId, linkId, fields),
      onDeleteLink: (noteId, linkId) => this.deleteLink(noteId, linkId),
      onAddCardAnchor: (noteId, anchor) => this.addCardAnchor(noteId, anchor),
      onMoveCardAnchor: (noteId, anchorId, x, y) => this.moveCardAnchor(noteId, anchorId, x, y),
      onRemoveCardAnchor: (noteId, anchorId) => this.removeCardAnchor(noteId, anchorId),
      onBoardPinAction: action => this.boardPinAction(action),
      getLinkPen: () => getLinkPen(),
      onLinkPenChange: pen => setLinkPen(pen),
      onSetLayout: (ids, layout) => this.applyAppearance(ids, { layout }),
      onSetAppearance: (ids, patch) => this.applyAppearance(ids, patch),
      onAddImage: ids => {
        const task = this.addImageNote(ids);
        Promise.resolve(task).then(ok => {
          if (ok && this.canvas?.notePlacement) this.canvas.cancelNotePlacement();
        }).catch(() => {});
        return task;
      },
      onChooseBackground: ids => this.chooseBackground(ids),
      onAutoSize: ids => this.autoSizeNotes(ids),
      onHistory: id => this.openHistory(id),
      onSendNote: (id, trigger) => this.onSend(id, trigger),
      onDeleteNotes: ids => this.deleteNotes(ids),
      ...(typeof resolveNoteAppearance === "function" ? { resolveNoteAppearance } : {}),
      ...(typeof onUpdateNoteAppearance === "function"
        ? { onUpdateNoteAppearance: (ids, patch, context) =>
            this.applyNoteAppearanceMany(ids, patch, context) }
        : {})
    });

    this.editor = new PrivateNoteEditor({
      getPage: () => this.page,
      getNote: id => this.getNote(id),
      reloadWorkspace: () => this.reloadWorkspace(),
      onNoteChanged: () => this.onSelectionChange(this.getSelectedNoteIds()),
      onContentChange: () => {
        if (this.canvas?.notePlacement) this.canvas.cancelNotePlacement();
      },
      onClosed: info => this.#onEditorClosed(info),
      onState: () => this.#positionEditorChrome()
    });
  }

  #resetWorkspaceCanvas() {
    persistence.cancelViewport(this);
    this.canvas.visualBoards.deactivate();
    for (const id of [...this.canvas.visualBoards.pendingMoves.keys()]) {
      this.canvas.visualBoards.clearPending(id);
    }
    this.canvas.visualBoards.selectedId = null;
    this.selectedNoteId = null;
    this.canvas.hasCentered = false;
    this.canvas.viewUserInitiated = false;
    this.canvas.view = { x: 0, y: 0,
      k: Math.min(1, nativeZoomLimit(this.canvas.root?.ownerDocument?.defaultView?.devicePixelRatio ?? 1)) };
  }

  setPage(page) {
    const nextPage = page ?? null;
    const changed = this.page?.id !== nextPage?.id;
    if (changed) {
      this.canvas.cancelCameraTravel?.({ commit: true, reason: "workspace" });
    }
    persistence.flushViewport(this);
    // Read first: an incompatible workspace must leave the previous page/workspace pair intact.
    const next = nextPage ? readWorkspaceSnapshot(nextPage) : null;
    if (!nextPage) clearWorkspaceSnapshot(this);
    else if (!adoptWorkspaceSnapshot(this, nextPage, next.workspace, { rev: next.rev })) return;
    if (changed) this.#resetWorkspaceCanvas();
    if (this.selectedNoteId && !this.workspace?.notes?.[this.selectedNoteId]) this.selectedNoteId = null;
  }

  notes() {
    return this.page && this.workspace ? privateStore.noteViews(this.page, this.workspace) : [];
  }

  layout() {
    return this.workspace?.layout ?? { cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null };
  }

  getNote(id) {
    if (!this.page || !this.workspace || !id) return null;
    const note = this.workspace.notes[id];
    return note ? privateStore.noteView(this.page, note) : null;
  }

  #noteLabel(noteId) {
    const note = this.getNote(noteId);
    return note ? noteSearchLabel(note) : "";
  }

  getBacklinks(noteId) {
    if (!this.workspace?.notes?.[noteId]) return [];
    const found = new Map();
    for (const note of Object.values(this.workspace.notes)) {
      if (note.id === noteId) continue;
      if (note.links?.some(link => link.targetId === noteId)) found.set(note.id, this.#noteLabel(note.id));
    }
    const self = this.workspace.notes[noteId];
    for (const link of self.links ?? []) {
      const target = this.workspace.notes[link.targetId];
      if (target) found.set(target.id, this.#noteLabel(target.id));
    }
    return [...found].map(([id, name]) => ({ id, name }));
  }

  renderInto(canvasSlot) {
    if (!this.page) return;
    this.canvas.mount(canvasSlot);
    this.canvas.selection.setPrimaryNote(this.selectedNoteId);
    this.canvas.gmMode = false;
    this.canvas.readOnly = !!privateStore.assignmentProblem(this.page, game.user?.id);
    this.canvas.pinsEnabled = persistence.pinsEnabled();
    this.canvas.update(this.notes(), this.layout(), {
      deferGeometry: true,
      dimMatch: this.dimMatch
    });
    if (this.editor.isEditing) {
      const card = this.canvas.cardEls.get(this.editor.noteId);
      if (card) {
        this.canvas.setEditingNote(this.editor.noteId);
        card.classList.add("jn-editing");
        if (this.editor.root.parentElement !== card) card.appendChild(this.editor.root);
      }
    }
  }

  /** Local canvas-only refresh used during editing; never rebuilds the app or editor DOM. */
  refreshCanvas() {
    if (!this.page || !this.canvas.root.isConnected) return;
    this.canvas.selection.setPrimaryNote(this.selectedNoteId);
    this.canvas.update(this.notes(), this.layout(), { dimMatch: this.dimMatch });
    if (this.editor.isEditing) {
      this.canvas.setEditingNote(this.editor.noteId);
      this.canvas.cardEls.get(this.editor.noteId)?.classList.add("jn-editing");
    }
  }

  /**
   * Re-reads confirmed workspace data after an editor/transport write or a document update.
   * A `pageId` guard keeps a hook for another owner's/page's workspace from refreshing (or
   * clearing) this board. The mounted source editor is never rebuilt.
   */
  reloadWorkspace({ pageId = null } = {}) {
    const currentId = this.page?.id ?? null;
    if (pageId && pageId !== currentId) return false;
    const page = currentId ? privateStore.findById(currentId) : null;
    if (!page) {
      this.handlePageRemoved(currentId);
      return false;
    }
    const next = readWorkspaceSnapshot(page);
    if (!adoptWorkspaceSnapshot(this, page, next.workspace, { rev: next.rev })) return false;
    this.canvas.readOnly = !!privateStore.assignmentProblem(this.page, game.user?.id);
    if (this.selectedNoteId && !this.workspace.notes[this.selectedNoteId]) this.selectedNoteId = null;
    this.refreshCanvas();
    return true;
  }

  /**
   * The active private workspace page was deleted (or is no longer readable). Drop the
   * stale confirmed snapshot and close selection/editing state without writing to the gone
   * page or discarding a locally recovered draft.
   */
  handlePageRemoved(pageId = null) {
    if (pageId && pageId !== this.page?.id) return false;
    this.canvas.cancelCameraTravel?.({ commit: false, reason: "workspace" });
    if (this.editor?.isEditing) {
      // Preserve the local draft; do not attempt a save against the removed page.
      try { this.editor.discard?.({ reason: "pageRemoved" }); } catch { /* best effort */ }
    }
    clearWorkspaceSnapshot(this);
    this.#resetWorkspaceCanvas();
    this.canvas.clearSelection?.();
    this.canvas.setEditingNote?.(null);
    this.onSelectionChange(this.getSelectedNoteIds());
    return true;
  }

  setDimMatch(match) {
    this.dimMatch = match;
    this.canvas.setDimMatch(match);
  }

  focusNote(id) {
    this.selectedNoteId = id;
    this.canvas.focusNote(id);
  }

  getSelectedNoteIds() {
    const ids = this.canvas.getSelectedNoteIds();
    if (ids.length) return ids;
    return this.selectedNoteId && this.workspace?.notes?.[this.selectedNoteId] ? [this.selectedNoteId] : [];
  }

  getSelectedLabelIds() {
    return this.canvas.getSelectedLabelIds();
  }

  async persistWorkspace(mutator, { silent = false, expectedRev = null, notify = true, historyGroup = null } = {}) {
    return persistence.persistWorkspaceRun(this, mutator, { silent, expectedRev, notify, historyGroup });
  }

  /** Viewer preference/context supplied by the app: entries, presets and chosen row. */
  setCreationContext({
    entries = [], presets = [], selection = null, defaultEnabled = false,
    onDefaultChange = null, onSelect = null
  } = {}) {
    this.creationContext = {
      entries, presets, selection, defaultEnabled, onDefaultChange, onSelect
    };
  }

  /** Opens the picker from a toolbar chevron; selecting only changes the future default. */
  openCreationPickerForToolbar(anchor, { onChosen = null } = {}) {
    const context = this.creationContext;
    if (!context) return null;
    this.creationPicker?.close?.();
    const menu = openCreationPicker({
      anchor,
      entries: context.entries,
      presets: context.presets,
      selection: context.selection,
      flatPresets: true,
      showDefaultToggle: true,
      defaultEnabled: context.defaultEnabled === true,
      onDefaultChange: enabled => context.onDefaultChange?.(enabled),
      t,
      onSelect: selection => {
        context.onSelect?.(selection);
        onChosen?.();
      },
      onClose: () => {
        if (this.creationPicker === menu) this.creationPicker = null;
        anchor?.setAttribute?.("aria-expanded", "false");
      }
    });
    this.creationPicker = menu;
    anchor?.setAttribute?.("aria-expanded", "true");
    return menu;
  }

  /** Opens the shared creation picker, anchored to a toolbar button or board point. */
  openCreationMenuAt({ x = 0, y = 0, clientX, clientY, anchor = null } = {}) {
    if (!this.page) return null;
    const boardId = boardForPoint(this.workspace?.layout?.subBoards, { x, y });
    if (!boardId) {
      ui.notifications?.warn(t("JN.Board.ChooseDestination"));
      return null;
    }
    const rect = this.canvas.root.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    const screenX = Number.isFinite(clientX) && clientX > 0
      ? clientX
      : rect.left + this.canvas.view.x + x * this.canvas.view.k;
    const screenY = Number.isFinite(clientY) && clientY > 0
      ? clientY
      : rect.top + this.canvas.view.y + y * this.canvas.view.k;
    if (this.creationContext) {
      const context = this.creationContext;
      if (context.defaultEnabled === true) {
        const resolved = resolveCreationSelection(context.selection, {
          entries: context.entries, presets: context.presets
        });
        if (resolved.ok) {
          const topLeft = creationPlacementForEntry(resolved.entry, { x, y });
          void this.createFromEntry(resolved.entry, {
            x: topLeft.x,
            y: topLeft.y,
            appearance: resolved.appearance ?? null,
            bodyOverride: resolved.preset?.content ?? null,
            strictPlacement: true,
            boardId
          });
          return null;
        }
      }
      this.creationPicker?.close?.();
      const picker = openCreationPicker({
        anchor,
        clientX: screenX,
        clientY: screenY,
        entries: context.entries,
        presets: context.presets,
        selection: context.selection,
        flatPresets: true,
        showDefaultToggle: true,
        defaultEnabled: context.defaultEnabled === true,
        onDefaultChange: (enabled, selection) => context.onDefaultChange?.(enabled, selection),
        t,
        onSelect: selection => {
          context.onSelect?.(selection);
          const resolvedChoice = resolveCreationSelection(selection, {
            entries: context.entries, presets: context.presets
          });
          if (!resolvedChoice.ok) return;
          const topLeft = creationPlacementForEntry(resolvedChoice.entry, { x, y });
          void this.createFromEntry(resolvedChoice.entry, {
            x: topLeft.x,
            y: topLeft.y,
            appearance: resolvedChoice.appearance ?? null,
            bodyOverride: resolvedChoice.preset?.content ?? null,
            strictPlacement: true,
            boardId
          });
        },
        onClose: () => {
          if (this.creationPicker === picker) this.creationPicker = null;
          anchor?.setAttribute?.("aria-expanded", "false");
        }
      });
      this.creationPicker = picker;
      return picker;
    }
    return openCreationMenu({
      anchor,
      clientX: screenX,
      clientY: screenY,
      t,
      onChoose: templateId => { void this.createFromTemplate(templateId, { x, y, strictPlacement: true, boardId }); }
    });
  }

  createFromSelection(selection, position) {
    return notesActions.createFromSelection(this, selection, position);
  }

  createFromEntry(entry, position) {
    return notesActions.createFromEntry(this, entry, position);
  }

  createFromTemplate(templateId, position) {
    return notesActions.createFromTemplate(this, templateId, position);
  }

  /** Quick-switcher creation: typed text is a real first-line heading; empty is Blank. */
  createFromQuery(query, position) {
    return notesActions.createFromQuery(this, query, position);
  }

  /** Compatibility entry point for old create-button calls; always a Blank template. */
  createNoteAt(options) {
    return notesActions.createNoteAt(this, options);
  }

  async beginEditing(noteId, point = null, focus = null, noteOverride = null, slot = null) {
    if (!noteId || !this.page) return { ok: false };
    this.canvas.cancelCameraTravel?.({ commit: true, reason: "editing" });
    if (this.editor.isEditing) {
      if (this.editor.noteId === noteId) {
        if (slot) this.editor.editor?.selectPlaceholder?.(slot);
        else if (point) this.editor.editor?.focusAtPoint(point.clientX, point.clientY);
        else if (focus) this.editor.focusDestination(focus);
        this.onSelectionChange(this.getSelectedNoteIds());
        return { ok: true, type: "alreadyEditing" };
      }
      const closed = await this.editor.close();
      if (this.editor.isEditing) {
        // Close was vetoed (for example a rejected save): keep the previous note mounted.
        return closed ?? { ok: false, type: "error", reason: "closeFailed" };
      }
    }
    const note = noteOverride ?? this.getNote(noteId);
    const card = this.canvas.cardEls.get(noteId);
    if (!note || !card) return { ok: false, reason: "missing" };
    this.selectedNoteId = noteId;
    this.canvas.selection.setPrimaryNote(noteId);
    this.canvas.setEditingNote(noteId);
    card.classList.add("jn-editing");
    const result = await this.editor.open(noteId, { host: card, note, point, focus });
    if (!result?.ok) {
      this.canvas.setEditingNote(null);
      card.classList.remove("jn-editing");
      this.onSelectionChange(this.getSelectedNoteIds());
      return result;
    }
    if (slot && this.editor.editor?.selectPlaceholder?.(slot)) {
      // Placeholder text is selected for replacement.
    }
    this.#positionEditorChrome();
    this.onSelectionChange(this.getSelectedNoteIds());
    return result;
  }

  #positionEditorChrome() {
    const noteId = this.editor.noteId;
    const card = noteId ? this.canvas.cardEls.get(noteId) : null;
    const toolbar = this.editor.editor?.root?.querySelector?.(".jn-editor-toolbar");
    if (!card || !toolbar) return;
    const rootRect = this.canvas.root.getBoundingClientRect?.() ?? { top: 0 };
    const toolbarRect = toolbar.getBoundingClientRect?.() ?? { top: 0 };
    this.editor.editor.root.classList.toggle("jn-toolbar-below",
      toolbarRect.top < (rootRect.top ?? 0) + 8);
  }

  #onEditorClosed({ noteId } = {}) {
    this.canvas.setEditingNote(null);
    this.canvas.cardEls.get(noteId)?.classList.remove("jn-editing");
    try { this.reloadWorkspace(); } catch { /* incompatible reload is handled by the app */ }
    this.onSelectionChange(this.getSelectedNoteIds());
    this.onPanEnd();
  }

  updateNote(id, patch) {
    return notesActions.updateNote(this, id, patch);
  }

  /** @deprecated Kept for callers that still patch pin attachment fields. */
  setNotesAttachment(ids, fields) {
    return notesActions.setNotesAttachment(this, ids, fields);
  }

  /** Layout/skin only; body, revision and links stay untouched. */
  applyAppearance(ids, patch) {
    return appearanceActions.applyAppearance(this, ids, patch);
  }

  /**
   * Runs a canonical note-stamp write inside the private note's local lease so
   * the appearance adapter sees the same coordinator/workspace revision as the
   * existing private appearance path.
   */
  applyStampAppearance(noteId, fields, context) {
    return appearanceActions.applyStampAppearance(this, noteId, fields, context);
  }

  /** Create a free private label; the canvas opens the text editor on double-click. */
  addLabel(options) {
    return layoutActions.addLabel(this, options);
  }

  /** Move, retitle, resize or recolour one private label with the same bounds as shared. */
  updateLabel(id, fields) {
    return layoutActions.updateLabel(this, id, fields);
  }

  /** Prompt for one label's text. An empty result removes the label, like the shared board. */
  editLabel(id) {
    return layoutActions.editLabel(this, id);
  }

  /** Attach (or restyle) the one legacy stamp for a private note. */
  attachStamp(noteId, stamp, color, corner) {
    return layoutActions.attachStamp(this, noteId, stamp, color, corner);
  }

  /** Remove a private layout label; attached legacy stamps clear with their note. */
  removeLabel(id) {
    return layoutActions.removeLabel(this, id);
  }

  applyNoteAppearanceMany(ids, patch, context) {
    return appearanceActions.applyNoteAppearanceMany(this, ids, patch, context);
  }

  /** Canonical note appearance through the private local lease/workspace revision. */
  applyNoteAppearance(noteId, patch, context) {
    return appearanceActions.applyNoteAppearance(this, noteId, patch, context);
  }

  addImageNote(ids) {
    return notesActions.addImageNote(this, ids);
  }

  chooseBackground(ids) {
    return appearanceActions.chooseBackground(this, ids);
  }

  /** Auto clears manual overrides; the stable origin is the rotated main-pin world point. */
  autoSizeNotes(ids) {
    return layoutActions.autoSizeNotes(this, ids);
  }

  /** Checkbox click outside editing: one short private lease and one revisioned body save. */
  toggleTask(noteId, index) {
    return notesActions.toggleTask(this, noteId, index);
  }

  /** Shared history modal with workspace-local adapters; never touches shared history. */
  openHistory(noteId) {
    return historyActions.openHistory(this, noteId);
  }

  moveCard(id, x, y) {
    return layoutActions.moveCard(this, id, x, y);
  }

  moveCards(moves) {
    return layoutActions.moveCards(this, moves);
  }

  /** Resize enters manual sizing; automatic origin is retained for a later Auto toggle. */
  resizeCard(id, width, height) {
    return layoutActions.resizeCard(this, id, width, height);
  }

  deleteNotes(ids) {
    return notesActions.deleteNotes(this, ids);
  }

  deleteSelected() {
    return notesActions.deleteSelected(this);
  }

  undo() {
    return this.replayCanvasHistory("undo");
  }

  redo() {
    return this.replayCanvasHistory("redo");
  }

  canvasHistoryState() {
    return this.page ? privateCanvasHistory(this.page).state() : { canUndo: false, canRedo: false };
  }

  async replayCanvasHistory(direction) {
    const page = this.page;
    await persistence.waitForWrites(this);
    if (!page || this.page?.id !== page.id) return false;
    const result = await replayPrivateCanvas(privateStore, page, direction);
    if (this.page?.id === page.id) {
      this.reloadWorkspace();
      this.editor?.transport?.refreshWorkspaceRevision?.();
      this.onChange();
    }
    return result;
  }

  restoreTrash(key, options) {
    return notesActions.restoreTrash(this, key, options);
  }

  /** Emptying the trash permanently deletes those notes, their graph and private history. */
  emptyTrash() {
    return notesActions.emptyTrash(this);
  }

  openTrash() {
    return notesActions.openTrash(this);
  }

  /** Native graph clipboard import, same-canvas move and Cut cleanup. */
  importClipboardTransfer(transfer, placement = null, offset = { x: 0, y: 0 }, operationId = null,
    sourceHash = "") {
    return notesActions.importClipboardTransfer(this, transfer, placement, offset, operationId,
      sourceHash);
  }

  moveClipboardSelection(options = {}) {
    return notesActions.moveClipboardSelection(this, options);
  }

  removeClipboardSelection(options = {}) {
    return notesActions.removeClipboardSelection(this, options);
  }

  /** Flush the pending local camera for the active private workspace page. */
  flushCamera() {
    return persistence.flushViewport(this);
  }

  async destroy() {
    // Keep the final editor save first, then flush the local camera while the canvas is still
    // mounted. Local camera memory never writes the workspace or touches editor revisions.
    this.canvas.cancelCameraTravel?.({ commit: true, reason: "close" });
    try {
      await this.editor.destroy();
    } catch (error) {
      console.error("Journalinator: private editor teardown failed", error);
    }
    try {
      await persistence.flushViewport(this);
    } catch (error) {
      console.error("Journalinator: private camera flush failed", error);
    }
    try { this.historyDialog?.close?.(); } catch { /* best effort */ }
    this.historyDialog = null;
    this.canvas.disconnectGeometry?.();
    this.canvas.root.remove();
    this.editor.root.remove();
  }

  async deletePins(refs) {
    return pinActions.deletePins(this, refs);
  }

  async boardPinAction(action) {
    return pinActions.boardPinAction(this, action);
  }

  async addCardAnchor(noteId, anchor) {
    return linkActions.addCardAnchor(this, noteId, anchor);
  }

  async moveCardAnchor(noteId, anchorId, x, y) {
    return linkActions.moveCardAnchor(this, noteId, anchorId, x, y);
  }

  async removeCardAnchor(noteId, anchorId) {
    return linkActions.removeCardAnchor(this, noteId, anchorId);
  }



  async createLink(sourceId, targetId, ports) {
    return linkActions.createLink(this, sourceId, targetId, ports);
  }

  async updateLink(noteId, linkId, fields) {
    return linkActions.updateLink(this, noteId, linkId, fields);
  }

  async deleteLink(noteId, linkId) {
    return linkActions.deleteLink(this, noteId, linkId);
  }
}
