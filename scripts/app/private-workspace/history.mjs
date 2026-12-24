/**
 * Private history dialog adapters: the editor/coordinator lease bridge for the shared history
 * modal and the pre-restore checkpoint. History remains workspace-local (never shared history).
 */
import { privateStore } from "../../store/private-store.mjs";
import { t } from "../../i18n.mjs";
import {
  PrivateEditCoordinator, createPrivateTransport, findPrivateCoordinator,
  registerPrivateCoordinator
} from "../../private/private-session.mjs";
import { openHistoryDialog } from "../history-dialog.mjs";
import { editorCoordinator } from "./appearance.mjs";
import { pageOf } from "./persistence.mjs";

/**
 * Private adapters for the shared history dialog. `recordPreRestore` writes the mandatory
 * checkpoint through the workspace CAS; the transport is rebuilt afterwards so its captured
 * workspace revision includes that checkpoint, then begin/save/end run through T7a.
 */
function historySession(ws, noteId) {
  const page = pageOf(ws);
  const live = page ? editorCoordinator(ws, page.id, noteId) : null;
  if (page && !live) {
    const stale = findPrivateCoordinator(page.id, noteId);
    if (stale) {
      try { stale.release?.(); } catch { /* already released */ }
      try { stale.dispose?.(); } catch { /* listener cleanup is best effort */ }
    }
  }
  const existing = live;
  const ownsCoordinator = !existing;
  const refreshEditor = () => {
    try { ws.editor?.transport?.refreshWorkspaceRevision?.(); } catch { /* best effort */ }
  };
  let coordinator = existing;
  let transport = null;
  const newTransport = () => {
    coordinator ??= registerPrivateCoordinator(new PrivateEditCoordinator({
      worldId: game.world?.id ?? "",
      userId: game.user?.id ?? "",
      workspacePageId: page?.id ?? "",
      noteId
    }));
    transport = createPrivateTransport({
      privateStore,
      pageProvider: () => pageOf(ws),
      workspacePage: page,
      noteId,
      userId: game.user?.id ?? "",
      coordinator
    });
    return transport;
  };
  const request = async message => {
    if (!page) return { type: "timeout" };
    if (message?.type === "beginNoteEdit") {
      // Restoring while the note is already open in this tab would hand the editor's local
      // lock to a second writer; report the same locked state as the shared dialog.
      if (!ownsCoordinator) {
        return { type: "noteEditDenied", noteId, reason: "locked" };
      }
      return newTransport().begin({ noteId });
    }
    if (message?.type === "saveNoteBody") {
      const active = transport ?? newTransport();
      if (!active.lease) await active.begin({ noteId });
      const reply = await active.save({
        noteId,
        lease: message.lease,
        sequence: message.sequence,
        baseRevision: Number.isInteger(message.baseRevision)
          ? message.baseRevision
          : privateStore.read(pageOf(ws)).notes[noteId]?.revision ?? 0,
        body: message.body
      });
      refreshEditor();
      return reply;
    }
    if (message?.type === "endNoteEdit") {
      if (!transport) return { type: "noteEditEnded", noteId, released: false, saved: false };
      const reply = await transport.end({
        noteId,
        lease: message.lease,
        sequence: message.sequence,
        baseRevision: message.baseRevision,
        body: message.body
      });
      refreshEditor();
      return reply;
    }
    return { type: "timeout" };
  };
  const recordPreRestore = async (targetNoteId, body, revision, authorId) => {
    const currentPage = pageOf(ws);
    if (!currentPage || targetNoteId !== noteId) return;
    const status = privateStore.inspectWorkspace(currentPage);
    if (!status.ok) throw new Error(t("JN.Notices.Incompatible"));
    const result = await privateStore.recordPreRestore(currentPage, noteId, {
      body,
      revision: Number.isInteger(revision) ? revision : 0,
      authorId: authorId || game.user?.id || "",
      at: Date.now()
    }, { expectedRev: status.rev });
    // The checkpoint moved the workspace rev; the restore save must re-begin on the new data,
    // and any editor open on another note must refresh its own transport too.
    transport = null;
    refreshEditor();
    return result;
  };
  return {
    request,
    recordPreRestore,
    close() {
      if (!ownsCoordinator || !coordinator) return;
      try { coordinator.release?.(); } catch { /* the lock may already be released */ }
      try { coordinator.dispose?.(); } catch { /* listener cleanup is best effort */ }
    }
  };
}

/** Shared history modal with workspace-local adapters; never touches shared history. */
export function openHistory(ws, noteId) {
  const page = ws.page;
  const note = ws.getNote(noteId);
  if (!page || !note) return null;
  const adapters = historySession(ws, noteId);
  let dialog;
  ws.historyDialog?.close?.();
  dialog = openHistoryDialog({
    noteId,
    note,
    list: () => privateStore.listHistory(page, noteId),
    recordPreRestore: adapters.recordPreRestore,
    requestEditReply: adapters.request,
    currentAuthorId: game.user?.id ?? "",
    isLocked: () => false,
    notify: (level, message) => ui.notifications?.[level]?.(message),
    onRestored: () => {
      try { ws.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
      ws.onChange();
    },
    onClose: () => {
      adapters.close();
      if (ws.historyDialog === dialog) ws.historyDialog = null;
    },
    t
  });
  ws.historyDialog = dialog;
  return dialog;
}
