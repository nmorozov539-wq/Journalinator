/**
 * Journalinator's 0.11.9 action registry, defaults and hidden preference editor.
 *
 * Toolbar controls and keyboard dispatch call the same registry command. Only the defaults in
 * the approved 0.11.9 table are bound; every other action remains unbound.
 */
import { createActionRegistry } from "../actions/registry.mjs";
import { createActionDispatcher } from "../actions/dispatcher.mjs";
import { createHiddenBindingEditor } from "../actions/editor.mjs";
import {
  BINDINGS_VERSION, DEFAULT_BINDING_ACTIONS, normalizePreferences
} from "../actions/keybindings.mjs";
import { createEscapeController } from "./escape.mjs";
import { openPrivateAdmin } from "../private-admin.mjs";

const MODULE_ID = "fvtt-journalinator";
const PREFERENCES_KEY = "actionBindings";

function currentCanvas(host) {
  return host._currentView() === "private"
    ? host._privateWorkspace()?.canvas ?? null
    : host._sharedCanvas() ?? null;
}

function canWrite(host, canvas) {
  if (!canvas || canvas.readOnly) return false;
  return host._currentView() === "private" ? !!host._privateWorkspace()?.page : host._sharedWritable();
}

function selectedNoteId(host, canvas) {
  return canvas?.getSelectedNoteIds?.()[0] ?? canvas?.selectedNoteId ?? null;
}

function definitions(host) {
  const defaults = DEFAULT_BINDING_ACTIONS;
  const def = (id, labelKey, categoryKey, run, options = {}) => ({
    id, labelKey, categoryKey, run,
    scope: options.scope ?? "canvas",
    defaultBindings: defaults[id] ?? [],
    available: options.available ?? (() => true),
    allowRepeat: options.allowRepeat === true,
    nativeClipboard: options.nativeClipboard === true
  });
  const category = "JN.Actions.Category.Canvas";
  const creationCategory = "JN.Actions.Category.Create";
  const selectionCategory = "JN.Actions.Category.Selection";
  const clipboardCategory = "JN.Actions.Category.Clipboard";
  return [
    def("note.create", "JN.Actions.NoteCreate", creationCategory, context => {
      const canvas = currentCanvas(host);
      if (!canvas) return false;
      if (context.source === "toolbar") {
        if (canvas.notePlacement) {
          canvas.cancelNotePlacement();
          host._creation.cancelShortcutPlacement?.();
          return true;
        }
        return host._currentView() === "private"
          ? host._creation.beginToolbarPrivatePlacement()
          : host._creation.beginToolbarPlacement();
      }
      return host._creation.createShortcutNote();
    }, { scope: "global", available: () => !!host._creation && canWrite(host, currentCanvas(host)) }),
    def("pin.toggle", "JN.Actions.PinToggle", creationCategory, () => {
      const canvas = currentCanvas(host);
      if (!canvas) return false;
      host._topbar.prepareTool(canvas, "pin");
      canvas.togglePinTool();
      return true;
    }, { available: () => canWrite(host, currentCanvas(host)) }),
    def("link.toggle", "JN.Actions.LinkToggle", creationCategory, () => {
      const canvas = currentCanvas(host);
      if (!canvas) return false;
      host._topbar.prepareTool(canvas, "link");
      canvas.toggleLinkTool();
      host._topbar.syncRailState?.();
      return true;
    }, { available: () => canWrite(host, currentCanvas(host)) }),
    def("board.toggle", "JN.Actions.BoardToggle", creationCategory, () => {
      const canvas = currentCanvas(host);
      if (!canvas?.visualBoards) return false;
      host._topbar.prepareTool(canvas, "board");
      canvas.visualBoards.toggle();
      host._topbar.syncBoardTool();
      return true;
    }, { available: () => canWrite(host, currentCanvas(host)) }),
    def("laser.toggle", "JN.Actions.LaserToggle", category, () => {
      host._laser.toggle();
      return true;
    }, { available: () => !!host._laser }),
    def("label.add", "JN.Actions.LabelAdd", creationCategory, () => {
      const canvas = currentCanvas(host);
      if (!canvas || canvas.readOnly) return false;
      canvas.addLabelButton();
      return true;
    }, { available: () => canWrite(host, currentCanvas(host)) }),
    def("selection.all", "JN.Actions.SelectionAll", selectionCategory,
      () => setSelectionMode(host, "all")),
    def("selection.notes", "JN.Actions.SelectionNotes", selectionCategory,
      () => setSelectionMode(host, "notes")),
    def("selection.pins", "JN.Actions.SelectionPins", selectionCategory,
      () => setSelectionMode(host, "pins")),
    def("selection.links", "JN.Actions.SelectionLinks", selectionCategory,
      () => setSelectionMode(host, "links")),
    def("search.open", "JN.Actions.Search", category,
      () => host._search.openSearch(),
      { available: () => !!host._search && !!host.element }),
    def("view.fit", "JN.Actions.Fit", category, () => {
      const canvas = currentCanvas(host);
      if (!canvas) return false;
      const ids = host._currentView() === "private"
        ? host._privateWorkspace().getSelectedNoteIds()
        : host._sharedCanvas().getSelectedNoteIds();
      canvas.fitNotes(ids.length ? ids : null);
      host._syncSelectionControls();
      return true;
    }),
    def("view.fitDesk", "JN.TopBar.FitDesk", category, () => {
      const canvas = currentCanvas(host);
      if (!canvas) return false;
      if (typeof canvas.navigateDesk === "function") return canvas.navigateDesk() === true;
      if (typeof canvas.fitDesk === "function") return canvas.fitDesk() === true;
      return false;
    }, {
      available: () => {
        const canvas = currentCanvas(host);
        return typeof canvas?.navigateDesk === "function"
          || typeof canvas?.fitDesk === "function";
      }
    }),
    def("view.fitBoard", "JN.TopBar.NavigateBoards", category, context => {
      const canvas = currentCanvas(host);
      const boardId = typeof context?.boardId === "string" ? context.boardId : "";
      if (!canvas || !boardId) return false;
      const canNavigate = typeof canvas.navigateBoard === "function";
      const canFit = typeof canvas.fitBoard === "function";
      if (!canNavigate && !canFit) return false;
      if (typeof canvas.listBoards === "function") {
        let boards;
        try { boards = canvas.listBoards(); } catch { return false; }
        if (!Array.isArray(boards) || !boards.some(board => board?.id === boardId)) return false;
      }
      if (canNavigate) return canvas.navigateBoard(boardId) === true;
      return canvas.fitBoard(boardId) === true;
    }, {
      available: () => {
        const canvas = currentCanvas(host);
        return typeof canvas?.navigateBoard === "function"
          || typeof canvas?.fitBoard === "function";
      }
    }),
    def("trash.open", "JN.Actions.Trash", category, () => {
      if (host._currentView() === "private") {
        void host._privateWorkspace().openTrash();
      } else {
        void host._openTrash();
      }
      return true;
    }),
    def("appearance.open", "JN.Actions.Appearance", category, () => {
      const details = host.element?.querySelector?.(".journalinator-appearance, .journalinator-theme");
      if (!details) return false;
      details.open = !details.open;
      return true;
    }),
    def("admin.private", "JN.Actions.PrivateAdmin", category,
      () => { void openPrivateAdmin(); return true; },
      { available: () => game.user?.isGM === true }),
    def("canvas.undo", "JN.Actions.Undo", category,
      () => { host._undo.undoLatest(); return true; },
      { available: () => !!host._undo }),
    def("canvas.redo", "JN.Actions.Redo", category,
      () => { host._undo.redoLatest(); return true; },
      { available: () => !!host._undo }),
    def("canvas.delete", "JN.Actions.Delete", category,
      () => host._undo.deleteActiveSelection(),
      { available: () => !!currentCanvas(host) }),
    def("note.editSelected", "JN.Actions.EditSelected", category, async () => {
      const canvas = currentCanvas(host);
      const noteId = selectedNoteId(host, canvas);
      if (!noteId) return false;
      const result = host._currentView() === "private"
        ? await host._privateWorkspace()?.beginEditing?.(noteId, null, null, null, null)
        : await host._beginEditing(noteId, null);
      return result?.ok !== false;
    }, { available: () => !!selectedNoteId(host, currentCanvas(host)) }),
    def("clipboard.copy", "JN.Actions.Copy", clipboardCategory,
      () => host._clipboard.prepareSelection({ cut: false }).ok,
      { nativeClipboard: true }),
    def("clipboard.cut", "JN.Actions.Cut", clipboardCategory,
      () => host._clipboard.prepareSelection({ cut: true }).ok,
      { nativeClipboard: true }),
    def("clipboard.paste", "JN.Actions.Paste", clipboardCategory,
      () => false,
      { nativeClipboard: true })
  ];
}

