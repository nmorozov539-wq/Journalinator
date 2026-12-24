/**
 * Journal app undo, clipboard, delete and history flows.
 *
 * Routes independent canvas histories, delete acknowledgements, shared copy/paste/delete
 * commands, pin delete confirmations, the global canvas shortcut handler (copy/paste/Delete/
 * Ctrl+Z/Redo), the trash dialog, the history dialog bridge and the small text prompt used by label
 * edits. The controller reads the host's documented seams (`_currentView`, `_sharedCanvas`, `_privateWorkspace`, `_noteFor`,
 * `_noteLocked`, `_sharedWritable`, `_warnIncompatible`, `_warnLocked`) and never touches
 * another module's private class fields. In direct mode the shared-canvas stack is the per-user
 * local history from `direct-history.mjs`; relay and private histories are unchanged.
 */
import { withCanvasHistoryGroup } from "../../canvas-history.mjs";
import { t } from "../../i18n.mjs";
import {
  requestEditReply, requestWrite, requestWriteApplied
} from "../../socket.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { clientSessionId, gmEpoch } from "../../edit-session.mjs";
import { directEditBlocked } from "../../socket/direct-editor.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { creationTypeIdForTemplate } from "../creation-registry.mjs";
import { openHistoryDialog } from "../history-dialog.mjs";
import { listDirectHistory, recordDirectPreRestore } from "../../direct-note-history.mjs";
import { noteMatchesQuery, noteSearchLabel, noteSecondaryExcerpt } from "../note-search.mjs";
import { resolveSkin } from "../../skins/registry.mjs";
import { boardMembers, planBoardAction, validBoard } from "../../visual-boards.mjs";
import { boardRejectionNoticeKey } from "../board-notices.mjs";
import {
  createRestoreDestinationControl, restoreFailureNoticeKey
} from "../restore-destination.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { isDirectWriteMode } from "../../store/write-mode.mjs";
import { getContainerIds } from "../../store/containers.mjs";
import {
  directHistoryState, replayDirectHistory, subscribeDirectHistory
} from "../../direct-history.mjs";

/** Keyboard shortcuts must never replace the browser/editor's native typing behaviour. */
export function isTextEntryTarget(target) {
  return !!target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])");
}

/** Keyboard paste must read the clipboard that belongs to the active view. */
export function activeClipboardEntries(view, sharedClipboard = [], privateClipboard = []) {
  return view === "private" ? privateClipboard : sharedClipboard;
}

/** Optional creation provenance for a note, never inferred from renderer or Auto output. */
function noteCreationTypeId(note) {
  return normalizeCreationTypeId(note?.creationTypeId)
    ?? normalizeCreationTypeId(note?.system?.creationTypeId)
    ?? creationTypeIdForTemplate(note?.system?.template ?? note?.template);
}

/** Internal clipboard entry: current v2 content only, never title/blocks/identity. */
export function clipboardEntryForNote(note) {
  const system = note?.system ?? {};
  const creationTypeId = noteCreationTypeId(note);
  return {
    body: typeof system.body === "string" ? system.body : "",
    layout: system.layout === "profile" ? "profile" : "plain",
    skin: resolveSkin(note),
    template: normalizeTemplateMeta(system.template),
    ...(creationTypeId ? { creationTypeId } : {}),
    ...(system.appearance && typeof system.appearance === "object"
      ? { appearance: JSON.parse(JSON.stringify(system.appearance)) } : {})
  };
}

/** `pasteNote` protocol message; the active GM allocates fresh ids. */
export function clipboardPasteMessage(entry, { x = 0, y = 0 } = {}) {
  const creationTypeId = noteCreationTypeId(entry);
  return {
    type: "pasteNote",
    body: typeof entry?.body === "string" ? entry.body : "",
    layout: entry?.layout === "profile" ? "profile" : "plain",
    skin: entry?.skin ?? resolveSkin({}),
    template: normalizeTemplateMeta(entry?.template),
    ...(creationTypeId ? { creationTypeId } : {}),
    ...(entry?.appearance && typeof entry.appearance === "object"
      ? { appearance: JSON.parse(JSON.stringify(entry.appearance)) } : {}),
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0
  };
}

