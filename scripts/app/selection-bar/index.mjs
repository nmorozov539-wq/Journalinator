/**
 * Selected-note control column.
 *
 * A compact right-edge toolbar with one direct control per note action:
 * Auto, Material, Text, Effects, Add image, Stamp, History, Delete and
 * Save as preset. Edit, the combined Appearance popup, More, Send and Copy are
 * deliberately absent: editing is the existing double-click route and
 * send/copy remain on the top bar and keyboard shortcuts.
 *
 * This module composes the column from the model (signature/definitions), the
 * view (option DOM/labels/state), the popover controller and the bounded write
 * queue. The column owns DOM/local state only. Every mutation is a callback so
 * JournalApp can use the existing short lease, batch and permission paths.
 */

import {
  createDefinitionCache,
  createDefinitionLists,
  createSelectionSignature,
  definitionRevision,
  noteContextFor,
  resolveNoteAppearances
} from "./model.mjs";
import { createSelectionView } from "./render.mjs";
import { createWriteQueue } from "./write-queue.mjs";

export function createSelectionBar({
  t = key => key,
  onAddImage,
  onStamp,
  onSend,
  onHistory,
  onDelete,
  resolveNoteAppearance = null,
  onUpdateNoteAppearance = null,
  resolveEffectiveRendererId = null,
  onSetNoteRenderers = null,
  onSaveNotePreset = null,
  hasStoredNoteAppearance = null,
  definitions: definitionsSource = null,
  appearance: appearanceFacade = null
} = {}) {
  let definitionsProvider = definitionsSource;
  let facade = appearanceFacade;
  let effectiveRendererResolver = resolveEffectiveRendererId;
  let rendererBatchWriter = onSetNoteRenderers;
  let presetSaver = onSaveNotePreset;
  let storedAppearanceCheck = hasStoredNoteAppearance;

  const textFor = (key, fallback) => {
    let value = null;
    try { value = t?.(key); } catch { value = null; }
    return value && value !== key ? value : fallback;
  };

  const canonicalAvailable = () =>
    typeof resolveNoteAppearance === "function" && typeof onUpdateNoteAppearance === "function";

  let current = {
    ids: [], notes: [], lockedIds: [], readOnly: false, editingNoteId: null,
    signature: "none"
  };
  const getState = () => current;

  const definitionCache = createDefinitionCache(() => facade?.definitions ?? definitionsProvider);
  const definitionsFor = kind => definitionCache.for(kind);
  const signatureCache = createSelectionSignature({
    resolveNoteAppearance,
    getStoredAppearanceCheck: () => storedAppearanceCheck
  });
  const resolveNotes = () => resolveNoteAppearances(current.ids, resolveNoteAppearance);

  const { updateNote, updateNoteDeferred } = createWriteQueue({
    getState,
    canWrite: canonicalAvailable,
    noteContext: () => noteContextFor(current.notes),
    onUpdateNoteAppearance
  });

  const view = createSelectionView({
    t,
    textFor,
    getState,
    canonicalAvailable,
    getStoredAppearanceCheck: () => storedAppearanceCheck,
    resolveNotes,
    definitions: createDefinitionLists(definitionsFor),
    updateNote,
    updateNoteDeferred
  });

  const { element, notice, feedback, buttons } = view;
  const { auto, image, stamp, send, history, delete: remove, preset } = buttons;
  const doc = () => element.ownerDocument ?? globalThis.document;
  const getIds = () => current.ids;

  // --- Action handlers -------------------------------------------------------------------
  auto.addEventListener("click", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (auto.disabled) return;
    const appearances = resolveNotes();
    const allOn = appearances.length > 0
      && appearances.every(value => value?.rendererId === "journalinator:auto");
    let entries = [];
    if (!allOn) {
      entries = current.ids.map(noteId => ({ noteId, rendererId: "journalinator:auto" }));
    } else {
      // Freezing Auto must be all-or-nothing: a note whose effective renderer cannot be
      // resolved leaves the whole batch alone rather than freezing only a subset.
      let unresolved = false;
      for (const noteId of current.ids) {
        let rendererId = null;
        try { rendererId = effectiveRendererResolver?.(noteId) ?? null; } catch { rendererId = null; }
        if (typeof rendererId === "string" && rendererId) {
          entries.push({ noteId, rendererId });
        } else {
          unresolved = true;
        }
      }
      if (unresolved) {
        view.setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
        return;
      }
    }
    if (!entries.length) return;
    if (typeof rendererBatchWriter === "function") {
      try {
        const result = await rendererBatchWriter(entries);
        if (result === false) {
          view.setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
        } else {
          view.setFeedback("", "info");
        }
      } catch {
        view.setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
      }
      return;
    }
    // Compatibility fallback: one common renderer can still use the canonical bulk write.
    const renderers = [...new Set(entries.map(entry => entry.rendererId))];
    if (renderers.length === 1) updateNote({ rendererId: renderers[0] });
  });

  const onAction = callback => event => {
    event.preventDefault();
    event.stopPropagation();
    if (callback) callback(getIds());
  };

  image.addEventListener("click", onAction(ids => {
    if (!image.disabled) onAddImage?.(ids);
  }));
  stamp.addEventListener("click", onAction(ids => {
    if (!stamp.disabled) onStamp?.(ids, stamp);
  }));
  send.addEventListener("click", onAction(ids => {
    if (!send.disabled) onSend?.(ids.length === 1 ? ids[0] : null, send);
  }));
  history.addEventListener("click", onAction(ids => {
    if (!history.disabled) onHistory?.(ids[0]);
  }));
  remove.addEventListener("click", onAction(ids => {
    if (!remove.disabled) onDelete?.(ids);
  }));

  const promptPresetLabel = () => {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.prompt === "function") {
      try {
        const result = DialogV2.prompt({
          window: { title: textFor("JN.NoteControls.SavePresetTitle", "Save note appearance as preset") },
          content: `<label>${textFor("JN.NoteControls.PresetName", "Preset name")}
            <input type="text" name="value" autofocus maxlength="120"></label>
            <label><input type="checkbox" name="includeContent"> ${textFor("JN.NoteControls.IncludeContent", "Include content (note text only)")}</label>`,
          ok: {
            label: textFor("JN.Common.Save", "Save"),
            callback: (event, button) => ({
              label: button?.form?.elements?.value?.value ?? "",
              includeContent: !!button?.form?.elements?.includeContent?.checked
            })
          },
          rejectClose: false
        });
        return Promise.resolve(result).then(value => (
          typeof value === "string" ? { label: value, includeContent: false }
            : (value && typeof value.label === "string" ? value : null)
        ), () => null);
      } catch {
        return Promise.resolve(null);
      }
    }
    const win = doc().defaultView;
    if (typeof win?.prompt === "function") {
      try {
        const label = win.prompt(textFor("JN.NoteControls.PresetName", "Preset name"), "");
        return Promise.resolve(typeof label === "string" ? { label, includeContent: false } : null);
      } catch {
        return Promise.resolve(null);
      }
    }
    return Promise.resolve(null);
  };

  preset.addEventListener("click", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (preset.disabled) return;
    const ids = [...current.ids];
    if (ids.length !== 1) return;
    const choice = await promptPresetLabel();
    if (!choice?.label?.trim()) return;
    try {
      const result = typeof presetSaver === "function"
        ? await presetSaver(ids, choice.label.trim(), choice.includeContent) : false;
      if (result === true || result?.ok === true) {
        view.setFeedback(textFor("JN.NoteControls.PresetSaved", "Preset saved."), "success");
      } else {
        view.setFeedback(textFor("JN.NoteControls.PresetFailed", "The preset could not be saved."), "error");
      }
    } catch {
      view.setFeedback(textFor("JN.NoteControls.PresetFailed", "The preset could not be saved."), "error");
    }
  });

  const api = {
    element,
    notice,
    feedback,
    buttons: {
      auto, material: buttons.material, text: buttons.text, effects: buttons.effects,
      image, stamp, send, history, delete: remove, preset
    },
    update({ notes = [], lockedIds = [], readOnly = false, editingNoteId = null } = {}) {
      const definitionRev = String(definitionRevision(facade));
      const { ids, signature } = signatureCache.compute({
        notes, lockedIds, readOnly, editingNoteId, definitionRev
      });
      const changed = signature !== current.signature;
      current = { ids, notes, lockedIds, readOnly, editingNoteId, signature };
      element.dataset.noteId = ids.length === 1 ? ids[0] : "";
      if (!ids.length) {
        view.setOpen(null);
        element.hidden = true;
        return false;
      }
      element.hidden = false;
      // Pan/zoom and other geometry-only updates keep the same signature: no option DOM work.
      if (!changed) return true;
      definitionCache.reset();
      const focus = view.captureFocus();
      const scroll = view.captureScroll();
      view.renderCanonical();
      view.renderDisabled();
      view.restoreScroll(scroll);
      view.restoreFocus(focus);
      view.setFeedback("", "info");
      return true;
    },
    /** Connect the appearance facade used to list registered definitions. */
    setAppearance(appearance) {
      facade = appearance ?? null;
      definitionCache.reset();
      this.invalidateAppearance();
      view.renderCanonical();
      view.renderDisabled();
      return api;
    },
    /** The next update must re-resolve appearance (definition/settings/draft change). */
    invalidateAppearance() {
      signatureCache.invalidate();
      return api;
    },
    /** JournalApp adds the effective-renderer and preset callbacks after canvas construction. */
    configure(callbacks = {}) {
      definitionCache.reset();
      if (Object.hasOwn(callbacks, "resolveEffectiveRendererId")) {
        effectiveRendererResolver = callbacks.resolveEffectiveRendererId;
      }
      if (Object.hasOwn(callbacks, "onSetNoteRenderers")) {
        rendererBatchWriter = callbacks.onSetNoteRenderers;
      }
      if (Object.hasOwn(callbacks, "onSaveNotePreset")) {
        presetSaver = callbacks.onSaveNotePreset;
      }
      if (Object.hasOwn(callbacks, "hasStoredNoteAppearance")) {
        storedAppearanceCheck = callbacks.hasStoredNoteAppearance;
      }
      view.renderDisabled();
      return api;
    },
    /** The column is anchored by CSS to the canvas right edge; kept for the canvas call seam. */
    position() {},
    hide() {
      view.setOpen(null);
      element.hidden = true;
    },
    isOpen() {
      return view.isOpen();
    },
    getSelectedIds() {
      return [...current.ids];
    }
  };

  return api;
}

export default createSelectionBar;
