/**
 * Private-canvas adapter for the shared in-place `NoteEditor`.
 *
 * The private canvas uses exactly the same editor UI, parser, toolbar, recovery dialog and
 * autosave session as the shared canvas. What differs is the transport: T7a's
 * `createPrivateTransport` writes the owner's private workspace page under its `rev` CAS and a
 * per-tab local coordinator, with no GM lease, no socket preview and no shared activity.
 *
 * One `NoteEditor` instance is created per open note because its transport is bound to that
 * note. Each open owns one coordinator/editor pair; a single teardown path releases the
 * coordinator, disposes the session locally when needed, deactivates hooks and detaches the
 * DOM exactly once. The canvas card itself keeps its rotation and is never rebuilt while the
 * editor is mounted.
 */

import NoteEditor from "./editor.mjs";
import { createPickerImageDialog } from "./image-dialog.mjs";
import { DraftStore } from "../editor/drafts.mjs";
import { PrivateEditCoordinator, createPrivateTransport, registerPrivateCoordinator } from "../private/private-session.mjs";
import { privateStore } from "../store/private-store.mjs";
import { t } from "../i18n.mjs";

function origin() {
  try {
    return globalThis.location?.origin ?? "";
  } catch {
    return "";
  }
}

export default class PrivateNoteEditor {
  #instance = null;
  #openSeq = 0;

