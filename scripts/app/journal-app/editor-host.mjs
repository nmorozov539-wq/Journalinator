/**
 * Journal app shared editor host.
 *
 * Owns the shared NoteEditor mounting/chrome/focus/close cycle, note and selection lookups,
 * lock/writability checks, the short whole-note lease helper, card resize/auto-size clamping,
 * outside-editor task toggles and the Camera+ quick image flow. The controller reads the host's
 * documented seams (`_currentView`, `_sharedCanvas`, `_privateWorkspace`, `_sharedEditor`,
 * `_syncSelectionControls`, `_resumeDeferredShellRender`) and never touches another module's
 * private class fields.
 */
import { t } from "../../i18n.mjs";
import { requestEditReply, requestWrite } from "../../socket.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { clientSessionId, getNoteEditor, nextSaveSequence } from "../../edit-session.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { toggleTaskListItem } from "../../markdown.mjs";
import { imageInsertionForBody, pickImageAsset } from "../image-dialog.mjs";
import { directModeWritable } from "../../store/direct-permissions.mjs";
import { isDirectWriteMode } from "../../store/write-mode.mjs";

export function createEditorHost(host) {
  const pendingImageAdds = new Map();

  function noteFor(noteId) {
    return notesStore.getNote(noteId);
  }

  function noteRecord(noteId) {
    if (host._currentView() === "private") return host._privateWorkspace()?.getNote?.(noteId) ?? null;
    return notesStore.getNote(noteId);
  }

  function noteLocked(noteId) {
    return host._sharedCanvas().isNoteLocked?.(noteId) === true;
  }

  function selectionNoteLocked(noteId) {
    const canvas = host._currentView() === "private"
      ? host._privateWorkspace()?.canvas : host._sharedCanvas();
    return canvas?.isNoteLocked?.(noteId) === true;
  }

  /** Shared writes need a current schema and either direct-mode grants or an active GM. */
  function sharedWritable() {
    if (!notesStore.getSchemaStatus().current) return false;
    if (isDirectWriteMode()) return directModeWritable();
    return !!game.users?.activeGM;
  }

  function warnIncompatible() {
    ui.notifications?.warn(t("JN.Notices.Incompatible"));
  }

  function warnLocked(noteId = null) {
    const name = isDirectWriteMode() && noteId ? getNoteEditor(noteId)?.userName : "";
    ui.notifications?.warn(name
      ? t("JN.Lock.Editing", { name }) : t("JN.Lock.LockedAction"));
  }

  /**
   * Acquisition for one revisioned helper write (task toggle, appearance, layout). The lease is
   * always released in `finally`, even when the save is rejected or the transport disappears.
   */
  async function withShortLease(noteId, action) {
    if (!notesStore.getSchemaStatus().current) {
      warnIncompatible();
      return null;
    }
    if (noteLocked(noteId)) {
      warnLocked(noteId);
      return null;
    }
    let grant;
    try {
      grant = await requestEditReply({
        type: "beginNoteEdit", noteId, clientSessionId
      });
    } catch (error) {
      console.error("Journalinator: could not acquire edit lease", error);
      grant = null;
    }
    if (!grant || grant.type !== "noteEditGranted" || !grant.lease) {
      if (grant?.type === "noteEditDenied") warnLocked();
      return null;
    }
    try {
      return await action(grant.lease, grant);
    } finally {
      try {
        await requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
      } catch (error) {
        // The lease expires on its own; bookkeeping must never mask the action result.
        console.error("Journalinator: could not release short edit lease", error);
      }
    }
  }

  /** True while the world setting enables pins (a missing setting means enabled). */
  function pinsEnabled() {
    try {
      return game.settings?.get?.("fvtt-journalinator", "pinsEnabled") !== false;
    } catch {
      return true;
    }
  }

  /**
   * Mounts the single shared NoteEditor on the card paper. The card keeps its rotation; the
   * editor toolbar/status are screen-space overlays owned by CSS.
   */
  async function beginEditing(noteId, point = null, noteOverride = null, focus = null, slot = null, canOpen = null) {
    if (!noteId || (canOpen && !canOpen())) return { ok: false };
    if (host._currentView() !== "shared") return { ok: false };
    if (!sharedWritable()) {
      if (!notesStore.getSchemaStatus().current) warnIncompatible();
      else if (isDirectWriteMode()) ui.notifications?.warn(t("JN.Direct.NotConfigured"));
      else if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else warnIncompatible();
      return { ok: false };
    }
    if (noteLocked(noteId)) {
      warnLocked(noteId);
      return { ok: false };
    }
    const editor = host._sharedEditor();
    const canvas = host._sharedCanvas();
    // A placeholder click/double-click can arrive twice. Keep the already-open editor,
    // caret point and lease instead of closing and reopening the same note.
    if (editor.isEditing() && editor.noteId === noteId) {
      if (slot) editor.selectPlaceholder(slot);
      else if (point && Number.isFinite(point.clientX) && Number.isFinite(point.clientY)) {
        editor.focusAtPoint(point.clientX, point.clientY);
      } else if (focus) {
        focusEditorDestination(focus);
      }
      host._syncSelectionControls();
      return { ok: true, type: "alreadyEditing" };
    }
    if (editor.isEditing()) {
      await editor.close({ reason: "switch" });
    }
    if (canOpen && !canOpen()) return { ok: false };
    const note = noteOverride ?? noteFor(noteId);
    if (!note || note.system?.deleted) return { ok: false };
    const card = canvas.cardEls.get(noteId);
    if (!card) return { ok: false };
    host._selectedNoteId = noteId;
    canvas.setEditingNote(noteId);
    card.classList.add("jn-editing");
    const result = await editor.open(noteId, { host: card, note });
    if (!result?.ok) {
      if (result?.reason === "locked") {
        ui.notifications?.warn(result.editorName
          ? t("JN.Lock.Editing", { name: result.editorName })
          : t("JN.Lock.LockedAction"));
      }
      // A timeout/denial can leave a mounted nonterminal session whose lease was never
      // acquired. Close it now (flushing any recovered/typed draft) so the host does not
      // keep claiming a successful edit and the next attempt can acquire a real lease.
      try {
        await editor.close({ reason: "acquireFailed" });
      } catch (error) {
        console.error("Journalinator: failed edit acquisition cleanup failed", error);
      }
      canvas.setEditingNote(null);
      card.classList.remove("jn-editing");
      host._syncSelectionControls();
      return result;
    }
    if (slot && editor.selectPlaceholder(slot)) {
      // The placeholder text is selected for replacement.
    } else if (point && Number.isFinite(point.clientX) && Number.isFinite(point.clientY)) {
      editor.focusAtPoint(point.clientX, point.clientY);
    } else if (focus) {
      focusEditorDestination(focus);
    }
    placeEditorChrome(noteId);
    host._syncSelectionControls();
    return result;
  }

  /** Toolbar sits 12 px above the paper unless that would leave the canvas viewport. */
  function placeEditorChrome(noteId) {
    const card = host._sharedCanvas().cardEls.get(noteId);
    const editor = host._sharedEditor();
    const toolbar = editor.root?.querySelector?.(".jn-editor-toolbar");
    if (!card || !toolbar) return;
    const rootRect = host._sharedCanvas().root.getBoundingClientRect?.() ?? { top: 0 };
    const toolbarRect = toolbar.getBoundingClientRect?.() ?? { top: 0 };
    editor.root.classList.toggle("jn-toolbar-below",
      toolbarRect.top < (rootRect.top ?? 0) + 8);
  }

  function focusEditorDestination(focus) {
    const textarea = host._sharedEditor().root?.querySelector?.("textarea.jn-source-input");
    if (!textarea) return;
    const value = textarea.value ?? "";
    let caret = 0;
    if (focus === "after-title-marker") {
      const end = value.indexOf("\n");
      const first = end < 0 ? value : value.slice(0, end);
      const match = /^( {0,3}#{1,6})(?:[ \t]+)?/.exec(first);
      caret = match ? Math.min(match[0].length, value.length) : 0;
    }
    try {
      textarea.focus({ preventScroll: true });
    } catch {
      textarea.focus();
    }
    textarea.setSelectionRange(caret, caret);
  }

  function onEditorClosed(noteId) {
    const editor = host._sharedEditor();
    const canvas = host._sharedCanvas();
    editor.detach();
    canvas.setEditingNote(null);
    const card = canvas.cardEls.get(noteId);
    card?.classList.remove("jn-editing");
    if (host._currentView() === "shared" && canvas.root.isConnected) {
      canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    }
    host._syncSelectionControls();
    host._resumeDeferredShellRender();
  }

  /** One revisioned task-toggle write outside the editor, under a short whole-note lease. */
  async function toggleTask(noteId, index) {
    if (!notesStore.getSchemaStatus().current) return warnIncompatible();
    if (noteLocked(noteId)) return warnLocked(noteId);
    const note = noteFor(noteId);
    if (!note) return;
    const body = toggleTaskListItem(note.system.body ?? "", index);
    if (typeof body !== "string") return;
    const result = await withShortLease(noteId, (lease, grant) => requestEditReply({
      type: "saveNoteBody",
      noteId,
      lease,
      sequence: nextSaveSequence(grant),
      baseRevision: Number.isInteger(grant.revision) ? grant.revision : (note.system.revision ?? 0),
      body,
      geometry: null,
      eventIds: []
    }));
    if (result?.type === "noteSaveAck") host.render();
  }

  function clampWidth(value) {
    const width = Number(value);
    return Number.isFinite(width) ? Math.max(160, Math.min(800, Math.round(width))) : 300;
  }

  function clampHeight(value) {
    const height = Number(value);
    return Number.isFinite(height) ? Math.max(80, Math.min(1600, Math.round(height))) : 120;
  }

  function resizeCard(noteId, width, height) {
    if (!notesStore.getSchemaStatus().current) return warnIncompatible();
    if (noteLocked(noteId)) return warnLocked(noteId);
    const card = notesStore.getLayout()?.cards?.[noteId];
    if (!card) return;
    const nextWidth = clampWidth(width);
    const nextHeight = clampHeight(height);
    return requestWrite({
      type: "setCardSizing",
      noteId,
      sizing: { mode: "manual", width: nextWidth, minHeight: nextHeight }
    });
  }

  function autoSizeNotes(ids) {
    if (!notesStore.getSchemaStatus().current) {
      warnIncompatible();
      return Promise.resolve(false);
    }
    const requested = Array.isArray(ids) ? ids : [];
    if (requested.some(noteId => noteLocked(noteId))) {
      warnLocked();
      return Promise.resolve(false);
    }
    const cards = notesStore.getLayout()?.cards ?? {};
    const writes = [];
    for (const noteId of requested) {
      const card = cards[noteId];
      if (!card) continue;
      writes.push(requestWrite({
        type: "setCardSizing",
        noteId,
        sizing: { mode: "auto", width: null, minHeight: null }
      }));
    }
    return Promise.allSettled(writes);
  }

  /** Camera+ token-art picker seam; unavailable hosts fail closed without FilePicker fallback. */
  async function pickCameraArt() {
    if (typeof host._pickTokenArt !== "function") return null;
    try {
      const picked = await host._pickTokenArt();
      return typeof picked === "string" && picked.trim() ? picked : null;
    } catch {
      return null;
    }
  }

  /** Camera+ : pick one visible token's verified art path, then use the normal image path. */
  function addImageNote(ids) {
    const noteId = Array.isArray(ids) ? ids[0] : ids;
    if (!noteId) return Promise.resolve(false);
    if (pendingImageAdds.has(noteId)) return pendingImageAdds.get(noteId);
    const task = performAddImageNote(noteId);
    pendingImageAdds.set(noteId, task);
    const clear = () => {
      if (pendingImageAdds.get(noteId) === task) pendingImageAdds.delete(noteId);
    };
    task.then(clear, clear);
    return task;
  }

  async function performAddImageNote(noteId) {
    const editor = host._sharedEditor();
    if (editor.isEditing() && editor.noteId === noteId) {
      const asset = await pickImageAsset({ pick: pickCameraArt });
      if (!asset?.src) return false;
      // The asynchronous scene picker must not insert into a closed/switched/replaced editor
      // or into a session that lost write authority while the picker was open.
      if (host._currentView?.() !== "shared" || !sharedWritable()
          || host._sharedEditor?.() !== editor
          || !editor.isEditing() || editor.noteId !== noteId) return false;
      return editor.insertImageAsset(asset.src);
    }
    if (!notesStore.getSchemaStatus().current) {
      warnIncompatible();
      return false;
    }
    if (host._sharedCanvas().readOnly) return false;
    if (noteLocked(noteId)) {
      warnLocked();
      return false;
    }
    if (!noteFor(noteId)) return false;
    const asset = await pickImageAsset({ pick: pickCameraArt });
    if (!asset?.src) return false;
    // Revalidate after the picker can wait indefinitely; the lease grant supplies the fresh
    // body/layout/template/revision used for insertion so a peer edit cannot be overwritten
    // with a snapshot captured before the picker opened.
    if (host._currentView?.() !== "shared" || !sharedWritable()) return false;
    if (!notesStore.getSchemaStatus().current) {
      warnIncompatible();
      return false;
    }
    if (host._sharedCanvas().readOnly) return false;
    if (!noteFor(noteId)) return false;
    let attempted = false;
    let saved = false;
    await withShortLease(noteId, async (lease, grant) => {
      const current = noteFor(noteId);
      const body = typeof grant?.body === "string"
        ? grant.body
        : (typeof current?.system?.body === "string" ? current.system.body : "");
      const selectedLayout = (grant?.layout ?? current?.system?.layout) === "profile"
        ? "profile" : "plain";
      const template = normalizeTemplateMeta(grant?.template ?? current?.system?.template);
      const insertion = imageInsertionForBody(body, asset.markdown, {
        selectedLayout, template
      });
      if (!insertion || insertion.body === body) return null;
      attempted = true;
      const reply = await requestEditReply({
        type: "saveNoteBody",
        noteId,
        lease,
        sequence: nextSaveSequence(grant),
        baseRevision: Number.isInteger(grant?.revision)
          ? grant.revision : (current?.system?.revision ?? 0),
        body: insertion.body,
        geometry: null,
        eventIds: [],
        template
      });
      saved = reply?.type === "noteSaveAck";
      return reply;
    });
    if (saved) {
      if (host._currentView() === "shared" && host._sharedCanvas().root.isConnected) {
        host._sharedCanvas().update(notesStore.getAllNotes(), notesStore.getLayout());
      }
      return true;
    }
    if (attempted) ui.notifications?.warn(t("JN.Editor.Status.SaveFailed"));
    return false;
  }

  /** Internal seam retained from the original façade; selection changes rerender the shell. */
  function select(noteId) {
    if (!noteId) return;
    host._selectedNoteId = noteId;
    host.render();
  }

  return {
    noteFor,
    noteRecord,
    noteLocked,
    selectionNoteLocked,
    sharedWritable,
    warnIncompatible,
    warnLocked,
    withShortLease,
    pinsEnabled,
    beginEditing,
    placeEditorChrome,
    focusEditorDestination,
    onEditorClosed,
    toggleTask,
    clampWidth,
    clampHeight,
    resizeCard,
    autoSizeNotes,
    addImageNote,
    select
  };
}