/** Derived trash row model: label/excerpt plus deletion author and date, never the page name. */
export function trashRowModel(note, { t = (key, data) => (data ? key : key), users = game.users } = {}) {
  const deleted = note?.system?.deleted;
  const by = deleted?.by ? users?.get?.(deleted.by)?.name ?? t("JN.Common.Unknown") : "";
  const date = Number.isFinite(deleted?.at)
    ? new Date(deleted.at).toLocaleString(game.i18n?.lang || undefined)
    : "";
  let text = t("JN.Trash.MetadataUnknown");
  if (by && date) {
    text = deleted.by === game.user?.id
      ? t("JN.Trash.DeletedByYouAt", { date })
      : t("JN.Trash.DeletedMeta", { name: by, date });
  } else if (by) {
    text = t("JN.Trash.DeletedBy", { name: by });
  } else if (date) {
    text = t("JN.Trash.DeletedDate", { date });
  }
  return {
    label: noteSearchLabel(note),
    excerpt: noteSecondaryExcerpt(note),
    deletedBy: by,
    deletedAt: Number.isFinite(deleted?.at) ? deleted.at : 0,
    metadata: text
  };
}

/** Resolves a copy selection, refusing the whole action when any note is remote-locked. */
export function collectCopyableNotes(notes, ids, isLocked = () => false) {
  const requested = [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === "string" && id))];
  if (requested.some(id => isLocked(id))) return { blocked: true, notes: [] };
  const byId = new Map((Array.isArray(notes) ? notes : []).map(note => [note?._id ?? note?.id, note]));
  return {
    blocked: false,
    notes: requested.map(id => byId.get(id)).filter(note => note && !note.system?.deleted)
  };
}

async function promptTextDialog(title, initial) {
  return foundry.applications.api.DialogV2.prompt({
    window: { title },
    modal: true,
    content: `<input type="text" name="value" autofocus value="${foundry.utils.escapeHTML(initial)}">`,
    render: (_event, dialog) => {
      const input = dialog.element.querySelector('input[name="value"]');
      input?.focus();
      input?.select();
    },
    ok: {
      label: t("JN.Common.OK"),
      callback: (event, button) => button.form.elements.value.value.trim()
    },
    rejectClose: false
  });
}

