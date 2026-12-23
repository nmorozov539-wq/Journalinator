import { notesStore } from "../store/notes-store.mjs";
import { requestWrite, requestWriteApplied, requestEditReply } from "../socket.mjs";
import JournalCanvas from "./canvas.mjs";
import NoteEditor from "./editor.mjs";
import PrivateWorkspace from "./private-workspace.mjs";
import { privateStore } from "../store/private-store.mjs";
import { isIncompatibleStatus } from "./notices.mjs";
import { defaultControlTarget } from "./scene-control.mjs";
import { BOARD_BACKGROUND_IDS, applyTheme, getTheme, listThemes } from "../styles/themes.mjs";
import { applyVisualStyle } from "./visual-style.mjs";
import { t } from "../i18n.mjs";
import { getLinkPen, setLinkPen } from "../pen-store.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { configuredLayoutIdentity, deskBindingDeclared, deskBindingIdentity } from "../store/desk-binding.mjs";
import { directModeWritable } from "../store/direct-permissions.mjs";
import { isDirectWriteMode } from "../store/write-mode.mjs";
import { createPickerImageDialog } from "./image-dialog.mjs";
import { pickTokenArt } from "../token-picker.mjs";
import { CameraMemory, measureCameraViewport } from "./camera-memory.mjs";
import { appearanceFacade } from "./journal-app/access.mjs";
import {
  createAppearanceBridge, pickAppearanceImage
} from "./journal-app/appearance-bridge.mjs";
import { currentDeskBackground, currentDeskInterface } from "./journal-app/desk-appearance.mjs";
import { createCreationController } from "./journal-app/creation.mjs";
import { createEditorHost } from "./journal-app/editor-host.mjs";
import { createSearchController } from "./journal-app/search.mjs";
import { createLaserController } from "./journal-app/laser.mjs";
import { createShellController, renderShellHTML } from "./journal-app/shell.mjs";
import { createTopbarController } from "./journal-app/topbar.mjs";
import { createTransferController } from "./journal-app/transfers.mjs";
import { createUndoController } from "./journal-app/undo.mjs";
import { createClipboardController } from "./journal-app/clipboard.mjs";
import { createActions } from "./journal-app/actions.mjs";
import { isNoteContentChange } from "../note-content-change.mjs";
import { isSharedLayoutMetadataChange } from "../layout-metadata-change.mjs";
import { classifySharedLayoutPositionChange } from "../layout-position-change.mjs";

// Public creation helpers live in the creation module; keep the stable journal-app exports.
export {
  quickCreateModel, creationEditPlan, createSharedNoteFromQuery,
  registerCreationEntry, unregisterCreationEntry, listCreationEntries
} from "./journal-app/creation.mjs";

// Public appearance/undo helpers live in their cohesive modules behind the stable import path.
export {
  persistNoteAppearancePreset, pickAppearanceImage, themeApplicationChanged
} from "./journal-app/appearance-bridge.mjs";
export {
  activeClipboardEntries, clipboardEntryForNote, clipboardPasteMessage, collectCopyableNotes,
  isTextEntryTarget, trashRowModel
} from "./journal-app/undo.mjs";

const { ApplicationV2 } = foundry.applications.api;

/**
 * True while `_onClose` is restoring the token control. SceneControls fires a deactivating
 * onChange for the journalinator control during that restore; init.mjs consults this guard so a
 * close can never bounce back into opening the app again.
 */
let sceneControlRestoreDepth = 0;

export function isRestoringSceneControl() {
  return sceneControlRestoreDepth > 0;
}

/** Release the guard after the asynchronous SceneControls activation settles. */
function restoreControlMode() {
  const controls = globalThis.ui?.controls;
  if (!controls || typeof controls.activate !== "function") return;
  // Closing always returns to tokens/select. Foundry v14 stores the current control as a record,
  // not a string, so there is no reliable "user picked something else" comparison to make here.
  const target = defaultControlTarget(controls.controls);
  if (!target) return;
  sceneControlRestoreDepth += 1;
  let result;
  try {
    result = controls.activate(target);
  } catch (err) {
    sceneControlRestoreDepth = Math.max(0, sceneControlRestoreDepth - 1);
    console.error("Journalinator: could not restore the token control", err);
    return;
  }
  Promise.resolve(result)
    .catch(err => console.error("Journalinator: could not restore the token control", err))
    .finally(() => { sceneControlRestoreDepth = Math.max(0, sceneControlRestoreDepth - 1); });
}

/**
 * Fullscreen app: a top bar (title, quick switcher, + New Note, + Label, Trash and filters),
 * the note canvas taking the center, and an editor panel on the
 * right. Raw DOM render — no Handlebars — since ApplicationV2 supports that directly by
 * implementing _renderHTML/_replaceHTML ourselves.
 *
 * Both the canvas (JournalCanvas) and the editor (NoteEditor) are created once and kept alive
 * across this app's re-renders — a document-sync hook firing elsewhere never resets the
 * canvas's pan/zoom or blows away an in-progress block edit (beyond the content-preserving
 * rebuild NoteEditor already does for that case).
 *
 * The app remains the ApplicationV2 façade and composition root. The extracted appearance
 * bridge, editor host, transfer surfaces and undo/clipboard controller cooperate through the
 * documented underscore-prefixed seams below; those seams are internal, not public API.
 */
