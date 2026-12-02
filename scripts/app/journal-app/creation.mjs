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
import { requestEditReply } from "../../socket.mjs";
import { clientSessionId } from "../../edit-session.mjs";
import {
  creationEntryLabel, createNoteFromEntry, createNoteFromMenu, openCreationMenu,
  openCreationPicker, personalNotePresets, resolveCreationSelection
} from "../note-dialog.mjs";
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
  requestEditReply,
  onCreated
} = {}) {
  const model = quickCreateModel(query, { x, y, clientSessionId, appearance });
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
      return data.resolved.preset
        ? data.resolved.preset.label
        : creationEntryLabel(data.resolved.entry, t);
    }
    return host._creationSelection?.label
      ?? host._creationSelection?.id
      ?? "";
  }

  /** Publishes the current entries/presets/selection to the private workspace tooling. */
  function applyPrivateContext() {
    host._privateWorkspace()?.setCreationContext?.({
      entries: entries(),
      presets: presets(),
      selection: host._creationSelection,
      onSelect: next => setSelection(next)
    });
  }

  function setSelection(selection) {
    if (!selection || (selection.type !== "entry" && selection.type !== "preset")) return;
    const id = selection.type === "preset"
      ? String(selection.id ?? "")
      : normalizeCreationTypeId(selection.id);
    if (!id) return;
    host._creationSelection = Object.freeze({
      type: selection.type,
      id,
      ...(selection.label ? { label: String(selection.label) } : {})
    });
    applyPrivateContext();
    updateLabels();
  }

  /** Keeps the split main button's accessible name in step with the viewer choice. */
  function updateLabels() {
    const data = selectionData();
    const name = selectionName(data);
    const label = t("JN.Creation.ChooseType");
    for (const selector of [".journalinator-new", ".journalinator-private-new"]) {
      const button = host.element?.querySelector?.(selector);
      if (!button) continue;
      button.setAttribute("aria-label", label);
      if (game.tooltip) {
        button.dataset.tooltip = label;
        button.removeAttribute("title");
      } else {
        button.setAttribute("title", label);
      }
    }
  }

  function openPicker(anchor, { createOnSelect = false } = {}) {
    const data = selectionData();
    const menu = openCreationPicker({
      anchor,
      entries: data.entries,
      presets: data.presets,
      selection: host._creationSelection,
      t,
      onSelect: selection => {
        setSelection(selection);
        if (createOnSelect) void createSelectedNote();
      },
      onClose: () => anchor?.setAttribute?.("aria-expanded", "false")
    });
    anchor?.setAttribute?.("aria-expanded", "true");
    return menu;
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

  /** Opens the shared Blank/Document/Profile menu, anchored to a toolbar button or board point. */
  function openMenuAt(x, y, { clientX, clientY } = {}) {
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return null;
    }
    const canvas = host._sharedCanvas();
    const root = canvas.root;
    const rect = root.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    const screenX = Number.isFinite(clientX) && clientX
      ? clientX
      : rect.left + canvas.view.x + x * canvas.view.k;
    const screenY = Number.isFinite(clientY) && clientY
      ? clientY
      : rect.top + canvas.view.y + y * canvas.view.k;
    return openCreationMenu({
      clientX: screenX,
      clientY: screenY,
      t,
      onChoose: templateId => { void createFromTemplate(templateId, { x, y }); }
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
      requestEditReply,
      onCreated: created => onNoteCreated(created)
    });
    if (!result.ok) {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    return result;
  }

  /** Creates the viewer's chosen entry at the existing viewport-centered spot. */
  async function createSelectedNote() {
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return null;
    }
    const data = selectionData();
    if (!data.resolved.ok) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    let creationAppearance;
    try {
      creationAppearance = data.resolved.appearance ?? noteCreationAppearance();
    } catch {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    const position = host._sharedCanvas().newCardPosition(220, 120);
    const result = await createNoteFromEntry({
      entry: data.resolved.entry,
      x: position.x,
      y: position.y,
      clientSessionId,
      appearance: creationAppearance,
      bodyOverride: data.resolved.preset?.content ?? null,
      creationTypeId: data.resolved.entry.id,
      requestEditReply,
      onCreated: created => onNoteCreated(created)
    });
    if (!result.ok) {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    return result;
  }

  async function createSelectedPrivateNote() {
    const workspace = host._privateWorkspace();
    if (!workspace.page) return null;
    const data = selectionData();
    if (!data.resolved.ok) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    applyPrivateContext();
    const position = workspace.canvas.newCardPosition();
    return workspace.createFromEntry(data.resolved.entry, {
      x: position.x,
      y: position.y,
      appearance: data.resolved.appearance ?? null,
      bodyOverride: data.resolved.preset?.content ?? null
    });
  }

  async function onNoteCreated(result) {
    const noteId = result?.reply?.noteId;
    if (!noteId) return;
    host._selectedNoteId = noteId;
    // Every creation template opens in place. Document/Profile additionally select the
    // untouched title placeholder; Blank and quick-switcher notes start at the body caret.
    // `_beginEditing` closes any previous editor safely first.
    const plan = creationEditPlan(result);
    await host.render();
    if (!plan.autoEdit) return;
    await host._beginEditing(noteId, null, result.note, plan.focus, plan.slot);
  }

  return {
    entries,
    presets,
    selectionData,
    selectionName,
    applyPrivateContext,
    setSelection,
    updateLabels,
    openPicker,
    noteCreationAppearance,
    appearance,
    canQuickCreate,
    openMenuAt,
    createFromTemplate,
    createSelectedNote,
    createSelectedPrivateNote,
    onNoteCreated
  };
}