function setSelectionMode(host, mode) {
  const canvas = currentCanvas(host);
  if (!canvas) return false;
  host._topbar.prepareTool(canvas, "selection");
  host._creation?.cancelShortcutPlacement?.();
  host._selectionMode = mode;
  host._selectBoardsOnly = false;
  host._topbar.applySelectionModeToCanvases();
  host._topbar.syncSelectionModeControls();
  return true;
}

function readPreferences() {
  try {
    return normalizePreferences(game.settings?.get?.(MODULE_ID, PREFERENCES_KEY));
  } catch {
    return { version: BINDINGS_VERSION, overrides: {} };
  }
}

export function createActions(host) {
  const registry = createActionRegistry(definitions(host));
  const escape = createEscapeController(host);
  let preferences = readPreferences();
  const dispatcher = createActionDispatcher({
    registry,
    host,
    getPreferences: () => preferences,
    platform: globalThis.navigator,
    onEscape: event => escape.handle(event),
    onEscapePending: event => escape.hasPending(event)
  });

  function savePreferences(next) {
    preferences = normalizePreferences(next);
    dispatcher.invalidate();
    try {
      void game.settings?.set?.(MODULE_ID, PREFERENCES_KEY, preferences)
        ?.catch?.(error => console.error("Journalinator: binding preference save failed", error));
    } catch (error) {
      console.error("Journalinator: binding preference save failed", error);
    }
    return preferences;
  }

  /** Hidden preparatory editor; no UI route mounts it in this release. */
  function createBindingEditor() {
    return createHiddenBindingEditor({
      registry,
      preferences,
      platform: globalThis.navigator,
      onChange: savePreferences,
      document: globalThis.document,
      t: globalThis.game?.i18n?.localize?.bind(globalThis.game.i18n) ?? (key => key)
    });
  }

  return {
    registry,
    dispatcher,
    bind: () => dispatcher.bind(),
    dispose: () => dispatcher.dispose(),
    invoke: (id, context = {}) => dispatcher.invoke(id, context),
    createBindingEditor,
    get preferences() { return preferences; },
    savePreferences
  };
}
