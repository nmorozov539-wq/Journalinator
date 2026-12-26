/**
 * Private workspace persistence seam.
 *
 * Owns the single mutation model for the owner-scoped private workspace: one snapshot for
 * data + expected revision (D17), serialized writes, page capture so a queued write cannot
 * retarget a page switch, and the coalesced local camera memory. Notes/layout/links/pins modules
 * call `save` instead of cloning or writing their own CAS.
 */
import { canvasWriteGroup } from "../../canvas-history.mjs";
import { privateStore } from "../../store/private-store.mjs";
import {
  PrivateEditCoordinator, findPrivateCoordinator, persistPrivateWorkspace
} from "../../private/private-session.mjs";
import { CameraMemory, measureCameraViewport } from "../camera-memory.mjs";
import { adoptWorkspaceSnapshot } from "./snapshot.mjs";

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
 * failure. UI output is unchanged; `save` and the public `PrivateWorkspace.persistWorkspace`
 * seam route through this function. Local camera queue/flush below never mutate the document.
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
    // A newer confirmed snapshot has already been adopted: keep it instead of regressing
    // the mounted pair with this delayed acknowledgement.
    adoptWorkspaceSnapshot(ws, ws.page, result.workspace, { rev: result.rev });
    try { ws.editor?.transport?.refreshWorkspaceRevision?.(); } catch { /* best effort */ }
    if (!silent) ws.onChange();
    return { ok: true, workspace: result.workspace, rev: result.rev };
  } catch (err) {
    if (notify) ui.notifications?.warn(err.message);
    let reason = err?.name === "JN.Private.IncompatibleFormat" ? "incompatible" : "storage-failed";
    if (ws.page?.id !== pageId) {
      return { ok: false, reason: "pageChanged", rev: null, error: err };
    }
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

function privateCameraMemory(ws) {
  const pageId = ws?.page?.id ?? null;
  if (!pageId) return null;
  const worldId = globalThis.game?.world?.id ?? "";
  const userId = globalThis.game?.user?.id ?? "";
  const existing = ws.cameraMemory ?? null;
  if (existing && existing.workspace
      && existing.workspace.worldId === worldId
      && existing.workspace.userId === userId
      && existing.workspace.scope === "private"
      && existing.workspace.workspaceId === pageId) {
    return existing;
  }
  // A pending view for an older workspace is written under its own captured key before this
  // controller is replaced; it can never be retargeted at the newly selected page.
  existing?.flush?.();
  const memory = new CameraMemory({ scope: "private", workspaceId: pageId, worldId, userId });
  ws.cameraMemory = memory;
  return memory;
}

/** Read the local camera for the active private workspace page; never reads layout.viewport. */
export function loadCamera(ws) {
  return privateCameraMemory(ws)?.load() ?? null;
}

/**
 * Coalesced local camera save for one private workspace page. Never writes the private
 * document, editor transport, autosave queue or canvas history.
 */
export function queueViewport(ws, view) {
  if (!ws?.page?.id || !view) return false;
  const canvas = ws.canvas;
  // Only a mounted, initialized canvas may record a user-intended view.
  if (!canvas?.root?.isConnected || canvas.hasCentered !== true) return false;
  const size = measureCameraViewport(canvas.root);
  if (!size) return false;
  return privateCameraMemory(ws)?.queue(view, size) ?? false;
}

/** Flush the pending local camera immediately for the workspace it was queued against. */
export function flushViewport(ws) {
  const saved = ws?.cameraMemory?.flush?.() ?? null;
  return Promise.resolve({ ok: true, saved: !!saved });
}

/** Drop a pending local camera without writing (removed page or discarded workspace). */
export function cancelViewport(ws) {
  ws?.cameraMemory?.cancel?.();
  if (ws) ws.cameraMemory = null;
  return true;
}
