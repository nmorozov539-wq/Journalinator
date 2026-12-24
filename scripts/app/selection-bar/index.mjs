/**
 * Selected-note control column.
 *
 * Rendering, Text, Layer and actions form the visible direct column. Material,
 * Effects and Save as preset stay built under the hood for future customization.
 * Secondary actions remain available below it. Editing keeps the same Markdown source
 * and cosmetic writes borrow the active session lease through the host.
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
  onStamp,
  onAddImage,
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
  appearance: appearanceFacade = null,
  layerController = null,
  onPopoverChange = null
} = {}) {
  let definitionsProvider = definitionsSource;
  let facade = appearanceFacade;
  let effectiveRendererResolver = resolveEffectiveRendererId;
  let rendererBatchWriter = onSetNoteRenderers;
  let presetSaver = onSaveNotePreset;
  let storedAppearanceCheck = hasStoredNoteAppearance;
  let layers = layerController;
  let popoverObserver = onPopoverChange;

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

  const { updateNote, updateNoteDeferred, finishAdjustment, runAction } = createWriteQueue({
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
    updateNoteDeferred,
    rendererDefinitions: () => definitionsFor("note-renderer"),
    effectiveRenderer: id => (typeof effectiveRendererResolver === "function"
      ? (effectiveRendererResolver(id) ?? null) : "journalinator:plain"),
    layerController: layers,
    onPopoverChange: state => popoverObserver?.(state)
  });

  const { element, notice, feedback, buttons } = view;
  element.addEventListener("change", finishAdjustment);
  const { auto, stamp, send, history, delete: remove, preset } = buttons;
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
        finishAdjustment();
        const result = await runAction(() => rendererBatchWriter(entries));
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
    else view.setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
  });

  const onAction = callback => event => {
    event.preventDefault();
    event.stopPropagation();
    if (callback) callback(getIds());
  };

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

  buttons.presetSave.addEventListener("click", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (preset.disabled) return;
    const ids = [...current.ids];
    if (ids.length !== 1) return;
    const choice = view.presetChoice();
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
      auto, type: buttons.type, material: buttons.material, text: buttons.text, effects: buttons.effects,
      ...(buttons.layer ? { layer: buttons.layer } : {}),
      stamp, send, history, delete: remove, preset
    },
    update({ notes = [], lockedIds = [], readOnly = false, editingNoteId = null } = {}) {
      const definitionRev = String(definitionRevision(facade));
      const { ids, signature } = signatureCache.compute({
        notes, lockedIds, readOnly, editingNoteId, definitionRev
      });
      const changed = signature !== current.signature;
      if (ids.join("\0") !== current.ids.join("\0")) { finishAdjustment(); view.setOpen(null); }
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
      if (Object.hasOwn(callbacks, "layerController")) layers = callbacks.layerController;
      if (Object.hasOwn(callbacks, "onPopoverChange")) popoverObserver = callbacks.onPopoverChange;
      view.renderDisabled();
      return api;
    },
    /** The column is anchored by CSS to the canvas right edge; kept for the canvas call seam. */
    position() { element.dispatchEvent(new (doc().defaultView.Event)("jn-inspector-change", { bubbles: true })); },
    hide() {
      finishAdjustment();
      view.setOpen(null);
      element.hidden = true;
    },
    collapseSections() { view.setOpen(null); },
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
