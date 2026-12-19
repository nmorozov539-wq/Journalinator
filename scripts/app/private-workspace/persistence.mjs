/**
 * Private workspace persistence seam.
 *
 * Owns the single mutation model for the owner-scoped private workspace: one snapshot for
 * data + expected revision (D17), serialized writes, page capture so a queued write cannot
 * retarget a page switch, and the coalesced viewport write. Notes/layout/links/pins modules
 * call `save` instead of cloning or writing their own CAS.
 */
import { canvasWriteGroup } from "../../canvas-history.mjs";
import { privateStore } from "../../store/private-store.mjs";
import {
  PrivateEditCoordinator, findPrivateCoordinator, persistPrivateWorkspace
} from "../../private/private-session.mjs";

/** Pins are an optional world feature; an unset legacy setting still means enabled. */
export function pinsEnabled() {
  try {
    return game.settings?.get?.("fvtt-journalinator", "pinsEnabled") !== false;
  } catch {
    return true;
  }
}

/**
 * Another tab (or a stale local lock) owns this private note's editor lock. The active
 * owner's own open editor returns false so its permitted layout/appearance work continues.
 */
export function noteLockedByOther(ws, noteId) {
  const page = pageOf(ws);
  if (!page || !noteId) return false;
  const existing = findPrivateCoordinator(page.id, noteId);
  const coordinator = existing ?? new PrivateEditCoordinator({
    worldId: game.world?.id ?? "",
    userId: game.user?.id ?? "",
    workspacePageId: page.id,
    noteId
  });
  let state;
  try {
    state = coordinator.state();
  } finally {
    if (!existing) {
      try { coordinator.dispose(); } catch { /* listener cleanup is best effort */ }
    }
  }
  return !!state?.held && !state?.byUs;
}

/** True when any of the supplied private notes is held by another tab. */
export function anyNoteLockedByOther(ws, noteIds) {
  return (Array.isArray(noteIds) ? noteIds : [noteIds])
    .some(id => typeof id === "string" && id && noteLockedByOther(ws, id));
}

/** The fresh stored page for this workspace, or its last confirmed page object. */
export function pageOf(ws) {
  return ws.page ? privateStore.findById(ws.page.id) ?? ws.page : null;
}

/**
 * Reusable non-UI persistence seam for the confirmed private workspace.
 *
 * Clones the current workspace, lets the caller mutate it, runs the historical
 * anchor/link normalization and persists with an explicit workspace revision.
 * It syncs `workspace` on success and mirrors the old `#save` recovery path on
 * failure. UI output is unchanged; `save`, the viewport queue/flush and the
 * public `PrivateWorkspace.persistWorkspace` seam all route through this function.
 */
export function persistWorkspaceRun(ws, mutator, { silent = false, expectedRev = null, notify = true, historyGroup = null } = {}) {
  // Capture the target page at enqueue time so a later setPage cannot retarget this write.
  const pageId = ws.page?.id ?? null;
  const run = ws.writeTail.then(
    () => persistWorkspaceNow(ws, mutator, { silent, expectedRev, notify, pageId, historyGroup }),
    () => persistWorkspaceNow(ws, mutator, { silent, expectedRev, notify, pageId, historyGroup })
  );
  ws.writeTail = run.then(() => undefined, () => undefined);
  return run;
}

async function persistWorkspaceNow(ws, mutator, { silent = false, expectedRev = null, notify = true, pageId = null, historyGroup = null } = {}) {
  if (!pageId || ws.page?.id !== pageId) return { ok: false, reason: "pageChanged" };
  const page = pageOf(ws);
  if (!page || page.id !== pageId) return { ok: false, reason: "pageChanged" };
  let status;
  try {
    status = privateStore.inspectWorkspace(page);
  } catch (error) {
    status = { ok: false, error };
  }
  if (!status?.ok) {
    const error = status?.error ?? new Error("incompatible private workspace");
    if (notify) ui.notifications?.warn(error.message);
    return {
      ok: false,
      reason: "incompatible",
      error
    };
  }
  // Data and expected revision come from one snapshot, so a page another tab already advanced
  // is never overwritten with this tab's stale in-memory copy.
  const rev = Number.isInteger(expectedRev) ? expectedRev : status.rev;
  try {
    const result = await persistPrivateWorkspace({
      page,
      workspace: status.workspace,
      inspected: status,
      privateStore,
      expectedRev: rev,
      mutator,
      historyGroup,
      pinsEnabled: pinsEnabled()
    });
    if (!result || result.aborted || !result.workspace || !Number.isInteger(result.rev)) {
      return { ok: false, reason: "rejected" };
    }
    if (ws.page?.id !== pageId) {
      return { ok: false, reason: "pageChanged", rev: result.rev };
    }
    ws.workspace = result.workspace;
    if (!silent) ws.onChange();
    return { ok: true, workspace: result.workspace, rev: result.rev };
  } catch (err) {
    if (notify) ui.notifications?.warn(err.message);
    let reason = err?.name === "JN.Private.IncompatibleFormat" ? "incompatible" : "storage-failed";
    let after = null;
    try { after = privateStore.inspectWorkspace(pageOf(ws)); } catch { /* keep the generic reason */ }
    if (after?.ok && after.rev !== rev) reason = "staleRevision";
    if (ws.page?.id === pageId) {
      try { ws.reloadWorkspace(); } catch { /* keep the last confirmed workspace */ }
      if (!silent) ws.onChange();
    }
    return {
      ok: false,
      reason,
      rev: after?.ok ? after.rev : null,
      error: err
    };
  }
}