  /**
   * @param {Object} callbacks
   * @param {(id: string) => Object|null} callbacks.getNote
   * @param {() => Object|null} callbacks.getPage
   * @param {() => void} callbacks.reloadWorkspace Reload the page after a saved body/appearance.
   * @param {(info: Object) => void} [callbacks.onClosed]
   * @param {(status: Object) => void} [callbacks.onState]
   * @param {(info: Object) => void} [callbacks.onNoteChanged]
   */
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.root = document.createElement("div");
    this.root.className = "journalinator-editor-inner";
    this.noteId = null;
    this.editor = null;
    this.coordinator = null;
    this.transport = null;
  }

  mount(slot) {
    slot?.appendChild?.(this.root);
  }

  get isEditing() {
    return !!this.editor?.isEditing?.();
  }

  /** Page-backed reader used by the transport so another tab's confirmed write is visible. */
  #page() {
    const known = this.callbacks.getPage?.() ?? null;
    if (!known) return null;
    return privateStore.findById(known.id) ?? known;
  }

  #drafts() {
    try {
      return new DraftStore({
        origin: origin(),
        worldId: globalThis.game?.world?.id ?? "",
        userId: globalThis.game?.user?.id ?? "",
        canvasId: "private"
      });
    } catch {
      return null;
    }
  }

  /**
   * Opens one note on its card. Recovery is resolved by the shared editor before the local
   * coordinator acquires the note.
   *
   * @param {string} noteId
   * @param {{host?: HTMLElement, note?: Object, point?: {clientX: number, clientY: number}, focus?: string}} [options]
   */
  async open(noteId, { host = null, note = null, point = null, focus = null } = {}) {
    if (typeof noteId !== "string" || !noteId) return { ok: false, reason: "missing" };
    if (this.#instance && this.noteId === noteId && this.isEditing) {
      if (point) this.editor.focusAtPoint(point.clientX, point.clientY);
      else if (focus) this.focusDestination(focus);
      return { ok: true, type: "alreadyEditing" };
    }
    const openSeq = ++this.#openSeq;
    if (this.#instance) {
      const previous = await this.close();
      if (this.#openSeq !== openSeq) {
        return { ok: false, type: "error", reason: "replaced" };
      }
      if (this.#instance?.editor?.isEditing?.()) {
        // The previous close was vetoed (for example a rejected save); keep it mounted.
        return previous ?? { ok: false, type: "error", reason: "closeFailed" };
      }
    }

    const page = this.#page();
    const resolved = note ?? this.callbacks.getNote?.(noteId) ?? null;
    if (!page || !resolved) return { ok: false, reason: "missing" };

    const userId = globalThis.game?.user?.id ?? "";
    const coordinator = registerPrivateCoordinator(new PrivateEditCoordinator({
      worldId: globalThis.game?.world?.id ?? "",
      userId,
      workspacePageId: page.id,
      noteId
    }));
    let transport;
    try {
      transport = createPrivateTransport({
        privateStore,
        pageProvider: () => this.#page(),
        workspacePage: page,
        noteId,
        userId,
        coordinator
      });
    } catch (error) {
      this.#releaseCoordinator(coordinator);
      try { coordinator.dispose?.(); } catch { /* best effort */ }
      throw error;
    }

    const instance = {
      editor: null,
      coordinator,
      transport,
      noteId,
      cleaned: false,
      cleanupPromise: null
    };
    const editor = new NoteEditor({
      transport,
      drafts: this.#drafts(),
      imageDialog: typeof this.callbacks.imageDialog === "function"
        ? this.callbacks.imageDialog : createPickerImageDialog(),
      onState: status => {
        if (this.#instance !== instance) return;
        this.callbacks.onState?.(status);
      },
      onRequestEdit: id => {
        // A lost private lock is not retried automatically; the shared status offers Close and
        // Copy text, and reopening the note starts a fresh coordinator.
        if (this.#instance !== instance) return;
        this.callbacks.onRequestEdit?.(id);
      },
      onNoteChanged: info => {
        if (this.#instance !== instance) return;
        try {
          this.callbacks.reloadWorkspace?.();
        } catch (error) {
          console.error("Journalinator: private workspace reload failed", error);
        }
        this.callbacks.onNoteChanged?.(info);
      },
      onContentChange: info => {
        if (this.#instance !== instance) return;
        this.callbacks.onContentChange?.(info);
      },
      onClose: info => this.#handleEditorClosed(instance, info)
    });
    instance.editor = editor;

    this.#instance = instance;
    this.editor = editor;
    this.coordinator = coordinator;
    this.transport = transport;
    this.noteId = noteId;
    this.root.dataset.noteId = noteId;
    editor.activate();

    const result = await editor.open(noteId, { host: host ?? this.root, note: resolved });
    if (this.#instance !== instance) {
      // This open was replaced or unwound while awaiting recovery/transport. Tear down only
      // its own instance and never mutate the newer editor's public state or callbacks.
      if (!instance.cleaned) {
        try { editor.discard?.({ reason: "openReplaced" }); } catch (error) {
          console.error("Journalinator: private editor stale open cleanup failed", error);
        }
        await this.#teardown(instance);
      }
      return result?.ok
        ? { ok: false, type: "error", reason: "replaced" }
        : (result ?? { ok: false, reason: "openFailed" });
    }
    if (!result?.ok) {
      if (result?.type === "noteEditDenied") {
        ui.notifications?.warn(t("JN.Lock.LockedAction"));
      }
      try { editor.discard?.({ reason: "openFailed" }); } catch (error) {
        console.error("Journalinator: private editor failed-open cleanup failed", error);
      }
      await this.#teardown(instance);
      return result ?? { ok: false, reason: "openFailed" };
    }
    if (point && Number.isFinite(point.clientX) && Number.isFinite(point.clientY)) {
      editor.focusAtPoint(point.clientX, point.clientY);
    } else if (focus) {
      this.focusDestination(focus);
    }
    return result;
  }

  #handleEditorClosed(instance, info) {
    const wasCurrent = this.#instance === instance;
    const closedNoteId = info?.noteId ?? instance?.noteId ?? null;
    this.#teardown(instance);
    if (wasCurrent) {
      this.callbacks.onClosed?.({ ...info, noteId: closedNoteId });
    }
  }

  #releaseCoordinator(coordinator) {
    if (!coordinator) return;
    let held = true;
    try {
      if (typeof coordinator.state === "function") {
        const state = coordinator.state();
        held = !state || state.lock?.sessionId === coordinator.sessionId;
      }
    } catch {
      held = true;
    }
    if (!held) return;
    try { coordinator.release?.(); } catch { /* the lock may already be released */ }
  }

  /** The one owner of per-open teardown; safe to call repeatedly for the same instance. */
  #teardown(instance) {
    if (!instance) return Promise.resolve();
    if (instance.cleaned) return instance.cleanupPromise ?? Promise.resolve();
    instance.cleaned = true;
    const { editor, coordinator } = instance;
    this.#releaseCoordinator(coordinator);
    try {
      coordinator?.dispose?.();
    } catch (error) {
      console.error("Journalinator: private coordinator cleanup failed", error);
    }
    let cleanup;
    try {
      cleanup = Promise.resolve(editor?.deactivate?.()).catch(error => {
        console.error("Journalinator: private editor cleanup failed", error);
      });
    } catch (error) {
      console.error("Journalinator: private editor cleanup failed", error);
      cleanup = Promise.resolve();
    }
    instance.cleanupPromise = cleanup;
    if (this.#instance === instance) {
      this.#instance = null;
      this.editor = null;
      this.coordinator = null;
      this.transport = null;
      this.noteId = null;
      this.root.dataset.noteId = "";
    }
    return cleanup;
  }

  focusDestination(focus) {
    const root = this.editor?.root;
    const textarea = root?.querySelector?.("textarea.jn-source-input");
    if (!textarea) return false;
    const value = textarea.value ?? "";
    let caret = 0;
    if (focus === "after-title-marker") {
      const end = value.indexOf("\n");
      const first = end < 0 ? value : value.slice(0, end);
      const match = /^( {0,3}#{1,6})(?:[ \t]+)?/.exec(first);
      caret = match ? Math.min(match[0].length, value.length) : 0;
    }
    if (root?.dataset?.editorMode === "visual" && this.editor?._imageEditor?._focusDescriptor) {
      this.editor._imageEditor._focusDescriptor({ kind: "body", offset: caret });
      return true;
    }
    try {
      textarea.focus({ preventScroll: true });
    } catch {
      textarea.focus();
    }
    textarea.setSelectionRange(caret, caret);
    return true;
  }

  /** Re-renders chrome/status after the workspace reloads. */
  render() {
    this.editor?.render?.();
    return this;
  }

  /** Flushes and releases the shared editor session; a vetoed close stays mounted for retry. */
  async close() {
    const instance = this.#instance;
    if (!instance) return { ok: true, type: "closed", released: false };
    const editor = instance.editor;
    if (!editor) {
      await this.#teardown(instance);
      return { ok: true, type: "closed", released: false };
    }
    let result;
    try {
      result = await editor.close({ reason: "done" });
    } catch (error) {
      console.error("Journalinator: private editor close failed", error);
      result = { ok: false, type: "error", reason: "closeFailed" };
    }
    if (instance.cleaned) {
      await (instance.cleanupPromise ?? Promise.resolve());
      return result;
    }
    if (!editor.isEditing()) {
      // Ended without an onClose callback (for example before any session was created).
      await this.#teardown(instance);
    }
    return result;
  }

  /**
   * Local-only page-loss teardown: preserves the recovery draft, releases the local lock and
   * never writes to the removed page or waits on a save.
   */
  discard({ reason = "pageRemoved" } = {}) {
    const instance = this.#instance;
    if (!instance) return { ok: true, type: "closed", released: false };
    let result = { ok: true, type: "closed", released: false };
    try {
      result = instance.editor?.discard?.({ reason }) ?? result;
    } catch (error) {
      console.error("Journalinator: private editor discard failed", error);
    }
    this.#teardown(instance);
    return result;
  }

  detach() {
    this.root.remove();
  }

  async destroy() {
    const instance = this.#instance;
    let result = { ok: true, type: "closed", released: false };
    try {
      result = await this.close();
    } catch (error) {
      console.error("Journalinator: private editor close failed", error);
      result = { ok: false, type: "error", reason: "closeFailed" };
    }
    if (instance && !instance.cleaned) {
      // A vetoed/failed close must still release the lock and preserve the draft on app close.
      try {
        instance.editor?.discard?.({ reason: "destroy" });
      } catch (error) {
        console.error("Journalinator: private editor destroy cleanup failed", error);
      }
      await this.#teardown(instance);
    } else if (instance) {
      await (instance.cleanupPromise ?? Promise.resolve());
    }
    this.detach();
    this.root.replaceChildren();
    return result;
  }
}
