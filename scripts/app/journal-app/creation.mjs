/**
 * Journal app creation selection, picker, presets and creation flows.
 *
 * Holds the viewer's chosen creation entry/preset, the app-session creation registry, the
 * toolbar picker and every shared/private note creation path. The controller uses the host's
 * documented seams (`_sharedWritable`, `_warnIncompatible`, `_sharedCanvas`,
 * `_privateWorkspace`, `_beginEditing`) and the underscore-prefixed `_creationSelection` /
 * `_selectedNoteId` state.
 */
import { t } from "../../i18n.mjs";
import { primaryLabel } from "../actions/keybindings.mjs";
import { requestEditReply } from "../../socket.mjs";
import { clientSessionId } from "../../edit-session.mjs";
import {
  creationEntryLabel, creationPlacementForEntry, createNoteFromEntry, createNoteFromMenu,
  isBuiltinCreationEntry, isBuiltinCreationId, openCreationPicker, ordinaryCreationEntry,
  personalNotePresets, resolveCreationSelection
} from "../creation-menu.mjs";
import { createNoteFromQuery } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import {
  createBuiltinCreationRegistry, creationTypeIdForTemplate
} from "../creation-registry.mjs";
import {
  validatedCreationAppearance, viewerCreationAppearance
} from "../../appearance/creation-defaults.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { appearanceFacade } from "./access.mjs";
import { boardForPoint } from "../../visual-boards.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_CREATION_SETTING = "noteCreation";
const ORDINARY_CREATION_SELECTION = Object.freeze({ type: "entry", id: "blank" });
const DEFAULT_CREATION_SELECTION = ORDINARY_CREATION_SELECTION;
const SHORTCUT_UI_SELECTOR = [
  ".journalinator-toolrail",
  ".jn-floating-toolbar",
  ".jn-floating-popover",
  ".jn-note-controls",
  ".jn-note-popover",
  ".jn-note-editor",
  ".jn-selection-bar",
  ".jn-pin-popover",
  ".jn-route-chooser",
  ".jn-context-menu",
  ".jn-right-inspector",
  ".jn-history-overlay",
  ".jn-board-map",
  ".jn-creation-picker",
  ".jn-creation-menu",
  ".jn-transfer-popover"
].join(", ");
export const CARD_ARRIVAL_TIMEOUT_MS = 2000;

/**
 * Wait until the layout card for a just-created note is mounted. Page and layout documents can
 * arrive in either order over the wire; polling the already-rendered card map keeps the
 * auto-edit hand-off single-shot and avoids a second event listener.
 */