export default class JournalApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "journalinator-app",
    classes: ["journalinator"],
    window: {
      title: "Journalinator",
      resizable: true
    },
    position: { width: 1200, height: 750 }
  };

  // Viewer preferences and transient UI state shared with the extracted shell/topbar/search/
  // creation controllers. Underscore-prefixed properties are internal seams, not public API:
  // they stay on the app instance so controllers can cooperate without exposing class privates.
  #view = "shared";
  _selectedNoteId = null;
  _query = "";
  _filterAuthors = new Set();
  _layoutFilter = null;
  _findStates = {
    shared: { query: "", authors: new Set(), layout: null },
    private: { query: "", authors: new Set(), layout: null }
  };
  _switcherOpen = false;
  _switcherHighlight = 0;
  #hookIds = [];
  #focusedCanvasRenders = new WeakSet();
  #pendingCanvasMounts = new WeakMap();
  #pinsNormalized = false;
  // Viewer preferences: chosen creation entry/preset and selection shell. These
  // survive app re-renders and shared/private switches for this app session.
  _creationSelection = Object.freeze({ type: "entry", id: "blank", label: "Blank" });
  _creationDefaultEnabled = false;
  _selectionMode = "all";
  _excludeMainPins = false;
  _selectBoardsOnly = false;
  _viewMenuOpen = false;
  #renderScheduled = false;
  #boardFrame = null;
  #boardDirtyCardIds = null;
  #shellRenderPending = false;
  #renderedPrivatePendingId = null;
  #sharedCompatible = null;
  #closing = false;
  #sharedCamera = null;
  #tokenPickCancel = null;
  /** Internal seam: true while _replaceHTML swaps the shell, so search blur ignores teardown. */
  _replacingHTML = false;

  #editor = new NoteEditor({
    directShared: true,
    onClose: ({ noteId }) => this._editorHost.onEditorClosed(noteId),
    onRequestEdit: id => this._beginEditing(id),
    onNoteChanged: () => this._syncSelectionControls(),
    onContentChange: () => {
      if (this.#canvas?.notePlacement) this.#canvas.cancelNotePlacement();
    },
    imageDialog: createPickerImageDialog({ pick: pickAppearanceImage })
  });
  #canvas = new JournalCanvas({
    onPanEnd: () => this._resumeDeferredShellRender(),
    loadCamera: () => this.#loadSharedCamera(),
    onViewChange: view => this.#queueSharedCamera(view),
    onVisualBoard: action => requestWrite({ type: "visualBoard", ...action }),
    onBoardToolChange: active => this._topbar?.syncBoardTool(active),
    onSelectNote: id => {
      this._selectedNoteId = id;
      this._syncSelectionControls();
    },
    onToggleTask: (id, index) => this._editorHost.toggleTask(id, index),
    onEditNote: (id, point, options) => this._beginEditing(id, point, null, null, options?.slot ?? null),
    onCreateNoteAt: (x, y, options) => this._creation.openMenuAt(x, y, options),
    onPlaceNoteAt: (x, y, options) => this._creation.createToolbarNoteAt(x, y, options),
    onNotePlacementChange: active => {
      const button = this.element?.querySelector(".journalinator-new");
      button?.classList.toggle("on", active);
      button?.setAttribute("aria-pressed", String(active));
      this._topbar?.syncRailState?.();
    },
    onPinToolChange: active => {
      const button = this.element?.querySelector(".journalinator-add-pin");
      button?.classList.toggle("on", active);
      button?.setAttribute("aria-pressed", String(active));
      this._topbar?.syncRailState?.();
    },
    onLinkToolChange: () => this._topbar?.syncRailState?.(),
    onSecondaryBackOut: () => {
      if (!this._laser?.isArmed?.()) return false;
      this._laser.deactivate();
      return true;
    },
    onSelectionModeChange: mode => this._topbar.onCanvasSelectionModeChange(mode),
    onDeletePins: plan => this._undo.promptDeletePins(plan, this.#canvas),
    onDeletePinsBatch: refs => requestWrite({ type: "deletePins", refs }),
    onMoveCard: (noteId, x, y) => requestWrite({ type: "moveCard", noteId, x, y }),
    onSetCardLayers: async entries => (await requestEditReply({type:'setCardLayers',entries}))?.type === 'cardLayersApplied',
    onMoveCards: moves => requestWrite({ type: "moveCards", moves }),
    onLayoutMotion: motions => requestWriteApplied({ type: "layoutMotion", motions }),
    onResizeCard: (noteId, width, height) => this._editorHost.resizeCard(noteId, width, height),
    onAutoSize: ids => this._editorHost.autoSizeNotes(ids),
    onAddLabelAt: (x, y) => requestWrite({ type: "addLabel", text: t("JN.Label.Default"), x, y }),
    onRemoveLabel: labelId => requestWrite({ type: "removeLabel", labelId }),
    onAttachStamp: (noteId, stamp, color, corner) =>
      requestWrite({ type: "addLabel", noteId, stamp, color, corner }),
    onStampCorner: (labelId, corner) => requestWrite({ type: "updateLabel", labelId, corner }),
    onStampColor: (labelId, color) => requestWrite({ type: "updateLabel", labelId, color }),
    onMoveLabel: (labelId, x, y) => requestWrite({ type: "updateLabel", labelId, x, y }),
    onEditLabel: async labelId => {
      const layout = notesStore.getLayout();
      const current = layout?.labels?.[labelId]?.text ?? "";
      const text = await this._undo.promptText(t("JN.Prompt.EditLabel"), current);
      if (text === null) return;
      if (text.trim() === "") requestWrite({ type: "removeLabel", labelId });
      else requestWrite({ type: "updateLabel", labelId, text });
    },
    onCreateLink: async (sourceId, targetId, ports) => {
      let appearance;
      let pinAppearance;
      try {
        appearance = await this._appearance.linkCreationAppearance();
        pinAppearance = this._creation.appearance("pin");
      } catch {
        ui.notifications?.warn(t("JN.Appearance.SaveFailed"));
        return;
      }
      await requestWrite({ type: "createLink", sourceId, targetId, ...ports,
        ...(appearance ? { appearance } : {}),
        ...(pinAppearance ? { pinAppearance } : {}) });
      if (game.users.activeGM?.id === game.user.id && this.#view === "shared"
          && this.#canvas.root.isConnected) {
        this.#canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
      }
    },
    onUpdateLink: (noteId, linkId, fields) => requestWrite({ type: "updateLink", noteId, linkId, fields }),
    onDeleteLink: (noteId, linkId) => requestWrite({ type: "deleteLink", noteId, linkId }),
    onAddCardAnchor: (noteId, anchor) => {
      if (!anchor || anchor.kind !== "minor"
          || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return undefined;
      let appearance;
      try { appearance = this._creation.appearance("pin"); }
      catch { ui.notifications?.warn(t("JN.Appearance.SaveFailed")); return undefined; }
      return requestWrite({ type: "addCardAnchor", noteId, kind: "minor", x: anchor.x, y: anchor.y,
        ...(appearance ? { appearance } : {}) });
    },
    onMoveCardAnchor: (noteId, anchorId, x, y) =>
      requestWrite({ type: "moveCardAnchor", noteId, anchorId, x, y }),
    onRemoveCardAnchor: (noteId, anchorId) => requestWrite({ type: "removeCardAnchor", noteId, anchorId }),
    onBoardPinAction: async action => {
      let category = null;
      if (action?.type === "add") category = "pin";
      if (action?.type === "connect" || action?.type === "path") category = "link";
      if (!category) return requestWrite({ type: "boardPinAction", action });
      let appearance;
      let pinAppearance;
      try {
        appearance = category === "link"
          ? await this._appearance.linkCreationAppearance() : this._creation.appearance(category);
        if (action?.type === "path") pinAppearance = this._creation.appearance("pin");
      } catch { ui.notifications?.warn(t("JN.Appearance.SaveFailed")); return undefined; }
      return requestWrite({ type: "boardPinAction", action: {
        ...action,
        ...(appearance ? { appearance } : {}),
        ...(pinAppearance ? { pinAppearance } : {})
      } });
    },
    getLinkPen: () => getLinkPen(),
    onLinkPenChange: pen => setLinkPen(pen),
    // Route A keeps the original link and appends a main-pin waypoint; Route B is an atomic
    // split whose undo id becomes usable only after the GM's writeApplied acknowledgement.
    onRouteNoteOnLink: (sourceId, linkId, noteId, mode, index, undoId) =>
      requestWrite({ type: "routeNoteOnLink", sourceId, linkId, noteId, mode, index, undoId }),
    onDetachRouteNote: (sourceId, linkId, noteId, undoId) =>
      requestWrite({ type: "detachRouteNote", sourceId, linkId, noteId, undoId }),
    onClearThreadPins: (noteId, linkId) =>
      requestWrite({ type: "clearThreadPins", noteId, linkId }),
    // Read-mode selection surface. Every mutation goes through a short lease, so a lock that
    // arrives after selection still rejects the whole action.
    onSetLayout: (ids, layout) => this._appearance.applyAppearance(ids, { layout }),
    onSetAppearance: (ids, patch) => this._appearance.applyAppearance(ids, patch),
    onAddImage: ids => {
      const task = this._editorHost.addImageNote(ids);
      Promise.resolve(task).then(ok => {
        if (ok && this.#canvas?.notePlacement) this.#canvas.cancelNotePlacement();
      }).catch(() => {});
      return task;
    },
    onChooseBackground: ids => this._appearance.chooseBackground(ids),
    onAutoSize: ids => this._editorHost.autoSizeNotes(ids),
    onHistory: id => this._undo.openHistory(id),
    onSendNote: (id, trigger) =>
      this._transfers.openSendPanel(this.element, trigger, id, "shared"),
    onCopyNotes: ids => this._undo.copyNotes(ids),
    onDeleteNotes: ids => this._undo.deleteNotes(ids),
    resolveNoteAppearance: noteId => this._appearance.resolveNoteAppearance(noteId),
    onUpdateNoteAppearance: (ids, patch, context) =>
      this._appearance.updateNoteAppearance(ids, patch, context)
  });

  #private = new PrivateWorkspace({
    onPanEnd: () => this._resumeDeferredShellRender(),
    onBoardToolChange: active => this._topbar?.syncBoardTool(active),
    onChange: () => {
      if (this.#closing) return;
      // Autosave/appearance writes update only the retained private canvas while the shared
      // editor is open; a full app render would move the focused textarea.
      if (this.#view === "private" && (this.#private?.editor?.isEditing || this.#private?.canvas.visualBoards.isInteracting)) {
        this.#private.refreshCanvas();
        this._syncSelectionControls();
        return;
      }
      this.render();
    },
    onSelectionChange: () => this._syncSelectionControls(),
    onSend: (noteId, trigger) => this._transfers.openSendPanel(this.element, trigger, noteId, "private"),
    onStamp: (noteId, trigger) => this.#private.canvas.openStampPicker(noteId, trigger),
    onPlaceNoteAt: (x, y, options) => this._creation.createToolbarPrivateNoteAt(x, y, options),
    onNotePlacementChange: active => {
      const button = this.element?.querySelector(".journalinator-private-new");
      button?.classList.toggle("on", active);
      button?.setAttribute("aria-pressed", String(active));
      this._topbar?.syncRailState?.();
    },
    onPinToolChange: active => {
      const button = this.element?.querySelector(".journalinator-private-add-pin");
      button?.classList.toggle("on", active);
      button?.setAttribute("aria-pressed", String(active));
      this._topbar?.syncRailState?.();
    },
    onLinkToolChange: () => this._topbar?.syncRailState?.(),
    onSecondaryBackOut: () => {
      if (!this._laser?.isArmed?.()) return false;
      this._laser.deactivate();
      return true;
    },
    onSelectionModeChange: mode => this._topbar.onCanvasSelectionModeChange(mode),
    onDeletePins: plan => this._undo.promptDeletePins(plan, this.#private.canvas),
    onStampAppearance: (noteId, fields, context) =>
      this._appearance.applyStampCanonical(noteId, fields, { ...context, private: true }),
    resolveNoteAppearance: noteId => this._appearance.resolveNoteAppearance(noteId),
    resolveNoteCreationAppearance: () => this._creation.noteCreationAppearance(),
    resolveCreationAppearance: category => category === "link"
      ? this._appearance.linkCreationAppearance() : this._creation.appearance(category),
    onUpdateNoteAppearance: (noteId, patch, context) =>
      this._appearance.applyNoteCanonical(noteId, patch, { ...context, private: true }),
    pickTokenArt: () => this._pickTokenArt()
  });

  _editorHost = createEditorHost(this);
  _appearance = createAppearanceBridge(this);
  _transfers = createTransferController(this);
  _undo = createUndoController(this);
  _clipboard = createClipboardController(this);
  _actions = createActions(this);

  // Stage 5a adds effective-renderer freezing and stored-appearance preset saving to the
  // existing right-edge columns. The canvas owns construction; this seam keeps canvas.mjs
  // free of the new callback plumbing.
  #noteControlsWired = this._appearance.wireNoteControls();

  /**
   * Internal controllers for the extracted shell/topbar/search/creation modules. They are
   * initialized once per app instance and only read/write documented underscore-prefixed
   * state or call the seams below; no public API, option or event changes.
   */
  _creation = createCreationController(this);
  _search = createSearchController(this);
  _topbar = createTopbarController(this);
  _laser = createLaserController(this);
  _shell = createShellController(this);

  /** Internal seam: the shared board canvas. */
  _sharedCanvas() {
    return this.#canvas;
  }

  /** Internal seam: the private workspace coordinator. */
  _privateWorkspace() {
    return this.#private;
  }

  /** Open a chat reference without changing stored geometry or entering the note editor. */
  async revealSharedNote(noteId) {
    const note = notesStore.getNote(noteId);
    if (!note || note.system.deleted != null) {
      ui.notifications?.warn(t("JN.Chat.Unavailable"));
      return false;
    }
    if (this.#view === "private" && this.#private.editor.isEditing) {
      await this.#private.editor.close();
      if (this.#private.editor.isEditing) return false;
    }
    if (this.#editor.isEditing()) {
      await this.#editor.suspend();
      if (this.#editor.isEditing()) return false;
    }
    this._setView("shared");
    this._query = "";
    this._switcherOpen = false;
    this._filterAuthors.clear();
    this._layoutFilter = null;
    this._resetAppearancePanel();
    await this.render({ force: true });
    this.bringToFront?.();
    // Rendering completes after the card and inspector viewport have been mounted/measured.
    if (!this.#canvas.cardEls.has(noteId)) return false;
    this.#canvas.selection.setSelection([noteId], noteId);
    this.#canvas.fitNotes([noteId]);
    return true;
  }

  /** Internal seam: the active board view. */
  _currentView() {
    return this.#view;
  }

  #sharedCameraMemory() {
    const worldId = globalThis.game?.world?.id ?? "";
    const userId = globalThis.game?.user?.id ?? "";
    let workspaceId = "none";
    try {
      workspaceId = deskBindingIdentity(getContainerIds()) || "none";
    } catch {
      workspaceId = "none";
    }
    const existing = this.#sharedCamera;
    if (existing?.workspace?.worldId === worldId
        && existing.workspace.userId === userId
        && existing.workspace.scope === "shared"
        && existing.workspace.workspaceId === workspaceId) {
      return existing;
    }
    existing?.flush?.();
    this.#sharedCamera = new CameraMemory({
      scope: "shared", workspaceId, worldId, userId
    });
    return this.#sharedCamera;
  }

  #loadSharedCamera() {
    return this.#sharedCameraMemory().load();
  }

  #queueSharedCamera(view) {
    if (this.#closing || !view) return false;
    const canvas = this.#canvas;
    if (!canvas?.root?.isConnected || canvas.hasCentered !== true) return false;
    const size = measureCameraViewport(canvas.root);
    if (!size) return false;
    return this.#sharedCameraMemory().queue(view, size);
  }

  #flushSharedCamera() {
    return this.#sharedCamera?.flush?.() ?? null;
  }

  /** Internal seam: switch the active board view (the shell controller owns the transition). */
  _setView(view) {
    if (view !== this.#view) {
      this._creation.cancelCreationEdit();
      this.#canvas.visualBoards?.cancelNaming?.();
      this.#private?.canvas?.visualBoards?.cancelNaming?.();
      if (this.#view === "shared") {
        this.#canvas.cancelCameraTravel?.({ commit: true, reason: "workspace" });
        this.#flushSharedCamera();
      } else {
        this.#private?.canvas?.cancelCameraTravel?.({ commit: true, reason: "workspace" });
        this.#private?.flushCamera?.();
      }
    }
    this.#view = view;
  }

  /** Internal seam: save the active Find query/filter state for its canvas. */
  _saveFindState(view = this.#view) {
    const key = view === "private" ? "private" : "shared";
    const state = this._findStates?.[key];
    if (!state) return;
    state.query = String(this._query ?? "");
    state.authors = new Set(this._filterAuthors ?? []);
    state.layout = this._layoutFilter ?? null;
  }

  /** Internal seam: restore one canvas's in-session Find state without durable persistence. */
  _applyFindState(view = this.#view) {
    const key = view === "private" ? "private" : "shared";
    const state = this._findStates?.[key];
    if (!state) return;
    this._query = state.query;
    // Retired layout/author filter fields stay stored for compatibility but are never restored
    // into the active predicate, so old filter state cannot hide or dim notes.
    this._filterAuthors = new Set();
    this._layoutFilter = null;
    this._switcherOpen = false;
    this._switcherHighlight = 0;
  }

  /** Internal seam: the shared editor host. */
  _sharedEditor() {
    return this.#editor;
  }

  /** Internal seam: the private editor host. */
  _privateEditor() {
    return this.#private.editor;
  }

  /** Internal seam: close the appearance panel as part of a view switch. */
  _resetAppearancePanel() {
    this._appearance.resetPanel();
  }

  /** Internal seam: shared writability helper owned by the editor host. */
  _sharedWritable() {
    return this._editorHost.sharedWritable();
  }

  /** Internal seam: incompatible-schema notice owned by the editor host. */
  _warnIncompatible() {
    return this._editorHost.warnIncompatible();
  }

  /** Internal seam: shared-note lock warning owned by the editor host. */
  _warnLocked() {
    return this._editorHost.warnLocked();
  }

  /** Internal seam: note lookup for shared commands. */
  _noteFor(noteId) {
    return this._editorHost.noteFor(noteId);
  }

  /** Internal seam: board-aware note lookup for appearance commands. */
  _noteRecord(noteId) {
    return this._editorHost.noteRecord(noteId);
  }

  /** Internal seam: shared-note lock check. */
  _noteLocked(noteId) {
    return this._editorHost.noteLocked(noteId);
  }

  /** Internal seam: active-board selection lock check. */
  _selectionNoteLocked(noteId) {
    return this._editorHost.selectionNoteLocked(noteId);
  }

  /** Internal seam: one revisioned short-lease write. */
  _withShortLease(noteId, action) {
    return this._editorHost.withShortLease(noteId, action);
  }

  /** Internal seam: open the shared in-place editor. */
  _beginEditing(noteId, point = null, noteOverride = null, focus = null, slot = null, canOpen = null) {
    this.#canvas.cancelCameraTravel?.({ commit: true, reason: "editing" });
    return this._editorHost.beginEditing(noteId, point, noteOverride, focus, slot, canOpen);
  }

  /** Internal seam: open the shared trash dialog. */
  _openTrash() {
    return this._undo.openTrash();
  }

  /** Internal seam: refresh selection-dependent top-bar controls. */
  _syncSelectionControls() {
    return this._transfers.syncSelectionControls();
  }

  /** Internal seam: resume a shell render deferred during editing or panning. */
  _resumeDeferredShellRender() {
    if (this.#shellRenderPending) this.#scheduleShellRender();
  }

  /** Internal seam: refresh the visible board without rebuilding the app shell. */
  _refreshBoard() {
    this.#refreshBoard();
  }

  /** T9 owns the history modal; expose one wiring point without building it here. */
  setHistoryHandler(handler) {
    this._undo.setHistoryHandler(handler);
  }

  /** Coalesce document/user/appearance invalidations into at most one app-shell render. */
  #scheduleShellRender() {
    if (this.#closing) return;
    const shouldDefer = () => {
      const isPrivate = this.#view === "private";
      const canvas = isPrivate ? this.#private?.canvas : this.#canvas;
      const editing = isPrivate ? this.#private?.editor?.isEditing : this.#editor?.isEditing?.();
      if (!editing && !canvas?.visualBoards.isInteracting && !canvas?.input.isPanning()) return false;
      this.#shellRenderPending = true;
      this.#refreshBoard();
      return true;
    };
    if (this.#renderScheduled || shouldDefer()) return;
    this.#renderScheduled = true;
    const run = () => {
      this.#renderScheduled = false;
      if (this.#closing || !this.rendered || shouldDefer()) return;
      this.#shellRenderPending = false;
      this.render();
    };
    if (typeof queueMicrotask === "function") queueMicrotask(run);
    else globalThis.setTimeout?.(run, 0);
  }

  /** Refresh one card (preview/lease) or fall back to the whole visible board. */
  #refreshNoteState(noteId) {
    if (this.#view === "private") {
      // Shared lease/preview events are broadcast for every note. Only a note that actually
      // belongs to the visible private workspace may touch it; a same-shaped shared id must not
      // rebuild an unrelated private board.
      if (noteId) {
        const page = this.#private.page;
        if (!page) return;
        let belongs = false;
        try {
          belongs = Object.hasOwn(privateStore.read(page).notes ?? {}, noteId);
        } catch {
          return;
        }
        if (!belongs) return;
      }
      const refreshed = noteId ? this.#private.canvas.refreshNote?.(noteId) : false;
      if (!refreshed) {
        this.#private.refreshCanvas();
        this._appearance.refreshBackground();
      }
      this._syncSelectionControls();
      return;
    }
    if (!this.#canvas?.root?.isConnected) return;
    const refreshed = noteId ? this.#canvas.refreshNote?.(noteId) : false;
    if (!refreshed) this.#refreshBoard();
    else this._syncSelectionControls();
  }

  /** Refresh the live canvas and dependent controls without rebuilding the app shell. */
  #refreshBoard(dirtyCardIds = null) {
    if (this.#boardFrame !== null) window.cancelAnimationFrame(this.#boardFrame);
    this.#boardFrame = null;
    this.#boardDirtyCardIds = null;
    if (this.#closing) return;
    if (this.#view === "private") {
      this.#private.refreshCanvas();
      this._appearance.refreshBackground();
      this._syncSelectionControls();
      return;
    }
    if (!this.#canvas?.root?.isConnected) return;
    const notes = notesStore.getAllNotes();
    const hint = dirtyCardIds instanceof Set && dirtyCardIds.size ? dirtyCardIds : null;
    // A confirmed position-only hint stays narrow; any fallback recomputes the full board.
    const targeted = hint
      ? this.#canvas.update(notes, notesStore.getLayout(), { dirtyCardIds: hint }) === true
      : (this.#canvas.update(notes, notesStore.getLayout()), false);
    this._search.updateFilterIndicator();
    if (this._switcherOpen) this._search.renderSwitcher(this.element, notes);
    if (!targeted) this._appearance.refreshBackground();
    this._syncSelectionControls();
  }

  /** Coalesce board invalidations per frame; position-only card ids union, mixed updates fall back. */
  #scheduleBoardRefresh(positionIds = null) {
    const ids = Array.isArray(positionIds) && positionIds.length ? positionIds : null;
    if (this.#boardFrame !== null) {
      if (ids && this.#boardDirtyCardIds instanceof Set) {
        for (const id of ids) this.#boardDirtyCardIds.add(id);
      } else if (!ids) {
        this.#boardDirtyCardIds = null;
      }
      return;
    }
    this.#boardDirtyCardIds = ids ? new Set(ids) : null;
    this.#boardFrame = window.requestAnimationFrame(() => {
      this.#boardFrame = null;
      const hint = this.#boardDirtyCardIds;
      this.#boardDirtyCardIds = null;
      if (this.rendered && this.#view === "shared") {
        if (hint instanceof Set && hint.size) this.#refreshBoard(hint);
        else this.#refreshBoard();
      }
    });
  }

  /** Shared/private/history scope of a document, or null when it is another module's. */
  #documentScope(document) {
    const entryId = document?.parent?.id ?? document?.entry?.id ?? null;
    const ids = getContainerIds();
    if (document?.flags?.["fvtt-journalinator"]?.private) return "private";
    if (!entryId || !ids) return null;
    if (deskBindingDeclared(ids)) {
      const identity = configuredLayoutIdentity({ ids });
      if (!identity.ok) return null;
      if (entryId === ids.shared) {
        if (document?.id === identity.layoutId) return null; // reject a same-id shadow in notes
        return "shared";
      }
      if (entryId === identity.layoutParentId && document?.id === identity.layoutId) {
        return "shared";
      }
      if (entryId === ids.history) return "history";
      if (entryId === ids.private) return "private";
      return null;
    }
    if (entryId === ids.shared) return "shared";
    if (entryId === ids.history) return "history";
    if (entryId === ids.private) return "private";
    return null;
  }

  /** True only for outbox pages bound in the trusted GM-owned private parent registry. */
  #isOutboxPage(document) {
    const entryId = document?.parent?.id ?? document?.entry?.id ?? null;
    const ids = getContainerIds();
    if (!entryId || !ids?.private || entryId !== ids.private) return false;
    const registry = privateStore.provisioningRegistry?.() ?? {};
    return Object.values(registry).some(entry => entry?.outboxPageId === document?.id);
  }

  #handlePageChange(document, kind, changes = null) {
    if (this.#isOutboxPage(document)) {
      // Badge/list refresh stays in place so an open editor is not rebuilt by unrelated offers.
      if (this.#view === "private") this._transfers.refreshInbox?.();
      return;
    }
    if (isSharedLayoutMetadataChange(document, changes, kind)) return;
    const scope = this.#documentScope(document);
    if (!scope) return;
    if (this.#view === "private") {
      if (scope !== "private") return;
      const currentId = this.#private.page?.id ?? null;
      const nextActiveId = privateStore.findActive(game.user.id)?.id ?? null;
      const nextPendingId = privateStore.findPending(game.user.id)?.id ?? null;
      // Active replacement and pending offers change the shell even when they happen on a
      // different page than the one currently mounted. A player keeps their current desk
      // until acceptance, so the offer is rendered beside it instead of replacing it.
      if (nextActiveId !== currentId) {
        if (kind === "delete" && document?.id === currentId) {
          this.#private.handlePageRemoved(currentId);
        }
        this.#scheduleShellRender();
        return;
      }
      if (nextPendingId !== this.#renderedPrivatePendingId) {
        this.#scheduleShellRender();
        return;
      }
      // Only this board's confirmed page may refresh it. Another owner's/page's update is
      // unrelated and must never rebuild the active canvas (or drop its editor state).
      if (!document?.id || document.id !== currentId) return;
      if (kind === "delete") {
        this.#private.handlePageRemoved(document.id);
        this.#scheduleShellRender();
        return;
      }
      if (kind === "update") {
        try {
          this.#private.reloadWorkspace({ pageId: document.id });
        } catch (error) {
          if (error?.name !== "JN.Private.IncompatibleFormat") {
            console.error("Journalinator: private workspace reload failed", error);
          }
          this.#scheduleShellRender();
          return;
        }
        this._appearance.refreshBackground();
        this._syncSelectionControls();
        return;
      }
      this.#scheduleShellRender();
      return;
    }
    if (scope !== "shared") return;
    // A page edit can flip the whole journal between current and incompatible. The canvas
    // refresh alone cannot add/remove the read-only notice and disabled shell controls, so a
    // real compatibility transition rebuilds the shell once. Ordinary updates stay lightweight.
    const compatible = notesStore.getSchemaStatus().current;
    const wasCompatible = this.#sharedCompatible;
    this.#sharedCompatible = compatible;
    if (wasCompatible !== null && wasCompatible !== compatible) {
      if (this.#boardFrame !== null) this.#boardDirtyCardIds = null;
      this.#scheduleShellRender();
      return;
    }
    if (kind === "update" && document?.type === "fvtt-journalinator.note"
        && isNoteContentChange(document, changes) && this.#canvas?.root?.isConnected
        && this.#canvas.refreshNote?.(document.id)) {
      this._search.updateFilterIndicator();
      return;
    }
    const positionIds = kind === "update"
      ? classifySharedLayoutPositionChange(document, changes, kind)?.cardIds ?? null
      : null;
    this.#scheduleBoardRefresh(positionIds);
  }

  /** One idempotent pin cleanup per app session, once an active GM can service the write. */
  #normalizePinsOnce() {
    if (this.#pinsNormalized || !game.users?.activeGM) return;
    if (!notesStore.getSchemaStatus().current) return;
    this.#pinsNormalized = true;
    requestWrite({ type: "normalizePins" });
  }

  _onFirstRender() {
    this.#sharedCompatible = notesStore.getSchemaStatus().current;
    this.#editor.activate();
    this.#normalizePinsOnce();
    this._appearance.bindLinkPenDefault();
    const rerender = () => this.#scheduleShellRender();
    for (const hook of ["createUser", "updateUser", "deleteUser", "userConnected"]) {
      this.#hookIds.push([hook, Hooks.on(hook, rerender)]);
    }
    this.#hookIds.push(["createJournalEntryPage", Hooks.on("createJournalEntryPage",
      page => this.#handlePageChange(page, "create"))]);
    this.#hookIds.push(["updateJournalEntryPage", Hooks.on("updateJournalEntryPage",
      (page, changes) => this.#handlePageChange(page, "update", changes))]);
    this.#hookIds.push(["deleteJournalEntryPage", Hooks.on("deleteJournalEntryPage",
      page => this.#handlePageChange(page, "delete"))]);
    this.#hookIds.push(["updateJournalEntry", Hooks.on("updateJournalEntry",
      entry => {
        const scope = this.#documentScope(entry);
        if (!scope) return;
        if (this.#view === "private" && scope === "private") this.#scheduleShellRender();
        else if (this.#view === "shared" && scope === "shared") this.#refreshBoard();
      })]);
    this.#hookIds.push(["journalinatorEditStateChanged", Hooks.on("journalinatorEditStateChanged",
      noteId => this.#refreshNoteState(noteId))]);
    this.#hookIds.push(["journalinatorThemeRegistered", Hooks.on("journalinatorThemeRegistered", rerender)]);
    this.#hookIds.push(["journalinatorVisualThemeChanged", Hooks.on("journalinatorVisualThemeChanged",
      () => this.#refreshBoard())]);
    this._appearance.subscribeChanges();
    this._appearance.applyCanvasCallbacks();
    this.#hookIds.push(["journalinatorWriteApplied", Hooks.on("journalinatorWriteApplied", message => {
      // Commit client-side undo only after the active GM confirms the write actually landed.
      // A rejected, rolled-back or stale operation sends no acknowledgement (or one without an
      // undo id), so it can never consume a later Ctrl+Z.
      if (message?.forUserId !== game.user.id) return;
      if (message.kind === "canvasHistory") {
        this._undo.onHistoryState(message);
        return;
      }
      if (message.kind === "privateTransfer" || message.kind === "publish") {
        // Private copies and publications are not undoable; show the notice only after the
        // active GM confirmed the operation actually landed.
        this._transfers.onPrivateTransferApplied(message);
        return;
      }
      if (message.kind === "delete") {
        this._undo.onDeleteApplied(message);
        return;
      }
      if (typeof message.undoId !== "string" || !message.undoId) return;
      if (message.kind === "route") {
        // The success notice is only shown here, after the server acknowledged the operation.
        const key = { route: "JN.Route.Routed", split: "JN.Route.SplitDone", detach: "JN.Route.Detached" }[message.action];
        if (key) ui.notifications?.info(t(key));
        return;
      }
    })]);
    this.#hookIds.push(["journalinatorCanvasHistoryChanged", Hooks.on("journalinatorCanvasHistoryChanged", () => this._undo.syncButtons())]);
    this._actions.bind();
    this._clipboard.bind();
    this._creation.bind?.();
  }

  /** Camera token picker for shared GM-free and private note cards. */
  _pickTokenArt() {
    if (typeof this.#tokenPickCancel === "function") {
      try { this.#tokenPickCancel(); } catch { /* best effort */ }
      this.#tokenPickCancel = null;
    }
    const pending = pickTokenArt({ hideElement: this.element });
    const cancel = typeof pending?.cancel === "function" ? () => pending.cancel() : null;
    this.#tokenPickCancel = cancel;
    return Promise.resolve(pending).finally(() => {
      if (this.#tokenPickCancel === cancel) this.#tokenPickCancel = null;
    });
  }

  async _onClose() {
    if (typeof this.#tokenPickCancel === "function") {
      try { this.#tokenPickCancel(); } catch { /* best effort */ }
    }
    this.#tokenPickCancel = null;
    this.#canvas.cancelCameraTravel?.({ commit: true, reason: "close" });
    this.#private?.canvas?.cancelCameraTravel?.({ commit: true, reason: "close" });
    this.#closing = true;
    this._creation.cancelCreationEdit();
    if (this.#boardFrame !== null) window.cancelAnimationFrame(this.#boardFrame);
    this.#boardFrame = null;
    this.#boardDirtyCardIds = null;
    // Actual shutdown must disarm Cut and stop clipboard input synchronously, before editor or
    // private-workspace teardown can await. Otherwise a destination confirmation that lands
    // during teardown could still pass the live-intent check and remove its source.
    this._clipboard.onAppClose();
    this._clipboard.dispose();
    this._toolrailResizeObserver?.disconnect();
    this._toolrailDocCleanup?.();
    this._toolrailDocCleanup = null;
    this._tooltipDocCleanup?.();
    this._tooltipDocCleanup = null;
    this._laser.dispose();
    this._undo.closeHistory();
    this._appearance.dispose();
    this.#canvas.finishInlineText();
    try {
      await this.#editor.deactivate();
    } catch (error) {
      console.error("Journalinator: shared editor teardown failed", error);
    }
    this.#flushSharedCamera();
    this.#canvas.cancelLinkTool();
    this.#canvas.disconnectGeometry();
    this._transfers.closePanels();
    try {
      await this.#private.destroy();
    } catch (error) {
      console.error("Journalinator: private workspace teardown failed", error);
    }
    this._switcherOpen = false;
    for (const [hook, id] of this.#hookIds) Hooks.off(hook, id);
    this.#hookIds = [];
    this._undo.disposeKeydown();
    this._actions.dispose();
    this._creation.dispose?.();
    this._appearance.disposeDropdownDismissal();
    // Leaving the Journalinator control active after the window closes is what made the next
    // SceneControls deactivation bounce the app open again. Return to tokens before announcing
    // the close, and let init.mjs drop its instance reference through the hook.
    restoreControlMode();
    Hooks.callAll("journalinatorAppClosed", this);
  }

  #pinsEnabled() {
    return this._editorHost.pinsEnabled();
  }

  async _prepareContext() {
    const view = this.#view;
    const isPrivate = view === "private";
    const privatePage = privateStore.findActive(game.user.id);
    const pendingPage = privateStore.findPending(game.user.id);
    let privateData = null;
    let privateIncompatible = false;
    if (isPrivate && privatePage) {
      try {
        privateData = privateStore.read(privatePage);
      } catch (error) {
        if (error?.name !== "JN.Private.IncompatibleFormat") {
          console.error("Journalinator: private workspace read failed", error);
        }
        privateIncompatible = true;
      }
    }
    const schemaStatus = isPrivate ? null : notesStore.getSchemaStatus();
    const incompatible = !isPrivate && isIncompatibleStatus(schemaStatus);
    let notes = [];
    if (isPrivate && privateData) {
      try {
        notes = privateStore.noteViews(privatePage, privateData);
      } catch (error) {
        if (error?.name !== "JN.Private.IncompatibleFormat") {
          console.error("Journalinator: private note read failed", error);
        }
        privateIncompatible = true;
      }
    } else if (!isPrivate && !incompatible) {
      notes = notesStore.getAllNotes();
    }
    const q = this._query.trim().toLowerCase();
    const authors = isPrivate
      ? []
      : [...new Map(notes.map(n => [n.system.authorId, game.users.get(n.system.authorId)])).entries()]
        .filter(([, u]) => u);
    const themeChoice = game.settings.get("fvtt-journalinator", "boardTheme") ?? "stylized";
    const theme = getTheme(themeChoice);
    const gmOnline = !!game.users.activeGM;
    const directWrite = isDirectWriteMode();
    const directWritable = directWrite && directModeWritable();
    const appearance = appearanceFacade();
    const appearanceInterface = appearance ? currentDeskInterface() : null;
    const appearanceBackground = appearance ? currentDeskBackground() : null;
    return {
      view,
      allNotes: notes,
      layout: isPrivate ? privateData?.layout ?? null : (incompatible ? null : notesStore.getLayout()),
      privatePage,
      pendingPage,
      privateData,
      privateIncompatible,
      privateName: privatePage?.name ?? pendingPage?.name ?? "",
      canManagePrivate: game.user.isGM,
      gmOnline,
      directWrite,
      directWritable,
      sharedWritable: !isPrivate && !incompatible && (directWrite ? directWritable : gmOnline),
      schemaStatus,
      incompatible,
      theme: theme.id,
      themeObj: theme,
      themeChoice,
      appearanceAvailable: Boolean(appearance && appearanceInterface),
      appearanceTarget: null,
      appearanceInterface,
      appearanceBackground,
      appearanceBackgroundTarget: null,
      appearanceBackgroundRoot: "background",
      appearanceModePersonal: false,
      // Underlying note/card/link theme choices remain independent of the local desk surface.
      themeList: BOARD_BACKGROUND_IDS
        .map(id => listThemes().find(item => item.id === id))
        .filter(Boolean)
        .map(item => ({
          id: item.id,
          label: item.nameKey ? t(item.nameKey) : (item.name || item.id)
        })),
      authors,
      query: q,
      // Toolbar badges only report recoverable notes; they float inside the button and never
      // reserve canvas space.
      trashCount: isPrivate
        ? (privateData?.trash?.length ?? 0)
        : notesStore.getTrashedNotes().length
    };
  }

  async _renderHTML(context) {
    // ApplicationV2 calls _onFirstRender after the initial HTML is already painted.
    // Install author-aware pin/link/stamp callbacks before either canvas draws that HTML.
    this._appearance.applyCanvasCallbacks();
    const root = document.createElement("div");
    const privateView = context.view === "private";
    const appearanceAvailable = Boolean(context.appearanceAvailable);
    root.className = `journalinator-root${privateView ? " jn-private-view" : ""}`;
    applyTheme(root, context.themeObj, { interfaceColors: !appearanceAvailable });
    this._appearance.bindRoot(root, context);
    this.#renderedPrivatePendingId = privateView ? (context.pendingPage?.id ?? null) : null;
    const privatePage = context.privatePage;
    const incomingCount = privateView ? this._transfers.pendingIncoming().length : 0;
    root.innerHTML = renderShellHTML({
      context,
      privateView,
      query: this._query,
      filterAuthors: this._filterAuthors,
      layoutFilter: this._layoutFilter,
      selectionMode: this._selectionMode,
      excludeMainPins: this._excludeMainPins,
      selectBoardsOnly: this._selectBoardsOnly,
      sharedPinActive: this.#canvas.pinTool,
      privatePinActive: this.#private.canvas.pinTool,
      creationName: this._creationDefaultEnabled ? this._creation.selectionName() : t("JN.Template.Blank"),
      creationSelectionId: this._creationDefaultEnabled ? (this._creationSelection?.id ?? "") : "blank",
      viewMenuOpen: this._viewMenuOpen,
      incomingCount,
      toolbarCollapsed: this._toolbarCollapsed
    });
    if (!privateView && context.incompatible) return root;
    if (privateView && context.privatePage && context.privateIncompatible) return root;
    this._search.updateFilterIndicator(root);

    if (privateView) {
      if (privatePage && context.privateData && !context.privateIncompatible) {
        this.#pendingCanvasMounts.set(root, () => {
          try {
            this.#private.setPage(privatePage);
            this._creation.applyPrivateContext();
            this.#private.canvas.setTheme(context.themeObj);
            this.#private.canvas.setAppearance(appearanceFacade(), context.appearanceBackground);
            applyVisualStyle(this.#private.canvas.root);
            this.#private.canvas.pinsEnabled = this.#pinsEnabled();
            if (document.activeElement === this.#private.canvas.root) this.#focusedCanvasRenders.add(root);
            this.#private.renderInto(
              root.querySelector(".journalinator-canvas-slot"),
              root.querySelector(".journalinator-editor")
            );
            this.#private.setDimMatch(note => this._search.matchesQuery(note, context.query));
          } catch (error) {
            if (error?.name !== "JN.Private.IncompatibleFormat") {
              console.error("Journalinator: private workspace render failed", error);
            }
          }
        });
      }
      if (this._switcherOpen) this._search.renderSwitcher(root, context.allNotes);
      this._topbar.applySelectionModeToCanvases();
      return root;
    }

    // Keep the live canvas connected throughout Foundry's asynchronous render preparation.
    // Move/update it only in the synchronous replacement step, immediately before insertion.
    this.#pendingCanvasMounts.set(root, () => {
      // Moving the canvas into the detached render result blurs it, even though we reuse the node.
      if (document.activeElement === this.#canvas.root) this.#focusedCanvasRenders.add(root);
      this.#canvas.readOnly = !context.sharedWritable;
      this.#canvas.pinsEnabled = this.#pinsEnabled();
      this.#canvas.setTheme(context.themeObj);
      this.#canvas.setAppearance(appearanceFacade(), context.appearanceBackground);
      applyVisualStyle(this.#canvas.root);
      this.#canvas.mount(root.querySelector(".journalinator-canvas-slot"));
      this.#canvas.selectedNoteId = this._selectedNoteId;
      this.#canvas.gmMode = false;
      this.#canvas.update(context.allNotes, context.layout, {
        deferGeometry: true,
        dimMatch: note => this._search.matchesQuery(note, context.query)
      });
      this._topbar.applySelectionModeToCanvases();
    });

    if (this._switcherOpen) this._search.renderSwitcher(root, context.allNotes);

    return root;
  }

  _replaceHTML(result, content) {
    this._transfers.closePanels(content);
    const oldSearch = content.querySelector(".journalinator-search");
    const restoreSearch = oldSearch && oldSearch === document.activeElement;
    // The canvas subtree survives a re-render (it is moved into the new root), but moving it
    // blurs the focused control. Capture a stable key from screen-space overlays first so a
    // popover field keeps focus across a write/render cycle.
    const active = content.ownerDocument?.activeElement ?? document.activeElement;
    const popoverFocusKey = active?.closest?.(".jn-floating-popover")
      ? active.dataset.jnFocusKey : null;
    const toolbarGroup = active?.closest?.(".jn-floating-toolbar")
      ? active.dataset.group : null;
    this._replacingHTML = true;
    try {
      const mountCanvas = this.#pendingCanvasMounts.get(result);
      this.#pendingCanvasMounts.delete(result);
      mountCanvas?.();
      content.replaceChildren(result);
    } finally {
      this._replacingHTML = false;
    }
    if (this.#view === "private" && this.#private.page) this.#private.canvas.refreshGeometry();
    else this.#canvas.refreshGeometry();
    if (restoreSearch) {
      const search = result.querySelector(".journalinator-search");
      search.focus({ preventScroll: true });
      search.setSelectionRange(oldSearch.selectionStart, oldSearch.selectionEnd, oldSearch.selectionDirection);
      return;
    }
    if (popoverFocusKey) {
      const field = result.querySelector(`[data-jn-focus-key="${CSS.escape(popoverFocusKey)}"]`);
      if (field?.isConnected) {
        field.focus({ preventScroll: true });
        return;
      }
    }
    if (toolbarGroup) {
      const button = result.querySelector(`.jn-floating-toolbar [data-group="${CSS.escape(toolbarGroup)}"]`);
      if (button?.isConnected) {
        button.focus({ preventScroll: true });
        return;
      }
    }
    const editorInput = result.querySelector(".jn-source-input, .jn-card-text-input, .jn-block-input");
    if (editorInput) editorInput.focus({ preventScroll: true });
    else if (this.#focusedCanvasRenders.has(result) && document.activeElement === document.body) {
      const canvasRoot = this.#view === "private" ? this.#private.canvas.root : this.#canvas.root;
      canvasRoot.focus({ preventScroll: true });
    }
  }

  _onRender() {
    const root = this.element;
    this._laser.bind(root);
    this.#normalizePinsOnce();
    this._appearance.bindPanel(root);
    this._search.bind(root);
    this._shell.bindViewSwitch(root);
    this._topbar.bindCreation(root);
    this._topbar.bindLabelsAndPins(root);
    this._topbar.bindSelectionMode(root);
    this._topbar.bindPenMenus(root, {
      resolvePenPreview: style => this._appearance.resolvePenPreviewAppearance(style)
    });
    this._topbar.bindTrash(root);
    this._topbar.bindAdmin(root);
    this._shell.bindPrivateActions(root);
    this._transfers.bind(root);

    this._topbar.bindFit(root);
    this._topbar.bindShellControls(root);
    this._undo.syncButtons();

    root.querySelectorAll("[data-notice-close]").forEach(button => {
      button.addEventListener("click", () => this.close?.());
    });

    this._search.bindFilters(root);
    this._topbar.applySelectionModeToCanvases();
    this._syncSelectionControls();
    this._search.updateFilterIndicator(root);
  }
}
