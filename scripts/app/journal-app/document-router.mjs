/**
 * Journal app document scope and change router.
 *
 * Classifies JournalEntryPage documents into shared/private/history scopes and translates
 * Foundry document hook events into narrow refresh callbacks. Outbox identities, stale
 * same-id shadows, private optimization rules and shared compatibility transitions stay here
 * instead of in the composition root. The controller owns its hook registrations and cleanup.
 */
import { privateStore } from "../../store/private-store.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { getContainerIds } from "../../store/containers.mjs";
import {
  configuredLayoutIdentity, deskBindingDeclared
} from "../../store/desk-binding.mjs";
import { isNoteContentChange } from "../../note-content-change.mjs";
import { isSharedLayoutMetadataChange } from "../../layout-metadata-change.mjs";
import { classifySharedLayoutPositionChange } from "../../layout-position-change.mjs";

/** Shared/private/history scope of a document, or null when it is another module's. */
export function documentScope(document) {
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
export function isOutboxPage(document) {
  const entryId = document?.parent?.id ?? document?.entry?.id ?? null;
  const ids = getContainerIds();
  if (!entryId || !ids?.private || entryId !== ids.private) return false;
  const registry = privateStore.provisioningRegistry?.() ?? {};
  return Object.values(registry).some(entry => entry?.outboxPageId === document?.id);
}

export function createDocumentRouter({
  getView,
  privatePageId,
  handlePrivatePageRemoved,
  reloadPrivateWorkspace,
  refreshPrivateChrome,
  refreshInbox,
  scheduleShellRender,
  scheduleBoardRefresh,
  invalidatePendingBoardHint,
  refreshBoard,
  refreshSharedNote,
  updateFilterIndicator
}) {
  let renderedPrivatePendingId = null;
  let sharedCompatible = null;
  let hookIds = [];
  let hooksBound = false;

  function syncSharedCompatibility() {
    sharedCompatible = notesStore.getSchemaStatus().current;
  }

  function setRenderedPrivatePendingId(id) {
    renderedPrivatePendingId = id ?? null;
  }

  /**
   * Read the mounted user's active/pending desk without treating an unavailable or failed
   * lookup as proof that the current page was lost. Returns null when no confirmation exists.
   */
  function readPrivateActivity() {
    try {
      if (typeof privateStore.container === "function" && !privateStore.container()) return null;
      const userId = game.user?.id;
      if (!userId) return null;
      const active = privateStore.findActive(userId);
      const pending = privateStore.findPending(userId);
      return { activeId: active?.id ?? null, pendingId: pending?.id ?? null };
    } catch {
      return null;
    }
  }

  /**
   * Cross-check a lookup disagreement against the mounted page itself. A live page still
   * carrying a valid active assignment means the lookup was transient/incomplete, not loss.
   * Missing/foreign fake pages in unit seams and genuinely detached pages return false.
   */
  function privatePageStillActive(pageId) {
    try {
      const page = privateStore.findById?.(pageId);
      if (!page) return false;
      if (typeof privateStore.assignmentProblem === "function") {
        return !privateStore.assignmentProblem(page, game.user?.id);
      }
      return privateStore.ownerId?.(page) === game.user?.id
        && privateStore.state?.(page) === "active";
    } catch {
      return null;
    }
  }

  function handlePageChange(document, kind, changes = null) {
    if (isOutboxPage(document)) {
      // Badge/list refresh stays in place so an open editor is not rebuilt by unrelated offers.
      if (getView() === "private") refreshInbox?.();
      return;
    }
    if (isSharedLayoutMetadataChange(document, changes, kind)) return;
    const scope = documentScope(document);
    if (!scope) return;
    const view = getView();
    if (view === "private") {
      if (scope !== "private") return;
      const currentId = privatePageId();
      const activity = readPrivateActivity();
      // A transient/unavailable lookup is not confirmation of loss; keep the mounted editor
      // and lock untouched until a later event can confirm state.
      if (!activity) return;
      const nextActiveId = activity.activeId;
      const nextPendingId = activity.pendingId;
      // Active loss or confirmed replacement (including another tab's accept flow) must drop
      // the stale mounted desk before scheduling the shell render; otherwise an open editor
      // defers that render forever. Pending offers and unrelated page updates keep the desk.
      if (currentId && nextActiveId !== currentId) {
        const stillActive = privatePageStillActive(currentId);
        if (stillActive === null) return;
        if (stillActive) return;
        handlePrivatePageRemoved(currentId);
        scheduleShellRender();
        return;
      }
      if (!currentId && nextActiveId) {
        scheduleShellRender();
        return;
      }
      // Pending offers change the shell even when they happen on a different page than the
      // active one. A player keeps their current desk until acceptance, so the offer is
      // rendered beside it instead of replacing or unmounting it.
      if (nextPendingId !== renderedPrivatePendingId) {
        scheduleShellRender();
        return;
      }
      // Only this board's confirmed page may refresh it. Another owner's/page's update is
      // unrelated and must never rebuild the active canvas (or drop its editor state).
      if (!document?.id || document.id !== currentId) return;
      if (kind === "delete") {
        handlePrivatePageRemoved(document.id);
        scheduleShellRender();
        return;
      }
      if (kind === "update") {
        try {
          reloadPrivateWorkspace(document.id);
        } catch (error) {
          if (error?.name !== "JN.Private.IncompatibleFormat") {
            console.error("Journalinator: private workspace reload failed", error);
          }
          scheduleShellRender();
          return;
        }
        if (privatePageId() !== currentId) {
          scheduleShellRender();
          return;
        }
        refreshPrivateChrome();
        return;
      }
      scheduleShellRender();
      return;
    }
    if (scope !== "shared") return;
    // A page edit can flip the whole journal between current and incompatible. The canvas
    // refresh alone cannot add/remove the read-only notice and disabled shell controls, so a
    // real compatibility transition rebuilds the shell once. Ordinary updates stay lightweight.
    const compatible = notesStore.getSchemaStatus().current;
    const wasCompatible = sharedCompatible;
    sharedCompatible = compatible;
    if (wasCompatible !== null && wasCompatible !== compatible) {
      invalidatePendingBoardHint();
      scheduleShellRender();
      return;
    }
    if (kind === "update" && document?.type === "fvtt-journalinator.note"
        && isNoteContentChange(document, changes)
        && refreshSharedNote(document.id)) {
      updateFilterIndicator();
      return;
    }
    const positionIds = kind === "update"
      ? classifySharedLayoutPositionChange(document, changes, kind)?.cardIds ?? null
      : null;
    scheduleBoardRefresh(positionIds);
  }

  function handleEntryChange(entry) {
    const scope = documentScope(entry);
    if (!scope) return;
    const view = getView();
    if (view === "private" && scope === "private") scheduleShellRender();
    else if (view === "shared" && scope === "shared") refreshBoard();
  }

  function bindHooks() {
    if (hooksBound) return;
    if (typeof Hooks === "undefined" || !Hooks?.on) return;
    hooksBound = true;
    hookIds.push(["createJournalEntryPage", Hooks.on("createJournalEntryPage",
      page => handlePageChange(page, "create"))]);
    hookIds.push(["updateJournalEntryPage", Hooks.on("updateJournalEntryPage",
      (page, changes) => handlePageChange(page, "update", changes))]);
    hookIds.push(["deleteJournalEntryPage", Hooks.on("deleteJournalEntryPage",
      page => handlePageChange(page, "delete"))]);
    hookIds.push(["updateJournalEntry", Hooks.on("updateJournalEntry",
      entry => handleEntryChange(entry))]);
  }

  function dispose() {
    if (!hooksBound) return;
    for (const [hook, id] of hookIds) Hooks.off(hook, id);
    hookIds = [];
    hooksBound = false;
  }

  return {
    syncSharedCompatibility,
    setRenderedPrivatePendingId,
    handlePageChange,
    handleEntryChange,
    bindHooks,
    dispose
  };
}