export function waitForCreationCard(canvas, noteId, {
  timeoutMs = CARD_ARRIVAL_TIMEOUT_MS,
  now = () => Date.now(),
  schedule = fn => setTimeout(fn, 25),
  signal = null
} = {}) {
  if (!canvas?.cardEls || typeof noteId !== "string") return Promise.resolve(false);
  return new Promise(resolve => {
    const started = now();
    const finish = ready => {
      signal?.removeEventListener("abort", cancel);
      resolve(ready);
    };
    const cancel = () => finish(false);
    const tick = () => {
      if (signal?.aborted || !canvas.root?.isConnected) { finish(false); return; }
      if (canvas.cardEls.has(noteId)) { finish(true); return; }
      if (now() - started >= timeoutMs) { finish(false); return; }
      schedule(tick);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    tick();
  });
}

function normalizeStoredSelection(value) {
  if (!value || (value.type !== "entry" && value.type !== "preset")) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  // Stale stored defaults naming the retired starter templates collapse to the ordinary note.
  if (value.type === "entry" && isBuiltinCreationId(value.id)) {
    return { ...ORDINARY_CREATION_SELECTION };
  }
  return {
    type: value.type,
    id: value.id,
    ...(typeof value.label === "string" && value.label ? { label: value.label } : {})
  };
}

/** One client-scoped preference shared by the shared and private canvases. */
function readCreationState() {
  let raw = null;
  try { raw = game.settings.get(MODULE_ID, NOTE_CREATION_SETTING); } catch { raw = null; }
  return {
    enabled: raw?.enabled === true,
    selection: normalizeStoredSelection(raw?.selection) ?? { ...DEFAULT_CREATION_SELECTION }
  };
}

function writeCreationState(host) {
  const value = {
    enabled: host._creationDefaultEnabled === true,
    selection: {
      type: host._creationSelection?.type === "preset" ? "preset" : "entry",
      id: String(host._creationSelection?.id ?? DEFAULT_CREATION_SELECTION.id),
      ...(host._creationSelection?.label
        ? { label: String(host._creationSelection.label) } : {})
    }
  };
  try {
    void game.settings.set(MODULE_ID, NOTE_CREATION_SETTING, value).catch(() => { /* session-only */ });
  } catch { /* session-only */ }
}

/**
 * Quick-switcher creation model. Empty text starts as Blank; anything else becomes a first-line
 * `# <query>` on Plain/Cream. Duplicate titles are intentionally allowed.
 */
export function quickCreateModel(query, {
  x = 0, y = 0, clientSessionId: session = "", appearance = null
} = {}) {
  const created = createNoteFromQuery(query);
  const creationAppearance = validatedCreationAppearance(appearance);
  const message = {
    type: "createNote",
    body: created.body,
    layout: created.layout,
    skin: created.skin,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    requestEdit: created.body.trim().length > 0,
    ...(creationAppearance ? { appearance: creationAppearance } : {}),
    ...(typeof session === "string" && session ? { clientSessionId: session } : {})
  };
  return { message, focus: created.focus, note: created };
}

/**
 * UI destination for a freshly created note. Every creation path opens the in-place editor:
 * Blank (and an empty quick-switcher create) starts at the body caret, while Document/Profile
 * select their untouched `Your cool title` placeholder so the first keystroke replaces it.
 */
export function creationEditPlan(result = {}) {
  const template = result?.template ?? null;
  const templateId = template?.id ?? result?.note?.template?.id ?? "";
  const body = String(result?.note?.body ?? result?.body ?? "");
  const titlePlaceholder = result?.note?.template?.slots?.title === true
    || template?.template?.slots?.title === true;
  if (!templateId || templateId === "blank" || !body.trim()) {
    return { autoEdit: true, slot: null, focus: "body-start" };
  }
  return {
    autoEdit: true,
    slot: titlePlaceholder ? "title" : null,
    focus: result?.focus ?? "body-start"
  };
}

/** Sends one quick-switcher creation and calls `onCreated` only for a real `noteCreated` reply. */
export async function createSharedNoteFromQuery({
  query,
  x,
  y,
  clientSessionId,
  appearance = null,
  requestId = null,
  requestEditReply,
  onCreated
} = {}) {
  const model = quickCreateModel(query, { x, y, clientSessionId, appearance });
  if (requestId) model.message.requestId = requestId;
  if (typeof requestEditReply !== "function") return { ok: false, reason: "transport" };
  let reply;
  try {
    reply = await requestEditReply(model.message);
  } catch (error) {
    return { ok: false, reason: "transport", error };
  }
  if (!reply || reply.type !== "noteCreated" || typeof reply.noteId !== "string") {
    return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected", reply };
  }
  const result = {
    ok: true,
    reply,
    focus: model.focus,
    note: {
      noteId: reply.noteId,
      revision: Number.isInteger(reply.revision) ? reply.revision : 0,
      body: typeof reply.body === "string" ? reply.body : model.note.body,
      layout: reply.layout === "profile" ? "profile" : "plain",
      skin: reply.skin ?? model.note.skin,
      template: Object.hasOwn(reply, "template") ? reply.template : null,
      ...(reply.appearance && typeof reply.appearance === "object"
        ? { appearance: JSON.parse(JSON.stringify(reply.appearance)) } : {})
    }
  };
  await onCreated?.(result);
  return result;
}

/**
 * One app-session creation registry. Built-ins install through the public seam;
 * when the appearance facade is unavailable they are still shape-validated.
 */
let appCreationRegistry = null;
export function creationRegistry() {
  if (!appCreationRegistry) {
    const appearance = appearanceFacade();
    appCreationRegistry = createBuiltinCreationRegistry(appearance ? { appearance } : {});
  }
  return appCreationRegistry;
}

/** Register a third-party creation entry for this app session. Duplicates throw. */
export function registerCreationEntry(entry) {
  return creationRegistry().register(entry);
}

/** Remove a non-built-in creation entry (used by providers and tests). */
export function unregisterCreationEntry(id) {
  return creationRegistry().unregister(id);
}

/** Snapshot of the registered creation entries, built-ins first in registration order. */
export function listCreationEntries() {
  return creationRegistry().list();
}

export function createCreationController(host) {
  const storedState = readCreationState();
  let activeMenu = null;
  let pendingCreation = null;
  let lastPointer = null;
  let pointerDocument = null;

  function trackPointer(event) {
    lastPointer = { clientX: event.clientX, clientY: event.clientY };
  }

  function bind() {
    if (pointerDocument) return;
    const doc = host.element?.ownerDocument ?? globalThis.document;
    if (!doc?.addEventListener) return;
    pointerDocument = doc;
    doc.addEventListener("pointermove", trackPointer, true);
    doc.addEventListener("pointerdown", trackPointer, true);
  }

  function dispose() {
    if (pointerDocument) {
      pointerDocument.removeEventListener("pointermove", trackPointer, true);
      pointerDocument.removeEventListener("pointerdown", trackPointer, true);
    }
    pointerDocument = null;
    lastPointer = null;
  }
  function creationRequestId(key) {
    if (pendingCreation?.key !== key) pendingCreation = { key, id: foundry.utils.randomID() };
    return pendingCreation.id;
  }
  function finishCreation(result) {
    if (result?.ok) pendingCreation = null;
    return result;
  }
  function warnCreationFailure(result) {
    ui.notifications?.warn(t(result?.reason === "offBoard"
      ? "JN.Creation.OffBoard" : "JN.Creation.Failed"));
  }
  host._creationSelection = Object.freeze(storedState.selection);
  host._creationDefaultEnabled = storedState.enabled;

  function entries() {
    return creationRegistry().list();
  }

  function presets() {
    return personalNotePresets(appearanceFacade(), game.user?.id);
  }

  function selectionData() {
    const entryList = entries();
    const presetList = presets();
    return {
      entries: entryList,
      presets: presetList,
      resolved: resolveCreationSelection(host._creationSelection, {
        entries: entryList,
        presets: presetList
      })
    };
  }

  function selectionName(data = selectionData()) {
    if (data.resolved.ok) {
      if (data.resolved.preset) return data.resolved.preset.label;
      if (isBuiltinCreationEntry(data.resolved.entry)) return t("JN.Creation.NewNoteButton");
      return creationEntryLabel(data.resolved.entry, t);
    }
    return host._creationSelection?.label
      ?? host._creationSelection?.id
      ?? "";
  }

  function ordinaryEntry() {
    return ordinaryCreationEntry(entries());
  }

  function ordinaryChoice() {
    const entry = ordinaryEntry();
    return entry ? { entry, appearance: null, bodyOverride: null } : null;
  }

  /** Publishes the current entries/presets/selection to the private workspace tooling. */
  function applyPrivateContext() {
    // Private double-click always creates the effective choice directly: the ordinary note
    // when nothing personal is starred, or the starred look/custom entry when applicable.
    const selection = host._creationDefaultEnabled
      ? host._creationSelection
      : ORDINARY_CREATION_SELECTION;
    host._privateWorkspace()?.setCreationContext?.({
      entries: entries(),
      presets: presets(),
      selection,
      defaultEnabled: true,
      onDefaultChange: (enabled, selection) => {
        if (selection) setSelection(selection);
        else if (!enabled) setSelection(ORDINARY_CREATION_SELECTION);
        setDefaultEnabled(enabled);
      },
      onSelect: next => setSelection(next)
    });
  }

  function setSelection(selection, { persist = true } = {}) {
    if (!selection || (selection.type !== "entry" && selection.type !== "preset")) return;
    let id = selection.type === "preset"
      ? String(selection.id ?? "")
      : normalizeCreationTypeId(selection.id);
    if (!id) return;
    if (selection.type === "entry" && isBuiltinCreationId(id)) {
      host._creationSelection = Object.freeze({ ...ORDINARY_CREATION_SELECTION });
    } else {
      host._creationSelection = Object.freeze({
        type: selection.type,
        id,
        ...(selection.label ? { label: String(selection.label) } : {})
      });
    }
    if (persist) writeCreationState(host);
    applyPrivateContext();
    updateLabels();
  }

  function setDefaultEnabled(enabled) {
    host._creationDefaultEnabled = enabled === true;
    if (host._creationDefaultEnabled && !selectionData().resolved.ok) {
      host._creationSelection = Object.freeze({ ...DEFAULT_CREATION_SELECTION });
    }
    writeCreationState(host);
    applyPrivateContext();
    updateLabels();
  }

  /** Keeps the New-note button's accessible name stable while creation presets are dormant. */
  function updateLabels() {
    const label = t("JN.Creation.NewNoteButton");
    for (const selector of [".journalinator-new", ".journalinator-private-new"]) {
      const button = host.element?.querySelector?.(selector);
      if (!button) continue;
      button.setAttribute("aria-label", label);
      const tooltip = `${label} · ${primaryLabel()}+N`;
      if (game.tooltip) {
        button.dataset.tooltip = tooltip;
        button.removeAttribute("title");
      } else {
        button.setAttribute("title", tooltip);
      }
    }
  }

  function openPicker(anchor, {
    createOnSelect = false,
    createSelection = null,
    createPosition = null,
    showDefaultToggle = false,
    persistSelection = true,
    clientX = 0,
    clientY = 0
  } = {}) {
    closeActiveMenu();
    const data = selectionData();
    const menu = openCreationPicker({
      anchor,
      clientX,
      clientY,
      entries: data.entries,
      presets: data.presets,
      selection: host._creationSelection,
      flatPresets: true,
      showDefaultToggle,
      defaultEnabled: host._creationDefaultEnabled,
      onDefaultChange: (enabled, choice) => {
        if (choice) setSelection(choice);
        setDefaultEnabled(enabled);
      },
      t,
      onSelect: selection => {
        if (persistSelection) setSelection(selection);
        if (createOnSelect) {
          void (createSelection
            ? createSelection(selection)
            : createSelectedNote(createPosition ?? undefined));
        }
      },
      onClose: () => {
        if (activeMenu === menu) activeMenu = null;
        anchor?.setAttribute?.("aria-expanded", "false");
      }
    });
    if (!menu) {
      anchor?.setAttribute?.("aria-expanded", "false");
      return null;
    }
    anchor?.setAttribute?.("aria-expanded", "true");
    activeMenu = menu;
    const close = menu?.close;
    if (typeof close === "function") {
      menu.close = (...args) => {
        if (activeMenu === menu) activeMenu = null;
        return close.apply(menu, args);
      };
    }
    return menu;
  }

  function closeActiveMenu() {
    const menu = activeMenu;
    activeMenu = null;
    menu?.close?.();
    return !!menu;
  }

  /** Opens the right-click/chevron type menu; choosing a row only changes the stored choice. */
  function openSelectionMenu(anchor) {
    return openPicker(anchor, { showDefaultToggle: true });
  }

  /** Stored placement data for the existing atomic createNote payload, never resolved output. */
  function noteCreationAppearance() {
    return viewerCreationAppearance(appearanceFacade(), "note", game.user.id);
  }

  function appearance(category) {
    return viewerCreationAppearance(appearanceFacade(), category, game.user.id);
  }

  function canQuickCreate() {
    return host._currentView() === "private"
      ? !!privateStore.findActive(game.user.id)
      : host._sharedWritable();
  }

  function choiceFromResolved(resolved) {
    return {
      entry: resolved.entry,
      appearance: resolved.appearance ?? null,
      bodyOverride: resolved.preset?.content ?? null
    };
  }

  /**
   * The toolbar creation presets are hibernated: every explicit creation path now uses one
   * ordinary note, regardless of any stored default preference from older builds.
   */
  function toolbarChoice() {
    return ordinaryChoice();
  }

  async function createChoiceAt(choice, { x, y }) {
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return null;
    }
    if (!choice?.entry) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    let creationAppearance;
    try {
      creationAppearance = choice.appearance ?? noteCreationAppearance();
    } catch {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    const result = await createNoteFromEntry({
      entry: choice.entry,
      x,
      y,
      clientSessionId,
      appearance: creationAppearance,
      bodyOverride: choice.bodyOverride ?? null,
      creationTypeId: choice.entry.id,
      requestId: creationRequestId(JSON.stringify(["entry", choice.entry.id, choice.bodyOverride,
        x, y, creationAppearance])),
      requestEditReply,
      onCreated: prepareCreationEdit()
    });
    finishCreation(result);
    if (!result.ok) {
      warnCreationFailure(result);
      return null;
    }
    return result;
  }

  async function placeChoiceAt(choice, point) {
    if (!choice) return null;
    return createChoiceAt(choice, creationPlacementForEntry(choice.entry, point));
  }

  async function createSelectionAt(selection, point) {
    const data = selectionData();
    const resolved = resolveCreationSelection(selection, {
      entries: data.entries, presets: data.presets
    });
    if (!resolved.ok) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    return placeChoiceAt(choiceFromResolved(resolved), point);
  }

  /** Board double-click creates the starred look/custom entry or the ordinary note directly. */
  function openMenuAt(x, y, { clientX, clientY } = {}) {
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return null;
    }
    const choice = toolbarChoice();
    if (choice) {
      void placeChoiceAt(choice, { x, y });
      return null;
    }
    // A vanished custom default keeps its recovery picker; stock starters are gone.
    const canvas = host._sharedCanvas();
    const root = canvas.root;
    const rect = root.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    const screenX = Number.isFinite(clientX) && clientX
      ? clientX
      : rect.left + canvas.view.x + x * canvas.view.k;
    const screenY = Number.isFinite(clientY) && clientY
      ? clientY
      : rect.top + canvas.view.y + y * canvas.view.k;
    return openPicker(null, {
      clientX: screenX,
      clientY: screenY,
      createOnSelect: true,
      createSelection: selection => createSelectionAt(selection, { x, y }),
      showDefaultToggle: true
    });
  }

  /** Left-click on the Note toolbar button arms one-shot board placement. */
  function beginToolbarPlacement() {
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return false;
    }
    const choice = toolbarChoice();
    if (!choice) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return false;
    }
    return host._sharedCanvas().beginNotePlacement();
  }

  function beginToolbarPrivatePlacement() {
    const workspace = host._privateWorkspace();
    if (!workspace?.page) return false;
    const choice = toolbarChoice();
    if (!choice) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return false;
    }
    return workspace.canvas.beginNotePlacement();
  }

  function activeCanvas() {
    return host._currentView() === "private"
      ? host._privateWorkspace()?.canvas ?? null
      : host._sharedCanvas();
  }

  function cancelShortcutPlacement() {
    return false;
  }

  function shortcutPointer(canvas) {
    if (!lastPointer || !canvas?.root) return null;
    const rect = canvas.root.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0
        && (lastPointer.clientX < rect.left || lastPointer.clientX > rect.right
          || lastPointer.clientY < rect.top || lastPointer.clientY > rect.bottom)) return null;
    const hit = canvas.root.ownerDocument?.elementFromPoint?.(lastPointer.clientX, lastPointer.clientY);
    if (hit && (!canvas.root.contains(hit) || hit.closest?.(SHORTCUT_UI_SELECTOR))) return null;
    return canvas.viewport.toWorld(lastPointer.clientX, lastPointer.clientY);
  }

  /**
   * Ctrl/Cmd+N creates directly at the pointer when the pointer is over a board. It never arms
   * the note-placement tool or opens a chooser; an off-board pointer just reports the board rule.
   */
  async function createShortcutNote() {
    const canvas = activeCanvas();
    if (!canvas?.root) return false;
    const point = shortcutPointer(canvas);
    if (!point) {
      ui.notifications?.warn(t("JN.Creation.OffBoard"));
      return false;
    }
    const privateView = host._currentView() === "private";
    if (privateView) {
      if (!host._privateWorkspace()?.page) return false;
    } else if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return false;
    }
    canvas.cancelNotePlacement?.();
    const result = privateView
      ? createToolbarPrivateNoteAt(point.x, point.y)
      : createToolbarNoteAt(point.x, point.y);
    return result === false ? false : result;
  }

  function createToolbarNoteAt(x, y) {
    const canvas = host._sharedCanvas();
    const boardId = boardForPoint(canvas?.layout?.subBoards, { x, y });
    if (!boardId) {
      ui.notifications?.warn(t("JN.Creation.OffBoard"));
      return false;
    }
    const choice = toolbarChoice();
    if (!choice) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return false;
    }
    return placeChoiceAt(choice, { x, y });
  }

  function createToolbarPrivateNoteAt(x, y) {
    const workspace = host._privateWorkspace();
    if (!workspace?.page) return false;
    const boardId = boardForPoint(workspace.workspace?.layout?.subBoards, { x, y });
    if (!boardId) {
      ui.notifications?.warn(t("JN.Creation.OffBoard"));
      return false;
    }
    const choice = toolbarChoice();
    if (!choice) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return false;
    }
    const topLeft = creationPlacementForEntry(choice.entry, { x, y });
    return workspace.createFromEntry(choice.entry, {
      x: topLeft.x,
      y: topLeft.y,
      strictPlacement: true,
      boardId,
      appearance: choice.appearance ?? null,
      bodyOverride: choice.bodyOverride ?? null
    });
  }

  async function createFromTemplate(templateId, { x, y }) {
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return null;
    }
    let creationAppearance;
    try {
      creationAppearance = noteCreationAppearance();
    } catch {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    const result = await createNoteFromMenu({
      templateId,
      x,
      y,
      clientSessionId,
      appearance: creationAppearance,
      creationTypeId: creationTypeIdForTemplate(templateId),
      requestId: creationRequestId(JSON.stringify(["menu", templateId, x, y, creationAppearance])),
      requestEditReply,
      onCreated: prepareCreationEdit()
    });
    finishCreation(result);
    if (!result.ok) {
      warnCreationFailure(result);
      return null;
    }
    return result;
  }

  /** Creates the effective default (ordinary note unless a personal look is starred). */
  async function createSelectedNote(position = null) {
    const choice = toolbarChoice();
    if (!choice?.entry) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    const spot = position ?? host._sharedCanvas().newCardPosition(220, 120);
    return createChoiceAt(choice, spot);
  }

  async function createSelectedPrivateNote() {
    const workspace = host._privateWorkspace();
    if (!workspace.page) return null;
    const choice = toolbarChoice();
    if (!choice?.entry) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    applyPrivateContext();
    const position = workspace.canvas.newCardPosition();
    return workspace.createFromEntry(choice.entry, {
      x: position.x,
      y: position.y,
      appearance: choice.appearance ?? null,
      bodyOverride: choice.bodyOverride ?? null
    });
  }

  let creationIntent = null;

  function cancelCreationEdit() {
    creationIntent?.abort();
    creationIntent = null;
  }

  function prepareCreationEdit() {
    cancelCreationEdit();
    creationIntent = new AbortController();
    const { signal } = creationIntent;
    return result => onNoteCreated(result, signal);
  }

  async function onNoteCreated(result, signal = null) {
    const noteId = result?.reply?.noteId;
    if (!noteId) return;
    const lease = result.reply.lease;
    const release = async () => {
      if (lease) await requestEditReply({ type: "endNoteEdit", noteId, lease }).catch(() => {});
    };
    if (result.reply.editUnavailable) {
      ui.notifications?.warn(t("JN.Direct.TextUnavailable"));
      await release();
      return;
    }
    const canvas = host._sharedCanvas();
    const activeBoard = () => !signal?.aborted && host._currentView() === "shared"
      && canvas.root.isConnected;
    if (!activeBoard()) {
      await release();
      return;
    }

    host._selectedNoteId = noteId;
    if (!canvas.cardEls.has(noteId)) host._refreshBoard();
    canvas.selection.setSelection([noteId], noteId);
    const plan = creationEditPlan(result);
    if (!plan.autoEdit) {
      await release();
      return;
    }

    const ready = await waitForCreationCard(canvas, noteId, { signal });
    const stillCurrent = () => activeBoard() && canvas.selectedNoteId === noteId;
    if (!ready || !stillCurrent()) {
      if (!ready && stillCurrent()) ui.notifications?.warn(t("JN.Creation.CardDelayed"));
      await release();
      return;
    }
    const opened = await host._beginEditing(noteId, null, result.note, plan.focus, plan.slot, stillCurrent);
    if (!opened?.ok) await release();
  }

  return {
    entries,
    presets,
    selectionData,
    selectionName,
    applyPrivateContext,
    setSelection,
    setDefaultEnabled,
    updateLabels,
    openPicker,
    openSelectionMenu,
    closeActiveMenu,
    noteCreationAppearance,
    appearance,
    canQuickCreate,
    openMenuAt,
    createFromTemplate,
    bind,
    dispose,
    beginToolbarPlacement,
    beginToolbarPrivatePlacement,
    createShortcutNote,
    cancelShortcutPlacement,
    createToolbarNoteAt,
    createToolbarPrivateNoteAt,
    createSelectedNote,
    createSelectedPrivateNote,
    onNoteCreated,
    prepareCreationEdit,
    cancelCreationEdit
  };
}
