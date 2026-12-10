/**
 * Persistence adapters between the workspace-local private history ring and the
 * store's inspect/CAS save path.
 *
 * The ring semantics live in `scripts/private/private-history.mjs`; this module
 * only captures the current workspace revision, applies one history mutation and
 * writes it back through `store.save`. Trash keeps history; permanent deletion
 * removes it.
 */

import {
  appendPrivateSnapshot, checkpointPrivateHistory, deletePrivateHistory,
  privateHistoryList
} from "../../private/private-history.mjs";
import { inspectWorkspace, inspectWorkspaceOrThrow } from "./workspace.mjs";

/** Newest-first private history for a note. Legacy workspaces read as `[]`. */
export function listHistory(page, noteId) {
  const status = inspectWorkspace(page);
  if (!status.ok) return [];
  return privateHistoryList(status.workspace, noteId);
}

/**
 * Appends one history snapshot in its own workspace update. Prefer the private transport's
 * combined body+history write when a note body changes; this is for explicit captures.
 */
export async function recordHistory(store, page, noteId, entry, { expectedRev = null } = {}) {
  const status = inspectWorkspaceOrThrow(page);
  const result = appendPrivateSnapshot(status.workspace, noteId, entry);
  if (!result.recorded) {
    return { recorded: false, entry: null, workspace: status.workspace, rev: status.rev };
  }
  const saved = await store.save(page, result.workspace, expectedRev ?? status.rev, {
    inspected: status, history: false, origin: "client"
  });
  return { recorded: true, entry: result.entry, workspace: saved.workspace, rev: saved.rev };
}

/** Periodic checkpoint honoring the shared 60-second cooldown. */
export async function checkpointHistoryIfDue(store, page, noteId, entry, { expectedRev = null, now } = {}) {
  const status = inspectWorkspaceOrThrow(page);
  const result = checkpointPrivateHistory(status.workspace, noteId, entry, { now });
  if (!result.recorded) {
    return { recorded: false, entry: null, workspace: status.workspace, rev: status.rev };
  }
  const saved = await store.save(page, result.workspace, expectedRev ?? status.rev, {
    inspected: status, history: false, origin: "client"
  });
  return { recorded: true, entry: result.entry, workspace: saved.workspace, rev: saved.rev };
}

/** Mandatory pre-restore capture, ignoring the cooldown. */
export async function recordPreRestore(store, page, noteId, entry, { expectedRev = null } = {}) {
  const status = inspectWorkspaceOrThrow(page);
  const result = checkpointPrivateHistory(status.workspace, noteId, entry, {
    now: entry?.at,
    force: true
  });
  if (!result.recorded) {
    return { recorded: false, entry: null, workspace: status.workspace, rev: status.rev };
  }
  const saved = await store.save(page, result.workspace, expectedRev ?? status.rev, {
    inspected: status, history: false, origin: "client"
  });
  return { recorded: true, entry: result.entry, workspace: saved.workspace, rev: saved.rev };
}

/** Removes history only for permanently deleted notes. Trash keeps history. */
export async function deleteHistory(store, page, noteIds, { expectedRev = null } = {}) {
  const status = inspectWorkspaceOrThrow(page);
  const result = deletePrivateHistory(status.workspace, noteIds);
  if (!result.removed) {
    return { removed: 0, workspace: status.workspace, rev: status.rev };
  }
  const saved = await store.save(page, result.workspace, expectedRev ?? status.rev, {
    inspected: status, history: false, origin: "client"
  });
  return { removed: result.removed, workspace: saved.workspace, rev: saved.rev };
}