export function createUndoController(host) {
  let sharedState = { canUndo: false, canRedo: false, busy: false };
  let historyAuthority = null;
  const clipboard = [];
  let unsubscribeDirectHistory = null;
  // Batch notices wait for every delete acknowledgement. The authority records canvas history
  // after persistence, so rejected/rolled-back writes create neither a notice nor a history step.
  const pendingDeleteAcks = new Map();
  let historyDialog = null;
  let historyHandler = null;
  let trashPromise = null;
  let trashDialog = null;
  let deleteConfirmPending = false;
  let onGlobalKeydown = null;

  // Direct-mode writes arrive from many canvas controls, not only this controller, so subscribe
  // at construction. `syncButtons` is a hoisted declaration and tolerates a not-yet-rendered app.
  unsubscribeDirectHistory = subscribeDirectHistory(() => syncButtons());

  /** T9 owns the history modal; expose one wiring point without building it here. */
  function setHistoryHandler(handler) {
    historyHandler = typeof handler === "function" ? handler : null;
  }

  function openHistory(noteId) {
    if (historyHandler) return historyHandler(noteId);
    const note = host._noteFor(noteId);
    if (!note) return null;
    historyDialog?.close?.();
    const dialog = openHistoryDialog({
      noteId,
      note,
      ...(isDirectWriteMode() ? {
        list: listDirectHistory,
        recordPreRestore: recordDirectPreRestore
      } : {}),
      requestEditReply,
      clientSessionId,
      isLocked: () => host._noteLocked(noteId),
      notify: (level, message) => ui.notifications?.[level]?.(message),
      onRestored: () => {
        if (host._currentView() === "shared" && host._sharedCanvas().root.isConnected) host.render();
      },
      t
    });
    historyDialog = dialog;
    return dialog;
  }

  function closeHistory() {
    historyDialog?.close?.();
    historyDialog = null;
  }

  /** Clipboard payload is the current v2 content only. */
  function copyNotes(ids) {
    const { blocked, notes } = collectCopyableNotes(
      notesStore.getAllNotes(),
      ids,
      id => host._sharedCanvas().isNoteLocked?.(id) === true
    );
    if (blocked) {
      host._warnLocked();
      return false;
    }
    if (!notes.length) return false;
    clipboard.length = 0;
    clipboard.push(...notes.map(clipboardEntryForNote));
    ui.notifications?.info(t("JN.Clipboard.Copied", { count: clipboard.length }));
    return true;
  }

  function copySelectedNotes() {
    if (host._currentView() === "private") {
      const workspace = host._privateWorkspace();
      return workspace.copyNotes(workspace.getSelectedNoteIds());
    }
    return copyNotes(host._sharedCanvas().getSelectedNoteIds());
  }

  async function pasteClipboard() {
    if (host._currentView() === "private") {
      const workspace = host._privateWorkspace();
      if (!workspace.clipboard.length) return false;
      const position = workspace.canvas.newCardPosition();
      await workspace.pasteClipboard(position);
      return true;
    }
    if (!clipboard.length) return false;
    if (isDirectWriteMode()) {
      ui.notifications?.warn(t("JN.Clipboard.DirectUnavailable"));
      return false;
    }
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return true;
    }
    const position = host._sharedCanvas().newCardPosition();
    let pasted = 0;
    for (const entry of clipboard) {
      if (await requestWriteApplied(clipboardPasteMessage(entry, position))) pasted++;
    }
    if (pasted) ui.notifications?.info(t("JN.Clipboard.Pasted", { count: pasted }));
    if (pasted < clipboard.length) {
      ui.notifications?.warn(t("JN.Clipboard.PasteFailed", {
        count: clipboard.length - pasted
      }));
    }
    return pasted > 0;
  }

  async function deleteNotes(ids, { clearSelection = true } = {}) {
    // Reversible trash has a direct narrow implementation. The direct dispatcher records the
    // confirmed per-note/card delta in this user's local canvas history; a partial batch is not
    // recorded (and this function warns instead).
    if (!notesStore.getSchemaStatus().current) {
      host._warnIncompatible();
      return false;
    }
    const unique = [...new Set(Array.isArray(ids) ? ids : [])].filter(id => {
      const page = notesStore.getSharedPage(id);
      return page && !page.system.deleted;
    });
    if (!unique.length) return false;
    if (unique.some(id => host._noteLocked(id))
        || (isDirectWriteMode() && directEditBlocked(unique))) {
      host._warnLocked();
      return false;
    }
    const undoId = foundry.utils.randomID();
    if (clearSelection) host._sharedCanvas().clearSelection();
    if (isDirectWriteMode()) {
      // The direct dispatcher reports which notes actually reached the trash. Never present a
      // partial batch as a clean success; the applied notes are already durable.
      const reply = await requestEditReply({ type: "deleteNotes", noteIds: unique, undoId });
      if (reply?.type === "noteDeleteApplied") return true;
      if (reply?.type === "noteDeletePartial") {
        ui.notifications?.warn(t("JN.Direct.TrashPartial"));
      }
      return false;
    }
    // Relay mode resolves success from the GM's per-note acknowledgements.
    expectDeleteAcks(undoId, unique.length);
    return requestWriteApplied({ type: "deleteNotes", noteIds: unique, undoId });
  }

  /**
   * Begins collecting per-note delete acknowledgements for one undo batch. The GM sends one ack
   * per note; they are aggregated here by undoId so a multi-delete shows a single notice.
   */
  function expectDeleteAcks(undoId, count) {
    if (typeof undoId !== "string" || !undoId || count < 1) return;
    pendingDeleteAcks.set(undoId, { expected: count, acked: 0 });
  }

  /** Counts a confirmed deletion batch and shows the recovery notice once complete. */
  function onDeleteApplied(message) {
    if (typeof message.undoId !== "string" || !message.undoId) return;
    const pending = pendingDeleteAcks.get(message.undoId);
    if (!pending) return;
    const count = Array.isArray(message.noteIds) ? Math.max(1, message.noteIds.length) : 1;
    pending.acked = Math.min(pending.expected, pending.acked + count);
    if (pending.acked < pending.expected) return;
    pendingDeleteAcks.delete(message.undoId);
    ui.notifications?.info(t("JN.Delete.Notice", { count: pending.acked }));
  }

  /** Shared container entry used by the local direct-mode history. */
  function sharedEntry() {
    const ids = getContainerIds();
    return ids?.shared ? game.journal?.get?.(ids.shared) ?? null : null;
  }

  function directState() {
    return directHistoryState({ userId: game.user?.id, shared: sharedEntry() });
  }

  function syncButtons() {
    const direct = isDirectWriteMode();
    const authority = !direct && game.users?.activeGM
      ? `${game.users.activeGM.id}:${gmEpoch() ?? ""}` : null;
    if (authority !== historyAuthority) {
      historyAuthority = authority;
      sharedState = { canUndo: false, canRedo: false, busy: false };
      if (authority) requestWrite({ type: "canvasHistory", direction: "status", clientSessionId });
    }
    const state = host._currentView() === "private"
      ? host._privateWorkspace()?.canvasHistoryState?.() ?? { canUndo: false, canRedo: false }
      : direct
        ? directState()
        : { ...sharedState,
            canUndo: sharedState.canUndo && !!game.users?.activeGM,
            canRedo: sharedState.canRedo && !!game.users?.activeGM };
    const root = host.element;
    const undo = root?.querySelector?.(".jn-canvas-undo");
    const redo = root?.querySelector?.(".jn-canvas-redo");
    if (undo) undo.disabled = !state.canUndo;
    if (redo) redo.disabled = !state.canRedo;
  }
  function onHistoryState(message) {
    if (message?.forUserId !== game.user.id) return;
    historyAuthority = game.users?.activeGM ? `${game.users.activeGM.id}:${gmEpoch() ?? ""}` : null;
    sharedState = { canUndo: !!message.canUndo, canRedo: !!message.canRedo, busy: !!message.busy };
    syncButtons();
  }
  function replayLatest(direction) {
    if (host._currentView() === "private") {
      const workspace = host._privateWorkspace();
      return workspace?.page ? workspace[direction]() : false;
    }
    if (isDirectWriteMode()) {
      // Direct mode keeps a client-local stack for this user. It never consults another player's
      // history and never sends a canvasHistory command over the relay.
      const shared = sharedEntry();
      if (!shared) return false;
      return replayDirectHistory(direction, {
        userId: game.user?.id,
        shared,
        notify: message => ui.notifications?.warn?.(message)
      });
    }
    if (!game.users?.activeGM) return false;
    return requestWriteApplied({ type: "canvasHistory", direction, clientSessionId });
  }
  function undoLatest() { return replayLatest("undo"); }
  function redoLatest() { return replayLatest("redo"); }

  /**
   * One confirmation for a pin selection. Mixed selections keep mains and remove only the
   * removable refs; Cancel writes nothing. The canvas performs the single grouped write.
   */
  function promptDeletePins(plan, canvas) {
    if (!canvas || !plan?.removable?.length) {
      if (plan?.main?.length) ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      return false;
    }
    const removable = plan.removable.length;
    const main = plan.main.length;
    const links = plan.connectedLinks ?? 0;
    const text = main
      ? t("JN.Pin.DeleteConfirmMixed", { removable, main, links })
      : t("JN.Pin.DeleteConfirm", { removable, links });
    const deleteNow = () => canvas.deletePins(plan.removable);
    if (removable <= 1 && !main) {
      void deleteNow();
      return true;
    }
    if (deleteConfirmPending) return true;
    deleteConfirmPending = true;
    void foundry.applications.api.DialogV2.confirm({
      window: { title: t("JN.Pin.DeleteConfirmTitle") },
      modal: true,
      content: `<p>${foundry.utils.escapeHTML(text)}</p>`
    }).then(confirmed => {
      if (confirmed) return deleteNow();
      return false;
    }).catch(err => console.error("Journalinator: pin delete confirmation failed", err))
      .finally(() => { deleteConfirmPending = false; });
    return true;
  }

  function openTrash() {
    if (trashPromise) {
      try { trashDialog?.bringToTop?.(); } catch { /* best effort */ }
      return trashPromise;
    }
    // Direct mode can restore a trashed note with narrow writes and needs no active GM.
    const offline = (!isDirectWriteMode() && !game.users.activeGM)
      || !notesStore.getSchemaStatus().current;
    const trashed = notesStore.getTrashedNotes();
    const esc = foundry.utils.escapeHTML;
    const sharedBoards = () => notesStore.getLayout()?.subBoards
      ?? host._sharedCanvas()?.layout?.subBoards ?? {};
    const destinationControl = trashed.length && isDirectWriteMode()
      ? createRestoreDestinationControl(sharedBoards())
      : null;
    const rowHTML = note => {
      const row = trashRowModel(note, { t, users: game.users });
      return `<div class="jn-trash-row" data-note-id="${esc(note._id)}">
        <span class="jn-trash-title">${esc(row.label)}</span>
        ${row.excerpt ? `<span class="jn-trash-excerpt">${esc(row.excerpt)}</span>` : ""}
        <span class="jn-trash-meta">${esc(row.metadata)}</span>
        <button type="button" class="jn-trash-restore" data-id="${esc(note._id)}"${offline ? " disabled" : ""}>${t("JN.Common.Restore")}</button>
      </div>`;
    };
    const matches = (note, query) => noteMatchesQuery(
      note, query, game.users.get(note.system?.authorId)?.name ?? "");

    trashPromise = (async () => {
      try {
        await foundry.applications.api.DialogV2.wait({
          window: { title: t("JN.Trash.Title") },
          modal: true,
          classes: ["jn-trash-dialog"],
          content: `<label class="jn-trash-search-wrap">
          <input type="search" class="jn-trash-search" autocomplete="off"
            aria-label="${esc(t("JN.Trash.SearchLabel"))}" placeholder="${esc(t("JN.Trash.Search"))}">
        </label>
        ${destinationControl?.markup ?? ""}
        <div class="jn-trash-results" role="region" aria-live="polite" aria-label="${esc(t("JN.Trash.Title"))}"></div>` +
        (game.user.isGM && !isDirectWriteMode() && trashed.length
          ? `<button type="button" class="jn-trash-empty"${offline ? " disabled" : ""}>${t("JN.Trash.EmptyButton")}</button>` : ""),
          buttons: [{ action: "close", label: t("JN.Common.Close"), default: true }],
          rejectClose: false,
          render: (event, dialog) => {
            trashDialog = dialog;
            const bringFront = () => { try { dialog?.bringToTop?.(); } catch { /* best effort */ } };
            bringFront();
            const bringTimer = globalThis.setTimeout(() => {
              if (dialog?.element?.isConnected !== false) bringFront();
            }, 0);
            bringTimer?.unref?.();
            if (typeof dialog.addEventListener === "function") {
              dialog.addEventListener("close", () => {
                globalThis.clearTimeout(bringTimer);
                if (trashDialog === dialog) trashDialog = null;
              });
            }
            const root = dialog.element;
            const input = root.querySelector(".jn-trash-search");
            const destinationSelect = root.querySelector(".jn-trash-destination");
            const results = root.querySelector(".jn-trash-results");
            let restorePending = false;
            let emptyPending = false;
            const paint = query => {
              const filtered = query.trim() ? trashed.filter(note => matches(note, query)) : trashed;
              if (!trashed.length) {
                results.innerHTML = `<p class="journalinator-empty jn-trash-empty-message">${t("JN.Trash.Empty")}</p>`;
                return;
              }
              if (!filtered.length) {
                results.innerHTML = `<p class="journalinator-empty jn-trash-no-match">${t("JN.Trash.NoMatches")}</p>`;
                return;
              }
              results.innerHTML = `<p class="jn-trash-hint">${t("JN.Trash.RecoverableHint")}</p>
            <div class="jn-trash-list">${filtered.map(rowHTML).join("")}</div>`;
              results.querySelectorAll(".jn-trash-restore").forEach(btn => {
                btn.addEventListener("click", async () => {
                  if (restorePending) return;
                  restorePending = true;
                  try {
                    if (!isDirectWriteMode()) {
                      requestWrite({ type: "restoreNote", noteId: btn.dataset.id });
                      dialog.close();
                      return;
                    }
                    const restoreOptions = destinationControl?.destinationFor(
                      destinationSelect?.value ?? "", sharedBoards()
                    ) ?? null;
                    const message = { type: "restoreNote", noteId: btn.dataset.id };
                    if (restoreOptions) Object.assign(message, restoreOptions);
                    // Keep the dialog open when the restore is only half-durable, so the author can
                    // see the warning and retry instead of believing the note is back.
                    const reply = await requestEditReply(message);
                    if (reply?.type === "noteRestorePartial" || reply?.partial === true) {
                      ui.notifications?.warn(t("JN.Direct.RestorePartial"));
                      return;
                    }
                    if (reply?.type !== "noteRestoreApplied") {
                      const reason = reply?.reason ?? reply?.failed?.reason;
                      const notice = restoreFailureNoticeKey(reason, sharedBoards());
                      if (notice) ui.notifications?.warn(t(notice));
                      return;
                    }
                    dialog.close();
                  } finally {
                    restorePending = false;
                  }
                });
              });
            };
            input?.addEventListener("input", () => paint(input.value));
            paint("");
            root.querySelector(".jn-trash-empty")?.addEventListener("click", async () => {
              if (emptyPending) return;
              emptyPending = true;
              try {
                const confirmed = await foundry.applications.api.DialogV2.confirm({
                  window: { title: t("JN.Trash.EmptyConfirmTitle") },
                  modal: true,
                  content: `<p>${t("JN.Trash.EmptyConfirm")}</p>`
                });
                if (confirmed) requestWrite({ type: "emptyTrash" });
                dialog.close();
              } finally {
                emptyPending = false;
              }
            });
          }
        });
      } finally {
        trashDialog = null;
        trashPromise = null;
      }
    })();
    return trashPromise;
  }

  function promptText(title, initial) {
    return promptTextDialog(title, initial);
  }

  function selectedLinks(canvas) {
    const ids = canvas.selectedLinkIds.size
      ? canvas.selectedLinkIds : new Set([canvas.selectedLinkId].filter(Boolean));
    return [...ids].map(id => canvas.linksById.get(id)).filter(Boolean);
  }

  function pinOwnerNoteId(canvas, ref) {
    if (typeof ref !== "string") return "";
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      return split < 0 ? "" : ref.slice(2, split);
    }
    if (ref.startsWith("p:")) return canvas.layout.pins?.[ref.slice(2)]?.noteId ?? "";
    return "";
  }

  function removablePinsForNotes(canvas, noteIds) {
    const deleted = new Set(noteIds);
    return (canvas.getPinDeletionPlan()?.removable ?? [])
      .filter(ref => !deleted.has(pinOwnerNoteId(canvas, ref)));
  }

  /** Capture the selected visual-board frame before any render/selection clear mutates it. */
  function selectedBoardIds(canvas) {
    const id = canvas?.visualBoards?.selectedId;
    if (!id) return [];
    const board = canvas.layout?.subBoards?.[id];
    if (!validBoard(board)) return [];
    return [id];
  }

  function settleOptimisticDelete(canvas, tasks) {
    const minimum = new Promise(resolve => setTimeout(resolve, 600));
    const maximum = new Promise(resolve => setTimeout(resolve, 3000));
    const settled = Promise.allSettled(tasks.map(task => Promise.resolve(task)));
    void Promise.race([Promise.all([settled, minimum]), maximum])
      .finally(() => canvas.endOptimisticDeleteSelection());
  }

  /**
   * One Delete press removes every selected category together. No confirmation: multi-note and
   * pin batches are already recoverable through their normal undo/trash paths where available.
   */
  function deleteSharedSelection(canvas) {
    if (!canvas || canvas.readOnly) {
      host._warnReadOnly();
      return false;
    }
    const boardIds = selectedBoardIds(canvas);
    const noteIds = canvas.getSelectedNoteIds().filter(id => {
      const page = notesStore.getSharedPage(id);
      return page && !page.system.deleted;
    });
    const deletedNotes = new Set(noteIds);
    const links = selectedLinks(canvas).filter(link =>
      !deletedNotes.has(link.sourceId) && !deletedNotes.has(link.targetId)
      && !deletedNotes.has(pinOwnerNoteId(canvas, link.source ?? link.sourcePinRef))
      && !deletedNotes.has(pinOwnerNoteId(canvas, link.target ?? link.targetPinRef)));
    const pins = removablePinsForNotes(canvas, noteIds);
    const labelIds = canvas.getSelectedLabelIds()
      .filter(id => !deletedNotes.has(canvas.layout.labels?.[id]?.noteId));
    const plan = canvas.getPinDeletionPlan();
    if (!noteIds.length && !links.length && !pins.length && !labelIds.length && !boardIds.length) {
      if (plan?.main?.length) {
        ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
        return true;
      }
      return canvas.deletePinForShortcut();
    }

    if (plan?.main?.length) ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
    const lockIds = new Set([
      ...noteIds,
      ...(plan?.affectedNoteIds ?? []),
      ...links.flatMap(link => [link.sourceId, link.targetId]),
      ...labelIds.map(id => canvas.layout.labels?.[id]?.noteId),
      ...boardIds.flatMap(id => boardMembers(canvas.layout, id))
    ]);
    if ([...lockIds].some(id => id && (canvas.isNoteLocked(id)
        || (isDirectWriteMode() && directEditBlocked(id))))) {
      host._warnLocked();
      return true;
    }
    for (const id of boardIds) {
      const board = canvas.layout.subBoards?.[id];
      if (!canvas.visualBoards?.permitted?.(board)) {
        ui.notifications?.warn(t("JN.Board.DeleteRejected"));
        return true;
      }
      if (!planBoardAction(canvas.layout, { action: "delete", id }, game.user.id)) {
        ui.notifications?.warn(t(boardRejectionNoticeKey(
          canvas.layout, { action: "delete", id }, game.user.id
        )));
        return true;
      }
    }

    canvas.beginOptimisticDeleteSelection({
      noteIds,
      linkIds: links.map(link => link.id),
      pinRefs: pins,
      labelIds,
      boardIds
    });
    canvas.visualBoards?.clearSelection?.();
    canvas.clearSelection();
    const tasks = [];
    withCanvasHistoryGroup(() => {
      // Remove links before their endpoint notes so an independent selected thread still exists
      // when its delete write runs.
      for (const boardId of boardIds) {
        tasks.push(canvas.callbacks.onVisualBoard?.({ action: "delete", id: boardId }));
      }
      for (const link of links) {
        tasks.push(link.boardPinLink
          ? canvas.callbacks.onBoardPinAction?.({ type: "deleteLink", linkId: link.id })
          : canvas.callbacks.onDeleteLink?.(link.sourceId, link.id));
      }
      for (const labelId of labelIds) tasks.push(canvas.callbacks.onRemoveLabel?.(labelId));
      if (pins.length) tasks.push(canvas.deletePins(pins));
      if (noteIds.length) tasks.push(deleteNotes(noteIds, { clearSelection: false }));
    });
    settleOptimisticDelete(canvas, tasks);
    return true;
  }

  /** Private equivalent: each category uses its owner-scoped workspace CAS path. */
  function deletePrivateSelection(workspace) {
    const canvas = workspace?.canvas;
    if (!canvas) return false;
    if (canvas.readOnly) {
      host._warnReadOnly();
      return false;
    }
    const boardIds = selectedBoardIds(canvas);
    const noteIds = canvas.getSelectedNoteIds().filter(id => workspace.workspace?.notes?.[id]);
    const deletedNotes = new Set(noteIds);
    const links = selectedLinks(canvas).filter(link =>
      !deletedNotes.has(link.sourceId) && !deletedNotes.has(link.targetId)
      && !deletedNotes.has(pinOwnerNoteId(canvas, link.source ?? link.sourcePinRef))
      && !deletedNotes.has(pinOwnerNoteId(canvas, link.target ?? link.targetPinRef)));
    const pins = removablePinsForNotes(canvas, noteIds);
    const labelIds = canvas.getSelectedLabelIds()
      .filter(id => !deletedNotes.has(canvas.layout.labels?.[id]?.noteId));
    const plan = canvas.getPinDeletionPlan();
    if (!noteIds.length && !links.length && !pins.length && !labelIds.length && !boardIds.length) {
      if (plan?.main?.length) {
        ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
        return true;
      }
      return canvas.deletePinForShortcut();
    }
    if (plan?.main?.length) ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
    for (const id of boardIds) {
      const board = canvas.layout.subBoards?.[id];
      if (!canvas.visualBoards?.permitted?.(board)) {
        ui.notifications?.warn(t("JN.Board.DeleteRejected"));
        return true;
      }
      if (!planBoardAction(canvas.layout, { action: "delete", id }, game.user.id)) {
        ui.notifications?.warn(t(boardRejectionNoticeKey(
          canvas.layout, { action: "delete", id }, game.user.id
        )));
        return true;
      }
    }
    canvas.beginOptimisticDeleteSelection({
      noteIds,
      linkIds: links.map(link => link.id),
      pinRefs: pins,
      labelIds,
      boardIds
    });
    canvas.visualBoards?.clearSelection?.();
    canvas.clearSelection();
    const tasks = [];
    withCanvasHistoryGroup(() => {
      for (const boardId of boardIds) {
        tasks.push(canvas.callbacks.onVisualBoard?.({ action: "delete", id: boardId }));
      }
      for (const link of links) {
        tasks.push(link.boardPinLink
          ? workspace.boardPinAction({ type: "deleteLink", linkId: link.id })
          : workspace.deleteLink(link.sourceId, link.id));
      }
      for (const labelId of labelIds) tasks.push(workspace.removeLabel(labelId));
      if (pins.length) tasks.push(workspace.deletePins(pins));
      if (noteIds.length) tasks.push(workspace.deleteNotes(noteIds));
    });
    settleOptimisticDelete(canvas, tasks);
    return true;
  }

  /** Universal Delete/Backspace command for the active canvas. */
  function deleteActiveSelection() {
    if (host._currentView() === "private") {
      return deletePrivateSelection(host._privateWorkspace());
    }
    return deleteSharedSelection(host._sharedCanvas());
  }

  /** Install the single capture-phase global shortcut handler for the app session. */
  function bindGlobalKeydown() {
    onGlobalKeydown = ev => {
      // The patch-notes dialog is a read-only overlay: do not let canvas shortcuts (copy,
      // paste, Backspace, undo) fire while it has focus.
      if (ev.target.closest?.(".jn-patch-notes, .jn-patch-notes-button")) return;
      if (ev.defaultPrevented || ev.isComposing || isTextEntryTarget(ev.target)) return;
      const consume = () => {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      };

      const activeCanvas = host._currentView() === "private"
        ? host._privateWorkspace().canvas : host._sharedCanvas();
      const inCanvas = activeCanvas.root.contains(ev.target);
      const inHistoryTools = !!ev.target.closest?.(".jn-canvas-history-actions");
      if ((inCanvas || inHistoryTools) && (ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        const z = ev.code === "KeyZ" || ev.key.toLowerCase() === "z";
        const y = ev.code === "KeyY" || ev.key.toLowerCase() === "y";
        if (z || (y && !ev.shiftKey)) {
          consume();
          if (!ev.repeat) (ev.shiftKey || y ? redoLatest : undoLatest)();
          return;
        }
      }
      const inEditor = host.element.querySelector(".journalinator-editor")?.contains(ev.target);
      if (inCanvas || inEditor) {
        const plainCommand = (ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey;
        if (plainCommand && ev.key.toLowerCase() === "c") {
          const selection = globalThis.getSelection?.();
          if (selection && !selection.isCollapsed) return;
          if (copySelectedNotes()) consume();
          return;
        }
        if (plainCommand && ev.key.toLowerCase() === "v") {
          const activeClipboard = activeClipboardEntries(
            host._currentView(), clipboard, host._privateWorkspace().clipboard
          );
          if (!activeClipboard.length) return;
          consume();
          pasteClipboard();
          return;
        }
      }

      if (host._currentView() === "private") {
        const workspace = host._privateWorkspace();
        if (!workspace.canvas.root.contains(ev.target)) return;
        if ((ev.key === "Backspace" || ev.key === "Delete")
            && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
          consume();
          if (!ev.repeat) deletePrivateSelection(workspace);
          return;
        }
        return;
      }

      if (!host._sharedCanvas().root.contains(ev.target)) return;

      if ((ev.key === "Backspace" || ev.key === "Delete")
          && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
        consume();
        if (ev.repeat) return;
        deleteSharedSelection(host._sharedCanvas());
        return;
      }
    };
    addEventListener("keydown", onGlobalKeydown, true);
    // Writes performed by the canvas (not only by this controller) update the local direct stack;
    // refresh the shared buttons when that happens.
    unsubscribeDirectHistory ??= subscribeDirectHistory(() => syncButtons());
    syncButtons();
  }

  function disposeKeydown() {
    if (onGlobalKeydown) removeEventListener("keydown", onGlobalKeydown, true);
    onGlobalKeydown = null;
    unsubscribeDirectHistory?.();
    unsubscribeDirectHistory = null;
  }

  return {
    setHistoryHandler,
    openHistory,
    closeHistory,
    copyNotes,
    copySelectedNotes,
    pasteClipboard,
    deleteNotes,
    deleteActiveSelection,
    expectDeleteAcks,
    onDeleteApplied,
    syncButtons,
    onHistoryState,
    redoLatest,
    undoLatest,
    promptDeletePins,
    openTrash,
    promptText,
    bindGlobalKeydown,
    disposeKeydown
  };
}