/** Detailed save result for callers that distinguish refusal, cancellation and failure. */
export async function saveResult(ws, mutator, { silent = false, notify = true } = {}) {
  return ws.persistWorkspace(mutator, { silent, notify, historyGroup: canvasWriteGroup() });
}

/** Boolean `#save` compatibility: true only when the caller's change persisted. */
export async function save(ws, mutator, { silent = false } = {}) {
  return (await saveResult(ws, mutator, { silent })).ok;
}

/** Resolve after every queued write so undo sees its delete's entry. */
export function waitForWrites(ws) {
  return ws.writeTail;
}

function clearViewportTimer(ws) {
  if (ws.viewportTimer !== null) {
    globalThis.clearTimeout?.(ws.viewportTimer);
    ws.viewportTimer = null;
  }
}

/** Save the pending user viewport before the page changes or the workspace is destroyed. */
export function flushViewport(ws) {
  clearViewportTimer(ws);
  const pending = ws.pendingViewport;
  ws.pendingViewport = null;
  if (!pending) return Promise.resolve({ ok: true, skipped: true });
  // Serialize with the same write queue as every other workspace mutation, and prepare the
  // data/revision only when this write's turn runs. A captured page keeps a later page switch
  // from retargeting the viewport, while an already-captured stale revision cannot race ahead
  // of a pending editor save.
  const run = ws.writeTail.then(
    () => flushViewportNow(ws, pending),
    () => flushViewportNow(ws, pending)
  );
  ws.writeTail = run.then(() => undefined, () => undefined);
  return run;
}

async function flushViewportNow(ws, pending) {
  // With an editor open on this page, the viewport write must share the transport queue with
  // autosave; otherwise a viewport revision can invalidate an in-flight text save.
  if (ws.page?.id === pending.pageId && ws.editor?.isEditing) {
    const transport = ws.editor.transport;
    if (transport && typeof transport.saveViewport === "function") {
      const result = await transport.saveViewport(pending.value);
      if (result?.ok) return result;
      // A cosmetic viewport failure must not fall through to an uncoordinated revision bump.
      return result;
    }
  }
  const page = privateStore.findById(pending.pageId);
  if (!page) return { ok: false, reason: "pageChanged" };
  let status;
  try {
    status = privateStore.inspectWorkspace(page);
  } catch {
    status = { ok: false };
  }
  if (!status?.ok) return { ok: false, reason: "incompatible" };
  try {
    const saved = await persistPrivateWorkspace({
      page,
      workspace: status.workspace,
      inspected: status,
      privateStore,
      expectedRev: status.rev,
      mutator: data => { data.layout.viewport = pending.value; },
      pinsEnabled: pinsEnabled(),
      history: false
    });
    // If an editor is still open on this page (for example a direct workspace call), adopt only
    // this known successful revision so the next note save does not start from a stale CAS.
    try {
      if (ws.page?.id === pending.pageId && ws.editor?.isEditing) {
        ws.editor.transport?.refreshWorkspaceRevision?.();
      }
    } catch { /* best effort */ }
    return saved;
  } catch {
    // A failed viewport save is cosmetic; the next pan/zoom retries it.
    return { ok: false, reason: "storage-failed" };
  }
}

/** Coalesced viewport persistence: one write per gesture, tied to its workspace page. */
export function queueViewport(ws, view) {
  if (!ws.page?.id || !view) return;
  if (!Number.isFinite(view.x) || !Number.isFinite(view.y)
      || !Number.isFinite(view.k) || view.k <= 0) return;
  const stored = ws.workspace?.layout?.viewport;
  if (!stored && Math.abs(view.x) < 0.5 && Math.abs(view.y) < 0.5
      && Math.abs(view.k - 1) < 0.001) {
    return; // the initial centered view is not a user viewport change
  }
  if (stored && Math.abs(stored.x - view.x) < 0.5
      && Math.abs(stored.y - view.y) < 0.5 && Math.abs(stored.zoom - view.k) < 0.001) {
    return;
  }
  ws.pendingViewport = {
    pageId: ws.page.id,
    value: { x: view.x, y: view.y, zoom: view.k }
  };
  if (ws.viewportTimer !== null) {
    globalThis.clearTimeout?.(ws.viewportTimer);
    ws.viewportTimer = null;
  }
  ws.viewportTimer = globalThis.setTimeout?.(() => {
    ws.viewportTimer = null;
    if (!ws.pendingViewport) return;
    void flushViewport(ws);
  }, 150);
  ws.viewportTimer?.unref?.();
}
